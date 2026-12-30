// `oxtrope still` on the engine test scene `scenes/still/`: `SolidRect`, `Rgba` (SVG) and `Sprite` layers (a canvas
// Sprite included), a `Group` clip and `Video` through the Metal compositor into PNGs, without ANGLE; seeks, golden
// images, runs under Metal validation, and missing files. Runs the built `dist/oxtrope.js`.
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { bin, GOLDEN_SCENES, goldenDir, goldenSetDir, renderGoldens, SCALES, scenesDir } from "./goldens.ts";
import { encodePng } from "../../runtime/test/chrome2d/png.ts";
import { ASSET_URL_VECTORS } from "../../runtime/test/fixtures/asset-url-vectors.ts";
import { DATA_URL_IMAGES, TESTDATA } from "../../2d/test/data/data-url-images.ts";
import { GRADIENT_CELL, GRADIENT_CELLS, type GradientFill } from "./scenes/still/gradients.ts";
import { SWEEP_CELL, SWEEP_GLYPHS, type Spread, type SweepGlyph } from "./scenes/still/sweep.ts";
import { COLOR_CELL, COLOR_GLYPHS, COMPOSITE_CASES, COMPOSITE_CELL, COMPOSITE_ORIGIN } from "./scenes/still/colors.ts";
import { MARK_H, RUNS_TEXTS } from "./scenes/still/textruns.ts";
import {
  AXES_EXPECTED, AXES_MARK_H, AXES_ROW, AXES_SIZE, AXES_TEXTS, AXES_W, PATHS_CELL, PATHS_GAP, PATHS_ORIGIN, PATHS_TEXTS,
} from "./scenes/still/textpaths.ts";
import { THIN_CASES, THIN_CELL, THIN_GRADIENT, THIN_GROUP_CELL, THIN_OFFSETS } from "./scenes/still/thin.ts";
import { SLIDE_XS } from "./scenes/still/slide.ts";
import { PERSPECTIVE_BEHIND, PERSPECTIVE_GROUP, PERSPECTIVE_TILT } from "./scenes/still/perspective.ts";

const darwin = { skip: process.platform !== "darwin" };
const scene = join(scenesDir, "still");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-still-")));
// The caches of the user go here, not to the real home.
process.env.HOME = tmp;
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

const still = (args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): Result => {
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_ENV;
  const r = spawnSync(process.execPath, [bin, "still", "index.tsx", ...args], { cwd: scene, encoding: "utf8", env, timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

const ok = (r: Result): Result => {
  assert.equal(r.status, 0, r.stderr);
  return r;
};

/** The scene's `FRAME` log lines (stderr): the frames in drawing order and the process that drew them. */
const drawn = (r: Result): { frame: number; pid: number }[] =>
  r.stderr.split("\n").filter((l) => l.startsWith("FRAME ")).map((l) => JSON.parse(l.slice(6)) as { frame: number; pid: number });

let dirs = 0;
const outDir = (): string => join(tmp, String(dirs++));

void test("still --frame=a,b,c: one process, the frames in the given order, {frame} names each PNG", darwin, () => {
  const dir = outDir();
  const r = ok(still(["Layers", join(dir, "f-{frame:03}.png"), "--frame=3,0,7"]));
  const frames = drawn(r);
  assert.deepEqual(frames.map((f) => f.frame), [3, 0, 7]);
  // One process: the launcher's child drew every frame.
  assert.equal(new Set(frames.map((f) => f.pid)).size, 1);
  assert.deepEqual(readdirSync(dir).sort(), ["f-000.png", "f-003.png", "f-007.png"]);
  // Without a selection: frame 0 into the one file.
  const one = join(dir, "one.png");
  assert.deepEqual(drawn(ok(still(["Layers", one]))).map((f) => f.frame), [0]);
  assert.deepEqual(readFileSync(one), readFileSync(join(dir, "f-000.png")));
});

void test("still refuses several frames into a path without {frame} before rendering (code 2)", darwin, () => {
  const dir = outDir();
  const r = still(["Layers", join(dir, "one.png"), "--frames=0-2"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^oxtrope: 2 3 frames into .*one\.png, which has no \{frame\}/m);
  assert.deepEqual(drawn(r), []);
  // No PNG: `configure` may have made the directory, the refusal came before the first frame.
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
});

void test("Seek: frame N after N-1, after N+5 and in a fresh process gives the same bytes", darwin, () => {
  const fresh = outDir();
  ok(still(["Layers", join(fresh, "{frame}.png"), "--frame=2"]));
  const expected = readFileSync(join(fresh, "2.png"));
  for (const before of [1, 7]) {
    const dir = outDir();
    ok(still(["Layers", join(dir, "{frame}.png"), `--frame=${String(before)},2`]));
    assert.ok(readFileSync(join(dir, "2.png")).equals(expected), `frame 2 after ${String(before)}`);
    // The frames differ, so a frame drawn with the state of the one before would show.
    assert.ok(!readFileSync(join(dir, `${String(before)}.png`)).equals(expected));
  }
});

void test("a scene without React (scene(ctx) → the 2D model) gives the PNG bytes of its React counterpart", darwin, () => {
  // Two Shots, Group (transform, opacity, clip), Rect, Sprite (file with fit and uv, canvas), Text and Svg, on every
  // frame of both compositions, rendered in order.
  const l1 = outDir();
  const react = outDir();
  ok(still(["SeamL1", join(l1, "{frame}.png"), "--frames=0-7"]));
  ok(still(["SeamReact", join(react, "{frame}.png"), "--frames=0-7"]));
  const frames = readdirSync(l1).sort();
  assert.deepEqual(frames, [0, 1, 2, 3, 4, 5, 6, 7].map((f) => `${String(f)}.png`));
  assert.deepEqual(readdirSync(react).sort(), frames);
  for (const f of frames) assert.ok(readFileSync(join(l1, f)).equals(readFileSync(join(react, f))), `SeamL1 vs SeamReact ${f}`);
  // The frames differ, so equal bytes are not a blank scene.
  assert.equal(new Set(frames.map((f) => readFileSync(join(l1, f)).toString("base64"))).size, frames.length);
  // Seek on the scene without React: frame 2 after frame 7, and frame 2 alone in a fresh process, give the bytes of the
  // sequential run.
  const expected = readFileSync(join(l1, "2.png"));
  const after = outDir();
  ok(still(["SeamL1", join(after, "{frame}.png"), "--frame=7,2"]));
  assert.ok(readFileSync(join(after, "2.png")).equals(expected), "SeamL1 frame 2 after 7");
  const fresh = outDir();
  ok(still(["SeamL1", join(fresh, "{frame}.png"), "--frame=2"]));
  assert.ok(readFileSync(join(fresh, "2.png")).equals(expected), "SeamL1 frame 2 in a fresh process");
});

void test("GPU validation: Metal API and shader validation report 0 messages", darwin, () => {
  const dir = outDir();
  // `OXTROPE_DEBUG=1` alone turns Metal's validation on in the child: the banners below show it.
  const r = ok(still(["Layers", join(dir, "{frame}.png"), "--frames=0-7"], { OXTROPE_DEBUG: "1" }));
  const lines = r.stderr.split("\n").filter((l) => l !== "" && !l.startsWith("FRAME "));
  // Metal's banners show that validation is on; every other line is a message.
  const banners = lines.filter((l) => / Metal (API|GPU) Validation Enabled$/.test(l));
  assert.equal(banners.length, 2, r.stderr);
  assert.deepEqual(lines.filter((l) => !banners.includes(l)), []);
  assert.equal(readdirSync(dir).length, 8);
});

void test("GPU validation: stages composed with 2D layers at every output scale report 0 messages", darwin, () => {
  // GPU validation of the stage scenes: the stage protocol and the kernel's Stage3D branch at each scale, with the
  // passes of --dump-layers.
  for (const id of ["StageComposed", "Composed2D"])
    for (const s of SCALES) {
      const dir = outDir();
      const r = ok(still([id, join(dir, "v.png"), ...s.flags, `--dump-layers=${join(dir, "dump")}`], { OXTROPE_DEBUG: "1" }));
      const lines = r.stderr.split("\n").filter((l) => l !== "");
      const banners = lines.filter((l) => / Metal (API|GPU) Validation Enabled$/.test(l));
      assert.equal(banners.length, 2, r.stderr);
      assert.deepEqual(lines.filter((l) => !banners.includes(l)), [], `${id} ${s.name}`);
    }
});

void test("--gl-trace: the stage's WebGL calls, one line each with the GL error after it", darwin, () => {
  const dir = outDir();
  const trace = join(dir, "gl.trace");
  ok(still(["StageComposed", join(dir, "v.png"), "--scale=0.5", "--dpr=1", `--gl-trace=${trace}`]));
  const lines = readFileSync(trace, "utf8").split("\n").filter((l) => l !== "");
  // three.js's startup queries and the stage's draws are there, as `name(args)[ = result][ ! 0xerror]`.
  assert.ok(lines.some((l) => l.startsWith("getExtension(\"EXT_color_buffer_float\")")), lines.slice(0, 20).join("\n"));
  assert.ok(lines.some((l) => /^draw(Arrays|Elements)/.test(l)), "a draw call");
  for (const l of lines) assert.match(l, /^\w+\(.*\)( = .*)?( ! 0x[0-9a-f]{4})?$/);
  // An empty value is a usage error, as for the other tools.
  assert.equal(still(["StageComposed", join(dir, "w.png"), "--gl-trace="]).status, 2);
});

void test("--dump-layers: per frame a PNG of every stage and 2D layer and packet.json", darwin, () => {
  const dir = outDir();
  const dump = join(dir, "dump");
  // A file of an earlier run in the frame's directory goes; one beside it stays (only the frame's directory is cleared).
  // The run left the mark its first picture comes after: it was stopped before `packet.json`.
  mkdirSync(join(dump, "0"), { recursive: true });
  writeFileSync(join(dump, "0", ".oxtrope-dump-layers"), "");
  writeFileSync(join(dump, "0", "layer-9.png"), "stale");
  writeFileSync(join(dump, "keep.txt"), "mine");
  ok(still(["StageComposed", join(dir, "{frame}.png"), "--frames=0", "--scale=0.5", "--dpr=1", `--dump-layers=${dump}`]));
  assert.deepEqual(readdirSync(dump).sort(), ["0", "keep.txt"]);
  assert.ok(!existsSync(join(dump, "0", "layer-9.png")), "the stale file of an earlier run is gone");
  const frame = join(dump, "0");
  const packet = JSON.parse(readFileSync(join(frame, "packet.json"), "utf8")) as {
    frame: number; width: number; height: number; shots: unknown[]; groups: unknown[];
    layers: { kind: string; path: string; dst_rect: number[]; file: string; stage?: { stage_id: number; seq: number; file: string } }[];
    stages: { stage_id: number; seq: number; width: number; height: number; file: string }[];
  };
  assert.deepEqual([packet.frame, packet.width, packet.height], [0, 24, 15]);
  // Background, blue, stage A, yellow, stage B, magenta: Solid, Solid, Stage3d, Solid, Stage3d, Svg.
  assert.deepEqual(packet.layers.map((l) => l.kind), ["Solid", "Solid", "Stage3d", "Solid", "Stage3d", "Svg"]);
  // dst_rect in output px: stage A's 16 × 16 box at (8, 9), halved.
  assert.deepEqual(packet.layers[2]?.dst_rect, [4, 4.5, 8, 8]);
  // Each layer alone at the output size, straight RGBA; each stage at its slot's active size (W·dpr), image rows down.
  for (const l of packet.layers) {
    const png = decodePng(readFileSync(join(frame, l.file)));
    assert.deepEqual([png.width, png.height], [24, 15], l.file);
  }
  assert.deepEqual(packet.stages.map((s) => [s.width, s.height]), [[16, 16], [22, 22]]);
  for (const st of packet.stages) {
    const png = decodePng(readFileSync(join(frame, st.file)));
    assert.deepEqual([png.width, png.height], [st.width, st.height], st.file);
    const px = (x: number, y: number): number[] => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
    // Red above, green below: the stage's own image, not flipped.
    assert.deepEqual([px(1, 1), px(1, png.height - 2)], [[255, 0, 0, 255], [0, 255, 0, 255]], st.file);
  }
  // Stage A's layer alone: red at its box's top, transparent outside it.
  const a = decodePng(readFileSync(join(frame, packet.layers[2].file)));
  const pxA = (x: number, y: number): number[] => [...a.data.subarray((y * 24 + x) * 4, (y * 24 + x) * 4 + 4)];
  assert.deepEqual([pxA(7, 6), pxA(20, 12)], [[255, 0, 0, 255], [0, 0, 0, 0]]);
});

void test("Golden images: the PNGs equal the goldens of this machine's key bitwise; a missing golden fails", darwin, () => {
  for (const [name, specs] of Object.entries(GOLDEN_SCENES)) {
    const golden = goldenDir(name);
    assert.ok(existsSync(golden), `no goldens at ${golden}: run \`npm run goldens -- ${name}\` locally and commit them`);
    const dir = outDir();
    renderGoldens(name, dir);
    for (const spec of specs) {
      const set = goldenSetDir(spec);
      const files = readdirSync(join(dir, set)).sort();
      assert.deepEqual(readdirSync(join(golden, set)).sort(), files, `${name}/${set}: the golden frames`);
      for (const f of files)
        assert.ok(readFileSync(join(dir, set, f)).equals(readFileSync(join(golden, set, f))), `${name}/${set}/${f} differs from its golden`);
    }
  }
});

void test("a missing image file is code 1 and the line names its full path", darwin, () => {
  const r = still(["MissingImage", join(outDir(), "m.png")]);
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.includes(`oxtrope: 1 scene: image file ${join(realpathSync(scene), "public/img/missing.png")}:`), r.stderr);
  assert.match(r.stderr, /, at Sprite\[0\] \(Scene, frame 0, stage -, layer 0\)/);
});

void test("the shared asset:// vector list gives fetch's file or code through Sprite src and SVG <image>", darwin, () => {
  const img = join(scene, "public/img");
  const locked = join(img, "locked.png");
  copyFileSync(join(img, "quad.png"), locked);
  chmodSync(locked, 0o000);
  const asRoot = process.getuid?.() === 0;
  try {
    for (const via of ["sprite", "svg"]) {
      const dir = outDir();
      const shot = (src: string, name: string): Result =>
        still(["AssetUrl", join(dir, name), `--props=${JSON.stringify({ src, via })}`]);
      ok(shot("asset://img/quad.png", "ref.png"));
      const ref = readFileSync(join(dir, "ref.png"));
      const got = ASSET_URL_VECTORS.map((v, i) => {
        const r = shot(v.url, `${String(i)}.png`);
        if (r.status !== 0) return r.status;
        return readFileSync(join(dir, `${String(i)}.png`)).equals(ref) ? "quad" : "other pixels";
      });
      assert.deepEqual(got, ASSET_URL_VECTORS.map((v) => (v.expect === 4 && asRoot ? "quad" : v.expect)), via);
    }
  } finally {
    rmSync(locked, { force: true });
  }
});

void test("the shared data: URL image list through SVG <image href> in a still: the file's pixels or the code with the layer path", darwin, () => {
  const img = join(scene, "public/img");
  const files = [...new Set(DATA_URL_IMAGES.flatMap((v) => (v.image === "ok" && v.file !== null ? [v.file] : [])))];
  for (const f of files) copyFileSync(join(TESTDATA, f), join(img, `data-${f}`));
  try {
    const dir = outDir();
    const shot = (src: string, name: string): Result =>
      still(["AssetUrl", join(dir, name), `--props=${JSON.stringify({ src, via: "svg" })}`]);
    const refs = new Map(files.map((f) => {
      ok(shot(`asset://img/data-${f}`, `ref-${f}.png`));
      return [f, readFileSync(join(dir, `ref-${f}.png`))];
    }));
    const got = DATA_URL_IMAGES.map((v, i) => {
      const r = shot(v.url, `${String(i)}.png`);
      // Natively a refused image names the SVG layer's path, as for a file.
      if (r.status !== 0) return /, at Svg\[0\] \(/.test(r.stderr) ? r.status : `no layer path: ${r.stderr}`;
      if (v.imageHref === "svg") return "svg";
      return readFileSync(join(dir, `${String(i)}.png`)).equals(refs.get(v.file ?? "") ?? Buffer.alloc(0)) ? "ok" : "other pixels";
    });
    assert.deepEqual(got, DATA_URL_IMAGES.map((v) => v.imageHref));
  } finally {
    for (const f of files) rmSync(join(img, `data-${f}`), { force: true });
  }
});

void test("SVG font warnings reach stderr once each, in layer order, with the element path (FrameLayer.path)", darwin, () => {
  const r = ok(still(["SvgFontWarning", join(outDir(), "{frame}.png"), "--frames=0-1"]));
  // Both SVG layers miss "BF No Such Family" and are rasterized in parallel: the line names the first layer.
  assert.deepEqual(r.stderr.split("\n").filter((l) => l.startsWith("oxtrope: warning:")), [
    'oxtrope: warning: font family "BF No Such Family" is neither registered nor installed (composition SvgFontWarning, at Group[0] > Group[0] > Svg[0] > text[0])',
    'oxtrope: warning: font family "BF Second Family" is neither registered nor installed (composition SvgFontWarning, at Group[0] > Group[2] > Svg[0] > text[1])',
  ]);
});

void test("output scaling: still --scale gives round(W·scale) × round(H·scale); a size under 1 px is code 2", darwin, () => {
  const dir = outDir();
  // Layers is 64 × 36.
  for (const [scale, size] of [["0.5", [32, 18]], ["1.5", [96, 54]], ["0.3", [19, 11]], ["2", [128, 72]]] as const) {
    ok(still(["Layers", join(dir, `${scale}.png`), `--scale=${scale}`, "--transparent"]));
    const png = decodePng(readFileSync(join(dir, `${scale}.png`)));
    assert.deepEqual([png.width, png.height], size, `--scale=${scale}`);
  }
  const r = still(["Layers", join(dir, "tiny.png"), "--scale=0.01"]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /^oxtrope: 2 usage: --scale=0\.01: the output 64x36 · 0\.01 = 1x0 px; each side must be ≥ 1 px and at most 16384 px/m);
  assert.deepEqual(drawn(r), []);
});

/** A directory of clips made by `ffmpeg` (generated test media), mapped to `clips/`. */
const clipDir = (() => {
  let dir: string | undefined;
  return (): string => {
    if (dir !== undefined) return dir;
    dir = join(tmp, "clips");
    mkdirSync(dir, { recursive: true });
    const ffmpeg = (out: string, args: readonly string[]): void => {
      const r = spawnSync("ffmpeg", ["-y", "-v", "error", "-nostdin", ...args, join(dir as string, out)], { encoding: "utf8" });
      assert.equal(r.status, 0, `ffmpeg on PATH: ${r.error?.message ?? r.stderr}`);
    };
    // 24 fps under a 30 fps composition, B-frames and a GOP of 12: a seek lands inside a GOP.
    // Each sample its own luma ramp and chroma.
    ffmpeg("clip.mp4", ["-f", "lavfi", "-i", "color=black:s=32x16:r=24:d=1,format=yuv420p,geq=lum='16+4*X+8*N':cb='128+4*N':cr='160-2*Y'",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "12", "-bf", "2"]);
    ffmpeg("clip.mkv", ["-f", "lavfi", "-i", "testsrc2=size=32x16:rate=24:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p"]);
    return dir;
  };
})();

const video = (out: string, args: readonly string[], props: object = {}): Result =>
  still(["VideoLayer", out, `--public-override=clips=${clipDir()}`, `--props=${JSON.stringify({ src: "clip.mp4", fit: "contain", ...props })}`,
    ...args]);

void test("seek: a <Video> frame after N-1, after N+5 and in a fresh process gives the bytes of sequential reading", darwin, () => {
  const seq = outDir();
  ok(video(join(seq, "{frame}.png"), ["--frames=0-11"]));
  const frames = readdirSync(seq).sort((a, b) => parseInt(a) - parseInt(b));
  assert.equal(frames.length, 12);
  // Every sample differs, so a frame drawn from another one shows; at 24 fps under 30 frames 0–11 show samples
  // 0,0,1,2,3,4,4,5,6,7,8,8.
  assert.equal(new Set(frames.map((f) => readFileSync(join(seq, f)).toString("base64"))).size, 9);
  const expected = (f: number): Buffer => readFileSync(join(seq, `${String(f)}.png`));
  for (const order of ["4,5", "10,5", "5", "11,0,7,3"]) {
    const dir = outDir();
    ok(video(join(dir, "{frame}.png"), [`--frame=${order}`]));
    for (const f of order.split(",").map(Number))
      assert.ok(readFileSync(join(dir, `${String(f)}.png`)).equals(expected(f)), `frame ${String(f)} of --frame=${order}`);
  }
});

void test("a missing clip is code 1 with its full path; a container AVAssetReader does not read is code 2", darwin, () => {
  const missing = video(join(outDir(), "m.png"), [], { src: "missing.mp4" });
  assert.equal(missing.status, 1, missing.stderr);
  assert.ok(missing.stderr.includes(join(clipDir(), "missing.mp4")), missing.stderr);
  assert.match(missing.stderr, /at Group\[0\] > Video\[0\]/);
  const mkv = video(join(outDir(), "k.png"), [], { src: "clip.mkv" });
  assert.equal(mkv.status, 2, mkv.stderr);
  assert.ok(mkv.stderr.includes(join(clipDir(), "clip.mkv")), mkv.stderr);
  // The `NoGpu` dry run checks the clip the same way instead of refusing `Video`.
  const dry = spawnSync(process.execPath, [bin, "run", "index.tsx", "VideoLayer", "--gpu=none", `--public-override=clips=${clipDir()}`,
    `--props=${JSON.stringify({ src: "clip.mkv", fit: "contain" })}`], { cwd: scene, encoding: "utf8", timeout: 60_000 });
  assert.equal(dry.status, 2, dry.stderr);
  const good = spawnSync(process.execPath, [bin, "run", "index.tsx", "VideoLayer", "--gpu=none", `--public-override=clips=${clipDir()}`],
    { cwd: scene, encoding: "utf8", timeout: 60_000 });
  assert.equal(good.status, 0, good.stderr);
});

void test("a scene past the V8 heap budget ends with code 5 naming the budget; its temp files and the report go", darwin, () => {
  const dir = outDir();
  mkdirSync(join(dir, ".oxtrope-tmp"), { recursive: true });
  // another writer's temporary file, its stem holding numbers: it stays
  const decoy = "x.4242.1.0.tmp.png";
  writeFileSync(join(dir, ".oxtrope-tmp", decoy), "");
  // the launcher's own temporary directory, where its report directory lives
  const launcherTmp = join(tmp, `launcher-tmp-${String(dirs)}`);
  mkdirSync(launcherTmp);
  const hooks = fileURLToPath(new URL("spawn-hooks.ts", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, OX_CHILD_HEAP_MIB: "64", OX_HOG_TMP: dir, TMPDIR: launcherTmp };
  delete env.NODE_ENV;
  const r = spawnSync(process.execPath, ["--import", hooks, bin, "still", "index.tsx", "HeapHog", join(dir, "h.png")], {
    cwd: scene, encoding: "utf8", env, timeout: 120_000,
  });
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /^oxtrope: 5 memory: the scene's JavaScript ran out of the V8 heap budget of \d+ MiB \(clamp\(0\.12·RAM, 2, 8 GB\)/m);
  assert.match(r.stderr, /--min-memory/);
  // no PNG; the child's temporary files gone, the other writer's kept; no report directory left
  assert.deepEqual(readdirSync(dir), [".oxtrope-tmp"]);
  assert.deepEqual(readdirSync(join(dir, ".oxtrope-tmp")), [decoy]);
  assert.deepEqual(readdirSync(launcherTmp).filter((n) => n.startsWith("oxtrope-report-")), []);
  assert.doesNotMatch(readdirSync(scene).join(" "), /report\./);
});

void test("oxtrope still draws a <Stage> through the GPU stages into its Stage3d layer", darwin, () => {
  const dir = outDir();
  ok(still(["StageLayer", join(dir, "s.png"), "--transparent"]));
  const rgba = decodePng(readFileSync(join(dir, "s.png")));
  const px = (x: number, y: number): number[] => [...rgba.data.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
  assert.deepEqual([px(0, 0), px(7, 7), px(8, 0), px(0, 8)], [[255, 0, 0, 255], [255, 0, 0, 255], [0, 0, 0, 0], [0, 0, 0, 0]]);
});

// ---- Output scaling and the `Stage` layer: Oxtrope's own expected composition ----

/** A CSS `matrix(a, b, c, d, e, f)`. */
type Mat = readonly [number, number, number, number, number, number];
const mul = (p: Mat, q: Mat): Mat => [
  p[0] * q[0] + p[2] * q[1], p[1] * q[0] + p[3] * q[1], p[0] * q[2] + p[2] * q[3], p[1] * q[2] + p[3] * q[3],
  p[0] * q[4] + p[2] * q[5] + p[4], p[1] * q[4] + p[3] * q[5] + p[5],
];
const inv = (m: Mat): Mat => {
  const det = m[0] * m[3] - m[1] * m[2];
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
};
const at = (x: number, y: number): Mat => [1, 0, 0, 1, x, y];
/** A `Group`'s matrix: at `x`, `y`, turned `rotate`° clockwise about its box centre. */
const groupAt = (x: number, y: number, w: number, h: number, rotate = 0): Mat => {
  const r = (rotate * Math.PI) / 180;
  const turn: Mat = [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0];
  return mul(mul(at(x + w / 2, y + h / 2), turn), at(-w / 2, -h / 2));
};

type Rgb = readonly [number, number, number];
/** A box `[0, 0, w, h]` with corner `radius` under `m` (box px → composition px; rigid in these scenes). */
interface Box2 { readonly m: Mat; readonly w: number; readonly h: number; readonly radius?: number }
/**
 * An opaque layer of the expected composition: its box, its clip stack and its color at a box position; `null` = not
 * modelled within `margin` (composition px) of that position (an inner edge, an isolated group).
 */
interface Expected extends Box2 {
  readonly name: string;
  readonly clips?: readonly Box2[];
  readonly color: (bx: number, by: number, margin: number) => Rgb | null;
}

/** The signed distance from a box's rounded rectangle at composition px `(x, y)`, negative inside. */
const distance = (b: Box2, x: number, y: number): number => {
  const k = inv(b.m);
  const bx = k[0] * x + k[2] * y + k[4];
  const by = k[1] * x + k[3] * y + k[5];
  const r = Math.min(b.radius ?? 0, b.w / 2, b.h / 2);
  const qx = Math.abs(bx - b.w / 2) - (b.w / 2 - r);
  const qy = Math.abs(by - b.h / 2) - (b.h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
};

const RED: Rgb = [255, 0, 0];
const GREEN: Rgb = [0, 255, 0];
const solid = (c: Rgb) => (): Rgb => c;
/** The scene's `halves` stage image: red above, green below its box's middle. */
const halvesOf = (h: number) => (_bx: number, by: number, mg: number): Rgb | null =>
  by < h / 2 - mg ? RED : by > h / 2 + mg ? GREEN : null;
/**
 * `img/strip.png` (red, green, blue, white) stretched over a `w`-wide box, sampled `nearest`: its inner edges are hard
 * (the texel under the pixel centre), so only a centre on an edge is left out.
 */
const stripOf = (w: number) => (bx: number): Rgb | null => {
  const t = (bx / w) * 4;
  const i = Math.floor(t);
  if (Math.abs(t - Math.round(t)) * (w / 4) <= 1e-3 && Math.round(t) > 0 && Math.round(t) < 4) return null;
  return ([RED, GREEN, [0, 0, 255], [255, 255, 255]] as const)[Math.min(Math.max(i, 0), 3)] ?? null;
};
const rgb = (hex: string): Rgb => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/**
 * The background `Rect` fills the frame: modelled past it, so the output's last column and row are checked too (a
 * layout that does not reach the output's edge shows there).
 */
const FRAME: Box2 = { m: at(-10, -10), w: 100, h: 100 };

/** The turned, clipping group of both compositions (index.tsx). */
const TURNED = groupAt(28, 6, 14, 14, 30);
const TURNED_CLIP: Box2 = { m: TURNED, w: 14, h: 14 };

/** The 48 × 30 compositions of index.tsx (`StageComposed`, `Composed2D`), back to front. */
const COMPOSED: Readonly<Record<string, readonly Expected[]>> = {
  StageComposed: [
    { name: "background", ...FRAME, color: solid(rgb("#202830")) },
    { name: "blue under stage A", m: at(1, 1), w: 16, h: 14, color: solid(rgb("#2050e0")) },
    { name: "stage A", m: at(8, 9), w: 16, h: 16, color: halvesOf(16) },
    { name: "yellow over stage A", m: at(16, 17), w: 10, h: 8, color: solid(rgb("#f0c020")) },
    { name: "stage B (turned, clipped)", m: mul(TURNED, at(-4, -4)), w: 22, h: 22, clips: [TURNED_CLIP], color: halvesOf(22) },
    { name: "magenta SVG over stage B", m: at(33, 18), w: 10, h: 8, radius: 2, color: solid(rgb("#e040e0")) },
  ],
  Composed2D: [
    { name: "background", ...FRAME, color: solid(rgb("#182028")) },
    { name: "green SVG", m: at(2, 2), w: 16, h: 10, radius: 3, color: solid(rgb("#40c060")) },
    { name: "sprite", m: at(20, 2), w: 8, h: 8, color: stripOf(8) },
    { name: "sprite (turned, clipped)", m: mul(TURNED, at(-4, -4)), w: 22, h: 22, clips: [TURNED_CLIP], color: stripOf(22) },
    { name: "yellow SVG (turned, clipped)", m: mul(TURNED, at(2, 7)), w: 10, h: 6, clips: [TURNED_CLIP], color: solid(rgb("#f0c020")) },
    { name: "opacity group", m: at(2, 16), w: 20, h: 12, color: () => null },
  ],
};

/**
 * The expected color of output px `(x, y)` at the scale factors `sx`, `sy` (output px per composition px): the topmost
 * layer whose box and clips hold the pixel centre more than 1 output px inside; `null` within 1 output px of an edge of
 * the topmost layer that may cover it (the edge's antialiasing and filtering) or where the layer is not modelled.
 */
const expectedAt = (layers: readonly Expected[], x: number, y: number, sx: number, sy: number): { name: string; color: Rgb } | null => {
  const px = (x + 0.5) / sx;
  const py = (y + 0.5) / sy;
  const mg = 1 / Math.min(sx, sy);
  for (let i = layers.length - 1; i >= 0; i--) {
    const l = layers[i];
    if (l === undefined) continue;
    const d = Math.max(distance(l, px, py), ...(l.clips ?? []).map((c) => distance(c, px, py)));
    if (d > mg) continue;
    if (d > -mg) return null;
    const k = inv(l.m);
    const color = l.color(k[0] * px + k[2] * py + k[4], k[1] * px + k[3] * py + k[5], mg);
    return color === null ? null : { name: l.name, color };
  }
  return null;
};

for (const id of Object.keys(COMPOSED)) {
  void test(`${id} at --scale 1, 4/3 (--dpr=2) and 0.5 (--dpr=1), at 48 × 30 and 47 × 29, is Oxtrope's expected composition`, darwin, () => {
    const layers = COMPOSED[id] ?? [];
    const dir = outDir();
    for (const s of SCALES) {
      const file = join(dir, `${s.name}.png`);
      ok(still([id, file, "--transparent", ...s.flags]));
      const png = decodePng(readFileSync(file));
      const size = [Math.round(s.width * s.scale), Math.round(s.height * s.scale)] as const;
      assert.deepEqual([png.width, png.height], size, `${id} ${s.name}: the output size`);
      // The layout maps onto the output per axis.
      const [sx, sy] = [size[0] / s.width, size[1] / s.height];
      const wrong: string[] = [];
      const checked = new Map<string, number>();
      for (let y = 0; y < png.height; y++)
        for (let x = 0; x < png.width; x++) {
          const want = expectedAt(layers, x, y, sx, sy);
          if (want === null) continue;
          checked.set(want.name, (checked.get(want.name) ?? 0) + 1);
          const got = [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
          if ([...want.color, 255].some((v, c) => v !== got[c])) wrong.push(`(${String(x)}, ${String(y)}) ${want.name}: ${got.join(",")}`);
        }
      assert.deepEqual(wrong.slice(0, 8), [], `${id} ${s.name}: ${String(wrong.length)} pixels differ`);
      // Every modelled layer is checked on some pixels, so the composition is not vacuous at any scale.
      const modelled = layers.filter((l) => l.name !== "opacity group").map((l) => l.name);
      assert.deepEqual(modelled.filter((n) => (checked.get(n) ?? 0) === 0), [], `${id} ${s.name}: layers without a checked pixel`);
    }
  });
}

void test("Sprite: a uv cutout and fit cover on a file draw from its real size", darwin, () => {
  const dir = outDir();
  ok(still(["SpriteFit", join(dir, "f.png"), "--transparent"]));
  const rgba = decodePng(readFileSync(join(dir, "f.png")));
  assert.deepEqual([rgba.width, rgba.height], [16, 8]);
  const green = [0, 255, 0, 255];
  const blue = [0, 0, 255, 255];
  const wrong: string[] = [];
  for (let y = 0; y < 8; y++)
    for (let x = 0; x < 16; x++) {
      const got = [...rgba.data.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
      const want = x % 8 < 4 ? green : blue;
      if (got.some((v, c) => v !== want[c])) wrong.push(`(${String(x)}, ${String(y)}): ${got.join(",")}`);
    }
  assert.deepEqual(wrong.slice(0, 5), []);
});

void test("still --width/--height override the composition's size after metadata; the scene lays out at it", darwin, () => {
  const dir = outDir();
  /** The PNG's size, the size the scene saw, and whether its left half is red and its right half blue. */
  const size = (name: string, ...flags: string[]): { png: number[]; scene: unknown; halves: boolean } => {
    const r = ok(still(["Size", join(dir, name), "--transparent", ...flags]));
    const png = decodePng(readFileSync(join(dir, name)));
    const px = (x: number, y: number): string => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)].join(",");
    const y = png.height >> 1;
    const halves = [0, (png.width >> 1) - 1].every((x) => px(x, y) === "255,0,0,255") &&
      [png.width >> 1, png.width - 1].every((x) => px(x, y) === "0,0,255,255");
    const line = r.stderr.split("\n").find((l) => l.startsWith("SIZE "));
    return { png: [png.width, png.height], scene: line === undefined ? null : JSON.parse(line.slice(5)), halves };
  };
  assert.deepEqual(size("both.png", "--width=100", "--height=50"), { png: [100, 50], scene: { width: 100, height: 50 }, halves: true });
  // Without flags: the spec's width and `metadata`'s height; one flag overrides its own dimension only.
  assert.deepEqual(size("none.png"), { png: [64, 40], scene: { width: 64, height: 40 }, halves: true });
  assert.deepEqual(size("width.png", "--width=30"), { png: [30, 40], scene: { width: 30, height: 40 }, halves: true });
  for (const bad of ["--width=0", "--width=1.5", "--height=-4", "--height=x", "--width="]) {
    const r = still(["Size", join(dir, "bad.png"), bad]);
    assert.equal(r.status, 2, `${bad}: ${r.stderr}`);
    assert.match(r.stderr, /expected an integer > 0/, bad);
  }
});

void test("FrameLayer.clip reaches the kernel's clip stack: the clipped canvas Sprite stops at the group box", darwin, () => {
  const dir = outDir();
  ok(still(["Layers", join(dir, "{frame}.png"), "--frame=0", "--transparent"]));
  const png = readFileSync(join(dir, "0.png"));
  // The canvas Sprite spans x 36..56 at y 20..34; the clip group is x 36..46.
  const rgba = decodePng(png);
  const at = (x: number, y: number): number[] => [...rgba.data.subarray((y * rgba.width + x) * 4, (y * rgba.width + x) * 4 + 4)];
  assert.deepEqual(at(37, 21), [0x1e, 0x90, 0xff, 255]);
  // Right of the clip: the background rect only.
  assert.deepEqual(at(50, 21), [0x20, 0x28, 0x30, 255]);
});

void test("an SVG image as Sprite src (rasterized at device size), as <image href> of a file and of a data: URL (vectors), inside an SVG image (also one with a DTD), and through ImageLoader (canvas drawImage) and TextureLoader (a Stage)", darwin, () => {
  const dir = outDir();
  // At `--scale=2` each 64 × 32 cell is 128 × 64 device px: a raster of the intrinsic 2 × 1 px resampled would blur
  // the edge between the halves; drawn at device size every px is one colour.
  ok(still(["SvgImages", join(dir, "s.png"), "--transparent", "--scale=2"]));
  const rgba = decodePng(readFileSync(join(dir, "s.png")));
  assert.deepEqual([rgba.width, rgba.height], [896, 64]);
  const wrong: string[] = [];
  const forms = [
    "Sprite file", "<image> file", "<image> data:", "Sprite nested", "Sprite nested with a DTD", "ImageLoader + drawImage",
    "TextureLoader in a Stage",
  ];
  for (const [cell, form] of forms.entries())
    for (let y = 0; y < 64; y++)
      for (let x = 0; x < 128; x++) {
        const at = (y * 896 + 128 * cell + x) * 4;
        const got = [...rgba.data.subarray(at, at + 4)];
        const want = x < 64 ? [255, 0, 0, 255] : [0, 0, 255, 255];
        if (got.some((v, c) => v !== want[c])) wrong.push(`${form} at (${String(x)}, ${String(y)}): ${got.join(",")}`);
      }
  assert.deepEqual(wrong.slice(0, 5), []);
});

void test("a document that slides out of the frame keeps the picture it has fully visible, as Svg, as Sprite and as a Sprite cutout from a fraction of a px", darwin, () => {
  const dir = outDir();
  const wrong: string[] = [];
  for (const form of ["svg", "sprite", "cutout"]) {
    ok(still([`Slide-${form}`, join(dir, `${form}-{frame}.png`), "--transparent", `--frame=${SLIDE_XS.map((_, i) => i).join(",")}`]));
    const [whole, ...parts] = SLIDE_XS.map((_, i) => decodePng(readFileSync(join(dir, `${form}-${String(i)}.png`))));
    assert.ok(whole !== undefined);
    // Both offsets and the blur are in the picture they are compared with.
    const at = (x: number, y: number): number[] => [...whole.data.subarray((y * 640 + x) * 4, (y * 640 + x) * 4 + 4)];
    assert.deepEqual([at(500, 60), at(50, 160)], [[255, 0, 0, 255], [0, 128, 0, 255]], form);
    assert.ok((at(300, 420)[3] ?? 0) > 200, form);
    for (const [i, part] of parts.entries()) {
      const dx = SLIDE_XS[i + 1] ?? 0;
      let bytes = 0;
      let most = 0;
      for (let y = 0; y < 600; y++)
        for (let x = Math.max(0, dx); x < Math.min(640, 640 + dx); x++)
          for (let c = 0; c < 4; c++) {
            const d = Math.abs((part.data[(y * 640 + x) * 4 + c] ?? 0) - (whole.data[(y * 640 + x - dx) * 4 + c] ?? 0));
            if (d > 0) bytes++;
            most = Math.max(most, d);
          }
      if (bytes > 0) wrong.push(`${form} at x = ${String(dx)}: ${String(bytes)} bytes differ by up to ${String(most)}`);
    }
  }
  assert.deepEqual(wrong, []);
});

void test("an SVG image without a size, with a relative href or drawing itself is code 1 with the layer path, as Sprite src and <image href>", darwin, () => {
  const dir = outDir();
  const cases: [string, RegExp][] = [
    ["nosize.svg", /SVG image at .*nosize\.svg.*: has no size: give its root an absolute width and height, or a viewBox/],
    ["relative.svg", /<image href="quad\.png"> has no resolved image, at .*relative\.svg.* > image\[0\]/],
    ["cycle-a.svg", /SVG image .*cycle-a\.svg draws itself through its <image> sources: .*cycle-a\.svg → .*cycle-b\.svg → .*cycle-a\.svg/],
  ];
  for (const [file, why] of cases)
    for (const [via, path] of [["sprite", "Sprite[0]"], ["svg", "Svg[0]"]] as const) {
      const r = still(["AssetUrl", join(dir, "x.png"), `--props=${JSON.stringify({ src: `asset://img/${file}`, via })}`]);
      assert.equal(r.status, 1, `${file} via ${via}: ${r.stderr}`);
      assert.match(r.stderr, why, `${file} via ${via}`);
      assert.match(r.stderr, new RegExp(path.replace(/[[\]]/g, "\\$&")), `${file} via ${via}: ${r.stderr}`);
    }
});

void test("a hostile SVG is code 1 within seconds, naming the limit: <use> and masks doubled 40 times and 20,000 nested <g>, as an Svg layer and as an .svg file", darwin, () => {
  const dir = outDir();
  const refused = (r: Result, why: RegExp, what: string): void => {
    assert.equal(r.status, 1, `${what}: ${r.stderr}`);
    assert.match(r.stderr, why, what);
  };
  const doubled = Array.from({ length: 40 }, (_, i) => `<g id="g${String(i + 1)}"><use href="#g${String(i)}"/><use href="#g${String(i)}"/></g>`).join("");
  const masked = (i: number): string => `<rect width="9" height="9"${i > 0 ? ` mask="url(#m${String(i - 1)})"` : ""}/>`;
  const masks = Array.from({ length: 40 }, (_, i) => `<mask id="m${String(i)}">${masked(i)}${masked(i)}</mask>`).join("");
  const cases = [
    ["masks", masks + masked(40), /with its references followed \(url\(#…\), images\) it draws more than 1000000 elements, the limit/],
    ["uses", `<g id="g0"><rect width="4" height="4"/></g>${doubled}`, /its <use> references draw more than 1000000 elements, the limit/],
    ["deep", `${"<g>".repeat(20_000)}${"</g>".repeat(20_000)}`, /nest more than 1024 deep, the limit/],
  ] as const;
  for (const [form, body, why] of cases) {
    refused(still(["HostileSvg", join(dir, "x.png"), `--props=${JSON.stringify({ form })}`]), why, `${form} as a layer`);
    const file = join(scene, `public/img/hostile-${form}.svg`);
    writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">${body}</svg>`);
    try {
      for (const via of ["sprite", "svg"])
        refused(still(["AssetUrl", join(dir, "x.png"), `--props=${JSON.stringify({ src: `asset://img/hostile-${form}.svg`, via })}`]), why, `${form} via ${via}`);
    } finally {
      rmSync(file, { force: true });
    }
  }
});

void test("the tRNS colour of a gray PNG is transparent through Sprite and SVG <image>", darwin, () => {
  // 2 × 2, 8-bit gray: 0, 255 / 255, 0, with `tRNS` 0.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAAAnRSTlMAAHaTzTgAAAAMSURBVHicY2D4D4QABgAB/5PR5IkAAAAASUVORK5CYII=", "base64");
  const file = join(scene, "public/img/gray-trns.png");
  const dir = outDir();
  writeFileSync(file, png);
  try {
    for (const via of ["sprite", "svg"]) {
      const out = join(dir, `${via}.png`);
      ok(still(["AssetUrl", out, "--transparent", `--props=${JSON.stringify({ src: "asset://img/gray-trns.png", via })}`]));
      const { width, data } = decodePng(readFileSync(out));
      const at = (x: number, y: number): number[] => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
      assert.deepEqual([at(0, 0), at(15, 0), at(0, 15), at(15, 15)], [[0, 0, 0, 0], [255, 255, 255, 255], [255, 255, 255, 255], [0, 0, 0, 0]], via);
    }
  } finally {
    rmSync(file, { force: true });
  }
});

void test("EXIF orientation and ICC conversion through Sprite, SVG <image> (file and data: URL) and drawImage; one warning per unconverted file", darwin, () => {
  const dir = outDir();
  const r = ok(still(["Orientation", join(dir, "o.png"), "--transparent"]));
  const rgba = decodePng(readFileSync(join(dir, "o.png")));
  const orient = join(realpathSync(join(scene, "../../../../..")), "crates/oxtrope-assets/testdata/orient");
  // The converted colours of the upright blocks (make.py, floating point from the ICC model).
  const expected = JSON.parse(readFileSync(join(orient, "expected.json"), "utf8")) as Record<string, number[][][]>;
  const upright = expected["upright"] ?? [];
  // The scene's rows (index.tsx `ORIENT_FILES`): per format, orientations 1–8, then icc-srgb and icc-other; then the
  // LUT-only and the unreadable profile.
  const files = [
    ...["jpg", "png", "webp"].flatMap((ext) => [
      ...[1, 2, 3, 4, 5, 6, 7, 8].map((o) => `orient-${String(o)}.${ext}`), `icc-srgb.${ext}`, `icc-other.${ext}`,
    ]),
    "icc-lut.png", "icc-broken.png",
  ];
  assert.deepEqual([rgba.width, rgba.height], [96, 16 * files.length]);
  const wrong: string[] = [];
  files.forEach((file, row) => {
    // A converted file within one code of make.py's values (sRGB ones exact), the JPEG's own ±3 added.
    const blocks = expected[file.split(".")[0] ?? ""] ?? upright;
    const tol = (file.endsWith(".jpg") ? 3 : 0) + (blocks === upright ? 0 : 1);
    ["Sprite", "<image>", "drawImage", "<image> data:"].forEach((consumer, col) => {
      for (let y = 0; y < 16; y++)
        for (let x = 0; x < 24; x++) {
          const at = ((16 * row + y) * 96 + 24 * col + x) * 4;
          const got = [...rgba.data.subarray(at, at + 4)];
          const want = blocks[Math.floor(y / 8)]?.[Math.floor(x / 8)] ?? [];
          if (got[3] !== 255 || want.some((w, c) => Math.abs((got[c] ?? 0) - w) > tol))
            wrong.push(`${file} via ${consumer} at (${String(x)}, ${String(y)}): ${got.join(",")}`);
        }
    });
  });
  assert.deepEqual(wrong.slice(0, 5), []);
  // One line per unconverted file, whichever consumer drew it first: the unreadable profile, by its path and by its
  // data: URL; none for a converted or sRGB-equivalent file.
  const warnings = r.stderr.split("\n").filter((l) => l.startsWith("oxtrope: warning:"));
  const why = "has an unreadable ICC profile (its size field is not its length); drawn without colour conversion: its profile cannot be read (";
  assert.equal(warnings.length, 2, r.stderr);
  assert.ok(warnings.some((l) => l.startsWith(`oxtrope: warning: image ${join(orient, "icc-broken.png")} ${why}`)), r.stderr);
  assert.ok(warnings.some((l) => l.startsWith(`oxtrope: warning: image "data:application/octet-stream;base64,`) && l.includes(why)), r.stderr);
  // `drawImage` runs in the commit, before the packet's `Sprite` and `<image>`: the file's line names its scene call site.
  const index = realpathSync(join(scene, "index.tsx"));
  const line = readFileSync(index, "utf8").split("\n").findIndex((l) => l.includes("ctx.drawImage(image, 0, 0)")) + 1;
  assert.ok(line > 0);
  const site = `${index}:${String(line)}:`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fileLine = warnings.find((l) => l.includes(join(orient, "icc-broken.png"))) ?? "";
  assert.match(fileLine, new RegExp(`\\(composition Orientation, at ${site}\\d+\\)$`));
});

/**
 * The scene's `EmojiPlacement` compositions (index.tsx): per frame one size; 7 columns of `cell` px (emoji cases:
 * plain, skin tone, ZWJ family, flag, VS16, Apple Color Emoji first in the chain, a colour font file the scene
 * registers), row 0 `Text`, rows 1–6 canvas per `textBaseline`. Per cell: the emoji's alpha-weighted mean row and mean
 * column (the inked columns after the `H`) from the `H`'s, and its summed alpha (its size: area times coverage). Returns the cells where
 * `Text` and a canvas row differ by more than `bound` px in place, or by more than `bound` px of the emoji's side in
 * size (the square root of the summed alpha over 255), and the largest difference.
 */
function emojiPlacement(id: string, sizes: readonly number[], cell: number, bound: number): { wrong: string[]; worst: number } {
  const BASELINES = ["top", "hanging", "middle", "alphabetic", "ideographic", "bottom"];
  const CASES = ["plain", "skin tone", "ZWJ", "flag", "VS16", "first in chain", "scene file"];
  // The scene's file: Apple Color Emoji under another path (a link), registered as "BF Scene Emoji".
  const link = join(tmp, "Scene Emoji.ttc");
  if (!existsSync(link)) symlinkSync("/System/Library/Fonts/Apple Color Emoji.ttc", link);
  const dir = outDir();
  ok(still([id, join(dir, "{frame}.png"), `--frames=0-${String(sizes.length - 1)}`, "--transparent"], { OX_SCENE_EMOJI: link }));
  const wrong: string[] = [];
  let worst = 0;
  sizes.forEach((size, frame) => {
    const png = decodePng(readFileSync(join(dir, `${String(frame)}.png`)));
    assert.deepEqual([png.width, png.height], [cell * CASES.length, cell * 7]);
    const alpha = (x: number, y: number): number => png.data[(y * png.width + x) * 4 + 3] ?? 0;
    /** The emoji's mean row and column from the H's bottom and left edges, and its side, in one cell. */
    const offset = (col: number, row: number): [number, number, number] => {
      const x0 = cell * col;
      const y0 = cell * row;
      const inked = (x: number): boolean => {
        for (let y = y0; y < y0 + cell; y++) if (alpha(x, y) > 0) return true;
        return false;
      };
      let x = x0;
      while (x < x0 + cell && !inked(x)) x++;
      const hStart = x;
      while (x < x0 + cell && inked(x)) x++;
      const hEnd = x;
      // The H's alpha-weighted mean row: exact under a sub-pixel shift of the line, as the emoji's is.
      let hSum = 0;
      let hSumX = 0;
      let hWeight = 0;
      for (let y = y0; y < y0 + cell; y++) {
        for (let xx = hStart; xx < hEnd; xx++) {
          const a = alpha(xx, y);
          hSum += a * (y - y0 + 0.5);
          hSumX += a * (xx - x0 + 0.5);
          hWeight += a;
        }
      }
      const baseline = hSum / hWeight;
      const left = hSumX / hWeight;
      let sum = 0;
      let sumX = 0;
      let weight = 0;
      for (let y = y0; y < y0 + cell; y++) {
        for (let xx = hEnd; xx < x0 + cell; xx++) {
          const a = alpha(xx, y);
          sum += a * (y - y0 + 0.5);
          sumX += a * (xx - x0 + 0.5);
          weight += a;
        }
      }
      assert.ok(weight > 0 && hEnd > hStart, `${String(size)}px ${CASES[col] ?? ""} row ${String(row)}: nothing drawn`);
      return [sum / weight - baseline, sumX / weight - left, Math.sqrt(weight / 255)];
    };
    CASES.forEach((name, col) => {
      const text = offset(col, 0);
      BASELINES.forEach((baseline, i) => {
        const canvas = offset(col, i + 1);
        const d = Math.max(...canvas.map((v, k) => Math.abs(v - (text[k] ?? 0))));
        worst = Math.max(worst, d);
        if (d > bound) wrong.push(`${String(size)}px ${name} ${baseline}: Text ${text.map((v) => v.toFixed(2)).join("/")}, canvas ${canvas.map((v) => v.toFixed(2)).join("/")} (row/column/side)`);
      });
    });
  });
  return { wrong, worst };
}

// Canvas draws the `sbix` image `Text` draws (the largest strike, at the one
// placement the patched `usvg` gives from the font's data), every `textBaseline`; what is left is resampling. At
// 160 px the strike is drawn one to one: canvas samples it at the line's sub-pixel offset, `Text` (`resvg` through
// `tiny-skia`, whose pattern of a translate-only transform samples nearest) at whole pixels, up to 0.5 px apart; at
// 16–80 px `Text`'s bicubic filter and canvas's downscale filter, measured up to 0.27 px in place and 0.25 px in side.
void test("canvas colour emoji are Text's at 160 px (place and size within 0.5 px), every textBaseline", darwin, () => {
  const { wrong, worst } = emojiPlacement("EmojiPlacement160", [160], 3 * 160 + 16, 0.5);
  assert.deepEqual(wrong, [], `largest difference ${worst.toFixed(3)} px`);
});

void test("canvas colour emoji are Text's at 16–80 px (place and size within 0.3 px), every textBaseline", darwin, () => {
  const { wrong, worst } = emojiPlacement("EmojiPlacement", [16, 20, 24, 32, 40, 48, 64, 80], 3 * 80 + 16, 0.3);
  assert.deepEqual(wrong, [], `largest difference ${worst.toFixed(3)} px`);
});

/** A minimal PNG reader for the engine's own 8-bit RGBA output. */
function decodePng(png: Buffer): { width: number; height: number; data: Uint8Array } {
  const { inflateSync } = process.getBuiltinModule("node:zlib");
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (pos < png.length) {
    const len = png.readUInt32BE(pos);
    const type = png.toString("latin1", pos + 4, pos + 8);
    const body = png.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      assert.deepEqual([body[8], body[9]], [8, 6], "8-bit RGBA");
    } else if (type === "IDAT") idat.push(body);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  const data = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= 4 ? data[y * stride + i - 4] ?? 0 : 0;
      const b = y > 0 ? data[(y - 1) * stride + i] ?? 0 : 0;
      const c = i >= 4 && y > 0 ? data[(y - 1) * stride + i - 4] ?? 0 : 0;
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const pred = [0, a, b, (a + b) >> 1, paeth][filter ?? 0] ?? 0;
      data[y * stride + i] = ((line[i] ?? 0) + pred) & 0xff;
    }
  }
  return { width, height, data };
}

void test("still: emit lines on stdout, writeOutput files and the manifest in --out-dir, next to the PNGs", darwin, () => {
  const dir = outDir();
  const out = join(dir, "out");
  const r = ok(still(["Outputs", join(dir, "{frame}.png"), "--frame=2,0", `--out-dir=${out}`]));
  // stdout carries only the emit lines, in drawing order.
  assert.equal(r.stdout, 'STILL {"frame":2}\nSTILL {"frame":0}\n');
  assert.deepEqual(readdirSync(dir).sort(), ["0.png", "2.png", "out"]);
  assert.deepEqual(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")), { files: ["frames/0.json", "frames/2.json"] });
  assert.deepEqual(JSON.parse(readFileSync(join(out, "frames/2.json"), "utf8")), { frame: 2 });
  assert.deepEqual(readdirSync(out).sort(), ["frames", "manifest.json"]);
  // A relative --out-dir is from the working directory.
  const rel = `still-out-${String(process.pid)}`;
  try {
    ok(still(["Outputs", join(dir, "rel.png"), `--out-dir=${rel}`]));
    assert.deepEqual(JSON.parse(readFileSync(join(scene, rel, "manifest.json"), "utf8")), { files: ["frames/0.json"] });
  } finally {
    rmSync(join(scene, rel), { recursive: true, force: true });
  }
  // writeOutput without --out-dir: exit code 2, no manifest anywhere.
  const missing = still(["Outputs", join(dir, "none.png")]);
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /^oxtrope: 2 writeOutput\("frames\/0\.json"\): this run has no --out-dir \(Usage, frame 0, stage -, layer -\)$/m);
  const empty = still(["Outputs", join(dir, "e.png"), "--out-dir="]);
  assert.equal(empty.status, 2, empty.stderr);
  assert.match(empty.stderr, /--out-dir= needs a directory/);
});

// ---- Blend modes and shots: Oxtrope's expected values from the CSS formulas ----

type Px = readonly [number, number, number, number];
/** The 16 modes in the scene's column order (index.tsx `BLEND_MODES`). */
const BLEND_MODES = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light",
  "difference", "exclusion", "hue", "saturation", "color", "luminosity",
] as const;
type Mode = (typeof BLEND_MODES)[number];

const over = (s: Px, d: Px): Px => [0, 1, 2, 3].map((i) => (s[i] ?? 0) + (d[i] ?? 0) * (1 - s[3])) as unknown as Px;
/** The colour of a premultiplied pixel: `c / α` within [0, 1], 0 where `α` is 0 (Oxtrope's choice). */
const unpremultiplied = (c: Px): number[] => [0, 1, 2].map((i) => (c[3] > 0 ? Math.min(1, Math.max(0, (c[i] ?? 0) / c[3])) : 0));
const lum = (c: readonly number[]): number => 0.3 * (c[0] ?? 0) + 0.59 * (c[1] ?? 0) + 0.11 * (c[2] ?? 0);
const clipColor = (c: number[]): number[] => {
  const l = lum(c);
  const n = Math.min(...c);
  const x = Math.max(...c);
  let out = c;
  if (n < 0) out = out.map((v) => l + ((v - l) * l) / (l - n));
  if (x > 1) out = out.map((v) => l + ((v - l) * (1 - l)) / (x - l));
  return out;
};
const setLum = (c: readonly number[], l: number): number[] => clipColor(c.map((v) => v + l - lum(c)));
const sat = (c: readonly number[]): number => Math.max(...c) - Math.min(...c);
const setSat = (c: readonly number[], s: number): number[] => {
  const n = Math.min(...c);
  const x = Math.max(...c);
  return x > n ? c.map((v) => ((v - n) * s) / (x - n)) : [0, 0, 0];
};
const separable = (mode: Mode, cb: number, cs: number): number => {
  const multiply = (b: number, s: number): number => b * s;
  const screen = (b: number, s: number): number => b + s - b * s;
  const hardLight = (b: number, s: number): number => (s <= 0.5 ? multiply(b, 2 * s) : screen(b, 2 * s - 1));
  switch (mode) {
    case "multiply": return multiply(cb, cs);
    case "screen": return screen(cb, cs);
    case "overlay": return hardLight(cs, cb);
    case "darken": return Math.min(cb, cs);
    case "lighten": return Math.max(cb, cs);
    case "color-dodge": return cb === 0 ? 0 : cs >= 1 ? 1 : Math.min(1, cb / (1 - cs));
    case "color-burn": return cb >= 1 ? 1 : cs === 0 ? 0 : 1 - Math.min(1, (1 - cb) / cs);
    case "hard-light": return hardLight(cb, cs);
    case "soft-light": {
      if (cs <= 0.5) return cb - (1 - 2 * cs) * cb * (1 - cb);
      const d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : Math.sqrt(cb);
      return cb + (2 * cs - 1) * (d - cb);
    }
    case "difference": return Math.abs(cb - cs);
    case "exclusion": return cb + cs - 2 * cb * cs;
    default: throw new Error(`${mode} is not separable`);
  }
};
/** The premultiplied result of `src` blended with `mode` over `dst` (Compositing and Blending Level 1). */
function blendRef(mode: Mode, src: Px, dst: Px): Px {
  if (mode === "normal") return over(src, dst);
  const cs = unpremultiplied(src);
  const cb = unpremultiplied(dst);
  const b = mode === "hue" ? setLum(setSat(cs, sat(cb)), lum(cb))
    : mode === "saturation" ? setLum(setSat(cb, sat(cs)), lum(cb))
    : mode === "color" ? setLum(cs, lum(cb))
    : mode === "luminosity" ? setLum(cb, lum(cs))
    : [0, 1, 2].map((i) => separable(mode, cb[i] ?? 0, cs[i] ?? 0));
  const [as, ab] = [src[3], dst[3]];
  const rgb = [0, 1, 2].map((i) => (src[i] ?? 0) * (1 - ab) + (dst[i] ?? 0) * (1 - as) + as * ab * (b[i] ?? 0));
  return [rgb[0] ?? 0, rgb[1] ?? 0, rgb[2] ?? 0, as + ab - as * ab];
}

/** A straight RGBA8 PNG pixel as premultiplied floats, and back (rounded, as the encoder writes it). */
const premultiplied = (p: readonly number[]): Px => {
  const a = (p[3] ?? 0) / 255;
  return [((p[0] ?? 0) / 255) * a, ((p[1] ?? 0) / 255) * a, ((p[2] ?? 0) / 255) * a, a];
};
const straight8 = (c: Px): number[] =>
  [...[0, 1, 2].map((i) => (c[3] > 0 ? Math.round(Math.min(1, (c[i] ?? 0) / c[3]) * 255) : 0)), Math.round(c[3] * 255)];

void test("blend: each of the 16 modes on every layer kind and on a Group equals the CSS formula of its source and backdrop", darwin, (t) => {
  const dir = outDir();
  const r = ok(still(["Blends", join(dir, "b.png"), "--transparent", `--public-override=clips=${clipDir()}`]));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "b.png")));
  const rows = ["Solid", "Svg", "Sprite", "Stage", "Video", "Group"];
  assert.deepEqual([png.width, png.height], [72, 4 * rows.length]);
  const at = (x: number, y: number): number[] => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
  const wrong: string[] = [];
  let worst = 0;
  rows.forEach((row, cy) => {
    for (let y = 4 * cy; y < 4 * cy + 4; y++)
      for (let dx = 0; dx < 4; dx++) {
        // The source alone (column 16) and the backdrop alone (column 17) at the same pixel of the cell.
        const src = premultiplied(at(64 + dx, y));
        const dst = premultiplied(at(68 + dx, y));
        if (src[3] === 0 || dst[3] === 0) wrong.push(`${row}: an empty reference at (${String(dx)}, ${String(y)})`);
        BLEND_MODES.forEach((mode, cx) => {
          const got = at(4 * cx + dx, y);
          const want = straight8(blendRef(mode, src, dst));
          const d = Math.max(...want.map((w, i) => Math.abs(w - (got[i] ?? 0))));
          worst = Math.max(worst, d);
          if (d > 2) wrong.push(`${row} ${mode} at (${String(dx)}, ${String(y)}): ${got.join(",")}, expected ${want.join(",")}`);
        });
      }
  });
  // 8-bit straight references and output: up to 2/255 where a mode divides (color-dodge, color-burn).
  assert.deepEqual(wrong.slice(0, 8), []);
  t.diagnostic(`largest difference: ${String(worst)}/255`);
});

void test("shots: layers below, between and above two shots are panels composited straight into the frame; the shots are isolated, one blended by its Group", darwin, () => {
  const dir = outDir();
  // `--transparent` for an RGBA PNG; the bottom panel covers the frame opaquely.
  ok(still(["Panels", join(dir, "p.png"), "--transparent"]));
  const png = decodePng(readFileSync(join(dir, "p.png")));
  const at = (x: number, y: number): number[] => [...png.data.subarray((y * 16 + x) * 4, (y * 16 + x) * 4 + 4)];
  const rgba = (r: number, g: number, b: number, a = 1): Px => [(r / 255) * a, (g / 255) * a, (b / 255) * a, a];
  /** The scene's `Panels` (index.tsx), back to front, at frame pixel (x, y). */
  const expected = (x: number, y: number): Px => {
    let frame = rgba(40, 80, 160);
    // Shot 1, opacity 0.5: its content (the left half) composited isolated, × 0.5, then blended into the frame with
    // the hard-light of the Group around it.
    if (x < 8) frame = blendRef("hard-light", rgba(200, 40, 40).map((v) => v * 0.5) as unknown as Px, frame);
    // The panel between: multiply with the frame (the shots' output under it).
    if (y < 8) frame = blendRef("multiply", rgba(180, 180, 60), frame);
    // Shot 2: a difference Rect over the shot's own transparent start, which leaves the Rect; then over the frame.
    if (x >= 12) frame = over(blendRef("difference", rgba(20, 200, 120, 0.5), [0, 0, 0, 0]), frame);
    // The panel above: screen with the frame.
    if (y >= 8) frame = blendRef("screen", rgba(60, 60, 200, 0.5), frame);
    return frame;
  };
  const wrong: string[] = [];
  for (let y = 0; y < 16; y++)
    for (let x = 0; x < 16; x++) {
      const want = straight8(expected(x, y));
      const got = at(x, y);
      if (want.some((w, i) => Math.abs(w - (got[i] ?? 0)) > 1)) wrong.push(`(${String(x)}, ${String(y)}): ${got.join(",")}, expected ${want.join(",")}`);
    }
  assert.deepEqual(wrong.slice(0, 8), []);
  // Shot 2 isolates its difference Rect: composited into the frame directly it would differ.
  const direct = straight8(blendRef("screen", rgba(60, 60, 200, 0.5), blendRef("difference", rgba(20, 200, 120, 0.5), expected(13, 12))));
  assert.notDeepEqual(at(13, 12), direct);
});

// ---- Group masks, filters and backdrop blur: Oxtrope's expected value of every pixel ----

/** The normalized weights `exp(−i²/2σ²)` for `|i| ≤ ⌈3σ⌉`, index `|i|`. */
const gaussian = (sigma: number): number[] => {
  const r = Math.ceil(3 * sigma);
  const w = Array.from({ length: r + 1 }, (_, i) => Math.exp(-(i * i) / (2 * sigma * sigma)));
  const sum = 2 * w.reduce((a, b) => a + b, 0) - (w[0] ?? 0);
  return w.map((v) => v / sum);
};
/** The weight of the taps of a blur of `sigma` at pixel `x` that land in `[lo, hi)` (transparent past the content). */
const taps = (sigma: number, x: number, lo: number, hi: number): number => {
  const w = gaussian(sigma);
  let k = 0;
  for (let i = -(w.length - 1); i < w.length; i++) if (x + i >= lo && x + i < hi) k += w[Math.abs(i)] ?? 0;
  return k;
};

void test("the reduced blur meets the 2D thresholds against the exact Gaussian", darwin, () => {
  const dir = outDir();
  ok(still(["ReducedBlur", join(dir, "{frame}.png"), "--frames=0-3"]));
  const width = 279, height = 197;
  for (const [frame, sigma] of [16.001, 32.01, 64.01, 128.01].entries()) {
    // Opaque white rectangle blurred over black. Its exact coverage separates by axis.
    const cols = Array.from({ length: width }, (_, x) => taps(sigma, x, 9, 202));
    const pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      const row = taps(sigma, y, 13, 171);
      for (const [x, col] of cols.entries()) {
        const c = Math.round(255 * row * col);
        pixels.set([c, c, c, 255], (y * width + x) * 4);
      }
    }
    const ref = join(dir, "exact.png");
    writeFileSync(ref, encodePng(width, height, pixels));
    const r = ok(spawnSync(process.execPath, [bin, "diff", ref, join(dir, `${String(frame)}.png`), "--json"], { encoding: "utf8", timeout: 60_000 }));
    const m = JSON.parse(r.stdout) as { ssim: number; p99: number; largest_cluster_over_12: number };
    assert.ok(m.ssim >= 0.98 && m.p99 <= 12 && m.largest_cluster_over_12 <= 25, `σ ${String(sigma)}: ${r.stdout}`);
  }
});

void test("group effects: a blur, a luma and an alpha mask, a backdrop blur, a colour matrix and a drop shadow equal Oxtrope's rules", darwin, () => {
  const dir = outDir();
  ok(still(["Effects", join(dir, "e.png"), "--transparent"]));
  const png = decodePng(readFileSync(join(dir, "e.png")));
  const at = (x: number, y: number): Px => premultiplied([...png.data.subarray((y * 120 + x) * 4, (y * 120 + x) * 4 + 4)]);
  const rgba = (r: number, g: number, b: number, a = 1): Px => [(r / 255) * a, (g / 255) * a, (b / 255) * a, a];
  const scale = (c: Px, k: number): Px => c.map((v) => v * k) as unknown as Px;
  const inside = (x: number, y: number, x0: number, y0: number, x1: number, y1: number): boolean => x >= x0 && x < x1 && y >= y0 && y < y1;
  const red = rgba(220, 30, 30);
  const green = rgba(30, 200, 60);
  const expected = (x: number, y: number): Px => {
    // The cells' own content first, then the effects that reach past their cell.
    let px: Px = [0, 0, 0, 0];
    // Cell 0: σ 2 over the square [8, 16)².
    px = over(scale(rgba(200, 40, 40), taps(2, x, 8, 16) * taps(2, y, 8, 16)), px);
    if (x >= 24 && x < 48) {
      // Cell 1: the grey's luma (BT.709 on premultiplied sRGB; grey: its value) keeps the left half.
      if (x < 36) px = over(scale(rgba(40, 80, 200), 128 / 255), px);
    } else if (x >= 48 && x < 72) {
      // Cell 2: the 25% alpha cuts a quarter of the left half.
      px = over(scale(rgba(40, 200, 80), x < 60 ? 0.75 : 1), px);
    } else if (x >= 72 && x < 96) {
      // Cell 3: the split, its rows blurred horizontally (σ 2) inside the box, the frame's edge repeated.
      const under = (u: number): Px => (u < 84 ? red : green);
      px = under(x);
      if (inside(x, y, 78, 4, 90, 20)) {
        const w = gaussian(2);
        let sum: Px = [0, 0, 0, 0];
        for (let i = -(w.length - 1); i < w.length; i++) {
          const u = Math.min(119, Math.max(0, x + i));
          sum = sum.map((v, k) => v + (under(u)[k] ?? 0) * (w[Math.abs(i)] ?? 0)) as unknown as Px;
        }
        px = sum;
      }
    } else if (x >= 96) {
      // Cell 4: red ↔ blue on the square [104, 112) × [8, 16), over its shadow (σ 1, moved by (2, 2), black at 50%).
      const shadow = taps(1, x - 2, 104, 112) * taps(1, y - 2, 8, 16) * 0.5;
      const content: Px = inside(x, y, 104, 8, 112, 16) ? rgba(40, 120, 200) : [0, 0, 0, 0];
      px = over(content, [0, 0, 0, shadow]);
    }
    return px;
  };
  const wrong: string[] = [];
  for (let y = 0; y < 24; y++)
    for (let x = 0; x < 120; x++) {
      const want = expected(x, y);
      const got = at(x, y);
      if (want.some((w, i) => Math.abs(w - (got[i] ?? 0)) * 255 > 2.5))
        wrong.push(`(${String(x)}, ${String(y)}): ${got.map((v) => Math.round(v * 255)).join(",")}, expected ${want.map((v) => Math.round(v * 255)).join(",")}`);
    }
  assert.deepEqual(wrong.slice(0, 8), []);
});

void test("group effects: a blurred child overflowing a clipped parent is blurred whole, then cut by the parent's clip", darwin, () => {
  const dir = outDir();
  ok(still(["EffectsClip", join(dir, "c.png"), "--transparent"]));
  const png = decodePng(readFileSync(join(dir, "c.png")));
  const at = (x: number, y: number): Px => premultiplied([...png.data.subarray((y * 48 + x) * 4, (y * 48 + x) * 4 + 4)]);
  const rgba = (r: number, g: number, b: number): Px => [r / 255, g / 255, b / 255, 1];
  const expected = (x: number, y: number): Px => {
    const cell = x < 24 ? 0 : 1;
    const u = x - 24 * cell;
    // The parent's clip [0, 16) cuts the blurred result; the square [10, 22) × [8, 16) is blurred whole (σ 2).
    if (u >= 16) return [0, 0, 0, 0];
    const k = taps(2, u, 10, 22) * taps(2, y, 8, 16);
    return (cell === 0 ? rgba(200, 40, 40) : rgba(40, 80, 200)).map((v) => v * k) as unknown as Px;
  };
  const wrong: string[] = [];
  for (let y = 0; y < 24; y++)
    for (let x = 0; x < 48; x++) {
      const want = expected(x, y);
      const got = at(x, y);
      if (want.some((w, i) => Math.abs(w - (got[i] ?? 0)) * 255 > 2.5))
        wrong.push(`(${String(x)}, ${String(y)}): ${got.map((v) => Math.round(v * 255)).join(",")}, expected ${want.map((v) => Math.round(v * 255)).join(",")}`);
    }
  assert.deepEqual(wrong.slice(0, 8), []);
});

void test("group effects: a Mask child of a Group around a Shot cuts the shot", darwin, () => {
  const dir = outDir();
  ok(still(["EffectsShot", join(dir, "s.png"), "--transparent"]));
  const png = decodePng(readFileSync(join(dir, "s.png")));
  const wrong: string[] = [];
  for (let y = 0; y < 24; y++)
    for (let x = 0; x < 24; x++) {
      const got = [...png.data.subarray((y * 24 + x) * 4, (y * 24 + x) * 4 + 4)];
      const want = x < 12 ? [40, 80, 200, 255] : [0, 0, 0, 0];
      if (got.some((v, i) => Math.abs(v - (want[i] ?? 0)) > 1)) wrong.push(`(${String(x)}, ${String(y)}): ${got.join(",")}`);
    }
  assert.deepEqual(wrong.slice(0, 8), []);
});

void test("group effects: a filter, a blend and a mask inside a Mask, up to three masks deep, equal Oxtrope's rules", darwin, () => {
  const dir = outDir();
  ok(still(["EffectsInMask", join(dir, "m.png"), "--transparent"]));
  const png = decodePng(readFileSync(join(dir, "m.png")));
  const strip = decodePng(readFileSync(join(scene, "public/img/strip.png")));
  const sprite = premultiplied([...strip.data.subarray(4, 8)]);
  const wrong: string[] = [];
  for (let y = 0; y < 24; y++)
    for (let x = 0; x < 72; x++) {
      const u = x % 24;
      let color = premultiplied([40, 80, 200, 255]);
      let keep: number;
      if (x < 24) {
        // Two halves, one screened over the other, cover 1 − ¼.
        const half = 128 / 255;
        keep = (1 - (1 - half) ** 2) * taps(2, u, 8, 16) * taps(2, y, 8, 16);
      } else if (x < 48) {
        color = premultiplied([40, 200, 80, 255]);
        keep = u >= 8 && u < 16 ? 1 : 0;
      } else {
        // Cut whole at the left, by the inner mask's grey, by its innermost mask's lower rows, by a quarter at the right.
        color = sprite;
        keep = 1 - (u < 4 ? 1 : u < 12 ? 128 / 255 : u < 20 ? (y >= 6 ? 1 : 0) : 64 / 255);
      }
      const want = color.map((v) => v * keep);
      const got = premultiplied([...png.data.subarray((y * 72 + x) * 4, (y * 72 + x) * 4 + 4)]);
      if (got.some((v, i) => Math.abs(v - (want[i] ?? 0)) > 1.5 / 255)) wrong.push(`(${String(x)}, ${String(y)}): ${got.join(",")} instead of ${want.join(",")}`);
    }
  assert.deepEqual(wrong.slice(0, 8), []);
});

void test("a group's opacity applies after the filters, blends and masks inside it, in vector content, a Mask and a Shot too", darwin, () => {
  const dir = outDir();
  const blue = premultiplied([40, 80, 200, 255]);
  const red = premultiplied([200, 40, 40, 255]);
  const green = premultiplied([40, 200, 80, 255]);
  const none: Px = [0, 0, 0, 0];
  const times = (c: Px, k: number): Px => c.map((v) => v * k) as unknown as Px;
  const square = (x: number, y: number, at: number): boolean => x >= at && x < at + 8 && y >= at && y < at + 8;
  /** A square under its hard shadow: opaque both. */
  const shadowed = (x: number, y: number): Px => (square(x, y, 8) ? red : square(x, y, 12) ? [0, 0, 0, 1] : none);
  const cells: ((x: number, y: number) => Px)[] = [
    (x, y) => times(over(times(red, taps(2, x, 8, 16) * taps(2, y, 8, 16)), x < 4 ? blue : none), 0.5),
    (x) => {
      const s = premultiplied([200, 120, 40, 255]);
      return times(x < 12 ? blue.map((v, i) => 1 - (1 - v) * (1 - (s[i] ?? 0))) as unknown as Px : blue, 0.5);
    },
    (x) => (x >= 8 && x < 16 ? times(green, 0.5) : none),
    (x, y) => times(shadowed(x, y), 0.5),
    (x, y) => times(shadowed(x, y), 0.4),
    (x, y) => (x < 4 || square(x, y, 8) || square(x, y, 12) ? times(green, 0.5) : none),
  ];
  const shot = (x: number, y: number): Px => times(x < 4 ? blue : shadowed(x, y), 0.5);
  for (const [id, want] of [["EffectsUnderOpacity", cells], ["EffectsUnderShotOpacity", [shot]]] as const) {
    ok(still([id, join(dir, `${id}.png`), "--transparent"]));
    const png = decodePng(readFileSync(join(dir, `${id}.png`)));
    const width = want.length * 24;
    const wrong: string[] = [];
    for (let y = 0; y < 24; y++)
      for (let x = 0; x < width; x++) {
        const w = want[Math.floor(x / 24)]?.(x % 24, y) ?? none;
        const got = premultiplied([...png.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)]);
        if (got.some((v, i) => Math.abs(v - (w[i] ?? 0)) > 1.5 / 255)) wrong.push(`cell ${String(Math.floor(x / 24))} (${String(x % 24)}, ${String(y)}): ${got.join(",")} instead of ${w.join(",")}`);
      }
    assert.deepEqual(Object.values(Object.groupBy(wrong, (l) => l.slice(0, 6))).map((l) => l?.[0]), [], id);
  }
});

/** The first pixels of a 24 px high transparent PNG that differ from `want` by more than 1.5/255, premultiplied. */
function wrongPixels(file: string, width: number, want: (x: number, y: number) => Px | null): string[] {
  const png = decodePng(readFileSync(file));
  const wrong: string[] = [];
  for (let y = 0; y < 24; y++)
    for (let x = 0; x < width; x++) {
      const w = want(x, y);
      const got = premultiplied([...png.data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)]);
      if (w?.some((v, i) => Math.abs((got[i] ?? 0) - v) > 1.5 / 255) === true) wrong.push(`(${String(x)}, ${String(y)}): ${got.join(",")} instead of ${w.join(",")}`);
    }
  return wrong.slice(0, 4);
}
const EFFECT_BLUE = premultiplied([40, 80, 200, 255]);
const EFFECT_ORANGE = premultiplied([200, 120, 40, 255]);

void test("`Group`: a mask that becomes empty keeps its group isolated", darwin, () => {
  const dir = outDir();
  const red = premultiplied([200, 40, 40, 128]);
  const white: Px = [1, 1, 1, 1];
  const cells: ((x: number) => Px)[] = [
    () => EFFECT_ORANGE,
    (x) => (x < 16 ? EFFECT_ORANGE : EFFECT_BLUE),
    (x) => over(red, x < 12 ? EFFECT_BLUE : white),
  ];
  ok(still(["EffectsEmptyMask", join(dir, "{frame}.png"), "--frame=0,1,2", "--transparent"]));
  for (const frame of [0, 1, 2])
    assert.deepEqual(wrongPixels(join(dir, `${String(frame)}.png`), 72, (x) =>
      x % 24 < 8 - 4 * frame ? (x < 60 ? EFFECT_BLUE : white) : (cells[Math.floor(x / 24)] as (x: number) => Px)(x % 24)), [], `frame ${String(frame)}`);
});

void test("`Group`: a blur and a backdrop blur whose radius reaches 0 keep their group isolated", darwin, () => {
  const dir = outDir();
  ok(still(["EffectsZeroRadius", join(dir, "{frame}.png"), "--frame=0,1,2", "--transparent"]));
  for (const frame of [0, 1, 2])
    assert.deepEqual(wrongPixels(join(dir, `${String(frame)}.png`), 48, (x, y) =>
      Math.min(x % 24, 23 - (x % 24), y, 23 - y) < 2 ? null : EFFECT_ORANGE), [], `frame ${String(frame)}`);
});

void test("a blend inside a filter around a Shot stays inside it", darwin, () => {
  const file = join(outDir(), "s.png");
  ok(still(["EffectsShotOrder", file, "--transparent"]));
  assert.deepEqual(wrongPixels(file, 24, (x) => (x < 12 ? premultiplied([40, 120, 200, 255]) : EFFECT_BLUE)), []);
});

// ---- `Rect` gradients: Oxtrope's expected value of every pixel ----

/** The straight `[r, g, b]` (0–255) and alpha of an `rgba(r, g, b, a)` color. */
const rgbaColor = (s: string): number[] => (/^rgba\((.*)\)$/.exec(s)?.[1] ?? "").split(",").map(Number);
/**
 * Oxtrope's value of a gradient at offset `t`, premultiplied: an offset below the one before counts as it,
 * pad outside the first and last stops, straight sRGB interpolation of components and alpha.
 */
function stopsAt(stops: readonly { offset: number; color: string }[], t: number): Px {
  let prev = 0;
  const s = stops.map((x, i) => {
    prev = i === 0 ? x.offset : Math.max(x.offset, prev);
    return { offset: prev, c: rgbaColor(x.color) };
  });
  const pm = (c: readonly number[]): Px => {
    const a = c[3] ?? 0;
    return [((c[0] ?? 0) / 255) * a, ((c[1] ?? 0) / 255) * a, ((c[2] ?? 0) / 255) * a, a];
  };
  const first = s[0];
  const last = s[s.length - 1];
  if (first === undefined || last === undefined) throw new Error("no stops");
  if (t <= first.offset) return pm(first.c);
  if (t >= last.offset) return pm(last.c);
  const i = Math.min(s.findLastIndex((x) => x.offset <= t), s.length - 2);
  const [a, b] = [s[i], s[i + 1]] as [{ offset: number; c: number[] }, { offset: number; c: number[] }];
  const f = (t - a.offset) / (b.offset - a.offset);
  return pm(a.c.map((v, k) => v + ((b.c[k] ?? 0) - v) * f));
}
/** The offset of a gradient at box point (x, y), and how far (px) the point is from where its offset is undefined. */
function offsetAt(fill: GradientFill, x: number, y: number): number {
  if ("from" in fill) {
    const [dx, dy] = [fill.to[0] - fill.from[0], fill.to[1] - fill.from[1]];
    return ((x - fill.from[0]) * dx + (y - fill.from[1]) * dy) / (dx * dx + dy * dy);
  }
  const [dx, dy] = [x - fill.center[0], y - fill.center[1]];
  if ("radius" in fill) return Math.hypot(dx, dy) / fill.radius;
  // Clockwise (y down) from straight up, less the start angle, over a turn.
  return ((((Math.atan2(dx, -dy) * 180) / Math.PI - fill.angle) % 360) + 360) % 360 / 360;
}

void test("Rect gradients: linear, radial and conic fills in Oxtrope's own forms draw Oxtrope's value at every pixel", darwin, (t) => {
  const dir = outDir();
  const r = ok(still(["Gradients", join(dir, "g.png"), "--transparent"]));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "g.png")));
  assert.deepEqual([png.width, png.height], [GRADIENT_CELL * GRADIENT_CELLS.length, GRADIENT_CELL]);
  const wrong: string[] = [];
  let worst = 0;
  let checked = 0;
  GRADIENT_CELLS.forEach((cell, i) => {
    for (let py = 0; py < GRADIENT_CELL; py++)
      for (let px = 0; px < GRADIENT_CELL; px++) {
        // The pixel center in the cell's box: the cell turns about its center.
        const [fx, fy] = [px + 0.5 - GRADIENT_CELL / 2, py + 0.5 - GRADIENT_CELL / 2];
        const a = ((cell.rotate ?? 0) * Math.PI) / 180;
        const [bx, by] = [GRADIENT_CELL / 2 + fx * Math.cos(a) + fy * Math.sin(a), GRADIENT_CELL / 2 - fx * Math.sin(a) + fy * Math.cos(a)];
        if (cell.stroke !== undefined && (bx < 4 || bx > 12 || by < 4 || by > 12)) continue;
        const fill = cell.fill;
        const off = offsetAt(fill, bx, by);
        if ("angle" in fill) {
          // A conic's center and its seam (where 0 meets 1) are left out.
          const d = Math.hypot(bx - fill.center[0], by - fill.center[1]);
          if (d < 2.5 || off < 0.015 || off > 0.985) continue;
        }
        if ((cell.edges ?? []).some((e) => Math.abs(off - e) < 0.02)) continue;
        const want = stopsAt(fill.stops, off);
        const got = premultiplied([...png.data.subarray((py * png.width + GRADIENT_CELL * i + px) * 4, (py * png.width + GRADIENT_CELL * i + px) * 4 + 4)]);
        const d = Math.max(...want.map((w, k) => Math.abs(w - (got[k] ?? 0)))) * 255;
        worst = Math.max(worst, d);
        checked++;
        if (d > 2) wrong.push(`cell ${String(i)} (${String(px)}, ${String(py)}): ${got.map((v) => (v * 255).toFixed(1)).join(",")}, expected ${want.map((v) => (v * 255).toFixed(1)).join(",")}`);
      }
  });
  assert.deepEqual(wrong.slice(0, 8), []);
  assert.ok(checked > 1000, `${String(checked)} pixels checked`);
  t.diagnostic(`largest difference: ${worst.toFixed(2)}/255 over ${String(checked)} px`);
});

// ---- COLRv1 sweep glyphs against Oxtrope's expected values ----

/** Oxtrope's own COLRv1 test font (`make-sweep.py`). */
const SWEEP_FONT = fileURLToPath(new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/sweep.ttf", import.meta.url));

const spreadAt = (spread: Spread, t: number): number => {
  if (spread === "pad") return Math.min(1, Math.max(0, t));
  if (spread === "repeat") return t - Math.floor(t);
  const m = t - 2 * Math.floor(t / 2);
  return m > 1 ? 2 - m : m;
};
/** An angle as the font stores it: F2DOT14 with the sweep's bias, `(value + 1) · 180°`. */
const f2dot14Angle = (deg: number): number => (Math.round((deg / 180 - 1) * 16384) / 16384) * 180 + 180;
/**
 * Oxtrope's premultiplied value (0–1) of a sweep glyph at font point (fx, fy) (y up), per the COLRv1 sweep rule: the
 * angle counter-clockwise from +x over one turn [0°, 360°), offset 0 at the start angle and 1 at the end, the spread
 * over the stops' own interval, straight sRGB interpolation (as the other COLR gradients through SVG).
 */
function sweepValue(g: SweepGlyph, fx0: number, fy: number): Px {
  const fx = g.mirrored ? 1000 - fx0 : fx0;
  const a = ((((Math.atan2(fy - 500, fx - 500) * 180) / Math.PI) % 360) + 360) % 360;
  const [start, end] = [f2dot14Angle(g.start), f2dot14Angle(g.end)];
  const t = (a - start) / (end - start);
  const first = g.stops[0]?.[0] ?? 0;
  const last = g.stops[g.stops.length - 1]?.[0] ?? 1;
  const u = first + spreadAt(g.spread, (t - first) / (last - first)) * (last - first);
  const i = Math.max(0, Math.min(g.stops.findLastIndex(([o]) => o <= u), g.stops.length - 2));
  const [[o0, c0], [o1, c1]] = [g.stops[i], g.stops[i + 1]] as [SweepGlyph["stops"][number], SweepGlyph["stops"][number]];
  const f = Math.min(1, Math.max(0, (u - o0) / (o1 - o0)));
  const c = c0.map((v, k) => v + ((c1[k] ?? 0) - v) * f);
  const alpha = c[3] ?? 0;
  return [(c[0] ?? 0) * alpha, (c[1] ?? 0) * alpha, (c[2] ?? 0) * alpha, alpha];
}

/**
 * The scene's `SweepGlyphs` (index.tsx): for row `row` (0 `Text`, 1 canvas) the largest difference (/255) from
 * Oxtrope's value at every pixel of each glyph's square (its 2 px anti-aliased edge, 6 px around the center and the
 * pixels where the value jumps within 1.2 px along the circle left out), and where the square was found.
 */
function sweepRow(png: { width: number; data: Uint8Array }, row: number): { worst: number[]; origins: string[]; checked: number } {
  const at = (x: number, y: number): number[] => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
  const worst: number[] = [];
  const origins: string[] = [];
  let checked = 0;
  SWEEP_GLYPHS.forEach((g, col) => {
    const [cx0, cy0] = [SWEEP_CELL * col, SWEEP_CELL * row];
    // The square: the inked bounding box of the cell (every glyph is at least half opaque everywhere).
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let y = cy0; y < cy0 + SWEEP_CELL; y++)
      for (let x = cx0; x < cx0 + SWEEP_CELL; x++)
        if ((at(x, y)[3] ?? 0) >= 128) [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
    origins.push(`${g.ch}: (${String(x0 - cx0)}, ${String(y0 - cy0)})–(${String(x1 - cx0)}, ${String(y1 - cy0)})`);
    const scale = 1000 / (x1 - x0);
    const value = (x: number, y: number): Px => sweepValue(g, (x - x0) * scale, (y1 - y) * scale);
    const [mx, my] = [(x0 + x1) / 2, (y0 + y1) / 2];
    const span = Math.abs(g.end - g.start) * ((g.stops[g.stops.length - 1]?.[0] ?? 1) - (g.stops[0]?.[0] ?? 0));
    const slope = (255 * (g.stops.length - 1)) / span;
    let w = 0;
    for (let y = y0 + 2; y < y1 - 2; y++)
      for (let x = x0 + 2; x < x1 - 2; x++) {
        const [px, py] = [x + 0.5, y + 0.5];
        const d = Math.hypot(px - mx, py - my);
        if (d < 6) continue;
        const a = Math.atan2(py - my, px - mx);
        const da = 1.2 / d;
        const lo = value(mx + d * Math.cos(a - da), my + d * Math.sin(a - da));
        const hi = value(mx + d * Math.cos(a + da), my + d * Math.sin(a + da));
        const jump = Math.max(...lo.map((v, k) => Math.abs((hi[k] ?? 0) - v))) * 255;
        if (jump > 2 * ((da * 180) / Math.PI) * slope * 1.05 + 1) continue;
        const want = value(px, py);
        const got = premultiplied(at(x, y));
        w = Math.max(w, ...want.map((v, k) => Math.abs(v - (got[k] ?? 0)) * 255));
        checked++;
      }
    worst.push(w);
  });
  return { worst, origins, checked };
}

void test("COLRv1 sweep glyphs in Text and canvas draw Oxtrope's value at every pixel (angles, pad/repeat/reflect, a mirror)", darwin, (t) => {
  const dir = outDir();
  const r = ok(still(["SweepGlyphs", join(dir, "s.png"), "--transparent"], { OX_SWEEP_FONT: SWEEP_FONT }));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "s.png")));
  const text = sweepRow(png, 0);
  const canvas = sweepRow(png, 1);
  t.diagnostic(`Text: ${text.origins.join("; ")}; largest differences ${text.worst.map((w) => w.toFixed(1)).join(", ")} over ${String(text.checked)} px`);
  assert.ok(text.checked > 7 * 5000, `${String(text.checked)} pixels checked`);
  assert.deepEqual(text.worst.filter((w) => w > 2), []);
  // Canvas `fillText`: the sweep as `createConicGradient` stops unrolled over the turn, the same check. The cap's
  // code 2 (more than 1024 stops) is packages/runtime/test/canvas-text.test.ts's, with Oxtrope's test font `colr.ttf`.
  t.diagnostic(`canvas: ${canvas.origins.join("; ")}; largest differences ${canvas.worst.map((w) => w.toFixed(1)).join(", ")} over ${String(canvas.checked)} px`);
  assert.ok(canvas.checked > 7 * 5000, `${String(canvas.checked)} pixels checked`);
  assert.deepEqual(canvas.worst.filter((w) => w > 2), []);
});

const COLR_FONT = fileURLToPath(new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/colr.ttf", import.meta.url));

// Colour glyphs in canvas as in `Text`: the colour glyphs of Oxtrope's own test font (COLRv0
// layers; COLRv1 linear, radial and sweep gradients with pad, repeat and reflect, a `multiply` composite, transformed
// layers; an `SVG ` document; an `sbix` PNG) drawn by canvas `fillText` under a rotated and scaled transform match the
// same glyph in `Text` under that transform. Per cell, pixel by pixel (premultiplied, /255) away from edges (where a
// pixel's 3 × 3 neighbourhood jumps by more than 40 in either image: the two rasterizers' anti-aliasing of an edge
// differs, measured up to 57), and the cell's summed colour within 0.5 % (the edges included).
void test("COLRv0, COLRv1, SVG and sbix glyphs in canvas match Text under a rotated and scaled transform", darwin, (t) => {
  const dir = outDir();
  const r = ok(still(["ColorGlyphs", join(dir, "c.png"), "--transparent"], { OX_COLR_FONT: COLR_FONT }));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "c.png")));
  assert.deepEqual([png.width, png.height], [COLOR_CELL * COLOR_GLYPHS.length, 2 * COLOR_CELL]);
  const at = (x: number, y: number): Px => premultiplied([...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)]);
  const C = COLOR_CELL;
  const wrong: string[] = [];
  COLOR_GLYPHS.forEach((ch, col) => {
    let worst = 0;
    let inked = 0;
    const sums = [0, 0];
    for (let y = 1; y < C - 1; y++) {
      for (let x = C * col + 1; x < C * col + C - 1; x++) {
        const [p, q] = [at(x, y), at(x, y + C)];
        sums[0] = (sums[0] ?? 0) + p.reduce((a, b) => a + b, 0);
        sums[1] = (sums[1] ?? 0) + q.reduce((a, b) => a + b, 0);
        let jump = 0;
        for (const row of [0, C])
          for (let dy = -1; dy <= 1; dy++)
            for (let dx = -1; dx <= 1; dx++) {
              const [a, b] = [at(x + dx, y + dy + row), at(x, y + row)];
              jump = Math.max(jump, ...a.map((v, k) => Math.abs(v - (b[k] ?? 0)) * 255));
            }
        if (jump > 40) continue;
        if (p[3] > 0) inked++;
        worst = Math.max(worst, ...p.map((v, k) => Math.abs(v - (q[k] ?? 0)) * 255));
      }
    }
    const mass = Math.abs((sums[1] ?? 0) - (sums[0] ?? 0)) / (sums[0] ?? 1);
    t.diagnostic(`${ch}: largest difference ${worst.toFixed(1)} over ${String(inked)} inked px, summed colour ${(100 * mass).toFixed(3)} %`);
    if (inked < 800 || worst > 10 || mass > 0.005) wrong.push(`${ch}: ${worst.toFixed(1)}, ${String(inked)} px, ${(100 * mass).toFixed(3)} %`);
  });
  assert.deepEqual(wrong, []);
});

// The bounded COLRv1 Porter-Duff composites draw their modes in `Text` and canvas (Oxtrope's expected pixels at the
// middle of the backdrop alone, the overlap and the source alone), the two rows the same; an outline before an
// overlapping COLR glyph is drawn under it in both.
void test("bounded COLRv1 Porter-Duff composites draw their modes in Text and canvas; an outline before a COLR glyph lies under it", darwin, () => {
  const dir = outDir();
  const r = ok(still(["ColorComposites", join(dir, "c.png"), "--transparent"], { OX_COLR_FONT: COLR_FONT }));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "c.png")));
  const at = (x: number, y: number): number[] => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
  const C = COMPOSITE_CELL;
  // Font units (y up) to the cell's px.
  const px = (col: number, row: number, u: number, v: number): number[] =>
    at(C * col + COMPOSITE_ORIGIN.x + Math.round(u / 10), C * row + COMPOSITE_ORIGIN.y - Math.round(v / 10));
  const [RED, BLUE, MAGENTA, NONE] = [[255, 0, 0, 255], [0, 0, 255, 255], [255, 0, 255, 255], [0, 0, 0, 0]];
  const expected: Record<string, number[][]> = {
    N: [RED, BLUE, NONE], O: [RED, RED, BLUE], P: [RED, NONE, NONE], Q: [RED, NONE, BLUE], R: [RED, MAGENTA, BLUE], S: [RED, RED, NONE],
  };
  const wrong: string[] = [];
  COMPOSITE_CASES.forEach((c, col) => {
    for (const row of [0, 1]) {
      const got = c.text === "oA"
        // The overlap of `o` (x 100..600) and `A` (from 400 with the spacing): A's red square on top.
        ? [px(col, row, 500, 200)]
        : [px(col, row, 250, 250), px(col, row, 500, 500), px(col, row, 750, 750)];
      const want = c.text === "oA" ? [RED] : expected[c.text] ?? [];
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${c.text} row ${String(row)}: ${JSON.stringify(got)} vs ${JSON.stringify(want)}`);
    }
  });
  assert.deepEqual(wrong, []);
  // The two rows alike, every pixel (the same coverage: no transform).
  let worst = 0;
  for (let y = 0; y < C; y++)
    for (let x = 0; x < png.width; x++) {
      const [p, q] = [at(x, y), at(x, y + C)];
      worst = Math.max(worst, ...p.map((v, k) => Math.abs(v - (q[k] ?? 0))));
    }
  assert.ok(worst <= 64, `largest difference ${String(worst)}`);
});

void test("a Text with an unbounded COLRv1 composite mode is code 2, not supported yet", darwin, () => {
  const r = still(["ColorRefused", join(outDir(), "r.png")], { OX_COLR_FONT: COLR_FONT });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /the text "I" in "BF COLR" has a colour glyph that uses the COLRv1 composite mode SrcIn, .*not supported yet in Text or canvas: the source's layer /);
});

// ---- Anisotropic thin strokes keep their coverage, in SVG and canvas ----

void test("strokes: a thin stroke under a non-uniform scale or a skew keeps its coverage at every offset, in SVG and canvas alike; an isolated group does not clip its widened joins", darwin, (t) => {
  const dir = outDir();
  const r = ok(still(["ThinStrokes", join(dir, "t.png"), "--transparent"]));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "t.png")));
  const [cw, ch] = THIN_CELL;
  const alpha = (x: number, y: number): number => (png.data[(y * png.width + x) * 4 + 3] ?? 0) / 255;
  // The alpha summed across the line in cell (k, row): down column `at`, or along row `at`.
  const coverage = (k: number, row: number, across: boolean, at: number): number => {
    let sum = 0;
    for (let i = 0; i < (across ? cw : ch); i++) sum += across ? alpha(cw * k + i, ch * row + at) : alpha(cw * k + at, ch * row + i);
    return sum;
  };
  // The premultiplied red share down the column (a gradient case): red over red plus blue.
  const redShare = (k: number, row: number, at: number): number => {
    let [red, blue] = [0, 0];
    for (let i = 0; i < ch; i++) {
      const p = (((ch * row + i) * png.width) + cw * k + at) * 4;
      red += png.data[p] ?? 0;
      blue += png.data[p + 2] ?? 0;
    }
    return red / (red + blue);
  };
  const wrong: string[] = [];
  let worst = 0;
  THIN_CASES.forEach((c, i) => {
    const tolerance = c.tolerance ?? 0.03;
    for (let k = 0; k < THIN_OFFSETS; k++) {
      const svg = coverage(k, i, c.row, c.at);
      const canvas = coverage(k, THIN_CASES.length + i, c.row, c.at);
      worst = Math.max(worst, Math.abs(svg - c.area), Math.abs(canvas - c.area));
      // Never dropped out, within the tolerance of the area the line covers, and the two renderers within it of each
      // other.
      if (!(svg > 0 && Math.abs(svg - c.area) <= tolerance)) wrong.push(`case ${String(i)} offset ${String(k)}: SVG ${svg.toFixed(4)}, area ${c.area.toFixed(4)}`);
      if (!(canvas > 0 && Math.abs(canvas - c.area) <= tolerance)) wrong.push(`case ${String(i)} offset ${String(k)}: canvas ${canvas.toFixed(4)}, area ${c.area.toFixed(4)}`);
      if (Math.abs(svg - canvas) > tolerance) wrong.push(`case ${String(i)} offset ${String(k)}: SVG ${svg.toFixed(4)} against canvas ${canvas.toFixed(4)}`);
      if (c.gradient === true) {
        // The gradient's red share at the column's centre, in both renderers.
        const want = 1 - (c.at + 0.5 - THIN_GRADIENT.x1) / (THIN_GRADIENT.x2 - THIN_GRADIENT.x1);
        for (const [name, row] of [["SVG", i], ["canvas", THIN_CASES.length + i]] as const) {
          const share = redShare(k, row, c.at);
          if (!(Math.abs(share - want) <= 0.05)) wrong.push(`case ${String(i)} offset ${String(k)}: ${name} red share ${share.toFixed(3)}, gradient ${want.toFixed(3)}`);
        }
      }
    }
  });
  assert.deepEqual(wrong.slice(0, 12), []);
  t.diagnostic(`largest difference from the area: ${worst.toFixed(4)} px`);
  // The isolated group: `<g opacity="0.5">` draws what the path draws alone at stroke-opacity 0.5, the widened miter
  // tip past the measured layer bounds (x ≥ 23 of the cell) included.
  const [gw, gh] = THIN_GROUP_CELL;
  const y0 = 2 * THIN_CASES.length * ch;
  const differ: string[] = [];
  let tip = 0;
  for (let y = 0; y < gh; y++)
    for (let x = 0; x < gw; x++) {
      const [a, b] = [Math.round(alpha(x, y0 + y) * 255), Math.round(alpha(gw + x, y0 + y) * 255)];
      if (Math.abs(a - b) > 2) differ.push(`(${String(x)}, ${String(y)}): grouped ${String(a)}, alone ${String(b)}`);
      if (x >= 23) tip = Math.max(tip, b);
    }
  assert.deepEqual(differ.slice(0, 8), []);
  assert.ok(tip > 0, "no ink past the measured layer bounds: the group case tests nothing");
});

void test("strokes: a thin Rect stroke widened past its box keeps its coverage at the edge of the run's SVG layer", darwin, () => {
  const dir = outDir();
  ok(still(["ThinRect", join(dir, "r.png"), "--transparent"]));
  const png = decodePng(readFileSync(join(dir, "r.png")));
  const alpha = (x: number, y: number): number => (png.data[(y * png.width + x) * 4 + 3] ?? 0) / 255;
  // Across each edge at its middle: 0.2 px of stroke (the box 4..12; widened, half a pixel of it outside the box).
  const across = [
    [0, 1, 2, 3, 4, 5, 6].reduce((s, x) => s + alpha(x, 8), 0),
    [9, 10, 11, 12, 13, 14, 15].reduce((s, x) => s + alpha(x, 8), 0),
    [0, 1, 2, 3, 4, 5, 6].reduce((s, y) => s + alpha(8, y), 0),
    [9, 10, 11, 12, 13, 14, 15].reduce((s, y) => s + alpha(8, y), 0),
  ];
  for (const got of across) assert.ok(Math.abs(got - 0.2) <= 0.02, `coverage across an edge ${got.toFixed(3)}, the stroke covers 0.2`);
  assert.ok(alpha(3, 8) > 0, "nothing outside the box: the widened stroke was clipped");
});

// ---- Perspective and the layer-break hint ----

/**
 * The inverse of a plane's map at output px (x, y): its box at (ox, oy), `p` the 9-number matrix about the box's
 * top-left corner; box px, or `null` where the plane lies behind the viewer (w ≤ 0).
 */
function unproject(p: readonly number[], ox: number, oy: number, x: number, y: number): [number, number] | null {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0, i = 1] = p;
  // The exact inverse (adjugate over the determinant): its w is 1 / the forward w.
  const det = a * (d * i - f * h) - c * (b * i - f * g) + e * (b * h - d * g);
  const X = x - ox;
  const Y = y - oy;
  const u = ((d * i - f * h) * X - (c * i - e * h) * Y + (c * f - e * d)) / det;
  const v = (-(b * i - f * g) * X + (a * i - e * g) * Y - (a * f - e * b)) / det;
  const w = ((b * h - d * g) * X - (a * h - c * g) * Y + (a * d - c * b)) / det;
  return w > 0 ? [u / w, v / w] : null;
}

/**
 * Each pixel of a plane scene against `regionAt` (box px → a straight colour, `null` transparent): a pixel whose
 * neighbourhood (its centre ± 1 px, 7 × 7 samples) lies in one region is that region's colour within 2.5/255; a pixel
 * near an edge (its AA) is left out. Returns the mismatches and the pixels checked per region.
 */
function planePixels(
  png: { width: number; height: number; data: Uint8Array }, x0: number, x1: number,
  regionOf: (x: number, y: number) => string, colours: Readonly<Record<string, Rgb | null>>,
): { wrong: string[]; checked: Map<string, number> } {
  const wrong: string[] = [];
  const checked = new Map<string, number>();
  const offsets = [-1, -0.5, 0, 0.5, 1, 1.5, 2];
  for (let y = 0; y < png.height; y++)
    for (let x = x0; x < x1; x++) {
      const regions = new Set(offsets.flatMap((dy) => offsets.map((dx) => regionOf(x + dx, y + dy))));
      if (regions.size !== 1) continue;
      const [region] = [...regions] as [string];
      const want = colours[region] ?? null;
      const got = [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)];
      const expected = want === null ? [0, 0, 0, 0] : [...want, 255];
      if (expected.some((v, k) => Math.abs(v - (got[k] ?? 0)) > 2.5))
        wrong.push(`(${String(x)}, ${String(y)}) ${region}: ${got.join(",")}, expected ${expected.join(",")}`);
      checked.set(region, (checked.get(region) ?? 0) + 1);
    }
  return { wrong, checked };
}

void test("perspective layers: a nearest strip samples each pixel at its inverse map; a solid behind the viewer is drawn only in front", darwin, () => {
  const dir = outDir();
  ok(still(["Perspective", join(dir, "p.png"), "--transparent"]));
  const png = decodePng(readFileSync(join(dir, "p.png")));
  // Cell 0: the strip's texel under the sample point (box 40 × 24 at (2, 4)).
  const strip = (x: number, y: number): string => {
    const b = unproject(PERSPECTIVE_TILT, 2, 4, x, y);
    if (b === null || b[0] < 0 || b[0] >= 40 || b[1] < 0 || b[1] >= 24) return "none";
    return ["red", "green", "blue", "white"][Math.floor(b[0] / 10)] ?? "none";
  };
  const colours = { red: RED, green: GREEN, blue: [0, 0, 255], white: [255, 255, 255], none: null, magenta: [200, 40, 160] } as const;
  const cell0 = planePixels(png, 0, 48, strip, colours);
  assert.deepEqual(cell0.wrong.slice(0, 8), []);
  for (const c of ["red", "green", "blue", "white", "none"]) assert.ok((cell0.checked.get(c) ?? 0) >= 6, `${c}: ${String(cell0.checked.get(c))} px checked`);
  // Perspective, not an affine guess: the pixel at (14, 10) samples the card's px 16.7 (green); a strip spaced evenly
  // over the projected card (0 … 22.2 px wide) would put it at px 22.5 (blue).
  assert.deepEqual([...png.data.subarray((10 * 96 + 14) * 4, (10 * 96 + 14) * 4 + 4)], [0, 255, 0, 255]);
  // Cell 1: magenta in front of the viewer (box 40 × 20 at (52, 4)), nothing of the part behind.
  const behind = (x: number, y: number): string => {
    const b = unproject(PERSPECTIVE_BEHIND, 52, 4, x, y);
    return b !== null && b[0] >= 0 && b[0] < 40 && b[1] >= 0 && b[1] < 20 ? "magenta" : "none";
  };
  const cell1 = planePixels(png, 48, 96, behind, colours);
  assert.deepEqual(cell1.wrong.slice(0, 8), []);
  assert.ok((cell1.checked.get("magenta") ?? 0) >= 200 && (cell1.checked.get("none") ?? 0) >= 100, JSON.stringify([...cell1.checked]));
  // The card reaches the frame's right edge: its far part is foreshortened without end.
  assert.equal(png.data[(12 * 96 + 95) * 4 + 3], 255);
});

void test("a perspective group: one document of the plane, a solid under the plane's clip, a hinted Svg, every pixel off the edges", darwin, () => {
  const dir = outDir();
  const dump = join(dir, "dump");
  ok(still(["PerspectiveGroup", join(dir, "g.png"), "--transparent", `--dump-layers=${dump}`]));
  const png = decodePng(readFileSync(join(dir, "g.png")));
  const region = (x: number, y: number): string => {
    const b = unproject(PERSPECTIVE_GROUP, 8, 6, x, y);
    if (b === null) return "none";
    const [bx, by] = b;
    if (bx < 0 || bx >= 48 || by < 0 || by >= 28) return "none";
    if (bx >= 4 && bx < 12 && by >= 4 && by < 12) return "white";
    if (bx >= 28 && by >= 14) return "green";
    return bx < 24 ? "blue" : "orange";
  };
  const colours = { none: null, white: [255, 255, 255], green: [30, 200, 60], blue: [40, 80, 200], orange: [200, 120, 40] } as const;
  const { wrong, checked } = planePixels(png, 0, 64, region, colours);
  assert.deepEqual(wrong.slice(0, 8), []);
  for (const c of Object.keys(colours)) assert.ok((checked.get(c) ?? 0) >= 6, `${c}: ${String(checked.get(c))} px checked`);
  // The layers: the plane's document, the solid in perspective under the plane's clip, the hinted document.
  const packet = JSON.parse(readFileSync(join(dump, "0", "packet.json"), "utf8")) as {
    layers: { kind: string; box_transform: number[]; box_w?: number[]; raster_size?: number[]; clip: { w?: number[] }[] }[];
  };
  assert.deepEqual(packet.layers.map((l) => [l.kind, l.box_w !== undefined, l.raster_size !== undefined, l.clip.map((c) => c.w !== undefined)]), [
    ["Svg", true, true, []], ["Solid", true, false, [true]], ["Svg", true, true, []],
  ]);
});

void test("the layer-break hint: the static documents around a moving element keep their bytes, so they are not rasterized again", darwin, () => {
  /** The raster keys (the document and its raster size, as the raster cache keys them) of each frame's documents. */
  const keys = (hint: boolean): string[][] => {
    const dir = outDir();
    const dump = join(dir, "dump");
    ok(still(["LayerHint", join(dir, "{frame}.png"), "--frames=0-3", `--props=${JSON.stringify({ hint })}`, `--dump-layers=${dump}`]));
    return [0, 1, 2, 3].map((f) => {
      const packet = JSON.parse(readFileSync(join(dump, String(f), "packet.json"), "utf8")) as {
        layers: { kind: string; svg?: string; dst_rect: number[]; raster_size?: number[] }[];
      };
      return packet.layers.filter((l) => l.kind === "Svg").map((l) =>
        `${readFileSync(join(dump, String(f), l.svg ?? ""), "utf8")}|${JSON.stringify(l.raster_size ?? l.dst_rect.slice(2).map(Math.round))}`);
    });
  };
  /** Per frame after the first, the documents no earlier frame had: what the raster thread draws again. */
  const fresh = (frames: string[][]): number[] => {
    const seen = new Set<string>();
    return frames.map((f) => f.filter((k) => {
      const n = !seen.has(k);
      seen.add(k);
      return n;
    }).length).slice(1);
  };
  const plain = keys(false);
  const hinted = keys(true);
  // Without the hint: one document, new every frame. With it: three, of which only the moving one is new.
  assert.deepEqual(plain.map((f) => f.length), [1, 1, 1, 1]);
  assert.deepEqual(hinted.map((f) => f.length), [3, 3, 3, 3]);
  assert.deepEqual(fresh(plain), [1, 1, 1]);
  assert.deepEqual(fresh(hinted), [1, 1, 1]);
  // The new document of a hinted frame is the moving square's (8 × 8 px), not the merged one's.
  for (let f = 1; f < 4; f++) {
    assert.equal(hinted[f]?.[0], hinted[0]?.[0]);
    assert.equal(hinted[f]?.[2], hinted[0]?.[2]);
    assert.notEqual(hinted[f]?.[1], hinted[0]?.[1]);
  }
});

// ---- Text with styled runs, and queryText as its first user ----

const RUNS_FONT = fileURLToPath(new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/runs.ttf", import.meta.url));
const RUNS_TALL_FONT = fileURLToPath(new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/runs-tall.ttf", import.meta.url));

/** A TrueType file's tables as the test reads them, apart from the engine: `head`, `hhea`, `hmtx` and a format 4 `cmap`. */
function fontTables(file: string): { upem: number; ascent: number; descent: number; advance(gid: number): number; gid(c: string): number } {
  const b = readFileSync(file);
  const tables = new Map<string, number>();
  for (let i = 0; i < b.readUInt16BE(4); i++) tables.set(b.toString("latin1", 12 + 16 * i, 16 + 16 * i), b.readUInt32BE(20 + 16 * i));
  const at = (tag: string): number => tables.get(tag) ?? assert.fail(`no ${tag}`);
  const head = at("head");
  const hhea = at("hhea");
  const hmtx = at("hmtx");
  const metrics = b.readUInt16BE(hhea + 34);
  const cmap = at("cmap");
  let sub = -1;
  for (let i = 0; i < b.readUInt16BE(cmap + 2); i++) {
    const o = cmap + b.readUInt32BE(cmap + 8 + 8 * i);
    if (b.readUInt16BE(o) === 4) sub = o;
  }
  assert.ok(sub >= 0, "a format 4 cmap");
  const segs = b.readUInt16BE(sub + 6) / 2;
  const gid = (c: string): number => {
    const cp = c.codePointAt(0) ?? 0;
    for (let k = 0; k < segs; k++) {
      const end = b.readUInt16BE(sub + 14 + 2 * k);
      const start = b.readUInt16BE(sub + 16 + 2 * segs + 2 * k);
      if (cp < start || cp > end) continue;
      const delta = b.readInt16BE(sub + 16 + 4 * segs + 2 * k);
      const rangeAt = sub + 16 + 6 * segs + 2 * k;
      const range = b.readUInt16BE(rangeAt);
      if (range === 0) return (cp + delta) & 0xffff;
      const g = b.readUInt16BE(rangeAt + range + 2 * (cp - start));
      return g === 0 ? 0 : (g + delta) & 0xffff;
    }
    return 0;
  };
  return {
    upem: b.readUInt16BE(head + 18), ascent: b.readInt16BE(hhea + 4), descent: b.readInt16BE(hhea + 6),
    advance: (g) => b.readUInt16BE(hmtx + 4 * Math.min(g, metrics - 1)), gid,
  };
}

void test("Text with styled runs draws each glyph where the font tables and Oxtrope's line rule put it; queryText marks each cluster under it", darwin, (t) => {
  const dir = outDir();
  const r = ok(still(["TextRuns", join(dir, "r.png"), "--transparent"], { OX_RUNS_FONT: RUNS_FONT, OX_RUNS_TALL_FONT: RUNS_TALL_FONT }));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "r.png")));
  const px = (x: number, y: number): string => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)].join(",");
  const [runs, tall] = [fontTables(RUNS_FONT), fontTables(RUNS_TALL_FONT)];
  // The ligature f_i is glyph 6 (make-runs.py's glyph order); every other glyph by the cmap.
  const F_I = 6;
  /** A glyph: its font, size, glyph and color; the advance in px from `hmtx`. */
  /** `extra`: px after the glyph's `hmtx` advance (a kerning pair, letter spacing). */
  interface G { font: typeof runs; size: number; gid: number; color: string; extra: number }
  const g = (font: typeof runs, size: number, c: string, color: string, extra = 0): G =>
    ({ font, size, gid: c === "fi" ? F_I : font.gid(c), color, extra });
  const adv = (x: G): number => (x.font.advance(x.gid) * x.size) / x.font.upem;
  /** A font's box above and below the baseline in its line height (ascent and descent from `hhea`, half the leading each side). */
  const box = (font: typeof runs, size: number, lh: number): [number, number] => {
    const [a, d] = [(font.ascent * size) / font.upem, (-font.descent * size) / font.upem];
    return [a + (lh - a - d) / 2, d + (lh - a - d) / 2];
  };
  const RED = "255,0,0,255";
  const BLUE = "0,0,255,255";
  const BLACK = "0,0,0,255";
  const GREEN = "0,255,0,255";
  // Each line: the frame x of its visual start, its baseline in the frame, its glyphs. Line heights: the Text's 20 px
  // font 24 (1.2 × 20, the strut), a run's own size × 1.2 (the Text sets no line height).
  const [t1, t2, t3, t4, t5] = RUNS_TEXTS;
  assert.ok(t1 !== undefined && t2 !== undefined && t3 !== undefined && t4 !== undefined && t5 !== undefined);
  const strut = box(runs, 20, 24);
  const line1 = [g(runs, 20, "a", RED), g(runs, 20, "b", RED), g(tall, 10, "a", BLUE), g(tall, 10, "b", BLUE), g(runs, 20, " ", BLACK), g(runs, 20, "fi", BLACK)];
  const above1 = Math.max(strut[0], box(tall, 10, 12)[0]);
  // Wrapped at 60 px and centred in it: "aa" alone on the first line (the space before the break dropped), the word
  // "bba" across two runs whole on the second, whose box grows by the 30 px run's.
  const line2a = [g(runs, 20, "a", RED), g(runs, 20, "a", RED)];
  const line2b = [g(tall, 30, "b", BLUE), g(tall, 30, "b", BLUE), g(runs, 20, "a", RED)];
  const width = (gs: G[]): number => gs.reduce((w, x) => w + adv(x) + x.extra, 0);
  // `A V` across a font change unkerned, across a color change kerned by −100 units (2 px at 20 px); "a a" with
  // 5 px letter spacing after each cluster but the last, on one line at `wrap: 43`.
  const KERN = (-100 * 20) / runs.upem;
  const line3 = [g(runs, 20, "A", RED), g(tall, 10, "V", BLUE)];
  const line4 = [g(runs, 20, "A", RED, KERN), g(runs, 20, "V", BLUE)];
  const line5 = [g(runs, 20, "a", BLACK, 5), g(runs, 20, " ", BLACK, 5), g(runs, 20, "a", BLACK)];
  const tallBox = box(tall, 30, 36);
  const lines = [
    { x: t1.x, baseline: t1.y + above1, glyphs: line1 },
    { x: t2.x + 30 - width(line2a) / 2, baseline: t2.y + strut[0], glyphs: line2a },
    { x: t2.x + 30 - width(line2b) / 2, baseline: t2.y + strut[0] + strut[1] + Math.max(strut[0], tallBox[0]), glyphs: line2b },
    { x: t3.x, baseline: t3.y + Math.max(strut[0], box(tall, 10, 12)[0]), glyphs: line3 },
    { x: t4.x, baseline: t4.y + strut[0], glyphs: line4 },
    { x: t5.x, baseline: t5.y + strut[0], glyphs: line5 },
  ];
  t.diagnostic(lines.map((l) => `line at x ${l.x.toFixed(2)}, baseline ${l.baseline.toFixed(2)}`).join("; "));
  const wrong: string[] = [];
  let checked = 0;
  for (const l of lines) {
    let x = l.x;
    for (const [k, glyph] of l.glyphs.entries()) {
      const a = adv(glyph);
      const unit = glyph.size / glyph.font.upem;
      // The next glyph's box starts here (a kerning pair can pull it into this one's, which it then covers).
      const next = l.glyphs[k + 1];
      const nextBox = next === undefined ? Infinity : x + a + glyph.extra + (20 * next.size) / next.font.upem;
      // Inside the glyph's box (20 units in from each side, up to 500 units), 1 px in from its edges.
      if (glyph.gid !== glyph.font.gid(" ")) {
        for (const [gx = 0, gy = 0] of [[x + 20 * unit + 1, l.baseline - 1], [x + a - 20 * unit - 1, l.baseline - 500 * unit + 1], [x + a / 2, l.baseline - 250 * unit]]) {
          if (gx >= nextBox - 1) continue;
          const got = px(Math.floor(gx), Math.floor(gy));
          checked++;
          if (got !== glyph.color) wrong.push(`glyph ${String(glyph.gid)} at (${String(gx)}, ${String(gy)}): ${got}, want ${glyph.color}`);
        }
        // Clear just outside its box: above it and in the gap after it.
        const above = px(Math.floor(x + a / 2), Math.floor(l.baseline - 500 * unit - 1.5));
        if (above !== "0,0,0,0") wrong.push(`above glyph ${String(glyph.gid)}: ${above}`);
      }
      // The query's bar under the cluster: green from 1 px below the baseline for MARK_H px, as wide as the advance.
      const mark = px(Math.floor(x + a / 2), Math.floor(l.baseline + 1 + MARK_H / 2));
      checked++;
      if (mark !== GREEN) wrong.push(`mark of glyph ${String(glyph.gid)} at x ${String(x + a / 2)}: ${mark}`);
      x += a + glyph.extra;
    }
    // The bar ends with the line's last advance.
    const after = px(Math.ceil(x + 1), Math.floor(l.baseline + 1 + MARK_H / 2));
    if (after !== "0,0,0,0") wrong.push(`after the line at x ${String(x)}: ${after}`);
  }
  // "aab" with −27 px spacing, centred in its 150 px box: advances −15, −15 (each "a" 12 − 27) and 14 (b, the
  // last, unspaced) from the pen's start, so the glyphs lie at 0, −15 and −30 and the advances span −30..0. Text draws a
  // line as an SVG chunk anchored by that extent (SVG 2): 30 px centred at 75 puts the pen's start at 90.
  const t6 = RUNS_TEXTS[5];
  assert.ok(t6 !== undefined);
  const base6 = t6.y + strut[0];
  const u = 20 / runs.upem;
  for (const [x, c, w] of [[90, "a", -15], [75, "a", -15], [60, "b", 14]] as const) {
    const gx = t6.x + x;
    const a = runs.advance(runs.gid(c)) * u;
    for (const [qx = 0, qy = 0] of [[gx + 20 * u + 1, base6 - 1], [gx + a - 20 * u - 1, base6 - 500 * u + 1], [gx + a / 2, base6 - 250 * u]]) {
      const got = px(Math.floor(qx), Math.floor(qy));
      checked++;
      if (got !== BLACK) wrong.push(`line 6 glyph ${c} at (${String(qx)}, ${String(qy)}): ${got}`);
    }
    // The query's bar under its advance (left of the cluster's x for a negative one).
    const mark = px(Math.floor(gx + w / 2), Math.floor(base6 + 1 + MARK_H / 2));
    checked++;
    if (mark !== GREEN) wrong.push(`line 6 mark of ${c} at ${String(gx)}: ${mark}`);
  }
  // Clear outside the boxes (b 70.4..83.6, a 85.4..96.6, a 100.4..111.6 in the frame): before, between and after them.
  for (const x of [69.5, 84.5, 98.5, 112.5]) {
    const got = px(Math.floor(x), Math.floor(base6 - 250 * u));
    if (got !== "0,0,0,0") wrong.push(`line 6 between the glyphs at x ${String(x)}: ${got}`);
  }
  assert.deepEqual(wrong, []);
  assert.ok(checked > 40);
});

void test("Text with styled runs in a WOFF and a WOFF2 face, queryText included, gives the PNG bytes of the TrueType face", darwin, () => {
  const dir = outDir();
  const bytes = (font: string, name: string): Buffer => {
    const r = ok(still(["TextRuns", join(dir, name), "--transparent"], { OX_RUNS_FONT: font, OX_RUNS_TALL_FONT: RUNS_TALL_FONT }));
    assert.doesNotMatch(r.stderr, /warning/);
    return readFileSync(join(dir, name));
  };
  const ttf = bytes(RUNS_FONT, "ttf.png");
  for (const ext of ["woff", "woff2"]) assert.ok(bytes(RUNS_FONT.replace(/\.ttf$/, `.${ext}`), `${ext}.png`).equals(ttf), ext);
});

// ---- Text as outline paths, and variable-font axes beyond `wght` ----

const AXES_FONT = fileURLToPath(new URL("../../../crates/oxtrope-compositor/src/fonts/testdata/axes.ttf", import.meta.url));

void test("a Text turned into Svg paths by textPaths draws as the Text, pixel for pixel, past its box too in an Svg over the paths' bounds (runs, a fallback face, variation axes, a shadow, alignment)", darwin, () => {
  const dir = outDir();
  const r = ok(still(["TextPaths", join(dir, "p.png"), "--transparent"], { OX_AXES_FONT: AXES_FONT, OX_RUNS_FONT: RUNS_FONT }));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "p.png")));
  const shift = PATHS_CELL.w + PATHS_GAP;
  const at = (x: number, y: number): number => (y * png.width + x) * 4;
  let inked = 0;
  let past = 0;
  const wrong: string[] = [];
  // The left half of the frame (the left column, and what its texts draw past their cells) against the same pixels
  // `shift` px to the right.
  assert.equal(png.width, 2 * shift);
  for (let y = 0; y < png.height; y++)
    for (let x = 0; x < shift; x++) {
      const a = png.data.subarray(at(x, y), at(x, y) + 4);
      const b = png.data.subarray(at(x + shift, y), at(x + shift, y) + 4);
      if (a[3] !== 0) inked++;
      if (a[3] !== 0 && x < Math.floor(PATHS_ORIGIN.x)) past++;
      if (a.join(",") !== b.join(",") && wrong.length < 10) wrong.push(`(${String(x)}, ${String(y)}): Text ${[...a].join(",")}, paths ${[...b].join(",")}`);
    }
  assert.deepEqual(wrong, []);
  // The texts draw, the shadows included, and the third past its cell's left edge (its glyphs and shadow).
  assert.ok(inked > 2000, `${String(inked)} inked px`);
  assert.ok(past > 300, `${String(past)} px past the cells`);
  assert.equal(PATHS_TEXTS.length, 3);
});

void test("textPaths of a colour glyph is code 2, not supported yet", darwin, () => {
  const r = still(["TextPathsColor", join(outDir(), "c.png")], { OX_COLR_FONT: COLR_FONT });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /textPaths: the text "A" has a colour glyph .*not supported yet, draw the text with a Text/);
});

/** A font file's bytes, its tables' offsets and its `fvar` axes at `at`, each normalized to [-1, 1] (no `avar`). */
function variedFont(file: string, at: Readonly<Record<string, number>>): { b: Buffer; table: (tag: string) => number; axes: number[] } {
  const b = readFileSync(file);
  const tables = new Map<string, number>();
  for (let i = 0; i < b.readUInt16BE(4); i++) tables.set(b.toString("latin1", 12 + 16 * i, 16 + 16 * i), b.readUInt32BE(20 + 16 * i));
  const table = (tag: string): number => tables.get(tag) ?? assert.fail(`no ${tag}`);
  assert.equal(tables.has("avar"), false, "no avar: normalized coordinates are linear");
  // fvar: the axes in order, each coordinate normalized to [-1, 1] about its default.
  const fvar = table("fvar");
  const axes: number[] = [];
  for (let i = 0; i < b.readUInt16BE(fvar + 8); i++) {
    const o = fvar + b.readUInt16BE(fvar + 4) + i * b.readUInt16BE(fvar + 10);
    const tag = b.toString("latin1", o, o + 4);
    const [min, def, max] = [b.readInt32BE(o + 4) / 65536, b.readInt32BE(o + 8) / 65536, b.readInt32BE(o + 12) / 65536];
    const v = Math.min(max, Math.max(min, at[tag] ?? def));
    axes.push(v < def ? (v - def) / (def - min) : v > def ? (v - def) / (max - def) : 0);
  }
  return { b, table, axes };
}

/**
 * A variable font's ascent at `at`, read from its tables apart from the engine: OS/2 `sTypoAscender` (the font sets
 * `USE_TYPO_METRICS`) plus the MVAR `hasc` delta (the item variation store's regions and delta sets).
 */
function variedAscent(file: string, at: Readonly<Record<string, number>>): number {
  const { b, table, axes } = variedFont(file, at);
  const os2 = table("OS/2");
  assert.ok((b.readUInt16BE(os2 + 62) & 0x80) !== 0, "USE_TYPO_METRICS");
  const ascent = b.readInt16BE(os2 + 68);
  const mvar = table("MVAR");
  const size = b.readUInt16BE(mvar + 6);
  let record = -1;
  for (let i = 0; i < b.readUInt16BE(mvar + 8); i++)
    if (b.toString("latin1", mvar + 12 + i * size, mvar + 16 + i * size) === "hasc") record = mvar + 12 + i * size;
  if (record < 0) return ascent;
  const [outer, inner] = [b.readUInt16BE(record + 4), b.readUInt16BE(record + 6)];
  const store = mvar + b.readUInt16BE(mvar + 10);
  const regions = store + b.readUInt32BE(store + 2);
  const axisCount = b.readUInt16BE(regions);
  const data = store + b.readUInt32BE(store + 8 + 4 * outer);
  const words = b.readUInt16BE(data + 2);
  assert.equal(words & 0x8000, 0, "16-bit word deltas");
  const indexes = Array.from({ length: b.readUInt16BE(data + 4) }, (_, i) => b.readUInt16BE(data + 6 + 2 * i));
  const rowSize = 2 * words + (indexes.length - words);
  let row = data + 6 + 2 * indexes.length + inner * rowSize;
  let delta = 0;
  indexes.forEach((r, k) => {
    const d = k < words ? b.readInt16BE(row) : b.readInt8(row);
    row += k < words ? 2 : 1;
    let scalar = 1;
    for (let i = 0; i < axisCount; i++) {
      const o = regions + 4 + 6 * (r * axisCount + i);
      const [s0, p, e0] = [b.readInt16BE(o) / 16384, b.readInt16BE(o + 2) / 16384, b.readInt16BE(o + 4) / 16384];
      const c = axes[i] ?? 0;
      if (p === 0 || c === p) continue;
      if (c <= s0 || c >= e0) scalar = 0;
      else scalar *= c < p ? (c - s0) / (p - s0) : (e0 - c) / (e0 - p);
    }
    delta += scalar * d;
  });
  return ascent + delta;
}

/**
 * A simple TrueType glyph's points at a variation instance, read from the font's tables apart from the engine: `fvar`
 * (the axes, normalized without `avar`), `glyf`/`loca` (the default outline), `hmtx` (the default advance) and `gvar`
 * (each tuple's deltas, the four phantom points included; packed points and deltas, shared and private).
 */
function variedGlyph(file: string, gid: number, at: Readonly<Record<string, number>>): { points: [number, number][]; advance: number } {
  const { b, table, axes } = variedFont(file, at);
  // glyf: the default points of a simple glyph.
  const head = table("head");
  const long = b.readInt16BE(head + 50) === 1;
  const loca = table("loca");
  const g = table("glyf") + (long ? b.readUInt32BE(loca + 4 * gid) : 2 * b.readUInt16BE(loca + 2 * gid));
  const contours = b.readInt16BE(g);
  assert.ok(contours > 0, "a simple glyph with an outline");
  const n = b.readUInt16BE(g + 10 + 2 * (contours - 1)) + 1;
  let o = g + 10 + 2 * contours;
  o += 2 + b.readUInt16BE(o);
  const flags: number[] = [];
  while (flags.length < n) {
    const f = b.readUInt8(o++);
    flags.push(f);
    if (f & 8) for (let k = b.readUInt8(o++); k > 0; k--) flags.push(f);
  }
  const coords = (short: number, same: number): number[] => {
    let v = 0;
    return flags.map((f) => {
      if (f & short) v += (f & same ? 1 : -1) * b.readUInt8(o++);
      else if (!(f & same)) { v += b.readInt16BE(o); o += 2; }
      return v;
    });
  };
  const xs = coords(2, 16);
  const ys = coords(4, 32);
  const hmtx = table("hmtx");
  const advance = b.readUInt16BE(hmtx + 4 * gid);
  const xMin = b.readInt16BE(g + 2);
  const lsb = b.readInt16BE(hmtx + 4 * gid + 2);
  // The points with the four phantom points (origin, advance, top, bottom).
  const pts: [number, number][] = xs.map((x, i) => [x, ys[i] ?? 0]);
  pts.push([xMin - lsb, 0], [xMin - lsb + advance, 0], [0, 0], [0, 0]);
  // gvar: each tuple's scalar at `axes`, times its deltas.
  const gvar = table("gvar");
  const axisCount = b.readUInt16BE(gvar + 4);
  const shared = gvar + b.readUInt32BE(gvar + 8);
  const longOffsets = (b.readUInt16BE(gvar + 14) & 1) === 1;
  const offset = (i: number): number => (longOffsets ? b.readUInt32BE(gvar + 20 + 4 * i) : 2 * b.readUInt16BE(gvar + 20 + 2 * i));
  const data = gvar + b.readUInt32BE(gvar + 16) + offset(gid);
  const out = pts.map(([x, y]) => [x, y] as [number, number]);
  if (offset(gid + 1) === offset(gid)) return { points: out.slice(0, n), advance };
  const f2 = (at: number): number => b.readInt16BE(at) / 16384;
  const count = b.readUInt16BE(data);
  let serial = data + b.readUInt16BE(data + 2);
  const points = (): number[] | null => {
    let c = b.readUInt8(serial++);
    if (c === 0) return null;
    if (c & 0x80) c = ((c & 0x7f) << 8) | b.readUInt8(serial++);
    const list: number[] = [];
    let last = 0;
    while (list.length < c) {
      const ctl = b.readUInt8(serial++);
      for (let k = (ctl & 0x7f) + 1; k > 0; k--) {
        last += ctl & 0x80 ? b.readUInt16BE((serial += 2) - 2) : b.readUInt8(serial++);
        list.push(last);
      }
    }
    return list;
  };
  const deltas = (k: number): number[] => {
    const list: number[] = [];
    while (list.length < k) {
      const ctl = b.readUInt8(serial++);
      for (let j = (ctl & 0x3f) + 1; j > 0; j--)
        list.push(ctl & 0x80 ? 0 : ctl & 0x40 ? b.readInt16BE((serial += 2) - 2) : b.readInt8(serial++));
    }
    return list;
  };
  const sharedPoints = count & 0x8000 ? points() : null;
  let header = data + 4;
  for (let t = 0; t < (count & 0x0fff); t++) {
    const size = b.readUInt16BE(header);
    const index = b.readUInt16BE(header + 2);
    header += 4;
    let peak: number[];
    if (index & 0x8000) {
      peak = Array.from({ length: axisCount }, (_, i) => f2(header + 2 * i));
      header += 2 * axisCount;
    } else peak = Array.from({ length: axisCount }, (_, i) => f2(shared + 2 * (axisCount * (index & 0x0fff) + i)));
    let start: number[] | null = null;
    let end: number[] | null = null;
    if (index & 0x4000) {
      start = Array.from({ length: axisCount }, (_, i) => f2(header + 2 * i));
      end = Array.from({ length: axisCount }, (_, i) => f2(header + 2 * (axisCount + i)));
      header += 4 * axisCount;
    }
    const next = serial + size;
    const own = index & 0x2000 ? points() : sharedPoints;
    const which = own ?? pts.map((_, i) => i);
    const dx = deltas(which.length);
    const dy = deltas(which.length);
    serial = next;
    let scalar = 1;
    peak.forEach((p, i) => {
      const c = axes[i] ?? 0;
      if (p === 0) return;
      const [s0, e0] = start !== null && end !== null ? [start[i] ?? 0, end[i] ?? 0] : [Math.min(0, p), Math.max(0, p)];
      if (c < s0 || c > e0) scalar = 0;
      else if (c === p) scalar *= 1;
      else scalar *= c < p ? (c - s0) / (p - s0) : (e0 - c) / (e0 - p);
    });
    if (scalar === 0) continue;
    assert.equal(own, null, "every point has a delta (make-axes.py builds without IUP)");
    which.forEach((pi, k) => {
      const p = out[pi] as [number, number];
      p[0] += scalar * (dx[k] ?? 0);
      p[1] += scalar * (dy[k] ?? 0);
    });
  }
  const phantom0 = out[n] as [number, number];
  const phantom1 = out[n + 1] as [number, number];
  return { points: out.slice(0, n), advance: phantom1[0] - phantom0[0] };
}

void test("a variation axis beyond wght changes the glyphs and the ascent as the font's tables declare (wdth, a custom axis with an MVAR delta, slnt over italic; Text, its runs and queryText)", darwin, (t) => {
  const dir = outDir();
  const r = ok(still(["TextAxes", join(dir, "a.png"), "--transparent"], { OX_AXES_FONT: AXES_FONT }));
  assert.doesNotMatch(r.stderr, /warning/);
  const png = decodePng(readFileSync(join(dir, "a.png")));
  const px = (x: number, y: number): string => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4)].join(",");
  const font = fontTables(AXES_FONT);
  const unit = AXES_SIZE / font.upem;
  // The ascent at the axes from OS/2 and MVAR: 900 units, 1200 at TALL 100 (make-axes.py).
  assert.deepEqual([variedAscent(AXES_FONT, {}), variedAscent(AXES_FONT, { TALL: 100 }), variedAscent(AXES_FONT, { TALL: 50 })], [900, 1200, 1050]);
  // Each font's box (its ascent at its axes and the descent, 300 units, with half its 1.2 em line height's leading above
  // and below); a line's baseline is the largest ascent-and-half-leading of its fonts below its top (one font: the
  // central baseline, the same).
  const baselineOf = (row: number, axes: readonly Readonly<Record<string, number>>[]): number =>
    row * AXES_ROW + Math.max(...axes.map((a) => {
      const ascent = variedAscent(AXES_FONT, a);
      return (ascent + (1.2 * font.upem - ascent + font.descent) / 2) * unit;
    }));
  const wrong: string[] = [];
  let checked = 0;
  const differs = new Set<string>();
  AXES_EXPECTED.forEach((glyphs, row) => {
    const varied = glyphs.map((g) => ({ ...g, ...variedGlyph(AXES_FONT, font.gid(g.c), { wdth: g.wdth, TALL: g.TALL, slnt: g.slnt }) }));
    const width = varied.reduce((w, g) => w + g.advance * unit, 0);
    const align = AXES_TEXTS[row]?.align ?? "left";
    let x = align === "center" ? AXES_W / 2 - width / 2 : 0;
    const base = baselineOf(row, varied.map((g) => ({ wdth: g.wdth, TALL: g.TALL, slnt: g.slnt })));
    for (const g of varied) {
      // The box's bottom and top edges (a parallelogram where `slnt` leans its top edge right).
      const ys = g.points.map((p) => p[1]);
      const high = Math.max(...ys);
      const edge = (y: number): [number, number] => {
        const xs = g.points.filter((p) => p[1] === y).map((p) => p[0]);
        return [x + Math.min(...xs) * unit, x + Math.max(...xs) * unit];
      };
      const [x0, x1] = edge(0);
      const [t0, t1] = edge(high);
      const top = base - high * unit;
      differs.add(`${g.c}:${String(x1 - x0)}x${String(base - top)}+${String(t0 - x0)}`);
      // Inside the box, in from each corner; clear outside it (left, right, above). A slanted edge moves 0.2 px a px of
      // height here, so the checks keep 2 px from it.
      const m = t0 === x0 ? 1 : 2;
      for (const [qx, qy, want] of [
        [x0 + m, base - 1, "0,0,0,255"], [x1 - m, base - 1, "0,0,0,255"], [t0 + m, top + 1, "0,0,0,255"], [t1 - m, top + 1, "0,0,0,255"],
        [x0 - 1, base - 5, "0,0,0,0"], [t1 + m, top + 1, "0,0,0,0"], [t0 - m, top + 1, "0,0,0,0"], [(t0 + t1) / 2, top - 1, "0,0,0,0"],
      ] as const) {
        const got = px(Math.floor(qx), Math.floor(qy));
        checked++;
        if (got !== want) wrong.push(`row ${String(row)} ${g.c} at (${qx.toFixed(2)}, ${qy.toFixed(2)}): ${got}, want ${want}`);
      }
      // queryText's bar under the cluster spans its varied advance.
      const adv = g.advance * unit;
      for (const [qx, want] of [[x + 1, "0,255,0,255"], [x + adv - 1, "0,255,0,255"]] as const) {
        const got = px(Math.floor(qx), Math.floor(base + 1 + AXES_MARK_H / 2));
        checked++;
        if (got !== want) wrong.push(`row ${String(row)} mark of ${g.c} at x ${qx.toFixed(2)}: ${got}`);
      }
      x += adv;
    }
    const after = px(Math.ceil(x + 1), Math.floor(base + 1 + AXES_MARK_H / 2));
    if (after !== "0,0,0,0") wrong.push(`row ${String(row)} after the line at ${x.toFixed(2)}: ${after}`);
  });
  t.diagnostic([...differs].join(" "));
  assert.deepEqual(wrong, []);
  assert.ok(checked >= 50);
  // The axes changed the glyphs: eight different boxes for the eight glyphs (the slanted pair differ from the upright one in their lean).
  assert.equal(differs.size, 8);
});
