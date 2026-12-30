// Seeded `Math.random`: seeded by `installRuntime` for module evaluation and the rest of the run before frame 0, again
// per (composition, frame) at the start of every pass of the scene and before the stages are drawn, so the drawn pass's
// values and the draws of the stages are a function of the frame's data, whatever order frames are made in and however
// many settling passes they take.
//
// Generator (Oxtrope's choice): xoshiro128** 1.1 (Blackman and Vigna), 128-bit state, 32-bit outputs; a double is two
// outputs, 27 + 26 bits, k / 2^53 in [0, 1). Seed: FNV-1a 64 of a key, expanded to the state by two SplitMix64 outputs
// (low word first). Key: empty for the run seed; for a frame the composition id in UTF-8, 0x00, the frame index in
// decimal, 0x00 and the pass tag (`c` a pass, `r` its animation frame callbacks, `d` drawing the stages); injective:
// the frame and the tag hold no 0x00, so the last two 0x00 bytes split the key.

const MASK64 = (1n << 64n) - 1n;
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

/** FNV-1a 64 of `bytes`. */
export function fnv1a64(bytes: Uint8Array): bigint {
  let h = FNV_OFFSET;
  for (const b of bytes) h = ((h ^ BigInt(b)) * FNV_PRIME) & MASK64;
  return h;
}

/** SplitMix64 from `seed`: each call advances it and returns the next 64-bit output. */
export function splitMix64(seed: bigint): () => bigint {
  let x = seed & MASK64;
  return () => {
    x = (x + 0x9e3779b97f4a7c15n) & MASK64;
    let z = x;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
    return z ^ (z >> 31n);
  };
}

/** The xoshiro128** state: four 32-bit words. */
const s = new Uint32Array(4);

/** The next 32-bit output of xoshiro128** (as an unsigned number). */
export function next32(): number {
  let s0 = s[0] as number, s1 = s[1] as number, s2 = s[2] as number, s3 = s[3] as number;
  const x = Math.imul(s1, 5);
  const result = Math.imul((x << 7) | (x >>> 25), 9) >>> 0;
  const t = s1 << 9;
  s2 ^= s0;
  s3 ^= s1;
  s1 ^= s2;
  s0 ^= s3;
  s2 ^= t;
  s3 = (s3 << 11) | (s3 >>> 21);
  s[0] = s0;
  s[1] = s1;
  s[2] = s2;
  s[3] = s3;
  return result;
}

/** Sets the state words directly (tests: the reference vectors of xoshiro128**). */
export function setState(words: readonly [number, number, number, number]): void {
  s.set(words);
}

/** How often `Math.random` was called so far: a frontend tells from it whether a pass drew. */
let draws = 0;
export const randomDraws = (): number => draws;

/** A double in [0, 1) from two outputs: the top 27 bits of the first, the top 26 of the second, over 2^53. */
function random(): number {
  draws++;
  const a = next32() >>> 5, b = next32() >>> 6;
  return (a * 67108864 + b) / 9007199254740992;
}

/** Seeds the state from `seed` by two SplitMix64 outputs, low word first. */
export function seedState(seed: bigint): void {
  const sm = splitMix64(seed);
  const a = sm(), b = sm();
  s[0] = Number(a & 0xffffffffn);
  s[1] = Number(a >> 32n);
  s[2] = Number(b & 0xffffffffn);
  s[3] = Number(b >> 32n);
  // The all-zero state never leaves zero; SplitMix64 makes it from no 64-bit seed known, but keep the generator live.
  if ((s[0] | s[1] | s[2] | s[3]) === 0) s[0] = 1;
}

const utf8 = new TextEncoder();

/**
 * The kind of pass a frame seed is for: `c` every pass of the scene, `r` the `requestAnimationFrame` callbacks of every
 * settling pass, `d` drawing the stages.
 */
export type PassTag = "c" | "r" | "d";

/** The seed key of a frame's pass: UTF-8 id, 0x00, decimal frame, 0x00, tag. */
function frameKey(compositionId: string, frame: number, tag: PassTag): Uint8Array {
  const id = utf8.encode(compositionId);
  const rest = utf8.encode(`${String(frame)}\0${tag}`);
  const key = new Uint8Array(id.length + 1 + rest.length);
  key.set(id, 0);
  key.set(rest, id.length + 1);
  return key;
}

/** Driver: reseeds `Math.random` for a pass `tag` of the frame `frame` of composition `compositionId`. */
export function seedFrame(compositionId: string, frame: number, tag: PassTag): void {
  seedState(fnv1a64(frameKey(compositionId, frame, tag)));
}

/** Host only (`installRuntime`): `Math.random` = the seeded generator, seeded with the run seed (empty key). */
export function installRandom(): void {
  seedState(fnv1a64(new Uint8Array(0)));
  Object.defineProperty(Math, "random", { value: random, writable: true, configurable: true, enumerable: false });
}
