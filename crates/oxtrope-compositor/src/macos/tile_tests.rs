//! The compositor kernel on frames of many layers: seeded frames of hundreds of layers of every kind,
//! in one and two shots, nested groups, clip stacks, turned boxes, masks, `repeat` and `screen`, at
//! sizes that do and do not fill whole tiles.
//!
//! - `tiles_cull_without_changing_a_byte`: the kernel visits only the layers whose bounds touch a
//!   tile; the same frames with culling off (every layer at every pixel, function constant `CULL`
//!   false) give the same bytes, `Bgra8` (premultiplied and straight), `420v` and `x420`.
//! - `unpainted_tiles_are_skipped_without_changing_a_byte`: the same for sparse rasters whose painted
//!   tiles are known; `a_raster_without_marks_is_not_drawn`: that they are skipped.
//! - `kernel_reference` (run by hand): writes or checks the bytes of these frames in a directory,
//!   to show that a kernel change keeps every byte (`OX_KERNEL_REF=<dir>`, `OX_KERNEL_REF_WRITE=1`
//!   to write).

use super::Kernel;
use super::nv12_tests::p010_bytes;
use super::tests::{
    Frame, M, box_clip, boxed, clipped, compositor, mul, nearest, rect_clip, rotate_about, solid,
    sprite, tex, translate, uv_repeat,
};
use crate::pages::PageBuffer;
use crate::painted::Painted;
use crate::{Alpha, CompositeInput, Compositor, OutputPool, TexturePixels};
use objc2_metal::MTLComputePipelineState;
use oxtrope_core::{
    Blend, CompositeClip, CompositeLayer, GroupFilter, LayerGroup, OutputTarget, PanelTransform,
    PipelineConfig,
};
use std::sync::Arc;

/// A small deterministic generator (xorshift on 64 bits): values in [0, 1).
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn next(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }

    fn below(&mut self, n: u32) -> u32 {
        (self.next() * f64::from(n)) as u32
    }
}

/// The owned parts of one frame; [`Heavy::frame`] borrows its textures.
pub(super) struct Heavy {
    w: u32,
    h: u32,
    pub(super) shots: Vec<PanelTransform>,
    pub(super) groups: Vec<LayerGroup>,
    pub(super) layers: Vec<CompositeLayer>,
    clips: Vec<CompositeClip>,
    atlas: Vec<u8>,
    mask: Vec<u8>,
}

impl Heavy {
    pub(super) fn frame(&self) -> Frame<'_> {
        let mut f = Frame::new(self.w, self.h, self.layers.clone())
            .textures(vec![tex(8, 8, &self.atlas), tex(16, 16, &self.mask)])
            .clips(self.clips.clone());
        f.shots.clone_from(&self.shots);
        f.groups.clone_from(&self.groups);
        f
    }
}

/// A premultiplied color, opaque or not.
fn color(r: &mut Rng) -> [f64; 4] {
    let a = if r.next() < 0.6 {
        1.0
    } else {
        0.2 + 0.8 * r.next()
    };
    [r.next() * a, r.next() * a, r.next() * a, a]
}

/// `n` layers per shot over a `w × h` frame from `seed`; a second shot (moved, scaled, faded)
/// when `two_shots`.
pub(super) fn heavy(seed: u64, w: u32, h: u32, n: u32, two_shots: bool) -> Heavy {
    let mut r = Rng::new(seed);
    let (wf, hf) = (f64::from(w), f64::from(h));
    let atlas: Vec<u8> = (0..64u32)
        .flat_map(|i| {
            [
                (i * 37 % 256) as u8,
                (i * 91 % 256) as u8,
                (i * 13 % 256) as u8,
                255,
            ]
        })
        .collect();
    let mask: Vec<u8> = (0..256u32)
        .flat_map(|i| [255, 255, 255, (i * 7 % 256) as u8])
        .collect();
    let mut groups: Vec<LayerGroup> = Vec::new();
    let mut layers = Vec::new();
    let mut clips = Vec::new();
    let shots = if two_shots {
        vec![
            PanelTransform::IDENTITY,
            PanelTransform {
                x: 0.13,
                y: -0.07,
                scale: 0.7,
                opacity: 0.8,
                isolated: true,
                blend: oxtrope_core::Blend::Normal,
            },
        ]
    } else {
        vec![PanelTransform::IDENTITY]
    };
    for shot in 0..shots.len() as u32 {
        // A full-frame background, then the layers.
        layers.push(CompositeLayer {
            shot_idx: shot,
            ..solid([0.0, 0.0, wf as f32, hf as f32], w, h, color(&mut r))
        });
        let mut i = 0;
        while i < n {
            // A run of layers in a compositor group (nested one deeper at times), or one layer.
            let run = if r.next() < 0.15 { 2 + r.below(5) } else { 1 };
            let group = if run > 1 {
                groups.push(LayerGroup {
                    parent: 0,
                    opacity: 0.3 + 0.6 * r.next(),
                    blend: Blend::Normal,
                    ..Default::default()
                });
                let outer = groups.len() as u32;
                if r.next() < 0.4 {
                    groups.push(LayerGroup {
                        parent: outer,
                        opacity: 0.5 + 0.5 * r.next(),
                        blend: Blend::Normal,
                        ..Default::default()
                    });
                    groups.len() as u32
                } else {
                    outer
                }
            } else {
                0
            };
            for _ in 0..run {
                let mut l = layer(&mut r, w, h, &mut clips);
                l.shot_idx = shot;
                l.group = group;
                layers.push(l);
                i += 1;
            }
        }
    }
    Heavy {
        w,
        h,
        shots,
        groups,
        layers,
        clips,
        atlas,
        mask,
    }
}

/// One random layer: a solid, a turned solid, a sprite (nearest, `repeat`, masked, `screen`), a
/// large turned sprite, each possibly under a clip stack.
fn layer(r: &mut Rng, w: u32, h: u32, clips: &mut Vec<CompositeClip>) -> CompositeLayer {
    let (wf, hf) = (f64::from(w), f64::from(h));
    let size = 2.0 + r.next() * (wf.min(hf) / 6.0);
    let (x, y) = (r.next() * (wf + size) - size, r.next() * (hf + size) - size);
    let px = [x, y, x + size, y + size * (0.4 + r.next())].map(|v| v as f32);
    let k = r.next();
    let mut l = if k < 0.45 {
        solid(px, w, h, color(r))
    } else if k < 0.6 {
        let m: M = mul(
            rotate_about(r.next() * 360.0, (x + size / 2.0, y + size / 2.0)),
            translate(x, y),
        );
        CompositeLayer {
            color: color(r).map(|c| c as f32),
            ..boxed(CompositeLayer::SOLID_RECT, m, (size, size * 0.6), w, h)
        }
    } else if k < 0.9 {
        let mut s = sprite(px, w, h, 0);
        if r.next() < 0.3 {
            s = nearest(s);
        }
        if r.next() < 0.25 {
            s = uv_repeat(s);
            s.transform = [2.0, 0.0, 0.0, 2.0, 0.25, 0.0];
        }
        if r.next() < 0.2 {
            s.mask_tex_idx = 1;
        }
        if r.next() < 0.15 {
            s.blend = CompositeLayer::BLEND_SCREEN;
        }
        s.color = [1.0, 1.0, 1.0, 1.0].map(|c: f32| c * (0.4 + 0.6 * r.next() as f32));
        s
    } else {
        let big = wf.min(hf) * (0.3 + 0.4 * r.next());
        let m: M = mul(
            rotate_about(r.next() * 360.0, (x + big / 2.0, y + big / 2.0)),
            translate(x, y),
        );
        CompositeLayer {
            tex_idx_0: 0,
            ..boxed(CompositeLayer::RGBA, m, (big, big), w, h)
        }
    };
    if r.next() < 0.12 {
        let first = clips.len() as u32;
        clips.push(rect_clip(
            [x - size, y - size, x + size * 1.5, y + size * 1.2].map(|v| v as f32),
        ));
        let mut count = 1;
        if r.next() < 0.5 {
            let m = mul(
                rotate_about(r.next() * 90.0, (x + size / 2.0, y + size / 2.0)),
                translate(x - size * 0.2, y - size * 0.1),
            );
            clips.push(box_clip(m, (size * 1.1, size * 0.9), size * 0.2));
            count = 2;
        }
        l = clipped(l, first, count);
    }
    l
}

/// The `420v` planes of a frame, without row padding.
pub(super) fn nv12_bytes(c: &Compositor, f: &Frame<'_>) -> Vec<u8> {
    let target = OutputTarget::Nv12Bt709VideoRange;
    let pool = OutputPool::new(f.w, f.h, target, &PipelineConfig::VIDEO).unwrap();
    let out = pool.get().unwrap();
    let input = CompositeInput {
        shots: &f.shots,
        groups: &f.groups,
        filters: &f.filters,
        layers: &f.layers,
        clips: &f.clips,
        textures: &f.textures,
        stages: &[],
        videos: &[],
    };
    c.composite_to(&input, target, &out, super::TEST_GPU_WAIT)
        .unwrap();
    let mapped = out.map_read().unwrap();
    mapped
        .planes()
        .iter()
        .flat_map(|p| p.rows().flatten().copied().collect::<Vec<u8>>())
        .collect()
}

/// The bytes of one frame in each output: `Bgra8` premultiplied, straight, `420v` and `x420` (odd
/// sizes only where `Video` outputs allow them: the pool takes any size).
pub(super) fn outputs(c: &Compositor, f: &Frame<'_>) -> [Vec<u8>; 4] {
    let premul = f
        .try_run(
            c,
            OutputTarget::Bgra8 {
                premultiplied: true,
            },
        )
        .unwrap()
        .bgra;
    let straight = f
        .try_run(
            c,
            OutputTarget::Bgra8 {
                premultiplied: false,
            },
        )
        .unwrap()
        .bgra;
    [premul, straight, nv12_bytes(c, f), p010_bytes(c, f)]
}

/// The names of [`outputs`].
const OUTPUTS: [&str; 4] = ["premul", "straight", "nv12", "p010"];

/// The frames of these tests: (name, seed, width, height, layers per shot, two shots).
pub(super) const CASES: [(&str, u64, u32, u32, u32, bool); 6] = [
    ("hd", 1, 1920, 1080, 600, false),
    ("portrait-two-shots", 2, 1080, 1920, 300, true),
    ("square", 3, 1080, 1080, 400, true),
    ("odd", 4, 257, 131, 120, true),
    ("tiny-odd", 5, 47, 29, 40, false),
    ("one-px-row", 6, 33, 1, 10, false),
];

/// Writes (`OX_KERNEL_REF_WRITE=1`) or checks the bytes of [`CASES`] in `OX_KERNEL_REF`: run before
/// and after a kernel change, it shows the change keeps every byte.
#[test]
#[ignore = "run by hand around a kernel change"]
fn kernel_reference() {
    let dir = std::path::PathBuf::from(std::env::var("OX_KERNEL_REF").expect("OX_KERNEL_REF"));
    let write = std::env::var_os("OX_KERNEL_REF_WRITE").is_some();
    std::fs::create_dir_all(&dir).unwrap();
    let c = compositor();
    let mut differ = Vec::new();
    for (name, seed, w, h, n, two) in CASES {
        let heavy = heavy(seed, w, h, n, two);
        let f = heavy.frame();
        for (out, bytes) in OUTPUTS.iter().zip(outputs(&c, &f)) {
            let path = dir.join(format!("{name}-{out}.bin"));
            if write {
                std::fs::write(&path, &bytes).unwrap();
            } else if std::fs::read(&path).unwrap() != bytes {
                differ.push(path.display().to_string());
            }
        }
    }
    assert!(differ.is_empty(), "differ: {differ:#?}");
}

/// The tiles cull layers without changing a byte: [`CASES`] with culling on equal the same frames
/// with every layer composited at every pixel (`CULL` false), in every output.
#[test]
fn tiles_cull_without_changing_a_byte() {
    use std::sync::atomic::Ordering::Relaxed;
    let c = compositor();
    for (name, seed, w, h, n, two) in CASES {
        let heavy = heavy(seed, w, h, n, two);
        let f = heavy.frame();
        let culled = outputs(&c, &f);
        c.unculled.store(true, Relaxed);
        let reference = outputs(&c, &f);
        c.unculled.store(false, Relaxed);
        for (out, (a, b)) in OUTPUTS.iter().zip(culled.iter().zip(&reference)) {
            let differ = a.iter().zip(b).filter(|(x, y)| x != y).count();
            assert_eq!(differ, 0, "{name} {out}: {differ} bytes differ");
        }
    }
}

/// A sparse raster on pages, `w × h` px in rows of whole alignment units: `spots` painted rects of
/// a few px and as many single px, some of the least alpha there is.
fn sparse(r: &mut Rng, w: u32, h: u32, spots: u32, align_px: u32) -> (u32, Arc<PageBuffer>) {
    let padded = w.next_multiple_of(align_px);
    let mut pages = PageBuffer::zeroed((padded * h * 4) as usize);
    let px = pages.bytes_mut();
    for i in 0..2 * spots {
        let (x, y) = (r.below(w), r.below(h));
        let (rw, rh) = if i < spots {
            (1 + r.below(12), 1 + r.below(7))
        } else {
            (1, 1)
        };
        let c = if r.next() < 0.3 {
            [0, 0, 0, 1]
        } else {
            color(r).map(|c| (c * 255.0) as u8)
        };
        for (y, x) in (y..(y + rh).min(h)).flat_map(|y| (x..(x + rw).min(w)).map(move |x| (y, x))) {
            let at = ((y * padded + x) * 4) as usize;
            px[at..at + 4].copy_from_slice(&c);
        }
    }
    (padded, Arc::new(pages))
}

/// A tile skips the rasters that paint nothing in it, and no byte changes. Sparse rasters over most
/// of the frame, 1:1, scaled, mirrored and turned, in groups, under other blend modes, in a moved and
/// scaled shot and in a blurred group (a pass over a window of the frame), equal the same frames with
/// every layer at every pixel.
#[test]
fn unpainted_tiles_are_skipped_without_changing_a_byte() {
    use std::sync::atomic::Ordering::Relaxed;
    let c = compositor();
    let align_px = c.raster_row_alignment().unwrap() as u32 / 4;
    for (seed, w, h, two_shots) in [
        (21, 1920, 1080, false),
        (22, 1080, 1920, true),
        (23, 257, 131, true),
        (24, 47, 29, false),
    ] {
        let mut r = Rng::new(seed);
        let (wf, hf) = (f64::from(w), f64::from(h));
        let rasters: Vec<_> = (0..24)
            .map(|_| {
                let (rw, rh) = (1 + r.below(w), 1 + r.below(h));
                (rw, rh, sparse(&mut r, rw, rh, 12, align_px))
            })
            .collect();
        let mut layers = vec![solid([0.0, 0.0, w as f32, h as f32], w, h, color(&mut r))];
        for (i, (rw, rh, (padded, _))) in rasters.iter().enumerate() {
            let (rw, rh) = (f64::from(*rw), f64::from(*rh));
            let scale = [1.0, 1.0, 0.37, 1.9][i % 4];
            let (x, y) = (r.next() * wf * 0.4 - 9.0, r.next() * hf * 0.4 - 9.0);
            // 1:1 on whole px as the lowering puts a raster, or anywhere.
            let (x, y) = if i % 4 == 0 {
                (x.floor(), y.floor())
            } else {
                (x, y)
            };
            let u1 = (rw / f64::from(*padded)) as f32;
            let mut l = if i % 8 == 5 {
                let m = mul(
                    rotate_about(r.next() * 90.0, (x + rw / 2.0, y + rh / 2.0)),
                    translate(x, y),
                );
                CompositeLayer {
                    tex_idx_0: i as u32,
                    ..boxed(CompositeLayer::RGBA, m, (rw, rh), w, h)
                }
            } else {
                let px = [x, y, x + rw * scale, y + rh * scale].map(|v| v as f32);
                sprite(px, w, h, i as u32)
            };
            l.src_uv = if i % 8 == 3 {
                [u1, 1.0, 0.0, 0.0]
            } else {
                [0.0, 0.0, u1, 1.0]
            };
            l.shot_idx = u32::from(two_shots && i >= 12);
            l.group = [0, 1, 0, 2][i / 3 % 4] * u32::from(i < 12);
            l.blend = [Blend::Normal, Blend::Screen, Blend::Difference][i % 3].code();
            layers.push(l);
        }
        let mut f = Frame::new(w, h, layers).textures(
            rasters
                .iter()
                .map(|(_, rh, (padded, pages))| TexturePixels {
                    width: *padded,
                    height: *rh,
                    rgba: pages.bytes(),
                    alpha: Alpha::Premultiplied,
                    pages: Some(pages),
                    image: None,
                    painted: None,
                })
                .collect(),
        );
        if two_shots {
            f.shots.push(PanelTransform {
                x: 0.13,
                y: -0.07,
                scale: 0.7,
                opacity: 0.8,
                ..PanelTransform::IDENTITY
            });
        }
        f.filters = vec![GroupFilter::Blur { sigma: 3.0 }];
        f.groups = vec![
            LayerGroup {
                opacity: 0.6,
                ..Default::default()
            },
            LayerGroup {
                opacity: 1.0,
                filter_count: 1,
                ..Default::default()
            },
        ];
        let unmarked = outputs(&c, &f);
        let marks: Vec<_> = f
            .textures
            .iter()
            .map(|t| Painted::scan(t.rgba, t.width, t.height))
            .collect();
        for (t, marks) in f.textures.iter_mut().zip(&marks) {
            t.painted = Some(marks);
        }
        let marked = outputs(&c, &f);
        c.unculled.store(true, Relaxed);
        let reference = outputs(&c, &f);
        c.unculled.store(false, Relaxed);
        for (k, out) in OUTPUTS.iter().enumerate() {
            for (name, bytes) in [("marked", &marked[k]), ("unmarked", &unmarked[k])] {
                let differ = bytes
                    .iter()
                    .zip(&reference[k])
                    .filter(|(x, y)| x != y)
                    .count();
                assert_eq!(differ, 0, "{w}x{h} {out}, {name}: {differ} bytes differ");
            }
        }
    }
}

/// The tiles do skip by the marks, in every output: a painted raster whose marks say, wrongly, that it
/// is empty is not in the frame, and one marked in its left half has its tiles there.
#[test]
fn a_raster_without_marks_is_not_drawn() {
    let c = compositor();
    let (w, h) = (256u32, 64u32);
    let mut pages = PageBuffer::zeroed((w * h * 4) as usize);
    pages.bytes_mut().fill(255);
    let pages = Arc::new(pages);
    let under = solid([0.0, 0.0, w as f32, h as f32], w, h, [0.0, 0.0, 0.5, 1.0]);
    let over = sprite([0.0, 0.0, w as f32, h as f32], w, h, 0);
    let draw = |layers: Vec<CompositeLayer>, painted: Option<&Painted>| {
        let f = Frame::new(w, h, layers).textures(vec![TexturePixels {
            width: w,
            height: h,
            rgba: pages.bytes(),
            alpha: Alpha::Premultiplied,
            pages: Some(&pages),
            image: None,
            painted,
        }]);
        outputs(&c, &f)
    };
    let without = draw(vec![under], None);
    let with = draw(vec![under, over], None);
    let empty = draw(vec![under, over], Some(&Painted::new(w, h, [])));
    let half = Painted::new(w, h, [[0, 0, w as u16 / 2, h as u16]]);
    let half = draw(vec![under, over], Some(&half));
    for (k, out) in OUTPUTS.iter().enumerate() {
        assert_ne!(with[k], without[k], "{out}: the raster shows");
        assert!(empty[k] == without[k], "{out}: drawn without marks");
        // The first and the last px of the first row (of Y).
        let px = [4, 4, 1, 2][k];
        let end = (w as usize - 1) * px;
        assert_eq!(half[k][..px], with[k][..px], "{out}: the marked half");
        assert_eq!(
            half[k][end..end + px],
            without[k][end..end + px],
            "{out}: the other"
        );
    }
}

/// For the Metal validation child: many-layer frames at 1080×1920 and 1080×1080 and an odd size,
/// `Bgra8` and `420v`, with and without culling.
pub(super) fn validation_scene(c: &Compositor) {
    use std::sync::atomic::Ordering::Relaxed;
    for (seed, w, h, n) in [
        (11, 1080, 1920, 500),
        (12, 1080, 1080, 500),
        (13, 47, 29, 30),
    ] {
        let heavy = heavy(seed, w, h, n, true);
        let f = heavy.frame();
        for unculled in [false, true] {
            c.unculled.store(unculled, Relaxed);
            outputs(c, &f);
        }
    }
    c.unculled.store(false, Relaxed);
}

/// Each kernel runs a whole tile per threadgroup within `TILE_MAX` threads: `composite` 16 wide,
/// `composite_nv12` 32 wide (30 own columns) with an even height (whole 2×2 blocks), each a whole
/// number of SIMD-groups; its P010 specialization (`TEN_BIT`) and its projective one
/// (`PERSPECTIVE`) alike.
#[test]
fn tiles_fit_the_threadgroup_limits() {
    let c = compositor();
    let all = [Kernel::Bgra8, Kernel::Nv12, Kernel::P010]
        .into_iter()
        .flat_map(|k| [false, true].map(move |aa| (k, aa)))
        .flat_map(|(k, aa)| [false, true].map(move |b| (k, aa, b)))
        .flat_map(|(k, aa, b)| [false, true].map(move |e| (k, aa, b, e)))
        .flat_map(|(k, aa, b, e)| [false, true].map(move |p| (k, aa, b, e, p)));
    for (kernel, box_aa, blends, effects, perspective) in all {
        let p = c
            .pipelines
            .get(kernel, box_aa, blends, effects, perspective)
            .unwrap();
        let t = p.tile;
        assert_eq!(t.w, if kernel == Kernel::Bgra8 { 16 } else { 32 });
        assert!(t.h >= 2 && t.h.is_multiple_of(2), "{t:?}");
        // Whole SIMD-groups: the kernel's ballot and shuffles need every lane.
        assert!((t.w * t.h).is_multiple_of(32), "{t:?}");
        assert!(
            (t.w * t.h).is_multiple_of(p.state.threadExecutionWidth() as u32),
            "{t:?}"
        );
        assert!(
            (t.w * t.h) as usize <= super::TILE_MAX.min(p.state.maxTotalThreadsPerThreadgroup())
        );
    }
}

/// The P010 pipelines are compiled on the first P010 frame, not at setup (a run without 10-bit
/// output compiles nothing for it, as `BLENDS`).
#[test]
fn p010_pipelines_compile_on_the_first_p010_frame() {
    let c = compositor();
    assert!(
        c.pipelines.lazy[Kernel::P010 as usize]
            .iter()
            .flatten()
            .flatten()
            .flatten()
            .all(|p| p.get().is_none())
    );
    let f = Frame::new(
        4,
        2,
        vec![solid([0.0, 0.0, 4.0, 2.0], 4, 2, [0.5, 0.5, 0.5, 1.0])],
    );
    p010_bytes(&c, &f);
    assert!(
        c.pipelines.lazy[Kernel::P010 as usize][0][0][0][0]
            .get()
            .is_some()
    );
    assert!(
        c.pipelines.lazy[Kernel::P010 as usize][1][0][0][0]
            .get()
            .is_none()
    );
}
