// Canvas readback ahead of the upload.
//
// `skia-canvas` records a canvas's drawing and rasterizes it when its pixels are asked for. A shot change uploads
// hundreds of canvases drawn in that frame, each rasterized on the JS thread at its `texImage2D`. `readAhead`
// rasterizes them together on `skia-canvas`'s worker threads instead (its async `raw` export, which holds the drawing
// as it was at the call), between two passes of the frame; the upload then takes the finished pixels (`takeAhead`).
//
// - Same bytes: the straight `raw` export equals `getImageData` of the whole canvas, which the upload reads otherwise.
// - Pixels are dropped as soon as anything may change their canvas (`watch`); the upload then reads it as before. So
//   does an upload of any canvas that was not read ahead, a premultiplied one, or an export that failed.
// - Read ahead: the canvases that got their context in this frame and that a stage about to be drawn has in its
//   textures (`StageNode.canvases`), within `MAX_PIXELS`, when there are at least two and `MIN_PIXELS` in all. Most
//   canvases a shot change draws are never uploaded (measured in one: 3,661 drawn, 245 uploaded), since a pass that
//   waits for an image is thrown away with what it drew, so reading them all would cost more than it saves.
// - The loop reads where it would ask a ready scene again anyway, so the passes stay as many: the frontend of
//   `@oxtrope/react` always has one more; a scene that is clean at its first pass reads at its uploads.
// - A frame that read canvases and took none ends the reading for the run: a scene that draws new canvases in every
//   pass uploads the last pass's, never those read.
import type { Canvas, CanvasRenderingContext2D } from "skia-canvas";
import { skiaCanvas } from "./skia.ts";

/** Below this many pixels in all (about 15 ms of drawing) the upload reads the canvases itself. */
const MIN_PIXELS = 1 << 22;
/** The most pixels held ahead in one frame, 128 MiB as RGBA8; canvases past it are read at their upload. */
const MAX_PIXELS = 1 << 25;

/** The canvases that got their context in this frame, held weakly: those of a pass thrown away may go at once. */
let fresh = new WeakSet<object>();
let freshCount = 0;
/** Canvases were read ahead in this frame, once at most: what a later pass draws is read at its upload. */
let reading = false;
/** Pixels read ahead were taken in this frame. */
let taken = false;
/** A frame's canvases were read for nothing: no more in this run. */
let off = false;
/** The pixels read ahead, by context (a canvas's current page), until the frame's end. */
const ahead = new Map<CanvasRenderingContext2D, Uint8Array>();

/** Canvases read ahead and taken by an upload (for tests). */
export const canvasesAhead = { read: 0, taken: 0 };

/** A canvas got its 2D context: it may be read ahead in this frame. */
export function noteCanvas(canvas: Canvas): void {
  fresh.add(canvas);
  freshCount++;
}

/** `skia-canvas` 4.0.2's instance hooks: the native call of a context and the length of its queue of drawing verbs. */
interface Internals {
  ƒ: (...args: unknown[]) => unknown;
  [queue: symbol]: unknown;
}

/** The symbol under which a context keeps its queue's length (`lib/classes/path.js` `QLEN`): read once, off a scratch canvas. */
let queue: symbol | null | undefined;
function queueSymbol(): symbol | null {
  if (queue !== undefined) return queue;
  const scratch = new (skiaCanvas().Canvas)(1, 1, { gpu: false }).getContext("2d");
  scratch.beginPath();
  queue = Object.getOwnPropertySymbols(scratch).find((s) => s.description === "drawlist.length") ?? null;
  return queue;
}

/**
 * Calls `changed` once, before the first thing that may change what `ctx`'s canvas shows. Every such thing either
 * queues a drawing verb (it writes the queue's length, `length`) or is a native call through `ƒ` (text, images,
 * `reset`, `putImageData`, the canvas's new size, `dispose`); both are the context's own properties until then, so a
 * context that is not watched pays nothing. A call that only reads (`measureText`) counts too: that costs a readback
 * and changes no pixel. Returns the function that ends the watch.
 */
function watch(ctx: CanvasRenderingContext2D, length: symbol, changed: () => void): () => void {
  const own = ctx as unknown as Internals;
  let queued = own[length];
  const stop = (): void => {
    Object.defineProperty(own, length, { value: queued, writable: true, configurable: true, enumerable: true });
    Reflect.deleteProperty(own, "ƒ");
  };
  Object.defineProperty(own, length, {
    configurable: true, enumerable: true,
    get: () => queued,
    set: (value: unknown) => {
      queued = value;
      stop();
      changed();
    },
  });
  Object.defineProperty(own, "ƒ", {
    configurable: true, enumerable: false,
    value: (...args: unknown[]): unknown => {
      stop();
      changed();
      return own.ƒ(...args);
    },
  });
  return stop;
}

/** The watches of this frame, by context. */
const watches = new Map<CanvasRenderingContext2D, () => void>();

/**
 * Starts reading, on `skia-canvas`'s worker threads, the canvases new in this frame among `textures`; resolves when all
 * are read, `null` when they are not worth it (`textures` is not asked when the frame made no two canvases). Never
 * rejects: a canvas whose export fails is read, and fails, at its upload.
 */
export function readAhead(textures: () => Iterable<unknown>): Promise<void> | null {
  if (off || reading || freshCount < 2) return null;
  let pixels = 0;
  const chosen = new Set<Canvas>();
  for (const image of textures()) {
    if (typeof image !== "object" || image === null || !fresh.has(image)) continue;
    const canvas = image as Canvas;
    const size = canvas.width * canvas.height;
    if (size === 0 || chosen.has(canvas) || pixels + size > MAX_PIXELS) continue;
    pixels += size;
    chosen.add(canvas);
  }
  if (chosen.size < 2 || pixels < MIN_PIXELS) return null;
  const length = queueSymbol();
  if (length === null) return null;
  reading = true;
  const reads: Promise<void>[] = [];
  for (const canvas of chosen) {
    const ctx = canvas.getContext("2d");
    // The export of another colour space is not `getImageData`'s.
    if (ctx.getContextAttributes().colorSpace !== "srgb") continue;
    const bytes = canvas.width * canvas.height * 4;
    let current = true;
    const pending = canvas.toBuffer("raw", { colorType: "rgba", premultiplied: false });
    watches.set(ctx, watch(ctx, length, () => {
      current = false;
      ahead.delete(ctx);
      watches.delete(ctx);
    }));
    reads.push(pending.then((data) => {
      if (!current || data.byteLength !== bytes) return;
      ahead.set(ctx, data);
      canvasesAhead.read++;
    }, () => undefined));
  }
  return Promise.all(reads).then(() => undefined);
}

/** The straight RGBA8 pixels of `canvas` read ahead, if it has not changed since. */
export function takeAhead(canvas: Canvas): Uint8Array | undefined {
  if (ahead.size === 0) return undefined;
  const pixels = ahead.get(canvas.getContext("2d"));
  if (pixels === undefined) return undefined;
  taken = true;
  canvasesAhead.taken++;
  return pixels;
}

/** A run begins. */
export function beginAhead(): void {
  off = false;
}

/** The frame's end: what was not taken goes, and its canvases are not new any more. */
export function dropAhead(): void {
  fresh = new WeakSet();
  freshCount = 0;
  if (reading && !taken) off = true;
  reading = taken = false;
  for (const stop of watches.values()) stop();
  watches.clear();
  ahead.clear();
}
