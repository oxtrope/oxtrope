// WebGL object handles: JS objects with an `_id` that the native binding maps to a GL name; an id is never reused in a
// session. The kinds match `oxtrope_gpu::macos::webgl::Kind`.

export const KIND = {
  Buffer: 1,
  Texture: 2,
  Framebuffer: 3,
  Renderbuffer: 4,
  Program: 5,
  Shader: 6,
  VertexArray: 7,
  Query: 8,
  Sampler: 9,
  TransformFeedback: 10,
  Sync: 11,
  UniformLocation: 12,
} as const;

/** The context a handle belongs to: a handle of another context is `INVALID_OPERATION` (WebGL §5.14). */
export interface HandleOwner {
  readonly _owner: symbol;
}

/** Only the context makes these objects: `new WebGLBuffer()` from a scene is a `TypeError` (WebIDL: the interfaces
 * have no constructor). */
export const TOKEN = Symbol("WebGL object");

const check = (token: symbol): void => {
  if (token !== TOKEN) throw new TypeError("Illegal constructor");
};

export class WebGLObject {
  /** The native handle id. */
  readonly _id: number;
  readonly _owner: symbol;
  constructor(token: symbol, id: number, owner: symbol) {
    check(token);
    this._id = id;
    this._owner = owner;
  }
}

export class WebGLBuffer extends WebGLObject {}
export class WebGLTexture extends WebGLObject {}
export class WebGLFramebuffer extends WebGLObject {}
export class WebGLRenderbuffer extends WebGLObject {}
export class WebGLProgram extends WebGLObject {}
export class WebGLShader extends WebGLObject {}
export class WebGLVertexArrayObject extends WebGLObject {}
export class WebGLQuery extends WebGLObject {}
export class WebGLSampler extends WebGLObject {}
export class WebGLTransformFeedback extends WebGLObject {}
export class WebGLSync extends WebGLObject {}

export class WebGLUniformLocation {
  readonly _id: number;
  readonly _owner: symbol;
  /** The name it was asked by, for `getUniform` (which reads its type from `getActiveUniform`). */
  readonly _name: string;
  /** Its program, held while the location is (a location keeps its program's GL object). */
  readonly _program: WebGLObject;
  constructor(token: symbol, id: number, owner: symbol, name: string, program: WebGLObject) {
    check(token);
    this._id = id;
    this._owner = owner;
    this._name = name;
    this._program = program;
  }
}

export class WebGLActiveInfo {
  readonly size: number;
  readonly type: number;
  readonly name: string;
  constructor(token: symbol, size: number, type: number, name: string) {
    check(token);
    this.size = size;
    this.type = type;
    this.name = name;
  }
}

export class WebGLShaderPrecisionFormat {
  readonly rangeMin: number;
  readonly rangeMax: number;
  readonly precision: number;
  constructor(token: symbol, rangeMin: number, rangeMax: number, precision: number) {
    check(token);
    this.rangeMin = rangeMin;
    this.rangeMax = rangeMax;
    this.precision = precision;
  }
}

/** The handle class and kind of each object type, by kind. */
export const CLASSES = {
  [KIND.Buffer]: WebGLBuffer,
  [KIND.Texture]: WebGLTexture,
  [KIND.Framebuffer]: WebGLFramebuffer,
  [KIND.Renderbuffer]: WebGLRenderbuffer,
  [KIND.Program]: WebGLProgram,
  [KIND.Shader]: WebGLShader,
  [KIND.VertexArray]: WebGLVertexArrayObject,
  [KIND.Query]: WebGLQuery,
  [KIND.Sampler]: WebGLSampler,
  [KIND.TransformFeedback]: WebGLTransformFeedback,
  [KIND.Sync]: WebGLSync,
} as const;

export type ObjectKind = keyof typeof CLASSES;
