// `requestAnimationFrame` / `cancelAnimationFrame`: a queue drained to empty inside the frame. Callbacks are taken only
// while a frame commits and settles; each settling pass runs the callbacks queued before it (HTML's "run the animation
// frame callbacks": a snapshot of the map, in order, a cancelled one skipped), each with the frame's `virtualNowMs`. A
// callback queued after settling (while the stages are drawn or the packet is submitted) or outside a frame is
// `OX_SCENE` naming `requestAnimationFrame` and where it was queued: Oxtrope's own choice, so no callback carries scene
// state into another frame.
//
// `Math.random`: the driver reseeds with the frame's `r` seed before every drain, so a callback's draws do not depend
// on the commit's draws of its pass nor on the number of passes.
import { sceneError } from "../core/errors.ts";
import { reportFatal } from "./stages.ts";

/** Where the frame loop is: callbacks are taken only in `settling` (the scene's passes, before anything is drawn). */
export type FramePhase = "outside" | "settling" | "drawing" | "submitting";

let phase: FramePhase = "outside";
/** The map of animation frame callbacks: insertion order is the run order (HTML). */
const callbacks = new Map<number, (now: number) => void>();
/** The last handle given out; handles start at 1 and only grow (HTML's animation frame callback identifier). */
let lastHandle = 0;

const WHERE: Readonly<Record<Exclude<FramePhase, "settling">, string>> = {
  outside: "outside a frame (module evaluation, metadata() or between frames)",
  "drawing": "while a stage is drawn (advance, useFrame, onBeforeRender/onAfterRender)",
  "submitting": "after the frame was drawn (such as in a registerCacheEvictor callback)",
};

/** Driver: the frame loop's phase. Leaving settling with callbacks queued is a driver bug, never a scene's. */
export function setFramePhase(next: FramePhase): void {
  phase = next;
}

/** `requestAnimationFrame(callback)`: queues `callback` for the next settling pass of this frame. */
export function requestAnimationFrame(callback: (now: number) => void): number {
  if (typeof callback !== "function") {
    throw new TypeError("requestAnimationFrame: the argument is not a function");
  }
  if (phase !== "settling") {
    const err = sceneError(
      `requestAnimationFrame ${WHERE[phase]}: Oxtrope runs animation frame callbacks only while the frame settles, ` +
        "before it is drawn, so a callback queued here would run in another frame or never; queue it from the commit " +
        "(render, effects) or a loader callback, or do the work directly",
    );
    // The scene may catch the throw (an exporter's own try/catch): the run fails anyway, no silent drop.
    reportFatal(err);
    throw err;
  }
  lastHandle++;
  callbacks.set(lastHandle, callback);
  return lastHandle;
}

/** `cancelAnimationFrame(handle)`: removes a queued callback; an unknown or already run handle does nothing. */
export function cancelAnimationFrame(handle: number): void {
  callbacks.delete(handle);
}

/** Whether callbacks are queued: the frame is not ready while there are. */
export const animationFramesQueued = (): boolean => callbacks.size > 0;

/** What one drain did: how many callbacks ran. */
export interface Drain {
  readonly ran: number;
}

/**
 * The loop, once per settling pass after the frontend's tree: runs the callbacks queued before this call, in order,
 * each with `now`; one cancelled meanwhile (also by an earlier callback of this pass) is skipped, and one queued by a
 * callback waits for the next pass. A callback's exception ends the frame (a scene error). One event-loop turn follows
 * the callbacks, so a change a callback defers by a promise lands while the pass is still open: whether the callbacks
 * changed the scene is the frontend's to report, by deferring into the pass.
 */
export async function runAnimationFrames(now: number): Promise<Drain> {
  let ran = 0;
  for (const handle of [...callbacks.keys()]) {
    const callback = callbacks.get(handle);
    if (callback === undefined) continue;
    callbacks.delete(handle);
    ran++;
    callback(now);
  }
  await new Promise((r) => setImmediate(r));
  return { ran };
}

/** Driver, when a frame ends (also by an error): no callback outlives its frame. */
export function clearAnimationFrames(): void {
  callbacks.clear();
}
