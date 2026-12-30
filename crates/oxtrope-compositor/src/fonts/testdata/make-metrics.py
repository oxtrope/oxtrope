"""Builds Oxtrope's own test fonts for the canvas text layout and its `TextMetrics`:
three faces with the same glyphs and different baseline data.

- `metrics.ttf` ("BF Metrics"): no `BASE` table, so its baselines are Oxtrope's values. hhea and OS/2 typo
  ascent and descent 900 / -300, so the em box Oxtrope derives (ascent and descent scaled to one em) is 750 / -250.
- `metrics-base.ttf` ("BF Metrics Base"): a `BASE` table with the tags `hang ideo idtp romn` for the scripts `DFLT`
  (600, -200, 800, 0) and `latn` (650, -210, 790, 0), so a value names the script it was read from.
- `metrics-ideo.ttf` ("BF Metrics Ideo"): a `BASE` table with `ideo romn` only (`DFLT`: -250, 20): the em box's top is
  one em above its `ideo` bottom, and the alphabetic baseline is 20 units above the glyph origin.
- `metrics-cyrl.ttf` ("BF Metrics Cyrl"): a `BASE` table without `DFLT`, with the scripts `cyrl` (610, -220, 780, 0) and
  `latn` (650, -210, 790, 0): the first script record, `cyrl`, is read.
- `metrics-var.ttf` ("BF Metrics Var"): a variable face (`wght` 100..900, masters at both ends, the same glyphs) whose
  `BASE` values vary: `DFLT` (600, -200, 800, 0) at 100 and (700, -300, 900, 40) at 900, built by `fontTools.varLib`
  (a `BASE` item variation store).

1000 units per em. Glyphs (advance; outline): `.notdef` 500, a box; space 250, no outline; `a` 600, the box x 50..550,
y 0..500; `b` 500, the box x -30..400, y -150..700 (a negative side bearing and a descender); `o` 700, a quadratic
contour whose control point (700, 300) lies outside its ink (x 100..600, y 0..600: the tight box, not the control
box); `a.sc` 450, the box x 50..400, y 0..400, the small capital of `a` (GSUB `smcp`). One kerning pair, `a b` -50
(GPOS `kern`).

Run with fontTools (`python3 -I make-metrics.py`); the output is checked in, so tests need no Python.
"""

import os
import sys

from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

GLYPHS = [".notdef", "space", "a", "b", "o", "a.sc"]
CMAP = {0x20: "space", 0x61: "a", 0x62: "b", 0x6F: "o"}
ADVANCES = {".notdef": 500, "space": 250, "a": 600, "b": 500, "o": 700, "a.sc": 450}
BOXES = {".notdef": (50, 0, 450, 700), "a": (50, 0, 550, 500), "b": (-30, -150, 400, 700), "a.sc": (50, 0, 400, 400)}
FEATURES = """
languagesystem DFLT dflt;
languagesystem latn dflt;
feature smcp { sub a by a.sc; } smcp;
feature kern { pos a b -50; } kern;
"""
BASES = {
    "metrics.ttf": "",
    "metrics-base.ttf": """
table BASE {
  HorizAxis.BaseTagList hang ideo idtp romn;
  HorizAxis.BaseScriptList DFLT romn 600 -200 800 0, latn romn 650 -210 790 0;
} BASE;
""",
    "metrics-ideo.ttf": """
table BASE {
  HorizAxis.BaseTagList ideo romn;
  HorizAxis.BaseScriptList DFLT romn -250 20;
} BASE;
""",
    "metrics-cyrl.ttf": """
table BASE {
  HorizAxis.BaseTagList hang ideo idtp romn;
  HorizAxis.BaseScriptList cyrl romn 610 -220 780 0, latn romn 650 -210 790 0;
} BASE;
""",
    "metrics-var-100": """
table BASE {
  HorizAxis.BaseTagList hang ideo idtp romn;
  HorizAxis.BaseScriptList DFLT romn 600 -200 800 0;
} BASE;
""",
    "metrics-var-900": """
table BASE {
  HorizAxis.BaseTagList hang ideo idtp romn;
  HorizAxis.BaseScriptList DFLT romn 700 -300 900 40;
} BASE;
""",
}


def fixed_time(font):
    """No creation or modification time in `head`, so the output is byte-reproducible."""
    font["head"].created = font["head"].modified = 0
    font.recalcTimestamp = False
    return font


def glyph(name):
    pen = TTGlyphPen(None)
    if name == "o":
        pen.moveTo((100, 0))
        pen.lineTo((500, 0))
        pen.qCurveTo((700, 300), (500, 600))
        pen.lineTo((100, 600))
        pen.closePath()
    elif name in BOXES:
        x0, y0, x1, y1 = BOXES[name]
        pen.moveTo((x0, y0))
        pen.lineTo((x0, y1))
        pen.lineTo((x1, y1))
        pen.lineTo((x1, y0))
        pen.closePath()
    return pen.glyph()


def build(family, ps, out, weight=400, save=True):
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap(CMAP)
    fb.setupGlyf({name: glyph(name) for name in GLYPHS})
    lsb = {name: BOXES.get(name, (100 if name == "o" else 0,))[0] for name in GLYPHS}
    fb.setupHorizontalMetrics({name: (ADVANCES[name], lsb[name]) for name in GLYPHS})
    fb.setupHorizontalHeader(ascent=900, descent=-300)
    fb.setupNameTable({"familyName": family, "styleName": "Regular", "psName": ps})
    fb.setupOS2(sTypoAscender=900, sTypoDescender=-300, sTypoLineGap=0, usWinAscent=900, usWinDescent=300,
                usWeightClass=weight, fsSelection=0x40)
    fb.setupPost()
    addOpenTypeFeaturesFromString(fb.font, FEATURES + BASES[out])
    if not save:
        return fb.font
    fixed_time(fb.font).save(os.path.join(HERE, out))


def build_var(family, ps, out):
    """A `wght` 100..900 face from the masters `metrics-var-100` and `metrics-var-900`."""
    from fontTools.designspaceLib import AxisDescriptor, DesignSpaceDocument, SourceDescriptor
    from fontTools.varLib import build as build_variable

    doc = DesignSpaceDocument()
    axis = AxisDescriptor()
    axis.tag, axis.name, axis.minimum, axis.default, axis.maximum = "wght", "Weight", 100, 100, 900
    doc.addAxis(axis)
    for weight in (100, 900):
        source = SourceDescriptor()
        source.font = build(family, ps, f"metrics-var-{weight}", weight, save=False)
        source.location = {"Weight": weight}
        source.name = f"master {weight}"
        doc.addSource(source)
    font, _, _ = build_variable(doc)
    fixed_time(font).save(os.path.join(HERE, out))


HERE = os.path.dirname(os.path.abspath(sys.argv[0]))
build("BF Metrics", "BFMetrics-Regular", "metrics.ttf")
build("BF Metrics Base", "BFMetricsBase-Regular", "metrics-base.ttf")
build("BF Metrics Ideo", "BFMetricsIdeo-Regular", "metrics-ideo.ttf")
build("BF Metrics Cyrl", "BFMetricsCyrl-Regular", "metrics-cyrl.ttf")
build_var("BF Metrics Var", "BFMetricsVar-Regular", "metrics-var.ttf")
