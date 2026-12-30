// The Governor: the budget and render admission, `registerCacheEvictor` with `{ remaining }` for "shot" evictors, the
// canvas handles of the packet builder, the Soft and Hard levels and code 5 past `Hard_eff`.
// The levels end to end (forced levels give the same bytes, `remaining` in `render`, `still` and `--frames`), the
// shot level and admission through the CLI: packages/cli/test/render.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerCacheEvictor, runCacheEvictors, type EvictionLevel } from "../src/core/evictors.ts";
import { Governor, MIN_MEMORY_MIB, admit, budget, governorForced } from "../src/node/governor.ts";
import type { MemorySnapshotDto } from "../native/index.js";
import { nativeBackend } from "../src/node/packet.ts";

const GIB = 2 ** 30;
const MIB = 2 ** 20;

const code = (c: string) => (e: unknown): boolean => (e as { code?: unknown }).code === c;

void test("Hard and Soft on two machines (16 GB and 64 GB, GB = GiB); Hard_eff and Soft_eff from free memory at start", () => {
  const b16 = budget(16 * GIB, { free: 100 * GIB, footprint: 0 });
  assert.deepEqual([b16.hard / GIB, b16.soft / GIB], [10.5, 8.5]);
  // Free memory above the formula: the formula wins.
  assert.deepEqual([b16.hardEff / GIB, b16.softEff / GIB], [10.5, 8.5]);
  const b64 = budget(64 * GIB, { free: 100 * GIB, footprint: 0 });
  assert.deepEqual([b64.hard / GIB, b64.soft / GIB], [48, 64 * 0.6]);
  // 3.1 GB free at start with a 0.4 GB footprint: Hard_eff = 2.5 GB, Soft_eff = max(0.5, 0.7 · 2.5) GB.
  const low = budget(16 * GIB, { free: 3.1 * GIB, footprint: 0.4 * GIB });
  assert.ok(Math.abs(low.hardEff / GIB - 2.5) < 1e-9);
  assert.ok(Math.abs(low.softEff / GIB - 1.75) < 1e-9);
  // A large gap keeps 2 GB: Hard_eff 10 GB → Soft_eff min(8.5, max(8, 7)).
  const wide = budget(16 * GIB, { free: 10.6 * GIB, footprint: 0.4 * GIB });
  assert.ok(Math.abs(wide.softEff / GIB - 8) < 1e-9);
});

void test("admission: Hard_eff below --min-memory (default 2 GB) is OX_MEMORY naming the missing MB; at or above it passes", () => {
  assert.equal(MIN_MEMORY_MIB, 2048);
  const start = { free: 2.5 * GIB, footprint: 0.25 * GIB };
  // Hard_eff = 1.75 GB = 1792 MB: 256 MB missing.
  assert.throws(() => admit(16 * GIB, start, MIN_MEMORY_MIB), (e: unknown) =>
    code("OX_MEMORY")(e) && /^memory: render admission: 1792 MB of memory for the render, below --min-memory=2048; 256 MB missing/.test((e as Error).message));
  assert.equal(admit(16 * GIB, start, 1792).hardEff, 1792 * MIB);
  // Below 0 is below any minimum: the 1 GB reserve of the formula is missing.
  assert.throws(() => admit(16 * GIB, { free: 0, footprint: 0 }, 0), (e: unknown) =>
    code("OX_MEMORY")(e) && /0 MB of memory for the render, below --min-memory=0; 1024 MB missing/.test((e as Error).message));
});

void test("registerCacheEvictor: three levels, run in registration order per level; anything else is OX_USAGE", () => {
  const calls: string[] = [];
  registerCacheEvictor("shot", () => calls.push("shot 1"));
  registerCacheEvictor("soft", () => calls.push("soft"));
  registerCacheEvictor("shot", () => calls.push("shot 2"));
  registerCacheEvictor("hard", () => calls.push("hard"));
  runCacheEvictors("shot", { remaining: null });
  assert.deepEqual(calls, ["shot 1", "shot 2"]);
  runCacheEvictors("hard");
  runCacheEvictors("soft");
  assert.deepEqual(calls, ["shot 1", "shot 2", "hard", "soft"]);
  assert.throws(() => { registerCacheEvictor("medium" as never, () => undefined); }, code("OX_USAGE"));
  assert.throws(() => { registerCacheEvictor("shot", "evict" as never); }, code("OX_USAGE"));
  // An evictor's error is the run's (the frame fails with it).
  const boom = new Error("evictor failed");
  registerCacheEvictor("hard", () => { throw boom; });
  assert.throws(() => { runCacheEvictors("hard"); }, (e: unknown) => e === boom);
});

/** A canvas as the native backend reads it: a size and RGBA pixels. */
const canvas = (w: number, h: number): object => ({
  width: w, height: h,
  getContext: () => ({ getImageData: () => ({ data: new Uint8ClampedArray(w * h * 4) }) }),
});

void test("canvas handles: at a shot end the handles the last packet did not use are released, and upload again when drawn", () => {
  const uploads: number[] = [];
  const released: number[] = [];
  const packet = nativeBackend(16, 16, (id) => uploads.push(id), (id) => released.push(id));
  const [a, b] = [canvas(2, 2), canvas(2, 2)];
  const sprite = (src: object) => ({ kind: "Sprite", src }) as never;
  const none = (): undefined => undefined;
  packet([sprite(a), sprite(b)], none);
  packet([sprite(b)], none);
  assert.equal(packet.releaseCanvases(), 1);
  assert.deepEqual(released, [1]);
  packet([sprite(a), sprite(b)], none);
  assert.deepEqual(uploads, [1, 2, 3]);
  // Without a release (tests of the lowering alone) nothing is released.
  assert.equal(nativeBackend(16, 16, null).releaseCanvases(), 0);
});

/** A Governor over the 16 GB table with `free` GiB free and a 0.5 GiB footprint at admission; its calls in `calls`. */
function governed(options: { readonly free?: number; readonly forced?: boolean; readonly readings: Partial<MemorySnapshotDto>[] }) {
  const start = { free: (options.free ?? 100) * GIB, footprint: 0.5 * GIB };
  const b = budget(16 * GIB, start);
  const calls: string[] = [];
  const reports: string[] = [];
  const readings = [...options.readings];
  const governor = new Governor(b, start, {
    snapshot: () => {
      const r = readings.shift() ?? {};
      calls.push("snapshot");
      return { footprint: 0, free: 0, gpu_allocated: 0, gpu_budget: 0, pressure: "Normal", ...r };
    },
    soft: () => calls.push("soft"),
    hard: (boundary) => calls.push(boundary ? "hard+gc" : "hard"),
    collect: () => calls.push("gc"),
    // What was called by the time of the report.
    report: (level) => reports.push(`${level} after ${calls.join(",")}`),
  }, options.forced ?? false);
  return { governor, calls, reports, b };
}

void test("Governor levels: Soft past Soft_eff, metal_soft or Warn; Hard past Hard_eff or Critical, after the soft release", () => {
  // 16 GB with free memory above the formula: Soft_eff 8.5 GiB, Hard_eff 10.5 GiB.
  const cases: [Partial<MemorySnapshotDto>, string][] = [
    [{ footprint: 8.5 * GIB }, "none"],
    [{ footprint: 8.5 * GIB + 1 }, "soft"],
    // metal_soft = 0.40 · gpu_budget.
    [{ gpu_allocated: 4 * GIB, gpu_budget: 10 * GIB }, "none"],
    [{ gpu_allocated: 4 * GIB + 1, gpu_budget: 10 * GIB }, "soft"],
    // A NoGpu session reads 0 and 0.
    [{ gpu_allocated: 0, gpu_budget: 0 }, "none"],
    [{ pressure: "Warn" }, "soft"],
    [{ footprint: 10.5 * GIB + 1 }, "hard"],
    [{ pressure: "Critical" }, "hard"],
  ];
  for (const [reading, level] of cases) {
    // The hard level reads again after its release: back under Hard_eff.
    const { governor, calls } = governed({ readings: [reading, { footprint: GIB }] });
    assert.equal(governor.check(false), level, JSON.stringify(reading));
    const want = level === "none" ? ["snapshot"] : level === "soft" ? ["snapshot", "soft"] : ["snapshot", "soft", "hard", "snapshot"];
    assert.deepEqual(calls, want, JSON.stringify(reading));
  }
});

void test("Hard level: global.gc() only at a shot boundary; still past Hard_eff after it is OX_MEMORY with the budget", () => {
  const atBoundary = governed({ readings: [{ footprint: 11 * GIB }, { footprint: 10 * GIB }] });
  assert.equal(atBoundary.governor.check(true), "hard");
  assert.deepEqual(atBoundary.calls, ["snapshot", "soft", "hard+gc", "snapshot"]);
  // Critical pressure alone, under Hard_eff after the release: no code 5.
  const critical = governed({ readings: [{ pressure: "Critical", footprint: 2 * GIB }, { pressure: "Critical", footprint: 2 * GIB }] });
  assert.equal(critical.governor.check(false), "hard");
  // 3 GB free at start: Hard_eff = 3 + 0.5 − 1 = 2.5 GiB = 2560 MB, Soft_eff = 1792 MB.
  const low = governed({ free: 3, readings: [{ footprint: 3 * GIB }, { footprint: 2.9 * GIB }, { footprint: 2.75 * GIB }] });
  assert.throws(() => low.governor.check(false), (e: unknown) => {
    const m = (e as Error).message;
    return code("OX_MEMORY")(e) &&
      /^memory: footprint 2816 MB over Hard_eff 2560 MB after the Governor's hard level/.test(m) &&
      /Soft_eff 1792 MB/.test(m) && /Hard_eff = min\(Hard 10752 MB, free 3072 MB \+ footprint 512 MB − 1024 MB\)/.test(m);
  });
  // Off a boundary, one last-resort collection before code 5.
  assert.deepEqual(low.calls, ["snapshot", "soft", "hard", "snapshot", "gc", "snapshot"]);
});

void test("Soft-level gc: at a shot boundary the Soft level runs global.gc() after the soft release; not at a 30-frame check; Hard unchanged", () => {
  // 16 GB, Soft_eff 8.5 GiB, Hard_eff 10.5 GiB: a reading between them is the Soft level.
  const atBoundary = governed({ readings: [{ footprint: 9 * GIB }] });
  assert.equal(atBoundary.governor.check(true), "soft");
  assert.deepEqual(atBoundary.calls, ["snapshot", "soft", "gc"]);
  const offBoundary = governed({ readings: [{ footprint: 9 * GIB }] });
  assert.equal(offBoundary.governor.check(false), "soft");
  assert.deepEqual(offBoundary.calls, ["snapshot", "soft"]);
  // The Soft level by pressure or metal_soft collects at a boundary too; no level, no collection.
  const warn = governed({ readings: [{ pressure: "Warn" }] });
  assert.equal(warn.governor.check(true), "soft");
  assert.deepEqual(warn.calls, ["snapshot", "soft", "gc"]);
  const none = governed({ readings: [{ footprint: GIB }] });
  assert.equal(none.governor.check(true), "none");
  assert.deepEqual(none.calls, ["snapshot"]);
  // Hard: one collection, in the hard release at a boundary; none in the release off it.
  const hard = governed({ readings: [{ footprint: 11 * GIB }, { footprint: 10 * GIB }] });
  assert.equal(hard.governor.check(true), "hard");
  assert.deepEqual(hard.calls, ["snapshot", "soft", "hard+gc", "snapshot"]);
  const hardOff = governed({ readings: [{ footprint: 11 * GIB }, { footprint: 10 * GIB }] });
  assert.equal(hardOff.governor.check(false), "hard");
  assert.deepEqual(hardOff.calls, ["snapshot", "soft", "hard", "snapshot"]);
});

void test("last-resort gc: off a boundary, still past Hard_eff after the hard release, one gc() decides", () => {
  // The collection brings it under Hard_eff (2560 MB at 3 GB free): no code 5.
  const saved = governed({ free: 3, readings: [{ footprint: 3 * GIB }, { footprint: 2.75 * GIB }, { footprint: 2 * GIB }] });
  assert.equal(saved.governor.check(false), "hard");
  assert.deepEqual(saved.calls, ["snapshot", "soft", "hard", "snapshot", "gc", "snapshot"]);
  // Under Hard_eff after the release: no extra collection.
  const fine = governed({ free: 3, readings: [{ footprint: 3 * GIB }, { footprint: 2 * GIB }] });
  assert.equal(fine.governor.check(false), "hard");
  assert.deepEqual(fine.calls, ["snapshot", "soft", "hard", "snapshot"]);
  // At a boundary the hard release collected already: code 5 without a second collection.
  const boundary = governed({ free: 3, readings: [{ footprint: 3 * GIB }, { footprint: 2.75 * GIB }] });
  assert.throws(() => boundary.governor.check(true), code("OX_MEMORY"));
  assert.deepEqual(boundary.calls, ["snapshot", "soft", "hard+gc", "snapshot"]);
});

void test("forced levels run the soft and hard release at every check; the reading alone decides code 5", () => {
  const forced = governed({ forced: true, readings: [{ footprint: GIB }, { footprint: GIB }, { footprint: GIB }, { footprint: GIB }] });
  assert.equal(forced.governor.check(false), "hard");
  assert.equal(forced.governor.check(true), "hard");
  assert.deepEqual(forced.calls, ["snapshot", "soft", "hard", "snapshot", "snapshot", "soft", "hard+gc", "snapshot"]);
  const over = governed({ forced: true, free: 3, readings: [{ footprint: GIB }, { footprint: 3 * GIB }, { footprint: 3 * GIB }] });
  assert.throws(() => over.governor.check(false), code("OX_MEMORY"));
  // `OXTROPE_GOVERNOR=forced` turns it on; unset or empty leaves it off; anything else is OX_USAGE.
  assert.equal(governorForced({ OXTROPE_GOVERNOR: "forced" }), true);
  assert.equal(governorForced({}), false);
  assert.equal(governorForced({ OXTROPE_GOVERNOR: "" }), false);
  assert.throws(() => governorForced({ OXTROPE_GOVERNOR: "1" }), code("OX_USAGE"));
});

void test("remaining frames: \"shot\" evictors get { remaining }, read-only; \"soft\" and \"hard\" ones nothing", () => {
  const seen: unknown[] = [];
  registerCacheEvictor("shot", (ctx) => {
    seen.push(ctx);
    assert.throws(() => { (ctx.remaining as number[] | null)?.push(1); }, TypeError);
  });
  const remaining = Object.freeze([16, 17]);
  runCacheEvictors("shot", { remaining });
  assert.deepEqual(seen.at(-1), { remaining: [16, 17] });
  runCacheEvictors("shot", { remaining: Object.freeze([]) });
  assert.deepEqual(seen.at(-1), { remaining: [] });
  // A level held in a union variable compiles (type test): with a function that takes no argument, for any level.
  const level = "soft" as EvictionLevel;
  const levels: string[] = [];
  registerCacheEvictor(level, () => levels.push("union"));
  runCacheEvictors("soft");
  assert.deepEqual(levels, ["union"]);
});

void test("the Governor reports its level after the releases, before code 5 too", () => {
  // Past Hard_eff after the hard release and the last-resort collection: the report comes before the throw.
  const low = governed({ free: 3, readings: [{ footprint: 3 * GIB }, { footprint: 2.9 * GIB }, { footprint: 2.75 * GIB }] });
  assert.throws(() => low.governor.check(false), code("OX_MEMORY"));
  assert.deepEqual(low.reports, ["hard after snapshot,soft,hard,snapshot,gc,snapshot"]);
  const boundary = governed({ free: 3, readings: [{ footprint: 3 * GIB }, { footprint: 2.75 * GIB }] });
  assert.throws(() => boundary.governor.check(true), code("OX_MEMORY"));
  assert.deepEqual(boundary.reports, ["hard after snapshot,soft,hard+gc,snapshot"]);
  // A hard level that fits, a soft level (after its collection at a boundary), no level: one report each, none for "none".
  const hard = governed({ readings: [{ footprint: 11 * GIB }, { footprint: 10 * GIB }] });
  assert.equal(hard.governor.check(false), "hard");
  assert.deepEqual(hard.reports, ["hard after snapshot,soft,hard,snapshot"]);
  const soft = governed({ readings: [{ footprint: 9 * GIB }] });
  assert.equal(soft.governor.check(true), "soft");
  assert.deepEqual(soft.reports, ["soft after snapshot,soft,gc"]);
  const none = governed({ readings: [{ footprint: GIB }] });
  assert.equal(none.governor.check(true), "none");
  assert.deepEqual(none.reports, []);
});
