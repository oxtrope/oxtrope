// `store(name)`: named file stores through the session's `store_*` methods (natively `mmap`). The host installs the
// session and each store's `version` (`codeDigest` from the config loader).
import { sceneError, usageError } from "../core/errors.ts";
import { track } from "../core/readiness.ts";

/**
 * A folder of files a project keeps between runs, for what is slow to compute. A key names one file: not empty, without
 * `/`, and not starting with a dot.
 */
export interface Store {
  /**
   * A hash of the source file named by `codeDigest.entry` of the store and of what it imports by relative paths. Put it
   * into the keys, so that a change of that code does not find old files.
   */
  readonly version: string;
  /**
   * Reads a file; `null` when there is none. The frame waits for it. Writing to the buffer does not change the file.
   *
   * @param key - The name of the file.
   */
  get(key: string): Promise<ArrayBuffer | null>;
  /**
   * Writes a file, whole or not at all; the files unused for longest make room for it. The frame waits for it. A write
   * that fails, as one of more bytes than `maxBytes` of the store, ends the run unless the scene catches the error.
   *
   * @param key - The name of the file.
   * @param parts - The content, or pieces of it to be written one after another.
   */
  put(key: string, parts: Uint8Array | readonly ArrayBufferView[]): Promise<void>;
  /**
   * Gives back the memory of a buffer from `get`. The buffer and all views of it are empty afterwards, so nothing may
   * still use them.
   *
   * @param buf - The buffer `get` returned.
   */
  release(buf: ArrayBuffer): void;
}

/** The session methods `store()` uses (`RenderSession`). */
export interface StoreSession {
  store_get(name: string, key: string): ArrayBuffer | null;
  store_put(name: string, key: string, parts: Uint8Array[]): void;
  store_release(buffer: ArrayBuffer): void;
}

let installed: { session: StoreSession; versions: ReadonlyMap<string, string> } | undefined;
const cache = new Map<string, Store>();

/** Host only (`installRuntime`): the session and the `version` of every configured store. */
export function installStores(session: StoreSession, versions: ReadonlyMap<string, string>): void {
  installed = { session, versions: new Map(versions) };
  cache.clear();
}

/** A view as a `Uint8Array` over the same bytes (no copy). */
const bytesOf = (v: ArrayBufferView): Uint8Array => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

/**
 * Opens a store of the project. A name that is not in `oxtrope.config.json` is `OX_SCENE`.
 *
 * @param name - The `name` of the store under `stores` in `oxtrope.config.json`.
 */
export function store(name: string): Store {
  if (installed === undefined) throw usageError(`store(${JSON.stringify(name)}) before the host set up the runtime`);
  const { session, versions } = installed;
  const version = versions.get(name);
  if (version === undefined) throw sceneError(`store ${JSON.stringify(name)} is not in oxtrope.config.json`);
  let s = cache.get(name);
  if (s === undefined) {
    s = Object.freeze({
      version,
      // Runtime promises: a frame is not ready while one is pending.
      // Both work within the call, so they keep the order the scene calls them in.
      get: (key: string) => track(`store:${name}/${key}`, new Promise<ArrayBuffer | null>((resolve) => { resolve(session.store_get(name, key)); })),
      put: (key: string, parts: Uint8Array | readonly ArrayBufferView[]) =>
        // The rejection of a tracked promise counts as handled. The one returned is another: if the scene does not handle
        // its rejection, that ends the run.
        track(`store:${name}/${key}`, new Promise<void>((resolve) => {
          session.store_put(name, key, parts instanceof Uint8Array ? [parts] : parts.map(bytesOf));
          resolve();
        })).then(() => undefined),
      release: (buf: ArrayBuffer) => {
        session.store_release(buf);
      },
    });
    cache.set(name, s);
  }
  return s;
}
