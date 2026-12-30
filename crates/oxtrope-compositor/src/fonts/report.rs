//! Font fallback reports: rendering does not change, and one warning goes to `stderr` per (composition,
//! family or codepoint) with the element path. Reported: a chain with no family registered or installed, a
//! missing bold or italic face (no synthesis), and a codepoint with no glyph in the chain or the fallback
//! list. In SVG the path is the layer's element path and the `<text>` id, else its document-order index
//! (given by the rasterizer). Canvas issues come from `canvas::resolve_canvas` and go to the same record
//! (`FontWarnings`); every line is formatted by `message` and written in Rust through the one log writer,
//! with the session's composition (`SessionConfig.composition`).

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::sync::Mutex;

use usvg::{Group, Node, Tree};

use super::library::{FontLibrary, Resolution};
use super::resolver::request_of;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum FontIssue {
    /// A family of a chain none of whose families is registered or installed.
    MissingFamily(String),
    /// A weight ≥ 600 on a family whose matched face is below 600.
    MissingBold(String),
    /// `italic`/`oblique` on a family without such a face.
    MissingItalic(String),
    /// A codepoint without a glyph in the chain or the fallback list.
    MissingGlyph(char),
}

impl FontIssue {
    /// The issue as a dedup key: family names compare case-insensitively (CSS).
    fn key(&self) -> Self {
        match self {
            Self::MissingFamily(f) => Self::MissingFamily(f.to_lowercase()),
            Self::MissingBold(f) => Self::MissingBold(f.to_lowercase()),
            Self::MissingItalic(f) => Self::MissingItalic(f.to_lowercase()),
            Self::MissingGlyph(c) => Self::MissingGlyph(*c),
        }
    }

    /// The issue as the warning line words it, without the composition and the path.
    pub fn describe(&self) -> String {
        match self {
            Self::MissingFamily(f) => {
                format!("font family {f:?} is neither registered nor installed")
            }
            Self::MissingBold(f) => {
                format!(
                    "font family {f:?} has no face of weight 600 or more; drawn with its own weight (no synthesis)"
                )
            }
            Self::MissingItalic(f) => {
                format!(
                    "font family {f:?} has no italic or oblique face; drawn upright (no synthesis)"
                )
            }
            Self::MissingGlyph(c) => format!(
                "codepoint U+{:04X} has no glyph in the font chain or the fallback list",
                *c as u32
            ),
        }
    }
}

/// The warning line for an issue.
pub fn message(composition: &str, issue: &FontIssue, path: &str) -> String {
    format!(
        "oxtrope: warning: {} (composition {composition}, at {path})",
        issue.describe()
    )
}

/// The issues of drawing `text` with a resolution, in order.
pub fn issues(lib: &FontLibrary, res: &Resolution, text: &str) -> Vec<FontIssue> {
    let mut out: Vec<FontIssue> = res
        .missing_families
        .iter()
        .cloned()
        .map(FontIssue::MissingFamily)
        .collect();
    if let Some((family, m)) = &res.primary {
        if m.missing_bold {
            out.push(FontIssue::MissingBold(family.clone()));
        }
        if m.missing_italic {
            out.push(FontIssue::MissingItalic(family.clone()));
        }
    }
    out.extend(
        lib.missing_codepoints(res, text)
            .into_iter()
            .map(FontIssue::MissingGlyph),
    );
    out
}

/// The issues of the `<text>` elements of a parsed SVG layer, each with its element path:
/// `path_of(id, groups)` of the `usvg` text's id and the ids of its ancestor groups, outermost first
/// (the rasterizer gives every `<text>` and `<use>` an id and maps them to document-order paths,
/// `crate::raster`). Every text `usvg` keeps is visited, also those in clip paths, masks, patterns
/// and filters, and every `<use>` copy; an issue is listed once per path.
pub fn svg_issues(
    lib: &FontLibrary,
    tree: &Tree,
    path_of: &dyn Fn(&str, &[&str]) -> String,
) -> Vec<(FontIssue, String)> {
    let mut out = Vec::new();
    walk(lib, tree.root(), &mut Vec::new(), path_of, &mut out);
    out
}

fn walk(
    lib: &FontLibrary,
    group: &Group,
    groups: &mut Vec<String>,
    path_of: &dyn Fn(&str, &[&str]) -> String,
    out: &mut Vec<(FontIssue, String)>,
) {
    for node in group.children() {
        match node {
            Node::Text(text) => {
                let ids: Vec<&str> = groups.iter().map(String::as_str).collect();
                let path = path_of(text.id(), &ids);
                for chunk in text.chunks() {
                    for span in chunk.spans() {
                        let (families, req) = request_of(span.font());
                        let res = lib.resolve(&families, req);
                        let slice = chunk.text().get(span.start()..span.end()).unwrap_or("");
                        for issue in issues(lib, &res, slice) {
                            if !out.iter().any(|(i, p)| *i == issue && *p == path) {
                                out.push((issue, path.clone()));
                            }
                        }
                    }
                }
                // A text's subroot is its glyph outlines: nothing more to visit.
                continue;
            }
            Node::Group(g) => {
                groups.push(g.id().to_owned());
                walk(lib, g, groups, path_of, out);
                groups.pop();
            }
            _ => {}
        }
        // Clip paths, masks, patterns and filter images.
        node.subroots(|g| walk(lib, g, groups, path_of, out));
    }
}

/// The warning record of one composition, shared by canvas, SVG and `Text`: each issue is reported
/// once, with the path of its first report; family names compare case-insensitively. A session
/// renders one composition, so it holds one record.
#[derive(Debug, Default)]
pub struct FontWarnings {
    seen: Mutex<HashMap<FontIssue, String>>,
}

impl FontWarnings {
    /// Records `issue` at `path`; `true` the first time (the caller writes the warning line).
    pub fn record(&self, issue: &FontIssue, path: &str) -> bool {
        let mut seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        match seen.entry(issue.key()) {
            Entry::Occupied(_) => false,
            Entry::Vacant(e) => {
                e.insert(path.to_owned());
                true
            }
        }
    }

    /// The path an issue was first reported at.
    pub fn first_path(&self, issue: &FontIssue) -> Option<String> {
        let seen = self.seen.lock().unwrap_or_else(|e| e.into_inner());
        seen.get(&issue.key()).cloned()
    }

    /// The warning line for `composition` if `issue` was not reported yet.
    pub fn first(&self, composition: &str, issue: &FontIssue, path: &str) -> Option<String> {
        self.record(issue, path)
            .then(|| message(composition, issue, path))
    }

    /// Writes the warning line the first time, through the one log writer: canvas, `Text`
    /// (`resolve_font`) and SVG (the frame path) all report this way, in `message`'s wording.
    pub fn report(&self, composition: &str, issue: &FontIssue, path: &str) -> bool {
        match self.first(composition, issue, path) {
            Some(line) => {
                oxtrope_core::log::info(&line);
                true
            }
            None => false,
        }
    }
}
