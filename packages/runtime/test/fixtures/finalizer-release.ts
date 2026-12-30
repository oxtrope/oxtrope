// Child process for finalizers.test.ts: registers three objects, one with a throwing
// release, collects them and prints `{ calls, errors }` as JSON on stdout. The release failure is an engine line
// through `log_line` on stderr, filtered by the level in argv[2] (`Error` | `Info` | `Verbose`; none = the
// default). Run with `--expose-gc`.
import { set_log_level, type LogLevel } from "../../native/index.js";
import { releaseWhenCollected } from "../../src/node/finalizers.ts";

const level = process.argv[2];
if (level !== undefined) set_log_level(level as LogLevel);
const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");

const calls: string[] = [];
const errors: string[] = [];
process.on("uncaughtException", (err) => {
  errors.push(String(err));
});
/** Set by the throwing release (an object: TS would narrow a `let` to its first value). */
const seen = { failed: false };
const register = (release: () => void): void => {
  releaseWhenCollected({ payload: new Array<number>(1000).fill(1) }, release);
};
register(() => {
  calls.push("a");
});
register(() => {
  seen.failed = true;
  throw new Error("release failed");
});
register(() => {
  calls.push("b");
});

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
for (let i = 0; i < 50 && !(calls.length === 2 && seen.failed); i++) {
  await tick();
  gc();
  await tick();
}
// A few more rounds: a release that ran twice would show in `calls`.
for (let i = 0; i < 5; i++) {
  await tick();
  gc();
  await tick();
}
process.stdout.write(JSON.stringify({ calls: calls.sort(), failed: seen.failed, errors }) + "\n");
