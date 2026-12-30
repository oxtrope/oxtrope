//! The kept textures of `Sprite` images and canvases: the same bytes as an upload per frame, never an
//! old picture, and only the last frame's kept.

use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use objc2::rc::Weak as ObjcWeak;
use oxtrope_core::{
    Blend, CompositeLayer, ImagePixels, OutputTarget, PanelTransform, PipelineConfig, PixelData,
};

use super::tests::{Frame, base, compositor, nearest, sprite, uv_repeat};
use super::{Compositor, OutputPool};
use crate::{Alpha, CompositeInput, TexturePixels};

type Image = Arc<ImagePixels>;

/// A `w × h` picture with every alpha and colors that differ by `seed`.
fn image(w: u32, h: u32, seed: u32) -> Image {
    let rgba = (0..w * h)
        .flat_map(|i| {
            [
                i * 37 + seed * 91,
                i * 11 + seed * 53,
                i * 71 + seed * 17,
                i * 13 + seed,
            ]
        })
        .map(|v| v as u8)
        .collect();
    Arc::new(ImagePixels {
        width: w,
        height: h,
        data: PixelData::Rgba8(rgba),
    })
}

/// One opaque color, the pixels of `[r, g, b]`.
fn flat(w: u32, h: u32, [r, g, b]: [u8; 3]) -> Image {
    Arc::new(ImagePixels {
        width: w,
        height: h,
        data: PixelData::Rgba8([r, g, b, 255].repeat((w * h) as usize)),
    })
}

fn tex(image: &Image) -> TexturePixels<'_> {
    let PixelData::Rgba8(rgba) = &image.data;
    TexturePixels {
        width: image.width,
        height: image.height,
        rgba,
        alpha: Alpha::Straight,
        pages: None,
        image: Some(image),
        painted: None,
    }
}

const W: u32 = 64;
const H: u32 = 40;

fn frame<'a>(layers: Vec<CompositeLayer>, images: &[&'a Image]) -> Frame<'a> {
    Frame::new(W, H, layers).textures(images.iter().map(|i| tex(i)).collect())
}

/// The frame drawn with an upload of every texture, as an input without images is.
fn uploaded(c: &Compositor, layers: Vec<CompositeLayer>, images: &[&Image]) -> Vec<u8> {
    let textures = images
        .iter()
        .map(|i| TexturePixels {
            image: None,
            ..tex(i)
        })
        .collect();
    Frame::new(W, H, layers).textures(textures).run(c).bgra
}

/// The kept images and their textures, by address.
fn kept(c: &Compositor) -> Vec<(*const ImagePixels, usize)> {
    c.images
        .kept()
        .iter()
        .map(|k| {
            let texture = objc2::rc::Retained::as_ptr(k.texture.texture());
            (k.image.as_ptr(), texture.cast::<()>() as usize)
        })
        .collect()
}

/// Still, moved, resized on screen, tinted, repeated, masked and blended sprites, and images that
/// change, come back and change size, over one compositor: every frame has the bytes of uploading
/// each texture again, and a still image keeps its texture.
#[test]
fn kept_textures_draw_the_bytes_of_an_upload_per_frame() {
    let (c, reference) = (compositor(), compositor());
    let (a, b, large, mask) = (
        image(16, 16, 1),
        image(16, 16, 2),
        image(48, 31, 3),
        image(9, 7, 4),
    );
    let at = |x: f32, w: f32, h: f32, t: u32| sprite([x, 2.0, x + w, 2.0 + h], W, H, t);
    let tinted = CompositeLayer {
        color: [0.5, 0.25, 0.75, 0.75],
        ..at(3.0, 20.0, 20.0, 0)
    };
    let masked = CompositeLayer {
        mask_tex_idx: 1,
        ..at(5.5, 40.0, 30.0, 0)
    };
    let repeated = uv_repeat(CompositeLayer {
        src_uv: [0.3, -0.2, 2.3, 1.8],
        ..at(1.0, 50.0, 33.0, 0)
    });
    let screen = CompositeLayer {
        blend: Blend::Screen as u32,
        ..at(20.0, 30.0, 30.0, 1)
    };
    let steps: Vec<(Vec<CompositeLayer>, Vec<&Image>)> = vec![
        (vec![at(0.0, 16.0, 16.0, 0)], vec![&a]),
        (vec![at(0.0, 16.0, 16.0, 0)], vec![&a]),
        (vec![at(7.3, 16.0, 16.0, 0)], vec![&a]),
        (vec![at(7.3, 41.0, 29.0, 0)], vec![&a]),
        (vec![nearest(at(7.3, 41.0, 29.0, 0))], vec![&a]),
        (vec![tinted], vec![&a]),
        // The first image is another one, then both, in both orders.
        (vec![tinted], vec![&b]),
        (vec![masked], vec![&b, &mask]),
        (vec![masked], vec![&a, &mask]),
        (vec![masked, screen], vec![&mask, &a]),
        (vec![repeated], vec![&a]),
        (vec![repeated], vec![&large]),
        (vec![repeated, screen], vec![&large, &b]),
        (vec![at(0.0, 16.0, 16.0, 0)], vec![&a]),
    ];
    let mut last: Vec<(*const ImagePixels, usize)> = Vec::new();
    for (i, (layers, images)) in steps.into_iter().enumerate() {
        let got = frame(layers.clone(), &images).run(&c).bgra;
        assert!(got == uploaded(&reference, layers, &images), "step {i}");
        assert!(kept(&reference).is_empty(), "no image, nothing kept");
        let now = kept(&c);
        for (image, texture) in &now {
            if let Some((_, before)) = last.iter().find(|(p, _)| p == image) {
                assert_eq!(
                    texture, before,
                    "step {i}: a still image is not uploaded again"
                );
            }
        }
        assert_eq!(
            now.len(),
            images.len(),
            "step {i}: only this frame's images"
        );
        last = now;
    }
}

/// An image that goes and another of its size decoded after it (its memory the likeliest to be
/// reused), and a new canvas on every frame: each frame draws its own picture, one texture is
/// kept, and the textures before it are freed.
#[test]
fn a_changed_image_is_never_drawn_old_and_does_not_pile_up() {
    let c = compositor();
    let layers = || vec![sprite([0.0, 0.0, W as f32, H as f32], W, H, 0)];
    let mut before: Option<ObjcWeak<_>> = None;
    for i in 0..60u8 {
        let color = [i * 4, 255 - i, i];
        let canvas = flat(32, 32, color);
        let out = frame(layers(), &[&canvas]).run(&c);
        assert_eq!(out.rgba8(9, 9), [color[0], color[1], color[2], 255]);
        // Dropped here: the next one may take its place in memory.
        drop(canvas);
        assert_eq!(c.images.kept_bytes(), 32 * 32 * 4, "frame {i}");
        if let Some(old) = before {
            assert!(
                old.load().is_none(),
                "frame {i}: the texture before is freed"
            );
        }
        before = Some(ObjcWeak::from_retained(
            c.images.kept()[0].texture.texture(),
        ));
    }
    // A frame without images keeps none.
    Frame::new(W, H, vec![]).run(&c);
    assert_eq!(c.images.kept_bytes(), 0);
    assert!(before.unwrap().load().is_none());
}

/// The bound: what one frame draws. Many large photos, one after another and two at a cut, never
/// leave more than the last frame's.
#[test]
fn only_the_last_frames_images_are_kept() {
    let c = compositor();
    let photos: Vec<Image> = (0..8).map(|i| flat(500, 400, [i, i, i])).collect();
    let bytes = 500 * 400 * 4;
    for i in 0..photos.len() {
        let next = &photos[(i + 1) % photos.len()];
        frame(
            vec![base(CompositeLayer::RGBA, [0.0, 0.0, 9.0, 9.0], W, H)],
            &[&photos[i]],
        )
        .run(&c);
        assert_eq!(c.images.kept_bytes(), bytes);
        frame(
            vec![
                sprite([0.0, 0.0, 9.0, 9.0], W, H, 0),
                sprite([9.0, 0.0, 18.0, 9.0], W, H, 1),
            ],
            &[&photos[i], next],
        )
        .run(&c);
        assert_eq!(c.images.kept_bytes(), 2 * bytes);
    }
}

/// Frames in flight: the image changes and the Governor releases (from another thread) while the
/// GPU has frames to draw; each still draws its own picture, and what is released is freed once
/// they completed, then uploaded again.
#[test]
fn a_release_leaves_the_frames_in_flight_their_textures() {
    let c = compositor();
    let target = OutputTarget::Bgra8 {
        premultiplied: true,
    };
    let (w, h) = (1024, 1024);
    let pool = OutputPool::new(w, h, target, &PipelineConfig::STILL).unwrap();
    let begin = |image: &Image| {
        let out = pool.get().unwrap();
        // Many full-frame layers, so the GPU is still busy when the next lines run.
        let layers = vec![sprite([0.0, 0.0, w as f32, h as f32], w, h, 0); 64];
        let (tx, rx) = mpsc::sync_channel::<bool>(1);
        let pending = c
            .composite_begin(
                &CompositeInput {
                    shots: &[PanelTransform::IDENTITY],
                    groups: &[],
                    filters: &[],
                    layers: &layers,
                    clips: &[],
                    textures: &[tex(image)],
                    stages: &[],
                    videos: &[],
                },
                target,
                &out,
                Box::new(move |ok| {
                    let _ = tx.try_send(ok);
                }),
            )
            .unwrap();
        (pending, rx, out)
    };
    let color = |out: &oxtrope_core::FrameBuffer| {
        let mapped = out.map_read().unwrap();
        mapped.planes()[0].rows().next().unwrap()[..4].to_vec()
    };
    let (red, blue) = (flat(256, 256, [255, 0, 0]), flat(256, 256, [0, 0, 255]));
    let first = begin(&red);
    let old = ObjcWeak::from_retained(c.images.kept()[0].texture.texture());
    drop(red);
    let second = begin(&blue);
    let new = ObjcWeak::from_retained(c.images.kept()[0].texture.texture());
    let handle = c.image_textures();
    std::thread::spawn(move || handle.release()).join().unwrap();
    assert_eq!(c.images.kept_bytes(), 0);
    let wants = [vec![0, 0, 255, 255], vec![255, 0, 0, 255]];
    for ((pending, rx, out), want) in [first, second].into_iter().zip(&wants) {
        assert!(rx.recv_timeout(Duration::from_secs(10)).unwrap());
        c.composite_end(pending).unwrap();
        assert_eq!(&color(&out), want);
    }
    // Metal lets go of a command buffer's textures shortly after its completion handler has run.
    let deadline = Instant::now() + Duration::from_secs(5);
    while (old.load().is_some() || new.load().is_some()) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(old.load().is_none() && new.load().is_none(), "freed");
    // The same image after the release: uploaded and kept again.
    let (pending, rx, out) = begin(&blue);
    assert!(rx.recv_timeout(Duration::from_secs(10)).unwrap());
    c.composite_end(pending).unwrap();
    assert_eq!(color(&out), wants[1]);
    assert_eq!(c.images.kept_bytes(), 256 * 256 * 4);
}
