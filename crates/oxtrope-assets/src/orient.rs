//! EXIF orientation: applied at decode, so every consumer gets the oriented pixels and the oriented
//! size (CSS Images 3 `image-orientation: from-image`). The tag is TIFF 6.0 tag 274 in IFD0 of the
//! EXIF block (JPEG `APP1`, PNG `eXIf`, WebP `EXIF`). A block without the tag, a value outside 1..=8
//! or a block that cannot be read leaves the image as stored (Oxtrope's choice: metadata never fails a
//! decode).

/// The orientation of an EXIF block (a TIFF header, with or without the `Exif\0\0` prefix JPEG
/// puts before it); `None` when there is none to apply.
pub(crate) fn exif_orientation(exif: &[u8]) -> Option<u8> {
    let tiff = exif.strip_prefix(b"Exif\0\0").unwrap_or(exif);
    let big = match tiff.get(..4)? {
        b"MM\0*" => true,
        b"II*\0" => false,
        _ => return None,
    };
    let u16_at = |at: usize| -> Option<u16> {
        let b = tiff.get(at..at + 2)?;
        Some(if big {
            u16::from_be_bytes([b[0], b[1]])
        } else {
            u16::from_le_bytes([b[0], b[1]])
        })
    };
    let u32_at = |at: usize| -> Option<u32> {
        let b = tiff.get(at..at + 4)?;
        let b = [b[0], b[1], b[2], b[3]];
        Some(if big {
            u32::from_be_bytes(b)
        } else {
            u32::from_le_bytes(b)
        })
    };
    let ifd = u32_at(4)? as usize;
    let count = usize::from(u16_at(ifd)?);
    for i in 0..count {
        let entry = ifd.checked_add(2 + 12 * i)?;
        // Orientation: SHORT, count 1, the value in the first two bytes of the value field.
        if u16_at(entry)? == 0x0112 {
            if u16_at(entry + 2)? != 3 || u32_at(entry + 4)? != 1 {
                return None;
            }
            let value = u16_at(entry + 8)?;
            return (1..=8).contains(&value).then_some(value as u8);
        }
    }
    None
}

/// The pixels of a `width`×`height` RGBA8 image as orientation `o` shows them, and their size
/// (orientations 5–8 swap width and height).
pub(crate) fn orient(o: u8, width: u32, height: u32, rgba: &[u8]) -> (u32, u32, Vec<u8>) {
    if o <= 1 || o > 8 {
        return (width, height, rgba.to_vec());
    }
    let (w, h) = (width as usize, height as usize);
    let (ow, oh) = if o >= 5 { (h, w) } else { (w, h) };
    let mut out = vec![0u8; rgba.len()];
    for y in 0..oh {
        for x in 0..ow {
            // The stored column and row shown at (x, y).
            let (sx, sy) = match o {
                2 => (w - 1 - x, y),
                3 => (w - 1 - x, h - 1 - y),
                4 => (x, h - 1 - y),
                5 => (y, x),
                6 => (y, h - 1 - x),
                7 => (w - 1 - y, h - 1 - x),
                _ => (w - 1 - y, x),
            };
            let from = (sy * w + sx) * 4;
            let to = (y * ow + x) * 4;
            out[to..to + 4].copy_from_slice(&rgba[from..from + 4]);
        }
    }
    (ow as u32, oh as u32, out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiff(big: bool, entries: &[(u16, u16, u32, u16)]) -> Vec<u8> {
        let p16 = |v: u16| {
            if big {
                v.to_be_bytes()
            } else {
                v.to_le_bytes()
            }
        };
        let p32 = |v: u32| {
            if big {
                v.to_be_bytes()
            } else {
                v.to_le_bytes()
            }
        };
        let mut b = if big {
            b"MM\0*".to_vec()
        } else {
            b"II*\0".to_vec()
        };
        b.extend(p32(8));
        b.extend(p16(entries.len() as u16));
        for &(tag, kind, count, value) in entries {
            b.extend(p16(tag));
            b.extend(p16(kind));
            b.extend(p32(count));
            b.extend(p16(value));
            b.extend([0, 0]);
        }
        b.extend(p32(0));
        b
    }

    #[test]
    fn the_orientation_tag_is_read_in_both_byte_orders_after_other_tags() {
        for big in [true, false] {
            for o in 1..=8 {
                let t = tiff(big, &[(0x010f, 2, 1, 0), (0x0112, 3, 1, o)]);
                assert_eq!(exif_orientation(&t), Some(o as u8));
                let mut prefixed = b"Exif\0\0".to_vec();
                prefixed.extend(&t);
                assert_eq!(exif_orientation(&prefixed), Some(o as u8));
            }
        }
    }

    #[test]
    fn missing_bad_or_unreadable_orientations_leave_the_image_as_stored() {
        assert_eq!(exif_orientation(&tiff(true, &[(0x010f, 2, 1, 0)])), None);
        for value in [0, 9, 0xffff] {
            assert_eq!(
                exif_orientation(&tiff(true, &[(0x0112, 3, 1, value)])),
                None
            );
        }
        // A LONG or a count of 2 is not the tag's form.
        assert_eq!(exif_orientation(&tiff(false, &[(0x0112, 4, 1, 6)])), None);
        assert_eq!(exif_orientation(&tiff(false, &[(0x0112, 3, 2, 6)])), None);
        let mut cut = tiff(true, &[(0x0112, 3, 1, 6)]);
        cut.truncate(16);
        assert_eq!(exif_orientation(&cut), None);
        assert_eq!(exif_orientation(b"XX*\0\0\0\0\x08"), None);
        assert_eq!(exif_orientation(b""), None);
    }

    /// A 3×2 image of pixel ids 0..6 (row-major); orientation 6 shows stored row 0 as the right
    /// column and stored column 0 as the top row (TIFF 6.0 tag 274).
    #[test]
    fn orientation_six_turns_the_stored_image_a_quarter_clockwise() {
        let rgba: Vec<u8> = (0..6u8).flat_map(|i| [i, 0, 0, 255]).collect();
        let (w, h, out) = orient(6, 3, 2, &rgba);
        assert_eq!((w, h), (2, 3));
        let ids: Vec<u8> = out.chunks(4).map(|p| p[0]).collect();
        assert_eq!(ids, [3, 0, 4, 1, 5, 2]);
        let (_, _, same) = orient(1, 3, 2, &rgba);
        assert_eq!(same, rgba);
    }
}
