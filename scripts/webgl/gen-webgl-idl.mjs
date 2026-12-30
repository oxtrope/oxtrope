// Writes packages/runtime/src/node/webgl/idl.ts: the constants and method names of `WebGL2RenderingContext`
// (WebGL 1.0 + 2.0 IDL) and of the extensions on Oxtrope's fixed list, and for every method the wrapper that converts
// its arguments by the IDL (WebIDL overload resolution, the argument count check and each argument's conversion;
// helpers in webgl/webidl.ts), from the Khronos WebGL repository at the revision of scripts/webgl/webgl-cts.json (the CTS
// checkout of scripts/webgl/fetch-webgl-cts.sh). The binding defines every method of the list; one it has not built throws
// `OX_USAGE` naming it.
//
//   node scripts/webgl/gen-webgl-idl.mjs > packages/runtime/src/node/webgl/idl.ts
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";

/** @type {unknown} */
const pin = JSON.parse(readFileSync(new URL("webgl-cts.json", import.meta.url), "utf8"));
const PIN = /** @type {{ commit: string }} */ (pin);
const ROOT = process.env.OXTROPE_WEBGL_CTS ?? join(homedir(), ".cache/oxtrope-webgl-cts", PIN.commit);

/**
 * The fixed list: the extensions three r186 asks for that ANGLE Metal has, minus `WEBGL_multisampled_render_to_texture`
 * (with it three.js would switch its multisampled render targets to another path). Order: three's
 * `WebGLExtensions.init`, then on use.
 */
const EXTENSIONS = [
  "EXT_color_buffer_float",
  "WEBGL_clip_cull_distance",
  "OES_texture_float_linear",
  "EXT_color_buffer_half_float",
  "WEBGL_render_shared_exponent",
  "EXT_texture_filter_anisotropic",
  "KHR_parallel_shader_compile",
  "WEBGL_multi_draw",
  "EXT_clip_control",
  "EXT_texture_norm16",
  "WEBGL_compressed_texture_astc",
  "WEBGL_compressed_texture_etc",
  "WEBGL_compressed_texture_pvrtc",
  "WEBGL_compressed_texture_s3tc",
  "WEBGL_compressed_texture_s3tc_srgb",
  "EXT_texture_compression_bptc",
  "EXT_texture_compression_rgtc",
];

/** @param {string} s */
const decode = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
/** @param {string} s */
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** The bodies of the named interfaces or mixins of an IDL text.
 * @param {string} idl
 * @param {readonly string[]} names
 * @returns {string} */
function bodies(idl, names) {
  /** @type {string[]} */
  const out = [];
  for (const name of names) {
    const m = new RegExp(`interface (?:mixin )?${name}\\b[^{]*\\{([\\s\\S]*?)\\n?\\s*\\};`).exec(idl);
    if (!m) throw new Error(`no interface ${name}`);
    out.push(m[1] ?? "");
  }
  return out.join("\n");
}

/** @param {string} body
 * @returns {Record<string, number>} */
function constants(body) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const m of body.matchAll(/const\s+\w+\s+(\w+)\s*=\s*(0x[0-9A-Fa-f]+|-?\d+)\s*;/g)) out[m[1] ?? ""] = Number(m[2]);
  return out;
}

/** @param {string} body
 * @returns {string[]} */
function methods(body) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const statement of body.split(";")) {
    const s = statement.replace(/\s+/g, " ").trim();
    if (s === "" || s.startsWith("const ") || /\battribute\b/.test(s)) continue;
    const m = /(\w+)\s*\(/.exec(s.replace(/\[[^\]]*\]/g, ""));
    if (m?.[1] !== undefined) out.add(m[1]);
  }
  return [...out];
}

// --- the argument conversions --------------------------------------------------------------------------------------

/** @typedef {{ type: string, nullable: boolean, optional: boolean }} Param */
/** @typedef {{ name: string, params: Param[] }} Operation */

/** Splits at top-level commas.
 * @param {string} s
 * @returns {string[]} */
function splitTop(s) {
  /** @type {string[]} */
  const out = [];
  let depth = 0;
  let cur = "";
  for (const c of s) {
    if (c === "(" || c === "<" || c === "[") depth++;
    if (c === ")" || c === ">" || c === "]") depth--;
    if (c === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else {
      cur += c;
    }
  }
  if (cur.trim() !== "") out.push(cur);
  return out;
}

/** @param {string} s */
const stripAttrs = (s) => s.replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").replace(/\( /g, "(").trim();

/** The operations of an interface body.
 * @param {string} body
 * @returns {Operation[]} */
function operations(body) {
  /** @type {Operation[]} */
  const out = [];
  for (const statement of body.split(";")) {
    const s = statement.replace(/\s+/g, " ").trim().replace(/^\[[^\]]*\]\s*/, "");
    if (s === "" || s.startsWith("const ") || /\battribute\b/.test(s) || s.startsWith("typedef ")) continue;
    const m = /^(.+?)\s+(\w+)\s*\((.*)\)$/.exec(s);
    if (!m) continue;
    const params = splitTop(m[3] ?? "").map((raw) => {
      let p = raw.replace(/=.*$/, "").trim();
      const optional = p.startsWith("optional ");
      if (optional) p = p.slice("optional ".length);
      p = stripAttrs(p);
      const type = p.replace(/\s+\w+$/, "").trim();
      const nullable = type.endsWith("?");
      return { type: nullable ? type.slice(0, -1).trim() : type, nullable, optional };
    });
    out.push({ name: m[2] ?? "", params });
  }
  return out;
}

const INT = {
  GLenum: "u32", GLuint: "u32", GLbitfield: "u32", "unsigned long": "u32",
  GLint: "i32", GLsizei: "i32", long: "i32",
  GLintptr: "ll", GLsizeiptr: "ll", GLint64: "ll", "long long": "ll",
  GLuint64: "ull", "unsigned long long": "ull",
  GLfloat: "f32", GLclampf: "f32", "unrestricted float": "f32", float: "f32",
};
/** @type {Record<string, [string, string]>} */
const LISTS = {
  Float32List: ["Float32Array", "f32"], Int32List: ["Int32Array", "i32"], Uint32List: ["Uint32Array", "u32"],
};

/** The list form of a type: `[typed array, element conversion]`, or undefined.
 * @param {string} type
 * @returns {[string, string] | undefined} */
function listOf(type) {
  const named = LISTS[type];
  if (named) return named;
  const m = /^\((\w+Array) or sequence<(\w+)>\)$/.exec(type);
  if (!m) return undefined;
  const conv = /** @type {Record<string, string>} */ (INT)[m[2] ?? ""];
  if (conv === undefined) throw new Error(`list element ${type}`);
  return [m[1] ?? "", conv];
}

/** The overload-resolution category of a type (WebIDL §3.6 "distinguishable"). */
/** @param {string} type */
function category(type) {
  if (type in INT) return "number";
  if (type === "ArrayBufferView") return "view";
  if (type === "AllowSharedBufferSource") return "source";
  if (type === "TexImageSource") return "texsource";
  return type;
}

/** The conversion of one argument expression.
 * @param {Param} p
 * @param {string} e
 * @param {string} method
 * @param {number} i
 * @returns {string} */
function conv(p, e, method, i) {
  const where = `${JSON.stringify(method)}, ${String(i)}`;
  const int = /** @type {Record<string, string>} */ (INT)[p.type];
  let out;
  if (int !== undefined) out = `${int}(${e})`;
  else if (p.type === "GLboolean" || p.type === "boolean") out = `!!${e}`;
  else if (p.type === "DOMString") out = `str(${e})`;
  else if (p.type === "ArrayBufferView") out = `view(${e}, ${String(p.nullable)}, ${where})`;
  else if (p.type === "AllowSharedBufferSource") out = `source(${e}, ${String(p.nullable)}, ${where})`;
  else if (p.type === "TexImageSource") out = `texSource(${e}, ${where})`;
  else if (/^WebGL\w+$/.test(p.type)) out = `obj(${e}, ${p.type}, ${String(p.nullable)}, ${where})`;
  else if (p.type === "any" || p.type === "object") out = e;
  else {
    const seq = /^sequence<(\w+)>$/.exec(p.type);
    const l = listOf(p.type);
    if (seq) {
      const c = seq[1] === "DOMString" ? "str" : /** @type {Record<string, string>} */ (INT)[seq[1] ?? ""];
      if (c === undefined) throw new Error(`${method}: sequence of ${p.type}`);
      out = `seq(${e}, ${c}, ${where})`;
    } else if (l) {
      out = `list(${e}, ${l[0]}, ${l[1]}, ${where})`;
    } else {
      throw new Error(`${method}: no conversion for ${p.type}`);
    }
  }
  if (p.nullable && (int !== undefined || out.startsWith("str(") || out.startsWith("seq(") || out.startsWith("list("))) {
    out = `${e} === null ? null : ${out}`;
  }
  return p.optional ? `${e} === undefined ? undefined : ${out}` : out;
}

/** The call of one overload with `count` arguments converted (an absent optional one stays `undefined`).
 * @param {Operation} op
 * @param {string} method */
const call = (op, method) =>
  `f.call(this${op.params.map((p, i) => `, ${conv({ ...p, optional: p.optional || i >= required(op) }, `a${String(i)}`, method, i)}`).join("")})`;

/** @param {Operation} op */
function required(op) {
  let n = 0;
  while (n < op.params.length && !(op.params[n]?.optional ?? true)) n++;
  return n;
}

/** The test that picks `op` at the distinguishing index `d`; undefined for the numeric fallback.
 * @param {Operation} op
 * @param {number} d */
function pick(op, d) {
  const p = op.params[d];
  if (p === undefined) throw new Error(`${op.name}: no argument ${String(d)}`);
  const a = `a${String(d)}`;
  const nul = p.nullable ? ` || ${a} === null || ${a} === undefined` : "";
  switch (category(p.type)) {
    case "view": return `ArrayBuffer.isView(${a})${nul}`;
    case "source": return `ArrayBuffer.isView(${a}) || isBufferObject(${a})${nul}`;
    case "texsource": return `isTexImageSource(${a})`;
    case "number": return undefined;
    default: throw new Error(`${op.name}: cannot distinguish ${p.type}`);
  }
}

/** The wrapper source of one method, or undefined when it has no arguments.
 * @param {string} method
 * @param {Operation[]} ops */
function wrapper(method, ops) {
  const max = Math.max(...ops.map((op) => op.params.length));
  if (max === 0) return undefined;
  const min = Math.min(...ops.map(required));
  /** @type {{ hi: number, ops: Operation[] }[]} */
  const groups = [];
  for (let n = min; n <= max; n++) {
    const set = ops.filter((op) => required(op) <= n && n <= op.params.length);
    const last = groups.at(-1);
    if (last && last.ops.length === set.length && last.ops.every((o, k) => o === set[k])) last.hi = n;
    else groups.push({ hi: n, ops: set });
  }
  const args = Array.from({ length: max }, (_, i) => `a${String(i)}: unknown`).join(", ");
  const body = [];
  if (min > 0) body.push(`const n = arguments.length;`, `if (n < ${String(min)}) throw arity(${JSON.stringify(method)}, ${String(min)}, n);`);
  groups.forEach((g, k) => {
    const lines = [];
    if (g.ops.length === 0) {
      // WebIDL overload resolution: no overload takes this many arguments.
      lines.push(`throw new TypeError(${JSON.stringify(`${method}: no overload takes `)} + String(n) + " arguments");`);
    } else if (g.ops.length === 1) {
      lines.push(`return ${call(/** @type {Operation} */ (g.ops[0]), method)};`);
    } else {
      const first = /** @type {Operation} */ (g.ops[0]);
      let d = 0;
      while (g.ops.every((o) => category(o.params[d]?.type ?? "") === category(first.params[d]?.type ?? ""))) d++;
      const sorted = [...g.ops].sort((x, y) => Number(pick(x, d) === undefined) - Number(pick(y, d) === undefined));
      sorted.forEach((op, j) => {
        const test = pick(op, d);
        if (test !== undefined && j < sorted.length - 1) lines.push(`if (${test}) return ${call(op, method)};`);
        else lines.push(`return ${call(op, method)};`);
      });
    }
    if (k < groups.length - 1) body.push(`if (n <= ${String(g.hi)}) {`, ...lines.map((l) => `  ${l}`), `}`);
    else body.push(...lines);
  });
  return [
    `  ${method}: (f: Op): Op => function (this: unknown, ${args}): unknown {`,
    ...body.map((l) => `    ${l}`),
    `  },`,
  ].join("\n");
}

/** @param {Operation[]} ops
 * @returns {string[]} */
function wrappers(ops) {
  /** @type {Map<string, Operation[]>} */
  const byName = new Map();
  for (const op of ops) byName.set(op.name, [...(byName.get(op.name) ?? []), op]);
  return [...byName.keys()].sort().flatMap((name) => wrapper(name, byName.get(name) ?? []) ?? []);
}

const webgl1 = stripComments(readFileSync(join(ROOT, "specs/latest/1.0/webgl.idl"), "utf8"));
const webgl2 = stripComments(readFileSync(join(ROOT, "specs/latest/2.0/webgl2.idl"), "utf8"));
const base = bodies(webgl1, ["WebGLRenderingContextBase"]);
const base2 = bodies(webgl2, ["WebGL2RenderingContextBase"]);
const overloads2 = bodies(webgl2, ["WebGL2RenderingContextOverloads"]);

const contextConstants = { ...constants(base), ...constants(base2) };
const contextMethods = [...new Set([...methods(base), ...methods(base2), ...methods(overloads2)])].sort();

const contextWrappers = wrappers([...operations(base), ...operations(base2), ...operations(overloads2)]);

/** @type {Record<string, { constants: Record<string, number>, methods: string[] }>} */
const extensions = {};
/** @type {Record<string, string[]>} */
const extensionWrappers = {};
for (const name of EXTENSIONS) {
  const xml = readFileSync(join(ROOT, "extensions", name, "extension.xml"), "utf8");
  const idl = /<idl[^>]*>([\s\S]*?)<\/idl>/.exec(xml);
  if (!idl) throw new Error(`${name}: no <idl>`);
  const body = bodies(stripComments(decode(idl[1] ?? "")), [name]);
  extensions[name] = { constants: constants(body), methods: methods(body) };
  extensionWrappers[name] = wrappers(operations(body));
}

const lines = [
  "// Generated by scripts/webgl/gen-webgl-idl.mjs from the Khronos WebGL repository at",
  `// ${PIN.commit} (scripts/webgl/webgl-cts.json); do not edit.`,
  "",
  "import {",
  "  WebGLBuffer, WebGLFramebuffer, WebGLProgram, WebGLQuery, WebGLRenderbuffer, WebGLSampler, WebGLShader, WebGLSync,",
  "  WebGLTexture, WebGLTransformFeedback, WebGLUniformLocation, WebGLVertexArrayObject,",
  "} from \"./objects.ts\";",
  "import {\n  arity, f32, i32, isBufferObject, isTexImageSource, list, ll, obj, seq, source, str, texSource, u32, ull, view, type Op,\n} from \"./webidl.ts\";",
  "",
  "/** The constants of `WebGL2RenderingContext` (WebGL 1.0 and 2.0 IDL). */",
  `export const CONTEXT_CONSTANTS = ${JSON.stringify(contextConstants, null, 2)} as const;`,
  "",
  "/** The constants' types on the context and its class (WebGL 1.0 §5.14: both carry them); the values are set",
  " * on the prototype and the constructor by `context.ts`. */",
  "export class WebGL2Constants {",
  ...Object.entries(contextConstants).flatMap(([k, v]) => [`  declare readonly ${k}: ${String(v)};`, `  declare static readonly ${k}: ${String(v)};`]),
  "}",
  "",
  "/** Every method of `WebGL2RenderingContext` (WebGL 1.0 and 2.0 IDL), sorted. */",
  `export const CONTEXT_METHODS: readonly string[] = ${JSON.stringify(contextMethods, null, 2)};`,
  "",
  "/** The fixed extension list with each extension's constants and methods. */",
  `export const EXTENSIONS: Readonly<Record<string, { readonly constants: Readonly<Record<string, number>>; readonly methods: readonly string[] }>> = ${JSON.stringify(extensions, null, 2)};`,
  "",
  "/** Per method of the context, the wrapper converting its arguments by the IDL (WebIDL overload resolution, the",
  " * argument count, each argument's type); methods without arguments have none. */",
  "export const CONTEXT_CONVERSIONS: Readonly<Record<string, (f: Op) => Op>> = {",
  ...contextWrappers,
  "};",
  "",
  "/** The same per extension method. */",
  "export const EXTENSION_CONVERSIONS: Readonly<Record<string, Readonly<Record<string, (f: Op) => Op>>>> = {",
  ...Object.entries(extensionWrappers).filter(([, w]) => w.length > 0).flatMap(([name, w]) => [`  ${name}: {`, ...w.map((l) => l.replace(/^/gm, "  ")), "  },"]),
  "};",
  "",
  "/** The fixed extension list in its order. */",
  `export const EXTENSION_NAMES: readonly string[] = ${JSON.stringify(EXTENSIONS, null, 2)};`,
  "",
];
process.stdout.write(lines.join("\n").replace(/"(\w+)":/g, "$1:"));
