// The core of the scene API (`core/`, without DOM and the addon), React-free: the registry as data, `renderEnv()`, the
// readiness registry, outputs and assets. Scene API and host-only parts; the package entry re-exports only the scene
// API. The React bindings over it (time, `<Ready>`, `useRenderEnv`, `useSubFrames`) are `@oxtrope/react`'s.
export {
  OxtropeError, EXIT_CODES, errorLines, exitCodeOf, setErrorFrame, type CoreErrorCode, type ErrorCode,
} from "./errors.ts";
export {
  PropsIssuesError, compositions, register, resolveAudio, resolveProps, resolveVideo,
  type AudioTrack, type PropsIssue, type PropsResult, type PropsSchema, type AwaitMetadata, type ResolvedTrack, type CompositionSpec, type Scene, type SceneContext, type VideoConfig,
} from "./register.ts";
export { renderEnv, setRenderEnv, type RenderEnv } from "./env.ts";
export {
  MANIFEST, TMP_DIR, checkOutputPath, emit, setEmitSink, setOutputSink, writeOutput,
  type EmitSink, type OutputData, type OutputSink,
} from "./outputs.ts";
export { staticFile } from "./assets.ts";
export { registerCacheEvictor, runCacheEvictors, type EvictionLevel, type ShotEvictorContext } from "./evictors.ts";
