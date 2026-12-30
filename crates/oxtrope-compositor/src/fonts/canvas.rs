//! The canvas side of the one font matcher (`resolve_font`): a `ctx.font` value and the text a draw
//! uses resolve, through the same `FontLibrary` the rasterizer uses, to the face file and index of
//! each face of the chain and the fallback list, the first face's clamped weight, the face that
//! draws each codepoint the first face lacks, and the issues to report. Canvas text lays out through
//! the same library (`canvas_text`); JS does no matching of its own.

use std::path::PathBuf;

use super::css::{parse_font, serialize_font};
use super::library::{FontLibrary, StyleAxis, ignorable};
use super::matching::{Request, Style};
use super::report::{FontIssue, issues};

/// One face to draw: its file and its index in that file (a collection holds several).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FaceFile {
    pub path: PathBuf,
    pub index: u32,
}

/// A `ctx.font` value resolved for one text.
#[derive(Debug, Clone, PartialEq)]
pub struct CanvasFont {
    /// Oxtrope's serialization of the value (`css::serialize_font`), what the canvas `font` getter
    /// returns.
    pub serialized: String,
    pub style: Style,
    pub size_px: f32,
    /// The first face's clamped weight.
    pub weight: f32,
    /// The first face is drawn as the instance of its `ital` axis, `'ital' 1`
    /// (`FontLibrary::ital_instance`).
    pub ital: bool,
    /// The first face is drawn as the oblique instance of its `slnt` axis (also on a face with an
    /// `ital` axis), `'slnt' <value>` (`FontLibrary::slnt_instance`).
    pub slnt: Option<f32>,
    /// The first face's OS/2 `sxHeight` and `sCapHeight` in px at `size_px` (the CSS `ex` and `cap`
    /// units of the canvas spacing styles); `None` for a face without them (an OS/2 table before
    /// version 2, none, or a zero value).
    pub x_height: Option<f32>,
    pub cap_height: Option<f32>,
    /// The faces in fallback order: one per family of the chain that exists, then one per family
    /// of the fallback list; the first is the face of the chain (or of the list when no family of
    /// the chain exists).
    pub faces: Vec<FaceFile>,
    /// Each codepoint of the text the first face has no glyph for, with the index in `faces` of the
    /// first face that has one (each codepoint once, in text order; ones no face has are issues).
    pub fallback: Vec<(char, usize)>,
    /// The issues of drawing the text: none for a text that draws nothing.
    pub issues: Vec<FontIssue>,
}

/// Resolves `css_font` for `text`; `None` if `css_font` is not a CSS `font` value (a canvas then
/// keeps its font, HTML). Canvas and `Text` draw every face as matched, so the issues are the same
/// for both.
pub fn resolve_canvas(lib: &FontLibrary, css_font: &str, text: &str) -> Option<CanvasFont> {
    let font = parse_font(css_font)?;
    let res = lib.resolve(
        &font.families,
        Request {
            style: font.style,
            weight: font.weight,
            stretch: font.stretch,
        },
    );
    let weight = res.faces.first().map_or(font.weight, |(_, m)| m.weight);
    let ital = res
        .faces
        .first()
        .is_some_and(|(id, m)| lib.ital_instance(*id, m));
    let slnt = res
        .faces
        .first()
        .and_then(|(id, m)| match lib.slnt_instance(*id, m) {
            Some(StyleAxis::Slnt(v)) => Some(v),
            _ => None,
        });
    // Each face with its file and its position in `res.faces` (its match and family).
    let ids: Vec<_> = res
        .faces
        .iter()
        .enumerate()
        .filter_map(|(k, (id, _))| lib.face_file(*id).map(|f| (*id, f, k)))
        .collect();
    let mut fallback: Vec<(char, usize)> = Vec::new();
    if let Some(((first, _, _), rest)) = ids.split_first() {
        for c in text.chars() {
            if ignorable(c) || fallback.iter().any(|(k, _)| *k == c) || lib.covers(*first, c) {
                continue;
            }
            if let Some(i) = rest.iter().position(|(id, _, _)| lib.covers(*id, c)) {
                fallback.push((c, i + 1));
            }
        }
    }
    // Resolved for `FinishReport.fonts`: the first face, which canvas draws or measures with
    // whatever the text, and the face of each codepoint it lacks.
    if let Some((first, _, _)) = ids.first() {
        lib.mark_resolved(*first);
    }
    for &(_, i) in &fallback {
        if let Some((id, _, _)) = ids.get(i) {
            lib.mark_resolved(*id);
        }
    }
    let draws = text.chars().any(|c| !ignorable(c));
    let (x_height, cap_height) = res
        .faces
        .first()
        .and_then(|(id, _)| {
            lib.with_font(*id, |f| {
                use skrifa::raw::TableProvider as _;
                let upem = f32::from(f.head().ok()?.units_per_em());
                let os2 = f.os2().ok()?;
                // Zero is the value of a font that does not give it (CSS Values 4: then the unit's
                // fallback).
                let px = |v: Option<i16>| {
                    v.filter(|v| *v > 0)
                        .map(|v| f32::from(v) * font.size_px / upem)
                };
                Some((px(os2.sx_height()), px(os2.s_cap_height())))
            })
        })
        .unwrap_or((None, None));
    let issues = if draws {
        issues(lib, &res, text)
    } else {
        Vec::new()
    };
    Some(CanvasFont {
        serialized: serialize_font(&font),
        style: font.style,
        size_px: font.size_px,
        weight,
        ital,
        slnt,
        x_height,
        cap_height,
        faces: ids
            .into_iter()
            .map(|(_, (path, index), _)| FaceFile { path, index })
            .collect(),
        fallback,
        issues,
    })
}
