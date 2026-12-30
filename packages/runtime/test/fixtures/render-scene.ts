// Child process for driver.test.ts: one `render()` per process, as in the CLI.
// No static import of `react` here or in the driver: the scene's `react` comes from the project.
// Prints one JSON line `{ report | error, log, ahead }` (`ahead`: the canvases read ahead of their upload) and
// sets the exit code from `EXIT_CODES`.
// argv[2]: JSON `{ projectDir, launcherDir, entry, id, props?, frames?, readyTimeout?, publicDir?, dpr?, list?, outDir?, verbose? }`;
// with `list`, `listCompositions()` (`compositions`) instead of a render, printed as `{ list | error }`.
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { errorLines, exitCodeOf } from "../../src/core/errors.ts";
import { canvasesAhead } from "../../src/node/canvas-ahead.ts";
import { listCompositions, render, set_log_level, type FrameSelection, type SessionConfig } from "../../src/node/driver.ts";

interface Args {
  projectDir: string;
  launcherDir: string;
  entry: string;
  id: string;
  props?: Record<string, unknown>;
  frames?: FrameSelection;
  readyTimeout?: number;
  /** The session's public dir (`asset://` root); default the working directory. */
  publicDir?: string;
  /** `renderEnv().dpr` (`--dpr`); default 1. */
  dpr?: 1 | 2;
  /** `compositions` instead of a render. */
  list?: boolean;
  /** A `Still` session (`renderEnv().mode` `render`) writing PNGs to `path` (a `{frame}` pattern for several frames). */
  still?: { path: string; transparent?: boolean };
  /** `renderEnv().subFrames`; default off. */
  subFrames?: boolean;
  /** A `Video` session with an MP4 output to `x.mp4` and this `--audio` file (the frame check runs before
   * `configure`, so no render lock is taken). */
  mp4Audio?: string;
  /** A `Video` session with an MP4 output to `x.mp4` without `--audio` (the composition's declared tracks). */
  mp4?: boolean;
  /** `--out-dir`: where `writeOutput` writes; without one a write fails the run. */
  outDir?: string;
  /** `--log=verbose`. */
  verbose?: boolean;
}

const args = JSON.parse(process.argv[2] ?? "{}") as Args;
const out: Record<string, unknown> = {};
const session: SessionConfig = {
  mode: args.mp4Audio !== undefined || args.mp4 === true ? "Video" : args.still === undefined ? "NoGpu" : "Still", public_dir: args.publicDir ?? process.cwd(), public_overrides: [], stores: [],
  font_dirs: [], render_slots: 1,
  // The GPU tests' shader cache stays in their temporary directory.
  ...(args.still === undefined ? {} : { shader_cache_dir: join(dirname(args.still.path), "shaders") }),
};
if (args.verbose === true) set_log_level("Verbose");
try {
  if (args.list === true)
    out.list = await listCompositions({
      session, stores: [], projectDir: args.projectDir, launcherDir: args.launcherDir, entry: args.entry,
      ...(args.readyTimeout === undefined ? {} : { readyTimeout: args.readyTimeout }),
    });
  else out.report = await render({
    session,
    stores: [],
    env: { mode: args.still === undefined ? "inspect" : "render", dpr: args.dpr ?? 1, subFrames: args.subFrames ?? false, flags: new Set() },
    ...(args.still === undefined ? {} : {
      output: { path: args.still.path, kind: "Png", encode_preset: "Final", transparent: args.still.transparent ?? false, scale: 1 },
    }),
    ...(args.mp4Audio === undefined && args.mp4 !== true ? {} : {
      output: {
        path: "x.mp4", kind: "Mp4", encode_preset: "Final", transparent: false, scale: 1,
        ...(args.mp4Audio === undefined ? {} : { audio: { tracks: [{ path: args.mp4Audio, start_frame: 0, trim_start: 0, volume: [] }] } }),
      },
    }),
    projectDir: args.projectDir,
    launcherDir: args.launcherDir,
    entry: args.entry,
    id: args.id,
    ...(args.props === undefined ? {} : { props: args.props }),
    ...(args.frames === undefined ? {} : { frames: args.frames }),
    ...(args.readyTimeout === undefined ? {} : { readyTimeout: args.readyTimeout }),
    ...(args.outDir === undefined ? {} : { outDir: args.outDir }),
  });
} catch (err) {
  const e = err as { code?: unknown; message?: unknown };
  out.error = { code: e.code, message: e.message, line: errorLines(err) };
  process.exitCode = exitCodeOf(err);
}
try {
  // The entry is already evaluated (ESM cache): the same module instance the driver rendered.
  const mod = (await import(pathToFileURL(args.entry).href)) as { log?: unknown };
  out.log = mod.log;
} catch {
  // the entry failed to load
}
out.ahead = canvasesAhead;
process.stdout.write(JSON.stringify(out) + "\n");
