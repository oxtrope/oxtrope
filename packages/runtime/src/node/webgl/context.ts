// Oxtrope's own `WebGL2RenderingContext`: the whole method surface of the WebGL 2 IDL as thin calls on the native
// binding (`session.gl()`), which runs on an ANGLE WebGL-compatibility context, so ANGLE does the GL-level WebGL
// validation. This layer does what the IDL and the WebGL spec put above GL: overloads, views (`srcOffset`/`srcLength`
// in elements), handle objects and their owner check, the `getParameter` types, the binding's own strings and
// attributes, the fixed extension list and the task-boundary rule of queries and syncs. A method of the surface not
// built yet throws `OX_USAGE` naming it.
//
// `--gl-trace=<file>`: with a trace file every method is logged with its arguments and the GL error after it.
import type { Canvas } from "skia-canvas";
import type { CompressedUploadDto, TexUploadDto, WebGl2Binding } from "../../../native/index.js";
import { usageError } from "../../core/errors.ts";
import { callSite } from "../call-site.ts";
import { BareImage } from "../images.ts";
import { skiaCanvas } from "../skia.ts";
import {
  CONTEXT_CONSTANTS as GL, CONTEXT_CONVERSIONS, CONTEXT_METHODS, EXTENSION_CONVERSIONS, EXTENSIONS, EXTENSION_NAMES,
  WebGL2Constants,
} from "./idl.ts";
import {
  CLASSES, KIND, WebGLActiveInfo, WebGLBuffer, WebGLFramebuffer, WebGLObject, WebGLProgram, WebGLQuery,
  WebGLRenderbuffer, WebGLSampler, WebGLShader, WebGLShaderPrecisionFormat, WebGLSync, WebGLTexture,
  WebGLTransformFeedback, WebGLUniformLocation, WebGLVertexArrayObject, TOKEN, type ObjectKind,
} from "./objects.ts";
import { EXTENSION_PARAMETERS, INDEXED_PARAMETERS, PARAMETERS, type ParamType } from "./params.ts";
import type { Op } from "./webidl.ts";
import { takeAhead } from "../canvas-ahead.ts";
import { readbackEnd, readbackStart } from "../engine-timers.ts";

/** The methods of the surface that are not built yet, with the reason (`OX_USAGE` with the method's name). */
export const NOT_BUILT: Readonly<Record<string, string>> = {
  drawingBufferStorage: "it needs a drawing-buffer format chosen per stage",
};

/** The GL extensions behind each WebGL extension of the fixed list, requested on `getExtension`. */
export const GL_EXTENSIONS_OF: Readonly<Record<string, readonly string[]>> = {
  EXT_color_buffer_float: ["GL_EXT_color_buffer_float"],
  WEBGL_clip_cull_distance: ["GL_ANGLE_clip_cull_distance"],
  OES_texture_float_linear: ["GL_OES_texture_float_linear"],
  EXT_color_buffer_half_float: ["GL_EXT_color_buffer_half_float"],
  WEBGL_render_shared_exponent: ["GL_QCOM_render_shared_exponent"],
  EXT_texture_filter_anisotropic: ["GL_EXT_texture_filter_anisotropic"],
  KHR_parallel_shader_compile: ["GL_KHR_parallel_shader_compile"],
  WEBGL_multi_draw: ["GL_ANGLE_multi_draw"],
  EXT_clip_control: ["GL_EXT_clip_control"],
  EXT_texture_norm16: ["GL_EXT_texture_norm16"],
  WEBGL_compressed_texture_astc: ["GL_KHR_texture_compression_astc_ldr"],
  WEBGL_compressed_texture_etc: ["GL_ANGLE_compressed_texture_etc"],
  WEBGL_compressed_texture_pvrtc: ["GL_IMG_texture_compression_pvrtc"],
  WEBGL_compressed_texture_s3tc: [
    "GL_EXT_texture_compression_dxt1", "GL_ANGLE_texture_compression_dxt3", "GL_ANGLE_texture_compression_dxt5",
  ],
  WEBGL_compressed_texture_s3tc_srgb: ["GL_EXT_texture_compression_s3tc_srgb"],
  EXT_texture_compression_bptc: ["GL_EXT_texture_compression_bptc"],
  EXT_texture_compression_rgtc: ["GL_EXT_texture_compression_rgtc"],
};

/** GL extensions requested with a WebGL extension when ANGLE has them, not required for it: the ASTC HDR profile,
 * which `getSupportedProfiles` reports, with the 3D target it opens to the ASTC formats (WEBGL_compressed_texture_astc;
 * not `_sliced_3d` alone, which would give the 3D target without the `hdr` profile). */
const OPTIONAL_GL_EXTENSIONS_OF: Readonly<Record<string, readonly string[]>> = {
  WEBGL_compressed_texture_astc: ["GL_KHR_texture_compression_astc_hdr"],
};

/** `getContextAttributes()`. */
const CONTEXT_ATTRIBUTES = {
  alpha: true, antialias: true, depth: true, stencil: true, premultipliedAlpha: true, preserveDrawingBuffer: false,
  powerPreference: "default", failIfMajorPerformanceCaveat: false, desynchronized: false,
} as const;

/** Oxtrope's own strings (WebGL 2.0 §3.7.2: `VERSION` starts with "WebGL 2.0", `SHADING_LANGUAGE_VERSION` with
 * "WebGL GLSL ES 3.00"; `VENDOR` and `RENDERER` are the implementation's choice). */
const STRINGS = new Map<number, string>([
  [GL.VERSION, "WebGL 2.0 (Oxtrope)"],
  [GL.SHADING_LANGUAGE_VERSION, "WebGL GLSL ES 3.00 (Oxtrope)"],
  [GL.VENDOR, "Oxtrope"],
  [GL.RENDERER, "Oxtrope"],
]);

/** WebGL 2.0 §5 "Maximum Uniform and Attribute Location Lengths": names of attributes and uniforms longer than 1024 characters are
 * `INVALID_VALUE`. */
const MAX_NAME_LENGTH = 1024;

/** WebGL 2.0 §5 "PRIMITIVE_RESTART_FIXED_INDEX is always enabled": the cap is not one of `enable`/`disable`/`isEnabled`. */
const PRIMITIVE_RESTART_FIXED_INDEX = 0x8d69;
/** WebGL 2.0 §5 "No texture swizzles": `TEXTURE_SWIZZLE_R`…`_A` are not texture or sampler parameters. */
const isSwizzle = (pname: number): boolean => pname >= 0x8e42 && pname <= 0x8e45;

/** `MAX_CLIENT_WAIT_TIMEOUT_WEBGL` (Oxtrope's choice): 0, so `clientWaitSync` never blocks the frame loop. */
const MAX_CLIENT_WAIT_TIMEOUT = 0;

type View = ArrayBufferView;
type Float32List = Float32Array | readonly number[];
type Int32List = Int32Array | readonly number[];
type Uint32List = Uint32Array | readonly number[];

const bytes = (v: View, byteOffset = 0, byteLength = v.byteLength - byteOffset): Uint8Array =>
  new Uint8Array(v.buffer, v.byteOffset + byteOffset, byteLength);

const elementSize = (v: View): number => ("BYTES_PER_ELEMENT" in v ? (v as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT : 1);

const isView = (v: unknown): v is View => ArrayBuffer.isView(v);

/** An `ArrayBuffer` or `SharedArrayBuffer` of any realm. */
const isBuffer = (v: unknown): v is ArrayBuffer => {
  const tag = Object.prototype.toString.call(v);
  return tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]";
};

/** WebGL 2.0 §3.7.6: the `ArrayBufferView` type each pixel `type` takes (by its class name, of any realm). */
const VIEW_TYPES = new Map<number, readonly string[]>([
  [GL.BYTE, ["Int8Array"]],
  [GL.UNSIGNED_BYTE, ["Uint8Array", "Uint8ClampedArray"]],
  [GL.SHORT, ["Int16Array"]],
  [GL.UNSIGNED_SHORT, ["Uint16Array"]],
  [GL.UNSIGNED_SHORT_5_6_5, ["Uint16Array"]],
  [GL.UNSIGNED_SHORT_5_5_5_1, ["Uint16Array"]],
  [GL.UNSIGNED_SHORT_4_4_4_4, ["Uint16Array"]],
  [GL.INT, ["Int32Array"]],
  [GL.UNSIGNED_INT, ["Uint32Array"]],
  [GL.UNSIGNED_INT_5_9_9_9_REV, ["Uint32Array"]],
  [GL.UNSIGNED_INT_2_10_10_10_REV, ["Uint32Array"]],
  [GL.UNSIGNED_INT_10F_11F_11F_REV, ["Uint32Array"]],
  [GL.UNSIGNED_INT_24_8, ["Uint32Array"]],
  [GL.HALF_FLOAT, ["Uint16Array"]],
  [GL.FLOAT, ["Float32Array"]],
]);

/**
 * A canvas's pixels as RGBA8: straight (`getImageData`: HTML un-multiplies the canvas's premultiplied colour), or for
 * an upload with `UNPACK_PREMULTIPLY_ALPHA_WEBGL` set the canvas's own premultiplied bytes (skia-canvas's `raw`
 * export, premultiplied), which the upload takes as they are. Straight pixels the loop read ahead are taken as they are
 * (../canvas-ahead.ts).
 */
const canvasPixels = (canvas: Canvas, width: number, height: number, premultiplied: boolean): Uint8Array => {
  // The canvas readback of `--profile`'s engine timers, before the upload's own crossing.
  const start = readbackStart();
  try {
    const ahead = premultiplied ? undefined : takeAhead(canvas);
    if (ahead !== undefined) return ahead;
    const data: ArrayBufferView = premultiplied
      ? canvas.toBufferSync("raw", { colorType: "rgba", premultiplied: true })
      : canvas.getContext("2d").getImageData(0, 0, width, height).data;
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } finally {
    readbackEnd(start);
  }
};

/** The arguments reach the methods converted by the IDL (`CONTEXT_CONVERSIONS`, applied below the class); these
 * keep the internal calls typed. */
const bool = (v: unknown): boolean => Boolean(v);
const str = (v: unknown): string => String(v);

/** The JS shape of a uniform's values by its GL type (WebGL 1.0 §5.14.10 `getUniform`). */
const UNIFORM_SHAPES = new Map<number, { readonly read: "f" | "i" | "u" | "b"; readonly n: number }>([
  [GL.FLOAT, { read: "f", n: 1 }], [GL.FLOAT_VEC2, { read: "f", n: 2 }], [GL.FLOAT_VEC3, { read: "f", n: 3 }],
  [GL.FLOAT_VEC4, { read: "f", n: 4 }], [GL.INT, { read: "i", n: 1 }], [GL.INT_VEC2, { read: "i", n: 2 }],
  [GL.INT_VEC3, { read: "i", n: 3 }], [GL.INT_VEC4, { read: "i", n: 4 }], [GL.UNSIGNED_INT, { read: "u", n: 1 }],
  [GL.UNSIGNED_INT_VEC2, { read: "u", n: 2 }], [GL.UNSIGNED_INT_VEC3, { read: "u", n: 3 }],
  [GL.UNSIGNED_INT_VEC4, { read: "u", n: 4 }], [GL.BOOL, { read: "b", n: 1 }], [GL.BOOL_VEC2, { read: "b", n: 2 }],
  [GL.BOOL_VEC3, { read: "b", n: 3 }], [GL.BOOL_VEC4, { read: "b", n: 4 }], [GL.FLOAT_MAT2, { read: "f", n: 4 }],
  [GL.FLOAT_MAT3, { read: "f", n: 9 }], [GL.FLOAT_MAT4, { read: "f", n: 16 }], [GL.FLOAT_MAT2x3, { read: "f", n: 6 }],
  [GL.FLOAT_MAT2x4, { read: "f", n: 8 }], [GL.FLOAT_MAT3x2, { read: "f", n: 6 }], [GL.FLOAT_MAT3x4, { read: "f", n: 12 }],
  [GL.FLOAT_MAT4x2, { read: "f", n: 8 }], [GL.FLOAT_MAT4x3, { read: "f", n: 12 }],
]);

/** Sampler types read as one int (their unit). */
const SAMPLER_TYPES = new Set<number>([
  GL.SAMPLER_2D, GL.SAMPLER_CUBE, GL.SAMPLER_3D, GL.SAMPLER_2D_SHADOW, GL.SAMPLER_2D_ARRAY,
  GL.SAMPLER_2D_ARRAY_SHADOW, GL.SAMPLER_CUBE_SHADOW, GL.INT_SAMPLER_2D, GL.INT_SAMPLER_3D, GL.INT_SAMPLER_CUBE,
  GL.INT_SAMPLER_2D_ARRAY, GL.UNSIGNED_INT_SAMPLER_2D, GL.UNSIGNED_INT_SAMPLER_3D, GL.UNSIGNED_INT_SAMPLER_CUBE,
  GL.UNSIGNED_INT_SAMPLER_2D_ARRAY,
]);

/**
 * A `PredefinedColorSpace` attribute set (WebGL 1.0 §5.14): a value outside the enum is ignored, as WebIDL converts an
 * enumeration attribute; `"srgb"` is what the context has; `"display-p3"` is `OX_USAGE`.
 */
function colorSpace(name: string, value: unknown): void {
  const v = String(value);
  if (v === "display-p3")
    throw usageError(
      `${name} = "display-p3" is not supported yet: Oxtrope's stage slot and compositor ` +
        "kernel are sRGB; display-p3 needs a wider slot format and a color conversion per stage in the kernel",
    );
}

/**
 * The keys of the context's holds that are not a GL target or binding enum: a texture unit's target, a sampler unit, an
 * indexed uniform buffer binding.
 */
const HOLD_TEXTURE = 0x10000;
const HOLD_SAMPLER = 0x20000;
const HOLD_UNIFORM_BUFFER = 0x30000;
/** The active transform feedback (from an applied `beginTransformFeedback` to an applied `endTransformFeedback`),
 * held also while paused and unbound: GL keeps an active one, and it cannot be deleted (WebGL 2.0 §3.7.15). */
const HOLD_ACTIVE_TRANSFORM_FEEDBACK = 0x40000;
/** The texture targets of a unit, as `HOLD_TEXTURE + unit * 4 + index`. */
const TEXTURE_TARGET_INDEX = new Map<number, number>([
  [GL.TEXTURE_2D, 0], [GL.TEXTURE_CUBE_MAP, 1], [GL.TEXTURE_3D, 2], [GL.TEXTURE_2D_ARRAY, 3],
]);

/** The canvas the context reports (`gl.canvas`): the drawing-buffer owner, sized by the stage. */
export interface ContextCanvas {
  width: number;
  height: number;
}

/** A WebGL extension object: its constants and methods. */
type ExtensionObject = Record<string, unknown>;

export class WebGL2RenderingContext extends WebGL2Constants {
  readonly #gl: WebGl2Binding;
  readonly #owner = Symbol("WebGL2RenderingContext");
  /**
   * The JS object of each handle id, live or deleted, held weakly: the getters return the same object while the scene
   * or a hold below reaches it. A handle the scene no longer reaches is collected, and its GL object is deleted as if
   * by `delete*` (WebGL 1.0 §5.14.5–§5.14.9, "automatically marked for deletion when the JS object is destroyed"); one
   * the scene deleted only leaves the name table, so no name is deleted twice.
   */
  readonly #objects = new Map<number, WeakRef<WebGLObject>>();
  readonly #collected = new FinalizationRegistry<number>((id) => {
    this.#objects.delete(id);
    this.#madeAt.delete(id);
    try {
      this.#gl.collect(id);
    } catch {
      // The session ended: its context and tables went with it, and GL with them.
    }
  });
  /**
   * What GL holds, as references to the handle objects, so a handle is collected only when nothing GL uses can reach
   * it: the context's binding points here (keyed by target or binding enum, or the `HOLD_*` keys), the contents of
   * containers in `#contents` (framebuffer attachments, a vertex array's element and attribute buffers, a transform
   * feedback's buffers, a program's shaders). Each is set only after a call GL applied (the binding returns whether it
   * did), so a refused call keeps the old binding.
   */
  readonly #bound = new Map<number, WebGLObject>();
  readonly #contents = new WeakMap<WebGLObject, Map<number, WebGLObject>>();
  /** The contents of the default vertex array and the default transform feedback (the null bindings). */
  readonly #defaultVertexArray = new Map<number, WebGLObject>();
  readonly #defaultTransformFeedback = new Map<number, WebGLObject>();
  /** Handles the scene deleted (a program deleted in use keeps its shaders until it is no longer used). */
  readonly #deletedHandles = new WeakSet<WebGLObject>();
  /** The active texture unit, from the last applied `activeTexture`. */
  #unit = 0;
  readonly #extensions = new Map<string, ExtensionObject>();
  readonly #enabled = new Set<string>();
  /** The WebGL unpack states without a GLES counterpart, applied to the uploads by the native layer. */
  #unpackFlipY = false;
  #unpackPremultiplyAlpha = false;
  #unpackColorspaceConversion: number = GL.BROWSER_DEFAULT_WEBGL;
  /** The component type of each attribute's current value (`vertexAttrib*`), for `getVertexAttrib`. */
  readonly #attribTypes = new Map<number, "f" | "i" | "u">();
  /** The task-boundary rule of queries and syncs (WebGL 2.0 §3.7.12, §3.7.14): a result is available only after
   * control returned to the event loop since it was made. */
  #epoch = 0;
  #epochScheduled = false;
  readonly #madeAt = new Map<number, number>();
  readonly canvas: ContextCanvas | null;

  constructor(binding: WebGl2Binding, canvas: ContextCanvas | null = null) {
    super();
    this.#gl = binding;
    this.canvas = canvas;
    if (binding.tracing()) traceAll(this, binding);
  }

  // --- attributes --------------------------------------------------------------------------------

  get drawingBufferWidth(): number {
    return this.#gl.drawingBufferSize()[0] ?? 0;
  }

  get drawingBufferHeight(): number {
    return this.#gl.drawingBufferSize()[1] ?? 0;
  }

  get drawingBufferColorSpace(): string {
    return "srgb";
  }

  /** `PredefinedColorSpace` (WebGL 1.0 §5.14): `"srgb"` only; not an enum value: ignored (WebIDL). */
  set drawingBufferColorSpace(value: unknown) {
    colorSpace("drawingBufferColorSpace", value);
  }

  get unpackColorSpace(): string {
    return "srgb";
  }

  set unpackColorSpace(value: unknown) {
    colorSpace("unpackColorSpace", value);
  }

  /** The drawing-buffer size (the stage sets it; the CTS canvas shim sets it from `canvas.width`/`height`). */
  _setDrawingBufferSize(width: number, height: number): void {
    this.#gl.setDrawingBufferSize(width, height);
  }

  getContextAttributes(): typeof CONTEXT_ATTRIBUTES {
    return { ...CONTEXT_ATTRIBUTES };
  }

  isContextLost(): boolean {
    return false;
  }

  getError(): number {
    return this.#gl.getError();
  }

  // --- handles -----------------------------------------------------------------------------------

  #error(e: number): void {
    this.#gl.synthesizeError(e);
  }

  /** The id of a nullable handle argument; `undefined` after an `INVALID_OPERATION` (another context's handle). */
  #id(o: WebGLObject | null | undefined, cls: abstract new (...args: never[]) => WebGLObject, method: string): number | undefined {
    if (o === null || o === undefined) return 0;
    if (!(o instanceof cls)) throw new TypeError(`${method}: argument is not a ${cls.name}`);
    if (o._owner !== this.#owner) {
      this.#error(GL.INVALID_OPERATION);
      return undefined;
    }
    return o._id;
  }

  /** The id of a handle argument that must not be null (a `TypeError` otherwise, as the IDL types it). */
  #req(o: WebGLObject | null | undefined, cls: abstract new (...args: never[]) => WebGLObject, method: string): number | undefined {
    if (o === null || o === undefined) throw new TypeError(`${method}: argument is null`);
    return this.#id(o, cls, method);
  }

  #make<K extends ObjectKind>(kind: K, id: number): InstanceType<(typeof CLASSES)[K]> | null {
    if (id === 0) return null;
    const Cls = CLASSES[kind] as unknown as new (token: symbol, id: number, owner: symbol) => InstanceType<(typeof CLASSES)[K]>;
    const o = new Cls(TOKEN, id, this.#owner);
    this.#objects.set(id, new WeakRef(o));
    this.#collected.register(o, id);
    return o;
  }

  #object(id: number | null | undefined): object | null {
    if (id === null || id === undefined || id === 0) return null;
    return this.#objects.get(id)?.deref() ?? null;
  }

  // --- holds ---------------------------------------------------------------------

  #hold(holds: Map<number, WebGLObject>, key: number, o: WebGLObject | null | undefined): void {
    if (o === null || o === undefined) holds.delete(key);
    else holds.set(key, o);
  }

  #contentsOf(container: WebGLObject): Map<number, WebGLObject> {
    let c = this.#contents.get(container);
    if (c === undefined) {
      c = new Map();
      this.#contents.set(container, c);
    }
    return c;
  }

  /** The bound vertex array's contents (its element buffer, its attributes' buffers by index). */
  #vertexArrayContents(): Map<number, WebGLObject> {
    const vao = this.#bound.get(GL.VERTEX_ARRAY_BINDING);
    return vao === undefined ? this.#defaultVertexArray : this.#contentsOf(vao);
  }

  /** The bound transform feedback's contents (its indexed buffers). */
  #transformFeedbackContents(): Map<number, WebGLObject> {
    const tf = this.#bound.get(GL.TRANSFORM_FEEDBACK_BINDING);
    return tf === undefined ? this.#defaultTransformFeedback : this.#contentsOf(tf);
  }

  /** An attachment GL applied: to the framebuffer bound at `target` (never the default one, which takes none). */
  #attach(target: number, attachment: number, o: WebGLObject | null | undefined): void {
    const fb = this.#bound.get(target === GL.READ_FRAMEBUFFER ? GL.READ_FRAMEBUFFER : GL.DRAW_FRAMEBUFFER);
    if (fb === undefined) return;
    const c = this.#contentsOf(fb);
    if (attachment === GL.DEPTH_STENCIL_ATTACHMENT) {
      this.#hold(c, GL.DEPTH_ATTACHMENT, o);
      this.#hold(c, GL.STENCIL_ATTACHMENT, o);
    } else {
      this.#hold(c, attachment, o);
    }
  }

  /**
   * After `delete<Object>`: GL resets the context's bindings of a deleted object (a bound framebuffer, vertex array
   * or transform feedback falls back to the default one), and a deleted container holds nothing; a program GL still
   * uses keeps its binding and its shaders until it is no longer used (GLES 3.0 §7.3).
   */
  #released(o: WebGLObject): void {
    this.#deletedHandles.add(o);
    const inUse = o instanceof WebGLProgram && this.#bound.get(GL.CURRENT_PROGRAM) === o;
    if (inUse) return;
    for (const [key, held] of this.#bound) if (held === o) this.#bound.delete(key);
    this.#contents.delete(o);
  }

  /** The sizes of the handle tables (JS: handles, context holds, query/sync epochs; native: objects, names, uniform
   * locations), for the tests that creating and deleting or dropping objects per frame does not grow them. */
  _tableSizes(): number[] {
    return [this.#objects.size, this.#bound.size, this.#madeAt.size, ...this.#gl.tableSizes()];
  }

  /** GL objects deleted so far, by `delete*` and by collection (the test that none is deleted twice). */
  _glDeletes(): number {
    return this.#gl.glDeletes();
  }

  createBuffer(): WebGLBuffer | null { return this.#make(KIND.Buffer, this.#gl.createObject(KIND.Buffer)); }
  createTexture(): WebGLTexture | null { return this.#make(KIND.Texture, this.#gl.createObject(KIND.Texture)); }
  createFramebuffer(): WebGLFramebuffer | null { return this.#make(KIND.Framebuffer, this.#gl.createObject(KIND.Framebuffer)); }
  createRenderbuffer(): WebGLRenderbuffer | null { return this.#make(KIND.Renderbuffer, this.#gl.createObject(KIND.Renderbuffer)); }
  createProgram(): WebGLProgram | null { return this.#make(KIND.Program, this.#gl.createObject(KIND.Program)); }
  createShader(type: number): WebGLShader | null { return this.#make(KIND.Shader, this.#gl.createShader(type)); }
  createVertexArray(): WebGLVertexArrayObject | null { return this.#make(KIND.VertexArray, this.#gl.createObject(KIND.VertexArray)); }
  createQuery(): WebGLQuery | null { return this.#make(KIND.Query, this.#gl.createObject(KIND.Query)); }
  createSampler(): WebGLSampler | null { return this.#make(KIND.Sampler, this.#gl.createObject(KIND.Sampler)); }
  createTransformFeedback(): WebGLTransformFeedback | null {
    return this.#make(KIND.TransformFeedback, this.#gl.createObject(KIND.TransformFeedback));
  }

  /** After the session left `Configured` (or with a sticky error), `delete*` does nothing and does not throw: a scene's
   * `FinalizationRegistry` may run it after the last frame, and the teardown frees every GL object. An argument of
   * another type is still a `TypeError`, as the IDL types it. */
  #deleteIgnored(o: WebGLObject | null | undefined, cls: abstract new (...args: never[]) => WebGLObject, method: string): boolean {
    if (o !== null && o !== undefined && !(o instanceof cls)) throw new TypeError(`${method}: argument is not a ${cls.name}`);
    return this.#gl.deletesIgnored();
  }

  #delete(kind: ObjectKind, o: WebGLObject | null | undefined, cls: abstract new (...args: never[]) => WebGLObject, method: string): void {
    if (this.#deleteIgnored(o, cls, method)) return;
    const id = this.#id(o, cls, method);
    if (id === undefined || id === 0 || o === null || o === undefined) return;
    this.#gl.deleteObject(kind, id);
    this.#released(o);
  }

  deleteBuffer(o: WebGLBuffer | null): void { this.#delete(KIND.Buffer, o, WebGLBuffer, "deleteBuffer"); }
  deleteTexture(o: WebGLTexture | null): void { this.#delete(KIND.Texture, o, WebGLTexture, "deleteTexture"); }
  deleteFramebuffer(o: WebGLFramebuffer | null): void { this.#delete(KIND.Framebuffer, o, WebGLFramebuffer, "deleteFramebuffer"); }
  deleteRenderbuffer(o: WebGLRenderbuffer | null): void { this.#delete(KIND.Renderbuffer, o, WebGLRenderbuffer, "deleteRenderbuffer"); }
  deleteProgram(o: WebGLProgram | null): void { this.#delete(KIND.Program, o, WebGLProgram, "deleteProgram"); }
  deleteShader(o: WebGLShader | null): void { this.#delete(KIND.Shader, o, WebGLShader, "deleteShader"); }
  deleteVertexArray(o: WebGLVertexArrayObject | null): void { this.#delete(KIND.VertexArray, o, WebGLVertexArrayObject, "deleteVertexArray"); }
  /** WebGL 2.0 §5 (differences from GLES), "deleteQuery implicitly calls endQuery if the query is active" (a deviation from GLES). */
  deleteQuery(o: WebGLQuery | null): void {
    if (this.#deleteIgnored(o, WebGLQuery, "deleteQuery")) return;
    const id = this.#id(o, WebGLQuery, "deleteQuery");
    if (id === undefined || id === 0) return;
    for (const target of [GL.ANY_SAMPLES_PASSED, GL.ANY_SAMPLES_PASSED_CONSERVATIVE, GL.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN]) {
      if (this.#gl.getQuery(target, GL.CURRENT_QUERY) === id) this.endQuery(target);
    }
    this.#gl.deleteObject(KIND.Query, id);
    if (o !== null) this.#released(o);
  }
  deleteSampler(o: WebGLSampler | null): void { this.#delete(KIND.Sampler, o, WebGLSampler, "deleteSampler"); }
  /** WebGL 2.0 §3.7.15: deleting an active transform feedback, bound or not (a paused one may be unbound), is
   * `INVALID_OPERATION` and has no effect (GL would leave it marked deleted). */
  deleteTransformFeedback(o: WebGLTransformFeedback | null): void {
    if (this.#deleteIgnored(o, WebGLTransformFeedback, "deleteTransformFeedback")) return;
    if (o instanceof WebGLTransformFeedback && o._owner === this.#owner && this.#bound.get(HOLD_ACTIVE_TRANSFORM_FEEDBACK) === o) {
      this.#error(GL.INVALID_OPERATION);
      return;
    }
    this.#delete(KIND.TransformFeedback, o, WebGLTransformFeedback, "deleteTransformFeedback");
  }
  deleteSync(o: WebGLSync | null): void { this.#delete(KIND.Sync, o, WebGLSync, "deleteSync"); }

  #is(kind: ObjectKind, o: WebGLObject | null | undefined, cls: abstract new (...args: never[]) => WebGLObject): boolean {
    if (o === null || o === undefined || !(o instanceof cls) || o._owner !== this.#owner) return false;
    return this.#gl.isObject(kind, o._id);
  }

  isBuffer(o: WebGLBuffer | null): boolean { return this.#is(KIND.Buffer, o, WebGLBuffer); }
  isTexture(o: WebGLTexture | null): boolean { return this.#is(KIND.Texture, o, WebGLTexture); }
  isFramebuffer(o: WebGLFramebuffer | null): boolean { return this.#is(KIND.Framebuffer, o, WebGLFramebuffer); }
  isRenderbuffer(o: WebGLRenderbuffer | null): boolean { return this.#is(KIND.Renderbuffer, o, WebGLRenderbuffer); }
  isProgram(o: WebGLProgram | null): boolean { return this.#is(KIND.Program, o, WebGLProgram); }
  isShader(o: WebGLShader | null): boolean { return this.#is(KIND.Shader, o, WebGLShader); }
  isVertexArray(o: WebGLVertexArrayObject | null): boolean { return this.#is(KIND.VertexArray, o, WebGLVertexArrayObject); }
  isQuery(o: WebGLQuery | null): boolean { return this.#is(KIND.Query, o, WebGLQuery); }
  isSampler(o: WebGLSampler | null): boolean { return this.#is(KIND.Sampler, o, WebGLSampler); }
  isTransformFeedback(o: WebGLTransformFeedback | null): boolean { return this.#is(KIND.TransformFeedback, o, WebGLTransformFeedback); }
  isSync(o: WebGLSync | null): boolean { return this.#is(KIND.Sync, o, WebGLSync); }

  // --- state -------------------------------------------------------------------------------------

  activeTexture(texture: number): void {
    if (this.#gl.activeTexture(texture)) this.#unit = texture - GL.TEXTURE0;
  }
  blendColor(r: number, g: number, b: number, a: number): void { this.#gl.blendColor(r, g, b, a); }
  blendEquation(mode: number): void { this.#gl.blendEquation(mode); }
  blendEquationSeparate(rgb: number, alpha: number): void { this.#gl.blendEquationSeparate(rgb, alpha); }
  blendFunc(s: number, d: number): void { this.#gl.blendFunc(s, d); }
  blendFuncSeparate(sr: number, dr: number, sa: number, da: number): void { this.#gl.blendFuncSeparate(sr, dr, sa, da); }
  clear(mask: number): void { this.#gl.clear(mask); }
  clearColor(r: number, g: number, b: number, a: number): void { this.#gl.clearColor(r, g, b, a); }
  clearDepth(d: number): void { this.#gl.clearDepth(d); }
  clearStencil(s: number): void { this.#gl.clearStencil(s); }
  colorMask(r: boolean, g: boolean, b: boolean, a: boolean): void { this.#gl.colorMask(bool(r), bool(g), bool(b), bool(a)); }
  cullFace(mode: number): void { this.#gl.cullFace(mode); }
  depthFunc(func: number): void { this.#gl.depthFunc(func); }
  depthMask(flag: boolean): void { this.#gl.depthMask(bool(flag)); }
  depthRange(near: number, far: number): void { this.#gl.depthRange(near, far); }
  disable(cap: number): void {
    if (cap === PRIMITIVE_RESTART_FIXED_INDEX) { this.#error(GL.INVALID_ENUM); return; }
    this.#gl.disable(cap);
  }
  enable(cap: number): void {
    if (cap === PRIMITIVE_RESTART_FIXED_INDEX) { this.#error(GL.INVALID_ENUM); return; }
    this.#gl.enable(cap);
  }
  finish(): void { this.#gl.finish(); }
  flush(): void { this.#gl.flush(); }
  frontFace(mode: number): void { this.#gl.frontFace(mode); }
  hint(target: number, mode: number): void { this.#gl.hint(target, mode); }
  isEnabled(cap: number): boolean {
    if (cap === PRIMITIVE_RESTART_FIXED_INDEX) { this.#error(GL.INVALID_ENUM); return false; }
    return this.#gl.isEnabled(cap);
  }
  lineWidth(width: number): void { this.#gl.lineWidth(width); }
  polygonOffset(factor: number, units: number): void { this.#gl.polygonOffset(factor, units); }
  sampleCoverage(value: number, invert: boolean): void { this.#gl.sampleCoverage(value, bool(invert)); }
  scissor(x: number, y: number, w: number, h: number): void { this.#gl.scissor(x, y, w, h); }
  stencilFunc(func: number, ref: number, mask: number): void { this.#gl.stencilFunc(func, ref, mask >>> 0); }
  stencilFuncSeparate(face: number, func: number, ref: number, mask: number): void {
    this.#gl.stencilFuncSeparate(face, func, ref, mask >>> 0);
  }
  stencilMask(mask: number): void { this.#gl.stencilMask(mask >>> 0); }
  stencilMaskSeparate(face: number, mask: number): void { this.#gl.stencilMaskSeparate(face, mask >>> 0); }
  stencilOp(fail: number, zfail: number, zpass: number): void { this.#gl.stencilOp(fail, zfail, zpass); }
  stencilOpSeparate(face: number, fail: number, zfail: number, zpass: number): void {
    this.#gl.stencilOpSeparate(face, fail, zfail, zpass);
  }
  viewport(x: number, y: number, w: number, h: number): void { this.#gl.viewport(x, y, w, h); }

  /** `pixelStorei`: the GLES states go to GL; the three WebGL states are held here. */
  pixelStorei(pname: number, param: number | boolean): void {
    switch (pname) {
      case GL.UNPACK_FLIP_Y_WEBGL: this.#unpackFlipY = bool(param); return;
      case GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL: this.#unpackPremultiplyAlpha = bool(param); return;
      case GL.UNPACK_COLORSPACE_CONVERSION_WEBGL:
        if (param !== GL.BROWSER_DEFAULT_WEBGL && param !== GL.NONE) { this.#error(GL.INVALID_ENUM); return; }
        this.#unpackColorspaceConversion = param;
        return;
      default: this.#gl.pixelStorei(pname, Number(param));
    }
  }

  // --- parameters --------------------------------------------------------------------------------

  #read(type: ParamType, pname: number): unknown {
    const g = this.#gl;
    switch (type.t) {
      case "int": case "enum": return g.getIntegers(pname, 1)[0] ?? null;
      case "uint": { const v = g.getIntegers(pname, 1)[0]; return v === undefined ? null : v >>> 0; }
      case "float": return g.getFloats(pname, 1)[0] ?? null;
      case "bool": return g.getBooleans(pname, 1)[0] ?? null;
      case "int64": return g.getInteger64(pname);
      case "floats": { const v = g.getFloats(pname, type.n); return v.length === type.n ? new Float32Array(v) : null; }
      case "ints": { const v = g.getIntegers(pname, type.n); return v.length === type.n ? new Int32Array(v) : null; }
      case "bools": { const v = g.getBooleans(pname, type.n); return v.length === type.n ? v : null; }
      case "object": return this.#object(g.getBound(type.kind, pname));
      case "formats": {
        const n = g.getIntegers(0x86a2 /* NUM_COMPRESSED_TEXTURE_FORMATS */, 1)[0] ?? 0;
        return new Uint32Array(n === 0 ? [] : g.getIntegers(pname, n));
      }
      case "string": return g.getString(pname);
    }
  }

  getParameter(pname: number): unknown {
    const s = STRINGS.get(pname);
    if (s !== undefined) return s;
    switch (pname) {
      case GL.UNPACK_FLIP_Y_WEBGL: return this.#unpackFlipY;
      case GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL: return this.#unpackPremultiplyAlpha;
      case GL.UNPACK_COLORSPACE_CONVERSION_WEBGL: return this.#unpackColorspaceConversion;
      case GL.MAX_CLIENT_WAIT_TIMEOUT_WEBGL: return MAX_CLIENT_WAIT_TIMEOUT;
      default:
    }
    if (pname >= GL.DRAW_BUFFER0 && pname < GL.DRAW_BUFFER0 + 16) {
      const max = this.#gl.getIntegers(GL.MAX_DRAW_BUFFERS, 1)[0] ?? 0;
      if (pname - GL.DRAW_BUFFER0 < max) return this.#gl.getIntegers(pname, 1)[0] ?? null;
    }
    const type = PARAMETERS.get(pname) ?? this.#extensionParameter(pname);
    if (type === undefined) {
      this.#error(GL.INVALID_ENUM);
      return null;
    }
    return this.#read(type, pname);
  }

  #extensionParameter(pname: number): ParamType | undefined {
    for (const name of this.#enabled) {
      const t = EXTENSION_PARAMETERS[name]?.get(pname);
      if (t !== undefined) return t;
    }
    return undefined;
  }

  getIndexedParameter(target: number, index: number): unknown {
    const type = INDEXED_PARAMETERS.get(target);
    if (type === undefined) {
      this.#error(GL.INVALID_ENUM);
      return null;
    }
    if (type.t === "object") return this.#object(this.#gl.getIndexedBound(type.kind, target, index));
    return this.#gl.getIndexedInteger64(target, index);
  }

  getShaderPrecisionFormat(shaderType: number, precisionType: number): WebGLShaderPrecisionFormat | null {
    const before = this.#gl.getError();
    const [min, max, precision] = this.#gl.getShaderPrecisionFormat(shaderType, precisionType);
    const after = this.#gl.getError();
    if (before !== GL.NO_ERROR) this.#error(before);
    if (after !== GL.NO_ERROR) {
      this.#error(after);
      return null;
    }
    return new WebGLShaderPrecisionFormat(TOKEN, min ?? 0, max ?? 0, precision ?? 0);
  }

  getInternalformatParameter(target: number, internalformat: number, pname: number): Int32Array | null {
    const v = this.#gl.getInternalformatParameter(target, internalformat, pname);
    return v === null ? null : new Int32Array(v);
  }

  // --- extensions --------------------------------------------------------------------------------

  getSupportedExtensions(): string[] {
    const gl = new Set(this.#gl.glExtensions().split(/\s+/));
    return EXTENSION_NAMES.filter((name) => (GL_EXTENSIONS_OF[name] ?? []).every((e) => gl.has(e)));
  }

  /** `getExtension(name)` (case-insensitive, WebGL 1.0 §5.14.14): the same object on every call. */
  getExtension(name: string): ExtensionObject | null {
    const canonical = EXTENSION_NAMES.find((n) => n.toLowerCase() === str(name).toLowerCase());
    if (canonical === undefined) return null;
    const known = this.#extensions.get(canonical);
    if (known !== undefined) return known;
    if (!this.getSupportedExtensions().includes(canonical)) return null;
    for (const e of GL_EXTENSIONS_OF[canonical] ?? []) this.#gl.requestExtension(e);
    for (const e of OPTIONAL_GL_EXTENSIONS_OF[canonical] ?? []) this.#gl.requestExtension(e);
    const ext = this.#extensionObject(canonical);
    this.#extensions.set(canonical, ext);
    this.#enabled.add(canonical);
    return ext;
  }

  #extensionObject(name: string): ExtensionObject {
    const spec = EXTENSIONS[name];
    const ext: ExtensionObject = { ...spec?.constants };
    switch (name) {
      case "WEBGL_multi_draw": {
        // WebGL multi_draw: each list with its offset, `drawcount` entries from each. A negative `drawcount` is
        // `INVALID_VALUE` (GLES's error for it); a list shorter than its offset + `drawcount` is `INVALID_OPERATION`.
        const lists = (n: number, ...pairs: [Int32List, number][]): Int32Array[] | undefined => {
          if (n < 0) { this.#error(GL.INVALID_VALUE); return undefined; }
          const out: Int32Array[] = [];
          for (const [v, offset] of pairs) {
            const a = isView(v) ? v : Int32Array.from(v);
            if (offset > a.length || n > a.length - offset) { this.#error(GL.INVALID_OPERATION); return undefined; }
            out.push(a.subarray(offset, offset + n));
          }
          return out;
        };
        ext.multiDrawArraysWEBGL = (mode: number, firsts: Int32List, fo: number, counts: Int32List, co: number, n: number) => {
          const l = lists(n, [firsts, fo], [counts, co]);
          if (l?.[0] && l[1]) this.#gl.multiDrawArrays(mode, l[0], l[1]);
        };
        ext.multiDrawArraysInstancedWEBGL = (
          mode: number, firsts: Int32List, fo: number, counts: Int32List, co: number, inst: Int32List, io: number, n: number,
        ) => {
          const l = lists(n, [firsts, fo], [counts, co], [inst, io]);
          if (l?.[0] && l[1] && l[2]) this.#gl.multiDrawArrays(mode, l[0], l[1], l[2]);
        };
        ext.multiDrawElementsWEBGL = (mode: number, counts: Int32List, co: number, type: number, offsets: Int32List, oo: number, n: number) => {
          const l = lists(n, [counts, co], [offsets, oo]);
          if (l?.[0] && l[1]) this.#gl.multiDrawElements(mode, l[0], type, l[1]);
        };
        ext.multiDrawElementsInstancedWEBGL = (
          mode: number, counts: Int32List, co: number, type: number, offsets: Int32List, oo: number, inst: Int32List, io: number, n: number,
        ) => {
          const l = lists(n, [counts, co], [offsets, oo], [inst, io]);
          if (l?.[0] && l[1] && l[2]) this.#gl.multiDrawElements(mode, l[0], type, l[1], l[2]);
        };
        break;
      }
      case "EXT_clip_control":
        ext.clipControlEXT = (origin: number, depth: number) => { this.#gl.clipControl(origin, depth); };
        break;
      case "WEBGL_compressed_texture_astc":
        ext.getSupportedProfiles = () =>
          this.#gl.glExtensions().split(/\s+/).includes("GL_KHR_texture_compression_astc_hdr") ? ["ldr", "hdr"] : ["ldr"];
        break;
      default:
    }
    for (const [method, wrap] of Object.entries(EXTENSION_CONVERSIONS[name] ?? {})) {
      const fn = ext[method];
      if (typeof fn === "function") ext[method] = wrap(fn as Op);
    }
    return ext;
  }

  // --- buffers -----------------------------------------------------------------------------------

  /** `ELEMENT_ARRAY_BUFFER` is the bound vertex array's; the other targets are the context's. */
  bindBuffer(target: number, buffer: WebGLBuffer | null): void {
    const id = this.#id(buffer, WebGLBuffer, "bindBuffer");
    if (id === undefined || !this.#gl.bindBuffer(target, id)) return;
    this.#hold(target === GL.ELEMENT_ARRAY_BUFFER ? this.#vertexArrayContents() : this.#bound, target, buffer);
  }

  bindBufferBase(target: number, index: number, buffer: WebGLBuffer | null): void {
    const id = this.#id(buffer, WebGLBuffer, "bindBufferBase");
    if (id !== undefined && this.#gl.bindBufferBase(target, index, id)) this.#holdIndexed(target, index, buffer);
  }

  bindBufferRange(target: number, index: number, buffer: WebGLBuffer | null, offset: number, size: number): void {
    const id = this.#id(buffer, WebGLBuffer, "bindBufferRange");
    if (id !== undefined && this.#gl.bindBufferRange(target, index, id, offset, size)) this.#holdIndexed(target, index, buffer);
  }

  /** An indexed binding GL applied also binds the generic one (GLES 3.0, `BindBufferRange`); a uniform buffer binding is the
   * context's, a transform feedback buffer binding the bound transform feedback's. */
  #holdIndexed(target: number, index: number, buffer: WebGLBuffer | null): void {
    this.#hold(this.#bound, target, buffer);
    if (target === GL.UNIFORM_BUFFER) this.#hold(this.#bound, HOLD_UNIFORM_BUFFER + index, buffer);
    else this.#hold(this.#transformFeedbackContents(), index, buffer);
  }

  /** `bufferData(target, size | data, usage[, srcOffset[, length]])` (WebGL 1.0 §5.14.5, WebGL 2.0 §3.7.3). */
  bufferData(target: number, data: number | View | ArrayBuffer | null, usage: number, srcOffset?: number, length?: number): void {
    if (typeof data === "number") {
      if (data < 0) { this.#error(GL.INVALID_VALUE); return; }
      this.#gl.bufferDataSize(target, data, usage);
      return;
    }
    if (data === null) { this.#error(GL.INVALID_VALUE); return; }
    const view = this.#source(data, srcOffset ?? 0, length ?? 0);
    if (view !== undefined) this.#gl.bufferData(target, view, usage);
  }

  bufferSubData(target: number, offset: number, data: View | ArrayBuffer | null, srcOffset?: number, length?: number): void {
    if (data === null) { this.#error(GL.INVALID_VALUE); return; }
    if (offset < 0) { this.#error(GL.INVALID_VALUE); return; }
    const view = this.#source(data, srcOffset ?? 0, length ?? 0);
    if (view !== undefined) this.#gl.bufferSubData(target, offset, view);
  }

  /** The bytes of a source with `srcOffset` and `length` in its elements (0 = to the end); `INVALID_VALUE` past it. */
  #source(data: View | ArrayBuffer, srcOffset: number, length: number): Uint8Array | undefined {
    if (isBuffer(data)) {
      if (srcOffset !== 0 || length !== 0) { this.#error(GL.INVALID_VALUE); return undefined; }
      return new Uint8Array(data);
    }
    if (!isView(data)) throw new TypeError("bufferData: data is not an ArrayBuffer or ArrayBufferView");
    const size = elementSize(data);
    const elements = data.byteLength / size;
    if (srcOffset > elements || (length !== 0 && srcOffset + length > elements)) {
      this.#error(GL.INVALID_VALUE);
      return undefined;
    }
    const n = length === 0 ? elements - srcOffset : length;
    return bytes(data, srcOffset * size, n * size);
  }

  getBufferSubData(target: number, srcByteOffset: number, dst: View, dstOffset = 0, length = 0): void {
    if (!isView(dst)) throw new TypeError("getBufferSubData: dst is not an ArrayBufferView");
    const size = elementSize(dst);
    const elements = dst.byteLength / size;
    if (srcByteOffset < 0 || dstOffset > elements || (length !== 0 && dstOffset + length > elements)) {
      this.#error(GL.INVALID_VALUE);
      return;
    }
    const n = length === 0 ? elements - dstOffset : length;
    this.#gl.getBufferSubData(target, srcByteOffset, bytes(dst, dstOffset * size, n * size));
  }

  copyBufferSubData(read: number, write: number, readOffset: number, writeOffset: number, size: number): void {
    this.#gl.copyBufferSubData(read, write, readOffset, writeOffset, size);
  }

  getBufferParameter(target: number, pname: number): number | null {
    if (pname !== GL.BUFFER_SIZE && pname !== GL.BUFFER_USAGE) { this.#error(GL.INVALID_ENUM); return null; }
    return this.#gl.getBufferParameter(target, pname);
  }

  // --- vertex arrays and attributes ---------------------------------------------------------------

  bindVertexArray(array: WebGLVertexArrayObject | null): void {
    const id = this.#id(array, WebGLVertexArrayObject, "bindVertexArray");
    if (id !== undefined && this.#gl.bindVertexArray(id)) this.#hold(this.#bound, GL.VERTEX_ARRAY_BINDING, array);
  }
  enableVertexAttribArray(index: number): void { this.#gl.enableVertexAttribArray(index); }
  disableVertexAttribArray(index: number): void { this.#gl.disableVertexAttribArray(index); }
  /** The attribute takes the `ARRAY_BUFFER` binding into the bound vertex array. */
  vertexAttribPointer(index: number, size: number, type: number, normalized: boolean, stride: number, offset: number): void {
    if (this.#gl.vertexAttribPointer(index, size, type, bool(normalized), stride, offset)) {
      this.#hold(this.#vertexArrayContents(), index, this.#bound.get(GL.ARRAY_BUFFER));
    }
  }
  vertexAttribIPointer(index: number, size: number, type: number, stride: number, offset: number): void {
    if (this.#gl.vertexAttribIPointer(index, size, type, stride, offset)) {
      this.#hold(this.#vertexArrayContents(), index, this.#bound.get(GL.ARRAY_BUFFER));
    }
  }
  vertexAttribDivisor(index: number, divisor: number): void { this.#gl.vertexAttribDivisor(index, divisor); }

  #attrib(index: number, v: readonly number[]): void {
    this.#attribTypes.set(index, "f");
    this.#gl.vertexAttrib4F(index, v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 1);
  }
  vertexAttrib1f(i: number, x: number): void { this.#attrib(i, [x, 0, 0, 1]); }
  vertexAttrib2f(i: number, x: number, y: number): void { this.#attrib(i, [x, y, 0, 1]); }
  vertexAttrib3f(i: number, x: number, y: number, z: number): void { this.#attrib(i, [x, y, z, 1]); }
  vertexAttrib4f(i: number, x: number, y: number, z: number, w: number): void { this.#attrib(i, [x, y, z, w]); }
  #attribv(i: number, v: Float32List, n: number): void {
    if (v.length < n) { this.#error(GL.INVALID_VALUE); return; }
    const a = Array.from(v).slice(0, n);
    this.#attrib(i, [a[0] ?? 0, n > 1 ? (a[1] ?? 0) : 0, n > 2 ? (a[2] ?? 0) : 0, n > 3 ? (a[3] ?? 1) : 1]);
  }
  vertexAttrib1fv(i: number, v: Float32List): void { this.#attribv(i, v, 1); }
  vertexAttrib2fv(i: number, v: Float32List): void { this.#attribv(i, v, 2); }
  vertexAttrib3fv(i: number, v: Float32List): void { this.#attribv(i, v, 3); }
  vertexAttrib4fv(i: number, v: Float32List): void { this.#attribv(i, v, 4); }
  vertexAttribI4i(i: number, x: number, y: number, z: number, w: number): void {
    this.#attribTypes.set(i, "i");
    this.#gl.vertexAttribI4I(i, x, y, z, w);
  }
  vertexAttribI4ui(i: number, x: number, y: number, z: number, w: number): void {
    this.#attribTypes.set(i, "u");
    this.#gl.vertexAttribI4Ui(i, x >>> 0, y >>> 0, z >>> 0, w >>> 0);
  }
  vertexAttribI4iv(i: number, v: Int32List): void {
    if (v.length < 4) { this.#error(GL.INVALID_VALUE); return; }
    this.vertexAttribI4i(i, v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 0);
  }
  vertexAttribI4uiv(i: number, v: Uint32List): void {
    if (v.length < 4) { this.#error(GL.INVALID_VALUE); return; }
    this.vertexAttribI4ui(i, v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 0);
  }

  getVertexAttrib(index: number, pname: number): unknown {
    const v = this.#gl.getVertexAttrib(index, pname);
    switch (pname) {
      case GL.CURRENT_VERTEX_ATTRIB: {
        const t = this.#attribTypes.get(index) ?? "f";
        if (t === "i") return v.ints.length === 4 ? new Int32Array(v.ints) : null;
        if (t === "u") return v.uints.length === 4 ? new Uint32Array(v.uints) : null;
        return v.floats.length === 4 ? new Float32Array(v.floats) : null;
      }
      case GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: {
        const name = v.ints[0];
        return name === undefined ? null : this.#object(this.#gl.idOfName(KIND.Buffer, name));
      }
      case GL.VERTEX_ATTRIB_ARRAY_ENABLED:
      case GL.VERTEX_ATTRIB_ARRAY_NORMALIZED:
      case GL.VERTEX_ATTRIB_ARRAY_INTEGER:
        return v.ints[0] === undefined ? null : v.ints[0] !== 0;
      case GL.VERTEX_ATTRIB_ARRAY_SIZE:
      case GL.VERTEX_ATTRIB_ARRAY_STRIDE:
      case GL.VERTEX_ATTRIB_ARRAY_TYPE:
      case GL.VERTEX_ATTRIB_ARRAY_DIVISOR:
        return v.ints[0] ?? null;
      default:
        this.#error(GL.INVALID_ENUM);
        return null;
    }
  }

  getVertexAttribOffset(index: number, pname: number): number {
    return this.#gl.getVertexAttribOffset(index, pname);
  }

  // --- drawing -----------------------------------------------------------------------------------

  drawArrays(mode: number, first: number, count: number): void { this.#gl.drawArrays(mode, first, count); }
  drawArraysInstanced(mode: number, first: number, count: number, instances: number): void {
    this.#gl.drawArraysInstanced(mode, first, count, instances);
  }
  drawElements(mode: number, count: number, type: number, offset: number): void {
    this.#gl.drawElements(mode, count, type, offset);
  }
  drawElementsInstanced(mode: number, count: number, type: number, offset: number, instances: number): void {
    this.#gl.drawElementsInstanced(mode, count, type, offset, instances);
  }
  drawRangeElements(mode: number, start: number, end: number, count: number, type: number, offset: number): void {
    this.#gl.drawRangeElements(mode, start, end, count, type, offset);
  }

  #list<T extends Float32Array | Int32Array | Uint32Array>(
    v: T | readonly number[], make: (a: readonly number[]) => T, srcOffset: number, length: number,
  ): T | undefined {
    const a = isView(v) ? v : make(v);
    if (srcOffset > a.length || (length !== 0 && srcOffset + length > a.length)) {
      this.#error(GL.INVALID_VALUE);
      return undefined;
    }
    return a.subarray(srcOffset, length === 0 ? a.length : srcOffset + length) as T;
  }

  clearBufferfv(buffer: number, drawbuffer: number, values: Float32List, srcOffset = 0): void {
    const v = this.#list(values, (a) => Float32Array.from(a), srcOffset, 0);
    if (v !== undefined) this.#gl.clearBufferfv(buffer, drawbuffer, v);
  }
  clearBufferiv(buffer: number, drawbuffer: number, values: Int32List, srcOffset = 0): void {
    const v = this.#list(values, (a) => Int32Array.from(a), srcOffset, 0);
    if (v !== undefined) this.#gl.clearBufferiv(buffer, drawbuffer, v);
  }
  clearBufferuiv(buffer: number, drawbuffer: number, values: Uint32List, srcOffset = 0): void {
    const v = this.#list(values, (a) => Uint32Array.from(a), srcOffset, 0);
    if (v !== undefined) this.#gl.clearBufferuiv(buffer, drawbuffer, v);
  }
  clearBufferfi(buffer: number, drawbuffer: number, depth: number, stencil: number): void {
    this.#gl.clearBufferfi(buffer, drawbuffer, depth, stencil);
  }

  // --- framebuffers and renderbuffers ------------------------------------------------------------

  bindFramebuffer(target: number, framebuffer: WebGLFramebuffer | null): void {
    const id = this.#id(framebuffer, WebGLFramebuffer, "bindFramebuffer");
    if (id === undefined || !this.#gl.bindFramebuffer(target, id)) return;
    if (target !== GL.READ_FRAMEBUFFER) this.#hold(this.#bound, GL.DRAW_FRAMEBUFFER, framebuffer);
    if (target !== GL.DRAW_FRAMEBUFFER) this.#hold(this.#bound, GL.READ_FRAMEBUFFER, framebuffer);
  }
  bindRenderbuffer(target: number, renderbuffer: WebGLRenderbuffer | null): void {
    const id = this.#id(renderbuffer, WebGLRenderbuffer, "bindRenderbuffer");
    if (id !== undefined && this.#gl.bindRenderbuffer(target, id)) this.#hold(this.#bound, target, renderbuffer);
  }
  checkFramebufferStatus(target: number): number { return this.#gl.checkFramebufferStatus(target); }
  framebufferRenderbuffer(target: number, attachment: number, rbtarget: number, renderbuffer: WebGLRenderbuffer | null): void {
    const id = this.#id(renderbuffer, WebGLRenderbuffer, "framebufferRenderbuffer");
    if (id !== undefined && this.#gl.framebufferRenderbuffer(target, attachment, rbtarget, id)) this.#attach(target, attachment, renderbuffer);
  }
  framebufferTexture2D(target: number, attachment: number, textarget: number, texture: WebGLTexture | null, level: number): void {
    const id = this.#id(texture, WebGLTexture, "framebufferTexture2D");
    if (id !== undefined && this.#gl.framebufferTexture2D(target, attachment, textarget, id, level)) this.#attach(target, attachment, texture);
  }
  framebufferTextureLayer(target: number, attachment: number, texture: WebGLTexture | null, level: number, layer: number): void {
    const id = this.#id(texture, WebGLTexture, "framebufferTextureLayer");
    if (id !== undefined && this.#gl.framebufferTextureLayer(target, attachment, id, level, layer)) this.#attach(target, attachment, texture);
  }

  getFramebufferAttachmentParameter(target: number, attachment: number, pname: number): unknown {
    if (pname === GL.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME) {
      const type = this.#gl.getFramebufferAttachmentParameter(target, attachment, GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE);
      const name = this.#gl.getFramebufferAttachmentParameter(target, attachment, pname);
      if (name === null || type === null) return null;
      if (type === GL.RENDERBUFFER) return this.#object(this.#gl.idOfName(KIND.Renderbuffer, name));
      if (type === GL.TEXTURE) return this.#object(this.#gl.idOfName(KIND.Texture, name));
      return null;
    }
    return this.#gl.getFramebufferAttachmentParameter(target, attachment, pname);
  }

  /** WebGL 2.0 §3.7.5: `DEPTH_STENCIL` is accepted as `DEPTH24_STENCIL8` (WebGL 1 compatibility). */
  renderbufferStorage(target: number, internalformat: number, w: number, h: number): void {
    this.#gl.renderbufferStorage(target, internalformat === GL.DEPTH_STENCIL ? GL.DEPTH24_STENCIL8 : internalformat, w, h);
  }
  /** WebGL 2.0 §3.7.5: `DEPTH_STENCIL` with `samples > 0` is `INVALID_OPERATION`; with 0 it is `DEPTH24_STENCIL8`. */
  renderbufferStorageMultisample(target: number, samples: number, internalformat: number, w: number, h: number): void {
    if (internalformat === GL.DEPTH_STENCIL) {
      if (samples > 0) { this.#error(GL.INVALID_OPERATION); return; }
      internalformat = GL.DEPTH24_STENCIL8;
    }
    this.#gl.renderbufferStorageMultisample(target, samples, internalformat, w, h);
  }
  getRenderbufferParameter(target: number, pname: number): number | null {
    return this.#gl.getRenderbufferParameter(target, pname);
  }
  blitFramebuffer(
    sx0: number, sy0: number, sx1: number, sy1: number, dx0: number, dy0: number, dx1: number, dy1: number, mask: number, filter: number,
  ): void {
    this.#gl.blitFramebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter);
  }
  drawBuffers(buffers: readonly number[] | Uint32Array): void { this.#gl.drawBuffers(Uint32Array.from(buffers)); }
  readBuffer(src: number): void { this.#gl.readBuffer(src); }
  invalidateFramebuffer(target: number, attachments: readonly number[]): void {
    this.#gl.invalidateFramebuffer(target, Uint32Array.from(attachments));
  }
  invalidateSubFramebuffer(target: number, attachments: readonly number[], x: number, y: number, w: number, h: number): void {
    this.#gl.invalidateSubFramebuffer(target, Uint32Array.from(attachments), x, y, w, h);
  }

  /** `readPixels(x, y, w, h, format, type, dst[, dstOffset])` or `(…, offset)` into the `PIXEL_PACK_BUFFER`. */
  readPixels(x: number, y: number, w: number, h: number, format: number, type: number, dst: View | number | null, dstOffset = 0): void {
    if (typeof dst === "number") {
      if (dst < 0) { this.#error(GL.INVALID_VALUE); return; }
      this.#gl.readPixelsToBuffer(x, y, w, h, format, type, dst);
      return;
    }
    if (dst === null) { this.#error(GL.INVALID_VALUE); return; }
    if (!isView(dst)) throw new TypeError("readPixels: dst is not an ArrayBufferView");
    const size = elementSize(dst);
    if (dstOffset * size > dst.byteLength) { this.#error(GL.INVALID_VALUE); return; }
    this.#gl.readPixels(x, y, w, h, format, type, bytes(dst, dstOffset * size));
  }

  // --- textures and samplers ---------------------------------------------------------------------

  bindTexture(target: number, texture: WebGLTexture | null): void {
    const id = this.#id(texture, WebGLTexture, "bindTexture");
    if (id === undefined || !this.#gl.bindTexture(target, id)) return;
    const index = TEXTURE_TARGET_INDEX.get(target);
    if (index !== undefined) this.#hold(this.#bound, HOLD_TEXTURE + this.#unit * 4 + index, texture);
  }
  texParameterf(target: number, pname: number, param: number): void {
    if (isSwizzle(pname)) { this.#error(GL.INVALID_ENUM); return; }
    this.#gl.texParameterf(target, pname, param);
  }
  texParameteri(target: number, pname: number, param: number): void {
    if (isSwizzle(pname)) { this.#error(GL.INVALID_ENUM); return; }
    this.#gl.texParameteri(target, pname, param);
  }
  getTexParameter(target: number, pname: number): unknown {
    if (isSwizzle(pname)) { this.#error(GL.INVALID_ENUM); return null; }
    switch (pname) {
      case GL.TEXTURE_MAX_LOD: case GL.TEXTURE_MIN_LOD: case 0x84fe /* TEXTURE_MAX_ANISOTROPY_EXT */:
        return this.#gl.getTexParameterF(target, pname);
      case GL.TEXTURE_IMMUTABLE_FORMAT: {
        const v = this.#gl.getTexParameterI(target, pname);
        return v === null ? null : v !== 0;
      }
      default:
        return this.#gl.getTexParameterI(target, pname);
    }
  }
  generateMipmap(target: number): void { this.#gl.generateMipmap(target); }
  texStorage2D(target: number, levels: number, internalformat: number, w: number, h: number): void {
    this.#gl.texStorage2D(target, levels, internalformat, w, h);
  }
  texStorage3D(target: number, levels: number, internalformat: number, w: number, h: number, d: number): void {
    this.#gl.texStorage3D(target, levels, internalformat, w, h, d);
  }
  copyTexImage2D(target: number, level: number, internalformat: number, x: number, y: number, w: number, h: number, border: number): void {
    this.#gl.copyTexImage2D(target, level, internalformat, x, y, w, h, border);
  }
  copyTexSubImage2D(target: number, level: number, xoff: number, yoff: number, x: number, y: number, w: number, h: number): void {
    this.#gl.copyTexSubImage2D(target, level, xoff, yoff, x, y, w, h);
  }
  copyTexSubImage3D(
    target: number, level: number, xoff: number, yoff: number, zoff: number, x: number, y: number, w: number, h: number,
  ): void {
    this.#gl.copyTexSubImage3D(target, level, xoff, yoff, zoff, x, y, w, h);
  }

  /** The bytes of a compressed upload: a view with `srcOffset`/`srcLengthOverride`. */
  #compressed(method: string, data: unknown, srcOffset: number, srcLength: number): Uint8Array | undefined {
    if (!isView(data)) throw new TypeError(`${method}: data is not an ArrayBufferView`);
    const size = elementSize(data);
    const elements = data.byteLength / size;
    if (srcOffset > elements || (srcLength !== 0 && srcOffset + srcLength > elements)) {
      this.#error(GL.INVALID_VALUE);
      return undefined;
    }
    const n = srcLength === 0 ? elements - srcOffset : srcLength;
    return bytes(data, srcOffset * size, n * size);
  }
  /** The `(imageSize, offset)` overloads: from the bound `PIXEL_UNPACK_BUFFER` (WebGL 2.0 §3.7.6). */
  #compressedFromBuffer(c: Omit<CompressedUploadDto, "x" | "y" | "z" | "depth" | "border"> & Partial<CompressedUploadDto>): void {
    this.#gl.compressedTexUploadBuffer({ x: 0, y: 0, z: 0, depth: 1, border: 0, ...c });
  }
  compressedTexImage2D(
    target: number, level: number, format: number, w: number, h: number, border: number, data: View | number,
    srcOffset = 0, srcLength = 0,
  ): void {
    if (typeof data === "number") {
      this.#compressedFromBuffer({ threeD: false, sub: false, target, level, format, width: w, height: h, border, imageSize: data, offset: srcOffset });
      return;
    }
    const b = this.#compressed("compressedTexImage2D", data, srcOffset, srcLength);
    if (b !== undefined) this.#gl.compressedTexImage2D(target, level, format, w, h, border, b);
  }
  compressedTexSubImage2D(
    target: number, level: number, x: number, y: number, w: number, h: number, format: number, data: View | number,
    srcOffset = 0, srcLength = 0,
  ): void {
    if (typeof data === "number") {
      this.#compressedFromBuffer({ threeD: false, sub: true, target, level, x, y, format, width: w, height: h, imageSize: data, offset: srcOffset });
      return;
    }
    const b = this.#compressed("compressedTexSubImage2D", data, srcOffset, srcLength);
    if (b !== undefined) this.#gl.compressedTexSubImage2D(target, level, x, y, w, h, format, b);
  }
  compressedTexImage3D(
    target: number, level: number, format: number, w: number, h: number, d: number, border: number, data: View | number,
    srcOffset = 0, srcLength = 0,
  ): void {
    if (typeof data === "number") {
      this.#compressedFromBuffer({ threeD: true, sub: false, target, level, format, width: w, height: h, depth: d, border, imageSize: data, offset: srcOffset });
      return;
    }
    const b = this.#compressed("compressedTexImage3D", data, srcOffset, srcLength);
    if (b !== undefined) this.#gl.compressedTexImage3D(target, level, format, w, h, d, border, b);
  }
  compressedTexSubImage3D(
    target: number, level: number, x: number, y: number, z: number, w: number, h: number, d: number, format: number,
    data: View | number, srcOffset = 0, srcLength = 0,
  ): void {
    if (typeof data === "number") {
      this.#compressedFromBuffer({
        threeD: true, sub: true, target, level, x, y, z, format, width: w, height: h, depth: d, imageSize: data, offset: srcOffset,
      });
      return;
    }
    const b = this.#compressed("compressedTexSubImage3D", data, srcOffset, srcLength);
    if (b !== undefined) this.#gl.compressedTexSubImage3D(target, level, x, y, z, w, h, d, format, b);
  }

  // --- pixel uploads ---------------------------------------------------------

  /**
   * One `tex[Sub]Image{2D,3D}` call after the IDL picked its overload (`source` is a converted
   * `ArrayBufferView`, `null`, a `PIXEL_UNPACK_BUFFER` offset or a `TexImageSource`). `call.width`/`height` are
   * unset (-1) for the WebGL 1.0 `TexImageSource` overloads: the source's size (WebGL 1.0 §5.14.8 "Texture Upload
   * Width and Height").
   */
  #texUpload(call: Omit<TexUploadDto, "flipY" | "premultiply">, source: unknown, srcOffset: number | undefined): void {
    const dto: TexUploadDto = { ...call, flipY: this.#unpackFlipY, premultiply: this.#unpackPremultiplyAlpha };
    if (typeof source === "number") {
      this.#gl.texUpload(dto, null, source);
      return;
    }
    if (source === null || source === undefined) {
      // WebGL 1.0 §5.14.8: `null` is a zero-filled image for texImage*, `INVALID_VALUE` for texSubImage*.
      if (call.sub) { this.#error(GL.INVALID_VALUE); return; }
      this.#gl.texUpload(dto, null, null);
      return;
    }
    if (isView(source)) {
      const data = this.#pixelView(source, call.type, srcOffset ?? 0);
      if (data !== undefined) this.#gl.texUpload(dto, data, null);
      return;
    }
    this.#sourceUpload(dto, source);
  }

  /** The bytes of an `ArrayBufferView` upload from `srcOffset` (in elements): `INVALID_OPERATION` when its type
   * does not match `type` (WebGL 2.0 §3.7.6 table) or the offset is past its end. */
  #pixelView(view: View, type: number, srcOffset: number): Uint8Array | undefined {
    if (type === GL.FLOAT_32_UNSIGNED_INT_24_8_REV) { this.#error(GL.INVALID_OPERATION); return undefined; }
    const allowed = VIEW_TYPES.get(type);
    if (allowed !== undefined && !allowed.includes(Object.prototype.toString.call(view).slice(8, -1))) {
      this.#error(GL.INVALID_OPERATION);
      return undefined;
    }
    const size = elementSize(view);
    if (srcOffset > view.byteLength / size) { this.#error(GL.INVALID_OPERATION); return undefined; }
    return bytes(view, srcOffset * size);
  }

  /** A `TexImageSource` upload: a `BareImage` from the session's image table, a canvas's or an `ImageData`'s straight
   * RGBA8 pixels (a copy). */
  #sourceUpload(dto: TexUploadDto, source: unknown): void {
    if (source instanceof BareImage) {
      if (dto.width < 0) { dto.width = source.width; dto.height = source.height; }
      const convert = this.#unpackColorspaceConversion === GL.BROWSER_DEFAULT_WEBGL;
      if (this.#gl.texUploadImage(dto, source.handle.id, convert)) this.#gl.reportImageColor(source.handle.id, callSite());
      return;
    }
    const skia = skiaCanvas();
    let width: number, height: number, rgba: Uint8Array, premultiplied = false;
    if (source instanceof skia.ImageData) {
      const data: ArrayBufferView = source.data;
      ({ width, height } = source);
      if (!(data instanceof Uint8ClampedArray)) {
        // HTML's `rgba-float16` ImageData: the uploads take 8-bit sources only.
        throw usageError("texImage from an ImageData of pixelFormat rgba-float16 is not supported yet: " +
          "it needs a second source path through every upload conversion; pass a Uint16Array view of its data's buffer with HALF_FLOAT, or a Float32Array of the samples with FLOAT");
      }
      // WebGL 1.0 §5.14.8: an `ImageData` whose data was neutered (detached) is `INVALID_VALUE`.
      if (data.byteLength !== width * height * 4) { this.#error(GL.INVALID_VALUE); return; }
      rgba = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    } else if (source instanceof skia.Canvas) {
      ({ width, height } = source);
      premultiplied = dto.premultiply;
      rgba = width === 0 || height === 0 ? new Uint8Array(0) : canvasPixels(source, width, height, premultiplied);
    } else {
      throw new TypeError("texImage: source is not a TexImageSource");
    }
    if (dto.width < 0) { dto.width = width; dto.height = height; }
    this.#gl.texUploadPixels(dto, rgba, width, height, premultiplied);
  }

  texImage2D(target: number, level: number, internalformat: number, ...rest: unknown[]): void {
    const base = { threeD: false, sub: false, target, level, internalformat, x: 0, y: 0, z: 0, depth: 1 };
    if (rest.length === 3) {
      const [format, type, source] = rest as [number, number, unknown];
      this.#texUpload({ ...base, width: -1, height: -1, border: 0, format, type }, source, undefined);
      return;
    }
    const [width, height, border, format, type, source, srcOffset] = rest as [number, number, number, number, number, unknown, number?];
    this.#texUpload({ ...base, width, height, border, format, type }, source, srcOffset);
  }

  texSubImage2D(target: number, level: number, x: number, y: number, ...rest: unknown[]): void {
    const base = { threeD: false, sub: true, target, level, internalformat: 0, x, y, z: 0, depth: 1, border: 0 };
    if (rest.length === 3) {
      const [format, type, source] = rest as [number, number, unknown];
      this.#texUpload({ ...base, width: -1, height: -1, format, type }, source, undefined);
      return;
    }
    const [width, height, format, type, source, srcOffset] = rest as [number, number, number, number, unknown, number?];
    this.#texUpload({ ...base, width, height, format, type }, source, srcOffset);
  }

  texImage3D(
    target: number, level: number, internalformat: number, width: number, height: number, depth: number, border: number,
    format: number, type: number, source: unknown, srcOffset?: number,
  ): void {
    const call = { threeD: true, sub: false, target, level, internalformat, x: 0, y: 0, z: 0, width, height, depth, border, format, type };
    this.#texUpload(call, source, srcOffset);
  }

  texSubImage3D(
    target: number, level: number, x: number, y: number, z: number, width: number, height: number, depth: number,
    format: number, type: number, source: unknown, srcOffset?: number,
  ): void {
    const call = { threeD: true, sub: true, target, level, internalformat: 0, x, y, z, width, height, depth, border: 0, format, type };
    this.#texUpload(call, source, srcOffset);
  }

  bindSampler(unit: number, sampler: WebGLSampler | null): void {
    const id = this.#id(sampler, WebGLSampler, "bindSampler");
    if (id !== undefined && this.#gl.bindSampler(unit, id)) this.#hold(this.#bound, HOLD_SAMPLER + unit, sampler);
  }
  samplerParameterf(sampler: WebGLSampler, pname: number, param: number): void {
    const id = this.#req(sampler, WebGLSampler, "samplerParameterf");
    if (id !== undefined) this.#gl.samplerParameterf(id, pname, param);
  }
  samplerParameteri(sampler: WebGLSampler, pname: number, param: number): void {
    const id = this.#req(sampler, WebGLSampler, "samplerParameteri");
    if (id !== undefined) this.#gl.samplerParameteri(id, pname, param);
  }
  getSamplerParameter(sampler: WebGLSampler, pname: number): number | null {
    const id = this.#req(sampler, WebGLSampler, "getSamplerParameter");
    if (id === undefined) return null;
    if (pname === GL.TEXTURE_MIN_LOD || pname === GL.TEXTURE_MAX_LOD || pname === 0x84fe /* TEXTURE_MAX_ANISOTROPY_EXT */) {
      return this.#gl.getSamplerParameterF(id, pname);
    }
    return this.#gl.getSamplerParameterI(id, pname);
  }

  // --- shaders and programs ----------------------------------------------------------------------

  attachShader(program: WebGLProgram, shader: WebGLShader): void {
    const p = this.#req(program, WebGLProgram, "attachShader");
    const s = this.#req(shader, WebGLShader, "attachShader");
    if (p !== undefined && s !== undefined && this.#gl.attachShader(p, s)) this.#contentsOf(program).set(s, shader);
  }
  detachShader(program: WebGLProgram, shader: WebGLShader): void {
    const p = this.#req(program, WebGLProgram, "detachShader");
    const s = this.#req(shader, WebGLShader, "detachShader");
    if (p !== undefined && s !== undefined && this.#gl.detachShader(p, s)) this.#contents.get(program)?.delete(s);
  }
  shaderSource(shader: WebGLShader, source: string): void {
    const s = this.#req(shader, WebGLShader, "shaderSource");
    if (s !== undefined) this.#gl.shaderSource(s, str(source));
  }
  compileShader(shader: WebGLShader): void {
    const s = this.#req(shader, WebGLShader, "compileShader");
    if (s !== undefined) this.#gl.compileShader(s);
  }
  getShaderSource(shader: WebGLShader): string | null {
    const s = this.#req(shader, WebGLShader, "getShaderSource");
    return s === undefined ? null : this.#gl.getShaderSource(s);
  }
  getShaderInfoLog(shader: WebGLShader): string | null {
    const s = this.#req(shader, WebGLShader, "getShaderInfoLog");
    return s === undefined ? null : this.#gl.getShaderInfoLog(s);
  }
  getShaderParameter(shader: WebGLShader, pname: number): unknown {
    const s = this.#req(shader, WebGLShader, "getShaderParameter");
    if (s === undefined) return null;
    switch (pname) {
      case GL.SHADER_TYPE: return this.#gl.getShaderParameter(s, pname);
      case GL.DELETE_STATUS:
        return this.#gl.isDeleted(KIND.Shader, s) || this.#bool(this.#gl.getShaderParameter(s, pname));
      case GL.COMPILE_STATUS: return this.#bool(this.#gl.getShaderParameter(s, pname));
      case 0x91b1 /* COMPLETION_STATUS_KHR */:
        if (!this.#enabled.has("KHR_parallel_shader_compile")) break;
        return this.#bool(this.#gl.getShaderParameter(s, pname));
      default:
    }
    this.#error(GL.INVALID_ENUM);
    return null;
  }

  #bool(v: number | null): boolean | null {
    return v === null ? null : v !== 0;
  }

  linkProgram(program: WebGLProgram): void {
    const p = this.#req(program, WebGLProgram, "linkProgram");
    if (p !== undefined) this.#gl.linkProgram(p);
  }
  useProgram(program: WebGLProgram | null): void {
    const p = this.#id(program, WebGLProgram, "useProgram");
    if (p === undefined || !this.#gl.useProgram(p)) return;
    const previous = this.#bound.get(GL.CURRENT_PROGRAM);
    this.#hold(this.#bound, GL.CURRENT_PROGRAM, program);
    // A program deleted in use is destroyed once no longer used, its shaders detached (GLES 3.0 §7.3).
    if (previous !== undefined && previous !== program && this.#deletedHandles.has(previous)) this.#contents.delete(previous);
  }
  validateProgram(program: WebGLProgram): void {
    const p = this.#req(program, WebGLProgram, "validateProgram");
    if (p !== undefined) this.#gl.validateProgram(p);
  }
  getProgramInfoLog(program: WebGLProgram): string | null {
    const p = this.#req(program, WebGLProgram, "getProgramInfoLog");
    return p === undefined ? null : this.#gl.getProgramInfoLog(p);
  }
  getProgramParameter(program: WebGLProgram, pname: number): unknown {
    const p = this.#req(program, WebGLProgram, "getProgramParameter");
    if (p === undefined) return null;
    switch (pname) {
      case GL.DELETE_STATUS:
        return this.#gl.isDeleted(KIND.Program, p) || this.#bool(this.#gl.getProgramParameter(p, pname));
      case GL.LINK_STATUS: case GL.VALIDATE_STATUS:
        return this.#bool(this.#gl.getProgramParameter(p, pname));
      case GL.ATTACHED_SHADERS: case GL.ACTIVE_ATTRIBUTES: case GL.ACTIVE_UNIFORMS: case GL.TRANSFORM_FEEDBACK_BUFFER_MODE:
      case GL.TRANSFORM_FEEDBACK_VARYINGS: case GL.ACTIVE_UNIFORM_BLOCKS:
        return this.#gl.getProgramParameter(p, pname);
      case 0x91b1 /* COMPLETION_STATUS_KHR */:
        if (!this.#enabled.has("KHR_parallel_shader_compile")) break;
        return this.#bool(this.#gl.getProgramParameter(p, pname));
      default:
    }
    this.#error(GL.INVALID_ENUM);
    return null;
  }
  bindAttribLocation(program: WebGLProgram, index: number, name: string): void {
    if (this.#longName(name)) return;
    const p = this.#req(program, WebGLProgram, "bindAttribLocation");
    if (p !== undefined) this.#gl.bindAttribLocation(p, index, str(name));
  }
  getAttribLocation(program: WebGLProgram, name: string): number {
    if (this.#longName(name)) return -1;
    const p = this.#req(program, WebGLProgram, "getAttribLocation");
    return p === undefined ? -1 : this.#gl.getAttribLocation(p, str(name));
  }
  getFragDataLocation(program: WebGLProgram, name: string): number {
    const p = this.#req(program, WebGLProgram, "getFragDataLocation");
    return p === undefined ? -1 : this.#gl.getFragDataLocation(p, str(name));
  }
  /** A name over the token limit: `INVALID_VALUE`. */
  #longName(name: string): boolean {
    if (str(name).length <= MAX_NAME_LENGTH) return false;
    this.#error(GL.INVALID_VALUE);
    return true;
  }
  getUniformLocation(program: WebGLProgram, name: string): WebGLUniformLocation | null {
    if (this.#longName(name)) return null;
    const p = this.#req(program, WebGLProgram, "getUniformLocation");
    if (p === undefined) return null;
    const id = this.#gl.getUniformLocation(p, str(name));
    return id === 0 ? null : new WebGLUniformLocation(TOKEN, id, this.#owner, str(name), program);
  }
  #activeInfo(info: { size: number; type: number; name: string } | null): WebGLActiveInfo | null {
    return info === null ? null : new WebGLActiveInfo(TOKEN, info.size, info.type, info.name);
  }
  getActiveAttrib(program: WebGLProgram, index: number): WebGLActiveInfo | null {
    const p = this.#req(program, WebGLProgram, "getActiveAttrib");
    return p === undefined ? null : this.#activeInfo(this.#gl.getActiveAttrib(p, index));
  }
  getActiveUniform(program: WebGLProgram, index: number): WebGLActiveInfo | null {
    const p = this.#req(program, WebGLProgram, "getActiveUniform");
    return p === undefined ? null : this.#activeInfo(this.#gl.getActiveUniform(p, index));
  }
  getTransformFeedbackVarying(program: WebGLProgram, index: number): WebGLActiveInfo | null {
    const p = this.#req(program, WebGLProgram, "getTransformFeedbackVarying");
    return p === undefined ? null : this.#activeInfo(this.#gl.getTransformFeedbackVarying(p, index));
  }
  getAttachedShaders(program: WebGLProgram): WebGLShader[] | null {
    const p = this.#req(program, WebGLProgram, "getAttachedShaders");
    if (p === undefined) return null;
    const ids = this.#gl.getAttachedShaders(p);
    return ids === null ? null : ids.map((id) => this.#object(id)).filter((o): o is WebGLShader => o instanceof WebGLShader);
  }

  /** `getUniform`: the value in the JS type of the uniform's GL type (from the active uniform of its name). */
  getUniform(program: WebGLProgram, location: WebGLUniformLocation): unknown {
    const p = this.#req(program, WebGLProgram, "getUniform");
    if (p === undefined) return null;
    if (!(location instanceof WebGLUniformLocation)) throw new TypeError("getUniform: location is not a WebGLUniformLocation");
    if (location._owner !== this.#owner) { this.#error(GL.INVALID_OPERATION); return null; }
    const values = this.#gl.getUniform(p, location._id);
    if (values === null) return null;
    const type = this.#uniformType(p, location._name);
    if (type === undefined) return null;
    if (SAMPLER_TYPES.has(type)) return values.ints[0] ?? null;
    const shape = UNIFORM_SHAPES.get(type);
    if (shape === undefined) return null;
    const pick = shape.read === "f" ? values.floats : shape.read === "u" ? values.uints : values.ints;
    const v = pick.slice(0, shape.n);
    if (v.length < shape.n) return null;
    if (shape.n === 1) return shape.read === "b" ? v[0] !== 0 : v[0];
    if (shape.read === "b") return v.map((x) => x !== 0);
    if (shape.read === "f") return new Float32Array(v);
    if (shape.read === "u") return new Uint32Array(v);
    return new Int32Array(v);
  }

  /** The GL type of the active uniform a location name refers to (`a`, `a[0]` or `a[3]` of an array `a[0]`). */
  #uniformType(program: number, name: string): number | undefined {
    const base = name.replace(/\[\d+\]$/, "");
    const n = this.#gl.getProgramParameter(program, GL.ACTIVE_UNIFORMS) ?? 0;
    for (let i = 0; i < n; i++) {
      const info = this.#gl.getActiveUniform(program, i);
      if (info === null) continue;
      if (info.name === name || info.name.replace(/\[0\]$/, "") === base) return info.type;
    }
    return undefined;
  }

  #uniform(
    location: WebGLUniformLocation | null, n: number, kind: "f" | "i" | "u", data: Float32List | Int32List | Uint32List,
    srcOffset = 0, srcLength = 0,
  ): void {
    if (location === null) return;
    if (!(location instanceof WebGLUniformLocation)) throw new TypeError("uniform: location is not a WebGLUniformLocation");
    if (location._owner !== this.#owner) { this.#error(GL.INVALID_OPERATION); return; }
    if (kind === "f") {
      const v = this.#list(data as Float32List, (a) => Float32Array.from(a), srcOffset, srcLength);
      if (v !== undefined) this.#gl.uniformf(location._id, n, v);
    } else if (kind === "i") {
      const v = this.#list(data as Int32List, (a) => Int32Array.from(a), srcOffset, srcLength);
      if (v !== undefined) this.#gl.uniformi(location._id, n, v);
    } else {
      const v = this.#list(data as Uint32List, (a) => Uint32Array.from(a, (x) => x >>> 0), srcOffset, srcLength);
      if (v !== undefined) this.#gl.uniformui(location._id, n, v);
    }
  }
  uniform1f(l: WebGLUniformLocation | null, x: number): void { this.#uniform(l, 1, "f", [x]); }
  uniform2f(l: WebGLUniformLocation | null, x: number, y: number): void { this.#uniform(l, 2, "f", [x, y]); }
  uniform3f(l: WebGLUniformLocation | null, x: number, y: number, z: number): void { this.#uniform(l, 3, "f", [x, y, z]); }
  uniform4f(l: WebGLUniformLocation | null, x: number, y: number, z: number, w: number): void { this.#uniform(l, 4, "f", [x, y, z, w]); }
  uniform1i(l: WebGLUniformLocation | null, x: number): void { this.#uniform(l, 1, "i", [x]); }
  uniform2i(l: WebGLUniformLocation | null, x: number, y: number): void { this.#uniform(l, 2, "i", [x, y]); }
  uniform3i(l: WebGLUniformLocation | null, x: number, y: number, z: number): void { this.#uniform(l, 3, "i", [x, y, z]); }
  uniform4i(l: WebGLUniformLocation | null, x: number, y: number, z: number, w: number): void { this.#uniform(l, 4, "i", [x, y, z, w]); }
  uniform1ui(l: WebGLUniformLocation | null, x: number): void { this.#uniform(l, 1, "u", [x]); }
  uniform2ui(l: WebGLUniformLocation | null, x: number, y: number): void { this.#uniform(l, 2, "u", [x, y]); }
  uniform3ui(l: WebGLUniformLocation | null, x: number, y: number, z: number): void { this.#uniform(l, 3, "u", [x, y, z]); }
  uniform4ui(l: WebGLUniformLocation | null, x: number, y: number, z: number, w: number): void { this.#uniform(l, 4, "u", [x, y, z, w]); }
  uniform1fv(l: WebGLUniformLocation | null, v: Float32List, o = 0, n = 0): void { this.#uniform(l, 1, "f", v, o, n); }
  uniform2fv(l: WebGLUniformLocation | null, v: Float32List, o = 0, n = 0): void { this.#uniform(l, 2, "f", v, o, n); }
  uniform3fv(l: WebGLUniformLocation | null, v: Float32List, o = 0, n = 0): void { this.#uniform(l, 3, "f", v, o, n); }
  uniform4fv(l: WebGLUniformLocation | null, v: Float32List, o = 0, n = 0): void { this.#uniform(l, 4, "f", v, o, n); }
  uniform1iv(l: WebGLUniformLocation | null, v: Int32List, o = 0, n = 0): void { this.#uniform(l, 1, "i", v, o, n); }
  uniform2iv(l: WebGLUniformLocation | null, v: Int32List, o = 0, n = 0): void { this.#uniform(l, 2, "i", v, o, n); }
  uniform3iv(l: WebGLUniformLocation | null, v: Int32List, o = 0, n = 0): void { this.#uniform(l, 3, "i", v, o, n); }
  uniform4iv(l: WebGLUniformLocation | null, v: Int32List, o = 0, n = 0): void { this.#uniform(l, 4, "i", v, o, n); }
  uniform1uiv(l: WebGLUniformLocation | null, v: Uint32List, o = 0, n = 0): void { this.#uniform(l, 1, "u", v, o, n); }
  uniform2uiv(l: WebGLUniformLocation | null, v: Uint32List, o = 0, n = 0): void { this.#uniform(l, 2, "u", v, o, n); }
  uniform3uiv(l: WebGLUniformLocation | null, v: Uint32List, o = 0, n = 0): void { this.#uniform(l, 3, "u", v, o, n); }
  uniform4uiv(l: WebGLUniformLocation | null, v: Uint32List, o = 0, n = 0): void { this.#uniform(l, 4, "u", v, o, n); }

  #matrix(l: WebGLUniformLocation | null, cols: number, rows: number, transpose: boolean, v: Float32List, o: number, n: number): void {
    if (l === null) return;
    if (!(l instanceof WebGLUniformLocation)) throw new TypeError("uniformMatrix: location is not a WebGLUniformLocation");
    if (l._owner !== this.#owner) { this.#error(GL.INVALID_OPERATION); return; }
    const a = this.#list(v, (x) => Float32Array.from(x), o, n);
    if (a !== undefined) this.#gl.uniformMatrix(l._id, cols, rows, bool(transpose), a);
  }
  uniformMatrix2fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 2, 2, t, v, o, n); }
  uniformMatrix3fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 3, 3, t, v, o, n); }
  uniformMatrix4fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 4, 4, t, v, o, n); }
  uniformMatrix2x3fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 2, 3, t, v, o, n); }
  uniformMatrix2x4fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 2, 4, t, v, o, n); }
  uniformMatrix3x2fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 3, 2, t, v, o, n); }
  uniformMatrix3x4fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 3, 4, t, v, o, n); }
  uniformMatrix4x2fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 4, 2, t, v, o, n); }
  uniformMatrix4x3fv(l: WebGLUniformLocation | null, t: boolean, v: Float32List, o = 0, n = 0): void { this.#matrix(l, 4, 3, t, v, o, n); }

  getUniformBlockIndex(program: WebGLProgram, name: string): number {
    const p = this.#req(program, WebGLProgram, "getUniformBlockIndex");
    return p === undefined ? GL.INVALID_INDEX : this.#gl.getUniformBlockIndex(p, str(name));
  }
  getUniformIndices(program: WebGLProgram, names: readonly string[]): number[] | null {
    const p = this.#req(program, WebGLProgram, "getUniformIndices");
    return p === undefined ? null : this.#gl.getUniformIndices(p, names.map(str));
  }
  getActiveUniforms(program: WebGLProgram, indices: readonly number[], pname: number): unknown[] | null {
    const p = this.#req(program, WebGLProgram, "getActiveUniforms");
    if (p === undefined) return null;
    const v = this.#gl.getActiveUniforms(p, Uint32Array.from(indices), pname);
    if (v === null) return null;
    if (pname === GL.UNIFORM_IS_ROW_MAJOR) return v.map((x) => x !== 0);
    if (pname === GL.UNIFORM_TYPE) return v.map((x) => x >>> 0);
    return v;
  }
  getActiveUniformBlockParameter(program: WebGLProgram, index: number, pname: number): unknown {
    const p = this.#req(program, WebGLProgram, "getActiveUniformBlockParameter");
    if (p === undefined) return null;
    switch (pname) {
      case GL.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES: {
        const n = this.#gl.getActiveUniformBlockParameter(p, index, GL.UNIFORM_BLOCK_ACTIVE_UNIFORMS, 1)?.[0] ?? 0;
        if (n === 0) return new Uint32Array(0);
        const v = this.#gl.getActiveUniformBlockParameter(p, index, pname, n);
        return v === null ? null : new Uint32Array(v);
      }
      case GL.UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER: case GL.UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER: {
        const v = this.#gl.getActiveUniformBlockParameter(p, index, pname, 1);
        return v === null ? null : v[0] !== 0;
      }
      case GL.UNIFORM_BLOCK_BINDING: case GL.UNIFORM_BLOCK_DATA_SIZE: case GL.UNIFORM_BLOCK_ACTIVE_UNIFORMS:
        return this.#gl.getActiveUniformBlockParameter(p, index, pname, 1)?.[0] ?? null;
      default:
        this.#error(GL.INVALID_ENUM);
        return null;
    }
  }
  getActiveUniformBlockName(program: WebGLProgram, index: number): string | null {
    const p = this.#req(program, WebGLProgram, "getActiveUniformBlockName");
    return p === undefined ? null : this.#gl.getActiveUniformBlockName(p, index);
  }
  uniformBlockBinding(program: WebGLProgram, index: number, binding: number): void {
    const p = this.#req(program, WebGLProgram, "uniformBlockBinding");
    if (p !== undefined) this.#gl.uniformBlockBinding(p, index, binding);
  }
  transformFeedbackVaryings(program: WebGLProgram, varyings: readonly string[], mode: number): void {
    const p = this.#req(program, WebGLProgram, "transformFeedbackVaryings");
    if (p !== undefined) this.#gl.transformFeedbackVaryings(p, varyings.map(str), mode);
  }

  // --- queries, syncs, transform feedback --------------------------------------------------------

  /** Marks `id` as made in this task and schedules the next epoch (the task boundary). */
  #madeNow(id: number): void {
    this.#madeAt.set(id, this.#epoch);
    if (!this.#epochScheduled) {
      this.#epochScheduled = true;
      setImmediate(() => {
        this.#epoch++;
        this.#epochScheduled = false;
        // Every result made before this boundary is now available (`#available` of an absent id is true); the
        // commands before it are flushed, so the GPU signals them without a later call (Oxtrope's choice: a
        // scene that polls a sync across tasks sees it complete).
        this.#madeAt.clear();
        try {
          this.#gl.flush();
        } catch {
          // The session ended in the meantime.
        }
      });
    }
  }

  #available(id: number): boolean {
    const at = this.#madeAt.get(id);
    return at === undefined || at < this.#epoch;
  }

  beginQuery(target: number, query: WebGLQuery): void {
    const id = this.#req(query, WebGLQuery, "beginQuery");
    if (id !== undefined && this.#gl.beginQuery(target, id)) this.#hold(this.#bound, target, query);
  }
  endQuery(target: number): void {
    const current = this.#gl.getQuery(target, GL.CURRENT_QUERY);
    if (!this.#gl.endQuery(target)) return;
    this.#bound.delete(target);
    if (current !== null && current !== 0) this.#madeNow(current);
  }
  getQuery(target: number, pname: number): WebGLQuery | null {
    if (pname !== GL.CURRENT_QUERY) { this.#error(GL.INVALID_ENUM); return null; }
    return this.#object(this.#gl.getQuery(target, pname)) as WebGLQuery | null;
  }
  getQueryParameter(query: WebGLQuery, pname: number): unknown {
    const id = this.#req(query, WebGLQuery, "getQueryParameter");
    if (id === undefined) return null;
    if (pname !== GL.QUERY_RESULT && pname !== GL.QUERY_RESULT_AVAILABLE) { this.#error(GL.INVALID_ENUM); return null; }
    if (pname === GL.QUERY_RESULT_AVAILABLE) {
      if (!this.#available(id)) {
        // The validation of an active or never-begun query still applies.
        return this.#gl.getQueryParameter(id, pname) === null ? null : false;
      }
      const v = this.#gl.getQueryParameter(id, pname);
      return v === null ? null : v !== 0;
    }
    return this.#gl.getQueryParameter(id, pname);
  }

  fenceSync(condition: number, flags: number): WebGLSync | null {
    const id = this.#gl.fenceSync(condition, flags);
    const s = this.#make(KIND.Sync, id);
    if (s !== null) this.#madeNow(id);
    return s;
  }
  clientWaitSync(sync: WebGLSync, flags: number, timeout: number): number {
    const id = this.#req(sync, WebGLSync, "clientWaitSync");
    if (id === undefined) return GL.WAIT_FAILED;
    if (timeout > MAX_CLIENT_WAIT_TIMEOUT) { this.#error(GL.INVALID_OPERATION); return GL.WAIT_FAILED; }
    if (!this.#available(id)) {
      if ((flags & ~GL.SYNC_FLUSH_COMMANDS_BIT) !== 0) { this.#error(GL.INVALID_VALUE); return GL.WAIT_FAILED; }
      return GL.TIMEOUT_EXPIRED;
    }
    return this.#gl.clientWaitSync(id, flags, timeout);
  }
  waitSync(sync: WebGLSync, flags: number, timeout: number): void {
    const id = this.#req(sync, WebGLSync, "waitSync");
    if (id !== undefined) this.#gl.waitSync(id, flags, timeout);
  }
  getSyncParameter(sync: WebGLSync, pname: number): unknown {
    const id = this.#req(sync, WebGLSync, "getSyncParameter");
    if (id === undefined) return null;
    switch (pname) {
      case GL.SYNC_STATUS:
        if (!this.#available(id)) return this.#gl.getSyncParameter(id, pname) === null ? null : GL.UNSIGNALED;
        return this.#gl.getSyncParameter(id, pname);
      case GL.OBJECT_TYPE: case GL.SYNC_CONDITION: case GL.SYNC_FLAGS:
        return this.#gl.getSyncParameter(id, pname);
      default:
        this.#error(GL.INVALID_ENUM);
        return null;
    }
  }

  bindTransformFeedback(target: number, tf: WebGLTransformFeedback | null): void {
    const id = this.#id(tf, WebGLTransformFeedback, "bindTransformFeedback");
    if (id !== undefined && this.#gl.bindTransformFeedback(target, id)) this.#hold(this.#bound, GL.TRANSFORM_FEEDBACK_BINDING, tf);
  }
  beginTransformFeedback(mode: number): void {
    if (this.#gl.beginTransformFeedback(mode)) {
      this.#hold(this.#bound, HOLD_ACTIVE_TRANSFORM_FEEDBACK, this.#bound.get(GL.TRANSFORM_FEEDBACK_BINDING));
    }
  }
  endTransformFeedback(): void {
    if (this.#gl.endTransformFeedback()) this.#bound.delete(HOLD_ACTIVE_TRANSFORM_FEEDBACK);
  }
  pauseTransformFeedback(): void { this.#gl.pauseTransformFeedback(); }
  resumeTransformFeedback(): void { this.#gl.resumeTransformFeedback(); }
}

// The IDL constants on the prototype and the constructor (WebGL 1.0 §5.14: both carry them).
for (const [name, value] of Object.entries(GL)) {
  Object.defineProperty(WebGL2RenderingContext.prototype, name, { value, enumerable: true });
  Object.defineProperty(WebGL2RenderingContext, name, { value, enumerable: true });
}

// WebIDL argument conversion of every built method (generated from the IDL, idl.ts): the argument count, overload
// resolution and each argument's type, before the method runs.
{
  const proto = WebGL2RenderingContext.prototype as unknown as Record<string, Op>;
  for (const [name, wrap] of Object.entries(CONTEXT_CONVERSIONS)) {
    const method = proto[name];
    if (name in NOT_BUILT || typeof method !== "function") continue;
    Object.defineProperty(proto, name, { value: wrap(method), writable: true, configurable: true });
  }
}

// The methods of the surface not built yet: `OX_USAGE` naming the method.
for (const [name, deferral] of Object.entries(NOT_BUILT)) {
  Object.defineProperty(WebGL2RenderingContext.prototype, name, {
    value(): never {
      throw usageError(`WebGL2RenderingContext.${name} is not supported yet (${deferral})`);
    },
    writable: true,
    configurable: true,
  });
}

/** The surface check: every IDL method is defined (built, or `OX_USAGE`), so the class is never short of one. */
export const missingMethods = (): string[] =>
  CONTEXT_METHODS.filter((m) => typeof (WebGL2RenderingContext.prototype as unknown as Record<string, unknown>)[m] !== "function");

/** `--gl-trace` formatting of one value. */
const traceValue = (v: unknown): string => {
  if (v === null || v === undefined) return String(v);
  if (typeof v === "number") return Number.isInteger(v) && v >= 0x100 ? `0x${v.toString(16)}` : String(v);
  if (typeof v === "string") return JSON.stringify(v.length > 60 ? `${v.slice(0, 60)}…(${String(v.length)})` : v);
  if (typeof v === "boolean") return String(v);
  if (isView(v)) return `${v.constructor.name}(${String(v.byteLength / elementSize(v))})`;
  if (Array.isArray(v)) return `[${v.length > 8 ? `${String(v.length)} items` : v.map(traceValue).join(", ")}]`;
  if (v instanceof WebGLObject) return `${v.constructor.name}#${String(v._id)}`;
  if (v instanceof WebGLUniformLocation) return `WebGLUniformLocation#${String(v._id)}`;
  if (typeof v === "object") return v.constructor.name;
  return typeof v;
};

/**
 * `--gl-trace`: every method of `ctx` the scene calls logs `name(args) = result` and the GL error after it; a method
 * one of them calls on the context itself (`this.getParameter`) is part of the outer call, not a line.
 */
function traceAll(ctx: WebGL2RenderingContext, binding: WebGl2Binding): void {
  const proto = WebGL2RenderingContext.prototype as unknown as Record<string, unknown>;
  const target = ctx as unknown as Record<string, unknown>;
  let depth = 0;
  for (const name of [...CONTEXT_METHODS, "getExtension", "getSupportedExtensions"]) {
    const method = proto[name];
    if (typeof method !== "function") continue;
    Object.defineProperty(target, name, {
      value(this: WebGL2RenderingContext, ...args: unknown[]): unknown {
        if (depth > 0) return (method as (...a: unknown[]) => unknown).apply(this, args);
        let result: unknown;
        depth++;
        try {
          result = (method as (...a: unknown[]) => unknown).apply(this, args);
        } finally {
          depth--;
          const shown = result === undefined ? "" : ` = ${traceValue(result)}`;
          // A `delete*` after the session left `Configured` did nothing and must not throw: no trace line.
          if (!(name.startsWith("delete") && binding.deletesIgnored())) {
            binding.trace(`${name}(${args.map(traceValue).join(", ")})${shown}`);
          }
        }
        return result;
      },
      writable: true,
      configurable: true,
    });
  }
}

export {
  WebGLActiveInfo, WebGLBuffer, WebGLFramebuffer, WebGLObject, WebGLProgram, WebGLQuery, WebGLRenderbuffer, WebGLSampler,
  WebGLShader, WebGLShaderPrecisionFormat, WebGLSync, WebGLTexture, WebGLTransformFeedback, WebGLUniformLocation,
  WebGLVertexArrayObject,
};
