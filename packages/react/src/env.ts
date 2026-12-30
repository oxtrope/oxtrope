// `useRenderEnv()`: the React binding of `renderEnv()`.
import { renderEnv, type RenderEnv } from "@oxtrope/runtime";

/** How the scene is being run: the value of `renderEnv()`, as a hook. */
export const useRenderEnv = (): RenderEnv => renderEnv();
