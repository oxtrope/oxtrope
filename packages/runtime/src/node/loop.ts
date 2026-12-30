// The React-free frame loop behind the frontend seam. For each frame: settling (pass after pass of `scene(ctx)`, each
// followed by the drain of the `requestAnimationFrame` queue, until a pass is clean), the shot check on the model,
// drawing (the model's `Stage` nodes) and submitting (`submit_packet`) with the packet of the same model, built once
// per pass. `Math.random` is reseeded by the loop: before each pass (`c`), each drain (`r`) and drawing (`d`).
//
// The loop imports no React. The driver loads it after the loader hooks, as it loads every module that imports
// `@oxtrope/2d`, so the loop and the frontends share one `@oxtrope/2d`.
import { hrtime } from "node:process";
import { shotPanels, type Node2D, type Packet, type StageNode } from "@oxtrope/2d";
import type { RenderEnv } from "../core/env.ts";
import { sceneError, setErrorFrame, usageError } from "../core/errors.ts";
import { forgetKeys, pendingPromises, readiness, repeats } from "../core/readiness.ts";
import type { CompositionSpec, SceneContext, VideoConfig } from "../core/register.ts";
import { animationFramesQueued, clearAnimationFrames, runAnimationFrames, setFramePhase } from "./animation-frames.ts";
import { beginAhead, dropAhead, readAhead } from "./canvas-ahead.ts";
import { countCanvases, endCanvases } from "./canvas-unused.ts";
import { readbackEnd, readbackStart } from "./engine-timers.ts";
import { setVirtualNow } from "./globals.ts";
import type { PacketBuilder, SourceSizeCache } from "./packet.ts";
import { seedFrame } from "./random.ts";
import type { StageHost } from "./stage-host.ts";
import { throwIfFatal } from "./stages.ts";
import { throwIfFailed, type Failure } from "./failure.ts";

const nowMs = (): number => Number(hrtime.bigint()) / 1e6;

/** One turn of the event loop: microtasks, I/O, Scheduler work queued with `setImmediate`. */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Resolves when one of `promises` settles (`true`), at a session failure or after `ms` (`false`); leaves nothing
 * behind.
 */
function waitForAny(promises: readonly Promise<unknown>[], failure: Failure, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (settled: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      failure.wake = null;
      resolve(settled);
    };
    const timer = setTimeout(() => { finish(false); }, ms);
    failure.wake = () => { finish(false); };
    for (const p of promises) p.then(() => { finish(true); }, () => { finish(true); });
  });
}

/** A deferred promise and what became of it. */
interface Deferred {
  readonly promise: Promise<unknown>;
  settled: boolean;
  error: { readonly reason: unknown } | null;
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as { then?: unknown }).then === "function";

/** The scene tree of a pass as a list of nodes; anything but a node object or a list of them is `OX_USAGE`. */
function treeOf(id: string, tree: unknown): readonly Node2D[] {
  if (Array.isArray(tree)) return tree as readonly Node2D[];
  if (typeof tree === "object" && tree !== null) return [tree as Node2D];
  throw usageError(`composition ${id}: scene(ctx) must return the 2D model (a node or a list of nodes), got ${String(tree)}`);
}

/** Calls `visit` on every node of the model, children after their parent; `Svg` children are SVG elements, not nodes. */
function walk(nodes: readonly unknown[], visit: (node: Readonly<Record<string, unknown>>) => void): void {
  for (const n of nodes) {
    if (typeof n !== "object" || n === null) continue;
    const node = n as Readonly<Record<string, unknown>>;
    visit(node);
    if (node.kind !== "Svg" && Array.isArray(node.children)) walk(node.children as unknown[], visit);
  }
}

/**
 * The image sizes the model's `Sprite`s need (a file `src` with a `uv` cutout or a `fit` other than `fill`): each not
 * yet known is asked for, as a runtime promise under its address, so the pass is not clean until it is known.
 */
function requestSizes(nodes: readonly Node2D[], sizes: SourceSizeCache): void {
  walk(nodes, (node) => {
    if (node.kind !== "Sprite" || typeof node.src !== "string") return;
    if (node.uv === undefined && (node.fit === undefined || node.fit === "fill")) return;
    if (sizes.known(node.src) === undefined) void sizes.get(node.src).catch(() => undefined);
  });
}

/** The model's `Stage` nodes in tree order (Z order, back to front): what the loop draws. */
function stagesOf(nodes: readonly Node2D[]): StageNode[] {
  const out: StageNode[] = [];
  walk(nodes, (node) => {
    if (node.kind === "Stage") out.push(node as unknown as StageNode);
  });
  return out;
}

export interface LoopOptions {
  readonly spec: CompositionSpec;
  readonly props: object;
  /** The resolved composition values (`ctx.video`). */
  readonly video: VideoConfig;
  readonly env: RenderEnv;
  readonly frames: readonly number[];
  readonly failure: Failure;
  /** The readiness limit in seconds. */
  readonly limitS: number;
  readonly sizes: SourceSizeCache;
  /** Submits the frame (`submit_packet` with the packet of the frame's model). */
  readonly submit: (frame: number, packet: Packet) => void;
  /** The packet builder of the run (`nativeBackend`). */
  readonly packet: PacketBuilder;
  /** The run's stage host, which draws the `Stage` nodes. */
  readonly stages: StageHost;
  /**
   * The Governor's "shot" level, after a frame is submitted whose drawing saw a stage leave the tree (`onShotEnd`),
   * with the frames of the plan still to be drawn, frozen.
   */
  readonly shotEnd?: (frame: number, remaining: readonly number[]) => void;
  /**
   * The Governor's Soft and Hard check, at each shot end (`boundary`, after the "shot" level) and after every 30th
   * frame of the plan.
   */
  readonly govern?: (frame: number, boundary: boolean) => void;
}

/** The Governor reads memory every this many frames of the plan, besides each shot end. */
export const GOVERNOR_EVERY = 30;

/**
 * A scene that writes or reads the same file in every pass never settles, and each one that ends puts off the readiness
 * limit. For such passes the limit counts from the last real progress instead, once there were this many: a few that
 * come after a long chain of awaited writes are no loop.
 */
const REPEATING_PASSES = 20;
/**
 * The frame fails before that when more than `PILED` such requests are pending and their number grew in `PILED_PASSES`
 * passes without falling, or real progress, in between: an effect that also sets new state at every render asks between
 * the passes, faster than files are written, until V8 is out of memory. Each pass waits for every pending promise anew,
 * so memory grows with requests times passes: 0.8 GB at 2,000 requests, one a pass. A burst, however large, stops
 * growing.
 */
const PILED = 1000;
const PILED_PASSES = 20;

/**
 * Settles one frame: asks the frontend for the tree (a pass), drains the `requestAnimationFrame` queue after it, and
 * returns the tree of the first clean pass: one that deferred nothing, with no runtime promise pending (the loaders',
 * the image sizes') and an empty queue. Otherwise it waits until a promise it is waiting for settles (a deferred one
 * that rejects fails the frame with its reason) and asks again; a pass whose deferred promises have all settled by the
 * end of its turn (a frontend reporting dirty) is asked again at once. The readiness limit counts from the last time a
 * promise the loop had to wait for settled, on the runtime's monotonic clock.
 */
async function settle(options: LoopOptions, frame: number, virtualNowMs: number): Promise<readonly Node2D[]> {
  const { spec, failure } = options;
  const limitMs = options.limitS * 1000;
  let since = nowMs();
  let seen = readiness().resolved;
  forgetKeys();
  // The repeats: passes that asked again since the last real progress, and passes with more pending since then or since
  // the number last fell.
  let { progress, pending } = repeats();
  let fallbacks = seen;
  let repeating = 0;
  let repeatingSince = since;
  let growing = 0;
  for (;;) {
    const deferred: Deferred[] = [];
    let open = true;
    const ctx: SceneContext = {
      frame, props: options.props, video: options.video, env: options.env,
      defer: (promise) => {
        if (!isThenable(promise)) throw usageError(`composition ${spec.id}: ctx.defer() takes a promise, got ${String(promise)}`);
        // After the pass (its drain included) a promise belongs to no pass: ignored.
        if (!open) return;
        const entry: Deferred = { promise: Promise.resolve(promise), settled: false, error: null };
        entry.promise.then(
          () => { entry.settled = true; },
          (reason: unknown) => {
            entry.settled = true;
            entry.error = { reason };
          },
        );
        deferred.push(entry);
      },
    };
    // A pass: the commit seed, the frontend's tree, then the drain of the callbacks queued so far.
    const { asked } = repeats();
    seedFrame(spec.id, frame, "c");
    const tree = treeOf(spec.id, spec.scene(ctx));
    throwIfFatal();
    let ran = 0;
    if (animationFramesQueued()) {
      // A turn first: the pass's own microtasks run, so a change a callback makes shows as its own.
      await yieldToEventLoop();
      throwIfFailed(failure);
      seedFrame(spec.id, frame, "r");
      ({ ran } = await runAnimationFrames(virtualNowMs));
      throwIfFatal();
    }
    const again = repeats();
    requestSizes(tree, options.sizes);
    open = false;
    const queued = animationFramesQueued();
    const runtime = pendingPromises();
    if (again.pending > pending) growing++;
    else if (again.pending < pending) growing = 0;
    ({ pending } = again);
    const asksAgain = again.asked > asked;
    const { resolved } = readiness();
    if (again.progress !== progress || resolved !== fallbacks) {
      ({ progress } = again);
      fallbacks = resolved;
      repeating = 0;
      growing = 0;
    }
    if (asksAgain && repeating++ === 0) repeatingSince = nowMs();
    if (deferred.length === 0 && runtime.length === 0 && !queued) return tree;
    const once = "do it once a frame, in an effect with [frame], or keep the promise in a module-level Map";
    if (again.pending > PILED && growing >= PILED_PASSES)
      throw sceneError(
        `frame ${String(frame)} not ready: its passes ask for ${again.key} again and again, faster than it ends: ` +
          `${String(again.pending)} such requests are pending; ${once}`,
      );
    const loops = asksAgain && repeating >= REPEATING_PASSES;

    await yieldToEventLoop();
    throwIfFailed(failure);
    for (const d of deferred) if (d.error !== null) throw d.error.reason;
    const state = readiness();
    if (state.resolved !== seen) {
      seen = state.resolved;
      since = nowMs();
    }
    // A repeat that ends is no progress of a frame whose passes only ask for it again.
    const left = limitMs - (nowMs() - (loops ? Math.min(since, repeatingSince) : since));
    if (left <= 0) {
      const keys = state.keys.length > 0 ? [...new Set(state.keys)].join(", ") : "none";
      throw sceneError(
        `frame ${String(frame)} not ready: nothing ${loops ? "new " : ""}it waited for settled for ${String(options.limitS)} s (--ready-timeout); ` +
          `pending loader keys: ${keys}; mounted <Ready> fallbacks: ${String(state.fallbacks)}` +
          (loops ? `; its passes ask for ${again.key} again and again: if each one that ends starts the next pass, ${once}` : "") +
          (ran > 0 || queued
            ? "; requestAnimationFrame callbacks ran in the last pass or are still queued: a callback that queues " +
              "itself, or calls setState, in every pass never lets the frame settle (React may schedule even for an " +
              "equal value; set state only when it changed)"
            : ""),
      );
    }
    // Callbacks queued or every deferred promise settled already (dirty): the next pass at once.
    const waiting = [...deferred.filter((d) => !d.settled).map((d) => d.promise), ...pendingPromises()];
    if (!queued && waiting.length === 0 && options.stages.uploads) {
      // The scene is ready and only asked again: its stages' new canvases are read for their uploads on other threads
      // meanwhile (./canvas-ahead.ts). The wait is the engine's, not the scene's: the limit counts from its end.
      const span = readbackStart();
      const reading = readAhead(() => stagesOf(tree).flatMap((node) => [...node.canvases?.() ?? []]));
      if (reading !== null) {
        await reading;
        readbackEnd(span);
        since = nowMs();
        throwIfFailed(failure);
      }
    }
    if (queued || waiting.length === 0) continue;
    // Progress: a promise the loop waited for settled.
    if (await waitForAny(waiting, failure, left)) since = nowMs();
    throwIfFailed(failure);
    for (const d of deferred) if (d.error !== null) throw d.error.reason;
  }
}

/**
 * The frame loop: settle, the shot check, drawing, submitting and, after a shot end, the Governor's "shot" level, then
 * its Soft and Hard check at a shot end and every 30 frames, for each frame of the selection in order.
 */
export async function runFrames(options: LoopOptions): Promise<void> {
  const { spec, frames } = options;
  beginAhead();
  for (const [index, frame] of frames.entries()) {
    try {
      const virtualNowMs = (frame / options.video.fps) * 1000;
      setVirtualNow(virtualNowMs);
      // `requestAnimationFrame` takes callbacks from the first pass to the end of settling.
      setFramePhase("settling");
      countCanvases(frame);
      const tree = await settle(options, frame, virtualNowMs);
      setFramePhase("drawing");
      // The shot rules fail the frame before its drawing; the packet's shots come from the same model.
      shotPanels(tree);
      // Drawing: each `Stage` node of the model between `begin_stage` and `end_stage`.
      seedFrame(spec.id, frame, "d");
      const refs = options.stages.draw(stagesOf(tree), frame, virtualNowMs);
      throwIfFatal();
      // Submitting: `submit_packet` with the frame's shots and its stages' frames: `Still` returns once the PNG is
      // written; `NoGpu` validates only.
      setFramePhase("submitting");
      options.submit(frame, options.packet(tree, (src) => options.sizes.known(src), (node) => refs.get(node)));
      throwIfFatal();
      // A stage left the tree while drawing (its shot ended): the Governor's "shot" level, once the frame's packet
      // holds what it still draws.
      const boundary = options.stages.left().length > 0;
      if (boundary) options.shotEnd?.(frame, Object.freeze(frames.slice(index + 1)));
      if (boundary || (index + 1) % GOVERNOR_EVERY === 0) options.govern?.(frame, boundary);
    } catch (err) {
      setErrorFrame(err, frame);
      throw err;
    } finally {
      setFramePhase("outside");
      clearAnimationFrames();
      dropAhead();
      endCanvases();
    }
  }
}
