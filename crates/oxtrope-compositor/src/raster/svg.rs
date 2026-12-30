//! One SVG layer document: the element check, the outermost viewport (the layer), the `usvg` parse
//! with Oxtrope's font resolver and the `<image href>` pixels from the cache, and the `resvg` raster.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::str::FromStr;
use std::sync::Arc;

use oxtrope_core::{ErrorContext, ImagePixels, PipelineError, PixelData, SvgImage};
use resvg::tiny_skia::{IntRect, PixmapMut, Transform};
use usvg::{ImageHrefResolver, ImageKind, Options, Resolvers, Size, Tree};

use crate::fonts::css::{Family, parse_families, stretch_percent};
use crate::fonts::library::StyleAxis;
use crate::fonts::matching::{Request, Style};
use crate::fonts::{FontLibrary, LibraryResolver};

use super::uses::{MAX_DEPTH, MAX_ELEMENTS, Uses, is_use};

pub(super) const SVG_NS: &str = "http://www.w3.org/2000/svg";
const XLINK_NS: &str = "http://www.w3.org/1999/xlink";

/// The elements `usvg` converts (its element table; it drops every other element without a word),
/// less `<style>`: SVG comes only from element attributes of the model, so `<style>` and the `style` attribute are
/// code 1. Anything else in a layer is code 1: a silently missing element would be a wrong frame. The DOM backend
/// refuses the same set: `SVG_ELEMENTS` in `packages/2d/src/svg.ts` is this list, checked by
/// `the_dom_backend_reads_the_same_element_lists` below.
const SUPPORTED: &[&str] = &[
    "a",
    "circle",
    "clipPath",
    "defs",
    "ellipse",
    "feBlend",
    "feColorMatrix",
    "feComponentTransfer",
    "feComposite",
    "feConvolveMatrix",
    "feDiffuseLighting",
    "feDisplacementMap",
    "feDistantLight",
    "feDropShadow",
    "feFlood",
    "feFuncA",
    "feFuncB",
    "feFuncG",
    "feFuncR",
    "feGaussianBlur",
    "feImage",
    "feMerge",
    "feMergeNode",
    "feMorphology",
    "feOffset",
    "fePointLight",
    "feSpecularLighting",
    "feSpotLight",
    "feTile",
    "feTurbulence",
    "filter",
    "g",
    "image",
    "line",
    "linearGradient",
    "marker",
    "mask",
    "path",
    "pattern",
    "polygon",
    "polyline",
    "radialGradient",
    "rect",
    "stop",
    "svg",
    "switch",
    "symbol",
    "text",
    "textPath",
    "tref",
    "tspan",
    "use",
];

/// The native 2D backend's own paint server for a `Rect` conic fill, drawn by the patched
/// `usvg`/`resvg` (vendor/README.md). It is not in [`SUPPORTED`]: the backend writes it with one of
/// its own ids, [`OWN_ID_PREFIX`]`<n>` (a prefix scenes may not use, so a scene's `Svg` cannot
/// write it, as in the DOM backend, whose list lacks it too).
const CONIC_GRADIENT: &str = "conicGradient";

/// Whether `node` is the backend's own [`CONIC_GRADIENT`]: one with an id of the backend's
/// (the rasterizer's own namespace under it is refused before, [`Walk::not_in_raster_namespace`]).
fn backend_own(node: roxmltree::Node<'_, '_>, name: &str) -> bool {
    name == CONIC_GRADIENT
        && node
            .attribute("id")
            .is_some_and(|id| id.starts_with(OWN_ID_PREFIX))
}

/// Descriptive elements: they draw nothing in any renderer, so they and their content (e.g. RDF in
/// `<metadata>`) are allowed and not checked (Oxtrope's choice).
const DESCRIPTIVE: &[&str] = &["title", "desc", "metadata"];

pub(crate) fn scene_error(ctx: ErrorContext, msg: String) -> PipelineError {
    PipelineError::Scene { ctx, msg }
}

/// An address for a message: at most 80 characters, then `…` (a `data:` URL can be long).
fn short(href: &str) -> String {
    match href.char_indices().nth(80) {
        Some((at, _)) => format!("{}…", &href[..at]),
        None => href.to_owned(),
    }
}

/// The path of an element in a layer, in the form warnings use: the layer's element path, then the
/// element's id, else its document-order index among the elements of its name.
fn element_path(layer: &str, name: &str, id: Option<&str>, index: usize) -> String {
    match id {
        Some(id) if !id.is_empty() => format!("{layer} > {name}#{id}"),
        _ => format!("{layer} > {name}[{index}]"),
    }
}

/// The prefix of the engine's own ids (the backends' own ids carry a prefix scenes may not use):
/// `OWN_ID_PREFIX` in `packages/2d/src/svg.ts`, one prefix for both backends (checked by
/// `the_engine_id_prefix_is_the_dom_backends`). The serializer refuses a scene id with it, and the
/// native backend writes its own as `bf2d-<n>`.
pub(crate) const OWN_ID_PREFIX: &str = "bf2d-";
/// The rasterizer's own namespace under [`OWN_ID_PREFIX`]: the ids the pre-pass adds. A document
/// that already holds an id in it is code 1 ([`Walk::element`]), so an added id never meets an id
/// of the document, whoever wrote the packet.
pub(crate) const RASTER_ID_PREFIX: &str = "bf2d-r-";
/// The id given to a `<text>` without one, so the warnings of its `usvg` text (also in a clip path,
/// mask or pattern) name its document-order path. Ids draw nothing.
const TEXT_ID: &str = "bf2d-r-text-";
/// The id given to a `<use>` without one: `usvg` drops every id inside the copy a `<use>` draws but
/// keeps the `<use>`'s own on its group, so a text drawn through it is named by the `<use>`.
const USE_ID: &str = "bf2d-r-use-";
/// The id of a copy of a `<use>`'s referenced subtree with the font axes of the use's context
/// ([`Walk::copy`]), in a `<defs>` the pre-pass appends.
const COPY_ID: &str = "bf2d-r-copy-";
/// What an `<image>`/`<feImage>` href becomes in the prepared document: the key of its resolved
/// pixels (`Prepared::image_hrefs` index). `usvg` hands a `data:` URL to its own data resolver, so
/// every image reference is renamed and reaches the string resolver ([`image_resolver`]).
const IMAGE_KEY: &str = "oxtrope-image:";

/// The images of a prepared document by their keys ([`image_key`]).
pub(crate) type Images = HashMap<String, Arc<ImageKind>>;

/// The key of the `i`-th entry of `Prepared::image_hrefs` in the prepared document.
pub(crate) fn image_key(i: usize) -> String {
    format!("{IMAGE_KEY}{i}")
}

/// What a document is: a layer document, drawn to fill the layer, or an SVG image, drawn at its
/// intrinsic size ([`intrinsic_size`]) where its `<image>` or `Sprite` places it.
#[derive(Debug, Clone, Copy)]
pub(crate) enum Kind {
    /// A layer document: the outermost viewport is the layer, `(w, h)` px.
    Layer((u32, u32)),
    /// An SVG image of this intrinsic size in CSS px. Its own markup rules (Oxtrope's): a `<style>`
    /// element and the `style` attribute are read (a file is not built from the model, so the
    /// reason for refusing them in layers does not hold); an element outside the SVG namespace is
    /// skipped with its content (editor metadata such as Inkscape's); a DTD without entity
    /// declarations is allowed. The rest is the layer rules: an SVG element outside [`SUPPORTED`]
    /// is code 1, so is a reference outside the document and an `<image>` source `submit_packet`
    /// did not resolve.
    File((f64, f64)),
}

/// A checked document, ready for `usvg`.
#[derive(Debug)]
pub(crate) struct Prepared {
    /// The document with the outermost viewport made explicit and an id on every `<text>`.
    pub text: String,
    /// The `<image>`/`<feImage>` references (`asset://` files and `data:` URLs), each once, in
    /// document order; the `i`-th is written as [`image_key`]`(i)` in `text`.
    pub image_hrefs: Vec<String>,
    /// `<text>` id (given or added) → its element path.
    pub text_paths: HashMap<String, String>,
    /// `<use>` id (given or added) → the path a text drawn through it gets: the `<use>`'s, then the
    /// text's when the `<use>` references a `<text>`.
    pub use_paths: HashMap<String, String>,
    /// An SVG image, not a layer.
    file: bool,
}

impl Prepared {
    /// The element path of a `usvg` text: by its id, else (a copy drawn by `<use>`) by the innermost
    /// enclosing `<use>` group in `groups` (ancestor group ids, outermost first), else (`usvg` drops
    /// ids inside markers) the layer path.
    pub fn text_path(&self, layer: &str, id: &str, groups: &[&str]) -> String {
        if let Some(p) = self.text_paths.get(id).filter(|_| !id.is_empty()) {
            return p.clone();
        }
        groups
            .iter()
            .rev()
            .find_map(|g| self.use_paths.get(*g))
            .cloned()
            .unwrap_or_else(|| format!("{layer} > text"))
    }
}

/// Checks every element of the document before `usvg` sees it: an element outside the SVG namespace or
/// not in [`SUPPORTED`], `<foreignObject>` included, is code 1 with its path; so is an
/// `<image>`/`<feImage>` reference (a file or a `data:` URL) that `submit_packet` did not resolve (each
/// resolved one is renamed to its key, [`IMAGE_KEY`]), and a `<use>`/`<textPath>`/`<tref>` reference
/// outside the document (`usvg` would drop it without a word); so are `<style>` and the `style`
/// attribute. Then makes the outermost viewport the layer (`viewport`), gives every `<text>` an id,
/// writes the clamped weight of every text ([`Walk::clamp`]) and points every `<use>` of a subtree with
/// text at a copy with the axes of the use's context ([`Walk::copy`]).
pub(crate) fn prepare(
    text: &str,
    layer: &str,
    images: &HashMap<String, SvgImage>,
    lib: &FontLibrary,
    kind: Kind,
    ctx: ErrorContext,
) -> Result<Prepared, PipelineError> {
    let doc = match kind {
        Kind::Layer(_) => {
            // A DTD is refused (code 1): SVG comes only from element attributes of the model, and an entity a DTD
            // declares would expand into elements after the offsets the edits below use.
            usvg::parse_xml(text, false).map_err(|e| {
                let msg = match e {
                    usvg::Error::ParsingFailed(roxmltree::Error::DtdDetected) => format!(
                        "SVG layer at {layer}: a DTD (<!DOCTYPE>) is refused: SVG comes only from element attributes of the model"
                    ),
                    usvg::Error::ParsingFailed(e) => format!("SVG layer at {layer} does not parse: {e}"),
                    e => format!("SVG layer at {layer}: {e}"),
                };
                scene_error(ctx, msg)
            })?
        }
        Kind::File(_) => parse_file(text)
            .map_err(|why| scene_error(ctx, format!("SVG image at {layer}: {why}")))?,
    };
    let file = matches!(kind, Kind::File(_));
    // Before anything recurses into the document.
    if nests_deeper(&doc, MAX_DEPTH) {
        return Err(refused(
            file,
            layer,
            &format!("its elements nest more than {MAX_DEPTH} deep, the limit"),
            ctx,
        ));
    }
    let mut walk = Walk {
        text,
        layer,
        file,
        images,
        lib,
        ctx,
        counts: HashMap::new(),
        edits: Vec::new(),
        image_hrefs: Vec::new(),
        image_keys: HashMap::new(),
        text_paths: HashMap::new(),
        uses: Vec::new(),
        copies: Vec::new(),
        grown: 0,
        copied: HashMap::new(),
        ids: HashMap::new(),
        strings: Strings::default(),
        axes: HashMap::new(),
        axes_values: HashSet::new(),
        reach: Uses::default(),
        cycles: None,
    };
    // As `usvg` resolves references: the first node with an id (by local name) wins.
    let mut uses = false;
    // The end of the undrawn content passed last, and whether such content holds a `<use>`.
    let mut undrawn_end = 0;
    let mut undrawn_uses = false;
    for node in doc.descendants() {
        if let Some(id) = node.attribute("id") {
            walk.ids.entry(id.to_owned()).or_insert(node.id());
        }
        if node.is_element() && undrawn(node) {
            undrawn_end = undrawn_end.max(node.range().end);
        }
        if is_use(node) {
            uses = true;
            undrawn_uses |= node.range().start < undrawn_end;
        }
    }
    if uses {
        walk.reach = Uses::new(&doc, |node| walk.target(node), undrawn);
        if let Some(why) = walk.reach.refused() {
            return Err(refused(file, layer, &why, ctx));
        }
        if undrawn_uses {
            walk.cycles = Some(Uses::new(&doc, |node| walk.target(node), |_| false));
        }
    }
    let root = doc.root_element();
    walk.element(root, &Inherited::default())?;
    // A cycle the walk did not meet: in undrawn content that a drawn `<use>` references.
    if walk.reach.cyclic() {
        let mut uses = doc.descendants().filter(|n| is_use(*n)).enumerate();
        let on_cycle = uses.find(|(_, n)| walk.reach.on_cycle(*n));
        let (index, node) = on_cycle.unwrap_or((0, root));
        return Err(walk.cycle(node, index));
    }
    match kind {
        Kind::Layer(viewport) => walk.viewport(root, viewport),
        Kind::File(size) => walk.intrinsic(root, size),
    }
    if !walk.copies.is_empty() {
        // Not self-closing: it holds the `<use>` elements. Before its end tag.
        let end = root.range().start + text[root.range()].rfind("</").unwrap_or(0);
        let defs = format!("<defs>{}</defs>", walk.copies.concat());
        walk.edits.push((end..end, defs));
    }
    let mut use_paths = HashMap::new();
    for (id, path, target) in walk.uses {
        let text = target
            .and_then(|t| walk.text_paths.get(&t))
            .and_then(|p| p.strip_prefix(layer))
            .unwrap_or("");
        use_paths.insert(id, format!("{path}{text}"));
    }
    Ok(Prepared {
        text: edited(text, 0..text.len(), walk.edits),
        image_hrefs: walk.image_hrefs,
        text_paths: walk.text_paths,
        use_paths,
        file,
    })
}

/// The `font-*` presentation attributes the clamped weight is computed from.
const FONT_ATTRIBUTES: &[&str] = &[
    "font-family",
    "font-weight",
    "font-style",
    "font-stretch",
    "font-variation-settings",
];

/// The `font-*` attributes in effect at an element (inherited properties, SVG 2 / CSS Fonts 4); a
/// value that does not parse is ignored (the parent's stays). No `font-family`: `sans-serif`
/// (Oxtrope's default, as [`options`]).
#[derive(Debug, Clone, Copy)]
struct Inherited<'t> {
    family: Option<&'t str>,
    weight: f32,
    style: Style,
    stretch: f32,
    variations: Option<&'t str>,
}

impl Default for Inherited<'_> {
    fn default() -> Self {
        Self {
            family: None,
            weight: 400.0,
            style: Style::Normal,
            stretch: 100.0,
            variations: None,
        }
    }
}

impl<'t> Inherited<'t> {
    fn with(&self, node: roxmltree::Node<'t, '_>) -> Self {
        let mut out = *self;
        if let Some(v) = node
            .attribute("font-family")
            .map(str::trim)
            .filter(|v| !v.is_empty() && *v != "inherit")
        {
            out.family = Some(v);
        }
        if let Some(v) = node.attribute("font-weight").map(str::trim) {
            // CSS Fonts 4 §2.2: `bolder`/`lighter` relative to the inherited weight.
            let w = self.weight;
            out.weight = match v {
                "normal" => 400.0,
                "bold" => 700.0,
                "bolder" if w < 350.0 => 400.0,
                "bolder" if w < 550.0 => 700.0,
                "bolder" => w.max(900.0),
                "lighter" if w < 100.0 => w,
                "lighter" if w < 550.0 => 100.0,
                "lighter" if w < 750.0 => 400.0,
                "lighter" => 700.0,
                n => n
                    .parse::<f32>()
                    .ok()
                    .filter(|n| (1.0..=1000.0).contains(n))
                    .unwrap_or(w),
            };
        }
        // As `usvg` reads it (the face it asks the resolver for): the keyword exactly, `inherit`
        // keeps the parent's, any other value (`oblique 10deg` included) is the initial `normal`.
        if let Some(v) = node.attribute("font-style") {
            out.style = match v {
                "italic" => Style::Italic,
                "oblique" => Style::Oblique,
                "inherit" => self.style,
                _ => Style::Normal,
            };
        }
        if let Some(v) = node.attribute("font-stretch").map(str::trim) {
            let percent = v
                .strip_suffix('%')
                .and_then(|n| n.trim().parse::<f32>().ok())
                .filter(|n| *n >= 0.0);
            if let Some(p) = stretch_percent(v).or(percent) {
                out.stretch = p;
            }
        }
        if let Some(v) = node.attribute("font-variation-settings") {
            out.variations = Some(v);
        }
        out
    }
}

/// Byte range of the original text → its replacement (an empty range inserts).
type Edit = (std::ops::Range<usize>, String);

/// The part `range` of `text` with `edits` made, in one pass; of two that insert at one place, the
/// later one comes first.
fn edited(text: &str, range: std::ops::Range<usize>, mut edits: Vec<Edit>) -> String {
    edits.reverse();
    edits.sort_by_key(|e| e.0.start);
    let added: usize = edits.iter().map(|e| e.1.len()).sum();
    let mut out = String::with_capacity(range.len() + added);
    let mut at = range.start;
    for (replaced, with) in edits {
        out.push_str(&text[at..replaced.start]);
        out.push_str(&with);
        at = replaced.end;
    }
    out.push_str(&text[at..range.end]);
    out
}

/// Whether an element of the document lies more than `limit` elements deep, the root counted. The
/// nodes come in document order, so the open elements are the ends not yet passed.
fn nests_deeper(doc: &roxmltree::Document<'_>, limit: u32) -> bool {
    let mut ends = Vec::new();
    for node in doc.descendants().filter(roxmltree::Node::is_element) {
        let range = node.range();
        while ends.last().is_some_and(|&end| end <= range.start) {
            ends.pop();
        }
        ends.push(range.end);
        if ends.len() > limit as usize {
            return true;
        }
    }
    false
}

/// The most bytes the pre-pass may add to a document: a long `font-variation-settings` is written on
/// every text that inherits it, and a large referenced drawing is copied for each font it is used in
/// ([`Walk::copy`]), so both grow with a product. What it reads of the font attributes to work out
/// the axes counts too ([`Walk::axes`]).
const MAX_GROWTH: usize = 64 << 20;

/// Code 1 for a document past a limit.
fn refused(file: bool, layer: &str, why: &str, ctx: ErrorContext) -> PipelineError {
    let what = if file { "image" } else { "layer" };
    scene_error(ctx, format!("SVG {what} at {layer}: {why}"))
}

/// Whether neither `usvg` nor the pre-pass reads an element's content: descriptive, a `<style>`, or
/// of a foreign namespace (which a layer refuses).
fn undrawn(node: roxmltree::Node<'_, '_>) -> bool {
    match node.tag_name().namespace() {
        Some(SVG_NS) => {
            let name = node.tag_name().name();
            name == "style" || DESCRIPTIVE.contains(&name)
        }
        Some(_) => true,
        None => false,
    }
}

/// The values of font attributes as numbers, equal for equal text. An element inherits the very
/// text an ancestor holds, so its text is read once, not once per element.
#[derive(Default)]
struct Strings<'t> {
    by_place: HashMap<(*const u8, usize), usize>,
    by_text: HashMap<&'t str, usize>,
}

impl<'t> Strings<'t> {
    fn number(&mut self, text: &'t str) -> usize {
        let next = self.by_text.len();
        *self
            .by_place
            .entry((text.as_ptr(), text.len()))
            .or_insert_with(|| *self.by_text.entry(text).or_insert(next))
    }
}

/// An [`Inherited`] to look up: family, weight, style, stretch and variations.
type FontKey = (Option<usize>, u32, Style, u32, Option<usize>);

/// The refusals of a `<style>` element and a `style` attribute, worded as in both JS backends
/// (`STYLE_ELEMENT`, `STYLE_ATTRIBUTE` in `packages/2d/src/svg.ts`).
const STYLE_ELEMENT: &str =
    "<style> is refused: SVG comes only from element attributes of the model";
const STYLE_ATTRIBUTE: &str = "the style attribute (style prop) is refused: SVG comes only from element attributes of the model; write SVG attributes instead";

/// Whether the pre-pass writes the font axes on an element ([`Walk::clamp`]): every `<text>`, and a
/// `<tspan>`/`<textPath>` that sets a `font-*` attribute.
fn draws_text(node: roxmltree::Node<'_, '_>) -> bool {
    let name = node.tag_name().name();
    node.tag_name().namespace() == Some(SVG_NS)
        && (name == "text"
            || (matches!(name, "tspan" | "textPath")
                && FONT_ATTRIBUTES.iter().any(|a| node.has_attribute(*a))))
}

/// A limit that debug code reaches soon ([`Options::max_steps`]).
#[cfg(test)]
pub(super) const MAX_STEPS_IN_TESTS: u64 = 1_000_000;

struct Walk<'t, 'l> {
    text: &'t str,
    layer: &'l str,
    /// An SVG image's document ([`Kind::File`]).
    file: bool,
    images: &'l HashMap<String, SvgImage>,
    lib: &'l FontLibrary,
    ctx: ErrorContext,
    counts: HashMap<&'t str, usize>,
    /// The document's edits.
    edits: Vec<Edit>,
    image_hrefs: Vec<String>,
    /// Each href's index in `image_hrefs`.
    image_keys: HashMap<String, usize>,
    text_paths: HashMap<String, String>,
    /// (`<use>` id, its path, the id it references).
    uses: Vec<(String, String, Option<String>)>,
    /// The markup of the copies [`Walk::copy`] made, in order.
    copies: Vec<String>,
    /// The bytes added so far, at most [`MAX_GROWTH`].
    grown: usize,
    /// (referenced element, the use context's `font-*` values) → the copy's id; `None`: no copy
    /// (the axes are those of the element in place).
    copied: HashMap<(roxmltree::NodeId, FontKey), Option<String>>,
    /// Element id → the node `usvg` resolves it to.
    ids: HashMap<String, roxmltree::NodeId>,
    strings: Strings<'t>,
    /// What [`Walk::axes`] worked out.
    axes: HashMap<FontKey, Option<Rc<str>>>,
    /// Its values, one for equal text.
    axes_values: HashSet<Rc<str>>,
    /// What each `<use>` reaches of what is drawn; empty in a document without one.
    reach: Uses,
    /// The same through undrawn content too, where that holds a `<use>`: a cycle through it is
    /// refused as any other, as in the DOM backend.
    cycles: Option<Uses>,
}

/// The references of a document's `<image>`/`<feImage>` elements (files and `data:` URLs), for
/// `submit_packet` to resolve; a document that does not parse has none (the rasterizer reports it).
pub(crate) fn image_hrefs(svg: &[u8]) -> Vec<String> {
    let Ok(text) = std::str::from_utf8(svg) else {
        return Vec::new();
    };
    // The file options (a DTD without entities): a layer's markup with a DTD is refused later by
    // the layer rules, a file's is read as its raster will be.
    let Ok(doc) = parse_file(text) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for node in doc.descendants().filter(roxmltree::Node::is_element) {
        let name = node.tag_name().name();
        if node.tag_name().namespace() != Some(SVG_NS) || !matches!(name, "image" | "feImage") {
            continue;
        }
        if let Some(h) = href(node)
            && !h.starts_with('#')
            && seen.insert(h)
        {
            out.push(h.to_owned());
        }
    }
    out
}

/// An element's reference as `usvg` reads it (SVG 2): the plain `href`, else `xlink:href`.
fn href_attribute<'a, 'i>(node: roxmltree::Node<'a, 'i>) -> Option<roxmltree::Attribute<'a, 'i>> {
    node.attributes()
        .find(|a| a.name() == "href" && a.namespace().is_none())
        .or_else(|| {
            node.attributes()
                .find(|a| a.name() == "href" && a.namespace() == Some(XLINK_NS))
        })
}

fn href<'a>(node: roxmltree::Node<'a, '_>) -> Option<&'a str> {
    href_attribute(node).map(|a| a.value())
}

impl<'t> Walk<'t, '_> {
    fn element(
        &mut self,
        node: roxmltree::Node<'t, '_>,
        parent: &Inherited<'t>,
    ) -> Result<(), PipelineError> {
        let name = node.tag_name().name();
        let svg = node.tag_name().namespace() == Some(SVG_NS);
        let index = {
            let n = self.counts.entry(name).or_default();
            *n += 1;
            *n - 1
        };
        let descriptive = svg && DESCRIPTIVE.contains(&name);
        // The rasterizer's id namespace, before anything else: in descriptive content too (an id
        // there still takes part in `usvg`'s first-node-wins id lookup).
        self.not_in_raster_namespace(node, name, index, descriptive)?;
        if descriptive {
            // Drawn nothing and not checked, but the attribute rule holds, as in the DOM backend.
            return if self.file {
                Ok(())
            } else {
                self.no_style_in(node, name, index)
            };
        }
        if self.file && (!svg || name == "style") {
            // An SVG image's own rules (`Kind::File`): CSS is read, foreign content skipped.
            return Ok(());
        }
        let layer = self.layer;
        let path = || element_path(layer, name, node.attribute("id"), index);
        let error = |msg: String| scene_error(self.ctx, msg);
        if !svg || !(SUPPORTED.contains(&name) || backend_own(node, name)) {
            let why = if !svg {
                "is not an SVG element (no SVG namespace)"
            } else if name == "foreignObject" {
                "is not supported (no HTML in a frame)"
            } else {
                "is not supported by the rasterizer"
            };
            if svg && name == "style" {
                return Err(error(format!("{STYLE_ELEMENT}, at {}", path())));
            }
            return Err(error(format!("<{name}> {why}, at {}", path())));
        }
        if node.has_attribute("style") && !self.file {
            return Err(error(format!("{STYLE_ATTRIBUTE}, at {}", path())));
        }
        match (name, href(node)) {
            ("feImage", Some(href)) if href.starts_with('#') => {}
            ("image" | "feImage", Some(href)) => {
                if !self.images.contains_key(href) {
                    return Err(error(format!(
                        "<{name} href={:?}> has no resolved image, at {}",
                        short(href),
                        path()
                    )));
                }
                if let Some(edit) = self.image_edit(node) {
                    self.push(None, edit)?;
                }
            }
            ("use" | "textPath" | "tref", Some(href)) if !href.starts_with('#') => {
                return Err(error(format!(
                    "<{name} href={href:?}> refers outside the layer document, at {}",
                    path()
                )));
            }
            _ => {}
        }
        if name == "text" || name == "use" {
            let id = match node.attribute("id").filter(|id| !id.is_empty()) {
                Some(id) => id.to_owned(),
                None => {
                    let prefix = if name == "text" { TEXT_ID } else { USE_ID };
                    let id = format!("{prefix}{index}");
                    self.push(None, (self.after_name(node), format!(r#" id="{id}""#)))?;
                    id
                }
            };
            if name == "text" {
                self.text_paths.insert(id, path());
            } else {
                let target = href(node)
                    .and_then(|h| h.strip_prefix('#'))
                    .map(str::to_owned);
                self.uses.push((id, path(), target));
            }
        }
        let font = parent.with(node);
        if draws_text(node) {
            self.clamp(node, &font, None)?;
        }
        if name == "use" {
            // A layer document may merge several `Svg`s, but the 2D backend refuses a `#id` reference
            // outside its own `Svg` before (`checkSvgReferences`), so a cycle is always one `Svg`'s,
            // as in the DOM backend. The 2D native backend runs the DOM backend's check before the
            // packet (`checkUseCycles`, with the DOM's element path); this one holds for any packet
            // and names the flat path of [`element_path`].
            if self.cycles.as_ref().unwrap_or(&self.reach).on_cycle(node) {
                return Err(self.cycle(node, index));
            }
            self.retarget(node, &font, None)?;
        }
        for child in node.children().filter(roxmltree::Node::is_element) {
            self.element(child, &font)?;
        }
        Ok(())
    }

    /// Code 1 for a `<use>` on a reference cycle, number `index` of the document's.
    fn cycle(&self, node: roxmltree::Node<'_, '_>, index: usize) -> PipelineError {
        let at = element_path(self.layer, "use", node.attribute("id"), index);
        let href = href(node).unwrap_or_default();
        scene_error(
            self.ctx,
            format!("<use href={href:?}> is in a reference cycle, at {at}"),
        )
    }

    /// Counts `bytes` added to the document; code 1 past [`MAX_GROWTH`].
    fn grow(&mut self, bytes: usize) -> Result<(), PipelineError> {
        self.grown = self.grown.saturating_add(bytes);
        if self.grown <= MAX_GROWTH {
            return Ok(());
        }
        let why = format!(
            "writing out the fonts of its texts makes it over {} MiB longer, the limit",
            MAX_GROWTH >> 20
        );
        Err(refused(self.file, self.layer, &why, self.ctx))
    }

    /// Adds an edit to `edits`: those of a copy being made, or `None` for the document's.
    fn push(&mut self, edits: Option<&mut Vec<Edit>>, edit: Edit) -> Result<(), PipelineError> {
        self.grow(edit.1.len())?;
        edits.unwrap_or(&mut self.edits).push(edit);
        Ok(())
    }

    /// The rasterizer's own namespace ([`RASTER_ID_PREFIX`]) is the pre-pass's alone: an element
    /// of the document that holds an id in it, or refers to one (an `href`/`xlink:href` starting
    /// with `#`, or a `url(#…)` in any attribute), is code 1 with its path. Every such reference in
    /// the document is the document's own (the pre-pass writes its references as edits), so none
    /// may point at an id the pre-pass adds. `deep`: the element's descendants too (descriptive
    /// content, which [`Walk::element`] does not walk).
    fn not_in_raster_namespace(
        &self,
        node: roxmltree::Node<'_, '_>,
        name: &str,
        index: usize,
        deep: bool,
    ) -> Result<(), PipelineError> {
        let reference = format!("#{RASTER_ID_PREFIX}");
        let elements: Vec<roxmltree::Node<'_, '_>> = if deep {
            node.descendants()
                .filter(roxmltree::Node::is_element)
                .collect()
        } else {
            vec![node]
        };
        for n in elements {
            for a in n.attributes() {
                let value = a.value();
                let what = if a.name() == "id" && value.starts_with(RASTER_ID_PREFIX) {
                    format!("SVG id {value:?}")
                } else if (a.name() == "href" && value.trim().starts_with(&reference))
                    || (value.to_ascii_lowercase().contains("url(") && value.contains(&reference))
                {
                    format!("SVG {} {value:?}", a.name())
                } else {
                    continue;
                };
                let mut at = element_path(self.layer, name, node.attribute("id"), index);
                if n != node {
                    at = format!("{at} > {}", n.tag_name().name());
                }
                return Err(scene_error(
                    self.ctx,
                    format!(
                        "{what}: the prefix {RASTER_ID_PREFIX} is the rasterizer's own (scene ids may not start with {OWN_ID_PREFIX}), at {at}"
                    ),
                ));
            }
        }
        Ok(())
    }

    /// The `<style>` and `style` attribute rules inside a descriptive element (its own and its
    /// descendants'): `usvg` reads the CSS of an element named `style` at any depth.
    fn no_style_in(
        &self,
        node: roxmltree::Node<'_, '_>,
        name: &str,
        index: usize,
    ) -> Result<(), PipelineError> {
        let path = element_path(self.layer, name, node.attribute("id"), index);
        let styled = node
            .descendants()
            .filter(roxmltree::Node::is_element)
            .find(|n| n.has_attribute("style") || n.tag_name().name() == "style");
        match styled {
            Some(n) => {
                let at = if n == node {
                    path
                } else {
                    format!("{path} > {}", n.tag_name().name())
                };
                let msg = if n.tag_name().name() == "style" {
                    STYLE_ELEMENT
                } else {
                    STYLE_ATTRIBUTE
                };
                Err(scene_error(self.ctx, format!("{msg}, at {at}")))
            }
            None => Ok(()),
        }
    }

    /// The element a `<use>` references, as `usvg` resolves it.
    fn target<'a, 'i>(&self, node: roxmltree::Node<'a, 'i>) -> Option<roxmltree::Node<'a, 'i>> {
        let id = href(node)?.trim().strip_prefix('#')?;
        node.document().get_node(*self.ids.get(id)?)
    }

    /// Points a `<use>` whose referenced subtree draws text at a copy of that subtree with the font
    /// axes of the use's context `font` (inheritance into a `<use>` copy is resolved in the context
    /// of the `<use>`). The axes [`Self::clamp`] writes on the referenced texts are those of their
    /// own place in the document, so the copy draws through its own. A `<use>` whose copy would have
    /// the same axes as the element in place keeps its reference; so does every one of a document
    /// with a reference cycle, which is refused and has no limits that would bound the copies
    /// ([`Uses::refused`]). `edits` is `None` for the document's edits, else those of the
    /// copy being made.
    fn retarget(
        &mut self,
        node: roxmltree::Node<'t, '_>,
        font: &Inherited<'t>,
        edits: Option<&mut Vec<Edit>>,
    ) -> Result<(), PipelineError> {
        let (Some(attr), Some(target)) = (href_attribute(node), self.target(node)) else {
            return Ok(());
        };
        if self.reach.cyclic() {
            return Ok(());
        }
        if let Some(id) = self.copy(target, font)? {
            let edit = (attr.range_value(), format!("#{id}"));
            self.push(edits, edit)?;
        }
        Ok(())
    }

    /// The `font-*` values in effect at an element's place in the document (its ancestors').
    fn in_place(node: roxmltree::Node<'t, '_>) -> Inherited<'t> {
        let ancestors: Vec<_> = node
            .ancestors()
            .skip(1)
            .filter(roxmltree::Node::is_element)
            .collect();
        ancestors
            .into_iter()
            .rev()
            .fold(Inherited::default(), |f, n| f.with(n))
    }

    /// A copy of `target`'s subtree, inheriting from `font` (a `<use>`'s context), with the axes
    /// [`Self::clamp`] writes computed in that context and the ids of the subtree dropped (`usvg`
    /// drops every id inside a `<use>` copy, so the warning paths are the use's, [`Prepared`]); a
    /// `<use>` inside it points at its own copy. One copy per (element, context); `None` for a
    /// subtree that draws no text, or whose texts get the same axes in place.
    fn copy(
        &mut self,
        target: roxmltree::Node<'t, '_>,
        font: &Inherited<'t>,
    ) -> Result<Option<String>, PipelineError> {
        if !self.reach.has_text(target) {
            return Ok(None);
        }
        let key = (target.id(), self.font_key(font));
        if let Some(id) = self.copied.get(&key) {
            return Ok(id.clone());
        }
        if self.same_axes(target, font, &Self::in_place(target))? {
            self.copied.insert(key, None);
            return Ok(None);
        }
        let mut edits = Vec::new();
        self.copy_edits(target, font, &mut edits)?;
        let id = format!("{COPY_ID}{}", self.copies.len());
        let own_id = (self.after_name(target), format!(r#" id="{id}""#));
        self.push(Some(&mut edits), own_id)?;
        // The edits are counted; the rest is what they leave, without what they replace (the pixels
        // in a `data:` URL).
        let added: usize = edits.iter().map(|e| e.1.len()).sum();
        let copy = edited(self.text, target.range(), edits);
        self.grow(copy.len() - added)?;
        self.copies.push(copy);
        self.copied.insert(key, Some(id.clone()));
        Ok(Some(id))
    }

    /// Whether every text of a subtree gets the same axes inheriting from `a` as from `b`; a
    /// `<use>` of text inside it counts as different.
    fn same_axes(
        &mut self,
        node: roxmltree::Node<'t, '_>,
        a: &Inherited<'t>,
        b: &Inherited<'t>,
    ) -> Result<bool, PipelineError> {
        if undrawn(node) {
            return Ok(true);
        }
        let (a, b) = (a.with(node), b.with(node));
        if draws_text(node) {
            // Equal values are one ([`Self::axes_values`]).
            let same = match (self.axes(&a)?, self.axes(&b)?) {
                (Some(a), Some(b)) => Rc::ptr_eq(&a, &b),
                (a, b) => a.is_none() && b.is_none(),
            };
            if !same {
                return Ok(false);
            }
        }
        if is_use(node) && self.target(node).is_some_and(|t| self.reach.has_text(t)) {
            return Ok(false);
        }
        for child in node.children().filter(roxmltree::Node::is_element) {
            if !self.same_axes(child, &a, &b)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn copy_edits(
        &mut self,
        node: roxmltree::Node<'t, '_>,
        parent: &Inherited<'t>,
        edits: &mut Vec<Edit>,
    ) -> Result<(), PipelineError> {
        if let Some(a) = node.attribute_node("id") {
            // The whole attribute: its name through the closing quote.
            edits.push((
                a.range_qname().start..a.range_value().end + 1,
                String::new(),
            ));
        }
        if undrawn(node) {
            return Ok(());
        }
        let font = parent.with(node);
        if draws_text(node) {
            self.clamp(node, &font, Some(edits))?;
        }
        if is_use(node) {
            self.retarget(node, &font, Some(edits))?;
        }
        if let Some(edit) = self.image_edit(node) {
            self.push(Some(edits), edit)?;
        }
        for child in node.children().filter(roxmltree::Node::is_element) {
            self.copy_edits(child, &font, edits)?;
        }
        Ok(())
    }

    /// The edit that renames an `<image>`/`<feImage>` reference (not an `#id`) to the key of its
    /// pixels ([`image_key`]), one key per href; in the document and in a `<use>` copy alike.
    fn image_edit(&mut self, node: roxmltree::Node<'_, '_>) -> Option<Edit> {
        let name = node.tag_name().name();
        if node.tag_name().namespace() != Some(SVG_NS) || !matches!(name, "image" | "feImage") {
            return None;
        }
        let attr = href_attribute(node)?;
        let href = attr.value();
        if href.starts_with('#') {
            return None;
        }
        let i = match self.image_keys.get(href) {
            Some(&i) => i,
            None => {
                let i = self.image_hrefs.len();
                self.image_hrefs.push(href.to_owned());
                self.image_keys.insert(href.to_owned(), i);
                i
            }
        };
        Some((attr.range_value(), image_key(i)))
    }

    /// The clamped weight of a text: `usvg` maps `font-weight` to the `wght` axis unclamped, so the
    /// weight of the first face of the chain, clamped to that face's `weight` descriptor range, is
    /// written as `font-variation-settings: "wght" <weight>` on every `<text>` and on every
    /// `<tspan>`/`<textPath>` that sets a `font-*` attribute, from the inherited `font-*`
    /// attributes; when a face of the resolution is drawn as its `ital` axis instance (an `oblique`
    /// or `italic` request matched to it), `'ital' 1` is written too, and when one is the oblique
    /// instance of a `slnt` axis (faces with an `ital` axis too), `'slnt' -14` clamped to the axis
    /// range, since `usvg` maps `italic` to `ital` and `oblique` to a slant of its own. The other
    /// axes of an inherited `font-variation-settings` are kept; a `wght`, `ital` or `slnt` the
    /// document sets itself is left as it is. `edits` as in [`Self::push`].
    fn clamp(
        &mut self,
        node: roxmltree::Node<'t, '_>,
        font: &Inherited<'t>,
        edits: Option<&mut Vec<Edit>>,
    ) -> Result<(), PipelineError> {
        let Some(value) = self.axes(font)? else {
            return Ok(());
        };
        let edit = match node.attribute_node("font-variation-settings") {
            Some(a) => (a.range_value(), value.to_string()),
            None => (
                self.after_name(node),
                format!(r#" font-variation-settings="{value}""#),
            ),
        };
        self.push(edits, edit)
    }

    fn font_key(&mut self, font: &Inherited<'t>) -> FontKey {
        (
            font.family.map(|v| self.strings.number(v)),
            font.weight.to_bits(),
            font.style,
            font.stretch.to_bits(),
            font.variations.map(|v| self.strings.number(v)),
        )
    }

    /// The escaped `font-variation-settings` value [`Self::clamp`] writes for `font`, worked out
    /// once per font; `None` when the inherited value already sets every axis it would write.
    fn axes(&mut self, font: &Inherited<'t>) -> Result<Option<Rc<str>>, PipelineError> {
        let key = self.font_key(font);
        if let Some(value) = self.axes.get(&key) {
            return Ok(value.clone());
        }
        let read = font.family.map_or(0, str::len) + font.variations.map_or(0, str::len);
        self.grow(read)?;
        let value = self.axes_of(font).map(|v| match self.axes_values.get(&*v) {
            Some(known) => known.clone(),
            None => {
                let v: Rc<str> = v.into();
                self.axes_values.insert(v.clone());
                v
            }
        });
        self.axes.insert(key, value.clone());
        Ok(value)
    }

    /// [`Self::axes`], worked out.
    fn axes_of(&self, font: &Inherited<'t>) -> Option<String> {
        let inherited = font
            .variations
            .map(str::trim)
            .filter(|v| !v.eq_ignore_ascii_case("normal") && !v.is_empty());
        let sets = |tag: &str| {
            inherited.is_some_and(|v| {
                v.contains(&format!("\"{tag}\"")) || v.contains(&format!("'{tag}'"))
            })
        };
        let families = font
            .family
            .and_then(parse_families)
            .filter(|f| !f.is_empty())
            .unwrap_or_else(|| vec![Family::Generic("sans-serif".to_owned())]);
        let req = Request {
            style: font.style,
            weight: font.weight,
            stretch: font.stretch,
        };
        let res = self.lib.resolve(&families, req);
        let mut added = Vec::new();
        if !sets("wght") {
            let weight = res.faces.first().map_or(font.weight, |(_, m)| m.weight);
            added.push(format!("'wght' {weight}"));
        }
        if !sets("ital") && self.lib.ital(&res) {
            added.push(StyleAxis::Ital.css());
        }
        if !sets("slnt")
            && let Some(slnt) = self.lib.slnt(&res)
        {
            added.push(slnt.css());
        }
        if added.is_empty() {
            return None;
        }
        let value = inherited
            .into_iter()
            .map(str::to_owned)
            .chain(added)
            .collect::<Vec<_>>()
            .join(", ");
        Some(
            value
                .replace('&', "&amp;")
                .replace('<', "&lt;")
                .replace('"', "&quot;"),
        )
    }

    /// The empty range right after the qualified name of an element's start tag.
    fn after_name(&self, node: roxmltree::Node<'_, '_>) -> std::ops::Range<usize> {
        let start = node.range().start + 1;
        let len = self.text[start..]
            .find(|c: char| c.is_whitespace() || c == '/' || c == '>')
            .unwrap_or(0);
        start + len..start + len
    }

    /// An SVG image's root gets its intrinsic size ([`intrinsic_size`]) as `width` and `height` in
    /// px, so `usvg`'s tree is that size whatever its own defaults (a missing size, a percentage).
    /// Its content is wrapped in a group clipped to that viewport (the root viewport clips, SVG 2
    /// UA style sheet `overflow: hidden`): `usvg` clips neither an outermost viewport nor an SVG
    /// image's, so content past it would draw outside the `<image>`.
    fn intrinsic(&mut self, root: roxmltree::Node<'_, '_>, (w, h): (f64, f64)) {
        for (attr, size) in [("width", w), ("height", h)] {
            match root.attribute_node(attr) {
                None => {
                    let at = self.after_name(root);
                    self.edits.push((at, format!(r#" {attr}="{size}""#)));
                }
                Some(a) => self.edits.push((a.range_value(), size.to_string())),
            }
        }
        let Some(first) = root.first_child() else {
            return;
        };
        let [x, y, cw, ch] = viewport_in_user_space(root, (w, h));
        let open = first.range().start;
        let end = root.range().start + self.text[root.range()].rfind("</").unwrap_or(0);
        let clip = format!("{RASTER_ID_PREFIX}viewport");
        self.edits.push((
            open..open,
            format!(
                r#"<clipPath id="{clip}"><rect x="{x}" y="{y}" width="{cw}" height="{ch}"/></clipPath><g clip-path="url(#{clip})">"#
            ),
        ));
        self.edits.push((end..end, "</g>".to_owned()));
    }

    /// The outermost viewport is the layer (SVG 2, the layer box as the containing block): a root
    /// `width`/`height` that is missing or a percentage resolves against the layer size, and the
    /// `viewBox` maps into that viewport with the root's `preserveAspectRatio` (`usvg` applies it).
    /// `usvg` resolves such sizes against the `viewBox` (or its default size), so they are written
    /// out in px here. Without a `viewBox`, user units are px at the layer origin.
    fn viewport(&mut self, root: roxmltree::Node<'_, '_>, (w, h): (u32, u32)) {
        for (attr, size) in [("width", w), ("height", h)] {
            match root.attribute_node(attr) {
                None => {
                    let at = self.after_name(root);
                    self.edits.push((at, format!(r#" {attr}="{size}""#)));
                }
                Some(a) => {
                    if let Ok(len) = svgtypes::Length::from_str(a.value())
                        && len.unit == svgtypes::LengthUnit::Percent
                    {
                        let px = len.number / 100.0 * f64::from(size);
                        self.edits.push((a.range_value(), px.to_string()));
                    }
                }
            }
        }
    }
}

/// The parse options. Where `usvg` leaves a choice to the user agent, the value is Oxtrope's own: a
/// `<text>` without `font-family` resolves `sans-serif` through the generic table (as `Text`
/// without a family), not a family `usvg` names; no resource directory, so the parse never reads a
/// file; the default size is the layer (the outermost viewport). The other defaults (96 dpi, the
/// CSS px; font size 12; the `auto` rendering hints) are kept as Oxtrope's values.
fn options(viewport: (u32, u32)) -> Options {
    Options {
        font_family: "sans-serif".to_owned(),
        resources_dir: None,
        default_size: Size::from_wh(viewport.0.max(1) as f32, viewport.1.max(1) as f32)
            .expect("a positive size"),
        #[cfg(test)]
        max_steps: MAX_STEPS_IN_TESTS,
        ..Options::default()
    }
}

/// The `<image href>` resolver: the sources `submit_packet` resolved, by [`image_key`], as `usvg`
/// images made beforehand (a raster as PNG bytes, an SVG image as its parsed tree), never a file; a
/// `data:` URL never reaches `usvg` (its reference is renamed in [`prepare`]), so its own data
/// resolver draws nothing.
fn image_resolver(images: &Images) -> ImageHrefResolver<'_> {
    ImageHrefResolver {
        resolve_data: Box::new(|_, _, _, _| None),
        resolve_string: Box::new(move |href, _, _| images.get(href).map(|kind| (**kind).clone())),
    }
}

/// An SVG image's document as `roxmltree` parses it: a DTD is allowed without entity declarations
/// (an entity would expand into markup after the offsets the pre-pass edits use).
fn parse_file(text: &str) -> Result<roxmltree::Document<'_>, String> {
    if text.contains("<!ENTITY") {
        return Err("an entity declaration (<!ENTITY>) is refused".to_owned());
    }
    usvg::parse_xml(text, true).map_err(|e| match e {
        usvg::Error::ParsingFailed(e) => format!("does not parse: {e}"),
        e => e.to_string(),
    })
}

/// The root viewport `(0, 0, w, h)` of an SVG image in the root's user space (`[x, y, w, h]`): the
/// inverse of its `viewBox` and `preserveAspectRatio` mapping (SVG 2 §8.2), which scales and
/// translates only; the viewport itself without a valid `viewBox`.
fn viewport_in_user_space(root: roxmltree::Node<'_, '_>, (w, h): (f64, f64)) -> [f64; 4] {
    use svgtypes::Align as A;
    let Some(b) = root
        .attribute("viewBox")
        .and_then(|v| svgtypes::ViewBox::from_str(v).ok())
        .filter(|b| b.w > 0.0 && b.h > 0.0)
    else {
        return [0.0, 0.0, w, h];
    };
    let aspect = root
        .attribute("preserveAspectRatio")
        .and_then(|v| svgtypes::AspectRatio::from_str(v).ok())
        .unwrap_or_default();
    let (mut sx, mut sy) = (w / b.w, h / b.h);
    if aspect.align != A::None {
        let s = if aspect.slice { sx.max(sy) } else { sx.min(sy) };
        (sx, sy) = (s, s);
    }
    let (ax, ay) = match aspect.align {
        A::None | A::XMinYMin => (0.0, 0.0),
        A::XMidYMin => (0.5, 0.0),
        A::XMaxYMin => (1.0, 0.0),
        A::XMinYMid => (0.0, 0.5),
        A::XMidYMid => (0.5, 0.5),
        A::XMaxYMid => (1.0, 0.5),
        A::XMinYMax => (0.0, 1.0),
        A::XMidYMax => (0.5, 1.0),
        A::XMaxYMax => (1.0, 1.0),
    };
    let tx = -b.x * sx + (w - b.w * sx) * ax;
    let ty = -b.y * sy + (h - b.h * sy) * ay;
    [-tx / sx, -ty / sy, w / sx, h / sy]
}

/// CSS px per unit of an absolute length (CSS Values 4 §6.2: 96 px per inch).
fn absolute_px(len: svgtypes::Length) -> Option<f64> {
    use svgtypes::LengthUnit as U;
    let per = match len.unit {
        U::None | U::Px => 1.0,
        U::In => 96.0,
        U::Cm => 96.0 / 2.54,
        U::Mm => 96.0 / 25.4,
        U::Pt => 4.0 / 3.0,
        U::Pc => 16.0,
        U::Em | U::Ex | U::Percent => return None,
    };
    Some(len.number * per)
}

/// The intrinsic size of an SVG image in CSS px (Oxtrope's rule): the root's `width` and `height`
/// when both are absolute lengths; one of them absolute and a `viewBox`: the other from the
/// `viewBox` aspect ratio; neither absolute (missing, a percentage, `em`/`ex`) and a `viewBox`: the
/// `viewBox` size. Any other document has no size: an error (code 1 at the caller), as is a size
/// that is not a finite number > 0. Rejected: a default size for a document without one (HTML's 300
/// × 150, `usvg`'s 100 × 100: a frame drawn from a size the file never states), and `em` against a
/// default font size.
pub(crate) fn intrinsic_size(bytes: &[u8]) -> Result<(f64, f64), String> {
    let text = std::str::from_utf8(bytes).map_err(|e| format!("is not UTF-8: {e}"))?;
    let doc = parse_file(text)?;
    let root = doc.root_element();
    if root.tag_name().namespace() != Some(SVG_NS) || root.tag_name().name() != "svg" {
        return Err("its root is not an <svg> element in the SVG namespace".to_owned());
    }
    let length = |attr: &str| {
        root.attribute(attr)
            .and_then(|v| svgtypes::Length::from_str(v).ok())
            .and_then(absolute_px)
    };
    let view_box = root
        .attribute("viewBox")
        .and_then(|v| svgtypes::ViewBox::from_str(v).ok())
        .map(|b| (b.w, b.h))
        .filter(|&(w, h)| w > 0.0 && h > 0.0 && w.is_finite() && h.is_finite());
    let size = match (length("width"), length("height"), view_box) {
        (Some(w), Some(h), _) => (w, h),
        (Some(w), None, Some((bw, bh))) => (w, w * bh / bw),
        (None, Some(h), Some((bw, bh))) => (h * bw / bh, h),
        (None, None, Some(b)) => b,
        _ => {
            return Err(
                "has no size: give its root an absolute width and height, or a viewBox".to_owned(),
            );
        }
    };
    if !(size.0.is_finite() && size.1.is_finite() && size.0 > 0.0 && size.1 > 0.0) {
        return Err(format!(
            "has the size {} × {} px; each side must be a finite number > 0",
            size.0, size.1
        ));
    }
    Ok(size)
}

/// `usvg` takes encoded images only, so decoded straight-alpha RGBA8 goes in as an unfiltered,
/// uncompressed PNG. A failure is an engine invariant (code 6): the image table holds valid pixels.
pub(crate) fn png_of(image: &ImagePixels) -> Result<Vec<u8>, PipelineError> {
    let PixelData::Rgba8(rgba) = &image.data;
    let fail = |e: png::EncodingError| {
        PipelineError::internal(format!(
            "PNG for a {}x{} image: {e}",
            image.width, image.height
        ))
    };
    let mut out = Vec::new();
    let mut enc = png::Encoder::new(&mut out, image.width, image.height);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.set_compression(png::Compression::NoCompression);
    enc.set_filter(png::Filter::NoFilter);
    let mut writer = enc.write_header().map_err(fail)?;
    writer.write_image_data(rgba).map_err(fail)?;
    writer.finish().map_err(fail)?;
    Ok(out)
}

/// Parses a prepared document with the session's fonts and its images by key ([`image_key`]).
pub(crate) fn parse(
    doc: &Prepared,
    layer: &str,
    viewport: (u32, u32),
    lib: &Arc<FontLibrary>,
    images: &Images,
    ctx: ErrorContext,
) -> Result<Tree, PipelineError> {
    let font = LibraryResolver::new(lib.clone());
    let resolvers = Resolvers {
        image_href: image_resolver(images),
        font: &font,
    };
    let mut options = options(viewport);
    let drawn = |(key, kind): (&String, &Arc<ImageKind>)| match &**kind {
        ImageKind::SVG(tree) => Some((key.clone(), tree.drawn())),
        _ => None,
    };
    options.images = images.iter().filter_map(drawn).collect();
    let tree = Tree::from_str(&doc.text, &options, &resolvers)
        .map_err(|e| {
            let why = match e {
                // Its two limits, one error: what the document is with the copies of [`prepare`].
                usvg::Error::ParsingFailed(roxmltree::Error::NodesLimitReached) => format!(
                    "with its <use> references followed it has more than {MAX_ELEMENTS} elements, or nests them more than {MAX_DEPTH} deep, the limits"
                ),
                e => e.to_string(),
            };
            refused(doc.file, layer, &why, ctx)
        })?;
    lib.mark_drawn(&tree); // `FinishReport.fonts`
    // A COLR glyph with an unbounded composite mode is refused, never drawn some other way.
    if let Some((text, family, why)) = lib.refused_color_glyph(&tree) {
        return Err(PipelineError::usage(format!(
            "SVG layer at {layer}: the text {text:?} in {family:?} has a colour glyph that {why}"
        )));
    }
    Ok(tree)
}

/// Draws the document into the layer: `usvg` has mapped it into the outermost viewport (the
/// layer, [`Walk::viewport`]), so the root transform is the identity. The raster is the part `(ox,
/// oy, w, h)` of the layer, all of it or the crop around what the document draws; filter regions
/// are cut to `max_filter`, in layer px. Only the px in `area` (`[left, top, right, bottom)`,
/// raster px) need be right, where the nodes `skipped` draw nothing: all of them and none, what
/// changed or a band. `data` holds `h` rows of `padded_w` px (premultiplied RGBA8, zeroed). The
/// raster is right after [`finish`].
pub(crate) fn render(
    tree: &Tree,
    max_filter: IntRect,
    (ox, oy, w, h): (u32, u32, u32, u32),
    ([left, top, right, bottom], skipped): ([u32; 4], &resvg::Skipped),
    padded_w: u32,
    data: &mut [u8],
) {
    let mut pixmap = PixmapMut::from_bytes(data, padded_w, h).expect("padded_w × h × 4 bytes");
    // The padding is drawn too, then cleared.
    let right = if right == w { padded_w } else { right };
    let area = IntRect::from_ltrb(left as i32, top as i32, right as i32, bottom as i32)
        .expect("an area of at least 1 px");
    resvg::render_area(
        tree,
        Transform::identity(),
        max_filter,
        (ox, oy),
        area,
        skipped,
        &mut pixmap,
    );
}

/// The end of a raster drawn by [`render`]: the document's viewport clips it, and columns
/// `w..padded_w` are zeroed again (raster in `w` with a zero column at `x = w`).
pub(crate) fn finish(tree: &Tree, window: (u32, u32, u32, u32), padded_w: u32, data: &mut [u8]) {
    let size = tree.size();
    clip_to_viewport(data, window, padded_w, (size.width(), size.height()));
    let w = window.2;
    if padded_w > w {
        let row = w as usize * 4;
        for line in data.chunks_exact_mut(padded_w as usize * 4) {
            line[row..].fill(0);
        }
    }
}

/// The outermost viewport clips (SVG 2): a root `width`/`height` smaller than the layer leaves
/// the rest of the layer transparent; `resvg` draws the content past it. The viewport is the
/// rectangle `(0, 0, vw, vh)` in layer px; a pixel it covers in part keeps that part (its area
/// coverage, as an anti-aliased clip of an axis-aligned rectangle).
fn clip_to_viewport(
    data: &mut [u8],
    (ox, oy, w, h): (u32, u32, u32, u32),
    padded_w: u32,
    (vw, vh): (f32, f32),
) {
    if vw >= (ox + w) as f32 && vh >= (oy + h) as f32 {
        return;
    }
    let coverage = |at: usize, edge: f32| (edge - at as f32).clamp(0.0, 1.0);
    for (y, line) in data.chunks_exact_mut(padded_w as usize * 4).enumerate() {
        let cy = coverage(oy as usize + y, vh);
        for (x, px) in line.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let c = cy * coverage(ox as usize + x, vw);
            if c < 1.0 {
                for v in px.iter_mut() {
                    *v = (f32::from(*v) * c).round() as u8;
                }
            }
        }
    }
}

#[cfg(test)]
mod element_lists {
    use super::{DESCRIPTIVE, SUPPORTED};

    /// The quoted names of the TS array `export const <name>` in `packages/2d/src/svg.ts`.
    fn ts_list(source: &str, name: &str) -> Vec<String> {
        let start = source
            .find(&format!("export const {name}"))
            .unwrap_or_else(|| panic!("{name} in svg.ts"));
        let open = start + source[start..].find("= [").expect("= [") + 2;
        let close = open + source[open..].find(']').expect("]");
        source[open + 1..close]
            .split(',')
            .map(|s| s.trim().trim_matches('"').to_owned())
            .filter(|s| !s.is_empty())
            .collect()
    }

    /// The native and the DOM backend refuse the same SVG elements.
    #[test]
    fn the_dom_backend_reads_the_same_element_lists() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/2d/src/svg.ts");
        let source = std::fs::read_to_string(path).expect("packages/2d/src/svg.ts");
        assert_eq!(ts_list(&source, "SVG_ELEMENTS"), SUPPORTED);
        assert_eq!(ts_list(&source, "SVG_DESCRIPTIVE"), DESCRIPTIVE);
        // One wording for the style refusals.
        for msg in [super::STYLE_ELEMENT, super::STYLE_ATTRIBUTE] {
            assert!(source.contains(&format!("\"{msg}\"")), "{msg}");
        }
    }

    /// The 2D package refuses an `Svg` nested as deep as this one would.
    #[test]
    fn the_nesting_limit_is_the_2d_packages() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/2d/src/svg.ts");
        let source = std::fs::read_to_string(path).expect("packages/2d/src/svg.ts");
        let decl = format!("export const MAX_SVG_DEPTH = {};", super::MAX_DEPTH);
        assert!(source.contains(&decl), "{decl}");
    }

    /// One prefix for the engine's own ids in both backends, the rasterizer's added ids under it,
    /// so a scene id refused by one backend is refused by the other.
    #[test]
    fn the_engine_id_prefix_is_the_dom_backends() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/2d/src/svg.ts");
        let source = std::fs::read_to_string(path).expect("packages/2d/src/svg.ts");
        let decl = format!("export const OWN_ID_PREFIX = \"{}\";", super::OWN_ID_PREFIX);
        assert!(source.contains(&decl), "{decl}");
        assert!(super::RASTER_ID_PREFIX.starts_with(super::OWN_ID_PREFIX));
        for id in [super::TEXT_ID, super::USE_ID, super::COPY_ID] {
            assert!(id.starts_with(super::RASTER_ID_PREFIX), "{id}");
        }
    }
}
