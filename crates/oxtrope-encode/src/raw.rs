//! `RawPipeSink` (`--raw-rgba`): each frame as straight RGBA8 rows, top-down, without padding, to
//! `stdout` (which carries only the frames, so `emit` and `--json` are refused with it). The
//! compositor writes straight `Bgra8` (`output_target`); this sink swizzles it on the `encode`
//! thread. Platform-neutral code.
//!
//! The pipe write runs on the `oxtrope-raw-io` thread (in `catch_panic`), fed by a bounded channel:
//! a reader that stops reading fills the pipe and the channel, and `submit_frame` then waits at
//! most `gpu_wait_ms` (interruptible by the `CancelHandle`), past it code 4. A writer still blocked
//! in the pipe at the end is left, not joined, so no wait outlives the limit. A non-blocking
//! `stdout` (`O_NONBLOCK` set by the reader's side) is written with a `poll(POLLOUT)` wait on
//! `WouldBlock`.

use std::fs::File;
use std::io::Write;
use std::os::fd::{AsFd, AsRawFd};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use oxtrope_core::temp::io_error;
use oxtrope_core::{
    CancelHandle, EncodeConfig, EncodeJob, EncodeStats, ErrorContext, FrameSink, OutputTarget,
    PipelineConfig, PipelineError, PixelFormat, SinkMode, catch_panic,
};

use crate::image::median;
use crate::{encoder_error, output_target};

/// The path an I/O error on the pipe names (code 4).
const STDOUT: &str = "stdout";

/// Three row batches in circulation: one filling, one queued, one writing.
/// At 1080×1920 this bounds swizzle storage to 768 KiB instead of four 8 MiB frames.
const BATCHES: usize = 3;
const BATCH_BYTES: usize = 256 * 1024;

/// How often a wait looks at the channel, the cancel and the clock.
const POLL: Duration = Duration::from_millis(1);

fn pipe_error(e: std::io::Error) -> PipelineError {
    io_error(&PathBuf::from(STDOUT), e)
}

/// The process's `stdout` as an owned `File` (a duplicate of fd 1): frames go straight to the fd,
/// not through `std`'s line-buffered `Stdout`; `WouldBlock` (a non-blocking pipe) waits for
/// `POLLOUT`.
struct StdoutFd(File);

impl Write for StdoutFd {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        loop {
            match self.0.write(buf) {
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    crate::wait_writable(self.0.as_raw_fd(), POLL);
                }
                r => return r,
            }
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub struct RawPipeSink {
    config: EncodeConfig,
    transparent: bool,
    batches_tx: Option<SyncSender<Vec<u8>>>,
    spare: Receiver<Vec<u8>>,
    io: Option<JoinHandle<Result<(), PipelineError>>>,
    cancel: CancelHandle,
    wait: Duration,
    frames: u32,
    bytes: u64,
    encode_ms: Vec<f64>,
}

impl std::fmt::Debug for RawPipeSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RawPipeSink")
            .field("config", &self.config)
            .field("frames", &self.frames)
            .finish_non_exhaustive()
    }
}

impl RawPipeSink {
    /// The sink writing to the process's `stdout`; `pipeline` gives `gpu_wait_ms`, `cancel` is the
    /// session's.
    #[expect(
        clippy::disallowed_methods,
        reason = "--raw-rgba owns stdout; logs go through oxtrope_core::log"
    )]
    pub fn new(
        config: EncodeConfig,
        pipeline: &PipelineConfig,
        cancel: CancelHandle,
    ) -> Result<Self, PipelineError> {
        let fd = std::io::stdout()
            .as_fd()
            .try_clone_to_owned()
            .map_err(pipe_error)?;
        Self::with_writer(config, Box::new(StdoutFd(File::from(fd))), pipeline, cancel)
    }

    /// The sink writing to `out` (tests: a pipe or a buffer in place of `stdout`).
    pub fn with_writer(
        config: EncodeConfig,
        mut out: Box<dyn Write + Send>,
        pipeline: &PipelineConfig,
        cancel: CancelHandle,
    ) -> Result<Self, PipelineError> {
        let SinkMode::RawPipe { transparent } = config.mode else {
            return Err(PipelineError::internal(format!(
                "a raw RGBA sink for {:?}",
                config.mode
            )));
        };
        if config.width == 0 || config.height == 0 {
            return Err(PipelineError::usage(format!(
                "raw RGBA output {}x{}",
                config.width, config.height
            )));
        }
        let (batches_tx, batches_rx) = sync_channel::<Vec<u8>>(BATCHES);
        let (spare_tx, spare_rx) = sync_channel::<Vec<u8>>(BATCHES);
        for _ in 0..BATCHES {
            spare_tx.try_send(Vec::new()).expect("one slot per batch");
        }
        let io = std::thread::Builder::new()
            .name("oxtrope-raw-io".into())
            .spawn(move || {
                catch_panic(move || {
                    while let Ok(batch) = batches_rx.recv() {
                        out.write_all(&batch).map_err(pipe_error)?;
                        let _ = spare_tx.try_send(batch);
                    }
                    out.flush().map_err(pipe_error)
                })
                .and_then(|r| r)
            })
            .map_err(|e| PipelineError::internal(format!("the raw pipe thread: {e}")))?;
        Ok(Self {
            config,
            transparent,
            batches_tx: Some(batches_tx),
            spare: spare_rx,
            io: Some(io),
            cancel,
            wait: Duration::from_millis(u64::from(pipeline.gpu_wait_ms)),
            frames: 0,
            bytes: 0,
            encode_ms: Vec::new(),
        })
    }

    /// The I/O thread's error once it has ended.
    fn io_failure(&mut self) -> PipelineError {
        match self.io.take().map(JoinHandle::join) {
            Some(Ok(Err(e))) => e,
            Some(Err(_)) => PipelineError::internal("the raw pipe thread panicked"),
            _ => pipe_error(std::io::Error::other("the raw pipe thread ended")),
        }
    }

    fn stalled(&self) -> PipelineError {
        encoder_error(format!(
            "the --raw-rgba reader on stdout took no frame within {} ms",
            self.wait.as_millis()
        ))
    }

    /// Closes the channel; joins the writer if it has ended, else leaves it (still blocked in the
    /// pipe).
    fn teardown(&mut self) {
        drop(self.batches_tx.take());
        if let Some(io) = self.io.take()
            && io.is_finished()
        {
            let _ = io.join();
        }
    }
}

/// One row of straight `BGRA8` into `out` (the same length) as straight `RGBA8`; without
/// `transparent` each pixel is flattened over opaque black (`rgb·a/255` rounded, alpha 255), as a
/// PNG without `--transparent`. Word by word, so the swizzle vectorizes.
fn to_rgba(row: &[u8], transparent: bool, out: &mut [u8]) {
    let (src, dst) = (row.as_chunks::<4>().0, out.as_chunks_mut::<4>().0);
    if transparent {
        for (d, s) in dst.iter_mut().zip(src) {
            let v = u32::from_le_bytes(*s);
            // B and R trade places: bytes 0 and 2.
            *d = ((v & 0xFF00_FF00) | ((v >> 16) & 0xFF) | ((v & 0xFF) << 16)).to_le_bytes();
        }
    } else {
        let over_black = |c: u8, a: u8| ((u32::from(c) * u32::from(a) + 127) / 255) as u8;
        for (d, &[b, g, r, a]) in dst.iter_mut().zip(src) {
            *d = [over_black(r, a), over_black(g, a), over_black(b, a), 255];
        }
    }
}

impl FrameSink for RawPipeSink {
    fn output(&self) -> OutputTarget {
        output_target(&self.config)
    }

    fn submit_frame(&mut self, job: EncodeJob) -> Result<(), PipelineError> {
        let start = Instant::now();
        let EncodeJob { frame_idx, buffer } = job;
        let (w, h) = (self.config.width, self.config.height);
        let ctx = ErrorContext {
            frame: Some(frame_idx),
            ..ErrorContext::default()
        };
        if buffer.format() != PixelFormat::Bgra8Unorm || buffer.width() != w || buffer.height() != h
        {
            return Err(PipelineError::Internal {
                ctx,
                msg: format!(
                    "frame {}x{} {:?} for a {w}x{h} raw RGBA output",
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
        let row_bytes = w as usize * 4;
        let mapped = buffer.map_read()?;
        let [plane] = mapped.planes() else {
            return Err(PipelineError::Internal {
                ctx,
                msg: format!("{} planes of a Bgra8 frame", mapped.planes().len()),
                backtrace: None,
            });
        };
        let rows_per_batch = (BATCH_BYTES / row_bytes).max(1);
        let mut rows = plane.rows();
        let deadline = Instant::now() + self.wait;
        for first in (0..h as usize).step_by(rows_per_batch) {
            let mut batch = loop {
                if self.cancel.is_cancelled() {
                    return Err(encoder_error("encoding cancelled"));
                }
                if Instant::now() >= deadline {
                    return Err(self.stalled());
                }
                match self.spare.recv_timeout(POLL) {
                    Ok(batch) => break batch,
                    Err(RecvTimeoutError::Disconnected) => return Err(self.io_failure()),
                    Err(RecvTimeoutError::Timeout) => continue,
                }
            };
            let count = rows_per_batch.min(h as usize - first);
            batch.resize(count * row_bytes, 0);
            for out in batch.chunks_exact_mut(row_bytes) {
                to_rgba(
                    rows.next().expect("frame height validated"),
                    self.transparent,
                    out,
                );
            }
            // Both channels fit every batch, so returning one cannot block.
            let tx = self
                .batches_tx
                .as_ref()
                .ok_or_else(|| PipelineError::internal("submit_frame after finish"))?;
            if tx.try_send(batch).is_err() {
                return Err(self.io_failure());
            }
        }
        let len = row_bytes as u64 * u64::from(h);
        self.frames += 1;
        self.bytes += len;
        self.encode_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        Ok(())
    }

    fn finish(mut self: Box<Self>) -> Result<EncodeStats, PipelineError> {
        drop(self.batches_tx.take());
        // At most `BATCHES` batches still need to drain.
        let deadline = Instant::now() + self.wait * BATCHES as u32;
        while self.io.as_ref().is_some_and(|io| !io.is_finished()) {
            if self.cancel.is_cancelled() {
                self.teardown();
                return Err(encoder_error("encoding cancelled"));
            }
            if Instant::now() >= deadline {
                let e = self.stalled();
                self.teardown();
                return Err(e);
            }
            std::thread::sleep(POLL);
        }
        match self.io.take().map(JoinHandle::join) {
            Some(Ok(Ok(()))) => {}
            Some(Ok(Err(e))) => return Err(e),
            Some(Err(_)) => return Err(PipelineError::internal("the raw pipe thread panicked")),
            None => {
                return Err(PipelineError::internal(
                    "finish without the raw pipe thread",
                ));
            }
        }
        Ok(EncodeStats {
            frames: self.frames,
            bytes: self.bytes,
            encode_ms_p50: median(std::mem::take(&mut self.encode_ms)),
        })
    }

    fn abort(mut self: Box<Self>) {
        // No file: the frames already written are the reader's; the exit code says the stream is
        // incomplete.
        self.teardown();
    }
}

impl Drop for RawPipeSink {
    fn drop(&mut self) {
        self.teardown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxtrope_core::FrameBuffer;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Shared(Arc<Mutex<Vec<u8>>>);

    impl Write for Shared {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn large_raw_frames_use_bounded_swizzle_storage() {
        struct BoundedWriter;
        impl Write for BoundedWriter {
            fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
                assert!(buf.len() <= 256 * 1024, "full-frame swizzle");
                Ok(buf.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let (w, h) = (1080, 1920);
        let sink = RawPipeSink::with_writer(
            config(w, h, true),
            Box::new(BoundedWriter),
            &PipelineConfig::RAW_PIPE,
            CancelHandle::new(),
        )
        .unwrap();
        let stats = run(Box::new(sink), w, h, 2).unwrap();
        assert_eq!(stats.bytes, 2 * u64::from(w) * u64::from(h) * 4);
    }

    struct Closed;

    impl Write for Closed {
        fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::from(std::io::ErrorKind::BrokenPipe))
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    fn config(w: u32, h: u32, transparent: bool) -> EncodeConfig {
        EncodeConfig {
            output_path: PathBuf::from("-"),
            width: w,
            height: h,
            fps: 30,
            mode: SinkMode::RawPipe { transparent },
        }
    }

    /// A straight BGRA frame with a padded stride: pixel `(x, y)` = `[x, y, 200, alpha]`.
    fn frame(w: u32, h: u32, alpha: u8) -> FrameBuffer {
        let stride = w as usize * 4 + 12;
        let mut data = vec![0xEE; stride * h as usize];
        for y in 0..h as usize {
            for x in 0..w as usize {
                data[y * stride + x * 4..][..4].copy_from_slice(&[x as u8, y as u8, 200, alpha]);
            }
        }
        FrameBuffer::from_vec(w, h, PixelFormat::Bgra8Unorm, stride, data).unwrap()
    }

    /// Straight RGBA8 rows without the stride padding, frame after frame; with `--transparent`
    /// alpha as composited, without it flattened over black with alpha 255.
    #[test]
    fn frames_go_out_as_straight_rgba_rows_without_padding() {
        let (w, h) = (513, 259);
        for (transparent, alpha) in [(true, 128), (false, 255)] {
            let out = Shared::default();
            let mut sink = Box::new(
                RawPipeSink::with_writer(
                    config(w, h, transparent),
                    Box::new(out.clone()),
                    &PipelineConfig::VIDEO,
                    CancelHandle::new(),
                )
                .unwrap(),
            );
            for i in 0..2 {
                sink.submit_frame(EncodeJob {
                    frame_idx: i,
                    buffer: frame(w, h, alpha),
                })
                .unwrap();
            }
            let stats = sink.finish().unwrap();
            let bytes = out.0.lock().unwrap().clone();
            let size = (w * h * 4) as usize;
            assert_eq!(bytes.len(), 2 * size);
            assert_eq!((stats.frames, stats.bytes), (2, 2 * size as u64));
            for f in bytes.chunks(size) {
                for (i, px) in f.chunks(4).enumerate() {
                    let (x, y) = ((i % w as usize) as u8, (i / w as usize) as u8);
                    assert_eq!(px, [200, y, x, alpha], "pixel {x},{y}");
                }
            }
        }
        // Flattened over black: 200·64/255 rounded = 50.
        let out = Shared::default();
        let mut sink = Box::new(
            RawPipeSink::with_writer(
                config(1, 1, false),
                Box::new(out.clone()),
                &PipelineConfig::VIDEO,
                CancelHandle::new(),
            )
            .unwrap(),
        );
        sink.submit_frame(EncodeJob {
            frame_idx: 0,
            buffer: frame(1, 1, 64),
        })
        .unwrap();
        sink.finish().unwrap();
        assert_eq!(*out.0.lock().unwrap(), [50, 0, 0, 255]);
    }

    /// Submits `n` frames, then finishes: the first error.
    fn run(
        mut sink: Box<RawPipeSink>,
        w: u32,
        h: u32,
        n: u32,
    ) -> Result<EncodeStats, PipelineError> {
        for i in 0..n {
            if let Err(e) = sink.submit_frame(EncodeJob {
                frame_idx: i,
                buffer: frame(w, h, 255),
            }) {
                sink.abort();
                return Err(e);
            }
        }
        sink.finish()
    }

    /// A reader that closed the pipe is an I/O error (code 4) naming `stdout`.
    #[test]
    fn a_closed_pipe_is_code_4() {
        let sink = RawPipeSink::with_writer(
            config(4, 2, true),
            Box::new(Closed),
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )
        .unwrap();
        let e = run(Box::new(sink), 4, 2, 8).unwrap_err();
        assert_eq!(e.exit_code(), 4, "{e}");
        assert!(e.to_string().contains("stdout"), "{e}");
    }

    /// A reader that keeps the pipe open but stops reading ends the render with code 4 after
    /// `gpu_wait_ms`, without hanging (the writer blocked in the pipe is left behind); the
    /// session's cancel ends the wait at once.
    #[test]
    fn a_reader_that_stops_reading_is_code_4_within_the_limit() {
        let pipeline = PipelineConfig {
            gpu_wait_ms: 300,
            ..PipelineConfig::VIDEO
        };
        let (reader, writer) = std::io::pipe().unwrap();
        let sink = RawPipeSink::with_writer(
            config(64, 48, true),
            Box::new(writer),
            &pipeline,
            CancelHandle::new(),
        )
        .unwrap();
        let start = Instant::now();
        // 64·48·4 = 12 KiB a frame: the pipe and the channel fill within a few dozen frames.
        let e = run(Box::new(sink), 64, 48, 200).unwrap_err();
        assert_eq!(e.exit_code(), 4, "{e}");
        assert!(e.to_string().contains("took no frame within 300 ms"), "{e}");
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "{:?}",
            start.elapsed()
        );

        let (reader2, writer) = std::io::pipe().unwrap();
        let cancel = CancelHandle::new();
        let mut sink = Box::new(
            RawPipeSink::with_writer(
                config(64, 48, true),
                Box::new(writer),
                &PipelineConfig::VIDEO,
                cancel.clone(),
            )
            .unwrap(),
        );
        let stop = {
            let cancel = cancel.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(200));
                cancel.cancel();
            })
        };
        let start = Instant::now();
        let mut err = None;
        for i in 0..200 {
            if let Err(e) = sink.submit_frame(EncodeJob {
                frame_idx: i,
                buffer: frame(64, 48, 255),
            }) {
                err = Some(e);
                break;
            }
        }
        sink.abort();
        stop.join().unwrap();
        assert_eq!(err.expect("cancelled").exit_code(), 4);
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "{:?}",
            start.elapsed()
        );
        drop((reader, reader2));
    }
}
