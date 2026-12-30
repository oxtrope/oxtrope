// The JS half of the engine timers of `--profile`: the engine work of a frame's JS that is not a native call (every
// native engine call the session times itself, as one crossing): the canvas readback of a canvas upload
// (`canvasPixels`, ./webgl/context.ts), the Canvas 2D shim's `drawImage` (./canvas.ts) and the readback of a `Sprite`
// canvas (`@oxtrope/2d` `canvasHandles`, through ./packet.ts). The two readbacks contain no native engine call and run
// inside none; a `drawImage` pauses its span around the native call it makes (`read_image_bytes`, through
// `nativeInDrawImage`), and a `drawImage` inside another one (the shim's own layers and reductions) is part of the
// outer one, so the parts stay disjoint. The driver turns the timers on for a run with `--profile` and passes them to
// the session before each packet (`note_engine_js`); off, each timed call costs one branch. On, two reads of Node's
// monotonic clock and an add into a `Float64Array`: no closure, no allocation.

/**
 * The monotonic clock: `Performance.prototype.now` of Node's `performance` (high resolution, ms). The scene's
 * `performance.now()` is the frame's virtual time (./globals.ts defines it on the instance), so the timers read the
 * prototype's method, which that does not replace.
 */
const nodeClock = (Object.getPrototypeOf(performance) as { now: () => number }).now.bind(performance);
let clock: () => number = nodeClock;

/** Tests only: the clock the timers read (`undefined`: Node's again). */
export function setEngineClock(now: (() => number) | undefined): void {
  clock = now ?? nodeClock;
}

const parts = new Float64Array(3);
const READBACK = 0;
const DRAW_IMAGE = 1;
const SPRITE_READ = 2;
let on = false;
/** The depth of nested `drawImage` calls, and the start of the outermost one's running span (-1: none running). */
let drawDepth = 0;
let drawSpan = -1;

const add = (part: number, start: number): void => {
  parts[part] = (parts[part] ?? 0) + (clock() - start);
};

/** Turns the timers on (`--profile`) or off, from zero. */
export function setEngineTimers(enabled: boolean): void {
  on = enabled;
  drawDepth = 0;
  drawSpan = -1;
  parts.fill(0);
}

/** The readback, `drawImage` and `Sprite` readback ms since the last call, then zero. */
export function takeEngineTimers(): { readbackMs: number; drawImageMs: number; spriteReadMs: number } {
  const taken = { readbackMs: parts[READBACK] ?? 0, drawImageMs: parts[DRAW_IMAGE] ?? 0, spriteReadMs: parts[SPRITE_READ] ?? 0 };
  parts.fill(0);
  return taken;
}

/** The start of a canvas readback: a clock stamp, or -1 with the timers off. */
export function readbackStart(): number {
  return on ? clock() : -1;
}

/** The end of the canvas readback begun at `start`. */
export function readbackEnd(start: number): void {
  if (start >= 0) add(READBACK, start);
}

/** The readback of a `Sprite` canvas (`@oxtrope/2d` `ReadSpan`). */
export const spriteReadback = {
  start(): number {
    return on ? clock() : -1;
  },
  end(start: number): void {
    if (start >= 0) add(SPRITE_READ, start);
  },
};

/** The start of a shim `drawImage` (pair it with `drawImageEnd` in a `finally`). */
export function drawImageStart(): void {
  if (!on) return;
  if (drawDepth++ === 0) drawSpan = clock();
}

/** The end of a shim `drawImage`. */
export function drawImageEnd(): void {
  if (!on || drawDepth === 0) return;
  if (--drawDepth === 0 && drawSpan >= 0) {
    add(DRAW_IMAGE, drawSpan);
    drawSpan = -1;
  }
}

/**
 * Pauses a running `drawImage` span around a native engine call made inside it (the session times the call itself):
 * returns whether a span was paused; pass that to `nativeInDrawImageEnd`.
 */
export function nativeInDrawImageStart(): boolean {
  if (drawSpan < 0) return false;
  add(DRAW_IMAGE, drawSpan);
  drawSpan = -1;
  return true;
}

/** Resumes the span `nativeInDrawImageStart` paused. */
export function nativeInDrawImageEnd(paused: boolean): void {
  if (paused && on && drawDepth > 0) drawSpan = clock();
}
