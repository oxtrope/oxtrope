//! The only crate with `#[napi]`. Thin DTOs and the `RenderSession` binding over
//! `oxtrope_engine::session`.

mod mappings;
mod packet;
mod webgl;

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use napi::bindgen_prelude::{
    ArrayBuffer, AsyncTask, Either, Function, JsObjectValue, JsValue, Null, Object, ObjectFinalize,
    ObjectRef, PromiseRaw, Uint8Array,
};
use napi::threadsafe_function::{ThreadsafeCallContext, ThreadsafeFunctionCallMode};
use napi::{Env, Result, Task};
use napi_derive::napi;
use oxtrope_assets::{AssetsConfig, ImageInfo, ImageTable, StoreConfig, StoreData};
use oxtrope_core::{self as core, PipelineError, StickyError, catch_panic};
use oxtrope_engine::gl::GlOptions;
use oxtrope_engine::io::{DecodeSource, Decoded, IoPool};
use oxtrope_engine::platform::{FramePool, autoreleasepool};
use oxtrope_engine::profile::{Crossing, EngineTimes};
use oxtrope_engine::session::{FinishJob, FinishOutcome, Refusal, Session, State};

use crate::mappings::Mappings;
use crate::packet::{
    FrameLayer, GradeParams, LayerGroup, OutputConfig, OutputSize, PanelTransform,
    StageBeginConfig, StageFrameRef, VideoConfig,
};
use crate::webgl::WebGl2Binding;

/// The `code` of a JS error: `OX_<kind>`.
type Code = &'static str;

/// The JS error of a pipeline error: `code = OX_<kind>`, the message, and for a panic the Rust
/// backtrace as its `cause` (an `Error` whose message is the backtrace; written by `logError` at
/// `--log=verbose`).
fn coded(e: &PipelineError) -> napi::Error<Code> {
    let mut err = napi::Error::new(e.code(), e.to_string());
    if let Some(backtrace) = e.backtrace() {
        err.set_cause(napi::Error::from_reason(backtrace));
    }
    err
}

/// [`coded`] as a JS `Error` object, for promise rejections (`failed()`, `finish()`).
fn js_error(env: &Env, e: &PipelineError) -> napi::Error {
    let build = || -> Result<napi::Error> {
        let mut obj = env.create_error(napi::Error::from_reason(e.to_string()))?;
        obj.set_named_property("code", e.code())?;
        if let Some(backtrace) = e.backtrace() {
            obj.set_named_property(
                "cause",
                env.create_error(napi::Error::from_reason(backtrace))?,
            )?;
        }
        Ok(napi::Error::from(obj.to_unknown()))
    };
    build().unwrap_or_else(|err| err)
}

/// `OXTROPE_DEBUG=1`: `glFinish` and `getError` after every GL call, each error logged, and the
/// stage slots' state checked after every call.
fn debug_mode() -> bool {
    std::env::var_os("OXTROPE_DEBUG").is_some_and(|v| v == "1")
}

/// The directory of this addon: ANGLE's dylibs sit beside it.
fn addon_dir() -> PathBuf {
    oxtrope_gpu::macos::angle::directory_of(addon_dir as *const ()).unwrap_or_default()
}

/// The addon's panic hook: `oxtrope_core::install_panic_hook`, once.
fn install_panic_hook() {
    core::install_panic_hook();
}

/// `catch_unwind` for a call without a session: a panic is `OX_INTERNAL`. The body runs in an
/// autorelease pool.
fn guarded<T>(f: impl FnOnce() -> Result<T, Code>) -> Result<T, Code> {
    guard(f, coded)
}

/// `guarded` over any error type, so it is testable without napi errors (their `Drop` calls into
/// Node, which a test binary does not link).
fn guard<T, E>(
    f: impl FnOnce() -> std::result::Result<T, E>,
    map: impl FnOnce(&PipelineError) -> E,
) -> std::result::Result<T, E> {
    install_panic_hook();
    catch_panic(|| autoreleasepool(f)).unwrap_or_else(|e| Err(map(&e)))
}

/// Engine version. Fields keep their Rust names in JS, as in `oxtrope --version --json` and
/// `inputs.json`.
#[napi(object)]
pub struct EngineVersion {
    pub version: String,
    pub commit: String,
    /// The revision of the ANGLE build the engine ships.
    #[napi(js_name = "angle_revision", ts_type = "string | null")]
    pub angle_revision: Either<String, Null>,
    #[napi(js_name = "abi_hash")]
    pub abi_hash: String,
    /// Target triple + OS version/build + GPU.
    pub platform: String,
}

#[napi]
pub fn version() -> Result<EngineVersion, Code> {
    guarded(|| {
        Ok(EngineVersion {
            version: env!("CARGO_PKG_VERSION").to_owned(),
            commit: env!("OXTROPE_COMMIT").to_owned(),
            angle_revision: Either::A(env!("OXTROPE_ANGLE_REVISION").to_owned()),
            abi_hash: env!("OXTROPE_ABI_HASH").to_owned(),
            platform: oxtrope_engine::platform::description(),
        })
    })
}

/// `--log=error|info|verbose`: `Error` writes only the error line, `Info` (the default) also the
/// engine's warnings, `Verbose` also stacks and diagnostic lines.
#[napi(string_enum)]
pub enum LogLevel {
    Error,
    Info,
    Verbose,
}

impl From<LogLevel> for core::log::Level {
    fn from(level: LogLevel) -> Self {
        match level {
            LogLevel::Error => Self::Error,
            LogLevel::Info => Self::Info,
            LogLevel::Verbose => Self::Verbose,
        }
    }
}

/// Sets the process's log level, once: the CLI calls it after parsing `--log`, before it loads the
/// config; a second call is `OX_USAGE`.
#[napi(js_name = "set_log_level")]
pub fn set_log_level(level: LogLevel) -> Result<(), Code> {
    guarded(|| core::log::set_level(level.into()).map_err(|e| coded(&e)))
}

/// A JS-side engine line (a warning, the error line, a stack), written if the log level lets it
/// through. Never throws for a valid level (an unknown level string is refused by the napi enum
/// conversion before this runs): a log line never fails a render.
#[napi(js_name = "log_line")]
pub fn log_line(level: LogLevel, line: String) {
    let level = level.into();
    let _ = catch_panic(|| core::log::write_line(level, &line));
}

/// For a child process of the `oxtrope` launcher, which gives its pid: once the launcher has ended,
/// also when it had before this call, the process stops as after `SIGTERM`, and 10 s later without
/// cleanup. A native thread waits for it, so JS that never returns does not keep the process alive.
#[napi(js_name = "watch_launcher")]
pub fn watch_launcher(pid: u32) -> Result<(), Code> {
    guarded(|| oxtrope_engine::signals::watch_launcher(pid).map_err(|e| coded(&e)))
}

/// `NoGpu` checks the frames without drawing them: `oxtrope run --gpu=none`.
#[napi(string_enum)]
pub enum SessionMode {
    Video,
    Still,
    NoGpu,
}

impl From<SessionMode> for core::SessionMode {
    fn from(mode: SessionMode) -> Self {
        match mode {
            SessionMode::Video => Self::Video,
            SessionMode::Still => Self::Still,
            SessionMode::NoGpu => Self::NoGpu,
        }
    }
}

#[napi(object)]
pub struct PublicOverride {
    pub prefix: String,
    pub dir: String,
}

#[napi(object)]
pub struct StoreSpec {
    pub name: String,
    pub dir: String,
    #[napi(js_name = "max_bytes")]
    pub max_bytes: f64,
}

/// Optional debugging tools: the files and directories of `--profile`, `--trace`, `--dump-layers`,
/// `--record` and `--gl-trace`. `disable_gpu_timeout` has no effect yet.
#[napi(object)]
pub struct DebugConfig {
    #[napi(js_name = "profile_path")]
    pub profile_path: Option<String>,
    #[napi(js_name = "trace_path")]
    pub trace_path: Option<String>,
    #[napi(js_name = "dump_layers_dir")]
    pub dump_layers_dir: Option<String>,
    #[napi(js_name = "record_dir")]
    pub record_dir: Option<String>,
    #[napi(js_name = "gl_trace_path")]
    pub gl_trace_path: Option<String>,
    #[napi(js_name = "disable_gpu_timeout")]
    pub disable_gpu_timeout: bool,
}

/// Session configuration.
#[napi(object)]
pub struct SessionConfig {
    pub mode: SessionMode,
    /// The one composition this session renders (absent for `compositions`); font warnings name it.
    pub composition: Option<String>,
    #[napi(js_name = "public_dir")]
    pub public_dir: String,
    /// A missing `public_dir` counts as an empty folder; default `false`: it is `OX_USAGE`.
    #[napi(js_name = "public_dir_optional")]
    pub public_dir_optional: Option<bool>,
    #[napi(js_name = "public_overrides")]
    pub public_overrides: Vec<PublicOverride>,
    pub stores: Vec<StoreSpec>,
    #[napi(js_name = "shader_cache_dir")]
    pub shader_cache_dir: Option<String>,
    #[napi(js_name = "font_dirs")]
    pub font_dirs: Vec<String>,
    #[napi(js_name = "render_slots")]
    pub render_slots: u32,
    pub debug: Option<DebugConfig>,
}

impl SessionConfig {
    /// The asset part, checked: `max_bytes` is a whole number of bytes, at least 1 (a `Usage`
    /// error, code 2).
    fn assets(&self) -> std::result::Result<AssetsConfig, PipelineError> {
        let stores = self
            .stores
            .iter()
            .map(|s| {
                let ok = s.max_bytes.is_finite()
                    && s.max_bytes >= 1.0
                    && s.max_bytes.fract() == 0.0
                    && s.max_bytes <= 9_007_199_254_740_991.0;
                if !ok {
                    return Err(PipelineError::usage(format!(
                        "store {:?}: max_bytes {} is not a whole number of bytes >= 1",
                        s.name, s.max_bytes
                    )));
                }
                Ok(StoreConfig {
                    name: s.name.clone(),
                    dir: PathBuf::from(&s.dir),
                    max_bytes: s.max_bytes as u64,
                })
            })
            .collect::<std::result::Result<_, _>>()?;
        Ok(AssetsConfig {
            public_dir: PathBuf::from(&self.public_dir),
            public_dir_optional: self.public_dir_optional.unwrap_or(false),
            overlays: self
                .public_overrides
                .iter()
                .map(|o| (o.prefix.clone(), PathBuf::from(&o.dir)))
                .collect(),
            stores,
        })
    }
}

#[napi(string_enum)]
pub enum MemoryPressure {
    Normal,
    Warn,
    Critical,
}

/// One face a canvas font draws: its file and its index in it.
#[napi(object)]
pub struct ResolvedFace {
    pub path: String,
    pub index: u32,
}

/// A codepoint the first face lacks and the index in `ResolvedFont.faces` of the face that has it.
#[napi(object)]
pub struct FallbackFace {
    pub codepoint: u32,
    pub face: u32,
}

/// One run of a line of `Text` with styled runs (`measure_runs`, `text_line`): its text, its CSS
/// font, its letter spacing in px (default 0) and the variation axes its font sets, a
/// `font-variation-settings` value (default none).
#[napi(object)]
pub struct TextRunDto {
    pub text: String,
    pub css_font: String,
    pub letter_spacing: Option<f64>,
    pub variations: Option<String>,
}

/// The outline paths of a `Text` (`text_paths`): its spans in drawing order.
#[napi(object)]
pub struct TextPathsDto {
    pub spans: Vec<TextPathSpanDto>,
}

/// A span of `TextPathsDto`: its fill (`#rrggbb`) and opacity as the rasterizer parsed them, and its
/// glyphs with an outline in drawing order.
#[napi(object)]
pub struct TextPathSpanDto {
    pub fill: String,
    pub opacity: f64,
    pub glyphs: Vec<TextPathGlyphDto>,
}

/// A glyph of `TextPathSpanDto`: its id in its face, its outline as SVG path data in the text's
/// user space (px, y down), its cluster's UTF-16 range `[start, end)` in the text of its
/// `<text>`'s first chunk and its origin on the baseline (`x`, `y`, user space px).
#[napi(object)]
pub struct TextPathGlyphDto {
    pub id: u32,
    pub d: String,
    pub start: u32,
    pub end: u32,
    pub x: f64,
    pub y: f64,
}

/// `font_metrics`: a font's ascent and descent in px, above and below the baseline.
#[napi(object)]
pub struct FontMetricsDto {
    pub ascent: f64,
    pub descent: f64,
}

/// A glyph of a cluster (`text_line`): its id in its face and its origin in px from the line's
/// visual start on the baseline (y down).
#[napi(object)]
pub struct TextGlyphDto {
    pub id: u32,
    pub x: f64,
    pub y: f64,
}

/// A cluster of a line (`text_line`): its UTF-16 range in the joined runs, its left edge and
/// advance in px from the line's visual start, its direction and its glyphs.
#[napi(object)]
pub struct TextClusterDto {
    pub start: u32,
    pub end: u32,
    pub x: f64,
    pub advance: f64,
    pub rtl: bool,
    pub glyphs: Vec<TextGlyphDto>,
}

/// `text_line`: a line of runs laid out as drawn: its advance width and its clusters in logical
/// order.
#[napi(object)]
pub struct TextLineDto {
    pub width: f64,
    pub clusters: Vec<TextClusterDto>,
}

/// The canvas text state members the layout takes (`canvas_text`): letter and word spacing in px
/// (default 0), kerning (`fontKerning` other than `none`, default `true`), small caps
/// (`fontVariantCaps: small-caps`, default `false`) and a right-to-left bidi paragraph level
/// (`direction: rtl`, default `false`).
#[napi(object)]
pub struct TextStateDto {
    pub letter_spacing: Option<f64>,
    pub word_spacing: Option<f64>,
    pub kerning: Option<bool>,
    pub small_caps: Option<bool>,
    pub rtl: Option<bool>,
}

/// A glyph of canvas text (`canvas_text`): its face (an index into `faces`), its id, its origin in
/// px from the text's left edge on the alphabetic baseline (y down), its outline's id in the
/// session's outline table (-1 for a glyph with nothing to draw) and whether it is a colour glyph
/// (COLR, an `SVG ` document or a PNG bitmap), whose entry carries its picture.
#[napi(object)]
pub struct CanvasGlyphDto {
    pub face: u32,
    pub id: u32,
    pub x: f64,
    pub y: f64,
    pub outline: i32,
    pub color: bool,
}

/// A cluster of canvas text (`canvas_text`), as `text_line`'s.
#[napi(object)]
pub struct CanvasClusterDto {
    pub start: u32,
    pub end: u32,
    pub x: f64,
    pub advance: f64,
    pub rtl: bool,
    pub glyphs: Vec<CanvasGlyphDto>,
}

/// A face of canvas text (`canvas_text`): its file and index, and its scale in px per font unit (a
/// glyph's outline is drawn by `translate(x, y) scale(scale, -scale)`).
#[napi(object)]
pub struct CanvasFaceDto {
    pub path: String,
    pub index: u32,
    pub scale: f64,
}

/// The WHATWG `TextMetrics` values of canvas text (`canvas_text`) at `textBaseline = "alphabetic"`
/// with the alignment point at the text's left edge, in CSS px.
#[napi(object)]
pub struct TextMetricsDto {
    pub width: f64,
    pub actual_bounding_box_left: f64,
    pub actual_bounding_box_right: f64,
    pub actual_bounding_box_ascent: f64,
    pub actual_bounding_box_descent: f64,
    pub font_bounding_box_ascent: f64,
    pub font_bounding_box_descent: f64,
    pub em_height_ascent: f64,
    pub em_height_descent: f64,
    pub hanging_baseline: f64,
    pub alphabetic_baseline: f64,
    pub ideographic_baseline: f64,
}

/// `canvas_text`: a text in one CSS font laid out by the rasterizer's text layout.
#[napi(object)]
pub struct CanvasTextDto {
    pub width: f64,
    pub clusters: Vec<CanvasClusterDto>,
    pub faces: Vec<CanvasFaceDto>,
    /// The outline table's generation the glyphs' outline ids belong to.
    pub generation: f64,
    /// The outlines whose ids are new in `generation`, each sent once per generation.
    pub outlines: Vec<CanvasOutlineDto>,
    pub metrics: TextMetricsDto,
}

/// A glyph outline of canvas text (`canvas_text`): its id and its SVG path data in font units, y
/// up; a colour glyph's entry has no path data and `color` set: its picture comes from
/// `canvas_picture` at its first draw.
#[napi(object)]
pub struct CanvasOutlineDto {
    pub id: u32,
    pub d: String,
    pub color: bool,
}

/// A colour glyph as canvas calls, in the glyph's space (font units, y down, origin at the glyph's
/// origin): its ops in order, its images, the bounds of what it paints (`[x0, y0, x1, y1]`) and,
/// when the mapping lacks something it uses, the refusal (code 2 at a draw; `ops` empty then).
#[napi(object)]
pub struct CanvasColorDto {
    pub ops: Vec<CanvasPaintOpDto>,
    pub images: Vec<CanvasImageDto>,
    pub bounds: Option<Vec<f64>>,
    pub refusal: Option<String>,
}

/// One canvas call of a colour glyph: `op` is `begin` (clips, then a layer when `layer`, until the
/// matching `end`, composited there with `opacity` and `blend`), `end`, `fill`, `stroke` or `image`;
/// `transform` (`[a, b, c, d, e, f]`) maps the op's space to the glyph's.
#[napi(object)]
pub struct CanvasPaintOpDto {
    pub op: String,
    pub transform: Option<Vec<f64>>,
    pub d: Option<String>,
    pub evenodd: Option<bool>,
    pub paint: Option<CanvasPaintDto>,
    pub layer: Option<bool>,
    pub opacity: Option<f64>,
    pub blend: Option<String>,
    pub clips: Option<Vec<CanvasClipDto>>,
    pub bounds: Option<Vec<f64>>,
    pub width: Option<f64>,
    pub cap: Option<String>,
    pub join: Option<String>,
    pub miter_limit: Option<f64>,
    pub dash: Option<Vec<f64>>,
    pub dash_offset: Option<f64>,
    pub index: Option<u32>,
    pub smooth: Option<bool>,
}

/// A clip shape of a colour glyph's `begin`.
#[napi(object)]
pub struct CanvasClipDto {
    pub d: String,
    pub evenodd: bool,
    pub transform: Vec<f64>,
}

/// A colour glyph's paint: `kind` `color` (a CSS colour), `linear`, `radial` or `conic` (the
/// arguments of `createLinearGradient`, `createRadialGradient` or `createConicGradient` in `p`, and
/// the stops, unrolled where the gradient repeats, reflects or is a partial turn).
#[napi(object)]
pub struct CanvasPaintDto {
    pub kind: String,
    pub color: Option<String>,
    pub p: Option<Vec<f64>>,
    pub stops: Option<Vec<CanvasStopDto>>,
}

/// A gradient stop: its offset and its CSS colour.
#[napi(object)]
pub struct CanvasStopDto {
    pub offset: f64,
    pub color: String,
}

/// A colour glyph's image: straight RGBA rows.
#[napi(object)]
pub struct CanvasImageDto {
    pub width: u32,
    pub height: u32,
    pub rgba: Uint8Array,
}

/// A straight 8-bit colour as CSS (`rgba(r, g, b, a)`, `a` the byte over 255, which reads back as
/// the same byte).
fn css_rgba(c: [u8; 4]) -> String {
    format!(
        "rgba({}, {}, {}, {})",
        c[0],
        c[1],
        c[2],
        f64::from(c[3]) / 255.0
    )
}

fn paint_dto(p: &oxtrope_engine::session::PicturePaint) -> CanvasPaintDto {
    use oxtrope_engine::session::PicturePaint as P;
    let stops = |s: &[(f32, [u8; 4])]| {
        Some(
            s.iter()
                .map(|(o, c)| CanvasStopDto {
                    offset: f64::from(*o),
                    color: css_rgba(*c),
                })
                .collect(),
        )
    };
    let f = |v: &[f32]| Some(v.iter().map(|x| f64::from(*x)).collect());
    match p {
        P::Color(c) => CanvasPaintDto {
            kind: "color".into(),
            color: Some(css_rgba(*c)),
            p: None,
            stops: None,
        },
        P::Linear { p, stops: s } => CanvasPaintDto {
            kind: "linear".into(),
            color: None,
            p: f(p),
            stops: stops(s),
        },
        P::Radial { p, stops: s } => CanvasPaintDto {
            kind: "radial".into(),
            color: None,
            p: f(p),
            stops: stops(s),
        },
        P::Conic { p, stops: s } => CanvasPaintDto {
            kind: "conic".into(),
            color: None,
            p: f(p),
            stops: stops(s),
        },
    }
}

fn color_dto(pic: &oxtrope_engine::session::Picture) -> CanvasColorDto {
    use oxtrope_engine::session::PictureOp as O;
    let f = |v: &[f32]| Some(v.iter().map(|x| f64::from(*x)).collect::<Vec<f64>>());
    let blank = |op: &str| CanvasPaintOpDto {
        op: op.into(),
        transform: None,
        d: None,
        evenodd: None,
        paint: None,
        layer: None,
        opacity: None,
        blend: None,
        clips: None,
        bounds: None,
        width: None,
        cap: None,
        join: None,
        miter_limit: None,
        dash: None,
        dash_offset: None,
        index: None,
        smooth: None,
    };
    CanvasColorDto {
        ops: pic
            .ops
            .iter()
            .map(|o| match o {
                O::Begin {
                    layer,
                    opacity,
                    blend,
                    clips,
                    bounds,
                } => CanvasPaintOpDto {
                    layer: Some(*layer),
                    opacity: Some(f64::from(*opacity)),
                    blend: Some((*blend).into()),
                    clips: Some(
                        clips
                            .iter()
                            .map(|c| CanvasClipDto {
                                d: c.d.clone(),
                                evenodd: c.evenodd,
                                transform: c.transform.iter().map(|x| f64::from(*x)).collect(),
                            })
                            .collect(),
                    ),
                    bounds: bounds.as_ref().and_then(|b| f(b)),
                    ..blank("begin")
                },
                O::End => blank("end"),
                O::Fill {
                    d,
                    evenodd,
                    transform,
                    paint,
                } => CanvasPaintOpDto {
                    transform: f(transform),
                    d: Some(d.clone()),
                    evenodd: Some(*evenodd),
                    paint: Some(paint_dto(paint)),
                    ..blank("fill")
                },
                O::Stroke {
                    d,
                    transform,
                    paint,
                    width,
                    cap,
                    join,
                    miter_limit,
                    dash,
                    dash_offset,
                } => CanvasPaintOpDto {
                    transform: f(transform),
                    d: Some(d.clone()),
                    paint: Some(paint_dto(paint)),
                    width: Some(f64::from(*width)),
                    cap: Some((*cap).into()),
                    join: Some((*join).into()),
                    miter_limit: Some(f64::from(*miter_limit)),
                    dash: f(dash),
                    dash_offset: Some(f64::from(*dash_offset)),
                    ..blank("stroke")
                },
                O::Image {
                    index,
                    transform,
                    smooth,
                } => CanvasPaintOpDto {
                    transform: f(transform),
                    index: Some(*index),
                    smooth: Some(*smooth),
                    ..blank("image")
                },
            })
            .collect(),
        images: pic
            .images
            .iter()
            .map(|i| CanvasImageDto {
                width: i.width,
                height: i.height,
                rgba: Uint8Array::from(i.rgba.clone()),
            })
            .collect(),
        bounds: pic.bounds.as_ref().and_then(|b| f(b)),
        refusal: pic.refusal.clone(),
    }
}

/// `resolve_font`: a `ctx.font` value resolved by the native font library for one text.
#[napi(object)]
pub struct ResolvedFont {
    /// `false`: not a CSS `font` value (a canvas keeps its font); the other fields are empty.
    pub valid: bool,
    /// Oxtrope's serialization of the value, what the canvas `font` getter returns; empty when not
    /// valid.
    pub serialized: String,
    /// `normal` | `italic` | `oblique`.
    pub style: String,
    /// The first face's clamped weight.
    pub weight: f64,
    /// The size in px.
    pub size: f64,
    /// A face is drawn as its `ital` axis instance (`'ital' 1`).
    pub ital: bool,
    /// The first face is drawn as the oblique instance of its `slnt` axis (`'slnt' <value>`);
    /// `null` otherwise.
    #[napi(ts_type = "number | null")]
    pub slnt: Either<f64, Null>,
    /// The first face's OS/2 `sxHeight` and `sCapHeight` in px (the CSS `ex` and `cap` units of the
    /// canvas spacing styles); `null` for a face without them.
    #[napi(js_name = "xHeight", ts_type = "number | null")]
    pub x_height: Either<f64, Null>,
    #[napi(js_name = "capHeight", ts_type = "number | null")]
    pub cap_height: Either<f64, Null>,
    /// The faces in fallback order: the chain's, then the fallback list's.
    pub faces: Vec<ResolvedFace>,
    pub fallback: Vec<FallbackFace>,
}

/// `MemorySnapshot` for JS: u64 bytes as f64.
#[napi(object)]
pub struct MemorySnapshotDto {
    pub footprint: f64,
    pub free: f64,
    #[napi(js_name = "gpu_allocated")]
    pub gpu_allocated: f64,
    #[napi(js_name = "gpu_budget")]
    pub gpu_budget: f64,
    pub pressure: MemoryPressure,
}

impl From<core::MemorySnapshot> for MemorySnapshotDto {
    fn from(s: core::MemorySnapshot) -> Self {
        Self {
            footprint: s.footprint as f64,
            free: s.free as f64,
            gpu_allocated: s.gpu_allocated as f64,
            gpu_budget: s.gpu_budget as f64,
            pressure: match s.pressure {
                core::MemoryPressure::Normal => MemoryPressure::Normal,
                core::MemoryPressure::Warn => MemoryPressure::Warn,
                core::MemoryPressure::Critical => MemoryPressure::Critical,
            },
        }
    }
}

#[napi(object)]
pub struct EncodeStatsDto {
    pub frames: u32,
    pub bytes: f64,
    #[napi(js_name = "encode_ms_p50")]
    pub encode_ms_p50: f64,
}

/// A face file the render resolved (`FinishReport.fonts`).
#[napi(object)]
pub struct FontFileDto {
    pub path: String,
    /// `"<head.fontRevision> sha256:<hash of the file>"`.
    pub version: String,
}

#[napi(object)]
pub struct FinishReport {
    pub frames: u32,
    pub output: String,
    pub encode: Option<EncodeStatsDto>,
    #[napi(js_name = "peak_footprint_mb")]
    pub peak_footprint_mb: f64,
    pub fonts: Vec<FontFileDto>,
}

impl From<FinishOutcome> for FinishReport {
    fn from(o: FinishOutcome) -> Self {
        Self {
            frames: o.frames,
            output: o.output,
            encode: o.encode.map(|e| EncodeStatsDto {
                frames: e.frames,
                bytes: e.bytes as f64,
                encode_ms_p50: e.encode_ms_p50,
            }),
            peak_footprint_mb: o.peak_footprint as f64 / f64::from(1u32 << 20),
            fonts: o
                .fonts
                .into_iter()
                .map(|f| FontFileDto {
                    path: f.path.to_string_lossy().into_owned(),
                    version: f.version,
                })
                .collect(),
        }
    }
}

/// The pixel format of a decoded image.
#[napi(string_enum)]
pub enum DecodedFormat {
    Rgba8,
}

/// A decoded image in the session's image table; the pixels stay in Rust.
#[napi(object)]
pub struct NativeImageHandle {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    pub format: DecodedFormat,
}

impl From<ImageInfo> for NativeImageHandle {
    fn from(info: ImageInfo) -> Self {
        Self {
            id: info.id,
            width: info.width,
            height: info.height,
            format: match info.format {
                oxtrope_assets::DecodedFormat::Rgba8 => DecodedFormat::Rgba8,
            },
        }
    }
}

/// The image table is only used on the JS thread; a poisoned lock still holds a valid table.
fn table(images: &Mutex<ImageTable>) -> std::sync::MutexGuard<'_, ImageTable> {
    images.lock().unwrap_or_else(|e| e.into_inner())
}

struct SessionInner {
    /// The JS/GL thread's pool of the frame: pushed by the first `gl()`, drained at each
    /// `submit_packet`, popped by `finish`/`abort`. Before `session`, so a dropped session pops it
    /// before its teardown; every push and pop runs outside the call's own pool
    /// (`RenderSession::frame_pool`).
    frame_pool: Option<FramePool>,
    session: Session,
    /// The one `failed()` promise of the session.
    failed: Option<ObjectRef<false>>,
    /// `mmap` buffers given to JS by `store_get`.
    mappings: Mappings,
    /// Where `gl()` finds ANGLE, its program cache and `--gl-trace`.
    gl_options: GlOptions,
}

thread_local! {
    /// Finishing sessions of the JS thread by id, from `finish()` until `FinishTask::finally`: a
    /// collected JS object does not drop (and abort) a finishing session.
    static SESSIONS: RefCell<HashMap<u64, Rc<RefCell<SessionInner>>>> = RefCell::new(HashMap::new());
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn refused(r: Refusal<'_>) -> napi::Error<Code> {
    match r {
        Refusal::Sticky(e) => coded(e),
        Refusal::Usage(e) => coded(&e),
    }
}

/// What [`RenderSession::frame_pool`] does.
#[derive(Clone, Copy)]
enum PoolOp {
    Push,
    Drain,
    Pop,
}

/// States where calls other than `finish`, `abort` and `failed` run.
const ACTIVE: &[State] = &[State::Created, State::Configured];

/// Every method takes `&self`: napi-rs keeps a `&mut self` borrowed until a task of the object
/// (`read_asset`, `finish`) settles, so it would refuse other calls with `InvalidArg`; the state
/// lives in a `RefCell`.
#[napi(custom_finalize)]
pub struct RenderSession {
    id: u64,
    inner: Rc<RefCell<SessionInner>>,
}

impl RenderSession {
    /// The frame pool before or after a call, never inside one: the call's own pool is pushed after
    /// it, and popping the frame pool pops every pool above it. `Push` opens it if none is open,
    /// `Drain` releases the frame's objects and opens the next frame's pool, `Pop` ends it.
    fn frame_pool(&self, op: PoolOp) {
        let Ok(mut inner) = self.inner.try_borrow_mut() else {
            return;
        };
        let pool = &mut inner.frame_pool;
        // A panic here leaves the pool as it is (the session's teardown pops it).
        let _ = catch_panic(|| match (op, pool.as_mut()) {
            (PoolOp::Push, None) => *pool = Some(FramePool::push()),
            (PoolOp::Drain, Some(p)) => p.drain(),
            (PoolOp::Pop, Some(_)) => *pool = None,
            _ => {}
        });
    }

    /// A native call of the session, timed as a `NativeOther` crossing under `--profile`.
    fn call<T>(&self, f: impl FnOnce(&mut SessionInner) -> Result<T, Code>) -> Result<T, Code> {
        self.call_as(Crossing::NativeOther, f)
    }

    /// A native call of the session timed as a crossing of `part` under `--profile`.
    fn call_as<T>(
        &self,
        part: Crossing,
        f: impl FnOnce(&mut SessionInner) -> Result<T, Code>,
    ) -> Result<T, Code> {
        crossing(&self.inner, part, || self.untimed(f))
    }

    /// Runs a call with `catch_unwind`: a panic is sticky `Internal` and the session `Failed`. Not
    /// an engine timer crossing: the calls outside a frame's JS (`configure`, `finish`, `abort`),
    /// `submit_packet`, which ends the frame's `js_ms`, and the profile's own calls
    /// (`memory_snapshot`, `note_engine_js`) use it directly.
    fn untimed<T>(&self, f: impl FnOnce(&mut SessionInner) -> Result<T, Code>) -> Result<T, Code> {
        install_panic_hook();
        match catch_panic(|| autoreleasepool(|| f(&mut self.inner.borrow_mut()))) {
            Ok(result) => result,
            Err(e) => {
                let err = coded(&e);
                if let Ok(mut inner) = self.inner.try_borrow_mut() {
                    inner.session.fail(e);
                }
                Err(err)
            }
        }
    }

    /// A stage call (`gl`, `begin_stage`, `end_stage`, `destroy_stage`): `call`, timed as a `Stage`
    /// crossing under `--profile`.
    fn stage_call<T>(
        &self,
        f: impl FnOnce(&mut SessionInner) -> Result<T, Code>,
    ) -> Result<T, Code> {
        self.call_as(Crossing::Stage, f)
    }
}

/// One crossing into the engine during a frame's JS, timed under `--profile` into its part: one
/// monotonic clock read before and one after, no allocation. Without `--profile` it costs one
/// `RefCell` borrow check. A crossing inside another one (none today: no JS runs inside a native
/// call) is the outer one's time, so the parts are disjoint.
pub(crate) fn crossing<T>(
    inner: &RefCell<SessionInner>,
    part: Crossing,
    f: impl FnOnce() -> T,
) -> T {
    if IN_CROSSING.get() || !inner.try_borrow().is_ok_and(|i| i.session.engine_timing()) {
        return f();
    }
    IN_CROSSING.set(true);
    let start = Instant::now();
    // Reset on unwind too (a panic is caught inside `f`, but stay safe).
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) {
            IN_CROSSING.set(false);
        }
    }
    let reset = Reset;
    let r = f();
    let ms = start.elapsed().as_secs_f64() * 1e3;
    drop(reset);
    count(inner, |t| t.add(part, ms));
    r
}

thread_local! {
    /// Whether a timed crossing is running on this (the JS) thread.
    static IN_CROSSING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// `f` on the frame's engine timers under `--profile` (a count: programs, pixels).
pub(crate) fn count(inner: &RefCell<SessionInner>, f: impl FnOnce(&mut EngineTimes)) {
    if let Ok(mut i) = inner.try_borrow_mut()
        && let Some(t) = i.session.engine_times()
    {
        f(t);
    }
}

#[napi]
impl RenderSession {
    #[napi(factory)]
    pub fn create(cfg: SessionConfig) -> Result<Self, Code> {
        guarded(|| {
            let assets = cfg.assets().map_err(|e| coded(&e))?;
            let font_dirs = cfg.font_dirs.iter().map(PathBuf::from).collect();
            let mut session = Session::create(cfg.mode.into(), &assets, font_dirs, cfg.composition)
                .map_err(|e| coded(&e))?;
            session.set_dump_layers(
                cfg.debug
                    .as_ref()
                    .and_then(|d| d.dump_layers_dir.as_ref())
                    .map(PathBuf::from),
            );
            // `--profile` and `renderSlots`.
            session.set_profile(
                cfg.debug
                    .as_ref()
                    .and_then(|d| d.profile_path.as_ref())
                    .map(PathBuf::from),
            );
            // `--trace` and `--record`.
            session.set_trace(
                cfg.debug
                    .as_ref()
                    .and_then(|d| d.trace_path.as_ref())
                    .map(PathBuf::from),
            );
            session.set_record(
                cfg.debug
                    .as_ref()
                    .and_then(|d| d.record_dir.as_ref())
                    .map(PathBuf::from),
            );
            session.set_render_lock(cfg.render_slots, None);
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let gl_options = GlOptions {
                angle_dir: addon_dir(),
                shader_cache_dir: cfg.shader_cache_dir.as_ref().map(PathBuf::from),
                gl_trace: cfg
                    .debug
                    .as_ref()
                    .and_then(|d| d.gl_trace_path.as_ref())
                    .map(PathBuf::from),
                debug: debug_mode(),
            };
            let inner = Rc::new(RefCell::new(SessionInner {
                frame_pool: None,
                session,
                failed: None,
                mappings: Mappings::default(),
                gl_options,
            }));
            Ok(Self { id, inner })
        })
    }

    /// `OX_USAGE` when `--dump-layers` or `--record` would write one of `frames` into a folder that is not
    /// empty and that an earlier run of the same tool did not make; changes nothing. Before `configure`.
    #[napi(js_name = "check_frame_dirs")]
    pub fn check_frame_dirs(&self, frames: Vec<u32>) -> Result<(), Code> {
        self.untimed(|inner| {
            inner
                .session
                .enter(&[State::Created], "check_frame_dirs")
                .map_err(refused)?;
            inner
                .session
                .check_frame_dirs(&frames)
                .map_err(|e| coded(&e))
        })
    }

    /// The output and the pipeline threads; a GPU session in `Created` only. Returns the output
    /// size, which the 2D layers are drawn for.
    #[napi]
    pub fn configure(&self, video: VideoConfig, out: OutputConfig) -> Result<OutputSize, Code> {
        self.untimed(|inner| {
            inner
                .session
                .enter(&[State::Created], "configure")
                .map_err(refused)?;
            if inner.session.mode() == core::SessionMode::NoGpu {
                return Err(coded(&PipelineError::usage("configure in a NoGpu session")));
            }
            let out = out.try_into().map_err(|e| coded(&e))?;
            let (width, height) = inner
                .session
                .configure(video.into(), out)
                .map_err(|e| coded(&e))?;
            // The engine timers start with the first frame's `js_ms`: the calls before `configure`
            // (`registerFont` during module evaluation) are not frame 0's.
            if let Some(t) = inner.session.engine_times() {
                *t = EngineTimes::default();
            }
            Ok(OutputSize { width, height })
        })
    }

    /// The session's WebGL2 binding: the context is made at the first call (lazy GPU
    /// initialization); a GPU session in `Configured` only. ANGLE that is not the recorded build, a
    /// missing extension or another Metal device is `OX_GPU` (code 3).
    #[napi]
    pub fn gl(&self) -> Result<WebGl2Binding, Code> {
        let binding = self.stage_call(|inner| {
            inner
                .session
                .enter(&[State::Configured], "gl")
                .map_err(refused)?;
            let opts = inner.gl_options.clone();
            inner.session.gl(&opts).map_err(|e| coded(&e))?;
            Ok(WebGl2Binding {
                inner: Rc::clone(&self.inner),
            })
        })?;
        // The binding's calls autorelease into the frame pool from here on.
        self.frame_pool(PoolOp::Push);
        Ok(binding)
    }

    /// `begin_stage`: the stage's slot becomes the default framebuffer of the session's context,
    /// made here if `gl()` has not run; `Configured` only.
    #[napi(js_name = "begin_stage")]
    pub fn begin_stage(&self, cfg: StageBeginConfig) -> Result<(), Code> {
        self.stage_call(|inner| {
            inner
                .session
                .enter(&[State::Configured], "begin_stage")
                .map_err(refused)?;
            let opts = inner.gl_options.clone();
            inner
                .session
                .begin_stage(&opts, &cfg.into())
                .map_err(|e| coded(&e))
        })
    }

    /// `end_stage`: this frame's `StageFrameRef` of the stage; a grade out of range is `OX_SCENE`.
    #[napi(js_name = "end_stage")]
    pub fn end_stage(
        &self,
        stage_id: u32,
        grade: Option<GradeParams>,
    ) -> Result<StageFrameRef, Code> {
        self.stage_call(|inner| {
            inner
                .session
                .enter(&[State::Configured], "end_stage")
                .map_err(refused)?;
            let grade = grade
                .map(core::GradeParams::try_from)
                .transpose()
                .map_err(|e| coded(&e))?;
            let (stage_id, seq) = inner
                .session
                .end_stage(stage_id, grade.as_ref())
                .map_err(|e| coded(&e))?;
            Ok(StageFrameRef {
                stage_id,
                seq: seq as f64,
            })
        })
    }

    /// `destroy_stage`: called by the loop when a stage leaves the tree.
    #[napi(js_name = "destroy_stage")]
    pub fn destroy_stage(&self, stage_id: u32) -> Result<(), Code> {
        self.stage_call(|inner| {
            inner
                .session
                .enter(&[State::Configured], "destroy_stage")
                .map_err(refused)?;
            inner.session.destroy_stage(stage_id).map_err(|e| coded(&e))
        })
    }

    /// One frame: the shots, the isolated-opacity groups and the layers in Z order. The SVG bytes
    /// are copied before it returns; `Still` returns once the frame's PNG is written, `Video` once
    /// the frame is in the pipeline's channel; `NoGpu` (in `Created`) validates the packet and
    /// drops it.
    #[napi(js_name = "submit_packet")]
    pub fn submit_packet(
        &self,
        frame_idx: u32,
        shots: Vec<PanelTransform>,
        groups: Vec<LayerGroup>,
        layers: Vec<FrameLayer>,
    ) -> Result<(), Code> {
        // The frame's WebGL calls are done; their autoreleased objects go here. Inside the frame's
        // `js_ms` (it ends in `session.submit_packet`): a `Stage` crossing.
        crossing(&self.inner, Crossing::Stage, || {
            self.frame_pool(PoolOp::Drain);
        });
        self.untimed(|inner| {
            let allowed = if inner.session.mode() == core::SessionMode::NoGpu {
                [State::Created]
            } else {
                [State::Configured]
            };
            inner
                .session
                .enter(&allowed, "submit_packet")
                .map_err(refused)?;
            let layers = layers
                .into_iter()
                .enumerate()
                .map(|(i, l)| l.into_packet(i))
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|e| coded(&e))?;
            let shots = shots
                .into_iter()
                .enumerate()
                .map(|(i, s)| s.into_panel(i))
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|e| coded(&e))?;
            let groups = groups
                .into_iter()
                .enumerate()
                .map(|(i, g)| g.into_group(i))
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|e| coded(&e))?;
            inner
                .session
                .submit_packet(frame_idx, shots, groups, layers)
                .map_err(|e| coded(&e))
        })
    }

    /// A canvas as a `Sprite` source: its RGBA8 pixels, copied; in `NoGpu` its size with an empty
    /// `rgba`.
    #[napi(js_name = "upload_canvas_rgba")]
    pub fn upload_canvas_rgba(
        &self,
        handle_id: u32,
        w: u32,
        h: u32,
        rgba: Uint8Array,
    ) -> Result<(), Code> {
        self.call_as(Crossing::Sprite, |inner| {
            inner
                .session
                .enter(ACTIVE, "upload_canvas_rgba")
                .map_err(refused)?;
            inner
                .session
                .upload_canvas(handle_id, w, h, rgba.to_vec())
                .map_err(|e| coded(&e))
        })
    }

    /// Drops a canvas handle's pixels; called by the `FinalizationRegistry`. Idempotent, allowed in
    /// any state (also after finish/abort), never throws.
    #[napi(js_name = "release_canvas")]
    pub fn release_canvas(&self, handle_id: u32) {
        let result = self.call_as(Crossing::Sprite, |inner| {
            inner.session.release_canvas(handle_id);
            Ok(())
        });
        if let Err(e) = result {
            core::log::info(&format!("oxtrope: release_canvas: {}", e.reason));
        }
    }

    /// The memory use now, in bytes. `v8_heap_bytes` is noted for `--profile`.
    #[napi(js_name = "memory_snapshot")]
    pub fn memory_snapshot(&self, v8_heap_bytes: f64) -> Result<MemorySnapshotDto, Code> {
        self.untimed(|inner| {
            inner
                .session
                .enter(ACTIVE, "memory_snapshot")
                .map_err(refused)?;
            // The profile lines repeat the last value.
            inner.session.note_v8_heap(v8_heap_bytes);
            let snapshot = inner.session.memory_snapshot().map_err(|e| coded(&e))?;
            Ok(snapshot.into())
        })
    }

    /// The engine timers the JS layer measured since the last packet, outside the binding's
    /// crossings: the canvas readback of uploads, the Canvas 2D shim's `drawImage` and the readback
    /// of `Sprite` canvases, ms. Called before each packet of a run with `--profile`; nothing
    /// without it.
    #[napi(js_name = "note_engine_js")]
    pub fn note_engine_js(
        &self,
        readback_ms: f64,
        draw_image_ms: f64,
        sprite_read_ms: f64,
    ) -> Result<(), Code> {
        self.untimed(|inner| {
            inner
                .session
                .enter(ACTIVE, "note_engine_js")
                .map_err(refused)?;
            if let Some(t) = inner.session.engine_times() {
                t.note_js(readback_ms, draw_image_ms, sprite_read_ms);
            }
            Ok(())
        })
    }

    /// `registerFont` into the rasterizer's `fontdb`; `weight` is the `registerFont` descriptor
    /// (`"N"` | `"N M"`). Before the first frame: not after `configure` nor after the first `NoGpu`
    /// packet (one message, from the engine).
    #[napi(js_name = "register_font")]
    pub fn register_font(&self, family: String, path: String, weight: String) -> Result<(), Code> {
        self.call_as(Crossing::Text, |inner| {
            inner
                .session
                .enter(ACTIVE, "register_font")
                .map_err(refused)?;
            inner
                .session
                .register_font(&family, std::path::Path::new(&path), &weight)
                .map_err(|e| coded(&e))
        })
    }

    /// Resolves `css_font` for canvas `text` through the session's font library; font issues go to
    /// the composition's warnings with `call_site`.
    #[napi(js_name = "resolve_font")]
    pub fn resolve_font(
        &self,
        css_font: String,
        text: String,
        call_site: String,
    ) -> Result<ResolvedFont, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner
                .session
                .enter(ACTIVE, "resolve_font")
                .map_err(refused)?;
            // The warning lines of new issues are written by the session.
            let Some((font, _new)) = inner.session.resolve_font(&css_font, &text, &call_site)
            else {
                return Ok(ResolvedFont {
                    valid: false,
                    serialized: String::new(),
                    style: String::new(),
                    weight: 0.0,
                    size: 0.0,
                    ital: false,
                    slnt: Either::B(Null),
                    x_height: Either::B(Null),
                    cap_height: Either::B(Null),
                    faces: Vec::new(),
                    fallback: Vec::new(),
                });
            };
            Ok(ResolvedFont {
                valid: true,
                serialized: font.serialized.clone(),
                style: font.style.css().to_owned(),
                weight: f64::from(font.weight),
                size: f64::from(font.size_px),
                ital: font.ital,
                slnt: font
                    .slnt
                    .map_or(Either::B(Null), |v| Either::A(f64::from(v))),
                x_height: font
                    .x_height
                    .map_or(Either::B(Null), |v| Either::A(f64::from(v))),
                cap_height: font
                    .cap_height
                    .map_or(Either::B(Null), |v| Either::A(f64::from(v))),
                faces: font
                    .faces
                    .into_iter()
                    .map(|f| ResolvedFace {
                        path: f.path.to_string_lossy().into_owned(),
                        index: f.index,
                    })
                    .collect(),
                fallback: font
                    .fallback
                    .into_iter()
                    .map(|(c, face)| FallbackFace {
                        codepoint: u32::from(c),
                        face: u32::try_from(face).unwrap_or(u32::MAX),
                    })
                    .collect(),
            })
        })
    }

    /// `measureText`: the advance width through the rasterizer's text layout, drawn with
    /// `letter_spacing` px (default 0).
    #[napi(js_name = "measure_text")]
    pub fn measure_text(
        &self,
        text: String,
        css_font: String,
        letter_spacing: Option<f64>,
        variations: Option<String>,
    ) -> Result<f64, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner
                .session
                .enter(ACTIVE, "measure_text")
                .map_err(refused)?;
            let variations = variations_of(variations.as_deref())?;
            Ok(inner.session.measure_text_with(
                &text,
                &css_font,
                letter_spacing.unwrap_or(0.0),
                &variations,
            ))
        })
    }

    /// `measure_runs`: the advance width of one line of styled runs, each in its own CSS font and
    /// with its letter spacing as drawn, through the rasterizer's text layout.
    #[napi(js_name = "measure_runs")]
    pub fn measure_runs(&self, runs: Vec<TextRunDto>) -> Result<f64, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner
                .session
                .enter(ACTIVE, "measure_runs")
                .map_err(refused)?;
            let axes = runs
                .iter()
                .map(|r| variations_of(r.variations.as_deref()))
                .collect::<Result<Vec<_>, _>>()?;
            let runs: Vec<_> = runs.iter().zip(&axes).map(run_of).collect();
            Ok(inner.session.measure_runs(&runs))
        })
    }

    /// `font_metrics`: the ascent and descent of a CSS font's first face at its size, as the
    /// rasterizer resolves baselines.
    #[napi(js_name = "font_metrics")]
    pub fn font_metrics(
        &self,
        css_font: String,
        variations: Option<String>,
    ) -> Result<FontMetricsDto, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner
                .session
                .enter(ACTIVE, "font_metrics")
                .map_err(refused)?;
            let variations = variations_of(variations.as_deref())?;
            let m = inner.session.font_metrics_with(&css_font, &variations);
            Ok(FontMetricsDto {
                ascent: m.ascent,
                descent: m.descent,
            })
        })
    }

    /// `text_line`: one line of styled runs laid out as drawn, its clusters and glyphs (the glyph
    /// and cluster query of `Text`).
    #[napi(js_name = "text_line")]
    pub fn text_line(&self, runs: Vec<TextRunDto>) -> Result<TextLineDto, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner.session.enter(ACTIVE, "text_line").map_err(refused)?;
            let axes = runs
                .iter()
                .map(|r| variations_of(r.variations.as_deref()))
                .collect::<Result<Vec<_>, _>>()?;
            let runs: Vec<_> = runs.iter().zip(&axes).map(run_of).collect();
            let line = inner.session.text_line(&runs);
            Ok(TextLineDto {
                width: line.width,
                clusters: line
                    .clusters
                    .iter()
                    .map(|c| TextClusterDto {
                        start: c.start,
                        end: c.end,
                        x: c.x,
                        advance: c.advance,
                        rtl: c.rtl,
                        glyphs: c
                            .glyphs
                            .iter()
                            .map(|g| TextGlyphDto {
                                id: g.id,
                                x: g.x,
                                y: g.y,
                            })
                            .collect(),
                    })
                    .collect(),
            })
        })
    }

    /// `text_paths`: the outline paths of the `<text>` elements of `svg` (the document a `Text` is
    /// drawn as), span by span in drawing order, through the session's text cache. A colour glyph
    /// is `OX_USAGE` (code 2); a document that does not parse `OX_SCENE`.
    #[napi(js_name = "text_paths")]
    pub fn text_paths(&self, svg: String) -> Result<TextPathsDto, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner.session.enter(ACTIVE, "text_paths").map_err(refused)?;
            let paths = inner.session.text_paths(&svg).map_err(|e| coded(&e))?;
            Ok(TextPathsDto {
                spans: paths
                    .spans
                    .iter()
                    .map(|s| TextPathSpanDto {
                        fill: format!("#{:02x}{:02x}{:02x}", s.fill[0], s.fill[1], s.fill[2]),
                        opacity: f64::from(s.opacity),
                        glyphs: s
                            .glyphs
                            .iter()
                            .map(|g| TextPathGlyphDto {
                                id: g.id,
                                d: g.d.clone(),
                                start: g.start,
                                end: g.end,
                                x: f64::from(g.x),
                                y: f64::from(g.y),
                            })
                            .collect(),
                    })
                    .collect(),
            })
        })
    }

    /// `canvas_picture`: the canvas calls of the colour glyph with outline id `id` in the outline
    /// table's `generation`, built now (a PNG decoded, the node mapped); `null` for an id that is
    /// not a colour glyph of the current generation. The binding asks once per id and generation,
    /// at the glyph's first draw.
    #[napi(js_name = "canvas_picture")]
    pub fn canvas_picture(&self, generation: f64, id: u32) -> Result<Option<CanvasColorDto>, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner
                .session
                .enter(ACTIVE, "canvas_picture")
                .map_err(refused)?;
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let generation = generation as u64;
            Ok(inner
                .session
                .canvas_picture(generation, id)
                .as_ref()
                .map(color_dto))
        })
    }

    /// `canvas_text`: `text` in `css_font` with the canvas text state, laid out by the rasterizer's
    /// text layout into a run of glyph ids, positions, faces and outline ids with its `TextMetrics`
    /// and the outlines new in the outline table's generation, through the session's text cache. An
    /// invalid font lays out with `10px sans-serif`.
    #[napi(js_name = "canvas_text")]
    pub fn canvas_text(
        &self,
        text: String,
        css_font: String,
        state: TextStateDto,
    ) -> Result<CanvasTextDto, Code> {
        self.call_as(Crossing::Text, |inner| {
            inner
                .session
                .enter(ACTIVE, "canvas_text")
                .map_err(refused)?;
            let defaults = oxtrope_engine::session::TextState::default();
            let state = oxtrope_engine::session::TextState {
                letter_spacing: state.letter_spacing.unwrap_or(defaults.letter_spacing),
                word_spacing: state.word_spacing.unwrap_or(defaults.word_spacing),
                kerning: state.kerning.unwrap_or(defaults.kerning),
                small_caps: state.small_caps.unwrap_or(defaults.small_caps),
                rtl: state.rtl.unwrap_or(defaults.rtl),
            };
            let run = inner.session.canvas_text(&text, &css_font, &state);
            let m = run.metrics;
            Ok(CanvasTextDto {
                width: run.width,
                clusters: run
                    .clusters
                    .into_iter()
                    .map(|c| CanvasClusterDto {
                        start: c.start,
                        end: c.end,
                        x: c.x,
                        advance: c.advance,
                        rtl: c.rtl,
                        glyphs: c
                            .glyphs
                            .into_iter()
                            .map(|g| CanvasGlyphDto {
                                face: g.face,
                                id: g.id,
                                x: g.x,
                                y: g.y,
                                outline: g
                                    .outline
                                    .and_then(|o| i32::try_from(o).ok())
                                    .unwrap_or(-1),
                                color: g.color,
                            })
                            .collect(),
                    })
                    .collect(),
                faces: run
                    .faces
                    .into_iter()
                    .map(|f| CanvasFaceDto {
                        path: f.path.to_string_lossy().into_owned(),
                        index: f.index,
                        scale: f.scale,
                    })
                    .collect(),
                // Ids count up from 0 within a generation and generations from 0, far below
                // 2^53.
                #[allow(clippy::cast_precision_loss)]
                generation: run.generation as f64,
                outlines: run
                    .outlines
                    .iter()
                    .map(|(id, o)| CanvasOutlineDto {
                        id: *id,
                        d: o.d.clone(),
                        color: o.color,
                    })
                    .collect(),
                metrics: TextMetricsDto {
                    width: m.width,
                    actual_bounding_box_left: m.actual_left,
                    actual_bounding_box_right: m.actual_right,
                    actual_bounding_box_ascent: m.actual_ascent,
                    actual_bounding_box_descent: m.actual_descent,
                    font_bounding_box_ascent: m.font_ascent,
                    font_bounding_box_descent: m.font_descent,
                    em_height_ascent: m.em_ascent,
                    em_height_descent: m.em_descent,
                    hanging_baseline: m.hanging,
                    alphabetic_baseline: m.alphabetic,
                    ideographic_baseline: m.ideographic,
                },
            })
        })
    }

    /// Under memory pressure: empties the session's text layout, outline and metrics cache and
    /// starts a new outline generation; returns the bytes they held. Idempotent, allowed in any
    /// state, never throws.
    #[napi(js_name = "release_text_cache")]
    pub fn release_text_cache(&self) -> f64 {
        let result = self.call_as(Crossing::Text, |inner| {
            Ok(inner.session.release_text_cache() as f64)
        });
        result.unwrap_or_else(|e| {
            oxtrope_core::log::info(&format!("oxtrope: release_text_cache: {}", e.reason));
            0.0
        })
    }

    /// A sound track's bytes (`blob:`/`data:`) → a temporary file of `target`, removed when the
    /// session ends; before `configure`.
    #[napi(js_name = "stage_sound")]
    pub fn stage_sound(&self, target: String, bytes: Uint8Array) -> Result<String, Code> {
        self.call(|inner| {
            inner
                .session
                .enter(&[State::Created], "stage_sound")
                .map_err(refused)?;
            let path = inner
                .session
                .stage_sound(std::path::Path::new(&target), &bytes)
                .map_err(|e| coded(&e))?;
            Ok(path.to_string_lossy().into_owned())
        })
    }

    /// The intrinsic size `[width, height]` in CSS px of the asset at `rel_path` when it is an SVG
    /// image, for a `Sprite`'s cutout and `fit` (`imageSize`); `null` for any other file, one that
    /// does not read, and an SVG image without a size (the packet then refuses the file with the
    /// element path).
    #[napi(js_name = "svg_image_size")]
    pub fn svg_image_size(&self, rel_path: String) -> Result<Option<Vec<f64>>, Code> {
        self.call(|inner| {
            inner
                .session
                .enter(ACTIVE, "svg_image_size")
                .map_err(refused)?;
            Ok(inner
                .session
                .svg_image_size(&rel_path)
                .map(|(w, h)| vec![w, h]))
        })
    }

    /// `staticFile(relPath)` → the file path.
    #[napi(js_name = "resolve_asset")]
    pub fn resolve_asset(&self, rel_path: String) -> Result<String, Code> {
        self.call(|inner| {
            inner
                .session
                .enter(ACTIVE, "resolve_asset")
                .map_err(refused)?;
            let path = inner.session.assets().resolver().resolve(&rel_path);
            Ok(path.map_err(|e| coded(&e))?.to_string_lossy().into_owned())
        })
    }

    /// The bytes of an asset (`.glb`/`.json`) in the libuv pool → `Promise<Uint8Array>`. An invalid
    /// path throws here; a missing file or a directory rejects with `OX_SCENE`, any other read
    /// error with `OX_IO`.
    #[napi(js_name = "read_asset", ts_return_type = "Promise<Uint8Array>")]
    pub fn read_asset(&self, rel_path: String) -> Result<AsyncTask<ReadAssetTask>, Code> {
        self.call(|inner| {
            inner.session.enter(ACTIVE, "read_asset").map_err(refused)?;
            let path = inner.session.assets().resolver().resolve(&rel_path);
            Ok(AsyncTask::new(ReadAssetTask {
                path: path.map_err(|e| coded(&e))?,
                sticky: Arc::clone(inner.session.sticky()),
                error: None,
            }))
        })
    }

    /// Decodes images on the `io` pool → `Promise<NativeImageHandle[]>`, in order. A source is a
    /// relative path as `staticFile` gives it (resolved here: an invalid path throws `OX_SCENE`) or
    /// bytes (`blob:`, `data:`). An SVG image is resolved before the task starts and rasterized at
    /// its own size by the task (`Session::load_svg_image`). A missing file rejects with
    /// `OX_SCENE`, an image that does not decode with `OX_SCENE`; the first error rejects the
    /// batch.
    #[napi(
        js_name = "decode_images",
        ts_args_type = "sources: Array<string | Uint8Array>",
        ts_return_type = "Promise<Array<NativeImageHandle>>"
    )]
    pub fn decode_images(
        &self,
        sources: Vec<Either<String, Uint8Array>>,
    ) -> Result<AsyncTask<DecodeTask>, Code> {
        self.call(|inner| {
            inner
                .session
                .enter(ACTIVE, "decode_images")
                .map_err(refused)?;
            let resolver = inner.session.assets().resolver();
            let sources = sources
                .into_iter()
                .map(|source| match source {
                    Either::A(rel_path) => resolver.resolve(&rel_path).map(DecodeSource::Path),
                    // Copied: the task runs off the JS thread (`Send`).
                    Either::B(bytes) => Ok(DecodeSource::Bytes(bytes.to_vec())),
                })
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(|e| coded(&e))?;
            // An SVG image is resolved here, on the JS thread (its nested sources, the session's
            // fonts), and rasterized by the task on the io pool, in order.
            let sources = sources
                .into_iter()
                .map(|source| inner.session.load_svg_image(&source).unwrap_or(source))
                .collect();
            Ok(AsyncTask::new(DecodeTask {
                sources,
                io: inner.session.io().map_err(|e| coded(&e))?,
                images: Arc::clone(inner.session.images()),
                sticky: Arc::clone(inner.session.sticky()),
                error: None,
            }))
        })
    }

    /// A copy of an image's RGBA8 pixels for JS, for canvas `drawImage`: an image with a colour
    /// description other than sRGB is reported once per file (the ICC warning) at `call_site`, the
    /// scene call site of the draw. Released pixels of a file are decoded again; an unknown or
    /// released bytes entry is `OX_USAGE`.
    #[napi(js_name = "read_image_bytes")]
    pub fn read_image_bytes(&self, image_id: u32, call_site: String) -> Result<Uint8Array, Code> {
        self.call(|inner| {
            inner
                .session
                .enter(ACTIVE, "read_image_bytes")
                .map_err(refused)?;
            let bytes = inner
                .session
                .read_image_bytes(image_id, &call_site)
                .map_err(|e| coded(&e))?;
            Ok(Uint8Array::new(bytes))
        })
    }

    /// Frees the CPU pixels of an image decoded from a file, keeping its handle valid; leaves an
    /// image decoded from bytes as it is (it could not be decoded again). Idempotent, allowed in
    /// any state, never throws.
    #[napi(js_name = "release_image")]
    pub fn release_image(&self, image_id: u32) {
        let result = self.call(|inner| {
            table(inner.session.images()).release(image_id);
            Ok(())
        });
        if let Err(e) = result {
            oxtrope_core::log::info(&format!("oxtrope: release_image: {}", e.reason));
        }
    }

    /// Under memory pressure, releases what can be made again: the SVG caches of
    /// `release_svg_images`, the rasters of `Svg` layers that no frame in flight draws, the kept
    /// textures of `Sprite` images and canvases, and the CPU pixels of every image from a file that
    /// `texImage2D` uploaded or a packet drew, except those the last `submit_packet` drew; a later
    /// use decodes it again. Images from bytes and images loaded but not yet used stay. Returns how
    /// many images released. Idempotent, allowed in any state, never throws.
    #[napi(js_name = "release_shot_images")]
    pub fn release_shot_images(&self) -> u32 {
        let result = self.call(|inner| {
            Ok(u32::try_from(inner.session.release_shot_images()).unwrap_or(u32::MAX))
        });
        result.unwrap_or_else(|e| {
            oxtrope_core::log::info(&format!("oxtrope: release_shot_images: {}", e.reason));
            0
        })
    }

    /// Between shots, releases the SVG image files, documents and `Sprite` rasters kept so far
    /// (read and rasterized again at their next use); the images' CPU pixels stay. Returns how many
    /// documents and rasters released. Idempotent, allowed in any state, never throws.
    #[napi(js_name = "release_svg_images")]
    pub fn release_svg_images(&self) -> u32 {
        let result = self.call(|inner| {
            Ok(u32::try_from(inner.session.release_svg_images()).unwrap_or(u32::MAX))
        });
        result.unwrap_or_else(|e| {
            oxtrope_core::log::info(&format!("oxtrope: release_svg_images: {}", e.reason));
            0
        })
    }

    /// Removes an image decoded from bytes for good; called only by the `FinalizationRegistry` once
    /// its `BareImage` was collected. An image from a file and an unknown id are left alone.
    /// Idempotent, allowed in any state (also after finish/abort), never throws.
    #[napi(js_name = "forget_image")]
    pub fn forget_image(&self, image_id: u32) {
        let result = self.call(|inner| {
            table(inner.session.images()).forget(image_id);
            Ok(())
        });
        if let Err(e) = result {
            oxtrope_core::log::info(&format!("oxtrope: forget_image: {}", e.reason));
        }
    }

    /// `store(name).get`: one external `ArrayBuffer` over a private `mmap` of the file, an empty
    /// one for an empty file, `null` without a file.
    #[napi(js_name = "store_get")]
    pub fn store_get<'env>(
        &self,
        env: &'env Env,
        name: String,
        key: String,
    ) -> Result<Option<ArrayBuffer<'env>>, Code> {
        self.call_as(Crossing::Store, |inner| {
            inner.session.enter(ACTIVE, "store_get").map_err(refused)?;
            let store = inner.session.assets().store(&name).map_err(|e| coded(&e))?;
            let got = store.get(&key).map_err(|e| coded(&e))?;
            // `store` of `--profile`: the frame's last store access.
            inner.session.note_store(if got.is_some() {
                core::StoreEvent::HitMmap
            } else {
                core::StoreEvent::Miss
            });
            match got {
                None => Ok(None),
                Some(StoreData::Empty) => ArrayBuffer::copy_from(env, [])
                    .map(Some)
                    .map_err(|e| coded(&PipelineError::internal(e.reason))),
                Some(StoreData::Mapped(mapping)) => inner
                    .mappings
                    .give(env, mapping, inner.session.sticky())
                    .map(Some)
                    .map_err(|e| coded(&e)),
            }
        })
    }

    /// `store(name).put`: `writev` of the parts to a temporary file, then `rename`.
    #[napi(js_name = "store_put")]
    pub fn store_put(&self, name: String, key: String, parts: Vec<Uint8Array>) -> Result<(), Code> {
        self.call_as(Crossing::Store, |inner| {
            inner.session.enter(ACTIVE, "store_put").map_err(refused)?;
            let store = inner.session.assets().store(&name).map_err(|e| coded(&e))?;
            let parts: Vec<&[u8]> = parts.iter().map(|p| &p[..]).collect();
            store.put(&key, &parts).map_err(|e| coded(&e))?;
            inner.session.note_store(core::StoreEvent::Put);
            Ok(())
        })
    }

    /// `store(name).release`: detach the buffer, then `munmap`.
    #[napi(js_name = "store_release")]
    pub fn store_release(&self, env: &Env, buffer: ArrayBuffer) -> Result<(), Code> {
        self.call_as(Crossing::Store, |inner| {
            inner
                .session
                .enter(ACTIVE, "store_release")
                .map_err(refused)?;
            inner.mappings.release(env, buffer).map_err(|e| coded(&e))
        })
    }

    /// One promise per session, rejected with the first error.
    #[napi(ts_return_type = "Promise<never>")]
    pub fn failed<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>, Code> {
        let napi_err = |e: napi::Error| coded(&PipelineError::internal(e.reason));
        self.call(|inner| {
            if let Some(promise) = &inner.failed {
                let obj = promise.get_value(env).map_err(napi_err)?;
                return Ok(PromiseRaw::new(env.raw(), obj.raw()));
            }
            if let Some(e) = inner.session.sticky().get() {
                return PromiseRaw::reject(env, js_error(env, e)).map_err(napi_err);
            }
            if !ACTIVE.contains(&inner.session.state()) {
                return Err(coded(&PipelineError::usage(format!(
                    "failed is not allowed in state {:?}",
                    inner.session.state()
                ))));
            }
            // `Promise.withResolvers()`, rejected through a threadsafe function that is unref'd
            // from the start (`weak`): a pending `failed()` never keeps Node alive.
            let make = || -> Result<_> {
                let class: Function<(), Object> =
                    env.get_global()?.get_named_property("Promise")?;
                let with_resolvers: Function<(), Object> =
                    class.get_named_property("withResolvers")?;
                let resolvers = with_resolvers.apply(class, ())?;
                let promise: Object = resolvers.get_named_property("promise")?;
                let reject: Function<napi::Error<Code>, ()> =
                    resolvers.get_named_property("reject")?;
                let reject = reject
                    .build_threadsafe_function::<(Code, String, Option<String>)>()
                    .callee_handled::<false>()
                    .weak::<true>()
                    .build_callback(
                        |ctx: ThreadsafeCallContext<(Code, String, Option<String>)>| {
                            // Built on the JS thread: a JS `Error` with `code = OX_<kind>` and a
                            // panic's backtrace as its `cause` (as `coded`).
                            let (code, message, backtrace) = ctx.value;
                            let mut err = napi::Error::new(code, message);
                            if let Some(backtrace) = backtrace {
                                err.set_cause(napi::Error::from_reason(backtrace));
                            }
                            Ok(err)
                        },
                    )?;
                Ok((promise, reject))
            };
            let (promise, reject) = make().map_err(napi_err)?;
            inner.failed = Some(promise.create_ref::<false>().map_err(napi_err)?);
            let raw = PromiseRaw::new(env.raw(), promise.raw());
            inner
                .session
                .sticky()
                .set_on_error(Box::new(move |e: &PipelineError| {
                    let _ = reject.call(
                        (e.code(), e.to_string(), e.backtrace().map(str::to_owned)),
                        ThreadsafeFunctionCallMode::NonBlocking,
                    );
                }));
            Ok(raw)
        })
    }

    /// Shutdown after success → `Promise<FinishReport>`. `NoGpu`: from `Created`.
    #[napi(ts_return_type = "Promise<FinishReport>")]
    pub fn finish(&self) -> Result<AsyncTask<FinishTask>, Code> {
        let id = self.id;
        // Before the call's own pool, and before the context's teardown. A refused `finish` leaves
        // no WebGL call possible either (`Created` has no pool; a sticky error or a later state
        // refuses the binding's calls).
        self.frame_pool(PoolOp::Pop);
        self.untimed(|inner| {
            let from = match inner.session.mode() {
                core::SessionMode::NoGpu => State::Created,
                core::SessionMode::Video | core::SessionMode::Still => State::Configured,
            };
            inner.session.enter(&[from], "finish").map_err(refused)?;
            // Releases the threadsafe function of `failed()`: it no longer keeps Node alive.
            drop(inner.session.sticky().take_on_error());
            let job = inner.session.start_finish();
            Ok(AsyncTask::new(FinishTask { id, job }))
        })
        .inspect(|_| {
            SESSIONS.with(|t| t.borrow_mut().insert(id, Rc::clone(&self.inner)));
        })
    }

    /// Idempotent, allowed in any state, never throws.
    #[napi]
    pub fn abort(&self, env: &Env) {
        // Before the call's own pool and the context's teardown.
        self.frame_pool(PoolOp::Pop);
        let result = self.untimed(|inner| {
            inner.session.abort();
            drop(inner.session.sticky().take_on_error());
            // Detach and `munmap` of the remaining `store` buffers.
            inner.mappings.detach_all(env);
            Ok(())
        });
        if let Err(e) = result {
            oxtrope_core::log::info(&format!("oxtrope: abort: {}", e.reason));
        }
    }
}

/// `test-panic` builds only (never released; `packages/runtime/test/panic-cause.test.ts` builds the
/// addon with the feature into its own target directory): a session call that panics, so a test
/// sees a panic's error reach JS — the thrown error, the `failed()` rejection and a later call's
/// refusal carry the Rust backtrace as their `cause`.
#[cfg(feature = "test-panic")]
#[napi]
impl RenderSession {
    #[napi(js_name = "test_panic")]
    pub fn test_panic(&self) -> Result<(), Code> {
        self.untimed(|_| panic!("test panic (feature test-panic)"))
    }
}

impl ObjectFinalize for RenderSession {
    /// The session object was collected without `finish`/`abort`.
    fn finalize(self, env: Env) -> Result<()> {
        // The frame pool first, outside any scoped pool; then the rest in one, so the teardown's
        // autoreleased objects go with it.
        if Rc::strong_count(&self.inner) == 1 {
            self.frame_pool(PoolOp::Pop);
        }
        let result = catch_panic(move || {
            autoreleasepool(move || {
                let mut inner = self.inner.borrow_mut();
                // Released, not rejected: nobody awaits it any more.
                drop(inner.session.sticky().take_on_error());
                if let Some(promise) = inner.failed.take() {
                    let _ = promise.unref(&env);
                }
                // Not finishing (then `FinishTask::finally` detaches): the buffers' own finalizers
                // unmap; only the references go.
                if Rc::strong_count(&self.inner) == 1 {
                    inner.mappings.forget_all(&env);
                }
                drop(inner);
                // The idempotent shutdown runs in `Session::drop`, unless a finishing session is
                // still held by `SESSIONS` until `FinishTask::finally`.
                drop(self);
            });
        });
        if let Err(e) = result {
            oxtrope_core::log::info(&format!("oxtrope: session finalizer: {e}"));
        }
        Ok(())
    }
}

/// `finish()` in the libuv pool; each task's `compute` runs in an autorelease pool there.
pub struct FinishTask {
    id: u64,
    job: FinishJob,
}

impl Task for FinishTask {
    type Output = FinishOutcome;
    type JsValue = FinishReport;

    fn compute(&mut self) -> Result<FinishOutcome> {
        match catch_panic(|| autoreleasepool(|| self.job.run())) {
            Ok(Some(outcome)) => Ok(outcome),
            Ok(None) => Err(napi::Error::from_reason("session failed")),
            Err(panic) => {
                let reason = panic.to_string();
                self.job.sticky().record(panic);
                Err(napi::Error::from_reason(reason))
            }
        }
    }

    /// An `abort()` (or another error) after `compute` finished but before this callback wins: the
    /// promise rejects with the sticky error, as the other tasks' `resolve`.
    fn resolve(&mut self, env: Env, outcome: FinishOutcome) -> Result<FinishReport> {
        let sticky = std::sync::Arc::clone(self.job.sticky());
        match catch_panic(|| {
            autoreleasepool(|| match sticky.get() {
                Some(e) => Err(js_error(&env, e)),
                None => Ok(FinishReport::from(outcome)),
            })
        }) {
            Ok(result) => result,
            Err(panic) => Err(self.record_panic(&env, panic)),
        }
    }

    fn reject(&mut self, env: Env, err: napi::Error) -> Result<FinishReport> {
        let sticky = std::sync::Arc::clone(self.job.sticky());
        match catch_panic(|| sticky.get().map(|e| js_error(&env, e))) {
            Ok(Some(error)) => Err(error),
            Ok(None) => Err(err),
            Err(panic) => Err(self.record_panic(&env, panic)),
        }
    }

    fn finally(self, env: Env) -> Result<()> {
        let id = self.id;
        let sticky = std::sync::Arc::clone(self.job.sticky());
        // In an autorelease pool: the context's teardown runs here. `finish()` popped the frame
        // pool, so dropping the last owner pops none inside this one.
        let result = catch_panic(move || {
            autoreleasepool(move || {
                drop(self);
                let session = SESSIONS.with(|t| t.borrow_mut().remove(&id));
                if let Some(inner) = &session
                    && let Ok(mut inner) = inner.try_borrow_mut()
                {
                    inner.session.end_finish();
                    // Detach and unmap the remaining `mmap` buffers.
                    inner.mappings.detach_all(&env);
                }
                // `session` is the last owner if the JS object was collected while finishing.
                drop(session);
            });
        });
        if let Err(panic) = result {
            oxtrope_core::log::info(&format!("oxtrope: finish: {panic}"));
            sticky.record(panic);
        }
        Ok(())
    }
}

impl FinishTask {
    /// A panic in a task callback: sticky `Internal`, logged, and the rejection.
    fn record_panic(&self, env: &Env, panic: PipelineError) -> napi::Error {
        oxtrope_core::log::info(&format!("oxtrope: finish: {panic}"));
        let error = js_error(env, &panic);
        self.job.sticky().record(panic);
        error
    }
}

/// `read_asset()` in the libuv pool: a read, no decoding.
pub struct ReadAssetTask {
    path: PathBuf,
    sticky: Arc<StickyError>,
    error: Option<PipelineError>,
}

impl Task for ReadAssetTask {
    type Output = Vec<u8>;
    type JsValue = Uint8Array;

    fn compute(&mut self) -> Result<Vec<u8>> {
        match catch_panic(|| autoreleasepool(|| oxtrope_assets::read_file(&self.path))) {
            Ok(Ok(bytes)) => Ok(bytes),
            Ok(Err(e)) => {
                let reason = e.to_string();
                self.error = Some(e);
                Err(napi::Error::from_reason(reason))
            }
            Err(panic) => {
                let reason = panic.to_string();
                self.sticky.record(panic);
                Err(napi::Error::from_reason(reason))
            }
        }
    }

    /// A task that finishes after `abort()` rejects with the sticky error.
    fn resolve(&mut self, env: Env, bytes: Vec<u8>) -> Result<Uint8Array> {
        let sticky = Arc::clone(&self.sticky);
        task_callback(&env, &sticky, || match sticky.get() {
            Some(e) => Err(js_error(&env, e)),
            None => Ok(Uint8Array::new(bytes)),
        })
    }

    fn reject(&mut self, env: Env, err: napi::Error) -> Result<Uint8Array> {
        let sticky = Arc::clone(&self.sticky);
        let error = self.error.as_ref();
        task_callback(&env, &sticky, || match sticky.get().or(error) {
            Some(e) => Err(js_error(&env, e)),
            None => Err(err),
        })
    }
}

/// A task's `resolve`/`reject` on the JS thread: in an autorelease pool; a panic is recorded as the
/// sticky `Internal` error and rejects the promise, as in `FinishTask`.
fn task_callback<T>(env: &Env, sticky: &StickyError, f: impl FnOnce() -> Result<T>) -> Result<T> {
    match catch_panic(|| autoreleasepool(f)) {
        Ok(result) => result,
        Err(panic) => {
            oxtrope_core::log::info(&format!("oxtrope: task: {panic}"));
            let error = js_error(env, &panic);
            sticky.record(panic);
            Err(error)
        }
    }
}

/// `decode_images()`: `compute` in the libuv pool hands the decoding to the `io` pool; `resolve`
/// registers the images in the table on the JS thread.
pub struct DecodeTask {
    sources: Vec<DecodeSource>,
    io: IoPool,
    images: Arc<Mutex<ImageTable>>,
    sticky: Arc<StickyError>,
    error: Option<PipelineError>,
}

impl Task for DecodeTask {
    type Output = Vec<Decoded>;
    type JsValue = Vec<NativeImageHandle>;

    fn compute(&mut self) -> Result<Vec<Decoded>> {
        let sources = std::mem::take(&mut self.sources);
        match catch_panic(|| autoreleasepool(|| self.io.decode(sources))) {
            Ok(Ok(decoded)) => Ok(decoded),
            Ok(Err(e)) => {
                let reason = e.to_string();
                self.error = Some(e);
                Err(napi::Error::from_reason(reason))
            }
            Err(panic) => {
                let reason = panic.to_string();
                self.sticky.record(panic);
                Err(napi::Error::from_reason(reason))
            }
        }
    }

    /// A task that finishes after `abort()` rejects with the sticky error.
    fn resolve(&mut self, env: Env, decoded: Vec<Decoded>) -> Result<Vec<NativeImageHandle>> {
        let sticky = Arc::clone(&self.sticky);
        let images = &self.images;
        task_callback(&env, &sticky, || {
            if let Some(e) = sticky.get() {
                return Err(js_error(&env, e));
            }
            let mut table = table(images);
            Ok(decoded
                .into_iter()
                .map(|d| table.insert(d.path, d.pixels, d.color).into())
                .collect())
        })
    }

    fn reject(&mut self, env: Env, err: napi::Error) -> Result<Vec<NativeImageHandle>> {
        let sticky = Arc::clone(&self.sticky);
        let error = self.error.as_ref();
        task_callback(&env, &sticky, || match sticky.get().or(error) {
            Some(e) => Err(js_error(&env, e)),
            None => Err(err),
        })
    }
}

/// A run of the native text layout from its DTO and its parsed variations (`measure_runs`,
/// `text_line`).
fn run_of<'a>(
    (r, variations): (&'a TextRunDto, &'a Vec<([u8; 4], f32)>),
) -> oxtrope_engine::session::TextRun<'a> {
    oxtrope_engine::session::TextRun {
        text: &r.text,
        css_font: &r.css_font,
        letter_spacing: r.letter_spacing.unwrap_or(0.0),
        variations,
    }
}

/// The canonical variations of a `font-variation-settings` value; a value that does not parse is
/// `OX_USAGE` (`@oxtrope/2d` checks `FontSpec.variations` first, code 1 there).
fn variations_of(value: Option<&str>) -> Result<Vec<([u8; 4], f32)>, Code> {
    match value {
        None => Ok(Vec::new()),
        Some(v) => oxtrope_engine::session::parse_variations(v).ok_or_else(|| {
            coded(&PipelineError::usage(format!(
                "font variations {v:?}: not a list of 'tag' number"
            )))
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // A panic in a `#[napi]` call without a session (`version`) is `OX_INTERNAL`, not napi-rs's own
    // `catch_unwind` error; `guarded` maps it with `coded` (`code()`, `to_string()`).
    #[test]
    fn a_panic_in_a_guarded_call_is_ox_internal() {
        let err = guard(
            || -> std::result::Result<u32, (Code, String)> { panic!("version probe") },
            |e| (e.code(), e.to_string()),
        )
        .unwrap_err();
        assert_eq!(err.0, "OX_INTERNAL");
        assert!(err.1.contains("panic: version probe"), "{}", err.1);
    }

    // The addon's panic hook stores the backtrace for `catch_panic`, so the `Internal` error of a
    // guarded call carries the Rust stack (the napi error's `cause`, `coded`), with the panicking
    // function in it; the error line (`to_string()`) does not.
    #[test]
    fn a_panic_in_a_guarded_call_carries_its_backtrace() {
        #[inline(never)]
        fn oxtrope_probe_frame() -> u32 {
            panic!("probe")
        }
        let (line, backtrace) = guard(
            || -> std::result::Result<u32, (String, Option<String>)> { Ok(oxtrope_probe_frame()) },
            |e| (e.to_string(), e.backtrace().map(str::to_owned)),
        )
        .unwrap_err();
        let backtrace = backtrace.expect("a backtrace");
        assert!(backtrace.contains("oxtrope_probe_frame"), "{backtrace}");
        assert!(!line.contains("oxtrope_probe_frame"), "{line}");
    }
}
