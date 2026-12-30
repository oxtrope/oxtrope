// `drawImage` of a source rectangle as HTML requires it. HTML, "drawImage": "When the filtering algorithm requires a
// pixel value from outside the source rectangle but inside the original image data, then the value from the original
// image data must be used. Thus, scaling an image in parts or in whole will have the same effect." skia-canvas 4.0.2
// draws every image rectangle with `SrcRectConstraint::Strict` (src/context.rs `draw_image`): its filter clamps to the
// source rectangle. Here the whole image is drawn, mapped so that the source rectangle lands on the destination, under
// a clip to the destination. The filter is Oxtrope's choice where HTML leaves it to the user agent: bilinear filtering
// of premultiplied pixels at pixel centres, without mipmaps, which is what skia-canvas's "low" filter does on a
// premultiplied source (test/chrome2d/cases.ts `expected` checks it). With a shadow, a filter or an unbounded composite
// operation the draw is skia-canvas's own: a clip would change what those touch outside the image. A draw that scales
// the image down at `imageSmoothingQuality` "medium" or "high" first reduces it by Oxtrope's box filter
// (./downscale.ts), then draws the reduced image by the same rules.
import type { Canvas, CanvasRenderingContext2D } from "skia-canvas";
import { affineOf } from "./current-path.ts";
import { reducedSource } from "./downscale.ts";
import type { SkiaCanvas } from "./skia.ts";

/** What the shim needs of a source: its size and the object skia-canvas's own `drawImage` takes. */
export interface Source {
  readonly width: number;
  readonly height: number;
  /** A canvas holding the source's premultiplied pixels, or a `skia-canvas` image. */
  readonly drawable: () => unknown;
  /** The canvas whose premultiplied pixels the downscale filter reads (`drawable`'s, for both sources). */
  readonly canvas: () => Canvas;
  /** An immutable source (a `BareImage`): its reduced images are kept while it lives. */
  readonly key?: object;
}

type Native = (this: CanvasRenderingContext2D, image: unknown, ...coords: number[]) => void;

/**
 * Composite operations that change the destination where the source is transparent (HTML, "compositing": the
 * image is composited as if infinite, transparent black outside it): a clip would keep them from clearing there.
 */
const UNBOUNDED = new Set(["source-in", "source-out", "destination-in", "destination-atop", "copy"]);

/** Whether a CSS colour skia-canvas reports is fully transparent. */
function transparent(color: unknown): boolean {
  if (typeof color !== "string") return false;
  const s = color.replace(/\s+/g, "").toLowerCase();
  return s === "transparent" || /^rgba\(\d+,\d+,\d+,0(\.0+)?\)$/.test(s) || /^#[0-9a-f]{6}00$/.test(s);
}

/** `drawImage(source, ...coords)` with HTML's source-rectangle rule (`native`: skia-canvas's `drawImage`). */
export function drawImageInSpec(ctx: CanvasRenderingContext2D, skia: SkiaCanvas, native: Native, source: Source,
                                coords: readonly number[]): void {
  if (ctx.imageSmoothingEnabled && ctx.imageSmoothingQuality !== "low" && coords.every(Number.isFinite)
      && (coords.length === 2 || coords.length === 4 || coords.length === 8)) {
    const reduced = downscaled(ctx, skia, source, coords);
    if (reduced === "nothing") return;
    if (reduced !== null) {
      drawInSpec(ctx, skia, native, reduced.source, reduced.coords);
      return;
    }
  }
  drawInSpec(ctx, skia, native, source, coords);
}

/**
 * The draw `coords` of `source` at "medium"/"high" as a draw of the reduced image (`reducedSource`) when it scales
 * the image down along either axis: the rectangles normalized and the source cut to the image as below (HTML), the
 * factors the destination's size over the source's times the length of the context's transform along each axis
 * (`reduction`), and the source rectangle in the reduced image's pixels. `null` when nothing shrinks; `"nothing"` for
 * an empty rectangle.
 */
function downscaled(ctx: CanvasRenderingContext2D, skia: SkiaCanvas, source: Source, coords: readonly number[]):
  { source: Source; coords: number[] } | "nothing" | null {
  const { width: iw, height: ih } = source;
  if (iw === 0 || ih === 0) return null;
  let [sx, sy, sw, sh, dx, dy, dw, dh] = coords.length === 8 ? coords as [number, number, number, number, number, number, number, number]
    : coords.length === 4 ? [0, 0, iw, ih, ...coords] as [number, number, number, number, number, number, number, number]
    : [0, 0, iw, ih, coords[0] ?? 0, coords[1] ?? 0, iw, ih];
  if (sw === 0 || sh === 0 || dw === 0 || dh === 0) return "nothing";
  if (sw < 0) [sx, sw] = [sx + sw, -sw];
  if (sh < 0) [sy, sh] = [sy + sh, -sh];
  if (dw < 0) [dx, dw] = [dx + dw, -dw];
  if (dh < 0) [dy, dh] = [dy + dh, -dh];
  const [kx, ky] = [dw / sw, dh / sh];
  const [a, b, c, d] = affineOf(ctx.getTransform());
  const rx = Math.min(1, kx * Math.hypot(a, b));
  const ry = Math.min(1, ky * Math.hypot(c, d));
  if (!(rx > 0 && ry > 0) || (rx === 1 && ry === 1)) return null;
  const x0 = Math.max(0, sx);
  const y0 = Math.max(0, sy);
  const x1 = Math.min(iw, sx + sw);
  const y1 = Math.min(ih, sy + sh);
  if (x1 <= x0 || y1 <= y0) return "nothing";
  dx += (x0 - sx) * kx;
  dy += (y0 - sy) * ky;
  const reduced = reducedSource(skia, source, rx, ry, [x0 * rx, y0 * ry, x1 * rx, y1 * ry]);
  return {
    source: reduced.source,
    coords: [x0 * rx - reduced.x, y0 * ry - reduced.y, (x1 - x0) * rx, (y1 - y0) * ry, dx, dy, (x1 - x0) * kx, (y1 - y0) * ky],
  };
}

/** `drawImage(source, ...coords)` by HTML's source-rectangle rule, without a downscale. */
function drawInSpec(ctx: CanvasRenderingContext2D, skia: SkiaCanvas, native: Native, source: Source,
                    coords: readonly number[]): void {
  const { width: iw, height: ih } = source;
  const shadow = (ctx.shadowBlur !== 0 || ctx.shadowOffsetX !== 0 || ctx.shadowOffsetY !== 0) && !transparent(ctx.shadowColor);
  // Only the 9-argument form has a source rectangle; nearest-neighbour sampling never reads outside it.
  if (coords.length !== 8 || !coords.every(Number.isFinite) || iw === 0 || ih === 0 || !ctx.imageSmoothingEnabled
      || UNBOUNDED.has(ctx.globalCompositeOperation) || ctx.filter !== "none" || shadow) {
    native.call(ctx, source.drawable(), ...coords);
    return;
  }
  // The rectangles normalized (no mirroring) and the source clipped to the image, the destination in proportion
  // (HTML, "drawImage").
  let [sx, sy, sw, sh, dx, dy, dw, dh] = coords as [number, number, number, number, number, number, number, number];
  if (sw === 0 || sh === 0 || dw === 0 || dh === 0) return;
  if (sw < 0) [sx, sw] = [sx + sw, -sw];
  if (sh < 0) [sy, sh] = [sy + sh, -sh];
  if (dw < 0) [dx, dw] = [dx + dw, -dw];
  if (dh < 0) [dy, dh] = [dy + dh, -dh];
  const kx = dw / sw;
  const ky = dh / sh;
  const x0 = Math.max(0, sx);
  const y0 = Math.max(0, sy);
  const x1 = Math.min(iw, sx + sw);
  const y1 = Math.min(ih, sy + sh);
  if (x1 <= x0 || y1 <= y0) return;
  dx += (x0 - sx) * kx;
  dy += (y0 - sy) * ky;
  [sx, sy, dw, dh] = [x0, y0, (x1 - x0) * kx, (y1 - y0) * ky];
  // The whole image, placed so that the source rectangle lands on the destination.
  const drawable = source.drawable();
  const whole = [0, 0, iw, ih, dx - sx * kx, dy - sy * ky, iw * kx, ih * ky];
  if (x0 === 0 && y0 === 0 && x1 === iw && y1 === ih) {
    native.call(ctx, drawable, ...whole);
    return;
  }
  const clip = new skia.Path2D();
  clip.rect(dx, dy, dw, dh);
  ctx.save();
  ctx.clip(clip);
  native.call(ctx, drawable, ...whole);
  ctx.restore();
}
