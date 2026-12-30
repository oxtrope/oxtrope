//! The compositor kernel under a projective (3×3) box and clip: each pixel takes its own inverse map
//! (perspective-correct sampling), nothing is drawn where the plane lies behind the viewer (w ≤ 0),
//! projected edges get 1 output px of AA, a projective clip cuts by its plane; the tiles cull such
//! layers by their `dst_rect` without changing a byte; layers without perspective keep every byte
//! when a projective layer is in the same frame, and a frame without one runs the kernel compiled
//! without the projective paths.

use super::Kernel;
use super::tests::{Frame, base, compositor, solid, tex};
use super::tile_tests::{heavy, outputs};
use oxtrope_core::{CompositeClip, CompositeLayer};

type Rgba = [f64; 4];

/// A projective map `[a, b, c, d, e, f, g, h, i]`: `(x, y)` → `((a·x + c·y + e) / w, (b·x + d·y +
/// f) / w)` with `w = g·x + h·y + i`; the first six are CSS `matrix()`.
pub(super) type P = [f64; 9];

/// `m · n`: `n` applied first.
pub(super) fn mul3(m: P, n: P) -> P {
    // As 3×3 matrices [[a, c, e], [b, d, f], [g, h, i]].
    let r = |p: P| [[p[0], p[2], p[4]], [p[1], p[3], p[5]], [p[6], p[7], p[8]]];
    let (a, b) = (r(m), r(n));
    let c: [[f64; 3]; 3] =
        std::array::from_fn(|i| std::array::from_fn(|j| (0..3).map(|k| a[i][k] * b[k][j]).sum()));
    [
        c[0][0], c[1][0], c[0][1], c[1][1], c[0][2], c[1][2], c[2][0], c[2][1], c[2][2],
    ]
}

/// The exact inverse (adjugate over the determinant), so `w` keeps its sign where the map's is
/// positive.
pub(super) fn inv3(m: P) -> P {
    let [a, b, c, d, e, f, g, h, i] = m;
    // [[a, c, e], [b, d, f], [g, h, i]]
    let det = a * (d * i - f * h) - c * (b * i - f * g) + e * (b * h - d * g);
    let adj = [
        d * i - f * h,
        -(b * i - f * g),
        -(c * i - e * h),
        a * i - e * g,
        c * f - e * d,
        -(a * f - e * b),
        b * h - d * g,
        -(a * h - c * g),
        a * d - c * b,
    ];
    adj.map(|v| v / det)
}

pub(super) fn apply3(m: P, (x, y): (f64, f64)) -> (f64, f64, f64) {
    let w = m[6] * x + m[7] * y + m[8];
    (
        (m[0] * x + m[2] * y + m[4]) / w,
        (m[1] * x + m[3] * y + m[5]) / w,
        w,
    )
}

fn affine3(m: [f64; 6]) -> P {
    [m[0], m[1], m[2], m[3], m[4], m[5], 0.0, 0.0, 1.0]
}

/// A layer of kind `kind` whose box `[0, 0, bw, bh]` `m` maps to output px of a `w × h` frame, over
/// `dst` (output px, the projected box's bounds as the native backend gives them): `box_transform`
/// and `box_w` = (box px → normalized box) · m⁻¹ · (normalized `dst` → output px), scaled so its
/// largest entry is 1 (a positive factor: `w` keeps its sign), with the flags the lowering sets.
pub(super) fn projected(
    kind: u32,
    m: P,
    (bw, bh): (f64, f64),
    dst: [f64; 4],
    w: u32,
    h: u32,
) -> CompositeLayer {
    let to_box = affine3([1.0 / bw, 0.0, 0.0, 1.0 / bh, 0.0, 0.0]);
    let from_dst = affine3([dst[2] - dst[0], 0.0, 0.0, dst[3] - dst[1], dst[0], dst[1]]);
    let t = mul3(mul3(to_box, inv3(m)), from_dst);
    let k = t.iter().fold(0.0f64, |a, v| a.max(v.abs()));
    let t = t.map(|v| (v / k) as f32);
    let box_transform = [t[0], t[1], t[2], t[3], t[4], t[5]];
    let box_w = [t[6], t[7], t[8]];
    CompositeLayer {
        box_transform,
        box_w,
        flags: CompositeLayer::projective_flags(&box_transform, &box_w, []),
        ..base(kind, dst.map(|v| v as f32), w, h)
    }
}

/// The bounds of the box's corners under `m` (all in front of the viewer), cut to the frame.
fn corner_bounds(m: P, (bw, bh): (f64, f64), w: u32, h: u32) -> [f64; 4] {
    let pts = [(0.0, 0.0), (bw, 0.0), (0.0, bh), (bw, bh)].map(|p| apply3(m, p));
    assert!(pts.iter().all(|p| p.2 > 0.0));
    let x0 = pts
        .iter()
        .map(|p| p.0)
        .fold(f64::INFINITY, f64::min)
        .max(0.0);
    let y0 = pts
        .iter()
        .map(|p| p.1)
        .fold(f64::INFINITY, f64::min)
        .max(0.0);
    let x1 = pts
        .iter()
        .map(|p| p.0)
        .fold(f64::NEG_INFINITY, f64::max)
        .min(f64::from(w));
    let y1 = pts
        .iter()
        .map(|p| p.1)
        .fold(f64::NEG_INFINITY, f64::max)
        .min(f64::from(h));
    [x0, y0, x1, y1]
}

/// A card tilted away from the viewer: box px → output px, `(bx, by) / (1 + k·bx)` moved by
/// `(x, y)`; its right edge is farther (w grows with bx), so it shrinks to the right.
fn tilted(x: f64, y: f64, k: f64) -> P {
    mul3(
        affine3([1.0, 0.0, 0.0, 1.0, x, y]),
        [1.0, 0.0, 0.0, 1.0, 0.0, 0.0, k, 0.0, 1.0],
    )
}

fn px(out: &super::tests::Out, x: u32, y: u32) -> Rgba {
    out.rgba8(x, y).map(|v| f64::from(v) / 255.0)
}

/// A horizontal ramp texture of `n` texels, values `i · 255 / (n − 1)`, opaque.
fn ramp(n: u32) -> Vec<u8> {
    (0..n)
        .flat_map(|i| {
            let v = (f64::from(i) * 255.0 / f64::from(n - 1)).round() as u8;
            [v, v, v, 255]
        })
        .collect()
}

/// The texture's value at normalized `u` as the kernel samples a whole source smoothly: bilinear
/// between texel centres, clamped to the first and last centre.
fn ramp_at(n: u32, u: f64) -> f64 {
    let nf = f64::from(n);
    let p = (u * nf - 0.5).clamp(0.0, nf - 1.0);
    let (i, t) = (p.floor(), p - p.floor());
    let texel = |k: f64| (k * 255.0 / (nf - 1.0)).round() / 255.0;
    texel(i) * (1.0 - t) + texel((i + 1.0).min(nf - 1.0)) * t
}

/// A sprite under a projective box samples each pixel at its own inverse map (the source position
/// of the pixel centre through m⁻¹), so a ramp across a tilted card is foreshortened, not
/// interpolated linearly in output px as an affine map would.
#[test]
fn a_projective_sprite_samples_each_pixel_at_its_inverse_map() {
    let c = compositor();
    let (w, h) = (64, 32);
    let (bw, bh) = (48.0, 24.0);
    let m = tilted(4.0, 4.0, 0.04);
    let dst = corner_bounds(m, (bw, bh), w, h);
    let rgba = ramp(16);
    let layer = CompositeLayer {
        tex_idx_0: 0,
        ..projected(CompositeLayer::RGBA, m, (bw, bh), dst, w, h)
    };
    let out = Frame::new(w, h, vec![layer])
        .textures(vec![tex(16, 1, &rgba)])
        .run(&c);
    let back = inv3(m);
    let mut affine_off = 0.0f64;
    let mut checked = 0;
    for y in 0..h {
        for x in 0..w {
            let (bx, by, wv) = apply3(back, (f64::from(x) + 0.5, f64::from(y) + 0.5));
            // Well inside the box (no AA there).
            if !(wv > 0.0 && bx > 1.5 && bx < bw - 3.0 && by > 1.5 && by < bh - 3.0) {
                continue;
            }
            let v = ramp_at(16, bx / bw);
            let got = px(&out, x, y);
            assert!(
                (got[0] - v).abs() <= 2.0 / 255.0,
                "({x}, {y}): got {got:?}, want {v}"
            );
            assert!(
                (got[3] - 1.0).abs() <= 1.0 / 255.0,
                "({x}, {y}): got {got:?}"
            );
            // An affine guess: u linear in output x over the card's top-left..top-right span.
            let (x0, x1) = (apply3(m, (0.0, by)).0, apply3(m, (bw, by)).0);
            let lin = ramp_at(16, ((f64::from(x) + 0.5 - x0) / (x1 - x0)).clamp(0.0, 1.0));
            affine_off = affine_off.max((lin - v).abs());
            checked += 1;
        }
    }
    assert!(checked > 150, "{checked} pixels checked");
    assert!(
        affine_off > 20.0 / 255.0,
        "the test tells perspective from affine: {affine_off}"
    );
}

/// Where the plane lies behind the viewer (w ≤ 0) nothing is drawn, though the mirrored image of
/// that part would land in the frame; in front of it the plane is drawn.
#[test]
fn nothing_is_drawn_where_the_plane_is_behind_the_viewer() {
    let c = compositor();
    let (w, h) = (64, 32);
    let (bw, bh) = (20.0, 10.0);
    // w = 1 − 0.1·bx: behind the viewer for bx > 10; those points would project to x < 12.
    let m = mul3(
        affine3([1.0, 0.0, 0.0, 1.0, 32.0, 16.0]),
        [1.0, 0.0, 0.0, 1.0, 0.0, -5.0, -0.1, 0.0, 1.0],
    );
    assert!(apply3(m, (15.0, 5.0)).0 < 12.0 && apply3(m, (15.0, 5.0)).2 < 0.0);
    let red = [1.0, 0.0, 0.0, 1.0];
    // The whole frame as dst_rect: only the kernel's w test keeps the mirrored part out.
    let layer = CompositeLayer {
        color: red.map(|v: f64| v as f32),
        ..projected(
            CompositeLayer::SOLID_RECT,
            m,
            (bw, bh),
            [0.0, 0.0, 64.0, 32.0],
            w,
            h,
        )
    };
    let out = Frame::new(w, h, vec![layer]).run(&c);
    for y in 0..h {
        for x in 0..14 {
            assert_eq!(
                out.rgba8(x, y),
                [0, 0, 0, 0],
                "({x}, {y}) behind the viewer"
            );
        }
    }
    // In front: bx = 5 → x = 32 + 5 / 0.5 = 42; by = 5 → y = 16 + 0 = 16.
    let (x, y, _) = apply3(m, (5.0, 5.0));
    out.assert_px(x as u32, y as u32, red, 1);
}

/// A projected edge gets 1 output px of AA, measured through the projective map's Jacobian at the
/// pixel: compared with the area each pixel covers (16 × 16 samples), within the error of a 1 px
/// ramp; inside the card opaque, far outside transparent.
#[test]
fn projected_edges_get_one_output_px_of_aa() {
    let c = compositor();
    let (w, h) = (48, 40);
    let (bw, bh) = (30.0, 24.0);
    let m = mul3(
        affine3([1.0, 0.0, 0.0, 1.0, 6.0, 6.0]),
        [1.0, 0.1, -0.2, 1.0, 0.0, 0.0, 0.012, 0.006, 1.0],
    );
    let dst = corner_bounds(m, (bw, bh), w, h);
    let white = [1.0; 4];
    let layer = CompositeLayer {
        color: [1.0; 4],
        ..projected(CompositeLayer::SOLID_RECT, m, (bw, bh), dst, w, h)
    };
    let out = Frame::new(w, h, vec![layer]).run(&c);
    let back = inv3(m);
    let inside = |x: f64, y: f64| {
        let (bx, by, wv) = apply3(back, (x, y));
        wv > 0.0 && (0.0..bw).contains(&bx) && (0.0..bh).contains(&by)
    };
    let mut edge = 0;
    for y in 0..h {
        for x in 0..w {
            let n = 16;
            let covered = (0..n * n)
                .filter(|k| {
                    let sx = f64::from(x) + (f64::from(k % n) + 0.5) / f64::from(n);
                    let sy = f64::from(y) + (f64::from(k / n) + 0.5) / f64::from(n);
                    inside(sx, sy)
                })
                .count() as f64
                / f64::from(n * n);
            let got = px(&out, x, y)[3];
            assert!(
                (got - covered).abs() <= 0.13,
                "({x}, {y}): alpha {got}, area {covered}"
            );
            if covered > 0.05 && covered < 0.95 {
                edge += 1;
            }
            if covered == 1.0 && got > 0.99 {
                out.assert_px(x, y, white, 1);
            }
        }
    }
    assert!(edge > 40, "{edge} edge pixels");
}

/// A projective clip cuts a layer by its plane: inside its projected box the layer shows; outside
/// it, and where the clip's plane lies behind the viewer, it does not, also where the mirrored
/// image of that part (what the homogeneous divide gives at w < 0) lands inside the clip box. The
/// clip map (output px → box px) has u = 0.2·(x − 32) − 0.6, v = 0.1·y − 1.6, w = 0.1·(x − 32): in
/// front right of x = 32 (box px (2 − 6/X, (y − 16)/X), inside for y > 16), behind left of it,
/// where the mirror lands inside the box for y < 16. The layer's own box stays affine.
#[test]
fn a_projective_clip_cuts_by_its_plane() {
    let c = compositor();
    let (w, h) = (64, 32);
    let (cw, ch) = (24.0, 16.0);
    let back: P = [0.2, 0.0, 0.0, 0.1, -7.0, -1.6, 0.1, 0.0, -3.2];
    let clip = CompositeClip {
        transform: [back[0], back[1], back[2], back[3], back[4], back[5]].map(|v| v as f32),
        size: [cw as f32, ch as f32],
        radius: 0.0,
        w: [back[6], back[7], back[8]].map(|v| v as f32),
    };
    let green = [0.0, 1.0, 0.0, 1.0];
    let mut layer = solid([0.0, 0.0, 64.0, 32.0], w, h, green);
    layer.clip_count = 1;
    layer.flags = CompositeLayer::projective_flags(&layer.box_transform, &layer.box_w, [&clip.w]);
    assert_eq!(layer.flags, CompositeLayer::FLAG_PERSPECTIVE);
    let out = Frame::new(w, h, vec![layer]).clips(vec![clip]).run(&c);
    // Where a point lies: in front inside the box, behind with its mirror inside the box, or else.
    #[derive(PartialEq, Clone, Copy, Debug)]
    enum At {
        Inside,
        Mirrored,
        Outside,
    }
    let at = |x: f64, y: f64| {
        let (bx, by, wv) = apply3(back, (x, y));
        let in_box = (0.0..cw).contains(&bx) && (0.0..ch).contains(&by);
        match (wv > 0.0, in_box) {
            (true, true) => At::Inside,
            (false, true) => At::Mirrored,
            _ => At::Outside,
        }
    };
    let (mut inside, mut mirrored) = (0, 0);
    let offsets = [-1.0, -0.5, 0.0, 0.5, 1.0, 1.5, 2.0];
    for y in 0..h {
        for x in 0..w {
            // A pixel whose neighbourhood (its centre ± 1 px) lies in one place; its AA left out, and
            // the 2.5 px next to the horizon (w = 0 at x = 32), where the 1 px AA ramp, linear in the
            // map, reaches further than the map's own edge.
            if (f64::from(x) + 0.5 - 32.0).abs() < 2.5 {
                continue;
            }
            let first = at(f64::from(x), f64::from(y));
            let one = offsets.iter().all(|dy| {
                offsets
                    .iter()
                    .all(|dx| at(f64::from(x) + dx, f64::from(y) + dy) == first)
            });
            if !one {
                continue;
            }
            match first {
                At::Inside => {
                    out.assert_px(x, y, green, 1);
                    inside += 1;
                }
                At::Mirrored => {
                    out.assert_px(x, y, [0.0; 4], 0);
                    mirrored += 1;
                }
                At::Outside => out.assert_px(x, y, [0.0; 4], 0),
            }
        }
    }
    assert!(
        inside > 100 && mirrored > 100,
        "{inside} inside, {mirrored} mirrored"
    );
}

/// Layers without perspective keep every byte in a frame that also holds a projective layer (the
/// pass then runs the kernel with the projective paths, which such a layer does not take): the
/// many-layer frames of the tile tests, alone and with a tilted card and a layer under a projective
/// clip over a corner, equal outside the card's and the clip's bounds.
#[test]
fn affine_layers_keep_every_byte_next_to_a_projective_layer() {
    let c = compositor();
    for (seed, w, h, n) in [(21, 257, 131, 120), (22, 96, 64, 60)] {
        let plain = heavy(seed, w, h, n, true);
        let f0 = plain.frame();
        let before = outputs(&c, &f0);
        let mut f1 = plain.frame();
        let (bw, bh) = (30.0, 20.0);
        let m = tilted(2.0, 2.0, 0.02);
        let dst = corner_bounds(m, (bw, bh), w, h);
        f1.layers.push(CompositeLayer {
            color: [0.3, 0.1, 0.6, 0.8],
            ..projected(CompositeLayer::SOLID_RECT, m, (bw, bh), dst, w, h)
        });
        let back = inv3(m);
        let first = f1.clips.len() as u32;
        f1.clips.push(CompositeClip {
            transform: [back[0], back[1], back[2], back[3], back[4], back[5]].map(|v| v as f32),
            size: [bw as f32, bh as f32],
            radius: 3.0,
            w: [back[6], back[7], back[8]].map(|v| v as f32),
        });
        let mut under = solid([0.0, 0.0, 36.0, 26.0], w, h, [0.1, 0.5, 0.2, 0.9]);
        under.clip_first = first;
        under.clip_count = 1;
        under.flags = CompositeLayer::FLAG_PERSPECTIVE;
        f1.layers.push(under);
        let after = outputs(&c, &f1);
        // Bgra8 premultiplied and straight: every pixel outside [0, 37) × [0, 27).
        for k in 0..2 {
            let mut differ = 0;
            for y in 0..h {
                for x in 0..w {
                    if x < 37 && y < 27 {
                        continue;
                    }
                    let i = ((y * w + x) * 4) as usize;
                    if before[k][i..i + 4] != after[k][i..i + 4] {
                        differ += 1;
                    }
                }
            }
            assert_eq!(differ, 0, "seed {seed} output {k}: {differ} px differ");
        }
    }
}

/// The tiles cull projective layers by their `dst_rect` (the bounds of the projected box) without
/// changing a byte: frames of many layers with tilted cards and projective clips, culled, equal the
/// same frames with every layer at every pixel, in every output.
#[test]
fn tiles_cull_projective_layers_without_changing_a_byte() {
    use std::sync::atomic::Ordering::Relaxed;
    let c = compositor();
    for (seed, w, h, n) in [(31, 300, 170, 80), (32, 47, 29, 20)] {
        let plain = heavy(seed, w, h, n, true);
        let mut f = plain.frame();
        let (wf, hf) = (f64::from(w), f64::from(h));
        for k in 0..12u32 {
            let t = f64::from(k) / 12.0;
            let (bw, bh) = (wf * 0.25, hf * 0.3);
            let m = mul3(
                affine3([1.0, 0.0, 0.0, 1.0, wf * 0.7 * t, hf * (0.6 - 0.5 * t)]),
                [
                    1.0,
                    0.05,
                    0.1,
                    1.0,
                    0.0,
                    0.0,
                    0.8 / wf * (t - 0.4),
                    0.6 / hf * (0.5 - t),
                    1.0,
                ],
            );
            let dst = corner_bounds(m, (bw, bh), w, h);
            if !(dst[2] > dst[0] && dst[3] > dst[1]) {
                continue;
            }
            let mut l = projected(CompositeLayer::RGBA, m, (bw, bh), dst, w, h);
            l.color = [0.9, 0.8, 0.7, 0.9];
            l.shot_idx = k % 2;
            if k % 3 == 0 {
                let back = inv3(m);
                f.clips.push(CompositeClip {
                    transform: [back[0], back[1], back[2], back[3], back[4], back[5]]
                        .map(|v| v as f32),
                    size: [(bw * 0.7) as f32, (bh * 0.8) as f32],
                    radius: 2.0,
                    w: [back[6], back[7], back[8]].map(|v| v as f32),
                });
                l.clip_first = f.clips.len() as u32 - 1;
                l.clip_count = 1;
            }
            f.layers.push(l);
        }
        let culled = outputs(&c, &f);
        c.unculled.store(true, Relaxed);
        let reference = outputs(&c, &f);
        c.unculled.store(false, Relaxed);
        for (k, (a, b)) in culled.iter().zip(&reference).enumerate() {
            let differ = a.iter().zip(b).filter(|(x, y)| x != y).count();
            assert_eq!(differ, 0, "seed {seed} output {k}: {differ} bytes differ");
        }
    }
}

/// A frame without a projective layer never compiles the projective pipelines; the first frame with
/// one compiles the one it needs.
#[test]
fn perspective_pipelines_compile_on_the_first_frame_that_needs_them() {
    let c = compositor();
    let compiled = |c: &crate::Compositor| {
        let mut n = 0;
        for k in &c.pipelines.lazy {
            for a in k {
                for b in a {
                    for e in b {
                        n += usize::from(e[1].get().is_some());
                    }
                }
            }
        }
        n
    };
    let (w, h) = (16, 16);
    let plain = Frame::new(
        w,
        h,
        vec![solid([2.0, 2.0, 12.0, 12.0], w, h, [0.5, 0.2, 0.1, 0.7])],
    );
    let _ = plain.run(&c);
    assert_eq!(
        compiled(&c),
        0,
        "a frame without perspective compiled a PERSPECTIVE pipeline"
    );
    let m = tilted(1.0, 1.0, 0.05);
    let dst = corner_bounds(m, (10.0, 10.0), w, h);
    let layer = CompositeLayer {
        color: [1.0; 4],
        ..projected(CompositeLayer::SOLID_RECT, m, (10.0, 10.0), dst, w, h)
    };
    let _ = Frame::new(w, h, vec![layer]).run(&c);
    assert_eq!(compiled(&c), 1);
    assert!(
        c.pipelines.lazy[Kernel::Bgra8 as usize][1][0][0][1]
            .get()
            .is_some()
    );
}
