// Readiness: the registry of `<Ready>` fallbacks and runtime promises with loader keys. Rendered through
// the engine's own host reconciler (ConcurrentRoot, synchronous commits, as in the frame loop).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { createElement as h, use, type ReactNode } from "react";
import { Ready } from "../src/ready.ts";
import { isReady, onChange, readiness, track } from "@oxtrope/runtime/frontend";
import { createHost } from "../src/host-root.ts";
import { find } from "./host.ts";

const nextChange = (): Promise<void> =>
  new Promise((resolve) => {
    const off = onChange(() => {
      off();
      resolve();
    });
  });

void test("track: a runtime promise is pending under its key until it settles, resolved or rejected", async () => {
  let resolve!: (v: string) => void;
  let reject!: (e: Error) => void;
  const a = new Promise<string>((r) => (resolve = r));
  const b = new Promise<string>((_, r) => (reject = r));
  b.catch(() => undefined);
  const resolved = readiness().resolved;
  assert.equal(track("asset://a.glb", a), a);
  void track("store:meshes/b", b);
  assert.deepEqual(readiness().keys, ["asset://a.glb", "store:meshes/b"]);
  assert.equal(isReady(), false);

  const woke = nextChange();
  resolve("a");
  await woke;
  assert.deepEqual(readiness().keys, ["store:meshes/b"]);
  const woke2 = nextChange();
  reject(new Error("b"));
  await woke2;
  assert.deepEqual(readiness().keys, []);
  assert.equal(isReady(), true);
  // A settled runtime promise is not a resolved fallback (the readiness limit counts only those).
  assert.equal(readiness().resolved, resolved);
});

void test("onChange: the returned function removes the listener", () => {
  let calls = 0;
  const off = onChange(() => calls++);
  void track("k", Promise.resolve());
  off();
  return yieldToEventLoop().then(() => {
    assert.equal(calls, 0);
  });
});

void test("<Ready> counts its mounted fallback until the content resolves; resolved content mounts none", async () => {
  const errors: unknown[] = [];
  const host = createHost((e) => errors.push(e));
  let resolve!: () => void;
  const pending = new Promise<void>((r) => (resolve = r));
  const Suspends = (): ReactNode => (use(pending), h("loaded"));
  const Leaf = (): ReactNode => h("leaf");

  const start = readiness();
  host.render(h(Ready, null, h(Leaf)));
  assert.equal(find(host.nodes, "leaf").length, 1);
  assert.equal(readiness().fallbacks, start.fallbacks);

  host.render(h(Ready, null, h(Suspends)));
  assert.equal(readiness().fallbacks, start.fallbacks + 1);
  assert.equal(isReady(), false);

  resolve();
  await yieldToEventLoop();
  host.render(h(Ready, null, h(Suspends)));
  assert.equal(find(host.nodes, "loaded").length, 1);
  assert.equal(readiness().fallbacks, start.fallbacks);
  assert.equal(readiness().resolved, start.resolved + 1);
  host.unmount();
  assert.deepEqual(errors, []);
});
