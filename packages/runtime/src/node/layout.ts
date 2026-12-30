// `grid()`/`stack()`, `queryText()` and `textPaths()` of the scene API: `@oxtrope/2d`'s layout and glyph/cluster query
// over the native text engine (the rasterizer's own text layout), so label heights and cluster positions match what
// `Text` draws.
import { layout, textPathsOf, textQuery } from "@oxtrope/2d";
import { fontMetrics, measureRuns, measureSpaced, textLine, textPathSpans } from "./fonts.ts";

const bound = layout(measureSpaced);

/**
 * Places equal cells in rows, from the left and the top. A row grows by its tallest label.
 *
 * @param spec - The cells, the gaps and the labels. Negative or non-finite sizes are `OX_SCENE`.
 * @returns Where each cell and each label goes, in px.
 * @function
 */
export const grid = bound.grid;
/**
 * Places cells of different sizes one after another, in a column or in a row. A cell grows by its label.
 *
 * @param spec - The cells, the direction, the gap and the labels. Negative or non-finite sizes are `OX_SCENE`.
 * @returns Where each cell and each label goes, in px.
 * @function
 */
export const stack = bound.stack;
/**
 * Where a `Text` with these props draws each line, character and glyph, in px from the top left corner of its box. For
 * placing something at a word, or animating letters.
 *
 * @param props - The props of the `Text`.
 * @param boxWidth - The width of the box in px, which `align` uses when the text has no `wrap`; default 0.
 * @function
 */
export const queryText = textQuery({ measure: measureSpaced, runs: { measureRuns, fontMetrics }, textLine });
/**
 * A `Text` with these props as outlines, for an `Svg` that animates or restyles the letters. A color glyph, such as an
 * emoji, is not supported (`OX_USAGE`).
 *
 * @param props - The props of the `Text`.
 * @param boxWidth - The width of the box in px, which `align` uses when the text has no `wrap`.
 * @param shadowId - The `id` of the SVG filter that draws the shadow, which must be unique in the frame. The default is
 *   made from the text and its style, so give one when the same shadowed text occurs twice.
 * @function
 *
 * @example Letters that fade in one after another
 * ```tsx
 * import { Svg, textPaths, useFrame } from "@oxtrope/react";
 *
 * export function Letters() {
 *   const frame = useFrame();
 *   const { glyphs } = textPaths({ text: "Oxtrope", font: { size: 48 }, color: "#ffffff" }, 400);
 *   return (
 *     <Svg>
 *       {glyphs.map((glyph, i) => (
 *         <path key={i} d={glyph.d} fill={glyph.fill} opacity={Math.min(1, Math.max(0, (frame - i * 3) / 10))} />
 *       ))}
 *     </Svg>
 *   );
 * }
 * ```
 */
export const textPaths = textPathsOf({ measure: measureSpaced, runs: { measureRuns, fontMetrics }, textPaths: textPathSpans });
