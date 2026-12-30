// What the native backend writes for the children of an `Svg`: the markup and the refusals as literal text, the frame's
// checks with their element paths, and the number, color and escape forms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, canvasHandles, parseColor, type NativeOptions, type SvgChild, type SvgElement } from "../src/index.ts";
import { fmt } from "../src/matrix.ts";
import { checkUseCycles, escape } from "../src/svg.ts";

const options: NativeOptions = {
  width: 320, height: 180, measureText: (s) => s.length * 10, reportFont: () => undefined, canvases: canvasHandles(null),
  assetHref: (a) => (a.includes("bad") ? null : a.replace("./", "")),
};

/** The markup between the tags of one `Svg`, or its refusal as `code: message`. */
function written(...children: readonly unknown[]): string {
  try {
    const p = buildPacket([{ kind: "Svg", children: children as SvgChild[] }], options);
    return /^<svg [^>]*><g [^>]*><svg [^>]*>(.*)<\/svg><\/g><\/svg>$/s.exec(new TextDecoder().decode(p.layers[0]?.bytes))?.[1] ?? "no document";
  } catch (e) {
    return `${String((e as { code?: unknown }).code)}: ${(e as Error).message}`;
  }
}

const el = (type: string, attributes: Record<string, unknown> = {}, ...children: unknown[]): SvgElement =>
  ({ type, attributes, children: children as SvgChild[] });

/** Each case's children and what is written for them. */
const CASES: readonly (readonly [name: string, children: readonly unknown[], expected: string])[] = [
  ["numbers", [el("rect", { x: -0, y: 1e21, width: 1e-7, height: 0.1, rx: "2" })],
    "<rect x=\"0\" y=\"1e+21\" width=\"1e-7\" height=\"0.1\" rx=\"2\"/>"],
  ["NaN", [el("rect", { width: NaN })],
    "OX_SCENE: SVG attribute width={NaN} is not a finite number, at Svg[0] > rect[0]"],
  ["Infinity", [el("g", {}, el("rect", { width: Infinity }))],
    "OX_SCENE: SVG attribute width={Infinity} is not a finite number, at Svg[0] > g[0] > rect[0]"],
  ["booleans", [el("rect", { focusable: true, visible: false })],
    "<rect focusable=\"true\" visible=\"false\"/>"],
  ["not written", [el("rect", { fill: null, stroke: undefined, onClick: () => undefined, style: undefined, x: 1 })],
    "<rect x=\"1\"/>"],
  ["arrays", [el("polygon", { points: [0, 1, "2 3", true], strokeDasharray: [] })],
    "<polygon points=\"0,1,2 3,true\" stroke-dasharray=\"\"/>"],
  ["an object", [el("rect", { transform: { x: 1 } })],
    "OX_SCENE: SVG attribute transform is an object, not a value, at Svg[0] > rect[0]"],
  ["no attributes, no children", [{ type: "g" }],
    "<g/>"],
  ["names", [el("g", { className: "c", strokeWidth: 2, viewBox: "0 0 1 1", xmlSpace: "preserve", xmlnsXlink: "u", "data-aB": 1, "stroke-width": 3 })],
    "<g class=\"c\" stroke-width=\"2\" viewBox=\"0 0 1 1\" xml:space=\"preserve\" xmlns:xlink=\"u\" data-a-b=\"1\" stroke-width=\"3\"/>"],
  ["xlinkHref", [el("use", { xlinkHref: "#none" })],
    "<use xlink:href=\"#none\"/>"],
  ["escapes", [el("text", { "data-t": "&<>\"'\t\n\r\u0001\ufffe\uffffé\u{1F600}" }, "&<>\"'\t\n\r\u0001\ufffe\uffffé\u{1F600}")],
    "<text data-t=\"&amp;&lt;&gt;&quot;'&#9;&#10;&#13;é😀\">&amp;&lt;&gt;&quot;'&#9;&#10;&#13;é😀</text>"],
  ["text children", [el("text", {}, "a", 1, -0, 1.5, ""), "loose"],
    "<text>a101.5</text>loose"],
  ["an empty text", [el("text", {}, "")],
    "<text/>"],
  ["a numeric id", [el("g", { id: 5 }, el("rect", { width: NaN }))],
    "OX_SCENE: SVG attribute width={NaN} is not a finite number, at Svg[0] > g[0] > rect[0]"],
  ["an empty id", [el("g", { id: "" }, el("rect", { width: NaN }))],
    "OX_SCENE: SVG attribute width={NaN} is not a finite number, at Svg[0] > g[0] > rect[0]"],
  ["an id in the path", [el("g", { id: "a" }, el("rect", { width: NaN }))],
    "OX_SCENE: SVG attribute width={NaN} is not a finite number, at Svg[0] > g#a > rect[0]"],
  ["empty ids twice", [el("g", { id: "" }), el("g", { id: "" })],
    "OX_SCENE: SVG id \"\" appears twice in one frame (first at Svg[0] > g[0]), at Svg[0] > g[1]"],
  ["an own id", [el("g", { id: "bf2d-1" })],
    "OX_SCENE: SVG id \"bf2d-1\": the prefix bf2d- is the engine's own, at Svg[0] > g#bf2d-1"],
  ["numbering across types", [el("g"), el("path"), el("g", { width: NaN })],
    "OX_SCENE: SVG attribute width={NaN} is not a finite number, at Svg[0] > g[1]"],
  ["numbering across texts", [el("g"), "t", el("g"), 7, el("path"), el("g"), el("path", { width: NaN })],
    "OX_SCENE: SVG attribute width={NaN} is not a finite number, at Svg[0] > path[1]"],
  ["numbering with ids", [el("g", { id: "a" }), el("g", {}, el("g"), el("a", { width: NaN }))],
    "OX_SCENE: SVG attribute width={NaN} is not a finite number, at Svg[0] > g[1] > a[0]"],
  ["the empty type", [el("")],
    "OX_SCENE: SVG element name \"\" is not an XML name, at Svg[0] > [0]"],
  ["a reference in title", [el("title", {}, el("use", { href: "#bf2d-0", fill: "url(#bf2d-0)" })), el("desc", { fill: "url(#bf2d-0)" })],
    "<title><use href=\"#bf2d-0\" fill=\"url(#bf2d-0)\"/></title><desc fill=\"url(#bf2d-0)\"/>"],
  ["a reference in an href", [el("use", { href: " #bf2d-0 " })],
    "OX_SCENE: <use> href \" #bf2d-0 \" refers to an element outside its own <Svg>; a #id reference stays within its <Svg>, at Svg[0] > use[0]"],
  ["a reference in xlink:href", [el("g", {}, el("textPath", { xlinkHref: "#bf2d-0" }))],
    "OX_SCENE: <textPath> xlink:href \"#bf2d-0\" refers to an element outside its own <Svg>; a #id reference stays within its <Svg>, at Svg[0] > g[0] > textPath[0]"],
  ["a link", [el("a", { href: "#bf2d-0" })],
    "<a href=\"#bf2d-0\"/>"],
  ["a reference in clipPath", [el("rect"), el("rect", { clipPath: "URL( '#bf2d-0' )" })],
    "OX_SCENE: <rect> clip-path \"URL( '#bf2d-0' )\" refers to an element outside its own <Svg>; a #id reference stays within its <Svg>, at Svg[0] > rect[1]"],
  ["a reference in an array", [el("rect", { fill: ["url(#bf2d-0)", 1] })],
    "OX_SCENE: <rect> fill \"url(#bf2d-0),1\" refers to an element outside its own <Svg>; a #id reference stays within its <Svg>, at Svg[0] > rect[0]"],
  ["a reference in another attribute", [el("rect", { cursor: "url(#bf2d-0)" })],
    "<rect cursor=\"url(#bf2d-0)\"/>"],
  ["colors are no references", [el("rect", { fill: "#bf2d", stroke: "rgb(1, 2, 3)" })],
    "<rect fill=\"#bf2d\" stroke=\"rgb(1, 2, 3)\"/>"],
  ["an unset first name", [el("use", { href: undefined, xlinkHref: "#bf2d-0" })],
    "OX_SCENE: <use> xlink:href \"#bf2d-0\" refers to an element outside its own <Svg>; a #id reference stays within its <Svg>, at Svg[0] > use[0]"],
  ["image addresses", [el("image", { href: "asset://./x.png" }), el("feImage", { xlinkHref: "asset://./y.png" }), el("image", { href: "data:," }), el("a", { href: "asset://./z" })],
    "<image href=\"asset://x.png\"/><feImage xlink:href=\"asset://y.png\"/><image href=\"data:,\"/><a href=\"asset://./z\"/>"],
  ["a bad image address", [el("g", {}, el("image", { href: "asset://bad" }))],
    "OX_SCENE: SVG href \"asset://bad\": not a staticFile address (asset://<relPath>), at Svg[0] > g[0] > image[0]"],
  ["style", [el("rect", { style: { fill: "red" } })],
    "OX_SCENE: the style attribute (style prop) is refused: SVG comes only from element attributes of the model; write SVG attributes instead, at Svg[0] > rect[0]"],
  ["a style element", [el("g", {}, el("style"))],
    "OX_SCENE: <style> is refused: SVG comes only from element attributes of the model, at Svg[0] > g[0] > style[0]"],
  ["dangerouslySetInnerHTML", [el("g", { dangerouslySetInnerHTML: undefined })],
    "OX_SCENE: dangerouslySetInnerHTML in SVG, at Svg[0] > g[0]"],
  ["a bad element name", [el("a b")],
    "OX_SCENE: SVG element name \"a b\" is not an XML name, at Svg[0] > a b[0]"],
  ["a bad attribute name", [el("rect", { "a b": 1 })],
    "OX_SCENE: SVG attribute name \"a b\" is not an XML name, at Svg[0] > rect[0]"],
  ["a bad attribute name, unset", [el("rect", { "a b": null })],
    "<rect/>"],
  ["no child", [el("g", { id: "p" }, null)],
    "OX_SCENE: an SVG child must be an element object ({ type, attributes, children }) or a text, at Svg[0] > g#p > ?"],
  ["the first refusal wins", [el("rect", { x: NaN, style: "s" }), el("style")],
    "OX_SCENE: SVG attribute x={NaN} is not a finite number, at Svg[0] > rect[0]"],
];

void test("the children of an Svg are written, or refused, as this table says", () => {
  for (const [name, children, expected] of CASES) assert.equal(written(...children), expected, name);
});

void test("the frame's checks name both paths of a duplicate id, a reference into another Svg and a use cycle", () => {
  const refusal = (...svgs: SvgChild[][]): string => {
    try {
      buildPacket(svgs.map((children) => ({ kind: "Svg", children })), options);
      return "";
    } catch (e) {
      return `${String((e as { code?: unknown }).code)}: ${(e as Error).message}`;
    }
  };
  const still = el("g", { id: "a" }, el("path", { fill: "url(#a)" }));
  assert.equal(refusal([still], [el("g", { id: "b" })]), "");
  assert.match(refusal([still], [el("g", { id: "a" })]), /^OX_SCENE: SVG id "a" appears twice in one frame \(first at Svg\[0\] > g#a\), at Svg\[1\] > g#a$/);
  assert.match(refusal([el("g", { id: 5 }), el("title", { id: "5" })]), /SVG id "5" appears twice in one frame \(first at Svg\[0\] > g\[0\]\), at Svg\[0\] > title#5$/);
  assert.match(refusal([still], [el("g", { id: "b" }), el("use", { href: "#a" })]), /^OX_SCENE: <use> href "#a" refers to an element outside its own <Svg>.*, at Svg\[1\] > use\[0\]$/);
  assert.match(refusal([el("g", {}, el("path", { fill: "url(#b)" }))], [el("g", { id: "b" })]), /, at Svg\[0\] > g\[0\] > path\[0\]$/);
  const use = el("use", { href: "#t" });
  assert.equal(refusal([el("g", { id: "h" }, use), el("g", { id: "t" })]), "");
  assert.match(refusal([el("g", { id: "h" }, use), el("g", { id: "t" }, el("use", { xlinkHref: "#h" }))]), /^OX_SCENE: <use> href "#t" is in a reference cycle, at Svg\[0\] > g#h > use\[0\]$/);
});

/** `n` elements of `type` in each other, the innermost empty. */
function nested(type: string, n: number): SvgElement {
  let inner = el(type);
  for (let i = 1; i < n; i++) inner = el(type, {}, inner);
  return inner;
}

void test("elements nested over 1024 deep in an Svg are refused, in descriptive content too", () => {
  for (const type of ["g", "title"]) {
    assert.equal(written(nested(type, 1024)), `${`<${type}>`.repeat(1023)}<${type}/>${`</${type}>`.repeat(1023)}`);
    for (const n of [1025, 20_000])
      assert.match(written(nested(type, n)), /^OX_SCENE: SVG elements nest more than 1024 deep, the limit, at Svg\[0\] > .{100,120}…$/);
  }
});

void test("the use cycle check visits each element and each reference once, whatever the uses point at", () => {
  // 40 groups of two uses of the group before (2^40 paths), and 1000 uses of one group of 1000 uses (10^6 pairs).
  const doubling = Array.from({ length: 40 }, (_, i) => el("g", { id: `g${String(i + 1)}` }, el("use", { href: `#g${String(i)}` }), el("use", { href: `#g${String(i)}` })));
  const uses = (href: string): SvgElement[] => Array.from({ length: 1000 }, () => el("use", { href }));
  const cases: SvgElement[][] = [
    [el("g", { id: "g0" }), ...doubling],
    [el("rect", { id: "a" }), el("g", { id: "b" }, ...uses("#a")), ...uses("#b")],
  ];
  for (const roots of cases) {
    const all: SvgElement[] = [];
    const childrenOf = (n: SvgElement): SvgElement[] => (n.children ?? []) as SvgElement[];
    const collect = (n: SvgElement): void => { all.push(n); childrenOf(n).forEach(collect); };
    roots.forEach(collect);
    let read = 0;
    checkUseCycles(all.filter((n) => n.type === "use").map((node) => ({ node, href: "", path: "" })), {
      elements: new Map(all.map((n) => [String(n.attributes?.id), n])),
      isUse: (n) => n.type === "use",
      href: (n) => { read++; return String(n.attributes?.href); },
      children: (n) => { read++; return childrenOf(n); },
    });
    assert.ok(read <= 2 * all.length, `${String(read)} reads of ${String(all.length)} elements`);
  }
});

/** Numbers in [0, 1) from a seed (an LCG on 32 bits). */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

void test("numbers, colors and escapes are written as by the plain rules", () => {
  const plain = (n: number): string => {
    const v = Number(n.toFixed(6));
    return Object.is(v, -0) ? "0" : String(v);
  };
  const r = random(3);
  const numbers = [0, -0, 1, -1, 1e-7, -1e-7, 5e-7, -5e-7, 4.9999999e-7, 1.0000005, 2.5e-6, 0.0000015, -0.0000025, 1e20, 1e21, 1e22, 1.5e15, 8796093.0222075, 123456789.1234565, 1 / 3];
  for (let i = 0; i < 20000; i++) {
    const n = (r() - 0.5) * 10 ** Math.floor(r() * 12 - 4);
    // The number, and one within a hair of a half millionth.
    numbers.push(n, (Math.round(n * 1e6) + 0.5) / 1e6, (Math.round(n * 1e6) + 0.5 + (r() - 0.5) * 0.01) / 1e6);
  }
  for (const n of numbers) assert.equal(fmt(n), plain(n), String(n));
  assert.deepEqual(parseColor("#0A1b2C"), parseColor(" #0a1b2c "));
  assert.deepEqual(parseColor("#0a1b2c"), { r: 10 / 255, g: 27 / 255, b: 44 / 255, a: 1 });
  for (const bad of ["#12345g", "#12 456", "#-12345", "#1234\u0665\u0665"]) assert.equal(parseColor(bad), null, bad);
  assert.equal(escape("a<b>&\"\t\n\r\u0001\ufffe\uffffé\u{1F600}\ud800"), "a&lt;b&gt;&amp;&quot;&#9;&#10;&#13;é\u{1F600}\ud800");
  assert.equal(escape("M0 0L1 1"), "M0 0L1 1");
});
