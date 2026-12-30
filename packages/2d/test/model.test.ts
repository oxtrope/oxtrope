// The React-free 2D model: the native backend driven from plain model objects and the shot rules. The host tree → model
// conversion is `@oxtrope/react`'s (its test/host.test.ts); that neither `@oxtrope/2d` nor `@oxtrope/runtime` imports React:
// scripts/test/layers.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, type NativeOptions, type Packet } from "../src/native.ts";
import { canvasHandles } from "../src/canvas.ts";
import type { Node2D, StageNode } from "../src/model.ts";
import { shotPanels } from "../src/shots.ts";

const options: NativeOptions = {
  width: 320, height: 180, measureText: (s) => Array.from(s).length * 10, reportFont: () => undefined, canvases: canvasHandles(null),
};
const build = (model: readonly Node2D[], sizes?: (src: string) => { width: number; height: number } | undefined): Packet =>
  buildPacket(model, options, sizes);
const doc = (p: Packet, i: number): string => new TextDecoder().decode(p.layers[i]?.bytes);
const code = (c: string, re?: RegExp) => (e: unknown) => (e as { code?: unknown }).code === c && (re === undefined || re.test((e as Error).message));

void test("buildPacket reads plain model objects: Shot, Group, Rect, Text, Svg element objects, Sprite, Video and a Stage node", () => {
  const stage: StageNode = { kind: "Stage", key: "a", width: 64, height: 32, draw: () => undefined, dirty: () => true };
  const p = build([
    { kind: "Shot", children: [{ kind: "Group", x: 10, y: 20, w: 100, h: 50, children: [{ kind: "Rect", fill: "red" }] }] },
    { kind: "Shot", children: [
      { kind: "Text", text: "hi" },
      { kind: "Svg", viewBox: "0 0 10 10", children: [{ type: "circle", attributes: { cx: 5, cy: 5, r: 5, strokeWidth: 2 } }] },
      { kind: "Group", x: 5, y: 6, children: [stage] },
      { kind: "Sprite", src: "asset://a.png", uv: { x: 0, y: 0, w: 8, h: 8 } },
      { kind: "Video", src: "asset://v.mp4", frame: 7, w: 40, h: 30 },
    ] },
  ], (src) => (src === "asset://a.png" ? { width: 16, height: 8 } : undefined));
  assert.deepEqual(p.layers.map((l) => [l.kind, l.shot_idx, l.path]), [
    ["Solid", 0, "Shot[0] > Group[0] > Rect[0]"],
    ["Svg", 1, "Shot[1] > Text[0]"],
    ["Stage3d", 1, "Shot[1] > Group[0] > Stage[0]"],
    ["Sprite", 1, "Shot[1] > Sprite[0]"],
    ["Video", 1, "Shot[1] > Video[0]"],
  ]);
  assert.deepEqual(p.layers[2]?.dst_rect, [5, 6, 64, 32]);
  assert.deepEqual(p.layers[3]?.sprite?.uv, [0, 0, 0.5, 1]);
  assert.match(doc(p, 1), /<circle cx="5" cy="5" r="5" stroke-width="2"\/>/);
  // A cutout without the source size is code 2 (the frontend did not give it).
  assert.throws(() => build([{ kind: "Sprite", src: "asset://a.png", uv: { x: 0, y: 0, w: 8, h: 8 } }]), code("OX_USAGE", /needs the source size/));
});

void test("the Svg element objects follow the model's attribute rule: names, values, refusals", () => {
  const svg = (attributes: Record<string, unknown>): Node2D[] => [{ kind: "Svg", children: [{ type: "g", attributes }] }];
  const out = doc(build(svg({
    className: "c", strokeWidth: 1.5, gradientTransform: "scale(2)", xlinkHref: "#x", xmlSpace: "preserve", xmlnsXlink: "http://www.w3.org/1999/xlink",
    visible: false, points: [1, 2, 3], onClick: () => undefined, fill: null, stroke: undefined, key: "k",
  })), 0);
  assert.match(out, /<g class="c" stroke-width="1.5" gradientTransform="scale\(2\)" xlink:href="#x" xml:space="preserve" xmlns:xlink="http:\/\/www.w3.org\/1999\/xlink" visible="false" points="1,2,3" key="k"\/>/);
  assert.throws(() => build(svg({ r: Infinity })), code("OX_SCENE", /not a finite number, at Svg\[0\] > g\[0\]$/));
  assert.throws(() => build(svg({ fill: { a: 1 } })), code("OX_SCENE", /is an object/));
  assert.throws(() => build(svg({ dangerouslySetInnerHTML: { __html: "<b/>" } })), code("OX_SCENE", /dangerouslySetInnerHTML/));
  assert.throws(() => build(svg({ style: { fill: "red" } })), code("OX_SCENE", /style attribute/));
  // Texts are strings; anything else is not an SVG child.
  assert.match(doc(build([{ kind: "Svg", children: [{ type: "text", children: ["a < b"] }] }]), 0), /<text>a &lt; b<\/text>/);
  assert.throws(() => build([{ kind: "Svg", children: [{ kind: "Rect" } as never] }]), code("OX_SCENE", /an SVG child must be/));
});

void test("buildPacket refuses what is not a model node: another kind (HTML), bare text, a non-object, a style on a primitive", () => {
  assert.throws(() => build([{ kind: "Group", children: [{ kind: "div" } as unknown as Node2D] }]), code("OX_SCENE", /<div> is not a 2D primitive.*at Group\[0\] > div\[0\]$/));
  assert.throws(() => build(["x" as unknown as Node2D]), code("OX_SCENE", /text "x" outside <Text> and <Svg>, at text\[0\]$/));
  assert.throws(() => build([null as unknown as Node2D]), code("OX_SCENE", /not a 2D model node/));
  const stage = { kind: "Stage", key: "a", width: 1, height: 1, draw: () => undefined, dirty: () => true, style: {} } as StageNode;
  assert.throws(() => build([stage]), code("OX_SCENE", /style.*at Stage\[0\]$/));
});

void test("shotPanels: a panel per Shot and per run of layers outside one in tree order, identity without a Shot; nested and more than 2 shots are code 1", () => {
  const loose = { x: 0, y: 0, scale: 1, opacity: 1, isolated: false };
  assert.deepEqual(shotPanels([{ kind: "Rect" }]), [loose]);
  assert.deepEqual(shotPanels([{ kind: "Shot", transform: { x: 0.5, scale: 2 }, opacity: 0.3 }, { kind: "Group", children: [] }, { kind: "Shot" }]),
    [{ x: 0.5, y: 0, scale: 2, opacity: 0.3 }, { x: 0, y: 0, scale: 1, opacity: 1 }]);
  // Below, between (one run across groups is one panel) and above the shots.
  assert.deepEqual(shotPanels([
    { kind: "Rect" }, { kind: "Shot" }, { kind: "Group", children: [{ kind: "Text", text: "a" }] }, { kind: "Rect" }, { kind: "Shot" }, { kind: "Svg" },
  ]).map((p) => p.isolated), [false, undefined, false, undefined, false]);
  assert.throws(() => shotPanels([{ kind: "Shot", children: [{ kind: "Group", children: [{ kind: "Shot" }] }] }]), code("OX_SCENE", /nested/));
  assert.throws(() => shotPanels([{ kind: "Shot", opacity: NaN }]), code("OX_SCENE", /opacity must be a finite number/));
  for (const opacity of [1.5, -0.1])
    assert.throws(() => shotPanels([{ kind: "Shot", opacity }]), code("OX_SCENE", new RegExp(`<Shot> opacity must be from 0 to 1, got ${String(opacity)}$`)));
  assert.deepEqual([0, 1].map((opacity) => shotPanels([{ kind: "Shot", opacity }])[0]?.opacity), [0, 1]);
  for (const key of ["x", "y", "scale"])
    assert.throws(() => shotPanels([{ kind: "Shot", transform: { [key]: Infinity } }]), code("OX_SCENE", new RegExp(`<Shot> transform\\.${key} must be a finite number, got Infinity$`)));
});
