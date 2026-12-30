//! The NV12 and P010 BT.709 video-range writes into a `420v` and an `x420` buffer of the output pool,
//! and the pool's BT.709 attachments. Expected values come from the BT.709 definition (ITU-R BT.709-6
//! item 3.2–3.5, `Kr = 0.2126`, `Kb = 0.0722`, 8-bit video range: `Y = 16 + 219·E'Y`, `C = 128 +
//! 224·E'C`; 10-bit: `64 + 876·E'Y`, `512 + 896·E'C`), computed here in f64 independently of the
//! kernel's rounded matrix.

use super::tests::{Frame, compositor, solid, with_full_scene};
use crate::{CompositeInput, Compositor, OutputPool};
use objc2_core_foundation::{CFRetained, CFString, CFType};
use objc2_core_video::{
    kCVImageBufferChromaLocation_Left, kCVImageBufferChromaLocationTopFieldKey,
    kCVImageBufferColorPrimaries_ITU_R_709_2, kCVImageBufferColorPrimariesKey,
    kCVImageBufferGammaLevelKey, kCVImageBufferICCProfileKey,
    kCVImageBufferTransferFunction_ITU_R_709_2, kCVImageBufferTransferFunctionKey,
    kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVImageBufferYCbCrMatrixKey,
};
use oxtrope_core::{OutputTarget, PipelineConfig, PixelFormat};

const NV12: OutputTarget = OutputTarget::Nv12Bt709VideoRange;
const P010: OutputTarget = OutputTarget::P010Bt709VideoRange;

/// The Y and interleaved CbCr planes of one frame, without row padding.
pub(super) struct Planes {
    w: u32,
    y: Vec<u8>,
    uv: Vec<u8>,
}

impl Planes {
    pub(super) fn y(&self, x: u32, y: u32) -> u8 {
        self.y[(y * self.w + x) as usize]
    }

    fn cbcr(&self, x: u32, y: u32) -> [u8; 2] {
        let i = ((y * self.w.div_ceil(2) + x) * 2) as usize;
        [self.uv[i], self.uv[i + 1]]
    }
}

pub(super) fn run_nv12(c: &Compositor, f: &Frame<'_>) -> Planes {
    let pool = OutputPool::new(f.w, f.h, NV12, &PipelineConfig::VIDEO).unwrap();
    let out = pool.get().unwrap();
    assert_eq!(out.format(), PixelFormat::Nv12VideoRange);
    let input = CompositeInput {
        shots: &f.shots,
        groups: &f.groups,
        filters: &f.filters,
        layers: &f.layers,
        clips: &f.clips,
        textures: &f.textures,
        stages: &[],
        videos: &[],
    };
    c.composite_to(&input, NV12, &out, super::TEST_GPU_WAIT)
        .unwrap();
    let mapped = out.map_read().unwrap();
    let [y, uv] = mapped.planes() else {
        panic!("two planes")
    };
    assert_eq!((y.row_bytes, y.rows), (f.w as usize, f.h));
    assert_eq!(
        (uv.row_bytes, uv.rows),
        (f.w.div_ceil(2) as usize * 2, f.h.div_ceil(2))
    );
    Planes {
        w: f.w,
        y: y.rows().flatten().copied().collect(),
        uv: uv.rows().flatten().copied().collect(),
    }
}

const KR: f64 = 0.2126;
const KB: f64 = 0.0722;
const KG: f64 = 1.0 - KR - KB;

/// Y of an opaque gamma-encoded `rgb` in 8-bit video range, before rounding.
pub(super) fn luma(rgb: [f64; 3]) -> f64 {
    16.0 + 219.0 * (KR * rgb[0] + KG * rgb[1] + KB * rgb[2])
}

/// Cb, Cr of `rgb` in 8-bit video range, before rounding.
fn chroma(rgb: [f64; 3]) -> [f64; 2] {
    let e = KR * rgb[0] + KG * rgb[1] + KB * rgb[2];
    [
        128.0 + 224.0 * (rgb[2] - e) / (2.0 * (1.0 - KB)),
        128.0 + 224.0 * (rgb[0] - e) / (2.0 * (1.0 - KR)),
    ]
}

fn q(v: f64) -> u8 {
    v.round().clamp(0.0, 255.0) as u8
}

#[track_caller]
fn close(got: u8, want: f64, tol: u8, what: &str) {
    assert!(
        got.abs_diff(q(want)) <= tol,
        "{what}: got {got}, want {want:.3}"
    );
}

/// A solid frame gives the BT.709 video-range values in every sample; an empty frame is the video
/// accumulator (0,0,0,1), black: (16, 128, 128).
#[test]
fn solid_frames_are_the_bt709_video_range_values() {
    let c = compositor();
    let (w, h) = (4, 2);
    for rgb in [
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
        [1.0, 1.0, 1.0],
        [0.2, 0.4, 0.6],
        [128.0 / 255.0; 3],
    ] {
        let color = [rgb[0], rgb[1], rgb[2], 1.0];
        let out = run_nv12(
            &c,
            &Frame::new(w, h, vec![solid([0.0, 0.0, 4.0, 2.0], w, h, color)]),
        );
        for (x, y) in [(0, 0), (1, 0), (3, 1)] {
            close(out.y(x, y), luma(rgb), 0, &format!("Y of {rgb:?}"));
        }
        for x in 0..2 {
            let [cb, cr] = out.cbcr(x, 0);
            close(cb, chroma(rgb)[0], 0, &format!("Cb of {rgb:?}"));
            close(cr, chroma(rgb)[1], 0, &format!("Cr of {rgb:?}"));
        }
    }
    let out = run_nv12(&c, &Frame::new(w, h, vec![]));
    assert_eq!((out.y(0, 0), out.cbcr(0, 0)), (16, [128, 128]));
}

/// The 10-bit codes of an `x420` frame: each 16-bit sample holds its code in the high 10 bits, the
/// low 6 bits 0.
pub(super) struct Planes10 {
    w: u32,
    y: Vec<u16>,
    uv: Vec<u16>,
}

impl Planes10 {
    pub(super) fn y(&self, x: u32, y: u32) -> u16 {
        self.y[(y * self.w + x) as usize]
    }

    fn cbcr(&self, x: u32, y: u32) -> [u16; 2] {
        let i = ((y * self.w.div_ceil(2) + x) * 2) as usize;
        [self.uv[i], self.uv[i + 1]]
    }
}

pub(super) fn p010_bytes(c: &Compositor, f: &Frame<'_>) -> Vec<u8> {
    let pool = OutputPool::new(f.w, f.h, P010, &PipelineConfig::VIDEO).unwrap();
    let out = pool.get().unwrap();
    assert_eq!(out.format(), PixelFormat::P010VideoRange);
    let input = CompositeInput {
        shots: &f.shots,
        groups: &f.groups,
        filters: &f.filters,
        layers: &f.layers,
        clips: &f.clips,
        textures: &f.textures,
        stages: &[],
        videos: &[],
    };
    c.composite_to(&input, P010, &out, super::TEST_GPU_WAIT)
        .unwrap();
    let mapped = out.map_read().unwrap();
    let [y, uv] = mapped.planes() else {
        panic!("two planes")
    };
    assert_eq!((y.row_bytes, y.rows), (f.w as usize * 2, f.h));
    assert_eq!(
        (uv.row_bytes, uv.rows),
        (f.w.div_ceil(2) as usize * 4, f.h.div_ceil(2))
    );
    mapped
        .planes()
        .iter()
        .flat_map(|p| p.rows().flatten().copied().collect::<Vec<u8>>())
        .collect()
}

pub(super) fn run_p010(c: &Compositor, f: &Frame<'_>) -> Planes10 {
    let bytes = p010_bytes(c, f);
    let samples: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| u16::from_le_bytes(*b))
        .collect();
    for (i, s) in samples.iter().enumerate() {
        assert_eq!(
            s & 0x3f,
            0,
            "sample {i} = {s:#x}: a 10-bit code in the high bits"
        );
    }
    let codes: Vec<u16> = samples.iter().map(|s| s >> 6).collect();
    let n = (f.w * f.h) as usize;
    Planes10 {
        w: f.w,
        y: codes[..n].to_vec(),
        uv: codes[n..].to_vec(),
    }
}

/// The 10-bit video-range codes (`876/1023`, `896/1023`, offsets `64/512`), before rounding: the
/// 8-bit ones of [`luma`] and [`chroma`] at 4× their scale.
pub(super) fn luma10(rgb: [f64; 3]) -> f64 {
    64.0 + 876.0 * (KR * rgb[0] + KG * rgb[1] + KB * rgb[2])
}

fn chroma10(rgb: [f64; 3]) -> [f64; 2] {
    let e = KR * rgb[0] + KG * rgb[1] + KB * rgb[2];
    [
        512.0 + 896.0 * (rgb[2] - e) / (2.0 * (1.0 - KB)),
        512.0 + 896.0 * (rgb[0] - e) / (2.0 * (1.0 - KR)),
    ]
}

/// A 10-bit code within `tol` of `want` rounded; a `want` within 0.01 of a rounding tie may round
/// either way (the kernel computes in f32).
#[track_caller]
fn close10(got: u16, want: f64, tol: u16, what: &str) {
    let lo = (want - 0.01).round() as u16;
    let hi = (want + 0.01).round() as u16;
    assert!(
        got + tol >= lo && got <= hi + tol,
        "{what}: got {got}, want {want:.3}"
    );
}

/// A solid frame gives the BT.709 10-bit video-range codes in every sample, written as
/// `round(v10)·64/65535` (the code in the high bits); white is `(940, 512, 512)` and the empty
/// frame, the video accumulator (0,0,0,1), `(64, 512, 512)`. The chroma is filtered and sited as
/// the 8-bit write's: 1-px solids across P010 tiles (63×5).
#[test]
fn p010_frames_are_the_bt709_10_bit_video_range_values() {
    let c = compositor();
    let (w, h) = (4, 2);
    for rgb in [
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
        [1.0, 1.0, 1.0],
        [0.2, 0.4, 0.6],
        [128.0 / 255.0; 3],
        [0.5, 0.5, 0.5],
    ] {
        let color = [rgb[0], rgb[1], rgb[2], 1.0];
        let out = run_p010(
            &c,
            &Frame::new(w, h, vec![solid([0.0, 0.0, 4.0, 2.0], w, h, color)]),
        );
        for (x, y) in [(0, 0), (1, 0), (3, 1)] {
            close10(out.y(x, y), luma10(rgb), 0, &format!("Y of {rgb:?}"));
        }
        for x in 0..2 {
            let [cb, cr] = out.cbcr(x, 0);
            close10(cb, chroma10(rgb)[0], 0, &format!("Cb of {rgb:?}"));
            close10(cr, chroma10(rgb)[1], 0, &format!("Cr of {rgb:?}"));
        }
    }
    let white = run_p010(
        &c,
        &Frame::new(w, h, vec![solid([0.0, 0.0, 4.0, 2.0], w, h, [1.0; 4])]),
    );
    assert_eq!((white.y(0, 0), white.cbcr(0, 0)), (940, [512, 512]));
    let out = run_p010(&c, &Frame::new(w, h, vec![]));
    assert_eq!((out.y(0, 0), out.cbcr(0, 0)), (64, [512, 512]));

    let color = |x: u32, y: u32| -> [f64; 3] {
        [
            f64::from(x * 50 % 256) / 255.0,
            f64::from(y * 50 + 20) / 255.0,
            f64::from(250 - x * 40 % 200 - y * 10) / 255.0,
        ]
    };
    let (w, h) = (63, 5);
    let mut layers = Vec::new();
    for y in 0..h {
        for x in 0..w {
            let [r, g, b] = color(x, y);
            let (xf, yf) = (x as f32, y as f32);
            layers.push(solid([xf, yf, xf + 1.0, yf + 1.0], w, h, [r, g, b, 1.0]));
        }
    }
    let out = run_p010(&c, &Frame::new(w, h, layers));
    for y in 0..h {
        for x in 0..w {
            close10(out.y(x, y), luma10(color(x, y)), 0, &format!("Y({x},{y})"));
        }
    }
    for cy in 0..h.div_ceil(2) {
        for cx in 0..w.div_ceil(2) {
            let cols = [(2 * cx).saturating_sub(1), 2 * cx, (2 * cx + 1).min(w - 1)];
            let rows = [2 * cy, (2 * cy + 1).min(h - 1)];
            let mut rgb = [0.0; 3];
            for r in rows {
                for (k, weight) in cols.iter().zip([0.25, 0.5, 0.25]) {
                    let px = color(*k, r);
                    for i in 0..3 {
                        rgb[i] += 0.5 * weight * px[i];
                    }
                }
            }
            let [cb, cr] = out.cbcr(cx, cy);
            close10(cb, chroma10(rgb)[0], 0, &format!("Cb({cx},{cy})"));
            close10(cr, chroma10(rgb)[1], 0, &format!("Cr({cx},{cy})"));
        }
    }
}

/// The P010 write composites every layer kind as the NV12 one does: on the full scene each 10-bit
/// code is within 4 of 4× the 8-bit code (the 8-bit write's own rounding, ±2 of a 10-bit step, and
/// the f32 matrices). Even and odd sizes.
#[test]
fn p010_matches_the_nv12_pass_on_the_full_scene() {
    let c = compositor();
    for (w, h) in [(1080, 1080), (47, 29)] {
        let (nv12, p010) = with_full_scene(w, h, |f| (run_nv12(&c, f), run_p010(&c, f)));
        for y in 0..h {
            for x in 0..w {
                let (a, b) = (u16::from(nv12.y(x, y)) * 4, p010.y(x, y));
                assert!(a.abs_diff(b) <= 4, "{w}x{h} Y({x},{y}): {b} vs 4·{}", a / 4);
            }
        }
        for cy in 0..h.div_ceil(2) {
            for cx in 0..w.div_ceil(2) {
                let (a, b) = (nv12.cbcr(cx, cy), p010.cbcr(cx, cy));
                for k in 0..2 {
                    let a = u16::from(a[k]) * 4;
                    assert!(
                        a.abs_diff(b[k]) <= 4,
                        "{w}x{h} C{k}({cx},{cy}): {} vs {a}",
                        b[k]
                    );
                }
            }
        }
    }
}

/// The video accumulator is opaque black, so a half-transparent layer is its color at half
/// intensity.
#[test]
fn layers_composite_over_opaque_black() {
    let c = compositor();
    let out = run_nv12(
        &c,
        &Frame::new(
            2,
            2,
            vec![solid([0.0, 0.0, 2.0, 2.0], 2, 2, [0.5, 0.0, 0.0, 0.5])],
        ),
    );
    close(out.y(1, 1), luma([0.5, 0.0, 0.0]), 0, "Y");
    let [cb, cr] = out.cbcr(0, 0);
    close(cb, chroma([0.5, 0.0, 0.0])[0], 0, "Cb");
    close(cr, chroma([0.5, 0.0, 0.0])[1], 0, "Cr");
}

/// Chroma location `Left`, the horizontal filter `[0.25, 0.5, 0.25]` on columns `(max(2x−1, 0), 2x,
/// 2x+1)` and the average over rows `(2y, 2y+1)`; odd dimensions give `ceil(w/2) × ceil(h/2)`
/// chroma with the last column and row clamped to the edge. Frames of 1-px solids, a different
/// color each: 5×3, and 64×4 and 63×5 across NV12 tiles (each tile writes 30 columns and composites
/// the one left of them: columns 29–31 and 59–61 are tile edges).
#[test]
fn chroma_is_left_sited_filtered_and_clamped_at_odd_edges() {
    let c = compositor();
    let color = |x: u32, y: u32| -> [f64; 3] {
        [
            f64::from(x * 50 % 256) / 255.0,
            f64::from(y * 50 + 20) / 255.0,
            f64::from(250 - x * 40 % 200 - y * 10) / 255.0,
        ]
    };
    for (w, h) in [(5u32, 3u32), (64, 4), (63, 5)] {
        let mut layers = Vec::new();
        for y in 0..h {
            for x in 0..w {
                let [r, g, b] = color(x, y);
                let (xf, yf) = (x as f32, y as f32);
                layers.push(solid([xf, yf, xf + 1.0, yf + 1.0], w, h, [r, g, b, 1.0]));
            }
        }
        let out = run_nv12(&c, &Frame::new(w, h, layers));
        for y in 0..h {
            for x in 0..w {
                close(
                    out.y(x, y),
                    luma(color(x, y)),
                    0,
                    &format!("{w}×{h} Y({x},{y})"),
                );
            }
        }
        for cy in 0..h.div_ceil(2) {
            for cx in 0..w.div_ceil(2) {
                let cols = [(2 * cx).saturating_sub(1), 2 * cx, (2 * cx + 1).min(w - 1)];
                let rows = [2 * cy, (2 * cy + 1).min(h - 1)];
                let mut rgb = [0.0; 3];
                for r in rows {
                    for (k, weight) in cols.iter().zip([0.25, 0.5, 0.25]) {
                        let px = color(*k, r);
                        for i in 0..3 {
                            rgb[i] += 0.5 * weight * px[i];
                        }
                    }
                }
                let [cb, cr] = out.cbcr(cx, cy);
                close(cb, chroma(rgb)[0], 0, &format!("{w}×{h} Cb({cx},{cy})"));
                close(cr, chroma(rgb)[1], 0, &format!("{w}×{h} Cr({cx},{cy})"));
            }
        }
    }
}

/// The NV12 kernel composites every layer kind as the `Bgra8` one does (the shared compositing
/// steps): on the full scene, the NV12 samples equal the BT.709 conversion of the premultiplied
/// `Bgra8` frame (opaque, so premultiplied is the color) within 1, the `Bgra8` frame's own 8-bit
/// rounding. Even and odd sizes.
#[test]
fn nv12_matches_the_bgra8_pass_on_the_full_scene() {
    let c = compositor();
    for (w, h) in [(1080, 1080), (47, 29)] {
        let (bgra, nv12) = with_full_scene(w, h, |f| (f.run(&c), run_nv12(&c, f)));
        let px = |x: u32, y: u32| -> [f64; 3] {
            let p = bgra.rgba8(x, y);
            assert_eq!(p[3], 255, "the full scene is opaque at ({x},{y})");
            [p[0], p[1], p[2]].map(|v| f64::from(v) / 255.0)
        };
        for y in 0..h {
            for x in 0..w {
                close(
                    nv12.y(x, y),
                    luma(px(x, y)),
                    1,
                    &format!("{w}x{h} Y({x},{y})"),
                );
            }
        }
        for cy in 0..h.div_ceil(2) {
            for cx in 0..w.div_ceil(2) {
                let cols = [(2 * cx).saturating_sub(1), 2 * cx, (2 * cx + 1).min(w - 1)];
                let rows = [2 * cy, (2 * cy + 1).min(h - 1)];
                let mut rgb = [0.0; 3];
                for r in rows {
                    for (k, weight) in cols.iter().zip([0.25, 0.5, 0.25]) {
                        let p = px(*k, r);
                        for i in 0..3 {
                            rgb[i] += 0.5 * weight * p[i];
                        }
                    }
                }
                let [cb, cr] = nv12.cbcr(cx, cy);
                close(cb, chroma(rgb)[0], 1, &format!("{w}x{h} Cb({cx},{cy})"));
                close(cr, chroma(rgb)[1], 1, &format!("{w}x{h} Cr({cx},{cy})"));
            }
        }
    }
}

fn attachment(buffer: &objc2_core_video::CVPixelBuffer, key: &CFString) -> Option<String> {
    // SAFETY: a valid buffer and a CoreVideo key; the mode pointer may be null.
    let value: Option<CFRetained<CFType>> = unsafe { buffer.attachment(key, std::ptr::null_mut()) };
    value.map(|v| {
        v.downcast_ref::<CFString>()
            .map_or_else(|| format!("{v:?}"), |s| s.to_string())
    })
}

/// Every `420v` and `x420` buffer of the pool carries the BT.709 primaries, transfer function and
/// matrix and chroma location `Left`, and neither a gamma level nor an ICC profile; its rows are
/// 64-byte aligned (read from the buffer), on the widths with row padding.
#[test]
fn pool_buffers_carry_the_bt709_attachments_and_padded_rows() {
    let sizes = [(1080, 1920), (1080, 1080), (1400, 500), (47, 29)];
    for ((w, h), (target, format)) in sizes.into_iter().flat_map(|s| {
        [
            (NV12, PixelFormat::Nv12VideoRange),
            (P010, PixelFormat::P010VideoRange),
        ]
        .map(|t| (s, t))
    }) {
        let pool = OutputPool::new(w, h, target, &PipelineConfig::VIDEO).unwrap();
        // Two rounds: a recycled buffer keeps its tags.
        for _ in 0..2 {
            let bufs: Vec<_> = (0..3).map(|_| pool.get().unwrap()).collect();
            for buf in &bufs {
                assert_eq!(buf.format(), format);
                let pb = buf.pixel_buffer().unwrap().buffer();
                // SAFETY: CoreVideo's own constants.
                let (want, absent) = unsafe {
                    (
                        [
                            (
                                kCVImageBufferColorPrimariesKey,
                                kCVImageBufferColorPrimaries_ITU_R_709_2,
                            ),
                            (
                                kCVImageBufferTransferFunctionKey,
                                kCVImageBufferTransferFunction_ITU_R_709_2,
                            ),
                            (
                                kCVImageBufferYCbCrMatrixKey,
                                kCVImageBufferYCbCrMatrix_ITU_R_709_2,
                            ),
                            (
                                kCVImageBufferChromaLocationTopFieldKey,
                                kCVImageBufferChromaLocation_Left,
                            ),
                        ],
                        [kCVImageBufferGammaLevelKey, kCVImageBufferICCProfileKey],
                    )
                };
                for (key, value) in want {
                    assert_eq!(attachment(pb, key), Some(value.to_string()), "{key}");
                }
                for key in absent {
                    assert_eq!(attachment(pb, key), None, "{key}");
                }
                let mapped = buf.map_read().unwrap();
                for plane in mapped.planes() {
                    assert!(
                        plane.stride >= plane.row_bytes && plane.stride % 64 == 0,
                        "{w}x{h}: stride {} for {} bytes",
                        plane.stride,
                        plane.row_bytes
                    );
                }
            }
        }
    }
}

/// The NV12 and P010 frames of the Metal validation run (`tests::validation_child`).
pub(super) fn validation_scene(c: &Compositor) {
    for (w, h) in [(1080, 1920), (47, 29)] {
        with_full_scene(w, h, |f| (run_nv12(c, f), run_p010(c, f)));
    }
}
