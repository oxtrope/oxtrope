// Canvas handles of the native backend: once per canvas object (`WeakMap` canvas → id) the backend uploads its RGBA
// pixels (`upload_canvas_rgba`; in the `NoGpu` dry run its size only) and the layer refers to the handle. A canvas
// passed to `Sprite` is not modified afterwards: new content is a new canvas object. A canvas whose size changed since
// its upload (a resize clears it) shows that it was modified and is a scene error. After every packet the host releases
// the handles that packet does not use: such a canvas, drawn again later, is uploaded again under a new handle.
import { sceneError } from "./errors.ts";
import type { CanvasSource } from "./model.ts";

/** Uploads a canvas's RGBA8 pixels under `id` (`upload_canvas_rgba`). */
export type UploadCanvas = (id: number, width: number, height: number, rgba: Uint8Array) => void;

export interface CanvasHandles {
  /** The handle of `canvas`, uploading it on its first use (or its first use after its handle was released). */
  handleOf(canvas: CanvasSource, path: string): number;
  /** A new packet begins: the handles `handleOf` gives from here on are the packet's own. */
  startPacket(): void;
  /**
   * Called after every packet: every live handle the current packet (since the last `startPacket`) did not use is
   * forgotten and given to `release` (`release_canvas`). Returns how many.
   */
  releaseUnused(release: (id: number) => void): number;
}

export interface CanvasHandleOptions {
  /**
   * `false` (the `NoGpu` dry run): `upload` gets the canvas's size and an empty `rgba`, and its pixels are never read.
   * Default `true`.
   */
  readonly pixels?: boolean;
  /**
   * Told each new handle with its canvas, so the host can release it once the canvas is collected (`release_canvas`
   * through the runtime's one `FinalizationRegistry`); it must not keep the canvas.
   */
  readonly onHandle?: (canvas: CanvasSource, id: number) => void;
  /**
   * Told the start and end of each canvas's pixel readback (`getImageData`), for the host's timers (the runtime's
   * `--profile` engine timers): `start` returns a stamp that `end` gets back.
   */
  readonly readSpan?: ReadSpan;
}

/** The host's timer of a canvas readback (`CanvasHandleOptions.readSpan`). */
export interface ReadSpan {
  start(): number;
  end(start: number): void;
}

/** The backend's canvas handles; `upload` `null` gives handles without any upload (tests of the lowering alone). */
export function canvasHandles(upload: UploadCanvas | null, options: CanvasHandleOptions = {}): CanvasHandles {
  const { pixels = true, onHandle, readSpan } = options;
  interface Entry { readonly id: number; readonly width: number; readonly height: number; released: boolean }
  const ids = new WeakMap<CanvasSource, Entry>();
  // The live handles by id, without their canvases (a canvas is never kept alive by its handle).
  const live = new Map<number, Entry>();
  let used = new Set<number>();
  let next = 1;
  return {
    startPacket() {
      used = new Set();
    },
    releaseUnused(release) {
      let n = 0;
      for (const [id, entry] of live) {
        if (used.has(id)) continue;
        entry.released = true;
        live.delete(id);
        release(id);
        n++;
      }
      return n;
    },
    handleOf(canvas, path) {
      const known = ids.get(canvas);
      if (known !== undefined && !known.released) {
        if (known.width !== canvas.width || known.height !== canvas.height)
          throw sceneError(
            `a canvas passed to <Sprite> changed size from ${String(known.width)}×${String(known.height)} to ` +
              `${String(canvas.width)}×${String(canvas.height)}; a Sprite canvas is immutable, draw new content into a new canvas, at ${path}`,
          );
        used.add(known.id);
        return known.id;
      }
      const { width, height } = canvas;
      if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0))
        throw sceneError(`a <Sprite> canvas of size ${String(width)}×${String(height)}, at ${path}`);
      const id = next++;
      if (upload !== null && !pixels) upload(id, width, height, new Uint8Array(0));
      else if (upload !== null) {
        const ctx = canvas.getContext("2d");
        if (ctx === null) throw sceneError(`a <Sprite> canvas without a 2d context, at ${path}`);
        const start = readSpan?.start() ?? -1;
        let rgba: Uint8Array;
        try {
          const data = ctx.getImageData(0, 0, width, height).data;
          rgba = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : Uint8Array.from(data);
        } finally {
          readSpan?.end(start);
        }
        upload(id, width, height, rgba);
      }
      const entry: Entry = { id, width, height, released: false };
      ids.set(canvas, entry);
      live.set(id, entry);
      used.add(id);
      onHandle?.(canvas, id);
      return id;
    },
  };
}
