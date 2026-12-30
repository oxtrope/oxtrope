// The native 2D backend under a projective `Group.transform.matrix` and with the layer-break hint: a 9-number affine
// matrix gives the packet of its 6-number form, a plane's vector primitives one document drawn in perspective, a
// non-SVG layer in a plane a 9-number `box_transform`, clips in their own planes, and a hinted element's static
// neighbours documents that do not change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, canvasHandles, thinStrokeReach, type FrameLayer, type NativeOptions, type Node2D, type Packet } from "../src/index.ts";
import { mountDom } from "../src/mount-dom.ts";
import { all, container, find, styleOf, written, type FakeNode } from "./fake-dom.ts";

const options: NativeOptions = {
  width: 320, height: 180,
  measureText: (s) => Array.from(s).length * 10,
  reportFont: () => undefined,
  canvases: canvasHandles(() => undefined),
};

const build = (nodes: readonly unknown[]): Packet => buildPacket(nodes as Node2D[], options, () => ({ width: 8, height: 8 }));
const doc = (l: FrameLayer | undefined): string => new TextDecoder().decode(l?.bytes);
const code = (c: string, message?: RegExp) => (e: unknown) =>
  (e as { code?: unknown }).code === c && (message === undefined || message.test((e as Error).message));

type P = readonly number[];
/** (x, y) under a 9-number map (or a 6-number one). */
function map(p: P, x: number, y: number): [number, number, number] {
  const w = p.length === 9 ? (p[6] ?? 0) * x + (p[7] ?? 0) * y + (p[8] ?? 1) : 1;
  return [((p[0] ?? 0) * x + (p[2] ?? 0) * y + (p[4] ?? 0)) / w, ((p[1] ?? 0) * x + (p[3] ?? 0) * y + (p[5] ?? 0)) / w, w];
}

const groupN = (props: Record<string, unknown>, ...children: unknown[]) => ({ kind: "Group", ...props, children });
const rect = (props: Record<string, unknown>) => ({ kind: "Rect", ...props });
const label = (props: Record<string, unknown>) => ({ kind: "Text", ...props });

/** A tilted card: its right edge farther away (w = 1 + 0.004·x), turned a little. */
const TILT = [1, 0.05, -0.1, 1, 0, 0, 0.004, 0.0005, 1];

void test("an affine matrix (w = 1, or g = h = 0 and i > 0) gives the packet of the same transform without it", () => {
  const scene = (transform: Record<string, unknown>) => [
    groupN({ x: 40, y: 30, w: 120, h: 80, transform, clip: { radius: 6 } },
      rect({ fill: "#3060c0", radius: 8 }), label({ text: "hello", color: "white" }),
      { kind: "Sprite", src: "asset://a.png" }, rect({ fill: "#ff000080" })),
  ];
  const base = { rotate: 17, scale: 1.25, skewX: 4 };
  const plain = build(scene(base));
  assert.deepEqual(build(scene({ ...base, matrix: [1, 0, 0, 1, 0, 0, 0, 0, 1] })), plain);
  assert.deepEqual(build(scene({ ...base, matrix: [2, 0, 0, 2, 0, 0, 0, 0, 2] })), plain);
  assert.deepEqual(build(scene({ ...base, matrix: [1, 0, 0, 1, 0, 0] })), plain);
  // 6 numbers are CSS `matrix()`, applied last about the origin: a pure translation is the same move.
  assert.deepEqual(build(scene({ matrix: [1, 0, 0, 1, 10, 4] })), build(scene({ translate: { x: 10, y: 4 } })));
  // No layer of an affine scene has a projective row or a raster size.
  for (const l of plain.layers) {
    assert.ok((l.box_transform?.length ?? 6) === 6 && l.size === undefined);
    for (const c of l.clip ?? []) assert.equal(c.transform.length, 6);
  }
});

void test("transform.matrix: other lengths and non-finite numbers are code 1", () => {
  for (const matrix of [[1, 0, 0, 1, 0], [1, 0, 0, 1, 0, 0, 0, 0], [1, 0, 0, 1, 0, 0, 0, 0, NaN], "1 0 0 1 0 0"])
    assert.throws(() => build([groupN({ transform: { matrix } }, rect({ fill: "red", radius: 1 }))]), code("OX_SCENE", /transform\.matrix=.*6 or 9 finite numbers/));
});

void test("a plane's vector primitives are one document drawn in perspective: 9-number box_transform, its raster size", () => {
  const p = build([
    rect({ fill: "#202020" }),
    groupN({ x: 60, y: 40, w: 160, h: 90, transform: { matrix: TILT } },
      rect({ fill: "#3060c0", radius: 10 }), label({ text: "perspective", color: "white" })),
  ]);
  assert.deepEqual(p.layers.map((l) => l.kind), ["Solid", "Svg"]);
  const l = p.layers[1];
  assert.ok(l !== undefined && l.box_transform?.length === 9 && l.size?.length === 2);
  const [w, h] = l.size as [number, number];
  assert.ok(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0);
  const d = doc(l);
  assert.match(d, new RegExp(`^<svg [^>]*width="${String(w)}" height="${String(h)}"><g transform="matrix\\(`));
  // The window's origin in raster px: the document moves the plane by its negation.
  const [, k, mx, my] = /matrix\(([\d.]+),0,0,[\d.]+,(-?\d+),(-?\d+)\)/.exec(d)?.map(Number) ?? [];
  const x0 = mx === undefined ? undefined : -mx;
  const y0 = my === undefined ? undefined : -my;
  assert.ok(k !== undefined && x0 !== undefined && y0 !== undefined && k >= 1, d.slice(0, 200));
  // Each plane point: its output position, through box_transform from the normalized dst_rect, lands on its raster
  // position (k · p − origin) normalized.
  // Plane px → output px: the matrix about the box center (80, 45).
  const H = (x: number, y: number): [number, number] => {
    const [X, Y] = map(TILT, x - 80, y - 45);
    return [60 + 80 + X, 40 + 45 + Y];
  };
  const [dx, dy, dw, dh] = l.dst_rect as [number, number, number, number];
  for (const [px, py] of [[0, 0], [160, 0], [0, 90], [160, 90], [80, 45], [13, 71]] as const) {
    const out = H(px, py);
    const [u, v, wv] = map(l.box_transform ?? [], (out[0] - dx) / dw, (out[1] - dy) / dh);
    assert.ok(wv > 0);
    assert.ok(Math.abs(u - (k * px - x0) / w) < 1e-6 && Math.abs(v - (k * py - y0) / h) < 1e-6, `(${String(px)}, ${String(py)}): ${String(u)}, ${String(v)}`);
  }
  // dst_rect holds the projected card (the text's padded bounds reach further), inside the frame.
  const corners = [[0, 0], [160, 0], [0, 90], [160, 90]].map(([x, y]) => H(x ?? 0, y ?? 0));
  assert.ok(dx <= Math.min(...corners.map((c) => c[0])) + 1e-6 && dy + dh >= Math.max(...corners.map((c) => c[1])) - 1e-6);
  assert.ok(dx >= 0 && dy >= 0 && dx + dw <= 320 + 1e-9 && dy + dh <= 180 + 1e-9, JSON.stringify(l.dst_rect));
});

void test("a plane behind the viewer is cut where w ≤ 0: dst_rect bounds only the part in front, inside the frame", () => {
  // w = 1 − 0.01·x: behind the viewer for x > 100 of a 200 px wide card.
  const p = build([groupN({ x: 20, y: 20, w: 200, h: 100, transform: { matrix: [1, 0, 0, 1, 0, 0, -0.01, 0, 1], origin: { x: 0, y: 0 } } }, rect({ fill: "red", radius: 5 }))]);
  const l = p.layers[0];
  assert.ok(l !== undefined && l.size !== undefined);
  const [x, y, w, h] = l.dst_rect as [number, number, number, number];
  assert.ok(x >= 20 - 1e-9 && y >= 0 && x + w <= 320 + 1e-9 && y + h <= 180 + 1e-9, JSON.stringify(l.dst_rect));
  // Wholly behind (g = h = 0, i < 0): nothing.
  assert.equal(build([groupN({ transform: { matrix: [1, 0, 0, 1, 0, 0, 0, 0, -1] } }, rect({ fill: "red", radius: 5 }))]).layers.length, 0);
});

void test("a non-SVG layer in a plane: 9-number box_transform from the normalized dst_rect to its box", () => {
  const p = build([groupN({ x: 50, y: 30, w: 100, h: 60, transform: { matrix: TILT } }, { kind: "Sprite", src: "asset://a.png" }, rect({ fill: "#00ff00" }))]);
  assert.deepEqual(p.layers.map((l) => l.kind), ["Sprite", "Solid"]);
  for (const l of p.layers) {
    assert.equal(l.box_transform?.length, 9);
    const [dx, dy, dw, dh] = l.dst_rect as [number, number, number, number];
    // Box px → output px; the matrix is about the box center (50, 30): T(50 + 50, 30 + 30) · TILT · T(−50, −30).
    const H = (x: number, y: number) => {
      const [X, Y] = map(TILT, x - 50, y - 30);
      return [100 + X, 60 + Y];
    };
    for (const [bx, by] of [[0, 0], [100, 0], [0, 60], [100, 60], [30, 20]] as const) {
      const [X, Y] = H(bx, by);
      const [u, v, w] = map(l.box_transform ?? [], ((X ?? 0) - dx) / dw, ((Y ?? 0) - dy) / dh);
      assert.ok(w > 0 && Math.abs(u - bx / 100) < 1e-6 && Math.abs(v - by / 60) < 1e-6, `${l.kind} (${String(bx)}, ${String(by)}): ${String(u)}, ${String(v)}`);
    }
  }
});

void test("clips in a plane: SVG clipPath in the plane's document, 9-number compositor clips on layers; an outer clip on a plane's document", () => {
  const p = build([
    groupN({ x: 10, y: 10, w: 300, h: 160, clip: true },
      groupN({ x: 40, y: 20, w: 160, h: 90, transform: { matrix: TILT }, clip: { radius: 12 } },
        rect({ fill: "#3060c0", radius: 10 }), { kind: "Sprite", src: "asset://a.png" })),
  ]);
  assert.deepEqual(p.layers.map((l) => l.kind), ["Svg", "Sprite"]);
  const [svgLayer, spriteLayer] = p.layers;
  // The plane's own clip in its document; the outer (affine) clip a compositor clip of 6 numbers.
  assert.match(doc(svgLayer), /<clipPath id="[^"]+" clipPathUnits="userSpaceOnUse"><rect width="160" height="90" rx="12" ry="12" transform="matrix\(1,0,0,1,0,0\)"\/><\/clipPath>/);
  assert.deepEqual(svgLayer?.clip?.map((c) => c.transform.length), [6]);
  // The sprite: the outer clip (6) and the plane's clip (9), each in its own space.
  assert.deepEqual(spriteLayer?.clip?.map((c) => c.transform.length), [6, 9]);
  const planeClip = spriteLayer.clip[1];
  assert.ok(planeClip !== undefined);
  assert.deepEqual(planeClip.size, [160, 90]);
  assert.equal(planeClip.radius, 12);
  // It maps the projected corner of the plane's box back to (160, 0).
  const [X, Y] = map(TILT, 160 - 80, 0 - 45);
  const [bx, by] = map(planeClip.transform, 10 + 40 + 80 + X, 10 + 20 + 45 + Y);
  assert.ok(Math.abs(bx - 160) < 1e-6 && Math.abs(by) < 1e-6, `${String(bx)}, ${String(by)}`);
});

void test("effects in a plane: σ and a shadow's offset through the Jacobian at the box center", () => {
  const p = build([groupN({ x: 40, y: 30, w: 160, h: 90, transform: { matrix: TILT, origin: { x: 0, y: 0 } }, filter: [{ blur: 4 }, { dropShadow: { x: 3, y: 2, blur: 2, color: "black" } }] },
    rect({ fill: "#3060c0", radius: 10 }))]);
  const filters = p.groups[0]?.filters ?? [];
  // J at (80, 45) of TILT: w = 1 + 0.32 + 0.0225.
  const w = 1 + 0.004 * 80 + 0.0005 * 45;
  const [X, Y] = map(TILT, 80, 45);
  const j = [(1 - X * 0.004) / w, (0.05 - Y * 0.004) / w, (-0.1 - X * 0.0005) / w, (1 - Y * 0.0005) / w];
  const k = Math.sqrt(Math.abs((j[0] ?? 0) * (j[3] ?? 0) - (j[1] ?? 0) * (j[2] ?? 0)));
  assert.ok(Math.abs((filters[0]?.sigma ?? 0) - 2 * k) < 1e-9);
  const off = filters[1]?.offset ?? [];
  assert.ok(Math.abs((off[0] ?? 0) - ((j[0] ?? 0) * 3 + (j[2] ?? 0) * 2)) < 1e-9 && Math.abs((off[1] ?? 0) - ((j[1] ?? 0) * 3 + (j[3] ?? 0) * 2)) < 1e-9);
});

void test("a plane in a plane, and an opacity group across planes: a compositor group, each plane its own document", () => {
  const p = build([
    groupN({ x: 20, y: 20, w: 200, h: 120, opacity: 0.5 },
      rect({ fill: "#202020", radius: 4 }),
      groupN({ x: 20, y: 20, w: 120, h: 60, transform: { matrix: TILT } },
        rect({ fill: "#c03030", radius: 4 }),
        groupN({ x: 10, y: 10, w: 60, h: 30, transform: { matrix: [1, 0, 0, 1, 0, 0, -0.003, 0.002, 1] } }, rect({ fill: "#30c030", radius: 4 })))),
  ]);
  assert.deepEqual(p.layers.map((l) => [l.kind, l.size === undefined ? 6 : 9, l.group]), [["Svg", 6, 1], ["Svg", 9, 1], ["Svg", 9, 1]]);
  assert.deepEqual(p.groups, [{ parent: 0, opacity: 0.5 }]);
});

void test("the layer-break hint: a hinted element's static neighbours keep their documents, so they are not rasterized again", () => {
  // Raster keys (the document's bytes and raster size, as the engine's raster cache keys them).
  const keyOf = (l: FrameLayer): string => `${doc(l)}|${JSON.stringify(l.size ?? [Math.round(l.dst_rect[2] ?? 0), Math.round(l.dst_rect[3] ?? 0)])}`;
  const frames = (hint: boolean): Packet[] => [0, 1, 2, 3, 4].map((t) => build([
    groupN({ x: 10, y: 10, w: 200, h: 30 }, label({ text: "static title", color: "white" })),
    groupN({ x: 10 + 20 * t, y: 50, w: 40, h: 40, ...(hint ? { layer: true } : {}) }, rect({ fill: "#ff8000", radius: 6 })),
    groupN({ x: 10, y: 100, w: 300, h: 60 }, rect({ fill: "#204080", radius: 10 }), label({ text: "static footer", color: "white" })),
  ]));
  /** For each frame after the first: the layers whose raster key no earlier frame had (rasterized again). */
  const rasterized = (ps: Packet[]): string[][] => {
    const seen = new Set<string>();
    return ps.map((p) => p.layers.filter((l) => {
      const k = keyOf(l);
      const fresh = !seen.has(k);
      seen.add(k);
      return fresh;
    }).map((l) => l.path)).slice(1);
  };
  // Without the hint: one document, rasterized again every frame with the static text in it.
  const plain = frames(false);
  assert.deepEqual(plain.map((p) => p.layers.length), [1, 1, 1, 1, 1]);
  assert.deepEqual(rasterized(plain), [["Group[0] > Text[0]"], ["Group[0] > Text[0]"], ["Group[0] > Text[0]"], ["Group[0] > Text[0]"]]);
  // With it: three documents; only the animated one is rasterized again.
  const hinted = frames(true);
  assert.deepEqual(hinted.map((p) => p.layers.length), [3, 3, 3, 3, 3]);
  assert.deepEqual(rasterized(hinted), [["Group[1] > Rect[0]"], ["Group[1] > Rect[0]"], ["Group[1] > Rect[0]"], ["Group[1] > Rect[0]"]]);
  // The rasterized px per frame after the first: the static ones are not paid again.
  const area = (l: FrameLayer | undefined) => (l?.dst_rect[2] ?? 0) * (l?.dst_rect[3] ?? 0);
  assert.ok(area(hinted[1]?.layers[1]) * 4 < area(plain[1]?.layers[0]));
});

void test("the layer-break hint on Rect, Text, Svg and Group: true or false; another value is code 1; in an opacity group a compositor group", () => {
  for (const node of [rect({ fill: "red", radius: 2, layer: true }), label({ text: "x", layer: true }), { kind: "Svg", layer: true, children: [] }, groupN({ layer: true })])
    assert.doesNotThrow(() => build([node]));
  for (const node of [rect({ fill: "red", radius: 2, layer: 1 }), label({ text: "x", layer: "yes" }), { kind: "Svg", layer: null, children: [] }, groupN({ layer: {} })])
    assert.throws(() => build([node]), code("OX_SCENE", /layer=.*true or false/));
  // A false hint changes nothing.
  const scene = (layer?: boolean) => [rect({ fill: "red", radius: 2 }), rect({ fill: "blue", radius: 2, ...(layer === undefined ? {} : { layer }) })];
  assert.deepEqual(build(scene(false)), build(scene()));
  // Hinted and plain vectors under one opacity: two documents in a compositor group (no `<g opacity>` across them).
  const p = build([groupN({ opacity: 0.5 }, rect({ fill: "red", radius: 2 }), rect({ fill: "blue", radius: 2, layer: true }))]);
  assert.deepEqual(p.layers.map((l) => [l.kind, l.group]), [["Svg", 1], ["Svg", 1]]);
  assert.deepEqual(p.groups, [{ parent: 0, opacity: 0.5 }]);
});

// ---- The DOM backend ----

const settled = <T,>(value: T): Promise<T> => Object.assign(Promise.resolve(value), { status: "fulfilled", value });
/** One frame of `model` into a new container: its root element. */
function draw(model: readonly unknown[]): FakeNode {
  const c = container();
  const { pending } = mountDom(model as Node2D[], c, {
    width: 320, height: 180, measureText: options.measureText, loadImage: () => settled({ width: 8, height: 8 }),
    readImage: () => settled(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), cutImage: (href) => settled(href),
  });
  assert.equal(pending.length, 0);
  return c.childNodes[0] as FakeNode;
}
/** The 16 numbers of a CSS `matrix3d(…)` as the 9 of a projective map. */
function matrix3d(css: string | undefined): number[] {
  const m = /^matrix3d\((.*)\)$/.exec(String(css))?.[1]?.split(",").map(Number);
  assert.ok(m?.length === 16, String(css));
  // Column-major (a, b, 0, g), (c, d, 0, h), (0, 0, 1, 0), (e, f, 0, i): z kept.
  assert.deepEqual([m[2], m[6], m[8], m[9], m[10], m[11], m[14]], [0, 0, 0, 0, 1, 0, 0]);
  return [m[0], m[1], m[4], m[5], m[12], m[13], m[3], m[7], m[15]].map(Number);
}

void test("DOM: an affine matrix draws as without it; in a plane each leaf takes matrix3d of its box → frame px", () => {
  const scene = (transform: Record<string, unknown>) => [
    { kind: "Group", x: 40, y: 30, w: 120, h: 80, transform, clip: { radius: 6 }, children: [rect({ fill: "#3060c0", radius: 8 }), label({ text: "hi" })] },
  ];
  const base = { rotate: 17, scale: 1.25 };
  assert.deepEqual(written(draw(scene({ ...base, matrix: [3, 0, 0, 3, 0, 0, 0, 0, 3] }))), written(draw(scene(base))));
  const root = draw([groupN({ x: 60, y: 40, w: 160, h: 90, transform: { matrix: TILT } }, rect({ fill: "#3060c0", radius: 10 }), { kind: "Sprite", src: "/a.png" })]);
  for (const leaf of [...find(root, "Rect"), ...find(root, "Sprite")]) {
    const p = matrix3d(styleOf(leaf).get("transform"));
    // Box px → frame px: the matrix about the box center (80, 45), at (60, 40).
    for (const [x, y] of [[0, 0], [160, 0], [0, 90], [160, 90], [37, 61]] as const) {
      const [X, Y] = map(TILT, x - 80, y - 45);
      const [u, v] = map(p, x, y);
      assert.ok(Math.abs(u - (140 + X)) < 1e-3 && Math.abs(v - (85 + Y)) < 1e-3, `(${String(x)}, ${String(y)}): ${String(u)}, ${String(v)}`);
    }
  }
});

void test("DOM: a clip in a plane is a wrapper in its box's px (clip-path its own box), the leaf transformed from it", () => {
  const root = draw([groupN({ x: 60, y: 40, w: 160, h: 90, transform: { matrix: TILT }, clip: { radius: 12 } }, groupN({ x: 10, y: 10, w: 50, h: 30 }, rect({ fill: "red", radius: 3 })))]);
  const wrappers = all(root).filter((e) => e.getAttribute("data-ox-clip") === "true");
  assert.equal(wrappers.length, 1);
  const ws = styleOf(wrappers[0] as FakeNode);
  assert.match(ws.get("clip-path") ?? "", /^path\("M 12 0 L 148 0 A 12 12 0 0 1 160 12 /);
  const outer = matrix3d(ws.get("transform"));
  const leaf = find(root, "Rect")[0] as FakeNode;
  // The leaf's transform is from the clip box's px: the Rect sits at (10, 10) of it.
  const inner = styleOf(leaf).get("transform");
  assert.match(inner ?? "", /^matrix\(1,0,0,1,10,10\)$/);
  const [X, Y] = map(TILT, 0 - 80, 0 - 45);
  const [u, v] = map(outer, 0, 0);
  assert.ok(Math.abs(u - (140 + X)) < 1e-3 && Math.abs(v - (85 + Y)) < 1e-3);
});

void test("DOM: the layer-break hint is checked as natively and draws the same", () => {
  const scene = (layer?: unknown) => [rect({ fill: "red", radius: 2 }), rect({ fill: "blue", radius: 2, ...(layer === undefined ? {} : { layer }) })];
  assert.deepEqual(written(draw(scene(true))), written(draw(scene())));
  assert.throws(() => draw(scene("yes")), code("OX_SCENE", /<Rect> layer=.*true or false/));
  assert.throws(() => draw([groupN({ transform: { matrix: [1, 2, 3] } })]), code("OX_SCENE", /transform\.matrix=/));
});

/** The raster window of a plane's document in plane px, its scale k, from its `matrix(k,0,0,k,−x0,−y0)` and `size`. */
function windowOf(l: FrameLayer | undefined): { k: number; win: [number, number, number, number] } {
  const m = new RegExp(String.raw`transform="matrix\(([\d.]+),0,0,[\d.]+,(-?\d+),(-?\d+)\)">`).exec(doc(l))?.slice(1).map(Number);
  const [w, h] = (l?.size ?? []) as [number, number];
  assert.ok(m !== undefined && m.length === 3, doc(l).slice(0, 200));
  const [k = 1, mx = 0, my = 0] = m;
  return { k, win: [-mx / k, -my / k, (-mx + w) / k, (-my + h) / k] };
}

void test("a widened thin stroke in a plane: the window grows by its reach at the raster's scale, so the stroke is not cut", () => {
  // A stroke 0.5 px wide under a scale of 8 × 0.05: thinner than 1/16 raster px across, so the rasterizer widens it;
  // its corners reach 0.5 · drawn width · 8k · √2 raster px past its box.
  const p = build([groupN({ x: 40, y: 30, w: 160, h: 90, transform: { matrix: TILT } },
    groupN({ x: 20, y: 20, w: 4, h: 200, transform: { scale: { x: 8, y: 0.05 }, origin: { x: 0, y: 0 } } },
      rect({ stroke: "white", strokeWidth: 0.5 })))]);
  const l = p.layers[0];
  const { k, win } = windowOf(l);
  const reach = thinStrokeReach(0.5, [8 * k, 0, 0, 0.05 * k], Math.SQRT2) / k;
  assert.ok(reach * k > 2, `the reach ${String(reach * k)} raster px is past the 1 px margin`);
  const need = [20 - reach, 20 - reach, 52 + reach, 30 + reach];
  assert.ok(win[0] <= (need[0] ?? 0) && win[1] <= (need[1] ?? 0) && win[2] >= (need[2] ?? 0) && win[3] >= (need[3] ?? 0),
    `window ${JSON.stringify(win)} holds ${JSON.stringify(need)}`);
});

void test("a turning card keeps its raster over runs of frames: k rounds up to a step of 2^(1/4), the window is its whole box", () => {
  // w = 1 + g·(x − 80): the near side grows as g does; its exact stretch differs every frame.
  const frames = Array.from({ length: 12 }, (_, t) => build([groupN({ x: 80, y: 40, w: 160, h: 90, transform: { matrix: [1, 0, 0, 1, 0, 0, 0.0003 * t, 0, 1] } },
    rect({ fill: "#3060c0", radius: 10 }), label({ text: "turning", color: "white" }))]));
  const keys = frames.map((p) => `${doc(p.layers[0])}|${JSON.stringify(p.layers[0]?.size)}`);
  const rects = frames.map((p) => JSON.stringify(p.layers[0]?.dst_rect));
  assert.equal(new Set(rects).size, 12, "the card moves every frame");
  const distinct = new Set(keys).size;
  // Frame 0 is affine (g = 0); the stretch then grows from 1 to about 2.3 over 11 frames: 5 steps of 2^(1/4).
  assert.ok(distinct <= 7, `${String(distinct)} rasters over 12 frames`);
  // The scale never drops below the stretch, and a run of frames shares one raster.
  let run = 1;
  let longest = 1;
  for (let i = 1; i < keys.length; i++) {
    run = keys[i] === keys[i - 1] ? run + 1 : 1;
    longest = Math.max(longest, run);
  }
  assert.ok(longest >= 3, `the longest run of one raster: ${String(longest)} frames`);
  for (const p of frames.slice(1)) {
    const { k } = windowOf(p.layers[0]);
    const n = 4 * Math.log2(k);
    assert.ok(Math.abs(n - Math.round(n)) < 1e-5, `k ${String(k)} on the 2^(1/4) grid`);
  }
});
