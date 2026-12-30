// The parts of the model → DOM function (./mount-dom.ts) that need no model walk: the CSS of clips and matrices, the
// image pipeline of `Sprite` and SVG `<image>` (read, sniff as natively, decode, cutouts) with its caches, and the
// browser defaults. Promises carry React's `status`/`value`/`reason` fields when settled here, so `peek` (and React's
// `use`, when `DomBackend` waits on them) reads them without waiting.
import { addressLabel, isDataUrl, processDataUrl } from "./data-url.ts";
import { sceneError, usageError } from "./errors.ts";
import { IDENTITY, affinePart, apply, fmt, isAffine, type Box, type Matrix, type Projective } from "./matrix.ts";
import type { CanvasSource, Cutout, SourceSize } from "./model.ts";
import { imageRefusal, imageSourceOf, imageUndecodable, svgSignature } from "./props.ts";
import { OWN_ID_PREFIX, SVG_DESCRIPTIVE, SVG_ELEMENTS } from "./svg.ts";
import { MAX_SVG_DEPTH, svgImageHrefs, svgIntrinsicSize } from "./svg-image.ts";
import type { FontMetrics, LayoutMemo, Measure } from "./text.ts";

/** The host functions of the image pipeline (`DomBackendProps`, `MountDomOptions`). */
export interface ImageHost {
  /** The host's `loadImage`; `null` = the default (`fileImage`, `browserLoadImage`). */
  readonly loadImage: ((href: string) => Promise<SourceSize>) | null;
  readonly readImage: (href: string) => Promise<Uint8Array>;
  /** The host's `cutImage`; `null` = the default (`browserCutImage`). */
  readonly cutImage: CutImage | null;
  readonly isAddress: (src: string) => boolean;
}

/** The prefix of a new backend root's own SVG ids, unique on the page. */
export function nextRootIds(): string {
  return `${OWN_ID_PREFIX}${String(roots++)}-`;
}

/**
 * The value of a settled promise (`status` set, as React's `use` reads it), or `pending` with the promise marked so its
 * settlement sets `status`; a rejected one throws its reason.
 */
export function peek<T>(p: Promise<T>): { readonly pending: false; readonly value: T } | { readonly pending: true } {
  const t = p as Tracked<T>;
  if (t.status === "fulfilled") return { pending: false, value: t.value as T };
  if (t.status === "rejected") throw t.reason;
  if (t.status === undefined) {
    t.status = "pending";
    void p.then((value) => {
      if (t.status !== "pending") return;
      t.status = "fulfilled";
      t.value = value;
    }, (reason: unknown) => {
      if (t.status !== "pending") return;
      t.status = "rejected";
      t.reason = reason;
    });
  }
  return { pending: true };
}

/**
 * The native refusal check of an image `href`, naming the element at `path`: a `data:` URL is run through the Fetch
 * data: URL processor (`processDataUrl`; a URL it rejects is code 1, as is one with leading or trailing spaces) and its
 * payload sniffed at once (`null`); a file's bytes are read (`read`) and sniffed, the promise of the sniff returned
 * (once per `read` and `href`). The sniff: code 2 for a format not decoded (`imageRefusal`), code 1 for one the decoder
 * does not take, which the browser might draw (a GIF); an SVG image gets the native SVG image checks (`svgImageCheck`).
 */
export function imageCheck(read: (href: string) => Promise<Uint8Array>, href: string, path: string): Promise<Refusal | null> | null {
  // A `data:` URL with leading or trailing C0 controls or spaces, which the URL parser would strip: not a supported
  // address, code 1 as natively.
  const trimmed = href.replace(OUTER_C0_OR_SPACE, "");
  if (trimmed !== href && isDataUrl(trimmed))
    throw sceneError(`image ${addressLabel(href)}: leading or trailing spaces; not a supported address, at ${path}`);
  if (isDataUrl(href)) {
    const label = addressLabel(href);
    const data = processDataUrl(href);
    if (!data.ok) throw sceneError(`image ${label}: ${data.why} (Fetch data: URL processor), at ${path}`);
    // An SVG image: its refusal named by the shortened URL, as natively.
    if (svgSignature(data.body)) {
      return chain(svgImageCheck(read, href, data.body), (why) => {
        if (why !== null) throw refused(label, why, path);
        return settledPromise(null);
      });
    }
    const why = sniff(data.body);
    if (why !== null) throw refused(label, why, path);
    return null;
  }
  return cached(sniffs, read, href, () => chain(read(href), (bytes) => sniffSvg(read, href, bytes)));
}

/**
 * The key of an image reference in the SVG image cycle check: an `asset://` address by the asset path it resolves to,
 * as the native resolver validates and normalizes it (percent-decoded, one leading `/` stripped, no `.` or empty
 * segments; `?` and `#` are part of the name), so two addresses of one file are one image; any other reference (a
 * `data:` URL) as written. An address the resolver refuses (another leading `/`, `..`, `\0`, a bad escape) is code 1 in
 * the resolver's wording.
 */
export function assetKey(href: string): string | Refusal {
  if (!href.startsWith("asset://")) return href;
  const raw = href.slice("asset://".length);
  const refuse = (why: string): Refusal => ({ code: 1, why: `asset path ${JSON.stringify(raw)}: ${why}` });
  let rel: string;
  try {
    rel = decodeURIComponent(raw);
  } catch {
    return refuse("bad encoding");
  }
  if (rel.includes("\0")) return refuse("contains \\0");
  if (rel.startsWith("/")) rel = rel.slice(1);
  if (rel.startsWith("/")) return refuse("absolute path");
  const segments = rel.split("/");
  if (segments.includes("..")) return refuse("contains ..");
  return `asset://${segments.filter((s) => s !== "" && s !== ".").join("/")}`;
}

/** `sniff`, with the native SVG image checks for an SVG image (`svgImageCheck`). */
const sniffSvg = (read: (href: string) => Promise<Uint8Array>, href: string, bytes: Uint8Array): Promise<Refusal | null> =>
  svgSignature(bytes) ? svgImageCheck(read, href, bytes) : settledPromise(sniff(bytes));

/**
 * The native checks of an SVG image (`svg-image.ts`), code 1: it has an intrinsic size, and through its own `<image>`
 * sources (`asset://` files read by `read`, `data:` URLs; any other reference has no resolved image) it neither draws
 * itself (a cycle, named by its references) nor nests deeper than `MAX_SVG_DEPTH`; its raster sources pass the sniff.
 * `href`: its reference; `ancestors`: the keys (`assetKey`) of the SVG images it is inside.
 */
export function svgImageCheck(read: (href: string) => Promise<Uint8Array>, href: string, bytes: Uint8Array, ancestors: readonly string[] = []): Promise<Refusal | null> {
  const key = assetKey(href);
  if (typeof key !== "string") return settledPromise(key);
  const name = (k: string): string => (isDataUrl(k) ? addressLabel(k) : k);
  const at = ancestors.indexOf(key);
  if (at >= 0) {
    const cycle = [...ancestors.slice(at), key].map(name).join(" → ");
    return settledPromise({ code: 1, why: `draws itself through its <image> sources: ${cycle}` });
  }
  if (ancestors.length >= MAX_SVG_DEPTH)
    return settledPromise({ code: 1, why: `is nested more than ${String(MAX_SVG_DEPTH)} SVG images deep` });
  const size = svgIntrinsicSize(bytes);
  if (typeof size === "string") return settledPromise({ code: 1, why: `SVG image ${name(key)}: ${size}` });
  const inside = [...ancestors, key];
  const child = (href: string): Promise<Refusal | null> => {
    if (isDataUrl(href)) {
      const data = processDataUrl(href);
      if (!data.ok) return settledPromise({ code: 1, why: `image ${addressLabel(href)}: ${data.why} (Fetch data: URL processor)` });
      return svgSignature(data.body) ? svgImageCheck(read, href, data.body, inside) : settledPromise(sniff(data.body));
    }
    if (!href.startsWith("asset://")) return settledPromise({ code: 1, why: `<image href=${JSON.stringify(href)}> has no resolved image` });
    // An address the resolver refuses is refused before it is read.
    const key = assetKey(href);
    if (typeof key !== "string") return settledPromise(key);
    return chain(read(href), (b) => (svgSignature(b) ? svgImageCheck(read, href, b, inside) : settledPromise(sniff(b))));
  };
  const next = (hrefs: readonly string[]): Promise<Refusal | null> => {
    const [first, ...rest] = hrefs;
    if (first === undefined) return settledPromise(null);
    return chain(child(first), (why) => (why === null ? next(rest) : settledPromise(why)));
  };
  return next(svgImageHrefs(bytes));
}

/** What the host's video component draws: `src` at `frame` (composition frames), `width` × `height`, no audio. */
export interface DomVideoProps {
  readonly src: string;
  readonly frame: number;
  readonly fit: "contain" | "fill" | "cover";
  readonly width: number;
  readonly height: number;
}


/** `DomBackendProps.cutImage`. */
export type CutImage = (href: string, x: number, y: number, w: number, h: number, wrap: boolean) => Promise<string>;


export const memos = new WeakMap<Measure, LayoutMemo>();

/** Backend roots so far: each gets its own id prefix. */
let roots = 0;

export const rootRelative = (src: string): boolean => src.startsWith("/") && !src.startsWith("//");


export const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;
export const isIdentity = (m: Matrix): boolean => m.every((v, i) => near(v, IDENTITY[i] ?? NaN));
export const cssMatrix = (m: Matrix): string => `matrix(${m.map(fmt).join(",")})`;

/**
 * A projective map as CSS: `matrix()` when affine, else `matrix3d()` with z kept (column-major: (a, b, 0, g), (c, d, 0,
 * h), (0, 0, 1, 0), (e, f, 0, i)); CSS draws only where w > 0, as the native backend.
 */
export function cssTransform(p: Projective): string {
  if (isAffine(p)) return cssMatrix(affinePart(p));
  const [a, b, c, d, e, f, g, h, i] = p;
  // A product of a map and its inverse: affine up to rounding (|g|, |h| ≤ 1e-12 of i).
  if (i > 0 && Math.abs(g) <= 1e-12 * i && Math.abs(h) <= 1e-12 * i) return cssMatrix([a / i, b / i, c / i, d / i, e / i, f / i]);
  return `matrix3d(${[a, b, 0, g, c, d, 0, h, 0, 0, 1, 0, e, f, 0, i].map(fmt).join(",")})`;
}

/**
 * The rounded rectangle `[0, 0, w, h]` with corner `radius` under `m` as a CSS `path()`: its sides are lines and its
 * corners the quarter ellipses an affine map makes of quarter circles (semi-axes `radius` × the singular values of
 * `m`, turned by its major axis; the sweep flips with a mirror).
 */
export function clipPathOf(m: Matrix, w: number, h: number, radius: number): string {
  const r = radius;
  const pt = (x: number, y: number): string => apply(m, x, y).map(fmt).join(" ");
  if (r <= 0) return `path("M ${pt(0, 0)} L ${pt(w, 0)} L ${pt(w, h)} L ${pt(0, h)} Z")`;
  const [a, b, c, d] = m;
  // The image of the unit circle: the ellipse of A = L·Lᵀ (L = [a c; b d]).
  const a00 = a * a + c * c;
  const a11 = b * b + d * d;
  const a01 = a * b + c * d;
  const mean = (a00 + a11) / 2;
  const spread = Math.hypot((a00 - a11) / 2, a01);
  const rx = r * Math.sqrt(mean + spread);
  const ry = r * Math.sqrt(Math.max(mean - spread, 0));
  const angle = (Math.atan2(2 * a01, a00 - a11) / 2) * (180 / Math.PI);
  const sweep = a * d - b * c > 0 ? 1 : 0;
  const arc = (x: number, y: number): string => `A ${fmt(rx)} ${fmt(ry)} ${fmt(angle)} 0 ${String(sweep)} ${pt(x, y)}`;
  return `path("M ${pt(r, 0)} L ${pt(w - r, 0)} ${arc(w, r)} L ${pt(w, h - r)} ${arc(w - r, h)} L ${pt(r, h)} ${arc(0, h - r)} L ${pt(0, r)} ${arc(r, 0)} Z")`;
}


/** A promise as React's `use` tracks it. */
export type Tracked<T> = Promise<T> & { status?: string; value?: T; reason?: unknown };

/** A promise React's `use` reads without suspending. */
export function settledPromise<T>(value: T): Promise<T> {
  return Object.assign(Promise.resolve(value), { status: "fulfilled", value });
}

export function rejectedPromise<T>(reason: unknown): Promise<T> {
  const p = Promise.reject(reason instanceof Error ? reason : new Error(String(reason)));
  p.catch(() => undefined);
  return Object.assign(p, { status: "rejected", reason });
}

/** `p.then(f)`, at once when `p` is already settled (a thenable React has seen, or the host's), so `use` need not suspend. */
export function chain<T, U>(p: Promise<T>, f: (value: T) => Promise<U>): Promise<U> {
  const t = p as Tracked<T>;
  if (t.status === "fulfilled") {
    try {
      return f(t.value as T);
    } catch (e) {
      return rejectedPromise(e);
    }
  }
  if (t.status === "rejected") return rejectedPromise(t.reason);
  return p.then(f);
}

/** A per-`href` cache under a host function; a failed entry is dropped, so a later frame tries again. */
export function cached<T>(caches: WeakMap<object, Map<string, Promise<T>>>, key: object, href: string, make: () => Promise<T>): Promise<T> {
  let byHref = caches.get(key);
  if (byHref === undefined) {
    byHref = new Map();
    caches.set(key, byHref);
  }
  const known = byHref.get(href);
  if (known !== undefined) return known;
  let p: Promise<T>;
  try {
    p = make();
  } catch (e) {
    return rejectedPromise(e);
  }
  const map = byHref;
  map.set(href, p);
  p.then(undefined, () => { map.delete(href); });
  return p;
}

/** Why the native decoder refuses an image: code 2 for a format not decoded (`imageRefusal`) or code 1 (`imageUndecodable`). */
export interface Refusal {
  readonly code: 1 | 2;
  readonly why: string;
}

/** The sniff of a file's bytes per `readImage`, per `href` (only the result is kept). */
export const sniffs = new WeakMap<object, Map<string, Promise<Refusal | null>>>();

/**
 * The native refusal of a `Sprite` or `<image href>` source by its signature, the same rules and messages: an SVG image
 * is drawn (by the browser, without the native SVG image checks), what the decoder refuses is refused.
 */
export const sniff = (bytes: Uint8Array): Refusal | null => {
  if (svgSignature(bytes)) return null;
  const later = imageRefusal(bytes);
  if (later !== null) return { code: 2, why: later };
  const never = imageUndecodable(bytes);
  return never === null ? null : { code: 1, why: never };
};

/** A refused image in the native decoder's form, `image <file>: <reason>, at <element>`: code 2 or code 1. */
export const refused = (href: string, { code, why }: Refusal, path: string): Error =>
  (code === 2 ? usageError : sceneError)(`image ${href}: ${why}, at ${path}`);

/** Leading or trailing C0 controls and spaces (what the URL parser strips). */
// eslint-disable-next-line no-control-regex
export const OUTER_C0_OR_SPACE = /^[\u0000-\u0020]+|[\u0000-\u0020]+$/g;


/**
 * An image a `Sprite` draws: refused by the sniff (`why`), or the href to draw, its natural size and, by default, the
 * decoded browser image or canvas (`element`) a cutout is cut from.
 */
export type SpriteImage = { readonly why: Refusal } | DrawnImage;
export interface DrawnImage {
  readonly why: null;
  readonly href: string;
  readonly size: SourceSize;
  readonly element?: unknown;
}

/** The images of files per `readImage`, per `loadImage` (the default: `DEFAULT_LOAD`), per `href`. */
export const fileImages = new WeakMap<object, WeakMap<object, Map<string, Promise<SpriteImage>>>>();
export const DEFAULT_LOAD = {};

/**
 * A `Sprite`'s file at `href`: read once (`readImage`), sniffed, then decoded by the host's `loadImage`, or by default
 * from those bytes (`decodeFile`). Only the sniff's refusal or the decoded image is kept.
 */
export function fileImage(host: ImageHost, href: string): Promise<SpriteImage> {
  const { readImage, loadImage } = host;
  let byLoad = fileImages.get(readImage);
  if (byLoad === undefined) {
    byLoad = new WeakMap();
    fileImages.set(readImage, byLoad);
  }
  return cached(byLoad, loadImage ?? DEFAULT_LOAD, href, () => chain(readImage(href), (bytes): Promise<SpriteImage> =>
    chain(sniffSvg(readImage, href, bytes), (why): Promise<SpriteImage> => {
      if (why !== null) return settledPromise({ why });
      if (loadImage !== null) return chain(loadImage(href), (size) => settledPromise({ why: null, href, size }));
      return decodeFile(bytes, href);
    })));
}

export const ELEMENTS = new Set(SVG_ELEMENTS);
export const DESCRIPTIVE = new Set(SVG_DESCRIPTIVE);


/** The browser canvas `Sprite` accepts in DOM: converted to an image once per canvas object. */
export interface BrowserCanvas extends CanvasSource {
  toDataURL(type?: string): string;
}

/** A canvas's image: its data URL and its load, once per canvas object. */
export const canvasImages = new WeakMap<CanvasSource, { width: number; height: number; ready: Promise<SpriteImage> }>();

/**
 * An image source of a `Sprite` (a `staticFile` address or a canvas, as natively), loaded (`fileImage`; a canvas
 * becomes a PNG data URL once, drawn at its own size).
 */
export function imageOf(value: unknown, what: "src" | "mask", host: ImageHost, path = "<Sprite>"): Promise<SpriteImage> {
  const source = imageSourceOf(value, what, host.isAddress, path);
  if ("address" in source) return fileImage(host, source.address);
  const { canvas } = source;
  const known = canvasImages.get(canvas);
  if (known !== undefined) {
    if (known.width !== canvas.width || known.height !== canvas.height)
      throw sceneError(
        `a canvas passed to <Sprite> changed size from ${String(known.width)}×${String(known.height)} to ` +
          `${String(canvas.width)}×${String(canvas.height)}; a Sprite canvas is immutable, draw new content into a new canvas, at ${path} ${what}`,
      );
    return known.ready;
  }
  if (typeof (canvas as Partial<BrowserCanvas>).toDataURL !== "function")
    throw usageError(`<Sprite> ${what}: the DOM backend draws a browser canvas (one with toDataURL)`);
  const href = (canvas as BrowserCanvas).toDataURL("image/png");
  const size = { width: canvas.width, height: canvas.height };
  const ready = chain((host.loadImage ?? browserLoadImage)(href), (): Promise<SpriteImage> => settledPromise({ why: null, href, size, element: canvas }));
  canvasImages.set(canvas, { ...size, ready });
  return ready;
}

/**
 * The cutouts per `cutImage` (the default: `DEFAULT_CUT`), per source image object (so they go with the source), per
 * rectangle, most recently used last; at most `CUTS_PER_SOURCE` per source (the oldest is dropped, its `Blob` URL
 * revoked when the default made it). Not per `DomBackend` instance: a backend whose first frame suspends is mounted
 * anew on the retry with fresh state, so a per-instance cut would be a new promise on every retry and never settle;
 * the file images are keyed by the host functions for the same reason.
 */
export const cutImages = new WeakMap<object, WeakMap<DrawnImage, Map<string, Promise<string>>>>();
export const DEFAULT_CUT = {};
export const CUTS_PER_SOURCE = 4096;
/** The `Blob` URLs the default `cutImage` made: revoked when their cut is dropped. */
export const ownCuts = new Set<string>();
/** Below this, a coordinate is taken as whole (a `uv` computed in floating point, e.g. `0.1 * 160 - 8`). */
export const WHOLE_EPS = 1e-6;

/**
 * The whole source px covering `cut` on each axis it lies inside the source on (`insideX`, `insideY`; the whole source
 * on another axis, which a repeating cutout wraps over) as an image of their own (`cutImage`), or `null` when they are
 * the whole source: what a `uv` cutout draws, so nothing past it can be sampled. With `wrap` (a smoothed `repeat`) the
 * image has one px more on each side, wrapped within those px, and is made for the whole source too: the tile's
 * smoothing then blends across the seam as natively instead of clamping at the tile edge. `at` is the covering px (the
 * image without the wrapped px).
 */
export function cutoutImage(
  host: ImageHost, image: DrawnImage, cut: Cutout, insideX: boolean, insideY: boolean, wrap: boolean,
): { href: Promise<string>; at: Box } | null {
  const { width: sw, height: sh } = image.size;
  const cover = (lo: number, extent: number, size: number): [number, number] => {
    let a = Math.max(0, Math.floor(lo + WHOLE_EPS));
    let b = Math.min(size, Math.ceil(lo + extent - WHOLE_EPS));
    if (b <= a) {
      b = Math.min(size, a + 1);
      a = b - 1;
    }
    return [a, b];
  };
  const [x0, x1] = insideX ? cover(cut.x, cut.w, sw) : [0, sw];
  const [y0, y1] = insideY ? cover(cut.y, cut.h, sh) : [0, sh];
  if (!wrap && x0 <= 0 && y0 <= 0 && x1 >= sw && y1 >= sh) return null;
  const byCutter = host.cutImage ?? DEFAULT_CUT;
  let bySource = cutImages.get(byCutter);
  if (bySource === undefined) {
    bySource = new WeakMap();
    cutImages.set(byCutter, bySource);
  }
  let cuts = bySource.get(image);
  if (cuts === undefined) {
    cuts = new Map();
    bySource.set(image, cuts);
  }
  const at: Box = [x0, y0, x1, y1];
  const key = `${String(x0)},${String(y0)},${String(x1)},${String(y1)}${wrap ? ",wrap" : ""}`;
  const known = cuts.get(key);
  if (known !== undefined) {
    cuts.delete(key);
    cuts.set(key, known);
    return { href: known, at };
  }
  let p: Promise<string>;
  try {
    const cutter = host.cutImage;
    p = cutter === null ? browserCutImage(image, x0, y0, x1 - x0, y1 - y0, wrap) : hostCut(host, cutter, image.href, x0, y0, x1 - x0, y1 - y0, wrap);
  } catch (e) {
    p = rejectedPromise(e);
  }
  const map = cuts;
  map.set(key, p);
  p.then(undefined, () => {
    if (map.get(key) === p) map.delete(key);
  });
  if (map.size > CUTS_PER_SOURCE) {
    const [oldest, dropped] = map.entries().next().value as [string, Promise<string>];
    map.delete(oldest);
    dropped.then((url) => {
      if (ownCuts.delete(url)) URL.revokeObjectURL(url);
    }, () => undefined);
  }
  return { href: p, at };
}

/**
 * A host `cutImage`'s cut, its size checked once (loaded as a `Sprite` source is, `loadImage`): `w` × `h`, with `wrap`
 * `w + 2` × `h + 2`. Another size, e.g. a cutter that ignores `wrap`, would be stretched over the cutout without a
 * word, so it is code 2 (a host API misuse, like a missing `cutImage`).
 */
export function hostCut(host: ImageHost, cutter: CutImage, href: string, x: number, y: number, w: number, h: number, wrap: boolean): Promise<string> {
  const ew = wrap ? w + 2 : w;
  const eh = wrap ? h + 2 : h;
  const load = host.loadImage ?? browserLoadImage;
  return chain(cutter(href, x, y, w, h, wrap), (cut) => chain(load(cut), (size): Promise<string> => {
    if (size.width === ew && size.height === eh) return settledPromise(cut);
    return rejectedPromise(usageError(
      `<DomBackend cutImage> gave a ${String(size.width)}×${String(size.height)} image for the cutout ${String(w)}×${String(h)} at ` +
        `${String(x)},${String(y)}${wrap ? " with wrap" : ""}; expected ${String(ew)}×${String(eh)}` +
        (wrap ? " (with wrap the rectangle and one wrapped px on each side)" : ""),
    ));
  }));
}

/** `b` grown by `d` on each side. */
export const grow = (b: Box, d: number): Box => [b[0] - d, b[1] - d, b[2] + d, b[3] + d];

/** The image to draw, or the code 2 or code 1 of a refused file. */
export function drawable(image: SpriteImage, value: unknown, path = "<Sprite>"): DrawnImage {
  if (image.why !== null) throw refused(String(value), image.why, path);
  return image;
}



// ---- Browser defaults ----

export interface Canvas2d {
  font: string;
  /** CSS `letter-spacing` of canvas text (HTML canvas; absent in browsers without it). */
  letterSpacing?: string;
  measureText(text: string): { readonly width: number; readonly fontBoundingBoxAscent?: number; readonly fontBoundingBoxDescent?: number };
}

let measureContext: Canvas2d | null = null;

export interface FontFaceSet {
  addEventListener(type: "loadingdone", listener: () => void): void;
}

let browserLines: LayoutMemo | null = null;

/**
 * The lines measured by the browser canvas: a page-wide memo, emptied whenever the document's fonts finish loading
 * (a width measured with a fallback face is stale once the face arrives).
 */
export function browserMemo(): LayoutMemo {
  if (browserLines === null) {
    const lines: LayoutMemo = new Map();
    const fonts = (globalThis as { document?: { fonts?: FontFaceSet } }).document?.fonts;
    fonts?.addEventListener("loadingdone", () => { lines.clear(); });
    browserLines = lines;
  }
  return browserLines;
}

/**
 * `measureText` through the browser canvas, letter spacing through canvas `letterSpacing`: the browser's own rule, the
 * one it draws the `<text>`'s `letter-spacing` with. A browser canvas without `letterSpacing` cannot measure a
 * letter-spaced line as drawn: code 2.
 */
export function browserMeasure(text: string, cssFont: string, letterSpacing = 0): number {
  if (measureContext === null) {
    const doc = (globalThis as { document?: { createElement(tag: "canvas"): { getContext(kind: "2d"): Canvas2d | null } } }).document;
    const ctx = doc?.createElement("canvas").getContext("2d") ?? null;
    if (ctx === null) throw usageError("<Text> in the DOM backend needs a measureText (<DomBackend measureText>) outside a browser");
    measureContext = ctx;
  }
  measureContext.font = cssFont;
  if (typeof measureContext.letterSpacing === "string") measureContext.letterSpacing = `${String(letterSpacing)}px`;
  else if (letterSpacing !== 0)
    throw usageError("<Text> letter spacing in the DOM backend needs canvas letterSpacing, which this browser's canvas lacks");
  return measureContext.measureText(text).width;
}

/** Test only: the browser canvas `browserMeasure` uses (`null`: made again at the next measure). */
export function setMeasureContext(ctx: Canvas2d | null): void {
  measureContext = ctx;
}

/** A font's ascent and descent as the browser canvas measures them: its font box. */
export function browserFontMetrics(cssFont: string): FontMetrics {
  browserMeasure("", cssFont);
  const m = (measureContext as Canvas2d).measureText("");
  return { ascent: m.fontBoundingBoxAscent ?? 0, descent: m.fontBoundingBoxDescent ?? 0 };
}

export interface BrowserImage {
  src: string;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  decode(): Promise<void>;
}

export const imagePromises = new Map<string, Promise<SourceSize>>();

/** Reads the bytes at `href` through the browser `fetch` (the backend caches the sniff and the image, not the bytes). */
export function browserReadImage(href: string): Promise<Uint8Array> {
  if ((globalThis as { document?: unknown }).document === undefined)
    throw usageError("an image file in the DOM backend needs a readImage (<DomBackend readImage>) outside a browser");
  return fetch(href).then(async (response) => {
    if (!response.ok) throw new Error(String(response.status));
    return new Uint8Array(await response.arrayBuffer());
  }).catch(() => {
    throw sceneError(`image ${href} did not load`);
  });
}

export const browserImage = (): new () => BrowserImage => {
  const ImageClass = (globalThis as { Image?: new () => BrowserImage }).Image;
  if (ImageClass === undefined)
    throw usageError("<Sprite> in the DOM backend needs a loadImage (<DomBackend loadImage>) outside a browser");
  return ImageClass;
};

/**
 * Decodes a file's bytes through the browser `Image` from a `Blob` object URL, which the `Sprite` then draws: the
 * file is requested once (by `readImage`); the bytes are not kept past the `Blob`.
 */
export function decodeFile(bytes: Uint8Array, href: string): Promise<SpriteImage> {
  const ImageClass = browserImage();
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
  const img = new ImageClass();
  img.src = url;
  return img.decode().then(
    (): SpriteImage => ({ why: null, href: url, size: { width: img.naturalWidth, height: img.naturalHeight }, element: img }),
    () => {
      URL.revokeObjectURL(url);
      throw sceneError(`<Sprite> image ${href} did not load`);
    },
  );
}

export interface CutCanvas {
  width: number;
  height: number;
  getContext(kind: "2d"): { imageSmoothingEnabled: boolean; drawImage(...args: unknown[]): void } | null;
  toBlob(done: (blob: Blob | null) => void, type: string): void;
}

/**
 * Cuts `x`, `y`, `w` × `h` (whole px) out of a `Sprite`'s source through a browser canvas, 1:1, into a PNG `Blob`
 * object URL, decoded through `Image` before the `Sprite` draws it; with `wrap`, at (1, 1) of a `w + 2` × `h + 2`
 * canvas, drawn 3 × 3 times side by side so the border px are the rectangle's opposite edges (`cutImage`). The
 * source is the already decoded image or the canvas itself (`element`); only a host `loadImage`'s image is loaded again from its href, with CORS for an address
 * (an image of another origin served without CORS taints the canvas, which then cannot be read).
 */
export function browserCutImage(image: DrawnImage, x: number, y: number, w: number, h: number, wrap: boolean): Promise<string> {
  const doc = (globalThis as { document?: { createElement(tag: "canvas"): CutCanvas } }).document;
  const ImageClass = (globalThis as { Image?: new () => BrowserImage & { crossOrigin: string | null } }).Image;
  if (doc === undefined || ImageClass === undefined)
    throw usageError("<Sprite> uv in the DOM backend needs a cutImage (<DomBackend cutImage>) outside a browser");
  const { href } = image;
  const failed = (reason: unknown): never => {
    const why = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
    const taint = reason instanceof Error && reason.name === "SecurityError"
      ? " (the image is of another origin and was served without CORS, so the canvas it is drawn into cannot be read)" : "";
    throw sceneError(`<Sprite> cutout ${String(w)}×${String(h)} at ${String(x)},${String(y)} of ${JSON.stringify(href.length > 80 ? `${href.slice(0, 80)}…` : href)} could not be made: ${why}${taint}`);
  };
  let source: Promise<unknown>;
  if (image.element !== undefined) source = Promise.resolve(image.element);
  else {
    const img = new ImageClass();
    if (!href.startsWith("blob:") && !href.startsWith("data:")) img.crossOrigin = "anonymous";
    img.src = href;
    source = img.decode().then(() => img);
  }
  return source.then((element) => new Promise<Blob>((resolve, reject) => {
    const canvas = doc.createElement("canvas");
    const pad = wrap ? 1 : 0;
    canvas.width = w + 2 * pad;
    canvas.height = h + 2 * pad;
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("no 2d canvas context");
    ctx.imageSmoothingEnabled = false;
    for (let j = -pad; j <= pad; j++)
      for (let i = -pad; i <= pad; i++) ctx.drawImage(element, x, y, w, h, pad + i * w, pad + j * h, w, h);
    canvas.toBlob((blob) => { if (blob === null) reject(new Error("the canvas gave no PNG")); else resolve(blob); }, "image/png");
  })).then((blob) => {
    const url = URL.createObjectURL(blob);
    const cut = new ImageClass();
    cut.src = url;
    return cut.decode().then(() => {
      ownCuts.add(url);
      return url;
    }, (e: unknown) => {
      URL.revokeObjectURL(url);
      return failed(e);
    });
  }, failed);
}

/**
 * Loads and decodes a canvas's data URL through the browser `Image`; one promise per `href` (a `Sprite` suspends on
 * it), a failed load is dropped so a later frame tries again.
 */
export function browserLoadImage(href: string): Promise<SourceSize> {
  const known = imagePromises.get(href);
  if (known !== undefined) return known;
  const img = new (browserImage())();
  img.src = href;
  const promise = img.decode().then(
    () => ({ width: img.naturalWidth, height: img.naturalHeight }),
    () => {
      imagePromises.delete(href);
      throw sceneError(`<Sprite> image ${JSON.stringify(href.length > 80 ? `${href.slice(0, 80)}…` : href)} did not load`);
    },
  );
  imagePromises.set(href, promise);
  return promise;
}
