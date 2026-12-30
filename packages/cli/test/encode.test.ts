// `oxtrope render` with its sinks and encoder flags on the engine test scene `scenes/render/`: `--codec=hevc` and
// `--codec=x264 --crf`, `--pixel-format=yuv420p10le`, `--raw-rgba` (straight RGBA8 on stdout, equal to the
// `still --transparent` PNG) piped into an `ffmpeg` overlay (`overlay=0:0:format=auto`), `--audio` (repeatable), the
// declared tracks of `audio(props)` it replaces, and the full-scale warning. The container checks per codec, the
// micro-renders and the padded widths are in the Rust tests (`oxtrope-engine` `video_tests`, `oxtrope-encode`
// `macos::codec_tests`), with error injection in the sink threads. FFmpeg on `PATH` reads the outputs; without it a
// test is skipped with its reason, except with `CI` set (there a missing ffmpeg/ffprobe fails); without `libx264` only
// the x264 cases are skipped. The sound file is made here. `HOME` is a temporary directory (the render lock is this
// file's).
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { bin, scenesDir } from "./goldens.ts";

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const x264 = ffmpeg && /\blibx264\b/.test(spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout);
const ci = process.env.CI !== undefined;
const skip = (needs: "ffmpeg" | "x264"): { skip: string | false } => ({
  skip: process.platform !== "darwin" ? "macOS only"
    : !ffmpeg ? (ci ? "no ffmpeg/ffprobe on PATH: the CI test below fails" : "no ffmpeg/ffprobe on PATH (FFmpeg reads the outputs)")
    : needs === "x264" && !x264 ? "this ffmpeg has no libx264"
    : false,
});

void test("CI: ffmpeg and ffprobe are on PATH (FFmpeg reads the outputs)", { skip: process.platform === "darwin" && ci ? false : "not CI" }, () => {
  assert.ok(ffmpeg, "CI is set and ffmpeg/ffprobe are missing");
});

const scene = join(scenesDir, "render");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-encode-")));
const home = join(tmp, "home");
mkdirSync(home);
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const env = (): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete e.NODE_ENV;
  return e;
};

interface Result {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

const cli = (command: "render" | "still", args: readonly string[]): Result => {
  const r = spawnSync(process.execPath, [bin, command, "index.tsx", ...args], { cwd: scene, env: env(), timeout: 120_000, maxBuffer: 64 << 20 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr.toString() };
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

const W = 64;
const H = 36;

/** `ffprobe` of the streams: one record per stream. */
function streams(file: string): Record<string, string | number>[] {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries",
    "stream=codec_type,codec_name,codec_tag_string,profile,pix_fmt,width,height,nb_frames,duration,sample_rate,channels",
    "-of", "json", file], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return (JSON.parse(r.stdout) as { streams: Record<string, string | number>[] }).streams;
}

/** `ffmpeg` decoding `args`' input to raw bytes on stdout. */
function decode(args: readonly string[]): Buffer {
  const r = spawnSync("ffmpeg", ["-v", "error", ...args, "-"], { maxBuffer: 64 << 20 });
  assert.equal(r.status, 0, r.stderr.toString());
  return r.stdout;
}

void test("--codec=hevc writes HEVC Main in hvc1, every frame", skip("ffmpeg"), () => {
  const dir = outDir();
  const hevc = join(dir, "hevc.mp4");
  ok(cli("render", ["Held", hevc, "--frames=0-29", "--codec=hevc", "--quality=0.6"]));
  const [h] = streams(hevc);
  assert.deepEqual([h?.codec_name, h?.codec_tag_string, h?.profile, h?.pix_fmt, h?.nb_frames], ["hevc", "hvc1", "Main", "yuv420p", "30"]);
});

void test("--codec=hevc --pixel-format=yuv420p10le writes HEVC Main 10 in hvc1, yuv420p10le, every frame", skip("ffmpeg"), () => {
  const dir = outDir();
  const hevc = join(dir, "hevc10.mp4");
  ok(cli("render", ["Held", hevc, "--frames=0-29", "--codec=hevc", "--pixel-format=yuv420p10le"]));
  const [h] = streams(hevc);
  assert.deepEqual([h?.codec_name, h?.codec_tag_string, h?.profile, h?.pix_fmt, h?.nb_frames], ["hevc", "hvc1", "Main 10", "yuv420p10le", "30"]);
});

void test("--codec=x264 --crf writes H.264 through ffmpeg, every frame", skip("x264"), () => {
  const dir = outDir();
  const avc = join(dir, "x264.mp4");
  ok(cli("render", ["Held", avc, "--frames=0-29", "--codec=x264", "--crf=12", "--encode-preset=draft"]));
  const [a] = streams(avc);
  assert.deepEqual([a?.codec_name, a?.pix_fmt, a?.width, a?.height, a?.nb_frames], ["h264", "yuv420p", W, H, "30"]);
});

void test("--raw-rgba: straight RGBA8 frames on stdout, each the still --transparent PNG; without --transparent opaque", skip("ffmpeg"), () => {
  const dir = outDir();
  const r = ok(cli("render", ["Alpha", "--raw-rgba", "--transparent"]));
  const size = W * H * 4;
  assert.equal(r.stdout.length, 4 * size, "4 frames of 64×36 RGBA8");
  ok(cli("still", ["Alpha", join(dir, "a.png"), "--transparent", "--frame=2"]));
  const png = decode(["-i", join(dir, "a.png"), "-f", "rawvideo", "-pix_fmt", "rgba"]);
  assert.ok(r.stdout.subarray(2 * size, 3 * size).equals(png), "frame 2 equals the PNG");
  // The half-transparent white is straight: white at α 128, not a premultiplied gray.
  const left = r.stdout.subarray(((H / 2) * W + 8) * 4, ((H / 2) * W + 8) * 4 + 4);
  assert.deepEqual([...left], [255, 255, 255, 128]);
  // `-` names stdout too; without --transparent each pixel is flattened over black, alpha 255.
  const opaque = ok(cli("render", ["Alpha", "-", "--raw-rgba", "--frames=0"]));
  assert.equal(opaque.stdout.length, size);
  assert.deepEqual([...opaque.stdout.subarray(((H / 2) * W + 8) * 4, ((H / 2) * W + 8) * 4 + 4)], [128, 128, 128, 255]);
});

void test("overlay with alpha: --raw-rgba through an ffmpeg overlay command (overlay=0:0:format=auto) has no dark fringes", skip("ffmpeg"), async () => {
  const dir = outDir();
  const out = join(dir, "over.rgb");
  // The engine's stdout goes straight into ffmpeg's stdin.
  const engine = spawn(process.execPath, [bin, "render", "index.tsx", "Alpha", "--transparent", "--raw-rgba"], { cwd: scene, env: env(), stdio: ["ignore", "pipe", "pipe"] });
  const ff = spawn("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=0x2040c0:s=${String(W)}x${String(H)}:r=30:d=1`,
    "-f", "rawvideo", "-pix_fmt", "rgba", "-s", `${String(W)}x${String(H)}`, "-r", "30", "-i", "pipe:0",
    "-filter_complex", "[0:v][1:v]overlay=0:0:format=auto:shortest=1", "-f", "rawvideo", "-pix_fmt", "rgb24", out],
    { stdio: ["pipe", "ignore", "pipe"] });
  engine.stdout.pipe(ff.stdin);
  let engineErr = "";
  engine.stderr.on("data", (d: Buffer) => (engineErr += d.toString()));
  let ffErr = "";
  ff.stderr.on("data", (d: Buffer) => (ffErr += d.toString()));
  const exit = (p: typeof engine | typeof ff): Promise<number | null> => new Promise((done) => p.on("close", (code: number | null) => {
    done(code);
  }));
  const [ec, fc] = await Promise.all([exit(engine), exit(ff)]);
  assert.equal(ec, 0, engineErr);
  assert.equal(fc, 0, ffErr);
  const frames = readFileSync(out);
  assert.equal(frames.length, 4 * W * H * 3);
  const px = (f: number, x: number, y: number): number[] => [...frames.subarray(((f * H + y) * W + x) * 3, ((f * H + y) * W + x) * 3 + 3)];
  const bg = [0x20, 0x40, 0xc0];
  for (let f = 0; f < 4; f++) {
    // Straight alpha over the background: white·0.5 + bg·0.5. A premultiplied stream read as straight would give
    // 128·0.5 + bg·0.5 (a dark fringe of about 64 code values).
    const want = bg.map((c) => (255 * 128 + c * 127) / 255);
    px(f, 8, H / 2).forEach((v, i) => {
      assert.ok(Math.abs(v - (want[i] ?? 0)) <= 2, `frame ${String(f)} white over bg: ${String(px(f, 8, H / 2))} vs ${String(want)}`);
    });
    assert.deepEqual(px(f, W - 8, H / 2), [255, 128, 0], `frame ${String(f)} opaque orange`);
  }
});

/** A 48 kHz mono 16-bit WAV of `seconds`: silence, then a 1 kHz tone from `onset` seconds. */
function wav(file: string, seconds: number, onset: number, amplitude = 0.5): void {
  const n = Math.round(seconds * 48_000);
  const b = Buffer.alloc(44 + n * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + n * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48_000, 24);
  b.writeUInt32LE(96_000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / 48_000;
    b.writeInt16LE(t >= onset ? Math.round(amplitude * Math.sin(2 * Math.PI * 1000 * t) * 32767) : 0, 44 + i * 2);
  }
  writeFileSync(file, b);
}

void test("--audio on both MP4 sinks: --frames=A-B with @0 gives the sound from A/fps, (B−A+1)/fps long; the video is the same", skip("ffmpeg"), () => {
  const dir = outDir();
  const tone = join(dir, "tone.wav");
  // The tone starts 0.25 s after frame 10 of the composition.
  wav(tone, 6, 10 / 30 + 0.25);
  // The x264 case needs libx264; the VideoToolbox case does not.
  for (const codec of x264 ? ["h264", "x264"] : ["h264"]) {
    const plain = join(dir, `${codec}-plain.mp4`);
    const out = join(dir, `${codec}.mp4`);
    ok(cli("render", ["Colors", plain, "--frames=10-25", `--codec=${codec}`]));
    ok(cli("render", ["Colors", out, "--frames=10-25", `--codec=${codec}`, `--audio=${tone}@0`]));
    const s = streams(out);
    const audio = s.find((x) => x.codec_type === "audio");
    assert.deepEqual([audio?.codec_name, audio?.sample_rate, audio?.channels], ["aac", "48000", 2], codec);
    assert.ok(Math.abs(Number(audio?.duration) - 16 / 30) <= 0.01, `${codec}: audio ${String(audio?.duration)} s`);
    // The decoded sound: the tone (10/30 + 0.25 s into the file) at 0.25 s of the output.
    const pcm = decode(["-i", out, "-map", "0:a:0", "-f", "s16le", "-ac", "1", "-ar", "48000"]);
    const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
    const onset = samples.findIndex((v) => Math.abs(v) > 4000) / 48_000;
    assert.ok(Math.abs(onset - 0.25) <= 0.01, `${codec}: onset ${String(onset)}`);
    assert.ok(Math.abs(samples.length / 48_000 - 16 / 30) <= 0.01, `${codec}: ${String(samples.length)} samples`);
    // The video is the render's: every frame, the same size as without sound (its bytes: the Rust pass-through test).
    const video = s.find((x) => x.codec_type === "video");
    const plainVideo = streams(plain).find((x) => x.codec_type === "video");
    assert.deepEqual([video?.nb_frames, video?.width, video?.height], [plainVideo?.nb_frames, plainVideo?.width, plainVideo?.height]);
    assert.equal(video?.nb_frames, "16");
  }
});

/** The left channel of an MP4's decoded sound, 48 kHz float (a mono file sounds alike in both channels of the mix). */
function sound(file: string): Float32Array {
  const pcm = decode(["-i", file, "-map", "0:a:0", "-af", "pan=mono|c0=c0", "-f", "f32le", "-ar", "48000"]);
  return new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length));
}

/** The first and the last sample (its end) louder than `level`, in seconds. */
function span(s: Float32Array, level: number): [number, number] {
  const loud = (v: number): boolean => Math.abs(v) > level;
  return [s.findIndex(loud) / 48_000, (s.findLastIndex(loud) + 1) / 48_000];
}

void test("declared tracks through the CLI: audio(props) tracks are mixed into the MP4 on both sinks; the video is every frame", skip("ffmpeg"), () => {
  const dir = outDir();
  wav(join(dir, "beep.wav"), 1, 0);
  wav(join(dir, "long.wav"), 5, 0);
  // `beep` at 1 s for 1 s; `long` from frame 75 (2.5 s), cut at the film's end (3 s), at half gain.
  const props = JSON.stringify({ tracks: [{ src: "beep.wav", at: 30 }, { src: "long.wav", at: 75, volume: [[75, 0.5]] }] });
  for (const codec of x264 ? ["h264", "x264"] : ["h264"]) {
    const out = join(dir, `${codec}.mp4`);
    const r = ok(cli("render", ["Voiced", out, `--codec=${codec}`, `--public-dir=${dir}`, `--props=${props}`]));
    assert.doesNotMatch(r.stderr, /clipped/);
    const s = sound(out);
    const [on, end] = span(s, 0.05);
    assert.ok(Math.abs(on - 1) <= 0.01, `${codec}: onset ${String(on)}`);
    assert.ok(Math.abs(end - 3) <= 0.01, `${codec}: end ${String(end)}`);
    // Between the tracks (2.0–2.5 s): silence. The mono sources (amplitude 0.5) sit in each channel at −3 dB:
    // 0.5/√2 at gain 1, half that at gain 0.5, each within 0.5 dB.
    const peak = (a: number, b: number): number => s.subarray(a * 48_000, b * 48_000).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    assert.ok(peak(2.05, 2.45) < 0.01, `${codec}: ${String(peak(2.05, 2.45))}`);
    const db = (got: number, want: number): number => Math.abs(20 * Math.log10(got / want));
    assert.ok(db(peak(1.1, 1.9), 0.5 / Math.SQRT2) <= 0.5, `${codec}: ${String(peak(1.1, 1.9))}`);
    assert.ok(db(peak(2.6, 2.9), 0.25 / Math.SQRT2) <= 0.5, `${codec}: ${String(peak(2.6, 2.9))}`);
    const video = streams(out).find((x) => x.codec_type === "video");
    assert.equal(video?.nb_frames, "90");
  }
});

void test("repeatable --audio: one track per flag, mixed; any --audio replaces the tracks of audio()", skip("ffmpeg"), () => {
  const dir = outDir();
  wav(join(dir, "beep.wav"), 1, 0);
  const tone = join(dir, "tone.wav");
  wav(tone, 0.5, 0);
  const props = JSON.stringify({ tracks: [{ src: "beep.wav", at: 30 }] });
  const out = join(dir, "flags.mp4");
  // Two --audio: the 0.5 s tone at 0 and at frame 60 (2 s); the declared beep at 1 s is not in the mix.
  ok(cli("render", ["Voiced", out, `--public-dir=${dir}`, `--props=${props}`, `--audio=${tone}`, `--audio=${tone}@60`]));
  const s = sound(out);
  const peak = (a: number, b: number): number => s.subarray(a * 48_000, b * 48_000).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(peak(0.1, 0.4) > 0.2, String(peak(0.1, 0.4)));
  assert.ok(peak(0.6, 1.9) < 0.01, `the declared track is replaced: ${String(peak(0.6, 1.9))}`);
  assert.ok(peak(2.1, 2.4) > 0.2, String(peak(2.1, 2.4)));
  assert.deepEqual(span(s, 0.05).map((t) => Math.round(t * 100) / 100), [0, 2.5]);
});

void test("a data: or blob: track src is mixed like a file (staged as a temporary file, removed after the render)", skip("ffmpeg"), () => {
  const dir = outDir();
  const file = join(dir, "beep.wav");
  wav(file, 1, 0);
  const data = `data:audio/wav;base64,${readFileSync(file).toString("base64")}`;
  for (const as of [undefined, "blob"]) {
    const props = JSON.stringify({ tracks: [{ src: data, at: 30, ...(as === undefined ? {} : { as }) }] });
    const out = join(dir, `${as ?? "data"}.mp4`);
    ok(cli("render", ["Voiced", out, `--props=${props}`]));
    const [on, end] = span(sound(out), 0.05);
    assert.ok(Math.abs(on - 1) <= 0.01 && Math.abs(end - 2) <= 0.01, `${as ?? "data"}: ${String(on)}–${String(end)}`);
    // No staged file is left next to the output.
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp.") || n === ".oxtrope-tmp"), []);
  }
  // A failed render removes it too: here skipped frames, refused after the track was staged.
  const props = JSON.stringify({ tracks: [{ src: data }] });
  const r = cli("render", ["Voiced", join(dir, "nth.mp4"), `--props=${props}`, "--every-nth-frame=2"]);
  assert.equal(r.status, 2, r.stderr);
  assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp.") || n === ".oxtrope-tmp"), []);
});

void test("a mix over full scale is clipped, with a warning naming the time and the tracks; the render succeeds", skip("ffmpeg"), () => {
  const dir = outDir();
  wav(join(dir, "loud.wav"), 3, 0, 0.8);
  const props = JSON.stringify({ tracks: [{ src: "loud.wav" }, { src: "loud.wav", at: 45 }] });
  const out = join(dir, "loud.mp4");
  const r = ok(cli("render", ["Voiced", out, `--public-dir=${dir}`, `--props=${props}`]));
  assert.match(
    r.stderr,
    /oxtrope: warning: the sound mix is over full scale and is clipped at full scale, first at 1\.50\d s of the output \(composition frame 45\); sounding there: sound track 1 \(.*loud\.wav\), sound track 2 \(.*loud\.wav\)/,
  );
  const s = sound(out);
  const peak = s.subarray(1.6 * 48_000, 2.9 * 48_000).reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(peak <= 1.1 && peak >= 0.95, String(peak));
  // `--log=error` keeps only the error line: no warning.
  const quiet = ok(cli("render", ["Voiced", out, `--public-dir=${dir}`, `--props=${props}`, "--log=error"]));
  assert.doesNotMatch(quiet.stderr, /clipped/);
});

void test("declared tracks with --every-nth-frame are code 2 before the first frame; an unreadable track file is code 2", skip("ffmpeg"), () => {
  const dir = outDir();
  wav(join(dir, "beep.wav"), 1, 0);
  writeFileSync(join(dir, "notes.wav"), "not a sound file");
  const out = join(dir, "x.mp4");
  const nth = cli("render", ["Voiced", out, `--public-dir=${dir}`, `--props=${JSON.stringify({ tracks: [{ src: "beep.wav" }] })}`, "--every-nth-frame=2"]);
  assert.equal(nth.status, 2, nth.stderr);
  assert.match(nth.stderr, /the sound tracks of audio\(\) with --every-nth-frame=2: the picture would play 2× faster than the sound/);
  const bad = cli("render", ["Voiced", out, `--public-dir=${dir}`, `--props=${JSON.stringify({ tracks: [{ src: "beep.wav" }, { src: "notes.wav" }] })}`]);
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /sound track 2 \(.*notes\.wav\): no sound track AVFoundation reads/);
});

void test("a --raw-rgba reader that closes the pipe ends the render with code 4, without hanging", skip("ffmpeg"), async () => {
  // `Slow` takes ~12 s for its 600 frames; the reader closes after the first bytes.
  const engine = spawn(process.execPath, [bin, "render", "index.tsx", "Slow", "--raw-rgba"], { cwd: scene, env: env(), stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  engine.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  engine.stdout.once("data", () => {
    engine.stdout.destroy();
  });
  const start = Date.now();
  const code = await new Promise<number | null>((done) => engine.on("close", (c: number | null) => {
    done(c);
  }));
  assert.equal(code, 4, stderr);
  assert.match(stderr, /stdout/);
  assert.ok(Date.now() - start < 8000, `${String(Date.now() - start)} ms`);
});

void test("a --raw-rgba reader that keeps the pipe open but stops reading ends the render with code 4 after gpu_wait_ms, without hanging", skip("ffmpeg"), async () => {
  // `Slow` takes ~12 s for its 600 frames; the reader takes the first bytes and then never reads again.
  const engine = spawn(process.execPath, [bin, "render", "index.tsx", "Slow", "--raw-rgba"], { cwd: scene, env: env(), stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  engine.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const stderrDone = new Promise((done) => engine.stderr.once("close", done));
  engine.stdout.once("data", () => {
    engine.stdout.pause();
  });
  const start = Date.now();
  // `exit`, not `close`: the paused stdout never ends.
  const code = await new Promise<number | null>((done) => engine.on("exit", (c: number | null) => {
    done(c);
  }));
  engine.stdout.destroy();
  // The error line may still be in the stderr pipe at `exit`.
  await stderrDone;
  assert.equal(code, 4, stderr);
  assert.match(stderr, /the --raw-rgba reader on stdout took no frame within 10000 ms/);
  assert.ok(Date.now() - start < 30_000, `${String(Date.now() - start)} ms`);
});
