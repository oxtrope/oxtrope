// The debugging tools on the engine test scenes `scenes/still/` and `scenes/render/`: `--record` with
// `oxtrope replay` (the replayed PNG is bitwise the recording's), `--trace` (telemetry
// on a Chrome Trace timeline), `OXTROPE_METAL_CAPTURE` (a `.gputrace` for Xcode) and the launcher's `--inspect`
// (the Node inspector, source maps from oxc). Runs the built `dist/oxtrope.js` and `oxtrope-replay`.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { bin, SCALES, scenesDir } from "./goldens.ts";

const darwin = { skip: process.platform !== "darwin" };
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-tools-")));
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

/** `oxtrope <args>` in the engine test scene `scene`, with a private `HOME` (the render lock). */
const cli = (scene: "still" | "render", args: readonly string[], extra: NodeJS.ProcessEnv = {}): Result => {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extra };
  delete env.NODE_ENV;
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: join(scenesDir, scene), encoding: "utf8", env, timeout: 120_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

const ok = (r: Result): Result => {
  assert.equal(r.status, 0, r.stderr);
  return r;
};

let dirs = 0;
const outDir = (): string => {
  const d = join(tmp, String(dirs++));
  mkdirSync(d);
  return d;
};

/** The frames of a recording (`record.json`), in drawing order. */
const recorded = (rec: string): number[] => (JSON.parse(readFileSync(join(rec, "record.json"), "utf8")) as { frames: number[] }).frames;

/**
 * One recording replayed: `oxtrope replay` writes, for every recorded frame, the bytes of the
 * recording's `frame.png`; with `out`, each also equals the PNG the run itself wrote there.
 */
function replays(scene: "still" | "render", rec: string, label: string, out?: (frame: number) => string): void {
  const frames = recorded(rec);
  assert.ok(frames.length > 0, label);
  const replayed = join(rec, "..", `replayed-${String(dirs++)}`);
  const r = ok(cli(scene, ["replay", rec, `--out=${join(replayed, "{frame}.png")}`]));
  // Nothing on stdout: the PNGs are the output.
  assert.equal(r.stdout, "");
  assert.deepEqual(readdirSync(replayed).sort(), frames.map((f) => `${String(f)}.png`).sort(), label);
  for (const f of frames) {
    const recording = readFileSync(join(rec, String(f), "frame.png"));
    assert.ok(readFileSync(join(replayed, `${String(f)}.png`)).equals(recording), `${label}: frame ${String(f)} replayed`);
    if (out !== undefined) assert.ok(readFileSync(out(f)).equals(recording), `${label}: frame ${String(f)} recorded as written`);
  }
}

/** A directory of clips made by `ffmpeg` (generated test media), mapped to `clips/`. */
function clipDir(): string {
  const dir = join(tmp, "clips");
  if (existsSync(join(dir, "clip.mp4"))) return dir;
  mkdirSync(dir, { recursive: true });
  const r = spawnSync("ffmpeg", ["-y", "-v", "error", "-nostdin", "-f", "lavfi", "-i",
    "color=black:s=32x16:r=24:d=1,format=yuv420p,geq=lum='16+4*X+8*N':cb='128+4*N':cr='160-2*Y'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "12", "-bf", "2", join(dir, "clip.mp4")], { encoding: "utf8" });
  assert.equal(r.status, 0, `ffmpeg on PATH: ${r.error?.message ?? r.stderr}`);
  return dir;
}

void test("replay: still --record replayed without JS gives each frame's PNG bitwise, equal to the still's own", darwin, () => {
  // Solid, SVG and Sprite layers (a canvas Sprite) and a group clip over 8 frames; stages composed with 2D layers at
  // every output scale (slots of their buckets, grade, Y-flip); EXIF-oriented images; a Sprite cutout; SVG text with
  // font fallbacks; a <Video> layer through the clip decoder.
  const cases: { id: string; flags: readonly string[] }[] = [
    { id: "Layers", flags: ["--frames=0-7"] },
    ...["StageComposed", "Composed2D"].flatMap((id) => SCALES.map((s) => ({ id, flags: s.flags }))),
    { id: "StageLayer", flags: [] },
    { id: "Orientation", flags: [] },
    { id: "SpriteFit", flags: [] },
    { id: "SvgFontWarning", flags: ["--frames=0-1"] },
    { id: "VideoLayer", flags: ["--frame=4,0,10", `--public-override=clips=${clipDir()}`, `--props=${JSON.stringify({ src: "clip.mp4", fit: "contain" })}`] },
  ];
  for (const { id, flags } of cases) {
    const dir = outDir();
    const rec = join(dir, "rec");
    ok(cli("still", ["still", "index.tsx", id, join(dir, "{frame}.png"), ...flags, `--record=${rec}`]));
    replays("still", rec, `${id} ${flags.join(" ")}`, (f) => join(dir, `${String(f)}.png`));
  }
});

void test("replay: render --record (a Video session) with a registered font replays to its PNGs; transparent raw output keeps alpha", darwin, () => {
  const dir = outDir();
  const font = join(dir, "scene-font.ttf");
  copyFileSync(join(import.meta.dirname, "../../../crates/oxtrope-compositor/src/fonts/testdata/marks.ttf"), font);
  const rec = join(dir, "rec");
  // `Text` in the registered face, installed faces through `Text`, canvas and an SVG `<text>`.
  ok(cli("render", ["render", "index.tsx", "Fonts", join(dir, "fonts.mp4"), `--record=${rec}`], { OX_SCENE_FONT: font }));
  const header = JSON.parse(readFileSync(join(rec, "record.json"), "utf8")) as {
    fonts: { family: string; path: string; sha256: string }[]; transparent: boolean;
  };
  assert.deepEqual(header.fonts.map((f) => [f.family, f.path]), [["BF Scene Font", font]]);
  assert.match(header.fonts[0]?.sha256 ?? "", /^[0-9a-f]{64}$/);
  // An MP4 has no alpha: the recorded PNG is RGB, as a still without --transparent.
  assert.equal(header.transparent, false);
  replays("render", rec, "Fonts");
  // Without --out the PNGs go into <record-dir>/replay/.
  ok(cli("render", ["replay", rec]));
  assert.deepEqual(readdirSync(join(rec, "replay")).sort(), ["0.png", "1.png"]);
  // A registered font file changed since the recording: refused, named (code 2).
  writeFileSync(font, Buffer.concat([readFileSync(font), Buffer.from([0])]));
  const changed = cli("render", ["replay", rec]);
  assert.equal(changed.status, 2, changed.stderr);
  assert.ok(changed.stderr.includes(`font file ${font} changed since it was recorded`), changed.stderr);

  // --raw-rgba --transparent: the recording's PNG carries straight alpha.
  const alpha = join(dir, "alpha");
  const raw = spawnSync(process.execPath, [bin, "render", "index.tsx", "Alpha", "--raw-rgba", "--transparent", `--record=${alpha}`],
                        { cwd: join(scenesDir, "render"), env: { ...process.env, HOME: home }, maxBuffer: 1 << 26, timeout: 120_000 });
  assert.equal(raw.status, 0, raw.stderr.toString());
  assert.equal((JSON.parse(readFileSync(join(alpha, "record.json"), "utf8")) as { transparent: boolean }).transparent, true);
  replays("render", alpha, "Alpha");
});

void test("--record: record.json, and per frame packet.json, stage PNGs, the layers' pixels and frame.png; a stale frame file goes", darwin, () => {
  const dir = outDir();
  const rec = join(dir, "rec");
  // An earlier run that was stopped: its mark is there before its first picture.
  mkdirSync(join(rec, "0"), { recursive: true });
  writeFileSync(join(rec, "0", ".oxtrope-record"), "");
  writeFileSync(join(rec, "0", "image-9.png"), "stale");
  writeFileSync(join(rec, "keep.txt"), "mine");
  ok(cli("still", ["still", "index.tsx", "StageComposed", join(dir, "v.png"), "--scale=0.5", "--dpr=1", `--record=${rec}`]));
  assert.deepEqual(readdirSync(rec).sort(), ["0", "keep.txt", "record.json"]);
  const header = JSON.parse(readFileSync(join(rec, "record.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual([header.format, header.version, header.composition, header.width, header.height, header.fps, header.frames],
    ["oxtrope-record", 1, "StageComposed", 24, 15, 30, [0]]);
  const packet = JSON.parse(readFileSync(join(rec, "0", "packet.json"), "utf8")) as {
    frame: number; layers: { kind: string; svg?: string }[]; stages: { stage_id: number; seq: number; width: number; height: number; slot: number[]; file: string }[];
  };
  assert.equal(packet.frame, 0);
  assert.deepEqual(packet.layers.map((l) => l.kind), ["Solid", "Solid", "Stage3d", "Solid", "Stage3d", "Svg"]);
  // Each stage frame at its active size (W·dpr), with the size of the slot it was drawn in.
  assert.deepEqual(packet.stages.map((s) => [s.width, s.height, ...s.slot]), [[16, 16, 48, 30], [22, 22, 48, 30]]);
  const files = readdirSync(join(rec, "0")).sort();
  assert.deepEqual(files, [".oxtrope-record", "frame.png", "layer-5.svg", "packet.json", ...packet.stages.map((s) => s.file)].sort());
  assert.ok(readFileSync(join(rec, "0", "frame.png")).equals(readFileSync(join(dir, "v.png"))));
  // A directory that is no recording, and several frames into a path without {frame}: code 2, nothing written.
  const none = cli("still", ["replay", dir]);
  assert.equal(none.status, 2, none.stderr);
  assert.match(none.stderr, /^oxtrope: 2 recording .*record\.json: no such file: not a --record recording/m);
  const many = join(dir, "many");
  ok(cli("still", ["still", "index.tsx", "Layers", join(dir, "{frame}.png"), "--frames=0-1", `--record=${many}`]));
  const single = cli("still", ["replay", many, `--out=${join(dir, "one", "x.png")}`]);
  assert.equal(single.status, 2, single.stderr);
  assert.ok(!existsSync(join(dir, "one")));
  assert.equal(cli("still", ["still", "index.tsx", "Layers", join(dir, "w.png"), "--record="]).status, 2);

  // The clip and font files a recording names carry their SHA-256: a file changed since is refused (code 2, named).
  const clips = join(dir, "clips");
  mkdirSync(clips);
  copyFileSync(join(clipDir(), "clip.mp4"), join(clips, "clip.mp4"));
  const vid = join(dir, "vid");
  ok(cli("still", ["still", "index.tsx", "VideoLayer", join(dir, "vid.png"), `--public-override=clips=${clips}`,
    `--props=${JSON.stringify({ src: "clip.mp4", fit: "contain" })}`, `--record=${vid}`]));
  const packetOf = JSON.parse(readFileSync(join(vid, "0", "packet.json"), "utf8")) as { layers: { kind: string; sha256?: string }[] };
  assert.match(packetOf.layers.find((l) => l.kind === "Video")?.sha256 ?? "", /^[0-9a-f]{64}$/);
  writeFileSync(join(clips, "clip.mp4"), Buffer.concat([readFileSync(join(clips, "clip.mp4")), Buffer.from([0])]));
  const changed = cli("still", ["replay", vid]);
  assert.equal(changed.status, 2, changed.stderr);
  assert.ok(changed.stderr.includes(`clip file ${join(clips, "clip.mp4")} changed since it was recorded`), changed.stderr);
});

void test("--dump-layers and --record twice over every layer kind: the second run replaces each file and leaves the user's", darwin, () => {
  const dir = outDir();
  for (const flag of ["dump-layers", "record"]) {
    const tool = join(dir, flag);
    const run = (id: string): Result =>
      ok(cli("still", ["still", "index.tsx", id, join(dir, "f.png"), `--public-override=clips=${clipDir()}`, `--${flag}=${tool}`]));
    const files = (): string[] => readdirSync(join(tool, "0")).sort();
    run("EveryLayer");
    const first = files();
    const packet = JSON.parse(readFileSync(join(tool, "0", "packet.json"), "utf8")) as { layers: { kind: string }[] };
    assert.deepEqual([...new Set(packet.layers.map((l) => l.kind))].sort(), ["Backdrop", "Solid", "Sprite", "Stage3d", "Svg", "Video"]);
    // Each form of name the tool has is among them.
    assert.deepEqual([...new Set(first.map((f) => f.replace(/\d+/g, "#")))].sort(), flag === "record"
      ? [".oxtrope-record", "frame.png", "image-#.png", "image-svg-#.svg", "layer-#.svg", "packet.json", "stage-#-#.png"]
      : [".oxtrope-dump-layers", "layer-#.png", "layer-#.svg", "packet.json", "stage-#-#.png"]);
    writeFileSync(join(tool, "0", "notes.txt"), "mine");
    run("EveryLayer");
    assert.deepEqual(files(), [...first, "notes.txt"].sort());
    // A scene of one layer: a file that stays is one the tool forgot.
    run("SpriteOnly");
    const packetOnly = flag === "record" ? ["frame.png", "image-0.png"] : ["layer-0.png"];
    assert.deepEqual(files(), [`.oxtrope-${flag}`, ...packetOnly, "notes.txt", "packet.json"]);
    assert.equal(readFileSync(join(tool, "0", "notes.txt"), "utf8"), "mine");
  }
});

void test("--dump-layers and --record refuse a folder of the user's own before the first frame, and remove nothing", darwin, () => {
  for (const flag of ["dump-layers", "record"]) {
    const dir = outDir();
    const tool = join(dir, "tool");
    mkdirSync(join(tool, "2"), { recursive: true });
    writeFileSync(join(tool, "2", "photo.jpg"), "mine");
    const run = (id: string): Result =>
      cli("still", ["still", "index.tsx", id, join(dir, "{frame}.png"), "--frames=0-2", `--${flag}=${tool}`]);
    const refused = run("Layers");
    assert.equal(refused.status, 2, refused.stderr);
    assert.ok(refused.stderr.includes(join(tool, "2")) && refused.stderr.includes(`--${flag}`), refused.stderr);
    assert.deepEqual(readdirSync(dir), ["tool"], "no picture of an earlier frame");
    assert.deepEqual(readdirSync(tool, { recursive: true }).sort(), ["2", "2/photo.jpg"]);
    // With that folder gone the run writes its own, and a second run replaces them.
    rmSync(join(tool, "2"), { recursive: true });
    ok(run("Layers"));
    writeFileSync(join(tool, "2", "layer-99.svg"), "stale");
    ok(run("Layers"));
    assert.ok(!existsSync(join(tool, "2", "layer-99.svg")));
  }
  // Both into one folder: their files have the same names.
  const dir = outDir();
  const both = cli("still", ["still", "index.tsx", "Layers", join(dir, "a.png"), `--dump-layers=${join(dir, "t")}`, `--record=${join(dir, "t")}`]);
  assert.equal(both.status, 2, both.stderr);
  assert.match(both.stderr, /--dump-layers and --record need a folder each/);
  assert.deepEqual(readdirSync(dir), []);
});

interface TraceEvent {
  name: string;
  ph: string;
  tid: number;
  ts?: number;
  dur?: number;
  args: { name?: string; frame?: number };
}

/** The spans of a `--trace` file by track name, with the track names it declares. */
function trace(file: string): Map<string, TraceEvent[]> {
  const events = JSON.parse(readFileSync(file, "utf8")) as TraceEvent[];
  const names = new Map(events.filter((e) => e.ph === "M" && e.name === "thread_name").map((e) => [e.tid, e.args.name ?? ""]));
  const tracks = new Map<string, TraceEvent[]>([...names.values()].map((n) => [n, []]));
  for (const e of events.filter((e) => e.ph === "X")) {
    const track = names.get(e.tid);
    assert.ok(track !== undefined, `span ${e.name} on an unnamed track ${String(e.tid)}`);
    tracks.get(track)?.push(e);
  }
  return tracks;
}

void test("--trace: the frames on a Chrome Trace timeline, JS / GPU / compositor / encode, as --profile measures them", darwin, () => {
  const dir = outDir();
  // A render: three frames overlap in the pipeline.
  ok(cli("render", ["render", "index.tsx", "Colors", join(dir, "c.mp4"), "--frames=0-2", `--trace=${join(dir, "t.json")}`,
    `--profile=${join(dir, "p.jsonl")}`]));
  const tracks = trace(join(dir, "t.json"));
  assert.deepEqual([...tracks.keys()], ["JS", "compositor", "encode"]);
  const span = (track: string, frame: number, name = `frame ${String(frame)}`): TraceEvent => {
    const e = tracks.get(track)?.find((x) => x.name === name && x.args.frame === frame);
    assert.ok(e?.ts !== undefined && e.dur !== undefined, `${track} ${name}`);
    return e;
  };
  const profile = readFileSync(join(dir, "p.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, number>);
  const end = (e: TraceEvent): number => (e.ts ?? 0) + (e.dur ?? 0);
  // 1 µs of rounding between two stamps of one clock.
  const EPS = 1;
  for (const [i, frame] of [0, 1, 2].entries()) {
    const js = span("JS", frame);
    const wait = span("JS", frame, "wait");
    const composite = span("compositor", frame);
    const encode = span("encode", frame);
    // The durations are the profile line's milliseconds.
    for (const [e, field] of [[js, "js_ms"], [wait, "wait_ms"], [composite, "composite_ms"], [encode, "encode_ms"]] as const)
      assert.ok(Math.abs((e.dur ?? 0) / 1e3 - (profile[i]?.[field] ?? NaN)) < 1e-6, `${field} of frame ${String(frame)}`);
    // The frame passes JS, then the channel, the compositor and the sink, in that order.
    assert.ok(end(js) <= (wait.ts ?? 0) + EPS && end(wait) <= (composite.ts ?? 0) + EPS && end(composite) <= (encode.ts ?? 0) + EPS,
      JSON.stringify({ js, wait, composite, encode }));
  }
  // A still with two stages: one GPU track per stage, the frame's stage spans on them (gpu_ms is the largest).
  ok(cli("still", ["still", "index.tsx", "StageComposed", join(dir, "s.png"), `--trace=${join(dir, "s.json")}`, `--profile=${join(dir, "s.jsonl")}`]));
  const still = trace(join(dir, "s.json"));
  const gpu = [...still.entries()].filter(([name]) => name.startsWith("GPU stage "));
  assert.equal(gpu.length, 2, [...still.keys()].join(", "));
  const gpuMs = (JSON.parse(readFileSync(join(dir, "s.jsonl"), "utf8")) as { gpu_ms: number }).gpu_ms;
  const longest = Math.max(...gpu.flatMap(([, spans]) => spans.map((s) => (s.dur ?? 0) / 1e3)));
  assert.ok(Math.abs(longest - gpuMs) < 1e-6, `${String(longest)} vs ${String(gpuMs)}`);
  assert.equal(cli("still", ["still", "index.tsx", "Layers", join(dir, "w.png"), "--trace="]).status, 2);
});

void test("OXTROPE_METAL_CAPTURE=<frame>: the frame's .gputrace for Xcode beside the output; a bad value is code 2", darwin, () => {
  const dir = outDir();
  const r = ok(cli("still", ["still", "index.tsx", "StageComposed", join(dir, "{frame}.png"), "--frames=0"], { OXTROPE_METAL_CAPTURE: "0" }));
  const doc = join(dir, "oxtrope-0.gputrace");
  assert.ok(statSync(doc).isDirectory(), "a GPU trace document (a bundle)");
  assert.ok(readdirSync(doc).length > 0);
  assert.ok(r.stderr.includes(`oxtrope: Metal capture of frame 0: ${doc}`), r.stderr);
  // A frame the run does not draw captures nothing.
  const other = outDir();
  ok(cli("still", ["still", "index.tsx", "Layers", join(other, "{frame}.png"), "--frames=0"], { OXTROPE_METAL_CAPTURE: "5" }));
  assert.deepEqual(readdirSync(other), ["0.png"]);
  const bad = cli("still", ["still", "index.tsx", "Layers", join(other, "b.png")], { OXTROPE_METAL_CAPTURE: "x" });
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /OXTROPE_METAL_CAPTURE=x: expected a frame number/);
  // oxtrope replay captures the replayed frame the same way, beside its PNGs.
  const rec = join(dir, "rec");
  ok(cli("still", ["still", "index.tsx", "StageComposed", join(dir, "r.png"), `--record=${rec}`]));
  const replayed = join(dir, "replayed");
  const rr = ok(cli("still", ["replay", rec, `--out=${join(replayed, "{frame}.png")}`], { OXTROPE_METAL_CAPTURE: "0" }));
  const replayDoc = join(replayed, "oxtrope-0.gputrace");
  assert.ok(statSync(replayDoc).isDirectory() && readdirSync(replayDoc).length > 0, "the replay's GPU trace document");
  assert.ok(rr.stderr.includes(`oxtrope: Metal capture of frame 0: ${replayDoc}`), rr.stderr);
});

void test("--inspect: the child runs under the Node inspector, the scene's source with its oxc source map", darwin, async () => {
  const dir = outDir();
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env.NODE_ENV;
  // `Slow` spends 20 ms of JS per frame: the run lasts while the test attaches.
  const child = spawn(process.execPath, [bin, "still", "index.tsx", "Slow", join(dir, "{frame}.png"), "--frames=0-149", "--inspect=127.0.0.1:0"],
                      { cwd: join(scenesDir, "render"), env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  const url = await new Promise<string>((resolve, reject) => {
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      const m = /Debugger listening on (ws:\/\/\S+)/.exec(stderr);
      if (m?.[1] !== undefined) resolve(m[1]);
    });
    child.on("exit", () => {
      reject(new Error(`no inspector: ${stderr}`));
    });
  });
  const ws = new WebSocket(url);
  const scene = join(scenesDir, "render", "index.tsx");
  const parsed = await new Promise<{ url: string; sourceMapURL: string }>((resolve, reject) => {
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Debugger.enable" }));
    });
    ws.addEventListener("message", (m) => {
      const msg = JSON.parse(String(m.data)) as { method?: string; params?: { url: string; sourceMapURL: string } };
      if (msg.method === "Debugger.scriptParsed" && msg.params?.url.endsWith(scene)) resolve(msg.params);
    });
    ws.addEventListener("error", () => {
      reject(new Error("inspector connection failed"));
    });
  });
  ws.close();
  // The loader's transform carries an inline source map: DevTools shows the TSX.
  assert.match(parsed.sourceMapURL, /^data:application\/json;base64,/);
  const map = JSON.parse(Buffer.from(parsed.sourceMapURL.split(",")[1] ?? "", "base64").toString("utf8")) as { sources: string[] };
  assert.ok(map.sources.some((s) => s.endsWith("index.tsx")), map.sources.join(", "));
  assert.equal(await exited, 0, stderr);
  assert.equal(readdirSync(dir).length, 150);
});
