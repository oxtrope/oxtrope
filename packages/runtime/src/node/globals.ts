// Browser globals without GPU (`window`, `performance`, `requestAnimationFrame`, `Image`, `fetch` and others).
// Installed once per process by `installRuntime`, before the entry. Not here: `document`, `HTMLCanvasElement`,
// `ImageData`, `Path2D` (./canvas.ts) and fonts (./fonts.ts).
import { FileReader, ProgressEvent, makeFetch, type FetchSession } from "./blobs.ts";
import { cancelAnimationFrame, requestAnimationFrame } from "./animation-frames.ts";
import { createObjectURL, revokeObjectURL } from "./urls.ts";
import { BareImage } from "./images.ts";

/** `virtualNowMs` of the frame being made; 0 while the entry is evaluated. */
let virtualNowMs = 0;

/** Driver: the frame's `virtualNowMs = frameIndex / fps * 1000`, before its commit. */
export function setVirtualNow(ms: number): void {
  virtualNowMs = ms;
}

const define = (target: object, name: string, value: unknown): void => {
  Object.defineProperty(target, name, { value, writable: true, configurable: true, enumerable: false });
};

/** `matchMedia` that matches nothing and never changes. */
const matchMedia = (media: string) => ({
  matches: false,
  media,
  onchange: null,
  addListener: (): void => undefined,
  removeListener: (): void => undefined,
  addEventListener: (): void => undefined,
  removeEventListener: (): void => undefined,
  dispatchEvent: (): boolean => false,
});

/** `ResizeObserver` that never reports: the output size is fixed. */
class ResizeObserver {
  observe(): void {
    // no-op
  }
  unobserve(): void {
    // no-op
  }
  disconnect(): void {
    // no-op
  }
}

/**
 * `window = self = globalThis`, `devicePixelRatio = 1`, no-op `matchMedia`/`ResizeObserver`, `performance.now()` =
 * `virtualNowMs` (the global `Date` stays real), `requestAnimationFrame`/`cancelAnimationFrame` (a queue drained
 * inside the frame, ./animation-frames.ts), `HTMLImageElement` = `Image` = `BareImage` (its constructor is
 * `OX_USAGE`), `FileReader` per the File API with Oxtrope's own `ProgressEvent`,
 * `URL.createObjectURL`/`revokeObjectURL` over a `Map`, and `fetch` of `asset://`, `blob:` and `data:`
 * (./blobs.ts). `setTimeout`/`setInterval` stay Node's real timers, outside the frame. Not defined, on purpose:
 * `createImageBitmap`, `OffscreenCanvas`, `ImageBitmap` (three's probes are behind `typeof`) and `Worker`.
 */
export function installGlobals(session: FetchSession): void {
  const g = globalThis;
  define(g, "window", g);
  define(g, "self", g);
  define(g, "devicePixelRatio", 1);
  define(g, "matchMedia", matchMedia);
  define(g, "ResizeObserver", ResizeObserver);
  define(performance, "now", () => virtualNowMs);
  define(g, "requestAnimationFrame", requestAnimationFrame);
  define(g, "cancelAnimationFrame", cancelAnimationFrame);
  define(g, "HTMLImageElement", BareImage);
  define(g, "Image", BareImage);
  define(g, "FileReader", FileReader);
  define(g, "ProgressEvent", ProgressEvent);
  define(URL, "createObjectURL", createObjectURL);
  define(URL, "revokeObjectURL", revokeObjectURL);
  define(g, "fetch", makeFetch(session));
}
