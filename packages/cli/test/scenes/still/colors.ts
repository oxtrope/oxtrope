// The `ColorGlyphs` scene's layout (index.tsx; still.test.ts reads it): colour glyphs of Oxtrope's own test font
// `colr.ttf` (crates/oxtrope-compositor/src/fonts/testdata/make-colr.py: 1000 units an em, ascent 1000) in `Text`
// and in canvas under one rotated and scaled transform.

/** A cell's side, px; row 0 `Text`, row 1 canvas, one column per glyph. */
export const COLOR_CELL = 160;
/** The font size, px. */
export const COLOR_SIZE = 60;
/**
 * The glyphs drawn: A COLRv0 layers; B linear pad, C linear repeat, D radial pad, E radial reflect off-centre, F a
 * partial sweep with repeat, G a `multiply` composite, H transformed layers (COLRv1); K an `SVG ` document; M an `sbix`
 * PNG; N–S the bounded Porter-Duff composites; U an `SVG ` clip path with a `use` image; V degenerate linear gradients;
 * W a stroke painted by a repeating gradient.
 */
export const COLOR_GLYPHS = ["A", "B", "C", "D", "E", "F", "G", "H", "K", "M", "N", "O", "P", "Q", "R", "S", "U", "V", "W"] as const;
/** The transform about the centre of the 120 px box at (20, 20) of each cell: rotate, then scale (CSS order). */
export const COLOR_BOX = { x: 20, y: 20, side: 120 } as const;
export const COLOR_ROTATE = 25;
export const COLOR_SCALE = 1.3;
/** The glyph's origin in the box: x, and the baseline's y (the `Text` line's top is the baseline less the ascent). */
export const COLOR_ORIGIN = { x: 30, y: 90 } as const;

/**
 * The `ColorComposites` scene (no transform): row 0 `Text`, row 1 canvas, a `COMPOSITE_CELL` column per case; the
 * glyph's origin at (10, 110) of the cell, 0.1 px a font unit. Cases: the bounded COLRv1 Porter-Duff composites `N`–`S`
 * (a blue source square 400..900 over a red backdrop square 100..600), then `oA` with letter spacing -60 px (the outline
 * `o` before the COLR `A`, which overlaps it).
 */
export const COMPOSITE_CELL = 160;
export const COMPOSITE_SIZE = 100;
export const COMPOSITE_ORIGIN = { x: 10, y: 110 } as const;
export const COMPOSITE_CASES = [
  { text: "N", spacing: 0 }, { text: "O", spacing: 0 }, { text: "P", spacing: 0 }, { text: "Q", spacing: 0 },
  { text: "R", spacing: 0 }, { text: "S", spacing: 0 }, { text: "oA", spacing: -60 },
] as const;
