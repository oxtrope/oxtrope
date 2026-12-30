//! Styled runs of `Text` through the rasterizer's own text layout (`measure_runs`, `font_metrics`,
//! `text_line`): one line of runs, each in its own CSS font, laid out as one `<text>` whose runs are
//! `<tspan>`s, the form `@oxtrope/2d` draws a line of a `Text` with styled runs in (one text chunk,
//! shaped and bidi-reordered across the runs by the patched `usvg`). The same `<text>` gives the
//! line's advance width (`measure_runs`, the underline extent as in `measure_text`), the ascent and
//! descent of a font (`font_metrics`, from the patched `usvg` span) and the clusters and glyphs of the
//! line (`text_line`, the glyph and cluster query).

use std::fmt::Write as _;
use std::sync::Arc;

use usvg::{Group, Node, Options, Resolvers, Tree};

use super::css::{CssFont, parse_font};
use super::library::FontLibrary;
use super::matching::Style;
use super::measure::{DEFAULT_FONT, axes_value, family_list, spacing_attr, text_svg, xml};
use super::resolver::LibraryResolver;

/// One run of a line: its text, its CSS font, the letter spacing it is drawn with (px) and the
/// variation axes its font sets (canonical, `css::parse_variations`).
#[derive(Clone, Debug, PartialEq)]
pub struct Run<'a> {
    pub text: &'a str,
    pub css_font: &'a str,
    pub letter_spacing: f64,
    pub variations: &'a [([u8; 4], f32)],
}

/// A glyph of a cluster: its face (an index into [`Line::faces`]), its id in that face and its
/// origin in px from the line's visual start (x right, y down from the baseline).
#[derive(Clone, Debug, PartialEq)]
pub struct LineGlyph {
    pub face: u32,
    pub id: u32,
    pub x: f64,
    pub y: f64,
}

/// A face a line draws glyphs from: its `usvg` font key in the library ([`FontLibrary::id`]), the
/// variation coordinates its glyphs are drawn at (the span's settings with the optical size, kept
/// to the face's own axes and clamped to their ranges, in axis order, as the patched `usvg`
/// instances the face) and its scale, px per font unit (the size over the units per em), with the
/// file and index the face is read from (the ones `resolve_font` names). A glyph's outline is the
/// face's outline at those coordinates, scaled by `scale` (y up in font units) and moved to the
/// glyph's origin.
#[derive(Clone, Debug, PartialEq)]
pub struct LineFace {
    pub key: u64,
    pub coords: Vec<([u8; 4], f32)>,
    pub scale: f64,
    pub path: std::path::PathBuf,
    pub index: u32,
}

/// A cluster of a line (the shaper's glyph cluster: a ligature's characters, a base and its marks):
/// its UTF-16 range in the line's text (the runs' texts joined), its left edge and advance in px
/// from the line's visual start, whether it is right-to-left, and its glyphs in drawing order.
#[derive(Clone, Debug, PartialEq)]
pub struct LineCluster {
    pub start: u32,
    pub end: u32,
    pub x: f64,
    pub advance: f64,
    pub rtl: bool,
    pub glyphs: Vec<LineGlyph>,
}

/// A laid-out line: its advance width (the sum of its clusters' advances, letter spacing as drawn), its
/// clusters in logical order and the faces their glyphs come from.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Line {
    pub width: f64,
    pub clusters: Vec<LineCluster>,
    pub faces: Vec<LineFace>,
}

impl Line {
    /// The heap and inline bytes the line holds, for the text cache's byte bound.
    pub fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.clusters.capacity() * std::mem::size_of::<LineCluster>()
            + self
                .clusters
                .iter()
                .map(|c| c.glyphs.capacity() * std::mem::size_of::<LineGlyph>())
                .sum::<usize>()
            + self.faces.capacity() * std::mem::size_of::<LineFace>()
            + self
                .faces
                .iter()
                .map(|f| {
                    f.coords.capacity() * std::mem::size_of::<([u8; 4], f32)>()
                        + f.path.as_os_str().len()
                })
                .sum::<usize>()
    }
}

/// A font's ascent and descent in px at its size (both ≥ 0 for usual faces: above and below the
/// baseline), of its first face: the values its baselines are resolved with.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Metrics {
    pub ascent: f64,
    pub descent: f64,
}

fn font_of(css_font: &str, variations: &[([u8; 4], f32)]) -> CssFont {
    let mut font = parse_font(css_font)
        .or_else(|| parse_font(DEFAULT_FONT))
        .expect("the default font parses");
    font.variations = variations.to_vec();
    font
}

/// The `font-*` attributes of a run's `<tspan>`, with the drawn axes as the rasterizer's pre-pass
/// writes them.
fn font_attrs(lib: &FontLibrary, font: &CssFont) -> String {
    let style = match font.style {
        Style::Normal => "normal",
        Style::Italic => "italic",
        Style::Oblique => "oblique",
    };
    format!(
        r#" font-family="{}" font-size="{}" font-style="{style}" font-weight="{}" font-variation-settings="{}""#,
        xml(&family_list(&font.families)),
        font.size_px,
        font.weight.round(),
        axes_value(lib, font),
    )
}

/// The characters of `text` as the `<text>` carries them (XML 1.0 drops some), with the UTF-16
/// offset in `text` of each kept character, by its byte offset in the kept text.
pub(crate) fn kept(text: &str) -> impl Iterator<Item = (char, u32)> + '_ {
    let mut utf16 = 0u32;
    text.chars().filter_map(move |c| {
        let at = utf16;
        utf16 += u32::try_from(c.len_utf16()).unwrap_or(2);
        let dropped = ((c as u32) < 0x20 && !matches!(c, '\t' | '\n' | '\r'))
            || c == '\u{FFFE}'
            || c == '\u{FFFF}';
        (!dropped).then_some((c, at))
    })
}

/// One `<text>` at the origin with each non-empty run a `<tspan>` in its font; `underline` keeps a
/// line of only spaces (as in `measure_text`). Returns the document, the kept text (the chunk's
/// text) and, by byte of the kept text, the UTF-16 offset in the joined runs.
fn line_svg(lib: &FontLibrary, runs: &[Run<'_>]) -> (String, String, Vec<u32>) {
    let mut svg = String::from(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text x="0" y="0" xml:space="preserve" text-decoration="underline">"#,
    );
    let mut chunk = String::new();
    let mut offsets = Vec::new();
    let mut base = 0u32;
    for run in runs {
        let units = u32::try_from(run.text.encode_utf16().count()).unwrap_or(u32::MAX);
        let mut text = String::new();
        for (c, at) in kept(run.text) {
            text.push(c);
            for _ in 0..c.len_utf8() {
                offsets.push(base + at);
            }
        }
        base += units;
        if text.is_empty() {
            continue;
        }
        chunk.push_str(&text);
        let font = font_of(run.css_font, run.variations);
        let _ = write!(
            svg,
            "<tspan{}{}>",
            font_attrs(lib, &font),
            spacing_attr(run.letter_spacing)
        );
        svg.push_str(&xml(&text));
        svg.push_str("</tspan>");
    }
    offsets.push(base);
    svg.push_str("</text></svg>");
    (svg, chunk, offsets)
}

pub(crate) fn parse(lib: &Arc<FontLibrary>, svg: &str) -> Option<Tree> {
    let resolver = LibraryResolver::new(lib.clone());
    let resolvers = Resolvers {
        font: &resolver,
        ..Resolvers::default()
    };
    let tree = Tree::from_str(svg, &Options::default(), &resolvers).ok()?;
    lib.mark_drawn(&tree); // `FinishReport.fonts`
    Some(tree)
}

pub(crate) fn first_text(group: &Group) -> Option<&usvg::Text> {
    group.children().iter().find_map(|node| match node {
        Node::Text(t) => Some(t.as_ref()),
        Node::Group(g) => first_text(g),
        _ => None,
    })
}

/// The advance width of one line of `runs`, each in its own font and with its letter spacing as
/// drawn (after each shaper cluster but the line's last): the extent of the line's underline, as in
/// [`super::measure::measure_text`]. An invalid font measures with `10px sans-serif`. The session
/// measures a line of runs by its layout ([`text_line`], the sum of its advances); this is that
/// width's independent check in the tests.
#[cfg(test)]
pub(crate) fn measure_runs(lib: &Arc<FontLibrary>, runs: &[Run<'_>]) -> f64 {
    let (svg, chunk, _) = line_svg(lib, runs);
    if chunk.is_empty() {
        return 0.0;
    }
    let Some(tree) = parse(lib, &svg) else {
        return 0.0;
    };
    first_text(tree.root()).map_or(0.0, |t| {
        let (mut left, mut right) = (f32::INFINITY, f32::NEG_INFINITY);
        for line in t.layouted().iter().filter_map(|s| s.underline.as_ref()) {
            let b = line.data().bounds();
            left = left.min(b.left());
            right = right.max(b.right());
        }
        if right > left {
            f64::from(right - left)
        } else {
            0.0
        }
    })
}

/// The ascent and descent of `css_font`'s first face at its size (the baseline of a line of runs),
/// as the patched `usvg` resolves baselines with them.
pub fn font_metrics(lib: &Arc<FontLibrary>, css_font: &str) -> Metrics {
    let font = font_of(css_font, &[]);
    let Some(tree) = parse(
        lib,
        &text_svg(lib, " ", &font, &super::text::TextState::default()),
    ) else {
        return Metrics::default();
    };
    first_text(tree.root())
        .and_then(|t| t.layouted().first())
        .map_or(Metrics::default(), |span| Metrics {
            ascent: f64::from(span.ascent),
            descent: f64::from(-span.descent),
        })
}

/// One line of `runs` laid out as drawn (the glyph and cluster query): its clusters with their
/// glyphs, letter spacing as `usvg` applies it, positions from the line's visual start on the
/// baseline. Right-to-left clusters come from the bidi levels of the joined text with a
/// left-to-right paragraph, the level the patched `usvg` shapes with.
pub fn text_line(lib: &Arc<FontLibrary>, runs: &[Run<'_>]) -> Line {
    let (svg, chunk, offsets) = line_svg(lib, runs);
    if chunk.is_empty() {
        return Line::default();
    }
    laid_out(lib, &svg, &chunk, &offsets, false)
}

/// The line of the first `<text>` of `svg` (one text chunk whose text is `chunk`, `offsets` the
/// UTF-16 offset of each of its bytes and its end, as [`line_svg`] gives them), with a
/// right-to-left paragraph level when `rtl` (the `<text>`'s `direction`, as the patched `usvg`
/// shapes it, `usvg` item 14).
pub(crate) fn laid_out(
    lib: &Arc<FontLibrary>,
    svg: &str,
    chunk: &str,
    offsets: &[u32],
    rtl: bool,
) -> Line {
    let Some(tree) = parse(lib, svg) else {
        return Line::default();
    };
    let Some(text) = first_text(tree.root()) else {
        return Line::default();
    };
    let mut faces: Vec<LineFace> = Vec::new();
    let paragraph = if rtl {
        unicode_bidi::Level::rtl()
    } else {
        unicode_bidi::Level::ltr()
    };
    let bidi = unicode_bidi::BidiInfo::new(chunk, Some(paragraph));
    let levels = &bidi.levels;
    // Clusters by their first byte, glyphs in drawing order.
    let mut clusters: Vec<(usize, LineCluster)> = Vec::new();
    for span in text.layouted() {
        // The span's faces with their coordinates, found once per face key.
        let mut span_faces: Vec<(u64, u32)> = Vec::new();
        for g in &span.positioned_glyphs {
            let byte = g.cluster_byte();
            let ts = g.cluster_transform();
            let gt = g.transform();
            let face = match span_faces.iter().find(|(k, _)| *k == g.font.0) {
                Some((_, i)) => *i,
                None => {
                    let face = line_face(lib, span, g.font.0);
                    let i = faces.iter().position(|f| *f == face).unwrap_or_else(|| {
                        faces.push(face);
                        faces.len() - 1
                    });
                    let i = u32::try_from(i).unwrap_or(u32::MAX);
                    span_faces.push((g.font.0, i));
                    i
                }
            };
            let glyph = LineGlyph {
                face,
                id: g.id.0,
                x: f64::from(gt.tx),
                y: f64::from(gt.ty),
            };
            // A cluster's glyphs are contiguous, so only the last cluster can take this glyph.
            if let Some((_, c)) = clusters.last_mut().filter(|(b, _)| *b == byte) {
                c.glyphs.push(glyph);
                continue;
            }
            clusters.push((
                byte,
                LineCluster {
                    start: 0,
                    end: 0,
                    x: f64::from(ts.tx),
                    advance: f64::from(g.cluster_advance()),
                    rtl: levels.get(byte).is_some_and(|l| l.is_rtl()),
                    glyphs: vec![glyph],
                },
            ));
        }
    }
    clusters.sort_by_key(|(b, _)| *b);
    let starts: Vec<usize> = clusters.iter().map(|(b, _)| *b).collect();
    // Positions from the line's visual start, the pen position of its first cluster in visual
    // order: `usvg` anchors a chunk by the extent of its advances (SVG 2 text anchoring), which
    // lies left of the pen's start where spacing makes an advance negative.
    let pen = visual_first(&bidi, &starts).map_or(0.0, |i| clusters[i].1.x);
    if pen != 0.0 {
        for (_, c) in &mut clusters {
            c.x -= pen;
            for g in &mut c.glyphs {
                g.x -= pen;
            }
        }
    }
    let at = |byte: usize| offsets.get(byte).copied().unwrap_or(0);
    let mut out = Vec::with_capacity(clusters.len());
    for (i, (byte, mut c)) in clusters.into_iter().enumerate() {
        c.start = at(byte);
        c.end = starts
            .get(i + 1)
            .map_or_else(|| offsets.last().copied().unwrap_or(0), |b| at(*b));
        out.push(c);
    }
    // Oxtrope's rule: the width is the sum of the clusters' advances, the line's inline advance
    // (WHATWG `TextMetrics.width`), also where spacing makes one negative.
    Line {
        width: out.iter().map(|c| c.advance).sum(),
        clusters: out,
        faces,
    }
}

/// The index in `starts` (the clusters' first bytes, ascending) of the first cluster in visual
/// order: the first in byte order of the first left-to-right bidi run (in visual order) that holds
/// a cluster start, the last of a right-to-left one, as the patched `usvg` orders a chunk's runs.
fn visual_first(bidi: &unicode_bidi::BidiInfo<'_>, starts: &[usize]) -> Option<usize> {
    for para in &bidi.paragraphs {
        let (levels, runs) = bidi.visual_runs(para, para.range.clone());
        for run in runs {
            let lo = starts.partition_point(|b| *b < run.start);
            let hi = starts.partition_point(|b| *b < run.end);
            if lo < hi {
                return Some(if levels[run.start].is_rtl() {
                    hi - 1
                } else {
                    lo
                });
            }
        }
    }
    None
}

/// The face of font key `key` as `span` draws it: its coordinates as the patched `usvg` instances it
/// (`opsz` at the span's size for `font-optical-sizing: auto`, first, then the span's settings; kept
/// to the face's axes, clamped, in axis order) and its scale (the span's size over the units per em,
/// in `f32` as `usvg` scales a glyph).
pub(crate) fn line_face(lib: &FontLibrary, span: &usvg::layout::Span, key: u64) -> LineFace {
    use skrifa::MetadataProvider as _;
    use skrifa::raw::TableProvider as _;
    let size = span.font_size.get();
    let auto = (span.font_optical_sizing == usvg::FontOpticalSizing::Auto)
        .then(|| skrifa::setting::VariationSetting::new(skrifa::Tag::new(b"opsz"), size));
    let settings = auto.into_iter().chain(span.variations.iter().map(|v| {
        skrifa::setting::VariationSetting::new(skrifa::Tag::from_be_bytes(v.tag), v.value)
    }));
    let (coords, upem) = lib
        .id(key)
        .and_then(|id| {
            lib.with_font(id, |font| {
                let coords = font
                    .axes()
                    .filter(settings)
                    .map(|v| (v.selector.to_be_bytes(), v.value))
                    .collect();
                Some((coords, font.head().ok()?.units_per_em()))
            })
        })
        .unwrap_or((Vec::new(), 1000));
    let (path, index) = lib
        .id(key)
        .and_then(|id| lib.face_file(id))
        .unwrap_or_default();
    LineFace {
        key,
        coords,
        scale: f64::from(size / f32::from(upem.max(1))),
        path,
        index,
    }
}

#[cfg(test)]
mod tests {
    //! The layout of styled runs against Oxtrope's own test fonts (`testdata/make-runs.py`), with
    //! the expected values read from the font tables (`hmtx`, `cmap`, `hhea`) through `read-fonts`,
    //! not from the layout.
    use std::path::{Path, PathBuf};
    use std::sync::Arc;

    use skrifa::MetadataProvider;
    use skrifa::raw::TableProvider;

    use super::super::library::{FontLibrary, FontRegistry};
    use super::super::measure::measure_text;
    use super::{Run, font_metrics, measure_runs, text_line};

    fn testdata(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("src/fonts/testdata")
            .join(name)
    }

    fn library() -> Arc<FontLibrary> {
        let mut reg = FontRegistry::new(Vec::new());
        reg.register("BF Runs", &testdata("runs.ttf"), "400")
            .unwrap();
        reg.register("BF Runs Tall", &testdata("runs-tall.ttf"), "400")
            .unwrap();
        reg.register("BF Marks", &testdata("marks.ttf"), "400")
            .unwrap();
        reg.library()
    }

    /// A face's tables, read apart from the layout.
    struct Tables(Vec<u8>);

    impl Tables {
        fn of(name: &str) -> Self {
            Self(std::fs::read(testdata(name)).unwrap())
        }
        fn font(&self) -> skrifa::FontRef<'_> {
            skrifa::FontRef::new(&self.0).unwrap()
        }
        fn gid(&self, c: char) -> u32 {
            self.font().charmap().map(c).unwrap().to_u32()
        }
        /// The `hmtx` advance of glyph `gid` in px at `size`.
        fn advance_of(&self, gid: u32, size: f64) -> f64 {
            let font = self.font();
            let upem = f64::from(font.head().unwrap().units_per_em());
            let adv = font
                .hmtx()
                .unwrap()
                .advance(skrifa::GlyphId::new(gid))
                .unwrap();
            f64::from(adv) * size / upem
        }
        fn advance(&self, c: char, size: f64) -> f64 {
            self.advance_of(self.gid(c), size)
        }
        /// `hhea` ascender and descender in px at `size`.
        fn line(&self, size: f64) -> (f64, f64) {
            let font = self.font();
            let upem = f64::from(font.head().unwrap().units_per_em());
            let hhea = font.hhea().unwrap();
            (
                f64::from(hhea.ascender().to_i16()) * size / upem,
                f64::from(hhea.descender().to_i16()) * size / upem,
            )
        }
    }

    /// The ligature `f_i`: glyph 6 in `make-runs.py`'s glyph order.
    const F_I: u32 = 6;

    fn run<'a>(text: &'a str, css_font: &'a str) -> Run<'a> {
        Run {
            text,
            css_font,
            letter_spacing: 0.0,
            variations: &[],
        }
    }

    fn near(a: f64, b: f64, what: &str) {
        assert!((a - b).abs() < 1e-3, "{what}: {a} vs {b}");
    }

    #[test]
    fn a_line_of_one_run_has_the_hmtx_advances_and_a_ligature_is_one_cluster() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let font = "20px 'BF Runs'";
        let line = text_line(&lib, &[run("ab fi", font)]);
        let ranges: Vec<(u32, u32)> = line.clusters.iter().map(|c| (c.start, c.end)).collect();
        assert_eq!(ranges, [(0, 1), (1, 2), (2, 3), (3, 5)]);
        let mut x = 0.0;
        for (c, ch) in line.clusters[..3].iter().zip(['a', 'b', ' ']) {
            near(c.x, x, "x");
            near(c.advance, t.advance(ch, 20.0), "advance");
            assert_eq!(c.glyphs.len(), 1);
            assert_eq!(c.glyphs[0].id, t.gid(ch));
            near(c.glyphs[0].x, x, "glyph x");
            near(c.glyphs[0].y, 0.0, "glyph y");
            assert!(!c.rtl);
            x += c.advance;
        }
        // "fi" is one cluster of the ligature glyph, with the ligature's advance.
        let fi = &line.clusters[3];
        assert_eq!(fi.glyphs.iter().map(|g| g.id).collect::<Vec<_>>(), [F_I]);
        near(fi.x, x, "fi x");
        near(fi.advance, t.advance_of(F_I, 20.0), "fi advance");
        near(line.width, x + fi.advance, "width");
        // The width is `measure_text`'s and `measure_runs`'s.
        near(
            measure_text(&lib, "ab fi", font),
            line.width,
            "measure_text",
        );
        near(
            measure_runs(&lib, &[run("ab fi", font)]),
            line.width,
            "measure_runs",
        );
    }

    #[test]
    fn a_base_and_its_combining_mark_are_one_cluster_of_two_glyphs() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let line = text_line(&lib, &[run("a\u{301}b", "20px 'BF Runs'")]);
        assert_eq!(line.clusters.len(), 2);
        let (mark, b) = (&line.clusters[0], &line.clusters[1]);
        assert_eq!((mark.start, mark.end, b.start, b.end), (0, 2, 2, 3));
        assert_eq!(
            mark.glyphs.iter().map(|g| g.id).collect::<Vec<_>>(),
            [t.gid('a'), t.gid('\u{301}')]
        );
        // The mark has no advance of its own (`hmtx` 0, a GDEF mark).
        near(t.advance('\u{301}', 20.0), 0.0, "mark hmtx");
        near(mark.advance, t.advance('a', 20.0), "cluster advance");
        near(b.x, t.advance('a', 20.0), "b x");
    }

    #[test]
    fn right_to_left_clusters_are_in_logical_order_at_their_visual_place() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let s = 20.0;
        let line = text_line(&lib, &[run("a \u{5D0}\u{5D1} b", "20px 'BF Runs'")]);
        let got: Vec<(u32, bool)> = line.clusters.iter().map(|c| (c.start, c.rtl)).collect();
        assert_eq!(
            got,
            [
                (0, false),
                (1, false),
                (2, true),
                (3, true),
                (4, false),
                (5, false)
            ]
        );
        // Visual order: a, space, bet, alef, space, b.
        let (a, sp) = (t.advance('a', s), t.advance(' ', s));
        let (alef, bet) = (t.advance('\u{5D0}', s), t.advance('\u{5D1}', s));
        let x: Vec<f64> = line.clusters.iter().map(|c| c.x).collect();
        for (got, want) in x.iter().zip([
            0.0,
            a,
            a + sp + bet,
            a + sp,
            a + sp + bet + alef,
            a + sp + bet + alef + sp,
        ]) {
            near(*got, want, "x");
        }
    }

    #[test]
    fn runs_in_two_fonts_are_one_line_measured_as_drawn() {
        let lib = library();
        let (r, tall) = (Tables::of("runs.ttf"), Tables::of("runs-tall.ttf"));
        let runs = [
            run("ab", "20px 'BF Runs'"),
            run("ab", "10px 'BF Runs Tall'"),
        ];
        let line = text_line(&lib, &runs);
        let first = r.advance('a', 20.0) + r.advance('b', 20.0);
        let second = tall.advance('a', 10.0) + tall.advance('b', 10.0);
        near(line.width, first + second, "width");
        near(measure_runs(&lib, &runs), first + second, "measure_runs");
        assert_eq!(
            line.clusters.iter().map(|c| c.start).collect::<Vec<_>>(),
            [0, 1, 2, 3]
        );
        near(line.clusters[2].x, first, "second run x");
        near(
            line.clusters[3].advance,
            tall.advance('b', 10.0),
            "second run advance",
        );
        // An empty run takes no place but keeps the UTF-16 offsets.
        let line = text_line(
            &lib,
            &[
                run("a", "20px 'BF Runs'"),
                run("", "20px 'BF Runs'"),
                run("b", "20px 'BF Runs'"),
            ],
        );
        assert_eq!(
            line.clusters
                .iter()
                .map(|c| (c.start, c.end))
                .collect::<Vec<_>>(),
            [(0, 1), (1, 2)]
        );
    }

    #[test]
    fn letter_spacing_follows_each_cluster_but_the_last_as_drawn() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let line = text_line(
            &lib,
            &[Run {
                text: "ab",
                css_font: "20px 'BF Runs'",
                letter_spacing: 3.0,
                variations: &[],
            }],
        );
        near(line.clusters[0].advance, t.advance('a', 20.0) + 3.0, "a");
        near(line.clusters[1].x, t.advance('a', 20.0) + 3.0, "b x");
        near(line.clusters[1].advance, t.advance('b', 20.0), "b");
    }

    /// A width with letter spacing is the drawn one, from `measure_text` (one font) and
    /// `measure_runs` (runs) alike: the spacing after each cluster but the line's last ("a a" in
    /// "BF Runs" 20 px with 5 px spacing is 12 + 5 + 12 + 2 × 5 = 39 px).
    #[test]
    fn letter_spacing_is_measured_as_drawn() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let font = "20px 'BF Runs'";
        let drawn = 2.0 * t.advance('a', 20.0) + t.advance(' ', 20.0) + 2.0 * 5.0;
        near(drawn, 39.0, "the repro's drawn width");
        near(
            super::super::measure::measure_spaced(&lib, "a a", font, 5.0),
            drawn,
            "measure_text",
        );
        let spaced = |text, css_font| Run {
            text,
            css_font,
            letter_spacing: 5.0,
            variations: &[],
        };
        let runs = [spaced("a ", font), spaced("a", font)];
        near(text_line(&lib, &runs).width, drawn, "text_line");
        near(measure_runs(&lib, &runs), drawn, "measure_runs, one font");
        // Two fonts: the line's last cluster is the tall run's, with no spacing after it.
        let tall = Tables::of("runs-tall.ttf");
        let runs = [spaced("a ", font), spaced("a", "10px 'BF Runs Tall'")];
        let drawn = t.advance('a', 20.0) + t.advance(' ', 20.0) + tall.advance('a', 10.0) + 10.0;
        near(text_line(&lib, &runs).width, drawn, "text_line, two fonts");
        near(measure_runs(&lib, &runs), drawn, "measure_runs, two fonts");
    }

    /// Shaping breaks at a font change: no kerning pair (`A V`, `make-runs.py`) or contextual
    /// substitution (the ligature `f_i`) across two fonts or sizes; across runs in one font (a
    /// color change) both stay.
    #[test]
    fn no_kerning_or_ligature_across_a_font_change() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let font = "20px 'BF Runs'";
        let kerned = t.advance('A', 20.0) - 100.0 * 20.0 / 1000.0;
        let a_advance = |runs: &[Run<'_>]| text_line(&lib, runs).clusters[0].advance;
        near(a_advance(&[run("AV", font)]), kerned, "one run");
        near(
            a_advance(&[run("A", font), run("V", font)]),
            kerned,
            "one font",
        );
        let unkerned = t.advance('A', 20.0);
        for other in ["20px 'BF Runs Tall'", "10px 'BF Runs'"] {
            near(
                a_advance(&[run("A", font), run("V", other)]),
                unkerned,
                other,
            );
            let line = text_line(&lib, &[run("f", font), run("i", other)]);
            let ids: Vec<Vec<u32>> = line
                .clusters
                .iter()
                .map(|c| c.glyphs.iter().map(|g| g.id).collect())
                .collect();
            assert_eq!(ids, [vec![t.gid('f')], vec![t.gid('i')]], "{other}");
        }
        let line = text_line(&lib, &[run("f", font), run("i", font)]);
        assert_eq!(line.clusters.len(), 1);
        assert_eq!(line.clusters[0].glyphs[0].id, F_I);
    }

    /// The measured spacing is written as the drawn `Text` writes it (`fmt` of `@oxtrope/2d`: 6
    /// decimals, a tie away from zero; the expected strings are `fmt`'s), so a spacing with more
    /// decimals measures as the value the drawn SVG carries.
    #[test]
    fn letter_spacing_is_written_as_the_drawn_text_writes_it() {
        use super::super::measure::{measure_spaced, svg_number};
        for (v, fmt) in [
            (1.234_567_8, "1.234568"),
            (0.007_812_5, "0.007813"),
            (-0.007_812_5, "-0.007813"),
            (2.5, "2.5"),
            (5.0, "5"),
            (0.000_000_4, "0"),
            (-0.000_000_4, "0"),
            (0.000_001, "0.000001"),
            (123_456.123_456_5, "123456.123457"),
            (0.1 + 0.2, "0.3"),
            (-3.999_999_99, "-4"),
            (1.0 / 3.0, "0.333333"),
            (7.000_000_5, "7"),
        ] {
            assert_eq!(svg_number(v), fmt, "{v}");
        }
        let lib = library();
        let font = "20px 'BF Runs'";
        let measured = measure_spaced(&lib, "a a", font, 1.234_567_8);
        let drawn = measure_spaced(&lib, "a a", font, 1.234_568);
        assert_eq!(measured.to_bits(), drawn.to_bits());
        let line = |ls| {
            text_line(
                &lib,
                &[Run {
                    text: "a a",
                    css_font: font,
                    letter_spacing: ls,
                    variations: &[],
                }],
            )
            .width
        };
        assert_eq!(line(1.234_567_8).to_bits(), line(1.234_568).to_bits());
        // Rounded to nothing: no spacing.
        assert_eq!(
            measure_spaced(&lib, "a a", font, 0.000_000_4).to_bits(),
            measure_spaced(&lib, "a a", font, 0.0).to_bits()
        );
    }

    /// A fallback run is shaped apart from its neighbours: "BF Runs Tall" maps no `A`, so `A` of
    /// "AV" comes from "BF Runs", without the pair's kerning against a `V` that "BF Runs Tall"
    /// draws. And a fallback run across a font change breaks there: `A` and `V` both fall back from
    /// "BF Marks" to "BF Runs", in two sizes, unkerned.
    #[test]
    fn no_kerning_into_or_out_of_a_fallback_face() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let first = |runs: &[Run<'_>]| text_line(&lib, runs).clusters[0].advance;
        near(
            first(&[run("AV", "20px 'BF Runs'")]),
            t.advance('A', 20.0) - 2.0,
            "kerned in one face",
        );
        near(
            first(&[run("AV", "20px 'BF Runs Tall', 'BF Runs'")]),
            t.advance('A', 20.0),
            "A from the fallback face, V from the first",
        );
        let chain = |size| format!("{size}px 'BF Marks', 'BF Runs'");
        let (big, small) = (chain(20), chain(10));
        near(
            first(&[run("AV", &big)]),
            t.advance('A', 20.0) - 2.0,
            "one fallback run in one size: kerned",
        );
        near(
            first(&[run("A", &big), run("V", &small)]),
            t.advance('A', 20.0),
            "a fallback run across a size change: not kerned",
        );
    }

    /// Spans in one font (a color change) are shaped once per text.
    #[test]
    fn spans_in_one_font_are_shaped_once() {
        let lib = library();
        let font = "20px 'BF Runs'";
        let calls = |runs: &[Run<'_>]| {
            let before = usvg::layout::shape_text_calls();
            let line = text_line(&lib, runs);
            (usvg::layout::shape_text_calls() - before, line)
        };
        let (one, whole) = calls(&[run("abfab", font)]);
        let (three, split) = calls(&[run("ab", font), run("fa", font), run("b", font)]);
        assert_eq!(three, one);
        assert_eq!(split.width, whole.width);
        let (two_fonts, _) = calls(&[run("ab", font), run("ab", "10px 'BF Runs'")]);
        assert!(two_fonts > one, "{two_fonts} vs {one}");
    }

    /// A ligature across a span boundary splits its advance equally among its graphemes for
    /// decorations, so the span of `i` in `f_i` underlines its own half.
    #[test]
    fn a_ligature_across_spans_splits_its_decoration_by_grapheme() {
        let lib = library();
        let t = Tables::of("runs.ttf");
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text x="0" y="0" font-family="'BF Runs'" font-size="20">f<tspan text-decoration="underline">i</tspan></text></svg>"#;
        let tree = super::parse(&lib, svg).unwrap();
        let text = super::first_text(tree.root()).unwrap();
        let spans = text.layouted();
        // One glyph, the ligature, in the first span.
        let glyphs: Vec<u32> = spans
            .iter()
            .flat_map(|s| s.positioned_glyphs.iter().map(|g| g.id.0))
            .collect();
        assert_eq!(glyphs, [F_I]);
        let lines: Vec<_> = spans.iter().filter_map(|s| s.underline.as_ref()).collect();
        assert_eq!(lines.len(), 1);
        let b = lines[0].data().bounds();
        let fi = t.advance_of(F_I, 20.0);
        near(f64::from(b.left()), fi / 2.0, "underline from the middle");
        near(f64::from(b.right()), fi, "to the ligature's end");
    }

    #[test]
    fn font_metrics_are_the_first_faces_ascent_and_descent() {
        let lib = library();
        let (a, d) = Tables::of("runs.ttf").line(20.0);
        let m = font_metrics(&lib, "20px 'BF Runs'");
        near(m.ascent, a, "ascent");
        near(m.descent, -d, "descent");
        let (a, d) = Tables::of("runs-tall.ttf").line(40.0);
        let m = font_metrics(&lib, "40px 'BF Runs Tall', 'BF Runs'");
        near(m.ascent, a, "tall ascent");
        near(m.descent, -d, "tall descent");
    }

    /// `FontRegistry::text_line` caches a line per runs and letter spacing, and a registration
    /// drops it (the library changes).
    #[test]
    fn text_line_cache_is_per_spacing_and_dropped_on_register() {
        let mut reg = FontRegistry::new(Vec::new());
        reg.register("BF Runs", &testdata("runs.ttf"), "400")
            .unwrap();
        let run = |ls| Run {
            text: "ab",
            css_font: "16px 'BF Runs'",
            letter_spacing: ls,
            variations: &[],
        };
        let a = reg.text_line(&[run(0.0)]);
        assert!(Arc::ptr_eq(&a, &reg.text_line(&[run(0.0)])));
        let spaced = reg.text_line(&[run(2.0)]);
        assert!(!Arc::ptr_eq(&a, &spaced));
        assert!(spaced.width > a.width);
        reg.register("BF Runs Tall", &testdata("runs-tall.ttf"), "400")
            .unwrap();
        let b = reg.text_line(&[run(0.0)]);
        assert!(!Arc::ptr_eq(&a, &b));
        assert_eq!(*a, *b);
    }
}
