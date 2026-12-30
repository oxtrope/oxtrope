// The stage host of a run: draws the model's `Stage` nodes between `begin_stage` and `end_stage`, without React.
//
// - One `EGLContext` and one `THREE.WebGLRenderer` singleton per process, made at the first stage that needs a renderer
//   (the ANGLE context is made at the first `gl()`), over Oxtrope's `WebGL2RenderingContext`. Each stage key gets its
//   `StageRendererProxy`: the `renderer` of its draw context and the R3F `gl` of the React `<Stage>`, the same object
//   from the frontend's commit on (`stageRenderer`).
// - Stage state is data: `begin_stage` binds the stage's slot as the virtual FBO 0, then the host applies the node's
//   size, `dpr` and `toneMapping` to the singleton. The viewport, scissor box and scissor test are the stage's own:
//   kept from its last draw, set to the whole stage when its size changed, so every stage sees the renderer as its own
//   canvas would leave it.
// - The renderer's state members (clear color and alpha, `autoClear*`, `outputColorSpace`, `toneMappingExposure`,
//   clipping, sorting, `shadowMap`, …) are each stage's own: the singleton holds the state of the stage that touched it
//   last through its proxy; a stage's first access (or draw) saves the other stage's state and loads its own, a new
//   stage's being the singleton's construction values.
// - Reuse: `draw` is skipped and `end_stage` without `begin_stage` keeps the stage's previous frame when `dirty()` is
//   false and the node's size, `dpr` and `toneMapping` did not change; the grade is `end_stage`'s, so a new grade needs
//   no draw. A frame that does not follow the previous one draws every stage again. A key that leaves the tree is
//   `destroy_stage`d after the frame's stages are drawn: a shot end (`onShotEnd`), whose Governor level the loop runs
//   after the frame is submitted (`left()`).
// - Sub-frames: where `renderEnv().subFrames` is on, a node with `subFrames` is drawn once per sample inside its one
//   `begin_stage`/`end_stage` pair, at `frame − subFrameOffset(i, n, shutter)`, and never reuses its previous frame.
// - A stage's renderer is its own in a draw: any use of another stage's renderer during a stage's draw is `OX_USAGE`,
//   as it would swap the drawing stage's state out under its hooks.
// - `NoGpu` (`run --gpu=none`): no session calls; each key's renderer is a `NullRenderer`.
//
// Loaded by the loop after the loader hooks (it imports `@oxtrope/2d`).
import { parseColor, subFrameOffset, type Grade, type StageDrawContext, type StageFrameRef, type StageNode } from "@oxtrope/2d";
import type { GradeParams, RenderSession } from "../../native/index.js";
import type { RenderEnv } from "../core/env.ts";
import { sceneError, usageError } from "../core/errors.ts";
import { setPretenuring } from "./governor.ts";
import { NullRenderer } from "./null-renderer.ts";
import { drawStep, isDrawing } from "./stages.ts";
import { WebGL2RenderingContext } from "./webgl/context.ts";

type Three = typeof import("three");
type WebGLRenderer = InstanceType<Three["WebGLRenderer"]>;
type Vector4 = InstanceType<Three["Vector4"]>;
type Color = InstanceType<Three["Color"]>;

/**
 * The renderer's state members a stage sets for itself: every member of three r186's `WebGLRenderer` a scene sets
 * besides those the host applies from the node (size, pixel ratio, `toneMapping`, render target) and the viewport and
 * scissor (kept per draw, `Slot.view`). `clippingPlanes` is the stage's own array object.
 */
interface RendererState {
  autoClear: boolean;
  autoClearColor: boolean;
  autoClearDepth: boolean;
  autoClearStencil: boolean;
  sortObjects: boolean;
  clippingPlanes: unknown[];
  localClippingEnabled: boolean;
  toneMappingExposure: number;
  transmissionResolutionScale: number;
  outputColorSpace: string;
  clearColor: Color;
  clearAlpha: number;
  opaqueSort: unknown;
  transparentSort: unknown;
  shadowMap: { enabled: boolean; autoUpdate: boolean; needsUpdate: boolean; type: number };
  infoAutoReset: boolean;
  checkShaderErrors: boolean;
  onShaderError: unknown;
}

/** The singleton as the state code reads and writes it. */
interface StateRenderer {
  autoClear: boolean;
  autoClearColor: boolean;
  autoClearDepth: boolean;
  autoClearStencil: boolean;
  sortObjects: boolean;
  clippingPlanes: unknown[];
  localClippingEnabled: boolean;
  toneMappingExposure: number;
  transmissionResolutionScale: number;
  outputColorSpace: string;
  getClearColor(target: Color): Color;
  getClearAlpha(): number;
  setClearColor(color: Color, alpha: number): void;
  setOpaqueSort(method: unknown): void;
  setTransparentSort(method: unknown): void;
  shadowMap: RendererState["shadowMap"];
  info: { autoReset: boolean };
  debug: { checkShaderErrors: boolean; onShaderError: unknown };
}

/** The sort functions have no getter in three: the host tracks what was set through the proxies. */
interface Sorts {
  opaque: unknown;
  transparent: unknown;
}

function readState(r: StateRenderer, color: Color, sorts: Sorts): RendererState {
  const { enabled, autoUpdate, needsUpdate, type } = r.shadowMap;
  return {
    autoClear: r.autoClear, autoClearColor: r.autoClearColor, autoClearDepth: r.autoClearDepth, autoClearStencil: r.autoClearStencil,
    sortObjects: r.sortObjects, clippingPlanes: r.clippingPlanes, localClippingEnabled: r.localClippingEnabled,
    toneMappingExposure: r.toneMappingExposure, transmissionResolutionScale: r.transmissionResolutionScale,
    outputColorSpace: r.outputColorSpace, clearColor: r.getClearColor(color), clearAlpha: r.getClearAlpha(),
    opaqueSort: sorts.opaque, transparentSort: sorts.transparent, shadowMap: { enabled, autoUpdate, needsUpdate, type },
    infoAutoReset: r.info.autoReset, checkShaderErrors: r.debug.checkShaderErrors, onShaderError: r.debug.onShaderError,
  };
}

function writeState(r: StateRenderer, s: RendererState, sorts: Sorts): void {
  r.autoClear = s.autoClear;
  r.autoClearColor = s.autoClearColor;
  r.autoClearDepth = s.autoClearDepth;
  r.autoClearStencil = s.autoClearStencil;
  r.sortObjects = s.sortObjects;
  r.clippingPlanes = s.clippingPlanes;
  r.localClippingEnabled = s.localClippingEnabled;
  r.toneMappingExposure = s.toneMappingExposure;
  r.transmissionResolutionScale = s.transmissionResolutionScale;
  if (r.outputColorSpace !== s.outputColorSpace) r.outputColorSpace = s.outputColorSpace;
  r.setClearColor(s.clearColor, s.clearAlpha);
  r.setOpaqueSort(s.opaqueSort);
  r.setTransparentSort(s.transparentSort);
  sorts.opaque = s.opaqueSort;
  sorts.transparent = s.transparentSort;
  Object.assign(r.shadowMap, s.shadowMap);
  r.info.autoReset = s.infoAutoReset;
  r.debug.checkShaderErrors = s.checkShaderErrors;
  r.debug.onShaderError = s.onShaderError;
}

/** The parts of a renderer the host applies stage state through: the singleton's or a `NullRenderer`'s. */
interface StageRenderer {
  toneMapping: number;
  getPixelRatio(): number;
  setPixelRatio(value: number): void;
  getSize(target: InstanceType<Three["Vector2"]>): InstanceType<Three["Vector2"]>;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  getViewport(target: Vector4): Vector4;
  setViewport(x: number, y: number, width: number, height: number): void;
  getScissor(target: Vector4): Vector4;
  setScissor(x: number, y: number, width: number, height: number): void;
  getScissorTest(): boolean;
  setScissorTest(on: boolean): void;
  setRenderTarget(target: null): void;
}

/**
 * The stage's canvas (`renderer.domElement`, R3F's root element): an `EventTarget` outside any document, so code that
 * registers listeners on it (three's `OrbitControls`) works; a render has no input, so no event ever fires.
 * `getRootNode()` is the canvas itself (DOM: a node outside a document is its own root); `ownerDocument` is the
 * runtime's `document`. Its `width`/`height` are what the renderer writes; the drawing buffer is the stage's
 * (`begin_stage`).
 */
export class StageCanvas extends EventTarget {
  width: number;
  height: number;
  readonly style: Record<string, string> = {};
  constructor(width = 300, height = 150) {
    super();
    this.width = width;
    this.height = height;
  }
  getRootNode(): this {
    return this;
  }
  get ownerDocument(): unknown {
    return (globalThis as { document?: unknown }).document ?? null;
  }
}

/**
 * The size the stage draws at: its `width` × `height` rounded to whole px (`begin_stage` takes whole logical px, and
 * the drawing buffer is that times `dpr`). The 2D layer keeps the node's own box: the compositor scales the stage image
 * into it.
 */
const whole = (v: number): number => Math.round(v);

/** The node's props: those that decide reuse (`width`, `height`, `dpr`, `toneMapping`) and the grade. */
interface Props {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly toneMapping: "aces" | "none";
  readonly grade: GradeParams | null;
}

const sameGrade = (a: GradeParams | null, b: GradeParams | null): boolean =>
  a === b || (a !== null && b !== null && a.saturate === b.saturate && a.contrast === b.contrast &&
    a.vignette === b.vignette && a.lift === b.lift && a.lift_rgb.every((v, i) => v === b.lift_rgb[i]));

/** The props a stage frame is drawn with: the grade is applied by the compositor at each `end_stage`. */
const sameDraw = (a: Props, b: Props): boolean =>
  a.width === b.width && a.height === b.height && a.dpr === b.dpr && a.toneMapping === b.toneMapping;

/** One key twice in a frame is one stage frame: one `end_stage`, so one grade too. */
const sameProps = (a: Props, b: Props): boolean => sameDraw(a, b) && sameGrade(a.grade, b.grade);

/**
 * `Stage.grade` → `GradeParams` (defaults 1, 1, 0, 0, `#fff`; `liftColor` → `lift_rgb`, its alpha `a` scales the lift:
 * `lift = l·a`, a screen blend at opacity `l·a`). A value that is not a number, or a `liftColor` that is not a CSS
 * color, is the scene's (code 1); the ranges are `end_stage`'s.
 */
export function gradeParams(grade: Grade | undefined, where: string): GradeParams | null {
  if (grade === undefined) return null;
  if (typeof grade !== "object" || (grade as Grade | null) === null)
    throw sceneError(`${where}: grade must be an object, got ${JSON.stringify(grade)}`);
  const num = (name: keyof Omit<Grade, "liftColor">, fallback: number): number => {
    const v = grade[name];
    if (v === undefined) return fallback;
    if (typeof v !== "number") throw sceneError(`${where}: grade.${name} ${JSON.stringify(v)} is not a number`);
    return v;
  };
  const liftColor = grade.liftColor ?? "#fff";
  const c = typeof liftColor === "string" ? parseColor(liftColor) : null;
  if (c === null) throw sceneError(`${where}: grade.liftColor ${JSON.stringify(liftColor)} is not a CSS color`);
  return {
    saturate: num("saturate", 1), contrast: num("contrast", 1), vignette: num("vignette", 0), lift: num("lift", 0) * c.a,
    lift_rgb: [c.r, c.g, c.b],
  };
}

/** One stage key's state across frames. */
interface Slot {
  readonly key: string;
  readonly id: number;
  /** `renderer` of its draw context and R3F's `gl`. */
  readonly renderer: object;
  readonly canvas: StageCanvas;
  /** What `setSize`/`setPixelRatio` on its proxy set, overwritten from the node at each draw. */
  size: { width: number; height: number; pixelRatio: number };
  /** The props of its last draw; `null` before its first draw or after `destroy_stage`. */
  drawn: Props | null;
  /** Its last frame is held for reuse: false before its first `end_stage`, after a seek and after `destroy_stage`. */
  kept: boolean;
  /** Its renderer state while another stage's is in the singleton; `null`: a new stage's. */
  state: RendererState | null;
  /** The viewport, scissor box and scissor test its last draw left, in CSS px as three keeps them. */
  view: { viewport: number[]; scissor: number[]; scissorTest: boolean } | null;
  /** `begin_stage` was called since its last `destroy_stage`. */
  begun: boolean;
  /** Its frontend unmounted it for good (`releaseStage`): the slot goes at the next leave step. */
  unmounted: boolean;
}

/** The stage of a run: a `Still` session's GPU stages or the `NoGpu` dry run's `NullRenderer`s. */
export interface StageHostOptions {
  /** `null`: `NoGpu` (no `begin_stage`/`end_stage`). */
  readonly session: RenderSession | null;
  /** The project's `three`, or a lazy loader for it; `null` when it has none. */
  readonly three: Three | (() => Three | null) | null;
  readonly env: RenderEnv;
}

export class StageHost {
  readonly #session: RenderSession | null;
  readonly #getThree: () => Three | null;
  readonly #env: RenderEnv;
  readonly #slots = new Map<string, Slot>();
  #nextId = 1;
  #singleton: WebGLRenderer | null = null;
  /** The slot whose draw is running (its proxy may `render()`). */
  #active: Slot | null = null;
  /** The singleton's state members at construction: a new stage's. */
  #initial: RendererState | null = null;
  /** The slot whose renderer state is in the singleton. */
  #loaded: Slot | null = null;
  readonly #sorts: Sorts = { opaque: null, transparent: null };
  /** The frame of the last `draw`: a frame that does not follow it is a seek. */
  #last: number | null = null;
  /** The keys that left the tree in the last `draw`. */
  #left: string[] = [];

  constructor(options: StageHostOptions) {
    this.#session = options.session;
    const three = options.three;
    this.#getThree = typeof three === "function" ? three : () => three;
    this.#env = options.env;
  }

  /** Whether the stages draw on the GPU, so that textures are uploaded (`false`: `NoGpu`). */
  get uploads(): boolean {
    return this.#session !== null;
  }

  #requireThree(key: string): Three {
    const three = this.#getThree();
    if (three === null)
      throw usageError(`Stage ${key}: a stage draws with three.js, which the project does not have; install three in it`);
    return three;
  }

  /** The singleton, made at the first stage that needs it: the ANGLE context with it. */
  #renderer(three: Three, session: RenderSession): WebGLRenderer {
    if (this.#singleton !== null) return this.#singleton;
    const canvas = new StageCanvas();
    const context = new WebGL2RenderingContext(session.gl(), canvas);
    // The context's own attributes, so three's choices agree with what the context is.
    const parameters: Record<string, unknown> = {
      canvas, context, alpha: true, antialias: true, depth: true, stencil: true, premultipliedAlpha: true, preserveDrawingBuffer: false,
    };
    const singleton = new three.WebGLRenderer(parameters);
    this.#singleton = singleton;
    this.#initial = readState(singleton, new three.Color(), this.#sorts);
    return singleton;
  }

  /**
   * The singleton with the renderer state of `slot`: the state of the stage in it is saved, `slot`'s loaded (a new
   * stage's: the construction values, with its own `clippingPlanes` array).
   */
  #load(slot: Slot): void {
    if (this.#loaded === slot) return;
    const r = this.#singleton as unknown as StateRenderer | null;
    const initial = this.#initial;
    if (r === null || initial === null) return;
    const three = this.#requireThree(slot.key);
    const loaded = this.#loaded;
    if (loaded !== null) loaded.state = readState(r, new three.Color(), this.#sorts);
    const state = slot.state ?? { ...initial, clippingPlanes: [], clearColor: initial.clearColor.clone(), shadowMap: { ...initial.shadowMap } };
    writeState(r, state, this.#sorts);
    slot.state = null;
    this.#loaded = slot;
  }

  #slot(key: string): Slot {
    let slot = this.#slots.get(key);
    if (slot !== undefined) return slot;
    const three = this.#requireThree(key);
    // The first stage of a render that began without one.
    if (!this.used) setPretenuring(true);
    const canvas = new StageCanvas();
    const session = this.#session;
    const size = { width: canvas.width, height: canvas.height, pixelRatio: this.#env.dpr };
    const id = this.#nextId++;
    const renderer = session === null
      ? this.#guarded(key, new NullRenderer(three, canvas))
      : this.#proxy(key, this.#renderer(three, session), canvas, () => slot);
    slot = { key, id, renderer, canvas, size, drawn: null, kept: false, state: null, view: null, begun: false, unmounted: false };
    this.#slots.set(key, slot);
    return slot;
  }

  /**
   * The `StageRendererProxy` of one stage: (1) `render()` only in its own draw, `OX_USAGE` otherwise; (2)
   * `setSize`/`setPixelRatio` go to the stage state (and the size getters read it); (3) `dispose`, `forceContextLoss`,
   * `forceContextRestore` and `renderLists.dispose` are no-ops: the singleton outlives the stage, whose resources go
   * with `destroy_stage`. `domElement` is the stage's canvas. Everything else is the singleton's, with the stage's
   * renderer state loaded at each access (`#load`); `setOpaqueSort`/`setTransparentSort` are tracked, as three has no
   * getter for them.
   */
  /** Any use of stage `key`'s renderer during another stage's draw: `OX_USAGE`. */
  #own(key: string): void {
    const active = this.#active;
    if (active !== null && active.key !== key)
      throw usageError(
        `the renderer of Stage ${key} used in the draw of Stage ${active.key}: a stage's draw uses only its own renderer ` +
          "(StageDrawContext.renderer); another stage's would swap the drawing stage's renderer state out",
      );
  }

  /** `run --gpu=none`: the stage's `NullRenderer` under the same rule (`#own`), its methods bound to it. */
  #guarded(key: string, target: NullRenderer): object {
    const bound = new Map<string | symbol, unknown>();
    return new Proxy(target, {
      get: (t, p) => {
        this.#own(key);
        const v = Reflect.get(t, p, t) as unknown;
        if (typeof v !== "function" || p === "constructor") return v;
        let f = bound.get(p);
        if (f === undefined) {
          f = (v as (...args: unknown[]) => unknown).bind(t);
          bound.set(p, f);
        }
        return f;
      },
      set: (t, p, v) => {
        this.#own(key);
        return Reflect.set(t, p, v, t);
      },
    });
  }

  #proxy(key: string, target: WebGLRenderer, canvas: StageCanvas, slotOf: () => Slot | undefined): object {
    const noop = (): void => undefined;
    const state = (): Slot["size"] => {
      const s = slotOf();
      if (s === undefined) throw usageError(`Stage ${key}: its renderer is gone`);
      return s.size;
    };
    const load = (): void => {
      const s = slotOf();
      if (s !== undefined) this.#load(s);
    };
    const lists = new Proxy(target.renderLists, {
      get: (t, p) => (p === "dispose" ? noop : Reflect.get(t, p, t) as unknown),
    });
    const own: Record<string | symbol, unknown> = {
      render: (scene: unknown, camera: unknown): void => {
        if (!isDrawing() || this.#active?.key !== key)
          throw usageError(
            `renderer.render() of Stage ${key} outside its draw: a stage draws only when the frame loop draws it`,
          );
        load();
        target.render(scene as never, camera as never);
      },
      setOpaqueSort: (method: unknown): void => {
        load();
        target.setOpaqueSort(method as never);
        this.#sorts.opaque = method;
      },
      setTransparentSort: (method: unknown): void => {
        load();
        target.setTransparentSort(method as never);
        this.#sorts.transparent = method;
      },
      setSize: (width: number, height: number): void => {
        const s = state();
        s.width = width;
        s.height = height;
      },
      setPixelRatio: (value: number): void => {
        state().pixelRatio = value;
      },
      getSize: (out: { set(x: number, y: number): unknown }): unknown => out.set(state().width, state().height),
      getPixelRatio: (): number => state().pixelRatio,
      getDrawingBufferSize: (out: { set(x: number, y: number): unknown }): unknown => {
        const s = state();
        return out.set(whole(s.width) * s.pixelRatio, whole(s.height) * s.pixelRatio);
      },
      dispose: noop,
      forceContextLoss: noop,
      forceContextRestore: noop,
      renderLists: lists,
      domElement: canvas,
    };
    const bound = new Map<string | symbol, unknown>();
    return new Proxy(target, {
      get: (t, p) => {
        this.#own(key);
        if (Object.hasOwn(own, p)) return own[p];
        load();
        const v = Reflect.get(t, p, t) as unknown;
        if (typeof v !== "function") return v;
        let f = bound.get(p);
        if (f === undefined) {
          f = (v as (...args: unknown[]) => unknown).bind(t);
          bound.set(p, f);
        }
        return f;
      },
      set: (t, p, v) => {
        this.#own(key);
        load();
        return Reflect.set(t, p, v, t);
      },
    });
  }

  /** The renderer of the stage `key`: its draw context's `renderer`, from a frontend's commit on. */
  renderer(key: string): object {
    return this.#slot(key).renderer;
  }

  /**
   * The node's samples where `renderEnv().subFrames` is on, checked in every mode: `samples` an integer ≥ 1, `shutter`
   * finite frames ≥ 0; `null`: one draw without `sample`.
   */
  #samples(node: StageNode): { readonly n: number; readonly shutter: number } | null {
    const sub = node.subFrames;
    if (sub === undefined) return null;
    const { samples, shutter } = (typeof sub === "object" && (sub as unknown) !== null ? sub : {}) as Partial<typeof sub>;
    if (!(Number.isInteger(samples) && (samples ?? 0) >= 1 && typeof shutter === "number" && Number.isFinite(shutter) && shutter >= 0))
      throw sceneError(
        `Stage ${node.key}: subFrames ${JSON.stringify(sub)}: samples is an integer ≥ 1 and shutter ` +
          "finite frames ≥ 0",
      );
    // Checked in every mode; drawn only where sub-frames are on.
    return this.#env.subFrames ? { n: samples ?? 1, shutter } : null;
  }

  /** The node's props, checked: the size and `dpr` `begin_stage` takes, the grade `end_stage` takes. */
  #props(node: StageNode): Props {
    const where = `Stage ${node.key}`;
    const dpr = node.dpr ?? this.#env.dpr;
    if (!(Number.isInteger(dpr) && dpr >= 1)) throw sceneError(`${where}: dpr ${String(dpr)} is not an integer ≥ 1`);
    const { width, height } = node;
    if (!(Number.isFinite(width) && Number.isFinite(height) && width >= 0 && height >= 0))
      throw sceneError(`${where}: ${String(width)}×${String(height)}: width and height are finite px ≥ 0`);
    const toneMapping: string = node.toneMapping ?? "aces";
    if (toneMapping !== "aces" && toneMapping !== "none")
      throw sceneError(`${where}: toneMapping ${JSON.stringify(toneMapping)} is "aces" or "none"`);
    return { width: whole(width), height: whole(height), dpr, toneMapping, grade: gradeParams(node.grade, where) };
  }

  /** The singleton (or the stage's `NullRenderer`) set to the stage's state before its draw. */
  #apply(slot: Slot, props: Props): void {
    const three = this.#requireThree(slot.key);
    if (this.#session !== null) this.#load(slot);
    const r = (this.#session === null ? slot.renderer : this.#singleton) as StageRenderer;
    const { width, height, dpr } = props;
    slot.size = { width, height, pixelRatio: dpr };
    slot.canvas.width = width * dpr;
    slot.canvas.height = height * dpr;
    const v2 = new three.Vector2();
    r.getSize(v2);
    if (r.getPixelRatio() !== dpr || v2.x !== width || v2.y !== height) {
      r.setPixelRatio(dpr);
      r.setSize(width, height, false);
    }
    const resized = slot.drawn === null || slot.drawn.width !== width || slot.drawn.height !== height || slot.drawn.dpr !== dpr;
    if (resized || slot.view === null) {
      // A new size: the viewport and scissor box are the whole stage; the scissor test stays, off for a new stage (a
      // new canvas's).
      r.setViewport(0, 0, width, height);
      r.setScissor(0, 0, width, height);
      r.setScissorTest(slot.view?.scissorTest ?? false);
    } else {
      const [vx = 0, vy = 0, vw = 0, vh = 0] = slot.view.viewport;
      const [sx = 0, sy = 0, sw = 0, sh = 0] = slot.view.scissor;
      r.setViewport(vx, vy, vw, vh);
      r.setScissor(sx, sy, sw, sh);
      r.setScissorTest(slot.view.scissorTest);
    }
    r.setRenderTarget(null);
    r.toneMapping = props.toneMapping === "none" ? three.NoToneMapping : three.ACESFilmicToneMapping;
  }

  /** What the stage's draw left of the renderer's view state, for its next draw. */
  #keep(slot: Slot): void {
    const three = this.#requireThree(slot.key);
    const r = (this.#session === null ? slot.renderer : this.#singleton) as StageRenderer;
    const v = new three.Vector4();
    slot.view = {
      viewport: r.getViewport(v).toArray(), scissor: r.getScissor(v).toArray(), scissorTest: r.getScissorTest(),
    };
  }

  /**
   * Draws one frame: each `Stage` node in Z order, R3F's global effects around them (./stages.ts). Returns each node's
   * `StageFrameRef` (`NoGpu`: none). A key used twice in one frame must carry the same props: its one frame goes into
   * both layers.
   */
  draw(nodes: readonly StageNode[], frame: number, virtualNowMs: number): Map<StageNode, StageFrameRef> {
    const refs = new Map<StageNode, StageFrameRef>();
    const seen = new Map<string, { props: Props; ref: StageFrameRef | undefined }>();
    const session = this.#session;
    const steps: { draw(): void }[] = [];
    // A seek: no stage keeps its frame for reuse, each draws again (`begin_stage` unpins its held slot).
    if (this.#last !== null && frame !== this.#last + 1) for (const slot of this.#slots.values()) slot.kept = false;
    this.#last = frame;
    for (const node of nodes) {
      const key: unknown = node.key;
      if (typeof key !== "string" || key === "")
        throw usageError(`a Stage node needs a key, a non-empty string, got ${String(key)}`);
      if (typeof node.draw !== "function" || typeof node.dirty !== "function")
        throw usageError(`Stage ${node.key}: draw and dirty must be functions`);
      steps.push({
        draw: () => {
          const props = this.#props(node);
          const twice = seen.get(node.key);
          if (twice !== undefined) {
            if (!sameProps(twice.props, props))
              throw usageError(`Stage ${node.key} appears twice in the frame with other props: one key is one stage`);
            if (twice.ref !== undefined) refs.set(node, twice.ref);
            return;
          }
          const samples = this.#samples(node);
          const slot = this.#slot(node.key);
          // A sampled stage's picture spans (frame − shutter, frame], which its dirty() at the frame cannot vouch for:
          // it draws every frame.
          const reuse = samples === null && slot.kept && slot.drawn !== null && sameDraw(slot.drawn, props) && !node.dirty();
          if (!reuse) {
            if (session !== null) {
              session.begin_stage({ stage_id: slot.id, frame_index: frame, width: props.width, height: props.height, dpr: props.dpr });
              slot.begun = true;
            }
            this.#apply(slot, props);
            const ctx: StageDrawContext = {
              renderer: slot.renderer, buffer: { width: props.width * props.dpr, height: props.height * props.dpr },
              frame, timeMs: virtualNowMs,
            };
            this.#active = slot;
            try {
              if (samples === null) node.draw(ctx);
              // One draw per sample, oldest first, the last the frame itself; `timeMs` stays the frame's.
              else for (let i = 0; i < samples.n; i++)
                node.draw({ ...ctx, frame: frame - subFrameOffset(i, samples.n, samples.shutter), sample: { i, n: samples.n } });
            } finally {
              this.#active = null;
            }
            this.#keep(slot);
            slot.drawn = props;
          }
          const ref = session === null ? undefined : session.end_stage(slot.id, props.grade);
          slot.kept = true;
          if (ref !== undefined) refs.set(node, ref);
          seen.set(node.key, { props, ref });
        },
      });
    }
    drawStep(steps, virtualNowMs);
    // A key that left the tree: its GPU resources go; it draws anew if it comes back.
    this.#left = [];
    for (const slot of this.#slots.values()) {
      if (seen.has(slot.key)) continue;
      // Unmounted for good by its frontend: its record goes too, so a run's slots are the stages that may still draw.
      if (slot.unmounted) this.#slots.delete(slot.key);
      if (slot.drawn === null) continue;
      this.#left.push(slot.key);
      if (session !== null && slot.begun) session.destroy_stage(slot.id);
      slot.begun = false;
      slot.drawn = null;
      slot.kept = false;
      slot.view = null;
      // Its renderer state goes with it: back under its key, it is a new stage.
      slot.state = null;
      if (this.#loaded === slot) this.#loaded = null;
    }
    return refs;
  }

  /** The keys that left the tree in the last `draw`, `destroy_stage`d there: a shot end when any. */
  left(): readonly string[] {
    return this.#left;
  }

  /**
   * The frontend's stage `key` unmounted for good (not hidden by a Suspense boundary, whose stage keeps its renderer):
   * the stage leaves at the next `draw` as any key that left the tree (`destroy_stage`, a shot end), and its record is
   * dropped there. A key the host does not know: nothing to do.
   */
  release(key: string): void {
    const slot = this.#slots.get(key);
    if (slot !== undefined) slot.unmounted = true;
  }

  /**
   * The Governor's hard level: the singleton's `renderLists.dispose()`, called on the renderer itself (a stage's proxy
   * ignores it); three.js builds the lists again at the next draw. Nothing without a singleton.
   */
  disposeRenderLists(): void {
    this.#singleton?.renderLists.dispose();
  }

  /** Whether the run has made a stage, also one that has left. */
  get used(): boolean {
    return this.#nextId > 1;
  }

  /** How many stage records the host keeps (the stages that may still draw). */
  slotCount(): number {
    return this.#slots.size;
  }
}

let host: StageHost | null = null;

/** The driver: the stage host of the run (one render per process). */
export function setStageHost(h: StageHost | null): void {
  host = h;
}

/**
 * A frontend's stage `key` unmounted for good (`StageHost.release`); outside a render (the host gone) nothing to do.
 */
export function releaseStage(key: string): void {
  host?.release(key);
}

/**
 * The renderer of the stage `key`: the `StageRendererProxy` the loop hands its draw (`NullRenderer` in
 * `run --gpu=none`). For a frontend that needs it before the stages are drawn (R3F's `gl` at the commit); `OX_USAGE`
 * outside a render.
 */
export function stageRenderer(key: string): object {
  if (host === null) throw usageError(`Stage ${key}: a stage renders only inside a render (the frame loop)`);
  return host.renderer(key);
}
