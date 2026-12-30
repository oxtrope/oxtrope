// The seeded `Math.random` generator: xoshiro128** seeded by SplitMix64 from an
// FNV-1a 64 key. Reference values: the published SplitMix64 and FNV-1a vectors, and a C transcription of the
// reference algorithms (xoshiro128** 1.1, splitmix64.c) for the state, the seeds and the doubles.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fnv1a64, installRandom, next32, seedFrame, setState, splitMix64 } from "../src/node/random.ts";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

void test("FNV-1a 64 and SplitMix64 give their published values", () => {
  assert.equal(fnv1a64(new Uint8Array(0)), 0xcbf29ce484222325n);
  assert.equal(fnv1a64(utf8("a")), 0xaf63dc4c8601ec8cn);
  const sm = splitMix64(1234567n);
  assert.deepEqual([sm(), sm(), sm()], [6457827717110365317n, 3203168211198807973n, 9817491932198370423n]);
});

void test("xoshiro128** from the state [1, 2, 3, 4] gives the reference outputs", () => {
  setState([1, 2, 3, 4]);
  assert.deepEqual(Array.from({ length: 6 }, next32), [11520, 0, 5927040, 70819200, 2031721883, 1637235492]);
});

void test("Math.random: the run seed and per-frame seeds give the reference doubles, in [0, 1)", () => {
  const original = Math.random;
  try {
    installRandom();
    assert.deepEqual([Math.random(), Math.random(), Math.random(), Math.random()],
                     [0.88046420702942529, 0.54484890263513497, 0.60544547557160655, 0.32792588235236397]);
    // Key: id, 0x00, frame, 0x00, pass tag.
    seedFrame("Random", 7, "c");
    assert.deepEqual([Math.random(), Math.random(), Math.random(), Math.random()],
                     [0.04423845150541772, 0.19161479922424351, 0.31739899981383091, 0.69994361645978542]);
    // The id's UTF-8 bytes; the tag of the draw.
    seedFrame("żółw", 12, "d");
    assert.deepEqual([Math.random(), Math.random()], [0.35779152387060975, 0.77755383027983094]);
    // Reseeding repeats the sequence; the doubles stay in [0, 1) with 53 bits.
    seedFrame("Random", 7, "c");
    assert.equal(Math.random(), 0.04423845150541772);
    let min = 1, max = 0, sum = 0;
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      const v = Math.random();
      min = Math.min(min, v);
      max = Math.max(max, v);
      sum += v;
    }
    assert.ok(min >= 0 && max < 1);
    assert.ok(Math.abs(sum / n - 0.5) < 0.01);
  } finally {
    Object.defineProperty(Math, "random", { value: original, writable: true, configurable: true, enumerable: false });
  }
});
