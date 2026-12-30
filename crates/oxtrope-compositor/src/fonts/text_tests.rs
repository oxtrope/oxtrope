//! Spec cases of canvas text over the native layout, against Oxtrope's own test fonts
//! (`testdata/make-metrics.py`, `make-runs.py`, `make-var-advances.py`), the expected values written
//! from the fonts' tables, not read from the layout.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use super::super::library::FontRegistry;
use super::super::measure::{measure_spaced, measure_text};
use super::super::runs::{Run, text_line};
use super::{CanvasFace, CanvasText, Outline, TextMetrics, TextState};

fn testdata(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/fonts/testdata")
        .join(name)
}

fn registry() -> FontRegistry {
    let mut reg = FontRegistry::new(Vec::new());
    for (family, file) in [
        ("BF Metrics", "metrics.ttf"),
        ("BF Metrics Base", "metrics-base.ttf"),
        ("BF Metrics Ideo", "metrics-ideo.ttf"),
        ("BF Metrics Cyrl", "metrics-cyrl.ttf"),
        ("BF Metrics Var", "metrics-var.ttf"),
        ("BF Runs", "runs.ttf"),
        ("BF Var Advances", "var-advances.ttf"),
        ("BF Color Kinds", "color-kinds.ttf"),
    ] {
        reg.register(family, &testdata(file), "100 900").unwrap();
    }
    reg
}

fn near(a: f64, b: f64, what: &str) {
    assert!((a - b).abs() < 1e-3, "{what}: {a} vs {b}");
}

fn state() -> TextState {
    TextState::default()
}

/// What a caller of `canvas_text` keeps: the outlines by id, for the generation they came in.
#[derive(Default)]
struct Kept {
    generation: u64,
    outlines: HashMap<u32, Arc<Outline>>,
}

/// A glyph as drawn: face, id, origin and outline.
type DrawnGlyph = (u32, u32, f64, f64, Option<Arc<Outline>>);

impl Kept {
    /// Takes the run's outlines (each id's sent once in a generation) and gives the run as drawn:
    /// width, metrics, faces and glyphs with their outlines.
    fn drawn(&mut self, run: &CanvasText) -> (f64, TextMetrics, Vec<CanvasFace>, Vec<DrawnGlyph>) {
        if run.generation != self.generation {
            self.outlines.clear();
            self.generation = run.generation;
        }
        for (id, o) in &run.outlines {
            assert!(
                self.outlines.insert(*id, Arc::clone(o)).is_none(),
                "outline {id} sent twice in generation {}",
                run.generation
            );
        }
        let glyphs = run
            .clusters
            .iter()
            .flat_map(|c| &c.glyphs)
            .map(|g| {
                let o = g.outline.map(|id| {
                    Arc::clone(
                        self.outlines
                            .get(&id)
                            .unwrap_or_else(|| panic!("outline {id} was never sent")),
                    )
                });
                (g.face, g.id, g.x, g.y, o)
            })
            .collect();
        (run.width, run.metrics, run.faces.clone(), glyphs)
    }
}

/// Greedy line breaking at the spaces of `words`, with `measure` the width of a candidate line: the
/// lines' word counts.
fn breaks(words: &[&str], wrap: f64, mut measure: impl FnMut(&str) -> f64) -> Vec<usize> {
    let mut lines = Vec::new();
    let mut start = 0;
    while start < words.len() {
        let mut end = start + 1;
        while end < words.len() && measure(&words[start..=end].join(" ")) <= wrap {
            end += 1;
        }
        lines.push(end - start);
        start = end;
    }
    lines
}

/// A run's advances and line breaks are those of `measure_text` (the rasterizer's own measure, an
/// independent path: the underline of a parsed text) and of `Text` (its glyph and cluster query,
/// `text_line`), for the same string and font: test fonts and, on macOS, Helvetica with Polish
/// text, letter spacing included.
#[test]
fn a_run_has_the_advances_and_line_breaks_of_measure_text_and_text() {
    let mut reg = registry();
    let lib = reg.library();
    let mut fonts = vec![
        "20px 'BF Runs'",
        "37px 'BF Metrics'",
        "bold 16px 'BF Var Advances'",
    ];
    if cfg!(target_os = "macos") {
        fonts.extend(["16px Helvetica", "italic 31px Georgia, serif"]);
    }
    let texts = [
        "ab fi AV",
        "a \u{5D0}\u{5D1} b",
        "a\u{301}b",
        "   ",
        "Zażółć gęślą jaźń — quick brown fox 123",
        "Ha na Hana",
        "",
    ];
    for font in &fonts {
        for text in texts {
            for ls in [0.0, 2.5] {
                let s = TextState {
                    letter_spacing: ls,
                    ..state()
                };
                let run = reg.canvas_text(text, font, &s);
                let what = format!("{font} {text:?} ls {ls}");
                near(run.width, measure_spaced(&lib, text, font, ls), &what);
                near(reg.measure_spaced(text, font, ls), run.width, &what);
                let line = text_line(
                    &lib,
                    &[Run {
                        text,
                        css_font: font,
                        letter_spacing: ls,
                        variations: &[],
                    }],
                );
                near(line.width, run.width, &what);
                assert_eq!(line.clusters.len(), run.clusters.len(), "{what}");
                for (c, r) in line.clusters.iter().zip(&run.clusters) {
                    assert_eq!((c.start, c.end, c.rtl), (r.start, r.end, r.rtl), "{what}");
                    near(c.x, r.x, &what);
                    near(c.advance, r.advance, &what);
                    let ids: Vec<u32> = c.glyphs.iter().map(|g| g.id).collect();
                    let run_ids: Vec<u32> = r.glyphs.iter().map(|g| g.id).collect();
                    assert_eq!(ids, run_ids, "{what}");
                    for (g, h) in c.glyphs.iter().zip(&r.glyphs) {
                        near(g.x, h.x, &what);
                        // No `BASE` `romn` in these faces: the alphabetic baseline is the origin.
                        near(g.y, h.y, &what);
                    }
                }
            }
        }
        // Line breaks at several wrap widths: the run's widths break as `measure_text`'s.
        let words: Vec<&str> = "Zażółć gęślą jaźń quick brown fox ab fi AV Ha na Hana 123"
            .split(' ')
            .collect();
        for wrap in [40.0, 90.0, 150.0, 260.0, 400.0] {
            let by_run = breaks(&words, wrap, |l| reg.canvas_text(l, font, &state()).width);
            let by_measure = breaks(&words, wrap, |l| measure_text(&lib, l, font));
            assert_eq!(by_run, by_measure, "{font} wrap {wrap}");
        }
    }
}

/// Letter spacing that makes a cluster's advance negative keeps its glyphs and its range (CSS Text
/// 3 allows negative spacing; the patched `usvg` no longer drops such a cluster). `ab` in "BF
/// Metrics" at 10px with -10px spacing (`make-metrics.py`): `a` 600 - 50 (`kern` `a b`) units at
/// 0.01 px per unit, then -10: -4.5; `b` 500 units, the last cluster, unspaced: 5; the width is
/// their sum, 0.5. In the canvas run, `text_line` (`Text`'s query) and every width alike.
#[test]
fn negative_letter_spacing_keeps_every_glyph_and_range() {
    let mut reg = registry();
    let lib = reg.library();
    let (font, ls) = ("10px 'BF Metrics'", -10.0);
    let (a, b) = (2, 3); // glyph ids: `.notdef`, space, `a`, `b` (`make-metrics.py` GLYPHS)
    let s = TextState {
        letter_spacing: ls,
        ..state()
    };
    let run = reg.canvas_text("ab", font, &s);
    let got: Vec<(u32, u32, Vec<u32>)> = run
        .clusters
        .iter()
        .map(|c| (c.start, c.end, c.glyphs.iter().map(|g| g.id).collect()))
        .collect();
    assert_eq!(got, [(0, 1, vec![a]), (1, 2, vec![b])], "canvas clusters");
    near(run.clusters[0].x, 0.0, "a x");
    near(run.clusters[0].advance, -4.5, "a advance");
    near(run.clusters[1].x, -4.5, "b x");
    near(run.clusters[1].advance, 5.0, "b advance");
    near(run.clusters[0].glyphs[0].x, 0.0, "a glyph x");
    near(run.clusters[1].glyphs[0].x, -4.5, "b glyph x");
    assert!(
        run.clusters
            .iter()
            .all(|c| c.glyphs.iter().all(|g| g.outline.is_some())),
        "both glyphs have an outline to draw"
    );
    near(run.width, 0.5, "canvas run");
    near(run.metrics.width, 0.5, "TextMetrics.width");
    // The ink box spans both glyphs: `b`'s box x -30..400 at -4.5, `a`'s 50..550 at 0.
    near(run.metrics.actual_left, 4.5 + 0.3, "actualBoundingBoxLeft");
    near(run.metrics.actual_right, 5.5, "actualBoundingBoxRight");
    near(reg.measure_spaced("ab", font, ls), 0.5, "measure_text");
    // The underline spans the pen's extent, -4.5..0.5 (vendor/README `usvg` item 13), not the
    // width: the test-only `measure_spaced` measures that extent.
    near(
        measure_spaced(&lib, "ab", font, ls),
        5.0,
        "underline extent",
    );
    let runs = [Run {
        text: "ab",
        css_font: font,
        letter_spacing: ls,
        variations: &[],
    }];
    near(reg.measure_runs(&runs), 0.5, "measure_runs");
    let line = reg.text_line(&runs);
    near(line.width, 0.5, "text_line");
    let got: Vec<(u32, u32, Vec<u32>)> = line
        .clusters
        .iter()
        .map(|c| (c.start, c.end, c.glyphs.iter().map(|g| g.id).collect()))
        .collect();
    assert_eq!(
        got,
        [(0, 1, vec![a]), (1, 2, vec![b])],
        "text_line clusters"
    );
    // Negative word spacing keeps the space and its glyph too: `a b` with -10px makes the space
    // 2.5 - 10 = -7.5; the line is 6 - 7.5 + 5 = 3.5.
    let w = TextState {
        word_spacing: -10.0,
        ..state()
    };
    let run = reg.canvas_text("a b", font, &w);
    assert_eq!(
        run.clusters
            .iter()
            .map(|c| (c.start, c.end))
            .collect::<Vec<_>>(),
        [(0, 1), (1, 2), (2, 3)]
    );
    near(run.clusters[1].advance, -7.5, "space advance");
    near(run.width, 3.5, "word spacing");
    // Positions are from the pen's start, the line's visual start, also right to left (where `usvg`
    // anchors by the advances' extent): "BF Runs" (`make-runs.py`) at 10px with -10px spacing.
    // `אב` draws bet (550 units, spaced: -4.5) at 0, then alef (650, the visual last, unspaced) at
    // -4.5; `a אב` draws a (-4), space (-7.5), bet (-4.5), alef from 0.
    let font = "10px 'BF Runs'";
    let place = |reg: &mut super::super::library::FontRegistry, text: &str| {
        reg.canvas_text(text, font, &s)
            .clusters
            .iter()
            .map(|c| (c.start, c.x, c.advance, c.rtl, c.glyphs[0].x))
            .collect::<Vec<_>>()
    };
    let expect = |got: Vec<(u32, f64, f64, bool, f64)>, want: &[(u32, f64, f64, bool)]| {
        assert_eq!(got.len(), want.len(), "{got:?}");
        for (g, w) in got.iter().zip(want) {
            assert_eq!((g.0, g.3), (w.0, w.3), "{got:?}");
            near(g.1, w.1, "x");
            near(g.2, w.2, "advance");
            near(g.4, w.1, "glyph x");
        }
    };
    expect(
        place(&mut reg, "\u{5D0}\u{5D1}"),
        &[(0, -4.5, 6.5, true), (1, 0.0, -4.5, true)],
    );
    expect(
        place(&mut reg, "a \u{5D0}\u{5D1}"),
        &[
            (0, 0.0, -4.0, false),
            (1, -4.0, -7.5, false),
            (2, -16.0, 6.5, true),
            (3, -11.5, -4.5, true),
        ],
    );
}

/// The text state members the layout takes: kerning off drops the `a b` pair, small caps draws
/// `a.sc`, word spacing widens each space.
#[test]
fn the_text_state_reaches_the_layout() {
    let mut reg = registry();
    let font = "100px 'BF Metrics'";
    // `a` 600 - 50 (kern) + `b` 500 units at 0.1 px per unit.
    near(reg.canvas_text("ab", font, &state()).width, 105.0, "kerned");
    let off = TextState {
        kerning: false,
        ..state()
    };
    near(reg.canvas_text("ab", font, &off).width, 110.0, "no kerning");
    let caps = TextState {
        small_caps: true,
        ..state()
    };
    let run = reg.canvas_text("a", font, &caps);
    assert_eq!(run.clusters[0].glyphs[0].id, 5, "a.sc");
    near(run.width, 45.0, "small caps");
    // The font's own `small-caps` is the same.
    near(
        reg.canvas_text("a", "small-caps 100px 'BF Metrics'", &state())
            .width,
        45.0,
        "font small caps",
    );
    let spaced = TextState {
        word_spacing: 7.0,
        ..state()
    };
    near(
        reg.canvas_text("a a", font, &spaced).width,
        60.0 + 25.0 + 7.0 + 60.0,
        "word spacing",
    );
}

/// Canvas `direction` is the bidi paragraph level (vendor/README.md, `usvg` item 14): in "BF Runs"
/// at 100 px (0.1 px per unit) `a` 60, `b` 70, alef 65, bet 55 px. A left-to-right paragraph draws
/// `a b` then the Hebrew run reversed (bet, alef); a right-to-left one puts the Hebrew run first,
/// on the left. Positions from the pen's start in visual order; the width and the cluster ranges
/// stay; the level is part of the cache key.
#[test]
fn direction_is_the_bidi_paragraph_level() {
    let mut reg = registry();
    let font = "100px 'BF Runs'";
    let text = "ab\u{5D0}\u{5D1}";
    let rtl = TextState {
        rtl: true,
        ..state()
    };
    let at = |run: &CanvasText| -> Vec<(u32, f64, bool)> {
        run.clusters.iter().map(|c| (c.start, c.x, c.rtl)).collect()
    };
    let ltr = reg.canvas_text(text, font, &state());
    near(ltr.width, 250.0, "ltr width");
    let want_ltr = [
        (0, 0.0, false),
        (1, 60.0, false),
        (2, 185.0, true),
        (3, 130.0, true),
    ];
    let want_rtl = [
        (0, 120.0, false),
        (1, 180.0, false),
        (2, 55.0, true),
        (3, 0.0, true),
    ];
    for (run, want, what) in [
        (&ltr, &want_ltr, "ltr"),
        (&reg.canvas_text(text, font, &rtl), &want_rtl, "rtl"),
    ] {
        let got = at(run);
        assert_eq!(got.len(), want.len(), "{what}");
        for ((s, x, r), (ws, wx, wr)) in got.iter().zip(want.iter()) {
            assert_eq!((s, r), (ws, wr), "{what}");
            near(*x, *wx, what);
        }
        near(run.width, 250.0, what);
        // Each glyph sits at its cluster's left edge (box glyphs, no offsets).
        for c in &run.clusters {
            near(c.glyphs[0].x, c.x, what);
        }
    }
    // Latin alone keeps its order in a right-to-left paragraph (an embedded left-to-right run).
    let latin = reg.canvas_text("ab", font, &rtl);
    near(latin.clusters[1].x, 60.0, "latin rtl");
    // The level is in the key: a left-to-right call after the right-to-left one is not its hit.
    let again = reg.canvas_text(text, font, &state());
    assert_eq!(at(&again), at(&ltr));
}

/// A raw SVG `<text direction="rtl">` (SVG 2 `direction`; `usvg` item 14): a right-to-left paragraph,
/// and `text-anchor: start` at its right side (`end` at its left).
#[test]
fn svg_direction_rtl_sets_the_paragraph_level_and_the_anchor_side() {
    let mut reg = registry();
    let lib = reg.library();
    let ink = |attrs: &str, text: &str| -> (f32, f32) {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="200"><text x="500" y="100" font-family="BF Runs" font-size="100" {attrs}>{text}</text></svg>"#
        );
        let tree = super::super::runs::parse(&lib, &svg).unwrap();
        let t = super::super::runs::first_text(tree.root()).unwrap();
        let b = t.bounding_box();
        (b.left(), b.right())
    };
    // `a b` is 130 px wide: `start` puts its right side at x = 500 in a right-to-left chunk.
    let (l, r) = ink(r#"direction="rtl""#, "ab");
    near(f64::from(r), 500.0, "rtl start right");
    near(f64::from(l), 370.0, "rtl start left");
    let (l, _) = ink(r#"direction="rtl" text-anchor="end""#, "ab");
    near(f64::from(l), 500.0, "rtl end left");
    let (l, _) = ink("", "ab");
    near(f64::from(l), 500.0, "ltr start left");
    // The Hebrew run first in a right-to-left paragraph: its glyphs left of the Latin ones.
    let glyph_x = |attrs: &str| -> Vec<f32> {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="200"><text x="0" y="100" font-family="BF Runs" font-size="100" {attrs}>a&#x5D0;</text></svg>"#
        );
        let tree = super::super::runs::parse(&lib, &svg).unwrap();
        let t = super::super::runs::first_text(tree.root()).unwrap();
        let mut g: Vec<(usize, f32)> = t.layouted()[0]
            .positioned_glyphs
            .iter()
            .map(|g| (g.cluster_byte(), g.transform().tx))
            .collect();
        g.sort_by_key(|(b, _)| *b);
        g.into_iter().map(|(_, x)| x).collect()
    };
    let ltr = glyph_x("");
    let rtl = glyph_x(r#"direction="rtl" text-anchor="end""#);
    // Logical order a, alef: left-to-right a at 0, alef at 60; right-to-left alef at 0, a at 65.
    assert_eq!(ltr.len(), 2);
    assert!(ltr[0] < ltr[1], "{ltr:?}");
    assert!(rtl[0] > rtl[1], "{rtl:?}");
}

/// A colour glyph is flagged, and its id names an entry with its picture and no path data: canvas
/// never fills its outline. Apple Color Emoji (`sbix`, macOS).
#[cfg(target_os = "macos")]
#[test]
fn a_colour_glyph_is_flagged_and_sent_as_its_picture() {
    let mut reg = registry();
    let run = reg.canvas_text("a\u{1F600}", "40px Helvetica", &state());
    let glyphs: Vec<_> = run.clusters.iter().flat_map(|c| &c.glyphs).collect();
    assert_eq!(glyphs.len(), 2);
    assert!(!glyphs[0].color && glyphs[0].outline.is_some());
    assert!(glyphs[1].color, "{glyphs:?} {:?}", run.faces);
    let entry = run
        .outlines
        .iter()
        .find(|(id, _)| Some(*id) == glyphs[1].outline)
        .map(|(_, o)| o)
        .expect("the colour glyph's entry is sent");
    assert!(entry.d.is_empty());
    let picture = reg
        .canvas_picture(run.generation, glyphs[1].outline.expect("an id"))
        .expect("a picture");
    assert!(
        picture.refusal.is_none() && picture.images.len() == 1,
        "{picture:?}"
    );
    // Its ink still counts in the metrics (the font's extents for it).
    assert!(run.metrics.actual_ascent > 30.0, "{:?}", run.metrics);
}

/// The colour flag follows the patched `usvg`'s draw order (COLR, an `SVG ` document, a PNG
/// bitmap, else the outline; `testdata/make-color-kinds.py`): a blank glyph and a bitmap usvg does
/// not draw (`sbix` `jpg `) keep no flag, the outline drawn; a colour glyph's id names its picture.
#[test]
fn the_colour_flag_follows_usvgs_draw_order() {
    let mut reg = registry();
    let run = reg.canvas_text("o j p s", "100px 'BF Color Kinds'", &state());
    let glyphs: Vec<_> = run.clusters.iter().flat_map(|c| &c.glyphs).collect();
    let flags: Vec<_> = glyphs
        .iter()
        .map(|g| (g.color, g.outline.is_some()))
        .collect();
    assert_eq!(
        flags,
        [
            (false, true),  // o: an outline
            (false, false), // space: blank
            (false, true),  // j: `sbix` `jpg `, not drawn by usvg: its outline
            (false, false),
            (true, true), // p: an `sbix` PNG
            (false, false),
            (true, true), // s: an `SVG ` document
        ]
    );
}

/// The document of a glyph has the limits of every SVG document on what the XML parser reads: past
/// them it is not drawn, as one that does not parse, and the glyph is its outline.
#[test]
fn a_glyph_document_over_the_limits_of_the_xml_is_not_drawn() {
    let attributes = |n: usize| -> String { (0..n).map(|i| format!(" a{i}=''")).collect() };
    let prefixes = |n: usize| -> String { (0..n).map(|i| format!(" xmlns:a{i}='u'")).collect() };
    let dir = std::env::temp_dir().join(format!("ox-glyph-svg-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (i, (attributes, drawn)) in [
        (attributes(1000), true),
        (attributes(1001), false),
        (prefixes(256), true),
        (prefixes(257), false),
        (" a".to_owned(), false),
    ]
    .into_iter()
    .enumerate()
    {
        let svg = format!(
            "<svg xmlns='http://www.w3.org/2000/svg'><g{attributes}/><path d='M0 0h500v-500z'/></svg>"
        );
        let path = dir.join(format!("{i}.ttf"));
        std::fs::write(&path, color_kinds_with_glyph_document(svg.as_bytes())).unwrap();
        let mut reg = FontRegistry::new(Vec::new());
        reg.register("BF Glyph", &path, "400").unwrap();
        let run = reg.canvas_text("s", "100px 'BF Glyph'", &state());
        let glyph = &run.clusters[0].glyphs[0];
        assert_eq!((glyph.color, glyph.outline.is_some()), (drawn, true), "{i}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The font of `color-kinds.ttf` with `svg` as the document of its first `SVG ` glyph (OpenType
/// `SVG ` table, version 0): the new table at the end of the file, its record pointed there.
fn color_kinds_with_glyph_document(svg: &[u8]) -> Vec<u8> {
    let mut font = std::fs::read(testdata("color-kinds.ttf")).unwrap();
    let int = |b: &[u8]| u32::from_be_bytes(b.try_into().unwrap());
    let record = font.windows(4).position(|w| w == b"SVG ").unwrap();
    let table = int(&font[record + 8..record + 12]) as usize;
    let list = table + int(&font[table + 2..table + 6]) as usize;
    let first = [font[list + 2], font[list + 3]];
    let mut new = [0, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0, 1].to_vec();
    new.extend([first, first].concat());
    new.extend(14u32.to_be_bytes());
    new.extend(u32::try_from(svg.len()).unwrap().to_be_bytes());
    new.extend(svg);
    font.resize(font.len().next_multiple_of(4), 0);
    let at = u32::try_from(font.len()).unwrap();
    font[record + 8..record + 12].copy_from_slice(&at.to_be_bytes());
    font[record + 12..record + 16]
        .copy_from_slice(&u32::try_from(new.len()).unwrap().to_be_bytes());
    font.extend(new);
    font
}

/// A blank glyph of a colour font is not a colour glyph (macOS: Apple Color Emoji's space).
#[cfg(target_os = "macos")]
#[test]
fn a_blank_glyph_of_a_colour_font_is_not_flagged() {
    let mut reg = registry();
    let run = reg.canvas_text("\u{1F600} \u{1F600}", "40px 'Apple Color Emoji'", &state());
    let flags: Vec<_> = run
        .clusters
        .iter()
        .flat_map(|c| &c.glyphs)
        .map(|g| g.color)
        .collect();
    assert_eq!(flags, [true, false, true], "{:?}", run.faces);
}

fn expect(got: TextMetrics, want: TextMetrics, what: &str) {
    let g = [
        got.width,
        got.actual_left,
        got.actual_right,
        got.actual_ascent,
        got.actual_descent,
        got.font_ascent,
        got.font_descent,
        got.em_ascent,
        got.em_descent,
        got.hanging,
        got.alphabetic,
        got.ideographic,
    ];
    let w = [
        want.width,
        want.actual_left,
        want.actual_right,
        want.actual_ascent,
        want.actual_descent,
        want.font_ascent,
        want.font_descent,
        want.em_ascent,
        want.em_descent,
        want.hanging,
        want.alphabetic,
        want.ideographic,
    ];
    for (i, (a, b)) in g.iter().zip(w).enumerate() {
        assert!(
            (a - b).abs() < 1e-3,
            "{what}: value {i}: {got:?} vs {want:?}"
        );
    }
}

/// The whole WHATWG `TextMetrics` set without a `BASE` table: Oxtrope's values. "BF Metrics" at 100
/// px (0.1 px per unit): hhea 900 / -300; em box 900 and 300 scaled to one em, 75 / 25; hanging 0.8
/// em; ideographic at the em box's bottom.
#[test]
fn text_metrics_without_base() {
    let mut reg = registry();
    let font = "100px 'BF Metrics'";
    let boxes = TextMetrics {
        font_ascent: 90.0,
        font_descent: 30.0,
        em_ascent: 75.0,
        em_descent: 25.0,
        hanging: 80.0,
        alphabetic: 0.0,
        ideographic: -25.0,
        ..TextMetrics::default()
    };
    // `a` (x 5..55, y 0..50) then `b` at 55 (kerned): x 52..95, y -15..70.
    expect(
        reg.canvas_text("ab", font, &state()).metrics,
        TextMetrics {
            width: 105.0,
            actual_left: -5.0,
            actual_right: 95.0,
            actual_ascent: 70.0,
            actual_descent: 15.0,
            ..boxes
        },
        "ab",
    );
    // `b` alone reaches 3 px left of the alignment point.
    expect(
        reg.canvas_text("b", font, &state()).metrics,
        TextMetrics {
            width: 50.0,
            actual_left: 3.0,
            actual_right: 40.0,
            actual_ascent: 70.0,
            actual_descent: 15.0,
            ..boxes
        },
        "b",
    );
    // `o`: the tight box (x 10..60, y 0..60), not its control point's 70.
    expect(
        reg.canvas_text("o", font, &state()).metrics,
        TextMetrics {
            width: 70.0,
            actual_left: -10.0,
            actual_right: 60.0,
            actual_ascent: 60.0,
            actual_descent: 0.0,
            ..boxes
        },
        "o",
    );
    // No ink: a zero ink box.
    expect(
        reg.canvas_text("  ", font, &state()).metrics,
        TextMetrics {
            width: 50.0,
            ..boxes
        },
        "spaces",
    );
    expect(reg.canvas_text("", font, &state()).metrics, boxes, "empty");
    // At another size every value scales.
    let half = reg.canvas_text("ab", "50px 'BF Metrics'", &state()).metrics;
    near(half.hanging, 40.0, "hanging at 50 px");
    near(half.em_ascent, 37.5, "em at 50 px");
}

/// The whole set with a `BASE` table: the `DFLT` script's `hang`, `ideo`, `idtp` (600, -200, 800
/// at 0.1 px per unit), not `latn`'s.
#[test]
fn text_metrics_with_base() {
    let mut reg = registry();
    expect(
        reg.canvas_text("a", "100px 'BF Metrics Base'", &state())
            .metrics,
        TextMetrics {
            width: 60.0,
            actual_left: -5.0,
            actual_right: 55.0,
            actual_ascent: 50.0,
            actual_descent: 0.0,
            font_ascent: 90.0,
            font_descent: 30.0,
            em_ascent: 80.0,
            em_descent: 20.0,
            hanging: 60.0,
            alphabetic: 0.0,
            ideographic: -20.0,
        },
        "BF Metrics Base",
    );
}

/// The values of `a` at 100px in a face with `BASE` values `hang ideo idtp romn` (font units): the
/// ink box, the font box (900 / -300) and the em box and baselines from the alphabetic baseline.
fn based(hang: f64, ideo: f64, idtp: f64, romn: f64) -> TextMetrics {
    let a = romn / 10.0;
    TextMetrics {
        width: 60.0,
        actual_left: -5.0,
        actual_right: 55.0,
        actual_ascent: 50.0 - a,
        actual_descent: a,
        font_ascent: 90.0 - a,
        font_descent: 30.0 + a,
        em_ascent: idtp / 10.0 - a,
        em_descent: -ideo / 10.0 + a,
        hanging: hang / 10.0 - a,
        alphabetic: 0.0,
        ideographic: ideo / 10.0 - a,
    }
}

/// A `BASE` table without `DFLT`: the first script record's values (`cyrl`, before `latn`).
#[test]
fn text_metrics_with_a_base_without_dflt() {
    let mut reg = registry();
    let run = reg.canvas_text("a", "100px 'BF Metrics Cyrl'", &state());
    expect(
        run.metrics,
        based(610.0, -220.0, 780.0, 0.0),
        "BF Metrics Cyrl",
    );
}

/// A variable `BASE` (an item variation store): the values at the face's `wght` coordinate, the
/// masters' at 100 and 900 and halfway between at 500.
#[test]
fn text_metrics_with_a_variable_base() {
    let mut reg = registry();
    for (weight, want) in [
        (100, based(600.0, -200.0, 800.0, 0.0)),
        (500, based(650.0, -250.0, 850.0, 20.0)),
        (900, based(700.0, -300.0, 900.0, 40.0)),
    ] {
        let run = reg.canvas_text("a", &format!("{weight} 100px 'BF Metrics Var'"), &state());
        expect(run.metrics, want, &format!("wght {weight}"));
        // The glyph sits on the alphabetic baseline: its origin `romn` below it.
        let g = &run.clusters[0].glyphs[0];
        near(g.y, want.actual_descent, &format!("wght {weight} origin"));
    }
}

/// A `BASE` table with `ideo` and `romn` only: the em box's top one em above `ideo`, the hanging
/// baseline 0.8 em above the alphabetic one, every value from the alphabetic baseline at `romn`
/// (2 px above the glyph origin), and the glyphs placed on it.
#[test]
fn text_metrics_with_a_partial_base() {
    let mut reg = registry();
    let run = reg.canvas_text("a", "100px 'BF Metrics Ideo'", &state());
    expect(
        run.metrics,
        TextMetrics {
            width: 60.0,
            actual_left: -5.0,
            actual_right: 55.0,
            actual_ascent: 48.0,
            actual_descent: 2.0,
            font_ascent: 88.0,
            font_descent: 32.0,
            em_ascent: 73.0,
            em_descent: 27.0,
            hanging: 80.0,
            alphabetic: 0.0,
            ideographic: -27.0,
        },
        "BF Metrics Ideo",
    );
    near(
        run.clusters[0].glyphs[0].y,
        2.0,
        "glyph origin below the alphabetic baseline",
    );
}

/// The run's faces, glyphs and outlines: a glyph's outline placed by its face's scale and origin
/// covers the same box as the path `Text` draws (the patched `usvg`'s flattened text) at a
/// variable instance between masters.
#[test]
fn outlines_are_the_ones_text_draws() {
    let mut reg = registry();
    let lib = reg.library();
    let font = "500 40px 'BF Var Advances'";
    let run = reg.canvas_text("HanH", font, &state());
    assert_eq!(run.faces.len(), 1);
    assert_eq!(run.faces[0].path, testdata("var-advances.ttf"));
    near(run.faces[0].scale, 0.04, "scale");
    assert!(run.outlines.iter().all(|(_, o)| o.d.starts_with('M')));
    // `H` twice, one outline.
    assert_eq!(run.outlines.len(), 3);
    let mut kept = Kept::default();
    let (_, _, _, glyphs) = kept.drawn(&run);
    let (mut left, mut top, mut right, mut bottom) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for (face, _, x, y, o) in glyphs {
        let b = o.unwrap().bounds.unwrap();
        let s = run.faces[face as usize].scale;
        left = left.min(x + f64::from(b[0]) * s);
        right = right.max(x + f64::from(b[2]) * s);
        top = top.min(y - f64::from(b[3]) * s);
        bottom = bottom.max(y - f64::from(b[1]) * s);
    }
    let svg = super::super::measure::text_svg(
        &lib,
        "HanH",
        &super::super::css::parse_font(font).unwrap(),
        &state(),
    );
    let tree = super::super::runs::parse(&lib, &svg).unwrap();
    let text = super::super::runs::first_text(tree.root()).unwrap();
    // The glyphs' path, not the underline the measuring text carries.
    let underline = text.layouted()[0]
        .underline
        .as_ref()
        .unwrap()
        .data()
        .bounds();
    let drawn: Vec<_> = text
        .flattened()
        .children()
        .iter()
        .filter_map(|n| match n {
            usvg::Node::Path(p) if p.data().bounds() != underline => Some(p.data().bounds()),
            _ => None,
        })
        .collect();
    assert_eq!(drawn.len(), 1, "one path of glyphs");
    let d = drawn[0];
    near(left, f64::from(d.left()), "left");
    near(right, f64::from(d.right()), "right");
    near(top, f64::from(d.top()), "top");
    near(bottom, f64::from(d.bottom()), "bottom");
    // The heavier instance has wider stems than the default one.
    let thin = reg.canvas_text("H", "100 40px 'BF Var Advances'", &state());
    assert_ne!(thin.outlines[0].1.d, run.outlines[0].1.d);
}

/// A repeated string hits the cache: the second call lays out nothing, its parsed font, layout and
/// font box are hits (the outline plan and ids are the layout's), it sends no outline, and it
/// draws the same.
#[test]
fn a_repeated_string_hits_the_cache() {
    let mut reg = registry();
    let mut kept = Kept::default();
    let font = "30px 'BF Metrics'";
    let first = reg.canvas_text("ab oa", font, &state());
    // `a`, `b`, `o`; the space has no outline.
    assert_eq!(first.outlines.len(), 3);
    let first = kept.drawn(&first);
    let before = reg.text_cache_stats();
    let calls = usvg::layout::shape_text_calls();
    let again = reg.canvas_text("ab oa", font, &state());
    let after = reg.text_cache_stats();
    assert!(again.outlines.is_empty(), "no outline sent twice");
    assert_eq!(kept.drawn(&again), first);
    assert_eq!(after.misses, before.misses, "no miss");
    assert_eq!(
        after.hits - before.hits,
        4,
        "the parsed font and the layout, the parsed font and the font box: {after:?}"
    );
    assert_eq!(usvg::layout::shape_text_calls(), calls, "nothing shaped");
    // `measure_text` of the same string and font is the same entry.
    let w = reg.measure_text("ab oa", font);
    assert_eq!(w, first.0);
    assert_eq!(reg.text_cache_stats().misses, before.misses);
    // A font that parses alike shares it: only the string's parse is new.
    reg.canvas_text("ab oa", "normal 30px \"BF Metrics\"", &state());
    assert_eq!(reg.text_cache_stats().misses, before.misses + 1);
    // Another state is another entry; its outlines were sent already.
    let unkerned = reg.canvas_text(
        "ab oa",
        font,
        &TextState {
            kerning: false,
            ..state()
        },
    );
    assert!(reg.text_cache_stats().misses > before.misses);
    assert!(unkerned.outlines.is_empty());
    kept.drawn(&unkerned);
    // Another text sends only its new outline.
    let more = reg.canvas_text("ab o\u{e9}", font, &state());
    assert!(more.outlines.len() <= 1, "{:?}", more.outlines);
    kept.drawn(&more);
}

/// Outline ids (`canvas_text`): an id's outline is sent once per generation; the Soft level and a
/// registration start a new generation, after which the outlines are sent again.
#[test]
fn outlines_are_sent_once_per_generation() {
    let mut reg = registry();
    let font = "30px 'BF Metrics'";
    let first = reg.canvas_text("abo", font, &state());
    assert_eq!(first.outlines.len(), 3);
    let ids: Vec<_> = first.outlines.iter().map(|(id, _)| *id).collect();
    let again = reg.canvas_text("abo", font, &state());
    assert_eq!(again.generation, first.generation);
    assert!(again.outlines.is_empty());
    // The same outline at another size is the same id.
    let big = reg.canvas_text("ba", "60px 'BF Metrics'", &state());
    assert!(big.outlines.is_empty());
    let big_ids: Vec<_> = big
        .clusters
        .iter()
        .flat_map(|c| &c.glyphs)
        .filter_map(|g| g.outline)
        .collect();
    assert_eq!(big_ids, [ids[1], ids[0]]);
    // The Soft level: a new generation, every outline sent again.
    reg.release_text_cache();
    let soft = reg.canvas_text("abo", font, &state());
    assert_ne!(soft.generation, first.generation);
    assert_eq!(soft.outlines, first.outlines);
    // A registration too.
    reg.register("BF Runs 2", &testdata("runs.ttf"), "400")
        .unwrap();
    let registered = reg.canvas_text("abo", font, &state());
    assert_ne!(registered.generation, soft.generation);
    assert_eq!(registered.outlines.len(), 3);
}

/// The cache stays within its byte bound while strings keep coming (the least recently used go),
/// and is empty after the Soft level's release; what it held comes back the same. The outline table
/// stays within a quarter of the bound, inside it with the entries.
#[test]
fn the_cache_stays_within_its_bound_and_empties_at_the_soft_level() {
    const BOUND: usize = 64 << 10;
    let mut reg = registry().with_cache_bound(BOUND);
    let mut kept = Kept::default();
    let font = "24px 'BF Metrics'";
    let first = reg.canvas_text("ab o", font, &state());
    let first = kept.drawn(&first);
    let mut peak = 0;
    for i in 0..2000 {
        let text = format!("ab o {i} {}", "ba".repeat(i % 7));
        let run = reg.canvas_text(&text, font, &state());
        kept.drawn(&run);
        reg.measure_text(&text, "13px 'BF Runs'");
        let s = reg.text_cache_stats();
        assert!(s.bytes + s.outline_ids <= BOUND, "{s:?}");
        assert!(s.outline_ids <= BOUND / 4 + 256, "{s:?}");
        peak = peak.max(s.bytes);
    }
    assert!(peak > BOUND / 2, "the bound was reached: {peak}");
    // The first string went long ago; laid out again it is the same.
    let s = reg.text_cache_stats();
    let run = reg.canvas_text("ab o", font, &state());
    assert_eq!(kept.drawn(&run), first);
    assert!(reg.text_cache_stats().misses > s.misses);
    // The Soft level empties it.
    let s = reg.text_cache_stats();
    assert_eq!(reg.release_text_cache(), s.bytes + s.outline_ids);
    let s = reg.text_cache_stats();
    assert_eq!((s.entries, s.bytes, s.outline_ids), (0, 0, 0));
    let run = reg.canvas_text("ab o", font, &state());
    assert_eq!(kept.drawn(&run), first);
    // The default bound is 32 MiB.
    assert_eq!(
        FontRegistry::new(Vec::new()).text_cache_stats().bound,
        super::super::TEXT_CACHE_BYTES
    );
}

/// A registration empties the cache (another library).
#[test]
fn a_registration_empties_the_cache() {
    let mut reg = FontRegistry::new(Vec::new());
    let mut kept = Kept::default();
    reg.register("BF Metrics", &testdata("metrics.ttf"), "400")
        .unwrap();
    let a = reg.canvas_text("ab", "20px 'BF Metrics'", &state());
    let a = kept.drawn(&a);
    assert!(reg.text_cache_stats().entries > 0);
    reg.register("BF Runs", &testdata("runs.ttf"), "400")
        .unwrap();
    assert_eq!(reg.text_cache_stats().entries, 0);
    let again = reg.canvas_text("ab", "20px 'BF Metrics'", &state());
    assert_eq!(kept.drawn(&again), a);
}

/// Each colour glyph's source and each picture sent count in the outline table's bytes (the binding
/// keeps a picture for its generation): many distinct emoji keep the table within a quarter of the
/// bound (one picture over at most) and start new generations. Apple Color Emoji (`sbix`, macOS).
#[cfg(target_os = "macos")]
#[test]
fn colour_pictures_count_in_the_outline_table_and_start_new_generations() {
    const BOUND: usize = 4 << 20;
    let mut reg = registry().with_cache_bound(BOUND);
    let first = reg.canvas_text("\u{1F600}", "48px Helvetica", &state());
    let mut generations = std::collections::HashSet::new();
    let mut largest = 0;
    for cp in 0x1F600..0x1F650u32 {
        let text = char::from_u32(cp).unwrap().to_string();
        let run = reg.canvas_text(&text, "48px Helvetica", &state());
        generations.insert(run.generation);
        let id = run.clusters[0].glyphs[0].outline.expect("an id");
        let before = reg.text_cache_stats().outline_ids;
        let picture = reg.canvas_picture(run.generation, id).expect("a picture");
        let s = reg.text_cache_stats();
        assert_eq!(s.outline_ids - before, picture.bytes(), "{s:?}");
        // A 160 px strike's pixels.
        assert!(picture.bytes() > 4 * 160 * 100, "{}", picture.bytes());
        largest = largest.max(picture.bytes() + (64 << 10));
        assert!(s.outline_ids <= BOUND / 4 + largest, "{s:?}");
        assert!(s.bytes + s.outline_ids <= BOUND, "{s:?}");
        // An id of another generation has no picture.
        assert!(reg.canvas_picture(run.generation + 1, id).is_none());
    }
    generations.insert(first.generation);
    assert!(generations.len() > 1, "{generations:?}");
}
