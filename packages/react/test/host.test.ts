// The React host tree → the 2D model: the one place a React element becomes a model node, for both React frontends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HOST } from "../src/primitives.ts";
import { TEXT_NODE, hostToModel, type HostNode } from "../src/host.ts";
import { buildPacket, canvasHandles, type NativeOptions } from "@oxtrope/2d";

void test("hostToModel: hidden subtrees left out, React-only props of SVG elements dropped, texts as strings, Sprite sizes by src, other host types kept for the refusal", () => {
  const el = (type: string, props: Record<string, unknown> = {}, ...children: HostNode[]): HostNode => ({ type, props, children, hidden: false });
  const text = (t: string | number): HostNode => el(TEXT_NODE, { text: t });
  const hidden: HostNode = { ...el(HOST.Rect, { fill: "red" }), hidden: true };
  const { nodes, sizes } = hostToModel([
    el(HOST.Group, { x: 1 }, hidden, el(HOST.Rect, { fill: "blue" })),
    el(HOST.Svg, { viewBox: "0 0 1 1" }, el("g", { key: "k", ref: null, suppressHydrationWarning: true, strokeWidth: 2 }, text(5), { ...text("no"), hidden: true })),
    el(HOST.Sprite, { src: "asset://a.png", size: { width: 4, height: 2 } }),
    el("div", { id: "x" }, text("t")),
  ]);
  assert.deepEqual(nodes, [
    { x: 1, kind: "Group", children: [{ fill: "blue", kind: "Rect" }] },
    { viewBox: "0 0 1 1", kind: "Svg", children: [{ type: "g", attributes: { strokeWidth: 2 }, children: ["5"] }] },
    { src: "asset://a.png", kind: "Sprite" },
    { id: "x", kind: "div", children: ["t"] },
  ]);
  assert.deepEqual([...sizes], [["asset://a.png", { width: 4, height: 2 }]]);
  // SVG props that are all attributes are passed on without a copy; `children` is not an attribute.
  const props = Object.freeze({ r: 1 });
  const [svg] = hostToModel([el(HOST.Svg, {}, el("circle", props), el("circle", { r: 2, children: "x" }))]).nodes as unknown as [{ children: { attributes: unknown }[] }];
  assert.equal(svg.children[0]?.attributes, props);
  assert.deepEqual(svg.children[1]?.attributes, { r: 2 });
});

void test("a raw <svg> intrinsic becomes an SVG element object only under <Svg>; at the root it keeps its own kind, which buildPacket refuses with its path", () => {
  const el = (type: string, props: Record<string, unknown> = {}, ...children: HostNode[]): HostNode => ({ type, props, children, hidden: false });
  const circle = el("circle", { r: 1, key: "c" });
  const { nodes } = hostToModel([
    el(HOST.Svg, { viewBox: "0 0 2 2" }, el("svg", { width: 2, ref: null }, circle)),
    el("svg", { width: 2 }, circle),
  ]);
  assert.deepEqual(nodes, [
    {
      viewBox: "0 0 2 2", kind: "Svg",
      children: [{ type: "svg", attributes: { width: 2 }, children: [{ type: "circle", attributes: { r: 1 }, children: [] }] }],
    },
    { width: 2, kind: "svg", children: [{ r: 1, key: "c", kind: "circle", children: [] }] },
  ]);
  const options: NativeOptions = {
    width: 8, height: 8, measureText: (s) => s.length, reportFont: () => undefined, canvases: canvasHandles(null),
  };
  assert.throws(() => buildPacket(nodes.slice(1), options), (e: unknown) =>
    (e as { code?: unknown }).code === "OX_SCENE" && /<svg> is not a 2D primitive.*, at svg\[0\]$/.test((e as Error).message));
});
