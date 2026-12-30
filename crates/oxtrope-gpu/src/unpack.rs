//! The pixel work of the WebGL2 uploads that GL has no notion of: pure Rust on byte slices, so it is tested
//! without a GPU. The binding (`macos::webgl`) calls GL with the tightly packed result of these functions,
//! with GL's unpack state set to tight rows for that call.
//!
//! - **`TexImageSource` uploads** (a `BareImage`, a canvas, an `ImageData`; WebGL 1.0 §5.14.8
//!   `texImage2D`, WebGL 2.0 §3.7.6 and §5.35): the source is straight-alpha RGBA8, top-down
//!   ([`SourcePixels`]). [`source_upload`] selects the region the `UNPACK_SKIP_*` parameters and the
//!   upload size give (in the source flipped as a whole when `UNPACK_FLIP_Y_WEBGL` is set),
//!   multiplies alpha in when `UNPACK_PREMULTIPLY_ALPHA_WEBGL` is set, and converts every pixel to the
//!   upload's `format`/`type` by the tables of WebGL 1.0 §5.14.8 and WebGL 2.0 §3.7.6.
//! - **`ArrayBufferView` uploads with `UNPACK_FLIP_Y_WEBGL` or `UNPACK_PREMULTIPLY_ALPHA_WEBGL`**
//!   (2D only: WebGL 2.0 §5.35 refuses them for 3D): [`view_upload`] reads the rows GL would read under
//!   the GLES unpack parameters (GLES 3.0 §3.7.2), reverses them and multiplies alpha in.
//!
//! Oxtrope's choices where the specs leave one: normalized values round to nearest, alpha is
//! multiplied in at the destination's precision, a region outside the source is
//! `INVALID_OPERATION`, and integer views are not premultiplied.

use std::borrow::Cow;

/// GL enums of the formats and types (values of the GLES 3.0 headers).
pub mod enums {
    pub const NO_ERROR: u32 = 0;
    pub const INVALID_ENUM: u32 = 0x0500;
    pub const INVALID_VALUE: u32 = 0x0501;
    pub const INVALID_OPERATION: u32 = 0x0502;

    pub const DEPTH_COMPONENT: u32 = 0x1902;
    pub const RED: u32 = 0x1903;
    pub const ALPHA: u32 = 0x1906;
    pub const RGB: u32 = 0x1907;
    pub const RGBA: u32 = 0x1908;
    pub const LUMINANCE: u32 = 0x1909;
    pub const LUMINANCE_ALPHA: u32 = 0x190A;
    pub const RG: u32 = 0x8227;
    pub const RG_INTEGER: u32 = 0x8228;
    pub const DEPTH_STENCIL: u32 = 0x84F9;
    pub const RED_INTEGER: u32 = 0x8D94;
    pub const RGB_INTEGER: u32 = 0x8D98;
    pub const RGBA_INTEGER: u32 = 0x8D99;

    pub const BYTE: u32 = 0x1400;
    pub const UNSIGNED_BYTE: u32 = 0x1401;
    pub const SHORT: u32 = 0x1402;
    pub const UNSIGNED_SHORT: u32 = 0x1403;
    pub const INT: u32 = 0x1404;
    pub const UNSIGNED_INT: u32 = 0x1405;
    pub const FLOAT: u32 = 0x1406;
    pub const HALF_FLOAT: u32 = 0x140B;
    pub const UNSIGNED_SHORT_4_4_4_4: u32 = 0x8033;
    pub const UNSIGNED_SHORT_5_5_5_1: u32 = 0x8034;
    pub const UNSIGNED_SHORT_5_6_5: u32 = 0x8363;
    pub const UNSIGNED_INT_2_10_10_10_REV: u32 = 0x8368;
    pub const UNSIGNED_INT_24_8: u32 = 0x84FA;
    pub const UNSIGNED_INT_10F_11F_11F_REV: u32 = 0x8C3B;
    pub const UNSIGNED_INT_5_9_9_9_REV: u32 = 0x8C3E;
    pub const FLOAT_32_UNSIGNED_INT_24_8_REV: u32 = 0x8DAD;

    pub const R8: u32 = 0x8229;
    pub const R16F: u32 = 0x822D;
    pub const R32F: u32 = 0x822E;
    pub const R8UI: u32 = 0x8232;
    pub const RG8: u32 = 0x822B;
    pub const RG16F: u32 = 0x822F;
    pub const RG32F: u32 = 0x8230;
    pub const RG8UI: u32 = 0x8238;
    pub const RGB8: u32 = 0x8051;
    pub const SRGB8: u32 = 0x8C41;
    pub const RGB565: u32 = 0x8D62;
    pub const R11F_G11F_B10F: u32 = 0x8C3A;
    pub const RGB9_E5: u32 = 0x8C3D;
    pub const RGB16F: u32 = 0x881B;
    pub const RGB32F: u32 = 0x8815;
    pub const RGB8UI: u32 = 0x8D7D;
    pub const RGBA8: u32 = 0x8058;
    pub const SRGB8_ALPHA8: u32 = 0x8C43;
    pub const RGB5_A1: u32 = 0x8057;
    pub const RGB10_A2: u32 = 0x8059;
    pub const RGBA4: u32 = 0x8056;
    pub const RGBA16F: u32 = 0x881A;
    pub const RGBA32F: u32 = 0x8814;
    pub const RGBA8UI: u32 = 0x8D7C;
}
use enums::*;

/// WebGL 2.0 §3.7.6, `texImage2D` from a `TexImageSource`: the internal format, format and type
/// combinations a source may be uploaded as (with the WebGL 1.0 unsized ones).
const DOM_COMBINATIONS: &[(u32, u32, &[u32])] = &[
    (RGB, RGB, &[UNSIGNED_BYTE, UNSIGNED_SHORT_5_6_5]),
    (
        RGBA,
        RGBA,
        &[
            UNSIGNED_BYTE,
            UNSIGNED_SHORT_4_4_4_4,
            UNSIGNED_SHORT_5_5_5_1,
        ],
    ),
    (LUMINANCE_ALPHA, LUMINANCE_ALPHA, &[UNSIGNED_BYTE]),
    (LUMINANCE, LUMINANCE, &[UNSIGNED_BYTE]),
    (ALPHA, ALPHA, &[UNSIGNED_BYTE]),
    (R8, RED, &[UNSIGNED_BYTE]),
    (R16F, RED, &[HALF_FLOAT, FLOAT]),
    (R32F, RED, &[FLOAT]),
    (R8UI, RED_INTEGER, &[UNSIGNED_BYTE]),
    (RG8, RG, &[UNSIGNED_BYTE]),
    (RG16F, RG, &[HALF_FLOAT, FLOAT]),
    (RG32F, RG, &[FLOAT]),
    (RG8UI, RG_INTEGER, &[UNSIGNED_BYTE]),
    (RGB8, RGB, &[UNSIGNED_BYTE]),
    (SRGB8, RGB, &[UNSIGNED_BYTE]),
    (RGB565, RGB, &[UNSIGNED_BYTE, UNSIGNED_SHORT_5_6_5]),
    (
        R11F_G11F_B10F,
        RGB,
        &[UNSIGNED_INT_10F_11F_11F_REV, HALF_FLOAT, FLOAT],
    ),
    (RGB9_E5, RGB, &[HALF_FLOAT, FLOAT]),
    (RGB16F, RGB, &[HALF_FLOAT, FLOAT]),
    (RGB32F, RGB, &[FLOAT]),
    (RGB8UI, RGB_INTEGER, &[UNSIGNED_BYTE]),
    (RGBA8, RGBA, &[UNSIGNED_BYTE]),
    (SRGB8_ALPHA8, RGBA, &[UNSIGNED_BYTE]),
    (RGB5_A1, RGBA, &[UNSIGNED_BYTE, UNSIGNED_SHORT_5_5_5_1]),
    (RGB10_A2, RGBA, &[UNSIGNED_INT_2_10_10_10_REV]),
    (RGBA4, RGBA, &[UNSIGNED_BYTE, UNSIGNED_SHORT_4_4_4_4]),
    (RGBA16F, RGBA, &[HALF_FLOAT, FLOAT]),
    (RGBA32F, RGBA, &[FLOAT]),
    (RGBA8UI, RGBA_INTEGER, &[UNSIGNED_BYTE]),
];

const FORMATS: &[u32] = &[
    DEPTH_COMPONENT,
    RED,
    ALPHA,
    RGB,
    RGBA,
    LUMINANCE,
    LUMINANCE_ALPHA,
    RG,
    RG_INTEGER,
    DEPTH_STENCIL,
    RED_INTEGER,
    RGB_INTEGER,
    RGBA_INTEGER,
];

/// The number of components of a pixel transfer `format` (GLES 3.0 Table 3.3), `None` if unknown.
pub fn components(format: u32) -> Option<usize> {
    Some(match format {
        RED | RED_INTEGER | ALPHA | LUMINANCE | DEPTH_COMPONENT | DEPTH_STENCIL => 1,
        RG | RG_INTEGER | LUMINANCE_ALPHA => 2,
        RGB | RGB_INTEGER => 3,
        RGBA | RGBA_INTEGER => 4,
        _ => return None,
    })
}

/// The bytes of one component of `type_`, or of the whole pixel for a packed type (`packed` true).
fn type_size(type_: u32) -> Option<(usize, bool)> {
    Some(match type_ {
        BYTE | UNSIGNED_BYTE => (1, false),
        SHORT | UNSIGNED_SHORT | HALF_FLOAT => (2, false),
        INT | UNSIGNED_INT | FLOAT => (4, false),
        UNSIGNED_SHORT_4_4_4_4 | UNSIGNED_SHORT_5_5_5_1 | UNSIGNED_SHORT_5_6_5 => (2, true),
        UNSIGNED_INT_2_10_10_10_REV
        | UNSIGNED_INT_24_8
        | UNSIGNED_INT_10F_11F_11F_REV
        | UNSIGNED_INT_5_9_9_9_REV => (4, true),
        FLOAT_32_UNSIGNED_INT_24_8_REV => (8, true),
        _ => return None,
    })
}

/// The bytes of one pixel of `format`/`type_` in client memory, `None` for an unknown enum.
pub fn bytes_per_pixel(format: u32, type_: u32) -> Option<usize> {
    let n = components(format)?;
    let (size, packed) = type_size(type_)?;
    Some(if packed { size } else { n * size })
}

/// The check of WebGL 2.0 §3.7.6 for a `TexImageSource` upload: `internalformat` (`None` for the
/// sub-image calls, which have the texture's) with `format` and `type_` must be in the table, else
/// `INVALID_ENUM` for an unknown `format` or `type_`, `INVALID_VALUE` for an internal format no row
/// names, `INVALID_OPERATION` for a combination outside the table.
pub fn check_source_formats(
    internalformat: Option<u32>,
    format: u32,
    type_: u32,
) -> Result<(), u32> {
    if !FORMATS.contains(&format) || type_size(type_).is_none() {
        return Err(INVALID_ENUM);
    }
    let rows = DOM_COMBINATIONS
        .iter()
        .filter(|(i, _, _)| internalformat.is_none_or(|x| x == *i));
    let mut known = false;
    for (_, f, types) in rows {
        known = true;
        if *f == format && types.contains(&type_) {
            return Ok(());
        }
    }
    if !known {
        return Err(INVALID_VALUE);
    }
    Err(INVALID_OPERATION)
}

/// A `TexImageSource` as RGBA8, top-down: a `BareImage`'s decoded pixels (oriented at decode), or a
/// canvas's or an `ImageData`'s pixels. Straight alpha, except a canvas read for an upload with
/// `UNPACK_PREMULTIPLY_ALPHA_WEBGL` set: its own premultiplied bytes (`premultiplied`), which the
/// upload takes as they are instead of multiplying again.
#[derive(Debug, Clone, Copy)]
pub struct SourcePixels<'a> {
    pub width: u32,
    pub height: u32,
    pub rgba: &'a [u8],
    pub premultiplied: bool,
}

/// The region of a source an upload takes (WebGL 2.0 §5.35 "Pixel store parameters for uploads from
/// `TexImageSource`"): `UNPACK_SKIP_PIXELS`/`UNPACK_SKIP_ROWS` are its origin and `width`/`height`
/// its size; a 3D upload takes `depth` slices `image_height` rows apart (`UNPACK_IMAGE_HEIGHT`, 0 =
/// `height`), after `skip_images` (`UNPACK_SKIP_IMAGES`) of them. A 2D upload has `depth` 1 and
/// ignores the image parameters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SourceRegion {
    pub skip_pixels: i32,
    pub skip_rows: i32,
    pub skip_images: i32,
    pub image_height: i32,
    pub width: i32,
    pub height: i32,
    pub depth: i32,
}

/// The WebGL unpack states without a GLES counterpart that apply to the upload.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct UnpackFlags {
    pub flip_y: bool,
    pub premultiply: bool,
}

/// The bytes of a `TexImageSource` upload, tightly packed in `format`/`type_` (rows of `width`
/// pixels, no padding), `height × depth` rows; checked with [`check_source_formats`] first. A region
/// outside the source is `INVALID_OPERATION`; dimensions must be non-negative.
///
/// The 8-bit types copy or pick bytes row by row: the whole source, unflipped, as
/// `RGBA`/`RGBA_INTEGER` without premultiplying is the source itself, not a copy. The other types
/// convert pixel by pixel ([`Packer`]); both give the same bytes. A source already premultiplied
/// ([`SourcePixels::premultiplied`]) is not multiplied again.
pub fn source_upload<'a>(
    src: SourcePixels<'a>,
    region: SourceRegion,
    flags: UnpackFlags,
    format: u32,
    type_: u32,
) -> Result<Cow<'a, [u8]>, u32> {
    let SourceRegion {
        skip_pixels,
        skip_rows,
        skip_images,
        image_height,
        width,
        height,
        depth,
    } = region;
    if width < 0 || height < 0 || depth < 0 || skip_pixels < 0 || skip_rows < 0 || skip_images < 0 {
        return Err(INVALID_VALUE);
    }
    let (w, h, d) = (i64::from(width), i64::from(height), i64::from(depth));
    let stride = if image_height > 0 {
        i64::from(image_height)
    } else {
        h
    };
    let (sw, sh) = (i64::from(src.width), i64::from(src.height));
    if src.rgba.len() as u64 != src.width as u64 * src.height as u64 * 4 {
        return Err(INVALID_VALUE);
    }
    let bpp = bytes_per_pixel(format, type_).ok_or(INVALID_ENUM)?;
    // An empty upload reads no row of the source.
    if w == 0 || h == 0 || d == 0 {
        return Ok(Cow::Borrowed(&[]));
    }
    // The region lies in the source; every term is below 2^33, so the sums and the product of two
    // fit an i64.
    let last_row = i64::from(skip_rows) + (i64::from(skip_images) + d - 1) * stride + h;
    if i64::from(skip_pixels) + w > sw || h > sh || last_row > sh {
        return Err(INVALID_OPERATION);
    }
    // Within the source, so w*h*d*bpp is at most the source's size times the depth's slices.
    let capacity = (w as usize)
        .checked_mul(h as usize)
        .and_then(|n| n.checked_mul(d as usize))
        .and_then(|n| n.checked_mul(bpp))
        .ok_or(INVALID_OPERATION)?;
    let pm = flags.premultiply && !src.premultiplied;
    let pack = Packer::new(format, type_, pm).ok_or(INVALID_OPERATION)?;
    // The rows of the region in transfer order, each `w` pixels of the source.
    let rows = (0..d).flat_map(move |slice| {
        (0..h).map(move |row| {
            // The row in the source flipped as a whole (WebGL 1.0 §5.14.8: with UNPACK_FLIP_Y_WEBGL the
            // last row is the first one transferred); the region is selected in that image.
            let y = skip_rows as i64 + (skip_images as i64 + slice) * stride + row;
            let y = if flags.flip_y { sh - 1 - y } else { y };
            let start = ((y * sw + skip_pixels as i64) * 4) as usize;
            &src.rgba[start..start + (w as usize) * 4]
        })
    });
    if type_ != UNSIGNED_BYTE {
        let mut out = Vec::with_capacity(capacity);
        for row in rows {
            for px in row.as_chunks::<4>().0 {
                pack.pixel(*px, &mut out);
            }
        }
        return Ok(Cow::Owned(out));
    }
    // Each format's channels by literal index (WebGL 1.0 §5.14.8, WebGL 2.0 §3.7.6 tables, as
    // `Packer::channels`).
    let out = match format {
        RGBA | RGBA_INTEGER if !pm => {
            let whole = skip_pixels == 0 && w == sw && h == sh && d == 1;
            if whole && !flags.flip_y {
                return Ok(Cow::Borrowed(src.rgba));
            }
            let mut out = Vec::with_capacity(capacity);
            for row in rows {
                out.extend_from_slice(row);
            }
            out
        }
        RGBA | RGBA_INTEGER => pick(rows, pm, capacity, |p| p),
        RGB | RGB_INTEGER => pick(rows, pm, capacity, |p| [p[0], p[1], p[2]]),
        RG | RG_INTEGER => pick(rows, pm, capacity, |p| [p[0], p[1]]),
        RED | RED_INTEGER | LUMINANCE => pick(rows, pm, capacity, |p| [p[0]]),
        ALPHA => pick(rows, pm, capacity, |p| [p[3]]),
        LUMINANCE_ALPHA => pick(rows, pm, capacity, |p| [p[0], p[3]]),
        _ => return Err(INVALID_OPERATION),
    };
    Ok(Cow::Owned(out))
}

/// `f` of every pixel of `rows` (its 8-bit channels of the format), alpha multiplied in first when
/// `premultiply` ([`premultiply_exact`]), into `capacity` bytes.
fn pick<'a, const N: usize>(
    rows: impl Iterator<Item = &'a [u8]>,
    premultiply: bool,
    capacity: usize,
    f: impl Fn([u8; 4]) -> [u8; N],
) -> Vec<u8> {
    fn each<'a, const N: usize>(
        rows: impl Iterator<Item = &'a [u8]>,
        out: &mut [[u8; N]],
        f: impl Fn([u8; 4]) -> [u8; N],
    ) {
        let mut dst = out.iter_mut();
        for row in rows {
            for (px, o) in row.as_chunks::<4>().0.iter().zip(dst.by_ref()) {
                *o = f(*px);
            }
        }
    }
    let mut out = vec![0u8; capacity];
    let dst = out.as_chunks_mut::<N>().0;
    if premultiply {
        each(rows, dst, |px| f(premultiply_exact(px)));
    } else {
        each(rows, dst, f);
    }
    out
}

/// [`premultiply8`] without a division: with `t = c × a + 128`, `(t + (t >> 8)) >> 8` is
/// `round(c × a / 255)` for every pair of bytes (no product lies halfway, 255 being odd); the
/// oracle test over every (colour, alpha) pair checks it.
fn premultiply_exact(px: [u8; 4]) -> [u8; 4] {
    let a = u32::from(px[3]);
    let m = |c: u8| {
        let t = u32::from(c) * a + 128;
        ((t + (t >> 8)) >> 8) as u8
    };
    [m(px[0]), m(px[1]), m(px[2]), px[3]]
}

/// Converts one straight RGBA8 pixel to the destination `format`/`type_` (WebGL 1.0 §5.14.8 and
/// WebGL 2.0 §3.7.6 tables: `RED`/`LUMINANCE` take red, `ALPHA` takes alpha, `RG` red and green).
struct Packer {
    format: u32,
    type_: u32,
    premultiply: bool,
}

impl Packer {
    fn new(format: u32, type_: u32, premultiply: bool) -> Option<Self> {
        let ok = match type_ {
            UNSIGNED_BYTE | HALF_FLOAT | FLOAT => components(format).is_some(),
            UNSIGNED_SHORT_5_6_5 | UNSIGNED_INT_10F_11F_11F_REV => format == RGB,
            UNSIGNED_SHORT_4_4_4_4 | UNSIGNED_SHORT_5_5_5_1 | UNSIGNED_INT_2_10_10_10_REV => {
                format == RGBA
            }
            _ => false,
        };
        ok.then_some(Self {
            format,
            type_,
            premultiply,
        })
    }

    /// The channels of `format` in order, as indices into RGBA.
    fn channels(&self) -> &'static [usize] {
        match self.format {
            RED | RED_INTEGER | LUMINANCE => &[0],
            ALPHA => &[3],
            RG | RG_INTEGER => &[0, 1],
            LUMINANCE_ALPHA => &[0, 3],
            RGB | RGB_INTEGER => &[0, 1, 2],
            _ => &[0, 1, 2, 3],
        }
    }

    fn pixel(&self, px: [u8; 4], out: &mut Vec<u8>) {
        match self.type_ {
            UNSIGNED_BYTE => {
                // The source's colour is premultiplied before the conversion, for integer formats too
                // (WebGL 1.0 §5.14.8: alpha is multiplied into the source data).
                let px = if self.premultiply {
                    premultiply8(px)
                } else {
                    px
                };
                out.extend(self.channels().iter().map(|&c| px[c]));
            }
            HALF_FLOAT => {
                let v = self.float(px);
                for &c in self.channels() {
                    out.extend(f32_to_f16(v[c]).to_ne_bytes());
                }
            }
            FLOAT => {
                let v = self.float(px);
                for &c in self.channels() {
                    out.extend(v[c].to_ne_bytes());
                }
            }
            UNSIGNED_SHORT_5_6_5 => {
                let v = self.float(px);
                let p = (unorm(v[0], 5) << 11) | (unorm(v[1], 6) << 5) | unorm(v[2], 5);
                out.extend((p as u16).to_ne_bytes());
            }
            UNSIGNED_SHORT_4_4_4_4 => {
                let v = self.float(px);
                let p = (unorm(v[0], 4) << 12)
                    | (unorm(v[1], 4) << 8)
                    | (unorm(v[2], 4) << 4)
                    | unorm(v[3], 4);
                out.extend((p as u16).to_ne_bytes());
            }
            UNSIGNED_SHORT_5_5_5_1 => {
                let v = self.float(px);
                let p = (unorm(v[0], 5) << 11)
                    | (unorm(v[1], 5) << 6)
                    | (unorm(v[2], 5) << 1)
                    | unorm(v[3], 1);
                out.extend((p as u16).to_ne_bytes());
            }
            UNSIGNED_INT_2_10_10_10_REV => {
                let v = self.float(px);
                let p = unorm(v[0], 10)
                    | (unorm(v[1], 10) << 10)
                    | (unorm(v[2], 10) << 20)
                    | (unorm(v[3], 2) << 30);
                out.extend(p.to_ne_bytes());
            }
            UNSIGNED_INT_10F_11F_11F_REV => {
                let v = self.float(px);
                let p = ufloat(v[0], 6) | (ufloat(v[1], 6) << 11) | (ufloat(v[2], 5) << 22);
                out.extend(p.to_ne_bytes());
            }
            _ => unreachable!("Packer::new admits only the types above"),
        }
    }

    /// The pixel as normalized floats, alpha multiplied in when asked.
    fn float(&self, px: [u8; 4]) -> [f32; 4] {
        let mut v = px.map(|c| f32::from(c) / 255.0);
        if self.premultiply {
            let a = v[3];
            for c in &mut v[..3] {
                *c *= a;
            }
        }
        v
    }
}

/// 8-bit premultiplication with rounding: `round(c × a / 255)`.
fn premultiply8(px: [u8; 4]) -> [u8; 4] {
    let a = u32::from(px[3]);
    let m = |c: u8| ((u32::from(c) * a + 127) / 255) as u8;
    [m(px[0]), m(px[1]), m(px[2]), px[3]]
}

/// A float in [0, 1] as an unsigned normalized value of `bits` bits (GLES 3.0 §2.1.6.1).
fn unorm(v: f32, bits: u32) -> u32 {
    let max = ((1u32 << bits) - 1) as f32;
    (v.clamp(0.0, 1.0) * max + 0.5).floor() as u32
}

/// IEEE 754 binary32 → binary16, rounding to nearest even (overflow to infinity, NaN kept).
pub fn f32_to_f16(v: f32) -> u16 {
    let bits = v.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exp = ((bits >> 23) & 0xFF) as i32;
    let man = bits & 0x7F_FFFF;
    if exp == 0xFF {
        return sign | 0x7C00 | if man != 0 { 0x200 } else { 0 };
    }
    let e = exp - 127 + 15;
    if e >= 0x1F {
        return sign | 0x7C00;
    }
    if e <= 0 {
        if e < -10 {
            return sign;
        }
        // A subnormal half: the implicit bit made explicit, shifted right with rounding.
        let m = man | 0x80_0000;
        let shift = (14 - e) as u32;
        let half = m >> shift;
        let rest = m & ((1 << shift) - 1);
        let mid = 1 << (shift - 1);
        let round = u32::from(rest > mid || (rest == mid && half & 1 == 1));
        return sign | (half + round) as u16;
    }
    let half = ((e as u32) << 10) | (man >> 13);
    let rest = man & 0x1FFF;
    let round = u32::from(rest > 0x1000 || (rest == 0x1000 && half & 1 == 1));
    sign | (half + round) as u16
}

/// IEEE 754 binary16 → binary32.
pub fn f16_to_f32(h: u16) -> f32 {
    let sign = u32::from(h & 0x8000) << 16;
    let exp = u32::from((h >> 10) & 0x1F);
    let man = u32::from(h & 0x3FF);
    let bits = match (exp, man) {
        (0, 0) => sign,
        (0, _) => {
            // Subnormal: normalize.
            let mut e = 127 - 15 + 1;
            let mut m = man;
            while m & 0x400 == 0 {
                m <<= 1;
                e -= 1;
            }
            sign | (e << 23) | ((m & 0x3FF) << 13)
        }
        (0x1F, _) => sign | 0x7F80_0000 | (man << 13),
        _ => sign | ((exp + 127 - 15) << 23) | (man << 13),
    };
    f32::from_bits(bits)
}

/// A non-negative float as the unsigned small float of `UNSIGNED_INT_10F_11F_11F_REV` (GLES 3.0
/// §2.1.3: 5 exponent bits with the binary16 bias and `mantissa` bits, no sign): from its binary16
/// value, the mantissa rounded to nearest even (a carry moves into the exponent, as rounding does).
fn ufloat(v: f32, mantissa: u32) -> u32 {
    if v.is_nan() {
        return (0x1F << mantissa) | 1;
    }
    let h = u32::from(f32_to_f16(v.max(0.0)));
    let shift = 10 - mantissa;
    let kept = h >> shift;
    let rest = h & ((1 << shift) - 1);
    let mid = 1 << (shift - 1);
    let round = u32::from(rest > mid || (rest == mid && kept & 1 == 1));
    (kept + round).min(0x1F << mantissa)
}

/// GLES unpack parameters of a client-memory upload (`UNPACK_ALIGNMENT`, `UNPACK_ROW_LENGTH`,
/// `UNPACK_SKIP_PIXELS`, `UNPACK_SKIP_ROWS`), as GL holds them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unpack {
    pub alignment: i32,
    pub row_length: i32,
    pub skip_pixels: i32,
    pub skip_rows: i32,
}

/// The bytes between two rows GL reads (GLES 3.0 §3.7.2: `k` of the row length, rounded up to the
/// alignment when a component is smaller than it).
fn row_stride(unpack: Unpack, width: i64, format: u32, type_: u32) -> Option<i64> {
    let n = components(format)? as i64;
    let (size, packed) = type_size(type_)?;
    let (n, s) = if packed {
        (1, size as i64)
    } else {
        (n, size as i64)
    };
    let l = if unpack.row_length > 0 {
        unpack.row_length as i64
    } else {
        width
    };
    let a = i64::from(unpack.alignment.max(1));
    Some(if s >= a {
        n * l * s
    } else {
        a * ((n * l * s + a - 1) / a)
    })
}

/// The bytes a `width × height` pixel transfer of `format`/`type_` spans in client memory or a buffer
/// under the store parameters `store` (the `PACK_*` ones for `readPixels`, same rules: GLES 3.0
/// §4.3.2 with §3.7.2): the skipped rows and pixels, `height − 1` row strides, and the last row
/// without padding; 0 for an empty transfer, `None` for an unknown enum or negative dimensions.
pub fn transfer_size(
    store: Unpack,
    width: i32,
    height: i32,
    format: u32,
    type_: u32,
) -> Option<i64> {
    if width < 0 || height < 0 {
        return None;
    }
    let bpp = bytes_per_pixel(format, type_)? as i64;
    if width == 0 || height == 0 {
        return Some(0);
    }
    let (w, h) = (i64::from(width), i64::from(height));
    let stride = row_stride(store, w, format, type_)?;
    Some(
        (i64::from(store.skip_rows.max(0)) + h - 1) * stride
            + (i64::from(store.skip_pixels.max(0)) + w) * bpp,
    )
}

/// The 2D `ArrayBufferView` upload with `UNPACK_FLIP_Y_WEBGL` or `UNPACK_PREMULTIPLY_ALPHA_WEBGL`
/// (WebGL 1.0 §5.14.8 "Pixel Storage Parameters"): the `width × height` pixels GL would read from
/// `data` under `unpack`, rows reversed when `flip_y`, alpha multiplied in when `premultiply`,
/// tightly packed. `Ok(None)` when `format`/`type_` is not a pixel transfer pair this layer knows:
/// the caller passes the data to GL as it is and GL reports the enum. Too little data, or a region
/// past the row length (WebGL 2.0 §5.36 "Pixel store parameter constraints"), is
/// `INVALID_OPERATION`.
pub fn view_upload(
    data: &[u8],
    width: i32,
    height: i32,
    unpack: Unpack,
    format: u32,
    type_: u32,
    flags: UnpackFlags,
) -> Result<Option<Vec<u8>>, u32> {
    let (Some(bpp), Some(_)) = (bytes_per_pixel(format, type_), components(format)) else {
        return Ok(None);
    };
    if width < 0 || height < 0 {
        return Ok(None);
    }
    let (w, h) = (i64::from(width), i64::from(height));
    // WebGL 2.0 §5.36: a row of the image must lie within the row length (`UNPACK_ROW_LENGTH`, or the
    // width when it is 0).
    let row_length = if unpack.row_length > 0 {
        i64::from(unpack.row_length)
    } else {
        w
    };
    if i64::from(unpack.skip_pixels) + w > row_length {
        return Err(INVALID_OPERATION);
    }
    let Some(stride) = row_stride(unpack, w, format, type_) else {
        return Ok(None);
    };
    let bpp = bpp as i64;
    if w == 0 || h == 0 {
        return Ok(Some(Vec::new()));
    }
    // The last byte GL would read, checked before anything is allocated (an overflow is past any
    // data): the rows lie in `data`, so the copy is at most `data.len()` bytes.
    let end = i64::from(unpack.skip_rows)
        .checked_mul(stride)
        .and_then(|v| v.checked_add(i64::from(unpack.skip_pixels).checked_mul(bpp)?))
        .zip((h - 1).checked_mul(stride))
        .and_then(|(start, rows)| {
            Some((
                start,
                start.checked_add(rows)?.checked_add(w.checked_mul(bpp)?)?,
            ))
        });
    let Some((start, end)) = end else {
        return Err(INVALID_OPERATION);
    };
    if start < 0 || end > data.len() as i64 {
        return Err(INVALID_OPERATION);
    }
    let row = (w * bpp) as usize;
    let mut out = Vec::with_capacity(row * h as usize);
    for r in 0..h {
        let r = if flags.flip_y { h - 1 - r } else { r };
        let at = (start + r * stride) as usize;
        out.extend_from_slice(&data[at..at + row]);
    }
    if flags.premultiply {
        premultiply_packed(&mut out, format, type_);
    }
    Ok(Some(out))
}

/// Multiplies alpha into the colour of tightly packed pixels in client form (formats with alpha
/// only; the values of an integer format are not normalized colours, so they are left as they are).
fn premultiply_packed(px: &mut [u8], format: u32, type_: u32) {
    let n = match format {
        RGBA => 4,
        LUMINANCE_ALPHA => 2,
        _ => return,
    };
    match type_ {
        UNSIGNED_BYTE => {
            for p in px.chunks_exact_mut(n) {
                let a = u32::from(p[n - 1]);
                for c in &mut p[..n - 1] {
                    *c = ((u32::from(*c) * a + 127) / 255) as u8;
                }
            }
        }
        // RGBA8_SNORM: alpha as a coverage in [0, 1] (a negative alpha is 0), rounded back.
        BYTE if n == 4 => {
            for p in px.as_chunks_mut::<4>().0 {
                let a = (f32::from(p[3] as i8) / 127.0).clamp(0.0, 1.0);
                for c in &mut p[..3] {
                    let v = (f32::from(*c as i8) / 127.0).max(-1.0) * a;
                    *c = ((v * 127.0).round() as i8) as u8;
                }
            }
        }
        // RGBA16 and RGBA16_SNORM (EXT_texture_norm16).
        UNSIGNED_SHORT if n == 4 => {
            for p in px.as_chunks_mut::<8>().0 {
                let get =
                    |p: &[u8; 8], i: usize| u32::from(u16::from_ne_bytes([p[i * 2], p[i * 2 + 1]]));
                let a = get(p, 3);
                for i in 0..3 {
                    let v = ((get(p, i) * a + 32767) / 65535) as u16;
                    p[i * 2..i * 2 + 2].copy_from_slice(&v.to_ne_bytes());
                }
            }
        }
        SHORT if n == 4 => {
            for p in px.as_chunks_mut::<8>().0 {
                let get = |p: &[u8; 8], i: usize| {
                    f32::from(i16::from_ne_bytes([p[i * 2], p[i * 2 + 1]])) / 32767.0
                };
                let a = get(p, 3).clamp(0.0, 1.0);
                for i in 0..3 {
                    let v = ((get(p, i).max(-1.0) * a * 32767.0).round() as i16).to_ne_bytes();
                    p[i * 2..i * 2 + 2].copy_from_slice(&v);
                }
            }
        }
        HALF_FLOAT => {
            for p in px.chunks_exact_mut(n * 2) {
                let get =
                    |p: &[u8], i: usize| f16_to_f32(u16::from_ne_bytes([p[i * 2], p[i * 2 + 1]]));
                let a = get(p, n - 1);
                for i in 0..n - 1 {
                    let v = f32_to_f16(get(p, i) * a).to_ne_bytes();
                    p[i * 2..i * 2 + 2].copy_from_slice(&v);
                }
            }
        }
        FLOAT => {
            for p in px.chunks_exact_mut(n * 4) {
                let get = |p: &[u8], i: usize| {
                    f32::from_ne_bytes([p[i * 4], p[i * 4 + 1], p[i * 4 + 2], p[i * 4 + 3]])
                };
                let a = get(p, n - 1);
                for i in 0..n - 1 {
                    let v = (get(p, i) * a).to_ne_bytes();
                    p[i * 4..i * 4 + 4].copy_from_slice(&v);
                }
            }
        }
        UNSIGNED_SHORT_4_4_4_4 if n == 4 => {
            for p in px.as_chunks_mut::<2>().0 {
                let v = u16::from_ne_bytes([p[0], p[1]]);
                let a = u32::from(v & 0xF);
                let m = |c: u16| ((u32::from(c) * a + 7) / 15) as u16;
                let out = (m(v >> 12) << 12)
                    | (m((v >> 8) & 0xF) << 8)
                    | (m((v >> 4) & 0xF) << 4)
                    | (v & 0xF);
                p.copy_from_slice(&out.to_ne_bytes());
            }
        }
        UNSIGNED_SHORT_5_5_5_1 if n == 4 => {
            for p in px.as_chunks_mut::<2>().0 {
                let v = u16::from_ne_bytes([p[0], p[1]]);
                if v & 1 == 0 {
                    p.copy_from_slice(&0u16.to_ne_bytes());
                }
            }
        }
        UNSIGNED_INT_2_10_10_10_REV if n == 4 => {
            for p in px.as_chunks_mut::<4>().0 {
                let v = u32::from_ne_bytes([p[0], p[1], p[2], p[3]]);
                let a = v >> 30;
                let m = |c: u32| (c * a + 1) / 3;
                let out = m(v & 0x3FF)
                    | (m((v >> 10) & 0x3FF) << 10)
                    | (m((v >> 20) & 0x3FF) << 20)
                    | (a << 30);
                p.copy_from_slice(&out.to_ne_bytes());
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// [`source_upload`] as owned bytes.
    fn upload(
        src: SourcePixels<'_>,
        region: SourceRegion,
        flags: UnpackFlags,
        format: u32,
        type_: u32,
    ) -> Result<Vec<u8>, u32> {
        source_upload(src, region, flags, format, type_).map(Cow::into_owned)
    }

    #[test]
    fn a_transfer_spans_the_skips_the_strides_and_an_unpadded_last_row() {
        let store = |alignment, row_length, skip_pixels, skip_rows| Unpack {
            alignment,
            row_length,
            skip_pixels,
            skip_rows,
        };
        // 16 × 12 RGBA8, tight: 768 bytes.
        assert_eq!(
            transfer_size(store(4, 0, 0, 0), 16, 12, RGBA, UNSIGNED_BYTE),
            Some(768)
        );
        // 3 × 2 RGB8 at alignment 4: a 12-byte stride (9 rounded up), the last row 9 bytes.
        assert_eq!(
            transfer_size(store(4, 0, 0, 0), 3, 2, RGB, UNSIGNED_BYTE),
            Some(21)
        );
        // Row length 16 and skips (2 rows, 3 pixels) at 4 bytes a pixel: (2 + 1) × 64 + (3 + 2) × 4.
        assert_eq!(
            transfer_size(store(4, 16, 3, 2), 2, 2, RGBA, UNSIGNED_BYTE),
            Some(212)
        );
        assert_eq!(
            transfer_size(store(4, 0, 0, 0), 0, 5, RGBA, UNSIGNED_BYTE),
            Some(0)
        );
        assert_eq!(
            transfer_size(store(4, 0, 0, 0), 1, 1, 0x1234, UNSIGNED_BYTE),
            None
        );
        assert_eq!(
            transfer_size(store(4, 0, 0, 0), -1, 1, RGBA, UNSIGNED_BYTE),
            None
        );
    }

    /// A 2×3 source: rows (top-down) red/green, blue/white, half-transparent white/clear.
    fn source() -> Vec<u8> {
        vec![
            255, 0, 0, 255, 0, 255, 0, 255, //
            0, 0, 255, 255, 255, 255, 255, 255, //
            255, 255, 255, 128, 10, 20, 30, 0,
        ]
    }

    fn region(width: i32, height: i32) -> SourceRegion {
        SourceRegion {
            skip_pixels: 0,
            skip_rows: 0,
            skip_images: 0,
            image_height: 0,
            width,
            height,
            depth: 1,
        }
    }

    fn src(rgba: &[u8]) -> SourcePixels<'_> {
        SourcePixels {
            width: 2,
            height: 3,
            rgba,
            premultiplied: false,
        }
    }

    #[test]
    fn the_whole_source_as_rgba8_is_its_bytes() {
        let s = source();
        let out = upload(
            src(&s),
            region(2, 3),
            UnpackFlags::default(),
            RGBA,
            UNSIGNED_BYTE,
        );
        assert_eq!(out, Ok(s));
    }

    #[test]
    fn flip_y_selects_the_region_in_the_flipped_source() {
        let s = source();
        // Skip one row of the flipped source: its rows are (transparent row, blue/white, red/green).
        let r = SourceRegion {
            skip_rows: 1,
            skip_pixels: 1,
            ..region(1, 2)
        };
        let flags = UnpackFlags {
            flip_y: true,
            premultiply: false,
        };
        let out = upload(src(&s), r, flags, RGBA, UNSIGNED_BYTE).unwrap();
        assert_eq!(out, vec![255, 255, 255, 255, 0, 255, 0, 255]);
    }

    #[test]
    fn premultiply_rounds_in_8_bits_for_normalized_and_integer_formats() {
        let s = source();
        let r = SourceRegion {
            skip_rows: 2,
            ..region(2, 1)
        };
        let flags = UnpackFlags {
            flip_y: false,
            premultiply: true,
        };
        let out = upload(src(&s), r, flags, RGBA, UNSIGNED_BYTE).unwrap();
        assert_eq!(out, vec![128, 128, 128, 128, 0, 0, 0, 0]);
        let out = upload(src(&s), r, flags, RGBA_INTEGER, UNSIGNED_BYTE).unwrap();
        assert_eq!(out, vec![128, 128, 128, 128, 0, 0, 0, 0]);
    }

    #[test]
    fn a_region_outside_the_source_is_invalid_operation() {
        let s = source();
        let r = SourceRegion {
            skip_pixels: 1,
            ..region(2, 1)
        };
        let e = upload(src(&s), r, UnpackFlags::default(), RGBA, UNSIGNED_BYTE);
        assert_eq!(e, Err(INVALID_OPERATION));
        // A 3D region: two slices of one row, two rows apart, need four rows.
        let r = SourceRegion {
            image_height: 2,
            depth: 2,
            ..region(2, 1)
        };
        let out = upload(src(&s), r, UnpackFlags::default(), RED, UNSIGNED_BYTE);
        assert_eq!(out, Ok(vec![255, 0, 255, 10]));
        let r = SourceRegion {
            skip_images: 1,
            ..r
        };
        let e = upload(src(&s), r, UnpackFlags::default(), RED, UNSIGNED_BYTE);
        assert_eq!(e, Err(INVALID_OPERATION));
    }

    #[test]
    fn the_conversion_tables_of_webgl() {
        let px = [255u8, 128, 0, 64];
        let one = |format, type_| {
            upload(
                SourcePixels {
                    width: 1,
                    height: 1,
                    rgba: &px,
                    premultiplied: false,
                },
                region(1, 1),
                UnpackFlags::default(),
                format,
                type_,
            )
            .unwrap()
        };
        assert_eq!(one(ALPHA, UNSIGNED_BYTE), vec![64]);
        assert_eq!(one(LUMINANCE, UNSIGNED_BYTE), vec![255]);
        assert_eq!(one(LUMINANCE_ALPHA, UNSIGNED_BYTE), vec![255, 64]);
        assert_eq!(one(RG, UNSIGNED_BYTE), vec![255, 128]);
        assert_eq!(one(RGB, UNSIGNED_BYTE), vec![255, 128, 0]);
        // 565: 31, round(128/255 × 63) = 32, 0.
        let p = u16::from_ne_bytes(one(RGB, UNSIGNED_SHORT_5_6_5).try_into().unwrap());
        assert_eq!(p, (31 << 11) | (32 << 5));
        // 4444: 15, round(128/255 × 15) = 8, 0, round(64/255 × 15) = 4.
        let p = u16::from_ne_bytes(one(RGBA, UNSIGNED_SHORT_4_4_4_4).try_into().unwrap());
        assert_eq!(p, (15 << 12) | (8 << 8) | 4);
        let p = u16::from_ne_bytes(one(RGBA, UNSIGNED_SHORT_5_5_5_1).try_into().unwrap());
        assert_eq!(p, (31 << 11) | (16 << 6));
        let p = u32::from_ne_bytes(one(RGBA, UNSIGNED_INT_2_10_10_10_REV).try_into().unwrap());
        assert_eq!(p, 1023 | (514 << 10) | (1 << 30));
        let f = one(RG, FLOAT);
        assert_eq!(
            f32::from_ne_bytes(f[4..8].try_into().unwrap()),
            128.0 / 255.0
        );
        let h = one(RED, HALF_FLOAT);
        assert_eq!(u16::from_ne_bytes(h.try_into().unwrap()), 0x3C00);
        // 10F_11F_11F: 1.0 = exponent 15, mantissa 0; 0.50196 = 2^-1 × 1.0039 → mantissa rounds to 0.
        let p = u32::from_ne_bytes(one(RGB, UNSIGNED_INT_10F_11F_11F_REV).try_into().unwrap());
        assert_eq!(p & 0x7FF, 15 << 6);
        assert_eq!((p >> 11) & 0x7FF, 14 << 6);
        assert_eq!(p >> 22, 0);
    }

    /// The conversion of a source upload pixel by pixel: the oracle the faster paths of
    /// [`source_upload`] must match byte for byte.
    fn reference(
        src: SourcePixels<'_>,
        region: SourceRegion,
        flags: UnpackFlags,
        format: u32,
        type_: u32,
    ) -> Vec<u8> {
        let (w, h, d) = (
            region.width as i64,
            region.height as i64,
            region.depth as i64,
        );
        let stride = if region.image_height > 0 {
            region.image_height as i64
        } else {
            h
        };
        let (sw, sh) = (src.width as i64, src.height as i64);
        let pack = Packer::new(format, type_, flags.premultiply).unwrap();
        let mut out = Vec::new();
        for slice in 0..d {
            for row in 0..h {
                let y =
                    region.skip_rows as i64 + (region.skip_images as i64 + slice) * stride + row;
                let y = if flags.flip_y { sh - 1 - y } else { y };
                let start = ((y * sw + region.skip_pixels as i64) * 4) as usize;
                for px in src.rgba[start..start + (w as usize) * 4].as_chunks::<4>().0 {
                    pack.pixel(*px, &mut out);
                }
            }
        }
        out
    }

    /// A 256×256 source holding every (colour, alpha) byte pair: red = column, green = 255 − column,
    /// blue = a mix of both, alpha = row.
    fn every_pair() -> Vec<u8> {
        let mut s = Vec::with_capacity(256 * 256 * 4);
        for a in 0..=255u8 {
            for c in 0..=255u8 {
                s.extend([c, 255 - c, c.wrapping_mul(7) ^ a, a]);
            }
        }
        s
    }

    #[test]
    fn the_byte_paths_match_the_pixel_by_pixel_conversion() {
        let s = every_pair();
        let pixels = SourcePixels {
            width: 256,
            height: 256,
            rgba: &s,
            premultiplied: false,
        };
        let whole = SourceRegion {
            skip_pixels: 0,
            skip_rows: 0,
            skip_images: 0,
            image_height: 0,
            width: 256,
            height: 256,
            depth: 1,
        };
        let regions = [
            whole,
            SourceRegion {
                skip_pixels: 3,
                skip_rows: 5,
                width: 250,
                height: 17,
                ..whole
            },
            // A strip of whole rows: as wide as the source, not as high.
            SourceRegion {
                skip_rows: 5,
                width: 256,
                height: 17,
                ..whole
            },
            // Three slices of 9 rows, 11 rows apart, after two skipped slices (3D uploads).
            SourceRegion {
                skip_pixels: 1,
                skip_rows: 2,
                skip_images: 2,
                image_height: 11,
                width: 255,
                height: 9,
                depth: 3,
            },
        ];
        let formats = [
            RGBA,
            RGB,
            RG,
            RED,
            ALPHA,
            LUMINANCE,
            LUMINANCE_ALPHA,
            RGBA_INTEGER,
            RGB_INTEGER,
            RG_INTEGER,
            RED_INTEGER,
        ];
        for region in regions {
            for format in formats {
                for (flip_y, premultiply) in
                    [(false, false), (true, false), (false, true), (true, true)]
                {
                    let flags = UnpackFlags {
                        flip_y,
                        premultiply,
                    };
                    let got = upload(pixels, region, flags, format, UNSIGNED_BYTE).unwrap();
                    let want = reference(pixels, region, flags, format, UNSIGNED_BYTE);
                    assert!(
                        *got == *want,
                        "{format:#x} {flags:?} {region:?}: the bytes differ"
                    );
                }
            }
        }
    }

    #[test]
    fn a_premultiplied_source_is_not_multiplied_again() {
        let s = every_pair();
        let straight = SourcePixels {
            width: 256,
            height: 256,
            rgba: &s,
            premultiplied: false,
        };
        let premultiplied = SourcePixels {
            premultiplied: true,
            ..straight
        };
        let r = SourceRegion {
            skip_pixels: 1,
            skip_rows: 2,
            skip_images: 0,
            image_height: 0,
            width: 200,
            height: 100,
            depth: 1,
        };
        for flip_y in [false, true] {
            let pm = UnpackFlags {
                flip_y,
                premultiply: true,
            };
            let plain = UnpackFlags {
                flip_y,
                premultiply: false,
            };
            for (format, type_) in [(RGBA, UNSIGNED_BYTE), (RG, UNSIGNED_BYTE), (RGBA, FLOAT)] {
                assert_eq!(
                    upload(premultiplied, r, pm, format, type_),
                    upload(straight, r, plain, format, type_),
                    "{format:#x} {type_:#x} {pm:?}"
                );
            }
        }
    }

    #[test]
    fn the_whole_source_unflipped_as_rgba8_is_passed_on_without_a_copy() {
        let s = every_pair();
        let pixels = SourcePixels {
            width: 256,
            height: 256,
            rgba: &s,
            premultiplied: false,
        };
        let r = SourceRegion {
            skip_pixels: 0,
            skip_rows: 0,
            skip_images: 0,
            image_height: 0,
            width: 256,
            height: 256,
            depth: 1,
        };
        for format in [RGBA, RGBA_INTEGER] {
            let out =
                source_upload(pixels, r, UnpackFlags::default(), format, UNSIGNED_BYTE).unwrap();
            assert!(matches!(out, Cow::Borrowed(b) if std::ptr::eq(b, s.as_slice())));
        }
        // Flipped, premultiplied or a part of it: a tight copy.
        let flipped = UnpackFlags {
            flip_y: true,
            premultiply: false,
        };
        let out = source_upload(pixels, r, flipped, RGBA, UNSIGNED_BYTE).unwrap();
        assert!(matches!(out, Cow::Owned(_)));
    }

    #[test]
    fn source_format_combinations() {
        assert_eq!(
            check_source_formats(Some(RGBA8), RGBA, UNSIGNED_BYTE),
            Ok(())
        );
        assert_eq!(
            check_source_formats(Some(RG8), RG, FLOAT),
            Err(INVALID_OPERATION)
        );
        assert_eq!(
            check_source_formats(
                Some(0x906F /* RGB10_A2UI */),
                RGBA_INTEGER,
                UNSIGNED_INT_2_10_10_10_REV
            ),
            Err(INVALID_VALUE)
        );
        assert_eq!(
            check_source_formats(Some(RGBA8), 0x1234, UNSIGNED_BYTE),
            Err(INVALID_ENUM)
        );
        assert_eq!(
            check_source_formats(None, RGB, UNSIGNED_INT_10F_11F_11F_REV),
            Ok(())
        );
        assert_eq!(
            check_source_formats(None, RGBA_INTEGER, UNSIGNED_SHORT),
            Err(INVALID_OPERATION)
        );
    }

    #[test]
    fn half_floats_round_to_nearest_even() {
        for (v, h) in [
            (0.0f32, 0x0000u16),
            (1.0, 0x3C00),
            (-2.0, 0xC000),
            (65504.0, 0x7BFF),
            (65520.0, 0x7C00),
            (6.0e-8, 0x0001),
            (1.0 + 1.0 / 2048.0, 0x3C00),
            (1.0 + 3.0 / 2048.0, 0x3C02),
        ] {
            assert_eq!(f32_to_f16(v), h, "{v}");
        }
        for h in [0u16, 1, 0x3FF, 0x400, 0x3C00, 0x7BFF, 0xC000] {
            assert_eq!(f32_to_f16(f16_to_f32(h)), h);
        }
    }

    #[test]
    fn view_upload_reads_rows_as_gl_and_flips_them() {
        // 3×2 RGB bytes with alignment 4: rows of 9 bytes padded to 12.
        let mut data = vec![0u8; 12 * 2];
        data[..9].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8, 9]);
        data[12..21].copy_from_slice(&[10, 11, 12, 13, 14, 15, 16, 17, 18]);
        let unpack = Unpack {
            alignment: 4,
            row_length: 0,
            skip_pixels: 0,
            skip_rows: 0,
        };
        let flags = UnpackFlags {
            flip_y: true,
            premultiply: false,
        };
        let out = view_upload(&data, 3, 2, unpack, RGB, UNSIGNED_BYTE, flags)
            .unwrap()
            .unwrap();
        assert_eq!(
            out,
            vec![
                10, 11, 12, 13, 14, 15, 16, 17, 18, 1, 2, 3, 4, 5, 6, 7, 8, 9
            ]
        );
        // The last row needs only its pixels, not the padding (GLES 3.0 §3.7.2).
        let out = view_upload(&data[..21], 3, 2, unpack, RGB, UNSIGNED_BYTE, flags);
        assert!(matches!(out, Ok(Some(_))));
        let out = view_upload(&data[..20], 3, 2, unpack, RGB, UNSIGNED_BYTE, flags);
        assert_eq!(out, Err(INVALID_OPERATION));
        // Skip parameters and row length.
        let unpack = Unpack {
            alignment: 1,
            row_length: 4,
            skip_pixels: 1,
            skip_rows: 1,
        };
        let data: Vec<u8> = (0..8).collect();
        let out = view_upload(&data, 2, 1, unpack, RED, UNSIGNED_BYTE, flags)
            .unwrap()
            .unwrap();
        assert_eq!(out, vec![5, 6]);
        let past = Unpack {
            skip_pixels: 3,
            ..unpack
        };
        assert_eq!(
            view_upload(&data, 2, 1, past, RED, UNSIGNED_BYTE, flags),
            Err(INVALID_OPERATION)
        );
        // An unknown pair goes to GL as it is.
        assert_eq!(
            view_upload(&data, 2, 1, unpack, 0x1234, UNSIGNED_BYTE, flags),
            Ok(None)
        );
    }

    #[test]
    fn view_upload_premultiplies_each_client_format() {
        let flags = UnpackFlags {
            flip_y: false,
            premultiply: true,
        };
        let unpack = Unpack {
            alignment: 1,
            row_length: 0,
            skip_pixels: 0,
            skip_rows: 0,
        };
        let out = view_upload(
            &[200, 100, 50, 128],
            1,
            1,
            unpack,
            RGBA,
            UNSIGNED_BYTE,
            flags,
        );
        assert_eq!(out, Ok(Some(vec![100, 50, 25, 128])));
        let out = view_upload(
            &[200, 0],
            1,
            1,
            unpack,
            LUMINANCE_ALPHA,
            UNSIGNED_BYTE,
            flags,
        );
        assert_eq!(out, Ok(Some(vec![0, 0])));
        let v: u16 = (15 << 12) | (6 << 8) | (3 << 4) | 5;
        let out = view_upload(
            &v.to_ne_bytes(),
            1,
            1,
            unpack,
            RGBA,
            UNSIGNED_SHORT_4_4_4_4,
            flags,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            u16::from_ne_bytes([out[0], out[1]]),
            (5 << 12) | (2 << 8) | (1 << 4) | 5
        );
        let f: Vec<u8> = [0.5f32, 1.0, 0.25, 0.5]
            .iter()
            .flat_map(|x| x.to_ne_bytes())
            .collect();
        let out = view_upload(&f, 1, 1, unpack, RGBA, FLOAT, flags)
            .unwrap()
            .unwrap();
        let got: Vec<f32> = out
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| f32::from_ne_bytes(*c))
            .collect();
        assert_eq!(got, vec![0.25, 0.5, 0.125, 0.5]);
        // Formats without alpha are unchanged.
        let out = view_upload(&[200, 100, 50], 1, 1, unpack, RGB, UNSIGNED_BYTE, flags);
        assert_eq!(out, Ok(Some(vec![200, 100, 50])));
        // The other normalized types: snorm8 (a negative alpha is 0), unorm16, snorm16.
        let b = [100i8, -100, 127, 64].map(|v| v as u8);
        let out = view_upload(&b, 1, 1, unpack, RGBA, BYTE, flags);
        assert_eq!(out, Ok(Some([50i8, -50, 64, 64].map(|v| v as u8).to_vec())));
        let out = view_upload(
            &[100i8, 0, 0, -1].map(|v| v as u8),
            1,
            1,
            unpack,
            RGBA,
            BYTE,
            flags,
        );
        assert_eq!(out, Ok(Some(vec![0, 0, 0, (-1i8) as u8])));
        let u16s = |v: [u16; 4]| v.iter().flat_map(|x| x.to_ne_bytes()).collect::<Vec<u8>>();
        let out = view_upload(
            &u16s([65535, 1000, 0, 32768]),
            1,
            1,
            unpack,
            RGBA,
            UNSIGNED_SHORT,
            flags,
        );
        assert_eq!(out, Ok(Some(u16s([32768, 500, 0, 32768]))));
        let i16s = |v: [i16; 4]| v.iter().flat_map(|x| x.to_ne_bytes()).collect::<Vec<u8>>();
        let out = view_upload(
            &i16s([32767, -32767, 1000, 16384]),
            1,
            1,
            unpack,
            RGBA,
            SHORT,
            flags,
        );
        assert_eq!(out, Ok(Some(i16s([16384, -16384, 500, 16384]))));
    }

    #[test]
    fn empty_and_huge_regions_neither_panic_nor_allocate() {
        let s = source();
        let flipped = UnpackFlags {
            flip_y: true,
            premultiply: false,
        };
        // Any dimension 0 reads nothing, whatever the rest (the source is 2×3).
        for (w, h, d) in [(0, 10, 1), (10, 0, 1), (1, 1, 0), (0, 0, 0)] {
            let r = SourceRegion {
                depth: d,
                skip_rows: 100,
                ..region(w, h)
            };
            assert_eq!(upload(src(&s), r, flipped, RGBA, UNSIGNED_BYTE), Ok(vec![]));
        }
        // Past the source, flipped or not, with skips or not, at sizes whose products overflow.
        for (r, flags) in [
            (
                SourceRegion {
                    skip_rows: 2,
                    ..region(1, 2)
                },
                flipped,
            ),
            (
                SourceRegion {
                    skip_rows: i32::MAX,
                    ..region(1, 1)
                },
                flipped,
            ),
            (
                SourceRegion {
                    skip_pixels: i32::MAX,
                    ..region(1, 1)
                },
                UnpackFlags::default(),
            ),
            (
                SourceRegion {
                    depth: i32::MAX,
                    image_height: i32::MAX,
                    ..region(i32::MAX, i32::MAX)
                },
                flipped,
            ),
            (
                SourceRegion {
                    skip_images: i32::MAX,
                    depth: 2,
                    ..region(1, 1)
                },
                flipped,
            ),
        ] {
            assert_eq!(
                upload(src(&s), r, flags, RGBA, UNSIGNED_BYTE),
                Err(INVALID_OPERATION),
                "{r:?}"
            );
        }
        // A view: too little data for a huge size, and skips whose product overflows, are refused
        // before anything is allocated.
        let unpack = Unpack {
            alignment: 4,
            row_length: 0,
            skip_pixels: 0,
            skip_rows: 0,
        };
        let data = [0u8; 64];
        let huge = 1 << 25;
        assert_eq!(
            view_upload(&data, huge, huge, unpack, RGBA, FLOAT, flipped),
            Err(INVALID_OPERATION)
        );
        assert_eq!(
            view_upload(&data, i32::MAX, i32::MAX, unpack, RGBA, FLOAT, flipped),
            Err(INVALID_OPERATION)
        );
        let skipped = Unpack {
            row_length: i32::MAX,
            skip_rows: i32::MAX,
            ..unpack
        };
        assert_eq!(
            view_upload(&data, 1, 1, skipped, RGBA, FLOAT, flipped),
            Err(INVALID_OPERATION)
        );
        assert_eq!(
            view_upload(&data, 0, huge, unpack, RGBA, FLOAT, flipped),
            Ok(Some(vec![]))
        );
    }
}
