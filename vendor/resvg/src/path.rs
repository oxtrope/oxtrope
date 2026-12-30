// Copyright 2019 the Resvg Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

use crate::render::Context;

pub fn render(
    path: &usvg::Path,
    blend_mode: tiny_skia::BlendMode,
    ctx: &Context,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) {
    if !path.is_visible() {
        return;
    }

    if path.paint_order() == usvg::PaintOrder::FillAndStroke {
        fill_path(path, blend_mode, ctx, transform, pixmap);
        stroke_path(path, blend_mode, ctx, transform, pixmap);
    } else {
        stroke_path(path, blend_mode, ctx, transform, pixmap);
        fill_path(path, blend_mode, ctx, transform, pixmap);
    }
}

pub fn fill_path(
    path: &usvg::Path,
    blend_mode: tiny_skia::BlendMode,
    ctx: &Context,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) -> Option<()> {
    let fill = path.fill()?;

    // Horizontal and vertical lines cannot be filled. Skip.
    if path.data().bounds().width() == 0.0 || path.data().bounds().height() == 0.0 {
        return None;
    }

    let rule = match fill.rule() {
        usvg::FillRule::NonZero => tiny_skia::FillRule::Winding,
        usvg::FillRule::EvenOdd => tiny_skia::FillRule::EvenOdd,
    };

    let pattern_pixmap;
    let mut paint = tiny_skia::Paint::default();
    match fill.paint() {
        usvg::Paint::Color(c) => {
            paint.set_color_rgba8(c.red, c.green, c.blue, fill.opacity().to_u8());
        }
        usvg::Paint::LinearGradient(lg) => {
            paint.shader = convert_linear_gradient(lg, fill.opacity())?;
        }
        usvg::Paint::RadialGradient(rg) => {
            paint.shader = convert_radial_gradient(rg, fill.opacity())?;
        }
        usvg::Paint::ConicGradient(cg) => {
            paint.shader = convert_conic_gradient(cg, fill.opacity())?;
        }
        usvg::Paint::Pattern(pattern) => {
            let (patt_pix, patt_ts) = render_pattern_pixmap(pattern, ctx, transform)?;

            pattern_pixmap = patt_pix;
            paint.shader = tiny_skia::Pattern::new(
                pattern_pixmap.as_ref(),
                tiny_skia::SpreadMode::Repeat,
                tiny_skia::FilterQuality::Bicubic,
                fill.opacity().get(),
                patt_ts,
            );
        }
    }
    paint.anti_alias = path.rendering_mode().use_shape_antialiasing();
    paint.blend_mode = blend_mode;

    pixmap.fill_path(path.data(), &paint, rule, transform, None);
    Some(())
}

fn stroke_path(
    path: &usvg::Path,
    blend_mode: tiny_skia::BlendMode,
    ctx: &Context,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) -> Option<()> {
    let stroke = path.stroke()?;
    let pattern_pixmap;
    let mut paint = tiny_skia::Paint::default();
    match stroke.paint() {
        usvg::Paint::Color(c) => {
            paint.set_color_rgba8(c.red, c.green, c.blue, stroke.opacity().to_u8());
        }
        usvg::Paint::LinearGradient(lg) => {
            paint.shader = convert_linear_gradient(lg, stroke.opacity())?;
        }
        usvg::Paint::RadialGradient(rg) => {
            paint.shader = convert_radial_gradient(rg, stroke.opacity())?;
        }
        usvg::Paint::ConicGradient(cg) => {
            paint.shader = convert_conic_gradient(cg, stroke.opacity())?;
        }
        usvg::Paint::Pattern(pattern) => {
            let (patt_pix, patt_ts) = render_pattern_pixmap(pattern, ctx, transform)?;

            pattern_pixmap = patt_pix;
            paint.shader = tiny_skia::Pattern::new(
                pattern_pixmap.as_ref(),
                tiny_skia::SpreadMode::Repeat,
                tiny_skia::FilterQuality::Bicubic,
                stroke.opacity().get(),
                patt_ts,
            );
        }
    }
    paint.anti_alias = path.rendering_mode().use_shape_antialiasing();
    paint.blend_mode = blend_mode;

    // Oxtrope: the stroke shape is the union of the segments' shapes, painted once (SVG 2
    // §13.5.7), at every width. `tiny-skia` draws a stroke of at most 1 device px as a hairline,
    // segment by segment, so where one path overlaps itself the overlap was blended twice. The
    // outline is made as `tiny-skia` makes it for a wider stroke (dash first, at the resolution
    // scale of the transform, so curves stay smooth) and filled once with the nonzero rule.
    let mut stroke = stroke.to_tiny_skia();
    let mut res_scale = tiny_skia::PathStroker::compute_resolution_scale(&transform);
    // Thin strokes: an outline thinner than the rasterizer's sub-scanlines (1/4 px) drops out
    // between them. A stroke whose thinnest device width is at most 1 px and whose thickest is
    // within 17/16 of it (a uniform scale, give or take) is outlined so that its thinnest device
    // width is 1 px, with its paint's opacity times that thinnest width: it keeps its coverage in
    // every direction, and an overlap still blends once. Any other stroke thinner than 1 device px
    // in some direction (a non-uniform scale, a skew) is drawn through a coverage mask supersampled
    // until it is 1 sample thick (`stroke_through_mask`).
    let thin = if paint.anti_alias {
        thin_stroke(stroke.width, &transform)
    } else {
        ThinStroke::Plain
    };
    match thin {
        ThinStroke::Plain => {}
        ThinStroke::Uniform { thinnest } => {
            stroke.width /= thinnest;
            paint.shader.apply_opacity(thinnest);
        }
        ThinStroke::Mask { sx, sy, widen } => {
            stroke.width *= widen;
            let samples =
                tiny_skia::Transform::from_scale(sx as f32, sy as f32).pre_concat(transform);
            res_scale = tiny_skia::PathStroker::compute_resolution_scale(&samples);
        }
    }
    let dashed;
    let data = match stroke.dash {
        Some(ref dash) => {
            dashed = path.data().dash(dash, res_scale)?;
            &dashed
        }
        None => path.data(),
    };
    let outline = data.stroke(&stroke, res_scale)?;
    if let ThinStroke::Mask { sx, sy, widen } = thin {
        return stroke_through_mask(&outline, (sx, sy), 1.0 / widen, paint, transform, pixmap);
    }
    pixmap.fill_path(&outline, &paint, tiny_skia::FillRule::Winding, transform, None);

    Some(())
}

/// Oxtrope: how a stroke of `width` is outlined under `transform`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum ThinStroke {
    /// At its own width.
    Plain,
    /// Widened so that its thinnest device width is 1 px (the width divided by `thinnest`, the
    /// thinnest device width), its paint's opacity times `thinnest`.
    Uniform { thinnest: f32 },
    /// Rasterized into a coverage mask of `sx` × `sy` samples per device px (powers of two), at
    /// its width times `widen` (above 1 only where 16 samples per px do not make it 1 sample
    /// thick), its coverage divided by `widen`.
    Mask { sx: u32, sy: u32, widen: f32 },
}

/// The most samples per device px along an axis of a thin stroke's coverage mask (a power of two).
const MAX_SAMPLES: u32 = 16;
/// A thin stroke whose thickest device width is at most this times its thinnest is uniform.
const UNIFORM: f64 = 17.0 / 16.0;

/// The singular values `(least, greatest)` of the linear part of `ts`: a stroke of width `w`
/// is `w` times the least device px thick across its thinnest segment direction and `w` times the
/// greatest across its thickest.
fn singular_values(ts: &tiny_skia::Transform) -> (f64, f64) {
    let (a, b, c, d) = (
        f64::from(ts.sx),
        f64::from(ts.ky),
        f64::from(ts.kx),
        f64::from(ts.sy),
    );
    let q = ((a + d) / 2.0).hypot((b - c) / 2.0);
    let r = ((a - d) / 2.0).hypot((b + c) / 2.0);
    ((q - r).abs(), q + r)
}

/// Oxtrope: whether a stroke of `width` under `ts` is thin, and how it is then drawn.
pub(crate) fn thin_stroke(width: f32, ts: &tiny_skia::Transform) -> ThinStroke {
    let w = f64::from(width);
    let (least, greatest) = singular_values(ts);
    let (thinnest, thickest) = (w * least, w * greatest);
    if !(thinnest > 0.0 && thinnest <= 1.0 && thickest.is_finite()) {
        return ThinStroke::Plain;
    }
    if thickest <= thinnest * UNIFORM {
        return ThinStroke::Uniform {
            thinnest: thinnest as f32,
        };
    }
    if thinnest == 1.0 {
        return ThinStroke::Plain;
    }
    // The fewest samples per px, powers of two along each axis (the smallest product, then the
    // smaller larger factor, then the smaller `sx`), that make the stroke at least 1 sample thick
    // in every direction.
    let mut best: Option<(u32, u32)> = None;
    let powers = || (0..=MAX_SAMPLES.trailing_zeros()).map(|k| 1u32 << k);
    for sy in powers() {
        for sx in powers() {
            let scaled = tiny_skia::Transform::from_row(
                ts.sx * sx as f32,
                ts.ky * sy as f32,
                ts.kx * sx as f32,
                ts.sy * sy as f32,
                0.0,
                0.0,
            );
            if w * singular_values(&scaled).0 < 1.0 {
                continue;
            }
            let key = |(x, y): (u32, u32)| (x * y, x.max(y), x);
            if best.is_none_or(|b| key((sx, sy)) < key(b)) {
                best = Some((sx, sy));
            }
        }
    }
    match best {
        Some((sx, sy)) => ThinStroke::Mask {
            sx,
            sy,
            widen: 1.0,
        },
        None => {
            let n = f64::from(MAX_SAMPLES);
            let scaled = tiny_skia::Transform::from_row(
                (f64::from(ts.sx) * n) as f32,
                (f64::from(ts.ky) * n) as f32,
                (f64::from(ts.kx) * n) as f32,
                (f64::from(ts.sy) * n) as f32,
                0.0,
                0.0,
            );
            ThinStroke::Mask {
                sx: MAX_SAMPLES,
                sy: MAX_SAMPLES,
                widen: (1.0 / (w * singular_values(&scaled).0)) as f32,
            }
        }
    }
}

/// The width the thin-stroke rule draws a stroke of `width` with under `ts`; `None` where it is
/// drawn at its own width.
fn widened(width: f32, ts: &tiny_skia::Transform) -> Option<f32> {
    match thin_stroke(width, ts) {
        ThinStroke::Plain => None,
        ThinStroke::Mask { widen, .. } => (widen > 1.0).then_some(width * widen),
        ThinStroke::Uniform { thinnest } => Some(width / thinnest),
    }
}

/// How far (device px) the outline the thin-stroke rule draws for `stroke` under `ts` can reach
/// past the outline of the stroke at its own width (what `usvg` measures for layer bounds): the
/// reach of the widened stroke past its path; 0 where it is drawn at its own width.
pub(crate) fn thin_stroke_reach(stroke: &usvg::Stroke, ts: &tiny_skia::Transform) -> f32 {
    widened(stroke.width().get(), ts).map_or(0.0, |drawn| reach(stroke, drawn, ts))
}

/// Oxtrope: how far (device px) `stroke` under `ts` can reach past its path, as it is drawn (a
/// thin one widened).
pub(crate) fn stroke_reach(stroke: &usvg::Stroke, ts: &tiny_skia::Transform) -> f32 {
    let w = stroke.width().get();
    reach(stroke, widened(w, ts).unwrap_or(w), ts)
}

/// How far (device px) `stroke` drawn `drawn` wide under `ts` can reach past its path: half its
/// thickest width times the miter limit (miter joins), √2 (square caps) or 1. A `miter-clip` join
/// has no such bound: `tiny-skia` ends it on the two edges at a distance that grows without limit as
/// the angle closes.
fn reach(stroke: &usvg::Stroke, drawn: f32, ts: &tiny_skia::Transform) -> f32 {
    let half = 0.5 * drawn * singular_values(ts).1 as f32;
    let joins = match stroke.linejoin() {
        usvg::LineJoin::Miter => stroke.miterlimit().get(),
        usvg::LineJoin::MiterClip => f32::INFINITY,
        _ => 1.0,
    };
    let caps = if stroke.linecap() == usvg::LineCap::Square {
        std::f32::consts::SQRT_2
    } else {
        1.0
    };
    half * joins.max(caps).max(1.0)
}

/// The most samples of a coverage mask tile of more than one device row (`stroke_through_mask`).
const TILE_SAMPLES: u32 = 1 << 18;

thread_local! {
    /// Oxtrope: the pixmap-sized coverage of thin strokes drawn through their masks, kept zeroed
    /// between strokes and reused within a render (`release_coverage`).
    static COVERAGE: std::cell::RefCell<Option<tiny_skia::Mask>> =
        const { std::cell::RefCell::new(None) };
}

/// Oxtrope: drops the coverage `stroke_through_mask` keeps, at the end of a render.
pub(crate) fn release_coverage() {
    COVERAGE.with(|c| c.borrow_mut().take());
}

/// A segment of a device-space outline as `stroke_through_mask` needs it to narrow a strip: a
/// line, or the bounds of a curve's control points.
enum Extent {
    Line(tiny_skia::Point, tiny_skia::Point),
    Curve(tiny_skia::Rect),
}

/// The segments of `path` (closing lines included).
fn extents(path: &tiny_skia::Path) -> Vec<Extent> {
    use tiny_skia::PathSegment;
    let mut out = Vec::new();
    let (mut start, mut last) = (tiny_skia::Point::zero(), tiny_skia::Point::zero());
    let curve = |points: &[tiny_skia::Point]| tiny_skia::Rect::from_points(points).map(Extent::Curve);
    for segment in path.segments() {
        match segment {
            PathSegment::MoveTo(p) => (start, last) = (p, p),
            PathSegment::LineTo(p) => {
                out.push(Extent::Line(last, p));
                last = p;
            }
            PathSegment::QuadTo(p1, p) => {
                out.extend(curve(&[last, p1, p]));
                last = p;
            }
            PathSegment::CubicTo(p1, p2, p) => {
                out.extend(curve(&[last, p1, p2, p]));
                last = p;
            }
            PathSegment::Close => {
                out.push(Extent::Line(last, start));
                last = start;
            }
        }
    }
    out
}

/// The device x-extent `(left, right)` of `extents` within rows `top..bottom` (a line clipped to
/// them, a curve by its control points); `None` where nothing reaches those rows.
fn x_extent(extents: &[Extent], top: f32, bottom: f32) -> Option<(f32, f32)> {
    let (mut left, mut right) = (f32::INFINITY, f32::NEG_INFINITY);
    for e in extents {
        match e {
            Extent::Line(a, b) => {
                let (y0, y1) = (a.y.min(b.y), a.y.max(b.y));
                if y1 < top || y0 > bottom {
                    continue;
                }
                if y1 - y0 <= f32::EPSILON {
                    (left, right) = (left.min(a.x.min(b.x)), right.max(a.x.max(b.x)));
                    continue;
                }
                let x = |y: f32| a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y);
                let (xa, xb) = (x(y0.max(top)), x(y1.min(bottom)));
                (left, right) = (left.min(xa.min(xb)), right.max(xa.max(xb)));
            }
            Extent::Curve(r) => {
                if r.bottom() < top || r.top() > bottom {
                    continue;
                }
                (left, right) = (left.min(r.left()), right.max(r.right()));
            }
        }
    }
    (left <= right).then_some((left, right))
}

/// Oxtrope: a thin stroke's `outline` filled through its coverage mask: the outline rasterized
/// anti-aliased at `samples` per device px over its device bounds (cut to the pixmap), strip by
/// strip of whole device rows, each strip narrowed to the outline's x-extent in its rows; each
/// device px's coverage the mean of its samples times `scale`; then the paint filled through that
/// coverage.
fn stroke_through_mask(
    outline: &tiny_skia::Path,
    (sx, sy): (u32, u32),
    scale: f32,
    mut paint: tiny_skia::Paint,
    transform: tiny_skia::Transform,
    pixmap: &mut tiny_skia::PixmapMut,
) -> Option<()> {
    let device_outline = outline.clone().transform(transform)?;
    let device = device_outline.bounds();
    let target = tiny_skia::IntRect::from_xywh(0, 0, pixmap.width(), pixmap.height())?;
    let bounds = tiny_skia::IntRect::from_ltrb(
        device.left().floor() as i32 - 1,
        device.top().floor() as i32 - 1,
        device.right().ceil() as i32 + 1,
        device.bottom().ceil() as i32 + 1,
    )?
    .intersect(&target)?;
    let segments = extents(&device_outline);
    let mut coverage = match COVERAGE.with(|c| c.borrow_mut().take()) {
        Some(m) if (m.width(), m.height()) == (pixmap.width(), pixmap.height()) => m,
        _ => tiny_skia::Mask::new(pixmap.width(), pixmap.height())?,
    };
    // A tile is a strip of whole device rows across the bounds, at most `TILE_SAMPLES` samples
    // unless one row is more: the rasterizer walks every sample row of a tile whatever its width,
    // so strips walk each row once. Each strip reads only the columns of the outline's x-extent in
    // its rows, and zeroes them after use.
    let tw = bounds.width();
    let th = (TILE_SAMPLES / (tw * sx * sy)).max(1);
    let mut tile = tiny_skia::Mask::new(tw * sx, th * sy)?;
    let tile_stride = (tw * sx) as usize;
    // One device row of a strip, its samples summed down (at most 16 × 255 each).
    let mut sums: Vec<u16> = Vec::with_capacity(tile_stride);
    let per_px = (sx * sy) as f32;
    let stride = pixmap.width() as usize;
    let mut ty = bounds.top();
    while ty < bounds.bottom() {
        let h = (th as i32).min(bounds.bottom() - ty) as u32;
        let rows = (ty, ty + h as i32);
        ty += h as i32;
        let Some((left, right)) = x_extent(&segments, rows.0 as f32 - 1.0, rows.1 as f32 + 1.0)
        else {
            continue;
        };
        let tx = (left.floor() as i32 - 1).max(bounds.left());
        let w = (right.ceil() as i32 + 1).min(bounds.right()) - tx;
        if w <= 0 {
            continue;
        }
        // The strip's samples start at the bounds' left edge (the rasterizer then sees the same
        // coordinates in every strip); only the columns of the extent are read and zeroed.
        let used = (w as u32 * sx) as usize;
        let skip = ((tx - bounds.left()) as u32 * sx) as usize;
        let to_tile = tiny_skia::Transform::from_row(
            sx as f32,
            0.0,
            0.0,
            sy as f32,
            -(bounds.left() as f32) * sx as f32,
            -(rows.0 as f32) * sy as f32,
        )
        .pre_concat(transform);
        tile.fill_path(outline, tiny_skia::FillRule::Winding, true, to_tile);
        let samples = tile.data_mut();
        let out = coverage.data_mut();
        // Each device row: its sample rows summed column by column (empty rows skipped), then
        // each px's `sx` columns; the used samples zeroed for the next strip.
        for j in 0..h as usize {
            sums.clear();
            sums.resize(used, 0);
            let mut any = false;
            for v in 0..sy as usize {
                let start = (j * sy as usize + v) * tile_stride + skip;
                let row = &mut samples[start..start + used];
                if row.iter().all(|&c| c == 0) {
                    continue;
                }
                any = true;
                for (sum, c) in sums.iter_mut().zip(row.iter_mut()) {
                    *sum += u16::from(*c);
                    *c = 0;
                }
            }
            if !any {
                continue;
            }
            let at = (rows.0 as usize + j) * stride + tx as usize;
            for (i, px) in sums.chunks_exact(sx as usize).enumerate() {
                let sum: u32 = px.iter().map(|&c| u32::from(c)).sum();
                out[at + i] = (sum as f32 / per_px * scale).round().min(255.0) as u8;
            }
        }
    }
    paint.shader.transform(transform);
    pixmap.fill_rect(
        bounds.to_rect(),
        &paint,
        tiny_skia::Transform::identity(),
        Some(&coverage),
    );
    // Zeroed again for the next stroke: only the rows and columns of these bounds were written.
    let out = coverage.data_mut();
    for y in bounds.top() as usize..bounds.bottom() as usize {
        out[y * stride + bounds.left() as usize..y * stride + bounds.right() as usize].fill(0);
    }
    COVERAGE.with(|c| *c.borrow_mut() = Some(coverage));
    Some(())
}

fn convert_linear_gradient(
    gradient: &usvg::LinearGradient,
    opacity: usvg::Opacity,
) -> Option<tiny_skia::Shader<'_>> {
    let (mode, points) = convert_base_gradient(gradient, opacity)?;

    let shader = tiny_skia::LinearGradient::new(
        (gradient.x1(), gradient.y1()).into(),
        (gradient.x2(), gradient.y2()).into(),
        points,
        mode,
        gradient.transform(),
    )?;

    Some(shader)
}

fn convert_radial_gradient(
    gradient: &usvg::RadialGradient,
    opacity: usvg::Opacity,
) -> Option<tiny_skia::Shader<'_>> {
    let (mode, points) = convert_base_gradient(gradient, opacity)?;

    let shader = tiny_skia::RadialGradient::new(
        (gradient.fx(), gradient.fy()).into(),
        gradient.fr().get(),
        (gradient.cx(), gradient.cy()).into(),
        gradient.r().get(),
        points,
        mode,
        gradient.transform(),
    )?;

    Some(shader)
}

/// Oxtrope: a `conicGradient` (`usvg::ConicGradient`) as `tiny-skia`'s sweep gradient. The sweep
/// measures its angle from +x and turns clockwise (y down); the conic measures from straight up, so
/// the sweep is turned by -90° about the center before the gradient transform, and takes the
/// conic's angles as they are.
fn convert_conic_gradient(
    gradient: &usvg::ConicGradient,
    opacity: usvg::Opacity,
) -> Option<tiny_skia::Shader<'_>> {
    let (mut mode, mut points) = convert_base_gradient_offsets(gradient, opacity)?;
    let (cx, cy) = (gradient.cx(), gradient.cy());
    let up = tiny_skia::Transform::from_rotate_at(-90.0, cx, cy);
    let (mut start, mut end) = (gradient.start_angle(), gradient.end_angle());

    // A start above the end: the same offsets run the other way, so swap the angles and mirror
    // the stops (offset t becomes 1 - t, for each spread).
    if start > end {
        std::mem::swap(&mut start, &mut end);
        points.reverse();
        for (offset, _) in &mut points {
            *offset = 1.0 - *offset;
        }
    }

    // Equal angles (within `tiny-skia`'s own degenerate threshold, 1/32768°): reflect and repeat
    // paint nothing; pad paints the first stop's color before the angle and the last stop's from
    // it, over the turn.
    if end - start <= 1.0 / 32768.0 {
        if mode != tiny_skia::SpreadMode::Pad {
            return None;
        }
        let first = points.first()?.1;
        let last = points.last()?.1;
        let at = (start / 360.0).clamp(0.0, 1.0);
        points = vec![(0.0, first), (at, first), (at, last), (1.0, last)];
        (start, end) = (0.0, 360.0);
    }

    // `tiny-skia` 0.12 maps the sweep's angle onto the offsets only when both its scale and its
    // bias differ from the identity (`scale != 1.0 && bias != 0.0` in `SweepGradient::push_stages`,
    // where the scale or the bias alone also needs it), so a sweep from 0° or of exactly one turn
    // would draw as the full turn from 0°. Then move the start (or the end) by 2^-20 of the sweep,
    // an offset change far below 8-bit output, so that both differ.
    let needs_nudge = |start: f32, end: f32| {
        let (t0, t1) = (start / 360.0, end / 360.0);
        let scale = 1.0 / (t1 - t0);
        let bias = -scale * t0;
        (scale != 1.0) != (bias != 0.0)
    };
    if needs_nudge(start, end) {
        let step = (end - start) * (1.0 / 1_048_576.0);
        if start == 0.0 {
            start = -step;
        } else {
            end += step;
        }
    }
    debug_assert!(!needs_nudge(start, end));
    if start <= 0.0 && end >= 360.0 {
        // Every angle of the turn is within the stops' offsets.
        mode = tiny_skia::SpreadMode::Pad;
    }

    let shader = tiny_skia::SweepGradient::new(
        (cx, cy).into(),
        start,
        end,
        gradient_stops(points),
        mode,
        gradient.transform().pre_concat(up),
    )?;

    Some(shader)
}

/// Oxtrope: the spread mode and the `(offset, color)` stops of a gradient (upstream's
/// `convert_base_gradient`, which now wraps it).
fn convert_base_gradient_offsets(
    gradient: &usvg::BaseGradient,
    opacity: usvg::Opacity,
) -> Option<(tiny_skia::SpreadMode, Vec<(f32, tiny_skia::Color)>)> {
    let mode = match gradient.spread_method() {
        usvg::SpreadMethod::Pad => tiny_skia::SpreadMode::Pad,
        usvg::SpreadMethod::Reflect => tiny_skia::SpreadMode::Reflect,
        usvg::SpreadMethod::Repeat => tiny_skia::SpreadMode::Repeat,
    };

    let mut points = Vec::with_capacity(gradient.stops().len());
    for stop in gradient.stops() {
        let alpha = stop.opacity() * opacity;
        let color = tiny_skia::Color::from_rgba8(
            stop.color().red,
            stop.color().green,
            stop.color().blue,
            alpha.to_u8(),
        );
        points.push((stop.offset().get(), color));
    }

    if gradient.color_interpolation() == usvg::ColorInterpolation::LinearRGB {
        points = linear_rgb_stops(&points);
    }

    Some((mode, points))
}

/// Oxtrope: [`convert_base_gradient_offsets`] as `tiny-skia` stops.
fn convert_base_gradient(
    gradient: &usvg::BaseGradient,
    opacity: usvg::Opacity,
) -> Option<(tiny_skia::SpreadMode, Vec<tiny_skia::GradientStop>)> {
    let (mode, points) = convert_base_gradient_offsets(gradient, opacity)?;
    Some((mode, gradient_stops(points)))
}

fn gradient_stops(points: Vec<(f32, tiny_skia::Color)>) -> Vec<tiny_skia::GradientStop> {
    points
        .into_iter()
        .map(|(offset, color)| tiny_skia::GradientStop::new(offset, color))
        .collect()
}

fn linear_rgb_stops(stops: &[(f32, tiny_skia::Color)]) -> Vec<(f32, tiny_skia::Color)> {
    const MAX_DEPTH: u8 = 8;
    const TOLERANCE: f32 = 0.5 / 255.0;

    type Rgba = [f32; 4];

    fn mix(a: Rgba, b: Rgba, t: f32) -> Rgba {
        std::array::from_fn(|i| a[i] + (b[i] - a[i]) * t)
    }

    fn to_linear(c: Rgba) -> Rgba {
        let f = |v: f32| {
            if v <= 0.04045 {
                v / 12.92
            } else {
                ((v + 0.055) / 1.055).powf(2.4)
            }
        };
        [f(c[0]), f(c[1]), f(c[2]), c[3]]
    }

    fn to_srgb(c: Rgba) -> Rgba {
        let f = |v: f32| {
            if v <= 0.0031308 {
                v * 12.92
            } else {
                1.055 * v.powf(1.0 / 2.4) - 0.055
            }
        };
        [f(c[0]), f(c[1]), f(c[2]), c[3]]
    }

    fn split(
        (a, b): (Rgba, Rgba),
        (pos_a, pos_b): (f32, f32),
        (t0, c0): (f32, Rgba),
        (t1, c1): (f32, Rgba),
        depth: u8,
        out: &mut Vec<(f32, tiny_skia::Color)>,
    ) {
        let t = (t0 + t1) / 2.0;
        let exact = to_srgb(mix(a, b, t));
        let approx = mix(c0, c1, 0.5);
        let close = (0..3).all(|i| (exact[i] - approx[i]).abs() <= TOLERANCE);
        if close || depth == MAX_DEPTH {
            return;
        }

        split((a, b), (pos_a, pos_b), (t0, c0), (t, exact), depth + 1, out);
        if let Some(color) = tiny_skia::Color::from_rgba(exact[0], exact[1], exact[2], exact[3]) {
            out.push((pos_a + (pos_b - pos_a) * t, color));
        }
        split((a, b), (pos_a, pos_b), (t, exact), (t1, c1), depth + 1, out);
    }

    let rgba = |c: tiny_skia::Color| [c.red(), c.green(), c.blue(), c.alpha()];

    let mut out = Vec::with_capacity(stops.len());
    for pair in stops.windows(2) {
        let (c0, c1) = (rgba(pair[0].1), rgba(pair[1].1));
        let positions = (pair[0].0, pair[1].0);
        out.push(pair[0]);
        if positions.0 < positions.1 {
            let colors = (to_linear(c0), to_linear(c1));
            split(colors, positions, (0.0, c0), (1.0, c1), 0, &mut out);
        }
    }
    out.extend(stops.last());
    out
}

/// Oxtrope: the px of a pattern's tile, and what its content is drawn on them with.
pub fn pattern_place(
    pattern: &usvg::Pattern,
    ctx: &Context,
    transform: tiny_skia::Transform,
) -> Option<(tiny_skia::IntSize, Context<'static>, tiny_skia::Transform)> {
    let (sx, sy) = {
        let ts2 = transform.pre_concat(pattern.transform());
        ts2.get_scale()
    };

    let rect = pattern.rect();
    let img_size = tiny_skia::IntSize::from_wh(
        (rect.width() * sx).round() as u32,
        (rect.height() * sy).round() as u32,
    )?;

    let sx = img_size.width() as f32 / rect.width();
    let sy = img_size.height() as f32 / rect.height();
    let transform = tiny_skia::Transform::from_scale(sx, sy);
    let ctx = Context {
        max_bbox: ctx.max_bbox,
        needed_bbox: tiny_skia::IntRect::from_xywh(0, 0, img_size.width(), img_size.height())?,
        origin: (0, 0),
        area: None,
        skipped: None,
    };
    Some((img_size, ctx, transform))
}

fn render_pattern_pixmap(
    pattern: &usvg::Pattern,
    ctx: &Context,
    transform: tiny_skia::Transform,
) -> Option<(tiny_skia::Pixmap, tiny_skia::Transform)> {
    let (img_size, ctx, transform) = pattern_place(pattern, ctx, transform)?;
    let mut pixmap = tiny_skia::Pixmap::new(img_size.width(), img_size.height())?;
    let rect = pattern.rect();
    let (sx, sy) = (transform.sx, transform.sy);
    crate::render::render_nodes(pattern.root(), &ctx, transform, &mut pixmap.as_mut());

    let mut ts = tiny_skia::Transform::default();
    ts = ts.pre_concat(pattern.transform());
    ts = ts.pre_translate(rect.x(), rect.y());
    ts = ts.pre_scale(1.0 / sx, 1.0 / sy);

    Some((pixmap, ts))
}
