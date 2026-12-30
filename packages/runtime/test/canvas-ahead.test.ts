// Canvas readback ahead of the upload (src/node/canvas-ahead.ts):
// the pixels read ahead are the bytes `getImageData` gives, and everything that can change a canvas drops them. The
// loop, the uploads and the pictures: stage-host.test.ts.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import type { Canvas, CanvasRenderingContext2D } from "skia-canvas";
import { beginAhead, dropAhead, noteCanvas, readAhead, takeAhead } from "../src/node/canvas-ahead.ts";
import { skiaCanvas } from "../src/node/skia.ts";

const skia = skiaCanvas();

afterEach(() => {
  dropAhead();
  beginAhead();
});

/** A new canvas as the runtime's `HTMLCanvasElement` makes and reports it. */
const canvasOf = (w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void = () => undefined): Canvas => {
  const canvas = new skia.Canvas(w, h, { gpu: false });
  const ctx = canvas.getContext("2d");
  noteCanvas(canvas);
  draw(ctx);
  return canvas;
};
/** Enough pixels for the read to be worth it. */
const filler = (): Canvas => canvasOf(2048, 2048, (ctx) => { ctx.fillRect(9, 9, 99, 99); });

const straight = (canvas: Canvas): Uint8Array => {
  const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

const same = (a: Uint8Array | undefined, b: Uint8Array): boolean => a !== undefined && Buffer.compare(a, b) === 0;

void test("the pixels read ahead are getImageData's: every colour and alpha, gradients, blends, text, images, holes, no drawing", async () => {
  const every = new skia.ImageData(256, 256);
  for (let i = 0; i < 65536; i++) every.data.set([i & 255, 255 - (i & 255), (i * 7) & 255, i >> 8], i * 4);
  const source = canvasOf(90, 60, (ctx) => {
    ctx.fillStyle = "rgba(200, 40, 10, 0.3)";
    ctx.arc(40, 30, 25, 0, 6);
    ctx.fill();
  });
  const canvases = [
    canvasOf(256, 256, (ctx) => { ctx.putImageData(every, 0, 0); }),
    canvasOf(301, 77, (ctx) => {
      const g = ctx.createRadialGradient(100, 30, 5, 100, 30, 140);
      g.addColorStop(0, "rgba(255, 0, 30, 0.02)");
      g.addColorStop(1, "rgba(3, 250, 100, 0.97)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 301, 77);
      ctx.globalCompositeOperation = "multiply";
      ctx.globalAlpha = 0.37;
      ctx.rotate(0.2);
      ctx.fillRect(20, 5, 90, 30);
      ctx.clearRect(50, 0, 13, 40);
    }),
    canvasOf(200, 100, (ctx) => {
      ctx.filter = "blur(3px)";
      ctx.drawImage(source, 3.5, 4.25, 150, 80);
      ctx.filter = "none";
      ctx.font = "40px sans-serif";
      ctx.fillText("Ahead", 10, 60);
    }),
    canvasOf(16, 16),
    filler(),
  ];
  const reading = readAhead(() => [...canvases, "not a canvas", null]);
  assert.ok(reading !== null);
  await reading;
  const pixels = canvases.map(takeAhead);
  canvases.forEach((canvas, i) => { assert.ok(same(pixels[i], straight(canvas)), `canvas ${String(i)}`); });
  assert.equal(takeAhead(source), undefined, "not a texture of the stage");
});

const image = new skia.Canvas(4, 4, { gpu: false });
image.getContext("2d").fillRect(0, 0, 4, 4);
const path = new skia.Path2D("M0 0 H9 V9 Z");
/** Every way to change a canvas. */
const CHANGES: Readonly<Record<string, (ctx: CanvasRenderingContext2D, canvas: Canvas) => void>> = {
  fillRect: (ctx) => { ctx.fillRect(1, 1, 5, 5); },
  "fillRect of a style": (ctx) => { ctx.fillStyle = "red"; ctx.fillRect(1, 1, 5, 5); },
  strokeRect: (ctx) => { ctx.strokeRect(2, 2, 9, 9); },
  clearRect: (ctx) => { ctx.clearRect(0, 0, 40, 40); },
  "fill of the path drawn before": (ctx) => { ctx.fill(); },
  "stroke of the path drawn before": (ctx) => { ctx.stroke(); },
  "fill of a Path2D": (ctx) => { ctx.fill(path); },
  "stroke of a Path2D": (ctx) => { ctx.stroke(path); },
  fillText: (ctx) => { ctx.fillText("X", 5, 20); },
  strokeText: (ctx) => { ctx.strokeText("X", 5, 20); },
  drawImage: (ctx) => { ctx.drawImage(image, 3, 3); },
  drawCanvas: (ctx) => { (ctx as unknown as { drawCanvas(c: Canvas, x: number, y: number): void }).drawCanvas(image, 3, 3); },
  putImageData: (ctx) => { ctx.putImageData(new skia.ImageData(8, 8), 0, 0); },
  reset: (ctx) => { ctx.reset(); },
  "canvas.width": (_, canvas) => { canvas.width = 64; },
  "canvas.height": (_, canvas) => { canvas.height = 33; },
  "a queue longer than its buffer": (ctx) => { for (let i = 0; i < 5000; i++) ctx.fillRect(i % 60, i % 50, 1, 1); },
  "a prototype's method": (ctx) => { skia.CanvasRenderingContext2D.prototype.fillRect.call(ctx, 1, 1, 5, 5); },
};
const drawn = (ctx: CanvasRenderingContext2D): void => {
  ctx.fillStyle = "rgba(20, 90, 200, 0.5)";
  ctx.fillRect(0, 0, 64, 64);
  ctx.fillStyle = "yellow";
  ctx.rect(10, 10, 20, 20);
};

for (const when of ["while it is read", "after it was read"]) {
  void test(`a canvas changed ${when} is not taken, and draws on as before`, async () => {
    const names = Object.keys(CHANGES);
    const canvases = names.map(() => canvasOf(64, 64, drawn));
    const [untouched, large] = [canvasOf(64, 64, drawn), filler()];
    const change = (): void => { names.forEach((name, i) => { const c = canvases[i] as Canvas; CHANGES[name]?.(c.getContext("2d"), c); }); };
    const reading = readAhead(() => [...canvases, untouched, large]);
    assert.ok(reading !== null);
    if (when === "while it is read") change();
    await reading;
    if (when === "after it was read") change();
    names.forEach((name, i) => {
      const canvas = canvases[i] as Canvas;
      assert.equal(takeAhead(canvas), undefined, name);
      const twin = new skia.Canvas(64, 64, { gpu: false });
      drawn(twin.getContext("2d"));
      CHANGES[name]?.(twin.getContext("2d"), twin);
      assert.ok(same(straight(canvas), straight(twin)), name);
    });
    assert.ok(same(takeAhead(untouched), straight(untouched)));
  });
}

void test("state that draws nothing keeps the pixels; the frame's end drops them and leaves the context as it was", async () => {
  const [canvas, large] = [canvasOf(64, 64, drawn), filler()];
  const ctx = canvas.getContext("2d");
  await readAhead(() => [canvas, large]);
  ctx.fillStyle = "red";
  ctx.globalAlpha = 0.5;
  assert.ok(takeAhead(canvas) !== undefined);
  dropAhead();
  assert.equal(takeAhead(canvas), undefined);
  assert.ok(!Object.hasOwn(ctx, "ƒ"));
  ctx.fillRect(0, 0, 64, 64);
  const twin = new skia.Canvas(64, 64, { gpu: false });
  drawn(twin.getContext("2d"));
  Object.assign(twin.getContext("2d"), { fillStyle: "red", globalAlpha: 0.5 });
  twin.getContext("2d").fillRect(0, 0, 64, 64);
  assert.ok(same(straight(canvas), straight(twin)));
});

void test("not read ahead: one canvas, few pixels, canvases of an earlier frame, a second time in a frame, past the limit, display-p3", async () => {
  const [a, b] = [filler(), filler()];
  assert.equal(readAhead(() => [a]), null, "one canvas");
  dropAhead();
  assert.equal(readAhead(() => assert.fail("asked for the textures of a frame without new canvases")), null);
  const small = [canvasOf(64, 64, drawn), canvasOf(64, 64, drawn)];
  assert.equal(readAhead(() => small), null, "few pixels");
  dropAhead();
  const old = [a, b];
  noteCanvas(canvasOf(8, 8));
  assert.equal(readAhead(() => old), null, "canvases of an earlier frame");
  dropAhead();
  const many = Array.from({ length: 10 }, filler);
  const p3 = new skia.Canvas(64, 64, { gpu: false });
  p3.getContext("2d", { colorSpace: "display-p3" }).fillRect(0, 0, 9, 9);
  noteCanvas(p3);
  await readAhead(() => [p3, ...many]);
  assert.equal(takeAhead(p3), undefined, "display-p3");
  // 2^25 pixels: seven of 2^22 beside the small one.
  assert.equal(many.filter((c) => takeAhead(c) !== undefined).length, 7);
  assert.equal(readAhead(() => many), null, "once a frame");
});

void test("a frame that read canvases and took none ends the reading for the run; one that took some does not", async () => {
  const frame = async (take: boolean): Promise<boolean> => {
    const canvases = [filler(), filler()];
    const reading = readAhead(() => canvases);
    await reading;
    if (take) assert.ok(takeAhead(canvases[0] as Canvas) !== undefined);
    dropAhead();
    return reading !== null;
  };
  assert.deepEqual([await frame(true), await frame(true), await frame(false), await frame(false)], [true, true, true, false]);
  beginAhead();
  assert.equal(await frame(true), true, "the next run");
});
