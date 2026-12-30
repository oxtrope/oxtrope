// The launcher: every command of the `oxtrope` binary, once `--help` is out of the way. `--version` is answered here;
// `diff` and `replay` run their binaries of the platform package; every other command runs in a child
// `process.execPath` with the engine's Node flags and the V8 heap budget, in its own process group.
// Streams: JSON on stdout, logs on stderr (the error line through `log_line` at the default level: the launcher takes no
// `--log`). Exit through `process.exitCode` from `EXIT_CODES`, never `process.exit`.
//
// A child past its V8 heap budget: V8 aborts the process (SIGABRT), which no JS in the child can catch. Node writes its
// diagnostic report on such a fatal error (`--report-on-fatalerror`) into a private directory the launcher made; a
// report whose trigger is `OOMError` turns the abort into `OX_MEMORY` (code 5) with the budget named, and the launcher
// removes the child's temporary output files (their names carry its pid) and the report.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { enableCompileCache } from "node:module";
import { constants, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { v8HeapMiB } from "./budget.ts";
import { codeCacheDir, pruneCodeCache } from "./codecache.ts";
import { COMMANDS } from "./commands.ts";
import { writeAll } from "./streams.ts";

// Node's compile cache, before the engine's modules: a static import would load them first. A `NODE_COMPILE_CACHE` or
// `NODE_DISABLE_COMPILE_CACHE` the caller set wins. Without a folder of ours no call: Node would take one in the
// temporary directory.
const codeCache = codeCacheDir();
if (codeCache !== undefined) enableCompileCache(codeCache);
// The host entry: it loads no `react` before the loader hooks (one `react` per process).
const { diffBinary, exitCodeOf, logError, memoryError, replayBinary, usageError, version } = await import("@oxtrope/runtime/driver");
const { outputDirs, removeTempFiles } = await import("./tempfiles.ts");

/** The report Node writes when the child dies of a fatal error (`reportDir` the launcher's private directory). */
const REPORT = "fatal.json";
/** The child's Node flags. */
const childFlags = (ramBytes: number, inspect: string | undefined, reportDir: string): string[] => [
  // Selects the `oxtrope` branch of a project's package `imports` (such as an `#engine` alias).
  "--conditions=oxtrope",
  `--max-old-space-size=${String(v8HeapMiB(ramBytes))}`,
  // Bound V8's young-generation semi-space (default 32 MiB) to keep the memory of lightweight renders low.
  "--max-semi-space-size=2",
  // The Governor.
  "--expose-gc",
  "--enable-source-maps",
  // A V8 heap past its budget is told by the report's trigger (`heapOverrun`); no environment in it.
  "--report-on-fatalerror", `--report-directory=${reportDir}`, `--report-filename=${REPORT}`, "--report-exclude-env",
  ...(inspect === undefined ? [] : [inspect]),
];

/** Whether the child died of a V8 heap past its limit: its fatal-error report says so (Node's trigger `OOMError`). */
function heapOverrun(reportDir: string): boolean {
  try {
    const report = JSON.parse(readFileSync(join(reportDir, REPORT), "utf8")) as { header?: { trigger?: unknown; event?: unknown } };
    const event = report.header?.event;
    return report.header?.trigger === "OOMError" || (typeof event === "string" && /heap out of memory/i.test(event));
  } catch {
    return false;
  }
}

function printVersion(args: readonly string[]): void {
  const v = version();
  if (args.includes("--json")) {
    // `EngineVersion`, for tools.
    writeAll(1, JSON.stringify(v) + "\n");
  } else {
    // Text for humans, unversioned.
    writeAll(
      1,
      `oxtrope ${v.version}\n` +
        `commit: ${v.commit}\n` +
        `ANGLE: ${v.angle_revision ?? "none"}\n` +
        `ABI: ${v.abi_hash}\n` +
        `platform: ${v.platform}\n`,
    );
  }
}

/**
 * How long after the first signal another one is still the same Ctrl-C: `npx` and `npm` pass on what the terminal has
 * already sent to the whole process group, and a second signal ends the child without its cleanup.
 */
const REPEAT_MS = 1000;
/** How long after a repeated signal a child may still be there: a scene's own signal handler can have taken it. */
const KILL_MS = 1000;

/**
 * Starts and supervises a child: the first `SIGINT`/`SIGTERM` is forwarded (`SIGHUP` as `SIGTERM`), and so is every one
 * that comes `REPEAT_MS` after it or later, which ends the child at once; one still there `KILL_MS` after that is killed
 * (`ended` learns it). A child that cannot start is exit code 2; a child ended by a signal gives `128 + signo`, a killed
 * one with the signal that was passed on. The handlers are installed before `start` forks: a signal that arrives once
 * the child exists would otherwise end the launcher by the default action and leave the child running. Signal handlers
 * run from the event loop, after this function has returned, so `child` is set by the time `forward` reads it; if
 * `start` throws, the handlers are removed before the error goes on.
 */
function supervise(
  file: string,
  start: () => ChildProcess,
  ended: (child: ChildProcess, signal: NodeJS.Signals | null, killed: boolean) => number | undefined = () => undefined,
  settled: () => void = () => undefined,
): void {
  let first: number | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  /** The signal in whose place the child was killed. */
  let killedFor: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals): void => {
    const now = performance.now();
    if (first === undefined) first = now;
    else if (now - first < REPEAT_MS) return;
    else {
      killTimer ??= setTimeout(() => {
        killedFor = signal;
        child.kill("SIGKILL");
      }, KILL_MS);
    }
    child.kill(signal);
  };
  const onInt = (): void => {
    forward("SIGINT");
  };
  const onTerm = (): void => {
    forward("SIGTERM");
  };
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  process.on("SIGHUP", onTerm);

  const off = (): void => {
    clearTimeout(killTimer);
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    process.off("SIGHUP", onTerm);
  };
  let child: ChildProcess;
  try {
    child = start();
  } catch (err) {
    off();
    settled();
    throw err;
  }
  child.on("error", (err) => {
    off();
    settled();
    logError(usageError(`cannot start ${file}: ${err.message}`));
    process.exitCode = 2;
  });
  child.on("exit", (code, signal) => {
    off();
    try {
      const by = signal === "SIGKILL" ? (killedFor ?? signal) : signal;
      process.exitCode = ended(child, signal, by !== signal) ?? code ?? 128 + (by === null ? 0 : constants.signals[by]);
    } finally {
      settled();
    }
  });
}

/** For every process the launcher starts, over a value of the caller's: it stops when this process has ended. */
const launcherPid = { OXTROPE_LAUNCHER_PID: String(process.pid) };

/**
 * The child's environment, a value the caller set staying in each case:
 * - macOS: `MallocLargeCache=0`: libmalloc otherwise keeps freed large blocks for reuse, dirty, in the process's
 *   footprint, so a scene that loads a large place once carries what it freed on the way. libmalloc reads it when the
 *   process starts, so the launcher sets it.
 * - `OXTROPE_DEBUG=1`: Metal's API and shader validation in the child, whose Metal device does not exist yet (Metal
 *   reads these when it loads). The rest of the debug mode is the engine's.
 * - `OXTROPE_METAL_CAPTURE=<frame>`: `MTL_CAPTURE_ENABLED=1`, which Metal reads when it loads, so `MTLCaptureManager`
 *   can write the frame's `.gputrace`. The capture itself is the engine's.
 * - `NODE_COMPILE_CACHE`: the variable rather than a call in the child, whose own modules Node compiles before any of
 *   its code runs.
 */
function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...(process.platform === "darwin" && { MallocLargeCache: "0" }),
    ...(env.OXTROPE_DEBUG === "1" && { MTL_DEBUG_LAYER: "1", MTL_SHADER_VALIDATION: "1", MTL_SHADER_VALIDATION_REPORT_TO_STDERR: "1" }),
    ...(env.OXTROPE_METAL_CAPTURE !== undefined && { MTL_CAPTURE_ENABLED: "1" }),
    ...(codeCache !== undefined && { NODE_COMPILE_CACHE: codeCache }),
    ...env,
    ...launcherPid,
  };
}

/**
 * Runs the subcommand in the child Node, in its own process group. A child that dies of a V8 heap past its budget ends
 * the run with `OX_MEMORY` (code 5), its temporary files removed.
 */
function launch(args: readonly string[], inspect: string | undefined): void {
  const childEntry = fileURLToPath(new URL("./child.js", import.meta.url));
  // Where a scene's `@oxtrope/*` imports resolve from: the package whose command this is. `@oxtrope/react` has the `bin`,
  // and a package manager that hides undeclared packages does not show it to this one.
  const launcherDir = dirname(realpathSync(process.argv[1] ?? childEntry));
  const ram = totalmem();
  const reportDir = mkdtempSync(join(tmpdir(), "oxtrope-report-"));
  supervise(
    process.execPath,
    () =>
      spawn(process.execPath, [...childFlags(ram, inspect, reportDir), childEntry, launcherDir, ...args], {
        stdio: "inherit",
        detached: true,
        env: childEnv(process.env),
      }),
    (child, signal, killed) => {
      const overrun = signal !== null && heapOverrun(reportDir);
      if ((killed || overrun) && child.pid !== undefined) removeTempFiles(outputDirs(args), child.pid);
      if (!overrun) return undefined;
      const err = memoryError(
        `the scene's JavaScript ran out of the V8 heap budget of ${String(v8HeapMiB(ram))} MiB ` +
          `(clamp(0.12·RAM, 2, 8 GB) of ${String(Math.round(ram / 2 ** 20))} MiB RAM): the scene must hold less ` +
          "at once; --min-memory checks the memory free at the start, not this heap",
      );
      logError(err);
      return exitCodeOf(err);
    },
    // the report directory goes in every case: the child ended, failed to start, or `spawn` threw
    () => {
      rmSync(reportDir, { recursive: true, force: true });
    },
  );
  // While the child runs, so that it costs the command no time.
  if (codeCache !== undefined) pruneCodeCache(codeCache);
}

/**
 * `oxtrope diff <a.png> <b.png> [--diff-out=<d.png>] --json`: the `oxtrope-diff` process with the arguments as given,
 * its streams inherited and its exit code passed through, signals forwarded as for every subcommand. It shares this
 * process group (it holds no lock), so a terminal's Ctrl-C reaches it directly too.
 */
function diff(args: readonly string[]): void {
  const binary = diffBinary();
  supervise(binary, () => spawn(binary, args, { stdio: "inherit", env: { ...process.env, ...launcherPid } }));
}

/**
 * `oxtrope replay <record-dir> [--out=<file>]`: the `oxtrope-replay` process with the arguments as given, without Node
 * and React in it, as `diff` runs its binary; with the child environment of the other subcommands, so
 * `OXTROPE_METAL_CAPTURE` works there too.
 */
function replay(args: readonly string[]): void {
  const binary = replayBinary();
  supervise(binary, () => spawn(binary, args, { stdio: "inherit", env: childEnv(process.env) }));
}

function main(argv: readonly string[]): void {
  // `--inspect[=…]` is the launcher's: it goes to the child's Node, not to the subcommand.
  const inspect = argv.find((a) => a === "--inspect" || a.startsWith("--inspect="));
  // `--help` is left only beside an unknown command.
  const args = argv.filter((a) => a !== inspect && a !== "--help");
  const [command] = args;
  if (command === "--version") printVersion(args);
  else if (command === "diff") diff(args.slice(1));
  else if (command === "replay") replay(args.slice(1));
  else if (command !== undefined && Object.hasOwn(COMMANDS, command)) launch(args, inspect);
  else {
    const names = Object.keys(COMMANDS).join(", ");
    throw usageError(command === undefined ? `no command; expected one of ${names} (see oxtrope --help)`
      : `unknown command ${JSON.stringify(command)}; expected one of ${names} (see oxtrope --help)`);
  }
}

try {
  main(process.argv.slice(2));
} catch (err) {
  logError(err);
  process.exitCode = exitCodeOf(err);
}
