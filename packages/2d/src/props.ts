// The primitives' props with their defaults and checks, shared by the native and the DOM backend so both draw the same
// semantics: the `Group` transform order, `Rect` paint, `Sprite.tint`, and the `Text` lines and their placement, the
// clip radius — and what both refuse, with the same codes: sources, cutouts, how a `Group`'s opacity lowers, how deep
// compositor groups and clip stacks nest. Errors name the element as each backend can (`path`: an element path or the
// primitive).
import { colorOf, svgColor, type Rgba } from "./color.ts";
import { sceneError, usageError } from "./errors.ts";
import {
  axisAligned, fmt, jacobian, lift, multiply, multiply3, rotate, scale, skewX, translate, wAt, IDENTITY, type Box, type Matrix,
  type Projective,
} from "./matrix.ts";
import type { Line, PlacedLine } from "./linebreak.ts";
import { BLENDS, type Blend, type CanvasSource, type Cutout, type FontSpec, type SourceSize, type Transform } from "./model.ts";
import {
  layoutLines, layoutRuns, resolveFont, sameFont, type FontMetrics, type LayoutMemo, type LinePiece, type Measure, type ResolvedFont,
  type ResolvedRun, type RunEngine, type RunLine,
} from "./text.ts";

export const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
/** A value for an error message. */
export const show = (v: unknown): string => (typeof v === "number" || v === undefined ? String(v) : JSON.stringify(v));

/** Whether a primitive's props carry a `style`; `undefined`/`null` is none. */
export const hasStyle = (p: Readonly<Record<string, unknown>>): boolean => p.style !== undefined && p.style !== null;

/**
 * The refusal of a `style` prop on a primitive: code 1 with the element path in both backends, never ignored; the same
 * wording in both.
 */
export const styleRefusal = (primitive: string): string =>
  `the style prop is refused on <${primitive}>: no primitive takes one; draw with its own props`;

/**
 * `Group.transform` about its origin (default the box center): translate, rotate, scale, skewX. `who` `<Sprite>
 * srcTransform` has no `origin` (the box center), no `skewX` and no `matrix`.
 */
export function transformOf(t: Transform | undefined, w: number, h: number, path: string, who = "<Group> transform"): Matrix {
  const m = transformOf3(t, w, h, path, who);
  return m.length === 9 ? IDENTITY : m;
}

/**
 * `Group.transform.matrix`: 6 numbers (CSS `matrix(a, b, c, d, e, f)`) or 9 (`[a, b, c, d, e, f, g, h, i]`, w = g·x +
 * h·y + i). 9 with g = h = 0 and i > 0 is the affine matrix divided by i (the same map, drawn as a 6-number one); other
 * lengths or non-finite numbers are code 1.
 */
function matrixOf(v: unknown, path: string): Matrix | Projective {
  if (!Array.isArray(v) || (v.length !== 6 && v.length !== 9) || !v.every(finite))
    throw sceneError(`<Group> transform.matrix={${show(v)}} is not 6 or 9 finite numbers, at ${path}`);
  const n: number[] = v;
  if (n.length === 6) return n as unknown as Matrix;
  const [a, b, c, d, e, f, g, h, i] = n as unknown as Projective;
  if (g === 0 && h === 0 && i > 0) return [a / i, b / i, c / i, d / i, e / i, f / i];
  return n as unknown as Projective;
}

/**
 * `Group.transform` as `transformOf`, its `matrix` applied last (after `skewX`, about the origin); projective (9
 * numbers) when the matrix is.
 */
export function transformOf3(
  t: Transform | undefined, w: number, h: number, path: string, who = "<Group> transform",
): Matrix | Projective {
  if (t === undefined) return IDENTITY;
  const group = who === "<Group> transform";
  const num = (v: unknown, what: string, fallback: number): number => {
    const n = v ?? fallback;
    if (!finite(n)) throw sceneError(`${who}.${what}={${show(n)}} is not a finite number, at ${path}`);
    return n;
  };
  const ox = group ? num(t.origin?.x, "origin.x", w / 2) : w / 2;
  const oy = group ? num(t.origin?.y, "origin.y", h / 2) : h / 2;
  const tx = num(t.translate?.x, "translate.x", 0);
  const ty = num(t.translate?.y, "translate.y", 0);
  const sx = typeof t.scale === "object" ? num(t.scale.x, "scale.x", 1) : num(t.scale, "scale", 1);
  const sy = typeof t.scale === "object" ? num(t.scale.y, "scale.y", 1) : sx;
  const r = num(t.rotate, "rotate", 0);
  const k = group ? num(t.skewX, "skewX", 0) : 0;
  let m = multiply(translate(ox + tx, oy + ty), rotate(r));
  m = multiply(m, scale(sx, sy));
  m = multiply(m, skewX(k));
  const mx = group && t.matrix !== undefined ? matrixOf(t.matrix, path) : IDENTITY;
  if (mx.length === 9) return multiply3(multiply3(lift(m), mx), lift(translate(-ox, -oy)));
  return multiply(multiply(m, mx), translate(-ox, -oy));
}

/**
 * The linear map that takes a group's lengths in box px to output px for its effects: its matrix's linear part; under a
 * projective one its Jacobian at the box center (where w ≤ 0 there, at the corner with the largest w; a group wholly
 * behind the viewer draws nothing). Both backends scale σ by √|det| and turn a shadow's offset by it.
 */
export function effectLinear(full: Projective, w: number, h: number): Matrix {
  if (full[6] === 0 && full[7] === 0 && full[8] === 1) return [full[0], full[1], full[2], full[3], 0, 0];
  let at: readonly [number, number] = [w / 2, h / 2];
  if (!(wAt(full, at[0], at[1]) > 0)) {
    const corners: (readonly [number, number])[] = [[0, 0], [w, 0], [0, h], [w, h]];
    at = corners.reduce((best, c) => (wAt(full, c[0], c[1]) > wAt(full, best[0], best[1]) ? c : best));
  }
  return wAt(full, at[0], at[1]) > 0 ? jacobian(full, at[0], at[1]) : [0, 0, 0, 0, 0, 0];
}

/**
 * The layer-break hint `layer` on a `Group`, `Rect`, `Text` or `Svg`: `true` = its subtree's vector primitives form SVG
 * documents of their own, so its neighbours' documents do not change when it does; absent or `false` = none. Another
 * value is code 1.
 */
export function layerHint(p: Readonly<Record<string, unknown>>, who: string, path: string): boolean {
  const v = p.layer;
  if (v === undefined || v === false) return false;
  if (v === true) return true;
  throw sceneError(`${who} layer={${show(v)}}: true or false, at ${path}`);
}

/**
 * `Group` `x`, `y`, `w`, `h` (default the parent's box), its matrix in the parent box, its clamped opacity and its clip
 * (the box rectangle with an optional `radius`).
 */
export interface GroupBox {
  readonly w: number;
  readonly h: number;
  /** The group's box → the parent's box (`IDENTITY` when `plane` is set). */
  readonly local: Matrix;
  /**
   * A projective `transform.matrix`: the group's box → the parent's box as a projective map; the group opens a plane.
   * `null` = affine (`local`).
   */
  readonly plane: Projective | null;
  readonly opacity: number;
  /** `null` = no clip; `radius` in box px, at most half the shorter side of the box. */
  readonly clip: { readonly radius: number } | null;
  /** How the group blends into its parent: other than `normal`, a compositor group. */
  readonly blend: Blend;
}

const BLEND_SET: ReadonlySet<unknown> = new Set(BLENDS);

/**
 * A primitive's or `Group`'s `blend`: one of the 16 modes of Compositing and Blending Level 1, default `normal`;
 * another value is code 1.
 */
export function blendOf(value: unknown, who: string, path: string): Blend {
  if (value === undefined) return "normal";
  if (!BLEND_SET.has(value)) throw sceneError(`${who} blend ${show(value)}: one of ${BLENDS.join(", ")}, at ${path}`);
  return value as Blend;
}

export function groupBox(p: Readonly<Record<string, unknown>>, parentW: number, parentH: number, path: string): GroupBox {
  const num = (key: string, fallback: number): number => {
    const v = p[key] ?? fallback;
    if (!finite(v)) throw sceneError(`<Group> ${key}={${show(v)}} is not a finite number, at ${path}`);
    return v;
  };
  const x = num("x", 0);
  const y = num("y", 0);
  const w = num("w", parentW);
  const h = num("h", parentH);
  if (w < 0 || h < 0) throw sceneError(`<Group> size ${fmt(w)}×${fmt(h)} is negative, at ${path}`);
  const t = transformOf3(p.transform as Transform | undefined, w, h, path);
  const plane = t.length === 9 ? multiply3(lift(translate(x, y)), t) : null;
  const local = t.length === 9 ? IDENTITY : multiply(translate(x, y), t);
  const rawOpacity = p.opacity ?? 1;
  if (!finite(rawOpacity)) throw sceneError(`<Group> opacity={${show(rawOpacity)}} is not a finite number, at ${path}`);
  return {
    w, h, local, plane, opacity: Math.min(1, Math.max(0, rawOpacity)), clip: clipOf(p.clip, w, h, path),
    blend: blendOf(p.blend, "<Group>", path),
  };
}

/**
 * `Group.clip`: `true` (the box rectangle) or `{ radius }` (px, rounded corners); absent or `false` = no clip. The
 * radius is clamped to half the shorter side, so a corner is always a quarter circle in box px (Oxtrope's own rule).
 */
function clipOf(value: unknown, w: number, h: number, path: string): { radius: number } | null {
  if (value === undefined || value === false) return null;
  if (value === true) return { radius: 0 };
  const r = typeof value === "object" && value !== null ? (value as { radius?: unknown }).radius ?? 0 : value;
  if (typeof value !== "object" || value === null || !finite(r) || r < 0)
    throw sceneError(`<Group> clip={${show(value)}}: true or { radius } with a radius ≥ 0 px, at ${path}`);
  return { radius: Math.min(r, w / 2, h / 2) };
}

/** A checked group filter; lengths in box px. */
export type FilterSpec =
  | { readonly kind: "colorMatrix"; readonly matrix: readonly number[] }
  | { readonly kind: "blur"; readonly radius: number }
  | { readonly kind: "dropShadow"; readonly x: number; readonly y: number; readonly radius: number; readonly color: Rgba };

/** A `Group`'s effects: its filters in order (a blur of radius 0 left out) and its backdrop blur radius (0 = none). */
export interface GroupEffects {
  /** Whether it has a `filter` entry or a `backdropBlur`, also of radius 0: the group is isolated. */
  readonly isolates: boolean;
  readonly filters: readonly FilterSpec[];
  readonly backdrop: number;
}

const FILTER_FORMS = "{ colorMatrix: [20 numbers] }, { blur: radius } or { dropShadow: { x, y, blur, color } }";

const plainObject = (v: unknown): v is Readonly<Record<string, unknown>> => {
  if (v === null || typeof v !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * `Group.filter` and `Group.backdropBlur`: a list whose entries each have one key naming the form, finite numbers,
 * radii ≥ 0, a CSS color; another value is code 1.
 */
export function groupEffectsOf(p: Readonly<Record<string, unknown>>, path: string): GroupEffects {
  const filters: FilterSpec[] = [];
  const list = p.filter;
  if (list !== undefined) {
    if (!Array.isArray(list)) throw sceneError(`<Group> filter={${show(list)}} is not a list of ${FILTER_FORMS}, at ${path}`);
    (list as readonly unknown[]).forEach((f, i) => {
      const bad = (why: string): Error => sceneError(`<Group> filter[${String(i)}] ${why}, at ${path}`);
      const keys = plainObject(f) ? Object.keys(f) : [];
      if (!plainObject(f) || keys.length !== 1) throw bad(`is not one of ${FILTER_FORMS}`);
      const radius = (v: unknown, what: string): number => {
        if (!finite(v) || v < 0) throw bad(`${what}={${show(v)}} is not a finite radius ≥ 0 px`);
        return v;
      };
      if ("colorMatrix" in f) {
        const m = f.colorMatrix;
        if (!Array.isArray(m) || m.length !== 20 || !(m as unknown[]).every(finite))
          throw bad(`colorMatrix={${show(m)}} is not 20 finite numbers (a row-major 4×5 matrix)`);
        filters.push({ kind: "colorMatrix", matrix: [...(m as number[])] });
      } else if ("blur" in f) {
        const r = radius(f.blur, "blur");
        if (r > 0) filters.push({ kind: "blur", radius: r });
      } else if ("dropShadow" in f) {
        const d = f.dropShadow;
        if (!plainObject(d) || Object.keys(d).some((k) => !["x", "y", "blur", "color"].includes(k)))
          throw bad(`dropShadow={${show(d)}} is not { x, y, blur, color }`);
        const offset = (v: unknown, what: string): number => {
          if (v === undefined) return 0;
          if (!finite(v)) throw bad(`dropShadow.${what}={${show(v)}} is not a finite number`);
          return v;
        };
        filters.push({
          kind: "dropShadow", x: offset(d.x, "x"), y: offset(d.y, "y"), radius: radius(d.blur ?? 0, "dropShadow.blur"),
          color: colorOf(d.color ?? "black", "<Group> dropShadow color", path),
        });
      } else {
        throw bad(`is not one of ${FILTER_FORMS}`);
      }
    });
  }
  const backdrop = p.backdropBlur ?? 0;
  if (!finite(backdrop) || backdrop < 0)
    throw sceneError(`<Group> backdropBlur={${show(backdrop)}} is not a finite radius ≥ 0 px, at ${path}`);
  return { filters, backdrop, isolates: (Array.isArray(list) && list.length > 0) || p.backdropBlur !== undefined };
}

/** Whether a `Group` has an effect, which makes it a compositor group. */
export const hasEffects = (e: GroupEffects, mask: boolean): boolean => e.filters.length > 0 || e.backdrop > 0 || mask;

/** A `Mask`'s `mode` and `op`: defaults `alpha` and `source-in`; another value is code 1. */
export function maskOf(p: Readonly<Record<string, unknown>>, path: string): { readonly mode: "alpha" | "luma"; readonly op: "source-in" | "destination-out" } {
  const mode = p.mode ?? "alpha";
  const op = p.op ?? "source-in";
  if (mode !== "alpha" && mode !== "luma") throw sceneError(`<Mask> mode={${show(mode)}}: alpha or luma, at ${path}`);
  if (op !== "source-in" && op !== "destination-out")
    throw sceneError(`<Mask> op={${show(op)}}: source-in or destination-out, at ${path}`);
  return { mode, op };
}

/** A checked gradient stop: its offset in [0, 1] as given and its color. */
export interface PaintStop {
  readonly offset: number;
  readonly color: Rgba;
}
type Point = readonly [number, number];
/** A checked `Rect` gradient; points and lengths in box px. */
export type GradientPaint =
  | { readonly kind: "vertical"; readonly stops: readonly PaintStop[] }
  | { readonly kind: "linear"; readonly from: Point; readonly to: Point; readonly stops: readonly PaintStop[] }
  | { readonly kind: "radial"; readonly center: Point; readonly radius: number; readonly stops: readonly PaintStop[] }
  | { readonly kind: "conic"; readonly center: Point; readonly angle: number; readonly stops: readonly PaintStop[] };
/** A `Rect.fill`: a color or a gradient. */
export type Paint = Rgba | GradientPaint;

const GRADIENT_KEYS = ["stops", "from", "to", "center", "radius", "angle"];
const FORMS = "{ stops } vertical, { from, to, stops } linear, { center, radius, stops } radial or { center, angle, stops } conic";

/**
 * A `Rect.fill`: a color or a gradient whose keys name its form. Another key, keys of two forms, a form missing a key
 * or a bad value is code 1.
 */
export function paintOf(value: unknown, path: string): Paint {
  if (typeof value === "string") return colorOf(value, "<Rect> fill", path);
  // Only a plain object is a gradient whose keys count; an array or a class instance is no gradient (code 1 below).
  const proto: unknown = value !== null && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (value === null || typeof value !== "object" || (proto !== Object.prototype && proto !== null))
    throw sceneError(`<Rect> fill is neither a CSS color nor a gradient (${FORMS}), at ${path}`);
  const g = value as Readonly<Record<string, unknown>>;
  const fail = (what: string): never => {
    throw sceneError(`<Rect> fill: ${what} (${FORMS}), at ${path}`);
  };
  const other = Object.keys(g).find((k) => !GRADIENT_KEYS.includes(k));
  if (other !== undefined) fail(`gradient key ${JSON.stringify(other)} is none of the forms`);
  const has = (k: string): boolean => g[k] !== undefined;
  const linear = has("from") || has("to");
  if ((linear && (has("center") || has("radius") || has("angle"))) || (has("radius") && has("angle"))) fail("keys of two forms");
  if (linear && !(has("from") && has("to"))) fail("a linear gradient needs both from and to");
  if (has("center") && !has("radius") && !has("angle")) fail("center needs radius (radial) or angle (conic)");
  if (!has("center") && has("radius")) fail("radius needs center");
  if (!has("center") && has("angle")) fail("angle needs center");
  if (!Array.isArray(g.stops) || g.stops.length === 0) fail("a gradient needs stops, at least one");
  const stops = (g.stops as readonly unknown[]).map((raw, i): PaintStop => {
    const st = (raw ?? {}) as { readonly offset?: unknown; readonly color?: unknown };
    if (!finite(st.offset) || st.offset < 0 || st.offset > 1) throw sceneError(`<Rect> fill.stops[${String(i)}].offset ${show(st.offset)}, at ${path}`);
    return { offset: st.offset, color: colorOf(st.color, `<Rect> fill.stops[${String(i)}].color`, path) };
  });
  const point = (key: string): Point => {
    const v = g[key];
    if (!Array.isArray(v) || v.length !== 2 || !finite(v[0]) || !finite(v[1]))
      throw sceneError(`<Rect> fill.${key} ${show(v)} is not [x, y], two finite numbers in box px, at ${path}`);
    return [v[0], v[1]];
  };
  if (linear) return { kind: "linear", from: point("from"), to: point("to"), stops };
  if (has("radius")) {
    const radius = g.radius;
    if (!finite(radius) || radius < 0) throw sceneError(`<Rect> fill.radius ${show(radius)} is not a finite number ≥ 0 px, at ${path}`);
    return { kind: "radial", center: point("center"), radius, stops };
  }
  if (has("angle")) {
    const angle = g.angle;
    if (!finite(angle)) throw sceneError(`<Rect> fill.angle ${show(angle)} is not a finite number of degrees, at ${path}`);
    return { kind: "conic", center: point("center"), angle, stops };
  }
  return { kind: "vertical", stops };
}

/**
 * The color a gradient paints everywhere, or `null`: a linear one whose `from` equals `to` and a radial one of radius 0
 * paint their last stop's color.
 */
export function degenerateColor(g: GradientPaint): Rgba | null {
  const last = g.stops[g.stops.length - 1]?.color ?? null;
  if (g.kind === "linear" && g.from[0] === g.to[0] && g.from[1] === g.to[1]) return last;
  if (g.kind === "radial" && g.radius === 0) return last;
  return null;
}

/** A `Rect`: its paint, and the stroke drawn inside the box (the stroke's center line inset by half its width). */
export interface RectShape {
  readonly fill: Paint | null;
  readonly stroke: Rgba | null;
  /** The stroke width; 0 = no stroke. */
  readonly strokeWidth: number;
  readonly radius: number;
  /** The rectangle the SVG `<rect>` draws: inset by half the stroke, its radius reduced by the same. */
  readonly inset: number;
  readonly rx: number;
}

/** The `Rect`'s shape; `null` = nothing to draw. */
export function rectShape(p: Readonly<Record<string, unknown>>, path: string): RectShape | null {
  const fill = p.fill === undefined || p.fill === "none" ? null : paintOf(p.fill, path);
  const stroke = p.stroke === undefined || p.stroke === "none" ? null : colorOf(p.stroke, "<Rect> stroke", path);
  const sw = p.strokeWidth ?? (stroke === null ? 0 : 1);
  if (!finite(sw) || sw < 0) throw sceneError(`<Rect> strokeWidth={${show(sw)}}, at ${path}`);
  const radius = p.radius ?? 0;
  if (!finite(radius) || radius < 0) throw sceneError(`<Rect> radius={${show(radius)}}, at ${path}`);
  const strokeWidth = stroke === null ? 0 : sw;
  if (fill === null && strokeWidth === 0) return null;
  const inset = strokeWidth / 2;
  return { fill, stroke: strokeWidth === 0 ? null : stroke, strokeWidth, radius, inset, rx: Math.max(0, radius - inset) };
}

/**
 * `Sprite.tint` as straight `[r, g, b, a]` multipliers of the source's straight color and alpha: a color, or a
 * brightness factor `k` (`[k, k, k, 1]`, may exceed 1; the result is a valid color, its channels clamped to 1).
 */
export function tintOf(value: unknown, path: string): readonly [number, number, number, number] {
  if (value === undefined) return [1, 1, 1, 1];
  if (typeof value === "number") {
    if (!(Number.isFinite(value) && value >= 0)) throw sceneError(`<Sprite> tint ${String(value)}, at ${path}`);
    return [value, value, value, 1];
  }
  const c = colorOf(value, "<Sprite> tint", path);
  return [c.r, c.g, c.b, c.a];
}

/**
 * A `Text` laid out in its box: lines broken by Oxtrope's rule at `wrap`, aligned within the wrap width when `wrap` is
 * a number (else the box width). One font (a string, or runs all in the `Text`'s font): each line centred vertically in
 * its line box (`y` = the line's center, `dominant-baseline: central`). Runs in more than one font: each line box holds
 * the `Text`'s font as a strut and each run's font on one alphabetic baseline, every font's box its ascent and descent
 * with half of its line height's leading above and below (`y` = the baseline); for one font that is the same baseline
 * as the centred line.
 */
export interface TextLayout {
  /** The text, runs joined. */
  readonly text: string;
  readonly font: ResolvedFont;
  readonly color: Rgba;
  readonly lines: readonly Line[];
  /** The `x` of every line: its start, center or end. */
  readonly anchorX: number;
  readonly anchor: "start" | "middle" | "end";
  /** `central`: `lineY(i)` is line `i`'s center; `alphabetic`: its baseline (runs in more than one font). */
  readonly baseline: "central" | "alphabetic";
  /** The `y` of line `i` (`baseline`). */
  readonly lineY: (i: number) => number;
  /** The top and height of line `i`'s box. */
  readonly lineBox: (i: number) => { readonly top: number; readonly height: number };
  /** The runs (`null` for a string `text`) and the pieces of line `i`. */
  readonly runs: readonly ResolvedRun<Rgba>[] | null;
  readonly pieces: (i: number) => readonly LinePiece[];
  /** The UTF-16 start of line `i` in `text`. */
  readonly lineStart: (i: number) => number;
  /** `shadow.blur / 2`: the Gaussian deviation (as CSS `text-shadow`). */
  readonly shadow: { readonly sigma: number; readonly color: Rgba } | null;
  /** The box of the glyphs and their shadow, padded by the largest font size and 3σ, in box px; reading it measures the lines. */
  readonly padded: Box;
  /** Without `wrap`, boxes inside and around `padded` that need no measure; `null`: the lines are measured. */
  readonly unmeasured: { readonly inside: Box; readonly around: Box } | null;
}

/** Px no line is as wide as (a measured width is at most an `f32`), and small enough that a matrix keeps it finite. */
const WIDER_THAN_ANY_LINE = 1e100;

/** The text engine of a backend for `textLayout`: `measureText`, and for runs in several fonts a `RunEngine`. */
export interface TextEngine {
  readonly measure: Measure;
  readonly runs?: RunEngine;
}

const RUN_KEYS: ReadonlySet<string> = new Set(["text", "font", "color"]);

/** A `FontSpec` whose keys set to `undefined` are left out (an unset key keeps the `Text`'s). */
const setKeys = (f: unknown): Record<string, unknown> =>
  typeof f === "object" && f !== null ? Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) : {};

/**
 * The runs of `text` (code 1 for a bad one): each an object with a string `text`, a `font` whose set keys replace the
 * `Text`'s, a `color`; another key is refused.
 */
function runsOf(
  value: readonly unknown[], base: FontSpec | undefined, baseColor: Rgba, path: string, bad: (what: string) => never,
): ResolvedRun<Rgba>[] {
  let start = 0;
  return value.map((r, i) => {
    const at = `text[${String(i)}]`;
    if (typeof r !== "object" || r === null || Array.isArray(r)) bad(`${at} ${show(r)} (a run is { text, font?, color? })`);
    const run = r as Record<string, unknown>;
    for (const k of Object.keys(run)) if (!RUN_KEYS.has(k)) bad(`${at} key ${JSON.stringify(k)} (a run takes text, font and color)`);
    if (typeof run.text !== "string") bad(`${at}.text ${show(run.text)}`);
    if (run.font !== undefined && (typeof run.font !== "object" || run.font === null)) bad(`${at}.font ${show(run.font)}`);
    const font = resolveFont({ ...setKeys(base), ...setKeys(run.font) }, (what) => bad(`${at}.${what}`));
    const color = run.color === undefined ? baseColor : colorOf(run.color, `<Text> ${at}.color`, path);
    const out = { text: run.text, font, color, start };
    start += out.text.length;
    return out;
  });
}

/** `null` = nothing to draw (no text, or only empty lines). */
export function textLayout(
  p: Readonly<Record<string, unknown>>, boxW: number, engine: TextEngine | Measure, memo: LayoutMemo | undefined, path: string,
): TextLayout | null {
  const { measure, runs: runEngine } = typeof engine === "function" ? { measure: engine, runs: undefined } : engine;
  const bad = (what: string): never => {
    throw sceneError(`<Text> ${what} is not valid, at ${path}`);
  };
  if (typeof p.text !== "string" && !Array.isArray(p.text)) bad(`text={${String(p.text)}}`);
  const font = resolveFont(p.font as FontSpec | undefined, bad);
  const color = colorOf(p.color ?? "black", "<Text> color", path);
  const runs = Array.isArray(p.text) ? runsOf(p.text as unknown[], p.font as FontSpec | undefined, color, path, bad) : null;
  const content = runs === null ? (p.text as string) : runs.map((r) => r.text).join("");
  const align = p.align ?? "left";
  if (align !== "left" && align !== "center" && align !== "right") bad(`align ${JSON.stringify(align)}`);
  const wrap = p.wrap ?? "none";
  if (wrap !== "none" && !(finite(wrap) && wrap > 0)) bad(`wrap ${JSON.stringify(wrap)}`);
  const shadowProp = p.shadow as { blur?: unknown; color?: unknown } | undefined;
  let shadow: { sigma: number; color: Rgba } | null = null;
  if (shadowProp !== undefined) {
    if (!finite(shadowProp.blur) || shadowProp.blur < 0) bad(`shadow.blur ${String(shadowProp.blur)}`);
    shadow = { sigma: (shadowProp.blur as number) / 2, color: colorOf(shadowProp.color, "<Text> shadow.color", path) };
  }
  // One font: each line centred in its line box; several: a strut and a baseline per line (`TextLayout`).
  const oneFont = runs === null || runs.every((r) => sameFont(r.font, font));
  const needs = (): RunEngine => {
    if (runEngine === undefined) throw usageError(`<Text> runs in more than one font need the backend's run engine, at ${path}`);
    return runEngine;
  };
  const runLines: RunLine[] | null = runs === null ? null : layoutRuns(runs, wrap as number | "none", measure, oneFont ? NO_RUNS : needs(), memo);
  const lines: readonly PlacedLine[] = runLines ?? layoutLines(content, font, wrap as number | "none", measure, memo);
  if (lines.every((l) => l.text === "")) return null;
  const area = wrap === "none" ? boxW : (wrap as number);
  const anchorX = align === "left" ? 0 : align === "center" ? area / 2 : area;
  const lh = font.lineHeight;
  // The line boxes: equal for one font; for several, each line's strut and run boxes on one baseline.
  const tops: number[] = [];
  const heights: number[] = [];
  const ys: number[] = [];
  if (oneFont) {
    lines.forEach((_, i) => {
      tops.push(i * lh);
      heights.push(lh);
      ys.push(i * lh + lh / 2);
    });
  } else {
    const metrics = new Map<string, FontMetrics>();
    const box = (f: ResolvedFont): [number, number] => {
      const key = `${f.css}\0${f.variations}`;
      let m = metrics.get(key);
      if (m === undefined) {
        m = f.variations === "" ? needs().fontMetrics(f.css) : needs().fontMetrics(f.css, f.variations);
        metrics.set(key, m);
      }
      const half = (f.lineHeight - (m.ascent + m.descent)) / 2;
      return [m.ascent + half, m.descent + half];
    };
    let top = 0;
    (runLines as RunLine[]).forEach((l) => {
      let [above, below] = box(font);
      for (const piece of l.pieces) {
        const [a, b] = box((runs)[piece.run]?.font as ResolvedFont);
        above = Math.max(above, a);
        below = Math.max(below, b);
      }
      tops.push(top);
      heights.push(above + below);
      ys.push(top + above);
      top += above + below;
    });
  }
  const total = lines.length === 0 ? 0 : (tops[lines.length - 1] as number) + (heights[lines.length - 1] as number);
  // A line is drawn anchored by the extent of its advances (SVG 2). Negative letter spacing can make advances negative:
  // then the extent is at most the width's size plus twice the spacing per UTF-16 unit, a bound that needs no layout
  // (the pen goes at most that far back from its start, and as far beyond its end).
  const back = Math.max(0, -font.letterSpacing, ...(runs ?? []).map((r) => -r.font.letterSpacing));
  const k = align === "left" ? 0 : align === "center" ? 0.5 : 1;
  const size = Math.max(font.size, ...(runs ?? []).map((r) => r.font.size));
  const pad = size + (shadow === null ? 0 : 3 * shadow.sigma);
  const paddedAt = (widthOf: (l: PlacedLine) => number): Box => {
    let [left, right] = [Infinity, -Infinity];
    for (const l of lines) {
      const extent = Math.abs(widthOf(l)) + 2 * back * l.text.length;
      left = Math.min(left, anchorX - k * extent);
      right = Math.max(right, anchorX + (1 - k) * extent);
    }
    return [left - pad, 0 - pad, right + pad, total + pad];
  };
  let padded: Box | undefined;
  return {
    text: content, font, color, lines, anchorX, anchor: align === "left" ? "start" : align === "center" ? "middle" : "end",
    baseline: oneFont ? "central" : "alphabetic",
    lineY: (i) => ys[i] ?? 0, lineBox: (i) => ({ top: tops[i] ?? 0, height: heights[i] ?? 0 }),
    runs, pieces: (i) => runLines?.[i]?.pieces ?? [], lineStart: (i) => lines[i]?.start ?? 0,
    shadow,
    get padded() {
      return (padded ??= paddedAt((l) => l.width));
    },
    unmeasured: wrap === "none" ? { inside: paddedAt(() => 0), around: paddedAt(() => WIDER_THAN_ANY_LINE) } : null,
  };
}

/** A run engine never asked (runs all in one font measure as one text). */
const NO_RUNS: RunEngine = {
  measureRuns: () => {
    throw new Error("unreachable: one font measures as one text");
  },
  fontMetrics: () => {
    throw new Error("unreachable: one font needs no metrics");
  },
};

/** The SVG attributes of a `Text` run's `<tspan>` where they differ from the `<text>`'s. */
export function runAttrs(base: ResolvedFont, baseColor: Rgba, run: ResolvedRun<Rgba>): [string, string | number][] {
  const out: [string, string | number][] = [];
  const f = run.font;
  if (f.family !== base.family) out.push(["font-family", f.family]);
  if (f.size !== base.size) out.push(["font-size", f.size]);
  if (f.weight !== base.weight) out.push(["font-weight", f.weight]);
  if (f.style !== base.style) out.push(["font-style", f.style]);
  if (f.letterSpacing !== base.letterSpacing) out.push(["letter-spacing", f.letterSpacing]);
  if (f.variations !== base.variations) out.push(["font-variation-settings", f.variations === "" ? "normal" : f.variations]);
  const c = run.color;
  if (c.r !== baseColor.r || c.g !== baseColor.g || c.b !== baseColor.b || c.a !== baseColor.a) {
    const paint = svgColor(c);
    out.push(["fill", paint.paint]);
    if (paint.opacity < 1 || baseColor.a < 1) out.push(["fill-opacity", paint.opacity]);
  }
  return out;
}

// ---- Sources ----

/** A value for an error message, cut to 80 characters (a data URL can be long). */
const shortJson = (v: string): string => JSON.stringify(v.length > 80 ? `${v.slice(0, 80)}…` : v);

/** A `Sprite` image source: an address the host's `staticFile` built, or a canvas. */
export type ImageSource = { readonly address: string } | { readonly canvas: CanvasSource };

/**
 * `Sprite.src`/`mask`: a `staticFile` address (`isAddress`: the backend's form of it) or a canvas; anything else is
 * code 1.
 */
export function imageSourceOf(value: unknown, what: "src" | "mask", isAddress: (s: string) => boolean, path: string): ImageSource {
  if (typeof value === "string") {
    if (!isAddress(value)) throw sceneError(`<Sprite> ${what} ${shortJson(value)}: a staticFile address or a canvas, at ${path}`);
    return { address: value };
  }
  if (typeof value === "object" && value !== null && "getContext" in value) return { canvas: value as CanvasSource };
  throw sceneError(`<Sprite> ${what} is neither a staticFile address nor a canvas, at ${path}`);
}

/** A `Video`: `src` a `staticFile` address, `frame`, `w`, `h` finite, `fit` `fill` (default), `contain` or `cover`. */
export interface VideoSpec {
  readonly src: string;
  readonly frame: number;
  readonly w: number;
  readonly h: number;
  readonly fit: "fill" | "contain" | "cover";
}

export function videoOf(p: Readonly<Record<string, unknown>>, isAddress: (s: string) => boolean, path: string): VideoSpec {
  if (typeof p.src !== "string" || !isAddress(p.src))
    throw sceneError(`<Video> src ${typeof p.src === "string" ? shortJson(p.src) : show(p.src)} is not a staticFile address, at ${path}`);
  for (const key of ["frame", "w", "h"]) if (!finite(p[key])) throw sceneError(`<Video> ${key}={${show(p[key])}}, at ${path}`);
  const fit = p.fit ?? "fill";
  if (fit !== "fill" && fit !== "contain" && fit !== "cover") throw sceneError(`<Video> fit ${JSON.stringify(fit)}, at ${path}`);
  return { src: p.src, frame: p.frame as number, w: p.w as number, h: p.h as number, fit };
}

/** Brands of an ISO BMFF `ftyp` box (`imageRefusal`): HEIF (ISO/IEC 23008-12; HEIC in the message), its generic
 * brands (`mif1`, `mif2`, `msf1`: the compatible brands decide), AVIF. */
const HEIF_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "mif2", "msf1"]);
const GENERIC_BRANDS = new Set(["mif1", "mif2", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis", "avio"]);
/** The compatible brands of an `ftyp` box are read up to this many bytes into the file. */
const FTYP_READ = 256;
/** The prolog of an SVG file is read up to this many bytes. */
const SVG_READ = 64 * 1024;
const ascii = (bytes: Uint8Array, from: number, to: number): string => String.fromCharCode(...bytes.subarray(from, to));
const space = (b: number | undefined): boolean => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d;

/**
 * Why an image file is refused with code 2, by its bytes (the native decoder's rule, `oxtrope-assets` `refusal`, with
 * the same messages). A leading ISO BMFF `ftyp` box: a specific major brand decides (AVIF or HEIF, named HEIC), else
 * the first AVIF compatible brand, else any HEIF one; the compatible brands end at the box size, at 256 bytes and at
 * the end of the bytes, and a box size below 16 (0 included) gives the major brand only. An SVG document
 * (`svgSignature`): not decoded to pixels. `null`: not refused here (a PNG, a JPEG, a WebP, or bytes the decoder
 * refuses on its own).
 */
export function imageRefusal(bytes: Uint8Array): string | null {
  const HEIC = "HEIC images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
  const AVIF = "AVIF images are not supported yet (it needs a second decoder path); use PNG, JPEG or WebP";
  const SVG = "SVG files are not decoded to pixels; draw an SVG file as a Sprite src or an SVG <image href>, or with <Svg>";
  if (bytes.length >= 12 && ascii(bytes, 4, 8) === "ftyp") {
    const size = ((bytes[0] ?? 0) * 2 ** 24) + ((bytes[1] ?? 0) << 16) + ((bytes[2] ?? 0) << 8) + (bytes[3] ?? 0);
    const end = Math.min(size, FTYP_READ, bytes.length);
    const major = ascii(bytes, 8, 12);
    if (AVIF_BRANDS.has(major)) return AVIF;
    if (HEIF_BRANDS.has(major) && !GENERIC_BRANDS.has(major)) return HEIC;
    let heif = HEIF_BRANDS.has(major);
    for (let at = 16; at + 4 <= end; at += 4) {
      const brand = ascii(bytes, at, at + 4);
      if (AVIF_BRANDS.has(brand)) return AVIF;
      heif ||= HEIF_BRANDS.has(brand);
    }
    return heif ? HEIC : null;
  }
  return svgSignature(bytes) ? SVG : null;
}

/**
 * An SVG document by its bytes (Oxtrope's rule, the native decoder's `svg_signature`): after an optional UTF-8 BOM and
 * the prolog (ASCII whitespace, `<?…?>`, `<!--…-->`, `<!DOCTYPE …>` with its internal subset) within the first 64 KiB,
 * the first start tag is `<svg` followed by whitespace, `>` or `/`. Such a file is drawn as an SVG image by a `Sprite`
 * and an SVG `<image href>` and rasterized at its own size by the native loaders.
 */
export function svgSignature(bytes: Uint8Array): boolean {
  const from = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  const head = bytes.subarray(from, from + SVG_READ);
  const at = (i: number, s: string): boolean => i + s.length <= head.length && ascii(head, i, i + s.length) === s;
  const find = (i: number, s: string): number | null => {
    for (let k = i; k + s.length <= head.length; k++) if (at(k, s)) return k + s.length;
    return null;
  };
  let i = 0;
  for (;;) {
    while (space(head[i])) i++;
    let next: number | null;
    if (at(i, "<?")) next = find(i + 2, "?>");
    else if (at(i, "<!--")) next = find(i + 4, "-->");
    else if (at(i, "<!DOCTYPE")) {
      next = null;
      let depth = 0;
      for (let k = i; k < head.length; k++) {
        const b = head[k];
        if (b === 0x5b) depth++;
        else if (b === 0x5d) depth = Math.max(0, depth - 1);
        else if (b === 0x3e && depth === 0) {
          next = k + 1;
          break;
        }
      }
    } else break;
    if (next === null) return false;
    i = next;
  }
  const after = head[i + 4];
  return at(i, "<svg") && (space(after) || after === 0x3e || after === 0x2f);
}

/**
 * Why the native decoder refuses `bytes` with code 1 by their signature (`oxtrope-assets` `decode`, with the same
 * messages): not a PNG, JPEG or WebP, a Radiance HDR named apart. `null`: a signature the decoder takes (the decode
 * itself may still fail). The DOM backend refuses what the browser would draw but Oxtrope does not (a GIF), as
 * natively.
 */
export function imageUndecodable(bytes: Uint8Array): string | null {
  const starts = (sig: readonly number[], at = 0): boolean => sig.every((b, i) => bytes[at + i] === b);
  const text = (s: string, at = 0): boolean => starts(Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)), at);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) || starts([0xff, 0xd8, 0xff])) return null;
  if (text("RIFF") && text("WEBP", 8)) return null;
  if (text("#?RADIANCE") || text("#?RGBE"))
    return "a Radiance HDR image is not decoded by the engine; load it with three's HDRLoader";
  return "not a PNG, JPEG or WebP image";
}

// ---- Sprite ----

/** A `Sprite`'s modes. */
export interface SpriteMode {
  readonly fit: "fill" | "contain" | "cover";
  readonly repeat: boolean;
}

/** `fit` (code 1). */
export function spriteMode(p: Readonly<Record<string, unknown>>, path: string): SpriteMode {
  const fit = p.fit ?? "fill";
  if (fit !== "fill" && fit !== "contain" && fit !== "cover") throw sceneError(`<Sprite> fit ${JSON.stringify(fit)}, at ${path}`);
  return { fit, repeat: p.repeat === true };
}

/**
 * The cutout in source px: `uv`, default the whole source of `size`. Its numbers are finite and its size positive;
 * without `repeat` it lies within the source (a cutout past the source = code 1).
 */
export function cutoutOf(uv: unknown, size: SourceSize, repeat: boolean, path: string): Cutout {
  const { width: sw, height: sh } = size;
  if (!(finite(sw) && finite(sh) && sw > 0 && sh > 0)) throw sceneError(`<Sprite> source of size ${show(sw)}×${show(sh)}, at ${path}`);
  const cut = (uv ?? { x: 0, y: 0, w: sw, h: sh }) as Cutout;
  for (const k of ["x", "y", "w", "h"] as const) if (!finite(cut[k])) throw sceneError(`<Sprite> uv.${k} is not a finite number, at ${path}`);
  if (!(cut.w > 0 && cut.h > 0)) throw sceneError(`<Sprite> uv of size ${fmt(cut.w)}×${fmt(cut.h)}, at ${path}`);
  if (!repeat && (cut.x < 0 || cut.y < 0 || cut.x + cut.w > sw || cut.y + cut.h > sh))
    throw sceneError(
      `<Sprite> uv ${fmt(cut.w)}×${fmt(cut.h)} at (${fmt(cut.x)}, ${fmt(cut.y)}) reaches past the ${fmt(sw)}×${fmt(sh)} source; ` +
        `only a repeating Sprite may, at ${path}`,
    );
  return cut;
}

// ---- Layers, clips and groups ----

/** The `Rect`'s color when it is a `Solid` layer (solid, no stroke, no rounding, axis-aligned); else `null`. */
export function solidFill(shape: RectShape, m: Matrix): Rgba | null {
  const { fill } = shape;
  return fill !== null && "r" in fill && shape.stroke === null && shape.radius === 0 && axisAligned(m) ? fill : null;
}

/**
 * An item of a lowered subtree: (part of) an SVG document, or a non-SVG layer, with its blend (a vector primitive with
 * another blend than `normal` is an SVG layer of its own).
 */
export type Lowered = { readonly kind: "vector" | "layer"; readonly blend: Blend };

/**
 * How a `Group`'s isolated opacity lowers: only `normal` SVG → `<g opacity>` in its document; one `normal`-blend layer
 * → that layer's multiplier; otherwise (several layers, or one layer of another blend, which must not blend with the
 * backdrop) a compositor group, also when an item is under an effect or a blend inside this group (`effected`): the
 * opacity applies after those. `none`: nothing to draw.
 */
export function isolationOf(items: readonly Lowered[], effected: boolean): "none" | "vector" | "multiplier" | "group" {
  const first = items[0];
  if (first === undefined) return "none";
  if (effected) return "group";
  if (items.every((i) => i.kind === "vector" && i.blend === "normal")) return "vector";
  if (items.length === 1 && first.kind === "layer" && first.blend === "normal") return "multiplier";
  return "group";
}

/** Compositor groups nest at most this deep. */
export const MAX_GROUP_DEPTH = 15;

/** Code 1 for a layer in compositor groups nested `depth` deep, past `MAX_GROUP_DEPTH`. */
export function checkGroupDepth(depth: number, path: string): void {
  if (depth > MAX_GROUP_DEPTH)
    throw sceneError(`isolated-opacity groups nest ${String(depth)} deep; at most ${String(MAX_GROUP_DEPTH)}, at ${path}`);
}

/** A `Stage`'s box: `width` × `height` px, finite and ≥ 0 (code 1 otherwise); 0 draws nothing. */
export function stageBox(p: Readonly<Record<string, unknown>>, path: string): { readonly w: number; readonly h: number } {
  const { width, height } = p;
  if (!(finite(width) && finite(height) && width >= 0 && height >= 0))
    throw sceneError(`<Stage> ${show(width)}×${show(height)}: width and height are finite px ≥ 0, at ${path}`);
  return { w: width, h: height };
}

/** The `Shot`s in a subtree of the model (`Svg` content holds none). */
export function countShots(list: readonly unknown[]): number {
  let n = 0;
  for (const node of list) {
    if (typeof node !== "object" || node === null) continue;
    const { kind, children } = node as { kind?: unknown; children?: unknown };
    if (kind === "Shot") n++;
    if (kind !== "Svg" && Array.isArray(children)) n += countShots(children);
  }
  return n;
}


/** The code 2 message of a `Group` with a `backdropBlur` around a `<Shot>`, the same in both backends. */
export const backdropAroundShot = (path: string): string =>
  `a <Group> with backdropBlur around a <Shot>: its backdrop is the frame under the shot while its content is inside ` +
  `the shot, one compositor group across two panels, which the single pass over panels cannot hold; not supported yet ` +
  `(it needs the shot drawn into a texture); put the backdropBlur on a <Group> inside the <Shot>, ` +
  `at ${path}`;

/** The code 1 message of a `Group` with an effect whose layers are in two panels, the same in both backends. */
export const effectAcrossPanels = (path: string): string =>
  `a <Group> with a filter, mask or backdropBlur spans more than one panel (a <Shot>, or the layers outside one between shots), at ${path}`;

/**
 * The content of line `i` of a `Text`, as both backends write it in the line's `<tspan>`: a string `text`'s line as it
 * is; with runs, each piece either as text (a run drawn as the `<text>`) or as a `<tspan>` with the attributes where
 * its run differs (`runAttrs`), adjacent text pieces joined.
 */
export function lineContent(t: TextLayout, i: number): (string | { readonly attrs: [string, string | number][]; readonly text: string })[] {
  const line = t.lines[i];
  if (line === undefined) return [];
  if (t.runs === null) return [line.text];
  const out: (string | { attrs: [string, string | number][]; text: string })[] = [];
  for (const piece of t.pieces(i)) {
    const attrs = runAttrs(t.font, t.color, t.runs[piece.run] as ResolvedRun<Rgba>);
    const last = out[out.length - 1];
    if (attrs.length === 0 && typeof last === "string") out[out.length - 1] = last + piece.text;
    else out.push(attrs.length === 0 ? piece.text : { attrs, text: piece.text });
  }
  return out;
}
