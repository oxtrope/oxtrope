// Child process for text-warnings.test.ts: a `NoGpu` session of the composition `TextWarnings` with the session's
// fonts, two frames of `Text` (the 2D model as plain objects) lowered by the native backend. The session writes the
// warning lines to stderr itself (one formatter in Rust). Prints the layer count of each frame on stdout.
import type { Node2D, TextProps } from "@oxtrope/2d";
import { RenderSession } from "../../native/index.js";
import { openFontRegistry, registerFont } from "../../src/node/fonts.ts";
import { nativeBackend } from "../../src/node/packet.ts";

const session = RenderSession.create({
  mode: "NoGpu", composition: "TextWarnings", public_dir: process.cwd(), public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
});
openFontRegistry(session);
// A later family at another weight than the first one's, and a later family's `ital` instance: `Text` draws every
// family as matched, so the canvas-only warnings do not apply (`resolve_font` with `canvas`).
const testdata = new URL("../../../../crates/oxtrope-compositor/src/fonts/testdata/", import.meta.url);
void registerFont("BF Static", new URL("italic-static.ttf", testdata).href, { weight: "400" });
void registerFont("BF Ital", new URL("ital-axes.ttf", testdata).href, { weight: "100 900" });
const text = (props: TextProps): Node2D => ({ kind: "Text", ...props });
const tree: Node2D[] = [{
  kind: "Group", x: 10, y: 10, w: 300, h: 160, children: [
    text({ text: "Hello", font: { family: "'BF No Such Family'", size: 20 } }),
    text({ text: "a\u{E000}b", font: { family: "Helvetica, 'Apple Color Emoji'", size: 20 } }),
    text({ text: "bold", font: { family: "'Arial Rounded MT Bold'", weight: 700, size: 20 } }),
    text({ text: "again", font: { family: "'BF No Such Family'", size: 20 } }),
    text({ text: "\u{E000} abc \u{1F600}", font: { family: "Helvetica, 'Apple Color Emoji'", size: 20 } }),
    text({ text: "plain" }),
    text({ text: "xH", font: { family: "'BF Static', 'BF Ital'", weight: 500, size: 20 } }),
    text({ text: "xH", font: { family: "'BF Static', 'BF Ital'", style: "italic", size: 20 } }),
  ],
}];
const packet = nativeBackend(320, 180, null);
// Two frames of the same tree: each warning once per run.
const counts = [packet(tree, () => undefined).layers.length, packet(tree, () => undefined).layers.length];
session.abort();
process.stdout.write(JSON.stringify(counts) + "\n");
