// Engine test scene of `oxtrope still`. `Layers` draws every basic layer kind of the native compositor: a `SolidRect`
// (`Rect`), an `Rgba` layer (`Svg`, with an `<image>` from the library), `Sprite`s from a library image and from a
// canvas, isolated group opacity and a `Group` clip (`FrameLayer.clip` → the clip stack, `CompositeClip`). Every frame
// differs, so a seek that drew another frame shows; each frame logs `FRAME` with the process id. Some of the other
// compositions fail on purpose.
import { createElement, use, useLayoutEffect, type ReactNode } from "react";
import type { Node2D, SvgChild } from "@oxtrope/2d";
import { pathToFileURL } from "node:url";
import { ImageLoader, NearestFilter, OrthographicCamera, SRGBColorSpace, TextureLoader, type Texture } from "three";
import {
  Group, Mask, Rect, Shot, Sprite, Stage, Svg, Text, Video, emit, queryText, register, registerFont, staticFile, textPaths, useFrame, useVideo,
  writeOutput,
  type CanvasSource,
} from "#engine";
import { register as registerScenes } from "@oxtrope/runtime";
import { SEAM_VIDEO, seamScene, seamTree } from "./seam.ts";
import { GRADIENT_CELL, GRADIENT_CELLS } from "./gradients.ts";
import { SWEEP_CELL, SWEEP_GLYPHS, SWEEP_SIZE } from "./sweep.ts";
import {
  COLOR_BOX, COLOR_CELL, COLOR_GLYPHS, COLOR_ORIGIN, COLOR_ROTATE, COLOR_SCALE, COLOR_SIZE, COMPOSITE_CASES, COMPOSITE_CELL, COMPOSITE_ORIGIN,
  COMPOSITE_SIZE,
} from "./colors.ts";
import { PERSPECTIVE_BEHIND, PERSPECTIVE_GROUP, PERSPECTIVE_TILT } from "./perspective.ts";
import { MARK_H, RUNS_H, RUNS_TEXTS, RUNS_W } from "./textruns.ts";
import { AXES_MARK_H, AXES_ROW, AXES_TEXTS, AXES_W, PATHS_CELL, PATHS_GAP, PATHS_ORIGIN, PATHS_TEXTS } from "./textpaths.ts";
import { THIN_CASES, THIN_CELL, THIN_GRADIENT, THIN_GROUP_CELL, THIN_GROUP_PATH, THIN_OFFSETS, thinOffset } from "./thin.ts";
import { SLIDE_XS } from "./slide.ts";

const QUAD = staticFile("img/quad.png");

/** `document.createElement("canvas")` of the runtime; typed here without the DOM library. */
interface Canvas2d extends CanvasSource {
  width: number;
  height: number;
  getContext(kind: "2d"): (ReturnType<CanvasSource["getContext"]> & {
    fillStyle: string;
    fillRect(x: number, y: number, w: number, h: number): void;
    beginPath(): void;
    arc(x: number, y: number, r: number, a0: number, a1: number): void;
    fill(): void;
    drawImage(image: unknown, x: number, y: number): void;
  }) | null;
}
const createCanvas = (): Canvas2d =>
  (globalThis as unknown as { document: { createElement(tag: "canvas"): Canvas2d } }).document.createElement("canvas");

/** A canvas drawn once per frame value; the same canvas object for the same frame (immutable once given). */
const canvases = new Map<number, Canvas2d>();
const canvasFor = (frame: number): Canvas2d => {
  const known = canvases.get(frame);
  if (known !== undefined) return known;
  const canvas = createCanvas();
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("no 2d context");
  ctx.fillStyle = "#1e90ff";
  ctx.fillRect(0, 0, 16, 16);
  ctx.fillStyle = "rgba(255, 255, 255, 0.75)";
  ctx.beginPath();
  ctx.arc(8, 8, 2 + frame, 0, 2 * Math.PI);
  ctx.fill();
  canvases.set(frame, canvas);
  return canvas;
};

const Layers = () => {
  const frame = useFrame();
  // The order of the frames and the process that drew them (one for all). `emit` belongs to `run`; the logs go to stderr.
  useLayoutEffect(() => {
    console.log(`FRAME ${JSON.stringify({ frame, pid: process.pid })}`);
  }, [frame]);
  return (
    <Group>
      <Rect fill="#202830" />
      <Group x={2 + 4 * frame} y={2} w={10} h={10}>
        <Rect fill="#e04040" />
      </Group>
      <Group x={20} y={2} w={20} h={14}>
        <Svg viewBox="0 0 20 14">
          <rect x="1" y="1" width="18" height="12" rx="3" fill="#40c060" stroke="#ffffff" strokeWidth="1" />
          <image href={QUAD} x="6" y="3" width="8" height="8" />
        </Svg>
      </Group>
      <Group x={44} y={2} w={16} h={16}>
        <Sprite src={QUAD} nearest />
      </Group>
      <Group x={2} y={18} w={28} h={16} opacity={0.6}>
        <Rect fill="#f0c020" />
        <Group x={8} y={4} w={12} h={8}>
          <Rect fill="#8040e0" />
        </Group>
      </Group>
      {/* The clip cuts the canvas Sprite to the group box: half of it shows. */}
      <Group x={36} y={20} w={10} h={14} clip>
        <Group w={20} h={14}>
          <Sprite src={canvasFor(frame)} />
        </Group>
      </Group>
    </Group>
  );
};

/**
 * A `Sprite` with a cutout and with `fit="cover"` on a file, which need its real size (`SourceSizes` through the
 * decoder). `img/strip.png` is 4×1: red, green, blue, white. Left box: `uv` = its green and blue pixels; right box
 * (8×8): `cover` scales the strip to 32×8, so its middle (x 1.5..2.5: green, blue) shows.
 */
const SpriteFit = () => (
  <Group>
    <Group w={8} h={8}>
      <Sprite src={staticFile("img/strip.png")} uv={{ x: 1, y: 0, w: 2, h: 1 }} nearest />
    </Group>
    <Group x={8} w={8} h={8}>
      <Sprite src={staticFile("img/strip.png")} fit="cover" nearest />
    </Group>
  </Group>
);

/** A missing image file = code 1, the line names the full path. */
const MissingImage = () => <Sprite src={staticFile("img/missing.png")} />;

/**
 * An address of the shared vector list as written (no `staticFile`) through the packet's
 * image sources, a `Sprite` `src` or an SVG `<image href>`; the PNG or the exit code is compared with `fetch`'s.
 */
const AssetUrl = ({ src, via }: { src: string; via: "sprite" | "svg" }) =>
  via === "sprite" ? <Sprite src={src} nearest /> : (
    <Svg viewBox="0 0 16 16">
      <image href={src} x="0" y="0" width="16" height="16" />
    </Svg>
  );

/** An `Svg` made to exhaust the renderer: 40 groups of two `<use>` of the group before, 40 masks of two `<rect>` with the mask before, or 20,000 nested `<g>`. */
const HostileSvg = ({ form }: { form: "uses" | "masks" | "deep" }) => {
  let deep = <rect width="4" height="4" />;
  if (form === "deep") for (let i = 0; i < 20_000; i++) deep = <g>{deep}</g>;
  return (
    <Svg>
      <g id="g0">{deep}</g>
      {form === "uses" && Array.from({ length: 40 }, (_, i) => (
        <g key={i} id={`g${String(i + 1)}`}><use href={`#g${String(i)}`} /><use href={`#g${String(i)}`} /></g>
      ))}
      {form === "masks" && Array.from({ length: 41 }, (_, i) => {
        const rect = <rect width="9" height="9" {...(i > 0 && { mask: `url(#m${String(i - 1)})` })} />;
        return i < 40 ? <mask key={i} id={`m${String(i)}`}>{rect}{rect}</mask> : <g key={i}>{rect}</g>;
      })}
    </Svg>
  );
};

/**
 * A `Video` showing `clips/<src>` at time `frame` (composition frames) beside a moving rect; the
 * test maps `clips/` to a directory of clips it made (`--public-override`).
 */
const VideoLayer = ({ src, fit }: { src: string; fit: "contain" | "fill" | "cover" }) => {
  const frame = useFrame();
  useLayoutEffect(() => {
    console.log(`FRAME ${JSON.stringify({ frame, pid: process.pid })}`);
  }, [frame]);
  return (
    <Group>
      <Rect fill="#204060" />
      <Video src={staticFile(`clips/${src}`)} frame={frame} w={16} h={16} fit={fit} />
    </Group>
  );
};

/**
 * A scene whose JavaScript keeps more than the V8 heap budget holds (still.test.ts gives it a small one). With
 * `OX_HOG_TMP` (an output directory) it first leaves this process's temporary files there, as a write in flight would,
 * for the launcher to remove.
 */
const heapHog: unknown[] = [];
const HeapHog = () => {
  const dir = process.env["OX_HOG_TMP"];
  if (dir !== undefined) {
    const fs = process.getBuiltinModule("node:fs");
    fs.mkdirSync(`${dir}/.oxtrope-tmp`, { recursive: true });
    for (const name of [`h.${String(process.pid)}.0.tmp.png`, `h.${String(process.pid)}.0.lock`])
      fs.writeFileSync(`${dir}/.oxtrope-tmp/${name}`, "");
  }
  for (;;) heapHog.push(Array.from({ length: 1024 }, (_, i) => ({ i })));
};

/** A `<Stage>` in a still render: an 8 × 8 red plane at the top left of a 16 × 16 frame, the rest black. */
const StageLayer = () => (
  <Stage width={8} height={8} toneMapping="none">
    <mesh>
      <planeGeometry args={[100, 100]} />
      <meshBasicMaterial color="#ff0000" />
    </mesh>
  </Stage>
);

/**
 * Output scaling: `<Stage>`s composed with 2D layers, and 2D layers alone, at
 * any `--scale`. Both compositions are 48 × 30; `COMPOSED` (the test's expected composition) lists their geometry. Each
 * stage draws `halves`: red above, green below, under an orthographic camera over [-1, 1]², so the 2D layout of its box
 * and its Y-flip show.
 */
const halvesCamera = (() => {
  const c = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  c.position.set(0, 0, 5);
  (c as OrthographicCamera & { manual: boolean }).manual = true;
  return c;
})();
const halves = (w: number, h: number) => (
  <Stage width={w} height={h} camera={halvesCamera} toneMapping="none">
    <mesh position={[0, 1, 0]}>
      <planeGeometry args={[4, 2]} />
      <meshBasicMaterial color="#ff0000" />
    </mesh>
    <mesh position={[0, -1, 0]}>
      <planeGeometry args={[4, 2]} />
      <meshBasicMaterial color="#00ff00" />
    </mesh>
  </Stage>
);

/**
 * A stage over a 2D layer (the blue `Solid` under stage A) and under 2D layers (the yellow `Solid` over A, the magenta
 * rounded `Rect`, an SVG layer, over B); stage B under a group turned 30° with a clip, its box larger than the clip.
 */
const StageComposed = () => (
  <Group>
    <Rect fill="#202830" />
    <Group x={1} y={1} w={16} h={14}><Rect fill="#2050e0" /></Group>
    <Group x={8} y={9} w={16} h={16}>{halves(16, 16)}</Group>
    <Group x={16} y={17} w={10} h={8}><Rect fill="#f0c020" /></Group>
    <Group x={28} y={6} w={14} h={14} transform={{ rotate: 30 }} clip>
      <Group x={-4} y={-4} w={22} h={22}>{halves(22, 22)}</Group>
    </Group>
    <Group x={33} y={18} w={10} h={8}><Rect fill="#e040e0" radius={2} /></Group>
  </Group>
);

/** A layer of every kind, an SVG layer with a PNG and an SVG `<image>`; needs `clips/clip.mp4`, which the test maps. */
const EveryLayer = () => (
  <Group>
    <Rect fill="#202830" />
    <Group w={8} h={8}>
      <Svg viewBox="0 0 8 8">
        <image href={QUAD} width="4" height="8" />
        <image href={staticFile("img/nested.svg")} x="4" width="4" height="8" />
      </Svg>
    </Group>
    <Group x={8} w={8} h={8}><SpriteOnly /></Group>
    <Group x={16} w={8} h={8}><Video src={staticFile("clips/clip.mp4")} frame={0} w={8} h={8} /></Group>
    <Group x={24} w={8} h={8}>{halves(8, 8)}</Group>
    <Group x={4} y={2} w={8} h={4} backdropBlur={2} />
  </Group>
);
const SpriteOnly = () => <Sprite src={QUAD} nearest />;

/**
 * 2D layers only: a solid, an SVG layer (a rounded `Rect`), a `Sprite` (`img/strip.png`: red, green, blue, white), and
 * under a group turned 30° with a clip a larger `Sprite` (a non-SVG layer under the clip stack) and a turned `Rect` (SVG
 * under the clip path); a group with opacity, which the expected composition leaves out (goldens only).
 */
const Composed2D = () => (
  <Group>
    <Rect fill="#182028" />
    <Group x={2} y={2} w={16} h={10}><Rect fill="#40c060" radius={3} /></Group>
    <Group x={20} y={2} w={8} h={8}><Sprite src={staticFile("img/strip.png")} nearest /></Group>
    <Group x={28} y={6} w={14} h={14} transform={{ rotate: 30 }} clip>
      <Group x={-4} y={-4} w={22} h={22}><Sprite src={staticFile("img/strip.png")} nearest /></Group>
      <Group x={2} y={7} w={10} h={6}><Rect fill="#f0c020" /></Group>
    </Group>
    <Group x={2} y={16} w={20} h={12} opacity={0.5}>
      <Rect fill="#e04040" />
      <Group x={4} y={4} w={8} h={4}><Sprite src={staticFile("img/strip.png")} nearest /></Group>
    </Group>
  </Group>
);

/**
 * SVG `<text>` in families neither registered nor installed, in two SVG layers (a Sprite between
 * them keeps them apart) rasterized in parallel, on two frames: one line per family, the family both layers miss
 * named at the first layer's element path.
 */
const SvgFontWarning = () => {
  const frame = useFrame();
  return (
    <Group>
      <Group w={20} h={16}>
        <Svg viewBox="0 0 20 16">
          <text x="2" y="12" fontFamily="BF No Such Family" fontSize="10">{`f${String(frame)}`}</text>
        </Svg>
      </Group>
      <Group x={20} w={4} h={4}>
        <Sprite src={QUAD} />
      </Group>
      <Group x={24} w={16} h={16}>
        <Svg viewBox="0 0 16 16">
          <text x="2" y="12" fontFamily="BF No Such Family" fontSize="10">b</text>
          <text x="2" y="12" fontFamily="BF Second Family" fontSize="10">c</text>
        </Svg>
      </Group>
    </Group>
  );
};

/**
 * EXIF orientation and ICC profiles: every fixture of `crates/oxtrope-assets/testdata/orient` (the
 * `orient` overlay of oxtrope.config.json; 8 orientations per format, the two profiles per format, the LUT-only
 * and the unreadable profile), one row each, through the converting 2D consumers: a `Sprite` (column 0), an SVG
 * `<image>` (column 1), canvas `drawImage` of the `BareImage` from `ImageLoader` (column 2) and an SVG `<image>` of the
 * file's bytes as a `data:` URL (column 3). Each cell is 24×16, the upright size.
 */
const ORIENT_FILES = [
  ...["jpg", "png", "webp"].flatMap((ext) => [
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((o) => `orient/orient-${String(o)}.${ext}`),
    `orient/icc-srgb.${ext}`,
    `orient/icc-other.${ext}`,
  ]),
  "orient/icc-lut.png",
  "orient/icc-broken.png",
];

let orientDataUrls: Promise<string[]> | undefined;
/** Each fixture as a base64 `data:` URL (its bytes through `fetch`). */
const orientData = (): string[] => {
  orientDataUrls ??= Promise.all(ORIENT_FILES.map(async (f) => {
    const bytes = new Uint8Array(await (await fetch(staticFile(f))).arrayBuffer());
    return `data:application/octet-stream;base64,${Buffer.from(bytes).toString("base64")}`;
  }));
  return use(orientDataUrls);
};

let orientImages: Promise<unknown[]> | undefined;
const orientCanvases = (): Canvas2d[] => {
  orientImages ??= Promise.all(ORIENT_FILES.map((f) => new ImageLoader().loadAsync(staticFile(f))));
  return use(orientImages).map((image) => {
    const canvas = createCanvas();
    canvas.width = 24;
    canvas.height = 16;
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("no 2d context");
    ctx.drawImage(image, 0, 0);
    return canvas;
  });
};

const Orientation = () => {
  const canvases = orientCanvases();
  const data = orientData();
  return (
    <Group>
      {ORIENT_FILES.map((f, row) => (
        <Group key={f} y={16 * row} w={96} h={16}>
          <Group w={24} h={16}>
            <Sprite src={staticFile(f)} nearest />
          </Group>
          <Group x={24} w={24} h={16}>
            <Svg viewBox="0 0 24 16">
              <image href={staticFile(f)} x="0" y="0" width="24" height="16" />
            </Svg>
          </Group>
          <Group x={48} w={24} h={16}>
            {canvases[row] === undefined ? null : <Sprite src={canvases[row]} nearest />}
          </Group>
          <Group x={72} w={24} h={16}>
            <Svg viewBox="0 0 24 16">
              <image href={data[row]} x="0" y="0" width="24" height="16" />
            </Svg>
          </Group>
        </Group>
      ))}
    </Group>
  );
};

/**
 * The raster buffer and filters: a 600 × 600 document whose filters bring content in from 400 px away and blur it,
 * at `SLIDE_XS[frame]` in a 640 × 600 frame, as an `Svg`, as a `Sprite` of the same file (`img/slide.svg`) and as a
 * `Sprite` of a cutout that starts at a fraction of a px.
 */
const slide = (form: "svg" | "sprite" | "cutout") => () => (
  <Group x={SLIDE_XS[useFrame()] ?? 0} w={form === "cutout" ? 589 : 600} h={600}>
    {form === "svg" ? (
      <Svg viewBox="0 0 600 600">
        <filter id="slide-offset" filterUnits="userSpaceOnUse" x={0} y={0} width={600} height={600}><feOffset dx={400}/></filter>
        <filter id="slide-back" filterUnits="userSpaceOnUse" x={0} y={0} width={600} height={600}><feOffset dx={-400}/></filter>
        <filter id="slide-blur"><feGaussianBlur stdDeviation={40}/></filter>
        <rect x={60} y={20} width={140} height={80} fill="red" filter="url(#slide-offset)"/>
        <rect x={400} y={120} width={140} height={80} fill="green" filter="url(#slide-back)"/>
        <rect x={60} y={300} width={480} height={240} fill="blue" filter="url(#slide-blur)"/>
      </Svg>
    ) : (
      <Sprite src={staticFile("img/slide.svg")} {...(form === "cutout" ? { uv: { x: 10.3, y: 0, w: 589, h: 600 } } : {})} />
    )}
  </Group>
);

/**
 * An SVG image, told by its signature, drawn by each source form, one 64 × 32 cell each (red left half, blue
 * right half, `img/halves.svg`): a `Sprite` of the file (rasterized at device size), an SVG `<image>` of the file and of
 * a `data:image/svg+xml` URL (drawn as vectors), a `Sprite` of a file whose own `<image>` is the first file (also one
 * with a DTD), and through the loaders, which rasterize a file once at its own 64 × 32 px (`img/nested.svg`): canvas
 * `drawImage` of the `BareImage` from `ImageLoader`, and a `<Stage>` plane textured from `TextureLoader`, both shown
 * with nearest sampling.
 */
let svgLoads: Promise<[unknown, Texture]> | undefined;
const svgCanvas = (image: unknown): Canvas2d => {
  const canvas = createCanvas();
  canvas.width = 64;
  canvas.height = 32;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("no 2d context");
  ctx.drawImage(image, 0, 0);
  return canvas;
};
const HALVES_DATA = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2 1"><rect width="1" height="1" fill="#ff0000"/><rect x="1" width="1" height="1" fill="#0000ff"/></svg>',
)}`;
const SvgImages = () => {
  svgLoads ??= Promise.all([
    new ImageLoader().loadAsync(staticFile("img/nested.svg")),
    new TextureLoader().loadAsync(staticFile("img/nested.svg")),
  ]);
  const [image, texture] = use(svgLoads);
  texture.colorSpace = SRGBColorSpace;
  texture.magFilter = NearestFilter;
  texture.minFilter = NearestFilter;
  return (
  <Group>
    <Group w={64} h={32}>
      <Sprite src={staticFile("img/halves.svg")} />
    </Group>
    <Group x={64} w={64} h={32}>
      <Svg viewBox="0 0 64 32">
        <image href={staticFile("img/halves.svg")} width="64" height="32" />
      </Svg>
    </Group>
    <Group x={128} w={64} h={32}>
      <Svg viewBox="0 0 64 32">
        <image href={HALVES_DATA} width="64" height="32" />
      </Svg>
    </Group>
    <Group x={192} w={64} h={32}>
      <Sprite src={staticFile("img/nested.svg")} fit="contain" />
    </Group>
    <Group x={256} w={64} h={32}>
      <Sprite src={staticFile("img/doctype.svg")} />
    </Group>
    <Group x={320} w={64} h={32}>
      <Sprite src={svgCanvas(image)} nearest />
    </Group>
    <Group x={384} w={64} h={32}>
      <Stage width={64} height={32} camera={halvesCamera} toneMapping="none">
        <mesh>
          <planeGeometry args={[2, 2]} />
          <meshBasicMaterial map={texture} />
        </mesh>
      </Stage>
    </Group>
  </Group>
  );
};

/**
 * Scene outputs from `still`: an `emit` line per frame on `stdout` and a file per frame
 * through `writeOutput` into `--out-dir` (awaited under Suspense), next to the PNG.
 */
const writes = new Map<number, Promise<void>>();
const Outputs = () => {
  const frame = useFrame();
  let write = writes.get(frame);
  if (write === undefined) {
    emit("STILL", { frame });
    write = writeOutput(`frames/${String(frame)}.json`, JSON.stringify({ frame }));
    writes.set(frame, write);
  }
  use(write);
  return <Rect fill="#204080" />;
};

/**
 * `--width`/`--height`: the left half red, the right half blue, laid out from the size the
 * scene sees (`useVideo()`), which it logs as `SIZE`; `metadata` sets the height, which a flag overrides.
 */
const Size = () => {
  const { width, height } = useVideo();
  useLayoutEffect(() => {
    console.log(`SIZE ${JSON.stringify({ width, height })}`);
  }, [width, height]);
  return (
    <Group>
      <Group w={width / 2}><Rect fill="#ff0000" /></Group>
      <Group x={width / 2} w={width / 2}><Rect fill="#0000ff" /></Group>
    </Group>
  );
};

/**
 * Colour emoji (Apple Color Emoji, `sbix`) in `Text` and in canvas `fillText`.
 * `EmojiPlacement`: one frame per size of `EMOJI_SIZES`; `EmojiPlacement160`: one frame at 160 px, the size of the
 * largest strike, which `Text` scales and canvas draws as it is (the same artwork in both). Each cell holds `"H "` and
 * one emoji case: row 0 is `Text`, rows 1–6 a canvas per
 * `textBaseline`, each shown by a `Sprite` at 1:1. Column 5 names Apple Color Emoji first in the chain; column 6 a
 * colour font file the scene registers (`OX_SCENE_EMOJI`, a path the test gives); the others reach Apple Color Emoji
 * through the fallback list. The test compares the emoji's place against the `H` in both.
 */
const EMOJI_SIZES = [16, 20, 24, 32, 40, 48, 64, 80] as const;
const EMOJI_CASES = ["\u{1F600}", "\u{1F44D}\u{1F3FD}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u{1F1F5}\u{1F1F1}", "\u2764\uFE0F", "\u{1F600}", "\u{1F600}"] as const;
const EMOJI_BASELINES = ["top", "hanging", "middle", "alphabetic", "ideographic", "bottom"] as const;
const sceneEmoji = process.env.OX_SCENE_EMOJI;
if (sceneEmoji !== undefined) void registerFont("BF Scene Emoji", pathToFileURL(sceneEmoji).href);
const emojiFamily = (col: number): string =>
  col === 5 ? "'Apple Color Emoji', Helvetica" : col === 6 ? "'BF Scene Emoji', Helvetica" : "Helvetica";
/** The cell size: 3 em of the largest size wide and high, plus a margin. */
const cellOf = (sizes: readonly number[]): number => 3 * Math.max(...sizes) + 16;
const CELL = cellOf(EMOJI_SIZES);
const CELL_160 = cellOf([160]);

interface TextCtx {
  font: string;
  textBaseline: string;
  fillStyle: string;
  fillText(text: string, x: number, y: number): void;
}
const emojiCanvases = new Map<string, Canvas2d>();
const emojiCanvas = (cell: number, size: number, col: number, baseline: string): Canvas2d => {
  const key = `${String(cell)} ${String(size)} ${String(col)} ${baseline}`;
  const known = emojiCanvases.get(key);
  if (known !== undefined) return known;
  const canvas = createCanvas();
  canvas.width = cell;
  canvas.height = cell;
  const ctx = canvas.getContext("2d") as unknown as TextCtx | null;
  if (ctx === null) throw new Error("no 2d context");
  ctx.font = `${String(size)}px ${emojiFamily(col)}`;
  ctx.textBaseline = baseline;
  ctx.fillStyle = "#000000";
  ctx.fillText(`H ${EMOJI_CASES[col] ?? ""}`, 8, cell / 2);
  emojiCanvases.set(key, canvas);
  return canvas;
};

const emojiPlacement = (sizes: readonly number[], CELL: number) => () => {
  const size = sizes[useFrame()] ?? 16;
  return (
    <Group>
      {EMOJI_CASES.map((emoji, col) => (
        <Group key={col} x={CELL * col} w={CELL} h={CELL * 7}>
          <Group x={8} y={64} w={CELL - 8} h={CELL - 64}>
            <Text text={`H ${emoji}`} font={{ family: emojiFamily(col), size }} color="#000000" />
          </Group>
          {EMOJI_BASELINES.map((baseline, row) => (
            <Group key={baseline} y={CELL * (row + 1)} w={CELL} h={CELL}>
              <Sprite src={emojiCanvas(CELL, size, col, baseline)} />
            </Group>
          ))}
        </Group>
      ))}
    </Group>
  );
};

/** An SVG element object as React elements (the counterpart of the model's `Svg` children). */
const svgElement = (c: SvgChild, i: number): ReactNode =>
  typeof c === "string" ? c : createElement(c.type, { key: i, ...c.attributes }, ...(c.children ?? []).map(svgElement));

/** A model node as the React primitives that build it: `<Shot>`, `<Group>`, `<Rect>`, `<Sprite>`, `<Text>`, `<Svg>`. */
const COMPONENTS = { Shot, Group, Rect, Sprite, Text, Svg } as unknown as Record<string, (props: object) => ReactNode>;
const toReact = (node: Node2D, i: number): ReactNode => {
  const { kind, children, ...props } = node as Node2D & { children?: readonly unknown[] };
  const component = COMPONENTS[kind];
  if (component === undefined) throw new Error(`SeamReact: no component for ${kind}`);
  const content = kind === "Svg"
    ? (children as SvgChild[] | undefined ?? []).map(svgElement)
    : (children as Node2D[] | undefined ?? []).map(toReact);
  return createElement(component, { key: i, ...props }, ...content);
};

/** The React counterpart of `seamScene` (./seam.ts), with its own time hook. */

/**
 * The 16 blend modes (columns 0–15, `BLENDS` order) of each layer kind and of a `Group` (rows,
 * `BLEND_ROWS`), each 4 × 4 cell its source over the backdrop `BLEND_BACKDROP`; column 16 the source alone, column 17
 * the backdrop alone (still.test.ts reads both and computes each cell from the CSS formulas). The `Video` row needs
 * `clips/clip.mp4` (still.test.ts maps it). Drawn with `--transparent`, so the backdrop's alpha shows.
 */
const BLEND_MODES = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light",
  "difference", "exclusion", "hue", "saturation", "color", "luminosity",
] as const;
type BlendMode = (typeof BLEND_MODES)[number];
const BLEND_ROWS = ["Solid", "Svg", "Sprite", "Stage", "Video", "Group"] as const;
const BLEND_BACKDROP = "rgba(40,160,90,0.8)";
const BLEND_SOURCE = "rgba(170,80,120,0.75)";
const blendCanvas = (() => {
  let canvas: Canvas2d | undefined;
  return (): Canvas2d => {
    if (canvas !== undefined) return canvas;
    canvas = createCanvas();
    canvas.width = 4;
    canvas.height = 4;
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("no 2d context");
    ctx.fillStyle = "rgba(60,90,220,0.6)";
    ctx.fillRect(0, 0, 4, 4);
    return canvas;
  };
})();
const blendSource = (row: (typeof BLEND_ROWS)[number], blend: BlendMode): ReactNode => {
  switch (row) {
    case "Solid":
      return <Rect fill={BLEND_SOURCE} blend={blend} />;
    case "Svg":
      return <Svg blend={blend}>{createElement("rect", { width: 4, height: 4, fill: "rgb(230,200,40)", fillOpacity: 0.5 })}</Svg>;
    case "Sprite":
      return <Sprite src={blendCanvas()} blend={blend} />;
    case "Stage":
      return (
        <Stage width={4} height={4} toneMapping="none" blend={blend}>
          <mesh>
            <planeGeometry args={[100, 100]} />
            <meshBasicMaterial color="#d04060" />
          </mesh>
        </Stage>
      );
    case "Video":
      return <Video src={staticFile("clips/clip.mp4")} frame={0} w={4} h={4} fit="fill" blend={blend} />;
    case "Group":
      return <Group blend={blend}><Rect fill={BLEND_SOURCE} /></Group>;
  }
};
const Blends = () => (
  <Group>
    {BLEND_ROWS.map((row, y) => [
      ...BLEND_MODES.map((mode, x) => (
        <Group key={`${row}-${mode}`} x={4 * x} y={4 * y} w={4} h={4}>
          <Rect fill={BLEND_BACKDROP} />
          {blendSource(row, mode)}
        </Group>
      )),
      <Group key={`${row}-source`} x={64} y={4 * y} w={4} h={4}>{blendSource(row, "normal")}</Group>,
      <Group key={`${row}-backdrop`} x={68} y={4 * y} w={4} h={4}><Rect fill={BLEND_BACKDROP} /></Group>,
    ])}
  </Group>
);

/**
 * Layers outside a `<Shot>` below, between and above two shots, each run a panel of its own
 * composited straight into the frame (not isolated), the shots isolated, the first blended into the frame by the
 * `Group` around it (`hard-light`). 16 × 16, opaque; still.test.ts computes each region from the CSS formulas.
 */
const Panels = () => (
  <>
    <Rect fill="rgb(40,80,160)" />
    <Group blend="hard-light">
      <Shot opacity={0.5}>
        <Group w={8} h={16}><Rect fill="rgb(200,40,40)" /></Group>
      </Shot>
    </Group>
    <Group w={16} h={8}><Rect fill="rgb(180,180,60)" blend="multiply" /></Group>
    <Shot>
      <Group x={12} w={4} h={16}><Rect fill="rgba(20,200,120,0.5)" blend="difference" /></Group>
    </Shot>
    <Group y={8} w={16} h={8}><Rect fill="rgba(60,60,200,0.5)" blend="screen" /></Group>
  </>
);

/**
 * Group masks, filters and backdrop blur: one 24 × 24 cell per effect, transparent output.
 * Cell 0 a blur (radius 4, σ 2) of a red square; cell 1 a luma mask (a grey left half) keeping a blue fill; cell 2 an
 * alpha mask (a 25% left half) cutting a green fill (`destination-out`); cell 3 a backdrop blur (radius 4) over a
 * red | green split, no children; cell 4 a colour matrix (red ↔ blue) then a drop shadow (x 2, y 2, radius 2, black at
 * 50%) on a square. still.test.ts computes every pixel from Oxtrope's rules.
 */
const EFFECT_SWAP = [0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0];
const Effects = () => (
  <>
    <Group w={24} h={24} filter={[{ blur: 4 }]}>
      <Group x={8} y={8} w={8} h={8}><Rect fill="rgb(200,40,40)" /></Group>
    </Group>
    <Group x={24} w={24} h={24}>
      <Mask mode="luma"><Group w={12} h={24}><Rect fill="rgb(128,128,128)" /></Group></Mask>
      <Rect fill="rgb(40,80,200)" />
    </Group>
    <Group x={48} w={24} h={24}>
      <Rect fill="rgb(40,200,80)" />
      <Mask op="destination-out"><Group w={12} h={24}><Rect fill="rgba(0,0,0,0.25)" /></Group></Mask>
    </Group>
    <Group x={72} w={12} h={24}><Rect fill="rgb(220,30,30)" /></Group>
    <Group x={84} w={12} h={24}><Rect fill="rgb(30,200,60)" /></Group>
    <Group x={78} y={4} w={12} h={16} backdropBlur={4} />
    <Group x={96} w={24} h={24} filter={[{ colorMatrix: EFFECT_SWAP }, { dropShadow: { x: 2, y: 2, blur: 2, color: "rgba(0,0,0,0.5)" } }]}>
      <Group x={8} y={8} w={8} h={8}><Rect fill="rgb(200,120,40)" /></Group>
    </Group>
  </>
);

/** Just above successive reduction boundaries. */
const ReducedBlur = () => (
  <>
    <Rect fill="black" />
    <Group filter={[{ blur: 2 * ([16.001, 32.01, 64.01, 128.01][useFrame()] ?? 0) }]}>
      <Group x={9} y={13} w={193} h={158}><Rect fill="white" /></Group>
    </Group>
  </>
);

/**
 * The order of a clip and a blur: a blurred child overflowing its clipped parent is blurred whole, and the parent's clip
 * cuts the blurred result: cell 0 a `Solid` layer, cell 1 an `Svg` document; still.test.ts computes every pixel.
 */
const EffectsClip = () => (
  <>
    <Group w={16} h={24} clip>
      <Group w={24} h={24} filter={[{ blur: 4 }]}>
        <Group x={10} y={8} w={12} h={8}><Rect fill="rgb(200,40,40)" /></Group>
      </Group>
    </Group>
    <Group x={24} w={16} h={24} clip>
      <Group w={24} h={24} filter={[{ blur: 4 }]}>
        <Group x={10} y={8} w={12} h={8}>
          <Svg viewBox="0 0 12 8"><rect width="12" height="8" fill="rgb(40,80,200)" /></Svg>
        </Group>
      </Group>
    </Group>
  </>
);

/** A `Mask` child of a `Group` around a `<Shot>`. */
const EffectsShot = () => (
  <Group>
    <Mask><Group w={12} h={24}><Rect fill="white" /></Group></Mask>
    <Shot><Rect fill="rgb(40,80,200)" /></Shot>
  </Group>
);

/**
 * Compositor groups inside a `Mask`, one 24 × 24 cell each,
 * transparent output. Cell 0 a blur (radius 4) with a `screen` child as the mask; cell 1 a masked group as the mask;
 * cell 2 three masks deep (cut, luma, keep) with a blend group, a filter group and siblings around the inner ones, over
 * a `Sprite`. still.test.ts computes every pixel.
 */
const EffectsInMask = () => (
  <>
    <Group w={24} h={24}>
      <Rect fill="rgb(40,80,200)" />
      <Mask>
        <Group w={24} h={24} filter={[{ blur: 4 }]}>
          <Group x={8} y={8} w={8} h={8}><Rect fill="rgba(255,255,255,0.5)" /></Group>
          <Group x={8} y={8} w={8} h={8}><Rect fill="rgba(255,255,255,0.5)" blend="screen" /></Group>
        </Group>
      </Mask>
    </Group>
    <Group x={24} w={24} h={24}>
      <Rect fill="rgb(40,200,80)" />
      <Mask>
        <Group w={24} h={24}>
          <Group w={16} h={24}><Rect fill="white" /></Group>
          <Mask><Group x={8} w={16} h={24}><Rect fill="white" /></Group></Mask>
        </Group>
      </Mask>
    </Group>
    <Group x={48} w={24} h={24}>
      <Sprite src={staticFile("img/strip.png")} fit="fill" uv={{ x: 1, y: 0, w: 1, h: 1 }} nearest />
      <Mask op="destination-out">
        <Group w={4} h={24}><Rect fill="white" /></Group>
        <Group w={24} h={24}>
          <Group x={4} w={16} h={24}><Rect fill="white" /></Group>
          <Group w={24} h={24} blend="multiply">
            <Group x={4} w={8} h={24}><Rect fill="rgb(128,128,128)" /></Group>
            <Group x={4} y={12} w={8} h={12}><Rect fill="black" /></Group>
          </Group>
          <Mask mode="luma">
            <Group x={4} w={8} h={24}><Rect fill="rgb(128,128,128)" /></Group>
            <Group w={24} h={24} filter={[{ colorMatrix: EFFECT_SWAP }]}>
              <Group x={12} w={8} h={24}><Rect fill="white" /></Group>
              <Mask><Group y={6} w={24} h={18}><Rect fill="white" /></Group></Mask>
            </Group>
          </Mask>
        </Group>
        <Group x={20} w={4} h={24}><Rect fill="rgba(0,0,0,0.25)" /></Group>
      </Mask>
    </Group>
  </>
);

/** A `w` × `h` box at (`x`, `y`) of a 24 × 24 cell as a path of an `Svg`: vector content on whole px. */
const Box24 = ({ x = 0, y = 0, w = 24, h = 24, fill }: { x?: number; y?: number; w?: number; h?: number; fill: string }) => (
  <Svg viewBox="0 0 24 24"><path d={`M${String(x)} ${String(y)}h${String(w)}v${String(h)}h${String(-w)}z`} fill={fill} /></Svg>
);
const HARD_SHADOW = [{ dropShadow: { x: 4, y: 4, color: "black" } }];

/**
 * A group's opacity applies after the filters, blends and masks inside it, one 24 × 24 cell
 * each, transparent output, every cell under an opacity of 0.5: cell 0 a blur beside a path; cell 1 a `screen` group,
 * one level deeper; cell 2 a mask; cell 3 a hard shadow of a lone solid `Rect`; cell 4 of a lone path under a second
 * opacity; cell 5 of a path in a `Mask`, where the opacity is the mask's. still.test.ts computes every pixel.
 */
const EffectsUnderOpacity = () => (
  <>
    <Group w={24} h={24} opacity={0.5}>
      <Box24 w={4} fill="rgb(40,80,200)" />
      <Group w={24} h={24} filter={[{ blur: 4 }]}><Box24 x={8} y={8} w={8} h={8} fill="rgb(200,40,40)" /></Group>
    </Group>
    <Group x={24} w={24} h={24} opacity={0.5}>
      <Box24 fill="rgb(40,80,200)" />
      <Group w={24} h={24}>
        <Group w={24} h={24} blend="screen"><Box24 w={12} fill="rgb(200,120,40)" /></Group>
      </Group>
    </Group>
    <Group x={48} w={24} h={24} opacity={0.5}>
      <Group w={24} h={24}>
        <Box24 fill="rgb(40,200,80)" />
        <Mask><Box24 x={8} w={8} fill="white" /></Mask>
      </Group>
    </Group>
    <Group x={72} w={24} h={24} opacity={0.5}>
      <Group w={24} h={24} filter={HARD_SHADOW}><Group x={8} y={8} w={8} h={8}><Rect fill="rgb(200,40,40)" /></Group></Group>
    </Group>
    <Group x={96} w={24} h={24} opacity={0.5}>
      <Group w={24} h={24} opacity={0.8}>
        <Group w={24} h={24} filter={HARD_SHADOW}><Box24 x={8} y={8} w={8} h={8} fill="rgb(200,40,40)" /></Group>
      </Group>
    </Group>
    <Group x={120} w={24} h={24}>
      <Box24 fill="rgb(40,200,80)" />
      <Mask>
        <Group w={24} h={24} opacity={0.5}>
          <Box24 w={4} fill="white" />
          <Group w={24} h={24} filter={HARD_SHADOW}><Box24 x={8} y={8} w={8} h={8} fill="white" /></Group>
        </Group>
      </Mask>
    </Group>
  </>
);

/** The same around a `<Shot>`: its opacity lowers inside the shot, after the shadow. */
const EffectsUnderShotOpacity = () => (
  <Group opacity={0.5}>
    <Shot>
      <Box24 w={4} fill="rgb(40,80,200)" />
      <Group filter={HARD_SHADOW}><Box24 x={8} y={8} w={8} h={8} fill="rgb(200,40,40)" /></Group>
    </Shot>
  </Group>
);

/**
 * A `Mask` child always isolates its group: a `destination-out` mask 8, 4 and 0 px wide in frames 0–2, one
 * 24 × 24 cell each over a blue frame: cell 0 a `screen` `Rect`; cell 1 a `multiply` group of a path; cell 2 a backdrop
 * blur over a white edge. still.test.ts computes every pixel.
 */
const EffectsEmptyMask = () => {
  const w = 8 - 4 * useFrame();
  const mask = <Mask op="destination-out"><Group w={w} h={24}><Rect fill="white" /></Group></Mask>;
  return (
    <>
      <Rect fill="rgb(40,80,200)" />
      <Group x={60} w={12} h={24}><Rect fill="white" /></Group>
      <Group w={24} h={24}>{mask}<Rect fill="rgb(200,120,40)" blend="screen" /></Group>
      <Group x={24} w={24} h={24}>
        <Group w={24} h={24} blend="multiply"><Box24 w={16} fill="rgb(200,120,40)" /></Group>
        {mask}
      </Group>
      <Group x={48} w={24} h={24}>{mask}<Group w={24} h={24} backdropBlur={4}><Rect fill="rgba(200,40,40,0.5)" /></Group></Group>
    </>
  );
};

/**
 * An effect of radius 0 isolates its group too: radii of 1, 0.5 and 0 px in frames 0–2 over a blue frame, one
 * 24 × 24 cell each: cell 0 a blur, cell 1 a backdrop blur, each around a `screen` `Rect`. still.test.ts
 * computes every pixel out of the blur's reach of the edges.
 */
const EffectsZeroRadius = () => {
  const radius = 1 - 0.5 * useFrame();
  const screen = <Rect fill="rgb(200,120,40)" blend="screen" />;
  return (
    <>
      <Rect fill="rgb(40,80,200)" />
      <Group w={24} h={24} filter={[{ blur: radius }]}>{screen}</Group>
      <Group x={24} w={24} h={24} backdropBlur={radius}>{screen}</Group>
    </>
  );
};

/**
 * Effects around a `<Shot>`: a colour matrix (red and blue swapped) around a `screen` group around the shot, over
 * a blue frame: the blend is inside the filter's group, so the shot covers the frame. still.test.ts computes every pixel.
 */
const EffectsShotOrder = () => (
  <>
    <Rect fill="rgb(40,80,200)" />
    <Group filter={[{ colorMatrix: EFFECT_SWAP }]}>
      <Group blend="screen"><Shot><Group w={12} h={24}><Rect fill="rgb(200,120,40)" /></Group></Shot></Group>
    </Group>
  </>
);

/**
 * Linear, radial and conic `Rect` fills in Oxtrope's own forms, one 16 × 16 cell each (./gradients.ts); still.test.ts
 * computes every pixel from the cells.
 */
const Gradients = () => (
  <>
    {GRADIENT_CELLS.map((cell, i) => (
      <Group key={i} x={GRADIENT_CELL * i} w={GRADIENT_CELL} h={GRADIENT_CELL} transform={{ rotate: cell.rotate ?? 0 }}>
        <Rect fill={cell.fill} {...(cell.stroke === undefined ? {} : { stroke: "white", strokeWidth: cell.stroke, radius: 4 })} />
      </Group>
    ))}
  </>
);

/**
 * COLRv1 sweep glyphs of Oxtrope's own test font (./sweep.ts; `OX_SWEEP_FONT`, a
 * path the test gives), one `SWEEP_CELL` column each: row 0 `Text`, row 1 canvas `fillText` shown by a `Sprite` at
 * 1:1, the square's top-left corner at (10, 10) of the cell in both.
 */
const sweepFont = process.env.OX_SWEEP_FONT;
if (sweepFont !== undefined) void registerFont("BF Sweep", pathToFileURL(sweepFont).href);
const sweepCanvases = new Map<string, Canvas2d>();
const sweepCanvas = (ch: string): Canvas2d => {
  const known = sweepCanvases.get(ch);
  if (known !== undefined) return known;
  const canvas = createCanvas();
  canvas.width = SWEEP_CELL;
  canvas.height = SWEEP_CELL;
  const ctx = canvas.getContext("2d") as unknown as TextCtx | null;
  if (ctx === null) throw new Error("no 2d context");
  ctx.font = `${String(SWEEP_SIZE)}px 'BF Sweep'`;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#000000";
  ctx.fillText(ch, 10, 10 + SWEEP_SIZE);
  sweepCanvases.set(ch, canvas);
  return canvas;
};
const SweepGlyphs = () => (
  <>
    {SWEEP_GLYPHS.map((g, col) => (
      <Group key={g.ch} x={SWEEP_CELL * col} w={SWEEP_CELL} h={SWEEP_CELL * 2}>
        <Group x={10} y={10} w={SWEEP_CELL - 10} h={SWEEP_CELL - 10}>
          <Text text={g.ch} font={{ family: "'BF Sweep'", size: SWEEP_SIZE }} color="#000000" />
        </Group>
        <Group y={SWEEP_CELL} w={SWEEP_CELL} h={SWEEP_CELL}>
          <Sprite src={sweepCanvas(g.ch)} />
        </Group>
      </Group>
    ))}
  </>
);

/**
 * Colour glyphs of Oxtrope's own test font (./colors.ts; `OX_COLR_FONT`, a path the
 * test gives) under one rotated and scaled transform: row 0 `Text` in a transformed `Group`, row 1 canvas `fillText`
 * under the same transform set on the context (drawn at device resolution, shown by a `Sprite` at 1:1).
 */
const colrFont = process.env.OX_COLR_FONT;
if (colrFont !== undefined) void registerFont("BF COLR", pathToFileURL(colrFont).href);
interface ColorCtx extends TextCtx {
  translate(x: number, y: number): void;
  rotate(a: number): void;
  scale(x: number, y: number): void;
}
const colorCanvases = new Map<string, Canvas2d>();
const colorCanvas = (ch: string): Canvas2d => {
  const known = colorCanvases.get(ch);
  if (known !== undefined) return known;
  const canvas = createCanvas();
  canvas.width = COLOR_CELL;
  canvas.height = COLOR_CELL;
  const ctx = canvas.getContext("2d") as unknown as ColorCtx | null;
  if (ctx === null) throw new Error("no 2d context");
  const half = COLOR_BOX.side / 2;
  ctx.translate(COLOR_BOX.x + half, COLOR_BOX.y + half);
  ctx.rotate((COLOR_ROTATE * Math.PI) / 180);
  ctx.scale(COLOR_SCALE, COLOR_SCALE);
  ctx.translate(-half, -half);
  ctx.font = `${String(COLOR_SIZE)}px 'BF COLR'`;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#000000";
  ctx.fillText(ch, COLOR_ORIGIN.x, COLOR_ORIGIN.y);
  colorCanvases.set(ch, canvas);
  return canvas;
};
const ColorGlyphs = () => (
  <>
    {COLOR_GLYPHS.map((ch, col) => (
      <Group key={ch} x={COLOR_CELL * col} w={COLOR_CELL} h={COLOR_CELL * 2}>
        <Group x={COLOR_BOX.x} y={COLOR_BOX.y} w={COLOR_BOX.side} h={COLOR_BOX.side} transform={{ rotate: COLOR_ROTATE, scale: COLOR_SCALE }}>
          {/* The line's top: the baseline less the font's ascent (1000 units, one em). */}
          <Group x={COLOR_ORIGIN.x} y={COLOR_ORIGIN.y - COLOR_SIZE} w={COLOR_BOX.side} h={COLOR_BOX.side}>
            <Text text={ch} font={{ family: "'BF COLR'", size: COLOR_SIZE }} color="#000000" />
          </Group>
        </Group>
        <Group y={COLOR_CELL} w={COLOR_CELL} h={COLOR_CELL}>
          <Sprite src={colorCanvas(ch)} />
        </Group>
      </Group>
    ))}
  </>
);

/**
 * The bounded COLRv1 Porter-Duff composites and an outline before an overlapping COLR
 * glyph (./colors.ts), row 0 `Text`, row 1 canvas `fillText`; `ColorRefused`: a `Text` with an unbounded composite.
 */
interface SpacedCtx extends TextCtx {
  letterSpacing: string;
}
const compositeCanvases = new Map<number, Canvas2d>();
const compositeCanvas = (i: number): Canvas2d => {
  const known = compositeCanvases.get(i);
  if (known !== undefined) return known;
  const c = COMPOSITE_CASES[i] ?? { text: "", spacing: 0 };
  const canvas = createCanvas();
  canvas.width = COMPOSITE_CELL;
  canvas.height = COMPOSITE_CELL;
  const ctx = canvas.getContext("2d") as unknown as SpacedCtx | null;
  if (ctx === null) throw new Error("no 2d context");
  ctx.font = `${String(COMPOSITE_SIZE)}px 'BF COLR'`;
  ctx.letterSpacing = `${String(c.spacing)}px`;
  ctx.fillStyle = "#000000";
  ctx.fillText(c.text, COMPOSITE_ORIGIN.x, COMPOSITE_ORIGIN.y);
  compositeCanvases.set(i, canvas);
  return canvas;
};
const ColorComposites = () => (
  <>
    {COMPOSITE_CASES.map((c, i) => (
      <Group key={c.text} x={COMPOSITE_CELL * i} w={COMPOSITE_CELL} h={COMPOSITE_CELL * 2}>
        <Group x={COMPOSITE_ORIGIN.x} y={COMPOSITE_ORIGIN.y - COMPOSITE_SIZE} w={COMPOSITE_CELL} h={COMPOSITE_CELL}>
          <Text text={c.text} font={{ family: "'BF COLR'", size: COMPOSITE_SIZE, letterSpacing: c.spacing }} color="#000000" />
        </Group>
        <Group y={COMPOSITE_CELL} w={COMPOSITE_CELL} h={COMPOSITE_CELL}>
          <Sprite src={compositeCanvas(i)} />
        </Group>
      </Group>
    ))}
  </>
);
const ColorRefused = () => <Text text="I" font={{ family: "'BF COLR'", size: 40 }} color="#000000" />;

/**
 * Thin strokes: each case of ./thin.ts at `THIN_OFFSETS` offsets
 * (columns), rows 0–5 drawn by one `Svg` (the rasterizer), rows 6–11 by canvas `stroke()` (a `Path2D` for even cases,
 * the current path for odd ones) shown by a `Sprite` at 1:1; below them the isolated group cells (SVG).
 */
interface StrokeCtx {
  strokeStyle: unknown;
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): { addColorStop(offset: number, color: string): void };
  lineWidth: number;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  stroke(path?: unknown): void;
}
const [THIN_W, THIN_H] = THIN_CELL;
const THIN_ROWS = THIN_CASES.length * THIN_H;
const fmtMatrix = (m: readonly number[]): string => `matrix(${m.join(",")})`;
let thinCanvasMemo: Canvas2d | undefined;
const thinCanvas = (): Canvas2d => {
  if (thinCanvasMemo !== undefined) return thinCanvasMemo;
  const canvas = createCanvas();
  canvas.width = THIN_W * THIN_OFFSETS;
  canvas.height = THIN_ROWS;
  const ctx = canvas.getContext("2d") as unknown as StrokeCtx | null;
  if (ctx === null) throw new Error("no 2d context");
  THIN_CASES.forEach((c, i) => {
    for (let k = 0; k < THIN_OFFSETS; k++) {
      const [a, b, cc, d, e, f] = c.matrix;
      ctx.setTransform(a, b, cc, d, THIN_W * k + e, THIN_H * i + f);
      ctx.lineWidth = c.width;
      if (c.gradient === true) {
        const g = ctx.createLinearGradient(THIN_GRADIENT.x1, 0, THIN_GRADIENT.x2, 0);
        g.addColorStop(0, THIN_GRADIENT.from);
        g.addColorStop(1, THIN_GRADIENT.to);
        ctx.strokeStyle = g;
      } else ctx.strokeStyle = "#000000";
      const path = c.d(thinOffset(k));
      if (i % 2 === 0) {
        ctx.stroke(new (globalThis as unknown as { Path2D: new (d: string) => unknown }).Path2D(path));
        continue;
      }
      ctx.beginPath();
      const t = path.split(" ");
      for (let j = 0; j + 2 < t.length; j += 3) {
        if (t[j] === "M") ctx.moveTo(Number(t[j + 1]), Number(t[j + 2]));
        else ctx.lineTo(Number(t[j + 1]), Number(t[j + 2]));
      }
      ctx.stroke();
    }
  });
  thinCanvasMemo = canvas;
  return canvas;
};
const ThinStrokes = () => (
  <>
    <Group w={THIN_W * THIN_OFFSETS} h={THIN_ROWS}>
      <Svg viewBox={`0 0 ${String(THIN_W * THIN_OFFSETS)} ${String(THIN_ROWS)}`}>
        <defs>
          <linearGradient id="thin-gradient" gradientUnits="userSpaceOnUse" x1={THIN_GRADIENT.x1} x2={THIN_GRADIENT.x2} y1="0" y2="0">
            <stop offset="0" stopColor={THIN_GRADIENT.from} />
            <stop offset="1" stopColor={THIN_GRADIENT.to} />
          </linearGradient>
        </defs>
        {THIN_CASES.flatMap((c, i) => Array.from({ length: THIN_OFFSETS }, (_, k) => (
          <g key={`${String(i)}-${String(k)}`} transform={`translate(${String(THIN_W * k)},${String(THIN_H * i)}) ${fmtMatrix(c.matrix)}`}>
            <path d={c.d(thinOffset(k))} fill="none" stroke={c.gradient === true ? "url(#thin-gradient)" : "#000000"} strokeWidth={c.width} />
          </g>
        )))}
      </Svg>
    </Group>
    <Group y={THIN_ROWS} w={THIN_W * THIN_OFFSETS} h={THIN_ROWS}>
      <Sprite src={thinCanvas()} />
    </Group>
    <Group y={2 * THIN_ROWS} w={2 * THIN_GROUP_CELL[0]} h={THIN_GROUP_CELL[1]}>
      <Svg viewBox={`0 0 ${String(2 * THIN_GROUP_CELL[0])} ${String(THIN_GROUP_CELL[1])}`}>
        <g opacity="0.5">
          <path d={THIN_GROUP_PATH} fill="none" stroke="#000000" strokeWidth="0.1" strokeMiterlimit="10" />
        </g>
        <g transform={`translate(${String(THIN_GROUP_CELL[0])},0)`}>
          <path d={THIN_GROUP_PATH} fill="none" stroke="#000000" strokeOpacity="0.5" strokeWidth="0.1" strokeMiterlimit="10" />
        </g>
      </Svg>
    </Group>
  </>
);

/**
 * A `Rect` alone with a 0.2 px stroke, its box on whole pixels: the stroke widened to
 * 1 device px reaches past the box, and the SVG layer of the run, sized to the box, keeps it.
 */
/**
 * `Text` with styled runs (./textruns.ts; the fonts at `OX_RUNS_FONT` and
 * `OX_RUNS_TALL_FONT`, paths the test gives), and `queryText` as their first user: a green bar under each cluster the
 * query names, 1 px below its baseline, over its advance (a negative one runs left of the cluster's x).
 */
const runsFont = process.env.OX_RUNS_FONT;
const runsTallFont = process.env.OX_RUNS_TALL_FONT;
if (runsFont !== undefined) void registerFont("BF Runs", pathToFileURL(runsFont).href, { weight: "400" });
if (runsTallFont !== undefined) void registerFont("BF Runs Tall", pathToFileURL(runsTallFont).href, { weight: "400" });
const TextRuns = () => (
  <>
    {RUNS_TEXTS.map((t, i) => (
      <Group key={i} x={t.x} y={t.y} w={RUNS_W - t.x} h={RUNS_H - t.y}>
        <Text {...t.props} />
        {queryText(t.props, RUNS_W - t.x).clusters.map((c) => (
          <Group key={c.start} x={Math.min(c.x, c.x + c.width)} y={c.y + 1} w={Math.abs(c.width)} h={MARK_H}>
            <Rect fill="#00ff00" />
          </Group>
        ))}
      </Group>
    ))}
  </>
);

/**
 * Text as outline paths. `TextPaths`: each `Text` of ./textpaths.ts in its cell of the
 * left column, and its `textPaths` in an `Svg` over the paths' `bounds` (its `viewBox` the bounds in the box's px, so the
 * same sub-pixel position) in the right one, which still.test.ts compares pixel for pixel, past the cell's edges too.
 * `TextAxes`: variation axes beyond `wght` (one `Text` per row, a green bar under
 * each queried cluster). `TextPathsColor`: `textPaths` of a colour glyph (code 2). Fonts at `OX_AXES_FONT`,
 * `OX_RUNS_FONT` and `OX_COLR_FONT`.
 */
const axesFont = process.env.OX_AXES_FONT;
if (axesFont !== undefined) void registerFont("BF Axes", pathToFileURL(axesFont).href, { weight: "400" });
/** An SVG element of the model as the React element `<Svg>` takes. */
const svgNode = (el: SvgChild, key: number): ReactNode =>
  typeof el === "string" ? el : createElement(el.type, { key, ...el.attributes }, ...(el.children ?? []).map(svgNode));
const TextPaths = () => (
  <>
    {PATHS_TEXTS.map((props, i) => {
      const y = PATHS_ORIGIN.y + i * PATHS_CELL.h;
      return (
        <Group key={i}>
          <Group x={PATHS_ORIGIN.x} y={y} w={PATHS_CELL.w} h={PATHS_CELL.h}>
            <Text {...props} />
          </Group>
          {((p) => (
            <Group x={PATHS_ORIGIN.x + PATHS_CELL.w + PATHS_GAP + p.bounds.x} y={y + p.bounds.y} w={p.bounds.width} h={p.bounds.height}>
              <Svg viewBox={`${String(p.bounds.x)} ${String(p.bounds.y)} ${String(p.bounds.width)} ${String(p.bounds.height)}`}>{p.elements.map(svgNode)}</Svg>
            </Group>
          ))(textPaths(props, PATHS_CELL.w))}
        </Group>
      );
    })}
  </>
);
const TextAxes = () => (
  <>
    {AXES_TEXTS.map((props, i) => (
      <Group key={i} y={i * AXES_ROW} w={AXES_W} h={AXES_ROW}>
        <Text {...props} />
        {queryText(props, AXES_W).clusters.map((c) => (
          <Group key={c.start} x={c.x} y={c.y + 1} w={c.width} h={AXES_MARK_H}>
            <Rect fill="#00ff00" />
          </Group>
        ))}
      </Group>
    ))}
  </>
);
const TextPathsColor = () => <Svg>{textPaths({ text: "A", font: { family: "'BF COLR'", size: 40 } }, 64).elements.map(svgNode)}</Svg>;

const ThinRect = () => (
  <Group x={4} y={4} w={8} h={8}>
    <Rect stroke="#000000" strokeWidth={0.2} />
  </Group>
);

/**
 * A perspective layer: cell 0 `img/strip.png` (red, green, blue, white) `nearest` on a
 * card tilted away (w = 1 + 0.02·x about its top-left corner): each pixel samples at its own inverse map, so the strip's
 * inner edges land where the card's own px 10, 20, 30 project, not evenly spaced; cell 1 a solid `Rect` on a card whose
 * right part lies behind the viewer (w = 1 − 0.04·x): drawn from its left edge to the frame's edge, nothing of the part
 * behind. still.test.ts computes every pixel.
 */
const Perspective = () => (
  <>
    <Group x={2} y={4} w={40} h={24} transform={{ matrix: PERSPECTIVE_TILT, origin: { x: 0, y: 0 } }}>
      <Sprite src={staticFile("img/strip.png")} nearest />
    </Group>
    <Group x={52} y={4} w={40} h={20} transform={{ matrix: PERSPECTIVE_BEHIND, origin: { x: 0, y: 0 } }}>
      <Rect fill="rgb(200,40,160)" />
    </Group>
  </>
);

/**
 * A perspective group: a clipped `Group` whose matrix tilts and skews its box into a
 * plane, holding an `Svg` (blue | orange halves: one document of the plane, rasterized at the plane's scale) and a solid
 * `Rect` overflowing the clip below (a `Solid` layer under the plane's clip, a 9-number compositor clip); a `layer` hint
 * on a second `Svg`. still.test.ts computes every pixel away from the edges.
 */
const PerspectiveGroup = () => (
  <Group x={8} y={6} w={48} h={28} transform={{ matrix: PERSPECTIVE_GROUP, origin: { x: 0, y: 0 } }} clip>
    <Svg viewBox="0 0 48 28">
      <rect width="24" height="28" fill="rgb(40,80,200)" />
      <rect x="24" width="24" height="28" fill="rgb(200,120,40)" />
    </Svg>
    <Group x={28} y={14} w={30} h={20}><Rect fill="rgb(30,200,60)" /></Group>
    <Group x={4} y={4} w={8} h={8}>
      <Svg layer viewBox="0 0 8 8"><rect width="8" height="8" fill="rgb(255,255,255)" /></Svg>
    </Group>
  </Group>
);

/**
 * The layer-break hint: a static title and footer around a square that moves every frame, hinted
 * (`layer`) or not (`hint` false); still.test.ts counts the documents each frame's `--dump-layers` gives.
 */
const LayerHint = ({ hint }: { hint: boolean }) => {
  const frame = useFrame();
  return (
    <>
      <Group x={2} y={2} w={60} h={10}><Text text="title" color="white" font={{ size: 8 }} /></Group>
      <Group x={2 + 4 * frame} y={14} w={8} h={8} layer={hint}><Rect fill="rgb(255,128,0)" radius={2} /></Group>
      <Group x={2} y={24} w={60} h={10}><Rect fill="rgb(32,64,128)" radius={3} /><Text text="footer" color="white" font={{ size: 8 }} /></Group>
    </>
  );
};

const SeamReact = () => <>{seamTree(useFrame()).map(toReact)}</>;

// The spec without React through the runtime's `register`, its React counterpart through `#engine`'s.
registerScenes([{ id: "SeamL1", scene: seamScene, ...SEAM_VIDEO }]);
register([
  { id: "SeamReact", component: SeamReact, ...SEAM_VIDEO },
  { id: "Layers", component: Layers, width: 64, height: 36, fps: 30, durationInFrames: 8 },
  { id: "MissingImage", component: MissingImage, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "SpriteFit", component: SpriteFit, width: 16, height: 8, fps: 30, durationInFrames: 1 },
  ...(["svg", "sprite", "cutout"] as const).map((form) => (
    { id: `Slide-${form}`, component: slide(form), width: 640, height: 600, fps: 30, durationInFrames: SLIDE_XS.length }
  )),
  { id: "SvgImages", component: SvgImages, width: 448, height: 32, fps: 30, durationInFrames: 1 },
  { id: "AssetUrl", component: AssetUrl, width: 16, height: 16, fps: 30, durationInFrames: 1,
    defaultProps: { src: QUAD, via: "sprite" as "sprite" | "svg" } },
  { id: "HostileSvg", component: HostileSvg, width: 16, height: 16, fps: 30, durationInFrames: 1, defaultProps: { form: "uses" as "uses" | "masks" | "deep" } },
  { id: "SvgFontWarning", component: SvgFontWarning, width: 40, height: 16, fps: 30, durationInFrames: 2 },
  { id: "VideoLayer", component: VideoLayer, width: 16, height: 16, fps: 30, durationInFrames: 12,
    defaultProps: { src: "clip.mp4", fit: "contain" as "contain" | "fill" | "cover" } },
  { id: "HeapHog", component: HeapHog, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "StageLayer", component: StageLayer, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "StageComposed", component: StageComposed, width: 48, height: 30, fps: 30, durationInFrames: 1 },
  { id: "EveryLayer", component: EveryLayer, width: 32, height: 8, fps: 30, durationInFrames: 1 },
  { id: "SpriteOnly", component: SpriteOnly, width: 32, height: 8, fps: 30, durationInFrames: 1 },
  { id: "Composed2D", component: Composed2D, width: 48, height: 30, fps: 30, durationInFrames: 1 },
  { id: "Outputs", component: Outputs, width: 16, height: 16, fps: 30, durationInFrames: 3 },
  { id: "Orientation", component: Orientation, width: 96, height: 16 * ORIENT_FILES.length, fps: 30, durationInFrames: 1 },
  { id: "EmojiPlacement", component: emojiPlacement(EMOJI_SIZES, CELL), width: CELL * EMOJI_CASES.length, height: CELL * 7,
    fps: 30, durationInFrames: EMOJI_SIZES.length },
  { id: "EmojiPlacement160", component: emojiPlacement([160], CELL_160), width: CELL_160 * EMOJI_CASES.length,
    height: CELL_160 * 7, fps: 30, durationInFrames: 1 },
  { id: "Blends", component: Blends, width: 72, height: 4 * BLEND_ROWS.length, fps: 30, durationInFrames: 1 },
  { id: "Panels", component: Panels, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "ReducedBlur", component: ReducedBlur, width: 279, height: 197, fps: 30, durationInFrames: 4 },
  { id: "Effects", component: Effects, width: 120, height: 24, fps: 30, durationInFrames: 1 },
  { id: "EffectsClip", component: EffectsClip, width: 48, height: 24, fps: 30, durationInFrames: 1 },
  { id: "EffectsInMask", component: EffectsInMask, width: 72, height: 24, fps: 30, durationInFrames: 1 },
  { id: "EffectsUnderOpacity", component: EffectsUnderOpacity, width: 144, height: 24, fps: 30, durationInFrames: 1 },
  { id: "EffectsUnderShotOpacity", component: EffectsUnderShotOpacity, width: 24, height: 24, fps: 30, durationInFrames: 1 },
  { id: "EffectsEmptyMask", component: EffectsEmptyMask, width: 72, height: 24, fps: 30, durationInFrames: 3 },
  { id: "EffectsZeroRadius", component: EffectsZeroRadius, width: 48, height: 24, fps: 30, durationInFrames: 3 },
  { id: "EffectsShotOrder", component: EffectsShotOrder, width: 24, height: 24, fps: 30, durationInFrames: 1 },
  { id: "EffectsShot", component: EffectsShot, width: 24, height: 24, fps: 30, durationInFrames: 1 },
  { id: "Gradients", component: Gradients, width: GRADIENT_CELL * GRADIENT_CELLS.length, height: GRADIENT_CELL, fps: 30, durationInFrames: 1 },
  { id: "SweepGlyphs", component: SweepGlyphs, width: SWEEP_CELL * SWEEP_GLYPHS.length, height: SWEEP_CELL * 2, fps: 30,
    durationInFrames: 1 },
  { id: "ColorGlyphs", component: ColorGlyphs, width: COLOR_CELL * COLOR_GLYPHS.length, height: COLOR_CELL * 2, fps: 30,
    durationInFrames: 1 },
  { id: "ColorComposites", component: ColorComposites, width: COMPOSITE_CELL * COMPOSITE_CASES.length, height: COMPOSITE_CELL * 2,
    fps: 30, durationInFrames: 1 },
  { id: "ColorRefused", component: ColorRefused, width: 64, height: 64, fps: 30, durationInFrames: 1 },
  { id: "ThinStrokes", component: ThinStrokes, width: THIN_W * THIN_OFFSETS, height: 2 * THIN_ROWS + THIN_GROUP_CELL[1], fps: 30,
    durationInFrames: 1 },
  { id: "TextRuns", component: TextRuns, width: RUNS_W, height: RUNS_H, fps: 30, durationInFrames: 1 },
  { id: "TextPaths", component: TextPaths, width: 2 * (PATHS_CELL.w + PATHS_GAP), height: PATHS_TEXTS.length * PATHS_CELL.h + 8, fps: 30,
    durationInFrames: 1 },
  { id: "TextAxes", component: TextAxes, width: AXES_W, height: AXES_TEXTS.length * AXES_ROW, fps: 30, durationInFrames: 1 },
  { id: "TextPathsColor", component: TextPathsColor, width: 64, height: 64, fps: 30, durationInFrames: 1 },
  { id: "ThinRect", component: ThinRect, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "Perspective", component: Perspective, width: 96, height: 32, fps: 30, durationInFrames: 1 },
  { id: "PerspectiveGroup", component: PerspectiveGroup, width: 64, height: 40, fps: 30, durationInFrames: 1 },
  { id: "LayerHint", component: LayerHint, width: 64, height: 36, fps: 30, durationInFrames: 4, defaultProps: { hint: true } },
  { id: "Size", component: Size, width: 64, height: 36, fps: 30, durationInFrames: 1, metadata: () => ({ height: 40 }) },
]);
