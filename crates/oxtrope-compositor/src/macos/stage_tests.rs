//! The `Stage3D` layer and the Final Stage Pass in the kernel: a stage slot written from the CPU in
//! GL row order (slot row 0 = the bottom row of the image, as ANGLE writes it), its `ready` fence, the
//! scaling to the box in output px, and the grade steps against Oxtrope's own expected values (its
//! formulas in f64). The GPU result may differ by 1/255 (2/255 where it filters bilinearly).

use std::sync::Arc;
use std::time::{Duration, Instant};

use objc2_io_surface::IOSurfaceLockOptions;
use objc2_metal::MTLCreateSystemDefaultDevice;
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::macos::slot::{new_fence, new_slot, slot_surface};
use oxtrope_core::{
    CompositeLayer, GpuFence, GpuFrameHandle, GradeParams, OutputTarget, PanelTransform,
    PixelFormat,
};

use crate::{CompositeInput, Compositor, stage_src_uv};

type Rgba = [f64; 4];

/// A padding texel: never sampled (the frame stays inside the active sub-rect).
const PAD: [u8; 4] = [255, 0, 255, 255];

fn device() -> GpuDevice {
    GpuDevice::new(MTLCreateSystemDefaultDevice().expect("a Metal device"))
}

/// A `bw × bh` slot whose active `w × h` holds `px(x, r)` at GL row `r` (memory row `r`), and
/// [`PAD`] outside it; premultiplied RGBA8.
fn slot_with(
    dev: &GpuDevice,
    (bw, bh): (u32, u32),
    (w, h): (u32, u32),
    px: impl Fn(u32, u32) -> [u8; 4],
) -> Arc<oxtrope_core::FrameSlot> {
    let slot = new_slot(dev, 1, bw, bh).expect("slot");
    let surface = slot_surface(&slot).expect("IOSurface");
    // SAFETY: a null seed is allowed; unlocked below with the same options.
    let locked = unsafe { surface.lock(IOSurfaceLockOptions(0), std::ptr::null_mut()) };
    assert_eq!(locked, 0);
    let stride = surface.bytes_per_row();
    let base = surface.base_address().as_ptr().cast::<u8>();
    for r in 0..bh {
        for x in 0..bw {
            let p = if x < w && r < h { px(x, r) } else { PAD };
            // SAFETY: the surface is locked for writing; row `r` < its height starts at
            // `r * stride` and holds `bw` 4-byte pixels.
            unsafe {
                std::ptr::copy_nonoverlapping(
                    p.as_ptr(),
                    base.add(r as usize * stride + x as usize * 4),
                    4,
                );
            }
        }
    }
    // SAFETY: paired with the lock above.
    let unlocked = unsafe { surface.unlock(IOSurfaceLockOptions(0), std::ptr::null_mut()) };
    assert_eq!(unlocked, 0);
    Arc::new(slot)
}

fn handle(
    slot: Arc<oxtrope_core::FrameSlot>,
    (w, h): (u32, u32),
    ready: GpuFence,
    seq: u64,
    grade: Option<GradeParams>,
) -> GpuFrameHandle {
    GpuFrameHandle {
        slot_id: slot.slot_id(),
        slot,
        stage_id: 7,
        seq,
        frame_index: 0,
        width: w,
        height: h,
        pixel_format: PixelFormat::Rgba8Unorm,
        ready,
        grade,
    }
}

/// A fence already at `seq`.
fn ready(dev: &GpuDevice, seq: u64) -> GpuFence {
    let f = new_fence(dev).expect("fence");
    f.signal(seq);
    f
}

/// The `Stage3D` layer of stage frame 0 over the whole `w × h` output, as the lowering builds it.
fn stage_layer(stage: &GpuFrameHandle) -> CompositeLayer {
    CompositeLayer {
        kind: CompositeLayer::STAGE_3D,
        shot_idx: 0,
        group: 0,
        tex_idx_0: 0,
        tex_idx_1: 0,
        dst_rect: [0.0, 0.0, 1.0, 1.0],
        src_uv: stage_src_uv(stage),
        color: [1.0; 4],
        box_transform: CompositeLayer::IDENTITY,
        transform: CompositeLayer::IDENTITY,
        mask_tex_idx: CompositeLayer::NO_MASK,
        blend: CompositeLayer::BLEND_NORMAL,
        clip_first: 0,
        clip_count: 0,
        flags: 0,
        box_w: CompositeLayer::W_AFFINE,
    }
}

/// Composites `stage` over a `w × h` output (premultiplied) within `wait`; RGBA8 per pixel.
fn run_within(
    c: &Compositor,
    stage: &GpuFrameHandle,
    (w, h): (u32, u32),
    wait: Duration,
) -> Result<Vec<[u8; 4]>, oxtrope_core::PipelineError> {
    let layers = [stage_layer(stage)];
    let stages = [stage.clone()];
    let input = CompositeInput {
        shots: &[PanelTransform::IDENTITY],
        groups: &[],
        filters: &[],
        layers: &layers,
        clips: &[],
        textures: &[],
        stages: &stages,
        videos: &[],
    };
    let mut bgra = vec![0u8; (w * h * 4) as usize];
    c.composite_into_within(
        &input,
        OutputTarget::Bgra8 {
            premultiplied: true,
        },
        w,
        h,
        &mut bgra,
        wait,
    )?;
    Ok(bgra
        .as_chunks::<4>()
        .0
        .iter()
        .map(|p| [p[2], p[1], p[0], p[3]])
        .collect())
}

fn run(c: &Compositor, stage: &GpuFrameHandle, size: (u32, u32)) -> Vec<[u8; 4]> {
    run_within(c, stage, size, Duration::from_secs(10)).expect("composite")
}

#[track_caller]
fn assert_near(got: [u8; 4], want: Rgba, tol: u8, at: (u32, u32)) {
    let want8 = want.map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
    assert!(
        got.iter().zip(&want8).all(|(g, w)| g.abs_diff(*w) <= tol),
        "pixel {at:?}: got {got:?}, want {want8:?} ({want:?})"
    );
}

fn unit(p: [u8; 4]) -> Rgba {
    p.map(|v| f64::from(v) / 255.0)
}

/// Step 1 of the Final Stage Pass in f64: one bilinear sample of the active `w × h` at slot px
/// `(t.x · w, (1 − t.y) · h)`, clamped to the active texel centres; `px(x, r)` as in [`slot_with`].
fn sample_ref(px: &impl Fn(u32, u32) -> [u8; 4], (w, h): (u32, u32), t: [f64; 2]) -> Rgba {
    let (wf, hf) = (f64::from(w), f64::from(h));
    let sx = (t[0] * wf).clamp(0.5, wf - 0.5) - 0.5;
    let sy = ((1.0 - t[1]) * hf).clamp(0.5, hf - 0.5) - 0.5;
    let (x0, y0) = (sx.floor(), sy.floor());
    let (fx, fy) = (sx - x0, sy - y0);
    let at = |x: f64, y: f64| unit(px((x as u32).min(w - 1), (y as u32).min(h - 1)));
    let lerp =
        |a: Rgba, b: Rgba, f: f64| -> Rgba { std::array::from_fn(|i| a[i] + (b[i] - a[i]) * f) };
    lerp(
        lerp(at(x0, y0), at(x0 + 1.0, y0), fx),
        lerp(at(x0, y0 + 1.0), at(x0 + 1.0, y0 + 1.0), fx),
        fy,
    )
}

/// Steps 2–4 of the Final Stage Pass (vignette, lift, saturate and contrast) in f64 on the
/// premultiplied color `c` at box position `t`.
fn grade_ref(g: &GradeParams, c: Rgba, t: [f64; 2]) -> Rgba {
    // 2. Vignette.
    let r = std::f64::consts::SQRT_2 * ((t[0] - 0.5).powi(2) + (t[1] - 0.5).powi(2)).sqrt();
    let av = g.vignette * ((r - 0.45) / 0.55).clamp(0.0, 1.0);
    let mut c = [
        c[0] * (1.0 - av),
        c[1] * (1.0 - av),
        c[2] * (1.0 - av),
        av + c[3] * (1.0 - av),
    ];
    // 3. Lift: screen, premultiplied.
    let s = [
        g.lift * g.lift_rgb[0],
        g.lift * g.lift_rgb[1],
        g.lift * g.lift_rgb[2],
        g.lift,
    ];
    c = std::array::from_fn(|i| s[i] + c[i] - s[i] * c[i]);
    // 4. saturate → contrast on the unpremultiplied color.
    if c[3] > 0.0 {
        let u: [f64; 3] = std::array::from_fn(|i| (c[i] / c[3]).min(1.0));
        let l = 0.213 * u[0] + 0.715 * u[1] + 0.072 * u[2];
        let u = u.map(|v| (l + g.saturate * (v - l)).clamp(0.0, 1.0));
        let u = u.map(|v| ((v - 0.5) * g.contrast + 0.5).clamp(0.0, 1.0));
        c = [u[0] * c[3], u[1] * c[3], u[2] * c[3], c[3]];
    }
    c
}

/// The box position of output pixel `(x, y)` in a `w × h` box at the origin.
fn t_of(x: u32, y: u32, (w, h): (u32, u32)) -> [f64; 2] {
    [
        (f64::from(x) + 0.5) / f64::from(w),
        (f64::from(y) + 0.5) / f64::from(h),
    ]
}

/// The test pattern. Each pixel of the active sub-rect encodes its column and GL row; drawn 1:1,
/// output row `y` must be slot row `h − 1 − y` (the top of the image is GL's last row), and the
/// padding of the bucket never shows.
#[test]
fn the_y_flip_puts_the_last_gl_row_at_the_top() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let px = |x: u32, r: u32| [(x * 6) as u8, (r * 10) as u8, 255 - (r * 10) as u8, 255];
    // An even size, and an odd one in a larger bucket.
    for ((w, h), bucket) in [((40, 24), (64, 64)), ((23, 13), (192, 128))] {
        let slot = slot_with(&dev, bucket, (w, h), px);
        let stage = handle(slot, (w, h), ready(&dev, 1), 1, None);
        let out = run(&c, &stage, (w, h));
        for y in 0..h {
            for x in 0..w {
                assert_eq!(
                    out[(y * w + x) as usize],
                    px(x, h - 1 - y),
                    "({x}, {y}) of {w}x{h}"
                );
            }
        }
    }
}

/// The stage's scaling at `scale = 1` (`3840×2160 → 1920×1080` in small): each output pixel of an
/// unturned box at whole px is the 2×2 box average of the slot.
#[test]
fn scale_one_is_the_2x2_box_average() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let (w, h) = (16, 8);
    let px = |x: u32, r: u32| {
        [
            (x * 15) as u8,
            ((x * 7 + r * 31) % 256) as u8,
            (r * 30) as u8,
            255,
        ]
    };
    let slot = slot_with(&dev, (64, 64), (w, h), px);
    let stage = handle(slot, (w, h), ready(&dev, 1), 1, None);
    let out = run(&c, &stage, (w / 2, h / 2));
    for y in 0..h / 2 {
        for x in 0..w / 2 {
            // Output row y covers image rows 2y, 2y + 1 = GL rows h − 1 − 2y, h − 2 − 2y.
            let (r0, r1) = (h - 1 - 2 * y, h - 2 - 2 * y);
            let quad = [
                px(2 * x, r0),
                px(2 * x + 1, r0),
                px(2 * x, r1),
                px(2 * x + 1, r1),
            ];
            let avg: Rgba = std::array::from_fn(|i| {
                quad.iter().map(|p| f64::from(p[i])).sum::<f64>() / 4.0 / 255.0
            });
            assert_near(out[(y * (w / 2) + x) as usize], avg, 1, (x, y));
        }
    }
}

/// The stage's scaling has one formula for every scale: `4/3` (the default `1440p`), `0.5` and `2`
/// of the 2× stage, and an odd output size, from an even active size and an odd one (23 × 13 in a
/// 192 × 128 bucket), against the f64 bilinear reference; the sample never reaches the bucket's
/// padding.
#[test]
fn scaling_follows_one_bilinear_formula_inside_the_active_area() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let px = |x: u32, r: u32| {
        [
            ((x * 37 + r * 11) % 256) as u8,
            (x * 10) as u8,
            (r * 21) as u8,
            255,
        ]
    };
    // An even active size in a 64 px bucket, and an odd one in a larger bucket.
    for ((w, h), bucket) in [((24, 12), (64, 64)), ((23, 13), (192, 128))] {
        let slot = slot_with(&dev, bucket, (w, h), px);
        let stage = handle(slot, (w, h), ready(&dev, 1), 1, None);
        for out_size in [(16, 8), (6, 3), (48, 24), (17, 11)] {
            let out = run(&c, &stage, out_size);
            for y in 0..out_size.1 {
                for x in 0..out_size.0 {
                    let want = sample_ref(&px, (w, h), t_of(x, y, out_size));
                    let got = out[(y * out_size.0 + x) as usize];
                    assert_ne!(got, PAD, "padding at ({x}, {y}) of {out_size:?}, {w}x{h}");
                    assert_near(got, want, 2, (x, y));
                }
            }
        }
    }
}

/// One grade on a uniform slot over a 64 × 48 box: every output pixel against [`grade_ref`].
fn check_grade(c: &Compositor, dev: &GpuDevice, color: [u8; 4], g: GradeParams) {
    let size = (64, 48);
    let slot = slot_with(dev, (64, 64), (32, 24), |_, _| color);
    let stage = handle(slot, (32, 24), ready(dev, 1), 1, Some(g));
    let out = run(c, &stage, size);
    for y in 0..size.1 {
        for x in 0..size.0 {
            let want = grade_ref(&g, unit(color), t_of(x, y, size));
            assert_near(out[(y * size.0 + x) as usize], want, 1, (x, y));
        }
    }
}

/// The grade steps, each alone and all in order, on an opaque, a translucent and a transparent
/// premultiplied color.
#[test]
fn grade_steps_match_their_formulas() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let none = GradeParams::default();
    let grades = [
        GradeParams {
            vignette: 0.45,
            ..none
        },
        GradeParams {
            vignette: 1.0,
            ..none
        },
        GradeParams { lift: 0.12, ..none },
        GradeParams {
            lift: 0.3,
            lift_rgb: [1.0, 0.5, 0.0],
            ..none
        },
        GradeParams {
            saturate: 1.2,
            ..none
        },
        GradeParams {
            saturate: 0.0,
            ..none
        },
        GradeParams {
            contrast: 1.1,
            ..none
        },
        GradeParams {
            contrast: 0.5,
            ..none
        },
        // Several steps at once, with a white lift.
        GradeParams {
            saturate: 1.2,
            contrast: 1.1,
            vignette: 0.45,
            lift: 0.12,
            lift_rgb: [1.0; 3],
        },
    ];
    for color in [[200, 120, 40, 255], [60, 90, 20, 128], [0, 0, 0, 0]] {
        for g in grades {
            check_grade(&c, &dev, color, g);
        }
    }
}

/// Hand-computed points of the grade: `saturate(0)` of red is its BT.709 luma 0.213; `contrast(2)` of
/// 63/255 clamps to 0 and of 192/255 to 1; a white lift at 0.5 over black is 0.5; a full vignette makes
/// the corner black and leaves the centre; no grade leaves the slot as it is.
#[test]
fn grade_steps_at_hand_computed_points() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let none = GradeParams::default();
    let one = |color: [u8; 4], g: Option<GradeParams>, size: (u32, u32)| {
        let slot = slot_with(&dev, (64, 64), (8, 8), |_, _| color);
        run(&c, &handle(slot, (8, 8), ready(&dev, 1), 1, g), size)
    };
    let red = one(
        [255, 0, 0, 255],
        Some(GradeParams {
            saturate: 0.0,
            ..none
        }),
        (1, 1),
    );
    assert_near(red[0], [0.213, 0.213, 0.213, 1.0], 1, (0, 0));
    let k = one(
        [63, 192, 63, 255],
        Some(GradeParams {
            contrast: 2.0,
            ..none
        }),
        (1, 1),
    );
    assert_eq!(k[0], [0, 255, 0, 255]);
    let lift = one(
        [0, 0, 0, 255],
        Some(GradeParams { lift: 0.5, ..none }),
        (1, 1),
    );
    assert_near(lift[0], [0.5, 0.5, 0.5, 1.0], 1, (0, 0));
    // In a 101 × 101 box the corner pixel's centre is 50/101 from the middle on each axis:
    // r = √2 · √2 · 50/101 = 100/101, av = (r − 0.45)/0.55 ≈ 0.982; the centre pixel has r = 0.
    let v = one(
        [255, 255, 255, 255],
        Some(GradeParams {
            vignette: 1.0,
            ..none
        }),
        (101, 101),
    );
    let r: f64 = 100.0 / 101.0;
    let av = ((r - 0.45) / 0.55).clamp(0.0, 1.0);
    assert_near(v[0], [1.0 - av, 1.0 - av, 1.0 - av, 1.0], 1, (0, 0));
    assert_eq!(v[50 * 101 + 50], [255, 255, 255, 255]);
    let plain = one([10, 20, 30, 40], None, (8, 8));
    assert!(plain.iter().all(|&p| p == [10, 20, 30, 40]));
}

/// The kernel waits on the GPU for `ready` (`produced` ≥ `seq`): a frame committed before the GL
/// side signals completes only after the signal, with the slot's pixels.
#[test]
fn the_pass_waits_for_ready_on_the_gpu() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let slot = slot_with(&dev, (64, 64), (4, 4), |_, _| [9, 99, 199, 255]);
    let fence = new_fence(&dev).expect("fence");
    fence.signal(4);
    let stage = handle(slot, (4, 4), fence.clone(), 5, None);
    let start = Instant::now();
    let signaler = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(150));
        fence.signal(5);
    });
    let out = run(&c, &stage, (4, 4));
    let waited = start.elapsed();
    signaler.join().unwrap();
    assert!(
        waited >= Duration::from_millis(140),
        "completed after {waited:?}"
    );
    assert!(out.iter().all(|&p| p == [9, 99, 199, 255]));
}

/// A stage frame whose `ready` never comes fails the frame with code 3 after the wait limit
/// (`gpu_wait_ms`); the watchdog's `u64::MAX` then unblocks the GPU.
#[test]
fn a_stage_that_never_becomes_ready_is_code_3() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let slot = slot_with(&dev, (64, 64), (4, 4), |_, _| [1, 2, 3, 255]);
    let fence = new_fence(&dev).expect("fence");
    let stage = handle(slot, (4, 4), fence.clone(), 1, None);
    let err = run_within(&c, &stage, (4, 4), Duration::from_millis(200)).unwrap_err();
    assert_eq!(err.exit_code(), 3, "{err}");
    fence.signal(u64::MAX);
    // The queue is free again.
    let next = handle(
        slot_with(&dev, (64, 64), (4, 4), |_, _| [4, 5, 6, 255]),
        (4, 4),
        ready(&dev, 1),
        1,
        None,
    );
    assert!(run(&c, &next, (4, 4)).iter().all(|&p| p == [4, 5, 6, 255]));
}

/// What the GPU side guarantees of a stage frame is an engine invariant here: code 6 for a mock
/// slot without a texture, a format other than `Rgba8Unorm`, an active sub-rect past the bucket, a
/// grade outside its ranges, and a `Stage3D` layer with a mask, nearest, repeat or a transform (a
/// blend it takes).
#[test]
fn broken_stage_frames_are_code_6() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let good = handle(
        slot_with(&dev, (64, 64), (4, 4), |_, _| [1, 2, 3, 255]),
        (4, 4),
        ready(&dev, 1),
        1,
        None,
    );
    let mock = GpuFrameHandle {
        slot: Arc::new(oxtrope_core::FrameSlot::mock(2, 64, 64)),
        ready: GpuFence::mock(),
        ..good.clone()
    };
    let bad = [
        mock,
        GpuFrameHandle {
            pixel_format: PixelFormat::Bgra8Unorm,
            ..good.clone()
        },
        GpuFrameHandle {
            width: 65,
            ..good.clone()
        },
        GpuFrameHandle {
            height: 0,
            ..good.clone()
        },
        GpuFrameHandle {
            grade: Some(GradeParams {
                lift: 1.5,
                ..GradeParams::default()
            }),
            ..good.clone()
        },
        GpuFrameHandle {
            grade: Some(GradeParams {
                saturate: f64::NAN,
                ..GradeParams::default()
            }),
            ..good.clone()
        },
        GpuFrameHandle {
            grade: Some(GradeParams {
                lift_rgb: [0.0, -0.1, 0.0],
                ..GradeParams::default()
            }),
            ..good.clone()
        },
    ];
    for stage in &bad {
        let err = run_within(&c, stage, (4, 4), Duration::from_secs(10)).unwrap_err();
        assert_eq!(err.exit_code(), 6, "{err}");
    }
    let stages = [good.clone()];
    for layer in [
        CompositeLayer {
            mask_tex_idx: 0,
            ..stage_layer(&good)
        },
        CompositeLayer {
            flags: CompositeLayer::FLAG_UV_REPEAT,
            ..stage_layer(&good)
        },
        CompositeLayer {
            flags: CompositeLayer::FLAG_NEAREST,
            ..stage_layer(&good)
        },
        CompositeLayer {
            transform: [1.0, 0.0, 0.0, 1.0, 0.25, 0.0],
            ..stage_layer(&good)
        },
    ] {
        let input = CompositeInput {
            shots: &[PanelTransform::IDENTITY],
            groups: &[],
            filters: &[],
            layers: &[layer],
            clips: &[],
            textures: &[],
            stages: &stages,
            videos: &[],
        };
        let err = crate::validate(&input, 4, 4).unwrap_err();
        assert_eq!(err.exit_code(), 6, "{err}");
    }
}

/// Each of the 16 modes on a `Stage3D` layer (a uniform translucent stage frame, so its sample is
/// the texel) over a backdrop follows the spec's formulas (`blend_tests::blend_ref`).
#[test]
fn every_blend_mode_on_a_stage_layer_follows_the_spec() {
    use super::blend_tests::blend_ref;
    use super::tests::solid;
    use oxtrope_core::Blend;
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    // Premultiplied RGBA8, as the slot holds it.
    let texel = [90u8, 40, 150, 200];
    let stage = handle(
        slot_with(&dev, (16, 16), (4, 4), |_, _| texel),
        (4, 4),
        ready(&dev, 1),
        1,
        None,
    );
    let n = Blend::ALL.len() as u32;
    let backdrop = [0.6, 0.2, 0.1, 0.9].map(|v: f64| f64::from(v as f32));
    let mut layers = vec![solid([0.0, 0.0, n as f32, 1.0], n, 1, backdrop)];
    for (k, mode) in Blend::ALL.into_iter().enumerate() {
        let x = k as f32 / n as f32;
        layers.push(CompositeLayer {
            dst_rect: [x, 0.0, x + 1.0 / n as f32, 1.0],
            blend: mode.code(),
            ..stage_layer(&stage)
        });
    }
    let stages = [stage.clone()];
    let input = CompositeInput {
        shots: &[PanelTransform::IDENTITY],
        groups: &[],
        filters: &[],
        layers: &layers,
        clips: &[],
        textures: &[],
        stages: &stages,
        videos: &[],
    };
    let mut bgra = vec![0u8; (n * 4) as usize];
    c.composite_into(
        &input,
        OutputTarget::Bgra8 {
            premultiplied: true,
        },
        n,
        1,
        &mut bgra,
    )
    .unwrap();
    let src = texel.map(|v| f64::from(v) / 255.0);
    for (k, mode) in Blend::ALL.into_iter().enumerate() {
        let p = &bgra[k * 4..k * 4 + 4];
        let got = [p[2], p[1], p[0], p[3]];
        assert_near(got, blend_ref(mode, src, backdrop), 1, (k as u32, 0));
    }
}

/// The stage part of the compositor's validation child: a graded 2× stage frame scaled into a 1080p
/// output, after a GPU wait on its fence.
pub(super) fn validation_scene(c: &Compositor) {
    let dev = device();
    let (w, h) = (2160, 3840);
    let slot = slot_with(&dev, (2176, 3840), (w, h), |x, r| {
        [(x % 256) as u8, (r % 256) as u8, 128, 255]
    });
    let grade = GradeParams {
        saturate: 1.2,
        contrast: 1.1,
        vignette: 0.45,
        lift: 0.12,
        lift_rgb: [1.0; 3],
    };
    let stage = handle(slot, (w, h), ready(&dev, 1), 1, Some(grade));
    run(c, &stage, (1080, 1920));
}

/// `saturate` clamps before `contrast` runs. With saturate 3 and contrast 0.5 on (200, 120, 40) the
/// red channel saturates to 1, then contrast gives 0.75; contrast first would give about 0.91.
#[test]
fn saturate_clamps_before_contrast() {
    let dev = device();
    let c = Compositor::new(&dev).expect("kernel");
    let slot = slot_with(&dev, (64, 64), (8, 8), |_, _| [200, 120, 40, 255]);
    let g = GradeParams {
        saturate: 3.0,
        contrast: 0.5,
        ..GradeParams::default()
    };
    let out = run(
        &c,
        &handle(slot, (8, 8), ready(&dev, 1), 1, Some(g)),
        (1, 1),
    );
    let want = grade_ref(&g, unit([200, 120, 40, 255]), [0.5, 0.5]);
    assert!((want[0] - 0.75).abs() < 1e-9, "{want:?}");
    assert_near(out[0], want, 1, (0, 0));
    // The swapped order, as a check that the case tells the two apart.
    let u = [200.0, 120.0, 40.0].map(|v: f64| v / 255.0);
    let k = u.map(|v| (v - 0.5) * 0.5 + 0.5);
    let l = 0.213 * k[0] + 0.715 * k[1] + 0.072 * k[2];
    let swapped = (l + 3.0 * (k[0] - l)).clamp(0.0, 1.0);
    assert!((swapped - 0.91).abs() < 0.01, "{swapped}");
    assert!(out[0][0].abs_diff((swapped * 255.0).round() as u8) > 30);
}
