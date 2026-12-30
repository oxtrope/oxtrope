// The one loader of `oxtrope.config.json`, shared by the CLI and other hosts: parses and validates the file, resolves
// every relative path against the file's directory, canonicalizes existing paths and computes each store's `codeDigest`
// (`store(name).version`). Any error is `OX_USAGE` (code 2), including an unknown key.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { SessionConfig, SessionMode } from "../../native/index.js";
import { usageError } from "../core/errors.ts";
import { parseSync } from "oxc-parser";
import { createResolver, splitResolved } from "./loader.ts";

/**
 * What `oxtrope.config.json` holds. An unknown key is `OX_USAGE`. Relative paths start at the folder of the file.
 *
 * @example
 * ```json
 * {
 *   "version": 1,
 *   "publicDir": "./public",
 *   "overlays": [{ "prefix": "textures", "dir": "./extra-textures" }],
 *   "fontDirs": ["./fonts"],
 *   "stores": [
 *     { "name": "bake", "dir": "./.cache/bake", "maxBytes": 1073741824, "codeDigest": { "entry": "./src/bake.ts" } }
 *   ],
 *   "renderSlots": 1,
 *   "shaderCacheDir": "./.cache/shaders"
 * }
 * ```
 */
export interface ConfigFile {
  /** The version of the format: 1. */
  readonly version: 1;
  /** The public folder, which `staticFile` reads; it must exist. `--public-dir` replaces it. */
  readonly publicDir: string;
  /** Folders that stand in for parts of the public folder. The first one that fits a path is used. */
  readonly overlays?: readonly ConfigOverlay[];
  /**
   * Folders of TTF and OTF fonts, with their subfolders, which text can use by their family names like installed ones. A
   * WOFF or WOFF2 file needs `registerFont`. A folder that does not exist is skipped.
   */
  readonly fontDirs?: readonly string[];
  /** The stores that `store` opens. */
  readonly stores?: readonly ConfigStore[];
  /** How many `oxtrope render` may run at the same time on this machine; a further one waits. Default 1. */
  readonly renderSlots?: number;
  /**
   * Where the compiled shaders of `Stage` are kept for the next run. Default a folder in `~/Library/Caches/oxtrope`, for
   * all projects. Each version of ANGLE and macOS has its own folder in it; one that no run has used for 30 days is
   * removed.
   */
  readonly shaderCacheDir?: string;
}

/** A folder that stands in for a part of the public folder. */
export interface ConfigOverlay {
  /**
   * The path it stands in for, as given to `staticFile`: `textures` is that file or everything in that folder. What is
   * missing in `dir` is not looked for in the public folder.
   */
  readonly prefix: string;
  /** The folder that is read instead; it must exist. */
  readonly dir: string;
}

/** A store: a folder of files that `store` keeps between runs. */
export interface ConfigStore {
  /** The name given to `store`, used once. */
  readonly name: string;
  /**
   * The folder the store goes into, made when it is missing. The store keeps its files in the folder `oxtrope-store`
   * inside it and leaves everything else there alone.
   */
  readonly dir: string;
  /** The size it may grow to, in bytes; then its files unused for longest are deleted. */
  readonly maxBytes: number;
  /** What `version` of the store is computed from. */
  readonly codeDigest: {
    /** The source file that makes what the store keeps, as a relative path. What it imports by relative paths counts too. */
    readonly entry: string;
  };
}

export interface StoreEntry {
  readonly name: string;
  readonly dir: string;
  readonly maxBytes: number;
  /** `codeDigest` of `codeDigest.entry`. */
  readonly version: string;
}

export interface Overlay {
  readonly prefix: string;
  readonly dir: string;
}

export interface StudioConfig {
  readonly premountSeconds: number;
  readonly plugin: string | null;
}

/** The file as loaded: paths absolute, defaults filled in. */
export interface OxtropeConfig {
  /** The directory of `oxtrope.config.json`: the base of every relative path. */
  readonly configDir: string;
  readonly publicDir: string;
  readonly stores: readonly StoreEntry[];
  readonly overlays: readonly Overlay[];
  /** How many video renders (`oxtrope render`) may run at once on this machine, others wait; default 1. */
  readonly renderSlots: number;
  /** Where the compiled shaders are kept; `null` = the engine's default directory. */
  readonly shaderCacheDir: string | null;
  readonly fontDirs: readonly string[];
  /** The `studio` key, for a preview host; `null` without it. */
  readonly studio: StudioConfig | null;
}

const fail = (where: string, message: string): never => {
  throw usageError(`oxtrope.config.json: ${where}: ${message}`);
};

/** `v` as an object with the keys of `T`, which `keys` names: TypeScript refuses a list that is not the type's. */
const object = <T>(v: unknown, where: string, keys: Record<keyof T, true>): Partial<Record<keyof T, unknown>> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return fail(where, "not an object");
  for (const key of Object.keys(v)) {
    if (!Object.hasOwn(keys, key)) fail(where, `unknown key ${JSON.stringify(key)}; the keys are ${Object.keys(keys).join(", ")}`);
  }
  return v;
};

const string = (v: unknown, where: string): string =>
  typeof v === "string" && v !== "" ? v : fail(where, "not a non-empty string");

const array = (v: unknown, where: string): unknown[] => (Array.isArray(v) ? v : fail(where, "not an array"));

const integer = (v: unknown, where: string, min: number): number =>
  Number.isSafeInteger(v) && (v as number) >= min ? (v as number) : fail(where, `not an integer >= ${String(min)}`);

/** Resolved against the config's directory; canonical if it exists (a store dir is created later). */
const path = (configDir: string, v: unknown, where: string): string => {
  const p = resolve(configDir, string(v, where));
  return existsSync(p) ? realpathSync(p) : p;
};

/** The parser language of a source file `codeDigest` reads imports from; `null` = hashed only (JSON, fonts). */
const lang = (file: string): "ts" | "tsx" | "jsx" | null =>
  file.endsWith(".tsx") ? "tsx" : /\.[mc]?ts$/.test(file) ? "ts" : /\.(?:[mc]?js|jsx)$/.test(file) ? "jsx" : null;

type AstNode = { readonly type: string; readonly start: number; readonly [key: string]: unknown };
const isNode = (v: unknown): v is AstNode => typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";
/** A string literal's value, `undefined` for any other expression. */
const literal = (v: unknown): string | undefined =>
  isNode(v) && v.type === "Literal" && typeof v.value === "string" ? v.value : undefined;

/**
 * The relative specifiers `codeDigest` follows in one file, in source order, from the file's syntax tree
 * (`oxc-parser`): static `import … from`, `export … from`, side-effect `import "./x"` and a dynamic `import()` of a
 * string literal; in a CommonJS file (`.cts`, `.cjs`) also `require("./x")` and `import x = require("./x")`.
 * `import type`/`export type` statements are skipped (an inline `{ type A }` is not a type-only statement), and so are
 * package specifiers.
 */
function relativeSpecifiers(file: string, src: string): string[] {
  const language = lang(file);
  if (language === null) return [];
  const commonJs = /\.c[jt]s$/.test(file);
  const { program } = parseSync(file, src, { lang: language, sourceType: commonJs ? "commonjs" : "module" });
  const found: { start: number; specifier: string }[] = [];
  const add = (node: AstNode, specifier: string | undefined): void => {
    if (specifier?.startsWith(".") === true) found.push({ start: node.start, specifier });
  };
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    if (typeof v !== "object" || v === null) return;
    if (isNode(v)) {
      const n = v;
      switch (n.type) {
        case "ImportDeclaration":
          if (n.importKind !== "type") add(n, literal(n.source));
          break;
        case "ExportNamedDeclaration":
        case "ExportAllDeclaration":
          if (n.exportKind !== "type") add(n, literal(n.source));
          break;
        case "ImportExpression":
          add(n, literal(n.source));
          break;
        case "CallExpression": {
          const callee = n.callee as AstNode;
          const args = n.arguments as unknown[];
          if (commonJs && callee.type === "Identifier" && callee.name === "require" && args.length === 1) add(n, literal(args[0]));
          break;
        }
        case "TSImportEqualsDeclaration": {
          const ref = n.moduleReference as AstNode;
          if (commonJs && n.importKind !== "type" && ref.type === "TSExternalModuleReference") add(n, literal(ref.expression));
          break;
        }
      }
    }
    for (const child of Object.values(v)) walk(child);
  };
  walk(program);
  return found.sort((x, y) => x.start - y.start).map((f) => f.specifier);
}

/**
 * `codeDigest`: SHA-256 over each visited file's path relative to `configDir`, as reached (through a symlinked
 * directory, not its target), and its UTF-8 source, depth first from `entry` through `relativeSpecifiers` in source
 * order, each resolved by the loader's resolver without its `?query`/`#fragment`; a specifier that does not resolve
 * adds nothing (the loader reports it at import), and a file is visited once (by its real path, so a cycle or two paths
 * to it end there). A project may compute the same digest itself to share cache files with another tool, so the inputs
 * and the visit order must not change.
 */
export function codeDigest(configDir: string, entry: string): string {
  const hash = createHash("sha256");
  const resolver = createResolver({ symlinks: false });
  const seen = new Set<string>();
  const visit = (reached: string): void => {
    const real = realpathSync(reached);
    if (seen.has(real)) return;
    seen.add(real);
    const src = readFileSync(real, "utf8");
    hash.update(relative(configDir, reached)).update(src);
    for (const specifier of relativeSpecifiers(real, src)) {
      const path = resolver.resolveFileSync(reached, specifier).path;
      if (path !== undefined) visit(splitResolved(path).file);
    }
  };
  visit(resolve(configDir, entry));
  return hash.digest("hex");
}

export function loadConfig(file: string): OxtropeConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return fail(file, (err as Error).message);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return fail(file, (err as Error).message);
  }
  const configDir = realpathSync(dirname(resolve(file)));
  const top = object<ConfigFile & { studio: StudioConfig }>(json, "top level", {
    version: true, publicDir: true, stores: true, overlays: true, renderSlots: true, shaderCacheDir: true, fontDirs: true, studio: true,
  });
  if (top.version !== 1) fail("version", `unsupported ${JSON.stringify(top.version)} (this engine reads 1)`);

  const names = new Set<string>();
  const stores = array(top.stores ?? [], "stores").map((v, i): StoreEntry => {
    const at = `stores[${String(i)}]`;
    const s = object<ConfigStore>(v, at, { name: true, dir: true, maxBytes: true, codeDigest: true });
    const name = string(s.name, `${at}.name`);
    if (names.has(name)) fail(`${at}.name`, `${JSON.stringify(name)} twice`);
    names.add(name);
    const digest = object<ConfigStore["codeDigest"]>(s.codeDigest, `${at}.codeDigest`, { entry: true });
    const entry = string(digest.entry, `${at}.codeDigest.entry`);
    if (isAbsolute(entry) || !existsSync(resolve(configDir, entry))) fail(`${at}.codeDigest.entry`, `no file ${entry}`);
    return {
      name,
      dir: path(configDir, s.dir, `${at}.dir`),
      maxBytes: integer(s.maxBytes, `${at}.maxBytes`, 1),
      version: codeDigest(configDir, entry),
    };
  });

  const overlays = array(top.overlays ?? [], "overlays").map((v, i): Overlay => {
    const at = `overlays[${String(i)}]`;
    const o = object<ConfigOverlay>(v, at, { prefix: true, dir: true });
    return { prefix: string(o.prefix, `${at}.prefix`), dir: path(configDir, o.dir, `${at}.dir`) };
  });

  let studio: StudioConfig | null = null;
  if (top.studio !== undefined) {
    const s = object<StudioConfig>(top.studio, "studio", { premountSeconds: true, plugin: true });
    const premountSeconds = s.premountSeconds;
    if (typeof premountSeconds !== "number" || !(premountSeconds >= 0)) fail("studio.premountSeconds", "not a number >= 0");
    studio = {
      premountSeconds: premountSeconds as number,
      plugin: s.plugin === null || s.plugin === undefined ? null : path(configDir, s.plugin, "studio.plugin"),
    };
  }

  return {
    configDir,
    publicDir: path(configDir, top.publicDir, "publicDir"),
    stores,
    overlays,
    renderSlots: top.renderSlots === undefined ? 1 : integer(top.renderSlots, "renderSlots", 1),
    shaderCacheDir: top.shaderCacheDir === undefined ? null : path(configDir, top.shaderCacheDir, "shaderCacheDir"),
    fontDirs: array(top.fontDirs ?? [], "fontDirs").map((v, i) => path(configDir, v, `fontDirs[${String(i)}]`)),
    studio,
  };
}

/** The validated entries as `SessionConfig`; flags like `--public-override` are the CLI's. */
export function sessionConfig(config: OxtropeConfig, mode: SessionMode): SessionConfig {
  return {
    mode,
    public_dir: config.publicDir,
    public_overrides: config.overlays.map(({ prefix, dir }) => ({ prefix, dir })),
    stores: config.stores.map(({ name, dir, maxBytes }) => ({ name, dir, max_bytes: maxBytes })),
    ...(config.shaderCacheDir === null ? {} : { shader_cache_dir: config.shaderCacheDir }),
    font_dirs: [...config.fontDirs],
    render_slots: config.renderSlots,
  };
}
