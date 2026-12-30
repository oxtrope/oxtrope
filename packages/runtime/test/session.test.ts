// The `NoGpu` session, errors and exit codes.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { totalmem, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { RenderSession, type SessionConfig } from "../native/index.js";
import { EXIT_CODES, exitCodeOf } from "../src/core/errors.ts";

const config = (mode: SessionConfig["mode"] = "NoGpu"): SessionConfig => ({
  mode,
  public_dir: process.cwd(),
  public_overrides: [],
  stores: [],
  font_dirs: [],
  render_slots: 1,
});

/** Calls `fn` and returns the `code` of what it throws. */
const thrownCode = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "no error";
};

const rejection = async (p: Promise<unknown>): Promise<{ code?: unknown; message?: unknown }> => {
  try {
    await p;
  } catch (err) {
    return err as { code?: unknown; message?: unknown };
  }
  throw new Error("resolved");
};

void test("EXIT_CODES holds the documented codes; a JS error without OX_ is a scene error", () => {
  assert.deepEqual(EXIT_CODES, {
    OX_SCENE: 1, OX_USAGE: 2, OX_GPU: 3, OX_ENCODER: 4, OX_IO: 4, OX_MEMORY: 5, OX_INTERNAL: 6,
    OX_SIGINT: 130, OX_SIGTERM: 143,
  });
  for (const [code, exit] of Object.entries(EXIT_CODES)) {
    assert.equal(exitCodeOf(Object.assign(new Error("x"), { code })), exit);
  }
  assert.equal(exitCodeOf(new TypeError("x")), 1);
  assert.equal(exitCodeOf(Object.assign(new Error("x"), { code: "ERR_MODULE_NOT_FOUND" })), 1);
  assert.equal(exitCodeOf("thrown string"), 1);
});

void test("memory_snapshot of a NoGpu session: footprint, free, pressure, GPU fields 0", () => {
  const session = RenderSession.create(config());
  const s = session.memory_snapshot(process.memoryUsage().heapUsed);
  assert.ok(s.footprint > 0 && s.footprint < totalmem(), String(s.footprint));
  assert.ok(s.free > 0 && s.free < totalmem(), String(s.free));
  assert.equal(s.gpu_allocated, 0);
  assert.equal(s.gpu_budget, 0);
  assert.ok(["Normal", "Warn", "Critical"].includes(s.pressure), s.pressure);
  session.abort();
});

void test("NoGpu: Created -> Finishing -> Done through finish()", async () => {
  const session = RenderSession.create(config());
  const failed = session.failed();
  failed.catch(() => undefined);
  assert.equal(session.failed(), failed, "one promise per session");
  const before = session.memory_snapshot(0).footprint;
  const finishing = session.finish();
  // Finishing: every method but abort throws.
  assert.equal(thrownCode(() => session.memory_snapshot(0)), "OX_USAGE");
  assert.equal(thrownCode(() => session.finish()), "OX_USAGE");
  const report = await finishing;
  assert.equal(report.frames, 0);
  assert.equal(report.output, "");
  assert.equal(report.encode, undefined);
  assert.ok(report.peak_footprint_mb >= before / 2 ** 20 - 1, `${String(report.peak_footprint_mb)} MiB`);
  // Done: calls throw OX_USAGE, abort is a no-op.
  assert.equal(thrownCode(() => session.memory_snapshot(0)), "OX_USAGE");
  session.abort();
  assert.equal(thrownCode(() => session.memory_snapshot(0)), "OX_USAGE");
});

void test("abort is idempotent, rejects failed() and makes later calls throw the sticky error", async () => {
  const session = RenderSession.create(config());
  const failed = session.failed();
  session.abort();
  session.abort();
  const err = await rejection(failed);
  assert.equal(err.code, "OX_USAGE");
  assert.match(String(err.message), /session aborted/);
  assert.equal(thrownCode(() => session.memory_snapshot(0)), "OX_USAGE");
  assert.equal(thrownCode(() => session.finish()), "OX_USAGE");
  assert.equal(session.failed(), failed);
});

void test("abort while finishing waits for the finish task, which rejects with the sticky error", async () => {
  const session = RenderSession.create(config());
  const finishing = session.finish();
  session.abort();
  const err = await rejection(finishing);
  assert.equal(err.code, "OX_USAGE");
  assert.match(String(err.message), /session aborted/);
  assert.equal(thrownCode(() => session.memory_snapshot(0)), "OX_USAGE");
});

void test("abort after the finish task computed, before its callback: the promise still rejects with the sticky error", async () => {
  const session = RenderSession.create(config());
  const finishing = session.finish();
  // The NoGpu finish computes in the libuv pool within this busy wait; its callback runs only after this turn.
  const until = Date.now() + 300;
  while (Date.now() < until) { /* busy wait: the JS thread stays in this turn */ }
  session.abort();
  const err = await rejection(finishing);
  assert.equal(err.code, "OX_USAGE");
  assert.match(String(err.message), /session aborted/);
});

void test("NoGpu: submit_packet validates only, in Created; a canvas handle takes its size with an empty rgba", async () => {
  const session = RenderSession.create(config());
  const shot = [{ x: 0, y: 0, scale: 1, opacity: 1 }];
  session.upload_canvas_rgba(1, 6, 3, new Uint8Array(0));
  assert.equal(thrownCode(() => {
    session.upload_canvas_rgba(2, 1, 1, new Uint8Array(4));
  }), "OX_USAGE");
  session.submit_packet(0, shot, [], [
    { kind: "Solid", shot_idx: 0, group: 0, dst_rect: [0, 0, 8, 4], opacity: 1, rgba: [1, 0, 0, 1], path: "Rect[0]" },
    {
      kind: "Sprite", shot_idx: 0, group: 0, dst_rect: [0, 0, 6, 3], opacity: 1, blend: "screen", path: "Sprite[0]",
      sprite: { src: 1, uv: [0, 0, 1, 1], transform: [1, 0, 0, 1, 0, 0], tint: [1, 1, 1, 1], nearest: false, repeat: false },
    },
    { kind: "Stage3d", shot_idx: 0, group: 0, dst_rect: [0, 0, 8, 4], opacity: 1, path: "Stage[0]" },
  ]);
  // A blended group, panels outside a <Shot> around two shots; an unknown mode is
  // OX_USAGE naming the layer or group.
  const one = { x: 0, y: 0, scale: 1, opacity: 1 };
  const panel = { ...one, isolated: false };
  const solid = (i: number, blend?: string) => ({
    kind: "Solid" as const, shot_idx: i, group: 0, dst_rect: [0, 0, 8, 4], opacity: 1, rgba: [1, 0, 0, 1], path: `Rect[${String(i)}]`,
    ...(blend === undefined ? {} : { blend: blend as "multiply" }),
  });
  session.submit_packet(1, [panel, one, panel, { ...one, opacity: 0.5, blend: "overlay" }, panel], [{ parent: 0, opacity: 1, blend: "luminosity" }],
    [solid(0, "multiply"), solid(1), { ...solid(2, "hue"), group: 1 }, solid(3), solid(4, "screen")]);
  assert.throws(() => {
    session.submit_packet(1, shot, [], [solid(0, "plus-lighter")]);
  }, (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /layer 0: blend "plus-lighter"/.test((e as Error).message));
  assert.throws(() => {
    session.submit_packet(1, shot, [{ parent: 0, opacity: 1, blend: "Screen" as "screen" }], [solid(0)]);
  }, (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /group 1: blend "Screen"/.test((e as Error).message));
  // A shot's blend: an unknown one names the panel; a panel outside a <Shot> blends nothing as a whole.
  assert.throws(() => {
    session.submit_packet(1, [{ ...one, blend: "plus-lighter" as "screen" }], [], [solid(0)]);
  }, (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /panel 0: blend "plus-lighter"/.test((e as Error).message));
  assert.throws(() => {
    session.submit_packet(1, [{ ...panel, blend: "screen" }], [], [solid(0)]);
  }, (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /blend normal/.test((e as Error).message));
  // Fonts register before the first frame: OX_USAGE, as in Still after configure.
  assert.throws(() => {
    session.register_font("BF Late", "/System/Library/Fonts/Supplemental/Courier New.ttf", "400");
  }, (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /after configure or the first frame/.test((e as Error).message));
  // A refused packet throws with its code and leaves the session usable.
  assert.equal(thrownCode(() => {
    session.submit_packet(0, shot, [], [{
      kind: "Svg", shot_idx: 0, group: 0, dst_rect: [0, 0, 8, 4], opacity: 1, path: "Svg[0]",
      bytes: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><foreignObject/></svg>'),
    }]);
  }), "OX_SCENE");
  const report = await session.finish();
  assert.equal(report.frames, 0);
});

void test("failed() after the sticky error is an already rejected promise", async () => {
  const session = RenderSession.create(config());
  session.abort();
  const err = await rejection(session.failed());
  assert.equal(err.code, "OX_USAGE");
});

void test("Still and Video open the Metal device; configure takes PNG in Still, an MP4 or raw RGBA in Video, the rest code 2", () => {
  const video = RenderSession.create(config("Video"));
  const v = { width: 8, height: 8, fps: 30, total_frames: 1 };
  const mp4 = { path: "x.mp4", kind: "Mp4", encode_preset: "Final", transparent: false, scale: 1 } as const;
  // Each refusal comes before the render lock or a thread, and leaves the session in `Created` (a flag with the
  // wrong codec is code 2; 10-bit is HEVC only).
  for (const [out, message] of [
    [{ ...mp4, kind: "Png", path: "x.png" }, /does not write Png/],
    [{ ...mp4, kind: "RawPipe", codec: "hevc" }, /MP4 settings; a PNG or raw RGBA output takes none/],
    [{ ...mp4, codec: "vp9" }, /--codec=vp9: expected h264, hevc or x264/],
    [{ ...mp4, codec: "x264", quality: 0.5 }, /--quality is VideoToolbox only/],
    [{ ...mp4, codec: "hevc", crf: 20 }, /--crf is x264 only/],
    [{ ...mp4, crf: 20 }, /--crf is x264 only/],
    [{ ...mp4, codec: "x264", crf: 52 }, /--crf=52/],
    [{ ...mp4, pixel_format: "yuv420p10le" }, /10-bit is HEVC only/],
    [{ ...mp4, transparent: true }, /an MP4 has no alpha channel/],
    [{ ...mp4, quality: 2 }, /--quality=2/],
  ] as const) {
    assert.throws(() => video.configure(v, out), (e: Error & { code?: string }) => e.code === "OX_USAGE" && message.test(e.message), JSON.stringify(out));
  }
  video.abort();
  const still = RenderSession.create(config("Still"));
  assert.throws(() => still.configure(v, mp4), (e: Error & { code?: string }) => e.code === "OX_USAGE" && /does not write Mp4/.test(e.message));
  // `configure` is for GPU sessions only; a NoGpu session refuses it.
  assert.equal(thrownCode(() => {
    RenderSession.create(config()).configure(
      { width: 8, height: 8, fps: 30, total_frames: 1 },
      { path: "x.png", kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
    );
  }), "OX_USAGE");
  // submit_packet comes after configure.
  assert.equal(thrownCode(() => {
    still.submit_packet(0, [], [], []);
  }), "OX_USAGE");
  still.abort();
});

void test("configure returns the output size, round(W·scale) × round(H·scale): the one value the 2D layers lower to", { skip: process.platform !== "darwin" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ox-session-scale-"));
  try {
    for (const [w, h, scale, size] of [[47, 29, 0.5, [24, 15]], [48, 30, 4 / 3, [64, 40]], [47, 29, 4 / 3, [63, 39]]] as const) {
      const s = RenderSession.create(config("Still"));
      try {
        const got = s.configure({ width: w, height: h, fps: 30, total_frames: 1 },
          { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale });
        assert.deepEqual([got.width, got.height], size, `${String(w)}x${String(h)} at ${String(scale)}`);
      } finally {
        s.abort();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Without GPU: signals, failed() waking settling, Drop without finish.
type Run = { status: number | null; signal: NodeJS.Signals | null; stdout: string; files: string[] };

const fixture = new URL("./fixtures/no-gpu-session.ts", import.meta.url).pathname;

/** Runs the fixture in a fresh directory; `onLine` sees each stdout line (`kill` signals the child). */
const runFixture = (
  mode: string,
  onLine: (line: string, kill: (s: NodeJS.Signals) => void) => void = () => undefined,
): Promise<Run> => {
  const cwd = mkdtempSync(join(tmpdir(), "ox-session-"));
  const child = spawn(process.execPath, ["--expose-gc", fixture, mode], { cwd, stdio: ["ignore", "pipe", "inherit"] });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    for (const line of chunk.split("\n").filter(Boolean)) {
      onLine(line, (s) => child.kill(s));
    }
    stdout += chunk;
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  return new Promise((resolve) => {
    child.on("exit", (status, signal) => {
      clearTimeout(timer);
      const files = readdirSync(cwd, { recursive: true }).map(String);
      rmSync(cwd, { recursive: true, force: true });
      resolve({ status, signal, stdout, files });
    });
  });
};

for (const [signal, code, exit] of [["SIGINT", "OX_SIGINT", 130], ["SIGTERM", "OX_SIGTERM", 143]] as const) {
  void test(`${signal} wakes settling through failed(); exit ${String(exit)}, no *.tmp.* files`, async () => {
    const run = await runFixture("settle", (line, kill) => {
      if (line === "ready") kill(signal);
    });
    assert.equal(run.signal, null, "the process ends with an exit code, not killed by the signal");
    assert.equal(run.status, exit);
    assert.match(run.stdout, new RegExp(`^ready\\nwoke ${code}\\n$`));
    assert.deepEqual(run.files.filter((f) => /\.tmp\./.test(f)), []);
  });
}

void test("a second signal ends the process with 128 + signo without cleanup", async () => {
  const run = await runFixture("ignore", (line, kill) => {
    if (line === "ready") kill("SIGINT");
    if (line === "woke OX_SIGINT") kill("SIGINT");
  });
  assert.equal(run.signal, null);
  assert.equal(run.status, 130);
  assert.match(run.stdout, /woke OX_SIGINT/);
});

void test("a session dropped without finish does not hang the process", async () => {
  const run = await runFixture("drop");
  assert.equal(run.signal, null, "killed after the time limit: the process hung");
  assert.equal(run.status, 0);
  assert.equal(run.stdout, "dropped\n");
});


void test("register_font and measure_text: codes of a bad registration; only in Created; nothing after finish", async () => {
  const session = RenderSession.create(config());
  session.failed().catch(() => undefined);
  const courier = "/System/Library/Fonts/Supplemental/Courier New.ttf";
  assert.equal(thrownCode(() => { session.register_font("BF Mono", courier, "400"); }), "no error");
  assert.equal(thrownCode(() => { session.register_font("BF Mono", courier, "0 2000"); }), "OX_USAGE");
  assert.equal(thrownCode(() => { session.register_font("BF Bad", join(process.cwd(), "package.json"), "400"); }), "OX_SCENE");
  assert.equal(thrownCode(() => { session.register_font("BF Bad", "/no/such/font.ttf", "400"); }), "OX_IO");
  const w = session.measure_text("iiiiWWW", "20px 'BF Mono'");
  assert.equal(w, session.measure_text("iiiiWWW", "20px 'Courier New'"));
  assert.notEqual(w, session.measure_text("iiiiWWW", "20px Helvetica"));
  await session.finish();
  assert.equal(thrownCode(() => { session.register_font("BF Late", courier, "400"); }), "OX_USAGE");
  assert.equal(thrownCode(() => session.measure_text("x", "20px Helvetica")), "OX_USAGE");
});
