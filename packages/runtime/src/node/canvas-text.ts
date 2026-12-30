// Canvas text over the native text layout: `fillText`, `strokeText` and `measureText` run HTML's text preparation
// algorithm in one function (`prepare`): the text's ASCII whitespace replaced by spaces, the context's text styles
// turned into one CSS font string (the font with `fontStretch` and `fontVariantCaps: small-caps` merged in) and the
// layout's text state (letter and word spacing in px, kerning, the bidi paragraph level), laid out by the native engine
// (`canvas_text`: the patched `usvg` that lays out SVG and `Text`), then anchored by `textAlign` and `textBaseline` and
// fitted to `maxWidth`. A draw fills or strokes the glyphs' outlines as one `Path2D` with the context's own
// `fill`/`stroke`, so shadows, filters, composite operations, patterns and the thin-stroke rule apply unchanged. A
// colour glyph (COLR, an `SVG ` document, a PNG bitmap) is drawn as SVG and `Text` draw it, by its own paints
// (./canvas-color.ts), in glyph order with the outlines between; the text stays one drawing operation: on the context
// itself under a plain state, else on one layer composited with the context's state (`paintOnLayer`). Outlines arrive
// once per generation of the session's outline table: kept here by id in font units and dropped when the generation
// changes. A laid-out text is kept too (the run cache: its metrics and its glyphs as one `Path2D` at the origin), so a
// repeated `measureText` makes no native call and a repeated draw adds one path. Every text style lives in JS per
// context (`save`/`restore`/`reset` and a size change of the canvas, which resets the context, HTML), so `skia-canvas`
// draws no text and matches no font; its own text extensions are refused (`NON_STANDARD`).
import type { Canvas, CanvasRenderingContext2D, Path2D as SkiaPath2D } from "skia-canvas";
import type { CanvasColorDto, CanvasTextDto, ResolvedFont, TextMetricsDto, TextStateDto } from "../../native/index.js";
import { usageError } from "../core/errors.ts";
import { callSite } from "./call-site.ts";
import { colorGlyph, deviceBox, drawPicture, type ColorGlyph, type ColorImageDraw } from "./canvas-color.ts";
import { affineOf, times, type Affine } from "./current-path.ts";
import type { SkiaCanvas } from "./skia.ts";

/** The session methods canvas text uses (`RenderSession`). */
export interface CanvasTextSession {
  resolve_font(cssFont: string, text: string, callSite: string): ResolvedFont;
  canvas_text?(text: string, cssFont: string, state: TextStateDto): CanvasTextDto;
  canvas_picture?(generation: number, id: number): CanvasColorDto | null;
}

type Ctx = CanvasRenderingContext2D;

/** A CSS `<length>` as a text style holds it: its number and unit (lower case), and its serialization. */
interface Length {
  readonly value: number;
  readonly unit: string;
  readonly text: string;
}

/** A `font` value as the native library resolved it (cached per value). */
export interface CanvasFont {
  /** The value as written. */
  readonly css: string;
  /** The native resolution (without text). */
  readonly font: ResolvedFont;
  /** The serialization's slots before the size: style, `small-caps`, weight, stretch (initial ones left out). */
  readonly style: string;
  readonly smallCaps: boolean;
  readonly weight: string;
  readonly stretch: string;
  /** The size and the families of the serialization (`16px "A", serif`). */
  readonly sizeAndFamilies: string;
  /** The merged font strings by (stretch, caps): what `canvas_text` and `resolve_font` get (`merged`). */
  readonly merged: Map<string, string>;
}

/** The text styles of a context (HTML `CanvasTextDrawingStyles`), one per `save()` level. */
interface Styles {
  /** `undefined`: the initial `10px sans-serif`, resolved at its first use (`fontOf`). */
  font: CanvasFont | undefined;
  textAlign: string;
  textBaseline: string;
  direction: string;
  letterSpacing: Length;
  wordSpacing: Length;
  fontKerning: string;
  fontStretch: string;
  fontVariantCaps: string;
  textRendering: string;
  /** What a text is laid out with under these styles (`prepare`), made at the first text call after a change. */
  laid?: Laid | undefined;
}

/** The merged font, the layout's text state and the run cache key's prefix of a context's styles. */
interface Laid {
  /** `epoch` when made: a registration or a new session changes what a font and its units resolve to. */
  readonly epoch: number;
  readonly css: string;
  readonly state: TextStateDto;
  readonly prefix: string;
}

/** HTML's keywords per enumerated text style (WebIDL enums: any other value is ignored on setting). */
const KEYWORDS = {
  textAlign: ["start", "end", "left", "right", "center"],
  textBaseline: ["top", "hanging", "middle", "alphabetic", "ideographic", "bottom"],
  direction: ["ltr", "rtl", "inherit"],
  fontKerning: ["auto", "normal", "none"],
  fontStretch: ["ultra-condensed", "extra-condensed", "condensed", "semi-condensed", "normal", "semi-expanded",
                "expanded", "extra-expanded", "ultra-expanded"],
  fontVariantCaps: ["normal", "small-caps", "all-small-caps", "petite-caps", "all-petite-caps", "unicase", "titling-caps"],
  textRendering: ["auto", "optimizeSpeed", "optimizeLegibility", "geometricPrecision"],
} as const satisfies Record<string, readonly string[]>;

type Keyword = keyof typeof KEYWORDS;

/**
 * The context's text drawing styles (HTML `CanvasTextDrawingStyles`, every one Oxtrope's own): the members canvas
 * text keeps working, each with its initial value.
 */
export const TEXT_STATE = ["font", "textAlign", "textBaseline", "direction", "letterSpacing", "wordSpacing", "fontKerning",
                           "fontStretch", "fontVariantCaps", "textRendering"] as const;

/** CSS absolute length units in px (CSS Values 4). */
const ABSOLUTE: Readonly<Record<string, number>> = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, pt: 4 / 3, pc: 16 };
/** The font-relative units (CSS Values 4), each also root-relative with an `r` before it. */
const FONT_UNITS = new Set(["em", "ex", "cap", "ch", "ic", "lh"]);
/**
 * The root element's font, for the root-relative units: the initial font (`font-size` `medium` is 12 px, no family is
 * `sans-serif`).
 */
const ROOT_FONT = "12px sans-serif";
/** The viewport- and container-relative units (CSS Values 4, CSS Containment 3). */
const VIEWPORT_UNITS = new Set(["vw", "vh", "vi", "vb", "vmin", "vmax", "svw", "svh", "lvw", "lvh", "dvw", "dvh", "svi",
  "svb", "lvi", "lvb", "dvi", "dvb", "svmin", "svmax", "lvmin", "lvmax", "dvmin", "dvmax", "cqw", "cqh", "cqi", "cqb",
  "cqmin", "cqmax"]);

const ZERO: Length = { value: 0, unit: "px", text: "0px" };

/**
 * A CSS `<length>` (CSS Values 4): a number with a unit, or a unitless zero; `null` when the value is not one (a
 * percentage included). The absolute units and the font-relative ones (`em`, `ex`, `cap`, `ch`, `ic`, `lh` and their
 * root forms) work (`px`); viewport and container units and `calc()` are code 2 (Oxtrope's choice: a canvas has no
 * viewport or container to measure, so each needs a rule of its own).
 */
function parseLength(value: unknown, member: string): Length | null {
  const text = String(value).trim();
  if (/^calc\(/i.test(text)) throw usageError(`canvas ${member} = ${JSON.stringify(text)}: calc() in canvas text styles is not supported yet: it needs a parser that knows which terms a canvas, without a viewport or container, can resolve; use an absolute or font-relative length`);
  const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)([a-z]*)$/i.exec(text);
  if (m === null) return null;
  const value_ = Number(m[1]);
  const unit = (m[2] ?? "").toLowerCase();
  if (!Number.isFinite(value_)) return null;
  if (unit === "") return value_ === 0 ? ZERO : null;
  if (VIEWPORT_UNITS.has(unit))
    throw usageError(`canvas ${member} = ${JSON.stringify(text)}: the unit "${unit}" in canvas text styles is not supported yet: a canvas has no viewport or container to measure, so it needs a rule of its own; use an absolute or font-relative length`);
  const font = FONT_UNITS.has(unit) || (unit.startsWith("r") && FONT_UNITS.has(unit.slice(1)));
  if (ABSOLUTE[unit] === undefined && !font) return null;
  // CSSOM serializes a number as the shortest decimal that reads back as it, then its unit.
  return { value: value_, unit, text: `${String(value_ === 0 ? 0 : value_)}${unit}` };
}

/** The font-relative unit sizes of a font, px (CSS Values 4 §6.1; `unitsOf`). */
interface Units {
  readonly em: number;
  readonly ex: number;
  readonly cap: number;
  readonly ch: number;
  readonly ic: number;
  readonly lh: number;
}

/**
 * A length in px for the font `css` (the merged font a text is drawn in). The font-relative units take the first
 * available font's values (CSS Values 4; Oxtrope's sources): `ex` its OS/2 `sxHeight`, `cap` its `sCapHeight`, each as
 * CSS says without one (`ex` 0.5 em, `cap` the font's ascent); `ch` and `ic` the advance of "0" and of U+6C34 as canvas
 * lays them out (fallback faces included), 0.5 em and 1 em when no face has the glyph; `lh` the font box (the ascent
 * and descent of the first face: canvas's `line-height` is `normal`).
 */
function px(l: Length, css: string): number {
  const abs = ABSOLUTE[l.unit];
  if (abs !== undefined) return l.value * abs;
  // Every root-relative unit is a font-relative one with an `r` before it; no other starts with `r`.
  const root = l.unit.startsWith("r");
  const unit = (root ? l.unit.slice(1) : l.unit) as keyof Units;
  return l.value * unitsOf(root ? ROOT_FONT : css)[unit];
}

let session: CanvasTextSession | undefined;
/** `font` values resolved so far (cleared by a registration and a new session); `null`: not a CSS `font` value. */
const fonts = new Map<string, CanvasFont | null>();
/** Per merged font string, the codepoints whose fallback issues `resolve_font` has seen (the warning record). */
const checked = new Map<string, Set<number>>();
/** Per merged font string, its font-relative unit sizes (`unitsOf`). */
const units = new Map<string, Units>();

/**
 * A kept outline: its path data as sent, made a `Path2D` (font units, y up) at its first draw; a colour glyph's entry
 * (`color`) has no path data and gets its picture from `canvas_picture` at its first draw.
 */
interface Kept {
  readonly d: string;
  readonly color: boolean;
  path?: SkiaPath2D;
  glyph?: ColorGlyph;
}
/**
 * The outlines kept by id, for the outline table's generation they came in: every run that is laid out hands its new
 * outlines in (`layout`), as the table sends each only once per generation. `bytes`: the colour glyphs' pictures kept,
 * each counted once as it comes in (natively the outline table counts them in its bound).
 */
const outlines = { generation: -1, kept: new Map<number, Kept>(), bytes: 0 };

/**
 * A laid-out text (the run cache): its width and metrics, whether it has a colour glyph, and its glyphs as drawn at the
 * origin, unscaled (`composed`; made at its first draw, from the layout kept until then).
 */
interface Run {
  readonly text: string;
  readonly css: string;
  readonly state: TextStateDto;
  readonly width: number;
  readonly metrics: TextMetricsDto;
  /** It has a colour glyph. */
  readonly color: boolean;
  /** The bytes it is counted for: its key's and its glyphs' path data (a proxy for the `Path2D`). */
  readonly bytes: number;
  /** The layout, until the glyphs are composed. */
  layout: CanvasTextDto | undefined;
  /** `undefined`: not composed yet. */
  composed: Composed | undefined;
  /** Its fallback issues were reported (at its first draw). */
  reported: boolean;
}

/**
 * The run cache's bound: at most `MAX_RUNS` runs and `MAX_RUN_BYTES` bytes, the least recently used going first.
 */
const MAX_RUNS = 4096;
const MAX_RUN_BYTES = 16 << 20;
const runs = new Map<string, Run>();
let runBytes = 0;
/** The run returned last (a repeated text skips the reordering). */
let lastRun: Run | undefined;
/** Counts registrations and sessions (`Laid.epoch`). */
let epoch = 0;

/** The run cache and the kept outlines go (the outline table starts a new generation natively at the same time). */
function dropRuns(): number {
  const bytes = runBytes;
  runs.clear();
  runBytes = 0;
  lastRun = undefined;
  outlines.generation = -1;
  outlines.kept.clear();
  const kept = outlines.bytes;
  outlines.bytes = 0;
  return bytes + kept;
}

/** Host only: the session canvas text lays out through (`openFontRegistry`); a new one drops what the last one gave. */
export function useCanvasTextSession(s: CanvasTextSession): void {
  if (session !== s) {
    epoch++;
    fonts.clear();
    checked.clear();
    units.clear();
    dropRuns();
  }
  session = s;
}

/**
 * A registration changes what the native library resolves: the resolutions and the runs go (the layout cache and
 * the outline table go natively).
 */
export function forgetCanvasFonts(): void {
  epoch++;
  fonts.clear();
  checked.clear();
  units.clear();
  dropRuns();
}

/**
 * The Soft level of the memory Governor (the driver calls it next to `release_text_cache`): the run cache and the kept
 * outlines go; returns the bytes they were counted for.
 */
export function releaseCanvasText(): number {
  return dropRuns();
}

/** The run cache's size (for tests and the bound). */
export function runCacheStats(): { runs: number; bytes: number; kept: number } {
  return { runs: runs.size, bytes: runBytes, kept: outlines.bytes };
}

function textSession(): CanvasTextSession {
  if (session === undefined) throw usageError("canvas text before the host set up the runtime");
  return session;
}

/** The serialization's slots (`serialize_font`, `fonts/css.rs`: style, `small-caps`, weight, stretch, size, families). */
const STYLES = new Set(["italic", "oblique"]);
const STRETCHES = new Set<string>(KEYWORDS.fontStretch);

/** A `font` value resolved by the native library (cached); `null` if invalid. */
export function resolveCanvasFont(css: string): CanvasFont | null {
  let r = fonts.get(css);
  if (r === undefined) {
    // Without text: nothing is drawn, so nothing is reported yet.
    const font = textSession().resolve_font(css, "", "");
    r = null;
    if (font.valid) {
      const tokens = font.serialized.split(" ");
      const slots = { style: "normal", smallCaps: false, weight: "400", stretch: "normal" };
      let i = 0;
      for (; i < tokens.length && !/px$/.test(tokens[i] ?? ""); i++) {
        const t = tokens[i] ?? "";
        if (STYLES.has(t)) slots.style = t;
        else if (t === "small-caps") slots.smallCaps = true;
        else if (STRETCHES.has(t)) slots.stretch = t;
        else slots.weight = t;
      }
      r = { css, font, ...slots, sizeAndFamilies: tokens.slice(i).join(" "), merged: new Map() };
    }
    fonts.set(css, r);
  }
  return r;
}

/**
 * The CSS font string of `font` drawn with `stretch` and `caps` (`fontStretch`, `fontVariantCaps`): their slots
 * replaced (one cache key per laid-out text).
 */
function merged(font: CanvasFont, stretch: string, caps: string): string {
  const key = `${stretch}\0${caps}`;
  let css = font.merged.get(key);
  if (css === undefined) {
    css = [font.style === "normal" ? "" : font.style, caps === "small-caps" ? "small-caps" : "", font.weight,
           stretch === "normal" ? "" : stretch, font.sizeAndFamilies].filter((s) => s !== "").join(" ");
    font.merged.set(key, css);
  }
  return css;
}

const STYLES_OF = Symbol("oxtrope.textStyles");
/** Set on a canvas once one of its contexts has text styles (a size change resets them, HTML). */
const STYLED = Symbol("oxtrope.textStyled");
type Owner = Record<symbol, Styles[] | undefined>;

/** The initial text styles (HTML): `10px sans-serif` (resolved at its first use) and every other member's initial value. */
function initial(): Styles {
  return {
    font: undefined, textAlign: "start", textBaseline: "alphabetic", direction: "inherit", letterSpacing: ZERO, wordSpacing: ZERO,
    fontKerning: "auto", fontStretch: "normal", fontVariantCaps: "normal", textRendering: "auto",
  };
}

/** The context's current text styles (made at first use). */
function stylesOf(ctx: Ctx): Styles {
  const owner = ctx as unknown as Owner;
  let stack = owner[STYLES_OF];
  if (stack === undefined) {
    stack = [initial()];
    owner[STYLES_OF] = stack;
    (ctx.canvas as unknown as Record<symbol, boolean>)[STYLED] = true;
  }
  return stack[stack.length - 1] as Styles;
}

/** The styles' font (the initial one resolved at its first use). */
function fontOf(s: Styles): CanvasFont {
  if (s.font === undefined) {
    const font = resolveCanvasFont("10px sans-serif");
    if (font === null) throw usageError("the default canvas font 10px sans-serif does not resolve");
    s.font = font;
  }
  return s.font;
}

/**
 * `canvas_text` for a text: the outlines it sends kept by id, those of an earlier generation dropped first.
 */
function layout(text: string, css: string, state: TextStateDto, what: string): CanvasTextDto {
  const sess = textSession();
  if (sess.canvas_text === undefined) throw usageError(`canvas ${what}: this session has no native canvas text layout`);
  const run = sess.canvas_text(text, css, state);
  if (run.generation !== outlines.generation) {
    outlines.generation = run.generation;
    outlines.kept.clear();
    outlines.bytes = 0;
  }
  for (const o of run.outlines) outlines.kept.set(o.id, { d: o.d, color: o.color });
  return run;
}

/** The run cache key's prefix for a font and a text state (the text follows it). */
const prefixOf = (css: string, state: TextStateDto): string =>
  `${css}\0${String(state.letterSpacing)}\0${String(state.wordSpacing)}\0${state.kerning === false ? "0" : "1"}${state.rtl === true ? "1" : "0"}\0`;

/**
 * The run of a text (`key`: `prefixOf` its font and state, then the text) from the run cache, laid out and kept on a
 * miss (the least recently used going past the bound).
 */
function runFor(key: string, text: string, css: string, state: TextStateDto, what: string): Run {
  let run = runs.get(key);
  if (run !== undefined) {
    if (run !== lastRun) {
      runs.delete(key);
      runs.set(key, run);
      lastRun = run;
    }
    return run;
  }
  const dto = layout(text, css, state, what);
  let color = false;
  let bytes = 2 * key.length + 64;
  for (const c of dto.clusters) {
    for (const g of c.glyphs) {
      if (g.outline < 0) continue;
      bytes += outlines.kept.get(g.outline)?.d.length ?? 0;
      if (g.color) color = true;
    }
  }
  run = { text, css, state, width: dto.width, metrics: dto.metrics, color, bytes, layout: dto, composed: undefined, reported: false };
  runs.set(key, run);
  lastRun = run;
  runBytes += bytes;
  for (const [k, r] of runs) {
    if (runs.size <= MAX_RUNS && runBytes <= MAX_RUN_BYTES) break;
    if (r === run) break;
    runs.delete(k);
    runBytes -= r.bytes;
  }
  return run;
}

/** `Path2D`s made from kept outlines (for tests: a repeated string makes none). */
export const outlinePaths = { count: 0 };

/**
 * A colour glyph's picture, asked for at its first draw in its generation (`canvas_picture`) and kept with its outline;
 * its bytes counted once (its images as their canvas, about 64 bytes an op).
 */
function pictureOf(kept: Kept, id: number, generation: number, what: string): ColorGlyph {
  const sess = textSession();
  const dto = sess.canvas_picture?.(generation, id) ?? null;
  if (dto === null) throw new Error(`canvas ${what}: no picture for colour glyph ${String(id)} of generation ${String(generation)} (engine error)`);
  const glyph = colorGlyph(dto);
  kept.glyph = glyph;
  outlines.bytes += 64 * dto.ops.length + dto.images.reduce((n, i) => n + 4 * i.width * i.height, 0);
  return glyph;
}

/** A part of a text with colour glyphs, in glyph order: a stretch of outlines, or a colour glyph placed by `at`. */
type Part = { readonly path: SkiaPath2D } | { readonly glyph: ColorGlyph; readonly at: Affine };

/** A run's glyphs as drawn at the origin (the pen's start on the alphabetic baseline), unscaled. */
interface Composed {
  /** Its outlines as one `Path2D` (a text without colour glyphs); `null` without outlines. */
  readonly path: SkiaPath2D | null;
  /** With colour glyphs: its outlines and colour glyphs in glyph order (`null` without colour glyphs). */
  readonly parts: readonly Part[] | null;
  /** The box of what it paints (`[x0, y0, x1, y1]`, at the origin), with colour glyphs; `null` for nothing. */
  readonly box: readonly [number, number, number, number] | null;
  /** The first colour glyph canvas refuses: its cluster's text and why (code 2 at a draw); `null` for none. */
  readonly refusal: { readonly text: string; readonly why: string } | null;
}

type AddPath = Parameters<SkiaPath2D["addPath"]>[1];

/**
 * A run's glyphs as drawn (`Composed`). Made once; a run whose outlines went with their generation is laid out again.
 * The glyph order (clusters in logical order, each cluster's glyphs in drawing order) is the one the run's outlines
 * and colour glyphs paint in: a colour glyph after the outlines before it, as the patched `usvg` draws an `SVG ` or
 * bitmap glyph.
 */
function composed(skia: SkiaCanvas, run: Run, what: string): Composed {
  if (run.composed !== undefined) return run.composed;
  let dto = run.layout;
  if (dto === undefined || dto.generation !== outlines.generation) dto = layout(run.text, run.css, run.state, what);
  let path: SkiaPath2D | null = null;
  const parts: Part[] | null = run.color ? [] : null;
  let box: [number, number, number, number] | null = null;
  const grow = (b: readonly [number, number, number, number]): void => {
    box = box === null ? [...b] : [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])];
  };
  let refusal: Composed["refusal"] = null;
  const flush = (): void => {
    if (parts === null || path === null) return;
    parts.push({ path });
    const { left, top, right, bottom } = (path as unknown as { bounds: { left: number; top: number; right: number; bottom: number } }).bounds;
    grow([left, top, right, bottom]);
    path = null;
  };
  for (const c of dto.clusters) {
    for (const g of c.glyphs) {
      if (g.outline < 0) continue;
      const kept = outlines.kept.get(g.outline);
      if (kept === undefined) throw new Error(`canvas ${what}: outline ${String(g.outline)} of generation ${String(dto.generation)} was never sent (engine error)`);
      const s = dto.faces[g.face]?.scale ?? 0;
      if (kept.color) {
        flush();
        const glyph = kept.glyph ?? pictureOf(kept, g.outline, dto.generation, what);
        if (glyph.refusal !== null) refusal ??= { text: run.text.slice(c.start, c.end), why: glyph.refusal };
        const at: Affine = [s, 0, 0, s, g.x, g.y];
        parts?.push({ glyph, at });
        if (glyph.bounds !== null) grow(deviceBox(at, glyph.bounds));
        continue;
      }
      if (kept.path === undefined) {
        kept.path = new skia.Path2D(kept.d);
        outlinePaths.count++;
      }
      path ??= new skia.Path2D();
      path.addPath(kept.path, [s, 0, 0, -s, g.x, g.y] as unknown as AddPath);
    }
  }
  flush();
  const made: Composed = { path: parts === null ? path : null, parts, box, refusal };
  run.composed = made;
  run.layout = undefined;
  return made;
}

/** The operations for the context's paint and the layer of a text with colour glyphs (./canvas.ts). */
export interface ColorTextPaint {
  /** The context's state is plain: a text may paint its colour glyphs' paints on the context itself. */
  readonly plain: (ctx: Ctx) => boolean;
  /** The text as one operation on a layer composited with the context's state (`paintOnLayer`; `user`: its box). */
  readonly layer: (ctx: Ctx, which: "fillStyle" | "strokeStyle", user: readonly [number, number, number, number] | null,
                   draw: (layer: Ctx, toLayer: Affine) => void) => void;
  /** A colour glyph's image drawn by `drawImage`'s rules, its reductions kept by `key` (`ColorImageDraw`). */
  readonly image: ColorImageDraw;
}

/**
 * A text with colour glyphs (`parts`), placed by `place` (from the run's origin to user space): its outlines painted by
 * the context's own `fill`/`stroke` (`paint`), its colour glyphs by their own paints (`drawPicture`), in glyph order;
 * both kinds whatever the call (`strokeText` too draws a colour glyph by its paints, as `Text` draws it with any fill or
 * stroke, Oxtrope's choice). One drawing operation: on the context under a plain state, else on one layer
 * (`ColorTextPaint.layer`).
 */
function drawColorText(skia: SkiaCanvas, ctx: Ctx, c: Composed, place: Affine, paint: "fill" | "stroke", via: ColorTextPaint): void {
  const parts = c.parts ?? [];
  const draw = (t: Ctx, toTarget: Affine): void => {
    const user = affineOf(t.getTransform());
    for (const part of parts) {
      if ("path" in part) {
        const p = new skia.Path2D();
        p.addPath(part.path, place as unknown as AddPath);
        (t[paint] as (path: SkiaPath2D) => void)(p);
        continue;
      }
      drawPicture(skia, t, times(times(toTarget, user), times(place, part.at)), part.glyph, via.image);
    }
  };
  if (via.plain(ctx)) {
    draw(ctx, [1, 0, 0, 1, 0, 0]);
    return;
  }
  const ctm = affineOf(ctx.getTransform());
  const user = c.box === null ? null : deviceBox(place, c.box);
  via.layer(ctx, paint === "fill" ? "fillStyle" : "strokeStyle", user, (lc, toLayer) => {
    lc.setTransform(...times(toLayer, ctm));
    draw(lc, [1, 0, 0, 1, 0, 0]);
  });
}

/**
 * The font-relative unit sizes of the font `css` (`px`), measured once per font: its first face's `sxHeight` and
 * `sCapHeight` (`resolve_font`), the advances of "0" and U+6C34 and the font box (`canvas_text`).
 */
function unitsOf(css: string): Units {
  let u = units.get(css);
  if (u === undefined) {
    const font = resolveCanvasFont(css);
    if (font === null) throw usageError(`canvas text: the font ${JSON.stringify(css)} does not resolve`);
    const em = font.font.size;
    const plain: TextStateDto = { letterSpacing: 0, wordSpacing: 0, kerning: true, rtl: false };
    /** The advance of `ch`, or `otherwise` when no face has its glyph (the missing-glyph box, glyph 0). */
    const advance = (ch: string, otherwise: number): { width: number; metrics: TextMetricsDto } => {
      const run = runFor(prefixOf(css, plain) + ch, ch, css, plain, "text style");
      const dto = run.layout ?? layout(ch, css, plain, "text style");
      const missing = dto.clusters.some((c) => c.glyphs.some((g) => g.id === 0));
      return { width: missing ? otherwise : run.width, metrics: run.metrics };
    };
    const zero = advance("0", em / 2);
    const m = zero.metrics;
    u = {
      em, ex: font.font.xHeight ?? em / 2, cap: font.font.capHeight ?? m.fontBoundingBoxAscent, ch: zero.width,
      ic: advance("\u6C34", em).width, lh: m.fontBoundingBoxAscent + m.fontBoundingBoxDescent,
    };
    units.set(css, u);
  }
  return u;
}

/** HTML text preparation's anchor, and the run laid out (`prepare`). */
interface Prepared {
  readonly run: Run;
  /** The anchor's offset from the pen's start, px (before the fit). */
  readonly ax: number;
  /** The anchor's height above the alphabetic baseline, px. */
  readonly h: number;
}

/** ASCII whitespace (Infra) other than SPACE: TAB, LF, FF, CR. */
const WHITESPACE = /[\t\n\f\r]/;
const WHITESPACES = /[\t\n\f\r]/g;

/**
 * HTML's text preparation algorithm, one function for `fillText`, `strokeText` and `measureText`: ASCII whitespace
 * replaced by spaces (`white-space: pre`: nothing collapses); the font with `fontStretch` and `fontVariantCaps` merged
 * in; the state's spacings in px (`px`); `direction: inherit` as `ltr` (a canvas without a document has no other
 * directionality); then the anchor by `textAlign` (left: the pen's start; right: start plus the width) and
 * `textBaseline` (`top`/`bottom` the em box's edges, `middle` halfway, the others the font's baselines). A
 * `fontVariantCaps` the layout lacks is code 2.
 */
function prepare(ctx: Ctx, raw: unknown, what: string): Prepared {
  const s = stylesOf(ctx);
  if (s.fontVariantCaps !== "normal" && s.fontVariantCaps !== "small-caps")
    throw usageError(`canvas ${what}: fontVariantCaps "${s.fontVariantCaps}" is not supported yet: it needs OpenType features passed to the shaper in canvas, SVG and Text alike; "normal" and "small-caps" work`);
  let text = String(raw);
  if (WHITESPACE.test(text)) text = text.replace(WHITESPACES, " ");
  let l = s.laid;
  if (l?.epoch !== epoch) {
    const css = merged(fontOf(s), s.fontStretch, s.fontVariantCaps);
    const state: TextStateDto = {
      letterSpacing: s.letterSpacing === ZERO ? 0 : px(s.letterSpacing, css),
      wordSpacing: s.wordSpacing === ZERO ? 0 : px(s.wordSpacing, css),
      kerning: s.fontKerning !== "none", rtl: s.direction === "rtl",
    };
    l = { epoch, css, state, prefix: prefixOf(css, state) };
    s.laid = l;
  }
  const rtl = l.state.rtl === true;
  const run = runFor(l.prefix + text, text, l.css, l.state, what);
  const align = s.textAlign;
  const right = align === "right" || (align === "end" && !rtl) || (align === "start" && rtl);
  const ax = align === "center" ? run.width / 2 : right ? run.width : 0;
  const m = run.metrics;
  const b = s.textBaseline;
  const h = b === "alphabetic" ? 0 : b === "top" ? m.emHeightAscent : b === "bottom" ? -m.emHeightDescent
    : b === "middle" ? (m.emHeightAscent - m.emHeightDescent) / 2 : b === "hanging" ? m.hangingBaseline : m.ideographicBaseline;
  return { run, ax, h };
}

/**
 * The fallback issues of the text's codepoints not seen with this font yet, reported (a draw only): `resolve_font`
 * records them in the composition's one record and the session writes the lines of those reported for the first
 * time, naming the composition and the scene call site.
 */
function report(css: string, text: string): void {
  let seen = checked.get(css);
  if (seen === undefined) {
    seen = new Set();
    checked.set(css, seen);
  }
  let fresh = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (seen.has(cp)) continue;
    seen.add(cp);
    fresh += ch;
  }
  if (fresh !== "") textSession().resolve_font(css, fresh, callSite());
}

/** HTML `TextMetrics`: every member from the layout's metrics, moved to the anchor of `textAlign` and `textBaseline`. */
export class TextMetrics {
  readonly width: number;
  readonly actualBoundingBoxLeft: number;
  readonly actualBoundingBoxRight: number;
  readonly fontBoundingBoxAscent: number;
  readonly fontBoundingBoxDescent: number;
  readonly actualBoundingBoxAscent: number;
  readonly actualBoundingBoxDescent: number;
  readonly emHeightAscent: number;
  readonly emHeightDescent: number;
  readonly hangingBaseline: number;
  readonly alphabeticBaseline: number;
  readonly ideographicBaseline: number;

  /** @internal */
  constructor(p: Prepared) {
    const m = p.run.metrics;
    const { ax, h } = p;
    this.width = m.width;
    this.actualBoundingBoxLeft = m.actualBoundingBoxLeft + ax;
    this.actualBoundingBoxRight = m.actualBoundingBoxRight - ax;
    this.fontBoundingBoxAscent = m.fontBoundingBoxAscent - h;
    this.fontBoundingBoxDescent = m.fontBoundingBoxDescent + h;
    this.actualBoundingBoxAscent = m.actualBoundingBoxAscent - h;
    this.actualBoundingBoxDescent = m.actualBoundingBoxDescent + h;
    this.emHeightAscent = m.emHeightAscent - h;
    this.emHeightDescent = m.emHeightDescent + h;
    this.hangingBaseline = m.hangingBaseline - h;
    this.alphabeticBaseline = -h;
    this.ideographicBaseline = m.ideographicBaseline - h;
  }
}

/**
 * The `skia-canvas` text extensions, not part of Oxtrope's Canvas 2D: accessors and methods that throw code 2
 * (`skia-canvas` draws no text here, so they would do nothing).
 */
export const NON_STANDARD = {
  accessors: ["fontHinting", "fontSmoothing", "fontVariant", "fontVariationSettings", "fontFeatureSettings", "fontInstance",
              "fontSynthesis", "textWrap", "textDecoration", "textTracking"],
  methods: ["outlineText"],
} as const;

/** WebIDL `unrestricted double` conversion, as `skia-canvas`'s own methods convert. */
const num = (v: unknown): number => Number(v);

/**
 * Installs canvas text on `skia-canvas` contexts (once per process, by `installCanvas`): the text style accessors,
 * `save`/`restore`/`reset` and a size change of the canvas for them, and `fillText`, `strokeText` and `measureText`.
 */
export function installCanvasText(skia: SkiaCanvas, via: ColorTextPaint): void {
  const proto = skia.CanvasRenderingContext2D.prototype as unknown as Record<string, unknown> & Record<symbol, boolean>;
  const PATCHED = Symbol.for("oxtrope.canvasText");
  if (proto[PATCHED] === true) return;
  const accessor = (name: string, get: (s: Styles) => unknown, set: (ctx: Ctx, s: Styles, value: unknown) => void): void => {
    Object.defineProperty(proto, name, {
      configurable: true, enumerable: false,
      get(this: Ctx): unknown { return get(stylesOf(this)); },
      set(this: Ctx, value: unknown): void {
        const s = stylesOf(this);
        set(this, s, value);
        s.laid = undefined;
      },
    });
  };
  // `font`: Oxtrope's own serialization; an invalid value is ignored (HTML). Setting it sets `fontStretch` and
  // `fontVariantCaps` to the font's own stretch and caps (Oxtrope's choice).
  accessor("font", (s) => fontOf(s).font.serialized, (_ctx, s, value) => {
    const r = resolveCanvasFont(String(value));
    if (r === null) return;
    s.font = r;
    s.fontStretch = r.stretch;
    s.fontVariantCaps = r.smallCaps ? "small-caps" : "normal";
  });
  for (const name of Object.keys(KEYWORDS) as Keyword[]) {
    const allowed: readonly string[] = KEYWORDS[name];
    accessor(name, (s) => s[name], (_ctx, s, value) => {
      const v = String(value);
      if (allowed.includes(v)) s[name] = v;
    });
  }
  for (const name of ["letterSpacing", "wordSpacing"] as const) {
    accessor(name, (s) => s[name].text, (_ctx, s, value) => {
      const l = parseLength(value, name);
      if (l !== null) s[name] = l;
    });
  }
  const wrap = (name: "save" | "restore" | "reset", after: (ctx: Ctx, owner: Owner) => void): void => {
    const original = proto[name] as (this: Ctx) => void;
    Object.defineProperty(proto, name, {
      configurable: true, writable: true, enumerable: false,
      value(this: Ctx): void {
        original.call(this);
        after(this, this as unknown as Owner);
      },
    });
  };
  // The styles are plain values (the initial font is resolved at its first use), so `save` needs no font session.
  wrap("save", (ctx, owner) => {
    const top = stylesOf(ctx);
    owner[STYLES_OF]?.push({ ...top });
  });
  wrap("restore", (_ctx, owner) => {
    const stack = owner[STYLES_OF];
    if (stack !== undefined && stack.length > 1) stack.pop();
  });
  wrap("reset", (_ctx, owner) => { owner[STYLES_OF] = undefined; });
  // A size change resets the canvas's context to its default state (HTML).
  const canvasProto = skia.Canvas.prototype as unknown as Record<symbol, boolean>;
  for (const side of ["width", "height"] as const) {
    const { get, set } = Object.getOwnPropertyDescriptor(canvasProto, side) as {
      get: (this: Canvas) => number; set: (this: Canvas, v: unknown) => void;
    };
    Object.defineProperty(canvasProto, side, {
      configurable: true, enumerable: false, get,
      set(this: Canvas, value: unknown): void {
        set.call(this, value);
        if ((this as unknown as Record<symbol, boolean>)[STYLED] === true)
          (this.getContext("2d") as unknown as Owner)[STYLES_OF] = undefined;
      },
    });
  }
  // `measureText`: the prepared text's metrics; it draws nothing, so it reports nothing.
  Object.defineProperty(proto, "measureText", {
    configurable: true, writable: true, enumerable: false,
    value(this: Ctx, text: unknown): TextMetrics {
      if (arguments.length === 0) throw new TypeError("measureText: 1 argument required");
      return new TextMetrics(prepare(this, text, "measureText"));
    },
  });
  // `fillText`/`strokeText` (HTML): nothing for a non-finite argument or a `maxWidth` ≤ 0 or NaN; otherwise the glyphs
  // as one path painted by the context's own `fill`/`stroke` (nonzero, as glyph outlines are wound), which leaves the
  // current path as it is.
  for (const name of ["fillText", "strokeText"] as const) {
    const paint = name === "fillText" ? "fill" : "stroke";
    Object.defineProperty(proto, name, {
      configurable: true, writable: true, enumerable: false,
      value(this: Ctx, text: unknown, x: unknown, y: unknown, ...rest: unknown[]): void {
        if (arguments.length < 3) throw new TypeError(`${name}: 3 arguments required`);
        const [px_, py] = [num(x), num(y)];
        const maxWidth = rest.length > 0 && rest[0] !== undefined ? num(rest[0]) : undefined;
        if (!Number.isFinite(px_) || !Number.isFinite(py) || (maxWidth !== undefined && (!Number.isFinite(maxWidth) || maxWidth <= 0))) return;
        const p = prepare(this, text, name);
        const { run } = p;
        const glyphs = composed(skia, run, name);
        if (glyphs.refusal !== null)
          throw usageError(`canvas ${name}: ${JSON.stringify(glyphs.refusal.text)} is a colour glyph that ${glyphs.refusal.why}`);
        if (!run.reported) {
          report(run.css, run.text);
          run.reported = true;
        }
        // Placed at the anchor and fitted to `maxWidth` (a horizontal scale about the anchor, Oxtrope's choice where
        // HTML offers a condensed font, a synthesized scale or a smaller font): one path added, the context untouched
        // (a translation would move its gradients and patterns).
        const k = maxWidth !== undefined && run.width > maxWidth ? maxWidth / run.width : 1;
        const place: Affine = [k, 0, 0, 1, px_ - p.ax * k, py + p.h];
        if (glyphs.parts !== null) {
          drawColorText(skia, this, glyphs, place, paint, via);
          return;
        }
        if (glyphs.path === null) return;
        const path = new skia.Path2D();
        path.addPath(glyphs.path, place as unknown as AddPath);
        (this[paint] as (path: SkiaPath2D) => void)(path);
      },
    });
  }
  const refuse = (name: string): never => {
    throw usageError(`canvas ${name}: not part of Oxtrope's Canvas 2D (a skia-canvas extension)`);
  };
  for (const name of NON_STANDARD.accessors)
    Object.defineProperty(proto, name, { configurable: true, enumerable: false, get: () => refuse(name), set: () => refuse(name) });
  for (const name of NON_STANDARD.methods)
    Object.defineProperty(proto, name, { configurable: true, writable: true, enumerable: false, value: () => refuse(name) });
  proto[PATCHED] = true;
}
