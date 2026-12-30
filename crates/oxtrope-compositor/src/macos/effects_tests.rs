//! Group masks, filters and backdrop blur on synthetic frames. Expected pixels come from Oxtrope's own
//! rules computed here in f64: the Gaussian's weights, its separable taps (transparent past a
//! subtree's texture, the edge repeated for a backdrop), the colour matrix on straight colour, the
//! mask's alpha or BT.709 luma, the backdrop replaced by its blur by the group's weight. The
//! intermediates are RGBA16F and the output 8-bit: the GPU result may differ by 2/255.

use std::sync::atomic::Ordering::Relaxed;

use super::tests::{Frame, base, compositor, solid};
use super::tile_tests::outputs;
use oxtrope_core::{
    CompositeLayer, GroupFilter, GroupMask, LayerGroup, OutputTarget, PanelTransform,
};

pub(super) type Rgba = [f64; 4];

pub(super) fn over(s: Rgba, d: Rgba) -> Rgba {
    std::array::from_fn(|i| s[i] + d[i] * (1.0 - s[3]))
}

pub(super) fn scale(c: Rgba, k: f64) -> Rgba {
    c.map(|v| v * k)
}

pub(super) fn add(a: Rgba, b: Rgba) -> Rgba {
    std::array::from_fn(|i| a[i] + b[i])
}

pub(super) fn in_group(l: CompositeLayer, g: u32) -> CompositeLayer {
    CompositeLayer { group: g, ..l }
}

/// The weights `exp(−i²/2σ²)` for `|i| ≤ ⌈3σ⌉`, normalized to 1 over `−r..=r`, index `|i|`.
pub(super) fn gaussian(sigma: f32) -> Vec<f64> {
    let s = f64::from(sigma);
    let r = (3.0 * s).ceil() as i64;
    let raw: Vec<f64> = (0..=r)
        .map(|i| (-((i * i) as f64) / (2.0 * s * s)).exp())
        .collect();
    let sum: f64 = (-r..=r).map(|i| raw[i.unsigned_abs() as usize]).sum();
    raw.iter().map(|w| w / sum).collect()
}

/// The weight of the taps of a blur of `sigma` at `x` that land in `[lo, hi)` (a px-aligned span
/// of content), transparent past it.
pub(super) fn taps(sigma: f32, x: i64, lo: i64, hi: i64) -> f64 {
    let w = gaussian(sigma);
    let r = w.len() as i64 - 1;
    (-r..=r)
        .filter(|i| (lo..hi).contains(&(x + i)))
        .map(|i| w[i.unsigned_abs() as usize])
        .sum()
}

/// `f` blurred along one axis at `x`, taps clamped to `[0, n)` (a backdrop's edge repeated).
pub(super) fn clamped(sigma: f32, x: i64, n: i64, f: impl Fn(i64) -> Rgba) -> Rgba {
    let w = gaussian(sigma);
    let r = w.len() as i64 - 1;
    (-r..=r).fold([0.0; 4], |acc, i| {
        add(
            acc,
            scale(f((x + i).clamp(0, n - 1)), w[i.unsigned_abs() as usize]),
        )
    })
}

/// The colour matrix on a premultiplied pixel: straight colour, clamped rows, a pixel of alpha 0
/// stays transparent.
fn matrix_ref(m: &[f32; 20], c: Rgba) -> Rgba {
    if c[3] <= 0.0 {
        return [0.0; 4];
    }
    let u = [
        (c[0] / c[3]).clamp(0.0, 1.0),
        (c[1] / c[3]).clamp(0.0, 1.0),
        (c[2] / c[3]).clamp(0.0, 1.0),
        c[3],
    ];
    let row = |r: usize| {
        let v: f64 =
            (0..4).map(|k| f64::from(m[r * 5 + k]) * u[k]).sum::<f64>() + f64::from(m[r * 5 + 4]);
        v.clamp(0.0, 1.0)
    };
    let a = row(3);
    [row(0) * a, row(1) * a, row(2) * a, a]
}

/// Every pixel of the premultiplied output within `tol` of `want(x, y)`.
#[track_caller]
fn check(f: &Frame<'_>, tol: u8, want: impl Fn(i64, i64) -> Rgba, what: &str) {
    let c = compositor();
    let out = f.run(&c);
    let mut bad = Vec::new();
    for y in 0..f.h {
        for x in 0..f.w {
            let got = out.rgba8(x, y);
            let w =
                want(i64::from(x), i64::from(y)).map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
            if got.iter().zip(&w).any(|(g, w)| g.abs_diff(*w) > tol) {
                bad.push(format!("({x}, {y}): got {got:?}, want {w:?}"));
            }
        }
    }
    assert!(
        bad.is_empty(),
        "{what}: {} pixels off, first {:?}",
        bad.len(),
        &bad[..bad.len().min(6)]
    );
    // The tests' reference pipeline (every layer at every pixel) gives the same bytes.
    c.unculled.store(true, Relaxed);
    let reference = f.run(&c);
    c.unculled.store(false, Relaxed);
    assert_eq!(
        reference.bgra, out.bgra,
        "{what}: culled and unculled differ"
    );
}

pub(super) fn group(parent: u32, opacity: f64) -> LayerGroup {
    LayerGroup {
        parent,
        opacity,
        ..LayerGroup::default()
    }
}

const W: u32 = 40;
const H: u32 = 24;

/// A Gaussian blur of a group: its subtree's texture convolved by the weights of `gaussian(σ)`
/// on each axis (transparent past the content), then the group's opacity, over the backdrop.
#[test]
fn a_blurred_group_is_its_content_convolved_by_the_gaussian() {
    let bg: Rgba = [0.1, 0.2, 0.3, 1.0];
    let fill: Rgba = [0.8, 0.4, 0.2, 1.0];
    let sigma = 2.5f32;
    let mut f = Frame::new(
        W,
        H,
        vec![
            solid([0.0, 0.0, W as f32, H as f32], W, H, bg),
            in_group(solid([12.0, 8.0, 28.0, 16.0], W, H, fill), 1),
        ],
    );
    f.groups = vec![LayerGroup {
        filter_count: 1,
        ..group(0, 0.75)
    }];
    f.filters = vec![GroupFilter::Blur { sigma }];
    check(
        &f,
        2,
        |x, y| {
            let k = taps(sigma, x, 12, 28) * taps(sigma, y, 8, 16) * 0.75;
            over(scale(fill, k), bg)
        },
        "blur",
    );
}

/// A drop shadow: `color` × the blurred alpha moved by the offset (bilinear for a fractional
/// one), under the content.
#[test]
fn a_drop_shadow_is_the_blurred_alpha_moved_under_the_content() {
    let fill: Rgba = [0.2, 0.6, 0.4, 0.8];
    let shadow: Rgba = [0.0, 0.0, 0.25, 0.5];
    let sigma = 1.5f32;
    // [10, 0]: an offset past the blur's reach (5 px), so the shadow's leading fringe reads
    // the blurred alpha left of the content's bounds.
    for offset in [[3.0f32, 2.0], [2.5, -1.0], [10.0, 0.0]] {
        let mut f = Frame::new(
            W,
            H,
            vec![in_group(solid([10.0, 6.0, 26.0, 16.0], W, H, fill), 1)],
        );
        f.groups = vec![LayerGroup {
            filter_count: 1,
            ..group(0, 1.0)
        }];
        f.filters = vec![GroupFilter::DropShadow {
            offset,
            sigma,
            color: shadow.map(|v| v as f32),
        }];
        let alpha = |x: i64, y: i64| taps(sigma, x, 10, 26) * taps(sigma, y, 6, 16) * fill[3];
        check(
            &f,
            2,
            |x, y| {
                let content = if (10..26).contains(&x) && (6..16).contains(&y) {
                    fill
                } else {
                    [0.0; 4]
                };
                // The blurred alpha at the pixel centre moved back by the offset, bilinear.
                let (sx, sy) = (
                    x as f64 - f64::from(offset[0]),
                    y as f64 - f64::from(offset[1]),
                );
                let (x0, y0) = (sx.floor(), sy.floor());
                let (fx, fy) = (sx - x0, sy - y0);
                let (x0, y0) = (x0 as i64, y0 as i64);
                let a = alpha(x0, y0) * (1.0 - fx) * (1.0 - fy)
                    + alpha(x0 + 1, y0) * fx * (1.0 - fy)
                    + alpha(x0, y0 + 1) * (1.0 - fx) * fy
                    + alpha(x0 + 1, y0 + 1) * fx * fy;
                over(content, scale(shadow, a))
            },
            &format!("drop shadow {offset:?}"),
        );
    }
}

/// Colour matrices run where the group closes (per-pixel effects in the single pass), on the
/// group's isolated content, in order; a pixel of alpha 0 stays transparent even under an alpha
/// offset.
#[test]
fn colour_matrices_apply_to_the_isolated_group_in_order() {
    let bg: Rgba = [0.0, 0.3, 0.0, 1.0];
    let a: Rgba = [0.6, 0.2, 0.1, 0.9];
    let b: Rgba = [0.1, 0.1, 0.5, 0.5];
    let grey = [
        0.2126, 0.7152, 0.0722, 0.0, 0.0, //
        0.2126, 0.7152, 0.0722, 0.0, 0.0, //
        0.2126, 0.7152, 0.0722, 0.0, 0.0, //
        0.0, 0.0, 0.0, 1.0, 0.0,
    ];
    let warm = [
        1.0, 0.0, 0.0, 0.0, 0.1, //
        0.0, 0.9, 0.0, 0.0, 0.0, //
        0.0, 0.0, 0.6, 0.0, 0.0, //
        0.0, 0.0, 0.0, 0.8, 0.3,
    ];
    let mut f = Frame::new(
        W,
        H,
        vec![
            solid([0.0, 0.0, 20.0, H as f32], W, H, bg),
            in_group(solid([4.0, 4.0, 24.0, 20.0], W, H, a), 1),
            in_group(solid([14.0, 8.0, 34.0, 16.0], W, H, b), 1),
        ],
    );
    f.groups = vec![LayerGroup {
        filter_count: 2,
        ..group(0, 1.0)
    }];
    f.filters = vec![
        GroupFilter::ColorMatrix(grey),
        GroupFilter::ColorMatrix(warm),
    ];
    check(
        &f,
        1,
        |x, y| {
            let inside = |r: [i64; 4]| (r[0]..r[2]).contains(&x) && (r[1]..r[3]).contains(&y);
            let mut content = [0.0; 4];
            if inside([4, 4, 24, 20]) {
                content = over(a, content);
            }
            if inside([14, 8, 34, 16]) {
                content = over(b, content);
            }
            let g = matrix_ref(&warm, matrix_ref(&grey, content));
            let under = if x < 20 { bg } else { [0.0; 4] };
            over(g, under)
        },
        "colour matrices",
    );
}

/// The filters run in their order: a blur then a matrix differs from a matrix then a blur, and
/// each equals its own composition.
#[test]
fn filters_run_in_their_order() {
    let fill: Rgba = [0.9, 0.5, 0.1, 1.0];
    let sigma = 1.0f32;
    let mut m = [0.0f32; 20];
    m[0] = 1.0;
    m[6] = 1.0;
    m[12] = 1.0;
    m[18] = 2.0; // alpha × 2
    for blur_first in [true, false] {
        let mut f = Frame::new(
            W,
            H,
            vec![in_group(solid([10.0, 6.0, 26.0, 16.0], W, H, fill), 1)],
        );
        f.groups = vec![LayerGroup {
            filter_count: 2,
            ..group(0, 1.0)
        }];
        let (blur, matrix) = (GroupFilter::Blur { sigma }, GroupFilter::ColorMatrix(m));
        f.filters = if blur_first {
            vec![blur, matrix]
        } else {
            vec![matrix, blur]
        };
        check(
            &f,
            2,
            |x, y| {
                let k = taps(sigma, x, 10, 26) * taps(sigma, y, 6, 16);
                if blur_first {
                    matrix_ref(&m, scale(fill, k))
                } else {
                    // The matrix of an opaque fill is the fill.
                    scale(matrix_ref(&m, fill), k)
                }
            },
            &format!("blur first: {blur_first}"),
        );
    }
}

/// A group inside a blurred group: the inner blur on the inner content, the outer on the result.
#[test]
fn nested_blurs_compose() {
    let fill: Rgba = [0.3, 0.7, 0.9, 1.0];
    let (s1, s2) = (1.0f32, 1.5f32);
    let mut f = Frame::new(
        W,
        H,
        vec![in_group(solid([14.0, 8.0, 26.0, 16.0], W, H, fill), 2)],
    );
    f.groups = vec![
        LayerGroup {
            filter_count: 1,
            ..group(0, 1.0)
        },
        LayerGroup {
            filter_first: 1,
            filter_count: 1,
            ..group(1, 1.0)
        },
    ];
    f.filters = vec![
        GroupFilter::Blur { sigma: s2 },
        GroupFilter::Blur { sigma: s1 },
    ];
    let axis = |x: i64, lo: i64, hi: i64| -> f64 {
        let w2 = gaussian(s2);
        let r2 = w2.len() as i64 - 1;
        (-r2..=r2)
            .map(|j| w2[j.unsigned_abs() as usize] * taps(s1, x + j, lo, hi))
            .sum()
    };
    check(
        &f,
        2,
        |x, y| scale(fill, axis(x, 14, 26) * axis(y, 8, 16)),
        "nested blurs",
    );
}

/// A mask from a subtree: its alpha or its BT.709 luma (of the premultiplied colour), `source-in`
/// keeping the content × m, `destination-out` × (1 − m); the mask itself is not drawn.
#[test]
fn a_mask_keeps_or_cuts_the_group_by_the_subtrees_alpha_or_luma() {
    let fill: Rgba = [0.9, 0.1, 0.2, 1.0];
    let bg: Rgba = [0.0, 0.0, 0.4, 1.0];
    let ink: Rgba = [0.2 * 0.8, 0.6 * 0.8, 0.9 * 0.8, 0.8];
    for (luma, out) in [(false, false), (false, true), (true, false), (true, true)] {
        let mut f = Frame::new(
            W,
            H,
            vec![
                solid([0.0, 0.0, W as f32, H as f32], W, H, bg),
                in_group(solid([8.0, 4.0, 24.0, 12.0], W, H, ink), 2),
                in_group(solid([4.0, 2.0, 36.0, 20.0], W, H, fill), 1),
            ],
        );
        f.groups = vec![
            LayerGroup {
                mask: Some(GroupMask {
                    group: 2,
                    luma,
                    destination_out: out,
                }),
                ..group(0, 0.8)
            },
            group(1, 1.0),
        ];
        let m_in = if luma {
            0.2126 * ink[0] + 0.7152 * ink[1] + 0.0722 * ink[2]
        } else {
            ink[3]
        };
        check(
            &f,
            1,
            |x, y| {
                let content = (4..36).contains(&x) && (2..20).contains(&y);
                let masked = (8..24).contains(&x) && (4..12).contains(&y);
                let m = if masked { m_in } else { 0.0 };
                let k = if out { 1.0 - m } else { m };
                if content {
                    over(scale(fill, k * 0.8), bg)
                } else {
                    bg
                }
            },
            &format!("luma {luma}, destination-out {out}"),
        );
    }
}

/// A mask on a blurred group cuts the blurred result (filters first, then the mask).
#[test]
fn a_mask_cuts_a_blurred_group_after_its_filter() {
    let fill: Rgba = [0.5, 0.5, 0.0, 1.0];
    let sigma = 2.0f32;
    let mut f = Frame::new(
        W,
        H,
        vec![
            in_group(solid([0.0, 0.0, 20.0, H as f32], W, H, [1.0; 4]), 2),
            in_group(solid([12.0, 6.0, 28.0, 18.0], W, H, fill), 1),
        ],
    );
    f.groups = vec![
        LayerGroup {
            filter_count: 1,
            mask: Some(GroupMask {
                group: 2,
                luma: false,
                destination_out: false,
            }),
            ..group(0, 1.0)
        },
        group(1, 1.0),
    ];
    f.filters = vec![GroupFilter::Blur { sigma }];
    check(
        &f,
        2,
        |x, y| {
            let k = taps(sigma, x, 12, 28) * taps(sigma, y, 6, 18);
            if x < 20 { scale(fill, k) } else { [0.0; 4] }
        },
        "masked blur",
    );
}

/// Backdrop blur: inside the group's box the parent's accumulator so far is replaced by its blur
/// (the frame's edge repeated), weighted by the group's opacity and mask; then the group's content.
/// Without a backdrop under it (alpha output), the blur keeps the backdrop's transparency.
#[test]
fn a_backdrop_blur_replaces_the_area_by_the_blurred_backdrop() {
    let red: Rgba = [0.9, 0.1, 0.1, 1.0];
    let blue: Rgba = [0.1, 0.2, 0.8, 1.0];
    let glass: Rgba = [0.25, 0.25, 0.25, 0.25];
    let sigma = 2.0f32;
    for (opacity, masked, right_blue) in [
        (1.0, false, true),
        (0.5, false, true),
        (1.0, true, true),
        (1.0, false, false),
    ] {
        let mut layers = vec![solid([0.0, 0.0, 20.0, H as f32], W, H, red)];
        if right_blue {
            layers.push(solid([20.0, 0.0, W as f32, H as f32], W, H, blue));
        }
        let bd = |px: [f32; 4], g: u32| in_group(base(CompositeLayer::BACKDROP, px, W, H), g);
        // One in the middle, one at the frame's left edge.
        layers.push(bd([10.0, 2.0, 30.0, 10.0], 1));
        if masked {
            layers.push(in_group(
                solid([0.0, 0.0, 20.0, H as f32], W, H, [0.5; 4]),
                2,
            ));
        }
        layers.push(in_group(solid([10.0, 2.0, 30.0, 10.0], W, H, glass), 1));
        layers.push(bd([0.0, 18.0, 8.0, H as f32], 3));
        let mut f = Frame::new(W, H, layers);
        let mask = masked.then_some(GroupMask {
            group: 2,
            luma: false,
            destination_out: false,
        });
        f.groups = vec![
            LayerGroup {
                backdrop: sigma,
                mask,
                ..group(0, opacity)
            },
            group(1, 1.0),
            LayerGroup {
                backdrop: sigma,
                ..group(0, 1.0)
            },
        ];
        let under = |x: i64| -> Rgba {
            if x < 20 {
                red
            } else if right_blue {
                blue
            } else {
                [0.0; 4]
            }
        };
        check(
            &f,
            2,
            |x, y| {
                let mut acc = under(x);
                let blurred = clamped(sigma, x, W as i64, under);
                if (10..30).contains(&x) && (2..10).contains(&y) {
                    let m = if masked {
                        if x < 20 { 0.5 } else { 0.0 }
                    } else {
                        1.0
                    };
                    let w = opacity * m;
                    acc = add(scale(blurred, w), scale(acc, 1.0 - w));
                    // The mask cuts the content too.
                    acc = over(scale(glass, w), acc);
                }
                if x < 8 && y >= 18 {
                    acc = blurred;
                }
                acc
            },
            &format!("opacity {opacity}, masked {masked}, right blue {right_blue}"),
        );
    }
}

/// The backdrop is the parent's accumulator only: inside a compositor group, what the group drew
/// so far (not the frame under it); inside a `<Shot>`, the shot's layers (not the panel under it).
#[test]
fn a_backdrop_is_its_parents_accumulator() {
    let green: Rgba = [0.1, 0.7, 0.2, 1.0];
    let red: Rgba = [0.9, 0.1, 0.1, 1.0];
    let sigma = 1.5f32;
    let bd = |px: [f32; 4], g: u32, shot: u32| CompositeLayer {
        group: g,
        shot_idx: shot,
        ..base(CompositeLayer::BACKDROP, px, W, H)
    };
    let red_left = |x: i64| if x < 20 { red } else { [0.0; 4] };
    let want = |x: i64, y: i64, k: f64| -> Rgba {
        let mut g = red_left(x);
        if (12..28).contains(&x) && (4..20).contains(&y) {
            g = clamped(sigma, x, W as i64, red_left);
        }
        over(scale(g, k), green)
    };
    // In a group of opacity 0.8 over a green frame.
    let mut f = Frame::new(
        W,
        H,
        vec![
            solid([0.0, 0.0, W as f32, H as f32], W, H, green),
            in_group(solid([0.0, 0.0, 20.0, H as f32], W, H, red), 1),
            bd([12.0, 4.0, 28.0, 20.0], 2, 0),
        ],
    );
    f.groups = vec![
        group(0, 0.8),
        LayerGroup {
            backdrop: sigma,
            ..group(1, 1.0)
        },
    ];
    check(&f, 2, |x, y| want(x, y, 0.8), "in a group");
    // In a shot over a panel.
    let mut f = Frame::new(
        W,
        H,
        vec![
            solid([0.0, 0.0, W as f32, H as f32], W, H, green),
            CompositeLayer {
                shot_idx: 1,
                ..solid([0.0, 0.0, 20.0, H as f32], W, H, red)
            },
            bd([12.0, 4.0, 28.0, 20.0], 1, 1),
        ],
    );
    f.shots = vec![PanelTransform::PANEL, PanelTransform::IDENTITY];
    f.groups = vec![LayerGroup {
        backdrop: sigma,
        ..group(0, 1.0)
    }];
    check(&f, 2, |x, y| want(x, y, 1.0), "in a shot");
}

/// Every effect in one frame gives the same bytes culled and unculled in each output, and a frame
/// without effects compiles no effect pipeline (no cost to frames without them).
#[test]
fn effects_cost_nothing_without_them_and_tiles_stay_exact() {
    let c = compositor();
    let plain = Frame::new(
        W,
        H,
        vec![solid([2.0, 2.0, 30.0, 20.0], W, H, [0.5, 0.2, 0.1, 0.7])],
    );
    let _ = outputs(&c, &plain);
    let compiled = |c: &crate::Compositor| {
        c.pipelines
            .lazy
            .iter()
            .flatten()
            .flatten()
            .any(|e| e[1].iter().any(|p| p.get().is_some()))
    };
    assert!(
        !compiled(&c),
        "a frame without effects compiled an EFFECTS pipeline"
    );
    assert!(
        c.filters_compiled().iter().all(|f| !f),
        "a frame without effects compiled a filter kernel"
    );

    let mut f = Frame::new(
        W,
        H,
        vec![
            solid([0.0, 0.0, W as f32, H as f32], W, H, [0.2, 0.3, 0.4, 1.0]),
            in_group(
                base(CompositeLayer::BACKDROP, [4.0, 4.0, 36.0, 20.0], W, H),
                1,
            ),
            in_group(solid([6.0, 6.0, 20.0, 18.0], W, H, [1.0; 4]), 2),
            in_group(solid([4.0, 4.0, 30.0, 14.0], W, H, [0.7, 0.1, 0.1, 0.9]), 3),
            in_group(
                solid([20.0, 10.0, 36.0, 20.0], W, H, [0.1, 0.6, 0.1, 0.8]),
                1,
            ),
        ],
    );
    f.groups = vec![
        LayerGroup {
            backdrop: 1.5,
            mask: Some(GroupMask {
                group: 2,
                luma: true,
                destination_out: false,
            }),
            filter_count: 1,
            ..group(0, 0.9)
        },
        group(1, 1.0),
        LayerGroup {
            filter_first: 1,
            filter_count: 2,
            ..group(1, 1.0)
        },
    ];
    f.filters = vec![
        GroupFilter::ColorMatrix(std::array::from_fn(|i| if i % 6 == 0 { 0.8 } else { 0.05 })),
        GroupFilter::DropShadow {
            offset: [1.5, 2.0],
            sigma: 1.0,
            color: [0.0, 0.0, 0.0, 0.5],
        },
        GroupFilter::Blur { sigma: 0.7 },
    ];
    let culled = outputs(&c, &f);
    c.unculled.store(true, Relaxed);
    let reference = outputs(&c, &f);
    c.unculled.store(false, Relaxed);
    assert_eq!(culled, reference);
    assert!(compiled(&c));
    // A second frame reuses the pool's textures.
    assert_eq!(outputs(&c, &f), culled);
    let _ = OutputTarget::Nv12Bt709VideoRange;
}

/// A blurred group over `px` (output px) of a `w × h` frame, σ `sigma`, opacity 1.
pub(super) fn blurred(w: u32, h: u32, px: [f32; 4], fill: Rgba, sigma: f32) -> Frame<'static> {
    let mut f = Frame::new(w, h, vec![in_group(solid(px, w, h, fill), 1)]);
    f.groups = vec![LayerGroup {
        filter_count: 1,
        ..group(0, 1.0)
    }];
    f.filters = vec![GroupFilter::Blur { sigma }];
    f
}

/// The pool releases a texture no frame took for 2 frames, frames without effects counting; a frame
/// without effects and an empty pool touches no lock (one atomic load).
#[test]
fn the_pool_empties_after_two_frames_without_effects() {
    let c = compositor();
    let fx = blurred(W, H, [12.0, 8.0, 28.0, 16.0], [0.8, 0.4, 0.2, 1.0], 2.0);
    let plain = Frame::new(W, H, vec![solid([2.0, 2.0, 30.0, 20.0], W, H, [0.5; 4])]);
    let _ = fx.run(&c);
    let held = c.effect_textures.pooled();
    assert!(held > 0, "an effect frame gave its textures back");
    let _ = plain.run(&c);
    assert_eq!(c.effect_textures.pooled(), held, "1 idle frame keeps them");
    let _ = plain.run(&c);
    assert_eq!(c.effect_textures.pooled(), 0, "2 idle frames release them");
    // Back to effects: new textures, given back again.
    let _ = fx.run(&c);
    assert_eq!(c.effect_textures.pooled(), held);
}

/// Intermediates come in sides of whole buckets, so a blur whose radius animates (its window
/// growing by a px or two each frame) reuses its textures: no allocation after the first frame, and
/// each frame still equals the Gaussian of its own σ.
#[test]
fn an_animated_blur_radius_reuses_its_textures() {
    let c = compositor();
    let fill: Rgba = [0.3, 0.6, 0.9, 1.0];
    let mut first = None;
    for step in 0..6 {
        let sigma = 1.5 + 0.35 * step as f32;
        let f = blurred(W, H, [12.0, 8.0, 28.0, 16.0], fill, sigma);
        check(
            &f,
            2,
            |x, y| scale(fill, taps(sigma, x, 12, 28) * taps(sigma, y, 8, 16)),
            &format!("σ {sigma}"),
        );
        let n = c.effect_textures.allocated();
        // `check` used a compositor of its own; this one runs the frames in sequence.
        let _ = f.run(&c);
        let after = c.effect_textures.allocated();
        match first {
            None => first = Some(after),
            Some(a) => assert_eq!(after, a, "σ {sigma}: allocated again (before: {n})"),
        }
    }
    assert!(first.is_some_and(|a| a > 0));
}

/// The plan of a `w × h` frame with one group blurred at σ `sigma` over `px` (output px).
fn blur_plan(
    w: u32,
    h: u32,
    px: [f32; 4],
    sigma: f32,
) -> Result<Option<crate::effects::Plan>, oxtrope_core::PipelineError> {
    let f = blurred(w, h, px, [1.0; 4], sigma);
    let input = crate::CompositeInput {
        shots: &f.shots,
        groups: &f.groups,
        filters: &f.filters,
        layers: &f.layers,
        clips: &f.clips,
        textures: &f.textures,
        stages: &[],
        videos: &[],
    };
    crate::effects::plan(&input, w, h, false)
}

/// A window side past 16384 px stays code 2.
#[test]
fn a_blur_past_the_texture_limit_is_code_2() {
    let plan =
        |w: u32, h: u32, px: [f32; 4], sigma: f32| blur_plan(w, h, px, sigma).map(|p| p.is_some());
    let full = |w: u32, h: u32| [0.0, 0.0, w as f32, h as f32];
    // σ 3000 over content 20000 px wide reaches past the texture limit.
    let e = plan(64, 64, [-10000.0, -10000.0, 10064.0, 10064.0], 3000.0)
        .expect_err("past the texture limit");
    assert_eq!(e.exit_code(), 2, "{e}");
    assert!(e.to_string().contains("at most 16384 px a side"), "{e}");
    // A full 1080p frame at σ 300 is planned.
    assert!(plan(1920, 1080, full(1920, 1080), 300.0).expect("within the bound"));
}

/// A subtree's window is its content's bounds cut to the visible frame grown by the reach, and the
/// filters' results cut to what is read of them, so a large σ in a small frame allocates about the
/// frame, not a window of 2r + frame a side.
#[test]
fn an_offscreen_window_fits_the_content_within_the_frame() {
    use crate::effects::{Pass, Window};
    // (content px, σ, the window: x, y, w, h).
    for (px, sigma, want) in [
        // σ 1500 on a 512 frame: r = 4500, but the window is the content's bounds
        // (1 px of AA fringe around the frame).
        ([0.0, 0.0, 512.0, 512.0], 1500.0, (-1, -1, 514, 514)),
        // A small square in the middle: its blur reaches the whole frame.
        ([200.0, 200.0, 300.0, 300.0], 1500.0, (0, 0, 512, 512)),
        // Content far past the frame at σ 40 (s = 4, reach = 128): across, cut to the frame grown by the
        // reach; down, the frame its blur reaches.
        ([-3000.0, 100.0, 3512.0, 400.0], 40.0, (-128, 0, 768, 512)),
    ] {
        let plan = blur_plan(512, 512, px, sigma)
            .expect("planned")
            .expect("a plan");
        let windows: Vec<Window> = plan
            .passes
            .iter()
            .filter_map(|p| match p {
                Pass::Composite { window, .. } => Some(*window),
                _ => None,
            })
            .collect();
        let (x, y, w, h) = want;
        assert_eq!(windows, [Window { x, y, w, h }], "{px:?} σ {sigma}");
        let sides = (crate::effects::bucket(w), crate::effects::bucket(h));
        assert!(
            plan.textures
                .iter()
                .all(|t| t.w <= sides.0 && t.h <= sides.1),
            "{px:?} σ {sigma}: {:?}",
            plan.textures
        );
    }
}

/// A shared texture of `format` holding `texels` (u16 halves, `channels` per texel).
fn half_texture(
    c: &crate::Compositor,
    format: objc2_metal::MTLPixelFormat,
    w: u32,
    h: u32,
    channels: usize,
    texels: Option<&[u16]>,
) -> super::effects::Texture {
    use objc2_metal::{
        MTLDevice, MTLStorageMode, MTLTexture, MTLTextureDescriptor, MTLTextureUsage,
    };
    // SAFETY: a plain 2D descriptor with a valid format and small sizes.
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            format, w as usize, h as usize, false,
        )
    };
    desc.setStorageMode(MTLStorageMode::Shared);
    desc.setUsage(MTLTextureUsage::ShaderRead | MTLTextureUsage::ShaderWrite);
    let t = c
        .device
        .device()
        .newTextureWithDescriptor(&desc)
        .expect("texture");
    if let Some(data) = texels {
        assert_eq!(data.len(), w as usize * h as usize * channels);
        // SAFETY: `data` holds `h` rows of `w · channels` halves.
        unsafe {
            t.replaceRegion_mipmapLevel_withBytes_bytesPerRow(
                super::region(w, h),
                0,
                std::ptr::NonNull::new(data.as_ptr().cast_mut().cast()).expect("pointer"),
                w as usize * channels * 2,
            );
        }
    }
    t
}

fn read_halves(t: &super::effects::Texture, channels: usize) -> Vec<u16> {
    use objc2_metal::MTLTexture;
    let (w, h) = (t.width(), t.height());
    let mut out = vec![0u16; w * h * channels];
    // SAFETY: `out` holds `h` rows of `w · channels` halves; the texture is shared and the GPU
    // is done with it.
    unsafe {
        t.getBytes_bytesPerRow_fromRegion_mipmapLevel(
            std::ptr::NonNull::new(out.as_mut_ptr().cast()).expect("pointer"),
            w * channels * 2,
            super::region(w as u32, h as u32),
            0,
        );
    }
    out
}

/// The staged `blur` (threadgroup segments in chunks, one source read per texel and tile) gives the
/// bytes of `blur_direct`, the unstaged kernel (one thread per texel, every tap read from the
/// texture): on random RGBA16F texels, both axes, transparent and clamped edges, σ from below a
/// texel to past one chunk (r 2100: three chunks, weights in a buffer), sizes across tile edges;
/// and its alpha-only form (R16F) gives the alpha channel's.
#[test]
fn the_staged_blur_gives_the_bytes_of_the_direct_kernel() {
    use super::effects::{compile, encode_blur};
    use crate::effects::BlurMode;
    use objc2_metal::{
        MTLCommandBuffer, MTLCommandEncoder, MTLCommandQueue, MTLComputeCommandEncoder,
        MTLPixelFormat, MTLSize,
    };
    let c = compositor();
    let staged = compile(c.filters.library(), "blur").unwrap();
    let direct = compile(c.filters.library(), "blur_direct").unwrap();
    let device = c.device.device();
    let mut seed = 0x5eed_u64;
    let mut next = move || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        // A half in [0, 1]: subnormals and normals below 1, and 1.
        (seed % 0x3C01) as u16
    };
    let mut compared = 0usize;
    for (w, h) in [(37u32, 23u32), (300, 7), (7, 300), (513, 3)] {
        let src: Vec<u16> = (0..w * h * 4).map(|_| next()).collect();
        let input = half_texture(&c, MTLPixelFormat::RGBA16Float, w, h, 4, Some(&src));
        for sigma in [0.3f32, 1.0, 2.5, 7.3, 40.0, 700.0] {
            for clamp in [false, true] {
                let rgba = || half_texture(&c, MTLPixelFormat::RGBA16Float, w, h, 4, None);
                let red = || half_texture(&c, MTLPixelFormat::R16Float, w, h, 1, None);
                let (d1, d2, s1, s2, a1, a2) = (rgba(), rgba(), rgba(), rgba(), red(), red());
                let command = c.queue.commandBuffer().unwrap();
                let enc = command.computeCommandEncoder().unwrap();
                let weights = crate::effects::gaussian(sigma);
                let r = weights.len() as i32 - 1;
                let wbuf = super::new_buffer(device, &weights).unwrap();
                for (horizontal, from, to) in [(true, &input, &d1), (false, &d1, &d2)] {
                    let params: [i32; 3] = [r, i32::from(horizontal), i32::from(clamp)];
                    enc.setComputePipelineState(&direct);
                    // SAFETY: `blur_direct`'s textures (same size), `BlurDirectParams` (3 × 4
                    // bytes, copied now) and `r + 1` weights.
                    unsafe {
                        enc.setTexture_atIndex(Some(from), 0);
                        enc.setTexture_atIndex(Some(to), 1);
                        enc.setBytes_length_atIndex(std::ptr::NonNull::from(&params).cast(), 12, 0);
                        enc.setBuffer_offset_atIndex(Some(&wbuf), 0, 1);
                    }
                    enc.dispatchThreadgroups_threadsPerThreadgroup(
                        MTLSize {
                            width: (w as usize).div_ceil(16),
                            height: (h as usize).div_ceil(16),
                            depth: 1,
                        },
                        MTLSize {
                            width: 16,
                            height: 16,
                            depth: 1,
                        },
                    );
                }
                let all = [0, 0, w, h];
                for (horizontal, mode, from, to) in [
                    (true, BlurMode::Rgba, &input, &s1),
                    (false, BlurMode::Rgba, &s1, &s2),
                    (true, BlurMode::AlphaOfRgba, &input, &a1),
                    (false, BlurMode::Alpha, &a1, &a2),
                ] {
                    encode_blur(
                        &enc,
                        &staged,
                        device,
                        [from, to],
                        sigma,
                        horizontal,
                        clamp,
                        mode,
                        [w, h],
                        all,
                    )
                    .unwrap();
                }
                enc.endEncoding();
                command.commit();
                command.waitUntilCompleted();
                let what = format!("{w}x{h}, σ {sigma}, clamp {clamp}");
                assert_eq!(
                    read_halves(&s1, 4),
                    read_halves(&d1, 4),
                    "horizontal, {what}"
                );
                let direct_v = read_halves(&d2, 4);
                assert_eq!(read_halves(&s2, 4), direct_v, "vertical, {what}");
                let alpha: Vec<u16> = direct_v.chunks(4).map(|p| p[3]).collect();
                assert_eq!(read_halves(&a2, 1), alpha, "alpha only, {what}");
                compared += 1;
            }
        }
    }
    assert_eq!(compared, 48);
}

/// A blurred group in a video output (NV12, P010): Y at every pixel is the BT.709 luma of the
/// Gaussian of the content over the opaque black start.
#[test]
fn effects_write_their_values_to_nv12_and_p010() {
    use super::nv12_tests::{luma, luma10, run_nv12, run_p010};
    let c = compositor();
    let fill: Rgba = [0.8, 0.5, 0.2, 1.0];
    let sigma = 2.0f32;
    let f = blurred(W, H, [12.0, 8.0, 28.0, 16.0], fill, sigma);
    let want = |x: u32, y: u32| {
        let k = taps(sigma, i64::from(x), 12, 28) * taps(sigma, i64::from(y), 8, 16);
        [fill[0] * k, fill[1] * k, fill[2] * k]
    };
    let nv12 = run_nv12(&c, &f);
    let p010 = run_p010(&c, &f);
    for y in 0..H {
        for x in 0..W {
            let rgb = want(x, y);
            let (g8, w8) = (nv12.y(x, y), luma(rgb));
            assert!(
                f64::from(g8).sub_abs(w8) <= 1.0,
                "NV12 ({x}, {y}): {g8}, want {w8:.2}"
            );
            let (g10, w10) = (p010.y(x, y), luma10(rgb));
            assert!(
                f64::from(g10).sub_abs(w10) <= 2.0,
                "P010 ({x}, {y}): {g10}, want {w10:.2}"
            );
        }
    }
}

trait SubAbs {
    fn sub_abs(self, o: f64) -> f64;
}

impl SubAbs for f64 {
    fn sub_abs(self, o: f64) -> f64 {
        (self - o).abs()
    }
}

/// In a video output the frame's accumulator starts opaque black, so a backdrop over a half-empty
/// frame blurs red into black (not into transparency).
#[test]
fn a_video_backdrop_starts_from_opaque_black() {
    use super::nv12_tests::{luma, run_nv12};
    let c = compositor();
    let red: Rgba = [0.9, 0.1, 0.1, 1.0];
    let sigma = 2.0f32;
    let mut f = Frame::new(
        W,
        H,
        vec![
            solid([0.0, 0.0, 20.0, H as f32], W, H, red),
            in_group(
                base(CompositeLayer::BACKDROP, [10.0, 2.0, 30.0, 10.0], W, H),
                1,
            ),
        ],
    );
    f.shots = vec![PanelTransform::PANEL];
    f.groups = vec![LayerGroup {
        backdrop: sigma,
        ..group(0, 1.0)
    }];
    let under = |x: i64| if x < 20 { red } else { [0.0, 0.0, 0.0, 1.0] };
    let out = run_nv12(&c, &f);
    for y in 0..H {
        for x in 0..W {
            let (xi, yi) = (i64::from(x), i64::from(y));
            let px = if (10..30).contains(&xi) && (2..10).contains(&yi) {
                clamped(sigma, xi, W as i64, under)
            } else {
                under(xi)
            };
            let want = luma([px[0], px[1], px[2]]);
            let got = out.y(x, y);
            assert!(
                f64::from(got).sub_abs(want) <= 1.0,
                "({x}, {y}): {got}, want {want:.2}"
            );
        }
    }
}

/// A blurred group reaching past the frame's top-left corner: its window starts at a negative
/// origin (unbounded), so the content outside the frame blurs in.
#[test]
fn a_window_past_the_frame_origin_blurs_the_content_outside_in() {
    let fill: Rgba = [0.2, 0.7, 0.4, 1.0];
    let sigma = 2.0f32;
    let f = blurred(W, H, [-6.0, -4.0, 6.0, 5.0], fill, sigma);
    check(
        &f,
        2,
        |x, y| scale(fill, taps(sigma, x, -6, 6) * taps(sigma, y, -4, 5)),
        "negative origin",
    );
}

/// A masked group inside a `<Shot>` scaled by 0.5: the mask is drawn and sampled in the shot's
/// px, so it cuts the content where it lies in the shot (edges on whole output px).
#[test]
fn a_mask_inside_a_scaled_shot_cuts_in_the_shots_px() {
    let fill: Rgba = [0.9, 0.3, 0.1, 1.0];
    let bg: Rgba = [0.0, 0.1, 0.3, 1.0];
    // Shot px: content [8, 72) × [4, 40), mask [8, 40) × [4, 40) of alpha 0.6.
    let mut f = Frame::new(
        W,
        H,
        vec![
            solid([0.0, 0.0, W as f32, H as f32], W, H, bg),
            CompositeLayer {
                shot_idx: 1,
                ..in_group(solid([8.0, 4.0, 40.0, 40.0], W, H, [0.6; 4]), 2)
            },
            CompositeLayer {
                shot_idx: 1,
                ..in_group(solid([8.0, 4.0, 72.0, 40.0], W, H, fill), 1)
            },
        ],
    );
    f.shots = vec![
        PanelTransform::PANEL,
        PanelTransform {
            scale: 0.5,
            ..PanelTransform::IDENTITY
        },
    ];
    f.groups = vec![
        LayerGroup {
            mask: Some(GroupMask {
                group: 2,
                luma: false,
                destination_out: false,
            }),
            ..group(0, 1.0)
        },
        group(1, 1.0),
    ];
    check(
        &f,
        1,
        |x, y| {
            // Scaled about the frame's centre (20, 12): shot px p shows at 20 + (p − 20)/2,
            // 12 + (p − 12)/2, the shot cut to its frame (shot px [0, 40) × [0, 24)).
            let content = (14..40).contains(&x) && (8..18).contains(&y);
            let m = if (14..30).contains(&x) { 0.6 } else { 0.0 };
            if content {
                over(scale(fill, m), bg)
            } else {
                bg
            }
        },
        "mask in a scaled shot",
    );
}

/// A backdrop inside a blurred group, at the frame's left edge: its source is cut to the frame
/// (shot px) and repeats the frame's edge texels, not the edge of the group's texture (which
/// reaches past the frame by the outer blur's reach); then the outer blur.
#[test]
fn a_backdrop_inside_a_blurred_group_repeats_the_frames_edge() {
    let red: Rgba = [0.9, 0.1, 0.1, 1.0];
    let (inner, outer) = (2.0f32, 1.0f32);
    let mut f = Frame::new(
        W,
        H,
        vec![
            in_group(solid([0.0, 0.0, 20.0, H as f32], W, H, red), 1),
            in_group(
                base(CompositeLayer::BACKDROP, [0.0, 2.0, 12.0, 10.0], W, H),
                2,
            ),
        ],
    );
    f.groups = vec![
        LayerGroup {
            filter_count: 1,
            ..group(0, 1.0)
        },
        LayerGroup {
            backdrop: inner,
            ..group(1, 1.0)
        },
    ];
    f.filters = vec![GroupFilter::Blur { sigma: outer }];
    let under = |x: i64| if (0..20).contains(&x) { red } else { [0.0; 4] };
    // The group's content: the red, its backdrop area replaced by the clamped blur.
    let content = |x: i64, y: i64| -> Rgba {
        if !(0..W as i64).contains(&x) || !(0..H as i64).contains(&y) {
            return [0.0; 4];
        }
        if (0..12).contains(&x) && (2..10).contains(&y) {
            clamped(inner, x, W as i64, under)
        } else {
            under(x)
        }
    };
    let w = gaussian(outer);
    let r = w.len() as i64 - 1;
    check(
        &f,
        2,
        |x, y| {
            let mut acc = [0.0; 4];
            for j in -r..=r {
                for i in -r..=r {
                    let k = w[i.unsigned_abs() as usize] * w[j.unsigned_abs() as usize];
                    acc = add(acc, scale(content(x + i, y + j), k));
                }
            }
            acc
        },
        "backdrop in a blurred group",
    );
}

/// GPU time of a full-frame blur, 50 warmup frames and 100 measured on a quiet machine.
#[test]
#[ignore = "a measurement, run by hand"]
#[allow(clippy::print_stdout)]
fn blur_time_full_frame() {
    let c = compositor();
    for (w, h) in [(1920, 1080), (3840, 2160)] {
        for sigma in [50.0f32, 150.0, 300.0] {
            let f = blurred(
                w,
                h,
                [0.0, 0.0, w as f32, h as f32],
                [0.3, 0.6, 0.9, 1.0],
                sigma,
            );
            let mut times: Vec<f64> = (0..150)
                .map(|_| {
                    let _ = f.run(&c);
                    f64::from_bits(c.last_gpu_seconds.load(Relaxed)) * 1e3
                })
                .skip(50)
                .collect();
            times.sort_by(f64::total_cmp);
            println!(
                "blur_time_full_frame {w}x{h} full-frame group σ {sigma}: median {:.3} ms, min {:.3} ms, max {:.3} ms over {} frames",
                times[times.len() / 2],
                times[0],
                times[times.len() - 1],
                times.len()
            );
        }
    }
}
