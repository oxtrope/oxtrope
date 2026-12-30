// Child process for skia.test.ts: installs Canvas 2D and opens
// the font registry on a session without GPU as `installRuntime` does (canvas text resolves fonts through the session),
// draws, measures, reads back and encodes through `document.createElement("canvas")`, then prints
// the `.node` files and GPU driver bundles the process loaded. argv[2] = "gpu" also draws on a GPU canvas: the
// control that shows the probe sees a Metal device when one is made.
import { RenderSession } from "../../native/index.js";
import { installCanvas } from "../../src/node/canvas.ts";
import { openFontRegistry } from "../../src/node/fonts.ts";
import { skiaCanvas, skiaCanvasBinary } from "../../src/node/skia.ts";

interface Ctx {
  fillRect(x: number, y: number, w: number, h: number): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
  measureText(text: string): { width: number };
}
interface CanvasLike {
  getContext(kind: "2d"): Ctx;
  toDataURL(): string;
}

installCanvas();
openFontRegistry(RenderSession.create({ mode: "NoGpu", public_dir: process.cwd(), public_overrides: [], stores: [], font_dirs: [], render_slots: 1 }));
const doc = (globalThis as unknown as { document: { createElement(tag: string): CanvasLike } }).document;
const canvas = doc.createElement("canvas");
const ctx = canvas.getContext("2d");
ctx.fillRect(0, 0, 10, 10);
ctx.getImageData(0, 0, 10, 10);
ctx.measureText("text");
canvas.toDataURL();
if (process.argv[2] === "gpu") {
  const skia = skiaCanvas();
  const gpu = new skia.Canvas(10, 10, { gpu: true });
  gpu.getContext("2d").fillRect(0, 0, 10, 10);
  gpu.getContext("2d").getImageData(0, 0, 10, 10);
}

const report = process.report.getReport() as unknown as { sharedObjects: string[] };
process.stdout.write(JSON.stringify({
  binary: skiaCanvasBinary(),
  addons: report.sharedObjects.filter((p) => p.endsWith(".node")),
  // A Metal device loads the GPU driver bundle (AGXMetal… on Apple silicon); linking Metal.framework does not.
  gpuDrivers: report.sharedObjects.filter((p) => /^\/System\/Library\/Extensions\/[^/]+\.bundle\//.test(p)),
}) + "\n");
