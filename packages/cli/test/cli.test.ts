// The `oxtrope` binary on the engine test scene `scenes/cli/`: `compositions --json` and `run --gpu=none` with `emit`,
// the launcher (child process, Node flags, signals and exit codes), and the error line. Runs the built
// `dist/oxtrope.js` with the scene directory as the working directory, as a project calls it from its own folder.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { totalmem, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { v8HeapMiB } from "../src/budget.ts";
import { after, test, type TestContext } from "node:test";
import assert from "node:assert/strict";

const bin = fileURLToPath(new URL("../dist/oxtrope.js", import.meta.url));
const scene = fileURLToPath(new URL("scenes/cli/", import.meta.url));
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-cli-")));
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** The children's environment: without `NODE_ENV` or `MallocLargeCache`, as a user's shell calls the binary; `HOME` is temporary (caches). */
const env = (): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: tmp };
  delete e.NODE_ENV;
  delete e.MallocLargeCache;
  return e;
};

const oxtrope = (...args: string[]): Result => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: scene, encoding: "utf8", env: env(), timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

const run = (id: string, ...flags: string[]): Result => oxtrope("run", "index.tsx", id, "--gpu=none", ...flags);

/** `stdout` as `emit` lines: every line must be `TAG {json}`, nothing else is printed there. */
const emitted = (r: Result): { tag: string; json: Record<string, unknown> }[] =>
  r.stdout.split("\n").filter((l) => l !== "").map((line) => {
    const m = /^(\S+) (\{.*\})$/.exec(line);
    assert.ok(m, `not an emit line on stdout: ${JSON.stringify(line)}`);
    return { tag: m[1] ?? "", json: JSON.parse(m[2] ?? "") as Record<string, unknown> };
  });

const tagged = (r: Result, tag: string): Record<string, unknown>[] =>
  emitted(r).filter((e) => e.tag === tag).map((e) => e.json);

const ok = (r: Result): Result => {
  assert.equal(r.status, 0, r.stderr);
  return r;
};

/** The `oxtrope:` lines on stderr: one per error. */
const errorLines = (r: Result): string[] => r.stderr.split("\n").filter((l) => l.startsWith("oxtrope:"));

const framesOf = (r: Result): unknown[] => tagged(ok(r), "FRAME").map((f) => f.frame);

void test("compositions --json prints [{id,fps,width,height,frames}] after metadata(defaultProps)", () => {
  const r = ok(oxtrope("compositions", "index.tsx", "--json"));
  // One JSON document on stdout: the entry's `console.log` went to stderr.
  assert.deepEqual(JSON.parse(r.stdout), [
    { id: "Emit", fps: 30, width: 64, height: 36, frames: 6 },
    { id: "Meta", fps: 24, width: 100, height: 20, frames: 4 },
    { id: "Throws", fps: 30, width: 16, height: 16, frames: 5 },
    { id: "Hang", fps: 30, width: 16, height: 16, frames: 1 },
    { id: "Block", fps: 30, width: 16, height: 16, frames: 1 },
    { id: "Kill", fps: 30, width: 16, height: 16, frames: 1 },
    { id: "Asset", fps: 30, width: 16, height: 16, frames: 1 },
  ]);
  assert.equal(r.stdout.split("\n").filter((l) => l !== "").length, 1);
  // No run: the entry sees no `renderEnv()` and cannot `emit`.
  assert.match(r.stderr, /entry evaluated: renderEnv OX_USAGE, emit OX_USAGE\n/);
});

void test("compositions without --json is text for humans", () => {
  const r = ok(oxtrope("compositions", "index.tsx"));
  assert.match(r.stdout, /^Emit {2}64x36 {2}30 fps {2}6 frames$/m);
  assert.throws(() => JSON.parse(r.stdout) as unknown);
});

void test("run: stdout carries only emit lines; console output and logs go to stderr", () => {
  const r = ok(run("Emit", "--frames=1-3", "--flag=clash", "--flag=other", '--props={"label":"cli"}'));
  const lines = emitted(r);
  assert.deepEqual(lines.map((l) => l.tag), ["LOAD", "FRAME", "FRAME", "FRAME"]);
  assert.match(r.stderr, /console\.log at frame 1\n/);
  assert.match(r.stderr, /console\.info\n/);
  assert.doesNotMatch(r.stdout, /console/);
  const envOf = { mode: "inspect", dpr: 2, subFrames: false, flags: ["clash", "other"] };
  // The environment exists before the entry is evaluated.
  assert.deepEqual(lines[0]?.json.env, envOf);
  // `--props` over `defaultProps`.
  assert.deepEqual(lines.slice(1).map((l) => l.json), [1, 2, 3].map((frame) => ({
    frame, props: { label: "cli", keep: 1 }, env: envOf,
  })));
});

void test("still: renderEnv() is mode render with sub-frames on", (t) => {
  if (process.platform !== "darwin") {
    t.diagnostic("still: Metal only");
    return;
  }
  const r = ok(oxtrope("still", "index.tsx", "Emit", join(tmp, "env.png"), "--frame=1", "--dpr=1"));
  const [frame] = tagged(r, "FRAME");
  assert.deepEqual(frame?.env, { mode: "render", dpr: 1, subFrames: true, flags: [] });
});

void test("run: the child runs with the engine's Node flags and the V8 heap", () => {
  const [load] = tagged(ok(run("Emit", "--frames=0")), "LOAD");
  const heapMiB = v8HeapMiB(totalmem());
  const argv = (load?.execArgv ?? []) as string[];
  assert.deepEqual(argv.slice(0, 5), [
    "--conditions=oxtrope", `--max-old-space-size=${String(heapMiB)}`, "--max-semi-space-size=2", "--expose-gc", "--enable-source-maps",
  ]);
  // the fatal-error report the launcher reads for a heap past the budget, in its own directory, no environment
  assert.equal(argv[5], "--report-on-fatalerror");
  assert.match(argv[6] ?? "", /^--report-directory=.*oxtrope-report-/);
  assert.deepEqual(argv.slice(7), ["--report-filename=fatal.json", "--report-exclude-env"]);
  assert.equal(load?.gc, "function");
});

void test("a render whose first frame has no stage turns pretenuring off and collects once, after that frame", () => {
  const calls = (r: Result): string[] => ok(r).stderr.split("\n").filter((l) => l.startsWith("COLLECTED"));
  const collect = (extra: NodeJS.ProcessEnv, ...args: string[]): string[] => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: scene, encoding: "utf8", env: { ...env(), ...extra }, timeout: 60_000 });
    return calls({ status: r.status, stdout: r.stdout, stderr: r.stderr });
  };
  const run = (...args: string[]): string[] => collect({}, "run", "collect.tsx", "Collect", "--gpu=none", ...args);
  const off = "--no-allocation-site-pretenuring";
  const light = ["COLLECTED 0", `COLLECTED 1 ${off} gc`, `COLLECTED 2 ${off} gc`, `COLLECTED end ${off} gc`];
  assert.deepEqual(run(), light);
  if (process.platform === "darwin") {
    const still = (...args: string[]): string[] => collect({}, "still", "collect.tsx", "Collect", join(tmp, "collect-{frame}.png"), ...args);
    assert.deepEqual(still("--frames=0-2"), light);
    // The first frame drawn again changes nothing: it is light once, and never after a stage.
    assert.equal(still("--frame=0,2,0,2").at(-1), `COLLECTED end ${off} gc`);
    assert.equal(still("--frame=0,2,0,2", '--props={"stageFrom":2}').at(-1), `COLLECTED end ${off} gc --allocation-site-pretenuring`);
  }
  // The first frame of the render, not of the film.
  assert.deepEqual(run("--frames=1-2"), ["COLLECTED 1", `COLLECTED 2 ${off} gc`, `COLLECTED end ${off} gc`]);
  // No frame follows, and no render at all: nothing.
  assert.deepEqual(run("--frames=0"), ["COLLECTED 0", "COLLECTED end"]);
  assert.deepEqual(collect({}, "compositions", "collect.tsx"), ["COLLECTED end"]);
  // A stage in the first frame: V8's default (the flag is only set to it), no collection.
  assert.ok(run('--props={"stageFrom":0}').every((l) => !l.includes(off) && !l.includes("gc")));
  // A stage that comes later turns pretenuring on again.
  assert.equal(run('--props={"stageFrom":2}').at(-1), `COLLECTED end ${off} gc --allocation-site-pretenuring`);
  // A stage that was made and has left before the first frame's packet counts as one.
  assert.equal(run('--props={"brief":true}').at(-1), "COLLECTED end --allocation-site-pretenuring");
  // A scene that put something else in `gc`'s place: no collection, no error.
  assert.equal(collect({ OX_TEST_GC: "text" }, "run", "collect.tsx", "Collect", "--gpu=none").at(-1), `COLLECTED end ${off}`);
});

void test("run: large blocks the child frees leave its memory (macOS: MallocLargeCache=0 unless the caller set it)", (t) => {
  if (process.platform !== "darwin") {
    t.diagnostic("MallocLargeCache: macOS only");
    return;
  }
  const freed = (e: NodeJS.ProcessEnv): Record<string, unknown> => {
    const r = spawnSync(process.execPath, [bin, "run", "free-large.tsx", "FreeLarge", "--gpu=none"], { cwd: scene, encoding: "utf8", env: e, timeout: 60_000 });
    const [line] = tagged(ok({ status: r.status, stdout: r.stdout, stderr: r.stderr }), "FREED");
    assert.ok(line);
    return line;
  };
  // 512 MiB held, then freed: without libmalloc's large cache it leaves the resident size again
  const off = freed(env());
  assert.equal(off.variable, "0");
  assert.equal(off.gc, "function");
  assert.ok(Number(off.holding) - Number(off.before) >= 480, JSON.stringify(off));
  assert.ok(Number(off.holding) - Number(off.after) >= 448, `freed blocks stayed resident: ${JSON.stringify(off)}`);
  // a value the caller set stays (what libmalloc then keeps is the OS's, not checked)
  const on = freed({ ...env(), MallocLargeCache: "1" });
  assert.equal(on.variable, "1");
  t.diagnostic(`MallocLargeCache=1: ${JSON.stringify(on)}`);
});

void test("run: --frames, --every-nth-frame and metadata(props) select the frames", () => {
  assert.deepEqual(framesOf(run("Emit")), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(framesOf(run("Emit", "--frames=4")), [4]);
  // An open range runs to the last frame.
  assert.deepEqual(framesOf(run("Emit", "--frames=3-")), [3, 4, 5]);
  assert.deepEqual(framesOf(run("Emit", "--frames=0-5", "--every-nth-frame=2")), [0, 2, 4]);
  assert.deepEqual(framesOf(run("Emit", "--every-nth-frame=5")), [0, 5]);
  // `metadata(props)` with `--props` from a file sets the length.
  const props = join(tmp, "props.json");
  writeFileSync(props, '{ "count": 2 }');
  assert.deepEqual(tagged(ok(run("Meta", `--props=${props}`)), "META").map((m) => m.frame), [0, 1]);
});

void test("run: assets through oxtrope.config.json, --public-override and --public-dir", () => {
  const asset = (...flags: string[]): unknown => tagged(ok(run("Asset", ...flags)), "ASSET")[0]?.json;
  // The config's `overlays` entry `cfg` → `overlay/` wins over `public/cfg/`.
  assert.deepEqual(asset(), { from: "config overlay" });
  // The flag goes before the config's overlays.
  const over = join(tmp, "over");
  mkdirSync(over, { recursive: true });
  writeFileSync(join(over, "value.json"), '{ "from": "--public-override" }');
  assert.deepEqual(asset(`--public-override=cfg=${over}`), { from: "--public-override" });
  // `--public-dir` replaces the config's `publicDir`.
  const pub = join(tmp, "pub");
  mkdirSync(pub, { recursive: true });
  writeFileSync(join(pub, "value.json"), '{ "from": "--public-dir" }');
  assert.deepEqual(asset(`--public-dir=${pub}`, '--props={"path":"value.json"}'), { from: "--public-dir" });
});

/** A project of its own in a temporary folder: `src/index.tsx` and the files given; no configuration, no public folder. */
const project = (name: string, source: string, files: Readonly<Record<string, string>> = {}): ((...args: string[]) => Result) => {
  const dir = join(tmp, name);
  for (const [path, text] of Object.entries({ "package.json": '{ "type": "module" }', "src/index.tsx": source, ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  symlinkSync(fileURLToPath(new URL("../../../node_modules", import.meta.url)), join(dir, "node_modules"));
  return (...args) => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8", env: env(), timeout: 60_000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };
};

void test("without a configuration a missing public folder counts as empty; one that is named must exist", { skip: process.platform !== "darwin" }, () => {
  const call = project("no-public", `
    import { emit, register, Rect, Sprite, staticFile, Video } from "@oxtrope/react";
    import { use } from "react";
    const base = { width: 16, height: 16, fps: 30, durationInFrames: 2 };
    let data: Promise<string> | undefined;
    const Fetch = () => {
      emit("DATA", { data: use(data ??= fetch(staticFile("tex/data.txt")).then((r) => r.text())) });
      return null;
    };
    const Plain = () => <Rect fill="#ff0000" />;
    register([
      { id: "Plain", component: Plain, ...base },
      { id: "Image", component: () => <Sprite src={staticFile("photo.png")} />, ...base },
      { id: "Clip", component: () => <Video src={staticFile("clip.mp4")} frame={0} w={16} h={16} />, ...base },
      { id: "Sound", component: Plain, ...base, audio: () => [{ src: staticFile("music.wav") }] },
      { id: "Fetch", component: Fetch, ...base },
    ]);
  `);
  const dir = join(tmp, "no-public"), entry = "src/index.tsx";
  ok(call("compositions", entry));
  ok(call("run", entry, "Plain", "--gpu=none"));
  ok(call("still", entry, "Plain", "out.png"));
  ok(call("render", entry, "Plain", "out.mp4"));

  // A file of it is a missing file, and the message says that the folder is missing too.
  const folder = `; the folder ${join(dir, "public")} does not exist`;
  const missing = (r: Result, status: number, file: string): void => {
    assert.equal(r.status, status, r.stderr);
    const [line = ""] = errorLines(r);
    assert.ok(line.includes(join(dir, "public", file)) && line.includes(folder), r.stderr);
  };
  missing(call("still", entry, "Image", "out.png"), 1, "photo.png");
  missing(call("run", entry, "Clip", "--gpu=none"), 1, "clip.mp4");
  missing(call("run", entry, "Fetch", "--gpu=none"), 1, "tex/data.txt");
  missing(call("render", entry, "Sound", "out.mp4"), 2, "music.wav");

  // An override stands in for a part of a folder that is not there.
  mkdirSync(join(dir, "over"));
  writeFileSync(join(dir, "over/data.txt"), "over");
  assert.deepEqual(tagged(ok(call("run", entry, "Fetch", "--gpu=none", "--frames=0", `--public-override=tex=${join(dir, "over")}`)), "DATA").at(-1), { data: "over" });

  // Named by the flag or by the configuration, it must exist, also under the default name.
  const named = (r: Result): void => {
    assert.equal(r.status, 2, r.stderr);
    assert.match(errorLines(r)[0] ?? "", /^oxtrope: 2 usage: public dir .*\/no-public\/public: No such file or directory/);
  };
  named(call("run", entry, "Plain", "--gpu=none", "--public-dir=public"));
  writeFileSync(join(dir, "oxtrope.config.json"), '{ "version": 1, "publicDir": "./public" }');
  named(call("run", entry, "Plain", "--gpu=none"));
});

void test("a store().put() that fails ends the run with its error, not awaited or in dispose; one the scene catches does not", () => {
  const call = project("store", `
    import { register, store } from "@oxtrope/react";
    import { register as registerScene } from "@oxtrope/runtime";
    import { useEffect } from "react";
    const base = { width: 16, height: 16, fps: 30, durationInFrames: 1 };
    const put = () => store("bake").put("big", new Uint8Array(9));
    const Loose = () => { useEffect(() => { void put(); }, []); return null; };
    const Caught = () => { useEffect(() => { put().catch(() => undefined); }, []); return null; };
    register([
      { id: "Loose", component: Loose, ...base },
      { id: "Caught", component: Caught, ...base },
    ]);
    registerScene([{ id: "Dispose", scene: () => [], ...base, dispose: () => { void put(); } }]);
  `, {
    "public/keep.txt": "", "src/bake.ts": "",
    "oxtrope.config.json": JSON.stringify({
      version: 1, publicDir: "./public", stores: [{ name: "bake", dir: "./bake", maxBytes: 8, codeDigest: { entry: "./src/bake.ts" } }],
    }),
  });
  ok(call("run", "src/index.tsx", "Caught", "--gpu=none"));
  for (const id of ["Loose", "Dispose"]) {
    const r = call("run", "src/index.tsx", id, "--gpu=none");
    assert.equal(r.status, 2, `${id}: ${r.stderr}`);
    const lines = errorLines(r);
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0] ?? "", /^oxtrope: 2 .*store "bake": put of key "big" is 9 bytes, over maxBytes 8 .*raise maxBytes/, id);
  }
});

void test("a store in a folder with other files keeps every one of them, over maxBytes too; the store itself prunes", () => {
  const mine = { "media/film.mov": "film".repeat(10), "media/photo.png": "photo".repeat(10), "media/first": "mine" };
  const call = project("store-dir", `
    import { emit, register, store } from "@oxtrope/react";
    import { use, useEffect } from "react";
    const base = { width: 16, height: 16, fps: 30, durationInFrames: 1 };
    const keep = async (): Promise<boolean[]> => {
      const kept = store("media");
      const had = [await kept.get("first") !== null];
      await kept.put("first", new Uint8Array(6));
      await kept.put("second", new Uint8Array(7));
      return [...had, await kept.get("first") !== null, await kept.get("second") !== null];
    };
    let made: Promise<boolean[]> | undefined;
    const Puts = () => { emit("KEPT", { found: use(made ??= keep()) }); return null; };
    register([{ id: "Opens", component: () => null, ...base }, { id: "Puts", component: Puts, ...base }]);
  `, {
    ...mine, "public/keep.txt": "", "src/bake.ts": "",
    "oxtrope.config.json": JSON.stringify({
      version: 1, publicDir: "./public", stores: [{ name: "media", dir: "./media", maxBytes: 8, codeDigest: { entry: "./src/bake.ts" } }],
    }),
  });
  const dir = join(tmp, "store-dir");
  const untouched = (): void => {
    for (const [path, text] of Object.entries(mine)) assert.equal(readFileSync(join(dir, path), "utf8"), text, path);
    assert.deepEqual(readdirSync(join(dir, "media")).sort(), ["film.mov", "first", "oxtrope-store", "photo.png"]);
  };
  ok(call("run", "src/index.tsx", "Opens", "--gpu=none"));
  untouched();
  assert.deepEqual(tagged(ok(call("run", "src/index.tsx", "Puts", "--gpu=none")), "KEPT").at(-1), { found: [false, false, true] });
  untouched();
});

void test("a scene error is exit code 1 with one error line carrying the variant and the frame", () => {
  const r = run("Throws");
  assert.equal(r.status, 1);
  assert.deepEqual(errorLines(r), ["oxtrope: 1 boom at frame 2 (Scene, frame 2, stage -, layer -)"]);
  // `--log=verbose` adds the stack.
  const verbose = run("Throws", "--log=verbose");
  assert.match(verbose.stderr, /oxtrope: 1 boom at frame 2 \(Scene, frame 2, stage -, layer -\)\nError: boom at frame 2\n {4}at Throws \(.*index\.tsx:\d+:\d+\)/);
});

void test("usage errors are exit code 2 with one error line", () => {
  /** `loaded`: found after the entry loaded (it emitted `LOAD`); flags alone fail before it, with an empty stdout. */
  const usage = (r: Result, what: RegExp, loaded = false): void => {
    assert.equal(r.status, 2, r.stderr);
    const lines = errorLines(r);
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0] ?? "", /^oxtrope: 2 .* \(Usage, frame -, stage -, layer -\)$/);
    assert.match(lines[0] ?? "", what);
    if (!loaded) assert.equal(r.stdout, "");
  };
  usage(oxtrope("nope"), /unknown command "nope"; expected one of render, still, .* \(see oxtrope --help\)/);
  usage(oxtrope(), /no command; expected one of render, still, .* \(see oxtrope --help\)/);
  usage(oxtrope("nope", "--help"), /unknown command "nope"/);
  usage(oxtrope("--help", "nope"), /unknown command "nope"/);
  usage(oxtrope("--inspector", "--help"), /unknown command "--inspector"/);
  usage(oxtrope("run", "index.tsx"), /usage: oxtrope run <entry> <id> --gpu=none \[flags\]/);
  usage(run("Emit", "--scale=2"), /run has no picture; --scale is for still\/render/);
  usage(oxtrope("run", "index.tsx", "Emit"), /run needs --gpu=none/);
  usage(oxtrope("run", "index.tsx", "Emit", "--gpu=metal"), /--gpu=metal/);
  usage(run("Emit", "--bogus"), /unknown flag --bogus/);
  usage(run("Emit", "--frames=4-2"), /ends before it starts/, true);
  usage(run("Emit", "--frames=9"), /not a frame of 0\.\.5/, true);
  // `--frame=` is `still`'s, not in `run`'s syntax.
  usage(run("Emit", "--frame=1"), /unknown flag --frame/);
  // No `--stub-images`: images load at their real sizes in the dry run.
  usage(run("Emit", "--stub-images"), /unknown flag --stub-images/);
  usage(run("Emit", "--props={nope"), /--props/);
  usage(run("Emit", "--public-override=cfg=relative/dir"), /not an absolute path/);
  usage(run("Emit", "--ready-timeout=0"), /--ready-timeout/);
  usage(run("Nope"), /no composition "Nope"/, true);
  usage(oxtrope("compositions", "missing.tsx", "--json"), /no entry file/);
});

// A spec with declared sound tracks loads on every host; only an MP4 render reads `audio()`.
void test("audio(): a spec with declared tracks is listed by compositions and runs without sound in run", () => {
  assert.deepEqual(JSON.parse(ok(oxtrope("compositions", "audio.tsx", "--json")).stdout), [{ id: "Voiced", fps: 30, width: 16, height: 16, frames: 2 }]);
  ok(oxtrope("run", "audio.tsx", "Voiced", "--gpu=none"));
});

// `metadata(props)` returning a Promise on every host.
void test("metadata(): a Promise is awaited by compositions, run and still; rejected or never settled = exit code 1", (t) => {
  const meta = (...args: string[]): Result => oxtrope(args[0] ?? "", "metadata.tsx", ...args.slice(1));
  assert.deepEqual(JSON.parse(ok(meta("compositions", "--json")).stdout), [{ id: "Later", fps: 30, width: 40, height: 10, frames: 3 }]);
  const video = { width: 40, height: 10, fps: 30, durationInFrames: 2 };
  assert.deepEqual(tagged(ok(meta("run", "Later", "--gpu=none", '--props={"frames":2}')), "FRAME"),
                   [0, 1].map((frame) => ({ frame, video })));
  const scene = (r: Result, what: RegExp): void => {
    assert.equal(r.status, 1, r.stderr);
    const lines = errorLines(r);
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0] ?? "", /^oxtrope: 1 .* \(Scene, frame -, stage -, layer -\)$/);
    assert.match(lines[0] ?? "", what);
    assert.equal(r.stdout, "");
  };
  scene(meta("run", "Later", "--gpu=none", '--props={"mode":"reject"}'), /metadata: no such film/);
  scene(oxtrope("compositions", "metadata-reject.tsx", "--json"), /metadata: no such film/);
  const never = /composition Later: metadata\(\) did not settle within 0\.3 s \(--ready-timeout\)/;
  scene(meta("run", "Later", "--gpu=none", '--props={"mode":"never"}', "--ready-timeout=0.3"), never);
  if (process.platform !== "darwin") {
    t.diagnostic("still: Metal only");
    return;
  }
  const png = join(tmp, "later.png");
  ok(meta("still", "Later", png));
  // The PNG has the resolved size: IHDR width and height.
  const ihdr = readFileSync(png).subarray(16, 24);
  assert.deepEqual([ihdr.readUInt32BE(0), ihdr.readUInt32BE(4)], [40, 10]);
  scene(meta("still", "Later", join(tmp, "never.png"), '--props={"mode":"never"}', "--ready-timeout=0.3"), never);
  assert.equal(existsSync(join(tmp, "never.png")), false);
});

// `compositions --ready-timeout`: the readiness limit of `metadata(defaultProps)`.
void test("compositions --ready-timeout: metadata() past the limit = exit code 1 naming the flag; a bad value = exit code 2", () => {
  const slow = (...flags: string[]): Result => oxtrope("compositions", "metadata-slow.tsx", "--json", ...flags);
  const r = slow("--ready-timeout=0.3");
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stdout, "");
  const lines = errorLines(r);
  assert.equal(lines.length, 1, r.stderr);
  assert.match(lines[0] ?? "", /^oxtrope: 1 composition Slow: metadata\(\) did not settle within 0\.3 s \(--ready-timeout\); .* \(Scene, frame -, stage -, layer -\)$/);
  assert.deepEqual(JSON.parse(ok(slow("--ready-timeout=30")).stdout), [{ id: "Slow", fps: 30, width: 16, height: 16, frames: 4 }]);
  const bad = slow("--ready-timeout=0");
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(errorLines(bad)[0] ?? "", /^oxtrope: 2 .*--ready-timeout=0: expected seconds > 0 \(Usage, frame -, stage -, layer -\)$/);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Running {
  launcher: ReturnType<typeof spawn>;
  /** The child's pid, once frame 0 is pending. */
  pid: number;
  /** The launcher's exit status. */
  exited: Promise<number | null>;
  /** The streams once every writer (the child too) closed them. */
  closed: Promise<Result>;
}

/**
 * A `run` of `id` (`Hang` never gets ready, `Block` blocks frame 0 for 3 s, `Forever` never returns from frame 0, or
 * with `--flag=load` from the evaluation of its entry). The test's `after` kills the launcher
 * and the child if they still run, so a failed assertion leaks no process.
 */
async function running(t: TestContext, id: "Hang" | "Block" | "Forever", ...flags: string[]): Promise<Running> {
  // A readiness limit far beyond the test's waits: only a signal may end `Hang`. No render admission: the run holds
  // nothing, and a busy machine must not refuse it.
  const entry = id === "Forever" ? "forever.tsx" : "index.tsx";
  const launcher = spawn(process.execPath, [bin, "run", entry, id, "--gpu=none", "--ready-timeout=600", "--min-memory=0", ...flags], {
    cwd: scene, env: env(), stdio: ["ignore", "pipe", "pipe"],
  });
  const child: { pid?: number } = {};
  t.after(() => {
    launcher.kill("SIGKILL");
    if (child.pid !== undefined && alive(child.pid)) process.kill(child.pid, "SIGKILL");
  });
  let stdout = "";
  let stderr = "";
  launcher.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const exited = new Promise<number | null>((resolve) => {
    launcher.on("exit", (status) => {
      resolve(status);
    });
  });
  const closed = new Promise<Result>((resolve) => {
    launcher.on("close", (status) => {
      resolve({ status, stdout, stderr });
    });
  });
  const pid = await new Promise<number>((resolve, reject) => {
    launcher.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
      const m = /^PID \{"pid":(\d+)\}$/m.exec(stdout);
      if (m) resolve(Number(m[1]));
    });
    void exited.then(() => {
      reject(new Error(`exited before frame 0: ${stderr}`));
    });
  });
  child.pid = pid;
  return { launcher, pid, exited, closed };
}

void test("the child runs in its own process group", async (t) => {
  const { launcher, pid, closed } = await running(t, "Hang");
  const pgid = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
  assert.equal(pgid, pid);
  assert.notEqual(pgid, launcher.pid);
  launcher.kill("SIGTERM");
  await closed;
});

for (const [signal, code, name] of [["SIGINT", 130, 2], ["SIGTERM", 143, 15], ["SIGHUP", 143, 15]] as const) {
  void test(`${signal} to the launcher reaches the child once: exit code ${String(code)} after the cleanup`, async (t) => {
    // The child's JS thread is blocked, so it cannot finish before the later signals arrive: a second
    // forwarded signal would `_exit(128 + signo)` it without the error line.
    const { launcher, closed } = await running(t, "Block");
    launcher.kill(signal);
    // Pending signals are delivered lowest number first: let the first one arrive alone.
    await sleep(100);
    launcher.kill(signal);
    launcher.kill("SIGINT");
    const r = await closed;
    assert.equal(r.status, code, r.stderr);
    assert.deepEqual(errorLines(r), [`oxtrope: ${String(code)} signal ${String(name)} (Signal, frame 0, stage -, layer -)`]);
  });
}

/** Waits up to `ms` for the process to end; whether it did. */
const gone = async (pid: number, ms: number): Promise<boolean> => {
  const until = Date.now() + ms;
  while (alive(pid) && Date.now() < until) await sleep(20);
  return !alive(pid);
};

for (const [where, flags] of [["a component", []], ["the entry's evaluation", ["--flag=load"]]] as const) {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
    void test(`a second ${signal} over 1 s after the first ends a child that loops in ${where}: exit code ${String(code)}`, async (t) => {
      const { launcher, pid, exited } = await running(t, "Forever", ...flags);
      launcher.kill(signal);
      await sleep(1200);
      assert.equal(alive(pid), true, "one signal cannot end the loop");
      launcher.kill(signal);
      assert.equal(await gone(pid, 5_000), true, `child ${String(pid)} still runs`);
      assert.equal(await exited, code);
    });
  }

  void test(`a child that loops in ${where} is gone within 15 s after its launcher was killed`, async (t) => {
    const { launcher, pid } = await running(t, "Forever", ...flags);
    launcher.kill("SIGKILL");
    assert.equal(await gone(pid, 15_000), true, `child ${String(pid)} still runs`);
  });
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  void test(`a second ${signal} ends a loop in a scene with its own signal handlers: killed, exit code ${String(code)}, no temporary files`, async (t) => {
    const dir = outDir();
    const { launcher, pid, exited } = await running(t, "Forever", "--flag=handlers", `--out-dir=${dir}`);
    // What a write cut short leaves, and another writer's file.
    mkdirSync(join(dir, ".oxtrope-tmp"), { recursive: true });
    writeFileSync(join(dir, ".oxtrope-tmp", `a.${String(pid)}.0.tmp.bin`), "");
    writeFileSync(join(dir, ".oxtrope-tmp", "b.1.0.tmp.bin"), "");
    launcher.kill(signal);
    await sleep(1200);
    launcher.kill(signal);
    await sleep(500);
    assert.equal(alive(pid), true, "the scene's handler took the signal");
    assert.equal(await gone(pid, 5_000), true, `child ${String(pid)} still runs`);
    assert.equal(await exited, code);
    assert.deepEqual(readdirSync(join(dir, ".oxtrope-tmp")), ["b.1.0.tmp.bin"]);
  });
}

void test("a loop in a scene with its own signal handlers is gone within 15 s after its launcher was killed", async (t) => {
  const { launcher, pid } = await running(t, "Forever", "--flag=handlers");
  launcher.kill("SIGKILL");
  assert.equal(await gone(pid, 15_000), true, `child ${String(pid)} still runs`);
});

void test("the child ends with its cleanup when the launcher is killed, as after SIGTERM", async (t) => {
  const { launcher, pid, closed } = await running(t, "Hang");
  launcher.kill("SIGKILL");
  // Well under the 600 s readiness limit, and under the 10 s after which it would end without cleanup.
  assert.equal(await gone(pid, 8_000), true, `child ${String(pid)} still runs`);
  // Through the session: the child inherited the launcher's stderr and wrote the signal's error line.
  const r = await closed;
  assert.deepEqual(errorLines(r), ["oxtrope: 143 signal 15 (Signal, frame 0, stage -, layer -)"]);
});

void test("the launcher's end after a signal is no second signal: the cleanup goes on", async (t) => {
  const { launcher, pid, closed } = await running(t, "Block");
  launcher.kill("SIGINT");
  await sleep(300);
  launcher.kill("SIGKILL");
  assert.equal(await gone(pid, 8_000), true, `child ${String(pid)} still runs`);
  const r = await closed;
  assert.deepEqual(errorLines(r), ["oxtrope: 130 signal 2 (Signal, frame 0, stage -, layer -)"]);
});

void test("a child whose launcher ended before the child's code ran ends too", () => {
  // A pid that is not this child's parent stands for the launcher that is gone.
  const child = fileURLToPath(new URL("../dist/child.js", import.meta.url));
  const r = spawnSync(process.execPath, [child, dirname(child), "run", "index.tsx", "Hang", "--gpu=none", "--ready-timeout=600"], {
    cwd: scene, encoding: "utf8", env: { ...env(), OXTROPE_LAUNCHER_PID: String(spawnSync("true").pid) }, timeout: 20_000, killSignal: "SIGKILL",
  });
  assert.ok(r.signal === "SIGTERM" || r.status === 143, `${String(r.signal)} ${String(r.status)} ${r.stderr}`);
});

void test("a child ended by a signal gives 128 + signo", () => {
  const r = run("Kill");
  assert.equal(r.status, 128 + 9);
});

// ---- `writeOutput` and `--out-dir`, GLTFExporter through the shims ----

/** The test images (PNG fixtures of the decoder) as `asset://tex/`. */
const testdata = fileURLToPath(new URL("../../../crates/oxtrope-assets/testdata", import.meta.url));
const outputs = (id: string, ...flags: string[]): Result => oxtrope("run", "outputs.tsx", id, "--gpu=none", ...flags);
let outDirs = 0;
const outDir = (): string => join(tmp, `out-${String(outDirs++)}`);
const manifestOf = (dir: string): unknown => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

/** A `.glb` (glTF 2.0 binary): the header, the JSON chunk and the BIN chunk, each checked against the spec. */
function parseGlb(file: Buffer): { json: Record<string, unknown>; bin: Buffer } {
  assert.equal(file.readUInt32LE(0), 0x46546c67, "magic glTF");
  assert.equal(file.readUInt32LE(4), 2, "version");
  assert.equal(file.readUInt32LE(8), file.length, "length");
  const jsonLength = file.readUInt32LE(12);
  assert.equal(file.readUInt32LE(16), 0x4e4f534a, "JSON chunk");
  assert.equal(jsonLength % 4, 0);
  const json = JSON.parse(file.subarray(20, 20 + jsonLength).toString("utf8")) as Record<string, unknown>;
  const binAt = 20 + jsonLength;
  const binLength = file.readUInt32LE(binAt);
  assert.equal(file.readUInt32LE(binAt + 4), 0x004e4942, "BIN chunk");
  assert.equal(binAt + 8 + binLength, file.length);
  return { json, bin: file.subarray(binAt + 8, binAt + 8 + binLength) };
}

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const YELLOW = [255, 255, 0, 255];
const WHITE_HALF = [255, 255, 255, 128];

void test("GLTFExporter puts a canvas image's buffer view after the meshes', as in Chrome (toBlob calls back in a task)", () => {
  const dir = outDir();
  ok(outputs("ExportOrder", `--out-dir=${dir}`));
  const { json } = parseGlb(readFileSync(join(dir, "order.glb")));
  const [image] = json.images as { bufferView: number }[];
  const accessors = json.accessors as { bufferView: number }[];
  assert.ok(image);
  // 31 meshes × 4 accessors (position, normal, uv, index), each its own view, then the image's.
  assert.equal(accessors.length, 124);
  assert.equal(image.bufferView, 124);
  assert.ok(accessors.every((a) => a.bufferView < image.bufferView));
});

void test("run --out-dir: GLTFExporter writes a .glb with a painted canvas and a decoded image; manifest.json", () => {
  const dir = outDir();
  const r = ok(outputs("Export", `--out-dir=${dir}`, `--public-override=tex=${testdata}`));
  // writeOutput prints nothing: stdout carries only emit lines.
  assert.equal(r.stdout, "");
  assert.deepEqual(manifestOf(dir), { files: ["model/meta.json", "model/photo.jpg", "model/scene.glb"] });
  assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", "model"]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "model/meta.json"), "utf8")), { meshes: ["painted", "decoded"] });

  const { json, bin } = parseGlb(readFileSync(join(dir, "model/scene.glb")));
  const images = json.images as { bufferView: number; mimeType: string }[];
  const views = json.bufferViews as { byteOffset?: number; byteLength: number }[];
  assert.equal(images.length, 2);
  // Both images are embedded in the BIN chunk as PNGs: the painted canvas 4×4, the decoded rgba.png 2×2.
  assert.deepEqual(images.map((image) => {
    assert.equal(image.mimeType, "image/png");
    const view = views[image.bufferView];
    assert.ok(view);
    const png = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
    assert.ok(png.subarray(0, 8).equals(PNG));
    return [png.readUInt32BE(16), png.readUInt32BE(20)];
  }), [[4, 4], [2, 2]]);

  // The written files decode through the engine (GLTFLoader, blob: images, the decoder; TextureLoader for the JPEG).
  const [back] = tagged(ok(outputs("Reimport", `--public-override=out=${dir}`)), "REIMPORT");
  assert.ok(back);
  // GLTFExporter stores images flipped for glTF (texture.flipY = true): the bottom row comes first.
  assert.deepEqual(back, {
    maps: {
      painted: {
        width: 4, height: 4, flipY: false,
        pixels: [BLUE, BLUE, YELLOW, YELLOW, BLUE, BLUE, YELLOW, YELLOW, RED, RED, GREEN, GREEN, RED, RED, GREEN, GREEN].flat(),
      },
      decoded: { width: 2, height: 2, flipY: false, pixels: [BLUE, WHITE_HALF, RED, GREEN].flat() },
    },
    jpeg: { width: 4, height: 4, flipY: true, pixels: (back.jpeg as { pixels: number[] }).pixels },
  });
  // toBlob(…, "image/jpeg"): lossy, close to the quadrant colours.
  const jpegPixels = (back.jpeg as { pixels: number[] }).pixels;
  const expected = [RED, RED, GREEN, GREEN, RED, RED, GREEN, GREEN, BLUE, BLUE, YELLOW, YELLOW, BLUE, BLUE, YELLOW, YELLOW].flat();
  jpegPixels.forEach((v, i) => {
    assert.ok(Math.abs(v - (expected[i] ?? 0)) <= 48, `JPEG byte ${String(i)}: ${String(v)} vs ${String(expected[i])}`);
  });
});

void test("run --out-dir: a write the scene does not await still ends before the pass; the manifest lists the pass", () => {
  const dir = outDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), '{ "files": ["stale"] }');
  writeFileSync(join(dir, "old.txt"), "old");
  const writes = [["b/c.txt", "c"], ["a.txt", "a"], ["a.txt", "a2"]];
  ok(outputs("Write", `--out-dir=${dir}`, `--props=${JSON.stringify({ writes, wait: false, swallow: false })}`));
  assert.deepEqual(manifestOf(dir), { files: ["a.txt", "b/c.txt"] });
  assert.equal(readFileSync(join(dir, "a.txt"), "utf8"), "a2");
  assert.equal(readFileSync(join(dir, "b/c.txt"), "utf8"), "c");
  assert.equal(readFileSync(join(dir, "old.txt"), "utf8"), "old");
  assert.equal(existsSync(join(dir, ".oxtrope-tmp")), false);
  // A relative --out-dir is from the working directory.
  const rel = `out-rel-${String(process.pid)}`;
  try {
    ok(outputs("Write", `--out-dir=${rel}`));
    assert.deepEqual(manifestOf(join(scene, rel)), { files: ["a.txt"] });
  } finally {
    rmSync(join(scene, rel), { recursive: true, force: true });
  }
  // A pass without writes still has a manifest.
  const empty = outDir();
  ok(outputs("Write", `--out-dir=${empty}`, `--props=${JSON.stringify({ writes: [], wait: true, swallow: false })}`));
  assert.deepEqual(manifestOf(empty), { files: [] });
});

void test("run --out-dir: a manifest.json of the user's own is exit code 2 and stays; ours stays until the arguments are checked", () => {
  const write = (id: string, dir: string, ...rest: string[]): Result => outputs(id, `--out-dir=${dir}`, ...rest);
  const site = outDir();
  mkdirSync(site, { recursive: true });
  const app = '{ "name": "My app", "start_url": "/" }';
  writeFileSync(join(site, "manifest.json"), app);
  for (const id of ["Write", "nosuch"]) {
    const r = write(id, site);
    assert.equal(r.status, 2, r.stderr);
    assert.match(errorLines(r)[0] ?? "", /manifest\.json.*--out-dir/);
    assert.deepEqual(readdirSync(site), ["manifest.json"]);
    assert.equal(readFileSync(join(site, "manifest.json"), "utf8"), app);
  }
  // Ours, and arguments the run then refuses.
  const dir = outDir();
  ok(write("Write", dir));
  for (const [id, ...rest] of [["nosuch"], ["Write", "--frames=900000-"]] as const) {
    const r = write(id, dir, ...rest);
    assert.equal(r.status, 2, r.stderr);
    assert.deepEqual(manifestOf(dir), { files: ["a.txt"] });
  }
});

void test("writeOutput without --out-dir, or with a path out of it, is exit code 2, even when the scene catches it", () => {
  const usage = (r: Result, what: RegExp, frame = "0"): void => {
    assert.equal(r.status, 2, r.stderr);
    const lines = errorLines(r);
    assert.equal(lines.length, 1, r.stderr);
    assert.match(lines[0] ?? "", new RegExp(`^oxtrope: 2 .* \\(Usage, frame ${frame}, stage -, layer -\\)$`));
    assert.match(lines[0] ?? "", what);
  };
  usage(outputs("Write"), /writeOutput\("a\.txt"\): this run has no --out-dir/);
  usage(outputs("Write", `--props=${JSON.stringify({ writes: [["a.txt", "a"]], wait: true, swallow: true })}`), /--out-dir/);
  for (const path of ["../x.txt", "/tmp/x.txt", "a/../../x.txt", "manifest.json"]) {
    const dir = outDir();
    const r = outputs("Write", `--out-dir=${dir}`, `--props=${JSON.stringify({ writes: [[path, "x"]], wait: true, swallow: true })}`);
    usage(r, /inside the out-dir|manifest\.json/);
    // A failed pass has no manifest.
    assert.equal(existsSync(join(dir, "manifest.json")), false, path);
  }
  usage(oxtrope("run", "outputs.tsx", "Write", "--gpu=none", "--out-dir="), /--out-dir= needs a directory/, "-");
});

void test("a write failure is exit code 4 (Io) with no manifest and no temporary files", () => {
  const dir = outDir();
  // The target path is taken by a directory: the rename fails.
  mkdirSync(join(dir, "a.txt"), { recursive: true });
  const r = outputs("Write", `--out-dir=${dir}`, `--props=${JSON.stringify({ writes: [["a.txt", "a"], ["b.txt", "b"]], wait: true, swallow: true })}`);
  assert.equal(r.status, 4, r.stderr);
  assert.deepEqual(errorLines(r).map((l) => l.replace(dir, "<dir>")), [
    "oxtrope: 4 I/O: <dir>/a.txt: EISDIR: illegal operation on a directory (Io, frame 0, stage -, layer -)",
  ]);
  assert.equal(existsSync(join(dir, "manifest.json")), false);
  assert.equal(existsSync(join(dir, ".oxtrope-tmp")), false);
  // An --out-dir that cannot be made: exit code 4 before the scene runs.
  const file = join(tmp, "out-file");
  writeFileSync(file, "x");
  const blocked = outputs("Write", `--out-dir=${join(file, "out")}`);
  assert.equal(blocked.status, 4, blocked.stderr);
  assert.match(errorLines(blocked)[0] ?? "", /^oxtrope: 4 I\/O: .*out-file.* \(Io, frame -, stage -, layer -\)$/);
});

void test("a failing writeOutput nobody handles still fails the run with its own exit code and one error line", () => {
  // `wait: false`, `swallow: false`: the writes run under a promise no one awaits or catches.
  const props = (writes: [string, string][]): string => `--props=${JSON.stringify({ writes, wait: false, swallow: false })}`;
  const usage = outputs("Write", `--out-dir=${outDir()}`, props([["../x.txt", "x"]]));
  assert.equal(usage.status, 2, usage.stderr);
  assert.deepEqual(errorLines(usage).map((l) => l.replace(/^(oxtrope: 2 writeOutput\("\.\.\/x\.txt"\)).*( \(Usage, frame 0, stage -, layer -\))$/, "$1…$2")),
                   ['oxtrope: 2 writeOutput("../x.txt")… (Usage, frame 0, stage -, layer -)']);
  assert.doesNotMatch(usage.stderr, /\n {4}at /);
  const dir = outDir();
  mkdirSync(join(dir, "a.txt"), { recursive: true });
  const io = outputs("Write", `--out-dir=${dir}`, props([["a.txt", "a"]]));
  assert.equal(io.status, 4, io.stderr);
  assert.deepEqual(errorLines(io).map((l) => l.replace(dir, "<dir>")), [
    "oxtrope: 4 I/O: <dir>/a.txt: EISDIR: illegal operation on a directory (Io, frame 0, stage -, layer -)",
  ]);
  assert.doesNotMatch(io.stderr, /\n {4}at /);
  assert.equal(existsSync(join(dir, "manifest.json")), false);
});

// ---- Flags on every host, `--log` levels ----

const flags = (id: string, ...rest: string[]): Result => oxtrope("run", "flags.tsx", id, "--gpu=none", ...rest);

void test("run --dpr: renderEnv().dpr, useStageBuffer and the NullRenderer pixel ratio follow it; default 2", () => {
  const dpr = (...rest: string[]): unknown => tagged(ok(flags("Dpr", ...rest)), "DPR")[0];
  assert.deepEqual(dpr("--dpr=1"), { frame: 0, dpr: 1, buffer: { width: 16, height: 9 }, pixelRatio: 1 });
  assert.deepEqual(dpr("--dpr=2"), { frame: 0, dpr: 2, buffer: { width: 32, height: 18 }, pixelRatio: 2 });
  assert.deepEqual(dpr(), { frame: 0, dpr: 2, buffer: { width: 32, height: 18 }, pixelRatio: 2 });
  // The environment of the entry sees it too.
  assert.equal((tagged(ok(run("Emit", "--frames=0", "--dpr=1")), "LOAD")[0]?.env as { dpr: unknown }).dpr, 1);
  const bad = flags("Dpr", "--dpr=3");
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(errorLines(bad)[0] ?? "", /--dpr=3: expected 1 or 2/);
});

void test("run --width/--height: useVideo() and the dry run's layout at the overridden size; a bad value is code 2", () => {
  // At the spec's 64×36 the Svg right of x = 64 is off the frame, culled before the dry run reads its image.
  assert.deepEqual(tagged(ok(flags("Size")), "SIZE"), [{ width: 64, height: 36 }]);
  assert.deepEqual(tagged(ok(flags("Size", "--height=50")), "SIZE"), [{ width: 64, height: 50 }]);
  // At 100×50 it is on the frame: the dry run reads the missing file (code 1).
  const wide = flags("Size", "--width=100", "--height=50");
  assert.deepEqual(tagged(wide, "SIZE"), [{ width: 100, height: 50 }]);
  assert.equal(wide.status, 1, wide.stderr);
  assert.match(errorLines(wide)[0] ?? "", /no-such-image\.png/);
  for (const bad of ["--width=0", "--width=1.5", "--height=-4", "--height=x"]) {
    const r = flags("Size", bad);
    assert.equal(r.status, 2, `${bad}: ${r.stderr}`);
    assert.match(errorLines(r)[0] ?? "", /expected an integer > 0/, bad);
  }
});

// ---- Props schema and `--fps`/`--duration` ----

const propsRun = (id: string, ...rest: string[]): Result => oxtrope("run", "props.tsx", id, "--gpu=none", ...rest);

void test("propsSchema: a bad --props fails before the first frame with an error naming the field, code 2", () => {
  for (const id of ["Props", "AsyncProps"]) {
    // Good props: the scene gets the schema's output (`checked`), over `defaultProps`.
    const good = tagged(ok(propsRun(id, '--props={"title":"t","count":1}', "--frames=0")), "FRAME");
    assert.deepEqual(good[0]?.props, { title: "t", count: 1, checked: true }, id);
    for (const [props, field] of [
      ['{"title":""}', /props field title: expected a non-empty string/],
      ['{"count":1.5}', /props field count: expected an integer ≥ 1/],
      ['{"style":{"color":3}}', /props field style\.color: expected a string/],
    ] as const) {
      const r = propsRun(id, `--props=${props}`);
      assert.equal(r.status, 2, `${id} ${props}: ${r.stderr}`);
      // Before the first frame: no frame of the scene ran, nothing on stdout.
      assert.equal(r.stdout, "", `${id} ${props}`);
      const lines = errorLines(r);
      assert.equal(lines.length, 1, r.stderr);
      assert.match(lines[0] ?? "", new RegExp(`^oxtrope: 2 composition ${id}: ${field.source}.*\\(Usage, frame -, stage -, layer -\\)$`));
    }
  }
  // A required field with no default and no --props: the caller must give it, code 2.
  const missing = propsRun("Required");
  assert.equal(missing.status, 2, missing.stderr);
  assert.equal(missing.stdout, "");
  assert.match(errorLines(missing)[0] ?? "", /^oxtrope: 2 composition Required: props field title: expected a non-empty string .*\(Usage, frame -/);
  assert.deepEqual(tagged(ok(propsRun("Required", '--props={"title":"t"}')), "FRAME")[0]?.props, { title: "t", count: 1, checked: true });
  // The spec's own defaults break its schema: the scene's fault, code 1, still before the first frame.
  const defaults = propsRun("BadDefaults");
  assert.equal(defaults.status, 1, defaults.stderr);
  assert.equal(defaults.stdout, "");
  assert.match(errorLines(defaults)[0] ?? "", /^oxtrope: 1 composition BadDefaults: props field title: expected a non-empty string .*\(Scene, frame -/);
});

void test("compositions: metadata gets defaultProps through the schema, as a run without --props does; raw defaults if they fail it", () => {
  const list = JSON.parse(ok(oxtrope("compositions", "props.tsx", "--json")).stdout) as { id: string; fps: number; frames: number }[];
  assert.deepEqual(list.map(({ id, fps, frames }) => ({ id, fps, frames })), [
    { id: "Props", fps: 25, frames: 2 },
    // The schema's default `count` (4) reaches metadata; a render without --props plans the same frames.
    { id: "Defaulted", fps: 30, frames: 4 },
    // `title` is missing from its defaults: the schema fails, metadata-less spec values stay.
    { id: "Required", fps: 30, frames: 1 },
    { id: "AsyncProps", fps: 30, frames: 1 },
    { id: "BadDefaults", fps: 30, frames: 1 },
  ]);
  assert.deepEqual(framesOf(propsRun("Defaulted")), [0, 1, 2, 3]);
});

void test("run --fps/--duration replace fps and durationInFrames after metadata(props); a bad value is code 2", () => {
  const video = (r: Result): unknown[] => tagged(ok(r), "FRAME").map((f) => f.video);
  // metadata(props): fps 25, durationInFrames = count.
  assert.deepEqual(video(propsRun("Props", '--props={"title":"t","count":3}')), Array(3).fill({ width: 16, height: 16, fps: 25, durationInFrames: 3 }));
  // --duration and --fps win over metadata; the frame plan follows the new length.
  const over = propsRun("Props", '--props={"title":"t","count":3}', "--duration=5", "--fps=12");
  assert.deepEqual(tagged(ok(over), "FRAME").map((f) => f.frame), [0, 1, 2, 3, 4]);
  assert.deepEqual(video(over)[0], { width: 16, height: 16, fps: 12, durationInFrames: 5 });
  // --frames is bounded by the overridden length.
  const past = propsRun("Props", "--duration=2", "--frames=2");
  assert.equal(past.status, 2, past.stderr);
  // In frames, an integer > 0; no seconds form.
  for (const bad of ["--duration=0", "--duration=2s", "--duration=1.5", "--duration=-1", "--fps=0", "--fps=29.97", "--fps=x", "--duration=4294967296"]) {
    const r = propsRun("Props", bad);
    assert.equal(r.status, 2, `${bad}: ${r.stderr}`);
    assert.equal(r.stdout, "", bad);
    assert.match(errorLines(r)[0] ?? "", /expected .*an integer > 0/, bad);
  }
  assert.match(errorLines(propsRun("Props", "--duration=2s"))[0] ?? "", /in frames, no seconds form/);
});

void test("run --scale is exit code 2 with the message: run has no picture", () => {
  const r = flags("Dpr", "--scale=0.5");
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(errorLines(r), [
    "oxtrope: 2 run has no picture; --scale is for still/render (Usage, frame -, stage -, layer -)",
  ]);
});

void test("--log levels: error drops the engine warnings and keeps the error line; scene console.* is never filtered", () => {
  const WARNING = /^oxtrope: warning: font family "BF No Such Family" is neither registered nor installed \(composition FontWarn, /m;
  const fail = '--props={"fail":true}';
  // `info` (the default): the warning once.
  const info = ok(flags("FontWarn"));
  assert.equal(info.stderr.split("\n").filter((l) => WARNING.test(l)).length, 1, info.stderr);
  assert.match(ok(flags("FontWarn", "--log=info")).stderr, WARNING);
  // `error`: no warning; the scene's console output still reaches stderr.
  const quiet = ok(flags("FontWarn", "--log=error"));
  assert.doesNotMatch(quiet.stderr, /oxtrope: warning:/);
  assert.match(quiet.stderr, /^scene console\.log at frame 0$/m);
  assert.match(quiet.stderr, /^scene console\.error$/m);
  assert.equal(quiet.stdout, "");
  // `error` keeps the error line, without the stack.
  const failed = flags("FontWarn", "--log=error", fail);
  assert.equal(failed.status, 1, failed.stderr);
  assert.doesNotMatch(failed.stderr, /oxtrope: warning:/);
  assert.deepEqual(errorLines(failed), ["oxtrope: 1 font scene failed (Scene, frame 0, stage -, layer -)"]);
  assert.doesNotMatch(failed.stderr, /\n {4}at /);
  // `verbose`: the warning, the error line and its stack.
  const loud = flags("FontWarn", "--log=verbose", fail);
  assert.equal(loud.status, 1, loud.stderr);
  assert.match(loud.stderr, WARNING);
  assert.match(loud.stderr, /^oxtrope: 1 font scene failed \(Scene, frame 0, stage -, layer -\)\nError: font scene failed\n {4}at FontWarn /m);
  // A usage error before the level is set (a bad --log value) still prints its line.
  const bad = flags("FontWarn", "--log=quiet");
  assert.equal(bad.status, 2, bad.stderr);
  assert.deepEqual(errorLines(bad), ["oxtrope: 2 --log=quiet: expected error, info or verbose (Usage, frame -, stage -, layer -)"]);
});
