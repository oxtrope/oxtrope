// Engine test scene for the shims without GPU.
// Each composition records what it saw in `log`; the fixture reads it after the run. Asset paths are relative
// to the public dir the test builds (`asset://<relPath>`).
import { rmSync, writeFileSync } from "node:fs";
import { use, useLayoutEffect } from "react";
import { Cache, FileLoader, LoadingManager, MathUtils, TextureLoader, type Texture } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import { register, useFrame } from "#engine";
// Host-only: the pending loader keys and an image's pixels.
import { readiness } from "../../../src/core/readiness.ts";
import { exitCodeOf } from "../../../src/core/errors.ts";
import type { FileReader as FileReaderShim } from "../../../src/node/blobs.ts";
import { imagePixels, type BareImage } from "../../../src/node/images.ts";

export const log: unknown[] = [];

const g = globalThis as unknown as Record<string, unknown>;
const typeOf = (name: string): string => typeof g[name];

/** `performance.now()` and `Math.random()` while the entry is evaluated: before frame 0. */
log.push({ evalNow: performance.now(), evalRandom: [Math.random(), Math.random(), Math.random()] });

/** A promise per key, made once (Suspense `use`). */
const once = (() => {
  const cache = new Map<string, Promise<unknown>>();
  return <T,>(key: string, make: () => Promise<T>): Promise<T> => {
    let p = cache.get(key);
    if (p === undefined) {
      p = make();
      cache.set(key, p);
    }
    return p as Promise<T>;
  };
})();

/** Settles to `{ ok }` or `{ error: { code, name } }`, so a failure does not throw through Suspense. */
const outcome = <T,>(p: Promise<T>): Promise<{ ok: T } | { error: { code: unknown; name: unknown } }> =>
  p.then((ok) => ({ ok }), (e: unknown) => {
    const err = e as { code?: unknown; name?: unknown };
    return { error: { code: err.code, name: err.name } };
  });

const describe = (img: unknown): Record<string, unknown> => {
  const i = img as BareImage & Record<string, unknown>;
  return {
    isImage: img instanceof (g.HTMLImageElement as new () => object),
    width: i.width, height: i.height, naturalWidth: i.naturalWidth, naturalHeight: i.naturalHeight,
    src: i.src, complete: i.complete, events: typeof i.addEventListener,
    pixels: [...imagePixels(i)],
  };
};

const withoutSrc = (o: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== "src"));

const useLog = (entry: () => Record<string, unknown>): void => {
  const frame = useFrame();
  useLayoutEffect(() => {
    log.push(entry());
  }, [frame]);
};

// ---- Globals (`window`, `requestAnimationFrame`, `instanceof`) ----

const Globals = () => {
  const frame = useFrame();
  useLog(() => {
    const observer = new (g.ResizeObserver as new (cb: () => void) => { observe(t: unknown): void; disconnect(): void })(() => undefined);
    observer.observe({});
    observer.disconnect();
    const media = (g.matchMedia as (q: string) => { matches: boolean; media: string })("(min-width: 1px)");
    return {
      frame, now: performance.now(), dateIsReal: Date.now() > 1.7e12,
      window: g.window === globalThis, self: g.self === globalThis, dpr: g.devicePixelRatio,
      media: { matches: media.matches, media: media.media },
      raf: typeOf("requestAnimationFrame"), caf: typeOf("cancelAnimationFrame"),
      createImageBitmap: typeOf("createImageBitmap"), OffscreenCanvas: typeOf("OffscreenCanvas"),
      ImageBitmap: typeOf("ImageBitmap"), HTMLImageElement: typeOf("HTMLImageElement"), FileReader: typeOf("FileReader"),
      Image: g.Image === g.HTMLImageElement, ProgressEvent: typeOf("ProgressEvent"), Worker: typeOf("Worker"),
    };
  });
  return null;
};

// ---- Random: seeded `Math.random` ----

/** Draws in the render body and in a layout effect (both in the commit); three's `generateUUID` (crypto) too. */
const Random = () => {
  const frame = useFrame();
  const render = [Math.random(), Math.random(), Math.random()];
  useLog(() => ({ frame, render, effect: [Math.random(), Math.random()], uuid: MathUtils.generateUUID() }));
  return null;
};

// ---- Textures: `ImageLoader` through `TextureLoader` ----

/** One manager for the composition's loads, made at the first render; its events in order. */
const events: string[] = [];
const textureLoader = (() => {
  let loader: TextureLoader | undefined;
  return (): TextureLoader => {
    if (loader === undefined) {
      const manager = new LoadingManager(() => events.push("load"), (url) => events.push(`progress ${url}`),
                                         (url) => events.push(`error ${url}`));
      manager.onStart = (url) => events.push(`start ${url}`);
      loader = new TextureLoader(manager);
    }
    return loader;
  };
})();

const Textures = () => {
  const loader = textureLoader();
  const textures = use(once("textures", () => {
    const pending = Promise.all([loader.loadAsync("asset://tex/rgba.png"), loader.loadAsync("asset://tex/a%20b.png")]);
    // Runtime promises: the frame is not ready while they are pending.
    const keys = readiness().keys;
    return pending.then((t) => ({ t, keys }));
  }));
  const errors = use(once("errors", () => Promise.all([
    outcome(loader.loadAsync("asset://tex/missing.png")),
    outcome(loader.loadAsync("asset://tex/bad.png")),
    outcome(loader.loadAsync("https://example.com/x.png")),
    outcome(loader.loadAsync("asset://../outside.png")),
  ])));
  // With a path, as GLTFLoader sets one.
  const withPath = use(once("path", () => new TextureLoader().setPath("asset://tex/").loadAsync("rgb.png")));
  useLog(() => {
    let readOnly = false;
    try {
      (textures.t[0].image as { src: string }).src = "asset://tex/rgb.png";
    } catch {
      readOnly = true;
    }
    return {
      images: textures.t.map((t: Texture) => describe(t.image)), keys: textures.keys,
      flipY: textures.t[0].flipY, readOnly, withPath: describe(withPath.image),
      errors: errors.map((e) => ("error" in e ? e.error.code : "ok")), events: [...events],
    };
  });
  return null;
};

// ---- Files: `FileLoader` and `THREE.Cache` ----

const load = (loader: FileLoader, url: string): Promise<unknown> =>
  new Promise((resolve, reject) => {
    loader.load(url, resolve, undefined, reject);
  });

const Files = ({ cachedFile, fifo }: { cachedFile: string; fifo: string }) => {
  const files = use(once("files", async () => {
    const json = await load(new FileLoader().setResponseType("json"), "asset://data/a.json");
    const text = await load(new FileLoader(), "asset://data/notes.txt");
    const buffer = (await load(new FileLoader().setResponseType("arraybuffer"), "asset://data/notes.txt")) as ArrayBuffer;
    const blob = (await load(new FileLoader().setResponseType("blob").setMimeType("text/plain"), "asset://data/notes.txt")) as Blob;
    const missing = await outcome(load(new FileLoader(), "asset://data/missing.json"));
    const http = await outcome(load(new FileLoader(), "https://example.com/a.json"));
    // Two loads of one URL in flight: one read, both callbacks. The file is a FIFO written once: a second
    // read would wait for a writer forever and the frame would never be ready.
    const piped = Promise.all([load(new FileLoader(), "asset://data/pipe.txt"), load(new FileLoader(), "asset://data/pipe.txt")]);
    writeFileSync(fifo, "piped");
    const twice = await piped;
    // THREE.Cache: the second load does not read the file again.
    Cache.enabled = true;
    const first = await load(new FileLoader(), "asset://data/cached.txt");
    rmSync(cachedFile);
    const second = load(new FileLoader(), "asset://data/cached.txt");
    // A cache hit is still a runtime promise until its callback ran.
    const hitTracked = readiness().keys.includes("asset://data/cached.txt");
    await second;
    Cache.enabled = false;
    return {
      json, text, buffer: [buffer instanceof ArrayBuffer, Buffer.from(buffer).toString()],
      blob: [blob instanceof Blob, blob.type, await blob.text()],
      missing: "error" in missing ? missing.error.code : "ok", http: "error" in http ? http.error.code : "ok",
      twice, cached: [first, await second], hitTracked,
    };
  }));
  useLog(() => files);
  return null;
};

// ---- glTF with an embedded texture (`blob:` through `URL.createObjectURL`) and HDR ----

const Gltf = () => {
  const gltf = use(once("gltf", () => new GLTFLoader().loadAsync("asset://models/box.glb")));
  useLog(() => {
    let image: unknown = null;
    gltf.scene.traverse((o) => {
      const map = (o as { material?: { map?: Texture } }).material?.map;
      if (map !== undefined) image = map.image;
    });
    const described = describe(image);
    return { image: { ...withoutSrc(described), blob: String(described.src).startsWith("blob:") } };
  });
  return null;
};

const Hdr = () => {
  const hdr = use(once("hdr", () => new HDRLoader().loadAsync("asset://tex/sky.hdr")));
  useLog(() => ({ hdr: { width: hdr.image.width, height: hdr.image.height, type: hdr.type } }));
  return null;
};

// ---- Blobs: `URL.createObjectURL`, `FileReader` ----

const read = (blob: Blob, how: "readAsArrayBuffer" | "readAsDataURL"): Promise<unknown[]> =>
  new Promise((resolve) => {
    // The global from `installRuntime` (no DOM types in this project); the class is the runtime's.
    const reader = new (g.FileReader as typeof FileReaderShim)();
    const seen: string[] = [];
    reader.addEventListener("load", () => seen.push("load"));
    reader.onloadend = () => {
      seen.push("loadend");
      const result = reader.result;
      resolve([seen, reader.readyState, result instanceof ArrayBuffer ? [...new Uint8Array(result)] : result]);
    };
    reader[how](blob);
  });

// ---- FileReader per the File API ----

type Reader = FileReaderShim & EventTarget;
const newReader = (): Reader => new (g.FileReader as typeof FileReaderShim)();
const READ_EVENTS = ["loadstart", "progress", "load", "abort", "error", "loadend"] as const;

/** One event as a test sees it: its type, the reader's state, and the ProgressEvent fields. */
const seenEvent = (reader: Reader, e: Event): Record<string, unknown> => {
  const p = e as Event & { loaded?: number; total?: number; lengthComputable?: boolean };
  return {
    type: e.type, state: reader.readyState, progress: e instanceof (g.ProgressEvent as typeof Event),
    loaded: p.loaded, total: p.total, computable: p.lengthComputable, bubbles: e.bubbles, cancelable: e.cancelable,
  };
};

const resultOf = (result: unknown): unknown =>
  result instanceof ArrayBuffer ? { bytes: [...new Uint8Array(result)] } : result;

/**
 * Runs `start(reader)` and records every event (through handlers set **after** the call, so `loadstart` must be a
 * task) until `loadend`, or a turn after `abort()`; resolves with the events, the final state, result and error.
 */
const readWith = (start: (r: Reader) => void, opts: { during?: (r: Reader, type: string) => void } = {}) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const reader = newReader();
    const events: Record<string, unknown>[] = [];
    let syncEvents = -1;
    const finish = (): void => {
      setTimeout(() => {
        const error = reader.error as { name?: unknown; message?: unknown } | null;
        resolve({
          events, syncEvents, state: reader.readyState, result: resultOf(reader.result),
          seenSync: (reader as unknown as { seenSync?: unknown }).seenSync,
          error: error === null ? null : { name: error.name, message: error.message },
        });
      }, 20);
    };
    start(reader);
    syncEvents = events.length;
    for (const type of READ_EVENTS) {
      (reader as unknown as Record<string, unknown>)[`on${type}`] = (e: Event) => {
        events.push(seenEvent(reader, e));
        opts.during?.(reader, type);
        if (type === "loadend") finish();
      };
    }
    if (reader.readyState === 2) finish();
  });

const bytes = (...b: number[]): Uint8Array<ArrayBuffer> => new Uint8Array(b);
const text = (blob: Blob, encoding?: string | null) => readWith((r) => {
  r.readAsText(blob, encoding);
});

/** A Blob whose stream errors: the read fails with the stream's reason. */
class FailingBlob extends Blob {
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    return new ReadableStream({
      pull(c) {
        c.error(new RangeError("broken stream"));
      },
    });
  }
}

const ReaderSpec = () => {
  const out = use(once("reader-spec", async () => {
    const hi = new Blob(["hi"], { type: "text/plain" });
    const results: Record<string, unknown> = {};
    results.arrayBuffer = await readWith((r) => {
      r.readAsArrayBuffer(hi);
    });
    results.binaryString = await readWith((r) => {
      r.readAsBinaryString(new Blob([bytes(0x00, 0x80, 0xff, 0x41)]));
    });
    results.empty = await readWith((r) => {
      r.readAsArrayBuffer(new Blob([]));
    });
    // Several chunks (Node's Blob streams one per part): one progress per chunk read, `loaded` growing to `total`.
    const big = await readWith((r) => {
      const part = new Uint8Array(100_000).fill(7);
      r.readAsArrayBuffer(new Blob([part, part, part]));
    });
    const progress = (big.events as { type: string; loaded: number; total: number }[]).filter((e) => e.type === "progress");
    results.big = {
      types: [...new Set((big.events as { type: string }[]).map((e) => e.type))],
      progressCount: progress.length,
      growing: progress.every((e, i) => e.total === 300_000 && (i === 0 || e.loaded > (progress[i - 1]?.loaded ?? 0))),
      last: progress.at(-1)?.loaded,
      size: (big.result as { bytes: number[] }).bytes.length,
    };
    // readAsDataURL: the blob's type, or none (`data:;base64,`).
    results.dataUrl = [
      (await readWith((r) => { r.readAsDataURL(hi); })).result,
      (await readWith((r) => { r.readAsDataURL(new Blob(["hi"])); })).result,
      (await readWith((r) => { r.readAsDataURL(new Blob([])); })).result,
    ];
    // readAsText: the encoding argument, else the blob type's charset, else UTF-8; a BOM decides first.
    const cp1250 = new Blob([bytes(0x8a)], { type: "text/plain;charset=windows-1250" });
    const zl = Uint8Array.from(new TextEncoder().encode("zł"));
    results.text = [
      (await text(cp1250)).result, // Š from the type's charset
      (await text(cp1250, "iso-8859-2")).result, // the argument wins: U+008A
      (await text(cp1250, "bogus")).result, // an unknown label: the type's charset
      (await text(new Blob([zl], { type: "text/plain" }))).result, // no charset: UTF-8
      (await text(new Blob([zl], { type: "text/plain;charset=bogus" }))).result, // unknown charset: UTF-8
      (await text(new Blob([zl], { type: "nomime" }))).result, // a type that does not parse: UTF-8
      (await text(new Blob([zl], { type: 'text/plain;charset="utf-8"' }))).result, // a quoted charset
      (await text(new Blob([bytes(0xff, 0xfe, 0x61, 0x00)]), "windows-1250")).result, // UTF-16LE BOM
      (await text(new Blob([bytes(0xfe, 0xff, 0x00, 0x61)]), "utf-8")).result, // UTF-16BE BOM
      (await text(new Blob([bytes(0xef, 0xbb, 0xbf, 0x61)]), "utf-16le")).result, // UTF-8 BOM
      (await text(new Blob([bytes(0xff)]))).result, // invalid UTF-8: U+FFFD
      (await text(new Blob(["ab"]), "iso-2022-kr")).result, // the replacement encoding: one U+FFFD
      (await text(new Blob([]), "iso-2022-kr")).result, // …and nothing for no bytes
      (await text(new Blob([bytes(0x61, 0x62)]), " UTF-16LE ")).result, // labels are trimmed and case-insensitive
      (await text(cp1250, null)).result, // WebIDL: null is the label "null", unknown: the type's charset
    ];
    // A second read while one is in progress: InvalidStateError; the first read ends normally.
    let concurrent: unknown = null;
    results.concurrentRead = await readWith((r) => {
      r.readAsText(hi);
      try {
        r.readAsArrayBuffer(hi);
      } catch (err) {
        concurrent = { domException: err instanceof DOMException, name: (err as DOMException).name };
      }
    });
    results.concurrent = concurrent;
    // abort(): right after the call (abort and loadend, synchronously, then nothing), from loadstart, when empty
    // or done (no events; result null).
    results.abortAtOnce = await readWith((r) => {
      r.readAsArrayBuffer(hi);
      const seen: string[] = [];
      r.addEventListener("abort", () => seen.push("abort"));
      r.addEventListener("loadend", () => seen.push("loadend"));
      r.abort();
      (r as unknown as { seenSync: string[] }).seenSync = seen;
    });
    results.abortInLoadstart = await readWith((r) => {
      r.readAsArrayBuffer(hi);
    }, { during: (r, type) => { if (type === "loadstart") r.abort(); } });
    const idle = newReader();
    let idleEvents = 0;
    idle.addEventListener("abort", () => idleEvents++);
    idle.abort();
    const done = await new Promise<Reader>((resolve) => {
      const r = newReader();
      r.onloadend = () => { resolve(r); };
      r.readAsText(hi);
    });
    done.addEventListener("abort", () => idleEvents++);
    done.abort();
    results.abortIdle = { emptyState: idle.readyState, idleEvents, doneState: done.readyState, doneResult: done.result };
    // A new read started from `load`: the first read's loadend is not fired (the state is loading again).
    const chained: string[] = [];
    await new Promise<void>((resolve) => {
      const r = newReader();
      let read = 1;
      for (const type of READ_EVENTS) r.addEventListener(type, () => chained.push(`${type} ${String(read)}`));
      r.addEventListener("load", () => {
        if (read === 1) {
          read = 2;
          r.readAsText(hi);
        }
      });
      r.addEventListener("loadend", () => { resolve(); });
      r.readAsText(hi);
    });
    results.chained = chained;
    // Handler and listener order: in the order they were added (an `on…` handler takes its place when first set).
    const order: string[] = [];
    await new Promise<void>((resolve) => {
      const r = newReader();
      r.addEventListener("load", () => order.push("listener-1"));
      r.onload = () => order.push("handler");
      r.addEventListener("load", () => order.push("listener-2"));
      r.onload = () => order.push("handler-replaced");
      r.onloadend = () => { resolve(); };
      r.readAsText(hi);
    });
    results.order = order;
    // A stream that errors: no loadstart (no chunk was read), then error and loadend with the reason.
    results.failed = await readWith((r) => {
      r.readAsText(new FailingBlob(["x"]));
    });
    // Not a Blob: TypeError; constants on the class and the instance.
    let notBlob: unknown = null;
    try {
      newReader().readAsText("x" as unknown as Blob);
    } catch (err) {
      notBlob = err instanceof TypeError;
    }
    const ctor = g.FileReader as Record<string, number>;
    const inst = newReader() as unknown as Record<string, unknown>;
    results.misc = {
      notBlob, constants: [ctor.EMPTY, ctor.LOADING, ctor.DONE, inst.EMPTY, inst.LOADING, inst.DONE],
      initial: [inst.readyState, inst.result, inst.error],
      progressEvent: (() => {
        const P = g.ProgressEvent as new (t: string, i?: object) => Event & Record<string, unknown>;
        const fields = (e: Event & Record<string, unknown>): unknown[] => [e.loaded, e.total, e.lengthComputable, e.bubbles, e.cancelable];
        const e = new P("x", { loaded: 3, total: 5, lengthComputable: true });
        return {
          plain: [e.type, ...fields(e), e instanceof Event],
          none: fields(new P("y")),
          // WebIDL: unsigned long long (ToNumber, NaN to 0, truncation, modulo 2^64) and boolean conversions.
          converted: fields(new P("z", { loaded: "7", total: 3.9, lengthComputable: 1, bubbles: "yes" })),
          wrapped: fields(new P("w", { loaded: Number.NaN, total: -1 })),
        };
      })(),
    };
    return results;
  }));
  useLog(() => out);
  return null;
};

// ---- `Image`: BareImage, whose constructor is OX_USAGE naming the loaders ----

const NewImage = () => {
  useLog(() => {
    try {
      new (g.Image as new () => unknown)();
      return { thrown: false };
    } catch (err) {
      const e = err as { code?: unknown; message?: unknown };
      return { thrown: true, code: e.code, exit: exitCodeOf(err), message: e.message };
    }
  });
  return null;
};

const Blobs = () => {
  const blobs = use(once("blobs", async () => {
    const blob = new Blob(["hi"], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    return {
      blobUrl: url.startsWith("blob:"),
      arrayBuffer: await read(blob, "readAsArrayBuffer"),
      dataUrl: await read(blob, "readAsDataURL"),
    };
  }));
  useLog(() => blobs);
  return null;
};

// ---- `fetch` of `asset://` and `blob:` ----

/**
 * How a `fetch` call ended: it must not throw synchronously; a refusal is a rejected `TypeError` whose `.code`
 * gives the exit code.
 */
const refusal = async (call: () => Promise<Response>): Promise<unknown> => {
  let p: Promise<Response>;
  try {
    p = call();
  } catch (e) {
    return { sync: (e as { code?: unknown }).code };
  }
  try {
    await p;
    return "resolved";
  } catch (e) {
    return { typeError: e instanceof TypeError, code: (e as { code?: unknown }).code, exit: exitCodeOf(e) };
  }
};

const abortedWith = async (call: (signal: AbortSignal, abort: () => void) => Promise<Response>): Promise<unknown> => {
  const controller = new AbortController();
  const reason = new Error("stop");
  try {
    await call(controller.signal, () => {
      controller.abort(reason);
    });
    return "resolved";
  } catch (e) {
    return e === reason ? "signal.reason" : String(e);
  }
};

/** What a fetch or a FileLoader load of one URL gave: the text, or the OX code it failed with. */
const fetchText = (url: string): Promise<unknown> =>
  fetch(url).then((r) => r.text()).then((ok) => ({ ok }), (e: unknown) => ({ code: (e as { code?: unknown }).code }));
const loaded = (url: string): Promise<unknown> =>
  load(new FileLoader(), url).then((ok) => ({ ok }), (e: unknown) => ({ code: (e as { code?: unknown }).code }));

/** A ranged GET: status, status text, headers and text; a refusal as its code. */
const ranged = (url: string, range: string): Promise<unknown> =>
  fetch(url, { headers: { Range: range } }).then(
    async (r) => ({ status: r.status, statusText: r.statusText, headers: [...r.headers], text: await r.text() }),
    (e: unknown) => ({ typeError: e instanceof TypeError, code: (e as { code?: unknown }).code }),
  );

/** `fetch` of each address of the shared vector list: the bytes or the exit code of the refusal. */
const FetchVectors = ({ urls }: { urls: string[] }) => {
  const results = use(once("vectors", () => Promise.all(urls.map((u) => fetch(u).then(
    async (r) => ({ bytes: [...new Uint8Array(await r.arrayBuffer())] }),
    (e: unknown) => ({ exit: exitCodeOf(e), typeError: e instanceof TypeError }),
  )))));
  useLog(() => ({ results }));
  return null;
};

/**
 * `data:` URLs: each URL of the shared image list through `TextureLoader` (pixels or the error code),
 * `FileLoader` and `fetch` (bytes or the code); `refs` are the same images as `asset://` files, for their pixels.
 */
const pixelsOf = (t: Texture): { pixels: unknown; size: unknown[] } => {
  const d = describe(t.image);
  return { pixels: d.pixels, size: [d.width, d.height] };
};

const DataUrls = ({ urls, refs }: { urls: string[]; refs: string[] }) => {
  const loaded = use(once("data-urls", () => Promise.all([
    Promise.all(urls.map((u) => outcome(new TextureLoader().loadAsync(u)))),
    Promise.all(urls.map((u) => outcome(new FileLoader().setResponseType("arraybuffer").loadAsync(u)))),
    Promise.all(urls.map((u) => fetch(u).then(
      async (r) => ({ bytes: [...new Uint8Array(await r.arrayBuffer())], contentType: r.headers.get("content-type"),
                      length: r.headers.get("content-length"), status: r.status, url: r.url }),
      (e: unknown) => ({ exit: exitCodeOf(e), typeError: e instanceof TypeError }),
    ))),
    Promise.all(refs.map((u) => new TextureLoader().loadAsync(u))),
    // Fetch's "data" scheme fetch: no Range handling, no method check, HEAD with a null body.
    Promise.all([
      fetch("data:text/plain,hello", { headers: { Range: "bytes=1-2" } }),
      fetch("data:text/plain,hello", { headers: { Range: "nonsense" } }),
      fetch("data:text/plain,hello", { method: "POST", body: "ignored" }),
      fetch("data:text/plain,hello", { method: "HEAD" }),
    ].map((p) => p.then(async (r) => ({
      status: r.status, contentType: r.headers.get("content-type"), nullBody: r.body === null, text: await r.text(),
    })))),
  ])));
  useLog(() => {
    const [images, files, fetched, references, schemeFetch] = loaded;
    return {
      images: images.map((o) => ("ok" in o ? pixelsOf(o.ok) : { code: o.error.code })),
      files: files.map((o) => ("ok" in o ? { bytes: [...new Uint8Array(o.ok as ArrayBuffer)] } : { code: o.error.code })),
      fetched,
      refs: references.map(pixelsOf),
      schemeFetch,
    };
  });
  return null;
};

/** A `.gltf` whose buffer and image are embedded as `data:` URLs (`GLTFLoader` → `FileLoader`, `TextureLoader`). */
const GltfData = () => {
  const gltf = use(once("gltf-data", () => new GLTFLoader().loadAsync("asset://models/embedded.gltf")));
  useLog(() => {
    let image: unknown = null;
    let count = 0;
    gltf.scene.traverse((o) => {
      const mesh = o as { material?: { map?: Texture }; geometry?: { attributes: { position?: { count: number; array: ArrayLike<number> } } } };
      if (mesh.material?.map !== undefined) image = mesh.material.map.image;
      count += mesh.geometry?.attributes.position?.count ?? 0;
    });
    const described = describe(image);
    return { image: withoutSrc(described), dataSrc: String(described.src).startsWith("data:image/png;base64,"), vertices: count };
  });
  return null;
};

/**
 * Fetched while frame 0 is being made, without Suspense: the render waits for it. The file is a FIFO
 * written by a timer 300 ms later, so the read is in flight that long; the fixture prints `log` after the render.
 */
const FetchHeld = ({ fifo }: { fifo: string }) => {
  void once("held", async () => {
    setTimeout(() => {
      writeFileSync(fifo, "late");
    }, 300);
    log.push({ held: await (await fetch("asset://data/late.fifo")).text() });
  });
  return null;
};

const Fetch = () => {
  const fetched = use(once("fetch", async () => {
    const pending = fetch("asset://data/a.json");
    // A runtime promise under its URL while the read is in flight.
    const tracked = readiness().keys.includes("asset://data/a.json");
    const asset = await pending;
    const assetBytes = [...new Uint8Array(await asset.arrayBuffer())];
    const viaRequest = await (await fetch(new Request("asset://data/notes.txt"))).text();
    const lowerGet = await (await fetch("asset://data/notes.txt", { method: "get" })).text();
    const spaced = await (await fetch("asset://tex/a%20b.png")).arrayBuffer();

    const blob = new Blob(["hi"], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const blobRes = await fetch(url);
    const untyped = await fetch(URL.createObjectURL(new Blob([new Uint8Array([1, 2, 3])])));
    const blobViaRequest = await (await fetch(new Request(url))).text();
    const blobFragmentRes = await fetch(`${url}#x`);
    const blobFragment = await blobFragmentRes.text();
    const typedUrl = URL.createObjectURL(new Blob(["hello"], { type: "text/plain" }));
    URL.revokeObjectURL(url);

    return {
      tracked, settled: !readiness().keys.includes("asset://data/a.json"),
      asset: { status: asset.status, ok: asset.ok, headers: [...asset.headers], bytes: assetBytes },
      viaRequest, lowerGet, spaced: spaced.byteLength > 0,
      blob: { headers: [...blobRes.headers], text: await blobRes.text() },
      untyped: { headers: [...untyped.headers], bytes: [...new Uint8Array(await untyped.arrayBuffer())] },
      blobViaRequest, blobFragment,
      refusals: {
        missing: await refusal(() => fetch("asset://data/missing.json")),
        outside: await refusal(() => fetch("asset://../outside.json")),
        assetPost: await refusal(() => fetch("asset://data/a.json", { method: "POST" })),
        assetHead: await refusal(() => fetch(new Request("asset://data/a.json", { method: "HEAD" }))),
        http: await refusal(() => fetch("https://example.com/")),
        relative: await refusal(() => fetch("data/a.json")),
        revoked: await refusal(() => fetch(url)),
        unknown: await refusal(() => fetch("blob:oxtrope/00000000-0000-0000-0000-000000000000")),
        blobPost: await refusal(() => fetch(URL.createObjectURL(blob), { method: "POST" })),
        blobHead: await refusal(() => fetch(URL.createObjectURL(blob), { method: "HEAD" })),
      },
      // The loaders read blob: from the same map: a revoked URL is a scene error there too.
      loaderRevoked: await outcome(new FileLoader().loadAsync(url)).then((o) => ("error" in o ? o.error.code : "ok")),
      // Only asset://<relPath> is a staticFile address, for fetch and the loaders alike.
      assetForms: {
        fetch: [await refusal(() => fetch("asset:data/a.json")), await refusal(() => fetch("asset:/data/a.json"))],
        loader: [await loaded("asset:data/a.json"), await loaded("asset:/data/a.json")],
      },
      // fetch and FileLoader resolve a URL through one resolver (WHATWG URL, fragment dropped).
      agreement: await Promise.all([
        "asset://data/x/../notes.txt", "asset://data/x/%2E%2e/notes.txt", "asset://data/notes.txt#frag",
        "asset://data/no\ttes.txt", "asset://data/no\ntes.txt", "asset://../outside.json", "asset://data/missing.json",
        "asset://data", "asset://data/notes.txt/x", `${typedUrl}#x`,
      ].map(async (u) => [await fetchText(u), await loaded(u)])),
      response: { url: blobFragmentRes.url === url ? "request URL without fragment" : blobFragmentRes.url, statusText: blobFragmentRes.statusText, type: blobFragmentRes.type,
                  assetUrl: asset.url, assetStatusText: asset.statusText },
      ranges: {
        middle: await ranged(typedUrl, "bytes=1-3"),
        open: await ranged(typedUrl, "bytes=2-"),
        suffix: await ranged(typedUrl, "bytes=-2"),
        longSuffix: await ranged(typedUrl, "bytes=-9"),
        spaces: await ranged(typedUrl, "bytes = 1 - 2"),
        pastEnd: await ranged(typedUrl, "bytes=1-99"),
        asset: await ranged("asset://data/notes.txt", "bytes=1-2"),
        refused: await Promise.all(["bytes=3-1", "items=0-1", "Bytes=0-1", "bytes=0-1,2-3", "bytes=5-", "bytes=-0", "bytes=-"]
          .map((r) => ranged(typedUrl, r))),
      },
      locked: await refusal(() => fetch("asset://data/locked.txt")),
      lockedLoader: await loaded("asset://data/locked.txt"),
      abort: {
        before: await abortedWith((signal, abort) => {
          abort();
          return fetch("asset://data/a.json", { signal });
        }),
        inFlight: await abortedWith((signal, abort) => {
          const p = fetch("asset://data/a.json", { signal });
          abort();
          return p;
        }),
        requestSignal: await abortedWith((signal, abort) => {
          abort();
          return fetch(new Request("asset://data/a.json", { signal }));
        }),
        blobBefore: await abortedWith((signal, abort) => {
          abort();
          return fetch(URL.createObjectURL(blob), { signal });
        }),
        blobInFlight: await abortedWith((signal, abort) => {
          const p = fetch(URL.createObjectURL(blob), { signal });
          abort();
          return p;
        }),
        // After the response, an unread body errors with the reason (Fetch "abort the fetch() call").
        body: await abortedWith(async (signal, abort) => {
          const res = await fetch("asset://data/a.json", { signal });
          abort();
          await res.text();
          return res;
        }),
        bodyRead: await abortedWith(async (signal, abort) => {
          const res = await fetch("asset://data/a.json", { signal });
          await res.text();
          abort();
          return res;
        }),
      },
    };
  }));
  useLog(() => fetched);
  return null;
};

// ---- An exception from `onLoad` is a scene error (exit code 1), not a ready frame ----

const thrower = (what: string) => (): never => {
  throw new Error(`onLoad of ${what} threw`);
};

const ImageOnLoadThrows = () => {
  void once("image-throws", () => {
    new TextureLoader().load("asset://tex/rgb.png", thrower("an image"));
    return Promise.resolve();
  });
  return null;
};

const FileOnLoadThrows = () => {
  void once("file-throws", () => {
    new FileLoader().load("asset://data/a.json", thrower("a file"));
    return Promise.resolve();
  });
  return null;
};

const CachedOnLoadThrows = () => {
  use(once("cached-throws", async () => {
    Cache.enabled = true;
    await load(new FileLoader(), "asset://data/notes.txt");
    new FileLoader().load("asset://data/notes.txt", thrower("a cache hit"));
  }));
  return null;
};

const base = { width: 320, height: 180, fps: 30, durationInFrames: 1 };
register([
  { id: "Globals", component: Globals, ...base, durationInFrames: 3 },
  { id: "Random", component: Random, ...base, durationInFrames: 6 },
  { id: "RandomOther", component: Random, ...base, durationInFrames: 6 },
  { id: "Textures", component: Textures, ...base },
  { id: "Files", component: Files, ...base, defaultProps: { cachedFile: "", fifo: "" } },
  { id: "Gltf", component: Gltf, ...base },
  { id: "Hdr", component: Hdr, ...base },
  { id: "Blobs", component: Blobs, ...base },
  { id: "ReaderSpec", component: ReaderSpec, ...base },
  { id: "NewImage", component: NewImage, ...base },
  { id: "Fetch", component: Fetch, ...base },
  { id: "FetchVectors", component: FetchVectors, ...base, defaultProps: { urls: [] as string[] } },
  { id: "DataUrls", component: DataUrls, ...base, defaultProps: { urls: [] as string[], refs: [] as string[] } },
  { id: "GltfData", component: GltfData, ...base },
  { id: "FetchHeld", component: FetchHeld, ...base, defaultProps: { fifo: "" } },
  { id: "ImageOnLoadThrows", component: ImageOnLoadThrows, ...base },
  { id: "FileOnLoadThrows", component: FileOnLoadThrows, ...base },
  { id: "CachedOnLoadThrows", component: CachedOnLoadThrows, ...base },
]);
