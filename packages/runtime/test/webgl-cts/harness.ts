// A runner for one WebGL conformance test page (Khronos WebGL repository, pinned in scripts/webgl/webgl-cts.json)
// on Oxtrope's own `WebGL2RenderingContext`, without a browser: the page's scripts run in
// order in one `node:vm` context with the few DOM pieces the suite's helpers touch (elements by id, `<script>` text,
// canvases, `createElement`, timers, `XMLHttpRequest` over the checkout, images). The page's location carries
// `?webglVersion=2`, as the suite's harness gives it for a WebGL 2 run: the WebGL 1 pages under conformance/ then ask
// for a `webgl2` context. A canvas's `webgl2` context is a `WebGL2RenderingContext` over the session's
// binding; a page gets one context (one GPU session with a context per process), a second canvas asking for one gets null.
// A canvas is a `skia-canvas` canvas, Oxtrope's Canvas 2D, so its `2d` context draws and a canvas is an upload
// source; an `<img>` (`new Image()`, `createElement("img")`) decodes its `src` through the session's decoder into a
// `BareImage` before its `load` event; `ImageData` is Oxtrope's. A canvas that has the WebGL context is not
// an upload source (Oxtrope's context belongs to the stage, not to a canvas element); the runner marks such a
// page.
// Results come through the suite's own harness hook (`window.parent.webglTestHarness`).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import vm from "node:vm";
import type { Canvas as SkiaCanvas } from "skia-canvas";
import type { RenderSession, WebGl2Binding } from "../../native/index.js";
import { installCanvas } from "../../src/node/canvas.ts";
import { openFontRegistry } from "../../src/node/fonts.ts";
import { BareImage, installImages, loadImage } from "../../src/node/images.ts";
import { skiaCanvas } from "../../src/node/skia.ts";
import { createObjectURL } from "../../src/node/urls.ts";
import * as objects from "../../src/node/webgl/objects.ts";
import { WebGL2RenderingContext } from "../../src/node/webgl/context.ts";
import { CONTEXT_METHODS } from "../../src/node/webgl/idl.ts";

export interface PageResult {
  readonly passed: number;
  readonly failed: readonly string[];
  readonly finished: boolean;
  /** What the page asked for that the runner or the binding does not have (for choosing the subset): `webgl1` (a
   * WebGL 1 context; Oxtrope has WebGL 2 only), `second-context` (a context on a second canvas; one
   * per session), `webgl-canvas-source` (the WebGL canvas as an upload or drawing source), `webgl-canvas-export` (its `toDataURL`), `iframe`, `worker`, `image-error` (an
   * image the decoder refuses), `image-not-loaded` (an `<img>` used before it loaded), `image-srcset` (an `<img
   * srcset>`), `video` (a `<video>` element), or `not-built` (a method that throws `OX_USAGE`). */
  readonly needs: readonly string[];
  /** The `WebGL2RenderingContext` methods the page called on its context (for the coverage of the r186 calls,
   * webgl-cts-coverage.test.ts). */
  readonly calls: readonly string[];
}

/** The shared root of the conformance pages (`<checkout>/sdk/tests`). */
export const testsRoot = (checkout: string): string => join(checkout, "sdk/tests");

type Attrs = Record<string, string>;

/** The `<script>` and `<canvas>` elements of a page in order, the other elements with an `id`, and the body's
 * `onload` (the suite's pages are plain, regular HTML). */
const parsePage = (html: string): {
  scripts: { attrs: Attrs; text: string }[]; canvases: Attrs[];
  elements: { tag: string; id: string; text: string; attrs: Attrs }[];
  onload: string;
} => {
  const attrsOf = (s: string): Attrs => {
    const out: Attrs = {};
    for (const m of s.matchAll(/([\w-]+)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const key = m[1];
      if (key !== undefined) out[key.toLowerCase()] = m[3] ?? m[4] ?? m[5] ?? "";
    }
    return out;
  };
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].map((m) => ({
    attrs: attrsOf(m[1] ?? ""),
    text: m[2] ?? "",
  }));
  const canvases = [...html.matchAll(/<canvas\b([^>]*)>/gi)].map((m) => attrsOf(m[1] ?? ""));
  const withoutScripts = html.replace(/<script\b[\s\S]*?<\/script>/gi, "");
  const elements = [...withoutScripts.matchAll(/<(\w+)\b([^>]*)>([^<]*)/g)]
    .map((m) => {
      const attrs = attrsOf(m[2] ?? "");
      return { tag: m[1] ?? "", id: attrs.id ?? "", text: m[3] ?? "", attrs };
    })
    .filter((e) => !["canvas", "script"].includes(e.tag.toLowerCase()));
  const body = /<body\b([^>]*)>/i.exec(html);
  return { scripts, canvases, elements, onload: attrsOf(body?.[1] ?? "").onload ?? "" };
};

/** A DOM node with what the suite's helpers use: children, text, attributes, style, class list. */
class Node {
  readonly tagName: string;
  readonly children: Node[] = [];
  parentNode: Node | null = null;
  get childNodes(): Node[] {
    return this.children;
  }
  get firstChild(): Node | null {
    return this.children[0] ?? null;
  }
  get lastChild(): Node | null {
    return this.children.at(-1) ?? null;
  }
  get innerText(): string {
    return this.textContent;
  }
  set innerText(v: string) {
    this.textContent = v;
  }
  readonly style: Record<string, string> = {};
  readonly classList = { add: (): void => undefined, remove: (): void => undefined };
  id = "";
  innerHTML = "";
  textContent = "";
  /** A script's `text` is its text content (HTML §4.12.1). */
  get text(): string {
    return this.textContent;
  }
  set text(v: string) {
    this.textContent = v;
  }
  src = "";
  type = "";
  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }
  appendChild<T extends Node>(child: T): T {
    this.children.push(child);
    child.parentNode = this;
    this.onAppend?.(child);
    return child;
  }
  removeChild<T extends Node>(child: T): T {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    return child;
  }
  replaceChild(child: Node, old: Node): Node {
    const i = this.children.indexOf(old);
    if (i >= 0) this.children[i] = child;
    else this.children.push(child);
    child.parentNode = this;
    return old;
  }
  insertBefore<T extends Node>(child: T): T {
    return this.appendChild(child);
  }
  setAttribute(name: string, value: string): void {
    (this as unknown as Record<string, string>)[name] = value;
  }
  getAttribute(name: string): string | null {
    const v = (this as unknown as Record<string, unknown>)[name];
    return typeof v === "string" ? v : null;
  }
  addEventListener(): void {
    // No events in the runner.
  }
  removeEventListener(): void {
    // No events in the runner.
  }
  onAppend?: (child: Node) => void;
}

const skia = skiaCanvas();
// Oxtrope's 2D context: `drawImage` and `createPattern` take a `BareImage`.
installCanvas();

/** A canvas: Oxtrope's Canvas 2D (`skia-canvas` in CPU mode) with the DOM members the suite's helpers use; its
 * size is the drawing buffer's (WebGL 1.0 §2.2) once it has the WebGL context. */
class Canvas extends skia.Canvas {
  readonly tagName = "CANVAS";
  parentNode: Node | null = null;
  readonly style: Record<string, string> = {};
  id = "";
  #context: WebGL2RenderingContext | null = null;
  readonly #page: Page;
  constructor(page: Page) {
    super(300, 150, { gpu: false });
    this.#page = page;
  }
  get hasWebGl(): boolean {
    return #context in this && this.#context !== null;
  }
  /** The WebGL canvas has no image here (module docs): `"data:,"`, a broken image, which the suite's helpers only
   * show (`makeImageFromCanvas`); the page is marked, and a page that reads the export fails its checks. */
  override toDataURL(...args: Parameters<SkiaCanvas["toDataURL"]>): string {
    if (this.hasWebGl) {
      this.#page.needs.add("webgl-canvas-export");
      return "data:,";
    }
    return super.toDataURL(...args);
  }
  get clientWidth(): number {
    return this.width;
  }
  get clientHeight(): number {
    return this.height;
  }
  /** The drawing buffer follows the canvas's size (WebGL 1.0 §2.2). */
  _resized(): void {
    // skia-canvas's constructor sets the size before this class's fields exist.
    if (!(#context in this)) return;
    this.#context?._setDrawingBufferSize(Math.max(1, this.width), Math.max(1, this.height));
  }
  setAttribute(name: string, value: string): void {
    (this as unknown as Record<string, string>)[name] = value;
  }
  getAttribute(name: string): string | null {
    const v = (this as unknown as Record<string, unknown>)[name];
    return typeof v === "string" ? v : null;
  }
  addEventListener(): void {
    // No events in the runner.
  }
  removeEventListener(): void {
    // No events in the runner.
  }
  // `getContext` answers `webgl2` too, which skia-canvas's type does not: defined on the prototype.
  static {
    Object.defineProperty(Canvas.prototype, "getContext", {
      configurable: true,
      writable: true,
      value(this: Canvas, type: string): unknown {
        return this.#getContext(type);
      },
    });
  }
  #getContext(type: string): unknown {
    if (type === "2d") {
      const ctx = super.getContext("2d");
      if (!Object.hasOwn(ctx, "drawImage")) {
        // The WebGL canvas as a 2D drawing source: Oxtrope has no such canvas (module docs).
        const draw = ctx.drawImage.bind(ctx) as (...a: unknown[]) => void;
        Object.defineProperty(ctx, "drawImage", {
          configurable: true,
          value: (...args: unknown[]): void => {
            if (args[0] instanceof Canvas && args[0].hasWebGl) {
              this.#page.needs.add("webgl-canvas-source");
              throw new TypeError("the runner's WebGL canvas is not a drawing source");
            }
            draw(...args);
          },
        });
      }
      return ctx;
    }
    if (type === "webgl" || type === "experimental-webgl") this.#page.needs.add("webgl1");
    if (type !== "webgl2") return null;
    if (this.#context !== null) return this.#context;
    const ctx = this.#page.contextFor(this);
    this.#context = ctx;
    if (ctx !== null) {
      // A context made for this canvas starts with its size: drawing buffer, viewport and scissor box (WebGL 1.0
      // §5.14.4); the session's context was made at 300x150.
      const [w, h] = [Math.max(1, this.width), Math.max(1, this.height)];
      ctx._setDrawingBufferSize(w, h);
      ctx.viewport(0, 0, w, h);
      ctx.scissor(0, 0, w, h);
    }
    return ctx;
  }
}
for (const key of ["width", "height"] as const) {
  let proto: object | null = skia.Canvas.prototype;
  let base: PropertyDescriptor | undefined;
  while (proto !== null && base === undefined) {
    base = Object.getOwnPropertyDescriptor(proto, key);
    proto = Object.getPrototypeOf(proto) as object | null;
  }
  if (base?.get === undefined || base.set === undefined) throw new Error(`skia-canvas has no ${key} accessor`);
  const accessor = base;
  Object.defineProperty(Canvas.prototype, key, {
    configurable: true,
    get(this: Canvas): unknown {
      return accessor.get?.call(this);
    },
    set(this: Canvas, v: unknown): void {
      accessor.set?.call(this, Math.max(0, Math.floor(Number(v)) || 0));
      this._resized();
    },
  });
}

/**
 * An `<img>`: `src` is fetched from the checkout (or a `data:`/`blob:` URL), decoded by the session and
 * then the object is that `BareImage` (a proxy over it), with `load` or `error` after. Before it loads it answers
 * `complete = false` and its own fields.
 */
function makeImage(page: Page, fileOf: (url: string) => string, setTimer: (fn: () => void, ms: number) => void): object {
  const own: Record<string | symbol, unknown> = { complete: false, width: 0, height: 0, naturalWidth: 0, naturalHeight: 0 };
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  let image: BareImage | undefined;
  let src = "";
  const fire = (type: string, target: object): void => {
    const handler = own[`on${type}`];
    const event = { type, target, currentTarget: target };
    if (typeof handler === "function") (handler as (e: unknown) => void).call(target, event);
    for (const fn of listeners[type] ?? []) fn.call(target, event);
  };
  const proxy: object = new Proxy(own, {
    getPrototypeOf: () => BareImage.prototype,
    get: (target, key): unknown => {
      if (key === "src") return src;
      // An image that has not loaded: Oxtrope's images are always decoded, so only the runner has one.
      if (key === "handle" && image === undefined) page.needs.add("image-not-loaded");
      if (key === "addEventListener") return (type: string, fn: (e: unknown) => void): void => { (listeners[type] ?? (listeners[type] = [])).push(fn); };
      if (key === "removeEventListener") return (): void => undefined;
      if (key === "decode") return (): Promise<void> => new Promise((resolve) => { (listeners.load ?? (listeners.load = [])).push(() => { resolve(); }); });
      if (image !== undefined && key in image) return Reflect.get(image, key);
      return Reflect.get(target, key);
    },
    set: (target, key, value): boolean => {
      if (key !== "src") return Reflect.set(target, key, value);
      src = String(value);
      void (async (): Promise<void> => {
        // An empty `data:` URL (the WebGL canvas's export, above) is a broken image.
        if (src === "data:,") {
          setTimer(() => { fire("error", proxy); }, 0);
          return;
        }
        try {
          const url = /^(data|blob):/.test(src) ? src
            : createObjectURL(new Blob([readFileSync(fileOf(src))]));
          image = await loadImage(url);
        } catch {
          page.needs.add("image-error");
          setTimer(() => { fire("error", proxy); }, 0);
          return;
        }
        setTimer(() => { fire("load", proxy); }, 0);
      })();
      return true;
    },
  });
  return proxy;
}

class Page {
  readonly #binding: WebGl2Binding;
  #owner: Canvas | null = null;
  readonly needs = new Set<string>();
  readonly calls = new Set<string>();
  constructor(binding: WebGl2Binding) {
    this.#binding = binding;
  }
  contextFor(canvas: Canvas): WebGL2RenderingContext | null {
    if (this.#owner !== null && this.#owner !== canvas) {
      this.needs.add("second-context");
      return null;
    }
    this.#owner = canvas;
    const ctx = new WebGL2RenderingContext(this.#binding, canvas);
    // Each method the page calls is recorded (as `--gl-trace` names it), not one a method calls on itself
    // (`this.getParameter`): through a prototype of the page's own between the context and the class, so the
    // context's own properties stay as they are (`context-methods.js` lists them).
    const proto = WebGL2RenderingContext.prototype as unknown as Record<string, unknown>;
    const recording = Object.create(proto) as Record<string, unknown>;
    const calls = this.calls;
    let depth = 0;
    for (const name of [...CONTEXT_METHODS, "getExtension", "getSupportedExtensions"]) {
      const method = proto[name];
      if (typeof method !== "function") continue;
      Object.defineProperty(recording, name, {
        configurable: true,
        writable: true,
        value(this: unknown, ...args: unknown[]): unknown {
          if (depth === 0) calls.add(name);
          depth++;
          try {
            return (method as (...a: unknown[]) => unknown).apply(this, args);
          } finally {
            depth--;
          }
        },
      });
    }
    Object.setPrototypeOf(ctx, recording);
    // The WebGL canvas as an upload source: Oxtrope has no such canvas (module docs).
    for (const name of ["texImage2D", "texSubImage2D", "texImage3D", "texSubImage3D"] as const) {
      const method = ctx[name].bind(ctx) as (...a: unknown[]) => void;
      Object.defineProperty(ctx, name, {
        configurable: true,
        writable: true,
        value: (...args: unknown[]): void => {
          if (args.includes(canvas)) {
            this.needs.add("webgl-canvas-source");
            throw new TypeError("the runner's WebGL canvas is not an upload source");
          }
          method(...args);
        },
      });
    }
    return ctx;
  }
}

/**
 * Runs the page `file` (a path under `testsRoot`) with the session's WebGL binding, image decoder and fonts; resolves when the page reported it finished or
 * after `timeoutMs`.
 */
export async function runPage(
  root: string, file: string, session: RenderSession, timeoutMs = 20_000,
): Promise<PageResult> {
  const binding = session.gl();
  // The session's image decoder and fonts (canvas text), as `installRuntime` sets them up.
  installImages(session);
  openFontRegistry(session);
  const path = join(root, file);
  const html = readFileSync(path, "utf8");
  const { scripts, canvases, elements, onload } = parsePage(html);
  const page = new Page(binding);
  const failed: string[] = [];
  let passed = 0;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let done = false;

  // The page's URL: `http://localhost/` is `root`; scripts and `XMLHttpRequest` resolve against it.
  const location = new URL(`http://localhost/${relative(root, path)}?webglVersion=2`);
  const fileOf = (url: string): string => join(root, decodeURIComponent(new URL(url, location).pathname));
  const timers = new Set<NodeJS.Timeout>();
  const setTimer = (fn: unknown, ms?: number, ...args: unknown[]): NodeJS.Timeout => {
    const t = setTimeout(() => {
      timers.delete(t);
      if (done || typeof fn !== "function") return;
      try {
        (fn as (...a: unknown[]) => void)(...args);
      } catch (err) {
        failed.push(`uncaught in a timer: ${String(err)}`);
        finish();
      }
    }, ms);
    timers.add(t);
    return t;
  };
  const clearTimer = (t: NodeJS.Timeout | undefined): void => {
    if (t !== undefined) {
      clearTimeout(t);
      timers.delete(t);
    }
  };

  /** An element of the page: a node, a canvas or an image (by its `id`, and by tag). */
  const byId = new Map<string, Node | Canvas | object>();
  const scriptNodes: Node[] = [];
  for (const s of scripts) {
    const n = new Node("script");
    n.textContent = s.text;
    n.innerHTML = s.text;
    // No `type` and a `language` other than JavaScript (`x-shader/x-vertex`): not a script (HTML §4.12.1.1).
    n.type = s.attrs.type ?? (s.attrs.language !== undefined && !/javascript/i.test(s.attrs.language) ? s.attrs.language : "");
    n.src = s.attrs.src === undefined ? "" : new URL(s.attrs.src, location).href;
    if (s.attrs.id !== undefined) {
      n.id = s.attrs.id;
      byId.set(n.id, n);
    }
    scriptNodes.push(n);
  }
  const canvasNodes: Canvas[] = [];
  for (const a of canvases) {
    const c = new Canvas(page);
    canvasNodes.push(c);
    if (a.width !== undefined) c.width = Number(a.width);
    if (a.height !== undefined) c.height = Number(a.height);
    if (a.id !== undefined) {
      c.id = a.id;
      byId.set(c.id, c);
    }
  }
  const byTag = new Map<string, (Node | Canvas)[]>([["SCRIPT", scriptNodes], ["CANVAS", canvasNodes]]);
  for (const e of elements) {
    if (e.tag.toLowerCase() === "img") {
      const img = makeImage(page, fileOf, setTimer) as { src: string };
      if (e.attrs.src !== undefined) img.src = e.attrs.src;
      if (e.attrs.srcset !== undefined) page.needs.add("image-srcset");
      if (e.id !== "") byId.set(e.id, img);
      continue;
    }
    const n = new Node(e.tag);
    // A child page in an `<iframe>` is a second document; the runner has one.
    if (n.tagName === "IFRAME") page.needs.add("iframe");
    n.id = e.id;
    n.textContent = e.text;
    byTag.set(n.tagName, [...(byTag.get(n.tagName) ?? []), n]);
    if (e.id !== "" && !byId.has(e.id)) byId.set(e.id, n);
  }
  for (const id of ["description", "console"]) if (!byId.has(id)) byId.set(id, Object.assign(new Node("div"), { id }));

  const body = new Node("body");
  const find = (n: Node, pred: (n: Node) => boolean): Node | null => {
    for (const c of n.children) {
      if (pred(c)) return c;
      const d = find(c, pred);
      if (d !== null) return d;
    }
    return null;
  };
  const document = {
    title: "",
    body,
    documentElement: body,
    getElementById: (id: string): unknown => byId.get(id) ?? find(body, (n) => n.id === id),
    getElementsByTagName: (tag: string): unknown[] => byTag.get(tag.toUpperCase()) ?? [],
    createElement: (tag: string): unknown => {
      const t = tag.toLowerCase();
      if (t === "iframe") page.needs.add("iframe");
      // Oxtrope has no video element or decoder as a texture source.
      if (t === "video") page.needs.add("video");
      if (t === "img") return makeImage(page, fileOf, setTimer);
      return t === "canvas" ? new Canvas(page) : new Node(tag);
    },
    createTextNode: (text: string): Node => Object.assign(new Node("#text"), { textContent: text }),
    addEventListener: (): void => undefined,
    // `#id` selectors only (the suite's pages use no other).
    querySelector: (sel: string): unknown => (sel.startsWith("#") ? document.getElementById(sel.slice(1)) : null),
    querySelectorAll: (): Node[] => [],
  };
  const harness = {
    reportResults: (_url: string, success: boolean, msg: string, skipped?: boolean): void => {
      if (skipped === true) return;
      if (success) passed++;
      else failed.push(msg);
    },
    notifyFinished: (): void => {
      finish();
    },
  };
  const messageListeners: ((e: unknown) => void)[] = [];
  const loadListeners: (() => void)[] = [];
  /** `XMLHttpRequest` over the checkout (the suite loads shader sources and test lists with it): the file at the
   * URL's path under `root`, or status 404. A synchronous request completes in `send`, an asynchronous one in a
   * timer. */
  class XMLHttpRequest {
    readyState = 0;
    status = 0;
    responseText = "";
    response: unknown = "";
    responseType = "";
    onreadystatechange: (() => void) | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    #url = "";
    #async = true;
    open(_method: string, url: string, async = true): void {
      this.#url = url;
      this.#async = async;
      this.readyState = 1;
    }
    overrideMimeType(): void {
      // The runner reads every file as text.
    }
    setRequestHeader(): void {
      // No headers over a checkout.
    }
    send(): void {
      const file = fileOf(this.#url);
      const complete = (): void => {
        const found = file.startsWith(root) && existsSync(file);
        this.status = found ? 200 : 404;
        this.responseText = found ? readFileSync(file, "utf8") : "";
        this.response = this.responseText;
        this.readyState = 4;
        this.onreadystatechange?.();
        (found ? this.onload : this.onerror)?.();
      };
      if (this.#async) setTimer(complete, 0);
      else complete();
    }
  }
  const sandbox: Record<string, unknown> = {
    document,
    location,
    navigator: { userAgent: "Oxtrope" },
    // The page's console is silent; `OXTROPE_CTS_LOG=1` shows it (debugging a page).
    console: process.env.OXTROPE_CTS_LOG === "1" ? console : {
      log: (): void => undefined, error: (): void => undefined, warn: (): void => undefined, info: (): void => undefined,
      assert: (): void => undefined,
    },
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    setInterval: (): never => {
      throw new Error("setInterval is not in the runner");
    },
    // No compositor calls end_stage here. Submit each animation frame to ANGLE so commands
    // cannot accumulate across frames (including across a throughput test's two phases).
    // No wait for the GPU. Use the binding directly to keep page coverage independent.
    requestAnimationFrame: (fn: (t: number) => void): NodeJS.Timeout => setTimer(() => {
      fn(performance.now());
      binding.flush();
    }, 0),
    cancelAnimationFrame: clearTimer,
    performance,
    URL,
    URLSearchParams,
    XMLHttpRequest,
    TextEncoder,
    TextDecoder,
    // `postMessage` to the window: the suite's zero-delay timeout (`wtu.dispatchPromise`).
    addEventListener: (type: string, fn: unknown): void => {
      if (type === "message" && typeof fn === "function") messageListeners.push(fn as (e: unknown) => void);
      if (type === "load" && typeof fn === "function") loadListeners.push(fn as () => void);
    },
    removeEventListener: (): void => undefined,
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1080 },
    devicePixelRatio: 1,
    name: "",
    postMessage: (data: unknown): void => {
      setTimer(() => {
        // The page sees its window as the context's global object, not as `sandbox`.
        const source: unknown = vm.runInContext("globalThis", context);
        for (const fn of messageListeners) fn({ data, source, stopPropagation: (): void => undefined });
      }, 0);
    },
    WebGL2RenderingContext,
    ImageData: skia.ImageData,
    HTMLCanvasElement: Canvas,
    HTMLImageElement: BareImage,
    Image: function Image(): object {
      return makeImage(page, fileOf, setTimer);
    },
    Blob,
    // The suite's helpers read WebGL 1 constant names from it; Oxtrope has no WebGL 1 context.
    WebGLRenderingContext: WebGL2RenderingContext,
    ...objects,
    // The binding returns arrays of this realm; the page's `instanceof Float32Array` must hold for them.
    ArrayBuffer, SharedArrayBuffer, DataView, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array,
    Int32Array, Uint32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
    // The binding throws this realm's errors; the page's `e instanceof TypeError` must hold for them.
    TypeError, RangeError,
  };
  // Named access (HTML §7.3.3): an element with an id is a global of the window unless a global has the name.
  for (const [id, n] of byId) if (!(id in sandbox) && /^[A-Za-z_$][\w$]*$/.test(id)) sandbox[id] = n;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.parent = { webglTestHarness: harness };
  const context = vm.createContext(sandbox);

  const run = (code: string, name: string): void => {
    try {
      vm.runInContext(code, context, { filename: name });
    } catch (err) {
      failed.push(`uncaught in ${relative(root, name)}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  };
  const runScript = (n: Node): void => {
    if (n.src !== "") {
      const file = fileOf(n.src);
      run(readFileSync(file, "utf8"), file);
    } else if (n.type === "" || /^(text|application)\/(javascript|ecmascript)$/i.test(n.type)) {
      run(n.text, path);
    }
  };
  // `finishTest()` appends the post script to the body; it runs at once, as a browser runs a parser-free script.
  body.onAppend = (child): void => {
    if (child.tagName === "SCRIPT") runScript(child);
  };
  // A page's async `main` that throws rejects a promise nobody awaits: a failure of the page, not of the runner.
  const onRejection = (reason: unknown): void => {
    failed.push(`unhandled rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
    finish();
  };
  process.on("unhandledRejection", onRejection);
  for (const n of scriptNodes) runScript(n);
  // The load event after the parse: `<body onload>`, then the window's listeners.
  if (onload !== "") run(onload, path);
  for (const fn of loadListeners) {
    try {
      fn();
    } catch (err) {
      failed.push(`uncaught in a load listener: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    }
  }

  const timeout = new Promise<boolean>((resolve) => {
    const t = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
    void finished.then(() => {
      clearTimeout(t);
      resolve(true);
    });
  });
  const ok = await timeout;
  done = true;
  // Let a rejection of the page's last task arrive before the listener goes.
  await new Promise((r) => setImmediate(r));
  process.off("unhandledRejection", onRejection);
  for (const t of timers) clearTimeout(t);
  if (failed.some((f) => / is not built yet \(/.test(f))) page.needs.add("not-built");
  if (failed.some((f) => /\bWorker is not defined\b/.test(f))) page.needs.add("worker");
  return { passed, failed, finished: ok, needs: [...page.needs], calls: [...page.calls] };
}

/** The suite's version of a WebGL 2 run (`DEFAULT_CONFORMANCE_TEST_VERSION` of sdk/tests/webgl-conformance-tests.html). */
const SUITE_VERSION = "2.0.1";

const atLeast = (a: string, b: string): boolean => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
};

/** The pages of a `00_test_list.txt` tree (relative to `root`) that the suite's harness runs for WebGL 2.0.1: an
 * entry's `--min-version` (inherited from its list, default 1.0) at most the suite's version, its `--max-version`
 * (inherited) at least it (sdk/tests/js/webgl-test-harness.js, `getFileList`). */
export const listPages = (root: string, list: string, inherited: { min: string; max?: string } = { min: "1.0" }): string[] => {
  const out: string[] = [];
  const dir = dirname(list);
  for (const raw of readFileSync(join(root, list), "utf8").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("//")) continue;
    const args = line.split(/\s+/);
    let { min, max } = inherited;
    const names: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i] ?? "";
      if (a === "--min-version") min = args[++i] ?? min;
      else if (a === "--max-version") max = args[++i] ?? max;
      else if (!a.startsWith("--")) names.push(a);
    }
    const entry = join(dir, names.join(" "));
    if (entry.endsWith(".txt")) out.push(...listPages(root, entry, max === undefined ? { min } : { min, max }));
    else if (atLeast(SUITE_VERSION, min) && (max === undefined || atLeast(max, SUITE_VERSION))) out.push(entry);
  }
  return out;
};
