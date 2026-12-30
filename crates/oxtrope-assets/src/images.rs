//! The image decoder and the image table. Decoding is pure CPU work on bytes (the `io` pool calls
//! it); the table lives on the JS/GL thread.

use std::collections::HashMap;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use image_webp::WebPDecoder;
use oxtrope_core::{
    DecodedFormat, ErrorContext, ImagePixels, PipelineError, PixelData, missing_folder,
};
use zune_core::bytestream::ZCursor;
use zune_core::colorspace::ColorSpace;
use zune_core::options::DecoderOptions;
use zune_jpeg::JpegDecoder;

use crate::color::{ImageColor, png_chunks};
use crate::convert::Converted;
use crate::orient::{exif_orientation, orient};
use crate::png;

/// A decoded image: its pixels, oriented by its EXIF orientation, and its colour description, kept
/// as decoded (the converting consumers convert, `convert::to_srgb`).
#[derive(Debug, Clone, PartialEq)]
pub struct DecodedImage {
    pub pixels: ImagePixels,
    pub color: ImageColor,
}

/// Reads an asset file (`read_asset`, `decode_images`): a path that does not exist, has a file as a parent
/// or names a directory is a scene error (code 1); any other read error is `Io` (code 4).
pub fn read_file(path: &Path) -> Result<Vec<u8>, PipelineError> {
    std::fs::read(path).map_err(|source| match source.kind() {
        std::io::ErrorKind::NotFound
        | std::io::ErrorKind::NotADirectory
        | std::io::ErrorKind::IsADirectory => PipelineError::Scene {
            ctx: ErrorContext::default(),
            msg: format!("file {}: {source}{}", path.display(), missing_folder(path)),
        },
        _ => PipelineError::Io {
            path: path.to_owned(),
            source,
        },
    })
}

/// Decodes a file (`decode_images` with a path, and the transparent re-decode).
pub fn decode_file(path: &Path) -> Result<DecodedImage, PipelineError> {
    let bytes = read_file(path).map_err(|e| match e {
        PipelineError::Scene { ctx, msg } => PipelineError::Scene {
            ctx,
            msg: format!("image {msg}"),
        },
        e => e,
    })?;
    decode(&bytes, &path.display().to_string())
}

/// Decodes `.jpg`, `.png` or `.webp` bytes, told apart by their signature. HEIC, AVIF and SVG bytes
/// are a usage error (code 2, `refusal`; the engine's callers rasterize an SVG image before it gets
/// here); any other unknown or broken image is a scene error (code 1); `what` names it in the
/// message. A Radiance `.hdr` is not decoded by the engine: three.js `HDRLoader` parses its bytes
/// from `FileLoader`. The EXIF orientation is applied here and the colour description kept.
pub fn decode(bytes: &[u8], what: &str) -> Result<DecodedImage, PipelineError> {
    if let Some(why) = refusal(bytes) {
        return Err(PipelineError::usage(format!("image {what}: {why}")));
    }
    let result = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        decode_png(bytes)
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        decode_jpeg(bytes)
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        decode_webp(bytes)
    } else if bytes.starts_with(b"#?RADIANCE") || bytes.starts_with(b"#?RGBE") {
        Err(
            "a Radiance HDR image is not decoded by the engine; load it with three's HDRLoader"
                .to_owned(),
        )
    } else {
        Err("not a PNG, JPEG or WebP image".to_owned())
    };
    result.map_err(|why| PipelineError::Scene {
        ctx: ErrorContext::default(),
        msg: format!("image {what}: {why}"),
    })
}

/// Why `bytes` are refused with code 2, by their signature (Oxtrope's rule): an ISO BMFF `ftyp` box
/// (`ftyp_brands`) whose brands name AVIF (`avif`, `avis`, `avio`) or HEIF (`heic`, `heix`, `heim`,
/// `heis`, `hevc`, `hevx`, `hevm`, `hevs`, and the generic `mif1`, `mif2`, `msf1`; HEIC in the
/// message): a specific major brand decides, else the first AVIF compatible brand, else any HEIF one;
/// an SVG document (`svg_signature`). The rule and the messages are the DOM backend's too
/// (`@oxtrope/2d` `imageRefusal`).
fn refusal(bytes: &[u8]) -> Option<&'static str> {
    const HEIC: &str =
        "HEIC images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
    const AVIF: &str =
        "AVIF images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
    const SVG: &str = "SVG files are not decoded to pixels; draw an SVG file as a Sprite src or an SVG <image href>, or with <Svg>";
    if let Some((major, compatible)) = ftyp_brands(bytes) {
        let avif = |b: &[u8]| matches!(b, b"avif" | b"avis" | b"avio");
        let generic = |b: &[u8]| matches!(b, b"mif1" | b"mif2" | b"msf1");
        let heif = |b: &[u8]| {
            generic(b)
                || matches!(
                    b,
                    b"heic" | b"heix" | b"heim" | b"heis" | b"hevc" | b"hevx" | b"hevm" | b"hevs"
                )
        };
        if avif(major) {
            return Some(AVIF);
        }
        if heif(major) && !generic(major) {
            return Some(HEIC);
        }
        let brands = || compatible.iter().map(|b| b.as_slice());
        if brands().any(avif) {
            return Some(AVIF);
        }
        if heif(major) || brands().any(heif) {
            return Some(HEIC);
        }
        return None;
    }
    svg_signature(bytes).then_some(SVG)
}

/// The compatible brands of an `ftyp` box are read up to this many bytes into the file.
const FTYP_READ: usize = 256;

/// The major brand and the compatible brands of a leading ISO BMFF `ftyp` box (ISO/IEC 14496-12
/// §4.3); the minor version is skipped. The compatible brands end at the box size, at
/// `FTYP_READ` bytes and at the end of the bytes; a box size below 16 (0 included) gives the
/// major brand only. `None` without such a box.
fn ftyp_brands(bytes: &[u8]) -> Option<(&[u8], &[[u8; 4]])> {
    if bytes.get(4..8)? != b"ftyp" {
        return None;
    }
    let major = bytes.get(8..12)?;
    let size = u32::from_be_bytes(bytes.get(0..4)?.try_into().ok()?) as usize;
    let end = size.min(FTYP_READ).min(bytes.len());
    let compatible = bytes.get(16..end).unwrap_or_default().as_chunks::<4>().0;
    Some((major, compatible))
}

/// The prolog of an SVG file is read up to this many bytes.
const SVG_READ: usize = 64 * 1024;

/// An SVG document by its first bytes (Oxtrope's rule): after an optional UTF-8 BOM, the prolog
/// (ASCII whitespace, `<?…?>`, `<!--…-->`, `<!DOCTYPE …>` with its internal subset) within the
/// first `SVG_READ` bytes, the first start tag is `<svg` followed by whitespace, `>` or `/`.
pub fn svg_signature(bytes: &[u8]) -> bool {
    let text = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    let head = &text[..text.len().min(SVG_READ)];
    let find = |from: usize, needle: &[u8]| {
        head.get(from..)?
            .windows(needle.len())
            .position(|w| w == needle)
            .map(|i| from + i + needle.len())
    };
    let mut i = 0;
    loop {
        while head.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        let rest = &head[i.min(head.len())..];
        let next = if rest.starts_with(b"<?") {
            find(i + 2, b"?>")
        } else if rest.starts_with(b"<!--") {
            find(i + 4, b"-->")
        } else if rest.starts_with(b"<!DOCTYPE") {
            let mut depth = 0usize;
            rest.iter().enumerate().find_map(|(k, &b)| {
                match b {
                    b'[' => depth += 1,
                    b']' => depth = depth.saturating_sub(1),
                    b'>' if depth == 0 => return Some(i + k + 1),
                    _ => {}
                }
                None
            })
        } else {
            break;
        };
        match next {
            Some(n) => i = n,
            None => return false,
        }
    }
    let rest = &head[i.min(head.len())..];
    rest.starts_with(b"<svg")
        && rest
            .get(4)
            .is_some_and(|&b| b.is_ascii_whitespace() || b == b'>' || b == b'/')
}

fn dims(d: Option<(usize, usize)>) -> Result<(u32, u32), String> {
    let (w, h) = d.ok_or("no dimensions")?;
    let w = u32::try_from(w).map_err(|_| "width out of range")?;
    let h = u32::try_from(h).map_err(|_| "height out of range")?;
    Ok((w, h))
}

/// `png::rgba8`; `eXIf` and the colour chunks (`cICP`, `iCCP`, `sRGB`, `gAMA`, `cHRM`) from the
/// chunk walk.
fn decode_png(bytes: &[u8]) -> Result<DecodedImage, String> {
    let chunks = png_chunks(bytes);
    // The `iCCP` profile is inflated here, within `MAX_ICC_BYTES`; the pixel decoder gets the file
    // without its `iCCP` chunks, so it never inflates one itself.
    let stripped: Vec<u8>;
    let pixels = if chunks.iccp_chunks.is_empty() {
        bytes
    } else {
        let mut keep = Vec::with_capacity(bytes.len());
        let mut at = 0;
        for r in &chunks.iccp_chunks {
            keep.extend_from_slice(&bytes[at..r.start]);
            at = r.end;
        }
        keep.extend_from_slice(&bytes[at..]);
        stripped = keep;
        &stripped
    };
    let (width, height, rgba) = png::rgba8(pixels)?;
    let (width, height) = dims(Some((width, height)))?;
    let color = chunks.color();
    oriented(width, height, rgba, chunks.exif.as_deref(), color)
}

/// `jpeg_set_out_colorspace(ColorSpace::RGBA)` → RGBA8.
fn decode_jpeg(bytes: &[u8]) -> Result<DecodedImage, String> {
    let options = DecoderOptions::default().jpeg_set_out_colorspace(ColorSpace::RGBA);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(bytes), options);
    decoder.decode_headers().map_err(|e| format!("{e:?}"))?;
    let (width, height) = dims(decoder.dimensions())?;
    if decoder.output_colorspace() != Some(ColorSpace::RGBA) {
        return Err(format!(
            "unexpected colorspace {:?}",
            decoder.output_colorspace()
        ));
    }
    let rgba = decoder.decode().map_err(|e| format!("{e:?}"))?;
    // `APP1` `Exif` (after its prefix) and the `APP2` `ICC_PROFILE` chunks in sequence order; such
    // chunks that do not assemble into a profile are an unreadable one.
    let color = match decoder.icc_profile() {
        None if jpeg_has_icc(bytes) => ImageColor::unreadable("JPEG APP2"),
        icc => ImageColor::of_icc(icc),
    };
    oriented(
        width,
        height,
        rgba,
        decoder.exif().map(Vec::as_slice),
        color,
    )
}

/// Whether a JPEG has an `APP2` `ICC_PROFILE` segment before its first scan.
fn jpeg_has_icc(bytes: &[u8]) -> bool {
    let mut at = 2;
    while let Some(&[0xff, marker, hi, lo]) = bytes.get(at..at + 4) {
        match marker {
            // Fill bytes before a marker.
            0xff => at += 1,
            // Start of scan, end of image: no more headers.
            0xda | 0xd9 => return false,
            // Markers without a length.
            0x01 | 0xd0..=0xd7 => at += 2,
            _ => {
                let len = usize::from(u16::from_be_bytes([hi, lo]));
                if marker == 0xe2 && bytes.get(at + 4..at + 16) == Some(b"ICC_PROFILE\0") {
                    return true;
                }
                at += 2 + len;
            }
        }
    }
    false
}

/// Lossy or lossless, with or without alpha → RGBA8, no premultiply (no alpha: `A = 255`); an
/// animated file → its first frame.
fn decode_webp(bytes: &[u8]) -> Result<DecodedImage, String> {
    let mut decoder = WebPDecoder::new(Cursor::new(bytes)).map_err(|e| format!("{e:?}"))?;
    let (width, height) = decoder.dimensions();
    // The zune decoders' size limit, checked before any allocation: image-webp sizes a VP8X
    // canvas as a u32 and would overflow past it.
    let limits = DecoderOptions::default();
    if width as usize > limits.max_width() || height as usize > limits.max_height() {
        return Err(format!(
            "{width}x{height} is over the {}x{} limit",
            limits.max_width(),
            limits.max_height()
        ));
    }
    let len = decoder
        .output_buffer_size()
        .ok_or("image too large to decode")?;
    let mut samples = vec![0; len];
    // An animated file's `read_image` is its first frame on a transparent black canvas.
    decoder
        .read_image(&mut samples)
        .map_err(|e| format!("{e:?}"))?;
    let rgba = if decoder.has_alpha() {
        samples
    } else {
        samples
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|&[r, g, b]| [r, g, b, 255])
            .collect()
    };
    // The `EXIF` and `ICCP` chunks of an extended file; an unreadable chunk counts as none
    // (the profile: as unreadable, below).
    decoder.set_memory_limit(crate::color::MAX_ICC_BYTES);
    let exif = decoder.exif_metadata().ok().flatten();
    let color = match decoder.icc_profile() {
        Ok(icc) => ImageColor::of_icc(icc),
        Err(e) => ImageColor::unreadable(&format!("WebP ICCP: {e:?}")),
    };
    oriented(width, height, rgba, exif.as_deref(), color)
}

/// The decoded samples as the EXIF orientation of `exif` shows them.
fn oriented(
    width: u32,
    height: u32,
    rgba: Vec<u8>,
    exif: Option<&[u8]>,
    color: ImageColor,
) -> Result<DecodedImage, String> {
    check_len(width, height, rgba.len())?;
    let (width, height, rgba) = match exif.and_then(exif_orientation) {
        Some(o) if o > 1 => orient(o, width, height, &rgba),
        _ => (width, height, rgba),
    };
    Ok(DecodedImage {
        pixels: ImagePixels {
            width,
            height,
            data: PixelData::Rgba8(rgba),
        },
        color,
    })
}

fn check_len(width: u32, height: u32, len: usize) -> Result<(), String> {
    let want = width as usize * height as usize * 4;
    if len == want {
        Ok(())
    } else {
        Err(format!("{len} samples for {width}x{height} RGBA"))
    }
}

/// What JS learns about a decoded image (`NativeImageHandle`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImageInfo {
    pub id: u32,
    pub width: u32,
    pub height: u32,
    pub format: DecodedFormat,
}

#[derive(Debug)]
struct ImageEntry {
    /// `None` for an image decoded from bytes (`blob:`): it cannot be decoded again, so it is
    /// removed (`forget`) only when its `BareImage` is collected.
    path: Option<PathBuf>,
    width: u32,
    height: u32,
    format: DecodedFormat,
    /// The colour description: kept with the metadata, also while the pixels are released.
    color: ImageColor,
    pixels: Option<Arc<ImagePixels>>,
    /// The converting consumers' pixels, made at the first such use of a description not equivalent
    /// to sRGB and dropped with `pixels`: the converted pixels, or why they are not converted (the
    /// raw pixels are drawn then).
    srgb: Option<Result<Arc<ImagePixels>, String>>,
    /// Its pixels went to a consumer that keeps its own copy or reads them again on demand: a
    /// `texImage2D` upload or a packet layer ([`ImageTable::release_consumed`]).
    consumed: bool,
}

/// The image table: id → entry. Read and changed only on the JS/GL thread.
#[derive(Debug, Default)]
pub struct ImageTable {
    entries: HashMap<u32, ImageEntry>,
    next_id: u32,
    /// The path index: a file → the entry registered for it last. `submit_packet` resolves its
    /// `Sprite` sources and `<image href>` files through it ([`ImageTable::file`]), so a file has
    /// one copy of its pixels however it is drawn, under the release rule of [`ImageTable::release`].
    by_path: HashMap<PathBuf, u32>,
}

impl ImageTable {
    /// Registers decoded pixels and their colour description; ids start at 1 and are never reused
    /// within a session.
    pub fn insert(
        &mut self,
        path: Option<PathBuf>,
        pixels: Arc<ImagePixels>,
        color: ImageColor,
    ) -> ImageInfo {
        self.next_id += 1;
        if let Some(path) = &path {
            self.by_path.insert(path.clone(), self.next_id);
        }
        let info = ImageInfo {
            id: self.next_id,
            width: pixels.width,
            height: pixels.height,
            format: pixels.format(),
        };
        self.entries.insert(
            info.id,
            ImageEntry {
                path,
                width: info.width,
                height: info.height,
                format: info.format,
                color,
                pixels: Some(pixels),
                srgb: None,
                consumed: false,
            },
        );
        info
    }

    /// The file an entry came from (`None` for bytes) and its colour description; `None` for an
    /// unknown id.
    pub fn source(&self, id: u32) -> Option<(Option<&Path>, &ImageColor)> {
        self.entries.get(&id).map(|e| (e.path.as_deref(), &e.color))
    }

    /// The pixels of `id`; released pixels are decoded again from the entry's `path`. An unknown id
    /// is a `Usage` error; a file that changed its size or format since the first decode is a scene
    /// error.
    pub fn pixels(&mut self, id: u32) -> Result<Arc<ImagePixels>, PipelineError> {
        let entry = self
            .entries
            .get_mut(&id)
            .ok_or_else(|| PipelineError::usage(format!("no image {id} in this session")))?;
        if let Some(pixels) = &entry.pixels {
            return Ok(Arc::clone(pixels));
        }
        let path = entry.path.as_deref().ok_or_else(|| {
            PipelineError::internal(format!("image {id} from bytes has no pixels"))
        })?;
        let pixels = Arc::new(decode_file(path)?.pixels);
        if (pixels.width, pixels.height, pixels.format())
            != (entry.width, entry.height, entry.format)
        {
            return Err(PipelineError::Scene {
                ctx: ErrorContext::default(),
                msg: format!(
                    "image {} changed on disk since it was first decoded",
                    path.display()
                ),
            });
        }
        // The one sign of a successful re-decode: a frame that waits for one shows it at `verbose`.
        oxtrope_core::log::write_line(
            oxtrope_core::log::Level::Verbose,
            &format!(
                "oxtrope: image {} decoded again from its file",
                path.display()
            ),
        );
        entry.pixels = Some(Arc::clone(&pixels));
        Ok(pixels)
    }

    /// The pixels of `id` as a converting consumer draws them: an sRGB or equivalent image's own
    /// pixels (no pass over them), else its pixels converted to sRGB, made once and kept with the
    /// entry's pixels; with the reason when they are not converted (the warning's), and then its own
    /// pixels. The conversion's rows run on `pool`, the io pool, while the calling thread waits.
    /// Errors as [`ImageTable::pixels`].
    pub fn srgb(
        &mut self,
        id: u32,
        pool: &rayon::ThreadPool,
    ) -> Result<(Arc<ImagePixels>, Option<String>), PipelineError> {
        let raw = self.pixels(id)?;
        let entry = self.entries.get_mut(&id).expect("pixels() found it");
        if entry.color.is_srgb() {
            return Ok((raw, None));
        }
        let made = entry.srgb.get_or_insert_with(|| {
            match crate::convert::to_srgb_on(&raw, &entry.color, pool) {
                Converted::Same => Ok(Arc::clone(&raw)),
                Converted::Pixels(p) => Ok(Arc::new(p)),
                Converted::NotConverted(why) => Err(why),
            }
        });
        Ok(match made {
            Ok(p) => (Arc::clone(p), None),
            Err(why) => (raw, Some(why.clone())),
        })
    }

    /// Why the converting consumers draw `id` without conversion, once [`ImageTable::srgb`] found
    /// out; `None` for an sRGB image, a converted one, or before.
    pub fn unconverted(&self, id: u32) -> Option<&str> {
        match self.entries.get(&id)?.srgb.as_ref()? {
            Err(why) => Some(why),
            Ok(_) => None,
        }
    }

    /// The entry of the file at `path` (`submit_packet` resolves a file through the table): by the
    /// path index, its pixels decoded again from the file when they were released, else the file
    /// decoded and registered as a new entry, which [`ImageTable::release`] may release like any
    /// entry from a file. Errors as [`decode_file`] and [`ImageTable::pixels`].
    pub fn file(&mut self, path: &Path) -> Result<(u32, Arc<ImagePixels>), PipelineError> {
        if let Some(&id) = self.by_path.get(path) {
            return Ok((id, self.pixels(id)?));
        }
        let decoded = decode_file(path)?;
        let pixels = Arc::new(decoded.pixels);
        let info = self.insert(Some(path.to_path_buf()), Arc::clone(&pixels), decoded.color);
        Ok((info.id, pixels))
    }

    /// `release_image`: an entry from a file drops its pixels and keeps the metadata and `path`
    /// (decoded again on demand). An entry decoded from bytes has nothing to decode again from, so
    /// it is left as it is: a live `BareImage` keeps working. An unknown id is ignored (idempotent,
    /// never fails).
    pub fn release(&mut self, id: u32) {
        if let Some(entry) = self.entries.get_mut(&id)
            && entry.path.is_some()
        {
            entry.pixels = None;
            entry.srgb = None;
        }
    }

    /// `forget_image`, only for the finalizer once the entry's `BareImage` was collected: removes
    /// an entry decoded from bytes for good. An entry from a file is left as it is (the finalizer
    /// never sees one; its memory belongs to `release`). An unknown id is ignored (idempotent,
    /// never fails).
    pub fn forget(&mut self, id: u32) {
        if self.entries.get(&id).is_some_and(|e| e.path.is_none()) {
            self.entries.remove(&id);
        }
    }

    /// Marks `id` as consumed: its pixels went to the GPU (`texImage2D`) or to a packet layer
    /// (`submit_packet`). An unknown id is ignored.
    pub fn consume(&mut self, id: u32) {
        if let Some(entry) = self.entries.get_mut(&id) {
            entry.consumed = true;
        }
    }

    /// The Governor's release at the Soft level: every entry from a file that was consumed (uploaded
    /// by `texImage2D`, or drawn by a packet, path-index entries of files JS never loaded included)
    /// drops its pixels, as [`ImageTable::release`] does, except those in `keep` (the last packet's
    /// own). Entries decoded from bytes and entries loaded but not yet consumed (a scene that decoded
    /// ahead of a later shot) stay. Returns how many released.
    pub fn release_consumed(&mut self, keep: &std::collections::HashSet<u32>) -> usize {
        let mut released = 0;
        for (id, entry) in &mut self.entries {
            if entry.consumed
                && entry.path.is_some()
                && entry.pixels.is_some()
                && !keep.contains(id)
            {
                entry.pixels = None;
                entry.srgb = None;
                released += 1;
            }
        }
        released
    }

    /// Whether `id` holds its pixels in memory now.
    pub fn is_resident(&self, id: u32) -> bool {
        self.entries.get(&id).is_some_and(|e| e.pixels.is_some())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;
    use std::collections::HashSet;

    fn testdata(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("testdata")
            .join(name)
    }

    fn rgba8_of(name: &str) -> (u32, u32, Vec<u8>) {
        let px = decode_file(&testdata(name)).unwrap().pixels;
        let PixelData::Rgba8(bytes) = px.data;
        (px.width, px.height, bytes)
    }

    #[test]
    fn png_color_types_come_back_as_straight_rgba8() {
        assert_eq!(
            rgba8_of("rgba.png"),
            (
                2,
                2,
                vec![
                    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 128
                ]
            )
        );
        assert_eq!(
            rgba8_of("rgb.png"),
            (2, 1, vec![10, 20, 30, 255, 40, 50, 60, 255])
        );
        assert_eq!(
            rgba8_of("gray.png"),
            (2, 1, vec![0, 0, 0, 255, 200, 200, 200, 255])
        );
        assert_eq!(
            rgba8_of("palette.png"),
            (2, 1, vec![255, 0, 0, 255, 0, 255, 0, 0])
        );
        // 16 bits stripped to 8.
        assert_eq!(rgba8_of("rgb16.png"), (1, 1, vec![255, 128, 0, 255]));
    }

    #[test]
    fn rows_are_top_down() {
        assert_eq!(
            rgba8_of("top-bottom.png"),
            (1, 2, vec![255, 0, 0, 255, 0, 0, 255, 255])
        );
    }

    #[test]
    fn jpeg_comes_back_as_rgba8() {
        let (w, h, bytes) = rgba8_of("flat.jpg");
        assert_eq!((w, h, bytes.len()), (8, 8, 8 * 8 * 4));
        for px in bytes.as_chunks::<4>().0 {
            for (got, want) in px.iter().zip([200u8, 100, 50, 255]) {
                assert!(got.abs_diff(want) <= 4, "{px:?}");
            }
        }
    }

    /// A 16×16 lossy file: rows 0..8 are `top`, rows 8..16 `bottom` in the source. Colors within
    /// `tol` (YUV 4:2:0); rows 6..10 skipped (upsampled chroma blends across the edge); alpha exact
    /// (its plane is lossless).
    fn assert_lossy_halves(name: &str, top: [u8; 4], bottom: [u8; 4], tol: u8) {
        let (w, h, bytes) = rgba8_of(name);
        assert_eq!((w, h, bytes.len()), (16, 16, 16 * 16 * 4));
        for (i, px) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let want = match i / 16 {
                0..6 => top,
                10.. => bottom,
                _ => continue,
            };
            assert_eq!(px[3], want[3], "alpha of pixel {i}: {px:?}");
            for (got, want) in px[..3].iter().zip(&want[..3]) {
                assert!(got.abs_diff(*want) <= tol, "pixel {i}: {px:?}");
            }
        }
    }

    // The `.webp` fixtures were made with libwebp 1.6.0 tools from PAM sources holding the pixels
    // the tests expect:
    // `cwebp -q 100` (lossy.webp), `cwebp -q 100 -exact` (lossy-alpha.webp, VP8X + ALPH + VP8),
    // `cwebp -lossless -exact` (lossless-alpha.webp, VP8L) and
    // `img2webp -lossless -exact -d 100 frame1.pam frame2.pam` (animated.webp; frame 2 is 2×2 of
    // (9, 9, 9, 255), ANIM background hint 0xFFFFFFFF).

    #[test]
    fn lossy_webp_without_alpha_comes_back_as_opaque_rgba8_top_down() {
        assert_lossy_halves("lossy.webp", [200, 100, 50, 255], [40, 90, 160, 255], 3);
    }

    #[test]
    fn lossy_webp_with_alpha_keeps_straight_alpha() {
        assert_lossy_halves(
            "lossy-alpha.webp",
            [200, 100, 50, 128],
            [40, 90, 160, 255],
            3,
        );
    }

    #[test]
    fn lossless_webp_with_alpha_is_exact_and_not_premultiplied() {
        // `-exact` keeps the color under alpha 0: premultiplying would zero it.
        assert_eq!(
            rgba8_of("lossless-alpha.webp"),
            (
                2,
                2,
                vec![255, 0, 0, 255, 0, 255, 0, 128, 10, 20, 30, 64, 0, 0, 255, 0]
            )
        );
    }

    #[test]
    fn animated_webp_comes_back_as_its_first_frame() {
        assert_eq!(
            rgba8_of("animated.webp"),
            (
                2,
                2,
                vec![
                    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 128, 255, 255, 255, 255
                ]
            )
        );
    }

    #[test]
    fn broken_webp_is_a_scene_error_naming_the_file() {
        let t = TestDir::new();
        // animated.webp: frame 1 is bytes 44..106; a cut in frame 2 still leaves a whole first frame.
        for (name, cuts) in [
            ("lossless-alpha.webp", [12, 30, 64]),
            ("lossy.webp", [12, 30, 74]),
            ("lossy-alpha.webp", [12, 30, 120]),
            ("animated.webp", [12, 30, 90]),
        ] {
            let bytes = std::fs::read(testdata(name)).unwrap();
            for len in cuts {
                let file = t.path().join(format!("cut-{len}-{name}"));
                std::fs::write(&file, &bytes[..len]).unwrap();
                let e = decode_file(&file).unwrap_err();
                assert_eq!(e.code(), "OX_SCENE", "{}: {e}", file.display());
                assert!(e.to_string().contains(&*file.to_string_lossy()), "{e}");
            }
        }
        // A VP8X canvas (bytes 24..30: width - 1, height - 1, 24-bit LE) over the zune limit per
        // side: refused before any allocation (32768² would wrap image-webp's u32 canvas size).
        for (name, canvas, label) in [
            (
                "animated.webp",
                [0xff, 0x7f, 0, 0xff, 0x7f, 0],
                "32768x32768",
            ),
            ("lossy-alpha.webp", [0x00, 0x40, 0, 0x0f, 0, 0], "16385x16"),
            ("lossy-alpha.webp", [0x0f, 0, 0, 0x00, 0x40, 0], "16x16385"),
        ] {
            let mut bytes = std::fs::read(testdata(name)).unwrap();
            bytes[24..30].copy_from_slice(&canvas);
            let file = t.path().join(format!("{label}-{name}"));
            std::fs::write(&file, &bytes).unwrap();
            let e = decode_file(&file).unwrap_err();
            assert_eq!(e.code(), "OX_SCENE", "{}: {e}", file.display());
            let msg = e.to_string();
            assert!(
                msg.contains(&*file.to_string_lossy()) && msg.contains(label),
                "{msg}"
            );
        }
        // A RIFF container that is not WebP is an unknown image.
        let e = decode(b"RIFF\x04\0\0\0WAVE", "a.wav").unwrap_err();
        assert_eq!(e.code(), "OX_SCENE");
        assert!(
            e.to_string().contains("not a PNG, JPEG or WebP image"),
            "{e}"
        );
    }

    #[test]
    fn radiance_hdr_is_not_decoded_and_the_error_names_hdrloader() {
        // `.hdr` is parsed by three.js `HDRLoader` from the `FileLoader` bytes.
        let e = decode_file(&testdata("sky.hdr")).unwrap_err();
        assert_eq!(e.code(), "OX_SCENE");
        let msg = e.to_string();
        assert!(
            msg.contains("sky.hdr") && msg.contains("HDRLoader"),
            "{msg}"
        );
    }

    #[test]
    fn unknown_or_broken_images_missing_files_and_directories_are_scene_errors() {
        let e = decode(b"GIF89a....", "x.gif").unwrap_err();
        assert_eq!(e.code(), "OX_SCENE");
        assert!(e.to_string().contains("x.gif"), "{e}");
        let mut png = std::fs::read(testdata("rgba.png")).unwrap();
        png.truncate(30);
        assert_eq!(decode(&png, "cut.png").unwrap_err().code(), "OX_SCENE");
        let e = decode_file(&testdata("missing.png")).unwrap_err();
        assert_eq!(e.code(), "OX_SCENE");
        assert!(e.to_string().contains("missing.png"), "{e}");
        assert_eq!(read_file(&testdata("")).unwrap_err().code(), "OX_SCENE");
        assert_eq!(
            read_file(&testdata("rgba.png/x")).unwrap_err().code(),
            "OX_SCENE"
        );
    }

    /// An ISO BMFF `ftyp` box with `major` and the `compatible` brands, then an empty `meta`
    /// box: the signature of a HEIF file (ISO/IEC 23008-12) and of AVIF, Oxtrope's own bytes.
    fn ftyp(major: &[u8; 4], compatible: &[&[u8; 4]]) -> Vec<u8> {
        let size = 16 + 4 * compatible.len();
        let mut b = (size as u32).to_be_bytes().to_vec();
        b.extend_from_slice(b"ftyp");
        b.extend_from_slice(major);
        b.extend_from_slice(&[0; 4]);
        for c in compatible {
            b.extend_from_slice(*c);
        }
        b.extend_from_slice(&[0, 0, 0, 12]);
        b.extend_from_slice(b"meta");
        b.extend_from_slice(&[0; 4]);
        b
    }

    /// The pixel decoder reports code 2 for HEIC, AVIF and SVG by signature. SVG has its own
    /// rendering path. HEIF without an AVIF brand counts as HEIC. Other ISO BMFF files (an `.mp4`)
    /// and XML that is not SVG stay code 1.
    #[test]
    fn heic_avif_and_svg_are_usage_errors_naming_the_format() {
        const HEIC: &str = "HEIC images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
        const AVIF: &str = "AVIF images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
        const SVG: &str = "SVG files are not decoded to pixels; draw an SVG file as a Sprite src or an SVG <image href>, or with <Svg>";
        let cases: Vec<(Vec<u8>, &str)> = vec![
            (ftyp(b"heic", &[b"mif1", b"heic"]), HEIC),
            (ftyp(b"heix", &[]), HEIC),
            (ftyp(b"mif1", &[b"heic"]), HEIC),
            (ftyp(b"msf1", &[b"hevc"]), HEIC),
            (ftyp(b"mif1", &[]), HEIC),
            (ftyp(b"mif2", &[b"hevs"]), HEIC),
            (ftyp(b"hevm", &[]), HEIC),
            (ftyp(b"hevs", &[]), HEIC),
            (ftyp(b"avio", &[]), AVIF),
            (ftyp(b"mif2", &[b"avio"]), AVIF),
            (ftyp(b"avif", &[b"mif1", b"miaf"]), AVIF),
            (ftyp(b"avis", &[]), AVIF),
            (ftyp(b"mif1", &[b"avif", b"miaf"]), AVIF),
            (b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>".to_vec(), SVG),
            (
                b"\xef\xbb\xbf \n<?xml version=\"1.0\"?>\n<!-- a comment -->\n<!DOCTYPE svg>\n<svg\tviewBox=\"0 0 1 1\"></svg>".to_vec(),
                SVG,
            ),
        ];
        for (bytes, why) in &cases {
            // The name does not decide: a `.png` name with HEIC bytes is HEIC.
            let e = decode(bytes, "a.png").unwrap_err();
            assert_eq!(e.code(), "OX_USAGE", "{e}");
            assert_eq!(e.to_string(), format!("usage: image a.png: {why}"));
        }
        for other in [
            ftyp(b"isom", &[b"mp41"]),
            b"<?xml version=\"1.0\"?><html/>".to_vec(),
            b"<svgx/>".to_vec(),
            // The first start tag decides: HTML with an inline <svg>, an <svg> in a comment.
            b"<html><body><svg/></body></html>".to_vec(),
            b"<!-- <svg> --><html/>".to_vec(),
            b"<?xml version=\"1.0\"?><!-- unclosed <svg>".to_vec(),
        ] {
            assert_eq!(decode(&other, "b").unwrap_err().code(), "OX_SCENE");
        }
        // A doctype with an internal subset, then the root.
        let doctype = b"<!DOCTYPE svg [ <!ENTITY a \"<b>\"> ]>\n<svg/>";
        assert_eq!(decode(doctype, "c").unwrap_err().code(), "OX_USAGE");
        // The box size: below 16 (0 included) only the major brand counts; a huge size stops at
        // 256 bytes and at the end of the bytes.
        let mut zero = ftyp(b"isom", &[b"avif"]);
        zero[..4].copy_from_slice(&0u32.to_be_bytes());
        assert_eq!(decode(&zero, "d").unwrap_err().code(), "OX_SCENE");
        zero[8..12].copy_from_slice(b"heic");
        assert_eq!(refusal(&zero), Some(HEIC));
        assert_eq!(refusal(&ftyp(b"heic", &[])[..12]), Some(HEIC));
        let mut huge = ftyp(b"isom", &[b"avif"]);
        huge[..4].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(refusal(&huge), Some(AVIF));
        let mut far = ftyp(b"isom", &[b"mp41"; 60]);
        far.extend_from_slice(b"avif");
        let size = far.len() as u32;
        far[..4].copy_from_slice(&size.to_be_bytes());
        assert_eq!(refusal(&far), None, "a brand past 256 bytes is not read");
    }

    /// The upright picture of `testdata/orient` (make.py there): 24×16, six flat 8×8 blocks.
    const UPRIGHT: [[[u8; 3]; 3]; 2] = [
        [[220, 40, 40], [40, 200, 60], [40, 60, 220]],
        [[230, 210, 40], [200, 40, 200], [40, 200, 210]],
    ];

    /// Asserts that `px` is the upright picture: every pixel within `tol` of its block's colour,
    /// opaque.
    fn assert_upright(px: &ImagePixels, tol: u8, what: &str) {
        assert_eq!((px.width, px.height), (24, 16), "{what}: oriented size");
        let PixelData::Rgba8(bytes) = &px.data;
        for (i, p) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let (x, y) = (i % 24, i / 24);
            let want = UPRIGHT[y / 8][x / 8];
            assert_eq!(p[3], 255, "{what}: alpha at ({x}, {y})");
            for (got, want) in p[..3].iter().zip(want) {
                assert!(
                    got.abs_diff(want) <= tol,
                    "{what}: ({x}, {y}) is {p:?}, not {want:?}"
                );
            }
        }
    }

    /// The size a file stores, before any orientation, read by the crates' own decoders.
    fn stored_size(bytes: &[u8]) -> (usize, usize) {
        if bytes.starts_with(b"\x89PNG") {
            let mut d = zune_png::PngDecoder::new(ZCursor::new(bytes));
            d.decode_headers().unwrap();
            d.dimensions().unwrap()
        } else if bytes.starts_with(&[0xff, 0xd8]) {
            let mut d = JpegDecoder::new(ZCursor::new(bytes));
            d.decode_headers().unwrap();
            d.dimensions().unwrap()
        } else {
            let (w, h) = WebPDecoder::new(Cursor::new(bytes)).unwrap().dimensions();
            (w as usize, h as usize)
        }
    }

    /// 8 orientations per format (JPEG `APP1`, PNG `eXIf`, WebP `EXIF`); orientations 5–8 store
    /// 16×24 and decode to the upright 24×16. JPEG within ±3 (quality 100, 4:4:4), PNG and lossless
    /// WebP exact.
    #[test]
    fn exif_orientation_is_applied_at_decode_in_every_format() {
        for (ext, tol) in [("jpg", 3), ("png", 0), ("webp", 0)] {
            for o in 1..=8 {
                let name = format!("orient/orient-{o}.{ext}");
                let bytes = std::fs::read(testdata(&name)).unwrap();
                let stored = if o >= 5 { (16, 24) } else { (24, 16) };
                assert_eq!(stored_size(&bytes), stored, "{name}: stored size");
                let d = decode(&bytes, &name).unwrap();
                assert_upright(&d.pixels, tol, &name);
                assert_eq!(d.color, ImageColor::default(), "{name}: no profile");
            }
        }
    }

    /// Decode keeps the raw samples (no conversion) and the embedded profile, and tells an
    /// sRGB-equivalent profile from another.
    #[test]
    fn decode_keeps_the_samples_and_the_embedded_profile() {
        for (ext, tol) in [("jpg", 3), ("png", 0), ("webp", 0)] {
            let srgb = decode_file(&testdata(&format!("orient/icc-srgb.{ext}"))).unwrap();
            let other = decode_file(&testdata(&format!("orient/icc-other.{ext}"))).unwrap();
            assert_upright(&srgb.pixels, tol, ext);
            assert_upright(&other.pixels, tol, ext);
            // The sRGB-equivalent profile is a no-op and is not kept; the other one is.
            assert_eq!(srgb.color, ImageColor::default(), "{ext}");
            let icc = other.color.icc().unwrap();
            assert_eq!((icc.len(), &icc[36..40]), (472, &b"acsp"[..]), "{ext}");
            assert_eq!(
                other.color.not_srgb.as_deref(),
                Some("an ICC RGB profile with colorants other than sRGB's"),
                "{ext}"
            );
        }
        // JPEG APP2 ICC_PROFILE chunks that do not assemble (sequence number 0): unreadable.
        let mut jpeg = std::fs::read(testdata("orient/icc-other.jpg")).unwrap();
        let at = jpeg
            .windows(12)
            .position(|w| w == b"ICC_PROFILE\0")
            .unwrap();
        jpeg[at + 12] = 0;
        let d = decode(&jpeg, "bad-icc.jpg").unwrap();
        assert_upright(&d.pixels, 3, "bad-icc.jpg");
        assert_eq!(
            d.color.not_srgb.as_deref(),
            Some("an unreadable ICC profile (JPEG APP2)")
        );
        // A PNG whose iCCP inflates past 4 MiB: unreadable, the pixels still decode.
        let png = std::fs::read(testdata("orient/icc-other.png")).unwrap();
        let at = png.windows(4).position(|w| w == b"iCCP").unwrap() - 4;
        let len = u32::from_be_bytes(png[at..at + 4].try_into().unwrap()) as usize;
        let mut body = b"Oxtrope\0\0\x78\x01".to_vec();
        let zeros = vec![0u8; 2 * crate::color::MAX_ICC_BYTES];
        let blocks: Vec<&[u8]> = zeros.chunks(65535).collect();
        for (i, block) in blocks.iter().enumerate() {
            body.push(u8::from(i + 1 == blocks.len()));
            let n = block.len() as u16;
            body.extend(n.to_le_bytes());
            body.extend((!n).to_le_bytes());
            body.extend(*block);
        }
        body.extend([0; 4]);
        let mut bomb = png[..at].to_vec();
        bomb.extend((body.len() as u32).to_be_bytes());
        bomb.extend(b"iCCP");
        bomb.extend(&body);
        bomb.extend([0; 4]);
        bomb.extend(&png[at + 12 + len..]);
        let d = decode(&bomb, "bomb.png").unwrap();
        assert_upright(&d.pixels, 0, "bomb.png");
        let why = d.color.not_srgb.unwrap();
        assert!(
            why.starts_with("an unreadable ICC profile (PNG iCCP"),
            "{why}"
        );
        assert_eq!(d.color.source, None);
        // An image without any colour information is sRGB.
        assert!(decode_file(&testdata("rgb.png")).unwrap().color.is_srgb());
        assert!(decode_file(&testdata("flat.jpg")).unwrap().color.is_srgb());
    }

    /// The expected sRGB block colours of a converted fixture (`testdata/orient/expected.json`,
    /// computed by `make.py` in floating point from the ICC model).
    fn expected_blocks(name: &str) -> [[[u8; 3]; 3]; 2] {
        let text = std::fs::read_to_string(testdata("orient/expected.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        std::array::from_fn(|row| {
            std::array::from_fn(|col| {
                std::array::from_fn(|c| v[name][row][col][c].as_u64().unwrap() as u8)
            })
        })
    }

    fn assert_blocks(px: &ImagePixels, want: [[[u8; 3]; 3]; 2], tol: u8, what: &str) {
        let PixelData::Rgba8(bytes) = &px.data;
        for (i, p) in bytes.as_chunks::<4>().0.iter().enumerate() {
            let (x, y) = (i % 24, i / 24);
            let w = want[y / 8][x / 8];
            assert_eq!(p[3], 255, "{what}: alpha at ({x}, {y})");
            assert!(
                p[..3].iter().zip(w).all(|(g, w)| g.abs_diff(w) <= tol),
                "{what}: ({x}, {y}) is {p:?}, not {w:?}"
            );
        }
    }

    /// The table's `srgb` pixels of each fixture: a matrix/TRC profile (three formats) and a
    /// LUT-only one converted within one code of `make.py`'s values (the JPEG's own ±3 added); an
    /// sRGB-equivalent profile and an untagged image are the decoded pixels themselves (the same
    /// `Arc`, byte-identical); an unreadable profile is drawn as stored, with its reason. The
    /// converted pixels are kept until the entry is released.
    #[test]
    fn the_table_converts_non_srgb_images_once_and_leaves_srgb_ones_alone() {
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(2)
            .build()
            .unwrap();
        let mut table = ImageTable::default();
        let mut add = |name: &str| {
            let path = testdata(&format!("orient/{name}"));
            let d = decode_file(&path).unwrap();
            table.insert(Some(path), Arc::new(d.pixels), d.color).id
        };
        let ids: Vec<(String, u32)> = [
            "icc-other.jpg",
            "icc-other.png",
            "icc-other.webp",
            "icc-lut.png",
            "icc-srgb.png",
            "orient-1.png",
            "icc-broken.png",
        ]
        .iter()
        .map(|n| ((*n).to_owned(), add(n)))
        .collect();
        for (name, id) in &ids {
            let raw = table.pixels(*id).unwrap();
            let (drawn, why) = table.srgb(*id, &pool).unwrap();
            let stem = name.split('.').next().unwrap();
            let tol = if name.ends_with(".jpg") { 4 } else { 1 };
            match stem {
                "icc-other" | "icc-lut" => {
                    assert_eq!(why, None, "{name}");
                    assert_blocks(&drawn, expected_blocks(stem), tol, name);
                    // Made once: the same pixels at the next use.
                    assert!(
                        Arc::ptr_eq(&drawn, &table.srgb(*id, &pool).unwrap().0),
                        "{name}"
                    );
                }
                "icc-srgb" | "orient-1" => {
                    assert_eq!(why, None, "{name}");
                    assert!(Arc::ptr_eq(&raw, &drawn), "{name}: no-op");
                }
                _ => {
                    assert_eq!(why.as_deref(), Some("its profile cannot be read"), "{name}");
                    assert!(Arc::ptr_eq(&raw, &drawn), "{name}: drawn as stored");
                    assert_eq!(table.unconverted(*id), Some("its profile cannot be read"));
                }
            }
        }
        // The LUT-only profile is kept for the conversion (not sRGB by its table).
        let lut = ids.iter().find(|(n, _)| n == "icc-lut.png").unwrap().1;
        assert!(table.source(lut).unwrap().1.icc().is_some());
        // Released with the pixels, made again after the re-decode.
        let other = ids[1].1;
        let before = table.srgb(other, &pool).unwrap().0;
        table.release(other);
        let after = table.srgb(other, &pool).unwrap().0;
        assert!(!Arc::ptr_eq(&before, &after));
        assert_eq!(before, after);
    }

    #[test]
    fn release_drops_pixels_of_files_and_leaves_entries_of_bytes() {
        let t = TestDir::new();
        let file = t.path().join("a.png");
        std::fs::copy(testdata("rgb.png"), &file).unwrap();
        let mut table = ImageTable::default();
        let from_file = table.insert(
            Some(file.clone()),
            Arc::new(decode_file(&file).unwrap().pixels),
            ImageColor::default(),
        );
        let bytes = std::fs::read(testdata("gray.png")).unwrap();
        let from_bytes = table.insert(
            None,
            Arc::new(decode(&bytes, "blob").unwrap().pixels),
            ImageColor::default(),
        );
        assert_eq!(
            (
                from_file.id,
                from_bytes.id,
                from_file.width,
                from_file.format
            ),
            (1, 2, 2, DecodedFormat::Rgba8)
        );

        let before = table.pixels(from_file.id).unwrap();
        table.release(from_file.id);
        table.release(from_file.id);
        assert!(!table.is_resident(from_file.id));
        assert_eq!(table.pixels(from_file.id).unwrap(), before);
        assert!(table.is_resident(from_file.id));

        // Nothing to decode again from: release leaves the entry as it is.
        let gray = table.pixels(from_bytes.id).unwrap();
        table.release(from_bytes.id);
        table.release(from_bytes.id);
        assert!(table.is_resident(from_bytes.id));
        assert_eq!(table.pixels(from_bytes.id).unwrap(), gray);
        table.release(99);

        // The file changed its size after the first decode.
        table.release(from_file.id);
        std::fs::copy(testdata("rgba.png"), &file).unwrap();
        assert_eq!(table.pixels(from_file.id).unwrap_err().code(), "OX_SCENE");
        assert_eq!(table.pixels(99).unwrap_err().code(), "OX_USAGE");
    }

    // The Governor's image release drops the pixels of consumed file entries (uploaded or drawn),
    // keeps those of the last packet, of entries not consumed yet and of entries from bytes; a
    // released entry decodes again on its next use.
    #[test]
    fn the_soft_release_releases_consumed_file_entries_only() {
        let t = TestDir::new();
        let (a, b, c) = (
            t.path().join("a.png"),
            t.path().join("b.png"),
            t.path().join("c.png"),
        );
        for f in [&a, &b, &c] {
            std::fs::copy(testdata("rgb.png"), f).unwrap();
        }
        let mut table = ImageTable::default();
        let decoded = |p: &Path| Arc::new(decode_file(p).unwrap().pixels);
        let uploaded = table.insert(Some(a.clone()), decoded(&a), ImageColor::default());
        let ahead = table.insert(Some(b.clone()), decoded(&b), ImageColor::default());
        let bytes = table.insert(None, decoded(&a), ImageColor::default());
        // A file only a packet drew: a path-index entry of its own, no id of it in JS.
        let (drawn, _) = table.file(&c).unwrap();
        let (kept, _) = table.file(&a).unwrap();
        assert_eq!(kept, uploaded.id);
        for id in [uploaded.id, bytes.id, drawn] {
            table.consume(id);
        }
        assert_eq!(table.release_consumed(&HashSet::from([drawn])), 1);
        assert!(!table.is_resident(uploaded.id));
        for id in [ahead.id, bytes.id, drawn] {
            assert!(table.is_resident(id), "{id}");
        }
        assert_eq!(table.release_consumed(&HashSet::new()), 1);
        assert!(!table.is_resident(drawn));
        assert_eq!(table.release_consumed(&HashSet::new()), 0);
        assert_eq!(table.pixels(uploaded.id).unwrap(), decoded(&a));
        assert_eq!(table.file(&c).unwrap().1, decoded(&c));
    }

    // A file resolves through the path index: the entry `decode_images` registered is reused, a
    // released one is decoded again from its path, and a file not in the table gets an entry of its
    // own, which `release` releases like any file entry.
    #[test]
    fn files_resolve_through_the_path_index_under_the_release_rule() {
        let t = TestDir::new();
        let file = t.path().join("a.png");
        std::fs::copy(testdata("rgb.png"), &file).unwrap();
        let mut table = ImageTable::default();
        let loaded = table.insert(
            Some(file.clone()),
            Arc::new(decode_file(&file).unwrap().pixels),
            ImageColor::default(),
        );
        let (id, pixels) = table.file(&file).unwrap();
        assert_eq!(id, loaded.id);
        assert!(Arc::ptr_eq(&pixels, &table.pixels(id).unwrap()));
        table.release(id);
        let (again, redecoded) = table.file(&file).unwrap();
        assert_eq!((again, table.is_resident(id)), (id, true));
        assert_eq!(redecoded, pixels);

        let other = t.path().join("b.png");
        std::fs::copy(testdata("gray.png"), &other).unwrap();
        let (new_id, first) = table.file(&other).unwrap();
        assert_ne!(new_id, id);
        assert_eq!(
            table.source(new_id).map(|(p, _)| p),
            Some(Some(other.as_path()))
        );
        let (same, second) = table.file(&other).unwrap();
        assert!(same == new_id && Arc::ptr_eq(&first, &second));
        table.release(new_id);
        assert!(!table.is_resident(new_id));
        assert!(table.file(&other).is_ok() && table.is_resident(new_id));
        // A missing file is a scene error, and registers nothing.
        let missing = t.path().join("missing.png");
        assert_eq!(table.file(&missing).unwrap_err().code(), "OX_SCENE");
        assert_eq!(table.file(&missing).unwrap_err().code(), "OX_SCENE");
    }

    #[test]
    fn forget_removes_entries_of_bytes_and_leaves_files() {
        let t = TestDir::new();
        let file = t.path().join("a.png");
        std::fs::copy(testdata("rgb.png"), &file).unwrap();
        let mut table = ImageTable::default();
        let from_file = table.insert(
            Some(file.clone()),
            Arc::new(decode_file(&file).unwrap().pixels),
            ImageColor::default(),
        );
        let bytes = std::fs::read(testdata("gray.png")).unwrap();
        let from_bytes = table.insert(
            None,
            Arc::new(decode(&bytes, "blob").unwrap().pixels),
            ImageColor::default(),
        );

        // Its `BareImage` was collected: the bytes entry is gone for good.
        table.forget(from_bytes.id);
        assert!(!table.is_resident(from_bytes.id));
        assert_eq!(table.pixels(from_bytes.id).unwrap_err().code(), "OX_USAGE");
        table.forget(from_bytes.id);
        table.forget(99);

        // A file entry is not the finalizer's: forget leaves it, pixels included.
        let before = table.pixels(from_file.id).unwrap();
        table.forget(from_file.id);
        assert!(table.is_resident(from_file.id));
        std::fs::remove_file(&file).unwrap();
        assert_eq!(table.pixels(from_file.id).unwrap(), before);
    }
}
