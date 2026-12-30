//! Every slot transition without a GPU, on the real `SlotPool` with a `SlotAllocator` mock; and a
//! `proptest` of random sequences.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use crossbeam_channel::{Sender, unbounded};
use oxtrope_core::{FrameSlot, Never, PipelineConfig, PipelineError, SlotReleased};
use proptest::prelude::*;

use super::*;

/// The mock allocator: creates `FrameSlot::mock`s and keeps the ids of the live ones. A slot
/// destroyed while anyone else still holds it (a frame in flight) fails the test.
#[derive(Default)]
struct MockAllocator {
    live: BTreeSet<u32>,
    created: Vec<(u32, Bucket)>,
    destroyed: Vec<u32>,
}

impl SlotAllocator for MockAllocator {
    fn create(&mut self, slot_id: u32, bucket: Bucket) -> Result<FrameSlot, PipelineError> {
        assert!(self.live.insert(slot_id), "slot {slot_id} created twice");
        self.created.push((slot_id, bucket));
        Ok(FrameSlot::mock(slot_id, bucket.width, bucket.height))
    }

    fn destroy(&mut self, slot: Arc<FrameSlot>) {
        let id = slot.slot_id();
        assert_eq!(
            Arc::strong_count(&slot),
            1,
            "slot {id} destroyed while a frame still holds it"
        );
        assert!(self.live.remove(&id), "slot {id} destroyed twice");
        self.destroyed.push(id);
    }
}

/// The compositor side of a test: drops a frame's handle, then sends `SlotReleased`.
struct Rig {
    pool: SlotPool<MockAllocator>,
    released: Sender<SlotReleased>,
    shutdown: Option<Sender<Never>>,
}

#[derive(Debug)]
struct Target {
    slot_id: u32,
    seq: u64,
    width: u32,
    height: u32,
}

const OUT: (u32, u32) = (1920, 1080);

fn rig(gpu_ring: u8, gpu_wait_ms: u32) -> Rig {
    let (released, released_rx) = unbounded();
    let (shutdown, shutdown_rx) = crossbeam_channel::bounded(0);
    let config = PipelineConfig {
        gpu_ring,
        gpu_wait_ms,
        ..PipelineConfig::STILL
    };
    let pool = SlotPool::new(MockAllocator::default(), &config, released_rx, shutdown_rx).unwrap();
    Rig {
        pool,
        released,
        shutdown: Some(shutdown),
    }
}

impl Rig {
    fn release(&self, frame: SlotFrame) {
        let msg = SlotReleased {
            stage_id: frame.stage_id,
            slot_id: frame.slot_id,
            seq: frame.seq,
        };
        drop(frame);
        self.released.send(msg).unwrap();
    }

    /// `begin_stage`, keeping only what the GL side needs after it: no `Arc` of the slot, which
    /// the mock would see as a frame still holding it.
    fn begin(&mut self, stage: u32, frame: u32, w: u32, h: u32) -> Result<Target, PipelineError> {
        let t = self.pool.begin_stage(stage, frame, w, h, OUT)?;
        Ok(Target {
            slot_id: t.slot_id,
            seq: t.seq,
            width: t.slot.width(),
            height: t.slot.height(),
        })
    }

    fn state(&self, target: &Target) -> Option<SlotState> {
        self.pool.state(target.slot_id)
    }

    fn live(&self) -> usize {
        self.pool.allocator().live.len()
    }
}

fn code(r: Result<impl std::fmt::Debug, PipelineError>) -> &'static str {
    r.expect_err("expected an error").code()
}

#[test]
fn buckets_are_64_px_up_to_the_output_size() {
    let b = |w, h| Bucket::for_size(w, h, 1920, 1080);
    assert_eq!(
        b(100, 100),
        Bucket {
            width: 128,
            height: 128
        }
    );
    assert_eq!(
        b(128, 64),
        Bucket {
            width: 128,
            height: 64
        }
    );
    assert_eq!(
        b(129, 65),
        Bucket {
            width: 192,
            height: 128
        }
    );
    // The padding stops at the output size (1080 is not a multiple of 64).
    assert_eq!(
        b(1900, 1050),
        Bucket {
            width: 1920,
            height: 1080
        }
    );
    assert_eq!(
        b(1920, 1080),
        Bucket {
            width: 1920,
            height: 1080
        }
    );
    // A size 0 (a SplitView panel at the start of a wipe) gets the smallest bucket.
    assert_eq!(
        b(0, 0),
        Bucket {
            width: 64,
            height: 64
        }
    );
    // Never smaller than the active size: the limit caps only the padding.
    assert_eq!(
        b(2000, 1100),
        Bucket {
            width: 2000,
            height: 1100
        }
    );
}

/// The bucket limit comes with each `begin_stage`: the stage's own `dpr` scales it (`videoW·dpr
/// × videoH·dpr`), so the same stage at `dpr = 1` and `dpr = 2` pads to a different limit, and a
/// new limit that changes the bucket is a new pool.
#[test]
fn the_bucket_limit_comes_with_each_begin_stage() {
    let mut r = rig(1, 10_000);
    let at = |r: &mut Rig, w, h, limit| {
        let t = r.pool.begin_stage(1, 0, w, h, limit).unwrap();
        let size = (t.slot.width(), t.slot.height());
        drop(t);
        let f = r.pool.end_stage(1).unwrap();
        r.release(f);
        size
    };
    // 1900×1050 at dpr 1 under a 1920×1080 video: padded to the limit.
    assert_eq!(at(&mut r, 1900, 1050, (1920, 1080)), (1920, 1080));
    // The same stage at dpr 2 (3800×2100 under 3840×2160): 64 px buckets up to the larger limit.
    assert_eq!(at(&mut r, 3800, 2100, (3840, 2160)), (3840, 2112));
    // dpr 2 with a smaller active size: 64 px buckets, not the dpr-1 limit.
    assert_eq!(at(&mut r, 1900, 1050, (3840, 2160)), (1920, 1088));
    r.pool.check_invariants().unwrap();
}

/// Every edge of the state machine on one slot (`gpu_ring = 2`, so a second slot takes the draws
/// while the first one is in flight).
#[test]
fn every_transition_of_the_diagram() {
    let mut r = rig(2, 10_000);

    // Free → Rendering (begin_stage: seq += 1, in_flight += 1).
    let a = r.begin(1, 0, 320, 180).unwrap();
    assert_eq!((a.seq, r.state(&a)), (1, Some(SlotState::Rendering)));
    // Rendering → InFlight, held (end_stage: produced = seq, held = true).
    let f1 = r.pool.end_stage(1).unwrap();
    assert_eq!((f1.slot_id, f1.seq), (a.slot_id, 1));
    assert_eq!(r.state(&a), Some(SlotState::InFlight { held: true }));
    // InFlight, held → InFlight, held (end_stage without drawing: in_flight += 1, same seq).
    let f2 = r.pool.end_stage(1).unwrap();
    assert_eq!((f2.slot_id, f2.seq), (a.slot_id, 1));
    assert!(Arc::ptr_eq(&f1.slot, &f2.slot));
    // InFlight → Held once every frame is back (on_slot_released, in_flight == 0).
    r.release(f1);
    r.pool.poll_released().unwrap();
    assert_eq!(r.state(&a), Some(SlotState::InFlight { held: true }));
    r.release(f2);
    r.pool.poll_released().unwrap();
    assert_eq!(r.state(&a), Some(SlotState::Held));
    // Held → InFlight, held (end_stage without drawing).
    let f3 = r.pool.end_stage(1).unwrap();
    assert_eq!((f3.slot_id, f3.seq), (a.slot_id, 1));
    assert_eq!(r.state(&a), Some(SlotState::InFlight { held: true }));
    // InFlight, held → InFlight, !held (begin_stage of a new frame unpins it; the draw goes
    // to the other slot, since this one is in flight).
    let b = r.begin(1, 1, 320, 180).unwrap();
    assert_ne!(b.slot_id, a.slot_id);
    assert_eq!(b.seq, 2);
    assert_eq!(r.state(&a), Some(SlotState::InFlight { held: false }));
    let fb = r.pool.end_stage(1).unwrap();
    // InFlight, !held → Free (on_slot_released, in_flight == 0).
    r.release(f3);
    r.pool.poll_released().unwrap();
    assert_eq!(r.state(&a), Some(SlotState::Free));
    // Held → Free (begin_stage of a new frame unpins the held slot).
    r.release(fb);
    r.pool.poll_released().unwrap();
    assert_eq!(r.state(&b), Some(SlotState::Held));
    let c = r.begin(1, 2, 320, 180).unwrap();
    assert_eq!(c.slot_id, a.slot_id, "the free slot is drawn again");
    assert_eq!(r.state(&b), Some(SlotState::Free));
    // Rendering → (destroy_stage) the slot never reached the compositor: in_flight -= 1
    // locally, the pool is retired and its slots go back to the allocator.
    r.pool.destroy_stage(1).unwrap();
    assert_eq!(r.pool.state(a.slot_id), None);
    assert_eq!(r.live(), 0);
    assert_eq!(r.pool.allocator().created.len(), 2, "gpu_ring = 2 slots");
}

#[test]
fn refusals_are_ox_usage_and_change_nothing() {
    let mut r = rig(2, 10_000);
    // end_stage on a stage that never drew.
    assert_eq!(code(r.pool.end_stage(7)), "OX_USAGE");
    let a = r.begin(1, 0, 64, 64).unwrap();
    // begin_stage while a stage (the same or another) is Rendering.
    assert_eq!(code(r.begin(1, 0, 64, 64)), "OX_USAGE");
    assert_eq!(code(r.begin(2, 0, 64, 64)), "OX_USAGE");
    // A seek between the begin and the end of a stage.
    assert_eq!(code(r.pool.seek()), "OX_USAGE");
    assert_eq!(r.state(&a), Some(SlotState::Rendering));
    let f = r.pool.end_stage(1).unwrap();
    assert_eq!(f.seq, 1);
    // A SlotReleased the pool never handed out is an engine invariant (code 6).
    let wrong = |stage_id, slot_id, seq| SlotReleased {
        stage_id,
        slot_id,
        seq,
    };
    assert_eq!(
        code(r.pool.on_slot_released(wrong(1, f.slot_id, 2))),
        "OX_INTERNAL"
    );
    assert_eq!(
        code(r.pool.on_slot_released(wrong(2, f.slot_id, 1))),
        "OX_INTERNAL"
    );
    assert_eq!(
        code(r.pool.on_slot_released(wrong(1, 99, 1))),
        "OX_INTERNAL"
    );
    r.release(f);
    r.pool.poll_released().unwrap();
    assert_eq!(r.state(&a), Some(SlotState::Held));
    // A second release of the same frame: in_flight is already 0.
    assert_eq!(
        code(r.pool.on_slot_released(wrong(1, a.slot_id, 1))),
        "OX_INTERNAL"
    );
}

/// `gpu_ring = 1`: `begin_stage` unpins the previous slot before it picks one, so it waits for
/// that slot's `SlotReleased` instead of deadlocking; the compositor sends it from another
/// thread while the JS/GL thread waits in the `select!`.
#[test]
fn reuse_at_gpu_ring_1_waits_for_the_release_without_deadlock() {
    let mut r = rig(1, 10_000);
    let a = r.begin(1, 0, 480, 270).unwrap();
    let f1 = r.pool.end_stage(1).unwrap();
    // Reuse without drawing on the one slot.
    let f2 = r.pool.end_stage(1).unwrap();
    assert_eq!(f2.slot_id, a.slot_id);
    let released = r.released.clone();
    let compositor = thread::spawn(move || {
        thread::sleep(Duration::from_millis(20));
        for f in [f1, f2] {
            let msg = SlotReleased {
                stage_id: f.stage_id,
                slot_id: f.slot_id,
                seq: f.seq,
            };
            drop(f);
            released.send(msg).unwrap();
        }
    });
    let b = r.begin(1, 1, 480, 270).unwrap();
    compositor.join().unwrap();
    assert_eq!((b.slot_id, b.seq), (a.slot_id, 2));
    assert_eq!(r.pool.allocator().created.len(), 1);
}

/// With nothing released the wait ends after `gpu_wait_ms` with code 3; after an error elsewhere
/// (`Shutdown`) it ends at once.
#[test]
fn a_slot_wait_ends_on_the_limit_and_on_shutdown() {
    let mut r = rig(1, 30);
    r.begin(1, 0, 64, 64).unwrap();
    let f = r.pool.end_stage(1).unwrap();
    let err = r.begin(1, 1, 64, 64).unwrap_err();
    assert_eq!(err.code(), "OX_GPU");
    assert!(
        matches!(err, PipelineError::Gpu { ctx, .. } if ctx.stage_id == Some(1) && ctx.frame == Some(1))
    );
    // The pool is consistent after the refusal: the release frees the slot for the next frame.
    r.release(f);
    let b = r.begin(1, 2, 64, 64).unwrap();
    assert_eq!(b.seq, 2);
    let _f = r.pool.end_stage(1).unwrap();

    let mut r2 = rig(1, 10_000);
    r2.begin(1, 0, 64, 64).unwrap();
    let _held = r2.pool.end_stage(1).unwrap();
    drop(r2.shutdown.take());
    let err = r2.begin(1, 1, 64, 64).unwrap_err();
    assert_eq!(
        err.code(),
        "OX_INTERNAL",
        "the caller reports the sticky error instead"
    );
}

/// A new size in the same bucket reuses the pool; a new bucket makes a new pool, and the old one
/// (retired) gives its slots back only when none is in flight or held.
#[test]
fn bucket_change_retires_the_old_pool() {
    let mut r = rig(2, 10_000);
    let a = r.begin(1, 0, 100, 100).unwrap();
    assert_eq!((a.width, a.height), (128, 128));
    let fa = r.pool.end_stage(1).unwrap();
    r.release(fa);
    // 120 × 110: the same bucket, the same pool and slot.
    let b = r.begin(1, 1, 120, 110).unwrap();
    assert_eq!(b.slot_id, a.slot_id);
    let fb = r.pool.end_stage(1).unwrap();
    // 130 × 100: bucket 192 × 128, a new pool; the old slot is in flight, so it stays.
    let c = r.begin(1, 2, 130, 100).unwrap();
    assert_eq!((c.width, c.height), (192, 128));
    assert_ne!(c.slot_id, a.slot_id);
    assert_eq!(r.state(&a), Some(SlotState::InFlight { held: false }));
    assert_eq!(r.live(), 2);
    let fc = r.pool.end_stage(1).unwrap();
    // Its release lets the retired pool go: the slot returns to the allocator.
    r.release(fb);
    r.pool.poll_released().unwrap();
    assert_eq!(r.pool.state(a.slot_id), None);
    assert_eq!(r.pool.allocator().destroyed, vec![a.slot_id]);
    // Back to the first bucket: a new pool, not the retired one.
    r.release(fc);
    let d = r.begin(1, 3, 100, 100).unwrap();
    assert_ne!(d.slot_id, a.slot_id);
    assert_eq!(d.seq, 4);
    // The 192 × 128 pool was retired with its slot Held: begin_stage unpinned it first, so it
    // went back at once.
    assert_eq!(r.pool.state(c.slot_id), None);
    assert_eq!(r.live(), 1);
}

/// Two stages in one pass: each has its own pool and `seq`; one is reused without drawing while the
/// other draws.
#[test]
fn two_stages_in_one_pass() {
    let mut r = rig(1, 10_000);
    let a = r.begin(1, 0, 640, 360).unwrap();
    let fa = r.pool.end_stage(1).unwrap();
    let b = r.begin(2, 0, 640, 360).unwrap();
    let fb = r.pool.end_stage(2).unwrap();
    assert_ne!(
        a.slot_id, b.slot_id,
        "a pool per stage, also for the same bucket"
    );
    assert_eq!((fa.seq, fb.seq), (1, 1));
    // Next pass: stage 1 is reused without drawing (drawFps), stage 2 draws.
    let fa2 = r.pool.end_stage(1).unwrap();
    r.release(fb);
    let b2 = r.begin(2, 1, 640, 360).unwrap();
    assert_eq!((b2.slot_id, b2.seq), (b.slot_id, 2));
    let fb2 = r.pool.end_stage(2).unwrap();
    assert_eq!((fa2.slot_id, fa2.seq), (a.slot_id, 1));
    // Stage 2 leaves the tree while its frame is in flight; stage 1 is untouched.
    r.pool.destroy_stage(2).unwrap();
    assert_eq!(r.state(&b2), Some(SlotState::InFlight { held: false }));
    r.release(fb2);
    r.pool.poll_released().unwrap();
    assert_eq!(r.pool.state(b.slot_id), None);
    assert_eq!(r.state(&a), Some(SlotState::InFlight { held: true }));
    r.release(fa);
    r.release(fa2);
    r.pool.poll_released().unwrap();
    assert_eq!(r.state(&a), Some(SlotState::Held));
}

/// `still --frame=44,46,45`: `seq` follows the draws, not the frame numbers, and never goes back; a
/// seek clears the pinned slots, so a frame after it must draw.
#[test]
fn frames_44_46_45() {
    let mut r = rig(1, 10_000);
    let mut seqs = Vec::new();
    for frame in [44, 46, 45] {
        r.pool.seek().unwrap();
        assert_eq!(
            code(r.pool.end_stage(1)),
            "OX_USAGE",
            "frame {frame}: nothing to reuse"
        );
        r.begin(1, frame, 1920, 1080).unwrap();
        let f = r.pool.end_stage(1).unwrap();
        seqs.push(f.seq);
        r.release(f);
    }
    assert_eq!(seqs, [1, 2, 3]);
    assert_eq!(
        r.pool.allocator().created.len(),
        1,
        "one slot at gpu_ring = 1"
    );
    // A stage destroyed and drawn again keeps counting (the compositor's fence only grows).
    r.pool.destroy_stage(1).unwrap();
    r.begin(1, 47, 1920, 1080).unwrap();
    assert_eq!(r.pool.end_stage(1).unwrap().seq, 4);
}

#[test]
fn destroy_stage_while_rendering_returns_the_slot() {
    let mut r = rig(1, 10_000);
    let a = r.begin(3, 0, 64, 64).unwrap();
    let id = a.slot_id;
    r.pool.destroy_stage(3).unwrap();
    assert_eq!(r.pool.state(id), None);
    assert_eq!(r.live(), 0);
    // Another stage can begin: nothing is Rendering any more.
    r.begin(4, 0, 64, 64).unwrap();
    r.pool.end_stage(4).unwrap();
    // A stage that is not there: nothing to do.
    r.pool.destroy_stage(99).unwrap();
}

/// `gpu_wait_ms` limits the whole wait of one `begin_stage`: releases of another stage's
/// frames, which free nothing here, do not extend it.
#[test]
fn the_wait_limit_is_not_rearmed_by_other_releases() {
    let mut r = rig(1, 100);
    r.begin(1, 0, 64, 64).unwrap();
    let _stage1 = r.pool.end_stage(1).unwrap();
    r.begin(2, 0, 64, 64).unwrap();
    let mut stage2 = vec![r.pool.end_stage(2).unwrap()];
    for _ in 0..7 {
        stage2.push(r.pool.end_stage(2).unwrap());
    }
    let released = r.released.clone();
    let sent = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counter = Arc::clone(&sent);
    let compositor = thread::spawn(move || {
        for f in stage2 {
            thread::sleep(Duration::from_millis(40));
            let msg = SlotReleased {
                stage_id: f.stage_id,
                slot_id: f.slot_id,
                seq: f.seq,
            };
            drop(f);
            let _ = released.send(msg);
            counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    });
    let err = r.pool.begin_stage(1, 1, 64, 64, OUT).unwrap_err();
    let sent_at_error = sent.load(std::sync::atomic::Ordering::SeqCst);
    compositor.join().unwrap();
    assert_eq!(err.code(), "OX_GPU");
    // Re-armed per message, the wait would end only after the last of the 8 releases.
    assert!(
        sent_at_error < 8,
        "the wait outlived {sent_at_error} releases"
    );
}

/// A `SlotReleased` for a slot between `begin_stage` and `end_stage`: that frame never reached
/// the compositor, so the message is an engine invariant (code 6) and changes nothing.
#[test]
fn a_release_of_a_rendering_slot_is_internal() {
    let mut r = rig(1, 10_000);
    let a = r.begin(1, 0, 64, 64).unwrap();
    let msg = SlotReleased {
        stage_id: 1,
        slot_id: a.slot_id,
        seq: a.seq,
    };
    assert_eq!(code(r.pool.on_slot_released(msg)), "OX_INTERNAL");
    assert_eq!(r.state(&a), Some(SlotState::Rendering));
    assert_eq!(r.pool.end_stage(1).unwrap().seq, 1);
}

/// `shutdown` gives back every slot, in flight, held or Rendering.
#[test]
fn shutdown_gives_back_every_slot() {
    let mut r = rig(2, 10_000);
    r.begin(1, 0, 64, 64).unwrap();
    let f = r.pool.end_stage(1).unwrap();
    r.begin(2, 0, 64, 64).unwrap();
    drop(f);
    let allocator = r.pool.shutdown();
    assert!(allocator.live.is_empty());
    assert_eq!(allocator.destroyed.len(), 2);
}

// ---- Random sequences ----

#[derive(Debug, Clone)]
enum Op {
    Begin {
        stage: u32,
        width: u32,
        height: u32,
    },
    End {
        stage: u32,
    },
    Destroy {
        stage: u32,
    },
    Seek,
    /// The compositor finishes the `i`-th outstanding frame (modulo their number).
    Release {
        i: usize,
    },
}

fn op() -> impl Strategy<Value = Op> {
    // Three sizes over two buckets of 64 px, so bucket changes and returns happen often.
    let size = prop_oneof![Just(100u32), Just(120), Just(140)];
    prop_oneof![
        3 => (0..3u32, size.clone(), size).prop_map(|(stage, width, height)| Op::Begin { stage, width, height }),
        3 => (0..3u32).prop_map(|stage| Op::End { stage }),
        1 => (0..3u32).prop_map(|stage| Op::Destroy { stage }),
        1 => Just(Op::Seek),
        3 => any::<usize>().prop_map(|i| Op::Release { i }),
    ]
}

/// What the test knows of a stage without looking into the pool.
#[derive(Default, Clone, Copy)]
struct ModelStage {
    /// The slot and seq of the begun frame (Rendering).
    rendering: Option<(u32, u64)>,
    /// The slot and seq of the last drawn frame, while it is pinned.
    held: Option<(u32, u64)>,
    /// The bucket of the stage's current pool.
    bucket: Option<Bucket>,
    /// Bumped with every new pool of the stage (a bucket change, `destroy_stage`).
    generation: u64,
}

fn run(gpu_ring: u8, ops: Vec<Op>, abort: bool) -> Result<(), TestCaseError> {
    // A short limit: a wait the compositor cannot end (nothing to release) ends as code 3.
    let mut r = rig(gpu_ring, 1);
    let mut stages = [ModelStage::default(); 3];
    // Frames handed to the compositor, with the generation of their stage's pool.
    let mut outstanding: Vec<(SlotFrame, u64)> = Vec::new();
    let mut last_seq = [0u64; 3];
    for op in ops {
        match op {
            Op::Begin {
                stage,
                width,
                height,
            } => {
                let s = stage as usize;
                let busy = stages.iter().any(|m| m.rendering.is_some());
                let bucket = Bucket::for_size(width, height, OUT.0, OUT.1);
                if !busy && stages[s].bucket != Some(bucket) {
                    stages[s].bucket = Some(bucket);
                    stages[s].generation += 1;
                }
                match r.pool.begin_stage(stage, 0, width, height, OUT) {
                    Ok(t) => {
                        prop_assert!(!busy);
                        // Never a slot the compositor may still read or the stage pinned.
                        prop_assert!(!outstanding.iter().any(|(f, _)| f.slot_id == t.slot_id));
                        prop_assert_eq!(
                            (t.slot.width(), t.slot.height()),
                            (bucket.width, bucket.height)
                        );
                        prop_assert!(t.seq > last_seq[s], "seq grows per stage");
                        last_seq[s] = t.seq;
                        stages[s].rendering = Some((t.slot_id, t.seq));
                        stages[s].held = None;
                    }
                    Err(e) if busy => prop_assert_eq!(e.code(), "OX_USAGE"),
                    Err(e) => {
                        // Only a wait the compositor could not end: every slot of the
                        // stage's current pool (full) has a frame still in flight.
                        prop_assert_eq!(e.code(), "OX_GPU");
                        let generation = stages[s].generation;
                        let blocking: BTreeSet<u32> = outstanding
                            .iter()
                            .filter(|(f, g)| f.stage_id == stage && *g == generation)
                            .map(|(f, _)| f.slot_id)
                            .collect();
                        prop_assert_eq!(blocking.len(), usize::from(gpu_ring));
                        stages[s].held = None;
                    }
                }
            }
            Op::End { stage } => {
                let s = stage as usize;
                let m = stages[s];
                match (r.pool.end_stage(stage), m.rendering, m.held) {
                    (Ok(f), Some((slot, seq)), _) | (Ok(f), None, Some((slot, seq))) => {
                        prop_assert_eq!((f.slot_id, f.seq, f.stage_id), (slot, seq, stage));
                        stages[s].rendering = None;
                        stages[s].held = Some((slot, seq));
                        outstanding.push((f, stages[s].generation));
                    }
                    (Err(e), None, None) => prop_assert_eq!(e.code(), "OX_USAGE"),
                    (got, ..) => {
                        prop_assert!(false, "end_stage({}): {:?}", stage, got.map(|f| f.seq))
                    }
                }
            }
            Op::Destroy { stage } => {
                r.pool.destroy_stage(stage).unwrap();
                let m = &mut stages[stage as usize];
                *m = ModelStage {
                    generation: m.generation + 1,
                    ..ModelStage::default()
                };
            }
            Op::Seek => {
                let busy = stages.iter().any(|m| m.rendering.is_some());
                match r.pool.seek() {
                    Ok(()) => {
                        prop_assert!(!busy);
                        for m in &mut stages {
                            m.held = None;
                        }
                    }
                    Err(e) => {
                        prop_assert!(busy);
                        prop_assert_eq!(e.code(), "OX_USAGE");
                    }
                }
            }
            Op::Release { i } => {
                if !outstanding.is_empty() {
                    let (f, _) = outstanding.swap_remove(i % outstanding.len());
                    r.release(f);
                }
            }
        }
        r.pool.check_invariants().unwrap();
    }
    if abort {
        // An abort: the compositor is gone with its frames, no SlotReleased comes; shutdown gives
        // every slot back anyway.
        drop(outstanding);
    } else {
        // The end of a run: every frame comes back and every stage leaves; nothing leaks.
        for (f, _) in std::mem::take(&mut outstanding) {
            r.release(f);
        }
        for stage in 0..3 {
            r.pool.destroy_stage(stage).unwrap();
        }
        r.pool.check_invariants().unwrap();
        prop_assert_eq!(r.live(), 0);
    }
    let allocator = r.pool.shutdown();
    prop_assert!(allocator.live.is_empty());
    prop_assert_eq!(allocator.created.len(), allocator.destroyed.len());
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: if cfg!(miri) { 4 } else { 256 },
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn random_sequences_keep_the_slot_invariants(
        gpu_ring in 1u8..=3,
        ops in proptest::collection::vec(op(), 0..60),
        abort in any::<bool>(),
    ) {
        run(gpu_ring, ops, abort)?;
    }
}
