// Own time: `useFrame`, `useVideo`, `<From>`, `<AtFrame>`: the React bindings of `ctx.frame` and
// `ctx.video`, which the frontend (./frontend.ts) provides.
import { createContext, createElement, useContext, type ReactNode } from "react";
import type { VideoConfig } from "@oxtrope/runtime";
import { usageError } from "@oxtrope/runtime/frontend";

export type { VideoConfig } from "@oxtrope/runtime";

const FrameContext = createContext<number | null>(null);
const VideoContext = createContext<VideoConfig | null>(null);

/** For the frontend only: the frame the tree is committed for. */
export const FrameProvider = FrameContext.Provider;
/** For the frontend only: the composition values of the rendered spec (`ctx.video`). */
export const VideoProvider = VideoContext.Provider;

/**
 * The current frame, counted from the start of the closest `From`, else of the composition; inside an `AtFrame` its
 * constant frame. A whole number, except while a stage draws the samples of `useSubFrames`.
 */
export function useFrame(): number {
  const frame = useContext(FrameContext);
  if (frame === null) throw usageError("useFrame() outside a composition rendered by the host");
  return frame;
}

/**
 * The size, frame rate and length of the composition being rendered: the values of its spec, after `metadata` and the
 * flags of the command line. The same inside a `From` or an `AtFrame`.
 */
export function useVideo(): VideoConfig {
  const video = useContext(VideoContext);
  if (video === null) throw usageError("useVideo() outside a composition rendered by the host");
  return video;
}

/** The props of `From`. */
export interface FromProps {
  /** The frame the children start at, in the time around this `From`. */
  readonly frame: number;
  /**
   * How long the children stay: they are gone from `frame + durationInFrames` on. An integer > 0, otherwise `OX_USAGE`;
   * without it they stay to the end.
   */
  readonly durationInFrames?: number;
  /** What starts at `frame`. */
  readonly children?: ReactNode;
}

/**
 * Shifts time for its children: `useFrame()` gives them 0 at `frame`. They are not mounted before it, nor once
 * `durationInFrames` is over. It draws nothing itself, so it works anywhere, also inside a `Stage`.
 */
export function From({ frame: from, durationInFrames, children }: FromProps): ReactNode {
  const frame = useFrame();
  if (durationInFrames !== undefined && !(Number.isInteger(durationInFrames) && durationInFrames > 0))
    throw usageError(`<From durationInFrames>: an integer > 0, got ${typeof durationInFrames === "string" ? JSON.stringify(durationInFrames) : String(durationInFrames)}`);
  if (frame < from) return null;
  if (durationInFrames !== undefined && frame >= from + durationInFrames) return null;
  return createElement(FrameContext.Provider, { value: frame - from }, children);
}

/** The props of `AtFrame`. */
export interface AtFrameProps {
  /** The frame `useFrame()` gives the children. */
  readonly frame: number;
  /** What is held at `frame`. */
  readonly children?: ReactNode;
}

/**
 * Holds its children at one frame, whatever frame is rendered: a freeze, or a lower frame rate for a part (with a
 * `frame` that changes in steps). Around a `Stage` it also holds the clock of React Three Fiber.
 */
export function AtFrame({ frame, children }: AtFrameProps): ReactNode {
  return createElement(FrameContext.Provider, { value: frame }, children);
}
