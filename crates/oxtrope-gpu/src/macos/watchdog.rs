//! The `gpu_wait_ms` watchdog of the `produced` signals: neither `eglWaitSync` nor
//! `encodeWaitForEvent` takes a timeout, so a CPU watchdog supervises them without blocking. One
//! `MTLSharedEventListener` on its own dispatch queue (never the main thread) gets a
//! `notifyListener:atValue:block:` per signal, whose block (in an autorelease pool and
//! `catch_unwind`) raises that signal's progress marker; a watchdog thread waits for the markers up
//! to each signal's deadline. A signal past it sets the sticky error `Gpu` (code 3), which signals
//! every registered fence with `u64::MAX`, unblocking a stuck GPU.

use std::panic::AssertUnwindSafe;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::AllocAnyThread;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_metal::{MTLSharedEvent, MTLSharedEventListener};
use oxtrope_core::macos::slot::fence_event;
use oxtrope_core::{ErrorContext, GpuFence, GpuTimes, PipelineError, StickyError, catch_panic};

use super::angle::gpu_error;

/// `f`, with an Objective-C exception it raises as `Gpu` (no exception unwinds through Rust).
fn catch_objc<T>(what: &str, f: impl FnOnce() -> T) -> Result<T, PipelineError> {
    objc2::exception::catch(AssertUnwindSafe(f))
        .map_err(|e| gpu_error(format!("{what}: Objective-C exception {e:?}")))
}

/// One `produced` value expected by a deadline.
struct Pending {
    ctx: ErrorContext,
    value: u64,
    deadline: Instant,
    reached: Arc<AtomicU64>,
}

#[derive(Default)]
struct State {
    pending: Vec<Pending>,
    stop: bool,
}

struct Inner {
    state: Mutex<State>,
    wake: Condvar,
    sticky: Arc<StickyError>,
    wait: Duration,
    /// `--profile` (`gpu_ms`): each stage frame's time from `expect` to its notification.
    times: Option<GpuTimes>,
}

impl Inner {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The session's watchdog; dropping it stops its thread.
pub struct Watchdog {
    inner: Arc<Inner>,
    listener: Retained<MTLSharedEventListener>,
    thread: Option<JoinHandle<()>>,
}

impl Watchdog {
    /// `wait`: `gpu_wait_ms`; `times`: where `--profile` takes the GPU time of each stage frame
    /// (`gpu_ms`), `None` without it.
    pub fn new(
        sticky: Arc<StickyError>,
        wait: Duration,
        times: Option<GpuTimes>,
    ) -> Result<Self, PipelineError> {
        let queue = DispatchQueue::new("oxtrope.produced", None);
        let listener = catch_objc("MTLSharedEventListener initWithDispatchQueue", || {
            // SAFETY: a serial dispatch queue of our own, used only by this listener.
            unsafe {
                MTLSharedEventListener::initWithDispatchQueue(
                    MTLSharedEventListener::alloc(),
                    &queue,
                )
            }
        })?;
        let inner = Arc::new(Inner {
            state: Mutex::default(),
            wake: Condvar::new(),
            sticky,
            wait,
            times,
        });
        let thread = {
            let inner = Arc::clone(&inner);
            std::thread::Builder::new()
                .name("oxtrope-watchdog".into())
                .spawn(move || {
                    // A panic in the watchdog's loop is the session's `Internal` error.
                    if let Err(e) = catch_panic(|| watch(&inner)) {
                        inner.sticky.record(e);
                    }
                })
                .map_err(|e| PipelineError::internal(format!("watchdog thread: {e}")))?
        };
        Ok(Self {
            inner,
            listener,
            thread: Some(thread),
        })
    }

    /// Supervises `produced = value` on `fence` for `gpu_wait_ms` from now; `ctx` names the stage
    /// and frame in the code 3 error.
    pub fn expect(
        &self,
        fence: &GpuFence,
        value: u64,
        ctx: ErrorContext,
    ) -> Result<(), PipelineError> {
        let event = fence_event(fence).ok_or_else(|| {
            PipelineError::internal("watchdog: a fence without an MTLSharedEvent")
        })?;
        let reached = Arc::new(AtomicU64::new(0));
        // `gpu_ms`: the CPU timestamp at enqueueing the signal (the caller enqueued it).
        let enqueued = Instant::now();
        let block = {
            let reached = Arc::clone(&reached);
            // Taken and dropped inside the block's pool: the last `Inner` can hold the last
            // `StickyError` and its fences, which Metal would otherwise release with the block
            // on its worker with no pool. Metal calls the block once.
            let inner = std::cell::Cell::new(Some(Arc::clone(&self.inner)));
            RcBlock::new(
                move |_: NonNull<ProtocolObject<dyn MTLSharedEvent>>, v: u64| {
                    objc2::rc::autoreleasepool(|_| {
                        let Some(inner) = inner.take() else {
                            return;
                        };
                        // No panic leaves an FFI callback.
                        let marked = catch_panic(|| {
                            // `u64::MAX` is the shutdown's signal, not the GPU's.
                            if let (Some(times), Some(stage), true) =
                                (&inner.times, ctx.stage_id, v != u64::MAX)
                            {
                                times.record(stage, value, enqueued);
                            }
                            reached.fetch_max(v, Ordering::AcqRel);
                            // Under the lock, so the watchdog never misses the wake between its
                            // check and its wait.
                            let _state = inner.lock();
                            inner.wake.notify_all();
                        });
                        if let Err(e) = marked {
                            inner.sticky.record(e);
                        }
                        drop(inner);
                    });
                },
            )
        };
        // The frame's time is expected before the frame can close.
        if let (Some(times), Some(stage)) = (&self.inner.times, ctx.stage_id) {
            times.expect(stage, value);
        }
        self.inner.lock().pending.push(Pending {
            ctx,
            value,
            deadline: Instant::now() + self.inner.wait,
            reached,
        });
        self.inner.wake.notify_all();
        catch_objc("MTLSharedEvent notifyListener", || {
            // SAFETY: Metal copies the block before the call returns and calls it once on the
            // listener's queue; it holds `Send + Sync` values (an atomic and the watchdog
            // state, the latter in a `Cell` that only that one call touches).
            unsafe {
                event.notifyListener_atValue_block(&self.listener, value, RcBlock::as_ptr(&block))
            }
        })
    }
}

impl Drop for Watchdog {
    fn drop(&mut self) {
        self.inner.lock().stop = true;
        self.inner.wake.notify_all();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// The watchdog thread: drops the signals that arrived, and fails the session at the first one past
/// its deadline.
fn watch(inner: &Inner) {
    let mut state = inner.lock();
    loop {
        if state.stop {
            return;
        }
        state
            .pending
            .retain(|p| p.reached.load(Ordering::Acquire) < p.value);
        let now = Instant::now();
        if let Some(late) = state.pending.iter().find(|p| p.deadline <= now) {
            let error = PipelineError::Gpu {
                ctx: late.ctx,
                msg: format!(
                    "the stage frame (produced = {}) did not finish on the GPU within gpu_wait_ms ({} ms)",
                    late.value,
                    inner.wait.as_millis()
                ),
            };
            state.pending.clear();
            drop(state);
            // Records the sticky error, which signals every registered fence with `u64::MAX`.
            inner.sticky.record(error);
            state = inner.lock();
            continue;
        }
        state = match state.pending.iter().map(|p| p.deadline).min() {
            Some(next) => {
                inner
                    .wake
                    .wait_timeout(state, next.saturating_duration_since(now))
                    .unwrap_or_else(|e| e.into_inner())
                    .0
            }
            None => inner.wake.wait(state).unwrap_or_else(|e| e.into_inner()),
        };
    }
}

#[cfg(test)]
mod tests {
    use oxtrope_core::macos::send::GpuDevice;
    use oxtrope_core::macos::slot::new_fence;

    use super::*;

    fn fence() -> GpuFence {
        let device = objc2_metal::MTLCreateSystemDefaultDevice().expect("a Metal device");
        new_fence(&GpuDevice::new(device)).expect("an MTLSharedEvent")
    }

    /// A `produced` value that does not arrive within `gpu_wait_ms` is the session's `Gpu` error
    /// (code 3) naming the stage and frame, and every registered fence is signaled with `u64::MAX`,
    /// which unblocks a GPU wait on it.
    #[test]
    fn a_late_produced_fails_the_session_and_signals_u64_max() {
        let sticky = Arc::new(StickyError::new());
        let (late, other) = (fence(), fence());
        sticky.register_fence(7, late.clone());
        sticky.register_fence(8, other.clone());
        let dog = Watchdog::new(Arc::clone(&sticky), Duration::from_millis(50), None).unwrap();
        let ctx = ErrorContext {
            frame: Some(3),
            stage_id: Some(7),
            layer: None,
        };
        dog.expect(&late, 1, ctx).unwrap();
        assert!(
            other.wait(u64::MAX, Duration::from_secs(5)),
            "other fence at u64::MAX"
        );
        let e = sticky.get().expect("the watchdog's error");
        assert_eq!((e.code(), e.exit_code()), ("OX_GPU", 3));
        let text = e.to_string();
        assert!(text.contains("gpu_wait_ms (50 ms)"), "{text}");
        assert!(
            text.contains("frame 3") && text.contains("stage 7"),
            "{text}"
        );
        assert_eq!(late.value(), u64::MAX);
    }

    /// A value that arrives in time (here signaled from the CPU, as GL would on the GPU) leaves the
    /// session alone; the listener block ran on its queue.
    #[test]
    fn produced_in_time_is_no_error() {
        let sticky = Arc::new(StickyError::new());
        let f = fence();
        let times = GpuTimes::default();
        let dog = Watchdog::new(
            Arc::clone(&sticky),
            Duration::from_millis(300),
            Some(times.clone()),
        )
        .unwrap();
        let ctx = ErrorContext {
            frame: Some(0),
            stage_id: Some(5),
            layer: None,
        };
        for v in 1..=3 {
            dog.expect(&f, v, ctx).unwrap();
            f.signal(v);
        }
        std::thread::sleep(Duration::from_millis(600));
        assert!(sticky.get().is_none(), "{:?}", sticky.get());
        assert!(dog.inner.lock().pending.is_empty());
        // `gpu_ms`: each stage frame's time, taken once.
        for v in 1..=3 {
            let (_, ms) = times.take(5, v).expect("a GPU time");
            assert!((0.0..300.0).contains(&ms), "{ms}");
            assert_eq!(times.take(5, v), None);
        }
    }
}
