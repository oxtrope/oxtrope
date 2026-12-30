// Copyright 2018 the Resvg Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

use crate::OptionLog;

pub struct Context<'a> {
    pub max_bbox: tiny_skia::IntRect,
    /// The part of the target pixmap that contributes to the final image.
    pub needed_bbox: tiny_skia::IntRect,
    /// Oxtrope: where the target pixmap starts in the coordinates of the transforms and of both
    /// boxes: not 0 only for a window into a canvas (`crate::render_window`).
    pub origin: (i32, i32),
    /// Oxtrope: the px of `needed_bbox` that matter, in the same coordinates; all of them when
    /// `None` (`crate::render_area`).
    pub area: Option<tiny_skia::IntRect>,
    /// Oxtrope: nodes that draw nothing in `area`.
    pub skipped: Option<&'a crate::Skipped>,
}

impl Context<'_> {
    /// Oxtrope: `transform` onto the target pixmap itself.
    pub fn to_pixmap(&self, transform: tiny_skia::Transform) -> tiny_skia::Transform {
        if self.origin == (0, 0) {
            return transform;
        }
        transform.post_translate(-(self.origin.0 as f32), -(self.origin.1 as f32))
    }
}

pub fn render_nodes(
    parent: &usvg::Group,
    ctx: &Context,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) {
    for node in parent.children() {
        render_node(node, ctx, transform, pixmap);
    }
}

pub fn render_node(
    node: &usvg::Node,
    ctx: &Context,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) {
    if ctx.skipped.is_some_and(|s| s.contains(&std::ptr::from_ref(node))) {
        return;
    }
    match node {
        usvg::Node::Group(group) => {
            render_group(group, ctx, transform, pixmap);
        }
        usvg::Node::Path(path) => {
            crate::path::render(
                path,
                tiny_skia::BlendMode::SourceOver,
                ctx,
                ctx.to_pixmap(transform),
                pixmap,
            );
        }
        usvg::Node::Image(image) => {
            crate::image::render(image, ctx, transform, pixmap);
        }
        usvg::Node::Text(text) => {
            render_group(text.flattened(), ctx, transform, pixmap);
        }
    }
}

fn render_group(
    group: &usvg::Group,
    ctx: &Context,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) -> Option<()> {
    let transform = transform.pre_concat(group.transform());

    if !group.should_isolate() {
        render_nodes(group, ctx, transform, pixmap);
        return Some(());
    }

    let place = layer_place(group, ctx, transform)?;
    let rest = place.rest;
    let (layer, ibbox) = render_layer(group, place)?;

    let paint = tiny_skia::Paint {
        shader: tiny_skia::Pattern::new(
            layer.as_ref(),
            tiny_skia::SpreadMode::Pad,
            tiny_skia::FilterQuality::Bilinear,
            group.opacity().get(),
            tiny_skia::Transform::from_translate(ibbox.x() as f32, ibbox.y() as f32),
        ),
        blend_mode: convert_blend_mode(group.blend_mode()),
        anti_alias: true,
        ..tiny_skia::Paint::default()
    };
    let path = tiny_skia::PathBuilder::from_rect(ibbox.to_rect());
    pixmap.fill_path(&path, &paint, tiny_skia::FillRule::Winding, ctx.to_pixmap(rest), None);

    Some(())
}

/// Oxtrope: where the layer of an isolated group lies.
pub struct LayerPlace<'a> {
    /// From the layer's space to the parent's.
    rest: tiny_skia::Transform,
    /// The layer's px in its space.
    ibbox: tiny_skia::IntRect,
    /// The layer's px from (0, 0).
    pub whole: tiny_skia::IntRect,
    /// The px of the layer that matter.
    area: tiny_skia::IntRect,
    /// What its content is drawn with.
    pub ctx: Context<'a>,
    pub transform: tiny_skia::Transform,
}

/// Oxtrope: the place of the layer of `group`, whose own space `transform` maps to the canvas;
/// `None` when it draws nothing there.
pub fn layer_place<'a>(
    group: &usvg::Group,
    ctx: &Context<'a>,
    transform: tiny_skia::Transform,
) -> Option<LayerPlace<'a>> {
    // Oxtrope: a rotated or skewed filter layer starts at the group's own origin, not at the
    // canvas's, so its px grid, and with it how the layer is resampled, moves with the content and
    // does not depend on where the canvas starts.
    let mut anchored = false;
    let rest = if group.filters().is_empty() {
        tiny_skia::Transform::identity()
    } else {
        let sx = transform.sx.hypot(transform.ky);
        let sy = transform.kx.hypot(transform.sy);
        let m = [transform.sx / sx, transform.ky / sx, transform.kx / sy, transform.sy / sy];
        // A mirror or a quarter turn maps whole px to whole px.
        anchored = m.iter().any(|v| (0.0001..0.9999).contains(&v.abs()));
        let (tx, ty) = if anchored { (transform.tx, transform.ty) } else { (0.0, 0.0) };
        tiny_skia::Transform::from_row(m[0], m[1], m[2], m[3], tx, ty)
    };
    let inv_rest = rest.invert()?;
    let mut transform = inv_rest.pre_concat(transform);
    if anchored {
        (transform.tx, transform.ty) = (0.0, 0.0);
    }

    // Oxtrope: a px of a filter's result depends on others of its source.
    let whole = !group.filters().is_empty();
    let ctx = &Context {
        max_bbox: ctx.max_bbox.to_rect().transform(inv_rest)?.round_out()?,
        needed_bbox: ctx.needed_bbox.to_rect().transform(inv_rest)?.round_out()?,
        origin: (0, 0),
        area: ctx.area.filter(|_| !whole),
        skipped: ctx.skipped.filter(|_| !whole),
    };

    let bbox = group.layer_bounding_box()?.transform(transform)?;

    let mut ibbox = if group.filters().is_empty() {
        // Convert group bbox into an integer one, expanding each side outwards by 2px
        // to make sure that anti-aliased pixels would not be clipped.
        // Oxtrope: and by how far a widened thin stroke reaches past the stroke `usvg` measured,
        // which needs the device transform. The reach is cut to the largest layer there is (a huge
        // miter limit), then cast.
        let most = ctx.max_bbox.width().max(ctx.max_bbox.height()) as f32;
        let pad = 2 + thin_stroke_reach(group, transform).min(most).ceil() as u32;
        let both = pad.checked_mul(2)?;
        tiny_skia::IntRect::from_xywh(
            (bbox.x().floor() as i32).checked_sub(i32::try_from(pad).ok()?)?,
            (bbox.y().floor() as i32).checked_sub(i32::try_from(pad).ok()?)?,
            (bbox.width().ceil() as u32).saturating_add(both),
            (bbox.height().ceil() as u32).saturating_add(both),
        )?
    } else {
        // The bounding box for groups with filters is special and should not be expanded by 2px,
        // because it's already acting as a clipping region.
        let bbox = tiny_skia::IntRect::from_xywh(
            bbox.x().floor() as i32,
            bbox.y().floor() as i32,
            bbox.width().ceil().max(1.0) as u32,
            bbox.height().ceil().max(1.0) as u32,
        )?;
        // Make sure our filter region is not bigger than 4x the canvas size.
        // This is required mainly to prevent huge filter regions that would tank the performance.
        // It should not affect the final result in any way.
        crate::geom::fit_to_rect(bbox, ctx.max_bbox)?
    };

    // Without filters, every pixel of the layer only affects the same pixel of the target,
    // so the parts that don't contribute to the final image can be skipped.
    if group.filters().is_empty() {
        ibbox = crate::geom::fit_to_rect(ibbox, ctx.needed_bbox)?;
    }

    let shift_ts = {
        // Original shift.
        let mut dx = bbox.x();
        let mut dy = bbox.y();

        // Account for subpixel positioned layers.
        dx -= bbox.x() - ibbox.x() as f32;
        dy -= bbox.y() - ibbox.y() as f32;

        tiny_skia::Transform::from_translate(-dx, -dy)
    };

    let transform = shift_ts.pre_concat(transform);
    let whole = tiny_skia::IntRect::from_xywh(0, 0, ibbox.width(), ibbox.height())?;
    // Oxtrope: the px of the layer that matter.
    let area = match ctx.area {
        Some(area) => area.translate(-ibbox.x(), -ibbox.y())?.intersect(&whole)?,
        None => whole,
    };
    let ctx = Context {
        max_bbox: ctx.max_bbox.translate(-ibbox.x(), -ibbox.y())?,
        needed_bbox: whole,
        origin: (0, 0),
        area: Some(area),
        skipped: ctx.skipped,
    };
    Some(LayerPlace { rest, ibbox, whole, area, ctx, transform })
}

/// Renders an isolated group into a new layer, returning it and its position.
fn render_layer(
    group: &usvg::Group,
    place: LayerPlace,
) -> Option<(tiny_skia::Pixmap, tiny_skia::IntRect)> {
    let LayerPlace { ibbox, whole, area, transform, .. } = place;
    let ctx = &place.ctx;

    let mut sub_pixmap = tiny_skia::Pixmap::new(ibbox.width(), ibbox.height())
        .log_none(|| log::warn!("Failed to allocate a group layer for: {:?}.", ibbox))?;

    render_nodes(group, ctx, transform, &mut sub_pixmap.as_mut());

    if !group.filters().is_empty() {
        for filter in group.filters() {
            crate::filter::apply(filter, transform, &mut sub_pixmap);
        }
    }

    // Oxtrope: from here on each px is its own.
    if area != whole {
        sub_pixmap = sub_pixmap.clone_rect(area)?;
    }

    if let Some(clip_path) = group.clip_path() {
        crate::clip::apply(clip_path, transform, whole.size(), area, &mut sub_pixmap);
    }

    if let Some(mask) = group.mask() {
        crate::mask::apply(mask, ctx, transform, area, &mut sub_pixmap);
    }

    Some((sub_pixmap, area.translate(ibbox.x(), ibbox.y())?))
}

/// Oxtrope: how far (device px) the thin strokes of `group` under `transform` reach past the
/// strokes `usvg` measured (`crate::path::thin_stroke_reach`, the largest of its descendants).
pub fn thin_stroke_reach(group: &usvg::Group, transform: tiny_skia::Transform) -> f32 {
    let mut reach = 0.0f32;
    for node in group.children() {
        let more = match node {
            usvg::Node::Path(path) => match path.stroke() {
                Some(stroke)
                    if path.is_visible() && path.rendering_mode().use_shape_antialiasing() =>
                {
                    crate::path::thin_stroke_reach(stroke, &transform)
                }
                _ => 0.0,
            },
            usvg::Node::Group(g) => thin_stroke_reach(g, transform.pre_concat(g.transform())),
            usvg::Node::Text(text) => thin_stroke_reach(text.flattened(), transform),
            usvg::Node::Image(_) => 0.0,
        };
        reach = reach.max(more);
    }
    reach
}

/// Oxtrope: the bounds behind `crate::Part::drawn_bounds`.
#[derive(Default)]
pub struct DrawnBounds(Option<[f32; 4]>);

impl DrawnBounds {
    pub fn get(self) -> Option<[f32; 4]> {
        self.0
    }

    /// Adds `rect` under `transform`, `reach` device px larger on each side.
    fn add(&mut self, rect: tiny_skia::Rect, transform: tiny_skia::Transform, reach: f32) {
        let mut corners = [
            (rect.left(), rect.top()),
            (rect.right(), rect.top()),
            (rect.left(), rect.bottom()),
            (rect.right(), rect.bottom()),
        ]
        .map(|(x, y)| tiny_skia::Point::from_xy(x, y));
        transform.map_points(&mut corners);
        const MAX: f32 = f32::INFINITY;
        let b = self.0.get_or_insert([MAX, MAX, -MAX, -MAX]);
        if !reach.is_finite() || corners.iter().any(|p| !p.x.is_finite() || !p.y.is_finite()) {
            // Past what `f32` holds: everywhere.
            *b = [-MAX, -MAX, MAX, MAX];
            return;
        }
        for p in corners {
            b[0] = b[0].min(p.x - reach);
            b[1] = b[1].min(p.y - reach);
            b[2] = b[2].max(p.x + reach);
            b[3] = b[3].max(p.y + reach);
        }
    }

    /// Adds the children of `group`, whose own coordinates `transform` maps to the canvas.
    fn add_nodes(&mut self, group: &usvg::Group, transform: tiny_skia::Transform) {
        for node in group.children() {
            self.add_node(node, transform);
        }
    }

    /// Adds `node`, whose parent's coordinates `transform` maps to the canvas.
    pub fn add_node(&mut self, node: &usvg::Node, transform: tiny_skia::Transform) {
        match node {
            usvg::Node::Group(g) => self.add_group(g, transform),
            usvg::Node::Path(path) => {
                if path.is_visible() {
                    let reach = path
                        .stroke()
                        .map_or(0.0, |s| crate::path::stroke_reach(s, &transform));
                    self.add(path.data().bounds(), transform, reach);
                }
            }
            usvg::Node::Image(image) => match image.kind() {
                _ if !image.is_visible() => {}
                // Drawn without a clip to its size.
                usvg::ImageKind::SVG(tree) => self.add_group(tree.root(), transform),
                _ => self.add(image.bounding_box(), transform, 0.0),
            },
            usvg::Node::Text(text) => self.add_group(text.flattened(), transform),
        }
    }

    /// Adds `group`, whose parent's coordinates `transform` maps to the canvas.
    fn add_group(&mut self, group: &usvg::Group, transform: tiny_skia::Transform) {
        let transform = transform.pre_concat(group.transform());
        if !group.should_isolate() {
            return self.add_nodes(group, transform);
        }
        // `render_layer` draws nothing past the group's layer: its filter region, or its box with
        // the reach of the thin strokes in it.
        if let Some(layer) = group.layer_bounding_box() {
            let reach = if group.filters().is_empty() {
                thin_stroke_reach(group, transform)
            } else {
                0.0
            };
            self.add(layer.to_rect(), transform, reach);
        }
    }
}

pub fn convert_blend_mode(mode: usvg::BlendMode) -> tiny_skia::BlendMode {
    match mode {
        usvg::BlendMode::Normal => tiny_skia::BlendMode::SourceOver,
        usvg::BlendMode::Multiply => tiny_skia::BlendMode::Multiply,
        usvg::BlendMode::Screen => tiny_skia::BlendMode::Screen,
        usvg::BlendMode::Overlay => tiny_skia::BlendMode::Overlay,
        usvg::BlendMode::Darken => tiny_skia::BlendMode::Darken,
        usvg::BlendMode::Lighten => tiny_skia::BlendMode::Lighten,
        usvg::BlendMode::ColorDodge => tiny_skia::BlendMode::ColorDodge,
        usvg::BlendMode::ColorBurn => tiny_skia::BlendMode::ColorBurn,
        usvg::BlendMode::HardLight => tiny_skia::BlendMode::HardLight,
        usvg::BlendMode::SoftLight => tiny_skia::BlendMode::SoftLight,
        usvg::BlendMode::Difference => tiny_skia::BlendMode::Difference,
        usvg::BlendMode::Exclusion => tiny_skia::BlendMode::Exclusion,
        usvg::BlendMode::Hue => tiny_skia::BlendMode::Hue,
        usvg::BlendMode::Saturation => tiny_skia::BlendMode::Saturation,
        usvg::BlendMode::Color => tiny_skia::BlendMode::Color,
        usvg::BlendMode::Luminosity => tiny_skia::BlendMode::Luminosity,
        usvg::BlendMode::PlusLighter => tiny_skia::BlendMode::Plus,
        // Oxtrope: the private Porter-Duff modes of COLR glyphs (vendor/usvg item 16).
        usvg::BlendMode::SourceAtop => tiny_skia::BlendMode::SourceAtop,
        usvg::BlendMode::DestinationOver => tiny_skia::BlendMode::DestinationOver,
        usvg::BlendMode::DestinationOut => tiny_skia::BlendMode::DestinationOut,
        usvg::BlendMode::Xor => tiny_skia::BlendMode::Xor,
        usvg::BlendMode::Destination => tiny_skia::BlendMode::Destination,
    }
}

#[cfg(test)]
mod tests {

    // Derived from https://github.com/servo/servo/issues/42258.
    #[test]
    fn filter_bbox_outside_int_rect() {
        let svg = r#"<svg filter="url(#f)"><filter id="f" x="2em"><feFlood/></filter><path d="M0 0H1e8V1"/></svg>"#;
        let tree =
            usvg::Tree::from_str(svg, &usvg::Options::default(), &usvg::Resolvers::default())
                .unwrap();
        let mut pixmap = tiny_skia::Pixmap::new(1, 1).unwrap();

        // Just make sure we don't panic.
        crate::render(
            &tree,
            tiny_skia::Transform::identity(),
            &mut pixmap.as_mut(),
        );
    }
}
