"""Builds Oxtrope's own test font `slnt-axis.ttf` ("BF Slnt Axis"): a `wght` (100-900) and a `slnt`
(-20-0) axis and no `ital` axis (`italic`/`oblique` on such a face writes
`'slnt' -14`, clamped to the axis range). No installed macOS font has such axes.
Glyphs: `.notdef`, space, `H`, `a`; each is a box whose stem grows with the weight; at `slnt` -20 the
box leans and every advance is 1.4 times wider (linear in between: 1.28 at -14), so a slanted instance
measures and draws differently from the upright one, and from `ital-axes.ttf` (1.5).
`slnt-inverted.ttf` ("BF Slnt Inverted"): the same font with its `fvar` `slnt` axis written inverted
(minimum 0, maximum -20), a malformed range the engine must read without panicking.
`ital-slnt-axes.ttf` ("BF Ital Slnt"): the same glyphs with a `wght`, an `ital` (0-1) and a `slnt` (-20-0)
axis (`oblique` on such a face writes `'slnt' -14`, `italic` stays `'ital' 1`).
At `ital` 1 every advance is 1.5 times wider, at `slnt` -20 1.4 times (1.28 at -14), so
the two instances measure and draw differently from each other and from the upright one.

Run with fontTools (`python3 -I make-slnt-axis.py`); the output is checked in, so tests need no Python.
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
FAMILY = "BF Slnt Axis"


def master(weight, slnt, ital=0, family=FAMILY):
    stem = 40 + weight * 0.2
    lean = 200 if slnt or ital else 0
    scale = 1.0 + (0.4 if slnt else 0.0) + (0.5 if ital else 0.0)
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
    ps = family.replace(" ", "") + "-Regular"
    fb.setupNameTable({"familyName": family, "styleName": "Regular", "psName": ps})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200,
                usWeightClass=400, fsSelection=0x40)
    fb.setupPost()
    return fb.font


WGHT = ("wght", "Weight", 100, 400, 900)
SLNT = ("slnt", "Slant", -20, 0, 0)
ITAL = ("ital", "Italic", 0, 0, 1)


def designspace(axes):
    doc = DesignSpaceDocument()
    for tag, name, lo, default, hi in axes:
        a = AxisDescriptor()
        a.tag, a.name, a.minimum, a.default, a.maximum = tag, name, lo, default, hi
        doc.addAxis(a)
    return doc


def ital_slnt(here):
    """`ital-slnt-axes.ttf`: masters upright, at `ital` 1 and at `slnt` -20 for each weight."""
    family = "BF Ital Slnt"
    doc = designspace([WGHT, ITAL, SLNT])
    for weight in (100, 400, 900):
        for ital, slnt in ((0, 0), (1, 0), (0, -20)):
            s = SourceDescriptor()
            s.font = master(weight, slnt, ital, family)
            s.location = {"Weight": weight, "Italic": ital, "Slant": slnt}
            s.name = f"w{weight}i{ital}s{-slnt}"
            doc.addSource(s)
    font, _, _ = build(doc)
    fixed_time(font).save(os.path.join(here, "ital-slnt-axes.ttf"))


def main():
    doc = designspace([WGHT, SLNT])
    for weight in (100, 400, 900):
        for slnt in (-20, 0):
            s = SourceDescriptor()
            s.font = master(weight, slnt)
            s.location = {"Weight": weight, "Slant": slnt}
            s.name = f"w{weight}s{-slnt}"
            doc.addSource(s)
    font, _, _ = build(doc)
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fixed_time(font).save(os.path.join(here, "slnt-axis.ttf"))
    for axis in font["fvar"].axes:
        if axis.axisTag == "slnt":
            axis.minValue, axis.maxValue = 0, -20
    for record in font["name"].names:
        if record.nameID in (1, 4, 16):
            record.string = str(record.toUnicode()).replace(FAMILY, FAMILY + " Inverted")
    fixed_time(font).save(os.path.join(here, "slnt-inverted.ttf"))
    ital_slnt(here)


main()
