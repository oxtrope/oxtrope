// Child process for skia.test.ts: loads the skia-canvas copy whose CommonJS entry is argv[2] (a copy with a
// stray `lib/skia.node`) through `loadSkiaCanvas` with the vendored binary, draws, and prints the `.node` files
// the process opened.
import { loadSkiaCanvas, skiaCanvasBinary } from "../../src/node/skia.ts";

const skia = loadSkiaCanvas(process.argv[2] ?? "", skiaCanvasBinary());
const canvas = new skia.Canvas(2, 2, { gpu: false });
canvas.getContext("2d").fillRect(0, 0, 2, 2);
const report = process.report.getReport() as unknown as { sharedObjects: string[] };
process.stdout.write(JSON.stringify(report.sharedObjects.filter((p) => p.endsWith(".node"))) + "\n");
