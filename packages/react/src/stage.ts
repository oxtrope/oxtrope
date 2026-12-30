// The `<Stage>` host: the R3F binding of the model's `Stage` node. Each `<Stage>` owns an R3F root; the frontend commits it
// with the 2D tree and while the frame settles (`flushSync`), and its model node's `draw` advances it when the loop
// draws the stage, between `begin_stage` and `end_stage`. Its `gl` is the stage's renderer from the runtime's stage
// host (`stageRenderer`): the `StageRendererProxy` of the `WebGLRenderer` singleton in a render, the `NullRenderer` in
// `run --gpu=none`. `camera` goes to R3F; `shadows` is set on the renderer in each draw, since the singleton is shared
// (camera and shadows belong to the draw callback).
//
// Sub-frames: `useSubFrames` inside a `<Stage>` gives its model node `subFrames`; the loop then draws it once per
// sample, and each draw commits the stage's R3F root for the stage's frame − `subFrameOffset(i)` and calls the hooks'
// `onSample(i, n)`; the last sample (the frame itself) also advances the root. `dirty()` is true every frame, unless
// `<Stage propsOnly>`: then it is true when, since the stage's last draw, its `shadows` changed or its R3F root
// reported a change: R3F's `RootState.invalidate`, which R3F's reconciler calls on every mutation of the tree (props
// applied, an instance added, moved, removed, hidden, shown or rebuilt) and a scene may call itself, and a change of
// the root's state (its camera replaced, size, dpr). Changes made in a draw (the sample commits, `useFrame`) do not
// count: after the last sample the tree is at the frame again; a propsOnly stage with `useFrame` subscribers gets one
// warning.
//
// The root advances with the time of the frame its tree sees (`frame / fps`), not the frame's `virtualNowMs`, so R3F's
// clock under `<AtFrame>` is frozen with the frame and a frame equals that frame drawn alone.
import {
  Component, createContext, createElement, use, useContext, useEffect, useLayoutEffect, useMemo, useState,
  type ReactNode,
} from "react";
import { subFrameOffset, type Blend, type Grade, type StageDrawContext } from "@oxtrope/2d";
import { useContextBridge } from "its-fine";
import type { RenderProps, RootState } from "@react-three/fiber";
import { renderEnv } from "@oxtrope/runtime";
import {
  isReady, logWarning, releaseStage, reportFatal, sceneError, setGlobalEffects, stageRenderer, track, usageError,
} from "@oxtrope/runtime/frontend";
import { hasPendingWork } from "./pending.ts";
import { Ready } from "./ready.ts";
import { stageCanvases } from "./stage-canvases.ts";
import { commitDue, due, STAGE_TYPE, type StageHandle } from "./stages.ts";
import { FrameProvider, useFrame, useVideo } from "./time.ts";

type Fiber = typeof import("@react-three/fiber");
type Three = typeof import("three");
type Root = ReturnType<Fiber["createRoot"]>;

/** The type of `<Stage grade>`: the model's `Grade`. */
export type { Grade };

/** The props of `Stage`. */
export interface StageProps {
  /** The width in px, ≥ 0; the picture is drawn at whole px. */
  readonly width: number;
  /** The height in px, ≥ 0; the picture is drawn at whole px. */
  readonly height: number;
  /** Pixels drawn per px of the composition along each axis; default the `dpr` of `renderEnv()`. */
  readonly dpr?: 1 | 2;
  /** The camera, as the `camera` prop of React Three Fiber's `<Canvas>`: its settings, or a three.js camera. */
  readonly camera?: RenderProps<never>["camera"];
  /** Shadow maps, as the `shadows` prop of React Three Fiber's `<Canvas>`; default off. */
  readonly shadows?: RenderProps<never>["shadows"];
  /** How bright colors are brought into range: `"aces"` (the default, ACES filmic) or `"none"`. */
  readonly toneMapping?: "aces" | "none";
  /** A color grade over the finished picture of the stage; default none. */
  readonly grade?: Grade;
  /**
   * `true` keeps the last picture while no prop of the stage or of an element in it changes; default `false`, drawn every
   * frame. After any other change, call `useThree().invalidate()` in an effect.
   */
  readonly propsOnly?: boolean;
  /** How the stage blends with what lies under it; default `normal`. */
  readonly blend?: Blend;
  /**
   * The 3D scene, in React Three Fiber elements. Keep a geometry or texture that several components use in a `Map` of the
   * module, not in `useMemo`, and do not dispose of it when one of them unmounts.
   */
  readonly children?: ReactNode;
}

/** The size of a stage's drawing buffer. */
export interface StageBuffer {
  /** The stage's width in whole px, times its `dpr`. */
  readonly width: number;
  /** The stage's height in whole px, times its `dpr`. */
  readonly height: number;
}

const StageContext = createContext<StageBuffer | null>(null);

/** The size of the drawing buffer of the stage around it, for shaders and render targets. Outside a `Stage`: `OX_USAGE`. */
export function useStageBuffer(): StageBuffer {
  const buffer = useContext(StageContext);
  if (buffer === null) throw usageError("useStageBuffer() outside a <Stage>");
  return buffer;
}

// R3F and three are runtime peers resolved from the project, loaded at the first `<Stage>` under Suspense, so a scene
// without 3D needs neither. In parallel: the loader's `resolve` hook loads three whole at its first import, so R3F's
// CommonJS build never `require`s it half loaded. A root made with `createRoot` knows the three.js elements only after
// `extend(THREE)` (R3F's `Canvas` does the same).
interface Peers {
  readonly r3f: Fiber;
  readonly three: Three;
}
let peers: Promise<Peers> | undefined;
const loadPeers = (): Promise<Peers> =>
  (peers ??= track("module:@react-three/fiber", Promise.all([import("@react-three/fiber"), import("three")]).then(([r3f, three]) => {
    r3f.extend(three as unknown as Parameters<Fiber["extend"]>[0]);
    setGlobalEffects((type, t) => { r3f.flushGlobalEffects(type, t); });
    return { r3f, three };
  })));

/** The renderer members the binding sets in a draw (`shadowMap`) and calls once (`compile`, the warm-up). */
interface DrawRenderer {
  readonly shadowMap: { enabled: boolean; type: number; needsUpdate: boolean };
  compile(scene: unknown, camera: unknown): unknown;
}

/**
 * The `shadows` prop on the renderer's shadow map, as R3F defines the prop: `true` PCF, a name its type, an object the
 * map's own fields; a change sets `needsUpdate`. `true` and `"soft"` are `PCFShadowMap`: three r186 removed
 * `PCFSoftShadowMap` (its shadow map switches it to PCF with a warning at every render).
 */
function applyShadows(gl: DrawRenderer, shadows: StageProps["shadows"], three: Three): void {
  const map = gl.shadowMap;
  const was = { enabled: map.enabled, type: map.type };
  map.enabled = Boolean(shadows);
  if (typeof shadows === "boolean") map.type = three.PCFShadowMap;
  else if (typeof shadows === "string") {
    const types: Readonly<Record<string, number>> = {
      basic: three.BasicShadowMap, percentage: three.PCFShadowMap, soft: three.PCFShadowMap, variance: three.VSMShadowMap,
    };
    map.type = types[shadows] ?? three.PCFShadowMap;
  } else if (typeof shadows === "object") Object.assign(map, shadows);
  if (was.enabled !== map.enabled || was.type !== map.type) map.needsUpdate = true;
}

/** Changes the R3F roots reported so far (the frontend reads it to tell whether a frame is settled). */
let changes = 0;
export const r3fChanges = (): number => changes;

/** What a root's store gives the tracking: R3F's public `RootState` store (zustand). */
interface Store {
  getState(): RootState;
  setState(partial: Partial<RootState>): void;
  subscribe(listener: () => void): () => void;
}

/** One `<Stage>`'s R3F root on the stage's renderer. */
class StageRoot {
  readonly #fiber: Fiber;
  readonly #three: Three;
  readonly #root: Root;
  readonly #gl: DrawRenderer;
  #state: (() => RootState) | null = null;
  #shadows: StageProps["shadows"] = false;
  #compiled = false;
  #tracked = false;
  /** The root reported a change since `clear()`. */
  changed = true;

  constructor({ r3f, three }: Peers, key: string) {
    this.#fiber = r3f;
    this.#three = three;
    this.#gl = stageRenderer(key) as DrawRenderer;
    // three.js is silent for this call: R3F makes a `Clock` in it, whose deprecation warning no scene can act on.
    const print = three.getConsoleFunction();
    three.setConsoleFunction(() => undefined);
    try {
      // The stage's canvas: R3F's root key and root element.
      this.#root = r3f.createRoot((this.#gl as unknown as { domElement: HTMLCanvasElement }).domElement);
    } finally {
      three.setConsoleFunction(print);
    }
  }

  configure(props: StageProps, dpr: number): void {
    this.#shadows = props.shadows ?? false;
    void this.#root.configure({
      gl: this.#gl as never,
      size: { width: props.width, height: props.height, top: 0, left: 0 },
      dpr,
      frameloop: "never",
      ...(props.camera === undefined ? {} : { camera: props.camera }),
    });
  }

  /** By R3F's exported `_roots`, keyed by the stage's canvas. */
  pending(): boolean {
    const { domElement } = this.#gl as unknown as { domElement: HTMLCanvasElement };
    return hasPendingWork(this.#fiber._roots.get(domElement)?.fiber, "@react-three/fiber");
  }

  commit(element: ReactNode): void {
    this.#fiber.flushSync(() => {
      const store = this.#root.render(element) as unknown as Store;
      this.#state = store.getState.bind(store);
      // At the first `render`: R3F mounts synchronously inside it (`updateContainerSync`), so the mount itself is not
      // seen; that commit is the stage's first, which draws anyway (`StageSlot.drawn` is null). Later renders are
      // flushed at the end of `flushSync`, after the tracking is in place.
      if (!this.#tracked) {
        this.#tracked = true;
        this.#track(store);
      }
    });
  }

  /**
   * Tracks the root's changes: `RootState.invalidate`, which R3F calls for every mutation of the tree (with
   * `frameloop: "never"` R3F's own `invalidate` does nothing with it), wrapped through the store's public `setState`
   * (a portal's store copies it from the root's); and the store's own changes.
   */
  #track(store: Store): void {
    const mark = (): void => {
      changes++;
      this.changed = true;
    };
    const { invalidate } = store.getState();
    store.setState({
      invalidate: (frames?: number) => {
        mark();
        invalidate(frames);
      },
    });
    store.subscribe(mark);
  }

  /** Before the stage's first sample or its single draw: shadows and the first frame's warm-up. */
  prepare(): void {
    if (this.#state === null) return;
    const state = this.#state();
    applyShadows(this.#gl, this.#shadows, this.#three);
    if (!this.#compiled) {
      this.#compiled = true;
      this.#gl.compile(state.scene, state.camera);
    }
  }

  /**
   * The frame's own render on this stage's renderer: `advance` with the time of the frame the stage's tree sees
   * (in seconds, the unit of R3F's clock), so that clock is a function of that frame, under `<AtFrame>` too.
   */
  advance(seconds: number): void {
    if (this.#state === null) return;
    this.#fiber.advance(seconds, false, this.#state());
  }

  /** The canvases its next render will upload (./stage-canvases.ts). */
  canvases(): Iterable<unknown> {
    if (this.#state === null) return [];
    const { scene, camera } = this.#state();
    return stageCanvases(this.#three, scene, camera);
  }

  /** After the stage's draw: what changed until now is drawn. */
  clear(): void {
    this.changed = false;
  }

  /** Its `useFrame` subscribers: changes they make are invisible to `propsOnly`. */
  hasFrameSubscribers(): boolean {
    // R3F's `internal.subscribers` (typed in `RootState`, not documented): a rename loses only the warning.
    const internal = this.#state?.().internal as { subscribers?: unknown[] } | undefined;
    return (internal?.subscribers?.length ?? 0) > 0;
  }

  /**
   * Synchronously: R3F's unmount schedules its commits (effect cleanups, then the scene's disposal), which would
   * otherwise run after the call, at the end of a run after the session finished, so their GL deletes would reach no
   * context.
   */
  unmount(): void {
    this.#fiber.flushSync(() => {
      this.#root.unmount();
    });
  }
}

/** How `useSubFrames` samples a frame. */
export interface SubFrameSampling {
  /** The number of samples in a frame: an integer ≥ 1. */
  readonly samples: number;
  /** The time the samples are spread over, in frames before the current one: finite, ≥ 0. */
  readonly shutter: number;
}

/** One `useSubFrames` call: its latest arguments. */
interface Sampler {
  current: { readonly sampling: SubFrameSampling; readonly onSample: (i: number, n: number) => void };
}

/** `shadows` as drawn: a value, or an object's own fields. */
const sameShadows = (a: StageProps["shadows"], b: StageProps["shadows"]): boolean => {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object") return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = Object.keys(ra);
  return keys.length === Object.keys(rb).length && keys.every((k) => Object.is(ra[k], rb[k]));
};

let nextStage = 0;

/** What the frontend holds for one `<Stage>` (stable across renders); the root exists from the first commit. */
class StageSlot implements StageHandle {
  readonly key = `stage-${String(nextStage++)}`;
  root: StageRoot | null = null;
  element: ReactNode = null;
  /** Builds the stage's element with its tree at frame `at` (the same element structure for every frame). */
  build: (at: number) => ReactNode = () => null;
  /** The frame the stage's tree sees (its `<Stage>`'s `useFrame()`) and its `shadows`, at the last commit. */
  frame = 0;
  /** The composition's fps: the root's clock is `frame / fps` s. */
  fps = 30;
  /** The sampling of the draw in progress, fixed at its first sample (a subtree may unmount at a sample's frame). */
  #sampling: SubFrameSampling | null = null;
  shadows: StageProps["shadows"] = false;
  /** What the last draw drew; `null` before the first. */
  drawn: { readonly frame: number; readonly shadows: StageProps["shadows"] } | null = null;
  /** `<Stage propsOnly>`: `dirty()` is the tracking, not always true; `warned`: its `useFrame` warning is out. */
  propsOnly = false;
  #warned = false;
  /** The mounted `useSubFrames` calls of its tree, in mount order. */
  readonly samplers = new Set<Sampler>();

  commit(): void {
    due.delete(this);
    this.root?.commit(this.element);
  }

  pending(): boolean {
    return this.root?.pending() ?? false;
  }

  subFrames(): SubFrameSampling | undefined {
    let first: SubFrameSampling | undefined;
    for (const { current } of this.samplers) {
      const { samples, shutter } = current.sampling;
      if (first === undefined) first = { samples, shutter };
      else if (first.samples !== samples || first.shutter !== shutter)
        throw usageError(
          `<Stage>: two useSubFrames with different sampling (${JSON.stringify(first)} and ${JSON.stringify({ samples, shutter })}): ` +
            'the loop samples a stage one way',
        );
    }
    return first;
  }

  /**
   * Every frame by default; with `propsOnly`, a change the root reported since the last draw (its R3F tree, camera,
   * size, `dpr`, `invalidate()`) or of `shadows` (the host adds size, `dpr`, `toneMapping` and seeks).
   */
  dirty(): boolean {
    const { root, drawn } = this;
    if (!this.propsOnly) return true;
    return root === null || root.changed || drawn === null || !sameShadows(drawn.shadows, this.shadows);
  }

  /** The canvases its next draw may upload. */
  canvases(): Iterable<unknown> {
    return this.root?.canvases() ?? [];
  }

  /**
   * One draw of the loop: the frame's own (`advance`), or sample `i` of `n`: the root committed for `frame −
   * subFrameOffset(i)`, then each `onSample(i, n)`; the last sample, the frame itself, also advances the root.
   */
  draw(ctx: StageDrawContext): void {
    const root = this.root;
    if (root === null) return;
    const { sample } = ctx;
    if (sample === undefined) {
      root.prepare();
      root.advance(this.frame / this.fps);
      this.#drawn(root);
      return;
    }
    const { i, n } = sample;
    if (i === 0) {
      this.#sampling = this.subFrames() ?? null;
      root.prepare();
    }
    const sampling = this.#sampling;
    if (sampling === null) throw usageError(`<Stage>: sample ${String(i)} of ${String(n)} without a useSubFrames in its tree`);
    const at = this.frame - subFrameOffset(i, n, sampling.shutter);
    root.commit(this.build(at));
    // A draw does not settle: the tree must be ready at every sample's frame.
    if (!isReady())
      throw sceneError(
        `<Stage>: sample ${String(i)} of ${String(n)} (frame ${String(at)}) is not ready: a commit for a sample cannot wait ` +
          "(nothing loads while a stage is drawn); what it suspends on must be loaded at the frame itself",
      );
    // The samplers mounted at this sample's commit: one under a subtree not mounted at its frame is not called.
    for (const sampler of [...this.samplers]) sampler.current.onSample(i, n);
    if (i === n - 1) {
      this.#sampling = null;
      root.advance(this.frame / this.fps);
      this.#drawn(root);
    }
  }

  #drawn(root: StageRoot): void {
    this.drawn = { frame: this.frame, shadows: this.shadows };
    root.clear();
    if (this.propsOnly && !this.#warned && root.hasFrameSubscribers()) {
      this.#warned = true;
      logWarning(
        `<Stage propsOnly> (${this.key}) has useFrame subscribers: propsOnly does not see changes made in useFrame, so ` +
          "frames where only they change keep the previous picture; call useThree().invalidate() from an effect or the " +
          "commit when the value they read changes (a call inside useFrame does not count), or drop propsOnly",
      );
    }
  }
}

/** The stage whose tree a component is in, for `useSubFrames`. */
const SlotContext = createContext<StageSlot | null>(null);

/**
 * Samples the stage around it at several moments of one frame, for motion blur: for each sample the stage renders with an
 * earlier `useFrame()`, a fraction, and last with the frame itself. Drawing the samples and adding them up is your work, in
 * `onSample`, which is called only where `subFrames` of `renderEnv()` is on. Nothing may suspend in a sample, and all calls
 * in one stage must give the same sampling.
 *
 * @param sampling - The number of samples and the shutter time.
 * @param onSample - Called when the stage is at sample `i` of `n`, `i` from 0 to `n - 1`.
 *
 * @example Motion blur of a moving object
 * ```tsx
 * import { useMemo } from "react";
 * import { useFrame as useDraw, useThree } from "@react-three/fiber";
 * import { renderEnv, Stage, useFrame, useSubFrames, useVideo } from "@oxtrope/react";
 * import { AdditiveBlending, MeshBasicMaterial } from "three";
 *
 * const samples = 8;
 *
 * function Ball() {
 *   const frame = useFrame();
 *   const { gl, scene, camera } = useThree();
 *   const blurred = renderEnv().subFrames;
 *   // Each sample adds its share of the light.
 *   const material = useMemo(() => new MeshBasicMaterial({
 *     color: "#4a9eff", transparent: true, blending: AdditiveBlending, depthWrite: false,
 *     opacity: blurred ? 1 / samples : 1,
 *   }), [blurred]);
 *   useSubFrames({ samples, shutter: 0.5 }, (i) => {
 *     gl.autoClear = i === 0;
 *     gl.render(scene, camera);
 *     gl.autoClear = true;
 *   });
 *   // A priority of 1 turns off the stage's own drawing, which would draw over the samples.
 *   useDraw(() => {
 *     if (!blurred) gl.render(scene, camera);
 *   }, 1);
 *   return (
 *     <mesh position={[frame * 0.4 - 3, 0, 0]} material={material}>
 *       <sphereGeometry args={[0.5]} />
 *     </mesh>
 *   );
 * }
 *
 * export function MovingBall() {
 *   const { width, height } = useVideo();
 *   return <Stage width={width} height={height}><Ball /></Stage>;
 * }
 * ```
 */
export function useSubFrames(sampling: SubFrameSampling, onSample: (i: number, n: number) => void): void {
  const slot = useContext(SlotContext);
  if (slot === null) throw usageError('useSubFrames() outside a <Stage>');
  const [sampler] = useState((): Sampler => ({ current: { sampling, onSample } }));
  useLayoutEffect(() => {
    sampler.current = { sampling, onSample };
  });
  useLayoutEffect(() => {
    slot.samplers.add(sampler);
    return () => {
      slot.samplers.delete(sampler);
    };
  }, [slot, sampler]);
}

interface FatalState {
  readonly failed: boolean;
}

/** Inside the R3F root, whose own uncaught errors R3F only logs: an exception is a scene error (exit code 1). */
class Fatal extends Component<{ readonly children?: ReactNode }, FatalState> {
  override state: FatalState = { failed: false };

  static getDerivedStateFromError(): FatalState {
    return { failed: true };
  }

  override componentDidCatch(err: unknown): void {
    reportFatal(err);
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/**
 * A 3D scene in React Three Fiber, drawn into a box of the frame at the top left corner of its parent `Group`. Where the
 * scene draws nothing the box is transparent, so a `Rect` before the stage is its background. Animate the scene with this
 * package's `useFrame()`: in the hook of the same name in React Three Fiber, `clock.elapsedTime` is the time of the
 * frame, but `delta` depends on the frame drawn before.
 *
 * @example A turning cube
 * ```tsx
 * import { Stage, useFrame, useVideo } from "@oxtrope/react";
 *
 * export function Cube() {
 *   const { width, height } = useVideo();
 *   const frame = useFrame();
 *   return (
 *     <Stage width={width} height={height} camera={{ position: [0, 2, 5], fov: 45 }}>
 *       <ambientLight intensity={0.4} />
 *       <directionalLight position={[5, 5, 5]} />
 *       <mesh rotation={[0, frame * 0.03, 0]}>
 *         <boxGeometry args={[2, 2, 2]} />
 *         <meshStandardMaterial color="#4a9eff" />
 *       </mesh>
 *     </Stage>
 *   );
 * }
 * ```
 *
 * @example A 2D label that follows a 3D object
 * The position is state, set by an effect inside the stage, so the label is drawn with it in the same frame. A ref would
 * make the label lag behind.
 *
 * Outside the stage, a `useLayoutEffect` runs before the effects inside it and a `useEffect` after them: read a 3D object
 * there in a `useEffect`, and write what an effect inside the stage reads in a `useLayoutEffect`.
 * ```tsx
 * import { useLayoutEffect, useRef, useState } from "react";
 * import { useThree } from "@react-three/fiber";
 * import { Group, Stage, Text, useFrame, useVideo } from "@oxtrope/react";
 * import { Vector3, type Mesh } from "three";
 *
 * function Ball({ onMove }: { onMove: (x: number) => void }) {
 *   const frame = useFrame();
 *   const { camera, size } = useThree();
 *   const ball = useRef<Mesh>(null);
 *   useLayoutEffect(() => {
 *     if (ball.current === null) return;
 *     camera.updateMatrixWorld();
 *     const { x } = ball.current.getWorldPosition(new Vector3()).project(camera);
 *     onMove(((x + 1) / 2) * size.width);
 *   });
 *   return (
 *     <mesh ref={ball} position={[Math.sin(frame / 10) * 2, 0, 0]}>
 *       <sphereGeometry args={[0.5]} />
 *       <meshBasicMaterial color="#4a9eff" />
 *     </mesh>
 *   );
 * }
 *
 * export function LabelledBall() {
 *   const { width, height } = useVideo();
 *   const [x, setX] = useState(0);
 *   return (
 *     <>
 *       <Stage width={width} height={height}><Ball onMove={setX} /></Stage>
 *       <Group x={x}><Text text="Ball" font={{ size: 48 }} color="#ffffff" /></Group>
 *     </>
 *   );
 * }
 * ```
 */
export function Stage(props: StageProps): ReactNode {
  const loaded = use(loadPeers());
  const Bridge = useContextBridge();
  const [slot] = useState(() => new StageSlot());
  const frame = useFrame();
  const { propsOnly = false } = props;
  if (typeof propsOnly !== "boolean")
    throw sceneError(`<Stage propsOnly={${JSON.stringify(propsOnly)}}>: propsOnly is a boolean`);
  const { fps } = useVideo();
  const dpr = props.dpr ?? renderEnv().dpr;
  // The drawing buffer the loop gives the stage: whole px times `dpr`.
  const bw = Math.round(props.width) * dpr;
  const bh = Math.round(props.height) * dpr;
  const buffer = useMemo((): StageBuffer => ({ width: bw, height: bh }), [bw, bh]);
  // The tree at frame `at`: the frame itself in a commit, a sample's frame in a draw; one element structure, so a
  // sample commit re-renders the tree and never remounts it.
  const build = (at: number): ReactNode => createElement(
    Bridge, null,
    createElement(StageContext.Provider, { value: buffer }, createElement(SlotContext.Provider, { value: slot },
      createElement(Fatal, null, createElement(Ready, null, createElement(FrameProvider, { value: at }, props.children))))),
  );
  const element = build(frame);
  // Every commit of the host tree: the stage's next children and state; its root commits after (`due`).
  useLayoutEffect(() => {
    slot.root ??= new StageRoot(loaded, slot.key);
    slot.root.configure(props, dpr);
    slot.element = element;
    slot.build = build;
    slot.frame = frame;
    slot.fps = fps;
    slot.shadows = props.shadows ?? false;
    slot.propsOnly = propsOnly;
    due.add(slot);
  });
  // When state above it renders it, before the passive effects of the components above it (./stages.ts).
  useEffect(commitDue);
  // Unmount only on a real unmount: a Suspense boundary that hides the stage disconnects layout effects only.
  useEffect(() => () => {
    slot.root?.unmount();
    slot.root = null;
    // Gone for good: the host drops its record at the next frame's leave step, so slots stay bounded.
    releaseStage(slot.key);
  }, [slot]);
  // The model node's props and its box for the `Stage3d` layer (the native 2D backend places it at the parent box's
  // origin); a `style` goes along, for the backend to refuse with the element path (no primitive takes one).
  const { style } = props as { style?: unknown };
  return createElement(STAGE_TYPE, {
    stage: slot, width: props.width, height: props.height, dpr,
    ...(props.toneMapping === undefined ? {} : { toneMapping: props.toneMapping }),
    ...(props.grade === undefined ? {} : { grade: props.grade }),
    ...(props.blend === undefined ? {} : { blend: props.blend }),
    ...(style === undefined ? {} : { style }),
  });
}
