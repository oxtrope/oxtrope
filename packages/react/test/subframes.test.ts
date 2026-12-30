// Sub-frames: the type of `useSubFrames`' first argument is exported from the package entry, next to the hook
// (entry.test.ts checks the value exports, which a type is not among).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SubFrameSampling } from "../src/index.ts";

void test("the package entry exports the SubFrameSampling type", () => {
  // a compile-time check (the lint's typecheck): an import of a missing type fails it
  const sampling: SubFrameSampling = { samples: 6, shutter: 0.5 };
  assert.equal(sampling.samples, 6);
});
