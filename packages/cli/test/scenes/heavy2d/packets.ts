// The JS half of the heavy 2D probe's timing: SVG serialization and `resvg` together should take under 1.5 ms a frame on
// a cache miss (run by ./measure.sh on a quiet machine, not a test). For each probe composition it times `buildPacket`
// (the native 2D backend: the model → layers, the merged SVG documents serialized) per frame, and writes the frames'
// packets as JSON for the Rust half (`probe_time` in oxtrope-compositor), which times `resvg` on them and the
// compositor.
//
//   node --conditions=oxtrope-source packets.ts <out dir> [frames=60] [warm-up=10]
//
// Text width comes from a fixed stub (0.55 em per character), not from the session's `measure_text`: this harness has
// no session, so the `Texts` row times serialization and line breaking without the native measure calls (the CLI run
// of ./measure.sh, `--profile` `js_ms`, includes them).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPacket, canvasHandles, type NativeOptions, type Packet } from "@oxtrope/2d";
import { probeTree, type ProbeProps } from "./probe.ts";

const [out, framesArg = "60", warmArg = "10"] = process.argv.slice(2);
if (out === undefined) {
  process.stderr.write("usage: packets.ts <out dir> [frames] [warm-up]\n");
  process.exit(2);
}
const FRAMES = Number(framesArg);
const WARM = Number(warmArg);
const W = 1920;
const H = 1080;

/** The four 1920 × 1080 compositions of ./index.ts whose stages are measured, with their default props. The four with
 * still content are timed end to end only (`--profile`): `probe_time` takes no `Sprite`. */
const PROBES: readonly [string, ProbeProps][] = [
  ["Rects", { kind: "rects", n: 5000 }],
  ["RotatedRects", { kind: "rotated", n: 5000 }],
  ["Texts", { kind: "texts", n: 1000 }],
  ["Mixed", { kind: "mixed", n: 3000 }],
];

const sizeOf = (cssFont: string): number => Number(/(\d+(?:\.\d+)?)px/.exec(cssFont)?.[1] ?? "10");

const median = (v: readonly number[]): number => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? NaN;

/** A packet as JSON: the SVG documents as text. */
const json = (p: Packet) => ({
  shots: p.shots,
  groups: p.groups,
  layers: p.layers.map(({ bytes, ...l }) => (bytes === undefined ? l : { ...l, svg: new TextDecoder().decode(bytes) })),
});

mkdirSync(out, { recursive: true });
const report: Record<string, unknown> = {};
for (const [id, props] of PROBES) {
  const options: NativeOptions = {
    width: W, height: H,
    measureText: (text, cssFont) => text.length * 0.55 * sizeOf(cssFont),
    reportFont: () => undefined,
    canvases: canvasHandles(null),
  };
  const times: number[] = [];
  const packets: ReturnType<typeof json>[] = [];
  for (let i = 0; i < WARM + FRAMES; i++) {
    const frame = i % 60;
    const nodes = probeTree(props, frame, W, H);
    const t0 = process.hrtime.bigint();
    const p = buildPacket(nodes, options);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    if (i >= WARM) {
      times.push(ms);
      packets.push(json(p));
    }
  }
  const layers = packets[0]?.layers ?? [];
  const svg = layers.filter((l) => l.kind === "Svg");
  report[id] = {
    frames: FRAMES,
    layers: layers.length,
    svg_layers: svg.length,
    svg_bytes: svg.reduce((n, l) => n + ("svg" in l ? l.svg.length : 0), 0),
    serialize_ms: { median: median(times), min: Math.min(...times), max: Math.max(...times) },
  };
  writeFileSync(join(out, `${id}.json`), JSON.stringify({ width: W, height: H, frames: packets }));
}
writeFileSync(join(out, "serialize.json"), `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
