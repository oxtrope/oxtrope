// `installRuntime`: the only binding of the session to the runtime API, before the loader hooks and the entry. Without
// React (one `react`, loaded after the hooks). The three loader patches need the project's `three`, which only a scene
// with 3D loads: the driver arms them after the hooks and before the entry (`armLoaders`), and they apply when `three`
// is loaded.
import { createRequire } from "node:module";
import { totalmem } from "node:os";
import { join } from "node:path";
import type { RenderSession } from "../../native/index.js";
import { setRenderEnv, type RenderEnv } from "../core/env.ts";
import { setEmitSink, setOutputSink, type EmitSink, type OutputSink } from "../core/outputs.ts";
import type { StoreEntry } from "./config.ts";
import { installCanvas, releaseImageForms } from "./canvas.ts";
import { openFontRegistry } from "./fonts.ts";
import { installGlobals } from "./globals.ts";
import { installImages, type BareImage } from "./images.ts";
import { THREE_LOAD_HOOK } from "./loader.ts";
import { patchLoaders, patchPmrem, type ThreeLoaders } from "./loaders.ts";
import { installRandom } from "./random.ts";
import { installAssetRegistry, type AssetCategory } from "./registry.ts";
import { installStores } from "./store.ts";

export interface ShimOptions {
  /** Where `emit` lines go; without one `emit` is a usage error. */
  readonly emit?: EmitSink;
  /** The `writeOutput` writer (./outputs.ts); without one `writeOutput` is a usage error. */
  readonly output?: OutputSink;
}

/**
 * What the `ResourceRegistry` does with an entry it evicts: an image's CPU pixels are released (`release_image`), and
 * its premultiplied canvas, pattern image and kept reductions go with them.
 */
export const assetEvicted = (session: Pick<RenderSession, "release_image">) => (category: AssetCategory, value: unknown): void => {
  if (category !== "texture") return;
  session.release_image((value as BareImage).handle.id);
  releaseImageForms(value as BareImage);
};

/**
 * Sets `renderEnv()`, the `emit` sink and the `writeOutput` writer, installs the session's stores with each store's `version`
 * (`codeDigest`), the image table, the browser globals, `Math.random` seeded with the run seed (./random.ts) and Canvas
 * 2D through `skia-canvas`, opens the font registry (`registerFont` until the driver's font wait) and makes the
 * render's `ResourceRegistry` on `hw.memsize` (an evicted image's CPU pixels are released). `env: null` is no run
 * (`compositions`): `renderEnv()` stays a usage error.
 */
export function installRuntime(
  session: RenderSession, env: RenderEnv | null, stores: readonly StoreEntry[], shims: ShimOptions,
): void {
  if (env !== null) setRenderEnv(env);
  setEmitSink(shims.emit);
  setOutputSink(shims.output);
  installStores(session, new Map(stores.map((s) => [s.name, s.version])));
  installImages(session);
  installAssetRegistry(totalmem(), assetEvicted(session));
  installGlobals(session);
  installRandom();
  installCanvas();
  openFontRegistry(session);
}

let loadedThreeLoaders: ThreeLoaders | null = null;

/** Clears the lazy `three` load hook after a session ends so no finished session is retained. */
export function disarmLoaders(): void {
  Reflect.deleteProperty(globalThis, THREE_LOAD_HOOK);
}

/**
 * After `registerLoader`, before the entry: arms lazy patching of `ImageLoader`/`FileLoader`/`TextureLoader`/
 * `DataTextureLoader`/`PMREMGenerator` on the project's `three` (one instance per process; through `three` or
 * `three/webgpu`) so 2D-only renders never load `three`. Returns a lazy getter for `StageHost`; `null` when the project
 * has no `three`.
 */
export function armLoaders(session: RenderSession, projectDir: string): () => typeof import("three") | null {
  if (loadedThreeLoaders !== null) {
    patchLoaders(loadedThreeLoaders, session);
  }
  (globalThis as Record<symbol, unknown>)[THREE_LOAD_HOOK] = (parts: ThreeLoaders | Pick<typeof import("three"), "PMREMGenerator">): void => {
    if ("PMREMGenerator" in parts) {
      patchPmrem(parts.PMREMGenerator);
      return;
    }
    loadedThreeLoaders = parts;
    patchLoaders(parts, session);
  };
  let resolved: typeof import("three") | null | undefined;
  return () => {
    if (resolved !== undefined) return resolved;
    try {
      resolved = createRequire(join(projectDir, "package.json"))("three") as typeof import("three");
      return resolved;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      if ((code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") && String(err).includes("'three'")) {
        resolved = null;
        return null;
      }
      throw err;
    }
  };
}
