// The canvas forms of a `BareImage`: its premultiplied canvas, made once per
// image, goes when the `ResourceRegistry` evicts the image (the eviction callback `installRuntime` gives the registry)
// and, for every image, at the release of a shot end or a Governor Soft level (`releaseAllImageForms`). The driver's
// calls of the release: packages/cli/test/assets.test.ts (`Forms`).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { RenderSession } from "../native/index.js";
import { imageConversions, imageFormBytes, installCanvas, releaseAllImageForms } from "../src/node/canvas.ts";
import { installImages, loadImage, type BareImage } from "../src/node/images.ts";
import { ResourceRegistry } from "../src/node/registry.ts";
import { assetEvicted } from "../src/node/runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const testdata = join(here, "../../../crates/oxtrope-assets/testdata");
const dir = mkdtempSync(join(tmpdir(), "ox-image-forms-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const session = (): RenderSession => {
  const s = RenderSession.create({
    mode: "Still", public_dir: testdata, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
    shader_cache_dir: join(dir, "shaders"),
  });
  s.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  return s;
};

interface Ctx { drawImage(image: unknown, x: number, y: number): void; getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray } }
/** `image` drawn on a new 4×4 canvas: the conversions it made. */
const draw = (image: BareImage): number => {
  const before = imageConversions.count;
  const doc = (globalThis as unknown as { document: { createElement(tag: "canvas"): { width: number; height: number; getContext(k: "2d"): Ctx } } }).document;
  const canvas = doc.createElement("canvas");
  canvas.width = canvas.height = 4;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  ctx.getImageData(0, 0, 4, 4);
  return imageConversions.count - before;
};

void test("the registry's eviction of an image drops its canvas forms; a shot or Soft release drops every image's", async () => {
  const s = session();
  try {
    installImages(s);
    installCanvas();
    const [a, b] = await Promise.all([loadImage("asset://rgba.png"), loadImage("asset://rgb.png")]);
    // Drawn twice: one conversion; the form counted at 8 B/px.
    assert.deepEqual([draw(a), draw(a), draw(b)], [1, 0, 1]);
    assert.equal(imageFormBytes(a), 8 * a.width * a.height);
    // The callback installRuntime gives the registry: an evicted image's forms go (a texture share of 100 bytes).
    const released: number[] = [];
    const r = new ResourceRegistry(250, assetEvicted({ release_image: (id: number) => { released.push(id); s.release_image(id); } }));
    r.put("texture", "a", a, 60);
    r.put("texture", "b", b, 60);
    r.frameDone();
    r.request("texture", "b");
    r.frameDone();
    r.shotEnd();
    assert.deepEqual(released, [a.handle.id]);
    assert.deepEqual([imageFormBytes(a), imageFormBytes(b) > 0], [0, true]);
    // Drawn again: converted again (its pixels decoded again from its file).
    assert.equal(draw(a), 1);
    // The shot or Soft release: both images' forms go, and each is converted again at its next draw.
    assert.equal(releaseAllImageForms(), 2);
    assert.deepEqual([imageFormBytes(a), imageFormBytes(b)], [0, 0]);
    assert.equal(releaseAllImageForms(), 0);
    assert.deepEqual([draw(a), draw(b), draw(b)], [1, 1, 0]);
  } finally {
    s.abort();
  }
});
