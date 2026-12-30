//! Session states, the sticky error and shutdown without `napi`. `oxtrope-node` wraps this in
//! `RenderSession`. A session is `NoGpu` (the dry run), `Still` (one frame at a time into the PNG
//! sink) or `Video` (overlapping frames into an MP4 or raw RGBA, under the render lock). ANGLE
//! starts at the first `gl()` or `begin_stage`; the GPU stages go through
//! `begin_stage`/`end_stage`/`destroy_stage`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

use oxtrope_assets::{Assets, AssetsConfig, ColorWarnings, Converted, ImagePixels, ImageTable};
pub use oxtrope_compositor::fonts::color::{Op as PictureOp, Paint as PicturePaint, Picture};
/// A `Text` font's variation axes, canonical.
pub use oxtrope_compositor::fonts::css::parse_variations;
/// The native text layout of styled runs (`measure_runs`, `font_metrics`, `text_line`).
pub use oxtrope_compositor::fonts::{
    CacheStats as TextCacheStats, CanvasText, Line as TextLine, Metrics as FontMetrics,
    Run as TextRun, TextPaths, TextState,
};
use oxtrope_compositor::fonts::{
    CanvasFont, FontFile, FontIssue, FontLibrary, FontRegistry, FontWarnings, ResolvedFiles,
    resolve_canvas,
};
use oxtrope_compositor::raster::{
    MAX_SVG_IMAGE_SIDE, SvgCheck, SvgLayer, image_hrefs, rasterize_svg_image, svg_image_size,
};
use oxtrope_compositor::video::ClipInfo;
use oxtrope_compositor::{MAX_GROUP_DEPTH, MAX_PANELS, MAX_SHOTS, MAX_TEXTURE_SIDE};
pub use oxtrope_core::AudioMux;
use oxtrope_core::temp::{TempFileGuard, io_error};
use oxtrope_core::{
    Blend, EncodeConfig, EncodePreset, EncodeStats, ErrorContext, GpuFrameHandle, GpuTimes,
    GradeParams, LayerClip, LayerPayload, MemorySnapshot, OwnedGroup, OwnedLayer, PanelTransform,
    PipelineConfig, PipelineError, PixelData, SessionMode, SinkMode, SpriteLayer, StageBeginConfig,
    StickyError, StoreEvent, SvgDocument, SvgImage, VideoCodec, VideoFit, VideoLayer,
};
use oxtrope_encode::OutputPattern;

use crate::dump::DUMP_LAYERS;
use crate::gl::{GlContext, GlOptions, StageSetup};
use crate::io::IoPool;
use crate::lock::{self, RenderLock};
use crate::macos::capture::MetalCapture;
use crate::pipeline::{FrameJob, Pipeline, PipelineSpec, Tools};
use crate::platform::{self, MemoryProbe, Platform};
use crate::profile::{EngineTimes, FrameTiming, ProfileSpec};
use crate::record::{RECORD, RecordSpec};
use crate::signals::{self, SignalRegistration};

/// `Created → Configured → Finishing → Done | Failed`; `NoGpu`: `Created → Finishing → Done`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Created,
    Configured,
    Finishing,
    Done,
    Failed,
}

/// Why a call is refused: the sticky error first, then the state (`OX_USAGE`).
#[derive(Debug)]
pub enum Refusal<'a> {
    Sticky(&'a PipelineError),
    Usage(PipelineError),
}

/// `VideoConfig`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VideoSpec {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub total_frames: u32,
}

/// `OutputConfig` of the outputs this engine builds: PNG, an MP4 and raw RGBA on `stdout`
/// (`--raw-rgba`).
#[derive(Debug, Clone, PartialEq)]
pub struct OutputSpec {
    /// A file path or a `{frame}` pattern; an MP4 file for `Mp4`; unused for `RawPipe`.
    pub path: PathBuf,
    pub transparent: bool,
    /// `--scale`: the output is `round(W·scale) × round(H·scale)`.
    pub scale: f64,
    pub format: OutputFormat,
}

/// What a session writes: PNG in `Still`, an MP4 or raw RGBA in `Video`.
#[derive(Debug, Clone, PartialEq)]
pub enum OutputFormat {
    Png,
    Mp4(Mp4Spec),
    /// `--raw-rgba`: straight RGBA8 to `stdout`.
    RawPipe,
}

/// The codec of `--codec`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mp4Codec {
    H264,
    Hevc,
    X264,
}

/// The encoder flags of an MP4, as given; the session checks their combination
/// ([`Mp4Spec::video_codec`]).
#[derive(Debug, Clone, PartialEq)]
pub struct Mp4Spec {
    pub codec: Mp4Codec,
    /// `--quality`: VideoToolbox only.
    pub quality: Option<f32>,
    /// `--crf`: x264 only.
    pub crf: Option<u32>,
    /// `--pixel-format=yuv420p10le`: HEVC only.
    pub bit10: bool,
    pub preset: EncodePreset,
    /// The sound tracks: each `--audio`, or the declared tracks of `audio(props)`.
    pub audio: Option<AudioMux>,
}

impl Mp4Spec {
    /// `--codec=h264` with `--quality` (else the profile's) and `--encode-preset`.
    pub fn h264(quality: Option<f32>, preset: EncodePreset) -> Self {
        Self {
            codec: Mp4Codec::H264,
            quality,
            crf: None,
            bit10: false,
            preset,
            audio: None,
        }
    }

    /// The sink's codec, or `OX_USAGE` (no mapping between `--quality` and `--crf`, a flag with
    /// the wrong codec is code 2; `--quality` in `0..=1`, `--crf` in x264's 8-bit range `0..=51`;
    /// 10-bit is HEVC only: `Main10` on `x420`).
    pub fn video_codec(&self) -> Result<VideoCodec, PipelineError> {
        if let Some(q) = self.quality
            && !(0.0..=1.0).contains(&q)
        {
            return Err(usage(format!(
                "--quality={q}: VideoToolbox Quality is in 0..=1"
            )));
        }
        if self.bit10 && self.codec != Mp4Codec::Hevc {
            return Err(usage(
                "--pixel-format=yuv420p10le: 10-bit is HEVC only (--codec=hevc)",
            ));
        }
        match self.codec {
            Mp4Codec::H264 | Mp4Codec::Hevc if self.crf.is_some() => Err(usage(
                "--crf is x264 only (--codec=x264); VideoToolbox takes --quality",
            )),
            Mp4Codec::X264 if self.quality.is_some() => {
                Err(usage("--quality is VideoToolbox only; x264 takes --crf"))
            }
            Mp4Codec::H264 => Ok(match self.quality {
                Some(quality) => VideoCodec::H264 { quality },
                None => VideoCodec::h264(self.preset),
            }),
            Mp4Codec::Hevc => Ok(
                match (self.quality, VideoCodec::hevc(self.preset, self.bit10)) {
                    (Some(quality), _) => VideoCodec::Hevc {
                        quality,
                        bit10: self.bit10,
                    },
                    (None, profile) => profile,
                },
            ),
            Mp4Codec::X264 => {
                let crf = match self.crf {
                    Some(c) if c > 51 => {
                        return Err(usage(format!(
                            "--crf={c}: x264's CRF is in 0..=51 for 8-bit"
                        )));
                    }
                    c => c.map(|c| c as u8),
                };
                Ok(VideoCodec::x264(self.preset, crf))
            }
        }
    }
}

/// The largest output side: the largest 2D texture of the compositor's Metal GPU family (Apple
/// GPUs: 16384 px).
const MAX_OUTPUT_SIDE: f64 = 16384.0;

/// The output size of a `width × height` composition at `scale`: `round(W·scale) ×
/// round(H·scale)`; a scale that is not a finite number > 0, or a side under 1 px or past
/// [`MAX_OUTPUT_SIDE`], is `OX_USAGE`.
pub fn output_size(width: u32, height: u32, scale: f64) -> Result<(u32, u32), PipelineError> {
    if !(scale.is_finite() && scale > 0.0) {
        return Err(usage(format!(
            "--scale={scale}: expected a finite number > 0"
        )));
    }
    let (w, h) = (
        (f64::from(width) * scale).round(),
        (f64::from(height) * scale).round(),
    );
    if w < 1.0 || h < 1.0 || w > MAX_OUTPUT_SIDE || h > MAX_OUTPUT_SIDE {
        return Err(usage(format!(
            "--scale={scale}: the output {width}x{height} · {scale} = {w}x{h} px; each side must be ≥ 1 px \
             and at most {MAX_OUTPUT_SIDE} px"
        )));
    }
    Ok((w as u32, h as u32))
}

/// The source of a `Sprite` (`SpriteRef.src`/`mask`): a `staticFile` address or a canvas handle
/// from `upload_canvas_rgba`.
#[derive(Debug, Clone, PartialEq)]
pub enum SourceRef {
    Asset(String),
    Canvas(u32),
}

/// What a `FrameLayer` draws, as `submit_packet` receives it, before its sources resolve.
#[derive(Debug, Clone, PartialEq)]
pub enum LayerInput {
    Solid {
        rgba: [f64; 4],
    },
    /// `size`: the raster's `[w, h]` in px; `None` = `dst_rect`'s.
    Svg {
        bytes: Vec<u8>,
        size: Option<[f64; 2]>,
    },
    Sprite {
        src: SourceRef,
        mask: Option<SourceRef>,
        uv: [f64; 4],
        transform: [f64; 6],
        tint: [f64; 4],
        nearest: bool,
        repeat: bool,
    },
    /// The `Video` primitive (`VideoRef`): `asset_path` the `staticFile` path (no `asset://`),
    /// `source_frame` in composition frames, `size` its box `[w, h]` in layer px.
    Video {
        asset_path: String,
        instance_id: u32,
        source_frame: f64,
        fit: VideoFit,
        size: [f64; 2],
    },
    /// `Stage3D`: `stage` = the `StageFrameRef` `{stage_id, seq}` of this frame's `end_stage`;
    /// `None` only in the `NoGpu` dry run.
    Stage3d {
        stage: Option<(u32, u64)>,
    },
    /// The backdrop of a group with `backdropBlur`: the first layer of its group, over the group's
    /// box.
    Backdrop,
}

/// One `FrameLayer` with its vectors checked for length by the binding.
#[derive(Debug, Clone, PartialEq)]
pub struct PacketLayer {
    /// The panel.
    pub shot_idx: u8,
    pub group: u32,
    /// `[x, y, w, h]` in output px.
    pub dst_rect: [f64; 4],
    pub opacity: f64,
    /// How the layer blends into its group or panel.
    pub blend: Blend,
    /// The normalized position in `dst_rect` → the normalized position in the layer's box.
    pub box_transform: [f64; 6],
    /// Its projective row (the last 3 of 9 numbers); `[0, 0, 1]` = an affine box.
    pub box_w: [f64; 3],
    /// The clip stack, outermost first; empty = no clip.
    pub clip: Vec<LayerClip>,
    /// The element path: errors and font warnings of the layer name it.
    pub path: String,
    pub input: LayerInput,
}

/// A GPU session after `configure`.
struct Configured {
    video: VideoSpec,
    output: PathBuf,
    /// The output has no `{frame}`: one frame only.
    single: bool,
    frames: u32,
    pipeline: Pipeline,
    config: PipelineConfig,
    /// When the last `submit_packet` (or `configure`) returned: the start of the next frame's
    /// `js_ms`.
    last_return: Instant,
}

pub struct Session {
    mode: SessionMode,
    state: State,
    sticky: Arc<StickyError>,
    platform: Platform,
    /// `AssetResolver` and the stores, created with the session.
    assets: Assets,
    /// The `io` pool; closed by `finish()` and `abort()`.
    io: Option<IoPool>,
    /// The image table: only the JS/GL thread touches it; the `Mutex` makes it `Send`.
    images: Arc<Mutex<ImageTable>>,
    /// The SVG `<image href>` `data:` URLs of the last packet, by href: a payload drawn on
    /// consecutive frames is decoded once; each packet keeps only its own.
    data_images: HashMap<String, SvgImage>,
    /// Whether a file is an SVG image: its bytes, else `None`; read once per path (an asset does
    /// not change during a render).
    svg_files: HashMap<PathBuf, Option<Arc<[u8]>>>,
    /// The SVG image files resolved with their own `<image>` sources, by path: each file is
    /// resolved once (a DAG of files in linear time). Released with `svg_files` by the Governor
    /// (`release_svg_images` at a shot end, `release_shot_images` at the Soft level).
    svg_docs: HashMap<PathBuf, Arc<SvgDocument>>,
    /// The SVG images the last packet drew as `Sprite` sources and masks, by file and raster plan:
    /// a plan drawn on consecutive frames is rasterized once; each packet keeps only its own.
    svg_rasters: HashMap<RasterKey, Arc<ImagePixels>>,
    /// The output size in px (`configure`): the viewport an SVG `Sprite` raster is cut to.
    frame_px: Option<(f64, f64)>,
    /// Canvas handles (`upload_canvas_rgba`): straight RGBA8.
    canvases: HashMap<u32, Arc<ImagePixels>>,
    /// The clips `Video` layers named, by resolved path: checked once, their display size kept for
    /// `fit`. The decoders are the compositor thread's.
    clips: HashMap<PathBuf, ClipInfo>,
    /// The image table entries the last `submit_packet` drew (`Sprite` sources, `<image href>`
    /// files): kept by the Soft-level release (`release_shot_images`).
    packet_images: HashSet<u32>,
    signals: Option<SignalRegistration>,
    /// The fonts: `register_font` before the first frame, one database built at first use.
    fonts: FontRegistry,
    /// The warning record of the session's one composition (one per composition and issue, shared by
    /// canvas, SVG and `Text`): `resolve_font` and the rasterizer (`raster::FontContext`) record
    /// through it.
    font_warnings: Arc<FontWarnings>,
    /// The ICC warning record: one line per file whose colour description is not sRGB, at the first
    /// converting 2D consumer (`Sprite`, SVG `<image>`, canvas `drawImage`).
    color_warnings: ColorWarnings,
    /// `SessionConfig.composition`: the composition the warning lines name; `-` without one.
    composition: String,
    configured: Option<Configured>,
    /// Packets the `NoGpu` dry run accepted; after the first, `register_font` is refused as after
    /// `configure`.
    dry_frames: u32,
    /// The dry run's `Svg` checks (pre-pass and `usvg` parse; documents checked once).
    dry_svg: SvgCheck,
    /// Set while a `FinishJob` runs: `abort()` waits for it (shutdown after an error).
    finishing: Option<Arc<FinishSignal>>,
    /// The WebGL2 context, made at the first `gl()` (lazy). `!Send`: the session lives on the JS/GL
    /// thread.
    gl: Option<GlContext>,
    /// `--dump-layers=<dir>` (`DebugConfig.dump_layers_dir`): given to the pipeline.
    dump_layers: Option<PathBuf>,
    /// `--profile=<out.jsonl>` (`DebugConfig.profile_path`).
    profile: Option<PathBuf>,
    /// `--trace=<out.json>` (`DebugConfig.trace_path`).
    trace: Option<PathBuf>,
    /// `--record=<dir>` (`DebugConfig.record_dir`).
    record: Option<PathBuf>,
    /// `OXTROPE_METAL_CAPTURE=<frame>`, read at `configure`.
    capture: Option<MetalCapture>,
    /// The stage watchdog's GPU times for `--profile` and `--trace` (`gpu_ms`).
    gpu_times: Option<GpuTimes>,
    /// The store access since the last packet (`store` of the profile line).
    store_event: StoreEvent,
    /// The last V8 heap the Governor passed to `memory_snapshot`, MB (`v8_heap_mb`).
    v8_heap_mb: f64,
    /// The engine timers since the last packet, kept while `--profile` is on.
    engine_times: Option<EngineTimes>,
    /// `renderSlots` (`SessionConfig.render_slots`).
    render_slots: u32,
    /// Where the render lock lives; `None` = `~/Library/Caches/oxtrope`.
    lock_dir: Option<PathBuf>,
    /// The render lock of a `Video` session, from `configure` to the end.
    render_lock: Option<RenderLock>,
    /// The sound tracks given as bytes (`blob:`/`data:`), staged as temporary files for the mix;
    /// removed at the session's end on every path (`end_finish`, `abort`, `Drop`).
    sound_files: Vec<TempFileGuard>,
}

/// An address for a message: at most 80 characters, then `…` (as `@oxtrope/2d` `addressLabel`).
/// What [`Session::sprite_source`] reads and fills besides the session: the previous packet's
/// `data:` sources and rasters, and the font issues of the rasters it draws.
struct SpriteSources<'a> {
    previous_data: &'a mut HashMap<String, SvgImage>,
    previous_rasters: &'a mut HashMap<RasterKey, Arc<ImagePixels>>,
    issues: &'a mut Vec<(oxtrope_compositor::fonts::FontIssue, String)>,
}

/// How deep SVG images may nest inside SVG images: deeper is code 1.
const MAX_SVG_DEPTH: usize = 16;

/// The code 1 of an SVG image nested past [`MAX_SVG_DEPTH`].
fn too_deep(label: &str, ctx: ErrorContext, at: &str) -> PipelineError {
    PipelineError::Scene {
        ctx,
        msg: format!(
            "SVG image {label} is nested more than {MAX_SVG_DEPTH} SVG images deep, at {at}"
        ),
    }
}

/// `doc` drawn inside `above` SVG images stays within [`MAX_SVG_DEPTH`].
fn within_svg_depth(
    doc: &SvgDocument,
    above: usize,
    ctx: ErrorContext,
    at: &str,
) -> Result<(), PipelineError> {
    if above + doc.nesting > MAX_SVG_DEPTH {
        return Err(too_deep(&doc.label, ctx, at));
    }
    Ok(())
}

/// A `Sprite` raster of an SVG image: the file, the raster size and the source region it covers.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RasterKey {
    path: PathBuf,
    size: (u32, u32),
    region: [u64; 4],
}

/// How a `Sprite` layer samples a source: `to_cut` (homogeneous rows, projective under a
/// perspective box) from output px to the normalized position in the cutout `uv`; the panel's
/// `scale` (device px per output px); the layer's `dst_rect` `bounds` and the output px it can
/// show, `[x0, y0, x1, y1]` (`None`: not known, the whole cutout is drawn).
#[derive(Debug, Clone, Copy)]
struct SpriteView {
    to_cut: [[f64; 3]; 3],
    uv: [f64; 4],
    repeat: bool,
    scale: f64,
    bounds: [f64; 4],
    visible: Option<[f64; 4]>,
}

/// What [`raster_plan`] decides: the raster size, the normalized source region `[s0, t0, s1, t1]`
/// it covers and the `uv` of the cutout in it.
#[derive(Debug, Clone, Copy, PartialEq)]
struct RasterPlan {
    size: (u32, u32),
    region: [f64; 4],
    uv: [f64; 4],
}

/// The raster of an SVG `Sprite` source at device size: along each source axis as many px as the
/// device length of that axis (the norm of the matching column of the inverse of the device px →
/// source Jacobian, so skews and rotated non-uniform scales count; under a perspective box the
/// largest over the corners and centre of the visible part where it is in front), over the cutout
/// (the whole source for a `repeat` cutout reaching past it), cut to the part the visible output px
/// map to when the map is affine (with 2 px of margin, on whole raster px of the full cutout's
/// grid, so the cutout's edges stay on px edges); at most the texture limit per side (fewer px per
/// device px then).
fn raster_plan(view: &SpriteView) -> RasterPlan {
    let [u0, v0, u1, v1] = view.uv;
    let (du, dv) = (u1 - u0, v1 - v0);
    let m = view.to_cut;
    let affine = m[2] == [0.0, 0.0, 1.0];
    let dot = |r: [f64; 3], p: [f64; 2]| r[0] * p[0] + r[1] * p[1] + r[2];
    // Device px per normalized source unit along `axis` at output px `p` (the column of the
    // inverse Jacobian), `None` behind the eye or where the map is singular.
    let length_at = |p: [f64; 2], axis: usize| -> Option<f64> {
        let (x, y, w) = (dot(m[0], p), dot(m[1], p), dot(m[2], p));
        if w <= 1e-12 {
            return None;
        }
        let d = |r: [f64; 3], v: f64, k: usize| (r[k] * w - v * m[2][k]) / (w * w);
        // Normalized source per device px.
        let j = [
            d(m[0], x, 0) * du,
            d(m[0], x, 1) * du,
            d(m[1], y, 0) * dv,
            d(m[1], y, 1) * dv,
        ]
        .map(|v| v / view.scale);
        let det = j[0] * j[3] - j[1] * j[2];
        let col = if axis == 0 {
            [j[3], -j[2]]
        } else {
            [-j[1], j[0]]
        };
        Some(col[0].hypot(col[1]) / det.abs()).filter(|l| l.is_finite())
    };
    let [x0, y0, x1, y1] = view.visible.unwrap_or(view.bounds);
    let samples = if affine {
        vec![[x0, y0]]
    } else {
        let c = [(x0 + x1) / 2.0, (y0 + y1) / 2.0];
        vec![[x0, y0], [x1, y0], [x0, y1], [x1, y1], c]
    };
    let length = |axis: usize| {
        samples
            .iter()
            .filter_map(|&p| length_at(p, axis))
            .fold(None, |a: Option<f64>, l| Some(a.map_or(l, |a| a.max(l))))
            .unwrap_or(1.0)
    };
    let inside = |c0: f64, c1: f64| c0.min(c1) >= -1e-6 && c0.max(c1) <= 1.0 + 1e-6;
    let map = |p: [f64; 2]| {
        let n = [dot(m[0], p), dot(m[1], p)];
        [u0 + n[0] * du, v0 + n[1] * dv]
    };
    let corners = view
        .visible
        .filter(|_| !view.repeat && affine)
        .map(|[x0, y0, x1, y1]| [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(map));
    let max = f64::from(MAX_TEXTURE_SIDE);
    let mut size = [1u32; 2];
    let mut region = [0.0; 4];
    for axis in 0..2 {
        let (c0, c1) = (view.uv[axis], view.uv[axis + 2]);
        let (r0, r1) = if view.repeat && !inside(c0, c1) {
            (0.0, 1.0)
        } else {
            (c0.min(c1).max(0.0), c0.max(c1).min(1.0))
        };
        let span = (r1 - r0).max(f64::MIN_POSITIVE);
        let mut n = (length(axis) * span).round().clamp(1.0, 1e9);
        let (mut k0, mut k1) = (0.0, n);
        for _ in 0..2 {
            (k0, k1) = (0.0, n);
            if let Some(cs) = corners {
                let lo = cs.iter().map(|c| c[axis]).fold(f64::INFINITY, f64::min);
                let hi = cs.iter().map(|c| c[axis]).fold(f64::NEG_INFINITY, f64::max);
                k0 = (((lo - r0) / span * n).floor() - 2.0).clamp(0.0, n);
                k1 = (((hi - r0) / span * n).ceil() + 2.0).clamp(0.0, n);
                if k1 <= k0 {
                    k0 = k0.min(n - 1.0);
                    k1 = k0 + 1.0;
                }
            }
            if k1 - k0 <= max {
                break;
            }
            n = (n * max / (k1 - k0)).floor().max(1.0);
        }
        let k1 = k1.min(k0 + max);
        size[axis] = (k1 - k0) as u32;
        region[axis] = r0 + k0 / n * span;
        region[axis + 2] = r0 + k1 / n * span;
    }
    let to_region = |c: f64, axis: usize| (c - region[axis]) / (region[axis + 2] - region[axis]);
    RasterPlan {
        size: (size[0], size[1]),
        region,
        uv: [
            to_region(u0, 0),
            to_region(v0, 1),
            to_region(u1, 0),
            to_region(v1, 1),
        ],
    }
}

/// A CSS `matrix(a, b, c, d, e, f)` with its projective row `w` as homogeneous rows.
fn homography(m: &[f64; 6], w: [f64; 3]) -> [[f64; 3]; 3] {
    [[m[0], m[2], m[4]], [m[1], m[3], m[5]], w]
}

/// `a · b` of two 3 × 3 matrices (`b` first on a column vector).
fn mul3(a: &[[f64; 3]; 3], b: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    std::array::from_fn(|i| std::array::from_fn(|j| (0..3).map(|k| a[i][k] * b[k][j]).sum()))
}

fn short_address(href: &str) -> String {
    match href.char_indices().nth(80) {
        Some((at, _)) => format!("{}…", &href[..at]),
        None => href.to_owned(),
    }
}

fn usage(msg: impl Into<String>) -> PipelineError {
    PipelineError::usage(msg)
}

fn finite<const N: usize>(v: &[f64; N]) -> bool {
    v.iter().all(|x| x.is_finite())
}

/// The texture limit as a scene rule: an `Svg` raster or a `Sprite` source (`what`) with a side
/// above [`MAX_TEXTURE_SIDE`] is code 1 with the layer's path `at`.
fn within_texture_limit(
    what: &str,
    (w, h): (f64, f64),
    ctx: ErrorContext,
    at: &str,
) -> Result<(), PipelineError> {
    let max = f64::from(MAX_TEXTURE_SIDE);
    if w > max || h > max {
        return Err(PipelineError::Scene {
            ctx,
            msg: format!(
                "{what} is {w}x{h} px, a side above the texture limit of {MAX_TEXTURE_SIDE} px, at {at}"
            ),
        });
    }
    Ok(())
}

impl Session {
    /// `font_dirs`: the optional `fontDirs` of the config; `composition`: the one composition the
    /// session renders (`None` for `compositions`).
    pub fn create(
        mode: SessionMode,
        assets: &AssetsConfig,
        font_dirs: Vec<PathBuf>,
        composition: Option<String>,
    ) -> Result<Self, PipelineError> {
        let platform = platform::init(mode)?;
        let assets = Assets::open(assets)?;
        let io = IoPool::new()?;
        let sticky = Arc::new(StickyError::new());
        let signals = signals::register(&sticky)?;
        Ok(Self {
            mode,
            state: State::Created,
            sticky,
            platform,
            assets,
            io: Some(io),
            images: Arc::new(Mutex::new(ImageTable::default())),
            data_images: HashMap::new(),
            svg_files: HashMap::new(),
            svg_docs: HashMap::new(),
            svg_rasters: HashMap::new(),
            frame_px: None,
            canvases: HashMap::new(),
            clips: HashMap::new(),
            packet_images: HashSet::new(),
            signals: Some(signals),
            fonts: FontRegistry::new(font_dirs),
            font_warnings: Arc::default(),
            color_warnings: ColorWarnings::default(),
            composition: composition.unwrap_or_else(|| "-".to_owned()),
            configured: None,
            dry_frames: 0,
            dry_svg: SvgCheck::default(),
            finishing: None,
            gl: None,
            dump_layers: None,
            profile: None,
            trace: None,
            record: None,
            capture: None,
            gpu_times: None,
            store_event: StoreEvent::Skip,
            v8_heap_mb: 0.0,
            engine_times: None,
            render_slots: 1,
            lock_dir: None,
            render_lock: None,
            sound_files: Vec::new(),
        })
    }

    /// Removes the staged sound files, then their `.oxtrope-tmp/` if it is empty.
    fn drop_sound_files(&mut self) {
        for guard in self.sound_files.drain(..) {
            let dir = guard
                .tmp_path()
                .parent()
                .and_then(Path::parent)
                .map(Path::to_path_buf);
            drop(guard);
            if let Some(dir) = dir {
                oxtrope_core::temp::remove_dir_if_empty(&dir);
            }
        }
    }

    /// `stage_sound`: writes a sound track's bytes (a `blob:` or `data:` source) to a temporary file
    /// of `target` (`<dir>/.oxtrope-tmp/<stem>.<pid>.<n>.tmp.<ext>`, its lock held) and returns its
    /// path for `AudioMux`. The file lives until the session ends, so after the mux; then it is
    /// removed, also after a failure. The caller checks the state.
    pub fn stage_sound(&mut self, target: &Path, bytes: &[u8]) -> Result<PathBuf, PipelineError> {
        use std::io::Write;
        if let Some(dir) = target.parent()
            && !dir.as_os_str().is_empty()
        {
            std::fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
        }
        let guard = TempFileGuard::new(target)?;
        let path = guard.tmp_path().to_path_buf();
        let mut file = guard.create()?;
        file.write_all(bytes)
            .and_then(|()| file.sync_all())
            .map_err(|e| io_error(&path, e))?;
        self.sound_files.push(guard);
        Ok(path)
    }

    /// `--profile=<out.jsonl>`: a GPU session writes one line per frame there. Before `configure`.
    pub fn set_profile(&mut self, path: Option<PathBuf>) {
        self.engine_times = path.is_some().then(EngineTimes::default);
        self.profile = path;
        self.measure_gpu();
    }

    /// `--trace=<out.json>`: a GPU session writes the measurements of `--profile` as a Chrome Trace
    /// timeline there. Before `configure`.
    pub fn set_trace(&mut self, path: Option<PathBuf>) {
        self.trace = path;
        self.measure_gpu();
    }

    /// The stage watchdog records GPU times while `--profile` or `--trace` is on.
    fn measure_gpu(&mut self) {
        let on = self.profile.is_some() || self.trace.is_some();
        if on != self.gpu_times.is_some() {
            self.gpu_times = on.then(GpuTimes::default);
        }
    }

    /// `--record=<dir>`: each frame of a GPU session is recorded into `<dir>` for `oxtrope replay`.
    /// Before `configure`.
    pub fn set_record(&mut self, dir: Option<PathBuf>) {
        self.record = dir;
    }

    /// `renderSlots` and, for tests, the directory of the render lock (`None`: the default). Before
    /// `configure`.
    pub fn set_render_lock(&mut self, slots: u32, dir: Option<PathBuf>) {
        self.render_slots = slots;
        self.lock_dir = dir;
    }

    /// A `store_get`/`store_put` of the current frame (`store` of the profile line).
    pub fn note_store(&mut self, event: StoreEvent) {
        self.store_event = event;
    }

    /// The engine timers of the current frame, `None` without `--profile`: the binding adds each
    /// crossing here, the JS layer its own timers (`EngineTimes::note_js`).
    pub fn engine_times(&mut self) -> Option<&mut EngineTimes> {
        self.engine_times.as_mut()
    }

    /// Whether the engine timers are on (`--profile`).
    pub fn engine_timing(&self) -> bool {
        self.engine_times.is_some()
    }

    /// The V8 heap the Governor passed to `memory_snapshot` (`v8_heap_mb`), bytes.
    pub fn note_v8_heap(&mut self, bytes: f64) {
        if bytes.is_finite() && bytes >= 0.0 {
            self.v8_heap_mb = bytes / (1024.0 * 1024.0);
        }
    }

    /// `--dump-layers=<dir>`: each frame of a GPU session writes its layers, stages and packet into
    /// `<dir>/<frame>/`. Before `configure`; a `NoGpu` session draws nothing to dump.
    pub fn set_dump_layers(&mut self, dir: Option<PathBuf>) {
        self.dump_layers = dir;
    }

    /// Refuses (code 2) what `--dump-layers` and `--record` would refuse at one of `frames`, before
    /// any work: a frame folder that is not theirs, or one folder for both. Changes nothing.
    pub fn check_frame_dirs(&self, frames: &[u32]) -> Result<(), PipelineError> {
        if let (Some(dump), Some(record)) = (&self.dump_layers, &self.record)
            && dump == record
        {
            return Err(usage(format!(
                "--dump-layers and --record need a folder each, both have {}: each writes \
                 a folder per frame with files of the same names",
                dump.display()
            )));
        }
        for (tool, dir) in [(&DUMP_LAYERS, &self.dump_layers), (&RECORD, &self.record)] {
            if let Some(dir) = dir {
                for &frame in frames {
                    tool.check(dir, frame)?;
                }
            }
        }
        Ok(())
    }

    pub fn mode(&self) -> SessionMode {
        self.mode
    }

    pub fn state(&self) -> State {
        self.state
    }

    pub fn sticky(&self) -> &Arc<StickyError> {
        &self.sticky
    }

    /// Checks the sticky error, then whether `call` is allowed in the current state.
    pub fn enter(&self, allowed: &[State], call: &str) -> Result<(), Refusal<'_>> {
        if let Some(error) = self.sticky.get() {
            return Err(Refusal::Sticky(error));
        }
        if allowed.contains(&self.state) {
            Ok(())
        } else {
            Err(Refusal::Usage(PipelineError::usage(format!(
                "{call} is not allowed in state {:?} of a {:?} session",
                self.state, self.mode
            ))))
        }
    }

    /// The resolver and the stores; the caller has checked the state with `enter`.
    pub fn assets(&self) -> &Assets {
        &self.assets
    }

    /// The `io` pool; the caller has checked the state with `enter` (it is open until `finish`).
    pub fn io(&self) -> Result<IoPool, PipelineError> {
        self.io
            .clone()
            .ok_or_else(|| PipelineError::usage("the io pool is closed"))
    }

    /// The image table.
    pub fn images(&self) -> &Arc<Mutex<ImageTable>> {
        &self.images
    }

    /// `read_image_bytes`: a copy of an image's RGBA8 pixels for canvas `drawImage` (and `pixelsOf`
    /// through it), a converting 2D consumer: the pixels converted to sRGB; an image whose
    /// description is not converted is reported here, once per file (by path; by image id for bytes),
    /// at `call_site`, the first scene call site outside the runtime. The caller has checked the
    /// state with `enter`.
    pub fn read_image_bytes(&mut self, id: u32, call_site: &str) -> Result<Vec<u8>, PipelineError> {
        let io = self.io()?;
        let (pixels, _) = self
            .images
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .srgb(id, io.pool())?;
        self.report_image_color(id, call_site);
        Ok(pixels.to_bytes())
    }

    /// The ICC warning for image `id` at a converting consumer (`drawImage`, and `texImage2D` with
    /// `UNPACK_COLORSPACE_CONVERSION_WEBGL = BROWSER_DEFAULT_WEBGL`): once per file (by path; by
    /// image id for bytes) when its description is not equivalent to sRGB and is not converted
    /// (the reason from the table, after its conversion was tried).
    pub fn report_image_color(&mut self, id: u32, call_site: &str) {
        let table = self.images.lock().unwrap_or_else(|e| e.into_inner());
        if let (Some((path, color)), Some(why)) = (table.source(id), table.unconverted(id)) {
            let file = match path {
                Some(p) => p.display().to_string(),
                None => format!("#{id} (decoded from bytes)"),
            };
            self.color_warnings
                .report(&file, color, why, &self.composition, call_site);
        }
    }

    /// The pixels of image `id` for a `texImage2D` upload (decoded again from its file when
    /// released): converted to sRGB when `convert` (`UNPACK_COLORSPACE_CONVERSION_WEBGL =
    /// BROWSER_DEFAULT_WEBGL`), else its own (`NONE`: no conversion, so data maps keep their
    /// values); and whether the upload needs the ICC warning (`convert` and not converted).
    pub fn image_for_upload(
        &mut self,
        id: u32,
        convert: bool,
    ) -> Result<(Arc<ImagePixels>, bool), PipelineError> {
        let io = self.io()?;
        let mut table = self.images.lock().unwrap_or_else(|e| e.into_inner());
        let (pixels, warn) = if convert {
            let (pixels, why) = table.srgb(id, io.pool())?;
            (pixels, why.is_some())
        } else {
            (table.pixels(id)?, false)
        };
        // On the GPU from here on: its CPU copy goes at the Governor's Soft level.
        table.consume(id);
        Ok((pixels, warn))
    }

    /// The Governor's image release at the Soft level (`release_shot_images`): the SVG caches
    /// ([`Self::release_svg_images`]), and every file entry uploaded by `texImage2D` or drawn by a
    /// packet drops its pixels, except those the last packet drew; a later use decodes it again
    /// from its file. Entries from bytes, and entries loaded but not yet used, stay. The rasters of
    /// `Svg` layers no frame in flight draws go too, and the textures of images and canvases the
    /// compositor keeps. Idempotent, any state, never fails. Returns how many image entries
    /// released.
    pub fn release_shot_images(&mut self) -> usize {
        self.release_svg_images();
        if let Some(c) = &self.configured {
            c.pipeline.release_rasters();
            c.pipeline.images().release();
        }
        self.images
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .release_consumed(&self.packet_images)
    }

    /// The Governor's SVG release at a shot end (`release_svg_images`): the SVG image files,
    /// documents and `Sprite` rasters kept since, read and rasterized again at their next use, to
    /// the same bytes; the image table's pixels stay. Idempotent, any state, never fails. Returns
    /// how many documents and rasters released.
    pub fn release_svg_images(&mut self) -> usize {
        let released = self.svg_docs.len() + self.svg_rasters.len();
        self.svg_files.clear();
        self.svg_docs.clear();
        self.svg_rasters.clear();
        released
    }

    /// The ICC warning lines written so far, in no particular order.
    pub fn color_warnings(&self) -> Vec<String> {
        self.color_warnings.lines()
    }

    /// `register_font`: `weight` is the `registerFont` descriptor. Fonts register before the first
    /// frame: after `configure` (`Still`) or after the first frame of the `NoGpu` dry run (which
    /// stays in `Created`) it is `OX_USAGE` with the same message. The caller has checked the
    /// sticky error and the state with `enter`.
    pub fn register_font(
        &mut self,
        family: &str,
        path: &Path,
        weight: &str,
    ) -> Result<(), PipelineError> {
        if self.state != State::Created || self.dry_frames > 0 {
            return Err(usage(format!(
                "register_font({family:?}) after configure or the first frame: fonts register before frame 0"
            )));
        }
        self.fonts.register(family, path, weight)
    }

    /// The session's font database and resolution (built at the first use).
    pub fn fonts(&mut self) -> Arc<FontLibrary> {
        self.fonts.library()
    }

    /// The session's font warnings, for the rasterizer's `FontContext`.
    pub fn font_warnings(&self) -> &FontWarnings {
        &self.font_warnings
    }

    /// The composition the warning lines name.
    pub fn composition(&self) -> &str {
        &self.composition
    }

    /// `resolve_font`: `css_font` for `text` through the session's library, its issues recorded at
    /// `call_site` in the composition's record; the lines of those reported for the first time are
    /// written here (one formatter, the one log writer). Returns the resolution and those issues;
    /// `None` if `css_font` is not a CSS `font` value.
    pub fn resolve_font(
        &mut self,
        css_font: &str,
        text: &str,
        call_site: &str,
    ) -> Option<(CanvasFont, Vec<FontIssue>)> {
        let font = resolve_canvas(&self.fonts.library(), css_font, text)?;
        let new = font
            .issues
            .iter()
            .filter(|issue| {
                self.font_warnings
                    .report(&self.composition, issue, call_site)
            })
            .cloned()
            .collect();
        Some((font, new))
    }

    /// `measure_text`: the advance width through the rasterizer's text layout, letter spacing as
    /// drawn.
    pub fn measure_text(&mut self, text: &str, css_font: &str, letter_spacing: f64) -> f64 {
        self.fonts.measure_spaced(text, css_font, letter_spacing)
    }

    /// `measure_text` in a font with variation axes of its own (a `Text` font), canonical
    /// (`css::parse_variations`).
    pub fn measure_text_with(
        &mut self,
        text: &str,
        css_font: &str,
        letter_spacing: f64,
        variations: &[([u8; 4], f32)],
    ) -> f64 {
        self.fonts
            .measure_with(text, css_font, letter_spacing, variations)
    }

    /// `font_metrics` of a font with variation axes of its own.
    pub fn font_metrics_with(
        &mut self,
        css_font: &str,
        variations: &[([u8; 4], f32)],
    ) -> FontMetrics {
        self.fonts.font_metrics_with(css_font, variations)
    }

    /// `text_paths`: the outline paths of the `<text>` elements of an SVG document, span by span,
    /// through the text cache; a colour glyph is a usage error (code 2), a document that does not
    /// parse a scene error.
    pub fn text_paths(&mut self, svg: &str) -> Result<std::sync::Arc<TextPaths>, PipelineError> {
        self.fonts.text_paths(svg)
    }

    /// `measure_runs`: the advance width of one line of styled runs through the rasterizer's text
    /// layout, each run's letter spacing as drawn.
    pub fn measure_runs(&mut self, runs: &[TextRun<'_>]) -> f64 {
        self.fonts.measure_runs(runs)
    }

    /// `font_metrics`: a font's ascent and descent as the rasterizer resolves baselines.
    pub fn font_metrics(&mut self, css_font: &str) -> FontMetrics {
        self.fonts.font_metrics(css_font)
    }

    /// `text_line`: one line of styled runs laid out as drawn, its clusters and glyphs (the glyph
    /// and cluster query).
    pub fn text_line(&mut self, runs: &[TextRun<'_>]) -> std::sync::Arc<TextLine> {
        self.fonts.text_line(runs)
    }

    /// `canvas_text`: `text` in `css_font` with the canvas text state laid out by the rasterizer's
    /// text layout, as a run of glyph ids, positions, faces and outline ids with its `TextMetrics`
    /// and the outlines new in the outline table's generation, through the text cache.
    pub fn canvas_text(&mut self, text: &str, css_font: &str, state: &TextState) -> CanvasText {
        self.fonts.canvas_text(text, css_font, state)
    }

    /// `canvas_picture`: the picture of the colour glyph with outline id `id` in `generation`,
    /// built at its first draw; `None` for an id that is not a colour glyph of the current
    /// generation.
    pub fn canvas_picture(&mut self, generation: u64, id: u32) -> Option<Picture> {
        self.fonts.canvas_picture(generation, id)
    }

    /// The Governor's Soft level for text (`release_text_cache`): empties the text layout, outline and
    /// metrics cache and starts a new outline generation; returns the bytes they held. Idempotent, any
    /// state.
    pub fn release_text_cache(&mut self) -> usize {
        self.fonts.release_text_cache()
    }

    /// What the text cache holds and how it was used.
    pub fn text_cache_stats(&self) -> TextCacheStats {
        self.fonts.text_cache_stats()
    }

    pub fn memory_snapshot(&self) -> Result<MemorySnapshot, PipelineError> {
        self.platform.memory.snapshot()
    }

    /// `configure`: the output and the pipeline threads. Only a GPU session in `Created`; the caller
    /// has checked the state with `enter`. `Still` writes PNG, `Video` an MP4 (any other pair is
    /// `OX_USAGE`); a `Video` session takes the render lock first, waiting for a free slot. A bad
    /// size or output path is `OX_USAGE` and leaves the session in `Created`; a thread that cannot
    /// set up fails it.
    pub fn configure(
        &mut self,
        video: VideoSpec,
        out: OutputSpec,
    ) -> Result<(u32, u32), PipelineError> {
        let Some(device) = self.platform.gpu.clone() else {
            return Err(usage(format!("configure in a {:?} session", self.mode)));
        };
        if video.width == 0 || video.height == 0 || video.fps == 0 || video.total_frames == 0 {
            return Err(usage(format!(
                "video {}x{} at {} fps, {} frames: every value must be > 0 (a render needs a \
                 frame range of at least one frame)",
                video.width, video.height, video.fps, video.total_frames
            )));
        }
        let (width, height) = output_size(video.width, video.height, out.scale)?;
        self.frame_px = Some((f64::from(width), f64::from(height)));
        let (mode, config, single) = match (self.mode, out.format) {
            (SessionMode::Still, OutputFormat::Png) => (
                SinkMode::Image {
                    transparent: out.transparent,
                },
                PipelineConfig::STILL,
                OutputPattern::parse(&out.path)?.is_single(),
            ),
            (SessionMode::Video, OutputFormat::Mp4(mp4)) => {
                if out.transparent {
                    return Err(usage(
                        "--transparent: an MP4 has no alpha channel; --raw-rgba carries \
                         straight alpha",
                    ));
                }
                let is_mp4 = out
                    .path
                    .extension()
                    .is_some_and(|e| e.eq_ignore_ascii_case("mp4"));
                if !is_mp4 {
                    return Err(usage(format!(
                        "output {}: a Video render writes an .mp4 file",
                        out.path.display()
                    )));
                }
                let codec = mp4.video_codec()?;
                let config = match mp4.preset {
                    EncodePreset::Final => PipelineConfig::VIDEO,
                    EncodePreset::Draft => PipelineConfig::DRAFT,
                };
                // An MP4 takes every frame of the render (`single` is the PNG rule).
                (
                    SinkMode::Video {
                        codec,
                        preset: mp4.preset,
                        audio: mp4.audio.clone(),
                    },
                    config,
                    false,
                )
            }
            // Every frame of the render, straight RGBA8 on `stdout`.
            (SessionMode::Video, OutputFormat::RawPipe) => (
                SinkMode::RawPipe {
                    transparent: out.transparent,
                },
                PipelineConfig::RAW_PIPE,
                false,
            ),
            (mode, format) => {
                return Err(usage(format!(
                    "a {mode:?} session does not write {format:?}: Still writes PNG, Video an MP4 \
                     or raw RGBA"
                )));
            }
        };
        let encode = EncodeConfig {
            output_path: out.path.clone(),
            width,
            height,
            fps: video.fps,
            mode,
        };
        // The output size decided above must be one the sink mode can write.
        encode.mode.check_output_size(width, height)?;
        // One video render with a GPU per slot; the wait ends with a signal.
        if self.mode == SessionMode::Video && self.render_lock.is_none() {
            let dir = match &self.lock_dir {
                Some(d) => d.clone(),
                None => lock::default_dir()?,
            };
            self.render_lock = Some(lock::acquire(&dir, self.render_slots, &self.sticky)?);
        }
        let profile = self.profile.clone().map(|path| ProfileSpec {
            path,
            memory: self.platform.memory.clone(),
        });
        let record = self.record.clone().map(|dir| {
            let (font_dirs, fonts) = self.fonts.setup();
            RecordSpec {
                dir,
                font_dirs,
                fonts,
                // The alpha of the frame's PNG: an MP4 has none.
                transparent: match encode.mode {
                    SinkMode::Image { transparent } | SinkMode::RawPipe { transparent } => {
                        transparent
                    }
                    SinkMode::Video { .. } => false,
                },
            }
        });
        // `OXTROPE_METAL_CAPTURE`: the trace document goes beside the output file, or into the
        // working directory for `--raw-rgba` (no file).
        let capture_dir = match (&encode.mode, out.path.parent()) {
            (SinkMode::RawPipe { .. }, _) | (_, None) => PathBuf::from("."),
            (_, Some(dir)) if dir.as_os_str().is_empty() => PathBuf::from("."),
            (_, Some(dir)) => dir.to_path_buf(),
        };
        self.capture = MetalCapture::from_env(&device, &capture_dir)?;
        let spec = PipelineSpec {
            device,
            config,
            encode,
            fonts: self.fonts.library(),
            warnings: Arc::clone(&self.font_warnings),
            composition: self.composition.clone(),
            tools: Tools {
                dump_layers: self.dump_layers.clone(),
                profile,
                trace: self.trace.clone(),
                gpu_times: self.gpu_times.clone().unwrap_or_default(),
                record,
                capture: self.capture.clone(),
            },
        };
        let pipeline = Pipeline::start(spec, &self.sticky).inspect_err(|_| {
            self.state = State::Failed;
        })?;
        self.configured = Some(Configured {
            video,
            output: out.path,
            single,
            frames: 0,
            pipeline,
            config,
            last_return: Instant::now(),
        });
        self.state = State::Configured;
        Ok((width, height))
    }

    /// `upload_canvas_rgba`: a canvas as a `Sprite` source, straight RGBA8 rows. `NoGpu` (the dry
    /// run): the handle and size with an empty `rgba`, no pixels stored; an empty `rgba` elsewhere
    /// is `OX_USAGE`. The caller has checked the state with `enter`.
    pub fn upload_canvas(
        &mut self,
        handle: u32,
        width: u32,
        height: u32,
        rgba: Vec<u8>,
    ) -> Result<(), PipelineError> {
        if self.mode == SessionMode::NoGpu {
            if width == 0 || height == 0 || !rgba.is_empty() {
                return Err(usage(format!(
                    "upload_canvas_rgba({handle}): {width}x{height} with {} bytes; a NoGpu session takes a size \
                     and an empty rgba",
                    rgba.len()
                )));
            }
            // The size only: the dry run draws nothing, so the pixels stay empty.
            self.canvases.insert(
                handle,
                Arc::new(ImagePixels {
                    width,
                    height,
                    data: PixelData::Rgba8(Vec::new()),
                }),
            );
            return Ok(());
        }
        if self.platform.gpu.is_none() {
            return Err(usage(format!(
                "upload_canvas_rgba in a {:?} session",
                self.mode
            )));
        }
        let len = u64::from(width) * u64::from(height) * 4;
        if width == 0 || height == 0 || rgba.len() as u64 != len {
            return Err(usage(format!(
                "upload_canvas_rgba({handle}): {width}x{height} with {} bytes",
                rgba.len()
            )));
        }
        self.canvases.insert(
            handle,
            Arc::new(ImagePixels {
                width,
                height,
                data: PixelData::Rgba8(rgba),
            }),
        );
        Ok(())
    }

    /// `release_canvas` (from the `FinalizationRegistry`): idempotent, any state.
    pub fn release_canvas(&mut self, handle: u32) {
        self.canvases.remove(&handle);
    }

    /// The pixels of a `Sprite` source or an `<image href>`: a missing file is a scene error with
    /// its full path, an unknown canvas handle too; a HEIC or AVIF file is a usage error (code 2);
    /// all name the layer's element path `at`.
    fn source(
        &mut self,
        src: &SourceRef,
        ctx: ErrorContext,
        at: &str,
    ) -> Result<Arc<ImagePixels>, PipelineError> {
        let scene = |msg: String| PipelineError::Scene {
            ctx,
            msg: format!("{msg}, at {at}"),
        };
        match src {
            SourceRef::Canvas(id) => self.canvases.get(id).cloned().ok_or_else(|| {
                scene(format!(
                    "canvas handle {id} was not uploaded or was released"
                ))
            }),
            SourceRef::Asset(address) => {
                let rel = address.strip_prefix("asset://").ok_or_else(|| {
                    scene(format!(
                        "image {address:?} is not a staticFile address (asset://…)"
                    ))
                })?;
                let path = self.assets.resolver().resolve(rel)?;
                let io = self.io()?;
                // Through the image table's path index: one entry per file, shared with
                // `decode_images`, its pixels decoded again after `release_image`.
                let mut table = self.images.lock().unwrap_or_else(|e| e.into_inner());
                // A missing file or a directory is `Scene`, any other read error `Io`.
                let (id, _) = match table.file(&path) {
                    Ok(found) => found,
                    Err(PipelineError::Scene { msg, .. }) => return Err(scene(msg)),
                    // HEIC and AVIF files: code 2.
                    Err(PipelineError::Usage { msg }) => {
                        return Err(PipelineError::usage(format!("{msg}, at {at}")));
                    }
                    Err(e) => return Err(e),
                };
                // Drawn by this packet: kept by a Soft release after it, released by a later one.
                table.consume(id);
                self.packet_images.insert(id);
                // A converting 2D consumer: its pixels in sRGB; one not converted is reported at
                // the first layer that draws it (once per file).
                let (pixels, why) = table.srgb(id, io.pool())?;
                if let (Some(why), Some((_, color))) = (why, table.source(id)) {
                    self.color_warnings.report(
                        &path.display().to_string(),
                        color,
                        &why,
                        &self.composition,
                        at,
                    );
                }
                Ok(pixels)
            }
        }
    }

    /// The pixels of an SVG `<image href>` `data:` URL: the body from the Fetch data: URL processor
    /// (`oxtrope_assets::data_url`) decoded by signature, the MIME type ignored. A URL the
    /// processor rejects or a payload the decoder does not take is a scene error, a HEIC or AVIF
    /// payload a usage error; all name the URL (shortened) and the layer's element path `at`.
    /// `None` when `href` is not a `data:` URL. Reused from the previous packet's `data_images`.
    fn data_image(
        &mut self,
        href: &str,
        previous: &mut HashMap<String, SvgImage>,
        ctx: ErrorContext,
        at: &str,
        chain: &mut Vec<String>,
    ) -> Option<Result<SvgImage, PipelineError>> {
        if let Some(known) = previous.remove(href) {
            return Some(Ok(known));
        }
        let body = oxtrope_assets::data_url(href)?;
        let label = format!("{:?}", short_address(href));
        let scene = |msg: String| PipelineError::Scene {
            ctx,
            msg: format!("{msg}, at {at}"),
        };
        let body = match body {
            Ok(b) => b,
            Err(e) => {
                return Some(Err(scene(format!(
                    "image {label}: {} (Fetch data: URL processor)",
                    e.reason()
                ))));
            }
        };
        if oxtrope_assets::svg_signature(&body) {
            // An SVG image: drawn as its document.
            let doc = self.svg_document(
                href.to_owned(),
                label,
                body.into(),
                previous,
                ctx,
                at,
                chain,
            );
            return Some(doc.map(SvgImage::Document));
        }
        let decoded = match oxtrope_assets::decode(&body, &label) {
            Ok(d) => d,
            Err(PipelineError::Scene { msg, .. }) => return Some(Err(scene(msg))),
            Err(PipelineError::Usage { msg }) => {
                return Some(Err(PipelineError::usage(format!("{msg}, at {at}"))));
            }
            Err(e) => return Some(Err(e)),
        };
        // A converting 2D consumer: its pixels in sRGB, or reported once by the href.
        let pixels = match self.io() {
            Ok(io) => oxtrope_assets::to_srgb_on(&decoded.pixels, &decoded.color, io.pool()),
            Err(e) => return Some(Err(e)),
        };
        let pixels = match pixels {
            Converted::Same => decoded.pixels,
            Converted::Pixels(p) => p,
            Converted::NotConverted(why) => {
                self.color_warnings.report_as(
                    href,
                    &label,
                    &decoded.color,
                    &why,
                    &self.composition,
                    at,
                );
                decoded.pixels
            }
        };
        Some(Ok(SvgImage::Pixels(Arc::new(pixels))))
    }

    /// The `<image href>` sources of an `Svg` layer document or an SVG image: an `asset://`
    /// file and a `data:` URL, each a raster or an SVG image; other forms stay unresolved, for
    /// the rasterizer to refuse with the element path. `chain`: the SVG images being resolved,
    /// outermost first (a cycle is code 1).
    fn image_sources(
        &mut self,
        svg: &[u8],
        previous: &mut HashMap<String, SvgImage>,
        ctx: ErrorContext,
        at: &str,
        chain: &mut Vec<String>,
    ) -> Result<HashMap<String, SvgImage>, PipelineError> {
        let mut images = HashMap::new();
        for href in image_hrefs(svg) {
            if href.starts_with("asset://") {
                let path = self.asset_path(&href, ctx, at)?;
                let source = match self.svg_file_document(&path, previous, ctx, at, chain)? {
                    Some(doc) => SvgImage::Document(doc),
                    None => {
                        SvgImage::Pixels(self.source(&SourceRef::Asset(href.clone()), ctx, at)?)
                    }
                };
                images.insert(href, source);
            } else if let Some(known) = self.data_images.get(&href) {
                images.insert(href, known.clone());
            } else if let Some(source) = self.data_image(&href, previous, ctx, at, chain) {
                let source = source?;
                self.data_images.insert(href.clone(), source.clone());
                images.insert(href, source);
            }
        }
        // A document resolved earlier (the caches) nests as deep as it did then.
        for source in images.values() {
            if let SvgImage::Document(d) = source {
                within_svg_depth(d, chain.len(), ctx, at)?;
            }
        }
        Ok(images)
    }

    /// The SVG image at `path` with its sources, from the session's cache or resolved once
    /// ([`Self::svg_document`]); `None` when the file is not an SVG image. The file is known by its
    /// resolved path, one for every address of it, as its cycle key and its name in messages.
    fn svg_file_document(
        &mut self,
        path: &Path,
        previous: &mut HashMap<String, SvgImage>,
        ctx: ErrorContext,
        at: &str,
        chain: &mut Vec<String>,
    ) -> Result<Option<Arc<SvgDocument>>, PipelineError> {
        if let Some(doc) = self.svg_docs.get(path) {
            return Ok(Some(Arc::clone(doc)));
        }
        let Some(bytes) = self.svg_file(path) else {
            return Ok(None);
        };
        let label = path.display().to_string();
        let doc = self.svg_document(label.clone(), label, bytes, previous, ctx, at, chain)?;
        self.svg_docs.insert(path.to_path_buf(), Arc::clone(&doc));
        Ok(Some(doc))
    }

    /// An SVG image with its own `<image>` sources resolved ([`Self::image_sources`]). `key`: the
    /// file path or the `data:` URL; an image that draws itself through its `<image>` sources is
    /// code 1 naming the cycle and the layer's element path `at`.
    #[allow(clippy::too_many_arguments)]
    fn svg_document(
        &mut self,
        key: String,
        label: String,
        bytes: Arc<[u8]>,
        previous: &mut HashMap<String, SvgImage>,
        ctx: ErrorContext,
        at: &str,
        chain: &mut Vec<String>,
    ) -> Result<Arc<SvgDocument>, PipelineError> {
        if let Some(first) = chain.iter().position(|k| *k == key) {
            let cycle: Vec<String> = chain[first..]
                .iter()
                .chain([&key])
                .map(|k| {
                    if k.starts_with("data:") {
                        format!("{:?}", short_address(k))
                    } else {
                        k.clone()
                    }
                })
                .collect();
            return Err(PipelineError::Scene {
                ctx,
                msg: format!(
                    "SVG image {label} draws itself through its <image> sources: {}, at {at}",
                    cycle.join(" → ")
                ),
            });
        }
        if chain.len() >= MAX_SVG_DEPTH {
            return Err(too_deep(&label, ctx, at));
        }
        chain.push(key);
        let images = self.image_sources(&bytes, previous, ctx, at, chain);
        chain.pop();
        Ok(Arc::new(SvgDocument::new(bytes, images?, label)))
    }

    /// The file of an `asset://` address: any other address, an invalid path, a missing file are
    /// scene errors naming the layer's element path `at`.
    fn asset_path(
        &self,
        address: &str,
        ctx: ErrorContext,
        at: &str,
    ) -> Result<PathBuf, PipelineError> {
        let rel = address
            .strip_prefix("asset://")
            .ok_or_else(|| PipelineError::Scene {
                ctx,
                msg: format!("image {address:?} is not a staticFile address (asset://…), at {at}"),
            })?;
        self.assets.resolver().resolve(rel)
    }

    /// The bytes of the file at `path` when it is an SVG image (its first 64 KiB), else `None` (a
    /// raster, or a file that does not read: the image table reports it). Read once per path.
    fn svg_file(&mut self, path: &Path) -> Option<Arc<[u8]>> {
        if let Some(known) = self.svg_files.get(path) {
            return known.clone();
        }
        let found = (|| {
            use std::io::Read;
            let mut head = Vec::new();
            std::fs::File::open(path)
                .ok()?
                .take(64 * 1024)
                .read_to_end(&mut head)
                .ok()?;
            if !oxtrope_assets::svg_signature(&head) {
                return None;
            }
            std::fs::read(path).ok().map(Arc::from)
        })();
        self.svg_files.insert(path.to_path_buf(), found.clone());
        found
    }

    /// A `Sprite` source or mask and the `uv` to draw it with: an SVG image file rasterized at device
    /// size over the part of it the layer can show ([`raster_plan`]), its `uv` mapped into that
    /// raster; any other source through [`Self::source`] with `view.uv`. A raster is reused from the
    /// previous packet for the same plan.
    fn sprite_source(
        &mut self,
        src: &SourceRef,
        view: &SpriteView,
        ctx: ErrorContext,
        at: &str,
        sources: &mut SpriteSources<'_>,
    ) -> Result<(Arc<ImagePixels>, [f64; 4]), PipelineError> {
        let SourceRef::Asset(address) = src else {
            return Ok((self.source(src, ctx, at)?, view.uv));
        };
        let Ok(path) = self.asset_path(address, ctx, at) else {
            return Ok((self.source(src, ctx, at)?, view.uv));
        };
        if self.svg_file(&path).is_none() {
            return Ok((self.source(src, ctx, at)?, view.uv));
        }
        let plan = raster_plan(view);
        let key = RasterKey {
            path: path.clone(),
            size: plan.size,
            region: plan.region.map(f64::to_bits),
        };
        if let Some(known) = self.svg_rasters.get(&key) {
            return Ok((Arc::clone(known), plan.uv));
        }
        if let Some(known) = sources.previous_rasters.remove(&key) {
            self.svg_rasters.insert(key, Arc::clone(&known));
            return Ok((known, plan.uv));
        }
        let doc = self
            .svg_file_document(&path, sources.previous_data, ctx, at, &mut Vec::new())?
            .expect("an SVG image file");
        within_svg_depth(&doc, 0, ctx, at)?;
        let lib = self.fonts.library();
        let frame = self.frame_px.map_or((0, 0), |(w, h)| (w as u32, h as u32));
        let (pixels, issues) =
            rasterize_svg_image(&doc, plan.size, plan.region, frame, at, &lib, ctx)?;
        sources.issues.extend(issues);
        let pixels = Arc::new(pixels);
        self.svg_rasters.insert(key, Arc::clone(&pixels));
        Ok((pixels, plan.uv))
    }

    /// An SVG image loaded by an image loader (`ImageLoader`, `TextureLoader`, the `BareImage` canvas
    /// `drawImage` draws): its document resolved here, on the JS thread (its nested sources, the
    /// session's fonts), and handed to the decode task, which rasterizes it on the io pool once, at its
    /// intrinsic size rounded to whole px, as an sRGB entry of the image table without a file (it
    /// cannot be decoded again, so the Governor leaves it and the `BareImage`'s finalizer removes it).
    /// `None` when the source is not an SVG image (the decoder takes it). Its errors are the packet's,
    /// at the source's name, passed through the task in order; past the texture limit per side it is
    /// code 1. Its font warnings are written once each.
    pub fn load_svg_image(
        &mut self,
        source: &crate::io::DecodeSource,
    ) -> Option<crate::io::DecodeSource> {
        use crate::io::{DecodeSource, SvgRaster};
        let ctx = ErrorContext::default();
        let (doc, at) = match source {
            DecodeSource::Path(path) => {
                self.svg_file(path)?;
                let at = path.display().to_string();
                let doc =
                    self.svg_file_document(path, &mut HashMap::new(), ctx, &at, &mut Vec::new());
                (doc.map(|d| d.expect("an SVG image file")), at)
            }
            DecodeSource::Bytes(bytes) => {
                if !oxtrope_assets::svg_signature(bytes) {
                    return None;
                }
                let at = "image bytes".to_owned();
                let doc = self.svg_document(
                    at.clone(),
                    at.clone(),
                    Arc::from(bytes.as_slice()),
                    &mut HashMap::new(),
                    ctx,
                    &at,
                    &mut Vec::new(),
                );
                (doc, at)
            }
            _ => return None,
        };
        let job = doc.and_then(|doc| {
            within_svg_depth(&doc, 0, ctx, &at)?;
            let scene = |msg: String| PipelineError::Scene { ctx, msg };
            let (w, h) = svg_image_size(&doc.bytes)
                .map_err(|why| scene(format!("SVG image at {at}: {why}")))?;
            let side = |v: f64| v.round().max(1.0);
            let (w, h) = (side(w), side(h));
            let max = f64::from(MAX_SVG_IMAGE_SIDE);
            if w > max || h > max {
                return Err(scene(format!(
                    "SVG image at {at} is {w}x{h} px: an image loader rasterizes it at its own size, at most {MAX_SVG_IMAGE_SIDE} px per side; draw it as a Sprite src, which rasterizes it at device size"
                )));
            }
            Ok(SvgRaster {
                doc,
                size: (w as u32, h as u32),
                at,
                fonts: self.fonts.library(),
                warnings: Arc::clone(&self.font_warnings),
                composition: self.composition.clone(),
            })
        });
        Some(match job {
            Ok(job) => DecodeSource::Svg(Box::new(job)),
            Err(e) => DecodeSource::Failed(Box::new(e)),
        })
    }

    /// The intrinsic size of the file at `rel` when it is an SVG image, for a `Sprite`'s cutout and
    /// `fit` in JS (`imageSize`); `None` for any other file, one that does not read and an SVG image
    /// without a size (the packet then refuses it with the element path).
    pub fn svg_image_size(&mut self, rel: &str) -> Option<(f64, f64)> {
        let path = self.assets.resolver().resolve(rel).ok()?;
        svg_image_size(&self.svg_file(&path)?).ok()
    }

    /// The display size of the clip at `path`, checked at its first `Video` layer (`AVAsset` loads
    /// its track; a missing file is `Scene`, a file refused code 2). The `NoGpu` dry run checks the
    /// same way.
    fn clip(
        &mut self,
        path: &Path,
        ctx: ErrorContext,
        at: &str,
    ) -> Result<ClipInfo, PipelineError> {
        if let Some(&info) = self.clips.get(path) {
            return Ok(info);
        }
        let info = oxtrope_compositor::probe_clip(path).map_err(|e| match e {
            PipelineError::Scene { msg, .. } => PipelineError::Scene {
                ctx,
                msg: format!("{msg}, at {at}"),
            },
            PipelineError::Usage { msg } => PipelineError::usage(format!("{msg}, at {at}")),
            e => e,
        })?;
        self.clips.insert(path.to_path_buf(), info);
        Ok(info)
    }

    /// `submit_packet`: checks the packet, resolves its sources and hands the frame to the pipeline;
    /// `Still` waits until its PNG is written. Groups nested deeper than 15 are a scene error (code
    /// 1); a `Video` clip is checked at its first layer; malformed input is `OX_USAGE`. `NoGpu` is
    /// the dry run: the same checks, image files decoded at their real sizes and the rasterizer's
    /// SVG checks ([`SvgCheck`], with its font warnings), a `Stage3d` layer accepted without a stage
    /// frame, then the packet is dropped (no compositor, raster or encode). The caller has checked
    /// the state (`Configured`; `NoGpu`: `Created`) with `enter`.
    pub fn submit_packet(
        &mut self,
        frame_idx: u32,
        shots: Vec<PanelTransform>,
        groups: Vec<OwnedGroup>,
        layers: Vec<PacketLayer>,
    ) -> Result<(), PipelineError> {
        // `--gl-trace`: the frame's lines reach the file once per frame.
        if let Some(gl) = self.webgl() {
            gl.flush_trace();
        }
        let mut used = Vec::new();
        self.packet_images.clear();
        let submitted = self.submit_layers(frame_idx, shots, groups, layers, &mut used);
        if submitted.is_err() {
            // The registry holds this frame's stage frames only; a refused packet sends none of
            // them to the compositor.
            self.take_stage_frames(&[]);
        }
        submitted
    }

    /// The stage frames of `used` (stage ids in packet order) for the `FrameJob`; this frame's
    /// others released.
    fn take_stage_frames(&mut self, used: &[u32]) -> Vec<GpuFrameHandle> {
        match self.gl.as_mut() {
            Some(gl) => gl.parts().1.take_frames(used),
            None => Vec::new(),
        }
    }

    fn submit_layers(
        &mut self,
        frame_idx: u32,
        shots: Vec<PanelTransform>,
        groups: Vec<OwnedGroup>,
        layers: Vec<PacketLayer>,
        used: &mut Vec<u32>,
    ) -> Result<(), PipelineError> {
        let dry = self.mode == SessionMode::NoGpu;
        if !dry {
            let Some(cfg) = self.configured.as_ref() else {
                return Err(usage("submit_packet before configure"));
            };
            if frame_idx >= cfg.video.total_frames {
                return Err(usage(format!(
                    "submit_packet: frame {frame_idx} is not a frame of 0..{}",
                    cfg.video.total_frames - 1
                )));
            }
            if cfg.single && cfg.frames > 0 {
                return Err(usage(format!(
                    "output path {} has no {{frame}}: one frame only; use {{frame}} for several",
                    cfg.output.display()
                )));
            }
        }
        let frame_ctx = |layer: Option<u32>| ErrorContext {
            frame: Some(frame_idx),
            stage_id: None,
            layer,
        };
        // The panels, at most `MAX_SHOTS` `<Shot>`s among them, a panel outside a `<Shot>` with the
        // identity transform.
        let isolated = shots.iter().filter(|s| s.isolated).count();
        if shots.is_empty() || shots.len() > MAX_PANELS || isolated > MAX_SHOTS {
            return Err(usage(format!(
                "submit_packet: {} panels, {isolated} of them shots; 1 to {MAX_PANELS} panels, at most {MAX_SHOTS} shots",
                shots.len()
            )));
        }
        for (i, s) in shots.iter().enumerate() {
            let identity = s.x == 0.0 && s.y == 0.0 && s.scale == 1.0 && s.opacity == 1.0;
            let ok = [s.x, s.y, s.scale, s.opacity].iter().all(|v| v.is_finite())
                && (0.0..=1.0).contains(&s.opacity)
                && (s.isolated || (identity && s.blend == Blend::Normal));
            if !ok {
                return Err(usage(format!(
                    "submit_packet: panel {i} {s:?}: a finite transform, opacity in [0, 1]; a panel outside a <Shot> (isolated false) has the identity transform and blend normal"
                )));
            }
        }
        let mut depths: Vec<usize> = Vec::with_capacity(groups.len());
        for (i, owned) in groups.iter().enumerate() {
            let g = &owned.group;
            let parent = g.parent as usize;
            if parent > i || !(0.0..=1.0).contains(&g.opacity) {
                return Err(usage(format!(
                    "submit_packet: group {} {g:?}: a parent comes before its child, opacity in [0, 1]",
                    i + 1
                )));
            }
            let depth = if parent == 0 {
                1
            } else {
                depths[parent - 1] + 1
            };
            if depth > MAX_GROUP_DEPTH {
                return Err(PipelineError::Scene {
                    ctx: frame_ctx(None),
                    msg: format!(
                        "isolated-opacity groups nest {depth} deep; at most {MAX_GROUP_DEPTH}"
                    ),
                });
            }
            depths.push(depth);
        }
        let mut owned = Vec::with_capacity(layers.len());
        let mut dry_issues = Vec::new();
        // The documents of a packet refused earlier are checked again (`SvgCheck::commit`).
        self.dry_svg.discard();
        let mut previous_data = std::mem::take(&mut self.data_images);
        let mut previous_rasters = std::mem::take(&mut self.svg_rasters);
        let mut image_issues = Vec::new();
        for (i, l) in layers.into_iter().enumerate() {
            let ctx = frame_ctx(Some(i as u32));
            let bad = |what: String| usage(format!("submit_packet: layer {i}: {what}"));
            if usize::from(l.shot_idx) >= shots.len() {
                return Err(bad(format!("panel {} of {}", l.shot_idx, shots.len())));
            }
            if l.group as usize > groups.len() {
                return Err(bad(format!("group {} of {}", l.group, groups.len())));
            }
            let [_, _, w, h] = l.dst_rect;
            if !finite(&l.dst_rect) || w <= 0.0 || h <= 0.0 {
                return Err(bad(format!("dst_rect {:?}", l.dst_rect)));
            }
            if !(0.0..=1.0).contains(&l.opacity) {
                return Err(bad(format!("opacity {}", l.opacity)));
            }
            if !(finite(&l.box_transform) && finite(&l.box_w)) {
                return Err(bad(format!(
                    "box_transform {:?} {:?}",
                    l.box_transform, l.box_w
                )));
            }
            for c in &l.clip {
                let ok = finite(&c.transform)
                    && finite(&c.w)
                    && finite(&c.size)
                    && c.radius.is_finite()
                    && c.size.iter().chain([&c.radius]).all(|&v| v >= 0.0);
                if !ok {
                    return Err(bad(format!("clip {c:?}")));
                }
            }
            let payload = match l.input {
                LayerInput::Solid { rgba } => {
                    let [r, g, b, a] = rgba;
                    let ok = finite(&rgba)
                        && (0.0..=1.0).contains(&a)
                        && [r, g, b].iter().all(|c| (0.0..=a).contains(c));
                    if !ok {
                        return Err(bad(format!("rgba {rgba:?} is not a premultiplied color")));
                    }
                    LayerPayload::Solid { rgba }
                }
                LayerInput::Svg {
                    bytes,
                    size: raster,
                } => {
                    // The raster is the layer's `size`, else its size in px rounded (as the
                    // `raster` thread sizes it, `OwnedLayer::raster_size`).
                    let raster = match raster {
                        None => None,
                        Some([w, h])
                            if w.fract() == 0.0 && h.fract() == 0.0 && w >= 1.0 && h >= 1.0 =>
                        {
                            Some([w, h])
                        }
                        Some(size) => {
                            return Err(bad(format!("size {size:?}: whole px, at least 1")));
                        }
                    };
                    let size = raster
                        .map_or((l.dst_rect[2].round(), l.dst_rect[3].round()), |[w, h]| {
                            (w, h)
                        });
                    within_texture_limit("the Svg layer's raster", size, ctx, &l.path)?;
                    let raster = raster.map(|[w, h]| [w as u32, h as u32]);
                    let images = self.image_sources(
                        &bytes,
                        &mut previous_data,
                        ctx,
                        &l.path,
                        &mut Vec::new(),
                    )?;
                    if dry {
                        // The rasterizer's own pre-pass and `usvg` parse, as the `raster` thread
                        // runs them, without a raster.
                        let layer = SvgLayer {
                            svg: &bytes,
                            width: size.0 as u32,
                            height: size.1 as u32,
                            path: &l.path,
                            images: &images,
                            ctx,
                        };
                        let lib = self.fonts.library();
                        let frame = self.frame_px.map_or((0, 0), |(w, h)| (w as u32, h as u32));
                        dry_issues.extend(self.dry_svg.check(&layer, frame, &lib)?);
                    }
                    LayerPayload::Svg {
                        bytes,
                        images,
                        size: raster,
                    }
                }
                LayerInput::Sprite {
                    src,
                    mask,
                    uv,
                    transform,
                    tint,
                    nearest,
                    repeat,
                } => {
                    if !(finite(&uv) && finite(&transform) && finite(&tint)) {
                        return Err(bad("uv, transform or tint not finite".to_owned()));
                    }
                    // Normalized source (or mask) position per device px (an SVG image is rasterized
                    // at device size): device → output px (the panel's scale) → normalized `dst_rect`
                    // → the box (`box_transform`) → the cutout (`transform`) → the source (`uv`).
                    let shot = shots[usize::from(l.shot_idx)];
                    let [dx, dy, dw, dh] = l.dst_rect;
                    // Homogeneous 3 × 3 maps (rows): output px → normalized `dst_rect` → the box,
                    // whose `box_w` row may be projective.
                    let to_dst = [
                        [1.0 / dw, 0.0, -dx / dw],
                        [0.0, 1.0 / dh, -dy / dh],
                        [0.0, 0.0, 1.0],
                    ];
                    let to_box = mul3(&homography(&l.box_transform, l.box_w), &to_dst);
                    // The output px the layer can show: its `dst_rect` within the frame, when the
                    // panel shows the frame's px as they are.
                    let plain = shot.x == 0.0 && shot.y == 0.0 && shot.scale == 1.0;
                    let visible = self.frame_px.filter(|_| plain).map(|(fw, fh)| {
                        [
                            dx.max(0.0),
                            dy.max(0.0),
                            (dx + dw).min(fw),
                            (dy + dh).min(fh),
                        ]
                    });
                    let view = SpriteView {
                        to_cut: mul3(&homography(&transform, oxtrope_core::W_AFFINE), &to_box),
                        uv,
                        repeat,
                        scale: shot.scale,
                        bounds: [dx, dy, dx + dw, dy + dh],
                        visible,
                    };
                    let mask_view = SpriteView {
                        to_cut: to_box,
                        uv: [0.0, 0.0, 1.0, 1.0],
                        repeat: false,
                        scale: shot.scale,
                        bounds: [dx, dy, dx + dw, dy + dh],
                        visible: None,
                    };
                    let mut sources = SpriteSources {
                        previous_data: &mut previous_data,
                        previous_rasters: &mut previous_rasters,
                        issues: &mut image_issues,
                    };
                    let (src, uv) = self.sprite_source(&src, &view, ctx, &l.path, &mut sources)?;
                    let mask = mask
                        .map(|m| self.sprite_source(&m, &mask_view, ctx, &l.path, &mut sources))
                        .transpose()?
                        .map(|(pixels, _)| pixels);
                    for (what, p) in [
                        ("the Sprite source", Some(&src)),
                        ("the Sprite mask", mask.as_ref()),
                    ] {
                        if let Some(p) = p {
                            let size = (f64::from(p.width), f64::from(p.height));
                            within_texture_limit(what, size, ctx, &l.path)?;
                        }
                    }
                    LayerPayload::Sprite(SpriteLayer {
                        src,
                        mask,
                        uv,
                        transform,
                        tint,
                        nearest,
                        repeat,
                    })
                }
                LayerInput::Video {
                    asset_path,
                    instance_id,
                    source_frame,
                    fit,
                    size: box_size,
                } => {
                    if !(source_frame.is_finite() && source_frame >= 0.0) {
                        return Err(bad(format!(
                            "Video source_frame {source_frame} is not a finite frame ≥ 0, at {}",
                            l.path
                        )));
                    }
                    if !(finite(&box_size) && box_size.iter().all(|&v| v > 0.0)) {
                        return Err(bad(format!("Video box {box_size:?}, at {}", l.path)));
                    }
                    let path = self.assets.resolver().resolve(&asset_path)?;
                    let clip = self.clip(&path, ctx, &l.path)?;
                    LayerPayload::Video(VideoLayer {
                        path,
                        instance_id,
                        frame: source_frame,
                        fit,
                        size: (clip.width, clip.height),
                        turn: clip.turn,
                        box_size: (box_size[0], box_size[1]),
                    })
                }
                LayerInput::Backdrop => LayerPayload::Backdrop,
                // The dry run has no stage frames (no `begin_stage`/`end_stage` in `NoGpu`).
                LayerInput::Stage3d { .. } if dry => continue,
                LayerInput::Stage3d { stage } => {
                    let Some((stage_id, seq)) = stage else {
                        return Err(usage(format!(
                            "submit_packet: layer {i}: a Stage3d layer without its StageFrameRef \
                             from this frame's end_stage, at {}",
                            l.path
                        )));
                    };
                    match self.gl.as_mut() {
                        Some(gl) => gl.parts().1.check_ref(stage_id, seq)?,
                        None => {
                            return Err(usage(format!(
                                "submit_packet: layer {i}: StageFrameRef of stage {stage_id} \
                                 without a begin_stage/end_stage, at {}",
                                l.path
                            )));
                        }
                    }
                    let index = match used.iter().position(|&s| s == stage_id) {
                        Some(k) => k,
                        None => {
                            used.push(stage_id);
                            used.len() - 1
                        }
                    };
                    LayerPayload::Stage {
                        stage: index as u32,
                    }
                }
            };
            owned.push(OwnedLayer {
                path: l.path,
                shot_idx: l.shot_idx,
                group: l.group,
                dst_rect: l.dst_rect,
                opacity: l.opacity,
                blend: l.blend,
                box_transform: l.box_transform,
                box_w: l.box_w,
                clip: l.clip,
                payload,
            });
        }
        // The font issues of the SVG images drawn as `Sprite` sources, rasterized here.
        for (issue, path) in &image_issues {
            if let Some(line) = self.font_warnings.first(&self.composition, issue, path) {
                oxtrope_core::log::info(&line);
            }
        }
        check_group_effects(&groups, &owned)?;
        if dry {
            // Checked: the font warnings of its `Svg` layers in layer order, once the whole packet
            // passed (as `Still` records them after the frame's rasters), then the packet goes no
            // further.
            for (issue, path) in &dry_issues {
                if let Some(line) = self.font_warnings.first(&self.composition, issue, path) {
                    oxtrope_core::log::info(&line);
                }
            }
            self.dry_svg.commit();
            self.dry_frames += 1;
            return Ok(());
        }
        // `OXTROPE_METAL_CAPTURE`: a frame without stages starts its capture here.
        if let Some(capture) = &self.capture {
            capture.begin(frame_idx)?;
        }
        // `still` waits for each frame's write; a `Video` render overlaps the frames.
        let still = self.mode == SessionMode::Still;
        let stages = self.take_stage_frames(used);
        let store = std::mem::take(&mut self.store_event);
        let engine = self
            .engine_times
            .as_mut()
            .map(std::mem::take)
            .unwrap_or_default();
        let v8_heap_mb = self.v8_heap_mb;
        let profiling = self.profile.is_some() || self.trace.is_some();
        let cfg = self.configured.as_mut().expect("checked above");
        cfg.frames += 1;
        let timing = profiling.then(|| FrameTiming {
            js_ms: cfg.last_return.elapsed().as_secs_f64() * 1e3,
            engine,
            wait_ms: 0.0,
            store,
            v8_heap_mb,
            called: Some(Instant::now()),
        });
        let submitted = cfg.pipeline.submit_timed(
            FrameJob {
                frame_idx,
                shots,
                groups,
                layers: owned,
                stages,
            },
            still,
            timing,
        );
        cfg.last_return = Instant::now();
        submitted
    }

    /// The context and its stage backend, made at the first `gl()` or `begin_stage` on the
    /// session's device, with the pipeline's `SlotReleased` channel.
    fn context(&mut self, opts: &GlOptions) -> Result<&mut GlContext, PipelineError> {
        if self.gl.is_none() {
            let device = self
                .platform
                .gpu
                .as_ref()
                .ok_or_else(|| usage(format!("a GPU context in a {:?} session", self.mode)))?;
            let cfg = self
                .configured
                .as_ref()
                .ok_or_else(|| usage("a GPU context before configure"))?;
            let setup = StageSetup {
                config: cfg.config,
                video: (cfg.video.width, cfg.video.height),
                released: cfg.pipeline.released(),
                gpu_times: self.gpu_times.clone(),
            };
            self.gl = Some(GlContext::create(
                device,
                &self.sticky,
                opts,
                &platform::description(),
                setup,
            )?);
        }
        Ok(self.gl.as_mut().expect("made above"))
    }

    /// `begin_stage`: the stage's slot becomes the default framebuffer of the session's context (made
    /// here if `gl()` has not run). The caller has checked the state with `enter`.
    pub fn begin_stage(
        &mut self,
        opts: &GlOptions,
        cfg: &StageBeginConfig,
    ) -> Result<(), PipelineError> {
        // `OXTROPE_METAL_CAPTURE`: the frame's first GPU work.
        if let Some(capture) = &self.capture {
            capture.begin(cfg.frame_index)?;
        }
        let (gl, stages) = self.context(opts)?.parts();
        let begun = stages.begin_stage(gl, cfg);
        self.after_stage_call(begun)
    }

    /// `end_stage`: this frame's stage frame, `StageFrameRef` = `(stage_id, seq)`. A grade outside
    /// its ranges is `OX_SCENE`. The caller has checked the state with `enter`.
    pub fn end_stage(
        &mut self,
        stage_id: u32,
        grade: Option<&GradeParams>,
    ) -> Result<(u32, u64), PipelineError> {
        let Some(context) = self.gl.as_mut() else {
            return Err(usage(format!(
                "end_stage of stage {stage_id} without a begin_stage"
            )));
        };
        let (gl, stages) = context.parts();
        let ended = stages
            .end_stage(gl, stage_id, grade)
            .map(|h| (h.stage_id, h.seq));
        self.after_stage_call(ended)
    }

    /// `destroy_stage`: the stage's slots go back once no frame uses them. A stage never begun:
    /// nothing to do. The caller has checked the state with `enter`.
    pub fn destroy_stage(&mut self, stage_id: u32) -> Result<(), PipelineError> {
        if let Some(context) = self.gl.as_mut() {
            let (gl, stages) = context.parts();
            stages.destroy_stage(gl, stage_id);
        }
        self.after_stage_call(Ok(()))
    }

    /// A stage call's result against the sticky error: an error of a wait the `Shutdown` stopped,
    /// or a recorded one (a bad `SlotReleased`, the watchdog), is the session's first error.
    fn after_stage_call<T>(&self, result: Result<T, PipelineError>) -> Result<T, PipelineError> {
        match (result, self.sticky.get()) {
            (Err(PipelineError::Internal { .. }) | Ok(_), Some(first)) => {
                Err(crate::pipeline::same_kind(first))
            }
            (result, _) => result,
        }
    }

    /// The session's WebGL2 context (`gl()`), made at the first call on the session's device. The
    /// caller has checked the state with `enter`.
    pub fn gl(
        &mut self,
        opts: &GlOptions,
    ) -> Result<&mut oxtrope_gpu::macos::webgl::WebGl, PipelineError> {
        Ok(self.context(opts)?.webgl())
    }

    /// The WebGL2 context if `gl()` made one.
    pub fn webgl(&mut self) -> Option<&mut oxtrope_gpu::macos::webgl::WebGl> {
        self.gl.as_mut().map(GlContext::webgl)
    }

    /// `finish()`: switches to `Finishing` synchronously and hands the shutdown after success
    /// to a `FinishJob` for the libuv pool. The caller has checked the state with `enter`.
    pub fn start_finish(&mut self) -> FinishJob {
        let done = Arc::new(FinishSignal::default());
        self.state = State::Finishing;
        // `finish()` closes the io pool; a pending decode keeps its own handle.
        self.io = None;
        self.finishing = Some(Arc::clone(&done));
        let configured = self.configured.take();
        // A `Video` render with no frame: a call-order error, refused before the sink sees an
        // empty file (the CLI's frame plan is never empty).
        let empty_video =
            self.mode == SessionMode::Video && configured.as_ref().is_some_and(|c| c.frames == 0);
        FinishJob {
            empty_video,
            sticky: Arc::clone(&self.sticky),
            memory: self.platform.memory.clone(),
            output: configured
                .as_ref()
                .map(|c| c.output.to_string_lossy().into_owned())
                .unwrap_or_default(),
            pipeline: Mutex::new(configured.map(|c| c.pipeline)),
            fonts: self.fonts.resolved_files(),
            done,
        }
    }

    /// After the `FinishJob` (on the JS thread): `Done`, or `Failed` with the sticky error.
    pub fn end_finish(&mut self) {
        self.finishing = None;
        // `finish`: the JS/GL-thread resources (`eglMakeCurrent(NO_CONTEXT)`, the context), then
        // the render lock.
        self.gl = None;
        self.render_lock = None;
        self.drop_sound_files();
        if self.state == State::Finishing {
            self.state = if self.sticky.get().is_none() {
                State::Done
            } else {
                State::Failed
            };
        }
        self.signals = None;
    }

    /// Records `error` (e.g. a caught panic) and moves to `Failed`. The GL context stays until
    /// `abort()`/`Drop`, which release it after the pipeline threads are joined (the compositor may
    /// still hold stage frames of its slots).
    pub fn fail(&mut self, error: PipelineError) {
        self.sticky.record(error);
        self.state = State::Failed;
        self.signals = None;
    }

    /// Shutdown after an error: idempotent, allowed in any state, never refuses. Records `session
    /// aborted` if there is no earlier error (which disconnects `Shutdown`), joins the pipeline
    /// threads (`encode` aborts the sink, which removes its temporary files), or waits for a running
    /// `FinishJob`. The `mmap` mappings are detached by the binding, which holds the JS buffers
    /// (`abort(&Env)`).
    pub fn abort(&mut self) {
        if self.state == State::Done {
            return;
        }
        if self.sticky.get().is_none() {
            self.sticky.record(PipelineError::usage("session aborted"));
        }
        if let Some(c) = self.configured.take() {
            c.pipeline.abort();
        }
        if let Some(done) = self.finishing.take() {
            done.wait();
        }
        // The GL context, after the threads that read its output; the render lock.
        self.gl = None;
        self.render_lock = None;
        self.drop_sound_files();
        self.io = None;
        self.canvases.clear();
        self.state = State::Failed;
        self.signals = None;
    }
}

impl Drop for Session {
    /// A session dropped without `finish` shuts down like `abort()`.
    fn drop(&mut self) {
        self.abort();
    }
}

/// The completion signal of a `FinishJob` (`finish`).
#[derive(Default)]
struct FinishSignal {
    done: Mutex<bool>,
    cv: Condvar,
}

impl FinishSignal {
    fn set(&self) {
        *self.done.lock().unwrap_or_else(|e| e.into_inner()) = true;
        self.cv.notify_all();
    }

    fn wait(&self) {
        let mut done = self.done.lock().unwrap_or_else(|e| e.into_inner());
        while !*done {
            done = self.cv.wait(done).unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// The shutdown after success, `Send` for `FinishTask::compute` in the libuv pool.
pub struct FinishJob {
    /// A `Video` session that submitted no frame (refused with code 2).
    empty_video: bool,
    sticky: Arc<StickyError>,
    memory: MemoryProbe,
    output: String,
    /// The pipeline of a GPU session, taken by `run` (a `Mutex` so the job is `Sync` for `&self`).
    pipeline: Mutex<Option<Pipeline>>,
    /// The face files the session resolved, read after the pipeline drains.
    fonts: Arc<ResolvedFiles>,
    done: Arc<FinishSignal>,
}

/// What `finish()` resolves with (`FinishReport`).
#[derive(Debug, Clone, PartialEq)]
pub struct FinishOutcome {
    pub frames: u32,
    pub output: String,
    /// The sink's statistics; `None` without a sink (`NoGpu`).
    pub encode: Option<EncodeStats>,
    /// Peak `phys_footprint` of the process, bytes.
    pub peak_footprint: u64,
    /// Every face file the font library resolved during the render, system and registered, with
    /// its version, sorted by path.
    pub fonts: Vec<FontFile>,
}

impl FinishJob {
    pub fn sticky(&self) -> &Arc<StickyError> {
        &self.sticky
    }

    /// Runs the shutdown after success: the pipeline drains and the sink finishes, then the peak
    /// footprint. `None`: the session failed; the error is sticky. `NoGpu` renders no frames and
    /// writes no output.
    pub fn run(&self) -> Option<FinishOutcome> {
        // Signals completion when `run` returns or unwinds: `abort()` on the JS thread waits for
        // it, and the job itself is dropped only later, on that same thread.
        let _done = SetOnDrop(&self.done);
        let pipeline = self
            .pipeline
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if self.empty_video {
            self.sticky.record(PipelineError::usage(
                "finish: a Video render with no frame (submit_packet was never called); a render \
                 needs a frame range of at least one frame",
            ));
            if let Some(p) = pipeline {
                p.abort();
            }
            return None;
        }
        let encode = match pipeline {
            Some(p) => Some(p.finish()?),
            None => None,
        };
        let outcome = match self.memory.peak_footprint() {
            Ok(peak_footprint) => Some(FinishOutcome {
                frames: encode.map_or(0, |e| e.frames),
                output: self.output.clone(),
                encode,
                peak_footprint,
                fonts: self.fonts.report(),
            }),
            Err(e) => {
                self.sticky.record(e);
                None
            }
        };
        // An error from another thread or an `abort()` while finishing wins over success.
        outcome.filter(|_| self.sticky.get().is_none())
    }
}

impl Drop for FinishJob {
    /// A job that never ran must not leave `abort()` waiting.
    fn drop(&mut self) {
        self.done.set();
    }
}

struct SetOnDrop<'a>(&'a FinishSignal);

impl Drop for SetOnDrop<'_> {
    fn drop(&mut self) {
        self.0.set();
    }
}

/// A group's effects as `submit_packet` takes them: the rules of
/// [`oxtrope_core::check_group_effects`], which the compositor's `validate` shares, and the clip
/// stacks of the groups' ancestors finite, sizes and radii ≥ 0. Else `OX_USAGE`.
fn check_group_effects(groups: &[OwnedGroup], layers: &[OwnedLayer]) -> Result<(), PipelineError> {
    use oxtrope_core::{EffectGroup, EffectLayer};
    for (i, owned) in groups.iter().enumerate() {
        for c in &owned.clip {
            let ok = c
                .transform
                .iter()
                .chain(&c.size)
                .chain([&c.radius])
                .all(|v| v.is_finite())
                && c.size.iter().chain([&c.radius]).all(|&v| v >= 0.0);
            if !ok {
                return Err(usage(format!("submit_packet: group {}: clip {c:?}", i + 1)));
            }
        }
    }
    let views: Vec<EffectGroup<'_>> = groups
        .iter()
        .map(|g| EffectGroup {
            group: &g.group,
            filters: &g.filters,
        })
        .collect();
    let layers = layers.iter().map(|l| EffectLayer {
        group: l.group,
        backdrop: matches!(l.payload, LayerPayload::Backdrop),
        opacity: l.opacity,
        blend: l.blend,
    });
    oxtrope_core::check_group_effects(&views, layers)
        .map_err(|fault| usage(format!("submit_packet: {fault}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxtrope_core::LayerGroup;

    fn assets() -> AssetsConfig {
        AssetsConfig {
            public_dir: std::env::temp_dir(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        }
    }

    fn no_gpu() -> Session {
        Session::create(SessionMode::NoGpu, &assets(), vec![], None).unwrap()
    }

    /// `round(W·scale) × round(H·scale)`; a scale that is no finite number > 0, a side under 1 px
    /// or past the Metal texture limit is `OX_USAGE`.
    #[test]
    fn the_output_size_is_the_rounded_scaled_composition() {
        assert_eq!(output_size(1920, 1080, 1.0).unwrap(), (1920, 1080));
        assert_eq!(output_size(1920, 1080, 4.0 / 3.0).unwrap(), (2560, 1440));
        assert_eq!(output_size(1920, 1080, 0.5).unwrap(), (960, 540));
        assert_eq!(output_size(64, 36, 0.3).unwrap(), (19, 11));
        // Halves round up, as JS `Math.round` does for the lowering (`dst_rect` in output px).
        assert_eq!(output_size(5, 3, 0.5).unwrap(), (3, 2));
        for scale in [0.0, -1.0, f64::NAN, f64::INFINITY, 0.01, 1000.0] {
            let e = output_size(64, 36, scale).unwrap_err();
            assert_eq!(e.code(), "OX_USAGE", "{scale}");
        }
        assert_eq!(output_size(8192, 4096, 2.0).unwrap(), (16384, 8192));
    }

    fn refusal_code(r: Result<(), Refusal<'_>>) -> &'static str {
        match r.unwrap_err() {
            Refusal::Sticky(e) => e.code(),
            Refusal::Usage(e) => e.code(),
        }
    }

    /// One warning record per composition: the same missing family drawn by canvas
    /// (`resolve_font`) and by an SVG layer of the same session is reported once, family names
    /// compared case-insensitively; a codepoint without a glyph likewise.
    #[cfg(target_os = "macos")]
    #[test]
    fn canvas_and_svg_share_one_warning_record() {
        use oxtrope_compositor::raster::{FontContext, RasterCache, SvgLayer};
        use oxtrope_core::ErrorContext;
        let mut s = no_gpu();
        let (font, new) = s
            .resolve_font("20px 'BF No Such Family'", "Hi\u{E000}", "scene.tsx:3:5")
            .unwrap();
        assert_eq!(
            new,
            [
                FontIssue::MissingFamily("BF No Such Family".into()),
                FontIssue::MissingGlyph('\u{E000}')
            ]
        );
        assert_eq!(font.issues, new);
        // A second canvas draw: nothing new.
        let (_, again) = s
            .resolve_font("bold 20px 'bf no such family'", "\u{E000}", "scene.tsx:9:1")
            .unwrap();
        assert!(again.is_empty());
        // The SVG layer of the same composition: the same family (other case) and codepoint.
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><text x="1" y="15" font-family="'BF NO SUCH FAMILY'" font-size="12">a&#xE000;</text></svg>"#;
        let lib = s.fonts();
        let images = std::collections::HashMap::new();
        let layer = SvgLayer {
            svg: svg.as_bytes(),
            width: 40,
            height: 20,
            path: "Scene > Svg[0]",
            images: &images,
            ctx: ErrorContext::default(),
        };
        let fonts = FontContext {
            lib: &lib,
            warnings: s.font_warnings(),
            composition: "FontScene",
        };
        let out = RasterCache::new(16)
            .unwrap()
            .rasterize(&layer, &fonts)
            .unwrap();
        assert_eq!(out.warnings(&fonts), Vec::<String>::new());
        // A family only SVG lacks is still reported there, once.
        let other = svg.replace("BF NO SUCH FAMILY", "BF Other");
        let layer = SvgLayer {
            svg: other.as_bytes(),
            ..layer
        };
        let out = RasterCache::new(16)
            .unwrap()
            .rasterize(&layer, &fonts)
            .unwrap();
        let lines = out.warnings(&fonts);
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(lines[0].contains("\"BF Other\""));
        // The record keeps the call site of the first report.
        assert_eq!(
            s.font_warnings()
                .first_path(&FontIssue::MissingFamily("bf no such family".into()))
                .as_deref(),
            Some("scene.tsx:3:5")
        );
    }

    fn video(dir: &Path) -> Session {
        let cfg = AssetsConfig {
            public_dir: dir.to_path_buf(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let mut s = Session::create(SessionMode::Video, &cfg, vec![], Some("Test".into())).unwrap();
        // The lock of this test, not the machine's.
        s.set_render_lock(1, Some(dir.join("locks")));
        s
    }

    fn mp4(path: PathBuf) -> OutputSpec {
        OutputSpec {
            path,
            transparent: false,
            scale: 1.0,
            format: OutputFormat::Mp4(Mp4Spec::h264(None, EncodePreset::Final)),
        }
    }

    /// Files in `dir` and its subdirectories other than the test's lock files (`*.tmp.*` included).
    fn files(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        let mut todo = vec![dir.to_path_buf()];
        while let Some(d) = todo.pop() {
            for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    if !p.ends_with("locks") {
                        todo.push(p);
                    }
                } else {
                    out.push(p.strip_prefix(dir).unwrap().display().to_string());
                }
            }
        }
        out.sort();
        out
    }

    /// `configure` of a `Video` session: an MP4 or raw RGBA only, in a `Video` session only, with
    /// even sides, no alpha in an MP4, `--quality` in 0..=1, the encoder flags with their codec
    /// only (`--quality` VT, `--crf` x264 in 0..=51, 10-bit HEVC) and at least one frame; each
    /// refusal is code 2 and leaves the session in `Created`, before the lock or any thread.
    #[test]
    fn video_configure_refuses_what_it_does_not_write() {
        let dir = temp_dir("video-refusals");
        let mut s = video(&dir);
        let bad = |s: &mut Session, v: VideoSpec, o: OutputSpec| {
            let e = s.configure(v, o).unwrap_err();
            assert_eq!(e.exit_code(), 2, "{e}");
            assert_eq!(s.state(), State::Created);
            e.to_string()
        };
        let png = OutputSpec {
            format: OutputFormat::Png,
            ..mp4(dir.join("x.png"))
        };
        assert!(bad(&mut s, VIDEO, png).contains("does not write Png"));
        assert!(bad(&mut s, VIDEO, mp4(dir.join("x.mov"))).contains(".mp4"));
        let alpha = OutputSpec {
            transparent: true,
            ..mp4(dir.join("x.mp4"))
        };
        assert!(bad(&mut s, VIDEO, alpha).contains("alpha"));
        let q = OutputSpec {
            format: OutputFormat::Mp4(Mp4Spec::h264(Some(1.5), EncodePreset::Draft)),
            ..mp4(dir.join("x.mp4"))
        };
        assert!(bad(&mut s, VIDEO, q).contains("--quality=1.5"));
        let flags = |codec, quality, crf, bit10| OutputSpec {
            format: OutputFormat::Mp4(Mp4Spec {
                codec,
                quality,
                crf,
                bit10,
                preset: EncodePreset::Final,
                audio: None,
            }),
            ..mp4(dir.join("x.mp4"))
        };
        for (o, why) in [
            (
                flags(Mp4Codec::X264, Some(0.5), None, false),
                "--quality is VideoToolbox only",
            ),
            (
                flags(Mp4Codec::Hevc, None, Some(20), false),
                "--crf is x264 only",
            ),
            (
                flags(Mp4Codec::H264, None, Some(20), false),
                "--crf is x264 only",
            ),
            (flags(Mp4Codec::X264, None, Some(52), false), "--crf=52"),
            (
                flags(Mp4Codec::H264, None, None, true),
                "10-bit is HEVC only",
            ),
        ] {
            assert!(bad(&mut s, VIDEO, o).contains(why), "{why}");
        }
        let empty = VideoSpec {
            total_frames: 0,
            ..VIDEO
        };
        assert!(bad(&mut s, empty, mp4(dir.join("x.mp4"))).contains("at least one frame"));
        let odd = VideoSpec { width: 9, ..VIDEO };
        assert!(bad(&mut s, odd, mp4(dir.join("x.mp4"))).contains("even sides"));
        let mut st = still(&dir);
        assert!(bad(&mut st, VIDEO, mp4(dir.join("x.mp4"))).contains("does not write Mp4"));
        let raw = OutputSpec {
            format: OutputFormat::RawPipe,
            ..mp4(dir.join("-"))
        };
        assert!(bad(&mut st, VIDEO, raw).contains("does not write RawPipe"));
        assert!(s.render_lock.is_none());
        assert_eq!(files(&dir), Vec::<String>::new());
    }

    /// H.264 and 8-bit HEVC have the `Quality` of each preset (0.75, `Draft` 0.55), or `--quality`.
    #[test]
    fn h264_and_hevc_have_the_profile_quality_or_the_quality_flag() {
        for (q, preset, h264, hevc) in [
            (None, EncodePreset::Final, 0.75, 0.75),
            (None, EncodePreset::Draft, 0.55, 0.55),
            (Some(0.85), EncodePreset::Final, 0.85, 0.85),
            (Some(0.85), EncodePreset::Draft, 0.85, 0.85),
        ] {
            let spec = Mp4Spec::h264(q, preset);
            assert_eq!(
                spec.video_codec().unwrap(),
                VideoCodec::H264 { quality: h264 }
            );
            let spec = Mp4Spec {
                codec: Mp4Codec::Hevc,
                ..spec
            };
            assert_eq!(
                spec.video_codec().unwrap(),
                VideoCodec::Hevc {
                    quality: hevc,
                    bit10: false
                }
            );
        }
    }

    /// `--codec=hevc --pixel-format=yuv420p10le` is 10-bit HEVC with the `Quality` of each preset,
    /// or `--quality`.
    #[test]
    fn ten_bit_hevc_keeps_the_profile_quality_or_quality_flag() {
        let spec = |quality, preset| Mp4Spec {
            codec: Mp4Codec::Hevc,
            quality,
            crf: None,
            bit10: true,
            preset,
            audio: None,
        };
        for (q, preset, want) in [
            (None, EncodePreset::Final, 0.75),
            (None, EncodePreset::Draft, 0.55),
            (Some(0.6), EncodePreset::Final, 0.6),
        ] {
            assert_eq!(
                spec(q, preset).video_codec().unwrap(),
                VideoCodec::Hevc {
                    quality: want,
                    bit10: true
                }
            );
        }
    }

    /// A `Video` render with an empty frame range is code 2, never the sink's encoder error (code
    /// 4) for an empty file; nothing is left behind.
    #[test]
    fn a_video_render_without_a_frame_is_code_2() {
        let dir = temp_dir("video-empty");
        let mut s = video(&dir);
        s.configure(VIDEO, mp4(dir.join("out.mp4"))).unwrap();
        let job = s.start_finish();
        assert!(job.run().is_none());
        drop(job);
        s.end_finish();
        let e = s.sticky().get().unwrap();
        assert_eq!(e.exit_code(), 2, "{e}");
        assert!(e.to_string().contains("no frame"), "{e}");
        assert_eq!(files(&dir), Vec::<String>::new());
    }

    /// A `Video` session writes the MP4; `submit_packet` does not wait for the frame's write (the
    /// overlap), `finish` reports the frames and bytes; `--profile` has one line per frame with the
    /// `FrameProfile` fields; the render lock is released at the end.
    #[test]
    fn a_video_render_writes_the_mp4_and_the_profile() {
        let dir = temp_dir("video-mp4");
        let mut s = video(&dir);
        let profile = dir.join("p/profile.jsonl");
        s.set_profile(Some(profile.clone()));
        s.configure(VIDEO, mp4(dir.join("out.mp4"))).unwrap();
        assert!(s.render_lock.is_some());
        for f in 0..6 {
            let g = f64::from(f) / 6.0;
            s.submit_packet(
                f,
                vec![PanelTransform::IDENTITY],
                vec![],
                vec![solid([0.0, 0.0, 8.0, 4.0], [g, g, g, 1.0])],
            )
            .unwrap();
        }
        let job = s.start_finish();
        let out = job.run().expect("finished");
        drop(job);
        s.end_finish();
        assert_eq!(s.state(), State::Done);
        assert!(s.render_lock.is_none());
        assert_eq!(out.frames, 6);
        let stats = out.encode.unwrap();
        assert!(stats.bytes > 0);
        assert_eq!(
            std::fs::metadata(dir.join("out.mp4")).unwrap().len(),
            stats.bytes
        );
        let lines: Vec<serde_json::Value> = std::fs::read_to_string(&profile)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 6);
        for (i, l) in lines.iter().enumerate() {
            assert_eq!(l["frame"], i);
            assert_eq!(l["active_shots"], 1);
            assert_eq!(l["store"], "Skip");
            for k in [
                "js_ms",
                "gpu_ms",
                "composite_ms",
                "encode_ms",
                "wait_ms",
                "footprint_mb",
                "gpu_alloc_mb",
                "v8_heap_mb",
            ] {
                assert!(l[k].as_f64().is_some_and(|v| v >= 0.0), "{k} in {l}");
            }
            assert!(l["footprint_mb"].as_f64().unwrap() > 0.0);
            // No binding call crossed into the engine here.
            for k in [
                "engine_ms",
                "link_ms",
                "upload_ms",
                "readback_ms",
                "draw_ms",
                "draw_image_ms",
                "buffer_ms",
                "stage_ms",
                "binding_other_ms",
                "sprite_ms",
                "sprite_read_ms",
                "text_ms",
                "store_ms",
                "native_other_ms",
                "programs",
                "upload_px",
            ] {
                assert_eq!(l[k].as_f64(), Some(0.0), "{k} in {l}");
            }
        }
        assert_eq!(files(&dir), vec!["out.mp4", "p/profile.jsonl"]);
    }

    /// A second `Video` session waits at `configure` until the first one's lock is gone.
    #[test]
    fn a_second_video_session_waits_for_the_render_lock() {
        let dir = temp_dir("video-lock");
        let mut a = video(&dir);
        a.configure(VIDEO, mp4(dir.join("a.mp4"))).unwrap();
        let d = dir.clone();
        let (tx, rx) = std::sync::mpsc::channel();
        let t = std::thread::spawn(move || {
            let mut b = video(&d);
            b.configure(VIDEO, mp4(d.join("b.mp4"))).unwrap();
            tx.send(()).unwrap();
            b.abort();
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(300))
                .is_err()
        );
        a.abort();
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .expect("the second session got the lock");
        t.join().unwrap();
    }

    #[test]
    fn no_gpu_finishes_created_to_finishing_to_done() {
        let mut s = no_gpu();
        assert_eq!(s.state(), State::Created);
        assert!(s.enter(&[State::Created], "finish").is_ok());
        let snap = s.memory_snapshot().unwrap();
        assert!(snap.footprint > 0);
        assert_eq!((snap.gpu_allocated, snap.gpu_budget), (0, 0));

        assert!(s.io().is_ok());
        let job = s.start_finish();
        assert_eq!(s.state(), State::Finishing);
        // `finish()` closes the io pool.
        assert_eq!(s.io().err().unwrap().code(), "OX_USAGE");
        assert_eq!(
            refusal_code(s.enter(&[State::Created], "finish")),
            "OX_USAGE"
        );
        let outcome = job.run().unwrap();
        drop(job);
        assert_eq!((outcome.frames, outcome.output.as_str()), (0, ""));
        assert!(outcome.peak_footprint >= snap.footprint);
        s.end_finish();
        assert_eq!(s.state(), State::Done);

        // `abort` after `Done` changes nothing and records no error.
        s.abort();
        assert_eq!(s.state(), State::Done);
        assert!(s.sticky().get().is_none());
    }

    #[test]
    fn abort_is_idempotent_and_makes_later_calls_throw_the_sticky_error() {
        let mut s = no_gpu();
        s.abort();
        s.abort();
        assert_eq!(s.state(), State::Failed);
        assert!(s.io().is_err());
        let err = s.sticky().get().unwrap();
        assert_eq!(
            (err.code(), err.to_string().as_str()),
            ("OX_USAGE", "usage: session aborted")
        );
        assert!(matches!(
            s.enter(&[State::Created], "memory_snapshot"),
            Err(Refusal::Sticky(_))
        ));
    }

    #[test]
    fn an_error_while_finishing_fails_the_finish() {
        let mut s = no_gpu();
        let job = s.start_finish();
        s.sticky().record(PipelineError::Signal {
            signo: oxtrope_core::SIGINT,
        });
        assert!(job.run().is_none());
        drop(job);
        s.end_finish();
        assert_eq!(s.state(), State::Failed);
    }

    #[test]
    fn abort_while_finishing_waits_for_the_finish_job() {
        use std::time::{Duration, Instant};
        let mut s = no_gpu();
        let job = s.start_finish();
        let worker = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            let outcome = job.run();
            // Held past `run`, as `FinishTask` holds it until `finally` on the JS thread: `abort`
            // must not wait for the drop.
            std::thread::sleep(Duration::from_secs(2));
            drop(job);
            outcome
        });
        let start = Instant::now();
        s.abort();
        let waited = start.elapsed();
        assert!(
            waited >= Duration::from_millis(90),
            "abort did not wait: {waited:?}"
        );
        assert!(
            waited < Duration::from_secs(1),
            "abort waited for the drop: {waited:?}"
        );
        assert_eq!(s.state(), State::Failed);
        assert!(worker.join().unwrap().is_none(), "run saw the abort");
    }

    #[test]
    fn a_failed_session_leaves_the_signal_list() {
        let mut s = no_gpu();
        let weak = Arc::downgrade(s.sticky());
        assert!(signals::is_live(&weak));
        s.fail(PipelineError::internal("panic: x"));
        assert!(!signals::is_live(&weak));
        assert_eq!(s.state(), State::Failed);
    }

    // ---- The NoGpu dry run ----

    fn sprite_of(src: SourceRef) -> LayerInput {
        LayerInput::Sprite {
            src,
            mask: None,
            uv: [0.0, 0.0, 1.0, 1.0],
            transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            tint: [1.0; 4],
            nearest: false,
            repeat: false,
        }
    }

    fn video_of(asset_path: &str, source_frame: f64) -> LayerInput {
        LayerInput::Video {
            asset_path: asset_path.to_owned(),
            instance_id: 0,
            source_frame,
            fit: VideoFit::Fill,
            size: [8.0, 4.0],
        }
    }

    fn layer(path: &str, input: LayerInput) -> PacketLayer {
        PacketLayer {
            path: path.to_owned(),
            input,
            ..solid([0.0, 0.0, 8.0, 4.0], [0.0; 4])
        }
    }

    fn svg_layer(path: &str, svg: &str) -> PacketLayer {
        layer(
            path,
            LayerInput::Svg {
                bytes: svg.as_bytes().to_vec(),
                size: None,
            },
        )
    }

    /// `NoGpu` runs `submit_packet` validate-only, in `Created`, with the same checks and codes as
    /// a render (group depth, image files, `Video` code 2) and the rasterizer's SVG element
    /// pre-pass, then drops the packet: no pipeline, no frame counted. A canvas handle comes from
    /// `upload_canvas_rgba` with its size and an empty `rgba`; `Stage3d` is accepted without a
    /// stage frame.
    #[test]
    fn no_gpu_submit_packet_validates_only() {
        let dir = temp_dir("dry-run");
        let cfg = AssetsConfig {
            public_dir: dir.clone(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let mut s = Session::create(SessionMode::NoGpu, &cfg, vec![], Some("Dry".into())).unwrap();
        let shot = || vec![PanelTransform::IDENTITY];
        // A canvas: its size, no pixels; pixels or a zero size are usage errors here.
        s.upload_canvas(1, 6, 3, Vec::new()).unwrap();
        assert_eq!(
            s.upload_canvas(2, 1, 1, vec![0; 4])
                .unwrap_err()
                .exit_code(),
            2
        );
        assert_eq!(
            s.upload_canvas(3, 0, 1, Vec::new())
                .unwrap_err()
                .exit_code(),
            2
        );
        let good = vec![
            solid([0.0, 0.0, 8.0, 4.0], [1.0, 0.0, 0.0, 1.0]),
            svg_layer(
                "Svg[0]",
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><rect width="8" height="4" fill="red"/></svg>"#,
            ),
            layer("Sprite[0]", sprite_of(SourceRef::Canvas(1))),
            layer("Stage[0]", LayerInput::Stage3d { stage: None }),
        ];
        // Frame indices are not bounded without a `VideoConfig` (no `configure` in `NoGpu`).
        s.submit_packet(41, shot(), vec![], good).unwrap();
        // Panels outside a `<Shot>` around 2 shots (5 panels); a third shot, a sixth panel or a
        // moved panel outside a `<Shot>` is code 2.
        let shot1 = PanelTransform {
            opacity: 0.5,
            ..PanelTransform::IDENTITY
        };
        let panels = [
            PanelTransform::PANEL,
            shot1,
            PanelTransform::PANEL,
            shot1,
            PanelTransform::PANEL,
        ];
        let on = |i: u8| PacketLayer {
            shot_idx: i,
            ..solid([0.0, 0.0, 8.0, 4.0], [1.0, 0.0, 0.0, 1.0])
        };
        s.submit_packet(42, panels.to_vec(), vec![], (0..5).map(on).collect())
            .unwrap();
        let moved = PanelTransform {
            x: 0.5,
            ..PanelTransform::PANEL
        };
        let blended = PanelTransform {
            blend: Blend::Multiply,
            ..PanelTransform::PANEL
        };
        s.submit_packet(
            43,
            vec![PanelTransform {
                isolated: true,
                ..blended
            }],
            vec![],
            vec![],
        )
        .unwrap();
        for bad in [
            vec![blended],
            vec![shot1, shot1, shot1],
            [panels.as_slice(), &[PanelTransform::PANEL]].concat(),
            vec![moved],
        ] {
            let e = s.submit_packet(43, bad, vec![], vec![]).unwrap_err();
            assert_eq!(e.exit_code(), 2, "{e}");
        }
        assert_eq!(s.state(), State::Created);
        // Fonts register before the first frame, as in `Still` after `configure` (same message).
        let font = Path::new("/no/such/font.ttf");
        let late = s.register_font("BF Late", font, "400").unwrap_err();
        assert_eq!(late.exit_code(), 2, "{late}");
        assert_eq!(
            late.to_string(),
            "usage: register_font(\"BF Late\") after configure or the first frame: fonts register before frame 0"
        );
        // The rasterizer's pre-pass: `<foreignObject>` and a root without the SVG namespace are
        // code 1 with the element path.
        let e = s
            .submit_packet(
                0,
                shot(),
                vec![],
                vec![svg_layer(
                    "Group[0] > Svg[0]",
                    r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><foreignObject width="4" height="4"/></svg>"#,
                )],
            )
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        assert!(
            e.to_string()
                .contains("at Group[0] > Svg[0] > foreignObject[0]"),
            "{e}"
        );
        let e = s
            .submit_packet(
                0,
                shot(),
                vec![],
                vec![svg_layer(
                    "Svg[0]",
                    r#"<svg width="8" height="4"><rect width="8" height="4"/></svg>"#,
                )],
            )
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        // Group depth, a missing image file with its full path, a canvas handle never uploaded, a
        // missing `Video` clip with its full path, a negative `source_frame` (code 2).
        let groups: Vec<OwnedGroup> = (0..16)
            .map(|i| {
                LayerGroup {
                    parent: i,
                    opacity: 1.0,
                    blend: Blend::Normal,
                    ..Default::default()
                }
                .into()
            })
            .collect();
        let deep = PacketLayer {
            group: 16,
            ..solid([0.0, 0.0, 8.0, 4.0], [1.0, 0.0, 0.0, 1.0])
        };
        let e = s.submit_packet(0, shot(), groups, vec![deep]).unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        // Group effects: a mask group that is no plain child of its group, a negative σ, a
        // `Backdrop` layer that is not its group's first or of a group without a backdrop blur
        // (code 2).
        let plain = |parent: u32| -> OwnedGroup {
            LayerGroup {
                parent,
                opacity: 1.0,
                ..Default::default()
            }
            .into()
        };
        let masked = |mask: u32, child_opacity: f64| -> Vec<OwnedGroup> {
            let mut g = vec![plain(0), plain(1)];
            g[0].group.mask = Some(oxtrope_core::GroupMask {
                group: mask,
                luma: false,
                destination_out: false,
            });
            g[1].group.opacity = child_opacity;
            g
        };
        let red = || solid([0.0, 0.0, 8.0, 4.0], [1.0, 0.0, 0.0, 1.0]);
        let in_group = |g: u32| PacketLayer { group: g, ..red() };
        let backdrop = |g: u32| PacketLayer {
            group: g,
            input: LayerInput::Backdrop,
            ..red()
        };
        for groups in [masked(1, 1.0), masked(2, 0.5), masked(3, 1.0)] {
            let e = s
                .submit_packet(0, shot(), groups, vec![in_group(2), in_group(1)])
                .unwrap_err();
            assert_eq!(e.exit_code(), 2, "{e}");
            assert!(e.to_string().contains("mask group"), "{e}");
        }
        let mut blurred = plain(0);
        blurred.filters = vec![oxtrope_core::GroupFilter::Blur { sigma: -1.0 }];
        let e = s
            .submit_packet(0, shot(), vec![blurred], vec![in_group(1)])
            .unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        let mut frosted = plain(0);
        frosted.group.backdrop = 2.0;
        for (groups, layers) in [
            (vec![frosted.clone()], vec![in_group(1), backdrop(1)]),
            (vec![plain(0)], vec![backdrop(1)]),
            (vec![frosted.clone()], vec![backdrop(0)]),
        ] {
            let e = s.submit_packet(0, shot(), groups, layers).unwrap_err();
            assert_eq!(e.exit_code(), 2, "{e}");
            assert!(e.to_string().contains("Backdrop layer"), "{e}");
        }
        let missing = layer(
            "Group[0] > Sprite[0]",
            sprite_of(SourceRef::Asset("asset://no/such.png".into())),
        );
        let e = s
            .submit_packet(0, shot(), vec![], vec![missing])
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        let full = dir.canonicalize().unwrap().join("no/such.png");
        assert!(e.to_string().contains(&full.display().to_string()), "{e}");
        assert!(e.to_string().contains("at Group[0] > Sprite[0]"), "{e}");
        let unknown = layer("Sprite[0]", sprite_of(SourceRef::Canvas(9)));
        let e = s
            .submit_packet(0, shot(), vec![], vec![unknown])
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        let video = layer("Video[0]", video_of("no/clip.mp4", 0.0));
        let e = s.submit_packet(0, shot(), vec![], vec![video]).unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        let full = dir.canonicalize().unwrap().join("no/clip.mp4");
        assert!(e.to_string().contains(&full.display().to_string()), "{e}");
        assert!(e.to_string().contains("at Video[0]"), "{e}");
        let video = layer("Video[0]", video_of("no/clip.mp4", -1.0));
        let e = s.submit_packet(0, shot(), vec![], vec![video]).unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        // None of these failed the session; `finish` counts no frames and writes nothing.
        assert!(s.sticky().get().is_none());
        let job = s.start_finish();
        let outcome = job.run().unwrap();
        drop(job);
        s.end_finish();
        assert_eq!(s.state(), State::Done);
        assert_eq!((outcome.frames, outcome.output.as_str()), (0, ""));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `submit_packet` resolves a `Sprite` source and an SVG `<image href>` file through the image
    /// table's path index: the entry `decode_images` registered for the file is used (no second
    /// copy), and after `release_image` its pixels are decoded again from the path; a file not
    /// loaded before gets an entry of its own, which `release_image` releases.
    #[test]
    fn submit_packet_resolves_files_through_the_image_table() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata");
        let cfg = AssetsConfig {
            public_dir: root.canonicalize().unwrap(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let mut s = Session::create(SessionMode::NoGpu, &cfg, vec![], None).unwrap();
        let path = s.assets().resolver().resolve("rgb.png").unwrap();
        // As `DecodeTask::resolve` registers a `decode_images` result.
        let loaded = s.images().lock().unwrap().insert(
            Some(path.clone()),
            Arc::new(oxtrope_assets::decode_file(&path).unwrap().pixels),
            oxtrope_assets::ImageColor::default(),
        );
        let shot = || vec![PanelTransform::IDENTITY];
        let sprite = |rel: &str| {
            layer(
                "Sprite[0]",
                sprite_of(SourceRef::Asset(format!("asset://{rel}"))),
            )
        };
        let image = |rel: &str| {
            svg_layer(
                "Svg[0]",
                &format!(
                    r#"<svg xmlns="http://www.w3.org/2000/svg"><image href="asset://{rel}" width="2" height="2"/></svg>"#
                ),
            )
        };
        s.submit_packet(0, shot(), vec![], vec![sprite("rgb.png"), image("rgb.png")])
            .unwrap();
        let entry = |s: &Session, path: &Path| s.images().lock().unwrap().file(path).unwrap().0;
        assert_eq!(entry(&s, &path), loaded.id, "no second entry for the file");
        s.images().lock().unwrap().release(loaded.id);
        assert!(!s.images().lock().unwrap().is_resident(loaded.id));
        s.submit_packet(1, shot(), vec![], vec![sprite("rgb.png")])
            .unwrap();
        assert!(
            s.images().lock().unwrap().is_resident(loaded.id),
            "decoded again from its path"
        );

        let gray = s.assets().resolver().resolve("gray.png").unwrap();
        s.submit_packet(2, shot(), vec![], vec![image("gray.png")])
            .unwrap();
        let own = entry(&s, &gray);
        assert_ne!(own, loaded.id);
        s.images().lock().unwrap().release(own);
        assert!(!s.images().lock().unwrap().is_resident(own));
        s.submit_packet(3, shot(), vec![], vec![sprite("gray.png")])
            .unwrap();
        assert!(s.images().lock().unwrap().is_resident(own));
        assert_eq!(entry(&s, &gray), own);
        s.abort();
    }

    /// The Governor's Soft level: `release_shot_images` drops the pixels of the file entries a
    /// packet drew (the path-index entry of a file JS never loaded included) or `texImage2D`
    /// uploaded, except the last packet's; an image only loaded stays; a released one is decoded
    /// again when a packet draws it.
    #[test]
    fn the_soft_release_releases_drawn_and_uploaded_images_but_the_last_packets() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata");
        let cfg = AssetsConfig {
            public_dir: root.canonicalize().unwrap(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let mut s = Session::create(SessionMode::NoGpu, &cfg, vec![], None).unwrap();
        let insert = |s: &Session, rel: &str| {
            let path = s.assets().resolver().resolve(rel).unwrap();
            s.images()
                .lock()
                .unwrap()
                .insert(
                    Some(path.clone()),
                    Arc::new(oxtrope_assets::decode_file(&path).unwrap().pixels),
                    oxtrope_assets::ImageColor::default(),
                )
                .id
        };
        let uploaded = insert(&s, "rgba.png");
        let ahead = insert(&s, "palette.png");
        s.image_for_upload(uploaded, true).unwrap();
        let sprite = |rel: &str| {
            layer(
                "Sprite[0]",
                sprite_of(SourceRef::Asset(format!("asset://{rel}"))),
            )
        };
        let shot = || vec![PanelTransform::IDENTITY];
        let file = |s: &Session, rel: &str| {
            let path = s.assets().resolver().resolve(rel).unwrap();
            s.images().lock().unwrap().file(&path).unwrap().0
        };
        s.submit_packet(0, shot(), vec![], vec![sprite("rgb.png")])
            .unwrap();
        s.submit_packet(1, shot(), vec![], vec![sprite("gray.png")])
            .unwrap();
        let (old, last) = (file(&s, "rgb.png"), file(&s, "gray.png"));
        let resident = |s: &Session, id: u32| s.images().lock().unwrap().is_resident(id);
        assert_eq!(s.release_shot_images(), 2);
        assert!(!resident(&s, uploaded) && !resident(&s, old));
        assert!(resident(&s, last) && resident(&s, ahead));
        assert_eq!(s.release_shot_images(), 0, "idempotent");
        s.submit_packet(2, shot(), vec![], vec![sprite("rgb.png")])
            .unwrap();
        assert!(resident(&s, old), "decoded again from its file");
        assert_eq!(s.release_shot_images(), 1);
        assert!(!resident(&s, last) && resident(&s, old));
        s.abort();
    }

    /// A shot end drops the SVG image files, documents and `Sprite` rasters (`release_svg_images`)
    /// and keeps the image table's pixels, so the next shot resolves the document again from the
    /// file without decoding its `<image>` source again; the Soft level (`release_shot_images`)
    /// drops both.
    #[test]
    fn a_shot_end_releases_svg_documents_and_rasters_but_keeps_file_pixels() {
        let dir = temp_dir("svg-shot");
        std::fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata/rgb.png"),
            dir.join("rgb.png"),
        )
        .unwrap();
        std::fs::write(
            dir.join("a.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="asset://rgb.png" width="4" height="4"/></svg>"#,
        )
        .unwrap();
        let mut s = still_of(&dir, 4, 4);
        let sprite = || {
            layer(
                "Sprite[0]",
                sprite_of(SourceRef::Asset("asset://a.svg".to_owned())),
            )
        };
        let shot = || vec![PanelTransform::IDENTITY];
        s.submit_packet(0, shot(), vec![], vec![sprite()]).unwrap();
        let root = dir.canonicalize().unwrap();
        let png = s
            .images()
            .lock()
            .unwrap()
            .file(&root.join("rgb.png"))
            .unwrap()
            .0;
        let resident = |s: &Session| s.images().lock().unwrap().is_resident(png);
        assert_eq!((s.svg_docs.len(), s.svg_rasters.len()), (1, 1));
        assert_eq!(s.release_svg_images(), 2);
        assert_eq!((s.svg_docs.len(), s.svg_rasters.len()), (0, 0));
        assert!(s.svg_files.is_empty());
        assert!(resident(&s), "the file's pixels stay across the shot end");
        assert_eq!(s.release_svg_images(), 0, "idempotent");
        s.submit_packet(1, shot(), vec![], vec![sprite()]).unwrap();
        assert_eq!((s.svg_docs.len(), s.svg_rasters.len()), (1, 1));
        // The Soft level: the SVG caches, and the pixels of every drawn file the last packet does
        // not draw (the document resolved again in packet 1 drew its `<image>` source there).
        assert_eq!(s.release_shot_images(), 0);
        assert_eq!((s.svg_docs.len(), s.svg_rasters.len()), (0, 0));
        assert!(resident(&s));
        s.submit_packet(2, shot(), vec![], vec![]).unwrap();
        assert_eq!(s.release_shot_images(), 1);
        assert!(!resident(&s));
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `submit_packet` (code 2) and the compositor's `validate` (code 6) refuse the same group
    /// effects, through the one checker of `oxtrope-core` (`check_group_effects`): each packet
    /// below is refused by both (the layers lowered as the pipeline lowers them), the valid one
    /// by neither.
    #[test]
    fn submit_packet_and_validate_refuse_the_same_group_effects() {
        use oxtrope_compositor::{CompositeInput, lower, validate};
        use oxtrope_core::{GroupFilter, GroupMask, LayerPayload, OwnedLayer};
        let plain = |parent: u32| -> OwnedGroup {
            LayerGroup {
                parent,
                opacity: 1.0,
                ..Default::default()
            }
            .into()
        };
        let with = |mut g: OwnedGroup, f: &dyn Fn(&mut OwnedGroup)| {
            f(&mut g);
            g
        };
        let alpha = |group: u32| {
            Some(GroupMask {
                group,
                luma: false,
                destination_out: false,
            })
        };
        let filter = |f: GroupFilter| move |g: &mut OwnedGroup| g.filters = vec![f];
        let frosted = || with(plain(0), &|g| g.group.backdrop = 2.0);
        let masked = |mask: u32| with(plain(0), &|g| g.group.mask = alpha(mask));
        // A layer: its group, whether it is a `Backdrop` layer, its opacity and blend.
        type L = (u32, bool, f64, Blend);
        let solid_in = |g: u32| -> L { (g, false, 1.0, Blend::Normal) };
        let backdrop_in = |g: u32| -> L { (g, true, 1.0, Blend::Normal) };
        let shadow = |color: [f32; 4]| GroupFilter::DropShadow {
            offset: [1.0, 1.0],
            sigma: 1.0,
            color,
        };
        let valid = (
            vec![
                with(masked(2), &filter(shadow([0.0, 0.0, 0.25, 0.5]))),
                plain(1),
                frosted(),
            ],
            vec![solid_in(2), solid_in(1), backdrop_in(3), solid_in(3)],
        );
        let invalid: Vec<(Vec<OwnedGroup>, Vec<L>)> = vec![
            (
                vec![with(plain(0), &filter(GroupFilter::Blur { sigma: -1.0 }))],
                vec![solid_in(1)],
            ),
            (
                vec![with(
                    plain(0),
                    &filter(GroupFilter::Blur { sigma: f32::NAN }),
                )],
                vec![solid_in(1)],
            ),
            (
                vec![with(plain(0), &filter(shadow([0.6, 0.0, 0.0, 0.5])))],
                vec![solid_in(1)],
            ),
            (
                vec![with(
                    plain(0),
                    &filter(shadow([0.0, 0.0, 0.0, f32::INFINITY])),
                )],
                vec![solid_in(1)],
            ),
            (
                vec![with(
                    plain(0),
                    &filter(GroupFilter::ColorMatrix([f32::NAN; 20])),
                )],
                vec![solid_in(1)],
            ),
            (
                vec![with(plain(0), &|g| g.group.backdrop = -1.0)],
                vec![solid_in(1)],
            ),
            // Masks: itself, a group that is not its child, a half-transparent, screen-blended or
            // blurred child, one child masking two groups.
            (vec![masked(1)], vec![solid_in(1)]),
            (vec![masked(2), plain(0)], vec![solid_in(2), solid_in(1)]),
            (
                vec![masked(2), with(plain(1), &|g| g.group.opacity = 0.5)],
                vec![solid_in(2), solid_in(1)],
            ),
            (
                vec![
                    masked(2),
                    with(plain(1), &|g| g.group.blend = Blend::Screen),
                ],
                vec![solid_in(2), solid_in(1)],
            ),
            (
                vec![
                    masked(2),
                    with(plain(1), &filter(GroupFilter::Blur { sigma: 1.0 })),
                ],
                vec![solid_in(2), solid_in(1)],
            ),
            (
                vec![
                    masked(3),
                    with(plain(1), &|g| g.group.mask = alpha(3)),
                    plain(2),
                ],
                vec![solid_in(3), solid_in(2), solid_in(1)],
            ),
            // `Backdrop` layers: after its group started (also through a nested group), of a
            // group without a backdrop blur, outside a group, half transparent, not normal.
            (vec![frosted()], vec![solid_in(1), backdrop_in(1)]),
            (vec![frosted(), plain(1)], vec![solid_in(2), backdrop_in(1)]),
            (vec![plain(0)], vec![backdrop_in(1)]),
            (vec![frosted()], vec![backdrop_in(0)]),
            (vec![frosted()], vec![(1, true, 0.5, Blend::Normal)]),
            (vec![frosted()], vec![(1, true, 1.0, Blend::Multiply)]),
        ];
        let mut s = no_gpu();
        let shots = [PanelTransform::IDENTITY];
        let red = [1.0, 0.0, 0.0, 1.0];
        let rect = [0.0, 0.0, 8.0, 4.0];
        let mut run = |groups: &[OwnedGroup], layers: &[L]| {
            let packet = layers
                .iter()
                .map(|&(group, backdrop, opacity, blend)| PacketLayer {
                    group,
                    opacity,
                    blend,
                    input: if backdrop {
                        LayerInput::Backdrop
                    } else {
                        LayerInput::Solid { rgba: red }
                    },
                    ..solid(rect, red)
                })
                .collect();
            let submitted = s.submit_packet(0, shots.to_vec(), groups.to_vec(), packet);
            let owned: Vec<OwnedLayer> = layers
                .iter()
                .map(|&(group, backdrop, opacity, blend)| OwnedLayer {
                    shot_idx: 0,
                    group,
                    dst_rect: rect,
                    opacity,
                    blend,
                    box_transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                    box_w: oxtrope_core::W_AFFINE,
                    clip: Vec::new(),
                    path: "Rect[0]".to_owned(),
                    payload: if backdrop {
                        LayerPayload::Backdrop
                    } else {
                        LayerPayload::Solid { rgba: red }
                    },
                })
                .collect();
            let rasters: Vec<_> = owned.iter().map(|_| None).collect();
            let videos: Vec<_> = owned.iter().map(|_| None).collect();
            let lowered = lower(8, 4, groups, &owned, &rasters, &[], &videos);
            let input = CompositeInput {
                shots: &shots,
                groups: &lowered.groups,
                filters: &lowered.filters,
                layers: &lowered.layers,
                clips: &lowered.clips,
                textures: &lowered.textures,
                stages: &[],
                videos: &lowered.videos,
            };
            (submitted, validate(&input, 8, 4))
        };
        let (submitted, validated) = run(&valid.0, &valid.1);
        submitted.expect("submit_packet takes the valid packet");
        validated.expect("validate takes the valid packet");
        for (groups, layers) in &invalid {
            let (submitted, validated) = run(groups, layers);
            let what = format!("{groups:?} {layers:?}");
            let e = submitted.expect_err(&what);
            assert_eq!(e.exit_code(), 2, "{what}: {e}");
            let v = validated.expect_err(&what);
            assert_eq!(v.exit_code(), 6, "{what}: {v}");
            // One rule, one message: the callers add only where it broke.
            let e = e.to_string();
            let (_, at) = e
                .split_once("submit_packet: ")
                .expect("a submit_packet message");
            let (_, rule) = at.split_once(": ").expect("group or layer");
            assert!(v.to_string().contains(rule), "{what}: {e} / {v}");
        }
    }

    /// The dry run also parses each `Svg` layer with `usvg` (`svg::parse`), with its `<image>`
    /// sources' bytes and no raster, so a document the element pre-pass accepts but `usvg` refuses
    /// is code 1 with the layer path, as in a render.
    #[test]
    fn no_gpu_dry_run_parses_svg_layers() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata");
        let cfg = AssetsConfig {
            public_dir: root.canonicalize().unwrap(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let mut s = Session::create(SessionMode::NoGpu, &cfg, vec![], Some("Dry".into())).unwrap();
        let shot = || vec![PanelTransform::IDENTITY];
        let svg = |body: &str| {
            format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4">{body}</svg>"#)
        };
        // An `<image>` of a file: parsed with its bytes.
        let image = svg(r#"<image href="asset://orient/orient-1.png" width="8" height="4"/>"#);
        s.submit_packet(0, shot(), vec![], vec![svg_layer("Svg[0]", &image)])
            .unwrap();
        // A chain of 1100 `<use>` elements: no cycle and every element supported, so the pre-pass
        // accepts it, but `usvg` refuses it past its depth limit (1024).
        let mut chain = String::from(r#"<rect id="u1100" width="1" height="1"/>"#);
        for i in 0..1100 {
            chain.push_str(&format!(r##"<use id="u{i}" href="#u{}"/>"##, i + 1));
        }
        let e = s
            .submit_packet(
                0,
                shot(),
                vec![],
                vec![svg_layer("Group[0] > Svg[0]", &svg(&chain))],
            )
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        assert!(
            e.to_string().contains("SVG layer at Group[0] > Svg[0]: "),
            "{e}"
        );
        // The SVG font warnings are recorded as in `Still`, with the text's element path; a packet
        // that fails records none of its layers' issues.
        let missing = svg(r#"<text font-family="'BF Dry Missing'">a</text>"#);
        let issue = FontIssue::MissingFamily("BF Dry Missing".into());
        let failing = vec![
            svg_layer("Svg[0]", &missing),
            layer("Video[0]", video_of("no/clip.mp4", 0.0)),
        ];
        assert!(s.submit_packet(0, shot(), vec![], failing).is_err());
        assert_eq!(s.font_warnings().first_path(&issue), None);
        s.submit_packet(0, shot(), vec![], vec![svg_layer("Svg[1]", &missing)])
            .unwrap();
        assert_eq!(
            s.font_warnings().first_path(&issue).as_deref(),
            Some("Svg[1] > text[0]")
        );
        assert!(s.sticky().get().is_none());
        s.abort();
    }

    /// An empty `rgba` outside `NoGpu` is `OX_USAGE`.
    #[test]
    fn an_empty_canvas_upload_outside_no_gpu_is_a_usage_error() {
        let dir = temp_dir("empty-canvas");
        let mut s = still(&dir);
        s.configure(
            VIDEO,
            OutputSpec {
                path: dir.join("x.png"),
                transparent: false,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        let e = s.upload_canvas(1, 2, 2, Vec::new()).unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        // After `configure`, `register_font` is refused with the message of the `NoGpu` dry run.
        let late = s
            .register_font("BF Late", Path::new("/no/such/font.ttf"), "400")
            .unwrap_err();
        assert_eq!(
            late.to_string(),
            "usage: register_font(\"BF Late\") after configure or the first frame: fonts register before frame 0"
        );
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ---- Still ----

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ox-still-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn still(dir: &Path) -> Session {
        let cfg = AssetsConfig {
            public_dir: dir.to_path_buf(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        Session::create(SessionMode::Still, &cfg, vec![], Some("Test".into())).unwrap()
    }

    const VIDEO: VideoSpec = VideoSpec {
        width: 8,
        height: 4,
        fps: 30,
        total_frames: 10,
    };

    fn solid(rect: [f64; 4], rgba: [f64; 4]) -> PacketLayer {
        PacketLayer {
            path: "Rect[0]".to_owned(),
            shot_idx: 0,
            group: 0,
            dst_rect: rect,
            opacity: 1.0,
            blend: Blend::Normal,
            box_transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            box_w: oxtrope_core::W_AFFINE,
            clip: Vec::new(),
            input: LayerInput::Solid { rgba },
        }
    }

    fn png(path: &Path) -> Vec<u8> {
        let ImagePixels {
            data: PixelData::Rgba8(rgba),
            ..
        } = oxtrope_assets::decode_file(path).unwrap().pixels;
        rgba
    }

    /// `Still`: `configure`, `submit_packet` of `SolidRect`, `Svg` → `Rgba` and a canvas `Sprite`,
    /// `finish` → the PNG frames through the `{frame}` pattern and the report.
    #[test]
    fn still_renders_solid_svg_and_canvas_sprite_layers_to_png() {
        let dir = temp_dir("layers");
        let mut s = still(&dir);
        let out = dir.join("f-{frame}.png");
        s.configure(
            VIDEO,
            OutputSpec {
                path: out.clone(),
                transparent: true,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        assert_eq!(s.state(), State::Configured);
        // A 1×1 blue canvas.
        s.upload_canvas(7, 1, 1, vec![0, 0, 255, 255]).unwrap();
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="2" height="4"><rect width="2" height="4" fill="#00ff00"/></svg>"##;
        let layers = vec![
            solid([0.0, 0.0, 2.0, 4.0], [1.0, 0.0, 0.0, 1.0]),
            PacketLayer {
                input: LayerInput::Svg {
                    bytes: svg.to_vec(),
                    size: None,
                },
                ..solid([2.0, 0.0, 2.0, 4.0], [0.0; 4])
            },
            PacketLayer {
                input: LayerInput::Sprite {
                    src: SourceRef::Canvas(7),
                    mask: None,
                    uv: [0.0, 0.0, 1.0, 1.0],
                    transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                    tint: [1.0; 4],
                    nearest: true,
                    repeat: false,
                },
                // `FrameLayer.clip` reaches the kernel's clip stack: only x 4..5 shows.
                clip: vec![LayerClip {
                    transform: [1.0, 0.0, 0.0, 1.0, -4.0, 0.0],
                    size: [1.0, 4.0],
                    radius: 0.0,
                    w: oxtrope_core::W_AFFINE,
                }],
                ..solid([4.0, 0.0, 4.0, 4.0], [0.0; 4])
            },
        ];
        s.submit_packet(3, vec![PanelTransform::IDENTITY], vec![], layers)
            .unwrap();
        // The `Svg` raster stays in the raster cache and the canvas's texture in the compositor
        // until the Governor's Soft release.
        let kept = |s: &Session| {
            let p = &s.configured.as_ref().unwrap().pipeline;
            (p.kept_raster_bytes(), p.images().kept_bytes())
        };
        assert!(kept(&s).0 > 0);
        assert_eq!(kept(&s).1, 4, "the 1×1 canvas");
        s.release_shot_images();
        assert_eq!(kept(&s), (0, 0));
        // `still` waits for the write: the file is there before `finish`.
        let f3 = dir.join("f-3.png");
        assert!(f3.exists());
        let job = s.start_finish();
        let outcome = job.run().unwrap();
        drop(job);
        s.end_finish();
        assert_eq!(s.state(), State::Done);
        assert_eq!(outcome.frames, 1);
        assert_eq!(outcome.output, out.to_string_lossy());
        assert_eq!(outcome.encode.map(|e| e.frames), Some(1));
        let rgba = png(&f3);
        let px = |x: usize, y: usize| &rgba[(y * 8 + x) * 4..(y * 8 + x) * 4 + 4];
        assert_eq!(px(0, 0), [255, 0, 0, 255]);
        assert_eq!(px(3, 3), [0, 255, 0, 255]);
        assert_eq!(px(4, 1), [0, 0, 255, 255]);
        // Outside the clip: transparent.
        assert_eq!(px(6, 1), [0, 0, 0, 0]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// EXIF orientation and ICC profiles through `submit_packet`: a `Sprite` and an SVG `<image>` of
    /// each fixture of `oxtrope-assets/testdata/orient` (8 orientations per format, and the
    /// profiles) draw the upright 24×16 picture, converted to sRGB (`icc-other` and the LUT-only
    /// `icc-lut` within one code of `expected.json`, the JPEG's ±3 added) or, for an sRGB-equivalent
    /// profile, exactly as decoded; a profile that is not converted (`icc-broken`, unreadable) is
    /// drawn as stored and reported once per file across both consumers and `read_image_bytes`, a
    /// converted or sRGB one never.
    #[test]
    fn still_draws_oriented_images_converted_and_reports_an_unconverted_profile_once_per_file() {
        const UPRIGHT: [[[u8; 3]; 3]; 2] = [
            [[220, 40, 40], [40, 200, 60], [40, 60, 220]],
            [[230, 210, 40], [200, 40, 200], [40, 200, 210]],
        ];
        let dir = temp_dir("orient");
        let cfg = AssetsConfig {
            public_dir: Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata"),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let mut s =
            Session::create(SessionMode::Still, &cfg, vec![], Some("Orient".into())).unwrap();
        let mut files = Vec::new();
        for ext in ["jpg", "png", "webp"] {
            files.extend((1..=8).map(|o| (format!("orient-{o}.{ext}"), ext)));
            files.push((format!("icc-srgb.{ext}"), ext));
            files.push((format!("icc-other.{ext}"), ext));
        }
        files.push(("icc-lut.png".to_owned(), "png"));
        files.push(("icc-broken.png".to_owned(), "png"));
        let expected = {
            let path = cfg.public_dir.join("orient/expected.json");
            let v: serde_json::Value =
                serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
            move |name: &str| -> Option<[[[u8; 3]; 3]; 2]> {
                let stem = name.split('.').next()?;
                v.get(stem).map(|b| {
                    std::array::from_fn(|r| {
                        std::array::from_fn(|c| {
                            std::array::from_fn(|k| b[r][c][k].as_u64().unwrap() as u8)
                        })
                    })
                })
            }
        };
        let video = VideoSpec {
            width: 48,
            height: 16,
            fps: 30,
            total_frames: files.len() as u32,
        };
        s.configure(
            video,
            OutputSpec {
                path: dir.join("{frame}.png"),
                transparent: false,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        for (i, (name, _)) in files.iter().enumerate() {
            let href = format!("asset://orient/{name}");
            let svg = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><image href="{href}" x="0" y="0" width="24" height="16"/></svg>"#
            );
            let layers = vec![
                PacketLayer {
                    path: "Sprite[0]".to_owned(),
                    input: LayerInput::Sprite {
                        src: SourceRef::Asset(href.clone()),
                        mask: None,
                        uv: [0.0, 0.0, 1.0, 1.0],
                        transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                        tint: [1.0; 4],
                        nearest: true,
                        repeat: false,
                    },
                    ..solid([0.0, 0.0, 24.0, 16.0], [0.0; 4])
                },
                PacketLayer {
                    path: "Svg[1]".to_owned(),
                    input: LayerInput::Svg {
                        bytes: svg.into_bytes(),
                        size: None,
                    },
                    ..solid([24.0, 0.0, 24.0, 16.0], [0.0; 4])
                },
            ];
            s.submit_packet(i as u32, vec![PanelTransform::IDENTITY], vec![], layers)
                .unwrap();
        }
        for (i, (name, ext)) in files.iter().enumerate() {
            let rgba = png(&dir.join(format!("{i}.png")));
            let blocks = expected(name);
            let tol = match (*ext == "jpg", blocks.is_some()) {
                (true, true) => 4,
                (true, false) => 3,
                (false, true) => 1,
                (false, false) => 0,
            };
            let blocks = blocks.unwrap_or(UPRIGHT);
            for (consumer, x0) in [("Sprite", 0), ("<image>", 24)] {
                for y in 0..16 {
                    for x in 0..24 {
                        let at = (y * 48 + x0 + x) * 4;
                        let got = &rgba[at..at + 4];
                        let want = blocks[y / 8][x / 8];
                        let ok = got[3] == 255
                            && got[..3].iter().zip(want).all(|(g, w)| g.abs_diff(w) <= tol);
                        assert!(
                            ok,
                            "{name} via {consumer}: ({x}, {y}) is {got:?}, not {want:?}"
                        );
                    }
                }
            }
        }
        let root = std::fs::canonicalize(&cfg.public_dir).unwrap();
        let broken_line = |file: String, at: &str| {
            format!(
                "oxtrope: warning: image {file} has an unreadable ICC profile (its size field is not its length); drawn without colour conversion: its profile cannot be read (composition Orient, at {at})"
            )
        };
        assert_eq!(
            s.color_warnings(),
            [broken_line(
                root.join("orient/icc-broken.png").display().to_string(),
                "Sprite[0]"
            )]
        );
        // `read_image_bytes` (canvas `drawImage`): converted pixels; the same file adds no line; of
        // bytes with that profile, one line per image; never for a converted or sRGB profile.
        let converted = root.join("orient/icc-other.png");
        let decoded = oxtrope_assets::decode_file(&converted).unwrap();
        let converted_id = {
            let mut t = s.images().lock().unwrap();
            t.insert(
                Some(converted.clone()),
                Arc::new(decoded.pixels),
                decoded.color,
            )
            .id
        };
        let drawn = s
            .read_image_bytes(converted_id, "/scene/c.tsx:1:1")
            .unwrap();
        let want = expected("icc-other.png").unwrap();
        for (i, p) in drawn.as_chunks::<4>().0.iter().enumerate() {
            let w = want[i / 24 / 8][i % 24 / 8];
            assert!(
                p[..3].iter().zip(w).all(|(g, w)| g.abs_diff(w) <= 1),
                "{i}: {p:?} {w:?}"
            );
        }
        let other = root.join("orient/icc-broken.png");
        let decoded = oxtrope_assets::decode_file(&other).unwrap();
        let bytes = std::fs::read(&other).unwrap();
        let from_bytes = oxtrope_assets::decode(&bytes, "blob").unwrap();
        let srgb = oxtrope_assets::decode_file(&root.join("orient/icc-srgb.png")).unwrap();
        let (file_id, blob_id, srgb_id) = {
            let mut t = s.images().lock().unwrap();
            (
                t.insert(Some(other.clone()), Arc::new(decoded.pixels), decoded.color)
                    .id,
                t.insert(None, Arc::new(from_bytes.pixels), from_bytes.color)
                    .id,
                t.insert(None, Arc::new(srgb.pixels), srgb.color).id,
            )
        };
        // The scene call site of the first draw names the place.
        for (id, at) in [
            (file_id, "/scene/a.tsx:1:1"),
            (srgb_id, "/scene/a.tsx:2:1"),
            (file_id, "/scene/a.tsx:3:1"),
            (blob_id, "/scene/b.tsx:4:7"),
            (blob_id, "/scene/b.tsx:5:1"),
            (srgb_id, "/scene/a.tsx:6:1"),
        ] {
            assert_eq!(s.read_image_bytes(id, at).unwrap().len(), 24 * 16 * 4);
        }
        let lines = s.color_warnings();
        assert_eq!(lines.len(), 2, "{lines:?}");
        assert!(lines.contains(&broken_line(
            format!("#{blob_id} (decoded from bytes)"),
            "/scene/b.tsx:4:7"
        )));
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An `Svg` layer whose raster, or a `Sprite` source (an image or a canvas) whose texture, has
    /// a side above the texture limit is a scene error (code 1) with the layer's element path, the
    /// same in the `NoGpu` dry run and in `Still`, before any GPU work; at the limit it passes the
    /// check.
    #[test]
    fn a_layer_or_source_over_the_texture_limit_is_code_1_in_the_dry_run_and_still() {
        let dir = temp_dir("texture-limit");
        let svg = |w: f64, h: f64| PacketLayer {
            path: "Group[0] > Svg[0]".to_owned(),
            input: LayerInput::Svg {
                bytes:
                    br#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>"#
                        .to_vec(),
                size: None,
            },
            ..solid([0.0, 0.0, w, h], [0.0; 4])
        };
        let sprite = |handle: u32| PacketLayer {
            path: "Group[0] > Sprite[0]".to_owned(),
            input: sprite_of(SourceRef::Canvas(handle)),
            ..solid([0.0, 0.0, 8.0, 4.0], [0.0; 4])
        };
        let check = |e: PipelineError, path: &str| {
            assert_eq!((e.code(), e.exit_code()), ("OX_SCENE", 1), "{e}");
            let msg = e.to_string();
            assert!(msg.contains("16384"), "{msg}");
            assert!(msg.contains(&format!("at {path}")), "{msg}");
        };
        let shot = || vec![PanelTransform::IDENTITY];

        let mut dry = no_gpu();
        dry.upload_canvas(1, 16385, 1, Vec::new()).unwrap();
        dry.upload_canvas(2, 2, 16384, Vec::new()).unwrap();
        let e = dry
            .submit_packet(0, shot(), vec![], vec![svg(16385.0, 4.0)])
            .unwrap_err();
        check(e, "Group[0] > Svg[0]");
        // Rounded as the raster is sized: 16384.4 is 16384 px.
        dry.submit_packet(0, shot(), vec![], vec![svg(8.0, 16384.4)])
            .unwrap();
        let e = dry
            .submit_packet(0, shot(), vec![], vec![sprite(1)])
            .unwrap_err();
        check(e, "Group[0] > Sprite[0]");
        dry.submit_packet(0, shot(), vec![], vec![sprite(2)])
            .unwrap();
        assert!(dry.sticky().get().is_none());
        dry.abort();

        let mut s = still(&dir);
        s.configure(
            VIDEO,
            OutputSpec {
                path: dir.join("f-{frame}.png"),
                transparent: true,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        s.upload_canvas(1, 16385, 1, vec![0; 16385 * 4]).unwrap();
        let e = s
            .submit_packet(0, shot(), vec![], vec![svg(4.0, 16385.0)])
            .unwrap_err();
        check(e, "Group[0] > Svg[0]");
        let e = s
            .submit_packet(1, shot(), vec![], vec![sprite(1)])
            .unwrap_err();
        check(e, "Group[0] > Sprite[0]");
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Groups nested deeper than 15 are a scene error (code 1) at `submit_packet`; a missing `Video`
    /// clip is code 1, a non-finite `source_frame` code 2; a missing image file is code 1 with its
    /// full path; a second frame into a path without `{frame}` is code 2.
    #[test]
    fn still_refuses_bad_packets_with_their_codes() {
        let dir = temp_dir("refuse");
        let mut s = still(&dir);
        s.configure(
            VIDEO,
            OutputSpec {
                path: dir.join("one.png"),
                transparent: false,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        let groups = |n: u32| -> Vec<OwnedGroup> {
            (0..n)
                .map(|i| {
                    LayerGroup {
                        parent: i,
                        opacity: 1.0,
                        blend: Blend::Normal,
                        ..Default::default()
                    }
                    .into()
                })
                .collect()
        };
        let red = || solid([0.0, 0.0, 8.0, 4.0], [1.0, 0.0, 0.0, 1.0]);
        let deep = PacketLayer { group: 16, ..red() };
        let e = s
            .submit_packet(0, vec![PanelTransform::IDENTITY], groups(16), vec![deep])
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        let video = PacketLayer {
            input: video_of("no/clip.mp4", 0.0),
            ..red()
        };
        let e = s
            .submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![video])
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        let video = PacketLayer {
            input: video_of("no/clip.mp4", f64::NAN),
            ..red()
        };
        let e = s
            .submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![video])
            .unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        let missing = PacketLayer {
            input: LayerInput::Sprite {
                src: SourceRef::Asset("asset://no/such.png".into()),
                mask: None,
                uv: [0.0, 0.0, 1.0, 1.0],
                transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                tint: [1.0; 4],
                nearest: false,
                repeat: false,
            },
            ..red()
        };
        let e = s
            .submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![missing])
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        let full = dir.canonicalize().unwrap().join("no/such.png");
        assert!(e.to_string().contains(&full.display().to_string()), "{e}");
        // 15 deep is fine; then a second frame into `one.png` is refused before it renders.
        // A clip stack has no depth limit; a negative clip radius is code 2.
        let clip = LayerClip {
            transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            size: [8.0, 4.0],
            radius: 0.0,
            w: oxtrope_core::W_AFFINE,
        };
        let clipped = |n: usize| PacketLayer {
            clip: vec![clip; n],
            ..red()
        };
        let negative = PacketLayer {
            clip: vec![LayerClip {
                radius: -1.0,
                ..clip
            }],
            ..red()
        };
        let e = s
            .submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![negative])
            .unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        let ok = PacketLayer {
            group: 15,
            ..clipped(40)
        };
        s.submit_packet(0, vec![PanelTransform::IDENTITY], groups(15), vec![ok])
            .unwrap();
        let e = s
            .submit_packet(1, vec![PanelTransform::IDENTITY], vec![], vec![red()])
            .unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        assert!(e.to_string().contains("{frame}"), "{e}");
        // None of these failed the session.
        assert!(s.sticky().get().is_none());
        let job = s.start_finish();
        assert_eq!(job.run().unwrap().frames, 1);
        drop(job);
        s.end_finish();
        // Flattened over black without `--transparent`.
        assert_eq!(&png(&dir.join("one.png"))[..4], [255, 0, 0, 255]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// HEIC and AVIF bytes in `submit_packet` are code 2 naming the format, as a `Sprite` `src`,
    /// a `mask` and an SVG `<image href>`, told apart by their bytes (any name), with the file
    /// and the layer's element path; the session goes on. An SVG file is drawn there (an SVG
    /// image), so one without a size is code 1 naming the file.
    #[test]
    fn heic_and_avif_files_are_code_2_and_svg_files_svg_images_as_sprite_and_image_href() {
        const HEIC: &str = "HEIC images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
        const AVIF: &str = "AVIF images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
        const SVG: &str = "has no size: give its root an absolute width and height, or a viewBox";
        let dir = temp_dir("refused");
        let ftyp = |major: &[u8; 4], compatible: &[u8; 4]| {
            let mut b = vec![0, 0, 0, 20];
            b.extend_from_slice(b"ftyp");
            b.extend_from_slice(major);
            b.extend_from_slice(&[0; 4]);
            b.extend_from_slice(compatible);
            b
        };
        // The SVG file last: the rasterizer refuses it in an `Svg` layer on its own thread (code 1,
        // the CLI and raster tests check it), which fails the session.
        let files: [(&str, Vec<u8>, &str); 4] = [
            ("photo.heic", ftyp(b"heic", b"mif1"), HEIC),
            ("photo.avif", ftyp(b"avif", b"mif1"), AVIF),
            // The bytes decide, not the name.
            ("named.png", ftyp(b"mif1", b"avif"), AVIF),
            (
                "icon.svg",
                br#"<svg xmlns="http://www.w3.org/2000/svg"/>"#.to_vec(),
                SVG,
            ),
        ];
        for (name, bytes, _) in &files {
            std::fs::write(dir.join(name), bytes).unwrap();
        }
        std::fs::write(
            dir.join("ok.png"),
            std::fs::read(
                Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata/rgba.png"),
            )
            .unwrap(),
        )
        .unwrap();
        let mut s = still(&dir);
        s.configure(
            VIDEO,
            OutputSpec {
                path: dir.join("{frame}.png"),
                transparent: false,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        let root = dir.canonicalize().unwrap();
        let sprite = |src: &str, mask: Option<&str>| PacketLayer {
            path: "Group[0] > Sprite[0]".to_owned(),
            input: LayerInput::Sprite {
                src: SourceRef::Asset(format!("asset://{src}")),
                mask: mask.map(|m| SourceRef::Asset(format!("asset://{m}"))),
                uv: [0.0, 0.0, 1.0, 1.0],
                transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                tint: [1.0; 4],
                nearest: false,
                repeat: false,
            },
            ..solid([0.0, 0.0, 8.0, 4.0], [0.0; 4])
        };
        for (name, _, why) in &files {
            let svg = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><image href="asset://{name}" width="8" height="4"/></svg>"#
            );
            let image = PacketLayer {
                path: "Svg[1]".to_owned(),
                input: LayerInput::Svg {
                    bytes: svg.into_bytes(),
                    size: None,
                },
                ..solid([0.0, 0.0, 8.0, 4.0], [0.0; 4])
            };
            let file = root.join(name).display().to_string();
            for (layer, at) in [
                (sprite(name, None), "Group[0] > Sprite[0]"),
                (sprite("ok.png", Some(name)), "Group[0] > Sprite[0]"),
                (image, "Svg[1]"),
            ] {
                let result =
                    s.submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![layer]);
                if *name == "icon.svg" && at == "Svg[1]" {
                    continue;
                }
                let e = result.unwrap_err();
                if *name == "icon.svg" {
                    assert_eq!(e.code(), "OX_SCENE", "{e}");
                    let msg = e.to_string();
                    assert!(
                        msg.contains(&format!("{at} > image {file:?}: {why}")),
                        "{msg}"
                    );
                    continue;
                }
                assert_eq!(e.code(), "OX_USAGE", "{e}");
                assert_eq!(
                    e.to_string(),
                    format!("usage: image {file}: {why}, at {at}")
                );
                assert!(s.sticky().get().is_none());
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An SVG image as a `Sprite` source is rasterized at device size: the layer's box in output
    /// px times the panel's scale, per source axis through the cutout (`uv`), the `transform` and
    /// the `box_transform`; a mask at the box's device size. A size drawn on the next frame is
    /// reused, the same `Arc`.
    #[test]
    fn an_svg_sprite_source_is_rasterized_at_device_size() {
        let dir = temp_dir("svg-sprite");
        std::fs::write(
            dir.join("i.svg"),
            br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"><rect width="2" height="1" fill="red"/></svg>"#,
        )
        .unwrap();
        let mut s = still(&dir);
        s.configure(
            VIDEO,
            OutputSpec {
                path: dir.join("{frame}.png"),
                transparent: false,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        let shot = PanelTransform {
            scale: 2.0,
            isolated: true,
            ..PanelTransform::IDENTITY
        };
        let sprite = |uv: [f64; 4], transform: [f64; 6], box_transform: [f64; 6]| PacketLayer {
            path: "Sprite[0]".to_owned(),
            input: LayerInput::Sprite {
                src: SourceRef::Asset("asset://i.svg".to_owned()),
                mask: Some(SourceRef::Asset("asset://i.svg".to_owned())),
                uv,
                transform,
                tint: [1.0; 4],
                nearest: false,
                repeat: false,
            },
            box_transform,
            ..solid([0.0, 0.0, 8.0, 4.0], [0.0; 4])
        };
        const ID: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
        let cases = [
            // The box 8 × 4 output px at panel scale 2: 16 × 8 device px; the mask the same.
            (sprite([0.0, 0.0, 1.0, 1.0], ID, ID), vec![(16, 8)]),
            // Half the source across the box: twice the px per source, over the half drawn only;
            // the mask stays the box's.
            (sprite([0.0, 0.0, 0.5, 1.0], ID, ID), vec![(16, 8), (16, 8)]),
            // The box shown at half its size along y (`box_transform` doubles y): half the px.
            (
                sprite([0.0, 0.0, 1.0, 1.0], ID, [1.0, 0.0, 0.0, 2.0, 0.0, 0.0]),
                vec![(16, 4)],
            ),
            // A quarter turn of the cutout inside the box: the source's x runs along device y.
            (
                sprite([0.0, 0.0, 1.0, 1.0], [0.0, 1.0, -1.0, 0.0, 1.0, 0.0], ID),
                vec![(8, 16), (16, 8)],
            ),
        ];
        for (frame, (layer, want)) in cases.into_iter().enumerate() {
            s.submit_packet(frame as u32, vec![shot], vec![], vec![layer])
                .unwrap();
            let mut got: Vec<(u32, u32)> = s.svg_rasters.keys().map(|k| k.size).collect();
            got.sort_unstable();
            let mut want = want;
            want.sort_unstable();
            assert_eq!(got, want, "frame {frame}");
        }
        let layer = sprite([0.0, 0.0, 1.0, 1.0], ID, ID);
        s.submit_packet(4, vec![shot], vec![], vec![layer.clone()])
            .unwrap();
        let first = Arc::clone(s.svg_rasters.values().next().unwrap());
        s.submit_packet(5, vec![shot], vec![], vec![layer]).unwrap();
        assert!(Arc::ptr_eq(&first, s.svg_rasters.values().next().unwrap()));
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The halves test image: red left, blue right, of a 2 × 1 `viewBox`.
    const HALVES: &[u8] = br##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"><rect width="1" height="1" fill="#f00"/><rect x="1" width="1" height="1" fill="#00f"/></svg>"##;

    /// A `Still` session of `w × h` px over `dir`, with a transparent PNG output.
    fn still_of(dir: &Path, w: u32, h: u32) -> Session {
        let mut s = still(dir);
        s.configure(
            VideoSpec {
                width: w,
                height: h,
                fps: 30,
                total_frames: 4,
            },
            OutputSpec {
                path: dir.join("{frame}.png"),
                transparent: true,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        s
    }

    fn halves_sprite(rect: [f64; 4], uv: [f64; 4], box_transform: [f64; 6]) -> PacketLayer {
        PacketLayer {
            path: "Sprite[0]".to_owned(),
            input: LayerInput::Sprite {
                src: SourceRef::Asset("asset://halves.svg".to_owned()),
                mask: None,
                uv,
                transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                tint: [1.0; 4],
                nearest: false,
                repeat: false,
            },
            box_transform,
            ..solid(rect, [0.0; 4])
        }
    }

    /// Under a skew the source's x axis is longer on the device than the box's width across a row
    /// suggests; the raster follows the device length of each source axis, so the red/blue edge,
    /// sampled at px centres, stays at most two px wide in every row (a raster sized by the row
    /// norms of the output → source map spreads it over four).
    #[test]
    fn a_skewed_svg_sprite_keeps_its_edge_sharp() {
        let dir = temp_dir("svg-skew");
        std::fs::write(dir.join("halves.svg"), HALVES).unwrap();
        let mut s = still_of(&dir, 64, 32);
        // n_box.x = n_dst.x + 2 · n_dst.y − 1: the edge (n_box.x = 0.5) slants across the box.
        let skew = [1.0, 0.0, 2.0, 1.0, -1.0, 0.0];
        let layer = halves_sprite([0.0, 0.0, 64.0, 32.0], [0.0, 0.0, 1.0, 1.0], skew);
        s.submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![layer])
            .unwrap();
        let job = s.start_finish();
        job.run().unwrap();
        s.end_finish();
        let rgba = png(&dir.join("0.png"));
        for y in 10..22 {
            let row = &rgba[y * 64 * 4..(y + 1) * 64 * 4];
            let mixed = row
                .as_chunks::<4>()
                .0
                .iter()
                .filter(|p| p[0] > 0 && p[2] > 0)
                .count();
            assert!(mixed <= 2, "row {y}: {mixed} px between red and blue");
            assert!(
                row.as_chunks::<4>().0.contains(&[255, 0, 0, 255]),
                "row {y}: no red"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Under a projective box the raster takes, per source axis, the largest device length over
    /// the visible part (here at its near, left edge, where the box's x shrinks 4× and its y 2×
    /// towards the right; at the bottom left corner the source x axis slants, so 66 px, not 64),
    /// and the whole cutout (no affine cut).
    #[test]
    fn an_svg_sprite_under_perspective_is_rasterized_at_its_nearest_density() {
        let to_dst = [
            [1.0 / 64.0, 0.0, 0.0],
            [0.0, 1.0 / 32.0, 0.0],
            [0.0, 0.0, 1.0],
        ];
        let b = homography(&[1.0, 0.0, 0.0, 1.0, 0.0, 0.0], [-0.5, 0.0, 1.0]);
        let view = SpriteView {
            to_cut: mul3(&b, &to_dst),
            uv: [0.0, 0.0, 1.0, 1.0],
            repeat: false,
            scale: 1.0,
            bounds: [0.0, 0.0, 64.0, 32.0],
            visible: Some([0.0, 0.0, 64.0, 32.0]),
        };
        let plan = raster_plan(&view);
        assert_eq!(plan.size, (66, 32));
        assert_eq!(plan.region, [0.0, 0.0, 1.0, 1.0]);
        // At scale 2 (a panel): twice the px.
        let plan = raster_plan(&SpriteView { scale: 2.0, ..view });
        assert_eq!(plan.size, (132, 64));
    }

    /// A `Sprite` of an SVG image larger than the frame rasterizes only the part the frame shows
    /// (with its margin), on the full cutout's px grid.
    #[test]
    fn an_svg_sprite_rasterizes_only_its_visible_part() {
        let dir = temp_dir("svg-visible");
        std::fs::write(dir.join("halves.svg"), HALVES).unwrap();
        let mut s = still_of(&dir, 64, 32);
        // A 4096 × 2048 box at (−2048, 0): the frame shows the box's x 2048..2112 (the blue half's
        // start) and y 0..32.
        let layer = halves_sprite(
            [-2048.0, 0.0, 4096.0, 2048.0],
            [0.0, 0.0, 1.0, 1.0],
            [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        );
        s.submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![layer])
            .unwrap();
        let key = s.svg_rasters.keys().next().unwrap().clone();
        assert_eq!(key.size, (68, 34));
        let region = key.region.map(f64::from_bits);
        assert_eq!(
            region,
            [2046.0 / 4096.0, 0.0, 2114.0 / 4096.0, 34.0 / 2048.0]
        );
        let job = s.start_finish();
        job.run().unwrap();
        s.end_finish();
        let rgba = png(&dir.join("0.png"));
        assert_eq!(&rgba[..4], [0, 0, 255, 255]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The shared SVG image cycle cases (oxtrope-compositor testdata svg-image-rules.json, also run
    /// by the DOM backend): an `Svg` layer drawing the root file is code 1 naming the cycle, or
    /// draws.
    #[test]
    fn the_shared_svg_image_cycle_cases_hold() {
        let rules: serde_json::Value = serde_json::from_str(include_str!(
            "../../oxtrope-compositor/testdata/svg-image-rules.json"
        ))
        .unwrap();
        for (i, case) in rules["cycles"].as_array().unwrap().iter().enumerate() {
            let dir = temp_dir(&format!("svg-cycle-{i}"));
            for (name, svg) in case["files"].as_object().unwrap() {
                std::fs::write(dir.join(name), svg.as_str().unwrap()).unwrap();
            }
            let root = dir.canonicalize().unwrap();
            let mut s = still_of(&dir, 4, 4);
            let layer = PacketLayer {
                path: "Svg[0]".to_owned(),
                input: LayerInput::Svg {
                    bytes: format!(
                        r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="asset://{}"/></svg>"#,
                        case["root"].as_str().unwrap()
                    )
                    .into_bytes(),
                    size: None,
                },
                ..solid([0.0, 0.0, 4.0, 4.0], [0.0; 4])
            };
            let got = s.submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![layer]);
            match case["cycle"].as_array() {
                None => assert!(got.is_ok(), "case {i}: {got:?}"),
                Some(cycle) => {
                    let e = got.unwrap_err();
                    assert_eq!(e.code(), "OX_SCENE", "case {i}: {e}");
                    let names: Vec<String> = cycle
                        .iter()
                        .map(|n| root.join(n.as_str().unwrap()).display().to_string())
                        .collect();
                    let want = format!(
                        "draws itself through its <image> sources: {}, at Svg[0]",
                        names.join(" → ")
                    );
                    assert!(e.to_string().contains(&want), "case {i}: {e}");
                }
            }
            s.abort();
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// A loader's SVG image is resolved on the JS thread (its nested sources, the session's fonts)
    /// and handed to the decode task, which rasterizes it on the io pool; the pixels are those of a
    /// raster made on the JS thread (the shared bytes test in packages/runtime/test/images.test.ts).
    /// A document error stays the JS thread's, in order.
    #[test]
    fn a_loaders_svg_image_is_rasterized_by_the_decode_task() {
        use crate::io::DecodeSource;
        let dir = temp_dir("svg-loader-task");
        std::fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata/gray.png"),
            dir.join("g.png"),
        )
        .unwrap();
        std::fs::write(
            dir.join("halves.svg"),
            r##"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"><rect width="2" height="1" fill="#f00"/><rect x="2" width="2" height="1" fill="#00f"/><image href="asset://g.png" y="1" width="2" height="1"/></svg>"##,
        )
        .unwrap();
        std::fs::write(
            dir.join("loop.svg"),
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2"><image href="asset://loop.svg" width="1" height="1"/></svg>"#,
        )
        .unwrap();
        let mut s = still(&dir);
        let root = dir.canonicalize().unwrap();
        let job = s.load_svg_image(&DecodeSource::Path(root.join("halves.svg")));
        assert!(matches!(job, Some(DecodeSource::Svg(_))), "{job:?}");
        let failed = s.load_svg_image(&DecodeSource::Path(root.join("loop.svg")));
        assert!(
            matches!(failed, Some(DecodeSource::Failed(_))),
            "{failed:?}"
        );
        assert!(
            s.load_svg_image(&DecodeSource::Path(root.join("g.png")))
                .is_none()
        );
        let io = s.io().unwrap();
        let decoded = io.decode(vec![job.unwrap()]).unwrap();
        let want: Vec<u8> = [
            [255, 0, 0, 255],
            [255, 0, 0, 255],
            [0, 0, 255, 255],
            [0, 0, 255, 255],
            [0, 0, 0, 255],
            [200, 200, 200, 255],
            [0, 0, 0, 0],
            [0, 0, 0, 0],
        ]
        .concat();
        assert_eq!((decoded[0].pixels.width, decoded[0].pixels.height), (4, 2));
        assert_eq!(decoded[0].pixels.to_bytes(), want);
        assert!(decoded[0].path.is_none());
        let e = io.decode(vec![failed.unwrap()]).unwrap_err();
        assert!(e.to_string().contains("draws itself"), "{e}");
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// SVG image files form a DAG resolved once per file (two parents share the one document of
    /// their common child), and nesting past the cap is code 1 naming it.
    #[test]
    fn nested_svg_images_resolve_once_per_file_and_their_depth_is_capped() {
        let dir = temp_dir("svg-dag");
        let file = |name: &str, hrefs: &[&str]| {
            let images: String = hrefs
                .iter()
                .map(|h| format!(r#"<image href="asset://{h}" width="1" height="1"/>"#))
                .collect();
            std::fs::write(
                dir.join(name),
                format!(
                    r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4">{images}</svg>"#
                ),
            )
            .unwrap();
        };
        file("d.svg", &[]);
        file("b.svg", &["d.svg"]);
        file("c.svg", &["d.svg"]);
        file("a.svg", &["b.svg", "c.svg"]);
        for i in 0..=MAX_SVG_DEPTH {
            let next = format!("n{}.svg", i + 1);
            let hrefs: Vec<&str> = if i == MAX_SVG_DEPTH {
                vec![]
            } else {
                vec![&next]
            };
            file(&format!("n{i}.svg"), &hrefs);
        }
        let mut s = still_of(&dir, 4, 4);
        let svg = |href: &str| {
            PacketLayer {
            path: "Svg[0]".to_owned(),
            input: LayerInput::Svg {
                bytes: format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="asset://{href}"/></svg>"#)
                    .into_bytes(),
                size: None,
            },
            ..solid([0.0, 0.0, 4.0, 4.0], [0.0; 4])
        }
        };
        s.submit_packet(
            0,
            vec![PanelTransform::IDENTITY],
            vec![],
            vec![svg("a.svg")],
        )
        .unwrap();
        let root = dir.canonicalize().unwrap();
        let doc = |name: &str| Arc::clone(&s.svg_docs[&root.join(name)]);
        let child = |parent: &SvgDocument, href: &str| match &parent.images[href] {
            SvgImage::Document(d) => Arc::clone(d),
            SvgImage::Pixels(_) => panic!("a document"),
        };
        let (b, c) = (doc("b.svg"), doc("c.svg"));
        assert!(Arc::ptr_eq(
            &child(&b, "asset://d.svg"),
            &child(&c, "asset://d.svg")
        ));
        assert_eq!(s.svg_docs.len(), 4);
        // n1 → … → n16 is 16 deep: it draws, and its documents are cached.
        s.submit_packet(
            1,
            vec![PanelTransform::IDENTITY],
            vec![],
            vec![svg("n1.svg")],
        )
        .unwrap();
        assert_eq!(s.svg_docs[&root.join("n1.svg")].nesting, MAX_SVG_DEPTH);
        // n0 → n1 → … → n16: n0 is one level, so n16 is the 17th (n1 from the cache).
        let e = s
            .submit_packet(
                2,
                vec![PanelTransform::IDENTITY],
                vec![],
                vec![svg("n0.svg")],
            )
            .unwrap_err();
        assert_eq!(e.code(), "OX_SCENE", "{e}");
        assert!(
            e.to_string().contains(&format!(
                "nested more than {MAX_SVG_DEPTH} SVG images deep, at Svg[0]"
            )),
            "{e}"
        );
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An `abort` after `configure` joins the threads and leaves no temporary files.
    #[test]
    fn still_abort_joins_the_threads_and_leaves_no_temporary_files() {
        let dir = temp_dir("abort");
        let mut s = still(&dir);
        s.configure(
            VIDEO,
            OutputSpec {
                path: dir.join("{frame}.png"),
                transparent: false,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        s.submit_packet(
            0,
            vec![PanelTransform::IDENTITY],
            vec![],
            vec![solid([0.0, 0.0, 8.0, 4.0], [1.0, 0.0, 0.0, 1.0])],
        )
        .unwrap();
        s.abort();
        assert_eq!(s.state(), State::Failed);
        let names: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["0.png"], "{names:?}");
        // A call after abort throws the sticky error.
        assert!(matches!(
            s.enter(&[State::Configured], "submit_packet"),
            Err(Refusal::Sticky(_))
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `configure` with a bad output path is `OX_USAGE` and leaves the session in `Created`.
    #[test]
    fn still_configure_refuses_a_bad_output_path() {
        let dir = temp_dir("badpath");
        let mut s = still(&dir);
        let e = s
            .configure(
                VIDEO,
                OutputSpec {
                    path: dir.join("x.jpg"),
                    transparent: false,
                    scale: 1.0,
                    format: OutputFormat::Png,
                },
            )
            .unwrap_err();
        assert_eq!(e.code(), "OX_USAGE");
        assert_eq!(s.state(), State::Created);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An error on a pipeline thread (here the rasterizer refusing `<foreignObject>`, code 1) is the
    /// session's sticky error: `submit_packet` returns it instead of hanging, the threads end, and
    /// `finish` reports the failure without writing the frame.
    #[test]
    fn a_pipeline_thread_error_fails_submit_and_the_threads_join() {
        let dir = temp_dir("thread-error");
        let mut s = still(&dir);
        s.configure(
            VIDEO,
            OutputSpec {
                path: dir.join("{frame}.png"),
                transparent: false,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><foreignObject width="8" height="4"/></svg>"#;
        let layer = PacketLayer {
            input: LayerInput::Svg {
                bytes: svg.to_vec(),
                size: None,
            },
            ..solid([0.0, 0.0, 8.0, 4.0], [0.0; 4])
        };
        let e = s
            .submit_packet(0, vec![PanelTransform::IDENTITY], vec![], vec![layer])
            .unwrap_err();
        assert_eq!(e.exit_code(), 1, "{e}");
        assert!(e.to_string().contains("foreignObject"), "{e}");
        assert_eq!(s.sticky().get().map(PipelineError::exit_code), Some(1));
        // Later calls throw the sticky error; finish joins the threads and reports the failure.
        assert!(matches!(
            s.enter(&[State::Configured], "submit_packet"),
            Err(Refusal::Sticky(_))
        ));
        let job = s.start_finish();
        assert!(job.run().is_none());
        drop(job);
        s.end_finish();
        assert_eq!(s.state(), State::Failed);
        s.abort();
        let names: Vec<_> = std::fs::read_dir(&dir).unwrap().collect();
        assert!(names.is_empty(), "{names:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The image `data:` URL list (`oxtrope-assets/testdata/data-url-images.json`) with its
    /// placeholders expanded, as `packages/2d/test/data/data-url-images.ts` expands it.
    fn data_url_images() -> Vec<(String, serde_json::Value)> {
        let testdata = Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata");
        let json: serde_json::Value = serde_json::from_str(
            &std::fs::read_to_string(testdata.join("data-url-images.json")).unwrap(),
        )
        .unwrap();
        let b64 = |bytes: &[u8]| {
            const A: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            let mut out = String::new();
            for chunk in bytes.chunks(3) {
                let n = chunk.iter().fold(0u32, |n, &b| n << 8 | u32::from(b))
                    << (8 * (3 - chunk.len()));
                for i in 0..4 {
                    out.push(if i <= chunk.len() {
                        A[(n >> (18 - 6 * i) & 63) as usize] as char
                    } else {
                        '='
                    });
                }
            }
            out
        };
        let expand = |url: &str| {
            let mut out = String::new();
            let mut rest = url;
            while let Some(at) = rest.find('{') {
                out.push_str(&rest[..at]);
                let end = at + rest[at..].find('}').unwrap();
                let (kind, name) = rest[at + 1..end].split_once(':').unwrap();
                let bytes = std::fs::read(testdata.join(name)).unwrap();
                let enc = b64(&bytes);
                out.push_str(&match kind {
                    "b64" => enc,
                    "b64sp" => enc
                        .as_bytes()
                        .chunks(4)
                        .map(|c| std::str::from_utf8(c).unwrap())
                        .collect::<Vec<_>>()
                        .join(" "),
                    "b64pct" => enc
                        .replace('+', "%2B")
                        .replace('/', "%2F")
                        .replace('=', "%3D"),
                    "pct" => bytes.iter().map(|b| format!("%{b:02X}")).collect(),
                    _ => panic!("placeholder {kind}"),
                });
                rest = &rest[end + 1..];
            }
            out.push_str(rest);
            out
        };
        json["vectors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| (expand(v["url"].as_str().unwrap()), v.clone()))
            .collect()
    }

    /// An SVG layer of one 4×4 `<image>` (the href escaped as `@oxtrope/2d` `escape` writes it).
    fn image_svg(href: &str) -> PacketLayer {
        let mut esc = String::new();
        for c in href.chars() {
            match c {
                '&' => esc.push_str("&amp;"),
                '<' => esc.push_str("&lt;"),
                '"' => esc.push_str("&quot;"),
                '\t' | '\n' | '\r' => esc.push_str(&format!("&#{};", c as u32)),
                c => esc.push(c),
            }
        }
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="{esc}" width="4" height="4" preserveAspectRatio="none"/></svg>"#
        );
        PacketLayer {
            path: "Svg[0]".to_owned(),
            input: LayerInput::Svg {
                bytes: svg.into_bytes(),
                size: None,
            },
            ..solid([0.0, 0.0, 4.0, 4.0], [0.0; 4])
        }
    }

    /// An SVG `<image href>` with a `data:` URL of the shared list goes through the Fetch data: URL
    /// processor (`oxtrope_assets::data_url`) and the decoder by signature: the frame equals the one
    /// drawn from the file by `asset://`; a URL the processor rejects or a payload the decoder does
    /// not take is code 1 with the layer path; an SVG payload is drawn as an SVG image.
    #[test]
    fn svg_image_data_urls_decode_like_their_files() {
        let dir = temp_dir("data-urls");
        let cfg = AssetsConfig {
            public_dir: Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata"),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let vectors = data_url_images();
        assert!(vectors.len() >= 12);
        let session = |frames: u32| {
            let mut s =
                Session::create(SessionMode::Still, &cfg, vec![], Some("DataUrl".into())).unwrap();
            let video = VideoSpec {
                width: 4,
                height: 4,
                fps: 30,
                total_frames: frames,
            };
            s.configure(
                video,
                OutputSpec {
                    path: dir.join("{frame}.png"),
                    transparent: true,
                    scale: 1.0,
                    format: OutputFormat::Png,
                },
            )
            .unwrap();
            s
        };
        let drawn: Vec<_> = vectors.iter().filter(|(_, v)| v["image"] == "ok").collect();
        let mut s = session(2 * drawn.len() as u32);
        for (i, (url, v)) in drawn.iter().enumerate() {
            let file = format!("asset://{}", v["bytes"].as_str().unwrap());
            for (frame, href) in [(2 * i, url.as_str()), (2 * i + 1, file.as_str())] {
                s.submit_packet(
                    frame as u32,
                    vec![PanelTransform::IDENTITY],
                    vec![],
                    vec![image_svg(href)],
                )
                .unwrap();
            }
        }
        let job = s.start_finish();
        assert_eq!(job.run().unwrap().frames, 2 * drawn.len() as u32);
        s.end_finish();
        for (i, (url, _)) in drawn.iter().enumerate() {
            let (a, b) = (
                png(&dir.join(format!("{}.png", 2 * i))),
                png(&dir.join(format!("{}.png", 2 * i + 1))),
            );
            assert!(a.iter().any(|&x| x != 0), "{url:.60}: nothing drawn");
            assert_eq!(a, b, "{url:.60}");
        }
        for (url, v) in vectors.iter().filter(|(_, v)| v["image"] != "ok") {
            let mut s = session(1);
            let packet = vec![image_svg(url)];
            let drawn = s.submit_packet(0, vec![PanelTransform::IDENTITY], vec![], packet);
            // At an SVG `<image href>`: `imageHref` where it differs from the loaders' `image`.
            let outcome = v.get("imageHref").unwrap_or(&v["image"]);
            if outcome == "svg" {
                assert!(drawn.is_ok(), "{url:.60}: {drawn:?}");
                s.abort();
                continue;
            }
            let e = drawn.unwrap_err();
            let code = if *outcome == 2 {
                "OX_USAGE"
            } else {
                "OX_SCENE"
            };
            assert_eq!(e.code(), code, "{url:.60}: {e}");
            let msg = e.to_string();
            assert!(msg.contains(", at Svg[0]"), "{msg}");
            s.abort();
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An SVG `<image>` `data:` URL drawn on consecutive frames is decoded once (the previous
    /// packet's pixels are reused, the same `Arc`) and draws the same pixels; a payload whose
    /// profile is not converted (unreadable) warns once, recorded by the whole href and named by
    /// the shortened one; a URL no longer drawn is dropped after the next packet.
    #[test]
    fn a_data_url_on_consecutive_frames_is_decoded_once() {
        let dir = temp_dir("data-url-reuse");
        let testdata = Path::new(env!("CARGO_MANIFEST_DIR")).join("../oxtrope-assets/testdata");
        let cfg = AssetsConfig {
            public_dir: testdata.clone(),
            public_dir_optional: false,
            overlays: vec![],
            stores: vec![],
        };
        let mut s =
            Session::create(SessionMode::Still, &cfg, vec![], Some("Reuse".into())).unwrap();
        s.configure(
            VideoSpec {
                width: 4,
                height: 4,
                fps: 30,
                total_frames: 3,
            },
            OutputSpec {
                path: dir.join("{frame}.png"),
                transparent: true,
                scale: 1.0,
                format: OutputFormat::Png,
            },
        )
        .unwrap();
        let bytes = std::fs::read(testdata.join("orient/icc-broken.png")).unwrap();
        let href = format!(
            "data:image/png,{}",
            bytes
                .iter()
                .map(|b| format!("%{b:02X}"))
                .collect::<String>()
        );
        let mut seen = Vec::new();
        for frame in 0..2 {
            s.submit_packet(
                frame,
                vec![PanelTransform::IDENTITY],
                vec![],
                vec![image_svg(&href)],
            )
            .unwrap();
            let SvgImage::Pixels(pixels) = &s.data_images[&href] else {
                panic!("pixels");
            };
            seen.push(Arc::clone(pixels));
        }
        assert!(Arc::ptr_eq(&seen[0], &seen[1]));
        s.submit_packet(
            2,
            vec![PanelTransform::IDENTITY],
            vec![],
            vec![solid([0.0, 0.0, 4.0, 4.0], [0.0; 4])],
        )
        .unwrap();
        assert!(s.data_images.is_empty());
        assert_eq!(png(&dir.join("0.png")), png(&dir.join("1.png")));
        let lines = s.color_warnings();
        assert_eq!(lines.len(), 1, "{lines:?}");
        assert!(
            lines[0].starts_with(&format!(
                "oxtrope: warning: image {:?} has",
                short_address(&href)
            )),
            "{}",
            lines[0]
        );
        s.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
