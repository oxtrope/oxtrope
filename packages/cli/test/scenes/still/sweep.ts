// The glyphs of the `SweepGlyphs` engine test scene, shared
// by the scene (index.tsx) and still.test.ts, which computes Oxtrope's expected value of every pixel from them. The
// font is Oxtrope's own `crates/oxtrope-compositor/src/fonts/testdata/sweep.ttf` (`make-sweep.py`, whose `SWEEPS`
// table this one follows): each glyph a square of 1000 units filled by one COLRv1 sweep paint centered at (500, 500).

export type Spread = "pad" | "repeat" | "reflect";
/** A straight `[r, g, b, a]` color, each in [0, 1]. */
type Rgba = readonly [number, number, number, number];
export interface SweepGlyph {
  readonly ch: string;
  readonly spread: Spread;
  /** The font's angles: counter-clockwise degrees from +x, y up. */
  readonly start: number;
  readonly end: number;
  readonly stops: readonly (readonly [number, Rgba])[];
  /** The paint is mirrored in x about the center. */
  readonly mirrored: boolean;
}

const RED: Rgba = [1, 0, 0, 1];
const GREEN: Rgba = [0, 1, 0, 1];
const BLUE: Rgba = [0, 0, 1, 1];
const RED_BLUE = [[0, RED], [1, BLUE]] as const;

export const SWEEP_GLYPHS: readonly SweepGlyph[] = [
  { ch: "a", spread: "pad", start: 45, end: 135, stops: RED_BLUE, mirrored: false },
  { ch: "b", spread: "repeat", start: 45, end: 135, stops: RED_BLUE, mirrored: false },
  { ch: "c", spread: "reflect", start: 45, end: 135, stops: RED_BLUE, mirrored: false },
  { ch: "d", spread: "pad", start: 135, end: 45, stops: RED_BLUE, mirrored: false },
  { ch: "e", spread: "repeat", start: 0, end: 180, stops: [[0.25, RED], [0.5, GREEN], [0.75, BLUE]], mirrored: false },
  { ch: "f", spread: "pad", start: 300, end: 420, stops: [[0, RED], [1, [0, 0, 1, 0]]], mirrored: false },
  { ch: "g", spread: "pad", start: 45, end: 135, stops: RED_BLUE, mirrored: true },
];

/** The font size (px per em, so 10 units per px) and the cell: the 100 px square with a margin. */
export const SWEEP_SIZE = 100;
export const SWEEP_CELL = 120;
