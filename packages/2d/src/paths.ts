// Text as outline paths: a `Text` turned into the SVG elements of an `Svg` that draw as the `Text`. The `Text` is laid
// out as it is drawn (`textLayout`) and written as the `<text>` the native backend draws (`textElement`, shared with
// ./native.ts); the backend's text engine lays that `<text>` out as the rasterizer does and gives each glyph's outline
// where the rasterizer puts it (natively `text_paths`, over the text cache's outlines). Browsers expose no glyph
// outlines, so an engine without `textPaths` (the DOM backend's) refuses it (code 2, a capability limit, as
// `queryText`).
import { svgColor } from "./color.ts";
import { sceneError, usageError } from "./errors.ts";
import { fmt } from "./matrix.ts";
import type { SvgElement, TextProps } from "./model.ts";
import { lineContent, textLayout, type TextLayout } from "./props.ts";
import { escape } from "./svg.ts";
import type { LayoutMemo, Measure, RunEngine } from "./text.ts";

/**
 * The `<text>` element a laid-out `Text` is drawn as, in the `Text`'s box px; `filter` its `filter` attribute
 * (` filter="url(#id)"`, or `""`); with `line`, only that line's `<tspan>` (one text chunk).
 */
export function textElement(t: TextLayout, filter: string, line?: number): string {
  const { font } = t;
  const c = svgColor(t.color);
  const spans = t.lines
    .map((l, i) => {
      if (l.text === "" || (line !== undefined && i !== line)) return "";
      const content = lineContent(t, i)
        .map((c) => (typeof c === "string" ? escape(c) : `<tspan${c.attrs.map(([k, v]) => ` ${k}="${typeof v === "number" ? fmt(v) : escape(v)}"`).join("")}>${escape(c.text)}</tspan>`))
        .join("");
      return `<tspan x="${fmt(t.anchorX)}" y="${fmt(t.lineY(i))}">${content}</tspan>`;
    })
    .join("");
  const attrs = ` font-family="${escape(font.family)}" font-size="${fmt(font.size)}" font-weight="${fmt(font.weight)}"` +
    (font.style === "italic" ? ` font-style="italic"` : "") +
    (font.letterSpacing !== 0 ? ` letter-spacing="${fmt(font.letterSpacing)}"` : "") +
    (font.variations !== "" ? ` font-variation-settings="${escape(font.variations)}"` : "") +
    ` fill="${c.paint}"${c.opacity < 1 ? ` fill-opacity="${fmt(c.opacity)}"` : ""}` +
    ` text-anchor="${t.anchor}"${t.baseline === "central" ? ` dominant-baseline="central"` : ""} xml:space="preserve"${filter}`;
  return `<text${attrs}>${spans}</text>`;
}

/** The `<filter>` of a `Text`'s shadow (`feDropShadow`, σ = blur / 2) with id `id`. */
export function shadowFilter(t: TextLayout, id: string): string {
  const { shadow, padded } = t;
  if (shadow === null) return "";
  const sc = svgColor(shadow.color);
  return `<filter id="${id}" filterUnits="userSpaceOnUse" x="${fmt(padded[0])}" y="${fmt(padded[1])}" ` +
    `width="${fmt(padded[2] - padded[0])}" height="${fmt(padded[3] - padded[1])}">` +
    `<feDropShadow dx="0" dy="0" stdDeviation="${fmt(shadow.sigma)}" flood-color="${sc.paint}" flood-opacity="${fmt(sc.opacity)}"/></filter>`;
}

/**
 * A glyph of a span of the engine's paths: its id in its face, its outline as SVG path data (box px, y down), its
 * cluster's UTF-16 range `[start, end)` in the document's line and its origin on the baseline (box px).
 */
export interface ShapedPathGlyph {
  readonly id: number;
  readonly d: string;
  readonly start: number;
  readonly end: number;
  readonly x: number;
  readonly y: number;
}

/** A span of the engine's paths (glyphs of one fill): its fill (`#rrggbb`), its opacity and its glyphs. */
export interface ShapedPathSpan {
  readonly fill: string;
  readonly opacity: number;
  readonly glyphs: readonly ShapedPathGlyph[];
}

/** The text engine `textPaths` needs: the layout's (`measure`, `runs`) and the paths of a `<text>` document. */
export interface PathEngine {
  readonly measure: Measure;
  readonly runs: RunEngine;
  /**
   * The spans of the `<text>` elements of an SVG document (one line of a `Text`), in drawing order. Absent in the DOM
   * backend: code 2.
   */
  readonly textPaths?: (svg: string) => { readonly spans: readonly ShapedPathSpan[] };
}

/**
 * A glyph of a `Text` as a path: its id in its face, its outline (SVG path data, box px), its fill and opacity, its
 * cluster's UTF-16 range `[start, end)` in the text (runs joined, as `queryText`'s clusters) and its origin on its line's
 * baseline (`x`, `y`, box px). A glyph without an outline (a space) has no entry.
 *
 * @inline
 */
export interface TextPathGlyph {
  readonly id: number;
  readonly d: string;
  readonly fill: string;
  readonly opacity: number;
  readonly start: number;
  readonly end: number;
  readonly x: number;
  readonly y: number;
}

/**
 * A `Text` as outlines.
 *
 * @inline
 */
export interface TextPaths {
  /**
   * SVG elements as data, `{ type, attributes, children }`, that look like the `Text` with its shadow when an `Svg` over
   * the same box, without a `viewBox`, holds them.
   */
  readonly elements: readonly SvgElement[];
  /**
   * Every glyph with an outline (a space has none), in the order they are drawn, without the shadow. Each has its `id` in
   * the font, its outline `d` (SVG path data) and its origin `x`, `y`, both in px of the text's box, its `fill`
   * (`#rrggbb`) and `opacity`, and the range `start` to `end` (not included) of its characters in the text.
   */
  readonly glyphs: readonly TextPathGlyph[];
  /** The rectangle that holds all that is drawn, the shadow included, in px of the text's box: for an `Svg` that cuts nothing. */
  readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/** FNV-1a of `s`, base 36: the default id of a shadow filter, the same for the same `Text`. */
function hashOf(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
}

/**
 * The backend's `textPaths(props, boxWidth, shadowId)`: the `Text` with `props` laid out in a box `boxWidth` px wide
 * (as `queryText`; required, a finite number, else code 1) as paths. A shadow's filter has the id `shadowId` (default
 * `text-shadow-` and a hash of the `Text`'s drawing and its shadow, so two path forms of one shadowed `Text` in one
 * frame need ids of their own: SVG ids are unique in a frame). The props are checked as the `Text`'s (code 1); a colour
 * glyph is not supported yet (code 2).
 */
export function textPathsOf(engine: PathEngine): (props: TextProps, boxWidth: number, shadowId?: string) => TextPaths {
  const memo: LayoutMemo = new Map();
  return (props, boxWidth, shadowId) => {
    const paths = engine.textPaths;
    if (paths === undefined)
      throw usageError(
        "textPaths needs the native text engine: in the DOM backend browsers expose no glyph outlines, and outlines of a " +
          "shaper in the browser would not match the browser's own drawing",
      );
    if (typeof boxWidth !== "number" || !Number.isFinite(boxWidth))
      throw sceneError(`textPaths: boxWidth={${String(boxWidth)}} is not a finite number of px (the width align uses, as queryText's)`);
    const t = textLayout(props as unknown as Readonly<Record<string, unknown>>, boxWidth, engine, memo, "textPaths");
    if (t === null) return { elements: [], glyphs: [], bounds: { x: 0, y: 0, width: 0, height: 0 } };
    const { padded, shadow } = t;
    const bounds = { x: padded[0], y: padded[1], width: padded[2] - padded[0], height: padded[3] - padded[1] };
    const glyphs: TextPathGlyph[] = [];
    const elements: SvgElement[] = [];
    // A document a line (one text chunk), so each glyph's cluster is a range in that line; the rasterizer lays out and
    // draws each chunk on its own, so the spans are those of the whole `<text>`.
    t.lines.forEach((l, i) => {
      if (l.text === "") return;
      const start = t.lineStart(i);
      const { spans } = paths(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">${textElement(t, "", i)}</svg>`);
      for (const s of spans) {
        if (s.glyphs.length === 0) continue;
        for (const g of s.glyphs)
          glyphs.push({ id: g.id, d: g.d, fill: s.fill, opacity: s.opacity, start: start + g.start, end: start + g.end, x: g.x, y: g.y });
        elements.push({
          type: "path",
          attributes: { d: s.glyphs.map((g) => g.d).join(" "), fill: s.fill, ...(s.opacity < 1 ? { fillOpacity: s.opacity } : {}) },
        });
      }
    });
    if (shadow === null || elements.length === 0) return { elements, glyphs, bounds };
    const id = shadowId ?? `text-shadow-${hashOf(textElement(t, "") + shadowFilter(t, ""))}`;
    const sc = svgColor(shadow.color);
    const filter: SvgElement = {
      type: "filter",
      attributes: {
        id, filterUnits: "userSpaceOnUse", x: fmt(padded[0]), y: fmt(padded[1]), width: fmt(padded[2] - padded[0]), height: fmt(padded[3] - padded[1]),
      },
      children: [{
        type: "feDropShadow",
        attributes: { dx: "0", dy: "0", stdDeviation: fmt(shadow.sigma), floodColor: sc.paint, floodOpacity: fmt(sc.opacity) },
      }],
    };
    return { elements: [{ type: "defs", children: [filter] }, { type: "g", attributes: { filter: `url(#${id})` }, children: elements }], glyphs, bounds };
  };
}
