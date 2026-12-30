// The glyph and cluster query of a laid-out `Text`: where the backend draws each cluster and glyph of a `Text`, in the
// `Text`'s box px, from the same layout that draws it (`textLayout` for the lines, the backend's text engine for each
// line as one shaped text). The native backend answers through the rasterizer's layout (`text_line`); browsers expose no
// clusters or glyph ids, so an engine without `textLine` (the DOM backend's) refuses the query (code 2, a capability
// limit).
import { usageError } from "./errors.ts";
import type { TextProps } from "./model.ts";
import { textLayout } from "./props.ts";
import type { LayoutMemo, Measure, RunEngine } from "./text.ts";

/** One run of a line for the engine's `textLine`: its text, CSS font, letter spacing in px and variation axes. */
export interface LineRun {
  readonly text: string;
  readonly cssFont: string;
  readonly letterSpacing: number;
  /** `ResolvedFont.variations`: `""` for none. */
  readonly variations: string;
}

/** A glyph of a shaped line: its id in its face and its origin from the line's visual start on the baseline (y down). */
export interface ShapedGlyph {
  readonly id: number;
  readonly x: number;
  readonly y: number;
}

/** A cluster of a shaped line: its UTF-16 range in the line's text, left edge and advance, direction and glyphs. */
export interface ShapedCluster {
  readonly start: number;
  readonly end: number;
  readonly x: number;
  readonly advance: number;
  readonly rtl: boolean;
  readonly glyphs: readonly ShapedGlyph[];
}

/** A line as the backend draws it: its advance width and its clusters in logical order. */
export interface ShapedLine {
  readonly width: number;
  readonly clusters: readonly ShapedCluster[];
}

/** The text engine the query needs: the layout's (`measure`, `runs`) and one line shaped as drawn (`textLine`). */
export interface QueryEngine {
  readonly measure: Measure;
  readonly runs: RunEngine;
  /** Absent in the DOM backend: the query is code 2 there. */
  readonly textLine?: (runs: readonly LineRun[]) => ShapedLine;
}

/** One glyph of a `Text`. */
export interface TextGlyph {
  /** The number of the glyph in its font file. */
  readonly id: number;
  /** The glyph's origin in px from the left edge of the box. */
  readonly x: number;
  /** The glyph's origin in px from the top edge of the box; on the baseline unless the font moves it. */
  readonly y: number;
}

/**
 * The smallest piece of a `Text` that is drawn as one: a character, a letter with its accents, or a ligature with all its
 * characters.
 */
export interface TextCluster {
  /** The index of its first character in the text, as in a JavaScript string, runs joined. */
  readonly start: number;
  /** The index after its last character. */
  readonly end: number;
  /** The index of its line. */
  readonly line: number;
  /** The index of the run its first character is in; 0 for a text without runs. */
  readonly run: number;
  /** The left edge in px from the left edge of the box. */
  readonly x: number;
  /** The baseline in px from the top edge of the box. */
  readonly y: number;
  /** The width in px up to the next cluster, letter spacing included. */
  readonly width: number;
  /** Whether it is read from right to left. */
  readonly rtl: boolean;
  /** Its glyphs, in the order they are drawn. */
  readonly glyphs: readonly TextGlyph[];
}

/** One line of a `Text`. */
export interface TextLine {
  /** The index of its first character in the text, as in a JavaScript string, runs joined. */
  readonly start: number;
  /** The index after its last character, without the spaces or the `\n` it was broken at. */
  readonly end: number;
  /** The top of the line in px from the top edge of the box. */
  readonly top: number;
  /** The height of the line in px. */
  readonly height: number;
  /** The baseline in px from the top edge of the box. */
  readonly baseline: number;
  /** Where the text of the line starts, in px from the left edge of the box. */
  readonly x: number;
  /** The width of the text of the line in px. */
  readonly width: number;
}

/** What `queryText` finds. */
export interface TextQuery {
  /** The lines, from the top. */
  readonly lines: readonly TextLine[];
  /** The clusters of all lines, in the order of the text. */
  readonly clusters: readonly TextCluster[];
}

/**
 * The backend's `queryText(props, boxWidth)`: the lines and clusters of a `Text` with `props` laid out in a box
 * `boxWidth` px wide (the width `align` uses without `wrap`; default 0), where the backend draws them. Its props are
 * checked as the `Text`'s (code 1).
 */
export function textQuery(engine: QueryEngine): (props: TextProps, boxWidth?: number) => TextQuery {
  const memo: LayoutMemo = new Map();
  return (props, boxWidth = 0) => {
    const shape = engine.textLine;
    if (shape === undefined)
      throw usageError(
        "queryText needs the native text engine: in the DOM backend browsers expose no glyph ids or shaper clusters, and a " +
          "shaper in the browser would not match the browser's own drawing",
      );
    const t = textLayout(props as unknown as Readonly<Record<string, unknown>>, boxWidth, engine, memo, "queryText");
    if (t === null) return { lines: [], clusters: [] };
    // One font: its central baseline from the font's ascent and descent, as the rasterizer resolves it.
    const central = t.baseline === "central"
      ? t.font.variations === "" ? engine.runs.fontMetrics(t.font.css) : engine.runs.fontMetrics(t.font.css, t.font.variations)
      : null;
    const k = t.anchor === "start" ? 0 : t.anchor === "middle" ? 0.5 : 1;
    const lines: TextLine[] = [];
    const clusters: TextCluster[] = [];
    t.lines.forEach((l, i) => {
      const { top, height } = t.lineBox(i);
      const baseline = central === null ? t.lineY(i) : t.lineY(i) + (central.ascent - central.descent) / 2;
      const start = t.lineStart(i);
      const pieces = t.runs === null ? [{ run: 0, text: l.text }] : t.pieces(i);
      const runs: LineRun[] = pieces.map((p) => {
        const font = t.runs === null ? t.font : (t.runs[p.run]?.font ?? t.font);
        return { text: p.text, cssFont: font.css, letterSpacing: font.letterSpacing, variations: font.variations };
      });
      const shaped = l.text === "" ? { width: 0, clusters: [] } : shape(runs);
      // The line is drawn as one SVG text chunk, anchored by the extent of its advances (SVG 2 text anchoring): from the
      // pen's start (0 here) to its end (the width) unless an advance is negative.
      let [left, right] = [0, shaped.width];
      for (const c of shaped.clusters) [left, right] = [Math.min(left, c.x, c.x + c.advance), Math.max(right, c.x, c.x + c.advance)];
      const x0 = t.anchorX - k * (right - left) - left;
      lines.push({ start, end: start + l.text.length, top, height, baseline, x: x0, width: shaped.width });
      // The run of a cluster: the piece its first character is in.
      const runAt = (offset: number): number => {
        let at = 0;
        for (const p of pieces) {
          if (offset < at + p.text.length) return p.run;
          at += p.text.length;
        }
        return pieces[pieces.length - 1]?.run ?? 0;
      };
      for (const c of shaped.clusters)
        clusters.push({
          start: start + c.start, end: start + c.end, line: i, run: runAt(c.start), x: x0 + c.x, y: baseline, width: c.advance,
          rtl: c.rtl, glyphs: c.glyphs.map((g) => ({ id: g.id, x: x0 + g.x, y: baseline + g.y })),
        });
    });
    return { lines, clusters };
  };
}
