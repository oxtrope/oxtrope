// The cells of the `Gradients` engine test scene, shared by the scene (index.tsx) and still.test.ts, which computes
// Oxtrope's expected value of every pixel from them. Colors are `rgba(r, g, b, a)` so the test reads them without a CSS
// parser. Each cell is a 16 × 16 `Group` in a row.

type Stop = { readonly offset: number; readonly color: string };
export type GradientFill =
  | { readonly from: readonly [number, number]; readonly to: readonly [number, number]; readonly stops: readonly Stop[] }
  | { readonly center: readonly [number, number]; readonly radius: number; readonly stops: readonly Stop[] }
  | { readonly center: readonly [number, number]; readonly angle: number; readonly stops: readonly Stop[] };

export interface GradientCell {
  readonly fill: GradientFill;
  /** The cell `Group`'s `transform.rotate` about its center (degrees, clockwise). */
  readonly rotate?: number;
  /** A white stroke of this width and corners of radius 4: only the cell's middle 8 × 8 px are checked. */
  readonly stroke?: number;
  /** Offsets near which the color jumps (a hard edge), left out of the check besides a conic's seam at 0. */
  readonly edges?: readonly number[];
}

export const GRADIENT_CELL = 16;

export const GRADIENT_CELLS: readonly GradientCell[] = [
  // Linear, a fade to a transparent stop of another color: straight interpolation, pad at both ends.
  { fill: { from: [2, 3], to: [13, 12], stops: [{ offset: 0.1, color: "rgba(255, 0, 0, 1)" }, { offset: 0.9, color: "rgba(0, 0, 255, 0)" }] } },
  // Radial, three stops, half alpha in the middle.
  { fill: { center: [7, 9], radius: 7.5, stops: [
    { offset: 0.2, color: "rgba(255, 220, 0, 1)" }, { offset: 0.6, color: "rgba(0, 128, 255, 0.5)" }, { offset: 1, color: "rgba(20, 20, 20, 1)" },
  ] } },
  // Conic from straight up, clockwise.
  { fill: { center: [8, 8], angle: 0, stops: [{ offset: 0, color: "rgba(0, 0, 0, 1)" }, { offset: 1, color: "rgba(255, 0, 0, 1)" }] } },
  // Conic from 45°, off-center: pad before the first and after the last stop, a hard edge at 0.5, alpha changes.
  { fill: { center: [5, 10], angle: 45, stops: [
    { offset: 0.1, color: "rgba(255, 0, 0, 1)" }, { offset: 0.5, color: "rgba(0, 0, 255, 0.25)" }, { offset: 0.5, color: "rgba(0, 200, 0, 1)" },
    { offset: 0.8, color: "rgba(250, 250, 0, 0.5)" },
  ] }, edges: [0.5] },
  // A conic turns with its box: the cell's Group is turned a quarter.
  { fill: { center: [8, 4], angle: 0, stops: [{ offset: 0, color: "rgba(0, 0, 0, 1)" }, { offset: 1, color: "rgba(255, 0, 0, 1)" }] }, rotate: 90 },
  // An offset below the one before counts as it: the stop at 0.3 after two at 0.4 starts the last run at 0.4.
  { fill: { from: [0, 0], to: [16, 0], stops: [
    { offset: 0.1, color: "rgba(255, 0, 0, 1)" }, { offset: 0.4, color: "rgba(0, 0, 255, 0.5)" }, { offset: 0.4, color: "rgba(0, 200, 0, 1)" },
    { offset: 0.3, color: "rgba(250, 250, 0, 1)" }, { offset: 0.9, color: "rgba(10, 20, 30, 0.6)" },
  ] }, edges: [0.4] },
  // Points stay box px when a stroke insets the filled rectangle.
  { fill: { from: [0, 0], to: [16, 0], stops: [{ offset: 0, color: "rgba(0, 0, 0, 1)" }, { offset: 1, color: "rgba(0, 255, 0, 1)" }] }, stroke: 2 },
];
