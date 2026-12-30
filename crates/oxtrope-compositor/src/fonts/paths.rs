//! Text as outline paths (`text_paths`): the `<text>` a `Text` is drawn as, laid out by the patched
//! `usvg` as the rasterizer lays it out (the layer pre-pass, the session's fonts), and each glyph's
//! outline from the text cache (per face, glyph and variation coordinates) placed where `usvg`
//! places it (`PositionedGlyph::outline_transform`, the transform its flattening applies), as SVG
//! path data in the text's user space. The paths come per span (a run of glyphs with one fill), in
//! the order `usvg` draws them, so one `<path>` per span with its glyphs' data joined is the path
//! `usvg` draws for that span: the same points, written as the shortest decimals that read back as
//! the same `f32`.
//!
//! Oxtrope's choices for the path form: a fallback face's glyph is a path like any other (its own face,
//! instance and scale); a colour glyph (COLR, an `SVG ` document, a bitmap) is refused (code 2), since its
//! paints are not a path: SVG has no sweep gradient, the model's SVG has no blend mode (`style` is refused),
//! and a bitmap would be an `<image>` of its own; a `Text` has no decorations, so a span's decorations are
//! not read.

use std::sync::Arc;

use oxtrope_core::PipelineError;
use usvg::{Group, Node, tiny_skia_path};

use super::library::FontRegistry;

/// A span's paths: its fill (sRGB bytes and opacity, as `usvg` parsed them) and its glyphs with an
/// outline, in drawing order.
#[derive(Clone, Debug, PartialEq)]
pub struct PathSpan {
    pub fill: [u8; 3],
    pub opacity: f32,
    pub glyphs: Vec<PathGlyph>,
}

/// A glyph as a path: its id in its face, its outline as SVG path data in the text's user space
/// (px, y down), its cluster's UTF-16 range `[start, end)` in the text of its `<text>`'s first
/// chunk (the shaper's cluster: `end` is the next cluster's start in logical order, or the chunk's
/// end) and its origin on the baseline (`x`, `y`, user space).
#[derive(Clone, Debug, PartialEq)]
pub struct PathGlyph {
    pub id: u32,
    pub d: String,
    pub start: u32,
    pub end: u32,
    pub x: f32,
    pub y: f32,
}

/// The paths of every `<text>` of a document, span by span in drawing order.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct TextPaths {
    pub spans: Vec<PathSpan>,
}

impl TextPaths {
    /// The bytes it holds, for the text cache's bound: the vectors' capacities.
    pub fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.spans.capacity() * std::mem::size_of::<PathSpan>()
            + self
                .spans
                .iter()
                .map(|s| {
                    s.glyphs.capacity() * std::mem::size_of::<PathGlyph>()
                        + s.glyphs.iter().map(|g| g.d.capacity()).sum::<usize>()
                })
                .sum::<usize>()
    }
}

/// The code 2 refusal of a colour glyph in the path form.
fn colour_refusal(text: &str) -> PipelineError {
    PipelineError::usage(format!(
        "textPaths: the text {text:?} has a colour glyph (COLR, an SVG table document or a bitmap), whose paints are \
         no path: SVG has no sweep gradient, the scene's SVG has no blend mode and a bitmap would be an image of its \
         own; not supported yet, draw the text with a Text"
    ))
}

impl FontRegistry {
    /// `text_paths`: the outline paths of the `<text>` elements of `svg` (an SVG document, as a
    /// `Text` is drawn), cached by the document. The glyphs' clusters are ranges in the first chunk
    /// of their `<text>`, so `@oxtrope/2d` sends a document a line. A document that does not parse
    /// is code 1, a colour glyph code 2 ([`colour_refusal`]).
    pub fn text_paths(&mut self, svg: &str) -> Result<Arc<TextPaths>, PipelineError> {
        let mut key = Vec::with_capacity(1 + svg.len());
        key.push(super::cache::kind::PATHS);
        key.extend_from_slice(svg.as_bytes());
        if let Some(super::cache::Value::Paths(p)) = self.cache.get(&key) {
            return Ok(p);
        }
        let lib = self.library();
        let tree = crate::raster::text_tree(svg, "textPaths", &lib)?;
        let mut out = TextPaths::default();
        self.walk(&lib, tree.root(), &mut out)?;
        out.spans.shrink_to_fit();
        for s in &mut out.spans {
            s.glyphs.shrink_to_fit();
        }
        let out = Arc::new(out);
        self.cache
            .insert(key, super::cache::Value::Paths(Arc::clone(&out)));
        Ok(out)
    }

    fn walk(
        &mut self,
        lib: &Arc<super::FontLibrary>,
        group: &Group,
        out: &mut TextPaths,
    ) -> Result<(), PipelineError> {
        for node in group.children() {
            match node {
                Node::Group(g) => self.walk(lib, g, out)?,
                Node::Text(t) => {
                    // The UTF-16 offset of each byte of the first chunk's text and of its end, and
                    // the clusters' first bytes in logical order.
                    let chunk = t.chunks().first().map_or("", |c| c.text());
                    let mut offsets = Vec::with_capacity(chunk.len() + 1);
                    let mut at = 0u32;
                    for c in chunk.chars() {
                        offsets.extend(std::iter::repeat_n(at, c.len_utf8()));
                        at += u32::try_from(c.len_utf16()).unwrap_or(0);
                    }
                    offsets.push(at);
                    let mut starts: Vec<usize> = t
                        .layouted()
                        .iter()
                        .flat_map(|s| s.positioned_glyphs.iter().map(|g| g.cluster_byte()))
                        .collect();
                    starts.sort_unstable();
                    starts.dedup();
                    let utf16 = |byte: usize| offsets.get(byte).copied().unwrap_or(at);
                    let range = |byte: usize| {
                        let next = starts.partition_point(|b| *b <= byte);
                        (utf16(byte), starts.get(next).map_or(at, |b| utf16(*b)))
                    };
                    for span in t.layouted() {
                        let Some(fill) = span.fill.as_ref() else {
                            continue;
                        };
                        let usvg::Paint::Color(c) = fill.paint() else {
                            return Err(PipelineError::usage(
                                "textPaths: a text filled by a paint server has no path form here",
                            ));
                        };
                        let mut glyphs = Vec::new();
                        let mut faces: Vec<(u64, super::LineFace)> = Vec::new();
                        for g in &span.positioned_glyphs {
                            let key = g.font.0;
                            let face = if let Some((_, f)) = faces.iter().find(|(k, _)| *k == key) {
                                f.clone()
                            } else {
                                let f = super::runs::line_face(lib, span, key);
                                faces.push((key, f.clone()));
                                f
                            };
                            let id = g.id.0;
                            let Some(outline) = self.outline(&face, id) else {
                                continue;
                            };
                            if outline.color {
                                return Err(colour_refusal(&g.text));
                            }
                            let Some(path) = parse_d(&outline.d) else {
                                continue;
                            };
                            let ts = t.abs_transform().pre_concat(g.outline_transform());
                            if let Some(path) = path.transform(ts) {
                                let (start, end) = range(g.cluster_byte());
                                let origin = t.abs_transform().pre_concat(g.transform());
                                glyphs.push(PathGlyph {
                                    id,
                                    d: super::color::path_d(&path),
                                    start,
                                    end,
                                    x: origin.tx,
                                    y: origin.ty,
                                });
                            }
                        }
                        out.spans.push(PathSpan {
                            fill: [c.red, c.green, c.blue],
                            opacity: fill.opacity().get(),
                            glyphs,
                        });
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}

/// Reads back the path data `color::path_d` writes (`M`, `L`, `Q`, `C` and `Z`, absolute, each
/// command letter before its first number, the rest separated by spaces); `None` for empty data.
fn parse_d(d: &str) -> Option<tiny_skia_path::Path> {
    let mut words: Vec<&str> = Vec::new();
    for w in d.split(' ') {
        let (cmd, rest) = w.split_at(usize::from(w.starts_with(char::is_alphabetic)));
        words.extend([cmd, rest].into_iter().filter(|s| !s.is_empty()));
    }
    let mut b = tiny_skia_path::PathBuilder::new();
    let mut i = 0;
    let num = |i: &mut usize| -> Option<f32> {
        let v = words.get(*i)?.parse().ok();
        *i += 1;
        v
    };
    while i < words.len() {
        let cmd = words[i];
        i += 1;
        match cmd {
            "M" => {
                let (x, y) = (num(&mut i)?, num(&mut i)?);
                b.move_to(x, y);
            }
            "L" => {
                let (x, y) = (num(&mut i)?, num(&mut i)?);
                b.line_to(x, y);
            }
            "Q" => {
                let (x1, y1) = (num(&mut i)?, num(&mut i)?);
                let (x, y) = (num(&mut i)?, num(&mut i)?);
                b.quad_to(x1, y1, x, y);
            }
            "C" => {
                let (x1, y1) = (num(&mut i)?, num(&mut i)?);
                let (x2, y2) = (num(&mut i)?, num(&mut i)?);
                let (x, y) = (num(&mut i)?, num(&mut i)?);
                b.cubic_to(x1, y1, x2, y2, x, y);
            }
            "Z" => b.close(),
            _ => return None,
        }
    }
    b.finish()
}

#[cfg(test)]
#[path = "paths_tests.rs"]
mod tests;
