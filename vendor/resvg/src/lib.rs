// Copyright 2017 the Resvg Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

/*!
[resvg](https://github.com/linebender/resvg) is an SVG rendering library.
*/

#![forbid(unsafe_code)]
#![warn(missing_docs)]
#![allow(clippy::field_reassign_with_default)]
#![allow(clippy::identity_op)]
#![allow(clippy::too_many_arguments)]
#![allow(clippy::uninlined_format_args)]
#![allow(clippy::upper_case_acronyms)]
#![allow(clippy::wrong_self_convention)]

pub use tiny_skia;
pub use usvg;

mod clip;
mod filter;
mod geom;
mod image;
mod mask;
mod memory;
mod path;
mod render;

/// Renders a tree onto the pixmap.
///
/// `transform` will be used as a root transform.
/// Can be used to position SVG inside the `pixmap`.
///
/// The produced content is in the sRGB color space.
pub fn render(
    tree: &usvg::Tree,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) {
    let max_bbox = max_filter_bbox(pixmap.width(), pixmap.height());
    render_window(tree, transform, max_bbox, (0, 0), pixmap);
}

/// Oxtrope: renders the part of a canvas that starts at `origin` and has the size of `pixmap`.
///
/// `transform` maps the tree onto the canvas, and filter regions are cut to `max_bbox` (canvas px,
/// [`max_filter_bbox`]), so neither follows the part. Isolated groups are laid out in canvas
/// coordinates.
pub fn render_window(
    tree: &usvg::Tree,
    transform: tiny_skia::Transform,
    max_bbox: tiny_skia::IntRect,
    origin: (u32, u32),
    pixmap: &mut tiny_skia::PixmapMut,
) {
    let area = tiny_skia::IntRect::from_xywh(0, 0, pixmap.width(), pixmap.height()).unwrap();
    render_area(tree, transform, max_bbox, origin, area, &Skipped::new(), pixmap);
}

/// Oxtrope: nodes to leave out, by their address in the tree.
pub type Skipped = std::collections::HashSet<*const usvg::Node>;

/// Oxtrope: [`render_window`] where only the px in `area` (pixmap px) matter, without the nodes
/// `skipped`, which are to draw nothing there: those px get the very bytes [`render_window`] gives
/// them, and the others are undefined. Every node and layer keeps its place and is drawn whole;
/// only what works px by px (a clip, a mask, a finished layer) is cut to `area`.
///
/// The content of a filter, a mask, a clip path or a pattern is always drawn whole, whatever of it
/// is `skipped`: name a node of the tree itself, outside a group with filters ([`Part`]).
pub fn render_area(
    tree: &usvg::Tree,
    transform: tiny_skia::Transform,
    max_bbox: tiny_skia::IntRect,
    origin: (u32, u32),
    area: tiny_skia::IntRect,
    skipped: &Skipped,
    pixmap: &mut tiny_skia::PixmapMut,
) {
    let origin = (origin.0 as i32, origin.1 as i32);
    let needed_bbox =
        tiny_skia::IntRect::from_xywh(origin.0, origin.1, pixmap.width(), pixmap.height()).unwrap();
    let Some(area) = area
        .translate(origin.0, origin.1)
        .and_then(|area| area.intersect(&needed_bbox))
    else {
        return;
    };
    let ctx = render::Context {
        max_bbox,
        needed_bbox,
        origin,
        area: Some(area),
        skipped: Some(skipped),
    };
    render::render_nodes(tree.root(), &ctx, transform, pixmap);
    // Oxtrope: the thin-stroke coverage is kept only within a render.
    path::release_coverage();
}

/// Oxtrope: the bytes of the pixmaps that [`render_window`] would have open at the same time for a
/// canvas of `width × height` px, at most, besides the canvas itself: a layer for each isolated
/// group, mask, pattern and SVG image it is inside of. Draws nothing.
pub fn open_bytes(
    tree: &usvg::Tree,
    transform: tiny_skia::Transform,
    max_bbox: tiny_skia::IntRect,
    (width, height): (u32, u32),
) -> u64 {
    let Some(needed_bbox) = tiny_skia::IntRect::from_xywh(0, 0, width, height) else {
        return 0;
    };
    let ctx = render::Context {
        max_bbox,
        needed_bbox,
        origin: (0, 0),
        area: None,
        skipped: None,
    };
    memory::nodes(tree.root(), &ctx, transform)
}

/// Oxtrope: one step of drawing a tree: a path, an image, a text or an isolated group.
pub struct Part<'a> {
    /// What is drawn.
    pub node: &'a usvg::Node,
    /// The transform it is drawn under, a group's own not included.
    pub transform: tiny_skia::Transform,
    /// The steps of an isolated group without filters: each px of its layer depends only on what
    /// they draw at that px. Empty for any other node, which is one step.
    pub parts: Vec<Part<'a>>,
}

/// Oxtrope: the parts of `tree` under `transform`, in drawing order: the nodes of every group
/// that is not isolated, in place of the group.
pub fn parts(tree: &usvg::Tree, transform: tiny_skia::Transform) -> Vec<Part<'_>> {
    fn add<'a>(group: &'a usvg::Group, transform: tiny_skia::Transform, out: &mut Vec<Part<'a>>) {
        for node in group.children() {
            let mut parts = Vec::new();
            if let usvg::Node::Group(g) = node {
                let transform = transform.pre_concat(g.transform());
                if !g.should_isolate() {
                    add(g, transform, out);
                    continue;
                }
                if g.filters().is_empty() {
                    add(g, transform, &mut parts);
                }
            }
            out.push(Part { node, transform, parts });
        }
    }
    let mut out = Vec::new();
    add(tree.root(), transform, &mut out);
    out
}

impl Part<'_> {
    /// Bounds `[left, top, right, bottom]` of what the part draws, in canvas px, without the px
    /// that anti-aliasing and the rounding of a layer to whole px add (under 4 on each side). `None`
    /// when nothing is drawn.
    ///
    /// Never too small, unlike `usvg`'s layer bounding box, which measures a stroke at its own width
    /// (a thin one is drawn wider) and without its dashes. May be larger than the drawing: a stroke
    /// counts as if it had its longest join at every point of the path's bounds.
    pub fn drawn_bounds(&self) -> Option<[f32; 4]> {
        let mut bounds = render::DrawnBounds::default();
        bounds.add_node(self.node, self.transform);
        bounds.get()
    }

    /// How far (device px) the thin strokes in a group reach past the strokes `usvg` measured: with
    /// its layer bounding box and the transform, what decides where the group's layer lies. 0 for
    /// another node.
    pub fn thin_stroke_reach(&self) -> f32 {
        match self.node {
            usvg::Node::Group(g) => {
                render::thin_stroke_reach(g, self.transform.pre_concat(g.transform()))
            }
            _ => 0.0,
        }
    }
}

/// Renders a node onto the pixmap.
///
/// `transform` will be used as a root transform.
/// Can be used to position SVG inside the `pixmap`.
///
/// The expected pixmap size can be retrieved from `usvg::Node::abs_layer_bounding_box()`.
///
/// Returns `None` when `node` has a zero size.
///
/// The produced content is in the sRGB color space.
pub fn render_node(
    node: &usvg::Node,
    mut transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) -> Option<()> {
    let bbox = node.abs_layer_bounding_box()?;

    let max_bbox = max_filter_bbox(pixmap.width(), pixmap.height());

    transform = transform.pre_translate(-bbox.x(), -bbox.y());

    let ctx = render::Context {
        max_bbox,
        needed_bbox: tiny_skia::IntRect::from_xywh(0, 0, pixmap.width(), pixmap.height()).unwrap(),
        origin: (0, 0),
        area: None,
        skipped: None,
    };
    render::render_node(node, &ctx, transform, pixmap);
    // Oxtrope: the thin-stroke coverage is kept only within a render.
    path::release_coverage();

    Some(())
}

pub(crate) trait OptionLog {
    fn log_none<F: FnOnce()>(self, f: F) -> Self;
}

impl<T> OptionLog for Option<T> {
    #[inline]
    fn log_none<F: FnOnce()>(self, f: F) -> Self {
        self.or_else(|| {
            f();
            None
        })
    }
}

/// The box filter regions are cut to on a canvas of `width × height` px at (0, 0): two canvases more
/// on each side.
///
/// Oxtrope: public, for [`render_window`].
pub fn max_filter_bbox(width: u32, height: u32) -> tiny_skia::IntRect {
    tiny_skia::IntRect::from_xywh(
        i32::try_from(width).unwrap_or(i32::MAX).saturating_mul(-2),
        i32::try_from(height).unwrap_or(i32::MAX).saturating_mul(-2),
        width.saturating_mul(5),
        height.saturating_mul(5),
    )
    .unwrap_or_else(|| {
        tiny_skia::IntRect::from_ltrb(i32::MIN / 2, i32::MIN / 2, i32::MAX / 2, i32::MAX / 2)
            .unwrap()
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn max_filter_bbox_is_clamped() {
        let bbox = super::max_filter_bbox(u32::MAX, u32::MAX);
        assert_eq!(bbox.left(), i32::MIN / 2);
        assert_eq!(bbox.top(), i32::MIN / 2);
        assert_eq!(bbox.right(), i32::MAX / 2);
        assert_eq!(bbox.bottom(), i32::MAX / 2);
    }
}
