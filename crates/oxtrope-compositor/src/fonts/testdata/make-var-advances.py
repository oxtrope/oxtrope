"""Builds Oxtrope's own test font `var-advances.ttf` ("BF Var Advances"): a `wght` axis (100-900, default
100) with two masters, 100 and 900, whose advances differ by an odd number of units, so an instance between
the masters has advances with a fraction of a unit (canvas and the rasterizer measure
the same line). Glyphs: `.notdef`, space, `H`, `a`, `n`; each is a box whose stem grows
with the weight. Advances (units of 1000 per em) at 100 / 900: space 250 / 251, `H` 600 / 701, `a` 500 / 601,
`n` 520 / 621; at weight 500 every letter's advance ends in .5 of a unit.

Run with fontTools (`python3 -I make-var-advances.py`); the output is checked in, so tests need no Python.
"""

import os
import sys

from fontTools.designspaceLib import AxisDescriptor, DesignSpaceDocument, SourceDescriptor
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.varLib import build


def fixed_time(font):
    """No creation or modification time in `head`, so the output is byte-reproducible."""
    font["head"].created = font["head"].modified = 0
    font.recalcTimestamp = False
    return font


GLYPHS = [".notdef", "space", "H", "a", "n"]
CMAP = {0x20: "space", 0x48: "H", 0x61: "a", 0x6E: "n"}
FAMILY = "BF Var Advances"
ADVANCES = {".notdef": (500, 500), "space": (250, 251), "H": (600, 701), "a": (500, 601), "n": (520, 621)}


def master(heavy):
    stem = 140 if heavy else 40
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    glyphs = {}
    advances = {}
    for name in GLYPHS:
        pen = TTGlyphPen(None)
        if name != "space":
            top = 500 if name in ("a", "n") else 700
            pen.moveTo((50, 0))
            pen.lineTo((50, top))
            pen.lineTo((50 + stem, top))
            pen.lineTo((50 + stem, 0))
            pen.closePath()
        glyphs[name] = pen.glyph()
        advances[name] = (ADVANCES[name][1 if heavy else 0], 50)
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics(advances)
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": FAMILY, "styleName": "Regular", "psName": "BFVarAdvances-Regular"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200,
                usWeightClass=100, fsSelection=0x40)
    fb.setupPost()
    return fb.font


def main():
    doc = DesignSpaceDocument()
    a = AxisDescriptor()
    a.tag, a.name, a.minimum, a.default, a.maximum = "wght", "Weight", 100, 100, 900
    doc.addAxis(a)
    for weight, heavy in ((100, False), (900, True)):
        s = SourceDescriptor()
        s.font = master(heavy)
        s.location = {"Weight": weight}
        s.name = f"w{weight}"
        doc.addSource(s)
    font, _, _ = build(doc)
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fixed_time(font).save(os.path.join(here, "var-advances.ttf"))


main()
