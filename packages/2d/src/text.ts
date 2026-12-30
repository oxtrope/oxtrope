// Text layout shared by `Text` and the `grid()`/`stack()` labels: the CSS font of a `FontSpec` (no family =
// `sans-serif`) with its variation axes and its lines by Oxtrope's line breaking rule, measured by the backend's
// `measureText` (natively the rasterizer's own text layout); a `Text` with styled runs broken across its runs by the
// same rule, each line measured across its runs.
import { breakLinesAt, type PlacedLine } from "./linebreak.ts";
import { fmt } from "./matrix.ts";
import type { FontSpec } from "./model.ts";

/**
 * `measureText(text, cssFont, letterSpacing, variations)` of the backend: the advance width in px of `text` drawn as
 * one line with `letterSpacing` px (default 0) as the backend draws letter spacing (natively the rasterizer's rule, in
 * DOM the browser's through canvas `letterSpacing`), in the font's variation axes `variations` (a
 * `font-variation-settings` value, `ResolvedFont.variations`; default none).
 */
export type Measure = (text: string, cssFont: string, letterSpacing?: number, variations?: string) => number;

/** A piece of one line in one CSS font, letter spacing and variation axes. */
export interface RunPiece {
  readonly text: string;
  readonly cssFont: string;
  /** Px, as drawn. */
  readonly letterSpacing: number;
  /** `ResolvedFont.variations`: `""` for none. */
  readonly variations: string;
}

/**
 * The advance width in px of one line of pieces, each in its own font and letter spacing, laid out as the backend
 * draws them (natively one text, shaped across the pieces).
 */
export type MeasureRuns = (pieces: readonly RunPiece[]) => number;

/** A font's ascent and descent in px at its size, above and below the baseline (its first face's). */
export interface FontMetrics {
  readonly ascent: number;
  readonly descent: number;
}

/** The backend's text engine for `Text` with styled runs in more than one font. */
export interface RunEngine {
  readonly measureRuns: MeasureRuns;
  /** `variations`: `ResolvedFont.variations` (default none). */
  readonly fontMetrics: (cssFont: string, variations?: string) => FontMetrics;
}

/** `measureRuns` from a backend's `measureText`: the sum of the pieces measured apart (the DOM backend's). */
export const sumOfPieces = (measure: Measure): MeasureRuns => (pieces) =>
  pieces.reduce((w, p) => w + (p.text === "" ? 0 : p.variations === "" ? measure(p.text, p.cssFont, p.letterSpacing) : measure(p.text, p.cssFont, p.letterSpacing, p.variations)), 0);

/** A `FontSpec` with its defaults. */
export interface ResolvedFont {
  readonly family: string;
  readonly weight: number;
  readonly style: "normal" | "italic";
  readonly size: number;
  readonly lineHeight: number;
  readonly letterSpacing: number;
  /**
   * The variation axes the font sets besides `weight` and `style` (`FontSpec.variations`) as a
   * `font-variation-settings` value: `'tag' value` entries sorted by tag, joined by `, `; `""` for none.
   */
  readonly variations: string;
  /** The CSS `font` value: style, weight, size and family. */
  readonly css: string;
}

export const DEFAULT_FAMILY = "sans-serif";
/** The default font size in px, for a `Text` and for an SVG `<text>` without a `font-size`. */
export const DEFAULT_SIZE = 12;
/** Oxtrope's default distance between baselines, as a factor of the size. */
export const DEFAULT_LINE_HEIGHT = 1.2;

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** An OpenType axis tag (`fvar`): a letter, then letters or digits, padded with trailing spaces to 4 characters. */
const AXIS_TAG = /^[A-Za-z][A-Za-z0-9]*$/u;

/**
 * The axes `font.variations` may not set, with the prop that sets each: `wght` is `font.weight`, `ital` follows
 * `font.style`. `slnt` is allowed: it overrides the instance `font.style` picks.
 */
const OWNED_AXES: Readonly<Record<string, string>> = { wght: "font.weight", ital: "font.style" };

/** The largest finite `f32` (the native layout reads axis values as `f32`). */
const F32_MAX = 3.4028234663852886e38;

/**
 * `font.variations` as a `font-variation-settings` value (`ResolvedFont.variations`): an object of axis tags (`fvar`
 * spelling) to finite numbers in the `f32` range, sorted by tag; `wght` and `ital` are refused (their props set them),
 * `slnt` overrides the instance `font.style` picks. A bad value is reported through `bad`.
 */
function variationsOf(v: unknown, bad: (what: string) => never): string {
  if (v === undefined) return "";
  if (typeof v !== "object" || v === null || Array.isArray(v)) bad(`font.variations ${JSON.stringify(v)} (an object of axis tags to numbers)`);
  const entries = Object.entries(v as Record<string, unknown>);
  for (const [tag, n] of entries) {
    if (tag.length !== 4 || !AXIS_TAG.test(tag.trimEnd()))
      bad(`font.variations key ${JSON.stringify(tag)} (an OpenType axis tag: 4 characters, a letter, then letters or digits, trailing spaces)`);
    const owner = OWNED_AXES[tag];
    if (owner !== undefined) bad(`font.variations key ${JSON.stringify(tag)} (set by ${owner})`);
    if (!finite(n) || Math.abs(n) > F32_MAX) bad(`font.variations.${tag} ${String(n)}`);
  }
  return entries
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([tag, n]) => `'${tag}' ${fmt(n as number)}`)
    .join(", ");
}

/** `font` with its defaults; a value of the wrong type is reported through `bad` (the caller's error). */
export function resolveFont(font: FontSpec | undefined, bad: (what: string) => never): ResolvedFont {
  const family = font?.family ?? DEFAULT_FAMILY;
  if (typeof family !== "string" || family.trim() === "") bad(`font.family ${JSON.stringify(family)}`);
  const weight = font?.weight ?? 400;
  if (!finite(weight) || weight < 1 || weight > 1000) bad(`font.weight ${String(weight)}`);
  const style = font?.style ?? "normal";
  if ((style as string) !== "normal" && (style as string) !== "italic") bad(`font.style ${JSON.stringify(style)}`);
  const size = font?.size ?? DEFAULT_SIZE;
  if (!finite(size) || size <= 0) bad(`font.size ${String(size)}`);
  const lineHeight = font?.lineHeight ?? size * DEFAULT_LINE_HEIGHT;
  if (!finite(lineHeight) || lineHeight < 0) bad(`font.lineHeight ${String(lineHeight)}`);
  const letterSpacing = font?.letterSpacing ?? 0;
  if (!finite(letterSpacing)) bad(`font.letterSpacing ${String(letterSpacing)}`);
  const variations = variationsOf(font?.variations, bad);
  const css = `${style} ${String(weight)} ${String(size)}px ${family}`;
  return { family, weight, style, size, lineHeight, letterSpacing, variations, css };
}

/** The width of a line as drawn, its letter spacing and variation axes included (the backend's `measure`). */
export const lineWidth = (s: string, font: ResolvedFont, measure: Measure): number =>
  s === ""
    ? 0
    : font.variations !== ""
      ? measure(s, font.css, font.letterSpacing, font.variations)
      : font.letterSpacing === 0 ? measure(s, font.css) : measure(s, font.css, font.letterSpacing);

/** Lines already laid out, by font, wrap and text (`layoutLines`); the owner keeps it while its measure is stable. */
export type LayoutMemo = Map<string, readonly PlacedLine[]>;
const MEMO_SIZE = 256;

/**
 * The lines of `text`: no wider than `wrap` px (`none`: only `\n` breaks); a trailing `\n` ends with an empty line; an
 * empty text has no lines. Each line has its UTF-16 start in `text`. With `memo`, a text laid out before with the same
 * font and wrap is not laid out again.
 */
export function layoutLines(
  text: string, font: ResolvedFont, wrap: number | "none", measure: Measure, memo?: LayoutMemo,
): PlacedLine[] {
  const key = memo === undefined ? "" : `${font.css}\0${String(font.letterSpacing)}\0${font.variations}\0${String(wrap)}\0${text}`;
  const hit = memo?.get(key);
  if (hit !== undefined) return [...hit];
  const lines = breakLinesAt(text, wrap === "none" ? Infinity : wrap, (a, b) => lineWidth(text.slice(a, b), font, measure));
  if (memo !== undefined) {
    if (memo.size >= MEMO_SIZE) memo.clear();
    memo.set(key, lines);
  }
  return [...lines];
}

/** A run with its font resolved over the `Text`'s, and its UTF-16 start in the joined text. */
export interface ResolvedRun<C> {
  readonly text: string;
  readonly font: ResolvedFont;
  readonly color: C;
  readonly start: number;
}

/** A piece of a line: the part of run `run` the line holds. */
export interface LinePiece {
  readonly run: number;
  readonly text: string;
}

/** A line of styled runs: its text, its width, its UTF-16 start in the joined text and its pieces in order. */
export interface RunLine extends PlacedLine {
  readonly pieces: readonly LinePiece[];
}

/** Two resolved fonts draw alike (style, weight, size, family, line height, letter spacing and variation axes). */
export const sameFont = (a: ResolvedFont, b: ResolvedFont): boolean =>
  a.css === b.css && a.lineHeight === b.lineHeight && a.letterSpacing === b.letterSpacing && a.variations === b.variations;

/** The pieces of runs `runs` within the UTF-16 range `[start, end)` of their joined text; empty pieces left out. */
export function piecesOf<C>(runs: readonly ResolvedRun<C>[], start: number, end: number): LinePiece[] {
  const out: LinePiece[] = [];
  runs.forEach((r, i) => {
    const a = Math.max(start, r.start);
    const b = Math.min(end, r.start + r.text.length);
    if (a < b) out.push({ run: i, text: r.text.slice(a - r.start, b - r.start) });
  });
  return out;
}

/**
 * The width of a range of styled runs as drawn: one text when its pieces share a font and letter spacing (`lineWidth`),
 * otherwise the backend's layout of its pieces (natively one line shaped across the runs), each run's letter spacing
 * as drawn.
 */
export function runsWidth<C>(runs: readonly ResolvedRun<C>[], pieces: readonly LinePiece[], measure: Measure, engine: RunEngine): number {
  if (pieces.length === 0) return 0;
  const fonts = pieces.map((p) => (runs[p.run] as ResolvedRun<C>).font);
  const first = fonts[0] as ResolvedFont;
  if (fonts.every((f) => f.css === first.css && f.letterSpacing === first.letterSpacing && f.variations === first.variations))
    return lineWidth(pieces.map((p) => p.text).join(""), first, measure);
  return engine.measureRuns(pieces.map((p, i) => {
    const f = fonts[i] as ResolvedFont;
    return { text: p.text, cssFont: f.css, letterSpacing: f.letterSpacing, variations: f.variations };
  }));
}

/**
 * The lines of styled runs: the joined text broken by the one rule, each candidate line measured across its runs
 * (`runsWidth`). A trailing `\n` ends with an empty line; an empty text has no lines.
 */
export function layoutRuns<C>(
  runs: readonly ResolvedRun<C>[], wrap: number | "none", measure: Measure, engine: RunEngine, memo?: LayoutMemo,
): RunLine[] {
  const text = runs.map((r) => r.text).join("");
  const key = memo === undefined
    ? ""
    : `\u0001${JSON.stringify(runs.map((r) => [r.font.css, r.font.letterSpacing, r.font.variations, r.text]))}\0${String(wrap)}`;
  const hit = memo?.get(key) as readonly RunLine[] | undefined;
  if (hit !== undefined) return [...hit];
  const lines: RunLine[] = breakLinesAt(text, wrap === "none" ? Infinity : wrap, (a, b) => runsWidth(runs, piecesOf(runs, a, b), measure, engine))
    // Added to the line itself: a copy would read its width.
    .map((l) => Object.assign(l, { pieces: piecesOf(runs, l.start, l.start + l.text.length) }));
  if (memo !== undefined) {
    if (memo.size >= MEMO_SIZE) memo.clear();
    memo.set(key, lines);
  }
  return [...lines];
}
