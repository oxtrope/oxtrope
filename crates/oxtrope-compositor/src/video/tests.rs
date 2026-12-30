//! The decoder thread, the ring and the frame grid on a mock [`ClipReader`]:
//! sample `i` of a clip is a 1×1 frame whose bytes carry `i`.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crossbeam_channel::{Sender, bounded};
use oxtrope_core::{FrameBuffer, Never, PipelineError, PixelFormat, Shutdown};

use super::*;

/// A clip of samples at `pts[i] / timescale` s, in presentation order.
struct Mock {
    pts: Vec<i64>,
    timescale: i32,
    at: usize,
    starts: Arc<Mutex<Vec<f64>>>,
    reads: Arc<AtomicUsize>,
    /// `next_frame` fails (or panics) at this sample index.
    fail_at: Option<(usize, bool)>,
    delay: Duration,
    /// As `AVAssetReader`: the first sample after a start reports the range start as its pts,
    /// in the clip's timescale rounded up (a pts after the request time when that timescale
    /// cannot express it).
    trim: bool,
    /// The range start of the last `start`, until its first sample is read.
    trimmed: Option<FrameTime>,
    /// As `AVAssetReader` on HEVC: a start begins at the next sync sample (every `sync`-th).
    sync: Option<usize>,
    /// The track's nominal sample duration it reports (`None`: unknown, no lead).
    duration: Option<i64>,
}

fn frame_of(i: usize, pts: i64, timescale: i32) -> DecodedFrame {
    let bytes = (i as u32).to_le_bytes().to_vec();
    DecodedFrame {
        buffer: FrameBuffer::from_vec(1, 1, PixelFormat::Bgra8Unorm, 4, bytes).unwrap(),
        color: YuvColor::default(),
        pts: Pts {
            value: pts,
            timescale,
        },
    }
}

/// The sample index a frame carries.
fn index(f: &DecodedFrame) -> usize {
    let mapped = f.buffer.map_read().unwrap();
    let b = mapped.planes()[0].data;
    u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize
}

impl ClipReader for Mock {
    /// As `AVAssetReader` with `timeRange = [from, ∞)`: from the sample shown at `from` (the last
    /// with `pts ≤ from`), or the last sample past the end.
    fn start(&mut self, from: FrameTime) -> Result<(), PipelineError> {
        self.starts.lock().unwrap().push(from.frame);
        self.trimmed = self.trim.then_some(from);
        self.at = self
            .pts
            .iter()
            .rposition(|&p| {
                from.shows(Pts {
                    value: p,
                    timescale: self.timescale,
                })
            })
            .unwrap_or(0);
        // A reader that begins at its next sync sample (every `sync`-th) after that sample.
        if let Some(sync) = self.sync
            && !self.at.is_multiple_of(sync)
        {
            self.at = (self.at / sync + 1) * sync;
        }
        Ok(())
    }

    fn frame_duration(&self) -> Option<Pts> {
        self.duration.map(|value| Pts {
            value,
            timescale: self.timescale,
        })
    }

    fn first_time(&self) -> Option<Pts> {
        self.pts.first().map(|&value| Pts {
            value,
            timescale: self.timescale,
        })
    }

    fn next_frame(&mut self) -> Result<Option<DecodedFrame>, PipelineError> {
        std::thread::sleep(self.delay);
        if let Some((at, panic)) = self.fail_at
            && self.at == at
        {
            if panic {
                panic!("mock reader");
            }
            return Err(PipelineError::usage("mock read error"));
        }
        let i = self.at;
        let Some(&p) = self.pts.get(i) else {
            return Ok(None);
        };
        self.at += 1;
        self.reads.fetch_add(1, Ordering::Relaxed);
        let p = match self.trimmed.take() {
            Some(from) => {
                let start = (from.seconds() * f64::from(self.timescale)).ceil() as i64;
                start.max(p)
            }
            None => p,
        };
        Ok(Some(frame_of(i, p, self.timescale)))
    }
}

struct Clip {
    decoder: ClipDecoder,
    starts: Arc<Mutex<Vec<f64>>>,
    reads: Arc<AtomicUsize>,
    shutdown: Shutdown,
    _stop: Sender<Never>,
}

fn clip_with(pts: &[i64], timescale: i32, f: impl FnOnce(&mut Mock)) -> Clip {
    let starts = Arc::new(Mutex::new(Vec::new()));
    let reads = Arc::new(AtomicUsize::new(0));
    let mut mock = Mock {
        pts: pts.to_vec(),
        timescale,
        at: 0,
        starts: Arc::clone(&starts),
        reads: Arc::clone(&reads),
        fail_at: None,
        delay: Duration::ZERO,
        trim: false,
        trimmed: None,
        sync: None,
        duration: None,
    };
    f(&mut mock);
    let (stop, shutdown) = bounded::<Never>(0);
    let decoder = ClipDecoder::spawn(Path::new("/clips/a.mp4"), 8, shutdown.clone(), move || {
        Ok(mock)
    })
    .unwrap();
    Clip {
        decoder,
        starts,
        reads,
        shutdown,
        _stop: stop,
    }
}

fn clip(pts: &[i64], timescale: i32) -> Clip {
    clip_with(pts, timescale, |_| {})
}

impl Clip {
    fn try_at(&mut self, frame: f64, fps: u32) -> Result<usize, PipelineError> {
        let wait = Wait {
            deadline: Instant::now() + Duration::from_secs(5),
            limit_ms: 5000,
            shutdown: &self.shutdown,
        };
        let f = self.decoder.frame_at(FrameTime { frame, fps }, wait)?;
        Ok(index(&f))
    }

    fn at(&mut self, frame: f64, fps: u32) -> usize {
        self.try_at(frame, fps).unwrap()
    }

    fn starts(&self) -> Vec<f64> {
        self.starts.lock().unwrap().clone()
    }
}

/// `t = frame / fps`; the decoder returns the last sample with `pts ≤ t`, defined for a variable
/// frame rate too: samples at 0, 0.1, 0.15, 0.4, 1.0 s, read at 10 fps.
#[test]
fn the_frame_grid_is_the_last_sample_at_or_before_t_on_a_variable_frame_rate_clip() {
    let mut c = clip(&[0, 100, 150, 400, 1000], 1000);
    let got: Vec<usize> = (0..12).map(|f| c.at(f64::from(f), 10)).collect();
    // t = 0, 0.1 (= the sample at 0.1 exactly), 0.2, 0.3, 0.4, …, 0.9, 1.0, 1.1 (past the end).
    assert_eq!(got, [0, 1, 2, 2, 3, 3, 3, 3, 3, 3, 4, 4]);
    // Sequential reading never restarts after the first request.
    assert_eq!(c.starts(), [0.0]);
}

/// A sample exactly at `t` is shown at `t` with rational timestamps that are not exact in binary
/// (30000/1001 fps samples at 1001/30000 s steps, composition at 30 fps vs 29.97).
#[test]
fn a_sample_at_t_is_compared_exactly() {
    // Samples every 1/30 s at timescale 15360 (512 ticks): frame n of a 30 fps composition shows
    // sample n exactly.
    let pts: Vec<i64> = (0..40).map(|i| i * 512).collect();
    let mut c = clip(&pts, 15360);
    for f in 0..40 {
        assert_eq!(c.at(f64::from(f), 30), f as usize, "frame {f}");
    }
}

/// The frame after a jump (`still`, `--frames`) equals the frame of sequential reading: every frame
/// of a jump order (backwards, far ahead, the same frame again, one back) equals the sequential
/// frame; backwards and far jumps restart the reader at `t`, short steps ahead read on.
#[test]
fn a_jump_gives_the_frame_of_sequential_reading() {
    // 24 fps samples with an irregular gap, read at 30 fps.
    let mut pts: Vec<i64> = (0..60).map(|i| i * 1000).collect();
    pts.retain(|&p| p != 7000 && p != 8000);
    let sequential: Vec<usize> = {
        let mut c = clip(&pts, 24000);
        (0..70).map(|f| c.at(f64::from(f), 30)).collect()
    };
    let mut c = clip(&pts, 24000);
    for f in [44, 46, 45, 3, 3, 69, 0, 20, 21, 25, 60, 59, 1, 0] {
        assert_eq!(c.at(f64::from(f), 30), sequential[f as usize], "frame {f}");
    }
    // Restarts: the first request, 3 (before the current sample), 69 and 20 (jumps past the ring
    // of 8 frames), 0, 60, 59 and 1 (before the current sample). 46 and 21, 25 read on; 45 and the
    // second 3 and 0 show the current sample (45 and 46 both show the sample at 1.5 s).
    assert_eq!(
        c.starts(),
        [44.0, 3.0, 69.0, 0.0, 20.0, 60.0, 59.0, 1.0],
        "{:?}",
        c.starts()
    );
}

/// A `t` before the clip's first sample shows that sample (the reader starts at the track's first
/// sample, which comes after `t`): one start, no second restart at 0, then it reads on.
#[test]
fn a_time_before_the_first_sample_shows_the_first_sample() {
    let mut c = clip(&[500, 600, 700], 1000);
    assert_eq!(c.at(0.0, 10), 0);
    assert_eq!(c.at(4.0, 10), 0);
    assert_eq!(c.at(5.0, 10), 0);
    assert_eq!(c.at(6.0, 10), 1);
    assert_eq!(c.starts(), [0.0]);
    let mut c = clip(&[500, 600, 700], 1000);
    assert_eq!(c.at(3.0, 10), 0);
    assert_eq!(c.at(1.0, 10), 0);
    assert_eq!(c.starts(), [3.0]);
}

/// A fractional `source_frame` deep in a clip (a `useSubFrames` frame) restarts once, at its own
/// time, never at 0, and gives the frame of sequential reading.
#[test]
fn a_fractional_frame_deep_in_a_clip_restarts_once_at_its_time() {
    let pts: Vec<i64> = (0..60).map(|i| i * 1000).collect();
    let mut seq = clip(&pts, 24000);
    let want: Vec<usize> = [0.0, 10.0, 20.0, 30.0, 40.0, 44.6]
        .iter()
        .map(|&f| seq.at(f, 30))
        .collect();
    let mut c = clip(&pts, 24000);
    assert_eq!(c.at(44.6, 30), want[5]);
    assert_eq!(c.at(44.6, 30), want[5]);
    assert_eq!(c.starts(), [44.6]);
}

/// A restart begins one nominal sample before `t`, so the sample shown at `t` arrives after the one
/// the reader trims (whose reported pts is the range start, rounded up in its timescale) with its
/// own pts: the same frame again, and a step back below the request time within that sample, need
/// no restart; a step into the sample before does. Composition at 60 fps over a 24 fps clip.
#[test]
fn a_step_back_within_the_sample_after_a_restart_does_not_restart() {
    let pts: Vec<i64> = (0..60).map(|i| i * 1000 / 24).collect();
    let sequential: Vec<usize> = {
        let mut c = clip(&pts, 1000);
        (0..140).map(|f| c.at(f64::from(f), 60)).collect()
    };
    let mut c = clip_with(&pts, 1000, |m| {
        m.trim = true;
        m.duration = Some(41);
    });
    // 91 (1516.7 ms) restarts: sample 36 (1500 ms) covers it; 91 again and 90 (1500 ms, below
    // the request time) show it; 89 (1483.3 ms) is sample 35: a restart.
    for f in [91, 91, 90, 91, 90, 89] {
        assert_eq!(c.at(f64::from(f), 60), sequential[f as usize], "frame {f}");
    }
    assert_eq!(c.starts().len(), 2, "{:?}", c.starts());
}

/// A high-frame-rate clip read at a low composition rate reads on (many samples per frame) without
/// restarting: the ring counts composition frames, not samples.
#[test]
fn a_fast_clip_reads_on_without_restarts() {
    let pts: Vec<i64> = (0..480).collect();
    let mut c = clip(&pts, 240);
    for f in 0..48 {
        assert_eq!(c.at(f64::from(f), 24), f as usize * 10);
    }
    assert_eq!(c.starts(), [0.0]);
    // The reader ran at most the ring (6 in the channel, the current and the next) ahead.
    assert!(c.reads.load(Ordering::Relaxed) <= 470 + 9);
}

/// A reader error is the frame's error with its code; a panic in the decoder thread is `Internal`
/// (code 6) and ends the thread: the next request is an error too, never a hang.
#[test]
fn reader_errors_and_panics_reach_the_owner() {
    // Frame 1 reads samples 0–2 (sample 2 tells that 1 is the last at t = 0.1 s); frame 3
    // needs sample 3.
    let mut c = clip_with(&[0, 1, 2, 3], 10, |m| m.fail_at = Some((3, false)));
    assert_eq!(c.at(1.0, 10), 1);
    let e = c.try_at(3.0, 10).unwrap_err();
    assert_eq!(e.exit_code(), 2, "{e}");
    oxtrope_core::install_panic_hook();
    let mut c = clip_with(&[0, 1, 2, 3], 10, |m| m.fail_at = Some((3, true)));
    assert_eq!(c.at(1.0, 10), 1);
    let e = c.try_at(3.0, 10).unwrap_err();
    assert_eq!(e.exit_code(), 6, "{e}");
    assert!(e.to_string().contains("mock reader"), "{e}");
    let e = c.try_at(0.0, 10).unwrap_err();
    assert_eq!(e.exit_code(), 6, "{e}");
}

/// The compositor takes the frame in a `select!` with `Shutdown` and the `gpu_wait_ms` limit: past
/// the limit it is code 3; a disconnected `Shutdown` ends the wait at once.
#[test]
fn a_frame_wait_ends_at_the_limit_or_at_shutdown() {
    let mut c = clip_with(&[0, 1, 2], 10, |m| m.delay = Duration::from_millis(500));
    let wait = Wait {
        deadline: Instant::now() + Duration::from_millis(50),
        limit_ms: 50,
        shutdown: &c.shutdown,
    };
    let e = c
        .decoder
        .frame_at(
            FrameTime {
                frame: 0.0,
                fps: 10,
            },
            wait,
        )
        .unwrap_err();
    assert_eq!(e.exit_code(), 3, "{e}");
    assert!(e.to_string().contains("gpu_wait_ms (50 ms)"), "{e}");
    let Clip {
        mut decoder,
        shutdown,
        _stop,
        ..
    } = clip_with(&[0, 1, 2], 10, |m| m.delay = Duration::from_millis(500));
    drop(_stop);
    let started = Instant::now();
    let wait = Wait {
        deadline: Instant::now() + Duration::from_secs(5),
        limit_ms: 5000,
        shutdown: &shutdown,
    };
    assert!(
        decoder
            .frame_at(
                FrameTime {
                    frame: 0.0,
                    fps: 10
                },
                wait
            )
            .is_err()
    );
    assert!(started.elapsed() < Duration::from_millis(400));
    // Dropping the decoder joins its thread (which ends after its current read).
    drop(decoder);
}

/// `fit` as CSS `object-fit` centred in the box: `fill` keeps the box; `contain` maps the box onto
/// the centred content rectangle; `cover` crops `src_uv` to the centred visible part; a turned box
/// keeps its own aspect (its `w × h`).
#[test]
fn fit_follows_object_fit_in_the_box() {
    let id = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let (bt, uv) = fit_video(VideoFit::Fill, (100.0, 50.0), (40.0, 40.0), id);
    assert_eq!((bt, uv), (id, [0.0, 0.0, 1.0, 1.0]));
    // A 2:1 clip in a square box: content 40×20, centred (y from 10 to 30).
    let (bt, uv) = fit_video(VideoFit::Contain, (100.0, 50.0), (40.0, 40.0), id);
    assert_eq!(uv, [0.0, 0.0, 1.0, 1.0]);
    let apply =
        |m: [f64; 6], (x, y): (f64, f64)| (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    assert_eq!(apply(bt, (0.0, 0.25)), (0.0, 0.0));
    assert_eq!(apply(bt, (1.0, 0.75)), (1.0, 1.0));
    // Cover: the clip scaled to the box height, its middle half visible.
    let (bt, uv) = fit_video(VideoFit::Cover, (100.0, 50.0), (40.0, 40.0), id);
    assert_eq!((bt, uv), (id, [0.25, 0.0, 0.75, 1.0]));
    // A quarter turn of a 40×20 box (dst_rect 20×40): the box's own aspect is 2:1, the clip fits
    // it exactly.
    let turn = [0.0, 1.0, -1.0, 0.0, 1.0, 0.0];
    let (bt, uv) = fit_video(VideoFit::Contain, (100.0, 50.0), (40.0, 20.0), turn);
    let close = |a: [f64; 6], b: [f64; 6]| a.iter().zip(b).all(|(x, y)| (x - y).abs() < 1e-12);
    assert!(close(bt, turn), "{bt:?}");
    assert_eq!(uv, [0.0, 0.0, 1.0, 1.0]);
}

/// CSS `object-fit` is computed in the box's own px, whatever transform draws it: a 100×100 box
/// drawn by `scale(2, 1)` (`dst_rect` 200×100, the box matrix the identity) with a 2:1 clip:
/// `contain` shows a 100×50 content rectangle in the box (rows 25–75 of its 100), not the whole
/// box as the 200×100 output edges would suggest; `cover` shows the clip's middle half.
#[test]
fn fit_is_computed_in_the_box_px_under_a_non_uniform_scale() {
    let id = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    let apply =
        |m: [f64; 6], (x, y): (f64, f64)| (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    let (bt, uv) = fit_video(VideoFit::Contain, (200.0, 100.0), (100.0, 100.0), id);
    assert_eq!(uv, [0.0, 0.0, 1.0, 1.0]);
    assert_eq!(apply(bt, (0.0, 0.25)), (0.0, 0.0));
    assert_eq!(apply(bt, (1.0, 0.75)), (1.0, 1.0));
    let (bt, uv) = fit_video(VideoFit::Cover, (200.0, 100.0), (100.0, 100.0), id);
    assert_eq!((bt, uv), (id, [0.25, 0.0, 0.75, 1.0]));
}

/// The quarter turns and mirrors of a `preferredTransform` (CoreGraphics, y down): the display
/// size, and the map from the display position to the decoded frame's, checked at the corners;
/// any other angle is refused.
#[test]
fn quarter_turns_map_display_corners_to_frame_corners() {
    let apply =
        |m: [f64; 6], (x, y): (f64, f64)| (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
    // [a b c d], the display size of a 40×20 frame, the frame corner at display (0,0) and (1,0).
    let cases = [
        ((1.0, 0.0, 0.0, 1.0), (40, 20), (0.0, 0.0), (1.0, 0.0)),
        // 90° clockwise (x' = h − y, y' = x): display top-left is the frame's bottom-left.
        ((0.0, 1.0, -1.0, 0.0), (20, 40), (0.0, 1.0), (0.0, 0.0)),
        ((-1.0, 0.0, 0.0, -1.0), (40, 20), (1.0, 1.0), (0.0, 1.0)),
        // 270° (x' = y, y' = w − x).
        ((0.0, -1.0, 1.0, 0.0), (20, 40), (1.0, 0.0), (1.0, 1.0)),
        // A horizontal mirror.
        ((-1.0, 0.0, 0.0, 1.0), (40, 20), (1.0, 0.0), (0.0, 0.0)),
    ];
    for ((a, b, c, d), size, tl, tr) in cases {
        let (got, turn) = quarter_turn(a, b, c, d, 40, 20).unwrap();
        assert_eq!(got, size, "{a} {b} {c} {d}");
        assert_eq!(apply(turn, (0.0, 0.0)), tl, "{a} {b} {c} {d}");
        assert_eq!(apply(turn, (1.0, 0.0)), tr, "{a} {b} {c} {d}");
    }
    let h = std::f64::consts::FRAC_1_SQRT_2;
    assert!(quarter_turn(h, h, -h, h, 40, 20).is_none());
    // After `fit`: a `cover` crop of the display is the same rectangle in the frame.
    let turn = quarter_turn(0.0, 1.0, -1.0, 0.0, 40, 20).unwrap().1;
    let (bt, uv) = apply_turn(turn, IDENTITY, [0.25, 0.0, 0.75, 1.0]);
    assert_eq!(bt, turn);
    assert_eq!(uv, [0.0, 0.25, 1.0, 0.75]);
}

/// A reader that begins after the sample shown at `t` (at its next sync sample, as
/// `AVAssetReader` does on HEVC) starts again 1 s earlier, then 2 s, … until its first sample is
/// at or before `t`; the frame is the one of sequential reading, and a `t` before the clip still
/// starts once.
#[test]
fn a_reader_that_begins_after_t_starts_again_earlier() {
    // 25 fps, a sync sample every 10 (0.4 s), read at 30 fps.
    let pts: Vec<i64> = (0..100).map(|i| i * 40).collect();
    let sequential: Vec<usize> = {
        let mut c = clip(&pts, 1000);
        (0..110).map(|f| c.at(f64::from(f), 30)).collect()
    };
    let mut c = clip_with(&pts, 1000, |m| m.sync = Some(10));
    assert_eq!(c.at(44.0, 30), sequential[44]);
    // 44 → sample 36, the reader begins at 40 (after t): again at 14 (sample 11 → begins at 20).
    assert_eq!(c.starts(), [44.0, 14.0]);
    for f in [45, 50, 100, 3] {
        assert_eq!(c.at(f64::from(f), 30), sequential[f as usize], "frame {f}");
    }
    let mut c = clip_with(&[500, 600, 700], 1000, |m| m.sync = Some(2));
    assert_eq!(c.at(3.0, 10), 0);
    assert_eq!(c.starts(), [3.0]);
}
