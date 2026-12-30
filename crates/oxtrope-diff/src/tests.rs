//! The metrics on known image pairs.

use super::*;
use std::path::PathBuf;

fn testdata(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("testdata")
        .join(name)
}

/// An opaque `w × h` image whose pixel is `f(x, y)`.
fn rgb(w: usize, h: usize, f: impl Fn(usize, usize) -> [u8; 3]) -> Image {
    rgba(w, h, |x, y| {
        let [r, g, b] = f(x, y);
        [r, g, b, 255]
    })
}

fn rgba(w: usize, h: usize, f: impl Fn(usize, usize) -> [u8; 4]) -> Image {
    let rgba = (0..w * h).flat_map(|i| f(i % w, i / w)).collect();
    Image {
        width: w,
        height: h,
        rgba,
    }
}

fn pixel(rgb: &[u8], w: usize, x: usize, y: usize) -> [u8; 3] {
    let i = (y * w + x) * 3;
    [rgb[i], rgb[i + 1], rgb[i + 2]]
}

const W: usize = 96;
const H: usize = 64;
const FG: [u8; 3] = [255, 255, 255];
const BG: [u8; 3] = [20, 20, 30];

/// Text-like strokes in pixel coordinates: vertical bars 1.2–3 px wide, a horizontal bar, a
/// diagonal stroke, a ring and a dot. `skip` leaves out shapes (missing strokes).
fn inside(x: f64, y: f64, skip: &[usize]) -> bool {
    let shapes: [&dyn Fn(f64, f64) -> bool; 8] = [
        &|x, y| (10.0..11.2).contains(&x) && (8.0..40.0).contains(&y),
        &|x, y| (16.0..18.0).contains(&x) && (8.0..40.0).contains(&y),
        &|x, y| (22.0..24.6).contains(&x) && (8.0..40.0).contains(&y),
        &|x, y| (28.0..31.0).contains(&x) && (8.0..40.0).contains(&y),
        &|x, y| (10.0..60.0).contains(&x) && (44.0..46.0).contains(&y),
        // The segment (60, 8)–(85, 40), 2 px thick.
        &|x, y| {
            let (dx, dy) = (25.0, 32.0);
            let t = (((x - 60.0) * dx + (y - 8.0) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
            (x - 60.0 - t * dx).hypot(y - 8.0 - t * dy) <= 1.0
        },
        &|x, y| ((x - 75.0).hypot(y - 50.0) - 8.0).abs() <= 1.2,
        &|x, y| (x - 40.0).hypot(y - 54.0) <= 1.5,
    ];
    shapes
        .iter()
        .enumerate()
        .any(|(i, s)| !skip.contains(&i) && s(x, y))
}

/// The strokes moved right by `dx` px, antialiased by 8×8 supersampling, `fg` over `BG`, the
/// coverage raised to `gamma` (a different antialiasing curve).
fn strokes(dx: f64, fg: [u8; 3], gamma: f64, skip: &[usize]) -> Image {
    rgb(W, H, |x, y| {
        let mut n = 0;
        for sy in 0..8 {
            for sx in 0..8 {
                let (px, py) = (
                    x as f64 + (sx as f64 + 0.5) / 8.0,
                    y as f64 + (sy as f64 + 0.5) / 8.0,
                );
                n += usize::from(inside(px - dx, py, skip));
            }
        }
        let cov = (n as f64 / 64.0).powf(gamma);
        std::array::from_fn(|c| {
            (f64::from(BG[c]) + cov * (f64::from(fg[c]) - f64::from(BG[c]))).round() as u8
        })
    })
}

/// A deterministic noise texture (an LCG) from `seed`.
fn noise(seed: u64) -> Image {
    let mut s = seed;
    let rgba = (0..W * H * 4)
        .map(|i| {
            if i % 4 == 3 {
                return 255;
            }
            s = s
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (s >> 56) as u8
        })
        .collect();
    Image {
        width: W,
        height: H,
        rgba,
    }
}

#[test]
fn identical_images_have_ssim_1_psnr_null_p99_0_pct_0() {
    let a = read_png(&testdata("ref.png")).unwrap();
    let m = compare(&a, &a).unwrap().metrics;
    assert_eq!(
        (m.ssim, m.psnr, m.p99, m.pct_over_12),
        (Some(1.0), None, 0, 0.0)
    );
    assert_eq!((m.width, m.height, m.alpha), (98, 66, false));
    assert_eq!(
        m.to_json(),
        "{\"ssim\":1,\"psnr\":null,\"p99\":0,\"largest_cluster_over_12\":0,\"pct_over_12\":0,\"width\":98,\"height\":66,\"alpha\":false}"
    );
}

#[test]
fn ssim_and_psnr_have_the_x264_formula_values_on_a_fixed_pair() {
    // The x264-form SSIM (mean of R, G, B) and the RGB PSNR of this pair, 0.791593 and
    // 29.421302, were computed by an independent implementation of the same formulas (ffmpeg
    // 9.0.2's `ssim` and `psnr` filters on `format=gbrp`); a check of the arithmetic, not a
    // fallback. The pair: `testsrc2=s=99x66` (FFmpeg makes it 98×66) and
    // the same frame through `gblur=sigma=0.5,noise=alls=4:allf=t:all_seed=7`. 98×66 (neither
    // a multiple of 4) also checks the columns and rows past the last 4×4 block.
    let a = read_png(&testdata("ref.png")).unwrap();
    let b = read_png(&testdata("test.png")).unwrap();
    let m = compare(&a, &b).unwrap().metrics;
    let ssim = m.ssim.unwrap();
    assert!((ssim - 0.791593).abs() < 1e-6, "ssim {ssim}");
    let psnr = m.psnr.unwrap();
    assert!((psnr - 29.421302).abs() < 1e-6, "psnr {psnr}");
    // Symmetric: the formula is (a and b swapped give the same value).
    assert_eq!(compare(&b, &a).unwrap().metrics.ssim, m.ssim);
}

#[test]
fn antialiasing_and_shifts_up_to_1_px_stay_inside_the_neighbourhood() {
    // Without the 1.2 px bar (shape 0): see the next test.
    let a = strokes(0.0, FG, 1.0, &[0]);
    for (what, b) in [
        ("¼ px", strokes(0.25, FG, 1.0, &[0])),
        ("½ px", strokes(0.5, FG, 1.0, &[0])),
        ("1 px", strokes(1.0, FG, 1.0, &[0])),
        ("gamma 1.4", strokes(0.0, FG, 1.4, &[0])),
    ] {
        let m = compare(&a, &b).unwrap().metrics;
        assert_eq!((m.p99, m.largest_cluster_over_12), (0, 0), "{what}: {m:?}");
        // The plain per-pixel difference would see them: these pairs are not identical.
        assert!(m.psnr.is_some() && m.ssim.unwrap() < 1.0, "{what}");
    }
}

/// A known limit of the two-sided Δ: a stroke about 1 px wide moved by a fraction of a pixel
/// changes its peak (the 1.2 px bar: one pixel at full coverage becomes 0.75 + 0.45), and the
/// reference's peak lies outside the moved stroke's range by more than 12 along the whole stroke.
/// A 1 px move and a different antialiasing curve stay inside.
#[test]
fn a_subpixel_move_of_a_1_px_stroke_is_a_cluster_its_length() {
    let bar = |dx, gamma| strokes(dx, FG, gamma, &[1, 2, 3, 4, 5, 6, 7]);
    let cluster = |dx, gamma| {
        compare(&bar(0.0, 1.0), &bar(dx, gamma))
            .unwrap()
            .metrics
            .largest_cluster_over_12
    };
    assert_eq!(cluster(0.25, 1.0), 32);
    assert_eq!(cluster(0.5, 1.0), 32);
    assert_eq!(cluster(1.0, 1.0), 0);
    assert_eq!(cluster(0.0, 1.4), 0);
}

#[test]
fn a_recoloured_missing_or_3_px_shifted_stroke_is_caught() {
    let a = strokes(0.0, FG, 1.0, &[]);
    for (what, b) in [
        ("recoloured", strokes(0.0, [255, 220, 0], 1.0, &[])),
        ("missing 3 px bar", strokes(0.0, FG, 1.0, &[3])),
        ("missing ring", strokes(0.0, FG, 1.0, &[6])),
        ("3 px", strokes(3.0, FG, 1.0, &[])),
        // The threshold for 2D scenes is 25 px.
        (
            "missing word (the four bars)",
            strokes(0.0, FG, 1.0, &[0, 1, 2, 3]),
        ),
    ] {
        let m = compare(&a, &b).unwrap().metrics;
        assert!(m.largest_cluster_over_12 > 25, "{what}: {m:?}");
    }
    // A recoloured caption fills the strokes: high P99 too.
    let m = compare(&a, &strokes(0.0, [255, 220, 0], 1.0, &[]))
        .unwrap()
        .metrics;
    assert!(m.p99 > 100, "{m:?}");
}

/// Both directions: a missing stroke at most 2 px wide has background in the reference's
/// neighbourhoods, but the reference's stroke lies outside `b`'s.
#[test]
fn a_missing_thin_stroke_is_caught_both_ways() {
    let a = strokes(0.0, FG, 1.0, &[]);
    let bar = compare(&a, &strokes(0.0, FG, 1.0, &[1])).unwrap().metrics;
    assert!(bar.largest_cluster_over_12 > 25, "{bar:?}");
    let dot = compare(&a, &strokes(0.0, FG, 1.0, &[7])).unwrap().metrics;
    assert!(dot.largest_cluster_over_12 > 0, "{dot:?}");
    // Symmetric: the extra stroke in b is the same cluster.
    let extra = compare(&strokes(0.0, FG, 1.0, &[1]), &a).unwrap().metrics;
    assert_eq!(extra.largest_cluster_over_12, bar.largest_cluster_over_12);
}

#[test]
fn the_largest_cluster_is_8_connected() {
    // A diagonal of 10 pixels touches only at corners: one cluster of 10 (4-connected it would be
    // ten of 1); a separate 3×3 block is 9.
    let a = rgb(24, 16, |_, _| [0; 3]);
    let b = rgb(24, 16, |x, y| {
        if (x < 10 && y == x) || ((18..21).contains(&x) && (10..13).contains(&y)) {
            [200; 3]
        } else {
            [0; 3]
        }
    });
    let m = compare(&a, &b).unwrap().metrics;
    assert_eq!(m.largest_cluster_over_12, 10, "{m:?}");
}

#[test]
fn a_solid_colour_change_is_100_pct() {
    let a = rgb(16, 16, |_, _| [100, 100, 100]);
    let b = rgb(16, 16, |_, _| [200, 100, 100]);
    let m = compare(&a, &b).unwrap().metrics;
    assert_eq!((m.pct_over_12, m.p99), (100.0, 100));
    assert!(m.ssim.unwrap() < 0.99, "ssim {:?}", m.ssim);
    // MSE = 100² / 3 (one channel of three).
    let expected = 10.0 * (255.0f64 * 255.0 / (100.0 * 100.0 / 3.0)).log10();
    assert!((m.psnr.unwrap() - expected).abs() < 1e-9);
    // A change of 12 is not over 12.
    let near = compare(&a, &rgb(16, 16, |_, _| [112, 88, 100]))
        .unwrap()
        .metrics;
    assert_eq!((near.pct_over_12, near.p99), (0.0, 12));
}

#[test]
fn unrelated_noise_textures_are_far_apart() {
    let m = compare(&noise(1), &noise(2)).unwrap().metrics;
    // Random neighbourhoods span much of 0–255, so many values fall inside: 55.2% over 12 here.
    assert!(m.pct_over_12 > 10.0, "{m:?}");
    assert!(m.ssim.unwrap() < 0.2, "{m:?}");
}

#[test]
fn the_tolerant_delta_is_the_distance_outside_the_3x3_range() {
    // a: a column of 100 at x = 4 on 0. b at (5, 2) = 150: the range there is [0, 100] → 50; at
    // (7, 2) = 30: the range is [0, 0] → 30; at (4, 2) = 60: inside → 0.
    let a = rgb(10, 8, |x, _| if x == 4 { [100; 3] } else { [0; 3] });
    let b = rgb(10, 8, |x, y| match (x, y) {
        (5, 2) => [150, 0, 0],
        (7, 2) => [0, 30, 0],
        (4, 2) => [60, 60, 60],
        (4, _) => [100; 3],
        _ => [0; 3],
    });
    let c = compare(&a, &b).unwrap();
    assert_eq!(
        (c.delta_at(5, 2), c.delta_at(7, 2), c.delta_at(4, 2)),
        (50, 30, 0)
    );
    // Borders are replicated: the corner's range is its own 2×2.
    let corner = rgb(
        10,
        8,
        |x, y| if (x, y) == (0, 0) { [9, 0, 0] } else { [0; 3] },
    );
    assert_eq!(compare(&a, &corner).unwrap().delta_at(0, 0), 9);
    // The other way: a's column missing from b is outside b's range [0, 0].
    let empty = rgb(10, 8, |_, _| [0; 3]);
    assert_eq!(compare(&a, &empty).unwrap().delta_at(4, 3), 100);
}

/// `round((c·α + bg·(255 − α)) / 255)` written out on its own.
fn composite(c: u8, a: u8, bg: u8) -> u8 {
    let (c, a, bg) = (f64::from(c), f64::from(a), f64::from(bg));
    ((c * a + bg * (255.0 - a)) / 255.0).round() as u8
}

#[test]
fn rgba_goes_over_black_and_over_white() {
    let a = rgba(40, 24, |x, y| {
        [
            (x * 6) as u8,
            (y * 10) as u8,
            200,
            ((x * 40 + y) % 256) as u8,
        ]
    });
    for bg in [0, 255] {
        let flat = over(&a, bg);
        for (i, p) in a.rgba.as_chunks::<4>().0.iter().enumerate() {
            let expected: [u8; 3] = std::array::from_fn(|c| composite(p[c], p[3], bg));
            assert_eq!(pixel(&flat, 40, i % 40, i / 40), expected);
        }
    }
    let m = compare(&a, &a).unwrap().metrics;
    assert_eq!(
        (m.ssim, m.psnr, m.p99, m.pct_over_12, m.alpha),
        (Some(1.0), None, 0, 0.0, true)
    );
    // The opaque composite over black is identical to `a` over black (SSIM 1, PSNR null, the rest
    // 0) but not over white: every metric must be the white pass's, the worse one.
    let flat = Image {
        width: 40,
        height: 24,
        rgba: over(&a, 0)
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|&[r, g, b]| [r, g, b, 255])
            .collect(),
    };
    let m = compare(&a, &flat).unwrap().metrics;
    assert!(m.alpha, "{m:?}");
    assert!(
        (m.ssim.unwrap() - -0.3139282879853689).abs() < 1e-12,
        "{m:?}"
    );
    assert!((m.psnr.unwrap() - 4.531658656137857).abs() < 1e-12, "{m:?}");
    assert_eq!((m.p99, m.largest_cluster_over_12), (246, 908), "{m:?}");
    assert!((m.pct_over_12 - 94.58333333333333).abs() < 1e-9, "{m:?}");
}

#[test]
fn an_alpha_only_difference_shows_on_every_pixel_by_at_least_half() {
    // Flat colours, α 200 against α 160 (Δα 40): over black Δ = c·Δα/255, over white
    // (255 − c)·Δα/255, so one of them is ≥ Δα/2 = 20 whatever the colour.
    for c in [0u8, 64, 128, 200, 255] {
        let a = rgba(16, 16, |_, _| [c, 255 - c, c / 2, 200]);
        let b = rgba(16, 16, |_, _| [c, 255 - c, c / 2, 160]);
        let cmp = compare(&a, &b).unwrap();
        assert!(cmp.metrics.alpha);
        for y in 0..16 {
            for x in 0..16 {
                assert!(cmp.delta_at(x, y) >= 20, "colour {c} at ({x}, {y})");
            }
        }
        assert_eq!(cmp.metrics.pct_over_12, 100.0, "colour {c}");
    }
    // White over transparent: invisible over white, all of it over black.
    let a = rgba(16, 16, |_, _| [255, 255, 255, 255]);
    let b = rgba(16, 16, |_, _| [255, 255, 255, 0]);
    let m = compare(&a, &b).unwrap().metrics;
    assert_eq!((m.p99, m.pct_over_12), (255, 100.0));
}

#[test]
fn p99_is_the_nearest_rank() {
    let a = rgb(10, 10, |_, _| [0; 3]);
    // 1 pixel of 100 differs: 99% do not exceed 0.
    let one = rgb(
        10,
        10,
        |x, y| if (x, y) == (0, 0) { [50, 0, 0] } else { [0; 3] },
    );
    assert_eq!(compare(&a, &one).unwrap().metrics.p99, 0);
    // 2 pixels differ: the 99th pixel by rank has Δ 50.
    let two = rgb(
        10,
        10,
        |x, y| if y == 0 && x < 2 { [0, 0, 50] } else { [0; 3] },
    );
    assert_eq!(compare(&a, &two).unwrap().metrics.p99, 50);
}

#[test]
fn a_size_mismatch_and_an_empty_image_are_usage_errors() {
    let e = compare(&rgb(64, 64, |_, _| [0; 3]), &rgb(64, 63, |_, _| [0; 3])).unwrap_err();
    assert_eq!(e.exit_code(), 2);
    assert!(e.to_string().contains("64x64 and 64x63"), "{e}");
    let empty = rgb(0, 4, |_, _| [0; 3]);
    assert_eq!(compare(&empty, &empty).unwrap_err().exit_code(), 2);
}

#[test]
fn a_side_under_8_px_has_ssim_null_and_the_other_metrics() {
    // 4×128 (a texture strip): b recolours a 2×4 block, 8 of 512 pixels (1.5625%).
    let a = rgb(4, 128, |_, _| [0; 3]);
    let b = rgb(4, 128, |x, y| {
        if (1..3).contains(&x) && (60..64).contains(&y) {
            [255; 3]
        } else {
            [0; 3]
        }
    });
    let m = compare(&a, &b).unwrap().metrics;
    assert_eq!(m.ssim, None, "{m:?}");
    // 8 pixels at Δ 255 are more than 1%: P99 is theirs.
    assert_eq!(
        (m.p99, m.largest_cluster_over_12, m.pct_over_12),
        (255, 8, 1.5625),
        "{m:?}"
    );
    assert!(m.psnr.is_some(), "{m:?}");
    assert!(
        m.to_json().starts_with("{\"ssim\":null,\"psnr\":"),
        "{}",
        m.to_json()
    );
    // Identical narrow images: every metric but PSNR and SSIM is 0.
    let m = compare(&a, &a).unwrap().metrics;
    assert_eq!(
        (m.ssim, m.psnr, m.p99, m.largest_cluster_over_12),
        (None, None, 0, 0)
    );
    // 7×7 and 7×8 have no SSIM either; 8×8 is the smallest with one.
    for (w, h) in [(7, 7), (7, 8), (8, 7)] {
        let img = rgb(w, h, |x, y| [(x * 30) as u8, (y * 30) as u8, 0]);
        assert_eq!(compare(&img, &img).unwrap().metrics.ssim, None, "{w}x{h}");
    }
    let img = rgb(8, 8, |x, y| [(x * 30) as u8, (y * 30) as u8, 0]);
    assert_eq!(compare(&img, &img).unwrap().metrics.ssim, Some(1.0));
}

#[test]
fn a_narrow_rgba_pair_takes_the_worse_pass_without_ssim() {
    // White over transparent, 4×16: invisible over white, all of it over black.
    let a = rgba(4, 16, |_, _| [255, 255, 255, 255]);
    let b = rgba(4, 16, |_, _| [255, 255, 255, 0]);
    let m = compare(&a, &b).unwrap().metrics;
    assert!(m.alpha);
    assert_eq!(m.ssim, None, "{m:?}");
    assert_eq!(
        (m.p99, m.largest_cluster_over_12, m.pct_over_12),
        (255, 64, 100.0),
        "{m:?}"
    );
    assert_eq!(m.psnr, Some(0.0), "{m:?}");
}

#[test]
fn unreadable_inputs_are_usage_errors() {
    let e = read_png(&testdata("missing.png")).unwrap_err();
    assert_eq!(e.exit_code(), 2);
    let mut cut = fs::read(testdata("ref.png")).unwrap();
    cut.truncate(40);
    assert_eq!(decode_png(&cut, "cut.png").unwrap_err().exit_code(), 2);
}

#[test]
fn the_diff_image_marks_the_pixels_over_12() {
    // White field; b has a 4×4 block at (8, 8) changed by 100 and one pixel at (2, 2) by 3.
    let a = rgb(16, 16, |_, _| [255; 3]);
    let b = rgb(16, 16, |x, y| match (x, y) {
        (8..12, 8..12) => [155, 255, 255],
        (2, 2) => [252, 255, 255],
        _ => [255; 3],
    });
    let c = compare(&a, &b).unwrap();
    assert_eq!(c.metrics.largest_cluster_over_12, 16);
    let d = c.diff_image();
    // The block is the largest cluster, framed 1 px outside.
    assert_eq!(pixel(&d, 16, 9, 9), colors::CLUSTER);
    assert_eq!(pixel(&d, 16, 7, 7), colors::CLUSTER_BOX);
    assert_eq!(pixel(&d, 16, 12, 10), colors::CLUSTER_BOX);
    // The background: luma/4 = 63; a Δ of 3 tints it red by 24.
    assert_eq!(pixel(&d, 16, 0, 0), [63, 63, 63]);
    assert_eq!(pixel(&d, 16, 2, 2), [87, 63, 63]);
    // It round-trips through PNG.
    // A second, smaller cluster stays OVER_12.
    let b2 = rgb(16, 16, |x, y| match (x, y) {
        (8..12, 8..12) => [155, 255, 255],
        (1, 13) => [0, 255, 255],
        _ => [255; 3],
    });
    assert_eq!(
        pixel(&compare(&a, &b2).unwrap().diff_image(), 16, 1, 13),
        colors::OVER_12
    );
    let png = encode_png(16, 16, &d).unwrap();
    assert_eq!(over(&decode_png(&png, "diff").unwrap(), 0), d);
}

/// A uniform tint of 15 levels over a region, the size of a colour-space or gamma error: the reason
/// the cluster limit is 12 and not 16. b's tinted pixels lie 15 outside a's uniform 3×3 range, so
/// every pixel of the block has Δ 15; over 12 it is one cluster of the whole block.
#[test]
fn a_uniform_tint_of_15_levels_is_a_cluster() {
    let a = rgb(64, 64, |_, _| [255; 3]);
    let b = rgb(64, 64, |x, y| {
        if (12..52).contains(&x) && (12..52).contains(&y) {
            [240; 3]
        } else {
            [255; 3]
        }
    });
    let m = compare(&a, &b).unwrap().metrics;
    assert_eq!((m.p99, m.largest_cluster_over_12), (15, 1600), "{m:?}");
    assert!(m.largest_cluster_over_12 > 25, "{m:?}");
    // A tint of 12 is not over 12.
    let b = rgb(64, 64, |x, y| {
        if (12..52).contains(&x) && (12..52).contains(&y) {
            [243; 3]
        } else {
            [255; 3]
        }
    });
    assert_eq!(compare(&a, &b).unwrap().metrics.largest_cluster_over_12, 0);
}
