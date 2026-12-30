//! The DTOs of `configure` and `submit_packet` and their checked conversion to the engine's types:
//! a vector of the wrong length or an unknown enum value is `OX_USAGE`, never a panic. Field names
//! stay the Rust ones in JS.

use std::path::PathBuf;

use napi::bindgen_prelude::{Either, Uint8Array};
use napi_derive::napi;
use oxtrope_core::{self as core, Blend, PipelineError, VideoFit};
use oxtrope_engine::session::{
    LayerInput, Mp4Codec, Mp4Spec, OutputFormat, OutputSpec, PacketLayer, SourceRef, VideoSpec,
};

#[napi(string_enum)]
pub enum OutputKind {
    Mp4,
    /// A path with `{frame}` = one PNG per frame.
    Png,
    RawPipe,
}

#[napi(string_enum)]
pub enum PixelFormatArg {
    #[napi(value = "yuv420p")]
    Yuv420p,
    #[napi(value = "yuv420p10le")]
    Yuv420p10le,
}

/// `--encode-preset`.
#[napi(string_enum)]
pub enum EncodePreset {
    Final,
    Draft,
}

/// The sound of an MP4: the resolved track list, each `--audio` or the tracks of
/// `CompositionSpec.audio(props)`; mixed and muxed after the video. No tracks = no sound.
#[napi(object)]
pub struct AudioMux {
    pub tracks: Vec<AudioMuxTrack>,
}

/// One track of the mix (an `AudioTrack`, resolved): a sound file, the composition frame it starts
/// at, its part in frames at the film's fps, and its gain keyframes (none = gain 1).
#[napi(object)]
pub struct AudioMuxTrack {
    pub path: String,
    #[napi(js_name = "start_frame")]
    pub start_frame: u32,
    #[napi(js_name = "trim_start")]
    pub trim_start: u32,
    #[napi(js_name = "trim_end")]
    pub trim_end: Option<u32>,
    pub volume: Vec<GainKey>,
}

/// A gain keyframe: gain `gain` at composition frame `frame`.
#[napi(object)]
pub struct GainKey {
    pub frame: u32,
    pub gain: f64,
}

/// `configure`'s result: the output in px, `round(W·scale) × round(H·scale)`; the 2D layers are
/// drawn for this size.
#[napi(object)]
pub struct OutputSize {
    pub width: u32,
    pub height: u32,
}

#[napi(object)]
pub struct VideoConfig {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    #[napi(js_name = "total_frames")]
    pub total_frames: u32,
}

#[napi(object)]
pub struct OutputConfig {
    pub path: String,
    pub kind: OutputKind,
    pub codec: Option<String>,
    #[napi(js_name = "pixel_format")]
    pub pixel_format: Option<PixelFormatArg>,
    pub quality: Option<f64>,
    pub crf: Option<u32>,
    #[napi(js_name = "encode_preset")]
    pub encode_preset: EncodePreset,
    pub audio: Option<AudioMux>,
    pub transparent: bool,
    pub scale: f64,
}

impl From<VideoConfig> for VideoSpec {
    fn from(v: VideoConfig) -> Self {
        Self {
            width: v.width,
            height: v.height,
            fps: v.fps,
            total_frames: v.total_frames,
        }
    }
}

impl TryFrom<OutputConfig> for OutputSpec {
    type Error = PipelineError;

    /// The outputs this engine builds: PNG, an MP4 with `--codec=h264|hevc|x264`, `quality`, `crf`,
    /// `pixel_format`, `encode_preset` and `audio` (the session checks their combination), and raw
    /// RGBA on `stdout`; at any `scale` (the session checks the size it gives). The encoder fields
    /// belong to MP4.
    fn try_from(o: OutputConfig) -> Result<Self, PipelineError> {
        let encoder_fields = o.codec.is_some()
            || o.pixel_format.is_some()
            || o.quality.is_some()
            || o.crf.is_some()
            || o.audio.is_some();
        let format = match o.kind {
            OutputKind::Png | OutputKind::RawPipe if encoder_fields => {
                return Err(PipelineError::usage(
                    "codec, pixel_format, quality, crf and audio are MP4 settings; a PNG or raw RGBA output takes none",
                ));
            }
            OutputKind::Png => OutputFormat::Png,
            OutputKind::RawPipe => OutputFormat::RawPipe,
            OutputKind::Mp4 => {
                let codec = match o.codec.as_deref() {
                    None | Some("h264") => Mp4Codec::H264,
                    Some("hevc") => Mp4Codec::Hevc,
                    Some("x264") => Mp4Codec::X264,
                    Some(c) => {
                        return Err(PipelineError::usage(format!(
                            "--codec={c}: expected h264, hevc or x264"
                        )));
                    }
                };
                OutputFormat::Mp4(Mp4Spec {
                    codec,
                    quality: o.quality.map(|q| q as f32),
                    crf: o.crf,
                    bit10: matches!(o.pixel_format, Some(PixelFormatArg::Yuv420p10le)),
                    preset: match o.encode_preset {
                        EncodePreset::Final => core::EncodePreset::Final,
                        EncodePreset::Draft => core::EncodePreset::Draft,
                    },
                    audio: o
                        .audio
                        .filter(|a| !a.tracks.is_empty())
                        .map(|a| core::AudioMux {
                            tracks: a
                                .tracks
                                .into_iter()
                                .map(|t| core::MuxTrack {
                                    path: PathBuf::from(t.path),
                                    start_frame: t.start_frame,
                                    trim_start: t.trim_start,
                                    trim_end: t.trim_end,
                                    volume: t
                                        .volume
                                        .into_iter()
                                        .map(|k| core::GainKey {
                                            frame: k.frame,
                                            gain: k.gain as f32,
                                        })
                                        .collect(),
                                })
                                .collect(),
                        }),
                })
            }
        };
        Ok(Self {
            path: PathBuf::from(o.path),
            transparent: o.transparent,
            scale: o.scale,
            format,
        })
    }
}

/// One panel of a frame: a `<Shot>` with its transform (`x`, `y` as a fraction of the frame) and
/// opacity, or (`isolated: false`) a run of layers outside a `<Shot>` with the identity transform;
/// `isolated` absent = a `<Shot>`. `blend`: how a `<Shot>` blends into the frame, absent =
/// `normal`.
#[napi(object)]
pub struct PanelTransform {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub opacity: f64,
    pub isolated: Option<bool>,
    #[napi(
        ts_type = "\"normal\" | \"multiply\" | \"screen\" | \"overlay\" | \"darken\" | \"lighten\" | \"color-dodge\" | \"color-burn\" | \"hard-light\" | \"soft-light\" | \"difference\" | \"exclusion\" | \"hue\" | \"saturation\" | \"color\" | \"luminosity\""
    )]
    pub blend: Option<String>,
}

impl PanelTransform {
    /// Checked conversion; `i` names the panel in errors.
    pub fn into_panel(self, i: usize) -> Result<core::PanelTransform, PipelineError> {
        Ok(core::PanelTransform {
            x: self.x,
            y: self.y,
            scale: self.scale,
            opacity: self.opacity,
            isolated: self.isolated.unwrap_or(true),
            blend: blend(self.blend.as_deref(), &format!("submit_packet: panel {i}"))?,
        })
    }
}

/// The `blend` keywords as the packet's TypeScript type.
const BLEND_TS: &str = "\"normal\" | \"multiply\" | \"screen\" | \"overlay\" | \"darken\" | \"lighten\" | \"color-dodge\" | \"color-burn\" | \"hard-light\" | \"soft-light\" | \"difference\" | \"exclusion\" | \"hue\" | \"saturation\" | \"color\" | \"luminosity\"";

/// A `blend` keyword, `normal` when absent; another string is `OX_USAGE`.
pub fn blend(b: Option<&str>, what: &str) -> Result<Blend, PipelineError> {
    b.map_or(Ok(Blend::Normal), |name| {
        Blend::from_name(name).ok_or_else(|| {
            PipelineError::usage(format!("{what}: blend {name:?} is not one of {BLEND_TS}"))
        })
    })
}

/// A compositor group: a `Group` with isolated opacity, a `blend` or an effect.
#[napi(object, object_to_js = false)]
pub struct LayerGroup {
    pub parent: u32,
    pub opacity: f64,
    #[napi(
        ts_type = "\"normal\" | \"multiply\" | \"screen\" | \"overlay\" | \"darken\" | \"lighten\" | \"color-dodge\" | \"color-burn\" | \"hard-light\" | \"soft-light\" | \"difference\" | \"exclusion\" | \"hue\" | \"saturation\" | \"color\" | \"luminosity\""
    )]
    pub blend: Option<String>,
    /// Its `Mask` child.
    pub mask: Option<GroupMask>,
    /// Its `filter` list in order, in frame px.
    pub filters: Option<Vec<GroupFilter>>,
    /// The σ of its `backdropBlur` in frame px; absent or 0 = none.
    #[napi(js_name = "backdrop_blur")]
    pub backdrop_blur: Option<f64>,
    /// The clips of its ancestors (not its own `Group.clip`), outermost first, from the nearest
    /// ancestor with a blur or drop shadow down (that one's own clip included): they cut its
    /// filtered result.
    pub clip: Option<Vec<FrameClip>>,
}

/// A group's mask: the compositor group of its `Mask` child.
#[napi(object, object_to_js = false)]
pub struct GroupMask {
    pub group: u32,
    #[napi(ts_type = "\"alpha\" | \"luma\"")]
    pub mode: String,
    #[napi(ts_type = "\"source-in\" | \"destination-out\"")]
    pub op: String,
}

/// One filter of a group: `matrix` for `colorMatrix` (20 numbers, row-major 4×5 on straight sRGB),
/// `sigma` for `blur` and `dropShadow`, `offset` and premultiplied `rgba` for `dropShadow`; lengths
/// in frame px.
#[napi(object, object_to_js = false)]
pub struct GroupFilter {
    #[napi(ts_type = "\"colorMatrix\" | \"blur\" | \"dropShadow\"")]
    pub kind: String,
    pub matrix: Option<Vec<f64>>,
    pub sigma: Option<f64>,
    pub offset: Option<Vec<f64>>,
    pub rgba: Option<Vec<f64>>,
}

impl LayerGroup {
    /// Checked conversion; `i` names the group in errors (`groups[i]`, group `i + 1`).
    pub fn into_group(self, i: usize) -> Result<core::OwnedGroup, PipelineError> {
        let what = format!("submit_packet: group {}", i + 1);
        let missing = |field: &str| PipelineError::usage(format!("{what} {field} is missing"));
        let mask = self
            .mask
            .map(|m| {
                Ok(core::GroupMask {
                    group: m.group,
                    luma: match m.mode.as_str() {
                        "alpha" => false,
                        "luma" => true,
                        o => {
                            return Err(PipelineError::usage(format!(
                                "{what} mask.mode {o:?}: alpha or luma"
                            )));
                        }
                    },
                    destination_out: match m.op.as_str() {
                        "source-in" => false,
                        "destination-out" => true,
                        o => {
                            return Err(PipelineError::usage(format!(
                                "{what} mask.op {o:?}: source-in or destination-out"
                            )));
                        }
                    },
                })
            })
            .transpose()?;
        let filters = self
            .filters
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(k, f)| {
                let field = |name: &str| format!("{what} filters[{k}].{name}");
                let sigma = || {
                    f.sigma
                        .map(|v| v as f32)
                        .ok_or_else(|| missing(&format!("filters[{k}].sigma")))
                };
                Ok(match f.kind.as_str() {
                    "colorMatrix" => core::GroupFilter::ColorMatrix(
                        array::<20>(
                            f.matrix
                                .as_deref()
                                .ok_or_else(|| missing(&format!("filters[{k}].matrix")))?,
                            &field("matrix"),
                        )?
                        .map(|v| v as f32),
                    ),
                    "blur" => core::GroupFilter::Blur { sigma: sigma()? },
                    "dropShadow" => core::GroupFilter::DropShadow {
                        offset: array::<2>(
                            f.offset
                                .as_deref()
                                .ok_or_else(|| missing(&format!("filters[{k}].offset")))?,
                            &field("offset"),
                        )?
                        .map(|v| v as f32),
                        sigma: sigma()?,
                        color: array::<4>(
                            f.rgba
                                .as_deref()
                                .ok_or_else(|| missing(&format!("filters[{k}].rgba")))?,
                            &field("rgba"),
                        )?
                        .map(|v| v as f32),
                    },
                    o => {
                        return Err(PipelineError::usage(format!(
                            "{} {o:?}: colorMatrix, blur or dropShadow",
                            field("kind")
                        )));
                    }
                })
            })
            .collect::<Result<_, PipelineError>>()?;
        let clip = self
            .clip
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(k, c)| {
                let (transform, w) = matrix(&c.transform, &format!("{what} clip[{k}].transform"))?;
                Ok(core::LayerClip {
                    transform,
                    size: array(&c.size, &format!("{what} clip[{k}].size"))?,
                    radius: c.radius,
                    w,
                })
            })
            .collect::<Result<_, PipelineError>>()?;
        Ok(core::OwnedGroup {
            group: core::LayerGroup {
                parent: self.parent,
                opacity: self.opacity,
                blend: blend(self.blend.as_deref(), &what)?,
                mask,
                backdrop: self.backdrop_blur.unwrap_or(0.0) as f32,
                ..Default::default()
            },
            filters,
            clip,
        })
    }
}

#[napi(string_enum)]
pub enum FrameLayerKind {
    Stage3d,
    Svg,
    Sprite,
    Video,
    Solid,
    /// The backdrop of a group with `backdrop_blur`: no payload.
    Backdrop,
}

/// `end_stage`'s result and a `Stage3d` layer's link to it: `seq` is a `u64` in Rust, an `f64` in
/// JS.
#[napi(object)]
pub struct StageFrameRef {
    #[napi(js_name = "stage_id")]
    pub stage_id: u32,
    pub seq: f64,
}

impl StageFrameRef {
    /// `(stage_id, seq)`; a `seq` that is no whole number in `0..=2^53` is `OX_USAGE`.
    pub fn checked(&self, what: &str) -> Result<(u32, u64), PipelineError> {
        let s = self.seq;
        if !(s.is_finite() && s >= 0.0 && s.fract() == 0.0 && s <= 9_007_199_254_740_992.0) {
            return Err(PipelineError::usage(format!(
                "{what}: StageFrameRef seq {s} is not a whole number >= 0"
            )));
        }
        Ok((self.stage_id, s as u64))
    }
}

/// `begin_stage`'s argument.
#[napi(object, object_to_js = false)]
pub struct StageBeginConfig {
    #[napi(js_name = "stage_id")]
    pub stage_id: u32,
    #[napi(js_name = "frame_index")]
    pub frame_index: u32,
    pub width: u32,
    pub height: u32,
    pub dpr: u32,
}

impl From<StageBeginConfig> for core::StageBeginConfig {
    fn from(c: StageBeginConfig) -> Self {
        Self {
            stage_id: c.stage_id,
            frame_index: c.frame_index,
            width: c.width,
            height: c.height,
            dpr: c.dpr,
        }
    }
}

/// The `<Stage>` `grade` as `end_stage` takes it. `lift_rgb` of another length than 3 is
/// `OX_USAGE`; its ranges are checked by `end_stage` (`OX_SCENE`).
#[napi(object, object_to_js = false)]
pub struct GradeParams {
    pub saturate: f64,
    pub contrast: f64,
    pub vignette: f64,
    pub lift: f64,
    #[napi(js_name = "lift_rgb")]
    pub lift_rgb: Vec<f64>,
}

impl TryFrom<GradeParams> for core::GradeParams {
    type Error = PipelineError;

    fn try_from(g: GradeParams) -> Result<Self, PipelineError> {
        Ok(Self {
            saturate: g.saturate,
            contrast: g.contrast,
            vignette: g.vignette,
            lift: g.lift,
            lift_rgb: array(&g.lift_rgb, "end_stage: grade lift_rgb")?,
        })
    }
}

/// `Sprite`: `src`/`mask` an `asset://` address or a canvas handle.
#[napi(object, object_to_js = false)]
pub struct SpriteRef {
    #[napi(ts_type = "string | number")]
    pub src: Either<String, u32>,
    #[napi(ts_type = "string | number")]
    pub mask: Option<Either<String, u32>>,
    pub uv: Vec<f64>,
    pub transform: Vec<f64>,
    pub tint: Vec<f64>,
    pub nearest: bool,
    pub repeat: bool,
}

/// The `Video` primitive.
#[napi(object)]
pub struct VideoRef {
    #[napi(js_name = "asset_path")]
    pub asset_path: String,
    #[napi(js_name = "instance_id")]
    pub instance_id: u32,
    #[napi(js_name = "source_frame")]
    pub source_frame: f64,
    #[napi(js_name = "object_fit", ts_type = "\"contain\" | \"fill\" | \"cover\"")]
    pub object_fit: String,
    /// The box in layer px: `object_fit` is computed in it.
    pub w: f64,
    pub h: f64,
}

/// One clip of a layer's clip stack (outermost first): `transform` (6 numbers, CSS `matrix()`, or 9
/// with the projective row appended) from output px before the `PanelTransform` to the box px of a
/// clipping `Group`, its box `size` `[w, h]` and corner `radius` in box px.
#[napi(object, object_to_js = false)]
pub struct FrameClip {
    pub transform: Vec<f64>,
    pub size: Vec<f64>,
    pub radius: f64,
}

/// One layer; order in the list = Z order, back to front.
#[napi(object, object_to_js = false)]
pub struct FrameLayer {
    pub kind: FrameLayerKind,
    #[napi(js_name = "shot_idx")]
    pub shot_idx: u8,
    pub group: u32,
    #[napi(js_name = "dst_rect")]
    pub dst_rect: Vec<f64>,
    pub opacity: f64,
    /// How the layer blends into its group or panel; absent = `normal`.
    #[napi(
        ts_type = "\"normal\" | \"multiply\" | \"screen\" | \"overlay\" | \"darken\" | \"lighten\" | \"color-dodge\" | \"color-burn\" | \"hard-light\" | \"soft-light\" | \"difference\" | \"exclusion\" | \"hue\" | \"saturation\" | \"color\" | \"luminosity\""
    )]
    pub blend: Option<String>,
    pub stage: Option<StageFrameRef>,
    pub bytes: Option<Uint8Array>,
    pub sprite: Option<SpriteRef>,
    pub video: Option<VideoRef>,
    pub rgba: Option<Vec<f64>>,
    /// CSS `matrix()` from the normalized position in `dst_rect` to the normalized position in the
    /// layer's box, or 9 numbers with its projective row `g, h, i` appended; `None` = the identity
    /// (the box is `dst_rect`).
    #[napi(js_name = "box_transform")]
    pub box_transform: Option<Vec<f64>>,
    /// `Svg`: the raster's `[w, h]` in whole px (its document drawn in a plane); `None` =
    /// `dst_rect`'s size.
    pub size: Option<Vec<f64>>,
    /// The clip stack, outermost first; `None` = no clip.
    pub clip: Option<Vec<FrameClip>>,
    /// The element path in the scene: errors and font warnings name it.
    pub path: String,
}

/// A matrix of 6 numbers (CSS `matrix()`, the row `[0, 0, 1]`) or 9 (its projective row `g, h, i`
/// appended).
fn matrix(v: &[f64], what: &str) -> Result<([f64; 6], [f64; 3]), PipelineError> {
    match v.len() {
        6 => Ok((array(v, what)?, core::W_AFFINE)),
        9 => Ok((array(&v[..6], what)?, array(&v[6..], what)?)),
        n => Err(PipelineError::usage(format!(
            "{what}: {n} numbers, expected 6 or 9"
        ))),
    }
}

fn array<const N: usize>(v: &[f64], what: &str) -> Result<[f64; N], PipelineError> {
    v.try_into()
        .map_err(|_| PipelineError::usage(format!("{what}: {} numbers, expected {N}", v.len())))
}

fn source(s: Either<String, u32>) -> SourceRef {
    match s {
        Either::A(address) => SourceRef::Asset(address),
        Either::B(handle) => SourceRef::Canvas(handle),
    }
}

impl FrameLayer {
    /// Checked conversion; `i` names the layer in errors. Copies the SVG bytes into Rust (JS may
    /// reuse its buffer at once).
    pub fn into_packet(self, i: usize) -> Result<PacketLayer, PipelineError> {
        let what = |field: &str| format!("submit_packet: layer {i} {field}");
        let missing = |field: &str| PipelineError::usage(format!("{} is missing", what(field)));
        let input = match self.kind {
            FrameLayerKind::Solid => LayerInput::Solid {
                rgba: array(&self.rgba.ok_or_else(|| missing("rgba"))?, &what("rgba"))?,
            },
            FrameLayerKind::Svg => LayerInput::Svg {
                bytes: self.bytes.ok_or_else(|| missing("bytes"))?.to_vec(),
                size: self
                    .size
                    .as_deref()
                    .map(|s| array(s, &what("size")))
                    .transpose()?,
            },
            FrameLayerKind::Sprite => {
                let s = self.sprite.ok_or_else(|| missing("sprite"))?;
                LayerInput::Sprite {
                    src: source(s.src),
                    mask: s.mask.map(source),
                    uv: array(&s.uv, &what("sprite.uv"))?,
                    transform: array(&s.transform, &what("sprite.transform"))?,
                    tint: array(&s.tint, &what("sprite.tint"))?,
                    nearest: s.nearest,
                    repeat: s.repeat,
                }
            }
            FrameLayerKind::Video => {
                let v = self.video.ok_or_else(|| missing("video"))?;
                let fit = match v.object_fit.as_str() {
                    "contain" => VideoFit::Contain,
                    "fill" => VideoFit::Fill,
                    "cover" => VideoFit::Cover,
                    other => {
                        return Err(PipelineError::usage(format!(
                            "{}: object_fit {other:?} is not contain, fill or cover",
                            what("video")
                        )));
                    }
                };
                LayerInput::Video {
                    asset_path: v.asset_path,
                    instance_id: v.instance_id,
                    source_frame: v.source_frame,
                    fit,
                    size: [v.w, v.h],
                }
            }
            FrameLayerKind::Backdrop => LayerInput::Backdrop,
            FrameLayerKind::Stage3d => LayerInput::Stage3d {
                stage: self
                    .stage
                    .as_ref()
                    .map(|r| r.checked(&what("stage")))
                    .transpose()?,
            },
        };
        let (box_transform, box_w) = self
            .box_transform
            .as_deref()
            .map_or(Ok(([1.0, 0.0, 0.0, 1.0, 0.0, 0.0], core::W_AFFINE)), |m| {
                matrix(m, &what("box_transform"))
            })?;
        Ok(PacketLayer {
            path: self.path,
            shot_idx: self.shot_idx,
            group: self.group,
            dst_rect: array(&self.dst_rect, &what("dst_rect"))?,
            opacity: self.opacity,
            blend: blend(self.blend.as_deref(), &format!("submit_packet: layer {i}"))?,
            box_transform,
            box_w,
            clip: self
                .clip
                .unwrap_or_default()
                .into_iter()
                .enumerate()
                .map(|(k, c)| {
                    let (transform, w) =
                        matrix(&c.transform, &what(&format!("clip[{k}].transform")))?;
                    Ok(core::LayerClip {
                        transform,
                        size: array(&c.size, &what(&format!("clip[{k}].size")))?,
                        radius: c.radius,
                        w,
                    })
                })
                .collect::<Result<_, PipelineError>>()?,
            input,
        })
    }
}
