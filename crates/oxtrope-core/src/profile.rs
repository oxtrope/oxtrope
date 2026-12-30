//! `--profile` telemetry: the store event of a frame and the GPU times of the stage frames, shared by the
//! stage watchdog (`oxtrope-gpu`), the session and the pipeline's profile writer (`oxtrope-engine`).

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// The store access of one frame: the last `store_get`/`store_put` between the previous
/// `submit_packet` and this one; `Skip` when the frame made none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum StoreEvent {
    /// `store_get` found the entry (an `mmap` mapping).
    HitMmap,
    /// `store_get` found none.
    Miss,
    /// `store_put` wrote one.
    Put,
    /// No store call in the frame.
    #[default]
    Skip,
}

impl StoreEvent {
    /// The JSON value of the profile line.
    pub fn name(self) -> &'static str {
        match self {
            Self::HitMmap => "HitMmap",
            Self::Miss => "Miss",
            Self::Put => "Put",
            Self::Skip => "Skip",
        }
    }
}

/// The GPU time of each drawn stage frame, by `(stage_id, seq)` (`gpu_ms`): from the CPU timestamp
/// at enqueueing its `produced` signal to the `MTLSharedEvent` notification. The stage watchdog
/// expects an entry on the JS/GL thread when it enqueues the signal (before the frame is submitted)
/// and fills it from the notification; the profile writer takes it at the frame's close, waiting a
/// bounded time for a notification still in flight (the GPU work is done by then: the compositor
/// waited for it).
#[derive(Debug, Clone, Default)]
pub struct GpuTimes(Arc<(Mutex<Times>, Condvar)>);

/// `(stage_id, seq)` → when the signal was enqueued and the GPU milliseconds, `None` while the
/// notification is due.
type Times = HashMap<(u32, u64), Option<(Instant, f64)>>;

/// How long `take` waits for an expected notification.
const TAKE_WAIT: Duration = Duration::from_secs(1);

impl GpuTimes {
    fn map(&self) -> MutexGuard<'_, Times> {
        self.0.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Stage frame `(stage_id, seq)` was drawn; its time follows from the notification.
    pub fn expect(&self, stage_id: u32, seq: u64) {
        self.map().insert((stage_id, seq), None);
    }

    /// Records the GPU time of an expected stage frame, from `enqueued` (the CPU timestamp at
    /// enqueueing its signal) to now, the notification (one taken or never expected is dropped,
    /// so nothing leaks).
    pub fn record(&self, stage_id: u32, seq: u64, enqueued: Instant) {
        let ms = enqueued.elapsed().as_secs_f64() * 1e3;
        let mut map = self.map();
        if let Some(slot) = map.get_mut(&(stage_id, seq)) {
            *slot = Some((enqueued, ms));
            self.0.1.notify_all();
        }
    }

    /// Takes the time of `(stage_id, seq)` (its start and milliseconds), waiting up to 1 s for its
    /// notification; the stage's older entries (frames that never reached a packet) go with it. A
    /// frame that reused a stage frame drawn earlier finds none (its GPU work belongs to the frame
    /// that drew it).
    pub fn take(&self, stage_id: u32, seq: u64) -> Option<(Instant, f64)> {
        let deadline = Instant::now() + TAKE_WAIT;
        let mut map = self.map();
        let found = loop {
            match map.get(&(stage_id, seq)) {
                None => return None,
                Some(Some(span)) => break Some(*span),
                Some(None) => {
                    let now = Instant::now();
                    if now >= deadline {
                        break None;
                    }
                    map = self
                        .0
                        .1
                        .wait_timeout(map, deadline - now)
                        .unwrap_or_else(|e| e.into_inner())
                        .0;
                }
            }
        };
        map.retain(|&(s, q), _| s != stage_id || q > seq);
        found
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn take_waits_for_an_expected_time_and_drops_stale_entries() {
        let t = GpuTimes::default();
        t.expect(1, 1);
        t.expect(1, 2);
        // Not expected: dropped.
        t.record(2, 1, Instant::now());
        let t2 = t.clone();
        let enqueued = Instant::now();
        let late = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            t2.record(1, 2, enqueued);
        });
        let (start, ms) = t.take(1, 2).expect("recorded");
        assert_eq!(start, enqueued);
        assert!(ms >= 50.0, "{ms}");
        late.join().unwrap();
        // Seq 1 never reached a packet: gone with seq 2; a reuse of seq 2 finds nothing at once.
        assert!(t.map().is_empty());
        let started = Instant::now();
        assert_eq!(t.take(1, 2), None);
        assert!(started.elapsed() < Duration::from_millis(100));
    }
}
