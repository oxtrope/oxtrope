// `ResourceRegistry` (owner: the JS/GL thread): the shared in-process cache of what the engine loads, so that every
// asset loads once per render. It holds only what the engine's three.js loader patches load (./loaders.ts): the decoded
// images of `TextureLoader`/`ImageLoader` (category "texture", one three.js `TextureSource` per image so later
// textures share the GPU upload), the files `FileLoader` reads (category "model": `.glb`/`.gltf`/`.bin`/`.json`, any
// file; three parses each load of a model) and the HDRIs `DataTextureLoader` reads (`.hdr`/`.exr`, category "hdri": the
// decoded texture's source and its PMREMs, pinned outside the budget). A project's own caches stay behind its evictors.
// Keys are `(canonical_path, mtime_ns, size)` of `asset://` files (an HDRI's without the size, with the loader's parse
// options); `blob:` and `data:` sources have no key and are not cached.
//
// Budget: `clamp(0.08·RAM, 1, 8 GB)` (GB = GiB), split 40% textures, 60% models; an image costs what it pins on the
// GPU, per upload key (`loaders.ts`). Eviction: textures LRU once the shot that last requested them is detached (a
// request, not a draw, marks use), models LRU, HDRIs never (except an edited file's: an older mtime leaves when a newer
// one loads); an evicted entry only leaves the registry (a scene still holding the object keeps it working), and an
// evicted image's CPU pixels are released (`release_image`: a later use decodes it again from its file).
import { realpathSync, statSync } from "node:fs";
import { extname } from "node:path";

const GIB = 2 ** 30;

export type AssetCategory = "texture" | "model" | "hdri";

/** The share of the budget each category gets; HDRIs are outside the budget. */
export const ASSET_SHARES: Readonly<Record<"texture" | "model", number>> = Object.freeze({ texture: 0.4, model: 0.6 });

/** The budget of the CPU asset cache: `clamp(0.08·RAM, 1, 8 GB)`, GB = GiB, RAM = `hw.memsize`. */
export const assetCacheBytes = (ram: number): number => Math.min(8 * GIB, Math.max(GIB, 0.08 * ram));

/** A registry key: `(canonical_path, mtime_ns, size)`; `id` is the three joined. */
export interface AssetKey {
  readonly path: string;
  readonly mtimeNs: bigint;
  readonly size: number;
  readonly id: string;
}

/**
 * The key of the file at `path` (a path `AssetResolver` gave): its canonical path (links resolved), mtime in ns and
 * size. `null` for anything that is not a regular file (missing, a directory, a FIFO): the reader reports it as it does
 * without a registry, and nothing is cached.
 */
export function assetKey(path: string): AssetKey | null {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return null;
  }
  const st = statSync(real, { bigint: true, throwIfNoEntry: false });
  if (st?.isFile() !== true) return null;
  const size = Number(st.size);
  return { path: real, mtimeNs: st.mtimeNs, size, id: `${real}\0${String(st.mtimeNs)}\0${String(size)}` };
}

/** The registry id of `key` in `category`: an HDRI's key is `(canonical_path, mtime_ns)`, the others add the size. */
export const keyIdOf = (key: AssetKey, category: AssetCategory): string =>
  category === "hdri" ? `${key.path}\0${String(key.mtimeNs)}` : key.id;

/** Whether `DataTextureLoader` holds a file decoded: an HDRI by its extension; any other file a model. */
export const assetCategory = (path: string): "model" | "hdri" =>
  [".hdr", ".exr"].includes(extname(path).toLowerCase()) ? "hdri" : "model";

interface Entry {
  readonly category: AssetCategory;
  readonly value: unknown;
  /** Its bytes now (an image's grow with each upload key its textures add, `loaders.ts`). */
  readonly cost: () => number;
  /** The frame (counted by `frameDone`) that last used it. */
  tick: number;
  /** The file it was loaded from (an HDRI's): a later mtime of the same path replaces it. */
  readonly file?: { readonly path: string; readonly mtimeNs: bigint } | undefined;
  /** Called when it leaves the registry, before `evicted`. */
  readonly release?: (() => void) | undefined;
}

/** What `put` may add to an entry. */
export interface PutOptions {
  /**
   * The file of an HDRI: the HDRI entries of the same path with an older mtime (the file edited during a long-lived
   * process) leave the registry, though HDRIs are otherwise pinned.
   */
  readonly file?: { readonly path: string; readonly mtimeNs: bigint };
  /** Called when the entry leaves the registry (an HDRI's PMREM targets disposed). */
  readonly release?: () => void;
}

/** Requests, hits and first loads of a span of frames. */
interface Counts {
  requests: number;
  hits: number;
  firstLoads: number;
}

const zero = (): Counts => ({ requests: 0, hits: 0, firstLoads: 0 });

/** What the registry counted in a render. */
export interface AssetStats {
  /** Requests for a keyed asset. */
  readonly requests: number;
  /** Requests served without a load of their own: from an entry or by a load already in flight. */
  readonly hits: number;
  /** Loads (a read or a decode of a file). */
  readonly loads: number;
  /** Distinct keys loaded. */
  readonly assets: number;
  /** Loads of a key loaded before in this render (evicted, then asked for again). */
  readonly reloads: number;
  /**
   * From the frame that began the 2nd shot; `firstLoads` are the loads of keys no earlier frame loaded (an asset new to
   * a later shot, not a cache failure).
   */
  readonly afterFirstShot: Readonly<Counts>;
  /**
   * Bytes held per category: for an image the decoded RGBA size per upload key of its textures (×4/3 with mipmaps;
   * the size once before any texture uses it), for a file its size, for an HDRI its decoded data and each PMREM built from it.
   */
  readonly held: Readonly<Record<AssetCategory, number>>;
}

/** The registry of a render. */
export class ResourceRegistry {
  readonly #shares: { readonly texture: number; readonly model: number };
  readonly #evicted: (category: AssetCategory, value: unknown) => void;
  /** In recency order: a used entry moves to the end, so the first ones are the least recently used. */
  readonly #entries = new Map<string, Entry>();
  /** The key each category used last, which `#trim` keeps. */
  readonly #last: Partial<Record<AssetCategory, string>> = {};
  readonly #loaded = new Set<string>();
  #tick = 0;
  /** The first frame of the shot being drawn. */
  #shotStart = 0;
  #requests = 0;
  #hits = 0;
  #loads = 0;
  #reloads = 0;
  /** Counts of the frame being settled and of the frame before it; `#after` from the first shot end on. */
  #frame = zero();
  #lastFrame = zero();
  #after: Counts | null = null;
  readonly #onFrame: ((shotEnd: boolean) => void)[] = [];

  /** The counts a request or a load adds to: the frame's, and from the first shot end on the "after" ones. */
  #spans(): Counts[] {
    return this.#after === null ? [this.#frame] : [this.#frame, this.#after];
  }

  /** `budget` bytes; `evicted` is called for each entry that leaves. */
  constructor(budget: number, evicted: (category: AssetCategory, value: unknown) => void = () => undefined) {
    this.#shares = { texture: ASSET_SHARES.texture * budget, model: ASSET_SHARES.model * budget };
    this.#evicted = evicted;
  }

  /** The byte budget of each category. */
  get shares(): { readonly texture: number; readonly model: number } {
    return this.#shares;
  }

  #count(hit: boolean): void {
    for (const c of this.#spans()) {
      c.requests++;
      if (hit) c.hits++;
    }
    this.#requests++;
    if (hit) this.#hits++;
  }

  /** A request for `id` (a key's id, `keyIdOf`): the value on a hit (marked as used now), otherwise `undefined` (a load or a join follows). */
  request(category: AssetCategory, id: string): unknown {
    // One file read by two loaders (a PNG through `FileLoader` and `TextureLoader`) is an entry in each category.
    const key = `${category}\0${id}`;
    const e = this.#entries.get(key);
    if (e === undefined) {
      this.#count(false);
      return undefined;
    }
    e.tick = this.#tick;
    this.#entries.delete(key);
    this.#entries.set(key, e);
    this.#last[category] = key;
    this.#count(true);
    return e.value;
  }

  /** The request that missed joined a load already in flight: served without a load of its own, a hit. */
  joined(): void {
    this.#hits++;
    for (const c of this.#spans()) c.hits++;
  }

  /**
   * A load of `id` finished: the entry, `cost` bytes (a number, or a function read at each trim and in `stats`); then
   * the category is trimmed to its share.
   */
  put(category: AssetCategory, id: string, value: unknown, cost: number | (() => number), options: PutOptions = {}): void {
    const key = `${category}\0${id}`;
    const file = options.file;
    if (file !== undefined) {
      for (const [k, e] of [...this.#entries]) {
        if (e.category !== category || e.file?.path !== file.path || e.file.mtimeNs >= file.mtimeNs) continue;
        this.#remove(k);
        this.#evicted(category, e.value);
      }
    }
    this.#loads++;
    if (this.#loaded.has(key)) this.#reloads++;
    else for (const c of this.#spans()) c.firstLoads++;
    this.#loaded.add(key);
    const old = this.#entries.get(key);
    if (old !== undefined) this.#remove(key);
    this.#entries.set(key, {
      category, value, cost: typeof cost === "number" ? () => cost : cost, tick: this.#tick, file, release: options.release,
    });
    this.#last[category] = key;
    this.#trim(category);
  }

  /** `fn` runs after each frame's packet (`false`) and at each shot end (`true`), before the trim (`loaders.ts` costs). */
  onFrame(fn: (shotEnd: boolean) => void): void {
    this.#onFrame.push(fn);
  }

  /** After each frame's packet: the requests from here on belong to the next frame. */
  frameDone(): void {
    for (const fn of this.#onFrame) fn(false);
    this.#tick++;
    this.#lastFrame = this.#frame;
    this.#frame = zero();
  }

  /**
   * At a shot end (after the packet of the frame in which a stage left the tree): that frame began the next shot, so
   * what only earlier frames used is detached and textures may leave.
   */
  shotEnd(): void {
    for (const fn of this.#onFrame) fn(true);
    this.#shotStart = this.#tick - 1;
    const [l, f] = [this.#lastFrame, this.#frame];
    this.#after ??= { requests: l.requests + f.requests, hits: l.hits + f.hits, firstLoads: l.firstLoads + f.firstLoads };
    this.#trim("texture");
    this.#trim("model");
  }

  #remove(key: string): void {
    const e = this.#entries.get(key);
    this.#entries.delete(key);
    e?.release?.();
  }

  #held(): Record<AssetCategory, number> {
    const held = { texture: 0, model: 0, hdri: 0 };
    for (const e of this.#entries.values()) held[e.category] += e.cost();
    return held;
  }

  /**
   * LRU down to the category's share: textures only once detached; never the entry used last (a lone entry over the
   * share stays until another takes its place). HDRIs are pinned.
   */
  #trim(category: AssetCategory): void {
    if (category === "hdri") return;
    const share = this.#shares[category];
    const entries = [...this.#entries].filter(([, e]) => e.category === category).map(([k, e]) => [k, e, e.cost()] as const);
    let held = entries.reduce((sum, [, , c]) => sum + c, 0);
    if (held <= share) return;
    for (const [key, e, cost] of entries) {
      if (held <= share) break;
      if (key === this.#last[category]) continue;
      if (category === "texture" && e.tick >= this.#shotStart) continue;
      this.#remove(key);
      held -= cost;
      this.#evicted(category, e.value);
    }
  }

  stats(): AssetStats {
    return {
      requests: this.#requests, hits: this.#hits, loads: this.#loads, assets: this.#loaded.size, reloads: this.#reloads,
      afterFirstShot: this.#after === null ? zero() : { ...this.#after },
      held: this.#held(),
    };
  }
}

const bytes = (n: number): string => String(Math.round(n));

/** The verbose line at the end of a render, sizes in bytes. */
export function assetSummary(r: ResourceRegistry): string {
  const s = r.stats();
  const after = s.afterFirstShot;
  const pct = after.requests === 0 ? "no requests" : `${(100 * after.hits / after.requests).toFixed(1)}%`;
  return `oxtrope: asset cache: ${String(s.requests)} requests, ${String(s.hits)} hits, ${String(s.loads)} loads of ` +
    `${String(s.assets)} assets, ${String(s.reloads)} reloads; after the 1st shot ${String(after.requests)} requests, ` +
    `${String(after.hits)} hits (${pct}), ${String(after.firstLoads)} first loads; held: textures ` +
    `${bytes(s.held.texture)} of ${bytes(r.shares.texture)} B, models ${bytes(s.held.model)} of ${bytes(r.shares.model)} B, ` +
    `HDRIs ${bytes(s.held.hdri)} B pinned`;
}

let installed: ResourceRegistry | undefined;

/** Host only (`installRuntime`): the registry of this process's render, on `ram` bytes (`hw.memsize`). */
export function installAssetRegistry(ram: number, evicted: (category: AssetCategory, value: unknown) => void): ResourceRegistry {
  installed = new ResourceRegistry(assetCacheBytes(ram), evicted);
  return installed;
}

/** The installed registry; `undefined` before `installRuntime`. */
export const assetRegistry = (): ResourceRegistry | undefined => installed;
