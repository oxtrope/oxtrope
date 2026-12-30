// `renderEnv()`: set by the host, read by the scene; `useRenderEnv()` is its React binding (`@oxtrope/react`).
import { usageError } from "./errors.ts";

/** How the scene is being run. It does not change during a run. */
export interface RenderEnv {
  /**
   * The kind of run: `"render"` for `oxtrope render` and `oxtrope still`, `"inspect"` for `oxtrope run --gpu=none`,
   * which draws nothing, `"preview"` for an interactive preview.
   */
  readonly mode: "render" | "preview" | "inspect";
  /** Pixels a `Stage` draws per px of the composition along each axis, unless it sets its own: `--dpr`, by default 2. */
  readonly dpr: 1 | 2;
  /** Whether `useSubFrames` draws its samples: on in `"render"`, off in `"inspect"`. */
  readonly subFrames: boolean;
  /** The names given by `--flag=<name>`: switches of your own, which the engine does not interpret. */
  readonly flags: ReadonlySet<string>;
}

let current: RenderEnv | undefined;

/** Host only (`installRuntime`): sets the environment before the entry is imported. */
export function setRenderEnv(env: RenderEnv): void {
  current = Object.freeze({ ...env, flags: new Set(env.flags) });
}

/** How the scene is being run. For code outside components too; before the engine has started it is `OX_USAGE`. */
export function renderEnv(): RenderEnv {
  if (current === undefined) throw usageError("renderEnv() before the host set up the runtime");
  return current;
}
