"""Builds Oxtrope's own test font `sweep.ttf` ("BF Sweep") for COLRv1 sweep glyphs.
Every glyph is generated here from nothing but the numbers below (no third-party font
data), so the file is Oxtrope's own, under the repository's terms.

1000 units per em; each colour glyph is the square 0..1000 (advance 1000) filled by one `PaintSweepGradient` centered
at (500, 500), angles in the font's own terms (counter-clockwise degrees from +x, y up). Palette 0: red, green, blue.
`SWEEPS` below is the one table the Rust test reads too (`raster/tests.rs`, `SWEEP_GLYPHS`): keep them in step.

Run with fontTools (`python3 -I make-sweep.py`); the output is checked in, so tests need no Python.
"""

import os
import sys

from fontTools.colorLib.builder import buildCOLR, buildCPAL
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

RED, GREEN, BLUE = 0, 1, 2

# char: (extend, start angle, end angle, [(offset, palette index, alpha)], mirrored)
SWEEPS = {
    # A partial sweep with pad on both sides.
    "a": ("pad", 45, 135, [(0, RED, 1), (1, BLUE, 1)], False),
    "b": ("repeat", 45, 135, [(0, RED, 1), (1, BLUE, 1)], False),
    "c": ("reflect", 45, 135, [(0, RED, 1), (1, BLUE, 1)], False),
    # Start above end: offset 0 at 135°, 1 at 45°.
    "d": ("pad", 135, 45, [(0, RED, 1), (1, BLUE, 1)], False),
    # Stops inside the color line's [0, 1] (the interval repeats, not [0, 1]), three stops.
    "e": ("repeat", 0, 180, [(0.25, RED, 1), (0.5, GREEN, 1), (0.75, BLUE, 1)], False),
    # Past 360° (only 0°..360° is drawn), and a fade to transparent (straight interpolation).
    "f": ("pad", 300, 420, [(0, RED, 1), (1, BLUE, 0)], False),
    # Under a mirror (x scaled by -1 about the center): the sweep turns the other way on screen.
    "g": ("pad", 45, 135, [(0, RED, 1), (1, BLUE, 1)], True),
}
GLYPHS = [".notdef", "space", "H"] + list(SWEEPS)
CMAP = {0x20: "space", 0x48: "H", **{ord(c): c for c in SWEEPS}}
FAMILY = "BF Sweep"


def square():
    pen = TTGlyphPen(None)
    pen.moveTo((0, 0))
    pen.lineTo((0, 1000))
    pen.lineTo((1000, 1000))
    pen.lineTo((1000, 0))
    pen.closePath()
    return pen.glyph()


def paint(extend, start, end, stops, mirrored):
    sweep = {
        "Format": 8,  # PaintSweepGradient
        "ColorLine": {
            "Extend": extend,
            "ColorStop": [{"StopOffset": o, "PaletteIndex": p, "Alpha": a} for o, p, a in stops],
        },
        "centerX": 500,
        "centerY": 500,
        "startAngle": start,
        "endAngle": end,
    }
    if mirrored:
        # PaintScaleAroundCenter
        sweep = {"Format": 18, "Paint": sweep, "scaleX": -1.0, "scaleY": 1.0, "centerX": 500, "centerY": 500}
    return {"Format": 10, "Paint": sweep, "Glyph": "H"}  # PaintGlyph: the square of `H`


def main():
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    empty = TTGlyphPen(None).glyph()
    fb.setupGlyf({name: (empty if name == "space" else square()) for name in GLYPHS})
    fb.setupHorizontalMetrics({name: (1000, 0) for name in GLYPHS})
    fb.setupHorizontalHeader(ascent=1000, descent=-200)
    fb.setupNameTable({"familyName": FAMILY, "styleName": "Regular", "psName": "BFSweep-Regular"})
    fb.setupOS2(sTypoAscender=1000, sTypoDescender=-200, usWinAscent=1000, usWinDescent=200, usWeightClass=400,
                fsSelection=0x40)
    fb.setupPost()
    glyph_map = fb.font.getReverseGlyphMap()
    fb.font["COLR"] = buildCOLR({c: paint(*s) for c, s in SWEEPS.items()}, version=1, glyphMap=glyph_map)
    fb.font["CPAL"] = buildCPAL([[(1.0, 0.0, 0.0, 1.0), (0.0, 1.0, 0.0, 1.0), (0.0, 0.0, 1.0, 1.0)]])
    # Byte-reproducible output: no creation or modification time.
    fb.updateHead(created=0, modified=0)
    fb.font.recalcTimestamp = False
    here = os.path.dirname(os.path.abspath(sys.argv[0]))
    fb.font.save(os.path.join(here, "sweep.ttf"))


main()
