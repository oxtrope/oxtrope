// The frame's panels from the committed host tree: a `<Shot>` nested in a `<Shot>` is a scene error; a run of layers
// outside a `<Shot>` while a `<Shot>` is active is a panel of its own.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Suspense, createElement as h, use, type ReactNode } from "react";
import { From, FrameProvider, VideoProvider, useFrame } from "../src/time.ts";
import { SHOT_TYPE, Shot } from "../src/shot.ts";
import { createHost, type SceneNode } from "../src/host-root.ts";
import { IDENTITY_PANEL, shotPanels } from "@oxtrope/2d";
import { modelOf } from "../src/frontend.ts";
import { STAGE_TYPE } from "../src/stages.ts";

/** A `StageHandle` (./stages.ts) that is never drawn. */
const fakeStage = { key: "stage", commit: () => undefined, draw: () => undefined, subFrames: () => undefined, dirty: () => true };

const VIDEO = { width: 320, height: 180, fps: 30, durationInFrames: 100 };
/**
 * The frame's shots of a committed host tree: the model's shot rules (`shotPanels`), which `buildPacket` runs first
 * and returns as `Packet.shots` (primitives.test.ts checks the packet's).
 */
const shotsOf = (nodes: readonly SceneNode[]) => shotPanels(modelOf(nodes).nodes);
const scene = (c: string) => (e: unknown) => (e as { code?: unknown }).code === c;

/** The committed host tree of `tree` at `frame`. */
function commit(frame: number, tree: ReactNode): readonly SceneNode[] {
  const errors: unknown[] = [];
  const host = createHost((e) => errors.push(e));
  host.render(h(VideoProvider, { value: VIDEO }, h(FrameProvider, { value: frame }, tree)));
  if (errors.length > 0) throw errors[0];
  return host.nodes;
}

/** A `<Stage>`'s host element, without a session: its handle is not read by the check. */
const stage = (key: string | number) => h(STAGE_TYPE, { key, stage: fakeStage });

void test("shots: the panels of the active <Shot>s in tree order; none = shot 0 with the identity transform", () => {
  const film = (frame: number) =>
    commit(frame, [
      h(From, { key: 0, frame: 0 }, h(Shot, { transform: { x: 0.1 } }, stage(0))),
      h(From, { key: 1, frame: 60 }, h(Shot, { opacity: 0.5 }, stage(1))),
    ]);
  assert.deepEqual(shotsOf(film(10)), [{ x: 0.1, y: 0, scale: 1, opacity: 1 }]);
  assert.deepEqual(shotsOf(film(65)), [{ x: 0.1, y: 0, scale: 1, opacity: 1 }, { x: 0, y: 0, scale: 1, opacity: 0.5 }]);
  // without an active <Shot> every layer is in panel 0
  assert.deepEqual(shotsOf(commit(0, [stage(0), stage(1)])), [IDENTITY_PANEL]);
});

void test("shots: a <Shot> nested in a <Shot> is a scene error", () => {
  const nodes = commit(0, h(Shot, null, h(Shot, null, stage(0))));
  assert.throws(() => shotsOf(nodes), { code: "OX_SCENE", message: /<Shot> nested in a <Shot>/ });
  // also deeper, under other host elements
  assert.throws(() => shotsOf(commit(0, h(Shot, null, h("oxtrope-group", null, h(Shot))))), scene("OX_SCENE"));
});

void test("shots: layers outside a <Shot> while a <Shot> is active are panels below, between and above the shots", () => {
  const film = (frame: number) => commit(frame, [stage("loose"), h(From, { key: "shot", frame: 5 }, h(Shot, null, stage(0)))]);
  assert.deepEqual(shotsOf(film(4)), [IDENTITY_PANEL]); // no shot active yet
  assert.deepEqual(shotsOf(film(5)), [IDENTITY_PANEL, { x: 0, y: 0, scale: 1, opacity: 1 }]);
  // after the shot, too, and when the shot holds no layer; one run of layers is one panel
  assert.deepEqual(shotsOf(commit(0, [h(Shot, { key: 0 }), stage(1), stage(2)])), [{ x: 0, y: 0, scale: 1, opacity: 1 }, IDENTITY_PANEL]);
  assert.deepEqual(shotsOf(commit(0, [stage(0), h(Shot, { key: 1 }), stage(2), h(Shot, { key: 3 }), stage(4)])).map((p) => p.isolated),
    [false, undefined, false, undefined, false]);
});

void test("shots: a hidden subtree (a Suspense fallback shown) is not part of the frame", () => {
  const node = (type: string, props: Record<string, unknown>, children: SceneNode[] = [], hidden = false): SceneNode =>
    ({ type, props, children, hidden });
  const panel = { x: 0, y: 0, scale: 1, opacity: 1 };
  const loose = node(STAGE_TYPE, { stage: fakeStage }, [], true);
  assert.deepEqual(shotsOf([loose, node(SHOT_TYPE, { panel })]), [panel]);
  const nested = node(SHOT_TYPE, { panel }, [node(SHOT_TYPE, { panel }, [], true)]);
  assert.deepEqual(shotsOf([nested]), [panel]);
  assert.deepEqual(shotsOf([node(SHOT_TYPE, { panel }, [], true), node(STAGE_TYPE, { stage: fakeStage })]), [IDENTITY_PANEL]);
});

void test("shots: a <Stage> hidden by a Suspense fallback, next to an active <Shot>, is not part of the frame", () => {
  // A boundary that already showed its content hides it (React keeps the instances) when it suspends again:
  // frame 0 shows the stage, from frame 1 a sibling suspends on a promise that never resolves.
  const never = new Promise<never>(() => undefined);
  const Waits = (): ReactNode => {
    const frame = useFrame();
    if (frame >= 1) use(never);
    return null;
  };
  const errors: unknown[] = [];
  const host = createHost((e) => errors.push(e));
  const tree = (frame: number) =>
    h(VideoProvider, { value: VIDEO }, h(FrameProvider, { value: frame }, [
      h(Suspense, { key: "s", fallback: null }, stage("hidden"), h(Waits)),
      h(From, { key: "shot", frame: 1 }, h(Shot, { opacity: 0.5 }, stage(0))),
    ]));
  host.render(tree(0));
  assert.deepEqual(shotsOf(host.nodes), [IDENTITY_PANEL]); // the stage alone, no shot yet
  host.render(tree(1));
  assert.deepEqual(errors, []);
  const hidden = host.nodes.filter((n) => n.type === STAGE_TYPE);
  assert.deepEqual(hidden.map((n) => n.hidden), [true]); // still in the tree, hidden
  assert.deepEqual(shotsOf(host.nodes), [{ x: 0, y: 0, scale: 1, opacity: 0.5 }]);
  host.unmount();
});

void test("shots: more than 2 active <Shot>s is a scene error", () => {
  assert.throws(() => shotsOf(commit(0, [h(Shot, { key: 0 }), h(Shot, { key: 1 }), h(Shot, { key: 2 })])), scene("OX_SCENE"));
});

void test("shots with the 2D primitives: a primitive outside an active <Shot> is a panel; a nested <Shot> is a scene error (code 1)", async () => {
  const { Group, Rect, Sprite, Svg, Text } = await import("../src/primitives.ts");
  const { exitCodeOf } = await import("../../runtime/src/core/errors.ts");
  const layers = [h(Rect, { fill: "red" }), h(Text, { text: "t" }), h(Svg, {}), h(Sprite, { src: "asset://a.png" })];
  for (const layer of layers) {
    // Inside a <Group> outside the shot, while the shot is active.
    const loose = commit(0, [h(Group, { key: "g" }, layer), h(Shot, { key: "s" }, h(Rect, { fill: "blue" }))]);
    assert.deepEqual(shotsOf(loose), [IDENTITY_PANEL, { x: 0, y: 0, scale: 1, opacity: 1 }]);
    // Without an active shot they are shot 0.
    assert.deepEqual(shotsOf(commit(0, h(Group, null, layer))), [IDENTITY_PANEL]);
  }
  // A Group alone is no layer.
  assert.deepEqual(shotsOf(commit(0, [h(Group, { key: "g" }), h(Shot, { key: "s" }, h(Rect, { fill: "blue" }))])).length, 1);
  assert.throws(() => shotsOf(commit(0, h(Shot, null, h(Group, null, h(Shot, null, h(Rect, { fill: "red" })))))),
    (e: unknown) => (e as { code?: unknown }).code === "OX_SCENE" && exitCodeOf(e) === 1);
});
