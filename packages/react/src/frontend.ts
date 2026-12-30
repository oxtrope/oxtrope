// The React frontend: the React `register` takes specs with `component` and wraps each into `scene(ctx)` for the
// `register` of `@oxtrope/runtime`, whose frame loop knows no React. The loop calls `scene` in passes: it waits for the
// promises a pass defers (`ctx.defer`) and asks again, until a pass defers none. A pass commits the outer tree with the
// host reconciler (`updateContainerSync` + `flushSyncWork`, then each `<Stage>`'s R3F root) and returns the committed
// host tree as the 2D model. How Suspense, `<Ready>` and React updates become deferred promises is this module's own
// business:
//
// - not ready (a mounted `<Ready>` fallback or a pending runtime promise): the pass defers a promise that resolves at
//   the next readiness change or when a promise React waits for settles (a suspended `use()`, a thrown promise: the
//   next pass's synchronous commit reveals the content without React's throttled retry). Seen by watching
//   `Promise.prototype.then` for React's own listeners, in its commits between passes too (state set in an effect may
//   suspend there); React's scheduling and other code's promises (R3F's `configure` makes one per commit) wake nothing,
//   so a waiting frame does not busy-loop;
// - the first ready pass after a pass that was not, the first pass of a frame, and a pass after React work was
//   scheduled since the previous one when a commit since that pass's commit mutated the host tree or an R3F tree
//   (`hostMutations()`, `r3fChanges()`): the pass defers a settled promise (dirty: asked again at once), so the passive
//   effects of content a pass revealed and of the state a callback set get a commit; a callback's update whose commit
//   changed nothing is no progress;
// - otherwise, a pass that leaves React state updates to do, in 2D or inside a `<Stage>` (set by its effects,
//   ./pending.ts; not transitions, nor what waits for a promise), defers a settled promise, so a chain of state ends in
//   its frame, however it goes between the two; and so does a pass that drew `Math.random` while more than the tree
//   rendered, for a whole one. At most `FOLLOW_LIMIT` in a row: an effect that sets new state at every render would
//   never end;
// - React work scheduled while the pass is open (a `requestAnimationFrame` callback's `setState`, run by the loop after
//   the commit) defers a settled promise into that pass. Seen as a call of the global `queueMicrotask`, through which
//   every React root schedules its work, looked up at call time (true for the host reconciler and R3F's bundled one); a
//   call by other code errs towards one more pass. Calls during the commit and until the end of its event-loop turn are
//   the commit's own (React schedules its post-commit work there) and do not count.
//
// A component renders once in a settled frame: a frame's first pass hands React new elements, so the whole tree
// renders; a later pass hands it the same ones, so React renders only what has work of its own (state set in an effect
// or a callback). A later pass renders the whole tree again in two cases:
//
// - a promise React waits for settled since the pass before began: this pass's commit reveals the content, not React's
//   own later retry, which nothing waits for under a scene's own Suspense (the frame is ready with its fallback);
// - `Math.random` was called since that pass began: the loop reseeds it for each pass, so a component that renders
//   alone would draw the values of the first ones of the tree.
//
// The spec's `dispose` unmounts the roots at the end of a run, so effects that hold timers release them.
import { createElement, useEffect, type ReactNode } from "react";
import { FiberProvider } from "its-fine";
import type { Node2D, PanelTransform, StageNode } from "@oxtrope/2d";
import { register as registerScenes, type CompositionSpec as SceneSpec, type SceneContext } from "@oxtrope/runtime";
import { isReady, logWarning, onChange, randomDraws, reportFatal, sourceSizes, usageError } from "@oxtrope/runtime/frontend";
import { createHost, type Host } from "./host-root.ts";
import { hostMutations } from "./reconciler.ts";
import { r3fChanges } from "./stage.ts";
import { hostToModel, type HostNode } from "./host.ts";
import { SourceSizes } from "./primitives.ts";
import { Ready } from "./ready.ts";
import { SHOT_TYPE } from "./shot.ts";
import { commitDue, commitPass, STAGE_TYPE, type StageHandle } from "./stages.ts";
import { FrameProvider, VideoProvider } from "./time.ts";

/** A function component; written as a method type so that specs with different props fit one `register` call. */
type Component<P> = { render(props: P): ReactNode | Promise<ReactNode> }["render"];

/**
 * A composition: what `oxtrope render` and `oxtrope still` can draw, by its `id`. Give each spec this type with its props,
 * as in the example at `register`; without it `metadata` and `audio` get `props` as a plain `object`.
 *
 * @typeParam P - The props of the component.
 * @interface
 */
export type CompositionSpec<P extends object = object> =
  Omit<SceneSpec<P>, "scene" | "dispose"> & {
    /** The function component that draws the composition. It gets the props. */
    readonly component: Component<P>;
  };

/**
 * The model node of a runtime host element: `<Shot>` (its `PanelTransform`) and `<Stage>` (the model's `Stage` node: its
 * handle's key, its props, `subFrames` from its `useSubFrames`, `draw` advancing its R3F root (a commit per sample),
 * `dirty()` whether it must be drawn again).
 */
function hostNode(node: HostNode, children: () => Node2D[]): Node2D | undefined {
  if (node.type === SHOT_TYPE) {
    const { x, y, scale, opacity } = node.props.panel as PanelTransform;
    return { kind: "Shot", transform: { x, y, scale }, opacity, children: children() };
  }
  if (node.type !== STAGE_TYPE) return undefined;
  const { stage, ...rest } = node.props;
  const handle = stage as StageHandle;
  const subFrames = handle.subFrames();
  const model: StageNode = {
    ...(rest as Omit<StageNode, "kind" | "key" | "draw" | "dirty" | "canvases">), kind: "Stage", key: handle.key,
    ...(subFrames === undefined ? {} : { subFrames }),
    draw: (ctx) => {
      handle.draw(ctx);
    },
    dirty: () => handle.dirty(),
    canvases: () => handle.canvases(),
  };
  return model;
}

/** The 2D model of a committed host tree (the image sizes its `Sprite`s read come along). */
export const modelOf = (nodes: readonly HostNode[]): ReturnType<typeof hostToModel> => hostToModel(nodes, { foreign: hostNode });

/** What one React scene keeps across passes and frames (one render per process). */
interface State {
  readonly host: Host;
  /** The frame of the last pass: a pass of another frame is that frame's first. */
  frame: number | undefined;
  /** The elements of the last pass that rendered the whole tree. */
  tree: ReactNode;
  /** A promise React waits for settled since the last pass began. */
  woken: boolean;
  /** `randomDraws()` when the last pass began, or when it ended if the next need not draw again. */
  draws: number;
  /** The last pass was ready. */
  wasReady: boolean;
  /** `queueMicrotask` was called since the last pass's commit ended. */
  scheduled: boolean;
  /** The host and R3F mutations counted when the last pass's commit ended. */
  mutations: number;
  /** The passes asked for in a row only because React had state updates left (`FOLLOW_LIMIT`). */
  follows: number;
  /** The warning at `FOLLOW_LIMIT` is out. */
  warned: boolean;
  /** The context of the open pass (until the next commit starts). */
  ctx: SceneContext | null;
  /** Resolves the deferred promise of the last pass that was not ready. */
  wake: (() => void) | null;
}

/**
 * The commit of a pass, until the end of its event-loop turn: `queueMicrotask` calls in it are the commit's own and do
 * not count. `commits` tells a stale end of the window (of an earlier pass) from the current one.
 */
let committing = false;
let commits = 0;

/**
 * An effect that sets new state at every render never comes to rest: its frame is drawn after this many passes, with a
 * warning. A frame that settles stops by itself, so the limit costs it nothing: it is well above a chain that a scene
 * could have on purpose (a size that an effect fits to its box step by step), and each pass renders only what changed.
 */
const FOLLOW_LIMIT = 200;

/** React's ping and retry listeners: one bound function for both outcomes. Another promise that looks so costs one more render. */
const wakesReact = ([done, failed]: readonly unknown[]): boolean =>
  typeof done === "function" && done === failed && done.name.startsWith("bound ");

/**
 * Watches, until the returned function is called, the global `queueMicrotask` and the promises React waits for: its
 * commits between two passes subscribe to some too, so `then` is watched for the whole render. One React scene renders
 * per process.
 */
function watch(s: State): () => void {
  const g = globalThis as { queueMicrotask: (task: () => void) => void };
  const { queueMicrotask } = g;
  g.queueMicrotask = (task) => {
    if (!committing && !s.scheduled) {
      s.scheduled = true;
      s.ctx?.defer(Promise.resolve());
    }
    queueMicrotask(task);
  };
  const proto = Promise.prototype as unknown as { then: (...args: unknown[]) => unknown };
  const then = Reflect.get<typeof proto, "then">(proto, "then");
  const pinging = new WeakSet<object>();
  const ping = (): void => {
    s.woken = true;
    s.wake?.();
  };
  proto.then = function (this: object, ...args: unknown[]): unknown {
    if (wakesReact(args) && !pinging.has(this)) {
      pinging.add(this);
      Reflect.apply(then, this, [ping, ping]);
    }
    return Reflect.apply(then, this, args);
  };
  return () => {
    g.queueMicrotask = queueMicrotask;
    proto.then = then;
  };
}

/** First in the tree, so the stages of a pass are committed before every other passive effect (./stages.ts). */
function Stages(): null {
  useEffect(commitDue);
  return null;
}

/**
 * `component` as the spec's `scene`, one host root per spec made at its first pass, and the spec's `dispose`: it
 * unmounts that root and, through `<Stage>`'s cleanup, its R3F roots.
 */
export function reactScene<P extends object>(
  component: Component<P>,
): { scene: (ctx: SceneContext<P>) => Node2D[]; dispose: () => void } {
  let state: State | null = null;
  let unwatch = (): void => undefined;
  const sizes = (src: string) => sourceSizes().get(src);
  const tree = (ctx: SceneContext<P>): ReactNode =>
    createElement(FiberProvider, null, createElement(Stages),
      createElement(SourceSizes, { value: sizes }, createElement(VideoProvider, { value: ctx.video },
        createElement(FrameProvider, { value: ctx.frame },
          createElement(Ready, null, createElement(component as (p: P) => ReactNode, ctx.props))))));

  const scene = (ctx: SceneContext<P>): Node2D[] => {
    if (state === null) {
      const made: State = {
        host: createHost(reportFatal), frame: undefined, tree: null, woken: false, draws: 0, wasReady: false, scheduled: false,
        mutations: 0, follows: 0, warned: false, ctx: null, wake: null,
      };
      state = made;
      unwatch = watch(made);
    }
    const s: State = state;
    s.wake?.();
    const first = s.frame !== ctx.frame;
    const scheduled = s.scheduled;
    const draws = randomDraws();
    // Otherwise the same elements: React renders only what has work of its own.
    if (first || s.woken || draws !== s.draws) s.tree = tree(ctx);
    s.frame = ctx.frame;
    s.woken = false;
    s.draws = draws;
    s.ctx = null;
    committing = true;
    const commit = ++commits;
    // A commit between the passes left effects, or state is set that nothing rendered yet: more than the tree renders.
    let left: boolean;
    try {
      left = s.host.flush() || s.host.pending();
      commitPass(() => { s.host.render(s.tree); }, () => s.host.stages());
    } finally {
      // The window ends after this turn: React's post-commit microtasks and the work they queue are the commit's.
      setImmediate(() => {
        if (commit === commits) committing = false;
      });
    }
    // Progress after scheduled work: a commit since the last pass's commit (React's own, or this pass's) mutated the
    // host tree or an R3F tree.
    const count = hostMutations() + r3fChanges();
    const changed = first || (scheduled && count !== s.mutations);
    s.mutations = count;
    s.scheduled = false;
    // `Math.random` gives a component the draw of its place in the tree when the whole tree renders once, and nothing
    // else: after any other pass that drew, a whole one again.
    const redraw = left && randomDraws() !== draws;
    // What this pass's effects set, the next one commits.
    const follow = redraw || s.host.pending();
    s.ctx = ctx;
    if (!isReady()) {
      s.wasReady = false;
      s.follows = 0;
      ctx.defer(new Promise<void>((resolve) => {
        const off = onChange(() => {
          s.wake?.();
        });
        s.wake = () => {
          off();
          s.wake = null;
          resolve();
        };
      }));
    } else if (!s.wasReady || changed) {
      s.wasReady = true;
      s.follows = 0;
      ctx.defer(Promise.resolve());
    } else if (follow && s.follows < FOLLOW_LIMIT) {
      s.follows++;
      // The draws of this pass are right: the next one gives React the same elements.
      if (!redraw) s.draws = randomDraws();
      ctx.defer(Promise.resolve());
    } else {
      if (follow && !s.warned) {
        s.warned = true;
        logWarning(
          `frame ${String(ctx.frame)}: an effect sets new state at every render: after ${String(FOLLOW_LIMIT)} passes in a row the ` +
            "frame is drawn as it is, and it may depend on the frame drawn before it; set the state only when its value " +
            "changes, or compute it from the frame (said once a render)",
        );
      }
      s.follows = 0;
    }
    return modelOf(s.host.nodes).nodes;
  };
  const dispose = (): void => {
    const s = state;
    if (s === null) return;
    state = null;
    s.wake?.();
    s.ctx = null;
    try {
      s.host.unmount();
    } finally {
      unwatch();
    }
  };
  return { scene, dispose };
}

/**
 * Makes compositions known to the engine. Call it in the entry file, outside components. An `id` used twice, or a size,
 * rate or length that is not an integer > 0, is `OX_SCENE`.
 *
 * @param specs - The compositions, in the order `oxtrope compositions` lists them.
 *
 * @example An entry file
 * ```tsx
 * import {
 *   type CompositionSpec, Group, Rect, register, Sprite, staticFile, Text, useFrame, useVideo,
 * } from "@oxtrope/react";
 *
 * interface Props { title: string; seconds: number }
 *
 * function Intro({ title }: Props) {
 *   const frame = useFrame();
 *   const { width } = useVideo();
 *   const shown = Math.min(1, frame / 20); // fades in over 20 frames
 *   return (
 *     <>
 *       <Rect fill="#101828" />
 *       <Group x={80} y={80} w={320} h={180} clip={{ radius: 16 }}>
 *         <Sprite src={staticFile("photo.png")} fit="cover" />
 *       </Group>
 *       <Group x={80} y={320} opacity={shown}>
 *         <Text text={title} font={{ size: 96, weight: 700 }} color="#ffffff" wrap={width - 160} />
 *       </Group>
 *     </>
 *   );
 * }
 *
 * const intro: CompositionSpec<Props> = {
 *   id: "Intro",
 *   component: Intro,
 *   width: 1920,
 *   height: 1080,
 *   fps: 30,
 *   durationInFrames: 150,
 *   defaultProps: { title: "Hello", seconds: 5 },
 *   metadata: (props) => ({ durationInFrames: props.seconds * 30 }),
 *   // Fades out over the fifth second.
 *   audio: () => [{ src: staticFile("music.mp3"), volume: [[120, 1], [150, 0]] }],
 * };
 *
 * register([intro]);
 * ```
 */
export function register(specs: readonly CompositionSpec[]): void {
  for (const spec of specs as readonly Partial<CompositionSpec & SceneSpec>[]) {
    if (typeof spec.component !== "function") {
      const id = typeof spec.id === "string" ? spec.id : "?";
      throw usageError(
        spec.scene === undefined
          ? `composition ${id}: component must be a function component`
          : `composition ${id}: a spec with scene is not a React spec; register it with @oxtrope/runtime's register`,
      );
    }
    // The frontend owns `scene` and `dispose` of a component spec: a given one is refused, not overwritten.
    for (const key of ["scene", "dispose"] as const)
      if (spec[key] !== undefined)
        throw usageError(`composition ${String(spec.id)}: a component spec has no ${key}; @oxtrope/react derives it from component`);
  }
  registerScenes(specs.map((spec): SceneSpec => {
    const { component, ...rest } = spec;
    const { scene, dispose } = reactScene(component);
    return { ...rest, scene, dispose };
  }));
}
