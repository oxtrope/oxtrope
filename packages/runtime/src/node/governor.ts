// The Governor of a run:
// - render admission: `Hard_eff`/`Soft_eff` from `hw.memsize` and the `MemorySnapshot` at render start, and the run
//   ends with code 5 before its first frame when `Hard_eff` is below `--min-memory`;
// - the "shot" level at each shot end (`onShotEnd`: a `Stage` left the tree): the project's "shot" evictors with
//   `{ remaining }` and the SVG documents and rasters (`release_svg_images`); the CPU copies of images stay until the
//   Soft level. The canvas handles a packet does not use go right after it;
// - the Soft and Hard levels, read at each shot end and every 30 frames: a `MemorySnapshot` against the admission's
//   budget; past `Hard_eff` after the hard release the run ends with code 5 instead of swapping. At a shot end both
//   levels run `global.gc()`.
import { setFlagsFromString } from "node:v8";
import type { MemorySnapshotDto } from "../../native/index.js";
import { memoryError, usageError } from "../core/errors.ts";

const GIB = 2 ** 30;
const MIB = 2 ** 20;

/** `--min-memory`'s default: 2 GB, GB = GiB. */
export const MIN_MEMORY_MIB = 2048;

/** The memory budget of a run in bytes. */
export interface Budget {
  /** `min(0.75·RAM, RAM − 5.5 GB)`. */
  readonly hard: number;
  /** `min(0.60·RAM, RAM − 7.5 GB)`. */
  readonly soft: number;
  /** `min(Hard, free + startup_footprint − 1 GB)`. */
  readonly hardEff: number;
  /** `min(Soft, max(Hard_eff − 2 GB, 0.7·Hard_eff))`. */
  readonly softEff: number;
}

/** What admission reads of a `MemorySnapshot`, bytes. */
export interface StartMemory {
  readonly footprint: number;
  readonly free: number;
}

/** The budget for a machine of `ram` bytes (`hw.memsize`) and the memory at render start. */
export function budget(ram: number, start: StartMemory): Budget {
  const hard = Math.min(0.75 * ram, ram - 5.5 * GIB);
  const soft = Math.min(0.6 * ram, ram - 7.5 * GIB);
  const hardEff = Math.min(hard, start.free + start.footprint - GIB);
  const softEff = Math.min(soft, Math.max(hardEff - 2 * GIB, 0.7 * hardEff));
  return { hard, soft, hardEff, softEff };
}

/** `global.gc()` (`--expose-gc`, which the launcher passes), if the host has it and no scene replaced it: whether it
 * ran. */
export function collectGarbage(): boolean {
  const gc = (globalThis as { gc?: unknown }).gc;
  if (typeof gc !== "function") return false;
  (gc as () => void)();
  return true;
}

/** V8's allocation-site pretenuring, on by default. */
export function setPretenuring(on: boolean): void {
  setFlagsFromString(on ? "--allocation-site-pretenuring" : "--no-allocation-site-pretenuring");
}

/** A render whose first frame drew no stage: no pretenuring, and the start's garbage goes. */
export function lightRender(): void {
  setPretenuring(false);
  collectGarbage();
}

const mib = (bytes: number): string => String(Math.floor(bytes / MIB));

/**
 * Render admission: the budget at render start; `Hard_eff` below `minMemoryMiB` (`--min-memory`, MB = MiB) is
 * `OX_MEMORY` (code 5) saying how much memory is missing, before the first frame. `minMemoryMiB` is a number ≥ 0 (the
 * CLI checks the flag).
 */
export function admit(ram: number, start: StartMemory, minMemoryMiB: number): Budget {
  const b = budget(ram, start);
  const min = minMemoryMiB * MIB;
  if (b.hardEff < min)
    throw memoryError(
      `render admission: ${mib(Math.max(b.hardEff, 0))} MB of memory for the render, below --min-memory=${String(minMemoryMiB)}; ` +
        `${String(Math.ceil((min - b.hardEff) / MIB))} MB missing (Hard_eff = min(Hard ${mib(b.hard)} MB, free ` +
        `${mib(start.free)} MB + footprint ${mib(start.footprint)} MB − 1024 MB)); close other applications ` +
        "or lower --min-memory",
    );
  return b;
}

/** The release calls of the "shot" level. */
export interface ShotEnd {
  /** The project's "shot" evictors (`runCacheEvictors("shot")`). */
  readonly evictors: () => void;
  /** `release_svg_images`: how many SVG documents and rasters released. */
  readonly svg: () => number;
}

/** The "shot" level at a shot end: the evictors first, then the engine's SVG release; the counts. */
export function shotEnd(level: ShotEnd): { readonly svg: number } {
  level.evictors();
  return { svg: level.svg() };
}

/**
 * `OXTROPE_GOVERNOR=forced`: the Soft and Hard levels forced at every check, for the Governor test (an evicted resource
 * must come back exactly). Unset or empty: the levels follow the readings; any other value `OX_USAGE`.
 */
export function governorForced(env: NodeJS.ProcessEnv): boolean {
  const v = env.OXTROPE_GOVERNOR;
  if (v === undefined || v === "") return false;
  if (v === "forced") return true;
  throw usageError(`OXTROPE_GOVERNOR=${v}: expected "forced" or unset (the Governor test)`);
}

/** A level the Governor ran at a check; "hard" runs the soft release first. */
export type GovernorLevel = "none" | "soft" | "hard";

/** What the Governor calls; the driver binds them to the session, the project's evictors and the stages. */
export interface GovernorCalls {
  /** `memory_snapshot`. */
  readonly snapshot: () => MemorySnapshotDto;
  /** The Soft release: the CPU copies of uploaded or drawn images, then the "soft" evictors. */
  readonly soft: () => void;
  /**
   * The Hard release: the "hard" evictors, `renderer.renderLists.dispose()` and, at a shot boundary only (`boundary`),
   * `global.gc()`.
   */
  readonly hard: (boundary: boolean) => void;
  /**
   * `global.gc()`: after the soft release at a shot boundary, and the last-resort collection at a check that is not a
   * shot boundary.
   */
  readonly collect: () => void;
  /**
   * The level of a check that released something ("soft" or "hard"), after its releases and collections and before
   * code 5 is decided, so a run that ends with code 5 still reports what its last check released.
   */
  readonly report: (level: "soft" | "hard") => void;
}

/** The share of `gpu_budget` past which `gpu_allocated` is the Soft level: `metal_soft`. */
const METAL_SOFT = 0.4;

/** The level a reading asks for. */
export function levelOf(m: MemorySnapshotDto, b: Budget): GovernorLevel {
  if (m.footprint > b.hardEff || m.pressure === "Critical") return "hard";
  if (m.footprint > b.softEff || m.gpu_allocated > METAL_SOFT * m.gpu_budget || m.pressure === "Warn") return "soft";
  return "none";
}

/**
 * The Soft and Hard levels of a run: `check` reads a `MemorySnapshot` and runs the release its level asks for. With
 * `forced` (the Governor test) every check runs both releases whatever the reading; the reading after the hard release
 * alone decides code 5, so a forced run that fits its budget renders as a normal one.
 */
export class Governor {
  readonly #budget: Budget;
  readonly #start: StartMemory;
  readonly #calls: GovernorCalls;
  readonly #forced: boolean;

  constructor(b: Budget, start: StartMemory, calls: GovernorCalls, forced: boolean) {
    this.#budget = b;
    this.#start = start;
    this.#calls = calls;
    this.#forced = forced;
  }

  /**
   * One check after a frame's packet (`boundary`: at a shot end, where the Soft and Hard levels run `global.gc()`). Past
   * `Hard_eff` after the hard release (and, off a boundary, after one last-resort collection): `OX_MEMORY` (code 5)
   * with the budget.
   */
  check(boundary: boolean): GovernorLevel {
    const reading = this.#calls.snapshot();
    const level = this.#forced ? "hard" : levelOf(reading, this.#budget);
    if (level === "none") return level;
    this.#calls.soft();
    if (level === "soft") {
      // At a shot boundary the Soft level collects too: V8 garbage between full collections is 0.4–0.8 GB of a
      // cold peak; the 30-frame checks do not pause for it.
      if (boundary) this.#calls.collect();
      this.#calls.report(level);
      return level;
    }
    this.#calls.hard(boundary);
    const b = this.#budget;
    let after = this.#calls.snapshot();
    // Mid-shot the hard release collects nothing: one collection before code 5, cheaper than a failed render.
    if (after.footprint > b.hardEff && !boundary) {
      this.#calls.collect();
      after = this.#calls.snapshot();
    }
    this.#calls.report(level);
    if (after.footprint > b.hardEff)
      throw memoryError(
        `footprint ${mib(after.footprint)} MB over Hard_eff ${mib(b.hardEff)} MB after the Governor's hard level ` +
          `(Soft_eff ${mib(b.softEff)} MB; at admission Hard_eff = min(Hard ${mib(b.hard)} MB, free ${mib(this.#start.free)} MB ` +
          `+ footprint ${mib(this.#start.footprint)} MB − 1024 MB)); the render needs more memory than it ` +
          "was admitted with: close other applications and render again",
      );
    return level;
  }
}
