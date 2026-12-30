// Engine test scene for the seam between frontends and the 2D model: `seamScene` is built only on
// the 2D model of `@oxtrope/2d` as plain objects (`scene(ctx) → tree`, no React); `index.tsx`'s `SeamReact`
// is its React counterpart and must give the same PNG bytes. Both draw from one description (`seamParts`), so they
// cannot drift: two `Shot`s (a transform and an opacity), `Group` (transform, opacity, clip), `Rect` (a color and a
// gradient), `Sprite` (a file with `fit="contain"`, a `uv` cutout, a canvas), `Text` and `Svg` (elements with an
// `<image>`). Every frame differs, so a frame drawn with another frame's data shows.
import type { Node2D, SvgElement } from "@oxtrope/2d";
import { staticFile, type SceneContext } from "@oxtrope/runtime";
import type { CanvasSource } from "@oxtrope/2d";

/** `document.createElement("canvas")` of the runtime, typed without the DOM library. */
interface Canvas2d extends CanvasSource {
  width: number;
  height: number;
  getContext(kind: "2d"): (ReturnType<CanvasSource["getContext"]> & {
    fillStyle: string;
    fillRect(x: number, y: number, w: number, h: number): void;
  }) | null;
}

/** One canvas per frame value (immutable once given), shared by both frontends. */
const canvases = new Map<number, Canvas2d>();
export function seamCanvas(frame: number): Canvas2d {
  const known = canvases.get(frame);
  if (known !== undefined) return known;
  const canvas = (globalThis as unknown as { document: { createElement(tag: "canvas"): Canvas2d } }).document.createElement("canvas");
  canvas.width = 8;
  canvas.height = 8;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("no 2d context");
  ctx.fillStyle = "#ff8000";
  ctx.fillRect(0, 0, 8, 8);
  ctx.fillStyle = "#003080";
  ctx.fillRect(frame % 8, 0, 2, 8);
  canvases.set(frame, canvas);
  return canvas;
}

export const SEAM_VIDEO = { width: 96, height: 54, fps: 30, durationInFrames: 8 } as const;

/** The SVG content: element objects under the model's attribute rules. */
export const seamSvg = (frame: number): SvgElement[] => [
  { type: "rect", attributes: { x: 1, y: 1, width: 18, height: 12, rx: 3, fill: "#40c060", stroke: "#ffffff", strokeWidth: 1 } },
  { type: "circle", attributes: { cx: 4 + frame * 3, cy: 7, r: 3, fill: "#c03060" } },
  { type: "image", attributes: { href: staticFile("img/quad.png"), x: 12, y: 3, width: 6, height: 6 } },
];

/** The frame's tree, as the 2D model: what the React counterpart's host tree converts to. */
export function seamTree(frame: number): Node2D[] {
  const back: Node2D = {
    kind: "Shot",
    children: [
      { kind: "Rect", fill: { stops: [{ offset: 0, color: "#102030" }, { offset: 1, color: "#304050" }] } },
      { kind: "Group", x: 2 + 3 * frame, y: 2, w: 12, h: 10, transform: { rotate: 10 * frame }, children: [{ kind: "Rect", fill: "#e04040", radius: 2 }] },
      { kind: "Group", x: 20, y: 2, w: 20, h: 14, children: [{ kind: "Svg", viewBox: "0 0 20 14", children: seamSvg(frame) }] },
      { kind: "Group", x: 44, y: 2, w: 16, h: 10, children: [{ kind: "Sprite", src: staticFile("img/quad.png"), fit: "contain", nearest: true }] },
      { kind: "Group", x: 62, y: 2, w: 8, h: 8, children: [{ kind: "Sprite", src: staticFile("img/strip.png"), uv: { x: 1, y: 0, w: 2, h: 1 }, nearest: true }] },
      {
        kind: "Group", x: 2, y: 20, w: 60, h: 16,
        children: [{ kind: "Text", text: `frame ${String(frame)}`, font: { size: 10 }, color: "#ffffff" }],
      },
    ],
  };
  const front: Node2D = {
    kind: "Shot",
    transform: { x: 0.05 * frame, y: 0.1, scale: 0.75 },
    opacity: 0.8,
    children: [
      {
        kind: "Group", x: 60, y: 24, w: 12, h: 12, opacity: 0.7, clip: { radius: 3 },
        children: [{ kind: "Group", w: 24, h: 12, children: [{ kind: "Sprite", src: seamCanvas(frame) }] }],
      },
      { kind: "Group", x: 76, y: 30, w: 16, h: 16, transform: { scale: 1.2, skewX: 10 }, children: [{ kind: "Rect", stroke: "#20e0e0", strokeWidth: 2 }] },
    ],
  };
  return [back, front];
}

/** The frontend without React: `scene(ctx) → tree`; nothing to wait for, so it defers nothing. */
export const seamScene = (ctx: SceneContext): Node2D[] => seamTree(ctx.frame);
