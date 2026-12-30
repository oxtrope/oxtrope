// Oxtrope: this file is not part of upstream.

//! The memory a render takes for the pixmaps that are open at once.
//!
//! Every isolated group, mask, clip path with a clip path of its own, pattern and SVG image is
//! drawn on a pixmap that stays until what is inside it is drawn, so groups inside groups hold one
//! each. This walks a tree as the renderer does, with the places the renderer uses, and draws
//! nothing.

use crate::render::{Context, layer_place};

/// The bytes of the pixmaps open at the same time inside `group`, at most, drawn with `ctx` on a
/// pixmap of the size of its `needed_bbox`.
pub fn nodes(group: &usvg::Group, ctx: &Context, transform: tiny_skia::Transform) -> u64 {
    let mut most = 0;
    for node in group.children() {
        let bytes = match node {
            usvg::Node::Group(group) => self::group(group, ctx, transform),
            usvg::Node::Path(path) if path.is_visible() => {
                let paints = [
                    path.fill().map(|f| f.paint()),
                    path.stroke().map(|s| s.paint()),
                ];
                let bytes = paints
                    .into_iter()
                    .flatten()
                    .map(|p| pattern(p, ctx, transform));
                bytes.max().unwrap_or(0)
            }
            usvg::Node::Path(_) => 0,
            usvg::Node::Image(image) => match image.kind() {
                usvg::ImageKind::SVG(tree) if image.is_visible() => {
                    size(ctx.needed_bbox).saturating_add(nodes(tree.root(), ctx, transform))
                }
                // A raster image is decoded with nothing open inside it.
                _ => 0,
            },
            usvg::Node::Text(text) => self::group(text.flattened(), ctx, transform),
        };
        most = most.max(bytes);
    }
    most
}

fn size(rect: tiny_skia::IntRect) -> u64 {
    pixels(rect.width(), rect.height())
}

fn pixels(width: u32, height: u32) -> u64 {
    u64::from(width) * u64::from(height) * tiny_skia::BYTES_PER_PIXEL as u64
}

fn group(group: &usvg::Group, ctx: &Context, transform: tiny_skia::Transform) -> u64 {
    let transform = transform.pre_concat(group.transform());
    if !group.should_isolate() {
        return nodes(group, ctx, transform);
    }
    let Some(place) = layer_place(group, ctx, transform) else {
        return 0;
    };
    let (ctx, transform) = (&place.ctx, place.transform);
    let layer = size(place.whole);
    let mut inside = nodes(group, ctx, transform);
    for filter in group.filters() {
        inside = inside.max(self::filter(filter, ctx, transform));
    }
    if let Some(path) = group.clip_path() {
        inside = inside.max(clip(path, layer));
    }
    if let Some(mask) = group.mask() {
        inside = inside.max(self::mask(mask, ctx, transform));
    }
    layer.saturating_add(inside)
}

fn mask(mask: &usvg::Mask, ctx: &Context, transform: tiny_skia::Transform) -> u64 {
    // Its content, or the mask of the mask.
    let mut inside = nodes(mask.root(), ctx, transform);
    if let Some(mask) = mask.mask() {
        inside = inside.max(self::mask(mask, ctx, transform));
    }
    size(ctx.needed_bbox).saturating_add(inside)
}

/// `layer`: the bytes of a pixmap of the clipped layer, the size of all of them.
fn clip(path: &usvg::ClipPath, layer: u64) -> u64 {
    fn children(parent: &usvg::Group, layer: u64) -> u64 {
        let inside = |node: &usvg::Node| match node {
            usvg::Node::Group(group) => {
                let inside = children(group, layer);
                match group.clip_path() {
                    Some(path) => layer.saturating_add(inside.max(clip(path, layer))),
                    None => inside,
                }
            }
            usvg::Node::Text(text) => children(text.flattened(), layer),
            _ => 0,
        };
        parent.children().iter().map(inside).max().unwrap_or(0)
    }
    let own = layer.saturating_add(children(path.root(), layer));
    own.max(path.clip_path().map_or(0, |path| clip(path, layer)))
}

fn pattern(paint: &usvg::Paint, ctx: &Context, transform: tiny_skia::Transform) -> u64 {
    let usvg::Paint::Pattern(pattern) = paint else {
        return 0;
    };
    let Some((size, ctx, transform)) = crate::path::pattern_place(pattern, ctx, transform) else {
        return 0;
    };
    pixels(size.width(), size.height()).saturating_add(nodes(pattern.root(), &ctx, transform))
}

fn filter(filter: &usvg::filter::Filter, ctx: &Context, transform: tiny_skia::Transform) -> u64 {
    let (sx, sy) = transform.get_scale();
    let to_px = filtra::Transform::new(sx, sy, transform.tx, transform.ty);
    let layer = ctx.needed_bbox;
    let plan = filtra::Plan::new(filter, to_px, layer.width(), layer.height());
    let buffers = (plan.buffer_count() as u64)
        .saturating_mul(plan.buffer_size())
        .saturating_mul(tiny_skia::BYTES_PER_PIXEL as u64);
    let mut inside = 0;
    for (node, subregion) in filter.nodes().iter().zip(filter.subregions()) {
        if let filtra::types::Primitive::Image(root) = &node.primitive {
            // The renderer cuts it to the px of the subregion, which are px of the layer.
            let at = tiny_skia::Transform::from_row(
                sx,
                0.0,
                0.0,
                sy,
                subregion.x * sx + transform.tx,
                subregion.y * sy + transform.ty,
            );
            let ctx = Context {
                max_bbox: layer,
                needed_bbox: layer,
                origin: (0, 0),
                area: None,
                skipped: None,
            };
            inside = inside.max(nodes(root, &ctx, at));
        }
    }
    buffers.saturating_add(inside)
}
