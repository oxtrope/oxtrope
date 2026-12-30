// Loads `skia-canvas` with the vendored binary: the exact-pinned npm package's JS with the `.node` whose SHA-256
// scripts/skia-canvas.json pins, never the `@skia-canvas/darwin-arm64` package npm installs beside it. skia-canvas
// 4.0.2 (lib/classes/neon.js `loadNative`) loads `lib/skia.node` when present, else
// `require("@skia-canvas/darwin-arm64")`; a resolve hook active only while the package loads points both requests (any
// `.node` and the platform package asked for from the package's `lib/`) at the vendored file, so no other binary is
// ever opened.
import { realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { usageError } from "../core/errors.ts";
import { platformFile } from "./platform.ts";

export type SkiaCanvas = typeof import("skia-canvas");

/** The vendored binary's name: in native/ of a build, in `@oxtrope/runtime-darwin-arm64` of a release. */
export const SKIA_CANVAS_BINARY = "skia-canvas.darwin-arm64.node";
/** The request skia-canvas makes for its binary on darwin-arm64. */
const PLATFORM_PACKAGE = "@skia-canvas/darwin-arm64";

const require = createRequire(import.meta.url);

/** The vendored binary: native/ of this package's build (as `native/index.js` finds the addon), else the platform package. */
export const skiaCanvasBinary = (): string => platformFile(SKIA_CANVAS_BINARY, "the vendored skia-canvas binary");

let loaded: SkiaCanvas | undefined;
const onLoad: Array<(skia: SkiaCanvas) => void> = [];

/** Registers a hook run once when `skiaCanvas()` loads (or immediately if already loaded). */
export function onSkiaCanvasLoaded(fn: (skia: SkiaCanvas) => void): void {
  if (loaded !== undefined) {
    fn(loaded);
    return;
  }
  onLoad.push(fn);
}

/**
 * Loads the `skia-canvas` package whose CommonJS entry is `main` with `binary`: every binary request from the
 * package's `lib/` (its own `lib/skia.node`, left by `prebuild.mjs download` or a local build, and the npm
 * platform package) resolves to `binary`. Throws when the package made no such request.
 */
export function loadSkiaCanvas(main: string, binary: string): SkiaCanvas {
  // Modules are keyed by their real path: so is the parent of the package's requests.
  const libDir = pathToFileURL(dirname(realpathSync(main)) + "/").href;
  const url = pathToFileURL(binary).href;
  let redirected = false as boolean;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(libDir) === true && (specifier === PLATFORM_PACKAGE || specifier.endsWith(".node"))) {
        redirected = true;
        return { url, format: "addon", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  let skia: SkiaCanvas;
  try {
    skia = require(main) as SkiaCanvas;
  } finally {
    hooks.deregister();
  }
  if (!redirected) throw usageError(`skia-canvas in ${fileURLToPath(libDir)} asked for no binary; the vendored ${binary} is not loaded`);
  return skia;
}

/** `skia-canvas` with the vendored binary, loaded once per process. */
export function skiaCanvas(): SkiaCanvas {
  if (loaded === undefined) {
    loaded = loadSkiaCanvas(require.resolve("skia-canvas"), skiaCanvasBinary());
    const hooks = onLoad.splice(0);
    for (const fn of hooks) fn(loaded);
  }
  return loaded;
}
