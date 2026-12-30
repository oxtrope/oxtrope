//! Group masks, filters and backdrop blur, neutral code: the passes a frame needs before the
//! kernel's own pass. A group with a spatial filter (blur, drop shadow) has its subtree composited
//! by the same kernel into a texture of its own, its filters run there, and the result enters the
//! parent's pass as one `Rgba` layer of a group that keeps the original's mask, opacity and blend;
//! a mask subtree is composited into a texture the kernel samples where its group closes; a
//! backdrop blur composites what lies under the group in its parent's accumulator into a texture,
//! blurs it, and its `Backdrop` layer draws that in the parent. A frame without effects has no plan
//! ([`plan`] gives `None`) and costs nothing more.

use oxtrope_core::{CompositeLayer, GroupFilter, LayerGroup, PanelTransform, PipelineError};

use crate::input::{CompositeInput, MAX_TEXTURE_SIDE};

/// `Group` in `composite.metal`: a compositor group of one pass, with what its close applies: its
/// colour matrices (`matrices[matrix_first..][..matrix_count]`), its mask (an intermediate texture
/// over `mask_rect`, normalized shot space), opacity, blend.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct KGroup {
    pub parent: u32,
    pub opacity: f32,
    pub blend: u32,
    pub matrix_first: u32,
    pub matrix_count: u32,
    /// The mask's texture index in the pass's argument buffer; [`CompositeLayer::NO_MASK`] = none.
    pub mask_tex: u32,
    /// [`MASK_LUMA`] | [`MASK_OUT`].
    pub mask_mode: u32,
    pub mask_rect: [f32; 4],
}

const _: () = assert!(size_of::<KGroup>() == 44);

/// `KGroup::mask_mode` and the `Backdrop` layer's flags: the mask's luma, not its alpha.
pub(crate) const MASK_LUMA: u32 = 1 << 7;
/// `destination-out`: the content × (1 − m).
pub(crate) const MASK_OUT: u32 = 1 << 8;

impl KGroup {
    /// A group without effects (no plan): its opacity and blend.
    pub(crate) fn plain(g: &LayerGroup) -> Self {
        Self {
            parent: g.parent,
            opacity: g.opacity as f32,
            blend: g.blend.code(),
            matrix_first: 0,
            matrix_count: 0,
            mask_tex: CompositeLayer::NO_MASK,
            mask_mode: 0,
            mask_rect: [0.0; 4],
        }
    }
}

/// What one pass of the kernel composites: its layers (their `group` indexes `groups`, their
/// `shot_idx` `shots`), groups and colour matrices.
#[derive(Debug, Clone, Default)]
pub(crate) struct Scene {
    pub layers: Vec<CompositeLayer>,
    pub groups: Vec<KGroup>,
    pub shots: Vec<PanelTransform>,
    pub matrices: Vec<[f32; 20]>,
}

/// A window of the output in px before `PanelTransform` (shot px), at a whole-px origin; it may
/// reach past the frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Window {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

/// A texel rectangle `[x0, y0, x1, y1]` of an intermediate (its window's px, origin at texel 0).
pub(crate) type Region = [u32; 4];

/// What a blur pass reads and writes: premultiplied RGBA, or one channel of alpha (a drop
/// shadow's) into an R16F texture, read from an RGBA texture's alpha or an R16F texture's red.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BlurMode {
    Rgba = 0,
    AlphaOfRgba = 1,
    Alpha = 2,
}

/// Shared with the Metal blur_scale kernel. Every reduced level has a one-texel
/// border. The expansion reads that border after both Gaussian passes.
#[derive(Debug, Clone, Copy)]
#[repr(C)]
pub(crate) struct ScaleParams {
    pub region: Region,
    pub size: [u32; 2],
    pub border: u32,
    pub clamp: u32,
    pub alpha: u32,
    /// Zero for a reduction, the total factor for expansion.
    pub expand: f32,
    pub pad: [u32; 2],
}

/// One pass before the kernel's own; textures by their index among the frame's intermediates.
/// A filter pass works on the logical `size` of its window (the texture's bucket may be larger:
/// [`bucket`]): taps past it are transparent (or its edge texels), and it writes only `region`,
/// what later passes read.
#[derive(Debug)]
pub(crate) enum Pass {
    /// The kernel composites `scene` over `window` into `target` (premultiplied, an output with
    /// alpha). `unbounded`: its one panel is not cut to the frame (a subtree's texture may reach
    /// past it); `opaque`: the accumulator starts opaque black (the frame of a video output).
    Composite {
        scene: Scene,
        window: Window,
        target: u32,
        unbounded: bool,
        opaque: bool,
    },
    /// One 2× box reduction, or bilinear expansion by the entire factor.
    Scale {
        src: u32,
        dst: u32,
        params: ScaleParams,
    },
    /// One axis of a Gaussian blur of deviation `sigma` from `src` into `dst`: taps past `size`
    /// are transparent, or (`clamp`) its edge texels.
    Blur {
        src: u32,
        dst: u32,
        sigma: f32,
        horizontal: bool,
        clamp: bool,
        mode: BlurMode,
        size: [u32; 2],
        region: Region,
    },
    /// A colour matrix from `src` into `dst`.
    Matrix {
        src: u32,
        dst: u32,
        matrix: [f32; 20],
        region: Region,
    },
    /// `content` over `color` × the alpha of `blurred` (its red for an R16F texture, `red`)
    /// moved by `offset` (px, bilinear, transparent past `size`), into `dst`.
    Shadow {
        content: u32,
        blurred: u32,
        dst: u32,
        offset: [f32; 2],
        color: [f32; 4],
        red: bool,
        size: [u32; 2],
        region: Region,
    },
}

/// An intermediate texture: its size (a [`bucket`] of its windows') and whether it holds one
/// channel of alpha (R16F) rather than premultiplied RGBA (RGBA16F).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct TexSize {
    pub w: u32,
    pub h: u32,
    pub alpha: bool,
}

/// Intermediates are allocated in sides of whole multiples of this (px), so a window that grows
/// or shrinks by a few px (an animated blur radius, a moving group) keeps its texture.
pub(crate) const BUCKET: u32 = 256;

/// The side of the texture a window side `side` (1..=16384) is drawn into.
pub(crate) fn bucket(side: u32) -> u32 {
    side.div_ceil(BUCKET) * BUCKET
}

/// The largest σ (output px) blurred by the exact Gaussian at full resolution. A larger σ is
/// blurred at a resolution reduced by [`blur_factor`]: the same σ gives the same blur in any frame
/// or window.
pub(crate) const EXACT_BLUR_MAX_SIGMA: f32 = 16.0;

/// The factor a blur of `sigma` reduces its resolution by: 1 (the exact Gaussian) up to `max`,
/// else the smallest power of 2 `s` with `sigma / s ≤ max`, so the reduced σ lies in
/// `(max / 2, max]`.
pub(crate) fn blur_factor(sigma: f32, max: f32) -> f32 {
    let mut s = 1.0;
    while sigma / s > max {
        s *= 2.0;
    }
    s
}

/// The σ of the Gaussian over the texels reduced by `s` (their px): the box average over `s` px
/// and the bilinear scaling back add a variance of `s²/4` px² between them (`(s² − 1)/12` and, on
/// average over the `s` phases, `s²/6 + 1/12`), so the reduced Gaussian keeps the total `σ²`.
pub(crate) fn reduced_sigma(sigma: f32, s: f32) -> f32 {
    let k = f64::from(sigma) / f64::from(s);
    (k * k - 0.25).max(0.0).sqrt() as f32
}

/// The passes of a frame, the sizes of its intermediate textures (each an RGBA16F texture of the
/// pool) and the kernel's own pass. In a pass's argument buffer the intermediates follow the
/// input's textures (their indices there are `input.textures.len() + k`).
#[derive(Debug)]
pub(crate) struct Plan {
    pub passes: Vec<Pass>,
    pub textures: Vec<TexSize>,
    pub main: Scene,
}

/// The weights of a Gaussian of deviation `sigma` at the integer offsets `0..=r`, `r = ⌈3σ⌉`,
/// normalized so the taps `−r..=r` sum to 1.
pub(crate) fn gaussian(sigma: f32) -> Vec<f32> {
    let r = radius(sigma) as usize;
    let s = f64::from(sigma);
    let raw: Vec<f64> = (0..=r)
        .map(|i| (-((i * i) as f64) / (2.0 * s * s)).exp())
        .collect();
    let sum = raw[0] + 2.0 * raw[1..].iter().sum::<f64>();
    raw.iter().map(|w| (w / sum) as f32).collect()
}

/// The exact Gaussian's radius in texels: `⌈3σ⌉`.
pub(crate) fn radius(sigma: f32) -> u32 {
    (3.0 * f64::from(sigma)).ceil() as u32
}

/// How far a blur of `sigma` reads, in px, with the exact Gaussian up to `max`: `⌈3σ⌉`; at a
/// reduction `s > 1`, `s · (⌈3σ_s⌉ + 2)` (σ_s the reduced σ): an output px reads the two reduced
/// texels around it for the bilinear scaling, each the Gaussian over `⌈3σ_s⌉` reduced texels on
/// each side, each the average of `s` px.
pub(crate) fn reach_with(sigma: f32, max: f32) -> f64 {
    match blur_factor(sigma, max) {
        1.0 => f64::from(radius(sigma)),
        s => f64::from(s) * f64::from(radius(reduced_sigma(sigma, s)) + 2),
    }
}

/// A rectangle `[x0, y0, x1, y1]` in shot px.
type Rect = [f64; 4];

fn grow(r: Rect, by: f64) -> Rect {
    [r[0] - by, r[1] - by, r[2] + by, r[3] + by]
}

fn meet(a: Rect, b: Rect) -> Rect {
    [
        a[0].max(b[0]),
        a[1].max(b[1]),
        a[2].min(b[2]),
        a[3].min(b[3]),
    ]
}

fn join(a: Rect, b: Rect) -> Rect {
    [
        a[0].min(b[0]),
        a[1].min(b[1]),
        a[2].max(b[2]),
        a[3].max(b[3]),
    ]
}

fn is_empty(r: Rect) -> bool {
    !(r[0] < r[2] && r[1] < r[3])
}

/// The bounds of `a` and `b` where either may be empty (an empty one adds nothing).
fn join_some(a: Rect, b: Rect) -> Rect {
    match (is_empty(a), is_empty(b)) {
        (true, _) => b,
        (_, true) => a,
        _ => join(a, b),
    }
}

/// Whether the frame needs a plan: a group with a mask, a filter or a backdrop blur.
pub(crate) fn has_effects(input: &CompositeInput<'_>) -> bool {
    input
        .groups
        .iter()
        .any(|g| g.mask.is_some() || g.filter_count > 0 || g.backdrop > 0.0)
}

/// The passes of a `width × height` frame with group effects, or `None` without any. `opaque`: the
/// output is a video (its frame accumulator starts opaque black). `input` is valid (`validate`).
pub(crate) fn plan(
    input: &CompositeInput<'_>,
    width: u32,
    height: u32,
    opaque: bool,
) -> Result<Option<Plan>, PipelineError> {
    plan_with(input, width, height, opaque, EXACT_BLUR_MAX_SIGMA)
}

/// [`plan`] with blurs up to `exact_max` exact (the tests' reference: `f32::INFINITY`, every blur
/// exact).
pub(crate) fn plan_with(
    input: &CompositeInput<'_>,
    width: u32,
    height: u32,
    opaque: bool,
    exact_max: f32,
) -> Result<Option<Plan>, PipelineError> {
    if !has_effects(input) {
        return Ok(None);
    }
    let mut mask_group = vec![false; input.groups.len() + 1];
    for g in input.groups {
        if let Some(m) = g.mask {
            mask_group[m.group as usize] = true;
        }
    }
    let size = [f64::from(width), f64::from(height)];
    // A panel's px: a `<Shot>` is cut to its frame, whatever its transform.
    let frame = [0.0, 0.0, size[0], size[1]];
    let mut p = Planner {
        input,
        size,
        frame,
        n_tex: input.textures.len() as u32,
        opaque,
        passes: Vec::new(),
        textures: Vec::new(),
        free: Vec::new(),
        mask_group,
        exact_max,
    };
    let all: Vec<usize> = (0..input.layers.len()).collect();
    let main = p.scene(&all, 0, frame, true)?;
    Ok(Some(Plan {
        passes: p.passes,
        textures: p.textures,
        main,
    }))
}

struct Planner<'a> {
    input: &'a CompositeInput<'a>,
    /// The frame in output px.
    size: [f64; 2],
    /// The frame in shot px: what a panel shows of its content; a backdrop is cut to it and
    /// repeats its edge texels.
    frame: Rect,
    /// The input's textures: the intermediates' indices start here.
    n_tex: u32,
    opaque: bool,
    passes: Vec<Pass>,
    textures: Vec<TexSize>,
    /// Intermediates no later pass reads, for a later one of the same size to write.
    free: Vec<u32>,
    /// `[g]`: group `g` is another group's mask (drawn only into its mask texture).
    mask_group: Vec<bool>,
    /// The largest σ blurred exactly ([`EXACT_BLUR_MAX_SIGMA`]).
    exact_max: f32,
}

/// A scene while it is built: `map[g]` = the scene's index of input group `g` (0 = not yet).
struct Build {
    scene: Scene,
    root: u32,
    map: Vec<u32>,
    main: bool,
    visible: Rect,
}

impl Planner<'_> {
    fn group(&self, g: u32) -> &LayerGroup {
        &self.input.groups[g as usize - 1]
    }

    fn filters(&self, g: u32) -> &[GroupFilter] {
        let g = self.group(g);
        &self.input.filters[g.filter_first as usize..][..g.filter_count as usize]
    }

    fn offscreen(&self, g: u32) -> bool {
        self.filters(g).iter().any(GroupFilter::is_spatial)
    }

    /// The group a layer belongs to for its scope: a `Backdrop` layer draws in its group's parent.
    fn scope_of(&self, l: &CompositeLayer) -> u32 {
        if l.kind == CompositeLayer::BACKDROP {
            self.group(l.group).parent
        } else {
            l.group
        }
    }

    /// The groups from `g` up to `root` (excluded), innermost first; `None` when `root` is not
    /// above `g`.
    fn chain(&self, mut g: u32, root: u32) -> Option<Vec<u32>> {
        let mut out = Vec::new();
        while g != root {
            if g == 0 {
                return None;
            }
            out.push(g);
            g = self.group(g).parent;
        }
        Some(out)
    }

    fn px(&self, l: &CompositeLayer) -> Rect {
        let [x0, y0, x1, y1] = l.dst_rect.map(f64::from);
        let [w, h] = self.size;
        [x0 * w, y0 * h, x1 * w, y1 * h]
    }

    fn normalized(&self, w: Window) -> [f32; 4] {
        let [fw, fh] = self.size;
        [
            f64::from(w.x) / fw,
            f64::from(w.y) / fh,
            (f64::from(w.x) + f64::from(w.w)) / fw,
            (f64::from(w.y) + f64::from(w.h)) / fh,
        ]
        .map(|v| v as f32)
    }

    /// The whole-px window around `r`; `None` when empty; past the texture limit: code 2.
    fn window(&self, r: Rect) -> Result<Option<Window>, PipelineError> {
        if is_empty(r) {
            return Ok(None);
        }
        let (x0, y0) = (r[0].floor(), r[1].floor());
        let (w, h) = (r[2].ceil() - x0, r[3].ceil() - y0);
        let max = f64::from(MAX_TEXTURE_SIDE);
        if w > max || h > max {
            return Err(PipelineError::usage(format!(
                "a group effect needs a {w}x{h} px texture; at most {MAX_TEXTURE_SIDE} px a side \
                 (a smaller blur or drop shadow)"
            )));
        }
        Ok(Some(Window {
            x: x0 as i32,
            y: y0 as i32,
            w: w as u32,
            h: h as u32,
        }))
    }

    /// An intermediate for the window (RGBA16F, or R16F for `alpha`): a free one of its bucket,
    /// or a new one.
    fn texture_of(&mut self, w: Window, alpha: bool) -> u32 {
        let size = TexSize {
            w: bucket(w.w),
            h: bucket(w.h),
            alpha,
        };
        if let Some(k) = self
            .free
            .iter()
            .position(|&t| self.textures[t as usize] == size)
        {
            return self.free.swap_remove(k);
        }
        self.textures.push(size);
        (self.textures.len() - 1) as u32
    }

    fn texture(&mut self, w: Window) -> u32 {
        self.texture_of(w, false)
    }

    /// The window's texels within `r` (shot px), whole texels.
    fn texels(w: Window, r: Rect) -> Region {
        let cut =
            |v: f64, origin: i32, n: u32| (v - f64::from(origin)).clamp(0.0, f64::from(n)) as u32;
        [
            cut(r[0].floor(), w.x, w.w),
            cut(r[1].floor(), w.y, w.h),
            cut(r[2].ceil(), w.x, w.w),
            cut(r[3].ceil(), w.y, w.h),
        ]
    }

    /// `region` grown by `by` texels on each side, within the window.
    fn widen(w: Window, region: Region, bx: u32, by: u32) -> Region {
        [
            region[0].saturating_sub(bx),
            region[1].saturating_sub(by),
            (region[2] + bx).min(w.w),
            (region[3] + by).min(w.h),
        ]
    }

    fn release(&mut self, t: u32) {
        self.free.push(t);
    }

    /// The scene of the layers `sel` (input indices, in order) under `root` (its content; 0 = the
    /// panels), whose results matter within `visible` (shot px). `main`: the kernel's own pass,
    /// with the frame's panels; else one identity panel, isolated.
    fn scene(
        &mut self,
        sel: &[usize],
        root: u32,
        visible: Rect,
        main: bool,
    ) -> Result<Scene, PipelineError> {
        let mut b = Build {
            scene: Scene {
                shots: if main {
                    self.input.shots.to_vec()
                } else {
                    vec![PanelTransform::IDENTITY]
                },
                ..Scene::default()
            },
            root,
            map: vec![0; self.input.groups.len() + 1],
            main,
            visible,
        };
        let mut i = 0;
        while i < sel.len() {
            let li = sel[i];
            let l = self.input.layers[li];
            let scope = self.scope_of(&l);
            let chain = self.chain(scope, root).unwrap_or_default();
            // A mask's subtree is drawn only into its mask texture.
            if chain.iter().any(|&g| self.mask_group[g as usize]) {
                i += 1;
                continue;
            }
            // The outermost group with a spatial filter: its subtree goes into a texture.
            if let Some(&o) = chain.iter().rev().find(|&&g| self.offscreen(g)) {
                let n = sel[i..]
                    .iter()
                    .take_while(|&&k| {
                        let m = &self.input.layers[k];
                        self.chain(self.scope_of(m), root)
                            .is_some_and(|c| c.contains(&o))
                    })
                    .count();
                let members = sel[i..i + n].to_vec();
                i += n;
                if let Some((tex, win)) = self.offscreen_texture(o, &members, visible)? {
                    let group = self.map(&mut b, o)?;
                    let g = self.group(o);
                    b.scene.layers.push(CompositeLayer {
                        kind: CompositeLayer::RGBA,
                        shot_idx: if main { l.shot_idx } else { 0 },
                        group,
                        tex_idx_0: self.n_tex + tex,
                        tex_idx_1: 0,
                        dst_rect: self.normalized(win),
                        // The window's texels of its bucket's texture (a cutout: its edge texels
                        // clamp).
                        src_uv: [0.0, 0.0, fraction(win.w), fraction(win.h)],
                        color: [1.0; 4],
                        box_transform: CompositeLayer::IDENTITY,
                        transform: CompositeLayer::IDENTITY,
                        mask_tex_idx: CompositeLayer::NO_MASK,
                        blend: CompositeLayer::BLEND_NORMAL,
                        clip_first: g.clip_first,
                        clip_count: g.clip_count,
                        // Its clips may be projective: an identity box.
                        flags: crate::lower::box_flags_under(
                            &CompositeLayer::IDENTITY,
                            &CompositeLayer::W_AFFINE,
                            &self.input.clips[g.clip_first as usize..][..g.clip_count as usize],
                        ),
                        box_w: CompositeLayer::W_AFFINE,
                    });
                }
                continue;
            }
            i += 1;
            if l.kind == CompositeLayer::BACKDROP {
                self.backdrop(&mut b, l, scope)?;
                continue;
            }
            let group = self.map(&mut b, l.group)?;
            b.scene.layers.push(CompositeLayer {
                group,
                shot_idx: if main { l.shot_idx } else { 0 },
                ..l
            });
        }
        Ok(b.scene)
    }

    /// The scene index of input group `g` under the build's root, created with its ancestors on
    /// first use: a group with a spatial filter keeps only its mask, opacity and blend (its filters
    /// ran on its texture); colour matrices alone run where it closes.
    fn map(&mut self, b: &mut Build, g: u32) -> Result<u32, PipelineError> {
        if g == b.root || g == 0 {
            return Ok(0);
        }
        if b.map[g as usize] != 0 {
            return Ok(b.map[g as usize]);
        }
        let group = *self.group(g);
        let parent = self.map(b, group.parent)?;
        let mut k = KGroup {
            parent,
            ..KGroup::plain(&group)
        };
        if !self.offscreen(g) {
            let matrices: Vec<[f32; 20]> = self
                .filters(g)
                .iter()
                .filter_map(|f| match f {
                    GroupFilter::ColorMatrix(m) => Some(*m),
                    _ => None,
                })
                .collect();
            k.matrix_first = b.scene.matrices.len() as u32;
            k.matrix_count = matrices.len() as u32;
            b.scene.matrices.extend(matrices);
        }
        if let Some(m) = group.mask {
            let (tex, rect) = self.mask_texture(m.group, b.visible)?;
            k.mask_tex = self.n_tex + tex;
            k.mask_rect = rect;
            k.mask_mode =
                if m.luma { MASK_LUMA } else { 0 } | if m.destination_out { MASK_OUT } else { 0 };
        }
        b.scene.groups.push(k);
        let id = b.scene.groups.len() as u32;
        b.map[g as usize] = id;
        Ok(id)
    }

    /// The layers in group `g`'s subtree (by their scope), in order.
    fn subtree(&self, g: u32) -> Vec<usize> {
        (0..self.input.layers.len())
            .filter(|&k| {
                let l = &self.input.layers[k];
                self.chain(self.scope_of(l), 0)
                    .is_some_and(|c| c.contains(&g))
            })
            .collect()
    }

    /// Bounds of a scene's layers in shot px, grown by 1 px (a turned box's AA fringe).
    fn bounds(&self, s: &Scene) -> Rect {
        s.layers
            .iter()
            .map(|l| grow(self.px(l), 1.0))
            .reduce(join)
            .unwrap_or([0.0; 4])
    }

    /// Mask group `m` composited alone into a texture: its index and rectangle (normalized).
    fn mask_texture(&mut self, m: u32, visible: Rect) -> Result<(u32, [f32; 4]), PipelineError> {
        let sel = self.subtree(m);
        let scene = self.scene(&sel, m, visible, false)?;
        // An empty mask is one transparent px: outside its texture the kernel reads 0.
        let r = if scene.layers.is_empty() {
            [visible[0], visible[1], visible[0] + 1.0, visible[1] + 1.0]
        } else {
            meet(self.bounds(&scene), visible)
        };
        let win = self.window(r)?.unwrap_or(Window {
            x: visible[0].floor() as i32,
            y: visible[1].floor() as i32,
            w: 1,
            h: 1,
        });
        // Composited over its whole bucket, so the texture holds the mask everywhere it is read
        // (`LINEAR_ZERO` past its edge).
        let full = Window {
            w: bucket(win.w),
            h: bucket(win.h),
            ..win
        };
        let t = self.texture(win);
        self.passes.push(Pass::Composite {
            scene,
            window: full,
            target: t,
            unbounded: true,
            opaque: false,
        });
        Ok((t, self.normalized(full)))
    }

    /// Group `o`'s subtree (`members`) composited into a texture, then its filters in order: the
    /// final texture and its window, `None` when it draws nothing within `visible`.
    fn offscreen_texture(
        &mut self,
        o: u32,
        members: &[usize],
        visible: Rect,
    ) -> Result<Option<(u32, Window)>, PipelineError> {
        let filters = self.filters(o).to_vec();
        // How far a filter reads: what lies further from the visible window changes nothing.
        let max = self.exact_max;
        let reach = |sigma| reach_with(sigma, max);
        let reach_of = |f: &GroupFilter| -> f64 {
            match *f {
                GroupFilter::ColorMatrix(_) => 0.0,
                GroupFilter::Blur { sigma } => reach(sigma),
                GroupFilter::DropShadow { offset, sigma, .. } => {
                    reach(sigma) + f64::from(offset[0].abs().max(offset[1].abs())).ceil()
                }
            }
        };
        let reaches: Vec<f64> = filters.iter().map(reach_of).collect();
        let total: f64 = reaches.iter().sum();
        let around = grow(visible, total);
        let scene = self.scene(members, o, around, false)?;
        if scene.layers.is_empty() {
            return Ok(None);
        }
        // The window holds what the passes read and write: each texture's content (`r`: the bounds
        // grown by the filters so far) where the passes after it read it (the visible window grown
        // by their reach), and a shadow's blurred alpha where the shadow reads it (moved back by
        // the offset). Past the window every pass reads transparent, which is what lies there, so a
        // large σ in a small frame allocates about the frame.
        let mut r = self.bounds(&scene);
        let mut span = meet(r, around);
        for (k, f) in filters.iter().enumerate() {
            let need = grow(visible, reaches[k + 1..].iter().sum());
            r = match *f {
                GroupFilter::ColorMatrix(_) => r,
                GroupFilter::Blur { sigma } => grow(r, reach(sigma)),
                GroupFilter::DropShadow { offset, sigma, .. } => {
                    let [dx, dy] = offset.map(f64::from);
                    let blurred = grow(r, reach(sigma));
                    let read = [need[0] - dx, need[1] - dy, need[2] - dx, need[3] - dy];
                    span = join_some(span, meet(blurred, read));
                    let moved = [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy];
                    join(r, grow(moved, reach(sigma)))
                }
            };
            span = join_some(span, meet(r, need));
        }
        let Some(win) = self.window(span)? else {
            return Ok(None);
        };
        let mut cur = self.texture(win);
        self.passes.push(Pass::Composite {
            scene,
            window: win,
            target: cur,
            unbounded: true,
            opaque: false,
        });
        let size = [win.w, win.h];
        for (k, f) in filters.into_iter().enumerate() {
            // What the filters after this one read of its result: the visible window grown by their
            // reach (each pass writes only that).
            let need = Self::texels(win, grow(visible, reaches[k + 1..].iter().sum()));
            match f {
                GroupFilter::ColorMatrix(matrix) => {
                    let dst = self.texture(win);
                    self.passes.push(Pass::Matrix {
                        src: cur,
                        dst,
                        matrix,
                        region: need,
                    });
                    self.release(cur);
                    cur = dst;
                }
                GroupFilter::Blur { sigma } => {
                    if sigma > 0.0 {
                        let dst = self.blur(cur, win, sigma, false, false, need);
                        self.release(cur);
                        cur = dst;
                    }
                }
                GroupFilter::DropShadow {
                    offset,
                    sigma,
                    color,
                } => {
                    // Only the content's alpha is blurred (R16F), read back by the offset.
                    let (blurred, red) = if sigma > 0.0 {
                        let off = f64::from(offset[0].abs().max(offset[1].abs())).ceil() as u32;
                        let region = Self::widen(win, need, off, off);
                        (self.blur(cur, win, sigma, false, true, region), true)
                    } else {
                        (cur, false)
                    };
                    let dst = self.texture(win);
                    self.passes.push(Pass::Shadow {
                        content: cur,
                        blurred,
                        dst,
                        offset,
                        color,
                        red,
                        size,
                        region: need,
                    });
                    if blurred != cur {
                        self.release(blurred);
                    }
                    self.release(cur);
                    cur = dst;
                }
            }
        }
        Ok(Some((cur, win)))
    }

    /// Both axes of a blur of `src` written over `region` (`alpha`: of its alpha only, into
    /// R16F textures): the result's texture (`src` stays). The horizontal pass covers the rows the
    /// vertical one reads.
    fn blur(
        &mut self,
        src: u32,
        win: Window,
        sigma: f32,
        clamp: bool,
        alpha: bool,
        region: Region,
    ) -> u32 {
        let factor = blur_factor(sigma, self.exact_max);
        if factor > 1.0 {
            // Keep a pure edge outside even a partial final box. Repeating that
            // edge gives backdrop blur the frame's original boundary condition.
            let mut level = win;
            let mut input = src;
            let mut scale = 1.0;
            while scale < factor {
                let border = u32::from(input != src);
                let next = Window {
                    x: 0,
                    y: 0,
                    w: (level.w - 2 * border).div_ceil(2) + 2,
                    h: (level.h - 2 * border).div_ceil(2) + 2,
                };
                let dst = self.texture_of(next, alpha);
                self.passes.push(Pass::Scale {
                    src: input,
                    dst,
                    params: ScaleParams {
                        region: [0, 0, next.w, next.h],
                        size: [level.w, level.h],
                        border,
                        clamp: u32::from(clamp),
                        alpha: u32::from(alpha && input == src),
                        expand: 0.0,
                        pad: [0; 2],
                    },
                });
                if input != src {
                    self.release(input);
                }
                input = dst;
                level = next;
                scale *= 2.0;
            }
            let low = self.gaussian_passes(
                input,
                level,
                reduced_sigma(sigma, factor),
                clamp,
                alpha,
                [0, 0, level.w, level.h],
            );
            self.release(input);
            let dst = self.texture_of(win, alpha);
            self.passes.push(Pass::Scale {
                src: low,
                dst,
                params: ScaleParams {
                    region,
                    size: [level.w, level.h],
                    border: 1,
                    clamp: 0,
                    alpha: 0,
                    expand: factor,
                    pad: [0; 2],
                },
            });
            self.release(low);
            return dst;
        }
        self.gaussian_passes(src, win, sigma, clamp, alpha, region)
    }

    fn gaussian_passes(
        &mut self,
        src: u32,
        win: Window,
        sigma: f32,
        clamp: bool,
        alpha: bool,
        region: Region,
    ) -> u32 {
        let rows = Self::widen(win, region, 0, radius(sigma));
        let size = [win.w, win.h];
        let src_alpha = self.textures[src as usize].alpha;
        let h = self.texture_of(win, alpha);
        self.passes.push(Pass::Blur {
            src,
            dst: h,
            sigma,
            horizontal: true,
            clamp,
            mode: match (alpha, src_alpha) {
                (false, _) => BlurMode::Rgba,
                (true, false) => BlurMode::AlphaOfRgba,
                (true, true) => BlurMode::Alpha,
            },
            size,
            region: rows,
        });
        let v = self.texture_of(win, alpha);
        self.passes.push(Pass::Blur {
            src: h,
            dst: v,
            sigma,
            horizontal: false,
            clamp,
            mode: if alpha {
                BlurMode::Alpha
            } else {
                BlurMode::Rgba
            },
            size,
            region,
        });
        self.release(h);
        v
    }

    /// A backdrop blur's layer `l` (its group's first, drawn in `scope`, the group's parent): what
    /// the scene holds so far in `scope`'s accumulator, composited over the area grown by the
    /// blur's reach (cut to the frame in shot px, whose edge texels repeat), blurred, and drawn by
    /// the layer with the group's opacity and mask as its weight.
    fn backdrop(
        &mut self,
        b: &mut Build,
        l: CompositeLayer,
        scope: u32,
    ) -> Result<(), PipelineError> {
        let e = *self.group(l.group);
        let area = meet(grow(self.px(&l), 1.0), b.visible);
        // Cut to the frame (shot px), whose edge texels repeat, also inside a subtree's texture
        // that reaches past it.
        // The reduction boxes belong to the frame. Moving a backdrop's box
        // changes its coverage but must keep the same samples in the overlap.
        let mut source = grow(area, reach_with(e.backdrop, self.exact_max));
        let factor = f64::from(blur_factor(e.backdrop, self.exact_max));
        for origin in &mut source[..2] {
            *origin = (*origin / factor).floor() * factor;
        }
        let source = meet(source, self.frame);
        if is_empty(area) {
            return Ok(());
        }
        let Some(win) = self.window(source)? else {
            return Ok(());
        };
        let parent = self.map(b, scope)?;
        let own = self.map(b, l.group)?;
        // What lies under the group in its parent's accumulator, composited alone.
        let (scene, unbounded, opaque) = if parent == 0 {
            if !b.main {
                (self.reshot(&b.scene, None), true, false)
            } else if self.input.shots[l.shot_idx as usize].isolated {
                (self.reshot(&b.scene, Some(l.shot_idx)), false, false)
            } else {
                // A panel outside a `<Shot>`: the frame so far, every panel with its transform.
                (b.scene.clone(), false, self.opaque)
            }
        } else {
            (rooted(&b.scene, parent), !b.main, false)
        };
        let under = self.texture(win);
        self.passes.push(Pass::Composite {
            scene,
            window: win,
            target: under,
            unbounded,
            opaque,
        });
        // The layer reads the blur over its area, and a texel past it bilinearly.
        let read = Self::widen(win, Self::texels(win, area), 1, 1);
        let blurred = self.blur(under, win, e.backdrop, true, false, read);
        self.release(under);
        let k = b.scene.groups[own as usize - 1];
        let mut flags = l.flags;
        let mut transform = CompositeLayer::IDENTITY;
        if k.mask_tex != CompositeLayer::NO_MASK {
            flags |= k.mask_mode;
            transform[..4].copy_from_slice(&k.mask_rect);
        }
        b.scene.layers.push(CompositeLayer {
            group: parent,
            shot_idx: if b.main { l.shot_idx } else { 0 },
            tex_idx_0: self.n_tex + blurred,
            src_uv: self.normalized(win),
            // The window's share of its bucket's texture, which the kernel clamps to.
            color: [fraction(win.w), fraction(win.h), 0.0, e.opacity as f32],
            mask_tex_idx: k.mask_tex,
            transform,
            flags,
            ..l
        });
        Ok(())
    }

    /// The scene so far as one identity panel: the layers of panel `only` (all for `None`).
    fn reshot(&self, s: &Scene, only: Option<u32>) -> Scene {
        Scene {
            layers: s
                .layers
                .iter()
                .filter(|l| only.is_none_or(|p| l.shot_idx == p))
                .map(|l| CompositeLayer { shot_idx: 0, ..*l })
                .collect(),
            groups: s.groups.clone(),
            shots: vec![PanelTransform::IDENTITY],
            matrices: s.matrices.clone(),
        }
    }
}

/// A window side's share of its bucket's side.
fn fraction(side: u32) -> f32 {
    (f64::from(side) / f64::from(bucket(side))) as f32
}

/// The layers of scene group `g`'s subtree as one identity panel, `g`'s children at the root (its
/// own close is not part of its accumulator).
fn rooted(s: &Scene, g: u32) -> Scene {
    let within = |mut k: u32| -> bool {
        while k != 0 {
            if k == g {
                return true;
            }
            k = s.groups[k as usize - 1].parent;
        }
        false
    };
    let mut index = vec![0u32; s.groups.len() + 1];
    let mut groups = Vec::new();
    for (i, k) in s.groups.iter().enumerate() {
        let id = i as u32 + 1;
        if id != g && within(id) {
            let parent = if k.parent == g {
                0
            } else {
                index[k.parent as usize]
            };
            groups.push(KGroup { parent, ..*k });
            index[id as usize] = groups.len() as u32;
        }
    }
    Scene {
        layers: s
            .layers
            .iter()
            .filter(|l| within(l.group))
            .map(|l| CompositeLayer {
                group: if l.group == g {
                    0
                } else {
                    index[l.group as usize]
                },
                shot_idx: 0,
                ..*l
            })
            .collect(),
        groups,
        shots: vec![PanelTransform::IDENTITY],
        matrices: s.matrices.clone(),
    }
}
