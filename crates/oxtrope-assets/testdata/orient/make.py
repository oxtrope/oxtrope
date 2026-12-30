"""Writes Oxtrope's own EXIF orientation and ICC profile fixtures.

The upright picture is 24x16: six flat 8x8 blocks (3 columns, 2 rows), all colours different, so each of the
8 EXIF orientations gives a different stored image. `orient-<n>.<ext>` stores the upright picture transformed by
the inverse of orientation n and tags it with orientation n, so every file shows the upright picture once the
orientation is applied; orientations 5-8 store 16x24. Odd n write the TIFF block little-endian (II), even n
big-endian (MM). `icc-srgb.<ext>` carries a profile equivalent to sRGB (sRGB colorants, the sRGB tone curve as a
`para` curve), `icc-other.<ext>` one that is not (wider colorants). For the conversion to sRGB: `icc-lut.png`
carries a LUT-only profile (an `A2B0` `lut16Type` table of wide colorants, no matrix/TRC tags), `icc-broken.png`
a profile whose size field is not its length (unreadable, so not converted); `expected.json` holds the sRGB
colour of each upright block of `icc-other` and `icc-lut` once converted, computed here in floating point from
the ICC model (device -> D50 XYZ by the profile, -> linear sRGB by the inverse of sRGB's D50 colorant matrix,
clipped, the sRGB curve, rounded). JPEG at quality 100 without chroma subsampling, WebP lossless; the PNG files
are written here, chunk by chunk.

Run with Pillow: python3 -I make.py (from this directory).
"""

import json
import struct
import sys
import zlib
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
COLOURS = [
    [(220, 40, 40), (40, 200, 60), (40, 60, 220)],
    [(230, 210, 40), (200, 40, 200), (40, 200, 210)],
]

# Stored -> displayed transform of each orientation (TIFF 6.0 tag 274); the stored image is the inverse of it.
INVERSE = {
    1: None,
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_90,  # displayed = stored turned 90 degrees clockwise
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_270,  # displayed = stored turned 90 degrees counter-clockwise
}


def upright():
    img = Image.new("RGB", (24, 16))
    for row, colours in enumerate(COLOURS):
        for col, rgb in enumerate(colours):
            img.paste(rgb, (col * 8, row * 8, col * 8 + 8, row * 8 + 8))
    return img


def tiff(orientation):
    """A TIFF block with IFD0 holding only the Orientation tag."""
    e = "<" if orientation % 2 else ">"
    head = (b"II" if e == "<" else b"MM") + struct.pack(e + "HI", 42, 8)
    entry = struct.pack(e + "HHI", 0x0112, 3, 1) + struct.pack(e + "HH", orientation, 0)
    return head + struct.pack(e + "H", 1) + entry + struct.pack(e + "I", 0)


def s15(v):
    return struct.pack(">i", round(v * 65536))


def srgb_decode(v):
    return v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4


def srgb_encode(y):
    return 12.92 * y if y <= 0.0031308 else 1.055 * y ** (1 / 2.4) - 0.055


def lut16(colorants):
    """An `mft2` A2B table: 3 inputs, 3 outputs, 2 grid points holding the linear map of the colorants (exact
    under trilinear interpolation), 4096-entry sRGB decoding input tables, identity output tables; XYZ 1.0 at
    0x8000."""
    n = 4096
    body = b"mft2" + b"\0" * 4 + bytes([3, 3, 2, 0]) + b"".join(s15(v) for v in (1, 0, 0, 0, 1, 0, 0, 0, 1))
    body += struct.pack(">HH", n, 2)
    table = b"".join(struct.pack(">H", round(srgb_decode(i / (n - 1)) * 65535)) for i in range(n))
    body += table * 3
    for r in (0, 1):
        for g in (0, 1):
            for b in (0, 1):
                xyz = [r * colorants[0][k] + g * colorants[1][k] + b * colorants[2][k] for k in range(3)]
                body += b"".join(struct.pack(">H", min(65535, round(v * 32768))) for v in xyz)
    body += struct.pack(">HH", 0, 65535) * 3
    return body


def icc(colorants, name, lut=False):
    """A v4 RGB display profile: XYZ colorants (D50) and the sRGB curve as `para` type 3 in matrix/TRC tags, or
    (`lut`) the same as an `A2B0` table only."""
    para = b"para" + b"\0" * 4 + struct.pack(">HH", 3, 0) + b"".join(
        s15(v) for v in (2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045))
    desc = name.encode("utf-16-be")
    mluc = b"mluc" + b"\0" * 4 + struct.pack(">II", 1, 12) + b"enUS" + struct.pack(">II", len(desc), 28) + desc
    tags = [(b"desc", mluc), (b"wtpt", b"XYZ " + b"\0" * 4 + s15(0.9642) + s15(1.0) + s15(0.8249))]
    if lut:
        tags.append((b"A2B0", lut16(colorants)))
    else:
        for sig, xyz in zip((b"rXYZ", b"gXYZ", b"bXYZ"), colorants):
            tags.append((sig, b"XYZ " + b"\0" * 4 + b"".join(s15(v) for v in xyz)))
        tags += [(b"rTRC", para), (b"gTRC", para), (b"bTRC", para)]
    offset = 128 + 4 + 12 * len(tags)
    table, data = b"", b""
    for sig, body in tags:
        while (offset + len(data)) % 4:
            data += b"\0"
        table += sig + struct.pack(">II", offset + len(data), len(body))
        data += body
    body = struct.pack(">I", len(tags)) + table + data
    size = 128 + len(body)
    header = (struct.pack(">I", size) + b"\0" * 4 + struct.pack(">I", 0x04300000) + b"mntrRGB XYZ "
              + b"\0" * 12 + b"acsp" + b"\0" * 28 + s15(0.9642) + s15(1.0) + s15(0.8249) + b"\0" * 48)
    assert len(header) == 128
    return header + body


SRGB_COLORANTS = [(0.4361, 0.2225, 0.0139), (0.3851, 0.7169, 0.0971), (0.1431, 0.0606, 0.7141)]
WIDE = [(0.5151, 0.2412, -0.0011), (0.2920, 0.6922, 0.0419), (0.1571, 0.0666, 0.7841)]
# `lut16Type` XYZ holds no negative value: red's Z at 0.
WIDE_LUT = [(0.5151, 0.2412, 0.0), (0.2920, 0.6922, 0.0419), (0.1571, 0.0666, 0.7841)]
# The profile names below and in `iCCP` are in the committed files' bytes, so they keep the engine's old name.
SRGB = icc(SRGB_COLORANTS, "BareFrame sRGB test")
OTHER = icc(WIDE, "BareFrame wide test")
LUT = icc(WIDE_LUT, "BareFrame wide LUT test", lut=True)
# Its size field one byte short of its length: unreadable.
BROKEN = struct.pack(">I", len(OTHER) - 1) + OTHER[4:]

# sRGB's colorants adapted to D50 (Bradford), as Oxtrope's conversion computes them from the sRGB chromaticities.
BRADFORD = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]]


def matmul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]


def matvec(m, v):
    return [sum(m[i][k] * v[k] for k in range(3)) for i in range(3)]


def inverse(m):
    (a, b, c), (d, e, f), (g, h, i) = m
    det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
    return [[(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
            [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
            [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det]]


def srgb_to_d50():
    xyz = lambda x, y: [x / y, 1.0, (1 - x - y) / y]
    prims = [xyz(0.64, 0.33), xyz(0.30, 0.60), xyz(0.15, 0.06)]
    cols = [[prims[j][i] for j in range(3)] for i in range(3)]
    w = xyz(0.3127, 0.3290)
    s = matvec(inverse(cols), w)
    m = [[cols[i][j] * s[j] for j in range(3)] for i in range(3)]
    src, dst = matvec(BRADFORD, w), matvec(BRADFORD, [0.9642, 1.0, 0.8249])
    scale = [[dst[i] / src[i] if i == j else 0 for j in range(3)] for i in range(3)]
    return matmul(matmul(inverse(BRADFORD), matmul(scale, BRADFORD)), m)


def converted(rgb, colorants, encode):
    """The sRGB code of device code `rgb` under a profile of `colorants` and the sRGB curve; `encode` turns a D50
    XYZ value into what the profile stores (the identity for matrix/TRC tags, the 16-bit table for a LUT)."""
    lin = [srgb_decode(v / 255) for v in rgb]
    xyz = encode([sum(colorants[j][k] * lin[j] for j in range(3)) for k in range(3)])
    to_srgb = inverse(srgb_to_d50())
    return [round(srgb_encode(min(1.0, max(0.0, v))) * 255) for v in matvec(to_srgb, xyz)]


def chunk(kind, body):
    return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body))


def png(img, exif=None, profile=None):
    w, h = img.size
    raw = b"".join(b"\0" + img.tobytes()[y * w * 3:(y + 1) * w * 3] for y in range(h))
    out = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
    if profile is not None:
        out += chunk(b"iCCP", b"BareFrame\0\0" + zlib.compress(profile))
    if exif is not None:
        out += chunk(b"eXIf", exif)
    return out + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


def write(img, stem, exif=None, profile=None):
    (HERE / f"{stem}.png").write_bytes(png(img, exif, profile))
    extra = {} if profile is None else {"icc_profile": profile}
    jpeg_exif = {} if exif is None else {"exif": b"Exif\0\0" + exif}
    img.save(HERE / f"{stem}.jpg", quality=100, subsampling=0, **jpeg_exif, **extra)
    webp_exif = {} if exif is None else {"exif": exif}
    img.save(HERE / f"{stem}.webp", lossless=True, exact=True, **webp_exif, **extra)


def main():
    base = upright()
    for n, inverse in INVERSE.items():
        stored = base if inverse is None else base.transpose(inverse)
        write(stored, f"orient-{n}", exif=tiff(n))
    write(base, "icc-srgb", profile=SRGB)
    write(base, "icc-other", profile=OTHER)
    (HERE / "icc-lut.png").write_bytes(png(base, profile=LUT))
    (HERE / "icc-broken.png").write_bytes(png(base, profile=BROKEN))
    same = lambda xyz: xyz
    expected = {
        "upright": COLOURS,
        "icc-other": [[converted(c, WIDE, same) for c in row] for row in COLOURS],
        "icc-lut": [[converted(c, WIDE_LUT, same) for c in row] for row in COLOURS],
    }
    (HERE / "expected.json").write_text(json.dumps(expected, indent=1) + "\n")


if __name__ == "__main__":
    sys.exit(main())
