//! The neutral compositor input and output types.

/// One layer of the compositor. The layout is shared with the Metal kernel, which reads an array of
/// them as an argument buffer: 148 bytes, 4-byte aligned, no padding.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompositeLayer {
    /// [`CompositeLayer::STAGE_3D`], [`CompositeLayer::VIDEO_YUV`], [`CompositeLayer::RGBA`],
    /// [`CompositeLayer::SOLID_RECT`] or [`CompositeLayer::BACKDROP`].
    pub kind: u32,
    /// The shot, `0` or `1`.
    pub shot_idx: u32,
    /// `FrameLayer.group`: `0` = no group, `n` = `groups[n - 1]`.
    pub group: u32,
    /// RGBA/BGRA or Y.
    pub tex_idx_0: u32,
    /// UV (`VideoYuv`).
    pub tex_idx_1: u32,
    /// Normalized `[x0, y0, x1, y1]` in the frame before `PanelTransform`: the axis-aligned bounds
    /// of the layer's box.
    pub dst_rect: [f32; 4],
    /// Normalized `[u0, v0, u1, v1]` of the texture, sampled as a `Sprite`'s `uv`.
    pub src_uv: [f32; 4],
    /// Premultiplied RGBA (`SolidRect`; the sprite color multiplier); opacity in `.a`.
    pub color: [f32; 4],
    /// `[a, b, c, d, e, f]` as in CSS `matrix()`, applied as `x' = a·x + c·y + e`,
    /// `y' = b·x + d·y + f`: the normalized position in `dst_rect` ([0,1]², `(0, 0)` = `x0, y0`)
    /// → the normalized position in the layer's box ([0,1]²), which carries the group matrix
    /// (rotation, skew, mirror); the layer draws only inside its box (a turned box with 1 output px
    /// of AA, [`CompositeLayer::FLAG_BOX_AA`]), and a mask is sampled there.
    /// [`CompositeLayer::IDENTITY`]: the box is `dst_rect`.
    pub box_transform: [f32; 6],
    /// As `box_transform`: the normalized position in the box → the normalized position in
    /// `src_uv` ([0,1]², `(0, 0)` = its first corner), the inverse of the sprite's own source
    /// transform (`fit`, `srcTransform`); [`CompositeLayer::IDENTITY`] maps the box onto `src_uv`.
    pub transform: [f32; 6],
    /// Sprite mask alpha in the UV of the box; [`CompositeLayer::NO_MASK`] = none.
    pub mask_tex_idx: u32,
    /// The layer's [`Blend`] mode as its [`Blend::code`]; another value breaks an invariant (code
    /// 6).
    pub blend: u32,
    /// The layer's clip stack: `clips[clip_first..clip_first + clip_count]` of the frame, of any
    /// depth; their coverages multiply. `clip_count` 0 = no clip.
    pub clip_first: u32,
    pub clip_count: u32,
    /// `FLAG_*` bits.
    pub flags: u32,
    /// The projective row `[g, h, i]` of `box_transform`: the position in the box is `(a·x + c·y + e,
    /// b·x + d·y + f) / (g·x + h·y + i)`, drawn only where that denominator is above 0.
    /// [`CompositeLayer::W_AFFINE`] `[0, 0, 1]`: an affine box.
    pub box_w: [f32; 3],
}

/// One clip of a layer's clip stack: the box of a clipping `Group` with its corner `radius`,
/// tested at the shot-space position in output px before `PanelTransform`, so the clip moves and
/// scales with the shot. Coverage of the rounded rectangle with 1 output px of AA; 48 bytes,
/// shared with the Metal kernel.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CompositeClip {
    /// CSS `matrix()` as [`CompositeLayer::transform`]: shot px → the clip box's px.
    pub transform: [f32; 6],
    /// The box `[w, h]` in its px; the box is `[0, 0, w, h]`.
    pub size: [f32; 2],
    /// The corner radius in box px, at most half the shorter side (the kernel clamps it there).
    pub radius: f32,
    /// The projective row of `transform`: box px = `transform`'s affine part over `w[0]·x + w[1]·y +
    /// w[2]`; a position where that is not above 0 is outside the clip. [`CompositeLayer::W_AFFINE`]:
    /// an affine clip.
    pub w: [f32; 3],
}

impl CompositeLayer {
    pub const STAGE_3D: u32 = 0;
    pub const VIDEO_YUV: u32 = 1;
    pub const RGBA: u32 = 2;
    pub const SOLID_RECT: u32 = 3;
    /// A backdrop blur's area: the first layer of a group with [`LayerGroup::backdrop`], its box and
    /// clip stack the area; no texture from the lowering, and its color only the layer's opacity in
    /// `.a` (always 1, checked): the compositor fills them in.
    pub const BACKDROP: u32 = 4;

    pub const BLEND_NORMAL: u32 = Blend::Normal.code();
    pub const BLEND_SCREEN: u32 = Blend::Screen.code();

    pub const NO_MASK: u32 = u32::MAX;

    pub const FLAG_BT601: u32 = 1 << 0;
    pub const FLAG_FULL_RANGE: u32 = 1 << 1;
    pub const FLAG_CHROMA_CENTER: u32 = 1 << 2;
    pub const FLAG_NEAREST: u32 = 1 << 3;
    /// `VideoYuv`: the planes hold 10-bit values in 16-bit samples (`x420`), not 8-bit ones
    /// (`420v`).
    pub const FLAG_TEN_BIT: u32 = 1 << 4;
    pub const FLAG_UV_REPEAT: u32 = 1 << 5;
    /// The box is turned (rotated or skewed): its edges get 1 output px of AA. Set by the lowering
    /// from `box_transform` ([`CompositeLayer::box_flags`]).
    pub const FLAG_BOX_AA: u32 = 1 << 6;
    /// The box or a clip of the layer's clip stack is projective: `box_w` or a clip's `w` is not
    /// [`CompositeLayer::W_AFFINE`]. Set by the lowering; a pass with such a layer runs the kernel
    /// compiled with the projective paths (`PERSPECTIVE`), any other pass the kernel without them.
    /// Bits 7 and 8 are a `Backdrop` layer's mask mode.
    pub const FLAG_PERSPECTIVE: u32 = 1 << 9;

    pub const IDENTITY: [f32; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
    /// The projective row of an affine map: the denominator is 1 everywhere.
    pub const W_AFFINE: [f32; 3] = [0.0, 0.0, 1.0];

    /// [`CompositeLayer::FLAG_BOX_AA`] when `box_transform` turns the box's edges off the axes
    /// (a rotation other than quarter turns, a skew), else 0: a box with axis-aligned edges (the
    /// identity, a mirror, a quarter turn) keeps hard edges.
    pub fn box_flags(box_transform: &[f32; 6]) -> u32 {
        let [a, b, c, d, ..] = *box_transform;
        if (a != 0.0 && b != 0.0) || (c != 0.0 && d != 0.0) {
            Self::FLAG_BOX_AA
        } else {
            0
        }
    }

    /// The flags of a box with projective row `box_w` under clips whose rows are `clip_ws`:
    /// [`CompositeLayer::FLAG_PERSPECTIVE`] when any of them is not affine, with
    /// [`CompositeLayer::FLAG_BOX_AA`] when the box itself is projective (its edges are not kept
    /// on the axes), else [`CompositeLayer::box_flags`] of `box_transform`.
    pub fn projective_flags<'a>(
        box_transform: &[f32; 6],
        box_w: &[f32; 3],
        clip_ws: impl IntoIterator<Item = &'a [f32; 3]>,
    ) -> u32 {
        let projective_box = *box_w != Self::W_AFFINE;
        let mut flags = if projective_box {
            Self::FLAG_BOX_AA
        } else {
            Self::box_flags(box_transform)
        };
        if projective_box || clip_ws.into_iter().any(|w| *w != Self::W_AFFINE) {
            flags |= Self::FLAG_PERSPECTIVE;
        }
        flags
    }
}

/// What the compositor writes; supplied by `FrameSink::output()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputTarget {
    /// `420v`.
    Nv12Bt709VideoRange,
    /// `x420`.
    P010Bt709VideoRange,
    /// PNG, `RawPipe` (`--raw-rgba`).
    Bgra8 { premultiplied: bool },
}

/// The blend modes of Compositing and Blending Level 1: `Normal` is source-over, the others blend
/// the source with its backdrop by the spec's `B(Cb, Cs)` (12 separable, 4 non-separable) and
/// composite source-over, in sRGB premultiplied.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Blend {
    #[default]
    Normal,
    Screen,
    Multiply,
    Overlay,
    Darken,
    Lighten,
    ColorDodge,
    ColorBurn,
    HardLight,
    SoftLight,
    Difference,
    Exclusion,
    Hue,
    Saturation,
    Color,
    Luminosity,
}

impl Blend {
    /// Every mode, in [`Blend::code`] order.
    pub const ALL: [Self; 16] = [
        Self::Normal,
        Self::Screen,
        Self::Multiply,
        Self::Overlay,
        Self::Darken,
        Self::Lighten,
        Self::ColorDodge,
        Self::ColorBurn,
        Self::HardLight,
        Self::SoftLight,
        Self::Difference,
        Self::Exclusion,
        Self::Hue,
        Self::Saturation,
        Self::Color,
        Self::Luminosity,
    ];

    /// The mode in `CompositeLayer.blend` and the kernel's group (0 normal, 1 screen, …, 15
    /// luminosity).
    pub const fn code(self) -> u32 {
        self as u32
    }

    /// The mode of a code; `None` past 15.
    pub fn from_code(code: u32) -> Option<Self> {
        Self::ALL.get(code as usize).copied()
    }

    /// Its keyword, the spec's `<blend-mode>` spelling (`"color-dodge"`), as the packet carries it.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Screen => "screen",
            Self::Multiply => "multiply",
            Self::Overlay => "overlay",
            Self::Darken => "darken",
            Self::Lighten => "lighten",
            Self::ColorDodge => "color-dodge",
            Self::ColorBurn => "color-burn",
            Self::HardLight => "hard-light",
            Self::SoftLight => "soft-light",
            Self::Difference => "difference",
            Self::Exclusion => "exclusion",
            Self::Hue => "hue",
            Self::Saturation => "saturation",
            Self::Color => "color",
            Self::Luminosity => "luminosity",
        }
    }

    /// The mode of a keyword; `None` for another string.
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|b| b.name() == name)
    }
}

/// One top-level panel of a frame: a `<Shot>`, isolated, with its `transform`/`opacity` (`x`,
/// `y` as a fraction of the frame), or a run of layers outside a `<Shot>`, not isolated, with
/// the identity transform (`isolated` false).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PanelTransform {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
    pub opacity: f64,
    /// `true`: a `<Shot>`, composited into its own accumulator, then source-over into the frame;
    /// `false`: a panel whose layers go straight into the frame accumulator.
    pub isolated: bool,
    /// How a `<Shot>` blends into the frame: the blend of the outermost isolating `Group` above it;
    /// `Normal` for a panel that is not isolated.
    pub blend: Blend,
}

impl PanelTransform {
    /// A `<Shot>` with the identity transform.
    pub const IDENTITY: Self = Self {
        x: 0.0,
        y: 0.0,
        scale: 1.0,
        opacity: 1.0,
        isolated: true,
        blend: Blend::Normal,
    };

    /// A panel of layers outside a `<Shot>`: the identity transform, not isolated.
    pub const PANEL: Self = Self {
        isolated: false,
        ..Self::IDENTITY
    };
}

/// A compositor group: a `Group` with isolated opacity, a `blend` or an effect, composited into its
/// own accumulator, then its filters in order, its mask, multiplied by `opacity` and blended into
/// its parent with `blend`; `parent` `0` = the panel, `n` = `groups[n - 1]`; a parent comes before
/// its child.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct LayerGroup {
    pub parent: u32,
    pub opacity: f64,
    pub blend: Blend,
    /// The group's mask: the subtree of another group, its child, drawn only as the mask.
    pub mask: Option<GroupMask>,
    /// The group's filters: `filters[filter_first..filter_first + filter_count]` of the frame
    /// (`CompositeInput.filters`), applied in order.
    pub filter_first: u32,
    pub filter_count: u32,
    /// The backdrop blur's σ in output px (before `PanelTransform`); `0` = none. Its area is the
    /// group's [`CompositeLayer::BACKDROP`] layer.
    pub backdrop: f32,
    /// The clip stack of the group's ancestors (`clips[clip_first..clip_first + clip_count]`),
    /// which clips what its filters draw (its own clip clips its content before them).
    pub clip_first: u32,
    pub clip_count: u32,
}

/// A group's mask: the coverage `m` of each pixel is the alpha (`luma` false) or the luma of the mask
/// subtree composited alone; `source-in` keeps the group's content × `m`, `destination-out` × `(1 −
/// m)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupMask {
    /// The mask subtree's group (`n` = `groups[n - 1]`), a child of the masked group.
    pub group: u32,
    pub luma: bool,
    pub destination_out: bool,
}

/// A group filter, lengths in output px before `PanelTransform`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum GroupFilter {
    /// A 4×5 matrix, rows R, G, B, A, columns R, G, B, A, 1, on straight colour.
    ColorMatrix([f32; 20]),
    /// A Gaussian blur of deviation `sigma`.
    Blur { sigma: f32 },
    /// A shadow of the content's alpha: `color` (premultiplied) × its blur of deviation
    /// `sigma`, moved by `offset`, under the content.
    DropShadow {
        offset: [f32; 2],
        sigma: f32,
        color: [f32; 4],
    },
}

impl GroupFilter {
    /// Whether the filter reads other pixels than its own (blur, shadow): such a group draws its
    /// content into a texture first.
    pub fn is_spatial(&self) -> bool {
        !matches!(self, Self::ColorMatrix(_))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{align_of, offset_of, size_of};

    #[test]
    fn composite_layer_has_the_kernel_layout() {
        assert_eq!(size_of::<CompositeLayer>(), 148);
        assert_eq!(align_of::<CompositeLayer>(), 4);
        assert_eq!(offset_of!(CompositeLayer, dst_rect), 20);
        assert_eq!(offset_of!(CompositeLayer, box_transform), 68);
        assert_eq!(offset_of!(CompositeLayer, transform), 92);
        assert_eq!(offset_of!(CompositeLayer, mask_tex_idx), 116);
        assert_eq!(offset_of!(CompositeLayer, clip_first), 124);
        assert_eq!(offset_of!(CompositeLayer, clip_count), 128);
        assert_eq!(offset_of!(CompositeLayer, flags), 132);
        assert_eq!(offset_of!(CompositeLayer, box_w), 136);
    }

    #[test]
    fn composite_clip_has_the_kernel_layout() {
        assert_eq!(size_of::<CompositeClip>(), 48);
        assert_eq!(align_of::<CompositeClip>(), 4);
        assert_eq!(offset_of!(CompositeClip, size), 24);
        assert_eq!(offset_of!(CompositeClip, radius), 32);
        assert_eq!(offset_of!(CompositeClip, w), 36);
    }

    #[test]
    fn only_a_turned_box_is_antialiased() {
        let (s, c) = 30f32.to_radians().sin_cos();
        for (m, aa) in [
            (CompositeLayer::IDENTITY, false),
            ([-1.0, 0.0, 0.0, 2.0, 1.0, 0.0], false), // a mirror and a scale
            ([0.0, 1.0, -1.0, 0.0, 0.0, 1.0], false), // a quarter turn
            ([c, s, -s, c, 0.0, 0.0], true),          // a rotation
            ([1.0, 0.0, 0.3, 1.0, 0.0, 0.0], true),   // a skew
        ] {
            let want = if aa { CompositeLayer::FLAG_BOX_AA } else { 0 };
            assert_eq!(CompositeLayer::box_flags(&m), want, "{m:?}");
        }
    }

    /// A projective box is antialiased and takes the projective paths; a projective clip alone
    /// takes them without turning the box; affine rows change nothing.
    #[test]
    fn a_projective_box_or_clip_takes_the_perspective_paths() {
        let affine = CompositeLayer::W_AFFINE;
        let tilt = [0.2, 0.0, 1.0];
        let id = CompositeLayer::IDENTITY;
        let flags =
            |w: &[f32; 3], clips: &[[f32; 3]]| CompositeLayer::projective_flags(&id, w, clips);
        assert_eq!(flags(&affine, &[affine, affine]), 0);
        assert_eq!(
            flags(&tilt, &[]),
            CompositeLayer::FLAG_BOX_AA | CompositeLayer::FLAG_PERSPECTIVE
        );
        assert_eq!(
            flags(&affine, &[affine, tilt]),
            CompositeLayer::FLAG_PERSPECTIVE
        );
    }
}
