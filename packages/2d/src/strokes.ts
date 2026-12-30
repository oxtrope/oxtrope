// The thin-stroke rule for the native backend's layer bounds and the runtime's canvas: how a stroke is drawn under a
// transform, the same computation as the rasterizer's (`vendor/resvg/src/path.rs`, `thin_stroke`).

/** The most samples per device px along an axis of a thin stroke's coverage mask, a power of two. */
export const MAX_SAMPLES = 16;
/** A thin stroke whose thickest device width is at most this times its thinnest is uniform. */
const UNIFORM = 17 / 16;

/**
 * The singular values `[least, greatest]` of the linear part `[a, b, c, d]` of an affine: a stroke of width `w` is `w`
 * times the least device px thick across its thinnest segment direction and `w` times the greatest across its thickest.
 */
export function singularValues(a: number, b: number, c: number, d: number): [number, number] {
  const q = Math.hypot((a + d) / 2, (b - c) / 2);
  const r = Math.hypot((a - d) / 2, (b + c) / 2);
  return [Math.abs(q - r), q + r];
}

/** How a stroke is drawn by the thin-stroke rule. */
export type ThinStroke =
  | { readonly kind: "plain" }
  /** Widened so its thinnest device width is 1 px, its opacity times that thinnest width. */
  | { readonly kind: "uniform"; readonly thinnest: number }
  /** Through a coverage mask of `sx` × `sy` samples per device px, at its width times `widen`, its coverage over it. */
  | { readonly kind: "mask"; readonly sx: number; readonly sy: number; readonly widen: number };

/** The thin-stroke rule for a stroke of `width` under a transform whose linear part is `[a, b, c, d]`. */
export function thinStroke(width: number, linear: readonly number[]): ThinStroke {
  const [A = 0, B = 0, C = 0, D = 0] = linear;
  const [least, greatest] = singularValues(A, B, C, D);
  const [thinnest, thickest] = [width * least, width * greatest];
  if (!(thinnest > 0 && thinnest <= 1 && Number.isFinite(thickest))) return { kind: "plain" };
  if (thickest <= thinnest * UNIFORM) return { kind: "uniform", thinnest };
  if (thinnest === 1) return { kind: "plain" };
  // The fewest samples per px, powers of two along each axis (the smallest product, then the smaller larger factor,
  // then the smaller sx), that make the stroke at least 1 sample thick in every direction.
  let best: [number, number] | null = null;
  const key = ([x, y]: [number, number]): [number, number, number] => [x * y, Math.max(x, y), x];
  const less = (p: [number, number, number], q: [number, number, number]): boolean =>
    p[0] !== q[0] ? p[0] < q[0] : p[1] !== q[1] ? p[1] < q[1] : p[2] < q[2];
  for (let sy = 1; sy <= MAX_SAMPLES; sy *= 2)
    for (let sx = 1; sx <= MAX_SAMPLES; sx *= 2) {
      if (width * singularValues(A * sx, B * sy, C * sx, D * sy)[0] < 1) continue;
      if (best === null || less(key([sx, sy]), key(best))) best = [sx, sy];
    }
  if (best !== null) return { kind: "mask", sx: best[0], sy: best[1], widen: 1 };
  const n = MAX_SAMPLES;
  return { kind: "mask", sx: n, sy: n, widen: 1 / (width * singularValues(A * n, B * n, C * n, D * n)[0]) };
}

/**
 * How far (device px) the outline the rule draws for a stroke of `width` under `[a, b, c, d]` can reach past the
 * stroke's path: half its thickest drawn width times `corner` (the miter limit for miter joins, √2 for square caps or
 * 90° miter corners, else 1); 0 where it is drawn at its own width (the rasterizer's `thin_stroke_reach`).
 */
export function thinStrokeReach(width: number, linear: readonly number[], corner: number): number {
  const thin = thinStroke(width, linear);
  const drawn = thin.kind === "uniform" ? width / thin.thinnest : thin.kind === "mask" && thin.widen > 1 ? width * thin.widen : 0;
  if (drawn === 0) return 0;
  const [a = 0, b = 0, c = 0, d = 0] = linear;
  return 0.5 * drawn * singularValues(a, b, c, d)[1] * Math.max(1, corner);
}
