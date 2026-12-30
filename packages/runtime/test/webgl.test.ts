// The WebGL2 binding core: `gl()` on a `Still` session, the
// context attributes, the fixed extension list, `OX_USAGE` for the methods not built, the whole IDL surface, the
// shader cache on disk, `--gl-trace`, and the spec cases of the binding's own layer.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";
import assert from "node:assert/strict";
import { RenderSession, type SessionConfig } from "../native/index.js";
import { CONTEXT_METHODS } from "../src/node/webgl/idl.ts";
import { NOT_BUILT, WebGL2RenderingContext, missingMethods } from "../src/node/webgl/context.ts";

const dir = mkdtempSync(join(tmpdir(), "ox-webgl-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const config = (extra: Partial<SessionConfig> = {}): SessionConfig => ({
  mode: "Still",
  public_dir: dir,
  public_overrides: [],
  stores: [],
  font_dirs: [],
  render_slots: 1,
  shader_cache_dir: join(dir, "shaders"),
  ...extra,
});

const configured = (extra: Partial<SessionConfig> = {}): RenderSession => {
  const s = RenderSession.create(config(extra));
  s.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  return s;
};

const thrown = (fn: () => unknown): { code?: unknown; message?: unknown } => {
  try {
    fn();
  } catch (err) {
    return err as { code?: unknown; message?: unknown };
  }
  return { code: "no error" };
};

/** Runs `fn` with a WebGL2 context of a fresh configured session; aborts the session after. */
const withGl = (fn: (gl: WebGL2RenderingContext) => void, extra: Partial<SessionConfig> = {}): void => {
  const s = configured(extra);
  try {
    fn(new WebGL2RenderingContext(s.gl()));
  } finally {
    s.abort();
  }
};

const VS = "#version 300 es\nin vec4 p; void main() { gl_Position = p; gl_PointSize = 1.0; }";
const FS = "#version 300 es\nprecision highp float; uniform vec4 u_color; out vec4 o; void main() { o = u_color; }";

const program = (gl: WebGL2RenderingContext, vs = VS, fs = FS): WebGLProgram => {
  const p = gl.createProgram();
  assert.ok(p);
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type);
    assert.ok(s);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    assert.equal(gl.getShaderParameter(s, gl.COMPILE_STATUS), true, String(gl.getShaderInfoLog(s)));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  assert.equal(gl.getProgramParameter(p, gl.LINK_STATUS), true, String(gl.getProgramInfoLog(p)));
  return p;
};

type WebGLProgram = NonNullable<ReturnType<WebGL2RenderingContext["createProgram"]>>;

// --- gl() and sessions ---------------------------------------------------------------------------

void test("gl() exists only in Configured on a GPU session", () => {
  const noGpu = RenderSession.create({ ...config(), mode: "NoGpu" });
  assert.equal(thrown(() => noGpu.gl()).code, "OX_USAGE");
  noGpu.abort();
  const created = RenderSession.create(config());
  assert.equal(thrown(() => created.gl()).code, "OX_USAGE");
  created.abort();
  const s = configured();
  const a = s.gl();
  const b = s.gl();
  // Lazy: one context per session; a second `gl()` returns a binding of the same context.
  a.clearColor(0, 0, 1, 1);
  const color = b.getFloats(0x0c22 /* COLOR_CLEAR_VALUE */, 4);
  assert.deepEqual(color, [0, 0, 1, 1]);
  s.abort();
  // After the session ended the binding refuses.
  assert.equal(thrown(() => a.getError()).code, "OX_USAGE");
});

void test("one GPU session with a context per process: a second gl() is OX_USAGE", () => {
  const first = configured();
  first.gl();
  const second = configured();
  const err = thrown(() => second.gl());
  assert.equal(err.code, "OX_USAGE", String(err.message));
  first.abort();
  // Once the first session ended, the thread may open a context again.
  second.gl();
  second.abort();
});

void test("the GPU-session guard is process-wide: a context on another thread is OX_USAGE", async () => {
  // Two worker threads, each with its own session: the second `gl()` is refused while the first holds its context.
  const native = new URL("../native/index.js", import.meta.url).href;
  const code = `
    import { parentPort, workerData } from "node:worker_threads";
    const { RenderSession } = await import(workerData.native);
    const s = RenderSession.create(workerData.config);
    s.configure({ width: 8, height: 8, fps: 30, total_frames: 1 },
      { path: workerData.out, kind: "Png", encode_preset: "Final", transparent: false, scale: 1 });
    const attempt = () => { try { s.gl(); return "ok"; } catch (e) { return e.code; } };
    parentPort.on("message", (m) => {
      if (m === "gl") parentPort.postMessage(attempt());
      if (m === "end") { s.abort(); parentPort.postMessage("ended"); }
    });
    parentPort.postMessage("ready");
  `;
  const start = (): Promise<{ ask: (m: string) => Promise<unknown>; worker: Worker }> =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(code)}`), {
        workerData: { native, config: config(), out: join(dir, "w.png") },
      });
      const ask = (m: string): Promise<unknown> => new Promise((r) => { worker.once("message", r); worker.postMessage(m); });
      worker.once("message", () => { resolve({ ask, worker }); });
      worker.once("error", reject);
    });
  const a = await start();
  const b = await start();
  try {
    assert.equal(await a.ask("gl"), "ok");
    assert.equal(await b.ask("gl"), "OX_USAGE");
    assert.equal(await a.ask("end"), "ended");
    assert.equal(await b.ask("gl"), "ok");
    assert.equal(await b.ask("end"), "ended");
  } finally {
    await a.worker.terminate();
    await b.worker.terminate();
  }
});

// --- the context's own surface ------------------------------------------------------------------

void test("getContextAttributes is the fixed set", () => {
  withGl((gl) => {
    const a = gl.getContextAttributes();
    assert.deepEqual(
      { alpha: a.alpha, antialias: a.antialias, depth: a.depth, stencil: a.stencil, premultipliedAlpha: a.premultipliedAlpha,
        preserveDrawingBuffer: a.preserveDrawingBuffer },
      { alpha: true, antialias: true, depth: true, stencil: true, premultipliedAlpha: true, preserveDrawingBuffer: false },
    );
  });
});

void test("the fixed extension list, without WEBGL_multisampled_render_to_texture", () => {
  withGl((gl) => {
    assert.deepEqual(gl.getSupportedExtensions().sort(), [
      "EXT_color_buffer_float",
      "EXT_color_buffer_half_float",
      "EXT_clip_control",
      "EXT_texture_compression_bptc",
      "EXT_texture_compression_rgtc",
      "EXT_texture_filter_anisotropic",
      "EXT_texture_norm16",
      "KHR_parallel_shader_compile",
      "OES_texture_float_linear",
      "WEBGL_clip_cull_distance",
      "WEBGL_compressed_texture_astc",
      "WEBGL_compressed_texture_etc",
      "WEBGL_compressed_texture_pvrtc",
      "WEBGL_compressed_texture_s3tc",
      "WEBGL_compressed_texture_s3tc_srgb",
      "WEBGL_multi_draw",
      "WEBGL_render_shared_exponent",
    ].sort((x, y) => (x < y ? -1 : 1)));
    assert.equal(gl.getExtension("WEBGL_multisampled_render_to_texture"), null);
    assert.equal(gl.getExtension("OES_vertex_array_object"), null);
    // Case-insensitive, the same object each time.
    const aniso = gl.getExtension("ext_texture_filter_anisotropic");
    assert.ok(aniso);
    assert.equal(gl.getExtension("EXT_texture_filter_anisotropic"), aniso);
    assert.equal(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT, 0x84ff);
    assert.ok((gl.getParameter(0x84ff) as number) >= 1);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("the fixed extension list answers every extension query of the r186 renders (webgl-cts/r186-calls.txt)", () => {
  const queried = readFileSync(new URL("./webgl-cts/r186-calls.txt", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.startsWith("extension "))
    .map((l) => l.slice("extension ".length));
  assert.ok(queried.length > 0);
  withGl((gl) => {
    const listed = gl.getSupportedExtensions();
    for (const name of queried) {
      // Each query is answered: an object for a listed name, `null` for the one that is left out.
      const exposed = name !== "WEBGL_multisampled_render_to_texture";
      assert.equal(listed.includes(name), exposed, name);
      assert.equal(gl.getExtension(name) !== null, exposed, name);
    }
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("every IDL method exists; the ones not built throw OX_USAGE naming the method and why", () => {
  assert.deepEqual(missingMethods(), []);
  assert.ok(CONTEXT_METHODS.length > 200);
  withGl((gl) => {
    for (const name of Object.keys(NOT_BUILT)) {
      const fn = (gl as unknown as Record<string, () => unknown>)[name];
      assert.ok(fn);
      const err = thrown(() => fn.call(gl));
      assert.equal(err.code, "OX_USAGE", name);
      assert.ok(String(err.message).includes(`${name} is not supported yet (it needs`), String(err.message));
    }
    // The initial viewport and scissor box are the drawing buffer's size (WebGL 1.0 §5.14.4).
    assert.deepEqual([...(gl.getParameter(gl.VIEWPORT) as Int32Array)], [0, 0, 300, 150]);
    assert.deepEqual([...(gl.getParameter(gl.SCISSOR_BOX) as Int32Array)], [0, 0, 300, 150]);
    // The constants are on the context and the class (WebGL 1.0 §5.14).
    assert.equal(gl.COLOR_BUFFER_BIT, 0x4000);
    assert.equal(WebGL2RenderingContext.RGBA8, 0x8058);
  });
});

void test("the virtual default framebuffer: 300x150, multisampled, reported as null", () => {
  withGl((gl) => {
    assert.equal(gl.drawingBufferWidth, 300);
    assert.equal(gl.drawingBufferHeight, 150);
    assert.equal(gl.getParameter(gl.FRAMEBUFFER_BINDING), null);
    assert.equal(gl.getParameter(gl.SAMPLES), 4);
    assert.equal(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    assert.equal(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.BACK, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE),
      gl.FRAMEBUFFER_DEFAULT);
    gl.clearColor(0, 1, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const px = new Uint8Array(4);
    gl.readPixels(299, 149, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    assert.deepEqual([...px], [0, 255, 0, 255]);
    // A framebuffer of the scene, then back to the default one.
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    assert.equal(gl.getParameter(gl.FRAMEBUFFER_BINDING), fb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    assert.equal(gl.getParameter(gl.FRAMEBUFFER_BINDING), null);
    gl._setDrawingBufferSize(64, 32);
    assert.deepEqual([gl.drawingBufferWidth, gl.drawingBufferHeight], [64, 32]);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("blendEquationSeparate: its state, its enums and a draw (the r186 call no subset page makes)", () => {
  // WebGL 2.0 §3.7.2 / GLES 3.0 §4.1.7: FUNC_ADD, FUNC_SUBTRACT, FUNC_REVERSE_SUBTRACT, MIN and MAX for each of RGB
  // and alpha, anything else INVALID_ENUM with the state unchanged. webgl-cts-coverage.test.ts names this test.
  withGl((gl) => {
    assert.deepEqual([gl.getParameter(gl.BLEND_EQUATION_RGB), gl.getParameter(gl.BLEND_EQUATION_ALPHA)], [gl.FUNC_ADD, gl.FUNC_ADD]);
    for (const e of [gl.FUNC_ADD, gl.FUNC_SUBTRACT, gl.FUNC_REVERSE_SUBTRACT, gl.MIN, gl.MAX]) {
      gl.blendEquationSeparate(e, gl.FUNC_ADD);
      gl.blendEquationSeparate(gl.getParameter(gl.BLEND_EQUATION_RGB) as number, e);
      assert.deepEqual([gl.getParameter(gl.BLEND_EQUATION_RGB), gl.getParameter(gl.BLEND_EQUATION_ALPHA)], [e, e]);
    }
    assert.equal(gl.getError(), gl.NO_ERROR);
    gl.blendEquationSeparate(gl.FUNC_ADD, gl.FUNC_REVERSE_SUBTRACT);
    gl.blendEquationSeparate(gl.BLEND, gl.FUNC_ADD);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    gl.blendEquationSeparate(gl.FUNC_ADD, 0x8008 + 1);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    assert.deepEqual([gl.getParameter(gl.BLEND_EQUATION_RGB), gl.getParameter(gl.BLEND_EQUATION_ALPHA)], [gl.FUNC_ADD, gl.FUNC_REVERSE_SUBTRACT]);
    // A draw with ONE, ONE: RGB adds (0.25 + 0.5), alpha takes the source from the destination (0.5 − 0.25).
    const p = program(gl);
    gl.useProgram(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.uniform4f(gl.getUniformLocation(p, "u_color"), 0.25, 0.25, 0.25, 0.25);
    gl.clearColor(0.5, 0.5, 0.5, 0.5);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const px = new Uint8Array(4);
    gl.readPixels(10, 10, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    // 8-bit: 0.5 → 128, 0.25 → 64; 128 + 64 = 192, 128 − 64 = 64 (±1 for the quantization).
    for (const [got, want] of [[px[0], 192], [px[1], 192], [px[2], 192], [px[3], 64]] as const)
      assert.ok(Math.abs((got ?? -9) - want) <= 1, String([...px]));
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("a draw through the binding: program, buffer, uniform, readPixels", () => {
  withGl((gl) => {
    const p = program(gl);
    gl.useProgram(p);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const u = gl.getUniformLocation(p, "u_color");
    assert.ok(u);
    gl.uniform4f(u, 1, 0, 1, 1);
    assert.deepEqual([...(gl.getUniform(p, u) as Float32Array)], [1, 0, 1, 1]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const px = new Uint8Array(4);
    gl.readPixels(10, 10, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    assert.deepEqual([...px], [255, 0, 255, 255]);
    assert.equal(gl.getParameter(gl.CURRENT_PROGRAM), p);
    assert.equal(gl.getParameter(gl.ARRAY_BUFFER_BINDING), buf);
    assert.equal(gl.getVertexAttrib(loc, gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING), buf);
    const back = new Float32Array(6);
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, back);
    assert.deepEqual([...back], [-1, -1, 3, -1, -1, 3]);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

// --- spec cases of the binding's own layer --------------------------------------------------------

void test("spec cases: handles of another context, deleted objects, the binding's strings", () => {
  const s = configured();
  try {
    const binding = s.gl();
    const a = new WebGL2RenderingContext(binding);
    const b = new WebGL2RenderingContext(binding);
    const buf = a.createBuffer();
    // WebGL 1.0 §5.14: an object of another context is INVALID_OPERATION, and `is*` is false.
    b.bindBuffer(b.ARRAY_BUFFER, buf);
    assert.equal(b.getError(), b.INVALID_OPERATION);
    assert.equal(b.isBuffer(buf), false);
    assert.equal(a.isBuffer(null), false);
    // `is*` before the first bind is false (GLES), true after it; false after delete.
    assert.equal(a.isBuffer(buf), false);
    a.bindBuffer(a.ARRAY_BUFFER, buf);
    assert.equal(a.isBuffer(buf), true);
    a.deleteBuffer(buf);
    assert.equal(a.isBuffer(buf), false);
    assert.equal(a.getParameter(a.ARRAY_BUFFER_BINDING), null);
    // A deleted object used again is INVALID_OPERATION (WebGL 1.0 §5.14.5), not a fresh GL name.
    a.bindBuffer(a.ARRAY_BUFFER, buf);
    assert.equal(a.getError(), a.INVALID_OPERATION);
    // WebGL 2.0 §3.7.2: the version strings start with their fixed prefixes.
    assert.match(String(a.getParameter(a.VERSION)), /^WebGL 2\.0/);
    assert.match(String(a.getParameter(a.SHADING_LANGUAGE_VERSION)), /^WebGL GLSL ES 3\.00/);
    // An unknown pname is INVALID_ENUM and null.
    assert.equal(a.getParameter(0x1234), null);
    assert.equal(a.getError(), a.INVALID_ENUM);
    // The three WebGL unpack states are the binding's own.
    a.pixelStorei(a.UNPACK_FLIP_Y_WEBGL, true);
    assert.equal(a.getParameter(a.UNPACK_FLIP_Y_WEBGL), true);
    assert.equal(a.getParameter(a.UNPACK_COLORSPACE_CONVERSION_WEBGL), a.BROWSER_DEFAULT_WEBGL);
    // MAX_CLIENT_WAIT_TIMEOUT_WEBGL and a longer clientWaitSync timeout (WebGL 2.0 §3.7.14).
    assert.equal(a.getParameter(a.MAX_CLIENT_WAIT_TIMEOUT_WEBGL), 0);
    const sync = a.fenceSync(a.SYNC_GPU_COMMANDS_COMPLETE, 0);
    assert.ok(sync);
    assert.equal(a.clientWaitSync(sync, 0, 1), a.WAIT_FAILED);
    assert.equal(a.getError(), a.INVALID_OPERATION);
    // A sync is never signaled before control returned to the event loop (WebGL 2.0 §3.7.14).
    a.finish();
    assert.equal(a.getSyncParameter(sync, a.SYNC_STATUS), a.UNSIGNALED);
    assert.equal(a.clientWaitSync(sync, 0, 0), a.TIMEOUT_EXPIRED);
    // `bufferData` with srcOffset past the view is INVALID_VALUE (WebGL 2.0 §3.7.3).
    a.bindBuffer(a.ARRAY_BUFFER, a.createBuffer());
    a.bufferData(a.ARRAY_BUFFER, new Float32Array(4), a.STATIC_DRAW, 5);
    assert.equal(a.getError(), a.INVALID_VALUE);
    // A uniform location of a relinked program is INVALID_OPERATION (WebGL 1.0 §5.14.10).
    const p = program(a);
    a.useProgram(p);
    const u = a.getUniformLocation(p, "u_color");
    a.linkProgram(p);
    a.uniform4f(u, 0, 0, 0, 0);
    assert.equal(a.getError(), a.INVALID_OPERATION);
    assert.equal(a.getError(), a.NO_ERROR);
  } finally {
    s.abort();
  }
});

void test("spec cases: buffer-offset forms, WebGL-only rules and IDL conversions", () => {
  withGl((gl) => {
    // readPixels into a pack buffer without one bound, or into memory with one bound: INVALID_OPERATION, never a
    // write through the offset as an address (WebGL 2.0 §3.7.10); a negative offset is INVALID_VALUE.
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 64);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, -1);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    const pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, 16, gl.STREAM_READ);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 4);
    assert.equal(gl.getError(), gl.NO_ERROR);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    // Compressed uploads from memory with an unpack buffer bound (WebGL 2.0 §3.7.6).
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, gl.createBuffer());
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, 0x83f0 /* COMPRESSED_RGB_S3TC_DXT1_EXT */, 4, 4, 0, new Uint8Array(8));
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    // No client-side arrays (WebGL 1.0 §6.6).
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.vertexAttribIPointer(0, 1, gl.INT, 0, 4);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    // DEPTH_STENCIL renderbuffers (WebGL 2.0 §3.7.5).
    gl.bindRenderbuffer(gl.RENDERBUFFER, gl.createRenderbuffer());
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, 4, 4);
    assert.equal(gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_INTERNAL_FORMAT), gl.DEPTH24_STENCIL8);
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER, 4, gl.DEPTH_STENCIL, 4, 4);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    // Names over 1024 characters (WebGL 2.0 §5).
    const p = program(gl);
    assert.equal(gl.getUniformLocation(p, "a".repeat(1025)), null);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    // deleteQuery ends an active query (WebGL 2.0 §5).
    const q = gl.createQuery();
    assert.ok(q);
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, q);
    gl.deleteQuery(q);
    assert.equal(gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY), null);
    const q2 = gl.createQuery();
    assert.ok(q2);
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, q2);
    assert.equal(gl.getError(), gl.NO_ERROR);
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    // WebIDL: `null` and `undefined` for a numeric parameter are 0 (ToNumber, then integer conversion).
    const s = gl.createSampler();
    assert.ok(s);
    (gl.samplerParameteri as (...a: unknown[]) => void)(s, gl.TEXTURE_COMPARE_MODE, null);
    assert.equal(gl.getSamplerParameter(s, gl.TEXTURE_COMPARE_MODE), gl.NONE);
    (gl.clearStencil as (...a: unknown[]) => void)(undefined);
    assert.equal(gl.getParameter(gl.STENCIL_CLEAR_VALUE), 0);
    // The interfaces have no constructor (WebIDL).
    const Buffer = gl.createBuffer()?.constructor as new () => unknown;
    assert.throws(() => new Buffer(), TypeError);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

type Loose = (...a: unknown[]) => unknown;

void test("spec cases: WebIDL argument conversion from the IDL (argument count, ToNumber, unsigned offsets)", () => {
  withGl((gl) => {
    const call = (name: string, ...args: unknown[]): unknown => (gl as unknown as Record<string, Loose>)[name]?.(...args);
    // Fewer arguments than the IDL requires: TypeError before any GL work.
    assert.throws(() => call("bufferData", gl.ARRAY_BUFFER), TypeError);
    assert.throws(() => call("uniform1f", null), TypeError);
    assert.throws(() => call("drawArrays", gl.TRIANGLES, 0), TypeError);
    // ToNumber of strings and objects; a BigInt or a Symbol is a TypeError.
    call("enable", { valueOf: () => gl.BLEND });
    assert.equal(gl.isEnabled(gl.BLEND), true);
    call("blendFunc", "1", "0");
    assert.equal(gl.getParameter(gl.BLEND_SRC_RGB), gl.ONE);
    assert.throws(() => call("enable", 1n), TypeError);
    assert.throws(() => call("shaderSource", gl.createShader(gl.VERTEX_SHADER), Symbol("s")), TypeError);
    // Interfaces: another object is a TypeError, `null` for a nullable one is the null handle.
    assert.throws(() => call("bindBuffer", gl.ARRAY_BUFFER, {}), TypeError);
    assert.throws(() => call("attachShader", null, null), TypeError);
    // Sequences: any iterable; a non-iterable is a TypeError.
    call("drawBuffers", new Set([gl.BACK]));
    assert.equal(gl.getError(), gl.NO_ERROR);
    assert.throws(() => call("drawBuffers", 5), TypeError);
    // `unsigned long long` offsets and `GLuint` lengths: a negative value is a huge one, past the view, so
    // INVALID_VALUE and no byte outside the view is read or written (a subview of a larger buffer).
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), gl.STATIC_DRAW);
    const ab = new ArrayBuffer(16);
    const all = new Uint8Array(ab);
    const sub = new Uint8Array(ab, 8, 8);
    all.fill(0xaa);
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, sub, -4, 4);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, sub, 0, -1);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sub, -4);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    assert.ok(all.every((b) => b === 0xaa));
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, sub, -4, 4);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    gl.bufferData(gl.ARRAY_BUFFER, sub, gl.STATIC_DRAW, 0, -1);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    const back = new Uint8Array(8);
    gl.getBufferSubData(gl.ARRAY_BUFFER, 0, back);
    assert.deepEqual([...back], [1, 2, 3, 4, 5, 6, 7, 8]);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, 0x83f0 /* COMPRESSED_RGB_S3TC_DXT1_EXT */, 4, 4, 0, sub, -1);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    const p = program(gl);
    gl.useProgram(p);
    const loc = gl.getUniformLocation(p, "u_color");
    gl.uniform4fv(loc, new Float32Array(8), -4);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    // A typed array of another type where the union allows a sequence: converted element by element.
    call("uniform4fv", loc, new Int32Array([1, 2, 3, 4]));
    assert.deepEqual([...(gl.getUniform(p, loc as never) as Float32Array)], [1, 2, 3, 4]);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("spec cases: getUniform of matrices and arrays; a pending GL error survives the uniform queries", () => {
  withGl((gl) => {
    for (const [type, n] of [["mat2", 4], ["mat3", 9], ["mat4", 16], ["mat2x3", 6], ["mat4x3", 12], ["vec4", 4]] as const) {
      const fs = `#version 300 es\nprecision mediump float; uniform ${type} m[2]; out vec4 o;\n`
        + "void main() { o = vec4(float(m[0][0][0] + m[1][0][0])); }";
      const p = program(gl, VS, fs.replace("m[0][0][0] + m[1][0][0]", type === "vec4" ? "m[0][0] + m[1][0]" : "m[0][0][0] + m[1][0][0]"));
      gl.useProgram(p);
      const loc = gl.getUniformLocation(p, "m[1]");
      assert.ok(loc, type);
      const values = Float32Array.from({ length: n }, (_, i) => i + 1);
      if (type === "vec4") gl.uniform4fv(loc, values);
      else (gl as unknown as Record<string, Loose>)[`uniformMatrix${type.slice(3)}fv`]?.(loc, false, values);
      assert.equal(gl.getError(), gl.NO_ERROR, type);
      const got = gl.getUniform(p, loc);
      assert.ok(got instanceof Float32Array, `${type}: ${String(got)}`);
      assert.deepEqual([...got], [...values], type);
      // An error queued before the query is still the scene's after it.
      gl.enable(0x1234);
      gl.getUniform(p, loc);
      gl.getActiveUniform(p, 0);
      gl.getActiveUniforms(p, [0], gl.UNIFORM_TYPE);
      assert.equal(gl.getError(), gl.INVALID_ENUM, type);
      assert.equal(gl.getError(), gl.NO_ERROR, type);
    }
  });
});

void test("spec case: VERTEX_ATTRIB_ARRAY_NORMALIZED is the flag set, per vertex array (GLES 3.0 §6.1.12)", () => {
  withGl((gl) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.vertexAttribPointer(0, 4, gl.FLOAT, true, 0, 0);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, false, 0, 0);
    assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), true);
    assert.equal(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), false);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), false);
    gl.bindVertexArray(null);
    gl.vertexAttribIPointer(0, 4, gl.INT, 0, 0);
    assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), false);
    // A refused call keeps the flag and its error.
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.vertexAttribPointer(1, 9, gl.FLOAT, false, 0, 0);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    assert.equal(gl.getVertexAttrib(1, gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), true);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("spec case: WEBGL_multi_draw list errors are GL errors (INVALID_VALUE, INVALID_OPERATION)", () => {
  withGl((gl) => {
    const ext = gl.getExtension("WEBGL_multi_draw") as Record<string, Loose> | null;
    assert.ok(ext);
    gl.useProgram(program(gl));
    ext.multiDrawArraysWEBGL?.(gl.TRIANGLES, [0], 0, [3], 0, -1);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    ext.multiDrawArraysWEBGL?.(gl.TRIANGLES, [0], 1, [3], 0, 1);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    ext.multiDrawArraysWEBGL?.(gl.TRIANGLES, [0], 0, [3], -1, 1);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    assert.throws(() => ext.multiDrawArraysWEBGL?.(gl.TRIANGLES, [0], 0, [3], 0), TypeError);
    ext.multiDrawArraysWEBGL?.(gl.TRIANGLES, [0], 0, [3], 0, 1);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("creating and deleting objects every frame does not grow the handle tables", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const s = configured();
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    const frame = (): void => {
      const objects = [gl.createBuffer(), gl.createTexture(), gl.createFramebuffer(), gl.createRenderbuffer(),
        gl.createVertexArray(), gl.createSampler(), gl.createTransformFeedback()];
      const q = gl.createQuery();
      assert.ok(q);
      gl.beginQuery(gl.ANY_SAMPLES_PASSED, q);
      gl.endQuery(gl.ANY_SAMPLES_PASSED);
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      const p = program(gl);
      gl.useProgram(p);
      for (let i = 0; i < 3; i++) gl.getUniformLocation(p, "u_color");
      gl.linkProgram(p);
      gl.getUniformLocation(p, "u_color");
      for (const sh of gl.getAttachedShaders(p) ?? []) gl.deleteShader(sh);
      // Deleted while in use: it goes with the next useProgram.
      gl.deleteProgram(p);
      gl.deleteBuffer(objects[0] as never);
      gl.deleteTexture(objects[1] as never);
      gl.deleteFramebuffer(objects[2] as never);
      gl.deleteRenderbuffer(objects[3] as never);
      gl.deleteVertexArray(objects[4] as never);
      gl.deleteSampler(objects[5] as never);
      gl.deleteTransformFeedback(objects[6] as never);
      gl.deleteQuery(q);
      gl.deleteSync(sync);
      gl.useProgram(null);
    };
    const settle = async (): Promise<number[]> => {
      await new Promise((r) => setImmediate(r));
      gc();
      await new Promise((r) => setTimeout(r, 20));
      return gl._tableSizes();
    };
    for (let i = 0; i < 10; i++) { frame(); await new Promise((r) => setImmediate(r)); }
    const before = await settle();
    for (let i = 0; i < 100; i++) { frame(); await new Promise((r) => setImmediate(r)); }
    const afterFrames = await settle();
    assert.deepEqual(afterFrames, before);
    assert.equal(gl.getError(), gl.NO_ERROR);
  } finally {
    s.abort();
  }
});

void test("spec cases: default-framebuffer attachments, deleted programs and shaders, removed enums, buffer size", () => {
  withGl((gl) => {
    // The default framebuffer takes no attachments (WebGL 1.0 §5.14.6).
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, null);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    // A deleted program in use and a deleted attached shader still exist in GL (GLES 3.0 §7.3); a deleted
    // unattached shader does not: INVALID_VALUE.
    const p = program(gl);
    gl.useProgram(p);
    gl.deleteProgram(p);
    gl.linkProgram(p);
    assert.equal(gl.getError(), gl.NO_ERROR);
    const lone = gl.createShader(gl.FRAGMENT_SHADER);
    assert.ok(lone);
    gl.deleteShader(lone);
    gl.compileShader(lone);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    gl.useProgram(null);
    // Removed from WebGL 2 (§5): PRIMITIVE_RESTART_FIXED_INDEX as a cap, texture swizzles.
    gl.enable(0x8d69);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, 0x8e42 /* TEXTURE_SWIZZLE_R */, gl.RED);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    // A pointer offset below 0: INVALID_VALUE (GL would take it as an address).
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, -4);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, -2);
    assert.equal(gl.getError(), gl.INVALID_VALUE);
    // A drawing buffer larger than GL allocates is smaller (WebGL 1.0 §2.2), without an error.
    const max = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array;
    gl._setDrawingBufferSize((max[0] ?? 0) * 4, (max[1] ?? 0) * 4);
    assert.ok(gl.drawingBufferWidth > 0 && gl.drawingBufferWidth <= (max[0] ?? 0));
    assert.equal(gl.getError(), gl.NO_ERROR);
    gl._setDrawingBufferSize(300, 150);
  });
});

void test("spec case: a sync made in one task completes after the boundary without a flush call (WebGL 2.0 §3.7.14)", async () => {
  const s = configured();
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    assert.ok(sync);
    assert.equal(gl.clientWaitSync(sync, 0, 0), gl.TIMEOUT_EXPIRED);
    let status: number = gl.UNSIGNALED;
    for (let i = 0; i < 100 && status !== gl.SIGNALED; i++) {
      await new Promise((r) => setTimeout(r, 5));
      status = gl.getSyncParameter(sync, gl.SYNC_STATUS) as number;
    }
    assert.equal(status, gl.SIGNALED);
    assert.equal(gl.getError(), gl.NO_ERROR);
  } finally {
    s.abort();
  }
});

void test("spec case: a deleted id stays INVALID_OPERATION after its table entry is gone", () => {
  withGl((gl) => {
    const b = gl.createBuffer();
    assert.ok(b);
    gl.deleteBuffer(b);
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    gl.deleteBuffer(b);
    assert.equal(gl.getError(), gl.NO_ERROR);
    assert.equal(gl.isBuffer(b), false);
  });
});

void test("spec case: a query result is not available in the task that ended it (WebGL 2.0 §3.7.12)", async () => {
  const s = configured();
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    const q = gl.createQuery();
    assert.ok(q);
    gl.beginQuery(gl.ANY_SAMPLES_PASSED, q);
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    gl.finish();
    assert.equal(gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE), false);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE), true);
    assert.equal(gl.getQueryParameter(q, gl.QUERY_RESULT), 0);
    assert.equal(gl.getError(), gl.NO_ERROR);
  } finally {
    s.abort();
  }
});

// --- shader cache and --gl-trace -----------------------------------------------------------------

void test("the program cache writes blobs under <dir>/<angle-rev>-<platform-hash> and a second session reads them", () => {
  const cacheDir = join(dir, "cache-test");
  const vs = "#version 300 es\nin vec4 p; void main() { gl_Position = p * 0.731; }";
  withGl((gl) => { program(gl, vs); }, { shader_cache_dir: cacheDir });
  const [sub] = readdirSync(cacheDir);
  assert.ok(sub);
  assert.match(sub, /^[0-9a-f]{40}-[0-9a-f]{16}$/);
  const blobs = () => readdirSync(join(cacheDir, sub)).filter((f) => !f.startsWith("."));
  const first = blobs();
  assert.ok(first.length > 0);
  const stat = (f: string) => statSync(join(cacheDir, sub, f), { bigint: true });
  const before = new Map(first.map((f) => [f, stat(f)]));
  const t0 = Date.now();
  while (Date.now() - t0 < 20) { /* the next mtime is later */ }
  // The same program again: ANGLE finds its blob, nothing new is written; each blob read is the same file (same
  // inode) with a later mtime (the store's LRU touch).
  withGl((gl) => { program(gl, vs); }, { shader_cache_dir: cacheDir });
  assert.deepEqual(blobs().sort(), first.sort());
  for (const [f, b] of before) {
    const a = stat(f);
    assert.equal(a.ino, b.ino, f);
    assert.ok(a.mtimeNs > b.mtimeNs, f);
  }
});

void test("the folders of other versions in the shader cache go once no run has used them for 30 days", async () => {
  const cacheDir = join(dir, "cache-old");
  const platform = "0123456789abcdef";
  const make = (name: string, days: number, blobDays = days): string => {
    const folder = join(cacheDir, name);
    mkdirSync(join(folder, ".oxtrope-tmp"), { recursive: true });
    for (const [file, age] of [[".lock", days], ["00ab", blobDays]] as const) {
      writeFileSync(join(folder, file), "x");
      const at = Date.now() / 1000 - age * 86400;
      utimesSync(join(folder, file), at, at);
    }
    return folder;
  };
  const old = make(`${"a".repeat(40)}-${platform}`, 31);
  const kept = [
    make(`${"b".repeat(40)}-${platform}`, 29),
    // Versions that do not touch `.lock` still touch each program they read.
    make(`${"c".repeat(40)}-${platform}`, 300, 1),
    make("my-shaders", 300),
  ];
  // Something of the user's in it: nothing goes.
  const shared = make(`${"d".repeat(40)}-${platform}`, 300);
  mkdirSync(join(shared, "my-notes"));
  writeFileSync(join(shared, "my-notes", "n.txt"), "mine");
  withGl((gl) => { program(gl); }, { shader_cache_dir: cacheDir });
  for (let i = 0; i < 200 && existsSync(old); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(existsSync(old), false);
  for (const folder of kept) assert.deepEqual(readdirSync(folder).sort(), [".lock", ".oxtrope-tmp", "00ab"], folder);
  assert.deepEqual(readdirSync(shared, { recursive: true }).sort(), [".lock", ".oxtrope-tmp", "00ab", "my-notes", "my-notes/n.txt"]);
  // Every session marks its folder as used, also one that compiles nothing.
  const own = readdirSync(cacheDir).find((f) => /^[0-9a-f]{40}-(?!0123456789abcdef)/.test(f));
  assert.ok(own);
  const lock = join(cacheDir, own, ".lock");
  utimesSync(lock, 1, 1);
  withGl(() => undefined, { shader_cache_dir: cacheDir });
  assert.ok(Date.now() - statSync(lock).mtimeMs < 60_000);
});

void test("a shader cache whose own folder is a symlink is OX_USAGE, and nothing it leads to is touched", () => {
  const cacheDir = join(dir, "cache-link"), target = join(dir, "cache-link-target");
  withGl((gl) => { program(gl); }, { shader_cache_dir: cacheDir });
  const [sub] = readdirSync(cacheDir);
  assert.ok(sub);
  renameSync(join(cacheDir, sub), target);
  symlinkSync(target, join(cacheDir, sub));
  // A temporary file no process holds, which an open removes.
  for (const name of ["a.1.0.lock", "a.1.0.tmp.png"]) writeFileSync(join(target, ".oxtrope-tmp", name), "");
  const files = () => readdirSync(target, { recursive: true }).sort();
  const before = files();
  const err = thrown(() => { withGl(() => undefined, { shader_cache_dir: cacheDir }); });
  assert.deepEqual(files(), before);
  assert.equal(err.code, "OX_USAGE");
  const message = String(err.message);
  assert.ok(message.includes(`${join(cacheDir, sub)} is a symlink`) && message.includes("shaderCacheDir"), message);
});

void test("a program three links again in the same session (a later shot change) is a blob-cache hit", () => {
  const cacheDir = join(dir, "cache-relink");
  const vs = "#version 300 es\nin vec4 p; void main() { gl_Position = p * 0.517; }";
  withGl((gl) => {
    const first = program(gl, vs);
    gl.useProgram(first);
    gl.drawArrays(gl.POINTS, 0, 1);
    const [sub] = readdirSync(cacheDir);
    assert.ok(sub);
    const blobs = () => readdirSync(join(cacheDir, sub)).filter((f) => !f.startsWith(".")).sort();
    const stored = blobs();
    assert.ok(stored.length > 0, "the first link stored its program");
    const stat = (f: string) => statSync(join(cacheDir, sub, f), { bigint: true });
    const before = new Map(stored.map((f) => [f, stat(f)]));
    const t0 = Date.now();
    while (Date.now() - t0 < 20) { /* the next mtime is later */ }
    // The shot's tree goes: three deletes the program and its shaders; the next shot builds them again.
    for (const sh of gl.getAttachedShaders(first) ?? []) gl.deleteShader(sh);
    gl.useProgram(null);
    gl.deleteProgram(first);
    const again = program(gl, vs);
    gl.useProgram(again);
    gl.drawArrays(gl.POINTS, 0, 1);
    assert.equal(gl.getError(), gl.NO_ERROR);
    // No compile from source: nothing is stored again (a store writes a new file and renames it, so the same inode
    // means no write), and ANGLE read the stored program (its LRU touch).
    assert.deepEqual(blobs(), stored);
    for (const [f, b] of before) {
      const a = stat(f);
      assert.equal(a.ino, b.ino, f);
      assert.ok(a.mtimeNs > b.mtimeNs, f);
    }
  }, { shader_cache_dir: cacheDir });
});

void test("--gl-trace writes every call with the GL error after it", () => {
  const file = join(dir, "gl-trace.log");
  withGl((gl) => {
    gl.clearColor(1, 0, 0, 1);
    gl.enable(0x1234);
    // The traced error stays queued for the scene.
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    // A method the context calls on itself (`getExtension` reads `getSupportedExtensions`) is not a line of its own.
    gl.getExtension("EXT_color_buffer_float");
  }, { debug: { gl_trace_path: file, disable_gpu_timeout: false } });
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.deepEqual(lines, [
    "clearColor(1, 0, 0, 1)", "enable(0x1234) ! 0x0500", "getError() = 0x500", 'getExtension("EXT_color_buffer_float") = Object',
  ]);
});

void test("spec cases that CTS pages found: error flags, deleted shaders, attachment queries, color attachments", () => {
  withGl((gl) => {
    // GL error flags (GLES 3.0 §2.5): two pending errors do not fail a later query the binding reads errors of, each is
    // reported once, and an error this layer made is not reported twice when GL also holds it.
    const p = program(gl);
    gl.enable(0x1234);
    gl.lineWidth(-1);
    assert.equal(gl.getActiveAttrib(p, 0)?.name, "p");
    assert.deepEqual([gl.getError(), gl.getError(), gl.getError()].sort(), [gl.NO_ERROR, gl.INVALID_ENUM, gl.INVALID_VALUE]);
    // (the default framebuffer has no DEPTH_STENCIL_ATTACHMENT: this layer's INVALID_ENUM; then GL's own)
    gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME);
    gl.enable(0x1234);
    assert.deepEqual([gl.getError(), gl.getError()], [gl.INVALID_ENUM, gl.NO_ERROR]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, gl.createFramebuffer());

    // isShader/isProgram: a deleted shader still attached and a deleted program in use are still objects until GL
    // frees them (GLES 3.0 §7.1, §7.3).
    const vs = gl.getAttachedShaders(p)?.[0];
    assert.ok(vs);
    gl.useProgram(p);
    gl.deleteShader(vs);
    assert.equal(gl.isShader(vs), true);
    gl.detachShader(p, vs);
    assert.equal(gl.isShader(vs), false);
    gl.deleteProgram(p);
    assert.equal(gl.isProgram(p), true);
    gl.useProgram(null);
    assert.equal(gl.isProgram(p), false);
    assert.equal(gl.getError(), gl.NO_ERROR);

    // getFramebufferAttachmentParameter of a missing attachment: OBJECT_TYPE NONE, OBJECT_NAME null, any other pname
    // of the WebGL 2.0 table INVALID_OPERATION (GLES 3.0 §6.1.13); a pname outside the table INVALID_ENUM (WebGL 2.0).
    assert.equal(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), gl.NONE);
    assert.equal(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), null);
    assert.equal(gl.getError(), gl.NO_ERROR);
    for (const [pname, error] of [[gl.FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE, gl.INVALID_OPERATION], [0, gl.INVALID_ENUM]] as const) {
      assert.equal(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, pname), null);
      assert.equal(gl.getError(), error, `pname ${String(pname)}`);
    }
    // With an attachment, a pname outside the table is INVALID_ENUM too; an unknown attachment stays INVALID_ENUM.
    const color = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, color);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 1, 1);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, color);
    assert.equal(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, 0x8D6C), null);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, 0x1234, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE);
    assert.equal(gl.getError(), gl.INVALID_ENUM);

    // DEPTH_STENCIL_ATTACHMENT with the same texture at depth and stencil, at different layers: that texture (GLES 3.0
    // §6.1.13 "the same object"); different objects: INVALID_OPERATION.
    const ds = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, ds);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.DEPTH24_STENCIL8, 1, 1, 2, 0, gl.DEPTH_STENCIL, gl.UNSIGNED_INT_24_8, new Uint32Array(2));
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, ds, 0, 0);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.STENCIL_ATTACHMENT, ds, 0, 1);
    assert.equal(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), ds);
    assert.equal(gl.getError(), gl.NO_ERROR);
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 1, 1);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    assert.equal(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), null);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);

    // COLOR_ATTACHMENTm with m ≥ MAX_COLOR_ATTACHMENTS is no attachment of GLES 3.0 Table 4.6: INVALID_ENUM.
    const past = gl.COLOR_ATTACHMENT0 + Number(gl.getParameter(gl.MAX_COLOR_ATTACHMENTS));
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, past, gl.TEXTURE_2D, tex, 0);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, past, gl.RENDERBUFFER, rb);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, past, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE);
    assert.equal(gl.getError(), gl.INVALID_ENUM);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, past - 1, gl.TEXTURE_2D, tex, 0);
    assert.equal(gl.getError(), gl.NO_ERROR);
  });
});

void test("WEBGL_compressed_texture_astc with the hdr profile: sliced 3D textures (texStorage3D of TEXTURE_3D)", () => {
  withGl((gl) => {
    const ext = gl.getExtension("WEBGL_compressed_texture_astc") as { getSupportedProfiles(): string[] } | null;
    assert.ok(ext);
    gl.bindTexture(gl.TEXTURE_3D, gl.createTexture());
    gl.texStorage3D(gl.TEXTURE_3D, 1, 0x93b0 /* COMPRESSED_RGBA_ASTC_4x4_KHR */, 4, 4, 1);
    // WEBGL_compressed_texture_astc: with "hdr" the 3D target takes the ASTC formats; without it, INVALID_OPERATION.
    assert.equal(gl.getError(), ext.getSupportedProfiles().includes("hdr") ? gl.NO_ERROR : gl.INVALID_OPERATION);
  });
});

// --- child processes: SHA-256 check, panic, ANGLE_MTL_OBJC_SCOPE ---------------------------------

const fixture = new URL("./fixtures/webgl-child.ts", import.meta.url).pathname;

const child = (args: string[], env: NodeJS.ProcessEnv = {}): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync(process.execPath, ["--conditions=oxtrope-source", fixture, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 120_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

void test("a libEGL that does not match vendor/angle/BUILD.json is OX_GPU, exit code 3", () => {
  const r = child(["tampered"]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /OX_GPU .*libEGL\.dylib.*SHA-256/);
});

void test("a panic inside a WebGL binding call is OX_INTERNAL and fails the session", () => {
  const r = child(["panic"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^thrown OX_INTERNAL .*panic: test panic in a WebGL call/m);
  assert.match(r.stdout, /^after OX_INTERNAL/m);
});

void test("ANGLE wraps its Metal calls in autorelease pools: no missing-pool warning", () => {
  const r = child(["draw"], { OBJC_DEBUG_MISSING_POOLS: "YES" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^drew 255,0,255,255$/m);
  assert.doesNotMatch(r.stderr, /MISSING POOLS|autorelease.*no pool/i, r.stderr);
});

/** The highest `POOL HIGHWATER` mark (pending autoreleased objects of a thread) that OBJC_PRINT_POOL_HIGHWATER logged. */
const highWater = (stderr: string): number =>
  Math.max(0, ...[...stderr.matchAll(/new high water mark of (\d+) pending releases/g)].map((m) => Number(m[1])));

void test("the JS/GL thread drains its autorelease pool at each submit_packet: ANGLE's label strings stay flat", () => {
  // Frame 0 makes 1,500 new MTLBuffers (each a label string ANGLE autoreleases outside its own pools): its mark proves
  // the scene reaches that path. The 120 frames after make 50 each (6,000 in all): drained per frame, the mark stays.
  const r = child(["newbuffer", "121", "1500", "50"], { OBJC_PRINT_POOL_HIGHWATER: "YES" });
  assert.equal(r.status, 0, r.stdout + r.stderr.slice(-4000));
  assert.match(r.stdout, /^rendered 121$/m);
  const marks = [...r.stderr.matchAll(/new high water mark of (\d+) pending releases/g)].map((m) => Number(m[1]));
  assert.ok(marks.some((m) => m >= 1500), `frame 0 reached ANGLE's new-buffer path: ${marks.join(",")}`);
  assert.ok(highWater(r.stderr) < 2500, `pending autoreleases grew over the frames: ${marks.join(",")}`);
});

// A shim loaded with DYLD_INSERT_LIBRARIES (test only, compiled here with the toolchain that builds the addon) that
// writes each OBJC_DEBUG_MISSING_POOLS line with the thread it is on in front, in the same write: the runtime names a
// thread only by its `pthread_t`. The runtime logs a pool-less autorelease at the thread's next pool push, so the
// line's thread is the thread of the autorelease. A
// control thread of its own (`pool-shim-control`) autoreleases an `NSObject` with no pool and then pushes one, so
// every run must log at least that line: a run where the runtime logs nothing cannot pass.
const POOL_SHIM = String.raw`
#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <execinfo.h>
#include <objc/runtime.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <sys/uio.h>
#include <unistd.h>
extern void *objc_autorelease(void *);
extern void *objc_autoreleasePoolPush(void);
extern void objc_autoreleasePoolPop(void *);
static __thread int busy;
/* Writes "POOL-THREAD ... | <text>" in one write(2) when the text is a missing-pool line; returns 0 otherwise. */
static int tagged(const char *buf, size_t n) {
  if (busy || n < 13 || !memmem(buf, n, "MISSING POOLS", 13)) return 0;
  busy = 1;
  char name[64] = {0};
  pthread_getname_np(pthread_self(), name, sizeof name);
  const char *q = dispatch_queue_get_label(DISPATCH_CURRENT_QUEUE_LABEL);
  void *frames[256];
  int depth = backtrace(frames, 256);
  Dl_info info = {0};
  int wq = depth > 0 && dladdr(frames[depth - 1], &info) && info.dli_sname && !strcmp(info.dli_sname, "start_wqthread");
  char line[2048];
  int l = snprintf(line, sizeof line, "POOL-THREAD main=%d wq=%d name='%s' queue='%s' | ", pthread_main_np(), wq, name, q ? q : "");
  size_t m = n < sizeof line - (size_t)l ? n : sizeof line - (size_t)l;
  memcpy(line + l, buf, m);
  write(2, line, (size_t)l + m);
  busy = 0;
  return 1;
}
static ssize_t w(int fd, const void *b, size_t n) {
  if (fd == 2 && tagged(b, n)) return (ssize_t)n;
  return write(fd, b, n);
}
static ssize_t wv(int fd, const struct iovec *v, int c) {
  if (fd == 2 && !busy) {
    char all[2048];
    size_t n = 0;
    for (int i = 0; i < c && n < sizeof all; i++) {
      size_t k = v[i].iov_len < sizeof all - n ? v[i].iov_len : sizeof all - n;
      memcpy(all + n, v[i].iov_base, k);
      n += k;
    }
    if (tagged(all, n)) {
      ssize_t total = 0;
      for (int i = 0; i < c; i++) total += (ssize_t)v[i].iov_len;
      return total;
    }
  }
  return writev(fd, v, c);
}
__attribute__((used)) static struct { const void *r, *o; } interposers[] __attribute__((section("__DATA,__interpose"))) = {
  {(const void *)w, (const void *)write}, {(const void *)wv, (const void *)writev}};
static void *control(void *arg) {
  (void)arg;
  pthread_setname_np("pool-shim-control");
  objc_autorelease(class_createInstance(objc_getClass("NSObject"), 0));
  objc_autoreleasePoolPop(objc_autoreleasePoolPush());
  return 0;
}
__attribute__((constructor)) static void loaded(void) {
  write(2, "POOL-THREAD shim loaded\n", 24);
  pthread_t t;
  if (pthread_create(&t, 0, control, 0) == 0) pthread_detach(t);
}
`;

const poolShim = (): string => {
  const src = join(dir, "pool-shim.c");
  const lib = join(dir, "pool-shim.dylib");
  writeFileSync(src, POOL_SHIM);
  execFileSync("cc", ["-dynamiclib", "-O1", "-lobjc", "-o", lib, src]);
  return lib;
};

/**
 * The missing-pool lines of a run: `control` counts the shim's own control thread's lines; `owned` lists the lines on
 * threads the engine owns, every thread but a libdispatch worker (`wq=1`: its first frame is `start_wqthread`; the
 * engine's threads, libuv's and the JS thread start elsewhere), and every line without the shim's tag.
 */
const missingPools = (stderr: string): { control: number; owned: string[] } => {
  const owned: string[] = [];
  let control = 0;
  for (const line of stderr.split("\n")) {
    if (!/MISSING POOLS/.test(line)) continue;
    const t = /^POOL-THREAD main=\d wq=(\d) name='(.*?)' queue='.*?' \| .*of class (\S+)/.exec(line);
    if (t === null) {
      owned.push(`untagged: ${line}`);
    } else if (t[2] === "pool-shim-control") {
      control++;
    } else if (t[1] !== "1") {
      owned.push(`${line.slice(0, line.indexOf(" | "))} ${t[3] ?? "?"}`);
    }
  }
  return { control, owned };
};

void test("no autorelease without a pool on the engine's threads over many frames, Still and Video", () => {
  const shim = poolShim();
  const env = { OBJC_DEBUG_MISSING_POOLS: "YES", DYLD_INSERT_LIBRARIES: shim };
  for (const args of [["newbuffer", "120", "1", "1"], ["newbuffer", "120", "1", "1", "mp4"], ["late-delete"]]) {
    const r = child(args, env);
    assert.equal(r.status, 0, r.stdout + r.stderr.slice(-4000));
    assert.match(r.stderr, /^POOL-THREAD shim loaded$/m, "the node binary takes DYLD_INSERT_LIBRARIES (no hardened runtime)");
    const { control, owned } = missingPools(r.stderr);
    assert.ok(control >= 1, `${args.join(" ")}: the control thread's missing pool was logged`);
    assert.deepEqual(owned, [], `${args.join(" ")}: ${[...new Set(owned)].join("; ")}`);
  }
});

void test("delete* after the last frame does nothing; other binding calls there are OX_USAGE", () => {
  const r = child(["late-delete"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const deletes = Array(8).fill("ok").join(",");
  const others = Array(4).fill("OX_USAGE").join(",");
  assert.match(r.stdout, new RegExp(`^finishing deletes ${deletes}$`, "m"));
  assert.match(r.stdout, new RegExp(`^finishing others ${others}$`, "m"));
  assert.match(r.stdout, new RegExp(`^done deletes ${deletes}$`, "m"));
  assert.match(r.stdout, new RegExp(`^done others ${others}$`, "m"));
  assert.match(r.stdout, /^registry deleted 2$/m);
  assert.match(r.stdout, /^done wrong type TypeError$/m);
  assert.match(r.stdout, /^finished 1$/m);
  // The frame pool of a dropped session and of an aborted one is popped; the next session renders.
  assert.match(r.stdout, /^aborted deletes ok others OX_USAGE$/m);
  assert.match(r.stdout, /^next finished 1$/m);
});
