// Engine test scene for canvas text drawing every face of a font as `Text` does (`resolve_font` with `canvas`):
// a later family with a `wght` axis is drawn at its own clamped weight and a
// later family's `ital` or `slnt` instance as that instance, through the native layout, so none of the canvas-only
// warnings of `skia-canvas` (one weight per font string, the axis on the first face only) is raised. Oxtrope's own
// test fonts (crates/oxtrope-compositor/src/fonts/testdata): "BF Static" is static (weight 400) with only `x`,
// "BF Ital" has `wght` 100–900 and `ital` axes and `H`, "BF Slnt" `wght` 100–900 and `slnt` -20–0 axes and `H`.
import { useLayoutEffect } from "react";
import { register, registerFont, useFrame } from "#engine";

export const log: unknown[] = [];

const testdata = new URL("../../../../../crates/oxtrope-compositor/src/fonts/testdata/", import.meta.url);
void registerFont("BF Static", new URL("italic-static.ttf", testdata).href, { weight: "400" });
void registerFont("BF Ital", new URL("ital-axes.ttf", testdata).href, { weight: "100 900" });
void registerFont("BF Slnt", new URL("slnt-axis.ttf", testdata).href, { weight: "100 900" });

interface Ctx {
  font: string;
  fillText(text: string, x: number, y: number): void;
}
interface DocumentLike {
  createElement(tag: string): { getContext(kind: "2d"): Ctx };
}

const draw = (): void => {
  const ctx = (globalThis as unknown as { document: DocumentLike }).document.createElement("canvas").getContext("2d");
  // `H` is drawn by BF Ital at 400, its own clamped weight: nothing.
  ctx.font = "400 20px 'BF Static', 'BF Ital'";
  ctx.fillText("xH", 10, 30);
  // BF Static at its 400, BF Ital at its own clamped weight 500.
  ctx.font = "500 20px 'BF Static', 'BF Ital'";
  ctx.fillText("xH", 10, 60);
  ctx.fillText("Hx", 10, 90);
  // BF Ital's `ital` instance.
  ctx.font = "oblique 20px 'BF Static', 'BF Ital'";
  ctx.fillText("xH", 10, 120);
  ctx.fillText("H", 10, 150);
  // BF Slnt's `slnt` instance ('slnt' -14).
  ctx.font = "italic 20px 'BF Static', 'BF Slnt'";
  ctx.fillText("xH", 10, 170);
  ctx.fillText("xH", 10, 175);
};

const CanvasFaces = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    draw();
    log.push(frame);
  }, [frame]);
  return null;
};

register([{ id: "CanvasFaces", component: CanvasFaces, width: 320, height: 180, fps: 30, durationInFrames: 2 }]);
