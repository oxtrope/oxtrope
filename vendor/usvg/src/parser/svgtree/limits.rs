// Oxtrope: this file is not part of upstream.

//! What a document draws once every reference is followed, worked out before anything is converted.
//!
//! The parser bounds the elements a document has, but the conversion and the renderer follow
//! `url(#…)` references (clip paths, masks, markers, patterns, filters) and images again for every
//! element that uses them: forty masks that each use the one before twice are a small document that
//! draws 2^40 elements, and a chain of a hundred thousand is as deep as it is long. Here each
//! referenced element is measured once, so the work is linear in the parsed document.

use std::cell::Cell;
use std::collections::HashMap;
use std::rc::Rc;

use super::{AId, DECORATIONS, Document, EId, NodeId, NodeKind, SvgNode};
use crate::Error;

/// The most elements a document may draw: the limit of the parser, with references followed.
const MAX_ELEMENTS: u64 = 1_000_000;

/// The most bytes of attributes and text a document may draw, each as often as it is read. About
/// 30 ns and 14 bytes of memory a byte (path data, fonts, dashes), so 4 s and 2 GB at the limit;
/// text costs more and counts as the bytes that cost as much. Drawings of 20,000 elements (a map, a
/// chart) read 1 to 3 MB, a page of 3000 characters 0.2 MB.
const MAX_BYTES: u64 = 128 << 20;

/// What an element without attributes counts for.
const ELEMENT_BYTES: u64 = 16;

/// What a character of a text counts for: about 1 KB (its glyph, cluster and outline) and 2 µs.
const CHAR_BYTES: u64 = 64;

/// What each part of a text that is laid out apart counts for (the text in one element, and a
/// character with a position of its own): about 2 KB with its style and path.
const PART_BYTES: u64 = 128;

/// What a character counts for once more for each part of its line, when their fonts differ: the
/// line is shaped in every font, 90 bytes and 200 ns a character.
const SHAPED_BYTES: u64 = 16;

/// The most steps of matching CSS rules with elements, of looking up the text of a `tref` and of
/// resolving `inherit`: an element or attribute compared, a declaration applied. About 10 ns each, so
/// 5 s at the limit; the 1400 class rules of a map of 40,000 paths take over 100,000,000.
pub(crate) const MAX_STEPS: u64 = 500_000_000;

/// An inherited value is read again by each element it reaches, one that is not inherited by each
/// part of a text inside (`baseline-shift`) or each child. A shorter one than this costs no more
/// than the element itself.
const LONG_VALUE: usize = 256;

/// What a document draws, its references followed.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
pub struct Drawn {
    /// The elements, each as often as it is drawn.
    pub elements: u64,
    /// How deep they nest; a reference is a level.
    pub depth: u32,
    /// The bytes of their attributes and text, each as often as it is read.
    pub bytes: u64,
}

fn too_many_elements() -> Error {
    Error::LimitReached(format!(
        "with its references followed (url(#…), images) it draws more than {MAX_ELEMENTS} elements, the limit"
    ))
}

fn too_many_bytes() -> Error {
    Error::LimitReached(format!(
        "it draws more than {} MiB of attributes and text, the limit (what is drawn or inherited many times counts each time)",
        MAX_BYTES >> 20
    ))
}

fn too_deep(max: u32) -> Error {
    Error::LimitReached(format!(
        "its references (url(#…), images) nest elements more than {max} deep, the limit"
    ))
}

/// The work of the parser itself, counted while it runs.
pub(crate) struct Work {
    /// The bytes of the values and texts put into the document.
    pub bytes: u64,
    /// See [`MAX_STEPS`].
    pub steps: Steps,
}

/// Counted through a shared reference, which is all a CSS selector is matched with.
#[derive(Clone)]
pub(crate) struct Steps {
    taken: Rc<Cell<u64>>,
    max: u64,
}

impl Steps {
    pub fn add(&self, steps: usize) {
        self.taken
            .set(self.taken.get().saturating_add(steps as u64));
    }

    pub fn exceeded(&self) -> bool {
        self.taken.get() > self.max
    }
}

impl Work {
    /// `max_steps`: [`crate::Options::max_steps`].
    pub fn new(max_steps: u64) -> Self {
        Self {
            bytes: 0,
            steps: Steps {
                taken: Rc::default(),
                max: max_steps,
            },
        }
    }

    pub fn exceeded(&self) -> bool {
        self.bytes > MAX_BYTES || self.steps.exceeded()
    }

    pub fn check(&self) -> Result<(), Error> {
        if self.steps.exceeded() {
            return Err(Error::LimitReached(format!(
                "matching its CSS rules with its elements and looking up its <tref> references and inherit values takes more than {} steps, the limit",
                self.steps.max
            )));
        }
        if self.bytes > MAX_BYTES {
            return Err(too_many_bytes());
        }
        Ok(())
    }
}

/// The bytes read for each node of a document.
pub(crate) struct Read(Vec<NodeBytes>);

#[derive(Clone, Copy, Default)]
struct NodeBytes {
    /// By the node itself: its own values or text, and the long values it inherits.
    read: u64,
    /// The long values that the elements inside it read again.
    inherited: u64,
}

impl Read {
    /// Refuses a document that reads too much before any reference is followed.
    pub fn new(doc: &Document) -> Result<Self, Error> {
        let mut nodes: Vec<NodeBytes> = Vec::with_capacity(doc.nodes.len());
        let mut all = 0u64;
        // A parent comes before its children.
        for data in &doc.nodes {
            let above = data.parent.map_or(0, |p| nodes[p.get_usize()].inherited);
            let mut own = NodeBytes {
                read: above,
                inherited: above,
            };
            match &data.kind {
                NodeKind::Root => {}
                NodeKind::Text(text) => {
                    own.read = CHAR_BYTES.saturating_mul(text.chars().count() as u64);
                }
                NodeKind::Element { attributes, .. } => {
                    own.read = own.read.saturating_add(ELEMENT_BYTES);
                    for attr in &doc.attrs[attributes.to_urange()] {
                        let len = attr.value.len();
                        own.read = own.read.saturating_add(len as u64);
                        // A `text-decoration` is read once (`Document::read_decorations`).
                        if len > LONG_VALUE
                            && attr.name.is_presentation()
                            && attr.name != AId::TextDecoration
                        {
                            own.inherited = own.inherited.saturating_add(len as u64);
                        }
                    }
                }
            }
            all = all.saturating_add(own.read);
            nodes.push(own);
        }
        if all > MAX_BYTES {
            return Err(too_many_bytes());
        }
        Ok(Self(nodes))
    }

    fn of(&self, node: SvgNode) -> u64 {
        self.0[node.id().get_usize()].read
    }

    /// The long values the content of `node` inherits.
    fn inherited(&self, node: SvgNode) -> u64 {
        self.0[node.id().get_usize()].inherited
    }
}

/// Measures what `doc` draws; an error when that is over a limit. `images`: what the SVG images
/// draw, by their `href`.
pub(crate) fn drawn(
    doc: &Document,
    read: &Read,
    max_depth: u32,
    images: &HashMap<String, Drawn>,
) -> Result<Drawn, Error> {
    let any = |of: fn(EId) -> bool| {
        doc.links
            .values()
            .any(|id| doc.get(*id).tag_name().is_some_and(of))
    };
    let mut walk = Walk {
        read,
        max_depth,
        images,
        paints: any(|tag| tag.is_paint_server()),
        markers: any(|tag| tag == EId::Marker),
        known: HashMap::new(),
    };
    Ok(walk.element(doc.root_element(), 0, false)?.drawn)
}

#[derive(Clone, Copy, Default)]
struct Cost {
    drawn: Drawn,
    /// How often it paints with `context-fill` or `context-stroke`: with a paint of whatever
    /// element uses it.
    context: u64,
}

impl Cost {
    /// The cost seen from one level above.
    fn below(mut self) -> Self {
        self.drawn.depth += 1;
        self
    }

    /// Adds what is drawn `times` times.
    fn add(&mut self, other: Cost, times: u64) -> Result<(), Error> {
        if times == 0 {
            return Ok(());
        }
        let own = &mut self.drawn;
        let more = |own: u64, other: u64| own.saturating_add(other.saturating_mul(times));
        own.elements = more(own.elements, other.drawn.elements);
        own.bytes = more(own.bytes, other.drawn.bytes);
        own.depth = own.depth.max(other.drawn.depth);
        self.context = more(self.context, other.context);
        if own.elements > MAX_ELEMENTS {
            Err(too_many_elements())
        } else if own.bytes > MAX_BYTES {
            Err(too_many_bytes())
        } else {
            Ok(())
        }
    }
}

struct Walk<'d> {
    read: &'d Read,
    max_depth: u32,
    images: &'d HashMap<String, Drawn>,
    /// Whether the document has paint servers, and markers: without, no property is looked up.
    paints: bool,
    markers: bool,
    /// The referenced elements measured so far: the resource, or (`true`) only its content, which
    /// others may take over by `href`.
    known: HashMap<(NodeId, bool), Cost>,
}

/// Every call is a level deeper, so the recursion ends at `max_depth`.
impl Walk<'_> {
    /// `node` drawn at `level`; `clip`: in a clip path, where only clip paths are followed.
    fn element(&mut self, node: SvgNode, level: u32, clip: bool) -> Result<Cost, Error> {
        if level > self.max_depth {
            return Err(too_deep(self.max_depth));
        }
        let mut cost = Cost {
            drawn: Drawn {
                elements: 1,
                depth: 1,
                bytes: self.read.of(node),
            },
            context: 0,
        };
        for child in node.children() {
            if child.is_text() {
                cost.drawn.bytes = cost.drawn.bytes.saturating_add(self.read.of(child));
            }
        }
        self.children(node, level, clip, &mut cost)?;

        if let Some(link) = link(node, AId::ClipPath, EId::ClipPath) {
            let used = self.resource(link, level + 1)?;
            cost.add(used.below(), 1)?;
        }
        if node.tag_name() == Some(EId::Text) {
            self.text(node, level, clip, &mut cost)?;
        }
        if clip {
            return Ok(cost);
        }
        if let Some(link) = link(node, AId::Mask, EId::Mask) {
            let used = self.resource(link, level + 1)?;
            cost.add(used.below(), 1)?;
        }
        if let Some(value) = node.attribute::<&str>(AId::Filter) {
            for filter in svgtypes::FilterValueListParser::from(value).flatten() {
                if let svgtypes::FilterValue::Url(id) = filter {
                    let link = node.document().element_by_id(id);
                    if let Some(link) = link.filter(|n| n.tag_name() == Some(EId::Filter)) {
                        let used = self.resource(link, level + 1)?;
                        cost.add(used.below(), 1)?;
                    }
                }
            }
        }
        match node.tag_name() {
            Some(EId::Use) if self.paints => {
                let paint = self.paints(node, level)?;
                let context = std::mem::take(&mut cost.context);
                // Converted once, also when nothing takes it.
                cost.add(paint.below(), context.max(1))?;
            }
            Some(EId::Image) => self.image(node, level, &mut cost)?,
            Some(
                EId::Rect
                | EId::Circle
                | EId::Ellipse
                | EId::Line
                | EId::Polyline
                | EId::Polygon
                | EId::Path,
            ) => {
                let paint = self.paints(node, level)?.below();
                cost.add(paint, 1)?;
                if self.markers {
                    self.markers(node, level, paint, &mut cost)?;
                }
            }
            _ => {}
        }
        Ok(cost)
    }

    /// Adds the children of `parent` that are drawn with it.
    fn children(
        &mut self,
        parent: SvgNode,
        level: u32,
        clip: bool,
        cost: &mut Cost,
    ) -> Result<(), Error> {
        for child in parent.children() {
            let Some(tag) = child.tag_name() else {
                continue;
            };
            // A `use` holds a copy of the `symbol` it draws, whatever its `display`.
            let symbol = tag == EId::Symbol && parent.tag_name() == Some(EId::Use);
            let drawn = tag.is_graphic()
                || matches!(
                    tag,
                    EId::G | EId::Switch | EId::Svg | EId::Tspan | EId::TextPath
                );
            if symbol || (drawn && child.attribute(AId::Display) != Some("none")) {
                let drawn = self.element(child, level + 1, clip)?;
                cost.add(drawn.below(), 1)?;
            }
        }
        Ok(())
    }

    /// A referenced clip path, mask, marker, paint server or filter.
    fn resource(&mut self, node: SvgNode, level: u32) -> Result<Cost, Error> {
        if let Some(cost) = self.known((node.id(), false), level)? {
            return Ok(cost);
        }
        let gradient = node
            .tag_name()
            .is_some_and(|t| t.is_paint_server() && t != EId::Pattern);
        let mut cost = Cost {
            drawn: Drawn {
                elements: u64::from(!gradient),
                depth: 1,
                bytes: 0,
            },
            context: 0,
        };
        // Attributes and content come from the elements along `href`.
        let mut content = None;
        for (above, link) in (0..).zip(node.href_iter()) {
            // Something else in the chain ends it.
            let other = if gradient {
                !link
                    .tag_name()
                    .is_some_and(|t| t.is_paint_server() && t != EId::Pattern)
            } else {
                link.tag_name() != node.tag_name()
            };
            if other {
                break;
            }
            if level + above > self.max_depth {
                return Err(too_deep(self.max_depth));
            }
            // A gradient is converted once for all that use it.
            let bytes = if gradient {
                ELEMENT_BYTES
            } else {
                self.read.of(link)
            };
            cost.drawn.bytes = cost.drawn.bytes.saturating_add(bytes);
            cost.drawn.depth = above + 1;
            if content.is_none() && link.has_children() {
                content = Some(link);
            }
            if !gradient && !matches!(node.tag_name(), Some(EId::Pattern | EId::Filter)) {
                break;
            }
        }
        if let Some(content) = content {
            let content = self.content(content, level)?;
            cost.add(content, 1)?;
        }
        for tag in [EId::ClipPath, EId::Mask] {
            let aid = if tag == EId::Mask {
                AId::Mask
            } else {
                AId::ClipPath
            };
            if node.tag_name() == Some(tag) {
                if let Some(link) = link(node, aid, tag) {
                    let used = self.resource(link, level + 1)?;
                    cost.add(used.below(), 1)?;
                }
            }
        }
        self.known.insert((node.id(), false), cost);
        Ok(cost)
    }

    /// The content of a resource at `level`, which counts as its first level.
    fn content(&mut self, node: SvgNode, level: u32) -> Result<Cost, Error> {
        if let Some(cost) = self.known((node.id(), true), level)? {
            return Ok(cost);
        }
        let mut cost = Cost {
            drawn: Drawn {
                depth: 1,
                ..Drawn::default()
            },
            context: 0,
        };
        match node.tag_name() {
            Some(EId::Filter) => {
                for child in node.descendants().skip(1).filter(SvgNode::is_element) {
                    let own = Drawn {
                        elements: 1,
                        depth: 0,
                        bytes: self.read.of(child),
                    };
                    cost.add(
                        Cost {
                            drawn: own,
                            context: 0,
                        },
                        1,
                    )?;
                    if child.tag_name() != Some(EId::FeImage) {
                        continue;
                    }
                    match child.try_attribute::<SvgNode>(AId::Href) {
                        Some(link) => {
                            // Nothing else is drawn.
                            if !link.tag_name().is_some_and(|tag| {
                                tag.is_graphic() || matches!(tag, EId::G | EId::Switch | EId::Svg)
                            }) {
                                continue;
                            }
                            let key = (link.id(), false);
                            let used = match self.known(key, level + 1)? {
                                Some(cost) => cost,
                                None => self.element(link, level + 1, false)?,
                            };
                            self.known.insert(key, used);
                            cost.add(used.below(), 1)?;
                        }
                        None => self.image(child, level, &mut cost)?,
                    }
                }
            }
            Some(EId::LinearGradient | EId::RadialGradient | EId::ConicGradient) => {
                // Its stops are copied for each use.
                cost.drawn.bytes = node.children().count() as u64;
            }
            tag => self.children(node, level, tag == Some(EId::ClipPath), &mut cost)?,
        }
        self.known.insert((node.id(), true), cost);
        Ok(cost)
    }

    fn known(&self, key: (NodeId, bool), level: u32) -> Result<Option<Cost>, Error> {
        let known = self.known.get(&key).copied();
        if level.saturating_add(known.map_or(1, |c| c.drawn.depth)) - 1 > self.max_depth {
            return Err(too_deep(self.max_depth));
        }
        Ok(known)
    }

    /// The fill and the stroke of a shape, a text or a `use`.
    fn paints(&mut self, node: SvgNode, level: u32) -> Result<Cost, Error> {
        let mut cost = Cost::default();
        if !self.paints {
            return Ok(cost);
        }
        for aid in [AId::Fill, AId::Stroke] {
            let Some(value) = node.find_attribute::<&str>(aid) else {
                continue;
            };
            match svgtypes::Paint::from_str(value) {
                Ok(svgtypes::Paint::FuncIRI(id, _)) => {
                    let link = node.document().element_by_id(id);
                    let server = |n: &SvgNode| n.tag_name().is_some_and(|t| t.is_paint_server());
                    if let Some(link) = link.filter(server) {
                        let used = self.resource(link, level + 1)?;
                        cost.add(used, 1)?;
                    }
                }
                Ok(svgtypes::Paint::ContextFill | svgtypes::Paint::ContextStroke) => {
                    cost.context += 1;
                }
                _ => {}
            }
        }
        Ok(cost)
    }

    /// Adds the markers of a shape painted with `paint`, one at every vertex for `marker-mid`.
    fn markers(
        &mut self,
        node: SvgNode,
        level: u32,
        paint: Cost,
        cost: &mut Cost,
    ) -> Result<(), Error> {
        for aid in [AId::MarkerStart, AId::MarkerMid, AId::MarkerEnd] {
            let link = node.find_attribute::<SvgNode>(aid);
            let Some(link) = link.filter(|n| n.tag_name() == Some(EId::Marker)) else {
                continue;
            };
            let times = if aid == AId::MarkerMid {
                vertices(node)
            } else {
                1
            };
            let mut marker = self.resource(link, level + 1)?;
            let context = std::mem::take(&mut marker.context);
            cost.add(marker.below(), times)?;
            cost.add(paint, times.saturating_mul(context))?;
        }
        Ok(())
    }

    /// Adds what laying out `text` and painting its parts takes besides its characters; `clip`: it
    /// is not painted.
    fn text(
        &mut self,
        text: SvgNode,
        level: u32,
        clip: bool,
        cost: &mut Cost,
    ) -> Result<(), Error> {
        let mut line = Line::default();
        let above = Above {
            clip,
            ..Above::default()
        };
        self.text_in(text, level, above, &mut line, cost)?;
        line.end(cost)
    }

    fn text_in(
        &mut self,
        node: SvgNode,
        level: u32,
        mut above: Above,
        line: &mut Line,
        cost: &mut Cost,
    ) -> Result<(), Error> {
        if node.tag_name() == Some(EId::TextPath) {
            line.end(cost)?;
            let inline = node.attribute::<&str>(AId::Path).map_or(0, str::len) as u64;
            let link = node.attribute::<SvgNode>(AId::Href);
            above.path = inline.saturating_add(link.map_or(0, |link| self.read.of(link)));
            add_bytes(cost, above.path, 1)?;
        } else {
            let list = |aid| {
                let value = node.attribute::<&str>(aid).unwrap_or("");
                svgtypes::LengthListParser::from(value).count() as u64
            };
            let positions = list(AId::X).max(list(AId::Y));
            if positions > 0 {
                line.end(cost)?;
                above.positions = above.positions.saturating_add(positions);
            }
        }
        above.font |= above.depth > 0 && FONT.iter().any(|aid| node.has_attribute(*aid));
        for child in node.children() {
            if child.is_element() {
                let inner = Above {
                    depth: above.depth + 1,
                    ..above
                };
                self.text_in(child, level + 1, inner, line, cost)?;
                continue;
            }
            let chars = child.text().chars().count() as u64;
            if chars == 0 {
                continue;
            }
            line.chars += chars;
            line.parts += 1;
            line.fonts |= above.font;
            // Each character with a position starts a part of its own, which walks the path again.
            let positioned = above.positions.min(chars);
            let parts = 1 + positioned;
            // Baseline shifts are kept for each `tspan` around it, and may need their font sizes.
            let nesting = u64::from(above.depth) * u64::from(level);
            let part = PART_BYTES + nesting + self.read.inherited(node);
            add_bytes(cost, part, parts)?;
            add_bytes(cost, above.path, positioned)?;
            add_bytes(cost, above.path, chars / 64)?;
            if above.clip || !self.paints {
                continue;
            }
            // Drawn as one path, split by the glyphs that have colours of their own.
            let split = child.text().chars().filter(|c| may_have_colours(*c));
            let paint = self.paints(node, level)?.below();
            cost.add(paint, parts.saturating_add(split.count() as u64))?;
            for line in 0..DECORATIONS.len() {
                if let Some(from) = node.decorated_by(line) {
                    let paint = self.paints(from, level)?.below();
                    cost.add(paint, parts)?;
                }
            }
        }
        if node.tag_name() == Some(EId::TextPath) {
            line.end(cost)?;
        }
        Ok(())
    }

    fn image(&mut self, node: SvgNode, level: u32, cost: &mut Cost) -> Result<(), Error> {
        let href = node.try_attribute::<&str>(AId::Href);
        let Some(drawn) = href.and_then(|href| self.images.get(href)) else {
            return Ok(());
        };
        if level.saturating_add(drawn.depth) > self.max_depth {
            return Err(too_deep(self.max_depth));
        }
        cost.add(
            Cost {
                drawn: *drawn,
                context: 0,
            }
            .below(),
            1,
        )
    }
}

/// What the elements of a text around one of its parts set for it.
#[derive(Clone, Copy, Default)]
struct Above {
    clip: bool,
    /// How many `tspan` and `textPath` are around it.
    depth: u32,
    /// The characters that have a position (`x`, `y`).
    positions: u64,
    /// Whether a `tspan` sets the font.
    font: bool,
    /// The bytes of the path it runs along.
    path: u64,
}

/// The part of a text up to the next position, which is shaped as one.
#[derive(Default)]
struct Line {
    chars: u64,
    parts: u64,
    /// Whether its parts may differ in their font.
    fonts: bool,
}

impl Line {
    fn end(&mut self, cost: &mut Cost) -> Result<(), Error> {
        let line = std::mem::take(self);
        if line.fonts {
            add_bytes(cost, line.chars.saturating_mul(SHAPED_BYTES), line.parts)?;
        }
        Ok(())
    }
}

/// What the font, the shaping or the baseline of a text depends on.
const FONT: [AId; 13] = [
    AId::AlignmentBaseline,
    AId::BaselineShift,
    AId::DominantBaseline,
    AId::FontFamily,
    AId::FontKerning,
    AId::FontOpticalSizing,
    AId::FontSize,
    AId::FontStretch,
    AId::FontStyle,
    AId::FontVariant,
    AId::FontVariationSettings,
    AId::FontWeight,
    AId::Kerning,
];

fn add_bytes(cost: &mut Cost, bytes: u64, times: u64) -> Result<(), Error> {
    let drawn = Drawn {
        bytes,
        ..Drawn::default()
    };
    cost.add(Cost { drawn, context: 0 }, times)
}

/// Whether a colour font may draw the character in its own colours: the emoji, with the digits and
/// signs that keycaps are made of, and the symbols around them.
fn may_have_colours(c: char) -> bool {
    matches!(
        c,
        '#' | '*' | '0'..='9' | '\u{A9}' | '\u{AE}' | '\u{203C}' | '\u{2049}' | '\u{2100}'..='\u{2BFF}' | '\u{3030}' | '\u{303D}'
            | '\u{3297}' | '\u{3299}' | '\u{1F000}'..='\u{1FFFF}'
    )
}

/// The element of `tag` that `aid` refers to; a reference that closes a cycle is none.
fn link<'a, 'input: 'a>(
    node: SvgNode<'a, 'input>,
    aid: AId,
    tag: EId,
) -> Option<SvgNode<'a, 'input>> {
    node.attribute::<SvgNode>(aid)
        .filter(|link| link.tag_name() == Some(tag))
}

/// At least as many vertices as the path of a shape has.
fn vertices(node: SvgNode) -> u64 {
    let count = match node.tag_name() {
        Some(EId::Path) => node.attribute::<&str>(AId::D).map_or(0, |d| {
            svgtypes::SimplifyingPathParser::from(d)
                .take_while(Result::is_ok)
                .count()
        }),
        Some(EId::Polyline | EId::Polygon) => node
            .attribute::<&str>(AId::Points)
            .map_or(0, |points| svgtypes::PointsParser::from(points).count()),
        // At most the corners and sides of a rounded rectangle.
        _ => 10,
    };
    count as u64
}
