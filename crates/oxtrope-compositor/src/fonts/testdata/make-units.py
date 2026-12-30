"""Builds Oxtrope's own test fonts for the font-relative units of the canvas spacing styles
(`letterSpacing`/`wordSpacing`), 1000 units per em, hhea and OS/2 typo ascent and descent 800 / -200
(the font box):

- `units.ttf` ("BF Units"): OS/2 version 4 with `sxHeight` 480 and `sCapHeight` 690. Glyphs (advance): `.notdef` 500,
  space 250, `a` 600 (a box), `zero` (U+0030) 550, `uni6C34` (U+6C34) 900.
- `units-old.ttf` ("BF Units Old"): OS/2 version 1 (no `sxHeight` or `sCapHeight`), and only `.notdef`, space and `a`:
  every unit takes its CSS fallback or a fallback face.

Run with fontTools (`python3 -I make-units.py`); the output is checked in, so tests need no Python.
"""

import os
import sys

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

ADVANCES = {".notdef": 500, "space": 250, "a": 600, "zero": 550, "uni6C34": 900}
CMAP = {0x20: "space", 0x61: "a", 0x30: "zero", 0x6C34: "uni6C34"}


def glyph(name):
    pen = TTGlyphPen(None)
    if name != "space":
        pen.moveTo((50, 0))
        pen.lineTo((50, 500))
        pen.lineTo((ADVANCES[name] - 50, 500))
        pen.lineTo((ADVANCES[name] - 50, 0))
        pen.closePath()
    return pen.glyph()


def build(family, ps, out, glyphs, os2):
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(glyphs)
    fb.setupCharacterMap({cp: name for cp, name in CMAP.items() if name in glyphs})
    fb.setupGlyf({name: glyph(name) for name in glyphs})
    fb.setupHorizontalMetrics({name: (ADVANCES[name], 0 if name == "space" else 50) for name in glyphs})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": family, "styleName": "Regular", "psName": ps})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, sTypoLineGap=0, usWinAscent=800, usWinDescent=200,
                usWeightClass=400, fsSelection=0x40, **os2)
    fb.setupPost()
    fb.font["head"].created = fb.font["head"].modified = 0
    fb.font.recalcTimestamp = False
    fb.font.save(os.path.join(os.path.dirname(os.path.abspath(sys.argv[0])), out))


build("BF Units", "BFUnits-Regular", "units.ttf", list(ADVANCES), {"version": 4, "sxHeight": 480, "sCapHeight": 690})
build("BF Units Old", "BFUnitsOld-Regular", "units-old.ttf", [".notdef", "space", "a"], {"version": 1})
