// Reading React's unfinished state updates (../src/pending.ts): the field, and the values of its bits in the installed
// react-reconciler and @react-three/fiber. In a render: packages/runtime/test/driver.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, startTransition, useLayoutEffect, useState, type ReactNode } from "react";
import * as THREE from "three";
import { _roots, createRoot, flushSync } from "@react-three/fiber";
import { NullRenderer } from "../../runtime/src/node/null-renderer.ts";
import { hasPendingWork } from "../src/pending.ts";
import { createHostRoot } from "../src/reconciler.ts";

void test("a root without pendingLanes is an error naming its package and the versions", () => {
  for (const root of [undefined, null, {}, { pendingLanes: 0n }])
    assert.throws(() => hasPendingWork(root, "@react-three/fiber"), {
      code: "OX_USAGE", message: /^@react-three\/fiber: its React root has no pendingLanes.*react-reconciler 0\.33\.0 and @react-three\/fiber 9\.8\.2/,
    });
});

/** The root is at rest, then has a transition, then a state update too, then neither. */
function check(root: { pendingLanes: number }, of: string, set: (v: number) => void, flush: () => void): void {
  const pending = (): boolean => hasPendingWork(root, of);
  assert.deepEqual([root.pendingLanes, pending()], [0, false], of);
  startTransition(() => { set(1); });
  assert.notEqual(root.pendingLanes, 0, of);
  assert.equal(pending(), false, `${of}: a transition, lanes ${String(root.pendingLanes)}`);
  set(2);
  assert.equal(pending(), true, `${of}: a state update, lanes ${String(root.pendingLanes)}`);
  flush();
  assert.equal(pending(), false, `${of}: committed`);
}

void test("react-reconciler and R3F's own copy: a state update is pending work until its commit, a transition is not", async () => {
  let set: (v: number) => void = () => undefined;
  const State = (): ReactNode => {
    const [, setState] = useState(0);
    useLayoutEffect(() => { set = setState; }, []);
    return null;
  };
  const host = createHostRoot({ primary: true, onError: (err) => { throw err; } });
  host.render(createElement(State));
  check(host.root as { pendingLanes: number }, "react-reconciler", set, () => { host.render(createElement(State)); });
  host.unmount();

  const gl = new NullRenderer(THREE, { width: 0, height: 0, style: {} });
  const canvas = gl.domElement as unknown as HTMLCanvasElement;
  const root = createRoot(canvas);
  await root.configure({ gl: gl as never, size: { width: 1, height: 1, top: 0, left: 0 }, frameloop: "never" });
  flushSync(() => { root.render(createElement(State)); });
  check(_roots.get(canvas)?.fiber as { pendingLanes: number }, "@react-three/fiber", set, () => {
    flushSync(() => { root.render(createElement(State)); });
  });
  flushSync(() => { root.unmount(); });
});
