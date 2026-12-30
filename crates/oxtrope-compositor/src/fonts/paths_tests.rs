//! Spec cases of text as outline paths: the paths of a `<text>` drawn by the rasterizer give the pixels
//! of the `<text>` itself, with fallback faces, variation axes and several fills; a colour glyph is
//! refused.

use std::path::{Path, PathBuf};

use resvg::tiny_skia::{Pixmap, Transform};

use super::super::library::FontRegistry;

fn testdata(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/fonts/testdata")
        .join(name)
}

fn registry() -> FontRegistry {
    let mut reg = FontRegistry::new(Vec::new());
    for (family, file) in [
        ("BF Runs", "runs.ttf"),
        ("BF Axes", "axes.ttf"),
        ("BF COLR", "colr.ttf"),
    ] {
        reg.register(family, &testdata(file), "400").unwrap();
    }
    reg
}

/// The pixels of `body` in a 300 × 120 document, drawn as a layer is (the pre-pass, the session's
/// fonts).
fn draw(reg: &mut FontRegistry, body: &str) -> Vec<u8> {
    let svg =
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">{body}</svg>"#);
    let tree = crate::raster::text_tree(&svg, "test", &reg.library()).unwrap();
    let mut pixmap = Pixmap::new(300, 120).unwrap();
    resvg::render(&tree, Transform::identity(), &mut pixmap.as_mut());
    pixmap.data().to_vec()
}

/// One `<path>` per span with its glyphs' data joined, as `@oxtrope/2d` writes `textPaths`.
fn as_paths(reg: &mut FontRegistry, text: &str) -> String {
    let svg =
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">{text}</svg>"#);
    let paths = reg.text_paths(&svg).unwrap();
    paths
        .spans
        .iter()
        .map(|s| {
            let d: Vec<&str> = s.glyphs.iter().map(|g| g.d.as_str()).collect();
            format!(
                r##"<path d="{}" fill="#{:02x}{:02x}{:02x}" fill-opacity="{}"/>"##,
                d.join(" "),
                s.fill[0],
                s.fill[1],
                s.fill[2],
                s.opacity
            )
        })
        .collect()
}

#[test]
fn paths_draw_the_pixels_of_the_text() {
    let mut reg = registry();
    // Two lines placed as `Text` places them (a centred, central-baseline `<tspan>` per line), a run
    // in another fill and opacity, a fallback face (`V` is not in "BF Axes", so "BF Runs" draws it),
    // variation axes on the text and other ones on a run, at a fractional position.
    let text = concat!(
        r##"<text font-family="'BF Axes', 'BF Runs'" font-size="40.3" font-weight="400" fill="#102030" "##,
        r##"text-anchor="middle" dominant-baseline="central" xml:space="preserve" "##,
        r##"font-variation-settings="'wdth' 150, 'TALL' 50">"##,
        r##"<tspan x="150.25" y="30.4">ab<tspan fill="#ff0000" fill-opacity="0.5">Va</tspan></tspan>"##,
        r##"<tspan x="150.25" y="78.7">b<tspan font-variation-settings="'wdth' 60">ab</tspan> a</tspan>"##,
        "</text>"
    );
    let want = draw(&mut reg, text);
    assert!(want.iter().any(|b| *b != 0), "the text draws");
    let paths = as_paths(&mut reg, text);
    let got = draw(&mut reg, &paths);
    let differ = want.iter().zip(&got).filter(|(a, b)| a != b).count();
    assert_eq!(differ, 0, "bytes that differ; the paths: {paths}");
    // The cache holds the document's paths: a second call is the same value.
    let svg =
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">{text}</svg>"#);
    let a = reg.text_paths(&svg).unwrap();
    let b = reg.text_paths(&svg).unwrap();
    assert!(std::sync::Arc::ptr_eq(&a, &b));
}

/// The points of the outline of "a" in "BF Axes" at 100 px at the origin, with `font-style` and
/// `font-variation-settings`.
fn a_points(reg: &mut FontRegistry, style: &str, axes: &str) -> Vec<(f32, f32)> {
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text font-family="'BF Axes'" font-size="100" font-style="{style}" font-variation-settings="{axes}">a</text></svg>"#
    );
    let p = reg.text_paths(&svg).unwrap();
    let nums: Vec<f32> = p.spans[0].glyphs[0]
        .d
        .split(' ')
        .filter_map(|w| w.trim_start_matches(char::is_alphabetic).parse().ok())
        .collect();
    nums.chunks(2).map(|c| (c[0], c[1])).collect()
}

/// The bounds `[min x, max x, min y, max y]` of [`a_points`].
fn a_bounds(reg: &mut FontRegistry, style: &str, axes: &str) -> [f32; 4] {
    let pts = a_points(reg, style, axes);
    let fold = |f: fn(f32, f32) -> f32, init: f32, y: bool| {
        pts.iter().map(|p| if y { p.1 } else { p.0 }).fold(init, f)
    };
    [
        fold(f32::min, f32::INFINITY, false),
        fold(f32::max, f32::NEG_INFINITY, false),
        fold(f32::min, f32::INFINITY, true),
        fold(f32::max, f32::NEG_INFINITY, true),
    ]
}

#[test]
fn a_slnt_axis_value_overrides_the_instance_of_the_style() {
    let mut reg = registry();
    // `slnt` moves the box's top edge right by 10 units a degree below 0 (make-axes.py): the top
    // left corner of "a" at x = 50 - 10 × slnt units, y = -500 units, at 0.1 px a unit.
    let top_left = |reg: &mut FontRegistry, style: &str, axes: &str| {
        let pts = a_points(reg, style, axes);
        let top = pts.iter().map(|p| p.1).fold(f32::INFINITY, f32::min);
        pts.iter()
            .filter(|p| (p.1 - top).abs() < 1e-3)
            .map(|p| p.0)
            .fold(f32::INFINITY, f32::min)
    };
    let near = |a: f32, b: f32| assert!((a - b).abs() < 1e-3, "{a} vs {b}");
    near(top_left(&mut reg, "normal", "normal"), 5.0);
    // `oblique` on a face with a `slnt` axis: the instance at 'slnt' -14.
    near(top_left(&mut reg, "oblique", "normal"), 19.0);
    near(top_left(&mut reg, "italic", "normal"), 19.0);
    near(top_left(&mut reg, "italic", "'slnt' -5"), 10.0);
    // A `slnt` value of the text's own replaces that instance, and applies without a style too.
    near(top_left(&mut reg, "oblique", "'slnt' -5"), 10.0);
    near(top_left(&mut reg, "normal", "'slnt' -20"), 25.0);
    // The CSS font of the layout gets the same axes (`axes_value`, XML-escaped).
    let lib = reg.library();
    let font = |css: &str, v: &[([u8; 4], f32)]| {
        let mut f = super::super::css::parse_font(css).unwrap();
        f.variations = v.to_vec();
        super::super::measure::axes_value(&lib, &f).replace("&apos;", "'")
    };
    let style = font("oblique 100px 'BF Axes'", &[]);
    assert!(style.contains("'slnt' -14"), "{style}");
    let own = font("oblique 100px 'BF Axes'", &[(*b"slnt", -5.0)]);
    assert!(own.contains("'slnt' -5") && !own.contains("-14"), "{own}");
}

#[test]
fn an_axis_changes_the_paths_as_the_font_declares() {
    let mut reg = registry();
    // "a" in "BF Axes" at 100 px (0.1 px a unit) at the origin: a box from x = 50 units, W = 400 ×
    // wdth / 100 wide, from the baseline to 500 + 3 × TALL units (make-axes.py; the masters'
    // deltas are linear in each axis).
    let bounds = |reg: &mut FontRegistry, axes: &str| a_bounds(reg, "normal", axes);
    let near = |a: [f32; 4], b: [f32; 4]| {
        assert!(
            a.iter().zip(&b).all(|(x, y)| (x - y).abs() < 1e-3),
            "{a:?} vs {b:?}"
        );
    };
    near(bounds(&mut reg, "normal"), [5.0, 45.0, -50.0, 0.0]);
    near(bounds(&mut reg, "'wdth' 150"), [5.0, 65.0, -50.0, 0.0]);
    near(bounds(&mut reg, "'TALL' 50"), [5.0, 45.0, -65.0, 0.0]);
    near(
        bounds(&mut reg, "'wdth' 75, 'TALL' 100"),
        [5.0, 35.0, -80.0, 0.0],
    );
    // Outside the axis range: clamped (wdth 50..200).
    near(bounds(&mut reg, "'wdth' 400"), [5.0, 85.0, -50.0, 0.0]);
}

#[test]
fn a_colour_glyph_has_no_path_form() {
    let mut reg = registry();
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text font-family="'BF COLR'" font-size="40">A</text></svg>"#;
    let err = reg.text_paths(svg).unwrap_err().to_string();
    assert!(
        err.contains("colour glyph") && err.contains("not supported yet"),
        "{err}"
    );
}

#[test]
fn the_layout_measures_a_font_at_its_own_axes() {
    let mut reg = registry();
    // "ab" in "BF Axes" at 100 px: advances W + 100 units, W of `a` 400 and of `b` 200 at wdth 100,
    // scaled by wdth / 100 (make-axes.py): 800 units at the default, 1100 at wdth 150.
    let axes: &[([u8; 4], f32)] = &[(*b"TALL", 100.0), (*b"wdth", 150.0)];
    let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-3, "{a} vs {b}");
    near(reg.measure_with("ab", "100px 'BF Axes'", 0.0, &[]), 80.0);
    near(reg.measure_with("ab", "100px 'BF Axes'", 0.0, axes), 110.0);
    // The same font without axes is still its own entry.
    near(reg.measure_spaced("ab", "100px 'BF Axes'", 0.0), 80.0);
    let run = |variations| super::super::runs::Run {
        text: "ab",
        css_font: "100px 'BF Axes'",
        letter_spacing: 0.0,
        variations,
    };
    let line = reg.text_line(&[run(axes)]);
    near(line.width, 110.0);
    near(line.clusters[1].x, 70.0);
    assert_eq!(
        line.faces[0].coords,
        vec![(*b"wdth", 150.0), (*b"TALL", 100.0)]
    );
    near(reg.text_line(&[run(&[])]).width, 80.0);
    near(reg.measure_runs(&[run(axes), run(&[])]), 190.0);
    // The font box at the axes: the ascent is OS/2 `sTypoAscender` (`USE_TYPO_METRICS`), 900
    // units plus MVAR `hasc` 3 units a `TALL` unit, so 1200 units at TALL 100 and 1050 at TALL
    // 50; the descent 300 units at every axis (make-axes.py).
    let m = reg.font_metrics_with("100px 'BF Axes'", axes);
    near(m.ascent, 120.0);
    near(m.descent, 30.0);
    let m = reg.font_metrics_with("100px 'BF Axes'", &[(*b"TALL", 50.0)]);
    near(m.ascent, 105.0);
    let m = reg.font_metrics("100px 'BF Axes'");
    near(m.ascent, 90.0);
    let b = reg.font_box_with("100px 'BF Axes'", axes);
    near(b.ascent, 120.0);
    near(b.descent, 30.0);
    near(reg.font_box("100px 'BF Axes'").ascent, 90.0);
    // The axes parse to their canonical form: the last value of a tag, sorted by tag.
    assert_eq!(
        super::super::css::parse_variations(r#"'wdth' 80, "TALL" 1, 'wdth' 150"#),
        Some(vec![(*b"TALL", 1.0), (*b"wdth", 150.0)])
    );
    for bad in [
        "'wd' 1",
        "'1abc' 1",
        "'a b ' 1",
        "wdth 1",
        "'wdth'",
        "'wdth' x",
        "'wdth' 1,",
    ] {
        assert_eq!(super::super::css::parse_variations(bad), None, "{bad}");
    }
    assert_eq!(
        super::super::css::parse_variations("normal"),
        Some(Vec::new())
    );
}

#[test]
fn a_glyph_carries_its_cluster_and_origin_as_the_line_query_gives_them() {
    let mut reg = registry();
    // A ligature (`fi`), a base with a combining mark, a right-to-left pair and a glyph without an
    // outline (the spaces): every glyph with an outline has the UTF-16 range of its cluster and
    // its origin, as the line's layout (`text_line`, the cluster query) gives them for the same
    // line drawn from x = 0.
    let text = "Vfi a\u{301} \u{5d0}\u{5d1}b";
    let line = reg.text_line(&[super::super::runs::Run {
        text,
        css_font: "40px 'BF Runs'",
        letter_spacing: 0.0,
        variations: &[],
    }]);
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text x="0" y="50" font-family="'BF Runs'" font-size="40" xml:space="preserve">{text}</text></svg>"#
    );
    let paths = reg.text_paths(&svg).unwrap();
    let glyphs: Vec<_> = paths.spans.iter().flat_map(|s| &s.glyphs).collect();
    assert!(glyphs.len() >= 6, "{glyphs:?}");
    assert!(line.clusters.iter().any(|c| c.rtl));
    for g in &glyphs {
        let c = line
            .clusters
            .iter()
            .find(|c| c.start == g.start)
            .unwrap_or_else(|| panic!("{g:?}"));
        assert_eq!(c.end, g.end, "{g:?}");
        assert!(
            c.glyphs.iter().any(|lg| lg.id == g.id
                && (lg.x - f64::from(g.x)).abs() < 1e-3
                && (lg.y + 50.0 - f64::from(g.y)).abs() < 1e-3),
            "{g:?} vs {c:?}"
        );
    }
    // Every cluster but the spaces' (UTF-16 offsets 3 and 6, no outline) has its glyphs here.
    let starts: std::collections::BTreeSet<u32> = glyphs.iter().map(|g| g.start).collect();
    let expected: std::collections::BTreeSet<u32> = line
        .clusters
        .iter()
        .map(|c| c.start)
        .filter(|s| ![3, 6].contains(s))
        .collect();
    assert_eq!(starts, expected);
}
