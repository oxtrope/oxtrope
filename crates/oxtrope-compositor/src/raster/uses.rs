//! What the `<use>` elements of an SVG document reach, worked out once in time linear in the size
//! of the document, whatever they point at: groups that each hold two `<use>` of the group before
//! make a small document of exponentially many paths, so nothing here follows a path twice.

use roxmltree::{Document, Node, NodeId};

use super::svg::SVG_NS;

/// The deepest an element may be nested, the outermost `<svg>` counted: the limit of `usvg`
/// (`usvg::DEFAULT_MAX_DEPTH`), whose parser and converter recurse once or more per level.
/// `MAX_SVG_DEPTH` in `packages/2d/src/svg.ts` is the same number.
pub(crate) const MAX_DEPTH: u32 = usvg::DEFAULT_MAX_DEPTH;

/// The most elements a document may have once every `<use>` stands for what it references: the
/// limit of `usvg`'s parser.
pub(crate) const MAX_ELEMENTS: u64 = 1_000_000;

/// The most nodes stepped over to follow every `<use>`: `usvg` reads the whole subtree of what each
/// one references, drawn or not (editor data, comments), and so does the pre-pass for the fonts.
/// 4 to 40 ns a node, so at most about 2 s; a drawing of 20,000 elements with as many uses takes under a
/// million.
pub(crate) const MAX_STEPS: u64 = 50_000_000;

/// What is reachable from a vertex of the reference graph.
#[derive(Debug, Clone, Copy, Default)]
struct Reach {
    /// A `<text>`.
    text: bool,
    /// The vertex is on a reference cycle.
    on_cycle: bool,
    /// A reference cycle.
    cycle: bool,
    /// The elements `usvg` makes of it, every `<use>` expanded; of no meaning with a cycle.
    elements: u64,
    /// The levels of those elements; a `<use>` takes two, as `usvg` counts.
    depth: u32,
    /// The nodes in what each `<use>` of those references, all of them each time.
    steps: u64,
}

impl Reach {
    fn add(&mut self, other: Self) {
        self.text |= other.text;
        self.cycle |= other.cycle;
        self.elements = self.elements.saturating_add(other.elements);
        self.depth = self.depth.max(other.depth);
        self.steps = self.steps.saturating_add(other.steps);
    }
}

/// The reference graph of a document. Its vertices: each element, which leads to its children and
/// (a `<use>`) to its reference; and each `<use>`'s reference, which leads to the element it names.
/// So a use is on a cycle when its reference comes back to it, not when only its own children do.
/// An undrawn element leads nowhere; one inside it is reached by a reference only.
#[derive(Debug, Default)]
pub(crate) struct Uses {
    /// By [`vertex`].
    reach: Vec<Reach>,
    root: usize,
}

/// The vertex of an element, or of its reference.
fn vertex(id: NodeId, reference: bool) -> usize {
    id.get_usize() * 2 + usize::from(reference)
}

pub(crate) fn is_use(node: Node<'_, '_>) -> bool {
    node.tag_name().name() == "use" && node.tag_name().namespace() == Some(SVG_NS)
}

/// A vertex on the way of the walk.
struct Step<'a, 'i> {
    node: Node<'a, 'i>,
    reference: bool,
    /// The next child element to visit.
    child: Option<Node<'a, 'i>>,
    /// The vertex after the children: a `<use>`'s reference, or the element a reference names.
    last: Option<(Node<'a, 'i>, bool)>,
    /// The lowest visit number reachable (Tarjan's strongly connected components).
    low: u32,
}

impl Step<'_, '_> {
    fn vertex(&self) -> usize {
        vertex(self.node.id(), self.reference)
    }
}

impl Uses {
    /// `target` is the element a `<use>` references; `undrawn`: nothing reads the element's content.
    pub(crate) fn new<'a, 'i>(
        doc: &'a Document<'i>,
        target: impl Fn(Node<'a, 'i>) -> Option<Node<'a, 'i>>,
        undrawn: impl Fn(Node<'a, 'i>) -> bool,
    ) -> Self {
        let root = doc.root_element();
        let vertices = doc.descendants().count() * 2;
        let mut reach = vec![Reach::default(); vertices];
        // The nodes of each subtree; a parent comes before its children.
        let mut nodes = vec![1u64; vertices / 2];
        for node in doc.descendants().rev() {
            if let Some(parent) = node.parent() {
                nodes[parent.id().get_usize()] += nodes[node.id().get_usize()];
            }
        }
        // Visit numbers from 1 in visiting order (0: not visited), `DONE` once the vertex's
        // component is known.
        const DONE: u32 = u32::MAX;
        let mut visit = vec![0u32; vertices];
        let mut visits = 0;
        let mut component: Vec<usize> = Vec::new();
        let mut way: Vec<Step<'a, 'i>> = Vec::new();
        let mut next = Some((root, false));
        loop {
            if let Some((node, reference)) = next.take() {
                let v = vertex(node.id(), reference);
                if visit[v] == 0 {
                    visits += 1;
                    visit[v] = visits;
                    component.push(v);
                    let (child, last) = if reference {
                        (None, target(node).map(|t| (t, false)))
                    } else if undrawn(node) {
                        (None, None)
                    } else {
                        let used = (is_use(node) && target(node).is_some()).then_some((node, true));
                        (node.first_element_child(), used)
                    };
                    reach[v].text = !reference
                        && node.tag_name().name() == "text"
                        && node.tag_name().namespace() == Some(SVG_NS);
                    way.push(Step {
                        node,
                        reference,
                        child,
                        last,
                        low: visits,
                    });
                } else if let Some(from) = way.last_mut() {
                    if visit[v] == DONE {
                        let found = reach[v];
                        reach[from.vertex()].add(found);
                    } else {
                        from.low = from.low.min(visit[v]);
                    }
                }
            }
            let Some(step) = way.last_mut() else { break };
            if let Some(child) = step.child {
                step.child = child.next_sibling_element();
                next = Some((child, false));
                continue;
            }
            next = step.last.take();
            if next.is_some() {
                continue;
            }
            // Every way out of the vertex is walked.
            let (node, reference, v, low) = (step.node, step.reference, step.vertex(), step.low);
            way.pop();
            if reference || !undrawn(node) {
                let own = &mut reach[v];
                own.elements = own.elements.saturating_add(u64::from(!reference));
                own.depth += 1;
                if let Some(target) = reference.then(|| target(node)).flatten() {
                    own.steps = own.steps.saturating_add(nodes[target.id().get_usize()]);
                }
            }
            if low == visit[v] {
                let first = component.iter().rposition(|&c| c == v).unwrap_or(0);
                let cycle = component.len() - first > 1;
                for c in component.drain(first..) {
                    visit[c] = DONE;
                    let r = &mut reach[c];
                    r.on_cycle = cycle;
                    r.cycle |= cycle;
                }
            }
            if let Some(from) = way.last_mut() {
                if visit[v] == DONE {
                    let found = reach[v];
                    reach[from.vertex()].add(found);
                } else {
                    from.low = from.low.min(low);
                }
            }
        }
        Self {
            reach,
            root: vertex(root.id(), false),
        }
    }

    /// Whether a `<use>` is on a reference cycle: following the references of the uses in each
    /// referenced subtree comes back to it.
    pub(crate) fn on_cycle(&self, node: Node<'_, '_>) -> bool {
        self.reach[vertex(node.id(), true)].on_cycle
    }

    /// Whether what the document draws reaches a reference cycle.
    pub(crate) fn cyclic(&self) -> bool {
        self.reach.get(self.root).is_some_and(|r| r.cycle)
    }

    /// Whether an element's subtree draws text: a `<text>` in it, or in what a `<use>` in it
    /// references.
    pub(crate) fn has_text(&self, node: Node<'_, '_>) -> bool {
        self.reach[vertex(node.id(), false)].text
    }

    /// Why `usvg` would refuse the document with every `<use>` expanded, told before anything
    /// expands one. Nothing for a [`Self::cyclic`] document, which has no size: no `<use>` of it
    /// may be followed.
    pub(crate) fn refused(&self) -> Option<String> {
        let all = self.reach[self.root];
        if all.cycle {
            None
        } else if all.depth > MAX_DEPTH {
            Some(format!(
                "its <use> references nest elements more than {MAX_DEPTH} deep, the limit (a <use> counts as two levels)"
            ))
        } else if all.elements > MAX_ELEMENTS {
            Some(format!(
                "its <use> references draw more than {MAX_ELEMENTS} elements, the limit"
            ))
        } else if all.steps > MAX_STEPS {
            Some(format!(
                "its <use> references step over more than {MAX_STEPS} nodes, the limit (undrawn ones count, each time a <use> references what holds them)"
            ))
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    fn by_id<'a, 'i>(node: Node<'a, 'i>) -> Option<Node<'a, 'i>> {
        let id = node.attribute("href")?;
        node.document()
            .descendants()
            .find(|n| n.attribute("id") == Some(id))
    }

    fn is_title(node: Node<'_, '_>) -> bool {
        node.tag_name().name() == "title"
    }

    /// The drawn elements of a subtree.
    fn drawn<'a, 'i>(node: Node<'a, 'i>, out: &mut Vec<Node<'a, 'i>>) {
        if !is_title(node) {
            out.push(node);
            node.children().for_each(|c| drawn(c, out));
        }
    }

    /// What `start` leads to: its subtree, or a `<use>`'s reference, then every reference.
    fn followed<'a, 'i>(start: Node<'a, 'i>, reference: bool) -> HashSet<Node<'a, 'i>> {
        let mut seen = HashSet::new();
        let mut todo = vec![if reference { by_id(start) } else { Some(start) }];
        while let Some(node) = todo.pop() {
            let mut subtree = Vec::new();
            node.into_iter().for_each(|n| drawn(n, &mut subtree));
            for n in subtree {
                if seen.insert(n) && is_use(n) {
                    todo.push(by_id(n));
                }
            }
        }
        seen
    }

    /// Small documents of random nesting and references, against following each use on its own.
    #[test]
    fn the_walk_finds_what_following_each_use_finds() {
        let mut seed = 1u32;
        let mut random = move |n: u32| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 16) % n
        };
        let (mut cyclic, mut acyclic) = (0, 0);
        for _ in 0..4000 {
            let mut text = format!(r#"<svg xmlns="{SVG_NS}">"#);
            let mut open = Vec::new();
            for id in 0..random(12) {
                let name = ["g", "use", "use", "text", "title"][random(5) as usize];
                text += &format!(r#"<{name} id="{id}" href="{}">"#, random(14));
                open.push(name);
                while !open.is_empty() && random(3) > 0 {
                    text += &format!("</{}>", open.pop().unwrap());
                }
            }
            while let Some(name) = open.pop() {
                text += &format!("</{name}>");
            }
            text += "</svg>";
            let doc = Document::parse(&text).unwrap();
            let uses = Uses::new(&doc, by_id, is_title);
            let all = followed(doc.root_element(), false);
            let on_cycle = |n: &Node<'_, '_>| is_use(*n) && followed(*n, true).contains(n);
            for node in all.iter().filter(|n| is_use(**n)) {
                assert_eq!(uses.on_cycle(*node), on_cycle(node), "{text}");
            }
            assert_eq!(uses.cyclic(), all.iter().any(on_cycle), "{text}");
            if uses.cyclic() {
                cyclic += 1;
                continue;
            }
            acyclic += 1;
            for node in all {
                let reached = followed(node, false);
                let draws = |n: &Node<'_, '_>| n.tag_name().name() == "text";
                assert_eq!(uses.has_text(node), reached.iter().any(draws), "{text}");
            }
        }
        assert!(cyclic > 100 && acyclic > 100, "{cyclic}, {acyclic}");
    }
}
