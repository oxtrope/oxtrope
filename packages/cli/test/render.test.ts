// `oxtrope render` on the engine test scene `scenes/render/`: the overlap of frames, `FinishReport`, `--profile`, exit
// codes and cleanup, and the render lock. Determinism: `still --frame=44,46,45` and a fresh repeat-44 are bitwise equal,
// `render(f)` after `render(g)` == fresh `render(f)` on 20 random frame pairs of `Held`, and a seek gives the fresh
// frame. Two concurrent renders: the second waits for the lock; `SIGINT` during a render: code 130 without `*.tmp.*`.
// Error injection per thread is in the Rust tests (`oxtrope-engine` `pipeline::tests`, `oxtrope-encode`
// `macos::tests`). Memory: the Governor's "shot" level, render admission (`--min-memory`), 3,000 frames without a leak
// (`Shots`, `Leaks`), forced Soft and Hard levels that give the same bytes (`Governed`, `Shots`) and `remaining` in
// `render`, `still`, `run` and `--frames`.
// Runs the built `dist/oxtrope.js`; `HOME` is a temporary directory, so the render lock is this file's, not the
// machine's.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { bin, scenesDir } from "./goldens.ts";

const darwin = { skip: process.platform !== "darwin" };
const scene = join(scenesDir, "render");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-render-")));
const home = join(tmp, "home");
mkdirSync(home);
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

const env = (): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete e.NODE_ENV;
  return e;
};

const cli = (command: "render" | "still" | "run", args: readonly string[], extra: NodeJS.ProcessEnv = {}): Result => {
  const r = spawnSync(process.execPath, [bin, command, "index.tsx", ...args], { cwd: scene, encoding: "utf8", env: { ...env(), ...extra }, timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

const ok = (r: Result): Result => {
  assert.equal(r.status, 0, r.stderr);
  return r;
};

const drawn = (stderr: string): number[] =>
  stderr.split("\n").filter((l) => l.startsWith("FRAME ")).map((l) => (JSON.parse(l.slice(6)) as { frame: number }).frame);

let dirs = 0;
const outDir = (): string => {
  const d = join(tmp, String(dirs++));
  mkdirSync(d);
  return d;
};

/** Every file under `dir`, relative (`.oxtrope-tmp/*.tmp.*` and `.lock` included). */
const files = (dir: string): string[] =>
  existsSync(dir) ? (readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1)).sort()) : [];

/** `ffprobe` of the video stream: codec, size, pixel format and the number of decoded frames. */
function probe(file: string): { codec: string; width: number; height: number; pix: string; frames: number } {
  const r = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries",
    "stream=codec_name,width,height,pix_fmt,nb_read_frames", "-of", "json", file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const s = (JSON.parse(r.stdout) as { streams: Record<string, string | number>[] }).streams[0] ?? {};
  return { codec: String(s.codec_name), width: Number(s.width), height: Number(s.height), pix: String(s.pix_fmt), frames: Number(s.nb_read_frames) };
}

void test("render --json: one MP4 of every frame, H.264 yuv420p at the composition size; the FinishReport on stdout", darwin, () => {
  const dir = outDir();
  const out = join(dir, "held.mp4");
  const r = ok(cli("render", ["Held", out, "--json"]));
  assert.deepEqual(drawn(r.stderr), Array.from({ length: 90 }, (_, i) => i));
  // stdout is the report alone.
  const report = JSON.parse(r.stdout) as { frames: number; output: string; encode: { frames: number; bytes: number; encode_ms_p50: number }; peak_footprint_mb: number; fonts: unknown[] };
  assert.equal(r.stdout.trim().split("\n").length, 1);
  assert.deepEqual(Object.keys(report).sort(), ["encode", "fonts", "frames", "output", "peak_footprint_mb"]);
  // `Held` draws no text: no font file resolved.
  assert.deepEqual(report.fonts, []);
  assert.equal(report.frames, 90);
  assert.equal(report.output, out);
  assert.equal(report.encode.frames, 90);
  assert.equal(report.encode.bytes, statSync(out).size);
  assert.ok(report.encode.encode_ms_p50 >= 0 && report.peak_footprint_mb > 0);
  assert.deepEqual(probe(out), { codec: "h264", width: 64, height: 36, pix: "yuv420p", frames: 90 });
  // The atomic write: only the output is left.
  assert.deepEqual(files(dir), ["held.mp4"]);
});

/** A copy of Oxtrope's own test font `marks.ttf` with `head.fontRevision` set to `revision` (16.16). */
function marksCopy(path: string, revision: number): void {
  const bytes = readFileSync(join(import.meta.dirname, "../../../crates/oxtrope-compositor/src/fonts/testdata/marks.ttf"));
  const tables = bytes.readUInt16BE(4);
  const record = Array.from({ length: tables }, (_, i) => 12 + 16 * i).find((r) => bytes.toString("latin1", r, r + 4) === "head");
  assert.ok(record !== undefined);
  bytes.writeUInt32BE(revision, bytes.readUInt32BE(record + 8) + 4);
  writeFileSync(path, bytes);
}

void test("FinishReport.fonts: the registered and the system face files the render resolved, with versions that follow the file", darwin, () => {
  const dir = outDir();
  const font = join(dir, "scene-font.ttf");
  marksCopy(font, 0x0001_8000);
  const fontsOf = (): { path: string; version: string }[] => {
    const r = ok(cli("render", ["Fonts", join(dir, "fonts.mp4"), "--json"], { OX_SCENE_FONT: font }));
    return (JSON.parse(r.stdout) as { fonts: { path: string; version: string }[] }).fonts;
  };
  const first = fontsOf();
  // The registered file (`Text`), Courier (canvas), Helvetica (`Text`) and Georgia (an SVG `<text>`, drawn on the
  // rasterizer thread) as installed; nothing of the fallback list that drew nothing (Apple Color Emoji).
  assert.deepEqual(first.map((f) => f.path.startsWith("/System/") ? f.path.split("/").at(-1) : f.path).sort(),
    [font, "Courier.ttc", "Georgia.ttf", "Helvetica.ttc"].sort());
  for (const f of first) assert.match(f.version, /^(\d+\.\d{3}|unknown) sha256:[0-9a-f]{64}$/, f.path);
  const registered = (fonts: { path: string; version: string }[]): string => fonts.find((f) => f.path === font)?.version ?? "";
  assert.match(registered(first), /^1\.500 sha256:/);
  // The same files: the same report. A changed font file: another version of that file only.
  assert.deepEqual(fontsOf(), first);
  marksCopy(font, 0x0002_0000);
  const changed = fontsOf();
  assert.match(registered(changed), /^2\.000 sha256:/);
  assert.deepEqual(changed.filter((f) => f.path !== font), first.filter((f) => f.path !== font));
});

void test("render --frames=A-B --every-nth-frame=N --scale --encode-preset=draft --quality: those frames in order, the scaled size", darwin, () => {
  const dir = outDir();
  const out = join(dir, "slice.mp4");
  const r = ok(cli("render", ["Held", out, "--frames=10-40", "--every-nth-frame=3", "--scale=0.5", "--encode-preset=draft", "--quality=0.4"]));
  assert.deepEqual(drawn(r.stderr), [10, 13, 16, 19, 22, 25, 28, 31, 34, 37, 40]);
  // No --json: stdout carries only emit lines, and Held emits none.
  assert.equal(r.stdout, "");
  assert.deepEqual(probe(out), { codec: "h264", width: 32, height: 18, pix: "yuv420p", frames: 11 });
});

void test("render --fps/--duration: the MP4 has the overridden length and rate; still is bounded by --duration", darwin, () => {
  const dir = outDir();
  const out = join(dir, "short.mp4");
  const r = ok(cli("render", ["Held", out, "--duration=12", "--fps=24"]));
  assert.deepEqual(drawn(r.stderr), Array.from({ length: 12 }, (_, i) => i));
  assert.equal(probe(out).frames, 12);
  const rate = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=r_frame_rate", "-of", "csv=p=0", out], { encoding: "utf8" });
  assert.equal(rate.stdout.trim(), "24/1", rate.stderr);
  const past = cli("still", ["Held", join(dir, "x.png"), "--duration=12", "--frame=12"]);
  assert.equal(past.status, 2, past.stderr);
  assert.match(past.stderr, /12 is not a frame of 0\.\.11/);
  assert.deepEqual(drawn(past.stderr), []);
});

void test("a flag with the wrong codec and other bad encoder flags are code 2, before the scene", darwin, () => {
  const dir = outDir();
  const out = join(dir, "x.mp4");
  const cases: [string[], RegExp][] = [
    [["--codec=x264", "--quality=0.5"], /--quality is VideoToolbox only; x264 takes --crf/],
    [["--crf=20"], /--crf is x264 only/],
    [["--codec=hevc", "--crf=20"], /--crf is x264 only/],
    [["--codec=x264", "--crf=52"], /--crf=52: expected an integer in 0\.\.51/],
    [["--pixel-format=yuv420p10le"], /10-bit is HEVC only/],
    [["--pixel-format=rgb"], /--pixel-format=rgb: expected yuv420p or yuv420p10le/],
    [["--audio=@3"], /--audio=@3: expected <file>\[@<frame>\]/],
    [["--audio=a.wav", "--every-nth-frame=2"], /--audio with --every-nth-frame=2: the picture would play 2× faster than the sound/],
    [["--json", "--raw-rgba"], /--json and --raw-rgba both own stdout/],
    [["--raw-rgba"], /--raw-rgba writes the frames to stdout; leave out <out>/],
    [["--codec=vp9"], /--codec=vp9: expected h264, hevc or x264/],
    [["--quality=1.5"], /--quality=1\.5: expected a number in 0\.\.1/],
    [["--encode-preset=fast"], /--encode-preset=fast: expected draft or final/],
    [["--transparent"], /an MP4 has no alpha channel/],
  ];
  for (const [flags, message] of cases) {
    const r = cli("render", ["Held", out, ...flags]);
    assert.equal(r.status, 2, `${flags.join(" ")}: ${r.stderr}`);
    assert.match(r.stderr, message);
    assert.deepEqual(drawn(r.stderr), [], flags.join(" "));
  }
  // An --audio file the mux cannot read is code 2 when the sink starts, before the first frame (the message names its
  // track: each --audio is one).
  const notes = join(dir, "notes.wav");
  writeFileSync(notes, "not a sound file");
  for (const file of [notes, join(dir, "missing.wav")]) {
    const r = cli("render", ["Held", out, `--audio=${file}`]);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /sound track 1 \(.*\): (no sound track|no such file)/);
    assert.deepEqual(drawn(r.stderr), []);
  }
  // --raw-rgba takes no MP4 flag.
  const raw = cli("render", ["Held", "--raw-rgba", "--codec=hevc"]);
  assert.equal(raw.status, 2, raw.stderr);
  assert.match(raw.stderr, /--codec is an MP4 flag; --raw-rgba writes raw RGBA/);
  rmSync(notes);
  // An odd output side of a video is refused at `configure`, before the first frame.
  const odd = cli("render", ["Held", out, "--width=63"]);
  assert.equal(odd.status, 2, odd.stderr);
  assert.match(odd.stderr, /even sides only/);
  assert.deepEqual(drawn(odd.stderr), []);
  // A path that is not an .mp4.
  const mov = cli("render", ["Held", join(dir, "x.mov")]);
  assert.equal(mov.status, 2, mov.stderr);
  assert.match(mov.stderr, /writes an \.mp4 file/);
  assert.deepEqual(files(dir), []);
});

void test("emit is OX_USAGE under --json (stdout is the report's); without it emit lines go to stdout", darwin, () => {
  const dir = outDir();
  const json = cli("render", ["Emits", join(dir, "a.mp4"), "--json"]);
  assert.equal(json.status, 2, json.stderr);
  assert.match(json.stderr, /emit/);
  assert.equal(json.stdout, "");
  assert.deepEqual(files(dir), []);
  const plain = ok(cli("render", ["Emits", join(dir, "b.mp4")]));
  assert.deepEqual(plain.stdout.trim().split("\n"), ['RENDER {"frame":0}', 'RENDER {"frame":1}']);
});

void test("--profile: one FrameProfile line per frame, in render order, with the stage frames' GPU time", darwin, () => {
  const dir = outDir();
  const profile = join(dir, "profile.jsonl");
  ok(cli("render", ["Held", join(dir, "p.mp4"), "--frames=0-19", `--profile=${profile}`]));
  const lines = readFileSync(profile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, number | string>);
  assert.deepEqual(lines.map((l) => l.frame), Array.from({ length: 20 }, (_, i) => i));
  for (const l of lines) {
    assert.deepEqual(Object.keys(l), [
      "frame", "active_shots", "js_ms", "engine_ms", "gpu_ms", "composite_ms", "encode_ms", "wait_ms", "footprint_mb", "gpu_alloc_mb",
      "v8_heap_mb", "store", ...ENGINE_PARTS, "programs", "upload_px",
    ]);
    assert.equal(l.store, "Skip");
    assert.ok(Number(l.v8_heap_mb) > 0 && Number(l.footprint_mb) > 0, JSON.stringify(l));
  }
  // The R3F stage of Held draws every frame: each line carries its GPU time.
  assert.ok(lines.every((l) => Number(l.gpu_ms) > 0), JSON.stringify(lines.map((l) => l.gpu_ms)));
  // `still` takes it too: one line per frame, in the order of --frame.
  const stillProfile = join(dir, "still.jsonl");
  ok(cli("still", ["Held", join(dir, "s-{frame}.png"), "--frame=3,1", `--profile=${stillProfile}`]));
  assert.deepEqual(readFileSync(stillProfile, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { frame: number }).frame), [3, 1]);
});

/** The disjoint parts of `engine_ms`, in the line's order. */
const ENGINE_PARTS = [
  "link_ms", "upload_ms", "readback_ms", "draw_ms", "draw_image_ms", "buffer_ms", "stage_ms", "binding_other_ms",
  "sprite_ms", "sprite_read_ms", "text_ms", "store_ms", "native_other_ms",
] as const;

/**
 * `Timers` makes raw WebGL calls on frames 2, 4 and 6, draws canvas text on frame 3,
 * shows a `Sprite` canvas from frame 3 on and draws a `BareImage` on frame 5 (its `TIMER_CALLS`), with a font registered
 * before `configure` (`OX_SCENE_FONT`), which is not frame 0's time. Each timer is non-zero exactly on the frames whose
 * calls it times, the program count is the programs the scene linked, and `engine_ms` is the sum of its disjoint
 * parts (every native engine call in one part, the shim's `drawImage` and the canvas and `Sprite` readbacks outside
 * them), inside the frame's `js_ms`.
 */
void test("--profile engine timers: link, uploads, readbacks, drawImage, Sprite, text and image reads on the frames that call them; engine_ms is the sum of its parts", darwin, () => {
  const dir = outDir();
  const profile = join(dir, "timers.jsonl");
  const font = join(dir, "timers-font.ttf");
  marksCopy(font, 0x0001_0000);
  ok(cli("render", ["Timers", join(dir, "t.mp4"), `--profile=${profile}`], { OX_SCENE_FONT: font }));
  const lines = readFileSync(profile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, number>);
  assert.deepEqual(lines.map((l) => l.frame), [0, 1, 2, 3, 4, 5, 6, 7]);
  const show = JSON.stringify(lines);
  for (const l of lines) {
    const parts = ENGINE_PARTS.reduce((sum, k) => sum + Number(l[k]), 0);
    assert.ok(Math.abs(parts - Number(l.engine_ms)) < 1e-6, `frame ${String(l.frame)}: parts ${String(parts)} ≠ engine_ms: ${show}`);
    assert.ok(Number(l.engine_ms) <= Number(l.js_ms), `frame ${String(l.frame)}: engine_ms within js_ms: ${show}`);
    // The stage draws every frame: its draw calls and its stage calls (begin, end) cross into the binding.
    assert.ok(Number(l.draw_ms) > 0 && Number(l.stage_ms) > 0, `frame ${String(l.frame)}: ${show}`);
  }
  // Frame 0 is three's first draw: it links its own programs (how many is three's).
  const first = lines[0] ?? {};
  assert.ok(Number(first.programs) >= 1 && Number(first.link_ms) > 0, show);
  // The font registered during module evaluation, before `configure`, is not frame 0's time (frame 0 draws no text).
  assert.equal(first.text_ms, 0, show);
  const expected: Record<number, { programs: number; upload_px: number; readback: boolean; drawImage: boolean; sprite?: true; text?: true; image?: true }> = {
    1: { programs: 0, upload_px: 0, readback: false, drawImage: false },
    2: { programs: 2, upload_px: 16 * 8, readback: true, drawImage: true },
    3: { programs: 0, upload_px: 0, readback: false, drawImage: false, sprite: true, text: true },
    4: { programs: 0, upload_px: 0, readback: true, drawImage: true },
    5: { programs: 0, upload_px: 0, readback: false, drawImage: true, image: true },
    6: { programs: 1, upload_px: 0, readback: false, drawImage: false },
    7: { programs: 0, upload_px: 0, readback: false, drawImage: false },
  };
  for (const [frame, e] of Object.entries(expected)) {
    const l = lines[Number(frame)] ?? {};
    const at = `frame ${frame}: ${JSON.stringify(l)}`;
    assert.equal(l.programs, e.programs, at);
    assert.equal(Number(l.link_ms) > 0, e.programs > 0, at);
    assert.equal(l.upload_px, e.upload_px, at);
    assert.equal(Number(l.upload_ms) > 0, e.upload_px > 0, at);
    assert.equal(Number(l.readback_ms) > 0, e.readback, at);
    assert.equal(Number(l.draw_image_ms) > 0, e.drawImage, at);
    assert.equal(Number(l.sprite_ms) > 0, e.sprite === true, at);
    assert.equal(Number(l.sprite_read_ms) > 0, e.sprite === true, at);
    // The image table read inside the shim's `drawImage` is a native call of its own.
    if (e.image === true) assert.ok(Number(l.native_other_ms) > 0, at);
    assert.equal(Number(l.text_ms) > 0, e.text === true, at);
    assert.equal(l.store_ms, 0, at);
  }
});

void test("--gl-trace on render with --json: the trace file, and stdout stays the JSON report", darwin, () => {
  const dir = outDir();
  const trace = join(dir, "gl.trace");
  const r = ok(cli("render", ["Held", join(dir, "t.mp4"), "--frames=0-1", `--gl-trace=${trace}`, "--json"]));
  assert.equal(typeof JSON.parse(r.stdout), "object", r.stdout);
  const lines = readFileSync(trace, "utf8").split("\n").filter((l) => l !== "");
  assert.ok(lines.length > 0);
  // `name(args)`, then ` = <result>` for a method with a result, then ` ! 0x<error>` when GL reported one.
  const line = /^(\w+)\((.*?)\)( = (.+?))?( ! 0x([0-9a-f]{4}))?$/;
  for (const l of lines) assert.match(l, line);
  const results = lines.map((l) => line.exec(l)).filter((m) => m?.[3] !== undefined);
  assert.ok(results.some((m) => m?.[1] === "getExtension" && m[4] !== undefined), "a getExtension line with its result");
  for (const m of lines.map((l) => line.exec(l))) if (m?.[5] !== undefined) assert.notEqual(m[6], "0000");
});

/** The luma at the centre of each decoded frame of a 64 × 36 MP4 (`ffmpeg -f rawvideo`, the stream's yuv420p). */
function centreLuma(file: string): number[] {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-"], { maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, r.stderr.toString());
  const size = 64 * 36 * 3 / 2;
  assert.equal(r.stdout.length % size, 0);
  return Array.from({ length: r.stdout.length / size }, (_, i) => r.stdout[i * size + 18 * 64 + 32] ?? -1);
}

void test("frame identity under the overlap: the MP4's pictures are the selected frames in order, none repeated or missing", darwin, () => {
  // Colors: frame f is gray 16 + 8f; BT.709 video range luma = 16 + 219·v/255, so each frame has its own value.
  const luma = (f: number): number => 16 + (219 * (16 + 8 * f)) / 255;
  const dir = outDir();
  for (const [name, flags, frames] of [
    ["all", [], Array.from({ length: 26 }, (_, i) => i)],
    ["nth", ["--frames=1-25", "--every-nth-frame=4"], [1, 5, 9, 13, 17, 21, 25]],
  ] as const) {
    const out = join(dir, `${name}.mp4`);
    ok(cli("render", ["Colors", out, ...flags]));
    const got = centreLuma(out);
    assert.equal(got.length, frames.length, name);
    got.forEach((y, i) => {
      assert.ok(Math.abs(y - luma(frames[i] ?? -1)) <= 2, `${name}: picture ${String(i)} has luma ${String(y)}, frame ${String(frames[i])} is ${luma(frames[i] ?? -1).toFixed(1)}`);
    });
  }
});

void test("still --frame=44,46,45 and a fresh repeat-44 are bitwise equal (44 == 45 == repeat-44, 44 != 46)", darwin, () => {
  const dir = outDir();
  const held = ok(cli("still", ["Held", join(dir, "held-{frame}.png"), "--frame=44,46,45"]));
  assert.deepEqual(drawn(held.stderr), [44, 46, 45]);
  ok(cli("still", ["Held", join(dir, "repeat-{frame}.png"), "--frame=44"]));
  const png = (name: string): Buffer => readFileSync(join(dir, name));
  assert.ok(png("held-44.png").equals(png("held-45.png")), "44 == 45");
  assert.ok(png("held-44.png").equals(png("repeat-44.png")), "44 == repeat-44");
  assert.ok(!png("held-44.png").equals(png("held-46.png")), "44 != 46");
  // Seek: frame N after N−1 and after N+5 equals the fresh frame N.
  ok(cli("still", ["Held", join(dir, "after-{frame}.png"), "--frame=43,44"]));
  assert.ok(png("after-44.png").equals(png("repeat-44.png")), "44 after 43");
  ok(cli("still", ["Held", join(dir, "later-{frame}.png"), "--frame=49,44"]));
  assert.ok(png("later-44.png").equals(png("repeat-44.png")), "44 after 49");
});

void test("render(f) after render(g) == fresh render(f) on 20 random frame pairs of Held", darwin, () => {
  // A fixed seed (mulberry32), so a failure names a pair that can be run again.
  let seed = 0x0c15;
  const random = (): number => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pairs: [number, number][] = [];
  while (pairs.length < 20) {
    const g = Math.floor(random() * 90);
    const f = Math.floor(random() * 90);
    if (g !== f) pairs.push([g, f]);
  }
  const dir = outDir();
  // Each pair in its own process: g, then f (a jump, backward or forward, or the next frame).
  pairs.forEach(([g, f], i) => {
    ok(cli("still", ["Held", join(dir, `pair${String(i)}-{frame}.png`), `--frame=${String(g)},${String(f)}`]));
  });
  // Fresh: each f the first frame of its process.
  const fresh = [...new Set(pairs.map(([, f]) => f))];
  for (const f of fresh) ok(cli("still", ["Held", join(dir, `fresh-{frame}.png`), `--frame=${String(f)}`]));
  pairs.forEach(([g, f], i) => {
    const after = readFileSync(join(dir, `pair${String(i)}-${String(f)}.png`));
    assert.ok(after.equals(readFileSync(join(dir, `fresh-${String(f)}.png`))), `frame ${String(f)} after ${String(g)}`);
  });
});

/** A running render through the launcher: its streams so far, and its end. */
function start(args: readonly string[]): { pid: number; stderr: () => string; closed: Promise<Result & { at: number }>; kill: (s: NodeJS.Signals) => void } {
  const child = spawn(process.execPath, [bin, "render", "index.tsx", ...args], { cwd: scene, env: env(), stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
  const closed = new Promise<Result & { at: number }>((resolve) => {
    child.on("close", (status) => { resolve({ status, stdout, stderr, at: Date.now() }); });
  });
  return { pid: child.pid ?? -1, stderr: () => stderr, closed, kill: (s) => child.kill(s) };
}

const until = async (what: string, cond: () => boolean, ms = 60_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

void test("two concurrent renders in separate processes: the second waits for the lock, both finish", darwin, async () => {
  const dir = outDir();
  const a = start(["Slow", join(dir, "a.mp4"), "--frames=0-119"]);
  // A holds the lock once it draws (the lock is taken at `configure`, before frame 0).
  await until("A's first frame", () => drawn(a.stderr()).length > 0);
  const b = start(["Slow", join(dir, "b.mp4"), "--frames=0-29"]);
  await until("B waiting", () => /waiting for the render lock/.test(b.stderr()));
  assert.deepEqual(drawn(b.stderr()), []);
  const [ra, rb] = await Promise.all([a.closed, b.closed]);
  assert.equal(ra.status, 0, ra.stderr);
  assert.equal(rb.status, 0, rb.stderr);
  // B drew its frames only after A let go: B ends after A although it has a quarter of the frames.
  assert.ok(rb.at >= ra.at, `B ended ${String(ra.at - rb.at)} ms before A`);
  assert.equal(probe(join(dir, "a.mp4")).frames, 120);
  assert.equal(probe(join(dir, "b.mp4")).frames, 30);
  assert.deepEqual(files(dir), ["a.mp4", "b.mp4"]);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

void test("a render waiting for the lock ends (code 143) when its launcher is killed; the holder is unaffected", darwin, async () => {
  const dir = outDir();
  const a = start(["Slow", join(dir, "a.mp4"), "--frames=0-149"]);
  await until("A's first frame", () => drawn(a.stderr()).length > 0);
  const b = start(["Slow", join(dir, "b.mp4"), "--frames=0-9"]);
  await until("B waiting", () => /waiting for the render lock/.test(b.stderr()));
  const child = Number(spawnSync("pgrep", ["-P", String(b.pid)], { encoding: "utf8" }).stdout.trim().split("\n")[0]);
  assert.ok(child > 0 && alive(child), "B's child");
  const killed = Date.now();
  b.kill("SIGKILL");
  // The launcher's end ends the wait at once, long before A lets go.
  await until("B's child to end", () => !alive(child), 5_000);
  const rb = await b.closed;
  assert.ok(Date.now() - killed < 5_000);
  assert.match(rb.stderr, /^oxtrope: 143 signal 15 /m);
  assert.deepEqual(drawn(rb.stderr), []);
  const ra = await a.closed;
  assert.equal(ra.status, 0, ra.stderr);
  assert.ok(ra.at > killed);
  assert.equal(probe(join(dir, "a.mp4")).frames, 150);
  assert.deepEqual(files(dir), ["a.mp4"]);
});

void test("SIGINT during a render (JS submitting frames) ends with code 130, no output and no *.tmp.*", darwin, async () => {
  const dir = outDir();
  const r = start(["Slow", join(dir, "int.mp4")]);
  await until("frames", () => drawn(r.stderr()).length >= 10);
  r.kill("SIGINT");
  const res = await r.closed;
  assert.equal(res.status, 130, res.stderr);
  assert.match(res.stderr, /^oxtrope: 130 signal 2 /m);
  assert.deepEqual(files(dir), []);
});

/** Frame `index` of an MP4 decoded to RGB24 rows (`ffmpeg`), as `[r, g, b]` at `(x, y)`. */
function rgbAt(file: string, index: number, width: number, height: number): (x: number, y: number) => number[] {
  const r = spawnSync("ffmpeg", ["-v", "error", "-i", file, "-vf", `select=eq(n\\,${String(index)})`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 24 });
  assert.equal(r.status, 0, String(r.stderr));
  assert.equal(r.stdout.length, width * height * 3);
  return (x, y) => [...r.stdout.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)];
}

const near = (got: number[], want: number[], tol: number): boolean => got.every((v, i) => Math.abs(v - (want[i] ?? 0)) <= tol);

/** The verbose Governor lines: SVG documents and rasters released at each shot end with the stage slots kept; canvas handles per frame. */
const shotLines = (stderr: string): { frame: number; svg: number; slots: number }[] =>
  [...stderr.matchAll(/^oxtrope: shot end at frame (\d+): released (\d+) SVG documents and rasters; (\d+) stage slots/gm)]
    .map((m) => ({ frame: Number(m[1]), svg: Number(m[2]), slots: Number(m[3]) }));
/** The verbose lines of a file image decoded again after a release: its file name, in order. */
const decodedAgain = (stderr: string): string[] =>
  [...stderr.matchAll(/^oxtrope: image (.+) decoded again from its file$/gm)].map((m) => String(m[1]).split("/").pop() ?? "");
const canvasLines = (stderr: string): Map<number, number> =>
  new Map([...stderr.matchAll(/^oxtrope: frame (\d+): released (\d+) canvas handles/gm)].map((m) => [Number(m[1]), Number(m[2])]));

void test("shot level: each shot end runs the \"shot\" evictors once and keeps the images' CPU copies; released canvases come back when drawn again", darwin, () => {
  const dir = outDir();
  const out = join(dir, "shots.mp4");
  const r = ok(cli("render", ["Shots", out, "--log=verbose"]));
  // `onShotEnd` = a stage left the tree: the cuts at 15, 30 and 45, after the frame's packet; in every session, the
  // `run --gpu=none` dry run included.
  const evicted = (stderr: string): number[] =>
    stderr.split("\n").filter((l) => l.startsWith("EVICT ")).map((l) => (JSON.parse(l.slice(6)) as { frame: number }).frame);
  assert.deepEqual(evicted(r.stderr), [15, 30, 45]);
  const dry = spawnSync(process.execPath, [bin, "run", "index.tsx", "Shots", "--gpu=none"], { cwd: scene, encoding: "utf8", env: env(), timeout: 120_000 });
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(evicted(dry.stderr), [15, 30, 45]);
  // A file image's CPU copy stays across a shot end: quad.png, decoded once at its load, uploaded for the clone of
  // shot 0 and again for the clone of shot 2 at frame 30 from the same pixels, never decoded again. The cuts release no
  // SVG document or raster (the scene draws none).
  const shots = shotLines(r.stderr);
  assert.deepEqual(shots.map((l) => [l.frame, l.svg]), [[15, 0], [30, 0], [45, 0]]);
  assert.deepEqual(decodedAgain(r.stderr), []);
  // The badge canvas leaves the packet at 15: released there, uploaded again at 30.
  assert.deepEqual([...canvasLines(r.stderr)], [[15, 1], [45, 1]]);
  const BADGE = [0x20, 0xc0, 0xf0];
  for (const frame of [0, 14, 30, 44]) assert.ok(near(rgbAt(out, frame, 64, 36)(51, 7), BADGE, 24), `frame ${String(frame)}: badge`);
  for (const frame of [15, 29, 45]) assert.ok(near(rgbAt(out, frame, 64, 36)(51, 7), [0x20, 0x20, 0x20], 24), `frame ${String(frame)}: no badge`);
  // The textured stage of shot 2, uploaded again from the kept pixels: the same picture as at frame 0.
  const first = rgbAt(out, 0, 64, 36);
  const samples = [[18, 12], [30, 12], [18, 24], [30, 24], [24, 18]] as const;
  assert.ok(!near(first(24, 18), [0x20, 0x20, 0x20], 24), "frame 0: the texture is drawn");
  for (const frame of [30, 44]) {
    const px = rgbAt(out, frame, 64, 36);
    for (const [x, y] of samples) assert.ok(near(px(x, y), first(x, y), 12), `frame ${String(frame)} (${String(x)}, ${String(y)}): ${String(px(x, y))} vs ${String(first(x, y))}`);
  }
});

/** The `EVICT` lines of the "shot" evictor: the frame it ran after and the `remaining` it got. */
const evictions = (stderr: string): { frame: number; remaining: number[] | null }[] =>
  stderr.split("\n").filter((l) => l.startsWith("EVICT ")).map((l) => JSON.parse(l.slice(6)) as { frame: number; remaining: number[] | null });

const range = (from: number, to: number, step = 1): number[] => {
  const out: number[] = [];
  for (let f = from; f <= to; f += step) out.push(f);
  return out;
};

void test("remaining frames: each \"shot\" evictor gets the plan's frames still to draw, in render, still, run and --frames", darwin, () => {
  const dir = outDir();
  // `Shots` cuts every 15 frames: a shot end at the first frame of each new shot.
  const all = evictions(ok(cli("render", ["Shots", join(dir, "all.mp4")])).stderr);
  assert.deepEqual(all, [15, 30, 45].map((f) => ({ frame: f, remaining: range(f + 1, 59) })));
  // A range with a step: 10, 20, …, 50; shot ends where the shot changes (20, 30, 50).
  const nth = evictions(ok(cli("render", ["Shots", join(dir, "nth.mp4"), "--frames=10-50", "--every-nth-frame=10"])).stderr);
  assert.deepEqual(nth, [{ frame: 20, remaining: [30, 40, 50] }, { frame: 30, remaining: [40, 50] }, { frame: 50, remaining: [] }]);
  // `still` with a list: the list's order, a return to an earlier shot included.
  const still = evictions(ok(cli("still", ["Shots", join(dir, "s-{frame}.png"), "--frame=14,15,40,16"])).stderr);
  assert.deepEqual(still, [{ frame: 15, remaining: [40, 16] }, { frame: 40, remaining: [16] }, { frame: 16, remaining: [] }]);
  // The `run --gpu=none` dry run.
  const dry = evictions(ok(cli("run", ["Shots", "--gpu=none", "--frames=28-46"])).stderr);
  assert.deepEqual(dry, [30, 45].map((f) => ({ frame: f, remaining: range(f + 1, 46) })));
});

/** The verbose Governor level lines: the frame and the level. */
const levelLines = (stderr: string): [number, string][] =>
  [...stderr.matchAll(/^oxtrope: Governor at frame (\d+): (soft|hard) level/gm)].map((m) => [Number(m[1]), String(m[2])]);

void test("forced Soft and Hard levels at every check give the bytes of a normal render; code 2 for a bad OXTROPE_GOVERNOR", darwin, () => {
  const dir = outDir();
  for (const [id, frames, checks] of [
    // `Governed`: shot ends at 10, 20, …, 70, and every 30 frames (29, 59).
    ["Governed", 75, [10, 20, 29, 30, 40, 50, 59, 60, 70]],
    // `Shots`: shot ends at 15, 30, 45, and 29, 59.
    ["Shots", 60, [15, 29, 30, 45, 59]],
  ] as const) {
    ok(cli("still", [id, join(dir, `${id}-normal-{frame}.png`), `--frames=0-${String(frames - 1)}`]));
    const forced = ok(cli("still", [id, join(dir, `${id}-forced-{frame}.png`), `--frames=0-${String(frames - 1)}`, "--log=verbose"], { OXTROPE_GOVERNOR: "forced" }));
    assert.match(forced.stderr, /Governor levels forced at every check/);
    // Each check ran both levels: the soft release, then the hard one.
    assert.deepEqual(levelLines(forced.stderr), checks.map((f) => [f, "hard"]), id);
    assert.equal(forced.stderr.split("\n").filter((l) => l === "SOFT").length, checks.length, id);
    assert.equal(forced.stderr.split("\n").filter((l) => l === "HARD").length, checks.length, id);
    // The collection runs at shot boundaries only.
    const lines = [...forced.stderr.matchAll(/^oxtrope: Governor at frame (\d+): hard level; released (\d+) images; gc (run|not run)/gm)];
    assert.deepEqual(lines.map((m) => [Number(m[1]), m[3] === "run"]), checks.map((f) => [f, f % 30 !== 29]), id);
    // The Soft release's own images at a check off a boundary: in `Governed`, the texture the hard level disposed at
    // frame 20 was uploaded again at 21, decoded again from its file, and its copy goes at 29.
    if (id === "Governed") {
      const at29 = lines.find((m) => m[1] === "29");
      assert.ok(Number(at29?.[2]) >= 1, `Governed frame 29: released ${String(at29?.[2])} images`);
      // The Soft level empties the text cache: a check at a shot end finds the new shot's
      // `Text` measured since the last release (each shot's line is as long, so after the first shot end every one
      // holds the same bytes), laid out again to the same pixels (checked below); the checks at 29 and 59 follow no
      // new text and find it empty.
      const text = [...forced.stderr.matchAll(/^oxtrope: Governor at frame (\d+): hard level; .*; text cache of (\d+) bytes/gm)];
      assert.deepEqual(text.map((m) => Number(m[1])), checks, "a text cache line at each check");
      const bytes = new Map(text.map((m) => [Number(m[1]), Number(m[2])]));
      assert.deepEqual([bytes.get(29), bytes.get(59)], [0, 0], "no text after the release at 20 and 50");
      const ends = [20, 30, 40, 50, 60, 70].map((f) => bytes.get(f));
      assert.ok((ends[0] ?? 0) > 0, `Governed frame 20: text cache of ${String(ends[0])} bytes`);
      assert.deepEqual(ends, ends.map(() => ends[0]), "the same bytes at every shot end after the first");
      assert.ok((bytes.get(10) ?? 0) > 0, `Governed frame 10: text cache of ${String(bytes.get(10))} bytes`);
    }
    // A disposed texture uploads again from its image, decoded again from its file; a forgotten canvas is painted again.
    for (let f = 0; f < frames; f++) {
      const a = readFileSync(join(dir, `${id}-normal-${String(f)}.png`));
      const b = readFileSync(join(dir, `${id}-forced-${String(f)}.png`));
      assert.ok(a.equals(b), `${id} frame ${String(f)}: forced levels changed the picture`);
    }
  }
  const bad = cli("still", ["Governed", join(dir, "bad.png"), "--frame=0"], { OXTROPE_GOVERNOR: "always" });
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /OXTROPE_GOVERNOR=always: expected "forced" or unset/);
});

void test("Soft level: the Soft release frees the CPU copy of a file image an earlier shot uploaded, and its next use decodes it again", darwin, () => {
  const dir = outDir();
  const out = join(dir, "soft.mp4");
  const r = ok(cli("render", ["Shots", out, "--log=verbose"], { OXTROPE_GOVERNOR: "forced" }));
  const released = new Map([...r.stderr.matchAll(/^oxtrope: Governor at frame (\d+): hard level; released (\d+) images/gm)].map((m) => [Number(m[1]), Number(m[2])]));
  // At 15 the soft release (run first by the forced hard level) frees quad.png, uploaded in shot 0 and not drawn by
  // the packet at 15; the clone of shot 2 uploads it at 30, decoded again from its file, once.
  assert.ok((released.get(15) ?? 0) >= 1, `frame 15: released ${String(released.get(15))} images`);
  assert.deepEqual(decodedAgain(r.stderr), ["quad.png"]);
  // The shot ends themselves release no file image (no "released N images" in their lines).
  assert.deepEqual(shotLines(r.stderr).map((l) => l.frame), [15, 30, 45]);
  // The picture of shot 2 from the pixels decoded again: as at frame 0.
  const first = rgbAt(out, 0, 64, 36);
  const px = rgbAt(out, 30, 64, 36);
  for (const [x, y] of [[18, 12], [30, 12], [18, 24], [30, 24], [24, 18]] as const)
    assert.ok(near(px(x, y), first(x, y), 12), `frame 30 (${String(x)}, ${String(y)}): ${String(px(x, y))} vs ${String(first(x, y))}`);
});

void test("canvas handles: without a <Stage>, a canvas animation releases each frame's handle after the next packet; a canvas skipping frames draws again", darwin, () => {
  const dir = outDir();
  const out = join(dir, "canvases.mp4");
  const r = ok(cli("render", ["Canvases", out, "--log=verbose"]));
  // No stage, no shot end; every packet after the first releases the previous frame's 256 × 256 canvas (and the blink
  // after the frames that drew it), so the live handles stay at most two.
  assert.deepEqual(shotLines(r.stderr), []);
  const released = canvasLines(r.stderr);
  for (let f = 1; f < 300; f++) assert.equal(released.get(f), f % 5 === 1 ? 2 : 1, `frame ${String(f)}`);
  const BLINK = [0xf0, 0xf0, 0x40];
  for (const frame of [0, 5, 10, 295]) assert.ok(near(rgbAt(out, frame, 64, 36)(8, 8), BLINK, 24), `frame ${String(frame)}: blink`);
  for (const frame of [1, 4, 6]) assert.ok(!near(rgbAt(out, frame, 64, 36)(8, 8), BLINK, 48), `frame ${String(frame)}: no blink`);
});

void test("a stage hidden by a suspended sibling while its frame settles is not unmounted: it keeps its renderer and draws", darwin, () => {
  const dir = outDir();
  const out = join(dir, "hidden.mp4");
  const r = ok(cli("render", ["Hidden", out, "--log=verbose"]));
  assert.deepEqual(drawn(r.stderr), Array.from({ length: 10 }, (_, i) => i));
  assert.deepEqual(shotLines(r.stderr), []);
  const before = rgbAt(out, 4, 64, 36)(24, 18);
  assert.ok(near(before, [0xe0, 0xa0, 0x30], 24), String(before));
  for (const frame of [5, 6, 9]) assert.ok(near(rgbAt(out, frame, 64, 36)(24, 18), before, 8), `frame ${String(frame)}`);
});

void test("render admission: Hard_eff below --min-memory is code 5 saying how much is missing, before the first frame", darwin, () => {
  const dir = outDir();
  const out = join(dir, "x.mp4");
  const r = cli("render", ["Colors", out, "--min-memory=100000000"]);
  assert.equal(r.status, 5, r.stderr);
  assert.match(r.stderr, /^oxtrope: 5 memory: render admission: \d+ MB of memory for the render, below --min-memory=100000000; \d+ MB missing .*\(Memory, frame -, stage -, layer -\)$/m);
  assert.deepEqual(files(dir), []);
  for (const bad of ["--min-memory=-1", "--min-memory=1.5", "--min-memory=lots"]) {
    const b = cli("render", ["Colors", out, bad]);
    assert.equal(b.status, 2, `${bad}: ${b.stderr}`);
    assert.match(b.stderr, /--min-memory=.*: expected MB, an integer ≥ 0/);
  }
  // The flag is common: `still` takes it too.
  ok(cli("still", ["Colors", join(dir, "c.png"), "--min-memory=0"]));
  assert.deepEqual(files(dir), ["c.png"]);
});

interface LeakLine {
  frame: number;
  gpu_alloc_mb: number;
  footprint_mb: number;
  v8_heap_mb: number;
}

/** `Leaks` with `--profile`: its 3,000 lines, after the counts every run must show (see below). */
const leaksRun = (): LeakLine[] => {
  const dir = outDir();
  const profile = join(dir, "leaks.jsonl");
  const r = ok(cli("render", ["Leaks", join(dir, "leaks.mp4"), `--profile=${profile}`, "--log=verbose"]));
  assert.equal(r.stderr.split("\n").filter((l) => l.startsWith("EVICT ")).length, 119);
  // The stage host keeps the records of the stages that may still draw: those a shot unmounted go at its end (at most
  // the 12 gallery stages and the 2 of the split, never one per mount).
  const shots = shotLines(r.stderr);
  assert.equal(shots.length, 119);
  for (const l of shots) assert.ok(l.slots <= 14, JSON.stringify(l));
  const lines = readFileSync(profile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LeakLine);
  assert.equal(lines.length, 3000);
  lines.forEach((l, i) => {
    assert.equal(l.frame, i);
  });
  return lines;
};

/** The smallest reading of `field` over frames `from..to` (exclusive). */
const floorOf = (lines: readonly LeakLine[], field: "gpu_alloc_mb" | "footprint_mb" | "v8_heap_mb", from: number, to: number): number =>
  Math.min(...lines.slice(from, to).map((l) => l[field]));

/** Tests that measure time or memory as the machine gives it: skipped in `npm test` with this reason, run alone on a
 * quiet machine by `npm run test:timed`. */
const timed = process.env.OXTROPE_TIMED === "1" ? darwin : { skip: "a timed check: npm run test:timed, alone on a quiet machine" };

/**
 * `--profile` end to end: 3,000 frames cutting every 25 frames between a `SplitView` mid-wipe and a `Gallery` of 12
 * `<Stage>`s. A stage slot or fence kept past its shot would grow the device's allocation (`gpu_alloc_mb`, an
 * `IOSurface`-backed texture is in it) by each shot's slots and the footprint with it. The exact object counts are
 * `oxtrope-engine`'s `leak_tests` (weak references to every slot texture and fence); here the readings a leak raises
 * and the machine's load does not.
 *
 * Each reading is a floor: the smallest value in a window of frames, which is what the shots keep. Load adds on top of
 * it for a while (frames in flight, pages the OS takes and gives back); a leak raises it by the same amount every shot.
 * The windows are frames 1000–1249 and 2750–2999 (500-frame windows for the footprint, see below): from frame 1,000,
 * after the warm-up, and at least 1,500 frames apart, so at least 30 gallery shots and 30 split shots lie between their
 * floors.
 * - `gpu_alloc_mb` (`MTLDevice.currentAllocatedSize`) moves in the allocator's 16 KB pages. Its floor rose by at most
 *   32 pages (0.5 MB) in 322 runs alone, under `yes` ×10, under three parallel cargo builds and under the full parallel
 *   suite, where single readings from frame 1,000 on span up to 61 pages. The bound is 64 pages (1 MB): a leak of
 *   3 pages (48 KB) per gallery shot fails it; a gallery shot's 12 stages hold about 30 pages, and a kept 256 × 256
 *   texture per gallery shot raises the floor 16 pages a shot.
 * - `v8_heap_mb` (`used_heap_size`) after the collection `Leaks` runs at each shot end (its "shot" evictor calls `gc()`,
 *   without which V8's first full collection falls between frames 1500 and 3000 at a time set by the load): its floor
 *   rose by 0.50–0.61 MB in 148 such runs, with or without load (V8's own code and feedback: most of it by frame 2,000,
 *   then about 1 KB a shot to frame 12,000). The bound is 1 MB: a JS object graph of 9 KB kept per shot fails it.
 * - `footprint_mb`: macOS takes pages back and gives them again under load, and a block of +115 MB comes and goes
 *   within about 400 frames, so its floor is taken over 500 frames (1000–1499 and 2500–2999, 40 shots apart). It moved
 *   by −39 to +30 MB in those 148 runs; the bound is 64 MB, so a native leak of 2.6 MB per shot fails it. That is
 *   coarse; the footprint's slope, which load disturbs, is checked by the timed test below.
 */
void test("3,000 frames of dynamic stages hold the GPU allocation, the V8 heap and the footprint (--profile)", darwin, () => {
  const lines = leaksRun();
  const rise = (field: "gpu_alloc_mb" | "v8_heap_mb", bound: number): void => {
    const a = floorOf(lines, field, 1000, 1250);
    const b = floorOf(lines, field, 2750, 3000);
    assert.ok(b - a <= bound, `${field} floor ${String(a)} -> ${String(b)}`);
  };
  assert.ok(lines.every((l) => l.gpu_alloc_mb > 0));
  rise("gpu_alloc_mb", 1);
  rise("v8_heap_mb", 1);
  const a = floorOf(lines, "footprint_mb", 1000, 1500);
  const b = floorOf(lines, "footprint_mb", 2500, 3000);
  assert.ok(b - a <= 64, `footprint_mb floor ${a.toFixed(1)} -> ${b.toFixed(1)}`);
});

/**
 * The memory drift of the same frames, timed (alone on a quiet machine): the Theil–Sen slope of `footprint_mb` from
 * frame 1,000, here the frame-10 readings of the gallery shots, frames 1035–2985 (40 readings, 780 pairs; the count is
 * even, so the median is the mean of the two middle slopes), at most 20 MB per 1,000 frames: 2.0–9.7 alone. A scene
 * that keeps a new 512 KB array per shot fails it (22.5–25.1), one that keeps 256 KB per shot (10 MB per 1,000 frames)
 * stays under the limit (13.5–13.9). Under three parallel builds the slope of the same scene reached 26, so it is not
 * part of `npm test`.
 */
void test("timed: the footprint's drift over 3,000 frames of dynamic stages (--profile)", timed, () => {
  const lines = leaksRun();
  const samples: { frame: number; mb: number }[] = [];
  for (let f = 1035; f < 3000; f += 50) samples.push({ frame: f, mb: lines[f]?.footprint_mb ?? NaN });
  const slopes = samples.flatMap((a, i) => samples.slice(i + 1).map((b) => ((b.mb - a.mb) / (b.frame - a.frame)) * 1000)).sort((a, b) => a - b);
  // 39 · 40 / 2 = 780 pairs: the mean of the two middle ones.
  assert.equal(slopes.length, 780);
  const slope = ((slopes[389] ?? NaN) + (slopes[390] ?? NaN)) / 2;
  const trace = samples.map((x) => `${String(x.frame)}:${x.mb.toFixed(0)}`).join(" ");
  assert.ok(slope <= 20, `footprint_mb grows ${slope.toFixed(1)} MB per 1,000 frames: ${trace}`);
});
