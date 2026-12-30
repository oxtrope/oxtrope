//! The SVG layer rasterizer and its cache, neutral code outside `src/macos/`. One `Svg` layer document
//! becomes one premultiplied RGBA8 raster that the compositor draws as an `Rgba` layer through
//! [`RasterRef::texture`] and [`RasterRef::src_uv`].
//!
//! The cache: key `xxh3_64(svg_bytes, w, h)`; on top of the rasters pinned by in-flight frames it
//! keeps those the last frame drew ([`RasterCache::end_frame`]) and older ones up to
//! [`CACHE_ENTRIES`] entries, within a bound in bytes; a raster never changes once in an entry. Every [`RasterRef`] is one GPU
//! use of its entry: the `compositor` thread drops it when it removes the `InFlightComposite` that holds it, which decrements the
//! count. Eviction and buffer reuse only at zero uses, so the raster of frame N+1 never overwrites a buffer the GPU is reading
//! for frame N.
//!
//! A miss starts from the layer's last raster when the cache still has it: only what changed is
//! drawn, into a new raster, and the rest copied ([`redraw`]). A large drawing is made in bands on
//! the threads of the caller's pool ([`Drawing::draw`]).

mod redraw;
mod svg;
mod uses;

#[cfg(test)]
pub(crate) mod crop_tests;
#[cfg(test)]
mod redraw_tests;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet};
use std::hash::Hasher;
use std::ops::Range;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};

use oxtrope_core::{
    ErrorContext, ImagePixels, PipelineError, PixelData, SvgDocument, SvgImage, catch_panic,
};
use usvg::{ImageKind, Tree};

use crate::fonts::{FontIssue, FontLibrary, FontWarnings, svg_issues};
use crate::input::{Alpha, TexturePixels};
use crate::pages::{PAGE_SIZE, PageBuffer};
use crate::painted::Painted;
use redraw::{Changed, Drawn, TILE, Window};

/// The `<image>`/`<feImage>` file references of an `Svg` layer document or an SVG image, which
/// `submit_packet` resolves before the frame goes on (`SvgLayer::images`).
pub fn image_hrefs(svg: &[u8]) -> Vec<String> {
    svg::image_hrefs(svg)
}

/// The intrinsic size in CSS px of an SVG image (Oxtrope's rule in `svg::intrinsic_size`); `Err`
/// with the reason a document has none (code 1 at the caller).
pub fn svg_image_size(bytes: &[u8]) -> Result<(f64, f64), String> {
    svg::intrinsic_size(bytes)
}

/// The `usvg` tree of a text document (`text_paths`): the layer pre-pass of a 1 × 1 px layer (the
/// font axes written as for any layer) and the parse with the session's fonts, no images. `at`
/// names the caller in errors.
pub(crate) fn text_tree(
    text: &str,
    at: &str,
    lib: &Arc<FontLibrary>,
) -> Result<Tree, PipelineError> {
    let ctx = ErrorContext::default();
    let prepared = svg::prepare(
        text,
        at,
        &HashMap::new(),
        lib,
        svg::Kind::Layer((1, 1)),
        ctx,
    )?;
    svg::parse(&prepared, at, (1, 1), lib, &HashMap::new(), ctx)
}

/// The `usvg` images of a prepared document's `<image>` sources by their keys ([`svg::image_key`]):
/// a raster as its memoized PNG bytes, an SVG image as its own checked and parsed tree, drawn as
/// vectors where the `<image>` lands (so at device size). `path`: the document's element path; an
/// SVG image's font issues are added to `issues` with the path of its `<image>`.
fn image_kinds(
    png: &PngMemo,
    doc: &svg::Prepared,
    images: &HashMap<String, SvgImage>,
    path: &str,
    lib: &Arc<FontLibrary>,
    ctx: ErrorContext,
    issues: &mut Vec<(FontIssue, String)>,
) -> Result<svg::Images, PipelineError> {
    image_kinds_once(
        png,
        doc,
        images,
        path,
        lib,
        ctx,
        issues,
        &mut HashMap::new(),
    )
}

/// The SVG images of one drawing parsed so far, by the address of their document: files that show
/// one another several times would otherwise be parsed once for every way to them. The font issues
/// of one go to its first `<image>`.
type Parsed = HashMap<*const SvgDocument, Arc<ImageKind>>;

/// [`image_kinds`] with the documents already `parsed`.
#[allow(clippy::too_many_arguments)]
fn image_kinds_once(
    png: &PngMemo,
    doc: &svg::Prepared,
    images: &HashMap<String, SvgImage>,
    path: &str,
    lib: &Arc<FontLibrary>,
    ctx: ErrorContext,
    issues: &mut Vec<(FontIssue, String)>,
    parsed: &mut Parsed,
) -> Result<svg::Images, PipelineError> {
    let mut out = HashMap::new();
    for (i, href) in doc.image_hrefs.iter().enumerate() {
        // `prepare` refuses an href without a resolved source.
        let kind = match &images[href] {
            SvgImage::Pixels(pixels) => Arc::new(ImageKind::PNG(png.get(pixels)?)),
            SvgImage::Document(d) => match parsed.get(&Arc::as_ptr(d)) {
                Some(kind) => Arc::clone(kind),
                None => {
                    let at = format!("{path} > image {:?}", d.label);
                    let (tree, _) = document_tree(png, d, &at, lib, ctx, issues, parsed)?;
                    let kind = Arc::new(ImageKind::SVG(tree));
                    parsed.insert(Arc::as_ptr(d), Arc::clone(&kind));
                    kind
                }
            },
        };
        out.insert(svg::image_key(i), kind);
    }
    Ok(out)
}

/// An SVG image's document checked (`svg::prepare` with [`svg::Kind::File`]) and parsed at its
/// intrinsic size, which is returned with it; its own images recursively ([`image_kinds`]).
/// Errors (code 1, naming `at`): no intrinsic size, a document the rules refuse.
fn document_tree(
    png: &PngMemo,
    doc: &SvgDocument,
    at: &str,
    lib: &Arc<FontLibrary>,
    ctx: ErrorContext,
    issues: &mut Vec<(FontIssue, String)>,
    parsed: &mut Parsed,
) -> Result<(Tree, (f64, f64)), PipelineError> {
    let scene = |why: String| svg::scene_error(ctx, format!("SVG image at {at}: {why}"));
    let size = svg::intrinsic_size(&doc.bytes).map_err(scene)?;
    let text = std::str::from_utf8(&doc.bytes).map_err(|e| scene(format!("is not UTF-8: {e}")))?;
    let prepared = svg::prepare(text, at, &doc.images, lib, svg::Kind::File(size), ctx)?;
    let kinds = image_kinds_once(png, &prepared, &doc.images, at, lib, ctx, issues, parsed)?;
    let viewport = (size.0.ceil() as u32, size.1.ceil() as u32);
    let tree = svg::parse(&prepared, at, viewport, lib, &kinds, ctx)?;
    let path_of = |id: &str, groups: &[&str]| prepared.text_path(at, id, groups);
    issues.extend(svg_issues(lib, &tree, &path_of));
    Ok((tree, size))
}

/// The stack of a thread that draws SVG documents. `usvg` and `resvg` recurse per level of nesting,
/// also through a reference and from an `<image>` into its SVG image: at the limit, 1024 levels over
/// all the documents together, one document takes 2 to 4 MiB, in a debug build 4 to 8, more than a
/// default thread's 2 MiB. Only the pages used cost memory.
pub const STACK_SIZE: usize = 64 << 20;

/// Runs `draw` where its recursion fits: a document without SVG images of its own here (the JS
/// thread's 8 MiB hold one), `nested` ones on a thread with [`STACK_SIZE`].
fn with_stack<T: Send>(
    nested: bool,
    draw: impl FnOnce() -> Result<T, PipelineError> + Send,
) -> Result<T, PipelineError> {
    if !nested {
        return draw();
    }
    std::thread::scope(|s| {
        std::thread::Builder::new()
            .name("oxtrope-svg".to_owned())
            .stack_size(STACK_SIZE)
            .spawn_scoped(s, || catch_panic(draw).flatten())
            .map_err(|e| PipelineError::internal(format!("svg thread: {e}")))?
            .join()
            .unwrap_or_else(|_| Err(PipelineError::internal("svg thread: a panic".to_owned())))
    })
}

/// The most memory the layers of one document may take while they are open at the same time: a group
/// with an opacity, a filter, a mask or a blend mode is drawn on a layer of its own, which stays
/// until everything inside it is drawn. 129 layers of a 4K frame; a blur or a shadow with the largest
/// filter region there is, five canvases a side, takes 2 to 3 GiB at 4K, and a blur or shadow of a
/// full 8K layer with a region of three canvases a side needs 4.4 GiB and is refused. On a 16 GB
/// machine a run may have about 10 GiB in all, for several frames at once.
const MAX_OPEN_BYTES: u64 = 4 << 30;

/// The memory the layers of `tree` take on a canvas of `size` px ([`resvg::open_bytes`]), or why
/// that is refused.
fn open_bytes(
    tree: &Tree,
    transform: resvg::tiny_skia::Transform,
    max_filter: resvg::tiny_skia::IntRect,
    size: (u32, u32),
) -> Result<u64, String> {
    let bytes = resvg::open_bytes(tree, transform, max_filter, size);
    if bytes > MAX_OPEN_BYTES {
        return Err(format!(
            "its groups with an opacity, a filter, a mask or a blend mode take {:.1} GiB at {}x{} px while they are drawn, over {} GiB, the limit",
            bytes as f64 / f64::from(1 << 30),
            size.0,
            size.1,
            MAX_OPEN_BYTES >> 30
        ));
    }
    Ok(bytes)
}

/// [`open_bytes`] of a layer's document.
fn layer_open_bytes(
    tree: &Tree,
    layer: &SvgLayer<'_>,
    frame: (u32, u32),
) -> Result<u64, PipelineError> {
    let size = (layer.width, layer.height);
    let max_filter = max_filter(size.0, size.1, frame);
    let transform = resvg::tiny_skia::Transform::identity();
    open_bytes(tree, transform, max_filter, size)
        .map_err(|why| svg::scene_error(layer.ctx, format!("SVG layer at {}: {why}", layer.path)))
}

/// The largest side of an SVG image drawn as a `Sprite` source or mask: the texture limit.
pub const MAX_SVG_IMAGE_SIDE: u32 = MAX_SIDE;

/// An SVG image drawn as a `Sprite` source or mask: the part `region` (`[s0, t0, s1, t1]`, normalized to its intrinsic size) of
/// its document scaled to fill `width × height` px (the device size and the visible part `submit_packet` computes), as straight
/// RGBA8, the form of every image the compositor samples. `frame` is the output's size, which bounds filter regions with the
/// raster's ([`max_filter`]; `(0, 0)` for a raster of no frame, always the whole document). Returns the pixels and the document's
/// font issues (not yet recorded). Errors as [`document_tree`]; a zero or oversized side or an empty region is an engine
/// invariant (code 6).
pub fn rasterize_svg_image(
    doc: &SvgDocument,
    (width, height): (u32, u32),
    region: [f64; 4],
    frame: (u32, u32),
    at: &str,
    lib: &Arc<FontLibrary>,
    ctx: ErrorContext,
) -> Result<(ImagePixels, Vec<(FontIssue, String)>), PipelineError> {
    with_stack(doc.nesting > 1, || {
        draw_svg_image(doc, (width, height), region, frame, at, lib, ctx)
    })
}

/// [`rasterize_svg_image`] on the thread it runs on.
fn draw_svg_image(
    doc: &SvgDocument,
    (width, height): (u32, u32),
    region: [f64; 4],
    frame: (u32, u32),
    at: &str,
    lib: &Arc<FontLibrary>,
    ctx: ErrorContext,
) -> Result<(ImagePixels, Vec<(FontIssue, String)>), PipelineError> {
    let [s0, t0, s1, t1] = region;
    if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE || s1 <= s0 || t1 <= t0 {
        return Err(PipelineError::internal(format!(
            "SVG image {width}x{height} px of {region:?}: each side from 1 to {MAX_SIDE} px, a region"
        )));
    }
    let mut issues = Vec::new();
    let png = PngMemo::default();
    let at = format!("{at} > image {:?}", doc.label);
    let (tree, (w, h)) = document_tree(&png, doc, &at, lib, ctx, &mut issues, &mut HashMap::new())?;
    let mut rgba = vec![0u8; width as usize * height as usize * 4];
    let mut pixmap = resvg::tiny_skia::PixmapMut::from_bytes(&mut rgba, width, height)
        .expect("width × height × 4 bytes");
    // Document px → raster px: the region's left/top edge at 0.
    let (sx, sy) = (
        f64::from(width) / ((s1 - s0) * w),
        f64::from(height) / ((t1 - t0) * h),
    );
    let scale = resvg::tiny_skia::Transform::from_row(
        sx as f32,
        0.0,
        0.0,
        sy as f32,
        (-s0 * w * sx) as f32,
        (-t0 * h * sy) as f32,
    );
    let max_filter = max_filter(width, height, frame);
    open_bytes(&tree, scale, max_filter, (width, height))
        .map_err(|why| svg::scene_error(ctx, format!("SVG image at {at}: {why}")))?;
    resvg::render_window(&tree, scale, max_filter, (0, 0), &mut pixmap);
    unpremultiply(&mut rgba);
    Ok((
        ImagePixels {
            width,
            height,
            data: PixelData::Rgba8(rgba),
        },
        issues,
    ))
}

/// Premultiplied RGBA8 → straight, rounded to the nearest value.
fn unpremultiply(rgba: &mut [u8]) {
    for px in rgba.as_chunks_mut::<4>().0 {
        let a = u32::from(px[3]);
        if a != 0 && a != 255 {
            for c in &mut px[..3] {
                *c = ((u32::from(*c) * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
}

/// The rasterizer's CPU-only checks of `Svg` layers without a raster: the `NoGpu` dry run, one per
/// session, checks a document with the codes and element paths of a render.
#[derive(Debug, Default)]
pub struct SvgCheck {
    /// The encoded `<image>` sources handed to `usvg`, one per image.
    png: PngMemo,
    /// The documents already checked, by the raster cache's key (`xxh3_64(svg, w, h)`): a
    /// document drawn again is not checked again, as a raster cache hit is not parsed again.
    checked: HashSet<u64>,
    /// The documents the current packet's checks passed, remembered by [`Self::commit`] once the
    /// whole packet passed (a refused packet records no font issues, so its documents are checked
    /// again).
    pending: Vec<u64>,
}

impl SvgCheck {
    /// Checks one layer: the element pre-pass (a document that is not UTF-8 or does not parse, an
    /// element outside the SVG namespace or the supported list (`<foreignObject>` included),
    /// `<style>` and the `style` attribute, an `<image href>` without resolved pixels, a reference
    /// outside the document or a `<use>` reference cycle), then `usvg` parsing (`svg::parse`) with
    /// the `<image>` sources' bytes, each refusal code 1 as in [`RasterCache::rasterize`]. Returns
    /// the document's font issues with their element paths, in document order, not yet recorded, as
    /// [`Rasterized::issues`]; none for a document already checked (one of an earlier packet
    /// [`Self::commit`]ted, or of this packet). `frame` is the output's size, as in
    /// [`rasterize_svg_image`]; the same for the whole session.
    pub fn check(
        &mut self,
        layer: &SvgLayer<'_>,
        frame: (u32, u32),
        lib: &Arc<FontLibrary>,
    ) -> Result<Vec<(FontIssue, String)>, PipelineError> {
        let key = key(layer.svg, layer.width, layer.height);
        if self.checked.contains(&key) || self.pending.contains(&key) {
            return Ok(Vec::new());
        }
        let nested = layer
            .images
            .values()
            .any(|i| matches!(i, SvgImage::Document(_)));
        let png = &self.png;
        let issues = with_stack(nested, || {
            let doc = prepared(layer, lib)?;
            let mut image_issues = Vec::new();
            let images = image_kinds(
                png,
                &doc,
                layer.images,
                layer.path,
                lib,
                layer.ctx,
                &mut image_issues,
            )?;
            let tree = svg::parse(
                &doc,
                layer.path,
                (layer.width, layer.height),
                lib,
                &images,
                layer.ctx,
            )?;
            layer_open_bytes(&tree, layer, frame)?;
            let path_of = |id: &str, groups: &[&str]| doc.text_path(layer.path, id, groups);
            let mut issues = svg_issues(lib, &tree, &path_of);
            issues.extend(image_issues);
            Ok(issues)
        })?;
        self.pending.push(key);
        Ok(issues)
    }

    /// The packet passed: its documents are not checked again.
    pub fn commit(&mut self) {
        self.checked.extend(self.pending.drain(..));
    }

    /// The packet was refused: its documents will be checked again.
    pub fn discard(&mut self) {
        self.pending.clear();
    }
}

/// The pre-pass of a layer's document (`svg::prepare`), shared by the raster and [`check_svg`].
fn prepared(layer: &SvgLayer<'_>, lib: &FontLibrary) -> Result<svg::Prepared, PipelineError> {
    let text = std::str::from_utf8(layer.svg).map_err(|e| {
        svg::scene_error(
            layer.ctx,
            format!("SVG layer at {} is not UTF-8: {e}", layer.path),
        )
    })?;
    svg::prepare(
        text,
        layer.path,
        layer.images,
        lib,
        svg::Kind::Layer((layer.width, layer.height)),
        layer.ctx,
    )
}

/// Up to how many entries besides the pinned ones the cache keeps rasters the last frame did not
/// draw, and the images of [`PngMemo`].
const CACHE_ENTRIES: usize = 4;

/// The least bound on the bytes of the entries besides the pinned ones: 16 full-frame layers at
/// 1080p. [`RasterCache::for_frame`] raises it for a larger output.
const CACHE_BYTES: usize = 128 << 20;

/// The largest raster side: the texture limit (`submit_packet` refuses a larger layer with code 1).
const MAX_SIDE: u32 = crate::MAX_TEXTURE_SIDE;

/// One `Svg` layer to rasterize.
#[derive(Debug, Clone, Copy)]
pub struct SvgLayer<'a> {
    /// The finished document (merged in JS).
    pub svg: &'a [u8],
    /// The layer size in output px; the document is drawn to fill it.
    pub width: u32,
    pub height: u32,
    /// The layer's element path, for errors and font warnings.
    pub path: &'a str,
    /// The `<image href>` sources `submit_packet` resolved through the cache, by `href`.
    pub images: &'a HashMap<String, SvgImage>,
    /// The frame and layer of an error.
    pub ctx: ErrorContext,
}

/// The session's fonts and its font warnings.
#[derive(Debug, Clone, Copy)]
pub struct FontContext<'a> {
    pub lib: &'a Arc<FontLibrary>,
    pub warnings: &'a FontWarnings,
    /// The composition id of the warning lines.
    pub composition: &'a str,
}

/// What [`RasterCache::rasterize`] returns.
#[derive(Debug)]
pub struct Rasterized {
    /// `None`: an empty layer (no element that draws, or a zero size), not rasterized and no layer.
    pub raster: Option<RasterRef>,
    /// The document's font issues with their element paths, in document order, not yet recorded:
    /// the caller records them in layer order after the frame's parallel rasters
    /// ([`Rasterized::warnings`]), so the first path of an issue does not depend on thread timing.
    /// A cache hit parses nothing and has none.
    pub issues: Vec<(FontIssue, String)>,
}

impl Rasterized {
    /// Records the issues in the composition's record; returns the lines of those reported for the
    /// first time, for the caller to write (through the one log writer).
    pub fn warnings(&self, fonts: &FontContext<'_>) -> Vec<String> {
        self.issues
            .iter()
            .filter_map(|(issue, path)| fonts.warnings.first(fonts.composition, issue, path))
            .collect()
    }
}

/// The least layer area (px, 1 MiB of RGBA8) whose raster is cropped.
const CROP_MIN_PIXELS: u64 = 512 * 512;
/// The px added to each side of [`resvg::Part::drawn_bounds`]: anti-aliasing, the rounding of a filter or
/// group layer to whole px, and a transparent edge for the compositor's bilinear taps.
const CROP_MARGIN: f32 = 4.0;

/// The box the filter regions of a `width × height` px raster at (0, 0) in a `frame` px output are cut
/// to: two sizes more on each side, along each axis the larger of the raster's and the frame's. A
/// raster can be the part of a document the frame shows, so its own size alone would cut a filter
/// shorter the less of the document is visible.
fn max_filter(width: u32, height: u32, frame: (u32, u32)) -> resvg::tiny_skia::IntRect {
    resvg::max_filter_bbox(width.max(frame.0), height.max(frame.1))
}

/// The part `(ox, oy, rw, rh)` of the `w × h` layer to rasterize for a document whose parts have
/// these `bounds`: what it draws, when that is at most half of a large layer (a caption overlay),
/// else the whole layer; `None` when a large layer draws nothing on the canvas.
///
/// `ox` is a multiple of `align_px`, so the padded columns end where the whole layer's do: a path is
/// cut at the same x, whose sub-pixel steps `tiny-skia` counts from there.
fn crop_rect(bounds: &[Option<[f32; 4]>], w: u32, h: u32, align_px: u32) -> Option<Window> {
    if u64::from(w) * u64::from(h) < CROP_MIN_PIXELS {
        return Some((0, 0, w, h));
    }
    let [left, top, right, bottom] = bounds.iter().flatten().copied().reduce(|a, b| {
        [
            a[0].min(b[0]),
            a[1].min(b[1]),
            a[2].max(b[2]),
            a[3].max(b[3]),
        ]
    })?;
    let x0 = (left - CROP_MARGIN).floor().clamp(0.0, w as f32) as u32;
    let x0 = x0 - x0 % align_px;
    let y0 = (top - CROP_MARGIN).floor().clamp(0.0, h as f32) as u32;
    let x1 = (right + CROP_MARGIN).ceil().clamp(0.0, w as f32) as u32;
    let y1 = (bottom + CROP_MARGIN).ceil().clamp(0.0, h as f32) as u32;
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let (cw, ch) = (x1 - x0, y1 - y0);
    if u64::from(cw) * u64::from(ch) * 2 <= u64::from(w) * u64::from(h) {
        Some((x0, y0, cw, ch))
    } else {
        Some((0, 0, w, h))
    }
}

/// One raster: `height` rows of `padded_width` px, premultiplied RGBA8; columns
/// `width..padded_width` are zero. Its bytes start whole zeroed pages, which the compositor wraps as
/// a GPU buffer without a copy and holds (a clone of the `Arc`) until the GPU is done with it.
#[derive(Debug)]
struct Raster {
    width: u32,
    height: u32,
    padded_width: u32,
    origin: (u32, u32),
    layer_size: (u32, u32),
    data: Arc<PageBuffer>,
    /// Where it may be painted, `padded_width × height` px.
    painted: Painted,
    /// The layer it was drawn for ([`layer_key`]).
    layer: u64,
    /// What it was drawn from, for the layer's next raster; empty for a single step, of which
    /// nothing could be kept.
    parts: Vec<Drawn>,
}

impl Raster {
    /// The memory it holds: its whole pages and its parts (its marks, a thousandth of the pages, are
    /// not counted).
    fn bytes(&self) -> usize {
        self.data.capacity() + Drawn::bytes(&self.parts)
    }

    fn window(&self) -> Window {
        (self.origin.0, self.origin.1, self.width, self.height)
    }
}

/// One raster to draw: the `tiles` of `window` of a tree with the parts `parts`, listed in `drawn`
/// (empty for a single step).
struct Drawing<'a> {
    tree: &'a Tree,
    parts: &'a [resvg::Part<'a>],
    drawn: &'a [Drawn],
    tiles: &'a Changed,
    max_filter: resvg::tiny_skia::IntRect,
    window: Window,
    padded_w: u32,
    /// The memory of its layers on one thread ([`layer_open_bytes`]).
    open_bytes: u64,
    /// [`RasterCache::bands`] and [`RasterCache::band_probe`].
    #[cfg(test)]
    bands: usize,
    #[cfg(test)]
    band_probe: Option<fn(usize)>,
}

impl Drawing<'_> {
    /// Draws into `data`, zeroed; on several threads when that pays and the caller runs in a
    /// `rayon` pool, with the bytes of one thread. Returns the bands drawn.
    fn draw(&self, data: &mut PageBuffer) -> Result<usize, PipelineError> {
        let threads = rayon::current_thread_index().map_or(1, |_| rayon::current_num_threads());
        // Each band has the layers that reach it, at their full size.
        let affordable = MAX_OPEN_BYTES / self.open_bytes.max(1);
        let threads = threads.min(usize::try_from(affordable).unwrap_or(usize::MAX));
        let bands = self.tiles.bands(self.parts, self.drawn, threads);
        #[cfg(test)]
        let bands = if self.bands > 0 {
            redraw::even(self.window, self.bands)
        } else {
            bands
        };
        let Some((first, rest)) = bands.split_first().filter(|(_, rest)| !rest.is_empty()) else {
            self.band(self.tiles, data.bytes_mut());
            return Ok(1);
        };
        let row = self.padded_w as usize * 4 * TILE;
        let len = data.bytes().len();
        // Every band has pages of its own at the raster's size, of which it touches only those the
        // steps that reach it draw in. The first draws into the raster itself, and the rows of the
        // others are then copied over what it drew past its own. A panic is caught on its own
        // thread, where its backtrace is.
        let draw = |rows: &Range<usize>, data: &mut [u8]| {
            catch_panic(|| {
                #[cfg(test)]
                if let Some(probe) = self.band_probe {
                    probe(bands.iter().position(|b| b == rows).unwrap());
                }
                self.band(&self.tiles.band(rows), data);
            })
        };
        // The threads claim the bands one by one. This one then waits only for bands others are
        // drawing, asleep: `rayon`'s own waits take any job of the pool meanwhile, and one could be
        // the next frame's, which would hold this one back until it is done.
        let next = AtomicUsize::new(0);
        let drawn = Mutex::new(Vec::with_capacity(rest.len()));
        let ready = Condvar::new();
        let lock = || drawn.lock().unwrap_or_else(|e| e.into_inner());
        let work = || {
            while let Some(rows) = rest.get(next.fetch_add(1, Ordering::Relaxed)) {
                let own = catch_panic(|| PageBuffer::zeroed(len))
                    .and_then(|mut own| draw(rows, own.bytes_mut()).map(|()| own));
                lock().push((rows, own));
                ready.notify_one();
            }
        };
        let first = rayon::scope(|s| {
            for _ in 1..threads.min(bands.len()) {
                s.spawn(|_| work());
            }
            let first = draw(first, data.bytes_mut());
            work();
            let all = ready.wait_while(lock(), |d| d.len() < rest.len());
            drop(all);
            first
        });
        first?;
        for (rows, own) in drawn.into_inner().unwrap_or_else(|e| e.into_inner()) {
            let at = rows.start * row..(rows.end * row).min(len);
            data.bytes_mut()[at.clone()].copy_from_slice(&own?.bytes()[at]);
        }
        Ok(bands.len())
    }

    /// Draws `tiles`, by the parts that reach them.
    fn band(&self, tiles: &Changed, data: &mut [u8]) {
        // Nothing to draw: the document draws what the last one drew, or nothing changed here.
        let Some(area) = tiles.bounds(self.window) else {
            return;
        };
        let mut skipped = resvg::Skipped::new();
        tiles.skip(self.parts, self.drawn, &mut skipped);
        svg::render(
            self.tree,
            self.max_filter,
            self.window,
            (area, &skipped),
            self.padded_w,
            data,
        );
    }
}

#[derive(Debug)]
struct Entry {
    key: u64,
    raster: Arc<Raster>,
    gpu_uses: u32,
    last_use: u64,
    /// The last frame that drew it, counted by [`RasterCache::end_frame`].
    last_frame: u64,
}

#[derive(Debug)]
struct Inner {
    entries: Vec<Entry>,
    clock: u64,
    /// The frames ended ([`RasterCache::end_frame`]), so also the number of the frame that ends
    /// next: an entry drawn by the frame before it, by it or by one ahead of it goes only past the
    /// byte bound.
    ended: u64,
    /// The most bytes of entries without GPU uses.
    max_bytes: usize,
}

impl Inner {
    fn unused(&self) -> impl Iterator<Item = &Entry> {
        self.entries.iter().filter(|e| e.gpu_uses == 0)
    }

    fn unused_bytes(&self) -> usize {
        self.unused().map(|e| e.raster.bytes()).sum()
    }

    /// The least recently used entry without GPU uses, by the frame first (one ahead may be drawn
    /// before the frame that ends next): one the last frame did not draw, if any.
    fn oldest(&self) -> Option<usize> {
        (0..self.entries.len())
            .filter(|&i| self.entries[i].gpu_uses == 0)
            .min_by_key(|&i| (self.entries[i].last_frame, self.entries[i].last_use))
    }

    /// Bounds the entries without GPU uses: at most `max_bytes`, and none that the last frame did
    /// not draw past [`CACHE_ENTRIES`] entries.
    fn trim(&mut self) {
        while let Some(i) = self.oldest() {
            let old = self.old(i);
            if self.unused_bytes() <= self.max_bytes
                && !(old && self.unused().count() > CACHE_ENTRIES)
            {
                break;
            }
            self.entries.swap_remove(i);
        }
    }

    /// Whether the last ended frame did not draw the entry, nor any after it.
    fn old(&self, i: usize) -> bool {
        self.entries[i].last_frame + 1 < self.ended
    }

    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }
}

/// The raster cache of a session: shared by the thread that rasterizes and the `compositor` thread
/// that drops the [`RasterRef`]s.
#[derive(Debug, Clone)]
pub struct RasterCache {
    inner: Arc<Mutex<Inner>>,
    png: PngMemo,
    /// Pixels per row alignment unit: `align / 4`.
    align_px: u32,
    /// The output frame ([`max_filter`]).
    frame: (u32, u32),
    /// Every raster at its full layer size, the reference the crop is compared with.
    #[cfg(test)]
    uncropped: bool,
    /// The steps drawn and the steps there were of every raster made from a last one.
    #[cfg(test)]
    redrawn: Arc<Mutex<Vec<(usize, usize)>>>,
    /// The bands of every raster drawn.
    #[cfg(test)]
    banded: Arc<Mutex<Vec<usize>>>,
    /// Bands every raster is drawn in, whatever its work; 0 as outside tests.
    #[cfg(test)]
    bands: usize,
    /// Called with the number of each band before it is drawn, on its thread.
    #[cfg(test)]
    band_probe: Option<fn(usize)>,
}

/// The PNG bytes of the `<image href>` pixels (`svg::png_of`), per image, so an image used by many
/// rasters is encoded once. Keyed by the `Arc<ImagePixels>` pointer and held weakly: an entry of a
/// dropped image is never matched (its `Weak` no longer upgrades) and goes at the next lookup. At
/// most [`CACHE_ENTRIES`] images, least recently used out first, so the memo stays a few MB.
/// The last field is the `xxh3_128` of the bytes, once [`PngMemo::hash`] was asked for it.
type PngEntry = (Weak<ImagePixels>, Arc<Vec<u8>>, Option<u128>);

#[derive(Debug, Clone, Default)]
struct PngMemo {
    entries: Arc<Mutex<Vec<PngEntry>>>,
    /// How many times bytes were hashed.
    #[cfg(test)]
    hashed: Arc<std::sync::atomic::AtomicUsize>,
}

impl PngMemo {
    fn get(&self, pixels: &Arc<ImagePixels>) -> Result<Arc<Vec<u8>>, PipelineError> {
        {
            let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
            entries.retain(|(w, ..)| w.strong_count() > 0);
            if let Some(i) = entries
                .iter()
                .position(|(w, ..)| w.upgrade().is_some_and(|p| Arc::ptr_eq(&p, pixels)))
            {
                // Most recently used last.
                let hit = entries.remove(i);
                let png = Arc::clone(&hit.1);
                entries.push(hit);
                return Ok(png);
            }
        }
        let png = Arc::new(svg::png_of(pixels)?);
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.push((Arc::downgrade(pixels), Arc::clone(&png), None));
        if entries.len() > CACHE_ENTRIES {
            entries.remove(0);
        }
        Ok(png)
    }

    /// The `xxh3_128` of an image's bytes, kept while the memo has the image, so that a frame does
    /// not hash them again.
    fn hash(&self, png: &Arc<Vec<u8>>) -> u128 {
        let entries = || self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let kept = entries()
            .iter()
            .find(|e| Arc::ptr_eq(&e.1, png))
            .and_then(|e| e.2);
        if let Some(hash) = kept {
            return hash;
        }
        #[cfg(test)]
        self.hashed
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let hash = twox_hash::XxHash3_128::oneshot(png);
        if let Some(entry) = entries().iter_mut().find(|e| Arc::ptr_eq(&e.1, png)) {
            entry.2 = Some(hash);
        }
        hash
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
}

fn lock(inner: &Mutex<Inner>) -> MutexGuard<'_, Inner> {
    inner.lock().unwrap_or_else(|e| e.into_inner())
}

/// `xxh3_64(svg_bytes, w, h)`: the bytes, then `w` and `h` little-endian.
pub fn key(svg: &[u8], w: u32, h: u32) -> u64 {
    let mut hasher = twox_hash::XxHash3_64::with_seed(0);
    hasher.write(svg);
    hasher.write(&w.to_le_bytes());
    hasher.write(&h.to_le_bytes());
    hasher.finish()
}

/// What tells a layer from the others of a frame and stays the same from frame to frame: its
/// element path, and the document's viewport, which clips its raster. The path only finds the
/// raster to start from: two layers of one path cost a larger redraw, never wrong bytes.
fn layer_key(path: &str, viewport: usvg::Size) -> u64 {
    let mut hasher = twox_hash::XxHash3_64::with_seed(0);
    hasher.write(&viewport.width().to_bits().to_le_bytes());
    hasher.write(&viewport.height().to_bits().to_le_bytes());
    hasher.write(path.as_bytes());
    hasher.finish()
}

impl RasterCache {
    /// `row_align`: the `bytesPerRow` alignment of a texture on a buffer, read from the device at
    /// runtime (macOS: `minimumLinearTextureAlignmentForPixelFormat(.rgba8Unorm)`); a whole number
    /// of RGBA8 pixels, else an engine invariant breaks (code 6).
    pub fn new(row_align: usize) -> Result<Self, PipelineError> {
        if row_align == 0 || !row_align.is_multiple_of(4) || row_align / 4 > MAX_SIDE as usize {
            return Err(PipelineError::internal(format!(
                "raster row alignment {row_align} B is not a whole number of RGBA8 pixels"
            )));
        }
        Ok(Self {
            inner: Arc::new(Mutex::new(Inner {
                entries: Vec::new(),
                clock: 0,
                ended: 0,
                max_bytes: CACHE_BYTES,
            })),
            png: PngMemo::default(),
            align_px: (row_align / 4) as u32,
            frame: (0, 0),
            #[cfg(test)]
            uncropped: false,
            #[cfg(test)]
            redrawn: Arc::default(),
            #[cfg(test)]
            banded: Arc::default(),
            #[cfg(test)]
            bands: 0,
            #[cfg(test)]
            band_probe: None,
        })
    }

    /// The cache of a pipeline whose output frame is `frame` px: what its rasters bound filter
    /// regions by ([`max_filter`]), and the byte bound for: at least [`CACHE_ENTRIES`] full-frame
    /// rasters. Without it a layer is bounded by its own size.
    pub fn for_frame(self, frame: (u32, u32)) -> Self {
        let row = frame.0.next_multiple_of(self.align_px) as usize * 4;
        let full = (row * frame.1 as usize).next_multiple_of(PAGE_SIZE);
        lock(&self.inner).max_bytes = CACHE_BYTES.max(CACHE_ENTRIES * full);
        Self { frame, ..self }
    }

    /// Every layer of a frame is rasterized: from here on the cache keeps this frame's rasters, and
    /// those only earlier frames drew go past [`CACHE_ENTRIES`] entries. Frames end in their order,
    /// also when the next one's rasters are ready first.
    pub fn end_frame(&self) {
        let mut inner = lock(&self.inner);
        inner.ended += 1;
        inner.trim();
    }

    /// The Governor's Soft level: drops every raster no frame in flight draws, from any thread; a
    /// later frame rasterizes it again, to the same bytes.
    pub fn release(&self) {
        lock(&self.inner).entries.retain(|e| e.gpu_uses > 0);
    }

    /// A cache that never crops a raster, for tests.
    #[cfg(test)]
    pub(crate) fn without_crop(row_align: usize) -> Result<Self, PipelineError> {
        Ok(Self {
            uncropped: true,
            ..Self::new(row_align)?
        })
    }

    /// The part of the layer to rasterize ([`crop_rect`]).
    fn window(&self, bounds: &[Option<[f32; 4]>], w: u32, h: u32) -> Option<Window> {
        #[cfg(test)]
        if self.uncropped {
            return Some((0, 0, w, h));
        }
        crop_rect(bounds, w, h, self.align_px)
    }

    /// The raster of one `Svg` layer, pinned for one GPU use; a hit returns the cached raster.
    /// Errors: an unsupported element, `<foreignObject>`, an unresolved `<image href>`, a reference
    /// outside the document, a document that does not parse (code 1); a side above the texture
    /// limit or an image that does not encode (code 6).
    pub fn rasterize(
        &self,
        layer: &SvgLayer<'_>,
        fonts: &FontContext<'_>,
    ) -> Result<Rasterized, PipelineError> {
        let frame = lock(&self.inner).ended;
        self.rasterize_in(frame, layer, fonts)
    }

    /// [`Self::rasterize`] for the frame that ends after `frame` others ([`Self::end_frame`]), so
    /// also for one ahead of the frame that ends next. Two frames may be rasterized at once: the
    /// bytes do not depend on it, but a document both draw may then be drawn twice.
    pub fn rasterize_in(
        &self,
        frame: u64,
        layer: &SvgLayer<'_>,
        fonts: &FontContext<'_>,
    ) -> Result<Rasterized, PipelineError> {
        let (w, h) = (layer.width, layer.height);
        if w > MAX_SIDE || h > MAX_SIDE {
            return Err(PipelineError::Internal {
                ctx: layer.ctx,
                msg: format!(
                    "SVG layer at {}: {w}x{h} px above {MAX_SIDE} px",
                    layer.path
                ),
                backtrace: None,
            });
        }
        let key = key(layer.svg, w, h);
        if let Some(hit) = self.pin(key, frame) {
            return Ok(Rasterized {
                raster: Some(hit),
                issues: Vec::new(),
            });
        }
        let doc = prepared(layer, fonts.lib)?;
        let mut image_issues = Vec::new();
        let images = image_kinds(
            &self.png,
            &doc,
            layer.images,
            layer.path,
            fonts.lib,
            layer.ctx,
            &mut image_issues,
        )?;
        let tree = svg::parse(&doc, layer.path, (w, h), fonts.lib, &images, layer.ctx)?;
        let path_of = |id: &str, groups: &[&str]| doc.text_path(layer.path, id, groups);
        let mut issues = svg_issues(fonts.lib, &tree, &path_of);
        issues.extend(image_issues);
        if w == 0 || h == 0 || !tree.root().has_children() {
            return Ok(Rasterized {
                raster: None,
                issues,
            });
        }
        // The whole layer, also when only a part of it is drawn: what is refused does not depend on
        // where the drawing is.
        let open_bytes = layer_open_bytes(&tree, layer, self.frame)?;
        let parts = resvg::parts(&tree, resvg::tiny_skia::Transform::identity());
        let bounds: Vec<_> = parts.iter().map(resvg::Part::drawn_bounds).collect();
        let Some(window) = self.window(&bounds, w, h) else {
            return Ok(Rasterized {
                raster: None,
                issues,
            });
        };
        let (ox, oy, rw, rh) = window;
        // A document of one step has nothing to spare: it is not listed.
        let drawn = if redraw::steps(&parts) > 1 {
            Drawn::list(&parts, &bounds, window, &self.png)
        } else {
            Vec::new()
        };
        let layer_key = layer_key(layer.path, tree.size());
        // Only what changed since the layer's last raster is drawn.
        let base = (!drawn.is_empty())
            .then(|| self.last_raster(layer_key, (w, h), window))
            .flatten()
            .and_then(|last| {
                let changed = Changed::between(&last.parts, &drawn, window);
                let (left, all) = changed.skip(&parts, &drawn, &mut resvg::Skipped::new());
                #[cfg(test)]
                self.redrawn.lock().unwrap().push((left, all));
                (left < all).then_some((last, changed))
            });
        let padded_w = rw.next_multiple_of(self.align_px);
        let len = padded_w as usize * rh as usize * 4;
        // New pages come zeroed; a reused buffer is zeroed here.
        let mut data = match self.reusable_buffer() {
            Some(mut data) => {
                data.reset(len);
                data
            }
            None => PageBuffer::zeroed(len),
        };
        let all;
        let tiles = match &base {
            Some((_, changed)) => changed,
            None => {
                all = Changed::all(window);
                &all
            }
        };
        let drawing = Drawing {
            tree: &tree,
            parts: &parts,
            drawn: &drawn,
            tiles,
            max_filter: max_filter(w, h, self.frame),
            window,
            padded_w,
            open_bytes,
            #[cfg(test)]
            bands: self.bands,
            #[cfg(test)]
            band_probe: self.band_probe,
        };
        let _bands = drawing.draw(&mut data)?;
        #[cfg(test)]
        self.banded.lock().unwrap().push(_bands);
        svg::finish(&tree, window, padded_w, data.bytes_mut());
        // Outside the changed px the drawing is not whole: those come from the last raster.
        if let Some((last, changed)) = base {
            let stride = padded_w as usize * 4;
            changed.keep_rest(last.data.bytes(), data.bytes_mut(), stride);
        }
        // The whole document's steps, whichever of them were drawn this time: the px kept from the last
        // raster are painted too.
        let mut areas = Vec::new();
        if drawn.is_empty() {
            areas.extend(bounds.iter().map(|b| redraw::area(*b, window)));
        } else {
            Drawn::areas(&drawn, &mut areas);
        }
        let raster = Raster {
            width: rw,
            height: rh,
            padded_width: padded_w,
            origin: (ox, oy),
            layer_size: (w, h),
            data: Arc::new(data),
            painted: Painted::new(padded_w, rh, areas),
            layer: layer_key,
            parts: drawn,
        };
        Ok(Rasterized {
            raster: Some(self.insert(key, raster, frame)),
            issues,
        })
    }

    /// The last raster of a layer to start the next one of `window` from, if the cache still has it.
    /// It is only read, so a frame in flight may be drawing it.
    fn last_raster(&self, layer: u64, size: (u32, u32), window: Window) -> Option<Arc<Raster>> {
        let inner = lock(&self.inner);
        let fits = |r: &Raster| {
            r.layer == layer && r.layer_size == size && r.window() == window && !r.parts.is_empty()
        };
        let last = inner.entries.iter().filter(|e| fits(&e.raster));
        last.max_by_key(|e| e.last_use)
            .map(|e| Arc::clone(&e.raster))
    }

    /// A hit: one more GPU use of the entry.
    fn pin(&self, key: u64, frame: u64) -> Option<RasterRef> {
        let mut inner = lock(&self.inner);
        let now = inner.tick();
        let entry = inner.entries.iter_mut().find(|e| e.key == key)?;
        entry.gpu_uses += 1;
        entry.last_use = now;
        entry.last_frame = entry.last_frame.max(frame);
        Some(self.handle(key, Arc::clone(&entry.raster)))
    }

    /// The buffer of the least recently used entry without GPU uses, when the cache is full of
    /// such entries and the last frame did not draw it: that entry would go anyway once the new
    /// raster is in.
    fn reusable_buffer(&self) -> Option<PageBuffer> {
        let mut inner = lock(&self.inner);
        let i = inner.oldest()?;
        if inner.unused().count() < CACHE_ENTRIES || !inner.old(i) {
            return None;
        }
        let entry = inner.entries.swap_remove(i);
        // Unused means no `RasterRef` holds it, so the cache's `Arc` is the only one, unless another
        // layer's raster is being made from it ([`Self::last_raster`]); a GPU buffer whose release
        // has not run yet may still hold the pages. Both then keep them.
        Arc::try_unwrap(entry.raster)
            .ok()
            .and_then(|r| Arc::try_unwrap(r.data).ok())
    }

    fn insert(&self, key: u64, raster: Raster, frame: u64) -> RasterRef {
        let mut inner = lock(&self.inner);
        let now = inner.tick();
        // Another thread may have rasterized the same document meanwhile: keep the first.
        if let Some(entry) = inner.entries.iter_mut().find(|e| e.key == key) {
            entry.gpu_uses += 1;
            entry.last_use = now;
            entry.last_frame = entry.last_frame.max(frame);
            return self.handle(key, Arc::clone(&entry.raster));
        }
        let raster = Arc::new(raster);
        inner.entries.push(Entry {
            key,
            raster: Arc::clone(&raster),
            gpu_uses: 1,
            last_use: now,
            last_frame: frame,
        });
        self.handle(key, raster)
    }

    fn handle(&self, key: u64, raster: Arc<Raster>) -> RasterRef {
        RasterRef {
            cache: Arc::clone(&self.inner),
            key,
            raster: Some(raster),
        }
    }

    /// The bytes the cache holds besides the rasters of the frames in flight.
    pub fn kept_bytes(&self) -> usize {
        lock(&self.inner).unused_bytes()
    }

    /// The images with memoized PNG bytes, for tests.
    #[cfg(test)]
    pub(crate) fn png_entries(&self) -> usize {
        self.png.len()
    }

    /// (key, GPU uses) of every entry, for tests.
    #[cfg(test)]
    pub(crate) fn entries(&self) -> Vec<(u64, u32)> {
        let mut out: Vec<(u64, u32)> = lock(&self.inner)
            .entries
            .iter()
            .map(|e| (e.key, e.gpu_uses))
            .collect();
        out.sort_unstable();
        out
    }
}

/// One GPU use of a cached raster (`rasters: Vec<RasterRef>` of `CompositeFrame`). Dropping it ends
/// the use: the `compositor` thread drops it when it removes the `InFlightComposite`.
#[derive(Debug)]
pub struct RasterRef {
    cache: Arc<Mutex<Inner>>,
    key: u64,
    /// `Some` until `drop`, which lets go of it before the count goes down, so an entry at zero
    /// uses is held by the cache alone.
    raster: Option<Arc<Raster>>,
}

impl RasterRef {
    fn raster(&self) -> &Raster {
        self.raster.as_ref().expect("taken only in drop")
    }

    /// The cache key, `xxh3_64(svg_bytes, w, h)`.
    pub fn key(&self) -> u64 {
        self.key
    }

    /// The raster width in px (equal to `layer_width()` unless cropped to the painted bounds).
    pub fn width(&self) -> u32 {
        self.raster().width
    }

    pub fn height(&self) -> u32 {
        self.raster().height
    }

    /// The top-left pixel offset of this raster inside the layer (`(0, 0)` when uncropped).
    pub fn origin(&self) -> (u32, u32) {
        self.raster().origin
    }

    /// The full layer width in px before cropping.
    pub fn layer_width(&self) -> u32 {
        self.raster().layer_size.0
    }

    /// The full layer height in px before cropping.
    pub fn layer_height(&self) -> u32 {
        self.raster().layer_size.1
    }

    /// The row length in px: `align_up(width, align / 4)`.
    pub fn padded_width(&self) -> u32 {
        self.raster().padded_width
    }

    /// `height` rows of `4 · padded_width` bytes, premultiplied RGBA8, at the start of whole pages.
    pub fn pixels(&self) -> &[u8] {
        self.raster().data.bytes()
    }

    /// The `src_uv` of the layer's `CompositeLayer`: `[0, 0, w / padded_w, 1]`, so the zero columns
    /// are never sampled inside the layer.
    pub fn src_uv(&self) -> [f32; 4] {
        let r = self.raster();
        [0.0, 0.0, r.width as f32 / r.padded_width as f32, 1.0]
    }

    /// The raster as a compositor texture of `padded_width × height` px, on its pages: the
    /// compositor draws it without a copy.
    pub fn texture(&self) -> TexturePixels<'_> {
        let r = self.raster();
        TexturePixels {
            width: r.padded_width,
            height: r.height,
            rgba: r.data.bytes(),
            alpha: Alpha::Premultiplied,
            pages: Some(&r.data),
            image: None,
            painted: Some(&r.painted),
        }
    }
}

impl Drop for RasterRef {
    fn drop(&mut self) {
        drop(self.raster.take());
        let mut inner = lock(&self.cache);
        if let Some(entry) = inner.entries.iter_mut().find(|e| e.key == self.key) {
            entry.gpu_uses = entry.gpu_uses.saturating_sub(1);
        }
        inner.trim();
    }
}
