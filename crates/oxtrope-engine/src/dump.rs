//! `--dump-layers=<dir>`: for each frame, `<dir>/<frame>/` (first cleared of an earlier run's files, `crate::frame_dir`) holds `packet.json` (the
//! frame's shots, groups and layers as the compositor got them, and its stage frames), a PNG of
//! every layer alone (`layer-<i>.png`: the layer drawn by the compositor kernel at the output size
//! with the frame's shots and its groups, straight RGBA; an `Svg` layer also as its document,
//! `layer-<i>.svg`) and a PNG of every stage frame (`stage-<stage_id>-<seq>.png`: the slot's active
//! sub-rect at `W·dpr`, image rows top-down, without its grade). Written on the `compositor` thread
//! after the frame's pass, while the frame's stage slots are still held.

use std::path::Path;
use std::time::Duration;

use oxtrope_compositor::raster::RasterRef;
use oxtrope_compositor::video::FrameRef;
use oxtrope_compositor::{CompositeInput, Compositor, lower, stage_src_uv};
use oxtrope_core::{
    CompositeLayer, ErrorContext, GpuFrameHandle, GroupFilter, LayerClip, LayerPayload,
    OutputTarget, OwnedGroup, OwnedLayer, PanelTransform, PipelineError, VideoFit, W_AFFINE,
};
use serde_json::{Value, json};

use crate::frame_dir::{FrameTool, PACKET};

/// `files`: every file `dump_frame` writes.
pub(crate) const DUMP_LAYERS: FrameTool = FrameTool {
    flag: "--dump-layers",
    mark: ".oxtrope-dump-layers",
    files: &["layer-#.png", "layer-#.svg", "stage-#-#.png", PACKET],
    sized: true,
};

/// The frame being dumped and what the compositor drew it with.
pub(crate) struct DumpFrame<'a> {
    pub frame_idx: u32,
    pub width: u32,
    pub height: u32,
    pub shots: &'a [PanelTransform],
    pub groups: &'a [OwnedGroup],
    pub layers: &'a [OwnedLayer],
    pub rasters: &'a [Option<RasterRef>],
    pub stages: &'a [GpuFrameHandle],
    /// The clip frames of its `Video` layers, in layer order (empty: none).
    pub videos: &'a [Option<FrameRef>],
}

const STRAIGHT: OutputTarget = OutputTarget::Bgra8 {
    premultiplied: false,
};

/// Writes the frame's dump into `<dir>/<frame_idx>/`; a file that cannot be written is code 4.
pub(crate) fn dump_frame(
    compositor: &Compositor,
    dir: &Path,
    f: &DumpFrame<'_>,
    gpu_wait: Duration,
) -> Result<(), PipelineError> {
    let out = DUMP_LAYERS.open(dir, f.frame_idx)?;
    let ctx = ErrorContext {
        frame: Some(f.frame_idx),
        ..ErrorContext::default()
    };
    let write = |name: &str, bytes: &[u8]| out.write(name, bytes);

    let mut stages = Vec::with_capacity(f.stages.len());
    for stage in f.stages {
        // A stage of no px has no image.
        let file = if stage.width == 0 || stage.height == 0 {
            None
        } else {
            let name = format!("stage-{}-{}.png", stage.stage_id, stage.seq);
            let rgba = stage_image(compositor, stage, gpu_wait)?;
            write(
                &name,
                &oxtrope_encode::rgba_png(stage.width, stage.height, &rgba, ctx)?,
            )?;
            Some(name)
        };
        stages.push(json!({
            "stage_id": stage.stage_id,
            "seq": stage.seq,
            "width": stage.width,
            "height": stage.height,
            "grade": stage.grade.map(|g| json!({
                "saturate": g.saturate, "contrast": g.contrast, "vignette": g.vignette,
                "lift": g.lift, "lift_rgb": g.lift_rgb,
            })),
            "file": file,
        }));
    }

    let mut layers = Vec::with_capacity(f.layers.len());
    for (i, layer) in f.layers.iter().enumerate() {
        // The layer alone: its own lowering, so its texture and clip indices are its own.
        let lowered = lower(
            f.width,
            f.height,
            f.groups,
            std::slice::from_ref(layer),
            std::slice::from_ref(&f.rasters[i]),
            f.stages,
            f.videos.get(i).map_or(&[][..], std::slice::from_ref),
        );
        let file = if lowered.layers.is_empty() {
            // An empty `Svg` document draws nothing and has no layer.
            None
        } else {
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
            let mut bgra = vec![0; f.width as usize * f.height as usize * 4];
            compositor
                .composite_into_within(&input, STRAIGHT, f.width, f.height, &mut bgra, gpu_wait)?;
            let name = format!("layer-{i}.png");
            write(
                &name,
                &oxtrope_encode::rgba_png(f.width, f.height, &rgba_of(bgra), ctx)?,
            )?;
            Some(name)
        };
        let mut entry = layer_json(layer, f.stages);
        if let LayerPayload::Svg { bytes, .. } = &layer.payload {
            let name = format!("layer-{i}.svg");
            write(&name, bytes)?;
            entry["svg"] = json!(name);
        }
        entry["file"] = json!(file);
        layers.push(entry);
    }

    let packet = json!({
        "frame": f.frame_idx,
        "width": f.width,
        "height": f.height,
        "shots": f.shots.iter().map(|s| json!({
            "x": s.x, "y": s.y, "scale": s.scale, "opacity": s.opacity, "isolated": s.isolated, "blend": s.blend.name(),
        })).collect::<Vec<_>>(),
        "groups": f.groups.iter().map(group_json).collect::<Vec<_>>(),
        "layers": layers,
        "stages": stages,
    });
    let text = serde_json::to_string_pretty(&packet)
        .map_err(|e| PipelineError::internal(format!("packet.json: {e}")))?;
    write(PACKET, text.as_bytes())
}

/// One layer of `packet.json`: the fields of `FrameLayer` the compositor got, without pixels
/// (`Sprite` images by their size).
fn layer_json(layer: &OwnedLayer, stages: &[GpuFrameHandle]) -> Value {
    let (kind, payload) = match &layer.payload {
        LayerPayload::Solid { rgba } => ("Solid", json!({ "rgba": rgba })),
        LayerPayload::Svg { bytes, images, .. } => (
            "Svg",
            json!({ "bytes": bytes.len(), "images": images.keys().collect::<Vec<_>>() }),
        ),
        LayerPayload::Sprite(s) => (
            "Sprite",
            json!({ "sprite": {
                "src": [s.src.width, s.src.height],
                "mask": s.mask.as_ref().map(|m| [m.width, m.height]),
                "uv": s.uv, "transform": s.transform, "tint": s.tint, "nearest": s.nearest,
                "repeat": s.repeat,
            }}),
        ),
        LayerPayload::Video(v) => (
            "Video",
            json!({ "video": {
                "path": v.path, "instance_id": v.instance_id, "source_frame": v.frame,
                "object_fit": match v.fit {
                    VideoFit::Contain => "contain", VideoFit::Fill => "fill", VideoFit::Cover => "cover",
                },
                "size": [v.size.0, v.size.1], "turn": v.turn, "box": [v.box_size.0, v.box_size.1],
            }}),
        ),
        LayerPayload::Backdrop => ("Backdrop", json!({})),
        LayerPayload::Stage { stage } => (
            "Stage3d",
            json!({ "stage": stages.get(*stage as usize).map(|h| json!({
                "stage_id": h.stage_id, "seq": h.seq,
            })) }),
        ),
    };
    let mut v = json!({
        "kind": kind,
        "path": layer.path,
        "shot_idx": layer.shot_idx,
        "group": layer.group,
        "dst_rect": layer.dst_rect,
        "opacity": layer.opacity,
        "blend": layer.blend.name(),
        "box_transform": layer.box_transform,
        "clip": layer.clip.iter().map(clip_json).collect::<Vec<_>>(),
    });
    projective_json(&mut v, layer);
    if let (Value::Object(v), Value::Object(p)) = (&mut v, payload) {
        v.extend(p);
    }
    v
}

/// One clip of `packet.json` and of a recording: its projective row `w` only where it has one.
pub(crate) fn clip_json(c: &LayerClip) -> Value {
    let mut v = json!({ "transform": c.transform, "size": c.size, "radius": c.radius });
    if c.w != W_AFFINE {
        v["w"] = json!(c.w);
    }
    v
}

/// A layer's projective row `box_w` and an `Svg` raster's `size`, only where it has them.
pub(crate) fn projective_json(v: &mut Value, layer: &OwnedLayer) {
    if layer.box_w != W_AFFINE {
        v["box_w"] = json!(layer.box_w);
    }
    if let LayerPayload::Svg {
        size: Some(size), ..
    } = &layer.payload
    {
        v["raster_size"] = json!(size);
    }
}

/// One group of `packet.json` and of a recording: the fields the compositor got, its effects only
/// where it has them.
pub(crate) fn group_json(g: &OwnedGroup) -> Value {
    let l = &g.group;
    let mut v = json!({ "parent": l.parent, "opacity": l.opacity, "blend": l.blend.name() });
    if let Some(m) = l.mask {
        v["mask"] = json!({
            "group": m.group,
            "mode": if m.luma { "luma" } else { "alpha" },
            "op": if m.destination_out { "destination-out" } else { "source-in" },
        });
    }
    if !g.filters.is_empty() {
        v["filters"] = g
            .filters
            .iter()
            .map(|f| match f {
                GroupFilter::ColorMatrix(m) => json!({ "kind": "colorMatrix", "matrix": m }),
                GroupFilter::Blur { sigma } => json!({ "kind": "blur", "sigma": sigma }),
                GroupFilter::DropShadow {
                    offset,
                    sigma,
                    color,
                } => {
                    json!({ "kind": "dropShadow", "offset": offset, "sigma": sigma, "rgba": color })
                }
            })
            .collect();
    }
    if l.backdrop > 0.0 {
        v["backdrop_blur"] = json!(l.backdrop);
    }
    if !g.clip.is_empty() {
        v["clip"] = g.clip.iter().map(clip_json).collect();
    }
    v
}

/// A stage frame's active sub-rect as straight RGBA rows, top row first: one `Stage3D` layer over
/// a target of its own size, so each sample falls on a texel centre and `src_uv` turns the slot's
/// rows; the grade is left out (`grade: None`).
fn stage_image(
    compositor: &Compositor,
    stage: &GpuFrameHandle,
    gpu_wait: Duration,
) -> Result<Vec<u8>, PipelineError> {
    let (w, h) = (stage.width, stage.height);
    let raw = GpuFrameHandle {
        grade: None,
        ..stage.clone()
    };
    let layer = CompositeLayer {
        kind: CompositeLayer::STAGE_3D,
        shot_idx: 0,
        group: 0,
        tex_idx_0: 0,
        tex_idx_1: 0,
        dst_rect: [0.0, 0.0, 1.0, 1.0],
        src_uv: stage_src_uv(stage),
        color: [1.0; 4],
        box_transform: CompositeLayer::IDENTITY,
        transform: CompositeLayer::IDENTITY,
        mask_tex_idx: CompositeLayer::NO_MASK,
        blend: CompositeLayer::BLEND_NORMAL,
        clip_first: 0,
        clip_count: 0,
        flags: 0,
        box_w: CompositeLayer::W_AFFINE,
    };
    let input = CompositeInput {
        shots: &[PanelTransform::IDENTITY],
        groups: &[],
        filters: &[],
        layers: std::slice::from_ref(&layer),
        clips: &[],
        textures: &[],
        stages: std::slice::from_ref(&raw),
        videos: &[],
    };
    let mut bgra = vec![0; w as usize * h as usize * 4];
    compositor.composite_into_within(&input, STRAIGHT, w, h, &mut bgra, gpu_wait)?;
    Ok(rgba_of(bgra))
}

/// BGRA8 rows → RGBA8 rows, in place.
fn rgba_of(mut bgra: Vec<u8>) -> Vec<u8> {
    for px in bgra.as_chunks_mut::<4>().0 {
        px.swap(0, 2);
    }
    bgra
}
