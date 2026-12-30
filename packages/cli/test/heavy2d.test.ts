// The heavy 2D probe as an engine test scene, `scenes/heavy2d/`: it must give 0 Metal validation messages at
// 1920 × 1080, 1080 × 1920 and 1080 × 1080 (Metal API and shader validation with `OXTROPE_DEBUG=1`). Its small
// compositions are engine goldens (./goldens.ts); its timing is `scenes/heavy2d/measure.sh` (run on a quiet machine,
// not a test). The four probes with still content are drawn here too, and each is checked for what it is there for on
// its packets. Runs the built `dist/oxtrope.js`.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { inflateSync } from "node:zlib";
import assert from "node:assert/strict";
import { buildPacket, canvasHandles, type Packet } from "@oxtrope/2d";
import { bin, scenesDir } from "./goldens.ts";
import { MOVER_PATH } from "./scenes/heavy2d/geometry.ts";
import { PHOTO_HEIGHT, PHOTO_WIDTH, photoPixels } from "./scenes/heavy2d/photo.ts";
import { probeTree, type ProbeProps } from "./scenes/heavy2d/probe.ts";

const darwin = { skip: process.platform !== "darwin" };
const scene = join(scenesDir, "heavy2d");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-heavy2d-")));
// The caches of the user go here, not to the real home.
process.env.HOME = tmp;
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

void test("the heavy 2D probe under Metal API and shader validation, 0 messages", darwin, () => {
  const runs: [string, string[]][] = [
    ["Rects", []],
    ["RotatedRects", []],
    ["Texts", []],
    ["Mixed", []],
    ["MovingTexts", []],
    ["StillLayers", []],
    ["StillPhoto", []],
    ["LargeSvg", []],
    ["Rects", ["--width=1080", "--height=1920"]],
    ["Mixed", ["--width=1080", "--height=1080"]],
  ];
  for (const [id, flags] of runs) {
    const out = join(tmp, `${id}-${flags.join("")}.png`);
    const env: NodeJS.ProcessEnv = { ...process.env, OXTROPE_DEBUG: "1" };
    delete env.NODE_ENV;
    const r = spawnSync(process.execPath, [bin, "still", "index.ts", id, out, "--frames=3", ...flags],
                        { cwd: scene, encoding: "utf8", env, timeout: 120_000 });
    assert.equal(r.status, 0, `${id} ${flags.join(" ")}: ${r.stderr}`);
    const lines = r.stderr.split("\n").filter((l) => l !== "");
    const banners = lines.filter((l) => / Metal (API|GPU) Validation Enabled$/.test(l));
    assert.equal(banners.length, 2, `${id}: the validation layers are on: ${r.stderr}`);
    assert.deepEqual(lines.filter((l) => !banners.includes(l)), [], `${id} ${flags.join(" ")}`);
    assert.ok(statSync(out).size > 0);
  }
});

/** The layers of a 1920 × 1080 probe at `frame`, and its SVG documents as text. */
function packetOf(props: ProbeProps, frame: number): { layers: Packet["layers"]; svg: string[] } {
  const { layers } = buildPacket(probeTree(props, frame, 1920, 1080), {
    width: 1920, height: 1080,
    measureText: (text) => text.length * 8,
    reportFont: () => undefined,
    canvases: canvasHandles(null),
  });
  const svg = layers.flatMap((l) => (l.bytes === undefined ? [] : [new TextDecoder().decode(l.bytes)]));
  return { layers, svg };
}

void test("MovingTexts moves 1,000 texts whose characters stay", () => {
  const props: ProbeProps = { kind: "movingTexts", n: 1000 };
  const strings = (frame: number): (string | readonly unknown[])[] =>
    probeTree(props, frame, 1920, 1080).flatMap((g) => (g.kind === "Group" ? (g.children ?? []) : [])).flatMap((t) => (t.kind === "Text" ? [t.text] : []));
  assert.equal(new Set(strings(3)).size, 1000);
  assert.deepEqual(strings(3), strings(4));
  assert.notDeepEqual(packetOf(props, 3).svg, packetOf(props, 4).svg);
});

void test("StillLayers has 8 Svg layers equal between frames beside one that moves", () => {
  const props: ProbeProps = { kind: "stillLayers", n: 250 };
  const [a, b] = [packetOf(props, 3), packetOf(props, 4)];
  assert.equal(a.svg.length, 9);
  assert.equal(b.svg.length, 9);
  const same = a.layers.filter((l, i) => {
    if (l.kind !== "Svg") return false;
    assert.ok(l.bytes !== undefined);
    const m = b.layers[i];
    const equal = m?.bytes !== undefined && Buffer.compare(l.bytes, m.bytes) === 0;
    if (equal) assert.deepEqual(m, l);
    return equal;
  });
  assert.equal(same.length, 8);
  assert.equal(new Set(a.svg).size, 9, "nine different documents");
});

void test("StillPhoto is one full-frame Sprite of the same file under one moving Svg layer", () => {
  const props: ProbeProps = { kind: "stillPhoto", n: 1 };
  const [a, b] = [packetOf(props, 3), packetOf(props, 4)];
  assert.deepEqual(a.layers.map((l) => l.kind), ["Sprite", "Svg"]);
  assert.deepEqual(a.layers[0]?.dst_rect, [0, 0, 1920, 1080]);
  assert.deepEqual(a.layers[0], b.layers[0]);
  assert.notDeepEqual(a.svg, b.svg);
});

void test("LargeSvg is one Svg document whose only change is the element inside it", () => {
  const props: ProbeProps = { kind: "largeSvg", n: 2000 };
  const [a, b] = [packetOf(props, 3), packetOf(props, 4)];
  assert.equal(a.svg.length, 1);
  assert.equal(b.svg.length, 1);
  const elements = (doc = ""): string[] => doc.split(/(?=<path )/);
  const [x, y] = [elements(a.svg[0]), elements(b.svg[0])];
  assert.ok(x.length > 2000);
  assert.equal(x.length, y.length);
  const changed = x.flatMap((e, i) => (e === y[i] ? [] : [i]));
  assert.equal(changed.length, 1);
  assert.ok(x[changed[0] ?? 0]?.includes(MOVER_PATH));
});

void test("public/photo.png holds the pixels photo.ts computes", () => {
  const png = readFileSync(join(scene, "public", "photo.png"));
  const idat: Buffer[] = [];
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at))
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") idat.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const rows = inflateSync(Buffer.concat(idat));
  const stride = PHOTO_WIDTH * 3;
  const pixels = Buffer.alloc(stride * PHOTO_HEIGHT);
  for (let y = 0; y < PHOTO_HEIGHT; y++) {
    assert.equal(rows[y * (stride + 1)], 2, "photo.ts filters every row with Up");
    for (let i = 0; i < stride; i++)
      pixels[y * stride + i] = (rows[y * (stride + 1) + 1 + i] ?? 0) + (y === 0 ? 0 : (pixels[(y - 1) * stride + i] ?? 0));
  }
  assert.equal(Buffer.compare(pixels, photoPixels()), 0);
});
