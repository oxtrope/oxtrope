//! The crop of a sparse `Svg` layer: a cropped raster holds the pixels of the uncropped one, for every
//! document of [`cases`]. The compositor runs the same table in `macos/crop_tests.rs`.

use std::collections::HashMap;
use std::sync::Arc;

use oxtrope_core::{ErrorContext, ImagePixels, PipelineError, PixelData, SvgDocument, SvgImage};

use super::{FontContext, RasterCache, RasterRef, SvgLayer, rasterize_svg_image};
use crate::fonts::{FontLibrary, FontRegistry, FontWarnings};

/// The side of every table document's layer, above the crop's threshold.
pub(crate) const SIDE: u32 = 640;
const ALIGN: usize = 16;

pub(crate) struct Case {
    pub name: String,
    pub svg: String,
    /// How far a cropped raster may be from the uncropped one: at most `.0` bytes, by at most `.1`
    /// (the measured values). Above 0 for a skewed filter layer, resampled at coordinates that round
    /// differently from another start, and for a curve that the frame cuts: `tiny-skia` splits it at
    /// the raster's edge in the raster's coordinates, so its anti-aliased edge near there differs.
    pub tol: (usize, u8),
}

fn case(name: impl Into<String>, body: &str) -> Case {
    Case {
        name: name.into(),
        svg: format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="{SIDE}" height="{SIDE}">{body}</svg>"#
        ),
        tol: (0, 0),
    }
}

/// Sparse documents (a crop is taken) whose drawing could depend on where the raster starts.
pub(crate) fn cases() -> Vec<Case> {
    let mut out = Vec::new();
    // Filters whose source lies outside the frame, on each side: the unit direction to the source.
    for (side, dx, dy) in [
        ("left", -1, 0),
        ("right", 1, 0),
        ("top", 0, -1),
        ("bottom", 0, 1),
        ("corner", 1, 1),
    ] {
        // A source 1000 px off its place in the frame, in a filter region that reaches it.
        let (x, y) = (300 + 1000 * dx, 300 + 1000 * dy);
        let region = r#"filterUnits="userSpaceOnUse" x="-900" y="-900" width="2440" height="2440""#;
        out.push(case(
            format!("feOffset from the {side}"),
            &format!(
                r##"<filter id="f" {region}><feOffset dx="{}" dy="{}"/></filter><clipPath id="c"><rect x="260" y="260" width="130" height="110"/></clipPath><g clip-path="url(#c)"><rect x="{x}" y="{y}" width="80" height="50" fill="red" filter="url(#f)"/></g>"##,
                -1000 * dx,
                -1000 * dy
            ),
        ));
        // The region covers the source and its shadow, one strip of the layer.
        let (sx, sy) = (300 + 1000 * dx, 300 + 1000 * dy);
        let (rx, ry) = (sx.min(300) - 40, sy.min(300) - 40);
        let (rw, rh) = (1000 * i32::abs(dx) + 160, 1000 * i32::abs(dy) + 130);
        let strip =
            format!(r#"filterUnits="userSpaceOnUse" x="{rx}" y="{ry}" width="{rw}" height="{rh}""#);
        if side != "corner" {
            out.push(case(
                format!("a strip feOffset from the {side}"),
                &format!(
                    r##"<filter id="f" {strip}><feOffset dx="{}" dy="{}"/></filter><rect x="{sx}" y="{sy}" width="80" height="50" fill="red" filter="url(#f)"/>"##,
                    -1000 * dx,
                    -1000 * dy
                ),
            ));
            out.push(case(
                format!("drop shadow from the {side}"),
                &format!(
                    r##"<filter id="f" {strip}><feDropShadow dx="{}" dy="{}" stdDeviation="6" flood-color="blue" flood-opacity=".7"/></filter><rect x="{sx}" y="{sy}" width="80" height="50" fill="red" filter="url(#f)"/>"##,
                    -1000 * dx,
                    -1000 * dy
                ),
            ));
        }
        // 400 px of white that end 20 px outside the frame, blurred into it.
        let at = |d: i32| match d {
            -1 => -420,
            1 => 660,
            _ => 120,
        };
        for (region, attrs) in [
            ("default", String::new()),
            (
                "user space",
                format!(
                    r#"filterUnits="userSpaceOnUse" x="{}" y="{}" width="640" height="640""#,
                    at(dx) - 120,
                    at(dy) - 120
                ),
            ),
        ] {
            out.push(case(
                format!("blur from the {side}, {region} region"),
                &format!(
                    r##"<filter id="f" {attrs}><feGaussianBlur stdDeviation="40"/></filter><rect x="{}" y="{}" width="400" height="400" fill="white" filter="url(#f)"/>"##,
                    at(dx),
                    at(dy)
                ),
            ));
        }
    }
    // Filters under transforms: the rotated layer of a filter keeps its px grid.
    for (name, ts, tol) in [
        ("a rotated", "translate(310.3 290.7) rotate(33)", (0, 0)),
        (
            "a skewed",
            "translate(300 200) skewX(20) scale(1.3 .8)",
            (2, 1),
        ),
        (
            "a quarter-turned",
            "translate(300.4 200) rotate(90)",
            (0, 0),
        ),
        ("a mirrored", "translate(420 300) scale(-1.5 1)", (0, 0)),
        ("a fractional", "translate(200.37 311.61)", (0, 0)),
    ] {
        out.push(Case {
            tol,
            ..case(
                format!("{name} blur"),
                &format!(
                    r##"<filter id="f"><feGaussianBlur stdDeviation="5 2"/></filter><g transform="{ts}"><rect width="90" height="40" fill="#08f" filter="url(#f)"/></g>"##
                ),
            )
        });
    }
    out.push(case(
        "a filter in nested groups",
        r##"<filter id="f" filterUnits="userSpaceOnUse" x="-900" y="-10" width="1000" height="70"><feOffset dx="800"/></filter><g opacity=".6"><g transform="translate(320 300) rotate(8)"><g opacity=".8"><rect x="-790" width="80" height="50" fill="red" filter="url(#f)"/></g></g></g>"##,
    ));

    // Strokes: long miter tips, thin and wide, and strokes `usvg` measures too small.
    for limit in [4, 20, 60] {
        for (width, d) in [
            (0.5, "M200 300 L400 304 L200 308"),
            (0.1, "M200 300 L400 306 L200 312"),
            (1.0, "M300 200 L303 400 L306 200"),
            (3.0, "M200 300 L400 312 L200 324"),
        ] {
            out.push(case(
                format!("a {width} px stroke, miter limit {limit}"),
                &format!(
                    r#"<path d="{d}" fill="none" stroke="red" stroke-width="{width}" stroke-miterlimit="{limit}"/>"#
                ),
            ));
        }
        out.push(case(
            format!("a thin stroke in an isolated group, miter limit {limit}"),
            &format!(
                r#"<g opacity=".7"><path d="M200 300 L400 304 L200 308" fill="none" stroke="red" stroke-width=".5" stroke-miterlimit="{limit}"/></g>"#
            ),
        ));
        out.push(case(
            format!("an anisotropic thin stroke, miter limit {limit}"),
            &format!(
                r#"<g transform="translate(200 300) scale(20 .5)"><path d="M0 0 L10 3 L0 6" fill="none" stroke="red" stroke-width=".1" stroke-miterlimit="{limit}"/></g>"#
            ),
        ));
    }
    for (width, limit) in [("3", 1), ("40", 1), ("40", 4), (".5", 2)] {
        out.push(case(
            format!("a {width} px miter-clip stroke, miter limit {limit}"),
            &format!(
                r#"<path d="M200 200 L300 300 L202 198" fill="none" stroke="red" stroke-width="{width}" stroke-linejoin="miter-clip" stroke-miterlimit="{limit}"/>"#
            ),
        ));
    }
    out.push(case(
        "a thin miter-clip stroke in an isolated group",
        r#"<g opacity=".7"><path d="M200 200 L300 300 L202 198" fill="none" stroke="red" stroke-width=".5" stroke-linejoin="miter-clip" stroke-miterlimit="1"/></g>"#,
    ));
    // Curves the frame cuts, on each side, and one inside it.
    for (name, cx, cy, tol) in [
        ("left", 10.3, 300.2, (0, 0)),
        ("right", 630.3, 300.2, (4, 16)),
        ("top", 300.3, 10.2, (0, 0)),
        ("bottom", 300.3, 630.2, (2, 16)),
        ("corner", 612.7, 621.4, (0, 0)),
        ("inside", 437.86, 343.3, (0, 0)),
    ] {
        out.push(Case {
            tol,
            ..case(
                format!("a circle, {name}"),
                &format!(r#"<circle cx="{cx}" cy="{cy}" r="45.7" fill="red"/>"#),
            )
        });
    }
    for (name, x, y, opacity, tol) in [
        ("right", 645.82, 462.45, "1", (46, 47)),
        ("right", 645.82, 462.45, ".5", (0, 0)),
        ("bottom", 300.4, 655.3, "1", (14, 32)),
        ("bottom", 300.4, 655.3, ".5", (0, 0)),
    ] {
        out.push(Case {
            tol,
            ..case(
                format!("a cubic the {name} edge cuts, opacity {opacity}"),
                &format!(
                    r#"<g transform="translate({x} {y})"><path d="M-46.6 16 C3.2 8.6 -31 -41.7 20.8 -31.5" fill="red" opacity="{opacity}"/></g>"#
                ),
            )
        });
    }
    out.push(case(
        "round joins of a tiny path scaled up",
        r#"<g transform="translate(300 300) scale(400)"><path d="M0 0 L.1 .02 L0 .04" fill="none" stroke="red" stroke-width=".05" stroke-linejoin="round" stroke-linecap="round"/></g>"#,
    ));
    out.push(case(
        "square caps of a dash that ends at a corner",
        r#"<path d="M250 230 L320 300 L250 370" fill="none" stroke="red" stroke-width="60" stroke-linejoin="round" stroke-linecap="square" stroke-dasharray="99 70"/>"#,
    ));
    out.push(case(
        "a line without height",
        r#"<path d="M200 300 H400" stroke="red" stroke-width="3"/>"#,
    ));

    // Everything else a document draws with.
    for (name, body) in [
        (
            "a mask",
            r##"<mask id="m"><circle cx="300" cy="300" r="50" fill="white" opacity=".6"/></mask><rect x="240" y="260" width="120" height="70" fill="red" mask="url(#m)"/>"##,
        ),
        (
            "a mask with a filter from outside",
            r##"<filter id="f" filterUnits="userSpaceOnUse" x="-900" y="200" width="1400" height="200"><feOffset dx="1000"/></filter><mask id="m" maskUnits="userSpaceOnUse" x="0" y="0" width="640" height="640"><rect x="-740" y="270" width="80" height="50" fill="white" filter="url(#f)"/></mask><rect x="240" y="260" width="120" height="70" fill="red" mask="url(#m)"/>"##,
        ),
        (
            "a clip path",
            r##"<clipPath id="c"><circle cx="300.5" cy="299.3" r="41"/></clipPath><rect x="0" y="0" width="640" height="640" fill="red" clip-path="url(#c)"/>"##,
        ),
        (
            "text",
            r##"<text x="200.4" y="310.2" font-family="Arial" font-size="40" fill="red" stroke="blue" stroke-width=".7" text-decoration="underline">Waty gj</text>"##,
        ),
        (
            "rotated text",
            r##"<text transform="translate(250 330) rotate(-21)" font-family="Arial" font-size="33.3" fill="red">Waty gj</text>"##,
        ),
        (
            "group opacity",
            r##"<g opacity=".5"><rect x="240.5" y="260.5" width="60" height="50" fill="red"/><circle cx="300" cy="300" r="33" fill="blue"/></g>"##,
        ),
        (
            "nested transforms",
            r##"<g transform="translate(300 280)"><g transform="rotate(17) scale(1.7 .6)"><g transform="skewY(9)"><rect width="50" height="40" fill="red"/><circle r="17" fill="none" stroke="blue" stroke-width="5"/></g></g></g>"##,
        ),
        (
            "a pattern",
            r##"<pattern id="p" width="13" height="11" patternUnits="userSpaceOnUse"><rect width="7" height="5" fill="red"/><circle cx="9" cy="8" r="2" fill="blue"/></pattern><rect x="240" y="260" width="120" height="70" fill="url(#p)"/>"##,
        ),
        (
            "a pattern whose filter reaches past the tile",
            r##"<filter id="f" filterUnits="userSpaceOnUse" x="-700" y="-20" width="800" height="60"><feOffset dx="600"/></filter><pattern id="p" width="40" height="40" patternUnits="userSpaceOnUse"><rect x="-590" y="10" width="20" height="20" fill="red" filter="url(#f)"/></pattern><rect x="240" y="260" width="120" height="70" fill="url(#p)"/>"##,
        ),
        (
            "a PNG image",
            r##"<image href="px.png" x="240" y="260" width="100" height="90" opacity=".8"/>"##,
        ),
        (
            "an SVG image",
            r##"<image href="doc.svg" x="240" y="260" width="100" height="100"/>"##,
        ),
        (
            "an SVG image, sliced",
            r##"<image href="doc.svg" x="240" y="260" width="100" height="50" preserveAspectRatio="xMidYMid slice"/>"##,
        ),
    ] {
        out.push(case(name, body));
    }
    for (name, def) in [
        (
            "a linear gradient",
            r#"<linearGradient id="g"><stop stop-color="red"/><stop offset="1" stop-color="blue" stop-opacity=".3"/></linearGradient>"#,
        ),
        (
            "a radial gradient",
            r#"<radialGradient id="g"><stop stop-color="red"/><stop offset="1" stop-color="blue" stop-opacity=".3"/></radialGradient>"#,
        ),
    ] {
        out.push(case(
            name,
            &format!(r##"{def}<rect x="241.3" y="260" width="120" height="70" fill="url(#g)"/>"##),
        ));
    }
    out
}

/// The table's documents with the fonts and images they name.
pub(crate) struct Fixture {
    lib: Arc<FontLibrary>,
    warnings: FontWarnings,
    images: HashMap<String, SvgImage>,
}

impl Fixture {
    pub(crate) fn new() -> Self {
        let rgba = (0..6 * 5u8).flat_map(|i| [i * 8, 255 - i * 8, i * 3, 255 - i]);
        let doc = r##"<svg xmlns="http://www.w3.org/2000/svg" width="50" height="50"><filter id="f" filterUnits="userSpaceOnUse" x="-600" y="0" width="650" height="50"><feOffset dx="500"/></filter><rect x="5" y="5" width="20" height="20" fill="blue"/><rect x="-480" y="15" width="25" height="25" fill="red" filter="url(#f)"/></svg>"##;
        Self {
            lib: FontRegistry::new(Vec::new()).library(),
            warnings: FontWarnings::default(),
            images: HashMap::from([
                (
                    "px.png".to_owned(),
                    SvgImage::Pixels(Arc::new(ImagePixels {
                        width: 6,
                        height: 5,
                        data: PixelData::Rgba8(rgba.collect()),
                    })),
                ),
                (
                    "doc.svg".to_owned(),
                    SvgImage::Document(Arc::new(SvgDocument::new(
                        doc.as_bytes().into(),
                        HashMap::new(),
                        "doc.svg".to_owned(),
                    ))),
                ),
            ]),
        }
    }

    /// The layer's raster at `side × side` px.
    pub(crate) fn raster(&self, cache: &RasterCache, svg: &str, side: u32) -> Option<RasterRef> {
        self.layer_raster(cache, svg, (side, side))
    }

    /// The layer's raster at `width × height` px.
    pub(crate) fn layer_raster(
        &self,
        cache: &RasterCache,
        svg: &str,
        size: (u32, u32),
    ) -> Option<RasterRef> {
        self.try_layer(cache, svg, size).unwrap()
    }

    pub(crate) fn try_layer(
        &self,
        cache: &RasterCache,
        svg: &str,
        size: (u32, u32),
    ) -> Result<Option<RasterRef>, PipelineError> {
        let frame = super::lock(&cache.inner).ended;
        self.draw(cache, frame, svg, size)
    }

    /// The layer's raster for the frame after `frame` others.
    pub(crate) fn layer_ahead(
        &self,
        cache: &RasterCache,
        frame: u64,
        svg: &str,
        size: (u32, u32),
    ) -> Option<RasterRef> {
        self.draw(cache, frame, svg, size).unwrap()
    }

    fn draw(
        &self,
        cache: &RasterCache,
        frame: u64,
        svg: &str,
        (width, height): (u32, u32),
    ) -> Result<Option<RasterRef>, PipelineError> {
        cache
            .rasterize_in(
                frame,
                &SvgLayer {
                    svg: svg.as_bytes(),
                    width,
                    height,
                    path: "Crop > Svg[0]",
                    images: &self.images,
                    ctx: ErrorContext::default(),
                },
                &FontContext {
                    lib: &self.lib,
                    warnings: &self.warnings,
                    composition: "Crop",
                },
            )
            .map(|r| r.raster)
    }
}

/// The pixels of the whole layer, transparent outside the raster.
fn layer_pixels(r: &RasterRef) -> Vec<u8> {
    let (lw, lh) = (r.layer_width() as usize, r.layer_height() as usize);
    let (ox, oy) = (r.origin().0 as usize, r.origin().1 as usize);
    let (row, stride) = (r.width() as usize * 4, r.padded_width() as usize * 4);
    let mut out = vec![0; lw * lh * 4];
    for (y, line) in r.pixels().chunks_exact(stride).enumerate() {
        let at = ((oy + y) * lw + ox) * 4;
        out[at..at + row].copy_from_slice(&line[..row]);
    }
    out
}

/// The differing bytes, the largest difference and the first differing px of two images.
pub(crate) fn difference(a: &[u8], b: &[u8], width: u32) -> (usize, u8, (usize, usize)) {
    assert_eq!(a.len(), b.len());
    if a == b {
        return (0, 0, (0, 0));
    }
    let diffs = || {
        let bytes = a.iter().zip(b).map(|(a, b)| a.abs_diff(*b));
        bytes.enumerate().filter(|(_, d)| *d > 0)
    };
    let first = diffs().next().map_or(0, |(i, _)| i / 4);
    (
        diffs().count(),
        diffs().map(|(_, d)| d).max().unwrap_or(0),
        (first % width as usize, first / width as usize),
    )
}

/// The visible part of an SVG image is the picture the whole one has there, however little of it is
/// visible, also in a cutout that starts at a fraction of a px.
#[test]
fn a_part_of_an_svg_image_equals_the_whole_ones() {
    let fixture = Fixture::new();
    let documents = [
        (
            "an offset",
            r##"<filter id="f" filterUnits="userSpaceOnUse" x="0" y="0" width="600" height="600"><feOffset dx="400"/></filter><rect x="60" y="60" width="140" height="480" fill="red" filter="url(#f)"/>"##,
        ),
        (
            "a blur",
            r##"<filter id="f"><feGaussianBlur stdDeviation="40"/></filter><rect x="60" y="60" width="480" height="480" fill="red" filter="url(#f)"/>"##,
        ),
        (
            "a rotated blur",
            r##"<filter id="f"><feGaussianBlur stdDeviation="9 2"/></filter><g transform="rotate(33 300 300)"><rect x="60" y="200" width="480" height="150" fill="red" filter="url(#f)"/></g>"##,
        ),
    ];
    let mut bad = Vec::new();
    for (name, body) in documents {
        let doc = SvgDocument::new(
            format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600">{body}</svg>"#
            )
            .as_bytes()
            .into(),
            HashMap::new(),
            "part.svg".to_owned(),
        );
        // The cutout starts `r0` px into the document and shows `n` px of it at `scale`.
        for (r0, scale) in [(0.0, 1.0), (10.3, 1.0), (10.3, 1.37)] {
            let n = ((600.0 - r0) * scale) as u32;
            let part = |k0: u32, k1: u32| {
                let at = |k: u32| (r0 + f64::from(k) / scale) / 600.0;
                let v1 = f64::from(n) / scale / 600.0;
                let (pixels, _) = rasterize_svg_image(
                    &doc,
                    (k1 - k0, n),
                    [at(k0), 0.0, at(k1), v1],
                    (640, 600),
                    "Crop > Sprite[0]",
                    &fixture.lib,
                    ErrorContext::default(),
                )
                .unwrap();
                let PixelData::Rgba8(rgba) = pixels.data;
                rgba
            };
            let whole = part(0, n);
            for k in [300, 60, 15] {
                for (k0, k1) in [(0, k), (n - k, n)] {
                    let want: Vec<u8> = whole
                        .chunks_exact(n as usize * 4)
                        .flat_map(|row| &row[k0 as usize * 4..k1 as usize * 4])
                        .copied()
                        .collect();
                    let (bytes, max, at) = difference(&part(k0, k1), &want, k);
                    // Its layer is resampled at coordinates that round differently (measured: 4).
                    let rounded = if name == "a rotated blur" { 4 } else { 0 };
                    if bytes > rounded || max > 1 {
                        bad.push(format!(
                            "{name} from {r0} at {scale}, px {k0}..{k1}: {bytes} bytes differ by up to {max}, first {at:?}"
                        ));
                    }
                }
            }
        }
    }
    assert!(bad.is_empty(), "{}:\n{}", bad.len(), bad.join("\n"));
}

/// What a document draws does not depend on the crop.
#[test]
fn a_cropped_raster_equals_the_uncropped_one() {
    let fixture = Fixture::new();
    let mut bad = Vec::new();
    for Case { name, svg, tol } in cases() {
        let full = fixture
            .raster(&RasterCache::without_crop(ALIGN).unwrap(), &svg, SIDE)
            .expect("a raster");
        assert_eq!((full.width(), full.height()), (SIDE, SIDE));
        let full = layer_pixels(&full);
        assert!(full.iter().any(|&b| b > 0), "{name}: draws nothing");
        let Some(cropped) = fixture.raster(&RasterCache::new(ALIGN).unwrap(), &svg, SIDE) else {
            bad.push(format!("{name}: no raster"));
            continue;
        };
        if let Some(why) = super::redraw_tests::unmarked(&cropped) {
            bad.push(format!("{name}: {why}"));
        }
        // A `miter-clip` join has no bound, so its layer is drawn whole.
        let whole = cropped.width() * cropped.height() >= SIDE * SIDE;
        if whole != name.contains("miter-clip") {
            bad.push(format!("{name}: cropped {}", !whole));
        }
        let (n, max, at) = difference(&layer_pixels(&cropped), &full, SIDE);
        if n > tol.0 || max > tol.1 {
            bad.push(format!(
                "{name}: {n} bytes differ by up to {max}, first {at:?}"
            ));
        }
    }
    assert!(bad.is_empty(), "{}:\n{}", bad.len(), bad.join("\n"));
}
