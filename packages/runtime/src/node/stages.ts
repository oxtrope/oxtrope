// Host state shared by the driver and a frontend's stage host, without React: the driver holds it before the loader
// hooks are registered. One render per process, so one state per process. The React `<Stage>` host (`@oxtrope/react`)
// reaches it through `@oxtrope/runtime/frontend`.

/** A stage as the loop draws it: `advance()` of the stage's renderer root. */
export interface StageDraw {
  draw(virtualNowMs: number): void;
}

/** R3F's global effects (`addEffect`/`addAfterEffect`), set by the React `<Stage>` host once it loaded R3F. */
export type GlobalEffects = (type: "before" | "after", virtualNowMs: number) => void;
let globalEffects: GlobalEffects | null = null;

/** The React `<Stage>` host: R3F is loaded; the loop runs its global effects around the drawing of the stages in every
 * frame. */
export function setGlobalEffects(fn: GlobalEffects): void {
  globalEffects = fn;
}

let drawing = false;

/** Whether the driver is drawing the stages: the only place a stage may draw. */
export const isDrawing = (): boolean => drawing;

/**
 * Draws the stages at `virtualNowMs`: R3F's "before" global effects, `advance` of every stage in `stages` (Z order),
 * then the "after" ones, as R3F's own loop does once per frame.
 */
export function drawStep(stages: readonly StageDraw[], virtualNowMs: number): void {
  drawing = true;
  try {
    globalEffects?.("before", virtualNowMs);
    for (const stage of stages) stage.draw(virtualNowMs);
    globalEffects?.("after", virtualNowMs);
  } finally {
    drawing = false;
  }
}

let fatal: unknown[] = [];

/**
 * An exception caught by a frontend's error boundary (the React `<Stage>`, its host root) or by the runtime outside a
 * frame's own code: exit code 1.
 */
export function reportFatal(err: unknown): void {
  fatal.push(err);
}

/** Driver: throws the first reported exception, if any. */
export function throwIfFatal(): void {
  if (fatal.length > 0) {
    const first: unknown = fatal[0];
    fatal = [];
    throw first;
  }
}
