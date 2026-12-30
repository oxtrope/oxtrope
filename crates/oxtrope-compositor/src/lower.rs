//! `FrameLayer` → `CompositeLayer`, neutral code: the layers of one frame after `submit_packet`
//! (`OwnedLayer`) and the rasters of their `Svg` documents become the kernel's layers and textures.

use std::sync::Arc;

use oxtrope_core::{
    CompositeClip, CompositeLayer, FrameBuffer, GpuFrameHandle, GroupFilter, ImagePixels,
    LayerClip, LayerGroup, LayerPayload, OwnedGroup, OwnedLayer, PixelData,
};

use crate::input::{Alpha, TexturePixels};
use crate::raster::RasterRef;
use crate::video::{FrameRef, apply_turn, fit_video};

/// The kernel input of one frame: the compositor groups with their filters, layers in Z order, the
/// clips of their clip stacks (and of the groups'), the textures they index and the decoded clip
/// frames of their `VideoYuv` layers.
#[derive(Debug)]
pub struct Lowered<'a> {
    pub groups: Vec<LayerGroup>,
    pub filters: Vec<GroupFilter>,
    pub layers: Vec<CompositeLayer>,
    pub clips: Vec<CompositeClip>,
    pub textures: Vec<TexturePixels<'a>>,
    pub videos: Vec<&'a FrameBuffer>,
}

fn composite_clip(c: &LayerClip) -> CompositeClip {
    CompositeClip {
        transform: c.transform.map(|v| v as f32),
        size: c.size.map(|v| v as f32),
        radius: c.radius as f32,
        w: c.w.map(|v| v as f32),
    }
}

/// The flags of a box with `box_transform` and projective row `box_w` under `clips`:
/// [`CompositeLayer::projective_flags`].
pub(crate) fn box_flags_under(
    box_transform: &[f32; 6],
    box_w: &[f32; 3],
    clips: &[CompositeClip],
) -> u32 {
    CompositeLayer::projective_flags(box_transform, box_w, clips.iter().map(|c| &c.w))
}

/// The numerator of `f ∘ (n / w)` for an affine `f` (CSS `matrix()`) after the projective map with
/// numerator `n` and row `w`: `f`'s linear part times `n` plus its translation times `w`; the row
/// stays `w`.
fn compose_projective(f: [f64; 6], n: [f64; 6], w: [f64; 3]) -> [f64; 6] {
    let [fa, fb, fc, fd, fe, ff] = f;
    let [a, b, c, d, e, g0] = n;
    let [g, h, i] = w;
    [
        fa * a + fc * b + fe * g,
        fb * a + fd * b + ff * g,
        fa * c + fc * d + fe * h,
        fb * c + fd * d + ff * h,
        fa * e + fc * g0 + fe * i,
        fb * e + fd * g0 + ff * i,
    ]
}

fn image_texture(pixels: &Arc<ImagePixels>) -> TexturePixels<'_> {
    let PixelData::Rgba8(rgba) = &pixels.data;
    TexturePixels {
        width: pixels.width,
        height: pixels.height,
        rgba,
        // Decoded images and canvases are straight RGBA8.
        alpha: Alpha::Straight,
        pages: None,
        image: Some(pixels),
        painted: None,
    }
}

/// The `src_uv` of a stage frame: its active sub-rect in the slot's bucket with `v` reversed, since
/// slot row 0 is the bottom row of the image.
pub fn stage_src_uv(stage: &GpuFrameHandle) -> [f32; 4] {
    let (bw, bh) = (
        f64::from(stage.slot.width()),
        f64::from(stage.slot.height()),
    );
    let (w, h) = (f64::from(stage.width), f64::from(stage.height));
    [0.0, h / bh, w / bw, 0.0].map(|v| v as f32)
}

/// Lowers the layers of a `width × height` frame. `rasters[i]` is the raster of `layers[i]` when it
/// is an `Svg` layer (`None`: an empty document, which draws nothing and gets no layer); `stages`
/// are the frame's stage frames a `Stage` layer indexes; `videos[i]` is the decoded clip frame of
/// `layers[i]` when it is a `Video` layer. Every image used by several layers is one texture, and
/// every clip frame one pair of planes. A layer whose clip stack equals the previous layer's shares
/// its clips. A `Stage` index past `stages`, or a `Video` layer without its frame, is lowered with
/// an index past the input, for `validate` to refuse (code 6).
pub fn lower<'a>(
    width: u32,
    height: u32,
    groups: &[OwnedGroup],
    layers: &'a [OwnedLayer],
    rasters: &'a [Option<RasterRef>],
    stages: &[GpuFrameHandle],
    videos: &'a [Option<FrameRef>],
) -> Lowered<'a> {
    let (w, h) = (f64::from(width), f64::from(height));
    let mut out = Lowered {
        groups: Vec::with_capacity(groups.len()),
        filters: Vec::new(),
        layers: Vec::with_capacity(layers.len()),
        clips: Vec::new(),
        textures: Vec::new(),
        videos: Vec::new(),
    };
    // The clip range of the last stack appended, and that stack.
    let mut last_clips: Option<(&'a [LayerClip], u32)> = None;
    // Each image's texture index: `Svg` rasters take indices between the images, so an image's
    // index is where its texture went, not its place among the images.
    let mut images: Vec<(*const ImagePixels, u32)> = Vec::new();
    let mut image_index = |pixels: &'a Arc<ImagePixels>, textures: &mut Vec<TexturePixels<'a>>| {
        let ptr = Arc::as_ptr(pixels);
        if let Some(&(_, i)) = images.iter().find(|&&(p, _)| p == ptr) {
            return i;
        }
        textures.push(image_texture(pixels));
        let i = (textures.len() - 1) as u32;
        images.push((ptr, i));
        i
    };
    for (i, layer) in layers.iter().enumerate() {
        let [x, y, lw, lh] = layer.dst_rect;
        let dst_rect = [x / w, y / h, (x + lw) / w, (y + lh) / h].map(|v| v as f32);
        let clip_first = match last_clips {
            _ if layer.clip.is_empty() => 0,
            Some((stack, first)) if stack == layer.clip.as_slice() => first,
            _ => {
                let first = out.clips.len() as u32;
                out.clips.extend(layer.clip.iter().map(composite_clip));
                last_clips = Some((&layer.clip, first));
                first
            }
        };
        let o = layer.opacity as f32;
        let box_transform = layer.box_transform.map(|v| v as f32);
        let box_w = layer.box_w.map(|v| v as f32);
        let clip_end = clip_first as usize + layer.clip.len();
        let box_flags = box_flags_under(
            &box_transform,
            &box_w,
            &out.clips[clip_first as usize..clip_end],
        );
        let base = CompositeLayer {
            kind: CompositeLayer::RGBA,
            shot_idx: u32::from(layer.shot_idx),
            group: layer.group,
            tex_idx_0: 0,
            tex_idx_1: 0,
            dst_rect,
            src_uv: [0.0, 0.0, 1.0, 1.0],
            color: [o; 4],
            box_transform,
            transform: CompositeLayer::IDENTITY,
            mask_tex_idx: CompositeLayer::NO_MASK,
            blend: layer.blend.code(),
            clip_first,
            clip_count: layer.clip.len() as u32,
            flags: box_flags,
            box_w,
        };
        let lowered = match &layer.payload {
            LayerPayload::Solid { rgba } => CompositeLayer {
                kind: CompositeLayer::SOLID_RECT,
                color: rgba.map(|c| (c * layer.opacity) as f32),
                ..base
            },
            LayerPayload::Svg { .. } => {
                let Some(raster) = rasters.get(i).and_then(Option::as_ref) else {
                    continue;
                };
                // Raster columns `w..padded_w` are zero and never sampled.
                out.textures.push(raster.texture());
                let (ox, oy) = raster.origin();
                let (rw, rh) = (raster.width(), raster.height());
                let (fw, fh) = (raster.layer_width(), raster.layer_height());
                let (dst_rect, box_transform) = if ox == 0 && oy == 0 && rw == fw && rh == fh {
                    (base.dst_rect, base.box_transform)
                } else if layer.box_transform == [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
                    && layer.box_w == [0.0, 0.0, 1.0]
                {
                    let sx = lw / f64::from(fw);
                    let sy = lh / f64::from(fh);
                    let rx0 = x + f64::from(ox) * sx;
                    let ry0 = y + f64::from(oy) * sy;
                    let rx1 = rx0 + f64::from(rw) * sx;
                    let ry1 = ry0 + f64::from(rh) * sy;
                    (
                        [rx0 / w, ry0 / h, rx1 / w, ry1 / h].map(|v| v as f32),
                        base.box_transform,
                    )
                } else {
                    // Transformed or projective layer: keep `dst_rect` and remap normalized
                    // `(u, v) = (bt·rel) / (bw·rel)` into the cropped sub-rect `[u0..u0+su, v0..v0+sv]`.
                    let u0 = f64::from(ox) / f64::from(fw);
                    let v0 = f64::from(oy) / f64::from(fh);
                    let su = f64::from(rw) / f64::from(fw);
                    let sv = f64::from(rh) / f64::from(fh);
                    let bt = layer.box_transform;
                    let bw = layer.box_w;
                    let remapped = [
                        (bt[0] - u0 * bw[0]) / su,
                        (bt[1] - v0 * bw[0]) / sv,
                        (bt[2] - u0 * bw[1]) / su,
                        (bt[3] - v0 * bw[1]) / sv,
                        (bt[4] - u0 * bw[2]) / su,
                        (bt[5] - v0 * bw[2]) / sv,
                    ]
                    .map(|v| v as f32);
                    (base.dst_rect, remapped)
                };
                CompositeLayer {
                    tex_idx_0: (out.textures.len() - 1) as u32,
                    dst_rect,
                    box_transform,
                    src_uv: raster.src_uv(),
                    ..base
                }
            }
            LayerPayload::Sprite(s) => {
                let tex = image_index(&s.src, &mut out.textures);
                let mask = s.mask.as_ref().map_or(CompositeLayer::NO_MASK, |m| {
                    image_index(m, &mut out.textures)
                });
                let mut flags = box_flags;
                if s.nearest {
                    flags |= CompositeLayer::FLAG_NEAREST;
                }
                if s.repeat {
                    flags |= CompositeLayer::FLAG_UV_REPEAT;
                }
                CompositeLayer {
                    tex_idx_0: tex,
                    src_uv: s.uv.map(|v| v as f32),
                    color: s.tint.map(|c| (c * layer.opacity) as f32),
                    transform: s.transform.map(|v| v as f32),
                    mask_tex_idx: mask,
                    flags,
                    ..base
                }
            }
            LayerPayload::Video(v) => {
                let projective = layer.box_w != oxtrope_core::W_AFFINE;
                let index = match videos.get(i).and_then(Option::as_ref) {
                    Some(frame) => {
                        let buffer = &frame.buffer;
                        let k = match out.videos.iter().position(|b| std::ptr::eq(*b, buffer)) {
                            Some(k) => k,
                            None => {
                                out.videos.push(buffer);
                                out.videos.len() - 1
                            }
                        };
                        Some((k as u32 * 2, frame.flags()))
                    }
                    None => None,
                };
                let (tex, color_flags) = index.unwrap_or((u32::MAX - 1, 0));
                // `Video`: `fit` (in the box's own px) composed into `box_transform`/`src_uv`, then
                // the track's quarter turn; the box edges' flags are the box's, before the turn
                // (which maps the unit square onto itself).
                let size = (f64::from(v.size.0), f64::from(v.size.1));
                let (bt, src_uv, flags) = if projective {
                    // Under a projective box the fit and the turn compose into its numerator; its
                    // row stays.
                    let identity = CompositeLayer::IDENTITY.map(f64::from);
                    let (fit, src_uv) = fit_video(v.fit, size, v.box_size, identity);
                    let bt = compose_projective(fit, layer.box_transform, layer.box_w);
                    let (turn, src_uv) = apply_turn(v.turn, identity, src_uv);
                    (compose_projective(turn, bt, layer.box_w), src_uv, box_flags)
                } else {
                    let (bt, src_uv) = fit_video(v.fit, size, v.box_size, layer.box_transform);
                    let flags = CompositeLayer::box_flags(&bt.map(|x| x as f32))
                        | (box_flags & CompositeLayer::FLAG_PERSPECTIVE);
                    let (bt, src_uv) = apply_turn(v.turn, bt, src_uv);
                    (bt, src_uv, flags)
                };
                CompositeLayer {
                    kind: CompositeLayer::VIDEO_YUV,
                    tex_idx_0: tex,
                    tex_idx_1: tex + 1,
                    src_uv: src_uv.map(|x| x as f32),
                    box_transform: bt.map(|x| x as f32),
                    flags: flags | color_flags,
                    ..base
                }
            }
            LayerPayload::Stage { stage } => CompositeLayer {
                kind: CompositeLayer::STAGE_3D,
                tex_idx_0: *stage,
                src_uv: stages
                    .get(*stage as usize)
                    .map_or([0.0, 1.0, 1.0, 0.0], stage_src_uv),
                ..base
            },
            // The compositor gives its texture, rectangle and weight; its colour carries the
            // layer's opacity for `validate` (a `Backdrop` layer has opacity 1).
            LayerPayload::Backdrop => CompositeLayer {
                kind: CompositeLayer::BACKDROP,
                ..base
            },
        };
        out.layers.push(lowered);
    }
    // The groups' filters and the clip stacks of their ancestors, after the layers' clips.
    for g in groups {
        let filter_first = out.filters.len() as u32;
        out.filters.extend_from_slice(&g.filters);
        let clip_first = out.clips.len() as u32;
        out.clips.extend(g.clip.iter().map(composite_clip));
        out.groups.push(LayerGroup {
            filter_first,
            filter_count: g.filters.len() as u32,
            clip_first: if g.clip.is_empty() { 0 } else { clip_first },
            clip_count: g.clip.len() as u32,
            ..g.group
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxtrope_core::{Blend, SpriteLayer};

    fn layer(payload: LayerPayload) -> OwnedLayer {
        OwnedLayer {
            path: "Svg[0]".to_owned(),
            shot_idx: 1,
            group: 2,
            dst_rect: [10.0, 20.0, 30.0, 40.0],
            opacity: 0.5,
            blend: Blend::Normal,
            box_transform: CompositeLayer::IDENTITY.map(f64::from),
            box_w: oxtrope_core::W_AFFINE,
            clip: Vec::new(),
            payload,
        }
    }

    /// The lowering of each kind: `Solid` → `SolidRect` (premultiplied color × opacity), `Sprite` →
    /// `Rgba` with its flags, box transform, transform, tint × opacity and mask, `dst_rect`
    /// normalized, the clip stack of `FrameLayer.clip` → the frame's clips and the layer's range, a
    /// layer with the same stack sharing it, no clip = an empty range, one texture per image.
    #[test]
    fn each_layer_kind_lowers_to_its_composite_layer() {
        let image = Arc::new(ImagePixels {
            width: 2,
            height: 1,
            data: PixelData::Rgba8(vec![255; 8]),
        });
        let mut clipped = layer(LayerPayload::Solid {
            rgba: [0.5, 0.25, 0.0, 0.5],
        });
        let stack = vec![
            LayerClip {
                transform: [1.0, 0.0, 0.0, 1.0, -12.0, -22.0],
                size: [18.0, 28.0],
                radius: 4.0,
                w: oxtrope_core::W_AFFINE,
            },
            LayerClip {
                transform: [0.0, -1.0, 1.0, 0.0, 0.0, 30.0],
                size: [10.0, 10.0],
                radius: 0.0,
                w: oxtrope_core::W_AFFINE,
            },
        ];
        clipped.clip = stack.clone();
        clipped.box_transform = [-1.0, 0.0, 0.0, 1.0, 1.0, 0.0];
        let mut same = layer(LayerPayload::Solid {
            rgba: [0.0, 0.0, 0.0, 1.0],
        });
        same.clip = stack;
        // A turned box: the sprite gets FLAG_BOX_AA next to its own flags.
        let mut sprite = layer(LayerPayload::Sprite(SpriteLayer {
            src: Arc::clone(&image),
            mask: Some(Arc::clone(&image)),
            uv: [0.0, 0.0, 0.5, 1.0],
            transform: [1.0, 0.0, 0.0, 1.0, 0.25, 0.0],
            tint: [1.0, 0.5, 0.5, 1.0],
            nearest: true,
            repeat: true,
        }));
        sprite.blend = Blend::Screen;
        sprite.box_transform = [0.6, 0.8, -0.8, 0.6, 0.5, 0.0];
        let layers = [clipped, same, sprite];
        let rasters = [None, None, None];
        let out = lower(100, 200, &[], &layers, &rasters, &[], &[]);
        assert_eq!(
            out.textures.len(),
            1,
            "one texture for the image and its mask"
        );
        let [solid, same, sprite] = out.layers[..] else {
            panic!("three layers")
        };
        assert_eq!(solid.kind, CompositeLayer::SOLID_RECT);
        assert_eq!((solid.shot_idx, solid.group), (1, 2));
        assert_eq!(solid.dst_rect, [0.1, 0.1, 0.4, 0.3]);
        assert_eq!(solid.color, [0.25, 0.125, 0.0, 0.25]);
        assert_eq!(solid.box_transform, [-1.0, 0.0, 0.0, 1.0, 1.0, 0.0]);
        assert_eq!(solid.flags, 0, "a mirror keeps hard edges");
        assert_eq!((solid.clip_first, solid.clip_count), (0, 2));
        assert_eq!((same.clip_first, same.clip_count), (0, 2));
        assert_eq!(
            out.clips,
            [
                CompositeClip {
                    transform: [1.0, 0.0, 0.0, 1.0, -12.0, -22.0],
                    size: [18.0, 28.0],
                    radius: 4.0,
                    w: CompositeLayer::W_AFFINE,
                },
                CompositeClip {
                    transform: [0.0, -1.0, 1.0, 0.0, 0.0, 30.0],
                    size: [10.0, 10.0],
                    radius: 0.0,
                    w: CompositeLayer::W_AFFINE,
                },
            ]
        );
        assert_eq!(sprite.kind, CompositeLayer::RGBA);
        assert_eq!((sprite.clip_first, sprite.clip_count), (0, 0));
        assert_eq!(sprite.box_transform, [0.6, 0.8, -0.8, 0.6, 0.5, 0.0]);
        assert_eq!(sprite.color, [0.5, 0.25, 0.25, 0.5]);
        assert_eq!(sprite.src_uv, [0.0, 0.0, 0.5, 1.0]);
        assert_eq!(sprite.transform, [1.0, 0.0, 0.0, 1.0, 0.25, 0.0]);
        assert_eq!((sprite.tex_idx_0, sprite.mask_tex_idx), (0, 0));
        assert_eq!(sprite.blend, CompositeLayer::BLEND_SCREEN);
        assert_eq!(
            sprite.flags,
            CompositeLayer::FLAG_NEAREST
                | CompositeLayer::FLAG_UV_REPEAT
                | CompositeLayer::FLAG_BOX_AA
        );
        assert_eq!(out.textures[0].alpha, Alpha::Straight);
    }

    /// One image drawn by two `Sprite` layers with an `Svg` raster between them is one texture, and
    /// both sprites index that texture, not the raster (an image's
    /// index is its place among the textures, not among the images).
    #[test]
    fn an_image_shared_across_an_svg_raster_keeps_its_texture_index() {
        use crate::fonts::{FontRegistry, FontWarnings};
        use crate::raster::{FontContext, RasterCache, SvgLayer};
        let lib = FontRegistry::new(Vec::new()).library();
        let warnings = FontWarnings::default();
        let fonts = FontContext {
            lib: &lib,
            warnings: &warnings,
            composition: "Lower",
        };
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>"#;
        let images = std::collections::HashMap::new();
        let raster = RasterCache::new(16)
            .unwrap()
            .rasterize(
                &SvgLayer {
                    svg,
                    width: 4,
                    height: 4,
                    path: "Svg[0]",
                    images: &images,
                    ctx: oxtrope_core::ErrorContext::default(),
                },
                &fonts,
            )
            .unwrap()
            .raster;
        let image = Arc::new(ImagePixels {
            width: 1,
            height: 1,
            data: PixelData::Rgba8(vec![255; 4]),
        });
        let sprite = || {
            layer(LayerPayload::Sprite(SpriteLayer {
                src: Arc::clone(&image),
                mask: None,
                uv: [0.0, 0.0, 1.0, 1.0],
                transform: CompositeLayer::IDENTITY.map(f64::from),
                tint: [1.0; 4],
                nearest: true,
                repeat: false,
            }))
        };
        let svg_layer = layer(LayerPayload::Svg {
            bytes: svg.to_vec(),
            images: Default::default(),
            size: None,
        });
        let layers = [svg_layer, sprite(), sprite()];
        let rasters = [raster, None, None];
        let out = lower(100, 200, &[], &layers, &rasters, &[], &[]);
        assert_eq!(out.textures.len(), 2, "the raster and the one image");
        let tex: Vec<u32> = out.layers.iter().map(|l| l.tex_idx_0).collect();
        assert_eq!(tex, [0, 1, 1]);
    }

    /// Every layer kind carries its `FrameLayer.blend` into `CompositeLayer.blend`.
    #[test]
    fn every_layer_kind_carries_its_blend() {
        use oxtrope_core::{FrameSlot, GpuFence, GpuFrameHandle, PixelFormat};
        let image = Arc::new(ImagePixels {
            width: 1,
            height: 1,
            data: PixelData::Rgba8(vec![255; 4]),
        });
        let stages = [GpuFrameHandle {
            slot: Arc::new(FrameSlot::mock(0, 4, 4)),
            stage_id: 3,
            slot_id: 0,
            seq: 1,
            frame_index: 0,
            width: 4,
            height: 4,
            pixel_format: PixelFormat::Rgba8Unorm,
            ready: GpuFence::mock(),
            grade: None,
        }];
        let payloads = [
            LayerPayload::Solid { rgba: [1.0; 4] },
            LayerPayload::Sprite(SpriteLayer {
                src: image,
                mask: None,
                uv: [0.0, 0.0, 1.0, 1.0],
                transform: CompositeLayer::IDENTITY.map(f64::from),
                tint: [1.0; 4],
                nearest: false,
                repeat: false,
            }),
            LayerPayload::Stage { stage: 0 },
        ];
        for mode in Blend::ALL {
            let layers: Vec<OwnedLayer> = payloads
                .iter()
                .map(|p| OwnedLayer {
                    blend: mode,
                    ..layer(p.clone())
                })
                .collect();
            let rasters: Vec<Option<RasterRef>> = (0..layers.len()).map(|_| None).collect();
            let out = lower(100, 200, &[], &layers, &rasters, &stages, &[]);
            let blends: Vec<u32> = out.layers.iter().map(|l| l.blend).collect();
            assert_eq!(blends, [mode.code(); 3], "{mode:?}");
        }
    }

    /// An `Svg` layer whose document draws nothing has no raster and no layer.
    #[test]
    fn an_empty_svg_layer_is_dropped() {
        let layers = [layer(LayerPayload::Svg {
            bytes: Vec::new(),
            images: Default::default(),
            size: None,
        })];
        let out = lower(100, 200, &[], &layers, &[None], &[], &[]);
        assert!(out.layers.is_empty() && out.textures.is_empty() && out.clips.is_empty());
    }

    /// `Stage3d` → `Stage3D` with `tex_idx_0` = the index in `stages`, `src_uv` = the active
    /// sub-rect of the bucket with `v` reversed, opacity in `color`.
    #[test]
    fn a_stage_layer_lowers_to_stage3d_with_the_flipped_active_rect() {
        use oxtrope_core::{FrameSlot, GpuFence, GpuFrameHandle, PixelFormat};
        let frame = |slot_id, w, h| GpuFrameHandle {
            slot: Arc::new(FrameSlot::mock(slot_id, 256, 128)),
            stage_id: 3,
            slot_id,
            seq: 1,
            frame_index: 0,
            width: w,
            height: h,
            pixel_format: PixelFormat::Rgba8Unorm,
            ready: GpuFence::mock(),
            grade: None,
        };
        let stages = [frame(0, 256, 128), frame(1, 192, 96)];
        let layers = [layer(LayerPayload::Stage { stage: 1 })];
        let out = lower(100, 200, &[], &layers, &[None], &stages, &[]);
        let [l] = out.layers.as_slice() else {
            panic!("one layer")
        };
        assert_eq!((l.kind, l.tex_idx_0), (CompositeLayer::STAGE_3D, 1));
        assert_eq!(l.src_uv, [0.0, 0.75, 0.75, 0.0]);
        assert_eq!(l.color, [0.5; 4]);
        assert_eq!(l.dst_rect, [0.1, 0.1, 0.4, 0.3]);
        assert!(out.textures.is_empty());
    }

    /// A `Video` under a projective box: `fit` (`contain`, in the box's own px) and the track's
    /// quarter turn compose into the numerator of `box_transform`, its row `box_w` stays: a box
    /// point drawn at a known output px samples the frame where the fit and the turn put it.
    #[test]
    fn a_projective_video_composes_fit_and_turn_into_its_box() {
        use oxtrope_core::{VideoFit, VideoLayer};
        // 3×3 matrices [[a, c, e], [b, d, f], [g, h, i]] as [a, b, c, d, e, f, g, h, i].
        type P = [f64; 9];
        let mul = |m: P, n: P| -> P {
            let r = |p: P| [[p[0], p[2], p[4]], [p[1], p[3], p[5]], [p[6], p[7], p[8]]];
            let (a, b) = (r(m), r(n));
            let c: [[f64; 3]; 3] = std::array::from_fn(|i| {
                std::array::from_fn(|j| (0..3).map(|k| a[i][k] * b[k][j]).sum())
            });
            [
                c[0][0], c[1][0], c[0][1], c[1][1], c[0][2], c[1][2], c[2][0], c[2][1], c[2][2],
            ]
        };
        let inv = |m: P| -> P {
            let [a, b, c, d, e, f, g, h, i] = m;
            let det = a * (d * i - f * h) - c * (b * i - f * g) + e * (b * h - d * g);
            [
                d * i - f * h,
                -(b * i - f * g),
                -(c * i - e * h),
                a * i - e * g,
                c * f - e * d,
                -(a * f - e * b),
                b * h - d * g,
                -(a * h - c * g),
                a * d - c * b,
            ]
            .map(|v| v / det)
        };
        let apply = |m: P, (x, y): (f64, f64)| {
            let w = m[6] * x + m[7] * y + m[8];
            (
                (m[0] * x + m[2] * y + m[4]) / w,
                (m[1] * x + m[3] * y + m[5]) / w,
            )
        };
        // A 160 × 90 box in a tilted plane (box px → output px); a portrait 90 × 160 clip.
        let (bw, bh) = (160.0, 90.0);
        let h3: P = [1.0, 0.05, -0.1, 1.0, 20.0, 10.0, 0.003, 0.001, 1.0];
        let corners = [(0.0, 0.0), (bw, 0.0), (0.0, bh), (bw, bh)].map(|p| apply(h3, p));
        let (x0, y0) = corners
            .iter()
            .fold((f64::MAX, f64::MAX), |a, p| (a.0.min(p.0), a.1.min(p.1)));
        let (x1, y1) = corners
            .iter()
            .fold((f64::MIN, f64::MIN), |a, p| (a.0.max(p.0), a.1.max(p.1)));
        let to_box: P = [1.0 / bw, 0.0, 0.0, 1.0 / bh, 0.0, 0.0, 0.0, 0.0, 1.0];
        let from_dst: P = [x1 - x0, 0.0, 0.0, y1 - y0, x0, y0, 0.0, 0.0, 1.0];
        let t = mul(mul(to_box, inv(h3)), from_dst);
        // The quarter turn: display (x, y) → decoded (1 − y, x).
        let turn = [0.0, 1.0, -1.0, 0.0, 1.0, 0.0];
        let video = OwnedLayer {
            dst_rect: [x0, y0, x1 - x0, y1 - y0],
            opacity: 1.0,
            box_transform: [t[0], t[1], t[2], t[3], t[4], t[5]],
            box_w: [t[6], t[7], t[8]],
            ..layer(LayerPayload::Video(VideoLayer {
                path: "clip.mp4".into(),
                instance_id: 1,
                frame: 0.0,
                fit: VideoFit::Contain,
                size: (90, 160),
                turn,
                box_size: (bw, bh),
            }))
        };
        let layers = [video];
        let out = lower(200, 160, &[], &layers, &[None], &[], &[None]);
        let [l] = out.layers.as_slice() else {
            panic!("one layer")
        };
        assert_eq!(l.kind, CompositeLayer::VIDEO_YUV);
        assert_eq!(l.box_w, [t[6], t[7], t[8]].map(|v| v as f32));
        assert_ne!(l.flags & CompositeLayer::FLAG_PERSPECTIVE, 0);
        // `contain`: the clip's 50.625 × 90 rectangle centred in the box, from x = 54.6875.
        let (cx0, cw) = ((bw - 50.625) / 2.0, 50.625);
        for (bx, by) in [(80.0, 30.0), (60.0, 80.0), (100.0, 5.0)] {
            let (ox, oy) = apply(h3, (bx, by));
            let p = ((ox - x0) / (x1 - x0), (oy - y0) / (y1 - y0));
            let m = l.box_transform.map(f64::from);
            let row = l.box_w.map(f64::from);
            let q = row[0] * p.0 + row[1] * p.1 + row[2];
            assert!(q > 0.0);
            let pos = (
                (m[0] * p.0 + m[2] * p.1 + m[4]) / q,
                (m[1] * p.0 + m[3] * p.1 + m[5]) / q,
            );
            let uv = l.src_uv.map(f64::from);
            let got = (
                uv[0] + pos.0 * (uv[2] - uv[0]),
                uv[1] + pos.1 * (uv[3] - uv[1]),
            );
            let (dx, dy) = ((bx - cx0) / cw, by / bh);
            let want = (1.0 - dy, dx);
            assert!(
                (got.0 - want.0).abs() < 1e-4 && (got.1 - want.1).abs() < 1e-4,
                "box ({bx}, {by}): {got:?}, want {want:?}"
            );
        }
    }

    /// Cropped sparse SVG layers keep `dst_rect` and remap `box_transform` when mirrored or
    /// projective so every sampled point maps to the exact same texel as before cropping.
    #[test]
    fn cropped_sparse_svg_remaps_box_transform_under_mirror_and_perspective() {
        use crate::fonts::{FontRegistry, FontWarnings};
        use crate::raster::{FontContext, RasterCache, SvgLayer};
        let lib = FontRegistry::new(Vec::new()).library();
        let warnings = FontWarnings::default();
        let fonts = FontContext {
            lib: &lib,
            warnings: &warnings,
            composition: "Lower",
        };
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect x="64" y="128" width="32" height="32" fill="red"/></svg>"#;
        let images = std::collections::HashMap::new();
        let raster = RasterCache::new(16)
            .unwrap()
            .rasterize(
                &SvgLayer {
                    svg,
                    width: 512,
                    height: 512,
                    path: "Svg[0]",
                    images: &images,
                    ctx: oxtrope_core::ErrorContext::default(),
                },
                &fonts,
            )
            .unwrap()
            .raster
            .unwrap();
        let (ox, oy) = raster.origin();
        let (rw, rh) = (raster.width(), raster.height());
        let (fw, fh) = (raster.layer_width(), raster.layer_height());
        assert!(ox > 0 && oy > 0 && rw < 100 && rh < 100);

        let svg_layer = |bt: [f64; 6], bw: [f64; 3]| OwnedLayer {
            dst_rect: [0.0, 0.0, 512.0, 512.0],
            box_transform: bt,
            box_w: bw,
            ..layer(LayerPayload::Svg {
                bytes: svg.to_vec(),
                images: Default::default(),
                size: Some([512, 512]),
            })
        };

        // 1) Horizontal mirror: `u = 1 - rx, v = ry`.
        let mirror_bt = [-1.0, 0.0, 0.0, 1.0, 1.0, 0.0];
        let mirror_bw = [0.0, 0.0, 1.0];
        let layers1 = [svg_layer(mirror_bt, mirror_bw)];
        let rasters1 = [Some(raster)];
        let out = lower(512, 512, &[], &layers1, &rasters1, &[], &[]);
        let l = &out.layers[0];
        assert_eq!(l.dst_rect, [0.0, 0.0, 1.0, 1.0]);
        // Center of the rect is at (80, 144) in SVG space => mirrored output `rx = 1 - 80/512, ry = 144/512`.
        let (rx, ry) = (1.0 - 80.0 / 512.0, 144.0 / 512.0);
        let m = l.box_transform.map(f64::from);
        let u_crop = m[0] * rx + m[2] * ry + m[4];
        let v_crop = m[1] * rx + m[3] * ry + m[5];
        let want_u = (80.0 - f64::from(ox)) / f64::from(rw);
        let want_v = (144.0 - f64::from(oy)) / f64::from(rh);
        assert!(
            (u_crop - want_u).abs() < 1e-4 && (v_crop - want_v).abs() < 1e-4,
            "mirror: ({u_crop}, {v_crop}) vs ({want_u}, {want_v})"
        );

        // 2) Projective `box_w`: verify `(bt'·rel) / (bw·rel) == (u - u0) / su`.
        let raster2 = RasterCache::new(16)
            .unwrap()
            .rasterize(
                &SvgLayer {
                    svg,
                    width: 512,
                    height: 512,
                    path: "Svg[0]",
                    images: &images,
                    ctx: oxtrope_core::ErrorContext::default(),
                },
                &fonts,
            )
            .unwrap()
            .raster
            .unwrap();
        let persp_bt = [0.8, 0.1, -0.05, 0.9, 0.1, 0.05];
        let persp_bw = [0.2, -0.1, 1.0];
        let layers2 = [svg_layer(persp_bt, persp_bw)];
        let rasters2 = [Some(raster2)];
        let out2 = lower(512, 512, &[], &layers2, &rasters2, &[], &[]);
        let l2 = &out2.layers[0];
        assert_eq!(l2.dst_rect, [0.0, 0.0, 1.0, 1.0]);
        let m2 = l2.box_transform.map(f64::from);
        let w2 = l2.box_w.map(f64::from);
        for (px, py) in [(0.15, 0.25), (0.5, 0.5), (0.8, 0.7)] {
            let q = persp_bw[0] * px + persp_bw[1] * py + persp_bw[2];
            let u = (persp_bt[0] * px + persp_bt[2] * py + persp_bt[4]) / q;
            let v = (persp_bt[1] * px + persp_bt[3] * py + persp_bt[5]) / q;
            let q2 = w2[0] * px + w2[1] * py + w2[2];
            let u2 = (m2[0] * px + m2[2] * py + m2[4]) / q2;
            let v2 = (m2[1] * px + m2[3] * py + m2[5]) / q2;
            let wu = (u - f64::from(ox) / f64::from(fw)) / (f64::from(rw) / f64::from(fw));
            let wv = (v - f64::from(oy) / f64::from(fh)) / (f64::from(rh) / f64::from(fh));
            assert!(
                (u2 - wu).abs() < 1e-4 && (v2 - wv).abs() < 1e-4,
                "persp ({px}, {py}): ({u2}, {v2}) vs ({wu}, {wv})"
            );
        }
    }
}
