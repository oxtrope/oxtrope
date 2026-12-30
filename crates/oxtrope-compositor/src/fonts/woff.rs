//! WOFF and WOFF2 font files decoded at `register_font`: told by the signature (W3C WOFF 1.0 §3
//! `wOFF`, WOFF 2.0 §4 `wOF2`), whatever the file's name, and decoded to the sfnt they carry (WOFF
//! 1.0: zlib per table; WOFF 2.0: one Brotli stream and the `glyf`/`loca`/`hmtx` transforms) by the
//! pure-Rust `wuff` decoder. The decoded font is at most [`MAX_DECODED`] bytes, Oxtrope's bound: a
//! size declared over it is refused before anything is inflated, and the decoder's transient memory
//! is bounded by about 7 times that ([`decode`]).

/// The most bytes a WOFF or WOFF2 file may decode to (128 MiB).
pub const MAX_DECODED: usize = 128 * 1024 * 1024;

/// The container of a WOFF or WOFF2 file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Woff,
    Woff2,
}

impl Kind {
    /// The container's name in messages.
    pub fn name(self) -> &'static str {
        match self {
            Self::Woff => "WOFF",
            Self::Woff2 => "WOFF2",
        }
    }

    /// The container of `bytes` by its signature, `None` for any other file.
    pub fn of(bytes: &[u8]) -> Option<Self> {
        if bytes.starts_with(b"wOFF") {
            Some(Self::Woff)
        } else if bytes.starts_with(b"wOF2") {
            Some(Self::Woff2)
        } else {
            None
        }
    }
}

/// Why a WOFF or WOFF2 file does not decode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Cut short, inconsistent or not decodable.
    Malformed,
    /// Its font decodes, or says it decodes, to more than [`MAX_DECODED`] bytes.
    TooLarge,
}

fn u16_at(b: &[u8], at: usize) -> Option<usize> {
    Some(usize::from(u16::from_be_bytes(
        b.get(at..at + 2)?.try_into().ok()?,
    )))
}

fn u32_at(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from(u32::from_be_bytes(
        b.get(at..at + 4)?.try_into().ok()?,
    )))
}

/// A WOFF 2.0 `UIntBase128` (§6.1.1): at most 5 bytes, no leading zero byte, no overflow.
fn base128(b: &[u8], at: &mut usize) -> Option<u64> {
    let mut v = 0u64;
    for i in 0..5 {
        let c = *b.get(*at)?;
        *at += 1;
        if i == 0 && c == 0x80 {
            return None;
        }
        v = (v << 7) | u64::from(c & 0x7f);
        if v > u64::from(u32::MAX) {
            return None;
        }
        if c & 0x80 == 0 {
            return Some(v);
        }
    }
    None
}

/// The sizes the file declares, checked against the bound before decoding: the header's
/// `totalSfntSize` (both formats) and the table directory's.
///
/// WOFF 1.0 (§5): a table with `compLength` = `origLength` is stored and copied as it is, one
/// with `compLength` < `origLength` inflated into `origLength` bytes; `compLength` > `origLength`
/// is malformed, and so is a tag listed twice. The sum of `origLength` (what the decoder writes) is
/// at most the bound.
///
/// WOFF 2.0 (§5): the sum of the tables' `origLength` (the decoded font) and of the lengths in the
/// Brotli stream (`transformLength` for a transformed table) are each at most the bound.
fn declared(bytes: &[u8], kind: Kind) -> Result<(), Refusal> {
    let header = match kind {
        Kind::Woff => 44,
        Kind::Woff2 => 48,
    };
    if bytes.len() < header {
        return Err(Refusal::Malformed);
    }
    let bound = MAX_DECODED as u64;
    let total = u32_at(bytes, 16).ok_or(Refusal::Malformed)?;
    if total > bound {
        return Err(Refusal::TooLarge);
    }
    let tables = u16_at(bytes, 12).ok_or(Refusal::Malformed)?;
    let (mut decoded, mut stream) = (0u64, 0u64);
    match kind {
        Kind::Woff => {
            let mut tags = std::collections::HashSet::new();
            for i in 0..tables {
                let entry = header + 20 * i;
                let tag = bytes.get(entry..entry + 4).ok_or(Refusal::Malformed)?;
                let comp = u32_at(bytes, entry + 8).ok_or(Refusal::Malformed)?;
                let orig = u32_at(bytes, entry + 12).ok_or(Refusal::Malformed)?;
                if comp > orig || !tags.insert(tag) {
                    return Err(Refusal::Malformed);
                }
                decoded += orig;
            }
        }
        Kind::Woff2 => {
            let mut at = header;
            for _ in 0..tables {
                let flags = *bytes.get(at).ok_or(Refusal::Malformed)?;
                at += 1;
                let index = flags & 63;
                if index == 63 {
                    at += 4;
                }
                let orig = base128(bytes, &mut at).ok_or(Refusal::Malformed)?;
                // `glyf` (10) and `loca` (11) are transformed at version 0, every other table at
                // a version other than 0 (§5.1).
                let version = flags >> 6;
                let transformed = if matches!(index, 10 | 11) {
                    version == 0
                } else {
                    version != 0
                };
                let in_stream = if transformed {
                    base128(bytes, &mut at).ok_or(Refusal::Malformed)?
                } else {
                    orig
                };
                decoded += orig;
                stream += in_stream;
            }
        }
    }
    if decoded > bound || stream > bound {
        return Err(Refusal::TooLarge);
    }
    Ok(())
}

/// The sfnt a WOFF or WOFF2 file carries, at most [`MAX_DECODED`] bytes. `wuff` allocates what the
/// checked directory declares: a WOFF 1.0 table into `origLength` bytes, the WOFF 2.0 Brotli stream
/// into the directory's stream size. Its transient memory beside the output is bounded by about 7
/// times the bound: the WOFF 2.0 `glyf` transform reserves each glyph's points (12 bytes each) from
/// the counts in the stream before it checks them.
pub fn decode(bytes: &[u8], kind: Kind) -> Result<Vec<u8>, Refusal> {
    declared(bytes, kind)?;
    let sfnt = match kind {
        Kind::Woff => wuff::decompress_woff1(bytes),
        Kind::Woff2 => wuff::decompress_woff2(bytes),
    }
    .map_err(|_| Refusal::Malformed)?;
    if sfnt.len() > MAX_DECODED {
        return Err(Refusal::TooLarge);
    }
    Ok(sfnt)
}
