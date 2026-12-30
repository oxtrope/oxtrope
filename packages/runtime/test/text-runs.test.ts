// `Text` with styled runs and `queryText` through the rasterizer's own layout (`measure_runs`, `font_metrics`,
// `text_line`): positions against the font tables of Oxtrope's own test
// fonts (crates/oxtrope-compositor/src/fonts/testdata/make-runs.py), read here apart from the engine; and
// a line measured run by run in canvas and laid out by the rasterizer agree within 0.5 px, with the same
// line breaks. macOS system fonts, used in place.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { TextRun } from "@oxtrope/2d";
import { breakLinesAt } from "../../2d/src/linebreak.ts";
import { RenderSession } from "../native/index.js";
import { installCanvas } from "../src/node/canvas.ts";
import { fontMetrics, measureRuns, openFontRegistry, registerFont } from "../src/node/fonts.ts";
import { queryText, textPaths } from "../src/node/layout.ts";

const darwin = { skip: process.platform !== "darwin" };
const session = RenderSession.create({ mode: "NoGpu", public_dir: process.cwd(), public_overrides: [], stores: [], font_dirs: [], render_slots: 1 });
installCanvas();
openFontRegistry(session);

const testdata = (name: string): URL => new URL(`../../../crates/oxtrope-compositor/src/fonts/testdata/${name}`, import.meta.url);
const registered = Promise.all([
  registerFont("BF Runs", testdata("runs.ttf").href, { weight: "400" }),
  registerFont("BF Runs Tall", testdata("runs-tall.ttf").href, { weight: "400" }),
  registerFont("BF Metrics", testdata("metrics.ttf").href, { weight: "400" }),
]);

/** A TrueType file's `head`, `hhea`, `hmtx` and format 4 `cmap`, read apart from the engine. */
function tables(name: string): { upem: number; ascent: number; descent: number; advance(gid: number): number; gid(c: string): number } {
  const b = readFileSync(testdata(name));
  const at = new Map<string, number>();
  for (let i = 0; i < b.readUInt16BE(4); i++) at.set(b.toString("latin1", 12 + 16 * i, 16 + 16 * i), b.readUInt32BE(20 + 16 * i));
  const table = (tag: string): number => at.get(tag) ?? assert.fail(tag);
  const hhea = table("hhea");
  const hmtx = table("hmtx");
  const n = b.readUInt16BE(hhea + 34);
  const cmap = table("cmap");
  let sub = -1;
  for (let i = 0; i < b.readUInt16BE(cmap + 2); i++) {
    const o = cmap + b.readUInt32BE(cmap + 8 + 8 * i);
    if (b.readUInt16BE(o) === 4) sub = o;
  }
  const segs = b.readUInt16BE(sub + 6) / 2;
  return {
    upem: b.readUInt16BE(table("head") + 18), ascent: b.readInt16BE(hhea + 4), descent: b.readInt16BE(hhea + 6),
    advance: (g) => b.readUInt16BE(hmtx + 4 * Math.min(g, n - 1)),
    gid: (c) => {
      const cp = c.codePointAt(0) ?? 0;
      for (let k = 0; k < segs; k++) {
        if (cp > b.readUInt16BE(sub + 14 + 2 * k) || cp < b.readUInt16BE(sub + 16 + 2 * segs + 2 * k)) continue;
        const range = b.readUInt16BE(sub + 16 + 6 * segs + 2 * k);
        assert.equal(range, 0, "fontTools writes deltas");
        return (cp + b.readInt16BE(sub + 16 + 4 * segs + 2 * k)) & 0xffff;
      }
      return 0;
    },
  };
}

const near = (a: number, b: number, what: string): void => { assert.ok(Math.abs(a - b) < 1e-3, `${what}: ${String(a)} vs ${String(b)}`); };

void test("queryText natively: each cluster's place from the font tables (a ligature one cluster, a mark in its base's, right-to-left in logical order), runs in two fonts on one baseline", async () => {
  await registered;
  const [runs, tall] = [tables("runs.ttf"), tables("runs-tall.ttf")];
  const s = 20 / runs.upem;
  const adv = (c: string): number => runs.advance(runs.gid(c)) * s;
  const font = { family: "'BF Runs'", size: 20 };
  // A ligature (f_i, glyph 6 of make-runs.py) and a mark: "fi á" centred in a 100 px box.
  const q = queryText({ text: "fi á", font, align: "center" }, 100);
  const fi = runs.advance(6) * s;
  const width = fi + adv(" ") + adv("a");
  assert.equal(q.lines.length, 1);
  near(q.lines[0]?.width ?? NaN, width, "line width");
  near(q.lines[0]?.x ?? NaN, 50 - width / 2, "centred");
  // Central baseline: the line's center plus half of (ascent − descent), from `hhea`.
  near(q.lines[0]?.baseline ?? NaN, 12 + ((runs.ascent + runs.descent) * s) / 2, "baseline");
  assert.deepEqual(q.clusters.map((c) => [c.start, c.end, c.glyphs.map((g) => g.id)]), [
    [0, 2, [6]], [2, 3, [runs.gid(" ")]], [3, 5, [runs.gid("a"), runs.gid("́")]],
  ]);
  near(q.clusters[2]?.x ?? NaN, 50 - width / 2 + fi + adv(" "), "a x");
  near(q.clusters[2]?.width ?? NaN, adv("a"), "a with its mark");
  // Right-to-left: "a אב" draws a, space, bet, alef; the clusters stay in logical order.
  const r = queryText({ text: "a אב", font });
  assert.deepEqual(r.clusters.map((c) => [c.start, c.rtl]), [[0, false], [1, false], [2, true], [3, true]]);
  near(r.clusters[3]?.x ?? NaN, adv("a") + adv(" "), "bet first");
  near(r.clusters[2]?.x ?? NaN, adv("a") + adv(" ") + adv("ב"), "alef after it");
  // Two fonts: the tall run's box (10 px, line height 12) fits the strut (20 px, line height 24): the baseline is the
  // strut's, 18 = 16 + (24 − 20) / 2.
  const two = queryText({ text: [{ text: "ab" }, { text: "b", font: { family: "'BF Runs Tall'", size: 10 } }], font });
  near(two.lines[0]?.baseline ?? NaN, (runs.ascent * s) + (24 - (runs.ascent - runs.descent) * s) / 2, "two fonts' baseline");
  near(two.clusters[2]?.x ?? NaN, adv("a") + adv("b"), "second run x");
  near(two.clusters[2]?.width ?? NaN, (tall.advance(tall.gid("b")) * 10) / tall.upem, "second run advance");
  assert.deepEqual(two.clusters.map((c) => c.run), [0, 0, 1]);
  // The rasterizer's metrics of the fonts.
  near(fontMetrics("20px 'BF Runs'").ascent, runs.ascent * s, "ascent");
  near(fontMetrics("10px 'BF Runs Tall'").descent, (-tall.descent * 10) / tall.upem, "descent");
});

void test("queryText natively: offsets are UTF-16 units (an astral character spans two); right-to-left across two runs in two fonts", async () => {
  await registered;
  const [runs, tall] = [tables("runs.ttf"), tables("runs-tall.ttf")];
  const s = 20 / runs.upem;
  const adv = (c: string): number => runs.advance(runs.gid(c)) * s;
  const font = { family: "'BF Runs'", size: 20 };
  // U+1F600 is two UTF-16 units and one cluster (a fallback face's glyph or BF Runs' .notdef), between a and b.
  const astral = queryText({ text: "a\u{1F600}b", font });
  assert.deepEqual(astral.clusters.map((c) => [c.start, c.end]), [[0, 1], [1, 3], [3, 4]]);
  near(astral.clusters[1]?.x ?? NaN, adv("a"), "astral x");
  near(astral.clusters[2]?.x ?? NaN, adv("a") + (astral.clusters[1]?.width ?? NaN), "b after it");
  near(astral.lines[0]?.width ?? NaN, adv("a") + (astral.clusters[1]?.width ?? NaN) + adv("b"), "line width");
  // "a " then alef in BF Runs, then bet in BF Runs Tall (10 px): one right-to-left phrase over two runs, drawn bet
  // first (left), alef after it; the clusters stay in logical order with their runs.
  const tallBet = (tall.advance(tall.gid("ב")) * 10) / tall.upem;
  const r = queryText({ text: [{ text: "a א" }, { text: "ב", font: { family: "'BF Runs Tall'", size: 10 } }], font });
  assert.deepEqual(r.clusters.map((c) => [c.start, c.end, c.run, c.rtl]), [[0, 1, 0, false], [1, 2, 0, false], [2, 3, 0, true], [3, 4, 1, true]]);
  assert.deepEqual(r.clusters.map((c) => c.glyphs.map((g) => g.id)), [[runs.gid("a")], [runs.gid(" ")], [runs.gid("א")], [tall.gid("ב")]]);
  near(r.clusters[3]?.x ?? NaN, adv("a") + adv(" "), "bet first");
  near(r.clusters[3]?.width ?? NaN, tallBet, "bet in its run's font");
  near(r.clusters[2]?.x ?? NaN, adv("a") + adv(" ") + tallBet, "alef after it");
  near(r.lines[0]?.width ?? NaN, adv("a") + adv(" ") + tallBet + adv("א"), "line width");
});

void test("textPaths natively: each glyph's cluster range and origin are queryText's (lines, a ligature, a mark, right-to-left runs in two fonts), glyphs without an outline left out", async () => {
  await registered;
  const font = { family: "'BF Runs'", size: 20 };
  for (const [props, boxWidth] of [
    [{ text: "fi á\na אבb", font, align: "center", wrap: 60 }, 100],
    [{ text: [{ text: "a א" }, { text: "ב", font: { family: "'BF Runs Tall'", size: 10 } }, { text: "\nVfib" }], font, align: "right" }, 80],
  ] as const) {
    const q = queryText(props, boxWidth);
    const p = textPaths(props, boxWidth);
    const glyphs = q.clusters.flatMap((c) => c.glyphs.map((g) => ({ c, g })));
    assert.ok(q.clusters.some((c) => c.rtl) && q.lines.length >= 2, JSON.stringify(q.lines));
    for (const pg of p.glyphs) {
      const hit = glyphs.find(({ c, g }) => c.start === pg.start && g.id === pg.id && Math.abs(g.x - pg.x) < 1e-3 && Math.abs(g.y - pg.y) < 1e-3);
      assert.ok(hit !== undefined, `${JSON.stringify({ ...pg, d: undefined })} not among ${JSON.stringify(glyphs.map(({ c, g }) => [c.start, c.end, g]))}`);
      assert.equal(pg.end, hit.c.end);
    }
    // Every glyph with an outline is there once: all but the spaces' and the line breaks'.
    const text = typeof props.text === "string" ? props.text : props.text.map((r) => r.text).join("");
    const outlined = glyphs.filter(({ c }) => !/^\s*$/u.test(text.slice(c.start, c.end)));
    assert.equal(p.glyphs.length, outlined.length);
  }
});

void test("line breaking natively: a letter-spaced line wraps at its drawn width (no spacing after the last cluster), as a string and as runs", async () => {
  await registered;
  const runs = tables("runs.ttf");
  const adv = (c: string): number => (runs.advance(runs.gid(c)) * 20) / runs.upem;
  const font = { family: "'BF Runs'", size: 20, letterSpacing: 5 };
  // "a a" is drawn 12 + 5 + 12 + 2 × 5 = 39 px wide, so `wrap: 43` (and 39) keeps one line.
  const drawn = 2 * adv("a") + adv(" ") + 10;
  near(drawn, 39, "drawn width");
  for (const text of ["a a", [{ text: "a " }, { text: "a" }], [{ text: "a " }, { text: "a", color: "red" }], [{ text: "a" }, { text: " a", font: { size: 20 } }]] as const) {
    for (const wrap of [43, 39]) {
      const q = queryText({ text, font, wrap });
      assert.equal(q.lines.length, 1, `${JSON.stringify(text)} at ${String(wrap)}`);
      near(q.lines[0]?.width ?? NaN, drawn, `${JSON.stringify(text)} width`);
    }
    assert.equal(queryText({ text, font, wrap: 38.9 }).lines.length, 2, JSON.stringify(text));
  }
  // Runs in two fonts: the tall run's "a" ends the line, unspaced: 12 + 5 + 5 + 5 + tall "a" (10 px).
  const tall = tables("runs-tall.ttf");
  const two = [{ text: "a " }, { text: "a", font: { family: "'BF Runs Tall'", size: 10 } }];
  const width = adv("a") + adv(" ") + 10 + (tall.advance(tall.gid("a")) * 10) / tall.upem;
  assert.equal(queryText({ text: two, font, wrap: width + 0.01 }).lines.length, 1);
  assert.equal(queryText({ text: two, font, wrap: width - 0.1 }).lines.length, 2);
  near(measureRuns([{ text: "a ", cssFont: "20px 'BF Runs'", letterSpacing: 5, variations: "" }, { text: "a", cssFont: "10px 'BF Runs Tall'", letterSpacing: 5, variations: "" }]), width, "measure_runs");
});

void test("natively: negative letter spacing keeps every cluster of a Text with its glyph; the width is the sum of the advances", async () => {
  await registered;
  const m = tables("metrics.ttf");
  // "ab" at 10 px with −10 px spacing (make-metrics.py): `a` 600 − 50 (`kern` `a b`) units at 0.01 px, then −10: −4.5;
  // `b`, the line's last cluster, unspaced: 5; the line 0.5.
  const s = 10 / m.upem;
  const a = (m.advance(m.gid("a")) - 50) * s - 10;
  const b = m.advance(m.gid("b")) * s;
  near(a + b, 0.5, "from the tables");
  for (const text of ["ab", [{ text: "a" }, { text: "b", color: "red" }]] as const) {
    const q = queryText({ text, font: { family: "'BF Metrics'", size: 10, letterSpacing: -10 } });
    assert.deepEqual(q.clusters.map((c) => [c.start, c.end, c.glyphs.map((g) => g.id)]), [[0, 1, [m.gid("a")]], [1, 2, [m.gid("b")]]], JSON.stringify(text));
    near(q.clusters[0]?.width ?? NaN, a, "a advance");
    near((q.clusters[1]?.x ?? NaN) - (q.clusters[0]?.x ?? NaN), a, "b after a's negative advance");
    near(q.clusters[1]?.width ?? NaN, b, "b advance");
    near(q.lines[0]?.width ?? NaN, 0.5, "line width");
  }
  // `Text` draws a line as an SVG text chunk, anchored by the extent of its advances (SVG 2): here −4.5..0.5 from a's
  // origin, centred in a 100 px box at 47.5..52.5, so a's pen starts at 52 (the line's x) and b's at 47.5.
  const c = queryText({ text: "ab", font: { family: "'BF Metrics'", size: 10, letterSpacing: -10 }, align: "center" }, 100);
  near(c.lines[0]?.x ?? NaN, 52, "centred line x");
  near(c.clusters[0]?.x ?? NaN, 52, "centred a");
  near(c.clusters[1]?.x ?? NaN, 47.5, "centred b");
  near(c.clusters[1]?.glyphs[0]?.x ?? NaN, 47.5, "centred b glyph");
});

void test("natively: no kerning pair across a font change, the pair kept across a color change", async () => {
  await registered;
  const runs = tables("runs.ttf");
  // `A V` kerns by −100 units (make-runs.py): A's advance at 20 px is 12.8 − 2.
  const a = (runs.advance(runs.gid("A")) * 20) / runs.upem;
  const font = { family: "'BF Runs'", size: 20 };
  const first = (text: TextRun[]): number => queryText({ text, font }).clusters[0]?.width ?? NaN;
  near(first([{ text: "A", color: "red" }, { text: "V", color: "blue" }]), a - 2, "color change: kerned");
  near(first([{ text: "A" }, { text: "V", font: { family: "'BF Runs Tall'" } }]), a, "font change: not kerned");
  near(first([{ text: "A" }, { text: "V", font: { size: 10 } }]), a, "size change: not kerned");
});

// Styled runs: code that measures a styled line in canvas (`ctx.measureText`) run
// by run, and `Text`'s layout of the runs (the rasterizer's, `measure_runs`), differ by ≤ 0.5 px per line, and break
// the same lines by the one rule. The runs meet at spaces: where runs meet inside a word, the rasterizer shapes each
// font apart with its neighbours as context, which run-by-run canvas does not.
const ITEM2_RUNS: readonly (readonly [string, string])[] = [
  ["Zażółć ", "Helvetica"], ["gęślą jaźń, ", "bold {size} Georgia"], ["AVATAR Typography ", "italic {size} 'Arial'"],
  ["To Tw Yo LT VA ", "{size} 'Courier New'"], ["pchnąć w tę łódź ", "700 {size} 'Arial Black'"], ["jeża", "{size} 'Chalkboard SE'"],
];

interface Ctx2d {
  font: string;
  measureText(text: string): { width: number };
}

void test("styled runs measured run by run in canvas and laid out by the rasterizer agree within 0.5 px per line, with the same line breaks", darwin, (t) => {
  const ctx = (globalThis as unknown as { document: { createElement(t: string): { getContext(k: "2d"): Ctx2d } } }).document.createElement("canvas").getContext("2d");
  let worst = { d: 0, at: "" };
  for (const size of [12, 24, 48, 96]) {
    const css = (f: string): string => (f.includes("{size}") ? f.replace("{size}", `${String(size)}px`) : `${String(size)}px ${f}`);
    const runs: TextRun[] = ITEM2_RUNS.map(([text, f]) => {
      const m = /^(?:(italic) )?(?:(bold|\d+) )?\{size\} (.*)$/.exec(f);
      return { text, font: { family: m?.[3] ?? f, size, ...(m?.[1] === "italic" ? { style: "italic" as const } : {}), ...(m?.[2] === "bold" ? { weight: 700 } : m?.[2] !== undefined ? { weight: Number(m[2]) } : {}) } };
    });
    const fonts = ITEM2_RUNS.map(([, f]) => css(f));
    const joined = runs.map((r) => r.text).join("");
    const starts = runs.map((_, i) => runs.slice(0, i).reduce((n, r) => n + r.text.length, 0));
    /** The pieces of `[a, b)`, each with its run's font. */
    const pieces = (a: number, b: number): { text: string; cssFont: string; letterSpacing: number; variations: string }[] =>
      runs.flatMap((r, i) => {
        const [lo, hi] = [Math.max(a, starts[i] ?? 0), Math.min(b, (starts[i] ?? 0) + r.text.length)];
        return lo < hi ? [{ text: r.text.slice(lo - (starts[i] ?? 0), hi - (starts[i] ?? 0)), cssFont: fonts[i] ?? "", letterSpacing: 0, variations: "" }] : [];
      });
    const canvas = (a: number, b: number): number => pieces(a, b).reduce((w, p) => {
      ctx.font = p.cssFont;
      return w + ctx.measureText(p.text).width;
    }, 0);
    for (const wrap of [size * 6, size * 12, Infinity]) {
      // The lines Oxtrope's rule breaks with the canvas widths, and the `Text`'s lines (the rasterizer's widths).
      const byCanvas = breakLinesAt(joined, wrap, canvas).map((l) => [l.start, l.start + l.text.length]);
      const text = queryText({ text: runs, font: { family: "Helvetica", size }, ...(wrap === Infinity ? {} : { wrap }) });
      assert.deepEqual(text.lines.map((l) => [l.start, l.end]), byCanvas, `${String(size)} px at wrap ${String(wrap)}`);
      for (const [a, b] of byCanvas) {
        const d = Math.abs(canvas(a ?? 0, b ?? 0) - measureRuns(pieces(a ?? 0, b ?? 0)));
        if (d > worst.d) worst = { d, at: `${String(size)} px ${JSON.stringify(joined.slice(a, b))}` };
      }
    }
  }
  t.diagnostic(`largest difference ${worst.d.toFixed(3)} px at ${worst.at}`);
  assert.ok(worst.d <= 0.5, `${String(worst.d)} px at ${worst.at}`);
});
