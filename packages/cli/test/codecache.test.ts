// The code cache of the binary: Node's compile cache and the loader's transforms under the user's caches (`HOME` is a
// temporary directory), their bound, and an edited scene. Runs the built `dist/oxtrope.js`.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { pruneCodeCache } from "../src/codecache.ts";

const bin = fileURLToPath(new URL("../dist/oxtrope.js", import.meta.url));
const modules = fileURLToPath(new URL("../../../node_modules", import.meta.url));
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-codecache-")));
after(() => {
  // not made when a name pattern skips the test (`npm run test:timed`)
  if (existsSync(join(tmp, "readonly"))) chmodSync(join(tmp, "readonly"), 0o755);
  rmSync(tmp, { recursive: true, force: true });
});

const code = (home: string): string => join(home, "Library/Caches/oxtrope/code");

/** A project with a composition as long as its `length.ts` says. */
const project = (name: string): string => {
  const dir = join(tmp, name);
  cpSync(fileURLToPath(new URL("scenes/cli/engine", import.meta.url)), join(dir, "engine"), { recursive: true });
  mkdirSync(join(dir, "public"));
  symlinkSync(modules, join(dir, "node_modules"));
  writeFileSync(join(dir, "package.json"), readFileSync(new URL("scenes/cli/package.json", import.meta.url)));
  writeFileSync(join(dir, "length.ts"), "export const length: number = 11;\n");
  writeFileSync(join(dir, "index.ts"), [
    'import { register } from "#engine";', 'import { length } from "./length";',
    'register([{ id: "One", component: () => null, width: 64, height: 64, fps: 30, durationInFrames: length, defaultProps: {} }]);', "",
  ].join("\n"));
  return dir;
};

const frames = (dir: string, home: string, extra: NodeJS.ProcessEnv = {}): unknown => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extra };
  const r = spawnSync(process.execPath, [bin, "compositions", "index.ts", "--json"], { cwd: dir, encoding: "utf8", env, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  return (JSON.parse(r.stdout) as { frames: number }[])[0]?.frames;
};

const filesIn = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)) : [];

void test("both caches fill the user's folder, not a read-only project; an edited scene is never served from them", () => {
  const dir = project("readonly");
  const home = join(tmp, "home");
  chmodSync(dir, 0o555);
  assert.equal(frames(dir, home), 11);
  const files = filesIn(code(home));
  assert.equal(files.filter((f) => f.includes("/code/transforms/")).length, 1);
  // Node's folders are per set of V8 flags: the launcher's and the child's.
  assert.equal(new Set(files.map((f) => f.slice(code(home).length + 1).split("/")[0]).filter((d) => d !== "transforms")).size, 2);
  assert.equal(frames(dir, home), 11);
  assert.deepEqual(filesIn(code(home)).sort(), files.sort());

  const { mtime } = statSync(join(dir, "length.ts"));
  writeFileSync(join(dir, "length.ts"), "export const length: number = 12;\n");
  utimesSync(join(dir, "length.ts"), mtime, mtime);
  assert.equal(frames(dir, home), 12);
  assert.equal(frames(dir, home), 12);
});

void test("the transforms are on disk before the first frame, and what a frame loads is added at the end", () => {
  const dir = project("saved");
  const home = join(tmp, "saved-home");
  const kept = (): string => {
    const files = filesIn(join(code(home), "transforms"));
    assert.equal(files.length, 1);
    return readFileSync(files[0] ?? "", "utf8");
  };
  writeFileSync(join(dir, "late.ts"), "export const late: number = 13;\n");
  writeFileSync(join(dir, "index.ts"), [
    'import { createRequire } from "node:module";', 'import { register } from "#engine";', 'import { length } from "./length";',
    'const One = () => {', '  if (process.env.OX_TEST_KILL === "1") process.kill(process.pid, "SIGKILL");',
    '  createRequire(import.meta.url)("./late.ts");', '  return null;', '};',
    'register([{ id: "One", component: One, width: 64, height: 64, fps: 30, durationInFrames: length, defaultProps: {} }]);', "",
  ].join("\n"));
  const run = (extra: NodeJS.ProcessEnv): number | null =>
    spawnSync(process.execPath, [bin, "run", "index.ts", "One", "--gpu=none", "--frames=0"], {
      cwd: dir, encoding: "utf8", env: { ...process.env, HOME: home, ...extra }, timeout: 60_000,
    }).status;
  assert.equal(run({ OX_TEST_KILL: "1" }), 137);
  assert.match(kept(), /const length = 11/);
  assert.doesNotMatch(kept(), /const late = 13/);
  assert.equal(run({}), 0);
  assert.match(kept(), /const length = 11/);
  assert.match(kept(), /const late = 13/);
});

void test("damaged caches, a home that cannot be written, and the caller's own NODE_COMPILE_CACHE", () => {
  const dir = project("damaged");
  const home = join(tmp, "damaged-home");
  assert.equal(frames(dir, home), 11);
  for (const file of filesIn(code(home))) {
    const bytes = readFileSync(file);
    bytes.fill(0xa5, bytes.length >> 1, (bytes.length >> 1) + 16);
    writeFileSync(file, bytes);
  }
  assert.equal(frames(dir, home), 11);
  for (const file of filesIn(code(home))) writeFileSync(file, "");
  assert.equal(frames(dir, home), 11);

  const closed = join(tmp, "closed-home");
  mkdirSync(closed);
  chmodSync(closed, 0o555);
  assert.equal(frames(dir, closed), 11);
  assert.deepEqual(readdirSync(closed), []);

  const own = join(tmp, "own-home");
  assert.equal(frames(dir, own, { NODE_COMPILE_CACHE: join(tmp, "own-cache") }), 11);
  assert.ok(filesIn(join(tmp, "own-cache")).length > 0);
  assert.deepEqual(readdirSync(code(own)), ["transforms"]);
});

void test("without a home (HOME empty or relative) nothing is kept, not in the project either", () => {
  const dir = project("homeless");
  const before = readdirSync(dir).sort();
  // Node's fallback when it is given no folder: a `node-compile-cache` in the temporary directory.
  const temp = join(tmp, "homeless-tmp");
  mkdirSync(temp);
  for (const home of ["", "relative"]) {
    assert.equal(frames(dir, home, { TMPDIR: temp }), 11);
    assert.deepEqual(readdirSync(dir).sort(), before);
    assert.deepEqual(readdirSync(temp), []);
  }
});

void test("the folder stays within its bound: the files written longest ago go first", () => {
  const dir = join(tmp, "prune");
  const put = (name: string, age: number): void => {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), Buffer.alloc(100));
    utimesSync(join(dir, name), Date.now() / 1000 - age, Date.now() / 1000 - age);
  };
  put("v26/a", 30);
  put("v26/b", 10);
  put("transforms/c", 20);
  const left = (): string[] => filesIn(dir).map((f) => f.slice(dir.length + 1)).sort();
  pruneCodeCache(dir, 300);
  assert.deepEqual(left(), ["transforms/c", "v26/a", "v26/b"]);
  pruneCodeCache(dir, 250);
  assert.deepEqual(left(), ["transforms/c", "v26/b"]);
  pruneCodeCache(dir, 100);
  assert.deepEqual(left(), ["v26/b"]);
  pruneCodeCache(join(tmp, "no such folder"), 0);
});

void test("the binary keeps its own folder within the bound", () => {
  const dir = project("bound");
  const home = join(tmp, "bound-home");
  const old = join(code(home), "transforms/old");
  mkdirSync(join(old, ".."), { recursive: true });
  // Sparse, so that no disk is written.
  writeFileSync(old, "");
  spawnSync("/usr/bin/truncate", ["-s", "300m", old]);
  assert.equal(statSync(old).size, 300 * 2 ** 20);
  assert.equal(frames(dir, home), 11);
  assert.equal(existsSync(old), false);
});
