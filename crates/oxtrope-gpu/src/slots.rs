//! The slot state machine of the stage outputs: `SlotPool` over a `SlotAllocator`, on the JS/GL
//! thread. Neutral code: the platform slot (`IOSurface`/`EGLImage`) is the allocator's, so the
//! machine runs on a pure-Rust mock under `miri` and `proptest`.
//!
//! A slot is `Free` (`in_flight == 0`, not held), `Rendering` (begun, not ended), `InFlight`
//! (frames not yet back from the compositor; held or not) or `Held` (back, still pinned by its
//! stage for reuse without drawing).

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crossbeam_channel::{Receiver, TryRecvError, select};
use oxtrope_core::{
    ErrorContext, FrameSlot, PipelineConfig, PipelineError, Shutdown, SlotReleased,
};

/// The slot size step: backing storage in 64 px buckets, so an animated stage size (`SplitView`)
/// does not reallocate every frame.
pub const BUCKET_STEP: u32 = 64;

/// The storage size of a slot: its size rounded up to [`BUCKET_STEP`], the padding capped at
/// a limit (`videoW·dpr × videoH·dpr`). Frames draw into the active sub-rect `(0, 0, w, h)`
/// (`GpuFrameHandle.{width, height}`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Bucket {
    pub width: u32,
    pub height: u32,
}

impl Bucket {
    /// The bucket of an active size `width × height` with the limit `limit_width ×
    /// limit_height`. The limit caps only the padding: a bucket is never smaller than the
    /// active size, and a size 0 gets the smallest bucket.
    pub fn for_size(width: u32, height: u32, limit_width: u32, limit_height: u32) -> Self {
        let side = |x: u32, limit: u32| {
            let padded = x.max(1).div_ceil(BUCKET_STEP).saturating_mul(BUCKET_STEP);
            padded.min(x.max(limit)).max(1)
        };
        Self {
            width: side(width, limit_width),
            height: side(height, limit_height),
        }
    }
}

/// Creates and destroys the platform slots of a pool (macOS and the `test-mocks` mock). Called only
/// on the JS/GL thread.
pub trait SlotAllocator {
    /// A new slot of `bucket`'s size; `slot_id` is unique in its `SlotPool` for the session.
    fn create(&mut self, slot_id: u32, bucket: Bucket) -> Result<FrameSlot, PipelineError>;
    /// Releases a slot no frame uses any more (`in_flight == 0`, not held) and its JS/GL-thread
    /// resources (macOS: the `EGLImage`, its GL texture and the slot's `stageFbo`).
    fn destroy(&mut self, slot: Arc<FrameSlot>);
}

/// A slot and the frame it holds: what `begin_stage` draws into and what `end_stage` hands to
/// the `GpuFrameHandle` (the same `slot`, `slot_id` and `seq`).
#[derive(Debug, Clone)]
pub struct SlotFrame {
    pub slot: Arc<FrameSlot>,
    pub stage_id: u32,
    pub slot_id: u32,
    /// The stage's `seq` of the frame: `produced` and `StageFrameRef` use it.
    pub seq: u64,
}

/// The state of one slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SlotState {
    Free,
    Rendering,
    InFlight { held: bool },
    Held,
}

struct Slot {
    id: u32,
    frame: Arc<FrameSlot>,
    last_seq: u64,
    /// Frames of this slot whose `SlotReleased` has not arrived.
    in_flight: u32,
    /// Pinned as its stage's last frame for reuse by `drawFps`/`<AtFrame>`.
    held: bool,
}

impl Slot {
    fn free(&self) -> bool {
        self.in_flight == 0 && !self.held
    }
}

/// One stage's slots of one bucket (a new bucket = a new pool).
struct Pool {
    stage_id: u32,
    bucket: Bucket,
    /// No new frame draws here; its slots go back to the allocator once all are free.
    retired: bool,
    slots: Vec<Slot>,
}

#[derive(Default)]
struct Stage {
    /// The stage's current (not retired) pool.
    pool: u64,
    /// The slot this stage pinned (`held_by_stage`).
    held: Option<u32>,
    /// The slot between `begin_stage` and `end_stage`.
    rendering: Option<u32>,
}

/// The slot pools of every stage of a session; `GpuRenderBackend` delegates to it in
/// `begin_stage`/`end_stage`/`on_slot_released`/`destroy_stage`.
pub struct SlotPool<A: SlotAllocator> {
    allocator: A,
    ring: usize,
    wait: Duration,
    released: Receiver<SlotReleased>,
    shutdown: Shutdown,
    pools: BTreeMap<u64, Pool>,
    next_pool: u64,
    next_slot: u32,
    stages: HashMap<u32, Stage>,
    /// Per stage, kept across `destroy_stage`: the `seq` counters never go back.
    seqs: HashMap<u32, u64>,
    /// The stage in `Rendering` (one at a time).
    rendering: Option<u32>,
}

impl<A: SlotAllocator> SlotPool<A> {
    /// `config`: `gpu_ring` slots per pool, `gpu_wait_ms` for a slot wait; `released`: the
    /// `SlotReleased` channel from the compositor; `shutdown`: the session's.
    pub fn new(
        allocator: A,
        config: &PipelineConfig,
        released: Receiver<SlotReleased>,
        shutdown: Shutdown,
    ) -> Result<Self, PipelineError> {
        if config.gpu_ring == 0 {
            return Err(PipelineError::internal("gpu_ring 0: a stage has no slot"));
        }
        Ok(Self {
            allocator,
            ring: usize::from(config.gpu_ring),
            wait: Duration::from_millis(u64::from(config.gpu_wait_ms)),
            released,
            shutdown,
            pools: BTreeMap::new(),
            next_pool: 0,
            next_slot: 0,
            stages: HashMap::new(),
            seqs: HashMap::new(),
            rendering: None,
        })
    }

    pub fn allocator(&self) -> &A {
        &self.allocator
    }

    /// Begins a drawn frame of `stage_id` whose output is `width × height` (the stage's
    /// `W·dpr × H·dpr`) with the bucket limit `limit` (`videoW·dpr × videoH·dpr` with this stage's
    /// `dpr`, so it comes with each call): unpins the slot the stage held, picks a free slot of the
    /// bucket's pool (a new one up to `gpu_ring`), and waits for a `SlotReleased` when none is
    /// free. `OX_USAGE` while any stage is `Rendering`; code 3 after `gpu_wait_ms`; after
    /// `Shutdown` an `Internal` error the caller replaces with the sticky one.
    pub fn begin_stage(
        &mut self,
        stage_id: u32,
        frame_index: u32,
        width: u32,
        height: u32,
        limit: (u32, u32),
    ) -> Result<SlotFrame, PipelineError> {
        if let Some(other) = self.rendering {
            return Err(PipelineError::usage(format!(
                "begin_stage of stage {stage_id} while stage {other} is drawing: stages draw one \
                 after another, each between its begin_stage and end_stage"
            )));
        }
        let bucket = Bucket::for_size(width, height, limit.0, limit.1);
        if let Some(held) = self.stages.get_mut(&stage_id).and_then(|s| s.held.take()) {
            self.slot_mut(held).held = false;
        }
        let pool = match self.stages.get(&stage_id).map(|s| s.pool) {
            Some(p) if self.pools[&p].bucket == bucket => p,
            current => {
                if let Some(p) = current {
                    self.pools.get_mut(&p).expect("stage pool").retired = true;
                }
                let p = self.next_pool;
                self.next_pool += 1;
                self.pools.insert(
                    p,
                    Pool {
                        stage_id,
                        bucket,
                        retired: false,
                        slots: Vec::new(),
                    },
                );
                self.stages.entry(stage_id).or_default().pool = p;
                p
            }
        };
        self.collect();
        self.poll_released()?;
        // One limit for the whole wait (`gpu_wait_ms`), not re-armed per message.
        let deadline = Instant::now() + self.wait;
        let index = loop {
            let slots = &self.pools[&pool].slots;
            if let Some(i) = slots.iter().position(Slot::free) {
                break i;
            }
            if slots.len() < self.ring {
                let id = self.next_slot;
                self.next_slot = id
                    .checked_add(1)
                    .ok_or_else(|| PipelineError::internal("slot ids exhausted"))?;
                let frame = Arc::new(self.allocator.create(id, bucket)?);
                let slots = &mut self.pools.get_mut(&pool).expect("stage pool").slots;
                slots.push(Slot {
                    id,
                    frame,
                    last_seq: 0,
                    in_flight: 0,
                    held: false,
                });
                break slots.len() - 1;
            }
            let msg = self.wait_released(stage_id, frame_index, deadline)?;
            self.on_slot_released(msg)?;
        };
        let seq = self.seqs.entry(stage_id).or_default();
        *seq += 1;
        let seq = *seq;
        let slot = &mut self.pools.get_mut(&pool).expect("stage pool").slots[index];
        slot.last_seq = seq;
        slot.in_flight += 1;
        let frame = SlotFrame {
            slot: Arc::clone(&slot.frame),
            stage_id,
            slot_id: slot.id,
            seq,
        };
        self.stages.get_mut(&stage_id).expect("stage").rendering = Some(frame.slot_id);
        self.rendering = Some(stage_id);
        Ok(frame)
    }

    /// Ends `stage_id`'s frame: after a draw the slot becomes pinned and in flight
    /// (`Rendering → InFlight`); without a draw (reuse, `drawFps`/`<AtFrame>`) the pinned
    /// slot's frame goes out again with the same `seq` (`in_flight += 1`). `OX_USAGE` when the
    /// stage neither draws nor holds a frame (never drawn, destroyed, or after a seek).
    pub fn end_stage(&mut self, stage_id: u32) -> Result<SlotFrame, PipelineError> {
        let stage = self.stages.get_mut(&stage_id);
        let id = match stage {
            Some(Stage {
                rendering: Some(id),
                ..
            }) => {
                let id = *id;
                let stage = self.stages.get_mut(&stage_id).expect("stage");
                stage.rendering = None;
                stage.held = Some(id);
                self.rendering = None;
                self.slot_mut(id).held = true;
                id
            }
            Some(Stage { held: Some(id), .. }) => {
                let id = *id;
                self.slot_mut(id).in_flight += 1;
                id
            }
            _ => {
                return Err(PipelineError::usage(format!(
                    "end_stage of stage {stage_id} without a drawn frame to reuse"
                )));
            }
        };
        let slot = self.slot_mut(id);
        Ok(SlotFrame {
            slot: Arc::clone(&slot.frame),
            stage_id,
            slot_id: id,
            seq: slot.last_seq,
        })
    }

    /// `SlotReleased` from the compositor: one frame of the slot is back. A message the pool never
    /// handed out is an engine invariant (code 6).
    pub fn on_slot_released(&mut self, msg: SlotReleased) -> Result<(), PipelineError> {
        // A slot between begin_stage and end_stage never reached the compositor.
        let rendering = self
            .stages
            .values()
            .any(|s| s.rendering == Some(msg.slot_id));
        let found = self.pools.values_mut().find_map(|p| {
            let stage_id = p.stage_id;
            p.slots
                .iter_mut()
                .find(|s| s.id == msg.slot_id)
                .map(|s| (stage_id, s))
        });
        match found {
            Some((stage_id, slot))
                if !rendering
                    && stage_id == msg.stage_id
                    && slot.in_flight > 0
                    && slot.last_seq == msg.seq =>
            {
                slot.in_flight -= 1;
                self.collect();
                Ok(())
            }
            _ => Err(PipelineError::internal(format!(
                "SlotReleased {msg:?} for no frame in flight"
            ))),
        }
    }

    /// Applies every `SlotReleased` already queued (at `begin_stage`, `destroy_stage`,
    /// `finish`/`abort`), without waiting.
    pub fn poll_released(&mut self) -> Result<(), PipelineError> {
        loop {
            match self.released.try_recv() {
                Ok(msg) => self.on_slot_released(msg)?,
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => return Ok(()),
            }
        }
    }

    /// The stage left the tree: its pinned slot is unpinned, a begun frame that never reached the
    /// compositor is taken back (`in_flight -= 1`), and all its pools are retired; their slots go
    /// back to the allocator once no frame uses them. A stage the pool does not know: nothing to
    /// do.
    pub fn destroy_stage(&mut self, stage_id: u32) -> Result<(), PipelineError> {
        if let Some(stage) = self.stages.remove(&stage_id) {
            if let Some(id) = stage.rendering {
                let slot = self.slot_mut(id);
                slot.in_flight = slot.in_flight.checked_sub(1).ok_or_else(|| {
                    PipelineError::internal(format!("slot {id}: Rendering with no frame"))
                })?;
                self.rendering = None;
            }
            if let Some(id) = stage.held {
                self.slot_mut(id).held = false;
            }
            for pool in self.pools.values_mut() {
                if pool.stage_id == stage_id {
                    pool.retired = true;
                }
            }
            self.collect();
        }
        self.poll_released()
    }

    /// The end of a session (after `compositor` was joined, so no frame is read any more):
    /// applies the queued `SlotReleased`, then gives every slot of every pool back to the
    /// allocator, in flight or not.
    pub fn shutdown(mut self) -> A {
        // A bad message changes nothing here: every slot goes back anyway.
        let _ = self.poll_released();
        for (_, pool) in std::mem::take(&mut self.pools) {
            for slot in pool.slots {
                self.allocator.destroy(slot.frame);
            }
        }
        self.stages.clear();
        self.rendering = None;
        self.allocator
    }

    /// Before a frame that does not follow the previous one: no stage keeps a frame for reuse, so
    /// each draws again. `OX_USAGE` while a stage is `Rendering`.
    pub fn seek(&mut self) -> Result<(), PipelineError> {
        if let Some(stage) = self.rendering {
            return Err(PipelineError::usage(format!(
                "seek while stage {stage} is drawing"
            )));
        }
        let held: Vec<u32> = self
            .stages
            .values_mut()
            .filter_map(|s| s.held.take())
            .collect();
        for id in held {
            self.slot_mut(id).held = false;
        }
        self.collect();
        Ok(())
    }

    /// The state of a slot; `None` when it is not (or no longer) in a pool.
    pub fn state(&self, slot_id: u32) -> Option<SlotState> {
        let slot = self.slots().find(|s| s.id == slot_id)?;
        let rendering = self.stages.values().any(|s| s.rendering == Some(slot_id));
        Some(match (rendering, slot.in_flight, slot.held) {
            (true, ..) => SlotState::Rendering,
            (false, 0, false) => SlotState::Free,
            (false, 0, true) => SlotState::Held,
            (false, _, held) => SlotState::InFlight { held },
        })
    }

    fn slots(&self) -> impl Iterator<Item = &Slot> {
        self.pools.values().flat_map(|p| &p.slots)
    }

    /// A slot the pool's own records name (a stage's `held`/`rendering`): always present.
    fn slot_mut(&mut self, id: u32) -> &mut Slot {
        self.pools
            .values_mut()
            .flat_map(|p| &mut p.slots)
            .find(|s| s.id == id)
            .expect("a slot named by a stage is in a pool")
    }

    /// Waits for one `SlotReleased` (a `select!` with `Shutdown`) until `deadline`, the end of the
    /// `gpu_wait_ms` limit of this `begin_stage`.
    fn wait_released(
        &self,
        stage_id: u32,
        frame: u32,
        deadline: Instant,
    ) -> Result<SlotReleased, PipelineError> {
        let stopped = || {
            PipelineError::internal("the pipeline stopped while the stage waited for a free slot")
        };
        select! {
            recv(self.released) -> msg => msg.map_err(|_| stopped()),
            recv(self.shutdown) -> _ => Err(stopped()),
            default(deadline.saturating_duration_since(Instant::now())) => Err(PipelineError::Gpu {
                ctx: ErrorContext { frame: Some(frame), stage_id: Some(stage_id), layer: None },
                msg: format!("no free stage slot after gpu_wait_ms ({} ms)", self.wait.as_millis()),
            }),
        }
    }

    /// Gives the slots of retired pools with every slot free back to the allocator.
    fn collect(&mut self) {
        let done: Vec<u64> = self
            .pools
            .iter()
            .filter(|(_, p)| p.retired && p.slots.iter().all(Slot::free))
            .map(|(&k, _)| k)
            .collect();
        for k in done {
            let pool = self.pools.remove(&k).expect("retired pool");
            for slot in pool.slots {
                self.allocator.destroy(slot.frame);
            }
        }
    }

    /// The pool's own consistency: what must hold between calls. The tests check it after every
    /// step; `OXTROPE_DEBUG=1` after every call, a broken one being code 6.
    pub fn check_invariants(&self) -> Result<(), PipelineError> {
        let fail = |msg: String| Err(PipelineError::internal(format!("slot state: {msg}")));
        for (k, p) in &self.pools {
            if p.slots.len() > self.ring {
                return fail(format!("pool {k}: more than gpu_ring slots"));
            }
            if p.retired && p.slots.iter().all(Slot::free) {
                return fail(format!("pool {k}: retired and free but not given back"));
            }
            let current = self.stages.get(&p.stage_id).is_some_and(|s| s.pool == *k);
            if current == p.retired {
                return fail(format!("pool {k}: current iff not retired"));
            }
        }
        let mut rendering: Vec<u32> = self
            .stages
            .iter()
            .filter(|(_, s)| s.rendering.is_some())
            .map(|(&id, _)| id)
            .collect();
        rendering.sort_unstable();
        if rendering != self.rendering.into_iter().collect::<Vec<_>>() {
            return fail(format!(
                "stages {rendering:?} drawing, the pool records {:?}",
                self.rendering
            ));
        }
        for slot in self.slots() {
            let holders = self
                .stages
                .values()
                .filter(|s| s.held == Some(slot.id))
                .count();
            if usize::from(slot.held) != holders {
                return fail(format!("slot {}: held flag", slot.id));
            }
            if self.stages.values().any(|s| s.rendering == Some(slot.id))
                && (slot.in_flight, slot.held) != (1, false)
            {
                return fail(format!(
                    "slot {}: Rendering with {} in flight",
                    slot.id, slot.in_flight
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
