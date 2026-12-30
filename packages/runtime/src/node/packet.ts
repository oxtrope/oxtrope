// The native 2D backend of a run: `@oxtrope/2d`'s `buildPacket` over the frame's 2D model (the tree the frontend gave
// the loop), the session's fonts (`measure_text`, and `resolve_font` for the clamped weight and the font warnings of
// `Text`), the canvas handles of `Sprite` and the real image sizes a `Sprite` cutout or `fit` needs. React-free; the
// driver loads this module after the loader hooks, so it shares `@oxtrope/2d` with the scenes.
import {
  buildPacket, canvasHandles, type Node2D, type Packet, type SourceSize, type StageFrameRef, type StageNode, type UploadCanvas,
} from "@oxtrope/2d";
import { track } from "../core/readiness.ts";
import { spriteReadback } from "./engine-timers.ts";
import { releaseWhenCollected } from "./finalizers.ts";
import { fontMetrics, measureRuns, measureSpaced, reportTextFont } from "./fonts.ts";
import { imageSize } from "./images.ts";
import { assetHref } from "./urls.ts";

/**
 * The packet builder of one run, over the frame's model and its image sizes: a `width` × `height` frame drawn at
 * `output` px (default the frame); `upload` takes a `Sprite` canvas's pixels once per canvas object
 * (`upload_canvas_rgba`); `null`: no upload (tests of the lowering alone). `pixels: false` (the `NoGpu` dry run):
 * `upload` gets each canvas's size with an empty `rgba` and no pixels are read. `release` (`release_canvas`) runs once
 * a canvas with a handle was collected, through the runtime's one `FinalizationRegistry`, or after every packet for the
 * handles that packet did not use (`releaseCanvases`).
 */
export function nativeBackend(
  width: number, height: number, upload: UploadCanvas | null, release?: (id: number) => void, pixels = true,
  output?: { readonly width: number; readonly height: number },
): PacketBuilder {
  const onHandle = release === undefined ? undefined : (canvas: object, id: number): void => {
    // The release closes over the id only, never the canvas (it would keep it alive).
    releaseWhenCollected(canvas, () => {
      release(id);
    });
  };
  // The `Sprite` readbacks in `--profile`'s engine timers.
  const canvases = canvasHandles(upload, { pixels, readSpan: spriteReadback, ...(onHandle === undefined ? {} : { onHandle }) });
  const options = {
    width, height, ...(output === undefined ? {} : { output }), measureText: measureSpaced, reportFont: reportTextFont, canvases,
    // `Text` with styled runs in several fonts: the rasterizer's layout of a line and its fonts.
    runEngine: { measureRuns, fontMetrics },
    // Image sources resolve as `fetch` and the loaders resolve them.
    assetHref,
  };
  const build = (
    nodes: readonly Node2D[], sourceSize: (src: string) => SourceSize | undefined, stageFrame?: (node: StageNode) => StageFrameRef | undefined,
  ): Packet => {
    canvases.startPacket();
    return buildPacket(nodes, options, sourceSize, stageFrame);
  };
  return Object.assign(build, {
    releaseCanvases: (): number => (release === undefined ? 0 : canvases.releaseUnused(release)),
  });
}

/** A run's packet builder: the frame's model, its image sizes and its stages' frames (`Stage3d` layers). */
export interface PacketBuilder {
  (nodes: readonly Node2D[], sourceSize: (src: string) => SourceSize | undefined, stageFrame?: (node: StageNode) => StageFrameRef | undefined): Packet;
  /**
   * After every packet: the canvas handles it did not use are released (`release`, i.e. `release_canvas`); such a
   * canvas drawn later is uploaded again. Returns how many.
   */
  releaseCanvases(): number;
}

/** The image sizes of a run: the promise for a `src` (a runtime promise under its address) and the size once known. */
export interface SourceSizeCache {
  /** One promise per `src`; a `Sprite` binding suspends on it with `use`. */
  get(src: string): Promise<SourceSize>;
  /** The size of `src` once its promise resolved; `undefined` before. */
  known(src: string): SourceSize | undefined;
}

let shared: SourceSizeCache | null = null;

/**
 * The image sizes of the run (one render per process): the real size of the image at `src` through the decoder,
 * resolved as `fetch` and the loaders resolve it, in every session (the `NoGpu` dry run included); only the size is
 * kept (`imageSize`). A file that does not load gives `failed`, so the packet refuses it with the element path as
 * without a size. The loop asks for the sizes a frame's model needs; the React frontend's `Sprite` binding reads the
 * same promises (`@oxtrope/runtime/frontend`).
 */
export function sourceSizes(): SourceSizeCache {
  if (shared !== null) return shared;
  const promises = new Map<string, Promise<SourceSize>>();
  const sizes = new Map<string, SourceSize>();
  shared = {
    get: (src) => {
      let size = promises.get(src);
      if (size === undefined) {
        size = track(src, imageSize(src).then((s): SourceSize => {
          const known: SourceSize = s ?? { width: 0, height: 0, failed: true };
          sizes.set(src, known);
          return known;
        }));
        promises.set(src, size);
      }
      return size;
    },
    known: (src) => sizes.get(src),
  };
  return shared;
}
