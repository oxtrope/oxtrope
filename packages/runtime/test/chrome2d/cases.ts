// Canvas 2D `drawImage` and `createPattern`: a synthetic source image, the draws made
// from it (the scene `scenes/shims/chrome2d.tsx` draws them with the runtime's canvas) and Oxtrope's own expected
// values for them. A `BareImage` pattern goes through the same premultiplied path as `drawImage`; its filter
// wraps past the image's edge, as HTML requires of a pattern's filter whatever its repetition.
// The filter is Oxtrope's choice where HTML leaves it to the user agent: bilinear filtering of premultiplied
// pixels at pixel centres, without mipmaps; HTML's source-rectangle rule reads the image's own pixels past the
// source rectangle ("scaling an image in parts or in whole will have the same effect"); past the image's edge the
// filter clamps to the edge pixels. `expected` is that filter, written plainly, and the nearest-neighbour one of
// `imageSmoothingEnabled = false`. A `drawImage` that scales the image down at `imageSmoothingQuality` "medium" or
// "high" first reduces the image along each axis it shrinks by Oxtrope's box filter (`reduced`), then draws the
// result by the same bilinear filter.
/** A synthetic source image, made by `pixels` (RGBA8, straight alpha). */
export interface Source {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

export const SOURCES: readonly Source[] = [
  // 4×4 blocks of 24×16 px, each its own colour with a gradient: a sub-rectangle draw of one block has
  // differently coloured neighbours on every side (a texture atlas, as the roblox clothing templates).
  { name: "atlas", width: 96, height: 64 },
  // Two 16×16 halves: opaque blue, and a fully transparent magenta (a clothing template's hole).
  { name: "sprite", width: 32, height: 16 },
  // Semi-transparent: every pixel its own colour and alpha, some fully transparent (createPattern vs drawImage).
  { name: "veil", width: 12, height: 8 },
];

/** The pixels of a source, the same on every machine (integer arithmetic). */
export function pixels(source: Source): Uint8Array {
  const { width, height } = source;
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (source.name === "sprite") {
        out.set(x < 16 ? [0, 0, 255, 255] : [255, 0, 255, 0], (y * width + x) * 4);
        continue;
      }
      if (source.name === "veil") {
        const alpha = (x * 37 + y * 53) % 7 === 0 ? 0 : (x * 23 + y * 41 + 30) % 256;
        out.set([(x * 21) % 256, (y * 31 + 90) % 256, ((x + y) * 17 + 40) % 256, alpha], (y * width + x) * 4);
        continue;
      }
      const k = Math.floor(y / 16) * 4 + Math.floor(x / 24);
      const base = [(k * 67) % 256, (k * 151 + 40) % 256, (k * 29 + 200) % 256] as const;
      const t = (x % 24) * 3 + (y % 16) * 2;
      out.set([(base[0] + t) % 256, (base[1] + 255 - t) % 256, base[2], 255], (y * width + x) * 4);
    }
  }
  return out;
}

/** One output canvas: its size, the smoothing state and the draws onto it after a fill. */
export interface Case {
  readonly name: string;
  readonly width: number;
  readonly height: number;
  /** `imageSmoothingQuality`; absent: the default ("low"). */
  readonly quality?: "low" | "medium" | "high";
  /** `imageSmoothingEnabled = false`. */
  readonly pixelated?: boolean;
  /** Draw from a canvas holding the source instead of the image itself. */
  readonly fromCanvas?: boolean;
  /** `globalCompositeOperation` for the draws. */
  readonly composite?: string;
  /** `ctx.setTransform(...)` before the draws. */
  readonly transform?: readonly [number, number, number, number, number, number];
  readonly source: string;
  /**
   * `drawImage(source, ...args)`: 2, 4 or 8 numbers; with `pattern`, `fillRect(...args)` (4 numbers) with
   * `createPattern(source, repetition ?? "repeat")` as the fill style.
   */
  readonly draws: readonly (readonly number[])[];
  /** Fill with a `repeat` pattern of the source instead of `drawImage`. */
  readonly pattern?: boolean;
  /** The pattern's repetition; absent: `repeat`. */
  readonly repetition?: "repeat-x" | "repeat-y" | "no-repeat";
}

const BLOCK = [24, 16, 24, 16] as const;

/** The opaque fill under every case's draws. */
export const FILL = [40, 200, 90] as const;

/** The atlas as its 16 blocks, each drawn by its own source rectangle, scaled `k` times. */
const inParts = (k: number): number[][] =>
  Array.from({ length: 16 }, (_, i) => {
    const [x, y] = [(i % 4) * 24, Math.floor(i / 4) * 16];
    return [x, y, 24, 16, x * k, y * k, 24 * k, 16 * k];
  });

export const CASES: readonly Case[] = [
  // A block at 1:1: no resampling.
  { name: "block-1x", width: 30, height: 20, source: "atlas", draws: [[...BLOCK, 3, 2, 24, 16]] },
  // A block upscaled ×4 (roblox clothing faces), from the image and from a canvas.
  { name: "block-4x-low", width: 96, height: 64, source: "atlas", draws: [[...BLOCK, 0, 0, 96, 64]] },
  { name: "block-4x-medium", width: 96, height: 64, quality: "medium", source: "atlas", draws: [[...BLOCK, 0, 0, 96, 64]] },
  { name: "block-4x-canvas", width: 96, height: 64, fromCanvas: true, source: "atlas", draws: [[...BLOCK, 0, 0, 96, 64]] },
  { name: "block-4x-pixelated", width: 96, height: 64, pixelated: true, source: "atlas", draws: [[...BLOCK, 0, 0, 96, 64]] },
  // A non-integer scale, a non-integer source rectangle, a source rectangle past the image's edge.
  { name: "block-2.5x-low", width: 60, height: 40, source: "atlas", draws: [[...BLOCK, 0, 0, 60, 40]] },
  // Its left and top edges are fractional and close enough to the neighbouring blocks that the filter at the first
  // column and row reads their pixels (HTML's source-rectangle rule).
  { name: "fractional-src-low", width: 46, height: 30, source: "atlas", draws: [[23.75, 15.6, 23, 15, 0, 0, 46, 30]] },
  { name: "past-edge-low", width: 60, height: 40, source: "atlas", draws: [[84, 56, 24, 16, 0, 0, 60, 40]] },
  // A block halved (no mip level: a source rectangle is uploaded whole).
  { name: "block-half-low", width: 12, height: 8, source: "atlas", draws: [[...BLOCK, 0, 0, 12, 8]] },
  // The whole atlas ×2.5, and the same in 16 parts: HTML, "scaling an image in parts or in whole will have the
  // same effect".
  { name: "atlas-2.5x-low", width: 240, height: 160, source: "atlas", draws: [[0, 0, 240, 160]] },
  { name: "atlas-2.5x-parts-low", width: 240, height: 160, source: "atlas", draws: inParts(2.5) },
  // A bounded composite operation keeps the rule.
  { name: "atlas-2.5x-multiply", width: 240, height: 160, composite: "multiply", source: "atlas", draws: [[0, 0, 240, 160]] },
  { name: "atlas-2.5x-parts-multiply", width: 240, height: 160, composite: "multiply", source: "atlas", draws: inParts(2.5) },
  // Straight alpha next to a transparent hole, scaled up (Oxtrope filters premultiplied).
  { name: "sprite-4x-low", width: 64, height: 64, source: "sprite", draws: [[0, 0, 16, 16, 0, 0, 64, 64]] },
  { name: "sprite-3x-low", width: 96, height: 48, source: "sprite", draws: [[0, 0, 96, 48]] },
  // The context's transform: a mirror and a rotation.
  { name: "block-mirrored-low", width: 96, height: 64, transform: [-1, 0, 0, 1, 96, 0], source: "atlas",
    draws: [[...BLOCK, 0, 0, 96, 64]] },
  { name: "block-rotated-low", width: 80, height: 80, transform: [0.866, 0.5, -0.5, 0.866, 40, 4], source: "atlas",
    draws: [[...BLOCK, 0, 0, 48, 32]] },
  // createPattern of a semi-transparent BareImage: the same premultiplied pixels as drawImage, at 1:1 in
  // 2×2 tiles, scaled ×3 (bilinear, and nearest neighbour), and next to a transparent hole.
  { name: "veil-1x-pattern", width: 30, height: 20, pattern: true, source: "veil", draws: [[0, 0, 24, 16]] },
  { name: "veil-1x", width: 30, height: 20, source: "veil", draws: [[0, 0], [12, 0], [0, 8], [12, 8]] },
  { name: "veil-3x-low", width: 40, height: 28, source: "veil", draws: [[0, 0, 36, 24]] },
  { name: "veil-3x-pattern", width: 40, height: 28, pattern: true, transform: [3, 0, 0, 3, 0, 0], source: "veil",
    draws: [[0, 0, 12, 8]] },
  { name: "veil-3x-pixelated", width: 40, height: 28, pixelated: true, source: "veil", draws: [[0, 0, 36, 24]] },
  { name: "veil-3x-pattern-pixelated", width: 40, height: 28, pixelated: true, pattern: true, transform: [3, 0, 0, 3, 0, 0],
    source: "veil", draws: [[0, 0, 12, 8]] },
  { name: "sprite-3x-pattern", width: 96, height: 48, pattern: true, transform: [3, 0, 0, 3, 0, 0], source: "sprite",
    draws: [[0, 0, 32, 16]] },
  // A pattern of a canvas holding the same pixels: the same premultiplied Image, so the same pixels.
  { name: "veil-3x-pattern-canvas", width: 40, height: 28, pattern: true, fromCanvas: true, transform: [3, 0, 0, 3, 0, 0],
    source: "veil", draws: [[0, 0, 12, 8]] },
  // The other repetitions: the image placed once, along x, along y; its filter wraps past the image's edge in
  // every one (HTML), and outside the area of repetitions the pattern is transparent. The fill reaches past the area.
  { name: "veil-3x-pattern-no-repeat", width: 44, height: 32, pattern: true, repetition: "no-repeat",
    transform: [3, 0, 0, 3, 0, 0], source: "veil", draws: [[0, 0, 14, 10]] },
  { name: "veil-3x-pattern-repeat-x", width: 44, height: 32, pattern: true, repetition: "repeat-x",
    transform: [3, 0, 0, 3, 0, 0], source: "veil", draws: [[0, 0, 14, 10]] },
  { name: "veil-3x-pattern-repeat-y", width: 44, height: 32, pattern: true, repetition: "repeat-y",
    transform: [3, 0, 0, 3, 0, 0], source: "veil", draws: [[0, 0, 14, 10]] },
  // A composite operation sees the transparent outside too: multiply over the opaque fill, an opaque image.
  { name: "atlas-1.5x-pattern-no-repeat", width: 160, height: 110, pattern: true, repetition: "no-repeat",
    transform: [1.5, 0, 0, 1.5, 0, 0], source: "atlas", draws: [[0, 0, 104, 70]] },
  { name: "atlas-1.5x-pattern-no-repeat-multiply", width: 160, height: 110, pattern: true, repetition: "no-repeat",
    composite: "multiply", transform: [1.5, 0, 0, 1.5, 0, 0], source: "atlas", draws: [[0, 0, 104, 70]] },
  // The downscale filter at "medium"/"high": a quarter (each pixel the mean of a 4×4 block), the same at
  // "low" (bilinear, no mipmaps), and with smoothing off (nearest neighbour wins; placed and scaled so that no pixel
  // centre falls on a texel edge, where nearest neighbour is a tie).
  { name: "atlas-quarter-high", width: 24, height: 16, quality: "high", source: "atlas", draws: [[0, 0, 24, 16]] },
  { name: "atlas-quarter-medium", width: 24, height: 16, quality: "medium", source: "atlas", draws: [[0, 0, 24, 16]] },
  { name: "atlas-quarter-low", width: 24, height: 16, source: "atlas", draws: [[0, 0, 24, 16]] },
  { name: "atlas-0.26x-high-pixelated", width: 26, height: 18, quality: "high", pixelated: true, source: "atlas",
    draws: [[0, 0, 96, 64, 0.1, 0.1, 25, 17]] },
  // A non-integer factor at a fractional place, and from a canvas; a non-integer factor (3/8) whole and in 16 parts
  // (HTML: "scaling an image in parts or in whole will have the same effect"; the parts meet on pixel edges, so no
  // pixel is covered by two of them).
  { name: "atlas-0.4x-high", width: 40, height: 28, quality: "high", source: "atlas", draws: [[0, 0, 96, 64, 0.5, 1.25, 38.4, 25.6]] },
  { name: "atlas-0.4x-canvas-high", width: 40, height: 28, quality: "high", fromCanvas: true, source: "atlas",
    draws: [[0, 0, 96, 64, 0.5, 1.25, 38.4, 25.6]] },
  { name: "atlas-0.375x-high", width: 38, height: 26, quality: "high", source: "atlas", draws: [[0, 0, 96, 64, 1, 1, 36, 24]] },
  { name: "atlas-0.375x-parts-high", width: 38, height: 26, quality: "high", source: "atlas",
    draws: inParts(0.375).map(([sx = 0, sy = 0, sw = 0, sh = 0, dx = 0, dy = 0, dw = 0, dh = 0]) => [sx, sy, sw, sh, dx + 1, dy + 1, dw, dh]) },
  // A canvas source is reduced only around each part's source rectangle: the same pixels.
  { name: "atlas-0.375x-parts-canvas-high", width: 38, height: 26, quality: "high", fromCanvas: true, source: "atlas",
    draws: inParts(0.375).map(([sx = 0, sy = 0, sw = 0, sh = 0, dx = 0, dy = 0, dw = 0, dh = 0]) => [sx, sy, sw, sh, dx + 1, dy + 1, dw, dh]) },
  // A source rectangle (a block a third wide, 0.375 high) reads its neighbours through the box filter too.
  { name: "block-third-high", width: 10, height: 8, quality: "high", source: "atlas", draws: [[...BLOCK, 1, 1, 8, 6]] },
  // Down along x, up along y: only x is reduced.
  { name: "atlas-x-half-y-double-high", width: 48, height: 128, quality: "high", source: "atlas", draws: [[0, 0, 48, 128]] },
  // The context's transform counts: a half under a 30° rotation; a 2× transform with a quarter-size destination.
  { name: "atlas-rotated-half-high", width: 64, height: 60, quality: "high", transform: [0.866, 0.5, -0.5, 0.866, 30, 2],
    source: "atlas", draws: [[0, 0, 48, 32]] },
  { name: "atlas-scaled-quarter-high", width: 52, height: 36, quality: "high", transform: [2, 0, 0, 2, 0, 0],
    source: "atlas", draws: [[0, 0, 24, 16]] },
  // A pattern filters bilinear at every quality: a half-size repeat pattern at "high" and "low".
  { name: "atlas-half-pattern-high", width: 48, height: 32, quality: "high", pattern: true, transform: [0.5, 0, 0, 0.5, 0, 0],
    source: "atlas", draws: [[0, 0, 96, 64]] },
  { name: "atlas-half-pattern-low", width: 48, height: 32, pattern: true, transform: [0.5, 0, 0, 0.5, 0, 0],
    source: "atlas", draws: [[0, 0, 96, 64]] },
  // Semi-transparent with transparent holes: the box filter averages premultiplied colour.
  { name: "veil-half-high", width: 8, height: 6, quality: "high", source: "veil", draws: [[1, 1, 6, 4]] },
];

/**
 * Oxtrope's downscale filter: the factors by which a draw shrinks the image along its two axes,
 * each at most 1 (`[1, 1]`: no reduction). `kx`, `ky`: the destination over the source size; `transform`: the
 * context's.
 */
export function reduction(kx: number, ky: number, transform: readonly number[]): [number, number] {
  const [a = 1, b = 0, c = 0, d = 1] = transform;
  return [Math.min(1, kx * Math.hypot(a, b)), Math.min(1, ky * Math.hypot(c, d))];
}

/**
 * The image reduced by `[rx, ry]` (`reduction`): pixel (i, j) is the premultiplied mean of the image over the
 * rectangle [i / rx, (i + 1) / rx) × [j / ry, (j + 1) / ry) cut to the image, each pixel weighted by the area of it
 * inside, rounded to 8 bits. `ceil(width · rx)` × `ceil(height · ry)` pixels; a factor of 1 keeps that axis.
 */
export function reduced(premul: ArrayLike<number>, iw: number, ih: number, rx: number, ry: number): { data: Float64Array; width: number; height: number } {
  const [w, h] = [Math.ceil(iw * rx - 1e-9), Math.ceil(ih * ry - 1e-9)];
  const out = new Float64Array(w * h * 4);
  const span = (i: number, r: number, n: number): [number, number] => [i / r, Math.min((i + 1) / r, n)];
  for (let j = 0; j < h; j++) {
    const [y0, y1] = span(j, ry, ih);
    for (let i = 0; i < w; i++) {
      const [x0, x1] = span(i, rx, iw);
      const sum = [0, 0, 0, 0];
      for (let y = Math.floor(y0); y < y1; y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < x1; x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          for (let k = 0; k < 4; k++) sum[k] = (sum[k] ?? 0) + wx * wy * (premul[(y * iw + x) * 4 + k] ?? 0);
        }
      }
      const area = (x1 - x0) * (y1 - y0);
      for (let k = 0; k < 4; k++) out[(j * w + i) * 4 + k] = Math.round((sum[k] ?? 0) / area);
    }
  }
  return { data: out, width: w, height: h };
}

/** The 2D context methods `paint` uses. */
interface Ctx2D {
  fillStyle: unknown;
  globalCompositeOperation: string;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  drawImage(image: unknown, ...args: number[]): void;
  createPattern(image: unknown, repetition: string): unknown;
}

/** Draws `c` with `image` (the decoded source; `canvas`: a canvas of the source's size for `fromCanvas`) on `ctx`. */
export function paint(ctx: Ctx2D, c: Case, image: unknown, canvas: { getContext(kind: "2d"): unknown } | null): void {
  let from = image;
  if (c.fromCanvas === true && canvas !== null) {
    (canvas.getContext("2d") as Ctx2D).drawImage(image, 0, 0);
    from = canvas;
  }
  ctx.fillStyle = `rgb(${FILL.join(", ")})`;
  ctx.fillRect(0, 0, c.width, c.height);
  if (c.pixelated === true) ctx.imageSmoothingEnabled = false;
  if (c.quality !== undefined) ctx.imageSmoothingQuality = c.quality;
  if (c.transform !== undefined) ctx.setTransform(...c.transform);
  if (c.composite !== undefined) ctx.globalCompositeOperation = c.composite;
  if (c.pattern === true) {
    ctx.fillStyle = ctx.createPattern(from, c.repetition ?? "repeat");
    for (const [x = 0, y = 0, w = 0, h = 0] of c.draws) ctx.fillRect(x, y, w, h);
  } else for (const args of c.draws) ctx.drawImage(from, ...args);
}

/**
 * Oxtrope's expected pixels of a source-over case (no `composite`; `fromCanvas` draws the same pixels): straight
 * RGBA in [0, 255] as floats, and per pixel whether it is checked. A pixel whose square crosses a destination edge
 * is not checked: its edge coverage is the rasterizer's, not the filter's.
 */
export function expected(c: Case): { rgba: Float64Array; checked: Uint8Array } {
  const source = SOURCES.find((s) => s.name === c.source);
  if (source === undefined) throw new Error(`no source ${c.source}`);
  const { width: iw, height: ih } = source;
  // The source premultiplied to 8 bits, as the canvas holds and filters it.
  const raw = pixels(source);
  const premul = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i += 4) {
    const a = (raw[i + 3] ?? 0) / 255;
    for (let k = 0; k < 3; k++) premul[i + k] = Math.round((raw[i + k] ?? 0) * a);
    premul[i + 3] = raw[i + 3] ?? 0;
  }
  // Past the image's edge drawImage's filter clamps to the edge pixels, a pattern's wraps (HTML). A drawImage that
  // shrinks the image at "medium"/"high" samples the reduced image (`reduced`), its coordinates scaled by the factors.
  const wrap = (v: number, n: number): number => ((v % n) + n) % n;
  const sampler = (texels: ArrayLike<number>, iw: number, ih: number) => c.pattern === true
    ? (x: number, y: number, k: number): number => texels[(wrap(y, ih) * iw + wrap(x, iw)) * 4 + k] ?? 0
    : (x: number, y: number, k: number): number =>
      texels[((Math.min(ih - 1, Math.max(0, y)) * iw) + Math.min(iw - 1, Math.max(0, x))) * 4 + k] ?? 0;
  const downscales = c.quality !== undefined && c.quality !== "low" && c.pixelated !== true && c.pattern !== true;
  // Premultiplied output, starting with the fill.
  const out = new Float64Array(c.width * c.height * 4);
  for (let i = 0; i < out.length; i += 4) out.set([...FILL, 255], i);
  const checked = new Uint8Array(c.width * c.height).fill(1);
  const [a, b, cc, d, e, f] = c.transform ?? [1, 0, 0, 1, 0, 0];
  const det = a * d - b * cc;
  /** Device px → user space (the inverse of the context's transform). */
  const user = (x: number, y: number): [number, number] =>
    [(d * (x - e) - cc * (y - f)) / det, (a * (y - f) - b * (x - e)) / det];
  for (const args of c.draws) {
    // A pattern fill: the rectangle in user space, the pattern's pixels at user-space coordinates.
    const fill = c.pattern === true ? args as readonly [number, number, number, number] : undefined;
    let [sx, sy, sw, sh, dx, dy, dw, dh] = fill !== undefined ? [fill[0], fill[1], fill[2], fill[3], fill[0], fill[1], fill[2], fill[3]]
      : args.length === 8 ? args as [number, number, number, number, number, number, number, number]
      : args.length === 4 ? [0, 0, iw, ih, ...args] as [number, number, number, number, number, number, number, number]
      : [0, 0, iw, ih, args[0] ?? 0, args[1] ?? 0, iw, ih];
    if (sw < 0) [sx, sw] = [sx + sw, -sw];
    if (sh < 0) [sy, sh] = [sy + sh, -sh];
    if (dw < 0) [dx, dw] = [dx + dw, -dw];
    if (dh < 0) [dy, dh] = [dy + dh, -dh];
    // The source rectangle clipped to the image, the destination in proportion (HTML).
    const [kx, ky] = [dw / sw, dh / sh];
    const [x0, y0, x1, y1] = fill !== undefined ? [sx, sy, sx + sw, sy + sh]
      : [Math.max(0, sx), Math.max(0, sy), Math.min(iw, sx + sw), Math.min(ih, sy + sh)];
    dx += (x0 - sx) * kx;
    dy += (y0 - sy) * ky;
    [sx, sy, dw, dh] = [x0, y0, (x1 - x0) * kx, (y1 - y0) * ky];
    const [rx, ry] = downscales ? reduction(kx, ky, c.transform ?? [1, 0, 0, 1, 0, 0]) : [1, 1];
    const small = rx < 1 || ry < 1 ? reduced(premul, iw, ih, rx, ry) : { data: premul, width: iw, height: ih };
    const texel = sampler(small.data, small.width, small.height);
    // A pattern paints only in its area of repetitions (in user space: its transformation matrix is the identity).
    const area = ([ux, uy]: [number, number]): boolean =>
      (c.repetition === "repeat-x" || (ux >= 0 && ux <= iw)) && (c.repetition === "repeat-y" || (uy >= 0 && uy <= ih));
    const inside = ([ux, uy]: [number, number]): boolean =>
      ux >= dx && ux <= dx + dw && uy >= dy && uy <= dy + dh && (fill === undefined || c.repetition === undefined || area([ux, uy]));
    for (let py = 0; py < c.height; py++) {
      for (let px = 0; px < c.width; px++) {
        // The pixel square's corners, a hair inside it: a square that only touches an edge is on one side.
        const [lo, hi] = [1e-6, 1 - 1e-6];
        const corners = [user(px + lo, py + lo), user(px + hi, py + lo), user(px + lo, py + hi), user(px + hi, py + hi)].map(inside);
        if (!corners.every(Boolean)) {
          if (corners.some(Boolean)) checked[py * c.width + px] = 0;
          continue;
        }
        const [ux, uy] = user(px + 0.5, py + 0.5);
        // The pixel centre's position in the image (the reduced image), in px.
        const s = (sx + (ux - dx) / kx) * rx;
        const t = (sy + (uy - dy) / ky) * ry;
        const src = [0, 0, 0, 0];
        if (c.pixelated === true) {
          for (let k = 0; k < 4; k++) src[k] = texel(Math.floor(s), Math.floor(t), k);
        } else {
          // Bilinear between the four texel centres around (s, t).
          const [u, v] = [s - 0.5, t - 0.5];
          const [i, j] = [Math.floor(u), Math.floor(v)];
          const [fu, fv] = [u - i, v - j];
          for (let k = 0; k < 4; k++) {
            src[k] = (texel(i, j, k) * (1 - fu) + texel(i + 1, j, k) * fu) * (1 - fv)
              + (texel(i, j + 1, k) * (1 - fu) + texel(i + 1, j + 1, k) * fu) * fv;
          }
        }
        const o = (py * c.width + px) * 4;
        const keep = 1 - (src[3] ?? 0) / 255;
        for (let k = 0; k < 4; k++) out[o + k] = (src[k] ?? 0) + (out[o + k] ?? 0) * keep;
      }
    }
  }
  // Straight alpha, as getImageData returns it.
  for (let i = 0; i < out.length; i += 4) {
    const alpha = (out[i + 3] ?? 0) / 255;
    for (let k = 0; k < 3; k++) out[i + k] = alpha > 0 ? (out[i + k] ?? 0) / alpha : 0;
  }
  return { rgba: out, checked };
}
