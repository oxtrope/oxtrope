// Engine test scene for Canvas 2D and fonts without GPU. Each composition records what it saw in `log`. Fonts are
// macOS system files, referenced in place and never copied (Apple fonts are not redistributed).
import { use, useLayoutEffect } from "react";
import { ImageUtils, TextureLoader } from "three";
import { measureText, register, registerFont, useFrame } from "#engine";
// Host-only: the FontLibrary calls registerFont makes.
import { skiaCanvas } from "../../../src/node/skia.ts";

export const log: unknown[] = [];

const g = globalThis as unknown as Record<string, unknown>;

const COURIER = "file:///System/Library/Fonts/Supplemental/Courier%20New.ttf";
/** A variable face (`wght` 1–1000), registered with a narrower descriptor. */
const SFNS = "file:///System/Library/Fonts/SFNS.ttf";
const SAMPLE = "iiiiWWW";

const code = (fn: () => unknown): unknown => {
  try {
    fn();
    return "no error";
  } catch (e) {
    return (e as { code?: unknown }).code;
  }
};

// ---- Fonts registered during module evaluation ----

/** `FontLibrary.use` calls per family: none, canvas text lays out through the native library. */
const uses: Record<string, number> = {};
const library = skiaCanvas().FontLibrary as unknown as { use: (family: string, paths: string[]) => unknown };
const use0 = library.use.bind(library);
library.use = (family, paths) => {
  uses[family] = (uses[family] ?? 0) + 1;
  return use0(family, paths);
};

const first = registerFont("BF Test Mono", COURIER, { weight: "400" });
const again = registerFont("BF Test Mono", COURIER, { weight: "400" });
// The same file with another descriptor adds no second face.
const otherWeight = registerFont("BF Test Mono", COURIER, { weight: "300 500" });
const evaluation = {
  once: first === again && first === otherWeight,
  promise: first instanceof Promise,
  badWeight: code(() => registerFont("BF Bad", COURIER, { weight: "0 2000" })),
  reversedWeight: code(() => registerFont("BF Bad", COURIER, { weight: "700 400" })),
  notFileUrl: code(() => registerFont("BF Bad", "https://example.com/font.ttf")),
  emptyFamily: code(() => registerFont(" ", COURIER)),
  defaultWeight: code(() => registerFont("BF Test Default", COURIER)),
  variable: code(() => registerFont("BF Test Var", SFNS, { weight: "100 900" })),
};
// At the end of module evaluation: what registration added to the FontLibrary (nothing).
Object.assign(evaluation, { uses: { ...uses } });

const once = (() => {
  const cache = new Map<string, Promise<unknown>>();
  return <T,>(key: string, make: () => Promise<T>): Promise<T> => {
    let p = cache.get(key);
    if (p === undefined) {
      p = make();
      cache.set(key, p);
    }
    return p as Promise<T>;
  };
})();

const useLog = (entry: () => Record<string, unknown>): void => {
  const frame = useFrame();
  useLayoutEffect(() => {
    log.push(entry());
  }, [frame]);
};

/** The Canvas 2D calls this scene makes (the scene has no DOM types). */
interface Ctx {
  fillStyle: string;
  shadowColor: string;
  shadowOffsetY: number;
  font: string;
  globalAlpha: number;
  globalCompositeOperation: string;
  imageSmoothingEnabled: boolean;
  fillRect(x: number, y: number, w: number, h: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fill(path: object): void;
  strokeStyle: string | object;
  lineWidth: number;
  filter: string;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(o: number, c: string): void };
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  closePath(): void;
  stroke(path?: object): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  putImageData(data: object, x: number, y: number): void;
  drawImage(image: object, ...coords: number[]): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
  measureText(text: string): { width: number };
}
interface CanvasLike {
  width: number;
  gpu: boolean;
  height: number;
  style: Record<string, string>;
  engine: { renderer: string };
  getContext(kind: "2d"): Ctx;
  toDataURL(type?: string, quality?: unknown): string;
  toBlob(cb: (b: Blob | null) => void, type?: string, quality?: unknown): void;
}
interface DocumentLike {
  createElement(tag: string): CanvasLike;
  createElementNS(ns: string, tag: string): CanvasLike;
}
const doc = (): DocumentLike => g.document as DocumentLike;
const pixels = (ctx: Ctx, x: number, y: number, w: number, h: number): number[] => [...ctx.getImageData(x, y, w, h).data];
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];

// ---- Canvas 2D ----

const Canvas2D = () => {
  const blob = use(once("blob", () => {
    const canvas = doc().createElement("canvas");
    canvas.width = 2;
    canvas.height = 2;
    canvas.getContext("2d").fillRect(0, 0, 2, 2);
    // The callback is a task (HTML): a microtask chain started after `toBlob` ends before it.
    const order: string[] = [];
    const called = new Promise<void>((resolve) => {
      canvas.toBlob(() => {
        order.push("callback");
        resolve();
      });
    });
    void Promise.resolve().then(() => undefined).then(() => undefined).then(() => {
      order.push("microtasks");
    });
    return Promise.all([
      new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve); }),
      new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, "image/jpeg", 0.5); }),
      new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, "image/webp", 0.5); }),
    ]).then(async (blobs) => Promise.all(blobs.map(async (b) =>
      b === null ? null : [b.type, [...new Uint8Array(await b.arrayBuffer()).slice(0, 3)]])))
      .then(async (types) => {
        await called;
        return { types, order };
      });
  }));
  useLog(() => {
    const HTMLCanvasElement = g.HTMLCanvasElement as new () => object;
    const ImageData = g.ImageData as new (w: number, h: number) => { data: Uint8ClampedArray; width: number };
    const Path2D = g.Path2D as new (d: string) => object;
    const fresh = doc().createElement("CANVAS");
    const ns = doc().createElementNS("http://www.w3.org/1999/xhtml", "canvas");
    ns.style.display = "block";

    const canvas = doc().createElement("canvas");
    canvas.width = 4;
    canvas.height = 2;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "rgb(255, 0, 0)";
    ctx.fillRect(0, 0, 2, 2);
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillRect(1, 0, 1, 1);
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "rgb(0, 0, 255)";
    ctx.fill(new Path2D("M2 0 H4 V2 H2 Z"));
    const image = new ImageData(1, 1);
    image.data.set([0, 255, 0, 255]);
    // putImageData ignores the transform (the spec).
    ctx.setTransform(1, 0, 0, 1, 1, 1);
    ctx.putImageData(image, 3, 1);
    const url = canvas.toDataURL();
    // gpu stays false: true would make a Metal device.
    const gpuTrue = code(() => { canvas.gpu = true; });
    const gpuFalse = code(() => { canvas.gpu = false; });
    return {
      gpu: [gpuTrue, gpuFalse, canvas.gpu],
      instanceOf: fresh instanceof HTMLCanvasElement && ns instanceof HTMLCanvasElement,
      defaultSize: [fresh.width, fresh.height],
      style: ns.style.display,
      cpu: [canvas.gpu, canvas.engine.renderer],
      pixels: pixels(ctx, 0, 0, 4, 2),
      png: url.startsWith("data:image/png;base64,") && [...Buffer.from(url.split(",")[1] ?? "", "base64").subarray(0, 8)].join() === PNG.join(),
      // A type the canvas does not encode is PNG, as in HTML.
      gifIsPng: canvas.toDataURL("image/gif").startsWith("data:image/png;base64,"),
      jpeg: canvas.toDataURL("image/jpeg", 0.9).startsWith("data:image/jpeg;base64,"),
      blob,
      div: code(() => doc().createElement("div")),
      svg: code(() => doc().createElementNS("http://www.w3.org/2000/svg", "canvas")),
    };
  });
  return null;
};

// ---- `drawImage` of a `BareImage` ----

const DrawImage = () => {
  const texture = use(once("texture", () => new TextureLoader().loadAsync("asset://tex/rgba.png")));
  // The engine does not decode .hdr: through TextureLoader it is a load error; HDRLoader reads it.
  const hdr = use(once("hdr", () => new TextureLoader().loadAsync("asset://tex/sky.hdr").then(
    () => "no error", (e: unknown) => (e as { code?: unknown }).code)));
  useLog(() => {
    const img = texture.image;
    const canvas = doc().createElement("canvas");
    canvas.width = 2;
    canvas.height = 2;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const plain = pixels(ctx, 0, 0, 2, 2);
    ctx.clearRect(0, 0, 2, 2);
    ctx.imageSmoothingEnabled = false;
    // The 9-argument form: the top-left (red) pixel scaled to the whole canvas.
    ctx.drawImage(img, 0, 0, 1, 1, 0, 0, 2, 2);
    const scaled = pixels(ctx, 0, 0, 2, 2);
    ctx.clearRect(0, 0, 2, 2);
    ctx.globalAlpha = 0.5;
    ctx.drawImage(img, 0, 0, 1, 1, 0, 0, 1, 1);
    const alpha = pixels(ctx, 0, 0, 1, 1);
    // three's ImageUtils.getDataURL: createElementNS("canvas"), drawImage, toDataURL.
    const url = ImageUtils.getDataURL(img);
    return { plain, scaled, alpha, dataUrl: url.startsWith("data:image/png;base64,"), hdr };
  });
  return null;
};

// ---- A canvas that gives no image (HTML "toDataURL"/"toBlob") ----

/** A canvas with a zero width or height, or one whose encoding fails: `"data:,"` and a `null` blob. */
const Unencodable = () => {
  const canvases = (): [string, CanvasLike, string?][] => {
    const sized = (w: number, h: number): CanvasLike => {
      const canvas = doc().createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      return canvas;
    };
    // Wider than JPEG can hold (65535 px): the JPEG encoder fails, PNG encodes it.
    return [["0x0", sized(0, 0)], ["5x0", sized(5, 0)], ["0x5", sized(0, 5)], ["jpeg", sized(70000, 1), "image/jpeg"]];
  };
  const blobs = use(once("unencodable", () => Promise.all(canvases().map(([name, canvas, type]) =>
    new Promise<[string, string | null]>((resolve) => {
      canvas.toBlob((b) => { resolve([name, b === null ? null : b.type]); }, type);
    })))));
  useLog(() => {
    const urls = canvases().map(([name, canvas, type]) => [name, canvas.toDataURL(type)]);
    const wide = canvases()[3]?.[1];
    return { urls, blobs, png: wide?.toDataURL("image/png").startsWith("data:image/png;base64,") };
  });
  return null;
};

/** The frame last committed: what a `toBlob` callback sees as "now". */
let committed = -1;

/**
 * Every frame calls `toBlob` from an effect without awaiting it; the callback logs the frame that called it and the
 * frame committed when it ran. `throws`: the callback throws.
 */
const ToBlobFrames = ({ throws }: { throws: boolean }) => {
  const frame = useFrame();
  useLayoutEffect(() => {
    committed = frame;
    const canvas = doc().createElement("canvas");
    canvas.toBlob((b) => {
      if (throws) throw new Error("toBlob callback threw");
      log.push({ called: frame, ran: committed, blob: b?.type });
    });
  }, [frame, throws]);
  return null;
};

// ---- Fonts ----

const Fonts = () => {
  useLog(() => {
    const canvas = doc().createElement("canvas");
    const ctx = canvas.getContext("2d");
    ctx.font = "20px 'BF Test Mono'";
    return {
      evaluation,
      registered: measureText(SAMPLE, "20px 'BF Test Mono'"),
      system: measureText(SAMPLE, "20px 'Courier New'"),
      unregistered: measureText(SAMPLE, "20px 'BF Not Registered'"),
      canvas: ctx.measureText(SAMPLE).width,
      // Canvas text clamps to the registerFont descriptor (100 900), not the file's axis (1 1000).
      clamped: [950, 900, 400, 100, 50].map((w) => {
        ctx.font = `${String(w)} 20px 'BF Test Var'`;
        return ctx.measureText(SAMPLE).width;
      }),
      // After the font wait registration is closed.
      late: code(() => registerFont("BF Late", COURIER)),
    };
  });
  return null;
};

// ---- One stroke painted once (HTML "trace the path", then the union filled with nonzero) ----

/** Two triangles whose bases coincide over x 14..22 (y 10), the second drawn either way round. */
const TRIANGLES = [
  [[2, 10], [12, 2], [22, 10], [14, 10], [24, 2], [34, 10]],
  [[2, 10], [12, 2], [22, 10], [14, 10], [34, 10], [24, 2]],
] as const;

/**
 * For each device width (1, 0.5, 2: `lineWidth` 1 at scale 1, 2 at scale 0.5, 0.5 and 2 at scale 1), each colour
 * alpha, each drawing order and the current path or a `Path2D`: alpha at x 8 (first base only), 18 (both bases) and
 * 28 (second base only) in rows 9 and 10; and the coverage of a 0.1 px line at 20 sub-pixel offsets.
 */
const StrokeOnce = () => {
  useLog(() => {
    const Path2D = g.Path2D as new () => { moveTo(x: number, y: number): void; lineTo(x: number, y: number): void; closePath(): void };
    const cases: Record<string, number[][]> = {};
    for (const [lineWidth, scale] of [[1, 1], [2, 0.5], [0.5, 1], [2, 1]] as const) {
      for (const alpha of [1, 0.5]) {
        for (const [order, points] of TRIANGLES.entries()) {
          for (const mode of ["current", "path2d"] as const) {
            const canvas = doc().createElement("canvas");
            canvas.width = 40;
            canvas.height = 14;
            const ctx = canvas.getContext("2d");
            ctx.setTransform(scale, 0, 0, scale, 0, 0);
            ctx.lineWidth = lineWidth;
            ctx.strokeStyle = `rgba(42, 42, 42, ${String(alpha)})`;
            const path = mode === "path2d" ? new Path2D() : ctx;
            if (mode === "current") ctx.beginPath();
            points.forEach(([x, y], i) => {
              if (i % 3 === 0) path.moveTo(x / scale, y / scale);
              else path.lineTo(x / scale, y / scale);
              if (i % 3 === 2) path.closePath();
            });
            if (mode === "path2d") ctx.stroke(path);
            else ctx.stroke();
            const a = (x: number, y: number): number => pixels(ctx, x, y, 1, 1)[3] ?? -1;
            cases[`lineWidth ${String(lineWidth)} scale ${String(scale)} alpha ${String(alpha)} order ${String(order)} ${mode}`] =
              [9, 10].map((y) => [a(8, y), a(18, y), a(28, y)]);
          }
        }
      }
    }
    // A 0.1 px line at 20 sub-pixel offsets, horizontal and slanted: alpha / 255 summed down column 20.
    const thin = [false, true].map((slanted) => Array.from({ length: 20 }, (_, k) => {
      const canvas = doc().createElement("canvas");
      canvas.width = 40;
      canvas.height = 24;
      const ctx = canvas.getContext("2d");
      const o = 10 + k / 20;
      ctx.lineWidth = 0.1;
      ctx.strokeStyle = "black";
      ctx.beginPath();
      ctx.moveTo(2, slanted ? o - 5 : o);
      ctx.lineTo(38, slanted ? o + 5 : o);
      ctx.stroke();
      const column = pixels(ctx, 20, 0, 1, 24);
      return column.filter((_, i) => i % 4 === 3).reduce((sum, a) => sum + a / 255, 0);
    }));
    // A thin stroke drawn widened keeps its miter spike under a blurred gradient paint (the layer's bounds): a
    // 0.1 px V whose joint (x 30) has a miter of about 9 widths, reaching x 34.5 at 1.001 px. Alpha / 255 summed over
    // columns 31..36, with blur(0.25px) and without a filter.
    const spike = ["blur(0.25px)", "none"].map((filter) => {
      const canvas = doc().createElement("canvas");
      canvas.width = 48;
      canvas.height = 40;
      const ctx = canvas.getContext("2d");
      const gradient = ctx.createLinearGradient(0, 0, 48, 0);
      gradient.addColorStop(0, "black");
      gradient.addColorStop(1, "black");
      ctx.strokeStyle = gradient;
      ctx.lineWidth = 0.1;
      ctx.filter = filter;
      const path = new Path2D();
      path.moveTo(0, 16.63);
      path.lineTo(30, 20);
      path.lineTo(0, 23.37);
      ctx.stroke(path);
      return pixels(ctx, 31, 0, 6, 40).filter((_, i) => i % 4 === 3).reduce((sum, a) => sum + a / 255, 0);
    });
    // Thin strokes through the coverage mask: alpha / 255 summed down a column. A diagonal
    // across 1000 × 1000 px under scale(1, 0.1) (16 samples per px down, several strips), columns 100, 500 and 900;
    // a horizontal line 0.01 px thick under scale(1, 0.01) (past 16 samples: widened in sample space), column 20; the
    // same diagonal with globalAlpha 0.5 and `copy` over a red canvas, column 500, and the alpha left at (900, 100).
    const column = (ctx: Ctx, x: number, h: number): number =>
      pixels(ctx, x, 0, 1, h).filter((_, i) => i % 4 === 3).reduce((sum, a) => sum + a / 255, 0);
    const masked = (draw: (ctx: Ctx) => void, size: number): Ctx => {
      const canvas = doc().createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      draw(ctx);
      return ctx;
    };
    const diagonal = (ctx: Ctx): void => {
      ctx.setTransform(1, 0, 0, 0.1, 0, 0);
      ctx.lineWidth = 1;
      ctx.strokeStyle = "black";
      ctx.beginPath();
      ctx.moveTo(10, 100);
      ctx.lineTo(1010, 10100);
      ctx.stroke();
    };
    const strips = masked(diagonal, 1024);
    const cap = masked((ctx) => {
      ctx.setTransform(1, 0, 0, 0.01, 0, 0);
      ctx.lineWidth = 1;
      ctx.strokeStyle = "black";
      ctx.beginPath();
      ctx.moveTo(2, 1025);
      ctx.lineTo(38, 1025);
      ctx.stroke();
    }, 40);
    const copy = masked((ctx) => {
      ctx.fillStyle = "red";
      ctx.fillRect(0, 0, 1024, 1024);
      ctx.globalAlpha = 0.5;
      ctx.globalCompositeOperation = "copy";
      diagonal(ctx);
    }, 1024);
    // A 40 px line 0.1 px thick under scale(1, 0.1) with a shadow 20 px down (no blur), and with blur(2px) beside a
    // 1 px fill at alpha 0.1 over the same rows.
    const line = (ctx: Ctx): void => {
      ctx.setTransform(1, 0, 0, 0.1, 0, 0);
      ctx.lineWidth = 1;
      ctx.strokeStyle = "black";
      ctx.beginPath();
      ctx.moveTo(12, 200);
      ctx.lineTo(52, 200);
      ctx.stroke();
    };
    const shadowed = masked((ctx) => {
      ctx.shadowColor = "black";
      ctx.shadowOffsetY = 20;
      line(ctx);
    }, 64);
    const blurred = masked((ctx) => {
      ctx.filter = "blur(2px)";
      line(ctx);
    }, 64);
    // The same ink as a fill: rows 19 and 20 half covered at alpha 0.1, as the line covers them.
    const reference = masked((ctx) => {
      ctx.filter = "blur(2px)";
      ctx.globalAlpha = 0.1;
      ctx.fillStyle = "black";
      ctx.fillRect(12, 19.5, 40, 1);
    }, 64);
    const above = (ctx: Ctx, x: number, from: number, to: number): number =>
      pixels(ctx, x, from, 1, to - from).filter((_, i) => i % 4 === 3).reduce((sum, a) => sum + a / 255, 0);
    const masks = {
      shadow: [above(shadowed, 32, 0, 30), above(shadowed, 32, 30, 64)],
      blur: [...[blurred, reference].map((c) => pixels(c, 0, 0, 64, 64).filter((_, i) => i % 4 === 3).reduce((sum, a) => sum + a / 255, 0)),
             pixels(blurred, 32, 23, 1, 1)[3] ?? -1],
      strips: [100, 500, 900].map((x) => column(strips, x, 1024)),
      cap: column(cap, 20, 40),
      copy: [column(copy, 500, 1024), pixels(copy, 900, 100, 1, 1)[3] ?? -1],
    };
    return { cases, thin, spike, masks };
  });
  return null;
};

const base = { width: 320, height: 180, fps: 30, durationInFrames: 1 };
register([
  { id: "Canvas2D", component: Canvas2D, ...base },
  { id: "StrokeOnce", component: StrokeOnce, ...base },
  { id: "DrawImage", component: DrawImage, ...base },
  { id: "Unencodable", component: Unencodable, ...base },
  { id: "Fonts", component: Fonts, ...base },
  { id: "ToBlobFrames", component: ToBlobFrames, ...base, durationInFrames: 3, defaultProps: { throws: false } },
  { id: "ToBlobThrows", component: ToBlobFrames, ...base, defaultProps: { throws: true } },
]);
