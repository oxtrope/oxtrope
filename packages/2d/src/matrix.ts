// 2D affine matrices as in CSS `matrix(a, b, c, d, e, f)`: a point (x, y) maps to (a·x + c·y + e, b·x + d·y + f).
// `Group` matrices compose with their ancestors in JS; Rust knows no layout.

export type Matrix = readonly [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** `m · n`: `n` applied first. */
export function multiply(m: Matrix, n: Matrix): Matrix {
  const a = m[0], b = m[1], c = m[2], d = m[3];
  const a2 = n[0], b2 = n[1], c2 = n[2], d2 = n[3], e2 = n[4], f2 = n[5];
  return [a * a2 + c * b2, b * a2 + d * b2, a * c2 + c * d2, b * c2 + d * d2, a * e2 + c * f2 + m[4], b * e2 + d * f2 + m[5]];
}

export const translate = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
export const scale = (x: number, y: number): Matrix => [x, 0, 0, y, 0, 0];
/** Clockwise in a y-down space, in degrees, as CSS `rotate()`. */
export const rotate = (deg: number): Matrix => {
  const r = (deg * Math.PI) / 180;
  const cos = Math.cos(r);
  const sin = Math.sin(r);
  return [cos, sin, -sin, cos, 0, 0];
};
/** CSS `skewX()`, in degrees. */
export const skewX = (deg: number): Matrix => [1, 0, Math.tan((deg * Math.PI) / 180), 1, 0, 0];

export function invert(m: Matrix): Matrix | null {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

export const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/** Whether `m` keeps rectangles axis-aligned without rotating them (no rotation and no skew: b = c = 0). */
export const axisAligned = (m: Matrix): boolean => Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9;

/**
 * Whether `m` maps rectangles to axis-aligned rectangles exactly: no rotation other than quarter turns, no skew
 * (b = c = 0, or a = d = 0); mirroring allowed.
 */
export const rectilinear = (m: Matrix): boolean =>
  axisAligned(m) || (Math.abs(m[0]) < 1e-9 && Math.abs(m[3]) < 1e-9);

/** `m` with entries within 1e-9 of 0 or ±1 set to them, so an unturned layer keeps exact identities. */
export const snap = (m: Matrix): Matrix =>
  m.map((x) => (Math.abs(x) < 1e-9 ? 0 : Math.abs(Math.abs(x) - 1) < 1e-9 ? Math.sign(x) : x)) as unknown as Matrix;

export const isIdentity = (m: Matrix): boolean => m.every((v, i) => v === IDENTITY[i]);

/** A box: `[x0, y0, x1, y1]`. */
export type Box = readonly [number, number, number, number];

/** The axis-aligned bounds of the rectangle `[0, 0, w, h]` (or `box`) under `m`. */
export function bounds(m: Matrix, box: Box): Box {
  const [x0, y0, x1, y1] = box;
  const [a, b, c, d, e, f] = m;
  const xa = a * x0 + c * y0 + e, xb = a * x1 + c * y0 + e, xc = a * x0 + c * y1 + e, xd = a * x1 + c * y1 + e;
  const ya = b * x0 + d * y0 + f, yb = b * x1 + d * y0 + f, yc = b * x0 + d * y1 + f, yd = b * x1 + d * y1 + f;
  return [Math.min(xa, xb, xc, xd), Math.min(ya, yb, yc, yd), Math.max(xa, xb, xc, xd), Math.max(ya, yb, yc, yd)];
}

export const intersect = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
export const union = (a: Box, b: Box): Box => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
export const empty = (b: Box): boolean => !(b[2] > b[0] && b[3] > b[1]);
/** The unit square [0,1]² → the box `b`. */
export const unitTo = (b: Box): Matrix => [b[2] - b[0], 0, 0, b[3] - b[1], b[0], b[1]];
/** The box `b` → the unit square [0,1]² (`b` not empty). */
export const toUnit = (b: Box): Matrix => [1 / (b[2] - b[0]), 0, 0, 1 / (b[3] - b[1]), -b[0] / (b[2] - b[0]), -b[1] / (b[3] - b[1])];

/** A number for SVG and the packet: at most 6 decimals, no `-0`, no exponent. */
export function fmt(n: number): string {
  if (Number.isInteger(n)) return String(n);
  // Millionths by one multiplication, whose error below 2^43 is at most 2^-10: away from a half it rounds as `toFixed`
  // does, and the quotient of two integers is the double nearest to that decimal.
  const millionths = n * 1e6;
  const whole = Math.round(millionths);
  if (Math.abs(millionths) < 2 ** 43 && Math.abs(Math.abs(millionths - whole) - 0.5) > 0.002) return whole === 0 ? "0" : String(whole / 1e6);
  const v = Number(n.toFixed(6));
  return Object.is(v, -0) ? "0" : String(v);
}

export const svgMatrix = (m: Matrix): string =>
  `matrix(${fmt(m[0])},${fmt(m[1])},${fmt(m[2])},${fmt(m[3])},${fmt(m[4])},${fmt(m[5])})`;

// ---- Projective (3×3) maps ----

/**
 * A projective map `[a, b, c, d, e, f, g, h, i]`: a point (x, y) maps to ((a·x + c·y + e) / w, (b·x + d·y + f) / w) with
 * w = g·x + h·y + i; the first six are CSS `matrix()`. Only points with w > 0 are drawn (in front of the viewer).
 */
export type Projective = readonly [number, number, number, number, number, number, number, number, number];

/** `m` as a projective map (w = 1). */
export const lift = (m: Matrix): Projective => [m[0], m[1], m[2], m[3], m[4], m[5], 0, 0, 1];

/** Whether `p` is affine (g = h = 0, i = 1): then `affinePart(p)` is the whole map. */
export const isAffine = (p: Projective): boolean => p[6] === 0 && p[7] === 0 && p[8] === 1;

export const affinePart = (p: Projective): Matrix => [p[0], p[1], p[2], p[3], p[4], p[5]];

/** `m · n`: `n` applied first. */
export function multiply3(m: Projective, n: Projective): Projective {
  const [a, b, c, d, e, f, g, h, i] = m;
  const [a2, b2, c2, d2, e2, f2, g2, h2, i2] = n;
  // As 3×3 matrices [[a, c, e], [b, d, f], [g, h, i]].
  return [
    a * a2 + c * b2 + e * g2, b * a2 + d * b2 + f * g2,
    a * c2 + c * d2 + e * h2, b * c2 + d * d2 + f * h2,
    a * e2 + c * f2 + e * i2, b * e2 + d * f2 + f * i2,
    g * a2 + h * b2 + i * g2, g * c2 + h * d2 + i * h2, g * e2 + h * f2 + i * i2,
  ];
}

/**
 * The exact inverse (the adjugate over the determinant): its w is 1 / (the forward w), so it is positive exactly where
 * the forward map's is. `null` when singular.
 */
export function invert3(p: Projective): Projective | null {
  const [a, b, c, d, e, f, g, h, i] = p;
  const det = a * (d * i - f * h) - c * (b * i - f * g) + e * (b * h - d * g);
  if (!Number.isFinite(det) || det === 0) return null;
  const adj: Projective = [
    d * i - f * h, -(b * i - f * g), -(c * i - e * h), a * i - e * g, c * f - e * d, -(a * f - e * b),
    b * h - d * g, -(a * h - c * g), a * d - c * b,
  ];
  return adj.map((v) => v / det) as unknown as Projective;
}

/** `p` divided by its largest absolute entry: the same map, numbers near 1 (a positive factor keeps w's sign). */
export function normalized3(p: Projective): Projective {
  const k = Math.max(...p.map(Math.abs));
  return k === 0 || !Number.isFinite(k) ? p : (p.map((v) => v / k) as unknown as Projective);
}

/** w of `p` at (x, y). */
export const wAt = (p: Projective, x: number, y: number): number => p[6] * x + p[7] * y + p[8];

/** (x, y) under `p` (w > 0 assumed). */
export function apply3(p: Projective, x: number, y: number): [number, number] {
  const w = wAt(p, x, y);
  return [(p[0] * x + p[2] * y + p[4]) / w, (p[1] * x + p[3] * y + p[5]) / w];
}

/** The linear part of `p` at (x, y) (its Jacobian, w > 0 assumed) as a `Matrix` with e = f = 0. */
export function jacobian(p: Projective, x: number, y: number): Matrix {
  const w = wAt(p, x, y);
  const [X, Y] = apply3(p, x, y);
  return [(p[0] - X * p[6]) / w, (p[1] - Y * p[6]) / w, (p[2] - X * p[7]) / w, (p[3] - Y * p[7]) / w, 0, 0];
}

/** The largest singular value of the linear part of `m`: the most it stretches a length. */
export function stretch(m: Matrix): number {
  const [a, b, c, d] = m;
  const s = a * a + b * b + c * c + d * d;
  const det = a * d - b * c;
  return Math.sqrt((s + Math.sqrt(Math.max(0, s * s - 4 * det * det))) / 2);
}

/** A convex polygon: its corners in order. */
export type Polygon = readonly (readonly [number, number])[];

/**
 * The part of the rectangle `box` (in the map's source px) that `p` draws inside `frame` (output px): cut by w ≥ ε (in
 * front of the viewer; ε a millionth of the largest |w| at the corners) and by the four sides of `frame`, each a
 * half-plane linear in the source px (X ≥ x0 ⇔ (a·x + c·y + e) − x0·w ≥ 0 where w > 0). Sutherland–Hodgman; empty = not
 * drawn.
 */
export function visiblePart(p: Projective, box: Box, frame: Box): Polygon {
  const [x0, y0, x1, y1] = box;
  let poly: [number, number][] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const eps = 1e-6 * Math.max(...poly.map(([x, y]) => Math.abs(wAt(p, x, y))));
  const [a, b, c, d, e, f, g, h, i] = p;
  // Each half-plane as (u, v, k): u·x + v·y + k ≥ 0.
  const planes: [number, number, number][] = [
    [g, h, i - eps],
    [a - frame[0] * g, c - frame[0] * h, e - frame[0] * i],
    [frame[2] * g - a, frame[2] * h - c, frame[2] * i - e],
    [b - frame[1] * g, d - frame[1] * h, f - frame[1] * i],
    [frame[3] * g - b, frame[3] * h - d, frame[3] * i - f],
  ];
  for (const [u, v, k] of planes) {
    const next: [number, number][] = [];
    for (let n = 0; n < poly.length; n++) {
      const s = poly[n] as [number, number];
      const t = poly[(n + 1) % poly.length] as [number, number];
      const ds = u * s[0] + v * s[1] + k;
      const dt = u * t[0] + v * t[1] + k;
      if (ds >= 0) next.push(s);
      if ((ds >= 0) !== (dt >= 0)) {
        const r = ds / (ds - dt);
        next.push([s[0] + r * (t[0] - s[0]), s[1] + r * (t[1] - s[1])]);
      }
    }
    poly = next;
    if (poly.length < 3) return [];
  }
  return poly;
}

/** The bounds of a polygon's corners (not empty). */
export function polygonBounds(poly: Polygon): Box {
  const xs = poly.map((q) => q[0]);
  const ys = poly.map((q) => q[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
