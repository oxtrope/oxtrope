//! Fonts of the rasterizer (`register_font`, `measure_text`): one `fontdb` database per session, CSS
//! Fonts 4 matching with weight clamping, the generic family table and the fallback list, no
//! synthesis, and the fallback reports.
//!
//! Canvas text resolves through the same library (`canvas::resolve_canvas`, `resolve_font`). Every
//! SVG layer is parsed with `LibraryResolver` and reported through `report::svg_issues` by the
//! rasterizer (`crate::raster`), whose pre-pass writes the first face's clamped weight on every
//! `<text>` as `font-variation-settings` (`usvg` takes `font-weight` unclamped), with `'ital' 1` for
//! an `ital` axis instance (`FontLibrary::ital_instance`; canvas sets the same axis). `Text`
//! (`@oxtrope/2d`) is such a `<text>`; its issues are reported through `resolve_font` with the
//! `Text`'s element path. A `Text` with styled runs in several fonts is measured, its line boxes
//! resolved and its clusters queried through `runs`. Canvas text is laid out by the same engine
//! (`text`, `canvas_text`: glyphs, faces, outlines and `TextMetrics`), and every layout, font box
//! and outline lives in one byte-bounded cache per registry (`cache`), emptied at the Governor's
//! Soft level. A `Text` font's own variation axes (`css::parse_variations`) reach every layout with
//! it, and a `Text` turns into outline paths through `paths` (`text_paths`).

pub mod cache;
pub mod canvas;
pub mod color;
pub mod css;
pub mod library;
pub mod matching;
pub mod measure;
pub mod paths;
pub mod report;
pub mod resolver;
pub mod runs;
pub mod text;
pub mod woff;

#[cfg(test)]
mod tests;

pub use cache::{CacheStats, TEXT_CACHE_BYTES};
pub use canvas::{CanvasFont, FaceFile, resolve_canvas};
pub use library::{FALLBACK_LIST, FontFile, FontLibrary, FontRegistry, ResolvedFiles};
pub use paths::{PathGlyph, PathSpan, TextPaths};
pub use report::{FontIssue, FontWarnings, svg_issues};
pub use resolver::LibraryResolver;
pub use runs::{Line, LineCluster, LineFace, LineGlyph, Metrics, Run, font_metrics, text_line};
pub use text::{
    CanvasCluster, CanvasFace, CanvasGlyph, CanvasText, FontBox, Outline, TextMetrics, TextState,
};
