// `<Shot transform opacity>`: the React binding of the model's `Shot` node; the shot types, constants and rules
// are `@oxtrope/2d`'s.
import { panelOf, type ShotTransform } from "@oxtrope/2d";
import { createElement, type ReactNode } from "react";

/** The host element type a `<Shot>` renders, with the prop `panel: PanelTransform`; the host reconciler serializes it. */
export const SHOT_TYPE = "oxtrope-shot";

/** The props of `Shot`. */
export interface ShotProps {
  /** Moves and scales the whole shot; default none. */
  readonly transform?: ShotTransform;
  /** The opacity of the whole shot, 0 to 1 (another value is refused); default 1. */
  readonly opacity?: number;
  /** The scene of the shot. */
  readonly children?: ReactNode;
}

/**
 * One scene of the film as a picture of its own, moved, scaled and faded as a whole: what a transition between two
 * scenes needs. The later one in the tree lies on top, so in a crossfade only that one changes its `opacity`. At most two
 * shots may be mounted in one frame, and a shot may not hold another; both are `OX_SCENE`. So is a `Group` that fades,
 * blends, filters or masks a shot together with anything beside it.
 *
 * @example One scene pushes the other out
 * ```tsx
 * import { From, Rect, Shot, useFrame } from "@oxtrope/react";
 *
 * export function Push() {
 *   const moved = Math.min(1, Math.max(0, (useFrame() - 50) / 10)); // from frame 50 to 60
 *   return (
 *     <>
 *       <From frame={0} durationInFrames={60}>
 *         <Shot transform={{ x: -moved }}><Rect fill="#101828" /></Shot>
 *       </From>
 *       <From frame={50}>
 *         <Shot transform={{ x: 1 - moved }}><Rect fill="#4a9eff" /></Shot>
 *       </From>
 *     </>
 *   );
 * }
 * ```
 */
export function Shot({ transform, opacity, children }: ShotProps): ReactNode {
  const panel = panelOf({ kind: "Shot", ...(transform === undefined ? {} : { transform }), ...(opacity === undefined ? {} : { opacity }) });
  return createElement(SHOT_TYPE, { panel }, children);
}
