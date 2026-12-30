// The one runtime-wide `FinalizationRegistry` (byte-decoded images, canvas handles):
// each registered object brings its own release, called once after the object is collected, never throwing; a
// failing release is an engine line through `log_line`.
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { releaseWhenCollected } from "../src/node/finalizers.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** `gc()` in a task of its own; finalizers run in a later task. */
const collectUntil = async (done: () => boolean, rounds = 50): Promise<boolean> => {
  for (let i = 0; i < rounds; i++) {
    await tick();
    gc();
    await tick();
    if (done()) return true;
  }
  return false;
};

void test("each collected object runs its own release once; a throwing release is an engine line, not thrown", () => {
  // In a child: the line goes through `log_line`, which writes to fd 2 from Rust.
  const fixture = fileURLToPath(new URL("fixtures/finalizer-release.ts", import.meta.url));
  const child = (...level: string[]): { out: unknown; lines: string[] } => {
    const r = spawnSync(process.execPath, ["--expose-gc", fixture, ...level], { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    return { out: JSON.parse(r.stdout), lines: r.stderr.split("\n").filter((l) => l.startsWith("oxtrope:")) };
  };
  const all = { calls: ["a", "b"], failed: true, errors: [] };
  assert.deepEqual(child(), { out: all, lines: ["oxtrope: release failed: release failed"] });
  assert.deepEqual(child("Info"), { out: all, lines: ["oxtrope: release failed: release failed"] });
  // An engine warning: `--log=error` drops it (one filter point for JS-side lines too).
  assert.deepEqual(child("Error"), { out: all, lines: [] });
});

void test("a reachable object is not released", async () => {
  let called = false;
  const kept = {};
  releaseWhenCollected(kept, () => {
    called = true;
  });
  await collectUntil(() => false, 5);
  assert.equal(called, false);
  assert.ok(kept);
});
