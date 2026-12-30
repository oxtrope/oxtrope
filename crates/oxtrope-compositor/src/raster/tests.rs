//! The SVG layer rasterizer and the SVG half of the engine test scene through it.

use std::collections::HashMap;
use std::sync::Arc;

use oxtrope_core::{ErrorContext, ImagePixels, PipelineError, PixelData, SvgDocument, SvgImage};

use super::{CACHE_ENTRIES, FontContext, RasterCache, RasterRef, SvgCheck, SvgLayer};
use crate::fonts::{FontIssue, FontLibrary, FontRegistry, FontWarnings};

/// The alignment measured on Apple silicon (M4: 16 B); the macOS test reads the device's.
const ALIGN: usize = 16;

fn fonts() -> Arc<FontLibrary> {
    FontRegistry::new(Vec::new()).library()
}

fn no_images() -> HashMap<String, SvgImage> {
    HashMap::new()
}

struct Ctx {
    lib: Arc<FontLibrary>,
    warnings: FontWarnings,
    images: HashMap<String, SvgImage>,
}

impl Ctx {
    fn new() -> Self {
        Self {
            lib: fonts(),
            warnings: FontWarnings::default(),
            images: no_images(),
        }
    }

    fn fonts(&self) -> FontContext<'_> {
        FontContext {
            lib: &self.lib,
            warnings: &self.warnings,
            composition: "RasterScene",
        }
    }

    fn layer<'a>(&'a self, svg: &'a str, w: u32, h: u32) -> SvgLayer<'a> {
        SvgLayer {
            svg: svg.as_bytes(),
            width: w,
            height: h,
            path: "Scene > Svg[0]",
            images: &self.images,
            ctx: ErrorContext::default(),
        }
    }

    fn raster(&self, cache: &RasterCache, svg: &str, w: u32, h: u32) -> RasterRef {
        cache
            .rasterize(&self.layer(svg, w, h), &self.fonts())
            .unwrap()
            .raster
            .expect("a non-empty layer")
    }

    fn error(&self, svg: &str) -> PipelineError {
        RasterCache::new(ALIGN)
            .unwrap()
            .rasterize(&self.layer(svg, 40, 20), &self.fonts())
            .expect_err("an error")
    }
}

fn doc(w: u32, h: u32, body: &str) -> String {
    format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}">{body}</svg>"#)
}

/// A distinct opaque document per `n`.
fn solid(n: u32) -> String {
    doc(
        8,
        4,
        &format!(r#"<rect width="8" height="4" fill="rgb({n},0,0)"/>"#),
    )
}

/// Premultiplied RGBA at `(x, y)` of a raster.
fn px(r: &RasterRef, x: u32, y: u32) -> [u8; 4] {
    let i = (y as usize * r.padded_width() as usize + x as usize) * 4;
    r.pixels()[i..i + 4].try_into().unwrap()
}

fn assert_scene(e: &PipelineError, needle: &str) {
    assert_eq!((e.code(), e.exit_code()), ("OX_SCENE", 1), "{e}");
    assert!(e.to_string().contains(needle), "{e}\nwants: {needle}");
}

// `<foreignObject>` and unsupported elements are code 1 with the element path.

#[test]
fn foreign_object_is_code_1_with_its_element_path() {
    let c = Ctx::new();
    let e = c.error(&doc(
        40,
        20,
        r#"<g><rect width="4" height="4"/></g><g><foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject></g>"#,
    ));
    assert_scene(&e, "<foreignObject>");
    assert_scene(&e, "at Scene > Svg[0] > foreignObject[0]");
    let e = c.error(&doc(
        40,
        20,
        r#"<foreignObject id="gui" width="10" height="10"/>"#,
    ));
    assert_scene(&e, "at Scene > Svg[0] > foreignObject#gui");
}

#[test]
fn unsupported_elements_are_code_1_with_their_element_path() {
    let c = Ctx::new();
    for (body, path) in [
        (
            r#"<rect width="4" height="4"><animate attributeName="x" to="9" dur="1s"/></rect>"#,
            "animate[0]",
        ),
        (r#"<script>1</script>"#, "script[0]"),
        (r#"<g/><g/><g><g id="x"><view/></g></g>"#, "view[0]"),
        (r#"<rect/><rect/><cursor id="c"/>"#, "cursor#c"),
        // An element outside the SVG namespace.
        (
            r#"<video xmlns="http://www.w3.org/1999/xhtml" src="a.mp4"/>"#,
            "video[0]",
        ),
    ] {
        let e = c.error(&doc(40, 20, body));
        assert_scene(&e, &format!("at Scene > Svg[0] > {path}"));
    }
    // A document whose root is not an SVG `<svg>` element.
    let e = c.error(r#"<svg width="4" height="4"><rect width="4" height="4"/></svg>"#);
    assert_scene(&e, "at Scene > Svg[0] > svg[0]");
}

#[test]
fn descriptive_elements_and_every_rendered_element_are_supported() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let body = r##"<title>t</title><desc>d</desc>
        <metadata><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/></metadata>
        <defs>
          <linearGradient id="lg"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>
          <radialGradient id="rg"><stop offset="0" stop-color="red" stop-opacity="0.5"/></radialGradient>
          <clipPath id="cp"><rect width="30" height="15"/></clipPath>
          <mask id="m"><rect width="40" height="20" fill="white"/></mask>
          <pattern id="p" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="2" height="2"/></pattern>
          <marker id="mk"><path d="M0 0 L2 2"/></marker>
          <symbol id="s"><circle r="2"/></symbol>
          <filter id="f"><feGaussianBlur stdDeviation="1"/><feMorphology radius="1"/><feFlood/>
            <feComposite in2="SourceGraphic"/><feMerge><feMergeNode/></feMerge><feOffset/></filter>
        </defs>
        <g clip-path="url(#cp)" mask="url(#m)" filter="url(#f)">
          <rect width="10" height="10" fill="url(#lg)"/><ellipse cx="5" cy="5" rx="3" ry="2" fill="url(#rg)"/>
          <polyline points="0,0 5,5" stroke="black"/><line x2="9" y2="9" stroke="black" stroke-dasharray="1 1"/>
          <polygon points="0,0 4,0 4,4" fill="url(#p)"/><path d="M0 0 L9 9" marker-end="url(#mk)"/>
          <use href="#s"/><a><circle cx="3" cy="3" r="1"/></a>
          <switch><rect width="1" height="1"/></switch>
        </g>"##;
    assert!(
        cache
            .rasterize(&c.layer(&doc(40, 20, body), 40, 20), &c.fonts())
            .unwrap()
            .raster
            .is_some()
    );
}

/// SVG comes only from element attributes of the model, so a `<style>` element and the `style` attribute are
/// code 1 with the element path, also inside a descriptive element (the DOM backend refuses the same,
/// `packages/2d/test/dom.test.ts`). The font pre-pass therefore reads attributes only.
#[test]
fn style_element_and_style_attribute_are_code_1_with_the_element_path() {
    let c = Ctx::new();
    let e = c.error(&doc(
        40,
        20,
        r#"<g><style>text { font-weight: 900 }</style></g>"#,
    ));
    assert_scene(&e, "<style>");
    assert_scene(&e, "at Scene > Svg[0] > style[0]");
    let e = c.error(&doc(40, 20, r#"<style id="css"/>"#));
    assert_scene(&e, "at Scene > Svg[0] > style#css");
    let e = c.error(&doc(
        40,
        20,
        r#"<rect width="4" height="4"/><rect id="r" style="fill: red" width="4" height="4"/>"#,
    ));
    assert_scene(&e, "the style attribute");
    assert_scene(&e, "at Scene > Svg[0] > rect#r");
    let e = c.error(&doc(
        40,
        20,
        r#"<text><tspan style="font-weight: 900">a</tspan></text>"#,
    ));
    assert_scene(&e, "at Scene > Svg[0] > tspan[0]");
    let e = c.error(&doc(40, 20, r#"<title style="color: red">t</title>"#));
    assert_scene(&e, "at Scene > Svg[0] > title[0]");
    // A `<style>` inside a descriptive element (`usvg` reads the CSS of any element named `style`).
    for (body, path) in [
        (
            r#"<title><style>text { font-weight: 900 }</style></title>"#,
            "title[0] > style",
        ),
        (
            r#"<desc><b><style>rect { fill: red }</style></b></desc>"#,
            "desc[0] > style",
        ),
        (
            r#"<metadata><style xmlns="urn:x">rect { fill: red }</style></metadata>"#,
            "metadata[0] > style",
        ),
    ] {
        let e = c.error(&doc(40, 20, body));
        assert_scene(&e, "<style> is refused");
        assert_scene(&e, &format!("at Scene > Svg[0] > {path}"));
    }
}

#[test]
fn malformed_svg_is_code_1_with_the_layer_path() {
    let c = Ctx::new();
    let e = c.error(r#"<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>"#);
    assert_scene(&e, "Scene > Svg[0]");
}

// The engine's own ids carry a prefix scenes may not use; the ids the pre-pass adds (`<text>`,
// `<use>`, the copies of a `<use>` subtree) are a namespace under it that no document may hold, so
// they never meet an id of the document; and a DTD is refused, so no entity expands into elements
// the pre-pass did not see.
#[test]
fn a_scene_id_with_the_engine_prefix_and_a_dtd_are_code_1() {
    let c = Ctx::new();
    for (body, path) in [
        (
            r#"<text id="bf2d-r-text-0">a</text>"#,
            "Scene > Svg[0] > text#bf2d-r-text-0",
        ),
        (
            r#"<g><rect id="bf2d-r-x" width="4" height="4"/></g>"#,
            "Scene > Svg[0] > rect#bf2d-r-x",
        ),
    ] {
        let e = c.error(&doc(40, 20, body));
        assert_scene(&e, "the prefix bf2d-r- is the rasterizer's own");
        assert_scene(&e, &format!("at {path}"));
    }
    // In descriptive content too, and a reference into the namespace (an `href`, a `url()` in
    // any spelling), even to an id the pre-pass would add (the first `<text>` gets
    // `bf2d-r-text-0`).
    for (body, needle, path) in [
        (
            r#"<title><tspan id="bf2d-r-t">x</tspan></title>"#,
            r#"SVG id "bf2d-r-t""#,
            "Scene > Svg[0] > title[0] > tspan",
        ),
        (
            r#"<desc id="bf2d-r-d">x</desc>"#,
            r#"SVG id "bf2d-r-d""#,
            "Scene > Svg[0] > desc#bf2d-r-d",
        ),
        (
            r##"<text>a</text><use href="#bf2d-r-text-0"/>"##,
            r##"SVG href "#bf2d-r-text-0""##,
            "Scene > Svg[0] > use[0]",
        ),
        (
            r##"<rect width="4" height="4" fill="URL( '#bf2d-r-copy-0' )"/>"##,
            "SVG fill",
            "Scene > Svg[0] > rect[0]",
        ),
        (
            r##"<metadata><a xlink:href="#bf2d-r-x" xmlns:xlink="http://www.w3.org/1999/xlink"/></metadata>"##,
            "SVG href",
            "Scene > Svg[0] > metadata[0] > a",
        ),
    ] {
        let e = c.error(&doc(40, 20, body));
        assert_scene(&e, needle);
        assert_scene(&e, "the prefix bf2d-r- is the rasterizer's own");
        assert_scene(&e, &format!("at {path}"));
    }
    // The native backend's own ids (`bf2d-<n>`) and an id that merely contains the prefix pass.
    c.raster(
        &RasterCache::new(ALIGN).unwrap(),
        &doc(40, 20, r#"<clipPath id="bf2d-0"><rect width="9" height="9"/></clipPath><rect id="my-bf2d-r-x" clip-path="url(#bf2d-0)" width="4" height="4"/>"#),
        40,
        20,
    );
    let dtd = concat!(
        r#"<!DOCTYPE svg [<!ENTITY r "<rect width='4' height='4'/>">]>"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg">&r;</svg>"#
    );
    let e = c.error(dtd);
    assert_scene(&e, "a DTD (<!DOCTYPE>) is refused");
    assert_scene(&e, "SVG layer at Scene > Svg[0]");
    let e = c.error(concat!(
        r#"<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">"#,
        r#"<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>"#
    ));
    assert_scene(&e, "a DTD (<!DOCTYPE>) is refused");
}

// SVG 2: the outermost viewport clips. A root `width`/`height` smaller than the layer leaves the
// rest of the layer transparent, with a `viewBox` too; a fractional edge keeps the covered part of
// its pixels; a root as large as the layer clips nothing.
#[test]
fn a_root_smaller_than_its_layer_clips_to_its_viewport() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let red = r##"<rect x="-10" y="-10" width="80" height="60" fill="#ff0000"/>"##;
    let r = c.raster(&cache, &doc(10, 6, red), 40, 20);
    assert_eq!(px(&r, 0, 0), [255, 0, 0, 255]);
    assert_eq!(px(&r, 9, 5), [255, 0, 0, 255]);
    assert_eq!(px(&r, 10, 0), [0; 4]);
    assert_eq!(px(&r, 0, 6), [0; 4]);
    assert_eq!(px(&r, 30, 15), [0; 4]);
    let boxed = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="6" viewBox="0 0 5 3">{red}</svg>"#
    );
    let r = c.raster(&cache, &boxed, 40, 20);
    assert_eq!(px(&r, 9, 5), [255, 0, 0, 255]);
    assert_eq!(px(&r, 10, 5), [0; 4]);
    assert_eq!(px(&r, 9, 6), [0; 4]);
    let half =
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="10.5" height="6">{red}</svg>"#);
    let r = c.raster(&cache, &half, 40, 20);
    assert_eq!(px(&r, 10, 2), [128, 0, 0, 128]);
    assert_eq!(px(&r, 11, 2), [0; 4]);
    let r = c.raster(&cache, &doc(40, 20, red), 40, 20);
    assert_eq!(px(&r, 39, 19), [255, 0, 0, 255]);
    let missing = format!(r#"<svg xmlns="http://www.w3.org/2000/svg">{red}</svg>"#);
    let r = c.raster(&cache, &missing, 40, 20);
    assert_eq!(px(&r, 39, 19), [255, 0, 0, 255]);
}

// `<image href>` pixels come from the cache (resolved by `submit_packet`); the rasterizer never
// reads a file.

fn image(w: u32, h: u32, rgba: &[u8]) -> Arc<ImagePixels> {
    Arc::new(ImagePixels {
        width: w,
        height: h,
        data: PixelData::Rgba8(rgba.to_vec()),
    })
}

#[test]
fn image_href_draws_the_resolved_pixels() {
    let mut c = Ctx::new();
    // Red, then half-transparent blue (straight alpha).
    c.images.insert(
        "asset://atlas.png".into(),
        SvgImage::Pixels(image(2, 1, &[255, 0, 0, 255, 0, 0, 255, 128])),
    );
    let cache = RasterCache::new(ALIGN).unwrap();
    for attr in ["href", "xlink:href"] {
        let svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="8" height="4">
               <image {attr}="asset://atlas.png" width="8" height="4" preserveAspectRatio="none" image-rendering="pixelated"/></svg>"#
        );
        let r = c.raster(&cache, &svg, 8, 4);
        // `resvg`'s pattern pipeline may be off by 1/255.
        let near = |got: [u8; 4], want: [u8; 4]| {
            assert!(
                got.iter().zip(want).all(|(g, w)| g.abs_diff(w) <= 1),
                "{attr}: {got:?} != {want:?}"
            );
        };
        near(px(&r, 1, 2), [255, 0, 0, 255]);
        // Premultiplied: 255 · 128/255.
        near(px(&r, 6, 2), [0, 0, 128, 128]);
    }
}

/// A `data:` href `submit_packet` resolved draws its pixels, never `usvg`'s own decode of the URL
/// (the reference is renamed to its key), also inside the copy a `<use>` of a subtree with text
/// draws (another weight than in place: a copy is made).
#[test]
fn a_resolved_data_image_href_draws_the_resolved_pixels_also_in_a_use_copy() {
    let mut c = ital_axes_ctx();
    // A payload `usvg` would decode on its own as one black pixel; the resolved pixels are green.
    let href = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABc3UBGAAAAABJRU5ErkJggg==";
    c.images.insert(
        href.into(),
        SvgImage::Pixels(image(1, 1, &[0, 255, 0, 255])),
    );
    let cache = RasterCache::new(ALIGN).unwrap();
    let body = format!(
        r##"<g font-weight="300"><g id="g"><text x="0" y="1" font-family="'BF Ital'" font-size="1">x</text><image href="{href}" width="60" height="60" preserveAspectRatio="none"/></g></g><use x="60" href="#g" font-weight="900"/>"##
    );
    let svg = doc(120, 60, &body);
    let prepared = super::svg::prepare(
        &svg,
        "L",
        &c.images,
        &c.lib,
        super::svg::Kind::Layer((120, 60)),
        ErrorContext::default(),
    )
    .unwrap();
    assert!(prepared.text.contains("bf2d-r-copy-0"), "{}", prepared.text);
    assert!(!prepared.text.contains("data:"), "{}", prepared.text);
    assert_eq!(
        prepared.text.matches(r#"href="oxtrope-image:0""#).count(),
        2,
        "{}",
        prepared.text
    );
    assert_eq!(prepared.image_hrefs, [href]);
    let r = c.raster(&cache, &svg, 120, 60);
    assert_eq!(px(&r, 30, 30), [0, 255, 0, 255]);
    assert_eq!(px(&r, 90, 30), [0, 255, 0, 255]);
}

#[test]
fn an_unresolved_image_href_is_code_1_with_the_element_path() {
    let c = Ctx::new();
    let e = c.error(&doc(
        40,
        20,
        r#"<rect/><image href="photos/a.jpg" width="4" height="4"/>"#,
    ));
    assert_scene(&e, "\"photos/a.jpg\"");
    assert_scene(&e, "at Scene > Svg[0] > image[0]");
    let e = c.error(&doc(
        40,
        20,
        r#"<filter id="f"><feImage id="fe" href="b.png"/></filter>"#,
    ));
    assert_scene(&e, "at Scene > Svg[0] > feImage#fe");
    // A `data:` URL `submit_packet` did not resolve: its href shortened to 80 characters.
    let long = format!("data:image/png;base64,{}", "A".repeat(200));
    let e = c.error(&doc(40, 20, &format!(r#"<image href="{long}"/>"#)));
    assert_scene(
        &e,
        &format!(
            "<image href={:?}> has no resolved image",
            format!("{}…", &long[..80])
        ),
    );
    assert_scene(&e, "at Scene > Svg[0] > image[0]");
    // A reference to an element of the document is not an image file.
    let cache = RasterCache::new(ALIGN).unwrap();
    let ok = doc(
        40,
        20,
        r##"<defs><rect id="r" width="4" height="4"/><filter id="f"><feImage href="#r"/></filter></defs><rect width="9" height="9" filter="url(#f)"/>"##,
    );
    assert!(cache.rasterize(&c.layer(&ok, 40, 20), &c.fonts()).is_ok());
}

#[test]
fn a_reference_outside_the_document_is_code_1_with_the_element_path() {
    let c = Ctx::new();
    for (body, path) in [
        (r#"<use href="other.svg#a"/>"#, "use[0]"),
        (
            r#"<use xlink:href="sprites.svg#b" xmlns:xlink="http://www.w3.org/1999/xlink"/>"#,
            "use[0]",
        ),
        (
            r#"<text><textPath href="paths.svg#p">x</textPath></text>"#,
            "textPath[0]",
        ),
        (
            r#"<text id="t"><tref id="r" href="texts.svg#t"/></text>"#,
            "tref#r",
        ),
    ] {
        let e = c.error(&doc(40, 20, body));
        assert_scene(&e, "refers outside the layer document");
        assert_scene(&e, &format!("at Scene > Svg[0] > {path}"));
    }
}

#[test]
fn image_png_bytes_are_encoded_once_per_image_and_a_failure_is_code_6() {
    let mut c = Ctx::new();
    let img = image(2, 1, &[255, 0, 0, 255, 0, 0, 255, 255]);
    c.images
        .insert("a.png".into(), SvgImage::Pixels(Arc::clone(&img)));
    c.images
        .insert("same.png".into(), SvgImage::Pixels(Arc::clone(&img)));
    let cache = RasterCache::new(ALIGN).unwrap();
    for (n, href) in ["a.png", "same.png", "a.png"].iter().enumerate() {
        let svg = doc(
            8,
            4,
            &format!(r#"<image href="{href}" width="{}" height="4"/>"#, n + 4),
        );
        c.raster(&cache, &svg, 8, 4);
    }
    assert_eq!(cache.png_entries(), 1);
    // Pixels that do not match their size cannot be encoded: an engine invariant (code 6), not a
    // silently missing image.
    c.images.insert(
        "bad.png".into(),
        SvgImage::Pixels(image(2, 2, &[255, 0, 0, 255])),
    );
    let svg = doc(8, 4, r#"<image href="bad.png" width="8" height="4"/>"#);
    let e = cache
        .rasterize(&c.layer(&svg, 8, 4), &c.fonts())
        .expect_err("an encoding error");
    assert_eq!(e.code(), "OX_INTERNAL", "{e}");
    // A dropped image leaves the memo at the next lookup.
    drop(img);
    c.images.clear();
    let other = image(1, 1, &[0, 0, 0, 255]);
    c.images.insert("b.png".into(), SvgImage::Pixels(other));
    c.raster(
        &cache,
        &doc(8, 4, r#"<image href="b.png" width="8" height="4"/>"#),
        8,
        4,
    );
    assert_eq!(cache.png_entries(), 1);
}

// Rows aligned to the device's linear texture alignment, a zero column at `x = w` and `src_uv.z = w
// / padded_w`.

#[test]
fn rows_are_padded_to_the_alignment_with_zero_columns() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let full = |w: u32| {
        doc(
            w,
            3,
            &format!(r#"<rect width="{w}" height="3" fill="lime"/>"#),
        )
    };
    // 16 B = 4 px: a width divisible by 4 px needs no padding.
    let r = c.raster(&cache, &full(12), 12, 3);
    assert_eq!((r.width(), r.padded_width(), r.height()), (12, 12, 3));
    assert_eq!(r.src_uv(), [0.0, 0.0, 1.0, 1.0]);
    assert_eq!(r.pixels().len(), 12 * 3 * 4);
    let r = c.raster(&cache, &full(13), 13, 3);
    assert_eq!((r.width(), r.padded_width()), (13, 16));
    assert_eq!(r.src_uv(), [0.0, 0.0, 13.0 / 16.0, 1.0]);
    assert_eq!(r.pixels().len(), 16 * 3 * 4);
    for y in 0..3 {
        assert_eq!(px(&r, 12, y), [0, 255, 0, 255]);
        for x in 13..16 {
            assert_eq!(px(&r, x, y), [0; 4], "({x}, {y})");
        }
    }
    let t = r.texture();
    assert_eq!((t.width, t.height, t.rgba.len()), (16, 3, 16 * 3 * 4));
    assert_eq!(t.alpha, crate::Alpha::Premultiplied);
    // An alignment that is not a whole number of RGBA8 pixels is an engine invariant.
    assert_eq!(RasterCache::new(6).err().unwrap().code(), "OX_INTERNAL");
    assert_eq!(RasterCache::new(0).err().unwrap().code(), "OX_INTERNAL");
}

/// The rows of a raster (column `x`) that have any alpha.
fn drawn_rows(r: &RasterRef, x: u32) -> Vec<u32> {
    (0..r.height()).filter(|&y| px(r, x, y)[3] > 0).collect()
}

fn drawn_cols(r: &RasterRef, y: u32) -> Vec<u32> {
    (0..r.width()).filter(|&x| px(r, x, y)[3] > 0).collect()
}

// The outermost viewport is the layer (SVG 2): a missing or percentage root size resolves against
// the layer, the `viewBox` maps into it with `preserveAspectRatio` (default `xMidYMid meet`).

#[test]
fn the_view_box_maps_into_the_layer_with_preserve_aspect_ratio() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let fill = r#"<rect width="100" height="50" fill="red"/>"#;
    let svg = |attrs: &str| {
        format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50"{attrs}>{fill}</svg>"#
        )
    };
    // A size of 100%, and no size at all: `xMidYMid meet` puts 200×100 in the middle of 200×200.
    for attrs in [r#" width="100%" height="100%""#, ""] {
        let r = c.raster(&cache, &svg(attrs), 200, 200);
        assert_eq!(
            drawn_rows(&r, 100),
            (50..150).collect::<Vec<_>>(),
            "{attrs:?}"
        );
        assert_eq!(
            drawn_cols(&r, 100),
            (0..200).collect::<Vec<_>>(),
            "{attrs:?}"
        );
    }
    // `none`: per axis, the whole layer.
    let r = c.raster(
        &cache,
        &svg(r#" width="100%" height="100%" preserveAspectRatio="none""#),
        200,
        200,
    );
    assert_eq!(drawn_rows(&r, 100), (0..200).collect::<Vec<_>>());
    // `xMinYMin meet`: at the top.
    let r = c.raster(&cache, &svg(r#" preserveAspectRatio="xMinYMin""#), 200, 200);
    assert_eq!(drawn_rows(&r, 100), (0..100).collect::<Vec<_>>());
    // `slice`: the viewBox covers the layer, cropped at the sides.
    let r = c.raster(
        &cache,
        &svg(r#" width="100%" height="100%" preserveAspectRatio="xMidYMid slice""#),
        200,
        200,
    );
    assert_eq!(drawn_rows(&r, 100), (0..200).collect::<Vec<_>>());
    // A percentage of the layer: 50% × 100% is a 100×200 viewport at the origin.
    let r = c.raster(&cache, &svg(r#" width="50%" height="100%""#), 200, 200);
    assert_eq!(drawn_cols(&r, 100), (0..100).collect::<Vec<_>>());
    assert_eq!(drawn_rows(&r, 50), (75..125).collect::<Vec<_>>());
    assert_eq!(drawn_rows(&r, 150), Vec::<u32>::new());
}

#[test]
fn without_a_view_box_user_units_are_px_of_the_layer() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    // A 4×2 document in an 8×4 layer: not scaled, at the origin.
    let svg = doc(4, 2, r#"<rect width="2" height="2" fill="red"/>"#);
    let r = c.raster(&cache, &svg, 8, 4);
    assert_eq!((r.width(), r.height()), (8, 4));
    assert_eq!(px(&r, 1, 1), [255, 0, 0, 255]);
    assert_eq!(px(&r, 2, 0), [0; 4]);
    assert_eq!(px(&r, 1, 2), [0; 4]);
    // A percentage size without a `viewBox` resolves against the layer too.
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="50%"><rect width="100%" height="100%" fill="red"/></svg>"#;
    let r = c.raster(&cache, svg, 8, 4);
    assert_eq!(drawn_rows(&r, 7), [0, 1]);
}

// A text with a blur filter rasters in the full `viewBox`, so its blur is not clipped to the text.

#[test]
fn a_smear_rasters_in_the_full_view_box_and_its_blur_is_not_clipped() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    // The filter: 200% of the bounding box, a sideways blur.
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="100%" height="100%">
        <g transform="translate(100 50)" filter="url(#smear)">
          <defs><filter id="smear" x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="12 0"/></filter></defs>
          <rect x="-20" y="-10" width="40" height="20" fill="white"/>
        </g></svg>"#;
    let r = c.raster(&cache, svg, 400, 200);
    assert_eq!((r.width(), r.height()), (400, 200));
    // The rect covers x 160..240 in output px; the blur reaches past it on both sides, inside the
    // filter region (x 120..280).
    for x in [135, 150, 250, 265] {
        assert!(px(&r, x, 100)[3] > 0, "blur clipped at x = {x}");
    }
    // Sideways only: nothing above the rect.
    assert_eq!(px(&r, 200, 60)[3], 0);
    // Outside the filter region nothing is drawn.
    assert_eq!(px(&r, 100, 100), [0; 4]);
}

// SVG 2 §13.5.7: the stroke shape is the union of the shapes of the path's segments, painted once. One
// path of two triangles whose bases coincide over x 14..22 (y 10), the second drawn either way round,
// stroked at 1 device px (width 1, and width 2 under `scale(0.5)`) and below it (0.5 px, 0.1 px): the
// overlap is one blend, equal to a pixel of either base alone, with a colour, `stroke-opacity` 0.5 and a
// gradient. A thin stroke drawn segment by segment (the `tiny-skia` hairline of stock `resvg`) blends
// the overlap twice.

#[test]
fn a_self_overlapping_stroke_at_one_device_px_is_painted_once() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let defs = r##"<defs><linearGradient id="g" x1="0" x2="1">
        <stop offset="0" stop-color="#2a2a2a" stop-opacity="0.5"/>
        <stop offset="1" stop-color="#2a2a2a" stop-opacity="0.5"/></linearGradient></defs>"##;
    let second = ["M 14 10 L 24 2 L 34 10 Z", "M 14 10 L 34 10 L 24 2 Z"];
    let paints = [
        r##"stroke="#2a2a2a""##,
        r##"stroke="#2a2a2a" stroke-opacity="0.5""##,
        r#"stroke="url(#g)""#,
    ];
    // (stroke-width, group transform): the device width is the first over the second's scale.
    let widths = [
        (1.0, "scale(1)"),
        (2.0, "scale(0.5)"),
        (0.5, "scale(1)"),
        (0.1, "scale(1)"),
    ];
    for second in second {
        for paint in paints {
            for (width, ts) in widths {
                let scale = if ts == "scale(0.5)" { 2.0 } else { 1.0 };
                let d = format!("M 2 10 L 12 2 L 22 10 Z {second}");
                let d = if scale == 1.0 {
                    d
                } else {
                    // The same device geometry in the scaled group.
                    d.split(' ')
                        .map(|t| {
                            t.parse::<f32>()
                                .map_or(t.to_string(), |v| (v * scale).to_string())
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                };
                let body = format!(
                    r#"{defs}<g transform="{ts}"><path d="{d}" fill="none" {paint} stroke-width="{width}"/></g>"#
                );
                let r = c.raster(&cache, &doc(40, 14, &body), 40, 14);
                let case = format!("{second} / {paint} / width {width} in {ts}");
                for y in [9, 10] {
                    let (first, both, last) = (px(&r, 8, y), px(&r, 18, y), px(&r, 28, y));
                    assert!(first[3] > 0, "{case}: nothing drawn at y {y}");
                    assert_eq!(both, first, "{case}: overlap at y {y} blended twice");
                    assert_eq!(last, first, "{case}: the second base at y {y}");
                }
            }
        }
    }
}

// Thin strokes: under a uniform transform a stroke thinner than 1 device px keeps its coverage, the
// width in px, wherever it sits between pixel rows (no drop-out between the rasterizer's
// sub-scanlines; a non-uniform scale or a skew: the next test). A 0.1 px line, horizontal, vertical
// and slanted, at 20 sub-pixel offsets: the coverage summed across the line (alpha / 255 down a
// column, or along a row for the vertical line) is never 0 and within 0.05 of the area the line
// covers there.

/// Alpha summed down column `x` (or along row `y` when `row`), in units of one opaque pixel.
fn coverage_across(r: &RasterRef, at: u32, row: bool) -> f32 {
    let n = if row { r.width() } else { r.height() };
    (0..n)
        .map(|i| {
            let (x, y) = if row { (i, at) } else { (at, i) };
            f32::from(px(r, x, y)[3]) / 255.0
        })
        .sum()
}

#[test]
fn a_stroke_below_one_device_px_keeps_its_coverage_at_every_offset() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    for k in 0..20 {
        let o = 10.0 + k as f32 / 20.0;
        // (path, measured across a row, area per pixel column or row): a slanted line over 36 px
        // across and 10 px down covers 0.1 / cos(atan(10 / 36)) px of each column.
        let cases = [
            (format!("M 2 {o} L 38 {o}"), false, 0.1),
            (format!("M {o} 2 L {o} 18"), true, 0.1),
            (
                format!("M 2 {} L 38 {}", o - 5.0, o + 5.0),
                false,
                0.1 * (1.0f32 + (10.0f32 / 36.0).powi(2)).sqrt(),
            ),
        ];
        for (d, row, area) in cases {
            let body = format!(r#"<path d="{d}" fill="none" stroke="black" stroke-width="0.1"/>"#);
            let r = c.raster(&cache, &doc(40, 24, &body), 40, 24);
            let got = coverage_across(&r, if row { 12 } else { 20 }, row);
            assert!(
                got > 0.0 && (got - area).abs() <= 0.05,
                "{d}: coverage {got}, the line covers {area}"
            );
        }
    }
}

// Anisotropic thin strokes: under a non-uniform scale or a skew a stroke thinner than 1 device px in some direction
// keeps its coverage in every direction, through the supersampled coverage mask, wherever it sits between pixel rows.
// Each case at 20 sub-pixel offsets: the coverage summed across the line is never 0 and within 0.01 (a third of it below
// 0.03 px) of the area the line covers there (its device width across the line over the cosine of the line's angle to
// the measured axis).

#[test]
fn an_anisotropic_thin_stroke_keeps_its_coverage_at_every_offset() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    for k in 0..20 {
        let o = 10.0 + k as f32 / 20.0;
        // (group transform, path, stroke-width, measured across a row (else down a column) at, area).
        let cases = [
            // Horizontal under scale(1, 0.1): 0.1 device px thick; vertical in it: 1 device px.
            (
                "scale(1,0.1)",
                format!("M 2 {} L 38 {}", o * 10.0, o * 10.0),
                1.0,
                (false, 20),
                0.1,
            ),
            (
                "scale(1,0.1)",
                format!("M {o} 20 L {o} 220"),
                1.0,
                (true, 12),
                1.0,
            ),
            // One direction above 1 device px (scale 4 along x), the other at 0.1.
            (
                "scale(4,0.05)",
                format!("M 0.5 {} L 9.5 {}", o * 20.0, o * 20.0),
                2.0,
                (false, 20),
                0.1,
            ),
            // skewX by atan(4): a vertical line becomes a slope of 1 down per 4 across, 0.4 / √17
            // px thick, 0.1 px of each column; the line crosses column 20 at y = o.
            (
                "matrix(1,0,4,1,0,0)",
                format!(
                    "M {} {} L {} {}",
                    20.0 - 4.0 * o,
                    o - 4.0,
                    20.0 - 4.0 * o,
                    o + 4.0
                ),
                0.4,
                (false, 20),
                0.1,
            ),
            // A non-uniform scale turned by 30°: 0.1 px thick, 0.1 / cos 30° of a column.
            (
                "rotate(30,20,12) translate(20,12) scale(1,0.1)",
                format!("M -12 {} L 12 {}", (o - 12.0) * 10.0, (o - 12.0) * 10.0),
                1.0,
                (false, 20),
                0.1 / 30f32.to_radians().cos(),
            ),
            // The same line twice in one path: the stroke shape is their union, painted once.
            (
                "scale(1,0.1)",
                format!("M 2 {y} L 38 {y} M 2 {y} L 38 {y}", y = o * 10.0),
                1.0,
                (false, 20),
                0.1,
            ),
            // 0.01 device px under scale(1, 0.01): 16 samples per px still leave it 0.16 samples
            // thick, so it is widened in sample space and its coverage divided back.
            (
                "scale(1,0.01)",
                format!("M 2 {} L 38 {}", o * 100.0, o * 100.0),
                1.0,
                (false, 20),
                0.01,
            ),
        ];
        for (ts, d, width, (row, at), area) in cases {
            // Within 0.01, or a third of the area for a line thinner than 0.03 px.
            let tolerance = (area / 3.0f32).min(0.01);
            let body = format!(
                r#"<g transform="{ts}"><path d="{d}" fill="none" stroke="black" stroke-width="{width}"/></g>"#
            );
            let r = c.raster(&cache, &doc(40, 24, &body), 40, 24);
            let got = coverage_across(&r, at, row);
            assert!(
                got > 0.0 && (got - area).abs() <= tolerance,
                "{ts} {d} at width {width}: coverage {got}, the line covers {area}"
            );
        }
    }
}

// A thin stroke widened to 1 device px reaches past the stroke usvg measured (its miter joins up to
// half a device px times the miter limit); an isolated group's layer is padded for it, so the group
// draws what the same path draws outside a group. A 0.1 px stroke with a sharp miter join (12°, miter
// limit 10: the widened tip about 4.8 px past the vertex, the measured one 0.5 px) in `<g
// opacity="0.5">` against the same path with `stroke-opacity="0.5"`: every pixel within 2/255.

#[test]
fn the_widened_joins_and_caps_of_an_isolated_group_are_not_clipped() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let path = |extra: &str| {
        format!(
            r#"<path d="M 2 8.1 L 20 10 L 2 11.9" fill="none" stroke="black" stroke-width="0.1" stroke-miterlimit="10" stroke-linecap="square"{extra}/>"#
        )
    };
    for ts in ["", "rotate(90,15,15)"] {
        let grouped = doc(
            32,
            30,
            &format!(
                r#"<g transform="{ts}"><g opacity="0.5">{}</g></g>"#,
                path("")
            ),
        );
        let plain = doc(
            32,
            30,
            &format!(
                r#"<g transform="{ts}">{}</g>"#,
                path(r#" stroke-opacity="0.5""#)
            ),
        );
        let (g, p) = (
            c.raster(&cache, &grouped, 32, 30),
            c.raster(&cache, &plain, 32, 30),
        );
        let mut tip = 0u8;
        for y in 0..30 {
            for x in 0..32 {
                let (a, b) = (px(&g, x, y)[3], px(&p, x, y)[3]);
                assert!(
                    a.abs_diff(b) <= 2,
                    "{ts}: ({x}, {y}) grouped {a}, plain {b}"
                );
                if (ts.is_empty() && x >= 23) || (!ts.is_empty() && y >= 23) {
                    tip = tip.max(b);
                }
            }
        }
        assert!(
            tip > 0,
            "{ts}: no ink past the measured layer bounds; the case tests nothing"
        );
    }
}

// In the sample-space widening of an anisotropic thin stroke (no power of two up to 16 samples makes
// it 1 sample thick) its thick direction widens too: a vertical 1 px line under scale(1, 0.01) is
// drawn 6.25 device px wide at a sixth of the coverage, past the 2 px usvg's bounds give an isolated
// group. In `<g opacity="0.5">` against `stroke-opacity="0.5"`: every pixel within 2/255, ink at x
// 19 (3 px right of the line's edge) included.

#[test]
fn a_thin_stroke_widened_in_sample_space_is_not_clipped_by_an_isolated_group() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let path = |extra: &str| {
        format!(
            r#"<path d="M 16.5 200 L 16.5 2800" fill="none" stroke="black" stroke-width="1"{extra}/>"#
        )
    };
    let grouped = doc(
        32,
        30,
        &format!(
            r#"<g transform="scale(1,0.01)"><g opacity="0.5">{}</g></g>"#,
            path("")
        ),
    );
    let plain = doc(
        32,
        30,
        &format!(
            r#"<g transform="scale(1,0.01)">{}</g>"#,
            path(r#" stroke-opacity="0.5""#)
        ),
    );
    let (g, p) = (
        c.raster(&cache, &grouped, 32, 30),
        c.raster(&cache, &plain, 32, 30),
    );
    for y in 0..30 {
        for x in 0..32 {
            let (a, b) = (px(&g, x, y)[3], px(&p, x, y)[3]);
            assert!(a.abs_diff(b) <= 2, "({x}, {y}) grouped {a}, plain {b}");
        }
    }
    assert!(
        px(&p, 19, 15)[3] > 0,
        "no ink 3 px from the line: the case tests nothing"
    );
    assert!(
        px(&g, 19, 15)[3] > 0,
        "the group clipped the widened stroke"
    );
}

// A stroke through its coverage mask takes its paint at each device px as any fill does: a
// horizontal gradient (red at x 2, blue at x 38, straight) on a 0.1 px line under scale(1, 0.1); at
// each column the premultiplied red share is the gradient's there (within 0.04) and the coverage
// 0.1 (within 0.01).

#[test]
fn a_gradient_stroke_through_its_coverage_mask_keeps_its_paint() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let body = r##"<defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="2" x2="38">
        <stop offset="0" stop-color="#ff0000"/><stop offset="1" stop-color="#0000ff"/></linearGradient></defs>
        <g transform="scale(1,0.1)"><path d="M 2 103 L 38 103" fill="none" stroke="url(#g)" stroke-width="1"/></g>"##;
    let r = c.raster(&cache, &doc(40, 24, body), 40, 24);
    for x in 6..34 {
        let (mut red, mut blue) = (0.0f32, 0.0f32);
        for y in 0..24 {
            let p = px(&r, x, y);
            red += f32::from(p[0]);
            blue += f32::from(p[2]);
        }
        let want = 1.0 - (x as f32 + 0.5 - 2.0) / 36.0;
        let share = red / (red + blue);
        assert!(
            (share - want).abs() <= 0.04,
            "column {x}: red share {share}, the gradient {want}"
        );
        let got = coverage_across(&r, x, false);
        assert!((got - 0.1).abs() <= 0.01, "column {x}: coverage {got}");
    }
}

// The reach a widened thin stroke adds to an isolated group's layer is cut to the largest layer
// there is: a uniform thin stroke with `stroke-miterlimit="1e20"` in `<g opacity>` renders (no
// overflow) and draws its line.

#[test]
fn a_huge_miter_limit_in_an_isolated_group_does_not_overflow_the_layer_bounds() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let body = r#"<g opacity="0.5"><path d="M 2 8.1 L 20 10 L 2 11.9" fill="none" stroke="black" stroke-width="0.1" stroke-miterlimit="1e20"/></g>"#;
    let r = c.raster(&cache, &doc(40, 20, body), 40, 20);
    assert!(coverage_across(&r, 10, false) > 0.0, "nothing drawn");
}

// The cache: key `xxh3_64(svg_bytes, w, h)`, 4 entries on top of the rasters pinned by in-flight frames, an
// empty layer = no rasterization, and no eviction or buffer reuse while the GPU use count of an
// entry is above zero.

#[test]
fn an_empty_layer_is_not_rasterized() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    for (svg, w, h) in [
        (doc(8, 4, ""), 8, 4),
        (
            doc(8, 4, "<defs><rect id=\"r\"/></defs><title>x</title>"),
            8,
            4,
        ),
        (solid(1), 0, 4),
        (solid(1), 8, 0),
    ] {
        let out = cache.rasterize(&c.layer(&svg, w, h), &c.fonts()).unwrap();
        assert!(out.raster.is_none(), "{svg} at {w}x{h}");
    }
    assert!(cache.entries().is_empty());
    // The element check still runs on an empty layer.
    let bad = doc(8, 4, "<foreignObject/>");
    let e = cache
        .rasterize(&c.layer(&bad, 0, 0), &c.fonts())
        .err()
        .unwrap();
    assert_scene(&e, "foreignObject[0]");
}

#[test]
fn the_key_is_xxh3_of_the_bytes_and_size() {
    use std::hash::Hasher;
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let svg = solid(7);
    let r = c.raster(&cache, &svg, 8, 4);
    let mut h = twox_hash::XxHash3_64::with_seed(0);
    h.write(svg.as_bytes());
    h.write(&8u32.to_le_bytes());
    h.write(&4u32.to_le_bytes());
    assert_eq!(r.key(), h.finish());
    // A hit gives the same raster and counts one more GPU use.
    let again = c.raster(&cache, &svg, 8, 4);
    assert!(std::ptr::eq(r.pixels(), again.pixels()));
    assert_eq!(cache.entries(), [(r.key(), 2)]);
    // Another size is another entry.
    let bigger = c.raster(&cache, &svg, 16, 8);
    assert_ne!(bigger.key(), r.key());
    drop((r, again, bigger));
    assert_eq!(cache.entries().iter().map(|e| e.1).sum::<u32>(), 0);
}

#[test]
fn no_eviction_or_buffer_reuse_while_the_gpu_uses_an_entry() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    // More rasters in flight than the cache holds: every one stays, with its own buffer.
    let pinned: Vec<RasterRef> = (0..CACHE_ENTRIES as u32 + 3)
        .map(|n| c.raster(&cache, &solid(n + 1), 8, 4))
        .collect();
    assert_eq!(cache.entries().len(), CACHE_ENTRIES + 3);
    let buffers: Vec<*const u8> = pinned.iter().map(|r| r.pixels().as_ptr()).collect();
    for (n, r) in pinned.iter().enumerate() {
        assert_eq!(px(r, 3, 1), [n as u8 + 1, 0, 0, 255], "raster {n} changed");
    }
    // Rasters that miss while all are pinned neither evict nor take a pinned buffer.
    let more: Vec<RasterRef> = (100..103)
        .map(|n| c.raster(&cache, &solid(n), 8, 4))
        .collect();
    for r in &more {
        assert!(!buffers.contains(&r.pixels().as_ptr()));
    }
    for (n, r) in pinned.iter().enumerate() {
        assert_eq!(px(r, 3, 1), [n as u8 + 1, 0, 0, 255], "raster {n} changed");
    }
    // The compositor removes the frames: at zero uses the cache keeps, of the rasters the last
    // frame (here an empty one) did not draw, the 4 most recent.
    cache.end_frame();
    cache.end_frame();
    let keys: Vec<u64> = pinned.iter().chain(&more).map(RasterRef::key).collect();
    drop(pinned);
    drop(more);
    let left = cache.entries();
    assert_eq!(left.len(), CACHE_ENTRIES);
    assert!(left.iter().all(|&(_, uses)| uses == 0));
    let kept: Vec<u64> = left.iter().map(|e| e.0).collect();
    for k in &keys[keys.len() - CACHE_ENTRIES..] {
        assert!(kept.contains(k));
    }
}

#[test]
fn an_unused_entry_is_evicted_and_its_buffer_reused_but_a_used_one_is_not() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    // One entry stays in use (frame N on the GPU); four more fill the cache and are released.
    let in_use = c.raster(&cache, &solid(1), 8, 4);
    let used_buffer = in_use.pixels().as_ptr();
    let mut free = Vec::new();
    for n in 2..2 + CACHE_ENTRIES as u32 {
        let r = c.raster(&cache, &solid(n), 8, 4);
        free.push((r.key(), r.pixels().as_ptr()));
    }
    assert_eq!(cache.entries().len(), CACHE_ENTRIES + 1);
    // They are older than the last frame.
    cache.end_frame();
    cache.end_frame();
    // The raster of frame N + 1 misses: the least recently used unused entry goes, and its buffer
    // holds the new raster; the entry in use keeps its buffer and its pixels.
    let next = c.raster(&cache, &solid(50), 8, 4);
    assert_eq!(next.pixels().as_ptr(), free[0].1);
    assert_ne!(next.pixels().as_ptr(), used_buffer);
    assert_eq!(px(&next, 0, 0), [50, 0, 0, 255]);
    assert_eq!(px(&in_use, 0, 0), [1, 0, 0, 255]);
    let keys: Vec<u64> = cache.entries().iter().map(|e| e.0).collect();
    assert!(!keys.contains(&free[0].0));
    assert!(keys.contains(&in_use.key()));
    // A reused buffer is cleared: a raster with transparent parts shows none of the old pixels.
    drop(next);
    for n in 0..CACHE_ENTRIES as u32 + 1 {
        let svg = doc(
            8,
            4,
            &format!(r#"<rect width="{}" height="4" fill="blue"/>"#, n + 1),
        );
        let r = c.raster(&cache, &svg, 8, 4);
        assert_eq!(px(&r, 7, 3), [0; 4]);
    }
    assert_eq!(px(&in_use, 7, 3), [1, 0, 0, 255]);
}

/// One frame as the pipeline draws it: every layer (px size `side`) rasterized, the frame ended.
/// Returns its rasters and how many of them the cache had.
fn frame(c: &Ctx, cache: &RasterCache, svgs: &[String], side: u32) -> (Vec<RasterRef>, usize) {
    let mut hits = 0;
    let rasters = svgs
        .iter()
        .map(|svg| {
            let key = super::key(svg.as_bytes(), side, side);
            hits += usize::from(cache.entries().iter().any(|e| e.0 == key));
            c.raster(cache, svg, side, side)
        })
        .collect();
    cache.end_frame();
    (rasters, hits)
}

/// From the second frame every still layer is a hit, however many there are and whether or not the
/// frame before is still on the GPU, with the bytes of a raster made without the cache; the layer
/// that changes leaves nothing behind but the 4 entries.
#[test]
fn the_still_layers_of_the_last_frame_are_all_hits_with_the_same_bytes() {
    let c = Ctx::new();
    for still in [1u32, 8, 40] {
        for overlap in [false, true] {
            let cache = RasterCache::new(ALIGN).unwrap();
            let mut last = Vec::new();
            for n in 0..12u32 {
                // The changing layer in the middle of the still ones.
                let mut svgs: Vec<String> = (0..still).map(solid).collect();
                svgs.insert(still as usize / 2, solid(100 + n));
                if !overlap {
                    last.clear();
                }
                let (rasters, hits) = frame(&c, &cache, &svgs, 8);
                let want = if n == 0 { 0 } else { still as usize };
                assert_eq!(hits, want, "{still} still layers, frame {n}");
                for (r, svg) in rasters.iter().zip(&svgs) {
                    let alone = c.raster(&RasterCache::new(ALIGN).unwrap(), svg, 8, 8);
                    assert_eq!(r.pixels(), alone.pixels());
                }
                last = rasters;
                let unused = cache.entries().iter().filter(|e| e.1 == 0).count();
                assert!(unused <= (still as usize + 1).max(CACHE_ENTRIES));
            }
            drop(last);
            let kept = cache.entries().len();
            assert_eq!(kept, (still as usize + 1).max(CACHE_ENTRIES));
        }
    }
}

/// The kept rasters stay within the byte bound, a frame with more still layers than it holds still
/// hits those kept, and rasters in use are outside the bound.
#[test]
fn the_kept_rasters_stay_within_the_byte_bound_and_still_hit() {
    let c = Ctx::new();
    // 256 × 256 px: 16 pages each. The bound holds 5 of them.
    let (side, bytes) = (256u32, 256 * 256 * 4);
    let cache = RasterCache::new(ALIGN).unwrap();
    super::lock(&cache.inner).max_bytes = 5 * bytes + 1;
    let svgs: Vec<String> = (0..9)
        .map(|n| {
            doc(
                side,
                side,
                &format!(r#"<rect width="256" height="256" fill="rgb({n},0,0)"/>"#),
            )
        })
        .collect();
    for n in 0..4 {
        let (rasters, hits) = frame(&c, &cache, &svgs, side);
        assert_eq!(hits, if n == 0 { 0 } else { 5 }, "frame {n}");
        assert_eq!(cache.entries().len(), 9, "in use: all stay");
        for (i, r) in rasters.iter().enumerate() {
            assert_eq!(px(r, 200, 200), [i as u8, 0, 0, 255]);
        }
        drop(rasters);
        assert_eq!(cache.kept_bytes(), 5 * bytes);
    }
    // The bound of an output: 128 MiB, or 4 full frames of a larger one.
    let bound = |w, h| {
        let cache = RasterCache::new(ALIGN).unwrap().for_frame((w, h));
        super::lock(&cache.inner).max_bytes
    };
    assert_eq!(bound(1920, 1080), 128 << 20);
    assert_eq!(bound(3840, 2160), 128 << 20);
    assert_eq!(bound(7680, 4320), 4 * 7680 * 4320 * 4);
}

/// The release drops what no frame draws; a raster on the GPU keeps its memory and its pixels, past
/// the byte bound too, and is a hit for the next frame.
#[test]
fn the_release_frees_the_kept_rasters_and_none_in_use() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    super::lock(&cache.inner).max_bytes = 0;
    let a: Vec<String> = (1..7).map(solid).collect();
    let (on_gpu, _) = frame(&c, &cache, &a, 8);
    let buffers: Vec<*const u8> = on_gpu.iter().map(|r| r.pixels().as_ptr()).collect();
    super::lock(&cache.inner).max_bytes = super::CACHE_BYTES;
    let b: Vec<String> = (20..30).map(solid).collect();
    drop(frame(&c, &cache, &b, 8));
    assert_eq!(cache.entries().len(), 16);
    cache.release();
    assert_eq!((cache.entries().len(), cache.kept_bytes()), (6, 0));
    let (next, _) = frame(&c, &cache, &b, 8);
    for (i, r) in on_gpu.iter().enumerate() {
        assert_eq!(r.pixels().as_ptr(), buffers[i]);
        assert_eq!(px(r, 7, 3), [i as u8 + 1, 0, 0, 255]);
        assert!(next.iter().all(|n| n.pixels().as_ptr() != buffers[i]));
    }
    let (_, hits) = frame(&c, &cache, &a, 8);
    assert_eq!(hits, 6);
}

#[test]
fn raster_refs_cross_to_the_compositor_thread() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let r = c.raster(&cache, &solid(9), 8, 4);
    let key = r.key();
    // The compositor thread removes the `InFlightComposite` and so the GPU use.
    std::thread::spawn(move || drop(r)).join().unwrap();
    assert_eq!(cache.entries(), [(key, 0)]);
}

// The SVG half of the engine test scene end to end through the rasterizer: a family neither
// registered nor installed, and a codepoint with no glyph in the chain or the fallback list, in
// several `<text>` elements over two frames: exactly one warning each.

#[cfg(target_os = "macos")]
#[test]
fn engine_scene_svg_warnings_through_the_rasterizer() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let scene = r#"<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">
        <text id="nope" x="10" y="30" font-family="'BF No Such Family'" font-size="20">Hello</text>
        <g><text x="10" y="60" font-family="Helvetica" font-size="20" font-variation-settings="'wght' 400">a&#xE000;&#x1F600;b</text></g>
        <text x="10" y="90" font-family="'BF No Such Family'" font-size="20">again</text>
        <text x="10" y="120" font-family="Georgia" font-size="20">&#xE000;</text>
    </svg>"#;
    let mut lines = Vec::new();
    // Two frames at two sizes, so both are rasterized (a cache hit does not parse again).
    for (w, h) in [(320, 180), (640, 360)] {
        let out = cache.rasterize(&c.layer(scene, w, h), &c.fonts()).unwrap();
        assert!(out.raster.is_some());
        lines.extend(out.warnings(&c.fonts()));
    }
    assert_eq!(
        lines,
        [
            "oxtrope: warning: font family \"BF No Such Family\" is neither registered nor installed (composition RasterScene, at Scene > Svg[0] > text#nope)",
            "oxtrope: warning: codepoint U+E000 has no glyph in the font chain or the fallback list (composition RasterScene, at Scene > Svg[0] > text[1])",
        ]
    );
}

/// Texts `usvg` keeps outside the group tree (a clip path, a mask) and texts reached only through
/// `<use>` are reported too, with their document-order paths; a text never drawn is not.
#[cfg(target_os = "macos")]
#[test]
fn warnings_of_texts_in_clip_paths_masks_and_use_instances() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let scene = r##"<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">
        <defs>
          <clipPath id="cp"><text x="0" y="40" font-size="40" font-family="'BF Clip Family'">Clip</text></clipPath>
          <mask id="m"><text x="0" y="40" font-size="40" fill="white" font-family="'BF Mask Family'">Mask</text></mask>
          <text id="shared" x="0" y="80" font-family="'BF Use Family'">Used</text>
        </defs>
        <rect width="200" height="100" clip-path="url(#cp)"/>
        <rect width="200" height="100" mask="url(#m)"/>
        <use href="#shared"/><use id="again" href="#shared" y="10"/>
        <g><use href="#group"/></g>
        <defs><g id="group"><text font-family="'BF Group Family'">x</text></g></defs>
    </svg>"##;
    let lines = cache
        .rasterize(&c.layer(scene, 200, 100), &c.fonts())
        .unwrap()
        .warnings(&c.fonts());
    let at = |family: &str, path: &str| {
        format!(
            "oxtrope: warning: font family \"{family}\" is neither registered nor installed (composition RasterScene, at Scene > Svg[0] > {path})"
        )
    };
    assert_eq!(
        lines,
        [
            at("BF Clip Family", "text[0]"),
            at("BF Mask Family", "text[1]"),
            // A text drawn through `<use>`: the `<use>`, then the text it references.
            at("BF Use Family", "use[0] > text#shared"),
            // A text inside a referenced group: the `<use>`.
            at("BF Group Family", "use[2]"),
        ]
    );
}

/// A `<text>` without `font-family` draws with the generic `sans-serif` through the generic table,
/// not with a family `usvg` picks.
#[cfg(target_os = "macos")]
#[test]
fn text_without_a_family_is_sans_serif() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let text = |family: &str| {
        doc(
            80,
            30,
            &format!(r#"<text x="2" y="20" font-size="16"{family}>Hi</text>"#),
        )
    };
    let draw = |svg: &str| {
        let out = cache.rasterize(&c.layer(svg, 80, 30), &c.fonts()).unwrap();
        assert!(out.issues.is_empty(), "{:?}", out.issues);
        out.raster.unwrap().pixels().to_vec()
    };
    let none = draw(&text(""));
    assert!(none.chunks(4).any(|p| p[3] > 0), "no text drawn");
    assert_eq!(none, draw(&text(r#" font-family="sans-serif""#)));
    assert_ne!(none, draw(&text(r#" font-family="serif""#)));
}

/// A document as the native 2D backend writes it (merged primitives under a rotated clip, `<g
/// opacity>`, a gradient, a stroke, a text shadow, wrapped lines, a nested `Svg`; the root carries
/// the SVG namespace). `packages/2d/test/native.test.ts` checks that this fixture equals the
/// backend's output, so the two halves cannot drift.
#[cfg(target_os = "macos")]
#[test]
fn native_2d_backend_document() {
    let svg = include_str!("testdata/native-2d.svg");
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let out = cache
        .rasterize(&c.layer(svg, 216, 134), &c.fonts())
        .expect("the backend's document is valid for the rasterizer");
    assert!(out.issues.is_empty(), "{:?}", out.issues);
    let r = out.raster.expect("a non-empty layer");
    // Outside the rotated clip: nothing; inside the rounded rectangle: drawn.
    assert_eq!(px(&r, 0, 0), [0, 0, 0, 0]);
    assert!(px(&r, 108, 67)[3] > 0);
    // The text's shadow and glyphs draw dark pixels in its first line (around y = 9.6 in its box).
    let dark = (60..160).any(|x| {
        (15..30).any(|y| {
            let p = px(&r, x, y);
            p[3] > 0 && p[0] < 60 && p[1] < 60
        })
    });
    assert!(dark, "no text drawn");
}

/// The clamped weight of every SVG `<text>`: the rasterizer's pre-pass writes the first face's
/// weight, clamped to its `weight` descriptor, as `font-variation-settings` from the inherited
/// `font-*` attributes. A family registered as `"100 900"` from a file whose axis reaches 1000 (as
/// Nunito is loaded) draws 950 as 900, also when the weight comes from a parent `<g>` or a
/// `<tspan>`.
#[cfg(target_os = "macos")]
#[test]
fn svg_text_draws_the_clamped_weight() {
    let system = fonts();
    let sfns = system
        .database()
        .faces()
        .find_map(|face| match &face.source {
            fontdb::Source::File(p) if p.file_name().is_some_and(|n| n == "SFNS.ttf") => {
                Some(p.clone())
            }
            _ => None,
        })
        .expect("SFNS.ttf is installed");
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Var", &sfns, "100 900").unwrap();
    let c = Ctx {
        lib: reg.library(),
        warnings: FontWarnings::default(),
        images: no_images(),
    };
    let cache = RasterCache::new(ALIGN).unwrap();
    let draw = |body: &str| {
        c.raster(&cache, &doc(160, 30, body), 160, 30)
            .pixels()
            .to_vec()
    };
    let text = |attrs: &str| {
        draw(&format!(
            r#"<text x="2" y="22" font-family="'BF Var'" font-size="20"{attrs}>Hamburg</text>"#
        ))
    };
    let w900 = text(r#" font-weight="900""#);
    assert_eq!(text(r#" font-weight="950""#), w900);
    assert_ne!(text(r#" font-weight="700""#), w900);
    assert_eq!(text(r#" font-weight="50""#), text(r#" font-weight="100""#));
    // Inherited from a parent group, and set on a tspan.
    let grouped = draw(
        r#"<g font-family="'BF Var'" font-weight="950"><text x="2" y="22" font-size="20">Hamburg</text></g>"#,
    );
    assert_eq!(grouped, w900);
    let span = draw(
        r#"<text x="2" y="22" font-family="'BF Var'" font-size="20"><tspan font-weight="950">Hamburg</tspan></text>"#,
    );
    assert_eq!(span, w900);
    // Another axis of an inherited font-variation-settings is kept next to the weight.
    let prepared = super::svg::prepare(
        &doc(10, 10, r#"<g font-variation-settings="'wdth' 80"><text font-family="'BF Var'" font-weight="950">a</text></g>"#),
        "L",
        &no_images(),
        &c.lib,
        super::svg::Kind::Layer((10, 10)),
        ErrorContext::default(),
    )
    .unwrap();
    assert!(
        prepared
            .text
            .contains(r#"font-variation-settings="'wdth' 80, 'wght' 900""#),
        "{}",
        prepared.text
    );
}

/// Oxtrope's own test font with a `wght` (100–900) and an `ital` axis and no `slnt` axis
/// (`src/fonts/testdata/make-ital-axes.py`); no installed macOS font has such axes.
const ITAL_AXES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/fonts/testdata/ital-axes.ttf"
);

/// A static italic face with only `x` (`make-ital-axes.py`).
const ITALIC_STATIC: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/fonts/testdata/italic-static.ttf"
);

fn ital_axes_ctx() -> Ctx {
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Ital", std::path::Path::new(ITAL_AXES), "100 900")
        .unwrap();
    reg.register("BF Static", std::path::Path::new(ITALIC_STATIC), "400")
        .unwrap();
    Ctx {
        lib: reg.library(),
        warnings: FontWarnings::default(),
        images: no_images(),
    }
}

/// Inheritance into a `<use>` copy is resolved in the context of the `<use>`, not of the referenced
/// element, so the clamped weight the pre-pass writes for a text drawn through a `<use>` is the
/// use's (950 → 900 here), while the referenced text drawn in place keeps its own.
#[test]
fn a_use_copy_of_a_text_gets_the_weight_of_the_use_context() {
    let c = ital_axes_ctx();
    let cache = RasterCache::new(ALIGN).unwrap();
    let draw = |body: &str| {
        c.raster(&cache, &doc(120, 60, body), 120, 60)
            .pixels()
            .to_vec()
    };
    let text = |y: u32, weight: u32| {
        format!(
            r#"<text x="2" y="{y}" font-family="'BF Ital'" font-size="20" font-weight="{weight}">HaH</text>"#
        )
    };
    let expected = draw(&format!("{}{}", text(22, 300), text(52, 900)));
    assert_ne!(
        expected,
        draw(&format!("{}{}", text(22, 300), text(52, 300))),
        "the weights draw differently"
    );
    // The referenced text in place (its context: 300) and through a use whose context is 950.
    let text_ref = r#"<text id="t" x="2" y="22" font-family="'BF Ital'" font-size="20">HaH</text>"#;
    assert_eq!(
        draw(&format!(
            r##"<g font-weight="300">{text_ref}</g><g font-weight="950"><use y="30" href="#t"/></g>"##
        )),
        expected
    );
    // The font set on the use itself, and a use of a group holding the text.
    assert_eq!(
        draw(&format!(
            r##"<g font-weight="300"><g id="grp">{text_ref}</g></g><use y="30" href="#grp" font-weight="900"/>"##
        )),
        expected
    );
    // A use inside the referenced subtree resolves in the context of the outer use's copy.
    assert_eq!(
        draw(&format!(
            r##"<g font-weight="300">{text_ref}</g><defs><g id="inner"><use href="#t"/></g></defs><use y="30" href="#inner" font-weight="900"/>"##
        )),
        expected
    );
    // Warnings of a text drawn through a use still name the use.
    let lines = |body: &str| {
        let doc = doc(120, 60, body);
        let out = cache
            .rasterize(&c.layer(&doc, 120, 60), &c.fonts())
            .unwrap();
        out.warnings(&c.fonts())
    };
    assert_eq!(
        lines(
            r##"<defs><text id="nope" font-family="'BF Ital'">&#xE000;</text></defs><use id="u" href="#nope" font-weight="900"/>"##
        ),
        [
            "oxtrope: warning: codepoint U+E000 has no glyph in the font chain or the fallback list (composition RasterScene, at Scene > Svg[0] > use#u > text#nope)"
        ]
    );
}

/// `oblique` matched to an italic that is an `ital` axis instance writes `'ital' 1` (`usvg` would
/// set `slnt`, which the face lacks, and draw it upright); `italic` draws the same.
#[test]
fn oblique_on_an_ital_axis_face_draws_the_ital_instance() {
    let c = ital_axes_ctx();
    let cache = RasterCache::new(ALIGN).unwrap();
    let text = |style: &str| {
        let body = format!(
            r#"<text x="2" y="22" font-family="'BF Ital'" font-size="20" font-weight="950" font-style="{style}">HaH</text>"#
        );
        c.raster(&cache, &doc(120, 30, &body), 120, 30)
            .pixels()
            .to_vec()
    };
    let italic = text("italic");
    assert_ne!(italic, text("normal"));
    assert_eq!(text("oblique"), italic);
    let prepared = super::svg::prepare(
        &doc(
            10,
            10,
            r#"<g font-style="oblique"><text font-family="'BF Ital'" font-weight="950">a</text></g>"#,
        ),
        "L",
        &no_images(),
        &c.lib,
        super::svg::Kind::Layer((10, 10)),
        ErrorContext::default(),
    )
    .unwrap();
    assert!(
        prepared
            .text
            .contains(r#"font-variation-settings="'wght' 900, 'ital' 1""#),
        "{}",
        prepared.text
    );
    // Not for an upright request, nor for a face without the axis; an `ital` the document sets is kept.
    for (body, value) in [
        (
            r#"<text font-family="'BF Ital'" font-style="normal">a</text>"#,
            "'wght' 400",
        ),
        (
            r#"<text font-family="'BF Ital'" font-style="oblique" font-variation-settings="'ital' 0.5">a</text>"#,
            "'ital' 0.5, 'wght' 400",
        ),
    ] {
        let prepared = super::svg::prepare(
            &doc(10, 10, body),
            "L",
            &no_images(),
            &c.lib,
            super::svg::Kind::Layer((10, 10)),
            ErrorContext::default(),
        )
        .unwrap();
        assert!(
            prepared
                .text
                .contains(&format!(r#"font-variation-settings="{value}""#)),
            "{}",
            prepared.text
        );
    }
}

fn prepared(c: &Ctx, body: &str) -> String {
    super::svg::prepare(
        &doc(120, 60, body),
        "L",
        &c.images,
        &c.lib,
        super::svg::Kind::Layer((120, 60)),
        ErrorContext::default(),
    )
    .unwrap()
    .text
}

/// A use whose copy would get the same axes as the element in place is not copied; the plain
/// `href` wins over `xlink:href` (SVG 2, as `usvg`).
#[test]
fn use_copies_skip_equal_axes_and_read_href_first() {
    let c = ital_axes_ctx();
    let cache = RasterCache::new(ALIGN).unwrap();
    let text = r#"<text x="2" y="22" font-family="'BF Ital'" font-size="20">HaH</text>"#;
    // The same axes in the use's context as in place: no copy.
    let same = format!(
        r##"<g font-weight="900">{}</g><use y="30" href="#t" font-weight="900"/>"##,
        text.replace("<text ", r#"<text id="t" "#)
    );
    assert!(
        !prepared(&c, &same).contains("bf2d-r-copy-"),
        "{}",
        prepared(&c, &same)
    );
    let other = same.replacen(r#"font-weight="900""#, r#"font-weight="300""#, 1);
    assert!(prepared(&c, &other).contains(r##"href="#bf2d-r-copy-0""##));
    // Both reference attributes: the plain `href` is the one drawn and checked.
    let t = text.replace("<text ", r#"<text id="t" "#);
    let draw = |body: &str| {
        c.raster(&cache, &doc(120, 60, body), 120, 60)
            .pixels()
            .to_vec()
    };
    let both = format!(
        r##"<g font-weight="300">{t}</g><use y="30" xmlns:xlink="http://www.w3.org/1999/xlink" href="#t" xlink:href="other.svg#x" font-weight="900"/>"##
    );
    let plain =
        format!(r##"<g font-weight="300">{t}</g><use y="30" href="#t" font-weight="900"/>"##);
    assert_eq!(draw(&both), draw(&plain));
    let e = c.error(&doc(
        40,
        20,
        r##"<text id="t">a</text><use xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="#t" href="other.svg#x"/>"##,
    ));
    assert_scene(&e, "refers outside the layer document");
}

/// Any `<use>` reference cycle is code 1 with the path of the first `<use>` on the cycle in
/// document order, in both backends; a use that only reaches a cycle is not the one named, and
/// references without a cycle draw.
#[test]
fn use_reference_cycles_are_code_1_with_the_use_path() {
    let c = Ctx::new();
    for (body, at) in [
        // A use of its own ancestor.
        (
            r##"<g id="a"><rect width="4" height="4"/><use y="4" href="#a"/></g>"##,
            "Scene > Svg[0] > use[0]",
        ),
        // A use of itself.
        (r##"<use id="u" href="#u"/>"##, "Scene > Svg[0] > use#u"),
        // Two steps, inside `<defs>`.
        (
            r##"<defs><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></defs>"##,
            "Scene > Svg[0] > use[0]",
        ),
        // `x` reaches the cycle of `y` but is not on it.
        (
            r##"<use id="x" href="#a"/><g id="a"><use id="y" xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="#a"/></g>"##,
            "Scene > Svg[0] > use#y",
        ),
    ] {
        let e = c.error(&doc(40, 20, body));
        assert_scene(&e, &format!("is in a reference cycle, at {at}"));
    }
    let cache = RasterCache::new(ALIGN).unwrap();
    for body in [
        r##"<g id="a"><rect width="4" height="4"/></g><use x="8" href="#a"/><use x="16" href="#a"/>"##,
        r##"<g id="b"><use href="#a"/></g><use y="8" href="#b"/><g id="a"><rect width="4" height="4"/></g>"##,
        r##"<use href="#nothing"/>"##,
    ] {
        let out = cache.rasterize(&c.layer(&doc(40, 20, body), 40, 20), &c.fonts());
        assert!(out.is_ok(), "{body}: {:?}", out.err());
    }
}

/// `'ital' 1` when any face of the chain is an `ital` axis instance (the axis reaches every face of
/// the text): a static italic face first, "BF Ital" next for the letters it lacks. Not for an
/// `oblique` on a face without the axis. `font-style` is read as `usvg` reads it: the keyword
/// exactly, `inherit` from the parent, anything else (`oblique 10deg`) the initial `normal`.
#[test]
fn ital_from_any_face_of_the_chain_and_font_style_as_usvg_reads_it() {
    let c = ital_axes_ctx();
    let has_ital = |body: &str| prepared(&c, body).contains("'ital' 1");
    assert!(has_ital(
        r#"<text font-family="'BF Static', 'BF Ital'" font-style="oblique">xH</text>"#
    ));
    assert!(!has_ital(
        r#"<text font-family="'BF Static'" font-style="oblique">x</text>"#
    ));
    assert!(!has_ital(
        r#"<text font-family="'BF Ital'" font-style="oblique 10deg">a</text>"#
    ));
    assert!(!has_ital(
        r#"<g font-style="italic"><text font-family="'BF Ital'" font-style="oblique 10deg">a</text></g>"#
    ));
    assert!(has_ital(
        r#"<g font-style="oblique"><text font-family="'BF Ital'" font-style="inherit">a</text></g>"#
    ));
    // And it draws as usvg reads it: `oblique 10deg` under an italic group is upright.
    let cache = RasterCache::new(ALIGN).unwrap();
    let draw = |style: &str| {
        let body = format!(
            r#"<g font-style="italic"><text x="2" y="22" font-family="'BF Ital'" font-size="20" font-style="{style}">HaH</text></g>"#
        );
        c.raster(&cache, &doc(120, 30, &body), 120, 30)
            .pixels()
            .to_vec()
    };
    assert_eq!(draw("oblique 10deg"), draw("normal"));
    assert_ne!(draw("inherit"), draw("normal"));
}

/// Oxtrope's own test font with a `wght` (100–900) and a `slnt` (-20–0) axis and no `ital` axis
/// (`src/fonts/testdata/make-slnt-axis.py`).
const SLNT_AXIS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/fonts/testdata/slnt-axis.ttf"
);

/// `italic`/`oblique` on a face with a `slnt` axis and no `ital` axis writes `'slnt' -14` (clamped
/// to the axis range) in the pre-pass, from any face of the chain; both styles draw the same slanted
/// instance, unlike the upright one; a `slnt` the document sets itself is left as it is.
#[test]
fn italic_or_oblique_on_a_slnt_axis_writes_slnt_minus_14() {
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Slnt", std::path::Path::new(SLNT_AXIS), "100 900")
        .unwrap();
    reg.register("BF Static", std::path::Path::new(ITALIC_STATIC), "400")
        .unwrap();
    let c = Ctx {
        lib: reg.library(),
        warnings: FontWarnings::default(),
        images: no_images(),
    };
    for (body, want) in [
        (
            r#"<text font-family="'BF Slnt'" font-style="italic">H</text>"#,
            Some("'wght' 400, 'slnt' -14"),
        ),
        (
            r#"<text font-family="'BF Slnt'" font-style="oblique" font-weight="950">H</text>"#,
            Some("'wght' 900, 'slnt' -14"),
        ),
        (
            r#"<text font-family="'BF Static', 'BF Slnt'" font-style="italic">xH</text>"#,
            Some("'wght' 400, 'slnt' -14"),
        ),
        (r#"<text font-family="'BF Slnt'">H</text>"#, None),
    ] {
        let text = prepared(&c, body);
        match want {
            Some(v) => assert!(
                text.contains(&format!(r#"font-variation-settings="{v}""#)),
                "{text}"
            ),
            None => assert!(!text.contains("slnt"), "{text}"),
        }
    }
    let own = prepared(
        &c,
        r#"<text font-family="'BF Slnt'" font-style="italic" font-variation-settings="'slnt' -3">H</text>"#,
    );
    assert!(
        own.contains(r#"font-variation-settings="'slnt' -3, 'wght' 400""#),
        "{own}"
    );
    let cache = RasterCache::new(ALIGN).unwrap();
    let draw = |style: &str| {
        let body = format!(
            r#"<text x="2" y="22" font-family="'BF Slnt'" font-size="20" font-style="{style}">HaH</text>"#
        );
        c.raster(&cache, &doc(120, 30, &body), 120, 30)
            .pixels()
            .to_vec()
    };
    assert_eq!(draw("italic"), draw("oblique"));
    assert_ne!(draw("italic"), draw("normal"));
}

/// The dry run's `SvgCheck` runs the pre-pass and `usvg` parse and returns the document's font
/// issues with their paths, as `rasterize` does; a document already checked (the raster cache's
/// key: bytes and size) is skipped and returns none, as a cache hit; another size is another
/// document; a refused document, or the documents of a refused packet (`discard`), are checked
/// again.
#[test]
fn svg_check_returns_font_issues_and_skips_checked_documents() {
    let c = Ctx::new();
    let mut check = SvgCheck::default();
    let body = doc(40, 20, r#"<text font-family="'BF Check Missing'">a</text>"#);
    let issues = check
        .check(&c.layer(&body, 40, 20), (0, 0), &c.lib)
        .unwrap();
    assert_eq!(
        issues,
        [(
            FontIssue::MissingFamily("BF Check Missing".into()),
            "Scene > Svg[0] > text[0]".to_owned()
        )]
    );
    // Within the packet, and after its commit: skipped. Discarded: checked again.
    assert!(
        check
            .check(&c.layer(&body, 40, 20), (0, 0), &c.lib)
            .unwrap()
            .is_empty()
    );
    check.discard();
    assert_eq!(
        check
            .check(&c.layer(&body, 40, 20), (0, 0), &c.lib)
            .unwrap()
            .len(),
        1
    );
    check.commit();
    assert!(
        check
            .check(&c.layer(&body, 40, 20), (0, 0), &c.lib)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        check
            .check(&c.layer(&body, 41, 20), (0, 0), &c.lib)
            .unwrap()
            .len(),
        1
    );
    let bad = doc(40, 20, "<foreignObject/>");
    for _ in 0..2 {
        assert_scene(
            &check
                .check(&c.layer(&bad, 40, 20), (0, 0), &c.lib)
                .unwrap_err(),
            "foreignObject",
        );
    }
}

/// Oxtrope's own test font with a `wght`, an `ital` and a `slnt` axis
/// (`src/fonts/testdata/make-slnt-axis.py`).
const ITAL_SLNT_AXES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/fonts/testdata/ital-slnt-axes.ttf"
);

/// `oblique` on a face with both an `ital` and a `slnt` axis writes `'slnt' -14` in the pre-pass
/// (not `usvg`'s own slant); `italic` on it stays `'ital' 1`; the three instances draw differently.
#[test]
fn oblique_on_a_face_with_ital_and_slnt_axes_writes_slnt_minus_14() {
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Both", std::path::Path::new(ITAL_SLNT_AXES), "100 900")
        .unwrap();
    let c = Ctx {
        lib: reg.library(),
        warnings: FontWarnings::default(),
        images: no_images(),
    };
    for (style, want) in [
        ("oblique", "'wght' 400, 'slnt' -14"),
        ("italic", "'wght' 400, 'ital' 1"),
        ("normal", "'wght' 400"),
    ] {
        let text = prepared(
            &c,
            &format!(r#"<text font-family="'BF Both'" font-style="{style}">H</text>"#),
        );
        assert!(
            text.contains(&format!(r#"font-variation-settings="{want}""#)),
            "{style}: {text}"
        );
    }
    let cache = RasterCache::new(ALIGN).unwrap();
    let draw = |style: &str| {
        let body = format!(
            r#"<text x="2" y="22" font-family="'BF Both'" font-size="20" font-style="{style}">HaH</text>"#
        );
        c.raster(&cache, &doc(140, 30, &body), 140, 30)
            .pixels()
            .to_vec()
    };
    let (oblique, italic, normal) = (draw("oblique"), draw("italic"), draw("normal"));
    assert_ne!(oblique, normal);
    assert_ne!(oblique, italic);
    assert_ne!(italic, normal);
}

/// The drawn text of every `<text>` of a document as the rasterizer lays it out (pre-pass, then
/// `usvg`): per glyph, its text and the first family name of the face it is drawn from.
fn drawn_glyphs(c: &Ctx, svg: &str, size: (u32, u32)) -> Vec<(String, String)> {
    drawn_glyph_ids(c, svg, size)
        .into_iter()
        .map(|(text, family, ..)| (text, family))
        .collect()
}

/// [`drawn_glyphs`] with each glyph's id in its face and the byte in its chunk where its cluster
/// starts.
fn drawn_glyph_ids(c: &Ctx, svg: &str, (w, h): (u32, u32)) -> Vec<(String, String, u32, usize)> {
    fn walk(group: &usvg::Group, out: &mut Vec<usvg::Text>) {
        for node in group.children() {
            match node {
                usvg::Node::Text(t) => out.push((**t).clone()),
                usvg::Node::Group(g) => walk(g, out),
                _ => {}
            }
        }
    }
    let prepared = super::svg::prepare(
        svg,
        "L",
        &no_images(),
        &c.lib,
        super::svg::Kind::Layer((w, h)),
        ErrorContext::default(),
    )
    .unwrap();
    let tree = super::svg::parse(
        &prepared,
        "L",
        (w, h),
        &c.lib,
        &HashMap::new(),
        ErrorContext::default(),
    )
    .unwrap();
    let mut texts = Vec::new();
    walk(tree.root(), &mut texts);
    let db = c.lib.database();
    texts
        .iter()
        .flat_map(|t| t.layouted().iter().flat_map(|s| s.positioned_glyphs.iter()))
        .map(|g| {
            let id = c.lib.id(g.font.0).expect("a face of the library");
            let family = db
                .face(id)
                .and_then(|f| f.families.first().cloned())
                .map(|(n, _)| n);
            (
                g.text.clone(),
                family.unwrap_or_default(),
                g.id.0,
                g.cluster_byte(),
            )
        })
        .collect()
}

/// Oxtrope's own canvas metrics test font (`src/fonts/testdata/make-metrics.py`).
const METRICS: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/fonts/testdata/metrics.ttf"
);

/// An SVG `<text>` whose letter spacing makes a cluster's advance negative draws every glyph (the
/// patched `usvg` no longer drops the cluster). `ab` in "BF Metrics" at 10px with -10px spacing:
/// `a` 600 - 50 (`kern`) units at 0.01 px per unit, then -10: -4.5, so `b` starts 4.5 px left of
/// `a`; SVG 2 anchors the chunk by the extent of its advances (x -4.5..0.5 from `a`'s origin), so
/// with `text-anchor` start at x 20 `a` lies at 24.5 and `b` at 20: the layer is the two glyphs
/// drawn apart there, pixel for pixel. With an underline, a span whose advances sum below zero
/// (-12px: -6.5 + 5 = -1.5) still draws its underline, over the extent it covers.
#[test]
fn negative_letter_spacing_in_svg_draws_both_glyphs() {
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Metrics", std::path::Path::new(METRICS), "400")
        .unwrap();
    let c = Ctx {
        lib: reg.library(),
        warnings: FontWarnings::default(),
        images: no_images(),
    };
    let text = |x: &str, spacing: &str, body: &str| {
        format!(
            r#"<text x="{x}" y="30" font-family="'BF Metrics'" font-size="10"{spacing}>{body}</text>"#
        )
    };
    let spaced = doc(40, 40, &text("20", r#" letter-spacing="-10""#, "ab"));
    let glyphs: Vec<(String, u32, usize)> = drawn_glyph_ids(&c, &spaced, (40, 40))
        .into_iter()
        .map(|(t, _, id, byte)| (t, id, byte))
        .collect();
    assert_eq!(glyphs, [("a".into(), 2, 0), ("b".into(), 3, 1)]);
    let cache = RasterCache::new(ALIGN).unwrap();
    let apart = doc(
        40,
        40,
        &format!("{}{}", text("24.5", "", "a"), text("20", "", "b")),
    );
    assert_eq!(
        c.raster(&cache, &spaced, 40, 40).pixels(),
        c.raster(&cache, &apart, 40, 40).pixels(),
        "both glyphs at their spaced origins"
    );
    // At -12px: `a` -6.5 at 26.5 (the extent -6.5..0 anchored at 20), `b` at 20. The underline of
    // the span, whose advances sum to -1.5 px, covers the pen's extent, x 20..26.5; between the
    // glyphs' ink (`b`: x 19.7..24; `a`: x 27..32) only it inks columns 25 and 26.
    let ink = |decoration: &str| {
        let svg = doc(
            40,
            40,
            &format!(
                r#"<text x="20" y="30" font-family="'BF Metrics'" font-size="10" letter-spacing="-12"{decoration}>ab</text>"#
            ),
        );
        let r = c.raster(&cache, &svg, 40, 40);
        [25, 26].map(|x| (0..40).any(|y| px(&r, x, y)[3] > 0))
    };
    assert_eq!(ink(""), [false, false], "no glyph ink there");
    assert_eq!(
        ink(r#" text-decoration="underline""#),
        [true, true],
        "the underline over its extent"
    );
    // The underline runs from the pen's least to its greatest offset, not over the net advance:
    // `aoa` at -10px moves the pen by -4 (`a` 6 - 10), -3 (`o` 7 - 10) and +6 (the last `a`,
    // unspaced), offsets 0, -4, -7, -1, so the extent is -7..0, anchored at x 20: the pen starts
    // at 27 and the underline covers x 20..27 (the net advance, 26..27, would ink one column).
    // From the baseline (y 30) down only the underline (on the baseline: the font's `post`
    // underline position is 0) inks: no glyph of `aoa` descends.
    let svg = doc(
        40,
        40,
        r#"<text x="20" y="30" font-family="'BF Metrics'" font-size="10" letter-spacing="-10" text-decoration="underline">aoa</text>"#,
    );
    let r = c.raster(&cache, &svg, 40, 40);
    let below: Vec<u32> = (0..40)
        .filter(|x| (30..40).any(|y| px(&r, *x, y)[3] > 0))
        .collect();
    assert_eq!(
        below,
        (20..27).collect::<Vec<_>>(),
        "the underline over x 20..27"
    );
}

/// Font fallback per grapheme cluster (the patched `usvg`): a line with one character the first
/// face lacks draws that character from the fallback face and every other character from the first
/// face. Arial Rounded MT Bold has no `ż`; Helvetica (the fallback list) has every letter of the
/// line, and unpatched `usvg` drew the whole line in Helvetica. Also through a `<tspan>`, a second
/// family of the chain, edge spaces and a `<use>` copy; and clusters: an emoji with VS16 or a skin
/// tone and a keycap draw whole from Apple Color Emoji, a base with a combining mark the first face
/// lacks draws whole from the face that has both.
#[cfg(target_os = "macos")]
#[test]
fn a_line_with_one_fallback_character_keeps_the_first_face_for_the_others() {
    let c = Ctx::new();
    let rounded = "Arial Rounded MT Bold";
    let faces = |body: &str| drawn_glyphs(&c, &doc(400, 100, body), (400, 100));
    let expect = |text: &str, fallback: &[char]| -> Vec<(String, String)> {
        text.chars()
            .map(|ch| {
                let family = if fallback.contains(&ch) {
                    "Helvetica"
                } else {
                    rounded
                };
                (ch.to_string(), family.to_owned())
            })
            .collect()
    };
    assert_eq!(
        faces(
            r#"<text x="2" y="40" font-family="'Arial Rounded MT Bold'" font-size="20">aż</text>"#
        ),
        expect("aż", &['ż'])
    );
    assert_eq!(
        faces(
            r#"<text x="2" y="40" font-family="'Arial Rounded MT Bold'" font-size="20" xml:space="preserve">Kto późno, żółw</text>"#
        ),
        expect("Kto późno, żółw", &['ź', 'ż', 'ł'])
    );
    // A tspan of the same chain, and another text node next to it.
    assert_eq!(
        faces(
            r#"<text x="2" y="40" font-family="'Arial Rounded MT Bold'" font-size="20">ab<tspan fill="red">cż</tspan>d</text>"#
        ),
        expect("abcżd", &['ż'])
    );
    // Default xml:space: leading and trailing spaces are dropped as without the split.
    assert_eq!(
        faces(
            r#"<text x="2" y="40" font-family="'Arial Rounded MT Bold'" font-size="20">  a ż  </text>"#
        ),
        expect("a ż", &['ż'])
    );
    // A family later in the chain draws what the first lacks; the fallback list only what both lack.
    assert_eq!(
        faces(r#"<text x="2" y="40" font-family="'Arial Rounded MT Bold', Georgia" font-size="20">aż</text>"#)
            .into_iter()
            .map(|(_, f)| f)
            .collect::<Vec<_>>(),
        [rounded, "Georgia"]
    );
    // Drawn through a `<use>` whose context sets the family.
    assert_eq!(
        faces(
            r##"<defs><text id="t" x="2" y="40" font-size="20">aż</text></defs><use href="#t" font-family="'Arial Rounded MT Bold'"/>"##
        ),
        expect("aż", &['ż'])
    );
    let cluster = |family: &str, text: &str| {
        faces(&format!(
            r#"<text x="2" y="40" font-family="{family}" font-size="20">{text}</text>"#
        ))
    };
    let pairs = |v: &[(&str, &str)]| -> Vec<(String, String)> {
        v.iter()
            .map(|(t, f)| ((*t).to_owned(), (*f).to_owned()))
            .collect()
    };
    let emoji = "Apple Color Emoji";
    assert_eq!(
        cluster("Helvetica", "a😀&#xFE0F;b"),
        pairs(&[
            ("a", "Helvetica"),
            ("😀\u{FE0F}", emoji),
            ("b", "Helvetica")
        ])
    );
    for family in ["Helvetica", "Georgia", "'Arial Rounded MT Bold'"] {
        let drawn = cluster(family, "a👍🏽b");
        assert_eq!(drawn[1], ("👍🏽".to_owned(), emoji.to_owned()), "{family}");
        assert_eq!(drawn.len(), 3, "{family}");
    }
    assert_eq!(
        cluster("Helvetica", "1&#xFE0F;&#x20E3;"),
        pairs(&[("1\u{FE0F}\u{20E3}", emoji)])
    );
    // A combining mark Arial Rounded MT Bold lacks: its base comes from Helvetica too.
    assert_eq!(
        cluster("'Arial Rounded MT Bold'", "a&#x328;b"),
        pairs(&[("a\u{328}", "Helvetica"), ("b", rounded)])
    );
    let drawn = cluster("'Arial Rounded MT Bold'", "x&#x301;y");
    assert!(
        drawn[..drawn.len() - 1]
            .iter()
            .all(|(_, f)| f == "Helvetica"),
        "{drawn:?}"
    );
    assert_eq!(drawn.last(), Some(&("y".to_owned(), rounded.to_owned())));
}

/// A size change inside an Arabic word breaks shaping, and each piece is shaped with the rest of
/// its bidi run as context, so the word keeps its joining forms: the middle `ب` of `ببب` in a 30 px
/// `<tspan>` is the medial form, as in the word drawn at one size (Arial, a macOS system face with
/// OpenType `GSUB` joining; an AAT face such as Geeza Pro shapes its forms in `morx`, which takes
/// no context: `vendor/README.md` item 10).
#[cfg(target_os = "macos")]
#[test]
fn a_size_change_inside_an_arabic_word_keeps_its_joining_forms() {
    let c = Ctx::new();
    // Glyph ids in logical order.
    let ids = |body: &str| -> Vec<u32> {
        let mut glyphs = drawn_glyph_ids(
            &c,
            &doc(
                400,
                100,
                &format!(r#"<text x="10" y="60" font-size="20" font-family="Arial">{body}</text>"#),
            ),
            (400, 100),
        );
        glyphs.sort_by_key(|g| g.3);
        glyphs
            .into_iter()
            .map(|(_, family, id, _)| {
                assert_eq!(family, "Arial");
                id
            })
            .collect()
    };
    let word = ids("ببب");
    let alone = ids("ب");
    assert_eq!(word.len(), 3);
    // Initial, medial and final forms; the medial is not the isolated form (in Arial the final and
    // isolated forms of beh share a glyph, as do the medial and initial).
    assert_ne!(word[1], alone[0], "{word:?} vs {alone:?}");
    assert_eq!(ids(r#"ب<tspan font-size="30">ب</tspan>ب"#), word);
}

/// The patched `usvg` merges a `<tspan>` in another family block by block (`vendor/usvg.patch`):
/// a cluster with another glyph count in the span's font than in the text's (Times ligates `fi`,
/// Courier does not) is neither lost nor drawn twice, at the span's end and start alike; no
/// ligature crosses a font change (vendor/README.md, `usvg` item 10).
#[cfg(target_os = "macos")]
#[test]
fn a_tspan_in_another_family_keeps_every_glyph() {
    let c = Ctx::new();
    let faces = |body: &str| {
        drawn_glyphs(
            &c,
            &doc(
                400,
                100,
                &format!(r#"<g font-size="20" transform="translate(2 40)">{body}</g>"#),
            ),
            (400, 100),
        )
    };
    let pairs = |v: &[(&str, &str)]| -> Vec<(String, String)> {
        v.iter()
            .map(|(t, f)| ((*t).to_owned(), (*f).to_owned()))
            .collect()
    };
    assert_eq!(
        faces(r#"<text font-family="Times">fi</text>"#),
        pairs(&[("fi", "Times")])
    );
    assert_eq!(
        faces(r#"<text font-family="Times">a<tspan font-family="Courier">fi</tspan>b</text>"#),
        pairs(&[
            ("a", "Times"),
            ("f", "Courier"),
            ("i", "Courier"),
            ("b", "Times")
        ])
    );
    // The ligature at the span's end: `f` in the span, `i` after it.
    assert_eq!(
        faces(r#"<text font-family="Times">a<tspan font-family="Courier">f</tspan>ib</text>"#),
        pairs(&[
            ("a", "Times"),
            ("f", "Courier"),
            ("i", "Times"),
            ("b", "Times")
        ])
    );
    // At the span's start: shaping breaks at the font change (`usvg` patch item 10), so Times forms
    // no ligature with the Courier `i`: each is drawn once, in its own span's font.
    assert_eq!(
        faces(r#"<text font-family="Times">f<tspan font-family="Courier">ib</tspan></text>"#),
        pairs(&[("f", "Times"), ("i", "Courier"), ("b", "Courier")])
    );
    // An emoji with a skin tone in a span of another family: one cluster, from the fallback face.
    assert_eq!(
        faces(r#"<text font-family="Helvetica">a<tspan font-family="Georgia">👍🏽</tspan>b</text>"#),
        pairs(&[
            ("a", "Helvetica"),
            ("👍🏽", "Apple Color Emoji"),
            ("b", "Helvetica")
        ])
    );
}

/// Fallback runs in right-to-left text keep the text's order (`vendor/usvg.patch`: a run takes its
/// glyphs from the whole text shaped with the fallback face): two adjacent emoji between Hebrew
/// or Arabic letters are drawn right to left, as the letters (glyphs in visual order, left first).
#[cfg(target_os = "macos")]
#[test]
fn fallback_runs_in_right_to_left_text_keep_its_order() {
    let c = Ctx::new();
    let faces = |body: &str| -> Vec<String> {
        drawn_glyphs(
            &c,
            &doc(
                400,
                100,
                &format!(r#"<text x="2" y="40" font-size="20" font-family="Arial">{body}</text>"#),
            ),
            (400, 100),
        )
        .into_iter()
        .map(|(t, _)| t)
        .collect()
    };
    assert_eq!(faces("אב😀😐גד"), ["ד", "ג", "😐", "😀", "ב", "א"]);
    assert_eq!(
        faces("مرحبا😀😐عالم"),
        ["م", "ل", "ا", "ع", "😐", "😀", "ا", "ب", "ح", "ر", "م"]
    );
}

// The native backend's conic paint server `<conicGradient>`, drawn by the patched `usvg`/`resvg`
// with `tiny-skia`'s sweep gradient.

/// A `size`² document filled by a conic gradient of id `bf2d-0` with `attrs` and `stops`.
fn conic(size: u32, attrs: &str, stops: &str) -> String {
    doc(
        size,
        size,
        &format!(
            r##"<conicGradient id="bf2d-0" {attrs}>{stops}</conicGradient><rect width="{size}" height="{size}" fill="url(#bf2d-0)"/>"##
        ),
    )
}

/// The conic offset at pixel center `(x, y)`: the clockwise angle (y down) from the direction
/// `angle` degrees clockwise from straight up around `(cx, cy)`, over a turn.
fn conic_offset(x: u32, y: u32, cx: f64, cy: f64, angle: f64) -> f64 {
    let (dx, dy) = (f64::from(x) + 0.5 - cx, f64::from(y) + 0.5 - cy);
    // Clockwise from up: atan2(dx, -dy).
    let from_up = dx.atan2(-dy).to_degrees();
    (from_up - angle).rem_euclid(360.0) / 360.0
}

#[test]
fn a_conic_gradient_runs_clockwise_from_its_angle_over_a_turn() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let stops =
        r#"<stop offset="0" stop-color="rgb(0,0,0)"/><stop offset="1" stop-color="rgb(255,0,0)"/>"#;
    for (angle, attrs) in [
        (0.0, r#"gradientUnits="userSpaceOnUse" cx="20" cy="16""#),
        (
            30.0,
            r#"gradientUnits="userSpaceOnUse" cx="20" cy="16" gradientTransform="rotate(30 20 16)""#,
        ),
        (
            -135.0,
            r#"gradientUnits="userSpaceOnUse" cx="20" cy="16" gradientTransform="rotate(-135 20 16)""#,
        ),
    ] {
        let r = c.raster(&cache, &conic(40, attrs, stops), 40, 40);
        let mut worst = 0.0f64;
        for y in 0..40 {
            for x in 0..40 {
                let t = conic_offset(x, y, 20.0, 16.0, angle);
                // Off the seam (where 0 meets 1) and the center.
                let (dx, dy) = (f64::from(x) + 0.5 - 20.0, f64::from(y) + 0.5 - 16.0);
                if !(0.01..=0.99).contains(&t) || dx.hypot(dy) < 3.0 {
                    continue;
                }
                let p = px(&r, x, y);
                assert_eq!((p[1], p[2], p[3]), (0, 0, 255), "({x}, {y})");
                worst = worst.max((f64::from(p[0]) - 255.0 * t).abs());
            }
        }
        // `tiny-skia`'s atan polynomial and 8-bit rounding.
        assert!(worst <= 1.5, "angle {angle}: largest difference {worst}");
    }
}

#[test]
fn a_conic_gradient_interpolates_straight_colors_and_pads_outside_its_stops() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    // Opaque red at 0.25 to transparent blue at 0.75: between them straight sRGB components and
    // alpha interpolate, then premultiply; before 0.25 red, after 0.75 transparent.
    let stops = r#"<stop offset="0.25" stop-color="rgb(255,0,0)"/><stop offset="0.75" stop-color="rgb(0,0,255)" stop-opacity="0"/>"#;
    let r = c.raster(
        &cache,
        &conic(
            40,
            r#"gradientUnits="userSpaceOnUse" cx="20" cy="20""#,
            stops,
        ),
        40,
        40,
    );
    let mut worst = 0.0f64;
    for y in 0..40 {
        for x in 0..40 {
            let t = conic_offset(x, y, 20.0, 20.0, 0.0);
            let (dx, dy) = (f64::from(x) + 0.5 - 20.0, f64::from(y) + 0.5 - 20.0);
            if !(0.01..=0.99).contains(&t) || dx.hypot(dy) < 3.0 {
                continue;
            }
            let f = ((t - 0.25) / 0.5).clamp(0.0, 1.0);
            let a = 1.0 - f;
            let want = [(1.0 - f) * a, 0.0, f * a, a].map(|v| v * 255.0);
            let p = px(&r, x, y);
            for (got, want) in p.iter().zip(want) {
                worst = worst.max((f64::from(*got) - want).abs());
            }
        }
    }
    assert!(worst <= 1.5, "largest difference {worst}");
    // Premultiplied interpolation would give red at half alpha halfway (offset 0.5, straight down
    // at 180°): straight gives a purple there.
    let mid = px(&r, 20, 35);
    assert!(
        mid[0].abs_diff(mid[2]) <= 4 && mid[0] >= 56 && mid[3].abs_diff(128) <= 4,
        "{mid:?}"
    );
}

#[test]
fn a_conic_gradient_in_bounding_box_units_turns_around_the_box_center() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    // The default units: `cx`/`cy` 50% of the filled shape's box (here 40 × 20 at (0, 10)).
    let body = r##"<conicGradient id="bf2d-0"><stop offset="0" stop-color="rgb(0,0,0)"/><stop offset="1" stop-color="rgb(255,0,0)"/></conicGradient><rect y="10" width="40" height="20" fill="url(#bf2d-0)"/>"##;
    let r = c.raster(&cache, &doc(40, 40, body), 40, 40);
    // Straight right of the center is a quarter turn, below it half, left three quarters.
    for (x, y, t) in [(36, 19, 0.25), (19, 28, 0.5), (3, 19, 0.75)] {
        let p = px(&r, x, y);
        assert!(
            (f64::from(p[0]) - 255.0 * t).abs() <= 8.0,
            "({x}, {y}): {p:?}"
        );
    }
}

#[test]
fn a_conic_gradient_is_the_backends_own_paint_server_not_a_scene_element() {
    let c = Ctx::new();
    // Only the native backend writes it, with one of its own ids (`bf2d-<n>`, a prefix scenes may
    // not use); with another id or none it is a scene's element and refused as unsupported.
    for (body, path) in [
        (
            r#"<conicGradient id="c"/>"#,
            "Scene > Svg[0] > conicGradient#c",
        ),
        (r#"<conicGradient/>"#, "Scene > Svg[0] > conicGradient[0]"),
    ] {
        let e = c.error(&doc(40, 20, body));
        assert_scene(&e, "<conicGradient> is not supported by the rasterizer");
        assert_scene(&e, &format!("at {path}"));
    }
    let cache = RasterCache::new(ALIGN).unwrap();
    let r = c.raster(
        &cache,
        &conic(
            8,
            r#"gradientUnits="userSpaceOnUse" cx="4" cy="4""#,
            r#"<stop offset="0" stop-color="rgb(0,255,0)"/>"#,
        ),
        8,
        8,
    );
    // One stop paints its color.
    assert_eq!(px(&r, 1, 6), [0, 255, 0, 255]);
}

// The conic's start and end angles and its spread (vendor/README.md, `usvg` item 8), and COLRv1
// sweep glyphs drawn with it.

/// How a value `t` outside [0, 1] maps back into it: pad, repeat or reflect.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Spread {
    Pad,
    Repeat,
    Reflect,
}

impl Spread {
    fn apply(self, t: f64) -> f64 {
        match self {
            Spread::Pad => t.clamp(0.0, 1.0),
            Spread::Repeat => t.rem_euclid(1.0),
            Spread::Reflect => {
                let m = t.rem_euclid(2.0);
                if m > 1.0 { 2.0 - m } else { m }
            }
        }
    }
}

/// The premultiplied value (0–255) of straight stops `(offset, [r, g, b, a])` at `t`, with pad
/// outside the stops (the stops' own interval; `t` is already mapped by the spread).
fn stops_value(stops: &[(f64, [f64; 4])], t: f64) -> [f64; 4] {
    let straight = if t <= stops[0].0 {
        stops[0].1
    } else if t >= stops[stops.len() - 1].0 {
        stops[stops.len() - 1].1
    } else {
        let i = stops.windows(2).position(|w| t < w[1].0).unwrap();
        let (a, b) = (stops[i], stops[i + 1]);
        let f = (t - a.0) / (b.0 - a.0);
        std::array::from_fn(|k| a.1[k] + (b.1[k] - a.1[k]) * f)
    };
    let a = straight[3];
    [straight[0] * a, straight[1] * a, straight[2] * a, a].map(|v| v * 255.0)
}

/// Checks every pixel of `r` in `region` against `expected(x, y)`: pixels within `skip_r` px of
/// `center` are left out, and so are those where `expected` jumps within 1.2 px around the center
/// (a seam or a spread boundary; `slope` is the largest change per degree of a smooth stretch).
/// Returns the largest difference.
#[allow(clippy::too_many_arguments)]
fn check_angular(
    r: &RasterRef,
    region: (u32, u32, u32, u32),
    center: (f64, f64),
    skip_r: f64,
    slope: f64,
    expected: &dyn Fn(f64, f64) -> [f64; 4],
    what: &str,
) -> f64 {
    let (x0, y0, x1, y1) = region;
    let mut worst = 0.0f64;
    let mut checked = 0;
    for y in y0..y1 {
        for x in x0..x1 {
            let (fx, fy) = (f64::from(x) + 0.5, f64::from(y) + 0.5);
            let (dx, dy) = (fx - center.0, fy - center.1);
            let d = dx.hypot(dy);
            if d < skip_r {
                continue;
            }
            // The values 1.2 px either way along the circle through the pixel.
            let a = dy.atan2(dx);
            let da = 1.2 / d;
            let at = |a: f64| expected(center.0 + d * a.cos(), center.1 + d * a.sin());
            let (lo, hi) = (at(a - da), at(a + da));
            let jump = (0..4).map(|k| (hi[k] - lo[k]).abs()).fold(0.0, f64::max);
            if jump > 2.0 * da.to_degrees() * slope * 1.05 + 1.0 {
                continue;
            }
            let want = expected(fx, fy);
            let got = px(r, x, y);
            for k in 0..4 {
                worst = worst.max((f64::from(got[k]) - want[k]).abs());
            }
            checked += 1;
        }
    }
    assert!(checked > 500, "{what}: only {checked} pixels checked");
    worst
}

/// The straight colors of the conic and sweep tests.
const RED: [f64; 4] = [1.0, 0.0, 0.0, 1.0];
const GREEN: [f64; 4] = [0.0, 1.0, 0.0, 1.0];
const BLUE: [f64; 4] = [0.0, 0.0, 1.0, 1.0];

#[test]
fn a_conic_gradient_maps_its_start_and_end_angles_with_each_spread() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let stops = r#"<stop offset="0" stop-color="rgb(255,0,0)"/><stop offset="1" stop-color="rgb(0,0,255)"/>"#;
    let line = [(0.0, RED), (1.0, BLUE)];
    // (start, end, spread): partial sweeps, a start above the end, past a turn, and the cases
    // `tiny-skia` would draw as a full turn from 0° (a sweep from 0°, one turn from elsewhere).
    let cases = [
        (45.0, 135.0, Spread::Pad),
        (45.0, 135.0, Spread::Repeat),
        (45.0, 135.0, Spread::Reflect),
        (135.0, 45.0, Spread::Pad),
        (135.0, 45.0, Spread::Repeat),
        (300.0, 420.0, Spread::Pad),
        (-60.0, 30.0, Spread::Reflect),
        (0.0, 90.0, Spread::Pad),
        (0.0, 90.0, Spread::Repeat),
        (90.0, 450.0, Spread::Pad),
        (-90.0, 270.0, Spread::Repeat),
    ];
    for (start, end, spread) in cases {
        let name = match spread {
            Spread::Pad => "pad",
            Spread::Repeat => "repeat",
            Spread::Reflect => "reflect",
        };
        let attrs = format!(
            r#"gradientUnits="userSpaceOnUse" cx="30" cy="28" startAngle="{start}" endAngle="{end}" spreadMethod="{name}""#
        );
        let r = c.raster(&cache, &conic(60, &attrs, stops), 60, 60);
        let expected = |x: f64, y: f64| {
            // Clockwise (y down) from straight up, one turn [0°, 360°).
            let a = (x - 30.0).atan2(28.0 - y).to_degrees().rem_euclid(360.0);
            stops_value(&line, spread.apply((a - start) / (end - start)))
        };
        let slope = 255.0 / f64::abs(end - start);
        let what = format!("{start}..{end} {name}");
        let worst = check_angular(
            &r,
            (0, 0, 60, 60),
            (30.0, 28.0),
            3.0,
            slope,
            &expected,
            &what,
        );
        // `tiny-skia`'s atan polynomial and 8-bit rounding.
        assert!(worst <= 1.5, "{what}: largest difference {worst}");
    }
}

#[test]
fn a_conic_gradient_with_equal_angles_pads_or_paints_nothing() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let stops = r#"<stop offset="0" stop-color="rgb(255,0,0)"/><stop offset="1" stop-color="rgb(0,0,255)"/>"#;
    let draw = |attrs: &str| {
        let body = format!(
            r##"<rect width="40" height="40" fill="rgb(0,255,0)"/><conicGradient id="bf2d-0" gradientUnits="userSpaceOnUse" cx="20" cy="20" {attrs}>{stops}</conicGradient><rect width="40" height="40" fill="url(#bf2d-0)"/>"##
        );
        c.raster(&cache, &doc(40, 40, &body), 40, 40)
    };
    // Pad: the first stop's color before the angle (90°, 3 o'clock), the last stop's from it.
    let r = draw(r#"startAngle="90" endAngle="90""#);
    assert_eq!(px(&r, 30, 8), [255, 0, 0, 255], "before");
    assert_eq!(px(&r, 30, 32), [0, 0, 255, 255], "after");
    assert_eq!(px(&r, 8, 8), [0, 0, 255, 255], "after");
    // At 0° every angle is at or after it; at 360° every angle is before it.
    assert_eq!(
        px(&draw(r#"startAngle="0" endAngle="0""#), 30, 8),
        [0, 0, 255, 255]
    );
    assert_eq!(
        px(&draw(r#"startAngle="360" endAngle="360""#), 8, 8),
        [255, 0, 0, 255]
    );
    // Reflect and repeat paint nothing: the green below shows.
    for spread in ["reflect", "repeat"] {
        let r = draw(&format!(
            r#"startAngle="90" endAngle="90" spreadMethod="{spread}""#
        ));
        assert_eq!(px(&r, 30, 8), [0, 255, 0, 255], "{spread}");
    }
}

#[test]
fn a_conic_gradient_with_its_default_angles_is_a_full_turn() {
    let c = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let stops = r#"<stop offset="0.25" stop-color="rgb(255,0,0)"/><stop offset="0.75" stop-color="rgb(0,0,255)" stop-opacity="0"/>"#;
    let base =
        r#"gradientUnits="userSpaceOnUse" cx="20" cy="16" gradientTransform="rotate(30 20 16)""#;
    let draw = |attrs: &str| {
        c.raster(&cache, &conic(40, attrs, stops), 40, 40)
            .pixels()
            .to_vec()
    };
    let full = draw(base);
    assert_eq!(
        full,
        draw(&format!(r#"{base} startAngle="0" endAngle="360""#))
    );
    // A full turn from 0° reads no spread: every angle is within the stops' offsets.
    assert_eq!(full, draw(&format!(r#"{base} spreadMethod="repeat""#)));
}

/// Oxtrope's own COLRv1 test font (`src/fonts/testdata/make-sweep.py`): each glyph a square of
/// 1000 units filled by one sweep paint centered at (500, 500).
const SWEEP_FONT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/fonts/testdata/sweep.ttf");

/// One sweep glyph of `make-sweep.py` (`SWEEPS`, kept in step): its character, spread, start and
/// end angles (the font's: counter-clockwise degrees from +x, y up), straight stops and whether
/// its paint is mirrored in x about the center.
struct SweepGlyph {
    ch: char,
    spread: Spread,
    start: f64,
    end: f64,
    stops: &'static [(f64, [f64; 4])],
    mirrored: bool,
}

const RED_BLUE: &[(f64, [f64; 4])] = &[(0.0, RED), (1.0, BLUE)];

const SWEEP_GLYPHS: [SweepGlyph; 7] = [
    SweepGlyph {
        ch: 'a',
        spread: Spread::Pad,
        start: 45.0,
        end: 135.0,
        stops: RED_BLUE,
        mirrored: false,
    },
    SweepGlyph {
        ch: 'b',
        spread: Spread::Repeat,
        start: 45.0,
        end: 135.0,
        stops: RED_BLUE,
        mirrored: false,
    },
    SweepGlyph {
        ch: 'c',
        spread: Spread::Reflect,
        start: 45.0,
        end: 135.0,
        stops: RED_BLUE,
        mirrored: false,
    },
    SweepGlyph {
        ch: 'd',
        spread: Spread::Pad,
        start: 135.0,
        end: 45.0,
        stops: RED_BLUE,
        mirrored: false,
    },
    SweepGlyph {
        ch: 'e',
        spread: Spread::Repeat,
        start: 0.0,
        end: 180.0,
        stops: &[(0.25, RED), (0.5, GREEN), (0.75, BLUE)],
        mirrored: false,
    },
    SweepGlyph {
        ch: 'f',
        spread: Spread::Pad,
        start: 300.0,
        end: 420.0,
        stops: &[(0.0, RED), (1.0, [0.0, 0.0, 1.0, 0.0])],
        mirrored: false,
    },
    SweepGlyph {
        ch: 'g',
        spread: Spread::Pad,
        start: 45.0,
        end: 135.0,
        stops: RED_BLUE,
        mirrored: true,
    },
];

/// An angle as the font stores it: F2DOT14 with the sweep's bias, `(value + 1) · 180°`.
fn f2dot14_angle(degrees: f64) -> f64 {
    ((degrees / 180.0 - 1.0) * 16384.0).round() / 16384.0 * 180.0 + 180.0
}

impl SweepGlyph {
    /// Oxtrope's value at font point `(fx, fy)` (y up), per the COLRv1 sweep rule: the angle
    /// counter-clockwise from +x, one turn [0°, 360°); offset 0 at the start angle and 1 at the
    /// end, whichever is larger; the spread over the stops' own interval.
    fn value(&self, fx: f64, fy: f64) -> [f64; 4] {
        let fx = if self.mirrored { 1000.0 - fx } else { fx };
        let a = (fy - 500.0)
            .atan2(fx - 500.0)
            .to_degrees()
            .rem_euclid(360.0);
        let (start, end) = (f2dot14_angle(self.start), f2dot14_angle(self.end));
        let t = (a - start) / (end - start);
        let (first, last) = (self.stops[0].0, self.stops[self.stops.len() - 1].0);
        let u = first + self.spread.apply((t - first) / (last - first)) * (last - first);
        stops_value(self.stops, u)
    }
}

/// COLRv1 sweeps: every glyph of the test font drawn by the rasterizer (an SVG `<text>`, the path
/// of `Text` too) against Oxtrope's value at every pixel.
#[test]
fn a_colrv1_sweep_glyph_draws_its_angles_and_spread() {
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Sweep", std::path::Path::new(SWEEP_FONT), "400")
        .unwrap();
    let c = Ctx {
        lib: reg.library(),
        warnings: FontWarnings::default(),
        images: no_images(),
    };
    let cache = RasterCache::new(ALIGN).unwrap();
    // 100 px per em: the square spans x 10..110 and y 10..110 (baseline 110), 10 units per px.
    for g in &SWEEP_GLYPHS {
        let body = format!(
            r#"<text x="10" y="110" font-family="'BF Sweep'" font-size="100">{}</text>"#,
            g.ch
        );
        let r = c.raster(&cache, &doc(120, 120, &body), 120, 120);
        let expected = |x: f64, y: f64| g.value((x - 10.0) * 10.0, (110.0 - y) * 10.0);
        let slope = 255.0 * (g.stops.len() as f64 - 1.0)
            / f64::abs(g.end - g.start)
            / (g.stops[g.stops.len() - 1].0 - g.stops[0].0);
        let what = format!("glyph {}", g.ch);
        // Inside the square less 2 px (its anti-aliased edge).
        let worst = check_angular(
            &r,
            (12, 12, 108, 108),
            (60.0, 60.0),
            6.0,
            slope,
            &expected,
            &what,
        );
        assert!(worst <= 2.0, "{what}: largest difference {worst}");
    }
}

/// An SVG image as an `SvgImage::Document`.
fn svg_image(label: &str, text: &str, images: HashMap<String, SvgImage>) -> SvgImage {
    SvgImage::Document(Arc::new(oxtrope_core::SvgDocument::new(
        text.as_bytes().into(),
        images,
        label.to_owned(),
    )))
}

/// The intrinsic size of an SVG image, Oxtrope's rule (`svg::intrinsic_size`): both absolute
/// lengths; one of them and the `viewBox` ratio; the `viewBox` size; else no size.
#[test]
fn an_svg_images_intrinsic_size_is_its_absolute_size_or_its_view_box() {
    let size = |root: &str| {
        super::svg_image_size(
            format!(r#"<svg xmlns="http://www.w3.org/2000/svg" {root}/>"#).as_bytes(),
        )
    };
    assert_eq!(size(r#"width="20" height="10""#), Ok((20.0, 10.0)));
    assert_eq!(size(r#"width="1in" height="72pt""#), Ok((96.0, 96.0)));
    assert_eq!(size(r#"width="2.54cm" height="6pc""#), Ok((96.0, 96.0)));
    assert_eq!(size(r#"width="40" viewBox="0 0 2 1""#), Ok((40.0, 20.0)));
    assert_eq!(size(r#"height="40" viewBox="0 0 2 1""#), Ok((80.0, 40.0)));
    assert_eq!(
        size(r#"width="50%" height="2em" viewBox="5 5 30 15""#),
        Ok((30.0, 15.0))
    );
    assert_eq!(size(r#"viewBox="0 0 30 15""#), Ok((30.0, 15.0)));
    for root in [
        r#""#,
        r#"width="20""#,
        r#"width="100%" height="100%""#,
        r#"viewBox="0 0 0 10""#,
    ] {
        let e = size(root).unwrap_err();
        assert!(e.contains("has no size"), "{root}: {e}");
    }
    assert!(
        size(r#"width="0" height="10""#)
            .unwrap_err()
            .contains("finite number > 0")
    );
    assert!(
        super::svg_image_size(b"<svg/>")
            .unwrap_err()
            .contains("SVG namespace")
    );
    let entity = br#"<!DOCTYPE svg [<!ENTITY e "x">]><svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>"#;
    assert!(
        super::svg_image_size(entity)
            .unwrap_err()
            .contains("<!ENTITY>")
    );
    let dtd = br#"<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg" width="3" height="2"/>"#;
    assert_eq!(super::svg_image_size(dtd), Ok((3.0, 2.0)));
}

/// The two halves of a 2 × 1 `viewBox`, red and blue, with green past the viewBox on both sides
/// (clipped by the image's viewport) and the file's own markup: a `<style>` rule, a `style`
/// attribute, editor metadata in another namespace.
const HALVES: &str = r#"<?xml version="1.0"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:ed="urn:editor" viewBox="0 0 2 1">
  <style>.b { fill: rgb(0, 0, 255) }</style>
  <ed:view ed:zoom="3"><ed:page/></ed:view>
  <rect x="-1" width="4" height="1" fill="rgb(0,255,0)"/>
  <rect width="1" height="1" style="fill: rgb(255, 0, 0)"/>
  <rect class="b" x="1" width="1" height="1"/>
</svg>"#;

/// An SVG `<image href>` that is an SVG image draws its document as vectors where the `<image>`
/// lands: sharp at the layer's px (no resampled raster), its `preserveAspectRatio` applied, clipped
/// to its viewport, with the file's own `<style>`.
#[test]
fn an_svg_image_href_draws_the_document_as_vectors_clipped_to_its_viewport() {
    let mut c = Ctx::new();
    c.images.insert(
        "asset://halves.svg".into(),
        svg_image("halves.svg", HALVES, HashMap::new()),
    );
    let cache = RasterCache::new(ALIGN).unwrap();
    // 200 × 100 px for an intrinsic 2 × 1: every px is one colour, the edge at x = 100 exact.
    let r = c.raster(
        &cache,
        &doc(
            200,
            100,
            r#"<image href="asset://halves.svg" width="200" height="100"/>"#,
        ),
        200,
        100,
    );
    for (x, want) in [
        (0, [255, 0, 0, 255]),
        (99, [255, 0, 0, 255]),
        (100, [0, 0, 255, 255]),
        (199, [0, 0, 255, 255]),
    ] {
        assert_eq!(px(&r, x, 50), want, "x {x}");
    }
    // `meet` into a square: the image is 200 × 100 centred, the green past its viewBox clipped.
    let r = c.raster(
        &cache,
        &doc(
            200,
            200,
            r#"<image href="asset://halves.svg" width="200" height="200"/>"#,
        ),
        200,
        200,
    );
    assert_eq!(px(&r, 10, 10), [0, 0, 0, 0]);
    assert_eq!(px(&r, 10, 100), [255, 0, 0, 255]);
    assert_eq!(px(&r, 190, 190), [0, 0, 0, 0]);
    // Into a wide box: the green past the viewBox (x −1..0 and 2..3) would land beside the image.
    let r = c.raster(
        &cache,
        &doc(
            400,
            100,
            r#"<image href="asset://halves.svg" width="400" height="100"/>"#,
        ),
        400,
        100,
    );
    assert_eq!(
        [
            px(&r, 50, 50),
            px(&r, 150, 50),
            px(&r, 250, 50),
            px(&r, 350, 50)
        ],
        [[0; 4], [255, 0, 0, 255], [0, 0, 255, 255], [0; 4]]
    );
    // `slice` and an `<image>` without a size: the intrinsic 2 × 1 px.
    let r = c.raster(
        &cache,
        &doc(4, 2, r#"<image href="asset://halves.svg"/>"#),
        4,
        2,
    );
    assert_eq!(
        [px(&r, 0, 0), px(&r, 1, 0), px(&r, 2, 0)],
        [[255, 0, 0, 255], [0, 0, 255, 255], [0, 0, 0, 0]]
    );
}

/// The shared SVG image size cases (testdata/svg-image-rules.json, also run by the DOM backend):
/// each document's intrinsic size, or the reason it has none.
#[test]
fn the_shared_svg_image_size_cases_hold() {
    let rules: serde_json::Value =
        serde_json::from_str(include_str!("../../testdata/svg-image-rules.json")).unwrap();
    for case in rules["size"].as_array().unwrap() {
        let svg = case["svg"].as_str().unwrap();
        let got = super::svg_image_size(svg.as_bytes());
        match case.get("size") {
            Some(size) => {
                let want = (size[0].as_f64().unwrap(), size[1].as_f64().unwrap());
                let (w, h) = got.unwrap_or_else(|e| panic!("{svg}: {e}"));
                assert!(
                    (w - want.0).abs() < 1e-9 && (h - want.1).abs() < 1e-9,
                    "{svg}: {w} × {h}"
                );
            }
            None => assert_eq!(
                got,
                Err(case["error"].as_str().unwrap().to_owned()),
                "{svg}"
            ),
        }
    }
}

/// An SVG image file's `<image>` references are read with the file's own options: a DTD without
/// entities still names its sources; an entity declaration names none (refused when drawn).
#[test]
fn an_svg_image_files_references_are_read_with_its_dtd() {
    let with_dtd = br#"<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="asset://img/a.png" width="4" height="4"/></svg>"#;
    assert_eq!(super::image_hrefs(with_dtd), ["asset://img/a.png"]);
    let entity = br#"<!DOCTYPE svg [<!ENTITY e "x">]><svg xmlns="http://www.w3.org/2000/svg"><image href="asset://a.png"/></svg>"#;
    assert!(super::image_hrefs(entity).is_empty());
}

/// An SVG image's own `<image>` sources resolve as a layer document's (an `SvgImage::Document`
/// holds them); the rules that stay code 1 name the `<image>` path.
#[test]
fn an_svg_image_keeps_the_layer_rules_with_its_own_path() {
    let cache = RasterCache::new(ALIGN).unwrap();
    let file = |body: &str| {
        format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2">{body}</svg>"#)
    };
    let inner = HashMap::from([(
        "asset://g.png".to_owned(),
        SvgImage::Pixels(image(1, 1, &[0, 255, 0, 255])),
    )]);
    let mut c = Ctx::new();
    c.images.insert(
        "asset://a.svg".into(),
        svg_image(
            "a.svg",
            &file(r#"<image href="asset://g.png" width="2" height="2"/>"#),
            inner,
        ),
    );
    let r = c.raster(&cache, &doc(2, 2, r#"<image href="asset://a.svg"/>"#), 2, 2);
    assert_eq!(px(&r, 1, 1), [0, 255, 0, 255]);
    for (body, needle) in [
        (
            "<foreignObject/>",
            "<foreignObject> is not supported (no HTML in a frame), at Scene > Svg[0] > image \"b.svg\" > foreignObject[0]",
        ),
        (
            r#"<image href="asset://missing.png"/>"#,
            "has no resolved image, at Scene > Svg[0] > image \"b.svg\" > image[0]",
        ),
        (
            r#"<use href="other.svg#x"/>"#,
            "refers outside the layer document",
        ),
        (
            r#"<rect id="bf2d-r-x"/>"#,
            "the prefix bf2d-r- is the rasterizer's own",
        ),
    ] {
        let mut c = Ctx::new();
        c.images.insert(
            "asset://b.svg".into(),
            svg_image("b.svg", &file(body), HashMap::new()),
        );
        let e = cache
            .rasterize(
                &c.layer(&doc(2, 2, r#"<image href="asset://b.svg"/>"#), 2, 2),
                &c.fonts(),
            )
            .unwrap_err();
        assert_scene(&e, needle);
    }
    let mut c = Ctx::new();
    c.images.insert(
        "asset://c.svg".into(),
        svg_image(
            "c.svg",
            r#"<svg xmlns="http://www.w3.org/2000/svg"/>"#,
            HashMap::new(),
        ),
    );
    let e = cache
        .rasterize(
            &c.layer(&doc(2, 2, r#"<image href="asset://c.svg"/>"#), 2, 2),
            &c.fonts(),
        )
        .unwrap_err();
    assert_scene(
        &e,
        "SVG image at Scene > Svg[0] > image \"c.svg\": has no size",
    );
}

/// An SVG image as a `Sprite` source is drawn at the size `submit_packet` asks for, scaled per axis
/// from its intrinsic size, as straight RGBA8.
#[test]
fn an_svg_image_rasterizes_at_the_asked_size_as_straight_rgba() {
    let SvgImage::Document(doc) = svg_image(
        "s.svg",
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1"><rect width="1" height="1" fill="rgb(255,0,0)"/><rect x="1" width="1" height="1" fill="rgb(0,0,255)" fill-opacity="0.5"/></svg>"#,
        HashMap::new(),
    ) else {
        unreachable!()
    };
    let (px, issues) = super::rasterize_svg_image(
        &doc,
        (40, 10),
        [0.0, 0.0, 1.0, 1.0],
        (0, 0),
        "Scene > Sprite[0]",
        &fonts(),
        ErrorContext::default(),
    )
    .unwrap();
    assert!(issues.is_empty());
    assert_eq!((px.width, px.height), (40, 10));
    let PixelData::Rgba8(rgba) = &px.data;
    let at = |x: usize, y: usize| &rgba[(y * 40 + x) * 4..(y * 40 + x) * 4 + 4];
    assert_eq!(at(0, 0), [255, 0, 0, 255]);
    assert_eq!(at(19, 9), [255, 0, 0, 255]);
    assert_eq!(at(20, 0), [0, 0, 255, 128]);
    assert_eq!(at(39, 9), [0, 0, 255, 128]);
    // A region: the right half (blue) only, at the same density.
    let (half, _) = super::rasterize_svg_image(
        &doc,
        (20, 10),
        [0.5, 0.0, 1.0, 1.0],
        (0, 0),
        "S",
        &fonts(),
        ErrorContext::default(),
    )
    .unwrap();
    let PixelData::Rgba8(rgba) = &half.data;
    assert!(
        rgba.as_chunks::<4>()
            .0
            .iter()
            .all(|p| *p == [0, 0, 255, 128])
    );
    let e = super::rasterize_svg_image(
        &doc,
        (0, 10),
        [0.0, 0.0, 1.0, 1.0],
        (0, 0),
        "S",
        &fonts(),
        ErrorContext::default(),
    )
    .unwrap_err();
    assert_eq!(e.code(), "OX_INTERNAL");
}

/// Sparse large SVG layers crop their raster buffer to the painted bounding box and preserve exact
/// pixel positions through `origin()` and `layer_width()`/`layer_height()`.
#[test]
fn sparse_large_svg_crops_to_painted_bounds() {
    let ctx = Ctx::new();
    let cache = RasterCache::new(ALIGN).unwrap();
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect x="200" y="300" width="32" height="24" fill="red"/></svg>"#;
    let r = ctx.raster(&cache, svg, 512, 512);
    assert_eq!((r.layer_width(), r.layer_height()), (512, 512));
    assert!(
        r.width() < 64 && r.height() < 64,
        "cropped: {}x{}",
        r.width(),
        r.height()
    );
    let (ox, oy) = r.origin();
    assert!(ox > 0 && oy > 0, "origin: ({ox}, {oy})");
    // The red rect is at (200..232, 300..324) in layer coordinates.
    assert_eq!(px(&r, 210 - ox, 310 - oy), [255, 0, 0, 255]);
    assert_eq!(px(&r, 0, 0), [0, 0, 0, 0]);
    // An off-canvas shape produces no raster at all.
    let off = r#"<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect x="600" y="600" width="32" height="24" fill="red"/></svg>"#;
    assert!(
        cache
            .rasterize(&ctx.layer(off, 512, 512), &ctx.fonts())
            .unwrap()
            .raster
            .is_none()
    );
}

/// The cost of an SVG image as a `Sprite` source, release build: `cargo test --release -p
/// oxtrope-compositor -- --ignored svg_image_cost --nocapture`.
#[test]
#[allow(clippy::print_stdout)] // the timing is the output
#[ignore = "a timing, run by hand"]
fn svg_image_cost() {
    let SvgImage::Document(doc) = svg_image("halves.svg", HALVES, HashMap::new()) else {
        unreachable!()
    };
    let lib = fonts();
    for size in [(256, 128), (1920, 960), (3840, 1920)] {
        let mut best = f64::MAX;
        for _ in 0..5 {
            let t = std::time::Instant::now();
            let out = super::rasterize_svg_image(
                &doc,
                size,
                [0.0, 0.0, 1.0, 1.0],
                (0, 0),
                "S",
                &lib,
                ErrorContext::default(),
            )
            .unwrap();
            best = best.min(t.elapsed().as_secs_f64());
            std::hint::black_box(out);
        }
        println!("{size:?}: {:.2} ms", best * 1e3);
    }
}

/// `draw` on a thread with the stack of the raster pool; a document that takes over three
/// minutes (a second or two in a release build) fails the test instead of hanging it.
fn on_a_raster_thread<T: Send + 'static>(draw: impl FnOnce() -> T + Send + 'static) -> T {
    let (done, result) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .stack_size(super::STACK_SIZE)
        .spawn(move || done.send(draw()))
        .unwrap();
    result
        .recv_timeout(std::time::Duration::from_secs(180))
        .expect("the document is drawn or refused in time")
}

/// `body` drawn as an `Svg` layer and as an SVG image: the refusal of each, if any.
fn drawn_both_ways(body: &str) -> [Option<PipelineError>; 2] {
    let svg = doc(40, 20, body);
    on_a_raster_thread(move || {
        let c = Ctx::new();
        let cache = RasterCache::new(ALIGN).unwrap();
        let layer = cache.rasterize(&c.layer(&svg, 40, 20), &c.fonts()).err();
        let file = SvgDocument::new(svg.into_bytes().into(), no_images(), "a.svg".to_owned());
        let image = super::rasterize_svg_image(
            &file,
            (40, 20),
            [0.0, 0.0, 1.0, 1.0],
            (40, 20),
            "Sprite[0]",
            &c.lib,
            ErrorContext::default(),
        );
        [layer, image.err()]
    })
}

/// `n` groups, each of two uses of the one before; the first holds `leaf`.
fn doubling(n: usize, leaf: &str) -> String {
    let mut body = format!(r#"<g id="g0">{leaf}</g>"#);
    for i in 1..=n {
        let use_ = format!(r##"<use href="#g{}"/>"##, i - 1);
        body.push_str(&format!(r#"<g id="g{i}">{use_}{use_}</g>"#));
    }
    body
}

/// A few KB of `<use>` can stand for 2^40 elements: the document is refused before anything follows
/// its references, whether or not they draw text.
#[test]
fn uses_that_multiply_are_refused_in_time_linear_in_the_document() {
    for leaf in [r#"<rect width="4" height="4"/>"#, r#"<text y="9">a</text>"#] {
        for e in drawn_both_ways(&doubling(40, leaf)) {
            assert_scene(
                &e.expect("an error"),
                "its <use> references draw more than 1000000 elements, the limit",
            );
        }
        // Within the limit it draws.
        for e in drawn_both_ways(&doubling(6, leaf)) {
            assert!(e.is_none(), "{e:?}");
        }
    }
}

#[test]
fn nesting_over_the_limit_is_refused_before_anything_recurses() {
    let nested = |open: &str, close: &str, n: usize| {
        format!(
            r#"{}<rect width="4" height="4"/>{}"#,
            open.repeat(n),
            close.repeat(n)
        )
    };
    for (open, close) in [
        ("<g>", "</g>"),
        ("<svg>", "</svg>"),
        ("<defs>", "</defs>"),
        // Not read by `usvg`, but by the checks before it.
        ("<title>", "</title>"),
    ] {
        for n in [1023, 20_000] {
            for e in drawn_both_ways(&nested(open, close, n)) {
                assert_scene(
                    &e.expect("an error"),
                    "its elements nest more than 1024 deep, the limit",
                );
            }
        }
        // The root, 1022 and the `<rect>`.
        for e in drawn_both_ways(&nested(open, close, 1022)) {
            assert!(e.is_none(), "{open}: {e:?}");
        }
    }
    let spans = format!(
        "<text>{}a{}</text>",
        "<tspan>".repeat(1022),
        "</tspan>".repeat(1022)
    );
    for e in drawn_both_ways(&spans) {
        assert!(e.is_none(), "{e:?}");
    }
}

/// `n` uses, each of the next one in another font than in place, over a text: the first leads
/// through all of them before any other is read.
fn forward_chain(n: usize) -> String {
    let mut body = String::new();
    for i in (1..=n).rev() {
        body.push_str(&format!(
            r##"<use id="g{i}" href="#g{}" font-weight="{}"/>"##,
            i - 1,
            100 + i % 7
        ));
    }
    body + r#"<text id="g0" y="9">a</text>"#
}

/// Uses of uses are as deep as nested elements, two levels each.
#[test]
fn a_chain_of_uses_over_the_limit_is_refused() {
    for n in [512, 100_000] {
        for e in drawn_both_ways(&format!("<defs>{}</defs>", forward_chain(n))) {
            assert_scene(
                &e.expect("an error"),
                "its <use> references nest elements more than 1024 deep, the limit",
            );
        }
    }
    for e in drawn_both_ways(&format!("<defs>{}</defs>", forward_chain(100))) {
        assert!(e.is_none(), "{e:?}");
    }
}

/// A reference cycle has no size, but it lifts no limit: one in content that is not drawn leaves
/// the rest of the document measured, and a document that draws one is refused, naming it, with no
/// other `<use>` followed.
#[test]
fn a_reference_cycle_lifts_no_limit() {
    let own = r##"<use id="c" href="#c"/>"##;
    let undrawn = format!("<metadata>{own}</metadata>");
    let foreign = format!(r#"<x:a xmlns:x="urn:x">{own}</x:a>"#);
    let deep = "its <use> references nest elements more than 1024 deep, the limit";
    let cycle = r##"<use href="#c"> is in a reference cycle, at "##;
    for (extra, why) in [(undrawn.as_str(), deep), (&foreign, deep), (own, cycle)] {
        for body in [
            format!("{}{extra}", forward_chain(100_000)),
            format!("{extra}{}", forward_chain(100_000)),
        ] {
            for e in drawn_both_ways(&body) {
                assert_scene(&e.expect("an error"), why);
            }
        }
    }
    // The cycle alone, not drawn.
    let [l, f] = drawn_both_ways(&format!(r#"<rect width="4" height="4"/>{undrawn}"#));
    assert!(l.is_none() && f.is_none(), "{l:?} {f:?}");
    // Through descriptive content back to a drawn use, and inside it but referenced.
    for (body, at) in [
        (
            r##"<g id="g"><title><g id="t"><use href="#d"/></g></title></g><g id="d"><use id="y" href="#g"/></g>"##,
            "> use#y",
        ),
        (
            r##"<title><g id="t"><use id="in" href="#t"/></g></title><use href="#t"/>"##,
            "> use#in",
        ),
    ] {
        for e in drawn_both_ways(body) {
            let e = e.expect("an error");
            assert_scene(&e, "is in a reference cycle, at ");
            assert_scene(&e, at);
        }
    }
}

/// SVG images in SVG images, as many as may nest, together as deep as they may be: they fit the stack of
/// a thread that draws them, and a `Sprite`'s, drawn on the JS thread, gets one of that size.
#[test]
fn the_deepest_nested_svg_images_fit_the_stack() {
    let mut inner: Option<Arc<SvgDocument>> = None;
    for i in 0..16 {
        let (leaf, images) = match inner.take() {
            None => (r#"<rect width="9" height="9"/>"#, no_images()),
            Some(d) => (
                r#"<image href="i" width="9" height="9"/>"#,
                HashMap::from([("i".to_owned(), SvgImage::Document(d))]),
            ),
        };
        let body = format!("{}{leaf}{}", "<g>".repeat(60), "</g>".repeat(60));
        inner = Some(Arc::new(SvgDocument::new(
            doc(9, 9, &body).into_bytes().into(),
            images,
            format!("{i}.svg"),
        )));
    }
    let inner = inner.unwrap();
    let c = Ctx::new();
    let (pixels, _) = super::rasterize_svg_image(
        &inner,
        (9, 9),
        [0.0, 0.0, 1.0, 1.0],
        (9, 9),
        "Sprite[0]",
        &c.lib,
        ErrorContext::default(),
    )
    .unwrap();
    let PixelData::Rgba8(rgba) = &pixels.data;
    assert_eq!(rgba[4 * 40..4 * 41], [0, 0, 0, 255]);
    let images = HashMap::from([("i".to_owned(), SvgImage::Document(inner))]);
    let svg = doc(9, 9, r#"<image href="i" width="9" height="9"/>"#);
    let layer = |c: &Ctx| {
        super::SvgCheck::default()
            .check(&c.layer(&svg, 9, 9), (0, 0), &c.lib)
            .map(|_| ())
    };
    let c = Ctx { images, ..c };
    layer(&c).unwrap();
    let drawn = on_a_raster_thread(move || {
        let cache = RasterCache::new(ALIGN).unwrap();
        let svg = doc(9, 9, r#"<image href="i" width="9" height="9"/>"#);
        px(&c.raster(&cache, &svg, 9, 9), 4, 4)
    });
    assert_eq!(drawn, [0, 0, 0, 255]);
}

/// What a document with a resource of every kind is made of: `n` of `kind`, each drawing the one
/// before it `times` times, and a `<rect>` that draws the last one.
fn resources(kind: &str, n: usize, times: usize) -> String {
    let rect = |attrs: &str| format!(r#"<rect width="9" height="9" {attrs}/>"#);
    let used = |i: usize, times: usize| match (kind, i) {
        (_, 0) => rect(""),
        ("mask", _) => rect(&format!(r##"mask="url(#r{i})""##)).repeat(times),
        ("clipPath", _) => rect(&format!(r##"clip-path="url(#r{i})""##)).repeat(times),
        ("marker", _) => format!(r##"<path d="M1 1h4" marker-start="url(#r{i})"/>"##).repeat(times),
        ("pattern", _) => rect(&format!(r##"fill="url(#r{i})""##)).repeat(times),
        ("filter", _) => rect(&format!(r##"filter="url(#r{i})""##)).repeat(times),
        _ => unreachable!(),
    };
    let mut body = String::new();
    for i in 1..=n {
        let content = used(i - 1, times);
        body += &match kind {
            "marker" => format!(
                r#"<marker id="r{i}" markerWidth="9" markerHeight="9" overflow="visible">{content}</marker>"#
            ),
            "pattern" => {
                format!(r#"<pattern id="r{i}" width="1" height="1">{content}</pattern>"#)
            }
            "filter" => format!(
                r##"<g id="c{i}">{content}</g><filter id="r{i}"><feImage href="#c{i}"/></filter>"##
            ),
            _ => format!(r#"<{kind} id="r{i}">{content}</{kind}>"#),
        };
    }
    format!("<defs>{body}</defs>{}", used(n, 1))
}

const RESOURCES: [&str; 5] = ["mask", "clipPath", "marker", "pattern", "filter"];

/// References by `url(#…)` multiply as a `<use>` does: a few KB stand for 2^40 elements, refused
/// before anything is drawn.
#[test]
fn resources_that_multiply_are_refused() {
    for kind in RESOURCES {
        for e in drawn_both_ways(&resources(kind, 40, 2)) {
            assert_scene(
                &e.expect(kind),
                "with its references followed (url(#…), images) it draws more than 1000000 elements, the limit",
            );
        }
        for e in drawn_both_ways(&resources(kind, 4, 2)) {
            assert!(e.is_none(), "{kind}: {e:?}");
        }
    }
}

/// The shapes a renderer goes through to draw a group, every reference followed each time, but not
/// into an `feImage`.
fn shapes(group: &usvg::Group) -> u64 {
    fn clip(path: &usvg::ClipPath) -> u64 {
        shapes(path.root()) + path.clip_path().map_or(0, clip)
    }
    fn mask(m: &usvg::Mask) -> u64 {
        shapes(m.root()) + m.mask().map_or(0, mask)
    }
    let mut all = group.clip_path().map_or(0, clip) + group.mask().map_or(0, mask);
    let paint = |paint: &usvg::Paint| match paint {
        usvg::Paint::Pattern(pattern) => shapes(pattern.root()),
        _ => 0,
    };
    for node in group.children() {
        all += match node {
            usvg::Node::Group(g) => shapes(g),
            usvg::Node::Path(p) => {
                let fill = p.fill().map_or(0, |f| paint(f.paint()));
                1 + fill + p.stroke().map_or(0, |s| paint(s.paint()))
            }
            usvg::Node::Text(text) => shapes(text.flattened()),
            usvg::Node::Image(_) => 1,
        };
    }
    all
}

/// A text of many parts, or of many characters, takes a time that grows with their number, not with
/// its square: that would be minutes here.
#[test]
fn a_long_text_in_many_parts_is_laid_out_in_linear_time() {
    let long = |attrs: &str, content: &str| format!("<text y='9' {attrs}>{content}</text>");
    let parts = "<tspan fill='red' textLength='9'>ab</tspan>".repeat(16_000);
    let bodies = [
        long("", &parts),
        long("text-decoration='underline'", &parts),
        long(
            "letter-spacing='1' textLength='9' rotate='1 2'",
            &"ab ".repeat(20_000),
        ),
        // Two directions, and characters of a fallback font between others.
        long("text-decoration='underline'", &"a\u{5D0}".repeat(20_000)),
        long("", &"a\u{1F600}".repeat(20_000)),
    ];
    let start = std::time::Instant::now();
    on_a_raster_thread(move || {
        let c = Ctx::new();
        for body in bodies {
            counted_and_drawn(&c, &doc(40, 20, &body)).unwrap();
        }
    });
    assert!(start.elapsed().as_secs() < 60, "{:?}", start.elapsed());
}

/// What `svg` is counted as and the shapes its tree draws, or its refusal.
fn counted_and_drawn(c: &Ctx, svg: &str) -> Result<(u64, u64), PipelineError> {
    let prepared = super::prepared(&c.layer(svg, 40, 20), &c.lib)?;
    let ctx = ErrorContext::default();
    let tree = super::svg::parse(&prepared, "S", (40, 20), &c.lib, &HashMap::new(), ctx)?;
    Ok((tree.drawn().elements, shapes(tree.root())))
}

/// What a paint multiplies, one case at a time: over the limit by that alone, and counted as about
/// what is drawn. A pattern of 1000 circles is drawn again by everything it paints.
#[test]
fn what_a_paint_is_drawn_for_is_counted() {
    let c = Ctx::new();
    let pattern = format!(
        r#"<pattern id="p" width="1" height="1">{}</pattern>"#,
        r#"<circle r="1"/>"#.repeat(1000)
    );
    let rect = |fill: &str| format!(r#"<rect width="1" height="1" fill="{fill}"/>"#);
    type Case<'a> = (&'a str, usize, &'a dyn Fn(usize) -> String);
    let cases: [Case<'_>; 9] = [
        ("shapes", 1100, &|n| rect("url(#p)").repeat(n)),
        ("context-fill in a marker", 1100, &|n| {
            format!(
                r##"<marker id="m">{}</marker><path fill="url(#p)" marker-mid="url(#m)" d="M0 0h1{}"/>"##,
                rect("context-fill"),
                "v1".repeat(n)
            )
        }),
        ("context-stroke in a marker", 1100, &|n| {
            format!(
                r##"<marker id="m">{}</marker><path stroke="url(#p)" marker-end="url(#m)" d="M0 0h1v1"/>"##,
                rect("context-stroke").repeat(n)
            )
        }),
        ("context-fill in a use", 1100, &|n| {
            format!(
                r##"<defs><g id="g">{}</g></defs><use href="#g" fill="url(#p)"/>"##,
                rect("context-fill").repeat(n)
            )
        }),
        ("parts of a text", 1100, &|n| {
            format!(
                r#"<text fill="url(#p)">{}</text>"#,
                "<tspan>a</tspan>".repeat(n)
            )
        }),
        ("positions of a text", 1100, &|n| {
            format!(
                r#"<text stroke="url(#p)" y="{}">{}</text>"#,
                "9 ".repeat(n),
                "a".repeat(n)
            )
        }),
        ("three decorations of a text", 400, &|n| {
            format!(
                r#"<text fill="url(#p)" text-decoration="underline overline line-through">{}</text>"#,
                r#"<tspan fill="red">a</tspan>"#.repeat(n)
            )
        }),
        ("the decoration of a tspan", 1100, &|n| {
            format!(
                r#"<text><tspan fill="url(#p)" text-decoration="underline">{}</tspan></text>"#,
                r#"<tspan fill="red">a</tspan>"#.repeat(n)
            )
        }),
        ("decorations at positions", 400, &|n| {
            format!(
                r#"<text fill="url(#p)" text-decoration="underline overline line-through"><tspan fill="red" x="{}">{}</tspan></text>"#,
                "9 ".repeat(n),
                "a".repeat(n)
            )
        }),
    ];
    for (what, n, body) in cases {
        let of = |n: usize| counted_and_drawn(&c, &doc(40, 20, &(pattern.clone() + &body(n))));
        let e = of(n).expect_err(what);
        assert_scene(&e, "it draws more than 1000000 elements, the limit");
        let (counted, drawn) = of(20).expect(what);
        assert!(drawn > 20_000, "{what}: {drawn}");
        assert!(drawn <= counted, "{what}: {drawn} of {counted}");
        assert!(counted < 2 * drawn, "{what}: {drawn} of {counted}");
    }
    // A colour glyph ends the path of the characters before it.
    let emoji = |n: usize| {
        let text = format!(r#"<text fill="url(#p)">{}</text>"#, "a\u{1F600}".repeat(n));
        counted_and_drawn(&c, &doc(40, 20, &(pattern.clone() + &text)))
    };
    let e = emoji(1100).expect_err("an emoji a character");
    assert_scene(&e, "it draws more than 1000000 elements, the limit");
    assert!(emoji(20).is_ok());
}

/// A text without positions or colour glyphs is one path, whatever paints it.
#[test]
fn a_long_text_with_a_detailed_pattern_is_drawn() {
    let body = |circles: usize, text: &str| {
        format!(
            r#"<pattern id="p" width="9" height="9">{}</pattern><text y="9" text-decoration="underline" fill="url(#p)">{text}</text>"#,
            r#"<circle r="1"/>"#.repeat(circles)
        )
    };
    let headline = "A headline of forty-two characters, underl";
    for body in [body(6000, headline), body(600, &"lorem ip".repeat(219))] {
        for e in drawn_both_ways(&body) {
            assert!(e.is_none(), "{e:?}");
        }
    }
}

/// Random documents of every kind of reference, cycles included: what is counted before a document
/// is converted is never less than what its tree then draws.
#[test]
fn what_is_counted_covers_what_is_drawn() {
    let mut seed = 7u32;
    let mut random = move |n: u32| {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (seed >> 16) % n
    };
    let c = Ctx::new();
    let mut most = 0;
    for _ in 0..500 {
        let mut body = String::new();
        for id in 0..30 {
            // Mostly an earlier one: few cycles, long ways.
            let to = |random: &mut dyn FnMut(u32) -> u32| match random(40) {
                0 => random(30),
                _ => id.max(1) - 1 - random(id.clamp(1, 6)),
            };
            let attrs = |random: &mut dyn FnMut(u32) -> u32| {
                let mut out = String::new();
                for name in [
                    "fill",
                    "stroke",
                    "mask",
                    "clip-path",
                    "filter",
                    "marker-start",
                    "marker-mid",
                    "marker-end",
                ] {
                    if random(4) == 0 {
                        out += &format!(r##" {name}="url(#r{})""##, to(random));
                    } else if random(4) == 0 && matches!(name, "fill" | "stroke") {
                        out += &format!(r#" {name}="context-{name}""#);
                    }
                }
                out
            };
            let mut content = String::new();
            for _ in 0..1 + random(4) {
                let a = attrs(&mut random);
                content += &match random(5) {
                    0 => format!(r##"<use href="#r{}"{a}/>"##, to(&mut random)),
                    1 => format!(
                        r#"<text y="9"{a}>a<tspan text-decoration="underline">b</tspan></text>"#
                    ),
                    2 => format!(r#"<g{a}><rect width="9" height="9"/></g>"#),
                    _ => format!(r#"<path d="M1 1h4v4h4v4"{a}/>"#),
                };
            }
            let a = attrs(&mut random);
            body += &match random(7) {
                0 => format!(r#"<mask id="r{id}"{a}>{content}</mask>"#),
                1 => format!(r#"<clipPath id="r{id}"{a}>{content}</clipPath>"#),
                2 => format!(r#"<marker id="r{id}" overflow="visible">{content}</marker>"#),
                3 => format!(
                    r##"<pattern id="r{id}" width="1" height="1" href="#r{}">{content}</pattern>"##,
                    to(&mut random)
                ),
                4 => format!(
                    r##"<filter id="r{id}"><feImage href="#r{}"/></filter>"##,
                    to(&mut random)
                ),
                _ => format!(r#"<g id="r{id}"{a}>{content}</g>"#),
            };
        }
        let svg = doc(40, 20, &body);
        let layer = c.layer(&svg, 40, 20);
        let Ok(prepared) = super::prepared(&layer, &c.lib) else {
            continue; // A `<use>` cycle.
        };
        let ctx = ErrorContext::default();
        let images = HashMap::new();
        let tree = match super::svg::parse(&prepared, "S", (40, 20), &c.lib, &images, ctx) {
            Ok(tree) => tree,
            Err(e) => {
                // Too much is possible, too deep is not: a cycle was followed.
                assert_scene(&e, "it draws more than 1000000 elements, the limit");
                continue;
            }
        };
        let (drawn, counted) = (shapes(tree.root()), tree.drawn().elements);
        assert!(drawn <= counted, "{drawn} of {counted}: {svg}");
        most = most.max(drawn);
    }
    assert!(most > 100, "{most}");
}

#[test]
fn a_chain_of_resources_over_the_limit_is_refused() {
    for kind in RESOURCES {
        for n in [1100, if kind == "mask" { 100_000 } else { 5000 }] {
            for e in drawn_both_ways(&resources(kind, n, 1)) {
                assert_scene(
                    &e.expect(kind),
                    "its references (url(#…), images) nest elements more than 1024 deep, the limit",
                );
            }
        }
    }
}

/// The references of a resource to one of its own kind: a paint server's `href`, and the mask of a
/// mask and the clip path of a clip path.
#[test]
fn resources_that_continue_one_another_are_refused_past_the_limit() {
    for (open, close, reference, used) in [
        ("mask", "mask", "mask", "mask"),
        ("clipPath", "clipPath", "clip-path", "clip-path"),
        ("pattern", "pattern", "href", "fill"),
        ("linearGradient", "linearGradient", "href", "fill"),
        ("filter", "filter", "href", "filter"),
    ] {
        let chain = |n: usize| {
            let mut body = String::new();
            for i in 1..=n {
                let to = if reference == "href" {
                    format!("#r{}", i - 1)
                } else {
                    format!("url(#r{})", i - 1)
                };
                body += &format!(r#"<{open} id="r{i}" {reference}="{to}"/>"#);
            }
            format!(
                r##"{body}<rect width="9" height="9" {used}="url(#r{n})"/><{open} id="r0"></{close}>"##
            )
        };
        for e in drawn_both_ways(&chain(5000)) {
            assert_scene(
                &e.expect(open),
                "its references (url(#…), images) nest elements more than 1024 deep, the limit",
            );
        }
        for e in drawn_both_ways(&chain(500)) {
            assert!(e.is_none(), "{open}: {e:?}");
        }
    }
}

/// The largest chains that are drawn fit the stack: the main thread has 8 MiB and draws an SVG image
/// without images of its own, and checks a layer.
#[test]
fn the_deepest_chains_of_resources_fit_the_stack() {
    for kind in RESOURCES {
        let (mut fits, mut over) = (1, 1100);
        let c = Ctx::new();
        let refused = |n: usize| {
            let svg = doc(4, 4, &resources(kind, n, 1));
            let text = svg.clone();
            let lib = Arc::clone(&c.lib);
            std::thread::Builder::new()
                .stack_size(8 << 20)
                .spawn(move || {
                    let bytes = text.into_bytes().into();
                    let file = SvgDocument::new(bytes, no_images(), "a.svg".to_owned());
                    let ctx = ErrorContext::default();
                    let region = [0.0, 0.0, 1.0, 1.0];
                    super::rasterize_svg_image(&file, (4, 4), region, (4, 4), "S", &lib, ctx).err()
                })
                .unwrap()
                .join()
                .unwrap()
        };
        while over - fits > 1 {
            let n = (fits + over) / 2;
            match refused(n) {
                Some(e) => {
                    assert_scene(&e, "more than 1024 deep, the limit");
                    over = n;
                }
                None => fits = n,
            }
        }
        assert!(fits >= 300, "{kind}: {fits}");
    }
}

/// A `.svg` file may set the references by CSS: they count the same.
#[test]
fn resources_set_by_css_are_refused() {
    let mut body = String::new();
    let mut css = String::new();
    for i in 0..40 {
        body += &format!(r#"<mask id="r{i}"><rect class="c{i}"/><rect class="c{i}"/></mask>"#);
        if i > 0 {
            css += &format!(".c{i} {{ mask: url(#r{}) }}", i - 1);
        }
    }
    let body = format!(
        r##"<style>{css}</style>{body}<rect width="9" height="9" style="mask: url(#r39)"/>"##
    );
    let e = drawn_as_file(doc(40, 20, &body), no_images()).expect("an error");
    assert_scene(&e, "it draws more than 1000000 elements, the limit");
}

/// `svg` with `images` drawn as an SVG image: its refusal, if any.
fn drawn_as_file(svg: String, images: HashMap<String, SvgImage>) -> Option<PipelineError> {
    let file = SvgDocument::new(svg.into_bytes().into(), images, "a.svg".to_owned());
    on_a_raster_thread(move || {
        let lib = Ctx::new().lib;
        let ctx = ErrorContext::default();
        let region = [0.0, 0.0, 1.0, 1.0];
        super::rasterize_svg_image(&file, (40, 20), region, (40, 20), "S", &lib, ctx).err()
    })
}

/// SVG files that each show the next one several times, as many as may nest: each is parsed once,
/// and what they draw together is counted.
#[test]
fn svg_images_that_multiply_are_refused() {
    let nested = |levels: usize, times: usize| {
        let mut inner: Option<Arc<SvgDocument>> = None;
        for i in 0..levels {
            let (body, images) = match inner.take() {
                None => (r#"<rect width="9" height="9"/>"#.to_owned(), no_images()),
                Some(d) => (
                    r#"<image href="i" width="9" height="9"/>"#.repeat(times),
                    HashMap::from([("i".to_owned(), SvgImage::Document(d))]),
                ),
            };
            let bytes = doc(9, 9, &body).into_bytes().into();
            inner = Some(Arc::new(SvgDocument::new(
                bytes,
                images,
                format!("{i}.svg"),
            )));
        }
        let images = HashMap::from([("i".to_owned(), SvgImage::Document(inner.unwrap()))]);
        let svg = doc(40, 20, r#"<image href="i" width="9" height="9"/>"#);
        let c = Ctx {
            images: images.clone(),
            ..Ctx::new()
        };
        let layer = svg.clone();
        let layer = on_a_raster_thread(move || {
            let cache = RasterCache::new(ALIGN).unwrap();
            cache.rasterize(&c.layer(&layer, 40, 20), &c.fonts()).err()
        });
        [layer, drawn_as_file(svg, images)]
    };
    for e in nested(15, 3) {
        assert_scene(
            &e.expect("an error"),
            "it draws more than 1000000 elements, the limit",
        );
    }
    for e in nested(15, 1).into_iter().chain(nested(5, 3)) {
        assert!(e.is_none(), "{e:?}");
    }
}

/// Long values count as often as they are read, drawn again or inherited.
#[test]
fn data_read_many_times_is_refused() {
    let limit = "more than 128 MiB of attributes and text, the limit";
    let path = format!(r#"<path id="p" d="{}"/>"#, "M1 1h2v2z ".repeat(100_000));
    let family = "Aaaaaaa, ".repeat(100_000);
    let uses = r##"<use href="#p"/>"##;
    for body in [
        format!("<defs>{path}</defs>{}", uses.repeat(5000)),
        format!(
            r#"<g font-family="{family} serif">{}</g>"#,
            "<text>a</text>".repeat(1000)
        ),
        format!(
            r#"<text id="p">{}</text>{}"#,
            "a ".repeat(500),
            uses.repeat(200_000)
        ),
        // In a marker, drawn at each of 1000 vertices.
        format!(
            r##"<marker id="m">{path}</marker><path d="M0 0{}" marker-mid="url(#m)"/>"##,
            "h1".repeat(1000)
        ),
        // The path of a text, in a clip path too.
        format!(
            r##"{path}<clipPath id="c"><text>{}</text></clipPath><g clip-path="url(#c)"/>"##,
            r##"<textPath href="#p">a</textPath>"##.repeat(1000)
        ),
        // Each character with a position walks it again.
        format!(
            r##"{path}<text><textPath href="#p"><tspan x="{}">{}</tspan></textPath></text>"##,
            "1 ".repeat(1000),
            "a".repeat(1000)
        ),
        // Dashes and font names, for each character with a position.
        format!(
            r#"<g stroke="red" stroke-dasharray="{}"><text x="{}">{}</text></g>"#,
            "1 ".repeat(100_000),
            "1 ".repeat(1000),
            "a".repeat(1000)
        ),
        format!(
            r#"<g font-family="{family} serif"><text y="{}">{}</text></g>"#,
            "1 ".repeat(1000),
            "a".repeat(1000)
        ),
        // A character takes far more memory than its byte.
        format!(
            r#"<text id="p">{}</text>{}"#,
            "a".repeat(1000),
            uses.repeat(10_000)
        ),
        // A line is shaped in every font it has.
        format!(
            "<text>{}</text>",
            r#"<tspan font-size="9">a</tspan>b"#.repeat(5000)
        ),
        // Every `tspan` around a part keeps its baseline shift.
        format!(
            "<text>{}{}{}</text>",
            r#"<tspan baseline-shift="10%">"#.repeat(500),
            "<tspan>a</tspan>".repeat(2000),
            "</tspan>".repeat(500)
        ),
    ] {
        for e in drawn_both_ways(&body) {
            assert_scene(&e.expect("an error"), limit);
        }
    }
    for body in [
        format!("<defs>{path}</defs>{}", uses.repeat(5)),
        // A page of text, a line of words in two weights, one of a colour a letter.
        format!("<text>{}</text>", "lorem ip".repeat(500)),
        format!(
            "<text>{}</text>",
            r#"lorem <tspan font-weight="700">ip</tspan>"#.repeat(200)
        ),
        format!(
            "<text>{}</text>",
            r#"<tspan fill="red">a</tspan>"#.repeat(2000)
        ),
    ] {
        for e in drawn_both_ways(&body) {
            assert!(e.is_none(), "{e:?}");
        }
    }
    // The values a CSS rule sets are the elements' own.
    let css = format!("<style>rect {{ font-family: {family} serif }}</style>");
    let body = css + &r#"<rect width="1" height="1"/>"#.repeat(20_000);
    let e = drawn_as_file(doc(40, 20, &body), no_images()).expect("an error");
    assert_scene(&e, limit);
}

/// What a `<use>` references is read whole each time, the nodes that draw nothing too.
#[test]
fn undrawn_nodes_stepped_over_too_often_are_refused() {
    let uses = |n: usize| r##"<use href="#q"/>"##.repeat(n);
    let rect = r#"<rect width="1" height="1"/>"#;
    let title = format!("<title>{}</title>", r#"<use href="q"/>"#.repeat(20_000));
    let comments = "<!---->".repeat(20_000);
    for undrawn in [&title, &comments] {
        let body = |n: usize| format!(r#"<g id="q">{undrawn}{rect}</g>{}"#, uses(n));
        for e in drawn_both_ways(&body(20_000)) {
            assert_scene(
                &e.expect("an error"),
                "its <use> references step over more than 50000000 nodes, the limit",
            );
        }
        // A drawing with much editor data, used a hundred times.
        for e in drawn_both_ways(&body(100)) {
            assert!(e.is_none(), "{e:?}");
        }
    }
}

const CSS_LIMIT: &str = "takes more than 1000000 steps, the limit";

/// `body` with a style sheet, as [`drawn_as_file`].
fn drawn_with_css(rules: &str, body: &str) -> Option<PipelineError> {
    let body = format!("<style>{rules}</style>{body}");
    drawn_as_file(doc(40, 20, &body), no_images())
}

/// The rules of a style sheet are matched with every element, each copy a `<use>` makes included.
#[test]
fn css_rules_matched_too_often_are_refused() {
    let rules = |n: usize| {
        (0..n)
            .map(|i| format!(".c{i}{{fill:red}}"))
            .collect::<String>()
    };
    let group = format!(
        r#"<g id="q">{}</g>"#,
        r#"<rect class="a" width="1" height="1"/>"#.repeat(100)
    );
    let uses = |n: usize| r##"<use href="#q"/>"##.repeat(n);
    let e = drawn_with_css(&rules(200), &format!("{group}{}", uses(100)));
    assert_scene(&e.expect("an error"), CSS_LIMIT);
    // As many of one alone.
    let e = drawn_with_css(&rules(200), &group);
    assert!(e.is_none(), "{e:?}");
    let e = drawn_with_css(&rules(2), &format!("{group}{}", uses(100)));
    assert!(e.is_none(), "{e:?}");
}

/// A few bytes of selector can try every combination of an element's ancestors.
#[test]
fn a_css_selector_that_tries_every_ancestor_is_refused() {
    let selector = format!("x {}rect{{fill:red}}", "g ".repeat(6));
    let rect = r#"<rect width="1" height="1"/>"#;
    let body = format!("{}{rect}{}", "<g>".repeat(60), "</g>".repeat(60));
    let e = drawn_with_css(&selector, &body).expect("an error");
    assert_scene(&e, CSS_LIMIT);
}

/// A style is read in a time that grows with its length, and its declarations are kept once for all
/// the selectors of a rule: each of these took minutes or gigabytes.
#[test]
fn long_styles_are_read_in_linear_time() {
    let rect = r#"<rect width="9" height="9"/>"#;
    let sheet = |css: &str| format!("<style>{css}</style>{rect}");
    for (what, body) in [
        (
            "a style attribute",
            format!(
                r#"<rect width="9" height="9" style="{}"/>"#,
                "fill:red;".repeat(100_000)
            ),
        ),
        ("rules", sheet(&".a{fill:red}".repeat(30_000))),
        (
            "numbers without a unit",
            sheet(&format!(".a{{x:{}}}", "1 ".repeat(100_000))),
        ),
        (
            "selectors",
            sheet(&format!(
                "{}.a{{{}}}",
                ".a,".repeat(50_000),
                "fill:red;".repeat(200)
            )),
        ),
        (
            "style elements",
            format!("{}{rect}", "<style>.a{fill:red}</style>".repeat(10_000)),
        ),
        (
            "text-decoration",
            format!(
                r#"{}<text text-decoration="{}">{}</text>{}"#,
                r#"<g text-decoration="none none none none none none">"#.repeat(500),
                "none ".repeat(20_000),
                "<tspan>a</tspan>".repeat(3000),
                "</g>".repeat(500)
            ),
        ),
        // Read once for the rule, not for each element it matches.
        (
            "the name of a declaration",
            format!(
                "<style>g{{{}:red}}</style>{}{rect}",
                "a".repeat(2_000_000),
                "<g/>".repeat(20_000)
            ),
        ),
        (
            "a font that is none",
            format!(
                "<style>g{{font:{}}}</style>{}{rect}",
                "normal ".repeat(100_000),
                "<g/>".repeat(20_000)
            ),
        ),
        // One step of a selector after another, as deep as the chain is long.
        (
            "siblings",
            format!(
                "<style>{}rect{{fill:red}}</style>{}{rect}",
                "g+".repeat(200_000),
                "<g/>".repeat(200_001)
            ),
        ),
    ] {
        let start = std::time::Instant::now();
        let e = drawn_as_file(doc(40, 20, &body), no_images());
        assert!(e.is_none(), "{what}: {e:?}");
        assert!(
            start.elapsed().as_secs() < 30,
            "{what}: {:?}",
            start.elapsed()
        );
    }
}

/// What the copies that `<use>` makes read counts, also what they do not keep, and so do long values
/// that every part of a text looks up around it.
#[test]
fn values_read_again_by_each_copy_or_part_are_refused() {
    let limit = "more than 128 MiB of attributes and text, the limit";
    let long = " ".repeat(300_000);
    let parts = "<tspan>a</tspan>".repeat(500);
    let names: String = (0..900).map(|i| format!(r#" name-{i:03}="""#)).collect();
    let file = |body: &str| drawn_as_file(doc(40, 20, body), no_images());
    let styled = format!(r#"<rect style="x:{}"/>"#, "a".repeat(40_000));
    let refused = [
        file(&(doubling(12, &styled) + r##"<use href="#g12"/>"##)),
        file(&(doubling(14, &format!("<rect{names}/>")) + r##"<use href="#g14"/>"##)),
        file(&format!(
            r#"<text><tspan baseline-shift="{long}10%">{parts}</tspan></text>"#
        )),
    ];
    for e in refused {
        assert_scene(&e.expect("an error"), limit);
    }
    // A text counts before its spaces are collapsed, which kept the memory of all of them.
    let spaces = " ".repeat(40_000);
    for body in [
        doubling(12, &format!("<text>{spaces}</text>")) + r##"<use href="#g12"/>"##,
        format!(
            r##"<text id="t">{spaces}</text><text>{}</text>"##,
            r##"<tref href="#t"/>"##.repeat(4000)
        ),
    ] {
        assert_scene(&file(&body).expect("an error"), limit);
    }
    // `inherit` looks for its value in every element around.
    let e = file(&format!(
        r#"{}<rect style="{}"/>{}"#,
        "<g>".repeat(500),
        "fill:inherit;".repeat(3000),
        "</g>".repeat(500)
    ));
    assert_scene(&e.expect("an error"), CSS_LIMIT);
}

/// Whether a `<use>` leads back to itself is looked for in all it refers to, for each `<use>` again:
/// the references in there, long ones here, are resolved once.
#[test]
fn references_below_a_target_are_resolved_once() {
    let long = "x".repeat(100_000);
    let undrawn = format!(r##"<metadata><use href="#{long}"/></metadata>"##).repeat(10);
    let body = format!(
        r##"<defs><g id="g">{undrawn}</g></defs>{}"##,
        r##"<use href="#g"/>"##.repeat(5000)
    );
    let start = std::time::Instant::now();
    let e = drawn_as_file(doc(40, 20, &body), no_images());
    assert!(e.is_none(), "{e:?}");
    assert!(start.elapsed().as_secs() < 30, "{:?}", start.elapsed());
}

/// The XML parser compares the attributes of an element with one another and copies the namespaces
/// in scope: both are bounded before it runs.
#[test]
fn too_many_attributes_or_namespaces_are_refused() {
    let attributes = |n: usize| -> String { (0..n).map(|i| format!(r#" a{i}="""#)).collect() };
    let prefixes = |n: usize| -> String { (0..n).map(|i| format!(" xmlns:a{i}='u'")).collect() };
    for (what, over, most) in [
        (
            "one of its elements has more than 1000 attributes, the limit",
            attributes(1001),
            attributes(1000),
        ),
        (
            "it declares more than 256 namespace prefixes, the limit",
            prefixes(257),
            prefixes(256),
        ),
    ] {
        for e in drawn_both_ways(&format!("<g{over}/>")) {
            assert_scene(&e.expect("an error"), what);
        }
        for e in drawn_both_ways(&format!("<g{most}/>")) {
            assert!(e.is_none(), "{e:?}");
        }
        // Nothing hides a tag: a literal of a DTD that opens a comment or a value.
        for literal in ["<!--", "<![CDATA[", "<?a", "<g a='"] {
            let svg = doc(40, 20, &format!("<g{over}/>"));
            let svg = format!(r#"<!DOCTYPE svg SYSTEM "{literal}">{svg}"#);
            let e = drawn_as_file(svg, no_images()).expect("an error");
            assert_scene(&e, what);
        }
        let bytes = doc(40, 20, &format!("<g{over}/>"));
        assert_eq!(
            super::svg::intrinsic_size(bytes.as_bytes()),
            Err(what.to_owned())
        );
    }
    // What looks like attributes in a text or a style sheet is none.
    let rules = r#"[a="1"]{fill:red}"#.repeat(1100);
    for text in [
        format!("<style>{rules}</style>"),
        format!("<style><![CDATA[{rules}]]></style>"),
        format!("<!--{rules}-->"),
        format!("<?a {rules}?>"),
    ] {
        let e = drawn_as_file(doc(40, 20, &text), no_images());
        assert!(e.is_none(), "{e:?}");
    }
    // Each in an element of its own.
    let nested = |n: usize| {
        let open: String = (0..n).map(|i| format!("<g xmlns:a{i}='u'>")).collect();
        open + &"</g>".repeat(n)
    };
    for e in drawn_both_ways(&nested(300)) {
        assert_scene(&e.expect("an error"), "256 namespace prefixes, the limit");
    }
}

/// What editors and exports write is far below those limits.
#[test]
fn the_markup_of_editors_is_drawn() {
    let prefixes: String = [
        "dc", "cc", "rdf", "svg", "sodipodi", "inkscape", "x", "i", "graph", "a", "sketch", "serif",
    ]
    .iter()
    .map(|p| format!(r#" xmlns:{p}="http://example.com/{p}""#))
    .collect();
    let page: String = (0..40)
        .map(|i| format!(r#" inkscape:setting-{i}="{i}""#))
        .collect();
    let classes: String = (0..200)
        .map(|i| format!(".st{i}, .cls-{i} {{ fill: #0{i:03x}f; stroke-width: .5px; stroke-miterlimit: 10; }}\n"))
        .collect();
    let path = |i: usize| {
        format!(
            r#"<path xmlns="http://www.w3.org/2000/svg" id="p{i}" class="st{}" style="fill:#f00;/* a=b */fill-opacity:1;stroke:none;-inkscape-font-specification:'Sans, Bold'" d="M0 0h1v1z" inkscape:label="a > b"/>"#,
            i % 200
        )
    };
    let paths: String = (0..1000).map(path).collect();
    let svg = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><!-- Generator: <none a="1"> --><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd?a=b"><svg xmlns="http://www.w3.org/2000/svg"{prefixes} width="40" height="20"><sodipodi:namedview id="base"{page}/><style type="text/css"><![CDATA[{classes}]]></style>{paths}</svg>"#
    );
    let e = drawn_as_file(svg, no_images());
    assert!(e.is_none(), "{e:?}");
}

/// Groups inside groups hold a layer each while they are drawn.
#[test]
fn nested_layers_over_the_memory_limit_are_refused() {
    let size = (3840, 2160);
    let nested = |effect: &str, n: usize| {
        let rect = r#"<rect width="3840" height="2160"/>"#;
        let defs = format!(
            r#"<mask id="m">{rect}</mask><filter id="f"><feGaussianBlur stdDeviation="2"/></filter>"#
        );
        let groups = format!("<g {effect}>").repeat(n);
        doc(
            3840,
            2160,
            &format!("{defs}{groups}{rect}{}", "</g>".repeat(n)),
        )
    };
    let refused = |svg: String| {
        on_a_raster_thread(move || {
            let c = Ctx::new();
            let layer = c.layer(&svg, size.0, size.1);
            let cache = RasterCache::new(ALIGN).unwrap();
            let drawn = cache.rasterize(&layer, &c.fonts()).err();
            let checked = super::SvgCheck::default()
                .check(&layer, (0, 0), &c.lib)
                .err();
            let bytes = svg.into_bytes().into();
            let file = SvgDocument::new(bytes, no_images(), "a.svg".to_owned());
            let (region, ctx) = ([0.0, 0.0, 1.0, 1.0], ErrorContext::default());
            let image =
                super::rasterize_svg_image(&file, size, region, size, "S", &c.lib, ctx).err();
            [drawn, checked, image]
        })
    };
    let c = Ctx::new();
    for effect in ["opacity='.9'", "mask='url(#m)'", "filter='url(#f)'"] {
        for e in refused(nested(effect, 1000)) {
            assert_scene(
                &e.expect(effect),
                "GiB at 3840x2160 px while they are drawn, over 4 GiB, the limit",
            );
        }
        // As many as a layered drawing has.
        let svg = nested(effect, 20);
        let checked =
            super::SvgCheck::default().check(&c.layer(&svg, size.0, size.1), (0, 0), &c.lib);
        assert!(checked.is_ok(), "{effect}: {checked:?}");
    }
}

/// A check without a raster knows the frame: filter regions reach as far as that lets them.
#[test]
fn a_check_measures_the_layers_in_the_frame_as_the_raster_does() {
    let (small, frame) = ((100, 100), (3840, 2160));
    let filter = r##"<filter id="f" x="-50" y="-50" width="101" height="101"><feGaussianBlur stdDeviation="2"/></filter>"##;
    let groups = r##"<g filter="url(#f)">"##.repeat(20);
    let rect = r#"<rect width="100" height="100"/>"#;
    let svg = doc(
        100,
        100,
        &format!("{filter}{groups}{rect}{}", "</g>".repeat(20)),
    );
    let c = Ctx::new();
    let layer = c.layer(&svg, small.0, small.1);
    let check = |frame| {
        super::SvgCheck::default()
            .check(&layer, frame, &c.lib)
            .err()
    };
    let cache = RasterCache::new(ALIGN).unwrap().for_frame(frame);
    for e in [cache.rasterize(&layer, &c.fonts()).err(), check(frame)] {
        assert_scene(&e.expect("an error"), "over 4 GiB, the limit");
    }
    assert!(check(small).is_none());
}

/// The copy of a drawing for another font leaves out the pixels of its images, which it does not
/// repeat: only what grows counts.
#[test]
fn a_photo_does_not_count_for_each_copy_of_its_text() {
    // What the pixels are does not matter, only how long their URL is.
    let href = format!("data:image/png;base64,{}", "A".repeat(6 << 20));
    let photo = SvgImage::Pixels(Arc::new(ImagePixels {
        width: 1,
        height: 1,
        data: PixelData::Rgba8(vec![255; 4]),
    }));
    let c = Ctx {
        images: HashMap::from([(href.clone(), photo)]),
        ..ital_axes_ctx()
    };
    let mut body = format!(
        r#"<defs><g id="a"><image href="{href}" width="40" height="20"/><text y="9" font-family="'BF Ital'">a</text></g></defs>"#
    );
    for i in 0..12 {
        body += &format!(r##"<use href="#a" font-weight="{}"/>"##, 101 + 50 * i);
    }
    let svg = doc(40, 20, &body);
    let copies = prepared(&c, &body).matches(r#"id="bf2d-r-copy-"#).count();
    assert_eq!(copies, 12);
    let cache = RasterCache::new(ALIGN).unwrap();
    cache.rasterize(&c.layer(&svg, 40, 20), &c.fonts()).unwrap();
}

/// What the pre-pass adds to a document is bounded: a large drawing with a text, used in many
/// fonts, and long axes inherited by many texts would grow it by their product.
#[test]
fn what_the_fonts_add_to_a_document_is_bounded() {
    let mut copies = format!(
        r#"<defs><g id="a"><path d="{}"/><text>a</text></g></defs>"#,
        "M0 0 ".repeat(100_000)
    );
    for i in 0..150 {
        copies.push_str(&format!(r##"<use href="#a" font-weight="{}"/>"##, 101 + i));
    }
    let axes = "'abcd' 1, ".repeat(50_000);
    let inherited = format!(
        r#"<g font-variation-settings="{axes}'abcd' 1">{}</g>"#,
        "<text>a</text>".repeat(200)
    );
    for body in [copies, inherited] {
        for e in drawn_both_ways(&body) {
            assert_scene(&e.expect("an error"), "over 64 MiB longer, the limit");
        }
    }
}

/// A long inherited `font-family` is read once for all the uses and texts under it, not once each.
#[test]
fn a_long_font_family_is_read_once() {
    let family = "Aaaaaaa, ".repeat(100_000);
    let uses = r##"<use href="#a"/>"##.repeat(3000);
    let body = format!(
        r#"<g font-family="{family} sans-serif"><rect id="a" width="4" height="4"/>{uses}</g>"#
    );
    let start = std::time::Instant::now();
    prepared(&ital_axes_ctx(), &body);
    let took = start.elapsed();
    assert!(took.as_secs() < 10, "{took:?}");
}

/// A panic on the thread that draws nested SVG images is code 6 with its own backtrace.
#[test]
fn a_panic_on_the_svg_thread_keeps_its_backtrace() {
    oxtrope_core::install_panic_hook();
    let e = super::with_stack(true, || -> Result<(), _> { panic!("in the drawing") }).unwrap_err();
    let PipelineError::Internal { msg, backtrace, .. } = e else {
        panic!("{e:?}");
    };
    assert_eq!(msg, "panic: in the drawing");
    let backtrace = backtrace.expect("a backtrace");
    assert!(
        backtrace.contains("a_panic_on_the_svg_thread"),
        "{backtrace}"
    );
}
