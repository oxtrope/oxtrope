// The React frontend's `scene` and `dispose` without the runtime's loop: what it watches in the process ends with the
// render. Its passes and pictures: packages/runtime/test/driver.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reactScene } from "../src/frontend.ts";

void test("dispose, also after a component threw, puts back Promise.prototype.then and queueMicrotask", () => {
  const native = (): unknown[] => [Reflect.get(Promise.prototype, "then"), globalThis.queueMicrotask];
  const before = native();
  for (const component of [() => null, () => { throw new Error("scene"); }]) {
    const { scene, dispose } = reactScene(component);
    scene({
      frame: 0, props: {}, video: { width: 1, height: 1, fps: 30, durationInFrames: 1 },
      env: { mode: "inspect", dpr: 1, subFrames: false, flags: new Set() }, defer: () => undefined,
    });
    for (const [i, f] of native().entries()) assert.notEqual(f, before[i]);
    dispose();
    assert.deepEqual(native(), before);
  }
});
