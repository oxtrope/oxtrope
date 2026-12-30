// The GPU stages through napi on engine test scenes that drive the
// WebGL2 binding directly (fixtures/stage-scenes.ts): the Y-flip pattern end to end through GL, the compositor and
// the PNG sink; the depth scene that draws in `onBeforeRender`; the `StageFrameRef` registry of `submit_packet`; the
// refusals of `begin_stage`/`end_stage`; GPU validation and `OXTROPE_DEBUG=1` on the stage scenes.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { WebGL2RenderingContext } from "../src/node/webgl/context.ts";
import { SHOT, depthScene, implicitClearScene, readPng, sharedDepthScene, stageLayer, stillSession, yFlipScene } from "./fixtures/stage-scenes.ts";

const dir = mkdtempSync(join(tmpdir(), "ox-stage-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const thrown = (fn: () => unknown): { code?: unknown; message?: unknown } => {
  try {
    fn();
  } catch (err) {
    return err as { code?: unknown; message?: unknown };
  }
  return { code: "no error" };
};

type Tex = ReturnType<WebGL2RenderingContext["createTexture"]>;
type Fb = ReturnType<WebGL2RenderingContext["createFramebuffer"]>;

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];

void test("Y-flip end to end: GL rows 0..h/2 are the bottom of the image, at dpr 1 and 2", async () => {
  for (const dpr of [1, 2]) {
    const png = await yFlipScene(dir, dpr);
    assert.deepEqual([png.width, png.height], [10, 6]);
    for (let y = 0; y < 6; y++)
      for (let x = 0; x < 10; x++) assert.deepEqual(png.px(x, y), y < 3 ? RED : GREEN, `dpr ${String(dpr)} (${String(x)}, ${String(y)})`);
  }
});

void test("end_stage's grade reaches the compositor's Final Stage Pass (saturate 0 is gray)", async () => {
  const png = await yFlipScene(dir, 1, { saturate: 0 });
  for (const y of [0, 5]) {
    const [r, g, b] = png.px(4, y);
    assert.ok(r === g && g === b && (r ?? 0) > 0, `row ${String(y)}: ${String([r, g, b])}`);
  }
});

void test("onBeforeRender: another target drawn mid-pass keeps the stage's depth and color", async () => {
  const png = await depthScene(dir);
  for (let y = 0; y < 8; y++) {
    assert.deepEqual(png.px(2, y), RED, `left, row ${String(y)}: the near quad wins the depth test`);
    assert.deepEqual(png.px(13, y), BLUE, `right, row ${String(y)}`);
  }
});

void test("depth and stencil per stage bucket: two stages and their slots share one buffer, the implicit clear gives each frame its own", async () => {
  const pngs = await sharedDepthScene(dir);
  const near = { 1: RED, 2: GREEN } as const;
  const far = { 1: BLUE, 2: [255, 255, 0, 255] } as const;
  pngs.forEach((png, frame) => {
    for (const id of [1, 2] as const)
      for (let x = 0; x < 16; x++)
        for (const y of [0, 3, 7]) {
          const column = id === 1 ? frame * 4 : 12 - frame * 4;
          const stencil = id === 1 ? x >= 8 : x < 8;
          const want = x >= column && x < column + 4 ? near[id] : stencil ? [0, 0, 0, 255] : far[id];
          assert.deepEqual(png.px((id - 1) * 16 + x, y), want, `frame ${String(frame)}, stage ${String(id)} (${String(x)}, ${String(y)})`);
        }
  });
});

void test("WebGL §2.2 implicit clear: each stage frame starts at 0,0,0,0 / depth 1 / stencil 0, the scene's state kept", async () => {
  const { pngs, state } = await implicitClearScene(dir);
  pngs.forEach((png, frame) => {
    for (let x = 0; x < 16; x++)
      for (const y of [0, 4, 7]) {
        const own = x >= frame * 4 && x < frame * 4 + 4;
        assert.deepEqual(png.px(x, y), own ? BLUE : [0, 0, 0, 0], `frame ${String(frame)} (${String(x)}, ${String(y)})`);
      }
  });
  // Frame 0's clear color, color mask, scissor test and box and rasterizer discard survive the clear; the viewport is
  // the scene's (set once, at the context's first stage).
  const kept = { clearColor: [1, 0, 0, 1], colorMask: [true, false, true, true], scissorTest: true, scissorBox: [1, 1, 2, 2], discard: true, viewport: [0, 0, 16, 8] };
  assert.deepEqual(state[0], kept);
});

void test("reads from a stage's default framebuffer stop at its active size, not its bucket (WebGL 1.0 §5.13.12, §5.14.8; 2.0 §5.38)", () => {
  // A 10 × 6 stage in a 64 × 64 bucket; the scene's clear fills the whole bucket green.
  const s = stillSession(dir, 64, 64, "clip.png");
  try {
    s.begin_stage({ stage_id: 1, frame_index: 0, width: 10, height: 6, dpr: 1 });
    const gl = new WebGL2RenderingContext(s.gl());
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const at = (px: Uint8Array, x: number, y: number, w: number): number[] => [...px.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)];
    // readPixels: pixels past 10 × 6 are untouched.
    const px = new Uint8Array(16 * 12 * 4).fill(7);
    gl.readPixels(-2, -3, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, px);
    assert.deepEqual(at(px, 2, 3, 16), [0, 255, 0, 255], "inside");
    assert.deepEqual(at(px, 11, 3, 16), [0, 255, 0, 255], "the last column inside");
    assert.deepEqual(at(px, 12, 3, 16), [7, 7, 7, 7], "x past the active width");
    assert.deepEqual(at(px, 2, 9, 16), [7, 7, 7, 7], "y past the active height");
    assert.deepEqual(at(px, 0, 0, 16), [7, 7, 7, 7], "before the origin");
    // Into a pack buffer too.
    const pack = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, new Uint8Array(16 * 12 * 4).fill(7), gl.STREAM_READ);
    gl.readPixels(-2, -3, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    const back = new Uint8Array(16 * 12 * 4);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, back);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    assert.deepEqual([at(back, 2, 3, 16), at(back, 12, 3, 16)], [[0, 255, 0, 255], [7, 7, 7, 7]]);
    // A texture-backed framebuffer of 16 × 12 to read copies and blits from.
    const target = (): { tex: Tex; fb: Fb } => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      return { tex, fb: gl.createFramebuffer() };
    };
    const readTex = (fb: Fb, tex: Tex): Uint8Array => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const out = new Uint8Array(16 * 12 * 4);
      gl.readPixels(0, 0, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, out);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return out;
    };
    // copyTexImage2D: texels past the active size are 0.
    const a = target();
    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 0, 0, 16, 12, 0);
    const copied = readTex(a.fb, a.tex);
    assert.deepEqual([at(copied, 9, 5, 16), at(copied, 10, 5, 16), at(copied, 9, 6, 16)], [[0, 255, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0]]);
    // copyTexSubImage2D: texels past it untouched.
    const b = target();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 16, 12, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16 * 12 * 4).fill(7));
    gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 16, 12);
    const sub = readTex(b.fb, b.tex);
    assert.deepEqual([at(sub, 9, 5, 16), at(sub, 10, 5, 16)], [[0, 255, 0, 255], [7, 7, 7, 7]]);
    // blitFramebuffer from the default framebuffer: destination pixels whose source is past it untouched.
    const c = target();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 16, 12, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16 * 12 * 4).fill(7));
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, c.fb);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, c.tex, 0);
    gl.blitFramebuffer(0, 0, 16, 12, 0, 0, 16, 12, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    const blit = readTex(c.fb, c.tex);
    assert.deepEqual([at(blit, 9, 5, 16), at(blit, 10, 5, 16), at(blit, 3, 6, 16)], [[0, 255, 0, 255], [7, 7, 7, 7], [7, 7, 7, 7]]);
    assert.equal(gl.getError(), gl.NO_ERROR);
    s.end_stage(1, null);
  } finally {
    s.abort();
  }
});

void test("a clipped readPixels checks its destination against the whole request (WebGL 2.0 §3.7.10: INVALID_OPERATION)", () => {
  // A 10 × 6 stage: a 16 × 12 read needs 768 bytes, the part inside 360 (5 rows of 64 bytes and 40).
  const s = stillSession(dir, 64, 64, "clip-size.png");
  try {
    s.begin_stage({ stage_id: 1, frame_index: 0, width: 10, height: 6, dpr: 1 });
    const gl = new WebGL2RenderingContext(s.gl());
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const small = new Uint8Array(400).fill(7);
    gl.readPixels(0, 0, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, small);
    assert.equal(gl.getError(), gl.INVALID_OPERATION, "memory too small for the whole request");
    assert.ok(small.every((v) => v === 7), "nothing written");
    // Big enough: no error.
    gl.readPixels(0, 0, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(16 * 12 * 4));
    assert.equal(gl.getError(), gl.NO_ERROR);
    // Into a pack buffer: its size from the offset against the whole request.
    const pack = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, new Uint8Array(800).fill(7), gl.STREAM_READ);
    gl.readPixels(0, 0, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, 400);
    assert.equal(gl.getError(), gl.INVALID_OPERATION, "pack buffer too small past the offset");
    const back = new Uint8Array(800);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, back);
    assert.ok(back.every((v) => v === 7), "nothing written to the buffer");
    gl.readPixels(0, 0, 16, 12, gl.RGBA, gl.UNSIGNED_BYTE, 32);
    assert.equal(gl.getError(), gl.NO_ERROR);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    s.end_stage(1, null);
  } finally {
    s.abort();
  }
});

void test("viewport and scissor: set to the stage size at the context's first begin_stage only, then the scene's", () => {
  const s = stillSession(dir, 32, 32, "vp.png", 1);
  try {
    s.begin_stage({ stage_id: 1, frame_index: 0, width: 12, height: 6, dpr: 1 });
    const gl = new WebGL2RenderingContext(s.gl());
    assert.deepEqual([...(gl.getParameter(gl.VIEWPORT) as Int32Array)], [0, 0, 12, 6]);
    assert.deepEqual([...(gl.getParameter(gl.SCISSOR_BOX) as Int32Array)], [0, 0, 12, 6]);
    gl.viewport(1, 2, 3, 4);
    gl.scissor(2, 3, 4, 5);
    s.end_stage(1, null);
    // A later frame at another size: the drawing buffer follows, the viewport and scissor box stay (the renderer's).
    s.begin_stage({ stage_id: 2, frame_index: 0, width: 20, height: 10, dpr: 1 });
    assert.deepEqual([gl.drawingBufferWidth, gl.drawingBufferHeight], [20, 10]);
    assert.deepEqual([...(gl.getParameter(gl.VIEWPORT) as Int32Array)], [1, 2, 3, 4]);
    assert.deepEqual([...(gl.getParameter(gl.SCISSOR_BOX) as Int32Array)], [2, 3, 4, 5]);
    s.end_stage(2, null);
  } finally {
    s.abort();
  }
});

void test("registry: a stage frame omitted from the packet is released; a stale or missing ref is OX_USAGE", async () => {
  // `Still` has gpu_ring 1: without the local release the second begin_stage would wait gpu_wait_ms for a slot.
  const s = stillSession(dir, 8, 4, "reg-{frame}.png", 3);
  try {
    s.begin_stage({ stage_id: 1, frame_index: 0, width: 8, height: 4, dpr: 1 });
    const first = s.end_stage(1, null);
    s.submit_packet(0, SHOT, [], []);
    s.begin_stage({ stage_id: 1, frame_index: 1, width: 8, height: 4, dpr: 1 });
    const second = s.end_stage(1, null);
    assert.equal(second.seq, first.seq + 1);
    assert.equal(thrown(() => { s.submit_packet(1, SHOT, [], [stageLayer(8, 4, first)]); }).code, "OX_USAGE");
    // The refused packet released this frame's handles; the stage still holds its last frame, so
    // end_stage without begin_stage reuses it.
    const reused = s.end_stage(1, null);
    assert.equal(reused.seq, second.seq);
    assert.equal(thrown(() => { s.submit_packet(1, SHOT, [], [stageLayer(8, 4, undefined)]); }).code, "OX_USAGE");
    const again = s.end_stage(1, null);
    s.submit_packet(1, SHOT, [], [stageLayer(8, 4, again), stageLayer(8, 4, again)]);
    s.destroy_stage(1);
    // A destroyed stage has no frame to reuse.
    assert.equal(thrown(() => s.end_stage(1, null)).code, "OX_USAGE");
    s.begin_stage({ stage_id: 1, frame_index: 2, width: 8, height: 4, dpr: 1 });
    const fresh = s.end_stage(1, null);
    assert.equal(fresh.seq, second.seq + 1, "a stage's seq survives destroy_stage");
    s.submit_packet(2, SHOT, [], [stageLayer(8, 4, fresh)]);
    await s.finish();
  } catch (err) {
    s.abort();
    throw err;
  }
});

void test("begin_stage/end_stage refusals: state, dpr, one stage at a time, grade ranges (OX_SCENE) and lengths (OX_USAGE)", () => {
  const s = stillSession(dir, 8, 4, "ref.png");
  try {
    assert.equal(thrown(() => s.end_stage(1, null)).code, "OX_USAGE");
    assert.equal(thrown(() => { s.begin_stage({ stage_id: 1, frame_index: 0, width: 8, height: 4, dpr: 0 }); }).code, "OX_USAGE");
    // A stage output past the texture limit is the scene's (code 1).
    assert.equal(thrown(() => { s.begin_stage({ stage_id: 1, frame_index: 0, width: 9000, height: 4, dpr: 2 }); }).code, "OX_SCENE");
    s.begin_stage({ stage_id: 1, frame_index: 0, width: 8, height: 4, dpr: 1 });
    // The context exists now without gl() (made at the first gl() or begin_stage).
    assert.equal(new WebGL2RenderingContext(s.gl()).drawingBufferWidth, 8);
    assert.equal(thrown(() => { s.begin_stage({ stage_id: 2, frame_index: 0, width: 8, height: 4, dpr: 1 }); }).code, "OX_USAGE");
    const grade = { saturate: 1, contrast: 1, vignette: 0, lift: 0, lift_rgb: [1, 1, 1] };
    for (const bad of [{ saturate: -0.5 }, { contrast: Number.NaN }, { vignette: 2 }, { lift: Number.POSITIVE_INFINITY }, { lift_rgb: [1, 1.5, 1] }]) {
      const e = thrown(() => s.end_stage(1, { ...grade, ...bad }));
      assert.equal(e.code, "OX_SCENE", JSON.stringify(bad));
      assert.match(String(e.message), /<Stage> grade .* is not (a finite number >= 0|in \[0, 1\])/);
    }
    assert.equal(thrown(() => s.end_stage(1, { ...grade, lift_rgb: [1, 1] })).code, "OX_USAGE");
    // Refused grades changed nothing: the frame ends now.
    const ref = s.end_stage(1, grade);
    assert.equal(ref.stage_id, 1);
  } finally {
    s.abort();
  }
  const created = stillSession(dir, 8, 4, "c.png");
  created.abort();
  assert.notEqual(thrown(() => { created.begin_stage({ stage_id: 1, frame_index: 0, width: 8, height: 4, dpr: 1 }); }).code, "no error");
});

const fixture = new URL("./fixtures/stage-scenes.ts", import.meta.url).pathname;
const child = (args: string[], env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync(process.execPath, ["--conditions=oxtrope-source", fixture, ...args], {
    cwd: dir, encoding: "utf8", env: { ...process.env, ...env }, timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

void test("the stage scenes under Metal API and shader validation and OXTROPE_DEBUG=1, 0 messages", () => {
  const out = mkdtempSync(join(dir, "validation-"));
  const r = child(["all", out], {
    MTL_DEBUG_LAYER: "1", MTL_SHADER_VALIDATION: "1", MTL_SHADER_VALIDATION_REPORT_TO_STDERR: "1", OXTROPE_DEBUG: "1",
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lines = r.stderr.split("\n").filter((l) => l !== "");
  const banners = lines.filter((l) => / Metal (API|GPU) Validation Enabled$/.test(l));
  assert.equal(banners.length, 2, r.stderr);
  assert.deepEqual(lines.filter((l) => !banners.includes(l)), []);
  const png = readPng(join(out, "depth.png"));
  assert.deepEqual(png.px(2, 4), RED);
});

void test("OXTROPE_DEBUG=1: a GL error is logged with the call that made it", () => {
  const r = child(["glerror", mkdtempSync(join(dir, "glerror-"))], { OXTROPE_DEBUG: "1" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /^oxtrope: debug: GL error 0x0500 after bindBuffer\(0x1234, null\)$/m);
  const quiet = child(["glerror", mkdtempSync(join(dir, "glerror-"))], {});
  assert.doesNotMatch(quiet.stderr, /debug: GL error/);
});
