// Canvas 2D without GPU: `skia-canvas` in CPU mode (`gpu: false`, no second Metal device next to ANGLE), as a drawing
// standard, not browser emulation. Globals: `document` with only
// `createElement("canvas")`/`createElementNS(xhtml, "canvas")` (an `EventTarget`, the stage canvas's `ownerDocument`,
// on which no event fires), `HTMLCanvasElement`, `ImageData` and `Path2D`. A `BareImage` is a source of `drawImage` and
// `createPattern`.
import type { Canvas, CanvasPattern, CanvasRenderingContext2D, CanvasRenderingContext2DSettings, ImageData as SkiaImageData } from "skia-canvas";
import { singularValues, thinStroke } from "@oxtrope/2d";
import { usageError } from "../core/errors.ts";
import { track } from "../core/readiness.ts";
import { affineOf, IDENTITY, installCurrentPath, pathBounds, replay, times, type Affine } from "./current-path.ts";
import { drawImageInSpec, type Source } from "./draw-image.ts";
import { noteCanvas } from "./canvas-ahead.ts";
import { canvasMade, watchReads } from "./canvas-unused.ts";
import { dropReductions } from "./downscale.ts";
import { installCanvasText } from "./canvas-text.ts";
import { BareImage, imagePixels } from "./images.ts";
import { onSkiaCanvasLoaded, skiaCanvas, type SkiaCanvas } from "./skia.ts";
import { reportFatal } from "./stages.ts";
import { drawImageEnd, drawImageStart } from "./engine-timers.ts";

const XHTML = "http://www.w3.org/1999/xhtml";

/** PNG (HTML), JPEG for GLTFExporter; any other type → PNG (HTML `toDataURL`/`toBlob`). */
const ENCODED = new Set(["image/png", "image/jpeg"]);

/** The HTML type → the encoded MIME type and the quality to pass (only a number in [0, 1] counts). */
const encoding = (type: unknown, quality: unknown): [string, number | undefined] => {
  const mime = typeof type === "string" && ENCODED.has(type.toLowerCase()) ? type.toLowerCase() : "image/png";
  const q = typeof quality === "number" && quality >= 0 && quality <= 1 ? quality : undefined;
  return [mime, mime === "image/png" ? undefined : q];
};

type CanvasClass = new (width?: number, height?: number) => Canvas & {
  readonly style: Record<string, string>;
  toBlob(callback: (blob: Blob | null) => void, type?: string, quality?: unknown): void;
};

let ready = false;
let hookRegistered = false;
let installed: { BareCanvas: CanvasClass; ImageData: SkiaCanvas["ImageData"]; Path2D: SkiaCanvas["Path2D"] } | undefined;

function initCanvas(skia: SkiaCanvas): { BareCanvas: CanvasClass; ImageData: SkiaCanvas["ImageData"]; Path2D: SkiaCanvas["Path2D"] } {
  if (installed !== undefined) return installed;
  installCurrentPath(skia);
  patchDrawImage(skia);
  patchCreatePattern(skia);
  installCanvasText(skia, {
    plain: plainText,
    layer: (ctx, which, device, draw) => { paintOnLayer(skia, ctx, which, device, draw); },
    image: (ctx, canvas, key) => { drawKeptImage(skia, ctx, canvas, key); },
  });
  watchReads(skia);
  installed = { BareCanvas: makeCanvasClass(skia), ImageData: skia.ImageData, Path2D: skia.Path2D };
  // Only where the lazy getter still is: a global the scene set itself before the first canvas stays its own.
  fillLazy(globalThis, "HTMLCanvasElement", installed.BareCanvas);
  fillLazy(globalThis, "ImageData", installed.ImageData);
  fillLazy(globalThis, "Path2D", installed.Path2D);
  return installed;
}

function ensureInstalled(): { BareCanvas: CanvasClass; ImageData: SkiaCanvas["ImageData"]; Path2D: SkiaCanvas["Path2D"] } {
  if (!ready) throw usageError("Canvas 2D before the host set up the runtime");
  if (installed !== undefined) return installed;
  return initCanvas(skiaCanvas());
}

/** A `BareImage` as a `skia-canvas` `ImageData` over a copy of its RGBA8 pixels (straight alpha). */
function imageDataOf(skia: SkiaCanvas, image: BareImage): SkiaImageData {
  const bytes = imagePixels(image);
  return new skia.ImageData(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength), image.width, image.height);
}

function makeCanvasClass(skia: SkiaCanvas): CanvasClass {
  /** `HTMLCanvasElement`: a CPU `skia-canvas` canvas, 300×150 by default, with `style` and `toBlob`. */
  const HTMLCanvasElement = class HTMLCanvasElement extends skia.Canvas {
    /** Written by three's `createCanvasElement`; nothing reads it. */
    readonly style: Record<string, string> = {};

    constructor(width?: number, height?: number) {
      super(width ?? 300, height ?? 150, { gpu: false });
    }

    /** The first context of a canvas makes it one to read ahead of its upload (./canvas-ahead.ts). */
    override getContext(type: "2d", settings?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D;
    override getContext(type?: string, settings?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D | null;
    override getContext(type?: string, settings?: CanvasRenderingContext2DSettings): CanvasRenderingContext2D | null {
      const first = this.pages.length === 0;
      const ctx = super.getContext(type, settings);
      if (first && ctx !== null) {
        noteCanvas(this);
        canvasMade(this);
      }
      return ctx;
    }

    /** HTML: a canvas of zero width or height, or an encoding that fails, gives `"data:,"`. */
    override toDataURL(type?: string, quality?: unknown): string {
      const [mime, q] = encoding(type, quality);
      if (this.width === 0 || this.height === 0) return "data:,";
      try {
        return super.toDataURL(mime as "png", q);
      } catch {
        return "data:,";
      }
    }

    /** The encoded bytes, or `null` for a canvas of zero width or height or an encoding that fails (HTML). */
    #encode(mime: string, q: number | undefined): Blob | null {
      if (this.width === 0 || this.height === 0) return null;
      try {
        return new Blob([new Uint8Array(this.toBufferSync(mime as "png", q === undefined ? {} : { quality: q }))], { type: mime });
      } catch {
        return null;
      }
    }

    /**
     * Encodes synchronously; the callback runs in a later task, as in HTML (the result is queued as a task on the
     * canvas blob serialization task source): a timer, after every microtask queued before it. The wait and the
     * callback are a runtime promise, as three's loaders defer their cache hits (./loaders.ts): the frame that called
     * `toBlob` is not ready before its callback ran, and an exception from the callback fails the render. A canvas of
     * zero width or height, or an encoding that fails, gives the callback `null` (HTML).
     */
    toBlob(callback: (blob: Blob | null) => void, type?: string, quality?: unknown): void {
      const [mime, q] = encoding(type, quality);
      const blob = this.#encode(mime, q);
      const task = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
        callback(blob);
      });
      void track("canvas.toBlob", task, false).catch(reportFatal);
    }
  };
  // `gpu` stays false: `gpu = true` would make a second Metal device.
  Object.defineProperty(HTMLCanvasElement.prototype, "gpu", {
    configurable: true, enumerable: false,
    get: (): boolean => false,
    set: (value: unknown): void => {
      if (value) throw usageError("canvas.gpu = true: Canvas 2D runs on the CPU (gpu: false)");
    },
  });
  return HTMLCanvasElement;
}

/**
 * Straight-alpha pixels as a canvas, i.e. premultiplied. skia-canvas filters an `ImageData` before it premultiplies,
 * so the colour of fully transparent pixels bleeds into their scaled neighbours. Filtering premultiplied colour is
 * Oxtrope's own choice for correct compositing (HTML leaves the filter to the implementation), not an emulation.
 */
function premultipliedOf(skia: SkiaCanvas, data: SkiaImageData): Canvas {
  const canvas = new skia.Canvas(data.width, data.height, { gpu: false });
  canvas.getContext("2d").putImageData(data, 0, 0);
  return canvas;
}

/**
 * The premultiplied canvas of each `BareImage`: an image is immutable, so its pixels are read from the image table and
 * premultiplied once, and every `drawImage`, reduction and pattern of it draws that one canvas, whose own raster
 * `skia-canvas` also keeps. It lives until the image is collected or `releaseImageForms` drops it: at the
 * `ResourceRegistry`'s eviction of the image, and at each shot end and Governor Soft release for every image
 * (`releaseAllImageForms`), so a later shot converts again what it draws.
 */
const premultipliedImages = new WeakMap<BareImage, Canvas>();

/** The images that have forms, weakly (a `WeakMap` cannot be walked): what `releaseAllImageForms` drops. */
const withForms = new Set<WeakRef<BareImage>>();
const formRefs = new WeakMap<BareImage, WeakRef<BareImage>>();
/** Collected images leave `withForms` (their forms went with them). */
const collected = new FinalizationRegistry<WeakRef<BareImage>>((ref) => {
  withForms.delete(ref);
});

/** Premultiplied forms made from `BareImage`s (for tests: an image drawn N times makes one). */
export const imageConversions = { count: 0 };

/** The premultiplied canvas of `image`, made at its first use (`premultipliedImages`). */
function premultipliedImage(skia: SkiaCanvas, image: BareImage): Canvas {
  let canvas = premultipliedImages.get(image);
  if (canvas === undefined) {
    canvas = premultipliedOf(skia, imageDataOf(skia, image));
    imageConversions.count++;
    premultipliedImages.set(image, canvas);
    if (!formRefs.has(image)) {
      const ref = new WeakRef(image);
      formRefs.set(image, ref);
      withForms.add(ref);
      collected.register(image, ref, ref);
    }
  }
  return canvas;
}

/**
 * Bytes per pixel the forms of an image are counted at in the cost of its registry entry: the premultiplied canvas 8
 * (its pixels recorded by `putImageData` and the raster `skia-canvas` keeps; measured 5.2–6.7 B/px of RSS), a pattern
 * image 4 more. Kept reductions are not counted.
 */
const FORM_BYTES = 8;
const PATTERN_BYTES = 4;

/** The bytes `image`'s forms hold now, as counted (`FORM_BYTES`, `PATTERN_BYTES`): 0 without forms. */
export function imageFormBytes(image: BareImage): number {
  const px = image.width * image.height;
  return (premultipliedImages.has(image) ? FORM_BYTES * px : 0) + (patternImages.has(image) ? PATTERN_BYTES * px : 0);
}

/**
 * Drops what the canvas keeps for `image`: its premultiplied canvas, its pattern image and its kept reductions (an
 * image the `ResourceRegistry` evicted: its pixels are released, so the forms made from them go too; a later draw makes
 * them again from the pixels decoded again).
 */
export function releaseImageForms(image: BareImage): void {
  premultipliedImages.delete(image);
  patternImages.delete(image);
  dropReductions(image);
  const ref = formRefs.get(image);
  if (ref !== undefined) {
    formRefs.delete(image);
    withForms.delete(ref);
    collected.unregister(ref);
  }
}

/**
 * The forms of every image (`releaseImageForms`), at a shot end and at the Governor's Soft release; how many images had
 * forms.
 */
export function releaseAllImageForms(): number {
  let n = 0;
  for (const ref of [...withForms]) {
    const image = ref.deref();
    withForms.delete(ref);
    if (image === undefined) continue;
    releaseImageForms(image);
    n++;
  }
  return n;
}

/**
 * HTML's "check the usability of the image argument" for `drawImage` and `createPattern`, after WebIDL's conversion
 * to `CanvasImageSource`: the sources Oxtrope has are a `BareImage` (`HTMLImageElement`) and a canvas. Anything
 * else, an `ImageData` or a context included, is a `TypeError`; a canvas of zero width or height is
 * `InvalidStateError`; a `BareImage` of zero size is "bad" (`false`: nothing is drawn, `createPattern` gives `null`).
 */
function usable(skia: SkiaCanvas, image: unknown, method: string): image is BareImage | Canvas {
  if (image instanceof BareImage) return image.width !== 0 && image.height !== 0;
  if (image instanceof skia.Canvas) {
    if (image.width === 0 || image.height === 0)
      throw new DOMException(`${method}: the canvas is ${String(image.width)}x${String(image.height)}`, "InvalidStateError");
    return true;
  }
  const what = image instanceof skia.ImageData ? "an ImageData (use putImageData, or draw it on a canvas first)"
    : image instanceof skia.CanvasRenderingContext2D ? "a 2D context (pass its canvas)"
    : image === null ? "null" : `a ${typeof image}`;
  throw new TypeError(`${method}: ${what} is not a CanvasImageSource; Oxtrope's are an image (BareImage) and a canvas`);
}

/**
 * A `drawImage` source the shim draws by HTML's source-rectangle rule: a `BareImage` (filtered premultiplied) or a
 * canvas (premultiplied already).
 */
function sourceOf(skia: SkiaCanvas, image: BareImage | Canvas): Source {
  if (image instanceof BareImage) {
    const canvas = (): Canvas => premultipliedImage(skia, image);
    return { width: image.width, height: image.height, drawable: canvas, canvas, key: image };
  }
  return { width: image.width, height: image.height, drawable: () => image, canvas: () => image };
}

/**
 * `drawImage` takes a `BareImage` (its premultiplied canvas, made once, drawn with every argument form) and a canvas,
 * checked as HTML requires (`usable`), filters straight alpha premultiplied, and filters a source rectangle with the
 * image's pixels around it, as HTML requires (./draw-image.ts).
 */
/** `skia-canvas`'s own `drawImage`, kept by `patchDrawImage`. */
let nativeDrawImage: ((this: CanvasRenderingContext2D, image: unknown, ...coords: number[]) => void) | undefined;

/**
 * `drawImage(canvas, 0, 0)` of an immutable canvas (a colour glyph's image, ./canvas-color.ts) by the rules of any
 * `drawImage`, with its reduced images kept by `key` as a `BareImage`'s are (./downscale.ts).
 */
function drawKeptImage(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, canvas: Canvas, key: object): void {
  if (nativeDrawImage === undefined) throw new Error("drawImage is not patched (engine error)");
  // A `drawImage` in `--profile`'s engine timers, as the patched method's.
  drawImageStart();
  try {
    drawImageInSpec(ctx, skia, nativeDrawImage, { width: canvas.width, height: canvas.height, drawable: () => canvas, canvas: () => canvas, key }, [0, 0]);
  } finally {
    drawImageEnd();
  }
}

function patchDrawImage(skia: SkiaCanvas): void {
  const proto = skia.CanvasRenderingContext2D.prototype as CanvasRenderingContext2D & Record<symbol, boolean>;
  const PATCHED = Symbol.for("oxtrope.drawImage");
  if (proto[PATCHED] === true) return;
  const { value: drawImage } = Object.getOwnPropertyDescriptor(proto, "drawImage") as {
    value: (this: CanvasRenderingContext2D, image: unknown, ...coords: number[]) => void;
  };
  nativeDrawImage = drawImage;
  Object.defineProperty(proto, "drawImage", {
    configurable: true, writable: true, enumerable: false,
    value: function (this: CanvasRenderingContext2D, image: unknown, ...coords: number[]): void {
      // The shim's `drawImage` in `--profile`'s engine timers; a nested one is the outer call's.
      drawImageStart();
      try {
        if (!usable(skia, image, "drawImage")) return;
        drawImageInSpec(this, skia, drawImage, sourceOf(skia, image), coords);
      } finally {
        drawImageEnd();
      }
    },
  });
  proto[PATCHED] = true;
}

/**
 * The premultiplied pattern `Image` of each `BareImage` (immutable, so made once; freed with the image or by
 * `releaseImageForms`).
 */
const patternImages = new WeakMap<BareImage, unknown>();

/**
 * Layers taken by filtered shader paints and their pixels (for tests: only a pattern or gradient paint with `blur()`
 * takes one, cut to the paint's bounds where the composite operation allows).
 */
export const filterLayers = { count: 0, pixels: 0 };

/** PNG encodes made for pattern sources (for tests: a cached `BareImage` makes none). */
export const patternEncodes = { count: 0 };

/**
 * A pattern source as a `skia-canvas` `Image` over its premultiplied pixels, passed as PNG, which `skia-canvas`
 * decodes premultiplied: a `BareImage` through the canvas of the `drawImage` source path (`premultipliedImage`), made
 * once per image and kept while the image lives (until `releaseImageForms`); a canvas as a snapshot of its pixels at
 * every call (HTML: a pattern holds the canvas's bitmap at the call), which costs an encode and a decode each time
 * (measured with the pinned `skia-canvas`: about 1.5 ms at 256×256, 66 ms at 2048×2048). A pattern of a canvas
 * itself is a picture shader that `skia-canvas` samples by nearest neighbour, and one of an `ImageData` filters
 * straight alpha; a pattern of an `Image` filters premultiplied pixels with the context's smoothing, as `drawImage`
 * does.
 */
function patternImage(skia: SkiaCanvas, image: BareImage | Canvas): unknown {
  const cached = image instanceof BareImage ? patternImages.get(image) : undefined;
  if (cached !== undefined) return cached;
  const canvas = image instanceof BareImage ? premultipliedImage(skia, image) : image;
  patternEncodes.count++;
  const decoded = new skia.Image(canvas.toBufferSync("png"));
  if (image instanceof BareImage) patternImages.set(image, decoded);
  return decoded;
}

const inverse = ([a, b, c, d, e, f]: Affine): Affine | null => {
  const det = a * d - b * c;
  if (det === 0 || !Number.isFinite(det)) return null;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
};

/**
 * A pattern whose repetition is not `repeat` (HTML "fill and stroke styles", the steps that determine what a pattern
 * renders): its image is placed at the origin and repeated along x (`repeat-x`), y (`repeat-y`) or not at all; the
 * value at a point of that area of repetitions is the image filtered with wrapping past its edges ("the filter uses
 * 'repeat' behavior, regardless of the value of the pattern's repetition behavior"); outside the area the pattern is
 * transparent black. `skia-canvas` treats the outside of such an image as transparent to its filter too, so its
 * smoothed edges fade out. Oxtrope paints such a pattern with its `repeat` twin (the same image) and limits the paint
 * to the area: a clip for a plain source-over paint; otherwise (another composite operation, a shadow or a filter,
 * which see the pattern's transparent outside) the pattern's picture of the area on a layer (within the canvas grown
 * by the paint's reach, `reachOf`), then the original paint call with that layer as its style, mapped one to one.
 */
interface Strip {
  /** The pattern's image (`patternImage`), for the layer's own `repeat` pattern. */
  readonly source: unknown;
  readonly twin: CanvasPattern;
  readonly repetition: "repeat-x" | "repeat-y" | "no-repeat";
  readonly width: number;
  readonly height: number;
  /** The pattern's transformation matrix (`CanvasPattern.setTransform`). */
  matrix: Affine;
}
const strips = new WeakMap<object, Strip>();
/**
 * Set on a context once a `Strip` pattern was its fill or stroke style: only such a context reads its style at a paint
 * call (a read flushes `skia-canvas`'s queued drawing, so the others keep their batching).
 */
const MAY_STRIP = Symbol("oxtrope.mayStrip");

/** The repetition `skia-canvas` accepted (its check is case-insensitive; missing, `""` and `null` are `repeat`). */
const repetitionOf = (rest: readonly unknown[]): string => {
  const [r] = rest;
  if (rest.length === 0 || r === null) return "repeat";
  // WebIDL's DOMString conversion, as `skia-canvas` converts the value it accepted (its `toString`).
  const text = typeof r === "string" ? r : (r as { toString(): string }).toString();
  return text.toLowerCase() || "repeat";
};

/** Whether a paint of `ctx` sees only what its style covers: source-over, no shadow, no filter. */
function plainPaint(ctx: CanvasRenderingContext2D): boolean {
  if (ctx.globalCompositeOperation !== "source-over" || ctx.filter !== "none") return false;
  const offset = ctx.shadowBlur !== 0 || ctx.shadowOffsetX !== 0 || ctx.shadowOffsetY !== 0;
  return !offset || /^rgba\(.*,\s*0\)$|^transparent$/.test(String(ctx.shadowColor));
}

/**
 * The area of repetitions of `strip` (pattern space), bounded on its unbounded sides by the rectangle `bounds` (device
 * space) mapped back through `toDevice`; `null` for a singular transform.
 */
function areaOf(strip: Strip, toDevice: Affine, bounds: readonly [number, number, number, number]): [number, number, number, number] | null {
  const toPattern = inverse(toDevice);
  if (toPattern === null) return null;
  const [a, b, c, d, e, f] = toPattern;
  const [bx0, by0, bx1, by1] = bounds;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [x, y] of [[bx0, by0], [bx1, by0], [bx0, by1], [bx1, by1]] as const) {
    xs.push(a * x + c * y + e);
    ys.push(b * x + d * y + f);
  }
  const [x0, x1] = strip.repetition === "repeat-x" ? [Math.min(...xs) - 1, Math.max(...xs) + 1] : [0, strip.width];
  const [y0, y1] = strip.repetition === "repeat-y" ? [Math.min(...ys) - 1, Math.max(...ys) + 1] : [0, strip.height];
  return [x0, y0, x1, y1];
}

/**
 * Clips `ctx` to the area of repetitions of `strip` in device space, given the paint's transform `ctm`. An unbounded
 * side of the area is bounded by the context's canvas, mapped back into pattern space.
 */
function clipToArea(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, ctm: Affine, strip: Strip): boolean {
  const toDevice = times(ctm, strip.matrix);
  const area = areaOf(strip, toDevice, [0, 0, ctx.canvas.width, ctx.canvas.height]);
  if (area === null) return false;
  const [x0, y0, x1, y1] = area;
  const path = new skia.Path2D();
  path.rect(x0, y0, x1 - x0, y1 - y0);
  ctx.setTransform(...toDevice);
  ctx.clip(path);
  ctx.setTransform(...ctm);
  return true;
}

/** CSS absolute length units in px (CSS Values); `em`/`rem` and the other font-relative units by the context's font. */
const PX_PER: Readonly<Record<string, number>> = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 4 / 3, pc: 16 };
/** Font-relative units, bounded by twice the context's font size (`rem` by 16 px when that is larger). */
const FONT_UNITS: ReadonlySet<string> = new Set(["em", "rem", "ex", "ch", "cap", "ic", "lh", "rlh"]);

/**
 * How far (device px, per axis) a paint can reach past its shape: its shadow (offset plus three standard deviations of
 * its blur, σ = shadowBlur / 2 per HTML) and its filter (every length of the filter taken three times, with the
 * transform's largest scale: an upper bound for `blur()` and `drop-shadow()`; numbers without a length unit, such as
 * colours, percentages and angles, reach nothing). Content of the pattern within this reach
 * of the canvas can show on it.
 */
function reachOf(ctx: CanvasRenderingContext2D, ctm: Affine): [number, number] {
  const blur = 1.5 * Math.abs(ctx.shadowBlur) + 1;
  let rx = Math.abs(ctx.shadowOffsetX) + blur;
  let ry = Math.abs(ctx.shadowOffsetY) + blur;
  const filter = String(ctx.filter);
  if (filter !== "none") {
    const fontPx = Math.max(16, Number(/([\d.]+)px/.exec(ctx.font)?.[1] ?? 16));
    let lengths = 0;
    for (const [, n, unit] of filter.matchAll(/(-?[\d.]+(?:e[-+]?\d+)?)([a-z]*)/gi)) {
      const u = (unit ?? "").toLowerCase();
      lengths += Math.abs(Number(n)) * (PX_PER[u] ?? (FONT_UNITS.has(u) ? 2 * fontPx : 0));
    }
    const [a, b, c, d] = ctm;
    const scale = Math.max(Math.hypot(a, b), Math.hypot(c, d), 1);
    rx += 3 * lengths * scale + 1;
    ry += 3 * lengths * scale + 1;
  }
  return [rx, ry];
}

type Paint = (this: CanvasRenderingContext2D, ...args: unknown[]) => void;

/**
 * Paints `draw` (an original paint method of the context) with the `fill` or `stroke` style; a pattern of a `Strip`
 * as HTML requires (see `Strip`). The layer of a non-plain paint covers the area of repetitions within the canvas grown
 * by the paint's reach (`reachOf`), so a shadow or a filter sees the pattern past the canvas edge too.
 */
function paintStrip(
  skia: SkiaCanvas, createPattern: (this: CanvasRenderingContext2D, image: unknown, repetition: string) => unknown,
  ctx: CanvasRenderingContext2D, which: "fillStyle" | "strokeStyle", draw: () => void,
): void {
  if ((ctx as unknown as Record<symbol, boolean>)[MAY_STRIP] !== true) {
    draw();
    return;
  }
  const style = ctx[which];
  const strip = typeof style === "object" ? strips.get(style) : undefined;
  if (strip === undefined) {
    draw();
    return;
  }
  const ctm = affineOf(ctx.getTransform());
  ctx.save();
  try {
    if (plainPaint(ctx)) {
      if (!clipToArea(skia, ctx, ctm, strip)) return;
      ctx[which] = strip.twin;
      draw();
      return;
    }
    const inv = inverse(ctm);
    if (inv === null) return;
    // The layer: the canvas grown by the reach, cut to the area's device bounds (at least one pixel: a paint with
    // nothing of the pattern still composites, e.g. `destination-in`).
    const [rx, ry] = reachOf(ctx, ctm);
    const grown = [-rx, -ry, ctx.canvas.width + rx, ctx.canvas.height + ry] as const;
    const toDevice = times(ctm, strip.matrix);
    const area = areaOf(strip, toDevice, grown);
    if (area === null) return;
    const [ax0, ay0, ax1, ay1] = area;
    const [a, b, c, d, e, f] = toDevice;
    const dx = [ax0, ax1, ax0, ax1].map((x, i) => a * x + c * (i < 2 ? ay0 : ay1) + e);
    const dy = [ax0, ax1, ax0, ax1].map((x, i) => b * x + d * (i < 2 ? ay0 : ay1) + f);
    const ox = Math.floor(Math.max(grown[0], Math.min(...dx)));
    const oy = Math.floor(Math.max(grown[1], Math.min(...dy)));
    const width = Math.max(1, Math.ceil(Math.min(grown[2], Math.max(...dx))) - ox);
    const height = Math.max(1, Math.ceil(Math.min(grown[3], Math.max(...dy))) - oy);
    const toLayer: Affine = [1, 0, 0, 1, -ox, -oy];
    const lctm = times(toLayer, ctm);
    const layer = new skia.Canvas(width, height, { gpu: false });
    const lc = layer.getContext("2d");
    lc.imageSmoothingEnabled = ctx.imageSmoothingEnabled;
    lc.imageSmoothingQuality = ctx.imageSmoothingQuality;
    lc.setTransform(...lctm);
    if (!clipToArea(skia, lc, lctm, strip)) return;
    // The pattern's picture in layer space: a `repeat` pattern of its image with its matrix and the paint's transform,
    // painted at identity (its own pattern: a canvas records its shaders by reference, so the twin stays untouched).
    const device = createPattern.call(lc, strip.source, "repeat") as CanvasPattern;
    device.setTransform(...times(lctm, strip.matrix));
    lc.setTransform(...IDENTITY);
    lc.fillStyle = device;
    lc.fillRect(0, 0, width, height);
    // A pattern of a canvas is sampled by nearest neighbour: one to one in device space, the layer's own pixels.
    const picture = createPattern.call(ctx, layer, "no-repeat") as CanvasPattern;
    picture.setTransform(...times(inv, [1, 0, 0, 1, ox, oy]));
    ctx[which] = picture;
    draw();
  } finally {
    ctx[which] = style;
    ctx.restore();
  }
}

/**
 * Set on a context once its `filter` was given a value with `blur()`: only such a context reads its filter and style at
 * a paint call (`blurredShader`; a read flushes `skia-canvas`'s queued drawing, so the others keep their batching).
 */
const MAY_BLUR = Symbol("oxtrope.mayBlur");
const BLUR = /\bblur\(/i;

/**
 * Whether a paint of `ctx` with its `which` style is a shader paint (a pattern or a gradient style) with `blur()` in
 * the context's filter. `skia-canvas` blurs such a paint's coverage, not its colours (a picture shader too), where the
 * Filter Effects spec blurs the paint's picture; `drawImage` and plain colours blur as the spec says.
 */
function blurredShader(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, which: "fillStyle" | "strokeStyle"): boolean {
  if ((ctx as unknown as Record<symbol, boolean>)[MAY_BLUR] !== true || !BLUR.test(String(ctx.filter))) return false;
  const style = ctx[which];
  return style instanceof skia.CanvasPattern || style instanceof skia.CanvasGradient;
}

/** Whether the paint call `name(...args)` paints the current default path (`fill()`, `fill(rule)`, `stroke()`). */
const ofCurrentPath = (skia: SkiaCanvas, name: string, args: readonly unknown[]): boolean =>
  (name === "fill" || name === "stroke") && !(args[0] instanceof skia.Path2D);

/** The context state a paint method reads beyond its style and transform, by the kind of method. */
const LINE_STATE = ["lineWidth", "lineCap", "lineJoin", "miterLimit", "lineDashOffset"] as const;

/**
 * Composite operations that change the destination outside the source too (where the source is transparent black):
 * a layer of these covers the whole grown canvas. Every other operation leaves such pixels as they are.
 */
const UNBOUNDED_OPS: ReadonlySet<string> = new Set(["copy", "source-in", "source-out", "destination-in", "destination-atop"]);

/**
 * An upper bound of what the paint call `name(...args)` draws, in device space (`[x0, y0, x1, y1]`); `"empty"` for a
 * current path with no verb; `null` when there is none to give (a non-finite value, a current path built under more
 * than one transform): the rectangle or the `Path2D`'s bounds (canvas text paints its glyphs' path, ./canvas-text.ts,
 * whose bounds hold the glyphs' outlines, the ink box of its metrics) in user space mapped through `ctm`, or the
 * current path's device bounds (`pathBounds`); a stroke grown by half the line width it is drawn with (`drawnStroke`) times the
 * larger of the miter limit and √2 (miter joins and square caps), in user space (for the current path: that pad
 * times the Frobenius norm of `ctm`, which bounds its largest scale).
 */
function paintBounds(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, name: string, args: readonly unknown[],
                     ctm: Affine): [number, number, number, number] | "empty" | null {
  const [a, b, c, d, e, f] = ctm;
  const pad = name.startsWith("stroke")
    // The width the stroke is drawn with: a thin one is widened (`strokeOnce`), its miter spikes reach further.
    ? drawnStroke(ctx.lineWidth, ctm)[0] / 2 * Math.max(ctx.miterLimit, Math.SQRT2) : 0;
  if (ofCurrentPath(skia, name, args)) {
    const device = pathBounds(skia, ctx);
    if (device === null || device === "empty") return device;
    const p = pad * Math.hypot(a, b, c, d);
    const out: [number, number, number, number] = [device[0] - p, device[1] - p, device[2] + p, device[3] + p];
    return out.every(Number.isFinite) ? out : null;
  }
  let box: [number, number, number, number];
  if (name === "fillRect" || name === "strokeRect") {
    const [x, y, w, h] = args.map(Number) as [number, number, number, number];
    box = [Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)];
  } else {
    const { left, top, right, bottom } = (args[0] as { bounds: { left: number; top: number; right: number; bottom: number } }).bounds;
    box = [left, top, right, bottom];
  }
  box = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
  const xs = [box[0], box[2]].flatMap((x) => [box[1], box[3]].map((y) => a * x + c * y + e));
  const ys = [box[0], box[2]].flatMap((x) => [box[1], box[3]].map((y) => b * x + d * y + f));
  const out: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  return out.every(Number.isFinite) ? out : null;
}

/**
 * A shader paint with `blur()` (`blurredShader`) as the Filter Effects spec draws it: the paint's picture first, on a
 * layer with the paint's transform, style, line or text state and smoothing, and no filter, shadow, alpha or
 * composite operation (`draw` paints there, through `paintStrip`); then the layer drawn one to one at identity by
 * `drawImage` on `ctx`, which applies the context's filter, shadow, `globalAlpha`, composite operation and clip, as
 * for any image. The layer covers the canvas grown by the paint's reach (`reachOf`, so the blur reaches what the paint
 * draws past the canvas edge); for a composite operation that leaves the destination outside the source as it is,
 * only the part of it within the paint's device bounds grown by the reach (`paintBounds`), and a paint with nothing
 * there draws nothing. `fill()`/`stroke()` of the current default path replay it on the layer (`replay`, each verb
 * under the transform it was called under). Costs one layer per such paint call; other paints take none.
 */
function paintBlurred(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, which: "fillStyle" | "strokeStyle", name: string,
                      args: readonly unknown[], draw: (layer: CanvasRenderingContext2D) => void): void {
  const ctm = affineOf(ctx.getTransform());
  const [rx, ry] = reachOf(ctx, ctm).map(Math.ceil) as [number, number];
  let [x0, y0, x1, y1] = [-rx, -ry, ctx.canvas.width + rx, ctx.canvas.height + ry];
  const bounds = UNBOUNDED_OPS.has(ctx.globalCompositeOperation) ? null : paintBounds(skia, ctx, name, args, ctm);
  if (bounds === "empty") return;
  if (bounds !== null) {
    x0 = Math.max(x0, Math.floor(bounds[0] - rx));
    y0 = Math.max(y0, Math.floor(bounds[1] - ry));
    x1 = Math.min(x1, Math.ceil(bounds[2] + rx));
    y1 = Math.min(y1, Math.ceil(bounds[3] + ry));
    if (x1 <= x0 || y1 <= y0) return;
  }
  const layer = new skia.Canvas(x1 - x0, y1 - y0, { gpu: false });
  filterLayers.count++;
  filterLayers.pixels += (x1 - x0) * (y1 - y0);
  const lc = layer.getContext("2d");
  lc.imageSmoothingEnabled = ctx.imageSmoothingEnabled;
  lc.imageSmoothingQuality = ctx.imageSmoothingQuality;
  const copy = (keys: readonly string[]): void => {
    const from = ctx as unknown as Record<string, unknown>;
    const to = lc as unknown as Record<string, unknown>;
    for (const key of keys) to[key] = from[key];
  };
  if (name.startsWith("stroke")) {
    copy(LINE_STATE);
    lc.setLineDash(ctx.getLineDash());
  }
  const toLayer: Affine = [1, 0, 0, 1, -x0, -y0];
  if (ofCurrentPath(skia, name, args)) replay(ctx, lc, toLayer);
  lc.setTransform(...times(toLayer, ctm));
  (lc as unknown as Record<string, unknown>)[which] = ctx[which];
  draw(lc);
  ctx.save();
  try {
    ctx.setTransform(...IDENTITY);
    ctx.drawImage(layer, x0, y0);
  } finally {
    ctx.restore();
  }
}

/** The layers taken by canvas texts with colour glyphs under a state that is not plain (for tests). */
export const colorTextLayers = { count: 0 };

/**
 * A canvas text with colour glyphs (./canvas-text.ts) as the one drawing operation HTML makes of a
 * `fillText`/`strokeText`, under a context state that is not plain (another composite operation, a shadow, a filter or
 * `globalAlpha` below 1, which would otherwise act on each glyph's paints apart): `draw` paints the whole text,
 * outlines with the context's style (through `paintStrip`, as a paint call does) and colour glyphs with their own
 * paints, on a layer with the context's style, line state and smoothing and no filter, shadow, alpha or composite
 * operation; then the layer is drawn one to one at identity by `drawImage` on `ctx`, which applies the context's
 * filter, shadow, `globalAlpha`, composite operation and clip, as for any image. The layer is cut as `paintBlurred`'s
 * (`user`: the box of what the text paints in user space, a stroke's grown by the pad `paintBounds` uses). Costs one
 * layer per such call; a plain state draws on the context itself.
 */
function paintOnLayer(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, which: "fillStyle" | "strokeStyle",
                      user: readonly [number, number, number, number] | null,
                      draw: (layer: CanvasRenderingContext2D, toLayer: Affine) => void): void {
  const ctm = affineOf(ctx.getTransform());
  let device: [number, number, number, number] | null = null;
  if (user !== null) {
    const pad = which === "strokeStyle" ? drawnStroke(ctx.lineWidth, ctm)[0] / 2 * Math.max(ctx.miterLimit, Math.SQRT2) : 0;
    const box = [user[0] - pad, user[1] - pad, user[2] + pad, user[3] + pad] as const;
    const [a, b, c, d, e, f] = ctm;
    const xs = [box[0], box[2]].flatMap((x) => [box[1], box[3]].map((y) => a * x + c * y + e));
    const ys = [box[0], box[2]].flatMap((x) => [box[1], box[3]].map((y) => b * x + d * y + f));
    device = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    if (!device.every(Number.isFinite)) device = null;
  }
  const [rx, ry] = reachOf(ctx, ctm).map(Math.ceil) as [number, number];
  let [x0, y0, x1, y1] = [-rx, -ry, ctx.canvas.width + rx, ctx.canvas.height + ry];
  if (device !== null && !UNBOUNDED_OPS.has(ctx.globalCompositeOperation)) {
    x0 = Math.max(x0, Math.floor(device[0] - rx));
    y0 = Math.max(y0, Math.floor(device[1] - ry));
    x1 = Math.min(x1, Math.ceil(device[2] + rx));
    y1 = Math.min(y1, Math.ceil(device[3] + ry));
    if (x1 <= x0 || y1 <= y0) return;
  }
  const layer = new skia.Canvas(x1 - x0, y1 - y0, { gpu: false });
  colorTextLayers.count++;
  const lc = layer.getContext("2d");
  lc.imageSmoothingEnabled = ctx.imageSmoothingEnabled;
  lc.imageSmoothingQuality = ctx.imageSmoothingQuality;
  const from = ctx as unknown as Record<string | symbol, unknown>;
  const to = lc as unknown as Record<string | symbol, unknown>;
  if (which === "strokeStyle") {
    for (const key of LINE_STATE) to[key] = from[key];
    lc.setLineDash(ctx.getLineDash());
  }
  to[MAY_STRIP] = from[MAY_STRIP];
  to[which] = from[which];
  draw(lc, [1, 0, 0, 1, -x0, -y0]);
  ctx.save();
  try {
    ctx.setTransform(...IDENTITY);
    ctx.drawImage(layer, x0, y0);
  } finally {
    ctx.restore();
  }
}

/** Whether canvas text may paint its colour glyphs' paints on the context itself: a plain paint at `globalAlpha` 1. */
const plainText = (ctx: CanvasRenderingContext2D): boolean => plainPaint(ctx) && ctx.globalAlpha === 1;

/**
 * `createPattern(image, repetition)` per HTML: the image argument is checked first (`usable`: a "bad" image gives
 * `null`), then `skia-canvas` checks the repetition (`SyntaxError`). Both sources go through the premultiplied
 * `Image` of `patternImage`. A pattern whose repetition is not `repeat` paints as HTML requires (`Strip`): the paint
 * methods with the fill style (`fill`, `fillRect`; `fillText` paints through `fill`) and the stroke style (`stroke`,
 * `strokeRect`; `strokeText` through `stroke`) go through `paintStrip`, and the pattern's `setTransform` reaches its
 * twin.
 */
function patchCreatePattern(skia: SkiaCanvas): void {
  const proto = skia.CanvasRenderingContext2D.prototype as CanvasRenderingContext2D & Record<symbol, boolean>;
  const PATCHED = Symbol.for("oxtrope.createPattern");
  if (proto[PATCHED] === true) return;
  const { value: createPattern } = Object.getOwnPropertyDescriptor(proto, "createPattern") as {
    value: (this: CanvasRenderingContext2D, image: unknown, ...rest: unknown[]) => unknown;
  };
  // Reads a `setTransform` argument list as the context does (one parser): through a scratch context.
  const scratch = new skia.Canvas(1, 1, { gpu: false }).getContext("2d");
  Object.defineProperty(proto, "createPattern", {
    configurable: true, writable: true, enumerable: false,
    value: function (this: CanvasRenderingContext2D, image: unknown, ...rest: unknown[]): unknown {
      if (!usable(skia, image, "createPattern")) return null;
      const source = patternImage(skia, image);
      const pattern = createPattern.call(this, source, ...rest);
      const repetition = repetitionOf(rest);
      if (repetition === "repeat-x" || repetition === "repeat-y" || repetition === "no-repeat") {
        const twin = createPattern.call(this, source, "repeat") as CanvasPattern;
        strips.set(pattern as object, { source, twin, repetition, width: image.width, height: image.height, matrix: IDENTITY });
      }
      return pattern;
    },
  });
  const patternProto = skia.CanvasPattern.prototype as CanvasPattern & Record<symbol, boolean>;
  const { value: setTransform } = Object.getOwnPropertyDescriptor(patternProto, "setTransform") as {
    value: (this: CanvasPattern, ...args: unknown[]) => void;
  };
  Object.defineProperty(patternProto, "setTransform", {
    configurable: true, writable: true, enumerable: false,
    value: function (this: CanvasPattern, ...args: unknown[]): void {
      setTransform.apply(this, args);
      const strip = strips.get(this);
      if (strip === undefined) return;
      (scratch.setTransform as (...a: unknown[]) => void)(...args);
      strip.matrix = affineOf(scratch.getTransform());
      setTransform.apply(strip.twin, args);
    },
  });
  const paints: readonly ["fillStyle" | "strokeStyle", readonly string[]][] = [
    ["fillStyle", ["fill", "fillRect"]],
    ["strokeStyle", ["stroke", "strokeRect"]],
  ];
  for (const which of ["fillStyle", "strokeStyle"] as const) {
    const { get, set } = Object.getOwnPropertyDescriptor(proto, which) as {
      get: (this: CanvasRenderingContext2D) => unknown;
      set: (this: CanvasRenderingContext2D, style: unknown) => void;
    };
    Object.defineProperty(proto, which, {
      configurable: true, enumerable: false, get,
      set(this: CanvasRenderingContext2D, style: unknown): void {
        if (typeof style === "object" && style !== null && strips.has(style)) {
          (this as unknown as Record<symbol, boolean>)[MAY_STRIP] = true;
        }
        set.call(this, style);
      },
    });
  }
  const { get: getFilter, set: setFilter } = Object.getOwnPropertyDescriptor(proto, "filter") as {
    get: (this: CanvasRenderingContext2D) => unknown;
    set: (this: CanvasRenderingContext2D, value: unknown) => void;
  };
  Object.defineProperty(proto, "filter", {
    configurable: true, enumerable: false, get: getFilter,
    set(this: CanvasRenderingContext2D, value: unknown): void {
      setFilter.call(this, value);
      if (BLUR.test(String(value))) (this as unknown as Record<symbol, boolean>)[MAY_BLUR] = true;
    },
  });
  const create = createPattern as (this: CanvasRenderingContext2D, image: unknown, repetition: string) => unknown;
  for (const [which, names] of paints) {
    for (const name of names) {
      const { value: original } = Object.getOwnPropertyDescriptor(proto, name) as { value: Paint };
      const paint: Paint = which === "strokeStyle"
        ? function (this: CanvasRenderingContext2D, ...args: unknown[]): void { strokeOnce(skia, this, name, args, () => { original.apply(this, args); }); }
        : original;
      Object.defineProperty(proto, name, {
        configurable: true, writable: true, enumerable: false,
        value: function (this: CanvasRenderingContext2D, ...args: unknown[]): void {
          if (blurredShader(skia, this, which)) {
            paintBlurred(skia, this, which, name, args, (lc) => { paintStrip(skia, create, lc, which, () => { paint.apply(lc, args); }); });
            return;
          }
          paintStrip(skia, create, this, which, () => { paint.apply(this, args); });
        },
      });
    }
  }
  proto[PATCHED] = true;
}

/** Just over 1 device px: Skia draws a stroke whose device widths are both at most 1 px as a hairline. */
const PAST_HAIRLINE = 1.001;

/**
 * The line width a stroke is drawn with, and the factor its alpha takes, by the thin-stroke rule (`thinStroke`,
 * `@oxtrope/2d`): `[lineWidth, 1]` for a stroke drawn at its own width; a mask's width with its alpha unchanged (the
 * mask scales the coverage).
 */
function drawnStroke(lineWidth: number, ctm: Affine): [number, number] {
  const thin = thinStroke(lineWidth, ctm);
  if (thin.kind === "plain") return [lineWidth, 1];
  if (thin.kind === "mask") return [lineWidth * thin.widen * PAST_HAIRLINE, 1];
  return [lineWidth / thin.thinnest * PAST_HAIRLINE, thin.thinnest / PAST_HAIRLINE];
}

/** Set while a thin stroke's coverage mask is drawn: its stroke is drawn as it is (`strokeOnce`). */
let inMask = false;

/**
 * HTML "trace the path": a stroke is one shape, filled once with the nonzero rule. `skia-canvas` in CPU mode draws a
 * stroke of at most 1 device px as a Skia hairline, segment by segment, which blends an overlap of one path twice, and
 * its outline drops out below a quarter of a device px; such a stroke is drawn by the thin-stroke rule (`thinStroke`):
 * a uniform one just past the hairline with `globalAlpha` scaled, any other through its coverage mask
 * (`strokeThroughMask`). `name(...args)` is the stroke call, `draw` its original method.
 */
function strokeOnce(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, name: string, args: readonly unknown[], draw: () => void): void {
  if (inMask) {
    draw();
    return;
  }
  const ctm = affineOf(ctx.getTransform());
  const thin = thinStroke(ctx.lineWidth, ctm);
  if (thin.kind === "plain") {
    draw();
    return;
  }
  if (thin.kind === "mask") {
    strokeThroughMask(skia, ctx, name, args, ctm, thin);
    return;
  }
  const [width, alpha] = drawnStroke(ctx.lineWidth, ctm);
  ctx.save();
  try {
    ctx.lineWidth = width;
    ctx.globalAlpha *= alpha;
    draw();
  } finally {
    ctx.restore();
  }
}

/** The most samples of one strip of a thin stroke's coverage mask of more than one device row (`strokeThroughMask`). */
const STRIP_SAMPLES = 1 << 22;

/**
 * A thin stroke through its coverage mask: over the stroke's device bounds (`paintBounds`, within the canvas grown by
 * the paint's reach), the stroke drawn opaque at `sx` × `sy` samples per device px (powers of two), at its width times
 * `widen` and just past the hairline, and halved by Skia down to one coverage value per device px, strip by strip; the
 * stroke style painted `source-in` over that coverage with alpha one over the widening (through `paintStrip`); then
 * that picture drawn one to one at identity by `drawImage` on `ctx`, which applies the context's filter, shadow,
 * `globalAlpha`, composite operation and clip, as for any image (for a composite operation that changes the destination
 * outside the source, from a layer of the whole grown canvas). Costs a canvas per strip and per halving, all drawn by
 * Skia; other strokes take none.
 */
function strokeThroughMask(skia: SkiaCanvas, ctx: CanvasRenderingContext2D, name: string, args: readonly unknown[], ctm: Affine,
                           { sx, sy, widen }: { sx: number; sy: number; widen: number }): void {
  const inv = inverse(ctm);
  if (inv === null) return;
  const [rx, ry] = reachOf(ctx, ctm).map(Math.ceil) as [number, number];
  const grown = [-rx, -ry, ctx.canvas.width + rx, ctx.canvas.height + ry] as const;
  const bounds = paintBounds(skia, ctx, name, args, ctm);
  if (bounds === "empty") return;
  const [bx0, by0, bx1, by1] = bounds ?? grown;
  const mx0 = Math.max(grown[0], Math.floor(bx0) - 1);
  const my0 = Math.max(grown[1], Math.floor(by0) - 1);
  const mw = Math.min(grown[2], Math.ceil(bx1) + 1) - mx0;
  const mh = Math.min(grown[3], Math.ceil(by1) + 1) - my0;
  if (mw <= 0 || mh <= 0) return;
  // The coverage, one value per device px, made strip by strip of whole device rows (at most `STRIP_SAMPLES` samples
  // each, unless one row is more): the stroke in opaque white on a canvas of the strip's samples, with its line (and
  // state at the drawn width, then halved along x and y by the "low" filter (bilinear at pixel centres: each
  // halving the exact mean of two samples) down to the strip's device px.
  const coverage = new skia.Canvas(mw, mh, { gpu: false });
  const rows = Math.max(1, Math.floor(STRIP_SAMPLES / (mw * sx * sy)));
  let drawn = widen;
  for (let y = 0; y < mh; y += rows) {
    const h = Math.min(rows, mh - y);
    const samples = new skia.Canvas(mw * sx, h * sy, { gpu: false });
    const sc = samples.getContext("2d");
    const from = ctx as unknown as Record<string, unknown>;
    const to = sc as unknown as Record<string, unknown>;
    for (const key of LINE_STATE) to[key] = from[key];
    sc.setLineDash(ctx.getLineDash());
    const toSamples: Affine = [sx, 0, 0, sy, -mx0 * sx, -(my0 + y) * sy];
    if (ofCurrentPath(skia, name, args)) replay(ctx, sc, toSamples);
    const sctm = times(toSamples, ctm);
    sc.setTransform(...sctm);
    // Just past the hairline in sample space too: the coverage is scaled back by the whole widening.
    const thinnest = ctx.lineWidth * widen * singularValues(sctm[0], sctm[1], sctm[2], sctm[3])[0];
    drawn = widen * Math.max(1, PAST_HAIRLINE / thinnest);
    sc.lineWidth = ctx.lineWidth * drawn;
    sc.strokeStyle = "#ffffff";
    inMask = true;
    try {
      (sc as unknown as Record<string, (...a: unknown[]) => void>)[name]?.(...args);
    } finally {
      inMask = false;
    }
    let strip = samples;
    for (let [w, sh] = [mw * sx, h * sy]; w > mw || sh > h;) {
      // Both axes at once where both are still above: the exact mean of four samples.
      [w, sh] = [w > mw ? w / 2 : w, sh > h ? sh / 2 : sh];
      const half = new skia.Canvas(w, sh, { gpu: false });
      const hc = half.getContext("2d");
      hc.imageSmoothingEnabled = true;
      hc.imageSmoothingQuality = "low";
      hc.drawImage(strip, 0, 0, w, sh);
      strip = half;
    }
    coverage.getContext("2d").drawImage(strip, 0, y);
  }
  // The stroke style painted through the coverage (scaled back by the widening), over the mask's bounds.
  const cc = coverage.getContext("2d");
  cc.imageSmoothingEnabled = ctx.imageSmoothingEnabled;
  cc.imageSmoothingQuality = ctx.imageSmoothingQuality;
  cc.globalCompositeOperation = "source-in";
  cc.globalAlpha = 1 / drawn;
  cc.setTransform(...times([1, 0, 0, 1, -mx0, -my0], ctm));
  cc.fillStyle = ctx.strokeStyle;
  const [a, b, c, d, e, f] = inv;
  const corner = (x: number, y: number): [number, number] => [a * x + c * y + e, b * x + d * y + f];
  cc.beginPath();
  cc.moveTo(...corner(mx0, my0));
  cc.lineTo(...corner(mx0 + mw, my0));
  cc.lineTo(...corner(mx0 + mw, my0 + mh));
  cc.lineTo(...corner(mx0, my0 + mh));
  cc.closePath();
  cc.fill();
  // An operation that changes the destination outside the source sees the whole grown canvas.
  let [picture, px0, py0] = [coverage, mx0, my0];
  if (UNBOUNDED_OPS.has(ctx.globalCompositeOperation)) {
    [picture, px0, py0] = [new skia.Canvas(grown[2] - grown[0], grown[3] - grown[1], { gpu: false }), grown[0], grown[1]];
    picture.getContext("2d").drawImage(coverage, mx0 - px0, my0 - py0);
  }
  ctx.save();
  try {
    ctx.setTransform(...IDENTITY);
    ctx.drawImage(picture, px0, py0);
  } finally {
    ctx.restore();
  }
}

/** `document.createElement(tag)`: only `canvas`; any other element is a usage error. */
const createElement = (tag: unknown): InstanceType<CanvasClass> => {
  if (!ready) throw usageError("document.createElement before the host set up the runtime");
  if (typeof tag !== "string" || tag.toLowerCase() !== "canvas")
    throw usageError(`document.createElement(${JSON.stringify(tag)}): only "canvas" exists without a browser`);
  return new (ensureInstalled().BareCanvas)();
};

const createElementNS = (namespace: unknown, tag: unknown): InstanceType<CanvasClass> => {
  if (namespace !== XHTML)
    throw usageError(`document.createElementNS(${JSON.stringify(namespace)}, ...): only the XHTML namespace exists`);
  return createElement(tag);
};

const define = (target: object, name: string, value: unknown): void => {
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
};

/** The getter `defineLazy` made for each global. */
const lazyGetters = new Map<string, () => unknown>();

/** Defines `name` as `value` if its `defineLazy` getter is still in place. */
const fillLazy = (target: object, name: string, value: unknown): void => {
  const lazy = lazyGetters.get(name);
  if (lazy !== undefined && Object.getOwnPropertyDescriptor(target, name)?.get === lazy) define(target, name, value);
};

/** Defines `name` as a getter that runs `load`, which must `fillLazy` it. */
const defineLazy = (target: object, name: string, load: () => unknown): void => {
  const get = (): unknown => load();
  lazyGetters.set(name, get);
  Object.defineProperty(target, name, {
    configurable: true,
    enumerable: false,
    get,
    set(value: unknown) {
      define(target, name, value);
    },
  });
};

/**
 * Defines `document`, `HTMLCanvasElement`, `ImageData` and `Path2D`, deferring `skia-canvas` (./skia.ts)
 * until a scene creates a canvas or reads one of the Canvas 2D globals. Once per process, by `installRuntime`, before
 * the entry.
 */
export function installCanvas(): void {
  ready = true;
  const g = globalThis;
  define(g, "document", Object.freeze(Object.assign(new EventTarget(), { createElement, createElementNS })));
  if (installed !== undefined) {
    define(g, "HTMLCanvasElement", installed.BareCanvas);
    define(g, "ImageData", installed.ImageData);
    define(g, "Path2D", installed.Path2D);
    return;
  }
  defineLazy(g, "HTMLCanvasElement", () => ensureInstalled().BareCanvas);
  defineLazy(g, "ImageData", () => ensureInstalled().ImageData);
  defineLazy(g, "Path2D", () => ensureInstalled().Path2D);
  if (!hookRegistered) {
    hookRegistered = true;
    onSkiaCanvasLoaded((skia) => { initCanvas(skia); });
  }
}
