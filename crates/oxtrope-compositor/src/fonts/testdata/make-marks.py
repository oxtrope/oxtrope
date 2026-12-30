"""Builds Oxtrope's own test font `marks.ttf` ("BF Marks") for the mark rule (in a
face without `GDEF`, a combining mark, Unicode general category Mn, gets zero advance in SVG, `Text` and
`measure_text`). No `GDEF` table, and an empty `morx` table (one chain, no subtables), so the shaper takes its AAT
path, as for Chalkboard SE: unlike its OpenType path without `GDEF`, it gives marks no zero advance of its own, so the
advances measured are the patched usvg's rule. Glyphs, each a box with advance 500 of 1000 units per em: `.notdef`,
`x`, U+0301 COMBINING ACUTE ACCENT (Mn), U+0897 ARABIC PEPET (Mn, new in Unicode 16.0), U+1171E AHOM CONSONANT SIGN
MEDIAL RA (Mn in Unicode 15.1, Mc in 16.0, the version of the patched usvg's data), U+20DD COMBINING ENCLOSING CIRCLE
(Me of bidi class NSM, the `ENCLOSING` list: keeps its advance) and U+0CBF KANNADA VOWEL SIGN I (Mn of bidi class L,
the `OTHER_BIDI` list: no advance).

Run with fontTools (`python3 -I make-marks.py`); the output is checked in, so tests need no Python.
"""

import os
import sys

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import newTable
from fontTools.ttLib.tables import otTables


def fixed_time(font):
    """No creation or modification time in `head`, so the output is byte-reproducible."""
    font["head"].created = font["head"].modified = 0
    font.recalcTimestamp = False
    return font


GLYPHS = [".notdef", "x", "acute", "pepet", "medialra", "circle", "kannadai"]
CMAP = {0x78: "x", 0x301: "acute", 0x897: "pepet", 0x1171E: "medialra", 0x20DD: "circle", 0xCBF: "kannadai"}
FAMILY = "BF Marks"


def main():
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    glyphs = {}
    for name in GLYPHS:
        pen = TTGlyphPen(None)
        pen.moveTo((50, 0))
        pen.lineTo((50, 500))
        pen.lineTo((450, 500))
        pen.lineTo((450, 0))
        pen.closePath()
        glyphs[name] = pen.glyph()
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({name: (500, 50) for name in GLYPHS})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": FAMILY, "styleName": "Regular", "psName": "BFMarks-Regular"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200, usWeightClass=400,
                fsSelection=0x40)
    fb.setupPost()
    # An empty `morx` (one chain, no features, no subtables): AAT shaping, as in Chalkboard SE.
    morx = newTable("morx")
    morx.table = otTables.morx()
    morx.table.Version, morx.table.Reserved = 2, 0
    chain = otTables.MorxChain()
    chain.DefaultFlags, chain.MorphFeatureCount, chain.MorphSubtableCount = 1, 0, 0
    chain.MorphFeature, chain.MorphSubtable = [], []
    morx.table.MorphChain, morx.table.MorphChainCount = [chain], 1
    fb.font["morx"] = morx
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fixed_time(fb.font).save(os.path.join(here, "marks.ttf"))


main()
