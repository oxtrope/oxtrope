"""Builds Oxtrope's own test fonts `runs.ttf` ("BF Runs") and `runs-tall.ttf` ("BF Runs Tall") for `Text` with styled
runs and the glyph and cluster query. Each glyph is a box; the
advances are distinct so a position names its glyphs, and the one kerning pair is `A V` (GPOS `kern`: -100 units on `A`,
in both fonts), so any other line's advances are the `hmtx` values. "BF Runs Tall" maps no character to `A` (its glyph and
the pair stay), so a chain "'BF Runs Tall', 'BF Runs'" draws `A` from "BF Runs" as a fallback face. 1000 units per em. Glyphs (advance in "BF Runs", in "BF Runs Tall" doubled): `.notdef` 500, space 250, `a` 600, `b` 700,
`f` 300, `i` 200, the ligature `f_i` 450 (GSUB `liga`: f i -> f_i), U+05D0 HEBREW LETTER ALEF 650, U+05D1 HEBREW
LETTER BET 550, U+0301 COMBINING ACUTE ACCENT 0 (a GDEF mark), `A` 640, `V` 620 (glyphs 10 and 11, after the
others, so the ids of the glyphs before them stay). Ascent and descent (hhea and OS/2 typo alike): "BF
Runs" 800 / -200, "BF Runs Tall" 950 / -350.

Run with fontTools (`python3 -I make-runs.py`); the output is checked in, so tests need no Python.
"""

import os
import sys

from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

GLYPHS = [".notdef", "space", "a", "b", "f", "i", "f_i", "alef", "bet", "acute", "A", "V"]
CMAP = {0x20: "space", 0x61: "a", 0x62: "b", 0x66: "f", 0x69: "i", 0x5D0: "alef", 0x5D1: "bet", 0x301: "acute", 0x41: "A", 0x56: "V"}
ADVANCES = {".notdef": 500, "space": 250, "a": 600, "b": 700, "f": 300, "i": 200, "f_i": 450, "alef": 650, "bet": 550,
            "acute": 0, "A": 640, "V": 620}
FEATURES = """
languagesystem DFLT dflt;
languagesystem hebr dflt;
languagesystem latn dflt;
@BASE = [a b f i alef bet A V];
@MARK = [acute];
table GDEF { GlyphClassDef @BASE, [f_i], @MARK, ; } GDEF;
feature liga { sub f i by f_i; } liga;
feature kern { pos A V -100; } kern;
"""


def fixed_time(font):
    """No creation or modification time in `head`, so the output is byte-reproducible."""
    font["head"].created = font["head"].modified = 0
    font.recalcTimestamp = False
    return font


def build(family, ps, scale, ascent, descent, out, unmapped=()):
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap({c: g for c, g in CMAP.items() if g not in unmapped})
    glyphs = {}
    for name in GLYPHS:
        pen = TTGlyphPen(None)
        if name != "space":
            w = max(ADVANCES[name] * scale, 100)
            pen.moveTo((20, 0))
            pen.lineTo((20, 500))
            pen.lineTo((w - 20, 500))
            pen.lineTo((w - 20, 0))
            pen.closePath()
        glyphs[name] = pen.glyph()
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({name: (ADVANCES[name] * scale, 20) for name in GLYPHS})
    fb.setupHorizontalHeader(ascent=ascent, descent=descent)
    fb.setupNameTable({"familyName": family, "styleName": "Regular", "psName": ps})
    fb.setupOS2(sTypoAscender=ascent, sTypoDescender=descent, sTypoLineGap=0, usWinAscent=ascent,
                usWinDescent=-descent, usWeightClass=400, fsSelection=0x40)
    fb.setupPost()
    addOpenTypeFeaturesFromString(fb.font, FEATURES)
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fixed_time(fb.font).save(os.path.join(here, out))


build("BF Runs", "BFRuns-Regular", 1, 800, -200, "runs.ttf")
build("BF Runs Tall", "BFRunsTall-Regular", 2, 950, -350, "runs-tall.ttf", unmapped=("A",))
