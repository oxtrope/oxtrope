//! The stage output on ANGLE Metal, without the compositor: the slot's `stageFbo` is the default
//! framebuffer between `begin_stage` and `end_stage` at the active size, `produced = seq` arrives on the
//! stage's `MTLSharedEvent` through `EGL_SYNC_METAL_SHARED_EVENT_ANGLE` (no `EGL_SYNC_CONDITION`), GL
//! row 0 is slot row 0 (the bottom of the image), and every slot's GL objects go back with
//! `destroy_stage` and `shutdown`.
#![cfg(target_os = "macos")]

use std::ffi::c_void;
use std::path::Path;
use std::ptr::NonNull;
use std::sync::Arc;
use std::time::Duration;

use crossbeam_channel::{Sender, unbounded};
use objc2_io_surface::IOSurfaceLockOptions;
use objc2_metal::MTLDevice;
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::macos::slot::slot_surface;
use oxtrope_core::{GpuFrameHandle, PipelineConfig, SlotReleased, StageBeginConfig, StickyError};
use oxtrope_gpu::macos::angle::{self, Angle};
use oxtrope_gpu::macos::stage::{GlSlots, GlTarget};
use oxtrope_gpu::macos::webgl::{Kind, WebGl};
use oxtrope_gpu::stage::Stages;

const SCISSOR_TEST: u32 = 0x0C11;
const COLOR_BUFFER_BIT: u32 = 0x4000;
const VIEWPORT: u32 = 0x0BA2;
const SCISSOR_BOX: u32 = 0x0C10;
const DRAW_FRAMEBUFFER_BINDING: u32 = 0x8CA6;

struct Rig {
    gl: WebGl,
    stages: Stages<WebGl, GlTarget>,
    released: Sender<SlotReleased>,
    sticky: Arc<StickyError>,
}

/// A context and its stage backend at `gpu_ring` 2 under a `video` output, with slot state
/// assertions on (`OXTROPE_DEBUG=1`).
fn rig(video: (u32, u32)) -> Rig {
    let device = objc2_metal::MTLCreateSystemDefaultDevice().expect("a Metal device");
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vendor/angle/aarch64-apple-darwin");
    let a: &'static Angle = angle::angle(&dir, device.registryID()).expect("ANGLE loads");
    let gl = WebGl::create(a, device.registryID(), None, false).expect("context");
    let device = GpuDevice::new(device);
    let sticky = Arc::new(StickyError::new());
    let (released, released_rx) = unbounded();
    let config = PipelineConfig {
        gpu_ring: 2,
        ..PipelineConfig::STILL
    };
    let target = GlTarget::new(
        a,
        device.clone(),
        Arc::clone(&sticky),
        Duration::from_secs(10),
        None,
    )
    .expect("target");
    let stages = Stages::new(
        target,
        GlSlots::new(a, device),
        &config,
        video,
        released_rx,
        Arc::clone(&sticky),
        true,
    )
    .expect("stages");
    Rig {
        gl,
        stages,
        released,
        sticky,
    }
}

/// The first `rows` rows of the slot's `IOSurface`, `cols` pixels each, from the CPU.
fn read_slot(h: &GpuFrameHandle, cols: usize, rows: usize) -> Vec<Vec<[u8; 4]>> {
    let surface = slot_surface(&h.slot).expect("an IOSurface slot");
    // SAFETY: a null seed is allowed.
    let locked = unsafe { surface.lock(IOSurfaceLockOptions::ReadOnly, std::ptr::null_mut()) };
    assert_eq!(locked, 0);
    let stride = surface.bytes_per_row();
    let base: NonNull<c_void> = surface.base_address();
    let out = (0..rows)
        .map(|r| {
            (0..cols)
                .map(|c| {
                    // SAFETY: locked; row `r` and column `c` are inside the bucket.
                    unsafe {
                        std::ptr::read(
                            base.as_ptr()
                                .cast::<u8>()
                                .add(r * stride + c * 4)
                                .cast::<[u8; 4]>(),
                        )
                    }
                })
                .collect()
        })
        .collect();
    // SAFETY: as locked above.
    let unlocked = unsafe { surface.unlock(IOSurfaceLockOptions::ReadOnly, std::ptr::null_mut()) };
    assert_eq!(unlocked, 0);
    out
}

/// Clears GL rows `0..h/2` green and `h/2..h` red with the scissor, through the binding.
fn draw_halves(gl: &mut WebGl, w: i32, h: i32) {
    gl.enable(SCISSOR_TEST);
    gl.scissor(0, 0, w, h / 2);
    gl.clear_color(0.0, 1.0, 0.0, 1.0);
    gl.clear(COLOR_BUFFER_BIT);
    gl.scissor(0, h / 2, w, h - h / 2);
    gl.clear_color(1.0, 0.0, 0.0, 1.0);
    gl.clear(COLOR_BUFFER_BIT);
    gl.disable(SCISSOR_TEST);
}

const GREEN: [u8; 4] = [0, 255, 0, 255];
const RED: [u8; 4] = [255, 0, 0, 255];

/// The y direction through GL: a 10×6 stage in a 64×64 bucket (video 64×64) draws into GL rows 0..6
/// of its slot, GL row 0 at slot row 0; the default framebuffer, viewport and scissor box are the
/// active sub-rect while it draws, and the binding's own again after `end_stage`.
#[test]
fn a_stage_draws_into_its_slot_in_gl_row_order() {
    let mut r = rig((64, 64));
    let cfg = StageBeginConfig {
        stage_id: 1,
        frame_index: 0,
        width: 10,
        height: 6,
        dpr: 1,
    };
    r.stages.begin_stage(&mut r.gl, &cfg).expect("begin_stage");
    assert_eq!(r.gl.drawing_buffer_size(), (10, 6));
    assert_eq!(r.gl.get_integers(VIEWPORT, 4), [0, 0, 10, 6]);
    assert_eq!(r.gl.get_integers(SCISSOR_BOX, 4), [0, 0, 10, 6]);
    // The scene's null is the stage's framebuffer.
    assert_eq!(
        r.gl.get_bound(Kind::Framebuffer, DRAW_FRAMEBUFFER_BINDING),
        Some(0)
    );
    assert!(r.gl.stage_fbo().is_some());
    draw_halves(&mut r.gl, 10, 6);
    let h = r.stages.end_stage(&mut r.gl, 1, None).expect("end_stage");
    assert_eq!((h.seq, h.width, h.height), (1, 10, 6));
    assert_eq!((h.slot.width(), h.slot.height()), (64, 64));
    assert_eq!(r.gl.drawing_buffer_size(), (300, 150));
    assert_eq!(r.gl.stage_fbo(), None);
    assert_eq!(r.gl.get_error(), 0, "no GL error reaches the scene");
    // `produced` = seq, signaled by the GPU after the frame's work (no CPU signal here).
    assert!(
        h.ready.wait(1, Duration::from_secs(5)),
        "produced reached seq 1"
    );
    let rows = read_slot(&h, 10, 6);
    for (row, pixels) in rows.iter().enumerate() {
        let want = if row < 3 { GREEN } else { RED };
        assert!(
            pixels.iter().all(|&p| p == want),
            "slot row {row}: {pixels:?}"
        );
    }
    drop(h);
    assert!(r.sticky.get().is_none());
}

/// A second stage frame, reuse without drawing, the registry of `submit_packet`, a frame back from
/// the compositor; then `destroy_stage` and `shutdown` give every slot's `EGLImage`, GL texture and
/// `stageFbo` back.
#[test]
fn slots_and_their_gl_objects_go_back() {
    let mut r = rig((64, 32));
    let begin = |r: &mut Rig, stage_id, frame_index| {
        let cfg = StageBeginConfig {
            stage_id,
            frame_index,
            width: 32,
            height: 16,
            dpr: 2,
        };
        r.stages.begin_stage(&mut r.gl, &cfg).expect("begin_stage");
    };
    begin(&mut r, 1, 0);
    // dpr 2: the active size is 64×32, the bucket limit 128×64.
    assert_eq!(r.gl.drawing_buffer_size(), (64, 32));
    let a = r.stages.end_stage(&mut r.gl, 1, None).unwrap();
    r.stages.check_ref(1, a.seq).unwrap();
    assert_eq!(
        r.stages.check_ref(1, a.seq + 1).unwrap_err().code(),
        "OX_USAGE"
    );
    let sent = r.stages.take_frames(&[1]);
    assert_eq!(sent.len(), 1);
    // Reuse without drawing: the same slot and seq, in flight twice.
    let again = r.stages.end_stage(&mut r.gl, 1, None).unwrap();
    assert_eq!((again.slot_id, again.seq), (a.slot_id, a.seq));
    // Omitted from the packet: released on the JS/GL thread.
    assert!(r.stages.take_frames(&[]).is_empty());
    // The compositor's release of the frame it got.
    for h in sent {
        r.released
            .send(SlotReleased {
                stage_id: h.stage_id,
                slot_id: h.slot_id,
                seq: h.seq,
            })
            .unwrap();
    }
    drop((a, again));
    begin(&mut r, 2, 0);
    r.stages.end_stage(&mut r.gl, 2, None).unwrap();
    r.stages.take_frames(&[]);
    r.stages.poll_released(&mut r.gl);
    assert_eq!(r.stages.allocator().live(), 2);
    r.stages.destroy_stage(&mut r.gl, 1);
    assert_eq!(r.stages.allocator().live(), 1);
    let Rig {
        mut gl,
        stages,
        sticky,
        ..
    } = r;
    let slots = stages.shutdown(&mut gl);
    assert_eq!(slots.live(), 0);
    assert_eq!(gl.get_error(), 0);
    assert!(sticky.get().is_none(), "{:?}", sticky.get());
}
