//! Canvas colour glyphs: the unrolling of gradients into canvas stops against Oxtrope's rule, and
//! the pictures of Oxtrope's own test font (`testdata/make-colr.py`) as the patched `usvg` draws
//! its glyphs.

use std::path::{Path, PathBuf};

use usvg::SpreadMethod;

use super::super::library::FontRegistry;
use super::super::text::TextState;
use super::{MAX_STOPS, Op, Paint, Picture, Rgba, unroll};

const RED: Rgba = [255, 0, 0, 255];
const BLUE: Rgba = [0, 0, 255, 255];

fn testdata(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/fonts/testdata")
        .join(name)
}

fn registry() -> FontRegistry {
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF COLR", &testdata("colr.ttf"), "100 900")
        .unwrap();
    reg
}

/// The colour of canvas stops at offset `u` (straight interpolation, the last stop of equal
/// offsets winning from the right).
fn canvas_at(stops: &[(f32, Rgba)], u: f64) -> [f64; 4] {
    let i = stops.iter().rposition(|s| f64::from(s.0) <= u).unwrap_or(0);
    let a = stops[i];
    let Some(b) = stops.get(i + 1) else {
        return a.1.map(f64::from);
    };
    let w = f64::from(b.0 - a.0);
    let f = if w <= 0.0 {
        0.0
    } else {
        (u - f64::from(a.0)) / w
    };
    let mut c = [0.0; 4];
    for k in 0..4 {
        c[k] = f64::from(a.1[k]) + (f64::from(b.1[k]) - f64::from(a.1[k])) * f;
    }
    c
}

/// Oxtrope's value of a two-stop red-to-blue line at parameter `t` under `spread`.
fn line_at(spread: SpreadMethod, t: f64) -> [f64; 4] {
    let s = match spread {
        SpreadMethod::Pad => t.clamp(0.0, 1.0),
        SpreadMethod::Repeat => t - t.floor(),
        SpreadMethod::Reflect => {
            let m = t - 2.0 * (t / 2.0).floor();
            if m > 1.0 { 2.0 - m } else { m }
        }
    };
    [255.0 * (1.0 - s), 0.0, 255.0 * s, 255.0]
}

/// Unrolled stops give the spread line's colour at every canvas offset, in both directions.
#[test]
fn unrolled_stops_follow_the_spread_line() {
    for spread in [
        SpreadMethod::Pad,
        SpreadMethod::Repeat,
        SpreadMethod::Reflect,
    ] {
        for (ta, tb) in [(-1.3, 2.6), (2.6, -1.3), (0.25, 0.75), (-0.5, 0.0)] {
            let stops = unroll(&[(0.0, RED), (1.0, BLUE)], spread, ta, tb).unwrap();
            assert!(stops.windows(2).all(|w| w[0].0 <= w[1].0), "{stops:?}");
            for i in 0..=997 {
                let u = f64::from(i) / 997.0;
                let t = ta + u * (tb - ta);
                // Away from a seam, where the line jumps.
                if spread == SpreadMethod::Repeat && (t - t.round()).abs() < 2e-3 {
                    continue;
                }
                let (got, want) = (canvas_at(&stops, u), line_at(spread, t));
                for k in 0..4 {
                    assert!(
                        (got[k] - want[k]).abs() <= 1.0,
                        "{spread:?} [{ta}, {tb}] at u {u} (t {t}): {got:?} vs {want:?}; {stops:?}"
                    );
                }
            }
        }
    }
}

/// A repeat's seam is a hard stop: two stops at one offset, the end colour then the start colour.
#[test]
fn a_repeat_seam_is_a_hard_stop() {
    let stops = unroll(&[(0.0, RED), (1.0, BLUE)], SpreadMethod::Repeat, 0.5, 1.5).unwrap();
    assert_eq!(
        stops,
        [
            (0.0, [128, 0, 128, 255]),
            (0.5, BLUE),
            (0.5, RED),
            (1.0, [128, 0, 128, 255])
        ]
    );
    // Pad within the line: the stops as they are, cut to the range.
    let pad = unroll(&[(0.0, RED), (1.0, BLUE)], SpreadMethod::Pad, 0.0, 1.0).unwrap();
    assert_eq!(pad, [(0.0, RED), (1.0, BLUE)]);
}

/// More than `MAX_STOPS` stops after unrolling is refused (Oxtrope's cap), never cut.
#[test]
fn unrolling_past_the_cap_is_refused() {
    let line = [(0.0, RED), (1.0, BLUE)];
    assert!(unroll(&line, SpreadMethod::Repeat, 0.0, 300.0).is_some());
    assert!(unroll(&line, SpreadMethod::Repeat, 0.0, (MAX_STOPS as f64) / 1.5).is_none());
    assert!(unroll(&line, SpreadMethod::Reflect, 0.0, 3600.0).is_none());
    assert!(unroll(&line, SpreadMethod::Pad, 0.0, 1e9).is_some());
}

/// The picture of each glyph of `text` in `BF COLR` at 100 px, by glyph, from the entries
/// `canvas_text` sends.
fn pictures(text: &str) -> Vec<(u32, Picture)> {
    let mut reg = registry();
    let run = reg.canvas_text(text, "100px 'BF COLR'", &TextState::default());
    run.clusters
        .iter()
        .flat_map(|c| &c.glyphs)
        .filter(|g| g.color)
        .map(|g| {
            let o = run
                .outlines
                .iter()
                .find(|(id, _)| Some(*id) == g.outline)
                .map(|(_, o)| o)
                .expect("sent");
            assert!(o.d.is_empty() && o.color, "a colour glyph sends no path");
            (g.id, g.outline.expect("an id"))
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|(gid, id)| {
            let picture = reg.canvas_picture(run.generation, id).expect("a picture");
            (gid, picture)
        })
        .collect()
}

fn ops(p: &Picture) -> Vec<String> {
    p.ops
        .iter()
        .map(|o| match o {
            Op::Begin {
                layer,
                opacity,
                blend,
                clips,
                ..
            } => format!("begin {layer} {opacity} {blend} {}", clips.len()),
            Op::End => "end".into(),
            Op::Fill { paint, .. } => format!("fill {}", paint_kind(paint)),
            Op::Stroke { paint, cap, .. } => format!("stroke {} {cap}", paint_kind(paint)),
            Op::Image { index, smooth, .. } => format!("image {index} {smooth}"),
        })
        .collect()
}

fn paint_kind(p: &Paint) -> String {
    match p {
        Paint::Color(c) => format!("{c:?}"),
        Paint::Linear { stops, .. } => format!("linear {}", stops.len()),
        Paint::Radial { p, stops } => format!("radial r0 {} {}", p[2], stops.len()),
        Paint::Conic { stops, .. } => format!("conic {}", stops.len()),
    }
}

/// What a refusal of something not supported yet says.
const DEFERRED: &str = "not supported yet";

/// Every colour glyph of the test font maps to canvas calls as `usvg` draws it: COLRv0 layers in
/// the palette (the foreground black, as `Text` draws it), COLRv1 gradients with their spread
/// unrolled, a blend mode as a layer, an `SVG ` document's group opacity and stroke, an `sbix`
/// image; what the mapping lacks is refused as not supported yet.
#[test]
fn the_test_fonts_colour_glyphs_map_to_canvas_calls() {
    let all = pictures("ABCDEFGHIJKLM");
    assert_eq!(all.len(), 13);
    let by = |i: usize| &all[i].1;
    // A: COLRv0, three layers.
    assert_eq!(
        ops(by(0)),
        [
            "fill [255, 0, 0, 255]",
            "fill [0, 0, 255, 128]",
            "fill [0, 0, 0, 255]"
        ]
    );
    for (i, want) in [(1, "linear 3"), (3, "radial r0 50 3")] {
        let o = ops(by(i));
        assert!(o.iter().any(|s| s.ends_with(want)), "{i}: {o:?}");
    }
    // C: linear repeat over the square's projection, 1000 units at 200 a period: about 5 periods.
    let c = ops(by(2));
    let n: usize = c
        .iter()
        .find_map(|s| s.strip_prefix("fill linear "))
        .unwrap()
        .parse()
        .unwrap();
    assert!((10..=16).contains(&n), "{c:?}");
    // E: radial reflect, unrolled from the circle of radius 0.
    let e = ops(by(4));
    assert!(
        e.iter().any(|s| s.starts_with("fill radial r0 0 ")),
        "{e:?}"
    );
    // F: a partial sweep with repeat over the turn: 4 periods, a seam each.
    let f = ops(by(5));
    assert!(f.iter().any(|s| s.starts_with("fill conic ")), "{f:?}");
    // G: a multiply composite: a layer blended by `multiply` inside an isolated one.
    let g = ops(by(6));
    assert!(
        g.iter().any(|s| s.starts_with("begin true 1 multiply")),
        "{g:?}"
    );
    // H: layers under transforms, all drawn.
    assert!(
        by(7).refusal.is_none() && by(7).ops.len() >= 3,
        "{:?}",
        by(7)
    );
    // I, J: refused as not supported yet.
    let refusal = |i: usize| by(i).refusal.clone().unwrap_or_default();
    assert!(
        refusal(8).contains("SrcIn") && refusal(8).contains(DEFERRED),
        "{}",
        refusal(8)
    );
    assert!(
        refusal(9).contains("1024") && refusal(9).contains(DEFERRED),
        "{}",
        refusal(9)
    );
    // K: an `SVG ` document: a gradient square, a half-opaque group, a round-capped stroke.
    let k = ops(by(10));
    assert!(k.iter().any(|s| s == "fill linear 2"), "{k:?}");
    assert!(
        k.iter()
            .any(|s| s.starts_with("begin true 0.5 source-over")),
        "{k:?}"
    );
    assert!(
        k.iter().any(|s| s == "stroke [0, 0, 0, 255] round"),
        "{k:?}"
    );
    // L: a mask, refused.
    assert!(
        refusal(11).contains("mask") && refusal(11).contains(DEFERRED),
        "{}",
        refusal(11)
    );
    // M: the `sbix` PNG, decoded.
    assert_eq!(ops(by(12)), ["image 0 true"]);
    let img = &by(12).images[0];
    assert_eq!((img.width, img.height), (64, 64));
    assert_eq!(
        &img.rgba[..4],
        &[255, 0, 0, 255],
        "the top left quadrant is red"
    );
    assert_eq!(&img.rgba[img.rgba.len() - 4..], &[255, 255, 255, 128]);
}

/// The bounded COLRv1 Porter-Duff modes (`usvg` item 16) map to a layer with that
/// `globalCompositeOperation`, `dest` to nothing; the unbounded ones are refused as not supported yet.
#[test]
fn bounded_porter_duff_modes_are_layers_and_unbounded_ones_refused() {
    let all = pictures("NOPQRSI");
    let want = [
        Some("source-atop"),
        Some("destination-over"),
        Some("destination-out"),
        Some("xor"),
        Some("lighter"),
        None,
    ];
    for (k, mode) in want.iter().enumerate() {
        let p = &all[k].1;
        assert!(p.refusal.is_none(), "{k}: {p:?}");
        let o = ops(p);
        let fills = o.iter().filter(|s| s.starts_with("fill")).count();
        match mode {
            Some(m) => {
                assert!(
                    o.iter()
                        .any(|s| s.starts_with(&format!("begin true 1 {m}"))),
                    "{k}: {o:?}"
                );
                assert_eq!(fills, 2, "{k}: {o:?}");
            }
            // `dest`: the source is not drawn, the backdrop is.
            None => assert_eq!(fills, 1, "{k}: {o:?}"),
        }
    }
    let i = all[6].1.refusal.clone().unwrap_or_default();
    assert!(
        i.contains("SrcIn") && i.contains(DEFERRED) && i.contains("isolated group"),
        "{i}"
    );
}

/// Inside a clip path an image is skipped and a nested group (a `use`) is read for its shapes, as
/// `resvg` draws a clip path (`clip.rs`): `U` clips by its one rectangle.
#[test]
fn a_clip_path_skips_images_and_reads_nested_groups() {
    let all = pictures("U");
    let p = &all[0].1;
    assert!(p.refusal.is_none(), "{p:?}");
    let clips: Vec<usize> = p
        .ops
        .iter()
        .filter_map(|o| match o {
            Op::Begin { clips, .. } if !clips.is_empty() => Some(clips.len()),
            _ => None,
        })
        .collect();
    assert_eq!(clips, [1], "{p:?}");
}

/// A degenerate linear gradient (both points equal) paints `tiny-skia`'s colour: with repeat or
/// reflect the gradient's average, with pad its last stop.
#[test]
fn a_degenerate_linear_gradient_paints_the_average_or_the_last_stop() {
    let all = pictures("V");
    let p = &all[0].1;
    assert_eq!(
        ops(p),
        ["fill [128, 0, 128, 255]", "fill [0, 0, 255, 255]"],
        "{p:?}"
    );
}

/// A stroke painted by a spread gradient is unrolled over what the stroke paints: `W`'s line has
/// no height, its 500-unit stroke spans more than one period of 300 units.
#[test]
fn a_stroked_spread_gradient_is_unrolled_over_the_strokes_reach() {
    let all = pictures("W");
    let p = &all[0].1;
    let Some(Op::Stroke {
        paint: Paint::Linear { p: line, stops },
        ..
    }) = p.ops.first()
    else {
        panic!("{p:?}");
    };
    // The stops cover at least the stroke's 500 units across (its miter reach is more).
    let span = (line[3] - line[1]).abs();
    assert!(span >= 500.0, "{line:?}");
    assert!(stops.len() >= 4, "{stops:?}");
}

/// `usvg::color_glyph` (the patch, item 15) puts each kind of colour glyph where `Text`'s
/// flattening does: for a COLR, an `SVG ` and an `sbix` glyph, the glyph's transform times the
/// node's equals the transform of the group `flatten` writes.
#[test]
fn a_colour_glyph_sits_where_text_puts_it() {
    let mut reg = registry();
    let lib = reg.library();
    let font = super::super::css::parse_font("100px 'BF COLR'").unwrap();
    let svg = super::super::measure::text_svg(&lib, "AoKM", &font, &TextState::default());
    let tree = super::super::runs::parse(&lib, &svg).unwrap();
    let text = super::super::runs::first_text(tree.root()).unwrap();
    let groups: Vec<usvg::Transform> = text
        .flattened()
        .children()
        .iter()
        .filter_map(|n| match n {
            usvg::Node::Group(g) => Some(g.transform()),
            _ => None,
        })
        .collect();
    let mut want = Vec::new();
    for span in text.layouted() {
        for g in &span.positioned_glyphs {
            let face = lib
                .id(g.font.0)
                .and_then(|id| lib.face_data(id))
                .and_then(|d| skrifa::Font::new(d.data, d.index))
                .unwrap();
            if let Some(c) = usvg::color_glyph(&face, g.id) {
                want.push((c.kind, g.transform().pre_concat(c.transform)));
            }
        }
    }
    let kinds: Vec<_> = want.iter().map(|(k, _)| *k).collect();
    assert_eq!(
        kinds,
        [
            usvg::ColorGlyphKind::Colr,
            usvg::ColorGlyphKind::Svg,
            usvg::ColorGlyphKind::Bitmap
        ]
    );
    assert_eq!(groups.len(), 3);
    for ((kind, w), g) in want.iter().zip(&groups) {
        let (a, b) = (
            [w.sx, w.ky, w.kx, w.sy, w.tx, w.ty],
            [g.sx, g.ky, g.kx, g.sy, g.tx, g.ty],
        );
        for k in 0..6 {
            assert!((a[k] - b[k]).abs() < 1e-4, "{kind:?}: {a:?} vs {b:?}");
        }
    }
}
