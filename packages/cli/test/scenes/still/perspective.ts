// The matrices of the perspective scenes, shared by the scene and still.test.ts, which computes their pixels.

/** `Perspective` cell 0: a card tilted away, w = 1 + 0.02·x (about its top-left corner). */
export const PERSPECTIVE_TILT = [1, 0, 0, 1, 0, 0, 0.02, 0, 1];
/** `Perspective` cell 1: w = 1 − 0.04·x + 0.01·y, behind the viewer to the right. */
export const PERSPECTIVE_BEHIND = [1, 0, 0, 1, 0, 0, -0.04, 0.01, 1];
/** `PerspectiveGroup`: a skewed, tilted plane. */
export const PERSPECTIVE_GROUP = [1, 0, -0.2, 1, 0, 0, 0.012, 0.006, 1];
