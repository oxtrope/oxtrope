// Child process for webgl.test.ts. Mode in argv[2]:
// - "tampered": the addon and the ANGLE dylibs copied to a directory of their own, with one byte of libEGL changed;
//   `gl()` must refuse with OX_GPU before loading it. Prints `<code> <message>`, exits with `exitCodeOf`.
// - "panic": the addon built with the `test-panic` feature (into `target/test-panic`, as panic-cause.test.ts does),
//   copied next to the dylibs; a panicking WebGL call is OX_INTERNAL and the next call is refused.
// - "draw": a draw and a readPixels through the native addon (run with OBJC_DEBUG_MISSING_POOLS=YES by the test).
// - "icc" <testdata>: texImage2D of orient/icc-other.png, icc-lut.png, icc-broken.png and icc-srgb.png under both
//   UNPACK_COLORSPACE_CONVERSION_WEBGL values; prints `<file> <setting> <first texel>` per upload, the ICC
//   warnings go to stderr.
// - "newbuffer" <frames> <first> <per frame>: a `Still` render of `frames` stage frames that draws from one vertex
//   buffer and then updates it with `bufferSubData` while the draw is in flight, `first` times in frame 0 and
//   `per frame` times in each later frame: ANGLE's Metal backend then moves the buffer to a new `MTLBuffer` and
//   autoreleases a label string outside its own pools (`BufferMtl::putDataInNewBufferAndStartUsingNewBuffer`; run with
//   OBJC_PRINT_POOL_HIGHWATER=YES by the test). Prints `rendered <frames>`. With a sixth
//   argument "mp4", a `Video` session of a 64 × 64 MP4 (the 8 × 8 stage in its corner) instead: the sink's threads too.
// - "late-delete": `delete*` and the context's own collection after the last frame, in `Finishing` and `Done`, from a
//   scene's `FinalizationRegistry` and called directly, do nothing; other binding calls there are OX_USAGE; then a
//   session dropped with its frame pool open and an aborted one, before a session that
//   renders. Prints one line per check, `finished <frames>` and `next finished <frames>`.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { RenderSession, SessionConfig } from "../../native/index.js";
import { exitCodeOf } from "../../src/core/errors.ts";
import { installImages, loadImage } from "../../src/node/images.ts";
import { WebGL2RenderingContext } from "../../src/node/webgl/context.ts";
import { SHOT, sessionConfig, stageLayer, stillSession } from "./stage-scenes.ts";

const native = new URL("../../native/", import.meta.url).pathname;
const repo = new URL("../../../../", import.meta.url).pathname;
const say = (line: string): void => {
  process.stdout.write(line + "\n");
};
const fail = (err: unknown): string => {
  const { code, message } = err as { code?: unknown; message?: unknown };
  return `${String(code)} ${String(message)}`;
};

interface Addon {
  RenderSession: { create(config: SessionConfig): RenderSession };
}

/** Loads the addon at `file` after copying it and the ANGLE dylibs into a fresh directory. */
const loadCopy = (file: string, tamper: boolean): { addon: Addon; dir: string } => {
  const dir = mkdtempSync(join(tmpdir(), "ox-webgl-child-"));
  copyFileSync(file, join(dir, "oxtrope.node"));
  for (const lib of ["libEGL.dylib", "libGLESv2.dylib"]) copyFileSync(join(native, lib), join(dir, lib));
  if (tamper) {
    const egl = readFileSync(join(dir, "libEGL.dylib"));
    egl[egl.length - 1] = (egl[egl.length - 1] ?? 0) ^ 0xff;
    writeFileSync(join(dir, "libEGL.dylib"), egl);
  }
  const module = { exports: {} };
  process.dlopen(module, join(dir, "oxtrope.node"));
  return { addon: module.exports as Addon, dir };
};

const configured = (addon: Addon, dir: string): RenderSession => {
  const s = addon.RenderSession.create({
    mode: "Still", public_dir: dir, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
    shader_cache_dir: join(dir, "shaders"),
  });
  s.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  return s;
};

/** A `Video` session of a 64 × 64 MP4 of `frames` frames (the `encode` thread, VideoToolbox and the muxer thread). */
const videoSession = async (dir: string, frames: number): Promise<RenderSession> => {
  const { RenderSession: Session } = await import("../../native/index.js");
  const s = Session.create({ ...sessionConfig(dir), mode: "Video" });
  s.configure(
    { width: 64, height: 64, fps: 30, total_frames: frames },
    { path: join(dir, "out.mp4"), kind: "Mp4", encode_preset: "Final", transparent: false, scale: 1 },
  );
  return s;
};

/** A linked program that draws attribute 0 in magenta. */
const linked = (gl: WebGL2RenderingContext): WebGLProgram => {
  const p = gl.createProgram();
  if (p === null) throw new Error("create failed");
  for (const [type, src] of [
    [gl.VERTEX_SHADER, "#version 300 es\nin vec2 p; void main() { gl_Position = vec4(p, 0, 1); }"],
    [gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float; out vec4 o; void main() { o = vec4(1, 0, 1, 1); }"],
  ] as const) {
    const sh = gl.createShader(type);
    if (sh === null) throw new Error("create failed");
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    gl.attachShader(p, sh);
  }
  gl.bindAttribLocation(p, 0, "p");
  gl.linkProgram(p);
  return p;
};
type WebGLProgram = NonNullable<ReturnType<WebGL2RenderingContext["createProgram"]>>;

const mode = process.argv[2];
if (mode === "tampered") {
  const { addon, dir } = loadCopy(join(native, "oxtrope.darwin-arm64.node"), true);
  const s = configured(addon, dir);
  try {
    s.gl();
    say("no error");
  } catch (err) {
    say(fail(err));
    process.exitCode = exitCodeOf(err);
  }
  s.abort();
  rmSync(dir, { recursive: true, force: true });
} else if (mode === "panic") {
  const target = join(repo, "target/test-panic");
  execFileSync("cargo", ["build", "--locked", "-p", "oxtrope-node", "--features", "test-panic", "--target-dir", target], {
    cwd: repo,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const { addon, dir } = loadCopy(join(target, "debug/liboxtrope_node.dylib"), false);
  const s = configured(addon, dir);
  const gl = s.gl() as unknown as { testPanic(): void; getError(): number };
  try {
    gl.testPanic();
  } catch (err) {
    say(`thrown ${fail(err)}`);
  }
  try {
    gl.getError();
  } catch (err) {
    say(`after ${fail(err)}`);
  }
  s.abort();
  rmSync(dir, { recursive: true, force: true });
} else if (mode === "draw") {
  const { RenderSession: Session } = await import("../../native/index.js");
  const dir = mkdtempSync(join(tmpdir(), "ox-webgl-child-"));
  const s = configured({ RenderSession: Session }, dir);
  const gl = new WebGL2RenderingContext(s.gl());
  const p = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, "#version 300 es\nin vec4 p; void main() { gl_Position = p; }"],
    [gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float; out vec4 o; void main() { o = vec4(1, 0, 1, 1); }"],
  ] as const) {
    const sh = gl.createShader(type);
    if (sh === null || p === null) throw new Error("create failed");
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    gl.attachShader(p, sh);
  }
  if (p === null) throw new Error("create failed");
  gl.linkProgram(p);
  gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const px = new Uint8Array(4);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  say(`drew ${[...px].join(",")}`);
  s.abort();
  rmSync(dir, { recursive: true, force: true });
} else if (mode === "icc") {
  const { RenderSession: Session } = await import("../../native/index.js");
  const testdata = process.argv[3] ?? "";
  const dir = mkdtempSync(join(tmpdir(), "ox-webgl-child-"));
  const s = Session.create({
    mode: "Still", public_dir: testdata, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
    shader_cache_dir: join(dir, "shaders"),
  });
  s.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  installImages(s);
  const gl = new WebGL2RenderingContext(s.gl());
  // An upload the binding refuses (no texture bound) draws nothing, so it writes no warning.
  const refused = await loadImage("asset://orient/icc-broken.png");
  gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, refused);
  if (gl.getError() !== gl.INVALID_OPERATION) throw new Error("the upload without a texture was not refused");
  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  const fb = gl.createFramebuffer();
  for (const name of ["icc-other.png", "icc-lut.png", "icc-broken.png", "icc-srgb.png"]) {
    const image = await loadImage(`asset://orient/${name}`);
    for (const setting of [gl.NONE, gl.BROWSER_DEFAULT_WEBGL, gl.BROWSER_DEFAULT_WEBGL]) {
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, setting);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
      if (setting === gl.NONE) process.stderr.write(`uploaded ${name} with NONE\n`);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D) as never, 0);
      const px = new Uint8Array(4);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      say(`${name} ${String(setting)} ${[...px].join(",")} ${String(gl.getError())}`);
    }
  }
  s.abort();
  rmSync(dir, { recursive: true, force: true });
} else if (mode === "newbuffer") {
  const [frames, first, perFrame] = [3, 4, 5].map((i) => Number(process.argv[i])) as [number, number, number];
  const dir = mkdtempSync(join(tmpdir(), "ox-webgl-child-"));
  const s = process.argv[6] === "mp4" ? await videoSession(dir, frames) : stillSession(dir, 8, 8, "f-{frame}.png", frames);
  const triangle = new Float32Array([-1, -1, 3, -1, -1, 3]);
  for (let frame = 0; frame < frames; frame++) {
    s.begin_stage({ stage_id: 1, frame_index: frame, width: 8, height: 8, dpr: 1 });
    const gl = new WebGL2RenderingContext(s.gl());
    if (frame === 0) {
      gl.useProgram(linked(gl));
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, triangle, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    }
    // The draw reads the buffer in the open command buffer, so the update (offset and size multiples of 4) goes to a
    // new MTLBuffer (BufferMtl::setSubDataImpl at the pinned revision).
    for (let i = 0; i < (frame === 0 ? first : perFrame); i++) {
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, triangle);
    }
    if (gl.getError() !== gl.NO_ERROR) throw new Error("GL error");
    s.submit_packet(frame, SHOT, [], [stageLayer(8, 8, s.end_stage(1, null))]);
  }
  await s.finish();
  say(`rendered ${String(frames)}`);
  rmSync(dir, { recursive: true, force: true });
} else if (mode === "late-delete") {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const dir = mkdtempSync(join(tmpdir(), "ox-webgl-child-"));
  const s = stillSession(dir, 8, 8, "f.png");
  s.begin_stage({ stage_id: 1, frame_index: 0, width: 8, height: 8, dpr: 1 });
  const binding = s.gl();
  const gl = new WebGL2RenderingContext(binding);
  const buffers = [gl.createBuffer(), gl.createBuffer(), gl.createBuffer()];
  const texture = gl.createTexture();
  const query = gl.createQuery();
  const feedback = gl.createTransformFeedback();
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  const program = linked(gl);
  // A scene's own registry, as three's `dispose()` from one: it deletes a buffer when a holder is collected.
  let deletedByRegistry = 0;
  const registry = new FinalizationRegistry<number>((i) => {
    gl.deleteBuffer(buffers[i] ?? null);
    deletedByRegistry++;
  });
  const holders: ({ i: number } | null)[] = [{ i: 0 }, { i: 1 }];
  holders.forEach((h, i) => { if (h !== null) registry.register(h, i); });
  // A handle the scene drops: the context's own registry collects it.
  gl.createBuffer();
  s.submit_packet(0, SHOT, [], [stageLayer(8, 8, s.end_stage(1, null))]);
  const code = (fn: () => unknown): string => {
    try {
      fn();
      return "ok";
    } catch (err) {
      return String((err as { code?: unknown }).code);
    }
  };
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setImmediate(r));
      gc();
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const deletes = (): string[] => [
    code(() => { gl.deleteBuffer(buffers[2] ?? null); }),
    code(() => { gl.deleteTexture(texture); }),
    code(() => { gl.deleteQuery(query); }),
    code(() => { gl.deleteTransformFeedback(feedback); }),
    code(() => { gl.deleteSync(sync); }),
    code(() => { gl.deleteProgram(program); }),
    code(() => { binding.deleteObject(1, 1); }),
    code(() => { binding.collect(2); }),
  ];
  const others = (): string[] => [
    code(() => gl.getError()),
    code(() => gl.createBuffer()),
    code(() => { gl.bufferData(gl.ARRAY_BUFFER, 4, gl.STATIC_DRAW); }),
    code(() => { gl.drawArrays(gl.TRIANGLES, 0, 3); }),
  ];
  const finished = s.finish();
  // `Finishing` until a later turn of the event loop settles the finish task.
  say(`finishing deletes ${deletes().join(",")}`);
  say(`finishing others ${others().join(",")}`);
  // A holder goes: the registries run in `Finishing` or `Done`.
  holders[0] = null;
  await settle();
  const report = await finished;
  holders[1] = null;
  await settle();
  say(`done deletes ${deletes().join(",")}`);
  say(`done others ${others().join(",")}`);
  // A late `delete*` still converts its argument as the IDL types it.
  try {
    (gl.deleteBuffer as (o: unknown) => void).call(gl, texture);
    say("done wrong type ok");
  } catch (err) {
    say(`done wrong type ${(err as Error).name}`);
  }
  say(`registry deleted ${String(deletedByRegistry)}`);
  say(`finished ${String(report.frames)}`);
  // A session whose frame pool is open, collected without finish or abort, then an aborted
  // one: each pops its pool, and the next session renders.
  (() => {
    new WebGL2RenderingContext(stillSession(dir, 8, 8, "dropped.png").gl()).createBuffer();
  })();
  await settle();
  (() => {
    const aborted = stillSession(dir, 8, 8, "aborted.png");
    const agl = new WebGL2RenderingContext(aborted.gl());
    const abuffer = agl.createBuffer();
    aborted.abort();
    say(`aborted deletes ${code(() => { agl.deleteBuffer(abuffer); })} others ${code(() => agl.getError())}`);
  })();
  const next = stillSession(dir, 8, 8, "next.png");
  next.begin_stage({ stage_id: 1, frame_index: 0, width: 8, height: 8, dpr: 1 });
  const ngl = new WebGL2RenderingContext(next.gl());
  // The aborted session is collected over `next`'s open pool: had `abort` left its pool, its drop would pop `next`'s
  // too, and `next`'s drain at `submit_packet` would pop a freed pool.
  await settle();
  ngl.clearColor(0, 1, 0, 1);
  ngl.clear(ngl.COLOR_BUFFER_BIT);
  next.submit_packet(0, SHOT, [], [stageLayer(8, 8, next.end_stage(1, null))]);
  say(`next finished ${String((await next.finish()).frames)}`);
  rmSync(dir, { recursive: true, force: true });
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
