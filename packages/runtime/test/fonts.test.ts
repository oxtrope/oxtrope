// Canvas text through the one native font matcher (`resolve_font`, `canvas_text`): the
// generic family table, chain fall-through, the fallback list and the missing-face report come from the native library
// (its own tests: crates/oxtrope-compositor/src/fonts/tests.rs), and canvas lays out and draws exactly its faces,
// each at its own matched weight and instance, through the native layout (the text state's cases:
// ./canvas-text.test.ts). macOS system fonts, used in place.
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { RenderSession } from "../native/index.js";
import { installCanvas } from "../src/node/canvas.ts";
import { TEXT_FONTS, measureText, openFontRegistry, registerFont, reportTextFont, resolveCanvasFont } from "../src/node/fonts.ts";

const darwin = { skip: process.platform !== "darwin" };
const session = RenderSession.create({ mode: "NoGpu", public_dir: process.cwd(), public_overrides: [], stores: [], font_dirs: [], render_slots: 1 });
installCanvas();
openFontRegistry(session);

interface Ctx {
  font: string;
  measureText(text: string): { width: number };
  fillText(text: string, x: number, y: number): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
}
const ctx = (): Ctx => (globalThis as unknown as { document: { createElement(t: string): { getContext(k: "2d"): Ctx } } })
  .document.createElement("canvas").getContext("2d");

/** The faces a font resolves to, as `file[index]`. */
const faces = (font: string): string[] | undefined =>
  resolveCanvasFont(font)?.font.faces.map((f) => `${basename(f.path)}[${String(f.index)}]`);

/**
 * The faces of a canvas run of `text` in `font`, as `file[index]` in order of first use; `canvas_text` called past the
 * binding, so a new outline generation after it (the binding keeps every outline it is sent).
 */
function runFaces(text: string, font: string): string[] {
  const run = session.canvas_text(text, font, {});
  session.release_text_cache();
  return run.faces.map((f) => `${basename(f.path)}[${String(f.index)}]`);
}

void test("the generic family table, macOS column, through the native library", darwin, () => {
  const list = ["Helvetica.ttc[0]", "Apple Color Emoji.ttc[0]"];
  assert.deepEqual(faces("10px sans-serif"), list);
  assert.deepEqual(faces("10px serif"), ["Times.ttc[0]", ...list]);
  assert.deepEqual(faces("10px monospace"), ["Courier.ttc[0]", ...list]);
  assert.deepEqual(faces("10px system-ui"), ["SFNS.ttf[0]", ...list]);
  assert.deepEqual(faces("10px ui-monospace"), ["SFNSMono.ttf[0]", ...list]);
  // Every other generic name matches nothing; a quoted generic name is a family name no font has.
  for (const other of ["cursive", "fantasy", "ui-serif", "ui-rounded", "emoji", "math", "fangsong", "'sans-serif'"])
    assert.deepEqual(faces(`10px ${other}`), list, other);
  assert.equal(resolveCanvasFont("nonsense"), null);
});

void test("the texts whose fonts are resolved are kept up to a bound: strings that change every frame do not pile up", () => {
  const resolved: string[] = [];
  const font = resolveCanvasFont("10px sans-serif");
  openFontRegistry({
    ...({ resolve_font: (_: string, text: string) => {
      resolved.push(text);
      return { valid: true };
    } } as unknown as Parameters<typeof openFontRegistry>[0]),
  });
  try {
    for (let i = 0; i < TEXT_FONTS; i++) reportTextFont("10px sans-serif", `t${String(i)}`, "Text[0]");
    reportTextFont("10px sans-serif", "t0", "Text[0]");
    assert.equal(resolved.length, TEXT_FONTS, "a text kept is not resolved again");
    reportTextFont("10px sans-serif", "one more", "Text[0]");
    reportTextFont("10px sans-serif", "t0", "Text[0]");
    assert.deepEqual(resolved.slice(TEXT_FONTS), ["one more", "t0"], "a full set starts again");
  } finally {
    openFontRegistry(session);
  }
  assert.deepEqual(resolveCanvasFont("10px sans-serif"), font);
});

void test("canvas draws every face of the chain at its own matched weight (CSS Fonts 4; no one-weight limit)", darwin, () => {
  assert.deepEqual(faces("bold 20px 'BF No Such Family', Courier, Georgia, cursive"),
    ["Courier.ttc[1]", "Georgia Bold.ttf[0]", "Helvetica.ttc[1]", "Apple Color Emoji.ttc[0]"]);
  // β (U+03B2): Courier lacks it, so it comes from Georgia Bold, drawn at its own weight.
  assert.deepEqual(runFaces("a\u03B2", "bold 20px Courier, Georgia"), ["Courier.ttc[1]", "Georgia Bold.ttf[0]"]);
  // Arial Rounded MT Bold has only 400: drawn as it is; the fallback Helvetica at the requested 700.
  assert.deepEqual(runFaces("ge\u0328", "bold 20px 'Arial Rounded MT Bold'"), ["Arial Rounded Bold.ttf[0]", "Helvetica.ttc[1]"]);
});

void test("canvas draws exactly the face the native library resolves (weights by Oxtrope's rule; faces inside a collection)", darwin, () => {
  const sample = "Hamburgefonstiv";
  const pairs: [string, string][] = [
    ["20px 'Chalkboard SE'", "300 20px 'Chalkboard SE'"],
    ["20px Helvetica", "bold 20px Helvetica"],
    ["20px Helvetica", "italic 300 20px Helvetica"],
    ["20px 'Marker Felt'", "bold 20px 'Marker Felt'"],
  ];
  for (const [a, b] of pairs) {
    const drawn = [a, b].map((font) => {
      const c = ctx();
      c.font = font;
      // One layout: canvas measures what `measure_text` measures.
      assert.equal(c.measureText(sample).width, session.measure_text(sample, font), font);
      c.fillText(sample, 5, 30);
      return Buffer.from(c.getImageData(0, 0, 300, 50).data).toString("base64");
    });
    // Different faces (Chalkboard SE Light and Regular have the same advances, not the same glyphs).
    assert.notEqual(drawn[0], drawn[1], `${a} vs ${b}`);
  }
});

void test("per grapheme cluster, canvas draws with the face the native library names (not skia-canvas's system fallback)", darwin, () => {
  const css = "20px Courier, Georgia";
  assert.deepEqual(faces(css), ["Courier.ttc[0]", "Georgia.ttf[0]", "Helvetica.ttc[0]", "Apple Color Emoji.ttc[0]"]);
  // β (U+03B2): Courier lacks it, Georgia and Helvetica have it; 😀: only Apple Color Emoji.
  const text = "a\u03B2\u{1F600}";
  const fallback = session.resolve_font(css, text, "test").fallback;
  assert.deepEqual(fallback.map((f) => [f.codepoint, f.face]), [[0x3b2, 1], [0x1f600, 3]]);
  assert.deepEqual(runFaces(text, css), ["Courier.ttc[0]", "Georgia.ttf[0]", "Apple Color Emoji.ttc[0]"]);
});

void test("oblique on a face with an ital axis draws its ital instance in canvas, as in SVG and measure_text", async () => {
  // Oxtrope's own test font: `wght` and `ital` axes, no `slnt` (crates/oxtrope-compositor/src/fonts/testdata).
  const file = new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/ital-axes.ttf", import.meta.url);
  await registerFont("BF Ital Canvas", file.href);
  const c = ctx();
  const width = (font: string): number => {
    c.font = font;
    return c.measureText("HaH").width;
  };
  const upright = width("20px 'BF Ital Canvas'");
  const italic = width("italic 20px 'BF Ital Canvas'");
  assert.ok(Math.abs(italic - upright * 1.5) < 0.5, `${String(italic)} vs ${String(upright)}`);
  assert.equal(width("oblique 20px 'BF Ital Canvas'"), italic);
  assert.equal(resolveCanvasFont("oblique 20px 'BF Ital Canvas'")?.font.ital, true);
  // The same face as the rasterizer's text layout measures; an upright font set next keeps no axis.
  assert.ok(Math.abs(session.measure_text("HaH", "oblique 20px 'BF Ital Canvas'") - italic) < 0.5);
  assert.equal(width("20px 'BF Ital Canvas'"), upright);
  // A static italic face first, the axis face for the letters it lacks.
  const staticFile = new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/italic-static.ttf", import.meta.url);
  await registerFont("BF Static Canvas", staticFile.href, { weight: "400" });
  const chain = "oblique 20px 'BF Static Canvas', 'BF Ital Canvas'";
  assert.equal(resolveCanvasFont(chain)?.font.ital, false);
  assert.equal(resolveCanvasFont("oblique 20px 'BF Static Canvas'")?.font.ital, false);
  // The later face's `ital` instance too, in canvas as in SVG and measure_text (one layout).
  assert.equal(width(chain), italic);
  assert.equal(session.measure_text("HaH", chain), italic);
});

void test("italic or oblique on a face with a slnt axis and no ital axis draws 'slnt' -14 in canvas, as in SVG and measure_text", async () => {
  // Oxtrope's own test font: `wght` and `slnt` (-20–0) axes, no `ital` (crates/oxtrope-compositor/src/fonts/testdata);
  // advances 1.4 times wider at -20, 1.28 at -14.
  const file = new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/slnt-axis.ttf", import.meta.url);
  await registerFont("BF Slnt Canvas", file.href);
  const c = ctx();
  const width = (font: string): number => {
    c.font = font;
    return c.measureText("HaH").width;
  };
  const upright = width("20px 'BF Slnt Canvas'");
  const italic = width("italic 20px 'BF Slnt Canvas'");
  assert.ok(Math.abs(italic - upright * 1.28) < 0.5, `${String(italic)} vs ${String(upright)}`);
  assert.equal(width("oblique 20px 'BF Slnt Canvas'"), italic);
  assert.equal(resolveCanvasFont("italic 20px 'BF Slnt Canvas'")?.font.slnt, -14);
  assert.equal(resolveCanvasFont("20px 'BF Slnt Canvas'")?.font.slnt, null);
  assert.ok(Math.abs(session.measure_text("HaH", "italic 20px 'BF Slnt Canvas'") - italic) < 0.5);
  // An upright font set next keeps no axis.
  assert.equal(width("20px 'BF Slnt Canvas'"), upright);
});

void test("oblique on a face with both ital and slnt axes draws 'slnt' -14 in canvas, italic 'ital' 1, as in SVG and measure_text", async () => {
  // Oxtrope's own test font: `wght`, `ital` and `slnt` (-20–0) axes (crates/oxtrope-compositor/src/fonts/testdata);
  // advances 1.5 times wider at `ital` 1, 1.28 at `slnt` -14.
  const file = new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/ital-slnt-axes.ttf", import.meta.url);
  await registerFont("BF Both Canvas", file.href);
  const c = ctx();
  const width = (font: string): number => {
    c.font = font;
    return c.measureText("HaH").width;
  };
  const upright = width("20px 'BF Both Canvas'");
  const oblique = width("oblique 20px 'BF Both Canvas'");
  const italic = width("italic 20px 'BF Both Canvas'");
  assert.ok(Math.abs(oblique - upright * 1.28) < 0.5, `${String(oblique)} vs ${String(upright)}`);
  assert.ok(Math.abs(italic - upright * 1.5) < 0.5, `${String(italic)} vs ${String(upright)}`);
  assert.deepEqual(resolveCanvasFont("oblique 20px 'BF Both Canvas'")?.font.slnt, -14);
  assert.deepEqual(resolveCanvasFont("oblique 20px 'BF Both Canvas'")?.font.ital, false);
  assert.deepEqual(resolveCanvasFont("italic 20px 'BF Both Canvas'")?.font.slnt, null);
  assert.ok(Math.abs(session.measure_text("HaH", "oblique 20px 'BF Both Canvas'") - oblique) < 0.5);
  assert.ok(Math.abs(session.measure_text("HaH", "italic 20px 'BF Both Canvas'") - italic) < 0.5);
  assert.equal(width("20px 'BF Both Canvas'"), upright);
});

const testdata = (name: string): string => new URL(`../../../crates/oxtrope-compositor/src/fonts/testdata/${name}`, import.meta.url).pathname;

void test("registerFont: a WOFF and a WOFF2 file, by their signature whatever the extension, measure as their TrueType face", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ox-woff-"));
  try {
    const renamed = join(dir, "runs-woff2.otf");
    copyFileSync(testdata("runs.woff2"), renamed);
    await Promise.all([
      registerFont("BF Woff TTF", pathToFileURL(testdata("runs.ttf")).href, { weight: "400" }),
      registerFont("BF Woff 1", pathToFileURL(testdata("runs.woff")).href, { weight: "400" }),
      registerFont("BF Woff 2", pathToFileURL(testdata("runs.woff2")).href, { weight: "400" }),
      registerFont("BF Woff 2 Renamed", pathToFileURL(renamed).href, { weight: "400" }),
    ]);
    const text = "ab fi \u05D0\u05D1";
    const ttf = measureText(text, "20px 'BF Woff TTF'");
    assert.ok(ttf > 0);
    for (const family of ["BF Woff 1", "BF Woff 2", "BF Woff 2 Renamed"]) assert.equal(measureText(text, `20px '${family}'`), ttf, family);
    // Canvas measures them as the same face too (they draw alike: ./canvas-text.test.ts).
    const c = ctx();
    for (const family of ["BF Woff TTF", "BF Woff 1", "BF Woff 2", "BF Woff 2 Renamed"]) {
      c.font = `20px '${family}'`;
      assert.equal(c.measureText(text).width, ttf, family);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("registerFont: a truncated WOFF or WOFF2 file rejects with OX_SCENE naming the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ox-woff-cut-"));
  try {
    for (const [name, kind] of [["runs.woff", "WOFF"], ["runs.woff2", "WOFF2"]] as const) {
      const file = join(dir, name);
      const bytes = readFileSync(testdata(name));
      writeFileSync(file, bytes.subarray(0, bytes.length - 9));
      await assert.rejects(registerFont(`BF Cut ${name}`, pathToFileURL(file).href), (e: unknown) =>
        (e as { code?: unknown }).code === "OX_SCENE" && (e as Error).message.includes(`${file} is not a valid ${kind} file`));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// One text engine: a line measured by the
// canvas (`ctx.measureText`) and by the rasterizer's text layout (`measure_text`, what
// `Text` measures) is the same number, not a number within 0.5 px.
// Lines with Polish letters (fallback faces per grapheme cluster), kerning pairs and spaces.
const ITEM2_LINES = [
  "Zażółć gęślą jaźń",
  "ZAŻÓŁĆ GĘŚLĄ JAŹŃ",
  "Pchnąć w tę łódź jeża lub ośm skrzyń fig.",
  "AVATAR WAVE Typography: To, Tw, Yo, LT, VA",
  "  leading and trailing spaces  ",
];
// Grapheme clusters (fallback per cluster): emoji with VS16 and a skin tone, a keycap, combining
// marks (Arial Rounded MT Bold lacks U+0301 and U+0328, so those clusters come whole from Helvetica; in a face
// without GDEF, such as Chalkboard SE, Helvetica or Times, a mark has no advance), Polish in NFD.
const CLUSTER_LINES = [
  "a\u{1F600}\u{FE0F}b a\u{1F44D}\u{1F3FD}b 1\u{FE0F}\u{20E3}",
  "x\u{301} a\u{328} \u{105}",
  "Za\u{307}z\u{307}o\u{301}\u{142}c\u{301} ge\u{328}s\u{301}la\u{328} jaz\u{301}n\u{301} a\u{328} e\u{328} z\u{307}",
];
const ITEM2_SIZES = [12, 24, 48, 96, 144];

/** The largest |canvas − measure_text| over the lines and sizes, with where it is. */
function item2Gap(font: (size: number) => string, lines: readonly string[] = ITEM2_LINES): { d: number; at: string } {
  const c = ctx();
  let worst = { d: 0, at: "" };
  for (const size of ITEM2_SIZES) {
    const css = font(size);
    for (const line of lines) {
      c.font = css;
      const canvas = c.measureText(line).width;
      const native = session.measure_text(line, css);
      const d = Math.abs(canvas - native);
      if (d > worst.d) worst = { d, at: `${css} ${JSON.stringify(line)}: canvas ${String(canvas)}, native ${String(native)}` };
    }
  }
  return worst;
}

void test("canvas and measure_text give the same width per line for the system fonts, Polish lines included", darwin, () => {
  const families = ["Arial", "'Arial Black'", "'Arial Rounded MT Bold'", "Courier", "'Courier New'", "Georgia", "Helvetica",
    "'Chalkboard SE'", "'Comic Sans MS'", "'Marker Felt'", "sans-serif", "serif", "monospace"];
  for (const family of families) {
    for (const weight of [400, 700]) {
      const { d, at } = item2Gap((size) => `${String(weight)} ${String(size)}px ${family}`);
      assert.equal(d, 0, `${String(d)} px at ${at}`);
      const clusters = item2Gap((size) => `${String(weight)} ${String(size)}px ${family}`, CLUSTER_LINES);
      assert.equal(clusters.d, 0, `${String(clusters.d)} px at ${clusters.at}`);
    }
  }
});

void test("canvas and measure_text agree: Arial Rounded MT Bold with fallback clusters (marks it lacks)", darwin, () => {
  for (const weight of [400, 700]) {
    const { d, at } = item2Gap((size) => `${String(weight)} ${String(size)}px 'Arial Rounded MT Bold'`, CLUSTER_LINES);
    assert.equal(d, 0, `${String(d)} px at ${at}`);
  }
});

void test("a text of only marks (zero advance) measures alike in canvas and measure_text", darwin, () => {
  const c = ctx();
  const wrong: string[] = [];
  for (const family of ["Arial", "'Arial Black'", "'Arial Rounded MT Bold'", "Courier", "'Courier New'", "Georgia", "Helvetica",
    "'Chalkboard SE'", "'Comic Sans MS'", "'Marker Felt'", "sans-serif", "serif", "monospace", "system-ui"]) {
    for (const text of ["\u{301}", "\u{328}", "\u{301}\u{301}"]) {
      const css = `100px ${family}`;
      c.font = css;
      const canvas = c.measureText(text).width;
      const native = session.measure_text(text, css);
      if (canvas !== native) wrong.push(`${css} ${JSON.stringify(text)}: canvas ${String(canvas)}, native ${String(native)}`);
    }
  }
  assert.deepEqual(wrong, []);
  // A lone mark has no advance (not the 1 px of usvg's text box).
  assert.equal(session.measure_text("\u{301}", "100px Helvetica"), 0);
});

void test("canvas and measure_text agree: system-ui with fallback clusters (emoji, a combining mark SF Pro lacks)", darwin, () => {
  const { d, at } = item2Gap((size) => `${String(size)}px system-ui`, CLUSTER_LINES);
  assert.equal(d, 0, `${String(d)} px at ${at}`);
});

void test("canvas and measure_text agree: system-ui (SF Pro: opsz and trak at the font size) gives the same width per line", darwin, () => {
  for (const weight of [400, 700]) {
    const { d, at } = item2Gap((size) => `${String(weight)} ${String(size)}px system-ui`);
    assert.equal(d, 0, `${String(d)} px at ${at}`);
  }
});

void test("a variable font between its masters gives the same width per line (fractional advances)", async () => {
  // Oxtrope's own test font (crates/oxtrope-compositor/src/fonts/testdata/make-var-advances.py): masters at 100
  // and 900, every advance at 500 ends in .5 of a unit.
  const file = new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/var-advances.ttf", import.meta.url);
  await registerFont("BF Var Advances", file.href, { weight: "100 900" });
  const lines = ["HanaHanaHanaHanaHanaHanaHanaHanaHanaHana", "aaaa nnnn HHHH aaaa nnnn HHHH aaaa nnnn"];
  for (const weight of [100, 300, 500, 700, 900]) {
    const { d, at } = item2Gap((size) => `${String(weight)} ${String(size)}px 'BF Var Advances'`, lines);
    assert.equal(d, 0, `${String(d)} px at ${at}`);
  }
});

void test("the canvas font getter gives Oxtrope's own serialization, which round-trips through fonts/css.rs", async () => {
  const file = new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/metrics.ttf", import.meta.url);
  await registerFont("BF Metrics", file.href, { weight: "400" });
  const c = ctx();
  // The default, before any font is set (HTML: `10px sans-serif`).
  assert.equal(c.font, "10px sans-serif");
  for (const [value, want] of [
    ["bold 20px 'BF Metrics', sans-serif", '700 20px "BF Metrics", sans-serif'],
    ["italic small-caps 300 condensed 12pt 'BF Metrics'", 'italic small-caps 300 condensed 16px "BF Metrics"'],
    ["normal 10.5px/2 BF Metrics", '10.5px "BF Metrics"'],
  ] as const) {
    c.font = value;
    assert.equal(c.font, want, value);
    assert.equal(session.resolve_font(value, "", "").serialized, want, value);
    // Set back, the getter's value is the same font and gives the same string.
    const got = c.font;
    c.font = got;
    assert.equal(c.font, want, value);
    assert.equal(session.resolve_font(want, "", "").serialized, want, value);
  }
  // An invalid value keeps the font.
  c.font = "nonsense";
  assert.equal(c.font, '10.5px "BF Metrics"');
});

void test("canvas_text: a run's width is measure_text's; outlines are sent once per generation; release_text_cache empties the cache", async () => {
  const file = new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/metrics.ttf", import.meta.url);
  await registerFont("BF Metrics", file.href, { weight: "400" });
  const font = "100px 'BF Metrics'";
  const run = session.canvas_text("ab", font, {});
  assert.equal(run.width, session.measure_text("ab", font));
  assert.equal(run.width, 105);
  // Each glyph's outline by its id, sent with this run.
  const d = new Map(run.outlines.map((o) => [o.id, o.d]));
  assert.equal(d.size, 2);
  assert.deepEqual(run.clusters.map((c) => c.glyphs.map((g) => [g.id, g.x, g.y, d.get(g.outline)?.slice(0, 6)])), [
    [[2, 0, 0, "M50 0 "]],
    [[3, 55, 0, "M-30 -"]],
  ]);
  assert.equal(d.get(run.clusters[0]?.glyphs[0]?.outline ?? -1), "M50 0 L50 500 L550 500 L550 0 Z");
  assert.equal(run.faces.length, 1);
  assert.equal(basename(run.faces[0]?.path ?? ""), "metrics.ttf");
  assert.ok(Math.abs((run.faces[0]?.scale ?? 0) - 0.1) < 1e-6);
  // The WHATWG names; `a` (x 5..55, y 0..50) and the kerned `b` (x 52..95, y -15..70) at 0.1 px per unit.
  const want = {
    width: 105, actualBoundingBoxLeft: -5, actualBoundingBoxRight: 95, actualBoundingBoxAscent: 70,
    actualBoundingBoxDescent: 15, fontBoundingBoxAscent: 90, fontBoundingBoxDescent: 30, emHeightAscent: 75,
    emHeightDescent: 25, hangingBaseline: 80, alphabeticBaseline: 0, ideographicBaseline: -25,
  };
  assert.deepEqual(Object.keys(run.metrics).sort(), Object.keys(want).sort());
  for (const [k, v] of Object.entries(want))
    assert.ok(Math.abs(run.metrics[k as keyof typeof want] - v) < 1e-5, `${k}: ${String(run.metrics[k as keyof typeof want])}`);
  // Again: the same ids and generation, no outline sent.
  const again = session.canvas_text("ab", font, {});
  assert.deepEqual(again, { ...run, outlines: [] });
  assert.equal(session.canvas_text("ab", font, { kerning: false }).width, 110);
  // The Soft level: a new generation, the outlines sent again.
  assert.ok(session.release_text_cache() > 0);
  assert.equal(session.release_text_cache(), 0);
  const soft = session.canvas_text("ab", font, {});
  assert.notEqual(soft.generation, run.generation);
  assert.deepEqual(new Map(soft.outlines.map((o) => [o.id, o.d])), d);
  assert.deepEqual(soft, { ...run, generation: soft.generation });
});
