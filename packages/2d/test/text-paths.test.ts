// Variation axes of a `Text` font and text as outline paths in both backends, against a fake text engine:
// `FontSpec.variations` checked (code 1), written on the `<text>` and a run's `<tspan>` as `font-variation-settings`,
// passed to every measure; the DOM backend refuses it and `textPaths` (code 2, capability limits). The rasterizer's own
// axes and paths are tested against the font tables in crates/oxtrope-compositor/src/fonts/paths_tests.rs and, drawn, by
// the `TextPaths` and `TextAxes` engine test scenes (packages/cli/test/still.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPacket, canvasHandles, mountDom, textPathsOf, type FontMetrics, type Node2D, type RunPiece, type ShapedPathSpan,
  type SvgElement,
} from "../src/index.ts";
import { container } from "./fake-dom.ts";

/** 10 px per character per 10 px of size; `'wdth' W` scales it by W / 100 (the fake engine's own axis). */
const width = (s: string, css: string, variations = ""): number => {
  const size = Number(/(\d+(?:\.\d+)?)px/.exec(css)?.[1]);
  const w = /'wdth' ([\d.]+)/.exec(variations);
  return Array.from(s).length * size * (w === null ? 1 : Number(w[1]) / 100);
};
const measured: { text: string; variations: string | undefined }[] = [];
const measureText = (s: string, css: string, letterSpacing = 0, variations?: string): number => {
  assert.equal(letterSpacing, 0);
  measured.push({ text: s, variations });
  return width(s, css, variations);
};
const metrics: string[] = [];
const fontMetrics = (_css: string, variations?: string): FontMetrics => {
  metrics.push(variations ?? "");
  return { ascent: 8, descent: 2 };
};
const runPieces: RunPiece[][] = [];
const measureRuns = (pieces: readonly RunPiece[]): number => {
  runPieces.push([...pieces]);
  return pieces.reduce((w, p) => w + width(p.text, p.cssFont, p.variations), 0);
};
const svgOf = (nodes: Node2D[]): string =>
  new TextDecoder().decode(buildPacket(nodes, {
    width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null), runEngine: { measureRuns, fontMetrics },
  }).layers[0]?.bytes);
const code = (c: string, re?: RegExp) => (e: unknown) => (e as { code?: unknown }).code === c && (re === undefined || re.test((e as Error).message));
const text = (props: Record<string, unknown>): Node2D => ({ kind: "Text", text: "ab", font: { family: "BF A", size: 10 }, ...props });

void test("font.variations is written on the <text> as font-variation-settings, sorted by tag, and measured with it", () => {
  measured.length = 0;
  const doc = svgOf([text({ font: { family: "BF A", size: 10, variations: { wdth: 150, GRAD: -0.5, "XO  ": 2 } }, align: "center", wrap: 100 })]);
  assert.match(doc, /<text [^>]*font-variation-settings="'GRAD' -0\.5, 'XO {2}' 2, 'wdth' 150"/);
  assert.ok(measured.length > 0 && measured.every((m) => m.variations === "'GRAD' -0.5, 'XO  ' 2, 'wdth' 150"), JSON.stringify(measured));
  // Centred in 100 px at the measured width: "ab" is 2 × 10 × 1.5 = 30 px (the anchor is the middle).
  assert.match(doc, /<tspan x="50" y="6">ab<\/tspan>/);
  // `slnt` is an axis like the others: it overrides the instance font.style picks (the rasterizer's).
  assert.match(svgOf([text({ font: { family: "BF A", size: 10, style: "italic", variations: { slnt: -5 } } })]), /font-style="italic" [^>]*font-variation-settings="'slnt' -5"/);
  // No variations: no attribute, and the measure gets none.
  measured.length = 0;
  assert.doesNotMatch(svgOf([text({})]), /font-variation-settings/);
  assert.ok(measured.every((m) => m.variations === undefined));
});

void test("a run's variations replace the Text's; the line is measured across its runs with each run's axes", () => {
  runPieces.length = 0;
  metrics.length = 0;
  const doc = svgOf([text({
    text: [{ text: "a" }, { text: "b", font: { variations: { wdth: 50 } } }, { text: "c", font: { variations: {} } }],
    font: { family: "BF A", size: 10, variations: { TALL: 100 } },
  })]);
  assert.match(doc, /<text [^>]*font-variation-settings="'TALL' 100"/);
  assert.match(doc, /<tspan font-variation-settings="'wdth' 50">b<\/tspan><tspan font-variation-settings="normal">c<\/tspan>/);
  assert.deepEqual(runPieces.at(-1)?.map((p) => p.variations), ["'TALL' 100", "'wdth' 50", ""]);
  // The line box of runs in several fonts reads each font's metrics at its own axes.
  assert.deepEqual([...new Set(metrics)].sort(), ["", "'TALL' 100", "'wdth' 50"]);
});

void test("what font.variations may not be (code 1): a bad tag, an axis another prop sets, a value that is not a finite number", () => {
  for (const [variations, re] of [
    [[1], /font\.variations \[1\]/],
    ["wdth", /font\.variations "wdth"/],
    [{ wd: 1 }, /key "wd"/],
    [{ "1abc": 1 }, /key "1abc"/],
    [{ "a b ": 1 }, /key "a b "/],
    [{ wght: 700 }, /key "wght" \(set by font\.weight\)/],
    [{ ital: 1 }, /key "ital" \(set by font\.style\)/],
    [{ wdth: 3.5e38 }, /font\.variations\.wdth 3\.5e\+38/],
    [{ wdth: -3.5e38 }, /font\.variations\.wdth -3\.5e\+38/],
    [{ wdth: Number.NaN }, /font\.variations\.wdth NaN/],
    [{ wdth: "80" }, /font\.variations\.wdth 80/],
  ] as const)
    assert.throws(() => svgOf([text({ font: { family: "BF A", variations } })]), code("OX_SCENE", re), JSON.stringify(variations));
});

void test("the DOM backend refuses font.variations (code 2, a capability limit: its canvas measures no axes)", () => {
  const c = container();
  assert.throws(
    () => { mountDom([text({ text: [{ text: "a", font: { variations: { wdth: 80 } } }] })], c, { width: 320, height: 180, measureText, measureRuns, fontMetrics }); },
    code("OX_USAGE", /font\.variations in the DOM backend/),
  );
});

void test("textPaths turns the Text's <text> into one <path> per span of the engine, the shadow a filter around them", () => {
  const docs: string[] = [];
  const spans: ShapedPathSpan[] = [
    { fill: "#102030", opacity: 1, glyphs: [{ id: 2, d: "M0 0 L1 0 Z", start: 0, end: 1, x: 0.5, y: 6 }, { id: 3, d: "M2 0 L3 0 Z", start: 1, end: 2, x: 10.5, y: 6 }] },
    { fill: "#ff0000", opacity: 0.5, glyphs: [] },
    { fill: "#ff0000", opacity: 0.5, glyphs: [{ id: 4, d: "M4 0 L5 0 Z", start: 1, end: 2, x: 10.5, y: 6 }] },
  ];
  const textPaths = textPathsOf({ measure: measureText, runs: { measureRuns, fontMetrics }, textPaths: (svg) => { docs.push(svg); return { spans }; } });
  const plain = textPaths({ text: "ab", font: { family: "BF A", size: 10, variations: { wdth: 80 } }, color: "#102030" }, 50);
  // The engine gets the <text> the native backend draws, alone in a document.
  assert.equal(docs[0], `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">${/<text.*<\/text>/s.exec(svgOf([text({ font: { family: "BF A", size: 10, variations: { wdth: 80 } }, color: "#102030" })]))?.[0] ?? ""}</svg>`);
  const paths: SvgElement[] = [
    { type: "path", attributes: { d: "M0 0 L1 0 Z M2 0 L3 0 Z", fill: "#102030" } },
    { type: "path", attributes: { d: "M4 0 L5 0 Z", fill: "#ff0000", fillOpacity: 0.5 } },
  ];
  assert.deepEqual(plain.elements, paths);
  assert.deepEqual(plain.glyphs.map((g) => [g.id, g.d, g.fill, g.opacity, g.start, g.end, g.x, g.y]), [
    [2, "M0 0 L1 0 Z", "#102030", 1, 0, 1, 0.5, 6], [3, "M2 0 L3 0 Z", "#102030", 1, 1, 2, 10.5, 6], [4, "M4 0 L5 0 Z", "#ff0000", 0.5, 1, 2, 10.5, 6],
  ]);
  // The bounds: the Text's padded box ("ab" 16 px wide at wdth 80, one 12 px line, padded by the font size).
  assert.deepEqual(plain.bounds, { x: -10, y: -10, width: 36, height: 32 });
  // A document a line: the engine's ranges are in the line, the glyphs' in the text.
  docs.length = 0;
  const two = textPaths({ text: "ab\ncd", font: { family: "BF A", size: 10 } }, 50);
  assert.equal(docs.length, 2);
  const [first = "", second = ""] = docs;
  assert.match(first, /<text [^>]*><tspan x="0" y="6">ab<\/tspan><\/text>/);
  assert.match(second, /<text [^>]*><tspan x="0" y="18">cd<\/tspan><\/text>/);
  assert.deepEqual(two.glyphs.map((g) => [g.start, g.end]), [[0, 1], [1, 2], [1, 2], [3, 4], [4, 5], [4, 5]]);
  assert.equal(two.elements.length, 4);
  const shadowed = textPaths({ text: "ab", font: { family: "BF A", size: 10 }, shadow: { blur: 4, color: "#000000" } }, 50, "s1");
  assert.deepEqual(shadowed.elements[1], { type: "g", attributes: { filter: "url(#s1)" }, children: paths });
  const filter = (shadowed.elements[0]?.children?.[0] ?? {}) as SvgElement;
  assert.equal(filter.attributes?.id, "s1");
  assert.equal((filter.children?.[0] as SvgElement).attributes?.stdDeviation, "2");
  // The default id is the same for the same Text and shadow; a shadow that differs only in its blur has its own.
  const id = (e: SvgElement): unknown => (e.children?.[0] as SvgElement).attributes?.id;
  const shadowedBy = (blur: number) => textPaths({ text: "ab", font: { family: "BF A", size: 10 }, shadow: { blur, color: "#000000" } }, 50).elements[0] as SvgElement;
  const [a, b, c] = [shadowedBy(4), shadowedBy(4), shadowedBy(6)];
  assert.match(String(id(a)), /^text-shadow-[0-9a-z]+$/);
  assert.equal(id(a), id(b));
  assert.notEqual(id(a), id(c));
  // Nothing to draw: no elements.
  assert.deepEqual(textPaths({ text: "" }, 0), { elements: [], glyphs: [], bounds: { x: 0, y: 0, width: 0, height: 0 } });
});

void test("textPaths without the native text engine (the DOM backend) is code 2; its props are the Text's (code 1)", () => {
  const dom = textPathsOf({ measure: measureText, runs: { measureRuns, fontMetrics } });
  assert.throws(() => dom({ text: "ab" }, 0), code("OX_USAGE", /textPaths needs the native text engine/));
  const native = textPathsOf({ measure: measureText, runs: { measureRuns, fontMetrics }, textPaths: () => ({ spans: [] }) });
  assert.throws(() => native({ text: "ab", font: { variations: { wght: 1 } } }, 0), code("OX_SCENE", /textPaths/));
  // The box width is required: a finite number of px.
  for (const w of [undefined, Number.NaN, Infinity, "10"])
    assert.throws(() => (native as (p: unknown, w: unknown) => unknown)({ text: "ab" }, w), code("OX_SCENE", /textPaths: boxWidth=/), String(w));
});
