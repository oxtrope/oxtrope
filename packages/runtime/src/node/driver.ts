// The `render()` driver: the host entry of `@oxtrope/runtime/driver`, called by the CLI. The frame loop behind the
// frontend seam is ./loop.ts.
//
// Startup order: the session and `installRuntime`, then `registerLoader`, then the entry. The runtime is React-free;
// the entry's frontend (`@oxtrope/react` and the `react` it loads) and the modules that import `@oxtrope/2d` come
// through `await import()` once the hooks resolve them, so the driver and the scenes share one.
import { totalmem } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getHeapStatistics } from "node:v8";
import { RenderSession, type FinishReport, type MemorySnapshotDto, type OutputConfig, type SessionConfig } from "../../native/index.js";
import type { RenderEnv } from "../core/env.ts";
import type { AwaitMetadata, ResolvedTrack } from "../core/register.ts";
import { sceneError, usageError } from "../core/errors.ts";
import type { EmitSink, OutputSink } from "../core/outputs.ts";
import { readiness } from "../core/readiness.ts";
import { releaseAllImageForms } from "./canvas.ts";
import { releaseCanvasText } from "./canvas-text.ts";
import { reportUnused } from "./canvas-unused.ts";
import type { StoreEntry } from "./config.ts";
import { planFrames, type FrameSelection } from "./frames.ts";
import { registerLoader, saveTransforms } from "./loader.ts";
import { fontsLoaded } from "./fonts.ts";
import { Governor, MIN_MEMORY_MIB, admit, collectGarbage, governorForced, lightRender, shotEnd } from "./governor.ts";
import { log_line } from "./log.ts";
import { openOutputs } from "./outputs.ts";
import { assetRegistry, assetSummary } from "./registry.ts";
import { armLoaders, disarmLoaders, installRuntime } from "./runtime.ts";
import { throwIfFatal } from "./stages.ts";
import { throwIfFailed, watchFailure, type Failure } from "./failure.ts";
import { sceneUrl } from "./urls.ts";
import { setEngineTimers, takeEngineTimers } from "./engine-timers.ts";

// Host exports for the CLI and other hosts, without the scene API. The package root is the scene API only; every
// host-only name is here.
export { RenderSession, version, watch_launcher } from "../../native/index.js";
export type {
  DebugConfig, EncodeStatsDto, EngineVersion, FinishReport, MemoryPressure, MemorySnapshotDto, OutputConfig,
  PublicOverride, SessionConfig, SessionMode, StoreSpec,
} from "../../native/index.js";
export { EXIT_CODES, errorLines, exitCodeOf, memoryError, usageError, type ErrorCode } from "../core/errors.ts";
// The engine log: the level once per process, every engine line through `log_line`.
export { LOG_LEVELS, logError, log_line, set_log_level, type LogLevel } from "./log.ts";
export { TMP_DIR, type EmitSink } from "../core/outputs.ts";
export type { RenderEnv } from "../core/env.ts";
// The one `oxtrope.config.json` loader, for the CLI and other hosts.
export {
  codeDigest, loadConfig, sessionConfig,
  type OxtropeConfig, type Overlay, type StoreEntry, type StudioConfig,
} from "./config.ts";
export { planFrames, type FrameSelection } from "./frames.ts";
// An error of the run outside a frame's own code (the CLI's `unhandledRejection`): thrown by the frame loop.
export { reportFatal } from "./stages.ts";
// The `oxtrope-diff` and `oxtrope-replay` binaries of the platform package, for `oxtrope diff` and `oxtrope replay`.
export { diffBinary, replayBinary } from "./platform.ts";

/** The readiness limit's default, in seconds (`--ready-timeout`). */
export const READY_TIMEOUT_S = 120;

/** What one host process loads: the session, the project and its entry. */
export interface HostOptions {
  readonly session: SessionConfig;
  /** The configured stores with their `version` (`loadConfig`). */
  readonly stores: readonly StoreEntry[];
  /** The scene project: the runtime peers resolve from here. */
  readonly projectDir: string;
  /** Where `@oxtrope/*` resolves from; by default this package's own location. */
  readonly launcherDir?: string;
  /** The folder where the loader keeps its transforms; without it nothing is kept. */
  readonly transformCacheDir?: string;
  /** The entry: an `index.ts`/`.tsx` that calls `register(specs)`. */
  readonly entry: string;
}

/** `compositions`: the host and the readiness limit for Promises from `metadata`. */
export interface ListOptions extends HostOptions {
  /** The readiness limit in seconds; default `READY_TIMEOUT_S`. */
  readonly readyTimeout?: number;
}

export interface RenderOptions extends HostOptions {
  /** `renderEnv()` of the run. */
  readonly env: RenderEnv;
  readonly id: string;
  /** Composition props over the spec's `defaultProps`. */
  readonly props?: object;
  /** Without one, every frame of the composition. */
  readonly frames?: FrameSelection;
  /** `--ready-timeout=<s>`; default `READY_TIMEOUT_S`. */
  readonly readyTimeout?: number;
  /** Where `emit` lines go (`run`: `stdout`); without one `emit` is a usage error. */
  readonly emit?: EmitSink;
  /**
   * `--out-dir=<dir>`: where `writeOutput` writes, with `manifest.json` at the end of the pass. Without one every
   * `writeOutput` fails the run with `OX_USAGE`.
   */
  readonly outDir?: string;
  /**
   * The output of a GPU session (`configure`): `Still` writes PNG, one file or a `{frame}` pattern; `Video` an MP4.
   */
  readonly output?: OutputConfig;
  /**
   * `--width=<px>`, `--height=<px>`: each replaces its dimension of the composition after `metadata(props)`, for the
   * scene (`useVideo()`), the 2D lowering and the output. An integer > 0, otherwise `OX_USAGE`.
   */
  readonly width?: number;
  readonly height?: number;
  /**
   * `--fps=<N>`, `--duration=<N>`: replace the composition's `fps` and `durationInFrames` after `metadata(props)`, as
   * `width`/`height` do; the frame plan follows `durationInFrames`. Each an integer > 0 (`durationInFrames` in frames,
   * no seconds form), otherwise `OX_USAGE`.
   */
  readonly fps?: number;
  readonly durationInFrames?: number;
  /**
   * `--min-memory=<MB>` (MB = MiB): render admission ends the run with `OX_MEMORY` before its first frame when
   * `Hard_eff` is below it. Default `MIN_MEMORY_MIB`.
   */
  readonly minMemoryMiB?: number;
}

/** One entry of `compositions --json`, for tools. */
export interface CompositionInfo {
  readonly id: string;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly frames: number;
}

/** The readiness limit in seconds: `READY_TIMEOUT_S` unless given; a value that is not > 0 = `OX_USAGE`. */
function readyLimit(readyTimeout: number | undefined): number {
  const limit = readyTimeout ?? READY_TIMEOUT_S;
  if (!(Number.isFinite(limit) && limit > 0)) throw usageError(`--ready-timeout=${String(limit)} is not a number > 0`);
  return limit;
}

/**
 * The wait for a Promise from `metadata(props)` or from the props schema's `validate` (`what`): under the readiness
 * limit, counted on the runtime's monotonic clock (Node timers) from the call; past it a scene error (exit code 1)
 * naming the composition, with the pending loader keys and the flag every host takes (`--ready-timeout`). A session
 * failure ends the wait with its reason.
 */
function metadataWait(id: string, failure: Failure, limitS: number, what = "metadata()"): AwaitMetadata {
  return async <T>(promise: PromiseLike<T>): Promise<T> => {
    throwIfFailed(failure);
    let timer: NodeJS.Timeout | undefined;
    // Resolves (with nothing) at the limit or at a session failure; the Promise's own rejection passes through.
    const stop = new Promise<null>((resolve) => {
      timer = setTimeout(() => { resolve(null); }, limitS * 1000);
      failure.wake = () => { resolve(null); };
    });
    try {
      const settled = await Promise.race([Promise.resolve(promise).then((value) => ({ value })), stop]);
      if (settled !== null) return settled.value;
      throwIfFailed(failure);
      const keys = readiness().keys;
      throw sceneError(
        `composition ${id}: ${what} did not settle within ${String(limitS)} s (--ready-timeout); ` +
          `pending loader keys: ${keys.length > 0 ? keys.join(", ") : "none"}`,
      );
    } finally {
      clearTimeout(timer);
      failure.wake = null;
    }
  };
}

type Core = typeof import("../core/index.ts");
type Three = typeof import("three");

/**
 * Startup: the session and `installRuntime`, `registerLoader`, the three loader patches, then the entry. `use` runs
 * with the loaded host; the session is aborted unless `use` finished it.
 */
async function withHost<T>(
  options: HostOptions, env: RenderEnv | null, shims: { emit?: EmitSink; output?: OutputSink },
  use: (session: RenderSession, failure: Failure, core: Core, getThree: () => Three | null) => Promise<{ value: T; finished: boolean }>,
): Promise<T> {
  const session = RenderSession.create(options.session);
  // Once per session, caught at once: a rejection before the first race is not an `unhandledRejection`.
  const failure = watchFailure(session.failed());
  let finished = false;
  try {
    installRuntime(session, env, options.stores, shims);
    registerLoader({
      projectDir: options.projectDir,
      ...(options.launcherDir === undefined ? {} : { launcherDir: options.launcherDir }),
      ...(options.transformCacheDir === undefined ? {} : { transformCache: { dir: options.transformCacheDir, entry: options.entry } }),
    });
    const getThree = armLoaders(session, options.projectDir);
    // React's development build records `performance.measure` entries on every commit and never clears
    // them (the heap grows with the frame count); production unless the caller chose otherwise.
    process.env.NODE_ENV ??= "production";
    const core = await import("../core/index.ts");
    await import(pathToFileURL(options.entry).href);
    saveTransforms();
    // The fonts registered during module evaluation, before frame 0.
    await fontsLoaded();
    // An error the scene caught but the runtime reported (a `requestAnimationFrame` outside a frame).
    throwIfFatal();
    throwIfFailed(failure);
    const result = await use(session, failure, core, getThree);
    finished = result.finished;
    return result.value;
  } finally {
    disarmLoaders();
    if (!finished) session.abort();
  }
}

/**
 * `compositions`: the registry after `import(entry)`, without a React pass; each spec's values after
 * `metadata(defaultProps)`. No run: `renderEnv()` and `emit` are usage errors here.
 */
export async function listCompositions(options: ListOptions): Promise<CompositionInfo[]> {
  const limit = readyLimit(options.readyTimeout);
  return withHost(options, null, {}, async (session, failure, core) => {
    // One spec after another, each Promise from `metadata` under its own readiness limit.
    const value: CompositionInfo[] = [];
    for (const spec of core.compositions()) {
      // `metadata` gets what a run without `--props` gets: `defaultProps` through the schema. A schema may require a
      // field that only `--props` gives: if `defaultProps` fail it, `metadata` gets them as they are.
      let props: object = spec.defaultProps ?? {};
      try {
        props = await core.resolveProps(spec, undefined, metadataWait(spec.id, failure, limit, "propsSchema validate()"));
      } catch (err) {
        // Only the schema's issues fall back; a throw, a bad result or a wait past the limit fail as in a run.
        if (!(err instanceof core.PropsIssuesError)) throw err;
      }
      const video = await core.resolveVideo(spec, props, metadataWait(spec.id, failure, limit));
      throwIfFatal();
      value.push({ id: spec.id, fps: video.fps, width: video.width, height: video.height, frames: video.durationInFrames });
    }
    throwIfFatal();
    await session.finish();
    return { value, finished: true };
  });
}

/**
 * One render: a `NoGpu`, `Still` or `Video` session. The session renders the one composition `id`
 * (`SessionConfig.composition`). For each frame the loop (./loop.ts) settles the spec's `scene`, draws the tree's
 * `Stage`s and submits the native 2D packet of the same tree (in `NoGpu` it is validated, then dropped). `Still` writes
 * every frame before the next one, in the order of the selection; `Video` overlaps them (JS of frame N+1 while the GPU
 * and the compositor work on N and the sink on N−1) into one MP4. Returns the session's `FinishReport`. An error in a
 * frame carries that frame for the error line. With `outDir`, `manifest.json` is written once the session finished and
 * every `writeOutput` ended; a failed pass writes none.
 */
export async function render(options: RenderOptions): Promise<FinishReport> {
  const mode = options.session.mode;
  if ((mode !== "NoGpu") !== (options.output !== undefined))
    throw usageError(mode === "NoGpu" ? "render(): a NoGpu session takes no output" : `render(): a ${mode} session needs an output`);
  const limit = readyLimit(options.readyTimeout);
  // The out-dir before the session: one that cannot be made (`OX_IO`) or that holds a `manifest.json` of someone else
  // (`OX_USAGE`) fails the run before the scene loads.
  const outputs = await openOutputs(options.outDir);
  const shims = { output: outputs.sink, ...(options.emit === undefined ? {} : { emit: options.emit }) };

  let report: FinishReport;
  try {
    report = await renderFrames({ ...options, session: { ...options.session, composition: options.id } }, shims, limit, outputs.begin);
  } catch (err) {
    // A failed pass: the writes in flight end (their temporary files removed); no manifest.
    await outputs.settle();
    throw err;
  }
  // The end of the pass: every write done, then `manifest.json`.
  await outputs.finish();
  return report;
}

/**
 * A composition override (`--width`/`--height`/`--fps`/`--duration`): an integer > 0 that fits the session's `u32`,
 * otherwise `OX_USAGE`.
 */
function override(flag: "width" | "height" | "fps" | "duration", value: number | undefined): number | undefined {
  if (value !== undefined && !(Number.isInteger(value) && value > 0 && value <= 0xffff_ffff))
    throw usageError(`--${flag}=${String(value)}: expected an integer > 0`);
  return value;
}

/** The file extension AVFoundation reads a sound of MIME type `mime` by; `bin` when unknown. */
function soundExtension(mime: string): string {
  const type = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  const known: Record<string, string> = {
    "audio/wav": "wav", "audio/wave": "wav", "audio/x-wav": "wav", "audio/vnd.wave": "wav",
    "audio/aiff": "aif", "audio/x-aiff": "aif", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/aac": "aac",
    "audio/mp4": "m4a", "audio/x-m4a": "m4a", "video/mp4": "mp4", "video/quicktime": "mov", "audio/flac": "flac",
  };
  return known[type] ?? "bin";
}

/** How the driver reaches the session for a track's file. */
interface SoundFiles {
  resolveAsset(rel: string): string;
  stage(target: string, bytes: Uint8Array): string;
}

/**
 * The sound of an MP4 → `AudioMux`: the output's own tracks (each `--audio`) if it has any, which replace the declared
 * ones; otherwise the tracks of `audio(props)` (`resolveAudio`, validated: a bad track is `OX_SCENE`). A `staticFile`
 * src is resolved to its file by the session's `AssetResolver`; a `blob:` or `data:` src is staged by the session as a
 * temporary file next to the output, removed when the session ends. PNG and raw RGBA outputs have no sound: `audio()`
 * is not read for them. `undefined` = no tracks.
 */
async function soundOf(
  output: OutputConfig | undefined, declared: () => readonly ResolvedTrack[], files: SoundFiles,
): Promise<OutputConfig["audio"]> {
  if (output?.kind !== "Mp4") return undefined;
  if (output.audio !== undefined) return output.audio.tracks.length > 0 ? output.audio : undefined;
  const stem = basename(output.path).replace(/\.[^.]*$/, "");
  const tracks = [];
  for (const [i, t] of declared().entries()) {
    const url = sceneUrl(t.src, `audio() track ${String(i + 1)} src`);
    const staged = (bytes: Uint8Array, mime: string): string =>
      files.stage(join(dirname(output.path), `${stem}.sound${String(i + 1)}.${soundExtension(mime)}`), bytes);
    const path = url.scheme === "asset" ? files.resolveAsset(url.rel)
      : url.scheme === "blob" ? staged(new Uint8Array(await url.blob.arrayBuffer()), url.blob.type)
      : staged(url.body, url.mimeType);
    tracks.push({
      path, start_frame: t.at, trim_start: t.trim[0],
      ...(t.trim[1] === undefined ? {} : { trim_end: t.trim[1] }),
      volume: t.volume.map(([frame, gain]) => ({ frame, gain })),
    });
  }
  return tracks.length > 0 ? { tracks } : undefined;
}

/**
 * Sound (`--audio` or declared tracks) plays at the composition's rate, so the output's frames must be consecutive
 * composition frames; a step (`--every-nth-frame=N`, the picture N× faster than the sound) or a list with gaps has no
 * defined meaning: `OX_USAGE` before `configure`. The sinks check the frames they get too.
 */
function soundNeedsConsecutive(
  audio: OutputConfig["audio"], flag: boolean, selection: FrameSelection | undefined, frames: readonly number[],
): void {
  if (audio === undefined) return;
  const what = flag ? "--audio" : "the sound tracks of audio()";
  const nth = selection !== undefined && !("list" in selection) ? (selection.everyNth ?? 1) : 1;
  if (nth > 1)
    throw usageError(
      `${what} with --every-nth-frame=${String(nth)}: the picture would play ${String(nth)}× faster than the sound, so the combination has no defined meaning`,
    );
  const gap = frames.findIndex((f, i) => i > 0 && f !== (frames[i - 1] ?? 0) + 1);
  if (gap > 0)
    throw usageError(
      `${what} with frame ${String(frames[gap])} after frame ${String(frames[gap - 1])}: the picture would not play at the sound's rate, so the combination has no defined meaning`,
    );
}

/** The session and the frame loop of `render`; `begin` runs once the arguments are checked, before the first frame. */
async function renderFrames(
  options: RenderOptions, shims: { emit?: EmitSink; output: OutputSink }, limit: number, begin: () => Promise<void>,
): Promise<FinishReport> {
  return withHost(options, options.env, shims, async (session, failure, core, three) => {
    // After the hooks: `@oxtrope/2d` resolves from the launcher tree, the one instance the scene's frontend uses.
    const [{ runFrames }, { nativeBackend, sourceSizes }, { StageHost, setStageHost }] = await Promise.all([
      import("./loop.ts"), import("./packet.ts"), import("./stage-host.ts"),
    ]);

    const spec = core.compositions().find((s) => s.id === options.id);
    if (spec === undefined) throw usageError(`no composition ${JSON.stringify(options.id)} in ${options.entry}`);
    // The spec's `dispose`: once after the last frame, also after a failure (the frame's error wins).
    let ended = false;
    try {
      // The props schema: before `metadata` and the first frame; a bad field names itself.
      const props: object = await core.resolveProps(spec, options.props, metadataWait(spec.id, failure, limit, "propsSchema validate()"));
      throwIfFatal();
      const resolved = await core.resolveVideo(spec, props, metadataWait(spec.id, failure, limit));
      throwIfFatal();
      // The overrides win over the spec and `metadata`.
      const video = {
        width: override("width", options.width) ?? resolved.width,
        height: override("height", options.height) ?? resolved.height,
        fps: override("fps", options.fps) ?? resolved.fps,
        durationInFrames: override("duration", options.durationInFrames) ?? resolved.durationInFrames,
      };
      const frames = planFrames(video.durationInFrames, options.frames);
      // The sound tracks: `--audio`, else `audio(props)`; resolved before `configure`, which checks the files.
      const audio = await soundOf(options.output, () => core.resolveAudio(spec, props), {
        resolveAsset: (rel) => session.resolve_asset(rel),
        stage: (target, bytes) => session.stage_sound(target, bytes),
      });
      throwIfFatal();
      soundNeedsConsecutive(audio, options.output?.audio !== undefined, options.frames, frames);
      // The Governor test's forced levels, checked before the output is configured.
      const forced = governorForced(process.env);
      // `Still`/`Video`: the output and the pipeline threads (a `Video` session waits here for the render lock); no
      // ANGLE context until a `<Stage>` draws. The frame plan is never empty (`planFrames`). An MP4's sound is the
      // resolved list (an empty list: no sound); other outputs have none.
      const output = options.output?.kind === "Mp4" ? { ...options.output, audio: audio ?? { tracks: [] } } : options.output;
      // The output size: `configure` computes it, the one owner, and the 2D layers lower to it.
      let outputSize: { width: number; height: number } | undefined;
      if (output !== undefined) {
        // `--dump-layers` and `--record` write a folder per frame: one of someone else is refused before any work.
        session.check_frame_dirs([...frames]);
        outputSize = session.configure({ width: video.width, height: video.height, fps: video.fps, total_frames: video.durationInFrames }, output);
        // `configure` checked the path; several frames need `{frame}`, refused before rendering.
        if (output.kind === "Png" && frames.length > 1 && !output.path.includes("{frame"))
          throw usageError(`${String(frames.length)} frames into ${output.path}, which has no {frame}; add {frame} to write one PNG per frame`);
      }
      // Render admission: after `configure` (a `Video` session holds the render lock, so the memory is what this render
      // will have), before the first frame.
      const minMemory = options.minMemoryMiB ?? MIN_MEMORY_MIB;
      if (!(Number.isFinite(minMemory) && minMemory >= 0)) throw usageError(`--min-memory=${String(minMemory)}: expected MB ≥ 0`);
      const snapshot = (): MemorySnapshotDto => session.memory_snapshot(getHeapStatistics().used_heap_size);
      const start = snapshot();
      const memory = admit(totalmem(), start, minMemory);
      const MB = 2 ** 20;
      log_line(
        "Verbose",
        `oxtrope: memory: Hard_eff ${String(Math.floor(memory.hardEff / MB))} MB, Soft_eff ${String(Math.floor(memory.softEff / MB))} MB` +
          (forced ? "; Governor levels forced at every check (OXTROPE_GOVERNOR=forced)" : ""),
      );
      // The stages of the run: `Still` and `Video` draw them on the GPU, `NoGpu` on `NullRenderer`s.
      const stages = new StageHost({ session: output === undefined ? null : session, three, env: core.renderEnv() });
      setStageHost(stages);
      // The native 2D lowering in every session. `NoGpu` is a dry run: each canvas has its size and an empty `rgba`,
      // and `submit_packet` validates the packet and drops it.
      const packet = nativeBackend(
        video.width, video.height,
        (id, w, h, rgba) => {
          session.upload_canvas_rgba(id, w, h, rgba);
        },
        (id) => {
          session.release_canvas(id);
        },
        output !== undefined,
        // The 2D layers are drawn at the output size `configure` gave.
        outputSize,
      );
      // `--profile`: `v8_heap_mb` comes from JS through `memory_snapshot`, once per frame before its packet.
      const profiling = options.session.debug?.profile_path !== undefined;
      // The engine timers' JS half from here on, like the frame's `js_ms` from `configure` (the native half counts in
      // the session from its creation, and no binding call precedes `configure`).
      setEngineTimers(profiling);
      // The Soft and Hard levels on the admission's budget. Soft: the CPU copies of every image uploaded or drawn
      // (`release_shot_images`, which keeps those the last packet draws, with the SVG documents and rasters; a shot end
      // keeps the copies), the canvas forms, the text layout, outline and metrics cache (`release_text_cache`) with the
      // canvas binding's run cache (`releaseCanvasText`), then the "soft" evictors. The engine keeps no FBO pool (the
      // render-target pool is the project's), so idle FBOs go through the project's "soft" evictors. Hard: the "hard"
      // evictors, the singleton's `renderLists.dispose()` (explicitly, not through a stage's proxy) and, at a shot
      // boundary, `global.gc()` (`--expose-gc`, which the launcher passes; a host without it skips the collection); off
      // a boundary one last-resort `global.gc()` when still past `Hard_eff`. The Soft level at a shot boundary runs
      // `collect` after the soft release. What the current check released, with its frame and whether it is a shot
      // boundary.
      let released = { frame: 0, boundary: false, images: 0, forms: 0, text: 0, gc: false };
      const collect = (): void => {
        if (collectGarbage()) released.gc = true;
      };
      const governor = new Governor(memory, start, {
        snapshot,
        soft: () => {
          released.images += session.release_shot_images();
          // The canvas forms of the images, counted in their entries' cost.
          released.forms += releaseAllImageForms();
          // The native text cache and, with it, the canvas binding's runs and kept outlines (the outline table starts
          // a new generation).
          released.text += session.release_text_cache() + releaseCanvasText();
          core.runCacheEvictors("soft");
        },
        hard: (boundary) => {
          core.runCacheEvictors("hard");
          stages.disposeRenderLists();
          if (boundary) collect();
        },
        collect,
        // After the releases and before code 5 is decided: a run ending with code 5 still logs what its last check
        // released.
        report: (level) => {
          log_line(
            "Verbose",
            `oxtrope: Governor at frame ${String(released.frame)}: ${level} level; released ${String(released.images)} images` +
              (level === "hard" || released.boundary ? `; gc ${released.gc ? "run" : "not run"}` : "") +
              `; canvas forms of ${String(released.forms)} images; text cache of ${String(released.text)} bytes`,
          );
        },
      }, forced);
      await begin();
      let first = true;
      // `ctx.env` = `renderEnv()`: `installRuntime` set it from `options.env`.
      await runFrames({
        spec, props, video, env: core.renderEnv(), frames, failure, limitS: limit, sizes: sourceSizes(), packet, stages,
        // Each `Stage3d` layer carries its stage's `StageFrameRef` of this frame; `NoGpu` validates without.
        submit: (frame, p) => {
          if (profiling) {
            session.memory_snapshot(getHeapStatistics().used_heap_size);
            // The JS half of the engine timers, measured since the last packet.
            const { readbackMs, drawImageMs, spriteReadMs } = takeEngineTimers();
            session.note_engine_js(readbackMs, drawImageMs, spriteReadMs);
          }
          session.submit_packet(frame, p.shots, p.groups, p.layers);
          assetRegistry()?.frameDone();
          // After every packet the handles this packet does not use are released; in-flight frames hold their own
          // copies.
          const canvases = packet.releaseCanvases();
          if (canvases > 0) log_line("Verbose", `oxtrope: frame ${String(frame)}: released ${String(canvases)} canvas handles`);
          // No stage up to the first packet and more frames to come: a light render.
          if (first && frames.length > 1 && !stages.used) lightRender();
          first = false;
        },
        // The Governor's "shot" level at each shot end. The images' CPU copies stay (a later shot uploads them again
        // without a decode); they go at the Soft level.
        shotEnd: (frame, remaining) => {
          const { svg } = shotEnd({
            evictors: () => { core.runCacheEvictors("shot", { remaining }); },
            svg: () => session.release_svg_images(),
          });
          // The canvas forms of every image: a later shot converts again what it draws.
          const forms = releaseAllImageForms();
          // `ResourceRegistry`: what only the ended shot used is detached and may leave.
          assetRegistry()?.shotEnd();
          log_line(
            "Verbose",
            `oxtrope: shot end at frame ${String(frame)}: released ${String(svg)} SVG documents and rasters; ${String(stages.slotCount())} stage slots; canvas forms of ${String(forms)} images`,
          );
        },
        // The Governor's Soft and Hard levels at each shot end and every 30 frames.
        govern: (frame, boundary) => {
          released = { frame, boundary, images: 0, forms: 0, text: 0, gc: false };
          governor.check(boundary);
        },
      });
      ended = true;
      setEngineTimers(false);
      // The registry's counts (its asset cache hits).
      const registry = assetRegistry();
      if (registry !== undefined) log_line("Verbose", assetSummary(registry));
      // `run --gpu=none` uploads nothing, so there it would name every canvas.
      if (output !== undefined) reportUnused();
      spec.dispose?.();
    } catch (err) {
      setEngineTimers(false);
      if (!ended) {
        try {
          spec.dispose?.();
        } catch {
          // the run's error wins
        }
      }
      throw err;
    }
    throwIfFatal();
    return { value: await session.finish(), finished: true };
  });
}
