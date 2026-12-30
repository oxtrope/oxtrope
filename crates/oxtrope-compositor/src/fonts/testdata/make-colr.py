"""Builds Oxtrope's own test font `colr.ttf` ("BF COLR") for canvas colour glyphs
(`CanvasColorDto`). Every glyph is generated here from nothing but the
numbers below (no third-party font data), so the file is Oxtrope's own, under the repository's terms.

1000 units per em, advance 1000. Palette 0: red, green, blue, yellow, blue at half alpha.
- `A` COLRv0: the square in red, the diamond in half-alpha blue, the bar in the foreground colour (0xFFFF).
- `B` COLRv1 linear gradient, pad, three stops; `C` linear, repeat; `D` radial, pad; `E` radial, reflect, nested
  circles off centre; `F` sweep 30°–120°, repeat; `G` a composite (the diamond's horizontal gradient multiplied over a
  yellow square); `H` layers under transforms (a rotated gradient bar, a scaled triangle, a translucent square).
- `I` a composite with the Porter-Duff mode `src_in` (unbounded: refused in `Text` and canvas).
- `J` a sweep repeating every 0.1° (canvas refuses it: more than 1024 stops once unrolled).
- `K` an `SVG ` table glyph: a gradient square, a half-opaque group, a round-capped stroke, under a transform.
- `L` an `SVG ` table glyph with a mask (canvas refuses it).
- `M` an `sbix` PNG glyph (64 px strike at 64 ppem, four coloured quadrants, origin offsets 10, -5) over a box.
- `N` to `S` composites with the bounded Porter-Duff modes `src_atop`, `dest_over`, `dest_out`, `xor`, `plus` and
  `dest`: a blue source square (400..900) over a red backdrop square (100..600).
- `U` an `SVG ` table glyph clipped by a clip path of two `use` elements: a rectangle (a group in the clip path) and
  an image (skipped in a clip path, as `resvg` draws it).
- `V` an `SVG ` table glyph with degenerate linear gradients (both points equal): repeat on the left half (the
  gradient's average colour), pad on the right half (its last stop).
- `W` an `SVG ` table glyph: a wide horizontal stroke painted by a repeating vertical linear gradient (unrolled over
  the stroke's reach, not the line's zero height).
- `o` an outline glyph (a box), `space` blank.

Run with fontTools (`python3 -I make-colr.py`); the output is checked in, so tests need no Python.
"""

import base64
import os
import struct
import sys
import zlib

from fontTools.colorLib.builder import buildCOLR, buildCPAL
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import newTable
from fontTools.ttLib.tables.sbixGlyph import Glyph as SbixGlyph
from fontTools.ttLib.tables.sbixStrike import Strike

RED, GREEN, BLUE, YELLOW, HALF_BLUE = 0, 1, 2, 3, 4
FOREGROUND = 0xFFFF
COLOR = list("ABCDEFGHIJNOPQRS")
SVG_GLYPHS = ["K", "L", "M", "U", "V", "W"]
GLYPHS = [".notdef", "space", "o", "sq", "dia", "tri", "bar", "back", "front"] + COLOR + SVG_GLYPHS
CMAP = {0x20: "space", 0x6F: "o", **{ord(c): c for c in COLOR + SVG_GLYPHS}}
FAMILY = "BF COLR"


def poly(points):
    pen = TTGlyphPen(None)
    pen.moveTo(points[0])
    for p in points[1:]:
        pen.lineTo(p)
    pen.closePath()
    return pen.glyph()


SHAPES = {
    "sq": [(0, 0), (0, 1000), (1000, 1000), (1000, 0)],
    "dia": [(500, 50), (50, 500), (500, 950), (950, 500)],
    "tri": [(100, 100), (500, 900), (900, 100)],
    "bar": [(100, 350), (100, 650), (900, 650), (900, 350)],
    "o": [(100, 0), (100, 700), (600, 700), (600, 0)],
    "back": [(100, 100), (100, 600), (600, 600), (600, 100)],
    "front": [(400, 400), (400, 900), (900, 900), (900, 400)],
    "M": [(100, -100), (100, 800), (900, 800), (900, -100)],
}


def line(extend, stops):
    return {"Extend": extend, "ColorStop": [{"StopOffset": o, "PaletteIndex": p, "Alpha": a} for o, p, a in stops]}


def glyph(name, paint):
    return {"Format": 10, "Paint": paint, "Glyph": name}  # PaintGlyph


def solid(index, alpha=1.0):
    return {"Format": 2, "PaletteIndex": index, "Alpha": alpha}  # PaintSolid


def linear(extend, stops, p0, p1, p2):
    return {"Format": 4, "ColorLine": line(extend, stops), "x0": p0[0], "y0": p0[1], "x1": p1[0], "y1": p1[1],
            "x2": p2[0], "y2": p2[1]}


def radial(extend, stops, c0, r0, c1, r1):
    return {"Format": 6, "ColorLine": line(extend, stops), "x0": c0[0], "y0": c0[1], "r0": r0, "x1": c1[0],
            "y1": c1[1], "r1": r1}


def sweep(extend, stops, start, end):
    return {"Format": 8, "ColorLine": line(extend, stops), "centerX": 500, "centerY": 500, "startAngle": start,
            "endAngle": end}


def composite(mode, source, backdrop):
    return {"Format": 32, "SourcePaint": source, "CompositeMode": mode, "BackdropPaint": backdrop}


RGB = [(0, RED, 1.0), (0.5, GREEN, 1.0), (1, BLUE, 1.0)]
RB = [(0, RED, 1.0), (1, BLUE, 1.0)]

PAINTS = {
    "A": [("sq", RED), ("dia", HALF_BLUE), ("bar", FOREGROUND)],
    "B": glyph("sq", linear("pad", RGB, (100, 100), (900, 900), (100, 900))),
    "C": glyph("sq", linear("repeat", RB, (300, 500), (500, 500), (300, 700))),
    "D": glyph("sq", radial("pad", RGB, (500, 500), 50, (500, 500), 450)),
    "E": glyph("sq", radial("reflect", RB, (400, 450), 30, (500, 500), 200)),
    "F": glyph("sq", sweep("repeat", RB, 30, 120)),
    "G": composite("multiply", glyph("dia", linear("pad", RGB, (50, 500), (950, 500), (50, 900))),
                   glyph("sq", solid(YELLOW))),
    "H": {"Format": 1, "Layers": [
        glyph("sq", solid(BLUE, 0.6)),
        {"Format": 26, "Paint": glyph("bar", linear("pad", RB, (100, 500), (900, 500), (100, 900))), "angle": 30,
         "centerX": 500, "centerY": 500},  # PaintRotateAroundCenter
        {"Format": 18, "Paint": glyph("tri", solid(RED)), "scaleX": 0.5, "scaleY": 0.75, "centerX": 500,
         "centerY": 500},  # PaintScaleAroundCenter
    ]},
    "I": composite("src_in", glyph("dia", solid(GREEN)), glyph("sq", solid(RED))),
    "J": glyph("sq", sweep("repeat", RB, 0, 0.1)),
    **{ch: composite(mode, glyph("front", solid(BLUE)), glyph("back", solid(RED)))
       for ch, mode in zip("NOPQRS", ["src_atop", "dest_over", "dest_out", "xor", "plus", "dest"])},
}

SVG_K = ('<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="g" x1="0" y1="0" x2="1000" y2="0" '
         'gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ff0000"/><stop offset="1" '
         'stop-color="#0000ff"/></linearGradient></defs><g transform="translate(0 -1000) rotate(10 500 500)">'
         '<rect x="100" y="100" width="800" height="800" fill="url(#g)"/><g opacity="0.5"><circle cx="500" cy="500" '
         'r="300" fill="#00ff00"/></g><path d="M250 750 L750 250" fill="none" stroke="#000000" stroke-width="80" '
         'stroke-linecap="round"/></g></svg>')
SVG_L = ('<svg xmlns="http://www.w3.org/2000/svg"><defs><mask id="m"><rect x="0" y="-1000" width="500" height="1000" '
         'fill="#ffffff"/></mask></defs><rect x="100" y="-900" width="800" height="800" fill="#ff0000" '
         'mask="url(#m)"/></svg>')


SVG_U = ('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs>'
         '<image id="im" x="0" y="-1000" width="1000" height="1000" xlink:href="data:image/png;base64,{png}"/>'
         '<rect id="r" x="200" y="-800" width="600" height="600"/><clipPath id="c"><use xlink:href="#r" '
         'opacity="0.3"/><use xlink:href="#im"/></clipPath></defs>'
         '<rect x="0" y="-1000" width="1000" height="1000" fill="#00ff00" clip-path="url(#c)"/></svg>')
SVG_V = ('<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="r" x1="500" y1="-500" x2="500" y2="-500" '
         'gradientUnits="userSpaceOnUse" spreadMethod="repeat"><stop offset="0" stop-color="#ff0000"/><stop '
         'offset="1" stop-color="#0000ff"/></linearGradient><linearGradient id="p" x1="500" y1="-500" x2="500" '
         'y2="-500" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#ff0000"/><stop offset="1" '
         'stop-color="#0000ff"/></linearGradient></defs><rect x="100" y="-900" width="400" height="800" '
         'fill="url(#r)"/><rect x="500" y="-900" width="400" height="800" fill="url(#p)"/></svg>')
SVG_W = ('<svg xmlns="http://www.w3.org/2000/svg"><defs><linearGradient id="s" x1="0" y1="-500" x2="0" y2="-200" '
         'gradientUnits="userSpaceOnUse" spreadMethod="repeat"><stop offset="0" stop-color="#ff0000"/><stop '
         'offset="1" stop-color="#0000ff"/></linearGradient></defs><path d="M150 -500 L850 -500" fill="none" '
         'stroke="url(#s)" stroke-width="500"/></svg>')


def png(size):
    """A `size` x `size` 8-bit RGBA PNG of four quadrants: red, green (top), blue, half-transparent white."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    half = size // 2
    rows = []
    for y in range(size):
        row = b"\0"
        for x in range(size):
            row += [[b"\xff\0\0\xff", b"\0\xff\0\xff"], [b"\0\0\xff\xff", b"\xff\xff\xff\x80"]][y >= half][x >= half]
        rows.append(row)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b""))


def main():
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    empty = TTGlyphPen(None).glyph()
    fb.setupGlyf({name: poly(SHAPES.get(name, SHAPES["sq"])) if name != "space" else empty for name in GLYPHS})
    lsb = {name: min(x for x, _ in SHAPES.get(name, SHAPES["sq"])) for name in GLYPHS}
    fb.setupHorizontalMetrics({name: (1000, 0 if name == "space" else lsb[name]) for name in GLYPHS})
    fb.setupHorizontalHeader(ascent=1000, descent=-200)
    fb.setupNameTable({"familyName": FAMILY, "styleName": "Regular", "psName": "BFCOLR-Regular"})
    fb.setupOS2(sTypoAscender=1000, sTypoDescender=-200, usWinAscent=1000, usWinDescent=200, usWeightClass=400,
                fsSelection=0x40)
    fb.setupPost()
    glyph_map = fb.font.getReverseGlyphMap()
    fb.font["COLR"] = buildCOLR(PAINTS, glyphMap=glyph_map)
    fb.font["CPAL"] = buildCPAL([[(1.0, 0.0, 0.0, 1.0), (0.0, 1.0, 0.0, 1.0), (0.0, 0.0, 1.0, 1.0),
                                  (1.0, 1.0, 0.0, 1.0), (0.0, 0.0, 1.0, 0.5)]])
    svg = newTable("SVG ")
    svg_u = SVG_U.replace("{png}", base64.b64encode(png(4)).decode("ascii"))
    svg.docList = [(doc, GLYPHS.index(ch), GLYPHS.index(ch))
                   for ch, doc in [("K", SVG_K), ("L", SVG_L), ("U", svg_u), ("V", SVG_V), ("W", SVG_W)]]
    fb.font["SVG "] = svg
    sbix = newTable("sbix")
    strike = Strike(ppem=64, resolution=72)
    strike.glyphs["M"] = SbixGlyph(glyphName="M", graphicType="png ", imageData=png(64), originOffsetX=10,
                                   originOffsetY=-5)
    sbix.strikes = {64: strike}
    fb.font["sbix"] = sbix
    # Byte-reproducible output: no creation or modification time.
    fb.updateHead(created=0, modified=0)
    fb.font.recalcTimestamp = False
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fb.font.save(os.path.join(here, "colr.ttf"))


main()
