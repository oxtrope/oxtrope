// The `render()` driver, the frame loop and the readiness limit, and the headless `<Stage>` host, on the engine test
// scene `scenes/driver/`. Every render runs in a fresh process through `fixtures/render-scene.ts`.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { installRandom, seedFrame } from "../src/node/random.ts";
import { planFrames } from "../src/node/frames.ts";
import { NullRenderer } from "../src/node/null-renderer.ts";
import { encodePng } from "./chrome2d/png.ts";
import { fakeLauncher } from "./fixtures/launcher.ts";
import * as THREE from "three";

const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "scenes/driver/index.tsx");
const fixture = join(here, "fixtures/render-scene.ts");
const repoNodeModules = realpathSync(join(here, "../../../node_modules"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "ox-driver-")));
after(() => {
  rmSync(root, { recursive: true, force: true });
});


/**
 * The launcher tree is this repo: the driver (`src/node/driver.ts`) and its `@oxtrope/*` packages re-exporting the
 * workspace's src/ (./fixtures/launcher.ts), so the scene, its frontend and the driver share one runtime instance. The
 * project has its **own copy** of `react` (a real copy, not a symlink): two `react` instances exist on disk, and only
 * the project's may be loaded.
 */
const launcher = fakeLauncher(join(root, "launcher"));
const project = join(root, "project");
mkdirSync(join(project, "node_modules/@react-three"), { recursive: true });
cpSync(join(repoNodeModules, "react"), join(project, "node_modules/react"), { recursive: true });
symlinkSync(join(repoNodeModules, "three"), join(project, "node_modules/three"));
symlinkSync(join(repoNodeModules, "@react-three/fiber"), join(project, "node_modules/@react-three/fiber"));

interface Result {
  status: number | null;
  list?: unknown;
  report?: { frames?: unknown };
  error?: { code?: unknown; message?: unknown };
  log?: Record<string, unknown>[];
  stderr: string;
}

const argsFor = (id: string, extra: Record<string, unknown>): string[] =>
  ["--enable-source-maps", fixture, JSON.stringify({ projectDir: project, launcherDir: launcher, entry, id, ...extra })];

/** The children's environment: `NODE_ENV` unset, so the driver picks React's build itself. */
const childEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.NODE_ENV;
  return env;
};

const run = (id: string, extra: Record<string, unknown> = {}, nodeArgs: readonly string[] = []): Result => {
  const r = spawnSync(process.execPath, [...nodeArgs, ...argsFor(id, extra)], { encoding: "utf8", env: childEnv(), timeout: 60_000, killSignal: "SIGKILL" });
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  if (line === "") throw new Error(`no output (status ${String(r.status)}): ${r.stderr}`);
  return { ...(JSON.parse(line) as Omit<Result, "status" | "stderr">), status: r.status, stderr: r.stderr };
};

const ok = (r: Result): Record<string, unknown>[] => {
  assert.equal(r.error, undefined, `${JSON.stringify(r.error)}\n${r.stderr}`);
  assert.equal(r.status, 0);
  return r.log ?? [];
};

const VIDEO = { width: 320, height: 180, fps: 30, durationInFrames: 6 };

void test("hooks in a scene work when the launcher tree and the project each have their own react", () => {
  // Sanity: two react copies on disk.
  assert.notEqual(realpathSync(join(project, "node_modules/react")), realpathSync(join(repoNodeModules, "react")));
  const log = ok(run("Hooks"));
  const expected: unknown[] = [];
  for (let frame = 0; frame < 6; frame++) {
    // `first` stays 0: the host tree stays mounted across frames; `<From frame={2}>` mounts at 2.
    // Logged from layout effects: the child's before the parent's.
    if (frame >= 2) expected.push({ late: frame - 2 });
    expected.push({ label: "default", frame, first: 0, doubled: frame * 2, video: VIDEO, mode: "inspect" });
  }
  assert.deepEqual(log, expected);
});

void test("frames: --frame order is kept, --frames with --every-nth-frame, props over defaultProps", () => {
  // `--frames=<from>` without an end runs to the last frame after metadata.
  assert.deepEqual(ok(run("Meta", { frames: { from: 1 } })).map((e) => e.frame), [1, 2]);
  const list = ok(run("Hooks", { frames: { list: [4, 1] }, props: { label: "given" } }));
  assert.deepEqual(list.filter((e) => "frame" in e).map((e) => [e.frame, e.label, e.first]), [[4, "given", 4], [1, "given", 4]]);
  const range = ok(run("Hooks", { frames: { from: 1, to: 5, everyNth: 2 } }));
  assert.deepEqual(range.filter((e) => "frame" in e).map((e) => e.frame), [1, 3, 5]);
});

void test("metadata(props) sets the composition values the frames are planned from", () => {
  assert.deepEqual(ok(run("Meta")), [0, 1, 2].map((frame) => ({ frame, frames: 3, label: "default", duration: 3 })));
  assert.deepEqual(ok(run("Meta", { props: { frames: 2 } })).map((e) => e.frame), [0, 1]);
});

void test("settling waits for Suspense under <Ready>: runtime promises and plain ones", () => {
  const log = ok(run("Waits", { frames: { from: 0, to: 2 } }));
  assert.deepEqual(log, [0, 1, 2].map((frame) => ({
    frame, tracked: `test:tracked/${String(frame)}`, plain: `test:plain/${String(frame)}`,
  })));
});

void test("readiness limit: no fallback resolved within --ready-timeout → exit code 1 with the pending loader key", () => {
  const r = run("Never", { readyTimeout: 0.3 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.code, "OX_SCENE");
  assert.match(String(r.error.message), /asset:\/\/models\/never\.glb/);
  assert.match(String(r.error.message), /0\.3 s/);
});

// ---- metadata(props) returning a Promise ----

const metaEntry = (name: string): string => join(here, `scenes/driver/${name}.tsx`);

void test("metadata(): a resolved Promise sets the composition values of the run, validated as a plain result", () => {
  const log = ok(run("Later", { entry: metaEntry("metadata"), props: { frames: 2 } }));
  const video = { width: 48, height: 24, fps: 30, durationInFrames: 2 };
  assert.deepEqual([...new Set(log.map((e) => JSON.stringify(e)))].map((e) => JSON.parse(e) as unknown),
                   [0, 1].map((frame) => ({ frame, video })));
  const bad = run("Later", { entry: metaEntry("metadata"), props: { mode: "bad" } });
  assert.equal(bad.status, 1, bad.stderr);
  assert.equal(bad.error?.code, "OX_SCENE");
  assert.match(String(bad.error.message), /composition Later: metadata\(\) width must be an integer > 0, got 0/);
  assert.deepEqual(bad.log, []);
});

void test("metadata(): a rejected Promise fails the run with its reason, exit code 1", () => {
  const r = run("Later", { entry: metaEntry("metadata"), props: { mode: "reject" } });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.message, "metadata: no such film");
  assert.deepEqual(r.log, []);
});

void test("metadata(): a never-settling Promise ends at the readiness limit, exit code 1 with the pending key", () => {
  const r = run("Later", { entry: metaEntry("metadata"), props: { mode: "never" }, readyTimeout: 0.3 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.code, "OX_SCENE");
  assert.match(String(r.error.message), /composition Later: metadata\(\) did not settle within 0\.3 s \(--ready-timeout\)/);
  assert.match(String(r.error.message), /pending loader keys: test:metadata\/never/);
  assert.deepEqual(r.log, []);
});

void test("compositions: Promises from metadata(defaultProps) are awaited, rejected and bounded the same way", () => {
  const list = run("", { entry: metaEntry("metadata"), list: true });
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(list.list, [{ id: "Later", fps: 30, width: 48, height: 24, frames: 3 }]);
  const rejected = run("", { entry: metaEntry("metadata-reject"), list: true });
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(rejected.error?.message, "metadata: no such film");
  const never = run("", { entry: metaEntry("metadata-never"), list: true, readyTimeout: 0.3 });
  assert.equal(never.status, 1, never.stderr);
  assert.equal(never.error?.code, "OX_SCENE");
  // `compositions` takes `--ready-timeout` too: the message names the flag.
  assert.match(String(never.error.message), /composition Never: metadata\(\) did not settle within 0\.3 s \(--ready-timeout\); pending loader keys: test:metadata\/never$/);
});

/** Starts the fixture, waits for `line` on its stderr, sends SIGTERM; a timer fails a run that hangs. */
const terminate = async (id: string, extra: Record<string, unknown>, line: string): Promise<{ status: number | null; out: Result }> => {
  const child = spawn(process.execPath, argsFor(id, extra), { stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
  const closed = new Promise<number | null>((resolve) => child.on("close", resolve));
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => {
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString();
          if (stderr.includes(line)) resolve();
        });
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(new Error(`no "${line}" within 20 s: ${stderr}`)); }, 20_000);
      }),
    ]);
    child.kill("SIGTERM");
    const status = await Promise.race([
      closed,
      new Promise<never>((_, reject) => {
        clearTimeout(timer);
        timer = setTimeout(() => { reject(new Error(`still running 20 s after SIGTERM: ${stderr}`)); }, 20_000);
      }),
    ]);
    return { status, out: JSON.parse(stdout.trim()) as Result };
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
};

void test("settling races session.failed(): SIGTERM during settling ends the render with 143", async () => {
  const { status, out } = await terminate("Never", { readyTimeout: 60 }, "suspended");
  assert.equal(status, 143);
  assert.equal(out.error?.code, "OX_SIGTERM");
});

void test("metadata(): a session failure (SIGTERM) ends the wait for a never-settling Promise with 143", async () => {
  for (const extra of [
    { entry: metaEntry("metadata"), props: { mode: "never" }, readyTimeout: 60 },
    { entry: metaEntry("metadata-never"), list: true, readyTimeout: 60 },
  ]) {
    const { status, out } = await terminate("Later", extra, "metadata pending");
    assert.equal(status, 143, JSON.stringify(extra));
    assert.equal(out.error?.code, "OX_SIGTERM");
  }
});

void test("SIGTERM ends a run whose frames never suspend (every frame yields and races session.failed())", async () => {
  const { status, out } = await terminate("Long", {}, "started");
  assert.equal(status, 143);
  assert.equal(out.error?.code, "OX_SIGTERM");
  const last = out.log?.at(-1)?.frame as number;
  assert.ok(last < 999_900, String(last));
});

void test("the readiness limit restarts when a fallback resolves: steps under the limit add up past it", () => {
  // Three nested <Ready> steps of 150 ms each, limit 0.25 s: 450 ms in all, never 250 ms without a resolved fallback.
  const log = ok(run("Steps", { frames: { from: 0, to: 1 }, readyTimeout: 0.25 }));
  assert.deepEqual(log, [{ frame: 0, steps: 3 }, { frame: 1, steps: 3 }]);
});

void test("state set by a passive effect is current when the stage is drawn", () => {
  assert.deepEqual(ok(run("Effect")), [0, 1, 2, 3].map((frame) => ({ frame, v: frame })));
});

void test("React's production build: performance entries do not grow with the frame count", () => {
  const log = ok(run("Entries"));
  assert.equal(log.length, 50);
  assert.equal(log.at(-1)?.entries, log[0]?.entries);
});

void test("an exception in the scene is a scene error: exit code 1", () => {
  const r = run("Throws");
  assert.equal(r.status, 1);
  assert.equal(r.error?.message, "scene boom");
});

void test("--audio on frames that skip is OX_USAGE before configure (the picture would outrun the sound)", () => {
  const nth = run("Hooks", { frames: { from: 0, to: 5, everyNth: 2 }, mp4Audio: "a.wav" });
  assert.equal(nth.status, 2, nth.stderr);
  assert.equal(nth.error?.code, "OX_USAGE");
  assert.match(String(nth.error.message), /--audio with --every-nth-frame=2: the picture would play 2× faster than the sound/);
  assert.deepEqual(nth.log ?? [], []);
  const gaps = run("Hooks", { frames: { list: [0, 1, 3] }, mp4Audio: "a.wav" });
  assert.equal(gaps.status, 2, gaps.stderr);
  assert.match(String(gaps.error?.message), /--audio with frame 3 after frame 1/);
});

void test("declared tracks on frames that skip are OX_USAGE before configure, like --audio", () => {
  const nth = run("Voiced", { frames: { from: 0, to: 5, everyNth: 2 }, mp4: true });
  assert.equal(nth.status, 2, nth.stderr);
  assert.equal(nth.error?.code, "OX_USAGE");
  assert.match(String(nth.error.message), /the sound tracks of audio\(\) with --every-nth-frame=2: the picture would play 2× faster than the sound/);
  assert.deepEqual(nth.log, [{ audio: 1 }]);
  const gaps = run("Voiced", { frames: { list: [0, 2] }, mp4: true });
  assert.match(String(gaps.error?.message), /the sound tracks of audio\(\) with frame 2 after frame 0/);
  // audio() returning no tracks: no sound, so nothing to refuse (the render then waits on the lock: not run here).
});

void test("audio() is read for an MP4 only; any --audio replaces it, unread", () => {
  const bad = { label: "bad", tracks: [{ src: "asset://a.wav", at: -1 }] };
  // --audio replaces the declared tracks: audio() is not called (its bad track would be OX_SCENE).
  const replaced = run("Voiced", { props: bad, frames: { from: 0, to: 5, everyNth: 2 }, mp4Audio: "b.wav" });
  assert.equal(replaced.status, 2, replaced.stderr);
  assert.match(String(replaced.error?.message), /^--audio with --every-nth-frame=2/);
  assert.equal(replaced.log?.some((e) => "audio" in e), false);
  // A run without an MP4 (`NoGpu` here) has no sound: audio() is not read.
  const dry = run("Voiced", { props: bad });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.log?.some((e) => "audio" in e), false);
});

void test("a bad declared track is OX_SCENE naming the track and the field", () => {
  const cases: [unknown[], RegExp][] = [
    [[{ src: "asset://a.wav", at: -1 }], /composition Voiced: audio\(\) track 1 at must be a frame \(an integer ≥ 0\), got -1/],
    [[{ src: "asset://a.wav" }, { src: "asset://b.wav", trim: [10, 5] }], /track 2 trim \[10,5\] ends before it starts/],
    [[{ src: "asset://a.wav", volume: [[5, 1], [5, 0.5]] }], /track 1 volume keyframe at frame 5 after frame 5/],
    [[{ src: "asset://a.wav", volume: -0.5 }], /track 1 volume must be a gain ≥ 0/],
    [[{ src: "asset://a.wav", gain: 2 }], /track 1 has unknown field gain/],
    [[{ at: 3 }], /track 1 src must be a staticFile address/],
  ];
  for (const [tracks, message] of cases) {
    const r = run("Voiced", { props: { label: "bad", tracks }, frames: { from: 0, to: 5, everyNth: 2 }, mp4: true });
    assert.equal(r.status, 1, `${JSON.stringify(tracks)}: ${r.stderr}`);
    assert.equal(r.error?.code, "OX_SCENE");
    assert.match(String(r.error.message), message);
  }
  // A data: src is staged, so the render reaches the frame check (and leaves no staged file, see encode.test).
  const data = run("Voiced", { props: { label: "data", tracks: [{ src: "data:audio/wav;base64,AAAA" }] }, frames: { from: 0, to: 5, everyNth: 2 }, mp4: true });
  assert.equal(data.status, 2, data.stderr);
  assert.match(String(data.error?.message), /the sound tracks of audio\(\) with --every-nth-frame=2/);
});

void test("an unknown composition id is a usage error: exit code 2", () => {
  const r = run("Nope");
  assert.equal(r.status, 2);
  assert.equal(r.error?.code, "OX_USAGE");
});

void test("headless <Stage>: R3F root with bridged own time, its own <Ready>, advanced once per frame at its time in seconds", () => {
  const log = ok(run("Stage", { frames: { from: 0, to: 2 } }));
  const commits = log.filter((e) => e.kind === "commit");
  const advances = log.filter((e) => e.kind === "advance");
  // R3F's global effects run once per frame around the stages, with the virtual time in ms; its clock counts seconds.
  assert.deepEqual(log.filter((e) => e.kind !== "commit").map((e) => [e.kind, e.t ?? e.elapsed]),
                   [0, 1, 2].flatMap((frame) => {
                     const t = (frame / 30) * 1000;
                     return [["before", t], ["advance", frame / 30], ["after", t]];
                   }));
  // One commit per frame once the stage's suspension resolved; drawing outside the stage's draw is OX_USAGE.
  assert.deepEqual(commits, [0, 1, 2].map((frame) => ({
    kind: "commit", frame, loaded: `test:stage/${String(frame)}`,
    buffer: { width: 320, height: 180 }, size: [160, 90], outside: "OX_USAGE",
  })));
  // advance() runs once per frame; R3F renders through the stage's gl only then.
  assert.deepEqual(advances, [0, 1, 2].map((frame) => ({
    kind: "advance", frame, elapsed: frame / 30, renders: frame,
  })));
});

void test("Math.random: reseeded at every commit pass and before the draw; seek = sequential with a suspension on the first frame", () => {
  // The first frame each process renders suspends (more settling passes): frame 0 in the sequential run, frame 4
  // after the jump. The drawn pass's values and the draws of the stage must not depend on the number of passes.
  const sequential = ok(run("RandomPasses"));
  assert.deepEqual(sequential.map((e) => e.frame), [0, 1, 2, 3, 4, 5]);
  for (const e of sequential) assert.equal((e.draw as number[]).length, 2);
  const seek = ok(run("RandomPasses", { frames: { list: [4, 1, 5] } }));
  assert.deepEqual(seek, [sequential[4], sequential[1], sequential[5]]);
  // Step [3] draws are the first values of their own seed (id, frame, `d`), not a continuation of the commit's.
  const original = Math.random;
  try {
    installRandom();
    for (const e of sequential) {
      seedFrame("RandomPasses", e.frame as number, "d");
      assert.deepEqual(e.draw, [Math.random(), Math.random()]);
    }
  } finally {
    Object.defineProperty(Math, "random", { value: original, writable: true, configurable: true, enumerable: false });
  }
});

void test("NullRenderer: render() walks visible objects like projectObject, calls their hooks, counts frames", () => {
  const log = ok(run("NullRender", { frames: { from: 0, to: 2 } }));
  const draws = log.filter((e) => e.kind === "null");
  const frame = [
    "scene:before",
    // opaque first: group order, render order, material, then depth front to back; culled, invisible,
    // hidden subtrees and other layers left out
    "before:grouped", "after:grouped",
    "before:sky", "after:sky",
    // `near` draws another scene into a render target from its onBeforeRender (re-entrant render)
    "before:near", "mini:before", "before:mini", "after:mini", "mini:after", "target restored: true", "after:near",
    "before:multi group 0", "after:multi",
    "before:layered-child", "after:layered-child",
    "before:far", "after:far",
    // material id, then variant, before depth: the nearest two come after `far`
    "before:instanced", "after:instanced",
    "before:nearest", "after:nearest",
    // transparent last, back to front; the material's onBeforeRender between the object's hooks
    "before:glass-back glass", "material:glass-back", "after:glass-back",
    "before:sprite", "after:sprite",
    "before:glass-front glass", "material:glass-front", "after:glass-front",
    "scene:after",
  ];
  // Two render() calls per frame (the stage's and the nested one), each counted in info.render.frame;
  // render() resets info's counts (the sentinel 7 set after each frame) unless info.autoReset is off (frame 1).
  assert.deepEqual(draws, [0, 1, 2].map((f) => ({
    kind: "null", frame: f, calls: frame, renders: 2 * (f + 1), buffer: [400, 200], drawCalls: f === 1 ? 7 : 0,
  })));
  // R3F's size is the stage's before the layout effects; the aspect the scene set is never overwritten.
  assert.deepEqual(log.filter((e) => e.kind === "clock"), [0, 1, 2].map((f) => ({ kind: "clock", frame: f, aspect: 0.25, size: [200, 100], target: true })));
});

void test("NullRenderer: setOpaqueSort/setTransparentSort order the objects render() visits; null restores the defaults; pixel ratio = --dpr", () => {
  for (const dpr of [1, 2] as const) {
    const log = ok(run("NullSorts", { dpr }));
    assert.deepEqual(log, [
      { kind: "sort", frame: 0, calls: ["a", "b", "c", "y", "x"], pixelRatio: dpr, dpr },
      { kind: "sort", frame: 1, calls: ["c", "b", "a", "x", "y"], pixelRatio: dpr, dpr },
      { kind: "sort", frame: 2, calls: ["a", "b", "c", "y", "x"], pixelRatio: dpr, dpr },
    ]);
  }
});

void test("NullRenderer: CubeCamera.update in a stage's draw walks six times and restores the target, cube face and mip level", () => {
  assert.deepEqual(ok(run("NullCube", { frames: { from: 0, to: 1 } })), [0, 1].map((frame) => ({
    kind: "cube", frame, faces: [0, 1, 2, 3, 4, 5], walks: 6, restored: [true, 2, 1],
  })));
});

/** The members the constructor of the pinned three `WebGLRenderer.js` assigns: `this.<name> =` and `_this.<name> =`. */
const pinnedMembers = (): Set<string> => {
  const source = readFileSync(join(repoNodeModules, "three/src/renderers/WebGLRenderer.js"), "utf8");
  const start = source.indexOf("\n\tconstructor(");
  const end = source.indexOf("\n\t}\n", start);
  assert.ok(start > 0 && end > start, "constructor of WebGLRenderer.js not found");
  const names = new Set<string>();
  for (const m of source.slice(start, end).matchAll(/(?<![\w.$])_?this\.([\w$]+)\s*=(?!=)/g)) names.add(m[1] as string);
  return names;
};

const nullRenderer = (): NullRenderer => new NullRenderer(THREE, { width: 0, height: 0, style: {} });

void test("NullRenderer: every member the pinned WebGLRenderer constructor assigns exists, initGLContext included", () => {
  const members = pinnedMembers();
  // `initGLContext` assigns these through `_this`; the walk must reach them (three r186).
  for (const name of ["capabilities", "extensions", "properties", "renderLists", "shadowMap", "state", "info"]) assert.ok(members.has(name), name);
  assert.ok(["setOpaqueSort", "compileAsync", "domElement", "resetState"].every((name) => members.has(name)), [...members].join(" "));
  const renderer = nullRenderer();
  // `in`: the getters of the GPU stubs are not called
  const missing = [...members].filter((name) => !(name in renderer));
  assert.deepEqual(missing, []);
  assert.equal(Object.getPrototypeOf(renderer), NullRenderer.prototype, "no Proxy in between");
});

void test("NullRenderer: GPU members throw OX_USAGE naming the member and run --gpu=none", () => {
  const renderer = nullRenderer() as unknown as Record<string, unknown>;
  const methods = [
    "getContext", "getContextAttributes", "readRenderTargetPixels", "readRenderTargetPixelsAsync", "copyFramebufferToTexture",
    "copyTextureToTexture", "renderBufferDirect", "setAnimationLoop", "setRenderTargetTextures", "setRenderTargetFramebuffer",
  ];
  const getters = ["capabilities", "extensions", "properties", "state"];
  const refused = (member: string) => (e: unknown): boolean => {
    const { code, message } = e as { code?: unknown; message?: unknown };
    assert.equal(code, "OX_USAGE");
    assert.ok(typeof message === "string" && message.includes(member) && message.includes("run --gpu=none"), String(message));
    return true;
  };
  for (const name of methods) assert.throws(() => (renderer[name] as () => unknown).call(renderer), refused(name));
  for (const name of getters) assert.throws(() => renderer[name], refused(name));
});

void test("NullRenderer: a GPU member names run --gpu=none, the only run without the GPU stages", () => {
  try {
    Reflect.get(nullRenderer(), "state");
  } catch (e) {
    assert.equal((e as { code?: unknown }).code, "OX_USAGE");
    assert.match((e as Error).message, /^gl\.state needs a GPU: not available in run --gpu=none \(NullRenderer\)$/);
    return;
  }
  throw new Error("no refusal");
});

void test("NullRenderer: state members store and return their values; no-ops; compileAsync resolves", async () => {
  const r = nullRenderer();
  const v4 = () => new THREE.Vector4();
  const v2 = () => new THREE.Vector2();
  r.setPixelRatio(2);
  r.setSize(200, 100);
  assert.deepEqual(r.getSize(v2()).toArray(), [200, 100]);
  assert.deepEqual(r.getDrawingBufferSize(v2()).toArray(), [400, 200]);
  // setSize resets the viewport to the full size
  assert.deepEqual(r.getViewport(v4()).toArray(), [0, 0, 200, 100]);
  // viewport and scissor round-trip, numbers or a Vector4; the current viewport is in drawing-buffer pixels
  r.setViewport(10, 20, 30, 40);
  assert.deepEqual(r.getViewport(v4()).toArray(), [10, 20, 30, 40]);
  assert.deepEqual(r.getCurrentViewport(v4()).toArray(), [20, 40, 60, 80]);
  r.setViewport(new THREE.Vector4(1, 2, 3, 4));
  assert.deepEqual(r.getViewport(v4()).toArray(), [1, 2, 3, 4]);
  r.setScissor(5, 6, 7, 8);
  assert.deepEqual(r.getScissor(v4()).toArray(), [5, 6, 7, 8]);
  r.setScissor(new THREE.Vector4(4, 3, 2, 1));
  assert.deepEqual(r.getScissor(v4()).toArray(), [4, 3, 2, 1]);
  assert.equal(r.getScissorTest(), false);
  r.setScissorTest(true);
  assert.equal(r.getScissorTest(), true);
  // a render target's own viewport is the current one while it is bound
  const target = new THREE.WebGLRenderTarget(8, 8);
  target.viewport.set(0, 0, 4, 4);
  r.setRenderTarget(target, 3, 1);
  assert.equal(r.getRenderTarget(), target);
  assert.deepEqual([r.getActiveCubeFace(), r.getActiveMipmapLevel()], [3, 1]);
  assert.deepEqual(r.getCurrentViewport(v4()).toArray(), [0, 0, 4, 4]);
  r.setRenderTarget(null);
  assert.deepEqual([r.getActiveCubeFace(), r.getActiveMipmapLevel()], [0, 0]);
  assert.deepEqual(r.getCurrentViewport(v4()).toArray(), [2, 4, 6, 8]);
  // after setRenderTarget(null) the current viewport is floored (setViewport rounds), as three computes both
  r.setPixelRatio(1.5);
  r.setViewport(1, 1, 3, 3);
  assert.deepEqual(r.getCurrentViewport(v4()).toArray(), [2, 2, 5, 5]);
  r.setRenderTarget(null);
  assert.deepEqual(r.getCurrentViewport(v4()).toArray(), [1, 1, 4, 4]);
  // resetState is state: the render target null, cube face and mip level 0; the
  // current viewport stays as it is
  r.setRenderTarget(target, 5, 2);
  const kept = r.getCurrentViewport(v4()).toArray();
  r.resetState();
  assert.equal(r.getRenderTarget(), null);
  assert.deepEqual([r.getActiveCubeFace(), r.getActiveMipmapLevel()], [0, 0]);
  assert.deepEqual(r.getCurrentViewport(v4()).toArray(), kept);
  r.setDrawingBufferSize(50, 25, 1);
  assert.deepEqual([r.getPixelRatio(), ...r.getSize(v2()).toArray(), ...r.getViewport(v4()).toArray()], [1, 50, 25, 0, 0, 50, 25]);
  // clear colour and alpha
  r.setClearColor(0xff0000, 0.5);
  assert.equal(r.getClearColor(new THREE.Color()).getHex(), 0xff0000);
  assert.equal(r.getClearAlpha(), 0.5);
  r.setClearAlpha(0.25);
  assert.equal(r.getClearAlpha(), 0.25);
  assert.equal(r.outputColorSpace, THREE.SRGBColorSpace);
  r.outputColorSpace = THREE.LinearSRGBColorSpace;
  assert.equal(r.outputColorSpace, THREE.LinearSRGBColorSpace);
  // no-ops: nothing to clear, compile or upload without a GPU
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  r.clear();
  r.clearColor();
  r.clearDepth();
  r.clearStencil();
  r.initTexture(new THREE.Texture());
  r.initRenderTarget(target);
  r.forceContextLoss();
  r.forceContextRestore();
  r.dispose();
  let handed: unknown = null;
  r.setNodesHandler({ setRenderer: (renderer) => { handed = renderer; } });
  assert.equal(handed, r);
  assert.equal(r.coordinateSystem, THREE.WebGLCoordinateSystem);
  assert.equal(r.compile(scene, camera).size, 0);
  assert.equal(await r.compileAsync(scene, camera), scene);
});

void test("an exception inside a <Stage> is a scene error: exit code 1", () => {
  const r = run("StageThrows");
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.message, "stage boom");
});

void test("shots: layers in <Shot>s and outside one, in tree order", () => {
  const log = ok(run("Shots"));
  // the loop draws every active stage once per frame, in tree order
  assert.deepEqual(log, [
    { name: "loose", frame: 0 }, { name: "loose", frame: 1 },
    { name: "first", frame: 0 }, { name: "first", frame: 1 },
    { name: "first", frame: 2 }, { name: "second", frame: 0 },
    { name: "second", frame: 1 },
  ]);
});

void test("shots: a <Shot> nested in a <Shot> is a scene error: exit code 1", () => {
  const r = run("ShotNested");
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.code, "OX_SCENE");
  assert.match(String(r.error.message), /<Shot> nested in a <Shot>/);
});

void test("shots: a layer outside a <Shot> while a <Shot> is active is a panel of its own: every frame renders", () => {
  // the loop draws the loose stage every frame, and the shot's from frame 3 (its own frames 0–2)
  assert.deepEqual(ok(run("ShotLoose")), [
    { name: "loose", frame: 0 }, { name: "loose", frame: 1 }, { name: "loose", frame: 2 },
    { name: "loose", frame: 3 }, { name: "shot", frame: 0 }, { name: "loose", frame: 4 },
    { name: "shot", frame: 1 }, { name: "loose", frame: 5 }, { name: "shot", frame: 2 },
  ]);
});

// ---- The NoGpu dry run: the 2D lowering and submit_packet validate-only ----

/** The library of the dry-run scenes: `img/atlas.png`, 8×4. */
const library = join(root, "library");
mkdirSync(join(library, "img"), { recursive: true });
writeFileSync(join(library, "img/atlas.png"), encodePng(8, 4, new Uint8Array(8 * 4 * 4).fill(255)));

const sceneError = (r: Result, message: RegExp): void => {
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.code, "OX_SCENE", JSON.stringify(r.error));
  assert.match(String(r.error.message), message);
};

void test("NoGpu dry run: an HTML element is code 1 with its element path, as in a render", () => {
  const r = run("HtmlScene", { frames: { from: 0, to: 1 } });
  sceneError(r, /<div> is not a 2D primitive: HTML is not supported.*, at Group\[0\] > div\[0\]$/);
  // Refused in frame 0, after its commit.
  assert.deepEqual(r.log, [{ html: 0 }]);
});

void test("NoGpu dry run: a <foreignObject> in an Svg is code 1 with its element path, from the rasterizer's pre-pass", () => {
  // Refused in Rust (the rasterizer owns its element list): the error carries its frame and layer.
  sceneError(run("ForeignObject"), /<foreignObject> is not supported.*, at Group\[0\] > Svg\[0\] > foreignObject\[0\] \(frame 0, stage -, layer 0\)$/);
});

void test("NoGpu dry run: isolated-opacity groups 16 deep are code 1 (15 run)", () => {
  ok(run("Deep15", { frames: { from: 0, to: 0 } }));
  sceneError(run("Deep16", { frames: { from: 0, to: 0 } }), /groups nest 16 deep; at most 15/);
});

void test("NoGpu dry run: a missing image file is code 1 with its full path and the element path", () => {
  const r = run("MissingImage", { publicDir: library, frames: { from: 0, to: 0 } });
  sceneError(r, /, at Group\[0\] > Sprite\[0\]/);
  assert.ok(String(r.error?.message).includes(join(library, "img/missing.png")), String(r.error?.message));
  // With uv or fit (which need the size first): the same message and element path.
  for (const id of ["MissingImageUv", "MissingImageCover"]) {
    const other = run(id, { publicDir: library, frames: { from: 0, to: 0 } });
    assert.equal(other.status, 1, other.stderr);
    assert.deepEqual(other.error, r.error, id);
  }
});

void test("NoGpu dry run: images load at their real sizes, so a Sprite uv past the real source is code 1 and one within it runs", () => {
  assert.deepEqual(ok(run("AtlasWithin", { publicDir: library, frames: { from: 0, to: 1 } })), [{ atlas: 0 }, { atlas: 1 }]);
  sceneError(run("AtlasPast", { publicDir: library, frames: { from: 0, to: 0 } }),
    /<Sprite> uv 9×4 at \(0, 0\) reaches past the 8×4 source; only a repeating Sprite may, at Group\[0\] > Sprite\[0\]$/);
});

void test("NoGpu dry run: a canvas Sprite gets its handle and size without its pixels being read", () => {
  assert.deepEqual(ok(run("CanvasSprite")), [0, 1, 2].map((frame) => ({ canvas: frame, reads: 0 })));
});

void test("planFrames: all frames, --frames range with --every-nth-frame, --frame list order; bad input is OX_USAGE", () => {
  const usage = (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE";
  assert.deepEqual(planFrames(4), [0, 1, 2, 3]);
  assert.deepEqual(planFrames(10, { from: 2, to: 8, everyNth: 3 }), [2, 5, 8]);
  assert.deepEqual(planFrames(10, { from: 7, to: 7 }), [7]);
  assert.deepEqual(planFrames(10, { from: 7 }), [7, 8, 9]);
  assert.deepEqual(planFrames(10, { everyNth: 4 }), [0, 4, 8]);
  assert.deepEqual(planFrames(10, {}), planFrames(10));
  assert.deepEqual(planFrames(10, { list: [9, 0, 4] }), [9, 0, 4]);
  assert.throws(() => planFrames(10, { from: 3, to: 10 }), usage);
  assert.throws(() => planFrames(10, { from: 5, to: 4 }), usage);
  assert.throws(() => planFrames(10, { list: [10] }), usage);
  assert.throws(() => planFrames(10, { list: [] }), usage);
  assert.throws(() => planFrames(10, { from: 0, to: 3, everyNth: 0 }), usage);
  assert.throws(() => planFrames(10, { list: [1.5] }), usage);
});

// ---- requestAnimationFrame ----

const nowOf = (frame: number): number => (frame / VIDEO.fps) * 1000;

void test("rAF: three's PLYExporter onDone runs inside the frame, and the draw waits for it", () => {
  const log = ok(run("RafExporter"));
  assert.deepEqual(log.map((e) => e.frame), [0, 1, 2]);
  for (const e of log) assert.ok(typeof e.plyBytes === "number" && e.plyBytes > 0, JSON.stringify(e));
});

void test("rAF: each pass runs a snapshot with virtualNowMs; queued by a callback = next pass; cancelAnimationFrame; TypeError", () => {
  const log = ok(run("RafQueue"));
  assert.deepEqual(log.map((e) => e.frame), [0, 1]);
  for (const e of log) {
    const frame = e.frame as number;
    const runs = e.runs as [string, unknown, number?][];
    // `a` cancels `cancelled-by-a` (same snapshot) and queues `a-child`; `cancelled-at-once` never runs.
    assert.deepEqual(runs.map(([name, value]) => [name, value]), [
      ["typeError", true], ["handles", true],
      ["a", nowOf(frame)], ["b", nowOf(frame)], ["a-child", nowOf(frame)], ["a-grandchild", nowOf(frame)],
    ]);
    // The commit pass each ran after: `a` and `b` in one pass, `a-child` in a later one, `a-grandchild` later still.
    const pass = (name: string): number => runs.find(([n]) => n === name)?.[2] ?? NaN;
    assert.equal(pass("a"), pass("b"));
    assert.ok(pass("a-child") > pass("a"), JSON.stringify(runs));
    assert.ok(pass("a-grandchild") > pass("a-child"), JSON.stringify(runs));
  }
});

void test("rAF: useEffect without deps that queues and cancels in its cleanup settles; seek equals sequential", () => {
  const sequential = ok(run("RafEffect"));
  assert.deepEqual(sequential.map((e) => e.frame), [0, 1, 2, 3, 4, 5]);
  const original = Math.random;
  try {
    installRandom();
    for (const e of sequential) {
      assert.equal(e.t, nowOf(e.frame as number));
      // The first value of the drain's own seed (id, frame, `r`).
      seedFrame("RafEffect", e.frame as number, "r");
      assert.equal(e.r, Math.random());
    }
  } finally {
    Object.defineProperty(Math, "random", { value: original, writable: true, configurable: true, enumerable: false });
  }
  assert.deepEqual(ok(run("RafEffect", { frames: { list: [4, 1, 5] } })), [sequential[4], sequential[1], sequential[5]]);
});

void test("rAF: an update a callback defers by a promise is committed in its frame; seek equals sequential", () => {
  for (const id of ["RafDeferred", "RafDeferredEffect"]) {
    const sequential = ok(run(id));
    assert.deepEqual(sequential, [0, 1, 2, 3, 4, 5].map((frame) => ({ frame, v: frame })), id);
    assert.deepEqual(ok(run(id, { frames: { list: [4, 1, 5] } })), [sequential[4], sequential[1], sequential[5]], id);
  }
});

void test("rAF: a commit that re-queues a callback setting new state every time ends at the readiness limit naming requestAnimationFrame", () => {
  const r = run("RafStateLoop", { readyTimeout: 0.3 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.code, "OX_SCENE");
  assert.match(String(r.error.message), /requestAnimationFrame/);
  assert.match(String(r.error.message), /set state only when it changed/);
});

void test("rAF: the exact settle rule: a callback's update takes one more pass only when its commit mutated the host or an R3F tree", () => {
  const passes = (where: string): number[] => {
    return ok(run("RafProgress", { props: { where } })).slice(1).map((e) => e.passes as number);
  };
  // The frame's first pass, the pass that commits the update, and one more only after a mutation.
  assert.deepEqual(passes("none"), [2, 2, 2, 2, 2]);
  assert.deepEqual(passes("host"), [3, 3, 3, 3, 3]);
  assert.deepEqual(passes("r3f-none"), [2, 2, 2, 2, 2]);
  assert.deepEqual(passes("r3f"), [3, 3, 3, 3, 3]);
});

void test("rAF: seek equals sequential, with callbacks, Math.random and a first-frame suspension", () => {
  // Every drain starts from the frame's `r` seed: neither the number of passes nor the draws
  // of a <Stage> mounting in the drain's pass (the first frame a process renders) change a callback's draws.
  const sequential = ok(run("RafSeek"));
  assert.deepEqual(sequential.map((e) => e.frame), [0, 1, 2, 3, 4, 5]);
  for (const e of sequential) {
    const value = e.value as { frame: number; t: number; t2: number; r: number[] };
    assert.equal(value.frame, e.frame);
    assert.equal(value.t, nowOf(e.frame as number));
    assert.equal(value.t2, nowOf(e.frame as number));
  }
  // Both callbacks run in different passes, each drain from the seed (id, frame, `r`): its first value.
  const original = Math.random;
  try {
    installRandom();
    for (const e of sequential) {
      seedFrame("RafSeek", e.frame as number, "r");
      const first = Math.random();
      assert.deepEqual((e.value as { r: number[] }).r, [first, first]);
    }
  } finally {
    Object.defineProperty(Math, "random", { value: original, writable: true, configurable: true, enumerable: false });
  }
  const seek = ok(run("RafSeek", { frames: { list: [4, 1, 5] } }));
  assert.deepEqual(seek, [sequential[4], sequential[1], sequential[5]]);
  assert.deepEqual(ok(run("RafSeek")), sequential);
});

void test("rAF: a callback that re-queues itself forever ends at the readiness limit with OX_SCENE naming requestAnimationFrame", () => {
  const r = run("RafForever", { readyTimeout: 0.3 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.error?.code, "OX_SCENE");
  assert.match(String(r.error.message), /requestAnimationFrame/);
  assert.match(String(r.error.message), /0\.3 s/);
});

void test("rAF: a callback queued in a stage's draw (onAfterRender, useFrame) is OX_SCENE naming requestAnimationFrame and the draw", () => {
  for (const id of ["RafAfterRender", "RafCaughtInDraw"]) {
    const r = run(id);
    assert.equal(r.status, 1, `${id}: ${r.stderr}`);
    assert.equal(r.error?.code, "OX_SCENE", id);
    assert.match(String(r.error.message), /requestAnimationFrame/, id);
    assert.match(String(r.error.message), /while a stage is drawn/, id);
  }
});

void test("rAF: outside a frame (metadata) is OX_SCENE; a throwing callback is a scene error", () => {
  const outside = run("RafMetadata");
  assert.equal(outside.status, 1, outside.stderr);
  assert.equal(outside.error?.code, "OX_SCENE");
  assert.match(String(outside.error.message), /requestAnimationFrame/);
  assert.match(String(outside.error.message), /outside a frame/);
  // Caught by the scene: still exit code 1, under `compositions` and before the first frame of a render (no frame).
  const listed = run("", { list: true });
  assert.equal(listed.status, 1, listed.stderr);
  assert.match(String(listed.error?.message), /requestAnimationFrame outside a frame/);
  const caught = run("RafMetadataCaught");
  assert.equal(caught.status, 1, caught.stderr);
  assert.equal(caught.error?.code, "OX_SCENE");
  assert.match(String((caught.error as { line?: unknown }).line), /\(Scene, frame -, stage -, layer -\)/);
  const thrown = run("RafThrows");
  assert.equal(thrown.status, 1, thrown.stderr);
  assert.equal(thrown.error?.message, "raf boom");
});

// ---- Scenes without React ----

void test("seam: scene(ctx) gets frame, props, video and env; a pass that deferred nothing is clean; reseeded per pass", () => {
  const log = ok(run("SeamWait", { frames: { list: [3, 1] }, props: { label: "given" } }));
  const original = Math.random;
  const commitDraw = (frame: number): number => {
    installRandom();
    seedFrame("SeamWait", frame, "c");
    return Math.random();
  };
  let expected: unknown[];
  try {
    expected = [3, 1].flatMap((frame) => [1, 2].map((pass) => ({
      frame, pass, video: VIDEO, props: { label: "given" }, mode: "inspect", random: commitDraw(frame),
    })));
  } finally {
    Object.defineProperty(Math, "random", { value: original, writable: true, configurable: true, enumerable: false });
  }
  // Pass 1 deferred a promise; pass 2, asked again after it settled, deferred nothing: 2 passes per frame.
  assert.deepEqual(log, expected);
});

void test("three.js uuids made in two settling passes of a frame differ (crypto, not the reseeded Math.random)", () => {
  const log = ok(run("SeamUuid", { frames: { list: [2] } })) as { pass: number; texture: string; uuids: string[] }[];
  assert.deepEqual(log.map((l) => l.pass), [1, 2]);
  const all = log.flatMap((l) => [l.texture, ...l.uuids]);
  // three's format: lowercase, version 4, RFC 4122 variant
  for (const u of all) assert.match(u, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(all).size, all.length, `uuids repeat: ${JSON.stringify(log)}`);
});

void test("seam: a deferred promise that rejects fails the frame with its reason (exit code 1)", () => {
  const r = run("SeamReject");
  assert.equal(r.status, 1, r.stderr);
  assert.match(String(r.error?.message), /seam rejected at frame 0/);
});

void test("seam: a deferred promise that never settles, and a scene dirty in every pass, end at the readiness limit", () => {
  for (const id of ["SeamNever", "SeamDirty"]) {
    const r = run(id, { readyTimeout: 0.3 });
    assert.equal(r.status, 1, `${id}: ${r.stderr}`);
    assert.equal(r.error?.code, "OX_SCENE", id);
    assert.match(String(r.error.message), /frame 0 not ready: .*0\.3 s \(--ready-timeout\)/, id);
  }
});

void test("seam: the loop drains requestAnimationFrame for a scene without React; the scene reports the change by deferring", () => {
  const log = ok(run("SeamRaf"));
  // Per frame: the first pass sees the old value and queues a callback, which runs in that pass's drain; the next
  // pass sees the new value and defers nothing.
  assert.deepEqual(log, [0, 1].flatMap((frame) => [
    { frame, seen: frame - 1 }, { frame, raf: nowOf(frame) }, { frame, seen: frame },
  ]));
});

void test("seam: the loop's pre-draw shot check refuses a Shot nested in a Shot in a tree made without React", () => {
  const r = run("SeamShotNested");
  assert.equal(r.status, 1, r.stderr);
  assert.match(String(r.error?.message), /a <Shot> nested in a <Shot>/);
});

void test("seam: a Stage node made without React draws on its NullRenderer in run --gpu=none", () => {
  const log = ok(run("SeamStage", { dpr: 2 }));
  // Each frame: one draw with the stage's renderer (the same object), its buffer at size · dpr and the frame's time.
  assert.deepEqual(log, [0, 1, 2, 3, 4, 5].map((frame) => ({
    frame, timeMs: nowOf(frame), buffer: { width: 64, height: 36 }, nullRenderer: true, same: true, size: [32, 18], drawing: true,
  })));
});

void test("CompositionSpec.dispose: called once after the last frame, and once after a failure", () => {
  assert.deepEqual(ok(run("SeamDispose")), [{ frame: 0 }, { frame: 1 }, { frame: 2 }, { dispose: true }]);
  const failed = run("SeamDispose", { props: { fail: true } });
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(String(failed.error?.message), /SeamDispose fails at frame 1/);
  assert.deepEqual(failed.log, [{ frame: 0 }, { frame: 1 }, { dispose: true }]);
});

void test("the React register's dispose unmounts its roots: an effect-held setInterval does not keep the process alive", () => {
  // `run` waits for the process to exit; a timer left behind would hold it until the timeout.
  const exit = (props: object): number | null =>
    spawnSync(process.execPath, argsFor("Interval", { props }), { encoding: "utf8", env: childEnv(), timeout: 10_000 }).status;
  assert.equal(exit({ fail: false }), 0);
  // Also after a failed frame: exit code 1, not a hang (a timeout leaves the status null).
  assert.equal(exit({ fail: true }), 1);
});

void test("settling a React scene over a 300 ms suspension takes a few passes, not a busy loop", () => {
  const log = ok(run("SuspendCount"));
  assert.deepEqual(log.map((e) => e.frame), [0, 1]);
  for (const e of log) assert.ok((e.renders as number) <= 10, `frame ${String(e.frame)}: ${String(e.renders)} renders`);
});

void test("in a settled frame a component renders once, in 2D and inside a <Stage>; the frame still has two passes", () => {
  // Frame 0 waits for the <Stage>'s modules.
  const log = ok(run("RendersOnce"));
  assert.deepEqual(log.slice(1), [1, 2, 3, 4, 5].map((frame) => ({ frame, passes: 2, renders: [1, 1, 1] })));
});

/** The radii of the `Rect`s a frame of a `passCounted` scene draws. */
const radii = (e: Record<string, unknown>): number[] =>
  (e.drawn as { kind: string; radius: number }[]).filter((n) => n.kind === "Rect").map((n) => n.radius);

void test("state set in effects, layout effects, rAF callbacks and by a 3D object, and a suspension under the scene's own Suspense, also of what that state shows, are in their frame's picture; seek equals sequential", () => {
  for (const id of ["StateEffect", "StateLayout", "StateRaf", "StateStage", "OwnSuspense", "SuspenseEffect", "SuspenseRaf", "SuspenseKeyed"]) {
    assert.deepEqual(ok(run(id)).map(radii), [0, 1, 2, 3, 4, 5].map((frame) => [frame]), id);
    assert.deepEqual(ok(run(id, { frames: { list: [4] } })).map(radii), [[4]], id);
  }
  // Inside a <Stage>: the object as drawn.
  assert.deepEqual(ok(run("SuspenseStage")), [0, 1, 2, 3, 4, 5].map((frame) => ({ frame, x: frame })));
  assert.deepEqual(ok(run("SuspenseStage", { frames: { list: [4] } })), [{ frame: 4, x: 4 }]);
});

void test("a 2D useEffect reads the 3D objects of its frame: above the <Stage>, before it, of a new <Stage>, after state above it, of one that leaves; seek equals sequential", () => {
  for (const where of ["above", "before", "new", "state", "leaves"]) {
    const drawn = (frame: number): number[] => [where === "leaves" && frame % 2 === 1 ? 99 : frame];
    const picture = (frames?: { list: number[] }): number[][] =>
      ok(run("StageEffect", { props: { where }, ...(frames === undefined ? {} : { frames }) })).map(radii);
    assert.deepEqual(picture(), [0, 1, 2, 3, 4, 5].map(drawn), where);
    assert.deepEqual(picture({ list: [4] }), [drawn(4)], where);
  }
});

void test("Math.random in render: every draw of the drawn pass from its seed, whatever a sibling renders again for; seek equals sequential", () => {
  const original = Math.random;
  // The draws of the frame's last pass, in tree order; what is added to each is the scene's.
  const expected = (between: string, frame: number): number[] => {
    seedFrame("RandomBeside", frame, "c");
    const [a, b, c] = [Math.random(), Math.random(), Math.random()];
    switch (between) {
      case "effect": case "layout": case "suspends": return [a, b + frame, c];
      // Its state is the frame's first pass's second draw; it draws nothing in the last pass.
      case "mounts": return [a, b, b];
      default: return [a, b];
    }
  };
  try {
    installRandom();
    for (const between of ["effect", "layout", "suspends", "mounts", "sprite"]) {
      const picture = (frames?: { list: number[] }): number[][] =>
        ok(run("RandomBeside", { props: { between }, publicDir: library, ...(frames === undefined ? {} : { frames }) })).map(radii);
      assert.deepEqual(picture(), [0, 1, 2, 3, 4, 5].map((frame) => expected(between, frame)), between);
      assert.deepEqual(picture({ list: [4] }), [expected(between, 4)], between);
    }
  } finally {
    Object.defineProperty(Math, "random", { value: original, writable: true, configurable: true, enumerable: false });
  }
});

void test("settling over a 300 ms suspension beside a <Stage> takes a few passes, not a busy loop", () => {
  for (const e of ok(run("StageWaits"))) assert.ok((e.passes as number) <= 10, `frame ${String(e.frame)}: ${String(e.passes)} passes`);
});

void test("a <Stage> that waits for eight files asks for all of them before one arrives", () => {
  // Asked for one after another, a shot change would wait for each in turn.
  assert.deepEqual(ok(run("StageFiles")), [0, 1, 2].map((frame) => ({ frame, asked: 8 })));
  // Under the scene's own <Suspense> too, for files the frame waits for.
  assert.deepEqual(ok(run("StageFiles", { props: { own: true } })), [0, 1, 2].map((frame) => ({ frame, asked: 8 })));
});

void test("state inside a <Stage> set by a 2D useEffect is in its frame's picture; seek equals sequential", () => {
  assert.deepEqual(ok(run("StagePushed")), [0, 1, 2, 3, 4, 5].map((frame) => ({ frame, x: frame })));
  assert.deepEqual(ok(run("StagePushed", { frames: { list: [4] } })), [{ frame: 4, x: 4 }]);
});

/** Each frame of a scene that logs a mesh's `x` and what 2D draws, in sequence and for frame 4 alone. */
const pictures = (id: string, props: object = {}): { frame: number; x: unknown; drawn: number[]; passes: number }[][] =>
  [{}, { frames: { list: [4] } }].map((frames) => {
    const log = ok(run(id, { props, ...frames }));
    return log.filter((e) => "passes" in e).map((e) => ({
      frame: e.frame as number, x: log.find((d) => d.frame === e.frame && "x" in d)?.x, drawn: radii(e), passes: e.passes as number,
    }));
  });

void test("state inside a <Stage> set by a 2D effect of a later pass is in its frame's picture, also after three steps between 2D and 3D; the frame ends; seek equals sequential", () => {
  for (const [id, props] of [
    ...["effect", "raf", "several", "back", "ready", "random3d"].map((via) => ["StageLater", { via }] as const), ["StageChain", {}] as const,
  ]) {
    const [all = [], alone = []] = pictures(id, props);
    const told = `${id} ${JSON.stringify(props)}`;
    assert.deepEqual([...all, ...alone].map(({ frame, x, drawn }) => ({ frame, x, drawn })),
      [0, 1, 2, 3, 4, 5, 4].map((frame) => ({ frame, x: frame, drawn: [frame] })), told);
    for (const e of [...all, ...alone]) assert.ok(e.passes <= 8, `${told}, frame ${String(e.frame)}: ${String(e.passes)} passes`);
  }
});

void test("three effects that each set the state the next one reads, in 2D or inside a <Stage>, also from a requestAnimationFrame callback, end in their frame; seek equals sequential", () => {
  for (const three of [false, true]) for (const raf of [false, true]) {
    const [all = [], alone = []] = pictures("StateSteps", { three, raf });
    assert.deepEqual([...all, ...alone].map((e) => (three ? e.x : e.drawn[0])), [0, 1, 2, 3, 4, 5, 4], JSON.stringify({ three, raf }));
  }
});

void test("an effect that sets new state at every render: the frame is drawn after a bounded number of passes, with one warning a render; a long chain that ends has none", () => {
  const warning = /warning: frame (\d+): an effect sets new state at every render/g;
  const endless = run("StageLater", { props: { via: "endless" } });
  const log = ok(endless);
  assert.deepEqual(log.filter((e) => "x" in e).map((e) => e.x), [0, 1, 2, 3, 4, 5]);
  for (const e of log.filter((d) => "passes" in d)) assert.ok((e.passes as number) <= 210, `${String(e.passes)} passes`);
  assert.deepEqual([...endless.stderr.matchAll(warning)].map((m) => m[1]), ["0"]);
  const long = run("StateFits", { props: { steps: 60 } });
  assert.deepEqual(ok(long).map(radii), [[0], [1], [2], [3], [4], [5]]);
  assert.deepEqual([...long.stderr.matchAll(warning)], []);
});

const repeatsEntry = join(here, "scenes/driver/repeats.tsx");
void test("a scene that writes or reads the same file in every pass ends at the readiness limit, naming the file, though each one that ends is progress; one whose requests pile up ends before", () => {
  for (const [id, key] of [
    ["Used", "asset://used.bin"], ["Seam", "asset://seam.bin"], ["Random", "asset://random-"], ["State", "writeOutput state.txt"],
    ["Beside", "asset://beside.bin"], ["Piled", "asset://piled.bin"],
    ["RafWrites", "writeOutput log.txt"],
  ] as const) {
    const piles = id === "Piled" || id === "RafWrites";
    // The pile-up ends before V8 is out of memory, also in a small heap.
    const r = run(id, { entry: repeatsEntry, outDir: join(root, `repeats-${id}`), readyTimeout: piles ? 20 : 2 }, ["--max-old-space-size=1024"]);
    assert.equal(r.status, 1, `${id}: ${r.stderr}`);
    assert.equal(r.error?.code, "OX_SCENE", id);
    const message = String(r.error.message);
    assert.match(message, piles ? /^frame 0 not ready: .* \d{4} such requests are pending/
      : /^frame 0 not ready: nothing new it waited for settled for 2 s \(--ready-timeout\)/, id);
    assert.ok(message.includes(`its passes ask for ${key}`), `${id}: ${message}`);
    if (id === "Beside") assert.match(message, /pending loader keys: asset:\/\/never\.bin[,;]/);
  }
});

void test("a scene that ends is not failed: long chains of files, of one file and of toBlob, a write in a component body, a file read again and again beside a slow one or the scene's own promise, a burst of repeats", () => {
  const ends = (id: string): unknown => ok(run(id, { entry: repeatsEntry, outDir: join(root, `ends-${id}`) }));
  assert.deepEqual(ends("Chains"), [{ frame: 0, chains: 1100 }, { frame: 1, chains: 1100 }]);
  assert.deepEqual(ends("Steps"), [{ steps: 1100 }]);
  assert.deepEqual(ends("Overwrites"), [{ overwrites: 2500 }]);
  assert.deepEqual(ends("Blobs"), [{ blobs: 1100 }]);
  assert.deepEqual(ends("Polls"), [{ polls: 1101 }]);
  for (const id of ["Body", "Burst", "SeamOwn", "LostOwn", "PollsOwn"]) assert.deepEqual(ends(id), [], id);
});

void test("what waits for a promise under the scene's own <Suspense> is no unfinished work: few passes, no warning", () => {
  for (const where of ["2d", "hidden", "transition"]) {
    const r = run("NeverSettles", { props: { where } });
    const log = ok(r);
    assert.deepEqual(log.map((e) => radii(e)[0]), [0, 1, 2, 3, 4, 5], where);
    for (const e of log) assert.ok((e.passes as number) <= 6, `${where}, frame ${String(e.frame)}: ${String(e.passes)} passes`);
    assert.doesNotMatch(r.stderr, /warning:/, where);
  }
});

void test("Math.random in render below state that a callback sets again in every pass: the frame ends, without a warning", () => {
  const r = run("RandomRaf");
  for (const e of ok(r)) assert.ok((e.passes as number) <= 8, `frame ${String(e.frame)}: ${String(e.passes)} passes`);
  assert.doesNotMatch(r.stderr, /warning:/);
});

void test("a steady frame that draws Math.random beside a <Stage> has two passes", () => {
  // Frame 0 waits for the <Stage>'s modules.
  assert.deepEqual(ok(run("RandomSteady")).slice(1).map((e) => e.passes), [2, 2, 2, 2, 2]);
});

void test("Math.random beside state set inside a <Stage> in a later pass: every draw from the pass's seed, and the frame ends", () => {
  const original = Math.random;
  const draws = (frame: number): [number, number] => {
    seedFrame("StageLater", frame, "c");
    return [Math.random(), Math.random()];
  };
  try {
    installRandom();
    for (const e of pictures("StageLater", { via: "random" }).flat()) assert.deepEqual([e.x, e.drawn], [e.frame, [draws(e.frame)[0], e.frame]]);
    // The mesh draws again alone, for its state: still the second draw of a whole pass.
    for (const e of pictures("StageLater", { via: "alone" }).flat()) {
      const [first, second] = draws(e.frame);
      assert.deepEqual([e.x, e.drawn], [e.frame + second, [first, e.frame]]);
    }
  } finally {
    Object.defineProperty(Math, "random", { value: original, writable: true, configurable: true, enumerable: false });
  }
});

void test("random scenes of state, effects and <Stage>s: each frame is the one that more passes would give, also drawn alone", () => {
  const FRAMES = 4;
  // The last three draw `Math.random` and failed with simpler rules that passed the first hundred.
  const seeds = [...Array.from({ length: 100 }, (_, seed) => seed), 722, 7304, 9295];
  const scene = join(here, "scenes/driver/random.tsx");
  const all = seeds.flatMap((seed) => Array.from({ length: FRAMES }, (_, i) => seed * FRAMES + i));
  const draw = (frames: number[], forced = false): Map<number, unknown> =>
    new Map(ok(run("Random", { entry: scene, props: { forced }, frames: { list: frames } })).map((e) => [e.frame as number, e.drawn]));
  const drawn = draw(all), settled = draw(all, true);
  // The last frame of each scene as its only one.
  const alone = draw(all.filter((frame) => frame % FRAMES === FRAMES - 1));
  assert.equal(drawn.size, all.length);
  const differs = (other: Map<number, unknown>): number[] =>
    [...other].filter(([frame, e]) => JSON.stringify(e) !== JSON.stringify(drawn.get(frame))).map(([frame]) => frame);
  assert.deepEqual({ settled: differs(settled), alone: differs(alone) }, { settled: [], alone: [] }, "frames; a scene's seed is frame / 4");
});
