// `oxtrope diff`: the launcher runs the built `oxtrope-diff` binary and passes its JSON, its error line and its exit
// code through. The metrics themselves are tested in crates/oxtrope-diff on known pairs.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { after, test } from "node:test";
import assert from "node:assert/strict";

const bin = fileURLToPath(new URL("../dist/oxtrope.js", import.meta.url));
const testdata = fileURLToPath(new URL("../../../crates/oxtrope-diff/testdata/", import.meta.url));
const ref = join(testdata, "ref.png");
const other = join(testdata, "test.png");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-diff-")));
// The caches of the user go here, not to the real home.
process.env.HOME = tmp;
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const oxtrope = (...args: string[]): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync(process.execPath, [bin, "diff", ...args], { encoding: "utf8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

void test("diff --json prints the metrics of identical images", () => {
  const r = oxtrope(ref, ref, "--json");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {
    ssim: 1, psnr: null, p99: 0, largest_cluster_over_12: 0, pct_over_12: 0, width: 98, height: 66, alpha: false,
  });
  assert.equal(r.stderr, "");
});

void test("diff --json --diff-out writes the .diff.png and prints the metrics of a differing pair", () => {
  const out = join(tmp, "d.diff.png");
  const r = oxtrope(ref, other, `--diff-out=${out}`, "--json");
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(r.stdout) as { ssim: number | null; psnr: number; p99: number; largest_cluster_over_12: number; pct_over_12: number };
  assert.ok(m.ssim !== null && m.ssim > 0.79 && m.ssim < 0.8, String(m.ssim));
  assert.ok(m.psnr > 29 && m.psnr < 30, String(m.psnr));
  assert.ok(m.p99 > 0);
  // The blur lowers the peaks of testsrc2's thin text: clusters over 12, a few percent of the frame.
  assert.ok(m.largest_cluster_over_12 > 0 && m.largest_cluster_over_12 < 98 * 66, String(m.largest_cluster_over_12));
  assert.ok(m.pct_over_12 > 0 && m.pct_over_12 < 10, String(m.pct_over_12));
  // A PNG signature.
  assert.deepEqual([...readFileSync(out).subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});

void test("diff --json on a 4x128 pair prints ssim null with P99 and the largest cluster", () => {
  // A side under 8 px has no SSIM window: black, and a 2×4 white block.
  const r = oxtrope(join(testdata, "narrow-ref.png"), join(testdata, "narrow-test.png"), "--json");
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(r.stdout) as { ssim: number | null; psnr: number };
  assert.ok(m.psnr > 18 && m.psnr < 18.1, String(m.psnr));
  assert.deepEqual({ ...m, psnr: 0 }, {
    ssim: null, psnr: 0, p99: 255, largest_cluster_over_12: 8, pct_over_12: 1.5625, width: 4, height: 128, alpha: false,
  });
});

void test("diff errors keep the binary's exit code and error line", () => {
  const missing = oxtrope(ref, join(tmp, "missing.png"), "--json");
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /^oxtrope: 2 cannot read .*missing\.png: .* \(Usage, frame -, stage -, layer -\)\n$/);

  const unwritable = oxtrope(ref, ref, "--diff-out=/nonexistent/d.png", "--json");
  assert.equal(unwritable.status, 4);
  assert.match(unwritable.stderr, /^oxtrope: 4 \/nonexistent\/d\.png: .* \(Io, frame -, stage -, layer -\)\n$/);
  assert.equal(existsSync("/nonexistent/d.png"), false);

  const usage = oxtrope(ref);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /expected two images, got 1/);

  // `--json` is part of the syntax: without it there is no output, exit code 2.
  const noJson = oxtrope(ref, ref);
  assert.equal(noJson.status, 2);
  assert.equal(noJson.stdout, "");
  assert.match(noJson.stderr, /^oxtrope: 2 --json is required: .* \(Usage, frame -, stage -, layer -\)\n$/);
});

/** The pids of the children of `pid` (`pgrep -P`), none when it has none. */
const childrenOf = (pid: number): number[] => {
  const r = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  return r.stdout.split("\n").filter((l) => l !== "").map(Number);
};

const hooks = fileURLToPath(new URL("spawn-hooks.ts", import.meta.url));

/** The first child of `pid`, polled with `pgrep` for up to 5 s. */
const firstChild = async (pid: number): Promise<number | undefined> => {
  let child: number | undefined;
  for (let i = 0; i < 200 && child === undefined; i++) {
    child = childrenOf(pid)[0];
    if (child === undefined) await sleep(25);
  }
  return child;
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

void test("SIGTERM to the launcher reaches oxtrope-diff: it ends, and the launcher exits 143", async () => {
  // A FIFO as the reference: oxtrope-diff blocks opening it until killed.
  const fifo = join(tmp, "blocked.png");
  execFileSync("mkfifo", [fifo]);
  const launcher = spawn(process.execPath, [bin, "diff", fifo, ref, "--json"], { stdio: "ignore" });
  const exited = new Promise<number | null>((resolve) => launcher.on("exit", (code) => { resolve(code); }));
  const child = await firstChild(launcher.pid ?? 0);
  assert.ok(child !== undefined, "oxtrope-diff started");
  launcher.kill("SIGTERM");
  assert.equal(await exited, 143);
  assert.equal(alive(child), false);
});

for (const command of ["diff", "replay"] as const) {
  void test(`oxtrope-${command} ends when its launcher is killed`, async (t) => {
    // It blocks opening a FIFO: the reference of `diff`, the recording's `record.json` of `replay`.
    const dir = mkdtempSync(join(tmp, "orphan-"));
    const fifo = join(dir, "record.json");
    execFileSync("mkfifo", [fifo]);
    const args = command === "diff" ? [fifo, ref, "--json"] : [dir];
    const launcher = spawn(process.execPath, [bin, command, ...args], { stdio: "ignore" });
    const child = await firstChild(launcher.pid ?? 0);
    t.after(() => {
      launcher.kill("SIGKILL");
      if (child !== undefined && alive(child)) process.kill(child, "SIGKILL");
    });
    assert.ok(child !== undefined, `oxtrope-${command} started`);
    await sleep(300);
    assert.equal(alive(child), true, "blocked on the FIFO");
    launcher.kill("SIGKILL");
    const until = Date.now() + 5_000;
    while (alive(child) && Date.now() < until) await sleep(20);
    assert.equal(alive(child), false, `oxtrope-${command} still runs`);
  });
}

void test("SIGTERM to the launcher right after the fork, before spawn returns, reaches oxtrope-diff", async () => {
  // spawn-hooks.ts keeps `spawn` from returning until `release` exists: the signal lands while the child exists
  // and the launcher has not run on. Without its handlers by then the launcher dies of SIGTERM, the child lives.
  const fifo = join(tmp, "held.png");
  const release = join(tmp, "release");
  execFileSync("mkfifo", [fifo]);
  const launcher = spawn(process.execPath, ["--import", hooks, bin, "diff", fifo, ref, "--json"], {
    stdio: "ignore",
    env: { ...process.env, OX_HOLD_SPAWN: release },
  });
  const exited = new Promise<number | null>((resolve) => launcher.on("exit", (code) => { resolve(code); }));
  let child: number | undefined;
  try {
    child = await firstChild(launcher.pid ?? 0);
    assert.ok(child !== undefined, "oxtrope-diff started");
    launcher.kill("SIGTERM");
    writeFileSync(release, "");
    assert.equal(await exited, 143);
  } finally {
    writeFileSync(release, "");
    if (launcher.exitCode === null && launcher.signalCode === null) launcher.kill("SIGKILL");
    if (child !== undefined && alive(child)) process.kill(child, "SIGKILL");
  }
});

void test("a spawn that throws leaves no signal handlers in the launcher", () => {
  // spawn-hooks.ts makes `spawn` throw and prints the launcher's signal listener counts at exit.
  const r = spawnSync(process.execPath, ["--import", hooks, bin, "diff", ref, ref, "--json"], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, OX_SPAWN_THROWS: "1" },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /spawn refused/);
  assert.match(r.stderr, /^signal listeners: 0 0 0$/m);
});
