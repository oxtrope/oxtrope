// The DOM 2D backend as a React-free function: `mountDom` driven from plain model objects, without React, into the
// React-free document of ./fake-dom.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mountDom, type MountDomOptions } from "../src/mount-dom.ts";
import { buildPacket } from "../src/native.ts";
import { canvasHandles } from "../src/canvas.ts";
import type { Node2D, StageNode, SvgElement } from "../src/model.ts";
import type { SourceSize } from "../src/model.ts";
import { domPixel, randomTree, samePixel, treePixel } from "./one-pixel.ts";
import { all, container, elements, find, styleOf, textOf, written, type FakeNode, type Written } from "./fake-dom.ts";

// 10 px per character.
const measureText = (s: string): number => Array.from(s).length * 10;
/** A promise already settled as React's `use` and `peek` read it. */
const settled = <T,>(value: T): Promise<T> => Object.assign(Promise.resolve(value), { status: "fulfilled", value });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0]);
const pngRead = settled(PNG);
/** One `readImage` for every frame: the sniff is kept per function and href. */
const readPng = (): Promise<Uint8Array> => pngRead;
/** The size of a cut `cuts` names (`…#x,y,w,h`), as a host cutter makes it. */
const cutSize = (href: string): SourceSize | undefined => {
  const m = /#\d+,\d+,(\d+),(\d+)(,wrap)?$/.exec(href);
  if (m === null) return undefined;
  const pad = m[3] === undefined ? 0 : 2;
  return { width: Number(m[1]) + pad, height: Number(m[2]) + pad };
};
const sizes = (table: Record<string, SourceSize> = {}) => (src: string): Promise<SourceSize> =>
  settled(table[src] ?? cutSize(src) ?? { width: 1, height: 1 });
const cuts = (href: string, x: number, y: number, w: number, h: number, wrap?: boolean): Promise<string> =>
  settled(`${href}#${String(x)},${String(y)},${String(w)},${String(h)}${wrap === true ? ",wrap" : ""}`);

const options = (extra: Partial<MountDomOptions> = {}): MountDomOptions => ({
  width: 320, height: 180, measureText, loadImage: sizes(), readImage: readPng, cutImage: cuts, ...extra,
});
/** One frame of `model` into a new container: its root element. */
function draw(model: readonly Node2D[], extra: Partial<MountDomOptions> = {}): FakeNode {
  const c = container();
  const { pending } = mountDom(model, c, options(extra));
  assert.equal(pending.length, 0, "the frame is complete");
  return c.childNodes[0] as FakeNode;
}
const one = (root: FakeNode, primitive: string): FakeNode => {
  const found = find(root, primitive);
  assert.equal(found.length, 1, `one ${primitive}, found ${String(found.length)}`);
  return found[0] as FakeNode;
};
const code = (c: string, re?: RegExp) => (e: unknown) => (e as { code?: unknown }).code === c && (re === undefined || re.test((e as Error).message));
/** The six numbers of a CSS `matrix(…)`, compared with `expected`. */
const matrix = (css: string | undefined, expected: readonly number[]): void => {
  const m = /^matrix\((.*)\)$/.exec(String(css))?.[1]?.split(",").map(Number);
  assert.ok(m !== undefined && m.length === 6 && m.every((v, i) => Math.abs(v - (expected[i] ?? NaN)) < 1e-6), `${String(css)} ≉ matrix(${expected.join(",")})`);
};
const svg = (type: string, attributes: Record<string, unknown> = {}, ...children: (SvgElement | string)[]): SvgElement => ({ type, attributes, children });

void test("mountDom draws plain model objects: the root box opaque black (transparent: none), a Group's matrix on its leaf, a Rect and a Text as svg", () => {
  const model: Node2D[] = [
    { kind: "Group", x: 10, y: 20, w: 100, h: 50, transform: { rotate: 90 }, children: [{ kind: "Rect", fill: "red" }] },
    { kind: "Group", x: 0, y: 100, w: 200, h: 40, children: [{ kind: "Text", text: "ab\ncd", font: { size: 10 }, color: "#fff" }] },
  ];
  const root = draw(model);
  assert.equal(root.getAttribute("data-ox-root"), "true");
  const rs = styleOf(root);
  assert.equal(rs.get("width"), "320px");
  assert.equal(rs.get("overflow"), "hidden");
  assert.equal(rs.get("background"), "rgb(0,0,0)");
  assert.equal(styleOf(draw(model, { transparent: true })).get("background"), undefined);
  // A Group adds no transform: the Rect carries the whole matrix (about the box center: 60, 45).
  const groups = find(root, "Group");
  assert.deepEqual(groups.map((g) => styleOf(g).get("transform")), [undefined, undefined]);
  const rect = one(root, "Rect");
  matrix(styleOf(rect).get("transform"), [0, 1, -1, 0, 85, -5]);
  // Turned, it is not a native Solid layer: a vector.
  assert.equal(rect.getAttribute("data-ox-layer"), "vector");
  assert.equal(one(draw([{ kind: "Rect", fill: "red" }]), "Rect").getAttribute("data-ox-layer"), "normal");
  assert.equal(rect.namespaceURI, "http://www.w3.org/2000/svg");
  const r = elements(rect)[0] as FakeNode;
  assert.deepEqual([r.localName, r.getAttribute("width"), r.getAttribute("fill")], ["rect", "100", "rgb(255,0,0)"]);
  const text = one(root, "Text");
  assert.deepEqual(all(text).filter((e) => e.localName === "tspan").map(textOf), ["ab", "cd"]);
  assert.equal(all(text).find((e) => e.localName === "text")?.ns.get("xml:space"), "http://www.w3.org/XML/1998/namespace");
});

// ---- Patching: the previous frame's elements are kept and updated in place ----

/** The ids of the backend's roots normalised, so two roots' trees compare. */
const normalised = (w: Written): unknown => JSON.parse(JSON.stringify(w).replace(/bf2d-\d+-/g, "bf2d-N-"));
/** A model with every kind of element mountDom writes: groups, clips (box and turned), a shot-less frame of leaves. */
const rich = (fill = "red", label = "ab\ncd"): Node2D[] => [
  { kind: "Group", x: 10, y: 20, w: 100, h: 50, transform: { rotate: 30 }, clip: { radius: 4 }, children: [
    { kind: "Rect", fill, radius: 2 }, { kind: "Text", text: label, shadow: { blur: 2, color: "black" }, align: "center" },
    { kind: "Sprite", src: "/a.png", fit: "contain", blend: "screen", uv: { x: 0, y: 0, w: 4, h: 4 }, tint: "rgba(255,0,0,0.5)", mask: "/a.png", nearest: true },
  ] },
  { kind: "Group", x: 4, y: 4, w: 50, h: 50, clip: { radius: 3 }, opacity: 0.5, children: [
    { kind: "Svg", viewBox: "0 0 10 10", children: [
      svg("defs", {}, svg("linearGradient", { id: "g" }, svg("stop", { offset: 0, stopColor: "red" }))),
      svg("circle", { cx: 5, cy: 5, r: 5, strokeWidth: 2, fill: "url(#g)" }), svg("text", { xmlSpace: "preserve" }, "a < b"),
      svg("image", { href: "/b.png", width: 2, height: 2 }),
    ] },
    { kind: "Rect", fill: { stops: [{ offset: 0, color: "red" }, { offset: 1, color: "rgba(0,0,255,0.5)" }] }, stroke: "white", strokeWidth: 2 },
    { kind: "Sprite", src: "/a.png", repeat: true, srcTransform: { rotate: 10 } },
  ] },
];
const richOptions = (extra: Partial<MountDomOptions> = {}): MountDomOptions => options({ loadImage: sizes({ "/a.png": { width: 8, height: 4 } }), ...extra });
/** Draws `model` into `c` (complete) and returns what the frame wrote. */
function frame(c: FakeNode, model: readonly Node2D[], extra: Partial<MountDomOptions> = {}): string[] {
  const log = c.ownerDocument.log;
  log.length = 0;
  assert.equal(mountDom(model, c, richOptions(extra)).pending.length, 0, "the frame is complete");
  return [...log];
}

void test("an identical next frame writes no attribute and creates, moves or removes no node; the root and every element stay", () => {
  const c = container();
  frame(c, rich());
  const before = all(c);
  assert.deepEqual(frame(c, rich()), []);
  const after = all(c);
  assert.equal(after.length, before.length);
  assert.ok(after.every((e, i) => e === before[i]), "the same elements");
});

void test("a changed frame writes only the change: one attribute, one text; the other elements stay", () => {
  const c = container();
  frame(c, rich());
  const before = all(c);
  assert.deepEqual(frame(c, rich("blue")), ["set fill"]);
  assert.equal(all(c).find((e) => e.localName === "rect" && e.getAttribute("fill") === "rgb(0,0,255)") !== undefined, true);
  // A line of text: only its text node is new.
  const log = frame(c, rich("blue", "ab\nce"));
  assert.deepEqual(log.filter((w) => w !== "insert" && w !== "remove"), ["text"]);
  assert.deepEqual([...log].sort(), ["insert", "remove", "text"]);
  const after = all(c);
  assert.ok(after.length === before.length && after.every((e, i) => e === before[i]), "the same elements");
});

void test("an unchanged Sprite and SVG <image> keep their elements when siblings before them come and go", () => {
  const c = container();
  const model = (extra: Node2D[]): Node2D[] => [...extra, { kind: "Sprite", src: "/a.png", uv: { x: 0, y: 0, w: 4, h: 4 } },
    { kind: "Svg", children: [svg("image", { href: "/b.png", width: 2, height: 2 })] }];
  frame(c, model([{ kind: "Rect", fill: "red" }]));
  const images = all(c).filter((e) => e.localName === "image");
  assert.equal(images.length, 2);
  for (const extra of [[], [{ kind: "Rect", fill: "lime" }, { kind: "Text", text: "x" }], [{ kind: "Rect", fill: "red" }]] as Node2D[][]) {
    const log = frame(c, model(extra));
    assert.ok(!log.includes("create image"), log.join(", "));
    const now = all(c).filter((e) => e.localName === "image");
    assert.ok(now.length === 2 && now.every((e, i) => e === images[i]), "the same <image> elements");
  }
});

void test("patched frames are the DOM a fresh mount writes for the same model: tags, namespaces, attributes in order, texts, the per-root ids", () => {
  const frames: Node2D[][] = [
    rich(),
    rich("blue", "x"),
    // Attributes that come and go change the order (a Rect's inset adds x, y before width): written as a fresh mount.
    [{ kind: "Rect", fill: "red" }, { kind: "Group", w: 20, h: 20, children: [{ kind: "Rect", fill: "red", stroke: "blue", strokeWidth: 2 }] }],
    [{ kind: "Rect", fill: "red", stroke: "blue", strokeWidth: 2 }, { kind: "Group", w: 20, h: 20, children: [{ kind: "Rect", fill: "red" }] }],
    // The own ids of the gradient and the shadow move with the order of the leaves.
    [{ kind: "Text", text: "a", shadow: { blur: 1, color: "red" } }, ...rich("lime")],
    [{ kind: "Shot", transform: { x: 0.1, scale: 0.5 }, children: rich() }],
    [],
    rich(),
  ];
  const c = container();
  for (const [i, model] of frames.entries()) {
    frame(c, model);
    const fresh = container();
    frame(fresh, model);
    assert.deepEqual(normalised(written(c)), normalised(written(fresh)), `frame ${String(i)}`);
  }
});

void test("a refused frame writes nothing and leaves the container as it was", () => {
  const c = container();
  frame(c, rich());
  const before = written(c);
  const root = c.childNodes[0];
  c.ownerDocument.log.length = 0;
  assert.throws(() => mountDom([...rich("blue"), { kind: "div" } as unknown as Node2D], c, richOptions()), code("OX_SCENE"));
  assert.deepEqual(c.ownerDocument.log, []);
  assert.equal(c.childNodes[0], root);
  assert.deepEqual(written(c), before);
});

void test("a Video's slot: the layer element stays across frames and is given to the fill empty each frame, as a fresh mount gives it; a fill that throws leaves the container empty and the next frame a fresh mount", () => {
  const c = container();
  const doc = c.ownerDocument;
  const own = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
  const slots: FakeNode[] = [];
  const video = (slot: unknown): void => {
    const s = slot as FakeNode;
    slots.push(s);
    assert.equal(s.childNodes.length, 0, "the slot's layer is empty");
    s.appendChild(own);
  };
  const model = (f: number): Node2D[] => [{ kind: "Group", x: f, children: [{ kind: "Video", src: "/v.mp4", frame: f, w: 4, h: 4 }] }];
  frame(c, model(0), { video });
  const layer = one(c, "Video");
  assert.equal(own.parentNode, layer);
  // The host's own element: one move out and back in, nothing else.
  assert.deepEqual(frame(c, model(0), { video }), ["remove", "insert"]);
  assert.deepEqual(frame(c, model(1), { video }), ["remove", "set style", "insert"]);
  assert.ok(slots.every((s) => s === layer) && slots.length === 3);
  assert.equal(own.parentNode, layer);
  // A fill that throws mid-write: the container is left empty, and the next call mounts the whole frame again.
  assert.throws(() => mountDom(model(2), c, richOptions({ video: () => { throw new Error("host"); } })), /host/);
  assert.equal(c.childNodes.length, 0);
  frame(c, rich());
  const fresh = container();
  frame(fresh, rich());
  assert.deepEqual(normalised(written(c)), normalised(written(fresh)));
});

void test("a stateless fill across frames draws what a fresh mount draws: the previous fill's content and attributes do not stay in the layer", () => {
  const fill = (doc: FakeNode["ownerDocument"]) => (slot: unknown, p: { readonly src: string }): void => {
    const s = slot as FakeNode;
    const v = doc.createElementNS("http://www.w3.org/1999/xhtml", "video");
    v.setAttribute("src", p.src);
    s.appendChild(v);
    // A fill that sets attributes on the layer: its own, and one of the backend's.
    if (p.src === "/a.mp4") {
      s.setAttribute("data-host", "a");
      s.setAttribute("style", "display: none");
    }
  };
  const model = (src: string): Node2D[] => [{ kind: "Video", src, frame: 0, w: 4, h: 4 }];
  const c = container();
  frame(c, model("/a.mp4"), { video: fill(c.ownerDocument) });
  frame(c, model("/b.mp4"), { video: fill(c.ownerDocument) });
  const fresh = container();
  frame(fresh, model("/b.mp4"), { video: fill(fresh.ownerDocument) });
  assert.deepEqual(normalised(written(c)), normalised(written(fresh)));
});

void test("a container whose content is no longer only the root written last is mounted fresh", () => {
  const c = container();
  frame(c, rich());
  const root = c.childNodes[0] as FakeNode;
  c.appendChild(c.ownerDocument.createElementNS("http://www.w3.org/1999/xhtml", "p"));
  frame(c, rich("blue"));
  assert.equal(c.childNodes.length, 1);
  assert.notEqual(c.childNodes[0], root);
  c.replaceChildren();
  frame(c, rich("blue"));
  const fresh = container();
  frame(fresh, rich("blue"));
  assert.deepEqual(normalised(written(c)), normalised(written(fresh)));
});

void test("mountDom refuses what the native backend refuses, with the element path: another kind (HTML), bare text, a style, group depth past 15", () => {
  assert.throws(() => draw([{ kind: "Group", children: [{ kind: "div" } as unknown as Node2D] }]),
    code("OX_SCENE", /<div> is not a 2D primitive.*at Group\[0\] > div\[0\]$/));
  assert.throws(() => draw(["hi" as unknown as Node2D]), code("OX_SCENE", /text "hi" outside <Text> and <Svg>, at text\[0\]$/));
  assert.throws(() => draw([{ kind: "Rect", fill: "red", style: { color: "red" } } as unknown as Node2D]), code("OX_SCENE", /style.*at Rect\[0\]$/));
  const nested = (n: number): Node2D => (n === 0
    ? { kind: "Group", children: [{ kind: "Rect", fill: "red", radius: 1 }, { kind: "Sprite", src: "/a.png" }] }
    : { kind: "Group", opacity: 0.5, children: [nested(n - 1), { kind: "Rect", fill: "red" }] });
  assert.doesNotThrow(() => draw([nested(15)]));
  assert.throws(() => draw([nested(16)]), code("OX_SCENE", /nest 16 deep/));
});

void test("Svg element objects: the model's attribute rule (camelCase hyphenated, SVG camelCase kept, xlink/xml prefixes, class, values), and its refusals", () => {
  const root = draw([{
    kind: "Svg", viewBox: "0 0 10 10", children: [
      svg("g", { className: "c", strokeWidth: 2, strokeLinejoin: "round", gradientTransform: "scale(2)", visible: true, strokeDasharray: [1, 2], onClick: () => undefined, opacity: null },
        svg("text", { xmlSpace: "preserve" }, "a < b"),
        svg("use", { xlinkHref: "#d" })),
      svg("defs", {}, svg("rect", { id: "d", width: 1, height: 1 })),
    ],
  }]);
  const g = all(root).find((e) => e.localName === "g") as FakeNode;
  assert.deepEqual([...g.attrs], [["class", "c"], ["stroke-width", "2"], ["stroke-linejoin", "round"], ["gradientTransform", "scale(2)"], ["visible", "true"], ["stroke-dasharray", "1,2"]]);
  const use = all(root).find((e) => e.localName === "use") as FakeNode;
  assert.equal(use.ns.get("xlink:href"), "http://www.w3.org/1999/xlink");
  // The scene's ids and #id references with the root's scene prefix.
  const id = all(root).find((e) => e.localName === "rect")?.getAttribute("id") ?? "";
  assert.match(id, /^bf2d-\d+-s-d$/);
  assert.equal(use.getAttribute("xlink:href"), `#${id}`);
  assert.equal(one(root, "Svg").getAttribute("viewBox"), "0 0 10 10");
  const refused = (children: SvgElement[], re: RegExp): void => {
    assert.throws(() => draw([{ kind: "Svg", children }]), code("OX_SCENE", re));
  };
  refused([svg("rect", { width: NaN })], /not a finite number/);
  refused([svg("rect", { fill: { a: 1 } })], /is an object/);
  refused([svg("rect", { style: { fill: "red" } })], /style attribute/);
  refused([svg("g", {}, svg("style", {}, "rect{}"))], /<style> is refused.*at Svg\[0\] > g\[0\] > style\[0\]$/);
  refused([svg("foreignObject")], /<foreignObject> is not supported/);
  refused([svg("video")], /<video> is not supported by the rasterizer/);
  refused([svg("use", { href: "other.svg#a" })], /refers outside the document/);
  refused([svg("g", { id: "bf2d-1" })], /engine's own/);
  refused([svg("g", { id: "a" }, svg("use", { id: "u", href: "#u" }))], /reference cycle.*at Svg\[0\] > g#a > use#u$/);
  let deep = svg("g");
  for (let i = 1; i < 1024; i++) deep = svg("g", {}, deep);
  assert.equal(all(draw([{ kind: "Svg", children: [deep] }])).filter((e) => e.localName === "g").length, 1024);
  for (let i = 1024; i < 20_000; i++) deep = svg("g", {}, deep);
  refused([deep], /^SVG elements nest more than 1024 deep, the limit, at Svg\[0\] > g\[0\]/);
  assert.throws(() => draw([{ kind: "Svg", children: [svg("g", { id: "a" })] }, { kind: "Svg", children: [svg("g", { id: "a" })] }]), code("OX_SCENE", /appears twice/));
  assert.throws(() => draw([{ kind: "Svg", children: [svg("g", { id: "a" })] }, { kind: "Svg", children: [svg("use", { href: "#a" })] }]),
    code("OX_SCENE", /outside its own <Svg>.*at Svg\[1\] > use\[0\]$/));
  // Descriptive content draws nothing: its elements are not checked, its ids are the frame's.
  assert.doesNotThrow(() => draw([{ kind: "Svg", children: [svg("title", {}, svg("b", {}, "x"))] }]));
});

void test("the backend's own ids come from a per-root counter under the root's prefix; two roots on one page get their own prefixes", () => {
  const model: Node2D[] = [{ kind: "Rect", fill: { stops: [{ offset: 0, color: "red" }, { offset: 1, color: "blue" }] } }];
  const a = container();
  const b = container();
  mountDom(model, a, options());
  mountDom(model, b, options());
  const idOf = (c: FakeNode): string => all(c).find((e) => e.localName === "linearGradient")?.getAttribute("id") ?? "";
  assert.match(idOf(a), /^bf2d-\d+-o-0$/);
  assert.notEqual(idOf(a), idOf(b));
  // The same root keeps its prefix and restarts its counter every frame.
  const first = idOf(a);
  mountDom(model, a, options());
  assert.equal(idOf(a), first);
});

void test("images are readiness promises: a Sprite whose file is not read yet is left out and its promise returned; once settled the next call draws it", async () => {
  let release: (b: Uint8Array) => void = () => undefined;
  const read = new Promise<Uint8Array>((resolve) => { release = resolve; });
  const c = container();
  const model: Node2D[] = [{ kind: "Group", w: 16, h: 16, children: [{ kind: "Sprite", src: "/atlas.png", uv: { x: 0, y: 0, w: 8, h: 8 }, fit: "contain" }] }];
  const opts = options({ readImage: () => read, loadImage: sizes({ "/atlas.png": { width: 32, height: 32 } }) });
  const first = mountDom(model, c, opts);
  assert.equal(first.pending.length, 1);
  assert.equal(find(c, "Sprite").length, 0);
  release(PNG);
  await Promise.all(first.pending);
  const second = mountDom(model, c, opts);
  assert.equal(second.pending.length, 0);
  const sprite = one(c, "Sprite");
  // The cutout drawn from its own image (cutImage).
  assert.equal(all(sprite).find((e) => e.localName === "image")?.getAttribute("href"), "/atlas.png#0,0,8,8");
});

void test("images refused by the sniff are the native codes with the element path: a GIF code 1, for a Sprite and an SVG <image>", async () => {
  const gif = (): Promise<Uint8Array> => settled(GIF);
  assert.throws(() => draw([{ kind: "Sprite", src: "/a.gif" }], { readImage: gif }), code("OX_SCENE", /image \/a\.gif/));
  const c = container();
  const model: Node2D[] = [{ kind: "Svg", children: [svg("image", { href: "/b.gif" })] }];
  // The sniff is kept per `readImage` and href: the same function across frames.
  const readGif = (): Promise<Uint8Array> => Promise.resolve(GIF);
  const first = mountDom(model, c, options({ readImage: readGif }));
  assert.equal(first.pending.length, 1);
  await Promise.all(first.pending);
  assert.throws(() => mountDom(model, c, options({ readImage: readGif })), code("OX_SCENE", /image \/b\.gif: .*at Svg\[0\] > image\[0\]$/));
});

void test("Video and Stage fill the host's slot elements, placed with their box's matrix; without a slot they are code 2", () => {
  const videos: unknown[] = [];
  const stages: StageNode[] = [];
  const stageNode: StageNode = { kind: "Stage", key: "k", width: 64, height: 32, draw: () => undefined, dirty: () => true };
  const root = draw([
    { kind: "Group", x: 10, y: 10, w: 100, h: 100, children: [{ kind: "Video", src: "/v.mp4", frame: 3, w: 40, h: 30, fit: "cover" }] },
    { kind: "Group", x: 5, y: 6, children: [stageNode] },
  ], {
    video: (slot, props) => { videos.push(props); slot.setAttribute("data-slot", "video"); },
    stage: (slot, node) => { stages.push(node); },
  });
  assert.deepEqual(videos, [{ src: "/v.mp4", frame: 3, fit: "cover", width: 40, height: 30 }]);
  assert.deepEqual(stages, [stageNode]);
  const video = one(root, "Video");
  assert.equal(video.getAttribute("data-slot"), "video");
  matrix(styleOf(video).get("transform"), [1, 0, 0, 1, 10, 10]);
  assert.equal(styleOf(one(root, "Stage")).get("width"), "64px");
  assert.throws(() => draw([{ kind: "Video", src: "/v.mp4", frame: 0, w: 1, h: 1 }]), code("OX_USAGE"));
  assert.throws(() => draw([stageNode]), code("OX_USAGE"));
});

void test("a Shot is a box of the frame with its PanelTransform (about the frame center, x/y fractions of the frame), isolated, with its opacity; shots do not nest and at most 2 are active", () => {
  const root = draw([
    { kind: "Shot", transform: { x: 0.25, y: 0, scale: 0.5 }, opacity: 0.5, children: [{ kind: "Rect", fill: "red" }] },
    { kind: "Shot", children: [{ kind: "Rect", fill: "blue" }] },
  ]);
  const [a, b] = find(root, "Shot");
  const s = styleOf(a as FakeNode);
  // uv_s = (uv − 0.5 − (x, y)) / scale + 0.5 ⇔ uv = (uv_s − 0.5) · scale + 0.5 + (x, y): shot px → frame px.
  matrix(s.get("transform"), [0.5, 0, 0, 0.5, 160, 45]);
  assert.equal(s.get("opacity"), "0.5");
  assert.equal(s.get("overflow"), "hidden");
  assert.equal(s.get("isolation"), "isolate");
  assert.equal(styleOf(b as FakeNode).get("transform"), undefined);
  assert.equal(find(root, "Rect").length, 2);
  // An invisible shot draws nothing.
  assert.equal(find(draw([{ kind: "Shot", opacity: 0, children: [{ kind: "Rect", fill: "red" }] }]), "Rect").length, 0);
  assert.throws(() => draw([{ kind: "Shot", children: [{ kind: "Shot" }] }]), code("OX_SCENE", /nested in a <Shot>/));
  assert.throws(() => draw([{ kind: "Shot" }, { kind: "Shot" }, { kind: "Shot" }]), code("OX_SCENE", /3 active <Shot>s/));
});

void test("a clip in a rotated group is a clip-path wrapper around each leaf; a screen Sprite blends from the outermost wrapper", () => {
  const root = draw([{
    kind: "Group", w: 100, h: 50, clip: { radius: 4 }, transform: { rotate: 30 },
    children: [{ kind: "Sprite", src: "/a.png", blend: "screen" }],
  }]);
  const wrapper = all(root).find((e) => e.getAttribute("data-ox-clip") === "true") as FakeNode;
  assert.match(styleOf(wrapper).get("clip-path") ?? "", /^path\("M /);
  assert.equal(styleOf(wrapper).get("mix-blend-mode"), "screen");
  assert.equal(styleOf(one(root, "Sprite")).get("mix-blend-mode"), undefined);
  // An axis-aligned clip is a box with overflow hidden.
  const box = one(draw([{ kind: "Group", x: 4, y: 4, w: 10, h: 10, clip: true, children: [{ kind: "Rect", fill: "red" }] }]), "Group");
  assert.deepEqual([styleOf(box).get("left"), styleOf(box).get("width"), styleOf(box).get("overflow")], ["4px", "10px", "hidden"]);
});

void test("a Shot under a moved, clipped and faded Group: the group's matrix, clip and opacity apply inside the shot box, as buildPacket lowers them", () => {
  const model: Node2D[] = [{
    kind: "Group", x: 50, y: 30, w: 100, h: 100, clip: true, opacity: 0.5,
    children: [{ kind: "Shot", transform: { x: 0.1, scale: 0.5 }, children: [{ kind: "Rect", fill: "red" }] }],
  }];
  const native = buildPacket(model, { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) });
  const [layer] = native.layers;
  assert.deepEqual([layer?.kind, layer?.dst_rect, layer?.opacity, layer?.clip?.[0]?.size], ["Solid", [50, 30, 100, 100], 0.5, [100, 100]]);
  assert.deepEqual(native.shots, [{ x: 0.1, y: 0, scale: 0.5, opacity: 1 }]);
  const root = draw(model);
  // No Group element outside the shot: the shot's box holds the group's box, which holds the leaf.
  assert.deepEqual(elements(root).map((e) => e.getAttribute("data-ox")), ["Shot"]);
  const shotBox = one(root, "Shot");
  matrix(styleOf(shotBox).get("transform"), [0.5, 0, 0, 0.5, 112, 45]);
  const groupBox = elements(shotBox)[0] as FakeNode;
  assert.equal(groupBox.getAttribute("data-ox"), "Group");
  const s = styleOf(groupBox);
  assert.deepEqual([s.get("left"), s.get("top"), s.get("width"), s.get("height"), s.get("overflow"), s.get("opacity")],
    ["50px", "30px", "100px", "100px", "hidden", "0.5"]);
  const rect = one(root, "Rect");
  assert.equal(styleOf(rect).get("transform"), undefined);
  assert.equal(elements(rect)[0]?.getAttribute("width"), "100");
  // A rotated clip above a shot is a clip-path wrapper inside the shot box.
  const turned = draw([{ kind: "Group", w: 100, h: 50, clip: true, transform: { rotate: 30 }, children: [{ kind: "Shot", children: [{ kind: "Rect", fill: "red" }] }] }]);
  const wrapper = all(one(turned, "Shot")).find((e) => e.getAttribute("data-ox-clip") === "true");
  assert.match(styleOf(wrapper as FakeNode).get("clip-path") ?? "", /^path\("M /);
  // An isolated Group spanning two shots is code 1 in both backends.
  const two: Node2D[] = [{ kind: "Group", opacity: 0.5, children: [{ kind: "Shot", children: [{ kind: "Rect", fill: "red" }] }, { kind: "Shot", children: [{ kind: "Rect", fill: "red" }] }] }];
  assert.throws(() => draw(two), code("OX_SCENE", /spans more than one panel .*, at Group\[0\]$/));
  assert.throws(() => buildPacket(two, { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) }),
    code("OX_SCENE", /spans more than one panel .*, at Group\[0\]$/));
});

void test("a Stage's width and height are finite px ≥ 0 (code 1 with the element path, both backends); 0 draws nothing", () => {
  const stage = (width: number, height: number): Node2D => ({ kind: "Stage", key: "k", width, height, draw: () => undefined, dirty: () => true });
  const slot = { stage: () => undefined };
  const nativeOptions = { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) };
  for (const [w, h] of [[NaN, 1], [1, Infinity], [-1, 1]] as const) {
    assert.throws(() => draw([{ kind: "Group", children: [stage(w, h)] }], slot), code("OX_SCENE", /<Stage> .*finite px ≥ 0, at Group\[0\] > Stage\[0\]$/));
    assert.throws(() => buildPacket([{ kind: "Group", children: [stage(w, h)] }], nativeOptions), code("OX_SCENE", /<Stage> .*finite px ≥ 0, at Group\[0\] > Stage\[0\]$/));
  }
  assert.equal(find(draw([stage(0, 10)], slot), "Stage").length, 0);
  assert.deepEqual(buildPacket([stage(0, 10)], nativeOptions).layers, []);
});

void test("blend: mix-blend-mode on every leaf kind and on a Group (which then isolates its content); the same refusals as natively", () => {
  const stageNode: StageNode = { kind: "Stage", key: "k", width: 10, height: 10, draw: () => undefined, dirty: () => true, blend: "luminosity" };
  const root = draw([
    { kind: "Rect", fill: "red", blend: "multiply" }, { kind: "Text", text: "a", blend: "overlay" }, { kind: "Svg", blend: "hue" },
    { kind: "Sprite", src: "/a.png", blend: "difference" }, { kind: "Video", src: "/v.mp4", frame: 0, w: 4, h: 4, blend: "color-burn" }, stageNode,
    { kind: "Rect", fill: "blue" },
  ], { video: () => undefined, stage: () => undefined });
  assert.deepEqual(["Rect", "Text", "Svg", "Sprite", "Video", "Stage"].map((k) => styleOf(find(root, k)[0] as FakeNode).get("mix-blend-mode")),
    ["multiply", "overlay", "hue", "difference", "color-burn", "luminosity"]);
  assert.equal(styleOf(find(root, "Rect")[1] as FakeNode).get("mix-blend-mode"), undefined);
  // A Group with a blend: its own element, blended into its parent; its children blend inside it.
  const g = one(draw([{ kind: "Group", blend: "screen", children: [{ kind: "Rect", fill: "red", blend: "darken" }] }]), "Group");
  assert.deepEqual([styleOf(g).get("mix-blend-mode"), g.getAttribute("data-ox-blend")], ["screen", "screen"]);
  assert.throws(() => draw([{ kind: "Rect", fill: "red", blend: "plus-lighter" as never }]), code("OX_SCENE", /<Rect> blend "plus-lighter": one of normal/));
});

void test("panels: layers below, between and above the shots draw in the frame root in tree order, not isolated; groups above a shot clip them as they clip the shot", () => {
  const model: Node2D[] = [
    { kind: "Rect", fill: "black" },
    {
      kind: "Group", x: 10, y: 10, w: 100, h: 100, clip: true,
      children: [
        { kind: "Shot", opacity: 0.5, children: [{ kind: "Rect", fill: "red" }] },
        { kind: "Rect", fill: "green", blend: "multiply" },
      ],
    },
    { kind: "Shot", children: [{ kind: "Rect", fill: "blue" }] },
    { kind: "Text", text: "t" },
  ];
  const root = draw(model);
  const top = elements(root);
  assert.deepEqual(top.map((e) => e.getAttribute("data-ox")), ["Rect", "Shot", "Group", "Shot", "Text"]);
  // The green Rect sits in its own wrapper of the clipping group, at the root, blending with what is under it.
  const clip = top[2] as FakeNode;
  assert.deepEqual([styleOf(clip).get("left"), styleOf(clip).get("width"), styleOf(clip).get("overflow")], ["10px", "100px", "hidden"]);
  assert.equal(styleOf(one(clip, "Rect")).get("mix-blend-mode"), "multiply");
  // The native panels match: the same order and the same isolation.
  const native = buildPacket(model, { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) });
  assert.deepEqual(native.shots.map((s) => s.isolated), [false, undefined, false, undefined, false]);
  assert.deepEqual(native.layers.map((l) => l.shot_idx), [0, 1, 2, 3, 4]);
  // A group with opacity across a shot and a loose layer is code 1 in both backends.
  const span: Node2D[] = [{ kind: "Group", opacity: 0.5, children: [{ kind: "Shot", children: [{ kind: "Rect", fill: "blue" }] }, { kind: "Rect", fill: "red" }] }];
  assert.throws(() => draw(span), code("OX_SCENE", /spans more than one panel/));
  assert.throws(() => buildPacket(span, { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) }),
    code("OX_SCENE", /spans more than one panel/));
});

/** The frame-px offset of `target`'s box: the `left`/`top` and translate-only `transform` of it and its ancestors. */
function frameOffset(root: FakeNode, target: FakeNode): [number, number] | null {
  const own = (e: FakeNode): [number, number] => {
    const s = styleOf(e);
    const px = (v: string | undefined): number => (v === undefined ? 0 : parseFloat(v));
    const m = /^matrix\((.*)\)$/.exec(s.get("transform") ?? "")?.[1]?.split(",").map(Number);
    if (m !== undefined) assert.deepEqual([m[0], m[1], m[2], m[3]], [1, 0, 0, 1], "translate only");
    return [px(s.get("left")) + (m?.[4] ?? 0), px(s.get("top")) + (m?.[5] ?? 0)];
  };
  if (root === target) return own(root);
  for (const c of elements(root)) {
    const at = frameOffset(c, target);
    if (at !== null) {
      const [x, y] = root.localName === "div" ? own(root) : [0, 0];
      return [x + at[0], y + at[1]];
    }
  }
  return null;
}

void test("layers outside a Shot under nested groups above it sit in the groups' boxes in frame px, as natively", () => {
  const model: Node2D[] = [{
    kind: "Group", x: 100, w: 200, h: 180, clip: true,
    children: [
      { kind: "Shot", children: [{ kind: "Rect", fill: "blue" }] },
      { kind: "Group", x: 20, y: 30, w: 50, h: 50, clip: true, children: [{ kind: "Rect", fill: "red" }, { kind: "Group", x: 5, y: 5, w: 10, h: 10, children: [{ kind: "Rect", fill: "green" }] }] },
    ],
  }];
  const native = buildPacket(model, { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) });
  assert.deepEqual(native.layers.map((l) => [l.shot_idx, l.dst_rect]), [[0, [100, 0, 200, 180]], [1, [120, 30, 50, 50]], [1, [125, 35, 10, 10]]]);
  const root = draw(model);
  const rects = find(root, "Rect");
  assert.equal(rects.length, 3);
  const [, red, green] = rects as [FakeNode, FakeNode, FakeNode];
  assert.deepEqual([frameOffset(root, red), red.getAttribute("width")], [[120, 30], "50"]);
  assert.deepEqual([frameOffset(root, green), green.getAttribute("width")], [[125, 35], "10"]);
  // The outer clip box wraps the loose subtree once, at the root: it, then the inner group's box.
  assert.deepEqual(elements(root).map((e) => e.getAttribute("data-ox")), ["Shot", "Group"]);
  assert.deepEqual(elements(elements(root)[1] as FakeNode).map((e) => e.getAttribute("data-ox")), ["Group"]);
});

void test("a Group with a blend around a Shot: the shot blends into the frame with it (PanelTransform.blend), in both backends", () => {
  const model: Node2D[] = [
    { kind: "Rect", fill: "gray" },
    { kind: "Group", blend: "multiply", opacity: 0.5, children: [{ kind: "Shot", children: [{ kind: "Rect", fill: "red" }, { kind: "Rect", fill: "blue", blend: "screen" }] }] },
  ];
  const native = buildPacket(model, { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) });
  assert.deepEqual(native.shots.map((s) => s.blend), [undefined, "multiply"]);
  // The opacity lowers inside the shot (a compositor group there), the blend is the shot's.
  assert.deepEqual(native.groups, [{ parent: 0, opacity: 0.5 }]);
  const root = draw(model);
  const shot = one(root, "Shot");
  assert.equal(styleOf(shot).get("mix-blend-mode"), "multiply");
  const inner = elements(shot)[0] as FakeNode;
  assert.deepEqual([inner.getAttribute("data-ox"), styleOf(inner).get("opacity"), styleOf(inner).get("mix-blend-mode")], ["Group", "0.5", undefined]);
  // An inner group's blend over the outer group's transparent start changes nothing: the outermost isolating group's
  // blend is the shot's, also when that group has only opacity.
  const nested = (outer: Record<string, unknown>): Node2D[] => [{ kind: "Group", ...outer, children: [{ kind: "Group", blend: "difference", children: [{ kind: "Shot" }] }] }];
  const shotsOf = (m: Node2D[]) => buildPacket(m, { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(null) }).shots;
  assert.deepEqual(shotsOf(nested({ blend: "hue" })).map((s) => s.blend), ["hue"]);
  assert.deepEqual(shotsOf(nested({ opacity: 0.5 })).map((s) => s.blend), [undefined]);
  assert.deepEqual(shotsOf(nested({})).map((s) => s.blend), ["difference"]);
  // Around two shots, or a shot and layers outside it: code 1 in both backends.
  const span: Node2D[] = [{ kind: "Group", blend: "screen", children: [{ kind: "Shot", children: [{ kind: "Rect", fill: "red" }] }, { kind: "Rect", fill: "red" }] }];
  assert.throws(() => draw(span), code("OX_SCENE", /<Group> with blend spans more than one panel/));
  assert.throws(() => shotsOf(span), code("OX_SCENE", /<Group> with blend spans more than one panel/));
});

// ---- `Rect` gradients: the DOM backend's forms and its conic against Oxtrope's values ----

const GRADIENT_STOPS = [{ offset: 0, color: "red" }, { offset: 0.5, color: "rgba(0, 255, 0, 0.5)" }, { offset: 1, color: "blue" }];
/** The one element named `tag` under `root`. */
const only = (root: FakeNode, tag: string): FakeNode => {
  const found = all(root).filter((e) => e.localName === tag);
  assert.equal(found.length, 1, `one <${tag}>, found ${String(found.length)}`);
  return found[0] as FakeNode;
};
const attrs = (e: FakeNode, names: readonly string[]): (string | null)[] => names.map((n) => e.getAttribute(n));

void test("Rect gradients in the DOM backend: linear and radial as userSpaceOnUse SVG gradients in box px, conic as a CSS conic-gradient clipped to the rect", () => {
  const box = (fill: unknown, extra: Record<string, unknown> = {}): FakeNode =>
    draw([{ kind: "Group", x: 3, y: 2, w: 20, h: 10, children: [{ kind: "Rect", fill, ...extra } as Node2D] }]);
  const lin = box({ from: [2, 1], to: [18, 9], stops: GRADIENT_STOPS });
  assert.deepEqual(attrs(only(lin, "linearGradient"), ["gradientUnits", "x1", "y1", "x2", "y2"]), ["userSpaceOnUse", "2", "1", "18", "9"]);
  assert.deepEqual(all(only(lin, "linearGradient")).filter((e) => e.localName === "stop").map((e) => attrs(e, ["offset", "stop-color", "stop-opacity"])),
    [["0", "rgb(255,0,0)", null], ["0.5", "rgb(0,255,0)", "0.5"], ["1", "rgb(0,0,255)", null]]);
  const rad = box({ center: [5, 4], radius: 6.5, stops: GRADIENT_STOPS });
  assert.deepEqual(attrs(only(rad, "radialGradient"), ["gradientUnits", "cx", "cy", "r"]), ["userSpaceOnUse", "5", "4", "6.5"]);
  assert.equal(only(rad, "rect").getAttribute("fill"), `url(#${String(only(rad, "radialGradient").getAttribute("id"))})`);

  // Conic: the gradient on a div filling a foreignObject over the box, clipped to the filled rect; the stroke on top.
  const con = box({ center: [5, 4], angle: 30, stops: GRADIENT_STOPS }, { stroke: "white", strokeWidth: 2, radius: 4 });
  const fo = only(con, "foreignObject");
  assert.deepEqual(attrs(fo, ["x", "y", "width", "height"]), ["0", "0", "20", "10"]);
  const clip = only(con, "clipPath");
  assert.equal(fo.getAttribute("clip-path"), `url(#${String(clip.getAttribute("id"))})`);
  assert.deepEqual(attrs(only(clip, "rect"), ["x", "y", "width", "height", "rx", "ry"]), ["1", "1", "18", "8", "3", "3"]);
  const div = elements(fo)[0] as FakeNode;
  assert.equal(div.namespaceURI, "http://www.w3.org/1999/xhtml");
  const bg = styleOf(div).get("background") ?? "";
  assert.match(bg, /^conic-gradient\(from 30deg at 5px 4px in srgb, color\(srgb 1 0 0 \/ 1\) 0%, .*, color\(srgb 0 0 1 \/ 1\) 100%\)$/);
  assert.equal(styleOf(div).get("width"), "100%");
  const stroke = all(con).filter((e) => e.localName === "rect").find((e) => e.getAttribute("stroke") !== null) as FakeNode;
  assert.deepEqual(attrs(stroke, ["fill", "stroke", "stroke-width", "x", "rx"]), ["none", "rgb(255,255,255)", "2", "1", "3"]);
  // Without a stroke only the clipped gradient draws.
  assert.equal(all(box({ center: [5, 4], angle: 0, stops: GRADIENT_STOPS })).filter((e) => e.localName === "rect" && e.parentNode?.localName !== "clipPath").length, 0);

  // `from` equal to `to` and `radius` 0 paint the last stop's color.
  for (const fill of [{ from: [3, 3], to: [3, 3], stops: GRADIENT_STOPS }, { center: [3, 3], radius: 0, stops: GRADIENT_STOPS }])
    assert.equal(only(box(fill), "rect").getAttribute("fill"), "rgb(0,0,255)", JSON.stringify(fill));
  // The refusals are the native backend's (one parser).
  assert.throws(() => box({ center: [5, 5], stops: GRADIENT_STOPS }), code("OX_SCENE", /center needs radius \(radial\) or angle \(conic\).*at Group\[0\] > Rect\[0\]$/));
  assert.throws(() => box({ stops: GRADIENT_STOPS, type: "conic" }), code("OX_SCENE", /gradient key "type" is none of the forms/));
  // A scene's own <Svg> cannot hold the native backend's conic paint server: it is no supported element.
  assert.throws(() => draw([{ kind: "Svg", children: [svg("conicGradient", { id: "c" })] }]), code("OX_SCENE", /<conicGradient>/));
});

/** The straight color (0–255) and alpha of a CSS `color(srgb r g b / a)` (components 0–1). */
const srgbOf = (s: string): number[] => {
  const v = (/^color\(srgb (\S+) (\S+) (\S+) \/ (\S+)\)$/.exec(s) ?? []).slice(1).map(Number);
  return [(v[0] ?? NaN) * 255, (v[1] ?? NaN) * 255, (v[2] ?? NaN) * 255, v[3] ?? NaN];
};
/** A CSS stop list (`color(srgb …) p%`, …) evaluated at `t` as a browser does: positions clamped up, premultiplied interpolation. */
function cssStopsAt(list: string, t: number): number[] {
  const stops = [...list.matchAll(/(color\(srgb [^)]*\)) (-?[\d.]+)%/g)].map((m) => ({ c: srgbOf(m[1] ?? ""), p: Number(m[2]) / 100 }));
  assert.ok(stops.length >= 2 && stops.every((x) => x.c.every(Number.isFinite)), list);
  for (let i = 1; i < stops.length; i++) (stops[i] as { p: number }).p = Math.max((stops[i] as { p: number }).p, (stops[i - 1] as { p: number }).p);
  const first = stops[0] as { c: number[]; p: number };
  const last = stops[stops.length - 1] as { c: number[]; p: number };
  const pm = (c: number[]): number[] => [(c[0] ?? 0) / 255 * (c[3] ?? 0), (c[1] ?? 0) / 255 * (c[3] ?? 0), (c[2] ?? 0) / 255 * (c[3] ?? 0), c[3] ?? 0];
  if (t <= first.p) return pm(first.c);
  if (t >= last.p) return pm(last.c);
  // The last stop at or before t, as at a hard edge the later stop wins.
  let i = stops.findLastIndex((s) => s.p <= t);
  if (i === stops.length - 1) i--;
  const [a, b] = [stops[i] as { c: number[]; p: number }, stops[i + 1] as { c: number[]; p: number }];
  const f = b.p > a.p ? (t - a.p) / (b.p - a.p) : 1;
  return pm(a.c).map((v, k) => v + ((pm(b.c)[k] ?? 0) - v) * f);
}
/** Oxtrope's gradient value at offset `t`: straight sRGB interpolation of the 8-bit stop colors, premultiplied. */
function expectedAt(stops: readonly { offset: number; c: number[] }[], t: number): number[] {
  const s = stops.map((x) => ({ ...x }));
  for (let i = 1; i < s.length; i++) (s[i] as { offset: number }).offset = Math.max((s[i] as { offset: number }).offset, (s[i - 1] as { offset: number }).offset);
  const pm = (c: number[]): number[] => [(c[0] ?? 0) / 255 * (c[3] ?? 0), (c[1] ?? 0) / 255 * (c[3] ?? 0), (c[2] ?? 0) / 255 * (c[3] ?? 0), c[3] ?? 0];
  const first = s[0] as { offset: number; c: number[] };
  const last = s[s.length - 1] as { offset: number; c: number[] };
  if (t <= first.offset) return pm(first.c);
  if (t >= last.offset) return pm(last.c);
  let i = s.findLastIndex((x) => x.offset <= t);
  if (i === s.length - 1) i--;
  const [a, b] = [s[i] as { offset: number; c: number[] }, s[i + 1] as { offset: number; c: number[] }];
  const f = b.offset > a.offset ? (t - a.offset) / (b.offset - a.offset) : 1;
  return pm(a.c.map((v, k) => v + ((b.c[k] ?? 0) - v) * f));
}

void test("the DOM conic: its CSS stops, interpolated premultiplied by the browser, give Oxtrope's straight interpolation within 1/1024", () => {
  // Alpha changes with color (red → transparent blue), a hard edge, an offset below the one before, pad at both ends.
  const stops = [
    { offset: 0.1, color: "rgba(255, 0, 0, 1)" }, { offset: 0.4, color: "rgba(0, 0, 255, 0)" }, { offset: 0.4, color: "rgba(0, 200, 0, 0.8)" },
    { offset: 0.3, color: "rgba(250, 250, 0, 0.2)" }, { offset: 0.9, color: "rgba(10, 20, 30, 0.6)" },
  ];
  const root = draw([{ kind: "Rect", fill: { center: [160, 90], angle: -45, stops } }]);
  const bg = styleOf(elements(only(root, "foreignObject"))[0] as FakeNode).get("background") ?? "";
  const m = /^conic-gradient\(from -45deg at 160px 90px in srgb, (.*)\)$/.exec(bg);
  assert.ok(m !== null, bg);
  const want = stops.map((s) => {
    const c = /rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/.exec(s.color) as RegExpExecArray;
    return { offset: s.offset, c: [Number(c[1]), Number(c[2]), Number(c[3]), Number(c[4])] };
  });
  let worst = 0;
  for (let k = 0; k <= 2000; k++) {
    const t = k / 2000;
    const got = cssStopsAt(m[1] ?? "", t);
    const exp = expectedAt(want, t);
    worst = Math.max(worst, ...got.map((v, i) => Math.abs(v - (exp[i] ?? 0))));
  }
  assert.ok(worst <= 1 / 1024, `largest difference ${String(worst)}`);
  // One stop paints its color: CSS needs two.
  const single = draw([{ kind: "Rect", fill: { center: [0, 0], angle: 0, stops: [{ offset: 0.5, color: "lime" }] } }]);
  assert.match(styleOf(elements(only(single, "foreignObject"))[0] as FakeNode).get("background") ?? "", /in srgb, color\(srgb 0 1 0 \/ 1\) 0%, color\(srgb 0 1 0 \/ 1\) 100%\)$/);
});

void test("group effects: CSS filter in order in frame px, a colour matrix as an sRGB feColorMatrix, isolated", () => {
  const grey: number[] = Array.from({ length: 20 }, (_, i) => (i % 6 === 0 ? 1 : 0));
  const offset = [...grey];
  offset[19] = 0.5;
  const root = draw([{
    kind: "Group", x: 10, y: 10, w: 40, h: 30, transform: { scale: 2, origin: { x: 0, y: 0 } },
    filter: [{ blur: 4 }, { colorMatrix: grey }, { dropShadow: { x: 1, y: 2, blur: 3, color: "rgba(0,0,255,0.5)" } }, { colorMatrix: offset }],
    children: [{ kind: "Rect", fill: "red" }],
  }]);
  const g = one(root, "Group");
  const style = styleOf(g);
  const ids = [...String(style.get("filter")).matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]);
  assert.equal(style.get("filter"), `blur(4px) url(#${String(ids[0])}) drop-shadow(2px 4px 6px color(srgb 0 0 1 / 0.5)) url(#${String(ids[1])})`);
  assert.equal(style.get("isolation"), "isolate");
  const filters = all(g).filter((n) => n.localName === "filter");
  assert.deepEqual(filters.map((f) => [f.getAttribute("id"), f.getAttribute("color-interpolation-filters"), elements(f).map((c) => c.localName)]), [
    [ids[0], "sRGB", ["feColorMatrix"]],
    // An alpha offset: the gate keeps a pixel of alpha 0 transparent.
    [ids[1], "sRGB", ["feColorMatrix", "feComponentTransfer", "feComposite"]],
  ]);
  assert.equal(elements(filters[0] as FakeNode)[0]?.getAttribute("values"), grey.join(" "));
  // The same group natively: one compositor group.
  assert.equal(buildPacket([{ kind: "Group", filter: [{ blur: 4 }], children: [{ kind: "Rect", fill: "red" }] }], {
    width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(() => undefined),
  }).groups.length, 1);
});

void test("group effects: a Mask child is an SVG alpha mask of its subtree, filtered to its alpha or luma and inverted for destination-out; not drawn", () => {
  for (const [mode, op] of [["alpha", "source-in"], ["luma", "destination-out"]] as const) {
    const root = draw([{
      kind: "Group", clip: true, x: 10, y: 10, w: 100, h: 50,
      children: [
        { kind: "Mask", mode, op, children: [{ kind: "Rect", fill: "white", blend: "multiply" }] },
        { kind: "Rect", fill: "red" },
      ],
    }]);
    const g = one(root, "Group");
    const maskId = /^url\(#(.+)\)$/.exec(String(styleOf(g).get("mask")))?.[1];
    const mask = all(g).find((n) => n.localName === "mask");
    assert.equal(mask?.getAttribute("id"), maskId);
    assert.equal(mask?.getAttribute("style"), "mask-type: alpha");
    const filterId = /^url\(#(.+)\)$/.exec(String(elements(mask)[0]?.getAttribute("filter")))?.[1];
    const filter = all(g).find((n) => n.localName === "filter" && n.getAttribute("id") === filterId) as FakeNode;
    assert.deepEqual(elements(filter).map((c) => c.localName),
      mode === "luma" ? ["feColorMatrix", "feComposite", "feComponentTransfer"] : ["feColorMatrix"]);
    // The mask's Rect is inside the <mask>, the content's outside it.
    const rects = find(root, "Rect");
    assert.equal(rects.length, 2);
    assert.ok(all(mask).includes(rects[0] as FakeNode));
    assert.ok(!all(mask).includes(rects[1] as FakeNode));
  }
  assert.throws(() => draw([{ kind: "Mask", children: [] }]), code("OX_SCENE", /only a direct child of a <Group>/));
  assert.throws(() => draw([{ kind: "Group", children: [{ kind: "Mask" }, { kind: "Mask" }] }]), code("OX_SCENE", /at most one <Mask>/));
  // An empty mask keeps nothing (source-in).
  assert.equal(find(draw([{ kind: "Group", children: [{ kind: "Mask" }, { kind: "Rect", fill: "red" }] }]), "Rect").length, 0);
});

void test("group effects: a backdrop blur is a sibling before the group's element with backdrop-filter, its box as clip-path, the group's opacity", () => {
  const root = draw([
    { kind: "Rect", fill: "white" },
    { kind: "Group", x: 10, y: 20, w: 60, h: 40, clip: { radius: 8 }, opacity: 0.5, backdropBlur: 6, children: [{ kind: "Rect", fill: "rgba(255,255,255,0.25)" }] },
  ]);
  const backdrop = one(root, "Backdrop");
  const g = one(root, "Group");
  const siblings = elements(root);
  assert.deepEqual(siblings.map((n) => n.getAttribute("data-ox")), ["Rect", "Backdrop", "Group"]);
  const style = styleOf(backdrop);
  assert.deepEqual([style.get("backdrop-filter"), style.get("opacity"), style.get("left"), style.get("top")], ["blur(3px)", "0.5", styleOf(g).get("left"), styleOf(g).get("top")]);
  assert.match(String(style.get("clip-path")), /^path\("M 8 0 /);
  // A frosted group with no children draws its backdrop.
  assert.equal(find(draw([{ kind: "Group", w: 20, h: 20, backdropBlur: 2 }]), "Backdrop").length, 1);
});

void test("group effects: opacity around an effect's group counts toward the depth limit as natively", () => {
  const nest = (n: number): Node2D => n === 0 ? { kind: "Text", text: "a" }
    : { kind: "Group", opacity: 0.5, children: [{ kind: "Group", filter: [{ blur: 2 }], children: [nest(n - 1)] }] };
  draw([nest(7)]);
  assert.throws(() => draw([nest(8)]), code("OX_SCENE", /groups nest 16 deep; at most 15/));
});

void test("group effects: a Mask child of a Group around a Shot is drawn inside the shot's box, in the group's element there; a backdropBlur around a Shot is code 2", () => {
  for (const maskFirst of [true, false]) {
    const mask = { kind: "Mask", children: [{ kind: "Group", w: 30, children: [{ kind: "Rect", fill: "white" }] }] } as const;
    const shot = { kind: "Shot", children: [{ kind: "Rect", fill: "blue" }] } as const;
    const root = draw([{ kind: "Rect", fill: "red" }, { kind: "Group", children: maskFirst ? [mask, shot] : [shot, mask] }] as unknown as Node2D[]);
    const s = one(root, "Shot");
    // The masked group's element (the mask's own Group is inside its <mask>).
    const g = find(s, "Group")[0] as FakeNode;
    const maskId = /^url\(#(.+)\)$/.exec(String(styleOf(g).get("mask")))?.[1];
    const m = all(g).find((n) => n.localName === "mask") as FakeNode;
    assert.equal(m.getAttribute("id"), maskId);
    // The mask's Rect inside the <mask>, the shot's content outside it, both in the shot.
    const rects = find(s, "Rect");
    assert.equal(rects.length, 2);
    assert.ok(all(m).includes(rects[0] as FakeNode) !== all(m).includes(rects[1] as FakeNode));
  }
  assert.throws(() => draw([{ kind: "Group", backdropBlur: 4, children: [{ kind: "Shot", children: [{ kind: "Rect", fill: "blue" }] }] }]),
    code("OX_USAGE", /backdropBlur around a <Shot>.*not supported yet \(it needs .*put the backdropBlur on a <Group> inside the <Shot>/));
});

void test("group effects: a shot or an effect group holding a backdrop blur is its Backdrop Root (an identity filter where it has no filter or mask)", () => {
  const frosted = { kind: "Group", w: 20, h: 20, backdropBlur: 2 } as const;
  const root = draw([
    { kind: "Shot", children: [
      { kind: "Rect", fill: "white" },
      { kind: "Group", w: 60, h: 40, backdropBlur: 4, children: [frosted] },
      { kind: "Group", w: 60, h: 40, filter: [{ blur: 2 }], children: [frosted] },
    ] },
  ]);
  assert.equal(styleOf(one(root, "Shot")).get("filter"), "opacity(1)");
  const groups = find(root, "Group").filter((g) => g.getAttribute("data-ox-effects") === "true");
  const filters = groups.map((g) => styleOf(g).get("filter"));
  // The outer frosted group, its inner one (no backdrop inside: no filter), the blurred one, its inner one.
  assert.deepEqual(filters, ["opacity(1)", undefined, "blur(1px)", undefined]);
  // Without a backdrop inside, no identity filter.
  assert.equal(styleOf(one(draw([{ kind: "Shot", children: [{ kind: "Rect", fill: "red" }] }]), "Shot")).get("filter"), undefined);
});

void test("group effects: a group whose Mask cuts nothing is isolated, a Backdrop Root around a backdrop, and counts toward the depth limit as natively", () => {
  const red = { kind: "Rect", fill: "red" } as const;
  const nothing = { kind: "Mask", op: "destination-out", children: [] } as const;
  const styles = styleOf(one(draw([red, { kind: "Group", children: [nothing, { ...red, blend: "screen" }] }]), "Group"));
  assert.deepEqual([styles.get("isolation"), styles.get("mask"), styles.get("filter")], ["isolate", undefined, undefined]);
  const frosted = find(draw([red, { kind: "Group", children: [nothing, { kind: "Group", backdropBlur: 2 }] }]), "Group")[0] as FakeNode;
  assert.equal(styleOf(frosted).get("filter"), "opacity(1)");
  const nest = (n: number): Node2D[] => n === 0 ? [red] : [red, { kind: "Group", children: [nothing, ...nest(n - 1), { ...red, blend: "screen" }] }];
  const native = { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(() => undefined) };
  assert.equal(buildPacket(nest(15), native).groups.length, 15);
  draw(nest(15));
  for (const f of [() => buildPacket(nest(16), native), () => draw(nest(16))])
    assert.throws(f, code("OX_SCENE", /groups nest 16 deep; at most 15/));
});

void test("group effects: layers beside a Shot that draws nothing share one element of the group above both, under its Mask", () => {
  const red = { kind: "Rect", fill: "red" } as const;
  const empty = { kind: "Shot", children: [] } as const;
  const root = draw([{ kind: "Group", opacity: 0.5, children: [empty, red, { kind: "Mask", children: [red] }, red] }]);
  const g = one(root, "Group");
  assert.match(String(styleOf(g).get("mask")), /^url\(#/);
  assert.equal(elements(g).filter((e) => e.getAttribute("data-ox") === "Rect").length, 2);
});

void test("group effects: the elements draw the pixel computed from their tree alone and refuse what the native backend refuses, with empty Masks, radii of 0 and Shots (seeded)", () => {
  const native = { width: 320, height: 180, measureText, reportFont: () => undefined, canvases: canvasHandles(() => undefined) };
  const end = performance.now() + 30_000;
  /** What `f` returns, or the message it refuses with. */
  const run = <T,>(f: () => T): T | string => {
    try {
      return f();
    } catch (e) {
      return (e as Error).message;
    }
  };
  let drawn = 0;
  for (let seed = 1; seed <= 2000; seed++) {
    assert.ok(performance.now() < end, `over 30 s at seed ${String(seed)}`);
    const tree = randomTree(seed);
    const p = run(() => buildPacket(tree, native));
    if (typeof p === "string") {
      assert.equal(run(() => draw(tree)), p, `seed ${String(seed)}`);
      continue;
    }
    drawn++;
    const [got, want] = [domPixel(draw(tree)), treePixel(tree)];
    assert.ok(samePixel(got, want), `seed ${String(seed)}: ${got.join(",")} instead of ${want.join(",")}`);
  }
  assert.ok(drawn > 1500, `${String(drawn)} drawn`);
});
