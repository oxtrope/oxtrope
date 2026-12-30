//! `X264PipeSink` (`--codec=x264`): the compositor's `420v` frames read on the CPU
//! (`FrameBuffer::map_read`, one row copy without the `stride` padding) and pushed as raw NV12
//! through a pipe into an `ffmpeg` process with `libx264` (GPL: only as a separate process, never
//! linked), which writes the temporary MP4; the sound is mixed into a temporary `.m4a`
//! (AVFoundation), then a second `ffmpeg` pass copies the video and the mix. Platform-neutral code.
//!
//! Threads: the sink lives on `encode`; the `oxtrope-x264-io` thread writes the frames into
//! `ffmpeg`'s `stdin` (a blocking pipe write is the backpressure), and the `oxtrope-x264-err`
//! thread keeps `ffmpeg`'s `stderr` for the error message. Both bodies run in `catch_panic`: a
//! panic is code 6, never a crash. Every wait has a limit (`gpu_wait_ms`); past it code 4, and
//! `abort` kills the process, so no wait outlives it.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, SyncSender, TryRecvError, sync_channel};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

use oxtrope_core::temp::{TempFileGuard, io_error, remove_abandoned};
use oxtrope_core::{
    CancelHandle, EncodeConfig, EncodeJob, EncodeStats, ErrorContext, FrameSink, OutputTarget,
    PipelineConfig, PipelineError, PixelFormat, SinkMode, VideoCodec, catch_panic, log,
};

use crate::audio::{self, Sound};
use crate::image::median;
use crate::{encoder_error, output_target};

/// Frames between the `encode` thread and the I/O thread (each `w·h·3/2` bytes).
const FRAME_QUEUE: usize = 2;

/// How often a wait looks at the process, the cancel and the clock.
const POLL: Duration = Duration::from_millis(5);

/// The most of `ffmpeg`'s `stderr` kept for the error message.
const STDERR_KEEP: usize = 16 * 1024;

pub struct X264PipeSink {
    config: EncodeConfig,
    /// The sound tracks and each file's length in seconds.
    audio: Option<Sound>,
    child: Option<Child>,
    frames: Option<SyncSender<Vec<u8>>>,
    /// Written frame buffers back from the I/O thread, for reuse.
    spare: Receiver<Vec<u8>>,
    io: Option<JoinHandle<Result<(), PipelineError>>>,
    stderr: Option<JoinHandle<String>>,
    guard: Option<TempFileGuard>,
    cancel: CancelHandle,
    wait: Duration,
    out_idx: u32,
    first_frame: Option<u32>,
    encode_ms: Vec<f64>,
    #[cfg(any(test, feature = "test-probes"))]
    probe: crate::probe::Probe,
}

impl std::fmt::Debug for X264PipeSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("X264PipeSink")
            .field("config", &self.config)
            .field("out_idx", &self.out_idx)
            .finish_non_exhaustive()
    }
}

/// The `ffmpeg` command for a `w × h` NV12 input at `fps` into `out`.
fn ffmpeg_args(w: u32, h: u32, fps: u32, crf: u8, preset: &str, out: &Path) -> Vec<String> {
    let mut args: Vec<String> = [
        "-v",
        "error",
        "-nostdin",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "nv12",
        "-s",
        &format!("{w}x{h}"),
        "-r",
        &fps.to_string(),
        "-color_range",
        "tv",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-i",
        "pipe:0",
        "-c:v",
        "libx264",
        "-crf",
        &crf.to_string(),
        "-preset",
        preset,
        "-pix_fmt",
        "yuv420p",
        "-color_range",
        "tv",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-colorspace",
        "bt709",
        "-movflags",
        "+faststart",
    ]
    .iter()
    .map(|s| (*s).to_owned())
    .collect();
    args.push(out.to_string_lossy().into_owned());
    args
}

/// Whether `ffmpeg` on `PATH` has `libx264`; code 2 if not (an installation error).
fn check_ffmpeg() -> Result<(), PipelineError> {
    let out = Command::new("ffmpeg")
        .args(["-hide_banner", "-encoders"])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| {
            PipelineError::usage(format!(
                "--codec=x264 needs ffmpeg with libx264 on PATH: {e}"
            ))
        })?;
    let list = String::from_utf8_lossy(&out.stdout);
    if !out.status.success() || !list.split_whitespace().any(|w| w == "libx264") {
        return Err(PipelineError::usage(
            "--codec=x264 needs ffmpeg with libx264 on PATH; this ffmpeg has no libx264",
        ));
    }
    Ok(())
}

impl X264PipeSink {
    /// The sound pass after the video file is complete: the mix as a temporary `.m4a` (AAC-LC 192
    /// kbps, AVFoundation), then the second `ffmpeg` with the video and the mix copied into a
    /// second temporary file, returned; `None` when every track falls outside the output. The
    /// `.m4a` is removed in every case (its guard).
    fn mux_audio(
        &mut self,
        sound: &Sound,
        video: &Path,
    ) -> Result<Option<TempFileGuard>, PipelineError> {
        let first = self.first_frame.unwrap_or(0);
        let (fps, frames) = (self.config.fps, self.out_idx);
        let placed = audio::place(&sound.files, first, fps, frames);
        if placed.is_empty() {
            return Ok(None);
        }
        let mix = TempFileGuard::new(&self.config.output_path.with_extension("m4a"))?;
        let muxed = TempFileGuard::new(&self.config.output_path)?;
        #[cfg(any(test, feature = "test-probes"))]
        let probe = self.probe;
        let clipped = catch_panic(|| {
            #[cfg(any(test, feature = "test-probes"))]
            probe.audio_mux(&self.cancel);
            let clipped = crate::macos::audio::mux(
                None,
                &placed,
                frames,
                mix.tmp_path(),
                self.wait,
                &self.cancel,
            )?;
            audio::mux_ffmpeg(
                video,
                mix.tmp_path(),
                muxed.tmp_path(),
                self.wait,
                &self.cancel,
            )?;
            Ok(clipped)
        })
        .and_then(|r| r)?;
        if let Some(at) = clipped {
            log::info(&audio::clip_line(&placed, at, first, fps));
        }
        Ok(Some(muxed))
    }

    /// Checks `ffmpeg` (and the sound files) before the first frame, takes the temporary file's
    /// lock and starts `ffmpeg` with its two threads. `pipeline` gives `gpu_wait_ms`; `cancel` is
    /// the session's (`StickyError::sink_cancel`).
    pub fn new(
        config: EncodeConfig,
        pipeline: &PipelineConfig,
        cancel: CancelHandle,
    ) -> Result<Self, PipelineError> {
        let SinkMode::Video {
            codec: VideoCodec::X264 { crf, ref preset },
            ref audio,
            ..
        } = config.mode
        else {
            return Err(PipelineError::internal(format!(
                "an x264 sink for {:?}",
                config.mode
            )));
        };
        let (w, h, fps) = (config.width, config.height, config.fps);
        if w == 0 || h == 0 || fps == 0 {
            return Err(PipelineError::usage(format!("video {w}x{h} at {fps} fps")));
        }
        config.mode.check_output_size(w, h)?;
        check_ffmpeg()?;
        let audio = Sound::of(audio.as_ref())?;
        let dir = config
            .output_path
            .parent()
            .unwrap_or(Path::new(""))
            .to_path_buf();
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(&dir).map_err(|e| io_error(&dir, e))?;
        }
        remove_abandoned(&dir)?;
        let guard = TempFileGuard::new(&config.output_path)?;
        let mut child = Command::new("ffmpeg")
            .args(ffmpeg_args(w, h, fps, crf, preset, guard.tmp_path()))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| {
                PipelineError::usage(format!(
                    "--codec=x264 needs ffmpeg with libx264 on PATH: {e}"
                ))
            })?;
        let stdin = child.stdin.take().expect("piped stdin");
        let mut err = child.stderr.take().expect("piped stderr");
        let stderr = std::thread::Builder::new()
            .name("oxtrope-x264-err".into())
            .spawn(move || {
                catch_panic(|| {
                    let mut text = Vec::new();
                    let _ = (&mut err).take(STDERR_KEEP as u64).read_to_end(&mut text);
                    // Drain the rest, so `ffmpeg` never blocks on a full `stderr`.
                    let _ = std::io::copy(&mut err, &mut std::io::sink());
                    String::from_utf8_lossy(&text).trim().to_owned()
                })
                .unwrap_or_default()
            });
        let (frames_tx, frames_rx) = sync_channel::<Vec<u8>>(FRAME_QUEUE);
        let (spare_tx, spare_rx) = sync_channel::<Vec<u8>>(FRAME_QUEUE + 2);
        #[cfg(any(test, feature = "test-probes"))]
        let probe = crate::probe::Probe::take(&config.output_path);
        #[cfg(any(test, feature = "test-probes"))]
        let io_probe = probe;
        let io = std::thread::Builder::new()
            .name("oxtrope-x264-io".into())
            .spawn(move || {
                catch_panic(move || {
                    write_frames(
                        stdin,
                        &frames_rx,
                        &spare_tx,
                        #[cfg(any(test, feature = "test-probes"))]
                        &io_probe,
                    )
                })
                .and_then(|r| r)
            });
        let (stderr, io) = match (stderr, io) {
            (Ok(s), Ok(i)) => (s, i),
            (s, i) => {
                let _ = child.kill();
                let _ = child.wait();
                drop((s, i));
                return Err(PipelineError::internal(
                    "the x264 sink's threads did not start",
                ));
            }
        };
        Ok(Self {
            config,
            audio,
            child: Some(child),
            frames: Some(frames_tx),
            spare: spare_rx,
            io: Some(io),
            stderr: Some(stderr),
            guard: Some(guard),
            cancel,
            wait: Duration::from_millis(u64::from(pipeline.gpu_wait_ms)),
            out_idx: 0,
            first_frame: None,
            encode_ms: Vec::new(),
            #[cfg(any(test, feature = "test-probes"))]
            probe,
        })
    }

    /// The I/O thread's result (it ended: its channel is gone) with `ffmpeg`'s message.
    fn io_failure(&mut self) -> PipelineError {
        let io = self.io.take().map(JoinHandle::join);
        let e = match io {
            Some(Ok(Err(e))) => e,
            Some(Err(_)) => PipelineError::internal("the x264 I/O thread panicked"),
            _ => encoder_error("the x264 I/O thread ended"),
        };
        self.with_stderr(e)
    }

    /// `e` with `ffmpeg`'s `stderr` appended (an encoder error), once the process is gone.
    fn with_stderr(&mut self, e: PipelineError) -> PipelineError {
        let PipelineError::Encoder { ctx, msg, source } = e else {
            return e;
        };
        self.kill();
        let text = self
            .stderr
            .take()
            .and_then(|t| t.join().ok())
            .unwrap_or_default();
        PipelineError::Encoder {
            ctx,
            msg: if text.is_empty() {
                msg
            } else {
                format!("{msg}; ffmpeg: {text}")
            },
            source,
        }
    }

    fn kill(&mut self) {
        if let Some(mut c) = self.child.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }

    /// `abort` and `Drop`: the process is killed (which ends a blocked pipe write), the threads
    /// joined, the temporary files removed.
    fn teardown(&mut self) {
        self.kill();
        drop(self.frames.take());
        if let Some(io) = self.io.take() {
            let _ = io.join();
        }
        if let Some(s) = self.stderr.take() {
            let _ = s.join();
        }
        drop(self.guard.take());
    }

    /// Waits for `ffmpeg` to exit after its input closed: no total limit (x264's lookahead and the
    /// `+faststart` rewrite take as long as the film needs), but code 4 once the temporary file has
    /// not changed (size, modification time) for `gpu_wait_ms`; a cancel ends the wait (the process
    /// is killed).
    fn wait_exit(&mut self, tmp: &Path) -> Result<(), PipelineError> {
        let stamp = |p: &Path| {
            std::fs::metadata(p)
                .ok()
                .map(|m| (m.len(), m.modified().unwrap_or(SystemTime::UNIX_EPOCH)))
        };
        let mut last = stamp(tmp);
        let mut since = Instant::now();
        loop {
            let child = self
                .child
                .as_mut()
                .ok_or_else(|| PipelineError::internal("the x264 process is gone"))?;
            match child.try_wait() {
                Ok(Some(status)) if status.success() => {
                    self.child = None;
                    return Ok(());
                }
                Ok(Some(status)) => {
                    self.child = None;
                    return Err(
                        self.with_stderr(encoder_error(format!("ffmpeg (libx264) {status}")))
                    );
                }
                Ok(None) => {}
                Err(e) => return Err(encoder_error(format!("waiting for ffmpeg: {e}"))),
            }
            if self.cancel.is_cancelled() {
                self.kill();
                return Err(encoder_error("encoding cancelled"));
            }
            let now = stamp(tmp);
            if now != last {
                last = now;
                since = Instant::now();
            } else if since.elapsed() >= self.wait {
                return Err(self.with_stderr(encoder_error(format!(
                    "ffmpeg (libx264) wrote nothing for {} ms after its input closed",
                    self.wait.as_millis()
                ))));
            }
            std::thread::sleep(POLL);
        }
    }

    fn finish_inner(&mut self) -> Result<EncodeStats, PipelineError> {
        drop(self.frames.take());
        match self.io.take().map(JoinHandle::join) {
            Some(Ok(Ok(()))) => {}
            Some(Ok(Err(e))) => return Err(self.with_stderr(e)),
            Some(Err(_)) => return Err(PipelineError::internal("the x264 I/O thread panicked")),
            None => {
                return Err(PipelineError::internal(
                    "finish without the x264 I/O thread",
                ));
            }
        }
        if self.out_idx == 0 {
            return Err(encoder_error("finish with no encoded frame"));
        }
        let guard = self
            .guard
            .take()
            .ok_or_else(|| PipelineError::internal("finish without a temporary file"))?;
        let tmp = guard.tmp_path().to_path_buf();
        // Put back for `teardown` if the wait fails.
        self.guard = Some(guard);
        self.wait_exit(&tmp)?;
        let guard = self.guard.take().expect("put back above");
        let (guard, tmp) = match self.audio.take() {
            None => (guard, tmp),
            Some(sound) => match self.mux_audio(&sound, &tmp)? {
                None => (guard, tmp),
                Some(muxed) => {
                    drop(guard);
                    let path = muxed.tmp_path().to_path_buf();
                    (muxed, path)
                }
            },
        };
        let file = std::fs::File::open(&tmp).map_err(|e| io_error(&tmp, e))?;
        file.sync_all().map_err(|e| io_error(&tmp, e))?;
        let bytes = file.metadata().map_err(|e| io_error(&tmp, e))?.len();
        drop(file);
        // A cancel that came during the passes: the file is complete but the render failed.
        if self.cancel.is_cancelled() {
            return Err(encoder_error("encoding cancelled"));
        }
        guard.commit()?;
        if let Some(s) = self.stderr.take() {
            let _ = s.join();
        }
        Ok(EncodeStats {
            frames: self.out_idx,
            bytes,
            encode_ms_p50: median(std::mem::take(&mut self.encode_ms)),
        })
    }
}

/// The I/O thread: each frame into `ffmpeg`'s `stdin`, its buffer back for reuse. A failed write
/// (`ffmpeg` exited: `EPIPE`) is code 4. `stdin` closes when the channel does, which ends the
/// input of `ffmpeg`.
fn write_frames(
    mut stdin: ChildStdin,
    frames: &Receiver<Vec<u8>>,
    spare: &SyncSender<Vec<u8>>,
    #[cfg(any(test, feature = "test-probes"))] probe: &crate::probe::Probe,
) -> Result<(), PipelineError> {
    #[cfg(any(test, feature = "test-probes"))]
    let mut out_idx = 0;
    while let Ok(frame) = frames.recv() {
        #[cfg(any(test, feature = "test-probes"))]
        {
            probe.panic_in_io(out_idx);
            out_idx += 1;
        }
        stdin
            .write_all(&frame)
            .map_err(|e| encoder_error(format!("writing a frame into ffmpeg (libx264): {e}")))?;
        let _ = spare.try_send(frame);
    }
    stdin
        .flush()
        .map_err(|e| encoder_error(format!("closing the input of ffmpeg (libx264): {e}")))
}

impl FrameSink for X264PipeSink {
    fn output(&self) -> OutputTarget {
        output_target(&self.config)
    }

    fn submit_frame(&mut self, job: EncodeJob) -> Result<(), PipelineError> {
        let start = Instant::now();
        let EncodeJob { frame_idx, buffer } = job;
        audio::check_consecutive(
            self.audio.as_ref().map(|s| &s.mux),
            self.first_frame,
            self.out_idx,
            frame_idx,
        )?;
        let (w, h) = (self.config.width, self.config.height);
        let ctx = ErrorContext {
            frame: Some(frame_idx),
            ..ErrorContext::default()
        };
        if buffer.format() != PixelFormat::Nv12VideoRange
            || buffer.width() != w
            || buffer.height() != h
        {
            return Err(PipelineError::Internal {
                ctx,
                msg: format!(
                    "frame {}x{} {:?} for a {w}x{h} NV12 x264 input",
                    buffer.width(),
                    buffer.height(),
                    buffer.format()
                ),
                backtrace: None,
            });
        }
        if self.io.as_ref().is_none_or(JoinHandle::is_finished) {
            return Err(self.io_failure());
        }
        #[cfg(any(test, feature = "test-probes"))]
        if self.probe.kill_encoder_at(self.out_idx)
            && let Some(c) = self.child.as_mut()
        {
            let _ = c.kill();
        }
        #[cfg(any(test, feature = "test-probes"))]
        if self.probe.stop_encoder_at(self.out_idx)
            && let Some(c) = self.child.as_ref()
        {
            let _ = std::process::Command::new("kill")
                .args(["-STOP", &c.id().to_string()])
                .status();
        }
        let size = (w as usize) * (h as usize) * 3 / 2;
        let mut frame = match self.spare.try_recv() {
            Ok(mut f) => {
                f.clear();
                f
            }
            Err(TryRecvError::Empty | TryRecvError::Disconnected) => Vec::with_capacity(size),
        };
        {
            let mapped = buffer.map_read()?;
            // The Y plane, then the interleaved CbCr plane, row by row without the `stride` padding
            // (one copy per row; one `extend` when `stride == width`).
            for plane in mapped.planes() {
                if plane.stride == plane.row_bytes {
                    frame.extend_from_slice(&plane.data[..plane.row_bytes * plane.rows as usize]);
                } else {
                    for row in plane.rows() {
                        frame.extend_from_slice(row);
                    }
                }
            }
        }
        // The pool buffer goes back before the wait on the pipe.
        drop(buffer);
        if frame.len() != size {
            return Err(PipelineError::internal(format!(
                "{} bytes of NV12 for {w}x{h}",
                frame.len()
            )));
        }
        let tx = self
            .frames
            .as_ref()
            .ok_or_else(|| PipelineError::internal("submit_frame after finish"))?
            .clone();
        let deadline = Instant::now() + self.wait;
        let mut frame = Some(frame);
        loop {
            match tx.try_send(frame.take().expect("a frame to send")) {
                Ok(()) => break,
                Err(std::sync::mpsc::TrySendError::Disconnected(_)) => {
                    return Err(self.io_failure());
                }
                Err(std::sync::mpsc::TrySendError::Full(f)) => frame = Some(f),
            }
            if self.cancel.is_cancelled() {
                return Err(encoder_error("encoding cancelled"));
            }
            if self.io.as_ref().is_none_or(JoinHandle::is_finished) {
                return Err(self.io_failure());
            }
            if Instant::now() >= deadline {
                return Err(self.with_stderr(encoder_error(format!(
                    "ffmpeg (libx264) took no frame within {} ms",
                    self.wait.as_millis()
                ))));
            }
            std::thread::sleep(POLL);
        }
        self.first_frame.get_or_insert(frame_idx);
        self.out_idx += 1;
        self.encode_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        Ok(())
    }

    fn finish(mut self: Box<Self>) -> Result<EncodeStats, PipelineError> {
        let result = self.finish_inner();
        if result.is_err() {
            self.teardown();
        }
        result
    }

    fn abort(mut self: Box<Self>) {
        self.teardown();
    }
}

impl Drop for X264PipeSink {
    fn drop(&mut self) {
        if self.child.is_some() || self.io.is_some() || self.guard.is_some() {
            self.teardown();
        }
    }
}
