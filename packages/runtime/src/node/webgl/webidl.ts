// The WebIDL argument conversions of the context's methods (WebIDL §3.2 "JavaScript type mapping"), used by the
// wrappers that scripts/webgl/gen-webgl-idl.mjs generates into idl.ts from the WebGL IDL: every argument reaches a method in
// its IDL type, or the call throws a `TypeError` before any GL work. The integer conversions are the plain ones (no
// `[EnforceRange]`/`[Clamp]` in the WebGL IDL): modulo 2^n of the truncated number, NaN and the infinities as 0.
// Strings and BigInts convert as ECMAScript `ToNumber` does (a BigInt or a Symbol is a `TypeError`).

import { BareImage } from "../images.ts";
import { skiaCanvas } from "../skia.ts";

/** A method as the wrappers see it. */
export type Op = (this: unknown, ...args: unknown[]) => unknown;

/** ECMAScript `ToNumber` (`valueOf`/`toString` of objects; a BigInt or a Symbol throws a `TypeError`). The cast only
 * lets unary `+` take an unknown value. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion
const toNumber = (v: unknown): number => +(v as number);

const TWO_63 = 2 ** 63;
const TWO_64 = 2 ** 64;

export const arity = (method: string, required: number, given: number): TypeError =>
  new TypeError(`${method}: ${String(required)} argument(s) required, but only ${String(given)} present`);

const fail = (method: string, index: number, what: string): TypeError =>
  new TypeError(`${method}: argument ${String(index + 1)} is not ${what}`);

/** `long long` (`GLintptr`, `GLsizeiptr`, `GLint64`). */
export const ll = (v: unknown): number => {
  const n = toNumber(v);
  if (!Number.isFinite(n)) return 0;
  const t = Math.trunc(n);
  if (t >= -TWO_63 && t < TWO_63) return t + 0;
  return Number(BigInt.asIntN(64, BigInt(t)));
};

/** `unsigned long long` (`GLuint64`, `srcOffset`, `dstOffset`): a negative value is a huge one. */
export const ull = (v: unknown): number => {
  const n = toNumber(v);
  if (!Number.isFinite(n)) return 0;
  const t = Math.trunc(n);
  if (t >= 0 && t < TWO_64) return t + 0;
  return Number(BigInt.asUintN(64, BigInt(t)));
};

/** `long` (`GLint`, `GLsizei`). */
export const i32 = (v: unknown): number => (v as number) | 0;
/** `unsigned long` (`GLenum`, `GLuint`, `GLbitfield`). */
export const u32 = (v: unknown): number => (v as number) >>> 0;
/** `unrestricted float` (`GLfloat`, `GLclampf`). */
export const f32 = toNumber;

/** `DOMString`. */
export const str = (v: unknown): string => {
  if (typeof v === "symbol") throw new TypeError("Cannot convert a Symbol value to a string");
  return String(v);
};

const isObject = (v: unknown): v is object => (typeof v === "object" && v !== null) || typeof v === "function";

/** `sequence<T>`: any iterable object, each element converted. */
export const seq = <T>(v: unknown, conv: (x: unknown) => T, method: string, index: number): T[] => {
  if (!isObject(v) || typeof (v as Partial<Iterable<unknown>>)[Symbol.iterator] !== "function") {
    throw fail(method, index, "a sequence");
  }
  return Array.from(v as Iterable<unknown>, conv);
};

type TypedArrayClass = Float32ArrayConstructor | Int32ArrayConstructor | Uint32ArrayConstructor;

/** `(T or sequence<E>)` (`Float32List`, `Int32List`, `Uint32List`): the typed array as it is (of any realm), any
 * other iterable (another typed array too) converted as the sequence. */
export const list = (
  v: unknown, cls: TypedArrayClass, conv: (x: unknown) => number, method: string, index: number,
): Float32Array | Int32Array | Uint32Array | number[] => {
  if (v instanceof cls) return v;
  if (ArrayBuffer.isView(v) && Object.prototype.toString.call(v) === `[object ${cls.name}]`) {
    return v as Float32Array | Int32Array | Uint32Array;
  }
  return seq(v, conv, method, index);
};

/** An `ArrayBuffer` or `SharedArrayBuffer` of any realm. */
export const isBufferObject = (v: unknown): boolean => {
  const tag = Object.prototype.toString.call(v);
  return tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]";
};

/** `[AllowShared] ArrayBufferView`, nullable or not. */
export const view = (v: unknown, nullable: boolean, method: string, index: number): ArrayBufferView | null => {
  if (ArrayBuffer.isView(v)) return v;
  if (nullable && (v === null || v === undefined)) return null;
  throw fail(method, index, "an ArrayBufferView");
};

/** `AllowSharedBufferSource`, nullable or not. */
export const source = (v: unknown, nullable: boolean, method: string, index: number): ArrayBufferView | ArrayBuffer | null => {
  if (ArrayBuffer.isView(v) || isBufferObject(v)) return v as ArrayBufferView | ArrayBuffer;
  if (nullable && (v === null || v === undefined)) return null;
  throw fail(method, index, "an ArrayBuffer or ArrayBufferView");
};

/** An interface type (`WebGLBuffer`, `WebGLUniformLocation`, …), nullable or not. */
export const obj = (
  v: unknown, cls: abstract new (...args: never[]) => object, nullable: boolean, method: string, index: number,
): object | null => {
  if (v instanceof cls) return v;
  if (nullable && (v === null || v === undefined)) return null;
  throw fail(method, index, `a ${cls.name}`);
};

/**
 * `TexImageSource` (WebGL 1.0 IDL): of the union's interfaces Oxtrope has `HTMLImageElement` (`BareImage`),
 * `HTMLCanvasElement` (a `skia-canvas` canvas) and `ImageData`; `ImageBitmap`, `HTMLVideoElement`, `OffscreenCanvas`
 * and `VideoFrame` do not exist in it, so no value is one.
 */
export const isTexImageSource = (v: unknown): boolean => {
  if (v instanceof BareImage) return true;
  if (!isObject(v) || ArrayBuffer.isView(v)) return false;
  const skia = skiaCanvas();
  return v instanceof skia.Canvas || v instanceof skia.ImageData;
};

/** `TexImageSource` (not nullable): a `TypeError` for any other value, `null` included. */
export const texSource = (v: unknown, method: string, index: number): object => {
  if (isTexImageSource(v)) return v as object;
  throw fail(method, index, "a TexImageSource (a BareImage, a canvas or an ImageData)");
};
