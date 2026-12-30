// The child process of the `oxtrope` launcher, `child.js <launcher folder> <command> …`: one subcommand, one session,
// one process. Streams: `stdout` carries only `emit` lines (`run`, `still`, `render`) and JSON (`--json`); every
// `console.*` call and every log goes to `stderr`. The log level is set once from `--log`, before the config load, and
// every engine line goes through `log_line`. Exit through `process.exitCode` from `EXIT_CODES`, never `process.exit`.
import { Console } from "node:console";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  LOG_LEVELS, exitCodeOf, listCompositions, logError, render, reportFatal, set_log_level, usageError, watch_launcher,
} from "@oxtrope/runtime/driver";
import type { OutputConfig, SessionConfig } from "@oxtrope/runtime/driver";
import { frameSelection, has, logLevel, parseArgs, props, session, value, values, type Parsed } from "./args.ts";
import { codeCacheDir } from "./codecache.ts";
import { COMMANDS, usageOf } from "./commands.ts";
import { writeAll } from "./streams.ts";

// Scene `console.*` output goes to `stderr`, `console.log` included.
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

/**
 * `--log` → the process's log level: once, right after the flags are parsed and before the config load. An error before
 * it is written at the default level, `info`.
 */
function setLogLevel(p: Parsed<"log">): void {
  set_log_level(LOG_LEVELS[logLevel(p)]);
}

/** `--dpr=1|2`, default 2. */
function dprOf(p: Parsed<"dpr">): 1 | 2 {
  const dpr = value(p, "dpr") ?? "2";
  if (dpr !== "1" && dpr !== "2") throw usageError(`--dpr=${dpr}: expected 1 or 2`);
  return dpr === "1" ? 1 : 2;
}

/** `--out-dir=<dir>`, relative to the working directory; `undefined` without the flag. */
function outDirOf(p: Parsed<"out-dir">, cwd: string): string | undefined {
  const out = value(p, "out-dir");
  if (out === "") throw usageError("--out-dir= needs a directory");
  return out === undefined ? undefined : resolve(cwd, out);
}

/** `emit` lines go to `stdout` on every host that runs scenes. */
const emitToStdout = (line: string): void => {
  writeAll(1, line);
};

const [launcherDir = import.meta.dirname, ...commandLine] = process.argv.slice(2);
const codeCache = codeCacheDir();
/** Where the loader finds `@oxtrope/*` and keeps its transforms; it keeps none without a home. */
const loading = { launcherDir, ...(codeCache === undefined ? {} : { transformCacheDir: join(codeCache, "transforms") }) };

const entryOf = (cwd: string, entry: string | undefined): string => {
  if (entry === undefined) throw usageError("missing <entry>");
  const file = resolve(cwd, entry);
  if (!existsSync(file)) throw usageError(`no entry file ${file}`);
  return file;
};

/**
 * `oxtrope compositions <entry> [--json] [--ready-timeout=<s>]`: `--json` is for tools, the text for people; each
 * `metadata(defaultProps)` waits under the readiness limit.
 */
async function compositions(args: readonly string[], cwd: string): Promise<void> {
  const p = parseArgs(args, COMMANDS.compositions.flags);
  setLogLevel(p);
  const [entry, ...extra] = p.positionals;
  if (extra.length > 0) throw usageError(`unexpected argument ${JSON.stringify(extra[0])}`);
  const readyTimeout = readyTimeoutOf(p);
  const { session: config, stores } = session(p, cwd, "NoGpu");
  const list = await listCompositions({
    session: config, stores, projectDir: cwd, ...loading, entry: entryOf(cwd, entry),
    ...(readyTimeout === undefined ? {} : { readyTimeout }),
  });
  // `[{id,fps,width,height,frames}]`: `CompositionInfo` has exactly these keys, in this order.
  if (has(p, "json")) writeAll(1, JSON.stringify(list) + "\n");
  else
    writeAll(1, list.map((c) => `${c.id}  ${String(c.width)}x${String(c.height)}  ${String(c.fps)} fps  ${String(c.frames)} frames\n`).join(""));
}

/**
 * `oxtrope run <entry> <id> --gpu=none …`: a `NoGpu` session; outputs through `emit` (stdout) and `writeOutput`
 * (`--out-dir`, relative to the working directory).
 */
async function run(args: readonly string[], cwd: string): Promise<void> {
  // `--scale` is no flag of `run`: known here, so that it is refused with its own message.
  const p = parseArgs(args, { ...COMMANDS.run.flags, scale: COMMANDS.still.flags.scale });
  setLogLevel(p);
  const [entry, id, ...extra] = p.positionals;
  if (extra.length > 0) throw usageError(`unexpected argument ${JSON.stringify(extra[0])}`);
  if (id === undefined) throw usageError(`usage: ${usageOf("run")}`);
  const gpu = value(p, "gpu");
  if (gpu !== "none") throw usageError(`run needs --gpu=none${gpu === undefined ? "" : `, got --gpu=${gpu}`}`);
  if (has(p, "scale")) throw usageError("run has no picture; --scale is for still/render");
  const dpr = dprOf(p);
  const readyTimeout = readyTimeoutOf(p);
  const flags = values(p, "flag");
  if (flags.includes("")) throw usageError("--flag= needs a name");
  const out = outDirOf(p, cwd);
  const width = dimensionOf(p, "width");
  const height = dimensionOf(p, "height");
  const timing = timingOf(p);
  const minMemory = minMemoryOf(p);

  const { session: config, stores } = session(p, cwd, "NoGpu");
  const frames = frameSelection(p);
  const sceneProps = props(p, cwd);
  await render({
    session: config,
    stores,
    projectDir: cwd,
    ...loading,
    entry: entryOf(cwd, entry),
    id,
    // `inspect`: the kind of run, no sub-frames; `dpr` from `--dpr` as in `render`: `renderEnv().dpr`, `useStageBuffer`
    // and the `NullRenderer` pixel ratio.
    env: { mode: "inspect", dpr, subFrames: false, flags: new Set(flags) },
    ...(sceneProps === undefined ? {} : { props: sceneProps }),
    ...(frames === undefined ? {} : { frames }),
    ...(readyTimeout === undefined ? {} : { readyTimeout }),
    ...(out === undefined ? {} : { outDir: out }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...timing,
    ...minMemory,
    emit: emitToStdout,
  });
}

/** `--ready-timeout=<s>`, `undefined` without the flag. */
function readyTimeoutOf(p: Parsed<"ready-timeout">): number | undefined {
  const timeout = value(p, "ready-timeout");
  const readyTimeout = timeout === undefined ? undefined : Number(timeout);
  if (readyTimeout !== undefined && !(readyTimeout > 0)) throw usageError(`--ready-timeout=${String(timeout)}: expected seconds > 0`);
  return readyTimeout;
}

/** `--min-memory=<MB>` (MB = MiB): an integer ≥ 0, `undefined` without the flag (the default). */
function minMemoryOf(p: Parsed<"min-memory">): { minMemoryMiB?: number } {
  const v = value(p, "min-memory");
  if (v === undefined) return {};
  if (!/^\d+$/.test(v)) throw usageError(`--min-memory=${v}: expected MB, an integer ≥ 0`);
  return { minMemoryMiB: Number(v) };
}

/** `--width=<px>` or `--height=<px>`: an integer > 0, otherwise `OX_USAGE`. */
function dimensionOf(p: Parsed<"width" | "height">, name: "width" | "height"): number | undefined {
  const v = value(p, name);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || Number(v) === 0) throw usageError(`--${name}=${v}: expected an integer > 0`);
  return Number(v);
}

/**
 * `--fps=<N>` and `--duration=<N>`: each an integer > 0, `--duration` in frames like every scene-time flag (no seconds
 * form), otherwise `OX_USAGE`. The driver replaces the composition's `fps` and `durationInFrames` with them after
 * `metadata(props)`.
 */
function timingOf(p: Parsed<"fps" | "duration">): { fps?: number; durationInFrames?: number } {
  const count = (flag: "fps" | "duration", what: string): number | undefined => {
    const v = value(p, flag);
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v) || Number(v) === 0 || Number(v) > 0xffff_ffff) throw usageError(`--${flag}=${v}: expected ${what}`);
    return Number(v);
  };
  const fps = count("fps", "frames per second, an integer > 0");
  const durationInFrames = count("duration", "a length in frames, an integer > 0 (in frames, no seconds form)");
  return { ...(fps === undefined ? {} : { fps }), ...(durationInFrames === undefined ? {} : { durationInFrames }) };
}

/**
 * `oxtrope still <entry> <id> <out> [--frame=a,b,c | --frames=A-B [--every-nth-frame=N]] [flags]`: a `Still` session in
 * this one process, one scene load; frame 0 by default; the frames in the order of `--frame=`; `<out>` (relative to the
 * working directory) with `{frame}` = one PNG per frame, without = one frame (several are refused before rendering).
 * Each PNG is written atomically. Scene outputs as in `run`: `emit` on `stdout`, `writeOutput` into `--out-dir`.
 */
async function still(args: readonly string[], cwd: string): Promise<void> {
  const p = parseArgs(args, COMMANDS.still.flags);
  setLogLevel(p);
  const [entry, id, out, ...extra] = p.positionals;
  if (extra.length > 0) throw usageError(`unexpected argument ${JSON.stringify(extra[0])}`);
  if (id === undefined || out === undefined) throw usageError(`usage: ${usageOf("still")}`);
  const dpr = dprOf(p);
  const scale = scaleOf(p);
  const readyTimeout = readyTimeoutOf(p);
  const flags = values(p, "flag");
  if (flags.includes("")) throw usageError("--flag= needs a name");
  const outDir = outDirOf(p, cwd);
  const width = dimensionOf(p, "width");
  const height = dimensionOf(p, "height");
  const timing = timingOf(p);
  const minMemory = minMemoryOf(p);

  const { session: base, stores } = session(p, cwd, "Still");
  // `--dump-layers=<dir>` (each frame's layers, stages and packet.json), `--profile`, `--trace`, `--record` and
  // `--gl-trace`.
  const config = withDebug(p, cwd, base);
  const frames = frameSelection(p, value(p, "frame")) ?? { list: [0] };
  const sceneProps = props(p, cwd);
  await render({
    session: config,
    stores,
    projectDir: cwd,
    ...loading,
    entry: entryOf(cwd, entry),
    id,
    // `render`: the kind of run of `render`/`still`, sub-frames on.
    env: { mode: "render", dpr, subFrames: true, flags: new Set(flags) },
    ...(sceneProps === undefined ? {} : { props: sceneProps }),
    frames,
    ...(readyTimeout === undefined ? {} : { readyTimeout }),
    output: { path: resolve(cwd, out), kind: "Png", encode_preset: "Final", transparent: has(p, "transparent"), scale },
    ...(outDir === undefined ? {} : { outDir }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...timing,
    ...minMemory,
    emit: emitToStdout,
  });
}

type DebugFlag = "dump-layers" | "profile" | "trace" | "record" | "gl-trace";

/**
 * The debugging tools of the session (`DebugConfig`): `--dump-layers=<dir>`, `--profile=<out.jsonl>`,
 * `--trace=<out.json>`, `--record=<dir>` and `--gl-trace=<file>`, each relative to the working directory.
 */
function withDebug(p: Parsed<DebugFlag>, cwd: string, base: SessionConfig): SessionConfig {
  const path = (flag: DebugFlag, what: string): string | undefined => {
    const v = value(p, flag);
    if (v === "") throw usageError(`--${flag}= needs a ${what}`);
    return v === undefined ? undefined : resolve(cwd, v);
  };
  const dump = path("dump-layers", "directory");
  const profile = path("profile", "file");
  const trace = path("trace", "file");
  const record = path("record", "directory");
  const glTrace = path("gl-trace", "file");
  if ([dump, profile, trace, record, glTrace].every((v) => v === undefined)) return base;
  return {
    ...base,
    debug: {
      ...base.debug,
      disable_gpu_timeout: base.debug?.disable_gpu_timeout ?? false,
      ...(dump === undefined ? {} : { dump_layers_dir: dump }),
      ...(profile === undefined ? {} : { profile_path: profile }),
      ...(trace === undefined ? {} : { trace_path: trace }),
      ...(record === undefined ? {} : { record_dir: record }),
      ...(glTrace === undefined ? {} : { gl_trace_path: glTrace }),
    },
  };
}

/** `--scale=<float>`: a number > 0, default 1. */
function scaleOf(p: Parsed<"scale">): number {
  const scaleFlag = value(p, "scale");
  const scale = scaleFlag === undefined ? 1 : Number(scaleFlag);
  if (!(scale > 0)) throw usageError(`--scale=${String(scaleFlag)}: expected a number > 0`);
  return scale;
}

/**
 * `--audio=<file>[@<frame>]`, repeatable → `AudioMux`: one track per flag, the file relative to the working directory,
 * played whole from composition frame `<frame>` (default 0) at gain 1. Any `--audio` replaces the composition's
 * declared tracks (the driver then does not read `audio()`).
 */
function audioOf(p: Parsed<"audio">, cwd: string): OutputConfig["audio"] {
  const all = values(p, "audio");
  if (all.length === 0) return undefined;
  const tracks = all.map((flag) => {
    const at = /^(.*)@(\d+)$/.exec(flag);
    const file = at?.[1] ?? flag;
    const frame = at?.[2] === undefined ? 0 : Number(at[2]);
    if (file === "") throw usageError(`--audio=${flag}: expected <file>[@<frame>]`);
    if (!Number.isSafeInteger(frame) || frame > 0xffff_ffff) throw usageError(`--audio=${flag}: the frame must be an integer ≥ 0`);
    return { path: resolve(cwd, file), start_frame: frame, trim_start: 0, volume: [] };
  });
  return { tracks };
}

/** The encoder flags that only an MP4 takes (refused with `--raw-rgba`). */
const MP4_FLAGS = ["codec", "quality", "crf", "encode-preset", "pixel-format", "audio"] as const;

/**
 * The encoder flags of `render` → the MP4 fields of `OutputConfig`: `--codec=h264|hevc|x264` (default h264),
 * `--quality=<0..1>` VideoToolbox only, `--crf=<n>` x264 only (no mapping between them: the wrong codec is code 2),
 * `--encode-preset=draft|final`, `--pixel-format=yuv420p|yuv420p10le` (10-bit: HEVC only) and `--audio`. The session
 * checks the combination too; the CLI refuses it before the scene loads.
 */
function encoderOf(p: Parsed<(typeof MP4_FLAGS)[number]>, cwd: string): Pick<OutputConfig, "codec" | "quality" | "crf" | "encode_preset" | "pixel_format" | "audio"> {
  const codec = value(p, "codec") ?? "h264";
  if (codec !== "h264" && codec !== "hevc" && codec !== "x264") throw usageError(`--codec=${codec}: expected h264, hevc or x264`);
  const q = value(p, "quality");
  const quality = q === undefined ? undefined : Number(q);
  if (quality !== undefined && !(q !== "" && quality >= 0 && quality <= 1))
    throw usageError(`--quality=${String(q)}: expected a number in 0..1 (VideoToolbox Quality)`);
  if (quality !== undefined && codec === "x264") throw usageError("--quality is VideoToolbox only; x264 takes --crf");
  const c = value(p, "crf");
  const crf = c === undefined ? undefined : Number(c);
  if (crf !== undefined && !(c !== "" && Number.isInteger(crf) && crf >= 0 && crf <= 51))
    throw usageError(`--crf=${String(c)}: expected an integer in 0..51 (x264 CRF)`);
  if (crf !== undefined && codec !== "x264") throw usageError("--crf is x264 only (--codec=x264); VideoToolbox takes --quality");
  const pixel = value(p, "pixel-format");
  if (pixel !== undefined && pixel !== "yuv420p" && pixel !== "yuv420p10le") throw usageError(`--pixel-format=${pixel}: expected yuv420p or yuv420p10le`);
  if (pixel === "yuv420p10le" && codec !== "hevc") throw usageError("--pixel-format=yuv420p10le: 10-bit is HEVC only (--codec=hevc)");
  const preset = value(p, "encode-preset") ?? "final";
  if (preset !== "final" && preset !== "draft") throw usageError(`--encode-preset=${preset}: expected draft or final`);
  const audio = audioOf(p, cwd);
  return {
    codec,
    encode_preset: preset === "final" ? "Final" : "Draft",
    ...(quality === undefined ? {} : { quality }),
    ...(crf === undefined ? {} : { crf }),
    ...(pixel === undefined ? {} : { pixel_format: pixel }),
    ...(audio === undefined ? {} : { audio }),
  };
}

/**
 * `oxtrope render <entry> <id> <out.mp4> [--json] [--out-dir=<dir>] [flags]`: a `Video` session in this one process,
 * one scene load, the frames of `--frames`/`--every-nth-frame` in order into one MP4 (written atomically), after taking
 * the render lock. `--json` prints the `FinishReport` on `stdout`; `emit` is then `OX_USAGE` (`stdout` is the JSON's),
 * otherwise its lines go to `stdout` as in `still`. `--raw-rgba` writes the frames as straight RGBA8 to `stdout`
 * instead (`<out>` is left out or `-`, and with `--transparent` alpha is kept): it excludes `--json`, the MP4 flags and
 * `emit` (all code 2).
 */
async function renderCommand(args: readonly string[], cwd: string): Promise<void> {
  const p = parseArgs(args, COMMANDS.render.flags);
  setLogLevel(p);
  const raw = has(p, "raw-rgba");
  const [entry, id, outArg, ...extra] = p.positionals;
  if (extra.length > 0) throw usageError(`unexpected argument ${JSON.stringify(extra[0])}`);
  if (raw && has(p, "json")) throw usageError("--json and --raw-rgba both own stdout; give one");
  if (raw && outArg !== undefined && outArg !== "-")
    throw usageError(`--raw-rgba writes the frames to stdout; leave out <out> or give - (not ${JSON.stringify(outArg)})`);
  const mp4Flag = MP4_FLAGS.find((f) => has(p, f));
  if (raw && mp4Flag !== undefined) throw usageError(`--${mp4Flag} is an MP4 flag; --raw-rgba writes raw RGBA`);
  if (id === undefined || (!raw && outArg === undefined))
    throw usageError(`usage: ${usageOf("render")} | oxtrope render <entry> <id> --raw-rgba [flags]`);
  if (!raw && has(p, "transparent")) throw usageError("--transparent: an MP4 has no alpha channel; --raw-rgba carries straight alpha");
  const output: OutputConfig = raw
    ? { path: "-", kind: "RawPipe", transparent: has(p, "transparent"), scale: scaleOf(p), encode_preset: "Final" }
    : { path: resolve(cwd, outArg ?? ""), kind: "Mp4", transparent: false, scale: scaleOf(p), ...encoderOf(p, cwd) };
  const dpr = dprOf(p);
  const readyTimeout = readyTimeoutOf(p);
  const flags = values(p, "flag");
  if (flags.includes("")) throw usageError("--flag= needs a name");
  const outDir = outDirOf(p, cwd);
  const width = dimensionOf(p, "width");
  const height = dimensionOf(p, "height");
  const timing = timingOf(p);
  const minMemory = minMemoryOf(p);
  const json = has(p, "json");

  const { session: base, stores } = session(p, cwd, "Video");
  const config = withDebug(p, cwd, base);
  const frames = frameSelection(p);
  const nth = frames !== undefined && !("list" in frames) ? (frames.everyNth ?? 1) : 1;
  // The sound plays at the composition's rate; the driver checks this too.
  if (has(p, "audio") && nth > 1)
    throw usageError(
      `--audio with --every-nth-frame=${String(nth)}: the picture would play ${String(nth)}× faster than the sound, so the combination has no defined meaning`,
    );
  const sceneProps = props(p, cwd);
  const report = await render({
    session: config,
    stores,
    projectDir: cwd,
    ...loading,
    entry: entryOf(cwd, entry),
    id,
    // `render`: the kind of run of `render`/`still`, sub-frames on.
    env: { mode: "render", dpr, subFrames: true, flags: new Set(flags) },
    ...(sceneProps === undefined ? {} : { props: sceneProps }),
    ...(frames === undefined ? {} : { frames }),
    ...(readyTimeout === undefined ? {} : { readyTimeout }),
    output,
    ...(outDir === undefined ? {} : { outDir }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...timing,
    ...minMemory,
    // Under `--json` `stdout` is the report's, under `--raw-rgba` the frames': no `emit` sink, so `emit` is
    // `OX_USAGE`.
    ...(json || raw ? {} : { emit: emitToStdout }),
  });
  if (json) writeAll(1, JSON.stringify(report) + "\n");
}

async function main(args: readonly string[]): Promise<void> {
  const [command, ...rest] = args;
  const cwd = process.cwd();
  if (command === "compositions") await compositions(rest, cwd);
  else if (command === "run") await run(rest, cwd);
  else if (command === "still") await still(rest, cwd);
  else if (command === "render") await renderCommand(rest, cwd);
  else throw usageError(`unknown command ${JSON.stringify(command)}`);
}

/** The first rejection nobody handled: an error of the run, with its own exit code. */
let unhandled: { readonly error: unknown } | undefined;
/** Whether the error line of the run is out: one line per process, through `log_line`. */
let reported = false;
/** `main` has returned: no frame loop is left to throw a reported error. */
let done = false;

const fail = (err: unknown): void => {
  if (reported) return;
  reported = true;
  logError(err);
  process.exitCode = exitCodeOf(err);
};

// A rejection the scene left unhandled (e.g. a failed `writeOutput` under a promise nobody awaits) fails the run
// through the driver, as an exception in a frame does, instead of Node's default crash (exit code 1 and a raw
// stack). After the run it is reported directly.
process.on("unhandledRejection", (reason) => {
  unhandled ??= { error: reason };
  if (done) fail(reason);
  else reportFatal(reason);
});

try {
  // The launcher's end stops this process, before any code of the project runs. Not for the processes a scene starts:
  // the launcher is not their parent.
  const launcher = process.env.OXTROPE_LAUNCHER_PID;
  delete process.env.OXTROPE_LAUNCHER_PID;
  if (launcher !== undefined) watch_launcher(Number(launcher));
  await main(commandLine);
} catch (err) {
  fail(err);
}
done = true;
if (unhandled !== undefined) fail(unhandled.error);
