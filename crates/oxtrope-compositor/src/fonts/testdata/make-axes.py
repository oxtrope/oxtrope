"""Builds Oxtrope's own test font `axes.ttf` ("BF Axes") for variable-font axes beyond `wght`:
three axes and no `wght` axis, `wdth` (50-200, default 100), the custom axis `TALL`
(0-100, default 0) and `slnt` (-20-0, default 0). Each glyph is a box from x = 50 units after its origin, from the baseline
up; `wdth` scales the box's width W (and the advance, W + 100) by wdth / 100, `TALL` raises the box's top from 500 units
(TALL 0) to 800 (TALL 100) and the font's ascent (OS/2 `sTypoAscender`, `USE_TYPO_METRICS` set; MVAR `hasc`) from 900 to
1200, and `slnt` moves the box's top edge right by 10 units per degree below 0 (200 units at slnt -20).
Glyphs (W at wdth 100 / 50 / 200): `.notdef` 300 / 150 / 600, space (no outline, advance 250 at every width), `a` 400 /
200 / 800, `b` 200 / 100 / 400. 1000 units per em; ascent 900 (+ 3 × TALL), descent -300. Five masters (the default, wdth 50,
wdth 200, TALL 100, slnt -20), so an instance is the default plus each axis's delta (no interaction between the axes). Built without
`gvar` point optimization, so every point (the four phantom points included) has its delta in `gvar`, which
packages/cli/test/still.test.ts reads to compute the expected outlines apart from the engine.

Run with fontTools (`python3 -I make-axes.py`); the output is checked in, so tests need no Python.
"""

import os
import sys

from fontTools.designspaceLib import AxisDescriptor, DesignSpaceDocument, SourceDescriptor
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.varLib import build

GLYPHS = [".notdef", "space", "a", "b"]
CMAP = {0x20: "space", 0x61: "a", 0x62: "b"}
FAMILY = "BF Axes"
WIDTHS = {".notdef": 300, "a": 400, "b": 200}


def fixed_time(font):
    """No creation or modification time in `head`, so the output is byte-reproducible."""
    font["head"].created = font["head"].modified = 0
    font.recalcTimestamp = False
    return font


def master(wdth, tall, slnt):
    top = 500 + 3 * tall
    lean = -10 * slnt
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    glyphs = {}
    advances = {}
    for name in GLYPHS:
        pen = TTGlyphPen(None)
        if name == "space":
            advances[name] = (250, 0)
        else:
            w = WIDTHS[name] * wdth // 100
            pen.moveTo((50, 0))
            pen.lineTo((50 + lean, top))
            pen.lineTo((50 + lean + w, top))
            pen.lineTo((50 + w, 0))
            pen.closePath()
            advances[name] = (w + 100, 50)
        glyphs[name] = pen.glyph()
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics(advances)
    fb.setupHorizontalHeader(ascent=900, descent=-300)
    fb.setupNameTable({"familyName": FAMILY, "styleName": "Regular", "psName": "BFAxes-Regular"})
    fb.setupOS2(sTypoAscender=900 + 3 * tall, sTypoDescender=-300, sTypoLineGap=0, usWinAscent=900, usWinDescent=300,
                usWeightClass=400, fsSelection=0x40 | 0x80, version=4)
    fb.setupPost()
    return fb.font


def main():
    doc = DesignSpaceDocument()
    for tag, name, lo, default, hi in (("wdth", "Width", 50, 100, 200), ("TALL", "Tall", 0, 0, 100), ("slnt", "Slant", -20, 0, 0)):
        a = AxisDescriptor()
        a.tag, a.name, a.minimum, a.default, a.maximum = tag, name, lo, default, hi
        doc.addAxis(a)
    for wdth, tall, slnt in ((100, 0, 0), (50, 0, 0), (200, 0, 0), (100, 100, 0), (100, 0, -20)):
        s = SourceDescriptor()
        s.font = master(wdth, tall, slnt)
        s.location = {"Width": wdth, "Tall": tall, "Slant": slnt}
        s.name = f"wdth{wdth}-tall{tall}-slnt{slnt}"
        doc.addSource(s)
    font, _, _ = build(doc, optimize=False)
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fixed_time(font).save(os.path.join(here, "axes.ttf"))


main()
