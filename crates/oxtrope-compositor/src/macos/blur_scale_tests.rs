//! The blur above the exact threshold: a blur, a drop shadow's blur and a backdrop blur of σ past
//! `EXACT_BLUR_MAX_SIGMA` run at a reduced resolution and are scaled back. Expected pixels: the exact
//! Gaussian computed here in f64 (a CPU reference over px-aligned rectangles, by prefix sums of its
//! weights), or the compositor's own exact path forced on; the CLI tests compare the ReducedBlur
//! scene with `oxtrope diff`.

use super::effects_tests::{Rgba, blurred, gaussian, group, in_group, over, scale};
use super::tests::{Frame, Out, base, compositor, solid};
use oxtrope_core::{CompositeLayer, GroupFilter, LayerGroup};

/// The weight of the taps of the exact Gaussian of `sigma` at each `x` in `xs` that land in
/// `[lo, hi)` (a px-aligned span of content, transparent past it), by prefix sums.
fn profile(sigma: f32, lo: i64, hi: i64, xs: std::ops::Range<i64>) -> Vec<f64> {
    let w = gaussian(sigma);
    let r = w.len() as i64 - 1;
    // `cum[k]` = Σ w|i| for i in −r .. k − r (exclusive).
    let mut cum = vec![0.0; (2 * r + 2) as usize];
    for i in -r..=r {
        let k = (i + r) as usize;
        cum[k + 1] = cum[k] + w[i.unsigned_abs() as usize];
    }
    // Σ w|i| for i in [a, b] ∩ [−r, r].
    let span = |a: i64, b: i64| -> f64 {
        let (a, b) = (a.max(-r), b.min(r));
        if a > b {
            0.0
        } else {
            cum[(b + r + 1) as usize] - cum[(a + r) as usize]
        }
    };
    xs.map(|x| span(lo - x, hi - 1 - x)).collect()
}

/// How far an output is from the expected premultiplied pixels: the largest channel difference in
/// 8-bit levels, the pixels off by more than 1 level.
struct Errors {
    max: u8,
    over_1: usize,
}

fn errors(out: &Out, w: u32, h: u32, want: impl Fn(i64, i64) -> Rgba) -> Errors {
    let mut e = Errors { max: 0, over_1: 0 };
    for y in 0..h {
        for x in 0..w {
            let got = out.rgba8(x, y);
            let px =
                want(i64::from(x), i64::from(y)).map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
            let d = got
                .iter()
                .zip(&px)
                .map(|(g, w)| g.abs_diff(*w))
                .max()
                .unwrap_or(0);
            e.max = e.max.max(d);
            e.over_1 += usize::from(d > 1);
        }
    }
    e
}

/// A full 4K frame blurred at σ 200 renders and stays within 2 levels of the exact Gaussian
/// everywhere.
#[test]
fn a_full_4k_frame_blurs_at_sigma_200() {
    let (w, h) = (3840u32, 2160u32);
    let fill: Rgba = [0.3, 0.6, 0.9, 1.0];
    let sigma = 200.0f32;
    let f = blurred(w, h, [0.0, 0.0, w as f32, h as f32], fill, sigma);
    let c = compositor();
    let out = f
        .try_run(
            &c,
            oxtrope_core::OutputTarget::Bgra8 {
                premultiplied: true,
            },
        )
        .expect("a full 4K frame at σ 200 renders");
    let px = profile(sigma, 0, i64::from(w), 0..i64::from(w));
    let py = profile(sigma, 0, i64::from(h), 0..i64::from(h));
    let e = errors(&out, w, h, |x, y| {
        scale(fill, px[x as usize] * py[y as usize])
    });
    assert!(
        e.max <= 2,
        "largest difference {} levels ({} px over 1)",
        e.max,
        e.over_1
    );
}

/// A drop shadow above the threshold: the content's alpha blurred at a reduced resolution, moved by
/// the offset, under the content; a 4K frame at σ 200 renders within 2 levels of the exact
/// Gaussian.
#[test]
fn a_drop_shadow_above_the_threshold_renders_within_the_bound() {
    let (w, h) = (3840u32, 2160u32);
    let fill: Rgba = [0.2, 0.6, 0.4, 0.8];
    let shadow: Rgba = [0.0, 0.0, 0.25, 0.5];
    let sigma = 200.0f32;
    let (dx, dy) = (40i64, 30i64);
    let rect = [800i64, 500, 3000, 1600];
    let mut f = Frame::new(
        w,
        h,
        vec![in_group(solid(rect.map(|v| v as f32), w, h, fill), 1)],
    );
    f.groups = vec![LayerGroup {
        filter_count: 1,
        ..group(0, 1.0)
    }];
    f.filters = vec![GroupFilter::DropShadow {
        offset: [dx as f32, dy as f32],
        sigma,
        color: shadow.map(|v| v as f32),
    }];
    let c = compositor();
    let out = f
        .try_run(
            &c,
            oxtrope_core::OutputTarget::Bgra8 {
                premultiplied: true,
            },
        )
        .expect("a drop shadow at σ 200 on a 4K frame renders");
    let px = profile(sigma, rect[0], rect[2], -dx..i64::from(w) - dx);
    let py = profile(sigma, rect[1], rect[3], -dy..i64::from(h) - dy);
    let e = errors(&out, w, h, |x, y| {
        let inside = (rect[0]..rect[2]).contains(&x) && (rect[1]..rect[3]).contains(&y);
        let content = if inside { fill } else { [0.0; 4] };
        over(
            content,
            scale(shadow, px[x as usize] * py[y as usize] * fill[3]),
        )
    });
    assert!(
        e.max <= 2,
        "largest difference {} levels ({} px over 1)",
        e.max,
        e.over_1
    );
}

/// A backdrop blur above the threshold: a full 4K frame's backdrop, red left and blue right,
/// blurred at σ 200 with the frame's edge texels repeated, within 2 levels of the exact Gaussian.
#[test]
fn a_backdrop_blur_above_the_threshold_renders_within_the_bound() {
    let (w, h) = (3840u32, 2160u32);
    let red: Rgba = [0.9, 0.1, 0.1, 1.0];
    let blue: Rgba = [0.1, 0.2, 0.8, 1.0];
    let sigma = 200.0f32;
    let (wf, hf) = (w as f32, h as f32);
    let mut f = Frame::new(
        w,
        h,
        vec![
            solid([0.0, 0.0, wf / 2.0, hf], w, h, red),
            solid([wf / 2.0, 0.0, wf, hf], w, h, blue),
            in_group(base(CompositeLayer::BACKDROP, [0.0, 0.0, wf, hf], w, h), 1),
        ],
    );
    f.groups = vec![LayerGroup {
        backdrop: sigma,
        ..group(0, 1.0)
    }];
    let c = compositor();
    let out = f
        .try_run(
            &c,
            oxtrope_core::OutputTarget::Bgra8 {
                premultiplied: true,
            },
        )
        .expect("a backdrop blur at σ 200 on a 4K frame renders");
    // The taps left of the middle (the left edge repeated is red too).
    let half = i64::from(w / 2);
    let left = profile(sigma, i64::MIN / 4, half, 0..i64::from(w));
    let e = errors(&out, w, h, |x, _| {
        let k = left[x as usize];
        std::array::from_fn(|i| red[i] * k + blue[i] * (1.0 - k))
    });
    assert!(
        e.max <= 2,
        "largest difference {} levels ({} px over 1)",
        e.max,
        e.over_1
    );
}

/// Byte equality below and at the threshold, then within two levels at the coarsest reductions.
#[test]
fn blur_matches_exact_at_reduction_boundaries() {
    let mut c = compositor();
    let (w, h) = (279, 197);
    for sigma in [1.5, 16., 16.001, 32.01, 64.01, 128.01] {
        let f = blurred(w, h, [9., 13., 202., 171.], [0.8, 0.2, 0.7, 0.8], sigma);
        c.force_exact = true;
        let reference = f.run(&c);
        c.force_exact = false;
        let out = f.run(&c);
        if sigma <= 16. {
            assert!(reference.bgra == out.bgra, "σ {sigma}");
        }
        let max = reference
            .bgra
            .iter()
            .zip(&out.bgra)
            .map(|(a, b)| a.abs_diff(*b))
            .max()
            .unwrap();
        assert!(max <= 2, "σ {sigma}: {max} levels");
    }
}

/// Moving the box must leave its interior unchanged. Two-pixel stripes swap phase at x = 500. A
/// box-relative reduction grid would average the two white stripes there together for only one box.
#[test]
fn the_reduced_backdrop_grid_is_anchored_to_the_frame() {
    let c = compositor();
    let (w, h) = (1024, 64);
    let render = |left: f32| {
        let mut layers = vec![solid([0., 0., 1024., 64.], w, h, [0., 0., 0., 1.])];
        for i in (0..w).step_by(4) {
            let x = if i < 500 { i } else { i + 2 } as f32;
            layers.push(solid([x, 0., x + 2., 64.], w, h, [1.; 4]));
        }
        layers.push(in_group(
            base(CompositeLayer::BACKDROP, [left, 0., 768., 64.], w, h),
            1,
        ));
        let mut f = Frame::new(w, h, layers);
        f.groups = vec![LayerGroup {
            backdrop: 32.01,
            ..group(0, 1.)
        }];
        f.run(&c)
    };
    let a = render(305.);
    for b in [render(307.), render(311.)] {
        for x in 460..540 {
            assert_eq!(a.rgba8(x, 32), b.rgba8(x, 32), "x = {x}");
        }
    }
}

/// A comparison with exact pixels alone would also pass if no blur were reduced.
#[test]
fn each_spatial_filter_reduces_only_above_the_threshold() {
    use crate::effects::Pass;
    let (w, h) = (128, 64);
    let rect = [0., 0., 128., 64.];
    for sigma in [16.0, 16.001] {
        let blur = blurred(w, h, rect, [1.; 4], sigma);
        let mut shadow = blurred(w, h, rect, [1.; 4], sigma);
        shadow.filters = vec![GroupFilter::DropShadow {
            offset: [1., 1.],
            sigma,
            color: [0., 0., 0., 1.],
        }];
        let mut backdrop = Frame::new(
            w,
            h,
            vec![
                solid(rect, w, h, [1.; 4]),
                in_group(base(CompositeLayer::BACKDROP, rect, w, h), 1),
            ],
        );
        backdrop.groups = vec![LayerGroup {
            backdrop: sigma,
            ..group(0, 1.)
        }];
        for f in [blur, shadow, backdrop] {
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
            let plan = crate::effects::plan(&input, w, h, false).unwrap().unwrap();
            let passes: Vec<_> = plan
                .passes
                .iter()
                .filter_map(|p| match p {
                    Pass::Scale { params, .. } if params.expand == 0. => Some("reduce"),
                    Pass::Scale { params, .. } => {
                        assert_eq!(params.expand, 2.);
                        Some("expand")
                    }
                    Pass::Blur {
                        horizontal,
                        sigma: sd,
                        ..
                    } => {
                        if sigma > 16. {
                            assert!(*sd < sigma / 2.);
                        } else {
                            assert_eq!(*sd, sigma);
                        }
                        Some(if *horizontal {
                            "horizontal"
                        } else {
                            "vertical"
                        })
                    }
                    _ => None,
                })
                .collect();
            if sigma > 16. {
                assert_eq!(passes, ["reduce", "horizontal", "vertical", "expand"]);
            } else {
                assert_eq!(passes, ["horizontal", "vertical"]);
            }
        }
    }
}
