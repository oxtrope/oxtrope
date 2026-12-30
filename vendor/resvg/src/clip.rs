// Copyright 2019 the Resvg Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

use crate::render::Context;

/// Oxtrope: `pixmap` holds the `area` of a layer of `size`.
pub fn apply(
    clip: &usvg::ClipPath,
    transform: tiny_skia::Transform,
    size: tiny_skia::IntSize,
    area: tiny_skia::IntRect,
    pixmap: &mut tiny_skia::Pixmap,
) {
    if let Some(clip) = clip.clip_path() {
        apply(clip, transform, size, area, pixmap);
    }
    if covers(clip, transform, area) {
        return;
    }

    let mut clip_pixmap = tiny_skia::Pixmap::new(size.width(), size.height()).unwrap();
    // Only `area` is read.
    let row = size.width() as usize * tiny_skia::BYTES_PER_PIXEL;
    let (left, right) = (area.left() as usize * 4, area.right() as usize * 4);
    for line in clip_pixmap
        .data_mut()
        .chunks_exact_mut(row)
        .take(area.bottom() as usize)
        .skip(area.top() as usize)
    {
        line[left..right].as_chunks_mut::<4>().0.fill([0, 0, 0, 255]);
    }

    draw_children(
        clip.root(),
        tiny_skia::BlendMode::Clear,
        transform.pre_concat(clip.transform()),
        &mut clip_pixmap.as_mut(),
    );

    if area.size() != size {
        clip_pixmap = clip_pixmap.clone_rect(area).unwrap();
    }
    let mut mask = tiny_skia::Mask::from_pixmap(clip_pixmap.as_ref(), tiny_skia::MaskType::Alpha);
    mask.invert();
    pixmap.apply_mask(&mask);
}

/// Oxtrope: whether `clip` is one upright rectangle around the whole of `area` (the viewport of
/// an inner `<svg>` with its content inside), which clips nothing.
fn covers(clip: &usvg::ClipPath, transform: tiny_skia::Transform, area: tiny_skia::IntRect) -> bool {
    let transform = transform.pre_concat(clip.transform());
    let [usvg::Node::Path(path)] = clip.root().children() else {
        return false;
    };
    let rect = path.data().bounds();
    if !path.is_visible()
        || path.fill().is_none()
        || transform.has_skew()
        || *path.data() != tiny_skia::PathBuilder::from_rect(rect)
    {
        return false;
    }
    let area = area.to_rect();
    rect.transform(transform).is_some_and(|r| {
        r.left() <= area.left()
            && r.top() <= area.top()
            && r.right() >= area.right()
            && r.bottom() >= area.bottom()
    })
}

fn draw_children(
    parent: &usvg::Group,
    mode: tiny_skia::BlendMode,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) {
    for child in parent.children() {
        match child {
            usvg::Node::Path(path) => {
                if !path.is_visible() {
                    continue;
                }

                // We could use any values here. They will not be used anyway.
                let ctx = Context {
                    max_bbox: tiny_skia::IntRect::from_xywh(0, 0, 1, 1).unwrap(),
                    needed_bbox: tiny_skia::IntRect::from_xywh(0, 0, 1, 1).unwrap(),
                    origin: (0, 0),
                    area: None,
                    skipped: None,
                };

                crate::path::fill_path(path, mode, &ctx, transform, pixmap);
            }
            usvg::Node::Text(text) => {
                draw_children(text.flattened(), mode, transform, pixmap);
            }
            usvg::Node::Group(group) => {
                let transform = transform.pre_concat(group.transform());

                if let Some(clip) = group.clip_path() {
                    // If a `clipPath` child also has a `clip-path`
                    // then we should render this child on a new canvas,
                    // clip it, and only then draw it to the `clipPath`.
                    clip_group(group, clip, transform, pixmap);
                } else {
                    draw_children(group, mode, transform, pixmap);
                }
            }
            _ => {}
        }
    }
}

fn clip_group(
    children: &usvg::Group,
    clip: &usvg::ClipPath,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) -> Option<()> {
    let mut clip_pixmap = tiny_skia::Pixmap::new(pixmap.width(), pixmap.height()).unwrap();

    draw_children(
        children,
        tiny_skia::BlendMode::SourceOver,
        transform,
        &mut clip_pixmap.as_mut(),
    );
    let size = tiny_skia::IntSize::from_wh(clip_pixmap.width(), clip_pixmap.height())?;
    let area = tiny_skia::IntRect::from_xywh(0, 0, size.width(), size.height())?;
    apply(clip, transform, size, area, &mut clip_pixmap);

    let mut paint = tiny_skia::PixmapPaint::default();
    paint.blend_mode = tiny_skia::BlendMode::Xor;
    pixmap.draw_pixmap(
        0,
        0,
        clip_pixmap.as_ref(),
        &paint,
        tiny_skia::Transform::identity(),
        None,
    );

    Some(())
}
