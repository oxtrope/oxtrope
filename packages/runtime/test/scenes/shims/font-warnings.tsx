// Engine test scene for font fallback reports in canvas: a family neither registered
// nor installed, and a codepoint with no glyph in the chain or the fallback list, each drawn several times on two
// frames: exactly one warning each, naming the composition and this file's call site. A missing bold face is
// reported the same way; text the chain draws (and a default-ignorable codepoint) reports nothing, a colour glyph
// (Apple Color Emoji, in the chain) included (logged as `emoji`). Fonts are macOS system fonts.
import { useLayoutEffect } from "react";
import { register, useFrame } from "#engine";

export const log: unknown[] = [];

interface Ctx {
  font: string;
  fillText(text: string, x: number, y: number): void;
  strokeText(text: string, x: number, y: number): void;
  save(): void;
  restore(): void;
}
interface DocumentLike {
  createElement(tag: string): { getContext(kind: "2d"): Ctx };
}

const draw = (frame: number): Record<string, unknown> => {
  const ctx = (globalThis as unknown as { document: DocumentLike }).document.createElement("canvas").getContext("2d");
  ctx.font = "20px 'BF No Such Family'";
  ctx.fillText("Hello", 10, 30); // MISSING FAMILY
  ctx.fillText("again", 10, 60);
  ctx.save();
  ctx.font = "20px Helvetica, 'Apple Color Emoji'";
  const inChain = ctx.font;
  ctx.fillText("a\u{E000}b", 10, 90); // MISSING GLYPH
  ctx.strokeText("\u{E000}", 10, 120);
  ctx.fillText("abc \u{200D}", 10, 150);
  // A colour glyph draws and reports nothing: its face is in the chain.
  let emoji = "no error";
  try {
    ctx.fillText("\u{1F600}", 10, 150);
  } catch (e) {
    emoji = String((e as { code?: unknown }).code);
  }
  ctx.restore();
  const restored = ctx.font;
  ctx.font = "bold 20px 'Arial Rounded MT Bold'";
  ctx.fillText("bold", 10, 170); // MISSING BOLD
  ctx.font = "italic 20px Georgia, serif";
  ctx.fillText("italic", 10, 170);
  // An invalid value leaves the font as it is.
  ctx.font = "nonsense";
  return { frame, inChain, restored, invalidKept: ctx.font, emoji };
};

const FontWarnings = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    log.push(draw(frame));
  }, [frame]);
  return null;
};

register([{ id: "FontWarnings", component: FontWarnings, width: 320, height: 180, fps: 30, durationInFrames: 2 }]);
