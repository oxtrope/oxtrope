// A preload for the launcher in diff.test.ts (`node --import`) that changes `child_process.spawn`:
// - `OX_HOLD_SPAWN=<file>`: `spawn` forks the child, then does not return until <file> exists. That holds the
//   launcher between the fork and the return of `spawn`, so a test can send a signal at the moment the child
//   exists and the launcher has not yet run on.
// - `OX_SPAWN_THROWS=1`: `spawn` throws, and at exit the launcher's SIGINT, SIGTERM and SIGHUP listener counts go
//   to stderr as `signal listeners: <n> <n> <n>`.
// - `OX_CHILD_HEAP_MIB=<n>`: the child's `--max-old-space-size` is <n> instead of the launcher's budget, so a test
//   scene runs out of V8 heap in moments (still.test.ts).
import childProcess from "node:child_process";
import { existsSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const spawn = childProcess.spawn;
const release = process.env["OX_HOLD_SPAWN"];
if (release !== undefined) {
  const tick = new Int32Array(new SharedArrayBuffer(4));
  childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    // Synchronous: the launcher's event loop must not run until the test has sent its signal.
    while (!existsSync(release)) Atomics.wait(tick, 0, 0, 5);
    return child;
  }) as typeof spawn;
  syncBuiltinESMExports();
} else if (process.env["OX_CHILD_HEAP_MIB"] !== undefined) {
  const heap = `--max-old-space-size=${process.env["OX_CHILD_HEAP_MIB"]}`;
  childProcess.spawn = ((command: string, args: readonly string[], options: object) =>
    spawn(command, args.map((a) => (a.startsWith("--max-old-space-size=") ? heap : a)), options)) as typeof spawn;
  syncBuiltinESMExports();
} else if (process.env["OX_SPAWN_THROWS"] === "1") {
  childProcess.spawn = () => {
    throw new Error("spawn refused");
  };
  syncBuiltinESMExports();
  process.on("exit", () => {
    const n = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((s) => process.listenerCount(s));
    writeSync(2, `signal listeners: ${n.join(" ")}\n`);
  });
}
