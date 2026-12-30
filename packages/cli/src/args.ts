// Command line of the child: flags `--name=value` or `--name`, positionals, and what they map to: `SessionConfig` from
// `oxtrope.config.json` and the flags, `FrameSelection`, props. Every error is `OX_USAGE` (exit code 2).
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  loadConfig, sessionConfig, usageError as usage, type FrameSelection, type SessionConfig, type StoreEntry,
} from "@oxtrope/runtime/driver";
import type { Flag } from "./commands.ts";

/** The arguments of a command whose flags are `F`: TypeScript refuses to read a flag the command's table does not have. */
export interface Parsed<F extends string> {
  readonly positionals: readonly string[];
  /**
   * Every value of a flag, in order; `true` for a flag without `=`. `undefined` and not optional, so that a table without
   * a flag does not type-check where the flag is read.
   */
  readonly flags: { readonly [name in F]: readonly (string | true)[] | undefined };
}

export function parseArgs<F extends string>(args: readonly string[], spec: Readonly<Record<F, Flag>>): Parsed<F> {
  const positionals: string[] = [];
  const flags = {} as { [name in F]: (string | true)[] | undefined };
  for (const arg of args) {
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (!isKey(spec, name)) throw usage(`unknown flag --${name}`);
    const s = spec[name];
    if (s.value !== undefined && eq === -1) throw usage(`--${name} needs a value: --${name}=<value>`);
    if (s.value === undefined && eq !== -1) throw usage(`--${name} takes no value`);
    const values = (flags[name] ??= []);
    if (values.length > 0 && s.repeat !== true) throw usage(`--${name} given twice`);
    values.push(eq === -1 ? true : arg.slice(eq + 1));
  }
  return { positionals, flags };
}

const isKey = <K extends string>(record: Readonly<Record<K, unknown>>, key: string): key is K => Object.hasOwn(record, key);

/** The one value of a flag with a value, or `undefined`. */
export function value<F extends string>(p: Parsed<F>, name: NoInfer<F>): string | undefined {
  const v = p.flags[name]?.[0];
  return typeof v === "string" ? v : undefined;
}

export const values = <F extends string>(p: Parsed<F>, name: NoInfer<F>): string[] =>
  (p.flags[name] ?? []).filter((v): v is string => typeof v === "string");

export const has = <F extends string>(p: Parsed<F>, name: NoInfer<F>): boolean => p.flags[name] !== undefined;

const FRAME = /^\d+$/;

const frameNumber = (flag: string, v: string): number => {
  if (!FRAME.test(v)) throw usage(`--${flag}: ${JSON.stringify(v)} is not a frame number`);
  return Number(v);
};

/**
 * `--frames=<from>[-<to>]` (inclusive; `<from>` alone is one frame, `<from>-` runs to the last frame),
 * `--every-nth-frame=<N>`, or `list`, the value of `--frame=a,b,c` → `FrameSelection`; `undefined` = every frame.
 * Bounds against the composition are checked by `planFrames` once its length is known.
 */
export function frameSelection(p: Parsed<"frames" | "every-nth-frame">, list?: string): FrameSelection | undefined {
  const frames = value(p, "frames");
  const nth = value(p, "every-nth-frame");
  if (list !== undefined) {
    if (frames !== undefined || nth !== undefined) throw usage("--frame= does not combine with --frames= or --every-nth-frame=");
    return { list: list.split(",").map((f) => frameNumber("frame", f.trim())) };
  }
  const everyNth = nth === undefined ? {} : { everyNth: frameNumber("every-nth-frame", nth) };
  if (frames === undefined) return nth === undefined ? undefined : everyNth;
  const m = /^([^-]+)(-([^-]*))?$/.exec(frames);
  if (m === null) throw usage(`--frames=${frames}: expected <from>[-<to>]`);
  const from = frameNumber("frames", m[1] ?? "");
  if (m[2] === undefined) return { from, to: from, ...everyNth };
  if (m[3] === "") return { from, ...everyNth };
  return { from, to: frameNumber("frames", m[3] ?? ""), ...everyNth };
}

/** `--props=<json|path>`: inline JSON (an object) or the path of a JSON file. */
export function props(p: Parsed<"props">, cwd: string): object | undefined {
  const v = value(p, "props");
  if (v === undefined) return undefined;
  let text = v;
  if (!v.trimStart().startsWith("{")) {
    const file = resolve(cwd, v);
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      throw usage(`--props: neither a JSON object nor a readable file: ${(err as Error).message}`);
    }
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw usage(`--props: ${(err as Error).message}`);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw usage("--props: not a JSON object");
  return json;
}

/** `--log=error|info|verbose`; `verbose` adds the stack to the error line. */
export function logLevel(p: Parsed<"log">): "error" | "info" | "verbose" {
  const v = value(p, "log") ?? "info";
  if (v !== "error" && v !== "info" && v !== "verbose") throw usage(`--log=${v}: expected error, info or verbose`);
  return v;
}

/**
 * `SessionConfig`: `oxtrope.config.json` in the working directory if there is one, otherwise `./public`, which
 * may be missing, and no stores; `--public-dir` replaces `publicDir`, and every `--public-override=<rel>=<abs>` goes before the config's `overlays`,
 * so the flag wins.
 */
export function session(p: Parsed<"public-dir" | "public-override">, cwd: string, mode: SessionConfig["mode"]): { session: SessionConfig; stores: readonly StoreEntry[] } {
  const file = join(cwd, "oxtrope.config.json");
  let config: SessionConfig;
  let stores: readonly StoreEntry[] = [];
  if (existsSync(file)) {
    const loaded = loadConfig(file);
    config = sessionConfig(loaded, mode);
    stores = loaded.stores;
  } else {
    config = { mode, public_dir: resolve(cwd, "public"), public_dir_optional: true, public_overrides: [], stores: [], font_dirs: [], render_slots: 1 };
  }
  const publicDir = value(p, "public-dir");
  const overrides = values(p, "public-override").map((v) => {
    const eq = v.indexOf("=");
    const prefix = eq === -1 ? "" : v.slice(0, eq);
    const dir = eq === -1 ? "" : v.slice(eq + 1);
    if (prefix === "" || dir === "") throw usage(`--public-override=${v}: expected <rel>=<abs>`);
    if (!isAbsolute(dir)) throw usage(`--public-override=${v}: ${dir} is not an absolute path`);
    return { prefix, dir };
  });
  return {
    session: {
      ...config,
      ...(publicDir === undefined ? {} : { public_dir: resolve(cwd, publicDir), public_dir_optional: false }),
      public_overrides: [...overrides, ...config.public_overrides],
    },
    stores,
  };
}
