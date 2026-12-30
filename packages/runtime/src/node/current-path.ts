// The current default path of a 2D context, kept in JS beside `skia-canvas`'s own: `skia-canvas` 4.0.2 exposes no
// current path, and a pattern or gradient `fill()`/`stroke()` with `blur()` in the filter draws its picture on a layer
// first (./canvas.ts `paintBlurred`), so the path is replayed there. HTML transforms a verb's points by the transform
// current when the verb is called, so each verb is kept with that transform, and the transform is tracked in JS:
// `translate`, `scale`, `rotate`, `transform`, `setTransform`, `resetTransform`, `save`, `restore`, `reset` and a size
// change of the canvas (which resets the context, HTML). The cost: each path verb and transform call of every context
// does one more JS function call and an array push (about 16 ns); nothing native, so `skia-canvas`'s queued drawing
// stays batched.
import type { Canvas, CanvasRenderingContext2D } from "skia-canvas";
import type { SkiaCanvas } from "./skia.ts";

/** A 2D affine matrix `[a, b, c, d, e, f]` (canvas order: x' = a·x + c·y + e, y' = b·x + d·y + f). */
export type Affine = readonly [number, number, number, number, number, number];
export const IDENTITY: Affine = [1, 0, 0, 1, 0, 0];
/** `p · q`: `q` first, then `p`. */
export const times = ([a, b, c, d, e, f]: Affine, [A, B, C, D, E, F]: Affine): Affine =>
  [a * A + c * B, b * A + d * B, a * C + c * D, b * C + d * D, a * E + c * F + e, b * E + d * F + f];
export const affineOf = (m: { a: number; b: number; c: number; d: number; e: number; f: number }): Affine => [m.a, m.b, m.c, m.d, m.e, m.f];

/**
 * The path verbs of a context (HTML `CanvasPath`, and `skia-canvas`'s `conicCurveTo`), each with its number of numeric
 * arguments: a verb's arguments are kept as the values it was called with (`kept`), so that a later change to an
 * argument object (a radii array) does not reach the replay.
 */
const VERBS: Readonly<Record<string, number>> = {
  moveTo: 2, lineTo: 2, bezierCurveTo: 6, quadraticCurveTo: 4, conicCurveTo: 5, arc: 5, arcTo: 5, ellipse: 7, rect: 4,
  roundRect: 4, closePath: 0,
};

/** A `roundRect` radius as `skia-canvas` reads it: a point with own `x` and `y` copied, anything else as it is. */
const radius = (n: unknown): unknown => {
  if (n === null || typeof n !== "object") return n;
  const p = n as { x?: unknown; y?: unknown };
  return Object.hasOwn(p, "x") && Object.hasOwn(p, "y") ? { x: p.x, y: p.y } : n;
};

/**
 * The arguments of a verb call as kept: the numeric ones converted (`+v`, as `skia-canvas` converts them), the
 * direction flag of `arc`/`ellipse` as a boolean, and the radii of `roundRect` copied (an array element by element).
 */
function kept(name: string, args: readonly unknown[]): unknown[] {
  const numeric = VERBS[name] ?? 0;
  return args.map((v, i) => {
    if (i < numeric) return Number(v);
    if (name === "roundRect") return Array.isArray(v) ? v.map(radius) : radius(v);
    return Boolean(v);
  });
}

/** Whether two transforms have the same six numbers. */
export const sameAffine = (p: Affine, q: Affine): boolean =>
  p === q || (p[0] === q[0] && p[1] === q[1] && p[2] === q[2] && p[3] === q[3] && p[4] === q[4] && p[5] === q[5]);

/** One context's current path: per verb the transform it was called under, its name and its arguments. */
interface Mirror {
  ctm: Affine;
  readonly stack: Affine[];
  /** Flat triples: transform, verb name, arguments. */
  readonly log: unknown[];
}

const MIRROR = Symbol("oxtrope.currentPath");
/** Set on a canvas once one of its contexts has a mirror (a size change resets its context, HTML). */
const MIRRORED = Symbol("oxtrope.mirrored");

type Owner = Record<symbol, Mirror | undefined>;

function mirrorOf(ctx: CanvasRenderingContext2D): Mirror {
  const owner = ctx as unknown as Owner;
  let m = owner[MIRROR];
  if (m === undefined) {
    m = { ctm: IDENTITY, stack: [], log: [] };
    owner[MIRROR] = m;
    (ctx.canvas as unknown as Record<symbol, boolean>)[MIRRORED] = true;
  }
  return m;
}

function clear(m: Mirror): void {
  m.ctm = IDENTITY;
  m.stack.length = 0;
  m.log.length = 0;
}

const finite = (args: readonly unknown[], n: number): boolean => {
  if (args.length < n) return false;
  for (let i = 0; i < n; i++) if (typeof args[i] !== "number" || !Number.isFinite(args[i])) return false;
  return true;
};

type Method = (this: CanvasRenderingContext2D, ...args: unknown[]) => unknown;

/**
 * Wraps the path verbs, `beginPath` and the transform and state methods of `skia-canvas`'s context so that each
 * context keeps its current path (`replay`, `pathBounds`). The original runs first: a call it throws on (an
 * `IndexSizeError` radius, a missing argument) is not kept. A transform call with arguments other than finite numbers
 * (a `DOMMatrix2DInit`, a value `skia-canvas` ignores) reads the context's transform back, which flushes its queue.
 */
export function installCurrentPath(skia: SkiaCanvas): void {
  const proto = skia.CanvasRenderingContext2D.prototype as unknown as Record<string, Method> & Record<symbol, boolean>;
  const PATCHED = Symbol.for("oxtrope.currentPath");
  if (proto[PATCHED] === true) return;
  const wrap = (name: string, after: (m: Mirror, ctx: CanvasRenderingContext2D, args: unknown[]) => void): void => {
    const original = proto[name] as Method;
    Object.defineProperty(proto, name, {
      configurable: true, writable: true, enumerable: false,
      value: function (this: CanvasRenderingContext2D, ...args: unknown[]): unknown {
        const out = original.apply(this, args);
        after(mirrorOf(this), this, args);
        return out;
      },
    });
  };
  const readBack = (m: Mirror, ctx: CanvasRenderingContext2D): void => {
    m.ctm = affineOf(ctx.getTransform());
  };
  // The verbs, the hot path: no closure between the call and the push.
  for (const name of Object.keys(VERBS)) {
    const original = proto[name] as Method;
    Object.defineProperty(proto, name, {
      configurable: true, writable: true, enumerable: false,
      value: function (this: CanvasRenderingContext2D, ...args: unknown[]): unknown {
        const out = original.apply(this, args);
        const m = (this as unknown as Owner)[MIRROR] ?? mirrorOf(this);
        m.log.push(m.ctm, name, kept(name, args));
        return out;
      },
    });
  }
  wrap("beginPath", (m) => { m.log.length = 0; });
  wrap("save", (m) => { m.stack.push(m.ctm); });
  wrap("restore", (m) => { m.ctm = m.stack.pop() ?? m.ctm; });
  wrap("reset", clear);
  wrap("resetTransform", (m) => { m.ctm = IDENTITY; });
  wrap("translate", (m, ctx, [x, y]) => {
    if (finite([x, y], 2)) m.ctm = times(m.ctm, [1, 0, 0, 1, x as number, y as number]);
    else readBack(m, ctx);
  });
  wrap("scale", (m, ctx, [x, y]) => {
    if (finite([x, y], 2)) m.ctm = times(m.ctm, [x as number, 0, 0, y as number, 0, 0]);
    else readBack(m, ctx);
  });
  wrap("rotate", (m, ctx, [angle]) => {
    if (finite([angle], 1)) {
      const [cos, sin] = [Math.cos(angle as number), Math.sin(angle as number)];
      m.ctm = times(m.ctm, [cos, sin, -sin, cos, 0, 0]);
    } else readBack(m, ctx);
  });
  wrap("transform", (m, ctx, args) => {
    if (args.length === 6 && finite(args, 6)) m.ctm = times(m.ctm, args as unknown as Affine);
    else readBack(m, ctx);
  });
  wrap("setTransform", (m, ctx, args) => {
    if (args.length === 6 && finite(args, 6)) m.ctm = args as unknown as Affine;
    else readBack(m, ctx);
  });
  // A size change resets the canvas's context to its default state (HTML; `skia-canvas`'s `resetSize`).
  const canvasProto = skia.Canvas.prototype as unknown as Record<symbol, boolean>;
  for (const side of ["width", "height"] as const) {
    const { get, set } = Object.getOwnPropertyDescriptor(canvasProto, side) as {
      get: (this: Canvas) => number; set: (this: Canvas, v: unknown) => void;
    };
    Object.defineProperty(canvasProto, side, {
      configurable: true, enumerable: false, get,
      set(this: Canvas, value: unknown): void {
        set.call(this, value);
        if ((this as unknown as Record<symbol, boolean>)[MIRRORED] === true) clear(mirrorOf(this.getContext("2d")));
      },
    });
  }
  proto[PATCHED] = true;
}

/**
 * Builds `ctx`'s current path on `target` (another context, empty path), each verb under `toTarget` times the
 * transform it was called under. Leaves `target`'s transform at the last one set.
 */
export function replay(ctx: CanvasRenderingContext2D, target: CanvasRenderingContext2D, toTarget: Affine): void {
  const { log } = mirrorOf(ctx);
  const verbs = target as unknown as Record<string, (...args: unknown[]) => void>;
  let last: Affine | undefined;
  for (let i = 0; i < log.length; i += 3) {
    const m = log[i] as Affine;
    if (last === undefined || !sameAffine(m, last)) {
      target.setTransform(...times(toTarget, m));
      last = m;
    }
    verbs[log[i + 1] as string]?.(...(log[i + 2] as unknown[]));
  }
}

/**
 * An upper bound of `ctx`'s current path in device space (`[x0, y0, x1, y1]`); `"empty"` for no verb; `null` when the
 * path was built under more than one transform (compared by their six numbers) (the caller then takes its whole area). A path under one transform is
 * built as a `Path2D` (exact bounds, arcs included) and its bounds mapped through that transform.
 */
export function pathBounds(skia: SkiaCanvas, ctx: CanvasRenderingContext2D): [number, number, number, number] | "empty" | null {
  const { log } = mirrorOf(ctx);
  if (log.length === 0) return "empty";
  const m = log[0] as Affine;
  const path = new skia.Path2D() as unknown as Record<string, (...args: unknown[]) => void> & { bounds: { left: number; top: number; right: number; bottom: number } };
  for (let i = 0; i < log.length; i += 3) {
    if (!sameAffine(log[i] as Affine, m)) return null;
    path[log[i + 1] as string]?.(...(log[i + 2] as unknown[]));
  }
  const { left, top, right, bottom } = path.bounds;
  const [a, b, c, d, e, f] = m;
  const xs = [left, right].flatMap((x) => [top, bottom].map((y) => a * x + c * y + e));
  const ys = [left, right].flatMap((x) => [top, bottom].map((y) => b * x + d * y + f));
  const out: [number, number, number, number] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  return out.every(Number.isFinite) ? out : null;
}
