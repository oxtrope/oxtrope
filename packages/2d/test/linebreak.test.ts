// Oxtrope's line breaking rule: break opportunities per UAX #14, a line breaks at the last opportunity that still
// fits, a word wider than the width stays whole on its own line, `\n` always breaks. The same rule in `Text` and the
// `grid()`/`stack()` labels.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { breakLines, breakOpportunities } from "../src/index.ts";
import { UNICODE_VERSION } from "../src/linebreak-data.ts";
import { layout, layoutLines, resolveFont } from "../src/index.ts";

/** Every segment of `text` between its opportunities; `|` marks an allowed break, `!` a mandatory one. */
function marked(text: string): string {
  const ops = breakOpportunities(text);
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const op = ops.get(i);
    if (op !== undefined) out += op === "mandatory" ? "!" : "|";
    out += text[i] ?? "";
  }
  return out;
}

/** A measure of 10 px per character. */
const tenPx = (s: string): number => Array.from(s).length * 10;

void test("UAX #14 opportunities: after spaces, after hyphens, around ideographs, not before closing punctuation", () => {
  assert.equal(UNICODE_VERSION, "16.0.0");
  assert.equal(marked("Words smear here"), "Words |smear |here");
  assert.equal(marked("well-known"), "well-|known");
  assert.equal(marked("end. (Next)"), "end. |(Next)");
  assert.equal(marked("a  b"), "a  |b"); // spaces stay with the line before (LB7, LB18)
  assert.equal(marked("日本語"), "日|本|語"); // ideographs (LB31)
  assert.equal(marked("日本。"), "日|本。"); // no break before CL (LB13)
  assert.equal(marked("$1,000.00 ok"), "$1,000.00 |ok"); // numbers (LB25)
  assert.equal(marked("a\nb"), "a\n!b"); // mandatory after LF (LB5)
  assert.equal(marked("a\r\nb"), "a\r\n!b"); // CR × LF
  assert.equal(marked("a b"), "a b"); // no break around NBSP (GL)
  assert.equal(marked("é x"), "é |x"); // a combining mark joins its base (LB9)
  assert.equal(marked("👍🏽 👍"), "👍🏽 |👍"); // emoji modifier (LB30b)
  assert.equal(marked("🇵🇱🇩🇪"), "🇵🇱|🇩🇪"); // regional indicator pairs (LB30a)
  assert.equal(marked("«Hi» there"), "«Hi» |there");
});

void test("UAX #14 conformance: every line of LineBreakTest of the table's Unicode version passes", () => {
  const file = new URL(`./data/LineBreakTest-${UNICODE_VERSION}.txt`, import.meta.url);
  const failures: string[] = [];
  let cases = 0;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.replace(/#.*/u, "").trim();
    if (line === "") continue;
    cases++;
    // `× 0041 ÷ 0020 × …`: a mark, then alternating code point and mark. The first and last marks (sot, eot) are
    // LB2 and LB3, outside the map.
    const tokens = line.split(/\s+/u);
    let text = "";
    const expected: number[] = [];
    for (let i = 1; i < tokens.length; i += 2) {
      text += String.fromCodePoint(parseInt(tokens[i] ?? "", 16));
      if (i + 2 < tokens.length && tokens[i + 1] === "÷") expected.push(text.length);
    }
    const actual = [...breakOpportunities(text).keys()].sort((x, y) => x - y);
    if (actual.join() !== expected.join()) failures.push(line);
  }
  assert.ok(cases > 16000, `${String(cases)} cases`);
  assert.deepEqual(failures, []);
});

void test("a line breaks at the last opportunity that still fits; spaces at a soft break do not count", () => {
  // "aaa bbb ccc": 110 px; at 70 px "aaa bbb" (70) fits, "ccc" goes on.
  assert.deepEqual(breakLines("aaa bbb ccc", 70, tenPx), [{ text: "aaa bbb", width: 70 }, { text: "ccc", width: 30 }]);
  // At 69 px only "aaa" fits.
  assert.deepEqual(breakLines("aaa bbb ccc", 69, tenPx).map((l) => l.text), ["aaa", "bbb", "ccc"]);
  // The space before the break is not part of the line or its width.
  assert.deepEqual(breakLines("aaa   bbb", 30, tenPx), [{ text: "aaa", width: 30 }, { text: "bbb", width: 30 }]);
  // Hyphens are opportunities too.
  assert.deepEqual(breakLines("well-known word", 60, tenPx).map((l) => l.text), ["well-", "known", "word"]);
  // Infinity: only the mandatory breaks, and only the lines they end are measured.
  assert.deepEqual(breakLines("aaa bbb ccc", Infinity, tenPx).map((l) => l.text), ["aaa bbb ccc"]);
  const measured: string[] = [];
  breakLines("aaa bbb\nccc ddd", Infinity, (s) => (measured.push(s), tenPx(s)));
  assert.deepEqual(measured, ["aaa bbb", "ccc ddd"]);
});

void test("a word wider than the width stays whole on its own line", () => {
  assert.deepEqual(breakLines("a extraordinary b", 50, tenPx).map((l) => l.text), ["a", "extraordinary", "b"]);
  assert.deepEqual(breakLines("extraordinary", 10, tenPx), [{ text: "extraordinary", width: 130 }]);
  // Ideographs break between characters, so they do fill the width.
  assert.deepEqual(breakLines("日本語です", 20, tenPx).map((l) => l.text), ["日本", "語で", "す"]);
});

void test("\\n always breaks, also where the line would fit; a trailing \\n ends with an empty line", () => {
  assert.deepEqual(breakLines("a\nb", Infinity, tenPx).map((l) => l.text), ["a", "b"]);
  assert.deepEqual(breakLines("a\n\nb", 1000, tenPx).map((l) => l.text), ["a", "", "b"]);
  const font = resolveFont({ size: 10 }, () => {
    throw new Error("bad");
  });
  const measure = (s: string): number => tenPx(s);
  // `breakLines` gives the lines `Text` draws, the empty last one included; an empty text has none.
  for (const [text, lines] of [
    ["a\n", ["a", ""]], ["a\r\n", ["a", ""]], ["a\r\nb", ["a", "b"]], ["a\u2028", ["a", ""]], ["\n", ["", ""]],
    ["a\n\n", ["a", "", ""]], ["aaa bbb\n", ["aaa", "bbb", ""]], ["a \n ", ["a", ""]], ["", []],
  ] as const) {
    assert.deepEqual(breakLines(text, 30, tenPx).map((l) => l.text), lines, JSON.stringify(text));
    assert.deepEqual(layoutLines(text, font, 30, measure).map((l) => l.text), lines, JSON.stringify(text));
  }
  assert.deepEqual(layoutLines("a\n", font, "none", measure).map((l) => l.text), ["a", ""]);
  assert.deepEqual(layoutLines("", font, "none", measure), []);
  // A soft break and a hard break in one text.
  assert.deepEqual(layoutLines("aaa bbb\nc", font, 50, measure).map((l) => l.text), ["aaa", "bbb", "c"]);
});

void test("the same rule in the grid() labels: label height from measureText, the row grows by its tallest label", () => {
  const placed = layout((s) => tenPx(s)).grid({
    count: 3, columns: 2, cell: { w: 50, h: 40 }, gap: 10,
    labels: { texts: ["one two three", "x", undefined], font: { size: 10, lineHeight: 12 }, gap: 2 },
  });
  // "one two three" at 50 px: "one", "two", "three" (3 lines × 12); "x": 1 line.
  assert.deepEqual(placed.cells[0]?.label, { x: 0, y: 42, w: 50, h: 36, lines: ["one", "two", "three"] });
  assert.deepEqual(placed.cells[1]?.label, { x: 60, y: 42, w: 50, h: 12, lines: ["x"] });
  // Row 1 = 40 + 2 + 36 = 78 tall, then the gap.
  assert.deepEqual(placed.cells[2], { x: 0, y: 88, w: 50, h: 40 });
  assert.deepEqual([placed.w, placed.h], [110, 128]);
});
