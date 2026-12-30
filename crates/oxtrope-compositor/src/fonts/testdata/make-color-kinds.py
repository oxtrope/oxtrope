"""Builds Oxtrope's own test font `color-kinds.ttf` ("BF Color Kinds") for the colour-glyph flag of
`canvas_text` (`CanvasGlyphDto.color`): a glyph is a colour glyph exactly when the patched usvg draws it as
one, in its order (a COLR glyph, an `SVG ` table document, a PNG bitmap of the largest strike), else its outline.
Glyphs, 1000 units per em, advance 600: `.notdef` and `o` (U+006F) boxes; `space` (U+0020) blank, with no outline and
no colour data; `j` (U+006A) a box with an `sbix` image of graphic type `jpg ` (a bitmap usvg does not draw, so its
outline is drawn); `p` (U+0070) a box with an `sbix` PNG image; `s` (U+0073) a box with an `SVG ` table document.

Run with fontTools (`python3 -I make-color-kinds.py`); the output is checked in, so tests need no Python.
"""

import os
import struct
import sys
import zlib

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import newTable
from fontTools.ttLib.tables.sbixGlyph import Glyph as SbixGlyph
from fontTools.ttLib.tables.sbixStrike import Strike

GLYPHS = [".notdef", "space", "o", "j", "p", "s"]
CMAP = {0x20: "space", 0x6F: "o", 0x6A: "j", 0x70: "p", 0x73: "s"}
FAMILY = "BF Color Kinds"


def png(size):
    """A `size` × `size` opaque red 8-bit RGBA PNG."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
    rows = b"".join(b"\0" + b"\xff\0\0\xff" * size for _ in range(size))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def main():
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    glyphs = {}
    for name in GLYPHS:
        pen = TTGlyphPen(None)
        if name != "space":
            pen.moveTo((100, 0))
            pen.lineTo((100, 700))
            pen.lineTo((500, 700))
            pen.lineTo((500, 0))
            pen.closePath()
        glyphs[name] = pen.glyph()
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({name: (600, 0 if name == "space" else 100) for name in GLYPHS})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": FAMILY, "styleName": "Regular", "psName": "BFColorKinds-Regular"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200, usWeightClass=400,
                fsSelection=0x40)
    fb.setupPost()
    sbix = newTable("sbix")
    strike = Strike(ppem=100, resolution=72)
    strike.glyphs["j"] = SbixGlyph(glyphName="j", graphicType="jpg ", imageData=b"\xff\xd8\xff\xd9")
    strike.glyphs["p"] = SbixGlyph(glyphName="p", graphicType="png ", imageData=png(4))
    sbix.strikes = {100: strike}
    fb.font["sbix"] = sbix
    svg = newTable("SVG ")
    gid = GLYPHS.index("s")
    svg.docList = [('<svg xmlns="http://www.w3.org/2000/svg"><rect x="100" y="-700" width="400" height="700" '
                    'fill="#00ff00"/></svg>', gid, gid)]
    fb.font["SVG "] = svg
    fb.font["head"].created = fb.font["head"].modified = 0
    fb.font.recalcTimestamp = False
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fb.font.save(os.path.join(here, "color-kinds.ttf"))


main()
