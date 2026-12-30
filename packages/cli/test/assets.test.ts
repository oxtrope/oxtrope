// `ResourceRegistry` end to end on the engine test scene `scenes/assets/`: every asset loads once per render, with
// assets shared across shots, each shot loading them anew through the three.js loaders. Once per render means one read
// or decode per file (the registry's counts) and one GPU upload per image: no shot after the first uploads an image
// again, so the Governor's shot-end release has nothing to release and nothing is decoded again from its file.
// The registry's own rules (budget, shares, keys, LRU): packages/runtime/test/registry.test.ts.
// Runs the built `dist/oxtrope.js`; `HOME` is a temporary directory (the render lock is this file's).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { bin, scenesDir } from "./goldens.ts";

const darwin = { skip: process.platform !== "darwin" };
const scene = join(scenesDir, "assets");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-assets-")));
const home = join(tmp, "home");
mkdirSync(home);
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const still = (dir: string, name: string, extra: NodeJS.ProcessEnv = {}, id = "Shared", frames = "0-31"): string => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extra };
  delete env.NODE_ENV;
  const r = spawnSync(process.execPath, [bin, "still", "index.tsx", id, join(dir, `${name}-{frame}.png`), `--frames=${frames}`, "--log=verbose"], {
    cwd: scene, encoding: "utf8", env, timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stderr;
};

/** The registry's summary line at the end of a render. */
const summary = (stderr: string): number[] => {
  const m = /^oxtrope: asset cache: (\d+) requests, (\d+) hits, (\d+) loads of (\d+) assets, (\d+) reloads; after the 1st shot (\d+) requests, (\d+) hits (?:\([\d.]+%\)|\(no requests\)), (\d+) first loads; held: textures (\d+) of \d+ B, models (\d+) of \d+ B, HDRIs (\d+) B/m.exec(stderr);
  assert.ok(m, stderr);
  return m.slice(1).map(Number);
};

void test("every asset loads once per render: one read or decode per file and one upload per image, across 4 shots that each load them anew", darwin, () => {
  const dir = join(tmp, "shared");
  mkdirSync(dir);
  const stderr = still(dir, "normal");
  // Per shot: 2 textures, the glTF (.gltf, .bin and its texture, the first image again), the clip file and the HDRI:
  // 7 requests. 6 files, each loaded once (the first shot asks for a.png twice); every later request is a hit.
  const [requests, hits, loads, assets, reloads, afterRequests, afterHits, afterFirstLoads, textures, models, hdris] = summary(stderr);
  assert.deepEqual({ requests, hits, loads, assets, reloads }, { requests: 28, hits: 22, loads: 6, assets: 6, reloads: 0 });
  // What the entries pin: per upload key, the decoded size, ×4/3 with mipmaps. a.png (8 × 8): the scene's textures
  // (sRGB, mipmaps) and the glTF's (no flipY, nearest, no mipmaps), 256 · 4/3 + 256; b.png (2 × 1): 8 · 4/3. The files:
  // model.gltf 1221 + model.bin 60 + clips.json 33 bytes; sky.hdr decoded (2 × 1 RGBA half floats, 16 bytes) once for
  // the CPU copy and once for its one upload key, pinned, with no PMREM (drawn as a map only).
  assert.deepEqual({ textures, models, hdris }, { textures: Math.round(256 * 4 / 3 + 256 + 8 * 4 / 3), models: 1314, hdris: 2 * 16 });
  // From the frame that began the 2nd shot.
  assert.deepEqual({ afterRequests, afterHits, afterFirstLoads }, { afterRequests: 21, afterHits: 21, afterFirstLoads: 0 });
  // The shot ends at 8, 16 and 24 keep the images' CPU copies; the later shots' textures share the uploads (one
  // `TextureSource` per file), so no image is uploaded, nor decoded, again.
  const ends = [...stderr.matchAll(/^oxtrope: shot end at frame (\d+): /gm)].map((m) => Number(m[1]));
  assert.deepEqual(ends, [8, 16, 24]);
  assert.doesNotMatch(stderr, /decoded again from its file/);
  // Each load is its own `Texture` over the shared source, with its own parameters: the glTF's texture of a.png has
  // `flipY` false next to the scene's true (two uploads of one source). The HDRI too.
  const shared = [...stderr.matchAll(/^SHARED (.*)$/gm)].map((m) => JSON.parse(String(m[1])) as unknown);
  assert.deepEqual(shared, [0, 1, 2, 3].map((shot) => ({ shot, own: true, a: true, b: true, image: true, flipY: [true, false], gltf: true, sky: true })));
  // a.png's quadrants upright on its quad at frame 0 (flipY true): yellow top left, cyan top right, red bottom left.
  const rgb = spawnSync("ffmpeg", ["-v", "error", "-i", join(dir, "normal-0.png"), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 20 }).stdout;
  const at = (x: number, y: number): [number, number] => [rgb[(y * 64 + x) * 3] ?? 0, rgb[(y * 64 + x) * 3 + 1] ?? 0];
  const [tl, tr, bl] = [at(9, 7), at(17, 7), at(9, 14)];
  // Red and green of each sample.
  assert.ok(tl[0] > 200 && tl[1] > 200, `top left ${String(tl)}`);
  assert.ok(tr[0] < 60 && tr[1] > 200, `top right ${String(tr)}`);
  assert.ok(bl[0] > 200 && bl[1] < 60, `bottom left ${String(bl)}`);
  // The same picture at the same shot-relative time in every shot.
  const png = (name: string, f: number): Buffer => readFileSync(join(dir, `${name}-${String(f)}.png`));
  for (let f = 0; f < 24; f++) assert.ok(png("normal", f).equals(png("normal", f + 8)), `frame ${String(f)} and ${String(f + 8)}`);
  // Forced Soft and Hard Governor levels at every check give the same bytes.
  still(dir, "forced", { OXTROPE_GOVERNOR: "forced" });
  for (let f = 0; f < 32; f++) assert.ok(png("normal", f).equals(png("forced", f)), `forced levels changed frame ${String(f)}`);
});

void test(".image written on a texture over a shared source gives it a fresh source; the shared one, its other textures and later loads keep the file", darwin, () => {
  const dir = join(tmp, "setter");
  mkdirSync(dir);
  const stderr = still(dir, "s", {}, "Setter", "0");
  const line = /^SETTER (.*)$/m.exec(stderr);
  assert.ok(line, stderr);
  // t1 and t2 shared a source; t1 and a clone of t2 were given another image; t2 and a later load t3 kept a.png.
  // The same for two loads of an HDRI: the one written gets a fresh source, the other and a later load keep the file's.
  assert.deepEqual(JSON.parse(String(line[1])), { shared: true, t1: true, copy: true, t2: true, t3: true, hdri: true });
});

void test("two URLs of one file share one read; a corrupt PNG asked for twice fails both times, 2 misses, no entry", darwin, () => {
  const dir = join(tmp, "aliases");
  mkdirSync(dir);
  const stderr = still(dir, "a", {}, "Aliases", "0");
  const line = /^ALIASES (.*)$/m.exec(stderr);
  assert.ok(line, stderr);
  assert.deepEqual(JSON.parse(String(line[1])), { same: true, text: '{"spin":{"frames":8,"turn":0.1}}\n', bad: ["OX_SCENE", "OX_SCENE"] });
  // clips.json under two URLs at once: 2 requests, 1 load, the second joins it (a hit); bad.png twice: 2 misses, each
  // going to onError, nothing loaded or held.
  const [requests, hits, loads, assets, reloads, , , , textures] = summary(stderr);
  assert.deepEqual({ requests, hits, loads, assets, reloads, textures }, { requests: 4, hits: 1, loads: 1, assets: 1, reloads: 0, textures: 0 });
});

void test("an image's canvas form counts in its entry's cost while held, and goes at each shot end and at a Soft release", darwin, () => {
  const dir = join(tmp, "forms");
  mkdirSync(dir);
  const stderr = still(dir, "f", {}, "Forms", "0-35");
  // a.png (8 × 8) drawn on a canvas in each shot: its form goes at the shot end at 32.
  const shotEnds = [...stderr.matchAll(/^oxtrope: shot end at frame (\d+): .*; canvas forms of (\d+) images/gm)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.deepEqual(shotEnds, [[32, 1]]);
  // At the end the second shot's form is held: the entry costs its texture's upload key (256 B · 4/3 with mipmaps, read
  // once the texture is out) and the form's 8 B/px. The second shot's load is a hit, so one entry.
  const [requests, hits, loads, , , , , , textures] = summary(stderr);
  assert.deepEqual({ requests, hits, loads, textures }, { requests: 2, hits: 1, loads: 1, textures: Math.round(256 * 4 / 3 + 64 * 8) });
  // Forced Soft and Hard levels: the check at frame 29, inside shot 0, releases the form drawn in that frame.
  const forced = still(dir, "g", { OXTROPE_GOVERNOR: "forced" }, "Forms", "0-35");
  const at29 = /^oxtrope: Governor at frame 29: hard level; .*; canvas forms of (\d+) images/m.exec(forced);
  assert.ok(at29, forced);
  assert.equal(at29[1], "1");
});

/** The `HDRI` lines of a render: three's GPU texture count logged at each frame's commit, the last line per frame. */
const gpuTextures = (stderr: string): number[] => {
  const byFrame = new Map<number, number>();
  for (const m of stderr.matchAll(/^HDRI (.*)$/gm)) {
    const { frame, textures } = JSON.parse(String(m[1])) as { frame: number; textures: number };
    byFrame.set(frame, textures);
  }
  return [...byFrame.keys()].sort((x, y) => x - y).map((f) => byFrame.get(f) ?? -1);
};

void test("an HDRI loaded anew in 4 shots decodes once, uploads once and builds its PMREM once; pixels as from the scene's own textures", darwin, () => {
  const dir = join(tmp, "hdri");
  mkdirSync(dir);
  const stderr = still(dir, "engine", {}, "Hdri", "0-7");
  // One request per shot, one decode: the 3 later loads are hits; nothing else is loaded.
  const [requests, hits, loads, assets, reloads, afterRequests, afterHits, afterFirstLoads, textures, models, hdris] = summary(stderr);
  assert.deepEqual({ requests, hits, loads, assets, reloads, afterRequests, afterHits, afterFirstLoads },
    { requests: 4, hits: 3, loads: 1, assets: 1, reloads: 0, afterRequests: 3, afterHits: 3, afterFirstLoads: 0 });
  // Pinned: the decoded texture (64 × 32 RGBA half floats, 16384 B) for the CPU copy and its one upload key (the map and
  // the PMREM's source share it: HDRLoader's parameters, no mipmaps), and its one PMREM (three r186's cube-UV target for a
  // 64 px wide equirect: cube size 16, 3 · max(16, 112) × 4 · 16 RGBA half floats, 172032 B); nothing in the budget.
  assert.deepEqual({ textures, models, hdris }, { textures: 0, models: 0, hdris: 2 * 16384 + 336 * 64 * 8 });
  // Each shot's texture is its own object over the first shot's source (own parameters, one upload).
  const env = [...stderr.matchAll(/^ENV (.*)$/gm)].map((m) => JSON.parse(String(m[1])) as unknown);
  assert.deepEqual(env, [0, 1, 2, 3].map((shot) => ({ shot, own: true, source: true })));
  // three's GPU texture count from frame 1 on (after the first shot's first draw): no shot after the first adds an
  // upload or a PMREM.
  const engine = gpuTextures(stderr);
  assert.equal(engine.length, 8, stderr);
  assert.ok((engine[1] ?? 0) > (engine[0] ?? 0), `the first draw uploads: ${String(engine)}`);
  assert.deepEqual(engine.slice(1), Array<number>(7).fill(engine[1] ?? -1), `GPU textures per frame ${String(engine)}`);
  // The reference: textures the scene parses itself, one per shot, each uploaded and given its PMREM again (the probe
  // sees the builds: +2 at each shot's first draw), and the same pixels in every frame.
  const own = gpuTextures(still(dir, "own", {}, "HdriOwn", "0-7"));
  assert.deepEqual(own.slice(1).map((n) => n - (own[1] ?? 0)), [0, 0, 2, 2, 4, 4, 6], `own textures per frame ${String(own)}`);
  const png = (name: string, f: number): Buffer => readFileSync(join(dir, `${name}-${String(f)}.png`));
  for (let f = 0; f < 8; f++) assert.ok(png("engine", f).equals(png("own", f)), `frame ${String(f)} differs from the scene's own textures`);
});

void test("the PMREM is pinned: a project's own PMREMGenerator gets it, its dispose() and the texture's leave it; the texture's dispose() releases only its upload", darwin, () => {
  const dir = join(tmp, "hdri-dispose");
  mkdirSync(dir);
  const stderr = still(dir, "dispose", {}, "HdriDispose", "0-7");
  const lines = (tag: string): unknown[] => [...stderr.matchAll(new RegExp(`^${tag} (.*)$`, "gm"))].map((m) => JSON.parse(String(m[1])) as unknown);
  // Every shot's own generator gets the first shot's PMREM (which the first shot disposed, with its generator), and so
  // does its material from three's renderer (after the first shot disposed its texture).
  assert.deepEqual(lines("PMREM"), [0, 1, 2, 3].map((shot) => ({ shot, own: true })));
  assert.deepEqual(lines("MATERIAL"), [0, 1, 2, 3].map((shot) => ({ shot, pmrem: true })));
  const [requests, hits, loads, , , , , , , , hdris] = summary(stderr);
  assert.deepEqual({ requests, hits, loads, hdris }, { requests: 4, hits: 3, loads: 1, hdris: 2 * 16384 + 336 * 64 * 8 });
  // three's GPU textures: a shot's texture disposed at its unmount frees its upload (three's rule for the last texture
  // of an upload), so the next shot's first draw uploads the held data again (no decode, no PMREM): one less at each
  // shot's first frame, back at its second.
  const counts = gpuTextures(stderr);
  const n = counts[1] ?? -1;
  assert.deepEqual(counts.slice(1), [n, n - 1, n, n - 1, n, n - 1, n], `GPU textures per frame ${String(counts)}`);
  // The pixels of the textures the scene parses itself.
  still(dir, "own", {}, "HdriOwn", "0-7");
  const png = (name: string, f: number): Buffer => readFileSync(join(dir, `${name}-${String(f)}.png`));
  for (let f = 0; f < 8; f++) assert.ok(png("dispose", f).equals(png("own", f)), `frame ${String(f)} differs from the scene's own textures`);
});

void test("data written into the decoded HDRI gives later textures a PMREM of the new data, as the scene's own textures written the same", darwin, () => {
  const dir = join(tmp, "hdri-write");
  mkdirSync(dir);
  const stderr = still(dir, "write", {}, "HdriWrite", "0-7");
  still(dir, "own", {}, "HdriOwnWrite", "0-7");
  const png = (name: string, f: number): Buffer => readFileSync(join(dir, `${name}-${String(f)}.png`));
  for (let f = 0; f < 8; f++) assert.ok(png("write", f).equals(png("own", f)), `frame ${String(f)} differs from the scene's own written textures`);
  // The write shows: shot 1 is not shot 0's picture.
  assert.ok(!png("write", 2).equals(png("write", 0)), "the written data changed nothing");
  // One decode; the PMREM of the first data stays pinned next to the one of the written data, both counted.
  const [requests, hits, loads, , , , , , , , hdris] = summary(stderr);
  assert.deepEqual({ requests, hits, loads, hdris }, { requests: 4, hits: 3, loads: 1, hdris: 2 * 16384 + 2 * 336 * 64 * 8 });
});

void test("one file under two parse options (HDRLoader's half floats and FloatType) is two decodes, two sources", darwin, () => {
  const dir = join(tmp, "hdri-types");
  mkdirSync(dir);
  const stderr = still(dir, "t", {}, "HdriTypes", "0");
  const line = /^TYPES (.*)$/m.exec(stderr);
  assert.ok(line, stderr);
  // HalfFloatType 1016, FloatType 1015.
  assert.deepEqual(JSON.parse(String(line[1])), { types: [1016, 1015], data: ["Uint16Array", "Float32Array"], same: false });
  const [requests, hits, loads, assets] = summary(stderr);
  assert.deepEqual({ requests, hits, loads, assets }, { requests: 2, hits: 0, loads: 2, assets: 2 });
});
