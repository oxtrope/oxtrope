// Own time semantics, <Shot> and `useRenderEnv`: the React bindings of `@oxtrope/react`. The registry and `metadata()`:
// the runtime's core.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as h, useLayoutEffect, type ReactNode } from "react";
import { AtFrame, From, FrameProvider, VideoProvider, useFrame, useVideo, type VideoConfig } from "../src/time.ts";
import { useRenderEnv } from "../src/env.ts";
import { renderEnv } from "@oxtrope/runtime";
import { setRenderEnv } from "../../runtime/src/core/env.ts";
import { SHOT_TYPE, Shot } from "../src/shot.ts";
import { createRoot, find, render } from "./host.ts";
import { IDENTITY_PANEL, shotPanels, type PanelTransform } from "@oxtrope/2d";

/** The frame's shots of the active `<Shot>`s' panels, by the model's rules (`shotPanels`, which `buildPacket` runs). */
const frameShots = (panels: readonly PanelTransform[]): PanelTransform[] =>
  shotPanels(panels.map(({ x, y, scale, opacity }) => ({ kind: "Shot", transform: { x, y, scale }, opacity })));

const VIDEO: VideoConfig = { width: 1920, height: 1080, fps: 30, durationInFrames: 300 };

/** Renders `tree(Probe)` at `frame` and returns the frames the `Probe`s saw, in render order. */
function at(frame: number, tree: (probe: () => ReactNode) => ReactNode): number[] {
  const out: number[] = [];
  const Probe = (): ReactNode => {
    out.push(useFrame());
    return null;
  };
  render(h(VideoProvider, { value: VIDEO }, h(FrameProvider, { value: frame }, tree(Probe))));
  return out;
}

const code = (c: string) => (e: unknown) => (e as { code?: unknown }).code === c;

// ---- Time ----

void test("useFrame and useVideo outside the host's providers throw OX_USAGE", () => {
  const Frame = (): ReactNode => (useFrame(), null);
  const Video = (): ReactNode => (useVideo(), null);
  assert.throws(() => render(h(Frame)), code("OX_USAGE"));
  assert.throws(() => render(h(FrameProvider, { value: 0 }, h(Video))), code("OX_USAGE"));
});

void test("useVideo returns the composition values", () => {
  let got: VideoConfig | undefined;
  const Video = (): ReactNode => ((got = useVideo()), null);
  render(h(VideoProvider, { value: VIDEO }, h(FrameProvider, { value: 3 }, h(From, { frame: 1 }, h(Video)))));
  assert.deepEqual(got, VIDEO);
});

void test("From: children see frame − from", () => {
  assert.deepEqual(at(10, (P) => h(From, { frame: 4 }, h(P))), [6]);
  assert.deepEqual(at(4, (P) => h(From, { frame: 4 }, h(P))), [0]);
  // nested: offsets add up
  assert.deepEqual(at(10, (P) => h(From, { frame: 2 }, h(From, { frame: 3 }, h(P)))), [5]);
  // siblings each get their own offset
  assert.deepEqual(at(10, (P) => [h(From, { key: 0, frame: 0 }, h(P)), h(From, { key: 1, frame: 7 }, h(P))]), [10, 3]);
});

void test("From: children are not mounted before from", () => {
  let mounted = 0;
  const Child = (): ReactNode => {
    mounted++;
    return h("leaf");
  };
  const tree = (frame: number) =>
    render(h(VideoProvider, { value: VIDEO }, h(FrameProvider, { value: frame }, h(From, { frame: 5 }, h(Child)))));
  assert.deepEqual(tree(4), []);
  assert.equal(mounted, 0);
  assert.equal(find(tree(5), "leaf").length, 1);
  assert.equal(mounted, 1);
});

void test("From durationInFrames: children are unmounted from from + durationInFrames", () => {
  let mounted = 0;
  let unmounted = 0;
  const Child = (): ReactNode => {
    useLayoutEffect(() => {
      mounted++;
      return () => {
        unmounted++;
      };
    }, []);
    return h("leaf", { frame: useFrame() });
  };
  const root = createRoot();
  const tree = (frame: number) =>
    root.render(h(VideoProvider, { value: VIDEO }, h(FrameProvider, { value: frame }, h(From, { frame: 5, durationInFrames: 3 }, h(Child)))));
  assert.deepEqual(tree(4), []);
  // mounted for frames 5, 6, 7 (children see 0, 1, 2), one mount across them
  for (const frame of [5, 6, 7]) assert.deepEqual(find(tree(frame), "leaf").map((n) => n.props.frame), [frame - 5]);
  assert.deepEqual([mounted, unmounted], [1, 0]);
  // from + durationInFrames = 8 on: unmounted
  assert.deepEqual(tree(8), []);
  assert.deepEqual(tree(30), []);
  assert.deepEqual([mounted, unmounted], [1, 1]);
  // durationInFrames 1: exactly the frame `from`
  assert.deepEqual(at(5, (P) => h(From, { frame: 5, durationInFrames: 1 }, h(P))), [0]);
  assert.deepEqual(at(6, (P) => h(From, { frame: 5, durationInFrames: 1 }, h(P))), []);
  // nested: the inner end counts in the outer From's frames
  assert.deepEqual(at(12, (P) => h(From, { frame: 10 }, h(From, { frame: 1, durationInFrames: 2 }, h(P)))), [1]);
  assert.deepEqual(at(13, (P) => h(From, { frame: 10 }, h(From, { frame: 1, durationInFrames: 2 }, h(P)))), []);
});

void test("From durationInFrames: a non-positive or non-integer value is OX_USAGE at any frame", () => {
  const bad: unknown[] = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null];
  for (const durationInFrames of bad)
    for (const frame of [0, 5, 100])
      assert.throws(
        () => at(frame, (P) => h(From, { frame: 5, durationInFrames: durationInFrames as number }, h(P))),
        (e: unknown) => code("OX_USAGE")(e) && (e as Error).message.includes("durationInFrames"),
        `${String(durationInFrames)} at ${String(frame)}`,
      );
});

void test("AtFrame: children see a constant frame", () => {
  for (const frame of [0, 9, 250])
    assert.deepEqual(at(frame, (P) => h(From, { frame: 0 }, h(AtFrame, { frame: 7 }, h(P)))), [7]);
  // From inside AtFrame counts from the constant frame
  assert.deepEqual(at(100, (P) => h(AtFrame, { frame: 7 }, h(From, { frame: 2 }, h(P)))), [5]);
});

// ---- Shot ----

const panelsOf = (tree: ReactNode): PanelTransform[] =>
  find(render(h(VideoProvider, { value: VIDEO }, tree)), SHOT_TYPE).map((n) => n.props.panel as PanelTransform);

void test("Shot: PanelTransform is its transform/opacity; identity by default", () => {
  const panels = panelsOf(
    h(FrameProvider, { value: 0 }, [
      h(Shot, { key: 0 }),
      h(Shot, { key: 1, transform: { x: 0.5, y: -0.25, scale: 2 }, opacity: 0.4 }),
      h(Shot, { key: 2, transform: { y: 0.1 } }),
    ]),
  );
  assert.deepEqual(panels, [
    { x: 0, y: 0, scale: 1, opacity: 1 },
    { x: 0.5, y: -0.25, scale: 2, opacity: 0.4 },
    { x: 0, y: 0.1, scale: 1, opacity: 1 },
  ]);
  // The panel of layers outside a <Shot>: the identity, not isolated.
  assert.deepEqual(IDENTITY_PANEL, { x: 0, y: 0, scale: 1, opacity: 1, isolated: false });
});

void test("Shot: shot_idx is the tree order of the active shots (overlap: max 2)", () => {
  // two shots overlap at frames 60..69: the outgoing one (0) is behind the incoming one (1)
  const film = (frame: number) =>
    h(FrameProvider, { value: frame }, [
      h(From, { key: 0, frame: 0 }, h(Shot, { transform: { x: 0.1 }, opacity: 1 })),
      h(From, { key: 1, frame: 60 }, h(Shot, { opacity: 0.5 })),
    ]);
  const outgoing = { x: 0.1, y: 0, scale: 1, opacity: 1 };
  assert.deepEqual(frameShots(panelsOf(film(10))), [outgoing]);
  const overlap = frameShots(panelsOf(film(65)));
  assert.equal(overlap.length, 2);
  assert.deepEqual(overlap[0], outgoing); // shot_idx 0
  assert.equal(overlap[1]?.opacity, 0.5); // shot_idx 1
});

void test("Shot: no active shot = shot 0 with the identity transform", () => {
  assert.deepEqual(frameShots([]), [IDENTITY_PANEL]);
});

void test("Shot: more than 2 active shots is a scene error", () => {
  assert.throws(() => frameShots([IDENTITY_PANEL, IDENTITY_PANEL, IDENTITY_PANEL]), code("OX_SCENE"));
});

void test("Shot: a non-numeric transform or opacity is a scene error", () => {
  const bad = [
    { transform: { x: Number.NaN } },
    { transform: { scale: Number.POSITIVE_INFINITY } },
    { opacity: Number.NaN },
    { transform: { y: "1" as unknown as number } },
  ];
  for (const props of bad)
    assert.throws(() => panelsOf(h(FrameProvider, { value: 0 }, h(Shot, props))), code("OX_SCENE"));
});

// ---- useRenderEnv ----

void test("useRenderEnv: the value of renderEnv() for components", () => {
  setRenderEnv({ mode: "inspect", dpr: 2, subFrames: false, flags: new Set(["clash"]) });
  let fromHook: ReturnType<typeof useRenderEnv> | undefined;
  const Env = (): ReactNode => ((fromHook = useRenderEnv()), null);
  render(h(Env));
  assert.equal(fromHook, renderEnv());
});
