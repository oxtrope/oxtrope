// The engine log level (`set_log_level`, `log_line`, `--log`): set once per process,
// one filter point in `oxtrope_core::log` for Rust and JS-side engine lines alike; a second call is `OX_USAGE`.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const fixture = (name: string): string => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));

const child = (args: readonly string[]): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

void test("set_log_level filters log_line by level; a second call is OX_USAGE and keeps the first level", () => {
  const SECOND = "second: OX_USAGE usage: the log level is set once per process (--log); it is already error\n";
  const lines = (level?: string): { stdout: string; stderr: string } => {
    const r = child([fixture("log-level.ts"), ...(level === undefined ? [] : [level])]);
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const error = lines("Error");
  assert.equal(error.stderr, "line at Error\nfirst\n  second\n");
  assert.equal(error.stdout, SECOND);
  const info = lines("Info");
  assert.equal(info.stderr, "line at Error\nline at Info\nfirst\n  second\n");
  assert.equal(info.stdout, SECOND.replace("already error", "already info"));
  const verbose = lines("Verbose");
  assert.equal(verbose.stderr, "line at Error\nline at Info\nline at Verbose\nfirst\n  second\nverbose after the second call\n");
  assert.equal(verbose.stdout, SECOND.replace("already error", "already verbose"));
  // Not set: the default level, `info`; the first call still sets it.
  const unset = lines();
  assert.equal(unset.stderr, "line at Error\nline at Info\nfirst\n  second\nverbose after the second call\n");
  assert.equal(unset.stdout, "second: ok\n");
});

void test("logError: the Rust backtrace of an OX_INTERNAL error on the cause chain is written at verbose only, after the JS stack", () => {
  const run = (level: string): string => {
    const r = child([fixture("log-error.ts"), level]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "");
    return r.stderr;
  };
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const LINE = "oxtrope: 6 engine error: panic: probe (Internal, frame 3, stage -, layer -)";
  const FETCH = "oxtrope: 1 fetch failed (Scene, frame -, stage -, layer -)";
  const SCENE = "oxtrope: 1 scene boom (Scene, frame -, stage -, layer -)";
  const CYCLE = "oxtrope: 1 cycle a (Scene, frame -, stage -, layer -)";
  const lines = `${LINE}\n${FETCH}\n${SCENE}\n${CYCLE}\n`;
  assert.equal(run("Error"), lines);
  assert.equal(run("Info"), lines);
  const BACKTRACE = "Rust backtrace:\n   0: oxtrope_engine::probe\n   1: std::rt::lang_start\n";
  const stack = (first: string): string => `${esc(first)}.*\n(    at .*\n)+`;
  assert.match(run("Verbose"), new RegExp(
    `^${esc(LINE)}\n${stack("Error: engine error: panic: probe")}${esc(BACKTRACE)}` +
    `${esc(FETCH)}\n${stack("TypeError: fetch failed")}${esc(BACKTRACE)}` +
    `${esc(SCENE)}\n${stack("Error: scene boom")}` +
    `${esc(CYCLE)}\n${stack("Error: cycle a")}$`));
});
