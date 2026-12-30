//! Depth and stencil per stage bucket, not per slot: the slots of one bucket share one multisampled
//! D24S8 renderbuffer, since depth and stencil are invalidated at the end of every stage frame.
//! Measured twice: the GL renderbuffers `GlSlots` holds, and the Metal memory ANGLE allocates for a
//! new slot (`MTLDevice.currentAllocatedSize`), which shows that the shared renderbuffer is one Metal
//! allocation and not one per slot.
//!
//! One test in its own binary: `currentAllocatedSize` is the whole process's, so no other test may
//! allocate on the device while it runs.
#![cfg(target_os = "macos")]

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_metal::MTLDevice;
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::{GpuFrameHandle, PipelineConfig, SlotReleased, StageBeginConfig, StickyError};
use oxtrope_gpu::macos::angle::{self, Angle};
use oxtrope_gpu::macos::stage::{GlSlots, GlTarget};
use oxtrope_gpu::macos::webgl::WebGl;
use oxtrope_gpu::stage::Stages;

const COLOR_BUFFER_BIT: u32 = 0x4000;
const DEPTH_BUFFER_BIT: u32 = 0x0100;
const STENCIL_BUFFER_BIT: u32 = 0x0400;

/// The output size of the test: a bucket of 2048 × 1024, whose depth/stencil storage is at least 4
/// bytes a pixel (8 MiB; ANGLE backs D24S8 with `Depth32Float_Stencil8` on Apple GPUs).
const W: u32 = 2048;
const H: u32 = 1024;

fn allocated(device: &ProtocolObject<dyn MTLDevice>) -> i64 {
    device.currentAllocatedSize() as i64
}

#[test]
#[allow(clippy::print_stderr)] // prints the bytes per slot
fn the_slots_of_a_bucket_share_one_depth_stencil_allocation() {
    let device: Retained<ProtocolObject<dyn MTLDevice>> =
        objc2_metal::MTLCreateSystemDefaultDevice().expect("a Metal device");
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vendor/angle/aarch64-apple-darwin");
    let a: &'static Angle = angle::angle(&dir, device.registryID()).expect("ANGLE loads");
    let mut gl = WebGl::create(a, device.registryID(), None, false).expect("context");
    let gpu = GpuDevice::new(device.clone());
    let sticky = Arc::new(StickyError::new());
    let (released, released_rx) = crossbeam_channel::unbounded();
    let config = PipelineConfig {
        gpu_ring: 3,
        ..PipelineConfig::STILL
    };
    let target = GlTarget::new(
        a,
        gpu.clone(),
        Arc::clone(&sticky),
        Duration::from_secs(10),
        None,
    )
    .expect("target");
    let mut stages = Stages::new(
        target,
        GlSlots::new(a, gpu),
        &config,
        (W, H),
        released_rx,
        Arc::clone(&sticky),
        true,
    )
    .expect("stages");
    // Frames stay in flight until the end, so every `begin_stage` of a stage takes a new slot.
    let mut sent: Vec<GpuFrameHandle> = Vec::new();
    // One drawn frame of `stage` at `w × h`, waited for on the GPU; the Metal bytes it added.
    let mut frame = |gl: &mut WebGl, stages: &mut Stages<WebGl, GlTarget>, stage, index, w, h| {
        let before = allocated(&device);
        let cfg = StageBeginConfig {
            stage_id: stage,
            frame_index: index,
            width: w,
            height: h,
            dpr: 1,
        };
        stages.begin_stage(gl, &cfg).expect("begin_stage");
        gl.clear_color(0.0, 0.0, 1.0, 1.0);
        gl.clear(COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT | STENCIL_BUFFER_BIT);
        let h = stages.end_stage(gl, stage, None).expect("end_stage");
        assert!(h.ready.wait(h.seq, Duration::from_secs(5)), "produced");
        sent.extend(stages.take_frames(&[stage]));
        allocated(&device) - before
    };
    let depth_floor = i64::from(W * H) * 4;

    // ANGLE's first-use allocations, on a small stage.
    frame(&mut gl, &mut stages, 9, 0, 64, 64);
    let first = frame(&mut gl, &mut stages, 1, 0, W, H);
    let second = frame(&mut gl, &mut stages, 1, 1, W, H);
    let third = frame(&mut gl, &mut stages, 1, 2, W, H);
    // Another stage of the same bucket.
    let other = frame(&mut gl, &mut stages, 2, 0, W, H);
    // A new bucket: its own renderbuffer.
    let half = frame(&mut gl, &mut stages, 3, 0, W / 2, H);
    eprintln!(
        "Metal bytes per new slot at {W}x{H}: first {first}, second {second}, third {third}, \
         another stage {other}; a {}x{H} bucket {half}; depth floor {depth_floor}",
        W / 2
    );
    assert!(
        first >= depth_floor,
        "the first slot of the bucket allocates the depth/stencil storage: {first} bytes"
    );
    for (name, bytes) in [
        ("second", second),
        ("third", third),
        ("another stage", other),
    ] {
        assert!(
            bytes + depth_floor <= first,
            "the {name} slot of the bucket allocates no depth/stencil: {bytes} bytes against \
             {first} for the first"
        );
    }
    assert!(
        half >= depth_floor / 2,
        "a new bucket allocates its own depth/stencil: {half} bytes"
    );
    // The GL side: one renderbuffer per live bucket (the 64 × 64 one, W × H and W/2 × H).
    assert_eq!(stages.allocator().depth_buffers(), 3);
    assert_eq!(stages.allocator().live(), 6);

    // Back from the compositor; a bucket's renderbuffer goes with its last slot.
    for h in sent.drain(..) {
        released
            .send(SlotReleased {
                stage_id: h.stage_id,
                slot_id: h.slot_id,
                seq: h.seq,
            })
            .unwrap();
    }
    stages.poll_released(&mut gl);
    stages.destroy_stage(&mut gl, 3);
    assert_eq!(stages.allocator().depth_buffers(), 2);
    stages.destroy_stage(&mut gl, 1);
    assert_eq!(
        stages.allocator().depth_buffers(),
        2,
        "stage 2 still uses the bucket"
    );
    stages.destroy_stage(&mut gl, 2);
    assert_eq!(stages.allocator().depth_buffers(), 1);
    let slots = stages.shutdown(&mut gl);
    assert_eq!((slots.live(), slots.depth_buffers()), (0, 0));
    assert_eq!(gl.get_error(), 0);
    assert!(sticky.get().is_none(), "{:?}", sticky.get());
}
