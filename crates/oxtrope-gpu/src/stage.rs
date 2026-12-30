//! The stage backend of a session (`GpuRenderBackend`), neutral: the slot pool, the `produced` fence of
//! each stage, the active frame and the registry of this frame's stage frames that `submit_packet`
//! reads. The platform half is a [`StageTarget`]: GL on ANGLE Metal (`macos::stage`), the CPU in the
//! `test-mocks` protocol test under TSan.
//!
//! Every method runs on the JS/GL thread; `G` is what the target draws with (`WebGl` on macOS, `()`
//! in the mock).

use std::collections::HashMap;
use std::marker::PhantomData;
use std::sync::Arc;

use crossbeam_channel::Receiver;
use oxtrope_core::{
    ErrorContext, GpuFence, GpuFrameHandle, GradeParams, PipelineConfig, PipelineError,
    PixelFormat, Shutdown, SlotReleased, StageBeginConfig, StickyError,
};

use crate::slots::{SlotAllocator, SlotFrame, SlotPool};

/// The largest stage output side: the Metal 2D texture limit on Apple silicon (2D layers have the
/// same limit).
pub const MAX_STAGE_SIDE: u32 = 16384;

/// The GPU side of the stages as the frame loop drives it (`begin_stage`/`end_stage` through napi),
/// and the `SlotReleased` of the compositor.
pub trait GpuRenderBackend {
    fn begin_stage(&mut self, cfg: &StageBeginConfig) -> Result<(), PipelineError>;
    fn end_stage(
        &mut self,
        stage_id: u32,
        grade: Option<&GradeParams>,
    ) -> Result<GpuFrameHandle, PipelineError>;
    fn on_slot_released(&mut self, stage_id: u32, slot_id: u32, seq: u64);
    fn destroy_stage(&mut self, stage_id: u32);
}

/// The platform half of the stage backend: where a frame is drawn and how its `produced` signal
/// is sent.
pub trait StageTarget<G: ?Sized> {
    type Allocator: SlotAllocator;
    /// Before a slot pool call that may make or free platform slots (GL: a scene error still
    /// queued in GL stays the scene's).
    fn prepare(&mut self, gl: &mut G);
    /// A new stage's `produced` timeline at 0 (one per stage).
    fn new_fence(&mut self) -> Result<GpuFence, PipelineError>;
    /// `begin_stage`: the frame's slot becomes what the scene draws into (the virtual default
    /// framebuffer), at the active size `width × height`.
    fn attach(
        &mut self,
        gl: &mut G,
        slots: &Self::Allocator,
        frame: &SlotFrame,
        width: u32,
        height: u32,
    ) -> Result<(), PipelineError>;
    /// `end_stage` after a draw: ends the pass, signals `produced = frame.seq` after the frame's GPU
    /// work and stops drawing into the slot.
    fn produce(
        &mut self,
        gl: &mut G,
        slots: &Self::Allocator,
        frame: &SlotFrame,
        fence: &GpuFence,
        ctx: ErrorContext,
    ) -> Result<(), PipelineError>;
    /// A begun frame given up (`destroy_stage` while drawing): stops drawing into the slot.
    fn detach(&mut self, gl: &mut G);
}

/// The frame between `begin_stage` and `end_stage`.
#[derive(Debug, Clone, Copy)]
struct Drawing {
    stage_id: u32,
    frame_index: u32,
    width: u32,
    height: u32,
}

/// The stage backend's state of a session.
pub struct Stages<G: ?Sized, T: StageTarget<G>> {
    pool: SlotPool<T::Allocator>,
    target: T,
    sticky: Arc<StickyError>,
    /// The video size (`configure`): the bucket limit is `video·dpr`.
    video: (u32, u32),
    fences: HashMap<u32, GpuFence>,
    drawing: Option<Drawing>,
    /// The last drawn frame of each stage: active size and frame (reuse without drawing).
    last: HashMap<u32, (u32, u32, u32)>,
    /// This frame's stage frames by stage, from `end_stage` until `submit_packet`.
    frames: HashMap<u32, GpuFrameHandle>,
    /// `OXTROPE_DEBUG=1`: the slot state is checked after every call (code 6).
    debug: bool,
    _gl: PhantomData<fn(&mut G)>,
}

impl<G: ?Sized, T: StageTarget<G>> Stages<G, T> {
    /// `config`: `gpu_ring` and `gpu_wait_ms`; `video`: the output size of `configure`; `released`:
    /// the compositor's `SlotReleased` channel.
    pub fn new(
        target: T,
        allocator: T::Allocator,
        config: &PipelineConfig,
        video: (u32, u32),
        released: Receiver<SlotReleased>,
        sticky: Arc<StickyError>,
        debug: bool,
    ) -> Result<Self, PipelineError> {
        let shutdown: Shutdown = sticky.shutdown();
        Ok(Self {
            pool: SlotPool::new(allocator, config, released, shutdown)?,
            target,
            sticky,
            video,
            fences: HashMap::new(),
            drawing: None,
            last: HashMap::new(),
            frames: HashMap::new(),
            debug,
            _gl: PhantomData,
        })
    }

    pub fn target(&self) -> &T {
        &self.target
    }

    pub fn allocator(&self) -> &T::Allocator {
        self.pool.allocator()
    }

    /// The stage drawing now, if one does.
    pub fn drawing(&self) -> Option<u32> {
        self.drawing.map(|d| d.stage_id)
    }

    /// A view that is the [`GpuRenderBackend`] of these stages over `gl`.
    pub fn backend<'a>(&'a mut self, gl: &'a mut G) -> StageBackend<'a, G, T> {
        StageBackend { stages: self, gl }
    }

    /// `begin_stage`: picks a slot of the stage's bucket for `width·dpr × height·dpr` (the bucket
    /// limit `video·dpr` with this stage's `dpr`) and makes it the target of the scene's draws.
    /// `OX_USAGE` while a stage draws or for a `dpr` of 0; a stage output past the texture limit is
    /// a scene error (code 1); code 3 after `gpu_wait_ms` without a free slot; after `Shutdown` an
    /// `Internal` error the caller replaces with the sticky one.
    pub fn begin_stage(&mut self, gl: &mut G, cfg: &StageBeginConfig) -> Result<(), PipelineError> {
        let ctx = ErrorContext {
            frame: Some(cfg.frame_index),
            stage_id: Some(cfg.stage_id),
            layer: None,
        };
        if cfg.dpr == 0 {
            return Err(PipelineError::usage(format!(
                "begin_stage of stage {}: dpr 0 (1 or more)",
                cfg.stage_id
            )));
        }
        let scaled = |v: u32| v.checked_mul(cfg.dpr).filter(|&s| s <= MAX_STAGE_SIDE);
        let (Some(width), Some(height)) = (scaled(cfg.width), scaled(cfg.height)) else {
            return Err(PipelineError::Scene {
                ctx,
                msg: format!(
                    "the stage output {}x{} at dpr {} has a side above the texture limit of \
                     {MAX_STAGE_SIDE} px",
                    cfg.width, cfg.height, cfg.dpr
                ),
            });
        };
        let limit = (
            self.video.0.saturating_mul(cfg.dpr).min(MAX_STAGE_SIDE),
            self.video.1.saturating_mul(cfg.dpr).min(MAX_STAGE_SIDE),
        );
        self.target.prepare(gl);
        let frame = self
            .pool
            .begin_stage(cfg.stage_id, cfg.frame_index, width, height, limit)?;
        let fence = match self.fences.get(&cfg.stage_id) {
            Some(f) => Ok(f.clone()),
            None => self.target.new_fence().inspect(|f| {
                self.sticky.register_fence(cfg.stage_id, f.clone());
                self.fences.insert(cfg.stage_id, f.clone());
            }),
        };
        let attached = fence.and_then(|_| {
            self.target
                .attach(gl, self.pool.allocator(), &frame, width, height)
        });
        if let Err(e) = attached {
            // The slot never reached the compositor: back to the pool.
            drop(frame);
            self.target.prepare(gl);
            let _ = self.pool.destroy_stage(cfg.stage_id);
            return Err(e);
        }
        self.drawing = Some(Drawing {
            stage_id: cfg.stage_id,
            frame_index: cfg.frame_index,
            width,
            height,
        });
        self.check()
    }

    /// `end_stage`: after a draw the frame's `produced` signal is sent and the slot goes in flight;
    /// without a draw (reuse, `drawFps`/`<AtFrame>`) the stage's last frame goes out again. The frame
    /// waits in this frame's registry for `submit_packet`. A grade outside its ranges is a scene error
    /// (code 1; it comes from the scene's `grade`), with nothing changed.
    pub fn end_stage(
        &mut self,
        gl: &mut G,
        stage_id: u32,
        grade: Option<&GradeParams>,
    ) -> Result<GpuFrameHandle, PipelineError> {
        let drawing = self.drawing.filter(|d| d.stage_id == stage_id);
        if let Some(msg) = grade.and_then(GradeParams::out_of_range) {
            return Err(PipelineError::Scene {
                ctx: ErrorContext {
                    frame: drawing.map(|d| d.frame_index),
                    stage_id: Some(stage_id),
                    layer: None,
                },
                msg: format!("<Stage> {msg}"),
            });
        }
        let frame = self.pool.end_stage(stage_id)?;
        let fence = self
            .fences
            .get(&stage_id)
            .cloned()
            .ok_or_else(|| PipelineError::internal(format!("stage {stage_id}: no fence")))?;
        let (width, height, frame_index) = match drawing {
            Some(d) => {
                self.drawing = None;
                let ctx = ErrorContext {
                    frame: Some(d.frame_index),
                    stage_id: Some(stage_id),
                    layer: None,
                };
                self.target
                    .produce(gl, self.pool.allocator(), &frame, &fence, ctx)?;
                self.last
                    .insert(stage_id, (d.width, d.height, d.frame_index));
                (d.width, d.height, d.frame_index)
            }
            None => *self.last.get(&stage_id).ok_or_else(|| {
                PipelineError::internal(format!("stage {stage_id}: a held frame never drawn"))
            })?,
        };
        let handle = GpuFrameHandle {
            slot: Arc::clone(&frame.slot),
            stage_id,
            slot_id: frame.slot_id,
            seq: frame.seq,
            frame_index,
            width,
            height,
            pixel_format: PixelFormat::Rgba8Unorm,
            ready: fence,
            grade: grade.copied(),
        };
        drop(frame);
        // A second `end_stage` of the stage before `submit_packet`: the first frame goes nowhere.
        if let Some(old) = self.frames.insert(stage_id, handle.clone()) {
            self.release_locally(old);
        }
        self.check()?;
        Ok(handle)
    }

    /// `SlotReleased` from the compositor; a message for no frame in flight is an invariant (code
    /// 6), recorded as the session's error.
    pub fn on_slot_released(&mut self, gl: &mut G, msg: SlotReleased) {
        self.target.prepare(gl);
        if let Err(e) = self.pool.on_slot_released(msg).and_then(|()| self.check()) {
            self.sticky.record(e);
        }
    }

    /// Applies the queued `SlotReleased`s (at `begin_stage`, `destroy_stage`, `finish`/`abort`); a
    /// bad one is recorded (code 6).
    pub fn poll_released(&mut self, gl: &mut G) {
        self.target.prepare(gl);
        if let Err(e) = self.pool.poll_released() {
            self.sticky.record(e);
        }
    }

    /// `destroy_stage`: the stage's frames and slots go back as no frame uses them; a frame begun
    /// and not ended never reached the compositor. A stage the backend does not know: nothing to
    /// do.
    pub fn destroy_stage(&mut self, gl: &mut G, stage_id: u32) {
        if self.drawing.is_some_and(|d| d.stage_id == stage_id) {
            self.drawing = None;
            self.target.detach(gl);
        }
        if let Some(old) = self.frames.remove(&stage_id) {
            self.release_locally(old);
        }
        self.target.prepare(gl);
        if let Err(e) = self
            .pool
            .destroy_stage(stage_id)
            .and_then(|()| self.check())
        {
            self.sticky.record(e);
        }
        self.fences.remove(&stage_id);
        self.last.remove(&stage_id);
        self.sticky.remove_fence(stage_id);
    }

    /// Checks a `StageFrameRef` of `submit_packet`: this frame's `end_stage` of the stage with the
    /// same `seq`, else `OX_USAGE`.
    pub fn check_ref(&self, stage_id: u32, seq: u64) -> Result<(), PipelineError> {
        match self.frames.get(&stage_id) {
            Some(h) if h.seq == seq => Ok(()),
            Some(h) => Err(PipelineError::usage(format!(
                "StageFrameRef {{ stage_id: {stage_id}, seq: {seq} }} is not this frame's (seq {})",
                h.seq
            ))),
            None => Err(PipelineError::usage(format!(
                "StageFrameRef {{ stage_id: {stage_id}, seq: {seq} }}: stage {stage_id} has no \
                 frame from end_stage in this frame"
            ))),
        }
    }

    /// The end of `submit_packet`: the frames of `used` (stage ids, the packet's order) go to the
    /// `FrameJob`; the others of this frame never reach the compositor, so their slots are released
    /// here. Empty `used` (a refused packet) releases them all.
    pub fn take_frames(&mut self, used: &[u32]) -> Vec<GpuFrameHandle> {
        let out = used
            .iter()
            .filter_map(|id| self.frames.remove(id))
            .collect();
        for (_, old) in std::mem::take(&mut self.frames) {
            self.release_locally(old);
        }
        out
    }

    /// The end of the session (after `compositor` was joined): every slot back to the allocator,
    /// with its platform resources; the fences leave the sticky error.
    pub fn shutdown(mut self, gl: &mut G) -> T::Allocator {
        if self.drawing.take().is_some() {
            self.target.detach(gl);
        }
        self.frames.clear();
        for id in self.fences.keys() {
            self.sticky.remove_fence(*id);
        }
        self.target.prepare(gl);
        self.pool.shutdown()
    }

    /// A frame of this JS/GL thread that never went to the compositor: its `SlotReleased` here.
    fn release_locally(&mut self, h: GpuFrameHandle) {
        let msg = SlotReleased {
            stage_id: h.stage_id,
            slot_id: h.slot_id,
            seq: h.seq,
        };
        drop(h);
        if let Err(e) = self.pool.on_slot_released(msg) {
            self.sticky.record(e);
        }
    }

    fn check(&self) -> Result<(), PipelineError> {
        if self.debug {
            self.pool.check_invariants()?;
        }
        Ok(())
    }
}

/// [`Stages`] over the context it draws with: the session's [`GpuRenderBackend`].
pub struct StageBackend<'a, G: ?Sized, T: StageTarget<G>> {
    stages: &'a mut Stages<G, T>,
    gl: &'a mut G,
}

impl<G: ?Sized, T: StageTarget<G>> GpuRenderBackend for StageBackend<'_, G, T> {
    fn begin_stage(&mut self, cfg: &StageBeginConfig) -> Result<(), PipelineError> {
        self.stages.begin_stage(self.gl, cfg)
    }

    fn end_stage(
        &mut self,
        stage_id: u32,
        grade: Option<&GradeParams>,
    ) -> Result<GpuFrameHandle, PipelineError> {
        self.stages.end_stage(self.gl, stage_id, grade)
    }

    fn on_slot_released(&mut self, stage_id: u32, slot_id: u32, seq: u64) {
        self.stages.on_slot_released(
            self.gl,
            SlotReleased {
                stage_id,
                slot_id,
                seq,
            },
        );
    }

    fn destroy_stage(&mut self, stage_id: u32) {
        self.stages.destroy_stage(self.gl, stage_id);
    }
}
