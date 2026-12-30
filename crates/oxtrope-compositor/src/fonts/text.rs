//! Canvas text over the native text layout (`canvas_text`): a text in one CSS font and a canvas text
//! state laid out by the patched `usvg`, as SVG and `Text` lay it out, into a run of glyph ids,
//! positions, faces and outlines, with the WHATWG `TextMetrics` values. The layout, the outlines (per
//! face, glyph and variation coordinates) and each font's box and baselines are cached in the
//! registry's text cache (`cache`); this module computes them.
//!
//! The values are Oxtrope's where WHATWG leaves them open: the font box is the first available
//! font's ascent and descent as the rasterizer resolves baselines (`font_metrics`); the hanging,
//! alphabetic and ideographic baselines and the em box come from that face's `BASE` table where it
//! has them, otherwise from Oxtrope's rules below; the ink box is the union of the glyphs' tight
//! outline boxes.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use skrifa::DrawMemory;
use skrifa::font::glyph::outline::{DrawOptions, PathSink};
use skrifa::raw::TableProvider as _;
use usvg::tiny_skia_path;

use super::css::CssFont;
use super::library::FontLibrary;
use super::measure::text_svg;
use super::runs::{Line, LineFace, first_text, kept, laid_out, line_face, parse};

/// The canvas text state members the layout takes: `letterSpacing` and `wordSpacing` in px,
/// `fontKerning` (`none`: no kerning; `auto` and `normal` kern, Oxtrope's choice for `auto`),
/// `fontVariantCaps: small-caps` (the font's own `small-caps` counts too) and `direction` as the
/// bidi paragraph level (`rtl`; the SVG `direction`). `textAlign`, `textBaseline` and `maxWidth`
/// are the binding's.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TextState {
    pub letter_spacing: f64,
    pub word_spacing: f64,
    pub kerning: bool,
    pub small_caps: bool,
    pub rtl: bool,
}

impl Default for TextState {
    fn default() -> Self {
        Self {
            letter_spacing: 0.0,
            word_spacing: 0.0,
            kerning: true,
            small_caps: false,
            rtl: false,
        }
    }
}

impl TextState {
    /// The state's part of a cache key, 17 fixed bytes: the two spacings' bits and the flags.
    pub fn write_key(&self, key: &mut Vec<u8>) {
        key.extend_from_slice(&self.letter_spacing.to_bits().to_le_bytes());
        key.extend_from_slice(&self.word_spacing.to_bits().to_le_bytes());
        key.push(u8::from(self.kerning) | u8::from(self.small_caps) << 1 | u8::from(self.rtl) << 2);
    }
}

/// A text laid out in one font, as cached: its line and, once canvas asks for them, its outline
/// plan, its metrics and its glyphs' outline ids.
#[derive(Debug, Default)]
pub struct TextLayout {
    pub line: Line,
    pub(crate) plan: OnceLock<OutlinePlan>,
    pub(crate) metrics: OnceLock<TextMetrics>,
    /// The outline id of each of the plan's distinct glyphs (`u32::MAX`: none), valid in the
    /// outline table's generation it carries.
    pub(crate) ids: std::sync::Mutex<(u64, Vec<u32>)>,
}

impl TextLayout {
    pub fn new(line: Line) -> Self {
        Self {
            line,
            ..Self::default()
        }
    }

    pub fn bytes(&self) -> usize {
        std::mem::size_of::<Self>() + self.line.bytes()
    }
}

/// The outlines a layout draws: each distinct (face, glyph) of the line in order of first use, and
/// for each glyph of the line in order its index among them.
#[derive(Debug, Default)]
pub(crate) struct OutlinePlan {
    pub distinct: Vec<PlanGlyph>,
    pub slots: Vec<u32>,
}

/// A distinct glyph of a layout: its face (an index into the line's faces), its id, its outline's
/// tight box in font units, whether it has an outline to draw and whether it is a colour glyph
/// (COLR, an `SVG ` document or a PNG bitmap: never drawn as its outline, but by its picture).
#[derive(Clone, Copy, Debug)]
pub(crate) struct PlanGlyph {
    pub face: u32,
    pub id: u32,
    pub bounds: Option<[f32; 4]>,
    pub drawn: bool,
    pub color: bool,
}

impl OutlinePlan {
    /// The bytes the plan adds to its layout's entry.
    pub fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.distinct.capacity() * (std::mem::size_of::<PlanGlyph>() + 4)
            + self.slots.capacity() * 4
    }
}

/// A glyph outline at one instance of its face: SVG path data in font units, y up (as the font
/// draws it; a glyph is placed by `translate(x, y) scale(s, -s)`, `s` its face's scale), its
/// tight box `[x0, y0, x1, y1]` in the same units (`None` for a path without area) and whether the
/// glyph is a colour glyph (a COLR glyph or a bitmap glyph, outline points or not), which SVG and
/// `Text` draw by its colours or image, not by this outline.
///
/// A colour glyph carries its [`Source`](super::color::Source), from which its picture (the canvas
/// calls that draw it as SVG and `Text` do) is built at its first draw; its outline's data is empty
/// then (`Text` never draws it).
#[derive(Debug, Clone)]
pub struct Outline {
    pub d: String,
    pub bounds: Option<[f32; 4]>,
    pub color: bool,
    pub source: Option<Arc<super::color::Source>>,
}

impl PartialEq for Outline {
    fn eq(&self, other: &Self) -> bool {
        self.d == other.d && self.bounds == other.bounds && self.color == other.color
    }
}

impl Outline {
    /// Its bytes without its picture (the cache grows by the picture's when it is built).
    pub fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.d.capacity()
            + self.source.as_ref().map_or(0, |s| s.bytes())
    }
}

/// A font's box and baselines in px at its size, from the glyph origin (the baseline `Text` and SVG
/// draw on): `ascent`, the em box's top and each baseline are heights above the origin, `descent`
/// and the em box's bottom (`em_descent`) depths below it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct FontBox {
    pub ascent: f64,
    pub descent: f64,
    pub em_ascent: f64,
    pub em_descent: f64,
    pub hanging: f64,
    pub alphabetic: f64,
    pub ideographic: f64,
}

/// The WHATWG `TextMetrics` values of a text with `textBaseline = "alphabetic"` and the alignment
/// point at the text's left edge (`textAlign` `left`, or `start` in a left-to-right direction), in
/// CSS px with the spec's signs: ascents and baselines positive above the alphabetic baseline,
/// descents positive below it, `actual_left` positive to the left of the alignment point. Another
/// `textBaseline` moves every vertical value by that baseline's height; another alignment, both
/// horizontal ones.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct TextMetrics {
    pub width: f64,
    pub actual_left: f64,
    pub actual_right: f64,
    pub actual_ascent: f64,
    pub actual_descent: f64,
    pub font_ascent: f64,
    pub font_descent: f64,
    pub em_ascent: f64,
    pub em_descent: f64,
    pub hanging: f64,
    pub alphabetic: f64,
    pub ideographic: f64,
}

/// A glyph of canvas text: its face (an index into [`CanvasText::faces`]), its id, its origin in px
/// from the text's left edge on the alphabetic baseline (y down), its outline's id in the
/// registry's outline table (`None` for a glyph with nothing to draw; a colour glyph's entry
/// carries its picture and no path) and whether it is a colour glyph (COLR, an `SVG ` document or a
/// PNG bitmap, drawn by its picture).
#[derive(Clone, Debug, PartialEq)]
pub struct CanvasGlyph {
    pub face: u32,
    pub id: u32,
    pub x: f64,
    pub y: f64,
    pub outline: Option<u32>,
    pub color: bool,
}

/// A cluster of canvas text, as `text_line` gives it (UTF-16 range, left edge, advance, direction).
#[derive(Clone, Debug, PartialEq)]
pub struct CanvasCluster {
    pub start: u32,
    pub end: u32,
    pub x: f64,
    pub advance: f64,
    pub rtl: bool,
    pub glyphs: Vec<CanvasGlyph>,
}

/// A face of canvas text: its file and index (the one `resolve_font` names) and its scale, px per
/// font unit.
#[derive(Clone, Debug, PartialEq)]
pub struct CanvasFace {
    pub path: PathBuf,
    pub index: u32,
    pub scale: f64,
}

/// A text in one font laid out for canvas (`canvas_text`). `outlines` holds only the outlines whose
/// ids are new in `generation` (each id's outline is sent once per generation); a caller keeps them
/// by id and drops what it kept when the generation changes.
#[derive(Clone, Debug, PartialEq)]
pub struct CanvasText {
    pub width: f64,
    pub clusters: Vec<CanvasCluster>,
    pub faces: Vec<CanvasFace>,
    pub generation: u64,
    pub outlines: Vec<(u32, Arc<Outline>)>,
    pub metrics: TextMetrics,
}

/// `text` in `font` with `state`, laid out as SVG and `Text` lay it out (one `<text>`, the drawn
/// axes, the state as attributes).
pub fn layout(lib: &Arc<FontLibrary>, text: &str, font: &CssFont, state: &TextState) -> Line {
    let mut chunk = String::new();
    let mut offsets = Vec::new();
    for (c, at) in kept(text) {
        chunk.push(c);
        for _ in 0..c.len_utf8() {
            offsets.push(at);
        }
    }
    offsets.push(u32::try_from(text.encode_utf16().count()).unwrap_or(u32::MAX));
    if chunk.is_empty() {
        return Line::default();
    }
    laid_out(
        lib,
        &text_svg(lib, &chunk, font, state),
        &chunk,
        &offsets,
        state.rtl,
    )
}

/// The face and variation coordinates of the first available font of `font` (the face of its
/// space, CSS Fonts 4), with its ascent and descent at its size as the rasterizer resolves
/// baselines; `None` when nothing lays out.
pub fn first_face(lib: &Arc<FontLibrary>, font: &CssFont) -> Option<(LineFace, f64, f64)> {
    let tree = parse(lib, &text_svg(lib, " ", font, &TextState::default()))?;
    let span = first_text(tree.root())?.layouted().first()?;
    let key = span.positioned_glyphs.first()?.font.0;
    Some((
        line_face(lib, span, key),
        f64::from(span.ascent),
        f64::from(-span.descent),
    ))
}

/// Oxtrope's hanging baseline without a `BASE` value: 0.8 em above the alphabetic baseline.
pub const HANGING_EM: f64 = 0.8;

/// The box and baselines of `font`: the first available font's ascent and descent; the alphabetic
/// baseline at its `BASE` `romn` value, else the origin; the hanging and ideographic baselines at
/// `hang` and `ideo`, else 0.8 em above the alphabetic baseline and the em box's bottom; the em box
/// from `idtp` and `ideo` (one of them: the other one em away), else the ascent and descent scaled
/// to sum to one em. `BASE` values are read for the script `DFLT`, else the table's first script,
/// at the face's variation coordinates.
pub fn font_box(lib: &Arc<FontLibrary>, font: &CssFont) -> FontBox {
    let Some((face, ascent, descent)) = first_face(lib, font) else {
        return FontBox::default();
    };
    let size = f64::from(font.size_px);
    let base = lib
        .id(face.key)
        .and_then(|id| lib.with_font(id, |f| Some(base_values(f, &face.coords))))
        .unwrap_or_default();
    let px = |v: Option<f64>| v.map(|v| v * face.scale);
    let (romn, hang, ideo, idtp) = (px(base[0]), px(base[1]), px(base[2]), px(base[3]));
    let (em_ascent, em_descent) = match (idtp, ideo) {
        (Some(top), Some(bottom)) => (top, -bottom),
        (None, Some(bottom)) => (bottom + size, -bottom),
        (Some(top), None) => (top, size - top),
        (None, None) if ascent + descent > 0.0 => (
            size * ascent / (ascent + descent),
            size * descent / (ascent + descent),
        ),
        (None, None) => (size, 0.0),
    };
    let alphabetic = romn.unwrap_or(0.0);
    FontBox {
        ascent,
        descent,
        em_ascent,
        em_descent,
        hanging: hang.unwrap_or(alphabetic + HANGING_EM * size),
        alphabetic,
        ideographic: ideo.unwrap_or(-em_descent),
    }
}

/// The face's horizontal `BASE` values `romn`, `hang`, `ideo`, `idtp` in font units (y up), for the
/// script `DFLT`, else the first script of the table, with the variation deltas at `coords`.
fn base_values(font: &skrifa::FontRef<'_>, coords: &[([u8; 4], f32)]) -> [Option<f64>; 4] {
    use skrifa::MetadataProvider as _;
    use skrifa::raw::tables::base::{BaseAxis, BaseInstance, baseline_tags};
    let Ok(base) = font.base() else {
        return [None; 4];
    };
    let location = font
        .axes()
        .location(coords.iter().map(|(tag, v)| (skrifa::Tag::new(tag), *v)));
    let dflt = skrifa::Tag::new(b"DFLT");
    let script = base
        .horiz_axis()
        .and_then(Result::ok)
        .and_then(|axis| axis.base_script_list().ok())
        .and_then(|list| {
            let records = list.base_script_records();
            if records.iter().any(|r| r.base_script_tag() == dflt) {
                Some(dflt)
            } else {
                records.first().map(|r| r.base_script_tag())
            }
        });
    let Some(script) = script else {
        return [None; 4];
    };
    let instance = BaseInstance::with_coords(base, location.coords());
    [
        baseline_tags::ROMAN,
        baseline_tags::HANGING,
        baseline_tags::IDEO_EMBOX_BOTTOM_OR_LEFT,
        baseline_tags::IDEO_EMBOX_TOP_OR_RIGHT,
    ]
    .map(|tag| {
        instance
            .baseline(tag, BaseAxis::Horizontal, script)
            .map(|v| v.to_f64())
    })
}

/// A face at its variation coordinates, as the patched `usvg` instances it (`usvg` `cache.rs`), so
/// its outlines are the ones SVG and `Text` draw.
pub fn instance(base: &skrifa::Font, coords: &[([u8; 4], f32)]) -> skrifa::Font {
    if coords.is_empty() {
        return base.clone();
    }
    base.instance_builder()
        .variations(
            coords
                .iter()
                .map(|(tag, v)| skrifa::font::Variation::new(skrifa::Tag::new(tag), *v)),
        )
        .build()
}

#[derive(Default)]
struct Builder(tiny_skia_path::PathBuilder);

impl PathSink for Builder {
    fn move_to(&mut self, x: f32, y: f32) {
        self.0.move_to(x, y);
    }
    fn line_to(&mut self, x: f32, y: f32) {
        self.0.line_to(x, y);
    }
    fn quad_to(&mut self, cx0: f32, cy0: f32, x: f32, y: f32) {
        self.0.quad_to(cx0, cy0, x, y);
    }
    fn curve_to(&mut self, cx0: f32, cy0: f32, cx1: f32, cy1: f32, x: f32, y: f32) {
        self.0.cubic_to(cx0, cy0, cx1, cy1, x, y);
    }
    fn close(&mut self) {
        self.0.close();
    }
}

/// The outline of glyph `id` of `font`, drawn as the patched `usvg` draws it (default options, font
/// units), as SVG path data with its tight box; `None` for a glyph without an outline. A glyph
/// without outline points takes the font's own ink extents (a bitmap's or a colour glyph's) as its
/// box, with empty path data.
pub fn outline(font: &skrifa::Font, id: u32) -> Option<Outline> {
    let gid = skrifa::GlyphId::new(id);
    let path = font.outline_glyphs().get(gid).and_then(|glyph| {
        let mut b = Builder::default();
        glyph
            .draw(&DrawOptions::default(), DrawMemory::Scratch, &mut b)
            .ok()?;
        b.0.finish()
    });
    let source = super::color::Source::of(font, id).map(Arc::new);
    let color = source.is_some();
    let Some(path) = path else {
        // No outline points: a colour glyph's ink is the font's extents for it; any other glyph
        // has none (a space, also in a colour font).
        if !color {
            return None;
        }
        let e = font.glyph_metrics().extents(gid)?;
        return Some(Outline {
            d: String::new(),
            color: true,
            bounds: Some([
                e.x_bearing,
                e.y_bearing - e.height,
                e.x_bearing + e.width,
                e.y_bearing,
            ]),
            source,
        });
    };
    let bounds = path
        .compute_tight_bounds()
        .map(|r| [r.left(), r.top(), r.right(), r.bottom()]);
    Some(Outline {
        // A colour glyph is drawn by its picture, never by its outline.
        d: if color {
            String::new()
        } else {
            super::color::path_d(&path)
        },
        bounds,
        color,
        source,
    })
}

/// The `TextMetrics` of `line`: its width; the union of its glyphs' boxes (`bounds` of each glyph by
/// its order in the line, font units y up) as the ink box, all zero for a text without ink; the font
/// box, the em box and the baselines of `fb`; every vertical value from the alphabetic baseline.
pub fn metrics(
    line: &Line,
    fb: &FontBox,
    mut bounds: impl FnMut(usize) -> Option<[f32; 4]>,
) -> TextMetrics {
    let a = fb.alphabetic;
    let (mut left, mut right) = (f64::INFINITY, f64::NEG_INFINITY);
    let (mut top, mut bottom) = (f64::NEG_INFINITY, f64::INFINITY);
    for (i, g) in line.clusters.iter().flat_map(|c| &c.glyphs).enumerate() {
        let Some(b) = bounds(i) else {
            continue;
        };
        let s = line.faces.get(g.face as usize).map_or(0.0, |f| f.scale);
        left = left.min(g.x + f64::from(b[0]) * s);
        right = right.max(g.x + f64::from(b[2]) * s);
        // Heights above the origin: the glyph's origin is `g.y` below it.
        bottom = bottom.min(-g.y + f64::from(b[1]) * s);
        top = top.max(-g.y + f64::from(b[3]) * s);
    }
    let inked = left <= right && bottom <= top;
    TextMetrics {
        width: line.width,
        actual_left: if inked { -left } else { 0.0 },
        actual_right: if inked { right } else { 0.0 },
        actual_ascent: if inked { top - a } else { 0.0 },
        actual_descent: if inked { a - bottom } else { 0.0 },
        font_ascent: fb.ascent - a,
        font_descent: fb.descent + a,
        em_ascent: fb.em_ascent - a,
        em_descent: fb.em_descent + a,
        hanging: fb.hanging - a,
        alphabetic: 0.0,
        ideographic: fb.ideographic - a,
    }
}

#[cfg(test)]
#[path = "text_tests.rs"]
mod tests;
