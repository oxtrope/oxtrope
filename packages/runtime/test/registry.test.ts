// `ResourceRegistry`: the budget of the CPU asset cache and its shares, the `(canonical_path, mtime_ns, size)` key, hits
// and loads, LRU eviction (textures only after their shot is detached, models plain LRU, HDRIs pinned) and the counts
// after the 1st shot. End to end (every asset loads once per render through the three loaders, assets shared across
// shots): packages/cli/test/assets.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASSET_SHARES, ResourceRegistry, assetCacheBytes, assetCategory, assetKey, keyIdOf } from "../src/node/registry.ts";

const GIB = 2 ** 30;

void test("the CPU asset cache is clamp(0.08·RAM, 1, 8 GB), GB = GiB; its shares 40% textures, 60% models", () => {
  assert.equal(assetCacheBytes(16 * GIB), 0.08 * 16 * GIB);
  assert.equal(assetCacheBytes(64 * GIB), 0.08 * 64 * GIB);
  assert.equal(assetCacheBytes(8 * GIB), GIB);
  assert.equal(assetCacheBytes(128 * GIB), 8 * GIB);
  assert.deepEqual(ASSET_SHARES, { texture: 0.4, model: 0.6 });
  const r = new ResourceRegistry(1000);
  assert.deepEqual(r.shares, { texture: 400, model: 600 });
});

void test("the key is (canonical_path, mtime_ns, size); a link is its target, a changed file a new key", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ox-registry-")));
  try {
    const file = join(dir, "a.png");
    writeFileSync(file, "abc");
    symlinkSync(file, join(dir, "link.png"));
    const k = assetKey(file);
    assert.ok(k !== null);
    assert.equal(k.path, file);
    assert.equal(k.size, 3);
    assert.equal(typeof k.mtimeNs, "bigint");
    assert.deepEqual(assetKey(join(dir, "link.png")), k);
    utimesSync(file, new Date(2020, 0, 1), new Date(2020, 0, 1));
    const touched = assetKey(file);
    assert.ok(touched !== null && touched.id !== k.id, "a new mtime is a new key");
    writeFileSync(file, "abcd");
    utimesSync(file, new Date(2020, 0, 1), new Date(2020, 0, 1));
    const grown = assetKey(file);
    assert.ok(grown !== null && grown.id !== touched.id, "a new size is a new key");
    // An HDRI's key has no size.
    assert.equal(keyIdOf(grown, "hdri"), keyIdOf(touched, "hdri"));
    assert.equal(keyIdOf(grown, "model"), grown.id);
    // Nothing to cache: a missing file and a directory (the reader reports them).
    assert.equal(assetKey(join(dir, "missing.png")), null);
    assert.equal(assetKey(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("the category of a file: an HDRI by its extension (held decoded), any other file a model", () => {
  assert.equal(assetCategory("/lib/sky/hdri.hdr"), "hdri");
  assert.equal(assetCategory("/lib/sky/HDRI.HDR"), "hdri");
  assert.equal(assetCategory("/lib/sky/studio.exr"), "hdri");
  assert.equal(assetCategory("/lib/models/a/model.glb"), "model");
  assert.equal(assetCategory("/lib/models/a/clips.json"), "model");
});

void test("a key loads once; later requests are hits; a load of a key loaded before is a reload", () => {
  const r = new ResourceRegistry(1000);
  assert.equal(r.request("texture", "a"), undefined);
  r.put("texture", "a", "A", 10);
  assert.equal(r.request("texture", "a"), "A");
  assert.equal(r.request("texture", "a"), "A");
  // A request that joins a load in flight is served by it: a hit.
  assert.equal(r.request("model", "m"), undefined);
  assert.equal(r.request("model", "m"), undefined);
  r.joined();
  r.put("model", "m", "M", 5);
  const s = r.stats();
  assert.deepEqual([s.requests, s.hits, s.loads, s.assets, s.reloads], [5, 3, 2, 2, 0]);
  assert.deepEqual(s.held, { texture: 10, model: 5, hdri: 0 });
  // The same file read as bytes is an entry of its own: the image stays.
  assert.equal(r.request("model", "a"), undefined);
  r.put("model", "a", "bytes", 3);
  assert.deepEqual([r.request("texture", "a"), r.request("model", "a")], ["A", "bytes"]);
});

void test("textures leave LRU only after their shot is detached; the CPU pixels of an evicted one are released", () => {
  const evicted: unknown[] = [];
  // Texture share 100 bytes.
  const r = new ResourceRegistry(250, (_category, value) => {
    evicted.push(value);
  });
  r.put("texture", "a", "A", 60);
  r.put("texture", "b", "B", 60);
  // Over the share, but both belong to the shot being drawn.
  assert.deepEqual(evicted, []);
  r.frameDone();
  // Frame 1 starts the next shot and uses b again.
  assert.equal(r.request("texture", "b"), "B");
  r.frameDone();
  r.shotEnd();
  // a is detached and the least recently used; b is in the new shot.
  assert.deepEqual(evicted, ["A"]);
  assert.equal(r.request("texture", "a"), undefined);
  r.put("texture", "a", "A2", 60);
  assert.equal(r.stats().reloads, 1);
  // a is back in the current shot: nothing goes until the next shot end, where both are detached and b, the least
  // recently used, goes.
  assert.deepEqual(evicted, ["A"]);
  r.frameDone();
  r.frameDone();
  r.shotEnd();
  assert.deepEqual(evicted, ["A", "B"]);
  assert.deepEqual(r.stats().held, { texture: 60, model: 0, hdri: 0 });
});

void test("models are plain LRU; the entry just used stays even alone over the share; HDRIs are pinned outside the budget", () => {
  const evicted: unknown[] = [];
  // Model share 60 bytes.
  const r = new ResourceRegistry(100, (_category, value) => {
    evicted.push(value);
  });
  r.put("model", "x", "X", 30);
  r.put("model", "y", "Y", 30);
  assert.equal(r.request("model", "x"), "X");
  r.put("model", "z", "Z", 30);
  // y is the least recently used.
  assert.deepEqual(evicted, ["Y"]);
  r.put("model", "big", "BIG", 500);
  assert.deepEqual(evicted, ["Y", "X", "Z"]);
  assert.equal(r.request("model", "big"), "BIG");
  r.put("hdri", "sky", "SKY", 10_000);
  r.frameDone();
  r.shotEnd();
  assert.equal(r.request("hdri", "sky"), "SKY");
  assert.deepEqual(r.stats().held, { texture: 0, model: 500, hdri: 10_000 });
});

void test("an HDRI file edited in a long-lived process: the older mtime's entries leave, released, when a newer one loads", () => {
  const evicted: unknown[] = [];
  const released: string[] = [];
  const r = new ResourceRegistry(1000, (_category, value) => evicted.push(value));
  const file = (mtimeNs: bigint) => ({ path: "/lib/sky.hdr", mtimeNs });
  const put = (id: string, value: string, mtimeNs: bigint, path = "/lib/sky.hdr"): void => {
    r.put("hdri", id, value, 10, { file: { ...file(mtimeNs), path }, release: () => released.push(value) });
  };
  put("v1-half", "V1H", 1n);
  put("v1-float", "V1F", 1n);
  put("other", "OTHER", 1n, "/lib/studio.hdr");
  // The same file and mtime with other parse options stays; so does another file.
  assert.deepEqual({ evicted, released }, { evicted: [], released: [] });
  put("v2-half", "V2H", 2n);
  assert.deepEqual({ evicted, released }, { evicted: ["V1H", "V1F"], released: ["V1H", "V1F"] });
  assert.equal(r.request("hdri", "v1-half"), undefined);
  assert.equal(r.request("hdri", "other"), "OTHER");
  // An older mtime arriving later (a load begun before the edit) replaces nothing newer.
  put("v1-again", "V1A", 1n);
  assert.deepEqual(evicted, ["V1H", "V1F"]);
  assert.equal(r.request("hdri", "v2-half"), "V2H");
  assert.deepEqual(r.stats().held, { texture: 0, model: 0, hdri: 30 });
});

void test("the hit counts after the 1st shot start with the frame that began the 2nd shot", () => {
  const r = new ResourceRegistry(1000);
  // Frame 0 (shot 1): two loads.
  r.request("texture", "a");
  r.put("texture", "a", "A", 1);
  r.request("model", "m");
  r.put("model", "m", "M", 1);
  r.frameDone();
  // Frame 1 begins shot 2 (its stage mounts in the frame's settle, the shot end comes after its packet): a hit, a load.
  r.request("texture", "a");
  r.request("texture", "b");
  r.put("texture", "b", "B", 1);
  r.frameDone();
  r.shotEnd();
  // Frame 2: two hits.
  r.request("texture", "b");
  r.request("model", "m");
  r.frameDone();
  r.shotEnd();
  const s = r.stats();
  assert.deepEqual([s.requests, s.hits, s.loads], [6, 3, 3]);
  // b, first loaded in the frame that began shot 2, is a first load there, not a cache failure.
  assert.deepEqual(s.afterFirstShot, { requests: 4, hits: 3, firstLoads: 1 });
  // Without a shot end there is no "after".
  assert.deepEqual(new ResourceRegistry(10).stats().afterFirstShot, { requests: 0, hits: 0, firstLoads: 0 });
});

void test("a cost may grow (an image's upload keys): read at each trim and in stats; onFrame runs before the trim", () => {
  const evicted: unknown[] = [];
  const order: string[] = [];
  // Texture share 100 bytes.
  const r = new ResourceRegistry(250, (_category, value) => {
    evicted.push(value);
    order.push("evict");
  });
  let keys = 1;
  r.onFrame((shotEnd) => {
    order.push(shotEnd ? "shot" : "frame");
    keys = 3;
  });
  r.put("texture", "a", "A", () => 40 * keys);
  r.put("texture", "b", "B", 10);
  assert.deepEqual(r.stats().held.texture, 50);
  r.frameDone();
  assert.deepEqual(r.stats().held.texture, 130);
  r.frameDone();
  r.request("texture", "b");
  r.shotEnd();
  // a now pins 120 bytes, over the share, and is detached: it goes.
  assert.deepEqual(evicted, ["A"]);
  assert.deepEqual(order, ["frame", "frame", "shot", "evict"]);
});
