// The texts of the `TextRuns` engine test scene, shared by the scene
// (index.tsx) and still.test.ts, which computes where each glyph and each query marker must be from the font tables.
// The fonts are Oxtrope's own `crates/oxtrope-compositor/src/fonts/testdata/runs.ttf` ("BF Runs") and
// `runs-tall.ttf` ("BF Runs Tall") (`make-runs.py`): every glyph a box from 20 units after its origin to 20 units before
// its advance, from the baseline to 500 units above it; one kerning pair, `A V` (−100 units on `A`).
import type { TextProps } from "@oxtrope/2d";

/** One `Text` of the scene: its box origin in the frame and its props. */
export interface RunsText {
  readonly x: number;
  readonly y: number;
  readonly props: TextProps;
}

const BASE = { family: "'BF Runs'", size: 20 } as const;

export const RUNS_TEXTS: readonly RunsText[] = [
  // One line in two fonts: "ab" in "BF Runs" 20 px (red), then "ab" in "BF Runs Tall" 10 px (blue), "fi" (a ligature).
  {
    x: 10, y: 4,
    props: {
      text: [{ text: "ab", color: "#ff0000" }, { text: "ab", font: { family: "'BF Runs Tall'", size: 10 }, color: "#0000ff" }, { text: " fi" }],
      font: BASE, color: "#000000",
    },
  },
  // Wrapped at 60 px across the runs: "aa " in "BF Runs" 20 px, "bb" in "BF Runs Tall" 30 px and "a" (the word "bba"
  // across two runs stays whole on the second line, which grows by the tall run's box), centred.
  {
    x: 40, y: 40,
    props: {
      text: [{ text: "aa ", color: "#ff0000" }, { text: "bb", font: { family: "'BF Runs Tall'", size: 30 }, color: "#0000ff" }, { text: "a", color: "#ff0000" }],
      font: BASE, color: "#000000", wrap: 60, align: "center",
    },
  },
  // The kerning pair `A V` across a font change ("V" in "BF Runs Tall" 10 px) is drawn without kerning...
  {
    x: 10, y: 110,
    props: { text: [{ text: "A", color: "#ff0000" }, { text: "V", font: { family: "'BF Runs Tall'", size: 10 }, color: "#0000ff" }], font: BASE, color: "#000000" },
  },
  // ...and across a color change, with it.
  {
    x: 10, y: 140,
    props: { text: [{ text: "A", color: "#ff0000" }, { text: "V", color: "#0000ff" }], font: BASE, color: "#000000" },
  },
  // "a a" with 5 px letter spacing is drawn 12 + 5 + 12 + 2 × 5 = 39 px wide (none after the last "a"), so it
  // fits `wrap: 43` on one line.
  {
    x: 10, y: 170,
    props: { text: "a a", font: { ...BASE, letterSpacing: 5 }, color: "#000000", wrap: 43 },
  },
  // "aab" with −27 px letter spacing, centred: each "a" advances 12 − 27 = −15 px, so the pen runs right to left
  // and every glyph is drawn apart (the line's advances sum to −16 px; the SVG chunk is anchored by their extent).
  {
    x: 10, y: 200,
    props: { text: "aab", font: { ...BASE, letterSpacing: -27 }, color: "#000000", align: "center" },
  },
];

/** The queried clusters are marked by a green bar of this height, 1 px below the baseline, over the advance. */
export const MARK_H = 2;
export const RUNS_W = 160;
export const RUNS_H = 230;
