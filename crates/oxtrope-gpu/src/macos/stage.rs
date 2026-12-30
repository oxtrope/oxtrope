//! The stage output on ANGLE Metal: the slot allocator with the `EGLImage`, its GL texture and
//! the slot's `stageFbo` ([`GlSlots`]), and the GL half of the stage backend ([`GlTarget`]): the
//! `stageFbo` as the virtual default framebuffer between `begin_stage` and `end_stage`, and the
//! `produced` signal through `EGL_SYNC_METAL_SHARED_EVENT_ANGLE` without `EGL_SYNC_CONDITION`,
//! supervised by the `gpu_wait_ms` watchdog.
//!
//! JS/GL thread only: the GL names live with the context.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::macos::slot::{fence_event, new_fence, new_slot, slot_texture};
use oxtrope_core::{ErrorContext, FrameSlot, GpuFence, GpuTimes, PipelineError, StickyError};

use super::angle::{Angle, gpu_error};
use super::egl::*;
use super::watchdog::Watchdog;
use super::webgl::{DEFAULT_SAMPLES, WebGl, consts::*};
use crate::slots::{Bucket, SlotAllocator, SlotFrame};
use crate::stage::StageTarget;

const FRAMEBUFFER_COMPLETE: u32 = 0x8CD5;

/// The GL objects of one slot: made once with the slot.
#[derive(Debug)]
struct SlotGl {
    image: EGLImage,
    texture: u32,
    /// The key of the shared depth/stencil renderbuffer the `stageFbo` attaches.
    bucket: Bucket,
    fbo: u32,
}

/// The multisampled D24S8 renderbuffer of one bucket, attached to the `stageFbo` of each of its
/// slots (depth and stencil are invalidated at the end of every stage frame, so one buffer serves
/// all the slots of the bucket).
#[derive(Debug)]
struct DepthStencil {
    renderbuffer: u32,
    /// Live slots whose `stageFbo` attaches it; deleted with the last.
    users: usize,
}

/// The macOS `SlotAllocator`: an `'RGBA'` `IOSurface` slot with its `RGBA8Unorm` `MTLTexture`
/// (`oxtrope_core::macos::slot`), wrapped in an `EGLImage`, bound to a GL texture through
/// `glEGLImageTargetTexture2DOES` and attached as `COLOR0` of the slot's `stageFbo` with
/// `glFramebufferTexture2DMultisampleEXT(samples = 4)`, beside a D24S8 renderbuffer from
/// `glRenderbufferStorageMultisampleEXT(samples = 4)`, one per bucket size and shared by every
/// slot of that size.
///
/// The renderbuffer is keyed by the bucket's size, so stages of one bucket share it too: stages
/// draw one after another (one `Rendering` stage at a time), each frame's depth and stencil start
/// cleared (WebGL §2.2) and end invalidated, so no frame reads what another left.
pub struct GlSlots {
    angle: &'static Angle,
    device: GpuDevice,
    gl: HashMap<u32, SlotGl>,
    depth: HashMap<Bucket, DepthStencil>,
}

impl GlSlots {
    pub fn new(angle: &'static Angle, device: GpuDevice) -> Self {
        Self {
            angle,
            device,
            gl: HashMap::new(),
            depth: HashMap::new(),
        }
    }

    /// The `stageFbo` of a live slot.
    pub fn fbo(&self, slot_id: u32) -> Option<u32> {
        self.gl.get(&slot_id).map(|s| s.fbo)
    }

    /// Live slots with GL objects (the tests: nothing leaks after `destroy_stage`).
    pub fn live(&self) -> usize {
        self.gl.len()
    }

    /// Live depth/stencil renderbuffers, one per bucket size in use (the tests).
    pub fn depth_buffers(&self) -> usize {
        self.depth.len()
    }

    /// The bucket's depth/stencil renderbuffer, made at its first slot: a D24S8 renderbuffer of the
    /// bucket's size from `glRenderbufferStorageMultisampleEXT(samples = 4)`. The scene's renderbuffer
    /// binding is kept. Code 3 on a GL error.
    fn depth_for(&mut self, bucket: Bucket) -> Result<u32, PipelineError> {
        if let Some(d) = self.depth.get_mut(&bucket) {
            d.users += 1;
            return Ok(d.renderbuffer);
        }
        let fns = &self.angle.gl;
        let (mut name, mut rb) = (0, 0);
        // SAFETY: GL object calls on an internal name, current context; the out pointers are a valid
        // `u32` and `i32`.
        let err = unsafe {
            (fns.glGetIntegerv)(RENDERBUFFER_BINDING, &mut rb);
            (fns.glGenRenderbuffers)(1, &mut name);
            (fns.glBindRenderbuffer)(RENDERBUFFER, name);
            (fns.glRenderbufferStorageMultisampleEXT)(
                RENDERBUFFER,
                DEFAULT_SAMPLES,
                DEPTH24_STENCIL8,
                bucket.width as i32,
                bucket.height as i32,
            );
            (fns.glBindRenderbuffer)(RENDERBUFFER, rb as u32);
            (fns.glGetError)()
        };
        if err != NO_ERROR {
            // SAFETY: the name made above (0 is ignored), current context.
            unsafe { (fns.glDeleteRenderbuffers)(1, &name) };
            return Err(gpu_error(format!(
                "depth/stencil {}x{} with 4 samples: GL error 0x{err:x}",
                bucket.width, bucket.height
            )));
        }
        self.depth.insert(
            bucket,
            DepthStencil {
                renderbuffer: name,
                users: 1,
            },
        );
        Ok(name)
    }

    /// One slot less on the bucket's depth/stencil renderbuffer; deleted with its last slot.
    fn release_depth(&mut self, bucket: Bucket) {
        let Some(d) = self.depth.get_mut(&bucket) else {
            return;
        };
        d.users -= 1;
        if d.users == 0 {
            let name = d.renderbuffer;
            self.depth.remove(&bucket);
            // SAFETY: a name this allocator made, no longer attached to a live `stageFbo`, current
            // context.
            unsafe {
                (self.angle.gl.glDeleteRenderbuffers)(1, &name);
                (self.angle.gl.glGetError)();
            }
        }
    }

    /// The GL objects of a slot of `bucket`'s size over the bucket's depth/stencil renderbuffer
    /// `depth`; the scene's texture and framebuffer bindings are kept. Code 3 if ANGLE refuses the
    /// image or the framebuffer is not complete.
    fn make_gl(
        &self,
        slot: &FrameSlot,
        bucket: Bucket,
        depth: u32,
    ) -> Result<SlotGl, PipelineError> {
        let (width, height) = (bucket.width, bucket.height);
        let (egl, fns, display) = (&self.angle.egl, &self.angle.gl, self.angle.display());
        let texture = slot_texture(slot)
            .ok_or_else(|| PipelineError::internal("a macOS slot without its MTLTexture"))?;
        let attribs = [EGL_NONE as EGLAttrib];
        // SAFETY: an initialized display; the client buffer is the slot's live `id<MTLTexture>`
        // (`EGL_ANGLE_metal_texture_client_buffer`, checked at start), which the image retains; an
        // `EGL_NONE`-terminated list.
        let image = unsafe {
            (egl.eglCreateImage)(
                display,
                EGL_NO_CONTEXT,
                EGL_METAL_TEXTURE_ANGLE,
                std::ptr::from_ref(texture).cast_mut().cast(),
                attribs.as_ptr(),
            )
        };
        if image == EGL_NO_IMAGE {
            return Err(gpu_error(format!(
                "slot {}: eglCreateImage(EGL_METAL_TEXTURE_ANGLE) failed: 0x{:x}",
                slot.slot_id(),
                // SAFETY: no arguments.
                unsafe { (egl.eglGetError)() }
            )));
        }
        let mut s = SlotGl {
            image,
            texture: 0,
            bucket,
            fbo: 0,
        };
        let (mut tex, mut draw, mut read) = (0, 0, 0);
        // SAFETY: GL object calls on internal names, current context; every out pointer is a valid
        // `i32`/`u32`; the image is the one made above.
        let (status, err) = unsafe {
            (fns.glGetIntegerv)(TEXTURE_BINDING_2D, &mut tex);
            (fns.glGetIntegerv)(DRAW_FRAMEBUFFER_BINDING, &mut draw);
            (fns.glGetIntegerv)(READ_FRAMEBUFFER_BINDING, &mut read);
            (fns.glGenTextures)(1, &mut s.texture);
            (fns.glBindTexture)(TEXTURE_2D, s.texture);
            (fns.glEGLImageTargetTexture2DOES)(TEXTURE_2D, image);
            (fns.glGenFramebuffers)(1, &mut s.fbo);
            (fns.glBindFramebuffer)(FRAMEBUFFER, s.fbo);
            (fns.glFramebufferTexture2DMultisampleEXT)(
                FRAMEBUFFER,
                COLOR_ATTACHMENT0,
                TEXTURE_2D,
                s.texture,
                0,
                DEFAULT_SAMPLES,
            );
            (fns.glFramebufferRenderbuffer)(
                FRAMEBUFFER,
                DEPTH_STENCIL_ATTACHMENT,
                RENDERBUFFER,
                depth,
            );
            let status = (fns.glCheckFramebufferStatus)(FRAMEBUFFER);
            (fns.glBindTexture)(TEXTURE_2D, tex as u32);
            (fns.glBindFramebuffer)(DRAW_FRAMEBUFFER, draw as u32);
            (fns.glBindFramebuffer)(READ_FRAMEBUFFER, read as u32);
            (status, (fns.glGetError)())
        };
        if status != FRAMEBUFFER_COMPLETE || err != NO_ERROR {
            self.free_gl(s);
            return Err(gpu_error(format!(
                "slot {}: stageFbo {width}x{height} with 4 samples and D24S8: status 0x{status:x}, \
                 GL error 0x{err:x}",
                slot.slot_id()
            )));
        }
        Ok(s)
    }

    fn free_gl(&self, s: SlotGl) {
        let (egl, fns) = (&self.angle.egl, &self.angle.gl);
        // SAFETY: names this allocator made (0 is ignored by GL), current context; then the image
        // made with them, no longer the storage of any live texture. The depth/stencil renderbuffer
        // is the bucket's (`release_depth`).
        unsafe {
            (fns.glDeleteFramebuffers)(1, &s.fbo);
            (fns.glDeleteTextures)(1, &s.texture);
            (fns.glGetError)();
            (egl.eglDestroyImage)(self.angle.display(), s.image);
        }
    }
}

impl SlotAllocator for GlSlots {
    fn create(&mut self, slot_id: u32, bucket: Bucket) -> Result<FrameSlot, PipelineError> {
        let slot = new_slot(&self.device, slot_id, bucket.width, bucket.height)?;
        let depth = self.depth_for(bucket)?;
        match self.make_gl(&slot, bucket, depth) {
            Ok(gl) => {
                self.gl.insert(slot_id, gl);
                Ok(slot)
            }
            Err(e) => {
                self.release_depth(bucket);
                Err(e)
            }
        }
    }

    fn destroy(&mut self, slot: Arc<FrameSlot>) {
        if let Some(gl) = self.gl.remove(&slot.slot_id()) {
            let bucket = gl.bucket;
            self.free_gl(gl);
            self.release_depth(bucket);
        }
    }
}

impl Drop for GlSlots {
    /// GL objects of slots never given back (a session ended without `Stages::shutdown`).
    fn drop(&mut self) {
        for (_, gl) in std::mem::take(&mut self.gl) {
            self.free_gl(gl);
        }
        for (_, d) in std::mem::take(&mut self.depth) {
            // SAFETY: names this allocator made, their framebuffers deleted above, current context.
            unsafe { (self.angle.gl.glDeleteRenderbuffers)(1, &d.renderbuffer) };
        }
    }
}

/// The GL half of the stage backend (`StageTarget` over the session's [`WebGl`]).
pub struct GlTarget {
    angle: &'static Angle,
    device: GpuDevice,
    watchdog: Watchdog,
}

impl GlTarget {
    /// `gpu_wait`: `gpu_wait_ms` of the watchdog; `times`: the `--profile` GPU times (`gpu_ms`),
    /// `None` without `--profile`.
    pub fn new(
        angle: &'static Angle,
        device: GpuDevice,
        sticky: Arc<StickyError>,
        gpu_wait: Duration,
        times: Option<GpuTimes>,
    ) -> Result<Self, PipelineError> {
        Ok(Self {
            angle,
            device,
            watchdog: Watchdog::new(sticky, gpu_wait, times)?,
        })
    }

    /// `produced = value` on `fence` after the commands so far: `eglCreateSync` of type
    /// `EGL_SYNC_METAL_SHARED_EVENT_ANGLE` with the event and the 64-bit value as LO/HI and no
    /// `EGL_SYNC_CONDITION` (the default `PRIOR_COMMANDS_COMPLETE` enqueues the signal; `SIGNALED_ANGLE`
    /// would wait for someone else's), then `glFlush` and `eglDestroySync` (the handle only).
    fn signal(&self, fence: &GpuFence, value: u64) -> Result<(), PipelineError> {
        let event = fence_event(fence)
            .ok_or_else(|| PipelineError::internal("a stage fence without its MTLSharedEvent"))?;
        let (egl, display) = (&self.angle.egl, self.angle.display());
        let attribs = [
            EGL_SYNC_METAL_SHARED_EVENT_OBJECT_ANGLE,
            std::ptr::from_ref(event) as EGLAttrib,
            EGL_SYNC_METAL_SHARED_EVENT_SIGNAL_VALUE_LO_ANGLE,
            (value & 0xFFFF_FFFF) as EGLAttrib,
            EGL_SYNC_METAL_SHARED_EVENT_SIGNAL_VALUE_HI_ANGLE,
            (value >> 32) as EGLAttrib,
            EGL_NONE as EGLAttrib,
        ];
        // SAFETY: the current display and context; the event is the stage's live
        // `id<MTLSharedEvent>` (ANGLE retains it); an `EGL_NONE`-terminated list.
        let sync = unsafe {
            (egl.eglCreateSync)(display, EGL_SYNC_METAL_SHARED_EVENT_ANGLE, attribs.as_ptr())
        };
        if sync == EGL_NO_SYNC {
            return Err(gpu_error(format!(
                "eglCreateSync(EGL_SYNC_METAL_SHARED_EVENT_ANGLE) failed: 0x{:x}",
                // SAFETY: no arguments.
                unsafe { (egl.eglGetError)() }
            )));
        }
        // SAFETY: current context; then the sync made above (the event and its signal stay).
        unsafe {
            (self.angle.gl.glFlush)();
            (egl.eglDestroySync)(display, sync);
        }
        Ok(())
    }
}

impl StageTarget<WebGl> for GlTarget {
    type Allocator = GlSlots;

    fn prepare(&mut self, gl: &mut WebGl) {
        gl.stash_pending_error();
    }

    fn new_fence(&mut self) -> Result<GpuFence, PipelineError> {
        new_fence(&self.device)
    }

    fn attach(
        &mut self,
        gl: &mut WebGl,
        slots: &GlSlots,
        frame: &SlotFrame,
        width: u32,
        height: u32,
    ) -> Result<(), PipelineError> {
        let fbo = slots.fbo(frame.slot_id).ok_or_else(|| {
            PipelineError::internal(format!("slot {}: no stageFbo", frame.slot_id))
        })?;
        gl.attach_stage(fbo, width as i32, height as i32);
        Ok(())
    }

    fn produce(
        &mut self,
        gl: &mut WebGl,
        slots: &GlSlots,
        frame: &SlotFrame,
        fence: &GpuFence,
        ctx: ErrorContext,
    ) -> Result<(), PipelineError> {
        let fbo = slots.fbo(frame.slot_id).ok_or_else(|| {
            PipelineError::internal(format!("slot {}: no stageFbo", frame.slot_id))
        })?;
        gl.stash_pending_error();
        let fns = &self.angle.gl;
        let mut draw = 0;
        // SAFETY: state query into a valid `i32`, binds of internal or scene names, one attachment
        // enum, current context. Depth and stencil are not stored (only the 4× color resolve reaches
        // the IOSurface).
        unsafe {
            (fns.glGetIntegerv)(DRAW_FRAMEBUFFER_BINDING, &mut draw);
            (fns.glBindFramebuffer)(DRAW_FRAMEBUFFER, fbo);
            (fns.glInvalidateFramebuffer)(DRAW_FRAMEBUFFER, 1, &DEPTH_STENCIL_ATTACHMENT);
            (fns.glBindFramebuffer)(DRAW_FRAMEBUFFER, draw as u32);
            (fns.glGetError)();
        }
        gl.detach_stage();
        self.signal(fence, frame.seq)?;
        self.watchdog.expect(fence, frame.seq, ctx)
    }

    fn detach(&mut self, gl: &mut WebGl) {
        gl.detach_stage();
    }
}
