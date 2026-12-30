// The React bindings of the 2D primitives: each renders one host element whose committed tree `hostToModel` (./host.ts)
// converts to the React-free model of `@oxtrope/2d`, which its backends draw. Positions are px; a primitive other than
// `Group` fills the box of its parent `Group` (the frame at the root), and `Video` takes its own `w` × `h` there.
import { createContext, createElement, use, useContext, type ReactNode } from "react";
import type { GroupBase, MaskNode, RectProps, SourceSize, SpriteProps, SvgBase, TextProps, VideoProps } from "@oxtrope/2d";

/** The host element types, by primitive. */
export const HOST = {
  Group: "oxtrope-group",
  Mask: "oxtrope-mask",
  Rect: "oxtrope-rect",
  Sprite: "oxtrope-sprite",
  Text: "oxtrope-text",
  Svg: "oxtrope-svg",
  Video: "oxtrope-video",
} as const;

export type {
  Blend, CanvasSource, ConicGradient, Cutout, FontSpec, Gradient, GradientStop, GroupFilter, LinearGradient, RadialGradient, RectProps, SourceSize,
  SourceTransform, SpriteProps, TextProps, TextRun, Transform, VideoProps,
} from "@oxtrope/2d";

/** The props of `Group`. */
export interface GroupProps extends GroupBase {
  /** What the group holds, drawn in order, the last on top. */
  readonly children?: ReactNode;
}

/** The props of `Mask`. */
export interface MaskProps extends Pick<MaskNode, "mode" | "op"> {
  /** What makes the mask. It is not shown itself. */
  readonly children?: ReactNode;
}

/** The props of `Svg`. */
export interface SvgProps extends SvgBase {
  /**
   * SVG elements, with attributes named as in React (`strokeWidth`) or as in SVG. An `id` may occur once in the whole
   * frame. A `<style>` element, a `style` attribute and `<foreignObject>` are refused.
   */
  readonly children?: ReactNode;
}

/**
 * The backend's image sizes: `fit` other than `fill` and a `uv` cutout need the source's size. The native runtime
 * gives the size of an `asset://` image through its decoder (a file that does not load: `failed`); the promise for one
 * `src` is always the same object (a `Sprite` suspends on it with `use`).
 */
export const SourceSizes = createContext<((src: string) => Promise<SourceSize>) | null>(null);

/**
 * A box that places what it holds, and can transform, clip, fade, blend, filter and mask it as a whole. A child fills
 * the box, unless it is a `Group` with a size of its own, a `Video` or a `Stage`.
 */
export function Group(props: GroupProps): ReactNode {
  return createElement(HOST.Group, props);
}

/**
 * Masks its parent `Group` with what it draws. Only as a direct child of a `Group`, at most one, and without a `Shot`
 * inside. It applies after the group's filters, and the group's `clip` does not cut it.
 */
export function Mask(props: MaskProps): ReactNode {
  return createElement(HOST.Mask, props);
}

/** A rectangle that fills the box of its parent `Group`, else the frame. */
export function Rect(props: RectProps): ReactNode {
  return createElement(HOST.Rect, props);
}

/**
 * An image file or a canvas, drawn into the box of its parent `Group`, else the frame. The files are PNG, JPEG, WebP and
 * SVG; HEIC and AVIF are refused. An SVG file stays sharp at any size and needs a `width` and `height` without `%`, or a
 * `viewBox`.
 */
export function Sprite(props: SpriteProps): ReactNode {
  const sizes = useContext(SourceSizes);
  const needsSize = props.uv !== undefined || (props.fit !== undefined && props.fit !== "fill");
  const size: SourceSize | undefined = typeof props.src !== "string"
    ? { width: props.src.width, height: props.src.height }
    : needsSize && sizes !== null ? use(sizes(props.src)) : undefined;
  return createElement(HOST.Sprite, { ...props, size });
}

/**
 * Text, drawn from the top left corner of the box of its parent `Group`, else of the frame. It is not cut at the box, and
 * wraps only at the width given by `wrap`.
 */
export function Text(props: TextProps): ReactNode {
  return createElement(HOST.Text, props);
}

/** Inline SVG, drawn into the box of its parent `Group`, else the frame, and cut at it. */
export function Svg(props: SvgProps): ReactNode {
  return createElement(HOST.Svg, props);
}

/**
 * One frame of a video file (MP4, MOV or M4V with H.264, HEVC or ProRes), at the top left corner of its parent `Group`. It
 * is silent: for its sound, give the same file to `audio` of the composition. A file with an alpha channel is refused: draw its frames
 * as PNG files with `Sprite`.
 */
export function Video(props: VideoProps): ReactNode {
  return createElement(HOST.Video, props);
}
