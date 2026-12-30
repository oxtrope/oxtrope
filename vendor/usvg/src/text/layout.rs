// Copyright 2022 the Resvg Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

use std::collections::HashMap;
use std::num::NonZeroU16;
use std::sync::Arc;

use harfrust::ShapeOptions;
use kurbo::{ParamCurve, ParamCurveArclen, ParamCurveDeriv};
use strict_num::NonZeroPositiveF32;
use tiny_skia_path::{NonZeroRect, Transform};
use unicode_script::UnicodeScript;
use unicode_segmentation::UnicodeSegmentation;

use super::cache::{FontCache, FontInstance, with_optical_sizing};
use crate::tree::BBox;
use crate::{
    AlignmentBaseline, ApproxZeroUlps, BaselineShift, DominantBaseline, Fill, FillRule, Font,
    FontKey, FontResolver, GlyphId, LengthAdjust, PaintOrder, Path, ShapeRendering, Stroke, Text,
    TextAnchor, TextChunk, TextDecorationStyle, TextFlow, TextPath, TextSpan, WritingMode,
};

/// A glyph that has already been positioned correctly.
///
/// Note that the transform already takes the font size into consideration, so applying the
/// transform to the outline of the glyphs is all that is necessary to display it correctly.
#[derive(Clone, Debug)]
pub struct PositionedGlyph {
    /// Returns the transform of the glyph itself within the cluster. For example,
    /// for zalgo text, it contains the transform to position the glyphs above/below
    /// the main glyph.
    glyph_ts: Transform,
    /// Returns the transform of the whole cluster that the glyph is part of.
    cluster_ts: Transform,
    /// Returns the transform of the span that the glyph is a part of.
    span_ts: Transform,
    /// The units per em of the font the glyph belongs to.
    units_per_em: u16,
    /// The font size the glyph should be scaled to.
    font_size: f32,
    /// The ID of the glyph.
    pub id: GlyphId,
    /// The text from the original string that corresponds to that glyph.
    pub text: String,
    /// The font the glyph should be taken from. Its data is available via
    /// [`Tree::font`](crate::Tree::font).
    pub font: FontKey,
    /// Oxtrope patch: the byte index in its chunk's text where the glyph's cluster starts.
    cluster_byte: usize,
    /// Oxtrope patch: the advance of the glyph's cluster, letter and word spacing included.
    cluster_advance: f32,
}

impl PositionedGlyph {
    /// Oxtrope patch: the byte index in its chunk's text where the glyph's cluster starts; the
    /// glyphs of one cluster share it.
    pub fn cluster_byte(&self) -> usize {
        self.cluster_byte
    }

    /// Oxtrope patch: the advance of the glyph's cluster in user units, letter and word spacing
    /// included.
    pub fn cluster_advance(&self) -> f32 {
        self.cluster_advance
    }

    /// Oxtrope patch: the transform of the glyph's cluster within its span (its origin on the
    /// baseline), before the span's transform.
    pub fn cluster_transform(&self) -> Transform {
        self.cluster_ts
    }

    /// Returns the font size for this glyph.
    pub fn font_size(&self) -> f32 {
        self.font_size
    }

    /// Returns the transform of glyph.
    pub fn transform(&self) -> Transform {
        let sx = self.font_size / self.units_per_em as f32;

        self.span_ts
            .pre_concat(self.cluster_ts)
            .pre_concat(Transform::from_scale(sx, sx))
            .pre_concat(self.glyph_ts)
    }

    /// Returns the transform of glyph, assuming that an outline
    /// glyph is being used (i.e. from the `glyf` or `CFF/CFF2` table).
    pub fn outline_transform(&self) -> Transform {
        // Outlines are mirrored by default.
        self.transform()
            .pre_concat(Transform::from_scale(1.0, -1.0))
    }

    /// Returns the transform for the glyph, assuming that a CBTD-based raster glyph
    /// is being used.
    pub fn cbdt_transform(&self, x: f32, y: f32, pixels_per_em: f32) -> Transform {
        self.transform()
            .pre_concat(Transform::from_scale(
                self.units_per_em as f32 / pixels_per_em,
                self.units_per_em as f32 / pixels_per_em,
            ))
            // Right now, the top-left corner of the image would be placed in
            // on the "text cursor", but we want the bottom-left corner to be there,
            // so we need to shift it up and also apply the x/y offset.
            .pre_translate(x, -y)
    }

    /// Returns the transform for the glyph, assuming that a sbix-based raster glyph
    /// is being used.
    pub fn sbix_transform(
        &self,
        x: f32,
        y: f32,
        bearing_x: f32,
        bearing_y: f32,
        pixels_per_em: f32,
        height: f32,
    ) -> Transform {
        self.transform()
            .pre_translate(bearing_x, -bearing_y)
            .pre_concat(Transform::from_scale(
                self.units_per_em as f32 / pixels_per_em,
                self.units_per_em as f32 / pixels_per_em,
            ))
            // Right now, the top-left corner of the image would be placed in
            // on the "text cursor", but we want the bottom-left corner to be there,
            // so we need to shift it up and also apply the x/y offset.
            .pre_translate(x, -height - y)
    }

    /// Returns the transform for the glyph, assuming that an SVG glyph is
    /// being used.
    pub fn svg_transform(&self) -> Transform {
        self.transform()
    }

    /// Returns the transform for the glyph, assuming that a COLR glyph is
    /// being used.
    pub fn colr_transform(&self) -> Transform {
        self.outline_transform()
    }
}

/// A span contains a number of layouted glyphs that share the same fill, stroke, paint order and
/// visibility.
#[derive(Clone, Debug)]
pub struct Span {
    /// The fill of the span.
    pub fill: Option<Fill>,
    /// The stroke of the span.
    pub stroke: Option<Stroke>,
    /// The paint order of the span.
    pub paint_order: PaintOrder,
    /// The font size of the span.
    pub font_size: NonZeroPositiveF32,
    /// Font variation settings for variable fonts.
    pub variations: Vec<crate::FontVariation>,
    /// Font optical sizing mode.
    pub font_optical_sizing: crate::FontOpticalSizing,
    /// The visibility of the span.
    pub visible: bool,
    /// The glyphs that make up the span.
    pub positioned_glyphs: Vec<PositionedGlyph>,
    /// Oxtrope patch: the ascent of the span's font at its size (above the baseline, the value
    /// its baselines are resolved with).
    pub ascent: f32,
    /// Oxtrope patch: the descent of the span's font at its size (negative below the baseline).
    pub descent: f32,
    /// An underline text decoration of the span.
    /// Needs to be rendered before all glyphs.
    pub underline: Option<Box<Path>>,
    /// An overline text decoration of the span.
    /// Needs to be rendered before all glyphs.
    pub overline: Option<Box<Path>>,
    /// A line-through text decoration of the span.
    /// Needs to be rendered after all glyphs.
    pub line_through: Option<Box<Path>>,
}

#[derive(Clone, Debug)]
struct GlyphCluster {
    byte_idx: ByteIndex,
    codepoint: char,
    width: f32,
    advance: f32,
    text_length_spacing: f32,
    ascent: f32,
    descent: f32,
    has_relative_shift: bool,
    glyphs: Vec<PositionedGlyph>,
    transform: Transform,
    path_transform: Transform,
    visible: bool,
}

impl GlyphCluster {
    pub(crate) fn height(&self) -> f32 {
        self.ascent - self.descent
    }

    pub(crate) fn transform(&self) -> Transform {
        self.path_transform.post_concat(self.transform)
    }
}

pub(crate) fn layout_text(
    text_node: &Text,
    resolver: &dyn FontResolver,
    fonts: &mut FontCache,
) -> Option<(Vec<Span>, NonZeroRect)> {
    for chunk in &text_node.chunks {
        for span in &chunk.spans {
            if !fonts.resolved.contains_key(&span.font) {
                let Some(key) = resolver.select_font(&span.font) else {
                    log::warn!(
                        "No match for '{}' font-family.",
                        span.font
                            .families
                            .iter()
                            .map(|f| f.to_string())
                            .collect::<Vec<_>>()
                            .join(", ")
                    );
                    continue;
                };

                if let Some(font) = resolve_font(key, &span.font.variations, resolver, fonts) {
                    fonts.resolved.insert(span.font.clone(), Arc::new(font));
                }
            }
        }
    }

    let mut spans = Vec::with_capacity(text_node.chunks.iter().map(|c| c.spans.len()).sum());
    let mut char_offset = 0;
    let mut last_x = 0.0;
    let mut last_y = 0.0;
    let mut bbox = BBox::default();
    for chunk in &text_node.chunks {
        let (x, y) = match chunk.text_flow {
            TextFlow::Linear => (chunk.x.unwrap_or(last_x), chunk.y.unwrap_or(last_y)),
            TextFlow::Path(_) => (0.0, 0.0),
        };

        let mut clusters = process_chunk(chunk, resolver, fonts);
        if clusters.is_empty() {
            char_offset += chunk.text.chars().count();
            continue;
        }

        apply_writing_mode(text_node.writing_mode, &mut clusters);
        apply_letter_spacing(chunk, &mut clusters);
        apply_word_spacing(chunk, &mut clusters);

        apply_length_adjust(chunk, &mut clusters);
        let mut curr_pos = resolve_clusters_positions(
            text_node,
            chunk,
            char_offset,
            text_node.writing_mode,
            &fonts.resolved,
            &mut clusters,
        );

        let mut text_ts = Transform::default();
        if text_node.writing_mode == WritingMode::TopToBottom {
            if let TextFlow::Linear = chunk.text_flow {
                text_ts = text_ts.pre_rotate_at(90.0, x, y);
            }
        }

        // Oxtrope patch: the bidi levels of a decorated chunk ([`collect_decoration_spans`]).
        let decorated = chunk.spans.iter().any(|s| {
            s.decoration.underline.is_some()
                || s.decoration.overline.is_some()
                || s.decoration.line_through.is_some()
        });
        let levels = if decorated {
            bidi_levels(&chunk.text, chunk.level())
        } else {
            Vec::new()
        };

        // Oxtrope patch: what every span of the chunk needs of its clusters, worked out once.
        let order = ByteOrder::new(clusters.iter().map(|c| c.byte_idx));
        let boxes = cluster_boxes(&clusters);
        let mut chunk_bbox: Option<(Transform, Option<NonZeroRect>)> = None;

        for span in &chunk.spans {
            let font = match fonts.resolved.get(&span.font) {
                Some(v) => v,
                None => continue,
            };

            let decoration = &span.decoration;
            let decoration_spans = if decoration.underline.is_some()
                || decoration.overline.is_some()
                || decoration.line_through.is_some()
            {
                collect_decoration_spans(span, &clusters, &order, &chunk.text, &levels)
            } else {
                Vec::new()
            };

            let mut span_ts = text_ts;
            span_ts = span_ts.pre_translate(x, y);
            if let TextFlow::Linear = chunk.text_flow {
                let shift = resolve_baseline(span, font, text_node.writing_mode);

                // In case of a horizontal flow, shift transform and not clusters,
                // because clusters can be rotated and an additional shift will lead
                // to invalid results.
                span_ts = span_ts.pre_translate(0.0, shift);
            }

            let mut underline = None;
            let mut overline = None;
            let mut line_through = None;

            if let Some(decoration) = span.decoration.underline.clone() {
                // TODO: No idea what offset should be used for top-to-bottom layout.
                // There is
                // https://www.w3.org/TR/css-text-decor-3/#text-underline-position-property
                // but it doesn't go into details.
                let offset = match text_node.writing_mode {
                    WritingMode::LeftToRight => -font.underline_position(span.font_size.get()),
                    WritingMode::TopToBottom => font.height(span.font_size.get()) / 2.0,
                };

                if let Some(path) =
                    convert_decoration(offset, span, font, decoration, &decoration_spans, span_ts)
                {
                    bbox = bbox.expand(path.data.bounds());
                    underline = Some(Box::new(path));
                }
            }

            if let Some(decoration) = span.decoration.overline.clone() {
                let offset = match text_node.writing_mode {
                    WritingMode::LeftToRight => -font.ascent(span.font_size.get()),
                    WritingMode::TopToBottom => -font.height(span.font_size.get()) / 2.0,
                };

                if let Some(path) =
                    convert_decoration(offset, span, font, decoration, &decoration_spans, span_ts)
                {
                    bbox = bbox.expand(path.data.bounds());
                    overline = Some(Box::new(path));
                }
            }

            if let Some(decoration) = span.decoration.line_through.clone() {
                let offset = match text_node.writing_mode {
                    WritingMode::LeftToRight => -font.line_through_position(span.font_size.get()),
                    WritingMode::TopToBottom => 0.0,
                };

                if let Some(path) =
                    convert_decoration(offset, span, font, decoration, &decoration_spans, span_ts)
                {
                    bbox = bbox.expand(path.data.bounds());
                    line_through = Some(Box::new(path));
                }
            }

            let mut fill = span.fill.clone();
            if let Some(ref mut fill) = fill {
                // The `fill-rule` should be ignored.
                // https://www.w3.org/TR/SVG2/text.html#TextRenderingOrder
                //
                // 'Since the fill-rule property does not apply to SVG text elements,
                // the specific order of the subpaths within the equivalent path does not matter.'
                fill.rule = FillRule::NonZero;
            }

            let span_bbox = match chunk_bbox {
                Some((ts, bbox)) if ts == span_ts => bbox,
                _ => {
                    let bbox = boxes.as_ref().and_then(|boxes| {
                        let boxes = boxes.clone().transform(span_ts)?;
                        boxes.compute_tight_bounds()?.to_non_zero_rect()
                    });
                    chunk_bbox = Some((span_ts, bbox));
                    bbox
                }
            };
            if let Some(span_bbox) = span_bbox {
                let span_fragments = order
                    .visual(span.start..span.end)
                    .into_iter()
                    .map(|i| &clusters[i])
                    .filter(|c| c.visible)
                    .cloned();
                bbox = bbox.expand(span_bbox);

                let positioned_glyphs = span_fragments
                    .flat_map(|mut gc| {
                        let cluster_ts = gc.transform();
                        let advance = gc.advance;
                        gc.glyphs.iter_mut().for_each(|pg| {
                            pg.cluster_ts = cluster_ts;
                            pg.span_ts = span_ts;
                            pg.cluster_advance = advance;
                        });
                        gc.glyphs
                    })
                    .collect();

                spans.push(Span {
                    fill,
                    stroke: span.stroke.clone(),
                    paint_order: span.paint_order,
                    font_size: span.font_size,
                    variations: span.font.variations.clone(),
                    font_optical_sizing: span.font_optical_sizing,
                    visible: span.visible,
                    positioned_glyphs,
                    ascent: font.ascent(span.font_size.get()),
                    descent: font.descent(span.font_size.get()),
                    underline,
                    overline,
                    line_through,
                });
            }
        }

        char_offset += chunk.text.chars().count();

        if text_node.writing_mode == WritingMode::TopToBottom {
            if let TextFlow::Linear = chunk.text_flow {
                std::mem::swap(&mut curr_pos.0, &mut curr_pos.1);
            }
        }

        last_x = x + curr_pos.0;
        last_y = y + curr_pos.1;
    }

    let bbox = bbox.to_non_zero_rect()?;

    Some((spans, bbox))
}

/// The boxes of a chunk's visible clusters (Oxtrope patch: apart from the spans, which each used
/// to work them out again).
fn cluster_boxes(clusters: &[GlyphCluster]) -> Option<tiny_skia_path::Path> {
    let mut bboxes_builder = tiny_skia_path::PathBuilder::new();

    for cluster in clusters {
        if !cluster.visible {
            continue;
        }

        let mut advance = cluster.advance;
        if advance <= 0.0 {
            advance = 1.0;
        }

        // We have to calculate text bbox using font metrics and not glyph shape.
        if let Some(r) = NonZeroRect::from_xywh(0.0, -cluster.ascent, advance, cluster.height()) {
            if let Some(r) = r.transform(cluster.transform()) {
                bboxes_builder.push_rect(r.to_rect());
            }
        }
    }

    bboxes_builder.finish()
}

/// Glyphs or clusters by the byte they start at (Oxtrope patch): a text has as many spans and runs
/// as characters at worst, so none of them may look through all its glyphs.
struct ByteOrder(Vec<(usize, usize)>);

impl ByteOrder {
    /// `starts`: in visual order.
    fn new(starts: impl Iterator<Item = ByteIndex>) -> Self {
        let mut order: Vec<_> = starts.enumerate().map(|(i, b)| (b.value(), i)).collect();
        order.sort_unstable();
        Self(order)
    }

    /// Those that start in `bytes`, as (byte, visual index) by byte.
    fn starting_in(&self, bytes: std::ops::Range<usize>) -> &[(usize, usize)] {
        let from = self.0.partition_point(|(b, _)| *b < bytes.start);
        let to = self.0.partition_point(|(b, _)| *b < bytes.end);
        &self.0[from..to.max(from)]
    }

    /// The visual indices of those that start in `bytes`, in visual order.
    fn visual(&self, bytes: std::ops::Range<usize>) -> Vec<usize> {
        let mut indices: Vec<_> = self.starting_in(bytes).iter().map(|(_, i)| *i).collect();
        indices.sort_unstable();
        indices
    }

    /// Whether one starts at `byte`.
    fn starts(&self, byte: usize) -> bool {
        !self.starting_in(byte..byte + 1).is_empty()
    }

    /// The last start at or before `byte`.
    fn start_of(&self, byte: usize) -> usize {
        let after = self.0.partition_point(|(b, _)| *b <= byte);
        after.checked_sub(1).map_or(byte, |i| self.0[i].0)
    }

    /// The first start after `byte`, else `len`.
    fn end_of(&self, byte: usize, len: usize) -> usize {
        let after = self.0.partition_point(|(b, _)| *b <= byte);
        self.0.get(after).map_or(len, |(b, _)| *b)
    }
}

/// Oxtrope patch: a cluster whose graphemes lie in more than one span (a ligature across a span
/// boundary) is split into equal parts, one per grapheme in visual order (`levels`: the chunk's
/// bidi levels by byte), and each part belongs to the span of its grapheme, so a span's decoration
/// covers its own graphemes; upstream gave the whole cluster to the span of its first byte.
fn collect_decoration_spans(
    span: &TextSpan,
    clusters: &[GlyphCluster],
    order: &ByteOrder,
    text: &str,
    levels: &[unicode_bidi::Level],
) -> Vec<DecorationSpan> {
    let mut spans = Vec::new();

    let mut started = false;
    // Oxtrope patch: the pen's offset from the span's start, and the least and the greatest
    // offset reached; the span is decorated from the least to the greatest (the extent SVG 2
    // anchoring uses), also where negative letter or word spacing moves the pen back. Upstream
    // decorated from the start by the advances' sum.
    let mut pen = 0.0f32;
    let (mut lo, mut hi) = (0.0f32, 0.0f32);
    let mut transform = Transform::default();
    let extent = |lo: f32, hi: f32, transform: Transform| DecorationSpan {
        width: hi - lo,
        transform: transform.pre_translate(lo, 0.0),
    };

    // Only the clusters that have a part in the span; any other ends the decoration.
    let mut previous = None;
    for i in order.visual(order.start_of(span.start)..span.end) {
        let cluster = &clusters[i];
        if started && previous.is_some_and(|p| p + 1 != i) {
            started = false;
            spans.push(extent(lo, hi, transform));
        }
        previous = Some(i);

        if started && cluster.has_relative_shift && span_contains(span, cluster.byte_idx) {
            started = false;
            spans.push(extent(lo, hi, transform));
        }

        // The cluster's parts in visual order: (offset, width, in the span).
        let start = cluster.byte_idx.value();
        let end = order.end_of(start, text.len());
        let graphemes: Vec<bool> = text
            .get(start..end)
            .unwrap_or("")
            .grapheme_indices(true)
            .map(|(i, _)| span_contains(span, ByteIndex::new(start + i)))
            .collect();
        let first = span_contains(span, cluster.byte_idx);
        let parts: Vec<(f32, f32, bool)> = if graphemes.iter().all(|g| *g == first) {
            vec![(0.0, cluster.advance, first)]
        } else {
            let part = cluster.advance / graphemes.len() as f32;
            let mut inside = graphemes;
            if levels.get(start).is_some_and(|l| l.is_rtl()) {
                inside.reverse();
            }
            inside
                .into_iter()
                .enumerate()
                .map(|(k, g)| (k as f32 * part, part, g))
                .collect()
        };

        for (offset, part, inside) in parts {
            if inside {
                if !started {
                    (pen, lo, hi) = (0.0, 0.0, 0.0);
                    started = true;
                    transform = cluster.transform.pre_translate(offset, 0.0);
                }
                pen += part;
                lo = lo.min(pen);
                hi = hi.max(pen);
            } else if started {
                spans.push(extent(lo, hi, transform));
                started = false;
            }
        }
    }

    if started {
        spans.push(extent(lo, hi, transform));
    }

    spans
}

pub(crate) fn convert_decoration(
    dy: f32,
    span: &TextSpan,
    font: &ResolvedFont,
    mut decoration: TextDecorationStyle,
    decoration_spans: &[DecorationSpan],
    transform: Transform,
) -> Option<Path> {
    // Oxtrope patch: a span where no cluster starts (its characters in a ligature that starts in
    // the span before it) has no decoration of its own; upstream asserted it had some.
    if decoration_spans.is_empty() {
        return None;
    }

    let thickness = font.underline_thickness(span.font_size.get());

    let mut builder = tiny_skia_path::PathBuilder::new();
    for dec_span in decoration_spans {
        let rect = match NonZeroRect::from_xywh(0.0, -thickness / 2.0, dec_span.width, thickness) {
            Some(v) => v,
            None => {
                log::warn!("a decoration span has a malformed bbox");
                continue;
            }
        };

        let ts = dec_span.transform.pre_translate(0.0, dy);

        let mut path = tiny_skia_path::PathBuilder::from_rect(rect.to_rect());
        path = match path.transform(ts) {
            Some(v) => v,
            None => continue,
        };

        builder.push_path(&path);
    }

    let mut path_data = builder.finish()?;
    path_data = path_data.transform(transform)?;

    Some(Path::new(
        Box::default(),
        span.visible,
        decoration.fill.take(),
        decoration.stroke.take(),
        decoration.paint_order,
        ShapeRendering::default(),
        Arc::new(path_data),
        Transform::default(),
    ))
}

/// A text decoration span.
///
/// Basically a horizontal line, that will be used for underline, overline and line-through.
/// It doesn't have a height, since it depends on the Font metrics.
#[derive(Clone, Copy)]
pub(crate) struct DecorationSpan {
    pub(crate) width: f32,
    pub(crate) transform: Transform,
}

/// Resolves clusters positions.
///
/// Mainly sets the `transform` property.
///
/// Returns the last text position. The next text chunk should start from that position.
fn resolve_clusters_positions(
    text: &Text,
    chunk: &TextChunk,
    char_offset: usize,
    writing_mode: WritingMode,
    fonts_cache: &FontsCache,
    clusters: &mut [GlyphCluster],
) -> (f32, f32) {
    match chunk.text_flow {
        TextFlow::Linear => {
            resolve_clusters_positions_horizontal(text, chunk, char_offset, writing_mode, clusters)
        }
        TextFlow::Path(ref path) => resolve_clusters_positions_path(
            text,
            chunk,
            char_offset,
            path,
            writing_mode,
            fonts_cache,
            clusters,
        ),
    }
}

fn clusters_length(clusters: &[GlyphCluster]) -> f32 {
    clusters.iter().fold(0.0, |w, cluster| w + cluster.advance)
}

fn resolve_relative_shifts(
    text: &Text,
    chunk: &TextChunk,
    offset: usize,
    clusters: &[GlyphCluster],
) -> (Vec<(f32, f32)>, Vec<usize>, Vec<usize>) {
    // `dx` and `dy` shift a character and all the characters after it in logical order,
    // while the clusters are in visual order, which differs in right-to-left text.
    let mut logical_order: Vec<usize> = (0..clusters.len()).collect();
    logical_order.sort_by_key(|&i| clusters[i].byte_idx.value());

    let mut shifts = vec![(0.0, 0.0); clusters.len()];
    // Oxtrope patch: the characters are counted once, along the text, not for each cluster.
    let mut code_points = vec![0; clusters.len()];
    let mut chars = chunk.text.char_indices().map(|(i, _)| i).peekable();
    let mut cp = offset;
    let (mut shift_x, mut shift_y) = (0.0, 0.0);
    for &i in &logical_order {
        while chars.next_if(|c| *c < clusters[i].byte_idx.value()).is_some() {
            cp += 1;
        }
        code_points[i] = cp;
        shift_x += text.dx.get(cp).cloned().unwrap_or(0.0);
        shift_y += text.dy.get(cp).cloned().unwrap_or(0.0);
        shifts[i] = (shift_x, shift_y);
    }

    (shifts, logical_order, code_points)
}

fn resolve_clusters_positions_horizontal(
    text: &Text,
    chunk: &TextChunk,
    offset: usize,
    writing_mode: WritingMode,
    clusters: &mut [GlyphCluster],
) -> (f32, f32) {
    let (mut shifts, logical_order, code_points) =
        resolve_relative_shifts(text, chunk, offset, clusters);
    let first = logical_order[0];
    let last = logical_order[logical_order.len() - 1];

    // Vertical text is laid out horizontally and rotated by 90 degrees afterwards.
    if writing_mode == WritingMode::TopToBottom {
        for shift in &mut shifts {
            *shift = (shift.1, -shift.0);
        }
    }

    for i in 1..clusters.len() {
        if shifts[i] != shifts[i - 1] {
            clusters[i].has_relative_shift = true;
        }
    }

    let mut left = f32::INFINITY;
    let mut right = f32::NEG_INFINITY;
    let mut advance = 0.0;
    for (cluster, (shift_x, _)) in clusters.iter().zip(&shifts) {
        let start = advance + shift_x;
        let end = start + cluster.advance - cluster.text_length_spacing;
        left = left.min(start).min(end);
        right = right.max(start).max(end);
        advance += cluster.advance;
    }

    let mut x = shifts[first].0 - left + process_anchor(chunk.physical_anchor(), right - left);

    for ((cluster, (shift_x, shift_y)), cp) in clusters.iter_mut().zip(&shifts).zip(code_points) {
        cluster.transform = cluster.transform.pre_translate(x + shift_x, *shift_y);

        if let Some(angle) = text.rotate.get(cp).cloned() {
            if !angle.approx_zero_ulps(4) {
                cluster.transform = cluster.transform.pre_rotate(angle);
                cluster.has_relative_shift = true;
            }
        }

        x += cluster.advance;
    }

    (x + shifts[last].0, shifts[last].1)
}

// Baseline resolving in SVG is a mess.
// Not only it's poorly documented, but as soon as you start mixing
// `dominant-baseline` and `alignment-baseline` each application/browser will produce
// different results.
//
// For now, resvg simply tries to match Chrome's output and not the mythical SVG spec output.
//
// See `alignment_baseline_shift` method comment for more details.
pub(crate) fn resolve_baseline(
    span: &TextSpan,
    font: &ResolvedFont,
    writing_mode: WritingMode,
) -> f32 {
    let mut shift = -resolve_baseline_shift(&span.baseline_shift, font, span.font_size.get());

    // TODO: support vertical layout as well
    if writing_mode == WritingMode::LeftToRight {
        if span.alignment_baseline == AlignmentBaseline::Auto
            || span.alignment_baseline == AlignmentBaseline::Baseline
        {
            shift += font.dominant_baseline_shift(span.dominant_baseline, span.font_size.get());
        } else {
            shift += font.alignment_baseline_shift(span.alignment_baseline, span.font_size.get());
        }
    }

    shift
}

fn resolve_baseline_shift(baselines: &[BaselineShift], font: &ResolvedFont, font_size: f32) -> f32 {
    let mut shift = 0.0;
    for baseline in baselines.iter().rev() {
        match baseline {
            BaselineShift::Baseline => {}
            BaselineShift::Subscript => shift -= font.subscript_offset(font_size),
            BaselineShift::Superscript => shift += font.superscript_offset(font_size),
            BaselineShift::Number(n) => shift += n,
        }
    }

    shift
}

fn resolve_clusters_positions_path(
    text: &Text,
    chunk: &TextChunk,
    char_offset: usize,
    path: &TextPath,
    writing_mode: WritingMode,
    fonts_cache: &FontsCache,
    clusters: &mut [GlyphCluster],
) -> (f32, f32) {
    let mut last_x = 0.0;
    let mut last_y = 0.0;

    let (shifts, _, code_points) = resolve_relative_shifts(text, chunk, char_offset, clusters);

    // In the text path mode, chunk's x/y coordinates provide an additional offset along the path.
    // The X coordinate is used in a horizontal mode, and Y in vertical.
    let chunk_offset = match writing_mode {
        WritingMode::LeftToRight => chunk.x.unwrap_or(0.0),
        WritingMode::TopToBottom => chunk.y.unwrap_or(0.0),
    };

    let start_offset =
        chunk_offset
            + path.start_offset
            + process_anchor(chunk.physical_anchor(), clusters_length(clusters));

    let normals = collect_normals(text, clusters, &shifts, &path.path, start_offset);
    for (((cluster, normal), (_, dy)), cp) in clusters
        .iter_mut()
        .zip(normals)
        .zip(shifts)
        .zip(code_points)
    {
        let (x, y, angle) = match normal {
            Some(normal) => (normal.x, normal.y, normal.angle),
            None => {
                // Hide clusters that are outside the text path.
                cluster.visible = false;
                continue;
            }
        };

        // We have to break a decoration line for each cluster during text-on-path.
        cluster.has_relative_shift = true;

        let orig_ts = cluster.transform;

        // Clusters should be rotated by the x-midpoint x baseline position.
        let half_width = cluster.width / 2.0;
        cluster.transform = Transform::default();
        cluster.transform = cluster.transform.pre_translate(x - half_width, y);
        cluster.transform = cluster.transform.pre_rotate_at(angle, half_width, 0.0);

        let baseline_shift = chunk_span_at(chunk, cluster.byte_idx)
            .map(|span| {
                let font = match fonts_cache.get(&span.font) {
                    Some(v) => v,
                    None => return 0.0,
                };
                -resolve_baseline(span, font, writing_mode)
            })
            .unwrap_or(0.0);

        // Shift only by `dy` since we already applied `dx`
        // during offset along the path calculation.
        if !dy.approx_zero_ulps(4) || !baseline_shift.approx_zero_ulps(4) {
            let shift = kurbo::Vec2::new(0.0, (dy - baseline_shift) as f64);
            cluster.transform = cluster
                .transform
                .pre_translate(shift.x as f32, shift.y as f32);
        }

        if let Some(angle) = text.rotate.get(cp).cloned() {
            if !angle.approx_zero_ulps(4) {
                cluster.transform = cluster.transform.pre_rotate(angle);
            }
        }

        // The possible `lengthAdjust` transform should be applied after text-on-path positioning.
        cluster.transform = cluster.transform.pre_concat(orig_ts);

        last_x = x + cluster.advance;
        last_y = y;
    }

    (last_x, last_y)
}

pub(crate) fn process_anchor(a: TextAnchor, text_width: f32) -> f32 {
    match a {
        TextAnchor::Start => 0.0, // Nothing.
        TextAnchor::Middle => -text_width / 2.0,
        TextAnchor::End => -text_width,
    }
}

pub(crate) struct PathNormal {
    pub(crate) x: f32,
    pub(crate) y: f32,
    pub(crate) angle: f32,
}

fn collect_normals(
    text: &Text,
    clusters: &[GlyphCluster],
    shifts: &[(f32, f32)],
    path: &tiny_skia_path::Path,
    offset: f32,
) -> Vec<Option<PathNormal>> {
    let mut offsets = Vec::with_capacity(clusters.len());
    let mut normals = Vec::with_capacity(clusters.len());
    {
        let mut advance = offset;
        for (cluster, (shift_x, _)) in clusters.iter().zip(shifts) {
            // Clusters should be rotated by the x-midpoint x baseline position.
            let half_width = cluster.width / 2.0;

            let offset = advance + shift_x + half_width;

            // Clusters outside the path have no normals.
            if offset < 0.0 {
                normals.push(None);
            }

            offsets.push(offset as f64);
            advance += cluster.advance;
        }
    }

    let mut prev_mx = path.points()[0].x;
    let mut prev_my = path.points()[0].y;
    let mut prev_x = prev_mx;
    let mut prev_y = prev_my;

    fn create_curve_from_line(px: f32, py: f32, x: f32, y: f32) -> kurbo::CubicBez {
        let line = kurbo::Line::new(
            kurbo::Point::new(px as f64, py as f64),
            kurbo::Point::new(x as f64, y as f64),
        );
        let p1 = line.eval(0.33);
        let p2 = line.eval(0.66);
        kurbo::CubicBez {
            p0: line.p0,
            p1,
            p2,
            p3: line.p1,
        }
    }

    let mut length: f64 = 0.0;
    for seg in path.segments() {
        let curve = match seg {
            tiny_skia_path::PathSegment::MoveTo(p) => {
                prev_mx = p.x;
                prev_my = p.y;
                prev_x = p.x;
                prev_y = p.y;
                continue;
            }
            tiny_skia_path::PathSegment::LineTo(p) => {
                create_curve_from_line(prev_x, prev_y, p.x, p.y)
            }
            tiny_skia_path::PathSegment::QuadTo(p1, p) => kurbo::QuadBez {
                p0: kurbo::Point::new(prev_x as f64, prev_y as f64),
                p1: kurbo::Point::new(p1.x as f64, p1.y as f64),
                p2: kurbo::Point::new(p.x as f64, p.y as f64),
            }
            .raise(),
            tiny_skia_path::PathSegment::CubicTo(p1, p2, p) => kurbo::CubicBez {
                p0: kurbo::Point::new(prev_x as f64, prev_y as f64),
                p1: kurbo::Point::new(p1.x as f64, p1.y as f64),
                p2: kurbo::Point::new(p2.x as f64, p2.y as f64),
                p3: kurbo::Point::new(p.x as f64, p.y as f64),
            },
            tiny_skia_path::PathSegment::Close => {
                create_curve_from_line(prev_x, prev_y, prev_mx, prev_my)
            }
        };

        let arclen_accuracy = {
            let base_arclen_accuracy = 0.5;
            // Accuracy depends on a current scale.
            // When we have a tiny path scaled by a large value,
            // we have to increase out accuracy accordingly.
            let (sx, sy) = text.abs_transform.get_scale();
            // 1.0 acts as a threshold to prevent division by 0 and/or low accuracy.
            base_arclen_accuracy / (sx * sy).sqrt().max(1.0)
        };

        let curve_len = curve.arclen(arclen_accuracy as f64);

        for offset in &offsets[normals.len()..] {
            if *offset >= length && *offset <= length + curve_len {
                let mut offset = curve.inv_arclen(offset - length, arclen_accuracy as f64);
                // some rounding error may occur, so we give offset a little tolerance
                debug_assert!((-1.0e-3..=1.0 + 1.0e-3).contains(&offset));
                offset = offset.clamp(0.0, 1.0);

                let pos = curve.eval(offset);
                let d = curve.deriv().eval(offset);
                let d = kurbo::Vec2::new(-d.y, d.x); // tangent
                let angle = d.atan2().to_degrees() - 90.0;

                normals.push(Some(PathNormal {
                    x: pos.x as f32,
                    y: pos.y as f32,
                    angle: angle as f32,
                }));

                if normals.len() == offsets.len() {
                    break;
                }
            }
        }

        length += curve_len;
        prev_x = curve.p3.x as f32;
        prev_y = curve.p3.y as f32;
    }

    // If path ended and we still have unresolved normals - set them to `None`.
    for _ in 0..(offsets.len() - normals.len()) {
        normals.push(None);
    }

    normals
}

/// Converts a text chunk into a list of outlined clusters.
///
/// This function will do the BIDI reordering, text shaping and glyphs outlining,
/// but not the text layouting. So all clusters are in the 0x0 position.
fn process_chunk(
    chunk: &TextChunk,
    resolver: &dyn FontResolver,
    fonts: &mut FontCache,
) -> Vec<GlyphCluster> {
    // The way this function works is a bit tricky.
    //
    // The first problem is BIDI reordering.
    // We cannot shape text span-by-span, because glyph clusters are not guarantee to be continuous.
    //
    // For example:
    // <text>Hel<tspan fill="url(#lg1)">lo של</tspan>ום.</text>
    //
    // Would be shaped as:
    // H e l l o   ש ל  ו  ם .   (characters)
    // 0 1 2 3 4 5 12 10 8 6 14  (cluster indices in UTF-8)
    //       ---         ---     (green span)
    //
    // As you can see, our continuous `lo של` span was split into two separated one.
    // So our 3 spans: black - green - black, become 5 spans: black - green - black - green - black.
    // If we shape `Hel`, then `lo של` an then `ום` separately - we would get an incorrect output.
    // To properly handle this we simply shape the whole chunk.
    //
    // But this introduces another issue - what to do when we have multiple fonts?
    // The easy solution would be to simply shape text with each font,
    // where the first font output is used as a base one and all others overwrite it.
    // This way in case of:
    // <text font-family="Arial">Hello <tspan font-family="Helvetica">world</tspan></text>
    // we would replace Arial glyphs for `world` with Helvetica one. Pretty simple.
    //
    // Well, it would work most of the time, but not always.
    // This is because different fonts can produce different amount of glyphs for the same text.
    // The most common example are ligatures. Some fonts can shape `fi` as two glyphs `f` and `i`,
    // but some can use `ﬁ` (U+FB01) instead.
    // Meaning that during merging we have to overwrite not individual glyphs, but clusters.

    // Oxtrope patch: shaping breaks where the shaping font changes ([`font_breaks`]).
    let breaks = font_breaks(chunk, fonts);
    // Oxtrope patch: the whole text shaped once per span font (its font, size, small caps,
    // kerning and optical sizing), so spans that differ only in paint share it.
    type ShapingKey<'a> = (&'a Font, f32, bool, bool, crate::FontOpticalSizing);
    let mut shaped: Vec<(ShapingKey<'_>, Vec<Glyph>, ByteOrder)> = Vec::new();
    let mut glyphs = Vec::new();
    for span in &chunk.spans {
        let font = match fonts.resolved.get(&span.font) {
            Some(v) => v.clone(),
            None => continue,
        };

        let key: ShapingKey<'_> = (
            &span.font,
            span.font_size.get(),
            span.small_caps,
            span.apply_kerning,
            span.font_optical_sizing,
        );
        let known = shaped.iter().position(|(k, ..)| *k == key);
        let index = known.unwrap_or_else(|| {
            let g = shape_text(
                &chunk.text,
                font.clone(),
                span.small_caps,
                span.apply_kerning,
                &span.font,
                span.font_size.get(),
                span.font_optical_sizing,
                // Oxtrope patch: the chunk's paragraph level (`direction`).
                chunk.level(),
                &breaks,
                resolver,
                fonts,
            );
            let order = ByteOrder::new(g.iter().map(|g| g.byte_idx));
            shaped.push((key, g, order));
            shaped.len() - 1
        });
        let (_, tmp_glyphs, tmp_order) = &shaped[index];

        // Do nothing with the first run.
        if glyphs.is_empty() {
            glyphs = tmp_glyphs.clone();
            continue;
        }
        // Oxtrope patch: nor while every span has the font of the first.
        if shaped.len() == 1 {
            continue;
        }

        // Overwrite span's glyphs (Oxtrope patch): each block of base glyphs whose clusters start
        // in the span covers the bytes from its first cluster to the next base cluster after it, and
        // is replaced by the span font's glyphs of those bytes ([`slice_glyphs`]), so clusters with
        // another glyph count than the base (ligatures) are neither lost nor drawn twice.
        let levels = bidi_levels(&chunk.text, chunk.level());
        let base_order = ByteOrder::new(glyphs.iter().map(|g| g.byte_idx));
        let mut merged = Vec::with_capacity(glyphs.len());
        let mut i = 0;
        while i < glyphs.len() {
            if !span_contains(span, glyphs[i].byte_idx) {
                merged.push(glyphs[i].clone());
                i += 1;
                continue;
            }
            let start = i;
            while i < glyphs.len() && span_contains(span, glyphs[i].byte_idx) {
                i += 1;
            }
            let lo = glyphs[start..i]
                .iter()
                .map(|g| g.byte_idx.value())
                .min()
                .unwrap_or(0);
            let hi = glyphs[start..i]
                .iter()
                .map(|g| g.byte_idx.value())
                .max()
                .unwrap_or(0);
            let end = base_order.end_of(hi, chunk.text.len());
            let level = levels.get(lo).copied();
            let sub_breaks = breaks_in(&breaks, lo..end);
            merged.extend(slice_glyphs(&chunk.text, lo..end, tmp_glyphs, tmp_order, |sub| {
                shape_text(
                    sub,
                    font.clone(),
                    span.small_caps,
                    span.apply_kerning,
                    &span.font,
                    span.font_size.get(),
                    span.font_optical_sizing,
                    level,
                    &sub_breaks,
                    resolver,
                    fonts,
                )
            }));
        }
        glyphs = merged;
    }

    // Convert glyphs to clusters.
    let mut clusters = Vec::new();
    for (range, byte_idx) in GlyphClusters::new(&glyphs) {
        if let Some(span) = chunk_span_at(chunk, byte_idx) {
            clusters.push(form_glyph_clusters(
                &glyphs[range],
                &chunk.text,
                span.font_size.get(),
            ));
        }
    }

    clusters
}

fn apply_length_adjust(chunk: &TextChunk, clusters: &mut [GlyphCluster]) {
    if chunk.spans.iter().all(|span| span.text_length.is_none()) {
        return;
    }
    let is_horizontal = matches!(chunk.text_flow, TextFlow::Linear);
    let order = ByteOrder::new(clusters.iter().map(|c| c.byte_idx));

    for span in &chunk.spans {
        let target_width = match span.text_length {
            Some(v) => v,
            None => continue,
        };

        let mut width = 0.0;
        let mut cluster_indexes = order.starting_in(span.start..span.end).to_vec();
        cluster_indexes.dedup_by_key(|(byte, _)| *byte);
        let mut cluster_indexes: Vec<usize> = cluster_indexes.iter().map(|(_, i)| *i).collect();
        cluster_indexes.sort_unstable();

        for i in &cluster_indexes {
            // Use the original cluster `width` and not `advance`.
            // This method essentially discards any `word-spacing` and `letter-spacing`.
            width += clusters[*i].width;
        }

        if cluster_indexes.is_empty() {
            continue;
        }

        if span.length_adjust == LengthAdjust::Spacing {
            let factor = if cluster_indexes.len() > 1 {
                (target_width - width) / (cluster_indexes.len() - 1) as f32
            } else {
                0.0
            };

            for i in cluster_indexes {
                clusters[i].advance = clusters[i].width + factor;
                clusters[i].text_length_spacing = factor;
            }
        } else {
            let factor = target_width / width;
            // Prevent multiplying by zero.
            if factor < 0.001 {
                continue;
            }

            for i in cluster_indexes {
                clusters[i].transform = clusters[i].transform.pre_scale(factor, 1.0);

                // Technically just a hack to support the current text-on-path algorithm.
                if !is_horizontal {
                    clusters[i].advance *= factor;
                    clusters[i].width *= factor;
                }
            }
        }
    }
}

/// Rotates clusters according to
/// [Unicode Vertical_Orientation Property](https://www.unicode.org/reports/tr50/tr50-19.html).
fn apply_writing_mode(writing_mode: WritingMode, clusters: &mut [GlyphCluster]) {
    if writing_mode != WritingMode::TopToBottom {
        return;
    }

    for cluster in clusters {
        let orientation = unicode_vo::char_orientation(cluster.codepoint);
        if orientation == unicode_vo::Orientation::Upright {
            let mut ts = Transform::default();
            // Position glyph in the center of vertical axis.
            ts = ts.pre_translate(0.0, (cluster.ascent + cluster.descent) / 2.0);
            // Rotate by 90 degrees in the center.
            ts = ts.pre_rotate_at(
                -90.0,
                cluster.width / 2.0,
                -(cluster.ascent + cluster.descent) / 2.0,
            );

            cluster.path_transform = ts;

            // Move "baseline" to the middle and make height equal to width.
            cluster.ascent = cluster.width / 2.0;
            cluster.descent = -cluster.width / 2.0;
        } else {
            // Could not find a spec that explains this,
            // but this is how other applications are shifting the "rotated" characters
            // in the top-to-bottom mode.
            cluster.transform = cluster
                .transform
                .pre_translate(0.0, (cluster.ascent + cluster.descent) / 2.0);
        }
    }
}

/// Applies the `letter-spacing` property to a text chunk clusters.
///
/// [In the CSS spec](https://www.w3.org/TR/css-text-3/#letter-spacing-property).
fn apply_letter_spacing(chunk: &TextChunk, clusters: &mut [GlyphCluster]) {
    // At least one span should have a non-zero spacing.
    if !chunk
        .spans
        .iter()
        .any(|span| !span.letter_spacing.approx_zero_ulps(4))
    {
        return;
    }

    let num_clusters = clusters.len();
    for (i, cluster) in clusters.iter_mut().enumerate() {
        // Spacing must be applied only to characters that belongs to the script
        // that supports spacing.
        // We are checking only the first code point, since it should be enough.
        // https://www.w3.org/TR/css-text-3/#cursive-tracking
        let script = cluster.codepoint.script();
        if script_supports_letter_spacing(script) {
            if let Some(span) = chunk_span_at(chunk, cluster.byte_idx) {
                // A space after the last cluster should be ignored,
                // since it affects the bbox and text alignment.
                if i != num_clusters - 1 {
                    cluster.advance += span.letter_spacing;
                }

                // Oxtrope patch: a cluster whose advance the spacing makes negative keeps its
                // glyphs and its negative advance (CSS Text 3 allows negative spacing); upstream
                // dropped the cluster with its glyphs.
            }
        }
    }
}

/// Applies the `word-spacing` property to a text chunk clusters.
///
/// [In the CSS spec](https://www.w3.org/TR/css-text-3/#propdef-word-spacing).
fn apply_word_spacing(chunk: &TextChunk, clusters: &mut [GlyphCluster]) {
    // At least one span should have a non-zero spacing.
    if !chunk
        .spans
        .iter()
        .any(|span| !span.word_spacing.approx_zero_ulps(4))
    {
        return;
    }

    for cluster in clusters {
        if is_word_separator_characters(cluster.codepoint) {
            if let Some(span) = chunk_span_at(chunk, cluster.byte_idx) {
                // Technically, word spacing 'should be applied half on each
                // side of the character', but it doesn't affect us in any way,
                // so we are ignoring this.
                cluster.advance += span.word_spacing;

                // After word spacing, `advance` can be negative.
            }
        }
    }
}

fn form_glyph_clusters(glyphs: &[Glyph], text: &str, font_size: f32) -> GlyphCluster {
    debug_assert!(!glyphs.is_empty());

    let mut x = 0.0;
    let mut width = 0.0;
    let mut advance = 0.0;

    let mut positioned_glyphs = vec![];

    for glyph in glyphs {
        let sx = glyph.font.scale(font_size);

        // Apply offset.
        //
        // The first glyph in the cluster will have an offset from 0x0,
        // but the later one will have an offset from the "current position".
        // So we have to keep an advance.
        // TODO: should be done only inside a single text span
        let ts = Transform::from_translate(x + glyph.dx, -glyph.dy);

        positioned_glyphs.push(PositionedGlyph {
            glyph_ts: ts,
            // Will be set later.
            cluster_ts: Transform::default(),
            // Will be set later.
            span_ts: Transform::default(),
            units_per_em: glyph.font.units_per_em.get(),
            font_size,
            font: glyph.font.key,
            text: glyph.text.clone(),
            id: glyph.id,
            cluster_byte: glyphs[0].byte_idx.value(),
            // Set with the cluster's transform.
            cluster_advance: 0.0,
        });

        x += glyph.width;

        let glyph_width = glyph.width * sx;
        advance += glyph_width;
        if glyph_width > width {
            width = glyph_width;
        }
    }

    let byte_idx = glyphs[0].byte_idx;
    let font = glyphs[0].font.clone();
    GlyphCluster {
        byte_idx,
        codepoint: byte_idx.char_from(text),
        width,
        advance,
        text_length_spacing: 0.0,
        ascent: font.ascent(font_size),
        descent: font.descent(font_size),
        has_relative_shift: false,
        transform: Transform::default(),
        path_transform: Transform::default(),
        glyphs: positioned_glyphs,
        visible: true,
    }
}

#[inline(never)]
fn resolve_font(
    key: FontKey,
    variations: &[crate::FontVariation],
    resolver: &dyn FontResolver,
    fonts: &mut FontCache,
) -> Option<ResolvedFont> {
    let font = &fonts
        .load(key, resolver)?
        .instance(variations.iter().copied())
        .font;
    let metrics = font.metrics();

    // Reject fonts with an out-of-range unitsPerEm, like `ttf-parser` did.
    if !(16..=16384).contains(&metrics.raw_units_per_em) {
        return None;
    }
    let units_per_em = NonZeroU16::new(metrics.raw_units_per_em)?;

    let line = metrics.h_line().unwrap_or_default();
    let ascent = line.ascender.to_f32();
    let descent = line.descender.to_f32();

    let x_height = metrics
        .x_height
        .map(|x| x.to_f32())
        .filter(|x| *x > 0.0)
        .and_then(|x| u16::try_from(x.round() as i32).ok())
        .and_then(NonZeroU16::new);
    let x_height = match x_height {
        Some(height) => height,
        None => {
            // If not set - fallback to height * 45%.
            // 45% is what Firefox uses.
            u16::try_from(((ascent - descent) * 0.45).round() as i32)
                .ok()
                .and_then(NonZeroU16::new)?
        }
    };

    let style_metrics = font.style_metrics();

    let line_through_position = match style_metrics.strike_through {
        Some(metrics) => metrics.position.to_f32().round() as i16,
        None => x_height.get() as i16 / 2,
    };

    let (underline_position, underline_thickness) = match style_metrics.underline {
        Some(metrics) => {
            let thickness = u16::try_from(metrics.thickness.to_f32().round() as i32)
                .ok()
                .and_then(NonZeroU16::new)
                .unwrap_or_else(|| NonZeroU16::new(units_per_em.get() / 12).unwrap());

            (metrics.position.to_f32().round() as i16, thickness)
        }
        None => (
            -(units_per_em.get() as i16) / 9,
            NonZeroU16::new(units_per_em.get() / 12).unwrap(),
        ),
    };

    // The defaults from CSS Inline 3: one fifth of the font size for `sub`, one third for `super`.
    let subscript_offset = match style_metrics.subscript {
        Some(metrics) => metrics.y_offset.to_f32().round() as i16,
        None => (units_per_em.get() as f32 / 5.0).round() as i16,
    };
    let superscript_offset = match style_metrics.superscript {
        Some(metrics) => metrics.y_offset.to_f32().round() as i16,
        None => (units_per_em.get() as f32 / 3.0).round() as i16,
    };

    Some(ResolvedFont {
        key,
        units_per_em,
        ascent: ascent.round() as i16,
        descent: descent.round() as i16,
        x_height,
        underline_position,
        underline_thickness,
        line_through_position,
        subscript_offset,
        superscript_offset,
    })
}

/// The byte offsets in a chunk's text where the shaping font changes (Oxtrope patch): a span
/// boundary between two spans that differ in their face, its variations, size, small caps, kerning
/// or optical sizing (or a span and text outside any span). Each same-font segment is shaped apart,
/// with the text around it in its bidi run as context (joining), so no pair across two fonts gets a
/// kerning or a contextual substitution of either font; the chunk stays one text for bidi.
fn font_breaks(chunk: &TextChunk, fonts: &FontCache) -> Vec<usize> {
    type Shaping<'a> = (
        Option<FontKey>,
        &'a [crate::FontVariation],
        f32,
        bool,
        bool,
        crate::FontOpticalSizing,
    );
    let shaping = |byte: usize| -> Option<Shaping<'_>> {
        let span = chunk_span_at(chunk, ByteIndex::new(byte))?;
        Some((
            fonts.resolved.get(&span.font).map(|f| f.key),
            &span.font.variations,
            span.font_size.get(),
            span.small_caps,
            span.apply_kerning,
            span.font_optical_sizing,
        ))
    };
    let mut breaks: Vec<usize> = chunk
        .spans
        .iter()
        .flat_map(|s| [s.start, s.end])
        .filter(|b| *b > 0 && *b < chunk.text.len() && shaping(b - 1) != shaping(*b))
        .collect();
    breaks.sort_unstable();
    breaks.dedup();
    breaks
}

/// The breaks inside `range` (Oxtrope patch).
fn breaks_inside<'a>(breaks: &'a [usize], range: &std::ops::Range<usize>) -> &'a [usize] {
    let from = breaks.partition_point(|b| *b <= range.start);
    let to = breaks.partition_point(|b| *b < range.end);
    &breaks[from..to.max(from)]
}

/// The breaks inside `range`, as offsets from its start (Oxtrope patch).
fn breaks_in(breaks: &[usize], range: std::ops::Range<usize>) -> Vec<usize> {
    let inside = breaks_inside(breaks, &range).iter();
    inside.map(|b| b - range.start).collect()
}

/// The bidi embedding level of each byte of `text` (Oxtrope patch), with `level` (else LTR) as
/// the paragraph level, as [`shape_text_with_font`] resolves it.
fn bidi_levels(text: &str, level: Option<unicode_bidi::Level>) -> Vec<unicode_bidi::Level> {
    unicode_bidi::BidiInfo::new(text, Some(level.unwrap_or_else(unicode_bidi::Level::ltr))).levels
}

/// The glyphs of the bytes `range` of `text` (Oxtrope patch): those of `whole` (the whole text
/// shaped with one font, in visual order; `order`: its [`ByteOrder`]) whose clusters start in `range` when `range` begins and
/// ends on cluster boundaries of `whole`; otherwise `reshape` of the bytes alone, moved to `range`.
fn slice_glyphs(
    text: &str,
    range: std::ops::Range<usize>,
    whole: &[Glyph],
    order: &ByteOrder,
    reshape: impl FnOnce(&str) -> Vec<Glyph>,
) -> Vec<Glyph> {
    if order.starts(range.start) && (range.end == text.len() || order.starts(range.end)) {
        let glyphs = order.visual(range).into_iter();
        return glyphs.map(|i| whole[i].clone()).collect();
    }
    reshape(&text[range.clone()])
        .into_iter()
        .map(|mut g| {
            g.byte_idx = ByteIndex::new(g.byte_idx.value() + range.start);
            g
        })
        .collect()
}

thread_local! {
    static SHAPE_TEXT_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Oxtrope patch, for tests: how many times this thread ran [`shape_text`] (each a text shaped
/// in one span font, with its fallback).
#[doc(hidden)]
pub fn shape_text_calls() -> usize {
    SHAPE_TEXT_CALLS.with(std::cell::Cell::get)
}

/// Shaping steps per font unit (Oxtrope patch): `harfrust` returns whole steps.
const SUBUNITS: i32 = 64;

/// Text shaping with font fallback.
///
/// Oxtrope patch: the fallback is per grapheme cluster (CSS Fonts 4 §5.4, cluster matching).
/// A cluster with a glyph the span's font lacks is drawn from the first fallback font that has a
/// glyph for every codepoint of the cluster, otherwise from the first font (the span's included)
/// that has its base character. Only those clusters are replaced; consecutive clusters drawn from
/// the same fallback font are shaped together. The text is shaped apart at `breaks` (byte offsets,
/// [`font_breaks`]).
pub(crate) fn shape_text(
    text: &str,
    font: Arc<ResolvedFont>,
    small_caps: bool,
    apply_kerning: bool,
    span_font: &Font,
    font_size: f32,
    font_optical_sizing: crate::FontOpticalSizing,
    level: Option<unicode_bidi::Level>,
    breaks: &[usize],
    resolver: &dyn FontResolver,
    fonts: &mut FontCache,
) -> Vec<Glyph> {
    SHAPE_TEXT_CALLS.with(|c| c.set(c.get() + 1));
    let variations = &span_font.variations;
    let shaping_variations: Vec<crate::FontVariation> =
        with_optical_sizing(variations, font_optical_sizing, font_size).collect();
    let shape_at = |text: &str,
                    font: Arc<ResolvedFont>,
                    level: Option<unicode_bidi::Level>,
                    breaks: &[usize],
                    fonts: &mut FontCache| {
        shape_text_with_font(
            text,
            font,
            small_caps,
            apply_kerning,
            shaping_variations.iter().copied(),
            font_size,
            level,
            breaks,
            fonts,
        )
        .unwrap_or_default()
    };
    // A cluster shaped alone, to see whether a font covers it.
    let shape = |text: &str, font: Arc<ResolvedFont>, fonts: &mut FontCache| {
        shape_at(text, font, None, &[], fonts)
    };
    let covered = |glyphs: &[Glyph]| !glyphs.is_empty() && glyphs.iter().all(|g| !g.is_missing());

    let mut glyphs = shape_at(text, font.clone(), level, breaks, fonts);

    // Clusters in glyph order: (glyph range, byte range).
    let order = ByteOrder::new(glyphs.iter().map(|g| g.byte_idx));
    let clusters: Vec<(std::ops::Range<usize>, std::ops::Range<usize>)> =
        GlyphClusters::new(&glyphs)
            .map(|(range, idx)| (range, idx.value()..order.end_of(idx.value(), text.len())))
            .collect();

    // The font of each cluster that has a missing glyph (`None`: keep the span's font).
    let mut resolved: HashMap<FontKey, Arc<ResolvedFont>> = HashMap::new();
    let mut decided: HashMap<String, Option<FontKey>> = HashMap::new();
    let mut faces: Vec<Option<FontKey>> = Vec::with_capacity(clusters.len());
    for (range, bytes) in &clusters {
        if !glyphs[range.clone()].iter().any(|g| g.is_missing()) {
            faces.push(None);
            continue;
        }
        let cluster = &text[bytes.clone()];
        if let Some(face) = decided.get(cluster) {
            faces.push(*face);
            continue;
        }
        let Some(base) = cluster.chars().next() else {
            faces.push(None);
            continue;
        };
        let base_text = &cluster[..base.len_utf8()];
        let mut base_face = covered(&shape(base_text, font.clone(), fonts)).then_some(font.key);
        let mut chosen = None;
        let mut tried = vec![font.key];
        // A bound on the fonts tried per cluster, for resolvers that offer many.
        while tried.len() <= 32 {
            let Some(key) = resolver
                .select_fallback(base, span_font, &tried)
                .filter(|key| !tried.contains(key))
            else {
                break;
            };
            tried.push(key);
            let candidate = match resolved.get(&key) {
                Some(f) => f.clone(),
                None => match resolve_font(key, variations, resolver, fonts) {
                    Some(f) => {
                        let f = Arc::new(f);
                        resolved.insert(key, f.clone());
                        f
                    }
                    None => continue,
                },
            };
            if covered(&shape(cluster, candidate.clone(), fonts)) {
                chosen = Some(key);
                break;
            }
            if base_face.is_none() && covered(&shape(base_text, candidate, fonts)) {
                base_face = Some(key);
            }
        }
        let face = chosen.or(base_face).filter(|key| *key != font.key);
        decided.insert(cluster.to_string(), face);
        faces.push(face);
    }

    if faces.iter().any(Option::is_some) {
        let levels = bidi_levels(text, level);
        // Runs of consecutive clusters (in glyph order, adjacent in the text) of one face (`None`:
        // the span's).
        let mut runs: Vec<(Option<FontKey>, std::ops::Range<usize>)> = Vec::new();
        let mut i = 0;
        while i < clusters.len() {
            let face = faces[i];
            let mut bytes = clusters[i].1.clone();
            i += 1;
            while i < clusters.len() && faces[i] == face {
                let next = &clusters[i].1;
                if next.start == bytes.end {
                    bytes.end = next.end;
                } else if next.end == bytes.start {
                    bytes.start = next.start;
                } else {
                    break;
                }
                i += 1;
            }
            runs.push((face, bytes));
        }
        // Oxtrope patch: each face shapes the whole text once, broken at the font changes and at
        // every run's bounds with the rest of its bidi run as context (joining), so a run keeps its
        // bidi level and joining but no kerning pair or substitution crosses into or out of a
        // fallback face; a run whose bytes are not whole clusters there is shaped alone.
        let mut cuts: Vec<usize> = breaks.to_vec();
        cuts.extend(
            runs.iter()
                .flat_map(|(_, b)| [b.start, b.end])
                .filter(|b| *b > 0 && *b < text.len()),
        );
        cuts.sort_unstable();
        cuts.dedup();
        let mut whole: HashMap<Option<FontKey>, (Vec<Glyph>, ByteOrder)> = HashMap::new();
        let mut out = Vec::with_capacity(glyphs.len());
        for (face, bytes) in runs {
            let run_font = face.map_or_else(|| font.clone(), |key| resolved[&key].clone());
            if !whole.contains_key(&face) {
                let shaped = shape_at(text, run_font.clone(), level, &cuts, fonts);
                let order = ByteOrder::new(shaped.iter().map(|g| g.byte_idx));
                whole.insert(face, (shaped, order));
            }
            let run_level = levels.get(bytes.start).copied();
            let run_breaks = breaks_in(&cuts, bytes.clone());
            let (whole, order) = &whole[&face];
            out.extend(slice_glyphs(text, bytes, whole, order, |sub| {
                shape_at(sub, run_font, run_level, &run_breaks, fonts)
            }));
        }
        glyphs = out;
    }

    // Warn about missing glyphs.
    for glyph in &glyphs {
        if glyph.is_missing() {
            let c = glyph.byte_idx.char_from(text);
            // TODO: print a full grapheme
            log::warn!(
                "No fonts with a {}/U+{:X} character were found.",
                c,
                c as u32
            );
        }
    }

    glyphs
}

/// Converts a text into a list of glyph IDs.
///
/// This function will do the BIDI reordering and text shaping.
///
/// Oxtrope patch: shaped at [`SUBUNITS`] steps per font unit, so advances and offsets of a
/// variable font instance keep their fraction of a unit, and with the font size as the point size of
/// the AAT `trak` table (px read as points). A bidi run is shaped in pieces split at `breaks` (byte
/// offsets in `text`, [`font_breaks`]), each with the rest of its run as pre- and post-context.
fn shape_text_with_font(
    text: &str,
    font: Arc<ResolvedFont>,
    small_caps: bool,
    apply_kerning: bool,
    variations: impl IntoIterator<Item = crate::FontVariation>,
    font_size: f32,
    level: Option<unicode_bidi::Level>,
    breaks: &[usize],
    fonts: &mut FontCache,
) -> Option<Vec<Glyph>> {
    use harfrust::{Buffer, Feature, ShapePlan, ShapePlanKey, ShaperFont, Tag};

    let FontInstance {
        font: hr_font,
        plans,
        ..
    } = fonts.get(font.key)?.instance(variations);

    // Oxtrope patch: in a face without `GDEF`, combining marks get no advance ([`zero_marks`]).
    let no_gdef = {
        use skrifa::raw::TableProvider;
        hr_font.tables().gdef().is_err()
    };

    // Oxtrope patch: the paragraph level of a run shaped apart from its text is the run's level.
    let bidi_info =
        unicode_bidi::BidiInfo::new(text, Some(level.unwrap_or_else(unicode_bidi::Level::ltr)));
    let paragraph = &bidi_info.paragraphs[0];
    let line = paragraph.range.clone();

    let mut glyphs = Vec::new();

    let shaper =
        ShaperFont::new(hr_font).with_scale(i32::from(font.units_per_em.get()) * SUBUNITS);

    let mut features = Vec::new();
    if small_caps {
        features.push(Feature::new(Tag::new(b"smcp"), 1, ..));
    }
    if !apply_kerning {
        features.push(Feature::new(Tag::new(b"kern"), 0, ..));
    }

    let (levels, runs) = bidi_info.visual_runs(paragraph, line);
    for bidi_run in runs.iter() {
        if bidi_run.is_empty() {
            continue;
        }
        let ltr = levels[bidi_run.start].is_ltr();
        // Oxtrope patch: the run's pieces between breaks, in visual order.
        let mut cuts = vec![bidi_run.start];
        cuts.extend_from_slice(breaks_inside(breaks, bidi_run));
        cuts.push(bidi_run.end);
        let mut pieces: Vec<std::ops::Range<usize>> = cuts.windows(2).map(|w| w[0]..w[1]).collect();
        if !ltr {
            pieces.reverse();
        }
        for run in pieces {
            let sub_text = &text[run.clone()];
            if sub_text.is_empty() {
                continue;
            }

            let direction = if ltr {
                harfrust::Direction::LeftToRight
            } else {
                harfrust::Direction::RightToLeft
            };

            let mut buffer = Buffer::new();
            buffer.push_str(sub_text);
            buffer.set_direction(direction);
            if run.start > bidi_run.start {
                buffer.set_pre_context(&text[bidi_run.start..run.start]);
            }
            if run.end < bidi_run.end {
                buffer.set_post_context(&text[run.end..bidi_run.end]);
            }

            // TODO: explicitly set language?
            buffer.guess_segment_properties();

            let key = ShapePlanKey::new(hr_font, buffer.script(), direction)
                .language(buffer.language())
                .features(&features);
            let plan = match plans.iter().position(|plan| key.matches(plan)) {
                Some(index) => &plans[index],
                None => {
                    plans.push(ShapePlan::new(
                        hr_font,
                        direction,
                        buffer.script(),
                        buffer.language(),
                        &features,
                    ));
                    plans.last()?
                }
            };

            harfrust::shape(
                &shaper,
                &mut buffer,
                ShapeOptions::new()
                    .features(&features)
                    .plan(Some(plan))
                    .point_size(Some(font_size)),
            )
            .ok()?;

            let positions = buffer.glyph_positions();
            let infos = buffer.glyph_infos();
            let run_first = glyphs.len();

            for i in 0..buffer.len() {
                let pos = positions[i];
                let info = infos[i];
                let idx = run.start + info.cluster as usize;

                let start = info.cluster as usize;

                let end = if ltr {
                    i.checked_add(1)
                } else {
                    i.checked_sub(1)
                }
                .and_then(|last| infos.get(last))
                .map_or(sub_text.len(), |info| info.cluster as usize);

                glyphs.push(Glyph {
                    byte_idx: ByteIndex::new(idx),
                    text: sub_text[start..end].to_string(),
                    id: GlyphId(info.glyph_id),
                    dx: pos.x_offset as f32 / SUBUNITS as f32,
                    dy: pos.y_offset as f32 / SUBUNITS as f32,
                    width: pos.x_advance as f32 / SUBUNITS as f32,
                    font: font.clone(),
                });
            }

            if no_gdef {
                zero_marks(&mut glyphs[run_first..], text, run.clone(), ltr);
            }
        }
    }

    Some(glyphs)
}

/// Oxtrope patch: in a face without a `GDEF` table, a glyph of a combining mark (Unicode general
/// category Mn) gets no advance; its offset moves back by the advance it had, so it stays where it
/// was drawn relative to the glyph before it. A glyph is a mark's when its cluster has one glyph
/// per character (no ligature or decomposition), matched in logical order; a mark alone is its own cluster.
fn zero_marks(glyphs: &mut [Glyph], text: &str, run: std::ops::Range<usize>, ltr: bool) {
    let order = ByteOrder::new(glyphs.iter().map(|g| g.byte_idx));
    let mut i = 0;
    while i < glyphs.len() {
        let start = glyphs[i].byte_idx.value();
        let mut j = i;
        while j < glyphs.len() && glyphs[j].byte_idx.value() == start {
            j += 1;
        }
        let end = order.end_of(start, run.end);
        let chars: Vec<char> = text.get(start..end).unwrap_or("").chars().collect();
        if chars.len() == j - i {
            for (k, glyph) in glyphs[i..j].iter_mut().enumerate() {
                let c = if ltr { chars[k] } else { chars[chars.len() - 1 - k] };
                if is_nonspacing_mark(c) && glyph.width != 0.0 {
                    glyph.dx -= glyph.width;
                    glyph.width = 0.0;
                }
            }
        }
        i = j;
    }
}

/// Unicode general category Mn (Oxtrope patch), from the `unicode-bidi` data: the characters of
/// bidi class NSM (Mn and Me) less the enclosing marks (Me), plus the Mn characters of another bidi
/// class (Unicode 16.0, the version of `unicode-bidi` 0.3.18; both lists checked against the UCD
/// 16.0.0 `DerivedGeneralCategory.txt` and `DerivedBidiClass.txt`).
fn is_nonspacing_mark(c: char) -> bool {
    const ENCLOSING: &[u32] = &[
        0x0488, 0x0489, 0x1ABE, 0x20DD, 0x20DE, 0x20DF, 0x20E0, 0x20E2, 0x20E3, 0x20E4, 0xA670,
        0xA671, 0xA672,
    ];
    const OTHER_BIDI: &[u32] = &[0x0CBF, 0x0CC6, 0x11A07, 0x11A08, 0x11C3F];
    let u = c as u32;
    (unicode_bidi::bidi_class(c) == unicode_bidi::BidiClass::NSM && !ENCLOSING.contains(&u))
        || OTHER_BIDI.contains(&u)
}

/// An iterator over glyph clusters.
///
/// Input:  0 2 2 2 3 4 4 5 5
/// Result: 0 1     4 5   7
pub(crate) struct GlyphClusters<'a> {
    data: &'a [Glyph],
    idx: usize,
}

impl<'a> GlyphClusters<'a> {
    pub(crate) fn new(data: &'a [Glyph]) -> Self {
        GlyphClusters { data, idx: 0 }
    }
}

impl Iterator for GlyphClusters<'_> {
    type Item = (std::ops::Range<usize>, ByteIndex);

    fn next(&mut self) -> Option<Self::Item> {
        if self.idx == self.data.len() {
            return None;
        }

        let start = self.idx;
        let cluster = self.data[self.idx].byte_idx;
        for g in &self.data[self.idx..] {
            if g.byte_idx != cluster {
                break;
            }

            self.idx += 1;
        }

        Some((start..self.idx, cluster))
    }
}

/// Checks that selected script supports letter spacing.
///
/// [In the CSS spec](https://www.w3.org/TR/css-text-3/#cursive-tracking).
///
/// The list itself is from: https://github.com/harfbuzz/harfbuzz/issues/64
pub(crate) fn script_supports_letter_spacing(script: unicode_script::Script) -> bool {
    use unicode_script::Script;

    !matches!(
        script,
        Script::Arabic
            | Script::Syriac
            | Script::Nko
            | Script::Manichaean
            | Script::Psalter_Pahlavi
            | Script::Mandaic
            | Script::Mongolian
            | Script::Phags_Pa
            | Script::Devanagari
            | Script::Bengali
            | Script::Gurmukhi
            | Script::Modi
            | Script::Sharada
            | Script::Syloti_Nagri
            | Script::Tirhuta
            | Script::Ogham
    )
}

/// A glyph.
///
/// Basically, a glyph ID and it's metrics.
#[derive(Clone)]
pub(crate) struct Glyph {
    /// The glyph ID in the font.
    pub(crate) id: GlyphId,

    /// Position in bytes in the original string.
    ///
    /// We use it to match a glyph with a character in the text chunk and therefore with the style.
    pub(crate) byte_idx: ByteIndex,

    /// The text from the original string that corresponds to that glyph.
    pub(crate) text: String,

    /// The glyph offset in font units (fractional, Oxtrope patch).
    pub(crate) dx: f32,

    /// The glyph offset in font units (fractional, Oxtrope patch).
    pub(crate) dy: f32,

    /// The glyph width / X-advance in font units (fractional, Oxtrope patch).
    pub(crate) width: f32,

    /// Reference to the source font.
    ///
    /// Each glyph can have it's own source font.
    pub(crate) font: Arc<ResolvedFont>,
}

impl Glyph {
    fn is_missing(&self) -> bool {
        self.id.0 == 0
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct ResolvedFont {
    pub(crate) key: FontKey,

    units_per_em: NonZeroU16,

    // All values below are in font units.
    ascent: i16,
    descent: i16,
    x_height: NonZeroU16,

    underline_position: i16,
    underline_thickness: NonZeroU16,

    // line-through thickness should be the the same as underline thickness
    // according to the TrueType spec:
    // https://docs.microsoft.com/en-us/typography/opentype/spec/os2#ystrikeoutsize
    line_through_position: i16,

    subscript_offset: i16,
    superscript_offset: i16,
}

pub(crate) fn chunk_span_at(chunk: &TextChunk, byte_offset: ByteIndex) -> Option<&TextSpan> {
    // Oxtrope patch: a binary search, the spans follow one another.
    let after = chunk.spans.partition_point(|s| s.end <= byte_offset.value());
    let span = chunk.spans.get(after)?;
    span_contains(span, byte_offset).then_some(span)
}

pub(crate) fn span_contains(span: &TextSpan, byte_offset: ByteIndex) -> bool {
    byte_offset.value() >= span.start && byte_offset.value() < span.end
}

/// Checks that the selected character is a word separator.
///
/// According to: https://www.w3.org/TR/css-text-3/#word-separator
pub(crate) fn is_word_separator_characters(c: char) -> bool {
    matches!(
        c as u32,
        0x0020 | 0x00A0 | 0x1361 | 0x010100 | 0x010101 | 0x01039F | 0x01091F
    )
}

impl ResolvedFont {
    #[inline]
    pub(crate) fn scale(&self, font_size: f32) -> f32 {
        font_size / self.units_per_em.get() as f32
    }

    #[inline]
    pub(crate) fn ascent(&self, font_size: f32) -> f32 {
        self.ascent as f32 * self.scale(font_size)
    }

    #[inline]
    pub(crate) fn descent(&self, font_size: f32) -> f32 {
        self.descent as f32 * self.scale(font_size)
    }

    #[inline]
    pub(crate) fn height(&self, font_size: f32) -> f32 {
        self.ascent(font_size) - self.descent(font_size)
    }

    #[inline]
    pub(crate) fn x_height(&self, font_size: f32) -> f32 {
        self.x_height.get() as f32 * self.scale(font_size)
    }

    #[inline]
    pub(crate) fn underline_position(&self, font_size: f32) -> f32 {
        self.underline_position as f32 * self.scale(font_size)
    }

    #[inline]
    fn underline_thickness(&self, font_size: f32) -> f32 {
        self.underline_thickness.get() as f32 * self.scale(font_size)
    }

    #[inline]
    pub(crate) fn line_through_position(&self, font_size: f32) -> f32 {
        self.line_through_position as f32 * self.scale(font_size)
    }

    #[inline]
    fn subscript_offset(&self, font_size: f32) -> f32 {
        self.subscript_offset as f32 * self.scale(font_size)
    }

    #[inline]
    fn superscript_offset(&self, font_size: f32) -> f32 {
        self.superscript_offset as f32 * self.scale(font_size)
    }

    fn dominant_baseline_shift(&self, baseline: DominantBaseline, font_size: f32) -> f32 {
        let alignment = match baseline {
            DominantBaseline::Auto => AlignmentBaseline::Auto,
            DominantBaseline::UseScript => AlignmentBaseline::Auto, // unsupported
            DominantBaseline::NoChange => AlignmentBaseline::Auto,  // already resolved
            DominantBaseline::ResetSize => AlignmentBaseline::Auto, // unsupported
            DominantBaseline::Ideographic => AlignmentBaseline::Ideographic,
            DominantBaseline::Alphabetic => AlignmentBaseline::Alphabetic,
            DominantBaseline::Hanging => AlignmentBaseline::Hanging,
            DominantBaseline::Mathematical => AlignmentBaseline::Mathematical,
            DominantBaseline::Central => AlignmentBaseline::Central,
            DominantBaseline::Middle => AlignmentBaseline::Middle,
            DominantBaseline::TextAfterEdge => AlignmentBaseline::TextAfterEdge,
            DominantBaseline::TextBeforeEdge => AlignmentBaseline::TextBeforeEdge,
        };

        self.alignment_baseline_shift(alignment, font_size)
    }

    // The `alignment-baseline` property is a mess.
    //
    // The SVG 1.1 spec (https://www.w3.org/TR/SVG11/text.html#BaselineAlignmentProperties)
    // goes on and on about what this property suppose to do, but doesn't actually explain
    // how it should be implemented. It's just a very verbose overview.
    //
    // As of Nov 2022, only Chrome and Safari support `alignment-baseline`. Firefox isn't.
    // Same goes for basically every SVG library in existence.
    // Meaning we have no idea how exactly it should be implemented.
    //
    // And even Chrome and Safari cannot agree on how to handle `baseline`, `after-edge`,
    // `text-after-edge` and `ideographic` variants. Producing vastly different output.
    //
    // As per spec, a proper implementation should get baseline values from the font itself,
    // using `BASE` and `bsln` TrueType tables. If those tables are not present,
    // we have to synthesize them (https://drafts.csswg.org/css-inline/#baseline-synthesis-fonts).
    // And in the worst case scenario simply fallback to hardcoded values.
    //
    // Also, most fonts do not provide `BASE` and `bsln` tables to begin with.
    //
    // Again, as of Nov 2022, Chrome does only the latter:
    // https://github.com/chromium/chromium/blob/main/third_party/blink/renderer/platform/fonts/font_metrics.cc#L153
    //
    // Since baseline TrueType tables parsing and baseline synthesis are pretty hard,
    // we do what Chrome does - use hardcoded values. And it seems like Safari does the same.
    //
    //
    // But that's not all! SVG 2 and CSS Inline Layout 3 did a baseline handling overhaul,
    // and it's far more complex now. Not sure if anyone actually supports it.
    fn alignment_baseline_shift(&self, alignment: AlignmentBaseline, font_size: f32) -> f32 {
        match alignment {
            AlignmentBaseline::Auto => 0.0,
            AlignmentBaseline::Baseline => 0.0,
            AlignmentBaseline::BeforeEdge | AlignmentBaseline::TextBeforeEdge => {
                self.ascent(font_size)
            }
            AlignmentBaseline::Middle => self.x_height(font_size) * 0.5,
            AlignmentBaseline::Central => self.ascent(font_size) - self.height(font_size) * 0.5,
            AlignmentBaseline::AfterEdge | AlignmentBaseline::TextAfterEdge => {
                self.descent(font_size)
            }
            AlignmentBaseline::Ideographic => self.descent(font_size),
            AlignmentBaseline::Alphabetic => 0.0,
            AlignmentBaseline::Hanging => self.ascent(font_size) * 0.8,
            AlignmentBaseline::Mathematical => self.ascent(font_size) * 0.5,
        }
    }
}

pub(crate) type FontsCache = HashMap<Font, Arc<ResolvedFont>>;

/// A read-only text index in bytes.
///
/// Guarantee to be on a char boundary and in text bounds.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) struct ByteIndex(usize);

impl ByteIndex {
    fn new(i: usize) -> Self {
        ByteIndex(i)
    }

    pub(crate) fn value(&self) -> usize {
        self.0
    }

    /// Converts byte position into a character.
    pub(crate) fn char_from(&self, text: &str) -> char {
        text[self.0..].chars().next().unwrap()
    }
}
