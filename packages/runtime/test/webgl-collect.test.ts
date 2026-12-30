// Handles the scene drops without `delete*`:
// WebGL 1.0 §5.14.5–§5.14.9 mark the GL object for deletion when its JS object is destroyed.
// The context holds what GL holds (binding points, containers), so a collected handle is deleted as if by
// `delete*` and a draw never changes; an explicit `delete*` followed by collection deletes once.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { RenderSession } from "../native/index.js";
import { WebGL2RenderingContext } from "../src/node/webgl/context.ts";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

const dir = mkdtempSync(join(tmpdir(), "ox-webgl-collect-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const configured = (glTrace?: string): RenderSession => {
  const s = RenderSession.create({
    mode: "Still", public_dir: dir, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
    shader_cache_dir: join(dir, "shaders"),
    ...(glTrace === undefined ? {} : { debug: { gl_trace_path: glTrace, disable_gpu_timeout: false } }),
  });
  s.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  return s;
};

type Gl = WebGL2RenderingContext;
type Program = NonNullable<ReturnType<Gl["createProgram"]>>;

/** Collection of everything the scene no longer reaches: a task boundary (WeakRef targets read in this job stay
 * alive until it ends), `gc()`, then a turn for the finalizers. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setImmediate(r));
    gc();
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** The native table of live handles (objects that are not deleted). */
const liveObjects = (gl: Gl): number => gl._tableSizes()[3] ?? -1;

const VS = "#version 300 es\nin vec2 p; out vec2 uv; void main() { uv = p * 0.5 + 0.5; gl_Position = vec4(p, 0, 1); }";
const FS_COLOR = "#version 300 es\nprecision highp float; uniform vec4 u_color; out vec4 o; void main() { o = u_color; }";
const FS_TEX = "#version 300 es\nprecision highp float; uniform sampler2D u_tex; in vec2 uv; out vec4 o; void main() { o = texture(u_tex, uv); }";

const shader = (gl: Gl, type: number, src: string): NonNullable<ReturnType<Gl["createShader"]>> => {
  const s = gl.createShader(type);
  assert.ok(s);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  assert.equal(gl.getShaderParameter(s, gl.COMPILE_STATUS), true, String(gl.getShaderInfoLog(s)));
  return s;
};

/** A linked program whose shaders only the program holds (the scene keeps no shader handle). */
const program = (gl: Gl, fs: string): Program => {
  const p = gl.createProgram();
  assert.ok(p);
  gl.attachShader(p, shader(gl, gl.VERTEX_SHADER, VS));
  gl.attachShader(p, shader(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  assert.equal(gl.getProgramParameter(p, gl.LINK_STATUS), true, String(gl.getProgramInfoLog(p)));
  return p;
};

/** A 1×1 texture of one colour, bound to `TEXTURE_2D` of the active unit. */
const texture = (gl: Gl, rgba: readonly number[]): NonNullable<ReturnType<Gl["createTexture"]>> => {
  const t = gl.createTexture();
  assert.ok(t);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(rgba));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  return t;
};

const pixel = (gl: Gl): number[] => {
  const px = new Uint8Array(4);
  gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return [...px];
};

const gpuAllocated = (s: RenderSession): number => s.memory_snapshot(process.memoryUsage().heapUsed).gpu_allocated;

/**
 * One "shot" of a scene that never calls `delete*`: render targets (a texture and a depth renderbuffer on a
 * framebuffer, 4 MiB of colour each), vertex and index buffers in a vertex array, a program with its shaders,
 * a query and a sync; it draws once, unbinds, and drops every handle.
 */
const shot = (gl: Gl): void => {
  for (let i = 0; i < 4; i++) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1024, 1024);
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 1024, 1024);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    gl.clearColor(0.2, 0.4, 0.6, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  }
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vb = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, 1 << 20, gl.STATIC_DRAW);
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array([-1, -1, 3, -1, -1, 3]));
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const ib = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2]), gl.STATIC_DRAW);
  const p = program(gl, FS_COLOR);
  gl.bindAttribLocation(p, 0, "p");
  gl.linkProgram(p);
  gl.useProgram(p);
  gl.uniform4f(gl.getUniformLocation(p, "u_color"), 1, 0, 0, 1);
  const q = gl.createQuery();
  gl.beginQuery(gl.ANY_SAMPLES_PASSED, q as never);
  gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0);
  gl.endQuery(gl.ANY_SAMPLES_PASSED);
  gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.useProgram(null);
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  gl.bindTexture(gl.TEXTURE_2D, null);
  assert.equal(gl.getError(), gl.NO_ERROR);
};

void test("handles dropped without delete* across many shots: GL objects and gpu_allocated stay flat", async () => {
  const s = configured();
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    for (let i = 0; i < 3; i++) shot(gl);
    gl.finish();
    await settle();
    const objects = liveObjects(gl);
    const gpu = gpuAllocated(s);
    for (let i = 0; i < 30; i++) {
      shot(gl);
      if (i % 5 === 4) await settle();
    }
    gl.finish();
    await settle();
    gl.finish();
    // A shot leaves 16 MiB of colour, 8 MiB of depth and 2 MiB of buffers: 30 shots without the deletion grow by
    // about 780 MiB; with it, by less than one shot.
    const grown = (gpuAllocated(s) - gpu) / 2 ** 20;
    assert.ok(grown < 26, `gpu_allocated grew by ${grown.toFixed(1)} MiB over 30 shots`);
    assert.equal(liveObjects(gl), objects, "live GL objects after 30 shots");
    assert.equal(gl.getError(), gl.NO_ERROR);
  } finally {
    s.abort();
  }
});

void test("objects the scene dropped but GL still holds keep drawing after gc", async () => {
  const s = configured();
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    // A framebuffer whose colour texture only the framebuffer holds.
    const fb = gl.createFramebuffer();
    ((): void => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 8, 8);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    })();
    // A vertex array whose vertex and index buffers only the vertex array holds.
    const vao = gl.createVertexArray();
    ((): void => {
      gl.bindVertexArray(vao);
      const vb = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      const ib = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2]), gl.STATIC_DRAW);
      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    })();
    // A program whose shaders only it holds, in use with no handle of the scene; a texture only unit 1 holds;
    // a refused bind (a cube map on TEXTURE_2D, INVALID_OPERATION) keeps the green texture bound.
    ((): void => {
      const p = program(gl, FS_TEX);
      gl.bindAttribLocation(p, 0, "p");
      gl.linkProgram(p);
      gl.useProgram(p);
      gl.uniform1i(gl.getUniformLocation(p, "u_tex"), 1);
      gl.activeTexture(gl.TEXTURE1);
      texture(gl, [0, 255, 0, 255]);
      const cube = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, cube);
      gl.bindTexture(gl.TEXTURE_CUBE_MAP, null);
      gl.bindTexture(gl.TEXTURE_2D, cube);
      assert.equal(gl.getError(), gl.INVALID_OPERATION);
      gl.activeTexture(gl.TEXTURE0);
    })();
    await settle();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    assert.equal(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    assert.ok(gl.getFramebufferAttachmentParameter(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME));
    gl.viewport(0, 0, 8, 8);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindVertexArray(vao);
    gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0);
    assert.deepEqual(pixel(gl), [0, 255, 0, 255]);
    // The program's shaders were kept: it links again.
    const current = gl.getParameter(gl.CURRENT_PROGRAM) as Program;
    gl.linkProgram(current);
    assert.equal(gl.getProgramParameter(current, gl.LINK_STATUS), true);
    assert.equal(gl.getError(), gl.NO_ERROR);

    // The other binding points and containers, each holding an object the scene dropped: a sampler unit, an
    // indexed uniform buffer, the read framebuffer, a query in flight, the pack and unpack buffers, a transform
    // feedback's indexed buffer, and a paused transform feedback that is no longer bound.
    gl.useProgram(null);
    const deletes = gl._glDeletes();
    let pausedTf = new WeakRef<object>({});
    ((): void => {
      gl.bindSampler(2, gl.createSampler());
      const u = gl.createBuffer();
      gl.bindBuffer(gl.UNIFORM_BUFFER, u);
      gl.bufferData(gl.UNIFORM_BUFFER, 64, gl.STATIC_DRAW);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, 1, u);
      gl.bindBuffer(gl.UNIFORM_BUFFER, null);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, gl.createFramebuffer());
      gl.beginQuery(gl.ANY_SAMPLES_PASSED, gl.createQuery() as never);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, gl.createBuffer());
      gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, gl.createBuffer());
      const p = gl.createProgram();
      assert.ok(p);
      gl.attachShader(p, shader(gl, gl.VERTEX_SHADER, "#version 300 es\nout float v; void main() { v = 1.0; gl_Position = vec4(0); }"));
      gl.attachShader(p, shader(gl, gl.FRAGMENT_SHADER, FS_COLOR));
      gl.transformFeedbackVaryings(p, ["v"], gl.SEPARATE_ATTRIBS);
      gl.linkProgram(p);
      gl.useProgram(p);
      const tf = gl.createTransformFeedback();
      assert.ok(tf);
      pausedTf = new WeakRef(tf);
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
      const b = gl.createBuffer();
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, b);
      gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, 64, gl.STATIC_DRAW);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, b);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, null);
      gl.beginTransformFeedback(gl.POINTS);
      gl.pauseTransformFeedback();
      gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    })();
    await settle();
    assert.equal(gl._glDeletes(), deletes, "nothing GL holds was deleted");
    gl.activeTexture(gl.TEXTURE2);
    assert.ok(gl.getParameter(gl.SAMPLER_BINDING), "sampler unit 2");
    gl.activeTexture(gl.TEXTURE0);
    assert.ok(gl.getIndexedParameter(gl.UNIFORM_BUFFER_BINDING, 1), "uniform buffer 1");
    assert.ok(gl.getParameter(gl.READ_FRAMEBUFFER_BINDING), "read framebuffer");
    assert.ok(gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY), "query in flight");
    assert.ok(gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING), "pack buffer");
    assert.ok(gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING), "unpack buffer");
    gl.endQuery(gl.ANY_SAMPLES_PASSED);
    // The paused transform feedback is still GL's (the test's WeakRef does not hold it): it cannot be deleted while
    // active, bound or not (WebGL 2.0 §3.7.15), and it resumes and ends with its buffer.
    const tf = pausedTf.deref() as Parameters<Gl["bindTransformFeedback"]>[1] | undefined;
    assert.ok(tf, "the paused transform feedback");
    gl.deleteTransformFeedback(tf);
    assert.equal(gl.getError(), gl.INVALID_OPERATION);
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
    assert.ok(gl.getIndexedParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING, 0), "its buffer");
    gl.resumeTransformFeedback();
    gl.endTransformFeedback();
    gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, null);
    assert.equal(gl.getError(), gl.NO_ERROR);
    // A program deleted in use keeps its shaders until another replaces it; then they go.
    gl.useProgram(null);
    await settle();
    const kept = gl._glDeletes();
    ((): void => {
      gl.useProgram(program(gl, FS_COLOR));
      gl.deleteProgram(gl.getParameter(gl.CURRENT_PROGRAM) as Program);
    })();
    await settle();
    assert.equal(gl._glDeletes(), kept + 1, "the program's own delete*; its shaders are kept while it is in use");
    gl.useProgram(null);
    await settle();
    assert.equal(gl._glDeletes(), kept + 3, "replaced: its two shaders go");
    assert.equal(gl.getError(), gl.NO_ERROR);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  } finally {
    s.abort();
  }
});

void test("a held object goes once its last hold goes: unbound, detached, or its container collected", async () => {
  const s = configured();
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    await settle();
    const base = liveObjects(gl);
    const fb = gl.createFramebuffer();
    const vao = gl.createVertexArray();
    ((): void => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture(gl, [1, 2, 3, 4]), 0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
      gl.bindVertexArray(null);
      gl.bindTexture(gl.TEXTURE_2D, texture(gl, [5, 6, 7, 8]));
    })();
    await settle();
    assert.equal(liveObjects(gl), base + 5, "framebuffer, vertex array, and the three objects they and unit 0 hold");
    gl.bindTexture(gl.TEXTURE_2D, null);
    await settle();
    assert.equal(liveObjects(gl), base + 4, "unbound from unit 0: collected");
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    await settle();
    assert.equal(liveObjects(gl), base + 3, "detached: collected");
    // The vertex array dropped by the scene goes, and the index buffer it held with it.
    ((): void => {
      gl.bindVertexArray(gl.createVertexArray());
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
      gl.bindVertexArray(null);
    })();
    await settle();
    assert.equal(liveObjects(gl), base + 3, "an unbound vertex array and its buffer: collected");
    // A uniform location holds its program, the program its shaders; the location's own entry goes with the program.
    let loc: unknown = ((): unknown => gl.getUniformLocation(program(gl, FS_COLOR), "u_color"))();
    await settle();
    assert.equal(liveObjects(gl), base + 7, "a location, its program and the program's two shaders");
    assert.ok(loc);
    loc = null;
    await settle();
    assert.equal(liveObjects(gl), base + 3, "the location dropped: the program and its shaders collected");
    assert.equal(gl.getError(), gl.NO_ERROR);
  } finally {
    s.abort();
  }
});

void test("delete* then collection deletes once; a dropped handle is deleted once", async () => {
  const s = configured();
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    await settle();
    const before = gl._glDeletes();
    const kept = ((): unknown[] => {
      const out: unknown[] = [];
      for (let i = 0; i < 8; i++) {
        const t = gl.createTexture();
        gl.deleteTexture(t);
        gl.deleteTexture(t);
        const b = gl.createBuffer();
        gl.deleteBuffer(b);
        gl.createProgram();
        out.push(gl.createVertexArray());
      }
      return out;
    })();
    assert.equal(gl._glDeletes() - before, 16, "16 explicit deletes, the repeated ones doing nothing");
    await settle();
    assert.equal(gl._glDeletes() - before, 24, "then the 8 programs dropped without delete*, and nothing deleted again");
    assert.equal(kept.length, 8);
    assert.equal(gl.getError(), gl.NO_ERROR);
  } finally {
    s.abort();
  }
});

void test("a handle collected after its session ended does nothing (the context is gone)", async () => {
  const s = configured();
  const gl = new WebGL2RenderingContext(s.gl());
  ((): void => {
    for (let i = 0; i < 16; i++) gl.createBuffer();
  })();
  s.abort();
  await settle();
  assert.throws(() => gl.createBuffer());
});

void test("GL_OUT_OF_MEMORY is the session's sticky OX_GPU error: GL's state is undefined after it", async () => {
  const s = configured();
  try {
    const binding = s.gl();
    const gl = new WebGL2RenderingContext(binding);
    assert.equal(gl.getError(), gl.NO_ERROR);
    // Injected through the binding's own error queue, where every GL error the binding reads goes.
    assert.throws(() => { binding.synthesizeError(0x0505); }, (e: { code?: string; message?: string }) =>
      e.code === "OX_GPU" && /OUT_OF_MEMORY/.test(String(e.message)));
    assert.throws(() => gl.createBuffer(), (e: { code?: string }) => e.code !== undefined);
    await assert.rejects(s.failed(), (e: { code?: string }) => e.code === "OX_GPU");
  } finally {
    s.abort();
  }
});

void test("--gl-trace writes a collect line per deletion by collection, not for a handle deleted before", async () => {
  const file = join(dir, "collect.trace");
  const s = configured(file);
  try {
    const gl = new WebGL2RenderingContext(s.gl());
    ((): void => {
      gl.createBuffer();
      gl.deleteTexture(gl.createTexture());
    })();
    await settle();
  } finally {
    s.abort();
  }
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.deepEqual(lines.filter((l) => l.startsWith("collect(")), ["collect(WebGLBuffer#1)"]);
});
