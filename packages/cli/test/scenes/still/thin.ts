// The cases of the `ThinStrokes` engine test scene, shared
// by the scene (index.tsx) and still.test.ts, which computes the coverage each line must keep. Each case
// is one line stroked under a non-uniform scale or a skew, thinner than 1 device px in some direction, at 20 sub-pixel
// offsets (`THIN_OFFSETS`), drawn by SVG (`Svg`, through the rasterizer) and by canvas (`stroke()`).

/** A cell: 40 × 24 px; the offsets are the columns, each case two rows (SVG, then canvas). */
export const THIN_CELL: readonly [number, number] = [40, 24];
export const THIN_OFFSETS = 20;

export interface ThinCase {
  /** The linear part `[a, b, c, d]` and translation `[e, f]` of the line's transform within its cell (SVG `matrix`). */
  readonly matrix: readonly [number, number, number, number, number, number];
  readonly width: number;
  /** The path in user units at offset `o` (10 + k / 20 device px: where the line crosses the measured column or row). */
  readonly d: (o: number) => string;
  /** Measured across a row (else down a column) at this cell coordinate. */
  readonly row: boolean;
  readonly at: number;
  /** The area the line covers of that column or row (its device width across the line over the cosine of its angle). */
  readonly area: number;
  /** How far the measured coverage may be from `area`, and SVG from canvas (default 0.03). */
  readonly tolerance?: number;
  /** Stroked with `THIN_GRADIENT` (else black). */
  readonly gradient?: boolean;
}

/** A gradient along x in user units, red at x 2, blue at x 38 (straight sRGB): `userSpaceOnUse`, `createLinearGradient`. */
export const THIN_GRADIENT = { x1: 2, x2: 38, from: "#ff0000", to: "#0000ff" } as const;

const cos30 = Math.cos(Math.PI / 6);
const sin30 = Math.sin(Math.PI / 6);

export const THIN_CASES: readonly ThinCase[] = [
  // Horizontal under scale(1, 0.1): 0.1 device px thick.
  { matrix: [1, 0, 0, 0.1, 0, 0], width: 1, d: (o) => `M 2 ${String(o * 10)} L 38 ${String(o * 10)}`, row: false, at: 20, area: 0.1 },
  // Vertical in the same scale: 1 device px thick (the average of both directions would give 0.55).
  { matrix: [1, 0, 0, 0.1, 0, 0], width: 1, d: (o) => `M ${String(o)} 20 L ${String(o)} 220`, row: true, at: 12, area: 1 },
  // One direction above 1 device px (scale 4 along x), the other at 0.1.
  { matrix: [4, 0, 0, 0.05, 0, 0], width: 2, d: (o) => `M 0.5 ${String(o * 20)} L 9.5 ${String(o * 20)}`, row: false, at: 20, area: 0.1 },
  // skewX by atan(4): a vertical line becomes a slope of 1 down per 4 across, 0.4 / √17 px thick, 0.1 px of a column;
  // it crosses column 20 at y = o.
  {
    matrix: [1, 0, 4, 1, 0, 0], width: 0.4,
    d: (o) => `M ${String(20 - 4 * o)} ${String(o - 4)} L ${String(20 - 4 * o)} ${String(o + 4)}`, row: false, at: 20, area: 0.1,
  },
  // A non-uniform scale turned by 30° about the cell's center: 0.1 px thick, 0.1 / cos 30° of a column.
  {
    matrix: [cos30, sin30, -0.1 * sin30, 0.1 * cos30, 20, 12], width: 1,
    d: (o) => `M -12 ${String((o - 12) * 10)} L 12 ${String((o - 12) * 10)}`, row: false, at: 20, area: 0.1 / cos30,
  },
  // The same line twice in one path: the stroke shape is their union, painted once.
  {
    matrix: [1, 0, 0, 0.1, 0, 0], width: 1,
    d: (o) => `M 2 ${String(o * 10)} L 38 ${String(o * 10)} M 2 ${String(o * 10)} L 38 ${String(o * 10)}`, row: false, at: 20, area: 0.1,
  },
  // 0.01 px under scale(1, 0.01): 16 samples per px leave it 0.16 samples thick, so it is widened in sample space and
  // its coverage divided back.
  {
    matrix: [1, 0, 0, 0.01, 0, 0], width: 1, d: (o) => `M 2 ${String(o * 100)} L 38 ${String(o * 100)}`, row: false, at: 20,
    area: 0.01, tolerance: 0.004,
  },
  // A gradient stroke through the mask (scale(1, 0.1)): the paint at each px as for any fill.
  {
    matrix: [1, 0, 0, 0.1, 0, 0], width: 1, d: (o) => `M 2 ${String(o * 10)} L 38 ${String(o * 10)}`, row: false, at: 20, area: 0.1,
    gradient: true,
  },
];

/** The offset of column `k`: where the line crosses the measured column or row, in cell px. */
export const thinOffset = (k: number): number => 10 + k / THIN_OFFSETS;

/**
 * The isolated group cells below the case rows (SVG only): a 0.1 px stroke with a sharp miter join (12°, miter limit
 * 10: widened to 1 device px its tip reaches about 4.8 px past the vertex, the stroke `usvg` measures 0.5 px) in
 * `<g opacity="0.5">` (cell 0) and alone with `stroke-opacity="0.5"` (cell 1): the two draw the same pixels.
 */
export const THIN_GROUP_CELL: readonly [number, number] = [32, 30];
export const THIN_GROUP_PATH = "M 2 8.1 L 20 10 L 2 11.9";
