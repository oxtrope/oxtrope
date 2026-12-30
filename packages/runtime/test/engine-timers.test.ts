// The JS half of `--profile`'s engine timers on a fake clock: a nested
// `drawImage` is the outer call's time, a native call inside a `drawImage` is paused out of it (the session times it),
// the readbacks add up, nothing is counted with the timers off, and taking the timers zeroes them.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  drawImageEnd, drawImageStart, nativeInDrawImageEnd, nativeInDrawImageStart, readbackEnd, readbackStart, setEngineClock,
  setEngineTimers, spriteReadback, takeEngineTimers,
} from "../src/node/engine-timers.ts";

/** A clock the test moves by hand. */
let now = 0;
const tick = (ms: number): void => {
  now += ms;
};

afterEach(() => {
  setEngineTimers(false);
  setEngineClock(undefined);
});

const fake = (): void => {
  now = 1000;
  setEngineClock(() => now);
  setEngineTimers(true);
};

void test("a nested drawImage is the outer call's time; a native call inside is paused out of it", () => {
  fake();
  drawImageStart(); // outer, at 1000
  tick(2);
  drawImageStart(); // nested (a layer or reduction of the shim)
  tick(3);
  const paused = nativeInDrawImageStart(); // read_image_bytes: the session times it
  assert.equal(paused, true);
  tick(40);
  nativeInDrawImageEnd(paused);
  tick(5);
  drawImageEnd(); // nested
  tick(7);
  drawImageEnd(); // outer
  tick(100); // outside any span
  assert.deepEqual(takeEngineTimers(), { readbackMs: 0, drawImageMs: 2 + 3 + 5 + 7, spriteReadMs: 0 });
  // Taken: zero until the next spans.
  assert.deepEqual(takeEngineTimers(), { readbackMs: 0, drawImageMs: 0, spriteReadMs: 0 });
});

void test("a native call outside a drawImage pauses nothing; the readbacks add up per part", () => {
  fake();
  assert.equal(nativeInDrawImageStart(), false);
  tick(9);
  nativeInDrawImageEnd(false);
  let start = readbackStart();
  tick(4);
  readbackEnd(start);
  start = readbackStart();
  tick(6);
  readbackEnd(start);
  start = spriteReadback.start();
  tick(11);
  spriteReadback.end(start);
  assert.deepEqual(takeEngineTimers(), { readbackMs: 10, drawImageMs: 0, spriteReadMs: 11 });
});

void test("with the timers off nothing is counted", () => {
  now = 0;
  setEngineClock(() => now);
  setEngineTimers(false);
  drawImageStart();
  tick(5);
  const paused = nativeInDrawImageStart();
  nativeInDrawImageEnd(paused);
  drawImageEnd();
  const start = readbackStart();
  tick(5);
  readbackEnd(start);
  assert.equal(paused, false);
  assert.deepEqual(takeEngineTimers(), { readbackMs: 0, drawImageMs: 0, spriteReadMs: 0 });
});
