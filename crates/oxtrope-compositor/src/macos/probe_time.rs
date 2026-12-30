//! The Rust half of the heavy 2D probe's timing: on the packets the JS half wrote
//! (`packages/cli/test/scenes/heavy2d/packets.ts`), the `resvg` time of a frame on a cache miss and
//! the compositor's time per frame. A [timed] measurement run by
//! `packages/cli/test/scenes/heavy2d/measure.sh` on a quiet machine, not a test:
//!
//! ```text
//! OX_PROBE_PACKETS=<dir> cargo test -p oxtrope-compositor --release --lib probe_time -- --ignored --nocapture --test-threads=1
//! ```
//!
//! Per composition, one JSON line on stdout:
//! - `resvg_ms`: a frame's `Svg` layers rasterized one after another into an empty cache (every
//!   layer a miss: pre-pass, `usvg` parse, `resvg`), per frame over the packets' frames;
//! - per output (`bgra8`, `nv12`), 50 frames to warm up, then 100 timed, the frames' rasters made
//!   beforehand (the compositor's own time, not the rasterizer's): `encode_ms`, the CPU time of
//!   `composite_begin` (checks, textures, buffers, encoding, commit); `gpu_ms`, the command
//!   buffer's GPU time (`GPUEndTime − GPUStartTime`); `frame_ms`, from `composite_begin` to the
//!   completed handler.

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use oxtrope_core::{
    Blend, ErrorContext, LayerClip, LayerGroup, LayerPayload, OutputTarget, OwnedLayer,
    PanelTransform, PipelineConfig,
};
use serde_json::{Value, json};

use super::tests::compositor;
use crate::fonts::{FontRegistry, FontWarnings};
use crate::raster::{FontContext, RasterCache, RasterRef, SvgLayer};
use crate::{CompositeInput, OutputPool, lower};

struct Packet {
    shots: Vec<PanelTransform>,
    groups: Vec<LayerGroup>,
    layers: Vec<OwnedLayer>,
}

fn nums<const N: usize>(v: &Value) -> [f64; N] {
    let a = v.as_array().expect("an array");
    std::array::from_fn(|i| a[i].as_f64().expect("a number"))
}

const IDENTITY: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// A packet matrix: 6 numbers, or 9 with its projective row; the row `[0, 0, 1]` for 6.
fn matrix(v: &Value) -> ([f64; 6], [f64; 3]) {
    let n = v.as_array().expect("an array").len();
    let all: Vec<f64> = (0..n).map(|i| v[i].as_f64().expect("a number")).collect();
    match all.as_slice() {
        [a, b, c, d, e, f] => ([*a, *b, *c, *d, *e, *f], oxtrope_core::W_AFFINE),
        [a, b, c, d, e, f, g, h, i] => ([*a, *b, *c, *d, *e, *f], [*g, *h, *i]),
        _ => panic!("a matrix of 6 or 9 numbers, got {n}"),
    }
}

/// The `blend` of a packet layer or group, normal when absent.
fn blend_of(v: &Value) -> Blend {
    v.get("blend")
        .and_then(Value::as_str)
        .map_or(Blend::Normal, |b| {
            Blend::from_name(b).expect("a blend mode")
        })
}

/// A packet of `packets.ts`: `Solid` and `Svg` layers (the probe has no other kind).
fn packet(v: &Value) -> Packet {
    let shots = v["shots"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| PanelTransform {
            x: s["x"].as_f64().unwrap(),
            y: s["y"].as_f64().unwrap(),
            scale: s["scale"].as_f64().unwrap(),
            opacity: s["opacity"].as_f64().unwrap(),
            isolated: s.get("isolated").and_then(Value::as_bool).unwrap_or(true),
            blend: oxtrope_core::Blend::Normal,
        })
        .collect();
    let groups = v["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| LayerGroup {
            parent: g["parent"].as_u64().unwrap() as u32,
            opacity: g["opacity"].as_f64().unwrap(),
            blend: blend_of(g),
            ..Default::default()
        })
        .collect();
    let layers = v["layers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| {
            let payload = match l["kind"].as_str().unwrap() {
                "Solid" => LayerPayload::Solid {
                    rgba: nums(&l["rgba"]),
                },
                "Svg" => LayerPayload::Svg {
                    bytes: l["svg"].as_str().unwrap().as_bytes().to_vec(),
                    images: HashMap::new(),
                    size: l.get("size").map(|s| nums::<2>(s).map(|v| v as u32)),
                },
                k => panic!("the probe has no {k} layer"),
            };
            // 6 numbers, or 9 with the projective row.
            let (box_transform, box_w) = l
                .get("box_transform")
                .map_or((IDENTITY, oxtrope_core::W_AFFINE), matrix);
            OwnedLayer {
                shot_idx: l["shot_idx"].as_u64().unwrap() as u8,
                group: l["group"].as_u64().unwrap() as u32,
                dst_rect: nums(&l["dst_rect"]),
                opacity: l["opacity"].as_f64().unwrap(),
                blend: blend_of(l),
                box_transform,
                box_w,
                clip: l
                    .get("clip")
                    .and_then(Value::as_array)
                    .map_or_else(Vec::new, |c| {
                        c.iter()
                            .map(|c| {
                                let (transform, w) = matrix(&c["transform"]);
                                LayerClip {
                                    transform,
                                    size: nums(&c["size"]),
                                    radius: c["radius"].as_f64().unwrap(),
                                    w,
                                }
                            })
                            .collect()
                    }),
                path: l["path"].as_str().unwrap().to_owned(),
                payload,
            }
        })
        .collect();
    Packet {
        shots,
        groups,
        layers,
    }
}

fn stats(mut v: Vec<f64>) -> Value {
    v.sort_by(f64::total_cmp);
    json!({
        "median": v[v.len() / 2],
        "min": v[0],
        "max": v[v.len() - 1],
        "n": v.len(),
    })
}

/// The rasters of a packet's `Svg` layers, in layer order, from `cache`.
fn rasters(cache: &RasterCache, fonts: &FontContext<'_>, p: &Packet) -> Vec<Option<RasterRef>> {
    let no_images = HashMap::new();
    let rasters = p
        .layers
        .iter()
        .enumerate()
        .map(|(i, l)| {
            let LayerPayload::Svg { bytes, .. } = &l.payload else {
                return None;
            };
            let (width, height) = l.raster_size()?;
            cache
                .rasterize(
                    &SvgLayer {
                        svg: bytes,
                        width,
                        height,
                        path: &l.path,
                        images: &no_images,
                        ctx: ErrorContext {
                            layer: Some(i as u32),
                            ..ErrorContext::default()
                        },
                    },
                    fonts,
                )
                .expect("the probe rasterizes")
                .raster
        })
        .collect();
    cache.end_frame();
    rasters
}

#[test]
#[ignore = "a measurement, run by packages/cli/test/scenes/heavy2d/measure.sh"]
#[allow(clippy::print_stdout)] // the measurement is its output
fn probe_time() {
    let dir =
        std::path::PathBuf::from(std::env::var("OX_PROBE_PACKETS").expect("OX_PROBE_PACKETS"));
    let c = compositor();
    let align = c.raster_row_alignment().unwrap();
    let lib = FontRegistry::new(Vec::new()).library();
    let warnings = FontWarnings::default();
    let fonts = FontContext {
        lib: &lib,
        warnings: &warnings,
        composition: "Probe",
    };
    for id in ["Rects", "RotatedRects", "Texts", "Mixed"] {
        let text = std::fs::read_to_string(dir.join(format!("{id}.json"))).expect("packets.ts ran");
        let doc: Value = serde_json::from_str(&text).unwrap();
        let (w, h) = (
            doc["width"].as_u64().unwrap() as u32,
            doc["height"].as_u64().unwrap() as u32,
        );
        let packets: Vec<Packet> = doc["frames"]
            .as_array()
            .unwrap()
            .iter()
            .map(packet)
            .collect();

        // resvg on a cache miss: an empty cache per frame.
        let resvg: Vec<f64> = packets
            .iter()
            .map(|p| {
                let cache = RasterCache::new(align).unwrap();
                let t0 = Instant::now();
                let r = rasters(&cache, &fonts, p);
                let ms = t0.elapsed().as_secs_f64() * 1e3;
                drop(r);
                ms
            })
            .collect();

        // The compositor on two frames' rasters, made beforehand (pinned by their refs).
        let cache = RasterCache::new(align).unwrap();
        let ready: Vec<(&Packet, Vec<Option<RasterRef>>)> = packets
            .iter()
            .take(2)
            .map(|p| (p, rasters(&cache, &fonts, p)))
            .collect();
        let mut outputs = serde_json::Map::new();
        for (name, target, config) in [
            (
                "bgra8",
                OutputTarget::Bgra8 {
                    premultiplied: false,
                },
                PipelineConfig::STILL,
            ),
            (
                "nv12",
                OutputTarget::Nv12Bt709VideoRange,
                PipelineConfig::VIDEO,
            ),
        ] {
            let pool = OutputPool::new(w, h, target, &config).unwrap();
            let (mut encode, mut gpu, mut frame) = (Vec::new(), Vec::new(), Vec::new());
            for i in 0..150 {
                let (p, r) = &ready[i % ready.len()];
                let out = pool.get().unwrap();
                let lowered = lower(w, h, &[], &p.layers, r, &[], &[]);
                let input = CompositeInput {
                    shots: &p.shots,
                    groups: &p.groups,
                    filters: &[],
                    layers: &lowered.layers,
                    clips: &lowered.clips,
                    textures: &lowered.textures,
                    stages: &[],
                    videos: &[],
                };
                let (tx, rx) = std::sync::mpsc::sync_channel::<Instant>(1);
                let t0 = Instant::now();
                let pending = c
                    .composite_begin(
                        &input,
                        target,
                        &out,
                        Box::new(move |_| {
                            let _ = tx.try_send(Instant::now());
                        }),
                    )
                    .unwrap();
                let t1 = Instant::now();
                let done = rx
                    .recv_timeout(Duration::from_secs(10))
                    .expect("the GPU completes");
                c.composite_end(pending).unwrap();
                if i >= 50 {
                    encode.push((t1 - t0).as_secs_f64() * 1e3);
                    frame.push((done - t0).as_secs_f64() * 1e3);
                    gpu.push(f64::from_bits(c.last_gpu_seconds.load(Ordering::Relaxed)) * 1e3);
                }
            }
            outputs.insert(
                name.to_owned(),
                json!({ "encode_ms": stats(encode), "gpu_ms": stats(gpu), "frame_ms": stats(frame) }),
            );
        }
        let first = &packets[0];
        let svg = first
            .layers
            .iter()
            .filter(|l| matches!(l.payload, LayerPayload::Svg { .. }))
            .count();
        let line = json!({
            "composition": id,
            "size": [w, h],
            "layers": first.layers.len(),
            "svg_layers": svg,
            "resvg_ms": stats(resvg),
            "compositor": outputs,
        });
        println!("PROBE {line}");
        drop(ready);
    }
}
