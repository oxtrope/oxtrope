// The WebGL2 pixel uploads: `texImage2D`,
// `texSubImage2D`, `texImage3D`, `texSubImage3D` from `ArrayBufferView`s, the `PIXEL_UNPACK_BUFFER`, `BareImage`s,
// canvases and `ImageData`s, the WebGL unpack states, the source region of WebGL 2.0 §5.35, the format conversion
// tables, and the `compressedTex*` uploads from the unpack buffer, with
// Oxtrope's own expected values where the specs leave a choice. The CTS pages: webgl-cts-<n>.test.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { RenderSession, type SessionConfig } from "../native/index.js";
import { installImages, loadImage } from "../src/node/images.ts";
import { skiaCanvas } from "../src/node/skia.ts";
import { WebGL2RenderingContext } from "../src/node/webgl/context.ts";

const here = dirname(fileURLToPath(import.meta.url));
const testdata = join(here, "../../../crates/oxtrope-assets/testdata");
const dir = mkdtempSync(join(tmpdir(), "ox-webgl-uploads-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const configured = (extra: Partial<SessionConfig> = {}): RenderSession => {
  const s = RenderSession.create({
    mode: "Still", public_dir: testdata, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
    shader_cache_dir: join(dir, "shaders"), ...extra,
  });
  s.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  return s;
};

const withGl = async (fn: (gl: WebGL2RenderingContext, s: RenderSession) => Promise<void> | void): Promise<void> => {
  const s = configured();
  installImages(s);
  try {
    await fn(new WebGL2RenderingContext(s.gl()), s);
  } finally {
    s.abort();
  }
};

type Gl = WebGL2RenderingContext;

/** A new texture bound at `TEXTURE_2D` with nearest filtering and no mipmaps. */
const texture = (gl: Gl): NonNullable<ReturnType<Gl["createTexture"]>> => {
  const t = gl.createTexture();
  assert.ok(t);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  return t;
};

/** The RGBA8 readback of level 0 of the bound `TEXTURE_2D` (through a framebuffer), rows bottom-up as GL stores them:
 * row 0 is the first row uploaded. */
const read = (gl: Gl, w: number, h: number, type: number = gl.UNSIGNED_BYTE): number[] => {
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  const tex = gl.getParameter(gl.TEXTURE_BINDING_2D) as ReturnType<Gl["createTexture"]>;
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  assert.equal(gl.checkFramebufferStatus(gl.FRAMEBUFFER), gl.FRAMEBUFFER_COMPLETE);
  const px = type === gl.FLOAT ? new Float32Array(w * h * 4) : new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, type, px);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.deleteFramebuffer(fb);
  return [...px];
};

const errors = (gl: Gl): number[] => {
  const out: number[] = [];
  for (let e = gl.getError(); e !== gl.NO_ERROR; e = gl.getError()) out.push(e);
  return out;
};

const thrown = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
};

// --- ArrayBufferView, null and the unpack buffer (WebGL 1.0 §5.14.8, WebGL 2.0 §3.7.6, §5.35) ---------------------

void test("spec cases: uploads from views (type table, srcOffset, null), the WebGL unpack states on views", async () => {
  await withGl((gl) => {
    // No WebGLTexture bound: INVALID_OPERATION (WebGL 1.0 §5.14.8; GL's texture 0 would take it).
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    // The same for the other calls on a texture target; a target the call does not take stays INVALID_ENUM.
    for (const call of [
      (): void => { gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); },
      (): void => { assert.equal(gl.getTexParameter(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER), null); },
      (): void => { gl.generateMipmap(gl.TEXTURE_3D); },
      (): void => { gl.copyTexImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X, 0, gl.RGBA, 0, 0, 1, 1, 0); },
      (): void => { gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 1, 1); },
      (): void => { gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, 0x83F0, new Uint8Array(8)); },
    ]) {
      call();
      assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    }
    gl.texImage2D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    assert.deepEqual(errors(gl), [gl.INVALID_ENUM]);
    texture(gl);
    const px = [10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 0, 100, 110, 120, 255];
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(px));
    assert.deepEqual(errors(gl), []);
    assert.deepEqual(read(gl, 2, 2), px);
    // Uint8ClampedArray is an UNSIGNED_BYTE view; another type is INVALID_OPERATION, and so is FLOAT_32_UNSIGNED_INT_24_8_REV
    // with data.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8ClampedArray(px));
    assert.deepEqual(errors(gl), []);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint16Array(8));
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.DEPTH32F_STENCIL8, 1, 1, 0, gl.DEPTH_STENCIL, gl.FLOAT_32_UNSIGNED_INT_24_8_REV, new Float32Array(2));
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    // srcOffset in elements; too little data from it is INVALID_OPERATION (WebGL 2.0 §3.7.6).
    const shifted = new Uint8Array([9, 9, 9, 9, ...px]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, shifted, 4);
    assert.deepEqual(errors(gl), []);
    assert.deepEqual(read(gl, 2, 2), px);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, shifted, 5);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, shifted, 21);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    // null: zeros for texImage*, INVALID_VALUE for texSubImage* (WebGL 1.0 §5.14.8).
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    assert.deepEqual(read(gl, 2, 2), new Array(16).fill(0));
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, null);
    assert.deepEqual(errors(gl), [gl.INVALID_VALUE]);
    // A sub-image from a view.
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 1, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([1, 2, 3, 4]));
    assert.deepEqual(read(gl, 2, 2).slice(12), [1, 2, 3, 4]);

    // UNPACK_FLIP_Y_WEBGL: the last row first; UNPACK_PREMULTIPLY_ALPHA_WEBGL: alpha multiplied in, rounded.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(px));
    assert.deepEqual(read(gl, 2, 2), [...px.slice(8), ...px.slice(0, 8)]);
    // WebGL 2.0 §5.36: the image's rows lie within the row length, under the flag as without it.
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 3);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 0, ...px.slice(0, 8), 0, 0, 0, 0, ...px.slice(8)]));
    assert.deepEqual(read(gl, 2, 2), [...px.slice(8), ...px.slice(0, 8)]);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([200, 100, 50, 128]));
    assert.deepEqual(read(gl, 1, 1), [100, 50, 25, 128]);
    // The scene's GLES unpack state is GL's again after a transformed upload.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 8);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([200, 100, 50, 128]));
    assert.equal(gl.getParameter(gl.UNPACK_ALIGNMENT), 8);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    // WebGL 2.0 §5.35: the states refuse a 3D upload from a view, not from null.
    const t3 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, t3);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    assert.deepEqual(errors(gl), []);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    assert.deepEqual(errors(gl), []);
  });
});

void test("spec cases: uploads from the PIXEL_UNPACK_BUFFER, and compressed uploads from it", async () => {
  await withGl((gl) => {
    texture(gl);
    const pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, new Uint8Array([0, 0, 0, 0, 1, 2, 3, 4]), gl.STATIC_DRAW);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, 4);
    assert.deepEqual(errors(gl), []);
    // Client memory or null with an unpack buffer bound, a flag with it, a negative offset (WebGL 2.0 §3.7.6, §5.35).
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, -1);
    assert.deepEqual(errors(gl), [gl.INVALID_VALUE]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    assert.deepEqual(read(gl, 1, 1), [1, 2, 3, 4]);
    // The offset form without an unpack buffer.
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    const t3 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t3);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 1, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);

    // compressedTex*(…, imageSize, offset): one 4×4 DXT1 block from the unpack buffer.
    const s3tc = gl.getExtension("WEBGL_compressed_texture_s3tc") as Record<string, number> | null;
    assert.ok(s3tc);
    const dxt1 = s3tc.COMPRESSED_RGBA_S3TC_DXT1_EXT ?? 0;
    texture(gl);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, dxt1, 4, 4, 0, 8, 0);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pbo);
    gl.bufferData(gl.PIXEL_UNPACK_BUFFER, new Uint8Array(16), gl.STATIC_DRAW);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, dxt1, 4, 4, 0, 8, 8);
    gl.compressedTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 4, 4, dxt1, 8, 0);
    assert.deepEqual(errors(gl), []);
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, dxt1, 4, 4, 0, 8, -1);
    assert.deepEqual(errors(gl), [gl.INVALID_VALUE]);
    // Past the buffer: ANGLE checks the range.
    gl.compressedTexImage2D(gl.TEXTURE_2D, 0, dxt1, 4, 4, 0, 8, 12);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
  });
});

// --- TexImageSource (WebGL 1.0 §5.14.8, WebGL 2.0 §3.7.6, §5.35) --------------------------------------

void test("display-p3 unpack and rgba-float16 ImageData uploads are refused as not supported yet", async () => {
  const { ImageData } = skiaCanvas();
  await withGl((gl) => {
    assert.throws(() => { gl.unpackColorSpace = "display-p3"; }, {
      code: "OX_USAGE", message: /unpackColorSpace = "display-p3" is not supported yet: .*sRGB/,
    });
    const half = new ImageData(1, 1, { colorType: "RGBAF16" });
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    assert.throws(() => { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, half); }, {
      code: "OX_USAGE",
      message: /rgba-float16 is not supported yet: .*Uint16Array view .* HALF_FLOAT, or a Float32Array .* FLOAT$/,
    });
    // The two ways the message names, and the obvious one that does not work.
    const samples = half.data as unknown as Float16Array;
    assert.equal(Object.prototype.toString.call(samples), "[object Float16Array]");
    samples.set([1, 0.5, 0.25, 1]);
    const upload = (type: number, data: ArrayBufferView): void => {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 1, 1, 0, gl.RGBA, type, data);
    };
    texture(gl);
    upload(gl.HALF_FLOAT, samples);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    assert.ok(gl.getExtension("EXT_color_buffer_float"));
    for (const [type, data] of [
      [gl.HALF_FLOAT, new Uint16Array(samples.buffer, samples.byteOffset, samples.length)],
      [gl.FLOAT, new Float32Array(samples)],
    ] as const) {
      texture(gl);
      upload(type, data);
      assert.deepEqual(errors(gl), []);
      assert.deepEqual(read(gl, 1, 1, gl.FLOAT), [1, 0.5, 0.25, 1]);
    }
  });
});

void test("spec cases: ImageData and canvas sources, flip, premultiply, the source region and the format tables", async () => {
  const { Canvas, ImageData } = skiaCanvas();
  await withGl((gl) => {
    texture(gl);
    // A 2×2 ImageData, rows top-down: opaque red, half-transparent white / clear, opaque blue.
    const px = [255, 0, 0, 255, 255, 255, 255, 128, 10, 20, 30, 0, 0, 0, 255, 255];
    const image = new ImageData(new Uint8ClampedArray(px), 2, 2);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(errors(gl), []);
    // The first row uploaded is the source's top row (WebGL 1.0 §5.14.8), the colour straight.
    assert.deepEqual(read(gl, 2, 2), px);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(read(gl, 2, 2), [0, 0, 0, 0, 0, 0, 255, 255, 255, 0, 0, 255, 128, 128, 128, 128]);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    // The source region: UNPACK_SKIP_* select it in the flipped source, the 9-argument overload gives its size.
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 1);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(read(gl, 1, 1), [255, 255, 255, 128]);
    // Outside the source: INVALID_OPERATION (Oxtrope's choice, crates/oxtrope-gpu/src/unpack.rs).
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 2, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    // UNPACK_ALIGNMENT and UNPACK_ROW_LENGTH are ignored for sources (WebGL 2.0 §5.35).
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 7);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 8);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(read(gl, 2, 2), px);
    assert.equal(gl.getParameter(gl.UNPACK_ROW_LENGTH), 7);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

    // The format tables: R8 takes red; RGBA4 quantizes by rounding; RGBA16F holds the normalized value.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, gl.RED, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(read(gl, 2, 2), [255, 0, 0, 255, 255, 0, 0, 255, 10, 0, 0, 255, 0, 0, 0, 255]);
    const one = new ImageData(new Uint8ClampedArray([255, 128, 0, 64]), 1, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA4, gl.RGBA, gl.UNSIGNED_SHORT_4_4_4_4, one);
    assert.deepEqual(read(gl, 1, 1), [255, 136, 0, 68]);
    assert.ok(gl.getExtension("EXT_color_buffer_float"));
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, gl.RGBA, gl.FLOAT, one);
    const f = read(gl, 1, 1, gl.FLOAT);
    assert.deepEqual(f.map((v) => Math.round(v * 255)), [255, 128, 0, 64]);
    // A combination outside WebGL 2.0's table, an unknown internal format, an unknown type.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, gl.RG, gl.FLOAT, one);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB10_A2UI, gl.RGBA_INTEGER, gl.UNSIGNED_INT_2_10_10_10_REV, one);
    assert.deepEqual(errors(gl), [gl.INVALID_VALUE]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, 0x1234, one);
    assert.deepEqual(errors(gl), [gl.INVALID_ENUM]);
    // A source with an unpack buffer bound.
    const pbo = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, pbo);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, one);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);

    // A canvas: its pixels un-multiplied, top row first.
    const canvas = new Canvas(2, 2, { gpu: false });
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "rgb(0, 255, 0)";
    ctx.fillRect(0, 0, 2, 1);
    ctx.fillStyle = "rgba(0, 0, 255, 0.5)";
    ctx.fillRect(0, 1, 2, 1);
    texture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    const got = read(gl, 2, 2);
    assert.deepEqual(got.slice(0, 8), [0, 255, 0, 255, 0, 255, 0, 255]);
    assert.deepEqual(got.slice(8, 12).map((v, i) => (i === 3 ? v : Math.round(v / 255))), [0, 0, 1, 128]);
    // texSubImage2D from a canvas, a 3D upload of two slices from it (UNPACK_IMAGE_HEIGHT = 1).
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(read(gl, 2, 2), px);
    const t3 = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, t3);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 2, 1, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    assert.deepEqual(errors(gl), []);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 2, 1, 3, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    // A zero-sized canvas makes an empty level.
    texture(gl);
    canvas.width = 0;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    assert.deepEqual(errors(gl), []);

    // An empty region reads nothing, whatever its other side; a region past the source after a flip is refused;
    // the session goes on.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 0, 10, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, gl.RGBA8, 2, 2, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(errors(gl), []);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 5);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 0, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(errors(gl), []);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    // A huge flipped view with too little data: refused before anything is allocated.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, 1 << 25, 1 << 25, 0, gl.RGBA, gl.FLOAT, new Float32Array(16));
    assert.deepEqual(errors(gl), [gl.INVALID_OPERATION]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    texture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
    assert.deepEqual(read(gl, 2, 2), px);

    // Not a TexImageSource: a TypeError (WebIDL), null included for the source overloads.
    assert.ok(thrown(() => { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, {}); }) instanceof TypeError);
    assert.ok(thrown(() => { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, null); }) instanceof TypeError);
    assert.ok(thrown(() => { (gl.texImage2D as (...a: unknown[]) => void)(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA); }) instanceof TypeError);
  });
});

void test("canvas sources: straight, a canvas uploads getImageData's bytes; premultiplied, its own premultiplied bytes (the same as straight pixels multiplied again); flipped, in part, as R8/RG8/RGB8/RGBA8", async () => {
  const { Canvas } = skiaCanvas();
  const [w, h] = [37, 23];
  const canvas = new Canvas(w, h, { gpu: false });
  const ctx = canvas.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "rgba(255, 30, 0, 0.1)");
  g.addColorStop(1, "rgba(20, 90, 250, 0.95)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "rgba(240, 240, 10, 0.6)";
  ctx.beginPath();
  ctx.arc(18, 11, 9, 0, 2 * Math.PI);
  ctx.fill();
  ctx.clearRect(0, 0, 5, 4);
  ctx.fillStyle = "rgb(30, 200, 90)";
  ctx.fillRect(30, 0, 7, 23);
  // HTML's un-multiplied pixels, and the canvas's own premultiplied ones.
  const straight = ctx.getImageData(0, 0, w, h).data;
  const premultiplied = new Uint8Array(canvas.toBufferSync("raw", { colorType: "rgba", premultiplied: true }));
  assert.equal(premultiplied.length, w * h * 4);
  /** A premultiplied upload through straight colour: the un-multiplied pixels multiplied again, rounded in 8 bits. */
  const roundTrip = Uint8Array.from(straight, (c, i) => (i % 4 === 3 ? c : Math.floor((c * (straight[i - (i % 4) + 3] ?? 0) + 127) / 255)));
  // The canvas's premultiplied bytes are what that round trip gives (every pair: the next test), so the uploads with
  // UNPACK_PREMULTIPLY_ALPHA_WEBGL skip it.
  assert.deepEqual(premultiplied, roundTrip);
  await withGl((gl) => {
    /** The pixels of `src` a source upload of the region gives, rows in upload order (WebGL 1.0 §5.14.8, WebGL 2.0
     * §5.35), as `read` returns them for a format of `n` channels (the rest 0, alpha 255). */
    const expected = (src: ArrayLike<number>, x0: number, y0: number, rw: number, rh: number, flip: boolean, n: number): number[] => {
      const out: number[] = [];
      for (let row = 0; row < rh; row++) {
        const y = flip ? h - 1 - (y0 + row) : y0 + row;
        for (let x = x0; x < x0 + rw; x++) {
          const i = (y * w + x) * 4;
          out.push(src[i] ?? 0, n > 1 ? src[i + 1] ?? 0 : 0, n > 2 ? src[i + 2] ?? 0 : 0, n > 3 ? src[i + 3] ?? 0 : 255);
        }
      }
      return out;
    };
    const formats = [[gl.RGBA8, gl.RGBA, 4], [gl.RGB8, gl.RGB, 3], [gl.RG8, gl.RG, 2], [gl.R8, gl.RED, 1]] as const;
    for (const flip of [false, true]) {
      for (const premultiply of [false, true]) {
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
        const src = premultiply ? premultiplied : straight;
        for (const [internal, format, n] of formats) {
          const what = `${String(format)} flip=${String(flip)} premultiply=${String(premultiply)}`;
          texture(gl);
          gl.texImage2D(gl.TEXTURE_2D, 0, internal, format, gl.UNSIGNED_BYTE, canvas);
          assert.deepEqual(read(gl, w, h), expected(src, 0, 0, w, h, flip, n), `whole, ${what}`);
          // A region of it (UNPACK_SKIP_*), by texSubImage2D into the same level.
          gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 3);
          gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 2);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 30, 17, format, gl.UNSIGNED_BYTE, canvas);
          gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
          gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
          assert.deepEqual(read(gl, 30, 17), expected(src, 3, 2, 30, 17, flip, n), `region, ${what}`);
          assert.deepEqual(errors(gl), [], what);
        }
      }
    }
    // An ImageData holds straight colour: with the flag it is still multiplied in.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    texture(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, ctx.getImageData(0, 0, w, h));
    assert.deepEqual(read(gl, w, h), expected(roundTrip, 0, 0, w, h, false, 4));
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  });
});

void test("canvas sources: for every premultiplied (colour, alpha) pair, getImageData multiplied again in 8 bits is the canvas's premultiplied byte", () => {
  const { Canvas, ImageData } = skiaCanvas();
  // putImageData of every straight (s, a) pair stores round(s × a / 255): every premultiplied pair c <= a.
  const canvas = new Canvas(256, 256, { gpu: false });
  const ctx = canvas.getContext("2d");
  const data = new Uint8ClampedArray(256 * 256 * 4);
  for (let a = 0; a < 256; a++) for (let s = 0; s < 256; s++) data.set([s, 255 - s, (s * 7) & 255, a], (a * 256 + s) * 4);
  ctx.putImageData(new ImageData(data, 256, 256), 0, 0);
  const straight = ctx.getImageData(0, 0, 256, 256).data;
  const premultiplied = new Uint8Array(canvas.toBufferSync("raw", { colorType: "rgba", premultiplied: true }));
  const pairs = new Set<number>();
  for (let i = 0; i < premultiplied.length; i += 4) {
    const a = premultiplied[i + 3] ?? 0;
    assert.equal(straight[i + 3], a);
    for (let c = 0; c < 3; c++) {
      const p = premultiplied[i + c] ?? 0;
      pairs.add(a * 256 + p);
      assert.equal(Math.floor(((straight[i + c] ?? 0) * a + 127) / 255), p, `pixel ${String(i / 4)} channel ${String(c)}`);
    }
  }
  assert.equal(pairs.size, (256 * 257) / 2, "every pair c <= a");
});

/** The upright picture of crates/oxtrope-assets/testdata/orient (make.py there): 24×16, six flat 8×8 blocks. */
const UPRIGHT = [
  [[220, 40, 40], [40, 200, 60], [40, 60, 220]],
  [[230, 210, 40], [200, 40, 200], [40, 200, 210]],
];

void test("texImage2D of a BareImage is oriented by its EXIF tag, top row first, flipped only by UNPACK_FLIP_Y_WEBGL", async () => {
  await withGl(async (gl) => {
    texture(gl);
    for (const ext of ["png", "webp", "jpg"] as const) {
      const tol = ext === "jpg" ? 3 : 0;
      for (let o = 1; o <= 8; o++) {
        const image = await loadImage(`asset://orient/orient-${String(o)}.${ext}`);
        for (const flip of [false, true]) {
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flip);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
          assert.deepEqual([gl.getError(), image.width, image.height], [gl.NO_ERROR, 24, 16]);
          const got = read(gl, 24, 16);
          for (let i = 0; i < 24 * 16; i++) {
            const [x, row] = [i % 24, Math.floor(i / 24)];
            const y = flip ? 15 - row : row;
            const want = UPRIGHT[Math.floor(y / 8)]?.[Math.floor(x / 8)] ?? [];
            const p = got.slice(i * 4, i * 4 + 4);
            const ok = p[3] === 255 && want.every((w, c) => Math.abs((p[c] ?? 0) - w) <= tol);
            assert.ok(ok, `orient-${String(o)}.${ext} flip ${String(flip)} at (${String(x)}, ${String(y)}): ${p.join(",")}`);
          }
        }
      }
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    // A sub-image and a region of an image, through the 9-argument overload.
    const image = await loadImage("asset://orient/orient-1.png");
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 16);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 8);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    assert.deepEqual(read(gl, 1, 1), [40, 200, 210, 255]);
  });
});

void test("UNPACK_COLORSPACE_CONVERSION_WEBGL: NONE uploads the file's own values, BROWSER_DEFAULT_WEBGL converts to sRGB; one warning per unconverted file", () => {
  const fixture = new URL("./fixtures/webgl-child.ts", import.meta.url).pathname;
  const r = spawnSync(process.execPath, ["--conditions=oxtrope-source", fixture, "icc", testdata], {
    cwd: dir, encoding: "utf8", timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // The top-left block (stored 220,40,40) per file and setting (NONE, then BROWSER_DEFAULT_WEBGL twice): NONE keeps the
  // file's values (a data map keeps its values); BROWSER_DEFAULT_WEBGL converts a matrix/TRC or LUT-only profile within
  // one code of make.py's values (expected.json), and leaves an unreadable profile and an sRGB-equivalent one as stored.
  const expected = JSON.parse(readFileSync(join(testdata, "orient/expected.json"), "utf8")) as Record<string, number[][][]>;
  const block = (stem: string): number[] => expected[stem]?.[0]?.[0] ?? [];
  const NONE = 0;
  const BROWSER_DEFAULT = 37444;
  const want: Record<string, number[]> = {
    [`icc-other.png ${String(NONE)}`]: [220, 40, 40], [`icc-other.png ${String(BROWSER_DEFAULT)}`]: block("icc-other"),
    [`icc-lut.png ${String(NONE)}`]: [220, 40, 40], [`icc-lut.png ${String(BROWSER_DEFAULT)}`]: block("icc-lut"),
    [`icc-broken.png ${String(NONE)}`]: [220, 40, 40], [`icc-broken.png ${String(BROWSER_DEFAULT)}`]: [220, 40, 40],
    [`icc-srgb.png ${String(NONE)}`]: [220, 40, 40], [`icc-srgb.png ${String(BROWSER_DEFAULT)}`]: [220, 40, 40],
  };
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 12, r.stdout);
  for (const line of lines) {
    const [name = "", setting = "", px = "", error = ""] = line.split(" ");
    const got = px.split(",").map(Number);
    const w = want[`${name} ${setting}`] ?? [];
    assert.ok(w.length === 3 && w.every((v, c) => Math.abs((got[c] ?? -9) - v) <= 1) && got[3] === 255 && error === "0", line);
  }
  // A refused upload and NONE write nothing; the first BROWSER_DEFAULT_WEBGL upload of the unconverted file writes one
  // line naming the scene call site (as drawImage does), the second, the converted and the sRGB-equivalent files none.
  const err = r.stderr.split("\n").filter((l) => l !== "");
  assert.deepEqual(err.filter((l) => l.startsWith("uploaded")), [
    "uploaded icc-other.png with NONE", "uploaded icc-lut.png with NONE", "uploaded icc-broken.png with NONE", "uploaded icc-srgb.png with NONE",
  ], r.stderr);
  assert.equal(err.length, 5, r.stderr);
  assert.equal(err[2], "uploaded icc-broken.png with NONE", r.stderr);
  assert.match(err[3] ?? "", new RegExp(
    `^oxtrope: warning: image ${join(testdata, "orient/icc-broken.png").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} has an unreadable ICC profile ` +
      `\\(its size field is not its length\\); drawn without colour conversion: its profile cannot be read \\(composition -, at ${fixture}:\\d+:\\d+\\)$`,
  ));
});
