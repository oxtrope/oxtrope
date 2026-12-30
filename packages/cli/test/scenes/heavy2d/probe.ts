// The heavy 2D probe: Oxtrope's own engine test scene for scenes with many 2D elements, built from the 2D model of
// `@oxtrope/2d` as plain objects, without React. The compositor's time is measured on it (`./measure.sh`). Each kind
// draws `n` animated primitives over the frame:
//
// - `rects`: solid axis-aligned rects, each its own `Solid` layer: the compositor's per-layer cost;
// - `rotated`: rotated rects, merged into SVG documents, an axis-aligned solid after every `RUN` of them breaking the
//   merge, so `n = 5000` gives 56 `Svg` layers between 55 `Solid`s: the rasterizer's cost;
// - `texts`: `Text`s of a few words: text layout and rasterization;
// - `mixed`: two shots, the front one moved and scaled (`PanelTransform`), groups with isolated opacity, clipped
//   groups (a rounded and a turned clip), rotated and solid rects: layers in every place a tile of the kernel can meet.
//
// Positions, sizes and colors: ./geometry.ts. Every frame differs (the elements move with `frame`).
//
// Four more hold content that stays the same between frames, each the first
// user of one cache or of the lack of one; heavy2d.test.ts checks that each has its property:
//
// - `movingTexts`: `n` `Text`s whose characters never change, only their places: the layout memo past its size;
// - `stillLayers`: 8 `Svg` layers of `n` shapes each that never change, beside a ninth that moves: the raster cache;
// - `stillPhoto`: a full-frame `Sprite` of a still file (./photo.ts) under one moving element: the image's upload;
// - `largeSvg`: one `Svg` of `n` still shapes with one moving element in the middle of it, no `layer` hint: the whole
//   document rasterized again on every frame.
import type { Node2D, SvgElement } from "@oxtrope/2d";
import {
  ARIAL, CELLS, HELVETICA, MOVER_FILL, MOVER_PATH, MOVER_STROKE, MOVING_CELL, RUN, STROKE, baseline, cellBox, drawing, mover, rotatedBox,
  solidBox, textBox, type Metrics, type Shape,
} from "./geometry.ts";

export type ProbeKind = "rects" | "rotated" | "texts" | "mixed" | "movingTexts" | "stillLayers" | "stillPhoto" | "largeSvg";

export interface ProbeProps {
  readonly kind: ProbeKind;
  /** The number of primitives; of shapes per still layer in `stillLayers`; of moving elements in `stillPhoto`, always 1. */
  readonly n: number;
}

/** `staticFile("photo.png")`, written out: this module has no runtime in it (./packets.ts runs it in plain Node). */
const PHOTO = "asset://photo.png";

/** The background of the probes that have no picture of their own. */
const BACKGROUND = "#101418";

function solid(i: number, frame: number, w: number, h: number): Node2D {
  const { color, ...box } = solidBox(i, frame, w, h);
  return { kind: "Group", ...box, children: [{ kind: "Rect", fill: color }] };
}

function rotated(i: number, frame: number, w: number, h: number): Node2D {
  const { color, angle, ...box } = rotatedBox(i, frame, w, h);
  return { kind: "Group", ...box, transform: { rotate: angle }, children: [{ kind: "Rect", fill: color }] };
}

/** Text `i` in a font family (`undefined` = the default) of `metrics`, its line height putting the baseline on a whole px. */
function text(i: number, characters: string, family: string | undefined, metrics: Metrics, frame: number, w: number, h: number): Node2D {
  const { color, size, ...box } = textBox(i, frame, w, h);
  const lineHeight = 2 * baseline(metrics, size) - (metrics.ascent - metrics.descent) * size;
  const font = family === undefined ? { size, lineHeight } : { family, size, lineHeight };
  return { kind: "Group", ...box, children: [{ kind: "Text", text: characters, font, color }] };
}

const paths = (shapes: readonly Shape[]): SvgElement[] =>
  shapes.map(({ d, fill, stroke }) => ({ type: "path", attributes: { d, fill, stroke, strokeWidth: STROKE } }));

/** The mover as an SVG element of a `w × h` drawing. */
function moverElement(frame: number, w: number, h: number): SvgElement {
  const { x, y, angle } = mover(frame, w, h);
  return {
    type: "path",
    attributes: { d: MOVER_PATH, fill: MOVER_FILL, stroke: MOVER_STROKE, strokeWidth: STROKE, transform: `translate(${String(x)} ${String(y)}) rotate(${String(angle)})` },
  };
}

function stillLayers(n: number, frame: number, w: number, h: number): Node2D[] {
  return Array.from({ length: CELLS }, (_, i) => {
    const box = cellBox(i, w, h);
    const children = i === MOVING_CELL ? [moverElement(frame, box.w, box.h)] : paths(drawing(i, n, box.w, box.h));
    return { kind: "Group", ...box, children: [{ kind: "Svg", layer: true, children }] };
  });
}

/** One drawing, its middle element the mover: half of the still shapes under it, half over it. */
function largeSvg(n: number, frame: number, w: number, h: number): Node2D {
  const still = paths(drawing(0, n, w, h));
  const half = Math.floor(n / 2);
  return { kind: "Svg", children: [...still.slice(0, half), moverElement(frame, w, h), ...still.slice(half)] };
}

function rects(n: number, frame: number, w: number, h: number): Node2D[] {
  return Array.from({ length: n }, (_, i) => solid(i, frame, w, h));
}

function rotatedRuns(n: number, frame: number, w: number, h: number): Node2D[] {
  const out: Node2D[] = [];
  for (let i = 0; i < n; i++) {
    if (i > 0 && i % RUN === 0) out.push(solid(n + i, frame, w, h));
    out.push(rotated(i, frame, w, h));
  }
  return out;
}

function mixed(n: number, frame: number, w: number, h: number): Node2D[] {
  const third = Math.max(1, Math.floor(n / 3));
  const back: Node2D = {
    kind: "Shot",
    children: [
      { kind: "Rect", fill: "#18202a" },
      ...rects(third, frame, w, h),
      { kind: "Group", opacity: 0.6, children: rects(third, frame + 7, w, h).slice(0, Math.max(1, Math.floor(third / 2))) },
      { kind: "Group", x: w * 0.1, y: h * 0.15, w: w * 0.5, h: h * 0.6, clip: { radius: Math.min(w, h) * 0.05 }, children: rotatedRuns(third, frame, w, h) },
    ],
  };
  const front: Node2D = {
    kind: "Shot",
    transform: { x: 0.2 - 0.01 * frame, y: 0.1, scale: 0.6 },
    opacity: 0.85,
    children: [
      {
        kind: "Group", x: w * 0.2, y: h * 0.2, w: w * 0.6, h: h * 0.6, transform: { rotate: 12 + frame }, clip: true,
        children: [{ kind: "Rect", fill: "#304060" }, ...rects(third, frame + 3, w, h)],
      },
      { kind: "Group", opacity: 0.5, children: rotatedRuns(Math.max(1, Math.floor(third / 2)), frame + 5, w, h) },
    ],
  };
  return [back, front];
}

/** The probe's tree at `frame` for a `w × h` composition. */
export function probeTree(props: ProbeProps, frame: number, w: number, h: number): Node2D[] {
  switch (props.kind) {
    case "rects":
      return [{ kind: "Rect", fill: BACKGROUND }, ...rects(props.n, frame, w, h)];
    case "rotated":
      return [{ kind: "Rect", fill: BACKGROUND }, ...rotatedRuns(props.n, frame, w, h)];
    case "texts":
      return [{ kind: "Rect", fill: BACKGROUND }, ...Array.from({ length: props.n }, (_, i) => text(i, `item ${String(i)} f${String(frame)}`, undefined, HELVETICA, frame, w, h))];
    case "mixed":
      return mixed(props.n, frame, w, h);
    case "movingTexts":
      return [{ kind: "Rect", fill: BACKGROUND }, ...Array.from({ length: props.n }, (_, i) => text(i, `item ${String(i)} stays`, "Arial", ARIAL, frame, w, h))];
    case "stillLayers":
      return [{ kind: "Rect", fill: BACKGROUND }, ...stillLayers(props.n, frame, w, h)];
    case "stillPhoto":
      return [{ kind: "Sprite", src: PHOTO }, { kind: "Svg", layer: true, children: [moverElement(frame, w, h)] }];
    case "largeSvg":
      return [{ kind: "Rect", fill: BACKGROUND }, largeSvg(props.n, frame, w, h)];
  }
}
