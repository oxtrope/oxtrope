// `registerCacheEvictor(level, fn)`: the project's release callbacks, which the Governor runs so that the engine needs
// no knowledge of the project's caches. Levels: "shot" runs at every shot end (`onShotEnd`: a `Stage` left the tree)
// and gets `{ remaining }`; "soft" and "hard" run at the Governor's memory levels.
import { usageError } from "./errors.ts";

/**
 * When a cache is asked to let go: `"shot"` when a `Stage` has left the scene, `"soft"` when memory runs low, `"hard"`
 * when the render would soon fail for lack of it.
 */
export type EvictionLevel = "shot" | "soft" | "hard";

/** What a `"shot"` callback of `registerCacheEvictor` is given. */
export interface ShotEvictorContext {
  /** The frames still to be drawn, in the order they will be; `null` in a preview, where any frame can come next. */
  readonly remaining: readonly number[] | null;
}

/** "shot" evictors are called with the context, "soft" and "hard" ones without (`runCacheEvictors`). */
type Evictor = (ctx: ShotEvictorContext) => void;

const LEVELS: readonly EvictionLevel[] = ["shot", "soft", "hard"];

const evictors: Record<EvictionLevel, Evictor[]> = { shot: [], soft: [], hard: [] };

/**
 * Registers a callback that frees what a cache of the project no longer needs, when a `Stage` has left the scene.
 * Callbacks of one level run in the order they were registered.
 *
 * @param level - When to call it.
 * @param fn - Frees memory. It is told which frames are still to come. What it frees must be made again on demand.
 */
export function registerCacheEvictor(level: "shot", fn: (ctx: ShotEvictorContext) => void): void;
/**
 * Registers a callback that frees a cache of the project when memory runs low.
 *
 * @param level - When to call it.
 * @param fn - Frees memory. What it frees must be made again on demand.
 */
export function registerCacheEvictor(level: EvictionLevel, fn: () => void): void;
export function registerCacheEvictor(level: EvictionLevel, fn: Evictor | (() => void)): void {
  if (!LEVELS.includes(level))
    throw usageError(`registerCacheEvictor: level ${JSON.stringify(level)} is "shot", "soft" or "hard"`);
  if (typeof fn !== "function") throw usageError(`registerCacheEvictor("${level}", fn): fn must be a function, got ${typeof fn}`);
  evictors[level].push(fn);
}

/**
 * Host only (the Governor): runs the evictors of `level` in registration order, "shot" ones with `ctx`; an error one
 * throws ends the run's frame as a scene error does.
 */
export function runCacheEvictors(level: "shot", ctx: ShotEvictorContext): void;
export function runCacheEvictors(level: "soft" | "hard"): void;
export function runCacheEvictors(level: EvictionLevel, ctx?: ShotEvictorContext): void {
  for (const fn of [...evictors[level]]) {
    if (level === "shot" && ctx !== undefined) fn(ctx);
    else (fn as () => void)();
  }
}
