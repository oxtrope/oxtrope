// `BareImage` and image loading without GPU: a plain value of a decoded image whose pixels stay in the session's image
// table. Images always load and decode, also in the `NoGpu` dry run (no stub flag).
import type { NativeImageHandle } from "../../native/index.js";
import { usageError } from "../core/errors.ts";
import { callSite } from "./call-site.ts";
import { nativeInDrawImageEnd, nativeInDrawImageStart } from "./engine-timers.ts";
import { sceneUrl } from "./urls.ts";
import { releaseWhenCollected } from "./finalizers.ts";

/** The session methods images use (`RenderSession`). */
export interface ImageSession {
  decode_images(sources: (string | Uint8Array)[]): Promise<NativeImageHandle[]>;
  read_image_bytes(imageId: number, callSite: string): Uint8Array;
  release_image(imageId: number): void;
  forget_image(imageId: number): void;
  svg_image_size(relPath: string): number[] | null;
}

let installed: ImageSession | undefined;

const CONSTRUCT = Symbol("BareImage");

/**
 * A decoded image: `width`, `height`, `naturalWidth`, `naturalHeight`, `src`, `complete = true` and the
 * `NativeImageHandle`; no events, no `src` setter (frozen). `globalThis.HTMLImageElement` and `globalThis.Image` are
 * this class, only for `instanceof`; scenes get instances from the three loaders, and `new Image()` is `OX_USAGE`
 * naming them.
 */
export class BareImage {
  readonly width: number;
  readonly height: number;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  readonly src: string;
  readonly complete = true;
  /** The image in the session's table. */
  readonly handle: NativeImageHandle;

  constructor(token: typeof CONSTRUCT, src: string, handle: NativeImageHandle) {
    if (token !== CONSTRUCT) {
      throw usageError(
        "new Image(): Oxtrope has no <img> element to load; load the image with THREE.ImageLoader or " +
          "TextureLoader (loadAsync, or load with onLoad), which give a decoded image (Image = HTMLImageElement only " +
          "for instanceof)",
      );
    }
    this.src = src;
    this.handle = handle;
    this.width = this.naturalWidth = handle.width;
    this.height = this.naturalHeight = handle.height;
    Object.freeze(this);
  }
}

/** Host only (`installRuntime`): the session's image table. */
export function installImages(session: ImageSession): void {
  installed = session;
}

const session = (): ImageSession => {
  if (installed === undefined) throw usageError("an image load before the host set up the runtime");
  return installed;
};

/**
 * A copy of the RGBA8 pixels, lazily from the table (`read_image_bytes`): for `skia-canvas` `drawImage` and `pixelsOf`.
 * An ICC warning names the scene call site of the draw.
 */
export function imagePixels(image: BareImage): Uint8Array {
  const site = callSite();
  // A native call: inside a shim `drawImage` it is not that call's JS time (`--profile`'s engine timers).
  const paused = nativeInDrawImageStart();
  try {
    return session().read_image_bytes(image.handle.id, site);
  } finally {
    nativeInDrawImageEnd(paused);
  }
}

/**
 * The real size of the image at `url` (a `Sprite` cutout or `fit`), decoded as `loadImage` decodes it; the entry is its
 * own (the table does not share entries between loads), so its pixels are released at once (`release_image`: a file
 * entry keeps its metadata; a bytes entry is left to its finalizer). `null` when it does not load: the packet's own
 * check then refuses the file with the element path (`SourceSize.failed`). An SVG file has its intrinsic size
 * (`svg_image_size`), read without rasterizing it.
 */
export async function imageSize(url: string): Promise<{ width: number; height: number } | null> {
  const resolved = sceneUrl(url, "image");
  const [w, h] = (resolved.scheme === "asset" ? session().svg_image_size(resolved.rel) : null) ?? [];
  if (w !== undefined && h !== undefined) return { width: w, height: h };
  let image: BareImage;
  try {
    image = await loadImage(url);
  } catch {
    return null;
  }
  const { id, width, height } = image.handle;
  session().release_image(id);
  return { width, height };
}

/**
 * Loads `url` into a `BareImage`: `asset://` through the resolver and the decoder, `blob:` from the object URL
 * map, `data:` through the Fetch data: URL processor, all resolved by `sceneUrl`. Any other address is `OX_SCENE` (no
 * network).
 */
export async function loadImage(url: string): Promise<BareImage> {
  const s = session();
  const resolved = sceneUrl(url, "image");
  // A `data:` payload is a bytes source like a `blob:` one; the decoder picks the format by signature.
  const source = resolved.scheme === "asset" ? resolved.rel
    : resolved.scheme === "data" ? resolved.body
    : new Uint8Array(await resolved.blob.arrayBuffer());
  const [handle] = await s.decode_images([source]);
  if (handle === undefined) throw usageError(`image ${url}: the decoder returned nothing`);
  const image = new BareImage(CONSTRUCT, url, handle);
  // An entry from bytes (or an SVG image rasterized at load, which has no file either) cannot be decoded again, so
  // `release_image` (the Governor's) leaves it: it is removed through `forget_image` when its image is collected, in
  // the session that decoded it. `forget_image` leaves a path-backed entry, which is the Governor's.
  const { id } = handle;
  releaseWhenCollected(image, () => {
    s.forget_image(id);
  });
  return image;
}
