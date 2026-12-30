// Engine test scene without 3D and without Canvas 2D: its render loads neither `three` nor `skia-canvas`. `Canvas` is
// the same picture with a canvas made in it, the control of that check.
import { Rect, register } from "#engine";

const Plain = () => <Rect fill="#cc6633" />;

const Canvas = () => {
  (globalThis as unknown as { document: { createElement(tag: string): unknown } }).document.createElement("canvas");
  return <Plain />;
};

register([
  { id: "Plain", component: Plain, width: 32, height: 32, fps: 30, durationInFrames: 2 },
  { id: "Canvas", component: Canvas, width: 32, height: 32, fps: 30, durationInFrames: 2 },
]);
