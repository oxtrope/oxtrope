//! `--record=<dir>`: a frame recording that `oxtrope replay <dir>` composites again without Node and
//! React, and the reader the replay builds its `FrameJob`s from.
//!
//! Layout (Oxtrope's own, `"version": 1`):
//! - `<dir>/record.json`: what every frame shares (the output size, fps and alpha, the
//!   composition, the fonts the `Svg` rasterizer resolves through: `fontDirs` with each loaded file and its SHA-256, and each
//!   `registerFont` as family, file, weight descriptor and the file's SHA-256) and `frames`, the
//!   frames recorded so
//!   far in drawing order. Rewritten (atomically) after each frame, so a run that dies leaves the
//!   frames it finished.
//! - `<dir>/<frame>/` (first cleared of an earlier run's files, `crate::frame_dir`): `packet.json` (the frame's
//!   panels, groups, layers with every field the compositor gets, and stage frames; an absent
//!   `blend` or `isolated`, as older recordings have, reads as `normal` and a `<Shot>`), the stage
//!   frames as PNGs (`stage-<stage_id>-<seq>.png`: the slot's active sub-rect, image rows top-down,
//!   **premultiplied** RGBA8 as the slot holds it, so the replay puts back the same bytes), the
//!   `Sprite` sources and masks and the `Svg` `<image>` pixels (`image-<n>.png`, straight RGBA8,
//!   each image once per frame), each `Svg` document (`layer-<i>.svg`) and each SVG image of one
//!   (`image-svg-<n>.svg`, its `images` held as a layer's are: an `<image>` source is a PNG file name
//!   or `{ "svg", "label", "images" }`), and `frame.png`: the frame as the PNG sink writes it,
//!   composited from the same input. A `Video` layer names its clip file and its SHA-256; the
//!   replay decodes the file again.
//!
//! The replay refuses (code 2, naming the file) a font or clip file whose SHA-256 is not the
//! recorded one: another file would give other pixels.
//!
//! Written on the `compositor` thread once the frame's pass completed, while its stage slots are
//! still held (as `--dump-layers` is).

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use oxtrope_compositor::fonts::{FontLibrary, FontRegistry};
use oxtrope_compositor::{CompositeInput, Compositor, lower};
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::macos::slot::{new_fence, new_slot, read_slot_rows, write_slot_rows};
use oxtrope_core::temp::io_error;
use oxtrope_core::{
    Blend, ErrorContext, GpuFrameHandle, GradeParams, GroupFilter, GroupMask, ImagePixels,
    LayerClip, LayerGroup, LayerPayload, OutputTarget, OwnedGroup, OwnedLayer, PanelTransform,
    PipelineError, PixelData, PixelFormat, SpriteLayer, SvgDocument, SvgImage, VideoFit,
    VideoLayer,
};
use serde_json::{Value, json};

use crate::dump::DumpFrame;
use crate::frame_dir::{FrameTool, PACKET};
use crate::pipeline::FrameJob;

/// The format version this build writes and reads.
const VERSION: u64 = 1;
const HEADER: &str = "record.json";
const FORMAT: &str = "oxtrope-record";
/// The frame as the PNG sink writes it.
pub const FRAME_PNG: &str = "frame.png";

/// `files`: every file `Recorder::frame` writes.
pub(crate) const RECORD: FrameTool = FrameTool {
    flag: "--record",
    mark: ".oxtrope-record",
    files: &[
        "image-#.png",
        "image-svg-#.svg",
        "layer-#.svg",
        "stage-#-#.png",
        FRAME_PNG,
        PACKET,
    ],
    sized: false,
};

/// What a session records with (`DebugConfig.record_dir`).
#[derive(Debug, Clone)]
pub struct RecordSpec {
    pub dir: PathBuf,
    /// The `fontDirs` of the session's font library.
    pub font_dirs: Vec<PathBuf>,
    /// Each `registerFont` as `(family, file, weight descriptor)`.
    pub fonts: Vec<(String, PathBuf, String)>,
    /// The alpha of `frame.png`: `--transparent` of a PNG or raw output; an MP4 has none.
    pub transparent: bool,
}

/// The recorder of one session, owned by the `compositor` thread.
pub(crate) struct Recorder {
    spec: RecordSpec,
    header: Value,
    frames: Vec<u32>,
    /// The SHA-256 of each clip file recorded so far, read once.
    clips: HashMap<PathBuf, String>,
}

/// The SHA-256 of a file's bytes, in hex; read in pieces (a clip can be large).
pub(crate) fn file_sha256(path: &Path) -> Result<String, PipelineError> {
    use sha2::{Digest, Sha256};
    use std::io::Read;
    let mut file = std::fs::File::open(path).map_err(|e| io_error(path, e))?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 1 << 20];
    loop {
        let n = file.read(&mut buf).map_err(|e| io_error(path, e))?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn record_error(path: &Path, msg: impl std::fmt::Display) -> PipelineError {
    PipelineError::usage(format!("recording {}: {msg}", path.display()))
}

/// Writes `bytes` to `path` through a temporary file beside it and a rename.
fn write_replacing(path: &Path, bytes: &[u8]) -> Result<(), PipelineError> {
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(|e| io_error(&tmp, e))?;
    std::fs::rename(&tmp, path).map_err(|e| io_error(path, e))
}

impl Recorder {
    /// Creates the directory and writes `record.json` without frames; one that cannot be written
    /// fails `configure` (code 4), and so does a `record.json` no recording wrote (code 2).
    pub fn create(
        spec: RecordSpec,
        library: &FontLibrary,
        width: u32,
        height: u32,
        fps: u32,
        composition: &str,
    ) -> Result<Self, PipelineError> {
        std::fs::create_dir_all(&spec.dir).map_err(|e| io_error(&spec.dir, e))?;
        let file = spec.dir.join(HEADER);
        if std::fs::symlink_metadata(&file).is_ok()
            && read_json(&file).ok().is_none_or(|v| v["format"] != FORMAT)
        {
            return Err(PipelineError::usage(format!(
                "--record: {} is no recording of oxtrope, and --record replaces the {HEADER} there; \
                 name another folder",
                file.display()
            )));
        }
        let header = json!({
            "format": FORMAT,
            "version": VERSION,
            "engine": env!("CARGO_PKG_VERSION"),
            "composition": composition,
            "width": width,
            "height": height,
            "fps": fps,
            "transparent": spec.transparent,
            "font_dirs": spec.font_dirs,
            "directory_fonts": library.directory_files().into_iter().map(|path| Ok(json!({
                "path": path, "sha256": file_sha256(path)?,
            }))).collect::<Result<Vec<_>, PipelineError>>()?,
            "fonts": spec.fonts.iter().map(|(family, path, weight)| Ok(json!({
                "family": family, "path": path, "weight": weight, "sha256": file_sha256(path)?,
            }))).collect::<Result<Vec<_>, PipelineError>>()?,
        });
        let r = Self {
            spec,
            header,
            frames: Vec::new(),
            clips: HashMap::new(),
        };
        r.write_header()?;
        Ok(r)
    }

    fn write_header(&self) -> Result<(), PipelineError> {
        let mut header = self.header.clone();
        header["frames"] = json!(self.frames);
        let text = serde_json::to_string_pretty(&header)
            .map_err(|e| PipelineError::internal(format!("{HEADER}: {e}")))?;
        write_replacing(&self.spec.dir.join(HEADER), text.as_bytes())
    }

    /// Records frame `f` into `<dir>/<frame>/` and adds it to `record.json`; a file that cannot be
    /// written is code 4.
    pub fn frame(
        &mut self,
        compositor: &Compositor,
        f: &DumpFrame<'_>,
        gpu_wait: Duration,
    ) -> Result<(), PipelineError> {
        let out = RECORD.open(&self.spec.dir, f.frame_idx)?;
        let ctx = ErrorContext {
            frame: Some(f.frame_idx),
            ..ErrorContext::default()
        };
        let write = |name: &str, bytes: &[u8]| out.write(name, bytes);
        // Each image once per frame, by its allocation.
        let mut images: HashMap<*const ImagePixels, String> = HashMap::new();
        let mut image = |px: &Arc<ImagePixels>| -> Result<String, PipelineError> {
            if let Some(name) = images.get(&Arc::as_ptr(px)) {
                return Ok(name.clone());
            }
            let name = format!("image-{}.png", images.len());
            let PixelData::Rgba8(rgba) = &px.data;
            write(
                &name,
                &oxtrope_encode::rgba_png(px.width, px.height, rgba, ctx)?,
            )?;
            images.insert(Arc::as_ptr(px), name.clone());
            Ok(name)
        };

        let mut svg_files = SvgFiles::default();

        let mut stages = Vec::with_capacity(f.stages.len());
        for stage in f.stages {
            let file = if stage.width == 0 || stage.height == 0 {
                None
            } else {
                let name = format!("stage-{}-{}.png", stage.stage_id, stage.seq);
                let rows = read_slot_rows(&stage.slot, stage.width, stage.height)?;
                write(
                    &name,
                    &oxtrope_encode::rgba_png(
                        stage.width,
                        stage.height,
                        &flip_rows(&rows, stage.width),
                        ctx,
                    )?,
                )?;
                Some(name)
            };
            stages.push(json!({
                "stage_id": stage.stage_id,
                "slot_id": stage.slot_id,
                "seq": stage.seq,
                "frame_index": stage.frame_index,
                "width": stage.width,
                "height": stage.height,
                "slot": [stage.slot.width(), stage.slot.height()],
                "grade": stage.grade.map(|g| json!({
                    "saturate": g.saturate, "contrast": g.contrast, "vignette": g.vignette,
                    "lift": g.lift, "lift_rgb": g.lift_rgb,
                })),
                "file": file,
            }));
        }

        let mut layers = Vec::with_capacity(f.layers.len());
        for (i, layer) in f.layers.iter().enumerate() {
            let payload = match &layer.payload {
                LayerPayload::Solid { rgba } => json!({ "kind": "Solid", "rgba": rgba }),
                LayerPayload::Svg {
                    bytes,
                    images: hrefs,
                    ..
                } => {
                    let name = format!("layer-{i}.svg");
                    write(&name, bytes)?;
                    let by_href = svg_images(hrefs, &mut image, &write, &mut svg_files)?;
                    json!({ "kind": "Svg", "svg": name, "images": by_href })
                }
                LayerPayload::Sprite(s) => json!({
                    "kind": "Sprite",
                    "src": image(&s.src)?,
                    "mask": s.mask.as_ref().map(&mut image).transpose()?,
                    "uv": s.uv, "transform": s.transform, "tint": s.tint, "nearest": s.nearest,
                    "repeat": s.repeat,
                }),
                LayerPayload::Video(v) => json!({
                    "kind": "Video",
                    "src": v.path,
                    "sha256": match self.clips.get(&v.path) {
                        Some(hash) => hash.clone(),
                        None => {
                            let hash = file_sha256(&v.path)?;
                            self.clips.insert(v.path.clone(), hash.clone());
                            hash
                        }
                    },
                    "instance_id": v.instance_id, "source_frame": v.frame,
                    "fit": match v.fit {
                        VideoFit::Contain => "contain", VideoFit::Fill => "fill", VideoFit::Cover => "cover",
                    },
                    "size": [v.size.0, v.size.1], "turn": v.turn, "box": [v.box_size.0, v.box_size.1],
                }),
                LayerPayload::Stage { stage } => json!({ "kind": "Stage3d", "stage": stage }),
                LayerPayload::Backdrop => json!({ "kind": "Backdrop" }),
            };
            let mut entry = json!({
                "path": layer.path,
                "shot_idx": layer.shot_idx,
                "group": layer.group,
                "dst_rect": layer.dst_rect,
                "opacity": layer.opacity,
                "blend": layer.blend.name(),
                "box_transform": layer.box_transform,
                "clip": layer.clip.iter().map(crate::dump::clip_json).collect::<Vec<_>>(),
            });
            crate::dump::projective_json(&mut entry, layer);
            if let (Value::Object(e), Value::Object(p)) = (&mut entry, payload) {
                for (k, v) in p {
                    // A payload field never takes the name of a layer field.
                    debug_assert!(!e.contains_key(&k), "{k}");
                    e.insert(k, v);
                }
            }
            layers.push(entry);
        }

        // The frame as the PNG sink writes it: the same input composited for its target.
        let lowered = lower(
            f.width, f.height, f.groups, f.layers, f.rasters, f.stages, f.videos,
        );
        let input = CompositeInput {
            shots: f.shots,
            groups: &lowered.groups,
            filters: &lowered.filters,
            layers: &lowered.layers,
            clips: &lowered.clips,
            textures: &lowered.textures,
            stages: f.stages,
            videos: &lowered.videos,
        };
        let row = f.width as usize * 4;
        let mut bgra = vec![0; row * f.height as usize];
        compositor.composite_into_within(
            &input,
            OutputTarget::Bgra8 {
                premultiplied: false,
            },
            f.width,
            f.height,
            &mut bgra,
            gpu_wait,
        )?;
        let png = oxtrope_encode::bgra_png(
            f.width,
            f.height,
            self.spec.transparent,
            bgra.chunks_exact(row.max(1)),
            ctx,
        )?;
        write(FRAME_PNG, &png)?;

        let packet = json!({
            "frame": f.frame_idx,
            "shots": f.shots.iter().map(|s| json!({
                "x": s.x, "y": s.y, "scale": s.scale, "opacity": s.opacity, "isolated": s.isolated,
                "blend": s.blend.name(),
            })).collect::<Vec<_>>(),
            "groups": f.groups.iter().map(crate::dump::group_json).collect::<Vec<_>>(),
            "layers": layers,
            "stages": stages,
        });
        let text = serde_json::to_string_pretty(&packet)
            .map_err(|e| PipelineError::internal(format!("{PACKET}: {e}")))?;
        write(PACKET, text.as_bytes())?;
        self.frames.retain(|&n| n != f.frame_idx);
        self.frames.push(f.frame_idx);
        self.write_header()
    }
}

/// RGBA8 rows `width` px wide in the other vertical order.
fn flip_rows(rgba: &[u8], width: u32) -> Vec<u8> {
    let row = width as usize * 4;
    rgba.chunks_exact(row.max(1))
        .rev()
        .flatten()
        .copied()
        .collect()
}

/// A recording read back (`oxtrope replay`).
#[derive(Debug)]
pub struct Recording {
    pub dir: PathBuf,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub transparent: bool,
    pub composition: String,
    /// Replay uses the same database whose directory files were checked.
    pub(crate) library: Arc<FontLibrary>,
    /// In drawing order.
    pub frames: Vec<u32>,
    /// The clip files checked against their recorded SHA-256 so far.
    checked: std::cell::RefCell<HashMap<PathBuf, String>>,
}

/// Refuses `path` when its SHA-256 is not `recorded` (code 2, naming the file).
fn check_file(path: &Path, recorded: &str, what: &str) -> Result<String, PipelineError> {
    let now = file_sha256(path)?;
    if now != recorded {
        return Err(PipelineError::usage(format!(
            "{what} {} changed since it was recorded: SHA-256 {now}, the recording has {recorded}; \
             the replay would draw other pixels",
            path.display()
        )));
    }
    Ok(now)
}

/// Field access on the JSON of a recording: a missing or mistyped field names the file and the
/// field (code 2: the recording is the replay's input).
struct Doc<'a> {
    file: &'a Path,
}

impl Doc<'_> {
    fn err(&self, field: &str, want: &str) -> PipelineError {
        record_error(self.file, format!("{field}: expected {want}"))
    }
    fn get<'v>(&self, v: &'v Value, field: &str) -> Result<&'v Value, PipelineError> {
        v.get(field).ok_or_else(|| self.err(field, "a value"))
    }
    fn f64(&self, v: &Value, field: &str) -> Result<f64, PipelineError> {
        self.get(v, field)?
            .as_f64()
            .ok_or_else(|| self.err(field, "a number"))
    }
    fn u64(&self, v: &Value, field: &str) -> Result<u64, PipelineError> {
        self.get(v, field)?
            .as_u64()
            .ok_or_else(|| self.err(field, "an integer >= 0"))
    }
    fn u32(&self, v: &Value, field: &str) -> Result<u32, PipelineError> {
        u32::try_from(self.u64(v, field)?).map_err(|_| self.err(field, "a 32-bit integer"))
    }
    fn bool(&self, v: &Value, field: &str) -> Result<bool, PipelineError> {
        self.get(v, field)?
            .as_bool()
            .ok_or_else(|| self.err(field, "true or false"))
    }
    fn str<'v>(&self, v: &'v Value, field: &str) -> Result<&'v str, PipelineError> {
        self.get(v, field)?
            .as_str()
            .ok_or_else(|| self.err(field, "a string"))
    }
    /// A `blend` keyword; absent = `normal` (a layer other than a `Sprite`, a group or a panel, as
    /// in older recordings; a `Sprite`'s own `blend` is a field of its layer entry there too, so it
    /// reads here).
    fn blend(&self, v: &Value) -> Result<Blend, PipelineError> {
        match v.get("blend") {
            None => Ok(Blend::Normal),
            Some(b) => b
                .as_str()
                .and_then(Blend::from_name)
                .ok_or_else(|| self.err("blend", "a blend mode")),
        }
    }
    /// A group; its effects absent = none, as in older recordings.
    fn group(&self, g: &Value) -> Result<OwnedGroup, PipelineError> {
        let mask = match g.get("mask") {
            None => None,
            Some(m) => Some(GroupMask {
                group: self.u32(m, "group")?,
                luma: match self.str(m, "mode")? {
                    "alpha" => false,
                    "luma" => true,
                    _ => return Err(self.err("mode", "alpha or luma")),
                },
                destination_out: match self.str(m, "op")? {
                    "source-in" => false,
                    "destination-out" => true,
                    _ => return Err(self.err("op", "source-in or destination-out")),
                },
            }),
        };
        let f32s = |v: &Value, field: &str| -> Result<f32, PipelineError> {
            Ok(self.f64(v, field)? as f32)
        };
        let filters = match g.get("filters") {
            None => Vec::new(),
            Some(_) => self
                .array(g, "filters")?
                .iter()
                .map(|f| {
                    Ok(match self.str(f, "kind")? {
                        "colorMatrix" => GroupFilter::ColorMatrix(
                            self.floats::<20>(f, "matrix")?.map(|v| v as f32),
                        ),
                        "blur" => GroupFilter::Blur {
                            sigma: f32s(f, "sigma")?,
                        },
                        "dropShadow" => GroupFilter::DropShadow {
                            offset: self.floats::<2>(f, "offset")?.map(|v| v as f32),
                            sigma: f32s(f, "sigma")?,
                            color: self.floats::<4>(f, "rgba")?.map(|v| v as f32),
                        },
                        _ => return Err(self.err("kind", "colorMatrix, blur or dropShadow")),
                    })
                })
                .collect::<Result<_, PipelineError>>()?,
        };
        let clip = match g.get("clip") {
            None => Vec::new(),
            Some(_) => self
                .array(g, "clip")?
                .iter()
                .map(|c| self.clip(c))
                .collect::<Result<_, PipelineError>>()?,
        };
        Ok(OwnedGroup {
            group: LayerGroup {
                parent: self.u32(g, "parent")?,
                opacity: self.f64(g, "opacity")?,
                blend: self.blend(g)?,
                mask,
                backdrop: match g.get("backdrop_blur") {
                    None => 0.0,
                    Some(_) => f32s(g, "backdrop_blur")?,
                },
                ..LayerGroup::default()
            },
            filters,
            clip,
        })
    }
    fn array<'v>(&self, v: &'v Value, field: &str) -> Result<&'v Vec<Value>, PipelineError> {
        self.get(v, field)?
            .as_array()
            .ok_or_else(|| self.err(field, "an array"))
    }
    /// One clip (`dump::clip_json`): its row `w` absent = affine (a recording without perspective).
    fn clip(&self, c: &Value) -> Result<LayerClip, PipelineError> {
        Ok(LayerClip {
            transform: self.floats(c, "transform")?,
            size: self.floats(c, "size")?,
            radius: self.f64(c, "radius")?,
            w: self.floats_or(c, "w", oxtrope_core::W_AFFINE)?,
        })
    }

    /// `field`'s numbers, `default` when it is absent.
    fn floats_or<const N: usize>(
        &self,
        v: &Value,
        field: &str,
        default: [f64; N],
    ) -> Result<[f64; N], PipelineError> {
        match v.get(field) {
            None => Ok(default),
            Some(_) => self.floats(v, field),
        }
    }

    fn floats<const N: usize>(&self, v: &Value, field: &str) -> Result<[f64; N], PipelineError> {
        let a = self.array(v, field)?;
        let want = || self.err(field, &format!("{N} numbers"));
        if a.len() != N {
            return Err(want());
        }
        let mut out = [0.0; N];
        for (o, x) in out.iter_mut().zip(a) {
            *o = x.as_f64().ok_or_else(want)?;
        }
        Ok(out)
    }
}

fn read_json(path: &Path) -> Result<Value, PipelineError> {
    let text = std::fs::read(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            record_error(path, "no such file: not a --record recording")
        }
        _ => io_error(path, e),
    })?;
    serde_json::from_slice(&text).map_err(|e| record_error(path, e))
}

impl Recording {
    /// Reads `<dir>/record.json`; a missing or malformed file, or another version, is code 2.
    pub fn open(dir: &Path) -> Result<Self, PipelineError> {
        let file = dir.join(HEADER);
        let v = read_json(&file)?;
        let d = Doc { file: &file };
        if v.get("format").and_then(Value::as_str) != Some(FORMAT) {
            return Err(d.err("format", &format!("{FORMAT:?}")));
        }
        let version = d.u64(&v, "version")?;
        if version != VERSION {
            return Err(record_error(
                &file,
                format!("version {version}; this build reads version {VERSION}"),
            ));
        }
        let paths = |field: &str| -> Result<Vec<PathBuf>, PipelineError> {
            d.array(&v, field)?
                .iter()
                .map(|p| {
                    p.as_str()
                        .map(PathBuf::from)
                        .ok_or_else(|| d.err(field, "paths"))
                })
                .collect()
        };
        let font_dirs = paths("font_dirs")?;
        // A pre-manifest v1 recording with fontDirs cannot be verified even
        // when those directories are empty now.
        let manifest = match v.get("directory_fonts") {
            Some(_) => d.array(&v, "directory_fonts")?.as_slice(),
            None if font_dirs.is_empty() => &[],
            None => {
                return Err(record_error(
                    &file,
                    "missing hashes for fontDirs; record again",
                ));
            }
        };
        let mut registry = FontRegistry::new(font_dirs);
        for f in d.array(&v, "fonts")? {
            let path = Path::new(d.str(f, "path")?);
            check_file(path, d.str(f, "sha256")?, "font file")?;
            registry.register(d.str(f, "family")?, path, d.str(f, "weight")?)?;
        }
        let library = registry.library();
        let mut current = library.directory_files();
        for entry in manifest {
            let path = Path::new(d.str(entry, "path")?);
            if !current.remove(path) {
                return Err(record_error(
                    path,
                    "recorded font file missing or no longer loadable",
                ));
            }
            check_file(path, d.str(entry, "sha256")?, "font file")?;
        }
        if let Some(path) = current.first() {
            return Err(record_error(
                path,
                "font file absent from the recording; record again",
            ));
        }
        let frames = d
            .array(&v, "frames")?
            .iter()
            .map(|n| {
                n.as_u64()
                    .and_then(|n| u32::try_from(n).ok())
                    .ok_or_else(|| d.err("frames", "frame numbers"))
            })
            .collect::<Result<_, _>>()?;
        Ok(Self {
            dir: dir.to_path_buf(),
            width: d.u32(&v, "width")?,
            height: d.u32(&v, "height")?,
            fps: d.u32(&v, "fps")?,
            transparent: d.bool(&v, "transparent")?,
            composition: d.str(&v, "composition")?.to_owned(),
            library,
            frames,
            checked: std::cell::RefCell::default(),
        })
    }

    /// The `FrameJob` of recorded frame `frame`: its layers with their pixels read back, and each
    /// stage frame in a new slot on `device` of the recorded slot size, its active sub-rect
    /// holding the recorded bytes and its fence already at its `seq`.
    pub fn frame_job(&self, frame: u32, device: &GpuDevice) -> Result<FrameJob, PipelineError> {
        let dir = self.dir.join(frame.to_string());
        let file = dir.join(PACKET);
        let v = read_json(&file)?;
        let d = Doc { file: &file };
        let mut images: HashMap<String, Arc<ImagePixels>> = HashMap::new();
        let mut image = |name: &str| -> Result<Arc<ImagePixels>, PipelineError> {
            if let Some(px) = images.get(name) {
                return Ok(px.clone());
            }
            let (width, height, rgba) = read_rgba_png(&dir.join(name))?;
            let px = Arc::new(ImagePixels {
                width,
                height,
                data: PixelData::Rgba8(rgba),
            });
            images.insert(name.to_owned(), px.clone());
            Ok(px)
        };
        let shots = d
            .array(&v, "shots")?
            .iter()
            .map(|s| {
                Ok(PanelTransform {
                    x: d.f64(s, "x")?,
                    y: d.f64(s, "y")?,
                    scale: d.f64(s, "scale")?,
                    opacity: d.f64(s, "opacity")?,
                    // Absent = a `<Shot>` (older recordings).
                    isolated: match s.get("isolated") {
                        None => true,
                        Some(_) => d.bool(s, "isolated")?,
                    },
                    blend: d.blend(s)?,
                })
            })
            .collect::<Result<_, PipelineError>>()?;
        let groups = d
            .array(&v, "groups")?
            .iter()
            .map(|g| d.group(g))
            .collect::<Result<_, PipelineError>>()?;
        let mut stages = Vec::new();
        for s in d.array(&v, "stages")? {
            let (width, height) = (d.u32(s, "width")?, d.u32(s, "height")?);
            let [bw, bh] = d.floats::<2>(s, "slot")?;
            let seq = d.u64(s, "seq")?;
            let slot_id = d.u32(s, "slot_id")?;
            let slot = new_slot(device, slot_id, bw as u32, bh as u32)?;
            if let Some(name) = s.get("file").and_then(Value::as_str) {
                let (w, h, rgba) = read_rgba_png(&dir.join(name))?;
                if (w, h) != (width, height) {
                    return Err(record_error(
                        &dir.join(name),
                        format!("{w}x{h} px for a {width}x{height} stage frame"),
                    ));
                }
                write_slot_rows(&slot, width, height, &flip_rows(&rgba, width))?;
            }
            let ready = new_fence(device)?;
            ready.signal(seq);
            let grade = match s.get("grade") {
                None | Some(Value::Null) => None,
                Some(g) => Some(GradeParams {
                    saturate: d.f64(g, "saturate")?,
                    contrast: d.f64(g, "contrast")?,
                    vignette: d.f64(g, "vignette")?,
                    lift: d.f64(g, "lift")?,
                    lift_rgb: d.floats(g, "lift_rgb")?,
                }),
            };
            stages.push(GpuFrameHandle {
                slot: Arc::new(slot),
                stage_id: d.u32(s, "stage_id")?,
                slot_id,
                seq,
                frame_index: d.u32(s, "frame_index")?,
                width,
                height,
                pixel_format: PixelFormat::Rgba8Unorm,
                ready,
                grade,
            });
        }
        let mut layers = Vec::new();
        let mut svg_docs = HashMap::new();
        for l in d.array(&v, "layers")? {
            let payload = match d.str(l, "kind")? {
                "Solid" => LayerPayload::Solid {
                    rgba: d.floats(l, "rgba")?,
                },
                "Svg" => {
                    let name = d.str(l, "svg")?;
                    let path = dir.join(name);
                    let bytes = std::fs::read(&path).map_err(|e| io_error(&path, e))?;
                    let hrefs =
                        read_svg_images(&d, &dir, d.get(l, "images")?, &mut image, &mut svg_docs)?;
                    LayerPayload::Svg {
                        bytes,
                        images: hrefs,
                        size: match l.get("raster_size") {
                            None => None,
                            Some(_) => {
                                let [w, h] = d.floats::<2>(l, "raster_size")?;
                                Some([w as u32, h as u32])
                            }
                        },
                    }
                }
                "Sprite" => LayerPayload::Sprite(SpriteLayer {
                    src: image(d.str(l, "src")?)?,
                    mask: match l.get("mask") {
                        None | Some(Value::Null) => None,
                        Some(m) => Some(image(
                            m.as_str().ok_or_else(|| d.err("mask", "a file name"))?,
                        )?),
                    },
                    uv: d.floats(l, "uv")?,
                    transform: d.floats(l, "transform")?,
                    tint: d.floats(l, "tint")?,
                    nearest: d.bool(l, "nearest")?,
                    repeat: d.bool(l, "repeat")?,
                }),
                "Video" => {
                    let [sw, sh] = d.floats::<2>(l, "size")?;
                    let [bw, bh] = d.floats::<2>(l, "box")?;
                    let path = PathBuf::from(d.str(l, "src")?);
                    let recorded = d.str(l, "sha256")?;
                    let known = self
                        .checked
                        .borrow()
                        .get(&path)
                        .is_some_and(|h| h == recorded);
                    if !known {
                        let hash = check_file(&path, recorded, "clip file")?;
                        self.checked.borrow_mut().insert(path.clone(), hash);
                    }
                    LayerPayload::Video(VideoLayer {
                        path,
                        instance_id: d.u32(l, "instance_id")?,
                        frame: d.f64(l, "source_frame")?,
                        fit: match d.str(l, "fit")? {
                            "contain" => VideoFit::Contain,
                            "fill" => VideoFit::Fill,
                            "cover" => VideoFit::Cover,
                            _ => return Err(d.err("fit", "contain, fill or cover")),
                        },
                        size: (sw as u32, sh as u32),
                        turn: d.floats(l, "turn")?,
                        box_size: (bw, bh),
                    })
                }
                "Stage3d" => LayerPayload::Stage {
                    stage: d.u32(l, "stage")?,
                },
                "Backdrop" => LayerPayload::Backdrop,
                _ => return Err(d.err("kind", "Solid, Svg, Sprite, Video, Stage3d or Backdrop")),
            };
            let clip = d
                .array(l, "clip")?
                .iter()
                .map(|c| d.clip(c))
                .collect::<Result<_, PipelineError>>()?;
            let shot_idx = u8::try_from(d.u64(l, "shot_idx")?)
                .map_err(|_| d.err("shot_idx", "a panel index"))?;
            layers.push(OwnedLayer {
                shot_idx,
                group: d.u32(l, "group")?,
                dst_rect: d.floats(l, "dst_rect")?,
                opacity: d.f64(l, "opacity")?,
                blend: d.blend(l)?,
                box_transform: d.floats(l, "box_transform")?,
                box_w: d.floats_or(l, "box_w", oxtrope_core::W_AFFINE)?,
                clip,
                path: d.str(l, "path")?.to_owned(),
                payload,
            });
        }
        Ok(FrameJob {
            frame_idx: frame,
            shots,
            groups,
            layers,
            stages,
        })
    }
}

/// An 8-bit RGBA PNG as written by `rgba_png`: its size and rows, without any conversion.
fn read_rgba_png(path: &Path) -> Result<(u32, u32, Vec<u8>), PipelineError> {
    let file = std::fs::File::open(path).map_err(|e| io_error(path, e))?;
    let mut decoder = png::Decoder::new(std::io::BufReader::new(file));
    decoder.set_transformations(png::Transformations::IDENTITY);
    let mut reader = decoder.read_info().map_err(|e| record_error(path, e))?;
    let info = reader.info();
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return Err(record_error(path, "not an 8-bit RGBA PNG"));
    }
    let (width, height) = (info.width, info.height);
    let mut rgba = vec![0; width as usize * height as usize * 4];
    reader
        .next_frame(&mut rgba)
        .map_err(|e| record_error(path, e))?;
    Ok((width, height, rgba))
}

/// Writes one file of a recorded frame.
type WriteFile<'a> = dyn Fn(&str, &[u8]) -> Result<(), PipelineError> + 'a;

/// The SVG image documents a frame recorded, by identity: each written once.
#[derive(Default)]
struct SvgFiles {
    written: HashMap<*const SvgDocument, String>,
}

/// The `images` of an `Svg` layer or SVG image as recorded: a raster's PNG file name (`image`),
/// an SVG image's `{ "svg", "label", "images" }` with its document in `image-svg-<n>.svg`; a
/// document already written in the frame (the same `Arc`) is `{ "svg" }` alone, so a DAG of
/// documents is recorded in linear size.
fn svg_images(
    hrefs: &HashMap<String, SvgImage>,
    image: &mut dyn FnMut(&Arc<ImagePixels>) -> Result<String, PipelineError>,
    write: &WriteFile<'_>,
    files: &mut SvgFiles,
) -> Result<BTreeMap<String, Value>, PipelineError> {
    let mut by_href = BTreeMap::new();
    for (href, source) in hrefs {
        let value = match source {
            SvgImage::Pixels(px) => Value::String(image(px)?),
            SvgImage::Document(doc) => {
                if let Some(name) = files.written.get(&Arc::as_ptr(doc)) {
                    by_href.insert(href.clone(), json!({ "svg": name }));
                    continue;
                }
                let name = format!("image-svg-{}.svg", files.written.len());
                files.written.insert(Arc::as_ptr(doc), name.clone());
                write(&name, &doc.bytes)?;
                let inner = svg_images(&doc.images, image, write, files)?;
                json!({ "svg": name, "label": doc.label, "images": inner })
            }
        };
        by_href.insert(href.clone(), value);
    }
    Ok(by_href)
}

/// [`svg_images`] read back.
fn read_svg_images(
    d: &Doc<'_>,
    dir: &Path,
    images: &Value,
    image: &mut dyn FnMut(&str) -> Result<Arc<ImagePixels>, PipelineError>,
    docs: &mut HashMap<String, Arc<SvgDocument>>,
) -> Result<HashMap<String, SvgImage>, PipelineError> {
    let mut hrefs = HashMap::new();
    let Some(map) = images.as_object() else {
        return Ok(hrefs);
    };
    for (href, source) in map {
        let resolved = match source {
            Value::String(file) => SvgImage::Pixels(image(file)?),
            Value::Object(_) => {
                let name = d.str(source, "svg")?;
                if let Some(doc) = docs.get(name) {
                    SvgImage::Document(Arc::clone(doc))
                } else {
                    let path = dir.join(name);
                    let bytes = std::fs::read(&path).map_err(|e| io_error(&path, e))?;
                    let doc = Arc::new(SvgDocument::new(
                        bytes.into(),
                        read_svg_images(d, dir, d.get(source, "images")?, image, docs)?,
                        d.str(source, "label")?.to_owned(),
                    ));
                    docs.insert(name.to_owned(), Arc::clone(&doc));
                    SvgImage::Document(doc)
                }
            }
            _ => return Err(d.err("images", "file names or SVG images")),
        };
        hrefs.insert(href.clone(), resolved);
    }
    Ok(hrefs)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fresh_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ox-record-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn pixels(width: u32, height: u32, seed: u8) -> Arc<ImagePixels> {
        let data = (0..width * height * 4)
            .map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed))
            .collect();
        Arc::new(ImagePixels {
            width,
            height,
            data: PixelData::Rgba8(data),
        })
    }

    #[test]
    fn replay_checks_directory_fonts_before_drawing() {
        let root = fresh_dir("directory-fonts");
        let dir = root.join("fonts");
        let nested = dir.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let rec = root.join("rec");
        let path = nested.join("font.ttf");
        let bytes = include_bytes!("../../oxtrope-compositor/src/fonts/testdata/marks.ttf");
        std::fs::write(&path, bytes).unwrap();
        Recorder::create(
            RecordSpec {
                dir: rec.clone(),
                font_dirs: vec![dir.clone()],
                fonts: vec![],
                transparent: false,
            },
            &FontRegistry::new(vec![dir.clone()]).library(),
            40,
            20,
            24,
            "Comp",
        )
        .unwrap();
        std::fs::write(dir.join("notes.txt"), "not a font").unwrap();
        Recording::open(&rec).unwrap();
        let refused = |file: &Path| {
            let e = Recording::open(&rec).expect_err("changed font set");
            assert_eq!(e.exit_code(), 2, "{e}");
            assert!(e.to_string().contains(&file.display().to_string()), "{e}");
            e.to_string()
        };
        // Change the low byte of head.modified in marks.ttf. This preserves
        // both the file length and the face loaded by fontdb.
        let mut changed = bytes.to_vec();
        changed[188 + 35] ^= 1;
        std::fs::write(&path, changed).unwrap();
        let message = refused(&path);
        assert!(message.contains("SHA-256"), "{message}");
        std::fs::remove_file(&path).unwrap();
        refused(&path);
        std::fs::write(&path, bytes).unwrap();
        let added = dir.join("added.ttf");
        std::fs::write(&added, bytes).unwrap();
        refused(&added);

        // A v1 header without directory hashes is safe only without configured
        // directories. The current directory could be empty after a deletion.
        std::fs::remove_dir_all(&dir).unwrap();
        let file = rec.join(HEADER);
        let mut legacy = read_json(&file).unwrap();
        legacy.as_object_mut().unwrap().remove("directory_fonts");
        std::fs::write(&file, legacy.to_string()).unwrap();
        let e = Recording::open(&rec).unwrap_err();
        assert_eq!(e.exit_code(), 2);
        assert!(e.to_string().contains("record again"), "{e}");
        legacy["font_dirs"] = json!([]);
        std::fs::write(&file, legacy.to_string()).unwrap();
        Recording::open(&rec).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_record_json_of_someone_else_is_refused_and_stays() {
        let dir = fresh_dir("foreign-header");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(HEADER);
        let create = || {
            let spec = RecordSpec {
                dir: dir.clone(),
                font_dirs: vec![],
                fonts: vec![],
                transparent: false,
            };
            Recorder::create(spec, &FontRegistry::new(vec![]).library(), 4, 2, 24, "Comp")
        };
        for text in [r#"{ "artist": "me" }"#, "[]", "no JSON"] {
            std::fs::write(&file, text).unwrap();
            let e = create().err().expect(text);
            assert_eq!(e.exit_code(), 2, "{e}");
            assert!(e.to_string().contains(&file.display().to_string()), "{e}");
            assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
        }
        std::fs::remove_file(&file).unwrap();
        create().unwrap();
        create().unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The recording format: every field of the `FrameJob` the compositor gets — shots, groups,
    /// each layer kind with its clip stack, the pixels of images and masks, the stage frames with
    /// their slot, grade and bytes — reads back from a recording bit for bit; `record.json` lists
    /// the frames recorded, in order, once each. (A `Video` layer needs a decoded clip frame to
    /// composite `frame.png`; `tools.test.ts` replays one from the `VideoLayer` engine test
    /// scene.)
    #[test]
    fn a_recorded_frame_reads_back_field_for_field() {
        let device = crate::macos::gpu_device().unwrap();
        let compositor = Compositor::new(&device).unwrap();
        let dir = fresh_dir("roundtrip");
        std::fs::create_dir_all(&dir).unwrap();
        let font = dir.join("a.ttf");
        std::fs::copy(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../oxtrope-compositor/src/fonts/testdata/marks.ttf"),
            &font,
        )
        .unwrap();
        let spec = RecordSpec {
            dir: dir.join("rec"),
            font_dirs: vec![PathBuf::from("/fonts")],
            fonts: vec![("Fam".to_owned(), font.clone(), "100 900".to_owned())],
            transparent: true,
        };
        let mut rec = Recorder::create(
            spec,
            &FontRegistry::new(vec![]).library(),
            40,
            20,
            24,
            "Comp",
        )
        .unwrap();

        // A stage frame of 10 × 6 in a 64 × 32 slot, rows in GL order.
        let slot = new_slot(&device, 3, 64, 32).unwrap();
        let rows: Vec<u8> = (0..10 * 6 * 4).map(|i| (i * 7 % 256) as u8).collect();
        write_slot_rows(&slot, 10, 6, &rows).unwrap();
        let ready = new_fence(&device).unwrap();
        ready.signal(5);
        let stage = GpuFrameHandle {
            slot: Arc::new(slot),
            stage_id: 2,
            slot_id: 3,
            seq: 5,
            frame_index: 7,
            width: 10,
            height: 6,
            pixel_format: PixelFormat::Rgba8Unorm,
            ready,
            grade: Some(GradeParams {
                saturate: 1.25,
                contrast: 0.1 + 0.2,
                vignette: 0.5,
                lift: 0.125,
                lift_rgb: [0.1, 0.2, 0.3],
            }),
        };
        let shared = pixels(3, 2, 1);
        let layer = |payload: LayerPayload, i: u32| OwnedLayer {
            shot_idx: (i % 2) as u8,
            group: i % 3,
            dst_rect: [0.1 * f64::from(i), 1.0 / 3.0, 17.5, 9.25],
            opacity: 0.7,
            blend: Blend::ALL[i as usize % Blend::ALL.len()],
            box_transform: [1.0, 0.1, -0.2, 0.9, 0.3, 1e-9],
            box_w: oxtrope_core::W_AFFINE,
            clip: (0..i % 3)
                .map(|k| LayerClip {
                    transform: [1.0, 0.0, 0.0, 1.0, f64::from(k), -2.5],
                    size: [12.0, 7.0 / 3.0],
                    radius: 0.75,
                    w: oxtrope_core::W_AFFINE,
                })
                .collect(),
            path: format!("Group[0] > Layer[{i}]"),
            payload,
        };
        // An SVG image whose own `<image>` is the file the `Sprite` draws (one entry per map: the
        // `Debug` comparison below does not depend on the map order), drawn by two `Svg` layers.
        let b_svg = SvgImage::Document(Arc::new(SvgDocument::new(
            b"<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>"
                .as_slice()
                .into(),
            HashMap::from([("a.png".to_owned(), SvgImage::Pixels(shared.clone()))]),
            "/p/b.svg".to_owned(),
        )));
        let svg_layer = |i| {
            layer(
                LayerPayload::Svg {
                    bytes: b"<svg xmlns='http://www.w3.org/2000/svg'/>".to_vec(),
                    images: HashMap::from([("asset://b.svg".to_owned(), b_svg.clone())]),
                    size: None,
                },
                i,
            )
        };
        let mut layers = vec![
            layer(
                LayerPayload::Solid {
                    rgba: [0.1, 0.2, 0.3, 0.4],
                },
                0,
            ),
            svg_layer(1),
            layer(
                LayerPayload::Sprite(SpriteLayer {
                    src: shared.clone(),
                    mask: Some(pixels(4, 4, 9)),
                    uv: [0.0, 0.25, 1.0, 0.75],
                    transform: [0.5, 0.0, 0.0, 0.5, 0.25, 0.125],
                    tint: [1.0, 0.5, 0.25, 0.5],
                    nearest: true,
                    repeat: true,
                }),
                2,
            ),
            svg_layer(3),
            layer(LayerPayload::Stage { stage: 0 }, 4),
        ];
        // Random finite bit patterns (every exponent, subnormals included) in every float field of
        // a layer: `Svg` layers without a raster, which the compositor does not draw, so any value
        // is recorded; its clip stack is lowered all the same, so the clip values stay within the
        // `f32` range the kernel takes (sizes and radii ≥ 0). 200 layers × 38 fields.
        let seed = std::cell::Cell::new(0x9e37_79b9_7f4a_7c15_u64);
        let random = || loop {
            let mut x = seed.get();
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            seed.set(x);
            let v = f64::from_bits(x);
            if v.is_finite() {
                break v;
            }
        };
        let mut floats = |_| random();
        let mut clip_floats = |_| loop {
            let v = random();
            if v.abs() < 1e30 {
                break v;
            }
        };
        for i in 0..200 {
            layers.push(OwnedLayer {
                shot_idx: 0,
                group: 0,
                dst_rect: std::array::from_fn(&mut floats),
                opacity: floats(0),
                blend: Blend::ALL[i % Blend::ALL.len()],
                box_transform: std::array::from_fn(&mut floats),
                box_w: std::array::from_fn(&mut floats),
                clip: (0..2)
                    .map(|_| LayerClip {
                        transform: std::array::from_fn(&mut clip_floats),
                        size: std::array::from_fn(|i| clip_floats(i).abs()),
                        radius: clip_floats(0).abs(),
                        w: std::array::from_fn(&mut clip_floats),
                    })
                    .collect(),
                path: format!("Random[{i}]"),
                payload: LayerPayload::Svg {
                    bytes: Vec::new(),
                    images: HashMap::new(),
                    size: None,
                },
            });
        }
        let shots = [
            PanelTransform::IDENTITY,
            PanelTransform {
                x: 3.5,
                y: -1.25,
                scale: 0.75,
                opacity: 0.6,
                isolated: true,
                blend: Blend::Overlay,
            },
            PanelTransform::PANEL,
        ];
        // Every group effect round-trips.
        let groups = [
            OwnedGroup {
                group: LayerGroup {
                    parent: 0,
                    opacity: 0.5,
                    blend: Blend::Normal,
                    backdrop: 1.25,
                    ..Default::default()
                },
                filters: vec![
                    GroupFilter::ColorMatrix(std::array::from_fn(|i| i as f32 / 8.0)),
                    GroupFilter::Blur { sigma: 0.75 },
                    GroupFilter::DropShadow {
                        offset: [1.5, -2.0],
                        sigma: 2.0,
                        color: [0.0, 0.125, 0.25, 0.5],
                    },
                ],
                clip: vec![LayerClip {
                    transform: [1.0, 0.0, 0.0, 1.0, -2.0, -3.0],
                    size: [30.0, 12.5],
                    radius: 4.0,
                    w: oxtrope_core::W_AFFINE,
                }],
            },
            OwnedGroup {
                group: LayerGroup {
                    parent: 1,
                    opacity: 1.0 / 3.0,
                    blend: Blend::ColorDodge,
                    mask: Some(GroupMask {
                        group: 3,
                        luma: true,
                        destination_out: true,
                    }),
                    ..Default::default()
                },
                ..Default::default()
            },
            OwnedGroup::from(LayerGroup {
                parent: 2,
                opacity: 1.0,
                ..Default::default()
            }),
        ];
        let stages = [stage];
        let rasters: Vec<Option<oxtrope_compositor::raster::RasterRef>> =
            layers.iter().map(|_| None).collect();
        let frame = |frame_idx| DumpFrame {
            frame_idx,
            width: 40,
            height: 20,
            shots: &shots,
            groups: &groups,
            layers: &layers,
            rasters: &rasters,
            stages: &stages,
            videos: &[],
        };
        for f in [7, 2, 7] {
            rec.frame(&compositor, &frame(f), Duration::from_secs(5))
                .unwrap();
        }

        let back = Recording::open(&dir.join("rec")).unwrap();
        assert_eq!(back.frames, [2, 7]);
        assert_eq!(
            (
                back.width,
                back.height,
                back.fps,
                back.transparent,
                back.composition.as_str()
            ),
            (40, 20, 24, true, "Comp")
        );
        let header = read_json(&dir.join("rec").join(HEADER)).unwrap();
        assert_eq!(header["font_dirs"], json!(["/fonts"]));
        assert_eq!(
            header["fonts"],
            json!([{
                "family": "Fam", "path": font, "weight": "100 900", "sha256": file_sha256(&font).unwrap()
            }])
        );
        let job = back.frame_job(7, &device).unwrap();
        assert_eq!(job.frame_idx, 7);
        // `Debug` of an `f64` is its shortest round-trip form: equal text is equal bits.
        assert_eq!(format!("{:?}", job.shots), format!("{shots:?}"));
        assert_eq!(format!("{:?}", job.groups), format!("{groups:?}"));
        let bits = |l: &OwnedLayer| -> Vec<u64> {
            let mut v: Vec<f64> = l.dst_rect.to_vec();
            v.push(l.opacity);
            v.extend(l.box_transform);
            v.extend(l.box_w);
            for c in &l.clip {
                v.extend(c.transform);
                v.extend(c.size);
                v.push(c.radius);
                v.extend(c.w);
            }
            v.into_iter().map(f64::to_bits).collect()
        };
        let changed = layers
            .iter()
            .zip(&job.layers)
            .flat_map(|(a, b)| bits(a).into_iter().zip(bits(b)))
            .filter(|(a, b)| a != b)
            .count();
        assert_eq!(changed, 0, "floats that did not read back bit for bit");
        assert_eq!(format!("{:?}", job.layers), format!("{layers:?}"));
        // The image both the `Svg` (inside its SVG image) and the `Sprite` draw is one file, read
        // back as one.
        let (LayerPayload::Svg { images, .. }, LayerPayload::Sprite(s)) =
            (&job.layers[1].payload, &job.layers[2].payload)
        else {
            panic!("kinds");
        };
        let SvgImage::Document(doc) = &images["asset://b.svg"] else {
            panic!("an SVG image");
        };
        let SvgImage::Pixels(a) = &doc.images["a.png"] else {
            panic!("pixels");
        };
        assert!(Arc::ptr_eq(a, &s.src));
        // The SVG image both `Svg` layers draw is one document, written once and read back as one.
        let LayerPayload::Svg { images: again, .. } = &job.layers[3].payload else {
            panic!("kinds");
        };
        let SvgImage::Document(doc_again) = &again["asset://b.svg"] else {
            panic!("an SVG image");
        };
        assert!(Arc::ptr_eq(doc, doc_again));
        let svg_files = std::fs::read_dir(dir.join("rec"))
            .unwrap()
            .flat_map(|e| {
                let p = e.unwrap().path();
                if p.is_dir() {
                    std::fs::read_dir(p)
                        .unwrap()
                        .map(|e| e.unwrap().path())
                        .collect()
                } else {
                    vec![p]
                }
            })
            .filter(|p| p.to_string_lossy().contains("image-svg-"))
            .count();
        assert_eq!(svg_files, 2, "one SVG image file per recorded frame");
        let [h] = job.stages.as_slice() else {
            panic!("one stage frame");
        };
        let s = &stages[0];
        assert_eq!(
            (
                h.stage_id,
                h.slot_id,
                h.seq,
                h.frame_index,
                h.width,
                h.height,
                h.grade
            ),
            (
                s.stage_id,
                s.slot_id,
                s.seq,
                s.frame_index,
                s.width,
                s.height,
                s.grade
            )
        );
        assert_eq!((h.slot.width(), h.slot.height()), (64, 32));
        assert_eq!(h.ready.value(), 5);
        assert_eq!(read_slot_rows(&h.slot, 10, 6).unwrap(), rows);
        // A packet of an older recording: no `blend` but a `Sprite`'s own (a field of its layer
        // entry, as the `Sprite` payload is merged into it), no panel `isolated` or `blend`, no
        // group `blend`: the `Sprite` keeps `screen`, the rest reads as `normal` and `<Shot>`s.
        let packet = dir.join("rec").join("7").join(PACKET);
        let mut old: Value = serde_json::from_slice(&std::fs::read(&packet).unwrap()).unwrap();
        for l in old["layers"].as_array_mut().unwrap() {
            let l = l.as_object_mut().unwrap();
            if l["kind"] == "Sprite" {
                l.insert("blend".to_owned(), json!("screen"));
            } else {
                l.remove("blend");
            }
        }
        for key in ["shots", "groups"] {
            for e in old[key].as_array_mut().unwrap() {
                let e = e.as_object_mut().unwrap();
                e.remove("blend");
                e.remove("isolated");
            }
        }
        std::fs::write(&packet, serde_json::to_vec(&old).unwrap()).unwrap();
        let job = back.frame_job(7, &device).unwrap();
        assert_eq!(job.layers[2].blend, Blend::Screen);
        assert!(
            job.layers
                .iter()
                .enumerate()
                .all(|(i, l)| i == 2 || l.blend == Blend::Normal)
        );
        assert!(
            job.shots
                .iter()
                .all(|s| s.isolated && s.blend == Blend::Normal)
        );
        assert!(job.groups.iter().all(|g| g.group.blend == Blend::Normal));
        // A font file changed since the recording: refused with code 2, naming it.
        let mut bytes = std::fs::read(&font).unwrap();
        bytes.push(0);
        std::fs::write(&font, bytes).unwrap();
        let e = Recording::open(&dir.join("rec")).unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        assert!(
            e.to_string()
                .contains(&format!("font file {} changed", font.display())),
            "{e}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
