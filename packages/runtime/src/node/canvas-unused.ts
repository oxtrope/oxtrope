// Canvases drawn for nothing, in the verbose log only: how many of the canvases that got their 2D context in a frame
// were never uploaded or read in the run. The usual cause is a `useMemo` taken for a cache: it is one for each
// component, and is lost when a pass suspends (measured in one shot change: 3,661 canvases drawn, 245 uploaded).
//
// - Told once, at the end of the run: a canvas made in one frame may be uploaded or read in any later one.
// - Whatever takes a canvas's pixels counts as a read, a draw into another canvas too, even if that one is wasted: the
//   number is never too high.
// - Below `verbose` nothing is counted and no method is wrapped.
import { isVerbose, log_line } from "./log.ts";
import type { SkiaCanvas } from "./skia.ts";

/**
 * Fewer in one frame are not worth a line. The shot changes this is for drew 1,248 to 3,661 canvases, four of the five
 * measured; the fifth, of 198 canvases, is below it.
 */
const MIN_UNUSED = 500;

interface Made {
  readonly frame: number;
  made: number;
  unused: number;
}

/** The open frame; `null` outside one and below `verbose`. */
let open: Made | null = null;
/** The frames that made `MIN_UNUSED` canvases or more. */
let frames: Made[] = [];
/** The frame of each canvas not yet used. */
const waiting = new WeakMap<object, Made>();

/** A frame begins. */
export function countCanvases(frame: number): void {
  open = isVerbose() ? { frame, made: 0, unused: 0 } : null;
}

/** The frame ends. */
export function endCanvases(): void {
  if (open !== null && open.unused >= MIN_UNUSED) frames.push(open);
  open = null;
}

/** A canvas got its first 2D context. */
export function canvasMade(canvas: object): void {
  if (open === null) return;
  open.made++;
  open.unused++;
  waiting.set(canvas, open);
}

function used(canvas: unknown): void {
  if (typeof canvas !== "object" || canvas === null) return;
  const made = waiting.get(canvas);
  if (made === undefined) return;
  made.unused--;
  waiting.delete(canvas);
}

/** Wraps every method that takes a canvas's pixels: an upload and a `<Sprite>` go through them too. */
export function watchReads(skia: SkiaCanvas): void {
  if (!isVerbose()) return;
  const wrap = (proto: object, names: readonly string[], canvasOf: (self: object, arg: unknown) => unknown): void => {
    for (const name of names) {
      const method = Reflect.get(proto, name) as (...args: unknown[]) => unknown;
      Object.defineProperty(proto, name, {
        configurable: true, writable: true, enumerable: false,
        value: function (this: object, ...args: unknown[]): unknown {
          used(canvasOf(this, args[0]));
          return Reflect.apply(method, this, args);
        },
      });
    }
  };
  wrap(skia.Canvas.prototype, ["toBuffer", "toBufferSync", "toFile", "toFileSync", "toDataURL"], (canvas) => canvas);
  const context = skia.CanvasRenderingContext2D.prototype;
  wrap(context, ["getImageData"], (ctx) => (ctx as { readonly canvas: unknown }).canvas);
  wrap(context, ["drawImage", "drawCanvas", "createPattern"], (_, source) => source);
}

/** The end of a run that draws: the frame with the most unused canvases, if one has `MIN_UNUSED`. */
export function reportUnused(): void {
  const wasteful = frames.filter((f) => f.unused >= MIN_UNUSED);
  frames = [];
  const worst = wasteful.reduce<Made | null>((a, b) => (a === null || b.unused > a.unused ? b : a), null);
  if (worst === null) return;
  const others = wasteful.length - 1;
  log_line(
    "Verbose",
    `oxtrope: warning: frame ${String(worst.frame)}: ${String(worst.unused)} of the ${String(worst.made)} canvases made in it were never ` +
      `uploaded or read in this run${others > 0 ? `, nor ${String(MIN_UNUSED)} or more in each of ${String(others)} other frame${others > 1 ? "s" : ""}` : ""}: keep canvases ` +
      "that components share in a module-level Map; useMemo keeps one for each component and loses it when a pass suspends",
  );
}
