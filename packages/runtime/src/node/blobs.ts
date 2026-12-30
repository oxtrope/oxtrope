// The global `fetch`, `FileReader` and `ProgressEvent`. Scenes have no network: `fetch` resolves its URL through
// `sceneUrl` (./urls.ts), like the loaders, and reads `asset://` through `AssetResolver`, `blob:` from the object URL
// map and `data:` through the loaders' Fetch data: URL processor.
import { fetchError, type ErrorCode } from "../core/errors.ts";
import { track } from "../core/readiness.ts";
import { parseMimeType } from "@oxtrope/2d/data-url";
import { sceneUrl } from "./urls.ts";

/** The session method `fetch` uses (`RenderSession.read_asset`). */
export interface FetchSession {
  read_asset(relPath: string): Promise<Uint8Array>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): unknown => (typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined);
const isAborted = (signal: AbortSignal): boolean => signal.aborted;
const isErrorCode = (code: unknown): code is ErrorCode => typeof code === "string" && code.startsWith("OX_");

/** Any failure as a `TypeError` keeping its OX code; a JS exception without one is `OX_SCENE`. */
const asFetchError = (url: string, err: unknown): TypeError => {
  const code = codeOf(err);
  return fetchError(isErrorCode(code) ? code : "OX_SCENE", `fetch(${JSON.stringify(url)}): ${messageOf(err)}`, err);
};

/**
 * Fetch "parse a single range header value" with allowWhitespace: `bytes=<start>-<end>`, either bound may be
 * missing (not both), start ≤ end. `null` = failure.
 */
export function parseRange(value: string): [number | null, number | null] | null {
  const m = /^bytes[\t ]*=[\t ]*([0-9]*)[\t ]*-[\t ]*([0-9]*)$/.exec(value);
  if (m === null) return null;
  const start = m[1] === "" || m[1] === undefined ? null : Number(m[1]);
  const end = m[2] === "" || m[2] === undefined ? null : Number(m[2]);
  if (start === null && end === null) return null;
  if (start !== null && end !== null && start > end) return null;
  return [start, end];
}

/**
 * The byte range `[first, last]` (inclusive) of a `Range` header over `fullLength` bytes, per the Fetch "blob"
 * scheme fetch steps; `null` is a network error. Where Fetch leaves the suffix case open (a suffix longer than
 * the body gives a negative start; a zero suffix or an empty body an empty range), Oxtrope's choice: the start
 * is clamped to 0 and an empty range is a network error (RFC 9110 calls both unsatisfiable or whole).
 */
export function rangeOf(header: string, fullLength: number): [number, number] | null {
  const range = parseRange(header);
  if (range === null) return null;
  let [start, end] = range;
  if (start === null) {
    const suffix = end ?? 0;
    start = Math.max(fullLength - suffix, 0);
    end = fullLength - 1;
  } else {
    if (start >= fullLength) return null;
    if (end === null || end >= fullLength) end = fullLength - 1;
  }
  return end < start ? null : [start, end];
}

/**
 * The global `fetch`. A GET of `asset://` resolves to the file's bytes without `Content-Type` and is a runtime promise
 * under its URL until it settles; a GET of `blob:` resolves to the blob's bytes with `Content-Type` from `blob.type`
 * and `Content-Length` (Fetch, scheme fetch "blob"); a GET of `data:` resolves to the processor's body with its MIME
 * type as `Content-Type` (Fetch, scheme fetch "data", which checks no method and ignores `Range`: any method gets the
 * body, HEAD a null one; a URL the processor rejects is `OX_SCENE`). A `Range` header gives `206 Partial Content` with
 * `Content-Range` for `asset://` and `blob:`. Refusals are rejected `TypeError`s with an OX code, never a synchronous
 * throw: an unsupported address `OX_SCENE`, a bad request (another method on `asset://` or `blob:`, an unparsable
 * `Range` there, a GET with a body) `OX_USAGE`. An aborted signal rejects with `signal.reason`; after the response it
 * errors a body not yet read (Fetch "abort the fetch() call").
 */
export function makeFetch(session: FetchSession): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  // An async function: every refusal is a rejected promise, never a synchronous throw.
  return async (input, init) => {
    // The address first: one that is not a supported scene address is OX_SCENE; the blob: entry is looked up here, at
    // fetch time.
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let target: ReturnType<typeof sceneUrl>;
    try {
      target = sceneUrl(raw, "fetch");
    } catch (err) {
      throw asFetchError(raw, err);
    }
    // The Request constructor does Fetch's method normalization and argument checks: a bad request is OX_USAGE.
    let request: Request;
    try {
      request = new Request(input, init);
    } catch (err) {
      throw fetchError("OX_USAGE", `fetch: ${messageOf(err)}`, err);
    }
    const signal = request.signal;
    if (signal.aborted) throw signal.reason;
    const url = target.href;
    // Fetch's "data" scheme fetch checks no method; Oxtrope's asset:// and blob: take only GET.
    if (request.method !== "GET" && target.scheme !== "data") {
      throw fetchError("OX_USAGE", `fetch(${JSON.stringify(url)}): method ${request.method}: ${target.scheme}: takes only GET`);
    }
    const rangeHeader = request.headers.get("Range");

    let bytes: Promise<Uint8Array>;
    if (target.scheme === "asset") {
      try {
        // An invalid path throws here; a read error rejects.
        bytes = session.read_asset(target.rel).catch((err: unknown) => {
          throw asFetchError(url, err);
        });
      } catch (err) {
        throw asFetchError(url, err);
      }
    } else if (target.scheme === "data") {
      bytes = Promise.resolve(target.body);
    } else {
      bytes = target.blob.arrayBuffer().then((b) => new Uint8Array(b), (err: unknown) => {
        throw asFetchError(url, err);
      });
    }

    // The signal may abort while the read is in flight: the fetch then rejects with its reason at once.
    const ABORTED = Symbol("aborted");
    let onAbort = (): void => undefined;
    const aborted = new Promise<typeof ABORTED>((r) => {
      onAbort = () => {
        r(ABORTED);
      };
    });
    signal.addEventListener("abort", onAbort, { once: true });
    const settled = Promise.race([bytes, aborted]);
    if (target.scheme === "asset") void track(url, settled);
    let data: Uint8Array | typeof ABORTED;
    try {
      data = await settled;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
    // An abort in the same turn as the read's end still wins (TS narrowed `aborted` at the first check).
    if (data === ABORTED || isAborted(signal)) throw signal.reason;

    const headers: Record<string, string> = {};
    let status = 200;
    let statusText = "OK";
    let body = data;
    if (target.scheme === "blob") {
      headers["Content-Length"] = String(data.byteLength);
      headers["Content-Type"] = target.blob.type;
    }
    // Fetch's "data" scheme fetch: the MIME type as `Content-Type`, no `Content-Length`, and no `Range` handling.
    if (target.scheme === "data") headers["Content-Type"] = target.mimeType;
    if (rangeHeader !== null && target.scheme !== "data") {
      const range = rangeOf(rangeHeader, data.byteLength);
      if (range === null) {
        throw fetchError("OX_USAGE", `fetch(${JSON.stringify(url)}): Range ${JSON.stringify(rangeHeader)}: not a satisfiable single byte range`);
      }
      const [first, last] = range;
      body = data.subarray(first, last + 1);
      status = 206;
      statusText = "Partial Content";
      headers["Content-Length"] = String(body.byteLength);
      headers["Content-Range"] = `bytes ${String(first)}-${String(last)}/${String(data.byteLength)}`;
    }

    // After the response, an abort errors a body not yet read; the listener goes once the body is read. A HEAD
    // response has a null body (Fetch "main fetch").
    let errorBody = (): void => undefined;
    const stream = request.method === "HEAD" ? null : new ReadableStream<Uint8Array>({
      start(controller) {
        errorBody = () => {
          controller.error(signal.reason);
        };
        signal.addEventListener("abort", errorBody, { once: true });
      },
      pull(controller) {
        signal.removeEventListener("abort", errorBody);
        if (body.byteLength > 0) controller.enqueue(body);
        controller.close();
      },
      cancel() {
        signal.removeEventListener("abort", errorBody);
      },
    }, { highWaterMark: 0 });
    const response = new Response(stream, { status, statusText, headers });
    // Response.url is the request's URL without its fragment; `type` stays "default" (Oxtrope's choice).
    Object.defineProperty(response, "url", { value: url, enumerable: true });
    return response;
  };
}

// ---- FileReader (File API, "The FileReader API") ----

/** The XHR spec's `ProgressEventInit` (with `EventInit`); members of any type, converted per WebIDL. */
export interface ProgressEventInit {
  bubbles?: unknown;
  cancelable?: unknown;
  composed?: unknown;
  lengthComputable?: unknown;
  loaded?: unknown;
  total?: unknown;
}

/** WebIDL `unsigned long long` (no `[EnforceRange]`/`[Clamp]`): ToNumber, NaN and ±∞ to 0, truncated, modulo 2^64. */
function toUnsignedLongLong(value: unknown): number {
  const x = Number(value);
  if (!Number.isFinite(x)) return 0;
  const t = Math.trunc(x);
  const m = t % 2 ** 64;
  return m < 0 ? m + 2 ** 64 : m + 0;
}

/**
 * Oxtrope's own `ProgressEvent` (Node has none): the XHR interface, `lengthComputable` (WebIDL `boolean`),
 * `loaded` and `total` (WebIDL `unsigned long long`) from the init dictionary, defaults `false`, 0, 0. The global
 * `ProgressEvent`, for the events `FileReader` fires.
 */
export class ProgressEvent extends Event {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
  constructor(type: string, init: ProgressEventInit = {}) {
    super(type, { bubbles: Boolean(init.bubbles), cancelable: Boolean(init.cancelable), composed: Boolean(init.composed) });
    this.lengthComputable = Boolean(init.lengthComputable);
    this.loaded = init.loaded === undefined ? 0 : toUnsignedLongLong(init.loaded);
    this.total = init.total === undefined ? 0 : toUnsignedLongLong(init.total);
  }
}

/** WebIDL `DOMString`: ECMAScript ToString, which throws a TypeError for a Symbol. */
function toDOMString(value: unknown): string {
  if (typeof value === "symbol") throw new TypeError("cannot convert a Symbol to a string");
  return String(value);
}

type ReadType = "ArrayBuffer" | "BinaryString" | "Text" | "DataURL";
type ReaderEvent = "loadstart" | "progress" | "load" | "abort" | "error" | "loadend";
type Handler = ((this: FileReader, ev: Event) => unknown) | null;

/** Labels of the Encoding spec's replacement encoding: `TextDecoder` refuses them, the decode algorithm does not. */
const REPLACEMENT_LABELS = new Set([
  "csiso2022kr", "hz-gb-2312", "iso-2022-cn", "iso-2022-cn-ext", "iso-2022-kr", "replacement",
]);

/** Encoding "get an encoding": the encoding's name, or `null` for failure. */
function getEncoding(label: string): string | null {
  const trimmed = label.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "").toLowerCase();
  if (REPLACEMENT_LABELS.has(trimmed)) return "replacement";
  try {
    return new TextDecoder(trimmed).encoding;
  } catch {
    return null;
  }
}

/** Encoding "decode" with a fallback encoding: a BOM (UTF-8, UTF-16BE, UTF-16LE) decides first and is dropped. */
function decodeText(bytes: Uint8Array, fallback: string): string {
  let encoding = fallback;
  let start = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    encoding = "utf-8";
    start = 3;
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    encoding = "utf-16be";
    start = 2;
  } else if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    encoding = "utf-16le";
    start = 2;
  }
  // The replacement decoder: one U+FFFD for any input, nothing for none.
  if (encoding === "replacement") return bytes.length > 0 ? "�" : "";
  return new TextDecoder(encoding, { ignoreBOM: true }).decode(bytes.subarray(start));
}

/** Each byte as one code unit (the File API's binary string). */
function binaryString(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return out;
}

/** File API "package data". */
function packageData(bytes: Uint8Array, type: ReadType, mimeType: string, encodingName: string | undefined): ArrayBuffer | string {
  switch (type) {
    case "DataURL":
      // The blob's type when there is one, else a Data URL without a media type (`data:;base64,…`).
      return `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`;
    case "Text": {
      let encoding = encodingName === undefined ? null : getEncoding(encodingName);
      if (encoding === null && mimeType !== "") {
        const charset = parseMimeType(mimeType)?.parameters.get("charset");
        if (charset !== undefined) encoding = getEncoding(charset);
      }
      return decodeText(bytes, encoding ?? "utf-8");
    }
    case "ArrayBuffer":
      return bytes.slice().buffer;
    case "BinaryString":
      return binaryString(bytes);
  }
}

const concat = (chunks: readonly Uint8Array[], length: number): Uint8Array => {
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
};

/**
 * `FileReader` per the File API (`GLTFExporter` builds the `.glb` with it): the read operation over `blob.stream()`,
 * its events as `ProgressEvent`s fired from tasks (`setImmediate`, in order), so a handler set right after the call
 * still sees `loadstart`; `abort()` removes the read's queued tasks. Where the spec leaves a choice, Oxtrope's: one
 * `progress` per chunk read (the spec's "roughly 50ms" would make the event count depend on the clock), and every event
 * carries `loaded` = the bytes read when it was queued, `total` = `blob.size`, `lengthComputable = true`: the File
 * API's "fire a progress event" sets only `bubbles` and `cancelable` (both false) and leaves these fields open, while
 * its own example reads them.
 */
export class FileReader extends EventTarget {
  static readonly EMPTY = 0;
  static readonly LOADING = 1;
  static readonly DONE = 2;
  declare readonly EMPTY: 0;
  declare readonly LOADING: 1;
  declare readonly DONE: 2;

  #state: 0 | 1 | 2 = 0;
  #result: ArrayBuffer | string | null = null;
  #error: unknown = null;
  /** The read being processed; a new value terminates the previous one's algorithm. */
  #readId = 0;
  #loaded = 0;
  #total = 0;
  #stream: ReadableStreamDefaultReader<Uint8Array> | null = null;
  #tasks = new Set<NodeJS.Immediate>();
  #handlers = new Map<ReaderEvent, { fn: NonNullable<Handler>; handleEvent: (ev: Event) => void }>();

  get readyState(): 0 | 1 | 2 {
    return this.#state;
  }
  get result(): ArrayBuffer | string | null {
    return this.#result;
  }
  get error(): unknown {
    return this.#error;
  }

  get onloadstart(): Handler { return this.#handler("loadstart"); }
  set onloadstart(fn: Handler) { this.#setHandler("loadstart", fn); }
  get onprogress(): Handler { return this.#handler("progress"); }
  set onprogress(fn: Handler) { this.#setHandler("progress", fn); }
  get onload(): Handler { return this.#handler("load"); }
  set onload(fn: Handler) { this.#setHandler("load", fn); }
  get onabort(): Handler { return this.#handler("abort"); }
  set onabort(fn: Handler) { this.#setHandler("abort", fn); }
  get onerror(): Handler { return this.#handler("error"); }
  set onerror(fn: Handler) { this.#setHandler("error", fn); }
  get onloadend(): Handler { return this.#handler("loadend"); }
  set onloadend(fn: Handler) { this.#setHandler("loadend", fn); }

  readAsArrayBuffer(blob: Blob): void {
    this.#start(blob, "ArrayBuffer", undefined);
  }

  readAsBinaryString(blob: Blob): void {
    this.#start(blob, "BinaryString", undefined);
  }

  /** `encoding` is an optional `DOMString`: only `undefined` means none (`null` is the label "null"). */
  readAsText(blob: Blob, encoding?: string | null): void {
    this.#start(blob, "Text", encoding);
  }

  readAsDataURL(blob: Blob): void {
    this.#start(blob, "DataURL", undefined);
  }

  /** File API `abort()`. */
  abort(): void {
    if (this.#state !== 1) {
      this.#result = null;
      return;
    }
    this.#state = 2;
    this.#result = null;
    for (const task of this.#tasks) clearImmediate(task);
    this.#tasks.clear();
    this.#readId++;
    void this.#stream?.cancel().catch(() => undefined);
    this.#stream = null;
    this.#fire("abort", this.#loaded);
    if (!this.#loading()) this.#fire("loadend", this.#loaded);
  }

  /** Whether a read is in progress; a handler may have started a new one (then no `loadend` for the old one). */
  #loading(): boolean {
    return this.#state === 1;
  }

  #handler(type: ReaderEvent): Handler {
    return this.#handlers.get(type)?.fn ?? null;
  }

  /** HTML event handler attributes: the listener is added when first set, keeps its place, and goes with `null`. */
  #setHandler(type: ReaderEvent, fn: Handler): void {
    const entry = this.#handlers.get(type);
    if (typeof fn !== "function") {
      if (entry !== undefined) {
        this.#handlers.delete(type);
        this.removeEventListener(type, entry);
      }
      return;
    }
    if (entry !== undefined) {
      entry.fn = fn;
      return;
    }
    const created = { fn, handleEvent: (ev: Event): void => { created.fn.call(this, ev); } };
    this.#handlers.set(type, created);
    this.addEventListener(type, created);
  }

  #fire(type: ReaderEvent, loaded: number): void {
    this.dispatchEvent(new ProgressEvent(type, { loaded, total: this.#total, lengthComputable: true }));
  }

  /** Queues a task of read `id` on the file reading task source; it does nothing once that read is terminated. */
  #queue(id: number, task: () => void): void {
    const immediate = setImmediate(() => {
      this.#tasks.delete(immediate);
      if (this.#readId === id) task();
    });
    this.#tasks.add(immediate);
  }

  /** File API "read operation". */
  #start(blob: Blob, type: ReadType, encoding: unknown): void {
    // WebIDL argument conversion, in order: the Blob, then the optional DOMString.
    if (!(blob instanceof Blob)) throw new TypeError(`FileReader.readAs${type}: the argument is not a Blob`);
    const encodingName = encoding === undefined ? undefined : toDOMString(encoding);
    if (this.#state === 1) throw new DOMException("FileReader: a read is already in progress", "InvalidStateError");
    this.#state = 1;
    this.#result = null;
    this.#error = null;
    const id = ++this.#readId;
    this.#loaded = 0;
    this.#total = blob.size;
    const mimeType = blob.type;
    const stream = blob.stream().getReader();
    this.#stream = stream;
    const chunks: Uint8Array[] = [];
    const live = (): boolean => this.#readId === id;
    const end = (): void => {
      if (this.#stream === stream) this.#stream = null;
    };
    void (async () => {
      let first = true;
      for (;;) {
        let chunk: Awaited<ReturnType<typeof stream.read>>;
        try {
          chunk = await stream.read();
        } catch (err) {
          if (!live()) return;
          const loaded = this.#loaded;
          this.#queue(id, () => {
            end();
            this.#state = 2;
            this.#error = err;
            this.#fire("error", loaded);
            if (!this.#loading()) this.#fire("loadend", loaded);
          });
          return;
        }
        if (!live()) return;
        if (first) {
          first = false;
          this.#queue(id, () => { this.#fire("loadstart", 0); });
        }
        if (!chunk.done) {
          chunks.push(chunk.value);
          this.#loaded += chunk.value.byteLength;
          const loaded = this.#loaded;
          this.#queue(id, () => { this.#fire("progress", loaded); });
          continue;
        }
        const loaded = this.#loaded;
        this.#queue(id, () => {
          end();
          this.#state = 2;
          let result: ArrayBuffer | string;
          try {
            result = packageData(concat(chunks, loaded), type, mimeType, encodingName);
          } catch (err) {
            this.#error = err;
            this.#fire("error", loaded);
            if (!this.#loading()) this.#fire("loadend", loaded);
            return;
          }
          this.#result = result;
          this.#fire("load", loaded);
          if (!this.#loading()) this.#fire("loadend", loaded);
        });
        return;
      }
    })();
  }
}

for (const [name, value] of [["EMPTY", 0], ["LOADING", 1], ["DONE", 2]] as const) {
  Object.defineProperty(FileReader.prototype, name, { value, enumerable: true });
}
