// The canvas text styles are plain values made at their first use: a
// context whose scene draws no text needs no font session, so `save`, `restore`, `reset`, a size change and the
// non-text calls work with `installCanvas()` alone (no `openFontRegistry`, as in a process that only paints shapes).
// Only what needs the font library (the `font` value, a text draw or measure) asks for the session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { installCanvas } from "../src/node/canvas.ts";

installCanvas();

interface Ctx extends Record<string, unknown> {
  save(): void;
  restore(): void;
  reset(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
  measureText(text: string): unknown;
  canvas: { width: number; height: number };
}

void test("save, restore, reset, a size change and the text styles but font need no font session", () => {
  const el = (globalThis as unknown as { document: { createElement(t: string): { width: number; height: number; getContext(k: "2d"): Ctx } } })
    .document.createElement("canvas");
  el.width = 20;
  el.height = 20;
  const ctx = el.getContext("2d");
  ctx.save();
  ctx.textAlign = "center";
  ctx.letterSpacing = "2px";
  ctx.fillStyle = "#f00";
  ctx.fillRect(0, 0, 10, 10);
  ctx.restore();
  assert.deepEqual([ctx.textAlign, ctx.letterSpacing], ["start", "0px"]);
  ctx.save();
  ctx.reset();
  el.width = 30;
  assert.equal(ctx.canvas.width, 30);
  ctx.fillStyle = "#00f";
  ctx.fillRect(0, 0, 10, 10);
  assert.deepEqual([...ctx.getImageData(0, 0, 1, 1).data], [0, 0, 255, 255]);
  // The font and text need the session the host sets up.
  const before = (e: unknown): boolean => (e as Error).message.includes("canvas text before the host set up the runtime");
  assert.throws(() => ctx.font, before);
  assert.throws(() => ctx.measureText("a"), before);
});
