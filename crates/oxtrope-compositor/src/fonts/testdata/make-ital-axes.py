"""Builds Oxtrope's own test fonts. `ital-axes.ttf`: a font with a `wght` (100-900) and an `ital` (0-1) axis
and no `slnt` axis (`oblique` matched to an `ital` axis instance writes
`'ital' 1`). No installed macOS font has such axes. Glyphs: `.notdef`, space, `H`, `a`; each is a box
whose stem grows with the weight; at `ital` 1 the box leans and every advance is 1.5 times wider, so
the italic instance measures and draws differently from the upright one. `italic-static.ttf`
("BF Italic Static"): a static italic face (OS/2 and `head` italic bits) with only `x` (advance 700),
so in a chain before "BF Ital Axes" the other letters fall back to it.

Run with fontTools (`python3 -I make-ital-axes.py`); the output is checked in, so tests need no Python.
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


GLYPHS = [".notdef", "space", "H", "a"]
CMAP = {0x20: "space", 0x48: "H", 0x61: "a"}
FAMILY = "BF Ital Axes"


def master(weight, ital):
    stem = 40 + weight * 0.2
    lean = 200 if ital else 0
    scale = 1.5 if ital else 1.0
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    glyphs = {}
    advances = {}
    for name in GLYPHS:
        pen = TTGlyphPen(None)
        width = round({"space": 300, ".notdef": 500}.get(name, 600) * scale)
        if name != "space":
            top = 700 if name != "a" else 500
            x0, x1 = 50, 50 + stem
            pen.moveTo((x0, 0))
            pen.lineTo((x0 + lean, top))
            pen.lineTo((x1 + lean, top))
            pen.lineTo((x1, 0))
            pen.closePath()
        glyphs[name] = pen.glyph()
        advances[name] = (width, 50)
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics(advances)
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": FAMILY, "styleName": "Regular", "psName": "BFItalAxes-Regular"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200,
                usWeightClass=400, fsSelection=0x40)
    fb.setupPost()
    return fb.font


def italic_static():
    names = [".notdef", "space", "x"]
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(names)
    fb.setupCharacterMap({0x20: "space", 0x78: "x"})
    glyphs = {}
    for name in names:
        pen = TTGlyphPen(None)
        if name != "space":
            pen.moveTo((50, 0))
            pen.lineTo((250, 500))
            pen.lineTo((400, 500))
            pen.lineTo((200, 0))
            pen.closePath()
        glyphs[name] = pen.glyph()
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({".notdef": (500, 50), "space": (300, 0), "x": (700, 50)})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": "BF Italic Static", "styleName": "Italic", "psName": "BFItalicStatic-Italic"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200,
                usWeightClass=400, fsSelection=0x01)
    fb.setupPost(italicAngle=-12)
    fb.font["head"].macStyle = 0x02
    return fb.font


def main():
    doc = DesignSpaceDocument()
    for tag, name, lo, default, hi in [("wght", "Weight", 100, 400, 900), ("ital", "Italic", 0, 0, 1)]:
        a = AxisDescriptor()
        a.tag, a.name, a.minimum, a.default, a.maximum = tag, name, lo, default, hi
        doc.addAxis(a)
    for weight in (100, 400, 900):
        for ital in (0, 1):
            s = SourceDescriptor()
            s.font = master(weight, ital)
            s.location = {"Weight": weight, "Italic": ital}
            s.name = f"w{weight}i{ital}"
            doc.addSource(s)
    font, _, _ = build(doc)
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fixed_time(font).save(os.path.join(here, "ital-axes.ttf"))
    fixed_time(italic_static()).save(os.path.join(here, "italic-static.ttf"))


main()
