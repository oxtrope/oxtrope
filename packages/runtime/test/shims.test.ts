// The shims without GPU (globals, `BareImage`, `URL.createObjectURL`, `FileReader`, the three
// `ImageLoader`/`FileLoader` patches, `fetch` of `asset://` and `blob:`), on the engine test scene `scenes/shims/`.
// Every render runs in a fresh process.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { CASES, expected, FILL, pixels, SOURCES, type Case } from "./chrome2d/cases.ts";
import { encodePng } from "./chrome2d/png.ts";
import { ASSET_URL_VECTORS } from "./fixtures/asset-url-vectors.ts";
import { DATA_URL_IMAGES } from "../../2d/test/data/data-url-images.ts";
import { processDataUrl } from "../../2d/src/data-url.ts";
import { fakeLauncher } from "./fixtures/launcher.ts";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "scenes/shims/index.tsx");
const fixture = join(here, "fixtures/render-scene.ts");
const testdata = join(here, "../../../crates/oxtrope-assets/testdata");
const repoNodeModules = realpathSync(join(here, "../../../node_modules"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "ox-shims-")));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

const write = (file: string, data: string | Uint8Array): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
};

// The launcher tree re-exports the workspace's src/ (./fixtures/launcher.ts); the project has the runtime peers.
const launcher = fakeLauncher(join(root, "launcher"));
const project = join(root, "project");
mkdirSync(join(project, "node_modules/@react-three"), { recursive: true });
for (const name of ["react", "three", "@react-three/fiber"]) symlinkSync(join(repoNodeModules, name), join(project, "node_modules", name));

/** A binary glTF with one triangle whose material's base colour texture is an embedded PNG (a bufferView). */
const glb = (png: Uint8Array): Uint8Array => {
  const pad4 = (n: number): number => (n + 3) & ~3;
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const posOffset = pad4(png.length);
  const bin = new Uint8Array(pad4(posOffset + positions.byteLength));
  bin.set(png, 0);
  bin.set(new Uint8Array(positions.buffer), posOffset);
  const json = JSON.stringify({
    asset: { version: "2.0" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    accessors: [{ bufferView: 1, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: png.length },
                  { buffer: 0, byteOffset: posOffset, byteLength: positions.byteLength }],
    buffers: [{ byteLength: bin.length }],
    images: [{ bufferView: 0, mimeType: "image/png" }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  });
  const jsonBytes = Buffer.from(json.padEnd(pad4(json.length), " "));
  const out = Buffer.alloc(12 + 8 + jsonBytes.length + 8 + bin.length);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(jsonBytes.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonBytes.copy(out, 20);
  const binAt = 20 + jsonBytes.length;
  out.writeUInt32LE(bin.length, binAt);
  out.writeUInt32LE(0x004e4942, binAt + 4);
  out.set(bin, binAt + 8);
  return out;
};

/** The public dir: test images (crates/oxtrope-assets/testdata), data files and a model. */
const library = join(root, "library");
for (const name of ["rgba.png", "rgb.png", "sky.hdr"]) {
  mkdirSync(join(library, "tex"), { recursive: true });
  copyFileSync(join(testdata, name), join(library, "tex", name));
}
copyFileSync(join(testdata, "gray.png"), join(library, "tex/a b.png"));
write(join(library, "tex/bad.png"), "not an image");
write(join(library, "data/a.json"), '{ "a": 1 }');
write(join(library, "data/notes.txt"), "notes");
write(join(library, "models/box.glb"), glb(readFileSync(join(testdata, "rgba.png"))));
for (const name of ["flat.jpg", "lossy.webp", "one.gif"]) copyFileSync(join(testdata, name), join(library, "tex", name));

/** A `.gltf` with one triangle whose buffer and base colour image are `data:` URLs. */
const gltfWithDataUrls = (png: Uint8Array): string => {
  const positions = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
  return JSON.stringify({
    asset: { version: "2.0" },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.length }],
    buffers: [{ byteLength: positions.length, uri: `data:application/octet-stream;base64,${positions.toString("base64")}` }],
    images: [{ uri: `data:image/png;base64,${Buffer.from(png).toString("base64")}` }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  });
};
write(join(library, "models/embedded.gltf"), gltfWithDataUrls(readFileSync(join(testdata, "rgba.png"))));

interface Result {
  status: number | null;
  error?: { code?: unknown; message?: unknown };
  log?: Record<string, unknown>[];
  stderr: string;
}

/** The composition's log; the scene's first entry is `{ evalNow }` from the entry's evaluation. */
const spawnRun = (id: string, extra: Record<string, unknown>): Result => {
  const args = { projectDir: project, launcherDir: launcher, entry, id, publicDir: library, ...extra };
  // The drawImage cases log every pixel: more than spawnSync's default 1 MiB of stdout.
  const r = spawnSync(process.execPath, ["--enable-source-maps", fixture, JSON.stringify(args)],
                      { encoding: "utf8", timeout: 60_000, maxBuffer: 64 << 20 });
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  if (line === "") throw new Error(`no output (status ${String(r.status)}): ${r.stderr}`);
  return { ...(JSON.parse(line) as Omit<Result, "status" | "stderr">), status: r.status, stderr: r.stderr };
};

/** The composition's log; the scene's first entry is `{ evalNow }` from the entry's evaluation. */
const runAll = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown>[] => {
  const result = spawnRun(id, extra);
  assert.equal(result.error, undefined, `${JSON.stringify(result.error)}\n${result.stderr}`);
  assert.equal(result.status, 0);
  return result.log ?? [];
};

const run = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown>[] => runAll(id, extra).slice(1);

const RGBA = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 128];
const GRAY = [0, 0, 0, 255, 200, 200, 200, 255];
const RGB = [10, 20, 30, 255, 40, 50, 60, 255];
const image = (src: string, width: number, height: number, pixels: number[]): Record<string, unknown> => ({
  isImage: true, width, height, naturalWidth: width, naturalHeight: height, src, complete: true, events: "undefined", pixels,
});

const withoutSrc = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== "src"));

void test("globals: window = self = globalThis, DPR 1, no-op matchMedia/ResizeObserver, performance.now() = virtualNowMs", () => {
  const log = runAll("Globals");
  assert.equal(log[0]?.evalNow, 0);
  const frames = log.slice(1);
  assert.deepEqual(frames.map((e) => e.frame), [0, 1, 2]);
  // virtualNowMs = frameIndex / fps * 1000; the global Date stays real.
  assert.deepEqual(frames.map((e) => e.now), [0, 1000 / 30, 2000 / 30]);
  assert.deepEqual(frames[0], {
    frame: 0, now: 0, dateIsReal: true, window: true, self: true, dpr: 1,
    media: { matches: false, media: "(min-width: 1px)" },
    // A queue drained inside the frame (driver.test.ts).
    raf: "function", caf: "function",
    // three's probes are behind `typeof`: GLTFLoader picks TextureLoader.
    createImageBitmap: "undefined", OffscreenCanvas: "undefined", ImageBitmap: "undefined",
    HTMLImageElement: "function", FileReader: "function",
    // `Image` is `BareImage` (= HTMLImageElement); Oxtrope's own ProgressEvent for FileReader; no Worker.
    Image: true, ProgressEvent: "function", Worker: "undefined",
  });
});

void test("a scene that imports only three/webgpu gets the patched loaders (three.core.js holds their classes)", () => {
  const image = { width: 2, height: 2, pixel: RGBA.slice(0, 4) };
  assert.deepEqual(runAll("WebGpuOnly", { entry: join(here, "scenes/shims/webgpu-only.tsx") }), [
    { what: "texture", value: image }, { what: "image", value: image }, { what: "file", value: "notes" },
  ]);
});

void test("new Image() is OX_USAGE naming ImageLoader/TextureLoader and loadAsync", () => {
  const [entry] = run("NewImage");
  assert.equal(entry?.thrown, true);
  assert.equal(entry.code, "OX_USAGE");
  assert.equal(entry.exit, 2);
  for (const name of [/ImageLoader/, /TextureLoader/, /loadAsync/]) assert.match(String(entry.message), name);
});

/** A FileReader event as the scene logs it: a ProgressEvent that does not bubble and cannot be cancelled. */
const ev = (type: string, state: number, loaded: number, total: number): Record<string, unknown> => ({
  type, state, progress: true, loaded, total, computable: true, bubbles: false, cancelable: false,
});
const readOf = (events: Record<string, unknown>[], result: unknown, error: unknown = null): Record<string, unknown> => ({
  events, syncEvents: 0, state: 2, result, error,
});
const loaded = (n: number): Record<string, unknown>[] =>
  [ev("loadstart", 1, 0, n), ...(n > 0 ? [ev("progress", 1, n, n)] : []), ev("load", 2, n, n), ev("loadend", 2, n, n)];

void test("FileReader per the File API: events as tasks, abort, the four reads, text decoding, InvalidStateError", () => {
  const [entry] = run("ReaderSpec");
  assert.ok(entry);
  const r = entry;
  // Handlers set right after the call still see loadstart: it is queued as a task, after the first chunk.
  assert.deepEqual(r.arrayBuffer, readOf(loaded(2), { bytes: [104, 105] }));
  assert.deepEqual(r.binaryString, readOf(loaded(4), "\u0000\u0080\u00ffA"));
  // An empty blob: loadstart, load, loadend; no chunk, no progress.
  assert.deepEqual(r.empty, readOf(loaded(0), { bytes: [] }));
  const big = r.big as { types: string[]; progressCount: number; growing: boolean; last: number; size: number };
  assert.deepEqual(big.types, ["loadstart", "progress", "load", "loadend"]);
  assert.ok(big.progressCount >= 2, `${String(big.progressCount)} progress events`);
  assert.equal(big.growing, true);
  assert.equal(big.last, 300_000);
  assert.equal(big.size, 300_000);
  assert.deepEqual(r.dataUrl, ["data:text/plain;base64,aGk=", "data:;base64,aGk=", "data:;base64,"]);
  assert.deepEqual(r.text, [
    "\u0160", "\u008a", "\u0160", "zł", "zł", "zł", "zł", "a", "a", "a", "\ufffd", "\ufffd", "", "\u6261", "\u0160",
  ]);
  assert.deepEqual(r.concurrent, { domException: true, name: "InvalidStateError" });
  assert.deepEqual(r.concurrentRead, readOf(loaded(2), "hi"));
  // abort() right after the call: abort and loadend synchronously, then no task of the read runs.
  assert.deepEqual(r.abortAtOnce, { ...readOf([], null), seenSync: ["abort", "loadend"] });
  // abort() from loadstart: the queued progress/load are removed.
  assert.deepEqual(r.abortInLoadstart, readOf([ev("loadstart", 1, 0, 2), ev("abort", 2, 2, 2), ev("loadend", 2, 2, 2)], null));
  assert.deepEqual(r.abortIdle, { emptyState: 0, idleEvents: 0, doneState: 2, doneResult: null });
  // A read started from load: the first read's loadend is not fired.
  assert.deepEqual(r.chained, ["loadstart 1", "progress 1", "load 1", "loadstart 2", "progress 2", "load 2", "loadend 2"]);
  assert.deepEqual(r.order, ["listener-1", "handler-replaced", "listener-2"]);
  // A failing stream: no loadstart (no chunk), error with the stream's reason, loadend.
  assert.deepEqual(r.failed, readOf([ev("error", 2, 0, 1), ev("loadend", 2, 0, 1)], null, { name: "RangeError", message: "broken stream" }));
  assert.deepEqual(r.misc, {
    notBlob: true, constants: [0, 1, 2, 0, 1, 2], initial: [0, null, null],
    progressEvent: {
      plain: ["x", 3, 5, true, false, false, true],
      none: [0, 0, false, false, false],
      converted: [7, 3, true, true, false],
      wrapped: [0, 2 ** 64 - 1, false, false, false],
    },
  });
});

void test("Math.random: seeded for module evaluation and per (composition, frame) at the commit; seek = sequential, run = run", () => {
  type Entry = { frame: number; render: number[]; effect: number[]; uuid: string };
  // three's uuids come from crypto: random in every run, so out of the comparisons
  const withoutUuid = (entries: Record<string, unknown>[]): Record<string, unknown>[] =>
    entries.map((e) => Object.fromEntries(Object.entries(e).filter(([key]) => key !== "uuid")));
  const withUuids = runAll("Random");
  const sequential = withoutUuid(withUuids);
  const evalRandom = sequential[0]?.evalRandom as number[];
  const frames = withUuids.slice(1) as unknown as Entry[];
  const drawn = sequential.slice(1);
  assert.deepEqual(frames.map((e) => e.frame), [0, 1, 2, 3, 4, 5]);
  // Module evaluation sees the run seed: the same draws in every process and for every composition (no id yet).
  assert.equal(evalRandom.length, 3);
  assert.ok(evalRandom.every((v) => v >= 0 && v < 1));
  // Another process, frames after a jump and out of order: each frame equals the sequential one.
  const seek = withoutUuid(runAll("Random", { frames: { list: [4, 1, 5] } }));
  assert.deepEqual(seek[0]?.evalRandom, evalRandom);
  assert.deepEqual(seek.slice(1), [drawn[4], drawn[1], drawn[5]]);
  // The same run twice: the same values (a frame is a function of its data).
  assert.deepEqual(withoutUuid(runAll("Random")), sequential);
  // Frames differ from each other and from module evaluation; the composition id is part of the seed.
  const draws = new Set(frames.flatMap((e) => [...e.render, ...e.effect]).concat(evalRandom));
  assert.equal(draws.size, frames.length * 5 + 3);
  const other = runAll("RandomOther");
  assert.deepEqual(other[0]?.evalRandom, evalRandom);
  assert.notDeepEqual((other[1] as unknown as Entry).render, frames[0]?.render);
  // three's `MathUtils.generateUUID` (crypto): a version 4 UUID, one per frame, and it draws no `Math.random`
  // (the effect's draws above are the seeded ones).
  for (const e of frames) assert.match(e.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(frames.map((e) => e.uuid)).size, frames.length);
});

void test("TextureLoader: asset:// through the resolver and the decoder into a BareImage; loads are runtime promises", () => {
  const [entry] = run("Textures");
  assert.ok(entry);
  assert.deepEqual(entry.images, [image("asset://tex/rgba.png", 2, 2, RGBA), image("asset://tex/a%20b.png", 2, 1, GRAY)]);
  assert.deepEqual(entry.keys, ["asset://tex/rgba.png", "asset://tex/a%20b.png"]);
  // Texture defaults; no `src` setter.
  assert.equal(entry.flipY, true);
  assert.equal(entry.readOnly, true);
  assert.deepEqual(entry.withPath, image("asset://tex/rgb.png", 2, 1, RGB));
  // Missing file and not an image OX_SCENE, an unsupported address (no network) OX_SCENE,
  // a path outside the library OX_SCENE.
  assert.deepEqual(entry.errors, ["OX_SCENE", "OX_SCENE", "OX_SCENE", "OX_SCENE"]);
  // The manager's itemStart/itemEnd/itemError are kept.
  const events = entry.events as string[];
  for (const e of ["start asset://tex/rgba.png", "progress asset://tex/rgba.png", "progress asset://tex/a%20b.png",
                   "load", "error asset://tex/missing.png", "error https://example.com/x.png"]) {
    assert.ok(events.includes(e), `${e} in ${JSON.stringify(events)}`);
  }
});

void test("FileLoader: response types over read_asset, one read for duplicate loads, THREE.Cache kept", () => {
  const cachedFile = join(library, "data/cached.txt");
  write(cachedFile, "cached");
  const fifo = join(library, "data/pipe.txt");
  rmSync(fifo, { force: true });
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const [entry] = run("Files", { props: { cachedFile, fifo }, readyTimeout: 10 });
  assert.deepEqual(entry, {
    json: { a: 1 }, text: "notes", buffer: [true, "notes"], blob: [true, "text/plain", "notes"],
    missing: "OX_SCENE", http: "OX_SCENE",
    // One read of a FIFO written once: a second read would never end.
    twice: ["piped", "piped"],
    // The second load comes from THREE.Cache (the file was removed after the first), tracked until its callback.
    cached: ["cached", "cached"], hitTracked: true,
  });
});

void test("GLTFLoader: an embedded texture goes through URL.createObjectURL (blob:) into a BareImage", () => {
  const [entry] = run("Gltf");
  assert.deepEqual(entry, { image: { ...withoutSrc(image("", 2, 2, RGBA)), blob: true } });
});

void test("the shared data: URL image list through TextureLoader, FileLoader and fetch", () => {
  const files = [...new Set(DATA_URL_IMAGES.flatMap((v) => (v.image === "ok" && v.file !== null ? [v.file] : [])))];
  const [entry] = run("DataUrls", { props: { urls: DATA_URL_IMAGES.map((v) => v.url), refs: files.map((f) => `asset://tex/${f}`) } });
  const log = entry as {
    images: ({ pixels: number[]; size: number[] } | { code: string })[];
    files: ({ bytes: number[] } | { code: string })[];
    fetched: Record<string, unknown>[];
    refs: { pixels: number[]; size: number[] }[];
    schemeFetch: unknown[];
  };
  // Fetch's "data" scheme fetch: Range ignored (a bad one too), any method gets the body, HEAD a null one.
  const hello = { status: 200, contentType: "text/plain", nullBody: false, text: "hello" };
  assert.deepEqual(log.schemeFetch, [hello, hello, hello, { ...hello, nullBody: true, text: "" }]);
  const imageCode = { 1: "OX_SCENE", 2: "OX_USAGE" } as const;
  DATA_URL_IMAGES.forEach((v, i) => {
    const label = `${String(i)}: ${v.url.slice(0, 60)}`;
    // An image consumer: the file's pixels, an SVG image rasterized at its own size, a decoder refusal (code 1 or 2),
    // or the processor's refusal (code 1).
    const svg = (w: number, h: number, rgba: readonly number[]) => ({
      pixels: Array.from({ length: w * h }, () => rgba).flat(), size: [w, h],
    });
    const want = v.image === "ok" ? log.refs[files.indexOf(v.file ?? "")]
      : v.image === "svg" ? svg(...(v.svgPixels ?? [0, 0, []]))
      : { code: imageCode[v.image] };
    assert.deepEqual(log.images[i], want, `TextureLoader ${label}`);
    // A bytes consumer: only a processor failure refuses.
    assert.deepEqual(log.files[i], v.bytes === null ? { code: "OX_SCENE" } : { bytes: [...v.bytes] }, `FileLoader ${label}`);
    const processed = processDataUrl(v.url);
    const href = new URL(v.url).href.split("#")[0];
    assert.deepEqual(log.fetched[i], v.bytes === null || !processed.ok ? { exit: 1, typeError: true } : {
      bytes: [...v.bytes], contentType: processed.mimeType, length: null, status: 200, url: href,
    }, `fetch ${label}`);
  });
});

void test("GLTFLoader loads a .gltf whose buffer and image are embedded data: URLs", () => {
  const [entry] = run("GltfData");
  assert.deepEqual(entry, { image: withoutSrc(image("", 2, 2, RGBA)), dataSrc: true, vertices: 3 });
});

void test("HDRLoader: the .hdr bytes through FileLoader", () => {
  // HalfFloatType (1016): HDRLoader's default.
  assert.deepEqual(run("Hdr"), [{ hdr: { width: 2, height: 1, type: 1016 } }]);
});

void test("URL.createObjectURL gives blob: URLs; FileReader over Blob", () => {
  const [entry] = run("Blobs");
  assert.deepEqual(entry, {
    blobUrl: true,
    arrayBuffer: [["load", "loadend"], 2, [104, 105]],
    dataUrl: [["load", "loadend"], 2, "data:text/plain;base64,aGk="],
  });
});

void test("fetch: the shared asset:// vector list (the same list runs through the packet in still.test.ts)", () => {
  const quadFile = join(here, "../../cli/test/scenes/still/public/img/quad.png");
  const quad = readFileSync(quadFile);
  write(join(library, "img/quad.png"), quad);
  const locked = join(library, "img/locked.png");
  write(locked, quad);
  chmodSync(locked, 0o000);
  const asRoot = process.getuid?.() === 0;
  let entry: Record<string, unknown> | undefined;
  try {
    [entry] = run("FetchVectors", { props: { urls: ASSET_URL_VECTORS.map((v) => v.url) } });
  } finally {
    rmSync(locked, { force: true });
  }
  const got = (entry?.results as ({ bytes: number[] } | { exit: number; typeError: boolean })[]).map((r) =>
    "bytes" in r ? (Buffer.from(r.bytes).equals(quad) ? "quad" : "other bytes") : r.typeError ? r.exit : "not a TypeError");
  assert.deepEqual(got, ASSET_URL_VECTORS.map((v) => (v.expect === 4 && asRoot ? "quad" : v.expect)));
});

/** A `206 Partial Content` response as the scene logs it (headers sorted by name, as `Headers` iterates). */
const partial = (text: string, length: number, range: string, typed: boolean): Record<string, unknown> => ({
  status: 206, statusText: "Partial Content", text,
  headers: [["content-length", String(length)], ["content-range", range], ...(typed ? [["content-type", "text/plain"]] : [])],
});

void test("fetch: asset:// and blob: per Fetch; refusals are rejected TypeErrors with an OX code; init.signal", () => {
  // A file the process cannot read: a real I/O error stays OX_IO (exit code 4); root reads it anyway.
  const locked = join(library, "data/locked.txt");
  write(locked, "locked");
  chmodSync(locked, 0o000);
  const root = process.getuid?.() === 0;
  const [entry] = run("Fetch");
  rmSync(locked, { force: true });
  const scene = { typeError: true, code: "OX_SCENE", exit: 1 };
  const usage = { typeError: true, code: "OX_USAGE", exit: 2 };
  // A fetch without Suspense holds the render until it settles: the read waits 300 ms for a writer.
  const fifo = join(library, "data/late.fifo");
  rmSync(fifo, { force: true });
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  assert.deepEqual(run("FetchHeld", { props: { fifo } }), [{ held: "late" }]);
  assert.deepEqual(entry, {
    tracked: true, settled: true,
    // asset://: the file's bytes, no Content-Type (Fetch defines no asset scheme).
    asset: { status: 200, ok: true, headers: [], bytes: [...Buffer.from('{ "a": 1 }')] },
    viaRequest: "notes", lowerGet: "notes", spaced: true,
    // blob:: Content-Length and Content-Type from blob.type (empty when the blob has none); the fragment is ignored.
    blob: { headers: [["content-length", "2"], ["content-type", "text/plain"]], text: "hi" },
    untyped: { headers: [["content-length", "3"], ["content-type", ""]], bytes: [1, 2, 3] },
    blobViaRequest: "hi", blobFragment: "hi",
    refusals: {
      missing: scene, outside: scene, assetPost: usage, assetHead: usage, http: scene, relative: scene,
      revoked: scene, unknown: scene, blobPost: usage, blobHead: usage,
    },
    loaderRevoked: "OX_SCENE",
    assetForms: { fetch: [scene, scene], loader: [{ code: "OX_SCENE" }, { code: "OX_SCENE" }] },
    agreement: [
      { ok: "notes" }, { ok: "notes" }, { ok: "notes" }, { ok: "notes" }, { ok: "notes" },
      { code: "OX_SCENE" }, { code: "OX_SCENE" }, { code: "OX_SCENE" }, { code: "OX_SCENE" }, { ok: "hello" },
    ].map((r) => [r, r]),
    response: { url: "request URL without fragment", statusText: "OK", type: "default",
                assetUrl: "asset://data/a.json", assetStatusText: "OK" },
    ranges: {
      middle: partial("ell", 3, "bytes 1-3/5", true),
      open: partial("llo", 3, "bytes 2-4/5", true),
      suffix: partial("lo", 2, "bytes 3-4/5", true),
      longSuffix: partial("hello", 5, "bytes 0-4/5", true),
      spaces: partial("el", 2, "bytes 1-2/5", true),
      pastEnd: partial("ello", 4, "bytes 1-4/5", true),
      asset: partial("ot", 2, "bytes 1-2/5", false),
      refused: Array.from({ length: 7 }, () => ({ typeError: true, code: "OX_USAGE" })),
    },
    locked: root ? "resolved" : { typeError: true, code: "OX_IO", exit: 4 },
    lockedLoader: root ? { ok: "locked" } : { code: "OX_IO" },
    abort: {
      before: "signal.reason", inFlight: "signal.reason", requestSignal: "signal.reason", blobBefore: "signal.reason",
      blobInFlight: "signal.reason",
      body: "signal.reason", bodyRead: "resolved",
    },
  });
});

void test("an exception from onLoad is a scene error: the render fails with exit code 1 (ImageLoader, FileLoader, cache hit)", () => {
  for (const [id, what] of [["ImageOnLoadThrows", "an image"], ["FileOnLoadThrows", "a file"],
                            ["CachedOnLoadThrows", "a cache hit"]] as const) {
    const r = spawnRun(id, {});
    assert.equal(r.status, 1, `${id}: ${r.stderr}`);
    assert.equal(r.error?.message, `onLoad of ${what} threw`, id);
  }
});

// ---- Canvas 2D and fonts through `skia-canvas` ----

const canvasEntry = join(here, "scenes/shims/canvas.tsx");

void test("document.createElement(\"canvas\"): a CPU skia-canvas canvas; ImageData, Path2D, toDataURL, toBlob", () => {
  const [entry] = runAll("Canvas2D", { entry: canvasEntry });
  assert.deepEqual(entry, {
    instanceOf: true, defaultSize: [300, 150], style: "block",
    // gpu: false: no second Metal device; `gpu = true` is refused.
    gpu: ["OX_USAGE", "no error", false],
    cpu: [false, "CPU"],
    pixels: [
      // row 0: red, cleared by destination-out, blue path, blue path
      255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255,
      // row 1: red, red, blue path, putImageData green at (3, 1) without the transform
      255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255,
    ],
    png: true, gifIsPng: true, jpeg: true,
    // toBlob's callback runs in a task, after the microtasks queued after the call (HTML; GLTFExporter appends an
    // image's buffer view when it runs).
    // PNG and JPEG only: a WebP request falls back to PNG, as HTML requires for an unsupported type.
    blob: {
      types: [["image/png", [137, 80, 78]], ["image/jpeg", [255, 216, 255]], ["image/png", [137, 80, 78]]],
      order: ["microtasks", "callback"],
    },
    div: "OX_USAGE", svg: "OX_USAGE",
  });
});

void test("canvas stroke() paints one self-overlapping path once at 1, 0.5 and 2 device px; a 0.1 px line keeps its coverage, also through the coverage mask (HTML)", () => {
  const [{ cases, thin, spike, masks }] = runAll("StrokeOnce", { entry: canvasEntry }) as [{
    cases: Record<string, number[][]>; thin: number[][]; spike: [number, number];
    masks: { strips: number[]; cap: number; copy: [number, number]; shadow: [number, number]; blur: [number, number, number] };
  }];
  // Through the coverage mask: the diagonal covers 0.1 · √101 px of each column (its device
  // width 0.1 · √101 / √2 over cos 45°), drawn in several strips; the 0.01 px line keeps its coverage past 16 samples;
  // with `copy` and globalAlpha 0.5 the stroke is half that and the red outside it is gone.
  for (const got of masks.strips) assert.ok(Math.abs(got - 0.1 * Math.sqrt(101)) <= 0.03, `the diagonal: ${String(got)}`);
  assert.ok(Math.abs(masks.cap - 0.01) <= 0.005, `0.01 px: ${String(masks.cap)}`);
  assert.ok(Math.abs(masks.copy[0] - 0.05 * Math.sqrt(101)) <= 0.03, `copy: ${String(masks.copy[0])}`);
  assert.equal(masks.copy[1], 0, "copy leaves nothing outside the stroke");
  // The picture through the mask takes the context's shadow and filter: 0.1 px of a column for the line and as much for
  // its shadow 20 px below; blurred (2px) the line reaches 3 px away and its ink sums to 40 × 0.1 px at most, and at
  // least what a 1 px fill at alpha 0.1 over the same rows keeps (8-bit rounding of the blurred alpha loses some).
  for (const got of masks.shadow) assert.ok(Math.abs(got - 0.1) <= 0.02, `line and shadow: ${String(masks.shadow)}`);
  assert.ok(masks.blur[0] <= 4.05 && masks.blur[0] >= masks.blur[1] - 0.05 && masks.blur[2] > 0, `blurred: ${String(masks.blur)}`);
  // A widened thin stroke's miter spike is inside a blurred shader paint's layer bounds: the ink past the joint is
  // there with blur() as without a filter (paintBounds pads with the width the stroke is drawn with).
  assert.ok(spike[1] > 0.02, `the spike without a filter: ${String(spike[1])}`);
  assert.ok(Math.abs(spike[0] - spike[1]) <= 0.1 * spike[1], `the spike with blur(): ${String(spike[0])} against ${String(spike[1])}`);
  // The area a 0.1 px line covers of a column: horizontal, then slanted (10 px down over 36 px across).
  const areas = [0.1, 0.1 * Math.hypot(1, 10 / 36)];
  thin.forEach((offsets, i) => {
    for (const [k, got] of offsets.entries())
      assert.ok(got > 0 && Math.abs(got - (areas[i] ?? 0)) <= 0.05, `0.1 px line ${String(i)} at offset ${String(k)}/20: ${String(got)}`);
  });
  assert.equal(Object.keys(cases).length, 32);
  for (const [name, rows] of Object.entries(cases)) {
    for (const [first, both, second] of rows) {
      assert.ok((first ?? 0) > 0, `${name}: nothing drawn`);
      assert.equal(both, first, `${name}: the overlap blended twice`);
      assert.equal(second, first, `${name}: the second base`);
    }
  }
});

void test("toBlob's callback is a runtime promise: it runs in the frame that called it; a throw fails the render", () => {
  assert.deepEqual(runAll("ToBlobFrames", { entry: canvasEntry }), [0, 1, 2].map((f) => ({ called: f, ran: f, blob: "image/png" })));
  const r = spawnRun("ToBlobThrows", { entry: canvasEntry });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.message, "toBlob callback threw");
});

void test("a canvas of zero width or height, or a failing encoder: toDataURL gives \"data:,\", toBlob null (HTML)", () => {
  const [entry] = runAll("Unencodable", { entry: canvasEntry });
  const names = ["0x0", "5x0", "0x5", "jpeg"];
  assert.deepEqual(entry, {
    urls: names.map((n) => [n, "data:,"]),
    blobs: names.map((n) => [n, null]),
    // The JPEG encoder fails on 70000 px; the same canvas encodes as PNG.
    png: true,
  });
});

void test("measureText before any font is set measures 10px sans-serif as resolve_font resolves it", () => {
  const [entry] = runAll("DefaultFont", { entry: join(here, "scenes/shims/canvas-default-font.tsx") }) as
    { before: number; font: string; reset: number; set: number; courier: number }[];
  assert.ok(entry);
  // sans-serif → Helvetica, which the scene registered as Courier New: the native library's answer, not skia-canvas's.
  assert.equal(entry.set, entry.courier);
  assert.equal(entry.before, entry.set);
  assert.equal(entry.reset, entry.set);
  assert.equal(entry.font, "10px sans-serif");
});

void test("measureText reports no font warning: a family neither registered nor installed, a codepoint no font has", () => {
  const r = spawnRun("MeasureOnly", { entry: join(here, "scenes/shims/canvas-default-font.tsx") });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.log, [true]);
  assert.deepEqual(r.stderr.split("\n").filter((l) => l.startsWith("oxtrope: warning:")), []);
});

void test("drawImage takes a BareImage: every argument form, globalAlpha, three's ImageUtils.getDataURL", () => {
  const [entry] = runAll("DrawImage", { entry: canvasEntry });
  assert.deepEqual(entry, {
    // rgba.png: straight alpha, the last pixel is white at alpha 128.
    plain: RGBA,
    scaled: [255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255],
    alpha: [255, 0, 0, 128],
    dataUrl: true,
    // An .hdr through TextureLoader: not decoded by the engine.
    hdr: "OX_SCENE",
  });
});

// ---- drawImage against Oxtrope's own expected values ----

for (const source of SOURCES) write(join(library, "chrome2d", `${source.name}.png`), encodePng(source.width, source.height, pixels(source)));

/** Index of the largest difference beyond `tol` between `got` and `want` where `checked`, or -1. */
const firstOff = (got: ArrayLike<number>, want: ArrayLike<number>, tol: number, checked?: Uint8Array): number => {
  for (let i = 0; i < want.length; i++) {
    if (checked !== undefined && checked[i >> 2] === 0) continue;
    if (Math.abs((got[i] ?? NaN) - (want[i] ?? NaN)) > tol) return i;
  }
  return -1;
};

const chrome2dEntry = join(here, "scenes/shims/chrome2d.tsx");

/** The pixels of every case of chrome2d/cases.ts, drawn once (one render) for the tests that read them. */
let casePixels: Map<string, number[]> | undefined;
const get = (name: string): number[] => {
  if (casePixels === undefined) {
    const entries = runAll("DrawImageCases", { entry: chrome2dEntry }) as { name: string; rgba: number[] }[];
    assert.deepEqual(entries.map((e) => e.name), CASES.map((c) => c.name));
    casePixels = new Map(entries.map((e) => [e.name, e.rgba]));
  }
  return casePixels.get(name) ?? [];
};
const where = (name: string, i: number): string => {
  const c = CASES.find((k) => k.name === name);
  const p = i >> 2;
  return `${name} at (${String(p % (c?.width ?? 1))}, ${String(Math.floor(p / (c?.width ?? 1)))}) channel ${String(i % 4)}`;
};
const check = (name: string, got: ArrayLike<number>, want: ArrayLike<number>, tol: number, checked?: Uint8Array): void => {
  const i = firstOff(got, want, tol, checked);
  assert.equal(i, -1, i < 0 ? "" : `${where(name, i)}: ${String(got[i])}, want ${String(want[i])} ± ${String(tol)}`);
};
const caseOf = (name: string): Case => {
  const c = CASES.find((k) => k.name === name);
  assert.ok(c, name);
  return c;
};

void test("drawImage: bilinear of premultiplied pixels at pixel centres, no mipmaps, HTML's source rectangle", () => {
  // Exact: 1:1 and nearest neighbour.
  for (const name of ["block-1x", "block-4x-pixelated"]) {
    const c = CASES.find((k) => k.name === name);
    assert.ok(c);
    const { rgba, checked } = expected(c);
    assert.ok(checked.every((v) => v === 1), name);
    check(name, get(name), rgba, 0);
  }
  // The same pixels: a canvas source, "medium" scaling up (no mip level is used), the mirror of the context's
  // transform, and "scaling an image in parts or in whole will have the same effect" (HTML).
  const low = get("block-4x-low");
  check("block-4x-canvas", get("block-4x-canvas"), low, 0);
  check("block-4x-medium", get("block-4x-medium"), low, 0);
  const flipped = low.map((_, i) => {
    const [p, k] = [i >> 2, i % 4];
    const [x, y] = [p % 96, Math.floor(p / 96)];
    return low[(y * 96 + 95 - x) * 4 + k] ?? NaN;
  });
  check("block-mirrored-low", get("block-mirrored-low"), flipped, 0);
  check("atlas-2.5x-parts-low", get("atlas-2.5x-parts-low"), get("atlas-2.5x-low"), 0);
  check("atlas-2.5x-parts-multiply", get("atlas-2.5x-parts-multiply"), get("atlas-2.5x-multiply"), 0);
  // multiply over the opaque fill: Cs · Cb (Compositing and Blending), over the source-over result.
  const atlas = get("atlas-2.5x-low");
  const multiplied = atlas.map((v, i) => (i % 4 === 3 ? 255 : v * (FILL[i % 4] ?? 0) / 255));
  check("atlas-2.5x-multiply", get("atlas-2.5x-multiply"), multiplied, 1);
  // Bilinear against the reference.
  for (const name of ["block-4x-low", "block-2.5x-low", "fractional-src-low", "past-edge-low", "block-half-low", "atlas-2.5x-low",
                      "sprite-4x-low", "sprite-3x-low", "block-rotated-low"]) {
    const c = CASES.find((k) => k.name === name);
    assert.ok(c);
    const { rgba, checked } = expected(c);
    check(name, get(name), rgba, 1, checked);
  }
  // Semi-transparent pixels: Skia's image-rect path rounds the 8-bit premultiplied filter up to 2 off.
  const veil = expected(caseOf("veil-3x-low"));
  check("veil-3x-low", get("veil-3x-low"), veil.rgba, 2, veil.checked);
  // fractional-src reads the neighbouring blocks past its source rectangle (its own block k = 5 has B 89): the first
  // column is half the block to the left (k = 4, B 60), the first row 0.65 of the block above (k = 1, B 229).
  const frac = get("fractional-src-low");
  const blue = (x: number, y: number): number => frac[(y * 46 + x) * 4 + 2] ?? NaN;
  const blockBlue = (k: number): number => (k * 29 + 200) % 256;
  assert.ok(Math.abs(blue(0, 15) - (blockBlue(4) + blockBlue(5)) / 2) <= 2, `left column B ${String(blue(0, 15))}`);
  assert.ok(Math.abs(blue(20, 0) - (0.65 * blockBlue(1) + 0.35 * blockBlue(5))) <= 2, `top row B ${String(blue(20, 0))}`);
});

void test("drawImage at \"medium\"/\"high\" scaling down: Oxtrope's box filter, then the bilinear filter", () => {
  // Each case against Oxtrope's expected pixels (chrome2d/cases.ts `reduced`, then bilinear); ± 1 for opaque pixels
  // (the box filter's sums in another order, then the bilinear filter's rounding), ± 2 for semi-transparent ones (as
  // for "low").
  for (const name of ["atlas-quarter-high", "atlas-quarter-low", "atlas-0.4x-high", "atlas-0.375x-high", "block-third-high", "atlas-x-half-y-double-high",
                      "atlas-rotated-half-high", "atlas-scaled-quarter-high"]) {
    const { rgba, checked } = expected(caseOf(name));
    check(name, get(name), rgba, 1, checked);
  }
  const veil = expected(caseOf("veil-half-high"));
  check("veil-half-high", get("veil-half-high"), veil.rgba, 2, veil.checked);
  // A quarter: every pixel the mean of its 4×4 block (the atlas is opaque), not the bilinear sample of "low" between
  // two of its pixels: the two part by more than 8 where a cell's pixels differ most, across the atlas blocks' wrapped
  // gradients (45 channels; within a smooth gradient the mean and the sample agree).
  const atlas = pixels(SOURCES.find((s) => s.name === "atlas") ?? SOURCES[0] as never);
  const mean = new Float64Array(24 * 16 * 4).map((_, i) => {
    const [p, k] = [i >> 2, i % 4];
    const [x, y] = [p % 24, Math.floor(p / 24)];
    let sum = 0;
    for (let v = 0; v < 4; v++) for (let u = 0; u < 4; u++) sum += atlas[((4 * y + v) * 96 + 4 * x + u) * 4 + k] ?? 0;
    return sum / 16;
  });
  check("atlas-quarter-high", get("atlas-quarter-high"), mean, 1);
  const low = get("atlas-quarter-low");
  const apart = get("atlas-quarter-high").filter((v, i) => Math.abs(v - (low[i] ?? v)) > 8).length;
  assert.ok(apart > 30, `"high" differs from "low" in ${String(apart)} channels`);
  // "medium" is "high"; smoothing off is nearest neighbour at any quality; a canvas source and 16 parts draw the same.
  check("atlas-quarter-medium", get("atlas-quarter-medium"), get("atlas-quarter-high"), 0);
  const nearest = expected(caseOf("atlas-0.26x-high-pixelated"));
  check("atlas-0.26x-high-pixelated", get("atlas-0.26x-high-pixelated"), nearest.rgba, 0, nearest.checked);
  check("atlas-0.4x-canvas-high", get("atlas-0.4x-canvas-high"), get("atlas-0.4x-high"), 0);
  // A pattern stays bilinear at "high": the "low" pixels, and the expected bilinear ones.
  check("atlas-half-pattern-high", get("atlas-half-pattern-high"), get("atlas-half-pattern-low"), 0);
  const pattern = expected(caseOf("atlas-half-pattern-high"));
  check("atlas-half-pattern-high", get("atlas-half-pattern-high"), pattern.rgba, 1, pattern.checked);
  check("atlas-0.375x-parts-high", get("atlas-0.375x-parts-high"), get("atlas-0.375x-high"), 0);
  check("atlas-0.375x-parts-canvas-high", get("atlas-0.375x-parts-canvas-high"), get("atlas-0.375x-high"), 0);
});

void test("createPattern of a semi-transparent BareImage or a canvas: the drawImage source path (premultiplied), a pattern's wrapping filter", () => {
  // 1:1 in 2×2 tiles: exactly the drawImage tiles and the expected pixels.
  check("veil-1x-pattern", get("veil-1x-pattern"), get("veil-1x"), 0);
  // ± 1: getImageData rounds the composited colour.
  const one = expected(caseOf("veil-1x-pattern"));
  check("veil-1x-pattern", get("veil-1x-pattern"), one.rgba, 1, one.checked);
  // Nearest neighbour ×3: exactly the drawImage result.
  check("veil-3x-pattern-pixelated", get("veil-3x-pattern-pixelated"), get("veil-3x-pixelated"), 0);
  // Bilinear ×3: where the filter reads only the image's own pixels, the drawImage result (± 1: Skia's shader and
  // image-rect paths round premultiplied colour apart); past the edge a pattern's filter wraps (HTML), against the
  // expected pixels everywhere, as drawImage's are checked.
  const k = 3;
  const [iw, ih] = [12, 8];
  const c = caseOf("veil-3x-pattern");
  const interior = new Uint8Array(c.width * c.height);
  for (let y = 0; y < c.height; y++) {
    for (let x = 0; x < c.width; x++) {
      const [u, v] = [(x + 0.5) / k, (y + 0.5) / k];
      interior[y * c.width + x] = u >= 0.5 && u <= iw - 0.5 && v >= 0.5 && v <= ih - 0.5 ? 1 : 0;
    }
  }
  check("veil-3x-pattern", get("veil-3x-pattern"), get("veil-3x-low"), 1, interior);
  // A pattern of a canvas goes through the same premultiplied Image: bilinear, not skia-canvas's nearest neighbour.
  check("veil-3x-pattern-canvas", get("veil-3x-pattern-canvas"), get("veil-3x-pattern"), 0);
  for (const name of ["veil-3x-pattern", "veil-3x-pattern-pixelated", "sprite-3x-pattern", "veil-3x-pattern-canvas"]) {
    const { rgba, checked } = expected(caseOf(name));
    check(name, get(name), rgba, 1, checked);
  }
});

void test("createPattern no-repeat, repeat-x, repeat-y: the filter wraps past the image's edge, nothing outside the area (HTML)", () => {
  // Against the expected pixels: inside the area of repetitions the wrapping filter (as `repeat`), outside it the
  // fill under the pattern; the area's edge pixels are the rasterizer's coverage (not checked).
  for (const name of ["veil-3x-pattern-no-repeat", "veil-3x-pattern-repeat-x", "veil-3x-pattern-repeat-y", "atlas-1.5x-pattern-no-repeat"]) {
    const { rgba, checked } = expected(caseOf(name));
    check(name, get(name), rgba, 1, checked);
  }
  // The image's last column and row inside the area: opaque where the veil is, as with `repeat` (no fade at the edge).
  const c = caseOf("veil-3x-pattern-no-repeat");
  const repeat = caseOf("veil-3x-pattern");
  const once = get(c.name);
  const tiled = get(repeat.name);
  for (let y = 0; y < 24; y++) {
    for (let x = 0; x < 36; x++) {
      for (let k = 0; k < 4; k++) {
        const [i, j] = [(y * c.width + x) * 4 + k, (y * repeat.width + x) * 4 + k];
        assert.equal(once[i], tiled[j], `${where(c.name, i)}: as the repeat pattern's tile`);
      }
    }
  }
  // multiply over the opaque fill with an opaque image: Cs · Cb inside the tile, the fill untouched outside it (a
  // transparent source leaves the backdrop), as the source-over result says.
  const plain = get("atlas-1.5x-pattern-no-repeat");
  const { checked } = expected(caseOf("atlas-1.5x-pattern-no-repeat"));
  const multiplied = plain.map((v, i) => (i % 4 === 3 ? 255 : v * (FILL[i % 4] ?? 0) / 255));
  const outside = plain.map((v, i) => (i % 4 === 3 ? 255 : FILL[i % 4] ?? 0));
  const m = caseOf("atlas-1.5x-pattern-no-repeat-multiply");
  const inTile = new Uint8Array(m.width * m.height);
  const offTile = new Uint8Array(m.width * m.height);
  for (let p = 0; p < inTile.length; p++) {
    const [x, y] = [p % m.width, Math.floor(p / m.width)];
    if (checked[p] !== 1) continue;
    if (x < 144 && y < 96) inTile[p] = 1;
    else if (x >= 145 || y >= 97) offTile[p] = 1;
  }
  check(m.name, get(m.name), multiplied, 1, inTile);
  check(m.name, get(m.name), outside, 0, offTile);
});

void test("a no-repeat, repeat-x, repeat-y pattern through every paint method, a shadow, a filter, destination-in and source-in, both transforms (HTML)", () => {
  assert.deepEqual(runAll("PatternBranches", { entry: chrome2dEntry }), [{ failures: [] }]);
});

void test("a pattern or gradient paint with blur(), fill()/stroke() of the current path too, blurs its colours like the same picture drawn by drawImage", () => {
  const [entry] = runAll("FilteredShaders", { entry: chrome2dEntry }) as {
    cases: { name: string; got: number[]; want: number[]; layer: number }[]; layers: number; others: number;
    currentPath: Record<string, { same: boolean; inked: number }>; sameTransformLayer: number;
  }[];
  assert.ok(entry);
  const [W, H] = [40, 24];
  // ± 2 per channel: both go through the same image blur of the same pixels (getImageData rounds straight colour).
  for (const { name, got, want } of entry.cases) {
    assert.equal(got.length, W * H * 4, name);
    const worst = got.reduce((m, v, i) => Math.max(m, Math.abs(v - (want[i] ?? 0))), 0);
    assert.ok(worst <= 2, `${name}: differs from the drawImage picture by up to ${String(worst)}`);
  }
  // The spill across the gradient's hard stop at x = 20 (row 12): blue left of it, red right of it, which a blur of
  // the coverage alone (the colours unblurred) never shows.
  const gradient = entry.cases.find((c) => c.name === "gradient fillRect");
  assert.ok(gradient);
  const px = (x: number, k: number): number => gradient.got[(12 * W + x) * 4 + k] ?? -1;
  assert.ok(px(19, 2) > 60 && px(20, 0) > 60, `spill: (19) ${String(px(19, 2))} blue, (20) ${String(px(20, 0))} red`);
  assert.ok(px(10, 0) === 255 && px(10, 2) === 0, "far from the stop: red");
  // The state reaches the drawImage (absolute, row 12): the picture at globalAlpha 0.5 away from its blurred edge; its
  // shadow cast from the filtered picture, so blurred at its own edge (x = 20; a shadow of the unfiltered picture would
  // be at full strength one pixel in), black at 0.5 inside.
  const state = entry.cases.find((c) => c.name === "gradient scaled, globalAlpha, clip, shadow");
  assert.ok(state);
  const at = (x: number): number[] => state.got.slice((12 * W + x) * 4, (12 * W + x) * 4 + 4);
  const [r6 = 0, , , a6 = 0] = at(6);
  assert.ok(r6 === 255 && Math.abs(a6 - 127.5) <= 2, `inner pixel ${at(6).join()}`);
  const [r21 = 0, , , a21 = 0] = at(21);
  assert.ok(r21 <= 10 && a21 >= 20 && a21 <= 115, `shadow edge ${at(21).join()}`);
  const [r27 = 0, , , a27 = 0] = at(27);
  assert.ok(r27 <= 5 && Math.abs(a27 - 127.5) <= 2, `shadow inside ${at(27).join()}`);
  // The layer: cut to the paint's bounds and reach for source-over, the whole grown canvas for destination-in.
  const layerOf = (name: string): number => entry.cases.find((c) => c.name === name)?.layer ?? -1;
  const whole = layerOf("gradient fillRect");
  // The reach of blur(2px): 3 · 2 + 1 for the filter and 1 for no shadow, 8 px a side: the grown canvas 56 × 40, the
  // path's 30 × 16 rectangle grown to 46 × 32.
  assert.equal(whole, 56 * 40);
  assert.equal(layerOf("gradient fill(path)"), 46 * 32);
  assert.equal(layerOf("gradient fill(path) destination-in"), whole);
  // fill()/stroke() of the current default path draw: the same picture as drawImage
  // of it above; its layer cut to the path's bounds like a Path2D's, the whole grown canvas for a path built under
  // more than one transform (the reach under scale(1.5): 3 · 2 · 1.5 + 1 + 1 = 11 px a side, 62 × 46).
  assert.equal(layerOf("gradient fill() current path"), 46 * 32);
  assert.equal(layerOf("gradient fill() current path built before the filter"), 46 * 32);
  assert.equal(layerOf("gradient stroke() current path, three transforms"), 62 * 46);
  assert.equal(layerOf("gradient fill() current path, arcTo from a point under another transform"), whole);
  // Against the same geometry as a Path2D (± 1): beginPath, a size change and reset() empty the path (the latter two
  // reset the transform too), a DOMMatrix2DInit and the currentTransform setter are tracked; an empty path draws
  // nothing; roundRect radii changed after the call (an array, a point) keep the values of the call; conicCurveTo;
  // verbs under repeated setTransform calls of equal values are one transform (the layer cut to the path's bounds).
  assert.equal(entry.sameTransformLayer, 46 * 32);
  const inked = 25 * 13;
  for (const [name, r] of Object.entries(entry.currentPath)) {
    assert.ok(r.same, `${name}: the current path draws as its Path2D`);
    assert.ok(name === "empty" ? r.inked === 0 : r.inked >= inked, `${name}: ${String(r.inked)} inked pixels`);
  }
  assert.deepEqual(Object.keys(entry.currentPath), ["beginPath", "resize", "reset", "matrixInit", "currentTransform", "empty",
                                                     "roundRectRadii", "roundRectPoint", "conic", "sameTransform"]);
  // One layer per filtered shader paint; none for a plain colour, another filter or no filter.
  assert.equal(entry.layers, entry.cases.length);
  assert.equal(entry.others, 0);
});

void test("drawImage and createPattern: the image argument checked as HTML requires, then createPattern's repetition", () => {
  assert.deepEqual(runAll("ImageArgumentRules", { entry: chrome2dEntry }), [{
    // An ImageData, a context or any other object is not a CanvasImageSource (WebIDL: TypeError); a canvas of zero
    // size is InvalidStateError, checked before the repetition.
    drawImage: { imageData: "TypeError", context: "TypeError", emptyCanvas: "InvalidStateError", object: "TypeError" },
    context: "TypeError",
    imageData: "TypeError", emptyCanvas: ["InvalidStateError", "InvalidStateError"],
    repetition: ["SyntaxError", "SyntaxError"],
    // "" and null are "repeat"; every value draws the BareImage.
    repeatAliases: [true, true], noRepeat: true, pattern: true,
    encodes: [1, 0, 1, 1],
  }]);
});

void test("a BareImage drawn N times is made premultiplied once, until its forms are released; the pixels are those of a conversion per draw", () => {
  // Every drawImage and createPattern case with each image converted anew before the case gives the bytes of the run
  // whose draws share the kept form.
  const fresh = runAll("DrawImageCasesFresh", { entry: chrome2dEntry }) as { name: string; rgba: number[] }[];
  assert.deepEqual(fresh.map((e) => e.name), CASES.map((c) => c.name));
  for (const e of fresh) assert.deepEqual(e.rgba, get(e.name), e.name);
  // Seven draws and a pattern, twice: one conversion and one pattern encode; after the release (an eviction), one more
  // of each; the forms counted at 8 B/px for the canvas and 4 for the pattern image of the 96 × 64 atlas, 0 once
  // released; the same pixels.
  assert.deepEqual(runAll("ImageConversions", { entry: chrome2dEntry }), [{
    conversions: [1, 1, 2], encodes: [1, 1, 2], bytes: [12 * 96 * 64, 0], same: [true, true],
  }]);
});

void test("drawImage's source-rectangle rule with negative sizes, the image's edge, a clip, globalAlpha; its fallbacks; no bleed", () => {
  assert.deepEqual(runAll("DrawImageRules", { entry: chrome2dEntry }), [{
    negative: true, pastEdge: true,
    clip: [true, "255,255,255,255", "255,0,0,255"], after: "255,0,0,255",
    globalAlpha: true, shadow: true, filter: true,
    // Premultiplied filtering: the transparent magenta's colour never shows (R − G at most 1, rounding).
    bleed: [0, 0],
    downscaleShadow: [true, "0,0,0,255"],
    // Reductions made by three draws at one factor and one at another: an image is reduced around the source
    // rectangle at the first draw at a pair, whole at the second, and that whole image is kept for later draws at the
    // pair; a canvas is reduced at every draw. A block of the canvas at 1/3 × 3/8 reads only the image px under its
    // cells and two cells' margin, 36 × 28 (x 18..54, y 10..38), not the 96 × 64 of the canvas.
    reductions: { image: [1, 1, 0, 1], canvas: [1, 1, 1, 1], blockPixels: 36 * 28, afterEviction: [0, 1] },
  }]);
});

void test("registerFont during module evaluation: once, before frame 0, nothing in the skia-canvas FontLibrary; measureText; closed after the wait", () => {
  const [entry] = runAll("Fonts", { entry: canvasEntry });
  assert.ok(entry);
  assert.deepEqual(entry.evaluation, {
    once: true, promise: true,
    badWeight: "OX_USAGE", reversedWeight: "OX_USAGE", notFileUrl: "OX_USAGE", emptyFamily: "OX_USAGE",
    defaultWeight: "no error", variable: "no error",
    // No file reaches the `skia-canvas` FontLibrary: canvas text lays out through the native library.
    uses: {},
  });
  // The registered family measures as the file's own family, not as the fallback.
  assert.equal(entry.registered, entry.system);
  assert.notEqual(entry.registered, entry.unregistered);
  // A canvas draws the registered file too, through the same layout as `measureText`.
  assert.equal(entry.canvas, entry.registered);
  assert.equal(entry.late, "OX_USAGE");
  const [w950, w900, w400, w100, w50] = entry.clamped as number[];
  assert.equal(w950, w900);
  assert.equal(w50, w100);
  assert.ok(w900 !== undefined && w400 !== undefined && w100 !== undefined && w900 > w400 && w400 > w100, String(entry.clamped));
});

void test("canvas font fallback: exactly one warning per family and codepoint, with the composition and the call site", () => {
  const sceneFile = join(here, "scenes/shims/font-warnings.tsx");
  const r = spawnRun("FontWarnings", { entry: sceneFile, frames: { from: 0, to: 1 } });
  assert.equal(r.status, 0, r.stderr);
  const lines = readFileSync(sceneFile, "utf8").split("\n");
  const at = (marker: string): string =>
    `${sceneFile}:${String(lines.findIndex((l) => l.includes(marker)) + 1)}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const warnings = r.stderr.split("\n").filter((l) => l.startsWith("oxtrope: warning:"));
  assert.equal(warnings.length, 3, r.stderr);
  assert.match(warnings[0] ?? "", new RegExp(`^oxtrope: warning: font family "BF No Such Family" is neither registered nor installed \\(composition FontWarnings, at ${at("MISSING FAMILY")}:\\d+\\)$`));
  assert.match(warnings[1] ?? "", new RegExp(`^oxtrope: warning: codepoint U\\+E000 has no glyph in the font chain or the fallback list \\(composition FontWarnings, at ${at("MISSING GLYPH")}:\\d+\\)$`));
  assert.match(warnings[2] ?? "", new RegExp(`^oxtrope: warning: font family "Arial Rounded MT Bold" has no face of weight 600 or more; drawn with its own weight \\(no synthesis\\) \\(composition FontWarnings, at ${at("MISSING BOLD")}:\\d+\\)$`));
  assert.deepEqual(r.log, [0, 1].map((frame) => ({
    // The `font` getter's own serialization: every named family quoted.
    frame, inChain: '20px "Helvetica", "Apple Color Emoji"', restored: '20px "BF No Such Family"', invalidKept: 'italic 20px "Georgia", serif', emoji: "no error",
  })));
});

void test("crypto stays Node's own webcrypto: the runtime does not replace it", () => {
  const r = spawnRun("Crypto", { entry: join(here, "scenes/shims/crypto.tsx") });
  assert.equal(r.status, 0, r.stderr);
  const all = { global: true, getRandomValues: true, randomUUID: true };
  assert.deepEqual(r.log, [{ evalCrypto: all }, { frame: 0, ...all }]);
});

void test("canvas draws a later family at its own weight and its ital or slnt instance: no canvas-only warning", () => {
  const sceneFile = join(here, "scenes/shims/canvas-face-warnings.tsx");
  const r = spawnRun("CanvasFaces", { entry: sceneFile, frames: { from: 0, to: 1 } });
  assert.equal(r.status, 0, r.stderr);
  const warnings = r.stderr.split("\n").filter((l) => l.startsWith("oxtrope: warning:"));
  assert.deepEqual(warnings, []);
  assert.deepEqual(r.log, [0, 1]);
});

void test("a font that does not load fails the run at the font wait, before frame 0 (exit code 1)", () => {
  const r = spawnRun("BadFont", { entry: join(here, "scenes/shims/fonts-bad.tsx") });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.error);
  assert.equal(r.error.code, "OX_SCENE");
  assert.match(String(r.error.message), /registerFont\("BF Broken"/);
  assert.deepEqual(r.log, []);
});
