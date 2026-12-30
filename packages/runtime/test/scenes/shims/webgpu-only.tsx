// Engine test scene for the three loader patches when only `three/webgpu` is imported:
// that build and `three` share the loader classes of `three.core.js`. Keep this file free of `three` imports.
import { FileLoader, ImageLoader, TextureLoader } from "three/webgpu";
import { register } from "#engine";
import { imagePixels, type BareImage } from "../../../src/node/images.ts";

export const log: unknown[] = [];

/** What a loader gave, or its error. */
const outcome = (what: string, p: Promise<unknown>): Promise<unknown> =>
  p.then((value) => ({ what, value }), (err: unknown) => ({ what, error: String(err) }));
const describe = (image: unknown): unknown => {
  const i = image as BareImage;
  return { width: i.width, height: i.height, pixel: [...imagePixels(i).slice(0, 4)] };
};

log.push(
  await outcome("texture", new TextureLoader().loadAsync("asset://tex/rgba.png").then((t) => describe(t.image))),
  await outcome("image", new ImageLoader().loadAsync("asset://tex/rgba.png").then(describe)),
  await outcome("file", new FileLoader().loadAsync("asset://data/notes.txt")),
);

const WebGpuOnly = () => null;

register([{ id: "WebGpuOnly", component: WebGpuOnly, width: 16, height: 16, fps: 30, durationInFrames: 1 }]);
