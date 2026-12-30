//! `VideoToolboxSink` on `420v` frames made on the CPU (no compositor, no JS): the atomic write,
//! `abort`, the in-flight semaphore's limit and cancel, panics in the VT callback and the
//! `finishWriting` completion handler, the refusals of the configuration. The container checks run
//! on compositor frames in `oxtrope-engine` (`pipeline::video_tests`).

use std::fs;
use std::path::{Path, PathBuf};
use std::ptr::{NonNull, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use objc2_core_foundation::{CFDictionary, CFRetained, CFString, CFType};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferCreate, CVPixelBufferGetBaseAddressOfPlane,
    CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeightOfPlane,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
    kCVPixelBufferIOSurfacePropertiesKey, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
};
use oxtrope_core::macos::send::PixelBuffer;
use oxtrope_core::temp::TMP_DIR;
use oxtrope_core::{
    CancelHandle, EncodeConfig, EncodeJob, EncodePreset, FrameBuffer, FrameSink, PipelineConfig,
    SinkMode, VideoCodec,
};

use super::VideoToolboxSink;
use crate::probe::Probe;

pub(super) fn fresh_dir(name: &str) -> PathBuf {
    static N: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "ox-vt-{name}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

pub(super) fn tmp_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = match fs::read_dir(dir.join(TMP_DIR)) {
        Ok(entries) => entries
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect(),
        Err(_) => vec![],
    };
    names.sort();
    names
}

fn config(path: &Path, w: u32, h: u32) -> EncodeConfig {
    EncodeConfig {
        output_path: path.to_path_buf(),
        width: w,
        height: h,
        fps: 30,
        mode: SinkMode::Video {
            codec: VideoCodec::h264(EncodePreset::Final),
            preset: EncodePreset::Final,
            audio: None,
        },
    }
}

/// A `420v` IOSurface-backed frame: a horizontal luma ramp moving with `i`, neutral chroma.
pub(super) fn frame(w: u32, h: u32, i: u32) -> FrameBuffer {
    let empty: CFRetained<CFDictionary<CFString, CFType>> = CFDictionary::empty();
    // SAFETY: CoreVideo's own key constant.
    let attrs = CFDictionary::<CFString, CFType>::from_slices(
        &[unsafe { kCVPixelBufferIOSurfacePropertiesKey }],
        &[empty.as_ref()],
    );
    let mut out: *mut CVPixelBuffer = null_mut();
    // SAFETY: valid sizes, a format CoreVideo knows, attributes of the documented types, a valid
    // pointer to a buffer pointer.
    let status = unsafe {
        CVPixelBufferCreate(
            None,
            w as usize,
            h as usize,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            Some(attrs.as_opaque()),
            NonNull::from(&mut out),
        )
    };
    assert_eq!(status, 0);
    // SAFETY: a `Create` function returns a +1 reference.
    let buf = unsafe { CFRetained::from_raw(NonNull::new(out).unwrap()) };
    // SAFETY: lock/unlock pair around writes inside each plane's `bytesPerRow × height` bytes.
    unsafe {
        assert_eq!(
            CVPixelBufferLockBaseAddress(&buf, CVPixelBufferLockFlags::empty()),
            0
        );
        for plane in 0..2 {
            let base = CVPixelBufferGetBaseAddressOfPlane(&buf, plane).cast::<u8>();
            let stride = CVPixelBufferGetBytesPerRowOfPlane(&buf, plane);
            let rows = CVPixelBufferGetHeightOfPlane(&buf, plane);
            let data = std::slice::from_raw_parts_mut(base, stride * rows);
            for (r, row) in data.chunks_mut(stride).enumerate() {
                for (x, b) in row.iter_mut().enumerate() {
                    *b = if plane == 0 {
                        (16 + (x as u32 + r as u32 + i * 4) % 220) as u8
                    } else {
                        128
                    };
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(&buf, CVPixelBufferLockFlags::empty());
    }
    FrameBuffer::from_pixel_buffer(PixelBuffer::new(buf)).unwrap()
}

pub(super) fn submit(
    sink: &mut dyn FrameSink,
    w: u32,
    h: u32,
    n: u32,
) -> Result<(), oxtrope_core::PipelineError> {
    for i in 0..n {
        sink.submit_frame(EncodeJob {
            frame_idx: 100 + i,
            buffer: frame(w, h, i),
        })?;
    }
    Ok(())
}

/// While the sink writes, the output does not exist and the data and lock files are in
/// `.oxtrope-tmp/`; after `finish` only the output is left, with the bytes `EncodeStats` reports.
/// The output starts with `ftyp`.
#[test]
fn finish_renames_the_temporary_mp4_over_the_output() {
    let dir = fresh_dir("finish");
    let out = dir.join("clip.mp4");
    let mut sink = Box::new(
        VideoToolboxSink::new(
            config(&out, 64, 48),
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )
        .unwrap(),
    );
    submit(&mut *sink, 64, 48, 30).unwrap();
    assert!(!out.exists());
    let names = tmp_names(&dir);
    assert!(
        names.iter().any(|n| n.ends_with(".lock")) && names.iter().any(|n| n.ends_with(".tmp.mp4")),
        "{names:?}"
    );
    let stats = sink.finish().unwrap();
    assert_eq!(stats.frames, 30);
    let bytes = fs::read(&out).unwrap();
    assert_eq!(stats.bytes, bytes.len() as u64);
    assert_eq!(&bytes[4..8], b"ftyp");
    assert!(stats.encode_ms_p50 > 0.0);
    assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    let _ = fs::remove_dir_all(&dir);
}

/// `abort` (and a sink dropped without `finish`) leaves no output and no temporary files.
#[test]
fn abort_and_drop_leave_no_files() {
    for drop_only in [false, true] {
        let dir = fresh_dir("abort");
        let out = dir.join("clip.mp4");
        let mut sink = Box::new(
            VideoToolboxSink::new(
                config(&out, 64, 48),
                &PipelineConfig::VIDEO,
                CancelHandle::new(),
            )
            .unwrap(),
        );
        submit(&mut *sink, 64, 48, 8).unwrap();
        if drop_only {
            drop(sink);
        } else {
            sink.abort();
        }
        assert!(!out.exists());
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}

/// `kVTInvalidSessionErr` (-12903) from `VTCompressionSessionEncodeFrame` is an encoder error (code
/// 4); `abort` then leaves no output and no `*.tmp.*`.
#[test]
fn an_invalid_vt_session_is_code_4_without_files() {
    let dir = fresh_dir("invalid");
    let out = dir.join("clip.mp4");
    Probe::arm(Probe {
        invalidate_at: Some(3),
        ..Probe::default()
    });
    let mut sink = Box::new(
        VideoToolboxSink::new(
            config(&out, 64, 48),
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )
        .unwrap(),
    );
    let e = submit(&mut *sink, 64, 48, 8).unwrap_err();
    assert_eq!((e.code(), e.exit_code()), ("OX_ENCODER", 4), "{e}");
    assert!(e.to_string().contains("-12903"), "{e}");
    sink.abort();
    assert!(!out.exists());
    assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    let _ = fs::remove_dir_all(&dir);
}

/// A panic in `VTCompressionOutputCallback` is caught there and becomes `Internal` (code 6),
/// returned by the sink's next call; the files go.
#[test]
fn a_panic_in_the_vt_callback_is_internal() {
    oxtrope_core::install_panic_hook();
    let dir = fresh_dir("cb-panic");
    let out = dir.join("clip.mp4");
    Probe::arm(Probe {
        panic_in_callback: true,
        ..Probe::default()
    });
    let mut sink = Box::new(
        VideoToolboxSink::new(
            config(&out, 64, 48),
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )
        .unwrap(),
    );
    let err = match submit(&mut *sink, 64, 48, 12) {
        Err(e) => {
            sink.abort();
            e
        }
        Ok(()) => sink.finish().unwrap_err(),
    };
    assert_eq!(err.exit_code(), 6, "{err}");
    assert!(
        err.to_string().contains("panic: VT callback probe"),
        "{err}"
    );
    assert!(
        err.backtrace()
            .is_some_and(|b| b.contains("output_callback")),
        "{err:?}"
    );
    assert!(!out.exists());
    assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    let _ = fs::remove_dir_all(&dir);
}

/// A panic in the completion handler of `finishWritingWithCompletionHandler` is caught there:
/// `finish` fails with `Internal` and the files go.
#[test]
fn a_panic_in_the_finish_handler_is_internal() {
    oxtrope_core::install_panic_hook();
    let dir = fresh_dir("fin-panic");
    let out = dir.join("clip.mp4");
    Probe::arm(Probe {
        panic_in_handler: true,
        ..Probe::default()
    });
    let mut sink = Box::new(
        VideoToolboxSink::new(
            config(&out, 64, 48),
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )
        .unwrap(),
    );
    submit(&mut *sink, 64, 48, 4).unwrap();
    let err = sink.finish().unwrap_err();
    assert_eq!(err.exit_code(), 6, "{err}");
    assert!(
        err.to_string().contains("finishWriting completion probe"),
        "{err}"
    );
    assert!(!out.exists());
    assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    let _ = fs::remove_dir_all(&dir);
}

/// Submits frames until one fails: the number that went in and the error.
fn submit_until_error(
    sink: &mut VideoToolboxSink,
    w: u32,
    h: u32,
) -> (u32, oxtrope_core::PipelineError) {
    for i in 0..64 {
        if let Err(e) = sink.submit_frame(EncodeJob {
            frame_idx: 100 + i,
            buffer: frame(w, h, i),
        }) {
            return (i, e);
        }
    }
    panic!("64 frames went in with every callback held");
}

/// At most `pool_max_buffers − encode_queue − 3` frames are inside VT (video: 10 − 2 − 3 = 5,
/// draft: 7 − 2 − 3 = 2); with the callback held, the next `submit_frame` waits at most
/// `gpu_wait_ms` (code 4 past it), and the session's `CancelHandle` ends the wait at once.
#[test]
fn the_in_flight_limit_waits_gpu_wait_ms_and_yields_to_cancel() {
    let hold = Probe {
        callback_delay: Some(Duration::from_secs(1)),
        ..Probe::default()
    };
    let cfg = |out: &Path, preset: EncodePreset| EncodeConfig {
        mode: SinkMode::Video {
            codec: VideoCodec::h264(preset),
            preset,
            audio: None,
        },
        ..config(out, 64, 48)
    };

    let dir = fresh_dir("limit");
    for (preset, pipeline, capacity) in [
        (EncodePreset::Draft, PipelineConfig::DRAFT, 2),
        (EncodePreset::Final, PipelineConfig::VIDEO, 5),
    ] {
        let pipeline = PipelineConfig {
            gpu_wait_ms: 300,
            ..pipeline
        };
        Probe::arm(hold);
        let mut sink = Box::new(
            VideoToolboxSink::new(
                cfg(&dir.join("a.mp4"), preset),
                &pipeline,
                CancelHandle::new(),
            )
            .unwrap(),
        );
        let start = Instant::now();
        let (went_in, err) = submit_until_error(&mut sink, 64, 48);
        let waited = start.elapsed();
        // Inside VT when the wait ran out: the frames that went in less those whose callback
        // returned (VT may run the first callback inside the first `EncodeFrame`).
        assert_eq!(
            went_in - sink.callbacks_returned(),
            capacity,
            "{preset:?}: {went_in} went in"
        );
        assert_eq!(err.exit_code(), 4, "{err}");
        assert!(err.to_string().contains("within 300 ms"), "{err}");
        assert!(waited >= Duration::from_millis(300), "{waited:?}");
        sink.abort();
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    }

    let cancel = CancelHandle::new();
    Probe::arm(hold);
    let long = PipelineConfig {
        gpu_wait_ms: 60_000,
        ..PipelineConfig::DRAFT
    };
    let mut sink = Box::new(
        VideoToolboxSink::new(
            cfg(&dir.join("b.mp4"), EncodePreset::Draft),
            &long,
            cancel.clone(),
        )
        .unwrap(),
    );
    let canceller = {
        let cancel = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            cancel.cancel();
        })
    };
    let start = Instant::now();
    let err = submit(&mut *sink, 64, 48, 6).unwrap_err();
    assert!(
        start.elapsed() < Duration::from_secs(5),
        "{:?}",
        start.elapsed()
    );
    assert_eq!(err.exit_code(), 4, "{err}");
    canceller.join().unwrap();
    sink.abort();
    assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    let _ = fs::remove_dir_all(&dir);
}

/// A cancel while `finish` runs fails it with the cancel and leaves no output and no temporary
/// files: once while the callbacks are still held inside `CompleteFrames` (the muxer cancels the
/// file), once after the muxer finished a complete file and before the rename (the file is complete
/// but not committed).
#[test]
fn a_cancel_during_finish_fails_it_and_leaves_no_files() {
    for late in [false, true] {
        let dir = fresh_dir("fin-cancel");
        let out = dir.join("clip.mp4");
        let cancel = CancelHandle::new();
        Probe::arm(Probe {
            callback_delay: (!late).then_some(Duration::from_millis(300)),
            cancel_after_mux: late,
            ..Probe::default()
        });
        let mut sink = Box::new(
            VideoToolboxSink::new(config(&out, 64, 48), &PipelineConfig::VIDEO, cancel.clone())
                .unwrap(),
        );
        submit(&mut *sink, 64, 48, 4).unwrap();
        let canceller = (!late).then(|| {
            let cancel = cancel.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(100));
                cancel.cancel();
            })
        });
        let err = sink.finish().unwrap_err();
        if let Some(c) = canceller {
            c.join().unwrap();
        }
        assert_eq!(err.exit_code(), 4, "{err}");
        assert!(err.to_string().contains("encoding cancelled"), "{err}");
        assert!(!out.exists(), "late: {late}");
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}

/// The wait for `finishWriting` is `gpu_wait_ms` plus the bytes written at 50 MB/s (the `moov`
/// rewrite of `shouldOptimizeForNetworkUse` reads and writes the whole file).
#[test]
fn the_finish_limit_grows_with_the_bytes_written() {
    let wait = Duration::from_millis(10_000);
    assert_eq!(super::muxer::finish_limit(wait, 0), wait);
    assert_eq!(
        super::muxer::finish_limit(wait, 50_000_000),
        Duration::from_secs(11)
    );
    assert_eq!(
        super::muxer::finish_limit(wait, 4_000_000_000),
        Duration::from_secs(90)
    );
}

/// The payload bytes of the `mdat` boxes of an MP4: its samples.
fn mdat_bytes(path: &Path) -> u64 {
    let bytes = fs::read(path).unwrap();
    let (mut at, mut sum) = (0, 0);
    while at + 8 <= bytes.len() {
        let mut size = u64::from(u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap()));
        let mut header = 8;
        if size == 1 {
            size = u64::from_be_bytes(bytes[at + 8..at + 16].try_into().unwrap());
            header = 16;
        }
        assert!(size >= header, "a box of {size} bytes at {at}");
        if &bytes[at + 4..at + 8] == b"mdat" {
            sum += size - header;
        }
        at += usize::try_from(size).unwrap();
    }
    sum
}

/// With `shouldOptimizeForNetworkUse = YES`, `AVAssetWriter` writes to a hidden sibling file until
/// `finishWriting` renames it onto the target path, so `metadata(path)` is 0 before
/// `finishWriting`. The muxer must still give `finish_limit` the bytes of every encoded sample it
/// appended: the media data of the finished file.
#[test]
fn finish_uses_appended_sample_bytes_when_target_metadata_is_zero() {
    let dir = fresh_dir("finish-bytes");
    let out = dir.join("clip.mp4");
    let mut sink = Box::new(
        VideoToolboxSink::new(
            config(&out, 64, 48),
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )
        .unwrap(),
    );
    let finish_bytes = sink.finish_bytes();
    submit(&mut *sink, 64, 48, 30).unwrap();
    let stats = sink.finish().unwrap();
    let bytes_written = finish_bytes.load(Ordering::SeqCst);
    assert_eq!(stats.frames, 30);
    assert_eq!(
        bytes_written,
        mdat_bytes(&out),
        "the samples of a file of {} bytes",
        stats.bytes
    );
    let wait = Duration::from_millis(10_000);
    assert!(
        super::muxer::finish_limit(wait, bytes_written) > wait,
        "finish_limit did not scale past wait for {bytes_written} bytes"
    );
    let _ = fs::remove_dir_all(&dir);
}

/// The configuration: `--quality` outside 0..=1 is code 2; a pipeline that leaves VT no buffer
/// (`still`: 2 − 1 − 3) is code 6; so is a frame of another size or format.
#[test]
fn bad_configurations_and_frames_are_refused() {
    let dir = fresh_dir("refuse");
    let out = dir.join("clip.mp4");
    let bad_quality = EncodeConfig {
        mode: SinkMode::Video {
            codec: VideoCodec::H264 { quality: 1.5 },
            preset: EncodePreset::Final,
            audio: None,
        },
        ..config(&out, 64, 48)
    };
    let e = VideoToolboxSink::new(bad_quality, &PipelineConfig::VIDEO, CancelHandle::new())
        .unwrap_err();
    assert_eq!(e.exit_code(), 2, "{e}");
    let e = VideoToolboxSink::new(
        config(&out, 64, 48),
        &PipelineConfig::STILL,
        CancelHandle::new(),
    )
    .unwrap_err();
    assert_eq!(e.exit_code(), 6, "{e}");
    let mut sink = Box::new(
        VideoToolboxSink::new(
            config(&out, 64, 48),
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )
        .unwrap(),
    );
    let e = sink
        .submit_frame(EncodeJob {
            frame_idx: 0,
            buffer: frame(32, 48, 0),
        })
        .unwrap_err();
    assert_eq!(e.exit_code(), 6, "{e}");
    sink.abort();
    assert!(!out.exists());
    let _ = fs::remove_dir_all(&dir);
}
