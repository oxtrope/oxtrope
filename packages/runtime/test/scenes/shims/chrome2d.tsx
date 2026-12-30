// Engine test scene for `drawImage` and `createPattern`: every case of test/chrome2d/cases.ts drawn from
// its source decoded by the engine (a `BareImage` through TextureLoader); the test compares
// the pixels with Oxtrope's own expected values. The sources are under `asset://chrome2d/` (the test writes them
// to the public dir). Logs per case its RGBA pixels (getImageData, straight alpha).
import { use, useLayoutEffect } from "react";
import { TextureLoader } from "three";
import { register, useFrame } from "#engine";
import { CASES, SOURCES, paint } from "../../chrome2d/cases.ts";
// Host-only: the count of PNG encodes pattern sources make, the premultiplied conversions of images and their release.
import { filterLayers, imageConversions, imageFormBytes, patternEncodes, releaseImageForms } from "../../../src/node/canvas.ts";
import { dropReductions, reductions } from "../../../src/node/downscale.ts";

export const log: unknown[] = [];

interface Ctx {
  fillStyle: string;
  globalAlpha: number;
  shadowColor: string;
  shadowOffsetX: number;
  filter: string;
  save(): void;
  restore(): void;
  clip(path: object): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: unknown, ...coords: number[]): void;
  createPattern(image: unknown, repetition: unknown): { setTransform(m?: unknown): void } | null;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
}
interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: "2d"): Ctx;
}
const newCanvas = (width: number, height: number): CanvasLike => {
  const canvas = (globalThis as unknown as { document: { createElement(tag: "canvas"): CanvasLike } }).document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

const loaded = new Map<string, Promise<unknown>>();
const load = (url: string): Promise<unknown> => {
  let p = loaded.get(url);
  if (p === undefined) {
    p = new TextureLoader().loadAsync(url).then((texture) => texture.image as unknown);
    loaded.set(url, p);
  }
  return p;
};

let images: Promise<(readonly [string, unknown])[]> | undefined;
const loadImages = () => images ??= Promise.all(SOURCES.map(async (s) => [s.name, await load(`asset://chrome2d/${s.name}.png`)] as const));

/**
 * Every case drawn; `fresh`: each case's image made premultiplied anew (its forms released before the case, as an
 * eviction does), so the pixels can be compared with those of the kept form.
 */
const cases = (fresh: boolean) => () => {
  const sources = use(loadImages());
  const frame = useFrame();
  useLayoutEffect(() => {
    const source = new Map(sources);
    for (const c of CASES) {
      const image = source.get(c.source);
      if (fresh) releaseImageForms(image as never);
      const size = SOURCES.find((s) => s.name === c.source);
      const scratch = newCanvas(size?.width ?? 1, size?.height ?? 1);
      const canvas = newCanvas(c.width, c.height);
      paint(canvas.getContext("2d") as never, c, image, scratch);
      log.push({ name: c.name, rgba: [...canvas.getContext("2d").getImageData(0, 0, c.width, c.height).data] });
    }
  }, [frame, sources]);
  return null;
};

/** A white `width`×`height` canvas after `draw`, as its RGBA pixels. */
const drawn = (width: number, height: number, draw: (ctx: Ctx) => void): number[] => {
  const ctx = newCanvas(width, height).getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  draw(ctx);
  return [...ctx.getImageData(0, 0, width, height).data];
};
const at = (px: number[], width: number, x: number, y: number): number[] => px.slice((y * width + x) * 4, (y * width + x) * 4 + 4);
const same = (a: number[], b: number[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** The source-rectangle rule against the rest of the context's state: each entry a self-consistency check. */
const Rules = () => {
  const sources = use(loadImages());
  const frame = useFrame();
  useLayoutEffect(() => {
    const source = new Map(sources);
    const img = source.get("atlas");
    const sprite = source.get("sprite");
    const block = (ctx: Ctx): void => {
      ctx.drawImage(img, 24, 16, 24, 16, 0, 0, 60, 40);
    };
    const clipped = drawn(100, 60, (ctx) => {
      const path = new (globalThis as unknown as { Path2D: new () => { rect(x: number, y: number, w: number, h: number): void } }).Path2D();
      path.rect(0, 0, 50, 60);
      ctx.save();
      ctx.clip(path);
      ctx.drawImage(img, 24, 16, 24, 16, 20, 10, 60, 40);
      ctx.restore();
      ctx.fillStyle = "#f00";
      ctx.fillRect(90, 0, 10, 10);
    });
    const after = drawn(100, 60, (ctx) => {
      ctx.drawImage(img, 24, 16, 24, 16, 0, 0, 60, 40);
      ctx.fillStyle = "#f00";
      ctx.fillRect(90, 50, 10, 10);
    });
    const shadow = drawn(100, 60, (ctx) => {
      ctx.shadowColor = "#000";
      ctx.shadowOffsetX = 40;
      ctx.drawImage(img, 24, 16, 24, 16, 0, 0, 24, 16);
    });
    const blurred = drawn(100, 60, (ctx) => {
      ctx.filter = "blur(3px)";
      ctx.drawImage(img, 24, 16, 24, 16, 20, 20, 24, 16);
    });
    const half = (parts: boolean) => drawn(240, 160, (ctx) => {
      ctx.globalAlpha = 0.5;
      if (!parts) ctx.drawImage(img, 0, 0, 240, 160);
      else for (let i = 0; i < 16; i++) {
        const [x, y] = [(i % 4) * 24, Math.floor(i / 4) * 16];
        ctx.drawImage(img, x, y, 24, 16, x * 2.5, y * 2.5, 60, 40);
      }
    });
    // Fully transparent magenta next to opaque blue, over white: without bleeding every pixel has R = G.
    const bleed = [drawn(96, 48, (ctx) => {
      ctx.drawImage(sprite, 0, 0, 96, 48);
    }), drawn(64, 64, (ctx) => {
      ctx.drawImage(sprite, 0, 0, 16, 16, 0, 0, 64, 64);
    })].map((px) => {
      let worst = 0;
      for (let i = 0; i < px.length; i += 4) worst = Math.max(worst, Math.abs((px[i] ?? 0) - (px[i + 1] ?? 0)));
      return worst;
    });
    log.push({
      negative: same(drawn(60, 40, block), drawn(60, 40, (ctx) => {
        ctx.drawImage(img, 48, 32, -24, -16, 60, 40, -60, -40);
      })),
      pastEdge: same(drawn(90, 60, (ctx) => {
        ctx.drawImage(img, -12, -8, 36, 24, 0, 0, 90, 60);
      }), drawn(90, 60, (ctx) => {
        ctx.drawImage(img, 0, 0, 24, 16, 30, 20, 60, 40);
      })),
      // The scene's clip holds (x 70 stays white) and the stack is balanced: after its restore, a fill outside
      // both the clip and the destination paints.
      clip: [at(clipped, 100, 30, 30).join() !== "255,255,255,255", at(clipped, 100, 70, 30).join(), at(clipped, 100, 95, 5).join()],
      after: at(after, 100, 95, 55).join(),
      globalAlpha: same(half(false), half(true)),
      // Fallbacks to skia-canvas's own draw: the shadow lands outside the destination, the blur spills past it.
      shadow: at(shadow, 100, 50, 8).join() !== "255,255,255,255",
      filter: at(blurred, 100, 18, 28).join() !== "255,255,255,255",
      bleed,
      // The downscale filter at "high" reaches skia-canvas's own draw too: with a shadow cast away from it, the
      // image's pixels are those of the plain draw (the shadow 60 px right, past the image).
      downscaleShadow: (() => {
        const quarter = (shadow: boolean): number[] => drawn(100, 20, (ctx) => {
          (ctx as unknown as { imageSmoothingQuality: string }).imageSmoothingQuality = "high";
          if (shadow) {
            ctx.shadowColor = "#000";
            ctx.shadowOffsetX = 60;
          }
          ctx.drawImage(img, 0, 0, 24, 16);
        });
        const [a, b] = [quarter(true), quarter(false)];
        let same = true;
        for (let y = 0; y < 16; y++) for (let x = 0; x < 24; x++) same &&= at(a, 100, x, y).join() === at(b, 100, x, y).join();
        return [same, at(a, 100, 70, 8).join()];
      })(),
      reductions: (() => {
        const canvas = newCanvas(96, 64);
        canvas.getContext("2d").drawImage(img, 0, 0);
        const counts = (from: unknown): number[] => {
          const ctx = newCanvas(40, 40).getContext("2d") as Ctx & { imageSmoothingQuality: string };
          ctx.imageSmoothingQuality = "high";
          return [[0, 0, 30, 20], [8, 0, 30, 20], [0, 0, 30, 20], [0, 0, 12, 8]].map((args) => {
            const before = reductions.count;
            ctx.drawImage(from, ...args);
            return reductions.count - before;
          });
        };
        // Factors no earlier draw of the atlas used (5/16, then 1/8).
        const image = counts(img);
        const fromCanvas = counts(canvas);
        // The image px read by a block-sized source rectangle of the canvas at 1/3 (the block's 24 × 16 px and the
        // cells' margin around it, not the canvas's 96 × 64).
        const ctx = newCanvas(40, 40).getContext("2d") as Ctx & { imageSmoothingQuality: string };
        ctx.imageSmoothingQuality = "high";
        const before = reductions.pixels;
        ctx.drawImage(canvas, 24, 16, 24, 16, 0, 0, 8, 6);
        // After the registry evicts the image (`dropReductions`), its kept reduction at 5/16 is made again.
        const once = (): number => {
          const n = reductions.count;
          ctx.drawImage(img, 0, 0, 30, 20);
          return reductions.count - n;
        };
        const kept = once();
        dropReductions(img as object);
        return { image, canvas: fromCanvas, blockPixels: reductions.pixels - before, afterEviction: [kept, once()] };
      })(),
    });
  }, [frame, sources]);
  return null;
};

/** The error's DOMException name or constructor name, or "no error". */
const errorName = (fn: () => unknown): string => {
  try {
    fn();
    return "no error";
  } catch (e) {
    return e instanceof DOMException ? e.name : (e as Error).constructor.name;
  }
};

/**
 * The image argument of `drawImage` and `createPattern` checked as HTML requires, and
 * `createPattern`'s repetitions.
 */
const ImageArgumentRules = () => {
  const sources = use(loadImages());
  const frame = useFrame();
  useLayoutEffect(() => {
    const veil = new Map(sources).get("veil");
    const sprite = new Map(sources).get("sprite");
    const ctx = newCanvas(4, 4).getContext("2d");
    const ImageData = (globalThis as unknown as { ImageData: new (w: number, h: number) => object }).ImageData;
    const empty = newCanvas(0, 0);
    const wide = newCanvas(5, 0);
    const wideCanvas = newCanvas(5, 3);
    /** A 30×20 white canvas with `rect` filled by a pattern of the veil. */
    const filled = (repetition: unknown, rect = [0, 0, 30, 20]): number[] => drawn(30, 20, (c) => {
      c.fillStyle = c.createPattern(veil, repetition) as unknown as string;
      const [x = 0, y = 0, w = 0, h = 0] = rect;
      c.fillRect(x, y, w, h);
    });
    const repeat = filled("repeat");
    const once = filled("no-repeat");
    const image = drawn(30, 20, (c) => {
      c.drawImage(veil, 0, 0);
    });
    const drawable = ctx as unknown as { drawImage(image: unknown, x: number, y: number): void };
    log.push({
      drawImage: {
        imageData: errorName(() => { drawable.drawImage(new ImageData(1, 1), 0, 0); }),
        context: errorName(() => { drawable.drawImage(ctx, 0, 0); }),
        emptyCanvas: errorName(() => { drawable.drawImage(empty, 0, 0); }),
        object: errorName(() => { drawable.drawImage({ width: 1, height: 1 }, 0, 0); }),
      },
      context: errorName(() => ctx.createPattern(ctx, "repeat")),
      imageData: errorName(() => ctx.createPattern(new ImageData(1, 1), "repeat")),
      emptyCanvas: [errorName(() => ctx.createPattern(empty, "repeat")), errorName(() => ctx.createPattern(wide, "bogus"))],
      repetition: [errorName(() => ctx.createPattern(veil, "bogus")), errorName(() => ctx.createPattern(veil, undefined))],
      repeatAliases: [same(filled(""), repeat), same(filled(null), repeat)],
      // No repetition: the image once, the rest of the rectangle untouched.
      noRepeat: same(once, image),
      pattern: typeof ctx.createPattern(veil, "repeat")?.setTransform === "function",
      // Encodes after each createPattern: a BareImage once (cached), a canvas at every call (a snapshot).
      encodes: [sprite, sprite, wideCanvas, wideCanvas].map((source) => {
        const before = patternEncodes.count;
        ctx.createPattern(source, "repeat");
        return patternEncodes.count - before;
      }),
    });
  }, [frame, sources]);
  return null;
};

/** The context members the pattern branches use beyond `Ctx`. */
interface PaintCtx extends Ctx {
  strokeStyle: unknown;
  lineWidth: number;
  font: string;
  globalCompositeOperation: string;
  shadowOffsetY: number;
  beginPath(): void;
  rect(x: number, y: number, w: number, h: number): void;
  fill(path?: object): void;
  stroke(path?: object): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  strokeText(text: string, x: number, y: number): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
}
type Pattern = { setTransform(m?: unknown): void };
type Area = (x: number, y: number) => boolean;

/**
 * A pattern whose repetition is not `repeat` through every paint method and both of its branches (a clip for a
 * plain source-over paint, a layer otherwise), with a solid blue 8×8 tile (exact colours, no smoothing
 * at stake). Logs the failures found: a pixel against HTML's area of repetitions (blue in it where the shape covers
 * it, untouched outside it; the area's edge pixels are coverage, not checked).
 */
const PatternBranches = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    const tile = newCanvas(8, 8);
    const t = tile.getContext("2d");
    t.fillStyle = "#00f";
    t.fillRect(0, 0, 8, 8);
    const failures: string[] = [];
    const BLUE = "0,0,255,255";
    const WHITE = "255,255,255,255";
    const Path2D = (globalThis as unknown as { Path2D: new () => { rect(x: number, y: number, w: number, h: number): void } }).Path2D;
    /** A white `w`×`h` canvas painted by `paint` with a pattern of the tile, after `setup`. */
    const painted = (w: number, h: number, repetition: string, setup: (ctx: PaintCtx, pattern: Pattern) => void,
                     paint: (ctx: PaintCtx) => void, base = "#fff"): number[] => {
      const ctx = newCanvas(w, h).getContext("2d") as PaintCtx;
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, w, h);
      const pattern = ctx.createPattern(tile, repetition) as Pattern;
      setup(ctx, pattern);
      ctx.fillStyle = pattern as unknown as string;
      ctx.strokeStyle = pattern;
      paint(ctx);
      return [...ctx.getImageData(0, 0, w, h).data];
    };
    /** Blue where `inside` (`full`) or at least some ink there, untouched (`WHITE`) elsewhere; edges skipped. */
    const checkArea = (name: string, px: number[], w: number, h: number, inside: Area, full: boolean): void => {
      let ink = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const [cx, cy] = [x + 0.5, y + 0.5];
          const here = inside(cx, cy);
          if ([[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [1, 1], [-1, 1], [1, -1]].some(([dx = 0, dy = 0]) => inside(cx + dx, cy + dy) !== here)) continue;
          const p = at(px, w, x, y).join();
          if (here && p !== WHITE) ink++;
          if (here && full && p !== BLUE) failures.push(`${name}: (${String(x)},${String(y)}) is ${p}, not blue`);
          if (!here && p !== WHITE) failures.push(`${name}: (${String(x)},${String(y)}) is ${p} outside the area`);
        }
      }
      if (ink === 0) failures.push(`${name}: no ink in the area`);
    };
    const expect = (name: string, px: number[], w: number, x: number, y: number, want: (p: number[]) => boolean): void => {
      const p = at(px, w, x, y);
      if (!want(p)) failures.push(`${name}: (${String(x)},${String(y)}) is ${p.join()}`);
    };
    const [W, H] = [30, 24];
    // A no-repeat area at x 6..14, y 2..10 (the pattern's own translation) under a shape over [4, 4, 22, 16].
    const moved = (_: PaintCtx, p: Pattern): void => { p.setTransform({ a: 1, b: 0, c: 0, d: 1, e: 6, f: 2 }); };
    const inArea: Area = (x, y) => x > 6 && x < 14 && y > 2 && y < 10;
    const inRect: Area = (x, y) => x > 4 && x < 26 && y > 4 && y < 20;
    const inBand: Area = (x, y) => x > 2 && x < 28 && y > 2 && y < 22 && !(x > 6 && x < 24 && y > 6 && y < 18);
    const rectPath = (): object => {
      const path = new Path2D();
      path.rect(4, 4, 22, 16);
      return path;
    };
    const shapes: readonly [string, (ctx: PaintCtx) => void, Area, boolean][] = [
      ["fillRect", (c) => { c.fillRect(4, 4, 22, 16); }, inRect, true],
      ["fill()", (c) => { c.beginPath(); c.rect(4, 4, 22, 16); c.fill(); }, inRect, true],
      ["fill(path)", (c) => { c.fill(rectPath()); }, inRect, true],
      ["stroke()", (c) => { c.lineWidth = 4; c.beginPath(); c.rect(4, 4, 22, 16); c.stroke(); }, inBand, true],
      ["stroke(path)", (c) => { c.lineWidth = 4; c.stroke(rectPath()); }, inBand, true],
      ["strokeRect", (c) => { c.lineWidth = 4; c.strokeRect(4, 4, 22, 16); }, inBand, true],
      ["fillText", (c) => { c.font = "bold 24px sans-serif"; c.fillText("MW", 0, 20); }, () => true, false],
      ["strokeText", (c) => { c.font = "bold 24px sans-serif"; c.lineWidth = 2; c.strokeText("MW", 0, 20); }, () => true, false],
    ];
    // source-over takes the clip; multiply (blue over white is blue) takes the layer.
    for (const mode of ["source-over", "multiply"]) {
      for (const [name, paint, covered, full] of shapes) {
        const px = painted(W, H, "no-repeat", moved, (c) => { c.globalCompositeOperation = mode; paint(c); });
        checkArea(`${name} ${mode}`, px, W, H, (x, y) => covered(x, y) && inArea(x, y), full);
      }
      const all = (c: PaintCtx): void => { c.globalCompositeOperation = mode; c.fillRect(-40, -40, 120, 120); };
      // The pattern's own matrix: scale 2 from (5, 3), the area x 5..21, y 3..19.
      checkArea(`pattern setTransform ${mode}`, painted(W, H, "no-repeat", (_, p) => { p.setTransform({ a: 2, b: 0, c: 0, d: 2, e: 5, f: 3 }); }, all),
                W, H, (x, y) => x > 5 && x < 21 && y > 3 && y < 19, true);
      // The context's transform: scale y 2 from (3, 4) with repeat-x (a band y 4..20); a quarter turn (device x = W − y,
      // y = x) with repeat-x (device x 22..30) and repeat-y (device y 0..8).
      checkArea(`repeat-x scaled ${mode}`, painted(W, H, "repeat-x", (c) => { c.setTransform(1, 0, 0, 2, 3, 4); }, all),
                W, H, (_, y) => y > 4 && y < 20, true);
      checkArea(`repeat-x turned ${mode}`, painted(W, H, "repeat-x", (c) => { c.setTransform(0, 1, -1, 0, W, 0); }, all),
                W, H, (x) => x > 22, true);
      checkArea(`repeat-y turned ${mode}`, painted(W, H, "repeat-y", (c) => { c.setTransform(0, 1, -1, 0, W, 0); }, all),
                W, H, (_, y) => y < 8, true);
    }
    const white = (p: number[]): boolean => p.join() === WHITE;
    const black = (p: number[]): boolean => p.join() === "0,0,0,255";
    const blue = (p: number[]): boolean => p.join() === BLUE;
    const fillAll = (c: PaintCtx): void => { c.fillRect(0, 0, 40, 40); };
    // Shadow: the area's shadow 10 px right (x 16..24) is painted, not clipped; none outside it.
    const shadowed = painted(W, H, "no-repeat", moved, (c) => { c.shadowColor = "#000"; c.shadowOffsetX = 10; fillAll(c); });
    expect("shadow", shadowed, W, 10, 6, blue);
    expect("shadow", shadowed, W, 19, 6, black);
    expect("shadow", shadowed, W, 2, 6, white);
    expect("shadow", shadowed, W, 27, 6, white);
    // The area past the canvas edge (x 22..30 on 20 px) casts its shadow onto the canvas (x 7..15).
    const offCanvas = painted(20, 20, "no-repeat", (_, p) => { p.setTransform({ a: 1, b: 0, c: 0, d: 1, e: 22, f: 0 }); },
                              (c) => { c.shadowColor = "#000"; c.shadowOffsetX = -15; c.fillRect(22, 0, 8, 8); });
    expect("shadow from past the edge", offCanvas, 20, 9, 3, black);
    expect("shadow from past the edge", offCanvas, 20, 12, 3, black);
    expect("shadow from past the edge", offCanvas, 20, 3, 3, white);
    // Filter: the drop shadow of the area (5 px right, x 11..19) is painted past it (not clipped), and from past the
    // canvas edge onto it. (`blur()` takes the blurred shader layer, FilteredShaders.)
    const filtered = painted(W, H, "no-repeat", moved, (c) => { c.filter = "drop-shadow(5px 0 0 #000)"; fillAll(c); });
    expect("filter", filtered, W, 10, 6, blue);
    expect("filter", filtered, W, 17, 6, black);
    expect("filter", filtered, W, 22, 6, white);
    const filteredOff = painted(20, 20, "no-repeat", (_, p) => { p.setTransform({ a: 1, b: 0, c: 0, d: 1, e: 22, f: 0 }); },
                                (c) => { c.filter = "drop-shadow(-15px 0 0 #000)"; c.fillRect(0, 0, 40, 20); });
    expect("filter from past the edge", filteredOff, 20, 9, 3, black);
    expect("filter from past the edge", filteredOff, 20, 3, 3, white);
    // destination-in and source-in: transparent outside the area (the pattern is transparent black there), not kept.
    const cleared = (p: number[]): boolean => p[3] === 0;
    const dstIn = painted(W, H, "no-repeat", moved, (c) => { c.globalCompositeOperation = "destination-in"; fillAll(c); }, "#f00");
    expect("destination-in", dstIn, W, 10, 6, (p) => p.join() === "255,0,0,255");
    expect("destination-in", dstIn, W, 2, 6, cleared);
    const srcIn = painted(W, H, "no-repeat", moved, (c) => { c.globalCompositeOperation = "source-in"; fillAll(c); }, "#f00");
    expect("source-in", srcIn, W, 10, 6, blue);
    expect("source-in", srcIn, W, 2, 6, cleared);
    log.push({ failures });
  }, [frame]);
  return null;
};

type RoundRect = { roundRect(x: number, y: number, w: number, h: number, r: unknown): void };

/** The context members the filtered shader paints use beyond `PaintCtx`. */
interface ShaderCtx extends PaintCtx {
  readonly canvas: unknown;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(offset: number, color: string): void };
  scale(x: number, y: number): void;
  clip(path?: object): void;
  setLineDash(segments: number[]): void;
  lineDashOffset: number;
  miterLimit: number;
  textAlign: string;
  direction: string;
  letterSpacing: string;
  lineCap: string;
  lineJoin: string;
  textBaseline: string;
  fill(path?: object | string, rule?: string): void;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  setTransform(...args: unknown[]): void;
  resetTransform(): void;
  reset(): void;
  currentTransform: unknown;
  getTransform(): unknown;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, r: number): void;
  ellipse(x: number, y: number, rx: number, ry: number, rotation: number, a0: number, a1: number): void;
  bezierCurveTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void;
  closePath(): void;
  roundRect(x: number, y: number, w: number, h: number, r: unknown): void;
  conicCurveTo(cpx: number, cpy: number, x: number, y: number, weight: number): void;
}

/**
 * A pattern or gradient paint with `blur()` in its filter (Filter Effects): the colours blur, as
 * for the same picture drawn by `drawImage` with that filter, not only the paint's coverage. Each case logs its pixels
 * and the reference's: the picture painted without a filter (or, for a whole-canvas paint, painted past the canvas by
 * the blur's reach with plain colours), then drawn by `drawImage` with the same filter, alpha, clip and transform
 * state. Logs the layers taken, so a paint without `blur()` or with a plain colour is seen to take none.
 */
const FilteredShaders = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    const [W, H] = [40, 24];
    const Path2D = (globalThis as unknown as { Path2D: new () => { rect(x: number, y: number, w: number, h: number): void } }).Path2D;
    const context = (w: number, h: number): ShaderCtx => newCanvas(w, h).getContext("2d") as ShaderCtx;
    const pixelsOf = (ctx: ShaderCtx, w = W, h = H): number[] => [...ctx.getImageData(0, 0, w, h).data];
    // Red left of x = 20, blue right of it: a gradient's hard stop.
    const gradient = (ctx: ShaderCtx): unknown => {
      const g = ctx.createLinearGradient(0, 0, W, 0);
      g.addColorStop(0.5, "#f00");
      g.addColorStop(0.5, "#00f");
      return g;
    };
    // A 20×24 tile, red then blue in 10 px columns: a `repeat` pattern of stripes with an edge every 10 px.
    const tile = context(20, H);
    tile.fillStyle = "#f00";
    tile.fillRect(0, 0, 10, H);
    tile.fillStyle = "#00f";
    tile.fillRect(10, 0, 10, H);
    const pattern = (ctx: ShaderCtx): unknown => ctx.createPattern(tile.canvas, "repeat");
    /** Plain red where `edge`, else blue, over the columns [x0, x1): the reference of a paint that covers the canvas. */
    const stripes = (ctx: ShaderCtx, x0: number, x1: number, edge: (x: number) => boolean): void => {
      for (let x = x0; x < x1; x++) {
        ctx.fillStyle = edge(x) ? "#f00" : "#00f";
        ctx.fillRect(x, -40, 1, H + 80);
      }
    };
    const cases: { name: string; got: number[]; want: number[]; layer: number }[] = [];
    const filter = "blur(2px)";
    const layersBefore = filterLayers.count;
    /** `paint` with `style` and `filter` on a fresh canvas, against `picture` drawn by drawImage with that filter. */
    const add = (name: string, style: (ctx: ShaderCtx) => unknown, which: "fillStyle" | "strokeStyle",
                 paint: (ctx: ShaderCtx) => void, picture?: (ctx: ShaderCtx) => void,
                 state: (ctx: ShaderCtx) => void = () => undefined): void => {
      const ctx = context(W, H);
      state(ctx);
      ctx.filter = filter;
      (ctx as unknown as Record<string, unknown>)[which] = style(ctx);
      const pixelsBefore = filterLayers.pixels;
      paint(ctx);
      const layer = filterLayers.pixels - pixelsBefore;
      // The reference picture: past the canvas by 40 px each side (more than the blur's reach), drawn at (-40, -40).
      const big = context(W + 80, H + 80);
      big.setTransform(1, 0, 0, 1, 40, 40);
      if (picture === undefined) {
        (big as unknown as Record<string, unknown>)[which] = style(big);
        paint(big);
      } else picture(big);
      const ref = context(W, H);
      state(ref);
      ref.setTransform(1, 0, 0, 1, 0, 0);
      ref.filter = filter;
      ref.drawImage(big.canvas, -40, -40);
      cases.push({ name, got: pixelsOf(ctx), want: pixelsOf(ref), layer });
    };
    const red = (x: number): boolean => x < 20;
    const striped = (x: number): boolean => ((x % 20) + 20) % 20 < 10;
    // A paint past the canvas edge by more than the reach: what it draws there blurs onto the canvas.
    const past = (c: ShaderCtx): void => { c.fillRect(-40, -40, W + 80, H + 80); };
    add("gradient fillRect", gradient, "fillStyle", past, (c) => { stripes(c, -40, W + 40, red); });
    add("repeat pattern fillRect", pattern, "fillStyle", past, (c) => { stripes(c, -40, W + 40, striped); });
    const rect = (): object => {
      const path = new Path2D();
      path.rect(5, 4, 30, 16);
      return path;
    };
    add("repeat pattern fill(path)", pattern, "fillStyle", (c) => { c.fill(rect()); });
    add("no-repeat pattern fill(path)", (c) => c.createPattern(tile.canvas, "no-repeat"), "fillStyle", (c) => { c.fill(rect()); });
    add("gradient fill(path)", gradient, "fillStyle", (c) => { c.fill(rect()); });
    // fill()/stroke() of the current default path: the path kept beside skia-canvas's own and
    // replayed on the layer, each verb under the transform it was called under.
    add("gradient fill() current path", gradient, "fillStyle", (c) => { c.beginPath(); c.rect(5, 4, 30, 16); c.fill(); });
    add("repeat pattern fill(evenodd) current path", pattern, "fillStyle", (c) => {
      c.beginPath();
      c.rect(5, 4, 30, 16);
      c.rect(12, 8, 16, 8);
      c.fill("evenodd");
    });
    add("no-repeat pattern fill() current path with arcTo", (c) => c.createPattern(tile.canvas, "no-repeat"), "fillStyle", (c) => {
      c.beginPath();
      c.moveTo(5, 4);
      c.arcTo(35, 4, 35, 20, 6);
      c.lineTo(35, 20);
      c.lineTo(5, 20);
      c.closePath();
      c.fill();
    });
    // Verbs under three transforms, with save/restore between them, and the transform changed again before the
    // stroke (its width and dash follow the transform at the stroke, HTML): relative transforms only, so the
    // reference (drawn under its own offset) draws the same path.
    const turned = (c: ShaderCtx): void => {
      c.lineWidth = 3;
      c.setLineDash([4, 2]);
      c.beginPath();
      c.save();
      c.translate(20, 12);
      c.rotate(0.3);
      c.moveTo(-12, -6);
      c.lineTo(12, -6);
      c.restore();
      c.scale(1.5, 1);
      c.arc(14, 12, 6, 0, Math.PI);
      c.ellipse(6, 12, 3, 5, 0.5, 0, Math.PI);
      c.closePath();
      c.transform(1, 0, 0.2, 1, 0, 0);
      c.stroke();
    };
    add("gradient stroke() current path, three transforms", gradient, "strokeStyle", turned);
    // arcTo's tangent from the previous point, which was added under another transform.
    add("gradient fill() current path, arcTo from a point under another transform", gradient, "fillStyle", (c) => {
      c.beginPath();
      c.save();
      c.translate(3, 2);
      c.moveTo(2, 2);
      c.restore();
      c.arcTo(35, 4, 35, 20, 6);
      c.lineTo(35, 20);
      c.lineTo(5, 20);
      c.fill();
    });
    // A path built before the filter and the style were set.
    add("gradient fill() current path built before the filter", gradient, "fillStyle", (c) => { c.fill(); }, (c) => {
      c.fillStyle = gradient(c) as string;
      c.beginPath();
      c.rect(5, 4, 30, 16);
      c.fill();
    }, (c) => { c.beginPath(); c.rect(5, 4, 30, 16); });
    add("gradient strokeRect", gradient, "strokeStyle", (c) => { c.lineWidth = 4; c.strokeRect(8, 6, 24, 12); });
    add("repeat pattern stroke(path)", pattern, "strokeStyle", (c) => { c.lineWidth = 4; c.lineJoin = "round"; c.stroke(rect()); });
    // Every line state the layer copies: a dash, its offset, the miter limit (1: the rectangle's corners bevelled), the
    // cap (square: the dashes longer), and the join (round) in the stroke(path) case.
    add("gradient dashed strokeRect", gradient, "strokeStyle", (c) => {
      c.lineWidth = 4;
      c.setLineDash([3, 2]);
      c.lineDashOffset = 1;
      c.miterLimit = 1;
      c.lineCap = "square";
      c.strokeRect(8, 6, 24, 12);
    });
    add("pattern fillText", pattern, "fillStyle", (c) => { c.font = "bold 20px sans-serif"; c.fillText("MW", 2, 19); });
    add("gradient strokeText", gradient, "strokeStyle", (c) => { c.font = "bold 20px sans-serif"; c.lineWidth = 2; c.strokeText("MW", 2, 19); });
    // Every text state the layer copies beyond the font: alignment, direction, letter spacing, baseline (rtl "end" is
    // the left).
    add("pattern fillText end rtl spaced", pattern, "fillStyle", (c) => {
      c.font = "bold 16px sans-serif";
      c.textAlign = "end";
      c.direction = "rtl";
      c.letterSpacing = "2px";
      c.textBaseline = "top";
      c.fillText("MW", 2, 4);
    });
    // A composite operation that clears outside the source: the layer covers the grown canvas, not only the paint.
    add("gradient fill(path) destination-in", gradient, "fillStyle", (c) => { c.fill(rect()); }, undefined, (c) => {
      c.fillStyle = "#0f0";
      c.fillRect(0, 0, W, H);
      c.globalCompositeOperation = "destination-in";
    });
    // The context's state carries to the drawImage: a transform (the picture's), globalAlpha, a clip, a shadow.
    // (The state applies to the paint and to the reference's drawImage, whose transform is then reset; the picture
    // has the transform only.)
    // Red over device x -14..13 (all rows), its shadow 34 px right (x 20..47), cut by the clip at x 3..33.
    const shape = (c: ShaderCtx): void => { c.scale(2, 1); c.fillRect(-7, -20, 13.5, H + 40); };
    add("gradient scaled, globalAlpha, clip, shadow", gradient, "fillStyle", shape, (c) => {
      c.fillStyle = gradient(c) as string;
      shape(c);
    }, (c) => {
      const clip = new Path2D();
      clip.rect(3, 0, 30, H);
      c.clip(clip);
      c.globalAlpha = 0.5;
      c.shadowColor = "#000";
      c.shadowOffsetX = 34;
    });
    const layers = filterLayers.count - layersBefore;
    // No layer: a plain colour with blur(), a gradient with another filter, a gradient without a filter.
    const before = filterLayers.count;
    const plain = context(W, H);
    plain.filter = filter;
    plain.fillStyle = "#f00";
    plain.fillRect(0, 0, W, H);
    plain.filter = "drop-shadow(2px 0 0 #000)";
    plain.fillStyle = gradient(plain) as string;
    plain.fillRect(0, 0, W, H);
    plain.filter = "none";
    plain.fillRect(0, 0, W, H);
    const others = filterLayers.count - before;
    // The current path against the same geometry as a Path2D, both with a gradient and blur() (the same layer path):
    // the path's state follows HTML: beginPath empties it, a size change and reset() empty it and reset the transform,
    // setTransform with a DOMMatrix2DInit and the currentTransform setter are tracked.
    const pair = (current: (c: ShaderCtx) => void, path2d: (c: ShaderCtx, p: { rect(x: number, y: number, w: number, h: number): void }) => void): { same: boolean; inked: number } => {
      const draw = (paint: (c: ShaderCtx) => void): number[] => {
        const c = context(W, H);
        paint(c);
        return pixelsOf(c);
      };
      const a = draw((c) => { current(c); });
      const b = draw((c) => {
        const p = new Path2D();
        path2d(c, p);
        c.filter = filter;
        c.fillStyle = gradient(c) as string;
        c.fill(p);
      });
      return { same: a.every((v, i) => Math.abs(v - (b[i] ?? -1)) <= 1), inked: a.filter((v, i) => i % 4 === 3 && v > 0).length };
    };
    const paintNow = (c: ShaderCtx): void => {
      c.filter = filter;
      c.fillStyle = gradient(c) as string;
      c.fill();
    };
    const currentPath = {
      beginPath: pair((c) => { c.rect(0, 0, W, H); c.beginPath(); c.rect(5, 4, 30, 16); paintNow(c); },
                      (_, p) => { p.rect(5, 4, 30, 16); }),
      resize: pair((c) => { c.translate(3, 0); c.beginPath(); c.rect(0, 0, W, H); (c.canvas as { width: number }).width = W; c.rect(5, 4, 30, 16); paintNow(c); },
                   (_, p) => { p.rect(5, 4, 30, 16); }),
      reset: pair((c) => { c.translate(3, 0); c.save(); c.beginPath(); c.rect(0, 0, W, H); c.reset(); c.restore(); c.rect(5, 4, 30, 16); paintNow(c); },
                  (_, p) => { p.rect(5, 4, 30, 16); }),
      matrixInit: pair((c) => { c.beginPath(); c.setTransform({ a: 2, b: 0, c: 0, d: 1, e: 3, f: 0 }); c.rect(1, 4, 15, 16); c.resetTransform(); paintNow(c); },
                       (_, p) => { p.rect(5, 4, 30, 16); }),
      currentTransform: pair((c) => {
        c.translate(4, 0);
        const m = c.getTransform();
        c.resetTransform();
        c.beginPath();
        c.currentTransform = m;
        c.rect(1, 4, 30, 16);
        c.setTransform(1, 0, 0, 1, 0, 0);
        paintNow(c);
      }, (_, p) => { p.rect(5, 4, 30, 16); }),
      empty: pair((c) => { c.beginPath(); paintNow(c); }, () => undefined),
      roundRectRadii: pair((c) => {
        const r = [6];
        c.beginPath();
        c.roundRect(5, 4, 30, 16, r);
        r[0] = 0;
        paintNow(c);
      }, (_, p) => { (p as unknown as RoundRect).roundRect(5, 4, 30, 16, [6]); }),
      roundRectPoint: pair((c) => {
        const point = { x: 6, y: 4 };
        c.beginPath();
        c.roundRect(5, 4, 30, 16, [point]);
        point.x = 0;
        paintNow(c);
      }, (_, p) => { (p as unknown as RoundRect).roundRect(5, 4, 30, 16, [{ x: 6, y: 4 }]); }),
      conic: pair((c) => {
        c.beginPath();
        c.moveTo(5, 20);
        c.conicCurveTo(20, -8, 35, 20, 2);
        c.closePath();
        paintNow(c);
      }, (_, p) => {
        const q = p as unknown as { moveTo(x: number, y: number): void; conicCurveTo(...a: number[]): void; closePath(): void };
        q.moveTo(5, 20);
        q.conicCurveTo(20, -8, 35, 20, 2);
        q.closePath();
      }),
      sameTransform: pair((c) => {
        c.beginPath();
        c.setTransform(1, 0, 0, 1, 2, 0);
        c.rect(3, 4, 15, 16);
        c.setTransform(1, 0, 0, 1, 2, 0);
        c.rect(18, 4, 15, 16);
        c.resetTransform();
        paintNow(c);
      }, (_, p) => { p.rect(5, 4, 30, 16); }),
    };
    const sameTransformLayer = (() => {
      const c = context(W, H);
      c.beginPath();
      c.setTransform(1, 0, 0, 1, 2, 0);
      c.rect(3, 4, 15, 16);
      c.translate(5, 0);
      c.translate(-5, 0);
      c.rect(18, 4, 15, 16);
      const pixelsBefore = filterLayers.pixels;
      paintNow(c);
      return filterLayers.pixels - pixelsBefore;
    })();
    log.push({ cases, layers, others, currentPath, sameTransformLayer });
  }, [frame]);
  return null;
};

/**
 * The premultiplied form of a `BareImage` is made once per image: its conversions over draws of every kind
 * (each `drawImage` argument form, a source rectangle, a downscale at "high", `createPattern`), once more after the
 * image's forms are released (an eviction); the pattern's PNG encodes alike; the bytes counted for the forms before
 * and after the release; and the pixels of a draw before and after.
 */
const Conversions = () => {
  const sources = use(loadImages());
  const frame = useFrame();
  useLayoutEffect(() => {
    const img = new Map(sources).get("atlas");
    releaseImageForms(img as never);
    const before = imageConversions.count;
    const encodes = patternEncodes.count;
    const bytes: number[] = [];
    const draw = (): number[] => drawn(40, 30, (ctx) => {
      (ctx as unknown as { imageSmoothingQuality: string }).imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0);
      ctx.drawImage(img, 2, 3, 30, 20);
      ctx.drawImage(img, 5, 5, 20, 10, 1, 1, 33, 17);
      ctx.drawImage(img, 0, 0, 13, 9);
      ctx.drawImage(img, 0, 0, 13, 9);
      ctx.drawImage(img, 0, 0, 13, 9);
      ctx.fillStyle = ctx.createPattern(img, "repeat") as unknown as string;
      ctx.fillRect(20, 15, 20, 15);
    });
    const first = draw();
    const drawnOnce = imageConversions.count - before;
    const encodedOnce = patternEncodes.count - encodes;
    const again = draw();
    const drawnTwice = imageConversions.count - before;
    const encodedTwice = patternEncodes.count - encodes;
    bytes.push(imageFormBytes(img as never));
    releaseImageForms(img as never);
    bytes.push(imageFormBytes(img as never));
    const released = draw();
    log.push({
      conversions: [drawnOnce, drawnTwice, imageConversions.count - before],
      encodes: [encodedOnce, encodedTwice, patternEncodes.count - encodes],
      bytes,
      same: [same(first, again), same(first, released)],
    });
  }, [frame, sources]);
  return null;
};

const base = { width: 320, height: 180, fps: 30, durationInFrames: 1 };
register([{ id: "DrawImageCases", component: cases(false), ...base }, { id: "DrawImageCasesFresh", component: cases(true), ...base },
          { id: "ImageConversions", component: Conversions, ...base }, { id: "DrawImageRules", component: Rules, ...base },
          { id: "ImageArgumentRules", component: ImageArgumentRules, ...base },
          { id: "PatternBranches", component: PatternBranches, ...base },
          { id: "FilteredShaders", component: FilteredShaders, ...base }]);
