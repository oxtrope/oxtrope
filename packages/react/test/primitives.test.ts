// The 2D primitives on the native path: the React primitive components exported from the package root render host
// elements that the native backend turns into layers (`nativeBackend`, the driver's per-frame packet).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Suspense, createElement as h, type ReactNode } from "react";
import * as twoD from "@oxtrope/2d";
import { From, FrameProvider, VideoProvider, useFrame, type VideoConfig } from "../src/time.ts";
import { Shot } from "../src/shot.ts";
import * as entry from "../src/index.ts";
import * as primitives from "../src/primitives.ts";
import { createHost, type SceneNode } from "../src/host-root.ts";
import { nativeBackend } from "../../runtime/src/node/packet.ts";
import { modelOf } from "../src/frontend.ts";

import { STAGE_TYPE } from "../src/stages.ts";
import { openFontRegistry, reportTextFont } from "../../runtime/src/node/fonts.ts";

/** A `StageHandle` (./stages.ts) that is never drawn. */
const fakeStage = { key: "stage", commit: () => undefined, draw: () => undefined, subFrames: () => undefined, dirty: () => true };

const VIDEO: VideoConfig = { width: 320, height: 180, fps: 30, durationInFrames: 300 };

/** The driver's packet of a committed host tree: its model (`modelOf`, the React frontend's) with the sizes it read. */
const packetOf = (nodes: readonly SceneNode[]) => {
  const { nodes: model, sizes } = modelOf(nodes);
  return nativeBackend(VIDEO.width, VIDEO.height, () => undefined)(model, (src) => sizes.get(src));
};

function commit(frame: number, tree: ReactNode): readonly SceneNode[] {
  const errors: unknown[] = [];
  const host = createHost((e) => errors.push(e));
  host.render(h(VideoProvider, { value: VIDEO }, h(FrameProvider, { value: frame }, tree)));
  if (errors.length > 0) throw errors[0];
  return host.nodes;
}

// The fonts of a session without the addon: 10 px per character, weight 500, no warnings; a font with the family
// "ox-invalid" is not a CSS font value.
openFontRegistry({
  register_font: () => undefined,
  resolve_font: (css) => ({ valid: !css.endsWith("ox-invalid"), serialized: css, style: "normal", weight: 500, size: 10, ital: false, slnt: null, xHeight: null, capHeight: null, faces: [], fallback: [] }),
  measure_text: (text) => Array.from(text).length * 10,
});

void test("the package root has the primitive components, @oxtrope/2d's breakLines() and the runtime's grid()/stack() over the native measureText", () => {
  for (const name of ["Group", "Rect", "Sprite", "Text", "Svg", "Video"] as const) assert.equal(entry[name], primitives[name]);
  assert.equal(entry.breakLines, twoD.breakLines);
  const placed = entry.grid({ count: 2, columns: 2, cell: { w: 40, h: 10 }, labels: { texts: ["ab cd", "x"], font: { size: 10, lineHeight: 10 } } });
  // "ab cd" is 50 px at 10 px per character: two lines in a 40 px cell.
  assert.deepEqual(placed.cells[0]?.label?.lines, ["ab", "cd"]);
  assert.equal(placed.h, 30);
});

void test("primitives render host elements with their props; Group keeps its children under it at the frame", () => {
  const seen: number[] = [];
  const Probe = (): ReactNode => {
    seen.push(useFrame());
    return h(entry.Rect, { fill: "red" });
  };
  const nodes = commit(12, h(From, { frame: 2 }, h(entry.Group, { x: 5, w: 10, h: 10 }, h(Probe), h(entry.Text, { text: "hi" }))));
  assert.deepEqual(nodes.map((n) => n.type), ["oxtrope-group"]);
  assert.deepEqual(nodes[0]?.children.map((n) => [n.type, n.props]), [["oxtrope-rect", { fill: "red" }], ["oxtrope-text", { text: "hi" }]]);
  assert.deepEqual(seen, [10]);
});

void test("an <Svg> nested over 1024 elements deep is a scene error (code 1) while it renders", () => {
  const nested = (n: number, type = "g"): ReactNode => {
    let inner: ReactNode = null;
    for (let i = 0; i < n; i++) inner = h(type, null, inner);
    return h(primitives.Group, null, h(primitives.Svg, null, inner));
  };
  assert.equal(packetOf(commit(0, nested(1000))).layers.length, 1);
  assert.doesNotThrow(() => commit(0, nested(1024)));
  for (const n of [1025, 20_000])
    assert.throws(() => commit(0, nested(n)), { code: "OX_SCENE", message: "SVG elements nest more than 1024 deep, the limit, at <g>" });
});

void test("the driver's packet: layers of a committed tree through the session's fonts, <Stage> as a Stage3d layer", () => {
  const nodes = commit(0, [
    h(Shot, { key: 0 }, h(entry.Group, { x: 10, y: 10, w: 100, h: 20 }, h(entry.Rect, { fill: "#000" }), h(entry.Text, { text: "label" }))),
    h(Shot, { key: 1 }, h(STAGE_TYPE, { stage: fakeStage, width: 320, height: 180 })),
  ]);
  const packet = packetOf(nodes);
  assert.equal(packet.shots.length, 2);
  assert.deepEqual(packet.layers.map((l) => [l.kind, l.shot_idx]), [["Solid", 0], ["Svg", 0], ["Stage3d", 1]]);
  // The clamped weight is the rasterizer's: the document carries the requested one.
  assert.match(new TextDecoder().decode(packet.layers[1]?.bytes), /<text font-family="sans-serif" font-size="12" font-weight="400"/);
  assert.deepEqual(packet.layers.map((l) => l.path), ["Shot[0] > Group[0] > Rect[0]", "Shot[0] > Group[0] > Text[0]", "Shot[1] > Stage[0]"]);
});

void test("a <Text> font that is not a CSS font value is a scene error (code 1) with the Text's element path", () => {
  const nodes = commit(0, h(entry.Group, { w: 100, h: 20 }, h(entry.Text, { text: "x", font: { family: "ox-invalid" } })));
  assert.throws(() => packetOf(nodes), (e: unknown) => {
    assert.equal((e as { code?: unknown }).code, "OX_SCENE");
    assert.match((e as Error).message, /is not a CSS font value, at Group\[0\] > Text\[0\]$/);
    return true;
  });
  assert.doesNotThrow(() => {
    reportTextFont("normal 400 12px sans-serif", "x", "Text[0]");
  });
});

void test("Sprite: a cutout or a fit other than fill suspends on the backend's image size, then carries it", async () => {
  let resolve: (size: twoD.SourceSize) => void = () => undefined;
  const size = new Promise<twoD.SourceSize>((r) => (resolve = r));
  const sizes = (src: string): Promise<twoD.SourceSize> => {
    assert.equal(src, "asset://atlas.png");
    return size;
  };
  const errors: unknown[] = [];
  const host = createHost((e) => errors.push(e));
  const tree = h(primitives.SourceSizes.Provider, { value: sizes },
    h(Suspense, { fallback: h("fallback") },
      h(entry.Sprite, { src: "asset://atlas.png", uv: { x: 0, y: 0, w: 8, h: 8 } }),
      h(entry.Sprite, { src: "asset://other.png" })));
  host.render(tree);
  assert.deepEqual(host.nodes.filter((n) => !n.hidden).map((n) => n.type), ["fallback"]);
  resolve({ width: 16, height: 8 });
  // As the driver settles: wait, commit again (React throttles revealing a boundary's content).
  for (let i = 0; i < 100 && host.nodes.some((n) => n.type === "fallback" && !n.hidden); i++) {
    await new Promise((r) => setTimeout(r, 20));
    host.render(tree);
  }
  assert.deepEqual(errors, []);
  const sprites = host.nodes.filter((n) => !n.hidden && n.type === "oxtrope-sprite");
  assert.deepEqual(sprites.map((n) => n.props.size), [{ width: 16, height: 8 }, undefined]);
  const packet = packetOf(host.nodes);
  assert.deepEqual(packet.layers.map((l) => l.sprite?.uv), [[0, 0, 0.5, 1], [0, 0, 1, 1]]);
});
