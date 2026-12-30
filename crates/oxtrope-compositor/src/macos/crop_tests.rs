//! The crop of a sparse `Svg` layer through the lowering and the kernel: a frame drawn from a cropped
//! raster is the frame drawn from the uncropped one, for every document of `raster/crop_tests.rs`, also
//! in a blurred group and under perspective.

use oxtrope_core::{
    Blend, GroupFilter, LayerGroup, LayerPayload, OwnedGroup, OwnedLayer, W_AFFINE,
};

use super::Compositor;
use super::tests::{Frame, compositor};
use crate::lower::lower;
use crate::raster::RasterCache;
use crate::raster::crop_tests::{Case, Fixture, SIDE, cases, difference};

/// How the layer is placed in the frame.
struct Placing {
    name: &'static str,
    box_transform: [f64; 6],
    box_w: [f64; 3],
    blur: Option<f32>,
    /// The bytes that may differ by 1 from the uncropped frame: some where the kernel resamples the raster, whose coordinates round differently in a smaller
    /// texture (measured: at most 9 of 1.6 million).
    rounded: usize,
}

const IDENTITY: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

const PLACINGS: [Placing; 4] = [
    Placing {
        name: "plain",
        box_transform: IDENTITY,
        box_w: W_AFFINE,
        blur: None,
        rounded: 0,
    },
    Placing {
        name: "in a blurred group",
        box_transform: IDENTITY,
        box_w: W_AFFINE,
        blur: Some(6.0),
        rounded: 0,
    },
    Placing {
        name: "mirrored",
        box_transform: [-1.0, 0.0, 0.0, 1.0, 1.0, 0.0],
        box_w: W_AFFINE,
        blur: None,
        rounded: 0,
    },
    Placing {
        name: "under perspective",
        // The whole layer lies inside the frame.
        box_transform: [1.4, 0.1, -0.05, 1.3, -0.05, -0.1],
        box_w: [0.2, -0.1, 1.0],
        blur: None,
        rounded: 9,
    },
];

fn draw(c: &Compositor, cache: &RasterCache, fixture: &Fixture, svg: &str, p: &Placing) -> Vec<u8> {
    let raster = fixture.raster(cache, svg, SIDE);
    let layers = [OwnedLayer {
        path: "Crop > Svg[0]".to_owned(),
        shot_idx: 0,
        group: u32::from(p.blur.is_some()),
        dst_rect: [0.0, 0.0, f64::from(SIDE), f64::from(SIDE)],
        opacity: 1.0,
        blend: Blend::Normal,
        box_transform: p.box_transform,
        box_w: p.box_w,
        clip: Vec::new(),
        payload: LayerPayload::Svg {
            bytes: svg.as_bytes().to_vec(),
            images: Default::default(),
            size: None,
        },
    }];
    let groups: Vec<OwnedGroup> = p
        .blur
        .iter()
        .map(|&sigma| OwnedGroup {
            group: LayerGroup {
                opacity: 1.0,
                ..LayerGroup::default()
            },
            filters: vec![GroupFilter::Blur { sigma }],
            clip: Vec::new(),
        })
        .collect();
    let rasters = [raster];
    let lowered = lower(SIDE, SIDE, &groups, &layers, &rasters, &[], &[]);
    let mut frame = Frame::new(SIDE, SIDE, lowered.layers).textures(lowered.textures);
    frame.groups = lowered.groups;
    frame.filters = lowered.filters;
    frame.run(c).bgra
}

#[test]
fn a_frame_from_a_cropped_raster_equals_one_from_the_uncropped() {
    let c = compositor();
    let align = c.raster_row_alignment().unwrap();
    let fixture = Fixture::new();
    let mut bad = Vec::new();
    // A curve the frame cuts may differ in the raster itself, within the bound the raster test
    // holds; the frame then differs by that.
    for Case { name, svg, tol } in cases().into_iter().filter(|c| c.tol.1 <= 1) {
        // One document at a time, so each cache rasterizes it once for every placing.
        let cropped = RasterCache::new(align).unwrap();
        let uncropped = RasterCache::without_crop(align).unwrap();
        for p in &PLACINGS {
            let got = draw(&c, &cropped, &fixture, &svg, p);
            let want = draw(&c, &uncropped, &fixture, &svg, p);
            assert!(
                want.iter().any(|&b| b > 0),
                "{name}, {}: draws nothing",
                p.name
            );
            let (n, max, at) = difference(&got, &want, SIDE);
            // A group blur spreads the raster's own differences.
            if n > p.rounded + 2 * tol.0 || max > 1 {
                bad.push(format!(
                    "{name}, {}: {n} bytes differ by up to {max}, first {at:?}",
                    p.name
                ));
            }
        }
    }
    assert!(bad.is_empty(), "{}:\n{}", bad.len(), bad.join("\n"));
}
