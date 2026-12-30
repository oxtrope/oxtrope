// The texts of the `TextPaths` and `TextAxes` engine test scenes, shared by the scene (index.tsx) and still.test.ts. The
// fonts are Oxtrope's own
// `crates/oxtrope-compositor/src/fonts/testdata/axes.ttf` ("BF Axes", `make-axes.py`: axes `wdth` 50–200, `TALL`
// 0–100, which also raises the ascent through MVAR, and `slnt` -20–0, every glyph a box from 50 units after its
// origin) and `runs.ttf` ("BF Runs", `make-runs.py`).
import type { TextProps } from "@oxtrope/2d";

/**
 * `TextPaths`: each `Text` drawn in its cell of the left column and as `textPaths` in an `Svg` over the paths' `bounds`
 * in the right one. A `Text` may draw past its cell (the third one does, to the left): the origin and the gap leave room
 * for that, so the left half of the frame (`PATHS_CELL.w + PATHS_GAP` px) holds every pixel of the left column.
 */
export const PATHS_CELL = { w: 180, h: 110 } as const;
/** The cells' top-left corner in the left column; the right column is `PATHS_CELL.w + PATHS_GAP` px further right. */
export const PATHS_ORIGIN = { x: 40.25, y: 3.5 } as const;
export const PATHS_GAP = 60;

export const PATHS_TEXTS: readonly TextProps[] = [
  // Styled runs wrapping at 150 px, centred, with a shadow: variation axes on the `Text` and other ones on a run (which
  // replace them), a half-transparent run, and `V`, which "BF Axes" lacks, from the fallback face "BF Runs".
  {
    text: [{ text: "ab " }, { text: "Va", color: "#ff000080" }, { text: " bab", font: { variations: { wdth: 60 } } }],
    font: { family: "'BF Axes', 'BF Runs'", size: 30.3, variations: { wdth: 150, TALL: 50 } },
    color: "#102030", wrap: 150, align: "center", shadow: { blur: 4, color: "#0000ff80" },
  },
  // A string in one font, two lines, letter spacing, right-aligned in the cell.
  { text: "ab\nba", font: { family: "'BF Runs'", size: 17.7, letterSpacing: 1.3 }, color: "#0080ff", align: "right" },
  // Wider than its cell (200 px at wdth 200: five `a` of 36 px and a `b` of 20), right-aligned, so it and its shadow reach past the cell's left edge.
  { text: "aaaaab", font: { family: "'BF Axes'", size: 40, variations: { wdth: 200 } }, color: "#206020", align: "right", shadow: { blur: 8, color: "#ff8000" } },
];

/** `TextAxes`: "ab" in "BF Axes" at 100 px, one `Text` per row, each with a green bar under each queried cluster. */
export const AXES_SIZE = 100;
export const AXES_W = 320;
export const AXES_ROW = 130;
export const AXES_MARK_H = 2;
export const AXES_TEXTS: readonly TextProps[] = [
  // The default instance (wdth 100, TALL 0), left-aligned.
  { text: "ab", font: { family: "'BF Axes'", size: AXES_SIZE }, color: "#000000" },
  // wdth 150 and TALL 50, centred in the frame's width (the advances measured at those axes).
  { text: "ab", font: { family: "'BF Axes'", size: AXES_SIZE, variations: { wdth: 150, TALL: 50 } }, color: "#000000", align: "center" },
  // The `Text` at TALL 100; its run "b" sets wdth 60 alone, which replaces the whole object (TALL back to 0). Centred,
  // so the line's width comes from measuring runs at their axes; the line box from each font's ascent at its axes.
  {
    text: [{ text: "a" }, { text: "b", font: { variations: { wdth: 60 } } }],
    font: { family: "'BF Axes'", size: AXES_SIZE, variations: { TALL: 100 } }, color: "#000000", align: "center",
  },
  // Italic picks the face's `slnt` instance; `slnt` -10 in `variations` overrides it.
  { text: "ab", font: { family: "'BF Axes'", size: AXES_SIZE, style: "italic", variations: { slnt: -10 } }, color: "#000000" },
];
/** Each row's axes per glyph, as the test computes the outlines from the font's tables. */
export const AXES_EXPECTED: readonly (readonly { readonly c: "a" | "b"; readonly wdth: number; readonly TALL: number; readonly slnt: number }[])[] = [
  [{ c: "a", wdth: 100, TALL: 0, slnt: 0 }, { c: "b", wdth: 100, TALL: 0, slnt: 0 }],
  [{ c: "a", wdth: 150, TALL: 50, slnt: 0 }, { c: "b", wdth: 150, TALL: 50, slnt: 0 }],
  [{ c: "a", wdth: 100, TALL: 100, slnt: 0 }, { c: "b", wdth: 60, TALL: 0, slnt: 0 }],
  [{ c: "a", wdth: 100, TALL: 0, slnt: -10 }, { c: "b", wdth: 100, TALL: 0, slnt: -10 }],
];
