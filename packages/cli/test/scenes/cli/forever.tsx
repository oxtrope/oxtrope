// JS that never returns, for the tests of how a run is stopped: `Forever` in frame 0, and with `--flag=load` already
// the evaluation of this entry. With `--flag=handlers` the scene has its own signal handlers, which replace the
// engine's and never run.
import { emit, register, renderEnv } from "#engine";

/** Prints the process's pid and never returns. After 60 s it kills its own process: a failed test leaves no loop behind. */
function forever(): never {
  emit("PID", { pid: process.pid });
  const end = Date.now() + 60_000;
  for (;;) if (Date.now() > end) process.kill(process.pid, "SIGKILL");
}

if (renderEnv().flags.has("handlers")) for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => undefined);
register([{ id: "Forever", component: () => forever(), width: 16, height: 16, fps: 30, durationInFrames: 1 }]);
if (renderEnv().flags.has("load")) forever();
