/**
 * Oxtrope makes videos from React components: 2D primitives and three.js scenes, rendered on a Mac with Apple Silicon and
 * without a browser. The documentation of the installed version is in `node_modules/@oxtrope/react/docs/index.md`.
 *
 * An entry file hands its compositions to `register`, and `npx oxtrope render <entry> <id> out.mp4` renders one of them.
 * What holds everywhere:
 *
 * - **Every frame is computed on its own**, from `useFrame()` and the props. State and refs start at the first frame that
 *   is rendered, which need not be frame 0.
 * - **A ref or a module variable set in an effect is late:** a component that reads it while it renders gets the value of
 *   an earlier frame, without an error. Compute the value from the frame, or set state in the effect.
 * - **Only the components of this package draw.** HTML elements and the `style` prop are refused. There is no page and no
 *   network, but `document.createElement("canvas")` gives a 2D canvas, and `fetch` reads the addresses of `staticFile`.
 * - **Units:** lengths are in px of the composition, times in frames and angles in degrees, unless a description says
 *   otherwise. A CSS color is a hex color, `rgb()`, `rgba()`, `hsl()`, `hsla()`, a color name or `transparent`.
 * - **What is refused ends the run** with an error that says why and where. The descriptions name its kind: `OX_SCENE` (the
 *   scene is wrong) ends with exit code 1, `OX_USAGE` (a wrong call, or something not supported) with 2.
 *
 * @packageDocumentation
 */

// @oxtrope/react: the React frontend over the React-free core. The package root is the whole scene API for React scenes,
// the one module `#engine` re-exports: its own bindings under the API names (time, `<Shot>`, `register` taking
// `component`, `<Ready>`, `useRenderEnv`, `useSubFrames`, the R3F `<Stage>`, the 2D primitive components) and the names
// of the core it does not bind, re-exported as they are. The plain model objects and the `register` that takes `scene`
// are imported from `@oxtrope/2d` and `@oxtrope/runtime` directly. The react-dom mount of the DOM backend is
// `@oxtrope/react/browser`.

// Time.
export { AtFrame, From, useFrame, useVideo, type AtFrameProps, type FromProps, type VideoConfig } from "./time.ts";
// `<Shot>`; its `PanelTransform` and `ShotTransform` are the model's.
export { Shot, type ShotProps } from "./shot.ts";
export type { PanelTransform, ShotTransform } from "@oxtrope/2d";
// Sub-frames: `useSubFrames`.
export { useSubFrames, type SubFrameSampling } from "./stage.ts";
// Compositions: the React `register`, taking `component`.
export { register, type CompositionSpec } from "./frontend.ts";
export type { AudioTrack, PropsIssue, PropsResult, PropsSchema } from "@oxtrope/runtime";
// Environment.
export { renderEnv, type RenderEnv } from "@oxtrope/runtime";
export { useRenderEnv } from "./env.ts";
// Readiness.
export { Ready, type ReadyProps } from "./ready.ts";
// Fonts, outputs, store and cache evictors, assets and the layout over the native `measureText`: `@oxtrope/runtime`'s, as they are.
export {
  emit, grid, measureText, queryText, registerCacheEvictor, registerFont, stack, staticFile, store, textPaths, writeOutput,
  type EvictionLevel, type OutputData, type RegisterFontOptions, type ShotEvictorContext, type Store,
} from "@oxtrope/runtime";
// 3D: the R3F `<Stage>` host.
export { Stage, useStageBuffer, type Grade, type StageBuffer, type StageProps } from "./stage.ts";
// 2D: the primitive components; `breakLines()` is `@oxtrope/2d`'s.
export {
  Group, Mask, Rect, Sprite, Svg, Text, Video,
  type Blend, type CanvasSource, type ConicGradient, type Cutout, type FontSpec, type Gradient, type GradientStop, type GroupFilter,
  type GroupProps, type MaskProps,
  type LinearGradient, type RadialGradient, type RectProps, type SourceTransform, type SpriteProps, type SvgProps, type TextProps, type TextRun, type Transform, type VideoProps,
} from "./primitives.ts";
export type { TextCluster, TextGlyph, TextLine, TextQuery } from "@oxtrope/2d";
export { breakLines, type Line } from "@oxtrope/2d";
