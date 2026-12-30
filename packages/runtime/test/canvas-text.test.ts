// Canvas text over the native layout with the whole text state, with Oxtrope's expected values written from the
// tables of Oxtrope's own test fonts (crates/oxtrope-compositor/src/fonts/testdata/make-metrics.py, make-runs.py,
// make-units.py, make-color-kinds.py), not read from the layout. "BF Metrics" at 100 px is 0.1 px per unit: `a` advance
// 60 px, ink x 5..55, y 0..50 above
// the baseline; `b` advance 50, ink x -3..40, y -15..70; the pair `a b` kerned by -5; space 25; `a.sc` (GSUB `smcp`)
// advance 45, ink x 5..40, y 0..40; font box 90 / 30; no `BASE`, so the em box is 75 / 25 (the font box scaled to one
// em), the hanging baseline 80 above the alphabetic one and the ideographic baseline at the em box's bottom. "BF Runs"
// at 100 px: boxes x 2 .. advance - 2, y 0..50; `a` 60, alef (U+05D0) 65. "BF Units" at 100 px: `sxHeight` 48,
// `sCapHeight` 69, "0" 55, U+6C34 90, font box 80 / 20; "BF Units Old" has no `sxHeight`/`sCapHeight`, "0" or U+6C34.
// macOS system fonts, used in place.
import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { RenderSession } from "../native/index.js";
import { colorTextLayers, filterLayers, installCanvas } from "../src/node/canvas.ts";
import { NON_STANDARD, outlinePaths, releaseCanvasText, runCacheStats, TEXT_STATE } from "../src/node/canvas-text.ts";
import { openFontRegistry, registerFont } from "../src/node/fonts.ts";
import { skiaCanvas } from "../src/node/skia.ts";

const darwin = { skip: process.platform !== "darwin" };
const session = RenderSession.create({ mode: "NoGpu", public_dir: process.cwd(), public_overrides: [], stores: [], font_dirs: [], render_slots: 1 });
installCanvas();
openFontRegistry(session);

const testdata = (name: string): string => new URL(`../../../crates/oxtrope-compositor/src/fonts/testdata/${name}`, import.meta.url).pathname;
const registered = Promise.all([
  registerFont("BF Metrics", pathToFileURL(testdata("metrics.ttf")).href, { weight: "400" }),
  registerFont("BF Runs", pathToFileURL(testdata("runs.ttf")).href, { weight: "400" }),
  registerFont("BF Woff TTF", pathToFileURL(testdata("runs.ttf")).href, { weight: "400" }),
  registerFont("BF Woff 1", pathToFileURL(testdata("runs.woff")).href, { weight: "400" }),
  registerFont("BF Woff 2", pathToFileURL(testdata("runs.woff2")).href, { weight: "400" }),
  registerFont("BF Units", pathToFileURL(testdata("units.ttf")).href, { weight: "400" }),
  registerFont("BF Units Old", pathToFileURL(testdata("units-old.ttf")).href, { weight: "400" }),
  registerFont("BF Color Kinds", pathToFileURL(testdata("color-kinds.ttf")).href, { weight: "400" }),
]);

interface Metrics {
  width: number; actualBoundingBoxLeft: number; actualBoundingBoxRight: number; actualBoundingBoxAscent: number;
  actualBoundingBoxDescent: number; fontBoundingBoxAscent: number; fontBoundingBoxDescent: number; emHeightAscent: number;
  emHeightDescent: number; hangingBaseline: number; alphabeticBaseline: number; ideographicBaseline: number;
}
interface Ctx extends Record<string, unknown> {
  font: string; textAlign: string; textBaseline: string; direction: string; letterSpacing: string; wordSpacing: string;
  fontKerning: string; fontStretch: string; fontVariantCaps: string; textRendering: string;
  fillStyle: unknown; strokeStyle: unknown; lineWidth: number; filter: string; globalCompositeOperation: string;
  shadowBlur: number; shadowColor: string; shadowOffsetX: number; shadowOffsetY: number;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  strokeText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): Metrics;
  fill(path: unknown): void; stroke(path: unknown): void; fillRect(x: number, y: number, w: number, h: number): void;
  save(): void; restore(): void; reset(): void; setTransform(...m: number[]): void; scale(x: number, y: number): void;
  beginPath(): void; rect(x: number, y: number, w: number, h: number): void;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(o: number, c: string): void };
  createPattern(image: unknown, repetition: string): unknown;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
  canvas: { width: number; height: number };
}
const W = 300;
const H = 200;
const canvas = (w = W, h = H): Ctx => {
  const c = (globalThis as unknown as { document: { createElement(t: string): { width: number; height: number; getContext(k: "2d"): Ctx } } })
    .document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#000";
  return ctx;
};
const pixels = (ctx: Ctx): Uint8ClampedArray => ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data;

/** The box of the pixels with alpha above half: `[x0, y0, x1, y1]` (exclusive ends), `null` for none. */
function ink(ctx: Ctx): [number, number, number, number] | null {
  const d = pixels(ctx);
  const { width, height } = ctx.canvas;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((d[4 * (y * width + x) + 3] ?? 0) <= 127) continue;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
    }
  }
  return x0 === Infinity ? null : [x0, y0, x1, y1];
}

/** `text` drawn in "BF Metrics" at 100 px at (`x`, `y`) after `setup`: its ink box. */
const drawn = (text: string, x: number, y: number, setup: (c: Ctx) => void = () => undefined, maxWidth?: number): [number, number, number, number] | null => {
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  setup(c);
  if (maxWidth === undefined) c.fillText(text, x, y);
  else c.fillText(text, x, y, maxWidth);
  return ink(c);
};

/** The largest difference of one channel between two canvases' pixels. */
function diff(a: Ctx, b: Ctx): number {
  const [p, q] = [pixels(a), pixels(b)];
  let worst = 0;
  for (let i = 0; i < p.length; i++) worst = Math.max(worst, Math.abs((p[i] ?? 0) - (q[i] ?? 0)));
  return worst;
}

const near = (a: number, b: number, what: string, eps = 1e-5): void => { assert.ok(Math.abs(a - b) < eps, `${what}: ${String(a)} vs ${String(b)}`); };

/**
 * `canvas_text` called past the binding (which keeps every outline it is sent): a new generation after it, so the
 * binding's next run sends its outlines again.
 */
const direct = (text: string, css: string): ReturnType<typeof session.canvas_text> => {
  const run = session.canvas_text(text, css, {});
  session.release_text_cache();
  return run;
};

const isUsage = (fragment: string) => (e: unknown): boolean =>
  (e as { code?: unknown }).code === "OX_USAGE" && (e as Error).message.includes(fragment);

void test("TEXT_STATE: every member with HTML's initial value, kept by save/restore, reset by reset() and a size change", async () => {
  await registered;
  assert.deepEqual([...TEXT_STATE], ["font", "textAlign", "textBaseline", "direction", "letterSpacing", "wordSpacing", "fontKerning",
    "fontStretch", "fontVariantCaps", "textRendering"]);
  const initial = { font: "10px sans-serif", textAlign: "start", textBaseline: "alphabetic", direction: "inherit", letterSpacing: "0px",
    wordSpacing: "0px", fontKerning: "auto", fontStretch: "normal", fontVariantCaps: "normal", textRendering: "auto" };
  const set = { font: '100px "BF Metrics"', textAlign: "center", textBaseline: "top", direction: "rtl", letterSpacing: "2px",
    wordSpacing: "0.5em", fontKerning: "none", fontStretch: "condensed", fontVariantCaps: "small-caps", textRendering: "geometricPrecision" };
  const read = (c: Ctx): Record<string, unknown> => Object.fromEntries(TEXT_STATE.map((k) => [k, c[k]]));
  const c = canvas();
  assert.deepEqual(read(c), initial);
  c.save();
  for (const [k, v] of Object.entries(set)) c[k] = v;
  assert.deepEqual(read(c), set);
  c.save();
  c.textAlign = "left";
  c.restore();
  assert.deepEqual(read(c), set);
  c.restore();
  assert.deepEqual(read(c), initial);
  for (const [k, v] of Object.entries(set)) c[k] = v;
  c.reset();
  assert.deepEqual(read(c), initial);
  for (const [k, v] of Object.entries(set)) c[k] = v;
  c.canvas.width = W;
  assert.deepEqual(read(c), initial);
  // WebIDL enums: another value (case included) is ignored; an invalid font or length too.
  for (const [k, bad] of [["textAlign", "LEFT"], ["textBaseline", "baseline"], ["direction", "auto"], ["fontKerning", "off"],
    ["fontStretch", "50%"], ["fontVariantCaps", "Small-Caps"], ["textRendering", "optimizespeed"], ["font", "nonsense"],
    ["letterSpacing", "10%"], ["wordSpacing", "1"]] as const) {
    c[k] = bad;
    assert.equal(c[k], (initial as Record<string, string>)[k], k);
  }
});

void test("font: the face drawn is the font's; setting it sets fontStretch and fontVariantCaps from the font (Oxtrope's choice)", async () => {
  await registered;
  assert.deepEqual(drawn("a", 10, 100), [15, 50, 65, 100]);
  const c = canvas();
  c.font = "small-caps 100px 'BF Metrics'";
  assert.equal(c.fontVariantCaps, "small-caps");
  near(c.measureText("a").width, 45, "small-caps from the font");
  c.fontVariantCaps = "normal";
  near(c.measureText("a").width, 60, "fontVariantCaps normal overrides it");
  assert.equal(c.font, 'small-caps 100px "BF Metrics"');
  c.font = "100px 'BF Metrics'";
  assert.equal(c.fontVariantCaps, "normal");
  c.fontVariantCaps = "small-caps";
  near(c.measureText("a").width, 45, "fontVariantCaps small-caps");
  c.font = "condensed 100px 'BF Metrics'";
  assert.equal(c.fontStretch, "condensed");
  assert.equal(c.fontVariantCaps, "normal");
});

void test("textAlign and direction: the anchor at the pen's start, its end or the middle (HTML text preparation)", async () => {
  await registered;
  const at = (align: string, direction = "inherit"): [number, number, number, number] | null =>
    drawn("a", 100, 100, (c) => { c.textAlign = align; c.direction = direction; });
  assert.deepEqual(at("start"), [105, 50, 155, 100]);
  assert.deepEqual(at("left"), [105, 50, 155, 100]);
  assert.deepEqual(at("end"), [45, 50, 95, 100]);
  assert.deepEqual(at("right"), [45, 50, 95, 100]);
  assert.deepEqual(at("center"), [75, 50, 125, 100]);
  // `inherit` is left-to-right (a canvas without a document); `rtl` swaps start and end.
  assert.deepEqual(at("start", "ltr"), [105, 50, 155, 100]);
  assert.deepEqual(at("start", "rtl"), [45, 50, 95, 100]);
  assert.deepEqual(at("end", "rtl"), [105, 50, 155, 100]);
  assert.deepEqual(at("left", "rtl"), [105, 50, 155, 100]);
});

void test("direction: the bidi paragraph level of the layout (a right-to-left paragraph puts the Hebrew run first)", async () => {
  await registered;
  // "a" then alef: left-to-right `a` (box 56 px) then alef (61 px); right-to-left alef first.
  const first = (direction: string): number => {
    const c = canvas();
    c.font = "100px 'BF Runs'";
    c.direction = direction;
    c.textAlign = "left";
    c.fillText("a\u05D0", 10, 100);
    const d = pixels(c);
    let run = 0;
    for (let x = 0; x < W && run >= 0; x++) {
      const on = (d[4 * (75 * W + x) + 3] ?? 0) > 127;
      if (on) run++;
      else if (run > 0) break;
    }
    return run;
  };
  assert.equal(first("ltr"), 56);
  assert.equal(first("rtl"), 61);
  const c = canvas();
  c.font = "100px 'BF Runs'";
  c.direction = "rtl";
  near(c.measureText("a\u05D0").width, 125, "width");
});

void test("textBaseline: top and bottom the em box's edges, middle halfway, hanging and ideographic the font's baselines", async () => {
  await registered;
  const at = (baseline: string): [number, number, number, number] | null => drawn("a", 10, 100, (c) => { c.textBaseline = baseline; });
  // The alphabetic baseline moves down by the anchor's height above it: em box 75 / 25, hanging 80, ideographic -25.
  assert.deepEqual(at("alphabetic"), [15, 50, 65, 100]);
  assert.deepEqual(at("top"), [15, 125, 65, 175]);
  assert.deepEqual(at("hanging"), [15, 130, 65, 180]);
  assert.deepEqual(at("middle"), [15, 75, 65, 125]);
  assert.deepEqual(at("ideographic"), [15, 25, 65, 75]);
  assert.deepEqual(at("bottom"), [15, 25, 65, 75]);
});

void test("measureText: the whole TextMetrics from the alignment point of textAlign and textBaseline", async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  const m = (align: string, baseline: string): Metrics => {
    c.textAlign = align;
    c.textBaseline = baseline;
    return c.measureText("ab");
  };
  // "ab": width 105, ink x -5..95 from the left edge, y -15..70.
  const want = (ax: number, h: number): Metrics => ({
    width: 105, actualBoundingBoxLeft: -5 + ax, actualBoundingBoxRight: 95 - ax, actualBoundingBoxAscent: 70 - h,
    actualBoundingBoxDescent: 15 + h, fontBoundingBoxAscent: 90 - h, fontBoundingBoxDescent: 30 + h, emHeightAscent: 75 - h,
    emHeightDescent: 25 + h, hangingBaseline: 80 - h, alphabeticBaseline: -h, ideographicBaseline: -25 - h,
  });
  for (const [align, ax] of [["left", 0], ["center", 52.5], ["right", 105]] as const) {
    for (const [baseline, h] of [["alphabetic", 0], ["top", 75], ["middle", 25], ["bottom", -25], ["hanging", 80], ["ideographic", -25]] as const) {
      const got = m(align, baseline);
      for (const [k, v] of Object.entries(want(ax, h))) near(got[k as keyof Metrics], v as number, `${align} ${baseline} ${k}`);
    }
  }
  c.textAlign = "start";
  c.textBaseline = "alphabetic";
  // A text without ink: all four ink values 0, its width the space's advance.
  const space = c.measureText(" ");
  assert.deepEqual([space.width, space.actualBoundingBoxLeft, space.actualBoundingBoxRight, space.actualBoundingBoxAscent, space.actualBoundingBoxDescent], [25, 0, 0, 0, 0]);
  assert.equal(c.measureText("").width, 0);
});

void test("text preparation: ASCII whitespace becomes spaces, nothing collapses (white-space: pre), in measureText and the draws", async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  for (const ws of ["\t", "\n", "\f", "\r", " "]) near(c.measureText(`a${ws}b`).width, 135, JSON.stringify(ws));
  near(c.measureText("a  b").width, 160, "two spaces");
  near(c.measureText(" a ").width, 110, "leading and trailing");
  assert.deepEqual(drawn("a\nb", 10, 100), drawn("a b", 10, 100));
});

void test("letterSpacing and wordSpacing: CSS lengths, em against the font's size, rem 12 px, applied by the layout", async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  // Letter spacing after each cluster but the last: "aa" 120 + 10.
  for (const [v, text] of [["10px", "10px"], ["0.1em", "0.1em"], ["7.5pt", "7.5pt"], ["1rem", "1rem"], ["0", "0px"], [" 10PX ", "10px"]] as const) {
    c.letterSpacing = v;
    assert.equal(c.letterSpacing, text, v);
  }
  const widths: [string, number][] = [["10px", 130], ["0.1em", 130], ["7.5pt", 130], ["1rem", 132], ["-30px", 90]];
  for (const [v, w] of widths) {
    c.letterSpacing = v;
    near(c.measureText("aa").width, w, v);
  }
  c.letterSpacing = "0px";
  c.wordSpacing = "7px";
  near(c.measureText("a a").width, 60 + 25 + 7 + 60, "word spacing");
  c.wordSpacing = "0.07em";
  near(c.measureText("a a").width, 152, "word spacing em");
  // The em of a later font: the spacing follows the font at the draw.
  c.font = "200px 'BF Metrics'";
  near(c.measureText("a a").width, 120 + 50 + 14 + 120, "em of the font at the draw");
  // Viewport and container units and calc(): code 2, not supported yet; a percentage or "1." is not a length.
  for (const bad of ["5vw", "1cqi", "calc(1px + 1em)"])
    assert.throws(() => { c.letterSpacing = bad; }, isUsage("in canvas text styles is not supported yet"), bad);
  for (const bad of ["10%", "1.", "1.px", "px", "1 px"]) {
    c.letterSpacing = bad;
    assert.equal(c.letterSpacing, "0px", bad);
  }
  // Drawn as measured: the second `a`'s ink starts 60 + 10 px after the first's.
  assert.deepEqual(drawn("aa", 10, 100, (x) => { x.letterSpacing = "10px"; }), [15, 50, 135, 100]);
});

void test("letterSpacing and wordSpacing: the font-relative units from the first available font's tables (CSS Values 4)", async () => {
  await registered;
  const c = canvas();
  const spaced = (font: string, unit: string): number => {
    c.font = font;
    c.letterSpacing = unit;
    assert.equal(c.letterSpacing, unit);
    // "aa": one spacing after the first `a` (60 px at 100 px).
    return c.measureText("aa").width - 120;
  };
  const units = "100px 'BF Units'";
  for (const [unit, want] of [["1ex", 48], ["1cap", 69], ["1ch", 55], ["1ic", 90], ["1lh", 100], ["0.5em", 50]] as const)
    near(spaced(units, unit), want, unit);
  // Without the OS/2 values: `ex` 0.5 em, `cap` the font's ascent (80); `ic` 1 em when no face has U+6C34.
  const old = "100px 'BF Units Old'";
  for (const [unit, want] of [["1ex", 50], ["1cap", 80], ["1lh", 100]] as const) near(spaced(old, unit), want, unit);
  // The units of the font at the draw: twice the size, twice the spacing.
  near(spaced("200px 'BF Units'", "1ex"), 120 + 96, "ex at 200 px (the 120 px of the wider a's past the 100 px ones)");
  // The root-relative units take the initial font, 12px sans-serif.
  c.font = "12px sans-serif";
  const zero = c.measureText("0").width;
  near(spaced(units, "1rch"), zero, "rch");
  near(spaced(units, "2rem"), 24, "rem");
  // Word spacing too.
  c.font = units;
  c.letterSpacing = "0px";
  c.wordSpacing = "1ch";
  near(c.measureText("a a").width, 60 + 25 + 55 + 60, "word spacing ch");
});

void test("letterSpacing: ic is 1 em when no face of the chain or the fallback list has U+6C34", darwin, async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Units Old'";
  c.letterSpacing = "1ic";
  near(c.measureText("aa").width - 120, 100, "ic");
});

void test("fontKerning: auto and normal kern, none does not", async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  for (const [k, w] of [["auto", 105], ["normal", 105], ["none", 110]] as const) {
    c.fontKerning = k;
    near(c.measureText("ab").width, w, k);
  }
  // `b` (ink x -3..40, y -15..70) at 65, unkerned at 70.
  assert.deepEqual(drawn("ab", 10, 100, (x) => { x.fontKerning = "none"; }), [15, 30, 110, 115]);
  assert.deepEqual(drawn("ab", 10, 100), [15, 30, 105, 115]);
});

void test("fontStretch: the face of that width, as resolve_font and measure_text resolve the merged font", darwin, async () => {
  await registered;
  const c = canvas(600, 200);
  c.font = "bold 40px 'Helvetica Neue'";
  const normal = c.measureText("Hamburgefonstiv").width;
  c.fontStretch = "condensed";
  const condensed = c.measureText("Hamburgefonstiv").width;
  assert.ok(condensed < normal * 0.9, `${String(condensed)} vs ${String(normal)}`);
  near(condensed, session.measure_text("Hamburgefonstiv", "bold condensed 40px 'Helvetica Neue'"), "measure_text");
  const run = direct("H", "condensed 700 40px \"Helvetica Neue\"");
  assert.match(run.faces[0]?.path ?? "", /HelveticaNeue/);
  // The font's own stretch is its default; `fontStretch` normal draws the normal face again.
  c.font = "bold condensed 40px 'Helvetica Neue'";
  assert.equal(c.fontStretch, "condensed");
  near(c.measureText("Hamburgefonstiv").width, condensed, "font stretch");
  c.fontStretch = "normal";
  near(c.measureText("Hamburgefonstiv").width, normal, "fontStretch normal");
});

void test("fontVariantCaps: small-caps through the layout; the other values are code 2, not supported yet, at a draw or measure", async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  c.fontVariantCaps = "small-caps";
  near(c.measureText("a").width, 45, "a.sc");
  c.textBaseline = "alphabetic";
  c.fillText("a", 10, 100);
  assert.deepEqual(ink(c), [15, 60, 50, 100]);
  for (const v of ["all-small-caps", "petite-caps", "all-petite-caps", "unicase", "titling-caps"]) {
    c.fontVariantCaps = v;
    assert.equal(c.fontVariantCaps, v);
    for (const call of [(): void => { c.fillText("a", 0, 0); }, (): void => { c.strokeText("a", 0, 0); }, (): void => { c.measureText("a"); }])
      assert.throws(call, isUsage(`fontVariantCaps "${v}" is not supported yet`), v);
  }
});

void test("textRendering: every value draws the same unhinted outlines (Oxtrope's choice)", darwin, async () => {
  await registered;
  const draw = (mode: string): Ctx => {
    const c = canvas();
    c.font = "17.3px Helvetica";
    c.textRendering = mode;
    c.fillText("Hamburgefonstiv 123", 3.3, 40.6);
    return c;
  };
  const auto = draw("auto");
  for (const mode of ["optimizeSpeed", "optimizeLegibility", "geometricPrecision"]) assert.equal(diff(auto, draw(mode)), 0, mode);
});

void test("maxWidth: a wider text scaled horizontally about the anchor; nothing for 0, a negative, NaN or an infinite value", async () => {
  await registered;
  assert.deepEqual(drawn("a", 10, 100, undefined, 30), [12, 50, 38, 100]);
  // About the anchor: right-aligned at 100, the 30 px box ends there.
  assert.deepEqual(drawn("a", 100, 100, (c) => { c.textAlign = "right"; }, 30), [72, 50, 98, 100]);
  assert.deepEqual(drawn("a", 10, 100, undefined, 60), drawn("a", 10, 100));
  assert.deepEqual(drawn("a", 10, 100, undefined, 1000), drawn("a", 10, 100));
  for (const bad of [0, -1, NaN, Infinity]) assert.equal(drawn("a", 10, 100, undefined, bad), null, String(bad));
  for (const [x, y] of [[NaN, 10], [10, Infinity]]) assert.equal(drawn("a", x as number, y as number), null);
  // measureText ignores it (HTML: it has no maxWidth).
});

/** The boxes of "a" and "b" drawn by `fillText("ab", 10, 100)` at 100 px, as a `Path2D`. */
function abPath(): unknown {
  const p = new (skiaCanvas().Path2D)();
  p.rect(15, 50, 50, 50);
  p.rect(62, 30, 43, 85);
  return p;
}

void test("shadows, filters and composite operations apply to text as to the same path", async () => {
  await registered;
  const states: [string, (c: Ctx) => void][] = [
    ["shadow", (c) => { c.shadowColor = "rgba(255, 0, 0, 0.7)"; c.shadowBlur = 6; c.shadowOffsetX = 4; c.shadowOffsetY = -3; }],
    ["filter", (c) => { c.filter = "blur(3px)"; }],
    ["destination-out", (c) => { c.fillRect(0, 0, W, H); c.globalCompositeOperation = "destination-out"; }],
    ["copy", (c) => { c.fillRect(0, 0, W, H); c.globalCompositeOperation = "copy"; c.fillStyle = "rgba(0, 0, 255, 0.5)"; }],
    ["xor", (c) => { c.fillRect(40, 40, 100, 40); c.globalCompositeOperation = "xor"; }],
    ["gradient blur", (c) => {
      const g = c.createLinearGradient(0, 0, 120, 0);
      g.addColorStop(0, "#f00");
      g.addColorStop(1, "#00f");
      c.fillStyle = g;
      c.filter = "blur(2px)";
    }],
  ];
  for (const [what, setup] of states) {
    const [text, path] = [canvas(), canvas()];
    for (const c of [text, path]) {
      c.font = "100px 'BF Metrics'";
      setup(c);
    }
    text.fillText("ab", 10, 100);
    path.fill(abPath());
    assert.ok(diff(text, path) <= 1, `${what}: ${String(diff(text, path))}`);
  }
});

void test("paintBounds from the new metrics: a blurred gradient fillText's layer is the glyphs' box grown by the reach", async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  const g = c.createLinearGradient(0, 0, 100, 0);
  g.addColorStop(0, "#f00");
  g.addColorStop(1, "#00f");
  c.fillStyle = g;
  c.filter = "blur(2px)";
  const before = { ...filterLayers };
  c.fillText("a", 10, 100);
  // The ink box x 15..65, y 50..100 (the metrics' actualBoundingBox at the alignment point (10, 100)), grown by the
  // reach of blur(2px): 1 + 3·2 + 1 = 8 px.
  const m = c.measureText("a");
  assert.deepEqual([10 - m.actualBoundingBoxLeft, 100 - m.actualBoundingBoxAscent, 10 + m.actualBoundingBoxRight, 100 + m.actualBoundingBoxDescent].map((v) => Math.round(v * 1e4) / 1e4), [15, 50, 65, 100]);
  assert.equal(filterLayers.count - before.count, 1);
  assert.equal(filterLayers.pixels - before.pixels, (65 + 8 - (15 - 8)) * (100 + 8 - (50 - 8)));
});

void test("strokeText: the glyphs' outline stroked with the line styles, thin strokes widened, as stroke() of the same path", async () => {
  await registered;
  const cases: [string, (c: Ctx) => void][] = [
    ["2 px", (c) => { c.lineWidth = 2; }],
    ["uniform thin", (c) => { c.lineWidth = 0.3; }],
    ["anisotropic thin", (c) => { c.setTransform(1, 0, 0, 0.25, 0, 0); c.lineWidth = 2; }],
  ];
  for (const [what, setup] of cases) {
    const [text, path] = [canvas(), canvas()];
    for (const c of [text, path]) {
      c.font = "100px 'BF Metrics'";
      c.strokeStyle = "#000";
      setup(c);
    }
    text.strokeText("ab", 10, 100);
    path.stroke(abPath());
    assert.ok(diff(text, path) <= 1, `${what}: ${String(diff(text, path))}`);
    assert.ok(pixels(text).some((v, i) => i % 4 === 3 && v > 0), what);
  }
  // The current path stays as it was.
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  c.beginPath();
  c.rect(200, 10, 20, 20);
  c.fillText("a", 10, 100);
  (c.fill as (this: Ctx) => void).call(c);
  assert.deepEqual(ink(c), [15, 10, 220, 100]);
});

void test("outlines are kept by id: a repeated string makes no Path2D, the Soft level drops them with the native cache", async () => {
  await registered;
  releaseCanvasText();
  session.release_text_cache();
  const c = canvas();
  c.font = "100px 'BF Metrics'";
  c.fillText("ab", 10, 100);
  // "ob": a new run of a kept outline (`b`) and a new one (`o`).
  const before = outlinePaths.count;
  c.fillText("ob", 10, 100);
  assert.equal(outlinePaths.count, before + 1);
  const made = outlinePaths.count;
  c.fillText("ab", 10, 100);
  c.fillText("ba", 10, 100);
  assert.equal(outlinePaths.count, made);
  // A new generation alone (the outline table past its quarter of the bound): the composed runs stay.
  session.release_text_cache();
  c.fillText("ab", 10, 100);
  assert.equal(outlinePaths.count, made);
  // Soft (the driver): both go; the outlines are sent and made again.
  assert.ok(releaseCanvasText() > 0);
  session.release_text_cache();
  assert.deepEqual(runCacheStats(), { runs: 0, bytes: 0, kept: 0 });
  c.fillText("ab", 10, 100);
  assert.equal(outlinePaths.count, made + 2);
});

void test("the run cache: a repeated measureText makes no native call, a repeated draw lays out nothing; bounded by runs and bytes", async () => {
  await registered;
  const calls = { n: 0 };
  const native = session.canvas_text.bind(session);
  const counted = session as unknown as { canvas_text: typeof native };
  counted.canvas_text = (...args) => { calls.n++; return native(...args); };
  try {
    const c = canvas();
    c.font = "100px 'BF Metrics'";
    c.letterSpacing = "3px";
    const first = c.measureText("ab o");
    const n = calls.n;
    const again = c.measureText("ab o");
    c.fillText("ab o", 10, 100);
    c.strokeText("ab o", 10, 100);
    assert.equal(calls.n, n);
    assert.deepEqual({ ...again }, { ...first });
    // Another text state is another run.
    c.letterSpacing = "4px";
    c.measureText("ab o");
    assert.equal(calls.n, n + 1);
    // The bound: at most 4096 runs; the least recently used go.
    for (let i = 0; i < 4200; i++) c.measureText(`a${String(i)}`);
    const stats = runCacheStats();
    assert.ok(stats.runs <= 4096 && stats.bytes <= 16 << 20, JSON.stringify(stats));
  } finally {
    delete (counted as Partial<typeof counted>).canvas_text;
  }
});

void test("a canvas run with a fallback face of another weight and trak: each face its own, the clusters of Text", darwin, async () => {
  await registered;
  // Arial Rounded MT Bold has one face (400); U+0328 is not in it, so the cluster `e` + U+0328 comes from Helvetica,
  // matched at the requested 700 (Helvetica Bold), shaped apart.
  const text = "ge\u0328s";
  const css = "bold 48px 'Arial Rounded MT Bold'";
  const run = direct(text, css);
  const faces = run.faces.map((f) => `${f.path.split("/").pop() ?? ""}[${String(f.index)}]`);
  assert.deepEqual(faces, ["Arial Rounded Bold.ttf[0]", "Helvetica.ttc[1]"]);
  const line = session.text_line([{ text, cssFont: css }]);
  assert.deepEqual(run.clusters.map((cl) => [cl.start, cl.end, cl.x, cl.advance]), line.clusters.map((cl) => [cl.start, cl.end, cl.x, cl.advance]));
  // SF Pro (system-ui) has a `trak` table: a fallback cluster from Helvetica takes Helvetica's own (none).
  const sf = "64px system-ui";
  const mixed = direct("a\u0328b", sf);
  assert.deepEqual(mixed.clusters.map((cl) => cl.advance), session.text_line([{ text: "a\u0328b", cssFont: sf }]).clusters.map((cl) => cl.advance));
  const c = canvas();
  c.font = sf;
  near(c.measureText("a\u0328b").width, session.measure_text("a\u0328b", sf), "measure_text", 1e-9);
});

void test("a WOFF and a WOFF2 face draw in canvas as the same face in TTF", async () => {
  await registered;
  const draw = (family: string): Ctx => {
    const c = canvas();
    c.font = `40px '${family}'`;
    c.fillText("ab fi \u05D0\u05D1", 5, 80);
    c.lineWidth = 1.5;
    c.strokeText("ab fi", 5, 150);
    return c;
  };
  const ttf = draw("BF Woff TTF");
  assert.ok(ink(ttf) !== null);
  for (const family of ["BF Woff 1", "BF Woff 2"]) assert.equal(diff(ttf, draw(family)), 0, family);
});

void test("a codepoint outside the chain and the fallback list draws the missing-glyph box, as in Text", darwin, async () => {
  await registered;
  const run = direct("\u{E000}", "100px Helvetica");
  const [glyph] = run.clusters.flatMap((cl) => cl.glyphs);
  assert.ok(glyph);
  assert.equal(glyph.id, 0);
  assert.match(run.faces[glyph.face]?.path ?? "", /Helvetica\.ttc$/);
  assert.equal(session.text_line([{ text: "\u{E000}", cssFont: "100px Helvetica" }]).clusters[0]?.glyphs[0]?.id, 0);
  const c = canvas();
  c.font = "100px Helvetica";
  c.fillText("\u{E000}", 50, 150);
  const box = ink(c);
  assert.ok(box !== null);
  const m = c.measureText("\u{E000}");
  assert.ok(Math.abs(box[0] - (50 - m.actualBoundingBoxLeft)) <= 1 && Math.abs(box[3] - (150 + m.actualBoundingBoxDescent)) <= 1, String(box));
});

void test("a colour glyph draws in canvas: an sbix emoji by its image, measureText measures it", darwin, async () => {
  await registered;
  const c = canvas();
  c.font = "40px Helvetica";
  const m = c.measureText("a\u{1F600}");
  assert.ok(m.width > 40);
  c.fillText("a\u{1F600}", 10, 50);
  // The emoji paints in colour (not the fill style's black) right of the `a`.
  const d = pixels(c);
  let coloured = 0;
  for (let i = 0; i < d.length; i += 4) if ((d[i + 3] ?? 0) > 200 && ((d[i] ?? 0) > 100 || (d[i + 1] ?? 0) > 100)) coloured++;
  assert.ok(coloured > 200, String(coloured));
  // strokeText draws a colour glyph by its own paints too (Oxtrope's choice).
  const s = canvas();
  s.font = "40px Helvetica";
  s.strokeText("\u{1F600}", 10, 50);
  const t = canvas();
  t.font = "40px Helvetica";
  t.fillText("\u{1F600}", 10, 50);
  assert.equal(diff(s, t), 0);
});

void test("colour glyphs by usvg's draw order: an SVG document and a PNG bitmap draw by their paints; a jpg bitmap and a blank draw the outline", async () => {
  await registered;
  const c = canvas();
  c.font = "100px 'BF Color Kinds'";
  // `s` is a green rectangle (x 10..50, y -70..0 at 0.1 px a unit), `p` a red PNG: their own colours, not the blue
  // fill style.
  for (const [ch, rgb] of [["s", [0, 255, 0]], ["p", [255, 0, 0]]] as const) {
    const k = canvas();
    k.font = c.font;
    k.fillStyle = "#00f";
    k.fillText(ch, 10, 100);
    const d = pixels(k);
    let painted = 0;
    let own = 0;
    for (let i = 0; i < d.length; i += 4) {
      if ((d[i + 3] ?? 0) <= 127) continue;
      painted++;
      if (d[i] === rgb[0] && d[i + 1] === rgb[1] && d[i + 2] === rgb[2]) own++;
    }
    assert.ok(painted > 0 && own === painted, `${ch}: ${String(painted)} painted, ${String(own)} in its own colour`);
    if (ch === "s") assert.deepEqual(ink(k), [20, 30, 60, 100]);
  }
  // `j`: its `sbix` image is a `jpg `, which usvg does not draw: its box outline (x 10..50, y 0..70 at 0.1 px a unit).
  c.fillText("j o", 10, 100);
  assert.deepEqual(ink(c), [20, 30, 180, 100]);
  near(c.measureText("s").width, 60, "an SVG glyph is measured");
});

void test("a colour glyph the mapping lacks is code 2, not supported yet, at a draw (an unbounded Porter-Duff mode, the stop cap, a mask); measureText measures it", async () => {
  await registered;
  await registerFont("BF COLR", pathToFileURL(testdata("colr.ttf")).href, { weight: "400" });
  const c = canvas();
  c.font = "100px 'BF COLR'";
  for (const [ch, what] of [["I", "SrcIn"], ["J", "1024"], ["L", "mask"]] as const) {
    near(c.measureText(ch).width, 100, ch);
    assert.throws(() => { c.fillText(`o${ch}`, 10, 100); }, isUsage(`"${ch}" is a colour glyph that`), ch);
    assert.throws(() => { c.strokeText(ch, 10, 100); }, isUsage(what), ch);
    assert.throws(() => { c.fillText(ch, 10, 100); }, isUsage(ch === "I" ? "not supported yet in Text or canvas" : "not supported yet in canvas text"), ch);
  }
  // Refused before anything is drawn.
  assert.equal(ink(c), null);
});

void test("a cached colour-glyph draw makes no Path2D and no layout; under a filter the text is one layer", async () => {
  await registered;
  await registerFont("BF COLR", pathToFileURL(testdata("colr.ttf")).href, { weight: "400" });
  const calls = { n: 0 };
  const native = session.canvas_text.bind(session);
  const counted = session as unknown as { canvas_text: typeof native };
  counted.canvas_text = (...args) => { calls.n++; return native(...args); };
  try {
    const c = canvas(400, 200);
    c.font = "50px 'BF COLR'";
    c.fillText("AoBK", 10, 100);
    const [paths, n] = [outlinePaths.count, calls.n];
    for (let i = 0; i < 20; i++) c.fillText("AoBK", 10, 100);
    assert.equal(outlinePaths.count, paths);
    assert.equal(calls.n, n);
    // A composite operation over the whole text: one layer, as for a path, not one per glyph paint.
    const layers = colorTextLayers.count;
    c.globalCompositeOperation = "xor";
    c.fillText("AB", 10, 100);
    assert.equal(colorTextLayers.count, layers + 1);
  } finally {
    delete (counted as Partial<typeof counted>).canvas_text;
  }
});

void test("strokeText with a colour glyph under globalAlpha draws the outlines' whole stroke (the layer grown by the stroke's pad)", async () => {
  await registered;
  await registerFont("BF COLR", pathToFileURL(testdata("colr.ttf")).href, { weight: "400" });
  const draw = (alpha: number): ReturnType<typeof canvas> => {
    const c = canvas(400, 200);
    c.font = "50px 'BF COLR'";
    c.lineWidth = 24;
    c.globalAlpha = alpha;
    c.strokeText("oA", 40, 120);
    return c;
  };
  const [plain, half] = [draw(1), draw(0.5)];
  // The `o` box's stroke reaches 12 px past the ink box (its miter more): on the layer, all of it.
  assert.deepEqual(ink(half), ink(plain));
  const [p, h] = [pixels(plain), pixels(half)];
  let worst = 0;
  for (let i = 3; i < p.length; i += 4) worst = Math.max(worst, Math.abs((p[i] ?? 0) * 0.5 - (h[i] ?? 0)));
  assert.ok(worst <= 1, String(worst));
});

void test("measureText of a colour glyph asks for no picture; its first draw asks once, a later draw not again", darwin, async () => {
  await registered;
  const calls = { n: 0 };
  const native = (session.canvas_picture as (g: number, id: number) => unknown).bind(session);
  const counted = session as unknown as { canvas_picture: typeof native };
  counted.canvas_picture = (...args) => { calls.n++; return native(...args); };
  try {
    const c = canvas();
    c.font = "40px Helvetica";
    assert.ok(c.measureText("\u{1F680}").width > 30);
    assert.equal(calls.n, 0);
    c.fillText("\u{1F680}", 10, 50);
    assert.equal(calls.n, 1);
    c.fillText("x\u{1F680}", 10, 50);
    assert.equal(calls.n, 1);
  } finally {
    delete (counted as Partial<typeof counted>).canvas_picture;
  }
});

void test("the skia-canvas text extensions are not part of Oxtrope's Canvas 2D: code 2 on get, set and call", async () => {
  await registered;
  const c = canvas() as unknown as Record<string, unknown>;
  const refused = isUsage("not part of Oxtrope's Canvas 2D (a skia-canvas extension)");
  for (const name of NON_STANDARD.accessors) {
    assert.throws(() => c[name], refused, name);
    assert.throws(() => { c[name] = true; }, refused, name);
  }
  for (const name of NON_STANDARD.methods) assert.throws(() => (c[name] as (t: string) => unknown)("a"), refused, name);
  assert.deepEqual([...NON_STANDARD.accessors, ...NON_STANDARD.methods].sort(), ["fontFeatureSettings", "fontHinting", "fontInstance",
    "fontSmoothing", "fontSynthesis", "fontVariant", "fontVariationSettings", "outlineText", "textDecoration", "textTracking", "textWrap"]);
});

void test("strokeText with maxWidth: the fitted glyphs stroked as stroke() of the same scaled path", async () => {
  await registered;
  const [text, path] = [canvas(), canvas()];
  for (const c of [text, path]) {
    c.font = "100px 'BF Metrics'";
    c.strokeStyle = "#000";
    c.lineWidth = 2;
  }
  // "ab" is 105 px wide: fitted to 52.5, a scale of 0.5 about the pen's start (10).
  text.strokeText("ab", 10, 100, 52.5);
  const p = new (skiaCanvas().Path2D)();
  p.rect(12.5, 50, 25, 50);
  p.rect(36, 30, 21.5, 85);
  path.stroke(p);
  assert.ok(diff(text, path) <= 1, String(diff(text, path)));
});

void test("a no-repeat pattern on fillText paints as on fill() of the same path", async () => {
  await registered;
  const tile = canvas(120, 60);
  tile.fillStyle = "#f00";
  tile.fillRect(0, 0, 60, 60);
  tile.fillStyle = "#00f";
  tile.fillRect(60, 0, 60, 60);
  const [text, path] = [canvas(), canvas()];
  for (const c of [text, path]) {
    c.font = "100px 'BF Metrics'";
    c.fillStyle = c.createPattern(tile.canvas, "no-repeat");
  }
  text.fillText("ab", 10, 100);
  path.fill(abPath());
  assert.ok(diff(text, path) <= 1, String(diff(text, path)));
  // The pattern covers x 0..120, y 0..60 only: `a` (y 50..100) gets its top 10 rows, `b` (y 30..115) its top 30.
  assert.ok(pixels(text).some((v, i) => i % 4 === 3 && v > 0));
});
