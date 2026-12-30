// @oxtrope/2d: the React-free 2D model (./model.ts) and both backends over it, `buildPacket` (native) and `mountDom`
// (model → DOM), the layout functions. No React: the React bindings of the primitives, the host reconciler that turns a
// React tree into this model, and the react-dom mount of the DOM backend are `@oxtrope/react`'s; scene code sees them
// through `#engine`. The runtime's frame loop runs the native backend on every frame's model.
export type {
  Blend, Blended, CanvasSource, ConicGradient, Cutout, FontSpec, Gradient, GradientStop, GroupBase, GroupFilter, LinearGradient, RadialGradient, RectProps,
  SourceSize, SourceTransform, SpriteProps, SvgBase, TextProps, TextRun, Transform, VideoProps,
} from "./model.ts";
export { layout, type Cell, type GridSpec, type LabelBox, type Labels, type Placed, type StackSpec } from "./layout.ts";
export { breakLines, breakOpportunities, type Break, type Line } from "./linebreak.ts";
export {
  layoutLines, resolveFont, sumOfPieces, type FontMetrics, type Measure, type MeasureRuns, type ResolvedFont, type RunEngine, type RunPiece,
} from "./text.ts";
export {
  textQuery, type LineRun, type QueryEngine, type ShapedCluster, type ShapedGlyph, type ShapedLine, type TextCluster, type TextGlyph,
  type TextLine, type TextQuery,
} from "./query.ts";
export {
  textPathsOf, type PathEngine, type ShapedPathGlyph, type ShapedPathSpan, type TextPathGlyph, type TextPaths,
} from "./paths.ts";
export { parseColor, type Rgba } from "./color.ts";
export { singularValues, thinStroke, thinStrokeReach, type ThinStroke } from "./strokes.ts";
export { canvasHandles, type CanvasHandleOptions, type CanvasHandles, type ReadSpan, type UploadCanvas } from "./canvas.ts";
export {
  BLENDS, KINDS, LAYER_KINDS, subFrameOffset,
  type GroupNode, type Grade, type MaskNode, type Node2D, type RectNode, type ShotNode, type ShotTransform, type SpriteNode, type StageDrawContext,
  type StageNode, type SvgChild, type SvgElement, type SvgNode, type TextNode, type VideoNode,
} from "./model.ts";
export { IDENTITY_PANEL, MAX_SHOTS, panelOf, shotPanels, type PanelTransform } from "./shots.ts";
export {
  mountDom,
  type DomContainer, type DomDocument, type DomElement, type DomMount, type DomSlotElement, type MountDomOptions, type MountVideo,
} from "./mount-dom.ts";
export type { CutImage, DomVideoProps } from "./dom-shared.ts";
export {
  buildPacket,
  type FrameClip, type FrameLayer, type FrameLayerKind, type GroupFilter as PacketGroupFilter, type LayerGroup, type NativeOptions, type Packet,
  type SpriteRef, type StageFrameRef, type VideoRef,
} from "./native.ts";
export { PrimitiveError, type PrimitiveErrorCode } from "./errors.ts";
export { imageRefusal } from "./props.ts";
export { checkSvgDepth } from "./svg.ts";
