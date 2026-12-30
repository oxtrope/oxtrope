//! PNG files built here, chunk by chunk, against the values the PNG specification (Third Edition)
//! gives their samples; no other decoder is asked.

use super::rgba8;

/// Channels per pixel of a color type.
fn channels(color: u8) -> usize {
    [1, 0, 3, 1, 2, 0, 4][usize::from(color)]
}

/// §9.2: the predictor `kind` of a byte with `a` left of it, `b` above and `c` above left.
fn predictor(kind: u8, a: u8, b: u8, c: u8) -> u8 {
    match kind {
        0 => 0,
        1 => a,
        2 => b,
        3 => u16::midpoint(u16::from(a), u16::from(b)) as u8,
        _ => {
            let [a16, b16, c16] = [a, b, c].map(i16::from);
            let p = a16 + b16 - c16;
            let [pa, pb, pc] = [a16, b16, c16].map(|v| (p - v).abs());
            if pa <= pb && pa <= pc {
                a
            } else if pb <= pc {
                b
            } else {
                c
            }
        }
    }
}

fn chunk(out: &mut Vec<u8>, kind: &[u8; 4], body: &[u8]) {
    out.extend((body.len() as u32).to_be_bytes());
    let from = out.len();
    out.extend(kind);
    out.extend(body);
    let crc = out[from..].iter().fold(u32::MAX, |crc, &b| {
        (0..8).fold(crc ^ u32::from(b), |c, _| {
            (c >> 1) ^ (0xedb8_8320 * (c & 1))
        })
    });
    out.extend((!crc).to_be_bytes());
}

/// A zlib stream of stored blocks.
fn zlib(data: &[u8]) -> Vec<u8> {
    let mut out = vec![0x78, 0x01];
    let blocks = data.chunks(0xffff).count();
    for (i, block) in data.chunks(0xffff).enumerate() {
        out.push(u8::from(i + 1 == blocks));
        out.extend((block.len() as u16).to_le_bytes());
        out.extend((!(block.len() as u16)).to_le_bytes());
        out.extend(block);
    }
    let (a, b) = data.iter().fold((1u32, 0u32), |(a, b), &d| {
        let a = (a + u32::from(d)) % 65521;
        (a, (b + a) % 65521)
    });
    out.extend(((b << 16) | a).to_be_bytes());
    out
}

/// One image: its samples at the file's own depth, row by row, `channels` per pixel.
struct Png {
    color: u8,
    depth: u8,
    width: usize,
    height: usize,
    interlaced: bool,
    samples: Vec<u16>,
    plte: Option<Vec<u8>>,
    trns: Option<Vec<u8>>,
}

impl Png {
    fn pixel(&self, x: usize, y: usize) -> &[u16] {
        let n = channels(self.color);
        &self.samples[(y * self.width + x) * n..][..n]
    }

    /// The rows of one (sub)image, packed (§7.2) and filtered with each filter type in turn (§9).
    fn rows(&self, xs: &[usize], ys: &[usize], out: &mut Vec<u8>) {
        if xs.is_empty() {
            return;
        }
        let bpp = (channels(self.color) * usize::from(self.depth)).div_ceil(8);
        let mut above: Vec<u8> = Vec::new();
        for (i, &y) in ys.iter().enumerate() {
            let mut bits: Vec<u8> = Vec::new();
            for &s in xs.iter().flat_map(|&x| self.pixel(x, y)) {
                bits.extend((0..self.depth).rev().map(|b| (s >> b & 1) as u8));
            }
            let row: Vec<u8> = bits
                .chunks(8)
                .map(|c| c.iter().enumerate().fold(0, |v, (k, b)| v | b << (7 - k)))
                .collect();
            above.resize(row.len(), 0);
            let kind = ((i + 1) % 5) as u8;
            out.push(kind);
            for (k, &v) in row.iter().enumerate() {
                let left = |r: &[u8]| if k >= bpp { r[k - bpp] } else { 0 };
                let p = predictor(kind, left(&row), above[k], left(&above));
                out.push(v.wrapping_sub(p));
            }
            above = row;
        }
    }

    fn bytes(&self) -> Vec<u8> {
        let mut data = Vec::new();
        // §8.2: (x start, y start, x step, y step) of the seven Adam7 passes.
        let passes: &[(usize, usize, usize, usize)] = if self.interlaced {
            &[
                (0, 0, 8, 8),
                (4, 0, 8, 8),
                (0, 4, 4, 8),
                (2, 0, 4, 4),
                (0, 2, 2, 4),
                (1, 0, 2, 2),
                (0, 1, 1, 2),
            ]
        } else {
            &[(0, 0, 1, 1)]
        };
        for &(x0, y0, dx, dy) in passes {
            let xs: Vec<usize> = (x0..self.width).step_by(dx).collect();
            let ys: Vec<usize> = (y0..self.height).step_by(dy).collect();
            self.rows(&xs, &ys, &mut data);
        }
        let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
        let mut ihdr = Vec::new();
        ihdr.extend((self.width as u32).to_be_bytes());
        ihdr.extend((self.height as u32).to_be_bytes());
        ihdr.extend([self.depth, self.color, 0, 0, u8::from(self.interlaced)]);
        chunk(&mut out, b"IHDR", &ihdr);
        if let Some(plte) = &self.plte {
            chunk(&mut out, b"PLTE", plte);
        }
        if let Some(trns) = &self.trns {
            chunk(&mut out, b"tRNS", trns);
        }
        chunk(&mut out, b"IDAT", &zlib(&data));
        chunk(&mut out, b"IEND", &[]);
        out
    }

    /// The RGBA8 the specification gives: samples under 8 bits scaled to the full range (§13.12),
    /// 16-bit ones cut to their high byte, and `key` compared at the file's depth.
    fn expected(&self, key: Option<&[u16]>) -> Vec<u8> {
        let to_8 = |s: u16| match self.depth {
            16 => (s >> 8) as u8,
            d => (s * (255 / ((1u16 << d) - 1))) as u8,
        };
        let mut out = Vec::new();
        for px in self.samples.chunks(channels(self.color)) {
            let opaque = if key == Some(px) { 0 } else { 255 };
            out.extend(match *px {
                [i] if self.color == 3 => {
                    let i = usize::from(i);
                    let rgb = &self.plte.as_ref().unwrap()[3 * i..][..3];
                    let alphas = self.trns.as_deref().unwrap_or_default();
                    [rgb[0], rgb[1], rgb[2], *alphas.get(i).unwrap_or(&255)]
                }
                [l] => [to_8(l), to_8(l), to_8(l), opaque],
                [l, a] => [to_8(l), to_8(l), to_8(l), to_8(a)],
                [r, g, b] => [to_8(r), to_8(g), to_8(b), opaque],
                [r, g, b, a] => [to_8(r), to_8(g), to_8(b), to_8(a)],
                _ => unreachable!(),
            });
        }
        out
    }
}

/// Every color type and depth (§11.2.1, table 12).
const KINDS: [(u8, u8); 15] = [
    (0, 1),
    (0, 2),
    (0, 4),
    (0, 8),
    (0, 16),
    (2, 8),
    (2, 16),
    (3, 1),
    (3, 2),
    (3, 4),
    (3, 8),
    (4, 8),
    (4, 16),
    (6, 8),
    (6, 16),
];

/// Repeatable pseudo-random samples; about a third of the pixels are `key`, and a third differ
/// from it by one in the last sample (at 16 bits: in the byte the 8-bit result drops).
fn samples(color: u8, depth: u8, pixels: usize, key: &[u16]) -> Vec<u16> {
    let mask = u16::MAX >> (16 - depth);
    let mut state = 0x9e37_79b9_u32;
    let mut next = || {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        (state >> 8) as u16
    };
    let mut out = Vec::new();
    for _ in 0..pixels {
        let kind = next() % 3;
        for c in 0..channels(color) {
            let near = u16::from(kind == 1 && c + 1 == channels(color));
            out.push(match key.get(c) {
                Some(k) if kind < 2 => (k ^ near) & mask,
                _ => next() & mask,
            });
        }
    }
    out
}

#[test]
fn every_color_type_and_depth_decodes_to_the_specified_rgba8() {
    // One row and one column, a last row that is the first, Adam7 passes that are empty, and
    // rows that end inside a byte.
    let sizes = [(1, 1), (1, 6), (6, 1), (3, 2), (8, 8), (13, 11), (33, 9)];
    let mut wrong = Vec::new();
    for (color, depth) in KINDS {
        let mask = u16::MAX >> (16 - depth);
        let key: Vec<u16> = [0x1234, 0x5677, 0x9abd]
            .iter()
            .take(channels(color))
            .map(|k| k & mask)
            .collect();
        // Whether the file has a tRNS, and what its unused high bits are (§11.3.1.1: ignored).
        let trns: &[Option<u16>] = match (color, depth) {
            (4 | 6, _) => &[None],
            (0 | 2, 1..=8) => &[None, Some(0), Some(0xffff)],
            _ => &[None, Some(0)],
        };
        for (&(width, height), &high) in sizes.iter().flat_map(|s| trns.iter().map(move |t| (s, t)))
        {
            for interlaced in [false, true] {
                let colors = 1usize << depth.min(8);
                let png = Png {
                    color,
                    depth,
                    width,
                    height,
                    interlaced,
                    samples: samples(color, depth, width * height, &key),
                    plte: (color == 3)
                        .then(|| (0..colors * 3).map(|i| (i * 37 + 11) as u8).collect()),
                    trns: high.map(|high| match color {
                        // Shorter than the palette: the other entries are opaque.
                        3 => (0..colors - 1).map(|i| (i * 91) as u8).collect(),
                        _ => key
                            .iter()
                            .flat_map(|k| (k | high & !mask).to_be_bytes())
                            .collect(),
                    }),
                };
                let want = png.expected(high.map(|_| &key[..]).filter(|_| color != 3));
                let got = rgba8(&png.bytes());
                if got.as_ref() != Ok(&(width, height, want)) {
                    wrong.push(format!(
                        "color {color} depth {depth} {width}x{height} tRNS {high:?} interlaced {interlaced}: {:?}",
                        got.err()
                    ));
                }
            }
        }
    }
    assert!(wrong.is_empty(), "{}:\n{}", wrong.len(), wrong.join("\n"));
}

/// A file that breaks the specification is an error, not a panic and not wrong pixels.
#[test]
fn a_misplaced_or_cut_trns_and_a_missing_palette_are_errors() {
    let png = |color, depth, trns: Option<&[u8]>| Png {
        color,
        depth,
        width: 3,
        height: 2,
        interlaced: false,
        samples: vec![0; 6 * channels(color)],
        plte: None,
        trns: trns.map(<[u8]>::to_vec),
    };
    for (color, depth) in KINDS {
        for len in [0, 1, 3, 4, 5, 7] {
            let trns = vec![0; len];
            let got = rgba8(&png(color, depth, Some(&trns)).bytes());
            assert!(got.is_err(), "color {color} depth {depth} tRNS of {len}");
        }
    }
    for color in [4, 6] {
        assert!(rgba8(&png(color, 8, Some(&[0; 6])).bytes()).is_err());
    }
    for depth in [1, 2, 4, 8] {
        let e = rgba8(&png(3, depth, None).bytes()).unwrap_err();
        assert!(e.contains("PLTE"), "{e}");
    }
}

/// Chunks after `IEND` are not part of the image; a second `IHDR` between the frames of an
/// animated file is an error.
#[test]
fn chunks_after_iend_do_not_count_and_a_second_ihdr_does_not_panic() {
    for (color, depth) in KINDS {
        let key = vec![5 & (u16::MAX >> (16 - depth)); channels(color)];
        let trns: Vec<u8> = key.iter().flat_map(|k| k.to_be_bytes()).collect();
        let png = Png {
            color,
            depth,
            width: 5,
            height: 3,
            interlaced: false,
            samples: samples(color, depth, 15, &key),
            plte: (color == 3).then(|| (0..768).map(|i| i as u8).collect()),
            trns: matches!(color, 0 | 2).then_some(trns),
        };
        let want = Ok((5, 3, png.expected(png.trns.as_ref().map(|_| &key[..]))));
        let plain = png.bytes();
        for (kind, len) in [(b"IHDR", 0), (b"tRNS", 2), (b"tRNS", 6), (b"PLTE", 3)] {
            let mut bytes = plain.clone();
            chunk(&mut bytes, kind, &vec![0; len]);
            assert_eq!(rgba8(&bytes), want, "{color} {depth} {kind:?} after IEND");
        }
        // acTL and fcTL before IDAT; then a second frame's fcTL and an empty IHDR.
        let fctl = |seq: u32| {
            let mut b: Vec<u8> = [seq, 5, 3, 0, 0].map(u32::to_be_bytes).concat();
            b.extend([0, 1, 0, 1, 0, 0]);
            b
        };
        let idat = plain.windows(4).position(|w| w == b"IDAT").unwrap() - 4;
        let mut animated = plain[..idat].to_vec();
        chunk(&mut animated, b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0]);
        chunk(&mut animated, b"fcTL", &fctl(0));
        animated.extend(&plain[idat..plain.len() - 12]);
        let mut second = animated.clone();
        chunk(&mut animated, b"IEND", &[]);
        assert_eq!(rgba8(&animated), want, "{color} {depth} animated");
        chunk(&mut second, b"fcTL", &fctl(1));
        chunk(&mut second, b"IHDR", &[]);
        chunk(&mut second, b"IEND", &[]);
        assert!(rgba8(&second).is_err(), "{color} {depth} a second IHDR");
    }
}

/// §11.2.2: a gray image shall not have a `PLTE`; one that does is drawn without it.
#[test]
fn a_gray_image_ignores_its_plte() {
    for depth in [1, 2, 4, 8, 16] {
        for keyed in [false, true] {
            let png = Png {
                color: 0,
                depth,
                width: 9,
                height: 4,
                interlaced: false,
                samples: samples(0, depth, 36, &[1]),
                plte: Some(vec![7; 6]),
                trns: keyed.then(|| vec![0, 1]),
            };
            let want = png.expected(keyed.then_some(&[1]));
            assert_eq!(rgba8(&png.bytes()), Ok((9, 4, want)), "{depth} {keyed}");
        }
    }
}

/// §11.2.1, table 12: only gray and palette images may have fewer than 8 bits.
#[test]
fn a_forbidden_depth_is_an_error() {
    for color in [2, 4, 6] {
        for depth in [1, 2, 4] {
            let png = Png {
                color,
                depth,
                width: 3,
                height: 2,
                interlaced: false,
                samples: vec![0; 6 * channels(color)],
                plte: None,
                trns: None,
            };
            let e = rgba8(&png.bytes()).unwrap_err();
            assert!(e.contains("bit depth"), "{e}");
        }
    }
}
