// Engine test scenes of the GPU stages: a scene drives the WebGL2 binding
// directly between `begin_stage` and `end_stage` of a raw `Still` session (the stage host draws through the same calls:
// stage-host.test.ts), and
// the frame goes through `submit_packet`, the compositor's `Stage3D` layer and the PNG sink. Used in-process by
// stage.test.ts and as a child process (`node stage-scenes.ts all <dir>`) under Metal validation and
// `OXTROPE_DEBUG=1`; mode `glerror` makes one GL error for the debug log.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { RenderSession, type FrameLayer, type SessionConfig, type StageFrameRef } from "../../native/index.js";
import { WebGL2RenderingContext } from "../../src/node/webgl/context.ts";

export const sessionConfig = (dir: string): SessionConfig => ({
  mode: "Still", public_dir: dir, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
  shader_cache_dir: join(dir, "shaders"),
});

/**
 * A `Still` session of a `width × height` video writing `out` (a path with `{frame}` for several frames); `transparent`
 * keeps the alpha in the PNG.
 */
export const stillSession = (dir: string, width: number, height: number, out: string, frames = 1, transparent = false): RenderSession => {
  const s = RenderSession.create(sessionConfig(dir));
  s.configure(
    { width, height, fps: 30, total_frames: frames },
    { path: join(dir, out), kind: "Png", encode_preset: "Final", transparent, scale: 1 },
  );
  return s;
};

/** A full-frame `Stage3d` layer of the frame `stage`. */
export const stageLayer = (width: number, height: number, stage: StageFrameRef | undefined): FrameLayer => ({
  kind: "Stage3d", shot_idx: 0, group: 0, dst_rect: [0, 0, width, height], opacity: 1, path: "Stage[0]",
  ...(stage === undefined ? {} : { stage }),
});

export const SHOT = [{ x: 0, y: 0, scale: 1, opacity: 1 }];

/** `[r, g, b, a]` pixels of the engine's 8-bit PNG: RGBA, or RGB for an opaque output (alpha 255). */
export function readPng(file: string): { width: number; height: number; px: (x: number, y: number) => number[] } {
  const png = readFileSync(file);
  let pos = 8;
  let width = 0;
  let height = 0;
  let channels = 4;
  const idat: Buffer[] = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString("latin1", pos + 4, pos + 8);
    const body = png.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || (body[9] !== 6 && body[9] !== 2)) throw new Error("not 8-bit RGBA or RGB");
      channels = body[9] === 6 ? 4 : 3;
    } else if (type === "IDAT") idat.push(body);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const n = channels;
  const stride = width * n;
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= n ? data[y * stride + i - n] ?? 0 : 0;
      const b = y > 0 ? data[(y - 1) * stride + i] ?? 0 : 0;
      const c = i >= n && y > 0 ? data[(y - 1) * stride + i - n] ?? 0 : 0;
      const p = a + b - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const pred = [0, a, b, (a + b) >> 1, paeth][filter ?? 0] ?? 0;
      data[y * stride + i] = ((line[i] ?? 0) + pred) & 0xff;
    }
  }
  const px = (x: number, y: number): number[] => {
    const at = (y * width + x) * n;
    return n === 4 ? [...data.subarray(at, at + 4)] : [...data.subarray(at, at + 3), 255];
  };
  return { width, height, px };
}

const VS = "#version 300 es\nin vec3 p; void main() { gl_Position = vec4(p, 1.0); }";
const FS = "#version 300 es\nprecision highp float; uniform vec4 c; out vec4 o; void main() { o = c; }";

/** A flat-color program with attribute `p` at 0 and a buffer for it; `draw` fills `[x0, x1] × [y0, y1]` at depth `z` (NDC). */
export function flat(gl: WebGL2RenderingContext): (color: readonly number[], x0: number, y0: number, x1: number, y1: number, z: number) => void {
  const p = gl.createProgram();
  if (p === null) throw new Error("createProgram");
  for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]] as const) {
    const s = gl.createShader(type);
    if (s === null) throw new Error("createShader");
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(p, s);
  }
  gl.bindAttribLocation(p, 0, "p");
  gl.linkProgram(p);
  if (gl.getProgramParameter(p, gl.LINK_STATUS) !== true) throw new Error(String(gl.getProgramInfoLog(p)));
  gl.useProgram(p);
  const loc = gl.getUniformLocation(p, "c");
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  return (color, x0, y0, x1, y1, z) => {
    gl.uniform4fv(loc, color);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z]), gl.STREAM_DRAW);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  };
}

/**
 * The Y-flip end to end: GL rows `0..h/2` green, `h/2..h` red (the scissor) in a `w × h` stage at `dpr`, into a
 * `w × h` video; returns the PNG. The image is red on top and green below when the slot's GL row order reaches the
 * kernel's flip correctly.
 */
export async function yFlipScene(dir: string, dpr: number, grade?: { saturate: number }): Promise<ReturnType<typeof readPng>> {
  const [w, h] = [10, 6];
  const s = stillSession(dir, w, h, `yflip-${String(dpr)}.png`);
  try {
    s.begin_stage({ stage_id: 1, frame_index: 0, width: w, height: h, dpr });
    const gl = new WebGL2RenderingContext(s.gl());
    const [bw, bh] = [gl.drawingBufferWidth, gl.drawingBufferHeight];
    if (bw !== w * dpr || bh !== h * dpr) throw new Error(`drawing buffer ${String(bw)}x${String(bh)}`);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(0, 0, bw, bh / 2);
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.scissor(0, bh / 2, bw, bh / 2);
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.disable(gl.SCISSOR_TEST);
    const ref = s.end_stage(1, grade === undefined ? null : { contrast: 1, vignette: 0, lift: 0, lift_rgb: [1, 1, 1], ...grade });
    s.submit_packet(0, SHOT, [], [stageLayer(w, h, ref)]);
  } catch (err) {
    s.abort();
    throw err;
  }
  await s.finish();
  return readPng(join(dir, `yflip-${String(dpr)}.png`));
}

/**
 * The `onBeforeRender` pitfall: in the middle of the `stageFbo` pass the scene draws into another target
 * (as three.js's `Reflector` does), then back into the default framebuffer with the depth test. A near red
 * quad on the left half is drawn first, a far blue quad over the whole stage after the other target: with depth kept
 * across the interruption the left half stays red.
 */
export async function depthScene(dir: string): Promise<ReturnType<typeof readPng>> {
  const [w, h] = [16, 8];
  const s = stillSession(dir, w, h, "depth.png");
  try {
    s.begin_stage({ stage_id: 1, frame_index: 0, width: w, height: h, dpr: 1 });
    const gl = new WebGL2RenderingContext(s.gl());
    const draw = flat(gl);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LESS);
    gl.clearColor(0, 0, 0, 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    draw([1, 0, 0, 1], -1, -1, 0, 1, -0.5);
    // The other target, mid-pass.
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, 4, 4);
    gl.disable(gl.DEPTH_TEST);
    gl.clearColor(0, 1, 1, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    draw([1, 1, 0, 1], -1, -1, 1, 1, 0);
    // Back to the stage, as three.js restores its render target.
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, w, h);
    gl.enable(gl.DEPTH_TEST);
    draw([0, 0, 1, 1], -1, -1, 1, 1, 0.5);
    const ref = s.end_stage(1, null);
    s.submit_packet(0, SHOT, [], [stageLayer(w, h, ref)]);
  } catch (err) {
    s.abort();
    throw err;
  }
  await s.finish();
  return readPng(join(dir, "depth.png"));
}

/**
 * The implicit clear of WebGL §2.2 (`preserveDrawingBuffer: false`) on a stage: frames 0..3 of a 16 × 8 stage each draw
 * one 4 px column `x = 4·frame` without clearing, behind a depth and a stencil test that pass only on a cleared depth
 * and stencil buffer (each frame leaves depth 0.5 and stencil 1 everywhere), after a frame that left a red clear color, a partial color mask, the
 * scissor test and rasterizer discard on (frame 0 sets them at its end). Each frame's PNG (transparent) must show only
 * its own column. Returns the PNGs and the state the scene read back at the start of frames 1..3.
 */
export async function implicitClearScene(dir: string): Promise<{ pngs: ReturnType<typeof readPng>[]; state: unknown[] }> {
  const [w, h] = [16, 8];
  const s = stillSession(dir, w, h, "clear-{frame}.png", 4, true);
  const state: unknown[] = [];
  try {
    for (let frame = 0; frame < 4; frame++) {
      s.begin_stage({ stage_id: 1, frame_index: frame, width: w, height: h, dpr: 1 });
      const gl = new WebGL2RenderingContext(s.gl());
      if (frame > 0) {
        state.push({
          clearColor: [...(gl.getParameter(gl.COLOR_CLEAR_VALUE) as Float32Array)],
          colorMask: gl.getParameter(gl.COLOR_WRITEMASK) as boolean[],
          scissorTest: gl.isEnabled(gl.SCISSOR_TEST),
          scissorBox: [...(gl.getParameter(gl.SCISSOR_BOX) as Int32Array)],
          discard: gl.isEnabled(gl.RASTERIZER_DISCARD),
          viewport: [...(gl.getParameter(gl.VIEWPORT) as Int32Array)],
        });
        gl.disable(gl.RASTERIZER_DISCARD);
        gl.disable(gl.SCISSOR_TEST);
        gl.colorMask(true, true, true, true);
      }
      const draw = flat(gl);
      // The column passes the depth test (LESS at depth 0.975) and the stencil test (EQUAL 0) only where this frame's
      // drawing buffer starts at depth 1 and stencil 0.
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LESS);
      gl.enable(gl.STENCIL_TEST);
      gl.stencilFunc(gl.EQUAL, 0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
      const x0 = -1 + (frame * 4 * 2) / w;
      draw([0, 0, 1, 1], x0, -1, x0 + (4 * 2) / w, 1, 0.95);
      // Then depth 0.5 and stencil 1 everywhere, without color, for the next frame to find cleared.
      gl.colorMask(false, false, false, false);
      gl.depthFunc(gl.ALWAYS);
      gl.stencilFunc(gl.ALWAYS, 1, 0xff);
      gl.stencilOp(gl.REPLACE, gl.REPLACE, gl.REPLACE);
      draw([1, 1, 1, 1], -1, -1, 1, 1, 0);
      gl.colorMask(true, true, true, true);
      if (frame === 0) {
        gl.clearColor(1, 0, 0, 1);
        gl.colorMask(true, false, true, true);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(1, 1, 2, 2);
        gl.enable(gl.RASTERIZER_DISCARD);
      }
      const ref = s.end_stage(1, null);
      s.submit_packet(frame, SHOT, [], [stageLayer(w, h, ref)]);
    }
  } catch (err) {
    s.abort();
    throw err;
  }
  await s.finish();
  return { pngs: [0, 1, 2, 3].map((f) => readPng(join(dir, `clear-${String(f)}.png`))), state };
}

/**
 * Depth and stencil per stage bucket, not per slot: two 16 × 8 stages of
 * one bucket side by side in a 32 × 8 video, 4 frames, so the slots of both stages share one depth/stencil
 * renderbuffer. The scene clears only color: depth and stencil start as the implicit clear of `begin_stage` leaves them.
 * In each frame stage 1 draws a near quad over its 4 px column `x = 4·frame` (depth 0.2) and writes stencil 1
 * over the right half of its image; stage 2 draws its near quad over `x = 12 − 4·frame` and writes stencil 1 over the
 * left half, then draws into another target mid-pass (as `onBeforeRender` may); each stage ends with a far quad over its
 * whole image (depth 0.8) behind `LESS` and stencil `EQUAL 0`. Each PNG must show the near color in the stage's column,
 * black where its own stencil is 1, and the far color elsewhere; depth or stencil left by the other stage or by an
 * earlier frame in the shared buffer would turn far pixels black.
 */
export async function sharedDepthScene(dir: string): Promise<ReturnType<typeof readPng>[]> {
  const [w, h] = [16, 8];
  const s = stillSession(dir, 2 * w, h, "shared-{frame}.png", 4);
  const colors = { 1: { near: [1, 0, 0, 1], far: [0, 0, 1, 1] }, 2: { near: [0, 1, 0, 1], far: [1, 1, 0, 1] } } as const;
  try {
    for (let frame = 0; frame < 4; frame++) {
      const layers: FrameLayer[] = [];
      for (const id of [1, 2] as const) {
        s.begin_stage({ stage_id: id, frame_index: frame, width: w, height: h, dpr: 1 });
        const gl = new WebGL2RenderingContext(s.gl());
        const draw = flat(gl);
        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LESS);
        const x0 = -1 + ((id === 1 ? frame * 4 : 12 - frame * 4) * 2) / w;
        draw(colors[id].near, x0, -1, x0 + (4 * 2) / w, 1, -0.6);
        // Stencil 1 over the stage's half (stage 1 right, stage 2 left), without color or depth.
        gl.enable(gl.STENCIL_TEST);
        gl.stencilFunc(gl.ALWAYS, 1, 0xff);
        gl.stencilOp(gl.REPLACE, gl.REPLACE, gl.REPLACE);
        gl.colorMask(false, false, false, false);
        gl.depthMask(false);
        draw([1, 1, 1, 1], id === 1 ? 0 : -1, -1, id === 1 ? 1 : 0, 1, 0);
        gl.colorMask(true, true, true, true);
        gl.depthMask(true);
        if (id === 2) {
          const tex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
          const fb = gl.createFramebuffer();
          gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
          gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
          gl.viewport(0, 0, 4, 4);
          gl.disable(gl.DEPTH_TEST);
          gl.disable(gl.STENCIL_TEST);
          gl.clear(gl.COLOR_BUFFER_BIT);
          draw([1, 0, 1, 1], -1, -1, 1, 1, 0);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.viewport(0, 0, w, h);
          gl.enable(gl.DEPTH_TEST);
          gl.enable(gl.STENCIL_TEST);
        }
        gl.stencilFunc(gl.EQUAL, 0, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
        draw(colors[id].far, -1, -1, 1, 1, 0.6);
        gl.disable(gl.STENCIL_TEST);
        gl.disable(gl.DEPTH_TEST);
        const ref = s.end_stage(id, null);
        layers.push({ ...stageLayer(w, h, ref), dst_rect: [(id - 1) * w, 0, w, h], path: `Stage[${String(id - 1)}]` });
      }
      s.submit_packet(frame, SHOT, [], layers);
    }
  } catch (err) {
    s.abort();
    throw err;
  }
  await s.finish();
  return [0, 1, 2, 3].map((f) => readPng(join(dir, `shared-${String(f)}.png`)));
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const [mode, dir] = [process.argv[2], process.argv[3] ?? "."];
  if (mode === "all") {
    await yFlipScene(dir, 1);
    await yFlipScene(dir, 2, { saturate: 0.5 });
    await depthScene(dir);
    await implicitClearScene(dir);
    await sharedDepthScene(dir);
  } else if (mode === "glerror") {
    const s = stillSession(dir, 8, 8, "e.png");
    s.begin_stage({ stage_id: 1, frame_index: 0, width: 8, height: 8, dpr: 1 });
    const gl = new WebGL2RenderingContext(s.gl());
    gl.bindBuffer(0x1234, null);
    s.end_stage(1, null);
    s.abort();
  }
}
