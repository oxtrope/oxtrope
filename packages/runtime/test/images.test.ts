// The image decoder through a NoGpu session (`decode_images`, `read_image_bytes`, `release_image`, `forget_image`).
// Test images: crates/oxtrope-assets/testdata (own simple patterns).
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { RenderSession, type SessionConfig } from "../native/index.js";
import { createObjectURL } from "../src/node/urls.ts";
import { imageSize, installImages, loadImage } from "../src/node/images.ts";

const here = dirname(fileURLToPath(import.meta.url));
const testdata = join(here, "../../../crates/oxtrope-assets/testdata");
const root = realpathSync(mkdtempSync(join(tmpdir(), "ox-images-")));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
const library = (): SessionConfig => {
  const lib = join(root, String(n++));
  mkdirSync(join(lib, "tex"), { recursive: true });
  for (const name of ["rgba.png", "rgb.png", "sky.hdr", "flat.jpg"]) copyFileSync(join(testdata, name), join(lib, "tex", name));
  copyFileSync(join(testdata, "rgb.png"), join(lib, "tex/a b.png"));
  return { mode: "NoGpu", public_dir: lib, public_overrides: [], stores: [], font_dirs: [], render_slots: 1 };
};

const rejection = async (p: Promise<unknown>): Promise<{ code?: unknown; message?: unknown }> => {
  try {
    await p;
  } catch (err) {
    return err as { code?: unknown };
  }
  throw new Error("resolved");
};

const thrown = (fn: () => unknown): { code?: unknown } => {
  try {
    fn();
  } catch (err) {
    return err as { code?: unknown };
  }
  throw new Error("no error");
};

void test("decode_images: relative paths (percent-encoded) and bytes, in order, as NativeImageHandle", async () => {
  const session = RenderSession.create(library());
  const bytes = new Uint8Array(readFileSync(join(testdata, "gray.png")));
  const handles = await session.decode_images(["tex/rgba.png", bytes, "tex/a%20b.png", "tex/flat.jpg"]);
  assert.deepEqual(handles.map(({ width, height, format }) => ({ width, height, format })), [
    { width: 2, height: 2, format: "Rgba8" },
    { width: 2, height: 1, format: "Rgba8" },
    { width: 2, height: 1, format: "Rgba8" },
    { width: 8, height: 8, format: "Rgba8" },
  ]);
  assert.equal(new Set(handles.map((h) => h.id)).size, 4);
  const [rgba, gray] = handles;
  assert.ok(rgba && gray);
  // Pixels stay in Rust; a copy on request, top-down, straight alpha.
  assert.deepEqual([...session.read_image_bytes(rgba.id, "test")],
                   [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 128]);
  assert.deepEqual([...session.read_image_bytes(gray.id, "test")], [0, 0, 0, 255, 200, 200, 200, 255]);
  session.abort();
});

/** The upright picture of crates/oxtrope-assets/testdata/orient (make.py there): 24×16, six flat 8×8 blocks. */
const UPRIGHT = [
  [[220, 40, 40], [40, 200, 60], [40, 60, 220]],
  [[230, 210, 40], [200, 40, 200], [40, 200, 210]],
];

/** Whether `rgba` (24×16 RGBA8) is the upright picture, each channel within `tol`; the first wrong pixel otherwise. */
const uprightMismatch = (rgba: Uint8Array, tol: number): string | null => {
  for (let i = 0; i < 24 * 16; i++) {
    const [x, y] = [i % 24, Math.floor(i / 24)];
    const want = UPRIGHT[Math.floor(y / 8)]?.[Math.floor(x / 8)] ?? [];
    const got = [...rgba.subarray(i * 4, i * 4 + 4)];
    if (got[3] !== 255 || want.some((w, c) => Math.abs((got[c] ?? 0) - w) > tol)) return `(${String(x)}, ${String(y)}): ${got.join(",")}`;
  }
  return null;
};

void test("EXIF orientation: BareImage natural size and read_image_bytes are oriented, from a path and from bytes", async () => {
  const session = RenderSession.create({
    mode: "NoGpu", public_dir: testdata, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
  });
  installImages(session);
  for (const [ext, tol] of [["jpg", 3], ["png", 0], ["webp", 0]] as const) {
    for (let o = 1; o <= 8; o++) {
      const name = `orient/orient-${String(o)}.${ext}`;
      const blob = createObjectURL(new Blob([readFileSync(join(testdata, name))]));
      for (const url of [`asset://${name}`, blob]) {
        const image = await loadImage(url);
        assert.deepEqual([image.width, image.height, image.naturalWidth, image.naturalHeight], [24, 16, 24, 16], `${name} via ${url}`);
        assert.ok(image.handle);
        assert.deepEqual([image.handle.width, image.handle.height], [24, 16]);
        assert.equal(uprightMismatch(session.read_image_bytes(image.handle.id, "test"), tol), null, `${name} via ${url}`);
      }
    }
  }
  session.abort();
});

void test("the engine does not decode .hdr: OX_SCENE naming HDRLoader", async () => {
  const session = RenderSession.create(library());
  const err = await rejection(session.decode_images(["tex/sky.hdr"]));
  assert.equal(err.code, "OX_SCENE");
  assert.match(String(err.message), /sky\.hdr.*HDRLoader/s);
  session.abort();
});

void test("HEIC and AVIF bytes are OX_USAGE naming the format, from a path or bytes, whatever the name", async () => {
  // The messages of the DOM backend's sniff too (packages/2d/test/dom.test.ts): both backends refuse alike.
  const HEIC = "HEIC images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
  const AVIF = "AVIF images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
  // Oxtrope's own signature-level bytes: an ISO BMFF `ftyp` box with its brands.
  const ftyp = (major: string, ...compatible: string[]): Uint8Array =>
    new Uint8Array([0, 0, 0, 16 + 4 * compatible.length, ...Buffer.from(`ftyp${major}\0\0\0\0${compatible.join("")}`, "latin1")]);
  const config = library();
  const cases: [string, Uint8Array, string][] = [
    ["photo.heic", ftyp("heic", "mif1"), HEIC],
    ["photo.avif", ftyp("avif", "mif1", "miaf"), AVIF],
    ["named.png", ftyp("mif1", "avif"), AVIF],
  ];
  const session = RenderSession.create(config);
  for (const [name, bytes, why] of cases) {
    writeFileSync(join(config.public_dir, "tex", name), bytes);
    const fromPath = await rejection(session.decode_images([`tex/${name}`]));
    assert.equal(fromPath.code, "OX_USAGE");
    assert.equal(fromPath.message, `usage: image ${join(config.public_dir, "tex", name)}: ${why}`);
    const fromBytes = await rejection(session.decode_images([bytes]));
    assert.equal(fromBytes.code, "OX_USAGE");
    assert.equal(fromBytes.message, `usage: image bytes #0: ${why}`);
  }
  // The session goes on.
  assert.equal((await session.decode_images(["tex/rgb.png"])).length, 1);
  session.abort();
});

void test("an SVG image through the loaders is rasterized once at its own size, from a path or bytes; without a size it is OX_SCENE", async () => {
  const config = library();
  // Oxtrope's own image, 4 × 2 px: red and blue halves on the top row, an asset:// <image> of a PNG (gray.png:
  // 2 × 1, black and gray) at 1:1 at the bottom left, transparent at the bottom right.
  copyFileSync(join(testdata, "gray.png"), join(config.public_dir, "tex", "g.png"));
  const svg = new TextEncoder().encode(
    '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="4" height="2">' +
      '<rect width="2" height="1" fill="#f00"/><rect x="2" width="2" height="1" fill="#00f"/>' +
      '<image href="asset://tex/g.png" y="1" width="2" height="1"/></svg>',
  );
  writeFileSync(join(config.public_dir, "tex", "halves.svg"), svg);
  writeFileSync(join(config.public_dir, "tex", "nosize.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const session = RenderSession.create(config);
  const want = [
    [255, 0, 0, 255], [255, 0, 0, 255], [0, 0, 255, 255], [0, 0, 255, 255],
    [0, 0, 0, 255], [200, 200, 200, 255], [0, 0, 0, 0], [0, 0, 0, 0],
  ].flat();
  const handles = await session.decode_images(["tex/halves.svg", svg]);
  for (const handle of handles) {
    assert.deepEqual([handle.width, handle.height], [4, 2]);
    assert.deepEqual([...session.read_image_bytes(handle.id, "test")], want);
    // An entry without a file: the Governor's release leaves it (it cannot be decoded again).
    session.release_image(handle.id);
    assert.deepEqual([...session.read_image_bytes(handle.id, "test")], want);
  }
  const err = await rejection(session.decode_images(["tex/nosize.svg"]));
  assert.equal(err.code, "OX_SCENE");
  assert.match(String(err.message), /nosize\.svg: has no size: give its root an absolute width and height, or a viewBox/);
  session.abort();
});

void test("release_image frees a file's pixels (read_image_bytes decodes it again) and leaves a bytes entry", async () => {
  const config = library();
  const session = RenderSession.create(config);
  const bytes = new Uint8Array(readFileSync(join(testdata, "gray.png")));
  const [file, blob] = await session.decode_images(["tex/rgb.png", bytes]);
  assert.ok(file && blob);
  const before = [...session.read_image_bytes(file.id, "test")];
  session.release_image(file.id);
  session.release_image(file.id);
  assert.deepEqual([...session.read_image_bytes(file.id, "test")], before);
  assert.deepEqual([...session.read_image_bytes(blob.id, "test")], [0, 0, 0, 255, 200, 200, 200, 255]);
  // A bytes entry has nothing to decode again from: release leaves it, a live image keeps working.
  session.release_image(blob.id);
  session.release_image(blob.id);
  assert.deepEqual([...session.read_image_bytes(blob.id, "test")], [0, 0, 0, 255, 200, 200, 200, 255]);
  // Unknown ids: release ignores them, a read is a usage error.
  session.release_image(9999);
  assert.equal(thrown(() => session.read_image_bytes(9999, "test")).code, "OX_USAGE");
  session.abort();
  // Non-throwing in any state (also called by a FinalizationRegistry).
  session.release_image(file.id);
});

void test("imageSize (a Sprite cutout or fit): the real size, its own entry released at once; a BareImage of the same file keeps its pixels", async () => {
  const config = library();
  const session = RenderSession.create(config);
  const releases: number[] = [];
  installImages({
    decode_images: (sources) => session.decode_images(sources),
    read_image_bytes: (id, at) => session.read_image_bytes(id, at),
    release_image: (id) => {
      releases.push(id);
      session.release_image(id);
    },
    forget_image: (id) => {
      session.forget_image(id);
    },
    svg_image_size: (rel) => session.svg_image_size(rel),
  });
  // A three texture's image of the file, loaded before and after the size lookup.
  const before = await loadImage("asset://tex/rgb.png");
  assert.deepEqual(await imageSize("asset://tex/rgb.png"), { width: 2, height: 1 });
  const after = await loadImage("asset://tex/rgb.png");
  assert.equal(releases.length, 1);
  const sized = releases[0] as number;
  assert.ok(sized !== before.handle.id && sized !== after.handle.id, "the size lookup has its own entry");
  // Not resident: without its file the released entry cannot decode again; the textures' entries still draw.
  rmSync(join(config.public_dir, "tex/rgb.png"));
  assert.throws(() => session.read_image_bytes(sized, "test"));
  for (const image of [before, after]) assert.deepEqual([...session.read_image_bytes(image.handle.id, "test")], [10, 20, 30, 255, 40, 50, 60, 255]);
  // A file that does not load: no size (the packet refuses it with the element path).
  assert.equal(await imageSize("asset://tex/missing.png"), null);
  session.abort();
});

void test("decode_images errors: a bad path throws OX_SCENE, a missing file and a non-image reject OX_SCENE", async () => {
  const session = RenderSession.create(library());
  assert.equal(thrown(() => session.decode_images(["../x.png"])).code, "OX_SCENE");
  assert.equal((await rejection(session.decode_images(["tex/missing.png"]))).code, "OX_SCENE");
  const bad = await rejection(session.decode_images([new Uint8Array([1, 2, 3])]));
  assert.equal(bad.code, "OX_SCENE");
  // The session goes on: a failed decode is not a session error.
  assert.equal((await session.decode_images(["tex/rgb.png"])).length, 1);
  session.abort();
});

void test("a decode task finishing after abort() rejects with the sticky error; calls after abort throw it", async () => {
  const session = RenderSession.create(library());
  const pending = session.decode_images(["tex/rgba.png"]);
  session.abort();
  assert.equal((await rejection(pending)).code, "OX_USAGE");
  assert.equal(thrown(() => session.decode_images(["tex/rgba.png"])).code, "OX_USAGE");
  assert.equal(thrown(() => session.read_image_bytes(1, "test")).code, "OX_USAGE");
});

void test("finish closes the io pool: decode_images after finish is OX_USAGE", async () => {
  const session = RenderSession.create(library());
  await session.decode_images(["tex/rgb.png"]);
  await session.finish();
  assert.equal(thrown(() => session.decode_images(["tex/rgb.png"])).code, "OX_USAGE");
});

void test("forget_image removes a bytes entry for good and leaves a file entry; idempotent, never throws", async () => {
  const config = library();
  const session = RenderSession.create(config);
  const bytes = new Uint8Array(readFileSync(join(testdata, "gray.png")));
  const [file, blob] = await session.decode_images(["tex/rgb.png", bytes]);
  assert.ok(file && blob);
  session.forget_image(blob.id);
  assert.equal(thrown(() => session.read_image_bytes(blob.id, "test")).code, "OX_USAGE");
  session.forget_image(blob.id);
  session.forget_image(9999);
  // A file entry is not the finalizer's: forget leaves it, pixels included (no file to decode from).
  const before = [...session.read_image_bytes(file.id, "test")];
  session.forget_image(file.id);
  rmSync(join(config.public_dir, "tex/rgb.png"));
  assert.deepEqual([...session.read_image_bytes(file.id, "test")], before);
  await session.finish();
  // Non-throwing in any state (called by the FinalizationRegistry).
  session.forget_image(blob.id);
  session.forget_image(file.id);
});

// ---- Removal when a `BareImage` is collected ----

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** Loads `url` through the runtime; only a weak ref to the `BareImage` is kept, so it can be collected. */
const loadWeak = async (url: string): Promise<{ id: number; ref: WeakRef<object> }> => {
  const image = await loadImage(url);
  assert.ok(image.handle);
  return { id: image.handle.id, ref: new WeakRef(image) };
};

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/**
 * Collects garbage until `done()` holds, at most `rounds` times. `gc()` runs in a task of its own: a
 * `WeakRef.deref()` in `done()` keeps its target alive to the end of the task; finalizers run in a later task.
 */
const collectUntil = async (done: () => boolean, rounds = 50): Promise<boolean> => {
  for (let i = 0; i < rounds; i++) {
    await tick();
    gc();
    await tick();
    if (done()) return true;
  }
  return false;
};

const collected = (ref: WeakRef<object>) => (): boolean => ref.deref() === undefined;

const released = (session: RenderSession, id: number) => (): boolean => {
  try {
    session.read_image_bytes(id, "test");
    return false;
  } catch (err) {
    assert.equal((err as { code?: unknown }).code, "OX_USAGE");
    return true;
  }
};

const grayBlob = (): string => createObjectURL(new Blob([readFileSync(join(testdata, "gray.png"))]));

void test("a collected BareImage decoded from bytes frees its entry; one from a path is not released", async () => {
  const config = library();
  const session = RenderSession.create(config);
  installImages(session);
  const blob = await loadWeak(grayBlob());
  const file = await loadWeak("asset://tex/rgb.png");
  // Without its file a released path entry could not decode again (OX_IO): a read proves it kept its pixels.
  rmSync(join(config.public_dir, "tex/rgb.png"));
  assert.ok(await collectUntil(collected(file.ref)), "the path-backed BareImage was not collected");
  assert.ok(await collectUntil(released(session, blob.id)), "the bytes entry was not freed after GC");
  await collectUntil(() => false, 5);
  assert.deepEqual([...session.read_image_bytes(file.id, "test")], [10, 20, 30, 255, 40, 50, 60, 255]);
  session.abort();
});

void test("a BareImage collected after its session aborted reaches forget_image, which does not throw", async () => {
  const session = RenderSession.create(library());
  // The session as the runtime sees it, recording every release_image and forget_image call.
  const releases: number[] = [];
  const forgets: number[] = [];
  installImages({
    decode_images: (sources) => session.decode_images(sources),
    read_image_bytes: (id, at) => session.read_image_bytes(id, at),
    release_image: (id) => {
      releases.push(id);
      session.release_image(id);
    },
    forget_image: (id) => {
      forgets.push(id);
      session.forget_image(id);
    },
    svg_image_size: (rel) => session.svg_image_size(rel),
  });
  const errors: unknown[] = [];
  const onError = (err: unknown): void => {
    errors.push(err);
  };
  process.on("uncaughtException", onError);
  try {
    const { id, ref } = await loadWeak(grayBlob());
    session.abort();
    assert.doesNotThrow(() => {
      session.release_image(id);
      session.forget_image(id);
    });
    assert.ok(await collectUntil(collected(ref)), "the BareImage was not collected");
    assert.ok(await collectUntil(() => forgets.includes(id)), "the finalizer did not reach forget_image");
    assert.deepEqual(forgets, [id]);
    // The finalizer never calls release_image (that is the Governor's).
    assert.deepEqual(releases, []);
  } finally {
    process.off("uncaughtException", onError);
  }
  assert.deepEqual(errors, []);
});
