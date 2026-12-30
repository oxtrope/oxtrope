// Engine test scene for canvas `measureText` before any `font` is set: it measures the
// default `10px sans-serif` as `resolve_font` resolves it, like `fillText`. The scene registers Courier
// New as the family "Helvetica", which shadows the installed Helvetica in the native font library, so `sans-serif`
// resolves to Courier New there, while `skia-canvas`'s own matching would still pick the installed Helvetica. Fonts
// are macOS system files, referenced in place and never copied.
import { useLayoutEffect } from "react";
import { register, registerFont, useFrame } from "#engine";

export const log: unknown[] = [];

const COURIER = "file:///System/Library/Fonts/Supplemental/Courier%20New.ttf";
const SAMPLE = "iiiiWWW";

void registerFont("Helvetica", COURIER);

interface Ctx {
  font: string;
  measureText(text: string): { width: number };
}
interface CanvasLike {
  width: number;
  getContext(kind: "2d"): Ctx;
}
const canvas = (): CanvasLike =>
  (globalThis as unknown as { document: { createElement(tag: "canvas"): CanvasLike } }).document.createElement("canvas");

const DefaultFont = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    const fresh = canvas();
    const ctx = fresh.getContext("2d");
    const before = ctx.measureText(SAMPLE).width;
    const font = ctx.font;
    ctx.font = "20px Georgia";
    // Setting the width resets the context, the font included (HTML): the default again.
    fresh.width = 300;
    const reset = ctx.measureText(SAMPLE).width;
    const set = canvas().getContext("2d");
    set.font = "10px sans-serif";
    const courier = canvas().getContext("2d");
    courier.font = "10px 'Courier New'";
    log.push({ before, font, reset, set: set.measureText(SAMPLE).width, courier: courier.measureText(SAMPLE).width });
  }, [frame]);
  return null;
};

/** `measureText` draws nothing, so it reports nothing: a family neither registered nor installed, a codepoint no font has. */
const MeasureOnly = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    const ctx = canvas().getContext("2d");
    const widths = [ctx.measureText("\u{E000}").width];
    ctx.font = "20px 'BF No Such Family'";
    widths.push(ctx.measureText("a\u{E000}").width);
    ctx.font = "20px Georgia";
    widths.push(ctx.measureText("\u{E000}").width);
    log.push(widths.every((w) => w >= 0));
  }, [frame]);
  return null;
};

register([
  { id: "DefaultFont", component: DefaultFont, width: 320, height: 180, fps: 30, durationInFrames: 1 },
  { id: "MeasureOnly", component: MeasureOnly, width: 320, height: 180, fps: 30, durationInFrames: 1 },
]);
