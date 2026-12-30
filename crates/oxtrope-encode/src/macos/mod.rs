//! `VideoToolboxSink`: `420v` frames of the compositor's output pool → `VTCompressionSession`
//! (hardware H.264 or HEVC, with BT.709 session keys) → `VTCompressionOutputCallback` → a bounded
//! channel → the muxer thread with `AVAssetWriter` (pass-through, `muxer.rs`) → the temporary file,
//! renamed to the output on `finish`.
//!
//! Threads: the sink is created, used and destroyed on `encode`; the VT callback runs on a
//! VideoToolbox thread; the muxer thread owns the `AVAssetWriter`. Both callbacks into Rust run in
//! `catch_panic`, and every `AVAssetWriter` call under `objc2::exception::catch`.

pub(crate) mod audio;
#[cfg(test)]
mod codec_tests;
mod muxer;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::ffi::c_void;
use std::path::PathBuf;
use std::ptr::{NonNull, null_mut};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crossbeam_channel::{Receiver, Sender, bounded, select};
use objc2_core_foundation::{
    CFArray, CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType,
};
use objc2_core_media::{
    CMSampleBuffer, CMTime, kCMTimeInvalid, kCMVideoCodecType_H264, kCMVideoCodecType_HEVC,
};
use objc2_core_video::{
    kCVImageBufferColorPrimaries_ITU_R_709_2, kCVImageBufferTransferFunction_ITU_R_709_2,
    kCVImageBufferYCbCrMatrix_ITU_R_709_2,
};
use objc2_video_toolbox::{
    VTCompressionSession, VTEncodeInfoFlags, VTSessionCopyProperty,
    VTSessionCopySupportedPropertyDictionary, VTSessionSetProperty,
    kVTCompressionPropertyKey_AllowFrameReordering, kVTCompressionPropertyKey_AllowOpenGOP,
    kVTCompressionPropertyKey_AverageBitRate, kVTCompressionPropertyKey_ColorPrimaries,
    kVTCompressionPropertyKey_DataRateLimits, kVTCompressionPropertyKey_ExpectedFrameRate,
    kVTCompressionPropertyKey_H264EntropyMode, kVTCompressionPropertyKey_MaxFrameDelayCount,
    kVTCompressionPropertyKey_MaxKeyFrameInterval,
    kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,
    kVTCompressionPropertyKey_ProfileLevel, kVTCompressionPropertyKey_Quality,
    kVTCompressionPropertyKey_RealTime, kVTCompressionPropertyKey_TransferFunction,
    kVTCompressionPropertyKey_YCbCrMatrix, kVTH264EntropyMode_CABAC,
    kVTProfileLevel_H264_High_AutoLevel, kVTProfileLevel_H264_Main_AutoLevel,
    kVTProfileLevel_HEVC_Main_AutoLevel, kVTProfileLevel_HEVC_Main10_AutoLevel,
    kVTPropertyNotSupportedErr,
    kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder,
};
use oxtrope_core::macos::send::EncodedSample;
use oxtrope_core::temp::{TempFileGuard, io_error, remove_abandoned};
use oxtrope_core::{
    CancelHandle, EncodeConfig, EncodeJob, EncodePreset, EncodeStats, ErrorContext, FrameSink,
    OutputTarget, PipelineConfig, PipelineError, PixelFormat, SinkMode, VideoCodec, catch_panic,
    log,
};

use crate::audio::Sound;
use crate::image::median;
use crate::{encoder_error, output_target};

/// Buffers of the output pool that are not inside VT: the compositor's `in_flight` (2) and the one
/// `submit_frame` holds.
const RESERVED_BUFFERS: u8 = 3;

/// Capacity of the callback → muxer channel: encoded samples (compressed data, no pool buffers); a
/// muxer that stops taking them stalls VT, which holds the in-flight tokens.
const SAMPLE_QUEUE: usize = 16;

/// What the sink, the VT callback and the muxer thread share.
struct Shared {
    /// The first error of the callback or the muxer; `submit_frame`/`finish` return it.
    error: OnceLock<PipelineError>,
    /// Encoded samples to the muxer, in VT output (decode) order; taken (closed) by
    /// `finish`/`abort` once no callback runs any more.
    samples: Mutex<Option<Sender<EncodedSample>>>,
    /// The in-flight semaphore: one token per frame inside VT, given back by the callback.
    tokens: Sender<()>,
    /// The session's `CancelHandle`; `abort` signals it too.
    cancel: CancelHandle,
    /// When each frame went into VT, by `out_idx` (the frame's `sourceFrameRefcon`), for
    /// `encode_ms_p50`: the time from `VTCompressionSessionEncodeFrame` to its callback.
    started: Mutex<HashMap<usize, Instant>>,
    encode_ms: Mutex<Vec<f64>>,
    /// Test probes: a panic in the VT callback, in the completion handler of
    /// `finishWritingWithCompletionHandler`.
    #[cfg(any(test, feature = "test-probes"))]
    probe: crate::probe::Probe,
    /// Callbacks that have run, counted before each gives its token back.
    #[cfg(test)]
    callbacks: std::sync::atomic::AtomicU32,
    /// `bytes_written` passed to `finish_limit` in `muxer::finish`.
    #[cfg(test)]
    finish_bytes: Arc<std::sync::atomic::AtomicU64>,
}

impl Shared {
    fn fail(&self, e: PipelineError) {
        if let Err(later) = self.error.set(e) {
            log::info(&format!(
                "oxtrope: later encoder error (logged only): {later}"
            ));
        }
    }

    fn error(&self) -> Option<PipelineError> {
        self.error.get().map(clone_error)
    }
}

/// A copy of an error with the same variant (so the same code) and text: the original stays in
/// `Shared` for later calls.
fn clone_error(e: &PipelineError) -> PipelineError {
    match e {
        PipelineError::Internal {
            ctx,
            msg,
            backtrace,
        } => PipelineError::Internal {
            ctx: *ctx,
            msg: msg.clone(),
            backtrace: backtrace.clone(),
        },
        PipelineError::Io { path, source } => PipelineError::Io {
            path: path.clone(),
            source: std::io::Error::new(source.kind(), source.to_string()),
        },
        PipelineError::Encoder { ctx, msg, .. } => PipelineError::Encoder {
            ctx: *ctx,
            msg: msg.clone(),
            source: None,
        },
        other => PipelineError::Encoder {
            ctx: ErrorContext::default(),
            msg: other.to_string(),
            source: None,
        },
    }
}

/// The hardware H.264 and HEVC sink (HEVC `Main10` on `x420` frames with
/// `--pixel-format=yuv420p10le`), with the sound mux.
pub struct VideoToolboxSink {
    config: EncodeConfig,
    /// The session; `None` once invalidated.
    session: Option<CFRetained<VTCompressionSession>>,
    /// Kept alive while the session may call back (its pointer is the callback's refcon).
    shared: Arc<Shared>,
    tokens: Receiver<()>,
    muxer: Option<JoinHandle<()>>,
    guard: Option<TempFileGuard>,
    /// The sink's own frame counter (`PTS = CMTimeMake(out_idx, fps)`).
    out_idx: u32,
    /// The composition frame of output frame 0 (the sound tracks shift by it).
    first_frame: Option<u32>,
    /// The sound tracks and each file's length in seconds.
    audio: Option<Sound>,
    fps: i32,
    /// `gpu_wait_ms`: the limit of every wait in the sink; past it code 4.
    wait: Duration,
}

impl std::fmt::Debug for VideoToolboxSink {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VideoToolboxSink")
            .field("config", &self.config)
            .field("out_idx", &self.out_idx)
            .finish_non_exhaustive()
    }
}

impl VideoToolboxSink {
    /// Creates the session with the profile of `config.mode`, the temporary file's lock and the
    /// muxer thread. `pipeline` gives the semaphore capacity `pool_max_buffers − encode_queue − 3`
    /// and `gpu_wait_ms`; `cancel` is the session's (`StickyError::sink_cancel`).
    pub fn new(
        config: EncodeConfig,
        pipeline: &PipelineConfig,
        cancel: CancelHandle,
    ) -> Result<Self, PipelineError> {
        let SinkMode::Video {
            ref codec,
            preset,
            ref audio,
        } = config.mode
        else {
            return Err(PipelineError::internal(format!(
                "a VideoToolbox sink for {:?}",
                config.mode
            )));
        };
        let (codec_type, quality) = match *codec {
            VideoCodec::H264 { quality } => (Codec::H264, quality),
            VideoCodec::Hevc { quality, bit10 } => {
                (if bit10 { Codec::Hevc10 } else { Codec::Hevc }, quality)
            }
            VideoCodec::X264 { .. } => {
                return Err(PipelineError::internal(
                    "a VideoToolbox sink for --codec=x264",
                ));
            }
        };
        if !(0.0..=1.0).contains(&quality) {
            return Err(PipelineError::usage(format!(
                "--quality={quality}: VideoToolbox Quality is in 0..=1"
            )));
        }
        let (Ok(width), Ok(height), Ok(fps)) = (
            i32::try_from(config.width),
            i32::try_from(config.height),
            i32::try_from(config.fps),
        ) else {
            return Err(PipelineError::usage(format!(
                "video {}x{} at {} fps",
                config.width, config.height, config.fps
            )));
        };
        if width == 0 || height == 0 || fps == 0 {
            return Err(PipelineError::usage(format!(
                "video {width}x{height} at {fps} fps"
            )));
        }
        config.mode.check_output_size(config.width, config.height)?;
        // An unsupported sound file is code 2 before the first frame.
        let audio = Sound::of(audio.as_ref())?;
        let capacity = pipeline
            .pool_max_buffers
            .checked_sub(pipeline.encode_queue)
            .and_then(|n| n.checked_sub(RESERVED_BUFFERS))
            .filter(|&n| n >= 1)
            .ok_or_else(|| {
                PipelineError::internal(format!(
                    "pool_max_buffers {} − encode_queue {} − {RESERVED_BUFFERS} leaves VT no buffer",
                    pipeline.pool_max_buffers, pipeline.encode_queue
                ))
            })?;
        let dir = config
            .output_path
            .parent()
            .unwrap_or(std::path::Path::new(""));
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
        }
        // Orphaned temporary files of dead writers go.
        remove_abandoned(dir)?;
        let guard = TempFileGuard::new(&config.output_path)?;

        let (tokens_tx, tokens_rx) = bounded::<()>(usize::from(capacity));
        for _ in 0..capacity {
            tokens_tx.send(()).expect("room for every token");
        }
        let (samples_tx, samples_rx) = bounded::<EncodedSample>(SAMPLE_QUEUE);
        let shared = Arc::new(Shared {
            error: OnceLock::new(),
            samples: Mutex::new(Some(samples_tx)),
            tokens: tokens_tx,
            cancel,
            started: Mutex::default(),
            encode_ms: Mutex::default(),
            #[cfg(any(test, feature = "test-probes"))]
            probe: crate::probe::Probe::take(&config.output_path),
            #[cfg(test)]
            callbacks: std::sync::atomic::AtomicU32::new(0),
            #[cfg(test)]
            finish_bytes: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        });
        let wait = Duration::from_millis(u64::from(pipeline.gpu_wait_ms));
        let session = create_session(
            codec_type,
            width,
            height,
            fps,
            quality,
            preset,
            capacity,
            Arc::as_ptr(&shared),
        )?;
        let muxer = {
            let shared = Arc::clone(&shared);
            let path: PathBuf = guard.tmp_path().to_path_buf();
            std::thread::Builder::new()
                .name("oxtrope-mux".into())
                .spawn(move || muxer::run(&samples_rx, &path, &shared, wait))
                .map_err(|e| PipelineError::internal(format!("muxer thread: {e}")))?
        };
        Ok(Self {
            config,
            session: Some(session),
            shared,
            tokens: tokens_rx,
            muxer: Some(muxer),
            guard: Some(guard),
            out_idx: 0,
            first_frame: None,
            audio,
            fps,
            wait,
        })
    }

    /// Takes one in-flight token: waits for the VT callback to give one back, at most `wait`,
    /// interruptible by the `CancelHandle`.
    fn acquire(&self) -> Result<(), PipelineError> {
        select! {
            recv(self.tokens) -> t => t.map_err(|_| PipelineError::internal("the token channel closed")),
            recv(self.shared.cancel.wake()) -> _ => Err(self.shared.error().unwrap_or_else(|| encoder_error("encoding cancelled"))),
            default(self.wait) => Err(self.shared.error().unwrap_or_else(|| encoder_error(format!(
                "VideoToolbox returned no frame within {} ms",
                self.wait.as_millis()
            )))),
        }
    }

    /// Ends the session: on success `CompleteFrames` flushes B-frames and callbacks first, then
    /// `Invalidate`; either way no callback runs after this, and the channel to the muxer closes.
    fn end_session(&mut self, complete: bool) -> Result<(), PipelineError> {
        let mut result = Ok(());
        if let Some(session) = self.session.take() {
            if complete {
                // SAFETY: a valid session; `kCMTimeInvalid` completes every pending frame.
                let status = unsafe { session.complete_frames(kCMTimeInvalid) };
                if status != 0 {
                    result = Err(encoder_error(format!(
                        "VTCompressionSessionCompleteFrames: OSStatus {status}"
                    )));
                }
            }
            // SAFETY: a valid session, invalidated once; the refcon (`shared`) outlives it.
            unsafe { session.invalidate() };
        }
        drop(
            self.shared
                .samples
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take(),
        );
        result
    }

    fn join_muxer(&mut self) {
        if let Some(m) = self.muxer.take()
            && m.join().is_err()
        {
            self.shared
                .fail(PipelineError::internal("the muxer thread panicked"));
        }
    }

    /// The sound pass after the video file is complete: a second temporary file with the video
    /// passed through and the mix as AAC-LC; without tracks (or with every track outside the
    /// output) the video file as it is. Returns the file to commit.
    fn mux_audio(
        &mut self,
        video: TempFileGuard,
    ) -> Result<(TempFileGuard, PathBuf), PipelineError> {
        let tmp = video.tmp_path().to_path_buf();
        let Some(sound) = self.audio.take() else {
            return Ok((video, tmp));
        };
        let first = self.first_frame.unwrap_or(0);
        let frames = self.out_idx;
        let placed = crate::audio::place(&sound.files, first, self.config.fps, frames);
        if placed.is_empty() {
            return Ok((video, tmp));
        }
        let muxed = TempFileGuard::new(&self.config.output_path)?;
        let out = muxed.tmp_path().to_path_buf();
        #[cfg(any(test, feature = "test-probes"))]
        let probe = self.shared.probe;
        let cancel = &self.shared.cancel;
        let clipped = catch_panic(|| {
            #[cfg(any(test, feature = "test-probes"))]
            probe.audio_mux(cancel);
            audio::mux(Some(&tmp), &placed, frames, &out, self.wait, cancel)
        })
        .and_then(|r| r)?;
        if let Some(at) = clipped {
            log::info(&crate::audio::clip_line(
                &placed,
                at,
                first,
                self.config.fps,
            ));
        }
        drop(video);
        Ok((muxed, out))
    }

    /// `abort` and `Drop`: invalidate, close the channel, signal the `CancelHandle` (the muxer
    /// cancels writing itself), join the muxer; the guard removes the temporary files.
    fn teardown(&mut self) {
        // Cancel first: the muxer must see it before it sees the channel close (a close alone
        // means finish).
        self.shared.cancel.cancel();
        let _ = self.end_session(false);
        self.join_muxer();
        drop(self.guard.take());
    }
}

#[cfg(test)]
impl VideoToolboxSink {
    /// The VT callbacks that have run so far.
    fn callbacks_returned(&self) -> u32 {
        self.shared
            .callbacks
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Handle to the `bytes_written` observed by `muxer::finish` for `finish_limit`.
    fn finish_bytes(&self) -> Arc<std::sync::atomic::AtomicU64> {
        Arc::clone(&self.shared.finish_bytes)
    }
}

impl FrameSink for VideoToolboxSink {
    fn output(&self) -> OutputTarget {
        output_target(&self.config)
    }

    fn submit_frame(&mut self, job: EncodeJob) -> Result<(), PipelineError> {
        if let Some(e) = self.shared.error() {
            return Err(e);
        }
        let EncodeJob { frame_idx, buffer } = job;
        crate::audio::check_consecutive(
            self.audio.as_ref().map(|s| &s.mux),
            self.first_frame,
            self.out_idx,
            frame_idx,
        )?;
        let (w, h) = (self.config.width, self.config.height);
        // The pool's format for this sink's output (`420v`, or `x420` for 10-bit HEVC).
        let (want, fourcc) = match self.output() {
            OutputTarget::P010Bt709VideoRange => (PixelFormat::P010VideoRange, "x420"),
            _ => (PixelFormat::Nv12VideoRange, "420v"),
        };
        if buffer.format() != want || buffer.width() != w || buffer.height() != h {
            return Err(PipelineError::Internal {
                ctx: ErrorContext {
                    frame: Some(frame_idx),
                    ..ErrorContext::default()
                },
                msg: format!(
                    "frame {}x{} {:?} for a {w}x{h} {fourcc} video",
                    buffer.width(),
                    buffer.height(),
                    buffer.format()
                ),
                backtrace: None,
            });
        }
        let pixels = buffer
            .pixel_buffer()
            .ok_or_else(|| PipelineError::internal("a video frame outside the output pool"))?;
        let session = self
            .session
            .as_ref()
            .ok_or_else(|| PipelineError::internal("submit_frame after the session ended"))?;
        self.acquire()?;
        let idx = self.out_idx as usize;
        self.shared
            .started
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(idx, Instant::now());
        #[cfg(any(test, feature = "test-probes"))]
        if self.shared.probe.invalidate_at(self.out_idx) {
            // SAFETY: a valid session; `end_session` invalidates it again, which VT allows.
            unsafe { session.invalidate() };
        }
        // SAFETY: `CMTimeMake` only builds a value.
        let (pts, duration) = unsafe {
            (
                CMTime::new(i64::from(self.out_idx), self.fps),
                CMTime::new(1, self.fps),
            )
        };
        // SAFETY: a valid session and a `420v`/`x420` `CVPixelBuffer` of the session's size (checked
        // above), which VT retains while it needs it; no frame properties; the refcon is an
        // integer (the frame's `out_idx`), never dereferenced; no info flags out.
        let status = unsafe {
            session.encode_frame(
                pixels.buffer(),
                pts,
                duration,
                None,
                idx as *mut c_void,
                null_mut(),
            )
        };
        if status != 0 {
            // `kVTInvalidSessionErr` (-12903) included.
            return Err(encoder_error(format!(
                "VTCompressionSessionEncodeFrame: OSStatus {status}"
            )));
        }
        self.first_frame.get_or_insert(frame_idx);
        self.out_idx += 1;
        // The pool buffer goes back here; VT holds its own reference while it needs one.
        drop(buffer);
        Ok(())
    }

    fn finish(mut self: Box<Self>) -> Result<EncodeStats, PipelineError> {
        let ended = self.end_session(true);
        self.join_muxer();
        #[cfg(any(test, feature = "test-probes"))]
        if self.shared.probe.cancel_after_mux() {
            self.shared.cancel.cancel();
        }
        if let Some(e) = self.shared.error() {
            self.teardown();
            return Err(e);
        }
        if let Err(e) = ended {
            self.teardown();
            return Err(e);
        }
        let guard = self
            .guard
            .take()
            .ok_or_else(|| PipelineError::internal("finish without a temporary file"))?;
        let (guard, tmp) = match self.mux_audio(guard) {
            Ok(g) => g,
            Err(e) => {
                self.teardown();
                return Err(e);
            }
        };
        let file = std::fs::File::open(&tmp).map_err(|e| io_error(&tmp, e))?;
        file.sync_all().map_err(|e| io_error(&tmp, e))?;
        let bytes = file.metadata().map_err(|e| io_error(&tmp, e))?.len();
        drop(file);
        // A cancel (an error elsewhere) that came after the muxer finished: the file is complete
        // but the render is not a success, so it is not committed.
        if self.shared.cancel.is_cancelled() {
            drop(guard);
            self.teardown();
            return Err(self
                .shared
                .error()
                .unwrap_or_else(|| encoder_error("encoding cancelled")));
        }
        guard.commit()?;
        let encode_ms = std::mem::take(
            &mut *self
                .shared
                .encode_ms
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        );
        Ok(EncodeStats {
            frames: self.out_idx,
            bytes,
            encode_ms_p50: median(encode_ms),
        })
    }

    fn abort(mut self: Box<Self>) {
        self.teardown();
    }
}

impl Drop for VideoToolboxSink {
    fn drop(&mut self) {
        if self.session.is_some() || self.muxer.is_some() || self.guard.is_some() {
            self.teardown();
        }
    }
}

/// `VTCompressionOutputCallback`: retains the sample and hands it to the muxer, gives the in-flight
/// token back. In `catch_panic`: never a panic across the FFI boundary.
unsafe extern "C-unwind" fn output_callback(
    refcon: *mut c_void,
    frame_refcon: *mut c_void,
    status: i32,
    flags: VTEncodeInfoFlags,
    sample: *mut CMSampleBuffer,
) {
    // SAFETY: the refcon is `Arc::as_ptr` of the sink's `Shared`, which the sink keeps alive until
    // after the session is invalidated, when no callback runs any more.
    let shared = unsafe { &*refcon.cast::<Shared>().cast_const() };
    let result = catch_panic(|| {
        objc2::rc::autoreleasepool(|_| {
            on_output(shared, frame_refcon as usize, status, flags, sample)
        })
    })
    .and_then(|r| r);
    if let Err(e) = result {
        shared.fail(e);
    }
    #[cfg(test)]
    shared
        .callbacks
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    // Always: a frame that failed is out of VT too.
    let _ = shared.tokens.try_send(());
}

fn on_output(
    shared: &Shared,
    out_idx: usize,
    status: i32,
    flags: VTEncodeInfoFlags,
    sample: *mut CMSampleBuffer,
) -> Result<(), PipelineError> {
    #[cfg(any(test, feature = "test-probes"))]
    shared.probe.in_callback();
    if let Some(start) = shared
        .started
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&out_idx)
    {
        shared
            .encode_ms
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(start.elapsed().as_secs_f64() * 1000.0);
    }
    if status != 0 {
        return Err(encoder_error(format!(
            "VTCompressionOutputCallback: OSStatus {status} (frame {out_idx} of the output)"
        )));
    }
    // Constant frame rate: a dropped frame would shift every later one.
    let sample = NonNull::new(sample)
        .filter(|_| !flags.contains(VTEncodeInfoFlags::FrameDropped))
        .ok_or_else(|| {
            encoder_error(format!(
                "VideoToolbox dropped frame {out_idx} of the output"
            ))
        })?;
    // SAFETY: VT passes a valid sample buffer for the duration of the callback; `retain` takes a
    // reference of our own (`CFRetain` in the callback).
    let sample = EncodedSample::new(unsafe { CFRetained::retain(sample) });
    let Some(tx) = shared
        .samples
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
    else {
        return Ok(());
    };
    select! {
        send(tx, sample) -> sent => sent.map_err(|_| PipelineError::internal("the muxer thread is gone")),
        // Shutdown: the sample is dropped.
        recv(shared.cancel.wake()) -> _ => Ok(()),
    }
}

/// A CoreFoundation number.
fn int(v: i32) -> CFRetained<CFNumber> {
    CFNumber::new_i32(v)
}

fn float(v: f32) -> CFRetained<CFNumber> {
    CFNumber::new_f32(v)
}

fn boolean(v: bool) -> &'static CFBoolean {
    CFBoolean::new(v)
}

/// `poll(POLLOUT)` on `fd` for at most `timeout` (the `--raw-rgba` pipe); the result is not needed:
/// the caller writes again either way.
pub(crate) fn wait_writable(fd: std::os::fd::RawFd, timeout: Duration) {
    let mut pfd = libc::pollfd {
        fd,
        events: libc::POLLOUT,
        revents: 0,
    };
    let ms = libc::c_int::try_from(timeout.as_millis()).unwrap_or(libc::c_int::MAX);
    // SAFETY: one valid `pollfd` on the stack for the duration of the call.
    let _ = unsafe { libc::poll(&raw mut pfd, 1, ms) };
}

/// The VideoToolbox codec of a sink: `Hevc10` is HEVC `Main10` on `x420` frames
/// (`--pixel-format=yuv420p10le`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Codec {
    H264,
    Hevc,
    Hevc10,
}

/// Creates the hardware session of `codec` and sets the profile (each property only when the
/// session lists it; `kVTPropertyNotSupportedErr` on an optional one is a log line), the BT.709
/// keys and `MaxFrameDelayCount` = capacity − 1.
#[expect(
    clippy::too_many_arguments,
    reason = "the profile and the pool's capacity"
)]
fn create_session(
    codec: Codec,
    width: i32,
    height: i32,
    fps: i32,
    quality: f32,
    preset: EncodePreset,
    capacity: u8,
    refcon: *const Shared,
) -> Result<CFRetained<VTCompressionSession>, PipelineError> {
    // SAFETY: VideoToolbox's own key constant.
    let hw_key = unsafe { kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder };
    let spec = CFDictionary::<CFString, CFType>::from_slices(&[hw_key], &[boolean(true).as_ref()]);
    let mut out: *mut VTCompressionSession = null_mut();
    // SAFETY: the encoder specification maps a VT key to a `CFBoolean`; no source pixel buffer
    // attributes and no data allocator; the callback matches `VTCompressionOutputCallback`; the
    // refcon is the sink's `Shared`, alive until after `invalidate`; `out` is a valid pointer.
    let status = unsafe {
        VTCompressionSession::create(
            None,
            width,
            height,
            match codec {
                Codec::H264 => kCMVideoCodecType_H264,
                Codec::Hevc | Codec::Hevc10 => kCMVideoCodecType_HEVC,
            },
            Some(spec.as_opaque()),
            None,
            None,
            Some(output_callback),
            refcon.cast_mut().cast(),
            NonNull::from(&mut out),
        )
    };
    let session = NonNull::new(out).filter(|_| status == 0).ok_or_else(|| {
        encoder_error(format!(
            "VTCompressionSessionCreate (hardware {codec:?}, {width}x{height}): OSStatus {status}"
        ))
    })?;
    // SAFETY: a `Create` function returns a +1 reference.
    let session: CFRetained<VTCompressionSession> = unsafe { CFRetained::from_raw(session) };
    let props = Properties::of(&session)?;

    let final_ = preset == EncodePreset::Final;
    // SAFETY: VideoToolbox's and CoreVideo's own constants, each value of the type VT documents
    // for its key (`CFString` enumerations, `CFBoolean`s, `CFNumber`s, a `CFArray` of numbers).
    unsafe {
        let profile = match (codec, final_) {
            (Codec::H264, true) => kVTProfileLevel_H264_High_AutoLevel,
            (Codec::H264, false) => kVTProfileLevel_H264_Main_AutoLevel,
            (Codec::Hevc, _) => kVTProfileLevel_HEVC_Main_AutoLevel,
            // `Main10` for 10-bit, in either preset (the Draft keys stay the preset's).
            (Codec::Hevc10, _) => kVTProfileLevel_HEVC_Main10_AutoLevel,
        };
        props.set(kVTCompressionPropertyKey_ProfileLevel, profile.as_ref())?;
        props.set(kVTCompressionPropertyKey_RealTime, boolean(false).as_ref())?;
        props.set(
            kVTCompressionPropertyKey_AllowFrameReordering,
            boolean(final_).as_ref(),
        )?;
        props.set(
            kVTCompressionPropertyKey_AllowOpenGOP,
            boolean(false).as_ref(),
        )?;
        props.set(
            kVTCompressionPropertyKey_MaxKeyFrameInterval,
            int(fps.saturating_mul(2)).as_ref(),
        )?;
        if final_ {
            if codec == Codec::H264 {
                props.set(
                    kVTCompressionPropertyKey_H264EntropyMode,
                    kVTH264EntropyMode_CABAC.as_ref(),
                )?;
            }
            props.set(
                kVTCompressionPropertyKey_ExpectedFrameRate,
                int(fps).as_ref(),
            )?;
        } else {
            props.set(
                kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,
                boolean(true).as_ref(),
            )?;
        }
        if !props.set(kVTCompressionPropertyKey_Quality, float(quality).as_ref())? {
            // Without `Quality`, `AverageBitRate` + `DataRateLimits` (1 s window).
            let bits = average_bit_rate(width, height, fps, quality);
            props.set(kVTCompressionPropertyKey_AverageBitRate, int(bits).as_ref())?;
            let limit_bytes = int(bits / 8 * 3 / 2);
            let window = float(1.0);
            let limits = CFArray::<CFNumber>::from_objects(&[&*limit_bytes, &*window]);
            props.set(kVTCompressionPropertyKey_DataRateLimits, limits.as_ref())?;
        }
        // VT may hold at most capacity − 1 frames before it outputs one. An encoder that fixes the
        // value (M4 H.264: read-only, -12900 on set; 3 with frame reordering, 0 without) is checked
        // by reading it back.
        let max_delay = i32::from(capacity) - 1;
        props.set_quietly(
            kVTCompressionPropertyKey_MaxFrameDelayCount,
            int(max_delay).as_ref(),
        )?;
        match props.get_i64(kVTCompressionPropertyKey_MaxFrameDelayCount)? {
            Some(n) if (0..=i64::from(max_delay)).contains(&n) => {}
            other => {
                return Err(encoder_error(format!(
                    "VideoToolbox may hold {} frames before its first output; the output pool \
                     leaves it {max_delay}",
                    other.map_or_else(|| "an unknown number of".to_owned(), |n| n.to_string())
                )));
            }
        }
        props.set(
            kVTCompressionPropertyKey_ColorPrimaries,
            kCVImageBufferColorPrimaries_ITU_R_709_2.as_ref(),
        )?;
        props.set(
            kVTCompressionPropertyKey_TransferFunction,
            kCVImageBufferTransferFunction_ITU_R_709_2.as_ref(),
        )?;
        props.set(
            kVTCompressionPropertyKey_YCbCrMatrix,
            kCVImageBufferYCbCrMatrix_ITU_R_709_2.as_ref(),
        )?;
    }
    // SAFETY: a valid session.
    let status = unsafe { session.prepare_to_encode_frames() };
    if status != 0 {
        return Err(encoder_error(format!(
            "VTCompressionSessionPrepareToEncodeFrames: OSStatus {status}"
        )));
    }
    Ok(session)
}

/// The fallback bit rate: 0.1 bit per pixel per frame at `Quality` 0.85, in proportion to
/// `quality`, at least 1 Mbit/s. The 0.85 is the scale's fixed point for every profile, not a
/// profile's default.
fn average_bit_rate(width: i32, height: i32, fps: i32, quality: f32) -> i32 {
    let bits =
        f64::from(width) * f64::from(height) * f64::from(fps) * 0.1 * f64::from(quality) / 0.85;
    bits.clamp(1e6, f64::from(i32::MAX)) as i32
}

const NOT_SUPPORTED: i32 = kVTPropertyNotSupportedErr;

/// The session's supported properties (each property is set only when listed).
struct Properties<'a> {
    session: &'a VTCompressionSession,
    supported: CFRetained<CFDictionary>,
}

impl<'a> Properties<'a> {
    fn of(session: &'a VTCompressionSession) -> Result<Self, PipelineError> {
        let mut dict: *const CFDictionary = std::ptr::null();
        // SAFETY: a valid session and a valid pointer to a dictionary pointer.
        let status = unsafe {
            VTSessionCopySupportedPropertyDictionary(session.as_ref(), NonNull::from(&mut dict))
        };
        let dict = NonNull::new(dict.cast_mut())
            .filter(|_| status == 0)
            .ok_or_else(|| {
                encoder_error(format!(
                    "VTSessionCopySupportedPropertyDictionary: OSStatus {status}"
                ))
            })?;
        Ok(Self {
            session,
            // SAFETY: a `Copy` function returns a +1 reference.
            supported: unsafe { CFRetained::from_raw(dict) },
        })
    }

    /// Sets `key` if the session lists it. `false`: not listed or `kVTPropertyNotSupportedErr`
    /// (a log line); another status is code 4.
    ///
    /// # Safety
    ///
    /// `value` has the type VideoToolbox documents for `key`.
    unsafe fn set(&self, key: &CFString, value: &CFType) -> Result<bool, PipelineError> {
        // SAFETY: the caller's contract.
        unsafe { self.set_logged(key, value, true) }
    }

    /// [`Properties::set`] without the log line for `kVTPropertyNotSupportedErr`, for a property
    /// whose effective value the caller reads back and checks.
    ///
    /// # Safety
    ///
    /// As [`Properties::set`].
    unsafe fn set_quietly(&self, key: &CFString, value: &CFType) -> Result<bool, PipelineError> {
        // SAFETY: the caller's contract.
        unsafe { self.set_logged(key, value, false) }
    }

    /// The session's value of `key` as an integer; `None` if it has none or it is not a number.
    fn get_i64(&self, key: &CFString) -> Result<Option<i64>, PipelineError> {
        let mut value: *const CFType = std::ptr::null();
        // SAFETY: a valid session and key, and a valid pointer to a CF object pointer (a +1
        // reference on success).
        let status = unsafe {
            VTSessionCopyProperty(self.session.as_ref(), key, None, (&raw mut value).cast())
        };
        if status != 0 {
            return Ok(None);
        }
        let Some(value) = NonNull::new(value.cast_mut()) else {
            return Ok(None);
        };
        // SAFETY: a `Copy` function returns a +1 reference.
        let value: CFRetained<CFType> = unsafe { CFRetained::from_raw(value) };
        Ok(value.downcast_ref::<CFNumber>().and_then(CFNumber::as_i64))
    }

    /// # Safety
    ///
    /// As [`Properties::set`].
    unsafe fn set_logged(
        &self,
        key: &CFString,
        value: &CFType,
        log_unsupported: bool,
    ) -> Result<bool, PipelineError> {
        // SAFETY: the dictionary's keys are `CFString`s; the key pointer is only compared.
        let listed = unsafe {
            self.supported
                .cast_unchecked::<CFString, CFType>()
                .contains_key(key)
        };
        if !listed {
            log::info(&format!(
                "oxtrope: VideoToolbox does not list {key}; left at its default"
            ));
            return Ok(false);
        }
        // SAFETY: a valid session; the caller passes a value of the key's type.
        let status = unsafe { VTSessionSetProperty(self.session.as_ref(), key, Some(value)) };
        match status {
            0 => Ok(true),
            NOT_SUPPORTED => {
                if log_unsupported {
                    log::info(&format!(
                        "oxtrope: VideoToolbox does not support {key} here (-12900); left at its \
                         default"
                    ));
                }
                Ok(false)
            }
            _ => Err(encoder_error(format!(
                "VTSessionSetProperty({key}): OSStatus {status}"
            ))),
        }
    }
}
