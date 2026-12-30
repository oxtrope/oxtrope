// The native backend measures a `Text` without `wrap` only when its width can change a layer's box, and the packet is the
// one it writes with every width measured. The reference is the same tree with `wrap` set to the box width, which
// measures every line: a text of one word breaks nowhere, and `align` works in the same width.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPacket, canvasHandles, type FontSpec, type NativeOptions, type Node2D, type Packet, type TextProps } from "../src/index.ts";
import { probeTree } from "../../cli/test/scenes/heavy2d/probe.ts";

const [W, H] = [320, 180];
const sizeOf = (cssFont: string): number => Number(/([\d.]+)px/u.exec(cssFont)?.[1]);

/** `buildPacket` with a counting measure; every glyph another width, the spacing after all but the last. */
function build(nodes: readonly Node2D[], width = W, height = H): { packet: Packet; measured: string[]; reported: string[] } {
  const measured: string[] = [];
  const reported: string[] = [];
  const one = (text: string, cssFont: string, spacing = 0): number =>
    Array.from(text).reduce((w, c) => w + (0.3 + ((c.codePointAt(0) ?? 0) % 7) / 10) * sizeOf(cssFont), 0) + spacing * (text.length - 1);
  const options: NativeOptions = {
    width, height,
    measureText: (text, cssFont, spacing) => {
      measured.push(text);
      return one(text, cssFont, spacing);
    },
    runEngine: {
      measureRuns: (pieces) => {
        measured.push(pieces.map((p) => p.text).join(""));
        return pieces.reduce((w, p) => w + one(p.text, p.cssFont, p.letterSpacing), 0);
      },
      fontMetrics: (cssFont) => ({ ascent: 0.8 * sizeOf(cssFont), descent: 0.2 * sizeOf(cssFont) }),
    },
    reportFont: (_, text) => reported.push(text),
    canvases: canvasHandles(null),
  };
  return { packet: buildPacket(nodes, options), measured, reported };
}

/** A seeded generator of numbers in [0, 1). */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** A tree of texts in every place whose box the backend joins, cuts or turns; `wrapped`: each measured (above). */
function scene(seed: number, wrapped: boolean): Node2D[] {
  const next = random(seed);
  const pick = <T>(...of: T[]): T => of[Math.floor(next() * of.length)] as T;
  const between = (a: number, b: number): number => a + next() * (b - a);
  const word = (): string => "abcdefgh".repeat(4).slice(0, 1 + Math.floor(next() * 30));
  const node = (depth: number): Node2D => {
    const w = between(10, 200);
    const box = { x: between(-80, W), y: between(-60, H), w, h: between(10, 80) };
    if (depth > 0 && next() < 0.5) {
      const children = Array.from({ length: 1 + Math.floor(next() * 3) }, () => node(depth - 1));
      const effect = pick<object>(
        {}, { opacity: 0.5 }, { clip: true }, { clip: { radius: 6 } }, { transform: { rotate: 33 } }, { transform: { scale: -1.5 } },
        { filter: [{ blur: 5 }] }, { blend: "multiply" }, { layer: true }, { transform: { matrix: [1, 0.1, 0, 0.9, 5, 0, 0.002, 0.001, 1] } },
      );
      return { kind: "Group", ...box, ...effect, children };
    }
    const font: FontSpec = { size: between(6, 40), letterSpacing: pick(0, 0, 3, -9) };
    const text: TextProps["text"] = pick<TextProps["text"]>(
      word(), `${word()}\n${word()}`, `${word()}\n`, [{ text: word(), color: "red" }, { text: word() }], [{ text: word() }, { text: word(), font: { size: 50 } }],
    );
    return {
      kind: "Group", ...box, children: [{
        kind: "Text", text, font, align: pick("left", "center", "right"), ...(next() < 0.2 ? { shadow: { blur: 4, color: "black" } } : {}),
        ...(wrapped ? { wrap: w } : {}),
      }],
    };
  };
  return Array.from({ length: 1 + Math.floor(next() * 12) }, () => node(3));
}

void test("a text's unread width changes nothing in the packet", () => {
  let [read, all] = [0, 0];
  for (let seed = 0; seed < 3000; seed++) {
    const got = build(scene(seed, false));
    const reference = build(scene(seed, true));
    assert.deepStrictEqual(got.packet, reference.packet, `seed ${String(seed)}`);
    assert.deepEqual(got.reported, reference.reported, "font issues are reported for every text, in order");
    read += got.measured.length;
    all += reference.measured.length;
  }
  // The trees hold both cases: widths that set a box and widths that do not.
  assert.ok(read > 0.05 * all && read < 0.9 * all, `${String(read)} of ${String(all)} measured`);
});

void test("texts over the whole frame are not measured", () => {
  for (const kind of ["texts", "movingTexts"] as const)
    for (const frame of [0, 17, 59]) {
      const { packet, measured, reported } = build(probeTree({ kind, n: 1000 }, frame, 1920, 1080), 1920, 1080);
      assert.equal(packet.layers.length, 2);
      assert.equal(reported.length, 1000);
      assert.ok(measured.length <= 20, `${kind} ${String(frame)}: ${String(measured.length)} measured`);
    }
});

void test("a text whose width sets its layer's box is measured once", () => {
  const { packet, measured } = build([{ kind: "Group", x: 10, y: 10, w: 100, h: 30, children: [{ kind: "Text", text: "abc", font: { size: 10 } }] }]);
  assert.deepEqual(measured, ["abc"]);
  // "abc" is 0.9 + 0.3 + 0.4 em wide at 10 px, from x = 10, padded by the size on both sides.
  assert.deepEqual(packet.layers[0]?.dst_rect, [0, 0, 36, 32]);
});
