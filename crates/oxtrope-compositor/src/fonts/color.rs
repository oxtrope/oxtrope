//! Canvas colour glyphs (`CanvasOutlineDto.color`): a colour glyph as the patched `usvg` draws it in
//! SVG and `Text` (`usvg::color_glyph`: a COLR glyph, an `SVG ` table document or a PNG bitmap of
//! the largest strike, in that order) turned into a [`Picture`], the canvas calls that draw the same
//! node: fills and strokes of paths with solid colours and linear, radial and conic gradients, PNG
//! images, and groups that clip or draw on a layer of their own (opacity, a blend mode, isolation)
//! composited by `globalCompositeOperation`. Everything is in the glyph's own space: font units, y
//! down, the origin at the glyph's origin (the binding draws a glyph by `translate(x, y) scale(s,
//! s)`).
//!
//! Canvas gradients have no spread and the conic one no end angle, so a gradient with `repeat` or
//! `reflect` and a partial conic are unrolled into stops over what they paint (`unroll`), Oxtrope's
//! rule: a linear one over the projection of the painted path onto its axis, a radial one from the
//! circle of radius 0 to the first circle that holds the painted path (circles that nest; a cone is
//! refused), a conic one over the turn from straight up (the rule of vendor/README.md, `usvg` item
//! 8). More than [`MAX_STOPS`] stops after unrolling is refused. What the mapping lacks is a
//! refusal the binding turns into code 2 ([`Picture::refusal`]).

use std::fmt::Write as _;

use usvg::tiny_skia_path::{self, Path, Rect, Transform};

/// Oxtrope's cap on the stops of one canvas gradient after unrolling.
pub const MAX_STOPS: usize = 1024;

/// A straight (not premultiplied) 8-bit RGBA colour.
pub type Rgba = [u8; 4];

/// A canvas paint in its op's own space (the op's transform maps it to the glyph's space).
#[derive(Clone, Debug, PartialEq)]
pub enum Paint {
    Color(Rgba),
    /// `createLinearGradient(x0, y0, x1, y1)`.
    Linear {
        p: [f32; 4],
        stops: Vec<(f32, Rgba)>,
    },
    /// `createRadialGradient(x0, y0, r0, x1, y1, r1)`.
    Radial {
        p: [f32; 6],
        stops: Vec<(f32, Rgba)>,
    },
    /// `createConicGradient(angle, x, y)`, the angle in radians from +x, clockwise.
    Conic {
        p: [f32; 3],
        stops: Vec<(f32, Rgba)>,
    },
}

/// A clip shape: path data in its own space, the fill rule and the transform to the glyph's space.
#[derive(Clone, Debug, PartialEq)]
pub struct Clip {
    pub d: String,
    pub evenodd: bool,
    pub transform: [f32; 6],
}

/// One canvas call of a picture, in order. `Begin`/`End` pair up: the clips intersect the
/// drawing until the matching `End`; a `layer` draws the ops between them on a layer of their own
/// (within `bounds`, glyph space), composited at `End` with `opacity` and `blend`.
#[derive(Clone, Debug, PartialEq)]
pub enum Op {
    Begin {
        layer: bool,
        opacity: f32,
        /// A `globalCompositeOperation` name.
        blend: &'static str,
        clips: Vec<Clip>,
        bounds: Option<[f32; 4]>,
    },
    End,
    Fill {
        d: String,
        evenodd: bool,
        transform: [f32; 6],
        paint: Paint,
    },
    Stroke {
        d: String,
        transform: [f32; 6],
        paint: Paint,
        width: f32,
        cap: &'static str,
        join: &'static str,
        miter_limit: f32,
        dash: Vec<f32>,
        dash_offset: f32,
    },
    /// Image `index` of [`Picture::images`] drawn at (0, 0) at its own size, by `transform`;
    /// `smooth`: filtered (the image's rendering mode is not a nearest-neighbour one).
    Image {
        index: u32,
        transform: [f32; 6],
        smooth: bool,
    },
}

/// A decoded image of a picture: straight RGBA, row by row.
#[derive(Clone, Debug, PartialEq)]
pub struct PictureImage {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// A colour glyph as canvas calls (`CanvasColorDto`): its ops, its images, the bounds of what it
/// paints (glyph space) and, when the mapping lacks something it uses, the refusal, in which case
/// `ops` is empty.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Picture {
    pub ops: Vec<Op>,
    pub images: Vec<PictureImage>,
    pub bounds: Option<[f32; 4]>,
    pub refusal: Option<String>,
}

impl Picture {
    /// The bytes the picture holds, for the text cache's bound.
    pub fn bytes(&self) -> usize {
        let op = |o: &Op| {
            std::mem::size_of::<Op>()
                + match o {
                    Op::Begin { clips, .. } => clips
                        .iter()
                        .map(|c| std::mem::size_of::<Clip>() + c.d.capacity())
                        .sum(),
                    Op::Fill { d, paint, .. } => d.capacity() + paint_bytes(paint),
                    Op::Stroke { d, paint, dash, .. } => {
                        d.capacity() + paint_bytes(paint) + dash.capacity() * 4
                    }
                    Op::End | Op::Image { .. } => 0,
                }
        };
        std::mem::size_of::<Self>()
            + self.ops.iter().map(op).sum::<usize>()
            + self
                .images
                .iter()
                .map(|i| std::mem::size_of::<PictureImage>() + i.rgba.capacity())
                .sum::<usize>()
            + self.refusal.as_ref().map_or(0, String::capacity)
    }
}

fn paint_bytes(p: &Paint) -> usize {
    match p {
        Paint::Color(_) => 0,
        Paint::Linear { stops, .. } | Paint::Radial { stops, .. } | Paint::Conic { stops, .. } => {
            stops.capacity() * std::mem::size_of::<(f32, Rgba)>()
        }
    }
}

/// A colour glyph's source, kept natively (for `canvas_picture`): the node the patched `usvg` draws
/// (a PNG still encoded, an `SVG ` document or a COLR glyph as parsed) and whether it uses a
/// composite mode Oxtrope refuses. Its picture is built when the binding asks for it, at the
/// glyph's first draw in an outline generation, and is not kept here: the binding keeps it for the
/// generation, counted in the outline table's bytes.
pub struct Source {
    glyph: usvg::ColorGlyph,
    unbounded: Option<skrifa::font::glyph::color::CompositeMode>,
}

impl std::fmt::Debug for Source {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Source")
            .field("kind", &self.glyph.kind)
            .field("unbounded", &self.unbounded)
            .finish()
    }
}

impl Source {
    /// The source of glyph `id` of `font` (the face at its drawn variation coordinates), or `None`
    /// when the patched `usvg` draws the glyph by its outline. Decodes nothing.
    pub fn of(font: &skrifa::Font, id: u32) -> Option<Self> {
        let glyph = usvg::color_glyph(font, usvg::GlyphId(id))?;
        let unbounded = if glyph.kind == usvg::ColorGlyphKind::Colr {
            unbounded_mode(font, id)
        } else {
            None
        };
        Some(Self { glyph, unbounded })
    }

    /// Its picture: an image decoded, the node mapped to canvas calls.
    pub fn picture(&self) -> Picture {
        build(&self.glyph, self.unbounded)
    }

    /// The bytes it holds, for the text cache's bound: its node (an image's encoded bytes, a path's
    /// points).
    pub fn bytes(&self) -> usize {
        std::mem::size_of::<Self>() + node_bytes(&self.glyph.node)
    }
}

fn node_bytes(node: &usvg::Node) -> usize {
    match node {
        usvg::Node::Group(g) => 256 + g.children().iter().map(node_bytes).sum::<usize>(),
        usvg::Node::Path(p) => 128 + p.data().points().len() * 8 + p.data().verbs().len(),
        usvg::Node::Image(i) => {
            256 + match i.kind() {
                usvg::ImageKind::PNG(d)
                | usvg::ImageKind::JPEG(d)
                | usvg::ImageKind::GIF(d)
                | usvg::ImageKind::WEBP(d) => d.len(),
                usvg::ImageKind::SVG(t) => {
                    node_bytes(&usvg::Node::Group(Box::new(t.root().clone())))
                }
            }
        }
        usvg::Node::Text(t) => {
            256 + node_bytes(&usvg::Node::Group(Box::new(t.flattened().clone())))
        }
    }
}

/// The picture of glyph `id` of `font` (the face at its drawn variation coordinates), or `None`
/// when the patched `usvg` draws the glyph by its outline (built at once: [`Source::of`] then
/// [`Source::picture`]).
pub fn picture(font: &skrifa::Font, id: u32) -> Option<Picture> {
    Some(Source::of(font, id)?.picture())
}

/// The refusal of a COLRv1 composite mode Oxtrope does not draw, in `Text` and canvas alike.
pub fn unbounded_refusal(mode: skrifa::font::glyph::color::CompositeMode) -> String {
    format!(
        "uses the COLRv1 composite mode {mode:?}, which clears the backdrop where its source is \
         transparent; not supported yet in Text or canvas: the source's layer \
         must span the outer isolated group, a layer of the composite's size per composite"
    )
}

fn build(
    glyph: &usvg::ColorGlyph,
    unbounded: Option<skrifa::font::glyph::color::CompositeMode>,
) -> Picture {
    if let Some(mode) = unbounded {
        return refused(unbounded_refusal(mode));
    }
    let mut b = Build::default();
    let bounds = b.node(&glyph.node, glyph.transform);
    if let Some(r) = b.refusal {
        return refused(r);
    }
    Picture {
        ops: b.ops,
        images: b.images,
        bounds: bounds.map(|r| [r.left(), r.top(), r.right(), r.bottom()]),
        refusal: None,
    }
}

fn refused(what: String) -> Picture {
    Picture {
        refusal: Some(what),
        ..Picture::default()
    }
}

/// The first COLRv1 composite mode of glyph `id` that is unbounded (`clear`, `src`, `src_in`,
/// `dest_in`, `src_out`, `dest_atop`: each changes the backdrop where its source is transparent),
/// which Oxtrope refuses in `Text` and canvas; the patched `usvg` draws every other mode
/// (`text/colr.rs`, `push_layer`).
pub fn unbounded_mode(
    font: &skrifa::Font,
    id: u32,
) -> Option<skrifa::font::glyph::color::CompositeMode> {
    use skrifa::font::glyph::color::{Brush, CompositeMode as M, PaintSink};
    use skrifa::raw::types::{BoundingBox, GlyphId, Matrix};
    struct Modes(Option<M>);
    impl PaintSink for Modes {
        fn push_transform(&mut self, _: Matrix<f32>) {}
        fn pop_transform(&mut self) {}
        fn push_clip_glyph(&mut self, _: GlyphId) {}
        fn push_clip_box(&mut self, _: BoundingBox<f32>) {}
        fn pop_clip(&mut self) {}
        fn fill(&mut self, _: Brush<'_>) {}
        fn push_layer(&mut self, mode: M) {
            let unbounded = matches!(
                mode,
                M::Clear | M::Src | M::SrcIn | M::DestIn | M::SrcOut | M::DestAtop
            );
            if unbounded && self.0.is_none() {
                self.0 = Some(mode);
            }
        }
    }
    if font.color_glyphs().is_empty() {
        return None;
    }
    let glyph = font.color_glyphs().get(skrifa::GlyphId::new(id))?;
    let mut modes = Modes(None);
    glyph.paint(&mut modes).ok()?;
    modes.0
}

#[derive(Default)]
struct Build {
    ops: Vec<Op>,
    images: Vec<PictureImage>,
    refusal: Option<String>,
}

fn affine(ts: Transform) -> [f32; 6] {
    [ts.sx, ts.ky, ts.kx, ts.sy, ts.tx, ts.ty]
}

fn union(a: Option<Rect>, b: Option<Rect>) -> Option<Rect> {
    match (a, b) {
        (Some(a), Some(b)) => Rect::from_ltrb(
            a.left().min(b.left()),
            a.top().min(b.top()),
            a.right().max(b.right()),
            a.bottom().max(b.bottom()),
        ),
        (a, None) => a,
        (None, b) => b,
    }
}

/// SVG path data of `path` (absolute commands, the numbers as `f32` print them).
pub fn path_d(path: &Path) -> String {
    use tiny_skia_path::PathSegment as S;
    let mut d = String::new();
    let sep = |d: &mut String, c: char| {
        if !d.is_empty() {
            d.push(' ');
        }
        d.push(c);
    };
    for seg in path.segments() {
        match seg {
            S::MoveTo(p) => {
                sep(&mut d, 'M');
                let _ = write!(d, "{} {}", p.x, p.y);
            }
            S::LineTo(p) => {
                sep(&mut d, 'L');
                let _ = write!(d, "{} {}", p.x, p.y);
            }
            S::QuadTo(c, p) => {
                sep(&mut d, 'Q');
                let _ = write!(d, "{} {} {} {}", c.x, c.y, p.x, p.y);
            }
            S::CubicTo(c0, c1, p) => {
                sep(&mut d, 'C');
                let _ = write!(d, "{} {} {} {} {} {}", c0.x, c0.y, c1.x, c1.y, p.x, p.y);
            }
            S::Close => sep(&mut d, 'Z'),
        }
    }
    d
}

impl Build {
    /// Refuses the picture for `what`, which canvas lacks and what adding it costs: the first
    /// refusal stays. `Text` draws all of these through the rasterizer, so the message says so.
    fn refuse(&mut self, what: &str, cost: &str) {
        self.refusal.get_or_insert_with(|| {
            format!(
                "{what}; not supported yet in canvas text: {cost}; a Text \
                 draws it"
            )
        });
    }

    /// Emits the ops of `node` under `ts` (node space to glyph space), as `resvg` renders it
    /// (`render_node`); returns the glyph-space bounds of what it paints.
    fn node(&mut self, node: &usvg::Node, ts: Transform) -> Option<Rect> {
        match node {
            usvg::Node::Group(g) => self.group(g, ts),
            usvg::Node::Path(p) => self.path(p, ts),
            usvg::Node::Image(i) => self.image(i, ts),
            usvg::Node::Text(t) => self.group(t.flattened(), ts),
        }
    }

    fn group(&mut self, g: &usvg::Group, ts: Transform) -> Option<Rect> {
        let ts = ts.pre_concat(g.transform());
        // COLRv1 `dest`: the source is not drawn (Oxtrope's private mode, `usvg` item 16).
        if g.blend_mode() == usvg::BlendMode::Destination {
            return None;
        }
        if g.mask().is_some() {
            self.refuse(
                "uses an SVG mask",
                "it needs a luminance or alpha layer per masked group and draw",
            );
            return None;
        }
        if !g.filters().is_empty() {
            self.refuse(
                "uses an SVG filter",
                "it needs the rasterizer's filter primitives rewritten as canvas layers",
            );
            return None;
        }
        let layer =
            g.isolate() || g.opacity().get() != 1.0 || g.blend_mode() != usvg::BlendMode::Normal;
        let mut clips = Vec::new();
        let mut clip = g.clip_path();
        while let Some(cp) = clip {
            let cts = ts.pre_concat(cp.transform());
            let mut shapes = Vec::new();
            clip_shapes(cp.root(), cts, &mut shapes, self);
            if shapes.len() != 1 {
                self.refuse(
                    "uses a clip path of more or fewer than one shape",
                    "it needs a coverage layer per clip path and draw",
                );
                return None;
            }
            clips.extend(shapes);
            clip = cp.clip_path();
        }
        if !layer && clips.is_empty() {
            let mut b = None;
            for c in g.children() {
                b = union(b, self.node(c, ts));
            }
            return b;
        }
        let at = self.ops.len();
        self.ops.push(Op::Begin {
            layer,
            opacity: g.opacity().get(),
            blend: blend_name(g.blend_mode()),
            clips,
            bounds: None,
        });
        let mut b = None;
        for c in g.children() {
            b = union(b, self.node(c, ts));
        }
        self.ops.push(Op::End);
        if let Some(Op::Begin { bounds, .. }) = self.ops.get_mut(at) {
            *bounds = b.map(|r| [r.left(), r.top(), r.right(), r.bottom()]);
        }
        b
    }

    fn path(&mut self, p: &usvg::Path, ts: Transform) -> Option<Rect> {
        if !p.is_visible() {
            return None;
        }
        if !p.rendering_mode().use_shape_antialiasing() {
            self.refuse(
                "asks for paths without anti-aliasing (shape-rendering), which canvas cannot turn off",
                "it needs a coverage layer thresholded per path",
            );
            return None;
        }
        let fill = |b: &mut Self| p.fill().map(|f| b.fill(p.data(), f, ts)).unwrap_or(None);
        let stroke = |b: &mut Self| {
            p.stroke()
                .map(|s| b.stroke(p.data(), s, ts))
                .unwrap_or(None)
        };
        let (first, second) = if p.paint_order() == usvg::PaintOrder::FillAndStroke {
            let a = fill(self);
            (a, stroke(self))
        } else {
            let a = stroke(self);
            (a, fill(self))
        };
        union(first, second)
    }

    fn fill(&mut self, data: &Path, f: &usvg::Fill, ts: Transform) -> Option<Rect> {
        // `resvg` fills no path without area (`fill_path`).
        let b = data.bounds();
        if b.width() == 0.0 || b.height() == 0.0 {
            return None;
        }
        let (paint, space) = self.paint(f.paint(), f.opacity(), data, 0.0)?;
        let path = data.clone().transform(space.invert()?)?;
        let transform = ts.pre_concat(space);
        self.ops.push(Op::Fill {
            d: path_d(&path),
            evenodd: f.rule() == usvg::FillRule::EvenOdd,
            transform: affine(transform),
            paint,
        });
        b.transform(ts)
    }

    fn stroke(&mut self, data: &Path, s: &usvg::Stroke, ts: Transform) -> Option<Rect> {
        let width = s.width().get();
        let pad = width / 2.0 * s.miterlimit().get().max(std::f32::consts::SQRT_2);
        // A spread gradient is unrolled over what the stroke paints: the path's box grown by the
        // stroke's reach.
        let (paint, space) = self.paint(s.paint(), s.opacity(), data, pad)?;
        // A stroke is drawn in the paint's space, so that space may only turn, move and scale
        // evenly (the line's width and dashes are scaled by it).
        let k = (space.sx * space.sy - space.kx * space.ky).abs().sqrt();
        let similar = (space.sx - space.sy).abs() <= 1e-4 * k.max(1.0)
            && (space.kx + space.ky).abs() <= 1e-4 * k.max(1.0)
            || (space.sx + space.sy).abs() <= 1e-4 * k.max(1.0)
                && (space.kx - space.ky).abs() <= 1e-4 * k.max(1.0);
        if !similar || k == 0.0 {
            self.refuse(
                "strokes with a gradient whose transform skews or scales unevenly",
                "it needs the stroke outlined in the path's space, then filled",
            );
            return None;
        }
        let join = match s.linejoin() {
            usvg::LineJoin::Miter => "miter",
            usvg::LineJoin::Round => "round",
            usvg::LineJoin::Bevel => "bevel",
            usvg::LineJoin::MiterClip => {
                self.refuse(
                    "strokes with stroke-linejoin miter-clip, which canvas lacks",
                    "it needs the stroke outlined natively, then filled",
                );
                return None;
            }
        };
        let cap = match s.linecap() {
            usvg::LineCap::Butt => "butt",
            usvg::LineCap::Round => "round",
            usvg::LineCap::Square => "square",
        };
        let path = data.clone().transform(space.invert()?)?;
        self.ops.push(Op::Stroke {
            d: path_d(&path),
            transform: affine(ts.pre_concat(space)),
            paint,
            width: width / k,
            cap,
            join,
            miter_limit: s.miterlimit().get(),
            dash: s
                .dasharray()
                .map(|d| d.iter().map(|v| v / k).collect())
                .unwrap_or_default(),
            dash_offset: s.dashoffset() / k,
        });
        let b = data.bounds();
        Rect::from_ltrb(
            b.left() - pad,
            b.top() - pad,
            b.right() + pad,
            b.bottom() + pad,
        )?
        .transform(ts)
    }

    fn image(&mut self, i: &usvg::Image, ts: Transform) -> Option<Rect> {
        if !i.is_visible() {
            return None;
        }
        let data = match i.kind() {
            usvg::ImageKind::PNG(data) => data,
            usvg::ImageKind::SVG(_) => {
                self.refuse(
                    "draws a nested SVG image",
                    "it needs the nested document's own picture",
                );
                return None;
            }
            _ => {
                self.refuse(
                    "draws a JPEG, GIF or WebP image",
                    "it needs their decoders in the canvas text path, as the rasterizer has them",
                );
                return None;
            }
        };
        // Decoded as `resvg` decodes it; an image that does not decode draws nothing there.
        let pixmap = resvg::tiny_skia::Pixmap::decode_png(data).ok()?;
        let (w, h) = (pixmap.width(), pixmap.height());
        let mut rgba = Vec::with_capacity(pixmap.data().len());
        for px in pixmap.pixels() {
            let c = px.demultiply();
            rgba.extend_from_slice(&[c.red(), c.green(), c.blue(), c.alpha()]);
        }
        let index = u32::try_from(self.images.len()).ok()?;
        self.images.push(PictureImage {
            width: w,
            height: h,
            rgba,
        });
        let smooth = matches!(
            i.rendering_mode(),
            usvg::ImageRendering::OptimizeQuality
                | usvg::ImageRendering::Smooth
                | usvg::ImageRendering::HighQuality
        );
        self.ops.push(Op::Image {
            index,
            transform: affine(ts),
            smooth,
        });
        #[allow(clippy::cast_precision_loss)]
        Rect::from_xywh(0.0, 0.0, w as f32, h as f32)?.transform(ts)
    }

    /// A paint for `data` (its own space) painted `pad` past its box (a stroke's reach), with the
    /// space the paint is drawn in (from the paint's space to `data`'s): identity for a colour, the
    /// gradient's transform for a gradient. `None`: nothing is painted (a gradient without stops, a
    /// singular transform, a spread that paints nothing), or a refusal.
    fn paint(
        &mut self,
        p: &usvg::Paint,
        opacity: usvg::Opacity,
        data: &Path,
        pad: f32,
    ) -> Option<(Paint, Transform)> {
        let stops_of = |g: &usvg::BaseGradient| -> Vec<(f32, Rgba)> {
            g.stops()
                .iter()
                .map(|s| {
                    let c = s.color();
                    (
                        s.offset().get(),
                        [c.red, c.green, c.blue, (s.opacity() * opacity).to_u8()],
                    )
                })
                .collect()
        };
        let base: &usvg::BaseGradient = match p {
            usvg::Paint::Color(c) => {
                return Some((
                    Paint::Color([c.red, c.green, c.blue, opacity.to_u8()]),
                    Transform::identity(),
                ));
            }
            usvg::Paint::LinearGradient(g) => g,
            usvg::Paint::RadialGradient(g) => g,
            usvg::Paint::ConicGradient(g) => g,
            usvg::Paint::Pattern(_) => {
                self.refuse(
                    "paints with an SVG pattern",
                    "it needs the tile drawn as its own picture",
                );
                return None;
            }
        };
        if base.color_interpolation() == usvg::ColorInterpolation::LinearRGB {
            self.refuse(
                "has a gradient interpolated in linearRGB, which canvas gradients lack",
                "it needs the rasterizer's extra stops carried over",
            );
            return None;
        }
        let space = base.transform();
        let inv = space.invert()?;
        let stops = stops_of(base);
        if stops.is_empty() {
            return None;
        }
        // The painted area in the paint's space.
        let area = if pad > 0.0 {
            let b = data.bounds();
            Rect::from_ltrb(
                b.left() - pad,
                b.top() - pad,
                b.right() + pad,
                b.bottom() + pad,
            )?
            .transform(inv)?
        } else {
            data.clone().transform(inv)?.bounds()
        };
        let spread = base.spread_method();
        let paint = match p {
            usvg::Paint::LinearGradient(g) => {
                let (x0, y0, x1, y1) = (g.x1(), g.y1(), g.x2(), g.y2());
                // A degenerate line (`tiny-skia`'s threshold): `resvg` paints the last stop's
                // colour with pad and the gradient's average colour with repeat or reflect.
                if (x1 - x0).hypot(y1 - y0) <= 1.0 / 32768.0 {
                    let c = if spread == usvg::SpreadMethod::Pad {
                        stops.last()?.1
                    } else {
                        average(&stops)
                    };
                    return Some((Paint::Color(c), Transform::identity()));
                }
                if spread == usvg::SpreadMethod::Pad {
                    Paint::Linear {
                        p: [x0, y0, x1, y1],
                        stops,
                    }
                } else {
                    let (dx, dy) = (f64::from(x1 - x0), f64::from(y1 - y0));
                    let len2 = dx * dx + dy * dy;
                    let t = |x: f32, y: f32| {
                        ((f64::from(x - x0)) * dx + (f64::from(y - y0)) * dy) / len2
                    };
                    let ts = corners(area).map(|(x, y)| t(x, y));
                    let (ta, tb) = (
                        ts.iter().copied().fold(f64::INFINITY, f64::min),
                        ts.iter().copied().fold(f64::NEG_INFINITY, f64::max),
                    );
                    let stops = self.unrolled(&stops, spread, ta, tb)?;
                    #[allow(clippy::cast_possible_truncation)]
                    let at = |t: f64| {
                        [
                            (f64::from(x0) + t * dx) as f32,
                            (f64::from(y0) + t * dy) as f32,
                        ]
                    };
                    let (a, b) = (at(ta), at(tb));
                    Paint::Linear {
                        p: [a[0], a[1], b[0], b[1]],
                        stops,
                    }
                }
            }
            usvg::Paint::RadialGradient(g) => {
                let (fx, fy, fr, cx, cy, r) =
                    (g.fx(), g.fy(), g.fr().get(), g.cx(), g.cy(), g.r().get());
                if spread == usvg::SpreadMethod::Pad {
                    Paint::Radial {
                        p: [fx, fy, fr, cx, cy, r],
                        stops,
                    }
                } else {
                    let (ta, tb, p) = self.radial_range(area, [fx, fy, fr, cx, cy, r])?;
                    Paint::Radial {
                        p,
                        stops: self.unrolled(&stops, spread, ta, tb)?,
                    }
                }
            }
            usvg::Paint::ConicGradient(g) => {
                let (mut s, mut e) = (f64::from(g.start_angle()), f64::from(g.end_angle()));
                let stops = if (e - s).abs() <= 1.0 / 32768.0 {
                    // Equal angles (`resvg`'s threshold): pad paints the first stop's colour before
                    // the angle and the last stop's from it; reflect and repeat nothing.
                    if spread != usvg::SpreadMethod::Pad {
                        return None;
                    }
                    if s > e {
                        std::mem::swap(&mut s, &mut e);
                    }
                    let first = stops.first()?.1;
                    let last = stops.last()?.1;
                    #[allow(clippy::cast_possible_truncation)]
                    let at = (s / 360.0).clamp(0.0, 1.0) as f32;
                    vec![(0.0, first), (at, first), (at, last), (1.0, last)]
                } else {
                    // Canvas offset u is the angle 360·u from straight up; the conic's offset there
                    // is (angle − start) / (end − start).
                    self.unrolled(&stops, spread, -s / (e - s), (360.0 - s) / (e - s))?
                };
                Paint::Conic {
                    p: [-std::f32::consts::FRAC_PI_2, g.cx(), g.cy()],
                    stops,
                }
            }
            usvg::Paint::Color(_) | usvg::Paint::Pattern(_) => unreachable!("handled above"),
        };
        Some((paint, space))
    }

    /// The parameter range `[ta, tb]` of an unrolled radial gradient (circles `c(t)`, `r(t)`
    /// through the focal circle at 0 and the end circle at 1): from the circle of radius 0 to the
    /// first that holds `area`, with the canvas circles at those ends. Refused for circles that
    /// do not nest (a cone).
    fn radial_range(&mut self, area: Rect, g: [f32; 6]) -> Option<(f64, f64, [f32; 6])> {
        let [fx, fy, fr, cx, cy, r] = g.map(f64::from);
        let (dcx, dcy, dr) = (cx - fx, cy - fy, r - fr);
        let dc = dcx.hypot(dcy);
        if dr.abs() <= dc {
            self.refuse(
                "has a repeating or reflecting radial gradient whose circles do not nest (a cone), \
                 which canvas cannot unroll",
                "it needs a shader of its own",
            );
            return None;
        }
        let far = corners(area)
            .map(|(x, y)| (f64::from(x) - fx).hypot(f64::from(y) - fy))
            .into_iter()
            .fold(0.0, f64::max);
        // r(t) ≥ |p − c(t)| for every p of the area once |r(t)| − |t|·|Δc| ≥ |p − c0|.
        let reach = ((far - fr) / (dr.abs() - dc)).max(1.0);
        let zero = -fr / dr;
        let cover = if dr > 0.0 { reach } else { -reach };
        let at = |t: f64| {
            #[allow(clippy::cast_possible_truncation)]
            [
                (fx + t * dcx) as f32,
                (fy + t * dcy) as f32,
                (fr + t * dr).max(0.0) as f32,
            ]
        };
        let (a, b) = (at(zero), at(cover));
        Some((zero, cover, [a[0], a[1], 0.0, b[0], b[1], b[2]]))
    }

    fn unrolled(
        &mut self,
        stops: &[(f32, Rgba)],
        spread: usvg::SpreadMethod,
        ta: f64,
        tb: f64,
    ) -> Option<Vec<(f32, Rgba)>> {
        if let Some(s) = unroll(stops, spread, ta, tb) {
            Some(s)
        } else {
            self.refuse(
                &format!(
                    "has a gradient of more than {MAX_STOPS} stops once its spread or partial turn is \
                     unrolled into canvas stops (Oxtrope's cap)"
                ),
                "it needs a shader of its own",
            );
            None
        }
    }
}

fn corners(r: Rect) -> [(f32, f32); 4] {
    [
        (r.left(), r.top()),
        (r.right(), r.top()),
        (r.left(), r.bottom()),
        (r.right(), r.bottom()),
    ]
}

/// The shapes of a clip path's content under `ts`, as `resvg` draws a clip path (`clip.rs`): each
/// visible path with its clip rule, a nested group's transform applied and its opacity, mask and
/// filter not read, images skipped; a nested group with a clip path of its own is refused.
fn clip_shapes(g: &usvg::Group, ts: Transform, out: &mut Vec<Clip>, b: &mut Build) {
    for node in g.children() {
        match node {
            usvg::Node::Path(p) => {
                if !p.is_visible() {
                    continue;
                }
                out.push(Clip {
                    d: path_d(p.data()),
                    evenodd: p
                        .fill()
                        .is_some_and(|f| f.rule() == usvg::FillRule::EvenOdd),
                    transform: affine(ts),
                });
            }
            usvg::Node::Group(c) if c.clip_path().is_none() => {
                clip_shapes(c, ts.pre_concat(c.transform()), out, b);
            }
            usvg::Node::Text(t) => clip_shapes(t.flattened(), ts, out, b),
            usvg::Node::Image(_) => {}
            usvg::Node::Group(_) => b.refuse(
                "uses a clip path with a clipped group in it",
                "it needs a coverage layer per clip path and draw",
            ),
        }
    }
}

/// The average colour of a colour line over [0, 1] (`tiny-skia`'s, for a degenerate gradient that
/// repeats or reflects): each interval's mean weighted by its length, the first and last stops held
/// to the ends, straight channels.
fn average(stops: &[(f32, Rgba)]) -> Rgba {
    let mut sum = [0.0f64; 4];
    let ch = |c: Rgba, k: usize| f64::from(c[k]) / 255.0;
    for w in stops.windows(2) {
        let len = f64::from(w[1].0 - w[0].0);
        for (k, v) in sum.iter_mut().enumerate() {
            *v += 0.5 * len * (ch(w[0].1, k) + ch(w[1].1, k));
        }
    }
    if let (Some(first), Some(last)) = (stops.first(), stops.last()) {
        for (k, v) in sum.iter_mut().enumerate() {
            *v += f64::from(first.0) * ch(first.1, k) + (1.0 - f64::from(last.0)) * ch(last.1, k);
        }
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    sum.map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8)
}

fn blend_name(m: usvg::BlendMode) -> &'static str {
    use usvg::BlendMode as B;
    match m {
        B::Normal => "source-over",
        B::Multiply => "multiply",
        B::Screen => "screen",
        B::Overlay => "overlay",
        B::Darken => "darken",
        B::Lighten => "lighten",
        B::ColorDodge => "color-dodge",
        B::ColorBurn => "color-burn",
        B::HardLight => "hard-light",
        B::SoftLight => "soft-light",
        B::Difference => "difference",
        B::Exclusion => "exclusion",
        B::Hue => "hue",
        B::Saturation => "saturation",
        B::Color => "color",
        B::Luminosity => "luminosity",
        B::PlusLighter => "lighter",
        B::SourceAtop => "source-atop",
        B::DestinationOver => "destination-over",
        B::DestinationOut => "destination-out",
        B::Xor => "xor",
        // Not drawn: the group is skipped (`Build::group`).
        B::Destination => "destination",
    }
}

/// A gradient's colour line `stops` (offsets in [0, 1], ascending) with its `spread`, as canvas
/// stops over the parameter range `[ta, tb]` (canvas offset u at parameter `ta + u·(tb − ta)`):
/// a stop at each end and at every parameter in between where the spread colour line has a stop,
/// two where its colour jumps there (a hard stop, a repeat's seam). `None` past [`MAX_STOPS`].
pub fn unroll(
    stops: &[(f32, Rgba)],
    spread: usvg::SpreadMethod,
    ta: f64,
    tb: f64,
) -> Option<Vec<(f32, Rgba)>> {
    let offsets: Vec<f64> = stops.iter().map(|s| f64::from(s.0)).collect();
    let (lo, hi) = (ta.min(tb), ta.max(tb));
    if !lo.is_finite() || !hi.is_finite() {
        return None;
    }
    // The parameters where the spread line has a stop, within (lo, hi).
    let mut at: Vec<f64> = Vec::new();
    let push = |t: f64, at: &mut Vec<f64>| -> Option<()> {
        if t > lo && t < hi {
            at.push(t);
            if at.len() > MAX_STOPS {
                return None;
            }
        }
        Some(())
    };
    match spread {
        usvg::SpreadMethod::Pad => {
            for &o in &offsets {
                push(o, &mut at)?;
            }
        }
        usvg::SpreadMethod::Repeat => {
            let first = lo.floor();
            if hi - lo > MAX_STOPS as f64 {
                return None;
            }
            let mut k = first;
            while k <= hi {
                for &o in &offsets {
                    push(k + o, &mut at)?;
                }
                push(k, &mut at)?;
                k += 1.0;
            }
        }
        usvg::SpreadMethod::Reflect => {
            if hi - lo > MAX_STOPS as f64 {
                return None;
            }
            let mut k = (lo / 2.0).floor() * 2.0;
            while k <= hi {
                for &o in &offsets {
                    push(k + o, &mut at)?;
                    push(k + 2.0 - o, &mut at)?;
                }
                push(k + 1.0, &mut at)?;
                push(k, &mut at)?;
                k += 2.0;
            }
        }
    }
    at.sort_by(f64::total_cmp);
    at.dedup();
    let span = tb - ta;
    let u = |t: f64| if span == 0.0 { 0.0 } else { (t - ta) / span };
    // Before and after in canvas order: towards `ta` and towards `tb`.
    let dir = if span < 0.0 { -1.0 } else { 1.0 };
    let mut out: Vec<(f64, Rgba)> = Vec::with_capacity(at.len() * 2 + 2);
    let mut points: Vec<f64> = Vec::with_capacity(at.len() + 2);
    points.push(ta);
    if dir > 0.0 {
        points.extend(at.iter().copied());
    } else {
        points.extend(at.iter().rev().copied());
    }
    points.push(tb);
    for (i, &t) in points.iter().enumerate() {
        let eps = 1e-9 * t.abs().max(1.0);
        let mut before = color_at(stops, spread, t - dir * eps);
        let mut after = color_at(stops, spread, t + dir * eps);
        // An end takes the line's own colour there unless the line jumps at it (a seam on the
        // end): then the colour inside the range.
        let exact = color_at(stops, spread, t);
        let near = |a: Rgba, b: Rgba| a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= 1);
        if i == 0 && near(exact, after) {
            after = exact;
        }
        if i + 1 == points.len() && near(exact, before) {
            before = exact;
        }
        if i > 0 {
            out.push((u(t), before));
        }
        if i + 1 < points.len() && (i == 0 || after != before) {
            out.push((u(t), after));
        }
        if out.len() > MAX_STOPS {
            return None;
        }
    }
    #[allow(clippy::cast_possible_truncation)]
    Some(
        out.into_iter()
            .map(|(u, c)| (u.clamp(0.0, 1.0) as f32, c))
            .collect(),
    )
}

/// The colour of the spread colour line at parameter `t` (straight interpolation, as `tiny-skia`
/// and canvas gradients interpolate), rounded to 8 bits.
fn color_at(stops: &[(f32, Rgba)], spread: usvg::SpreadMethod, t: f64) -> Rgba {
    let s = match spread {
        usvg::SpreadMethod::Pad => t.clamp(0.0, 1.0),
        usvg::SpreadMethod::Repeat => t - t.floor(),
        usvg::SpreadMethod::Reflect => {
            let m = t - 2.0 * (t / 2.0).floor();
            if m > 1.0 { 2.0 - m } else { m }
        }
    };
    let (Some(first), Some(last)) = (stops.first(), stops.last()) else {
        return [0; 4];
    };
    if s <= f64::from(first.0) {
        return first.1;
    }
    if s >= f64::from(last.0) {
        return last.1;
    }
    let i = stops
        .iter()
        .rposition(|st| f64::from(st.0) <= s)
        .unwrap_or(0);
    let (a, b) = (stops[i], stops[(i + 1).min(stops.len() - 1)]);
    let w = f64::from(b.0 - a.0);
    let f = if w <= 0.0 {
        1.0
    } else {
        (s - f64::from(a.0)) / w
    };
    let mut c = [0u8; 4];
    for k in 0..4 {
        let v = f64::from(a.1[k]) + (f64::from(b.1[k]) - f64::from(a.1[k])) * f;
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        {
            c[k] = v.round().clamp(0.0, 255.0) as u8;
        }
    }
    c
}

#[cfg(test)]
#[path = "color_tests.rs"]
mod tests;
