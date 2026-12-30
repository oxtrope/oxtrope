// Child process for session.test.ts. Mode in argv[2]:
// - "settle": waits in a settling that never ends, raced against `failed()`, like the `render()` driver;
//   a signal wakes it, it sets the exit code from `EXIT_CODES` and aborts the session.
// - "ignore": `failed()` is caught but nothing aborts; the next signal is the second one. The
//   interval keeps the session reachable: once V8 collects it, the session is no longer live and the
//   first signal takes its default action, which kills the child by SIGINT.
// - "drop": drops the session without `finish`/`abort` after `failed()`; the process must still end
//   on its own, without a GC (the `failed()` threadsafe function is unref'd).
import { RenderSession, type SessionConfig } from "../../native/index.js";
import { exitCodeOf } from "../../src/core/errors.ts";

const config: SessionConfig = {
  mode: "NoGpu",
  public_dir: process.cwd(),
  public_overrides: [],
  stores: [],
  font_dirs: [],
  render_slots: 1,
};
const say = (line: string): void => {
  process.stdout.write(line + "\n");
};
const codeOf = (err: unknown): string => String((err as { code?: unknown }).code);

const mode = process.argv[2];
if (mode === "settle") {
  const session = RenderSession.create(config);
  const failed = session.failed();
  failed.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const settling = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 60_000);
  });
  say("ready");
  try {
    await Promise.race([settling, failed]);
    say("settled");
  } catch (err) {
    say(`woke ${codeOf(err)}`);
    process.exitCode = exitCodeOf(err);
    session.abort();
  } finally {
    clearTimeout(timer);
  }
} else if (mode === "ignore") {
  const session = RenderSession.create(config);
  session.failed().catch((err: unknown) => {
    say(`woke ${codeOf(err)}`);
  });
  setInterval(() => session, 1000);
  // session.test.ts runs the child with `--expose-gc`: a full collection after this module has run,
  // before the first signal, makes a session that is not kept reachable fail every run, not one in a few.
  setImmediate(() => {
    (globalThis as { gc?: () => void }).gc?.();
    say("ready");
  });
} else if (mode === "drop") {
  (() => {
    const session = RenderSession.create(config);
    session.failed().catch(() => undefined);
  })();
  say("dropped");
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
