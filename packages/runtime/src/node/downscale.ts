// Oxtrope's downscale filter for `drawImage` at `imageSmoothingQuality` "medium" and "high". HTML leaves the filter to
// the user agent; this one is Oxtrope's own. Where a draw shrinks the image along an axis by a factor r < 1 (the
// destination's size over the source's, times the length of the context's transform along that axis), the image is
// first reduced along that axis onto a grid of pitch 1/r image px from its origin: each reduced pixel is the mean of
// the premultiplied pixels under its cell, each weighted by the area of it inside the cell (a box filter of the exact
// footprint; the last cell cut at the image's edge). The reduced image is then drawn by the bilinear filter of "low",
// at about one reduced pixel per device pixel. "medium" and "high" are the same filter. Because the grid is anchored at
// the image's origin, a source rectangle reduces to the same pixels as the whole image does, so scaling in parts or in
// whole has the same effect (HTML).
import type { Canvas } from "skia-canvas";
import type { Source } from "./draw-image.ts";
import type { SkiaCanvas } from "./skia.ts";

/** Reduced pixels kept beyond a source rectangle's cells on each side: the bilinear filter reads one past it. */
const MARGIN = 2;

/** Factor pairs remembered per immutable source (a `BareImage`), the most recent last. */
const FACTORS = 3;

/** A factor pair drawn from an immutable source, and its whole reduced image once the pair was drawn twice. */
interface Seen {
  readonly rx: number;
  readonly ry: number;
  /** Drawn at this pair before. */
  drawn: boolean;
  whole?: Source;
}
const seen = new WeakMap<object, Seen[]>();

/**
 * Drops the reduced images kept for `key` (a `BareImage` the `ResourceRegistry` evicted: its pixels are released, so
 * its reductions go too).
 */
export function dropReductions(key: object): void {
  seen.delete(key);
}

/** For tests: reductions made (a kept one is not made again) and the image px they read. */
export const reductions = { count: 0, pixels: 0 };

/**
 * The cells of a reduced axis from cell `from` to `to` (exclusive): per cell its first image px, its number of image
 * px and, from `start`, their weights in `weights` (each the length of the px inside the cell over the cell's length).
 */
function taps(from: number, to: number, r: number, n: number): { first: Int32Array; count: Int32Array; start: Int32Array; weights: Float64Array } {
  const cells = to - from;
  const first = new Int32Array(cells);
  const count = new Int32Array(cells);
  const start = new Int32Array(cells);
  const all: number[] = [];
  for (let i = from; i < to; i++) {
    const lo = r === 1 ? i : i / r;
    const hi = r === 1 ? i + 1 : Math.min((i + 1) / r, n);
    const p0 = Math.floor(lo);
    const p1 = Math.min(n, Math.ceil(hi));
    first[i - from] = p0;
    count[i - from] = Math.max(0, p1 - p0);
    start[i - from] = all.length;
    for (let p = p0; p < p1; p++) all.push((Math.min(p + 1, hi) - Math.max(p, lo)) / (hi - lo));
  }
  return { first, count, start, weights: Float64Array.from(all) };
}

/** Premultiplied RGBA8 pixels of an image's rectangle: `width` px a row, its top-left at image px (`x`, `y`). */
export interface Pixels {
  readonly data: Uint8Array;
  readonly x: number;
  readonly y: number;
  readonly width: number;
}

/**
 * The cells [i0, i1) × [j0, j1) of an `iw` × `ih` image reduced by `rx`, `ry`, read from `src` (which holds at least
 * the image px under those cells), as straight RGBA8 for `putImageData` (un-premultiplying a premultiplied 8-bit
 * value and premultiplying it again gives it back, so the canvas holds the rounded premultiplied means). Each image row
 * is reduced along x once, then summed into the cells it lies under.
 */
export function reducePixels(src: Pixels, iw: number, ih: number, rx: number, ry: number,
                             [i0, j0, i1, j1]: readonly [number, number, number, number]): Uint8ClampedArray {
  const w = i1 - i0;
  const h = j1 - j0;
  const xs = taps(i0, i1, rx, iw);
  const ys = taps(j0, j1, ry, ih);
  const { data, x: ox, y: oy, width: sw } = src;
  // One load per pixel: RGBA8 read as a little-endian 32-bit word (a copy when the bytes are not 4-byte aligned).
  const words = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, data.byteLength >> 2)
    : new Uint32Array(data.slice().buffer);
  const out = new Uint8ClampedArray(w * h * 4);
  const acc = new Float64Array(w * 4);
  const row = new Float64Array(w * 4);
  const { first: xFirst, count: xCount, start: xStart, weights: xWeights } = xs;
  let rowAt = -1;
  for (let j = 0; j < h; j++) {
    acc.fill(0);
    const end = (ys.start[j] ?? 0) + (ys.count[j] ?? 0);
    for (let t = ys.start[j] ?? 0, y = ys.first[j] ?? 0; t < end; t++, y++) {
      if (rowAt !== y) {
        const base = (y - oy) * sw - ox;
        for (let i = 0, q = 0; i < w; i++, q += 4) {
          let o = base + (xFirst[i] ?? 0);
          const stop = (xStart[i] ?? 0) + (xCount[i] ?? 0);
          let r = 0, g = 0, b = 0, a = 0;
          for (let u = xStart[i] ?? 0; u < stop; u++, o++) {
            const k = xWeights[u] ?? 0;
            const v = words[o] ?? 0;
            r += k * (v & 255);
            g += k * ((v >>> 8) & 255);
            b += k * ((v >>> 16) & 255);
            a += k * (v >>> 24);
          }
          row[q] = r;
          row[q + 1] = g;
          row[q + 2] = b;
          row[q + 3] = a;
        }
        rowAt = y;
      }
      const k = ys.weights[t] ?? 0;
      for (let q = 0; q < acc.length; q++) acc[q] = (acc[q] ?? 0) + k * (row[q] ?? 0);
    }
    // Rounding half up, as `Math.round` does for these non-negative values: `(x + 0.5) | 0`.
    let o = j * w * 4;
    for (let q = 0; q < acc.length; q += 4, o += 4) {
      const alpha = ((acc[q + 3] ?? 0) + 0.5) | 0;
      if (alpha === 0) continue;
      const s = 255 / alpha;
      out[o] = Math.min(alpha, (((acc[q] ?? 0) + 0.5) | 0)) * s + 0.5 | 0;
      out[o + 1] = Math.min(alpha, (((acc[q + 1] ?? 0) + 0.5) | 0)) * s + 0.5 | 0;
      out[o + 2] = Math.min(alpha, (((acc[q + 2] ?? 0) + 0.5) | 0)) * s + 0.5 | 0;
      out[o + 3] = alpha;
    }
  }
  return out;
}

/** A canvas over reduced pixels (straight RGBA8, `w` × `h`). */
function canvasOf(skia: SkiaCanvas, pixels: Uint8ClampedArray, w: number, h: number): Canvas {
  const canvas = new skia.Canvas(w, h, { gpu: false });
  canvas.getContext("2d").putImageData(new skia.ImageData(pixels, w, h), 0, 0);
  return canvas;
}

/**
 * The premultiplied pixels of the image px [x0, x1) × [y0, y1) of `canvas`: the rectangle copied at an integer offset
 * (`copy`, so the bytes are the canvas's own) into a scratch canvas, which is read whole.
 */
function pixelsOf(skia: SkiaCanvas, canvas: Canvas, [x0, y0, x1, y1]: readonly [number, number, number, number]): Pixels {
  const [w, h] = [x1 - x0, y1 - y0];
  let from = canvas;
  if (x0 !== 0 || y0 !== 0 || w !== canvas.width || h !== canvas.height) {
    from = new skia.Canvas(w, h, { gpu: false });
    const ctx = from.getContext("2d");
    ctx.globalCompositeOperation = "copy";
    ctx.drawImage(canvas, -x0, -y0);
  }
  const data = from.toBufferSync("raw", { colorType: "rgba", premultiplied: true });
  reductions.pixels += w * h;
  return { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), x: x0, y: y0, width: w };
}

/** The image px under the cells [i0, i1) × [j0, j1) of an `iw` × `ih` image reduced by `rx`, `ry`. */
const under = ([i0, j0, i1, j1]: readonly [number, number, number, number], iw: number, ih: number, rx: number, ry: number):
  [number, number, number, number] => [
  Math.max(0, Math.floor(i0 / rx)), Math.max(0, Math.floor(j0 / ry)),
  Math.min(iw, Math.ceil(i1 / rx)), Math.min(ih, Math.ceil(j1 / ry)),
];

/**
 * `source` reduced by `rx`, `ry` (each in (0, 1], not both 1) as a `Source` covering at least the cells of the
 * rectangle `cells` (reduced px) and `MARGIN` around them, and the place (`x`, `y`, reduced px) of that source in the
 * whole reduced image. Only the image px under those cells are read. An immutable source (`key`, a `BareImage`)
 * remembers its last `FACTORS` factor pairs: the second draw at a pair reduces the whole image and keeps it for later
 * draws at that pair (until `dropReductions`); a canvas is reduced at every draw (its pixels can change).
 */
export function reducedSource(skia: SkiaCanvas, source: Source, rx: number, ry: number,
                              cells: readonly [number, number, number, number]): { source: Source; x: number; y: number } {
  const { width: iw, height: ih, key } = source;
  const n = Math.ceil(iw * rx - 1e-9);
  const m = Math.ceil(ih * ry - 1e-9);
  let pair: Seen | undefined;
  if (key !== undefined) {
    const pairs = seen.get(key) ?? [];
    const at = pairs.findIndex((p) => p.rx === rx && p.ry === ry);
    pair = at >= 0 ? pairs.splice(at, 1)[0] : undefined;
    pair ??= { rx, ry, drawn: false };
    pairs.push(pair);
    if (pairs.length > FACTORS) pairs.shift();
    seen.set(key, pairs);
    if (pair.whole !== undefined) return { source: pair.whole, x: 0, y: 0 };
  }
  // The second draw of an immutable source at one pair: the whole reduced image, kept from now on.
  const whole = pair?.drawn === true;
  if (pair !== undefined) pair.drawn = true;
  const region: [number, number, number, number] = whole ? [0, 0, n, m] : [
    Math.max(0, Math.floor(cells[0]) - MARGIN), Math.max(0, Math.floor(cells[1]) - MARGIN),
    Math.min(n, Math.ceil(cells[2]) + MARGIN), Math.min(m, Math.ceil(cells[3]) + MARGIN),
  ];
  const pixels = pixelsOf(skia, source.canvas(), under(region, iw, ih, rx, ry));
  const [w, h] = [region[2] - region[0], region[3] - region[1]];
  const canvas = canvasOf(skia, reducePixels(pixels, iw, ih, rx, ry, region), w, h);
  reductions.count++;
  const reduced: Source = { width: w, height: h, drawable: () => canvas, canvas: () => canvas };
  if (whole && pair !== undefined) pair.whole = reduced;
  return { source: reduced, x: region[0], y: region[1] };
}
