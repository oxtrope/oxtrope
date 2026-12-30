// The three.js loader patches (pinned to three r186): the runtime replaces `ImageLoader.prototype.load` and
// `FileLoader.prototype.load`, so `TextureLoader`, `GLTFLoader` and `HDRLoader` read through `AssetResolver` and the
// decoder with zero HTTP; `data:` URLs through the Fetch data: URL processor.
// `manager.itemStart`/`itemEnd`/`itemError`, `manager.resolveURL` and `THREE.Cache` are kept. Every load is a runtime
// promise under its URL. `ResourceRegistry` sits under both: an `asset://` file loads once per render, and
// `TextureLoader.prototype.load` is replaced too, so that the textures of one image file share one three.js
// `TextureSource` (one GPU upload, kept across shots while the registry holds the image). An HDRI is held decoded:
// `DataTextureLoader.prototype.load` parses an `asset://` `.hdr`/`.exr` file once and gives each load its own
// `DataTexture` over one `TextureSource`, and `PMREMGenerator.prototype.fromEquirectangular` builds the PMREM of such a
// source once and hands the same, pinned target to every texture over it.
import type * as Three from "three";
import { usageError } from "../core/errors.ts";
import { track } from "../core/readiness.ts";
import { reportFatal } from "./stages.ts";
import { imageFormBytes } from "./canvas.ts";
import { loadImage, type BareImage } from "./images.ts";
import { assetCategory, assetKey, assetRegistry, keyIdOf, type AssetKey, type ResourceRegistry } from "./registry.ts";
import { sceneUrl } from "./urls.ts";

/** The session methods files use (`RenderSession.read_asset`, `resolve_asset`). */
export interface FileSession {
  read_asset(relPath: string): Promise<Uint8Array>;
  resolve_asset(relPath: string): string;
}

/**
 * The registry key of `url`: only an `asset://` address of a regular file has one. Any address the readers refuse, or a
 * file `assetKey` cannot key, gets `null`, and the load goes on without the registry, and the reader reports it.
 */
function keyOf(session: FileSession, url: string): AssetKey | null {
  if (!/^asset:/i.test(url)) return null;
  try {
    const resolved = sceneUrl(url, "file");
    return resolved.scheme === "asset" ? assetKey(session.resolve_asset(resolved.rel)) : null;
  } catch {
    return null;
  }
}

type OnLoad<T> = ((data: T) => void) | undefined;
type OnError = ((err: unknown) => void) | undefined;
interface Callbacks {
  readonly onLoad: OnLoad<unknown>;
  readonly onProgress: unknown;
  readonly onError: OnError;
  /** A load of the same file under another URL: its own URL, manager events and `THREE.Cache` entry. */
  readonly alias?: { readonly url: string; readonly manager: Three.LoadingManager };
}

/**
 * The bytes of `url`, resolved by `sceneUrl` as `fetch` does: `asset://` through `read_asset`, `blob:` from the map,
 * `data:` the processor's body (only a processor failure refuses).
 */
async function readBytes(session: FileSession, url: string): Promise<Uint8Array> {
  const resolved = sceneUrl(url, "file");
  if (resolved.scheme === "asset") return session.read_asset(resolved.rel);
  if (resolved.scheme === "data") return resolved.body;
  return new Uint8Array(await resolved.blob.arrayBuffer());
}

/**
 * A load's whole chain is a runtime promise under its URL. An exception from a callback (`onLoad` throwing) is a scene
 * error: the driver fails the render with it (exit code 1).
 */
function trackLoad(url: string, done: Promise<void>): void {
  void track(url, done).catch(reportFatal);
}

/** A `THREE.Cache` hit: the callback a turn later, as three does, still tracked under the URL. */
function fromCache<T>(url: string, manager: Three.LoadingManager, onLoad: OnLoad<T>, cached: T): void {
  manager.itemStart(url);
  trackLoad(url, new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => {
    try {
      onLoad?.(cached);
    } finally {
      manager.itemEnd(url);
    }
  }));
}

const arrayBufferOf = (bytes: Uint8Array): ArrayBuffer =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : bytes.slice().buffer;

/**
 * `FileLoader`'s response types, as its `fetch` branch converts them. `shared` bytes (the registry's) are copied for an
 * `ArrayBuffer`, so a caller writing into its buffer does not change the next caller's.
 */
function convert(bytes: Uint8Array, responseType: string, mimeType: string, shared = false): unknown {
  switch (responseType) {
    case "arraybuffer":
      return shared ? bytes.slice().buffer : arrayBufferOf(bytes);
    case "blob":
      return new Blob([arrayBufferOf(bytes)], { type: mimeType });
    case "document":
      throw usageError("FileLoader: responseType \"document\" needs a DOMParser, which the engine does not have");
    case "json":
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    default: {
      const label = /charset="?([^;"\s]*)"?/i.exec(mimeType)?.[1]?.toLowerCase();
      return new TextDecoder(label).decode(bytes);
    }
  }
}

/**
 * three r186's texture cache key (`WebGLTextures.getTextureCacheKey`): the textures of one source with the same key
 * share one upload.
 */
const uploadKey = (t: Three.Texture): string => [
  t.wrapS, t.wrapT, (t as { wrapR?: number }).wrapR ?? 0, t.magFilter, t.minFilter, t.anisotropy, t.internalFormat,
  t.format, t.type, t.generateMipmaps, t.premultiplyAlpha, t.flipY, t.unpackAlignment, t.colorSpace,
].join();

/** The `Loader` members every loader has (three r186): not parse options. */
const LOADER_MEMBERS = new Set(["manager", "crossOrigin", "withCredentials", "path", "resourcePath", "requestHeader"]);
/** An id per loader class, for the parse key. */
const loaderClasses = new WeakMap<object, number>();
let nextLoaderClass = 1;

/**
 * What a `DataTextureLoader`'s `parse` depends on besides the bytes: its class and its own options (`HDRLoader.type`,
 * `EXRLoader.type` and `outputFormat`, a subclass's own fields), each a primitive. `null` when an option is not a
 * primitive (an object, an own `parse`): such a loader parses each load itself, as three does.
 */
function parseKey(loader: object, base: object): string | null {
  if (!plainOptions(loader, base)) return null;
  const cls = loader.constructor;
  let id = loaderClasses.get(cls);
  if (id === undefined) loaderClasses.set(cls, (id = nextLoaderClass++));
  const parts = [String(id)];
  for (const name of Object.keys(loader).sort()) {
    if (LOADER_MEMBERS.has(name)) continue;
    const v = (loader as Record<string, unknown>)[name];
    if (v !== null && typeof v === "object") return null;
    if (typeof v === "function" || typeof v === "symbol") return null;
    parts.push(`${name}=${typeof v}:${String(v)}`);
  }
  return parts.join("\0");
}

/** Prototypes checked by `plainOptions`. */
const plainPrototypes = new WeakMap<object, boolean>();

/**
 * Whether a loader's options are all in its own data fields: neither it nor a prototype below `base`
 * (`DataTextureLoader.prototype`) defines an accessor, which could read an option `parseKey` does not see.
 */
function plainOptions(loader: object, base: object): boolean {
  const noAccessor = (o: object): boolean =>
    Object.values(Object.getOwnPropertyDescriptors(o)).every((d) => d.get === undefined && d.set === undefined);
  if (!noAccessor(loader)) return false;
  for (let proto = Object.getPrototypeOf(loader) as object | null; proto !== null && proto !== base; proto = Object.getPrototypeOf(proto) as object | null) {
    let plain = plainPrototypes.get(proto);
    if (plain === undefined) plainPrototypes.set(proto, (plain = noAccessor(proto)));
    if (!plain) return false;
  }
  return true;
}

/** A decoded HDRI: what `parse` gave, the one source of its textures, its PMREMs. */
interface Hdri {
  readonly texData: Three.DataTextureLoaderTexData;
  readonly source: Three.TextureSource<unknown>;
  /**
   * By the texture's upload key and the source's version: three r186's PMREM of a texture is a function of its upload.
   * A PMREM of an older version stays: textures that drew it keep it (three's renderer never rebuilds a texture's
   * PMREM), until the entry is dropped.
   */
  readonly pmrems: Map<string, Three.WebGLRenderTarget>;
  /** Three's own `dispose` of each PMREM target (theirs is a no-op while pinned). */
  readonly disposers: (() => void)[];
}

/** A failed `parse`: three's `DataTextureLoader` gives it to `onError` (or logs it) without `manager.itemError`. */
class ParseFailure extends Error {
  constructor(cause: unknown) {
    super("parse", { cause });
  }
}

/** Bytes per texel of three r186's PMREM targets (`PMREMGenerator._allocateTargets`: RGBA half floats). */
const PMREM_TEXEL_BYTES = 8;

/** The decoded HDRI of each shared HDRI source (its PMREMs). */
const hdris = new WeakMap<object, Hdri>();

/** What `patchLoaders` needs of three: all in `three.core.js`, which `three` and `three/webgpu` share. */
export type ThreeLoaders = Pick<typeof Three,
  "Cache" | "DataTexture" | "DataTextureLoader" | "FileLoader" | "ImageLoader" | "Texture" | "TextureLoader" | "TextureSource">;

/**
 * Replaces `ImageLoader`, `FileLoader`, `TextureLoader` and `DataTextureLoader` `load` of the project's `three` (one
 * instance per process), over the render's `ResourceRegistry`.
 */
export function patchLoaders(three: ThreeLoaders, session: FileSession): void {
  const { Cache, DataTexture, DataTextureLoader, FileLoader, ImageLoader, Texture, TextureLoader, TextureSource } = three;
  const registry = (): ResourceRegistry | undefined => assetRegistry();

  /** Image decodes in flight by key (by URL without one): a second load of the same file shares the decode. */
  const decoding = new Map<string, Promise<BareImage>>();
  /** The one `TextureSource` of each image the registry loaded: its textures share the upload. */
  const sources = new WeakMap<BareImage, Three.TextureSource<BareImage>>();
  /** The shared sources: `.image` written on a texture over one gives that texture a fresh source. */
  const shared = new WeakSet<object>();
  /** The textures over each shared image, and the upload keys they have shown, with their mip factor. */
  const users = new WeakMap<object, { textures: Set<WeakRef<Three.Texture>>; keys: Map<string, number> }>();
  /** The shared images and HDRIs, weakly (for the shot-end read). */
  const images = new Set<WeakRef<object>>();
  /** Textures given out since the last frame's packet: their keys are read once that frame has drawn. */
  let fresh: [object, WeakRef<Three.Texture>][] = [];
  /** A texture given out over the shared `held` (an image or an HDRI): its upload keys are read after it draws. */
  const addUser = (held: object, texture: Three.Texture): void => {
    let u = users.get(held);
    if (u === undefined) users.set(held, (u = { textures: new Set(), keys: new Map() }));
    const ref = new WeakRef(texture);
    u.textures.add(ref);
    fresh.push([held, ref]);
  };

  const readKeys = (u: { keys: Map<string, number> }, t: Three.Texture): void => {
    u.keys.set(uploadKey(t), t.generateMipmaps ? 4 / 3 : 1);
  };
  /**
   * The upload keys the registry counts an entry's cost by: after each frame's packet those of the textures given out
   * since the last one (the scene has set their parameters and drawn them by then), at a shot end those of every live
   * texture, so a parameter changed later counts from the next shot end. A key read once stays counted: three keeps
   * that upload while the source lives, also after its texture is gone, i.e. until the entry is evicted and the scene
   * drops the source.
   */
  registry()?.onFrame((shotEnd) => {
    for (const [image, ref] of fresh) {
      const t = ref.deref();
      const u = users.get(image);
      if (t !== undefined && u !== undefined) readKeys(u, t);
    }
    fresh = [];
    if (!shotEnd) return;
    for (const held of images) {
      const image = held.deref();
      const u = image === undefined ? undefined : users.get(image);
      if (u === undefined) {
        images.delete(held);
        continue;
      }
      for (const ref of u.textures) {
        const t = ref.deref();
        if (t === undefined) u.textures.delete(ref);
        else readKeys(u, t);
      }
    }
  });

  /**
   * An image entry's bytes: what it pins on the GPU, the decoded RGBA size per upload key (three's texture cache key,
   * `uploadKey`) its textures have shown, ×4/3 for a key with mipmaps; the decoded size once before any texture over it
   * has drawn; plus the canvas forms made from it while they are held (`imageFormBytes`).
   */
  const imageCost = (image: BareImage) => (): number => {
    const base = image.width * image.height * 4;
    const forms = imageFormBytes(image);
    const keys = users.get(image)?.keys;
    if (keys === undefined || keys.size === 0) return base + forms;
    let bytes = forms;
    for (const factor of keys.values()) bytes += base * factor;
    return bytes;
  };

  // `Texture.image` over a shared source: writing it gives the texture a fresh `TextureSource` and leaves the shared
  // one, which later loads of the file get, as it is; elsewhere three's own accessor (`source.data`). On the prototype,
  // not on each loaded texture, so that a `clone()` (which shares its source, three's own rule) is covered.
  const imageAccessor = Object.getOwnPropertyDescriptor(Texture.prototype, "image");
  Object.defineProperty(Texture.prototype, "image", {
    configurable: true,
    enumerable: imageAccessor?.enumerable ?? false,
    get(this: Three.Texture): unknown {
      return this.source.data;
    },
    set(this: Three.Texture, value: unknown) {
      const data = value === undefined ? null : value;
      if (shared.has(this.source)) this.source = new TextureSource(data);
      else this.source.data = data;
    },
  });

  /**
   * `ImageLoader.load`: returns the `BareImage` only on a `THREE.Cache` hit, otherwise `undefined`; the image arrives
   * through `onLoad` or `loadAsync`. Returning an element at once would copy the `<img>` lifecycle, which a decoded
   * `BareImage` does not have. An `asset://` file comes from the registry once loaded (a hit calls back a turn later,
   * as a `THREE.Cache` hit does).
   */
  ImageLoader.prototype.load = function load(
    this: Three.ImageLoader, url: string, onLoad?: OnLoad<BareImage>, _onProgress?: unknown, onError?: OnError,
  ): BareImage {
    if ((this.path as string | undefined) !== undefined) url = this.path + url;
    url = this.manager.resolveURL(url);
    const manager = this.manager;
    const cached = Cache.get(`image:${url}`) as BareImage | undefined;
    if (cached !== undefined) {
      fromCache(url, manager, onLoad, cached);
      return cached;
    }
    const reg = registry();
    const key = reg === undefined ? null : keyOf(session, url);
    if (reg !== undefined && key !== null) {
      const hit = reg.request("texture", key.id) as BareImage | undefined;
      if (hit !== undefined) {
        fromCache(url, manager, (image: BareImage) => {
          Cache.add(`image:${url}`, image);
          onLoad?.(image);
        }, hit);
        return undefined as unknown as BareImage;
      }
    }
    manager.itemStart(url);
    const inFlight = key === null ? `url:${url}` : `key:${key.id}`;
    let pending = decoding.get(inFlight);
    if (pending === undefined) {
      pending = loadImage(url);
      if (reg !== undefined && key !== null) {
        pending = pending.then((image) => {
          const source = new TextureSource(image);
          sources.set(image, source);
          shared.add(source);
          images.add(new WeakRef(image));
          reg.put("texture", key.id, image, imageCost(image));
          return image;
        });
      }
      decoding.set(inFlight, pending);
      const forget = (): void => {
        decoding.delete(inFlight);
      };
      pending.then(forget, forget);
    } else if (reg !== undefined && key !== null) {
      reg.joined();
    }
    // `onLoad` throwing rejects `done` (a scene error); only a failed decode goes to `onError`.
    const done = pending.then((image) => {
      Cache.add(`image:${url}`, image);
      onLoad?.(image);
    }, (err: unknown) => {
      onError?.(err);
      manager.itemError(url);
    }).finally(() => {
      manager.itemEnd(url);
    });
    trackLoad(url, done);
    // The browser loader returns an <img> still loading; a BareImage exists only once decoded.
    return undefined as unknown as BareImage;
  };

  /**
   * `TextureLoader.load` as three r186 has it (a new `Texture` at once, its image through `ImageLoader`), except that
   * an image the registry loaded brings its one `TextureSource`: every texture of that file shares it, so three uploads
   * it once (per set of upload parameters, three's own texture cache key) and a later shot's texture draws the upload
   * an earlier shot made, with no decode from the file again. Each texture keeps its own parameters; a texture already
   * sharing an uploaded `TextureSource` is marked for use without asking for a new upload of the others.
   */
  type ImageLoad = Parameters<Three.ImageLoader["load"]>;
  TextureLoader.prototype.load = function load(
    this: Three.TextureLoader, url: string, onLoad?: OnLoad<Three.Texture>, onProgress?: unknown, onError?: OnError,
  ): Three.Texture {
    const texture = new Texture();
    const loader = new ImageLoader(this.manager);
    loader.setCrossOrigin(this.crossOrigin);
    loader.setPath(this.path);
    // The patched `ImageLoader` gives a `BareImage`, which three's types (with the DOM lib) call an `HTMLImageElement`:
    // the parameter is an `object`, which both accept.
    const loaded = (data: object): void => {
      const image = data as BareImage;
      const source = sources.get(image);
      if (source === undefined) {
        texture.image = image;
        texture.needsUpdate = true;
      } else {
        texture.source = source;
        if (source.version === 0) texture.needsUpdate = true;
        else texture.version++;
        addUser(image, texture);
      }
      onLoad?.(texture);
    };
    loader.load(url, loaded, onProgress as ImageLoad[2], onError);
    return texture;
  } as Three.TextureLoader["load"];

  /** HDRI decodes in flight by registry id: a second load of the same file and options shares the decode. */
  const decodingHdri = new Map<string, Promise<Hdri>>();
  /**
   * The bytes an HDRI entry pins: its decoded data once for the CPU copy and once per upload key its textures have
   * shown (×4/3 with mipmaps, read as for images), and each PMREM target built from it.
   */
  const hdriCost = (h: Hdri) => (): number => {
    const data = (h.source.data as { data?: { byteLength?: number } } | null)?.data;
    const base = data?.byteLength ?? 0;
    let bytes = base;
    for (const factor of users.get(h)?.keys.values() ?? []) bytes += base * factor;
    for (const rt of h.pmrems.values()) bytes += rt.width * rt.height * PMREM_TEXEL_BYTES;
    return bytes;
  };

  /**
   * `DataTextureLoader.load` as three r186 has it (a new `DataTexture` at once, the file's bytes, `parse`, the texture
   * data applied, `onLoad(texture, texData)`), except for an `asset://` `.hdr`/`.exr` file: the engine parses it once
   * per set of parse options (`parseKey`) and holds it, pinned; every load gets its own `DataTexture` (its own
   * parameters, as `_applyTexData` sets them) over the one `TextureSource`, so three uploads it once per upload key and
   * a later shot draws the first shot's upload. Other files, a loader with an accessor or an option that is not a
   * primitive and a `THREE.Cache` entry of the URL go through three's own `load` (its bytes through `FileLoader`).
   */
  type DataLoad = (this: Three.DataTextureLoader, ...args: Parameters<Three.DataTextureLoader["load"]>) => Three.DataTexture;
  const dataLoad = Object.getOwnPropertyDescriptor(DataTextureLoader.prototype, "load")?.value as DataLoad;
  DataTextureLoader.prototype.load = function load(
    this: Three.DataTextureLoader, url: string, onLoad?: (texture: Three.DataTexture, texData: Three.DataTextureLoaderTexData) => void,
    onProgress?: Parameters<Three.DataTextureLoader["load"]>[2], onError?: OnError,
  ): Three.DataTexture {
    let full = url;
    if ((this.path as string | undefined) !== undefined) full = this.path + full;
    full = this.manager.resolveURL(full);
    const reg = registry();
    const key = reg === undefined ? null : keyOf(session, full);
    const options = parseKey(this, DataTextureLoader.prototype);
    if (reg === undefined || key === null || options === null || assetCategory(key.path) !== "hdri" || Cache.get(`file:${full}`) !== undefined)
      return dataLoad.call(this, url, onLoad, onProgress, onError);
    const manager = this.manager;
    const id = `${keyIdOf(key, "hdri")}\0${options}`;
    const texture = new DataTexture();
    manager.itemStart(full);
    const hit = reg.request("hdri", id) as Hdri | undefined;
    let pending: Promise<Hdri>;
    if (hit !== undefined) {
      // A turn later, as a load.
      pending = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => hit);
    } else {
      const inFlight = decodingHdri.get(id);
      if (inFlight !== undefined) {
        reg.joined();
        pending = inFlight;
      } else {
        pending = readBytes(session, full).then((bytes) => {
          let texData: Three.DataTextureLoaderTexData;
          try {
            texData = this.parse(arrayBufferOf(bytes));
          } catch (err) {
            throw new ParseFailure(err);
          }
          const image = texData.image ?? { data: texData.data ?? null, width: texData.width ?? 1, height: texData.height ?? 1 };
          const h: Hdri = { texData, source: new TextureSource(image), pmrems: new Map(), disposers: [] };
          shared.add(h.source);
          hdris.set(h.source, h);
          images.add(new WeakRef(h));
          // An older mtime of the file (an edit in a long-lived process) leaves, its PMREMs disposed.
          reg.put("hdri", id, h, hdriCost(h), {
            file: { path: key.path, mtimeNs: key.mtimeNs },
            release: () => {
              for (const dispose of h.disposers) dispose();
            },
          });
          return h;
        });
        decodingHdri.set(id, pending);
        const forget = (): void => {
          decodingHdri.delete(id);
        };
        pending.then(forget, forget);
      }
    }
    // `onLoad` throwing rejects `done` (a scene error); a failed read goes to `onError` and `itemError`, a failed parse
    // to `onError` only (three's own split).
    const done = pending.then((h) => {
      (this as unknown as { _applyTexData(t: Three.DataTexture, d: Three.DataTextureLoaderTexData): void })._applyTexData(texture, h.texData);
      // The parameters are this texture's; its data is the shared source, uploaded by the first texture that draws.
      texture.source = h.source as Three.DataTexture["source"];
      if (h.source.version === 0) h.source.needsUpdate = true;
      addUser(h, texture);
      onLoad?.(texture, { ...h.texData });
    }, (err: unknown) => {
      if (err instanceof ParseFailure) {
        if (onError !== undefined) onError(err.cause);
        else console.error(err.cause);
        return;
      }
      onError?.(err);
      manager.itemError(full);
    }).finally(() => {
      manager.itemEnd(full);
    });
    trackLoad(full, done);
    return texture;
  };

  /**
   * File loads in flight: duplicates wait for the first, as in `FileLoader`; by URL, or for a keyed file by
   * `category\0id`, so a second URL of the same file waits for the same read.
   */
  const loading = new Map<string, Callbacks[]>();
  /** The URL that started each load in flight. */
  const flightUrls = new Map<string, string>();

  FileLoader.prototype.load = function load(
    this: Three.FileLoader, url: string | undefined, onLoad?: OnLoad<unknown>, onProgress?: unknown, onError?: OnError,
  ): void {
    url ??= "";
    if ((this.path as string | undefined) !== undefined) url = this.path + url;
    url = this.manager.resolveURL(url);
    const manager = this.manager;
    const key = url;
    const cached = Cache.get(`file:${key}`) as unknown;
    if (cached !== undefined) {
      fromCache(key, manager, onLoad, cached);
      return;
    }
    const responseType = this.responseType as string | undefined ?? "";
    const mimeType = this.mimeType as string | undefined ?? "";
    const reg = registry();
    const asset = reg === undefined ? null : keyOf(session, url);
    // Every file `FileLoader` reads is held as a model's bytes, an HDRI's too: the "hdri" category holds the decoded
    // texture, made by the `DataTextureLoader` patch above.
    const category = "model";
    const id = asset === null ? "" : keyIdOf(asset, category);
    const keyed = reg !== undefined && asset !== null;
    if (keyed) {
      const hit = reg.request(category, id) as Uint8Array | undefined;
      if (hit !== undefined) {
        // As a load: the conversion's failure goes to `onError`, an exception from `onLoad` is a scene error.
        manager.itemStart(key);
        trackLoad(key, new Promise<void>((resolve) => setTimeout(resolve, 0))
          .then(() => convert(hit, responseType, mimeType, true))
          .then((data) => {
            Cache.add(`file:${key}`, data);
            onLoad?.(data);
          }, (err: unknown) => {
            onError?.(err);
            manager.itemError(key);
          })
          .finally(() => {
            manager.itemEnd(key);
          }));
        return;
      }
    }
    const flight = keyed ? `${category}\0${id}` : `url:${url}`;
    const waiting = loading.get(flight);
    if (waiting !== undefined) {
      if (keyed) reg.joined();
      // The same URL waits as in three (no events of its own); another URL of the file is a load of its own.
      if (flightUrls.get(flight) === url) {
        waiting.push({ onLoad, onProgress, onError });
      } else {
        waiting.push({ onLoad, onProgress, onError, alias: { url, manager } });
        manager.itemStart(url);
      }
      return;
    }
    loading.set(flight, [{ onLoad, onProgress, onError }]);
    flightUrls.set(flight, url);
    const settleAliases = (callbacks: readonly Callbacks[], ok: boolean, data?: unknown): void => {
      for (const c of callbacks) {
        if (c.alias === undefined) continue;
        if (ok) Cache.add(`file:${c.alias.url}`, data);
        else c.alias.manager.itemError(c.alias.url);
        c.alias.manager.itemEnd(c.alias.url);
      }
    };
    const done = readBytes(session, key)
      .then((bytes) => {
        if (!keyed) return convert(bytes, responseType, mimeType);
        reg.put(category, id, bytes, bytes.byteLength);
        return convert(bytes, responseType, mimeType, true);
      })
      .then((data) => {
        Cache.add(`file:${key}`, data);
        const callbacks = loading.get(flight) ?? [];
        loading.delete(flight);
        flightUrls.delete(flight);
        settleAliases(callbacks, true, data);
        for (const c of callbacks) c.onLoad?.(data);
      })
      .catch((err: unknown) => {
        const callbacks = loading.get(flight);
        if (callbacks === undefined) {
          // As three's FileLoader: the entry is gone, so `onLoad` already ran and threw.
          manager.itemError(key);
          throw err;
        }
        loading.delete(flight);
        flightUrls.delete(flight);
        settleAliases(callbacks, false);
        for (const c of callbacks) c.onError?.(err);
        manager.itemError(key);
      })
      .finally(() => {
        manager.itemEnd(key);
      });
    trackLoad(key, done);
    manager.itemStart(key);
  };
}

type FromEquirect = (this: Three.PMREMGenerator, texture: Three.Texture, renderTarget: Three.WebGLRenderTarget | null) => Three.WebGLRenderTarget;

/**
 * `PMREMGenerator.fromEquirectangular` of a texture over a shared HDRI source, with no target of the caller's: built
 * once per upload key and source version and pinned, the same target for every texture over the source and every
 * generator (three's renderer keys its PMREMs by texture, so without this each load would build its own). The target's
 * `dispose()` does nothing: it is the engine's for the render. Anything else is three's own. Once per class, whatever
 * the session: `hdris` holds what the loaders of each made.
 */
export function patchPmrem(PMREMGenerator: typeof Three.PMREMGenerator): void {
  const fromEquirectangular = Object.getOwnPropertyDescriptor(PMREMGenerator.prototype, "fromEquirectangular")?.value as FromEquirect;
  PMREMGenerator.prototype.fromEquirectangular = function fromEquirect(
    this: Three.PMREMGenerator, texture: Three.Texture, renderTarget: Three.WebGLRenderTarget | null = null,
  ): Three.WebGLRenderTarget {
    const h = renderTarget === null ? hdris.get(texture.source) : undefined;
    if (h === undefined) return fromEquirectangular.call(this, texture, renderTarget);
    const k = `${uploadKey(texture)}\0${String(h.source.version)}`;
    let rt = h.pmrems.get(k);
    if (rt === undefined) {
      const built = fromEquirectangular.call(this, texture, null);
      const dispose = built.dispose.bind(built);
      built.dispose = () => undefined;
      h.disposers.push(dispose);
      h.pmrems.set(k, built);
      rt = built;
    }
    return rt;
  };
}
