// The uploads into sRGB textures: a
// `texImage2D`/`texSubImage2D`/`texSubImage3D` into `SRGB8_ALPHA8` or `SRGB8` stores the source's bytes as they are,
// as GL defines for every format (GLES 3.0 §3.8.3: the colour encoding applies when a texture is sampled, not when it is
// specified). The oracle is the same call into the linear twin (`RGBA8`, `RGB8`), whose bytes the other upload tests
// pin: for every source form (views, the unpack buffer, canvases, `ImageData`, `BareImage`s), flips, premultiplying,
// sub-rectangles, mip levels and array layers, the sRGB texture's stored bytes (read through a framebuffer, which reads
// an sRGB attachment without conversion, GLES 3.0 §4.3.2) equal the twin's, and its sampled values equal those of the
// same bytes uploaded by `texImage2D`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { RenderSession } from "../native/index.js";
import { installImages, loadImage } from "../src/node/images.ts";
import { skiaCanvas } from "../src/node/skia.ts";
import { WebGL2RenderingContext } from "../src/node/webgl/context.ts";

const here = dirname(fileURLToPath(import.meta.url));
const testdata = join(here, "../../../crates/oxtrope-assets/testdata");
const dir = mkdtempSync(join(tmpdir(), "ox-webgl-srgb-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const withGl = async (fn: (gl: WebGL2RenderingContext) => Promise<void> | void): Promise<void> => {
  const s = RenderSession.create({
    mode: "Still", public_dir: testdata, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
    shader_cache_dir: join(dir, "shaders"),
  });
  s.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  installImages(s);
  try {
    await fn(new WebGL2RenderingContext(s.gl()));
  } finally {
    s.abort();
  }
};

type Gl = WebGL2RenderingContext;
type Tex = NonNullable<ReturnType<Gl["createTexture"]>>;

const errors = (gl: Gl): number[] => {
  const out: number[] = [];
  for (let e = gl.getError(); e !== gl.NO_ERROR; e = gl.getError()) out.push(e);
  return out;
};

/** The client format and channel count of each internal format the tests upload into. */
const FORMATS = (gl: Gl): Map<number, readonly [format: number, channels: number, srgb: boolean]> => new Map([
  [gl.SRGB8_ALPHA8, [gl.RGBA, 4, true]], [gl.RGBA8, [gl.RGBA, 4, false]],
  [gl.SRGB8, [gl.RGB, 3, true]], [gl.RGB8, [gl.RGB, 3, false]],
] as const);

/** Reads the stored bytes of a level (and a layer, for a `TEXTURE_2D_ARRAY`): RGBA8 rows bottom-up as GL stores them.
 * A colour-renderable format (`RGBA8`, `SRGB8_ALPHA8`) is read through a framebuffer, which reads an sRGB attachment
 * without conversion (GLES 3.0 §4.3.2). `RGB8` and `SRGB8` are not colour-renderable: they are read through a sampler
 * (`texelFetch` into an `RGBA32F` target, nothing rounded), the linear values times 255, the sRGB ones looked up in the
 * decoded values of the 256 bytes, sampled the same way from an `SRGB8_ALPHA8` texture whose bytes the framebuffer
 * read confirms. */
type Stored = (tex: Tex, internal: number, target: number, w: number, h: number, level?: number, layer?: number) => number[];
const reader = (gl: Gl): Stored => {
  const formats = FORMATS(gl);
  const framebuffer = (tex: Tex, w: number, h: number, level: number, layer: number): number[] => {
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    if (layer < 0) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, level);
    else gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, level, layer);
    assert.equal(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    const px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    return [...px];
  };
  assert.ok(gl.getExtension("EXT_color_buffer_float"));
  const shader = (type: number, text: string): NonNullable<ReturnType<Gl["createShader"]>> => {
    const sh = gl.createShader(type);
    assert.ok(sh);
    gl.shaderSource(sh, text);
    gl.compileShader(sh);
    assert.ok(gl.getShaderParameter(sh, gl.COMPILE_STATUS), gl.getShaderInfoLog(sh) ?? "");
    return sh;
  };
  const vertex = shader(gl.VERTEX_SHADER, "#version 300 es\nvoid main() { vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0; gl_Position = vec4(p, 0.0, 1.0); }");
  const program = (sampler: string, fetch: string): NonNullable<ReturnType<Gl["createProgram"]>> => {
    const p = gl.createProgram();
    assert.ok(p);
    gl.attachShader(p, vertex);
    gl.attachShader(p, shader(gl.FRAGMENT_SHADER, `#version 300 es\nprecision highp float; uniform highp ${sampler} t; uniform int layer; out vec4 o; void main() { ivec2 c = ivec2(gl_FragCoord.xy); o = ${fetch}; }`));
    gl.linkProgram(p);
    assert.ok(gl.getProgramParameter(p, gl.LINK_STATUS), gl.getProgramInfoLog(p) ?? "");
    return p;
  };
  const programs = new Map<number, ReturnType<typeof program>>([
    [gl.TEXTURE_2D, program("sampler2D", "texelFetch(t, c, 0)")],
    [gl.TEXTURE_2D_ARRAY, program("sampler2DArray", "texelFetch(t, ivec3(c, layer), 0)")],
  ]);
  /** The values `texelFetch` gives for each texel of the level, in RGBA32F. */
  const sampled = (tex: Tex, target: number, w: number, h: number, level: number, layer: number): Float32Array => {
    const out = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, out);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, out, 0);
    assert.equal(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(target, tex);
    // The level alone, complete whatever else the texture holds (texelFetch counts from the base level).
    gl.texParameteri(target, gl.TEXTURE_BASE_LEVEL, level);
    gl.texParameteri(target, gl.TEXTURE_MAX_LEVEL, level);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    const p = programs.get(target);
    assert.ok(p);
    gl.useProgram(p);
    gl.uniform1i(gl.getUniformLocation(p, "layer"), Math.max(0, layer));
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    const px = new Float32Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(out);
    gl.useProgram(null);
    return px;
  };
  // The decoded value of each sRGB byte: a 256×1 SRGB8_ALPHA8 texture of the bytes 0–255 in every channel.
  const table = gl.createTexture();
  assert.ok(table);
  gl.bindTexture(gl.TEXTURE_2D, table);
  const bytes = Uint8Array.from({ length: 256 * 4 }, (_, i) => i >> 2);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  assert.deepEqual(framebuffer(table, 256, 1, 0, -1), [...bytes]);
  const decoded = sampled(table, gl.TEXTURE_2D, 256, 1, 0, -1);
  const byteOf = new Map<number, number>();
  for (let b = 0; b < 256; b++) byteOf.set(decoded[b * 4] ?? -1, b);
  assert.equal(byteOf.size, 256, "the 256 sRGB bytes decode to 256 values");
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.deleteTexture(table);
  return (tex, internal, target, w, h, level = 0, layer = -1) => {
    const f = formats.get(internal);
    assert.ok(f);
    const [, n, srgb] = f;
    if (n === 4) return framebuffer(tex, w, h, level, layer);
    const px = sampled(tex, target, w, h, level, layer);
    return [...px].map((v, i) => {
      if (i % 4 === 3 || !srgb) return Math.round(v * 255);
      const b = byteOf.get(v);
      assert.ok(b !== undefined, `an sRGB value ${String(v)} that no byte decodes to`);
      return b;
    });
  };
};

/** The linear twin of each sRGB format and the client format both take. */
const PAIRS = (gl: Gl): (readonly [srgb: number, linear: number, format: number, channels: number, name: string])[] => [
  [gl.SRGB8_ALPHA8, gl.RGBA8, gl.RGBA, 4, "SRGB8_ALPHA8"],
  [gl.SRGB8, gl.RGB8, gl.RGB, 3, "SRGB8"],
];

/** Runs `upload` into a new texture of `internal` (bound at `target`, nearest filtering) and returns `read` of it. */
const into = (gl: Gl, target: number, internal: number, upload: (internal: number) => void, read: (t: Tex, internal: number) => number[]): number[] => {
  const t = gl.createTexture();
  assert.ok(t);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(target, t);
  gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  upload(internal);
  const out = read(t, internal);
  gl.bindTexture(target, null);
  gl.deleteTexture(t);
  return out;
};

/** A deterministic byte pattern with every value 0–255 in every channel. */
const pattern = (n: number, seed: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => (i * 37 + seed * 101 + (i >> 8)) & 255);

void test("sRGB destinations: every upload form from views and the unpack buffer stores the bytes the linear twin stores", async () => {
  await withGl((gl) => {
    const [w, h] = [37, 23];
    const stored = reader(gl);
    for (const [srgb, linear, format, n, name] of PAIRS(gl)) {
      /** Asserts the upload into `srgb` stores what it stores into `linear`, and that the twin is not empty. */
      const same = (what: string, target: number, upload: (internal: number) => void, read: (t: Tex, internal: number) => number[]): void => {
        const want = into(gl, target, linear, upload, read);
        const got = into(gl, target, srgb, upload, read);
        assert.deepEqual(errors(gl), [], `${name}, ${what}`);
        assert.ok(want.some((v) => v !== 0 && v !== 255), `${name}, ${what}: the twin holds the pattern`);
        assert.deepEqual(got, want, `${name}, ${what}`);
      };
      const level0 = (t: Tex, i: number): number[] => stored(t, i, gl.TEXTURE_2D, w, h);
      for (const align of [1, 4]) {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, align);
        const rowBytes = Math.ceil((w * n) / align) * align;
        const src = pattern(rowBytes * h, n + align);
        for (const flip of [false, true]) {
          for (const premultiply of [false, true]) {
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
            const what = `align ${String(align)} flip ${String(flip)} premultiply ${String(premultiply)}`;
            same(`texImage2D, ${what}`, gl.TEXTURE_2D, (i) => { gl.texImage2D(gl.TEXTURE_2D, 0, i, w, h, 0, format, gl.UNSIGNED_BYTE, src); }, level0);
            same(`texStorage2D + texSubImage2D, ${what}`, gl.TEXTURE_2D, (i) => {
              gl.texStorage2D(gl.TEXTURE_2D, 1, i, w, h);
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, format, gl.UNSIGNED_BYTE, src);
            }, level0);
            // A sub-rectangle of the source (UNPACK_ROW_LENGTH, UNPACK_SKIP_*) into a sub-rectangle of the level, over
            // a first upload; srcOffset into the view.
            same(`sub-rectangle, ${what}`, gl.TEXTURE_2D, (i) => {
              gl.texStorage2D(gl.TEXTURE_2D, 1, i, w, h);
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, format, gl.UNSIGNED_BYTE, src);
              gl.pixelStorei(gl.UNPACK_ROW_LENGTH, w);
              gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 5);
              gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 3);
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 7, 4, 20, 11, format, gl.UNSIGNED_BYTE, pattern(rowBytes * h + 8, 9), 8);
              gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
              gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
              gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
            }, level0);
          }
        }
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        // Mip levels: level 1 and 2 of a 3-level storage, by texSubImage2D and by texImage2D of a mutable texture.
        for (const level of [1, 2]) {
          const [lw, lh] = [Math.max(1, w >> level), Math.max(1, h >> level)];
          same(`texSubImage2D level ${String(level)}, align ${String(align)}`, gl.TEXTURE_2D, (i) => {
            gl.texStorage2D(gl.TEXTURE_2D, 3, i, w, h);
            gl.texSubImage2D(gl.TEXTURE_2D, level, 0, 0, lw, lh, format, gl.UNSIGNED_BYTE, src);
          }, (t, i) => stored(t, i, gl.TEXTURE_2D, lw, lh, level));
          same(`texImage2D level ${String(level)}, align ${String(align)}`, gl.TEXTURE_2D, (i) => {
            // The level alone (a framebuffer attaches a level of a mutable texture only if it is complete from it).
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, level);
            gl.texImage2D(gl.TEXTURE_2D, level, i, lw, lh, 0, format, gl.UNSIGNED_BYTE, src);
          }, (t, i) => stored(t, i, gl.TEXTURE_2D, lw, lh, level));
        }
        // A layer of a 2D array, by texSubImage3D and texImage3D.
        same(`texStorage3D + texSubImage3D layer 1, align ${String(align)}`, gl.TEXTURE_2D_ARRAY, (i) => {
          gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, i, w, h, 3);
          gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 1, w, h, 2, format, gl.UNSIGNED_BYTE, pattern(rowBytes * h * 2, 4));
        }, (t, i) => [...stored(t, i, gl.TEXTURE_2D_ARRAY, w, h, 0, 1), ...stored(t, i, gl.TEXTURE_2D_ARRAY, w, h, 0, 2)]);
        same(`texImage3D, align ${String(align)}`, gl.TEXTURE_2D_ARRAY, (i) => {
          gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, i, w, h, 2, 0, format, gl.UNSIGNED_BYTE, pattern(rowBytes * h * 2, 5));
        }, (t, i) => [...stored(t, i, gl.TEXTURE_2D_ARRAY, w, h, 0, 0), ...stored(t, i, gl.TEXTURE_2D_ARRAY, w, h, 0, 1)]);
        // The PIXEL_UNPACK_BUFFER: texImage2D, texSubImage2D (whole and a sub-rectangle at an offset), texSubImage3D.
        const pbo = gl.createBuffer();
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pbo);
        gl.bufferData(gl.PIXEL_UNPACK_BUFFER, pattern(rowBytes * h * 2 + 64, 6 + align), gl.STATIC_DRAW);
        same(`unpack buffer texImage2D, align ${String(align)}`, gl.TEXTURE_2D, (i) => { gl.texImage2D(gl.TEXTURE_2D, 0, i, w, h, 0, format, gl.UNSIGNED_BYTE, 0); }, level0);
        same(`unpack buffer texSubImage2D, align ${String(align)}`, gl.TEXTURE_2D, (i) => {
          gl.texStorage2D(gl.TEXTURE_2D, 1, i, w, h);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, format, gl.UNSIGNED_BYTE, 0);
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, w);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 3, 2, 17, 9, format, gl.UNSIGNED_BYTE, 64);
          gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
        }, level0);
        same(`unpack buffer texSubImage2D level 1, align ${String(align)}`, gl.TEXTURE_2D, (i) => {
          gl.texStorage2D(gl.TEXTURE_2D, 2, i, w, h);
          gl.texSubImage2D(gl.TEXTURE_2D, 1, 0, 0, w >> 1, h >> 1, format, gl.UNSIGNED_BYTE, 0);
        }, (t, i) => stored(t, i, gl.TEXTURE_2D, w >> 1, h >> 1, 1));
        same(`unpack buffer texSubImage3D, align ${String(align)}`, gl.TEXTURE_2D_ARRAY, (i) => {
          gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, i, w, h, 2);
          gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, w, h, 2, format, gl.UNSIGNED_BYTE, 0);
        }, (t, i) => [...stored(t, i, gl.TEXTURE_2D_ARRAY, w, h, 0, 0), ...stored(t, i, gl.TEXTURE_2D_ARRAY, w, h, 0, 1)]);
        // Offsets that are not a multiple of the pixel size (ANGLE's unpack-buffer path checks the offset's alignment).
        for (const offset of [1, 2]) {
          same(`unpack buffer texSubImage2D at offset ${String(offset)}, align ${String(align)}`, gl.TEXTURE_2D, (i) => {
            gl.texStorage2D(gl.TEXTURE_2D, 1, i, w, h);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, format, gl.UNSIGNED_BYTE, offset);
          }, level0);
        }
        gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
        gl.deleteBuffer(pbo);
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    }
  });
});

void test("sRGB destinations: texSubImage2D into a cube face and texSubImage3D into a TEXTURE_3D store the bytes the RGBA8 twin stores", async () => {
  await withGl((gl) => {
    const [w, d] = [19, 3];
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    /** The stored bytes of a face of a cube level, or of a slice of a 3D level, through a framebuffer. */
    const read = (tex: Tex, face: number, slice: number): number[] => {
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      if (slice < 0) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, face, tex, 0);
      else gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, slice);
      assert.equal(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
      const px = new Uint8Array(w * w * 4);
      gl.readPixels(0, 0, w, w, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fb);
      return [...px];
    };
    const same = (what: string, target: number, upload: (internal: number) => void, get: (t: Tex) => number[]): void => {
      const want = into(gl, target, gl.RGBA8, upload, get);
      const got = into(gl, target, gl.SRGB8_ALPHA8, upload, get);
      assert.deepEqual(errors(gl), [], what);
      assert.ok(want.some((v) => v !== 0 && v !== 255), `${what}: the twin holds the pattern`);
      assert.deepEqual(got, want, what);
    };
    const face = gl.TEXTURE_CUBE_MAP_NEGATIVE_Y;
    same("cube face", gl.TEXTURE_CUBE_MAP, (i) => {
      gl.texStorage2D(gl.TEXTURE_CUBE_MAP, 1, i, w, w);
      gl.texSubImage2D(face, 0, 0, 0, w, w, gl.RGBA, gl.UNSIGNED_BYTE, pattern(w * w * 4, 21));
      gl.texSubImage2D(face, 0, 2, 3, 7, 5, gl.RGBA, gl.UNSIGNED_BYTE, pattern(7 * 5 * 4, 22));
    }, (t) => read(t, face, -1));
    same("TEXTURE_3D", gl.TEXTURE_3D, (i) => {
      gl.texStorage3D(gl.TEXTURE_3D, 1, i, w, w, d);
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, w, w, d, gl.RGBA, gl.UNSIGNED_BYTE, pattern(w * w * d * 4, 23));
      gl.texSubImage3D(gl.TEXTURE_3D, 0, 1, 2, 1, 9, 4, 2, gl.RGBA, gl.UNSIGNED_BYTE, pattern(9 * 4 * 2 * 4, 24));
    }, (t) => [0, 1, 2].flatMap((z) => read(t, 0, z)));
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  });
});

void test("sRGB destinations: canvases, ImageData and BareImages store the bytes the linear twin stores, flipped, premultiplied and in part", async () => {
  const { Canvas } = skiaCanvas();
  const [w, h] = [41, 27];
  const canvas = new Canvas(w, h, { gpu: false });
  const ctx = canvas.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "rgba(255, 30, 0, 0.15)");
  g.addColorStop(1, "rgba(20, 90, 250, 0.9)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "rgba(240, 240, 10, 0.6)";
  ctx.beginPath();
  ctx.arc(20, 13, 10, 0, 2 * Math.PI);
  ctx.fill();
  ctx.clearRect(0, 0, 5, 4);
  const imageData = ctx.getImageData(0, 0, w, h);
  await withGl(async (gl) => {
    const stored = reader(gl);
    const image = await loadImage("asset://orient/orient-1.png");
    for (const [srgb, linear, format, , name] of PAIRS(gl)) {
      const same = (what: string, upload: (internal: number) => void, read: (t: Tex, internal: number) => number[]): void => {
        const want = into(gl, gl.TEXTURE_2D, linear, upload, read);
        const got = into(gl, gl.TEXTURE_2D, srgb, upload, read);
        assert.deepEqual(errors(gl), [], `${name}, ${what}`);
        assert.ok(want.some((v) => v !== 0 && v !== 255), `${name}, ${what}: the twin holds the source`);
        assert.deepEqual(got, want, `${name}, ${what}`);
      };
      const sources = [["canvas", canvas, w, h], ["ImageData", imageData, w, h], ["BareImage", image, 24, 16]] as const;
      for (const [kind, source, sw, sh] of sources) {
        for (const flip of [false, true]) {
          for (const premultiply of [false, true]) {
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
            const what = `${kind} flip ${String(flip)} premultiply ${String(premultiply)}`;
            same(`texImage2D, ${what}`, (i) => { gl.texImage2D(gl.TEXTURE_2D, 0, i, format, gl.UNSIGNED_BYTE, source); }, (t, i) => stored(t, i, gl.TEXTURE_2D, sw, sh));
            same(`texStorage2D + texSubImage2D, ${what}`, (i) => {
              gl.texStorage2D(gl.TEXTURE_2D, 1, i, sw, sh);
              gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, format, gl.UNSIGNED_BYTE, source);
            }, (t, i) => stored(t, i, gl.TEXTURE_2D, sw, sh));
            // A region of the source (UNPACK_SKIP_*) into level 1 of a mipmapped storage, at an offset.
            same(`region into level 1, ${what}`, (i) => {
              gl.texStorage2D(gl.TEXTURE_2D, 2, i, sw, sh);
              gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 3);
              gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 2);
              gl.texSubImage2D(gl.TEXTURE_2D, 1, 1, 1, (sw >> 1) - 1, (sh >> 1) - 1, format, gl.UNSIGNED_BYTE, source);
              gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
              gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
            }, (t, i) => stored(t, i, gl.TEXTURE_2D, sw >> 1, sh >> 1, 1));
          }
        }
      }
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }
  });
});

void test("sRGB destinations: an SRGB8_ALPHA8 texture filled by texSubImage2D samples as the same bytes given to texImage2D", async () => {
  await withGl((gl) => {
    const [w, h] = [64, 32];
    const src = pattern(w * h * 4, 11);
    const shader = (type: number, text: string): NonNullable<ReturnType<Gl["createShader"]>> => {
      const s = gl.createShader(type);
      assert.ok(s);
      gl.shaderSource(s, text);
      gl.compileShader(s);
      assert.ok(gl.getShaderParameter(s, gl.COMPILE_STATUS), gl.getShaderInfoLog(s) ?? "");
      return s;
    };
    const program = gl.createProgram();
    assert.ok(program);
    gl.attachShader(program, shader(gl.VERTEX_SHADER, "#version 300 es\nvoid main() { vec2 p = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0; gl_Position = vec4(p, 0.0, 1.0); }"));
    // texelFetch: the decoded value of each texel, no filtering; written to an RGBA32F target, so nothing is rounded.
    gl.attachShader(program, shader(gl.FRAGMENT_SHADER, "#version 300 es\nprecision highp float; uniform highp sampler2D t; out vec4 o; void main() { o = texelFetch(t, ivec2(gl_FragCoord.xy), 0); }"));
    gl.linkProgram(program);
    assert.ok(gl.getProgramParameter(program, gl.LINK_STATUS), gl.getProgramInfoLog(program) ?? "");
    assert.ok(gl.getExtension("EXT_color_buffer_float"));
    const target = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, target);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, w, h);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target, 0);
    assert.equal(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
    gl.viewport(0, 0, w, h);
    gl.useProgram(program);
    const sampled = (upload: () => void): number[] => {
      const t = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      upload();
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      const px = new Float32Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, px);
      gl.deleteTexture(t);
      return [...px];
    };
    const byTexImage = sampled(() => { gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, src); });
    const bySubImage = sampled(() => {
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.SRGB8_ALPHA8, w, h);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, src);
    });
    assert.deepEqual(errors(gl), []);
    // Decoded, not the stored bytes: the colour by the sRGB curve (GLES 3.0 §3.8.16, within the 8-bit table's error),
    // alpha as stored.
    const decode = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    for (let i = 0; i < 64; i += 4) {
      for (let c = 0; c < 3; c++) assert.ok(Math.abs((byTexImage[i + c] ?? 0) - decode((src[i + c] ?? 0) / 255)) < 2e-3, `texel ${String(i / 4)}: ${String(byTexImage.slice(i, i + 4))} ${String(src.slice(i, i + 4))}`);
      assert.ok(Math.abs((byTexImage[i + 3] ?? 0) - (src[i + 3] ?? 0) / 255) < 1e-6);
    }
    assert.deepEqual(bySubImage, byTexImage);
  });
});
