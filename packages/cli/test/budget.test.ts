// The V8 heap budget of the launcher's child: `clamp(0.12·RAM, 2, 8 GB)`, GB = GiB.
import { test } from "node:test";
import assert from "node:assert/strict";
import { v8HeapMiB } from "../src/budget.ts";

const GIB = 2 ** 30;

void test("V8 heap follows clamp(0.12·RAM, 2, 8 GB) in MiB", () => {
  assert.equal(v8HeapMiB(8 * GIB), 2048); // 983 MiB, clamped up
  assert.equal(v8HeapMiB(16 * GIB), 2048); // 1966 MiB, clamped up
  assert.equal(v8HeapMiB(24 * GIB), 2949);
  assert.equal(v8HeapMiB(64 * GIB), 7864); // 7.7 GB
  assert.equal(v8HeapMiB(128 * GIB), 8192); // clamped down
});
