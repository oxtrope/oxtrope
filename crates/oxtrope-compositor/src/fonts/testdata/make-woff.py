"""Builds the WOFF and WOFF2 copies of Oxtrope's own test fonts `runs.ttf` ("BF Runs", `make-runs.py`) and
`var-advances.ttf` ("BF Var Advances", `make-var-advances.py`) for `register_font`'s WOFF/WOFF2 decoding:
`<name>.woff` (WOFF 1.0, every table zlib-compressed) and `<name>.woff2`
(WOFF 2.0, with the `glyf`/`loca` transform, and the `hmtx` transform where the font allows it). The tables are the
TrueType file's, so the copies measure and draw as that file.

WOFF2 needs a Brotli encoder, which this Python has not: `brotli.compress` is Node's `zlib.brotliCompressSync` (font
mode, quality 11), so the output depends only on fontTools, Node's Brotli and zlib. Run with fontTools and Node
(`python3 -I make-woff.py`); the output is checked in, so tests need neither.
"""

import logging
import os
import subprocess
import sys
import types

MODES = {"generic": 0, "text": 1, "font": 2}
NODE = (
    "const z = require('node:zlib');"
    "const chunks = []; process.stdin.on('data', (c) => chunks.push(c)); process.stdin.on('end', () => {"
    "  const input = Buffer.concat(chunks);"
    "  process.stdout.write(z.brotliCompressSync(input, { params: {"
    "    [z.constants.BROTLI_PARAM_MODE]: Number(process.argv[1]),"
    "    [z.constants.BROTLI_PARAM_QUALITY]: 11,"
    "    [z.constants.BROTLI_PARAM_SIZE_HINT]: input.length } }));"
    "});"
)


def compress(data, mode=MODES["generic"], quality=11, lgwin=22, lgblock=0):
    """`brotli.compress` as fontTools calls it, through Node."""
    assert quality == 11 and lgwin == 22 and lgblock == 0, "only the defaults fontTools uses"
    return subprocess.run(["node", "-e", NODE, str(mode)], input=bytes(data), capture_output=True,
                          check=True).stdout


# Before fontTools imports `brotli` (fontTools.ttLib.woff2, imported when a WOFF2 is written).
sys.modules["brotli"] = types.SimpleNamespace(
    compress=compress, MODE_GENERIC=MODES["generic"], MODE_TEXT=MODES["text"], MODE_FONT=MODES["font"])

from fontTools.ttLib import TTFont  # noqa: E402
from fontTools.ttLib.woff2 import WOFF2FlavorData  # noqa: E402

# The test fonts' `head` dates are 0 on purpose (byte-reproducible files), which fontTools warns about.
logging.getLogger("fontTools").setLevel(logging.ERROR)
HERE = os.path.dirname(os.path.abspath(sys.argv[0]))


def build(name):
    src = os.path.join(HERE, name + ".ttf")
    woff = TTFont(src, recalcTimestamp=False)
    woff.flavor = "woff"
    woff.save(os.path.join(HERE, name + ".woff"), reorderTables=False)
    woff2 = TTFont(src, recalcTimestamp=False)
    woff2.flavor = "woff2"
    woff2.flavorData = WOFF2FlavorData(transformedTables={"glyf", "loca", "hmtx"})
    woff2.save(os.path.join(HERE, name + ".woff2"), reorderTables=False)


build("runs")
build("var-advances")
