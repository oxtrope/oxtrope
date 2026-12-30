// The addon-level `.cause` of a panic: the addon is built
// with the `test-panic` feature into its own persistent target directory `target/test-panic` (git-ignored with
// `/target/`, incremental across runs, never `native/`, never released), copied to a file of its own in a temporary
// directory and loaded from there, and a session call that panics shows that the thrown error, the `failed()`
// rejection and a later call's refusal each carry the Rust backtrace as their `cause`.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { SessionConfig } from "../native/index.js";

const repo = new URL("../../../", import.meta.url).pathname;

interface PanicSession {
  failed(): Promise<never>;
  finish(): Promise<unknown>;
  abort(): void;
  test_panic(): void;
}
interface PanicAddon {
  RenderSession: { create(config: SessionConfig): PanicSession };
}

let dir = "";
let addon: PanicAddon;

before(() => {
  dir = mkdtempSync(join(tmpdir(), "oxtrope-test-panic-"));
  // Its own target directory: the workspace's `target/debug` (cargo test) and `native/` never hold this build.
  const target = join(repo, "target/test-panic");
  execFileSync("cargo", ["build", "--locked", "-p", "oxtrope-node", "--features", "test-panic", "--target-dir", target], {
    cwd: repo,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const file = join(dir, "oxtrope-test-panic.node");
  copyFileSync(join(target, "debug/liboxtrope_node.dylib"), file);
  const module = { exports: {} };
  process.dlopen(module, file);
  addon = module.exports as PanicAddon;
});
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

const config: SessionConfig = {
  mode: "NoGpu",
  public_dir: process.cwd(),
  public_overrides: [],
  stores: [],
  font_dirs: [],
  render_slots: 1,
};

/** An `OX_INTERNAL` error whose `cause` is an `Error` holding the Rust backtrace of the panicking call. */
const withBacktrace = (what: string) => (e: unknown): boolean => {
  const { code, message, cause } = e as { code?: unknown; message?: unknown; cause?: unknown };
  assert.equal(code, "OX_INTERNAL", what);
  assert.ok(typeof message === "string" && message.includes("test panic (feature test-panic)"), `${what}: ${String(message)}`);
  assert.ok(!message.includes("test_panic"), `${what}: the error line holds no stack`);
  assert.ok(cause instanceof Error, `${what}: cause ${String(cause)}`);
  assert.ok(cause.message.includes("test_panic"), `${what}: the backtrace names the panicking call:\n${cause.message}`);
  return true;
};

void test("a thrown panic and the failed() rejection carry the Rust backtrace as cause", async () => {
  const session = addon.RenderSession.create(config);
  // Pending before the panic: rejected through the threadsafe function.
  const failed = session.failed();
  assert.throws(() => { session.test_panic(); }, withBacktrace("thrown"));
  await assert.rejects(failed, withBacktrace("failed() pending"));
  session.abort();
});

void test("after a panic, failed() and a refused call carry the same cause", async () => {
  const session = addon.RenderSession.create(config);
  assert.throws(() => { session.test_panic(); }, withBacktrace("thrown"));
  // Called after the panic: rejected at once with the sticky error.
  await assert.rejects(session.failed(), withBacktrace("failed() after"));
  // The sticky error refuses the next call.
  assert.throws(() => { void session.finish(); }, withBacktrace("finish() refused"));
  session.abort();
});
