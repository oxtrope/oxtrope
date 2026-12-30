//! Oxtrope's font selection inside `usvg` text layout: the `FontResolver` over the session's
//! `FontLibrary`. `select_font` gives the first face of the chain (or of the fallback list when no
//! family of the chain exists); `select_fallback` walks the same candidates per codepoint. No face
//! is synthesized: `usvg` draws the selected face as it is.

use std::sync::Arc;

use usvg::{Font, FontData, FontFamily, FontKey, FontResolver, FontStretch, FontStyle};

use super::css::Family;
use super::library::{FontLibrary, Resolution};
use super::matching::{Request, Style};

/// The resolver for one parse; `usvg::Resolvers { font: &resolver, .. }`.
#[derive(Debug, Clone)]
pub struct LibraryResolver {
    lib: Arc<FontLibrary>,
}

impl LibraryResolver {
    pub fn new(lib: Arc<FontLibrary>) -> Self {
        Self { lib }
    }

    fn resolve(&self, font: &Font) -> Resolution {
        let (families, req) = request_of(font);
        self.lib.resolve(&families, req)
    }
}

/// The chain and the request of a `usvg` font. `usvg` knows five generic keywords; the other CSS
/// generic names (`system-ui`, `ui-monospace`, …) arrive as names and are read as generic here.
pub fn request_of(font: &Font) -> (Vec<Family>, Request) {
    let families = font
        .families()
        .iter()
        .map(|f| match f {
            FontFamily::Serif => Family::Generic("serif".into()),
            FontFamily::SansSerif => Family::Generic("sans-serif".into()),
            FontFamily::Cursive => Family::Generic("cursive".into()),
            FontFamily::Fantasy => Family::Generic("fantasy".into()),
            FontFamily::Monospace => Family::Generic("monospace".into()),
            FontFamily::Named(n) => match super::css::parse_families(n) {
                Some(mut parsed)
                    if parsed.len() == 1 && matches!(parsed[0], Family::Generic(_)) =>
                {
                    parsed.remove(0)
                }
                _ => Family::Named(n.clone()),
            },
        })
        .collect();
    let style = match font.style() {
        FontStyle::Normal => Style::Normal,
        FontStyle::Italic => Style::Italic,
        FontStyle::Oblique => Style::Oblique,
    };
    let stretch = match font.stretch() {
        FontStretch::UltraCondensed => 50.0,
        FontStretch::ExtraCondensed => 62.5,
        FontStretch::Condensed => 75.0,
        FontStretch::SemiCondensed => 87.5,
        FontStretch::Normal => 100.0,
        FontStretch::SemiExpanded => 112.5,
        FontStretch::Expanded => 125.0,
        FontStretch::ExtraExpanded => 150.0,
        FontStretch::UltraExpanded => 200.0,
    };
    let req = Request {
        style,
        weight: f32::from(font.weight()),
        stretch,
    };
    (families, req)
}

impl FontResolver for LibraryResolver {
    fn select_font(&self, font: &Font) -> Option<FontKey> {
        let res = self.resolve(font);
        let (id, _) = res.faces.first()?;
        self.lib.key(*id).map(FontKey)
    }

    /// The first candidate not yet used that has `c`. When none has it (the missing-glyph box), the
    /// next unused candidate still comes back: `usvg` ends the fallback for every later codepoint of
    /// the span on `None`, so the rest of the list must still be tried for them.
    fn select_fallback(&self, c: char, font: &Font, used: &[FontKey]) -> Option<FontKey> {
        let res = self.resolve(font);
        let unused: Vec<FontKey> = res
            .faces
            .iter()
            .filter_map(|(id, _)| self.lib.key(*id).map(FontKey))
            .filter(|k| !used.contains(k))
            .collect();
        unused
            .iter()
            .copied()
            .find(|k| self.lib.id(k.0).is_some_and(|id| self.lib.covers(id, c)))
            .or_else(|| unused.first().copied())
    }

    fn load(&self, key: FontKey) -> Option<FontData> {
        self.lib.face_data(self.lib.id(key.0)?)
    }
}
