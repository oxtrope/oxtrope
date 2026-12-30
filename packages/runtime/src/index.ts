// The package root of `@oxtrope/runtime` is the React-free scene API of the Node host: the `register` taking specs with
// `scene` (one frame's scene tree, from any frontend), `renderEnv()`, fonts, outputs, `store`, `staticFile` and
// `grid()`/`stack()` over the native `measureText`. The 2D model is `@oxtrope/2d`'s; the React bindings and the React
// `register` (taking `component`) are `@oxtrope/react`'s, which re-exports the names below that it does not bind (one
// name, one export). Host-only names (the session, `version`, the config loader, exit codes) are on `./driver`; what a
// frontend needs of the host is on `./frontend`.
export {
  emit, register, registerCacheEvictor, renderEnv, staticFile, writeOutput,
  type AudioTrack, type PropsIssue, type PropsResult, type PropsSchema, type EvictionLevel, type CompositionSpec, type ShotEvictorContext, type OutputData, type RenderEnv, type Scene, type SceneContext, type VideoConfig,
} from "./core/index.ts";
export { grid, queryText, stack, textPaths } from "./node/layout.ts";
export { measureText, registerFont, type RegisterFontOptions } from "./node/fonts.ts";
// `store(name)`; `registerCacheEvictor` is the core's.
export { store, type Store } from "./node/store.ts";
