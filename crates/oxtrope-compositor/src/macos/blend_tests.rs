//! The 16 blend modes of Compositing and Blending Level 1 on layers and compositor groups, and
//! panels outside a `<Shot>`. Expected pixels come from the spec's formulas computed here in f64
//! (sRGB premultiplied: `co = cs·(1 − αb) + cb·(1 − αs) + αs·αb·B(Cb, Cs)`, `αo = αs + αb·(1 −
//! αs)`, with Oxtrope's unpremultiplied colour of a pixel of alpha 0 being 0); the GPU result may
//! differ by 1/255.

use super::tests::{Frame, compositor, nearest, solid, sprite, tex};
use super::tile_tests::{Heavy, heavy, outputs};
use crate::Compositor;
use oxtrope_core::{Blend, CompositeLayer, LayerGroup, OutputTarget, PanelTransform};

pub(super) type Rgba = [f64; 4];

fn over(s: Rgba, d: Rgba) -> Rgba {
    std::array::from_fn(|i| s[i] + d[i] * (1.0 - s[3]))
}

fn scale(c: Rgba, k: f64) -> Rgba {
    c.map(|v| v * k)
}

/// The colour of a premultiplied pixel: `c / α` within [0, 1], 0 where `α` is 0.
fn unpremultiplied(c: Rgba) -> [f64; 3] {
    std::array::from_fn(|i| {
        if c[3] > 0.0 {
            (c[i] / c[3]).clamp(0.0, 1.0)
        } else {
            0.0
        }
    })
}

/// `B(Cb, Cs)` of a separable mode, per channel.
fn separable(mode: Blend, cb: f64, cs: f64) -> f64 {
    let multiply = |b: f64, s: f64| b * s;
    let screen = |b: f64, s: f64| b + s - b * s;
    let hard_light = |b: f64, s: f64| {
        if s <= 0.5 {
            multiply(b, 2.0 * s)
        } else {
            screen(b, 2.0 * s - 1.0)
        }
    };
    match mode {
        Blend::Multiply => multiply(cb, cs),
        Blend::Screen => screen(cb, cs),
        Blend::Overlay => hard_light(cs, cb),
        Blend::Darken => cb.min(cs),
        Blend::Lighten => cb.max(cs),
        Blend::ColorDodge => {
            if cb == 0.0 {
                0.0
            } else if cs >= 1.0 {
                1.0
            } else {
                (cb / (1.0 - cs)).min(1.0)
            }
        }
        Blend::ColorBurn => {
            if cb >= 1.0 {
                1.0
            } else if cs == 0.0 {
                0.0
            } else {
                1.0 - ((1.0 - cb) / cs).min(1.0)
            }
        }
        Blend::HardLight => hard_light(cb, cs),
        Blend::SoftLight => {
            if cs <= 0.5 {
                cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb)
            } else {
                let d = if cb <= 0.25 {
                    ((16.0 * cb - 12.0) * cb + 4.0) * cb
                } else {
                    cb.sqrt()
                };
                cb + (2.0 * cs - 1.0) * (d - cb)
            }
        }
        Blend::Difference => (cb - cs).abs(),
        Blend::Exclusion => cb + cs - 2.0 * cb * cs,
        _ => unreachable!("{mode:?} is not separable"),
    }
}

fn lum(c: [f64; 3]) -> f64 {
    0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]
}

fn clip_color(c: [f64; 3]) -> [f64; 3] {
    let l = lum(c);
    let n = c[0].min(c[1]).min(c[2]);
    let x = c[0].max(c[1]).max(c[2]);
    let mut c = c;
    if n < 0.0 {
        c = c.map(|v| l + (v - l) * l / (l - n));
    }
    if x > 1.0 {
        c = c.map(|v| l + (v - l) * (1.0 - l) / (x - l));
    }
    c
}

fn set_lum(c: [f64; 3], l: f64) -> [f64; 3] {
    let d = l - lum(c);
    clip_color(c.map(|v| v + d))
}

fn sat(c: [f64; 3]) -> f64 {
    c[0].max(c[1]).max(c[2]) - c[0].min(c[1]).min(c[2])
}

/// The spec's `SetSat`: the largest channel becomes `s`, the smallest 0, the middle one in
/// proportion; all 0 when the channels are equal.
fn set_sat(c: [f64; 3], s: f64) -> [f64; 3] {
    let (n, x) = (c[0].min(c[1]).min(c[2]), c[0].max(c[1]).max(c[2]));
    if x > n {
        c.map(|v| (v - n) * s / (x - n))
    } else {
        [0.0; 3]
    }
}

/// The premultiplied result of `src` blended with `mode` over `dst`.
pub(super) fn blend_ref(mode: Blend, src: Rgba, dst: Rgba) -> Rgba {
    if mode == Blend::Normal {
        return over(src, dst);
    }
    let (cs, cb) = (unpremultiplied(src), unpremultiplied(dst));
    let b: [f64; 3] = match mode {
        Blend::Hue => set_lum(set_sat(cs, sat(cb)), lum(cb)),
        Blend::Saturation => set_lum(set_sat(cb, sat(cs)), lum(cb)),
        Blend::Color => set_lum(cs, lum(cb)),
        Blend::Luminosity => set_lum(cb, lum(cs)),
        _ => std::array::from_fn(|i| separable(mode, cb[i], cs[i])),
    };
    let (a_s, a_b) = (src[3], dst[3]);
    let rgb = |i: usize| src[i] * (1.0 - a_b) + dst[i] * (1.0 - a_s) + a_s * a_b * b[i];
    [rgb(0), rgb(1), rgb(2), a_s + a_b - a_s * a_b]
}

/// A straight RGBA8 texel premultiplied as the compositor stores it (rounded to nearest).
fn premul8(p: [u8; 4]) -> Rgba {
    let a = u32::from(p[3]);
    let m = |c: u8| f64::from(((u32::from(c) * a + 127) / 255) as u8) / 255.0;
    [m(p[0]), m(p[1]), m(p[2]), f64::from(p[3]) / 255.0]
}

/// Sources as straight RGBA8 texels: opaque, translucent, black, white, mid gray (the 0.5 edge of
/// the hard-light family), alpha 0.
const SOURCES: [[u8; 4]; 10] = [
    [255, 0, 0, 255],
    [40, 200, 120, 255],
    [200, 90, 30, 153],
    [128, 128, 128, 255],
    [10, 10, 250, 77],
    [255, 255, 255, 255],
    [0, 0, 0, 255],
    [230, 240, 20, 200],
    [128, 64, 192, 0],
    [64, 128, 200, 255],
];

/// Backdrops, straight `[r, g, b, a]`: opaque, translucent, mid gray, black (color-dodge's
/// `Cb = 0`), white (color-burn's `Cb = 1`), none.
const BACKDROPS: [[f64; 4]; 8] = [
    [0.2, 0.6, 0.9, 1.0],
    [0.9, 0.1, 0.4, 0.7],
    [0.5, 0.5, 0.5, 1.0],
    [0.0, 0.0, 0.0, 1.0],
    [1.0, 1.0, 1.0, 1.0],
    [0.3, 0.8, 0.1, 0.4],
    [0.0, 0.0, 0.0, 0.0],
    [0.75, 0.25, 0.6, 1.0],
];

fn premultiply(c: [f64; 4]) -> Rgba {
    // As the kernel holds a solid's color: f32.
    [c[0] * c[3], c[1] * c[3], c[2] * c[3], c[3]].map(|v| f64::from(v as f32))
}

/// Column `k` of the grid: (backdrop, source texel).
fn pair(k: usize) -> ([f64; 4], [u8; 4]) {
    (BACKDROPS[k / SOURCES.len()], SOURCES[k % SOURCES.len()])
}

const COLUMNS: usize = SOURCES.len() * BACKDROPS.len();
const ROWS: u32 = Blend::ALL.len() as u32;

#[track_caller]
fn assert_near(got: [u8; 4], want: Rgba, what: &str) {
    let want8 = want.map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
    assert!(
        got.iter().zip(&want8).all(|(g, w)| g.abs_diff(*w) <= 1),
        "{what}: got {got:?}, want {want8:?} ({want:?})"
    );
}

/// The backdrops: column `k` over every row.
fn backdrop_layers(w: u32, h: u32) -> Vec<CompositeLayer> {
    (0..COLUMNS)
        .map(|k| {
            let x = k as f32;
            solid([x, 0.0, x + 1.0, h as f32], w, h, premultiply(pair(k).0))
        })
        .collect()
}

/// Each of the 16 modes on a `SolidRect` and on an `Rgba` (texture) layer, over opaque, translucent
/// and empty backdrops, follows the spec's formulas (row = mode, column = backdrop × source).
#[test]
fn every_mode_on_solid_and_texture_layers_follows_the_spec() {
    let c = compositor();
    let (w, h) = (COLUMNS as u32, ROWS);
    let texels: Vec<u8> = SOURCES.iter().flatten().copied().collect();
    for textured in [false, true] {
        let mut layers = backdrop_layers(w, h);
        for (row, mode) in Blend::ALL.into_iter().enumerate() {
            for k in 0..COLUMNS {
                let (x, y) = (k as f32, row as f32);
                let px = [x, y, x + 1.0, y + 1.0];
                let s = k % SOURCES.len();
                let l = if textured {
                    // Texel `s` of the strip.
                    let n = SOURCES.len() as f32;
                    CompositeLayer {
                        src_uv: [s as f32 / n, 0.0, (s as f32 + 1.0) / n, 1.0],
                        ..nearest(sprite(px, w, h, 0))
                    }
                } else {
                    solid(px, w, h, premul8(SOURCES[s]))
                };
                layers.push(CompositeLayer {
                    blend: mode.code(),
                    ..l
                });
            }
        }
        let f = Frame::new(w, h, layers).textures(vec![tex(SOURCES.len() as u32, 1, &texels)]);
        let out = f.run(&c);
        for (row, mode) in Blend::ALL.into_iter().enumerate() {
            for k in 0..COLUMNS {
                let (b, s) = pair(k);
                let want = blend_ref(mode, premul8(s), premultiply(b));
                let what = format!("{mode:?} textured={textured} backdrop {b:?} source {s:?}");
                assert_near(out.rgba8(k as u32, row as u32), want, &what);
            }
        }
    }
}

/// A group with `blend` is composited into its own accumulator (its layers blend only with each
/// other: here a `multiply` layer over the group's first layer), multiplied by its opacity and
/// blended into its parent with its mode; a blended group inside a group blends with that group's
/// accumulator, not the backdrop.
#[test]
fn every_mode_on_a_group_blends_its_isolated_content_into_its_parent() {
    let c = compositor();
    let (w, h) = (COLUMNS as u32, ROWS);
    let first = [0.8, 0.3, 0.1, 0.9];
    let mut layers = backdrop_layers(w, h);
    let mut groups = Vec::new();
    for (row, mode) in Blend::ALL.into_iter().enumerate() {
        groups.push(LayerGroup {
            parent: 0,
            opacity: 0.8,
            blend: mode,
            ..Default::default()
        });
        let group = groups.len() as u32;
        let y = row as f32;
        layers.push(CompositeLayer {
            group,
            ..solid([0.0, y, w as f32, y + 1.0], w, h, premultiply(first))
        });
        for k in 0..COLUMNS {
            let x = k as f32;
            layers.push(CompositeLayer {
                group,
                blend: Blend::Multiply.code(),
                ..solid([x, y, x + 1.0, y + 1.0], w, h, premul8(pair(k).1))
            });
        }
    }
    let mut f = Frame::new(w, h, layers);
    f.groups = groups;
    let out = f.run(&c);
    for (row, mode) in Blend::ALL.into_iter().enumerate() {
        for k in 0..COLUMNS {
            let (b, s) = pair(k);
            let g = blend_ref(Blend::Multiply, premul8(s), premultiply(first));
            let want = blend_ref(mode, scale(g, f64::from(0.8f32)), premultiply(b));
            let what = format!("group {mode:?} backdrop {b:?} source {s:?}");
            assert_near(out.rgba8(k as u32, row as u32), want, &what);
        }
    }

    // Nested: a `difference` group inside a group of opacity 0.5 over an opaque backdrop: the
    // inner group blends with the outer group's red, which then goes source-over the backdrop.
    let backdrop = premultiply([0.2, 0.6, 0.9, 1.0]);
    let red = [1.0, 0.0, 0.0, 1.0];
    let gray = premultiply([0.5, 0.5, 0.5, 1.0]);
    let mut f = Frame::new(
        1,
        1,
        vec![
            solid([0.0, 0.0, 1.0, 1.0], 1, 1, backdrop),
            CompositeLayer {
                group: 1,
                ..solid([0.0, 0.0, 1.0, 1.0], 1, 1, red)
            },
            CompositeLayer {
                group: 2,
                ..solid([0.0, 0.0, 1.0, 1.0], 1, 1, gray)
            },
        ],
    );
    f.groups = vec![
        LayerGroup {
            parent: 0,
            opacity: 0.5,
            blend: Blend::Normal,
            ..Default::default()
        },
        LayerGroup {
            parent: 1,
            opacity: 1.0,
            blend: Blend::Difference,
            ..Default::default()
        },
    ];
    let inner = blend_ref(Blend::Difference, gray, red);
    let want = over(scale(inner, 0.5), backdrop);
    assert_near(f.run(&c).rgba8(0, 0), want, "nested difference group");
}

/// Panels of layers outside a `<Shot>` take their place in tree order below, between and above the
/// shots, with the identity transform, not isolated: their layers blend with the frame accumulator
/// (the shots below them included), while a layer of a shot blends only with its shot.
#[test]
fn panels_below_between_and_above_shots_blend_with_the_frame() {
    let c = compositor();
    let n = 4u32;
    let full = [0.0, 0.0, n as f32, n as f32];
    let backdrop = premultiply([0.2, 0.6, 0.9, 1.0]);
    let shot_a = premultiply([0.9, 0.5, 0.1, 0.8]);
    let between = premultiply([0.5, 0.5, 0.5, 1.0]);
    let shot_b = premultiply([0.1, 0.9, 0.3, 0.6]);
    let above = premultiply([1.0, 0.25, 0.5, 0.5]);
    let on = |panel: u32, blend: Blend, color: Rgba, px: [f32; 4]| CompositeLayer {
        shot_idx: panel,
        blend: blend.code(),
        ..solid(px, n, n, color)
    };
    // Shot B covers the right half of the frame (x 2..4) in shot space; shot A's multiply layer
    // has only its shot's transparent accumulator to blend with, so it draws as its own color.
    let mut f = Frame::new(
        n,
        n,
        vec![
            on(0, Blend::Normal, backdrop, full),
            on(1, Blend::Multiply, shot_a, full),
            on(2, Blend::Multiply, between, full),
            on(3, Blend::Normal, shot_b, [2.0, 0.0, 4.0, 4.0]),
            on(4, Blend::Difference, above, [0.0, 0.0, 4.0, 2.0]),
        ],
    );
    let shot = PanelTransform {
        opacity: 0.5,
        ..PanelTransform::IDENTITY
    };
    f.shots = vec![
        PanelTransform::PANEL,
        shot,
        PanelTransform::PANEL,
        PanelTransform::IDENTITY,
        PanelTransform::PANEL,
    ];
    let out = f.run(&c);
    for y in 0..n {
        for x in 0..n {
            let mut frame = backdrop;
            frame = over(scale(shot_a, f64::from(0.5f32)), frame);
            frame = blend_ref(Blend::Multiply, between, frame);
            if x >= 2 {
                frame = over(shot_b, frame);
            }
            if y < 2 {
                frame = blend_ref(Blend::Difference, above, frame);
            }
            assert_near(out.rgba8(x, y), frame, &format!("pixel ({x}, {y})"));
        }
    }

    // A group in a panel closes into the frame accumulator: a `screen` group over the shot below.
    let mut f = Frame::new(
        n,
        n,
        vec![
            on(0, Blend::Normal, backdrop, full),
            CompositeLayer {
                group: 1,
                ..on(1, Blend::Normal, above, full)
            },
        ],
    );
    f.shots = vec![PanelTransform::IDENTITY, PanelTransform::PANEL];
    f.groups = vec![LayerGroup {
        parent: 0,
        opacity: 0.5,
        blend: Blend::Screen,
        ..Default::default()
    }];
    let want = blend_ref(Blend::Screen, scale(above, 0.5), backdrop);
    assert_near(f.run(&c).rgba8(0, 0), want, "a screen group in a panel");

    // A shot with a blend (a blended `Group` around it): its isolated content, times its opacity,
    // blended into the frame with its mode; every mode.
    for mode in Blend::ALL {
        let mut f = Frame::new(
            n,
            n,
            vec![
                on(0, Blend::Normal, backdrop, full),
                on(1, Blend::Normal, shot_a, full),
                on(1, Blend::Difference, shot_b, full),
            ],
        );
        f.shots = vec![
            PanelTransform::PANEL,
            PanelTransform {
                opacity: 0.5,
                blend: mode,
                ..PanelTransform::IDENTITY
            },
        ];
        let content = blend_ref(Blend::Difference, shot_b, shot_a);
        let want = blend_ref(mode, scale(content, f64::from(0.5f32)), backdrop);
        assert_near(f.run(&c).rgba8(1, 1), want, &format!("a {mode:?} shot"));
    }
}

/// The heavy frame of `seed` with every mode on its layers and groups, and a panel outside a
/// `<Shot>` below its two shots and one above them (their layers copies of shot 0's).
fn blended(seed: u64, w: u32, h: u32, n: u32) -> Heavy {
    let mut heavy = heavy(seed, w, h, n, true);
    for (i, l) in heavy.layers.iter_mut().enumerate() {
        l.blend = (i * 7 % 16) as u32;
    }
    for (i, g) in heavy.groups.iter_mut().enumerate() {
        g.blend = Blend::ALL[(i * 5 + 3) % 16];
    }
    let extra: Vec<CompositeLayer> = heavy
        .layers
        .iter()
        .filter(|l| l.shot_idx == 0 && l.group == 0)
        .take(40)
        .copied()
        .collect();
    for l in &mut heavy.layers {
        l.shot_idx += 1;
    }
    let mut layers: Vec<CompositeLayer> = extra
        .iter()
        .map(|l| CompositeLayer { shot_idx: 0, ..*l })
        .collect();
    layers.append(&mut heavy.layers);
    layers.extend(extra.iter().map(|l| CompositeLayer { shot_idx: 3, ..*l }));
    heavy.layers = layers;
    for (i, s) in heavy.shots.iter_mut().enumerate() {
        s.blend = [Blend::Overlay, Blend::Hue][i % 2];
    }
    heavy.shots.insert(0, PanelTransform::PANEL);
    heavy.shots.push(PanelTransform::PANEL);
    heavy
}

/// A skipped layer gives exactly 0, which every mode leaves unchanged, so culling keeps every byte
/// with blended layers and groups and non-isolated panels too.
#[test]
fn tiles_cull_without_changing_a_byte_with_blends_and_panels() {
    use std::sync::atomic::Ordering::Relaxed;
    let c = compositor();
    for (seed, w, h, n) in [(21, 640, 360, 200), (22, 257, 131, 120)] {
        let heavy = blended(seed, w, h, n);
        let f = heavy.frame();
        let culled = outputs(&c, &f);
        c.unculled.store(true, Relaxed);
        let reference = outputs(&c, &f);
        c.unculled.store(false, Relaxed);
        for (out, (a, b)) in ["premul", "straight", "nv12"]
            .iter()
            .zip(culled.iter().zip(&reference))
        {
            let differ = a.iter().zip(b).filter(|(x, y)| x != y).count();
            assert_eq!(differ, 0, "seed {seed} {out}: {differ} bytes differ");
        }
    }
}

/// For the Metal validation child: a blended many-layer frame with panels at 1080×1080, both
/// kernels, culled and not.
pub(super) fn validation_scene(c: &Compositor) {
    use std::sync::atomic::Ordering::Relaxed;
    let heavy = blended(23, 1080, 1080, 300);
    let f = heavy.frame();
    for unculled in [false, true] {
        c.unculled.store(unculled, Relaxed);
        outputs(c, &f);
    }
    c.unculled.store(false, Relaxed);
}

/// A blend code past 15, a panel that is not a `<Shot>` with a transform or opacity, more than two
/// shots or more panels than two shots allow break invariants the packet guarantees: code 6.
#[test]
fn invalid_blends_and_panels_are_code_6() {
    let c = compositor();
    let target = OutputTarget::Bgra8 {
        premultiplied: true,
    };
    let red = [1.0, 0.0, 0.0, 1.0];
    let layer = |shot_idx: u32, blend: u32| CompositeLayer {
        shot_idx,
        blend,
        ..solid([0.0, 0.0, 1.0, 1.0], 1, 1, red)
    };
    let code = |f: &Frame<'_>| f.try_run(&c, target).map(|_| ()).map_err(|e| e.exit_code());
    assert_eq!(code(&Frame::new(1, 1, vec![layer(0, 15)])), Ok(()));
    assert_eq!(code(&Frame::new(1, 1, vec![layer(0, 16)])), Err(6));
    let mut f = Frame::new(
        1,
        1,
        vec![CompositeLayer {
            group: 1,
            ..layer(0, 0)
        }],
    );
    f.groups = vec![LayerGroup {
        parent: 0,
        opacity: 1.0,
        blend: Blend::Luminosity,
        ..Default::default()
    }];
    assert_eq!(code(&f), Ok(()));
    for moved in [
        PanelTransform {
            x: 0.1,
            ..PanelTransform::PANEL
        },
        PanelTransform {
            scale: 0.5,
            ..PanelTransform::PANEL
        },
        PanelTransform {
            opacity: 0.5,
            ..PanelTransform::PANEL
        },
    ] {
        let mut f = Frame::new(1, 1, vec![layer(0, 0)]);
        f.shots = vec![moved];
        assert_eq!(code(&f), Err(6), "{moved:?}");
    }
    let mut f = Frame::new(1, 1, vec![layer(0, 0)]);
    f.shots = vec![PanelTransform::IDENTITY; 3];
    assert_eq!(code(&f), Err(6), "three shots");
    let mut f = Frame::new(1, 1, vec![layer(0, 0)]);
    let (s, p) = (PanelTransform::IDENTITY, PanelTransform::PANEL);
    f.shots = vec![p, s, p, s, p];
    assert_eq!(code(&f), Ok(()), "two shots and three panels");
    f.shots.push(p);
    assert_eq!(code(&f), Err(6), "six panels");
    // A panel outside a `<Shot>` blends nothing as a whole; a shot may.
    let mut f = Frame::new(1, 1, vec![layer(0, 0)]);
    f.shots = vec![PanelTransform {
        blend: Blend::Multiply,
        ..PanelTransform::PANEL
    }];
    assert_eq!(code(&f), Err(6), "a blended panel outside a shot");
    f.shots[0].isolated = true;
    assert_eq!(code(&f), Ok(()), "a blended shot");
    // A compositor group's layers, nested groups included, lie in one panel.
    let mut f = Frame::new(
        1,
        1,
        vec![
            CompositeLayer {
                group: 1,
                ..layer(0, 0)
            },
            CompositeLayer {
                group: 2,
                ..layer(1, 0)
            },
        ],
    );
    f.shots = vec![p, s];
    f.groups = vec![
        LayerGroup {
            parent: 0,
            opacity: 0.5,
            blend: Blend::Normal,
            ..Default::default()
        },
        LayerGroup {
            parent: 1,
            opacity: 1.0,
            blend: Blend::Screen,
            ..Default::default()
        },
    ];
    assert_eq!(code(&f), Err(6), "a group across two panels");
    f.layers[1].shot_idx = 0;
    assert_eq!(code(&f), Ok(()), "a group in one panel");
}
