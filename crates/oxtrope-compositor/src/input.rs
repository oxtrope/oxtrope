//! The compositor input and its checks, neutral code.

use std::borrow::Cow;
use std::sync::Arc;

use oxtrope_core::{
    Blend, CompositeClip, CompositeLayer, ErrorContext, FrameBuffer, GpuFrameHandle, GradeParams,
    GroupFilter, ImagePixels, LayerGroup, PanelTransform, PipelineError, PixelFormat,
};

use crate::pages::PageBuffer;
use crate::painted::Painted;

/// How deep compositor groups may nest; the kernel keeps one accumulator per level plus the shot's.
pub const MAX_GROUP_DEPTH: usize = 15;

/// At most 2 `<Shot>`s are active at once (`overlap`).
pub const MAX_SHOTS: usize = 2;

/// The panels of a frame: the shots, and a run of layers outside a `<Shot>` below, between and
/// above them.
pub const MAX_PANELS: usize = 2 * MAX_SHOTS + 1;

/// Whether the color channels of a texture are multiplied by its alpha.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Alpha {
    /// Decoded images and canvases (RGBA8, no premultiply).
    Straight,
    Premultiplied,
}

/// The RGBA8 pixels of one texture, top-down rows without padding.
#[derive(Debug, Clone, Copy)]
pub struct TexturePixels<'a> {
    pub width: u32,
    pub height: u32,
    pub rgba: &'a [u8],
    pub alpha: Alpha,
    /// The pages `rgba` starts (an `Svg` raster): premultiplied pixels the compositor draws in
    /// place, without a copy, holding a clone of the `Arc` until the GPU is done with them; `None`:
    /// the pixels are copied to the GPU (decoded images and canvases).
    pub pages: Option<&'a Arc<PageBuffer>>,
    /// The image `rgba` belongs to (a `Sprite`'s source or mask): the compositor knows its texture
    /// by it and keeps it while consecutive frames draw it; `None`: the pixels are copied each
    /// frame.
    pub image: Option<&'a Arc<ImagePixels>>,
    /// Where the texture may be painted, of its own size (an `Svg` raster): the tiles skip it
    /// elsewhere; `None`: anywhere.
    pub painted: Option<&'a Painted>,
}

impl TexturePixels<'_> {
    /// The pixels premultiplied (composition in sRGB premultiplied), rounded to nearest.
    pub(crate) fn premultiplied(&self) -> Cow<'_, [u8]> {
        match self.alpha {
            Alpha::Premultiplied => Cow::Borrowed(self.rgba),
            Alpha::Straight => {
                // Filled in place: half the time of collecting the bytes one by one.
                let mut out = vec![0; self.rgba.len()];
                let pixels = self.rgba.as_chunks::<4>().0;
                for (to, p) in out.as_chunks_mut::<4>().0.iter_mut().zip(pixels) {
                    let a = u32::from(p[3]);
                    let mul = |c: u8| ((u32::from(c) * a + 127) / 255) as u8;
                    *to = [mul(p[0]), mul(p[1]), mul(p[2]), p[3]];
                }
                Cow::Owned(out)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every pair of a color value and an alpha, in each channel, rounded to nearest.
    #[test]
    fn premultiplied_rounds_every_pair_to_nearest() {
        let pairs = || (0..=255u8).flat_map(|c| (0..=255u8).map(move |a| (c, a)));
        let rgba: Vec<u8> = pairs().flat_map(|(c, a)| [c, 255 - c, c / 2, a]).collect();
        let pixels = TexturePixels {
            width: 256,
            height: 256,
            pages: None,
            rgba: &rgba,
            alpha: Alpha::Straight,
            image: None,
            painted: None,
        };
        let out = pixels.premultiplied();
        assert_eq!(out.len(), rgba.len());
        for ((c, a), px) in pairs().zip(out.as_chunks::<4>().0) {
            let nearest = |v: u8| (f64::from(v) * f64::from(a) / 255.0).round() as u8;
            assert_eq!(*px, [nearest(c), nearest(255 - c), nearest(c / 2), a]);
        }
    }
}

/// One frame for the compositor: the panels (shots, 0–2, and the runs of layers outside a
/// `<Shot>` between them, [`MAX_PANELS`] in all), the compositor groups and their filters
/// (`filter_first`, `filter_count`), the layers in Z order
/// (back to front), the clips of their clip stacks (`clip_first`, `clip_count`), the textures
/// they index (`tex_idx_0`, `mask_tex_idx`), the stage frames a `Stage3D` layer indexes
/// (`tex_idx_0`) and the decoded clip frames a `VideoYuv` layer samples: frame `k`'s Y plane is
/// `tex_idx_0 = 2k`, its CbCr plane `tex_idx_1 = 2k + 1`.
#[derive(Debug, Clone, Copy)]
pub struct CompositeInput<'a> {
    pub shots: &'a [PanelTransform],
    pub groups: &'a [LayerGroup],
    pub filters: &'a [GroupFilter],
    pub layers: &'a [CompositeLayer],
    pub clips: &'a [CompositeClip],
    pub textures: &'a [TexturePixels<'a>],
    pub stages: &'a [GpuFrameHandle],
    pub videos: &'a [&'a FrameBuffer],
}

/// The largest side of a texture: the Metal 2D texture limit on Apple silicon. It bounds the
/// output, an `Svg` raster and a `Sprite` source; `submit_packet` refuses a layer over it with code
/// 1, so here and in the rasterizer a larger one is an invariant.
pub const MAX_TEXTURE_SIDE: u32 = 16384;
const MAX_SIDE: u32 = MAX_TEXTURE_SIDE;

/// Checks a frame before it reaches the GPU, for every output target. A stage frame whose format, active size or grade the GPU
/// side guarantees is checked as an invariant: code 6. Anything `submit_packet` and the lowering of `FrameLayer`s guarantee
/// (groups nested at most [`MAX_GROUP_DEPTH`] deep, which `submit_packet` checks with code 1; indices and clip ranges in range, a
/// group's layers adjacent, a non-empty finite `dst_rect`, finite numbers, opacities in [0, 1], a valid premultiplied solid
/// color, clip sizes and radii not negative, a blend code of [`oxtrope_core::Blend`], at most [`MAX_SHOTS`] shots in
/// [`MAX_PANELS`] panels, a panel outside a `<Shot>` with the identity transform) is an engine invariant: code 6.
pub fn validate(input: &CompositeInput<'_>, width: u32, height: u32) -> Result<(), PipelineError> {
    if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE {
        return Err(PipelineError::usage(format!(
            "output size {width}x{height} is outside 1..={MAX_SIDE}"
        )));
    }
    let shots = input.shots.iter().filter(|s| s.isolated).count();
    if shots > MAX_SHOTS || input.shots.len() > MAX_PANELS {
        return Err(PipelineError::internal(format!(
            "{} panels, {shots} of them shots; at most {MAX_SHOTS} shots (overlap) in {MAX_PANELS} panels",
            input.shots.len()
        )));
    }
    for (i, s) in input.shots.iter().enumerate() {
        // The kernel skips scale ≤ 1e-6 and opacity ≤ 0, so only NaN, infinity and opacity > 1 are
        // out of range; a panel outside a `<Shot>` has the identity transform.
        let finite = [s.x, s.y, s.scale, s.opacity].iter().all(|v| v.is_finite());
        let identity = s.x == 0.0 && s.y == 0.0 && s.scale == 1.0 && s.opacity == 1.0;
        // A panel outside a `<Shot>` blends nothing as a whole: its layers do.
        let plain = s.isolated || (identity && s.blend == Blend::Normal);
        if !finite || s.opacity > 1.0 || !plain {
            return Err(PipelineError::internal(format!("panel {i}: {s:?}")));
        }
    }
    for (i, t) in input.textures.iter().enumerate() {
        let len = u64::from(t.width) * u64::from(t.height) * 4;
        if t.width == 0
            || t.height == 0
            || t.width > MAX_SIDE
            || t.height > MAX_SIDE
            || t.rgba.len() as u64 != len
            || !t.pages.is_none_or(|p| pages_hold(p, t))
        {
            return Err(PipelineError::internal(format!(
                "texture {i}: {}x{} with {} bytes",
                t.width,
                t.height,
                t.rgba.len()
            )));
        }
    }
    for (i, s) in input.stages.iter().enumerate() {
        check_stage(i, s)?;
    }
    for (i, v) in input.videos.iter().enumerate() {
        if !v.format().is_yuv() || v.width() > MAX_SIDE || v.height() > MAX_SIDE {
            return Err(PipelineError::internal(format!(
                "clip frame {i}: {}x{} {:?}",
                v.width(),
                v.height(),
                v.format()
            )));
        }
    }
    let mut depths = Vec::with_capacity(input.groups.len());
    for (i, g) in input.groups.iter().enumerate() {
        let parent = g.parent as usize;
        if !(0.0..=1.0).contains(&g.opacity) {
            return Err(PipelineError::internal(format!(
                "group {}: opacity {} outside [0, 1]",
                i + 1,
                g.opacity
            )));
        }
        if parent > i {
            return Err(PipelineError::internal(format!(
                "group {}: parent {parent} does not come before it",
                i + 1
            )));
        }
        let depth = if parent == 0 {
            1
        } else {
            depths[parent - 1] + 1
        };
        if depth > MAX_GROUP_DEPTH {
            return Err(PipelineError::internal(format!(
                "group {}: compositor groups nest {depth} deep; at most {MAX_GROUP_DEPTH}",
                i + 1
            )));
        }
        depths.push(depth);
        check_group_ranges(i, g, input)?;
    }
    for (i, c) in input.clips.iter().enumerate() {
        let finite = c
            .transform
            .iter()
            .chain(&c.size)
            .chain([&c.radius])
            .chain(&c.w)
            .all(|v| v.is_finite());
        if !finite || c.size.iter().chain([&c.radius]).any(|&v| v < 0.0) {
            return Err(PipelineError::internal(format!("clip {i}: {c:?}")));
        }
    }
    for (i, l) in input.layers.iter().enumerate() {
        check_layer(i, l, input)?;
    }
    for shot in 0..input.shots.len() as u32 {
        check_groups_adjacent(shot, input)?;
    }
    check_groups_in_one_panel(input)?;
    check_group_effects(input)?;
    Ok(())
}

/// A group's filter and clip ranges within the frame's filters and clips.
fn check_group_ranges(
    i: usize,
    g: &LayerGroup,
    input: &CompositeInput<'_>,
) -> Result<(), PipelineError> {
    let bad = |msg: String| Err(PipelineError::internal(format!("group {}: {msg}", i + 1)));
    let end = u64::from(g.filter_first) + u64::from(g.filter_count);
    if end > input.filters.len() as u64 {
        return bad(format!(
            "filters {}..{end} of {}",
            g.filter_first,
            input.filters.len()
        ));
    }
    let clips_end = u64::from(g.clip_first) + u64::from(g.clip_count);
    if clips_end > input.clips.len() as u64 {
        return bad(format!(
            "clips {}..{clips_end} of {}",
            g.clip_first,
            input.clips.len()
        ));
    }
    Ok(())
}

/// The groups' effects by the rules `submit_packet` checks, [`oxtrope_core::check_group_effects`]:
/// the groups' filter ranges and the layers' blend codes and groups are checked before. A
/// `Backdrop` layer's opacity is its color's alpha (the lowering puts it there).
fn check_group_effects(input: &CompositeInput<'_>) -> Result<(), PipelineError> {
    use oxtrope_core::{EffectAt, EffectGroup, EffectLayer};
    let groups: Vec<EffectGroup<'_>> = input
        .groups
        .iter()
        .map(|g| EffectGroup {
            group: g,
            filters: &input.filters[g.filter_first as usize..][..g.filter_count as usize],
        })
        .collect();
    let layers = input.layers.iter().map(|l| EffectLayer {
        group: l.group,
        backdrop: l.kind == CompositeLayer::BACKDROP,
        opacity: f64::from(l.color[3]),
        blend: Blend::from_code(l.blend).unwrap_or_default(),
    });
    oxtrope_core::check_group_effects(&groups, layers).map_err(|fault| match fault.at {
        EffectAt::Group(_) => PipelineError::internal(fault.to_string()),
        EffectAt::Layer(i) => layer_error(i, fault.msg),
    })
}

/// A compositor group is composited within one panel's accumulator: every layer in it, through its
/// nested groups too, has the same `shot_idx`.
fn check_groups_in_one_panel(input: &CompositeInput<'_>) -> Result<(), PipelineError> {
    let mut panel: Vec<Option<u32>> = vec![None; input.groups.len()];
    for (i, l) in input.layers.iter().enumerate() {
        for g in chain(l.group, input.groups) {
            let seen = &mut panel[g as usize - 1];
            match *seen {
                Some(s) if s != l.shot_idx => {
                    return Err(layer_error(
                        i,
                        format!("group {g} has layers in panels {s} and {}", l.shot_idx),
                    ));
                }
                _ => *seen = Some(l.shot_idx),
            }
        }
    }
    Ok(())
}

/// Whether a texture's pages start with exactly its pixels, premultiplied (the GPU draws them as
/// they are). The row alignment the GPU needs in place is the compositor's check.
fn pages_hold(pages: &PageBuffer, t: &TexturePixels<'_>) -> bool {
    std::ptr::eq(pages.bytes().as_ptr(), t.rgba.as_ptr())
        && pages.bytes().len() == t.rgba.len()
        && t.alpha == Alpha::Premultiplied
}

/// A stage frame as the GPU side hands it out: `Rgba8Unorm`, an active sub-rect inside its slot's
/// bucket, a grade within the ranges of `GradeParams` (all finite, saturate and contrast ≥ 0,
/// vignette, lift and the lift color in [0, 1]; `end_stage` refuses the rest as `OX_SCENE`, so here
/// it is an invariant).
fn check_stage(i: usize, s: &GpuFrameHandle) -> Result<(), PipelineError> {
    let bad = |msg: String| {
        Err(PipelineError::Internal {
            ctx: ErrorContext {
                stage_id: Some(s.stage_id),
                ..ErrorContext::default()
            },
            msg: format!("stage frame {i}: {msg}"),
            backtrace: None,
        })
    };
    if s.pixel_format != PixelFormat::Rgba8Unorm {
        return bad(format!("pixel format {:?}", s.pixel_format));
    }
    let (bw, bh) = (s.slot.width(), s.slot.height());
    if s.width == 0
        || s.height == 0
        || s.width > bw
        || s.height > bh
        || bw > MAX_SIDE
        || bh > MAX_SIDE
    {
        return bad(format!(
            "active {}x{} in a {bw}x{bh} slot",
            s.width, s.height
        ));
    }
    if let Some(msg) = s.grade.as_ref().and_then(GradeParams::out_of_range) {
        return bad(msg);
    }
    Ok(())
}

fn layer_error(i: usize, msg: String) -> PipelineError {
    PipelineError::Internal {
        ctx: ErrorContext {
            layer: Some(i as u32),
            ..ErrorContext::default()
        },
        msg,
        backtrace: None,
    }
}

fn check_layer(
    i: usize,
    l: &CompositeLayer,
    input: &CompositeInput<'_>,
) -> Result<(), PipelineError> {
    if Blend::from_code(l.blend).is_none() {
        return Err(layer_error(
            i,
            format!("blend {} is not a mode (0..=15)", l.blend),
        ));
    }
    match l.kind {
        CompositeLayer::RGBA | CompositeLayer::SOLID_RECT => {}
        CompositeLayer::BACKDROP => {
            let sprite_flags = CompositeLayer::FLAG_NEAREST | CompositeLayer::FLAG_UV_REPEAT;
            if l.mask_tex_idx != CompositeLayer::NO_MASK
                || l.flags & sprite_flags != 0
                || l.transform != CompositeLayer::IDENTITY
            {
                return Err(layer_error(
                    i,
                    "a Backdrop layer with a mask, nearest, repeat or a transform".to_owned(),
                ));
            }
        }
        CompositeLayer::STAGE_3D => {
            if l.tex_idx_0 as usize >= input.stages.len() {
                return Err(layer_error(
                    i,
                    format!("stage {} of {}", l.tex_idx_0, input.stages.len()),
                ));
            }
            // The lowering sets none of these for a stage: the kernel's stage branch samples
            // smoothly, without repeat, through an identity transform.
            let sprite_flags = CompositeLayer::FLAG_NEAREST | CompositeLayer::FLAG_UV_REPEAT;
            if l.mask_tex_idx != CompositeLayer::NO_MASK
                || l.flags & sprite_flags != 0
                || l.transform != CompositeLayer::IDENTITY
            {
                return Err(layer_error(
                    i,
                    "a Stage3D layer with a mask, nearest, repeat or a transform".to_owned(),
                ));
            }
        }
        CompositeLayer::VIDEO_YUV => {
            // The lowering gives a clip frame's planes `2k`, `2k + 1`, and none of the sprite
            // fields; `FLAG_TEN_BIT` and `FLAG_FULL_RANGE` are its frame's format.
            let k = (l.tex_idx_0 / 2) as usize;
            let Some(frame) = input.videos.get(k) else {
                return Err(layer_error(
                    i,
                    format!("clip frame {k} of {}", input.videos.len()),
                ));
            };
            let (ten_bit, full) = (frame.format().is_ten_bit(), frame.format().is_full_range());
            let sprite_flags = CompositeLayer::FLAG_NEAREST | CompositeLayer::FLAG_UV_REPEAT;
            if !l.tex_idx_0.is_multiple_of(2)
                || l.tex_idx_1 != l.tex_idx_0 + 1
                || l.mask_tex_idx != CompositeLayer::NO_MASK
                || l.flags & sprite_flags != 0
                || l.transform != CompositeLayer::IDENTITY
                || (l.flags & CompositeLayer::FLAG_TEN_BIT != 0) != ten_bit
                || (l.flags & CompositeLayer::FLAG_FULL_RANGE != 0) != full
            {
                return Err(layer_error(
                    i,
                    format!(
                        "a VideoYuv layer with planes {}, {}, a mask, nearest, repeat, a \
                         transform, or a sample depth or range other than its frame's",
                        l.tex_idx_0, l.tex_idx_1
                    ),
                ));
            }
        }
        k => return Err(layer_error(i, format!("unknown layer kind {k}"))),
    }
    if l.shot_idx as usize >= input.shots.len() {
        return Err(layer_error(
            i,
            format!("panel {} of {} panels", l.shot_idx, input.shots.len()),
        ));
    }
    if l.group as usize > input.groups.len() {
        return Err(layer_error(
            i,
            format!("group {} of {} groups", l.group, input.groups.len()),
        ));
    }
    let [x0, y0, x1, y1] = l.dst_rect;
    // Written so that NaN fails every comparison.
    if !(x0.is_finite() && y0.is_finite() && x1.is_finite() && y1.is_finite() && x0 < x1 && y0 < y1)
    {
        return Err(layer_error(i, format!("dst_rect {:?}", l.dst_rect)));
    }
    let finite = l
        .src_uv
        .iter()
        .chain(&l.box_transform)
        .chain(&l.box_w)
        .chain(&l.transform)
        .all(|v| v.is_finite());
    if !finite {
        return Err(layer_error(
            i,
            "src_uv, box_transform, box_w or transform not finite".to_owned(),
        ));
    }
    let clips_end = u64::from(l.clip_first) + u64::from(l.clip_count);
    if clips_end > input.clips.len() as u64 {
        return Err(layer_error(
            i,
            format!(
                "clips {}..{clips_end} of {}",
                l.clip_first,
                input.clips.len()
            ),
        ));
    }
    // The lowering sets FLAG_PERSPECTIVE exactly where the box or a clip is projective: the kernel
    // without the projective paths would draw such a layer affine.
    let projective = l.box_w != CompositeLayer::W_AFFINE
        || input.clips[l.clip_first as usize..clips_end as usize]
            .iter()
            .any(|c| c.w != CompositeLayer::W_AFFINE);
    if projective != (l.flags & CompositeLayer::FLAG_PERSPECTIVE != 0) {
        return Err(layer_error(
            i,
            format!(
                "FLAG_PERSPECTIVE {} for a box row {:?} and its clips",
                l.flags & CompositeLayer::FLAG_PERSPECTIVE != 0,
                l.box_w
            ),
        ));
    }
    // Premultiplied color, opacity in .a. A sprite's color multiplier may exceed 1 (tint); a
    // solid's color must be a valid premultiplied color.
    let [r, g, b, a] = l.color;
    let rgb_max = if l.kind == CompositeLayer::SOLID_RECT {
        a
    } else {
        f32::INFINITY
    };
    let channel_ok = |c: f32| c.is_finite() && (0.0..=rgb_max).contains(&c);
    if !((0.0..=1.0).contains(&a) && channel_ok(r) && channel_ok(g) && channel_ok(b)) {
        return Err(layer_error(i, format!("color {:?}", l.color)));
    }
    if l.kind == CompositeLayer::RGBA {
        let n = input.textures.len();
        if l.tex_idx_0 as usize >= n {
            return Err(layer_error(i, format!("texture {} of {n}", l.tex_idx_0)));
        }
        if l.mask_tex_idx != CompositeLayer::NO_MASK && l.mask_tex_idx as usize >= n {
            return Err(layer_error(
                i,
                format!("mask texture {} of {n}", l.mask_tex_idx),
            ));
        }
    }
    Ok(())
}

/// The group chain of a layer, outermost first.
fn chain(group: u32, groups: &[LayerGroup]) -> Vec<u32> {
    let mut out = Vec::new();
    let mut g = group;
    while g != 0 {
        out.push(g);
        g = groups[g as usize - 1].parent;
    }
    out.reverse();
    out
}

/// The kernel opens a group's accumulator at its first layer and closes it when a layer outside
/// it comes; a group whose layers are not adjacent within its shot would be composited twice.
fn check_groups_adjacent(shot: u32, input: &CompositeInput<'_>) -> Result<(), PipelineError> {
    let mut open: Vec<u32> = Vec::new();
    let mut closed = vec![false; input.groups.len()];
    for (i, l) in input
        .layers
        .iter()
        .enumerate()
        .filter(|(_, l)| l.shot_idx == shot)
    {
        let path = chain(l.group, input.groups);
        let common = open.iter().zip(&path).take_while(|(a, b)| a == b).count();
        for g in open.drain(common..) {
            closed[g as usize - 1] = true;
        }
        for &g in &path[common..] {
            if closed[g as usize - 1] {
                return Err(layer_error(
                    i,
                    format!("the layers of group {g} are not adjacent"),
                ));
            }
            open.push(g);
        }
    }
    Ok(())
}
