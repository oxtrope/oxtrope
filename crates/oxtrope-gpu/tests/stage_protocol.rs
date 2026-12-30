//! The multithreaded stage protocol with a mock backend: the real `Stages` and `SlotPool` on the JS/GL
//! thread over a CPU `StageTarget` (the `test-mocks` `FrameSlot` and `GpuFence`, no EGL, ANGLE,
//! `IOSurface` or Metal), a "GPU" thread that signals `produced` late, and a compositor thread that
//! waits for `ready`, reads the frame, drops its handle and sends `SlotReleased`; `FrameJob`s go over
//! a bounded channel with `Shutdown`. Each mock slot has a plain, non-atomic memory cell standing in
//! for its pixels: the JS/GL thread writes it at `begin_stage` (drawing), the "GPU" thread writes the
//! frame's `seq` before it signals `produced`, and the compositor checks it holds `h.seq` after its
//! wait. Only the protocol's own ordering (`produced`, `SlotReleased`, the channels) orders these
//! accesses, so a slot reused before its release or read before its `produced` is a data race TSan
//! reports and, when the timing shows it, a wrong value the assertion catches. Run under TSan with the
//! pinned nightly:
//!
//! ```text
//! RUSTFLAGS="-Zsanitizer=thread" cargo +nightly-2026-12-15 test -Zbuild-std \
//!     --target aarch64-apple-darwin -p oxtrope-gpu --test stage_protocol
//! ```

use std::cell::UnsafeCell;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::Duration;

use crossbeam_channel::{Receiver, Sender, bounded, select, unbounded};
use oxtrope_core::{
    ErrorContext, FrameSlot, GpuFence, GpuFrameHandle, PipelineConfig, PipelineError, SlotReleased,
    StageBeginConfig, StickyError,
};
use oxtrope_gpu::slots::{Bucket, SlotAllocator, SlotFrame};
use oxtrope_gpu::stage::{GpuRenderBackend, StageTarget, Stages};

/// The "pixels" of mock slot `slot_id`: one plain `u64` per slot id, deliberately unsynchronized.
struct Pixels(UnsafeCell<u64>);

// SAFETY: the protocol under test is what must order the accesses; a missing order is the data race
// this test exists to report (TSan) or catch (the value check).
unsafe impl Sync for Pixels {}

const SLOT_IDS: usize = 4096;
/// Indexed by slot id, reached without a lock (a lock would order the accesses itself).
static PIXELS: [Pixels; SLOT_IDS] = [const { Pixels(UnsafeCell::new(0)) }; SLOT_IDS];

/// The tests share [`PIXELS`] (slot ids start at 0 in every pool), so they run one at a time.
static SERIAL: Mutex<()> = Mutex::new(());

/// The value a slot holds while the JS/GL thread draws into it.
const DRAWING: u64 = u64::MAX - 1;

fn pixels(slot_id: u32) -> *mut u64 {
    let i = slot_id as usize;
    assert!(i < SLOT_IDS, "slot id {slot_id} past the test's cells");
    PIXELS[i].0.get()
}

/// Live mock slots, shared with the test's final check.
#[derive(Clone, Default)]
struct MockSlots(Arc<Mutex<BTreeSet<u32>>>);

impl SlotAllocator for MockSlots {
    fn create(&mut self, slot_id: u32, bucket: Bucket) -> Result<FrameSlot, PipelineError> {
        assert!(self.0.lock().unwrap().insert(slot_id));
        Ok(FrameSlot::mock(slot_id, bucket.width, bucket.height))
    }

    fn destroy(&mut self, slot: Arc<FrameSlot>) {
        assert!(self.0.lock().unwrap().remove(&slot.slot_id()));
    }
}

/// The CPU stand-in for GL: `produce` hands `(fence, seq)` to a "GPU" thread that signals it a
/// little later, as the GPU completes a frame after `glFlush`.
struct CpuTarget {
    gpu: Sender<(GpuFence, u64, u32)>,
}

impl StageTarget<()> for CpuTarget {
    type Allocator = MockSlots;

    fn prepare(&mut self, _: &mut ()) {}

    fn new_fence(&mut self) -> Result<GpuFence, PipelineError> {
        Ok(GpuFence::mock())
    }

    fn attach(
        &mut self,
        _: &mut (),
        _: &MockSlots,
        frame: &SlotFrame,
        _: u32,
        _: u32,
    ) -> Result<(), PipelineError> {
        // SAFETY: a plain write; its order against the other threads is the protocol's (see PIXELS).
        unsafe { pixels(frame.slot_id).write(DRAWING) };
        Ok(())
    }

    fn produce(
        &mut self,
        _: &mut (),
        _: &MockSlots,
        frame: &SlotFrame,
        fence: &GpuFence,
        _: ErrorContext,
    ) -> Result<(), PipelineError> {
        self.gpu
            .send((fence.clone(), frame.seq, frame.slot_id))
            .map_err(|_| PipelineError::internal("the GPU thread is gone"))
    }

    fn detach(&mut self, _: &mut ()) {}
}

type Job = Vec<GpuFrameHandle>;

/// The compositor's side for stage frames: waits for `ready ≥ seq`, "reads" the slot, then drops the
/// handle and sends `SlotReleased` (after its command buffer). `fail_at`: the job index at which it
/// records an error instead (the shutdown after an error).
fn compositor(
    jobs: Receiver<Job>,
    released: Sender<SlotReleased>,
    sticky: Arc<StickyError>,
    fail_at: Option<usize>,
) -> thread::JoinHandle<usize> {
    let shutdown = sticky.shutdown();
    thread::spawn(move || {
        let mut done = 0;
        loop {
            let job = select! {
                recv(jobs) -> j => match j { Ok(j) => j, Err(_) => return done },
                recv(shutdown) -> _ => return done,
            };
            if Some(done) == fail_at {
                sticky.record(PipelineError::internal("compositor probe failure"));
                return done;
            }
            for h in job {
                assert!(
                    h.ready.wait(h.seq, Duration::from_secs(10)),
                    "produced reached seq {} of stage {}",
                    h.seq,
                    h.stage_id
                );
                assert!(h.slot.width() >= h.width && h.slot.height() >= h.height);
                // SAFETY: a plain read after `produced ≥ seq` (see PIXELS).
                let seen = unsafe { pixels(h.slot_id).read() };
                assert_eq!(
                    seen, h.seq,
                    "slot {} of stage {}: the compositor read another frame's pixels",
                    h.slot_id, h.stage_id
                );
                let msg = SlotReleased {
                    stage_id: h.stage_id,
                    slot_id: h.slot_id,
                    seq: h.seq,
                };
                drop(h);
                let _ = released.send(msg);
            }
            done += 1;
        }
    })
}

/// The GPU thread: "renders" each frame (writes its `seq` into the slot) after a short delay, then
/// signals `produced`.
fn gpu(work: Receiver<(GpuFence, u64, u32)>) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        for (fence, seq, slot_id) in work {
            thread::sleep(Duration::from_micros(200));
            // SAFETY: a plain write before the signal (see PIXELS).
            unsafe { pixels(slot_id).write(seq) };
            fence.signal(seq);
        }
    })
}

struct Run {
    _serial: MutexGuard<'static, ()>,
    stages: Stages<(), CpuTarget>,
    jobs: Option<Sender<Job>>,
    compositor: thread::JoinHandle<usize>,
    gpu: thread::JoinHandle<()>,
    slots: MockSlots,
    sticky: Arc<StickyError>,
    /// Stage 1's `produced` fence, once it drew.
    fence: Option<GpuFence>,
}

fn start(gpu_ring: u8, max_in_flight: usize, fail_at: Option<usize>) -> Run {
    let serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let sticky = Arc::new(StickyError::new());
    let (released_tx, released_rx) = unbounded();
    let (jobs_tx, jobs_rx) = bounded(max_in_flight);
    let (gpu_tx, gpu_rx) = unbounded();
    let slots = MockSlots::default();
    let config = PipelineConfig {
        gpu_ring,
        gpu_wait_ms: 10_000,
        ..PipelineConfig::STILL
    };
    let stages = Stages::new(
        CpuTarget { gpu: gpu_tx },
        slots.clone(),
        &config,
        (1920, 1080),
        released_rx,
        Arc::clone(&sticky),
        true,
    )
    .unwrap();
    Run {
        _serial: serial,
        stages,
        jobs: Some(jobs_tx),
        compositor: compositor(jobs_rx, released_tx, Arc::clone(&sticky), fail_at),
        gpu: gpu(gpu_rx),
        slots,
        sticky,
        fence: None,
    }
}

impl Run {
    /// One frame of the loop: stage 1 draws except every third frame (reuse, `drawFps`), stage 2
    /// draws a size that changes every frame (`SplitView`) and leaves the tree every seventh
    /// frame (`destroy_stage`); then `submit_packet` with both frames, waiting for room or
    /// `Shutdown`.
    fn frame(&mut self, f: u32) -> Result<(), PipelineError> {
        let mut gl = ();
        let mut backend = self.stages.backend(&mut gl);
        if !f.is_multiple_of(3) || f == 0 {
            backend.begin_stage(&StageBeginConfig {
                stage_id: 1,
                frame_index: f,
                width: 640,
                height: 360,
                dpr: 2,
            })?;
        }
        let h = backend.end_stage(1, None)?;
        self.fence = Some(h.ready.clone());
        drop(h);
        let mut used = vec![1];
        if f % 7 == 6 {
            backend.destroy_stage(2);
        } else {
            backend.begin_stage(&StageBeginConfig {
                stage_id: 2,
                frame_index: f,
                width: 100 + (f * 37) % 500,
                height: 80 + (f * 11) % 200,
                dpr: 1,
            })?;
            backend.end_stage(2, None)?;
            used.push(2);
        }
        let job = self.stages.take_frames(&used);
        let shutdown = self.sticky.shutdown();
        let jobs = self.jobs.as_ref().expect("running");
        select! {
            send(jobs, job) -> sent => sent.map_err(|_| PipelineError::internal("compositor gone")),
            recv(shutdown) -> _ => Err(PipelineError::internal("stopped")),
        }
    }

    /// Finish or abort: the jobs channel closes, the compositor is joined, then the slots go back.
    fn end(mut self) -> (usize, Arc<StickyError>, MockSlots) {
        drop(self.jobs.take());
        let done = self.compositor.join().expect("compositor thread");
        let mut gl = ();
        self.stages.poll_released(&mut gl);
        drop(self.stages.shutdown(&mut gl));
        // The target (with the GPU thread's sender) went with the stages.
        self.gpu.join().expect("GPU thread");
        (done, self.sticky, self.slots)
    }
}

/// 200 frames of two stages at `gpu_ring` 3 with two frames in flight: every frame reaches the
/// compositor after its `produced`, slots come back through `SlotReleased`, and at the end every
/// slot is given back.
#[test]
fn frames_flow_and_every_slot_comes_back() {
    let mut run = start(3, 2, None);
    for f in 0..200 {
        run.frame(f).unwrap();
    }
    let (done, sticky, slots) = run.end();
    assert_eq!(done, 200);
    assert!(sticky.get().is_none(), "{:?}", sticky.get());
    assert!(slots.0.lock().unwrap().is_empty(), "slots left");
}

/// `gpu_ring` 1 with one frame in flight: each `begin_stage` waits for the previous frame's
/// `SlotReleased` (no deadlock with `gpu_ring = 1`).
#[test]
fn one_slot_per_stage_does_not_deadlock() {
    let mut run = start(1, 1, None);
    for f in 0..60 {
        run.frame(f).unwrap();
    }
    let (done, sticky, slots) = run.end();
    assert_eq!(done, 60);
    assert!(sticky.get().is_none(), "{:?}", sticky.get());
    assert!(slots.0.lock().unwrap().is_empty());
}

/// An error on the compositor thread mid-run: `Shutdown` wakes the JS/GL thread wherever it waits
/// (the channel or a slot wait), the fences are signaled with `u64::MAX`, the threads join and
/// every slot still goes back.
#[test]
fn a_compositor_error_stops_the_loop_and_the_slots_go_back() {
    let mut run = start(1, 1, Some(10));
    let mut stopped = None;
    for f in 0..100 {
        if let Err(e) = run.frame(f) {
            stopped = Some((f, e));
            break;
        }
    }
    let (f, _) = stopped.expect("the loop stops after the compositor's error");
    assert!(f >= 10, "stopped at frame {f}");
    let fence = run.fence.clone().expect("stage 1 drew");
    // After `end`: it joins the thread that recorded the error, so the fences are signaled (the
    // loop wakes before they are).
    let (done, sticky, slots) = run.end();
    assert_eq!(
        fence.value(),
        u64::MAX,
        "the fence is signaled with u64::MAX"
    );
    assert_eq!(done, 10);
    assert_eq!(sticky.get().map(PipelineError::code), Some("OX_INTERNAL"));
    assert!(slots.0.lock().unwrap().is_empty());
}
