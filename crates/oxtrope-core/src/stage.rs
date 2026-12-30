//! The types a stage frame passes through, from the JS/GL thread to the compositor:
//! `StageBeginConfig`, `GradeParams`, `GpuFence` and `GpuFrameHandle`.

use std::sync::Arc;
#[cfg(any(test, feature = "test-mocks"))]
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use crate::{FrameSlot, PixelFormat};

/// The `<Stage>` `grade`, run by the compositor kernel. Colors in sRGB, `lift_rgb` straight in [0,
/// 1].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GradeParams {
    pub saturate: f64,
    pub contrast: f64,
    pub vignette: f64,
    pub lift: f64,
    pub lift_rgb: [f64; 3],
}

impl GradeParams {
    /// The allowed ranges: every value finite, `saturate` and `contrast` ≥ 0, `vignette`, `lift` and
    /// each `lift_rgb` value in [0, 1]. `None` when it holds, else what breaks it: `end_stage`
    /// refuses that as `OX_SCENE` (the grade comes from the scene), the compositor as an invariant.
    pub fn out_of_range(&self) -> Option<String> {
        let unit = |v: f64| (0.0..=1.0).contains(&v);
        let non_negative = |v: f64| v.is_finite() && v >= 0.0;
        let bad = |name: &str, v: f64, want: &str| Some(format!("grade {name} {v} is not {want}"));
        if !non_negative(self.saturate) {
            return bad("saturate", self.saturate, "a finite number >= 0");
        }
        if !non_negative(self.contrast) {
            return bad("contrast", self.contrast, "a finite number >= 0");
        }
        if !unit(self.vignette) {
            return bad("vignette", self.vignette, "in [0, 1]");
        }
        if !unit(self.lift) {
            return bad("lift", self.lift, "in [0, 1]");
        }
        self.lift_rgb
            .iter()
            .find(|&&c| !unit(c))
            .and_then(|&c| bad("liftColor channel", c, "in [0, 1]"))
    }
}

impl Default for GradeParams {
    /// The defaults: 1, 1, 0, 0, `#fff`.
    fn default() -> Self {
        Self {
            saturate: 1.0,
            contrast: 1.0,
            vignette: 0.0,
            lift: 0.0,
            lift_rgb: [1.0; 3],
        }
    }
}

/// The argument of `begin_stage`: which stage draws which frame, at its logical size and `dpr`; the
/// slot's active sub-rect is `width·dpr × height·dpr`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StageBeginConfig {
    pub stage_id: u32,
    pub frame_index: u32,
    /// The logical stage size (px).
    pub width: u32,
    pub height: u32,
    /// The `<Stage>` `dpr`: 2 in render, 1 with `--dpr=1`.
    pub dpr: u32,
}

/// One GPU timeline of a stage (`produced`): GL signals each frame's `seq` on it after
/// `end_stage`, the compositor waits on it on the GPU side (`encodeWaitForEvent`). macOS: an
/// `MTLSharedEvent` (made through [`crate::macos::slot::new_fence`]); `test-mocks`: an atomic
/// value with a `Condvar`. Clones share the timeline.
#[derive(Debug, Clone)]
pub struct GpuFence(pub(crate) FenceStorage);

#[derive(Debug, Clone)]
pub(crate) enum FenceStorage {
    #[cfg(any(test, feature = "test-mocks"))]
    Mock(Arc<(Mutex<u64>, Condvar)>),
    #[cfg(target_os = "macos")]
    Event(crate::macos::send::SharedEvent),
}

impl GpuFence {
    /// A fence without a GPU (`test-mocks`), at value 0.
    #[cfg(any(test, feature = "test-mocks"))]
    pub fn mock() -> Self {
        Self(FenceStorage::Mock(Arc::new((
            Mutex::new(0),
            Condvar::new(),
        ))))
    }

    /// The value signaled so far.
    pub fn value(&self) -> u64 {
        match &self.0 {
            #[cfg(any(test, feature = "test-mocks"))]
            FenceStorage::Mock(m) => *m.0.lock().unwrap_or_else(|e| e.into_inner()),
            #[cfg(target_os = "macos")]
            FenceStorage::Event(e) => e.value(),
        }
    }

    /// Signals `value` from the CPU: the mock's GL side, and the `gpu_wait_ms` watchdog's
    /// `u64::MAX` that unblocks a stuck GPU. The mock never lowers the timeline. On macOS the
    /// read and the set of `signaledValue` are two steps, so the call is monotonic only while
    /// nothing else signals the event: a GPU signal between them can be overwritten with a lower
    /// value. Sound uses: a fence no GPU signals (tests standing in for GL), and `u64::MAX` (no
    /// value exceeds it; after the watchdog the session has failed).
    pub fn signal(&self, value: u64) {
        match &self.0 {
            #[cfg(any(test, feature = "test-mocks"))]
            FenceStorage::Mock(m) => {
                let mut v = m.0.lock().unwrap_or_else(|e| e.into_inner());
                *v = (*v).max(value);
                m.1.notify_all();
            }
            #[cfg(target_os = "macos")]
            FenceStorage::Event(e) => e.raise(value),
        }
    }

    /// Waits on the CPU until the timeline reaches `value`, at most `timeout`; `false` at the
    /// timeout.
    pub fn wait(&self, value: u64, timeout: Duration) -> bool {
        match &self.0 {
            #[cfg(any(test, feature = "test-mocks"))]
            FenceStorage::Mock(m) => {
                let guard = m.0.lock().unwrap_or_else(|e| e.into_inner());
                let (guard, _) =
                    m.1.wait_timeout_while(guard, timeout, |v| *v < value)
                        .unwrap_or_else(|e| e.into_inner());
                *guard >= value
            }
            #[cfg(target_os = "macos")]
            FenceStorage::Event(e) => e.wait(value, timeout),
        }
    }
}

/// One stage frame for the compositor: keeps the slot alive while the compositor reads it; the slot
/// returns to its pool through `SlotReleased`.
#[derive(Debug, Clone)]
pub struct GpuFrameHandle {
    pub slot: Arc<FrameSlot>,
    pub stage_id: u32,
    pub slot_id: u32,
    /// The stage's `seq` of the frame: the `produced` value it waits for, and the check of
    /// `StageFrameRef`.
    pub seq: u64,
    pub frame_index: u32,
    /// The active sub-rect at `W·dpr × H·dpr`: GL rows `0..height` from slot row 0, the bottom row
    /// of the image first; premultiplied sRGB.
    pub width: u32,
    pub height: u32,
    /// Always [`PixelFormat::Rgba8Unorm`].
    pub pixel_format: PixelFormat,
    /// `produced` ≥ `seq`.
    pub ready: GpuFence,
    /// `end_stage`'s grade, run by the compositor kernel; `None` = no grade.
    pub grade: Option<GradeParams>,
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The defaults pass; each bound and a non-finite value is named.
    #[test]
    fn grade_ranges() {
        assert_eq!(GradeParams::default().out_of_range(), None);
        let edge = GradeParams {
            saturate: 0.0,
            contrast: 7.5,
            vignette: 1.0,
            lift: 0.0,
            lift_rgb: [0.0, 1.0, 0.5],
        };
        assert_eq!(edge.out_of_range(), None);
        for (g, name) in [
            (
                GradeParams {
                    saturate: -0.1,
                    ..edge
                },
                "saturate",
            ),
            (
                GradeParams {
                    contrast: f64::INFINITY,
                    ..edge
                },
                "contrast",
            ),
            (
                GradeParams {
                    vignette: 1.5,
                    ..edge
                },
                "vignette",
            ),
            (
                GradeParams {
                    lift: f64::NAN,
                    ..edge
                },
                "lift",
            ),
            (
                GradeParams {
                    lift_rgb: [0.0, 2.0, 0.0],
                    ..edge
                },
                "liftColor",
            ),
        ] {
            let msg = g.out_of_range().expect("out of range");
            assert!(msg.contains(name), "{msg}");
        }
    }

    #[test]
    fn a_mock_fence_only_rises_and_wakes_its_waiter() {
        let f = GpuFence::mock();
        assert!(!f.wait(1, Duration::from_millis(1)));
        let g = f.clone();
        let t = std::thread::spawn(move || g.wait(3, Duration::from_secs(10)));
        f.signal(3);
        assert!(t.join().unwrap());
        f.signal(2);
        assert_eq!(f.value(), 3);
    }
}
