//! The muxer thread of `VideoToolboxSink`: it owns the `AVAssetWriter`, starts it lazily on the
//! first encoded sample (VT gives no format description before the first frame), appends the
//! samples pass-through (`outputSettings: nil`) in VT output order, and finishes or cancels the
//! file itself. Every `AVAssetWriter` call runs under `objc2::exception::catch` (an `NSException` →
//! `PipelineError::Encoder`), every loop iteration in an autorelease pool, and the completion
//! handler in `catch_panic`.

use std::panic::AssertUnwindSafe;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use block2::RcBlock;
use crossbeam_channel::{Receiver, bounded, select};
use objc2::rc::Retained;
use objc2_av_foundation::{
    AVAssetWriter, AVAssetWriterInput, AVAssetWriterStatus, AVFileTypeMPEG4, AVMediaTypeVideo,
};
use objc2_core_media::kCMTimeZero;
use objc2_foundation::{NSString, NSURL};
use oxtrope_core::macos::send::EncodedSample;
use oxtrope_core::{PipelineError, catch_panic};

use super::Shared;
use crate::encoder_error;

/// How often the muxer looks at `isReadyForMoreMediaData` while it is `false`.
const READY_POLL: Duration = Duration::from_millis(1);

/// The rate `finishWriting` is given to rewrite the file (with `shouldOptimizeForNetworkUse` it
/// moves the `moov` atom before `mdat`, so it reads and writes the whole file): 50 MB/s.
const FINISH_REWRITE_BYTES_PER_S: u64 = 50_000_000;

/// The limit of the wait for `finishWritingWithCompletionHandler`: `gpu_wait_ms + bytes_written /
/// 50 MB/s`.
pub(super) fn finish_limit(wait: Duration, bytes_written: u64) -> Duration {
    wait + Duration::from_secs_f64(bytes_written as f64 / FINISH_REWRITE_BYTES_PER_S as f64)
}

/// How the loop ended.
enum End {
    /// The channel closed without a cancel: finish the file.
    Finish,
    /// The `CancelHandle` (an error elsewhere, `abort`): cancel the file.
    Cancel,
}

struct Writer {
    writer: Retained<AVAssetWriter>,
    input: Retained<AVAssetWriterInput>,
    /// Cumulative encoded sample bytes appended to `input`. With `shouldOptimizeForNetworkUse`,
    /// `AVAssetWriter` writes to a hidden sibling file until `finishWriting` renames it onto
    /// `path`, so `metadata(path)` is 0 before `finishWriting`.
    bytes_appended: u64,
}

/// The thread body: errors go to `shared` (the sink returns them); after an error or a cancel the
/// thread keeps taking samples until the channel closes, so the VT callback never blocks on it.
pub(super) fn run(samples: &Receiver<EncodedSample>, path: &Path, shared: &Shared, wait: Duration) {
    let mut writer: Option<Writer> = None;
    // `finishWriting` was called and its completion handler has not run (its limit passed).
    let finishing = AtomicBool::new(false);
    let outcome = catch_panic(|| mux(samples, path, shared, wait, &mut writer)).and_then(|r| r);
    let finished = match outcome {
        Ok(End::Finish) => match catch_panic(|| {
            objc2::rc::autoreleasepool(|_| finish(writer.as_ref(), path, shared, wait, &finishing))
        }) {
            Ok(Ok(())) => true,
            Ok(Err(e)) | Err(e) => {
                shared.fail(e);
                false
            }
        },
        Ok(End::Cancel) => {
            // A cancelled file is never a result: `finish` must not commit it.
            shared.fail(encoder_error("encoding cancelled"));
            false
        }
        Err(e) => {
            shared.fail(e);
            false
        }
    };
    // Never `cancelWriting` while `finishWriting` still runs; the guard removes the files after the
    // join.
    if !finished
        && !finishing.load(Ordering::Acquire)
        && let Some(w) = &writer
    {
        // The muxer thread itself cancels writing (never the `encode` thread).
        let _ = objc2::rc::autoreleasepool(|_| {
            objc(|| {
                // SAFETY: a writer of this thread; cancelling is allowed in any state.
                unsafe { w.writer.cancelWriting() };
                Ok(())
            })
        });
    }
    // The writer and its input autorelease AVFoundation objects as they go (their KVO and
    // notification observers).
    objc2::rc::autoreleasepool(|_| drop(writer));
    while samples.recv().is_ok() {}
}

fn mux(
    samples: &Receiver<EncodedSample>,
    path: &Path,
    shared: &Shared,
    wait: Duration,
    writer: &mut Option<Writer>,
) -> Result<End, PipelineError> {
    loop {
        let sample = select! {
            recv(samples) -> s => s.ok(),
            recv(shared.cancel.wake()) -> _ => return Ok(End::Cancel),
        };
        let Some(sample) = sample else {
            // A cancel before the close (`abort`) wins over the close.
            return Ok(if shared.cancel.is_cancelled() {
                End::Cancel
            } else {
                End::Finish
            });
        };
        let cancelled = objc2::rc::autoreleasepool(|_| -> Result<bool, PipelineError> {
            if writer.is_none() {
                *writer = Some(start(path, &sample)?);
            }
            let w = writer.as_mut().expect("started above");
            if !wait_ready(w, shared, wait)? {
                return Ok(true);
            }
            append(w, &sample)?;
            Ok(false)
        })?;
        if cancelled {
            return Ok(End::Cancel);
        }
    }
}

/// Runs `f` under `objc2::exception::catch`: an `NSException` is `PipelineError::Encoder`.
pub(super) fn objc<T>(f: impl FnOnce() -> Result<T, PipelineError>) -> Result<T, PipelineError> {
    objc2::exception::catch(AssertUnwindSafe(f))
        .map_err(|e| encoder_error(format!("AVAssetWriter: Objective-C exception {e:?}")))?
}

pub(super) fn writer_error(what: &str, writer: &AVAssetWriter) -> PipelineError {
    // SAFETY: a writer of this thread.
    let why = unsafe { writer.error() }.map_or_else(
        || "no error".to_owned(),
        |e| e.localizedDescription().to_string(),
    );
    // SAFETY: as above.
    let status = unsafe { writer.status() }.0;
    encoder_error(format!("AVAssetWriter {what}: status {status}: {why}"))
}

/// The lazy start: the writer on the temporary path (which must not exist), `.mp4` with
/// `shouldOptimizeForNetworkUse` (the `moov` atom first), one video input with `outputSettings:
/// nil` and the first sample's format description as the hint, `expectsMediaDataInRealTime = NO`,
/// `startWriting`, `startSession(atSourceTime: .zero)`.
fn start(path: &Path, first: &EncodedSample) -> Result<Writer, PipelineError> {
    objc(|| {
        // SAFETY: a valid sample buffer from VT.
        let hint = unsafe { first.sample().format_description() }
            .ok_or_else(|| encoder_error("the first encoded sample has no format description"))?;
        let path_str = path
            .to_str()
            .ok_or_else(|| PipelineError::internal(format!("path {}", path.display())))?;
        let url = NSURL::fileURLWithPath(&NSString::from_str(path_str));
        // SAFETY: AVFoundation's own constants (present on every supported macOS).
        let (mp4, video) = unsafe { (AVFileTypeMPEG4, AVMediaTypeVideo) };
        let (Some(mp4), Some(video)) = (mp4, video) else {
            return Err(encoder_error(
                "AVFoundation without AVFileTypeMPEG4/AVMediaTypeVideo",
            ));
        };
        // SAFETY: a file URL and a file type AVAssetWriter writes.
        let writer = unsafe { AVAssetWriter::assetWriterWithURL_fileType_error(&url, mp4) }
            .map_err(|e| {
                encoder_error(format!(
                    "AVAssetWriter at {}: {}",
                    path.display(),
                    e.localizedDescription()
                ))
            })?;
        // SAFETY: the writer is new and unstarted; the input gets no output settings (pass-through)
        // and the format description of the samples it will take.
        unsafe {
            writer.setShouldOptimizeForNetworkUse(true);
            let input =
                AVAssetWriterInput::assetWriterInputWithMediaType_outputSettings_sourceFormatHint(
                    video,
                    None,
                    Some(&hint),
                );
            input.setExpectsMediaDataInRealTime(false);
            if !writer.canAddInput(&input) {
                return Err(writer_error("cannot add the video input", &writer));
            }
            writer.addInput(&input);
            if !writer.startWriting() {
                return Err(writer_error("startWriting", &writer));
            }
            writer.startSessionAtSourceTime(kCMTimeZero);
            Ok(Writer {
                writer,
                input,
                bytes_appended: 0,
            })
        }
    })
}

/// Waits until `isReadyForMoreMediaData` (`append` on `false` throws), at most `wait`, with the
/// `CancelHandle`. `false`: cancelled.
fn wait_ready(w: &Writer, shared: &Shared, wait: Duration) -> Result<bool, PipelineError> {
    let deadline = Instant::now() + wait;
    loop {
        // SAFETY: an input of this thread's writer.
        if objc(|| Ok(unsafe { w.input.isReadyForMoreMediaData() }))? {
            return Ok(true);
        }
        if shared.cancel.is_cancelled() {
            return Ok(false);
        }
        // SAFETY: a writer of this thread.
        if unsafe { w.writer.status() } == AVAssetWriterStatus::Failed {
            return Err(writer_error("while waiting for the input", &w.writer));
        }
        if Instant::now() >= deadline {
            return Err(encoder_error(format!(
                "AVAssetWriter took no sample within {} ms",
                wait.as_millis()
            )));
        }
        std::thread::sleep(READY_POLL);
    }
}

/// One pass-through append; the status is checked after it.
fn append(w: &mut Writer, sample: &EncodedSample) -> Result<(), PipelineError> {
    objc(|| {
        // SAFETY: a started writer, its ready input and a sample of the hinted format.
        let ok = unsafe { w.input.appendSampleBuffer(sample.sample()) };
        // SAFETY: a writer of this thread.
        if !ok || unsafe { w.writer.status() } == AVAssetWriterStatus::Failed {
            return Err(writer_error("appendSampleBuffer", &w.writer));
        }
        // SAFETY: a valid sample buffer from VT.
        let sample_bytes = unsafe { sample.sample().total_sample_size() };
        w.bytes_appended = w
            .bytes_appended
            .saturating_add(u64::try_from(sample_bytes).unwrap_or(u64::MAX));
        Ok(())
    })
}

/// `markAsFinished` and `finishWritingWithCompletionHandler` (its block in an autorelease pool and
/// `catch_panic`), waited at most [`finish_limit`] of the bytes written (past it code 4). A cancel
/// does not end this wait: `cancelWriting` must not race the rewrite. `finishing` stays `true` if
/// the limit passed with the handler not run.
fn finish(
    writer: Option<&Writer>,
    path: &Path,
    #[cfg_attr(not(any(test, feature = "test-probes")), expect(unused_variables))] shared: &Shared,
    wait: Duration,
    finishing: &AtomicBool,
) -> Result<(), PipelineError> {
    let Some(w) = writer else {
        // No sample reached the muxer: an empty file is the encoder's failure (a Video session with
        // no frame is refused before, at `configure` or `finish`, with code 2).
        return Err(encoder_error("finish with no encoded frame"));
    };
    let bytes_written = std::fs::metadata(path)
        .map_or(0, |m| m.len())
        .max(w.bytes_appended);
    #[cfg(test)]
    shared.finish_bytes.store(bytes_written, Ordering::SeqCst);
    let limit = finish_limit(wait, bytes_written);
    let (done_tx, done_rx) = bounded::<Result<(), PipelineError>>(1);
    #[cfg(any(test, feature = "test-probes"))]
    let panic_in_handler = shared.probe.panic_in_handler();
    let handler = RcBlock::new(move || {
        let r = catch_panic(|| {
            objc2::rc::autoreleasepool(|_| {
                #[cfg(any(test, feature = "test-probes"))]
                if panic_in_handler {
                    panic!("finishWriting completion probe");
                }
            })
        });
        let _ = done_tx.try_send(r);
    });
    objc(|| {
        // SAFETY: a started writer of this thread whose appends have all returned; the block is
        // `Send` (it sends on a channel) and AVFoundation copies it.
        unsafe {
            w.input.markAsFinished();
            finishing.store(true, Ordering::Release);
            w.writer.finishWritingWithCompletionHandler(&handler);
        }
        Ok(())
    })
    // An exception from either call: no rewrite runs, so the writer may be cancelled.
    .inspect_err(|_| finishing.store(false, Ordering::Release))?;
    let done = select! {
        recv(done_rx) -> r => {
            finishing.store(false, Ordering::Release);
            r.unwrap_or_else(|_| Err(PipelineError::internal("the completion handler was dropped")))
        }
        default(limit) => Err(encoder_error(format!(
            "AVAssetWriter did not finish writing {bytes_written} bytes within {} ms",
            limit.as_millis()
        ))),
    };
    done?;
    // SAFETY: a writer of this thread.
    if unsafe { w.writer.status() } != AVAssetWriterStatus::Completed {
        return Err(writer_error("finishWriting", &w.writer));
    }
    Ok(())
}
