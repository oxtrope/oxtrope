//! The colour description of a decoded image: decode keeps the raw samples and, when the description is
//! not equivalent to sRGB, what the conversion of the converting consumers reads ([`ColorSource`]; the
//! conversion: `crate::convert`).
//!
//! Equivalent to sRGB (Oxtrope's rule): no description at all (an untagged image is sRGB); a PNG
//! `sRGB` chunk; a PNG `cICP` of BT.709 primaries, the sRGB transfer, RGB and full range; an ICC
//! profile with matrix/TRC tags whose colorants are within [`XYZ_TOLERANCE`] of the D50-adapted
//! sRGB colorants and whose tone curves stay within one 8-bit code of the sRGB curve (a `GRAY`
//! profile: its `kTRC` alone); an ICC profile without matrix/TRC tags (LUT-only) whose conversion
//! leaves every code of a test grid within one code (`crate::convert::lut_is_srgb`); PNG
//! `gAMA`/`cHRM` without `iCCP`, `sRGB` or `cICP`, read as that tone curve (a power of `1 / gAMA`,
//! the sRGB curve without `gAMA` or with a `gAMA` in [`SRGB_GAMA`]) and those chromaticities
//! (sRGB's without `cHRM`) and held to the same two limits, the chromaticities within
//! [`XY_TOLERANCE`]. Anything else, an unreadable profile included, is not equivalent.

use std::collections::HashMap;
use std::sync::Arc;

/// The largest ICC profile read (Oxtrope's limit): a larger one, or a PNG `iCCP` that inflates past
/// it, is unreadable.
pub const MAX_ICC_BYTES: usize = 4 << 20;

/// How far an ICC colorant (XYZ, D50) may be from sRGB's and still count as sRGB.
pub const XYZ_TOLERANCE: f64 = 0.002;
/// How far a PNG `cHRM` chromaticity (x, y) may be from sRGB's and still count as sRGB.
pub const XY_TOLERANCE: f64 = 0.002;

/// The PNG `gAMA` values that count as the sRGB curve: 45455 (1 / 2.2, the value encoders write for
/// sRGB images) within rounding, alone or with sRGB chromaticities.
pub const SRGB_GAMA: std::ops::RangeInclusive<u32> = 45450..=45460;

/// sRGB's colorants adapted to the D50 PCS (Bradford), as in the sRGB ICC profiles.
const SRGB_XYZ: [[f64; 3]; 3] = [
    [0.436_074_7, 0.222_504_5, 0.013_932_2],
    [0.385_064_9, 0.716_878_6, 0.097_104_5],
    [0.143_080_4, 0.060_616_9, 0.714_173_3],
];
/// sRGB's chromaticities: white (D65), red, green, blue.
const SRGB_XY: [[f64; 2]; 4] = [[0.3127, 0.3290], [0.64, 0.33], [0.30, 0.60], [0.15, 0.06]];

/// The colour description an image carries: whether the description as a whole is equivalent to
/// sRGB, and what the conversion reads when it is not (an sRGB-equivalent description is a no-op
/// and is dropped).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ImageColor {
    /// What the conversion reads, when `not_srgb` is `Some` and the description is readable.
    pub source: Option<ColorSource>,
    /// `None` when the image is sRGB or equivalent; otherwise what it describes instead, for the
    /// warning line.
    pub not_srgb: Option<String>,
}

/// A description not equivalent to sRGB, as the conversion reads it.
#[derive(Debug, Clone, PartialEq)]
pub enum ColorSource {
    /// The embedded ICC profile (JPEG `APP2`, PNG `iCCP` inflated, WebP `ICCP`).
    Icc(Arc<[u8]>),
    /// A PNG `cICP`: primaries, transfer, matrix, full range.
    Cicp([u8; 4]),
    /// A PNG `gAMA`/`cHRM` pair without `iCCP`, `sRGB` or `cICP`.
    PngGamaChrm {
        gama: Option<u32>,
        chrm: Option<[u32; 8]>,
    },
}

impl ImageColor {
    /// The description given by `icc` alone (JPEG, WebP, a PNG `iCCP`): the profile is kept only
    /// when it is readable and not sRGB.
    pub(crate) fn of_icc(icc: Option<Vec<u8>>) -> Self {
        let Some(profile) = icc else {
            return Self::default();
        };
        match Icc::parse(&profile) {
            Ok(parsed) => match parsed.not_srgb() {
                None => Self::default(),
                // A LUT-only profile: its conversion decides (module doc).
                Some(_) if parsed.lut_only() && crate::convert::lut_is_srgb(&profile) => {
                    Self::default()
                }
                not_srgb => Self {
                    source: Some(ColorSource::Icc(Arc::from(profile))),
                    not_srgb,
                },
            },
            Err(why) => Self::unreadable(why),
        }
    }

    /// An image that carries a profile that cannot be read (`what`: where it sits).
    pub(crate) fn unreadable(what: &str) -> Self {
        Self {
            source: None,
            not_srgb: Some(format!("an unreadable ICC profile ({what})")),
        }
    }

    pub fn is_srgb(&self) -> bool {
        self.not_srgb.is_none()
    }

    /// The embedded ICC profile kept for the conversion, if any.
    pub fn icc(&self) -> Option<&[u8]> {
        match &self.source {
            Some(ColorSource::Icc(p)) => Some(p),
            _ => None,
        }
    }
}

/// The colour chunks of a PNG, read by [`png_chunks`].
#[derive(Debug, Default)]
pub(crate) struct PngColorChunks {
    pub cicp: Option<[u8; 4]>,
    /// The body of the first `iCCP` chunk (name, compression method, zlib stream).
    pub iccp: Option<Vec<u8>>,
    /// The byte ranges of every `iCCP` chunk, header and CRC included.
    pub iccp_chunks: Vec<std::ops::Range<usize>>,
    pub srgb: bool,
    pub gama: Option<u32>,
    pub chrm: Option<[u32; 8]>,
    pub exif: Option<Vec<u8>>,
}

/// Walks the chunks of a PNG (CRCs are the decoder's business) for the colour chunks and `eXIf`;
/// the first of each counts. Stops at `IEND` or at a chunk that runs past the end.
pub(crate) fn png_chunks(bytes: &[u8]) -> PngColorChunks {
    let mut out = PngColorChunks::default();
    let mut at = 8usize;
    while let Some(head) = bytes.get(at..at + 8) {
        let len = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
        let kind = &head[4..8];
        let Some(body) = at
            .checked_add(8 + len)
            .and_then(|end| bytes.get(at + 8..end))
        else {
            break;
        };
        match kind {
            b"IEND" => break,
            b"cICP" if out.cicp.is_none() && body.len() == 4 => {
                out.cicp = Some([body[0], body[1], body[2], body[3]]);
            }
            b"iCCP" => {
                out.iccp_chunks.push(at..at + 12 + len);
                if out.iccp.is_none() {
                    out.iccp = Some(body.to_vec());
                }
            }
            b"sRGB" => out.srgb = true,
            b"gAMA" if out.gama.is_none() && body.len() == 4 => {
                out.gama = Some(be32(body, 0));
            }
            b"cHRM" if out.chrm.is_none() && body.len() == 32 => {
                out.chrm = Some(std::array::from_fn(|i| be32(body, 4 * i)));
            }
            b"eXIf" if out.exif.is_none() => out.exif = Some(body.to_vec()),
            _ => {}
        }
        at += 12 + len;
    }
    out
}

pub(crate) fn be32(b: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}

impl PngColorChunks {
    /// The profile of the `iCCP` chunk, inflated here up to [`MAX_ICC_BYTES`]; `Err` when it cannot
    /// be read.
    pub(crate) fn iccp_profile(&self) -> Option<Result<Vec<u8>, String>> {
        let body = self.iccp.as_deref()?;
        Some((|| {
            let name = body.iter().position(|&b| b == 0).ok_or("no profile name")?;
            if body.get(name + 1) != Some(&0) {
                return Err("not zlib".to_owned());
            }
            let stream = &body[name + 2..];
            let options = zune_inflate::DeflateOptions::default().set_limit(MAX_ICC_BYTES);
            zune_inflate::DeflateDecoder::new_with_options(stream, options)
                .decode_zlib()
                .map_err(|e| format!("{:?}", e.error))
        })())
    }

    /// The PNG's description, in the order of precedence of PNG (Third Edition): `cICP`, then
    /// `iCCP` (its profile inflated by [`Self::iccp_profile`]), then `sRGB`, then `gAMA`/`cHRM`.
    pub(crate) fn color(&self) -> ImageColor {
        let icc = match self.iccp_profile() {
            Some(Ok(profile)) => Some(profile),
            Some(Err(why)) if self.cicp.is_none() => {
                return ImageColor::unreadable(&format!("PNG iCCP: {why}"));
            }
            _ => None,
        };
        // cICP describes the image by itself: no profile is kept with it.
        let (not_srgb, source) = if let Some(cicp) = self.cicp {
            let not_srgb = (cicp != [1, 13, 0, 1]).then(|| {
                format!(
                    "PNG cICP primaries {}, transfer {}, matrix {}, full range {}",
                    cicp[0], cicp[1], cicp[2], cicp[3]
                )
            });
            (not_srgb, ColorSource::Cicp(cicp))
        } else if icc.is_some() {
            return ImageColor::of_icc(icc);
        } else if self.srgb {
            (None, ColorSource::Cicp([1, 13, 0, 1]))
        } else {
            let source = ColorSource::PngGamaChrm {
                gama: self.gama,
                chrm: self.chrm,
            };
            (self.gama_chrm_not_srgb(), source)
        };
        ImageColor {
            source: not_srgb.is_some().then_some(source),
            not_srgb,
        }
    }

    fn gama_chrm_not_srgb(&self) -> Option<String> {
        if self.gama.is_none() && self.chrm.is_none() {
            return None;
        }
        let mut why = Vec::new();
        if let Some(chrm) = self.chrm {
            let off = (0..4).any(|i| {
                let x = f64::from(chrm[2 * i]) / 100_000.0;
                let y = f64::from(chrm[2 * i + 1]) / 100_000.0;
                (x - SRGB_XY[i][0]).abs() > XY_TOLERANCE || (y - SRGB_XY[i][1]).abs() > XY_TOLERANCE
            });
            if off {
                why.push("cHRM chromaticities other than sRGB's".to_owned());
            }
        }
        if let Some(gama) = self.gama.filter(|g| !SRGB_GAMA.contains(g)) {
            let curve = if gama == 0 {
                None
            } else {
                Some(Curve::Gamma(100_000.0 / f64::from(gama)))
            };
            if !curve.as_ref().is_some_and(Curve::is_srgb) {
                why.push(format!("gAMA {gama} (a tone curve other than sRGB's)"));
            }
        }
        (!why.is_empty()).then(|| format!("PNG {}", why.join(", ")))
    }
}

/// `Some(reason)` unless `profile` is equivalent to sRGB (module doc); the reason of
/// [`ImageColor::of_icc`].
#[cfg(test)]
fn icc_not_srgb(profile: &[u8]) -> Option<String> {
    match Icc::parse(profile) {
        Ok(icc) => icc.not_srgb(),
        Err(why) => Some(format!("an unreadable ICC profile ({why})")),
    }
}

/// The parts of an ICC profile the sRGB rule and the conversion (`crate::convert`) read.
pub(crate) struct Icc<'a> {
    pub space: [u8; 4],
    pub pcs: [u8; 4],
    pub tags: HashMap<[u8; 4], &'a [u8]>,
}

impl<'a> Icc<'a> {
    pub(crate) fn parse(bytes: &'a [u8]) -> Result<Self, &'static str> {
        if bytes.len() < 132 || bytes.get(36..40) != Some(b"acsp") {
            return Err("no ICC header");
        }
        if bytes.len() > MAX_ICC_BYTES {
            return Err("larger than 4 MiB");
        }
        if be32(bytes, 0) as usize != bytes.len() {
            return Err("its size field is not its length");
        }
        let space = [bytes[16], bytes[17], bytes[18], bytes[19]];
        let pcs = [bytes[20], bytes[21], bytes[22], bytes[23]];
        let count = be32(bytes, 128) as usize;
        let mut tags = HashMap::new();
        for i in 0..count {
            let at = 132 + 12 * i;
            let entry = bytes.get(at..at + 12).ok_or("tag table past the end")?;
            let sig = [entry[0], entry[1], entry[2], entry[3]];
            let offset = be32(entry, 4) as usize;
            let size = be32(entry, 8) as usize;
            let body = offset
                .checked_add(size)
                .and_then(|end| bytes.get(offset..end))
                .ok_or("tag past the end")?;
            tags.entry(sig).or_insert(body);
        }
        Ok(Self { space, pcs, tags })
    }

    /// No matrix/TRC tags (`rXYZ`…`bTRC`, or a `GRAY` profile's `kTRC`) but a device-to-PCS table
    /// (`A2B0`/`A2B1`/`A2B2`): a LUT-only profile.
    pub(crate) fn lut_only(&self) -> bool {
        let has = |sig: &[u8; 4]| self.tags.contains_key(sig);
        !self.has_matrix_trc() && [b"A2B0", b"A2B1", b"A2B2"].iter().any(|s| has(s))
    }

    /// Any matrix/TRC tag (`rXYZ`…`bTRC`, or a `GRAY` profile's `kTRC`): such a profile is judged
    /// and converted by those tags, its tables unused (one rule for both).
    pub(crate) fn has_matrix_trc(&self) -> bool {
        let has = |sig: &[u8; 4]| self.tags.contains_key(sig);
        match &self.space {
            b"GRAY" => has(b"kTRC"),
            _ => [b"rXYZ", b"gXYZ", b"bXYZ", b"rTRC", b"gTRC", b"bTRC"]
                .iter()
                .any(|s| has(s)),
        }
    }

    fn not_srgb(&self) -> Option<String> {
        match &self.space {
            b"RGB " => self.rgb_not_srgb(),
            b"GRAY" => match self.curve(b"kTRC") {
                Some(curve) if curve.is_srgb() => None,
                Some(_) => Some("an ICC GRAY profile with a tone curve other than sRGB's".into()),
                None => Some("an ICC GRAY profile without a readable kTRC".into()),
            },
            other => Some(format!(
                "an ICC profile of colour space {:?}",
                String::from_utf8_lossy(other).trim_end()
            )),
        }
    }

    fn rgb_not_srgb(&self) -> Option<String> {
        if &self.pcs != b"XYZ " {
            return Some("an ICC RGB profile without an XYZ PCS".into());
        }
        let mut why = Vec::new();
        for (i, sig) in [b"rXYZ", b"gXYZ", b"bXYZ"].into_iter().enumerate() {
            match self.xyz(sig) {
                Some(xyz) => {
                    if xyz
                        .iter()
                        .zip(SRGB_XYZ[i])
                        .any(|(got, want)| (got - want).abs() > XYZ_TOLERANCE)
                    {
                        why.push("colorants other than sRGB's");
                        break;
                    }
                }
                None => {
                    why.push("no readable matrix colorants");
                    break;
                }
            }
        }
        for sig in [b"rTRC", b"gTRC", b"bTRC"] {
            match self.curve(sig) {
                Some(curve) if curve.is_srgb() => {}
                Some(_) => {
                    why.push("a tone curve other than sRGB's");
                    break;
                }
                None => {
                    why.push("no readable tone curves");
                    break;
                }
            }
        }
        (!why.is_empty()).then(|| format!("an ICC RGB profile with {}", why.join(" and ")))
    }

    pub(crate) fn xyz(&self, sig: &[u8; 4]) -> Option<[f64; 3]> {
        let body = self.tags.get(sig)?;
        if body.len() < 20 || &body[..4] != b"XYZ " {
            return None;
        }
        Some(std::array::from_fn(|i| s15(body, 8 + 4 * i)))
    }

    pub(crate) fn curve(&self, sig: &[u8; 4]) -> Option<Curve> {
        parse_curve(self.tags.get(sig)?).map(|(c, _)| c)
    }
}

/// A `curv` or `para` element at the start of `body` and its length in bytes (unpadded); `None`
/// for another type or a body too short for it.
pub(crate) fn parse_curve(body: &[u8]) -> Option<(Curve, usize)> {
    match body.get(..4)? {
        b"curv" => {
            let n = be32(body.get(..12)?, 8) as usize;
            let len = n.checked_mul(2)?.checked_add(12)?;
            let table = body.get(12..len)?;
            Some((
                match n {
                    0 => Curve::Gamma(1.0),
                    1 => Curve::Gamma(f64::from(u16::from_be_bytes([table[0], table[1]])) / 256.0),
                    _ => Curve::Table(
                        table
                            .as_chunks::<2>()
                            .0
                            .iter()
                            .map(|&b| f64::from(u16::from_be_bytes(b)) / 65535.0)
                            .collect(),
                    ),
                },
                len,
            ))
        }
        b"para" => {
            let kind = u16::from_be_bytes([*body.get(8)?, *body.get(9)?]);
            let n = match kind {
                0 => 1,
                1 => 3,
                2 => 4,
                3 => 5,
                4 => 7,
                _ => return None,
            };
            let len = 12 + 4 * n;
            if body.len() < len {
                return None;
            }
            let mut p = [0.0; 7];
            for (i, v) in p.iter_mut().take(n).enumerate() {
                *v = s15(body, 12 + 4 * i);
            }
            Some((Curve::Para(kind, p), len))
        }
        _ => None,
    }
}

pub(crate) fn s15(b: &[u8], at: usize) -> f64 {
    f64::from(i32::from_be_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])) / 65536.0
}

/// A tone curve: encoded value in [0, 1] → linear light (or any ICC curve: [0, 1] → [0, 1]).
#[derive(Debug, Clone)]
pub(crate) enum Curve {
    Gamma(f64),
    Table(Vec<f64>),
    /// ICC `parametricCurveType` function type and its parameters g, a, b, c, d, e, f.
    Para(u16, [f64; 7]),
}

impl Curve {
    pub(crate) fn eval(&self, x: f64) -> f64 {
        let y = match self {
            Self::Gamma(g) => x.powf(*g),
            Self::Table(t) => {
                let pos = x * (t.len() - 1) as f64;
                let i = (pos.floor() as usize).min(t.len() - 2);
                let f = pos - i as f64;
                t[i] * (1.0 - f) + t[i + 1] * f
            }
            Self::Para(kind, [g, a, b, c, d, e, f]) => {
                let pow = |v: f64| if v > 0.0 { v.powf(*g) } else { 0.0 };
                match kind {
                    0 => pow(x),
                    1 => {
                        if x >= -b / a {
                            pow(a * x + b)
                        } else {
                            0.0
                        }
                    }
                    2 => {
                        if x >= -b / a {
                            pow(a * x + b) + c
                        } else {
                            *c
                        }
                    }
                    3 => {
                        if x >= *d {
                            pow(a * x + b)
                        } else {
                            c * x
                        }
                    }
                    _ => {
                        if x >= *d {
                            pow(a * x + b) + e
                        } else {
                            c * x + f
                        }
                    }
                }
            }
        };
        y.clamp(0.0, 1.0)
    }

    /// Every 8-bit code, decoded by this curve and encoded again by the sRGB curve, lands within
    /// one code of itself.
    fn is_srgb(&self) -> bool {
        (0..=255u8).all(|v| {
            let back = srgb_encode(self.eval(f64::from(v) / 255.0)) * 255.0;
            (back - f64::from(v)).abs() <= 1.0
        })
    }
}

/// The sRGB curve (IEC 61966-2-1), linear light → encoded value.
pub(crate) fn srgb_encode(y: f64) -> f64 {
    if y <= 0.003_130_8 {
        12.92 * y
    } else {
        1.055 * y.powf(1.0 / 2.4) - 0.055
    }
}

/// The warning record of a session: one line per file whose description is not equivalent to sRGB
/// and is not converted (`crate::convert::Converted::NotConverted`), at the first converting
/// consumer that draws it.
#[derive(Debug, Default)]
pub struct ColorWarnings {
    seen: HashMap<String, String>,
}

impl ColorWarnings {
    /// Records `file` (its path, or the image id of bytes) drawn without conversion for `why`; the
    /// first time writes the warning line through the one log writer and returns it.
    pub fn report(
        &mut self,
        file: &str,
        color: &ImageColor,
        why: &str,
        composition: &str,
        at: &str,
    ) -> Option<String> {
        self.report_as(file, file, color, why, composition, at)
    }

    /// As [`Self::report`], recorded by `key` and named `label` in the line: a `data:` URL is
    /// recorded by its whole href and named by a shortened one.
    pub fn report_as(
        &mut self,
        key: &str,
        label: &str,
        color: &ImageColor,
        why: &str,
        composition: &str,
        at: &str,
    ) -> Option<String> {
        let what = color.not_srgb.as_deref()?;
        if self.seen.contains_key(key) {
            return None;
        }
        let line = format!(
            "oxtrope: warning: image {label} has {what}; drawn without colour conversion: {why} (composition {composition}, at {at})"
        );
        oxtrope_core::log::info(&line);
        self.seen.insert(key.to_owned(), line.clone());
        Some(line)
    }

    /// The lines written so far, in no particular order.
    pub fn lines(&self) -> Vec<String> {
        self.seen.values().cloned().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tag_xyz(v: [f64; 3]) -> Vec<u8> {
        let mut b = b"XYZ \0\0\0\0".to_vec();
        for x in v {
            b.extend(((x * 65536.0).round() as i32).to_be_bytes());
        }
        b
    }

    fn para(kind: u16, p: &[f64]) -> Vec<u8> {
        let mut b = b"para\0\0\0\0".to_vec();
        b.extend(kind.to_be_bytes());
        b.extend([0, 0]);
        for x in p {
            b.extend(((x * 65536.0).round() as i32).to_be_bytes());
        }
        b
    }

    fn curv(entries: &[u16]) -> Vec<u8> {
        let mut b = b"curv\0\0\0\0".to_vec();
        b.extend((entries.len() as u32).to_be_bytes());
        for e in entries {
            b.extend(e.to_be_bytes());
        }
        b
    }

    /// A profile of colour space `space` with `tags`, written here (Oxtrope's own bytes).
    fn profile(space: &[u8; 4], tags: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let mut header = vec![0u8; 128];
        header[16..20].copy_from_slice(space);
        header[20..24].copy_from_slice(b"XYZ ");
        header[36..40].copy_from_slice(b"acsp");
        let mut table = (tags.len() as u32).to_be_bytes().to_vec();
        let mut data: Vec<u8> = Vec::new();
        let base = 128 + 4 + 12 * tags.len();
        for (sig, body) in tags {
            table.extend(*sig);
            table.extend(((base + data.len()) as u32).to_be_bytes());
            table.extend((body.len() as u32).to_be_bytes());
            data.extend(body);
        }
        let mut out = header;
        out.extend(table);
        out.extend(data);
        let len = out.len() as u32;
        out[..4].copy_from_slice(&len.to_be_bytes());
        out
    }

    const SRGB_PARA: [f64; 5] = [2.4, 1.0 / 1.055, 0.055 / 1.055, 1.0 / 12.92, 0.04045];

    fn rgb(colorants: [[f64; 3]; 3], trc: &[u8]) -> Vec<u8> {
        profile(
            b"RGB ",
            &[
                (b"rXYZ", tag_xyz(colorants[0])),
                (b"gXYZ", tag_xyz(colorants[1])),
                (b"bXYZ", tag_xyz(colorants[2])),
                (b"rTRC", trc.to_vec()),
                (b"gTRC", trc.to_vec()),
                (b"bTRC", trc.to_vec()),
            ],
        )
    }

    fn srgb_table(n: usize) -> Vec<u16> {
        (0..n)
            .map(|i| {
                let x = i as f64 / (n - 1) as f64;
                let y = if x <= 0.04045 {
                    x / 12.92
                } else {
                    ((x + 0.055) / 1.055).powf(2.4)
                };
                (y * 65535.0).round() as u16
            })
            .collect()
    }

    #[test]
    fn rgb_profiles_with_srgb_colorants_and_curve_are_srgb() {
        let para = para(3, &SRGB_PARA);
        assert_eq!(icc_not_srgb(&rgb(SRGB_XYZ, &para)), None);
        // The curve as a 1024-entry table; colorants rounded to 4 places.
        let rounded = SRGB_XYZ.map(|c| c.map(|v| (v * 10_000.0).round() / 10_000.0));
        assert_eq!(icc_not_srgb(&rgb(rounded, &curv(&srgb_table(1024)))), None);
        // A gray profile with the sRGB curve.
        let gray = profile(b"GRAY", &[(b"kTRC", para.clone())]);
        assert_eq!(icc_not_srgb(&gray), None);
    }

    #[test]
    fn other_colorants_curves_spaces_and_broken_profiles_are_not_srgb() {
        let srgb = para(3, &SRGB_PARA);
        let p3 = [
            [0.5151, 0.2412, -0.0011],
            [0.2920, 0.6922, 0.0419],
            [0.1571, 0.0666, 0.7841],
        ];
        let why = icc_not_srgb(&rgb(p3, &srgb)).unwrap();
        assert!(why.contains("colorants other than sRGB's"), "{why}");
        // Gamma 2.2 is up to about 8.5 codes away from sRGB in the shadows; a linear curve far more.
        for trc in [curv(&[563]), curv(&[]), para(0, &[2.2])] {
            let why = icc_not_srgb(&rgb(SRGB_XYZ, &trc)).unwrap();
            assert!(why.contains("tone curve other than sRGB's"), "{why}");
        }
        // Just outside the colorant tolerance.
        let mut off = SRGB_XYZ;
        off[1][1] += XYZ_TOLERANCE + 0.0005;
        assert!(icc_not_srgb(&rgb(off, &srgb)).is_some());
        // LUT-only (no matrix/TRC tags), CMYK, a gray profile with gamma 1, broken bytes.
        let lut = profile(b"RGB ", &[(b"A2B0", vec![0; 32])]);
        assert!(
            icc_not_srgb(&lut)
                .unwrap()
                .contains("no readable matrix colorants")
        );
        assert!(
            icc_not_srgb(&profile(b"CMYK", &[]))
                .unwrap()
                .contains("\"CMYK\"")
        );
        assert!(icc_not_srgb(&profile(b"GRAY", &[(b"kTRC", curv(&[]))])).is_some());
        let mut cut = rgb(SRGB_XYZ, &srgb);
        cut.truncate(150);
        assert!(icc_not_srgb(&cut).unwrap().contains("unreadable"));
        assert!(
            icc_not_srgb(b"not a profile")
                .unwrap()
                .contains("unreadable")
        );
    }

    fn chunks(f: impl FnOnce(&mut PngColorChunks)) -> PngColorChunks {
        let mut c = PngColorChunks::default();
        f(&mut c);
        c
    }

    /// An `iCCP` chunk body: a name, compression method 0 and a zlib stream of stored blocks.
    fn iccp_body(profile: &[u8]) -> Vec<u8> {
        let mut b = b"Oxtrope\0\0\x78\x01".to_vec();
        let blocks: Vec<&[u8]> = profile.chunks(65535).collect();
        for (i, block) in blocks.iter().enumerate() {
            b.push(u8::from(i + 1 == blocks.len()));
            let len = block.len() as u16;
            b.extend(len.to_le_bytes());
            b.extend((!len).to_le_bytes());
            b.extend(*block);
        }
        let (mut a, mut c) = (1u32, 0u32);
        for &byte in profile {
            a = (a + u32::from(byte)) % 65521;
            c = (c + a) % 65521;
        }
        b.extend(((c << 16) | a).to_be_bytes());
        b
    }

    /// A profile whose tag sizes, size field or length cannot be trusted is unreadable, never a
    /// panic.
    #[test]
    fn truncated_tags_and_bad_sizes_are_unreadable_not_a_panic() {
        let full = rgb(SRGB_XYZ, &curv(&srgb_table(1024)));
        assert_eq!(icc_not_srgb(&full), None);
        let count = be32(&full, 128) as usize;
        for tag in 0..count {
            let entry = 132 + 12 * tag;
            let size = be32(&full, entry + 8);
            for cut in 0..size {
                let mut p = full.clone();
                p[entry + 8..entry + 12].copy_from_slice(&cut.to_be_bytes());
                assert!(icc_not_srgb(&p).is_some(), "tag {tag} cut to {cut}");
            }
        }
        // A size field other than the length, either way; a profile over 4 MiB.
        let mut longer = full.clone();
        longer.extend([0; 4]);
        assert!(icc_not_srgb(&longer).unwrap().contains("size field"));
        let mut shorter = full.clone();
        shorter.truncate(full.len() - 1);
        assert!(icc_not_srgb(&shorter).unwrap().contains("unreadable"));
        let mut huge = full;
        huge.resize(MAX_ICC_BYTES + 4, 0);
        let len = huge.len() as u32;
        huge[..4].copy_from_slice(&len.to_be_bytes());
        assert!(icc_not_srgb(&huge).unwrap().contains("4 MiB"));
    }

    const SRGB_CHRM: [u32; 8] = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000];

    #[test]
    fn png_colour_chunks_follow_png_precedence_and_the_srgb_rule() {
        let srgb_icc = rgb(SRGB_XYZ, &para(3, &SRGB_PARA));
        let gamma_icc = rgb(SRGB_XYZ, &curv(&[563]));
        // Nothing, sRGB, cICP of sRGB: sRGB.
        assert!(chunks(|_| {}).color().is_srgb());
        assert!(chunks(|c| c.srgb = true).color().is_srgb());
        assert!(chunks(|c| c.cicp = Some([1, 13, 0, 1])).color().is_srgb());
        // cICP first: PQ over an sRGB chunk, and BT.709 over a non-sRGB profile.
        let pq = chunks(|c| {
            c.cicp = Some([9, 16, 0, 1]);
            c.srgb = true;
        })
        .color();
        assert!(
            pq.not_srgb
                .unwrap()
                .contains("cICP primaries 9, transfer 16")
        );
        // An sRGB description keeps no profile.
        let c = chunks(|c| {
            c.cicp = Some([1, 13, 0, 1]);
            c.iccp = Some(iccp_body(&gamma_icc));
        })
        .color();
        assert_eq!(c, ImageColor::default());
        // iCCP before sRGB and gAMA: its profile decides, and is kept only when it is not sRGB.
        let iccp = |profile: Vec<u8>| {
            move |c: &mut PngColorChunks| {
                c.iccp = Some(profile);
                c.srgb = true;
                c.gama = Some(100_000);
            }
        };
        assert_eq!(
            chunks(iccp(iccp_body(&srgb_icc))).color(),
            ImageColor::default()
        );
        let other = chunks(iccp(iccp_body(&gamma_icc))).color();
        assert!(other.not_srgb.is_some());
        assert_eq!(other.icc(), Some(&gamma_icc[..]));
        // An iCCP that does not inflate, or inflates past 4 MiB (the inflater stops within a block of
        // the limit, the parser refuses the rest), is unreadable.
        let mut bad = iccp_body(&srgb_icc);
        bad.truncate(bad.len() - 10);
        let mut big = rgb(SRGB_XYZ, &para(3, &SRGB_PARA));
        big.resize(MAX_ICC_BYTES + 1, 0);
        for body in [bad, iccp_body(&big), b"no terminator".to_vec()] {
            let c = chunks(iccp(body)).color();
            let why = c.not_srgb.unwrap();
            assert!(why.starts_with("an unreadable ICC profile ("), "{why}");
            assert_eq!(c.source, None);
        }
        // sRGB before gAMA/cHRM.
        assert!(
            chunks(|c| {
                c.srgb = true;
                c.gama = Some(100_000);
            })
            .color()
            .is_srgb()
        );
    }

    #[test]
    fn png_gama_and_chrm_alone_are_held_to_the_same_rule() {
        // gAMA 45455 (45450–45460: the value encoders write for sRGB) with no cHRM or an sRGB cHRM
        // counts as sRGB, although a pure power 2.2 is not the sRGB curve.
        for gama in [45450, 45455, 45460] {
            assert!(chunks(|c| c.gama = Some(gama)).color().is_srgb(), "{gama}");
            let mut near = SRGB_CHRM;
            near[2] += 150;
            for chrm in [SRGB_CHRM, near] {
                assert!(
                    chunks(|c| {
                        c.gama = Some(gama);
                        c.chrm = Some(chrm);
                    })
                    .color()
                    .is_srgb(),
                    "{gama} {chrm:?}"
                );
            }
        }
        // Just outside the range, the curve rule holds: a power of 1 / gAMA is not sRGB's.
        for gama in [45449, 45461, 50000] {
            assert_eq!(
                chunks(|c| c.gama = Some(gama)).color().not_srgb,
                Some(format!("PNG gAMA {gama} (a tone curve other than sRGB's)"))
            );
        }
        // gAMA 45455 with other chromaticities: the cHRM decides.
        let p3 = [31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000];
        assert_eq!(
            chunks(|c| {
                c.gama = Some(45455);
                c.chrm = Some(p3);
            })
            .color()
            .not_srgb
            .as_deref(),
            Some("PNG cHRM chromaticities other than sRGB's")
        );
        assert!(
            chunks(|c| c.gama = Some(100_000))
                .color()
                .not_srgb
                .is_some()
        );
        assert!(chunks(|c| c.gama = Some(0)).color().not_srgb.is_some());
        // cHRM of sRGB alone (the sRGB curve assumed): sRGB, within the tolerance too.
        assert!(chunks(|c| c.chrm = Some(SRGB_CHRM)).color().is_srgb());
        let mut near = SRGB_CHRM;
        near[2] += 150;
        assert!(chunks(|c| c.chrm = Some(near)).color().is_srgb());
        // Display P3 primaries.
        let p3 = [31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000];
        let why = chunks(|c| c.chrm = Some(p3)).color().not_srgb.unwrap();
        assert_eq!(why, "PNG cHRM chromaticities other than sRGB's");
    }

    #[test]
    fn png_chunk_walk_finds_colour_chunks_and_exif_anywhere_before_iend() {
        fn chunk(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
            let mut c = (body.len() as u32).to_be_bytes().to_vec();
            c.extend(kind);
            c.extend(body);
            c.extend([0; 4]);
            c
        }
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(chunk(b"IHDR", &[0; 13]));
        png.extend(chunk(b"gAMA", &45455u32.to_be_bytes()));
        png.extend(chunk(b"sRGB", &[0]));
        png.extend(chunk(b"IDAT", &[1, 2, 3]));
        png.extend(chunk(b"eXIf", b"MM\0*"));
        png.extend(chunk(b"IEND", &[]));
        png.extend(chunk(b"cICP", &[9, 16, 0, 1]));
        let c = png_chunks(&png);
        assert_eq!((c.gama, c.srgb, c.cicp), (Some(45455), true, None));
        assert_eq!(c.exif.as_deref(), Some(&b"MM\0*"[..]));
        // A chunk running past the end stops the walk.
        let mut cut = png[..8].to_vec();
        cut.extend(chunk(b"sRGB", &[0]));
        cut.extend(&99u32.to_be_bytes());
        cut.extend(b"gAMA");
        assert!(png_chunks(&cut).srgb && png_chunks(&cut).gama.is_none());
    }

    #[test]
    fn the_record_writes_one_line_per_file_and_none_for_srgb() {
        let mut w = ColorWarnings::default();
        let other = ImageColor {
            source: None,
            not_srgb: Some("an unreadable ICC profile (PNG iCCP: no profile name)".into()),
        };
        let why = "its profile cannot be read";
        let line = w
            .report("/lib/a.png", &other, why, "Comp", "Sprite[0]")
            .unwrap();
        assert_eq!(
            line,
            "oxtrope: warning: image /lib/a.png has an unreadable ICC profile (PNG iCCP: no profile name); drawn without colour conversion: its profile cannot be read (composition Comp, at Sprite[0])"
        );
        assert_eq!(w.report("/lib/a.png", &other, why, "Comp", "Svg[1]"), None);
        assert_eq!(
            w.report("/lib/b.png", &ImageColor::default(), why, "Comp", "x"),
            None
        );
        assert_eq!(w.lines(), [line]);
    }
}
