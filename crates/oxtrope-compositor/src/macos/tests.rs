//! The compositor kernel on synthetic layers and the `Bgra8` write. Expected pixels come from the
//! formulas in sRGB premultiplied, per the Compositing and Blending spec, computed here in f64; the
//! GPU result may differ by 1/255 (2/255 where it filters bilinearly).

use crate::{Alpha, CompositeInput, Compositor, TexturePixels};
use objc2_metal::MTLCreateSystemDefaultDevice;
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::{
    Blend, CompositeClip, CompositeLayer, LayerGroup, OutputTarget, PanelTransform,
};

type Rgba = [f64; 4];

const RED: Rgba = [1.0, 0.0, 0.0, 1.0];
const GREEN: Rgba = [0.0, 1.0, 0.0, 1.0];
const BLUE: Rgba = [0.0, 0.0, 1.0, 1.0];
const WHITE: Rgba = [1.0, 1.0, 1.0, 1.0];
const CLEAR: Rgba = [0.0; 4];

pub(super) fn compositor() -> Compositor {
    let device = MTLCreateSystemDefaultDevice().expect("a Metal device");
    Compositor::new(&GpuDevice::new(device)).expect("the kernel compiles")
}

/// A layer over `px = [x0, y0, x1, y1]` output px of a `w × h` frame, with no clip.
pub(super) fn base(kind: u32, px: [f32; 4], w: u32, h: u32) -> CompositeLayer {
    let (wf, hf) = (w as f32, h as f32);
    CompositeLayer {
        kind,
        shot_idx: 0,
        group: 0,
        tex_idx_0: 0,
        tex_idx_1: 0,
        dst_rect: [px[0] / wf, px[1] / hf, px[2] / wf, px[3] / hf],
        src_uv: [0.0, 0.0, 1.0, 1.0],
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

pub(super) fn solid(px: [f32; 4], w: u32, h: u32, color: Rgba) -> CompositeLayer {
    CompositeLayer {
        color: color.map(|c| c as f32),
        ..base(CompositeLayer::SOLID_RECT, px, w, h)
    }
}

pub(super) fn sprite(px: [f32; 4], w: u32, h: u32, tex: u32) -> CompositeLayer {
    CompositeLayer {
        tex_idx_0: tex,
        ..base(CompositeLayer::RGBA, px, w, h)
    }
}

pub(super) fn nearest(l: CompositeLayer) -> CompositeLayer {
    CompositeLayer {
        flags: l.flags | CompositeLayer::FLAG_NEAREST,
        ..l
    }
}

pub(super) fn uv_repeat(l: CompositeLayer) -> CompositeLayer {
    CompositeLayer {
        flags: l.flags | CompositeLayer::FLAG_UV_REPEAT,
        ..l
    }
}

/// Opaque RGBA8 pixels from colors in [0, 1].
fn opaque(colors: &[Rgba]) -> Vec<u8> {
    colors
        .iter()
        .flat_map(|c| c.map(|v| (v * 255.0).round() as u8))
        .collect()
}

pub(super) fn tex(width: u32, height: u32, rgba: &[u8]) -> TexturePixels<'_> {
    TexturePixels {
        width,
        height,
        rgba,
        alpha: Alpha::Straight,
        pages: None,
        image: None,
        painted: None,
    }
}

/// An axis-aligned clip box `[x0, y0, x1, y1]` in shot px, without a radius.
pub(super) fn rect_clip(b: [f32; 4]) -> CompositeClip {
    CompositeClip {
        transform: [1.0, 0.0, 0.0, 1.0, -b[0], -b[1]],
        size: [b[2] - b[0], b[3] - b[1]],
        radius: 0.0,
        w: CompositeLayer::W_AFFINE,
    }
}

/// The layer under `clips[first..first + count]`.
pub(super) fn clipped(l: CompositeLayer, first: u32, count: u32) -> CompositeLayer {
    CompositeLayer {
        clip_first: first,
        clip_count: count,
        ..l
    }
}

pub(super) struct Frame<'a> {
    pub w: u32,
    pub h: u32,
    pub shots: Vec<PanelTransform>,
    pub groups: Vec<LayerGroup>,
    pub filters: Vec<oxtrope_core::GroupFilter>,
    pub layers: Vec<CompositeLayer>,
    pub clips: Vec<CompositeClip>,
    pub textures: Vec<TexturePixels<'a>>,
}

impl<'a> Frame<'a> {
    pub(super) fn new(w: u32, h: u32, layers: Vec<CompositeLayer>) -> Self {
        Self {
            w,
            h,
            shots: vec![PanelTransform::IDENTITY],
            groups: Vec::new(),
            filters: Vec::new(),
            layers,
            clips: Vec::new(),
            textures: Vec::new(),
        }
    }

    pub(super) fn textures(mut self, textures: Vec<TexturePixels<'a>>) -> Self {
        self.textures = textures;
        self
    }

    pub(super) fn clips(mut self, clips: Vec<CompositeClip>) -> Self {
        self.clips = clips;
        self
    }

    pub(super) fn try_run(
        &self,
        c: &Compositor,
        target: OutputTarget,
    ) -> Result<Out, oxtrope_core::PipelineError> {
        let mut bgra = vec![0u8; (self.w * self.h * 4) as usize];
        let input = CompositeInput {
            shots: &self.shots,
            groups: &self.groups,
            filters: &self.filters,
            layers: &self.layers,
            clips: &self.clips,
            textures: &self.textures,
            stages: &[],
            videos: &[],
        };
        c.composite_into(&input, target, self.w, self.h, &mut bgra)?;
        Ok(Out { w: self.w, bgra })
    }

    /// Premultiplied output: the accumulator as it is.
    pub(super) fn run(&self, c: &Compositor) -> Out {
        self.try_run(
            c,
            OutputTarget::Bgra8 {
                premultiplied: true,
            },
        )
        .expect("composite")
    }

    fn run_straight(&self, c: &Compositor) -> Out {
        self.try_run(
            c,
            OutputTarget::Bgra8 {
                premultiplied: false,
            },
        )
        .expect("composite")
    }
}

pub(super) struct Out {
    pub w: u32,
    pub bgra: Vec<u8>,
}

impl Out {
    pub(super) fn rgba8(&self, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * self.w + x) * 4) as usize;
        let p = &self.bgra[i..i + 4];
        [p[2], p[1], p[0], p[3]]
    }

    #[track_caller]
    pub(super) fn assert_px(&self, x: u32, y: u32, want: Rgba, tol: u8) {
        let got = self.rgba8(x, y);
        let want8 = want.map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
        let ok = got.iter().zip(&want8).all(|(g, w)| g.abs_diff(*w) <= tol);
        assert!(
            ok,
            "pixel ({x}, {y}): got {got:?}, want {want8:?} ({want:?})"
        );
    }
}

fn over(src: Rgba, dst: Rgba) -> Rgba {
    std::array::from_fn(|i| src[i] + dst[i] * (1.0 - src[3]))
}

fn scale(c: Rgba, k: f64) -> Rgba {
    c.map(|v| v * k)
}

fn mix(a: Rgba, b: Rgba, t: f64) -> Rgba {
    std::array::from_fn(|i| a[i] * (1.0 - t) + b[i] * t)
}

/// A straight RGBA8 texel premultiplied as the compositor stores it (rounded to nearest).
fn premul8(p: [u8; 4]) -> Rgba {
    let a = u32::from(p[3]);
    let m = |c: u8| f64::from(((u32::from(c) * a + 127) / 255) as u8) / 255.0;
    [m(p[0]), m(p[1]), m(p[2]), f64::from(p[3]) / 255.0]
}

// ---- Box space (`box_transform`, `CompositeClip`): affine matrices in f64 as CSS `matrix()`

pub(super) type M = [f64; 6];

/// `m · n`: `n` applied first.
pub(super) fn mul(m: M, n: M) -> M {
    let [a, b, c, d, e, f] = m;
    let [a2, b2, c2, d2, e2, f2] = n;
    [
        a * a2 + c * b2,
        b * a2 + d * b2,
        a * c2 + c * d2,
        b * c2 + d * d2,
        a * e2 + c * f2 + e,
        b * e2 + d * f2 + f,
    ]
}

pub(super) fn invert(m: M) -> M {
    let [a, b, c, d, e, f] = m;
    let det = a * d - b * c;
    [
        d / det,
        -b / det,
        -c / det,
        a / det,
        (c * f - d * e) / det,
        (b * e - a * f) / det,
    ]
}

pub(super) fn translate(x: f64, y: f64) -> M {
    [1.0, 0.0, 0.0, 1.0, x, y]
}

pub(super) fn scale_m(x: f64, y: f64) -> M {
    [x, 0.0, 0.0, y, 0.0, 0.0]
}

/// Clockwise in y-down px, as CSS `rotate()`, about `(cx, cy)`.
pub(super) fn rotate_about(deg: f64, (cx, cy): (f64, f64)) -> M {
    let (s, c) = deg.to_radians().sin_cos();
    mul(
        mul(translate(cx, cy), [c, s, -s, c, 0.0, 0.0]),
        translate(-cx, -cy),
    )
}

pub(super) fn apply(m: M, (x, y): (f64, f64)) -> (f64, f64) {
    (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])
}

pub(super) fn affine_f32(m: M) -> [f32; 6] {
    m.map(|v| v as f32)
}

/// A layer whose box `[0, 0, bw, bh]` the matrix `m` maps to output px of a `w × h` frame, as
/// the native backend and the lowering make it: `dst_rect` the box's bounds, `box_transform` =
/// (box px → normalized box) · m⁻¹ · (normalized `dst_rect` → output px), `FLAG_BOX_AA` when turned.
pub(super) fn boxed(kind: u32, m: M, (bw, bh): (f64, f64), w: u32, h: u32) -> CompositeLayer {
    let corners = [(0.0, 0.0), (bw, 0.0), (0.0, bh), (bw, bh)].map(|p| apply(m, p));
    let x0 = corners.iter().map(|p| p.0).fold(f64::INFINITY, f64::min);
    let y0 = corners.iter().map(|p| p.1).fold(f64::INFINITY, f64::min);
    let x1 = corners
        .iter()
        .map(|p| p.0)
        .fold(f64::NEG_INFINITY, f64::max);
    let y1 = corners
        .iter()
        .map(|p| p.1)
        .fold(f64::NEG_INFINITY, f64::max);
    let to_box = mul(
        mul(scale_m(1.0 / bw, 1.0 / bh), invert(m)),
        mul(translate(x0, y0), scale_m(x1 - x0, y1 - y0)),
    );
    let box_transform = affine_f32(to_box);
    CompositeLayer {
        box_transform,
        flags: CompositeLayer::box_flags(&box_transform),
        ..base(kind, [x0, y0, x1, y1].map(|v| v as f32), w, h)
    }
}

/// The clip of the box `[0, 0, bw, bh]` that `m` maps to output px, with `radius`.
pub(super) fn box_clip(m: M, (bw, bh): (f64, f64), radius: f64) -> CompositeClip {
    CompositeClip {
        transform: affine_f32(invert(m)),
        size: [bw as f32, bh as f32],
        radius: radius as f32,
        w: CompositeLayer::W_AFFINE,
    }
}

#[test]
fn solid_rects_composite_source_over_and_write_straight_or_premultiplied() {
    let c = compositor();
    let half_blue = [0.0, 0.0, 0.5, 0.5];
    let f = Frame::new(
        4,
        1,
        vec![
            solid([0.0, 0.0, 2.0, 1.0], 4, 1, RED),
            solid([1.0, 0.0, 3.0, 1.0], 4, 1, half_blue),
        ],
    );
    let out = f.run(&c);
    out.assert_px(0, 0, RED, 1);
    out.assert_px(1, 0, over(half_blue, RED), 1);
    out.assert_px(2, 0, half_blue, 1);
    out.assert_px(3, 0, CLEAR, 0); // step 1: the accumulator of an output with alpha is (0,0,0,0)
    // Straight alpha: rgb = a > 1e-5 ? saturate(rgb / a) : 0.
    let out = f.run_straight(&c);
    out.assert_px(1, 0, over(half_blue, RED), 1);
    out.assert_px(2, 0, [0.0, 0.0, 1.0, 0.5], 1);
    out.assert_px(3, 0, CLEAR, 0);
}

#[test]
fn sprite_samples_nearest_or_bilinear() {
    let c = compositor();
    let pixels = opaque(&[RED, GREEN, BLUE, WHITE]);
    let textures = vec![tex(2, 2, &pixels)];
    let full = [0.0, 0.0, 4.0, 4.0];
    let out = Frame::new(4, 4, vec![nearest(sprite(full, 4, 4, 0))])
        .textures(textures.clone())
        .run(&c);
    for (x, y, want) in [
        (0, 0, RED),
        (1, 1, RED),
        (2, 0, GREEN),
        (1, 3, BLUE),
        (3, 3, WHITE),
    ] {
        out.assert_px(x, y, want, 0);
    }
    // Bilinear: pixel centers at 1/8, 3/8, ... of the texture; texel centers at 1/4, 3/4.
    let out = Frame::new(4, 4, vec![sprite(full, 4, 4, 0)])
        .textures(textures)
        .run(&c);
    out.assert_px(0, 0, RED, 1); // clamped to the edge texel
    out.assert_px(1, 0, mix(RED, GREEN, 0.25), 2);
    let row0 = mix(RED, GREEN, 0.25);
    let row1 = mix(BLUE, WHITE, 0.25);
    out.assert_px(1, 1, mix(row0, row1, 0.25), 2);
    out.assert_px(
        2,
        2,
        mix(mix(RED, GREEN, 0.75), mix(BLUE, WHITE, 0.75), 0.75),
        2,
    );
}

#[test]
fn sprite_transform_and_src_uv_map_dst_rect_into_the_source() {
    let c = compositor();
    let pixels = opaque(&[RED, GREEN, BLUE, WHITE]);
    let full = [0.0, 0.0, 4.0, 4.0];
    let flip = CompositeLayer {
        transform: [-1.0, 0.0, 0.0, 1.0, 1.0, 0.0],
        ..nearest(sprite(full, 4, 4, 0))
    };
    let out = Frame::new(4, 4, vec![flip])
        .textures(vec![tex(2, 2, &pixels)])
        .run(&c);
    out.assert_px(0, 0, GREEN, 0);
    out.assert_px(3, 0, RED, 0);
    out.assert_px(0, 3, WHITE, 0);
    // An atlas cutout: the top-right texel fills dst_rect.
    let cutout = CompositeLayer {
        src_uv: [0.5, 0.0, 1.0, 0.5],
        ..nearest(sprite(full, 4, 4, 0))
    };
    let out = Frame::new(4, 4, vec![cutout])
        .textures(vec![tex(2, 2, &pixels)])
        .run(&c);
    for (x, y) in [(0, 0), (3, 3), (1, 2)] {
        out.assert_px(x, y, GREEN, 0);
    }
    // A transform that maps part of dst_rect outside the source leaves it transparent.
    let scaled = CompositeLayer {
        transform: [2.0, 0.0, 0.0, 2.0, 0.0, 0.0],
        ..nearest(sprite(full, 4, 4, 0))
    };
    let out = Frame::new(4, 4, vec![scaled])
        .textures(vec![tex(2, 2, &pixels)])
        .run(&c);
    out.assert_px(0, 0, RED, 0);
    out.assert_px(1, 0, GREEN, 0);
    out.assert_px(1, 1, WHITE, 0);
    out.assert_px(2, 0, CLEAR, 0);
    out.assert_px(0, 2, CLEAR, 0);
}

/// `Sprite.srcTransform` without `repeat`: positions the transform moves outside the cutout's `uv`
/// [0,1]² draw transparent, never the neighbouring atlas texels (linear sampling).
#[test]
fn a_non_repeating_src_transform_outside_the_cutout_is_transparent() {
    let c = compositor();
    // A 4×1 atlas: two red texels (the cutout), then two green ones (a neighbouring cell).
    let atlas = opaque(&[RED, RED, GREEN, GREEN]);
    let moved = CompositeLayer {
        src_uv: [0.0, 0.0, 0.5, 1.0],
        // The source moved left by half the box: t = rel + 0.5.
        transform: [1.0, 0.0, 0.0, 1.0, 0.5, 0.0],
        ..sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0)
    };
    let out = Frame::new(8, 1, vec![moved])
        .textures(vec![tex(4, 1, &atlas)])
        .run(&c);
    out.assert_px(0, 0, RED, 0);
    for x in 4..8 {
        out.assert_px(x, 0, CLEAR, 0);
    }
}

/// `Sprite.uv`: with smoothing on, a cutout inside its source samples no texel outside it, with and
/// without `repeat` (the sample position clamped to the cutout inset by half a texel; `repeat`
/// wraps within the cutout). A 4×4 atlas: the red 2×2 cell top-left, green around it, drawn at the
/// fractional scale 3.5 (2 texels → 7 px).
#[test]
fn a_smoothed_cutout_samples_no_texel_of_the_neighbouring_cell() {
    let c = compositor();
    let atlas = opaque(&std::array::from_fn::<Rgba, 16, _>(|i| {
        if i % 4 < 2 && i / 4 < 2 { RED } else { GREEN }
    }));
    let cell = CompositeLayer {
        src_uv: [0.0, 0.0, 0.5, 0.5],
        ..sprite([0.0, 0.0, 7.0, 7.0], 7, 7, 0)
    };
    let tiled = CompositeLayer {
        // Two tiles across the box each way: t = 2·bx wrapped.
        transform: [2.0, 0.0, 0.0, 2.0, 0.0, 0.0],
        ..uv_repeat(cell)
    };
    for (name, l) in [("clamped", cell), ("repeat", tiled)] {
        let out = Frame::new(7, 7, vec![l])
            .textures(vec![tex(4, 4, &atlas)])
            .run(&c);
        for y in 0..7 {
            for x in 0..7 {
                let got = out.rgba8(x, y);
                assert_eq!(got, [255, 0, 0, 255], "{name}: pixel ({x}, {y})");
            }
        }
    }
    // A cutout touching the source's far edge, repeating: no wrap onto the source's first texels.
    let far = CompositeLayer {
        src_uv: [0.5, 0.5, 1.0, 1.0],
        transform: [2.0, 0.0, 0.0, 2.0, 0.0, 0.0],
        ..uv_repeat(sprite([0.0, 0.0, 7.0, 7.0], 7, 7, 0))
    };
    let out = Frame::new(7, 7, vec![far])
        .textures(vec![tex(4, 4, &atlas)])
        .run(&c);
    for y in 0..7 {
        for x in 0..7 {
            assert_eq!(out.rgba8(x, y), [0, 255, 0, 255], "far: pixel ({x}, {y})");
        }
    }
}

/// `Sprite.uv`: the seam of a smoothed repeating cutout blends the cutout's last texel into its
/// first, as a whole source wraps, never a texel outside it. A 4×1 atlas red, blue | green, green;
/// the cutout `[0, 2)` px tiled twice over 8 px (2 px per texel).
#[test]
fn a_smoothed_repeating_cutout_wraps_within_the_cutout() {
    let c = compositor();
    let atlas = opaque(&[RED, BLUE, GREEN, GREEN]);
    let l = CompositeLayer {
        src_uv: [0.0, 0.0, 0.5, 1.0],
        transform: [2.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        ..uv_repeat(sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0))
    };
    let out = Frame::new(8, 1, vec![l])
        .textures(vec![tex(4, 1, &atlas)])
        .run(&c);
    // x = 0: texel position −0.25 → ¾ red (texel 0), ¼ blue (texel 1 wrapped).
    let left = [0.75, 0.0, 0.25, 1.0];
    // x = 3: texel position 1.25 → ¾ blue, ¼ red (texel 0 wrapped).
    let right = [0.25, 0.0, 0.75, 1.0];
    for (x, want) in [(0, left), (3, right), (4, left), (7, right)] {
        out.assert_px(x, 0, want, 2);
    }
    for x in 0..8 {
        assert_eq!(out.rgba8(x, 0)[1], 0, "pixel ({x}, 0): no green");
    }
}

/// `Sprite.uv`: an axis a repeating cutout spans whole (`[0, 1]`) or reaches past (a scrolling
/// `uv`) wraps over the whole source: the seam blends the source's last and first texels. A 2×1
/// red, blue source.
#[test]
fn a_smoothed_repeat_over_the_whole_source_wraps_its_seam() {
    let c = compositor();
    let src = opaque(&[RED, BLUE]);
    let whole = CompositeLayer {
        transform: [2.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        ..uv_repeat(sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0))
    };
    let out = Frame::new(8, 1, vec![whole])
        .textures(vec![tex(2, 1, &src)])
        .run(&c);
    out.assert_px(0, 0, [0.75, 0.0, 0.25, 1.0], 2); // texel position −0.25
    out.assert_px(3, 0, [0.25, 0.0, 0.75, 1.0], 2); // 1.25
    let scrolled = CompositeLayer {
        src_uv: [0.5, 0.0, 1.5, 1.0],
        ..uv_repeat(sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0))
    };
    let out = Frame::new(8, 1, vec![scrolled])
        .textures(vec![tex(2, 1, &src)])
        .run(&c);
    out.assert_px(0, 0, [0.375, 0.0, 0.625, 1.0], 2); // texel position 0.625
    out.assert_px(7, 0, [0.625, 0.0, 0.375, 1.0], 2); // 2.375: texel 2 = texel 0
}

/// `Sprite.uv`: a cutout with fractional edges samples the whole source texels covering it (as DOM
/// cuts whole covering px), and a cutout within one texel samples that texel. A 4×1 atlas red,
/// blue, green, white.
#[test]
fn a_smoothed_fractional_cutout_samples_its_covering_texels() {
    let c = compositor();
    let atlas = opaque(&[RED, BLUE, GREEN, WHITE]);
    // `[0.5, 1.5)` px: covered by texels 0 and 1; positions 0.5 … 1.5 blend red into blue.
    let l = CompositeLayer {
        src_uv: [0.125, 0.0, 0.375, 1.0],
        ..sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0)
    };
    let out = Frame::new(8, 1, vec![l])
        .textures(vec![tex(4, 1, &atlas)])
        .run(&c);
    out.assert_px(0, 0, [0.9375, 0.0, 0.0625, 1.0], 2); // position 0.5625
    out.assert_px(4, 0, [0.4375, 0.0, 0.5625, 1.0], 2); // position 1.0625
    out.assert_px(7, 0, [0.0625, 0.0, 0.9375, 1.0], 2); // 1.4375
    for x in 0..8 {
        assert_eq!(out.rgba8(x, 0)[1], 0, "pixel ({x}, 0): no green");
    }
    // `[2.2, 2.6)` px: within texel 2, all green.
    let narrow = CompositeLayer {
        src_uv: [0.55, 0.0, 0.65, 1.0],
        ..sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0)
    };
    let out = Frame::new(8, 1, vec![narrow])
        .textures(vec![tex(4, 1, &atlas)])
        .run(&c);
    for x in 0..8 {
        out.assert_px(x, 0, GREEN, 0);
    }
}

#[test]
fn sprite_color_carries_tint_and_opacity_and_keeps_the_color_valid() {
    let c = compositor();
    let texel = [200, 100, 50, 128];
    let full = [0.0, 0.0, 1.0, 1.0];
    let (tint, opacity) = ([0.5, 1.7, 1.0], 0.8);
    let color = [
        tint[0] * opacity,
        tint[1] * opacity,
        tint[2] * opacity,
        opacity,
    ];
    let l = CompositeLayer {
        color: color.map(|v| v as f32),
        ..nearest(sprite(full, 1, 1, 0))
    };
    let out = Frame::new(1, 1, vec![l])
        .textures(vec![tex(1, 1, &texel)])
        .run(&c);
    let p = premul8(texel);
    out.assert_px(0, 0, std::array::from_fn(|i| p[i] * color[i]), 1);
    // tint 1.7 on a light texel: rgb would exceed alpha; clamped to it.
    let light = [255, 255, 255, 128];
    let glint = CompositeLayer {
        color: [1.7, 1.7, 1.7, 1.0],
        ..nearest(sprite(full, 1, 1, 0))
    };
    let out = Frame::new(1, 1, vec![glint])
        .textures(vec![tex(1, 1, &light)])
        .run(&c);
    let a = 128.0 / 255.0;
    out.assert_px(0, 0, [a, a, a, a], 1);
}

#[test]
fn sprite_mask_is_sampled_in_the_untransformed_uv_of_dst_rect() {
    let c = compositor();
    let src = opaque(&[RED, GREEN]);
    let mask = [255, 255, 255, 255, 0, 0, 0, 64];
    let l = CompositeLayer {
        transform: [-1.0, 0.0, 0.0, 1.0, 1.0, 0.0], // flips the source, not the mask
        mask_tex_idx: 1,
        ..nearest(sprite([0.0, 0.0, 4.0, 1.0], 4, 1, 0))
    };
    let out = Frame::new(4, 1, vec![l])
        .textures(vec![tex(2, 1, &src), tex(2, 1, &mask)])
        .run(&c);
    out.assert_px(0, 0, GREEN, 0);
    out.assert_px(1, 0, GREEN, 0);
    out.assert_px(2, 0, scale(RED, 64.0 / 255.0), 1);
    out.assert_px(3, 0, scale(RED, 64.0 / 255.0), 1);
}

#[test]
fn sprite_blend_screen_uses_the_premultiplied_screen_formula() {
    let c = compositor();
    let backdrop = [0.5, 0.2, 0.0, 1.0];
    let gray = [128, 128, 128, 255];
    let half_red = [255, 0, 0, 128];
    let screen = |l: CompositeLayer| CompositeLayer {
        blend: CompositeLayer::BLEND_SCREEN,
        ..l
    };
    let f = Frame::new(
        4,
        1,
        vec![
            solid([0.0, 0.0, 2.0, 1.0], 4, 1, backdrop),
            screen(nearest(sprite([0.0, 0.0, 1.0, 1.0], 4, 1, 0))),
            screen(nearest(sprite([1.0, 0.0, 3.0, 1.0], 4, 1, 1))),
        ],
    )
    .textures(vec![tex(1, 1, &gray), tex(1, 1, &half_red)]);
    let out = f.run(&c);
    // co = cs + cb − cs·cb for every channel, alpha included.
    let scr = |s: Rgba, b: Rgba| -> Rgba { std::array::from_fn(|i| s[i] + b[i] - s[i] * b[i]) };
    out.assert_px(0, 0, scr(premul8(gray), backdrop), 1);
    out.assert_px(1, 0, scr(premul8(half_red), backdrop), 1);
    out.assert_px(2, 0, premul8(half_red), 1); // no backdrop: screen = the source
    out.assert_px(3, 0, CLEAR, 0);
}

/// A lone `screen` layer under a `Group` with opacity < 1 gets its own group (the native backend's
/// lowering), so it screens only the group's transparent accumulator and the group then goes
/// `source-over` the backdrop: it does not brighten the backdrop as the same layer with the opacity
/// folded into its color would.
#[test]
fn a_lone_screen_layer_in_a_group_does_not_blend_with_the_backdrop() {
    let c = compositor();
    let backdrop = [0.5, 0.5, 0.5, 1.0];
    let gray = [128, 128, 128, 255];
    let screen = |l: CompositeLayer| CompositeLayer {
        blend: CompositeLayer::BLEND_SCREEN,
        ..l
    };
    let layers = |group: u32, opacity: f32| {
        vec![
            solid([0.0, 0.0, 1.0, 1.0], 1, 1, backdrop),
            CompositeLayer {
                group,
                color: [opacity; 4],
                ..screen(nearest(sprite([0.0, 0.0, 1.0, 1.0], 1, 1, 0)))
            },
        ]
    };
    let mut grouped = Frame::new(1, 1, layers(1, 1.0)).textures(vec![tex(1, 1, &gray)]);
    grouped.groups = vec![LayerGroup {
        parent: 0,
        opacity: 0.5,
        blend: Blend::Normal,
        ..Default::default()
    }];
    // The group: screen over transparent = the source, × 0.5, then source-over the backdrop.
    let want = over(scale(premul8(gray), 0.5), backdrop);
    grouped.run(&c).assert_px(0, 0, want, 1);
    // Folded into the layer, the same opacity screens the backdrop: brighter (what the lowering avoids).
    let folded = Frame::new(1, 1, layers(0, 0.5))
        .textures(vec![tex(1, 1, &gray)])
        .run(&c);
    let src = scale(premul8(gray), 0.5);
    let screened: Rgba = std::array::from_fn(|i| src[i] + backdrop[i] - src[i] * backdrop[i]);
    folded.assert_px(0, 0, screened, 1);
    assert!(screened[0] - want[0] > 0.1, "{screened:?} vs {want:?}");
}

#[test]
fn sprite_uv_repeat_tiles_and_scrolls() {
    let c = compositor();
    let src = opaque(&[RED, BLUE]);
    let repeat = |l: CompositeLayer| CompositeLayer {
        flags: l.flags | CompositeLayer::FLAG_UV_REPEAT,
        ..l
    };
    let tiled = CompositeLayer {
        transform: [2.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        ..repeat(nearest(sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0)))
    };
    let out = Frame::new(8, 1, vec![tiled])
        .textures(vec![tex(2, 1, &src)])
        .run(&c);
    for (x, want) in [RED, RED, BLUE, BLUE, RED, RED, BLUE, BLUE]
        .into_iter()
        .enumerate()
    {
        out.assert_px(x as u32, 0, want, 0);
    }
    // Scrolling uv: src_uv shifted by half the image wraps around.
    let scrolled = CompositeLayer {
        src_uv: [0.5, 0.0, 1.5, 1.0],
        ..repeat(nearest(sprite([0.0, 0.0, 8.0, 1.0], 8, 1, 0)))
    };
    let out = Frame::new(8, 1, vec![scrolled])
        .textures(vec![tex(2, 1, &src)])
        .run(&c);
    for (x, want) in [BLUE, BLUE, BLUE, BLUE, RED, RED, RED, RED]
        .into_iter()
        .enumerate()
    {
        out.assert_px(x as u32, 0, want, 0);
    }
}

#[test]
fn groups_are_isolated_multiplied_once_and_nest() {
    let c = compositor();
    // Two overlapping opaque layers in one group of opacity 0.5: the top one hides the bottom
    // one inside the group, then the group is multiplied once (step 5).
    let mut f = Frame::new(
        4,
        1,
        vec![
            CompositeLayer {
                group: 1,
                ..solid([0.0, 0.0, 3.0, 1.0], 4, 1, RED)
            },
            CompositeLayer {
                group: 1,
                ..solid([1.0, 0.0, 4.0, 1.0], 4, 1, BLUE)
            },
        ],
    );
    f.groups = vec![LayerGroup {
        parent: 0,
        opacity: 0.5,
        blend: Blend::Normal,
        ..Default::default()
    }];
    let out = f.run(&c);
    out.assert_px(0, 0, scale(RED, 0.5), 1);
    out.assert_px(1, 0, scale(BLUE, 0.5), 1);
    out.assert_px(3, 0, scale(BLUE, 0.5), 1);

    // Nested: group 2 inside group 1, then group 1 again, then a layer outside both.
    let half_white = [0.5, 0.5, 0.5, 0.5];
    let mut f = Frame::new(
        4,
        1,
        vec![
            CompositeLayer {
                group: 1,
                ..solid([0.0, 0.0, 2.0, 1.0], 4, 1, RED)
            },
            CompositeLayer {
                group: 2,
                ..solid([1.0, 0.0, 3.0, 1.0], 4, 1, GREEN)
            },
            CompositeLayer {
                group: 1,
                ..solid([3.0, 0.0, 4.0, 1.0], 4, 1, BLUE)
            },
            solid([0.0, 0.0, 1.0, 1.0], 4, 1, half_white),
        ],
    );
    f.groups = vec![
        LayerGroup {
            parent: 0,
            opacity: 0.5,
            blend: Blend::Normal,
            ..Default::default()
        },
        LayerGroup {
            parent: 1,
            opacity: 0.5,
            blend: Blend::Normal,
            ..Default::default()
        },
    ];
    let out = f.run(&c);
    out.assert_px(0, 0, over(half_white, scale(RED, 0.5)), 1);
    out.assert_px(1, 0, scale(over(scale(GREEN, 0.5), RED), 0.5), 1);
    out.assert_px(2, 0, scale(scale(GREEN, 0.5), 0.5), 1);
    out.assert_px(3, 0, scale(BLUE, 0.5), 1);

    // Sibling groups 2 and 3 under group 1: two layers in group 2, the second `screen` (the
    // kernel's path for a layer in the innermost open group), then group 3 (group 2 closes, 3
    // opens), then group 1 again (group 3 closes).
    let half_green = [0.0, 0.5, 0.0, 0.5];
    let scr = |s: Rgba, b: Rgba| -> Rgba { std::array::from_fn(|i| s[i] + b[i] - s[i] * b[i]) };
    let mut f = Frame::new(
        4,
        1,
        vec![
            CompositeLayer {
                group: 2,
                ..solid([0.0, 0.0, 2.0, 1.0], 4, 1, RED)
            },
            CompositeLayer {
                group: 2,
                blend: CompositeLayer::BLEND_SCREEN,
                ..solid([1.0, 0.0, 3.0, 1.0], 4, 1, half_green)
            },
            CompositeLayer {
                group: 3,
                ..solid([2.0, 0.0, 4.0, 1.0], 4, 1, BLUE)
            },
            CompositeLayer {
                group: 1,
                ..solid([3.0, 0.0, 4.0, 1.0], 4, 1, half_white)
            },
        ],
    );
    f.groups = vec![
        LayerGroup {
            parent: 0,
            opacity: 0.5,
            blend: Blend::Normal,
            ..Default::default()
        },
        LayerGroup {
            parent: 1,
            opacity: 0.5,
            blend: Blend::Normal,
            ..Default::default()
        },
        LayerGroup {
            parent: 1,
            opacity: 0.8,
            blend: Blend::Normal,
            ..Default::default()
        },
    ];
    let out = f.run(&c);
    let g2 = [RED, scr(half_green, RED), half_green, CLEAR];
    let g3 = [CLEAR, CLEAR, BLUE, BLUE];
    for x in 0..4 {
        let mut g1 = over(scale(g3[x], 0.8), scale(g2[x], 0.5));
        if x == 3 {
            g1 = over(half_white, g1);
        }
        out.assert_px(x as u32, 0, scale(g1, 0.5), 1);
    }

    // `MAX_GROUP_DEPTH` (15) nested groups, two layers in the deepest, then a layer in group 7:
    // groups 15 to 8 close (group 8 of opacity 0.5), and group 1 (0.5) closes last.
    let mut f = Frame::new(
        4,
        1,
        vec![
            CompositeLayer {
                group: 15,
                ..solid([0.0, 0.0, 2.0, 1.0], 4, 1, RED)
            },
            CompositeLayer {
                group: 15,
                ..solid([1.0, 0.0, 3.0, 1.0], 4, 1, BLUE)
            },
            CompositeLayer {
                group: 7,
                ..solid([2.0, 0.0, 4.0, 1.0], 4, 1, GREEN)
            },
        ],
    );
    f.groups = (0..15)
        .map(|i| LayerGroup {
            parent: i,
            opacity: if i == 0 || i == 7 { 0.5 } else { 1.0 },
            blend: Blend::Normal,
            ..Default::default()
        })
        .collect();
    let out = f.run(&c);
    out.assert_px(0, 0, scale(RED, 0.25), 1);
    out.assert_px(1, 0, scale(BLUE, 0.25), 1);
    out.assert_px(2, 0, scale(GREEN, 0.5), 1);
    out.assert_px(3, 0, scale(GREEN, 0.5), 1);
}

#[test]
fn shots_apply_panel_transform_and_skip_rules() {
    let c = compositor();
    let n = 8;
    let shot_layers = vec![
        solid([0.0, 0.0, 8.0, 8.0], n, n, RED),
        CompositeLayer {
            shot_idx: 1,
            ..solid([0.0, 0.0, 4.0, 8.0], n, n, BLUE)
        },
    ];
    let mut f = Frame::new(n, n, shot_layers);
    let shot1 = PanelTransform {
        x: 0.25,
        y: 0.0,
        scale: 0.5,
        opacity: 0.5,
        isolated: true,
        blend: oxtrope_core::Blend::Normal,
    };
    f.shots = vec![PanelTransform::IDENTITY, shot1];
    let out = f.run(&c);
    // uv_s = (uv − 0.5 − (x, y)) / scale + 0.5; the blue layer covers uv_s.x < 0.5, inside
    // [0,1]² only for uv.x in [0.5, 0.75) and uv.y in [0.25, 0.75].
    for y in 0..n {
        for x in 0..n {
            let uv = ((f64::from(x) + 0.5) / 8.0, (f64::from(y) + 0.5) / 8.0);
            let s = ((uv.0 - 0.75) / 0.5 + 0.5, (uv.1 - 0.5) / 0.5 + 0.5);
            let inside = (0.0..=1.0).contains(&s.0) && (0.0..=1.0).contains(&s.1);
            let want = if inside && s.0 < 0.5 {
                over(scale(BLUE, 0.5), RED)
            } else {
                RED
            };
            out.assert_px(x, y, want, 1);
        }
    }
    // Skipped shots: scale ≤ 1e-6, opacity ≤ 0. Negative values, so that a kernel without the
    // skip would draw: a mirrored shot (scale −0.5), or a negative multiplier that shows over a
    // translucent shot 0 (opacity −0.5).
    let half_red = scale(RED, 0.5);
    let mut f = Frame::new(
        n,
        n,
        vec![
            solid([0.0, 0.0, 8.0, 8.0], n, n, half_red),
            CompositeLayer {
                shot_idx: 1,
                ..solid([0.0, 0.0, 8.0, 8.0], n, n, BLUE)
            },
        ],
    );
    for skipped in [
        PanelTransform {
            scale: -0.5,
            ..shot1
        },
        PanelTransform {
            opacity: -0.5,
            ..shot1
        },
    ] {
        f.shots = vec![PanelTransform::IDENTITY, skipped];
        let out = f.run(&c);
        for y in 0..n {
            for x in 0..n {
                out.assert_px(x, y, half_red, 1);
            }
        }
    }
}

/// Coverage of the clip rectangle at shot px `p`, 1 output px of AA: the distance to the rectangle
/// in shot px times the shot scale is the distance in output px.
fn clip_coverage(p: (f64, f64), clip: [f64; 4], shot_scale: f64) -> f64 {
    let (cx, cy) = ((clip[0] + clip[2]) / 2.0, (clip[1] + clip[3]) / 2.0);
    let (hx, hy) = ((clip[2] - clip[0]) / 2.0, (clip[3] - clip[1]) / 2.0);
    let (qx, qy) = ((p.0 - cx).abs() - hx, (p.1 - cy).abs() - hy);
    let d = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0);
    (0.5 - d * shot_scale).clamp(0.0, 1.0)
}

#[test]
fn rectangle_clip_with_fractional_edges_has_one_px_of_aa_and_moves_with_the_shot() {
    let c = compositor();
    let n = 16;
    // Every edge between pixel centres, at a different fraction.
    let clip = [2.3, 3.75, 12.6, 13.2];
    let layer = clipped(solid([0.0, 0.0, 16.0, 16.0], n, n, WHITE), 0, 1);
    let clips = vec![rect_clip(clip.map(|v| v as f32))];
    for shot in [
        PanelTransform::IDENTITY,
        PanelTransform {
            x: 0.1,
            y: -0.05,
            scale: 0.75,
            opacity: 1.0,
            isolated: true,
            blend: oxtrope_core::Blend::Normal,
        },
    ] {
        let mut f = Frame::new(n, n, vec![layer]).clips(clips.clone());
        f.shots = vec![shot];
        let out = f.run(&c);
        let mut partial = 0;
        for y in 0..n {
            for x in 0..n {
                let uv = ((f64::from(x) + 0.5) / 16.0, (f64::from(y) + 0.5) / 16.0);
                let s = (
                    (uv.0 - 0.5 - shot.x) / shot.scale + 0.5,
                    (uv.1 - 0.5 - shot.y) / shot.scale + 0.5,
                );
                let inside = (0.0..=1.0).contains(&s.0) && (0.0..=1.0).contains(&s.1);
                let cov = if inside {
                    clip_coverage((s.0 * 16.0, s.1 * 16.0), clip, shot.scale)
                } else {
                    0.0
                };
                if cov > 0.0 && cov < 1.0 {
                    partial += 1;
                }
                out.assert_px(x, y, scale(WHITE, cov), 1);
            }
        }
        assert!(partial > 8, "the clip edge has AA pixels: {partial}");
    }
    // The identity shot, fractional edges: a pixel centre 0.2 px inside the left edge has
    // coverage 0.7, 0.1 px inside the right edge 0.6, 0.25 px outside the top edge 0.25.
    let out = Frame::new(n, n, vec![layer]).clips(clips).run(&c);
    out.assert_px(2, 8, scale(WHITE, 0.7), 1);
    out.assert_px(12, 8, scale(WHITE, 0.6), 1);
    out.assert_px(8, 3, scale(WHITE, 0.25), 1);
    out.assert_px(8, 4, WHITE, 1);
}

// ---- Box space: mask, `repeat`, clips, and texture layers under any group matrix. The expected
// values are worked out by hand at chosen pixel centres (comments): the box position b = m⁻¹(pixel
// centre), the texel and mask texel under b, a clip's signed distance in output px.

const R2: f64 = std::f64::consts::SQRT_2;

/// `box_transform`: the mask is sampled in the layer's own box, which rotates, skews and mirrors
/// with its group, and the layer draws only inside the box (not in all of `dst_rect`).
#[test]
fn a_masked_sprite_is_masked_in_its_rotated_skewed_or_mirrored_box() {
    let c = compositor();
    let atlas = opaque(&[RED, GREEN, BLUE, WHITE]);
    let halves = [255, 255, 255, 255, 0, 0, 0, 0]; // left half opaque, right half transparent
    let masked = |l: CompositeLayer| CompositeLayer {
        mask_tex_idx: 1,
        ..nearest(l)
    };
    // Turned 90° about (8, 8): box (bx, by) → (12 − by, 4 + bx). Atlas texel (bx < 4, by < 4) = R.
    let m = mul(rotate_about(90.0, (8.0, 8.0)), translate(4.0, 4.0));
    let out = Frame::new(
        16,
        16,
        vec![masked(boxed(CompositeLayer::RGBA, m, (8.0, 8.0), 16, 16))],
    )
    .textures(vec![tex(2, 2, &atlas), tex(2, 1, &halves)])
    .run(&c);
    out.assert_px(10, 5, RED, 0); // b = (1.5, 1.5): R, mask opaque
    out.assert_px(5, 5, BLUE, 0); // b = (1.5, 6.5): B, mask opaque
    out.assert_px(5, 10, CLEAR, 0); // b = (6.5, 6.5): W, masked
    out.assert_px(10, 10, CLEAR, 0); // b = (6.5, 1.5): G, masked
    out.assert_px(2, 2, CLEAR, 0);
    // Turned 30°: b = R(−30°)(p − (8, 8)) + (4, 4).
    let m = mul(rotate_about(30.0, (8.0, 8.0)), translate(4.0, 4.0));
    let out = Frame::new(
        16,
        16,
        vec![masked(boxed(CompositeLayer::RGBA, m, (8.0, 8.0), 16, 16))],
    )
    .textures(vec![tex(2, 2, &atlas), tex(2, 1, &halves)])
    .run(&c);
    out.assert_px(7, 7, RED, 0); // b = (3.317, 3.817)
    out.assert_px(7, 8, BLUE, 0); // b = (3.817, 4.683)
    out.assert_px(8, 7, CLEAR, 0); // b = (4.183, 3.317): G, masked
    out.assert_px(8, 8, CLEAR, 0); // b = (4.683, 4.183): W, masked
    out.assert_px(4, 4, CLEAR, 0); // inside dst_rect, outside the box: b = (−0.78, 2.72)
    // skewX(45°) at (2, 6), a 8×4 box: by = y − 6, bx = x − 2 − by; mask alpha 255 | 64.
    let red_green = opaque(&[RED, GREEN]);
    let quarter = [255, 255, 255, 255, 255, 255, 255, 64];
    let m = [1.0, 0.0, 1.0, 1.0, 2.0, 6.0];
    let out = Frame::new(
        16,
        12,
        vec![masked(boxed(CompositeLayer::RGBA, m, (8.0, 4.0), 16, 12))],
    )
    .textures(vec![tex(2, 1, &red_green), tex(2, 1, &quarter)])
    .run(&c);
    let faint_green = scale(GREEN, 64.0 / 255.0);
    out.assert_px(6, 7, RED, 0); // b = (3, 1.5)
    out.assert_px(9, 7, faint_green, 1); // b = (6, 1.5)
    out.assert_px(12, 9, faint_green, 1); // b = (7, 3.5)
    out.assert_px(3, 9, CLEAR, 0); // b = (−2, 3.5): inside dst_rect, outside the box
    out.assert_px(13, 7, CLEAR, 0); // b = (10, 1.5)
    // Mirrored (scale(−1, 1)), a 8×1 box at x 0..8: bx = 8 − x.
    let m = [-1.0, 0.0, 0.0, 1.0, 8.0, 0.0];
    let out = Frame::new(
        8,
        1,
        vec![masked(boxed(CompositeLayer::RGBA, m, (8.0, 1.0), 8, 1))],
    )
    .textures(vec![tex(2, 1, &red_green), tex(2, 1, &quarter)])
    .run(&c);
    out.assert_px(6, 0, RED, 0); // bx = 1.5
    out.assert_px(4, 0, RED, 0); // bx = 3.5
    out.assert_px(3, 0, faint_green, 1); // bx = 4.5
    out.assert_px(1, 0, faint_green, 1); // bx = 6.5
}

/// `repeat` in a turned box: the tiles fill the box, not the axis-aligned `dst_rect` around it.
#[test]
fn a_repeating_sprite_tiles_its_rotated_box_only() {
    let c = compositor();
    let red_green = opaque(&[RED, GREEN]);
    // Turned 45° about (8, 8): b = ((x + y)/√2, (y − x)/√2) + (4, 4) for p − (8, 8) = (x, y);
    // `src_uv` [0, 2]: two tiles across the box, u = 2·bx/8 wrapped.
    let m = mul(rotate_about(45.0, (8.0, 8.0)), translate(4.0, 4.0));
    let l = boxed(CompositeLayer::RGBA, m, (8.0, 8.0), 16, 16);
    let l = CompositeLayer {
        src_uv: [0.0, 0.0, 2.0, 1.0],
        flags: l.flags | CompositeLayer::FLAG_UV_REPEAT | CompositeLayer::FLAG_NEAREST,
        ..l
    };
    let out = Frame::new(16, 16, vec![l])
        .textures(vec![tex(2, 1, &red_green)])
        .run(&c);
    out.assert_px(8, 8, RED, 0); // bx = 4.707: u = 1.177 → 0.177
    out.assert_px(10, 8, GREEN, 0); // bx = 6.121: u = 1.530 → 0.530
    out.assert_px(6, 8, GREEN, 0); // bx = 3.293: u = 0.823
    out.assert_px(3, 3, CLEAR, 0); // b = (−2.36, 4): a corner of dst_rect outside the box
    out.assert_px(12, 3, CLEAR, 0); // b = (4, −2.36)
}

/// A box turned 45° about (8, 8), 8×8: the clip and its coverage.
fn turned_square() -> M {
    mul(rotate_about(45.0, (8.0, 8.0)), translate(4.0, 4.0))
}

/// `CompositeClip`: a clip turned with its group clips a sprite to the turned box with 1 px of AA
/// in output px (the box px are output px here: a rotation keeps distances).
#[test]
fn a_sprite_under_a_rotated_clip_is_covered_by_the_turned_box() {
    let c = compositor();
    let white = [255u8; 4];
    let l = clipped(sprite([0.0, 0.0, 16.0, 16.0], 16, 16, 0), 0, 1);
    let out = Frame::new(16, 16, vec![l])
        .textures(vec![tex(1, 1, &white)])
        .clips(vec![box_clip(turned_square(), (8.0, 8.0), 0.0)])
        .run(&c);
    out.assert_px(8, 8, WHITE, 0);
    out.assert_px(3, 3, CLEAR, 0);
    // (5.5, 5.5): b = (4 − 2.5·√2, 4) = (0.464, 4), 0.464 px inside the edge bx = 0.
    out.assert_px(5, 5, scale(WHITE, 0.5 + 4.0 - 2.5 * R2), 1);
    // (4.5, 5.5): b = (4 − 3·√2, 4 + 0.5·√2) = (−0.243, 4.707), 0.243 px outside.
    out.assert_px(4, 5, scale(WHITE, 0.5 - (3.0 * R2 - 4.0)), 1);
}

/// `CompositeClip`: the AA distance is the box px distance over the length of its gradient in shot
/// px, a row of the clip transform. Under `scale(2, 1)` a box px is 2 output px across; under
/// `skewX(45°)` the left edge is the line x − y = 4.5 and a point is |x − y − 4.5| / √2 from it.
#[test]
fn a_clip_under_a_scale_or_a_skew_measures_its_aa_in_output_px() {
    let c = compositor();
    let white = [255u8; 4];
    let l = clipped(sprite([0.0, 0.0, 16.0, 16.0], 16, 16, 0), 0, 1);
    let run = |m: M, size: (f64, f64)| {
        Frame::new(16, 16, vec![l])
            .textures(vec![tex(1, 1, &white)])
            .clips(vec![box_clip(m, size, 0.0)])
            .run(&c)
    };
    // The box [0, 4] × [0, 8] at x 4.25..12.25, y 4..12.
    let wide = run(mul(translate(4.25, 4.0), scale_m(2.0, 1.0)), (4.0, 8.0));
    wide.assert_px(4, 8, scale(WHITE, 0.75), 1); // x 4.5: 0.25 output px inside
    wide.assert_px(12, 8, scale(WHITE, 0.25), 1); // x 12.5: 0.25 output px outside
    wide.assert_px(8, 8, WHITE, 0);
    // skewX(45°): (x, y) → (x + y + 4.5, y); the box [0, 8] × [0, 16].
    let skewed = run(
        mul(translate(4.5, 0.0), [1.0, 0.0, 1.0, 1.0, 0.0, 0.0]),
        (8.0, 16.0),
    );
    // (7.5, 3.5): x − y − 4.5 = −0.5, 0.354 px outside; (8.5, 3.5): 0.354 px inside.
    skewed.assert_px(7, 3, scale(WHITE, 0.5 - 0.5 / R2), 1);
    skewed.assert_px(8, 3, scale(WHITE, 0.5 + 0.5 / R2), 1);
    // The right edge x − y = 12.5: (15.5, 3.5) is 0.354 px inside.
    skewed.assert_px(15, 3, scale(WHITE, 0.5 + 0.5 / R2), 1);
    skewed.assert_px(10, 3, WHITE, 0);
}

/// `box_transform`: a turned box has 1 output px of AA on its edges, as a clip (the box is that of
/// the turned clip test, so the coverage is the same), and its fringe reaches past `dst_rect`. A
/// box whose edges stay axis-aligned (mirror, quarter turn) keeps hard edges (the masked-sprite
/// test).
#[test]
fn a_turned_box_has_antialiased_edges() {
    let c = compositor();
    let white = [255u8; 4];
    let l = boxed(CompositeLayer::RGBA, turned_square(), (8.0, 8.0), 16, 16);
    let out = Frame::new(16, 16, vec![l])
        .textures(vec![tex(1, 1, &white)])
        .run(&c);
    out.assert_px(8, 8, WHITE, 0);
    out.assert_px(3, 3, CLEAR, 0);
    // (5.5, 5.5): 0.464 px inside the edge; (4.5, 5.5): 0.243 px outside.
    out.assert_px(5, 5, scale(WHITE, 0.5 + 4.0 - 2.5 * R2), 1);
    out.assert_px(4, 5, scale(WHITE, 0.5 - (3.0 * R2 - 4.0)), 1);
    // A box turned 30° about (8, 8), moved so its top corner is 0.2 px below a pixel centre: that
    // centre lies above `dst_rect`, in the fringe. Its coverage is 0.5 − the larger of its
    // distances past the two edges through the corner (outward normals (sin 30°, −cos 30°) and
    // (−cos 30°, −sin 30°)).
    let turned = mul(rotate_about(30.0, (8.0, 8.0)), translate(4.0, 4.0));
    let corner = apply(turned, (0.0, 0.0));
    let m = mul(translate(0.0, corner.1.floor() + 0.7 - corner.1), turned);
    let corner = apply(m, (0.0, 0.0));
    let (px, py) = (corner.0.floor(), corner.1.floor());
    let (dx, dy) = (px + 0.5 - corner.0, py + 0.5 - corner.1);
    let (s, co) = 30f64.to_radians().sin_cos();
    let past = (s * dx - co * dy).max(-co * dx - s * dy);
    assert!(
        dy < 0.0 && past > 0.0,
        "above the corner, outside the box: {past}"
    );
    let out = Frame::new(
        16,
        16,
        vec![boxed(CompositeLayer::RGBA, m, (8.0, 8.0), 16, 16)],
    )
    .textures(vec![tex(1, 1, &white)])
    .run(&c);
    out.assert_px(
        px as u32,
        py as u32,
        scale(WHITE, (0.5 - past).clamp(0.0, 1.0)),
        1,
    );
    assert!(0.5 - past > 0.05, "the pixel is in the fringe: {past}");
}

/// Nested clips under different rotations each keep their own box, and their coverages multiply (no
/// intersection into one rectangle).
#[test]
fn nested_clips_under_different_rotations_multiply_their_coverages() {
    let c = compositor();
    let white = [255u8; 4];
    // The inner clip: an 8×8 box turned 90° about its centre (8.25, 8): its footprint is
    // [4.25, 12.25] × [4, 12], so its left edge is 0.25 px left of the centres of column 4.
    let inner = mul(
        mul(translate(8.25, 8.0), rotate_about(90.0, (0.0, 0.0))),
        translate(-4.0, -4.0),
    );
    let l = clipped(sprite([0.0, 0.0, 16.0, 16.0], 16, 16, 0), 0, 2);
    let out = Frame::new(16, 16, vec![l])
        .textures(vec![tex(1, 1, &white)])
        .clips(vec![
            box_clip(turned_square(), (8.0, 8.0), 0.0),
            box_clip(inner, (8.0, 8.0), 0.0),
        ])
        .run(&c);
    let outer_45 = 0.5 - (3.0 * R2 - 4.0); // (4.5, 5.5): 0.243 px outside the 45° box
    out.assert_px(4, 5, scale(WHITE, outer_45 * 0.75), 1); // × 0.25 px inside the inner box
    out.assert_px(4, 8, scale(WHITE, 0.75), 1); // (4.5, 8.5): 1.17 px inside the 45° box
    // (12.5, 8.5): 0.464 px inside the 45° box, 0.25 px outside the inner one.
    out.assert_px(12, 8, scale(WHITE, (0.5 + 4.0 - 2.5 * R2) * 0.25), 1);
    out.assert_px(8, 8, WHITE, 0);
    out.assert_px(2, 8, CLEAR, 0);
}

/// `Group.clip` radius: a rounded box turned 45°; the corner is round, the flat edges are those of
/// the square.
#[test]
fn a_rounded_clip_under_a_rotation_has_round_corners() {
    let c = compositor();
    let white = [255u8; 4];
    let l = clipped(sprite([0.0, 0.0, 16.0, 16.0], 16, 16, 0), 0, 1);
    let run = |radius: f64| {
        Frame::new(16, 16, vec![l])
            .textures(vec![tex(1, 1, &white)])
            .clips(vec![box_clip(turned_square(), (8.0, 8.0), radius)])
            .run(&c)
    };
    let round = run(3.0);
    // (8.5, 3.5): b = (4 − 2√2, 4 − 2.5·√2) = (1.172, 0.464), near the corner (0, 0): from the
    // corner circle's centre (3, 3) it is (−1.828, −2.536) away, 3.126 px, so 0.126 px outside
    // the radius 3.
    let d = (2.0 * R2 - 1.0).hypot(2.5 * R2 - 1.0) - 3.0;
    round.assert_px(8, 3, scale(WHITE, 0.5 - d), 1);
    // The square takes it: 0.464 px inside its top edge.
    run(0.0).assert_px(8, 3, scale(WHITE, 0.5 + 4.0 - 2.5 * R2), 1);
    // On a flat edge both agree: (5.5, 5.5) is 0.464 px inside the edge bx = 0.
    round.assert_px(5, 5, scale(WHITE, 0.5 + 4.0 - 2.5 * R2), 1);
    round.assert_px(8, 8, WHITE, 0);
    // A radius above half the side is clamped to it: a circle of radius 4 about (8, 8).
    let circle = run(10.0);
    circle.assert_px(
        8,
        3,
        scale(WHITE, (0.5 - (0.5f64.hypot(4.5) - 4.0)).max(0.0)),
        1,
    );
}

/// A texture layer (an `Rgba` layer here; `Stage3D` and `VideoYuv` take the same path) is drawn
/// through its box under any group matrix, mirrored and turned included; `transform` stays the
/// identity.
#[test]
fn a_texture_layer_follows_a_rotated_and_mirrored_box() {
    let c = compositor();
    let red_green = opaque(&[RED, GREEN]);
    // Mirrored, then turned 90° about (8, 8), an 8×4 box: (bx, by) → (10 − by, 12 − bx).
    let m = mul(
        mul(
            mul(translate(8.0, 8.0), rotate_about(90.0, (0.0, 0.0))),
            scale_m(-1.0, 1.0),
        ),
        translate(-4.0, -2.0),
    );
    let l = nearest(boxed(CompositeLayer::RGBA, m, (8.0, 4.0), 16, 16));
    assert_eq!(l.transform, CompositeLayer::IDENTITY);
    let out = Frame::new(16, 16, vec![l])
        .textures(vec![tex(2, 1, &red_green)])
        .run(&c);
    out.assert_px(8, 10, RED, 0); // b = (1.5, 1.5)
    out.assert_px(8, 5, GREEN, 0); // b = (6.5, 1.5)
    out.assert_px(5, 8, CLEAR, 0);
    out.assert_px(10, 8, CLEAR, 0);
    // Turned only: (bx, by) → (10 − by, 4 + bx), so the red half is on top.
    let turned = mul(
        mul(translate(8.0, 8.0), rotate_about(90.0, (0.0, 0.0))),
        translate(-4.0, -2.0),
    );
    let out = Frame::new(
        16,
        16,
        vec![nearest(boxed(
            CompositeLayer::RGBA,
            turned,
            (8.0, 4.0),
            16,
            16,
        ))],
    )
    .textures(vec![tex(2, 1, &red_green)])
    .run(&c);
    out.assert_px(8, 5, RED, 0);
    out.assert_px(8, 10, GREEN, 0);
}

/// A clip stack has no depth limit (a full-frame clip 40 deep leaves the layer as it is); a range
/// past the frame's clips or a bad clip reaches the kernel only if `submit_packet` failed to refuse
/// it: code 6.
#[test]
fn clip_stacks_past_their_bounds_are_code_6() {
    let c = compositor();
    let target = OutputTarget::Bgra8 {
        premultiplied: true,
    };
    let full = rect_clip([0.0, 0.0, 1.0, 1.0]);
    let red = solid([0.0, 0.0, 1.0, 1.0], 1, 1, RED);
    Frame::new(1, 1, vec![clipped(red, 0, 40)])
        .clips(vec![full; 40])
        .run(&c)
        .assert_px(0, 0, RED, 1);
    for (layer, clips) in [
        (clipped(red, 1, 1), vec![full]),
        (
            red,
            vec![CompositeClip {
                radius: -1.0,
                ..full
            }],
        ),
        (
            CompositeLayer {
                box_transform: [f32::NAN, 0.0, 0.0, 1.0, 0.0, 0.0],
                ..red
            },
            vec![],
        ),
    ] {
        let err = Frame::new(1, 1, vec![layer])
            .clips(clips)
            .try_run(&c, target)
            .err()
            .expect("refused");
        assert_eq!(err.exit_code(), 6, "{err}");
    }
}

#[test]
fn kinds_and_targets_not_built_are_code_2_and_broken_invariants_code_6() {
    let c = compositor();
    let target = OutputTarget::Bgra8 {
        premultiplied: true,
    };
    // A VideoYuv layer without its clip frame (the video checks: video_tests.rs).
    let l = base(CompositeLayer::VIDEO_YUV, [0.0, 0.0, 1.0, 1.0], 1, 1);
    let err = Frame::new(1, 1, vec![l])
        .try_run(&c, target)
        .err()
        .expect("refused");
    assert_eq!(err.exit_code(), 6, "{err}");
    // A Stage3D layer without its stage frame (the stage checks: stage_tests.rs).
    let l = base(CompositeLayer::STAGE_3D, [0.0, 0.0, 1.0, 1.0], 1, 1);
    let err = Frame::new(1, 1, vec![l])
        .try_run(&c, target)
        .err()
        .expect("refused");
    assert_eq!(err.exit_code(), 6, "{err}");
    // NV12 and P010 are written only into a pool buffer (`composite_to`, nv12_tests.rs), so the
    // read-back entry refuses them as an invariant.
    for video in [
        OutputTarget::Nv12Bt709VideoRange,
        OutputTarget::P010Bt709VideoRange,
    ] {
        let err = Frame::new(2, 2, vec![])
            .try_run(&c, video)
            .err()
            .expect("refused");
        assert_eq!(err.exit_code(), 6, "{err}");
    }
    // A texture index out of range, and a group whose layers are not adjacent.
    let l = sprite([0.0, 0.0, 1.0, 1.0], 1, 1, 0);
    let err = Frame::new(1, 1, vec![l])
        .try_run(&c, target)
        .err()
        .expect("refused");
    assert_eq!(err.exit_code(), 6, "{err}");
    let g = |l: CompositeLayer| CompositeLayer { group: 1, ..l };
    let mut f = Frame::new(
        1,
        1,
        vec![
            g(solid([0.0, 0.0, 1.0, 1.0], 1, 1, RED)),
            solid([0.0, 0.0, 1.0, 1.0], 1, 1, RED),
            g(solid([0.0, 0.0, 1.0, 1.0], 1, 1, RED)),
        ],
    );
    f.groups = vec![LayerGroup {
        parent: 0,
        opacity: 0.5,
        blend: Blend::Normal,
        ..Default::default()
    }];
    let err = f.try_run(&c, target).err().expect("refused");
    assert_eq!(err.exit_code(), 6, "{err}");
}

#[test]
fn degenerate_or_non_finite_numbers_are_code_6() {
    let c = compositor();
    let target = OutputTarget::Bgra8 {
        premultiplied: true,
    };
    let ok = solid([0.0, 0.0, 1.0, 1.0], 1, 1, RED);
    let layers = [
        CompositeLayer {
            dst_rect: [0.5, 0.0, 0.5, 1.0],
            ..ok
        },
        CompositeLayer {
            dst_rect: [0.0, 1.0, 1.0, 0.0],
            ..ok
        },
        CompositeLayer {
            dst_rect: [f32::NAN, 0.0, 1.0, 1.0],
            ..ok
        },
        CompositeLayer {
            dst_rect: [0.0, 0.0, f32::INFINITY, 1.0],
            ..ok
        },
        CompositeLayer {
            color: [1.0, 0.0, 0.0, 1.5],
            ..ok
        },
        CompositeLayer {
            color: [0.0, 0.0, 0.0, f32::NAN],
            ..ok
        },
        CompositeLayer {
            color: [0.8, 0.0, 0.0, 0.5], // a solid's rgb above its alpha
            ..ok
        },
        CompositeLayer {
            color: [-0.1, 0.0, 0.0, 1.0],
            ..ok
        },
        CompositeLayer {
            transform: [f32::NAN, 0.0, 0.0, 1.0, 0.0, 0.0],
            ..ok
        },
    ];
    for l in layers {
        let err = Frame::new(1, 1, vec![l]).try_run(&c, target).err();
        let err = err.unwrap_or_else(|| panic!("refused: {l:?}"));
        assert_eq!(err.exit_code(), 6, "{err}");
    }
    for shot in [
        PanelTransform {
            opacity: 1.5,
            ..PanelTransform::IDENTITY
        },
        PanelTransform {
            scale: f64::NAN,
            ..PanelTransform::IDENTITY
        },
        PanelTransform {
            x: f64::INFINITY,
            ..PanelTransform::IDENTITY
        },
    ] {
        let mut f = Frame::new(1, 1, vec![ok]);
        f.shots = vec![shot];
        let err = f.try_run(&c, target).err().expect("refused");
        assert_eq!(err.exit_code(), 6, "{shot:?}: {err}");
    }
    for opacity in [-0.1, 1.1, f64::NAN] {
        let mut f = Frame::new(1, 1, vec![CompositeLayer { group: 1, ..ok }]);
        f.groups = vec![LayerGroup {
            parent: 0,
            opacity,
            blend: Blend::Normal,
            ..Default::default()
        }];
        let err = f.try_run(&c, target).err().expect("refused");
        assert_eq!(err.exit_code(), 6, "group opacity {opacity}: {err}");
    }
    // A sprite's color multiplier may exceed 1 (tint): accepted.
    let px = [255, 255, 255, 255];
    let tinted = CompositeLayer {
        color: [1.7, 1.7, 1.7, 1.0],
        ..sprite([0.0, 0.0, 1.0, 1.0], 1, 1, 0)
    };
    let out = Frame::new(1, 1, vec![tinted])
        .textures(vec![tex(1, 1, &px)])
        .run(&c);
    out.assert_px(0, 0, WHITE, 0);
}

/// `MAX_GROUP_DEPTH` (15) nested groups composite; 16 reach the kernel only if `submit_packet`
/// failed to refuse them (code 1 there), so the kernel refuses them as a broken invariant: code 6.
#[test]
fn groups_nest_up_to_max_group_depth() {
    let c = compositor();
    let nested = |depth: u32| {
        let mut f = Frame::new(
            1,
            1,
            vec![CompositeLayer {
                group: depth,
                ..solid([0.0, 0.0, 1.0, 1.0], 1, 1, RED)
            }],
        );
        f.groups = (0..depth)
            .map(|i| LayerGroup {
                parent: i,
                opacity: if i == 0 { 0.5 } else { 1.0 },
                blend: Blend::Normal,
                ..Default::default()
            })
            .collect();
        f
    };
    nested(15).run(&c).assert_px(0, 0, scale(RED, 0.5), 1);
    let err = nested(16)
        .try_run(
            &c,
            OutputTarget::Bgra8 {
                premultiplied: true,
            },
        )
        .err()
        .expect("16 nested groups are refused");
    assert_eq!(err.exit_code(), 6, "{err}");
}

/// An SVG raster whose width needs padding to the device's row alignment, drawn with `src_uv.z = w /
/// padded_w`, fills its layer up to the last column and the zero columns never show.
#[test]
fn an_svg_raster_with_padded_rows_draws_as_an_rgba_layer() {
    use crate::fonts::{FontRegistry, FontWarnings};
    use crate::raster::{FontContext, RasterCache, SvgLayer};
    let c = compositor();
    let align = c.raster_row_alignment().unwrap();
    assert!(align >= 4 && align.is_multiple_of(4), "{align}");
    let cache = RasterCache::new(align).unwrap();
    let lib = FontRegistry::new(Vec::new()).library();
    let warnings = FontWarnings::default();
    let images = std::collections::HashMap::new();
    // One px wider than a multiple of the alignment, so the rows are padded.
    let w = (align / 4) as u32 * 3 + 1;
    let h = 5;
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"><rect width="{w}" height="{h}" fill="rgb(0,0,255)" fill-opacity="0.5"/></svg>"#
    );
    let r = cache
        .rasterize(
            &SvgLayer {
                svg: svg.as_bytes(),
                width: w,
                height: h,
                path: "Scene > Svg[0]",
                images: &images,
                ctx: oxtrope_core::ErrorContext::default(),
            },
            &FontContext {
                lib: &lib,
                warnings: &warnings,
                composition: "Raster",
            },
        )
        .unwrap()
        .raster
        .unwrap();
    assert!(r.padded_width() > w);
    let out_w = w + 2;
    let layer = CompositeLayer {
        src_uv: r.src_uv(),
        ..sprite([0.0, 0.0, w as f32, h as f32], out_w, h, 0)
    };
    let out = Frame::new(
        out_w,
        h,
        vec![
            solid([0.0, 0.0, out_w as f32, h as f32], out_w, h, RED),
            layer,
        ],
    )
    .textures(vec![r.texture()])
    .run(&c);
    let half_blue = premul8([0, 0, 255, 128]);
    for y in 0..h {
        for x in [0, w / 2, w - 1] {
            out.assert_px(x, y, over(half_blue, RED), 1);
        }
        out.assert_px(w, y, RED, 0);
    }
}

/// An `Svg` raster is drawn on its own pages, without a copy: the texture's buffer is the raster's memory, the
/// buffer holds the pages (one more `Arc`) until Metal frees it, and the frame equals the same pixels uploaded by
/// copy.
#[test]
fn an_svg_raster_is_drawn_on_its_pages_without_a_copy() {
    use crate::fonts::{FontRegistry, FontWarnings};
    use crate::raster::{FontContext, RasterCache, SvgLayer};
    use objc2_metal::{MTLBuffer, MTLTexture};
    let c = compositor();
    let align = c.raster_row_alignment().unwrap();
    let cache = RasterCache::new(align).unwrap();
    let lib = FontRegistry::new(Vec::new()).library();
    let warnings = FontWarnings::default();
    let images = std::collections::HashMap::new();
    let (w, h) = (37u32, 21u32);
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}"><circle cx="18" cy="10" r="9" fill="rgb(0,128,255)" fill-opacity="0.7"/></svg>"#
    );
    let r = cache
        .rasterize(
            &SvgLayer {
                svg: svg.as_bytes(),
                width: w,
                height: h,
                path: "Scene > Svg[0]",
                images: &images,
                ctx: oxtrope_core::ErrorContext::default(),
            },
            &FontContext {
                lib: &lib,
                warnings: &warnings,
                composition: "Raster",
            },
        )
        .unwrap()
        .raster
        .unwrap();
    let t = r.texture();
    let pages = t.pages.expect("a raster is on pages");
    assert_eq!(pages.whole().as_ptr() as usize % crate::pages::PAGE_SIZE, 0);
    let held = std::sync::Arc::strong_count(pages);
    let texture = super::page_texture(c.device.device(), &t, pages, align).unwrap();
    let buffer = texture.buffer().expect("a texture on a buffer");
    assert_eq!(
        buffer.contents().as_ptr().cast::<u8>().cast_const(),
        r.pixels().as_ptr(),
        "the GPU reads the raster's own memory"
    );
    assert_eq!(
        std::sync::Arc::strong_count(pages),
        held + 1,
        "the buffer holds the pages"
    );
    drop((buffer, texture));
    assert_eq!(
        std::sync::Arc::strong_count(pages),
        held,
        "freed with the buffer"
    );
    // The same frame from the pages and from a copy of the pixels.
    let layer = CompositeLayer {
        src_uv: r.src_uv(),
        ..sprite([2.0, 1.0, 2.0 + w as f32, 1.0 + h as f32], w + 4, h + 2, 0)
    };
    let frame = |t: TexturePixels<'_>| {
        Frame::new(
            w + 4,
            h + 2,
            vec![
                solid(
                    [0.0, 0.0, (w + 4) as f32, (h + 2) as f32],
                    w + 4,
                    h + 2,
                    RED,
                ),
                layer,
            ],
        )
        .textures(vec![t])
        .run(&c)
        .bgra
    };
    let copied = TexturePixels { pages: None, ..t };
    let first = frame(t);
    assert_eq!(first, frame(copied));
    // One texture per raster, kept across frames while the raster lives, then released at the
    // end of the next frame with its pages (a fixed release time).
    let kept = |c: &Compositor| c.page_textures.lock().unwrap().len();
    assert_eq!(kept(&c), 1);
    assert_eq!(
        std::sync::Arc::strong_count(pages),
        held + 2,
        "kept: its own Arc and the buffer's"
    );
    assert_eq!(frame(t), first);
    assert_eq!(kept(&c), 1, "a hit draws the kept texture");
    let weak = std::sync::Arc::downgrade(pages);
    drop((r, cache));
    assert_eq!(kept(&c), 1, "nothing ran since");
    Frame::new(4, 4, vec![solid([0.0, 0.0, 4.0, 4.0], 4, 4, RED)]).run(&c);
    assert_eq!(
        kept(&c),
        0,
        "the raster went: its texture goes at the frame's end"
    );
    assert!(weak.upgrade().is_none(), "and its pages with it");
}

/// Every kernel feature in one frame: two shots, nested groups, a clip, `nearest`,
/// a transform, a mask, `screen`, `uv_repeat`, a straight-alpha write.
fn full_scene(c: &Compositor, w: u32, h: u32) {
    let out = with_full_scene(w, h, |f| f.run_straight(c));
    out.assert_px(0, 0, [0.1, 0.1, 0.1, 1.0], 1);
}

/// Runs `run` on the frame of [`full_scene`]: every layer kind but `Stage3D`, groups, clips, two
/// shots, AA boxes, a mask and a screen blend.
pub(super) fn with_full_scene<R>(w: u32, h: u32, run: impl FnOnce(&Frame<'_>) -> R) -> R {
    let (wf, hf) = (w as f32, h as f32);
    let atlas = opaque(&[RED, GREEN, BLUE, WHITE]);
    let mask: Vec<u8> = (0..16u32 * 16)
        .flat_map(|i| [255, 255, 255, (i % 256) as u8])
        .collect();
    let glint = [128, 64, 200, 255, 30, 90, 160, 128];
    let mut f = Frame::new(
        w,
        h,
        vec![
            solid([0.0, 0.0, wf, hf], w, h, [0.1, 0.1, 0.1, 1.0]),
            CompositeLayer {
                group: 1,
                ..clipped(
                    solid([0.0, 0.0, wf, hf * 0.5], w, h, [0.0, 0.3, 0.6, 0.6]),
                    0,
                    2,
                )
            },
            CompositeLayer {
                group: 2,
                transform: [0.866, 0.5, -0.5, 0.866, 0.3, -0.2],
                ..nearest(sprite([wf * 0.2, hf * 0.2, wf * 0.6, hf * 0.6], w, h, 0))
            },
            // A masked sprite box skewed and turned, under the turned rounded clip.
            CompositeLayer {
                group: 2,
                tex_idx_0: 0,
                mask_tex_idx: 1,
                ..clipped(
                    boxed(
                        CompositeLayer::RGBA,
                        mul(
                            rotate_about(-20.0, (f64::from(w) / 2.0, f64::from(h) / 2.0)),
                            [1.0, 0.0, 0.3, 1.0, f64::from(w) * 0.3, f64::from(h) * 0.3],
                        ),
                        (f64::from(w) * 0.3, f64::from(h) * 0.2),
                        w,
                        h,
                    ),
                    1,
                    1,
                )
            },
            CompositeLayer {
                group: 1,
                src_uv: [0.25, 0.0, 1.25, 1.0],
                transform: [3.0, 0.0, -0.4, 3.0, 0.0, 0.0],
                mask_tex_idx: 1,
                blend: CompositeLayer::BLEND_SCREEN,
                color: [1.7, 1.7, 1.7, 1.0],
                flags: CompositeLayer::FLAG_UV_REPEAT,
                ..sprite([wf * 0.3, hf * 0.3, wf * 0.7, hf * 0.7], w, h, 2)
            },
            CompositeLayer {
                shot_idx: 1,
                ..solid([0.0, 0.0, wf, hf], w, h, [0.4, 0.0, 0.0, 0.5])
            },
        ],
    )
    .textures(vec![
        tex(2, 2, &atlas),
        tex(16, 16, &mask),
        tex(2, 1, &glint),
    ])
    .clips(vec![
        rect_clip([wf * 0.1, hf * 0.1, wf * 0.9, hf * 0.9]),
        // A rounded box turned 30° about the frame center.
        CompositeClip {
            transform: affine_f32(invert(mul(
                rotate_about(30.0, (f64::from(w) / 2.0, f64::from(h) / 2.0)),
                translate(f64::from(w) * 0.2, f64::from(h) * 0.2),
            ))),
            size: [wf * 0.6, hf * 0.6],
            radius: wf * 0.05,
            w: CompositeLayer::W_AFFINE,
        },
    ]);
    f.groups = vec![
        LayerGroup {
            parent: 0,
            opacity: 0.8,
            blend: Blend::Normal,
            ..Default::default()
        },
        LayerGroup {
            parent: 1,
            opacity: 0.5,
            blend: Blend::Normal,
            ..Default::default()
        },
    ];
    f.shots = vec![
        PanelTransform::IDENTITY,
        PanelTransform {
            x: 0.2,
            y: 0.1,
            scale: 0.4,
            opacity: 0.7,
            isolated: true,
            blend: oxtrope_core::Blend::Normal,
        },
    ];
    run(&f)
}

/// The frame goes straight into a buffer of the output pool through a `CVMetalTextureCache`
/// texture; its rows (64-byte aligned, read from the buffer) hold the same pixels as the read-back
/// entry.
#[test]
fn composite_to_writes_a_pool_buffer() {
    use crate::OutputPool;
    use oxtrope_core::PipelineConfig;
    let c = compositor();
    // 1400 px: BGRA rows of 5600 B padded to 5632.
    let (w, h) = (1400, 3);
    let f = Frame::new(
        w,
        h,
        vec![
            solid([0.0, 0.0, 700.0, 3.0], w, h, RED),
            solid([700.0, 1.0, 1400.0, 2.0], w, h, scale(BLUE, 0.5)),
        ],
    );
    let want = f.run_straight(&c);
    let pool = OutputPool::new(
        w,
        h,
        OutputTarget::Bgra8 {
            premultiplied: false,
        },
        &PipelineConfig::STILL,
    )
    .unwrap();
    let out = pool.get().unwrap();
    let input = CompositeInput {
        shots: &f.shots,
        groups: &f.groups,
        filters: &[],
        layers: &f.layers,
        clips: &f.clips,
        textures: &f.textures,
        stages: &[],
        videos: &[],
    };
    c.composite_to(
        &input,
        OutputTarget::Bgra8 {
            premultiplied: false,
        },
        &out,
        super::TEST_GPU_WAIT,
    )
    .unwrap();
    let mapped = out.map_read().unwrap();
    let [plane] = mapped.planes() else {
        panic!("one plane")
    };
    assert!(
        plane.stride >= w as usize * 4 && plane.stride % 64 == 0,
        "{}",
        plane.stride
    );
    let got: Vec<u8> = plane.rows().flatten().copied().collect();
    assert_eq!(got, want.bgra);
    drop(mapped);
    // The pool hands out at most `pool_max_buffers` (2) at once: a third is code 6.
    let second = pool.get().unwrap();
    assert_eq!(pool.get().unwrap_err().exit_code(), 6);
    drop((out, second));
    assert!(pool.get().is_ok());
}

/// Runs in a child process under the Metal validation layers.
#[test]
#[ignore = "run by metal_validation_reports_no_messages in a child process"]
fn validation_child() {
    let c = compositor();
    for (w, h) in [(1080, 1920), (1080, 1080)] {
        full_scene(&c, w, h);
    }
    // A frame without clips, groups or textures: every buffer the kernel binds still holds one
    // element of its type.
    let (w, h) = (64, 32);
    Frame::new(w, h, vec![solid([0.0, 0.0, 64.0, 32.0], w, h, RED)]).run(&c);
    // A graded stage frame, with its GPU wait for `ready`.
    super::stage_tests::validation_scene(&c);
    // The NV12 kernel into a `420v` pool buffer, even and odd sizes.
    super::nv12_tests::validation_scene(&c);
    // Frames of hundreds of layers over many tiles, both kernels, culled and not.
    super::tile_tests::validation_scene(&c);
    // Every blend mode on layers and groups, with panels outside a `<Shot>`.
    super::blend_tests::validation_scene(&c);
}

/// 0 Metal Validation errors for 1080×1920 and 1080×1080.
#[test]
fn metal_validation_reports_no_messages() {
    let out = std::process::Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--exact",
            "macos::tests::validation_child",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("MTL_DEBUG_LAYER", "1")
        .env("MTL_SHADER_VALIDATION", "1")
        // Without it shader validation logs only to the unified log, not to the process.
        .env("MTL_SHADER_VALIDATION_REPORT_TO_STDERR", "1")
        .output()
        .expect("the child runs");
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(out.status.success(), "child failed: {text}");
    assert!(
        text.contains("test macos::tests::validation_child ... ok"),
        "{text}"
    );
    // Metal logs these two lines when the layers are on.
    for on in [
        "Metal API Validation Enabled",
        "Metal GPU Validation Enabled",
    ] {
        assert!(text.contains(on), "missing `{on}`: {text}");
    }
    // Any other line that mentions validation, an assertion or an error is a message.
    let messages: Vec<&str> = text
        .lines()
        .filter(|l| !l.contains("Validation Enabled") && !l.contains("validation_child"))
        .filter(|l| {
            let l = l.to_lowercase();
            ["validation", "assert", "invalid", "error", "fault"]
                .iter()
                .any(|n| l.contains(n))
        })
        .collect();
    assert!(messages.is_empty(), "Metal reported: {messages:#?}\n{text}");
}

/// `gpu_wait_ms`: a frame the GPU does not complete within the limit is code 3. A 4096×4096 pass
/// cannot complete in zero time after `commit`.
#[test]
fn a_frame_past_the_gpu_wait_limit_is_code_3() {
    use crate::OutputPool;
    use oxtrope_core::PipelineConfig;
    let c = compositor();
    let (w, h) = (4096, 4096);
    let layers = (0..16u32)
        .map(|i| {
            solid(
                [0.0, 0.0, 4096.0, 4096.0],
                w,
                h,
                scale(BLUE, 0.05 * f64::from(i + 1)),
            )
        })
        .collect();
    let f = Frame::new(w, h, layers);
    let pool = OutputPool::new(
        w,
        h,
        OutputTarget::Bgra8 {
            premultiplied: false,
        },
        &PipelineConfig::STILL,
    )
    .unwrap();
    let out = pool.get().unwrap();
    let input = CompositeInput {
        shots: &f.shots,
        groups: &f.groups,
        filters: &[],
        layers: &f.layers,
        clips: &f.clips,
        textures: &f.textures,
        stages: &[],
        videos: &[],
    };
    let e = c
        .composite_to(
            &input,
            OutputTarget::Bgra8 {
                premultiplied: false,
            },
            &out,
            std::time::Duration::ZERO,
        )
        .unwrap_err();
    assert_eq!(e.exit_code(), 3, "{e}");
    assert!(e.to_string().contains("within 0 ms"), "{e}");
}

/// The kernel time of a 1920×1080 frame with a few layers (run by hand: `cargo test -p
/// oxtrope-compositor --release kernel_time -- --ignored --nocapture`): the median GPU time of
/// the command buffer over 100 frames after 50 to warm up; last, the second frame without the tile
/// culling (`CULL` false).
#[test]
#[ignore = "a measurement, run by hand"]
#[allow(clippy::print_stdout)] // the measurement is its output
fn kernel_time_1080p() {
    let c = compositor();
    let (w, h) = (1920u32, 1080u32);
    let (wf, hf) = (w as f32, h as f32);
    let atlas: Vec<u8> = (0..64u32 * 64)
        .flat_map(|i| [(i % 251) as u8, (i % 13 * 19) as u8, 200, 255])
        .collect();
    let mask: Vec<u8> = (0..64u32 * 64)
        .flat_map(|i| [255, 255, 255, (i % 256) as u8])
        .collect();
    let mut f = Frame::new(
        w,
        h,
        vec![
            solid([0.0, 0.0, wf, hf], w, h, [0.1, 0.1, 0.1, 1.0]),
            clipped(sprite([0.0, 0.0, wf, hf], w, h, 0), 0, 1),
            CompositeLayer {
                transform: [0.866, 0.5, -0.5, 0.866, 0.3, -0.2],
                ..nearest(sprite([wf * 0.2, hf * 0.2, wf * 0.8, hf * 0.8], w, h, 0))
            },
            CompositeLayer {
                group: 1,
                transform: [3.0, 0.0, -0.4, 3.0, 0.0, 0.0],
                mask_tex_idx: 1,
                blend: CompositeLayer::BLEND_SCREEN,
                flags: CompositeLayer::FLAG_UV_REPEAT,
                ..sprite([wf * 0.1, hf * 0.1, wf * 0.9, hf * 0.9], w, h, 0)
            },
            CompositeLayer {
                group: 1,
                ..clipped(solid([0.0, 0.0, wf, hf], w, h, [0.0, 0.2, 0.4, 0.5]), 1, 1)
            },
        ],
    )
    .textures(vec![tex(64, 64, &atlas), tex(64, 64, &mask)])
    .clips(vec![
        rect_clip([100.0, 100.0, wf - 100.0, hf - 100.0]),
        rect_clip([300.0, 200.0, wf - 300.0, hf - 200.0]),
    ]);
    f.groups = vec![LayerGroup {
        parent: 0,
        opacity: 0.7,
        blend: Blend::Normal,
        ..Default::default()
    }];
    let measure = |f: &Frame<'_>, what: &str| {
        let mut times: Vec<f64> = (0..150)
            .map(|_| {
                f.run(&c);
                f64::from_bits(
                    c.last_gpu_seconds
                        .load(std::sync::atomic::Ordering::Relaxed),
                ) * 1e3
            })
            .skip(50)
            .collect();
        times.sort_by(f64::total_cmp);
        println!(
            "kernel_time_1080p {what}: median {:.3} ms, min {:.3} ms, max {:.3} ms over {} frames",
            times[times.len() / 2],
            times[0],
            times[times.len() - 1],
            times.len()
        );
    };
    measure(&f, "axis-aligned");
    // Box space: the masked repeat sprite's box turned (with its AA edges, so the frame takes
    // the AA pipeline), both clips turned and rounded, the second clip stack two deep.
    let center = (f64::from(w) / 2.0, f64::from(h) / 2.0);
    f.layers[3] = CompositeLayer {
        group: 1,
        transform: [3.0, 0.0, -0.4, 3.0, 0.0, 0.0],
        mask_tex_idx: 1,
        blend: CompositeLayer::BLEND_SCREEN,
        flags: CompositeLayer::FLAG_UV_REPEAT | CompositeLayer::FLAG_BOX_AA,
        ..boxed(
            CompositeLayer::RGBA,
            mul(
                rotate_about(25.0, center),
                translate(f64::from(w) * 0.1, f64::from(h) * 0.1),
            ),
            (f64::from(w) * 0.8, f64::from(h) * 0.8),
            w,
            h,
        )
    };
    f.layers[4].clip_count = 2;
    f.clips = vec![
        box_clip(
            mul(rotate_about(10.0, center), translate(100.0, 100.0)),
            (f64::from(w) - 200.0, f64::from(h) - 200.0),
            40.0,
        ),
        box_clip(
            mul(rotate_about(-15.0, center), translate(300.0, 200.0)),
            (f64::from(w) - 600.0, f64::from(h) - 400.0),
            60.0,
        ),
        box_clip(
            mul(rotate_about(30.0, center), translate(200.0, 150.0)),
            (f64::from(w) - 400.0, f64::from(h) - 300.0),
            20.0,
        ),
    ];
    measure(&f, "rotated boxes and rounded clips");
    // The same frame with every layer at every pixel: what the tile culling costs a frame of few
    // layers, which it cannot spare work.
    c.unculled.store(true, std::sync::atomic::Ordering::Relaxed);
    measure(
        &f,
        "rotated boxes and rounded clips, culling off (the tests' reference)",
    );
    c.unculled
        .store(false, std::sync::atomic::Ordering::Relaxed);
}
