// Engine test scene of `oxtrope render`.
// `Held` is a held-frame film: 90 frames at 30 fps whose every element moves in steps of 2 frames (a 15 fps draw rate),
// so frames 2k and 2k+1 are the same picture and 2k+2 differs; two `<Stage>`s (one R3F stage drawn every frame, one
// `propsOnly` stage that keeps its frame for 6 frames and reuses its slot) composed with 2D layers (a solid, a rounded
// `Rect` as SVG). Each frame logs `FRAME` with the process id on stderr. `Slow` spends ~20 ms of JS per frame (a long
// render to interrupt); `Emits` calls `emit` (OX_USAGE under `--json`); `Colors` fills each frame with its own gray
// `16 + 8·frame`, so a decoded MP4 shows which frame each picture is.
// `Shots` cuts between two shots every 15 frames: a stage with a texture of its own clone and a canvas `Sprite`, then
// three stages without them; a "shot" evictor logs `EVICT` at each shot end. `Leaks` is 3,000 frames cutting every 25
// frames between a `SplitView` mid-wipe (two stages resized every frame) and a `Gallery` of 12 stages. `Canvases` is a
// canvas animation without a stage (its handles are released after every packet); `Hidden` hides its stage behind a
// suspended sibling at frame 5 (a Suspense hide is not an unmount). `Governed` is for the Governor's levels: shots of a
// texture and a canvas held in module caches, which the "soft" evictor empties and the "hard" one disposes, so each
// must come back exactly; the `EVICT` line carries `remaining`.
// `Alpha` is an overlay: a transparent frame with a half-transparent white and an opaque half.
// `Voiced` is `Colors` for 90 frames with declared sound tracks from its props, each `src` a file
// name under the public dir (`staticFile`) or a `data:` URL, given as is or (`as: "blob"`) as an object URL of its bytes.
// `Fonts` (`FinishReport.fonts`) draws a registered face (`OX_SCENE_FONT`, a file the test gives) and
// a system face in `Text`, a second system face in canvas `fillText`, and a third in a raw SVG `<text>` (rasterizer).
// `Timers` (the engine timers of `--profile`): an R3F stage drawn every frame whose scene makes raw WebGL calls on
// chosen frames (`TIMER_CALLS`): links programs, uploads a canvas (its pixels read back by the canvas readback),
// reads pixels back, `drawImage`s on a 2D canvas, shows a `Sprite` canvas from frame 3 on (read back and uploaded once)
// draws canvas text and `drawImage`s a `BareImage` (its pixels read from the image table: a native call inside the
// shim's `drawImage`), so `--profile` shows those timers on those frames only. With `OX_SCENE_FONT` the module
// registers a font before `configure` (not frame 0's time).
import { use, useLayoutEffect, useMemo, type ReactNode } from "react";
import { ImageLoader, OrthographicCamera, TextureLoader, type Texture } from "three";
import { useThree } from "@react-three/fiber";
import { pathToFileURL } from "node:url";
import {
  Group, Ready, Rect, Sprite, Stage, Svg, Text, emit, register, registerCacheEvictor, registerFont, staticFile, useFrame, type AudioTrack,
  type CanvasSource,
} from "#engine";

const W = 64;
const H = 36;

/** An orthographic camera over `[-w, w] × [-h, h]` at z = 5, kept as given (`manual`). */
const camera = (w: number, h: number): OrthographicCamera => {
  const c = new OrthographicCamera(-w, w, h, -h, 0.1, 10);
  c.position.set(0, 0, 5);
  (c as OrthographicCamera & { manual: boolean }).manual = true;
  return c;
};
const camSpin = camera(1.6, 1);
const camSlide = camera(2, 1);

const useLogged = (): number => {
  const frame = useFrame();
  useLayoutEffect(() => {
    console.log(`FRAME ${JSON.stringify({ frame, pid: process.pid })}`);
  }, [frame]);
  return frame;
};

const Held = () => {
  const frame = useLogged();
  const step = Math.floor(frame / 2);
  const slide = Math.floor(frame / 6);
  return (
    <Group>
      <Rect fill={`rgb(${String(20 + (step % 40))}, 30, 60)`} />
      <Group x={2} y={2} w={36} h={24}>
        <Stage width={36} height={24} camera={camSpin} toneMapping="none">
          <mesh rotation={[0, 0, step * 0.2]}>
            <planeGeometry args={[1.2, 1.2]} />
            <meshBasicMaterial color="#33cc66" />
          </mesh>
          <mesh position={[0.9 * Math.sin(step * 0.5), -0.6, 0.5]}>
            <planeGeometry args={[0.4, 0.4]} />
            <meshBasicMaterial color="#e04040" />
          </mesh>
        </Stage>
      </Group>
      <Group x={40} y={4} w={22} h={14}>
        <Stage width={22} height={14} camera={camSlide} toneMapping="none" propsOnly>
          <mesh position={[-1.5 + 0.25 * (slide % 12), 0, 0]}>
            <planeGeometry args={[0.8, 1.6]} />
            <meshBasicMaterial color="#f0c020" />
          </mesh>
        </Stage>
      </Group>
      <Group x={2 + (step % 30)} y={28} w={12} h={6}>
        <Rect fill="#e040e0" radius={2} />
      </Group>
    </Group>
  );
};

const Slow = () => {
  const frame = useLogged();
  const until = Date.now() + 20;
  while (Date.now() < until) {
    // busy: the JS of a heavy frame
  }
  return <Rect fill={`rgb(${String(frame % 256)}, 80, 120)`} />;
};

const Emits = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    emit("RENDER", { frame });
  }, [frame]);
  return <Rect fill="#123456" />;
};

/** An object URL of a base64 `data:` URL's bytes, with its MIME type. */
const blobOf = (dataUrl: string): string => {
  const [head = "", body = ""] = dataUrl.split(",");
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: head.slice("data:".length).split(";")[0] ?? "" }));
};

const Colors = () => {
  const v = 16 + 8 * useFrame();
  return <Rect fill={`rgb(${String(v)}, ${String(v)}, ${String(v)})`} />;
};

/** The frame the scene last committed, for the `EVICT` line. */
let committed = -1;
/** Set by `Leaks`: its shot ends collect the V8 garbage (see the evictor). */
let collect = false;

registerCacheEvictor("shot", ({ remaining }) => {
  console.log(`EVICT ${JSON.stringify({ frame: committed, remaining })}`);
  // `Leaks` measures the memory a shot keeps, not the garbage V8 has not collected yet: without this, the
  // old generation and the native memory its unreached wrappers hold grow until V8's first full collection, which
  // falls between frames 1500 and 3000 at a time set by the machine's load (render.test.ts). `gc` is there because
  // the CLI's child runs with `--expose-gc` (for the Governor); a missing one fails the render.
  if (collect) (globalThis as unknown as { gc: () => void }).gc();
});
// The Governor's levels: `Governed`'s caches. The soft level forgets them (a later mount loads and paints
// again), the hard level also disposes the textures, which mounted meshes still draw (three.js uploads them again from
// their images, whose CPU copies the soft level released, so they are decoded again from their file).
registerCacheEvictor("soft", () => {
  console.log("SOFT");
  govTextures.clear();
  govCanvases.clear();
});
registerCacheEvictor("hard", () => {
  console.log("HARD");
  for (const t of govLoaded) t.dispose();
  govLoaded.length = 0;
});

interface Canvas2d extends CanvasSource {
  width: number;
  height: number;
  getContext(kind: "2d"): (ReturnType<CanvasSource["getContext"]> & { fillStyle: string; fillRect(x: number, y: number, w: number, h: number): void }) | null;
}

/** One canvas object for the whole render (immutable once given): its handle is released at a shot end and uploaded again. */
const badge = (() => {
  const canvas = (globalThis as unknown as { document: { createElement(tag: "canvas"): Canvas2d } }).document.createElement("canvas");
  canvas.width = 8;
  canvas.height = 8;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("no 2d context");
  ctx.fillStyle = "#20c0f0";
  ctx.fillRect(0, 0, 8, 8);
  return canvas;
})();

let quad: Promise<Texture> | undefined;

/**
 * A shot with a still textured stage (its own clone of the texture, so each mount uploads the image again, decoded
 * from its file after a shot end released it) and the badge.
 */
const Textured = () => {
  const texture = use((quad ??= new TextureLoader().loadAsync("asset://quad.png")));
  const own = useMemo(() => texture.clone(), [texture]);
  return (
    <Group>
      <Group x={4} y={4} w={40} h={28}>
        <Stage width={40} height={28} camera={camSpin} toneMapping="none">
          <mesh>
            <planeGeometry args={[1.4, 1.4]} />
            <meshBasicMaterial map={own} />
          </mesh>
        </Stage>
      </Group>
      <Group x={48} y={4} w={8} h={8}>
        <Sprite src={badge} />
      </Group>
    </Group>
  );
};

const Tile = ({ x, y, w, h, spin, color }: { x: number; y: number; w: number; h: number; spin: number; color: string }) => (
  <Group x={x} y={y} w={w} h={h}>
    <Stage width={w} height={h} camera={camSlide} toneMapping="none">
      <mesh rotation={[0, 0, spin]}>
        <planeGeometry args={[1.2, 1.2]} />
        <meshBasicMaterial color={color} />
      </mesh>
    </Stage>
  </Group>
);

const Shots = () => {
  const frame = useLogged();
  committed = frame;
  const shot = Math.floor(frame / 15);
  return (
    <Group>
      <Rect fill="#202020" />
      {shot % 2 === 0 ? (
        <Textured key={`a${String(shot)}`} />
      ) : (
        <Group key={`b${String(shot)}`}>
          {[0, 1, 2].map((i) => <Tile key={i} x={2 + i * 20} y={8} w={18} h={20} spin={frame * 0.1 + i} color="#e0a030" />)}
        </Group>
      )}
    </Group>
  );
};

/** `Governed`'s module caches (emptied by the "soft" and "hard" evictors above). */
const govTextures = new Map<string, Promise<Texture>>();
const govLoaded: Texture[] = [];
const govCanvases = new Map<number, Canvas2d>();

const govTexture = (src: string): Promise<Texture> => {
  let p = govTextures.get(src);
  if (p === undefined) {
    p = new TextureLoader().loadAsync(src).then((t) => {
      govLoaded.push(t);
      return t;
    });
    govTextures.set(src, p);
  }
  return p;
};

/** A canvas per shade, painted once and kept until the soft level forgets it. */
const govCanvas = (shade: number): Canvas2d => {
  let c = govCanvases.get(shade);
  if (c === undefined) {
    c = filled(8, 8, `rgb(${String(shade)}, 200, 90)`);
    govCanvases.set(shade, c);
  }
  return c;
};

const GovTextured = ({ frame }: { frame: number }) => {
  const texture = use(govTexture("asset://quad.png"));
  return (
    <Group x={4} y={4} w={40} h={28}>
      <Stage width={40} height={28} camera={camSpin} toneMapping="none">
        <mesh rotation={[0, 0, frame * 0.05]}>
          <planeGeometry args={[1.4, 1.4]} />
          <meshBasicMaterial map={texture} />
        </mesh>
      </Stage>
    </Group>
  );
};

/**
 * 75 frames, a shot every 10: the textured stage on even shots, tiles on odd ones; the canvas badge changes every 4 frames;
 * a wrapped `Text` naming the shot, measured through the native text cache the Soft level empties.
 */
const Governed = () => {
  const frame = useLogged();
  committed = frame;
  const shot = Math.floor(frame / 10);
  return (
    <Group>
      <Rect fill="#202020" />
      {shot % 2 === 0
        ? <GovTextured key={`t${String(shot)}`} frame={frame} />
        : <Tile key={`b${String(shot)}`} x={4} y={4} w={40} h={28} spin={frame * 0.1} color="#e0a030" />}
      <Group x={48} y={4} w={8} h={8}>
        <Sprite src={govCanvas(40 * (Math.floor(frame / 4) % 4))} />
      </Group>
      <Group x={0} y={30} w={64} h={18}>
        <Text text={`shot ${String(shot)} of eight`} font={{ family: "Helvetica", size: 7 }} wrap={40} color="#f0f0f0" />
      </Group>
    </Group>
  );
};

const LEAK_SHOT = 25;

/** `SplitView` mid-wipe: the left panel grows from 4 to 60 px over the shot. */
const Split = ({ frame }: { frame: number }) => {
  const left = 4 + Math.round(((frame % LEAK_SHOT) * 56) / (LEAK_SHOT - 1));
  return (
    <Group>
      <Tile x={0} y={0} w={left} h={H} spin={frame * 0.05} color="#40c070" />
      <Tile x={left} y={0} w={W - left} h={H} spin={-frame * 0.05} color="#c04070" />
    </Group>
  );
};

/** `Gallery`: 12 tiles of 16 × 12. */
const Gallery = ({ frame }: { frame: number }) => {
  const tiles: ReactNode[] = [];
  for (let i = 0; i < 12; i++)
    tiles.push(<Tile key={i} x={(i % 4) * 16} y={Math.floor(i / 4) * 12} w={16} h={12} spin={frame * 0.05 + i} color="#3080e0" />);
  return <Group>{tiles}</Group>;
};

const Leaks = () => {
  const frame = useFrame();
  committed = frame;
  collect = true;
  const shot = Math.floor(frame / LEAK_SHOT);
  return shot % 2 === 0 ? <Split key={shot} frame={frame} /> : <Gallery key={shot} frame={frame} />;
};

/** One canvas of `size` filled with `color`: a new canvas object for new content. */
const filled = (w: number, h: number, color: string): Canvas2d => {
  const canvas = (globalThis as unknown as { document: { createElement(tag: "canvas"): Canvas2d } }).document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("no 2d context");
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, w, h);
  return canvas;
};

/** Drawn at frames 0, 5, 10, …: its handle is released in between and uploaded again. */
const blink = filled(8, 8, "#f0f040");

/** A canvas animation without a `<Stage>` (no shot end ever): a new 256 × 256 canvas every frame, and the blink. */
const Canvases = () => {
  const frame = useFrame();
  const v = 40 + ((frame * 3) % 200);
  return (
    <Group>
      <Sprite src={filled(256, 256, `rgb(${String(v)}, 60, 90)`)} />
      {frame % 5 === 0 ? (
        <Group x={4} y={4} w={8} h={8}>
          <Sprite src={blink} />
        </Group>
      ) : null}
    </Group>
  );
};

/** Frame 5 suspends a sibling of the stage inside its `<Ready>`: the boundary hides the stage while the frame settles. */
let pending: Promise<void> | undefined;
const Late = ({ frame }: { frame: number }) => {
  if (frame === 5) use((pending ??= new Promise<void>((resolve) => setTimeout(resolve, 30))));
  return null;
};

const Hidden = () => {
  const frame = useLogged();
  return (
    <Group>
      <Rect fill="#101010" />
      <Ready>
        <Late frame={frame} />
        <Group x={4} y={4} w={40} h={28}>
          <Stage width={40} height={28} camera={camSlide} toneMapping="none">
            <mesh>
              <planeGeometry args={[1.2, 1.2]} />
              <meshBasicMaterial color="#e0a030" />
            </mesh>
          </Stage>
        </Group>
      </Ready>
    </Group>
  );
};

/**
 * `Alpha`: no background, so the frame is transparent; the left half a white
 * `Rect` at alpha 0.5 and the right half an opaque orange one. Straight alpha keeps the white white at α = 0.5; a
 * premultiplied stream read as straight would darken it over any background (a dark fringe).
 */
const Alpha = () => (
  <Group>
    <Group x={0} y={0} w={W / 2} h={H}>
      <Rect fill="rgba(255, 255, 255, 0.5)" />
    </Group>
    <Group x={W / 2} y={0} w={W / 2} h={H}>
      <Rect fill="#ff8000" />
    </Group>
  </Group>
);

const sceneFont = process.env.OX_SCENE_FONT;
if (sceneFont !== undefined) void registerFont("BF Scene Font", pathToFileURL(sceneFont).href);

/** A canvas with `text` drawn in `font`. */
const lettered = (font: string, text: string): Canvas2d => {
  const canvas = filled(32, 16, "#ffffff");
  const ctx = canvas.getContext("2d") as unknown as { font: string; fillStyle: string; fillText(t: string, x: number, y: number): void };
  ctx.font = font;
  ctx.fillStyle = "#000000";
  ctx.fillText(text, 2, 12);
  return canvas;
};

/** `Fonts`: `x` in the registered face and `Hi` in Helvetica (`Text`), `Ab` in Courier (canvas), `Go` in Georgia (SVG). */
const Fonts = () => (
  <Group>
    <Rect fill="#ffffff" />
    <Group x={0} y={0} w={32} h={18}>
      <Text text="x" font={{ family: "'BF Scene Font'", size: 12 }} color="#000000" />
    </Group>
    <Group x={32} y={0} w={32} h={18}>
      <Text text="Hi" font={{ family: "Helvetica", size: 12 }} color="#000000" />
    </Group>
    <Group x={0} y={18} w={32} h={16}>
      <Sprite src={lettered("12px Courier", "Ab")} />
    </Group>
    <Group x={32} y={18} w={32} h={16}>
      <Svg viewBox="0 0 32 16">
        <text x="2" y="12" fontFamily="Georgia" fontSize="12">Go</text>
      </Svg>
    </Group>
  </Group>
);

/**
 * `Timers`' raw calls per frame (render.test.ts reads the same table): `link` programs compiled and linked,
 * `upload` a 16 × 8 canvas uploaded by `texImage2D` (straight alpha: the canvas readback), `read` a 1 × 1
 * `readPixels`, `draw` a `drawImage` between two 2D canvases, `text` a canvas `fillText`, `image` a `drawImage` of a
 * `BareImage` drawn for the first time (`read_image_bytes`). Frames not listed make none of these calls. From frame 3 on the frame shows one `Sprite` canvas (`timerSprite`): uploaded at frame 3 only.
 */
const TIMER_CALLS: Readonly<Record<number, { link?: number; upload?: boolean; read?: boolean; draw?: boolean; text?: boolean; image?: boolean }>> = {
  2: { link: 2, upload: true, draw: true },
  3: { text: true },
  4: { read: true, draw: true },
  5: { image: true },
  6: { link: 1 },
};

const VS = "#version 300 es\nvoid main() { gl_Position = vec4(0.0, 0.0, 0.0, 1.0); }";
const FS = (v: number): string => `#version 300 es\nprecision mediump float;\nout vec4 c;\nvoid main() { c = vec4(${v.toFixed(3)}); }`;

/** The WebGL2 calls `RawCalls` makes (this scene builds without the DOM types). */
interface RawGl {
  createProgram(): object;
  createShader(type: number): object | null;
  shaderSource(s: object, src: string): void;
  compileShader(s: object): void;
  attachShader(p: object, s: object): void;
  deleteShader(s: object): void;
  linkProgram(p: object): void;
  getProgramParameter(p: object, pname: number): unknown;
  getProgramInfoLog(p: object): string | null;
  deleteProgram(p: object): void;
  createTexture(): object;
  bindTexture(target: number, t: object): void;
  texImage2D(target: number, level: number, internalformat: number, format: number, type: number, source: unknown): void;
  deleteTexture(t: object): void;
  readPixels(x: number, y: number, w: number, h: number, format: number, type: number, dst: Uint8Array): void;
}
const GL = { VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, LINK_STATUS: 0x8b82, TEXTURE_2D: 0x0de1, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401 };

const RawCalls = ({ frame }: { frame: number }) => {
  const renderer = useThree((s) => s.gl);
  useLayoutEffect(() => {
    const calls = TIMER_CALLS[frame];
    if (calls === undefined) return;
    const gl = renderer.getContext() as unknown as RawGl;
    for (let i = 0; i < (calls.link ?? 0); i++) {
      const p = gl.createProgram();
      for (const [type, src] of [[GL.VERTEX_SHADER, VS], [GL.FRAGMENT_SHADER, FS(frame / 10 + i / 100)]] as const) {
        const s = gl.createShader(type);
        if (s === null) throw new Error("createShader");
        gl.shaderSource(s, src);
        gl.compileShader(s);
        gl.attachShader(p, s);
        gl.deleteShader(s);
      }
      gl.linkProgram(p);
      if (gl.getProgramParameter(p, GL.LINK_STATUS) !== true) throw new Error(`link: ${String(gl.getProgramInfoLog(p))}`);
      gl.deleteProgram(p);
    }
    if (calls.upload === true) {
      const t = gl.createTexture();
      gl.bindTexture(GL.TEXTURE_2D, t);
      gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, GL.RGBA, GL.UNSIGNED_BYTE, filled(16, 8, "#40a0f0"));
      gl.deleteTexture(t);
    }
    if (calls.read === true) gl.readPixels(0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(4));
    if (calls.draw === true) {
      const target = filled(8, 8, "#000000");
      (target.getContext("2d") as unknown as { drawImage(src: unknown, x: number, y: number): void }).drawImage(filled(4, 4, "#ff0000"), 2, 2);
    }
    // three's cached GL state no longer holds after the raw calls.
    renderer.resetState();
  }, [renderer, frame]);
  return null;
};

const timerSprite = filled(12, 6, "#c0c040");
/** `Timers`' `BareImage`, loaded once (its first `drawImage` at frame 5 reads its pixels from the image table). */
let timerImage: Promise<unknown> | undefined;

const Timers = () => {
  const frame = useFrame();
  const image = use((timerImage ??= new ImageLoader().loadAsync("asset://quad.png")));
  useLayoutEffect(() => {
    const calls = TIMER_CALLS[frame];
    if (calls?.text === true) {
      const ctx = filled(32, 16, "#ffffff").getContext("2d") as unknown as { font: string; fillText(t: string, x: number, y: number): void };
      ctx.font = "12px Helvetica";
      ctx.fillText("Hi", 2, 12);
    }
    if (calls?.image === true)
      (filled(8, 8, "#000000").getContext("2d") as unknown as { drawImage(src: unknown, x: number, y: number): void }).drawImage(image, 0, 0);
  }, [frame, image]);
  return (
    <Group>
      <Rect fill="#202020" />
      {frame >= 3 ? (
        <Group x={44} y={4} w={12} h={6}>
          <Sprite src={timerSprite} />
        </Group>
      ) : null}
      <Group x={2} y={2} w={36} h={24}>
        <Stage width={36} height={24} camera={camSpin} toneMapping="none">
          <mesh rotation={[0, 0, frame * 0.2]}>
            <planeGeometry args={[1.2, 1.2]} />
            <meshBasicMaterial color="#33cc66" />
          </mesh>
          <RawCalls frame={frame} />
        </Stage>
      </Group>
    </Group>
  );
};

register([
  { id: "Held", component: Held, width: W, height: H, fps: 30, durationInFrames: 90 },
  { id: "Slow", component: Slow, width: W, height: H, fps: 30, durationInFrames: 600 },
  { id: "Colors", component: Colors, width: W, height: H, fps: 30, durationInFrames: 26 },
  {
    id: "Voiced", component: Colors, width: W, height: H, fps: 30, durationInFrames: 90, defaultProps: { tracks: [] as AudioTrack[] },
    audio: ({ tracks }: { tracks: readonly (AudioTrack & { as?: "blob" })[] }) =>
      tracks.map(({ as, ...t }) => ({ ...t, src: as === "blob" ? blobOf(t.src) : t.src.startsWith("data:") ? t.src : staticFile(t.src) })),
  },
  { id: "Emits", component: Emits, width: 16, height: 16, fps: 30, durationInFrames: 2 },
  { id: "Shots", component: Shots, width: W, height: H, fps: 30, durationInFrames: 60 },
  { id: "Canvases", component: Canvases, width: W, height: H, fps: 30, durationInFrames: 300 },
  { id: "Hidden", component: Hidden, width: W, height: H, fps: 30, durationInFrames: 10 },
  { id: "Governed", component: Governed, width: W, height: H, fps: 30, durationInFrames: 75 },
  { id: "Leaks", component: Leaks, width: W, height: H, fps: 30, durationInFrames: 3000 },
  { id: "Alpha", component: Alpha, width: W, height: H, fps: 30, durationInFrames: 4 },
  { id: "Fonts", component: Fonts, width: W, height: H, fps: 30, durationInFrames: 2 },
  { id: "Timers", component: Timers, width: W, height: H, fps: 30, durationInFrames: 8 },
]);
