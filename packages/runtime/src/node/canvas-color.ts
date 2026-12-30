// Canvas colour glyphs: a colour glyph arrives as the canvas calls that draw what SVG and `Text` draw for it (the
// native side maps the patched `usvg`'s node of a COLR glyph, an `SVG ` table document or a PNG bitmap,
// crates/oxtrope-compositor/src/fonts/color.rs), in the glyph's own space (font units, y down). `drawPicture` runs them
// on a context under a transform: fills and strokes of paths with colours and gradients (`createLinearGradient`,
// `createRadialGradient`, `createConicGradient`, their stops already unrolled where the gradient repeats, reflects or
// sweeps part of the turn), PNG images by `drawImage`, clips, and groups drawn on a layer of their own (device px,
// within the target) composited with their opacity and `globalCompositeOperation`. Paths, gradients and images are made
// once per glyph (per generation of the session's outline table) and reused by every draw.
import type { Canvas, CanvasGradient, CanvasRenderingContext2D, Path2D as SkiaPath2D } from "skia-canvas";
import type { CanvasColorDto, CanvasPaintDto, CanvasPaintOpDto } from "../../native/index.js";
import { times, type Affine } from "./current-path.ts";
import type { SkiaCanvas } from "./skia.ts";

type Ctx = CanvasRenderingContext2D;

/** A colour glyph ready to draw: its ops, with what each makes once (its path, its style). */
export interface ColorGlyph {
  readonly dto: CanvasColorDto;
  /** The bounds of what it paints, glyph space; `null`: nothing. */
  readonly bounds: readonly [number, number, number, number] | null;
  /** Why canvas refuses it (code 2 at a draw, with the reason); `null`: it draws. */
  readonly refusal: string | null;
  /** Per op, its path made at its first draw. */
  readonly paths: (SkiaPath2D | undefined)[];
  /** Per op, its gradient or colour made at its first draw. */
  readonly styles: (CanvasGradient | string | undefined)[];
  /** Per clip of each `begin` op, its path. */
  readonly clips: (SkiaPath2D[] | undefined)[];
  /** Per image, its premultiplied canvas made at its first draw. */
  readonly images: (Canvas | undefined)[];
}

/** A colour glyph's DTO as a `ColorGlyph` (nothing made yet). */
export function colorGlyph(dto: CanvasColorDto): ColorGlyph {
  const b = dto.bounds;
  return {
    dto, bounds: b?.length === 4 ? [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0, b[3] ?? 0] : null, refusal: dto.refusal ?? null,
    paths: [], styles: [], clips: [], images: [],
  };
}

const affine = (t: readonly number[] | undefined): Affine =>
  [t?.[0] ?? 1, t?.[1] ?? 0, t?.[2] ?? 0, t?.[3] ?? 1, t?.[4] ?? 0, t?.[5] ?? 0];

/** The device box of the glyph-space rectangle `b` under `m`. */
export function deviceBox(m: Affine, b: readonly [number, number, number, number]): [number, number, number, number] {
  const [a, bb, c, d, e, f] = m;
  const xs = [b[0], b[2], b[0], b[2]].map((x, i) => a * x + c * (i < 2 ? b[1] : b[3]) + e);
  const ys = [b[0], b[2], b[0], b[2]].map((x, i) => bb * x + d * (i < 2 ? b[1] : b[3]) + f);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function styleOf(t: Ctx, p: CanvasPaintDto): CanvasGradient | string {
  if (p.kind === "color") return p.color ?? "rgba(0, 0, 0, 0)";
  const a = p.p ?? [];
  const n = (i: number): number => a[i] ?? 0;
  const g = p.kind === "linear" ? t.createLinearGradient(n(0), n(1), n(2), n(3))
    : p.kind === "radial" ? t.createRadialGradient(n(0), n(1), n(2), n(3), n(4), n(5))
    : t.createConicGradient(n(0), n(1), n(2));
  for (const s of p.stops ?? []) g.addColorStop(Math.min(1, Math.max(0, s.offset)), s.color);
  return g;
}

/** A layer a `begin` op opened: the target it composites onto, where, and how. */
interface Frame {
  readonly parent: Ctx;
  readonly parentM: Affine;
  readonly layer: Canvas | null;
  readonly x: number;
  readonly y: number;
  readonly opacity: number;
  readonly blend: string;
  /** The clips were set on `parent` (under a `save`). */
  readonly clipped: boolean;
}

/** `drawImage(canvas, 0, 0)` by the rules of any `drawImage`, the image's reductions kept by `key` (./canvas.ts). */
export type ColorImageDraw = (ctx: Ctx, canvas: Canvas, key: object) => void;

/** Layers made by colour glyph groups and their pixels (for tests). */
export const colorLayers = { count: 0, pixels: 0 };

/**
 * Draws colour glyph `g` on `target` with `m` from the glyph's space to the target's device space. The target's own
 * state (clip, smoothing) is kept: each op sets what it paints with under a `save`/`restore`. A layer covers its group's
 * bounds within the target canvas; a group with nothing inside the target draws nothing.
 */
export function drawPicture(skia: SkiaCanvas, target: Ctx, m: Affine, g: ColorGlyph, drawImage: ColorImageDraw): void {
  const ops = g.dto.ops;
  let t = target;
  let M = m;
  const frames: Frame[] = [];
  /** `begin` ops skipped with their contents (a layer with nothing in the target), by depth. */
  let skip = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] as CanvasPaintOpDto;
    if (skip > 0) {
      if (op.op === "begin") skip++;
      else if (op.op === "end") skip--;
      continue;
    }
    switch (op.op) {
      case "begin": {
        const clips = op.clips ?? [];
        let paths = g.clips[i];
        if (paths === undefined) {
          paths = clips.map((c) => new skia.Path2D(c.d));
          g.clips[i] = paths;
        }
        if (clips.length > 0) {
          t.save();
          clips.forEach((c, k) => {
            t.setTransform(...times(M, affine(c.transform)));
            t.clip(paths[k] as SkiaPath2D, c.evenodd ? "evenodd" : "nonzero");
          });
        }
        if (op.layer !== true) {
          frames.push({ parent: t, parentM: M, layer: null, x: 0, y: 0, opacity: 1, blend: "source-over", clipped: clips.length > 0 });
          break;
        }
        const b = op.bounds;
        const box = b?.length === 4 ? deviceBox(M, [b[0] ?? 0, b[1] ?? 0, b[2] ?? 0, b[3] ?? 0]) : null;
        const x0 = Math.max(0, Math.floor((box?.[0] ?? 0) - 1));
        const y0 = Math.max(0, Math.floor((box?.[1] ?? 0) - 1));
        const x1 = Math.min(t.canvas.width, Math.ceil((box?.[2] ?? t.canvas.width) + 1));
        const y1 = Math.min(t.canvas.height, Math.ceil((box?.[3] ?? t.canvas.height) + 1));
        if (box === null || x1 <= x0 || y1 <= y0) {
          if (clips.length > 0) t.restore();
          skip = 1;
          break;
        }
        const layer = new skia.Canvas(x1 - x0, y1 - y0, { gpu: false });
        colorLayers.count++;
        colorLayers.pixels += (x1 - x0) * (y1 - y0);
        frames.push({ parent: t, parentM: M, layer, x: x0, y: y0, opacity: op.opacity ?? 1, blend: op.blend ?? "source-over", clipped: clips.length > 0 });
        t = layer.getContext("2d");
        M = times([1, 0, 0, 1, -x0, -y0], M);
        break;
      }
      case "end": {
        const f = frames.pop();
        if (f === undefined) break;
        t = f.parent;
        M = f.parentM;
        if (f.layer !== null) {
          t.save();
          t.setTransform(1, 0, 0, 1, 0, 0);
          t.globalAlpha = f.opacity;
          t.globalCompositeOperation = f.blend as Ctx["globalCompositeOperation"];
          t.drawImage(f.layer, f.x, f.y);
          t.restore();
        }
        if (f.clipped) t.restore();
        break;
      }
      case "fill":
      case "stroke": {
        let path = g.paths[i];
        if (path === undefined) {
          path = new skia.Path2D(op.d ?? "");
          g.paths[i] = path;
        }
        let style = g.styles[i];
        if (style === undefined) {
          style = styleOf(t, op.paint ?? { kind: "color" });
          g.styles[i] = style;
        }
        t.save();
        t.setTransform(...times(M, affine(op.transform)));
        if (op.op === "fill") {
          t.fillStyle = style;
          t.fill(path, op.evenodd === true ? "evenodd" : "nonzero");
        } else {
          t.strokeStyle = style;
          t.lineWidth = op.width ?? 1;
          t.lineCap = (op.cap ?? "butt") as Ctx["lineCap"];
          t.lineJoin = (op.join ?? "miter") as Ctx["lineJoin"];
          t.miterLimit = op.miterLimit ?? 4;
          t.setLineDash(op.dash ?? []);
          t.lineDashOffset = op.dashOffset ?? 0;
          t.stroke(path);
        }
        t.restore();
        break;
      }
      case "image": {
        const k = op.index ?? 0;
        let image = g.images[k];
        if (image === undefined) {
          const dto = g.dto.images[k];
          if (dto === undefined) break;
          // Straight RGBA put on a canvas, which holds it premultiplied (the form `drawImage` reads).
          image = new skia.Canvas(dto.width, dto.height, { gpu: false });
          const data = new skia.ImageData(new Uint8ClampedArray(dto.rgba.buffer, dto.rgba.byteOffset, dto.rgba.byteLength), dto.width, dto.height);
          image.getContext("2d").putImageData(data, 0, 0);
          g.images[k] = image;
          // The canvas holds the pixels now: the DTO's copy goes.
          (dto as { rgba: Uint8Array }).rgba = new Uint8Array(0);
        }
        t.save();
        t.setTransform(...times(M, affine(op.transform)));
        // Oxtrope's choice for a bitmap glyph: its downscale filter where the strike shrinks, bilinear where it grows,
        // whatever the context's image smoothing (which is for images, not text); a nearest-neighbour rendering mode of
        // an `SVG ` image draws unsmoothed, as `Text` does.
        t.imageSmoothingEnabled = op.smooth !== false;
        t.imageSmoothingQuality = "high";
        drawImage(t, image, image);
        t.restore();
        break;
      }
      default:
        break;
    }
  }
}
