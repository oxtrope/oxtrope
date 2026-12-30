// `@oxtrope/runtime/frontend`: what a frontend needs from the Node host besides the scene API of the package root,
// without React. `@oxtrope/react` builds its `<Ready>` counting, its seam passes, its `Sprite` image sizes and its R3F
// `<Stage>` host on these; scene code never imports them (the root is the only API scenes see). One instance per
// process with the driver: these modules are the ones the driver loads, so the state they hold (readiness, the reported
// errors, the stage effects) is shared.
export { sceneError, usageError } from "../core/errors.ts";
export {
  fallbackMounted, fallbackResolved, isReady, onChange, readiness, track, type ReadinessState,
} from "../core/readiness.ts";
export { randomDraws } from "./random.ts";
export { sourceSizes, type SourceSizeCache } from "./packet.ts";
export { isDrawing, reportFatal, setGlobalEffects, type GlobalEffects, type StageDraw } from "./stages.ts";
export { releaseStage, stageRenderer } from "./stage-host.ts";
export { logWarning } from "./log.ts";
