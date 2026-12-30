// The DOM 2D backend's React mount: `DomBackend` builds the model from its React children in a nested host root and
// draws it with `mountDom`; the primitives are drawn as `div`/`svg`, in the DOM-shaped test host of ./dom-host.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Component, createContext, createElement as h, Suspense, use, useContext, useEffect, useState, type ReactNode } from "react";
import { DomBackend, Group, Rect, Sprite, Stage, Svg, Text, Video, type DomBackendProps, type DomStageProps, type DomVideoProps } from "../src/browser/index.ts";
import {
  buildPacket as lower, canvasHandles, imageRefusal, mountDom, type CanvasSource, type FrameLayer, type NativeOptions, type Node2D,
  type Packet, type SourceSize,
} from "@oxtrope/2d";
import { HOST, Video as PlainVideo } from "../src/primitives.ts";
import { hostToModel, type HostNode } from "../src/host.ts";

/** The native backend over the model of a host tree (`hostToModel`), with the sizes its `Sprite`s carry. */
const buildPacket = (nodes: readonly HostNode[], options: NativeOptions): Packet => {
  const { nodes: model, sizes } = hostToModel(nodes);
  return lower(model, options, (src) => sizes.get(src));
};
import { DATA_URL_IMAGES } from "../../2d/test/data/data-url-images.ts";
import { all, find, mount, render, renderFrames, shown, textOf, type DomNode } from "./dom-host.ts";
import { container as fakeContainer, type FakeNode } from "../../2d/test/fake-dom.ts";

// 10 px per character.
const measureText = (s: string): number => Array.from(s).length * 10;

const dom = (children: ReactNode, extra: Partial<DomBackendProps> = {}): DomNode[] =>
  render(h(DomBackend, { width: 320, height: 180, measureText, loadImage: sizes({}), readImage: pngBytes, cutImage: cuts, ...extra }, children));
const one = (nodes: readonly DomNode[], name: string): DomNode => {
  const found = find(nodes, name);
  assert.equal(found.length, 1, `one ${name}, found ${String(found.length)}`);
  return found[0] as DomNode;
};
const style = (n: DomNode): Record<string, unknown> => (n.props.style ?? {}) as Record<string, unknown>;
/** The backend root (`data-ox-root`) `mountDom` drew under the `DomBackend` of `nodes`. */
const rootOf = (nodes: readonly DomNode[]): DomNode => {
  const roots = all(nodes).filter((n) => n.props["data-ox-root"] !== undefined);
  assert.equal(roots.length, 1, `one backend root, found ${String(roots.length)}`);
  return roots[0] as DomNode;
};
/** An element as written into the DOM: tag, namespace, attributes in order, children (texts as strings). */
interface Written {
  readonly tag: string;
  readonly ns: string | null;
  readonly attrs: [string, string][];
  readonly children: (Written | string)[];
}
const written = (n: DomNode): Written | string =>
  n.localName === "#text" ? String(n.props.text) : { tag: n.localName, ns: n.namespaceURI, attrs: [...n.attrs], children: n.nodes.map(written) };
const code = (c: string, re?: RegExp) => (e: unknown) => (e as { code?: unknown }).code === c && (re === undefined || re.test((e as Error).message));
/** The six numbers of a CSS `matrix(…)`, compared with `expected`. */
const matrix = (css: unknown, expected: readonly number[]): void => {
  const m = /^matrix\((.*)\)$/.exec(String(css))?.[1]?.split(",").map(Number);
  assert.ok(m !== undefined && m.length === 6 && m.every((v, i) => Math.abs(v - (expected[i] ?? NaN)) < 1e-6), `${String(css)} ≉ matrix(${expected.join(",")})`);
};
const close = (a: readonly number[], b: readonly number[], eps = 1e-5): void => {
  assert.ok(a.length === b.length && a.every((v, i) => Math.abs(v - (b[i] ?? NaN)) <= eps), `${JSON.stringify(a)} ≉ ${JSON.stringify(b)}`);
};
/** The end points of the M, L and A commands of a CSS `path("…")`, flattened. */
const pathPoints = (css: unknown): number[] => {
  const d = /^path\("(.*)"\)$/.exec(String(css))?.[1] ?? "";
  const out: number[] = [];
  for (const m of d.matchAll(/([MLA])([^MLAZ]*)/g)) {
    const n = (m[2] ?? "").trim().split(/\s+/).map(Number);
    out.push(...n.slice(-2));
  }
  return out;
};
/** The parameters `rx ry angle large-arc sweep` of each A command of a CSS `path("…")`. */
const arcsOf = (css: unknown): number[][] =>
  [...String(css).matchAll(/A ([^MLAZ]*)/g)].map((m) => (m[1] ?? "").trim().split(/\s+/).map(Number).slice(0, 5));
/** A promise React's `use` reads without suspending (an already settled thenable). */
const settled = <T,>(value: T): Promise<T> => Object.assign(Promise.resolve(value), { status: "fulfilled", value });
/** The signature of a PNG file: what the backend's sniff lets through. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngRead = settled(PNG);
/** A `readImage` whose files are PNGs, already read. */
const pngBytes = (): Promise<Uint8Array> => pngRead;
/** A `cutImage` whose cutouts are already made: the href names the source and the rectangle. */
const cuts = (href: string, x: number, y: number, w: number, h: number, wrap?: boolean): Promise<string> =>
  settled(`${href}#${String(x)},${String(y)},${String(w)},${String(h)}${wrap === true ? ",wrap" : ""}`);
/** The size of a cut `cuts` names (`…#x,y,w,h` and `,wrap`: one px more on each side), as a host cutter makes it. */
const cutSize = (href: string): SourceSize | undefined => {
  const m = /#\d+,\d+,(\d+),(\d+)(,wrap)?$/.exec(href);
  if (m === null) return undefined;
  const pad = m[3] === undefined ? 0 : 2;
  return { width: Number(m[1]) + pad, height: Number(m[2]) + pad };
};
/** A `loadImage` whose images are already loaded: the sizes in `table`, a cut's own size (`cutSize`), 1×1 otherwise. */
const sizes = (table: Record<string, SourceSize>) => (src: string): Promise<SourceSize> => settled(table[src] ?? cutSize(src) ?? { width: 1, height: 1 });

function canvas(width: number, height: number): CanvasSource & { urls: number; width: number; toDataURL(): string } {
  const c = {
    width, height, urls: 0,
    getContext: () => null,
    toDataURL: () => {
      c.urls++;
      return `data:image/png;base64,${String(c.width)}x${String(c.height)}`;
    },
  };
  return c;
}

void test("Group: x, y and transform compose in JS (translate → rotate → scale → skewX about origin, default the box center); a Group adds no stacking context", () => {
  const nodes = dom(h(Group, { x: 10, y: 20, w: 100, h: 50, transform: { rotate: 90 } }, h(Rect, { fill: "red" })));
  const group = one(nodes, "Group");
  assert.deepEqual(style(group), { position: "absolute", left: 0, top: 0 });
  // T(10,20) · T(50,25) · R(90°) · T(−50,−25).
  matrix(style(one(nodes, "Rect")).transform, [0, 1, -1, 0, 85, -5]);
  assert.equal(style(one(nodes, "Rect")).transformOrigin, "0 0");
  // Order: T(5,0) · R(90°) · S(2,1) · skewX(45°) about origin (0,0).
  const order = dom(h(Group, { w: 10, h: 10, transform: { translate: { x: 5 }, rotate: 90, scale: { x: 2, y: 1 }, skewX: 45, origin: { x: 0, y: 0 } } }, h(Rect, { fill: "red" })));
  matrix(style(one(order, "Rect")).transform, [0, 2, -1, 2, 5, 0]);
  // A Rect fills its parent box: the frame at the root, without a transform.
  const root = one(dom(h(Rect, { fill: "red" })), "Rect");
  assert.equal(root.props.width, 320);
  assert.equal(style(root).transform, undefined);
  assert.throws(() => dom(h(Group, { w: -1 })), code("OX_SCENE", /<Group> size -1×180 is negative/));
  assert.throws(() => dom(h(Group, { transform: { rotate: NaN } })), code("OX_SCENE"));
});

void test("Group opacity is isolated (its own stacking context, multiplied once), clamped to 0–1; 0 draws nothing", () => {
  const half = dom(h(Group, { opacity: 0.5 }, h(Rect, { fill: "red" }), h(Rect, { fill: "blue" })));
  assert.equal(style(one(half, "Group")).opacity, 0.5);
  assert.equal(find(half, "Rect").length, 2);
  assert.equal(style(one(dom(h(Group, { opacity: 2 }, h(Rect, { fill: "red" }))), "Group")).opacity, undefined);
  assert.deepEqual(find(dom(h(Group, { opacity: 0 }, h(Rect, { fill: "red" }))), "Rect"), []);
  assert.deepEqual(find(dom(h(Group, { opacity: -1 }, h(Rect, { fill: "red" }))), "Group"), []);
  assert.throws(() => dom(h(Group, { opacity: NaN })), code("OX_SCENE"));
});

void test("Group clip: the box rectangle; in frame px without a transform when the box stays a rectangle (no stacking context), a clip-path wrapper around each leaf otherwise; nested clips intersect", () => {
  const nodes = dom(h(Group, { x: 10, y: 20, w: 100, h: 50, clip: true },
    h(Rect, { fill: "red" }),
    h(Group, { x: 5, y: 5, w: 10, h: 10, clip: true, transform: { scale: 2 } }, h(Rect, { fill: "blue" }))));
  const [outer, inner] = find(nodes, "Group") as [DomNode, DomNode];
  assert.deepEqual(style(outer), { position: "absolute", left: 10, top: 20, width: 100, height: 50, overflow: "hidden" });
  const [red, blue] = find(nodes, "Rect") as [DomNode, DomNode];
  assert.equal(style(red).transform, undefined);
  // The inner box is (10,20)–(30,40) in the frame: 20×20 at the outer clip's origin; its content scaled by 2.
  assert.deepEqual(style(inner), { position: "absolute", left: 0, top: 0, width: 20, height: 20, overflow: "hidden" });
  matrix(style(blue).transform, [2, 0, 0, 2, 0, 0]);
  assert.equal(blue.parentElement, inner);
  const rotated = dom(h(Group, { w: 100, h: 50, clip: true, transform: { rotate: 30 } }, h(Rect, { fill: "red" })));
  const g = one(rotated, "Group");
  assert.deepEqual(style(g), { position: "absolute", left: 0, top: 0 });
  const rotation = [Math.cos(Math.PI / 6), 0.5, -0.5, Math.cos(Math.PI / 6), 19.198730, -21.650635] as const;
  const r = one(rotated, "Rect");
  matrix(style(r).transform, rotation);
  // The wrapper's clip-path is the turned box in the frame's px.
  const wrapper = r.parentElement as DomNode;
  assert.equal(wrapper.props["data-ox-clip"], "true");
  assert.equal(wrapper.parentElement, g);
  const at = (x: number, y: number) => [rotation[0] * x + rotation[2] * y + rotation[4], rotation[1] * x + rotation[3] * y + rotation[5]];
  close(pathPoints(style(wrapper).clipPath), [at(0, 0), at(100, 0), at(100, 50), at(0, 50)].flat());
});

void test("Rect: the stroke inside the box (default width 1), the radius reduced by the inset, a vertical gradient; no paint draws nothing", () => {
  const nodes = dom(h(Group, { w: 40, h: 20 }, h(Rect, { fill: "#ff0000", stroke: "blue", radius: 4 })));
  const svg = one(nodes, "Rect");
  assert.equal(svg.props.width, 40);
  const rect = one(svg.nodes, "rect");
  assert.deepEqual(rect.props, {
    x: 0.5, y: 0.5, width: 39, height: 19, rx: 3.5, ry: 3.5, fill: "rgb(255,0,0)", stroke: "rgb(0,0,255)", strokeWidth: 1,
  });
  const grad = dom(h(Rect, { fill: { stops: [{ offset: 0, color: "red" }, { offset: 1, color: "rgba(0,0,255,0.5)" }] } }));
  const lg = one(grad, "linearGradient");
  assert.deepEqual({ ...lg.props, id: undefined }, { id: undefined, x1: 0, y1: 0, x2: 0, y2: 1 });
  assert.match(String(lg.props.id), /^bf2d-/);
  assert.equal(one(grad, "rect").props.fill, `url(#${String(lg.props.id)})`);
  assert.deepEqual(find(grad, "stop").map((s) => s.props), [
    { offset: 0, stopColor: "rgb(255,0,0)" }, { offset: 1, stopColor: "rgb(0,0,255)", stopOpacity: 0.5 },
  ]);
  assert.deepEqual(find(dom(h(Rect, {})), "Rect"), []);
  assert.deepEqual(find(dom(h(Rect, { stroke: "red", strokeWidth: 0 })), "Rect"), []);
  assert.throws(() => dom(h(Rect, { fill: "nope" })), code("OX_SCENE"));
  // Oxtrope's own gradient forms; a key outside them is code 1 with the native message.
  const stops = [{ offset: 0, color: "red" }];
  const linear = one(dom(h(Rect, { fill: { stops, from: [0, 0], to: [0, 4] } })), "linearGradient");
  assert.deepEqual({ ...linear.props, id: undefined }, { id: undefined, gradientUnits: "userSpaceOnUse", x1: 0, y1: 0, x2: 0, y2: 4 });
  assert.equal(one(dom(h(Rect, { fill: { stops, center: [2, 2], radius: 3 } })), "radialGradient").props.r, 3);
  const conic = find(dom(h(Rect, { fill: { stops, center: [2, 2], angle: 90 } })), "div").map((n) => style(n).background).filter((b) => typeof b === "string");
  assert.equal(conic.filter((b) => b.startsWith("conic-gradient(from 90deg at 2px 2px in srgb, ")).length, 1, conic.join(" | "));
  assert.throws(() => dom(h(Rect, { fill: { stops, type: "conic" } as unknown as { stops: typeof stops } })),
    code("OX_SCENE", /^<Rect> fill: gradient key "type" is none of the forms \(.*\), at Rect\[0\]$/));
  assert.throws(() => dom(h(Rect, { fill: { stops: [] } })), code("OX_SCENE"));
  assert.throws(() => dom(h(Rect, { fill: ["red"] as unknown as string })), code("OX_SCENE"));
});

void test("Text: lines broken by one rule (the same breakLines, the browser measure), line height 1.2 × size, each line centred in its line box, aligned within wrap, a trailing \\n an empty line", () => {
  const nodes = dom(h(Group, { w: 100, h: 50 }, h(Text, { text: "aa bb cc\n", font: { size: 10 }, wrap: 50, align: "center", color: "rgba(0,0,0,0.5)" })));
  const text = one(nodes, "text");
  assert.deepEqual(text.props, {
    fontFamily: "sans-serif", fontSize: 10, fontWeight: 400, fill: "rgb(0,0,0)", fillOpacity: 0.5, textAnchor: "middle",
    dominantBaseline: "central", xmlSpace: "preserve",
  });
  // Three lines of 12 px ("aa bb", "cc", ""): centers at 6, 18; the empty last line draws no tspan.
  assert.deepEqual(find(nodes, "tspan").map((t) => [t.props.x, t.props.y, textOf(t)]), [[25, 6, "aa bb"], [25, 18, "cc"]]);
  assert.equal(one(nodes, "Text").props.overflow, "visible");
  // Without wrap, `align` is within the box width; font and letter spacing as given; the shadow's σ = blur / 2.
  const right = dom(h(Group, { w: 100, h: 50 }, h(Text, {
    text: "x", align: "right", font: { family: "Nunito", weight: 800, style: "italic", size: 20, lineHeight: 30, letterSpacing: 2 },
    shadow: { blur: 4, color: "red" },
  })));
  const t2 = one(right, "text");
  assert.equal(t2.props.textAnchor, "end");
  assert.equal(t2.props.fontStyle, "italic");
  assert.equal(t2.props.letterSpacing, 2);
  assert.deepEqual(find(right, "tspan").map((t) => [t.props.x, t.props.y]), [[100, 15]]);
  const drop = one(right, "feDropShadow");
  assert.deepEqual(drop.props, { dx: 0, dy: 0, stdDeviation: 2, floodColor: "rgb(255,0,0)", floodOpacity: 1 });
  assert.equal(t2.props.filter, `url(#${String(one(right, "filter").props.id)})`);
  // Defaults: sans-serif 400 12 px, line height 14.4.
  const plain = dom(h(Text, { text: "a" }));
  assert.equal(one(plain, "text").props.fontSize, 12);
  assert.ok(Math.abs(Number(one(plain, "tspan").props.y) - 7.2) < 1e-9);
  // The measure is the backend's: wider characters break earlier.
  const wide = dom(h(Group, { w: 100, h: 50 }, h(Text, { text: "aa bb", wrap: 50 })), { measureText: (s) => Array.from(s).length * 20 });
  assert.deepEqual(find(wide, "tspan").map(textOf), ["aa", "bb"]);
  assert.deepEqual(find(dom(h(Text, { text: "" })), "Text"), []);
  assert.throws(() => dom(h(Text, { text: "a", align: "justify" as "left" })), code("OX_SCENE"));
});

void test("Svg: the viewBox maps into the box by preserveAspectRatio; external references are code 1 with the element path", () => {
  const nodes = dom(h(Group, { x: 4, w: 40, h: 20 }, h(Svg, { viewBox: "0 0 4 2", preserveAspectRatio: "xMinYMin slice" },
    h("defs", null, h("path", { id: "p", d: "M0 0H4" })), h("use", { href: "#p" }), h("image", { href: "/assets/a.png", width: 1, height: 1 }))));
  const svg = one(nodes, "Svg");
  assert.equal(svg.namespaceURI, "http://www.w3.org/2000/svg");
  assert.deepEqual({ ...svg.props, style: undefined, ref: undefined }, {
    "data-ox": "Svg", "data-ox-layer": "vector", style: undefined, ref: undefined, width: 40, height: 20, viewBox: "0 0 4 2",
    preserveAspectRatio: "xMinYMin slice", overflow: "hidden",
  });
  matrix(style(svg).transform, [1, 0, 0, 1, 4, 0]);
  assert.equal(find(nodes, "use").length, 1);
  const refused = (child: ReactNode, re: RegExp): void => {
    assert.throws(() => dom(h(Group, {}, h(Rect, { fill: "red" }), h(Group, {}, h(Svg, {}, h("g", null, child))))), code("OX_SCENE", re));
  };
  refused(h("use", { href: "other.svg#a" }), /<use> href "other\.svg#a" refers outside the document.*> use\[0\]$/);
  refused(h("textPath", { xlinkHref: "http://x/y.svg#p" }), /<textPath> href/);
  refused(h("tref", { href: "t.svg#a", id: "t" }), /> tref#t$/);
  refused(h("foreignObject", null), /<foreignObject>/);
  refused(h("rect", { id: "bf2d-1" }), /the prefix bf2d- is the engine's own.*> rect#bf2d-1$/);
  refused(h("rect", { style: { fill: "red" } }), /the style attribute \(style prop\) is refused.*> rect\[0\]$/);
  // A `<style>` element is code 1 with the element path, as natively (native.test.ts).
  refused(h("style", null, "text { font-weight: 900 }"), /<style> is refused: SVG comes only from element attributes of the model.*> g\[0\] > style\[0\]$/);
  // An element outside the rasterizer's table (SVG_ELEMENTS, the native list) is code 1; descriptive ones are skipped.
  refused(h("animate", null), /<animate> is not supported by the rasterizer.*> animate\[0\]$/);
  refused(h("div", null), /<div> is not supported/);
  assert.doesNotThrow(() => dom(h(Svg, {}, h("title", null, h("b", null)), h("desc", null), h("metadata", null))));
  assert.throws(() => dom(h(Svg, { viewBox: 4 as unknown as string })), code("OX_SCENE"));
});

/** Waits (up to 0.5 s) for `ok`, for commits and observer callbacks after a render. */
const until = async (ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
};

void test("Svg ids are namespaced per DomBackend root: two roots of one scene on a page keep their references in their own root, across frames and commits inside a frame", async () => {
  const scene = (gradient = "g"): ReactNode => h(Group, {}, h(Svg, {},
    h("defs", null, h("linearGradient", { id: gradient }, h("stop", { offset: 0, stopColor: "red" }))),
    h("rect", { width: 4, height: 4, fill: `url(#${gradient})`, stroke: "url( '#g' )" }),
    h("g", { id: "a" }), h("use", { href: "#a" }), h("use", { xlinkHref: "#a" }), h("use", { href: "#nothing" }),
    h("a", { href: "#a" }), h("title", { id: "t" })));
  const drawn = (nodes: readonly DomNode[]) => {
    const [use, xlink, nothing] = find(nodes, "use") as [DomNode, DomNode, DomNode];
    const rect = find(nodes, "rect").find((n) => n.props.fill !== undefined) as DomNode;
    return {
      gradient: one(nodes, "linearGradient").getAttribute("id"), fill: rect.getAttribute("fill"), stroke: rect.getAttribute("stroke"),
      g: one(nodes, "g").getAttribute("id"), use: use.getAttribute("href"), xlink: xlink.getAttribute("xlink:href"),
      nothing: nothing.getAttribute("href"), link: one(nodes, "a").getAttribute("href"), title: one(nodes, "title").getAttribute("id"),
    };
  };
  const a = drawn(dom(scene()));
  const b = drawn(dom(scene()));
  for (const [root, other] of [[a, b], [b, a]] as const) {
    assert.match(String(root.gradient), /^bf2d-\d+-s-g$/);
    assert.equal(root.fill, `url(#${String(root.gradient)})`);
    assert.equal(root.stroke, `url( '#${String(root.gradient)}' )`);
    assert.equal(root.g, String(root.gradient).replace(/g$/, "a"));
    assert.deepEqual([root.use, root.xlink], [`#${root.g}`, `#${root.g}`]);
    // A reference to no element still names none (not an element of another root); a link and descriptive content keep
    // the scene's id rules (the link is not a reference).
    assert.equal(root.nothing, `#${String(root.gradient).replace(/g$/, "nothing")}`);
    assert.equal(root.link, "#a");
    assert.equal(root.title, String(root.gradient).replace(/g$/, "t"));
    assert.notEqual(root.gradient, other.gradient);
  }
  // The next frame is checked by its scene ids: the namespaced ids are not refused as the engine's own, and a new id
  // is namespaced too.
  const frames = renderFrames([h(DomBackend, { width: 32, height: 32, measureText }, scene()), h(DomBackend, { width: 32, height: 32, measureText }, scene("h"))]);
  const next = drawn(frames);
  assert.match(String(next.gradient), /^bf2d-\d+-s-h$/);
  assert.equal(next.fill, `url(#${String(next.gradient)})`);
  // Errors name the scene's ids, as natively.
  assert.throws(() => renderFrames([h(DomBackend, { width: 32, height: 32, measureText }, scene()), h(DomBackend, { width: 32, height: 32, measureText }, h(Group, {}, scene(), scene()))]),
    code("OX_SCENE", /SVG id "g" appears twice in one frame \(first at Group\[0\] > Group\[0\] > Svg\[0\] > defs\[0\] > linearGradient#g\)/));
  // An identical next frame draws the same DOM with the same namespaced ids (the root keeps its prefixes).
  const same = mount(h(DomBackend, { width: 32, height: 32, measureText }, scene()));
  const first = written(rootOf(same.nodes));
  same.update(h(DomBackend, { width: 32, height: 32, measureText }, scene()));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(written(rootOf(same.nodes)), first);
  assert.match(String(one(same.nodes, "linearGradient").getAttribute("id")), /^bf2d-\d+-s-g$/);
  assert.deepEqual(same.errors, []);
  // A commit inside a frame that only a component inside the Svg makes (its own state): the backend draws its model
  // again, the new id and reference namespaced.
  let swap = (): void => undefined;
  const Own = (): ReactNode => {
    const [id, setId] = useState("p");
    swap = () => { setId("q"); };
    return h("g", null, h("clipPath", { id }, h("rect", { width: 2, height: 2 })), h("rect", { width: 4, height: 4, clipPath: `url(#${id})` }));
  };
  const { nodes, errors } = mount(h(DomBackend, { width: 32, height: 32, measureText }, h(Svg, {}, h(Own))));
  const clip = (): [string | null, string | null] => [one(nodes, "clipPath").getAttribute("id"), (find(nodes, "rect").find((n) => n.props.clipPath !== undefined) as DomNode).getAttribute("clip-path")];
  assert.match(String(clip()[0]), /^bf2d-\d+-s-p$/);
  swap();
  await until(() => /-s-q$/.test(String(clip()[0])));
  const [id, ref] = clip();
  assert.match(String(id), /^bf2d-\d+-s-q$/);
  assert.equal(ref, `url(#${String(id)})`);
  assert.deepEqual(errors, []);
});

void test("a commit inside a frame that changes only non-primitive content is checked in that frame: a Suspense reveal of HTML is code 1", async () => {
  let reveal = (): void => undefined;
  const html = new Promise<void>((resolve) => { reveal = resolve; });
  const Late = (): ReactNode => {
    use(html);
    return h("div", null, "late");
  };
  const { errors } = mount(h(DomBackend, { width: 32, height: 32, measureText }, h(Group, {}, h(Rect, { fill: "red" }), h(Suspense, { fallback: null }, h(Late)))));
  assert.deepEqual(errors, []);
  reveal();
  await until(() => errors.length > 0);
  assert.equal(errors.length, 1);
  assert.ok(code("OX_SCENE", /<div> is not a 2D primitive.*, at Group\[0\] > div\[0\]$/)(errors[0]), String(errors[0]));
  // A reveal of primitives draws.
  let show = (): void => undefined;
  const shown = new Promise<void>((resolve) => { show = resolve; });
  const Fine = (): ReactNode => {
    use(shown);
    return h(Rect, { fill: "blue" });
  };
  const ok = mount(h(DomBackend, { width: 32, height: 32, measureText }, h(Suspense, { fallback: null }, h(Fine))));
  show();
  await until(() => find(ok.nodes, "Rect").length === 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(ok.errors, []);
});

void test("Svg: any <use> reference cycle is code 1 with the path of the first <use> on it, as natively", () => {
  const svg = (...children: ReactNode[]): ReactNode => h(Group, {}, h(Svg, { viewBox: "0 0 40 20" }, ...children));
  const cycle = (tree: ReactNode, at: RegExp): void => {
    assert.throws(() => dom(tree), code("OX_SCENE", at));
  };
  // A use of its own ancestor, of itself, two steps inside <defs>, and a use (x) that only reaches the cycle of y.
  cycle(svg(h("g", { id: "a" }, h("rect", { width: 4, height: 4 }), h("use", { href: "#a" }))),
    /<use> href "#a" is in a reference cycle, at Group\[0\] > Svg\[0\] > g#a > use\[0\]$/);
  cycle(svg(h("use", { id: "u", href: "#u" })), /<use> href "#u" is in a reference cycle, at .*> use#u$/);
  cycle(svg(h("defs", null, h("g", { id: "a" }, h("use", { href: "#b" })), h("g", { id: "b" }, h("use", { href: "#a" })))),
    /is in a reference cycle, at .*> defs\[0\] > g#a > use\[0\]$/);
  cycle(svg(h("use", { id: "x", href: "#a" }), h("g", { id: "a" }, h("use", { id: "y", xlinkHref: "#a" }))),
    /<use> href "#a" is in a reference cycle, at .*> g#a > use#y$/);
  // Across the frame's Svgs the first reference is refused before any cycle: a #id stays within its own Svg, so the
  // cycle check runs per Svg.
  cycle(h(Group, {}, h(Svg, {}, h("g", { id: "a" }, h("use", { href: "#b" }))), h(Svg, {}, h("g", { id: "b" }, h("use", { href: "#a" })))),
    /<use> href "#b" refers to an element outside its own <Svg>.*, at Group\[0\] > Svg\[0\] > g#a > use\[0\]$/);
  // References without a cycle, and one to no element, draw.
  assert.doesNotThrow(() => dom(svg(h("g", { id: "a" }, h("rect", { width: 4, height: 4 })), h("use", { href: "#a" }), h("use", { href: "#a" }))));
  assert.doesNotThrow(() => dom(svg(h("g", { id: "b" }, h("use", { href: "#a" })), h("use", { href: "#b" }), h("g", { id: "a" }))));
  assert.doesNotThrow(() => dom(svg(h("use", { href: "#nothing" }))));
});

void test("Sprite: uv in source px, fit (default fill, contain, cover), nearest, tint, mask over the drawn rectangle in its box, blend screen", () => {
  const size = sizes({ "/a.png": { width: 64, height: 32 }, "/b.png": { width: 10, height: 10 } });
  // `fill` without `uv` needs no size: the whole source stretched over the box.
  const plain = dom(h(Group, { w: 32, h: 16 }, h(Sprite, { src: "/x.png" })));
  const placed = find(plain, "svg").find((n) => n.props.viewBox !== undefined) as DomNode;
  assert.deepEqual([placed.localName, placed.props.x, placed.props.y, placed.props.width, placed.props.height, placed.props.viewBox, placed.props.preserveAspectRatio],
    ["svg", 0, 0, 32, 16, "0 0 1 1", "none"]);
  assert.deepEqual(one(plain, "image").props, { href: "/x.png", width: 1, height: 1, preserveAspectRatio: "none" });
  // `uv` in source px: the cutout fills the box.
  const cut = dom(h(Group, { w: 32, h: 32 }, h(Sprite, { src: "/a.png", uv: { x: 16, y: 0, w: 16, h: 16 }, nearest: true })), { loadImage: size });
  const cutSvg = find(cut, "svg").find((n) => n.props.viewBox !== undefined) as DomNode;
  assert.deepEqual([cutSvg.props.width, cutSvg.props.height, cutSvg.props.viewBox], [32, 32, "16 0 16 16"]);
  // The cutout is drawn from its own image (`cutImage`), not from the whole source under a clip: no texel past the
  // cutout is in the markup, so neither smoothing nor the clip's anti-aliased edge at a fractional device px can reach
  // the neighbouring atlas cell.
  assert.deepEqual(one(cut, "image").props, { href: "/a.png#16,0,16,16", x: 16, y: 0, width: 16, height: 16, preserveAspectRatio: "none", style: { imageRendering: "pixelated" } });
  // A cutout in fractional source px: the image of the whole px covering it, the viewBox cuts the rest.
  const half = dom(h(Group, { w: 32, h: 32 }, h(Sprite, { src: "/a.png", uv: { x: 8.5, y: 2.25, w: 7, h: 4.5 } })), { loadImage: size });
  assert.equal((find(half, "svg").find((n) => n.props.viewBox !== undefined) as DomNode).props.viewBox, "8.5 2.25 7 4.5");
  assert.deepEqual(one(half, "image").props, { href: "/a.png#8,2,8,5", x: 8, y: 2, width: 8, height: 5, preserveAspectRatio: "none" });
  // A coordinate within 1e-6 of a whole px is whole: `0.1 * 160 - 8` (8.000000000000002) wide covers 8 px, not 9.
  const near = dom(h(Group, { w: 32, h: 32 }, h(Sprite, { src: "/a.png", uv: { x: 8, y: 0, w: 0.1 * 160 - 8, h: 8 } })), { loadImage: size });
  assert.deepEqual(one(near, "image").props, { href: "/a.png#8,0,8,8", x: 8, y: 0, width: 8, height: 8, preserveAspectRatio: "none" });
  // A `uv` of the whole source needs no cut; a repeating cutout inside the source is cut the same way (its tile).
  assert.equal(one(dom(h(Sprite, { src: "/a.png", uv: { x: 0, y: 0, w: 64, h: 32 } }), { loadImage: size }), "image").props.href, "/a.png");
  const tiled = dom(h(Group, { w: 32, h: 32 }, h(Sprite, { src: "/a.png", uv: { x: 8, y: 8, w: 8, h: 8 }, repeat: true, nearest: true })), { loadImage: size });
  assert.deepEqual(one(tiled, "image").props, { href: "/a.png#8,8,8,8", x: 8, y: 8, width: 8, height: 8, preserveAspectRatio: "none", style: { imageRendering: "pixelated" } });
  // A canvas source is cut from its image as a file is; outside a browser without a host `cutImage`, code 2.
  const sheet = canvas(16, 16);
  assert.equal(one(dom(h(Sprite, { src: sheet, uv: { x: 0, y: 8, w: 8, h: 8 } })), "image").props.href, "data:image/png;base64,16x16#0,8,8,8");
  assert.throws(() => render(h(DomBackend, { width: 8, height: 8, measureText, loadImage: size, readImage: pngBytes },
    h(Sprite, { src: "/a.png", uv: { x: 0, y: 0, w: 8, h: 8 } }))), code("OX_USAGE", /needs a cutImage/));
  // `contain` and `cover` of a 10×10 source in a 40×20 box.
  const drawn = (fit: "contain" | "cover") => {
    const n = dom(h(Group, { w: 40, h: 20 }, h(Sprite, { src: "/b.png", fit })), { loadImage: size });
    const s = find(n, "svg").find((x) => x.props.viewBox !== undefined) as DomNode;
    return [s.props.x, s.props.y, s.props.width, s.props.height];
  };
  assert.deepEqual(drawn("contain"), [10, 0, 20, 20]);
  assert.deepEqual(drawn("cover"), [0, -10, 40, 40]);
  // Tint (straight multipliers in sRGB), the mask's alpha over the visible rectangle (here the contained 20×20), screen.
  const mask = canvas(4, 4);
  const fx = dom(h(Group, { w: 40, h: 20 }, h(Sprite, { src: "/b.png", fit: "contain", tint: "rgba(255,0,0,0.5)", mask, blend: "screen" })), { loadImage: size });
  const matrixEl = one(fx, "feColorMatrix");
  assert.deepEqual(matrixEl.props, { type: "matrix", values: "1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.5 0" });
  assert.equal(one(fx, "filter").props.colorInterpolationFilters, "sRGB");
  const m = one(fx, "mask");
  assert.deepEqual(style(m), { maskType: "alpha" });
  assert.deepEqual((m.nodes[0] as DomNode).props, { href: "data:image/png;base64,4x4", x: 10, y: 0, width: 20, height: 20, preserveAspectRatio: "none" });
  assert.equal(style(one(fx, "Sprite")).mixBlendMode, "screen");
  const k = dom(h(Sprite, { src: "/x.png", tint: 1.7 }));
  assert.equal(one(k, "feColorMatrix").props.values, "1.7 0 0 0 0 0 1.7 0 0 0 0 0 1.7 0 0 0 0 0 1 0");
  assert.deepEqual(find(dom(h(Sprite, { src: "/x.png", tint: "white" })), "filter"), []);
  assert.throws(() => dom(h(Sprite, { src: "/x.png", blend: "plus-lighter" as "screen" })), code("OX_SCENE", /blend "plus-lighter"/));
  // No loadImage given and no browser `Image` (Node).
  assert.throws(() => render(h(DomBackend, { width: 8, height: 8, measureText }, h(Sprite, { src: "/b.png" }))), code("OX_USAGE", /needs a readImage/));
  assert.throws(() => render(h(DomBackend, { width: 8, height: 8, measureText, readImage: pngBytes }, h(Sprite, { src: "/b.png" }))), code("OX_USAGE", /needs a loadImage/));
  assert.throws(() => dom(h(Sprite, { src: 3 as unknown as string })), code("OX_SCENE"));
});

void test("Sprite uv cutout: one cutImage per source and rectangle in a DomBackend, shared by Sprites and frames; a nearest repeat past the source cuts nothing", () => {
  const size = sizes({ "/a.png": { width: 64, height: 32 }, "/glint.png": { width: 8, height: 8 } });
  const calls: string[] = [];
  const counting = (href: string, x: number, y: number, w: number, h: number): Promise<string> => {
    calls.push(`${href}#${String(x)},${String(y)},${String(w)},${String(h)}`);
    return settled(`cut-${String(calls.length)}#0,0,${String(w)},${String(h)}`);
  };
  const frame = (dx: number): ReactNode => h(DomBackend, { width: 320, height: 180, measureText, loadImage: size, readImage: pngBytes, cutImage: counting },
    h(Group, { x: dx, w: 16, h: 16 }, h(Sprite, { src: "/a.png", uv: { x: 8, y: 8, w: 8, h: 8 }, nearest: true })),
    h(Group, { x: 20 + dx, w: 16, h: 16 }, h(Sprite, { src: "/a.png", uv: { x: 8, y: 8, w: 8, h: 8 }, tint: "red" })));
  const nodes = renderFrames([frame(0), frame(3)]);
  assert.deepEqual(calls, ["/a.png#8,8,8,8"]);
  assert.deepEqual(find(nodes, "image").map((n) => n.props.href), ["cut-1#0,0,8,8", "cut-1#0,0,8,8"]);
  // `repeat` with `nearest` and a cutout past the source: the whole source repeats in the tile, nothing is cut (a
  // smoothed repeat cuts it with its wrapped px, test "Sprite smoothed repeat").
  calls.length = 0;
  const past = dom(h(Group, { w: 16, h: 16 }, h(Sprite, { src: "/glint.png", uv: { x: 4, y: 0, w: 8, h: 8 }, repeat: true, nearest: true })), { loadImage: size, cutImage: counting });
  assert.deepEqual(calls, []);
  const [whole] = find(past, "pattern") as [DomNode];
  assert.deepEqual([whole.props.width, whole.props.height], [8, 8]);
  assert.deepEqual(one(past, "image").props, { href: "/glint.png", width: 8, height: 8, preserveAspectRatio: "none", style: { imageRendering: "pixelated" } });
});

void test("Sprite uv cutout per axis: a repeat past the source on one axis cuts the covering rows or columns over the source and repeats that strip; 1e-6 px at the source edge is inside", () => {
  const size = sizes({ "/a.png": { width: 64, height: 32 } });
  const calls: string[] = [];
  const counting = (href: string, x: number, y: number, w: number, h: number): Promise<string> => {
    const name = `${href}#${String(x)},${String(y)},${String(w)},${String(h)}`;
    calls.push(name);
    return settled(name);
  };
  // `nearest`: the cut without the wrapped px of a smoothed repeat (test "Sprite smoothed repeat").
  const strip = (uv: { x: number; y: number; w: number; h: number }) =>
    dom(h(Group, { w: 16, h: 16 }, h(Sprite, { src: "/a.png", uv, repeat: true, nearest: true })), { loadImage: size, cutImage: counting });
  // Past on x, inside on y (rows 8.5 … 15.5 covered by rows 8 … 16): the rows over the whole width, repeated with the
  // source's period across.
  const rows = strip({ x: 60, y: 8.5, w: 8, h: 7 });
  assert.deepEqual(calls, ["/a.png#0,8,64,8"]);
  const [source] = find(rows, "pattern").filter((n) => n.props.width === 64) as [DomNode];
  assert.deepEqual([source.props.x, source.props.y, source.props.width, source.props.height], [0, 8, 64, 8]);
  assert.deepEqual(one(source.nodes, "image").props, { href: "/a.png#0,8,64,8", x: 0, y: 8, width: 64, height: 8, preserveAspectRatio: "none", style: { imageRendering: "pixelated" } });
  // Inside on x, past on y: the columns over the whole height.
  calls.length = 0;
  const cols = strip({ x: 8, y: 28, w: 8, h: 8 });
  assert.deepEqual(calls, ["/a.png#8,0,8,32"]);
  assert.deepEqual(one(cols, "image").props, { href: "/a.png#8,0,8,32", x: 8, y: 0, width: 8, height: 32, preserveAspectRatio: "none", style: { imageRendering: "pixelated" } });
  // A coordinate within 1e-6 px past the source edge is on it: the cutout is inside, its tile is its own cut.
  calls.length = 0;
  const edge = strip({ x: -1e-9, y: 8, w: 8, h: 8 + 1e-9 });
  assert.deepEqual(calls, ["/a.png#0,8,8,8"]);
  assert.equal(find(edge, "pattern").length, 1);
});

void test("Sprite smoothed repeat: the tile is drawn from the covering px with one px wrapped within them on each side, so the seam blends the last px into the first as natively; nearest is cut as before", () => {
  const size = sizes({ "/a.png": { width: 64, height: 32 }, "/s.png": { width: 4, height: 1 } });
  const tiled = (src: string, uv: { x: number; y: number; w: number; h: number } | undefined, nearest = false): DomNode[] =>
    dom(h(Group, { w: 40, h: 10 }, h(Sprite, { src, ...(uv === undefined ? {} : { uv }), repeat: true, nearest, srcTransform: { scale: 0.37 } })), { loadImage: size });
  const props = (n: DomNode) => [n.props.href, n.props.x, n.props.y, n.props.width, n.props.height];
  // The closing check's probe: px 1–2 of a 4 × 1 source. The tile's viewBox stays on the cutout; its image is px 2, 1,
  // 2, 1 (cut 1,0 2×1 wrapped) placed one px out on each side, so Chrome's bilinear filter at the tile edge reads the
  // wrapped px instead of clamping.
  const probe = tiled("/s.png", { x: 1, y: 0, w: 2, h: 1 });
  const [tile] = find(probe, "pattern") as [DomNode];
  assert.equal(tile.props.viewBox, "1 0 2 1");
  assert.deepEqual(props(one(tile.nodes, "image")), ["/s.png#1,0,2,1,wrap", 0, -1, 4, 3]);
  // A fractional cutout: the covering px 8–16 × 2–7, wrapped.
  assert.deepEqual(props(one(tiled("/a.png", { x: 8.5, y: 2.25, w: 7, h: 4.5 }), "image")), ["/a.png#8,2,8,5,wrap", 7, 1, 10, 7]);
  // The whole source repeats with its own seam blended too (it was drawn uncut).
  assert.deepEqual(props(one(tiled("/a.png", undefined), "image")), ["/a.png#0,0,64,32,wrap", -1, -1, 66, 34]);
  // Past the source on x: the strip of covering rows over the whole width, wrapped, in the inner pattern of the strip.
  const strip = tiled("/a.png", { x: 60, y: 8.5, w: 8, h: 7 });
  const inner = find(strip, "pattern").find((n) => n.props.width === 64) as DomNode;
  assert.deepEqual([inner.props.x, inner.props.y, inner.props.width, inner.props.height], [0, 8, 64, 8]);
  assert.deepEqual(props(one(inner.nodes, "image")), ["/a.png#0,8,64,8,wrap", -1, 7, 66, 10]);
  // `nearest` reads the px under the position: no wrapped px, as before.
  assert.deepEqual(props(one(tiled("/a.png", { x: 8, y: 8, w: 8, h: 8 }, true), "image")), ["/a.png#8,8,8,8", 8, 8, 8, 8]);
  assert.equal(one(tiled("/a.png", undefined, true), "image").props.href, "/a.png");
});

void test("Sprite: a host cutImage's cut of the wrong size is code 2 naming the expected size (a cutter that ignores wrap is not stretched)", () => {
  const size = sizes({ "/s.png": { width: 4, height: 1 } });
  // A cutter written for five arguments: it ignores `wrap` and gives the w × h rectangle.
  const old = (href: string, x: number, y: number, w: number, h: number): Promise<string> => settled(`${href}#${String(x)},${String(y)},${String(w)},${String(h)}`);
  const smoothed = h(Group, { w: 40, h: 10 }, h(Sprite, { src: "/s.png", uv: { x: 1, y: 0, w: 2, h: 1 }, repeat: true }));
  assert.throws(() => dom(smoothed, { loadImage: size, cutImage: old }),
    code("OX_USAGE", /<DomBackend cutImage> gave a 2×1 image for the cutout 2×1 at 1,0 with wrap; expected 4×3 \(with wrap the rectangle and one wrapped px on each side\)$/));
  // Without wrap (nearest), the same cutter is right; a cut of another size is refused too.
  assert.doesNotThrow(() => dom(h(Sprite, { src: "/s.png", uv: { x: 1, y: 0, w: 2, h: 1 }, repeat: true, nearest: true }), { loadImage: size, cutImage: old }));
  const wrong = (href: string): Promise<string> => settled(`${href}#0,0,3,3`);
  assert.throws(() => dom(h(Sprite, { src: "/s.png", uv: { x: 1, y: 0, w: 2, h: 1 } }), { loadImage: size, cutImage: wrong }),
    code("OX_USAGE", /gave a 3×3 image for the cutout 2×1 at 1,0; expected 2×1$/));
});

void test("Sprite uv cutout: a frame that waits on its cut holds the outer tree, still gets one cut, then draws it", async () => {
  const size = sizes({ "/a.png": { width: 64, height: 32 } });
  const calls: string[] = [];
  let finish = (): void => undefined;
  const slow = (href: string): Promise<string> => {
    calls.push(href);
    return new Promise<string>((resolve) => { finish = () => { resolve("cut#0,0,8,8"); }; });
  };
  const nodes = render(h(Suspense, { fallback: null }, h(DomBackend, { width: 32, height: 32, measureText, loadImage: size, readImage: pngBytes, cutImage: slow },
    h(Sprite, { src: "/a.png", uv: { x: 0, y: 0, w: 8, h: 8 } }))));
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  };
  assert.equal(find(nodes, "image").filter(shown).length, 0);
  finish();
  await until(() => find(nodes, "image").filter(shown).length === 1);
  assert.deepEqual(find(nodes, "image").map((n) => n.props.href), ["cut#0,0,8,8"]);
  assert.deepEqual(calls, ["/a.png"]);
});

void test("Sprite repeat and srcTransform: the source turns inside the unmoved box; the glint's tiles fill the masked box; screen blends with what is under its groups", () => {
  const size = sizes({ "/glint.png": { width: 8, height: 8 } });
  const icon = canvas(16, 16);
  const nodes = dom(h(Group, { x: 8, y: 8, w: 16, h: 16, transform: { scale: 2 } },
    h(Sprite, { src: icon, nearest: true }),
    h(Sprite, { src: "/glint.png", uv: { x: 4, y: 0, w: 8, h: 8 }, repeat: true, mask: icon, tint: 1.7, blend: "screen", srcTransform: { rotate: 90 } })), { loadImage: size });
  const glint = find(nodes, "Sprite")[1] as DomNode;
  const [srcPattern, pattern] = find(glint.nodes, "pattern") as [DomNode, DomNode];
  assert.deepEqual({ ...pattern.props, id: undefined, patternTransform: undefined }, {
    id: undefined, patternTransform: undefined, patternUnits: "userSpaceOnUse", x: 0, y: 0, width: 16, height: 16,
    viewBox: "4 0 8 8", preserveAspectRatio: "none",
  });
  // R(90°) about the box center (8, 8).
  matrix(pattern.props.patternTransform, [0, 1, -1, 0, 16, 0]);
  // The cutout reaches past the 8 px source: the source itself repeats inside the tile.
  assert.deepEqual([srcPattern.props.width, srcPattern.props.height], [8, 8]);
  const fill = find(glint.nodes, "rect").find((r) => r.props.fill === `url(#${String(pattern.props.id)})`) as DomNode;
  assert.deepEqual([fill.props.x, fill.props.y, fill.props.width, fill.props.height], [0, 0, 16, 16]);
  assert.deepEqual([one(glint.nodes, "mask").nodes[0]?.props.width, one(glint.nodes, "mask").nodes[0]?.props.height], [16, 16]);
  // The canvas becomes an image once per canvas object, here for the icon and the mask.
  assert.equal(icon.urls, 1);
  // Group positions are on the leaves, so nothing between the frame root and the glint isolates its screen blend.
  for (let n: DomNode | null = glint.parentElement; n !== null && n.props["data-ox-root"] === undefined; n = n.parentElement) {
    const s = style(n);
    assert.ok(s.transform === undefined && s.opacity === undefined && s.filter === undefined, `no stacking context at ${n.localName}`);
  }
  matrix(style(glint).transform, [2, 0, 0, 2, 0, 0]);
  // Without repeat the moved source is clipped by the box: a transformed group around the drawn cutout.
  const turned = dom(h(Group, { w: 10, h: 10 }, h(Sprite, { src: "/x.png", srcTransform: { rotate: 90, scale: 0.5 } })));
  const g = find(turned, "g").find((n) => n.props.transform !== undefined) as DomNode;
  matrix(g.props.transform, [0, 0.5, -0.5, 0, 7.5, 2.5]);
  assert.throws(() => dom(h(Sprite, { src: "/x.png", srcTransform: { rotate: NaN } })), code("OX_SCENE", /srcTransform\.rotate/));
  // A Sprite canvas is immutable: a resize is a scene error.
  const c = canvas(2, 2);
  dom(h(Sprite, { src: c }));
  dom(h(Sprite, { src: c }));
  assert.equal(c.urls, 1);
  c.width = 3;
  assert.throws(() => dom(h(Sprite, { src: c })), code("OX_SCENE", /changed size from 2×2 to 3×2/));
});

void test("Video: the host's video component at the box origin with w × h, its source frame and fit (default fill), without audio; under any group matrix", () => {
  const seen: DomVideoProps[] = [];
  const HostVideo = (props: DomVideoProps): ReactNode => {
    seen.push(props);
    return h("video", { "data-host": "1" });
  };
  const nodes = dom(h(Group, { x: 10, y: 20, transform: { scale: 2, origin: { x: 0, y: 0 } } }, h(Video, { src: "/clip.mp4", frame: 12, w: 64, h: 36 })), { video: HostVideo });
  assert.deepEqual(seen, [{ src: "/clip.mp4", frame: 12, fit: "fill", width: 64, height: 36 }]);
  const box = one(nodes, "Video");
  assert.deepEqual({ ...style(box), transform: undefined }, { position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: undefined, width: 64, height: 36 });
  matrix(style(box).transform, [2, 0, 0, 2, 10, 20]);
  assert.equal(one(box.nodes, "video").props["data-host"], "1");
  dom(h(Video, { src: "/clip.mp4", frame: 0, w: 4, h: 4, fit: "contain" }), { video: HostVideo });
  assert.equal(seen[1]?.fit, "contain");
  // Turned and mirrored: the leaf carries the whole matrix.
  const turned = dom(h(Group, { w: 4, h: 4, transform: { rotate: 90, scale: { x: -1, y: 1 } } }, h(Video, { src: "/c.mp4", frame: 0, w: 4, h: 4 })), { video: HostVideo });
  matrix(style(one(turned, "Video")).transform, [0, -1, -1, 0, 4, 4]);
  assert.throws(() => dom(h(Video, { src: "/c.mp4", frame: 0, w: 4, h: 4 })), code("OX_USAGE", /needs the host's video slot \(<DomBackend video>.*, at Video\[0\]$/));
  dom(h(Video, { src: "/clip.mp4", frame: 0, w: 4, h: 4, fit: "cover" }), { video: HostVideo });
  assert.equal(seen.at(-1)?.fit, "cover");
  assert.throws(() => dom(h(Video, { src: "/c.mp4", frame: 0, w: 4, h: 4, fit: "none" as "fill" }), { video: HostVideo }), code("OX_SCENE"));
  assert.throws(() => dom(h(Video, { src: "/c.mp4", frame: NaN, w: 4, h: 4 }), { video: HostVideo }), code("OX_SCENE"));
});

void test("the backend root: the frame box clipped and isolated, opaque black unless the output has alpha; a primitive outside it is code 2", () => {
  const nodes = dom(h(Rect, { fill: "red" }));
  const root = rootOf(nodes);
  assert.deepEqual(style(root), {
    position: "absolute", left: 0, top: 0, width: 320, height: 180, overflow: "hidden", isolation: "isolate", background: "rgb(0,0,0)",
  });
  // An empty frame paints opaque black (0,0,0,1), as the compositor does…
  assert.equal(style(rootOf(dom(null))).background, "rgb(0,0,0)");
  // …and nothing with an output that has alpha.
  const clear = rootOf(dom(null, { transparent: true }));
  assert.deepEqual(style(clear), { position: "absolute", left: 0, top: 0, width: 320, height: 180, overflow: "hidden", isolation: "isolate" });
  assert.equal(all(nodes).length > 1, true);
  assert.throws(() => render(h(Rect, { fill: "red" })), code("OX_USAGE", /outside <DomBackend>/));
});

void test("Sprite waits for its images: the fill source and the mask hold the outer tree (its Suspense fallback shows) until loaded and decoded", async () => {
  const pending = new Map<string, () => void>();
  const loads: string[] = [];
  const cache = new Map<string, Promise<SourceSize>>();
  const loadImage = (href: string): Promise<SourceSize> => {
    let p = cache.get(href);
    if (p === undefined) {
      loads.push(href);
      p = new Promise<SourceSize>((resolve) => pending.set(href, () => { resolve({ width: 4, height: 4 }); }));
      cache.set(href, p);
    }
    return p;
  };
  const mask = canvas(2, 2);
  const nodes = render(h(Suspense, { fallback: h("p", { "data-fallback": "1" }) }, h(DomBackend, { width: 8, height: 8, measureText, loadImage, readImage: pngBytes },
    h(Sprite, { src: "/fill.png", mask }))));
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  };
  const visible = (name: string): DomNode[] => find(nodes, name).filter(shown);
  assert.equal(visible("Sprite").length, 0);
  assert.equal(visible("p").length, 1);
  // Both images are asked for in the frame; the source alone is not enough.
  assert.deepEqual(loads, ["/fill.png", "data:image/png;base64,2x2"]);
  pending.get("/fill.png")?.();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(visible("Sprite").length, 0);
  assert.equal(visible("p").length, 1);
  pending.get("data:image/png;base64,2x2")?.();
  await until(() => visible("Sprite").length === 1);
  assert.equal(visible("Sprite").length, 1);
  assert.equal(visible("p").length, 0);
  // The loaded natural size places the source: 4×4 over the 8×8 box.
  assert.deepEqual(find(nodes, "image").map((n) => [n.props.href, n.props.width]), [["data:image/png;base64,2x2", 8], ["/fill.png", 4]]);
});

/** An ISO BMFF `ftyp` box (`major`, `compatible` brands) and an empty `meta` box: Oxtrope's own HEIF/AVIF bytes. */
function ftyp(major: string, ...compatible: string[]): Uint8Array {
  const size = 16 + 4 * compatible.length;
  const text = `ftyp${major}\0\0\0\0${compatible.join("")}`;
  return new Uint8Array([0, 0, 0, size, ...Array.from(text, (c) => c.charCodeAt(0)), 0, 0, 0, 12, ...Array.from("meta\0\0\0\0", (c) => c.charCodeAt(0))]);
}
const ascii = (s: string): Uint8Array => new TextEncoder().encode(s);
const HEIC = "HEIC images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
const AVIF = "AVIF images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
const SVG_FILE = "SVG files are not decoded to pixels; draw an SVG file as a Sprite src or an SVG <image href>, or with <Svg>";

void test("HEIC and AVIF files as Sprite src, mask and <image href> are code 2 with the native messages, an SVG file draws: the DOM backend sniffs the bytes", () => {
  const files: Record<string, Uint8Array> = {
    "/photo.heic": ftyp("heic", "mif1", "heic"),
    "/photo.avif": ftyp("avif", "mif1", "miaf"),
    "/icon.svg": ascii("\ufeff\n<?xml version=\"1.0\"?><!-- c --><svg xmlns=\"http://www.w3.org/2000/svg\" width=\"4\" height=\"4\"/>"),
    // An SVG image without a size: code 1 as natively.
    "/nosize.svg": ascii("<svg xmlns=\"http://www.w3.org/2000/svg\"/>"),
    // The bytes decide, not the name.
    "/named.png": ftyp("mif1", "avif"),
    "/ok.png": PNG,
  };
  const reads = new Map(Object.entries(files).map(([href, bytes]) => [href, settled(bytes)]));
  const asked: string[] = [];
  const readImage = (href: string): Promise<Uint8Array> => {
    asked.push(href);
    const p = reads.get(href);
    if (p === undefined) throw new Error(`no file ${href}`);
    return p;
  };
  const cases: [string, string][] = [["/photo.heic", HEIC], ["/photo.avif", AVIF], ["/named.png", AVIF]];
  const exact = (message: string) => (e: unknown) => code("OX_USAGE")(e) && (e as Error).message === message;
  for (const [href, why] of cases) {
    assert.throws(() => dom(h(Sprite, { src: href }), { readImage }), exact(`image ${href}: ${why}, at Sprite[0]`));
    assert.throws(() => dom(h(Sprite, { src: "/ok.png", mask: href }), { readImage }), exact(`image ${href}: ${why}, at Sprite[0]`));
    assert.throws(() => dom(h(Svg, {}, h("g", null, h("image", { href, width: 1, height: 1 }))), { readImage }),
      exact(`image ${href}: ${why}, at Svg[0] > g[0] > image[0]`));
    // Inside a component and through xlink:href, an feImage too.
    const Inner = (): ReactNode => h("filter", { id: "f" }, h("feImage", { xlinkHref: href }));
    assert.throws(() => dom(h(Svg, {}, h(Inner)), { readImage }), code("OX_USAGE", new RegExp(`at Svg\\[0\\] > filter#f > feImage\\[0\\]$`)));
  }
  // An SVG image draws as a Sprite source and mask and as an <image>.
  const svg = dom(h(Group, null, h(Sprite, { src: "/icon.svg", mask: "/icon.svg" }), h(Svg, {}, h("image", { href: "/icon.svg" }))), { readImage });
  assert.equal(find(svg, "Sprite").length, 1);
  assert.throws(() => dom(h(Sprite, { src: "/nosize.svg" }), { readImage }), code("OX_SCENE",
    /^image \/nosize\.svg: SVG image \/nosize\.svg: has no size: give its root an absolute width and height, or a viewBox, at Sprite\[0\]$/));
  // A PNG draws; a canvas and an #id reference are not read.
  asked.length = 0;
  const ok = dom(h(Group, null, h(Sprite, { src: "/ok.png", mask: canvas(2, 2) }), h(Svg, {}, h("defs", null, h("rect", { id: "r" })), h("image", { href: "/ok.png" }), h("feImage", { href: "#r" }))), { readImage });
  assert.equal(find(ok, "Sprite").length, 1);
  assert.deepEqual([...new Set(asked)], ["/ok.png"]);
});

void test("the shared data: URL image list through SVG <image href> and <feImage>: drawn, or the native code with the element path; never read", () => {
  const readImage = (href: string): Promise<Uint8Array> => {
    throw new Error(`read ${href}`);
  };
  const label = (url: string): string => JSON.stringify(url.length > 80 ? `${url.slice(0, 80)}…` : url);
  for (const v of DATA_URL_IMAGES) {
    const scenes: [ReactNode, string][] = [
      [h(Svg, {}, h("g", null, h("image", { href: v.url, width: 1, height: 1 }))), "Svg[0] > g[0] > image[0]"],
      [h(Svg, {}, h("filter", { id: "f" }, h("feImage", { xlinkHref: v.url }))), "Svg[0] > filter#f > feImage[0]"],
    ];
    for (const [scene, path] of scenes) {
      if (v.imageHref === "ok" || v.imageHref === "svg") {
        const nodes = dom(scene, { readImage });
        assert.equal(find(nodes, "Svg").length, 1, v.url.slice(0, 60));
        continue;
      }
      assert.throws(() => dom(scene, { readImage }), (e: unknown) => {
        const message = (e as Error).message;
        return code(v.imageHref === 2 ? "OX_USAGE" : "OX_SCENE")(e) && message.startsWith(`image ${label(v.url)}: `) && message.endsWith(`, at ${path}`);
      }, v.url.slice(0, 60));
    }
  }
  // The native messages: the processor's reason, the decoder's (a GIF the browser would draw); an SVG image draws.
  const message = (href: string): string => {
    try {
      dom(h(Svg, {}, h("image", { href })), { readImage });
    } catch (e) {
      return (e as Error).message;
    }
    return "drawn";
  };
  assert.equal(message("data:image/png;base64,%%%"), 'image "data:image/png;base64,%%%": the body is not forgiving-base64 (Fetch data: URL processor), at Svg[0] > image[0]');
  assert.equal(message("data:image/gif;base64,R0lGODlh"), 'image "data:image/gif;base64,R0lGODlh": not a PNG, JPEG or WebP image, at Svg[0] > image[0]');
  assert.equal(message("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'%20viewBox='0%200%201%201'/>"), "drawn");
  // Outside the SVG namespace it is no SVG image root: code 1, as natively.
  assert.match(message("data:image/svg+xml,<svg/>"), /^image "data:image\/svg\+xml,<svg\/>": SVG image ".*": its root is not an <svg> element in the SVG namespace, at Svg\[0\] > image\[0\]$/);
  // A data: URL with outer spaces: not a supported address, code 1 with the element path, as natively; never read.
  for (const href of [" data:image/png;base64,AAAA", "data:image/png;base64,AAAA\n"])
    assert.throws(() => dom(h(Svg, {}, h("image", { href })), { readImage }),
      code("OX_SCENE", /^image ".*": leading or trailing spaces; not a supported address, at Svg\[0\] > image\[0\]$/s));
});

void test("a GIF file, which the browser would draw, is code 1 with the native message as Sprite src and <image href>", () => {
  const gif = settled(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]));
  const readImage = (): Promise<Uint8Array> => gif;
  const exact = (message: string) => (e: unknown) => code("OX_SCENE")(e) && (e as Error).message === message;
  assert.throws(() => dom(h(Sprite, { src: "/a.gif" }), { readImage }), exact("image /a.gif: not a PNG, JPEG or WebP image, at Sprite[0]"));
  assert.throws(() => dom(h(Svg, {}, h("image", { href: "/a.gif" })), { readImage }), exact("image /a.gif: not a PNG, JPEG or WebP image, at Svg[0] > image[0]"));
});

void test("an image file not yet read holds the outer tree before the frame paints; a refused one then fails it with code 2", async () => {
  const caught: unknown[] = [];
  class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
    override state = { failed: false };
    static getDerivedStateFromError(): { failed: boolean } {
      return { failed: true };
    }
    override componentDidCatch(error: unknown): void {
      caught.push(error);
    }
    override render(): ReactNode {
      return this.state.failed ? null : this.props.children;
    }
  }
  const until = async (ok: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  };
  for (const scene of [h(Sprite, { src: "/late.heic" }), h(Svg, {}, h("image", { href: "/late.heic" }))]) {
    caught.length = 0;
    const { promise: read, resolve: done } = Promise.withResolvers<Uint8Array>();
    const nodes = render(h(Boundary, null, h(Suspense, { fallback: h("p") }, h(DomBackend, { width: 8, height: 8, measureText, loadImage: sizes({}), readImage: () => read }, scene))));
    const visible = (name: string): DomNode[] => find(nodes, name).filter(shown);
    assert.equal(visible("p").length, 1);
    assert.equal(visible("Sprite").length + visible("Svg").length, 0);
    done(ftyp("heic"));
    await until(() => caught.length > 0);
    assert.ok(code("OX_USAGE", /^image \/late\.heic: HEIC images are not supported yet/)(caught[0]), String(caught[0]));
  }
});

void test("by default a file is fetched once: sniffed, then decoded from a Blob object URL that the Sprite draws; a refused file is never decoded", async () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { document: g.document, Image: g.Image, fetch: g.fetch };
  const fetched: string[] = [];
  const decoded: string[] = [];
  const files: Record<string, Uint8Array> = { "/a.png": PNG, "/b.heic": ftyp("heic") };
  class FakeImage {
    src = "";
    naturalWidth = 6;
    naturalHeight = 3;
    decode(): Promise<void> {
      decoded.push(this.src);
      return Promise.resolve();
    }
  }
  Object.assign(g, {
    document: {}, Image: FakeImage,
    fetch: (href: string) => {
      fetched.push(href);
      const bytes = files[href];
      return Promise.resolve(bytes === undefined ? new Response(null, { status: 404 }) : new Response(bytes as Uint8Array<ArrayBuffer>));
    },
  });
  try {
    const caught: unknown[] = [];
    class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      override state = { failed: false };
      static getDerivedStateFromError(): { failed: boolean } {
        return { failed: true };
      }
      override componentDidCatch(error: unknown): void {
        caught.push(error);
      }
      override render(): ReactNode {
        return this.state.failed ? null : this.props.children;
      }
    }
    const until = async (ok: () => boolean): Promise<void> => {
      for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    };
    const scene = (src: string): ReactNode => h(Boundary, null, h(Suspense, { fallback: null }, h(DomBackend, { width: 12, height: 6, measureText },
      h(Group, { w: 12, h: 6 }, h(Sprite, { src, fit: "contain" })))));
    const nodes = render(scene("/a.png"));
    await until(() => find(nodes, "image").filter(shown).length > 0);
    const [image] = find(nodes, "image");
    assert.deepEqual(fetched, ["/a.png"]);
    assert.match(String(image?.props.href), /^blob:/);
    assert.deepEqual(decoded, [image?.props.href]);
    assert.equal(image?.props.width, 6);
    render(scene("/a.png"));
    assert.deepEqual(fetched, ["/a.png"], "the decoded image is kept per href; no second request");
    render(scene("/b.heic"));
    await until(() => caught.length > 0);
    assert.ok(code("OX_USAGE", /^image \/b\.heic: HEIC images/)(caught[0]), String(caught[0]));
    assert.equal(decoded.length, 1, "a refused file is not decoded");
  } finally {
    Object.assign(g, saved);
  }
});

void test("the sniff by bytes: HEIF brands (HEIC) and AVIF brands in a leading ftyp box, the major brand first; an SVG document by its first <svg> tag", () => {
  const sized = (bytes: Uint8Array, size: number): Uint8Array => {
    const out = bytes.slice();
    new DataView(out.buffer).setUint32(0, size);
    return out;
  };
  const far = ftyp("isom", ...Array<string>(60).fill("mp41"));
  const farAvif = sized(new Uint8Array([...far, ...ascii("avif")]), far.length + 4);
  // The same vectors as crates/oxtrope-assets/src/images.rs `heic_avif_and_svg_are_usage_errors_naming_the_format`.
  const refused: [Uint8Array, string | null][] = [
    [ftyp("heix"), HEIC], [ftyp("mif1"), HEIC], [ftyp("msf1", "hevc"), HEIC], [ftyp("mif2", "hevs"), HEIC], [ftyp("hevm"), HEIC],
    [ftyp("hevs"), HEIC], [ftyp("avis"), AVIF], [ftyp("avio"), AVIF], [ftyp("mif1", "avif", "miaf"), AVIF], [ftyp("mif2", "avio"), AVIF],
    [ascii("<svg>"), SVG_FILE], [ascii(" \t<svg\tviewBox='0 0 1 1'/>"), SVG_FILE],
    [ascii("<!DOCTYPE svg [ <!ENTITY a \"<b>\"> ]>\n<svg/>"), SVG_FILE],
    [ftyp("isom", "mp41"), null], [ascii("<?xml version=\"1.0\"?><html/>"), null], [ascii("<svgx/>"), null], [PNG, null],
    // The first start tag decides: HTML with an inline <svg>, an <svg> in a comment, an unclosed prolog.
    [ascii("<html><body><svg/></body></html>"), null], [ascii("<!-- <svg> --><html/>"), null],
    [ascii("<?xml version=\"1.0\"?><!-- unclosed <svg>"), null], [ascii("x<svg>"), null],
    // Box size below 16 (0 included): the major brand only; a huge size stops at 256 bytes and at the end.
    [sized(ftyp("isom", "avif"), 0), null], [sized(ftyp("heic", "avif"), 0), HEIC], [ftyp("heic").subarray(0, 12), HEIC],
    [sized(ftyp("isom", "avif"), 0xffffffff), AVIF], [farAvif, null],
  ];
  for (const [bytes, why] of refused) assert.equal(imageRefusal(bytes), why, new TextDecoder().decode(bytes));
});

// ---- What the native backend refuses, with the same codes (mirrors native.test.ts) ----

void test("Group opacity around a lone screen Sprite isolates it, so it does not blend with the backdrop (native: a compositor group)", () => {
  const nodes = dom(h(Group, {}, h(Rect, { fill: "gray" }), h(Group, { opacity: 0.5 }, h(Sprite, { src: "/s.png", blend: "screen" }))));
  const sprite = one(nodes, "Sprite");
  assert.equal(style(sprite).mixBlendMode, "screen");
  assert.equal(sprite.props["data-ox-layer"], "screen");
  // The nearest stacking context above the screen layer is its opacity Group, not the backdrop's root.
  const group = sprite.parentElement as DomNode;
  assert.equal(group.props["data-ox"], "Group");
  assert.equal(style(group).opacity, 0.5);
});

void test("compositor groups nest at most 15 deep, counted as the native lowering nests them: 16 = code 1 with the path of the first layer in the deepest group", () => {
  const nested = (n: number): ReactNode => n === 0 ? h(Rect, { fill: "red" }) : h(Group, { opacity: 0.5 }, h(Rect, { fill: "blue" }), nested(n - 1));
  assert.doesNotThrow(() => dom(nested(15)));
  assert.throws(() => dom(nested(16)), code("OX_SCENE", /groups nest 16 deep; at most 15, at (Group\[0\] > ){16}Rect\[0\]$/));
  // Opacity that folds into one normal layer or into SVG is no compositor group; a lone screen layer is one.
  const folded = (n: number, leaf: ReactNode): ReactNode => n === 0 ? leaf : h(Group, { opacity: 0.9 }, folded(n - 1, leaf));
  assert.doesNotThrow(() => dom(folded(20, h(Rect, { fill: "red" }))));
  assert.doesNotThrow(() => dom(folded(20, h(Group, {}, h(Text, { text: "a" }), h(Rect, { fill: "red", radius: 2 })))));
  assert.doesNotThrow(() => dom(folded(15, h(Sprite, { src: "/s.png", blend: "screen" }))));
  assert.throws(() => dom(folded(16, h(Sprite, { src: "/s.png", blend: "screen" }))), code("OX_SCENE", /nest 16 deep.*Sprite\[0\]$/));
});

void test("a Sprite uv past its source without repeat is code 1; with repeat it tiles; on the source edge it is fine", () => {
  const size = sizes({ "/a.png": { width: 8, height: 4 } });
  const at = (uv: { x: number; y: number; w: number; h: number }, repeat = false) => () => dom(h(Sprite, { src: "/a.png", uv, repeat }), { loadImage: size });
  assert.throws(at({ x: 4, y: 0, w: 5, h: 4 }), code("OX_SCENE", /<Sprite> uv 5×4 at \(4, 0\) reaches past the 8×4 source; only a repeating Sprite may, at Sprite\[0\]$/));
  assert.throws(at({ x: -1, y: 0, w: 2, h: 2 }), code("OX_SCENE"));
  assert.throws(at({ x: 0, y: 3, w: 2, h: 2 }), code("OX_SCENE"));
  assert.doesNotThrow(at({ x: 0, y: 0, w: 8, h: 4 }));
  assert.doesNotThrow(at({ x: 6, y: 2, w: 2, h: 2 }));
  assert.doesNotThrow(at({ x: 4, y: 0, w: 8, h: 4 }, true));
  // A canvas source has its own size.
  assert.throws(() => dom(h(Sprite, { src: canvas(2, 2), uv: { x: 1, y: 1, w: 2, h: 1 } })), code("OX_SCENE", /reaches past the 2×2 source/));
});

void test("SVG ids are unique within the frame across all Svgs (code 1 with both element paths); the backend's own ids are prefixed per root", () => {
  assert.throws(() => dom(h(Group, {}, h(Svg, {}, h("g", { id: "a" })), h(Sprite, { src: "/x.png" }), h(Group, {}, h(Svg, {}, h("path", { id: "a" }))))),
    code("OX_SCENE", /SVG id "a" appears twice in one frame \(first at Group\[0\] > Svg\[0\] > g#a\), at Group\[0\] > Group\[0\] > Svg\[0\] > path#a$/));
  assert.throws(() => dom(h(Svg, {}, h("g", { id: "a" }, h("g", { id: "a" })))), code("OX_SCENE"));
  assert.doesNotThrow(() => dom(h(Group, {}, h(Svg, {}, h("g", { id: "a" })), h(Svg, {}, h("g", { id: "b" })))));
  // Ids under descriptive elements are the frame's too, as natively.
  assert.throws(() => dom(h(Group, {}, h(Svg, {}, h("title", { id: "t" })), h(Svg, {}, h("desc", null, h("b", { id: "t" }))))),
    code("OX_SCENE", /SVG id "t" appears twice in one frame \(first at Group\[0\] > Svg\[0\] > title#t\), at Group\[0\] > Svg\[1\] > desc\[0\] > b#t$/));
  assert.throws(() => dom(h(Svg, {}, h("title", null, h("b", { style: { color: "red" } })))), code("OX_SCENE", /style prop.*> title\[0\] > b\[0\]$/));
  // A `<style>` inside a descriptive element, at any depth, as natively.
  assert.throws(() => dom(h(Svg, {}, h("desc", null, h("b", null, h("style", null, "rect { fill: red }"))))),
    code("OX_SCENE", /<style> is refused.*> desc\[0\] > b\[0\] > style\[0\]$/));
  assert.throws(() => dom(h(Svg, {}, h("desc", { id: "bf2d-1" }))), code("OX_SCENE", /prefix bf2d-/));
  // Two backend roots in one React root (useId is unique there) and in two React roots (useId restarts): own ids differ.
  const grad = { fill: { stops: [{ offset: 0, color: "red" }] } };
  const root = (): ReactNode => h(DomBackend, { width: 8, height: 8, measureText }, h(Rect, grad));
  const twoInOne = render(h("div", null, root(), root()));
  const twoRoots = [...render(root()), ...render(root())];
  for (const nodes of [twoInOne, twoRoots]) {
    const own = find(nodes, "linearGradient").map((n) => String(n.props.id));
    assert.equal(own.length, 2);
    assert.ok(own.every((id) => id.startsWith("bf2d-")), own.join());
    assert.notEqual(own[0], own[1]);
  }
});

void test("a clip in a rotated or skewed group clips every layer kind through clip-path wrappers; a screen Sprite blends from the outermost wrapper, so the clip isolates nothing", () => {
  const HostVideo = (): ReactNode => h("video");
  const clipped = (transform: Record<string, unknown>, child: ReactNode) => () => dom(h(Group, { w: 100, h: 50, clip: true, transform }, child), { video: HostVideo });
  for (const transform of [{ rotate: 30 }, { skewX: 10 }, { rotate: 90 }, { scale: { x: -1, y: 1 } }])
    for (const leaf of [h(Sprite, { src: "/x.png" }), h(Video, { src: "/v.mp4", frame: 0, w: 4, h: 4 }), h(Rect, { fill: "red" }), h(Text, { text: "x" }), h(Rect, { fill: "red", radius: 2 })])
      assert.doesNotThrow(clipped(transform, h(Group, {}, leaf)), JSON.stringify(transform));
  // A screen Sprite under two turned clips: the wrappers nest outermost first, the blend is on the outermost one, and
  // nothing between it and the root makes a stacking context.
  const nodes = dom(h(Group, {}, h(Rect, { fill: "gray" }),
    h(Group, { x: 20, y: 20, w: 100, h: 50, clip: true, transform: { rotate: 30 } },
      h(Group, { w: 40, h: 40, clip: { radius: 5 }, transform: { rotate: -60 } }, h(Sprite, { src: "/s.png", blend: "screen" })))));
  const screen = one(nodes, "Sprite");
  assert.equal(style(screen).mixBlendMode, undefined);
  const inner = screen.parentElement as DomNode;
  const outer = inner.parentElement as DomNode;
  assert.deepEqual([inner.props["data-ox-clip"], outer.props["data-ox-clip"]], ["true", "true"]);
  assert.equal(style(outer).mixBlendMode, "screen");
  assert.equal(style(inner).mixBlendMode, undefined);
  for (let n: DomNode | null = outer.parentElement; n !== null && n.props["data-ox-root"] === undefined; n = n.parentElement) {
    const st = style(n);
    assert.ok(st.transform === undefined && st.opacity === undefined && st.filter === undefined && st.clipPath === undefined, `no stacking context at ${n.localName}`);
  }
  // The inner clip is rounded: four arcs.
  assert.equal(String(style(inner).clipPath).match(/ A /g)?.length, 4);
  // A quarter-turned clip is a box in frame px: no wrapper.
  const quarter = dom(h(Group, {}, h(Group, { w: 100, h: 50, clip: true, transform: { rotate: 90 } }, h(Sprite, { src: "/s.png", blend: "screen" }))));
  assert.equal(style(one(quarter, "Sprite")).mixBlendMode, "screen");
  const box = find(quarter, "Group")[1] as DomNode;
  assert.deepEqual([style(box).left, style(box).top, style(box).width, style(box).height], [25, -25, 50, 100]);
});

void test("Group clip radius: border-radius on a box in frame px, per axis under a scale; clamped to half the shorter side; a bad radius is code 1", () => {
  const radius = (props: Record<string, unknown>) => style(one(dom(h(Group, { w: 100, h: 50, ...props }, h(Rect, { fill: "red" }))), "Group")).borderRadius;
  assert.equal(radius({ clip: { radius: 8 } }), 8);
  assert.equal(radius({ clip: { radius: 80 } }), 25);
  assert.equal(radius({ clip: { radius: 8 }, transform: { scale: { x: -2, y: 1 } } }), "16px / 8px");
  // A quarter turn swaps the axes of the scale.
  assert.equal(radius({ clip: { radius: 8 }, transform: { rotate: 90, scale: { x: 2, y: 1 } } }), "8px / 16px");
  assert.equal(radius({ clip: true }), undefined);
  assert.throws(() => dom(h(Group, { clip: { radius: -1 } })), code("OX_SCENE", /<Group> clip=/));
});

void test("box space: repeat, mask and Video under a rotation, skew or mirror draw in their box (the leaf carries the matrix); clipping groups nest without a limit", () => {
  const HostVideo = (): ReactNode => h("video");
  const under = (transform: Record<string, unknown>, child: ReactNode) => () => dom(h(Group, { w: 40, h: 20, transform }, child), { video: HostVideo });
  for (const transform of [{ rotate: 30 }, { rotate: 90 }, { rotate: 180 }, { skewX: 10 }, { scale: { x: -1, y: 1 } }, { scale: { x: 1, y: -2 } }, { scale: 0 }]) {
    const t = JSON.stringify(transform);
    assert.doesNotThrow(under(transform, h(Group, {}, h(Sprite, { src: "/x.png", repeat: true, mask: "/m.png" }), h(Video, { src: "/v.mp4", frame: 0, w: 4, h: 4 }))), t);
  }
  const nested = (n: number): ReactNode => (n === 0 ? h(Sprite, { src: "/x.png" }) : h(Group, { clip: true, transform: { rotate: 1 } }, nested(n - 1)));
  assert.equal(find(dom(nested(40)), "div").filter((n) => n.props["data-ox-clip"] !== undefined).length, 40);
});

void test("HTML elements and bare text outside Svg are code 1 with the element path, in a Group and at the root; hidden content is not checked", () => {
  assert.throws(() => dom(h(Group, {}, h(Rect, { fill: "red" }), h("div", null))), code("OX_SCENE", /<div> is not a 2D primitive: HTML is not supported.*, at Group\[0\] > div\[0\]$/));
  assert.throws(() => dom(h("span", null)), code("OX_SCENE", /<span> is not a 2D primitive.*, at span\[0\]$/));
  assert.throws(() => dom(h(Group, {}, "loose")), code("OX_SCENE", /text "loose" outside <Text> and <Svg>, at Group\[0\] > text\[0\]$/));
  assert.throws(() => dom(h(Group, {}, h(Group, {}, 42))), code("OX_SCENE", /text "42" outside/));
  // A component that renders HTML is refused as well (the check reads the committed tree).
  const Html = (): ReactNode => h("p", null, "hi");
  assert.throws(() => dom(h(Group, {}, h(Html))), code("OX_SCENE", /<p> is not a 2D primitive.*Group\[0\] > p\[0\]$/));
  // Inside a Video leaf the host's component may draw HTML.
  assert.doesNotThrow(() => dom(h(Video, { src: "/v.mp4", frame: 0, w: 4, h: 4 }), { video: () => h("div", null, h("video")) }));
});

void test("a Sprite or Video source that is not a staticFile address or a canvas is code 1, as natively; the host says what its staticFile builds", () => {
  const HostVideo = (): ReactNode => h("video");
  for (const src of ["data:image/png;base64,AAAA", "https://example.com/a.png", "//cdn/a.png", "a.png", "asset://a.png", "blob:x"]) {
    assert.throws(() => dom(h(Sprite, { src })), code("OX_SCENE", /<Sprite> src .*: a staticFile address or a canvas, at Sprite\[0\]$/), src);
    assert.throws(() => dom(h(Sprite, { src: "/x.png", mask: src })), code("OX_SCENE", /<Sprite> mask/), src);
    assert.throws(() => dom(h(Video, { src, frame: 0, w: 4, h: 4 }), { video: HostVideo }), code("OX_SCENE", /<Video> src .* is not a staticFile address/), src);
  }
  // A long data URL is cut in the message.
  assert.throws(() => dom(h(Sprite, { src: `data:image/png;base64,${"A".repeat(500)}` })), (e: unknown) => (e as Error).message.length < 200);
  const studio = (src: string): boolean => src.startsWith("/assets/");
  assert.doesNotThrow(() => dom(h(Sprite, { src: "/assets/a.png" }), { isStaticFile: studio }));
  assert.throws(() => dom(h(Sprite, { src: "/other/a.png" }), { isStaticFile: studio }), code("OX_SCENE"));
});

// ---- DOM vs native: the same geometry ----

/** A scene node both backends draw: a primitive with its props and children. */
interface Scene {
  readonly kind: "Group" | "Sprite" | "Video" | "Rect";
  readonly props: Record<string, unknown>;
  readonly children?: readonly Scene[];
}

const COMPONENTS = { Group, Sprite, Video, Rect } as const;
const toReact = (n: Scene): ReactNode => h(COMPONENTS[n.kind] as (p: Record<string, unknown>) => ReactNode, n.props, ...(n.children ?? []).map(toReact));
const toHost = (n: Scene): HostNode => ({ type: HOST[n.kind], props: n.props, children: (n.children ?? []).map(toHost), hidden: false });

type Pt = [number, number];
const mapPt = (m: readonly number[], [x, y]: Pt): Pt => [(m[0] ?? NaN) * x + (m[2] ?? NaN) * y + (m[4] ?? NaN), (m[1] ?? NaN) * x + (m[3] ?? NaN) * y + (m[5] ?? NaN)];
const inverse = (m: readonly number[]): number[] => {
  const [a = NaN, b = NaN, c = NaN, d = NaN, e = NaN, f = NaN] = m;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
};
const cssNumbers = (css: unknown): number[] => (/^matrix\((.*)\)$/.exec(String(css))?.[1] ?? "1,0,0,1,0,0").split(",").map(Number);

/** The native layer's normalized box position `(u, v)` in output px (`dst_rect`, `box_transform`). */
const nativeBoxPoint = (l: FrameLayer, uv: Pt): Pt => {
  const [x = NaN, y = NaN, w = NaN, hh = NaN] = l.dst_rect;
  const [rx, ry] = mapPt(inverse(l.box_transform ?? [1, 0, 0, 1, 0, 0]), uv);
  return [x + rx * w, y + ry * hh];
};

/** The DOM leaf's box px `p` in frame px: the containers' offsets (the base, a translation) and the leaf's matrix. */
const domPoint = (leaf: DomNode, p: Pt): Pt => {
  let [x, y] = mapPt(cssNumbers(style(leaf).transform), p);
  for (let n = leaf.parentElement; n !== null; n = n.parentElement) {
    x += Number(style(n).left ?? 0);
    y += Number(style(n).top ?? 0);
  }
  return [x, y];
};

const nativeOptions = {
  width: 320, height: 180, measureText, reportFont: () => undefined,
  canvases: canvasHandles(null),
};

/** An SVG element both backends draw inside an `Svg`. */
interface SvgEl {
  readonly type: string;
  readonly props?: Record<string, unknown>;
  readonly children?: readonly SvgEl[];
}
const svgReact = (e: SvgEl): ReactNode => h(e.type, e.props ?? null, ...(e.children ?? []).map(svgReact));
const svgHost = (e: SvgEl): HostNode => ({ type: e.type, props: e.props ?? {}, children: (e.children ?? []).map(svgHost), hidden: false });

void test("a #id reference whose target is outside its own Svg is code 1 with the same element path in DOM and native", () => {
  /** The message each backend refuses `svgs` with (one `Svg` per entry, under a `Group`, a Rect between them), or null. */
  const both = (svgs: readonly (readonly SvgEl[])[]): [string | null, string | null] => {
    const react = h(Group, {}, ...svgs.flatMap((kids, i) => [...(i > 0 ? [h(Rect, { fill: "red", stroke: "blue" })] : []), h(Svg, {}, ...kids.map(svgReact))]));
    const host: HostNode = {
      type: HOST.Group, props: {}, hidden: false,
      children: svgs.flatMap((kids, i) => [
        ...(i > 0 ? [{ type: HOST.Rect, props: { fill: "red", stroke: "blue" }, children: [], hidden: false }] : []),
        { type: HOST.Svg, props: {}, children: kids.map(svgHost), hidden: false },
      ]),
    };
    const message = (f: () => unknown): string | null => {
      try {
        f();
        return null;
      } catch (e) {
        assert.equal((e as { code?: unknown }).code, "OX_SCENE", (e as Error).message);
        return (e as Error).message;
      }
    };
    return [message(() => dom(react)), message(() => buildPacket([host], nativeOptions))];
  };
  const refused = (svgs: readonly (readonly SvgEl[])[], at: RegExp): void => {
    const [d, n] = both(svgs);
    assert.ok(d !== null && at.test(d), `DOM: ${String(d)}`);
    assert.equal(n, d);
  };
  const defs = (id: string): SvgEl => ({ type: "defs", children: [{ type: "linearGradient", props: { id }, children: [{ type: "stop", props: { offset: 0, stopColor: "red" } }] }] });
  // A `<use>`/`href="#id"` to an element of another Svg, in either direction, and `url(#id)` in a paint or clip.
  refused([[{ type: "g", props: { id: "a" } }], [{ type: "g", children: [{ type: "use", props: { href: "#a" } }] }]],
    /^<use> href "#a" refers to an element outside its own <Svg>.*, at Group\[0\] > Svg\[1\] > g\[0\] > use\[0\]$/);
  refused([[{ type: "use", props: { xlinkHref: "#b", id: "u" } }], [{ type: "path", props: { id: "b", d: "M0 0H4" } }]],
    /^<use> xlink:href "#b" refers .*, at Group\[0\] > Svg\[0\] > use#u$/);
  refused([[defs("g1")], [{ type: "rect", props: { width: 4, height: 4, fill: "url(#g1)" } }]],
    /^<rect> fill "url\(#g1\)" refers .*, at Group\[0\] > Svg\[1\] > rect\[0\]$/);
  refused([[{ type: "clipPath", props: { id: "c" }, children: [{ type: "rect", props: { width: 2, height: 2 } }] }], [{ type: "rect", props: { width: 4, height: 4, clipPath: "url('#c')" } }]],
    /^<rect> clip-path "url\('#c'\)" refers .*Svg\[1\] > rect\[0\]$/);
  refused([[{ type: "clipPath", props: { id: "c" }, children: [{ type: "rect", props: { width: 2, height: 2 } }] }], [{ type: "rect", props: { width: 4, height: 4, clipPath: "URL(' #c ')" } }]],
    /^<rect> clip-path "URL\(' #c '\)" refers .*Svg\[1\] > rect\[0\]$/);
  refused([[defs("g2")], [{ type: "linearGradient", props: { id: "g3", href: "#g2" } }]], /^<linearGradient> href "#g2" refers .*> linearGradient#g3$/);
  refused([[{ type: "text", children: [{ type: "textPath", props: { href: "#p" } }] }], [{ type: "path", props: { id: "p", d: "M0 0H4" } }]],
    /^<textPath> href "#p" refers .*Svg\[0\] > text\[0\] > textPath\[0\]$/);
  // The backend's own ids are never a scene's target.
  refused([[{ type: "rect", props: { width: 4, height: 4, filter: "url(#bf2d-0)" } }]], /^<rect> filter "url\(#bf2d-0\)" refers .*Svg\[0\] > rect\[0\]$/);
  // A <use> cycle: the same message and element path in both backends (the native backend checks it in its lowering
  // with the DOM's function, before the rasterizer's own check, which names a flat path).
  refused([[{ type: "g", props: { id: "a" }, children: [{ type: "rect", props: { width: 4, height: 4 } }, { type: "use", props: { href: "#a" } }] }]],
    /^<use> href "#a" is in a reference cycle, at Group\[0\] > Svg\[0\] > g#a > use\[0\]$/);
  refused([[{ type: "defs", children: [{ type: "g", props: { id: "a" }, children: [{ type: "use", props: { xlinkHref: "#b" } }] }, { type: "g", props: { id: "b" }, children: [{ type: "use", props: { href: "#a" } }] }] }]],
    /^<use> href "#b" is in a reference cycle, at Group\[0\] > Svg\[0\] > defs\[0\] > g#a > use\[0\]$/);
  refused([[{ type: "use", props: { id: "x", href: "#a" } }, { type: "g", props: { id: "a" }, children: [{ type: "use", props: { id: "y", href: "#a" } }] }]],
    /is in a reference cycle, at .*> g#a > use#y$/);
  // A cross-Svg cycle is refused at its first reference, not as a cycle.
  refused([[{ type: "g", props: { id: "a" }, children: [{ type: "use", props: { href: "#b" } }] }], [{ type: "g", props: { id: "b" }, children: [{ type: "use", props: { href: "#a" } }] }]],
    /^<use> href "#b" refers .*Svg\[0\] > g#a > use\[0\]$/);
  // Within its own Svg it draws in both; a reference to no element, a link and descriptive content are not refused.
  assert.deepEqual(both([[defs("g4"), { type: "g", props: { id: "a" } }, { type: "use", props: { href: "#a" } }, { type: "rect", props: { width: 4, height: 4, fill: "url(#g4)" } }], [{ type: "use", props: { href: "#nothing" } }]]), [null, null]);
  assert.deepEqual(both([[{ type: "g", props: { id: "a" } }], [{ type: "a", props: { href: "#a" } }, { type: "title", children: [{ type: "use", props: { href: "#a" } }] }]]), [null, null]);
  const drawn = dom(h(Group, {}, h(Svg, {}, h("g", { id: "a" }, h("rect", { width: 4, height: 4 })), h("use", { href: "#a" }))));
  assert.equal(find(drawn, "use").length, 1);
  const packet = buildPacket([svgHost({ type: HOST.Svg, children: [{ type: "g", props: { id: "a" }, children: [{ type: "rect", props: { width: 4, height: 4 } }] }, { type: "use", props: { href: "#a" } }] })], nativeOptions);
  assert.match(new TextDecoder().decode(packet.layers[0]?.bytes), /<g id="a"><rect width="4" height="4"\/><\/g><use href="#a"\/>/);
});

void test("Svg content a Suspense boundary hides is not in the frame in both backends: a hidden sibling before a <use> cycle leaves its path the same", () => {
  const at = /^<use> href "#a" is in a reference cycle, at Group\[0\] > Svg\[0\] > g#a > g\[0\] > use\[0\]$/;
  // DOM: the boundary shows its `g`, then suspends in the next frame, which hides it (display: none) and adds the cycle.
  const never = new Promise<void>(() => undefined);
  const Never = (): ReactNode => {
    use(never);
    return null;
  };
  const frame = (late: boolean): ReactNode => h(DomBackend, { width: 32, height: 32, measureText }, h(Group, {}, h(Svg, {},
    h("g", { id: "a" }, h(Suspense, { fallback: null }, h("g", null, h("rect", { width: 1, height: 1 })), late ? h(Never) : null),
      late ? h("g", null, h("use", { href: "#a" })) : null))));
  let message: string | null = null;
  try {
    renderFrames([frame(false), frame(true)]);
  } catch (e) {
    message = (e as Error).message;
  }
  assert.match(String(message), at);
  // Native: the same tree with the hidden host node.
  const node = (type: string, props: Record<string, unknown>, children: HostNode[], hidden = false): HostNode => ({ type, props, children, hidden });
  const host = node(HOST.Group, {}, [node(HOST.Svg, {}, [node("g", { id: "a" }, [
    node("g", {}, [node("rect", { width: 1, height: 1 }, [])], true),
    node("g", {}, [node("use", { href: "#a" }, [])]),
  ])])]);
  assert.throws(() => buildPacket([host], nativeOptions), (e: unknown) => (e as Error).message === message);
});

void test("DOM and native draw the same box space: the turned, skewed and mirrored box of a Sprite and a Video, and each clip of the stack with its radius", () => {
  const icon = Object.assign(canvas(8, 8), { getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray(256) }) }) });
  for (const [name, transforms] of [
    ["turned and skewed", [{ rotate: 30 }, { rotate: -75, skewX: 15 }]],
    ["mirrored and quarter-turned", [{ scale: { x: -2, y: 1 } }, { rotate: 90 }]],
    ["turned in a mirror", [{ scale: { x: 1, y: -1 } }, { rotate: 20 }]],
  ] as const) {
    const scene: Scene = {
      kind: "Group", props: { x: 40, y: 30, w: 120, h: 80, transform: transforms[0], clip: { radius: 10 } }, children: [{
        kind: "Group", props: { x: 10, y: 10, w: 60, h: 40, transform: transforms[1], clip: true }, children: [
          { kind: "Sprite", props: { src: icon, mask: icon, repeat: true, uv: { x: 0, y: 0, w: 16, h: 16 } } },
          { kind: "Video", props: { src: "asset://v.mp4", frame: 0, w: 30, h: 20 } },
        ],
      }],
    };
    const packet = buildPacket([toHost(scene)], nativeOptions);
    const nodes = dom(toReact(scene), { video: () => h("video"), isStaticFile: (s) => s.startsWith("asset://") });
    const leaves = [[one(nodes, "Sprite"), 60, 40], [one(nodes, "Video"), 30, 20]] as const;
    assert.equal(packet.layers.length, 2, name);
    packet.layers.forEach((layer, i) => {
      const entry = leaves[i];
      assert.ok(entry !== undefined);
      const [leaf, w, hh] = entry;
      // The box's corners.
      for (const uv of [[0, 0], [1, 0], [0, 1], [1, 1]] as Pt[])
        close(nativeBoxPoint(layer, uv), domPoint(leaf, [uv[0] * w, uv[1] * hh]), 1e-4);
      // Each clip of the stack: native maps its box back to output px; DOM draws it as a box in frame px (a mirror
      // or quarter turn) or a clip-path wrapper.
      const stack = layer.clip ?? [];
      assert.equal(stack.length, 2, name);
      const wrappers: DomNode[] = [];
      for (let n = leaf.parentElement; n?.props["data-ox-clip"] !== undefined; n = n.parentElement) wrappers.unshift(n);
      const boxes = find(nodes, "Group").filter((g) => style(g).overflow === "hidden");
      let wrapperIndex = 0;
      let boxIndex = 0;
      stack.forEach((c) => {
        const [cw = NaN, ch = NaN] = c.size;
        const corner = (x: number, y: number): Pt => mapPt(inverse(c.transform), [x, y]);
        const r = c.radius;
        const native = r > 0
          ? [corner(r, 0), corner(cw - r, 0), corner(cw, r), corner(cw, ch - r), corner(cw - r, ch), corner(r, ch), corner(0, ch - r), corner(0, r), corner(r, 0)]
          : [corner(0, 0), corner(cw, 0), corner(cw, ch), corner(0, ch)];
        const turned = Math.abs(c.transform[1] ?? 0) > 1e-9 && Math.abs(c.transform[0] ?? 0) > 1e-9 || Math.abs(c.transform[2] ?? 0) > 1e-9 && Math.abs(c.transform[3] ?? 0) > 1e-9;
        if (turned) {
          const wrapper = wrappers[wrapperIndex++];
          assert.ok(wrapper !== undefined, name);
          const base = domPoint(wrapper, [0, 0]);
          const points = pathPoints(style(wrapper).clipPath);
          close(points, native.flatMap(([x, y]) => [x - base[0], y - base[1]]), 1e-4);
          // Each corner arc is the image of the radius-r circle under the clip's linear part L:
          // R(angle)·diag(rx², ry²)·R(angle)ᵀ = r²·L·Lᵀ, and the sweep follows the sign of det L.
          const [a = NaN, b = NaN, cc = NaN, d = NaN] = inverse(c.transform);
          const arcs = arcsOf(style(wrapper).clipPath);
          assert.equal(arcs.length, r > 0 ? 4 : 0, name);
          for (const [rx = NaN, ry = NaN, angle = NaN, , sweep] of arcs) {
            const t = (angle * Math.PI) / 180;
            const [co, si] = [Math.cos(t), Math.sin(t)];
            const ellipse = [co * co * rx * rx + si * si * ry * ry, co * si * (rx * rx - ry * ry), si * si * rx * rx + co * co * ry * ry];
            close(ellipse, [r * r * (a * a + cc * cc), r * r * (a * b + cc * d), r * r * (b * b + d * d)], 1e-3);
            assert.equal(sweep, a * d - b * cc > 0 ? 1 : 0, name);
          }
        } else {
          const box = boxes[boxIndex++];
          assert.ok(box !== undefined, name);
          // The box element's own offset, then its containers'.
          const [px, py] = domPoint(box, [0, 0]);
          const [x0, y0] = [px + Number(style(box).left), py + Number(style(box).top)];
          const xs = native.map((p) => p[0]);
          const ys = native.map((p) => p[1]);
          close([x0, y0, x0 + Number(style(box).width), y0 + Number(style(box).height)], [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], 1e-4);
          if (r > 0) {
            // The radius per frame axis: the forward matrix's column sums (a mirror or quarter turn, scaled).
            const f = inverse(c.transform);
            const rx = r * (Math.abs(f[0] ?? NaN) + Math.abs(f[2] ?? NaN));
            const ry = r * (Math.abs(f[1] ?? NaN) + Math.abs(f[3] ?? NaN));
            assert.equal(style(box).borderRadius, Math.abs(rx - ry) < 1e-9 ? rx : `${String(rx)}px / ${String(ry)}px`, name);
          }
        }
      });
    });
  }
});

void test("DOM and native place a Sprite's source and mask alike: fit, srcTransform and the cutout map the same source points to the same frame px, and the mask covers the same box", () => {
  const icon = Object.assign(canvas(8, 8), { getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray(256) }) }) });
  for (const transform of [{ rotate: 30 }, { scale: { x: -1, y: 1 }, skewX: 20 }]) {
    const name = JSON.stringify(transform);
    const scene: Scene = {
      kind: "Group", props: { x: 50, y: 20, w: 120, h: 60, transform }, children: [{
        kind: "Sprite", props: { src: icon, mask: icon, fit: "contain", uv: { x: 2, y: 0, w: 4, h: 8 }, srcTransform: { rotate: 20, scale: 0.8 } },
      }],
    };
    const [layer] = buildPacket([toHost(scene)], nativeOptions).layers;
    const nodes = dom(toReact(scene), { video: () => h("video") });
    const leaf = one(nodes, "Sprite");
    assert.ok(layer?.sprite !== undefined, name);
    // Native: a source point at normalized t of the cutout lies at box position transform⁻¹(t).
    const native = (t: Pt): Pt => nativeBoxPoint(layer, mapPt(inverse(layer.sprite?.transform ?? []), t));
    // DOM: the cutout `<svg>` (its x, y, width, height in the leaf's px) under the srcTransform `<g>`.
    const cutout = find([leaf], "svg").find((n) => n !== leaf);
    assert.ok(cutout !== undefined, name);
    const g = cutout.parentElement as DomNode;
    const moved = cssNumbers(g.props.transform);
    const [x, y, w, hh] = ["x", "y", "width", "height"].map((k) => Number(cutout.props[k]));
    const dom2 = (t: Pt): Pt => domPoint(leaf, mapPt(moved, [(x ?? NaN) + t[0] * (w ?? NaN), (y ?? NaN) + t[1] * (hh ?? NaN)]));
    for (const t of [[0, 0], [1, 0], [0, 1], [0.5, 0.25]] as Pt[]) close(native(t), dom2(t), 1e-4);
    // The mask: DOM draws it on the rectangle of its `<image>`, native over the layer's box.
    const mask = find([leaf], "mask")[0]?.children[0];
    assert.ok(mask !== undefined, name);
    const [mx, my, mw, mh] = ["x", "y", "width", "height"].map((k) => Number(mask.props[k]));
    for (const uv of [[0, 0], [1, 0], [0, 1], [1, 1]] as Pt[])
      close(nativeBoxPoint(layer, uv), domPoint(leaf, [(mx ?? NaN) + uv[0] * (mw ?? NaN), (my ?? NaN) + uv[1] * (mh ?? NaN)]), 1e-4);
  }
});

void test("Stage: drawn through the host's stage slot as a layer with its box's matrix, under a moved group; the host's subtree (canvas, wrappers) is not refused", () => {
  const seen: DomStageProps[] = [];
  const HostStage = (props: DomStageProps): ReactNode => {
    seen.push(props);
    // As a host may: its own wrappers (the grade's CSS) around the 3D canvas, none of them primitives.
    return h("div", { style: { filter: "saturate(1.2)" } }, h("canvas", null), h("div", { className: "vignette" }));
  };
  const grade = { saturate: 1.2 };
  const nodes = dom(h(Group, { x: 10, y: 20, transform: { scale: 2, origin: { x: 0, y: 0 } } },
    h(Stage, { width: 64, height: 36, grade }, h("mesh", null))), { stage: HostStage });
  assert.equal(seen.length, 1);
  const props = seen[0] as DomStageProps;
  assert.equal(props.width, 64);
  assert.equal(props.height, 36);
  assert.equal(props.grade, grade);
  const box = one(nodes, "Stage");
  assert.equal(box.localName, "div");
  assert.deepEqual({ ...style(box), transform: undefined }, { position: "absolute", left: 0, top: 0, transformOrigin: "0 0", transform: undefined, width: 64, height: 36 });
  matrix(style(box).transform, [2, 0, 0, 2, 10, 20]);
  assert.equal(find(box.nodes, "canvas").length, 1);
  // At the root without a group: no transform; turned and mirrored, the layer carries the whole matrix.
  assert.equal(style(one(dom(h(Stage, { width: 4, height: 4 }), { stage: HostStage }), "Stage")).transform, undefined);
  const turned = dom(h(Group, { w: 4, h: 4, transform: { rotate: 90, scale: { x: -1, y: 1 } } }, h(Stage, { width: 4, height: 4 })), { stage: HostStage });
  matrix(style(one(turned, "Stage")).transform, [0, -1, -1, 0, 4, 4]);
  // Without the host's stage slot: code 2, as a Video without its component.
  assert.throws(() => dom(h(Stage, { width: 4, height: 4 })), code("OX_USAGE", /needs the host's stage slot \(<DomBackend stage>.*, at Stage\[0\]$/));
  // It counts as one layer for the group depth, beside the other layers.
  assert.doesNotThrow(() => dom(h(Group, { opacity: 0.5 }, h(Stage, { width: 4, height: 4 }), h(Rect, { fill: "red" })), { stage: HostStage }));
});

void test("a style prop on a primitive is code 1 with the element path in the DOM backend too, never ignored", () => {
  const HostVideo = (): ReactNode => h("video", null);
  const HostStage = (): ReactNode => h("canvas", null);
  /** `props` with a `style`, which no primitive's props type has. */
  const styled = <P extends object,>(props: P, style: object | undefined): P => ({ ...props, style });
  const leaves: [string, ReactNode][] = [
    ["Rect", h(Rect, styled({ fill: "red" }, { opacity: 0.5 }))],
    ["Sprite", h(Sprite, styled({ src: "/a.png" }, {}))],
    ["Text", h(Text, styled({ text: "x" }, { color: "red" }))],
    ["Svg", h(Svg, styled({}, { background: "red" }))],
    ["Video", h(Video, styled({ src: "/v.mp4", frame: 0, w: 4, h: 4 }, {}))],
    ["Stage", h(Stage, styled({ width: 4, height: 4 }, {}))],
  ];
  for (const [name, leaf] of leaves) {
    assert.throws(() => dom(h(Group, { x: 4 }, leaf, h(Rect, { fill: "blue" })), { video: HostVideo, stage: HostStage }),
      code("OX_SCENE", new RegExp(`the style prop is refused on <${name}>: no primitive takes one; .*, at Group\\[0\\] > ${name}\\[0\\]$`)), name);
  }
  assert.throws(() => dom(h(Group, styled({}, { background: "#000" }), h(Rect, { fill: "red" }))),
    code("OX_SCENE", /the style prop is refused on <Group>.*, at Group\[0\]$/));
  // Also where the primitive would draw nothing.
  assert.throws(() => dom(h(Group, styled({ opacity: 0 }, {}))), code("OX_SCENE", /refused on <Group>.*, at Group\[0\]$/));
  assert.throws(() => dom(h(Rect, styled({}, {}))), code("OX_SCENE", /refused on <Rect>.*, at Rect\[0\]$/));
  assert.doesNotThrow(() => dom(h(Group, styled({}, undefined), h(Rect, { fill: "red" }))));
});

/** A `mountDom` element as written. */
const writtenModel = (n: FakeNode): Written | string =>
  n.text ?? { tag: n.localName, ns: n.namespaceURI, attrs: [...n.attrs], children: n.childNodes.map(writtenModel) };

/** The per-root id prefixes normalised: `bf2d-<root>-` for both. */
function normaliseIds(tree: Written | string): unknown {
  const fix = (v: string): string => v.replace(/bf2d-\d+-/g, "bf2d-R-");
  const walk = (t: Written | string): unknown =>
    typeof t === "string" ? t : { ...t, attrs: t.attrs.map(([k, v]) => [k, fix(v)]), children: t.children.map(walk) };
  return walk(tree);
}

void test("DomBackend draws the model of its React children with mountDom: the DOM it writes is mountDom's for the same plain model, every element's tag, namespace, attributes in order and texts, only the per-root id prefixes normalised", () => {
  const react = h(DomBackend, { width: 320, height: 180, measureText, loadImage: sizes({ "/a.png": { width: 8, height: 4 } }), readImage: pngBytes, cutImage: cuts },
    h(Group, { x: 10, y: 20, w: 100, h: 50, transform: { rotate: 30 }, clip: { radius: 4 } },
      h(Rect, { fill: "red", radius: 2 }), h(Text, { text: "ab\ncd", shadow: { blur: 2, color: "black" }, align: "center" }),
      h(Sprite, { src: "/a.png", fit: "contain", blend: "screen", uv: { x: 0, y: 0, w: 4, h: 4 }, tint: "rgba(255,0,0,0.5)", mask: "/a.png", nearest: true })),
    h(Group, { x: 4, y: 4, w: 50, h: 50, clip: { radius: 3 }, opacity: 0.5 },
      h(Svg, { viewBox: "0 0 10 10" }, h("defs", null, h("linearGradient", { id: "g" }, h("stop", { offset: 0, stopColor: "red" }))),
        h("circle", { cx: 5, cy: 5, r: 5, strokeWidth: 2, fill: "url(#g)" }), h("text", { xmlSpace: "preserve" }, "a < b")),
      h(Rect, { fill: { stops: [{ offset: 0, color: "red" }, { offset: 1, color: "rgba(0,0,255,0.5)" }] }, stroke: "white", strokeWidth: 2 }),
      h(Sprite, { src: "/a.png", repeat: true, srcTransform: { rotate: 10 } })));
  const model: Node2D[] = [
    { kind: "Group", x: 10, y: 20, w: 100, h: 50, transform: { rotate: 30 }, clip: { radius: 4 }, children: [
      { kind: "Rect", fill: "red", radius: 2 }, { kind: "Text", text: "ab\ncd", shadow: { blur: 2, color: "black" }, align: "center" },
      { kind: "Sprite", src: "/a.png", fit: "contain", blend: "screen", uv: { x: 0, y: 0, w: 4, h: 4 }, tint: "rgba(255,0,0,0.5)", mask: "/a.png", nearest: true },
    ] },
    { kind: "Group", x: 4, y: 4, w: 50, h: 50, clip: { radius: 3 }, opacity: 0.5, children: [
      { kind: "Svg", viewBox: "0 0 10 10", children: [
        { type: "defs", children: [{ type: "linearGradient", attributes: { id: "g" }, children: [{ type: "stop", attributes: { offset: 0, stopColor: "red" } }] }] },
        { type: "circle", attributes: { cx: 5, cy: 5, r: 5, strokeWidth: 2, fill: "url(#g)" } },
        { type: "text", attributes: { xmlSpace: "preserve" }, children: ["a < b"] },
      ] },
      { kind: "Rect", fill: { stops: [{ offset: 0, color: "red" }, { offset: 1, color: "rgba(0,0,255,0.5)" }] }, stroke: "white", strokeWidth: 2 },
      { kind: "Sprite", src: "/a.png", repeat: true, srcTransform: { rotate: 10 } },
    ] },
  ];
  const root = rootOf(render(react));
  const c = fakeContainer();
  assert.equal(mountDom(model, c, { width: 320, height: 180, measureText, loadImage: sizes({ "/a.png": { width: 8, height: 4 } }), readImage: pngBytes, cutImage: cuts }).pending.length, 0);
  assert.deepEqual(normaliseIds(written(root)), normaliseIds(writtenModel(c.childNodes[0] as FakeNode)));
});

// ---- The react-dom mount: contexts, suspensions and readiness, slots ----

const Theme = createContext("none");

void test("scene contexts reach the components under DomBackend: a context provided above it and one provided inside the scene", () => {
  const Painted = (): ReactNode => h(Rect, { fill: useContext(Theme) });
  const above = render(h(Theme, { value: "red" }, h(DomBackend, { width: 8, height: 8, measureText }, h(Group, {}, h(Painted)))));
  assert.equal(one(above, "rect").props.fill, "rgb(255,0,0)");
  const inside = dom(h(Theme, { value: "blue" }, h(Group, {}, h(Painted))));
  assert.equal(one(inside, "rect").props.fill, "rgb(0,0,255)");
  // A change of the outer value draws the next frame with it.
  const frames = mount(h(Theme, { value: "red" }, h(DomBackend, { width: 8, height: 8, measureText }, h(Painted))));
  frames.update(h(Theme, { value: "lime" }, h(DomBackend, { width: 8, height: 8, measureText }, h(Painted))));
  assert.equal(one(frames.nodes, "rect").props.fill, "rgb(0,255,0)");
  assert.deepEqual(frames.errors, []);
});

void test("a suspension in the scene that no Suspense inside DomBackend catches holds the outer tree (its fallback shows, the frame is not drawn) until it resolves; then the frame draws", async () => {
  const { promise: late, resolve } = Promise.withResolvers<string>();
  const Late = (): ReactNode => h(Rect, { fill: use(late) });
  const nodes = render(h(Suspense, { fallback: h("p") }, h(DomBackend, { width: 8, height: 8, measureText }, h(Group, {}, h(Rect, { fill: "blue" }), h(Late)))));
  const visible = (name: string): DomNode[] => find(nodes, name).filter(shown);
  assert.equal(visible("p").length, 1);
  assert.equal(visible("Rect").length, 0);
  resolve("red");
  for (let i = 0; i < 100 && visible("Rect").length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(visible("rect").map((r) => r.props.fill), ["rgb(0,0,255)", "rgb(255,0,0)"]);
  assert.equal(visible("p").length, 0);
  // A Suspense of the scene catches its own suspension: its fallback is drawn and the outer tree is not held.
  const own = render(h(Suspense, { fallback: h("p") }, h(DomBackend, { width: 8, height: 8, measureText },
    h(Suspense, { fallback: h(Rect, { fill: "lime" }) }, h(() => h(Rect, { fill: use(new Promise<string>(() => undefined)) }))))));
  assert.equal(find(own, "p").filter(shown).length, 0);
  assert.deepEqual(find(own, "rect").filter(shown).map((r) => r.props.fill), ["rgb(0,255,0)"]);
});

void test("a frame whose readiness settles in waves draws as soon as its last wave settles: no Suspense reveal throttle (300 ms after a fallback) delays a wave, in the host's tree or in the backend's own root", async () => {
  // React throttles a Suspense reveal to 300 ms after the last fallback shown (a screen's pacing); every wave of a
  // first frame shows one, so the throttle would add 300 ms per wave.
  const later = <T,>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => { resolve(value); }, 1));
  /** Milliseconds from `start` until `ok` (polled up to 2 s, so a throttled frame shows its delay). */
  const drawnAfter = async (start: number, ok: () => boolean): Promise<number> => {
    for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ok(), "the frame was not drawn within 2 s");
    return performance.now() - start;
  };
  // The host's tree: a `Sprite` cutout waits in two waves, its file (read, sniffed, loaded), then its cut; each wave
  // suspends `DomBackend` again after the commit that drew the wave before.
  let start = performance.now();
  const sprite = render(h(Suspense, { fallback: h("p") }, h(DomBackend, {
    width: 32, height: 32, measureText,
    readImage: () => later(PNG),
    loadImage: (href: string) => later(cutSize(href) ?? { width: 64, height: 32 }),
    cutImage: (href: string, x: number, y: number, w: number, hh: number) => later(`${href}#${String(x)},${String(y)},${String(w)},${String(hh)}`),
  }, h(Sprite, { src: "/waves.png", uv: { x: 0, y: 0, w: 8, h: 8 } }))));
  const spriteMs = await drawnAfter(start, () => find(sprite, "image").filter(shown).length === 1);
  assert.deepEqual(find(sprite, "image").filter(shown).map((n) => n.props.href), ["/waves.png#0,0,8,8"]);
  assert.equal(find(sprite, "p").filter(shown).length, 0);
  // The backend's own root: a suspension of the scene no Suspense inside `DomBackend` catches.
  const Late = ({ fill }: { readonly fill: Promise<string> }): ReactNode => h(Rect, { fill: use(fill) });
  start = performance.now();
  const scene = render(h(Suspense, { fallback: h("p") }, h(DomBackend, { width: 8, height: 8, measureText }, h(Late, { fill: later("red") }))));
  const sceneMs = await drawnAfter(start, () => find(scene, "rect").filter(shown).length === 1);
  assert.deepEqual(find(scene, "rect").filter(shown).map((r) => r.props.fill), ["rgb(255,0,0)"]);
  // A few ms of work each; throttled, 600 ms (two waves) and 300 ms.
  assert.ok(spriteMs < 150 && sceneMs < 150, `drawn after ${spriteMs.toFixed(0)} ms (Sprite, two waves) and ${sceneMs.toFixed(0)} ms (a suspension in the scene)`);
});

void test("Video and Stage slots are portals of the host components: their content keeps its state across frames and sees the contexts at the primitive's place in the scene", () => {
  const mounted: string[] = [];
  const HostVideo = (props: DomVideoProps): ReactNode => {
    const [id] = useState(() => `v${String(mounted.length)}`);
    useEffect(() => { mounted.push(id); }, [id]);
    return h("video", { "data-id": id, "data-frame": props.frame, "data-theme": useContext(Theme) });
  };
  const HostStage = (props: DomStageProps): ReactNode => {
    const [id] = useState(() => `s${String(mounted.length)}`);
    useEffect(() => { mounted.push(id); }, [id]);
    return h("canvas", { "data-id": id, "data-theme": useContext(Theme) }, props.children);
  };
  const Mesh = (): ReactNode => h("mesh", { "data-theme": useContext(Theme) });
  const frame = (f: number): ReactNode => h(DomBackend, { width: 64, height: 36, measureText, video: HostVideo, stage: HostStage },
    h(Theme, { value: "scene" }, h(Group, { x: f },
      h(Video, { src: "/v.mp4", frame: f, w: 8, h: 8 }),
      h(Stage, { width: 16, height: 9 }, h(Mesh)))));
  const host = mount(frame(0));
  host.update(frame(1));
  host.update(frame(2));
  assert.deepEqual(host.errors, []);
  const video = one(host.nodes, "video");
  assert.deepEqual([video.props["data-frame"], video.props["data-theme"]], [2, "scene"]);
  assert.equal(one(host.nodes, "canvas").props["data-theme"], "scene");
  assert.equal(one(host.nodes, "mesh").props["data-theme"], "scene");
  // One mount each across the three frames; each in its layer of the frame drawn last.
  assert.equal(new Set(mounted).size, 2);
  assert.ok(find([one(host.nodes, "Video")], "video").length === 1 && find([one(host.nodes, "Stage")], "canvas").length === 1);
});

void test("DomBackend's next frame patches the previous one: the Video and Stage layers stay, their slot elements are put back into them (no remount), only the change is written", () => {
  const HostVideo = (props: DomVideoProps): ReactNode => h("video", { "data-frame": props.frame });
  const HostStage = (props: DomStageProps): ReactNode => h("canvas", null, props.children);
  const frame = (x: number, fill: string): ReactNode => h(DomBackend, { width: 64, height: 36, measureText, video: HostVideo, stage: HostStage },
    h(Group, { x }, h(Rect, { fill }), h(Video, { src: "/v.mp4", frame: 0, w: 8, h: 8 }), h(Stage, { width: 16, height: 9 })));
  const host = mount(frame(0, "red"));
  const layers = [one(host.nodes, "Video"), one(host.nodes, "Stage")];
  const slots = layers.map((l) => l.nodes[0] as DomNode);
  const rect = one(host.nodes, "rect");
  const log = rect.ownerDocument.log;
  log.length = 0;
  host.update(frame(0, "red"));
  // Each layer is given to its fill empty, as in a fresh mount: the slot element moves out and back in, nothing is created.
  const moves = ["remove", "insert", "remove", "insert"];
  assert.deepEqual(log, moves, "an identical frame creates nothing");
  log.length = 0;
  host.update(frame(0, "blue"));
  host.update(frame(3, "blue"));
  assert.deepEqual(log, [...moves, ...moves]);
  assert.deepEqual(host.errors, []);
  assert.equal(one(host.nodes, "rect"), rect);
  assert.equal(rect.props.fill, "rgb(0,0,255)");
  assert.deepEqual([one(host.nodes, "Video"), one(host.nodes, "Stage")], layers);
  assert.ok(slots.every((s, i) => s.parentElement === layers[i]), "each slot element in its layer");
  matrix(style(layers[0] as DomNode).transform, [1, 0, 0, 1, 3, 0]);
});

void test("@oxtrope/2d's own Video host element under DomBackend draws through the host's video component too, kept across frames by its order", () => {
  const mounted: string[] = [];
  const HostVideo = (props: DomVideoProps): ReactNode => {
    const [id] = useState(() => `v${String(mounted.length)}`);
    useEffect(() => { mounted.push(id); }, [id]);
    return h("video", { "data-id": id, "data-frame": props.frame });
  };
  const frame = (f: number): ReactNode => h(DomBackend, { width: 64, height: 36, measureText, video: HostVideo }, h(PlainVideo, { src: "/v.mp4", frame: f, w: 8, h: 8 }));
  const host = mount(frame(0));
  host.update(frame(1));
  assert.deepEqual(host.errors, []);
  assert.equal(one(host.nodes, "video").props["data-frame"], 1);
  assert.deepEqual(mounted, ["v0"]);
});

void test("a commit inside the frame (a component's own state) that adds a Sprite whose image is pending never shows a frame without it: the previous frame stays until the outer tree holds, then the complete frame draws", async () => {
  const { promise: image, resolve } = Promise.withResolvers<SourceSize>();
  let turnOn = (): void => undefined;
  const Scene = (): ReactNode => {
    const [on, setOn] = useState(false);
    turnOn = () => { setOn(true); };
    return on ? [h(Rect, { key: "r", fill: "blue" }), h(Sprite, { key: "s", src: "/a.png" })] : h(Rect, { fill: "red" });
  };
  const host = mount(h(Suspense, { fallback: h("p") }, h(DomBackend, { width: 8, height: 8, measureText, loadImage: () => image, readImage: pngBytes }, h(Scene))));
  const state = () => ({
    fallback: find(host.nodes, "p").filter(shown).length,
    fills: find(host.nodes, "rect").filter(shown).map((n) => n.props.fill),
    sprites: find(host.nodes, "Sprite").filter(shown).length,
  });
  assert.deepEqual(state(), { fallback: 0, fills: ["rgb(255,0,0)"], sprites: 0 });
  turnOn();
  const seen = [state()];
  for (let i = 0; i < 3; i++) {
    await Promise.resolve();
    seen.push(state());
  }
  await new Promise((r) => setImmediate(r));
  seen.push(state());
  await new Promise((r) => setTimeout(r, 10));
  seen.push(state());
  // Each moment shows either the previous frame or the outer fallback, never the blue Rect without its Sprite.
  for (const s of seen) assert.ok(s.fallback === 1 || (s.fills.length === 1 && s.fills[0] === "rgb(255,0,0)"), JSON.stringify(s));
  assert.equal(seen.at(-1)?.fallback, 1);
  resolve({ width: 1, height: 1 });
  for (let i = 0; i < 100 && state().sprites === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(state(), { fallback: 0, fills: ["rgb(0,0,255)"], sprites: 1 });
  assert.deepEqual(host.errors, []);
});

void test("a refused frame leaves the backend's container and its slot elements as they were: an HTML element, and a Video without the host's video component (refused in the walk with its element path)", () => {
  const HostVideo = (): ReactNode => h("video");
  const scene = (extra: ReactNode): ReactNode => h(Group, {}, h(Rect, { fill: "red" }), h(Video, { src: "/v.mp4", frame: 0, w: 4, h: 4 }), extra);
  // An HTML element in the next frame.
  const host = mount(h(DomBackend, { width: 8, height: 8, measureText, video: HostVideo }, scene(null)));
  const root = rootOf(host.nodes);
  const container = root.parentElement as DomNode;
  // What mountDom wrote (the portal's content is React's: the failed root unmounts it).
  const drawn = (): unknown => all([root]).filter((n) => n.written).map((n) => [n, [...n.attrs]]);
  const before = drawn();
  const layer = one(host.nodes, "Video");
  const slot = layer.nodes[0] as DomNode;
  host.update(h(DomBackend, { width: 8, height: 8, measureText, video: HostVideo }, scene(h("div"))));
  assert.ok(code("OX_SCENE", /<div> is not a 2D primitive.*, at Group\[0\] > div\[0\]$/)(host.errors[0]), String(host.errors[0]));
  assert.equal(container.nodes[0], root);
  assert.deepEqual(drawn(), before);
  assert.equal(slot.parentElement, layer);
  // A Video without the host's component in the next frame.
  const plain = mount(h(DomBackend, { width: 8, height: 8, measureText }, h(Rect, { fill: "red" })));
  const plainRoot = rootOf(plain.nodes);
  const plainBefore = written(plainRoot);
  plain.update(h(DomBackend, { width: 8, height: 8, measureText }, h(Group, {}, h(Rect, { fill: "blue" }), h(Video, { src: "/v.mp4", frame: 0, w: 4, h: 4 }))));
  assert.ok(code("OX_USAGE", /needs the host's video slot .*, at Group\[0\] > Video\[0\]$/)(plain.errors[0]), String(plain.errors[0]));
  assert.deepEqual(written(plainRoot), plainBefore);
});
