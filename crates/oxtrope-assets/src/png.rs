//! PNG bytes to straight RGBA8. `oxtrope-diff` compiles this file too (`#[path]`): leaf crates do
//! not depend on each other.

use std::borrow::Cow;
use std::ops::Range;

use zune_core::bytestream::ZCursor;
use zune_core::colorspace::ColorSpace;
use zune_core::options::DecoderOptions;
use zune_core::result::DecodingResult;
use zune_png::PngDecoder;

/// The width, the height and the top-down RGBA8 samples, not premultiplied; 16-bit samples keep
/// their high byte, no transparency is `A = 255`.
///
/// What `zune-png` 0.5.2 gets wrong is kept away from it:
/// - an alpha channel it is asked to add overwrites the one it made from `tRNS`;
/// - with that option, the last row of a gray image under 8 bits comes from the packed bytes;
/// - it compares a 16-bit `tRNS` colour in the wrong byte order (`expand_16`);
/// - it does not scale a gray image under 8 bits that has a `PLTE` (forbidden, and of no use);
/// - it takes forbidden depths, and panics on a palette image without `PLTE`.
pub(crate) fn rgba8(bytes: &[u8]) -> Result<(usize, usize, Vec<u8>), String> {
    // `IHDR` is the first chunk; `decode_headers` refuses any other file.
    let (depth, color) = match bytes.get(24..26) {
        Some(&[depth, color]) => (depth, color),
        _ => return Err("no IHDR".to_owned()),
    };
    if matches!(color, 2 | 4 | 6) && depth < 8 {
        return Err(format!("color type {color} with a bit depth of {depth}"));
    }
    let mut file = Cow::Borrowed(bytes);
    if color == 0 && depth < 8 {
        for (_, body) in chunks(bytes).filter(|c| c.0 == b"PLTE") {
            // `pLTE`: an unknown ancillary chunk, which the decoder skips.
            file.to_mut()[body.start - 4] = b'p';
        }
    }
    // The chunks before the image data, where `PLTE` and `tRNS` must be: the decoder has read them
    // all when it has pixels.
    let header = |kind: &[u8; 4]| {
        chunks(bytes)
            .take_while(|c| !matches!(c.0, b"IDAT" | b"fdAT"))
            .filter(|c| c.0 == kind)
            .last()
            .map(|c| &bytes[c.1])
    };
    if color == 3 && header(b"PLTE").is_none() {
        return Err("a palette image without PLTE".to_owned());
    }
    let key = header(b"tRNS").filter(|_| matches!(color, 0 | 2));
    let options = DecoderOptions::default()
        .png_set_strip_to_8bit(depth != 16 || key.is_none())
        .png_set_add_alpha_channel(key.is_none() && (color != 0 || depth >= 8));
    let mut decoder = PngDecoder::new_with_options(ZCursor::new(&*file), options);
    decoder.decode_headers().map_err(|e| format!("{e:?}"))?;
    let (width, height) = decoder.dimensions().ok_or("no dimensions")?;
    let samples = decoder.decode().map_err(|e| format!("{e:?}"))?;
    let rgba = match (samples, decoder.colorspace()) {
        (DecodingResult::U16(samples), _) => {
            expand_16(&samples, key.ok_or("no tRNS")?, color == 0)?
        }
        (DecodingResult::U8(samples), Some(ColorSpace::RGBA)) => samples,
        (DecodingResult::U8(samples), Some(ColorSpace::LumaA)) => samples
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|&[l, a]| [l, l, l, a])
            .collect(),
        (DecodingResult::U8(samples), Some(ColorSpace::Luma)) => {
            samples.iter().flat_map(|&l| [l, l, l, 255]).collect()
        }
        (_, other) => return Err(format!("unexpected colorspace {other:?}")),
    };
    Ok((width, height, rgba))
}

/// The type and the place of the body of each chunk up to `IEND`, where the decoder stops too.
fn chunks(bytes: &[u8]) -> impl Iterator<Item = (&[u8; 4], Range<usize>)> {
    let mut at = 8;
    std::iter::from_fn(move || {
        let len = u32::from_be_bytes(*bytes.get(at..)?.first_chunk()?) as usize;
        let kind = bytes.get(at + 4..)?.first_chunk::<4>()?;
        let body = at + 8..at + 8 + len;
        at = body.end + 4;
        (kind != b"IEND" && body.end <= bytes.len()).then_some((kind, body))
    })
    .fuse()
}

/// 16-bit gray or RGB samples (`zune-png` adds an alpha sample, ignored here) to RGBA8: the
/// samples equal to the `tRNS` colour at full depth are transparent (PNG Third Edition §11.3.1.1).
fn expand_16(samples: &[u16], key: &[u8], gray: bool) -> Result<Vec<u8>, String> {
    let (key, rest) = key.as_chunks::<2>();
    let key: Vec<u16> = key.iter().map(|&k| u16::from_be_bytes(k)).collect();
    let alpha = |transparent: bool| if transparent { 0 } else { 255 };
    let high = |sample: u16| sample.to_be_bytes()[0];
    match key[..] {
        [k] if gray && rest.is_empty() => Ok(samples
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|&[l, _]| [high(l), high(l), high(l), alpha(l == k)])
            .collect()),
        [kr, kg, kb] if !gray && rest.is_empty() => Ok(samples
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|&[r, g, b, _]| [high(r), high(g), high(b), alpha([r, g, b] == [kr, kg, kb])])
            .collect()),
        _ => Err("a tRNS chunk of the wrong length".to_owned()),
    }
}

#[cfg(test)]
#[path = "png_tests.rs"]
mod tests;
