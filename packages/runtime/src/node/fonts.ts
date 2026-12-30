// Fonts without a browser. `registerFont` registers a file once in the rasterizer's `fontdb` (`register_font`; a WOFF
// or WOFF2 file decoded there), the one font library of canvas, SVG and `Text`: canvas text lays out through the same
// native engine (./canvas-text.ts, `canvas_text`), so no file reaches `skia-canvas`. `measureText` measures through the
// rasterizer's own text layout (`measure_text`). Fallback is reported once per (composition, family or codepoint) from
// the session's one warning record (shared by canvas, SVG and `Text`; a session renders one composition): the session
// writes each line in Rust with the composition id and the element path or, for canvas, the scene call site (one
// formatter). `FontFace`/`document.fonts` do not exist.
import type { FontMetrics, LineRun, RunPiece, ShapedLine, ShapedPathSpan } from "@oxtrope/2d";
import { fileURLToPath } from "node:url";
import type { TextLineDto } from "../../native/index.js";
import { sceneError, usageError } from "../core/errors.ts";
import { forgetCanvasFonts, useCanvasTextSession, type CanvasTextSession } from "./canvas-text.ts";

/** The options of `registerFont`. */
export interface RegisterFontOptions {
  /** The weights the file is for, as in CSS `@font-face`: one, `"700"`, or a range, `"100 900"` (the default). */
  readonly weight?: string;
}

/** The session methods fonts use (`RenderSession`). */
export interface FontSession extends CanvasTextSession {
  register_font(family: string, path: string, weight: string): void;
  /** The layout cache and outline table go natively (a new generation of the outline table). */
  release_text_cache?(): number;
  /** `variations`: a `Text` font's variation axes, a `font-variation-settings` value. */
  measure_text(text: string, cssFont: string, letterSpacing?: number, variations?: string): number;
  /** `Text` with styled runs; a session without them refuses such text. */
  measure_runs?(runs: TextRunDto[]): number;
  font_metrics?(cssFont: string, variations?: string): { ascent: number; descent: number };
  text_line?(runs: TextRunDto[]): TextLineDto;
  /** A `Text` as outline paths: the spans of its `<text>` document. */
  text_paths?(svg: string): { spans: ShapedPathSpan[] };
}

/** A run of `measure_runs`/`text_line`. */
interface TextRunDto {
  text: string;
  cssFont: string;
  letterSpacing?: number;
  variations?: string;
}

/** A run piece as the native call takes it: no `variations` key for none. */
const runDto = (r: { readonly text: string; readonly cssFont: string; readonly letterSpacing: number; readonly variations: string }): TextRunDto =>
  r.variations === ""
    ? { text: r.text, cssFont: r.cssFont, letterSpacing: r.letterSpacing }
    : { text: r.text, cssFont: r.cssFont, letterSpacing: r.letterSpacing, variations: r.variations };

/** The default weight descriptor. */
const DEFAULT_WEIGHT = "100 900";

/** `closed`: no session; `open`: from `installRuntime` until the wait; `sealed`: after the wait. */
let state: "closed" | "open" | "sealed" = "closed";
let session: FontSession | undefined;
/** One outcome per (family, file). */
const loads = new Map<string, Promise<void>>();

/**
 * Makes a font file (TTF, OTF, WOFF or WOFF2) available to `Text`, SVG text and 2D canvases. Call it while the entry file
 * loads, outside components: once the fonts are loaded, before the first frame, it is `OX_USAGE`. There is no need to
 * wait for the promise: the first frame does, and a file that does not load ends the run with `OX_SCENE`.
 *
 * @param family - The name to use as a font family.
 * @param url - The file as a `file:` URL, as `import url from "./Font.woff2"` gives it.
 * @param options - The weights of the file.
 *
 * @example
 * ```ts
 * import { registerFont } from "@oxtrope/react";
 * import inter from "./fonts/Inter-Variable.woff2";
 *
 * void registerFont("Inter", inter, { weight: "100 900" });
 * ```
 *
 * TypeScript needs one declaration in the project for such imports, in a file such as `fonts.d.ts`:
 * ```ts
 * declare module "*.woff2" {
 *   const url: string;
 *   export default url;
 * }
 * ```
 */
export function registerFont(family: string, url: string, options: RegisterFontOptions = {}): Promise<void> {
  if (state === "closed" || session === undefined) throw usageError("registerFont before the host set up the runtime");
  if (state === "sealed") throw usageError(`registerFont(${JSON.stringify(family)}) after the fonts were loaded: register fonts during module evaluation`);
  if (typeof family !== "string" || family.trim() === "") throw usageError(`registerFont: family ${JSON.stringify(family)} is not a name`);
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch {
    throw usageError(`registerFont(${JSON.stringify(family)}): ${JSON.stringify(url)} is not a file: URL`);
  }
  const failed = (err: unknown): Promise<void> => {
    const p = Promise.reject(sceneError(`registerFont(${JSON.stringify(family)}, ${url}): ${err instanceof Error ? err.message : String(err)}`));
    // The driver's wait reports it; a caller that ignores the promise does not end the process first.
    p.catch(() => undefined);
    return p;
  };
  const key = `${family}\0${path}`;
  try {
    // Every descriptor reaches the native library (it keeps one face per (family, file, descriptor)).
    session.register_font(family, path, options.weight ?? DEFAULT_WEIGHT);
  } catch (err) {
    // A file that is missing or not a font fails the run at the font wait; any other error is the engine's.
    const code = (err as { code?: unknown }).code;
    if (code !== "OX_IO" && code !== "OX_SCENE") throw err;
    const p = failed(err);
    loads.set(key, p);
    return p;
  }
  // A new face or descriptor changes what the native library resolves (a new weight range included). The canvas
  // binding drops its kept outlines, so the native outline table starts a new generation with it: a registration the
  // library already holds changes nothing natively, and its ids would otherwise stay sent.
  session.release_text_cache?.();
  forgetCanvasFonts();
  textFonts.clear();
  let load = loads.get(key);
  if (load === undefined) {
    load = Promise.resolve();
    loads.set(key, load);
  }
  return load;
}

/**
 * The width of one line of text in px, as `Text` draws it without letter spacing.
 *
 * @param text - The line.
 * @param cssFont - A CSS `font` value, such as `"700 48px Inter"`. One that is not valid measures as `10px sans-serif`.
 */
export function measureText(text: string, cssFont: string): number {
  if (state === "closed" || session === undefined) throw usageError("measureText before the host set up the runtime");
  return session.measure_text(text, cssFont);
}

/**
 * The advance width of `text` in `cssFont` drawn with `letterSpacing` px in the variation axes `variations` (a
 * `Text` font's), through the rasterizer: the `measureText` of the 2D backend and the layout, which measure lines as
 * drawn.
 */
export function measureSpaced(text: string, cssFont: string, letterSpacing = 0, variations = ""): number {
  if (state === "closed" || session === undefined) throw usageError("measureText before the host set up the runtime");
  if (variations !== "") return session.measure_text(text, cssFont, letterSpacing, variations);
  return letterSpacing === 0 ? session.measure_text(text, cssFont) : session.measure_text(text, cssFont, letterSpacing);
}

/** The session's text methods for styled runs; a session without them is a usage error. */
function textSession(what: string): Required<FontSession> {
  if (state === "closed" || session === undefined) throw usageError(`${what} before the host set up the runtime`);
  if (session.measure_runs === undefined || session.font_metrics === undefined || session.text_line === undefined)
    throw usageError(`${what}: this session has no native text layout of runs`);
  return session as Required<FontSession>;
}

/**
 * The advance width of one line of styled runs, each in its own CSS font and letter spacing, through the rasterizer's
 * layout (one text shaped across the runs, the spacing as drawn).
 */
export function measureRuns(pieces: readonly RunPiece[]): number {
  return textSession("measureRuns").measure_runs(pieces.map(runDto));
}

/** A CSS font's ascent and descent, at a `Text` font's variation axes, as the rasterizer resolves baselines (`font_metrics`). */
export function fontMetrics(cssFont: string, variations = ""): FontMetrics {
  const s = textSession("fontMetrics");
  return variations === "" ? s.font_metrics(cssFont) : s.font_metrics(cssFont, variations);
}

/** One line of runs laid out as the rasterizer draws it: its clusters and glyphs (`text_line`, the query). */
export function textLine(runs: readonly LineRun[]): ShapedLine {
  return textSession("queryText").text_line(runs.map(runDto));
}

/** The outline paths of a `Text`'s `<text>` document, span by span, as the rasterizer draws it (`text_paths`). */
export function textPathSpans(svg: string): { spans: readonly ShapedPathSpan[] } {
  if (state === "closed" || session === undefined) throw usageError("textPaths before the host set up the runtime");
  if (session.text_paths === undefined) throw usageError("textPaths: this session has no native text paths");
  return session.text_paths(svg);
}

/** Host only (`installRuntime`): registration opens. */
export function openFontRegistry(fontSession: FontSession): void {
  // Resolutions belong to a session's font library.
  if (session !== fontSession) textFonts.clear();
  useCanvasTextSession(fontSession);
  session = fontSession;
  if (state === "closed") state = "open";
}

/**
 * Host only (after `import(entry)`): waits for every font registered so far, then closes registration. Rejects with the
 * first failed registration.
 */
export async function fontsLoaded(): Promise<void> {
  if (state === "closed") throw usageError("the font wait before the host set up the runtime");
  try {
    await Promise.all(loads.values());
  } finally {
    state = "sealed";
  }
}

// ---- `Text` ----

/** `css\0text` already resolved (cleared by a registration, and when it holds `TEXT_FONTS`). */
const textFonts = new Set<string>();
/** The bound of the texts already reported: texts that change every frame would grow the set for the whole render. */
export const TEXT_FONTS = 16384;

/**
 * The native 2D backend's `reportFont`: the native font library (the one matcher) resolves `cssFont` for `text`; the
 * text's issues go to the composition's one warning record (shared with canvas and SVG), and the session writes the
 * lines of those reported for the first time with the `Text`'s element path. The clamped weight is the rasterizer's own
 * (its pre-pass). An invalid font is a scene error.
 */
export function reportTextFont(cssFont: string, text: string, path: string): void {
  const key = `${cssFont}\0${text}`;
  if (textFonts.has(key)) return;
  // `Text` draws every family at its own matched weight and instance: no canvas-only issues.
  if (state === "closed" || session === undefined) throw usageError("<Text> before the host set up the runtime");
  const font = session.resolve_font(cssFont, text, path);
  if (!font.valid) throw sceneError(`<Text> font ${JSON.stringify(cssFont)} is not a CSS font value, at ${path}`);
  if (textFonts.size >= TEXT_FONTS) textFonts.clear();
  textFonts.add(key);
}

export { resolveCanvasFont } from "./canvas-text.ts";
