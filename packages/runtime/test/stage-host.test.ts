// The stage host on the GPU, on the engine test scenes of
// scenes/stage/ rendered by the `render()` driver into a `Still` session's PNGs (fixtures/render-scene.ts): the same
// pixels from a Stage node of the model and from R3F, Metal validation, seeks, stage state as data, reuse by
// `dirty()` and props and after a seek, the viewport and scissor and the renderer's state members per stage,
// the grade (on a reused frame, on a stage that draws nothing), `display-p3`, another stage's renderer used in a draw,
// three's `OrbitControls` on a stage's canvas, sub-frames, and the R3F stage's `dirty()`.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { fakeLauncher } from "./fixtures/launcher.ts";
import { readPng } from "./fixtures/stage-scenes.ts";

const darwin = { skip: process.platform !== "darwin" };
const here = dirname(fileURLToPath(import.meta.url));
const entry = join(here, "scenes/stage/index.tsx");
const fixture = join(here, "fixtures/render-scene.ts");
const repoNodeModules = realpathSync(join(here, "../../../node_modules"));
const root = realpathSync(mkdtempSync(join(tmpdir(), "ox-stage-host-")));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

// The launcher tree and a project with its own `react` and the runtime peers, as in driver.test.ts.
const launcher = fakeLauncher(join(root, "launcher"));
const project = join(root, "project");
mkdirSync(join(project, "node_modules/@react-three"), { recursive: true });
cpSync(join(repoNodeModules, "react"), join(project, "node_modules/react"), { recursive: true });
symlinkSync(join(repoNodeModules, "three"), join(project, "node_modules/three"));
symlinkSync(join(repoNodeModules, "@react-three/fiber"), join(project, "node_modules/@react-three/fiber"));

interface Result {
  status: number | null;
  error?: { code?: unknown; message?: unknown };
  log?: Record<string, unknown>[];
  ahead?: { read: number; taken: number };
  stderr: string;
}

let runs = 0;
/** One render of `id` into PNGs under a new directory; `out` names them (a `{frame}` pattern by default). */
const render = (id: string, extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}, transparent = false): Result & { dir: string } => {
  const dir = join(root, `run-${String(runs++)}`);
  mkdirSync(dir);
  const args = { projectDir: project, launcherDir: launcher, entry, id, ...extra, still: { path: join(dir, "f-{frame}.png"), transparent } };
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_ENV;
  const r = spawnSync(process.execPath, ["--enable-source-maps", fixture, JSON.stringify(args)], { encoding: "utf8", env: childEnv, timeout: 120_000 });
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  if (line === "") throw new Error(`no output (status ${String(r.status)}): ${r.stderr}`);
  return { ...(JSON.parse(line) as Omit<Result, "status" | "stderr">), status: r.status, stderr: r.stderr, dir };
};

const ok = <T extends Result>(r: T): T => {
  assert.equal(r.error, undefined, `${JSON.stringify(r.error)}\n${r.stderr}`);
  assert.equal(r.status, 0);
  return r;
};

const png = (dir: string, frame: number): ReturnType<typeof readPng> => readPng(join(dir, `f-${String(frame)}.png`));
const bytes = (dir: string, frame: number): Buffer => readFileSync(join(dir, `f-${String(frame)}.png`));

void test("a Stage node of the model and its R3F <Stage> counterpart give the same pixels, aces and none", darwin, () => {
  for (const toneMapping of ["aces", "none"]) {
    const l1 = ok(render("L1Quads", { props: { toneMapping }, frames: { list: [0, 1] } }));
    const r3f = ok(render("R3FQuads", { props: { toneMapping }, frames: { list: [0, 1] } }));
    for (const frame of [0, 1]) assert.ok(bytes(l1.dir, frame).equals(bytes(r3f.dir, frame)), `${toneMapping}, frame ${String(frame)}`);
    // Not an empty picture: the red quad's centre (x = -1 of [-2, 2] → px 16) is red-dominant, the background black.
    const [r, g, b] = png(l1.dir, 0).px(16, 16);
    assert.ok((r ?? 0) > 150 && (g ?? 0) < 60 && (b ?? 0) < 60, `${toneMapping}: ${String([r, g, b])}`);
    assert.deepEqual(png(l1.dir, 0).px(31, 2), [0, 0, 0, 255]);
  }
});

void test("a <Stage> in a scene that imports neither three nor three/webgpu loads its peers and draws", darwin, () => {
  const r = ok(render("NoThree", { entry: join(here, "scenes/stage/no-three.tsx") }));
  for (const frame of [0, 1]) {
    const [red, g, b] = png(r.dir, frame).px(16, 16);
    assert.ok((red ?? 0) > 150 && (g ?? 0) < 60 && (b ?? 0) < 60, `frame ${String(frame)}: ${String([red, g, b])}`);
  }
});

void test("a scene that loads R3F lazily, both peers in parallel or a CommonJS package over them next to a <Stage> draws", darwin, () => {
  const lib = join(project, "node_modules/commonjs-lib");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "package.json"), '{ "name": "commonjs-lib", "main": "index.js" }');
  writeFileSync(join(lib, "index.js"), 'module.exports = { three: require("three"), fiber: require("@react-three/fiber") };');
  // A copy inside the project, from where the package resolves.
  const scene = join(project, "lazy");
  cpSync(join(here, "scenes/stage"), scene, { recursive: true });
  for (const id of ["LazyFiber", "ParallelPeers", "CommonJsLib"]) {
    const r = ok(render(id, { entry: join(scene, "lazy-peers.tsx") }));
    const [red, g, b] = png(r.dir, 0).px(16, 16);
    assert.ok((red ?? 0) > 150 && (g ?? 0) < 60 && (b ?? 0) < 60, `${id}: ${String([red, g, b])}`);
  }
});

void test("none next to aces as when alone, useStageBuffer per panel, unmounting a stage keeps the renderer", darwin, () => {
  const split = ok(render("Split", { dpr: 2, frames: { list: [0, 1, 2, 3] } }));
  const left = ok(render("SplitAlone", { dpr: 2, props: { side: "left" }, frames: { list: [0] } }));
  const right = ok(render("SplitAlone", { dpr: 2, props: { side: "right" }, frames: { list: [0] } }));
  const at = (dir: string, frame: number, x: number): number[] => png(dir, frame).px(x, 16);
  // `toneMapping: "none"`: the color itself (#cc6633); `aces` changes it.
  assert.deepEqual(at(left.dir, 0, 10), [204, 102, 51, 255]);
  const aces = at(right.dir, 0, 44);
  assert.notDeepEqual(aces, [204, 102, 51, 255]);
  for (const frame of [0, 1, 2, 3]) {
    assert.deepEqual(at(split.dir, frame, 44), aces, `right panel, frame ${String(frame)}`);
    assert.deepEqual(at(split.dir, frame, 10), frame === 1 ? [0, 0, 0, 255] : [204, 102, 51, 255], `left panel, frame ${String(frame)}`);
  }
  // Each panel's own buffer: size · dpr.
  const buffers = new Map((split.log ?? []).map((e) => [`${String(e.name)}@${String(e.frame)}`, e.buffer]));
  assert.deepEqual(buffers.get("left@0"), { width: 48, height: 64 });
  assert.deepEqual(buffers.get("right@0"), { width: 80, height: 64 });
  assert.deepEqual(buffers.get("left again@2"), { width: 48, height: 64 });
});

void test("seek: frame N after N−1, after N+5 and alone gives the same bytes", darwin, () => {
  const alone = ok(render("Spin", { frames: { list: [3] } }));
  const after1 = ok(render("Spin", { frames: { list: [2, 3] } }));
  const after5 = ok(render("Spin", { frames: { list: [8, 3] } }));
  assert.ok(bytes(alone.dir, 3).equals(bytes(after1.dir, 3)));
  assert.ok(bytes(alone.dir, 3).equals(bytes(after5.dir, 3)));
  assert.ok(!bytes(after1.dir, 2).equals(bytes(after1.dir, 3)), "the stage moves");
});

void test("seek: a stage whose dirty() is false draws again after a frame that is not the previous one", darwin, () => {
  const fresh = ok(render("L1Seek", { frames: { list: [1] } }));
  const sought = ok(render("L1Seek", { frames: { list: [3, 1] } }));
  const adjacent = ok(render("L1Seek", { frames: { list: [0, 1] } }));
  assert.deepEqual(sought.log, [{ draw: 3 }, { draw: 1 }]);
  assert.ok(bytes(fresh.dir, 1).equals(bytes(sought.dir, 1)));
  // The next frame reuses: frame 1 keeps frame 0's picture (red, not green).
  assert.deepEqual(adjacent.log, [{ draw: 0 }]);
  assert.deepEqual(png(adjacent.dir, 1).px(4, 4), [255, 0, 0, 255]);
  assert.deepEqual(png(fresh.dir, 1).px(4, 4), [0, 255, 0, 255]);
});

void test("each stage has its own renderer state members, a new stage the construction values", darwin, () => {
  const r = ok(render("L1State", { frames: { from: 0, to: 1 } }, {}, true));
  const initial = {
    clear: ["#000000", 0], outputColorSpace: "srgb", shadowMap: [false, 1], autoClear: true, toneMappingExposure: 1, clippingPlanes: 0,
  };
  const set = { clear: ["#ffffff", 1], outputColorSpace: "srgb-linear", shadowMap: [true, 3], autoClear: true, toneMappingExposure: 2, clippingPlanes: 1 };
  assert.deepEqual(r.log, [
    { key: "b", frame: 0, ...initial }, { key: "a", frame: 0, ...initial }, { key: "c", frame: 0, ...initial },
    { key: "b", frame: 1, ...initial }, { key: "a", frame: 1, ...set }, { key: "c", frame: 1, ...initial },
  ]);
  for (const frame of [0, 1]) {
    // `a` clears to white; `b` before it and `c` after it to their own transparent black.
    assert.deepEqual(png(r.dir, frame).px(4, 4), [255, 255, 255, 255], `a, frame ${String(frame)}`);
    assert.deepEqual(png(r.dir, frame).px(20, 4), [0, 0, 0, 0], `b, frame ${String(frame)}`);
    assert.deepEqual(png(r.dir, frame).px(36, 4), [0, 0, 0, 0], `c, frame ${String(frame)}`);
  }
});

void test("drawingBufferColorSpace = \"display-p3\" is OX_USAGE, not supported yet, naming the sRGB slot", darwin, () => {
  const r = render("L1P3", { frames: { list: [0] } });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.error?.code, "OX_USAGE");
  assert.match(String(r.error.message), /drawingBufferColorSpace = "display-p3" is not supported yet: .*sRGB/);
});

void test("grade → GradeParams: saturate 0 is gray; a liftColor's alpha scales the lift; bad values are code 1", darwin, () => {
  const gray = ok(render("Graded", { frames: { list: [0] } }));
  const [r, g, b] = png(gray.dir, 0).px(32, 16);
  assert.ok(r === g && g === b && (r ?? 0) > 0, String([r, g, b]));
  const lifted = ok(render("Graded", { props: { grade: { lift: 1, liftColor: "rgb(0, 0, 255)" } }, frames: { list: [0] } }));
  assert.deepEqual(png(lifted.dir, 0).px(32, 16), [204, 102, 255, 255]);
  for (const grade of [{ liftColor: "nope" }, { saturate: "1" }, { vignette: 2 }]) {
    const bad = render("Graded", { props: { grade }, frames: { list: [0] } });
    assert.equal(bad.status, 1, `${JSON.stringify(grade)}: ${bad.stderr}`);
    assert.equal(bad.error?.code, "OX_SCENE", JSON.stringify(grade));
  }
});

void test("the grade on a stage that draws nothing: the lift covers transparent pixels too; liftColor alpha a = lift · a", darwin, () => {
  const solid = ok(render("L1Lift", { frames: { list: [0] } }, {}, true));
  // Premultiplied (0.5, 0, 0, 0.5): the PNG's straight color is red at alpha 128.
  assert.deepEqual(png(solid.dir, 0).px(8, 8), [255, 0, 0, 128]);
  assert.deepEqual(png(solid.dir, 0).px(24, 8), [0, 0, 0, 0]);
  const half = ok(render("L1Lift", { props: { grade: { lift: 1, liftColor: "rgba(255, 0, 0, 0.5)" } }, frames: { list: [0] } }, {}, true));
  assert.ok(bytes(solid.dir, 0).equals(bytes(half.dir, 0)));
});

void test("reuse: a new grade on a stage that is not dirty needs no draw, each frame shows its own grade", darwin, () => {
  const r = ok(render("L1GradedReuse", { frames: { from: 0, to: 2 } }));
  assert.deepEqual(r.log, [{ draw: 0 }]);
  assert.deepEqual(png(r.dir, 0).px(8, 8), [204, 102, 51, 255]);
  const [g0, g1, g2] = png(r.dir, 1).px(8, 8);
  assert.ok(g0 === g1 && g1 === g2 && (g0 ?? 0) > 0, String([g0, g1, g2]));
  assert.deepEqual(png(r.dir, 2).px(8, 8), [204, 102, 255, 255]);
});

void test("reuse: a Stage node of the model is drawn when dirty or its props change, its previous frame kept otherwise; a key that left draws anew", darwin, () => {
  const r = ok(render("L1Reuse", { frames: { from: 0, to: 7 } }));
  assert.deepEqual((r.log ?? []).map((e) => e.draw), [0, 2, 4, 6]);
  const color = (frame: number): number[] => png(r.dir, frame).px(4, 8);
  const RED = [255, 0, 0, 255];
  const GREEN = [0, 255, 0, 255];
  const BLUE = [0, 0, 255, 255];
  const YELLOW = [255, 255, 0, 255];
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(color), [RED, RED, GREEN, GREEN, BLUE, [0, 0, 0, 255], YELLOW, YELLOW]);
  // Frame 4 drew at 40 × 16: the stage covers x = 36.
  assert.deepEqual(png(r.dir, 4).px(36, 8), BLUE);
  assert.deepEqual(png(r.dir, 3).px(36, 8), [0, 0, 0, 255]);
});

void test("each stage keeps its own viewport and scissor; a new size sets both to the whole stage", darwin, () => {
  const r = ok(render("L1Viewport", { frames: { from: 0, to: 2 } }));
  const full = (w: number, h: number): unknown => ({ viewport: [0, 0, w, h], scissor: [0, 0, w, h], scissorTest: false });
  const set = { viewport: [1, 2, 3, 4], scissor: [2, 3, 4, 5], scissorTest: true };
  assert.deepEqual(r.log, [
    { key: "a", frame: 0, ...(full(32, 16) as object) }, { key: "b", frame: 0, ...(full(16, 16) as object) },
    { key: "a", frame: 1, ...set }, { key: "b", frame: 1, ...(full(16, 16) as object) },
    // A new size: the whole stage, the scissor test as it was.
    { key: "a", frame: 2, viewport: [0, 0, 40, 20], scissor: [0, 0, 40, 20], scissorTest: true }, { key: "b", frame: 2, ...(full(16, 16) as object) },
  ]);
});

void test("render() outside the stage's draw is OX_USAGE; any use of another stage's renderer in a draw too", darwin, () => {
  const commit = render("L1Outside", { props: { when: "commit" }, frames: { from: 0, to: 1 } });
  assert.equal(commit.status, 2, commit.stderr);
  assert.equal(commit.error?.code, "OX_USAGE");
  assert.match(String(commit.error.message), /renderer\.render\(\) of Stage kept outside its draw/);
  for (const when of ["other", "member"]) {
    const r = render("L1Outside", { props: { when }, frames: { from: 0, to: 1 } });
    assert.equal(r.status, 2, `${when}: ${r.stderr}`);
    assert.equal(r.error?.code, "OX_USAGE", when);
    assert.match(String(r.error.message), /the renderer of Stage first used in the draw of Stage second/, when);
    assert.deepEqual(r.log, [], when);
  }
});

void test("three's OrbitControls on a stage's canvas: made, updated and disposed; GL deletes at the run's end", darwin, () => {
  const r = ok(render("Controls", { frames: { from: 0, to: 1 } }));
  assert.deepEqual(r.log, [{ controls: "made", root: true }, { controls: "disposed" }, { target: "disposed" }]);
  // The stage's R3F root unmounts with the run before the session finishes: its GL deletes reach a live context.
  assert.doesNotMatch(r.stderr, /not allowed in state/);
});

void test("sub-frames: a Stage node of the model is drawn once per sample at frame − offset(i) where renderEnv().subFrames is on, once where off", darwin, () => {
  assert.deepEqual(ok(render("L1SubFrames", { frames: { list: [2] } })).log, [{ frame: 2, sample: null }]);
  const on = ok(render("L1SubFrames", { subFrames: true, frames: { list: [2] } }));
  // offset(i) = shutter · (n − 1 − i) / n: the shutter (frame − shutter, frame] in n parts, each sampled at its end.
  assert.deepEqual(on.log, [0, 1, 2, 3].map((i) => ({ frame: 2 - (0.5 * (3 - i)) / 4, sample: { i, n: 4 } })));
  assert.deepEqual(ok(render("L1SubFrames", { subFrames: true, props: { samples: 1, shutter: 3 }, frames: { list: [2] } })).log,
    [{ frame: 2, sample: { i: 0, n: 1 } }]);
  for (const props of [{ samples: 0, shutter: 0.5 }, { samples: 1.5, shutter: 0.5 }, { samples: 4, shutter: -1 }, { samples: 4, shutter: Infinity }]) {
    const bad = render("L1SubFrames", { subFrames: true, props, frames: { list: [2] } });
    assert.equal(bad.status, 1, `${JSON.stringify(props)}: ${bad.stderr}`);
    assert.equal(bad.error?.code, "OX_SCENE", JSON.stringify(props));
    assert.match(String(bad.error.message), /Stage sub: subFrames/);
  }
  // Checked where sub-frames are off too.
  const off = render("L1SubFrames", { props: { samples: 0, shutter: 0.5 }, frames: { list: [2] } });
  assert.equal(off.status, 1, off.stderr);
  assert.equal(off.error?.code, "OX_SCENE");
});

void test("useSubFrames under a subtree mounted only at the last sample: the sampling holds, only that sample's onSample is called", darwin, () => {
  const r = ok(render("SampledFrom", { subFrames: true, frames: { list: [1] } }));
  assert.deepEqual(r.log, [{ sample: 3, n: 4, frame: 0 }]);
});

void test("propsOnly with sub-frames: a sampled stage draws every frame, so frame 4 after 0–3 equals frame 4 alone", darwin, () => {
  const sequential = ok(render("SteppedBlur", { subFrames: true, frames: { from: 0, to: 4 } }));
  const alone = ok(render("SteppedBlur", { subFrames: true, frames: { list: [4] } }));
  assert.ok(!bytes(sequential.dir, 3).equals(bytes(sequential.dir, 4)), "frame 3 blurs two steps, frame 4 one");
  assert.ok(bytes(sequential.dir, 4).equals(bytes(alone.dir, 4)));
});

void test("seek with propsOnly: a stage whose tree is the same at both frames draws again after a jump", darwin, () => {
  // The quad follows R3F's clock (useFrame), which propsOnly does not see: only the seek redraws frame 3 after 8.
  const sought = ok(render("ClockFrozen", { props: { propsOnly: true }, frames: { list: [8, 3] } }));
  const alone = ok(render("ClockFrozen", { props: { propsOnly: true }, frames: { list: [3] } }));
  assert.ok(!bytes(sought.dir, 8).equals(bytes(alone.dir, 3)));
  assert.ok(bytes(sought.dir, 3).equals(bytes(alone.dir, 3)));
});

void test("R3F's clock is the time of the frame the stage's tree sees: a frame under <AtFrame> equals that frame drawn alone", darwin, () => {
  const sequential = ok(render("ClockFrozen", { frames: { list: [2, 3] } }));
  const alone = ok(render("ClockFrozen", { frames: { list: [3] } }));
  assert.ok(bytes(sequential.dir, 3).equals(bytes(sequential.dir, 2)));
  assert.ok(bytes(alone.dir, 3).equals(bytes(sequential.dir, 3)));
});

void test("useSubFrames({ samples: 6 }) commits the stage 6 times at frame − offset(i), each followed by onSample, in one stage frame", darwin, () => {
  const r = ok(render("Blur", { subFrames: true, frames: { list: [1] } }));
  const log = r.log ?? [];
  // After settling's commits at frame 1: six sample commits, each followed by its onSample.
  const first = log.findIndex((e) => "sample" in e);
  const tail = log.slice(first - 1);
  const expected = [0, 1, 2, 3, 4, 5].flatMap((i) => [{ commit: 1 - (0.5 * (5 - i)) / 6 }, { sample: i, n: 6 }]);
  assert.deepEqual(tail, expected);
  assert.ok(log.slice(0, first - 1).every((e) => e.commit === 1), JSON.stringify(log));
  // One picture averaging the samples: the quad's left edge at px 26.7, 29.3, 32, 34.7, 37.3, 40 (16 px per unit,
  // 32 px per frame); a pixel between two edges is covered by k of the 6 samples: k/6 white.
  const at = (x: number): number => png(r.dir, 1).px(x, 16)[0] ?? -1;
  const coverage = [[25, 0], [28, 1], [30, 2], [33, 3], [35, 4], [38, 5], [41, 6]];
  for (const [x = 0, k = 0] of coverage) assert.ok(Math.abs(at(x) - (255 * k) / 6) <= 1, `px ${String(x)}: ${String(at(x))}, ${String(k)}/6`);
  // Without sub-frames: the frame alone, a hard edge at px 40, no onSample.
  const off = ok(render("Blur", { frames: { list: [1] } }));
  assert.ok(!(off.log ?? []).some((e) => "sample" in e));
  assert.deepEqual([25, 30, 38, 41].map((x) => png(off.dir, 1).px(x, 16)[0]), [0, 0, 0, 255]);
});

void test("useSubFrames: a sample commit that suspends is OX_SCENE; two samplings in one stage and the hook outside a stage are OX_USAGE", darwin, () => {
  const cases = [
    ["suspend", 1, /sample 0 of 2 \(frame 0\.75\) is not ready/],
    ["two", 2, /two useSubFrames with different sampling/],
    ["outside", 2, /useSubFrames\(\) outside a <Stage>/],
  ] as const;
  for (const [mode, status, message] of cases) {
    const r = render("BlurBad", { subFrames: true, props: { mode }, frames: { list: [1] } });
    assert.equal(r.status, status, `${mode}: ${r.stderr}`);
    assert.match(String(r.error?.message), message, mode);
  }
});

void test("propsOnly: by default an R3F stage draws every frame, a change made only in useFrame included", darwin, () => {
  const r = ok(render("Imperative", { frames: { from: 0, to: 3 } }));
  for (const frame of [1, 2, 3]) assert.ok(!bytes(r.dir, frame).equals(bytes(r.dir, frame - 1)), `frame ${String(frame)}`);
  const frozen = ok(render("Frozen", { frames: { from: 0, to: 9 } }));
  assert.deepEqual((frozen.log ?? []).map((e) => e.draw), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.doesNotMatch(frozen.stderr, /propsOnly/);
});

void test("propsOnly: an R3F stage redraws when its tree, camera or shadows change and keeps its frame otherwise; useFrame warns once", darwin, () => {
  const r = ok(render("Frozen", { props: { propsOnly: true }, frames: { from: 0, to: 9 } }));
  assert.deepEqual((r.log ?? []).map((e) => e.draw), [0, 2, 3, 4, 6, 7, 8, 9]);
  assert.ok(bytes(r.dir, 1).equals(bytes(r.dir, 0)));
  assert.ok(bytes(r.dir, 5).equals(bytes(r.dir, 4)));
  // Frame 3 sees frame 2, drawn again for the new color.
  assert.deepEqual(png(r.dir, 2).px(16, 16), [255, 0, 0, 255]);
  assert.deepEqual(png(r.dir, 3).px(16, 16), [0, 255, 0, 255]);
  // Its `useFrame` subscriber (`Draws`): one warning for the stage.
  const warnings = r.stderr.split("\n").filter((l) => /^oxtrope: warning: <Stage propsOnly> .*useFrame/.test(l));
  assert.equal(warnings.length, 1, r.stderr);
});

void test("propsOnly: frame-driven props redraw exactly where they change; seek gives the same bytes; invalidate() redraws", darwin, () => {
  const stepped = ok(render("Stepped", { frames: { from: 0, to: 9 } }));
  assert.deepEqual((stepped.log ?? []).map((e) => e.draw), [0, 3, 6, 9]);
  assert.doesNotMatch(stepped.stderr, /warning/);
  for (const [list, frame] of [[[4], 4], [[7, 4], 4], [[8], 8]] as const) {
    const sought = ok(render("Stepped", { frames: { list } }));
    assert.ok(bytes(sought.dir, frame).equals(bytes(stepped.dir, frame)), JSON.stringify(list));
  }
  const inv = ok(render("Invalidated", { frames: { from: 0, to: 3 } }));
  assert.deepEqual((inv.log ?? []).map((e) => e.draw), [0, 2]);
  assert.deepEqual(png(inv.dir, 1).px(32, 16), [255, 0, 0, 255]);
  assert.deepEqual(png(inv.dir, 3).px(32, 16), [0, 255, 0, 255]);
  const bad = render("BadPropsOnly", { frames: { list: [0] } });
  assert.equal(bad.status, 1, bad.stderr);
  assert.equal(bad.error?.code, "OX_SCENE");
  assert.match(String(bad.error.message), /propsOnly/);
});

void test("--log=verbose: one line for many canvases never uploaded or read; one used in a later frame is not counted, whatever uses it; none at info", darwin, () => {
  const lines = (props: { unused: number; later: number }, verbose = true): string[] => {
    const r = ok(render("Unused", { entry: join(here, "scenes/stage/unused.tsx"), props, verbose }));
    return r.stderr.split("\n").filter((l) => l.includes("never uploaded or read"));
  };
  // Frame 0 makes seven more, one for each use, which frame 2 uses: read, encoded twice, drawn, a pattern, a <Sprite>, a texture.
  const [line, ...more] = lines({ unused: 500, later: 0 });
  assert.match(String(line), /^oxtrope: warning: frame 0: 500 of the 507 canvases made in it were never uploaded or read in this run: keep/);
  assert.deepEqual(more, []);
  assert.deepEqual(lines({ unused: 499, later: 0 }), []);
  assert.deepEqual(lines({ unused: 500, later: 0 }, false), []);
  const both = lines({ unused: 500, later: 600 });
  assert.equal(both.length, 1);
  assert.match(String(both[0]), /frame 1: 600 of the 600 canvases .* in this run, nor 500 or more in each of 1 other frame: keep/);
});

void test("canvases read ahead: the same bytes as read at the upload, by a Stage node of the model and by R3F; a canvas drawn again in the draw is not taken; as many passes", darwin, () => {
  const frames = { list: [0, 1] };
  const upload = ok(render("L1Pictures", { props: { ahead: false }, frames }));
  assert.deepEqual(upload.ahead, { read: 0, taken: 0 });
  assert.deepEqual(upload.log, [{ pass: 0 }, { pass: 0 }, { pass: 1 }]);
  const ahead = ok(render("L1Pictures", { props: { ahead: true }, frames }));
  assert.deepEqual(ahead.ahead, { read: 6, taken: 5 });
  assert.deepEqual(ahead.log, upload.log);
  // The canvases out of the camera's view and hidden are not read.
  const r3f = ok(render("R3FPictures", { frames }));
  assert.deepEqual(r3f.ahead, { read: 6, taken: 5 });
  for (const frame of [0, 1])
    for (const r of [ahead, r3f]) assert.ok(bytes(r.dir, frame).equals(bytes(upload.dir, frame)), `frame ${String(frame)}`);
  // The last picture's middle (x = 1.5 of [-2, 2] → px 56) is what the draw drew over it.
  assert.deepEqual(png(ahead.dir, 0).px(56, 16), [0, 255, 0, 255]);
});

void test("canvases read ahead: the wait does not count towards --ready-timeout; canvases new in every frame are read ahead in each, those new in every pass once in a run", darwin, () => {
  // The wait takes about 0.8 s, the work before it about 2 ms: a loaded machine stays under the limit, the wait does not.
  const slow = ok(render("L1Slow", { readyTimeout: 0.4, frames: { list: [0] } }));
  assert.deepEqual(slow.ahead, { read: 4, taken: 0 });
  assert.equal(slow.log?.length, 3);
  const unkept = (random: boolean): unknown => ok(render("R3FUnkept", { props: { random }, frames: { from: 0, to: 3 } })).ahead;
  assert.deepEqual(unkept(false), { read: 24, taken: 24 });
  assert.deepEqual(unkept(true), { read: 6, taken: 0 });
});

void test("the stage scenes under Metal API and shader validation and OXTROPE_DEBUG=1, 0 messages", darwin, () => {
  const env = { MTL_DEBUG_LAYER: "1", MTL_SHADER_VALIDATION: "1", MTL_SHADER_VALIDATION_REPORT_TO_STDERR: "1", OXTROPE_DEBUG: "1" };
  for (const [id, extra] of [["R3FQuads", {}], ["Split", { dpr: 2 }], ["L1Reuse", {}]] as const) {
    const r = ok(render(id, { ...extra, frames: { from: 0, to: 3 } }, env));
    const lines = r.stderr.split("\n").filter((l) => l !== "");
    assert.equal(lines.filter((l) => / Metal (API|GPU) Validation Enabled$/.test(l)).length, 2, r.stderr);
    assert.deepEqual(lines.filter((l) => !/ Metal (API|GPU) Validation Enabled$/.test(l)), [], id);
  }
});
