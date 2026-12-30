//! The layers of one frame after `submit_packet`: the `FrameLayer` DTO with its payload owned by
//! Rust, `Sprite` sources resolved to `Arc<ImagePixels>` and `Svg` images to [`SvgImage`]s. The
//! compositor lowers them to `CompositeLayer`s.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use crate::{Blend, GroupFilter, ImagePixels, LayerGroup};

/// A `Sprite` layer: an image or atlas cutout drawn without a raster.
#[derive(Debug, Clone)]
pub struct SpriteLayer {
    /// The image (straight RGBA8) or the canvas (`upload_canvas_rgba`, straight RGBA8).
    pub src: Arc<ImagePixels>,
    /// Its alpha masks the sprite in the UVs of the layer's box.
    pub mask: Option<Arc<ImagePixels>>,
    /// Normalized `[u0, v0, u1, v1]` of `src`.
    pub uv: [f64; 4],
    /// CSS `matrix(a, b, c, d, e, f)`: normalized position in the layer's box → normalized
    /// position in `uv`.
    pub transform: [f64; 6],
    /// Premultiplied `[r, g, b, a]` multiplier.
    pub tint: [f64; 4],
    pub nearest: bool,
    pub repeat: bool,
}

/// `Video.fit`: how the clip fills the layer's `w × h` box, as CSS `object-fit` centred in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoFit {
    Fill,
    Contain,
    Cover,
}

/// A `Video` layer: the clip at `path` at time `frame` (composition frames, `t = frame / fps`),
/// read by the decoder of `(path, instance_id)`.
#[derive(Debug, Clone, PartialEq)]
pub struct VideoLayer {
    /// The clip's resolved file.
    pub path: PathBuf,
    /// `VideoRef.instance_id`: one decoder per `(path, instance_id)`.
    pub instance_id: u32,
    /// `VideoRef.source_frame`: finite, ≥ 0.
    pub frame: f64,
    pub fit: VideoFit,
    /// The clip's display size in px (its track's `naturalSize`, turned by its
    /// `preferredTransform`), for `fit`.
    pub size: (u32, u32),
    /// The quarter turn or mirror of the track's `preferredTransform`, as a CSS `matrix()` from
    /// the normalized display position to the normalized position in the decoded frame
    /// (identity: none).
    pub turn: [f64; 6],
    /// `VideoRef` `w, h`: the box in layer px, where `fit` is computed.
    pub box_size: (f64, f64),
}

/// One clip of a layer's clip stack.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LayerClip {
    /// CSS `matrix()`: output px before the `PanelTransform` → the clip box's px.
    pub transform: [f64; 6],
    /// The box `[w, h]` in its px.
    pub size: [f64; 2],
    /// The corner radius in box px.
    pub radius: f64,
    /// The projective row of `transform`; `[0, 0, 1]` = affine.
    pub w: [f64; 3],
}

/// The projective row of an affine map (a 6-number matrix).
pub const W_AFFINE: [f64; 3] = [0.0, 0.0, 1.0];

/// An `<image href>`/`<feImage href>` of an `Svg` document, resolved in `submit_packet`.
#[derive(Debug, Clone)]
pub enum SvgImage {
    /// A raster image: straight RGBA8 in sRGB (converted).
    Pixels(Arc<ImagePixels>),
    /// An SVG image (an `.svg` file or a `data:image/svg+xml` payload): drawn as vectors where the
    /// `<image>` lands, so at device size.
    Document(Arc<SvgDocument>),
}

/// An SVG image's document with its own `<image>` sources, resolved as a layer document's are.
#[derive(Debug, Clone)]
pub struct SvgDocument {
    /// The file's bytes (UTF-8, checked by the rasterizer).
    pub bytes: Arc<[u8]>,
    /// The document's own `<image href>` sources by `href`.
    pub images: HashMap<String, SvgImage>,
    /// The file path or the shortened `data:` URL, for errors.
    pub label: String,
    /// How many SVG images deep it nests, itself included: 1 + its deepest SVG image's
    /// ([`SvgDocument::new`]).
    pub nesting: usize,
}

impl SvgDocument {
    /// The document with its `nesting` counted from its sources.
    pub fn new(bytes: Arc<[u8]>, images: HashMap<String, SvgImage>, label: String) -> Self {
        let nesting = 1 + images
            .values()
            .map(|i| match i {
                SvgImage::Document(d) => d.nesting,
                SvgImage::Pixels(_) => 0,
            })
            .max()
            .unwrap_or(0);
        Self {
            bytes,
            images,
            label,
            nesting,
        }
    }
}

/// What a layer draws.
#[derive(Debug, Clone)]
pub enum LayerPayload {
    /// `Solid`: premultiplied `[r, g, b, a]` in [0, 1].
    Solid {
        rgba: [f64; 4],
    },
    /// `Svg`: the finished document (UTF-8) and its `<image href>` sources by `href`; `size` the
    /// raster's `[w, h]` in px when the document is drawn in a plane, `None` = `dst_rect`'s size
    /// rounded.
    Svg {
        bytes: Vec<u8>,
        images: HashMap<String, SvgImage>,
        size: Option<[u32; 2]>,
    },
    Sprite(SpriteLayer),
    /// `Video`: a frame of the clip decoder, as a `VideoYuv` layer.
    Video(VideoLayer),
    /// `Stage3d`: the index of its `GpuFrameHandle` in the frame's `stages` (`FrameJob.stages`).
    Stage {
        stage: u32,
    },
    /// `Backdrop`: the area of its group's backdrop blur, its box and clip stack; the compositor
    /// draws the blurred backdrop there.
    Backdrop,
}

/// One compositor group of a frame with what it owns: its filters in order and the clip stack of
/// its ancestors, outermost first. `group`'s filter and clip ranges are unset here: the lowering
/// gives them.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OwnedGroup {
    pub group: LayerGroup,
    pub filters: Vec<GroupFilter>,
    pub clip: Vec<LayerClip>,
}

impl From<LayerGroup> for OwnedGroup {
    fn from(group: LayerGroup) -> Self {
        Self {
            group,
            ..Self::default()
        }
    }
}

/// One layer of a frame in Z order.
#[derive(Debug, Clone)]
pub struct OwnedLayer {
    /// The panel.
    pub shot_idx: u8,
    /// `0` = no group, `n` = `groups[n - 1]`.
    pub group: u32,
    /// `[x, y, w, h]` in output px before the `PanelTransform`.
    pub dst_rect: [f64; 4],
    pub opacity: f64,
    /// How the layer blends into its group or panel, any layer kind.
    pub blend: Blend,
    /// CSS `matrix()`: the normalized position in `dst_rect` → the normalized position in the
    /// layer's box; the identity = the box is `dst_rect`.
    pub box_transform: [f64; 6],
    /// The projective row of `box_transform`; [`W_AFFINE`] = an affine box.
    pub box_w: [f64; 3],
    /// The clip stack, outermost first; empty = no clip.
    pub clip: Vec<LayerClip>,
    /// The layer's element path from the native backend: the prefix of its error and font warning
    /// paths.
    pub path: String,
    pub payload: LayerPayload,
}

impl OwnedLayer {
    /// The size of an `Svg` layer's raster in px: its `size`, else its `dst_rect`'s size rounded;
    /// `None` for another kind.
    pub fn raster_size(&self) -> Option<(u32, u32)> {
        match &self.payload {
            LayerPayload::Svg {
                size: Some([w, h]), ..
            } => Some((*w, *h)),
            LayerPayload::Svg { size: None, .. } => Some((
                self.dst_rect[2].round() as u32,
                self.dst_rect[3].round() as u32,
            )),
            _ => None,
        }
    }
}
