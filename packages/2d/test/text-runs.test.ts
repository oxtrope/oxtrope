// `Text` with styled runs and the glyph and cluster query in both backends, against Oxtrope's own expected values: a
// fake text engine whose widths and metrics are written here (5 px per character per 10 px of size in "BF A", 7.5 in
// "BF T"; ascent and descent 0.8/0.2 and 0.95/0.35 of the size), so every line, box and baseline below is computed by
// hand from the rule. The rasterizer's own layout of runs is tested against the font tables in
// crates/oxtrope-compositor/src/fonts/runs.rs and, drawn, by the `TextRuns` engine test scene
// (packages/cli/test/still.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPacket, canvasHandles, mountDom, textQuery, type FontMetrics, type LineRun, type MountDomOptions, type NativeOptions, type Node2D,
  type ShapedLine, type TextRun,
} from "../src/index.ts";
import { setMeasureContext, type Canvas2d } from "../src/dom-shared.ts";
import { resolveFont, runsWidth } from "../src/text.ts";
import { container, find, type FakeNode } from "./fake-dom.ts";

/** The family and size of a CSS font `style weight SIZEpx family`. */
const parse = (css: string): { family: string; size: number } => {
  const m = /(\d+(?:\.\d+)?)px (.*)$/.exec(css);
  return { size: Number(m?.[1]), family: m?.[2] ?? "" };
};
const perChar = (css: string): number => {
  const { family, size } = parse(css);
  return (family === "BF T" ? 0.75 : 0.5) * size;
};
/** One cluster per character; letter spacing after each but the last, as the rasterizer draws it. */
const measureText = (s: string, css: string, letterSpacing = 0): number =>
  Array.from(s).length * perChar(css) + Math.max(0, Array.from(s).length - 1) * letterSpacing;
const fontMetrics = (css: string): FontMetrics => {
  const { family, size } = parse(css);
  return family === "BF T" ? { ascent: 0.95 * size, descent: 0.35 * size } : { ascent: 0.8 * size, descent: 0.2 * size };
};
/** The pieces as one line: each character's advance and its piece's spacing, none after the line's last. */
const measureRuns = (pieces: readonly { text: string; cssFont: string; letterSpacing: number }[]): number => {
  const chars = pieces.flatMap((p) => Array.from(p.text, () => p));
  return chars.reduce((w, p, i) => w + perChar(p.cssFont) + (i === chars.length - 1 ? 0 : p.letterSpacing), 0);
};

const reported: { css: string; text: string; path: string }[] = [];
const native = (extra: Partial<NativeOptions> = {}): NativeOptions => ({
  width: 320, height: 180, measureText, reportFont: (css, text, path) => { reported.push({ css, text, path }); },
  canvases: canvasHandles(null), runEngine: { measureRuns, fontMetrics }, ...extra,
});
const svgOf = (nodes: Node2D[], extra: Partial<NativeOptions> = {}): string =>
  new TextDecoder().decode(buildPacket(nodes, native(extra)).layers[0]?.bytes);
const textNode = (text: string | readonly TextRun[], props: Record<string, unknown> = {}): Node2D =>
  ({ kind: "Text", text, font: { family: "BF A", size: 10 }, ...props });
const code = (c: string, re?: RegExp) => (e: unknown) => (e as { code?: unknown }).code === c && (re === undefined || re.test((e as Error).message));

/** A `<text>` as data: its attributes and its line `<tspan>`s, each with its content (texts and run `<tspan>`s). */
interface TextData {
  readonly attrs: Record<string, string>;
  readonly lines: { x: number; y: number; content: (string | { attrs: Record<string, string>; text: string })[] }[];
}

const unescape = (s: string): string => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const attrsOf = (s: string): Record<string, string> =>
  Object.fromEntries([...s.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1] as string, unescape(m[2] as string)]));

/** The `<text>` of the native backend's SVG document. */
function nativeText(doc: string): TextData {
  const m = /<text([^>]*)>(.*)<\/text>/s.exec(doc);
  assert.ok(m !== null, doc);
  const lines: TextData["lines"] = [];
  // A line `<tspan x y>` holds texts and `<tspan …>text</tspan>`s (no deeper nesting).
  for (const l of (m[2] ?? "").matchAll(/<tspan x="([^"]*)" y="([^"]*)">((?:[^<]|<tspan[^>]*>[^<]*<\/tspan>)*)<\/tspan>/g)) {
    const content: TextData["lines"][number]["content"] = [];
    for (const c of (l[3] ?? "").matchAll(/<tspan([^>]*)>([^<]*)<\/tspan>|([^<]+)/g))
      content.push(c[3] !== undefined ? unescape(c[3]) : { attrs: attrsOf(c[1] ?? ""), text: unescape(c[2] ?? "") });
    lines.push({ x: Number(l[1]), y: Number(l[2]), content });
  }
  return { attrs: attrsOf(m[1] ?? ""), lines };
}

/** The `<text>` the DOM backend writes for the same model. */
function domText(nodes: Node2D[], extra: Partial<MountDomOptions> = {}): TextData {
  const c = container();
  mountDom(nodes, c, { width: 320, height: 180, measureText, measureRuns, fontMetrics, ...extra });
  const leaf = find(c.childNodes[0] as FakeNode, "Text")[0] as FakeNode;
  const text = (function seek(n: FakeNode): FakeNode | undefined {
    if (n.localName === "text") return n;
    for (const k of n.childNodes) {
      const f = seek(k);
      if (f !== undefined) return f;
    }
    return undefined;
  })(leaf);
  assert.ok(text !== undefined);
  const attrs = (n: FakeNode): Record<string, string> => Object.fromEntries(n.getAttributeNames().map((k) => [k, n.getAttribute(k) ?? ""]));
  return {
    attrs: attrs(text),
    lines: text.childNodes.map((l) => ({
      x: Number(l.getAttribute("x")), y: Number(l.getAttribute("y")),
      content: l.childNodes.map((c) => (c.text !== undefined ? c.text : { attrs: attrs(c), text: c.childNodes.map((t) => t.text ?? "").join("") })),
    })),
  };
}

/** Numbers to 6 decimals (the native backend writes them so, the DOM as JavaScript strings). */
const normal = (t: TextData): TextData => {
  const n = (a: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(a).map(([k, v]) => [k, /^-?[\d.]+$/.test(v) ? String(Number(Number(v).toFixed(6))) : v]));
  return { attrs: n(t.attrs), lines: t.lines.map((l) => ({ ...l, content: l.content.map((c) => (typeof c === "string" ? c : { ...c, attrs: n(c.attrs) })) })) };
};

/** The lines' texts and baselines (or centers) of a `<text>`. */
const linesOf = (t: TextData): [string, number][] =>
  t.lines.map((l) => [l.content.map((c) => (typeof c === "string" ? c : c.text)).join(""), l.y]);

void test("a Text of runs in its own font draws the bytes of its string; a run of another color is a <tspan fill>", () => {
  const plain = svgOf([textNode("ab cd\nef")]);
  assert.equal(svgOf([textNode([{ text: "ab " }, { text: "cd\ne" }, { text: "" }, { text: "f" }])]), plain);
  // A run that only restates the Text's font and color is the Text's.
  assert.equal(svgOf([textNode([{ text: "ab cd\nef", font: { family: "BF A", size: 10 }, color: "black" }])]), plain);
  const t = nativeText(svgOf([textNode([{ text: "ab " }, { text: "cd", color: "red" }, { text: "\nef" }])]));
  assert.equal(t.attrs["dominant-baseline"], "central");
  assert.deepEqual(t.lines[0]?.content, ["ab ", { attrs: { fill: "rgb(255,0,0)" }, text: "cd" }]);
  assert.deepEqual(t.lines[1]?.content, ["ef"]);
  // A run with a translucent color over an opaque Text, and an opaque one over a translucent Text.
  const translucent = nativeText(svgOf([textNode([{ text: "a", color: "rgba(0,0,255,0.5)" }])]));
  assert.deepEqual(translucent.lines[0]?.content, [{ attrs: { fill: "rgb(0,0,255)", "fill-opacity": "0.5" }, text: "a" }]);
  const over = nativeText(svgOf([textNode([{ text: "a", color: "blue" }], { color: "rgba(0,0,0,0.5)" })]));
  assert.deepEqual(over.lines[0]?.content, [{ attrs: { fill: "rgb(0,0,255)", "fill-opacity": "1" }, text: "a" }]);
});

void test("line breaking across runs: one text broken by the rule, a word across a run boundary stays whole, each line measured across its runs", () => {
  // "aaa " in 10 px (5 px a character) = 20; "bb" in 20 px = 20; "b ccc" in 10 px. "aaa bbb" = 15 + 5 + 20 + 5 = 45 > 40.
  const runs: TextRun[] = [{ text: "aaa " }, { text: "bb", font: { size: 20 } }, { text: "b ccc" }];
  const t = nativeText(svgOf([textNode(runs, { wrap: 40 })]));
  assert.deepEqual(t.lines.map((l) => l.content), [
    ["aaa"],
    [{ attrs: { "font-size": "20" }, text: "bb" }, "b"],
    ["ccc"],
  ]);
});

void test("line breaking: a line with letter spacing is measured as drawn, by the backend's engine, for strings and runs alike", () => {
  const font = (letterSpacing: number, size = 10) => resolveFont({ family: "BF A", size, letterSpacing }, (what) => { throw new Error(what); });
  const engine = { measureRuns, fontMetrics };
  // Runs in one font and spacing: one text, measured with the spacing by `measureText` (5 + 5 + 5 + 2 × 2 = 19).
  const same = [{ text: "a ", font: font(2), color: null, start: 0 }, { text: "a", font: font(2), color: null, start: 2 }];
  assert.equal(runsWidth(same, [{ run: 0, text: "a " }, { run: 1, text: "a" }], measureText, engine), 19);
  // Another spacing or font: the engine's layout of the pieces, each with its spacing (5 + 10 + 5 + 10 + 10).
  const mixed = [{ text: "ab", font: font(10), color: null, start: 0 }, { text: "c", font: font(1, 20), color: null, start: 2 }];
  assert.equal(runsWidth(mixed, [{ run: 0, text: "ab" }, { run: 1, text: "c" }], measureText, engine), 5 + 10 + 5 + 10 + 10);
  // Wrapping at the drawn width: "a a" with 5 px spacing is 15 + 10 = 25 px drawn (no spacing after the last "a"), so
  // `wrap: 25` keeps one line, as a string and as runs in one font; `wrap: 24.9` breaks.
  for (const text of ["a a", [{ text: "a " }, { text: "a", color: "red" }]] as const) {
    const at = (wrap: number) => nativeText(svgOf([textNode(text, { font: { family: "BF A", size: 10, letterSpacing: 5 }, wrap })])).lines.length;
    assert.equal(at(25), 1, JSON.stringify(text));
    assert.equal(at(24.9), 2, JSON.stringify(text));
  }
  // Runs in two spacings: 5 + 5 + 5 + 1 + 5 = 21 (the second run's spacing after the space, none after the last).
  const runs: TextRun[] = [{ text: "a" }, { text: " a", font: { letterSpacing: 1 } }];
  const at = (wrap: number) => nativeText(svgOf([textNode(runs, { font: { family: "BF A", size: 10, letterSpacing: 5 }, wrap })])).lines.length;
  assert.equal(at(21), 1);
  assert.equal(at(20.9), 2);
});

void test("runs in several fonts share each line's alphabetic baseline; the line box holds the Text's font as a strut and each run's box", () => {
  // The Text: 10 px "BF A", line height 12 (1.2 × 10): ascent 8, descent 2, half-leading 1: 9 above, 3 below.
  // The 20 px run: line height 24 (its own size × 1.2: the Text sets no line height): 16 + 2 above, 4 + 2 below.
  const runs: TextRun[] = [{ text: "aaa " }, { text: "bb", font: { size: 20 } }, { text: "b ccc" }];
  const t = nativeText(svgOf([textNode(runs, { wrap: 40 })]));
  assert.equal(t.attrs["dominant-baseline"], undefined);
  // Line boxes: [0, 12), [12, 36), [36, 48); baselines 0 + 9, 12 + 18, 36 + 9. The first line's baseline is the one the
  // centred line of one font has: center 6 + (8 − 2) / 2.
  assert.deepEqual(linesOf(t), [["aaa", 9], ["bbb", 30], ["ccc", 45]]);
  // A run in another family, taller than the strut, and an explicit line height on the Text that the run inherits.
  const tall = nativeText(svgOf([textNode([{ text: "a " }, { text: "t", font: { family: "BF T" } }], { font: { family: "BF A", size: 10, lineHeight: 10 } })]));
  // Strut: (10 − 10) / 2 = 0 leading: 8 above, 2 below. "BF T" 10 px, line height 10: 9.5 + 3.5 = 13, half-leading −1.5: 8 above, 2 below.
  assert.deepEqual(linesOf(tall), [["a t", 8]]);
  assert.deepEqual(tall.lines[0]?.content, ["a ", { attrs: { "font-family": "BF T" }, text: "t" }]);
  // Each run's font is reported with the Text's element path.
  reported.length = 0;
  svgOf([textNode([{ text: "a " }, { text: "t", font: { family: "BF T", weight: 700 } }])]);
  assert.deepEqual(reported, [{ css: "normal 400 10px BF A", text: "a ", path: "Text[0]" }, { css: "normal 700 10px BF T", text: "t", path: "Text[0]" }]);
});

void test("the DOM backend writes the native backend's <text> for runs (one font and several)", () => {
  for (const nodes of [
    [textNode([{ text: "ab " }, { text: "cd", color: "red" }, { text: "\nef" }])],
    [textNode([{ text: "aaa " }, { text: "bb", font: { size: 20, style: "italic" } }, { text: "b ccc", color: "#0f08" }], { wrap: 40, align: "center" })],
    [textNode([{ text: "a " }, { text: "t", font: { family: "BF T", letterSpacing: 2 } }], { font: { family: "BF A", size: 10, letterSpacing: 1 } })],
  ]) assert.deepEqual(normal(domText(nodes)), normal(nativeText(svgOf(nodes))));
});

void test("what a run may not be (code 1 with the element path); runs in several fonts without the backend's run engine (code 2)", () => {
  const refused: [unknown, RegExp][] = [
    [[5], /^<Text> text\[0\] 5 \(a run is \{ text, font\?, color\? \}\) is not valid, at Text\[0\]$/],
    [[{ text: 1 }], /text\[0\]\.text 1 is not valid/],
    [[{ text: "a" }, { text: "b", shadow: { blur: 1, color: "red" } }], /text\[1\] key "shadow" \(a run takes text, font and color\)/],
    [[{ text: "a", font: { size: -1 } }], /text\[0\]\.font\.size -1 is not valid/],
    [[{ text: "a", font: "bold" }], /text\[0\]\.font "bold" is not valid/],
    [[{ text: "a", color: "nope" }], /text\[0\]\.color/],
    [{ text: "a" }, /text=\{\[object Object\]\}/],
  ];
  for (const [text, re] of refused) {
    assert.throws(() => svgOf([{ kind: "Text", text } as unknown as Node2D]), code("OX_SCENE", re), String(re));
    assert.throws(() => mountDom([{ kind: "Text", text } as unknown as Node2D], container(), { width: 320, height: 180, measureText }), code("OX_SCENE", re), `DOM ${String(re)}`);
  }
  const several = [textNode([{ text: "a" }, { text: "b", font: { size: 20 } }])];
  const without: NativeOptions = { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) };
  assert.throws(() => buildPacket(several, without), code("OX_USAGE", /runs in more than one font need the backend's run engine/));
  // One font needs no run engine.
  assert.doesNotThrow(() => buildPacket([textNode([{ text: "a" }, { text: "b", color: "red" }])], without));
});

void test("line breaking: the DOM backend measures a letter-spaced line through the browser canvas's letterSpacing; a canvas without it is code 2", () => {
  // A browser canvas of Oxtrope's own: 5 px a character per 10 px of size, its letterSpacing after every character
  // (a rule of the browser's, which the DOM backend takes as it draws the <text>'s letter-spacing).
  const seen: string[] = [];
  const canvas = (withSpacing: boolean): Canvas2d => {
    const ctx: Canvas2d = {
      font: "",
      measureText(text: string) {
        const spacing = withSpacing ? Number.parseFloat(ctx.letterSpacing ?? "0") : 0;
        seen.push(`${ctx.font}|${ctx.letterSpacing ?? "-"}|${text}`);
        return { width: Array.from(text).length * (perChar(ctx.font) + spacing) };
      },
    };
    if (withSpacing) ctx.letterSpacing = "0px";
    return ctx;
  };
  const browser = { measureText: undefined, measureRuns: undefined } as unknown as Partial<MountDomOptions>;
  setMeasureContext(canvas(true));
  try {
    // "a a" at 10 px with 5 px spacing: 3 × (5 + 5) = 30 px in this canvas, so `wrap: 30` keeps one line, 29.9 breaks.
    for (const text of ["a a", [{ text: "a " }, { text: "a", color: "red" }]] as const) {
      const at = (wrap: number) => domText([textNode(text, { font: { family: "BF A", size: 10, letterSpacing: 5 }, wrap })], browser).lines.length;
      assert.equal(at(30), 1, JSON.stringify(text));
      assert.equal(at(29.9), 2, JSON.stringify(text));
    }
    assert.ok(seen.includes("normal 400 10px BF A|5px|a a"), seen.join("\n"));
    // Runs in two spacings: each piece through the canvas with its own (10 + 2 × 6 = 22).
    const runs: TextRun[] = [{ text: "a" }, { text: " a", font: { letterSpacing: 1 } }];
    const at = (wrap: number) => domText([textNode(runs, { font: { family: "BF A", size: 10, letterSpacing: 5 }, wrap })], browser).lines.length;
    assert.equal(at(22), 1);
    assert.equal(at(21.9), 2);
    // A canvas without letterSpacing measures unspaced text, and refuses a letter-spaced line.
    setMeasureContext(canvas(false));
    assert.equal(domText([textNode("a a", { wrap: 15 })], browser).lines.length, 1);
    assert.throws(() => domText([textNode("a a", { font: { family: "BF A", size: 10, letterSpacing: 5 } })], browser), code("OX_USAGE", /needs canvas letterSpacing/));
  } finally {
    setMeasureContext(null);
  }
});

// ---- The glyph and cluster query ----

/** One glyph per character, its advance the fake width; letter spacing after each cluster but the last. */
function textLine(runs: readonly LineRun[]): ShapedLine {
  const clusters: { start: number; end: number; x: number; advance: number; rtl: boolean; glyphs: { id: number; x: number; y: number }[] }[] = [];
  let x = 0;
  let at = 0;
  for (const r of runs) {
    for (const ch of r.text) {
      const advance = measureText(ch, r.cssFont) + r.letterSpacing;
      clusters.push({ start: at, end: at + ch.length, x, advance, rtl: false, glyphs: [{ id: ch.codePointAt(0) ?? 0, x, y: -1 }] });
      x += advance;
      at += ch.length;
    }
  }
  const last = clusters[clusters.length - 1];
  if (last !== undefined) last.advance -= runs[runs.length - 1]?.letterSpacing ?? 0;
  return { width: last === undefined ? 0 : last.x + last.advance, clusters };
}

void test("queryText places each cluster and glyph where the Text draws it (box px, offsets in the joined runs)", () => {
  const query = textQuery({ measure: measureText, runs: { measureRuns, fontMetrics }, textLine });
  // One font, centred in a 100 px box: lines "ab" (10 px) and "c" after a soft break and a newline.
  const one = query({ text: "ab  \nc", font: { family: "BF A", size: 10 }, align: "center" }, 100);
  // Central baseline: center 6 + (ascent 8 − descent 2) / 2 = 9; the next line 12 lower.
  assert.deepEqual(one.lines, [
    { start: 0, end: 2, top: 0, height: 12, baseline: 9, x: 45, width: 10 },
    { start: 5, end: 6, top: 12, height: 12, baseline: 21, x: 47.5, width: 5 },
  ]);
  assert.deepEqual(one.clusters.map((c) => [c.start, c.end, c.line, c.run, c.x, c.y, c.width]), [
    [0, 1, 0, 0, 45, 9, 5], [1, 2, 0, 0, 50, 9, 5], [5, 6, 1, 0, 47.5, 21, 5],
  ]);
  assert.deepEqual(one.clusters[1]?.glyphs, [{ id: 0x62, x: 50, y: 8 }]);
  // Runs in two fonts, wrapped: offsets run across the runs and lines; each cluster names its run.
  const runs: TextRun[] = [{ text: "aaa " }, { text: "bb", font: { size: 20 } }, { text: "b ccc" }];
  const q = query({ text: runs, font: { family: "BF A", size: 10 }, wrap: 40 });
  assert.deepEqual(q.lines.map((l) => [l.start, l.end, l.baseline, l.width]), [[0, 3, 9, 15], [4, 7, 30, 25], [8, 11, 45, 15]]);
  assert.deepEqual(q.clusters.filter((c) => c.line === 1).map((c) => [c.start, c.run, c.x, c.width]), [[4, 1, 0, 10], [5, 1, 10, 10], [6, 2, 20, 5]]);
  // Letter spacing as drawn: after each cluster but the line's last; right alignment by the drawn width.
  const spaced = query({ text: "ab", font: { family: "BF A", size: 10, letterSpacing: 2 }, align: "right" }, 50);
  assert.deepEqual(spaced.clusters.map((c) => [c.x, c.width]), [[38, 7], [45, 5]]);
  // An empty text has no lines.
  assert.deepEqual(query({ text: [] }), { lines: [], clusters: [] });
});

void test("queryText without the native text engine (the DOM backend) is code 2, a capability limit; its props are the Text's (code 1)", () => {
  const dom = textQuery({ measure: measureText, runs: { measureRuns, fontMetrics } });
  assert.throws(() => dom({ text: "a" }), code("OX_USAGE", /queryText needs the native text engine/));
  const query = textQuery({ measure: measureText, runs: { measureRuns, fontMetrics }, textLine });
  assert.throws(() => query({ text: [{ text: "a", font: { weight: 0 } }] }), code("OX_SCENE", /^<Text> text\[0\]\.font\.weight 0 is not valid, at queryText$/));
});
