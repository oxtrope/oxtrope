// The native 2D backend: the model → layers and compositor groups. The trees are written by hand in the shape a host
// reconciler commits (a type, props, children, `hidden`) and read as the model by `modelOf` below, a reduced form of
// `@oxtrope/react`'s conversion (tested there); the model read directly: ./model.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPacket, canvasHandles, type CanvasSource, type NativeOptions, type Node2D, type Packet, type SourceSize, type SvgChild,
} from "../src/index.ts";

import { packetPixel, randomTree, samePixel, treePixel } from "./one-pixel.ts";

/** A hand-built tree node: a primitive or an SVG element by type, a text (`#text`), hidden by a Suspense boundary. */
interface HostNode {
  readonly type: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly HostNode[];
  readonly hidden: boolean;
}

const TEXT_NODE = "#text";
const HOST = { Group: "Group", Rect: "Rect", Sprite: "Sprite", Text: "Text", Svg: "Svg", Video: "Video" } as const;
const SHOT = "Shot";
const STAGE = "Stage";

const el = (type: string, props: Record<string, unknown> = {}, ...children: HostNode[]): HostNode =>
  ({ type, props, children, hidden: false });
const text = (s: string): HostNode => el(TEXT_NODE, { text: s });
const group = (props: Record<string, unknown>, ...children: HostNode[]) => el(HOST.Group, props, ...children);
const rect = (props: Record<string, unknown>) => el(HOST.Rect, props);
const label = (props: Record<string, unknown>) => el(HOST.Text, props);
const svg = (props: Record<string, unknown>, ...children: HostNode[]) => el(HOST.Svg, props, ...children);
const sprite = (props: Record<string, unknown>) => el(HOST.Sprite, props);

/**
 * The model of a hand-built tree, with the image sizes its `Sprite`s carry (`size`): hidden subtrees left out, a text
 * outside `Text`/`Svg` kept as a string and another type kept as a node of that kind (both for the backend to refuse),
 * SVG children as element objects, `Stage` with its box only (drawing is the runtime's).
 */
function modelOf(nodes: readonly HostNode[]): { nodes: Node2D[]; sizes: Map<string, SourceSize> } {
  const sizes = new Map<string, SourceSize>();
  const svgChildren = (hosts: readonly HostNode[]): SvgChild[] => hosts.filter((h) => !h.hidden).map((h) =>
    h.type === TEXT_NODE ? String(h.props.text) : { type: h.type, attributes: { ...h.props }, children: svgChildren(h.children) });
  const one = (h: HostNode): Node2D => {
    if (h.type === TEXT_NODE) return String(h.props.text) as unknown as Node2D;
    if (h.type === HOST.Svg) return { ...h.props, kind: "Svg", children: svgChildren(h.children) };
    if (h.type === HOST.Sprite) {
      const { size, ...props } = h.props;
      if (typeof props.src === "string" && size !== undefined) sizes.set(props.src, size as SourceSize);
      return { ...props, kind: "Sprite" } as Node2D;
    }
    if (h.type === STAGE)
      return { ...h.props, kind: "Stage", key: "s", width: h.props.width as number, height: h.props.height as number, draw: () => undefined, dirty: () => true };
    const children = h.type === HOST.Rect || h.type === HOST.Text || h.type === HOST.Video ? {} : { children: list(h.children) };
    return { ...h.props, kind: h.type, ...children } as unknown as Node2D;
  };
  const list = (hosts: readonly HostNode[]): Node2D[] => hosts.filter((h) => !h.hidden).map(one);
  return { nodes: list(nodes), sizes };
}

/** `buildPacket` over the model of a hand-built tree, with the image sizes its `Sprite`s carry. */
function packet(nodes: readonly HostNode[], options: NativeOptions): Packet {
  const { nodes: model, sizes } = modelOf(nodes);
  return buildPacket(model, options, (src) => sizes.get(src));
}

interface Calls {
  weights: { css: string; text: string; path: string }[];
  uploads: { id: number; width: number; height: number; bytes: number }[];
}

function backend(extra: Partial<NativeOptions> = {}): { options: NativeOptions; calls: Calls } {
  const calls: Calls = { weights: [], uploads: [] };
  const options: NativeOptions = {
    width: 320, height: 180,
    // 10 px per character.
    measureText: (s) => Array.from(s).length * 10,
    reportFont: (css, t, path) => {
      calls.weights.push({ css, text: t, path });
    },
    canvases: canvasHandles((id, width, height, rgba) => calls.uploads.push({ id, width, height, bytes: rgba.length })),
    ...extra,
  };
  return { options, calls };
}

const build = (nodes: HostNode[], extra: Partial<NativeOptions> = {}): Packet => packet(nodes, backend(extra).options);
const doc = (p: Packet, i: number): string => new TextDecoder().decode(p.layers[i]?.bytes);
const code = (c: string, message?: RegExp) => (e: unknown) =>
  (e as { code?: unknown }).code === c && (message === undefined || message.test((e as Error).message));
const close = (a: readonly number[] | undefined, b: readonly number[], eps = 1e-9): void => {
  assert.ok(a !== undefined && a.length === b.length && a.every((v, i) => Math.abs(v - (b[i] ?? NaN)) <= eps), `${JSON.stringify(a)} ≉ ${JSON.stringify(b)}`);
};

function canvas(width: number, height: number): CanvasSource & { reads: number; width: number; height: number } {
  const c = {
    width, height, reads: 0,
    getContext: () => ({
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        c.reads++;
        return { data: new Uint8ClampedArray(w * h * 4) };
      },
    }),
  };
  return c;
}

void test("a solid Rect is a Solid layer: premultiplied color, its box from the Group positions (px, relative)", () => {
  const p = build([group({ x: 10, y: 20, w: 100, h: 50 }, group({ x: 5, y: 5, w: 20, h: 10 }, rect({ fill: "rgba(255, 0, 0, 0.5)" })))]);
  assert.equal(p.layers.length, 1);
  assert.deepEqual(p.layers[0], { kind: "Solid", shot_idx: 0, group: 0, dst_rect: [15, 25, 20, 10], opacity: 1, rgba: [0.5, 0, 0, 0.5], path: "Group[0] > Group[0] > Rect[0]" });
  assert.deepEqual(p.layers.map((l) => l.path), ["Group[0] > Group[0] > Rect[0]"]);
  // A primitive without a Group fills the frame.
  assert.deepEqual(build([rect({ fill: "#00ff00" })]).layers[0]?.dst_rect, [0, 0, 320, 180]);
});

void test("vector primitives merge into one SVG document with the SVG namespace on its root; Sprite breaks the merge", () => {
  const c = canvas(4, 4);
  const p = build([
    group({ x: 10, y: 10, w: 50, h: 20 }, rect({ fill: "red", radius: 4 })), // rounded → <rect>
    group({ x: 10, y: 40, w: 100, h: 20 }, label({ text: "hi" })),
    group({ x: 0, y: 0, w: 4, h: 4 }, sprite({ src: c })),
    svg({ viewBox: "0 0 10 10" }, el("circle", { cx: 5, cy: 5, r: 5, strokeWidth: 2 })),
  ]);
  assert.deepEqual(p.layers.map((l) => l.kind), ["Svg", "Sprite", "Svg"]);
  const first = doc(p, 0);
  assert.match(first, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink" width="\d+" height="\d+">/);
  assert.match(first, /<rect width="50" height="20" rx="4" ry="4" fill="rgb\(255,0,0\)"\/>/);
  assert.match(first, /<tspan x="0" y="7\.2">hi<\/tspan>/);
  // The document covers its primitives only, in whole px, and the content moves into it.
  const [x, y, w, h] = p.layers[0]?.dst_rect ?? [];
  assert.ok(x !== undefined && y !== undefined && w !== undefined && h !== undefined && Number.isInteger(x) && Number.isInteger(w));
  assert.ok(x <= 10 && y <= 10 && x + w >= 60 && y + h >= 60);
  assert.match(doc(p, 2), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]* width="320" height="180"><g transform="matrix\(1,0,0,1,0,0\)"><svg width="320" height="180" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" stroke-width="2"\/><\/svg><\/g><\/svg>$/);
  assert.deepEqual(p.layers.map((l) => l.path), ["Group[0] > Rect[0]", "Group[2] > Sprite[0]", "Svg[0]"]);
});

void test("a shot boundary breaks the merge; shot_idx in tree order; layers outside a shot are shot 0", () => {
  const p = build([
    el(SHOT, {}, label({ text: "a" })),
    el(SHOT, {}, label({ text: "b" }), rect({ fill: "blue", stroke: "white" })),
  ]);
  assert.deepEqual(p.layers.map((l) => [l.kind, l.shot_idx]), [["Svg", 0], ["Svg", 1]]);
  assert.match(doc(p, 1), /<tspan[^>]*>b<\/tspan>.*<rect x="0\.5" y="0\.5" width="319" height="179" fill="rgb\(0,0,255\)" stroke="rgb\(255,255,255\)" stroke-width="1"\/>/);
  assert.deepEqual(build([label({ text: "a" })]).layers[0]?.shot_idx, 0);
});

void test("Group opacity: one layer → its multiplier; one SVG document → <g opacity>; otherwise a compositor group", () => {
  const one = build([group({ opacity: 0.5 }, group({ opacity: 0.5 }, rect({ fill: "white" })))]);
  assert.deepEqual(one.groups, []);
  assert.equal(one.layers[0]?.opacity, 0.25);

  const vec = build([group({ opacity: 0.4 }, label({ text: "a" }), rect({ fill: "red", radius: 2 }))]);
  assert.deepEqual(vec.groups, []);
  assert.equal(vec.layers.length, 1);
  assert.match(doc(vec, 0), /<g opacity="0\.4"><g transform=.*<text.*<rect/);

  const c = canvas(2, 2);
  const mixed = build([
    rect({ fill: "black" }),
    group({ opacity: 0.5 },
      rect({ fill: "red" }),
      group({ opacity: 0.5 }, rect({ fill: "blue" }), sprite({ src: c })),
      label({ text: "t" })),
    rect({ fill: "green" }),
  ]);
  // Parents before children; membership on every layer; the inner group's parent is the outer one.
  assert.deepEqual(mixed.groups, [{ parent: 0, opacity: 0.5 }, { parent: 1, opacity: 0.5 }]);
  assert.deepEqual(mixed.layers.map((l) => [l.kind, l.group, l.opacity]), [
    ["Solid", 0, 1], ["Solid", 1, 1], ["Solid", 2, 1], ["Sprite", 2, 1], ["Svg", 1, 1], ["Solid", 0, 1],
  ]);
  // Opacity 0 draws nothing; values outside 0–1 clamp.
  assert.deepEqual(build([group({ opacity: 0 }, rect({ fill: "red" }))]).layers, []);
  assert.equal(build([group({ opacity: 3 }, rect({ fill: "red" }))]).layers[0]?.opacity, 1);
});

/** The output px of the box px `(x, y)` of a clip stack entry (its `transform` is output px → box px). */
const fromBox = (t: readonly number[] | undefined, x: number, y: number): [number, number] => {
  const [a = NaN, b = NaN, c = NaN, d = NaN, e = NaN, f = NaN] = t ?? [];
  const det = a * d - b * c;
  const [u, v] = [x - e, y - f];
  return [(d * u - c * v) / det, (a * v - b * u) / det];
};

void test("Group clip: <clipPath> in SVG (with rx for the radius); on other layers the clip stack, one entry per clipping group with its own box and radius", () => {
  const c = canvas(4, 4);
  const p = build([
    group({ x: 10, y: 10, w: 100, h: 100, clip: true },
      group({ x: 50, y: 50, w: 100, h: 100, clip: true }, sprite({ src: c }), label({ text: "x" }))),
  ]);
  assert.deepEqual(p.layers[0]?.clip, [
    { transform: [1, 0, 0, 1, -10, -10], size: [100, 100], radius: 0 },
    { transform: [1, 0, 0, 1, -60, -60], size: [100, 100], radius: 0 },
  ]);
  assert.equal(p.layers[0].box_transform, undefined);
  assert.match(doc(p, 1), /<clipPath id="bf2d-0" clipPathUnits="userSpaceOnUse"><rect width="100" height="100" transform="matrix\(1,0,0,1,10,10\)"\/><\/clipPath><g clip-path="url\(#bf2d-0\)"><clipPath id="bf2d-1"/);
  // A layer entirely outside its clip's bounds is not emitted.
  assert.deepEqual(build([group({ w: 10, h: 10, clip: true }, group({ x: 50 }, rect({ fill: "red" })))]).layers, []);
  // The radius: rx/ry in SVG, `radius` on the stack entry; clamped to half the shorter side.
  const round = build([group({ w: 100, h: 50, clip: { radius: 8 } }, label({ text: "x" }), sprite({ src: c }))]);
  assert.match(doc(round, 0), /<clipPath[^>]*><rect width="100" height="50" rx="8" ry="8" transform="matrix\(1,0,0,1,0,0\)"\/>/);
  assert.equal(round.layers[1]?.clip?.[0]?.radius, 8);
  assert.equal(build([group({ w: 100, h: 50, clip: { radius: 80 } }, sprite({ src: c }))]).layers[0]?.clip?.[0]?.radius, 25);
  assert.deepEqual(build([group({ w: 100, h: 50, clip: {} }, sprite({ src: c }))]).layers[0]?.clip?.[0]?.radius, 0);
  for (const bad of [{ radius: -1 }, { radius: NaN }, 3, "yes", null])
    assert.throws(() => build([group({ clip: bad }, sprite({ src: c }))]), code("OX_SCENE"), JSON.stringify(bad));
  assert.equal(build([group({ clip: false }, sprite({ src: c }))]).layers[0]?.clip, undefined);
});

void test("a clip in a rotated, skewed or mirrored group clips every layer kind in its own box: SVG through <clipPath>, other layers through the stack", () => {
  const rotated = (child: HostNode) => group({ x: 10, y: 10, w: 100, h: 50, clip: { radius: 6 }, transform: { rotate: 30 } }, child);
  const svgOnly = build([rotated(label({ text: "x" }))]);
  assert.match(doc(svgOnly, 0), /<clipPath[^>]*><rect width="100" height="50" rx="6" ry="6" transform="matrix\(0\.866025,0\.5,-0\.5,0\.866025,/);
  // A sprite takes the turned box: its entry maps the box corners back to where the group drew them.
  const s = build([rotated(sprite({ src: canvas(1, 1) }))]).layers[0];
  const entry = s?.clip?.[0];
  assert.deepEqual([entry?.size, entry?.radius], [[100, 50], 6]);
  const cos = Math.cos(Math.PI / 6);
  // T(10,10) · R(30°) about the box center (50, 25).
  const at = (x: number, y: number): [number, number] => [10 + 50 + (x - 50) * cos - (y - 25) * 0.5, 10 + 25 + (x - 50) * 0.5 + (y - 25) * cos];
  for (const [x, y] of [[0, 0], [100, 0], [0, 50], [100, 50]] as const) close(fromBox(entry?.transform, x, y), at(x, y), 1e-6);
  // A solid Rect turned back upright stays a Solid layer and takes the turned clip too.
  const solid = build([rotated(group({ transform: { rotate: -30 } }, rect({ fill: "red" })))]).layers[0];
  assert.equal(solid?.kind, "Solid");
  assert.equal(solid.clip?.length, 1);
  // Mirrored, quarter-turned and skewed clips are their own boxes too.
  for (const transform of [{ scale: { x: -1, y: 1 } }, { rotate: 90 }, { skewX: 10 }]) {
    const l = build([group({ w: 100, h: 50, clip: true, transform }, sprite({ src: canvas(1, 1) }))]).layers[0];
    const m = l?.clip?.[0]?.transform;
    assert.ok(m !== undefined, JSON.stringify(transform));
    // The box center stays where the group's origin (the center) is.
    close(fromBox(m, 50, 25), [50, 25], 1e-9);
  }
});

void test("a layer outside a clip is dropped only past the clip's AA fringe (its bounds grown by 1 px); a zero-size clip drops it", () => {
  // The clip box is x 0..10; the sprite starts at x0.
  const at = (x0: number, w = 10) => build([group({ w, h: 10, clip: true }, group({ x: x0, w: 4, h: 4 }, sprite({ src: canvas(1, 1) })))]).layers;
  assert.equal(at(10.5).length, 1); // 0.5 px past the edge: in the fringe
  assert.equal(at(11).length, 0); // 1 px past it: touches the grown bounds only
  assert.equal(at(12).length, 0);
  assert.equal(at(0, 0).length, 0);
});

void test("clipping groups nest without a limit: a layer's clip stack 40 deep, one clip per group; an SVG layer clips in its document", () => {
  const nested = (n: number, leaf: HostNode): HostNode => (n === 0 ? leaf : group({ clip: true, transform: { rotate: 1 } }, nested(n - 1, leaf)));
  assert.equal(build([nested(40, sprite({ src: canvas(1, 1) }))]).layers[0]?.clip?.length, 40);
  assert.equal(build([nested(40, rect({ fill: "red" }))]).layers[0]?.kind, "Svg");
});

/** `m` applied to `(x, y)`, `m` a CSS `matrix()` as six numbers. */
const mapBy = (m: readonly number[] | undefined, x: number, y: number): [number, number] =>
  [(m?.[0] ?? NaN) * x + (m?.[2] ?? NaN) * y + (m?.[4] ?? NaN), (m?.[1] ?? NaN) * x + (m?.[3] ?? NaN) * y + (m?.[5] ?? NaN)];

/** The normalized box position at the output px `(x, y)` of a layer (`dst_rect`, `box_transform`). */
const boxAt = (l: { dst_rect: number[]; box_transform?: number[] } | undefined, x: number, y: number): [number, number] => {
  const [dx = NaN, dy = NaN, dw = NaN, dh = NaN] = l?.dst_rect ?? [];
  return mapBy(l?.box_transform ?? [1, 0, 0, 1, 0, 0], (x - dx) / dw, (y - dy) / dh);
};

void test("transform: about the box center by default; a turned layer's dst_rect is its box's bounds and box_transform maps it to the box", () => {
  const c = canvas(10, 10);
  const p = build([group({ x: 100, y: 50, w: 40, h: 20, transform: { rotate: 90 } }, sprite({ src: c }))]);
  const s = p.layers[0];
  // 40×20 about (120, 60) turned 90°: 20×40 centered there.
  close(s?.dst_rect, [110, 40, 20, 40]);
  // The box's top-left corner is drawn at the top-right of dst (clockwise turn); the sprite fills its box.
  close(boxAt(s, 130, 40), [0, 0]);
  close(boxAt(s, 120, 60), [0.5, 0.5]);
  close(boxAt(s, 110, 80), [1, 1]);
  assert.deepEqual(s?.sprite?.transform, [1, 0, 0, 1, 0, 0]);
  // Unturned: no box_transform, transform the identity.
  const plain = build([group({ w: 10, h: 10 }, sprite({ src: c }))]).layers[0];
  assert.equal(plain?.box_transform, undefined);
  assert.deepEqual(plain?.sprite?.transform, [1, 0, 0, 1, 0, 0]);
  // Box space: repeat and mask under a rotation, skew or mirror are drawn in the box.
  for (const transform of [{ rotate: 30 }, { skewX: 10 }, { scale: { x: -1, y: 1 } }, { rotate: 180 }]) {
    const l = build([group({ w: 40, h: 20, transform }, sprite({ src: c, repeat: true, mask: c, uv: { x: 0, y: 0, w: 20, h: 20 } }))]).layers[0];
    assert.ok(l?.box_transform !== undefined, JSON.stringify(transform));
    // The box center is the group's origin; the sprite's own mapping does not see the group matrix.
    close(boxAt(l, 20, 10), [0.5, 0.5], 1e-9);
    assert.deepEqual(l.sprite?.transform, [1, 0, 0, 1, 0, 0]);
    close(l.sprite.uv, [0, 0, 2, 2]);
  }
  // Mirrored: the box is dst_rect flipped.
  assert.deepEqual(build([group({ w: 40, h: 20, transform: { scale: { x: -1, y: 1 } } }, sprite({ src: c, repeat: true }))]).layers[0]?.box_transform, [-1, 0, 0, 1, 1, 0]);
  // A zero scale (a pop-in's first frame) draws nothing, no error.
  for (const transform of [{ scale: 0 }, { scale: { x: 0, y: 1 } }])
    assert.deepEqual(build([group({ w: 40, h: 20, transform }, sprite({ src: c, repeat: true, mask: c }))]).layers, [], JSON.stringify(transform));
  const scaled = build([group({ x: 10, y: 10, w: 10, h: 10, transform: { scale: 2, origin: { x: 0, y: 0 }, translate: { x: 5 } } }, rect({ fill: "red" }))]);
  assert.deepEqual(scaled.layers[0]?.dst_rect, [15, 10, 20, 20]);
});

void test("Sprite: canvas uploaded once per canvas object; uv in source px; fit contain/cover; tint, mask, blend", () => {
  const { options, calls } = backend();
  const c = canvas(8, 4);
  for (let frame = 0; frame < 3; frame++) packet([group({ w: 8, h: 4 }, sprite({ src: c }))], options);
  assert.deepEqual(calls.uploads, [{ id: 1, width: 8, height: 4, bytes: 128 }]);
  assert.equal(c.reads, 1);
  const other = canvas(8, 4);
  const p = packet([group({ w: 80, h: 80 }, sprite({ src: other, mask: c, uv: { x: 2, y: 0, w: 4, h: 2 }, fit: "contain", tint: 1.7, blend: "screen", nearest: true, repeat: true }))], options);
  assert.equal(calls.uploads.length, 2);
  // 4×2 contained in 80×80: 80×40 in the middle.
  assert.deepEqual(p.layers[0], {
    kind: "Sprite", shot_idx: 0, group: 0, dst_rect: [0, 20, 80, 40], opacity: 1, blend: "screen",
    sprite: { src: 2, mask: 1, uv: [0.25, 0, 0.75, 0.5], transform: [1, 0, 0, 1, 0, 0], tint: [1.7, 1.7, 1.7, 1], nearest: true, repeat: true },
    path: "Group[0] > Sprite[0]",
  });
  // cover: the middle of the cutout fills the box.
  const cover = packet([group({ w: 80, h: 80 }, sprite({ src: other, fit: "cover" }))], options);
  assert.deepEqual(cover.layers[0]?.dst_rect, [0, 0, 80, 80]);
  close(cover.layers[0].sprite?.uv, [0.25, 0, 0.75, 1]);
  // An asset source with a size from the backend; a colour tint is premultiplied.
  const asset = packet([sprite({ src: "asset://gui/icons.png", size: { width: 64, height: 32 }, uv: { x: 16, y: 0, w: 16, h: 16 }, tint: "rgba(255,255,0,0.5)" })], options);
  assert.deepEqual(asset.layers[0]?.sprite?.src, "asset://gui/icons.png");
  assert.deepEqual(asset.layers[0].sprite.uv, [0.25, 0, 0.5, 0.5]);
  assert.deepEqual(asset.layers[0].sprite.tint, [0.5, 0.5, 0, 0.5]);
  // A resized canvas breaks the immutability invariant.
  c.width = 16;
  assert.throws(() => packet([sprite({ src: c })], options), code("OX_SCENE"));
  // Without pixels (the NoGpu dry run) a canvas gets its handle through the upload with its size and an empty rgba,
  // once per canvas object, without a pixel readback.
  const noGpu = canvas(8, 4);
  const told: [unknown, number][] = [];
  const sized: [number, number, number, number][] = [];
  const ids = canvasHandles((id, w, h, rgba) => sized.push([id, w, h, rgba.length]), { pixels: false, onHandle: (cv, id) => told.push([cv, id]) });
  assert.deepEqual([ids.handleOf(noGpu, "Sprite[0]"), ids.handleOf(noGpu, "Sprite[0]")], [1, 1]);
  assert.equal(noGpu.reads, 0);
  assert.deepEqual(sized, [[1, 8, 4, 0]]);
  // The host hears of each new handle once, with its canvas (to release it when collected).
  assert.deepEqual(told, [[noGpu, 1]]);
  assert.throws(() => build([sprite({ src: canvas(1, 1), blend: "plus-lighter" })]), code("OX_SCENE", /blend "plus-lighter": one of normal, multiply/));
  assert.throws(() => build([sprite({ src: "/assets/a.png" })]), code("OX_SCENE"));
  assert.throws(() => build([sprite({ src: "asset://a.png", fit: "cover" })]), code("OX_USAGE"));
});

void test("canvas handles at a shot end: the packet's own stay, the others are released and upload again", () => {
  const uploads: number[] = [];
  const ids = canvasHandles((id) => uploads.push(id));
  const [a, b] = [canvas(2, 2), canvas(4, 4)];
  ids.startPacket();
  assert.deepEqual([ids.handleOf(a, "Sprite[0]"), ids.handleOf(b, "Sprite[1]")], [1, 2]);
  ids.startPacket();
  assert.equal(ids.handleOf(b, "Sprite[1]"), 2);
  const released: number[] = [];
  assert.equal(ids.releaseUnused((id) => released.push(id)), 1);
  assert.deepEqual(released, [1]);
  // Released once: nothing left to release but what the packet uses.
  assert.equal(ids.releaseUnused((id) => released.push(id)), 0);
  // `a` drawn again: a new handle, uploaded again; `b` keeps its own.
  ids.startPacket();
  assert.deepEqual([ids.handleOf(a, "Sprite[0]"), ids.handleOf(b, "Sprite[1]")], [3, 2]);
  assert.deepEqual(uploads, [1, 2, 3]);
  ids.startPacket();
  assert.equal(ids.releaseUnused((id) => released.push(id)), 2);
  assert.deepEqual(released, [1, 2, 3]);
});

void test("Sprite srcTransform: the source turns inside the unmoved box; a glint's repeating tiles stay in the masked icon box", () => {
  const icon = canvas(16, 16);
  const glint = canvas(8, 8);
  // The icon box at (40, 20), drawn at 2× by its group; the glint tiles (uv beyond the 8×8 source) turned 30°.
  const p = build([group({ x: 40, y: 20, w: 16, h: 16, transform: { scale: 2, origin: { x: 0, y: 0 } } },
    sprite({ src: glint, uv: { x: 0, y: 0, w: 16, h: 16 }, repeat: true, mask: icon, tint: 1.7, blend: "screen", srcTransform: { rotate: 30 } }))]);
  const s = p.layers[0];
  // dst_rect is the icon box, not the turned tiles' bounds; uv is the whole (repeating) cutout.
  assert.deepEqual(s?.dst_rect, [40, 20, 32, 32]);
  assert.equal(s.box_transform, undefined);
  assert.deepEqual(s.sprite?.uv, [0, 0, 2, 2]);
  assert.equal(s.sprite.mask, 2);
  const t = s.sprite.transform;
  const map = (x: number, y: number): [number, number] => [(t[0] ?? 0) * x + (t[2] ?? 0) * y + (t[4] ?? 0), (t[1] ?? 0) * x + (t[3] ?? 0) * y + (t[5] ?? 0)];
  // About the box center: the center stays; a box corner reads the source turned back by 30°.
  close(map(0.5, 0.5), [0.5, 0.5]);
  const c = Math.cos(Math.PI / 6);
  const sn = Math.sin(Math.PI / 6);
  close(map(1, 0.5), [0.5 + 0.5 * c, 0.5 - 0.5 * sn]);
  // Without repeat the turned source is cut to the box too; scale and translate move it about the center.
  const moved = build([group({ w: 20, h: 10 }, sprite({ src: glint, srcTransform: { scale: 2, translate: { x: 5 } } }))]).layers[0];
  assert.deepEqual(moved?.dst_rect, [0, 0, 20, 10]);
  close(moved.sprite?.transform, [0.5, 0, 0, 0.5, 0.125, 0.25]);
  // Under a turned group the glint keeps its own mapping in the box; a bad srcTransform value is code 1.
  const turned = build([group({ w: 16, h: 16, transform: { rotate: 10 } }, sprite({ src: glint, uv: { x: 0, y: 0, w: 16, h: 16 }, repeat: true, mask: icon, srcTransform: { rotate: 30 } }))]).layers[0];
  close(turned?.sprite?.transform, t);
  close(boxAt(turned, 8, 8), [0.5, 0.5], 1e-9);
  assert.throws(() => build([sprite({ src: glint, srcTransform: { rotate: NaN } })]), (e: unknown) =>
    code("OX_SCENE")(e) && /<Sprite> srcTransform\.rotate/.test((e as Error).message));
});

void test("Text: lines broken at `wrap`, no family = sans-serif, its font reported with its element path (the clamped weight is the rasterizer's)", () => {
  const { options, calls } = backend();
  const p = packet([group({ x: 0, y: 0, w: 200, h: 100 }, label({ text: "aaa bbb ccc\nd", wrap: 70, font: { size: 10, weight: 700 }, align: "center", color: "#fff" }))], options);
  const svgText = doc(p, 0);
  assert.match(svgText, /<text font-family="sans-serif" font-size="10" font-weight="700" fill="rgb\(255,255,255\)" text-anchor="middle" dominant-baseline="central" xml:space="preserve">/);
  const spans = [...svgText.matchAll(/<tspan x="([\d.]+)" y="([\d.]+)">([^<]*)<\/tspan>/g)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(spans, [["35", "6", "aaa bbb"], ["35", "18", "ccc"], ["35", "30", "d"]]);
  assert.deepEqual(calls.weights, [{ css: "normal 700 10px sans-serif", text: "aaa bbb ccc\nd", path: "Group[0] > Text[0]" }]);
  // The next frame with the same text is not laid out again (one memo per options object).
  let measures = 0;
  const counted = backend({ measureText: (s) => (measures++, Array.from(s).length * 10) }).options;
  const tree = [group({ w: 200, h: 100 }, label({ text: "aaa bbb ccc", wrap: 70 }))];
  packet(tree, counted);
  const first = measures;
  assert.ok(first > 0);
  assert.equal(doc(packet(tree, counted), 0), doc(packet(tree, counted), 0));
  assert.equal(measures, first);
  // A family list, italic, letter spacing and a shadow.
  const styled = doc(build([label({ text: "x", font: { family: "Nunito, 'BF Missing'", style: "italic", letterSpacing: 2 }, shadow: { blur: 4, color: "black" } })]), 0);
  assert.match(styled, /<filter id="bf2d-0" filterUnits="userSpaceOnUse"[^>]*><feDropShadow dx="0" dy="0" stdDeviation="2" flood-color="rgb\(0,0,0\)" flood-opacity="1"\/><\/filter>/);
  assert.match(styled, /font-family="Nunito, 'BF Missing'" font-size="12" font-weight="400" font-style="italic" letter-spacing="2"/);
  // Empty text: no layer and no font lookup.
  const empty = backend();
  assert.deepEqual(packet([label({ text: "" })], empty.options).layers, []);
  assert.deepEqual(empty.calls.weights, []);
  assert.throws(() => build([label({ text: "x", font: { weight: 0 } })]), code("OX_SCENE"));
});

void test("Svg children serialize from the element attributes of the model; the style prop, <style> and HTML outside Svg are code 1", () => {
  const p = build([svg({ viewBox: "0 0 4 4", preserveAspectRatio: "xMinYMin slice" },
    el("defs", {}, el("linearGradient", { id: "g", gradientUnits: "userSpaceOnUse" }, el("stop", { offset: 0, stopColor: "red", stopOpacity: 0.5 }))),
    el("g", { className: "c", strokeLinejoin: "round", paintOrder: "stroke", onClick: () => undefined },
      el("text", { xmlSpace: "preserve", fontFamily: "Nunito" }, text("a < b & \"c\"")),
      el("use", { xlinkHref: "#g", "data-x": "1" })))]);
  const body = doc(p, 0);
  assert.match(body, /<svg width="320" height="180" viewBox="0 0 4 4" preserveAspectRatio="xMinYMin slice">/);
  assert.match(body, /<linearGradient id="g" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="red" stop-opacity="0\.5"\/><\/linearGradient>/);
  assert.match(body, /<g class="c" stroke-linejoin="round" paint-order="stroke"><text xml:space="preserve" font-family="Nunito">a &lt; b &amp; &quot;c&quot;<\/text><use xlink:href="#g" data-x="1"\/><\/g>/);
  assert.throws(() => build([svg({}, el("rect", { style: { fill: "red" } }))]), (e: unknown) =>
    code("OX_SCENE")(e) && /style prop.*Svg\[0\] > rect\[0\]/.test((e as Error).message));
  // A `<style>` element is code 1 with the element path, as in the DOM (packages/react/test/dom.test.ts); the rasterizer refuses it too
  // (`style_element_and_style_attribute_are_code_1_with_the_element_path`).
  assert.throws(() => build([svg({}, el("g", {}, el("style", {}, text("text { font-weight: 900 }"))))]), (e: unknown) =>
    code("OX_SCENE")(e) && /<style> is refused: SVG comes only from element attributes of the model.*, at Svg\[0\] > g\[0\] > style\[0\]$/.test((e as Error).message));
  assert.throws(() => build([group({}, el("div", {}))]), (e: unknown) => code("OX_SCENE")(e) && /<div> is not a 2D primitive/.test((e as Error).message));
  assert.throws(() => build([group({}, text("loose"))]), code("OX_SCENE"));
  assert.throws(() => build([svg({}, el("g", { id: "bf2d-3" }))]), code("OX_SCENE"));
  // An absent style (undefined) is no style, as in the DOM; inside title/desc the rules hold too.
  assert.doesNotThrow(() => build([svg({}, el("rect", { style: undefined }))]));
  assert.throws(() => build([svg({}, el("title", {}, el("b", { style: { color: "red" } })))]), code("OX_SCENE"));
  assert.throws(() => build([svg({}, el("title", {}, el("style", {}, text("rect { fill: red }"))))]), (e: unknown) =>
    code("OX_SCENE")(e) && /<style> is refused.*, at Svg\[0\] > title\[0\] > style\[0\]$/.test((e as Error).message));
  assert.throws(() => build([svg({}, el("desc", { id: "bf2d-1" }))]), code("OX_SCENE"));
  assert.throws(() => build([svg({}, el("rect", { width: NaN }))]), code("OX_SCENE"));
  // Element and attribute names are XML names (code 1 with the element path).
  const at = (re: RegExp) => (e: unknown) => code("OX_SCENE")(e) && re.test((e as Error).message);
  assert.throws(() => build([svg({}, el("g", {}, el("a b", {})))]), at(/element name "a b" is not an XML name, at Svg\[0\] > g\[0\] > a b\[0\]$/));
  assert.throws(() => build([svg({}, el("rect", { "a<b": 1 }))]), at(/attribute name "a<b" is not an XML name, at Svg\[0\] > rect\[0\]$/));
  assert.throws(() => build([svg({}, el("rect", { "1x": 1 }))]), at(/attribute name "1x"/));
  assert.doesNotThrow(() => build([svg({}, el("rect", { "data-é.x_1": 1, xmlLang: "pl" }))]));
  // One id twice in a frame is code 1 with both element paths: in one document, and across documents and shots.
  assert.throws(() => build([svg({}, el("g", { id: "a" })), group({}, svg({}, el("path", { id: "a" })))]),
    at(/SVG id "a" appears twice in one frame \(first at Svg\[0\] > g#a\), at Group\[0\] > Svg\[0\] > path#a$/));
  assert.throws(() => build([svg({}, el("g", { id: "a" }, el("g", { id: "a" })))]), code("OX_SCENE"));
  assert.throws(() => build([svg({}, el("g", { id: "a" })), sprite({ src: canvas(1, 1) }), svg({}, el("g", { id: "a" }))]),
    at(/SVG id "a" appears twice in one frame \(first at Svg\[0\] > g#a\), at Svg\[1\] > g#a$/));
  assert.throws(() => build([el(SHOT, {}, svg({}, el("g", { id: "a" }))), el(SHOT, {}, svg({}, el("g", { id: "a" })))]), code("OX_SCENE"));
  // The backend's own ids restart per document and are not the scene's (their prefix is refused in scene ids).
  const own = build([label({ text: "x", shadow: { blur: 2, color: "red" } }), sprite({ src: canvas(1, 1) }), label({ text: "y", shadow: { blur: 2, color: "red" } })]);
  assert.match(doc(own, 0), /id="bf2d-0"/);
  assert.match(doc(own, 2), /id="bf2d-0"/);
});

void test("documents are clipped to the frame; an empty document is no layer; hidden subtrees are not drawn", () => {
  const off = build([group({ x: 400, y: 0, w: 50, h: 50 }, label({ text: "off" }))]);
  assert.deepEqual(off.layers, []);
  const part = build([group({ x: 300, y: 170, w: 50, h: 50 }, rect({ fill: "red", radius: 3 }))]);
  assert.deepEqual(part.layers[0]?.dst_rect, [300, 170, 20, 10]);
  assert.match(doc(part, 0), /<g transform="translate\(-300,-170\)">/);
  const hidden: HostNode = { ...rect({ fill: "red" }), hidden: true };
  assert.deepEqual(build([hidden]).layers, []);
});

void test("Group opacity folds only into one normal layer: a lone screen Sprite gets a compositor group, so it does not blend with the backdrop", () => {
  const c = canvas(2, 2);
  const normal = build([rect({ fill: "gray" }), group({ opacity: 0.5 }, sprite({ src: c }))]);
  assert.deepEqual(normal.groups, []);
  assert.deepEqual(normal.layers.map((l) => [l.kind, l.group, l.opacity]), [["Solid", 0, 1], ["Sprite", 0, 0.5]]);
  const screen = build([rect({ fill: "gray" }), group({ opacity: 0.5 }, sprite({ src: c, blend: "screen" }))]);
  assert.deepEqual(screen.groups, [{ parent: 0, opacity: 0.5 }]);
  assert.deepEqual(screen.layers.map((l) => [l.kind, l.group, l.opacity, l.blend]), [["Solid", 0, 1, undefined], ["Sprite", 1, 1, "screen"]]);
  // Nested: each opacity is its own group around the screen layer (the kernel multiplies each once).
  const nested = build([group({ opacity: 0.5 }, group({ opacity: 0.8 }, sprite({ src: c, blend: "screen" })))]);
  assert.deepEqual(nested.groups, [{ parent: 0, opacity: 0.5 }, { parent: 1, opacity: 0.8 }]);
  assert.deepEqual(nested.layers.map((l) => [l.group, l.opacity]), [[2, 1]]);
  // Without opacity a screen Sprite blends with what is under its groups.
  assert.deepEqual(build([group({}, sprite({ src: c, blend: "screen" }))]).groups, []);
});

void test("compositor groups nest at most 15 deep: 16 = code 1 with the path of the first layer in the deepest group", () => {
  const nested = (n: number): HostNode => n === 0 ? rect({ fill: "red" }) : group({ opacity: 0.5 }, rect({ fill: "blue" }), nested(n - 1));
  const ok = build([nested(15)]);
  assert.equal(ok.groups.length, 15);
  assert.throws(() => build([nested(16)]), (e: unknown) =>
    code("OX_SCENE")(e) && /groups nest 16 deep; at most 15, at (Group\[0\] > ){16}Rect\[0\]$/.test((e as Error).message));
  // Nesting that folds into a multiplier or into SVG is no compositor group.
  const folded = (n: number): HostNode => n === 0 ? rect({ fill: "red" }) : group({ opacity: 0.9 }, folded(n - 1));
  assert.deepEqual(build([folded(20)]).groups, []);
});

void test("a Sprite uv past its source without repeat is code 1; with repeat it tiles; on the source edge it is fine", () => {
  const c = canvas(8, 4);
  const past = (uv: Record<string, number>) => () => build([sprite({ src: c, uv })]);
  assert.throws(past({ x: 4, y: 0, w: 5, h: 4 }), (e: unknown) =>
    code("OX_SCENE")(e) && /<Sprite> uv 5×4 at \(4, 0\) reaches past the 8×4 source; only a repeating Sprite may, at Sprite\[0\]$/.test((e as Error).message));
  assert.throws(past({ x: -1, y: 0, w: 2, h: 2 }), code("OX_SCENE"));
  assert.throws(past({ x: 0, y: 3, w: 2, h: 2 }), code("OX_SCENE"));
  assert.throws(() => build([sprite({ src: "asset://a.png", size: { width: 16, height: 16 }, uv: { x: 0, y: 0, w: 17, h: 16 } })]), code("OX_SCENE"));
  assert.doesNotThrow(past({ x: 0, y: 0, w: 8, h: 4 }));
  assert.doesNotThrow(past({ x: 6, y: 2, w: 2, h: 2 }));
  assert.deepEqual(build([sprite({ src: c, uv: { x: 4, y: 0, w: 8, h: 4 }, repeat: true })]).layers[0]?.sprite?.uv, [0.5, 0, 1.5, 1]);
  // A source that did not load (`failed`): the whole source over the box, for submit_packet to refuse the file with
  // this layer's path, as without uv or fit.
  for (const extra of [{ uv: { x: 0, y: 0, w: 99, h: 99 } }, { fit: "cover" }]) {
    const failed = build([group({ x: 2, w: 8, h: 4 }, sprite({ src: "asset://no.png", size: { width: 0, height: 0, failed: true }, ...extra }))]);
    assert.deepEqual(failed.layers.map((l) => [l.dst_rect, l.sprite?.uv, l.sprite?.transform, l.path]),
      [[[2, 0, 8, 4], [0, 0, 1, 1], [1, 0, 0, 1, 0, 0], "Group[0] > Sprite[0]"]]);
  }
});

void test("Video and a foreign <Stage> follow any group matrix through their box: rotated, skewed or mirrored", () => {
  const video = el(HOST.Video, { src: "asset://clips/a.mp4", frame: 0, w: 16, h: 9 });
  const stage = el(STAGE, { width: 16, height: 9 });
  for (const transform of [{ rotate: 10 }, { rotate: 90 }, { rotate: 180 }, { skewX: 5 }, { scale: { x: -1, y: 1 } }, { scale: { x: 1, y: -2 } }]) {
    for (const leaf of [video, stage]) {
      const l = build([group({ w: 16, h: 9, transform }, leaf)]).layers[0];
      assert.ok(l?.box_transform !== undefined, JSON.stringify(transform));
      // The group turns its box about the center (8, 4.5): that point is the box center.
      close(boxAt(l, 8, 4.5), [0.5, 0.5], 1e-9);
    }
  }
  // Mirrored: the box's left edge is on the right of dst_rect.
  const mirrored = build([group({ w: 16, h: 9, transform: { scale: { x: -1, y: 1 } } }, stage)]).layers[0];
  close(mirrored?.dst_rect, [0, 0, 16, 9]);
  assert.deepEqual(mirrored?.box_transform, [-1, 0, 0, 1, 1, 0]);
  // A quarter turn: box (0, 0) at the top right of dst_rect.
  const turned = build([group({ w: 16, h: 9, transform: { rotate: 90 } }, video)]).layers[0];
  close(turned?.dst_rect, [3.5, -3.5, 9, 16]);
  close(boxAt(turned, 12.5, -3.5), [0, 0], 1e-9);
  assert.deepEqual(build([group({ w: 16, h: 9, transform: { scale: 2, origin: { x: 0, y: 0 } } }, video)]).layers[0]?.dst_rect, [0, 0, 32, 18]);
  for (const transform of [{ scale: 0 }, { scale: { x: 0, y: 1 } }]) {
    assert.deepEqual(build([group({ w: 16, h: 9, transform }, video)]).layers, [], JSON.stringify(transform));
    assert.deepEqual(build([group({ w: 16, h: 9, transform }, stage)]).layers, [], JSON.stringify(transform));
  }
  assert.throws(() => build([el(HOST.Video, { src: "/clips/a.mp4", frame: 0, w: 1, h: 1 })]), code("OX_SCENE"));
});

void test("output scaling: the layout of the frame maps onto the output size; dst_rect, clips and SVG documents in output px", () => {
  // 320 × 180 at --scale 0.5 → 160 × 90; at 4/3 → 427 × 240 (x by 427/320, y by 240/180).
  const tree = [
    rect({ fill: "#000000" }),
    group({ x: 10, y: 20, w: 100, h: 50, clip: { radius: 4 } },
      el(STAGE, { width: 100, height: 50 }),
      group({ w: 40, h: 20 }, sprite({ src: "asset://img/a.png" })),
      group({ w: 40, h: 20, transform: { rotate: 30 } }, rect({ fill: "#ff0000" }))),
  ];
  const half = build(tree, { output: { width: 160, height: 90 } });
  assert.deepEqual(half.layers.map((l) => l.kind), ["Solid", "Stage3d", "Sprite", "Svg"]);
  assert.deepEqual(half.layers.map((l) => l.dst_rect.slice(0, 2)), [[0, 0], [5, 10], [5, 10], [5, 10]]);
  assert.deepEqual(half.layers[0]?.dst_rect, [0, 0, 160, 90]);
  assert.deepEqual(half.layers[1]?.dst_rect, [5, 10, 50, 25]);
  // The box is the stage's box: no box_transform under a uniform scale.
  assert.equal(half.layers[1].box_transform, undefined);
  // The clip maps output px to the group's box px, its size and radius stay in box px.
  assert.deepEqual(half.layers[1].clip, [{ transform: [2, 0, 0, 2, -10, -20], size: [100, 50], radius: 4 }]);
  // The turned Rect is SVG drawn in output px (its document's matrix carries the 0.5) and clipped by the group box.
  assert.match(doc(half, 3), /<clipPath [^>]*><rect width="100" height="50" rx="4" ry="4" transform="matrix\(0\.5,0,0,0\.5,5,10\)"\/>/);
  // Per axis at 4/3: the frame's 320 × 180 maps onto the 427 × 240 output exactly.
  const third = build(tree, { output: { width: 427, height: 240 } });
  close(third.layers[0]?.dst_rect, [0, 0, 427, 240]);
  close(third.layers[1]?.dst_rect, [10 * 427 / 320, 20 * 240 / 180, 100 * 427 / 320, 50 * 240 / 180]);
  // The SVG document is cut to the output, not to the frame.
  const big = build([group({ x: 300, w: 20, h: 10 }, rect({ fill: "#ff0000", radius: 2 }))], { output: { width: 640, height: 360 } });
  assert.deepEqual(big.layers[0]?.dst_rect, [600, 0, 40, 20]);
  // Without `output` the output is the frame (scale 1).
  assert.deepEqual(build(tree).layers[1]?.dst_rect, [10, 20, 100, 50]);
});

void test("Video and a foreign <Stage> are layers at the box origin; Video carries its frame and a per-element instance id", () => {
  const video = el(HOST.Video, { src: "asset://clips/a.mp4", frame: 12, w: 160, h: 90, fit: "contain" });
  const { options } = backend();
  const p = packet([group({ x: 10, y: 20 }, video), el(STAGE, { width: 320, height: 180 })], options);
  assert.deepEqual(p.layers, [
    { kind: "Video", shot_idx: 0, group: 0, dst_rect: [10, 20, 160, 90], opacity: 1, video: { asset_path: "clips/a.mp4", instance_id: 1, source_frame: 12, object_fit: "contain", w: 160, h: 90 }, path: "Group[0] > Video[0]" },
    { kind: "Stage3d", shot_idx: 0, group: 0, dst_rect: [0, 0, 320, 180], opacity: 1, path: "Stage[0]" },
  ]);
  assert.equal(packet([video], options).layers[0]?.video?.instance_id, 1);
});

void test("Rect gradients in Oxtrope's own forms: linear, radial and conic in box px, written into the layer document", () => {
  const stops = [{ offset: 0, color: "red" }, { offset: 0.5, color: "rgba(0, 255, 0, 0.5)" }, { offset: 1, color: "blue" }];
  const written = '<stop offset="0" stop-color="rgb(255,0,0)"/><stop offset="0.5" stop-color="rgb(0,255,0)" stop-opacity="0.5"/>' +
    '<stop offset="1" stop-color="rgb(0,0,255)"/>';
  const body = (fill: unknown, extra: Record<string, unknown> = {}): string =>
    doc(build([group({ x: 0, y: 0, w: 20, h: 10 }, rect({ fill, ...extra }))]), 0).replace(/^<svg[^>]*><g transform="[^"]*">|<\/g><\/svg>$/g, "");
  assert.equal(body({ from: [2, 1], to: [18, 9], stops }),
    `<linearGradient id="bf2d-0" gradientUnits="userSpaceOnUse" x1="2" y1="1" x2="18" y2="9">${written}</linearGradient>` +
    '<rect width="20" height="10" fill="url(#bf2d-0)"/>');
  assert.equal(body({ center: [5, 4], radius: 6.5, stops }),
    `<radialGradient id="bf2d-0" gradientUnits="userSpaceOnUse" cx="5" cy="4" r="6.5">${written}</radialGradient>` +
    '<rect width="20" height="10" fill="url(#bf2d-0)"/>');
  assert.equal(body({ center: [5, 4], angle: 30, stops }),
    `<conicGradient id="bf2d-0" gradientUnits="userSpaceOnUse" cx="5" cy="4" gradientTransform="rotate(30 5 4)">${written}</conicGradient>` +
    '<rect width="20" height="10" fill="url(#bf2d-0)"/>');
  // Angle 0 needs no transform; the points stay box px with a stroke (the rectangle is inset, its gradient is not).
  assert.equal(body({ center: [10, 5], angle: 0, stops }, { stroke: "black", strokeWidth: 2 }),
    `<conicGradient id="bf2d-0" gradientUnits="userSpaceOnUse" cx="10" cy="5">${written}</conicGradient>` +
    '<rect x="1" y="1" width="18" height="8" fill="url(#bf2d-0)" stroke="rgb(0,0,0)" stroke-width="2"/>');
  // The vertical form: the filled rectangle's bounding box, top to bottom.
  assert.equal(body({ stops }), `<linearGradient id="bf2d-0" x1="0" y1="0" x2="0" y2="1">${written}</linearGradient><rect width="20" height="10" fill="url(#bf2d-0)"/>`);
  // `from` equal to `to` and `radius` 0 paint the last stop's color; still an SVG rect, not a Solid layer.
  for (const fill of [{ from: [3, 3], to: [3, 3], stops }, { center: [3, 3], radius: 0, stops }]) {
    const p = build([rect({ fill })]);
    assert.equal(p.layers[0]?.kind, "Svg", JSON.stringify(fill));
    assert.match(doc(p, 0), /<rect width="\d+" height="\d+" fill="rgb\(0,0,255\)"\/><\/g><\/svg>$/, JSON.stringify(fill));
  }
});

void test("Rect gradients: a key outside the forms, a key of two forms, a missing key or a bad value is code 1", () => {
  const stops = [{ offset: 0, color: "red" }, { offset: 1, color: "blue" }];
  const bad: [unknown, RegExp][] = [
    [{ stops, type: "radial" }, /gradient key "type"/],
    [{ stops, from: [0, 0] }, /linear gradient needs both from and to/],
    [{ stops, to: [0, 0] }, /linear gradient needs both from and to/],
    [{ stops, center: [5, 5] }, /center needs radius \(radial\) or angle \(conic\)/],
    [{ stops, center: [5, 5], radius: 2, angle: 0 }, /keys of two forms/],
    [{ stops, from: [0, 0], to: [1, 1], center: [5, 5], radius: 2 }, /keys of two forms/],
    [{ stops, radius: 2 }, /radius needs center/],
    [{ stops, angle: 2 }, /angle needs center/],
    [{ stops, from: [0], to: [1, 1] }, /from/],
    [{ stops, from: [0, Number.NaN], to: [1, 1] }, /from/],
    [{ stops, from: "0 0", to: [1, 1] }, /from/],
    [{ stops, center: [5, 5], radius: -1 }, /radius/],
    [{ stops, center: [5, 5], radius: Infinity }, /radius/],
    [{ stops, center: [5, 5], angle: Number.NaN }, /angle/],
    [{ stops, center: [5, 5], angle: "90deg" }, /angle/],
    [{ from: [0, 0], to: [1, 1] }, /stops/],
    [{ stops: [], center: [5, 5], angle: 0 }, /stops/],
    [{ stops: [{ offset: 1.5, color: "red" }], center: [5, 5], angle: 0 }, /offset/],
  ];
  for (const [fill, message] of bad)
    assert.throws(() => build([rect({ fill })]), (e: unknown) => code("OX_SCENE")(e) && message.test((e as Error).message) &&
      (e as Error).message.endsWith("at Rect[0]"), JSON.stringify(fill));
  assert.throws(() => build([rect({ fill: {} })]), code("OX_SCENE"));
  // Only a plain object's keys count: an array or a class instance is no gradient (code 1).
  assert.throws(() => build([rect({ fill: ["red"] })]), code("OX_SCENE"));
  assert.throws(() => build([rect({ fill: new (class { from = [0, 0]; })() })]), code("OX_SCENE"));
});

void test("Video fit cover lowers to object_fit cover; another fit is code 1", () => {
  const p = build([el(HOST.Video, { src: "asset://clips/a.mp4", frame: 3, w: 16, h: 9, fit: "cover" })]);
  assert.equal(p.layers[0]?.video?.object_fit, "cover");
  assert.throws(() => build([el(HOST.Video, { src: "asset://clips/a.mp4", frame: 3, w: 16, h: 9, fit: "none" })]), code("OX_SCENE"));
});

/**
 * A merged document with every vector feature of the backend (rotated clip, `<g opacity>`, a gradient, a stroke, a
 * shadow, wrapped lines, a nested `Svg`). The Rust rasterizer checks and draws this same document
 * (`crates/oxtrope-compositor/src/raster/testdata/native-2d.svg`, test `native_2d_backend_document`), so the
 * fixture must equal what the backend writes today.
 */
void test("the backend's documents pass the rasterizer: the fixture the Rust raster test draws is the backend's output", async () => {
  const { readFileSync } = await import("node:fs");
  const fixture = new URL("../../../crates/oxtrope-compositor/src/raster/testdata/native-2d.svg", import.meta.url);
  const p = build([
    group({ x: 20, y: 20, w: 200, h: 100, clip: true, opacity: 0.8, transform: { rotate: 10 } },
      rect({ fill: { stops: [{ offset: 0, color: "#ffcc00" }, { offset: 1, color: "rgba(255, 0, 0, 0.5)" }] }, stroke: "black", strokeWidth: 2, radius: 8 }),
      group({ x: 10, y: 10, w: 180, h: 80 },
        label({ text: "Line one two three", wrap: 120, align: "center", font: { family: "Helvetica", weight: 700, size: 16 }, shadow: { blur: 4, color: "rgba(0,0,0,0.6)" } })),
      group({ x: 150, y: 50, w: 40, h: 40 },
        svg({ viewBox: "0 0 10 10" }, el("circle", { cx: 5, cy: 5, r: 4, fill: "teal" }), el("path", { d: "M1 1L9 9", stroke: "white", strokeWidth: 1.5, strokeLinecap: "round" })))),
  ]);
  assert.equal(p.layers.length, 1);
  assert.equal(`${doc(p, 0)}\n`, readFileSync(fixture, "utf8"), "regenerate the fixture from this test's document");
});

void test("a style prop on a primitive is code 1 with the element path, never ignored, also where it would draw nothing", () => {
  const leaves: [string, HostNode][] = [
    ["Rect", rect({ fill: "red", style: { opacity: 0.5 } })],
    ["Sprite", sprite({ src: canvas(2, 2), style: {} })],
    ["Text", label({ text: "x", style: { color: "red" } })],
    ["Svg", svg({ style: { background: "red" } })],
    ["Video", el(HOST.Video, { src: "asset://clips/a.mp4", frame: 0, w: 4, h: 4, style: {} })],
    ["Stage", el(STAGE, { width: 4, height: 4, style: {} })],
  ];
  for (const [name, leaf] of leaves) {
    assert.throws(() => build([group({ x: 4 }, leaf)]), (e: unknown) =>
      code("OX_SCENE")(e) && new RegExp(`the style prop is refused on <${name}>: no primitive takes one; .*, at Group\\[0\\] > ${name}\\[0\\]$`).test((e as Error).message), name);
  }
  assert.throws(() => build([group({ style: { background: "#000" } }, rect({ fill: "red" }))]), (e: unknown) =>
    code("OX_SCENE")(e) && /the style prop is refused on <Group>.*, at Group\[0\]$/.test((e as Error).message));
  // Also where the primitive would draw nothing (a Group at opacity 0, a Rect without paint).
  assert.throws(() => build([group({ opacity: 0, style: {} })]), code("OX_SCENE"));
  assert.throws(() => build([rect({ style: {} })]), code("OX_SCENE"));
  // `style={undefined}` is no style.
  assert.doesNotThrow(() => build([group({ style: undefined }, rect({ fill: "red", style: undefined }))]));
});

void test("blend: every layer kind carries its mode, normal is absent; a blended vector is its own SVG layer; an unknown mode is code 1", () => {
  const c = canvas(2, 2);
  const stage = el(STAGE, { width: 10, height: 10, blend: "luminosity" });
  const p = build([
    rect({ fill: "red", blend: "multiply" }), label({ text: "a" }), label({ text: "b", blend: "overlay" }), label({ text: "c" }),
    svg({ blend: "hue" }, el("rect", { width: 4, height: 4 })), sprite({ src: c, blend: "difference" }),
    el(HOST.Video, { src: "asset://v.mp4", frame: 0, w: 10, h: 10, blend: "color-burn" }), stage, rect({ fill: "blue" }),
  ]);
  assert.deepEqual(p.layers.map((l) => [l.kind, l.blend]), [
    ["Solid", "multiply"], ["Svg", undefined], ["Svg", "overlay"], ["Svg", undefined], ["Svg", "hue"], ["Sprite", "difference"],
    ["Video", "color-burn"], ["Stage3d", "luminosity"], ["Solid", undefined],
  ]);
  // `normal` is no field at all.
  assert.equal(p.layers.filter((l) => Object.keys(l).includes("blend")).length, 6);
  for (const kind of ["Rect", "Text", "Svg", "Sprite", "Group"] as const) {
    const node = kind === "Group" ? group({ blend: "Multiply" }) : kind === "Sprite" ? sprite({ src: c, blend: "Multiply" })
      : kind === "Text" ? label({ text: "a", blend: "Multiply" }) : kind === "Svg" ? svg({ blend: "Multiply" }) : rect({ fill: "red", blend: "Multiply" });
    assert.throws(() => build([node]), code("OX_SCENE", new RegExp(`<${kind}> blend "Multiply": one of normal, .*luminosity, at ${kind}\\[0\\]$`)));
  }
});

void test("Group blend: a compositor group blended into its parent; opacity around a lone blended layer is a group; around a Shot it is the shot's blend", () => {
  const c = canvas(2, 2);
  const g = build([rect({ fill: "gray" }), group({ blend: "screen" }, label({ text: "a" }), rect({ fill: "red" }))]);
  assert.deepEqual(g.groups, [{ parent: 0, opacity: 1, blend: "screen" }]);
  assert.deepEqual(g.layers.map((l) => [l.kind, l.group]), [["Solid", 0], ["Svg", 1], ["Solid", 1]]);
  // A lone normal layer under a blended group still gets the group (the blend is the group's, not the layer's).
  const lone = build([group({ blend: "darken", opacity: 0.5 }, rect({ fill: "red" }))]);
  assert.deepEqual([lone.groups, lone.layers.map((l) => [l.group, l.opacity, l.blend])], [[{ parent: 0, opacity: 0.5, blend: "darken" }], [[1, 1, undefined]]]);
  // Nested: the inner group's parent is the outer one.
  const nested = build([group({ blend: "multiply" }, group({ blend: "exclusion" }, sprite({ src: c })))]);
  assert.deepEqual(nested.groups, [{ parent: 0, opacity: 1, blend: "multiply" }, { parent: 1, opacity: 1, blend: "exclusion" }]);
  // Opacity around a lone vector of another blend: a compositor group, not <g opacity>, so it does not blend with the backdrop.
  const vec = build([group({ opacity: 0.5 }, label({ text: "a", blend: "multiply" }))]);
  assert.deepEqual([vec.groups, vec.layers.map((l) => [l.group, l.blend])], [[{ parent: 0, opacity: 0.5 }], [[1, "multiply"]]]);
  // Around a Shot: the shot's blend, no compositor group; around a shot drawing nothing and layers outside it, a
  // compositor group of those layers.
  const around = build([group({ blend: "screen" }, el(SHOT, {}, rect({ fill: "red" }), rect({ fill: "blue" })))]);
  assert.deepEqual([around.shots.map((s) => s.blend), around.groups], [["screen"], []]);
  const empty = build([group({ blend: "screen" }, el(SHOT, {}), rect({ fill: "red" }))]);
  assert.deepEqual([empty.groups, empty.layers.map((l) => [l.shot_idx, l.group])], [[{ parent: 0, opacity: 1, blend: "screen" }], [[1, 1]]]);
});

void test("panels: layers below, between and above the shots are panels of their own, not isolated, in tree order", () => {
  const p = build([
    rect({ fill: "black" }),
    el(SHOT, { opacity: 0.5 }, label({ text: "a" })),
    group({ x: 10 }, label({ text: "b" }), rect({ fill: "red", blend: "multiply" })), label({ text: "c" }),
    el(SHOT, {}, rect({ fill: "blue" })),
    group({ opacity: 0 }, rect({ fill: "white" })),
  ]);
  assert.deepEqual(p.shots, [
    { x: 0, y: 0, scale: 1, opacity: 1, isolated: false }, { x: 0, y: 0, scale: 1, opacity: 0.5 },
    { x: 0, y: 0, scale: 1, opacity: 1, isolated: false }, { x: 0, y: 0, scale: 1, opacity: 1 },
    { x: 0, y: 0, scale: 1, opacity: 1, isolated: false },
  ]);
  // The panel boundary breaks the merge; "b" and "c" stay one document (one panel, one group).
  assert.deepEqual(p.layers.map((l) => [l.kind, l.shot_idx, l.blend]),
    [["Solid", 0, undefined], ["Svg", 1, undefined], ["Svg", 2, undefined], ["Solid", 2, "multiply"], ["Svg", 2, undefined], ["Solid", 3, undefined]]);
  // A group with opacity or a blend across a panel boundary is code 1.
  assert.throws(() => build([group({ opacity: 0.5 }, rect({ fill: "red" }), el(SHOT, {}, rect({ fill: "blue" })))]),
    code("OX_SCENE", /<Group> with opacity spans more than one panel/));
  assert.equal(build([el(SHOT, {}), group({ blend: "multiply" }, rect({ fill: "red" }))]).groups.length, 1);
  // Without a Shot every layer is in panel 0, the identity, not isolated.
  assert.deepEqual(build([rect({ fill: "red" })]).shots, [{ x: 0, y: 0, scale: 1, opacity: 1, isolated: false }]);
});

void test("strokes: a Rect's SVG layer grows by the reach of its thin stroke as the rasterizer draws it", () => {
  const at = (transform: Record<string, unknown> | undefined, strokeWidth: number): number[] | undefined =>
    build([group({ x: 10, y: 10, w: 20, h: transform === undefined ? 20 : 2000, ...(transform === undefined ? {} : { transform }) },
      rect({ stroke: "black", strokeWidth }))]).layers[0]?.dst_rect;
  // At its own width (2 px), or through a mask without widening (8 px under scale(1, 0.01), 16 samples down): the box.
  assert.deepEqual(at(undefined, 2), [10, 10, 20, 20]);
  assert.deepEqual(at({ scale: { x: 1, y: 0.01 }, origin: { x: 0, y: 0 } }, 8), [10, 10, 20, 20]);
  // Uniform, 0.2 px widened to 1 px: half of it times √2 at a corner, 0.71 → 1 px.
  assert.deepEqual(at(undefined, 0.2), [9, 9, 22, 22]);
  // scale(1, 0.01): 16 samples leave it 0.16 samples thick, so it is widened 6.25 times, 6.25 px wide along x:
  // 0.5 · 6.25 · √2 = 4.42 → 5 px.
  assert.deepEqual(at({ scale: { x: 1, y: 0.01 }, origin: { x: 0, y: 0 } }, 1), [5, 5, 30, 30]);
});

const MASK = "Mask";

void test("group effects: filters, mask and backdrop make a compositor group in output px", () => {
  // σ = radius / 2, times √|det| of the group's matrix (here ×2 by the output scale and ×1.5 by its own scale); a shadow
  // offset through the linear part; colours premultiplied.
  const grey = Array.from({ length: 20 }, (_, i) => (i % 6 === 0 ? 1 : 0));
  const p = build([
    rect({ fill: "white" }),
    group(
      { x: 10, y: 20, w: 40, h: 30, transform: { scale: 1.5, origin: { x: 0, y: 0 } }, filter: [{ colorMatrix: grey }, { blur: 4 }, { blur: 0 }, { dropShadow: { x: 2, y: -1, blur: 2, color: "rgba(0, 0, 255, 0.5)" } }] },
      rect({ fill: "red" }),
    ),
  ], { output: { width: 640, height: 360 } });
  assert.deepEqual(p.groups, [{
    parent: 0, opacity: 1,
    filters: [
      { kind: "colorMatrix", matrix: grey },
      { kind: "blur", sigma: 6 },
      { kind: "dropShadow", sigma: 3, offset: [6, -3], rgba: [0, 0, 0.5, 0.5] },
    ],
  }]);
  assert.deepEqual(p.layers.map((l) => [l.kind, l.group]), [["Solid", 0], ["Solid", 1]]);

  // A lone vector layer under a filter stays a compositor group (not a `<g>`, not a multiplier); a zero blur alone is
  // no effect.
  assert.equal(build([group({ filter: [{ blur: 2 }] }, label({ text: "a" }))]).groups.length, 1);
  assert.deepEqual(build([group({ filter: [{ blur: 0 }] }, rect({ fill: "red" }))]).groups, []);
});

void test("group effects: a Mask child is a group of its own inside the masked group, drawn under the clips above only", () => {
  const p = build([
    group({ clip: true, x: 4, y: 4, w: 100, h: 50 },
      group({ clip: { radius: 5 }, opacity: 0.5 },
        el(MASK, { mode: "luma", op: "destination-out" }, rect({ fill: "white", w: 10 }), group({ x: 2 }, rect({ fill: "gray" }))),
        rect({ fill: "red" }),
      ),
    ),
  ]);
  assert.deepEqual(p.groups.map((g) => [g.parent, g.opacity, g.mask, g.clip?.length]),
    [[0, 0.5, { group: 2, mode: "luma", op: "destination-out" }, 1], [1, 1, undefined, undefined]]);
  // The content first, then the mask's layers; the content under both clips, the mask under the outer one only.
  assert.deepEqual(p.layers.map((l) => [l.group, l.rgba?.[0], l.clip?.length]), [[1, 1, 2], [2, 1, 1], [2, 128 / 255, 1]]);
  // An empty mask keeps nothing (source-in) or cuts nothing (destination-out).
  assert.deepEqual(build([group({}, el(MASK, {}), rect({ fill: "red" }))]).layers, []);
  const cut = build([group({}, el(MASK, { op: "destination-out" }), rect({ fill: "red" }))]);
  assert.deepEqual([cut.groups, cut.layers.length], [[], 1]);
  // Refused: a Mask elsewhere, two, a Shot inside, a bad mode or op.
  assert.throws(() => build([el(MASK, {}, rect({ fill: "red" }))]), code("OX_SCENE", /only a direct child of a <Group>/));
  assert.throws(() => build([group({}, el(MASK, {}), el(MASK, {}))]), code("OX_SCENE", /at most one <Mask>/));
  assert.throws(() => build([group({}, el(MASK, {}, el(SHOT, {})), rect({ fill: "red" }))]), code("OX_SCENE", /holds no <Shot>/));
  assert.throws(() => build([group({}, el(MASK, { mode: "red" }))]), code("OX_SCENE", /mode=\{"red"\}: alpha or luma/));
  assert.throws(() => build([group({}, el(MASK, { op: "xor" }))]), code("OX_SCENE", /op=\{"xor"\}: source-in or destination-out/));
});

/** The compositor groups around each layer, outermost first; a parent comes before its child, so none is a cycle. */
function chains(p: Packet): number[][] {
  p.groups.forEach((g, i) => {
    assert.ok(g.parent >= 0 && g.parent <= i, `group ${String(i + 1)}: parent ${String(g.parent)}`);
  });
  return p.layers.map((l) => {
    const chain: number[] = [];
    for (let g = l.group; g !== 0; g = p.groups[g - 1]?.parent ?? 0) chain.unshift(g);
    return chain;
  });
}

void test("group effects: compositor groups inside a Mask nest in the mask's group", () => {
  const r = (): HostNode => rect({ fill: "red" });
  const screen = (): HostNode => rect({ fill: "red", blend: "screen" });
  const blur = { filter: [{ blur: 2 }] };
  // A filter in a mask, a mask in a mask.
  const filtered = build([group({}, r(), el(MASK, {}, group(blur, r(), screen())))]);
  assert.deepEqual(chains(filtered), [[1], [1, 2, 3], [1, 2, 3]]);
  assert.deepEqual(filtered.groups, [
    { parent: 0, opacity: 1, mask: { group: 2, mode: "alpha", op: "source-in" } }, { parent: 1, opacity: 1 },
    { parent: 2, opacity: 1, filters: [{ kind: "blur", sigma: 1 }] },
  ]);
  const twice = build([group({}, r(), el(MASK, {}, group({}, r(), el(MASK, { op: "destination-out" }, r()))))]);
  assert.deepEqual(chains(twice), [[1], [1, 2, 3], [1, 2, 3, 4]]);
  assert.deepEqual(twice.groups.map((g) => g.mask?.group), [2, undefined, 4, undefined]);
  // Vector primitives, one document per group; a Stage and a Sprite, masked and in the mask.
  const words = build([group({}, label({ text: "a" }), el(MASK, {}, group(blur, label({ text: "b" }), label({ text: "c" }), rect({ fill: "red" }))))]);
  assert.deepEqual(chains(words), [[1], [1, 2, 3], [1, 2, 3]]);
  const stage = (): HostNode => el(STAGE, { width: 20, height: 10 });
  const image = (): HostNode => sprite({ src: canvas(4, 4) });
  for (const [a, b] of [[stage, image], [image, stage]] as const)
    assert.deepEqual(chains(build([group({}, a(), b(), el(MASK, {}, group(blur, b(), a()), a()))])), [[1], [1], [1, 2, 3], [1, 2, 3], [1, 2]]);
  // Three masks deep, a filter and a blend group in each, siblings before and after.
  const level = (inner: HostNode[]): HostNode[] =>
    [r(), group(blur, r(), r()), group({ blend: "multiply" }, r(), r()), group({}, r(), ...inner, r()), r()];
  const deep = build(level([el(MASK, {}, ...level([el(MASK, {}, ...level([el(MASK, {}, ...level([]))]))]))]));
  // Groups in the order of their first layers: at each level the blur, the blend, the masked group, its mask.
  const want: number[][] = [];
  const expect = (above: number[], n: number, masks: number): void => {
    want.push(above, [...above, n], [...above, n], [...above, n + 1], [...above, n + 1]);
    const own = masks > 0 ? [...above, n + 2] : above;
    want.push(own, own);
    if (masks > 0) expect([...own, n + 3], n + 4, masks - 1);
    want.push(above);
  };
  expect([], 1, 3);
  assert.deepEqual(chains(deep), want);
});

void test("group effects: an opacity applies after the filters, blends and masks inside it", () => {
  const half = { opacity: 0.5 };
  const t = (s: string): HostNode => label({ text: s });
  const shadow = { filter: [{ dropShadow: { x: 2, y: 2 } }] };
  // Vector primitives in and outside an effect's group: never one document under one `<g opacity>`.
  for (const effect of [shadow, { filter: [{ blur: 2 }] }, { blend: "screen" }]) {
    const p = build([group(half, t("a"), group({}, group(effect, t("b"))))]);
    assert.deepEqual(chains(p), [[1], [1, 2]]);
    assert.deepEqual(p.groups.map((g) => g.opacity), [0.5, 1]);
    assert.ok(p.groups[1]?.filters !== undefined || p.groups[1]?.blend === "screen");
    assert.ok(p.layers.every((l, i) => l.opacity === 1 && !doc(p, i).includes("<g opacity")));
  }
  const masked = build([group(half, group({}, t("a"), el(MASK, {}, t("b"))))]);
  assert.deepEqual([chains(masked), masked.groups.map((g) => [g.opacity, g.mask?.group])], [[[1, 2], [1, 2, 3]], [[0.5, undefined], [1, 3], [1, undefined]]]);
  // A lone layer keeps its own opacity; also in a Shot, in a Mask, and a lone backdrop.
  for (const leaf of [rect({ fill: "red" }), t("a"), el(STAGE, { width: 20, height: 10 })])
    for (const tree of [group(half, group(shadow, leaf)), group(half, el(SHOT, {}, group(shadow, leaf)))]) {
      const p = build([tree]);
      assert.deepEqual([chains(p), p.groups.map((g) => [g.opacity, g.filters?.length]), p.layers[0]?.opacity], [[[1, 2]], [[0.5, undefined], [1, 1]], 1]);
    }
  assert.deepEqual(chains(build([group({}, t("a"), el(MASK, {}, group(half, t("b"), group(shadow, t("c")))))])), [[1], [1, 2, 3], [1, 2, 3, 4]]);
  const frosted = build([group(half, group({ backdropBlur: 4 }))]);
  assert.deepEqual([chains(frosted), frosted.layers.map((l) => [l.kind, l.opacity])], [[[1, 2]], [["Backdrop", 1]]]);
  // Without an effect inside, as before: `<g opacity>` and a layer's multiplier, no group.
  const plain = build([group(half, group(half, t("a")), t("b")), group(half, group(half, rect({ fill: "red" })))]);
  assert.deepEqual([plain.groups, plain.layers.map((l) => [l.kind, l.opacity])], [[], [["Svg", 1], ["Solid", 0.25]]]);
  // The groups count toward the depth limit, with its error.
  const nest = (n: number): HostNode => (n === 0 ? t("a") : group(half, group(shadow, nest(n - 1))));
  assert.equal(build([nest(7)]).groups.length, 14);
  assert.throws(() => build([nest(8)]), code("OX_SCENE", /groups nest 16 deep; at most 15/));
});

void test("group effects: every primitive is under the effects and opacities of its ancestors, in tree order, for any nesting (seeded)", () => {
  interface Own { readonly name: string; readonly opacity: number; readonly effect: boolean }
  for (let seed = 1; seed <= 1000; seed++) {
    let state = seed;
    const random = (): number => {
      // mulberry32
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const chance = (p: number): boolean => random() < p;
    // A group's σ and opacity name it, a leaf's colour names the leaf.
    let count = 0;
    const want: Own[][] = [];
    const leaf = (above: Own[]): HostNode => {
      want.push(above);
      const fill = `rgb(${String(want.length >> 8)},${String(want.length & 255)},7)`;
      const blend = chance(0.15) ? { blend: "screen" } : {};
      return chance(0.4) ? rect({ fill, ...blend }) : chance(0.5) ? rect({ fill, radius: 3, ...blend }) : label({ text: "a", color: fill, ...blend });
    };
    const node = (above: Own[], depth: number): HostNode => {
      if (depth === 0 || chance(0.3)) return leaf(above);
      const n = ++count;
      const opacity = chance(0.5) ? 1 - n / 1000 : 1;
      const blend = chance(0.2) ? "multiply" : "normal";
      const sigma = chance(0.25) ? n : 0;
      const masked = chance(0.25);
      const effect = blend !== "normal" || sigma > 0 || masked;
      const name = `${String(opacity)} ${blend} ${String(sigma)} ${masked ? "masked" : ""}`;
      const inner = opacity < 1 || effect ? [...above, { name, opacity, effect }] : above;
      const content = list(inner, depth - 1);
      // Its layers come after the content's, wherever the Mask stands among the children.
      if (masked) {
        const mask = el(MASK, {}, ...list([...inner, { name: "mask", opacity: 1, effect: true }], depth - 1));
        content.splice(Math.floor(random() * (content.length + 1)), 0, mask);
      }
      return group({ opacity, blend, ...(sigma > 0 ? { filter: [{ blur: 2 * sigma }] } : {}), ...(chance(0.2) ? { clip: true } : {}) }, ...content);
    };
    const list = (above: Own[], depth: number): HostNode[] =>
      Array.from({ length: 1 + Math.floor(random() * 3) }, () => node(above, depth));
    const p = build(list([], 4));
    const names = p.groups.map((g, i) => p.groups.some((o) => o.mask?.group === i + 1) ? "mask"
      : `${String(g.opacity)} ${g.blend ?? "normal"} ${String(g.filters?.[0]?.sigma ?? 0)} ${g.mask === undefined ? "" : "masked"}`);
    for (const [i, g] of p.groups.entries())
      if (g.mask !== undefined) assert.equal(p.groups[g.mask.group - 1]?.parent, i + 1, `seed ${String(seed)}`);
    // Each leaf in drawing order: its number, its groups, and the opacity its layer or document gives it.
    const got = chains(p).flatMap((chain, i): { leaf: number; groups: (string | undefined)[]; opacity: number }[] => {
      const layer = p.layers[i];
      const groups = chain.map((g) => names[g - 1]);
      const opacity = layer?.opacity ?? 0;
      if (layer?.rgba !== undefined) return [{ leaf: Math.round((layer.rgba[0] ?? 0) * 255) * 256 + Math.round((layer.rgba[1] ?? 0) * 255), groups, opacity }];
      const leaves: { leaf: number; groups: (string | undefined)[]; opacity: number }[] = [];
      const open = [opacity];
      for (const [tag] of doc(p, i).matchAll(/<[^>]*>/g)) {
        if (tag.startsWith("</")) open.pop();
        const fill = /fill="rgb\((\d+),(\d+),7\)"/.exec(tag);
        const now = (open.at(-1) ?? 1) * Number(/^<g opacity="([^"]*)"/.exec(tag)?.[1] ?? 1);
        if (fill !== null) leaves.push({ leaf: Number(fill[1]) * 256 + Number(fill[2]), groups, opacity: now });
        if (!tag.startsWith("</") && !tag.endsWith("/>")) open.push(now);
      }
      return leaves;
    });
    assert.deepEqual(got.map((g) => g.leaf), want.map((_, i) => i + 1), `seed ${String(seed)}`);
    for (const [i, above] of want.entries()) {
      // Only opacities with no effect between them and the leaf may lower into its document or its layer.
      const { groups, opacity } = got[i] ?? { groups: [], opacity: 0 };
      const last = above.findLastIndex((o) => o.effect) + 1;
      assert.deepEqual(groups.slice(0, last), above.slice(0, last).map((o) => o.name), `seed ${String(seed)}, leaf ${String(i + 1)}`);
      const rest = above.slice(last);
      const deeper: readonly (string | undefined)[] = groups.slice(last);
      assert.ok(deeper.every((g) => rest.some((o) => o.name === g)), `seed ${String(seed)}, leaf ${String(i + 1)}`);
      const lowered = rest.filter((o) => !deeper.includes(o.name)).reduce((a, o) => a * o.opacity, 1);
      assert.ok(Math.abs(opacity - lowered) < 1e-3, `seed ${String(seed)}, leaf ${String(i + 1)}: ${String(opacity)} instead of ${String(lowered)}`);
    }
  }
});

void test("group effects: a group whose effect does nothing (an empty destination-out Mask, a radius of 0) is isolated where a blend or a backdrop inside reaches past it", () => {
  const r = (): HostNode => rect({ fill: "red" });
  const screen = (): HostNode => rect({ fill: "red", blend: "screen" });
  const nothing = (): HostNode => el(MASK, { op: "destination-out" }, group({ w: 0, h: 0 }, r()));
  const plain = { parent: 0, opacity: 1 };
  // A blended layer, a blended group, a frosted group, vector content.
  const layer = build([r(), group({}, nothing(), screen())]);
  assert.deepEqual([layer.groups, chains(layer)], [[plain], [[], [1]]]);
  const blended = build([r(), group({}, group({ blend: "multiply" }, r()), nothing())]);
  assert.deepEqual([blended.groups, chains(blended)], [[plain, { parent: 1, opacity: 1, blend: "multiply" }], [[], [1, 2]]]);
  const frosted = build([r(), group({}, nothing(), group({ backdropBlur: 4 }))]);
  assert.deepEqual([frosted.groups, chains(frosted)], [[plain, { parent: 1, opacity: 1, backdrop_blur: 2 }], [[], [1, 2]]]);
  assert.deepEqual(chains(build([group({}, label({ text: "a" }), label({ text: "b", blend: "screen" }), nothing())])), [[1], [1]]);
  // The same for an effect of radius 0; nothing inside reaches past the group: no group more.
  for (const idle of [{ filter: [{ blur: 0 }] }, { backdropBlur: 0 }]) {
    assert.deepEqual(build([r(), group(idle, screen())]).groups, [plain]);
    assert.deepEqual(build([r(), group(idle, r(), label({ text: "a" }))]).groups, []);
  }
  // Nothing reaches past the group, or nothing lies under it: no group more.
  for (const tree of [
    group({}, nothing(), r(), label({ text: "a" })), group({}, nothing(), group({ opacity: 0.5 }, r(), screen())),
    el(SHOT, {}, group({}, nothing(), screen())), group({}, nothing(), el(SHOT, {}, screen())),
  ])
    assert.ok(!build([tree]).groups.some((g) => g.opacity === 1), JSON.stringify(tree));
  assert.deepEqual(build([group({ opacity: 0.5 }, group({}, nothing(), screen()), r())]).groups, [{ parent: 0, opacity: 0.5 }]);
  // Across panels it is code 1, as with a mask that draws, where the group has to isolate.
  assert.equal(build([group({}, nothing(), r(), el(SHOT, {}, screen()))]).layers.length, 2);
  for (const children of [[screen(), el(SHOT, {}, r())], [r(), group({ blend: "screen" }, el(SHOT, {}, r()))]])
    assert.throws(() => build([group({}, nothing(), ...children)]), code("OX_SCENE", /filter, mask or backdropBlur spans more than one panel/));
});

void test("group effects: a filter or a Mask around a blend group around a Shot isolates, so the shot's blend is normal", () => {
  const shot = (): HostNode => el(SHOT, {}, rect({ fill: "red" }));
  const screen = { blend: "screen" };
  const blur = { filter: [{ blur: 2 }] };
  const blends = (tree: HostNode): unknown[] => build([rect({ fill: "blue" }), tree]).shots.map((s) => s.blend);
  assert.deepEqual(blends(group(blur, group(screen, shot()))), [undefined, undefined]);
  for (const op of ["source-in", "destination-out"])
    assert.deepEqual(blends(group({}, el(MASK, { op }, rect({ fill: "white" })), group({}, group(screen, shot())))), [undefined, undefined]);
  assert.deepEqual(blends(group({}, group(screen, shot()), el(MASK, { op: "destination-out" }))), [undefined, undefined]);
  // An effect of radius 0 isolates too, an empty list is none.
  for (const idle of [{ filter: [{ blur: 0 }] }, { backdropBlur: 0 }])
    assert.deepEqual(blends(group(idle, group(screen, shot()))), [undefined, undefined]);
  // The outermost isolating group is the blend group.
  for (const tree of [group(screen, group(blur, shot())), group({ ...screen, ...blur }, shot()), group({ filter: [] }, group(screen, shot()))])
    assert.deepEqual(blends(tree), [undefined, "screen"]);
});

void test("group effects: a packet draws the pixel computed from its tree alone, with empty Masks, radii of 0 and Shots (seeded)", () => {
  const { options } = backend();
  const end = performance.now() + 30_000;
  let drawn = 0;
  for (let seed = 1; seed <= 3000; seed++) {
    assert.ok(performance.now() < end, `over 30 s at seed ${String(seed)}`);
    const tree = randomTree(seed);
    let p: Packet;
    try {
      p = buildPacket(tree, options);
    } catch (e) {
      assert.ok(code("OX_SCENE", /spans more than one panel/)(e), `seed ${String(seed)}: ${String(e)}`);
      continue;
    }
    drawn++;
    const [got, want] = [packetPixel(p), treePixel(tree)];
    assert.ok(samePixel(got, want), `seed ${String(seed)}: ${got.join(",")} instead of ${want.join(",")}`);
  }
  assert.ok(drawn > 2500, `${String(drawn)} drawn`);
});

void test("group effects: a backdrop blur is the group's first layer over its box under its clip, also with no children", () => {
  const p = build([
    rect({ fill: "white" }),
    group({ x: 10, y: 10, w: 60, h: 40, clip: { radius: 8 }, backdropBlur: 6, opacity: 0.8 }, rect({ fill: "rgba(255, 255, 255, 0.25)" })),
    group({ x: 0, y: 0, w: 20, h: 20, backdropBlur: 2 }),
  ]);
  assert.deepEqual(p.groups, [{ parent: 0, opacity: 0.8, backdrop_blur: 3 }, { parent: 0, opacity: 1, backdrop_blur: 1 }]);
  assert.deepEqual(p.layers.map((l) => [l.kind, l.group, l.dst_rect, l.clip?.map((c) => c.radius)]), [
    ["Solid", 0, [0, 0, 320, 180], undefined],
    ["Backdrop", 1, [10, 10, 60, 40], [8]],
    ["Solid", 1, [10, 10, 60, 40], [8]],
    ["Backdrop", 2, [0, 0, 20, 20], undefined],
  ]);
  // A frosted group outside a Shot draws in a panel of its own while shots are active, as a layer does.
  const s = build([el(SHOT, {}, rect({ fill: "red" })), group({ backdropBlur: 4 })]);
  assert.deepEqual(s.layers.map((l) => [l.kind, l.shot_idx]), [["Solid", 0], ["Backdrop", 1]]);
  assert.equal(s.shots.length, 2);
});

void test("group effects: around a Shot they lower inside it; across panels they are code 1; bad values are code 1", () => {
  const around = build([group({ filter: [{ blur: 2 }], blend: "screen" }, el(SHOT, {}, rect({ fill: "red" })))]);
  assert.deepEqual([around.shots.map((s) => s.blend), around.groups], [["screen"], [{ parent: 0, opacity: 1, filters: [{ kind: "blur", sigma: 1 }] }]]);
  assert.throws(() => build([group({ filter: [{ blur: 2 }] }, rect({ fill: "red" }), el(SHOT, {}, rect({ fill: "blue" })))]),
    code("OX_SCENE", /filter, mask or backdropBlur spans more than one panel/));
  for (const filter of [{ blur: 1 }, [{ blur: -1 }], [{ blur: 1, colorMatrix: [] }], [{ colorMatrix: [1, 2] }], [{ dropShadow: { spread: 1 } }], [{ glow: 1 }]])
    assert.throws(() => build([group({ filter }, rect({ fill: "red" }))]), code("OX_SCENE", /<Group> filter/));
  assert.throws(() => build([group({ backdropBlur: Number.NaN })]), code("OX_SCENE", /backdropBlur/));
});

void test("group effects: a Mask child of a Group around a Shot draws in the shot's panel; a backdropBlur around a Shot is code 2", () => {
  // Before and after the Shot in tree order, between loose layers: the mask's layer is in the shot's panel (1).
  for (const maskFirst of [true, false]) {
    const mask = el("Mask", {}, group({ w: 30 }, rect({ fill: "white" })));
    const shot = el(SHOT, {}, rect({ fill: "blue" }));
    const p = build([rect({ fill: "red" }), group({}, ...(maskFirst ? [mask, shot] : [shot, mask])), rect({ fill: "green" })]);
    assert.deepEqual(p.shots.map((s) => s.isolated !== false), [false, true, false]);
    assert.deepEqual(p.layers.map((l) => [l.shot_idx, l.group]), [[0, 0], [1, 1], [1, 2], [2, 0]]);
    assert.deepEqual(p.groups, [{ parent: 0, opacity: 1, mask: { group: 2, mode: "alpha", op: "source-in" } }, { parent: 1, opacity: 1 }]);
  }
  assert.throws(() => build([group({ backdropBlur: 4 }, el(SHOT, {}, rect({ fill: "blue" })))]),
    code("OX_USAGE", /backdropBlur around a <Shot>.*not supported yet \(it needs .*put the backdropBlur on a <Group> inside the <Shot>/));
});

void test("group effects: a document inside a blurred group is cut to the frame grown by the blur's reach", () => {
  // σ = 5 → reach 15 px: the text at x = −30…10 keeps x ≥ −15.
  const p = build([group({ filter: [{ blur: 10 }] }, group({ x: -30, w: 40, h: 20 }, label({ text: "abcd" })))]);
  assert.deepEqual(p.layers.map((l) => [l.kind, l.dst_rect[0]]), [["Svg", -15]]);
});

void test("group effects: reduced blurs and shadows keep the downsampled filter's whole SVG reach", () => {
  // σ = 40, factor 4, reduced radius 30 plus two texels for the box and interpolation.
  for (const f of [{ blur: 80 }, { dropShadow: { x: 0, y: 0, blur: 80, color: "red" } }]) {
    const p = build([group({ filter: [f] }, group({ x: -140, w: 40, h: 20 }, label({ text: "abcd" })))]);
    assert.deepEqual(p.layers.map((l) => [l.kind, l.dst_rect[0]]), [["Svg", -128]]);
  }
});
