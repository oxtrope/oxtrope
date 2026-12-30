// The TS/TSX loader: synchronous `node:module` `registerHooks()` + oxc (`oxc-resolver`, `oxc-transform`), its
// transforms kept on disk when the host names a folder. Startup order: the session and `installRuntime` first, then
// `registerLoader`, then `import(entry)`.
import { hash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
  createRequire, isBuiltin, registerHooks,
  type LoadFnOutput, type LoadHookContext, type ModuleHooks, type ResolveFnOutput, type ResolveHookContext,
} from "node:module";
import { dirname, extname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync } from "oxc-parser";
import { ResolverFactory } from "oxc-resolver";
import { transformSync } from "oxc-transform";
import { sceneError, usageError } from "../core/errors.ts";
import { PLATFORM_PACKAGE } from "./platform.ts";
import { TransformCache } from "./transform-cache.ts";

export interface LoaderOptions {
  /**
   * The scene project: the runtime peers resolve from here (one instance per process). A peer that no `node_modules` of
   * it has resolves from `launcherDir`: a package manager that hides undeclared packages shows the project none that
   * came with `@oxtrope/react`.
   */
  readonly projectDir: string;
  /** Where `@oxtrope/*` resolves from: the launcher tree; by default this package's own location. */
  readonly launcherDir?: string;
  /** Where the transforms are kept, and the entry whose modules they are; without it nothing is kept. */
  readonly transformCache?: { readonly dir: string; readonly entry: string };
}

/** The runtime peers that must be one instance shared by the driver and the scenes. */
const PEERS: readonly string[] = ["react", "three", "@react-three/fiber"];
/** Resolution order for imports without an extension; `/index.*` in the same order. */
const EXTENSIONS = [".tsx", ".ts", ".js", ".json"];
/** The resolve conditions for every request. */
const CONDITIONS = ["oxtrope", "node", "import"];
/**
 * TypeScript ESM specifiers: `./x.js` → `x.ts`/`x.tsx`, `.mjs` → `.mts`, `.cjs` → `.cts` when no file of the written
 * name exists (the written extension is tried first).
 */
const EXTENSION_ALIAS: Record<string, string[]> = {
  ".js": [".js", ".ts", ".tsx"],
  ".mjs": [".mjs", ".mts"],
  ".cjs": [".cjs", ".cts"],
};
/** TypeScript sources the load hook transforms; declaration files are not (`.d.ts`, `.d.mts`, `.d.cts`). */
const TYPESCRIPT = /\.(?:tsx?|mts|cts)$/;
const DECLARATION = /\.d\.(?:ts|mts|cts)$/;
/** Font files (`registerFont` decodes WOFF and WOFF2). */
const FONT = /\.(?:ttf|otf|woff2?)$/;
/**
 * three.js's uuids: `generateUUID` of three's build draws from `crypto.randomUUID` instead of `Math.random`, which the
 * loop reseeds every settling pass, so objects made in two passes of one frame would get equal uuids. three's own calls
 * use the module's local function (`this.uuid = generateUUID()`), so the function itself is replaced, in the file that
 * declares it: `build/three.core.js` (the "import" export, and the "require" export `build/three.cjs`, which r186 makes
 * a `require(esm)` of `three.module.js`) and `src/math/MathUtils.js` (the `./src/*` export, a second copy of three's
 * sources). A CommonJS build that declares the function itself (`.cjs`) gets the same replacement. The format stays
 * three's: lowercase, version 4, RFC 4122 variant.
 */
const THREE_BUILD = /[\\/]node_modules[\\/]three[\\/](?:build[\\/][^\\/]+\.c?js|src[\\/]math[\\/]MathUtils\.js)$/;
/**
 * Symbol on `globalThis` called when a build file of three evaluates, so loader patches stay lazy in a 2D-only render:
 * with the loader classes at the end of `three.core.js`, which `three` and `three/webgpu` share, and with the WebGL
 * renderer's `PMREMGenerator` at the end of `three.module.js` (`three` only; `three/webgpu` has a class of its own).
 */
export const THREE_LOAD_HOOK = Symbol.for("oxtrope.three.loaded");
const THREE_LOADED: readonly (readonly [file: RegExp, parts: string])[] = [
  [/[\\/]node_modules[\\/]three[\\/]build[\\/]three\.core\.js$/,
    "{ Cache, DataTexture, DataTextureLoader, FileLoader, ImageLoader, Texture, TextureLoader, TextureSource }"],
  [/[\\/]node_modules[\\/]three[\\/]build[\\/]three\.module\.js$/, "{ PMREMGenerator }"],
];
const THREE_UUID_DECLARATION = "function generateUUID() {";
const THREE_UUID_END = "return uuid.toLowerCase();\n\n}";
const THREE_UUID = "function generateUUID() {\n\n\treturn globalThis.crypto.randomUUID();\n\n}";

/** `text` of a three build file with its `generateUUID` drawing from `crypto` (pinned to three r186's declaration). */
export function threeUuidFromCrypto(path: string, text: string): string {
  const start = text.indexOf(THREE_UUID_DECLARATION);
  if (start === -1) return text;
  const end = text.indexOf(THREE_UUID_END, start);
  if (end === -1)
    throw usageError(`${path}: three's generateUUID is not the r186 one Oxtrope replaces; use three r186`);
  const replaced = text.slice(start, end + THREE_UUID_END.length);
  // the same number of lines, so three's line numbers in stack traces stay right
  const lines = replaced.split("\n").length - THREE_UUID.split("\n").length;
  return text.slice(0, start) + THREE_UUID + "\n".repeat(Math.max(0, lines)) + text.slice(end + THREE_UUID_END.length);
}

const requireFile = createRequire(import.meta.url);

/**
 * Loads three's ES module `file` to the end before its first `import` goes on. An `import()` leaves a module half loaded
 * while other code runs, and a CommonJS package that `require`s three then (R3F, any package built on it) fails with
 * ERR_REQUIRE_ESM_RACE_CONDITION; `require` leaves no such moment, whatever a scene loads in parallel. Still only when
 * something imports three. A failure is left to the `import` itself, which reports it.
 */
function loadThreeWhole(file: string): void {
  try {
    requireFile(file);
  } catch {
    // the import that asked for it fails the same way (or loads it, if it has a top-level await)
  }
}

/** A specifier with a URL scheme (`file:`, `data:`, `node:`): left to Node. */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** The package name of a bare specifier (`react/jsx-runtime` → `react`), `null` for relative, absolute and `#` ones. */
function packageName(specifier: string): string | null {
  if (specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) return null;
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? null);
}

const notFound = (specifier: string, from: string, reason: string): Error =>
  Object.assign(new Error(`cannot find module '${specifier}' imported from ${from}: ${reason}`), { code: "ERR_MODULE_NOT_FOUND" });

/**
 * The loader's resolver, also used by `codeDigest` so both follow a relative import to the same file; `codeDigest`
 * keeps the path as reached (`symlinks: false`).
 */
export function createResolver(options: { readonly symlinks?: boolean } = {}): ResolverFactory {
  return new ResolverFactory({
    conditionNames: CONDITIONS, extensions: EXTENSIONS, extensionAlias: EXTENSION_ALIAS, tsconfig: "auto",
    symlinks: options.symlinks ?? true,
  });
}

/**
 * Whether a `node_modules` of `dir` or of a folder above it has the package `name`, even if a file of it is missing: a
 * package that the project has never comes from elsewhere in part, which would load a second copy.
 */
function installed(name: string, dir: string): boolean {
  for (let at = resolvePath(dir); ; at = dirname(at)) {
    if (existsSync(join(at, "node_modules", name))) return true;
    if (dirname(at) === at) return false;
  }
}

const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * A resolver result split into the file and the specifier's `?query`/`#fragment`, which `oxc-resolver`
 * leaves on `path`: the shortest prefix ending before a `?` or `#` that is a file (the whole path if it is one).
 */
export function splitResolved(path: string): { readonly file: string; readonly suffix: string } {
  if (isFile(path)) return { file: path, suffix: "" };
  for (let i = 0; i < path.length; i++) {
    if ((path[i] === "?" || path[i] === "#") && isFile(path.slice(0, i))) return { file: path.slice(0, i), suffix: path.slice(i) };
  }
  return { file: path, suffix: "" };
}

/**
 * A `.cts` file is CommonJS (TypeScript's module format for it) and oxc emits no CommonJS for ESM
 * `import`/`export`: these are a scene error naming the file and TypeScript's CommonJS forms. The empty
 * `export {};` oxc appends after erasing `import type` carries no binding and is blanked (columns kept).
 */
function commonJs(path: string, code: string): string {
  const out = parseSync(`${path}.js`, code, { lang: "js", sourceType: "module" });
  const refuse = (): never => {
    throw sceneError(
      `${path}: a .cts file is CommonJS and ESM import/export is not transformed to it; ` +
      'write `import x = require("./x")` and `export = …` (or rename the file to .ts/.mts)',
    );
  };
  if (out.module.importMetas.length > 0) refuse();
  let text = code;
  for (const node of out.program.body) {
    if (node.type === "ExportNamedDeclaration" && node.declaration === null && node.source === null && node.specifiers.length === 0)
      text = text.slice(0, node.start) + " ".repeat(node.end - node.start) + text.slice(node.end);
    else if (/^(?:Import|Export\w*)Declaration$/.test(node.type)) refuse();
  }
  return text;
}

/**
 * JavaScript source for a TypeScript file: JSX `automatic`, `target: es2024`, inline source map. A `.cts`
 * file is CommonJS (TypeScript's module format for it), every other one ESM.
 */
function transform(path: string, text: string): string {
  const result = transformSync(path, text, {
    lang: path.endsWith(".tsx") ? "tsx" : "ts",
    sourceType: path.endsWith(".cts") ? "commonjs" : "module",
    jsx: { runtime: "automatic" },
    target: "es2024",
    sourcemap: true,
  });
  const errors = result.errors.filter((e) => (e.severity as string) === "Error");
  if (errors.length > 0)
    throw sceneError(`${path}: ${errors.map((e) => e.codeframe ?? e.message).join("\n")}`);
  if (result.map === undefined) throw new Error(`oxc-transform returned no source map for ${path}`);
  const map = Buffer.from(JSON.stringify(result.map)).toString("base64");
  const code = path.endsWith(".cts") ? commonJs(path, result.code) : result.code;
  return `${code}\n//# sourceMappingURL=data:application/json;base64,${map}\n`;
}

/**
 * The cache file of an entry: its name covers everything besides a file's path and source that changes the output, so
 * this module (the transform's options and what is done to its result), ./transform-cache.ts (the file's layout) and
 * the versions of the oxc packages.
 */
function openTransformCache({ dir, entry }: { readonly dir: string; readonly entry: string }): TransformCache {
  const version = (name: string): string => (requireFile(`${name}/package.json`) as { version: string }).version;
  // `.ts` in the sources, `.js` in `dist/`.
  const layout = new URL(`transform-cache${extname(import.meta.url)}`, import.meta.url);
  const key = [readFileSync(new URL(import.meta.url), "utf8"), readFileSync(layout, "utf8"), version("oxc-transform"), version("oxc-parser"), entry];
  return new TransformCache(join(dir, hash("sha256", key.join("\0"))));
}

let active: ModuleHooks | null = null;
let cache: TransformCache | null = null;

/**
 * Writes the transforms made since the last call to the cache folder, if there is one. The driver calls it once the
 * entry has loaded, so that a run stopped later keeps them and their texts leave the memory; the loader at exit.
 */
export function saveTransforms(): void {
  cache?.save();
}

/**
 * Registers the resolve and load hooks for `import` and `require` of this process. One registration per process (one
 * render = one process); a second one is `OX_USAGE`.
 */
export function registerLoader(options: LoaderOptions): ModuleHooks {
  if (active !== null) throw usageError("the loader is already registered in this process");
  const projectDir = options.projectDir;
  const launcherDir = options.launcherDir ?? dirname(fileURLToPath(import.meta.url));

  // One resolver for `import` and `require()` alike, with exactly the conditions `oxtrope`, `node`,
  // `import`: a `require("three")` from a CJS build (R3F) gets the same ESM build as a scene's `import "three"` (Node's
  // `require(esm)`), so the process has one `three`.
  const resolver = createResolver();
  if (options.transformCache !== undefined) {
    cache = openTransformCache(options.transformCache);
    process.once("exit", saveTransforms);
  }

  const resolve = (
    specifier: string, context: ResolveHookContext, nextResolve: (s: string, c?: Partial<ResolveHookContext>) => ResolveFnOutput,
  ): ResolveFnOutput => {
    const parent = context.parentURL;
    if (parent?.startsWith("file:") !== true || isBuiltin(specifier) || URL_SCHEME.test(specifier))
      return nextResolve(specifier, context);
    const name = packageName(specifier);
    // The platform package is a dependency of this package alone, the one that asks for it.
    const base = name === null || name === PLATFORM_PACKAGE ? null
      : name.startsWith("@oxtrope/") || (PEERS.includes(name) && !installed(name, projectDir)) ? launcherDir
      : PEERS.includes(name) ? projectDir : null;
    const from = base ?? fileURLToPath(parent);
    const result = base !== null ? resolver.sync(base, specifier) : resolver.resolveFileSync(from, specifier);
    if (result.path === undefined) throw notFound(specifier, from, result.error ?? "not resolved");
    const { file, suffix } = splitResolved(result.path);
    // A `require` loads three whole by itself; `three/examples/*` imports three, which comes here then.
    if (name === "three" && suffix === "" && !context.conditions.includes("require") && THREE_BUILD.test(file)) loadThreeWhole(file);
    return { url: pathToFileURL(file).href + suffix, shortCircuit: true };
  };

  const load = (
    url: string, context: LoadHookContext, nextLoad: (u: string, c?: Partial<LoadHookContext>) => LoadFnOutput,
  ): LoadFnOutput => {
    if (!url.startsWith("file:")) return nextLoad(url, context);
    const path = fileURLToPath(url);
    if (TYPESCRIPT.test(path) && !DECLARATION.test(path)) {
      const format = path.endsWith(".cts") ? "commonjs" : "module";
      const text = readFileSync(path);
      if (cache === null) return { format, shortCircuit: true, source: transform(path, text.toString()) };
      const digest = hash("sha256", text);
      let source = cache.get(path, digest);
      if (source === undefined) {
        source = transform(path, text.toString());
        cache.put(path, digest, source);
      }
      return { format, shortCircuit: true, source };
    }
    // JSON through `import` (no "require" condition; `importAttributes` tells nothing): ESM text, so
    // imports without `with { type: "json" }` work. Through `require()`: Node's own JSON loader.
    if (path.endsWith(".json") && !context.conditions.includes("require")) {
      const raw = readFileSync(path, "utf8");
      return { format: "module", shortCircuit: true, source: `export default JSON.parse(${JSON.stringify(raw)});` };
    }
    if (FONT.test(path))
      return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(pathToFileURL(path).href)};` };
    if (THREE_BUILD.test(path)) {
      const text = readFileSync(path, "utf8");
      // three's package is `"type": "module"`: its `.js` files are ESM, a `.cjs` build CommonJS
      const format = path.endsWith(".cjs") ? "commonjs" : "module";
      let source = text.includes(THREE_UUID_DECLARATION) ? threeUuidFromCrypto(path, text) : text;
      const parts = THREE_LOADED.find(([file]) => file.test(path))?.[1];
      if (parts !== undefined) source += `\nglobalThis[Symbol.for("oxtrope.three.loaded")]?.(${parts});\n`;
      if (source !== text) return { format, shortCircuit: true, source };
    }
    return nextLoad(url, context);
  };

  const hooks = registerHooks({ resolve, load });
  active = hooks;
  return {
    deregister(): void {
      hooks.deregister();
      if (active === hooks) active = null;
    },
  };
}
