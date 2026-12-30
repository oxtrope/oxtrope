// Scene outputs: `emit(tag, json)`, and `writeOutput(relPath, data)` with the `run` host's out-dir writer (atomic
// write, manifest, failures); the error line.
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { errorLines, sceneError, setErrorFrame, usageError } from "../src/core/errors.ts";
import { checkOutputPath, emit, setEmitSink, setOutputSink, writeOutput } from "../src/core/outputs.ts";
import { isReady, readiness } from "../src/core/readiness.ts";
import { openOutputs, TMP_DIR } from "../src/node/outputs.ts";
import { throwIfFatal } from "../src/node/stages.ts";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-outputs-")));
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});
let dirs = 0;
const freshDir = (): string => join(tmp, `out${String(dirs++)}`);

const usage = (fn: () => unknown, what: RegExp): void => {
  assert.throws(fn, (err: { code?: unknown; message?: unknown }) => err.code === "OX_USAGE" && what.test(String(err.message)));
};

void test("emit writes one `TAG {json}` line to the host's sink", () => {
  const lines: string[] = [];
  setEmitSink((line) => lines.push(line));
  try {
    emit("CLASH", { a: 1, s: "x\ny" });
    emit("N", 3);
    assert.deepEqual(lines, ['CLASH {"a":1,"s":"x\\ny"}\n', "N 3\n"]);
    usage(() => { emit("TWO WORDS", {}); }, /one word/);
    usage(() => { emit("", {}); }, /one word/);
    usage(() => { emit("X", undefined); }, /no JSON form/);
  } finally {
    setEmitSink(undefined);
  }
  // Without a sink (no run, e.g. `compositions`): a usage error, never a stray stdout line.
  usage(() => { emit("CLASH", {}); }, /outside a run/);
});

void test("the error line names the exit code, the variant and the context", () => {
  const scene = sceneError("bad");
  setErrorFrame(scene, 7);
  setErrorFrame(scene, 9); // the first frame wins
  assert.equal(errorLines(scene), "oxtrope: 1 bad (Scene, frame 7, stage -, layer -)\n");
  assert.equal(errorLines(usageError("flag")), "oxtrope: 2 flag (Usage, frame -, stage -, layer -)\n");
  // A JS exception without an `OX_` code is a scene error; a string too.
  assert.equal(errorLines(new TypeError("x is undefined")), "oxtrope: 1 x is undefined (Scene, frame -, stage -, layer -)\n");
  assert.equal(errorLines("thrown"), "oxtrope: 1 thrown (Scene, frame -, stage -, layer -)\n");
  // The addon's message carries `ErrorContext`: merged into the one parenthesis.
  const native = Object.assign(new Error("GPU: lost (frame 44, stage 2, layer -)"), { code: "OX_GPU" });
  assert.equal(errorLines(native), "oxtrope: 3 GPU: lost (Gpu, frame 44, stage 2, layer -)\n");
  const signal = Object.assign(new Error("signal 15"), { code: "OX_SIGTERM" });
  setErrorFrame(signal, 3);
  assert.equal(errorLines(signal), "oxtrope: 143 signal 15 (Signal, frame 3, stage -, layer -)\n");
  // Further message lines (a transform code frame) follow the error line.
  assert.equal(errorLines(sceneError("a.tsx: bad\n> 1 | x")),
               "oxtrope: 1 a.tsx: bad (Scene, frame -, stage -, layer -)\n  > 1 | x\n");
});

// ---- writeOutput ----

/** Rejects (or throws) with `code` and a message matching `what`. */
const rejects = async (p: () => Promise<unknown>, code: string, what: RegExp): Promise<void> => {
  await assert.rejects(p, (err: { code?: unknown; message?: unknown }) => {
    assert.equal(err.code, code, String(err.message));
    assert.match(String(err.message), what);
    return true;
  });
};

/** The fatal error the host reported (the driver's `throwIfFatal`), consumed. */
const fatal = (): unknown => {
  try {
    throwIfFatal();
    return undefined;
  } catch (err) {
    return err;
  }
};

const manifest = (dir: string): unknown => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

void test("writeOutput forwards to the host's writer; outside a run it is a usage error", async () => {
  await rejects(async () => writeOutput("a.txt", "x"), "OX_USAGE", /outside a run/);
  const calls: unknown[] = [];
  setOutputSink((path, data) => {
    calls.push([path, data]);
    return Promise.resolve();
  });
  try {
    await writeOutput("a/b.txt", "x");
    assert.deepEqual(calls, [["a/b.txt", "x"]]);
  } finally {
    setOutputSink(undefined);
  }
});

void test("an output path is relative, inside the out-dir and not the manifest", () => {
  for (const ok of ["a.glb", "x/y/z.png", "item 1/meta.json", "a..b/c", ".hidden", "x/manifest.json"])
    assert.doesNotThrow(() => { checkOutputPath(ok); }, ok);
  for (const bad of ["", "/abs/a.txt", "../a.txt", "a/../../b", "a/..", "./a", "a/./b", "a//b", "a/", "a\\b", "a\0b",
                     "manifest.json", "Manifest.json", `${TMP_DIR}/x`, ".OXTROPE-TMP/x"]) {
    assert.throws(() => { checkOutputPath(bad); }, (err: { code?: unknown }) => err.code === "OX_USAGE", JSON.stringify(bad));
  }
  assert.throws(() => { checkOutputPath(3 as unknown as string); }, /a string/);
});

void test("the out-dir writer: every data kind, nested paths, last write wins, manifest of the pass", async () => {
  const dir = freshDir();
  const outputs = await openOutputs(dir);
  const bytes = new Uint8Array([0, 1, 2, 255]);
  const big = new Uint8Array(3 << 20).map((_, i) => i % 251);
  await Promise.all([
    outputs.sink("text.txt", "zażółć"),
    outputs.sink("deep/a/b/bytes.bin", bytes),
    outputs.sink("buffer.bin", bytes.buffer.slice(1)),
    outputs.sink("view.bin", new DataView(bytes.buffer, 2, 2)),
    // A Blob is streamed to the temporary file.
    outputs.sink("item/big.bin", new Blob([big.subarray(0, 1 << 20), big.subarray(1 << 20)], { type: "application/octet-stream" })),
    // Any object with the Blob reading method (OutputData's structural blob member) is read through it.
    outputs.sink("like.bin", { size: 2, type: "", arrayBuffer: () => Promise.resolve(new Uint8Array([7, 9]).buffer) }),
    // The same path twice: written in call order, listed once.
    outputs.sink("twice.txt", "first"),
    outputs.sink("twice.txt", "second"),
  ]);
  // Nothing in the manifest before the end of the pass.
  assert.equal(existsSync(join(dir, "manifest.json")), false);
  const files = await outputs.finish();
  const expected = ["buffer.bin", "deep/a/b/bytes.bin", "item/big.bin", "like.bin", "text.txt", "twice.txt", "view.bin"];
  assert.deepEqual(files, expected);
  assert.deepEqual(manifest(dir), { files: expected });
  assert.equal(readFileSync(join(dir, "text.txt"), "utf8"), "zażółć");
  assert.deepEqual([...readFileSync(join(dir, "deep/a/b/bytes.bin"))], [0, 1, 2, 255]);
  assert.deepEqual([...readFileSync(join(dir, "buffer.bin"))], [1, 2, 255]);
  assert.deepEqual([...readFileSync(join(dir, "view.bin"))], [2, 255]);
  assert.deepEqual([...readFileSync(join(dir, "like.bin"))], [7, 9]);
  assert.ok(readFileSync(join(dir, "item/big.bin")).equals(big));
  assert.equal(readFileSync(join(dir, "twice.txt"), "utf8"), "second");
  // No temporary files are left.
  assert.equal(existsSync(join(dir, TMP_DIR)), false);
  assert.equal(fatal(), undefined);
});

/** A Blob whose stream gives `first`, then waits for `release()` before `rest`: a write held mid-stream. */
class HeldBlob extends Blob {
  release: () => void = () => undefined;
  readonly first: Uint8Array<ArrayBuffer>;
  readonly rest: Uint8Array<ArrayBuffer>;
  constructor(first: Uint8Array<ArrayBuffer>, rest: Uint8Array<ArrayBuffer>) {
    super([first, rest]);
    this.first = first;
    this.rest = rest;
  }
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    const gate = new Promise<void>((resolve) => { this.release = resolve; });
    let step = 0;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      pull: async (controller) => {
        if (step === 0) controller.enqueue(new Uint8Array(this.first));
        else if (step === 1) {
          await gate;
          controller.enqueue(new Uint8Array(this.rest));
        } else controller.close();
        step++;
      },
    });
  }
}

const waitFor = async (what: string, ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 2000 && !ok(); i++) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(ok(), what);
};

void test("the write is atomic: the old target stays whole until the rename of the temporary file", async () => {
  const dir = freshDir();
  mkdirSync(join(dir, "item"), { recursive: true });
  writeFileSync(join(dir, "item/scene.glb"), "old");
  const before = statSync(join(dir, "item/scene.glb")).ino;
  const outputs = await openOutputs(dir);
  const first = new Uint8Array(1 << 20).fill(1);
  const rest = new Uint8Array(1 << 20).fill(2);
  const blob = new HeldBlob(first, rest);
  const pending = outputs.sink("item/scene.glb", blob);
  // While the write is held mid-stream: the data is in `.oxtrope-tmp/<stem>.<pid>.<n>.tmp.<ext>`, the target is old.
  const temp = new RegExp(`^scene\\.${String(process.pid)}\\.\\d+\\.tmp\\.glb$`);
  const temps = (): string[] => (existsSync(join(dir, TMP_DIR)) ? readdirSync(join(dir, TMP_DIR)) : []);
  await waitFor("the temporary file holds the first chunk", () => {
    const [name] = temps();
    return name !== undefined && temp.test(name) && statSync(join(dir, TMP_DIR, name)).size === first.length;
  });
  assert.equal(readFileSync(join(dir, "item/scene.glb"), "utf8"), "old");
  blob.release();
  await pending;
  const after = readFileSync(join(dir, "item/scene.glb"));
  assert.ok(after.equals(Buffer.concat([first, rest])));
  // A new file was renamed into place, not the old one rewritten.
  assert.notEqual(statSync(join(dir, "item/scene.glb")).ino, before);
  assert.deepEqual(temps(), []);
  await outputs.finish();
});

void test("another process that removes the empty temporary directory does not fail a write", async () => {
  const dir = freshDir();
  const outputs = await openOutputs(dir);
  // As a sink's `remove_dir_if_empty` and the launcher's `removeTempFiles` do in the same directory, about every 5 ms.
  const remover = spawn(process.execPath, ["-e", `
    const { rmdirSync } = require("node:fs");
    process.stdout.write("ready");
    const cell = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      try { rmdirSync(process.argv[1]); } catch {}
      Atomics.wait(cell, 0, 0, 5);
    }
  `, join(dir, TMP_DIR)], { stdio: ["ignore", "pipe", "inherit"] });
  try {
    await once(remover.stdout, "data");
    const names = Array.from({ length: 200 }, (_, i) => `f${String(i).padStart(4, "0")}.txt`);
    for (const name of names) await outputs.sink(name, name);
    assert.deepEqual(await outputs.finish(), names);
    for (const name of names) assert.equal(readFileSync(join(dir, name), "utf8"), name);
  } finally {
    remover.kill("SIGKILL");
    await outputs.settle();
  }
});

void test("writes are runtime promises: the frame is not ready while one is pending", async () => {
  const outputs = await openOutputs(freshDir());
  const pending = outputs.sink("slow/a.bin", new Uint8Array(1 << 20));
  assert.equal(isReady(), false);
  assert.deepEqual(readiness().keys, ["writeOutput slow/a.bin"]);
  await pending;
  assert.equal(isReady(), true);
  await outputs.finish();
});

void test("without --out-dir every write is a usage error that fails the run (exit code 2)", async () => {
  const outputs = await openOutputs(undefined);
  await rejects(() => outputs.sink("a.txt", "x"), "OX_USAGE", /--out-dir/);
  assert.equal((fatal() as { code?: unknown }).code, "OX_USAGE");
  // A run without --out-dir writes no manifest.
  await rejects(() => outputs.finish(), "OX_USAGE", /--out-dir/);
});

void test("a bad path or data is a usage error that fails the run, even if the scene catches it", async () => {
  const dir = freshDir();
  const outputs = await openOutputs(dir);
  await rejects(() => outputs.sink("../escape.txt", "x"), "OX_USAGE", /inside the out-dir/);
  assert.equal((fatal() as { code?: unknown }).code, "OX_USAGE");
  await rejects(() => outputs.sink("null.png", null as unknown as string), "OX_USAGE", /bytes or a string/);
  assert.equal((fatal() as { code?: unknown }).code, "OX_USAGE");
  await rejects(() => outputs.sink("plain.bin", { size: 1 } as unknown as string), "OX_USAGE", /bytes or a string/);
  await rejects(() => outputs.sink("like.bin", { size: 1, type: "", arrayBuffer: () => "no" } as never), "OX_USAGE",
                /arrayBuffer\(\) must give an ArrayBuffer/);
  assert.equal(existsSync(join(dir, "like.bin")), false);
  // A symlink inside the out-dir does not lead out of it.
  const elsewhere = join(tmp, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  symlinkSync(elsewhere, join(dir, "link"));
  await rejects(() => outputs.sink("link/x.txt", "x"), "OX_USAGE", /outside the out-dir/);
  assert.equal((fatal() as { code?: unknown }).code, "OX_USAGE");
  assert.deepEqual(readdirSync(elsewhere), []);
  await rejects(() => outputs.finish(), "OX_USAGE", /inside the out-dir/);
  assert.equal(existsSync(join(dir, "manifest.json")), false);
});

void test("a write failure is OX_IO (exit code 4): the target is untouched, no temporary file, no manifest", async () => {
  const dir = freshDir();
  mkdirSync(join(dir, "taken.glb"), { recursive: true });
  writeFileSync(join(dir, "old.txt"), "old");
  const outputs = await openOutputs(dir);
  await outputs.sink("ok.txt", "fine");
  await rejects(() => outputs.sink("taken.glb", new Uint8Array(10)), "OX_IO", /^I\/O: .*taken\.glb/);
  assert.equal((fatal() as { code?: unknown }).code, "OX_IO");
  assert.ok(readdirSync(join(dir, "taken.glb")).length === 0);
  await rejects(() => outputs.finish(), "OX_IO", /taken\.glb/);
  assert.equal(existsSync(join(dir, "manifest.json")), false);
  assert.equal(existsSync(join(dir, TMP_DIR)), false);
  assert.equal(readFileSync(join(dir, "old.txt"), "utf8"), "old");
});

void test("a file in place of the temporary directory is OX_IO (exit code 4), and stays", async () => {
  const dir = freshDir();
  const outputs = await openOutputs(dir);
  writeFileSync(join(dir, TMP_DIR), "x");
  await rejects(() => outputs.sink("a.txt", "a"), "OX_IO", /^I\/O: .*\.oxtrope-tmp/);
  assert.equal((fatal() as { code?: unknown }).code, "OX_IO");
  await rejects(() => outputs.finish(), "OX_IO", /\.oxtrope-tmp/);
  assert.equal(readFileSync(join(dir, TMP_DIR), "utf8"), "x");
  assert.equal(existsSync(join(dir, "a.txt")), false);
});

void test("an out-dir that cannot be made is OX_IO", async () => {
  const file = join(tmp, "a-file");
  writeFileSync(file, "x");
  await rejects(() => openOutputs(join(file, "out")), "OX_IO", /a-file/);
});

void test("a manifest.json that no run wrote is OX_USAGE before anything is written or removed", async () => {
  const foreign: Record<string, (path: string) => void> = {
    "a web app's": (path) => { writeFileSync(path, '{ "name": "My app", "icons": [] }'); },
    "a further key": (path) => { writeFileSync(path, '{ "files": ["a.txt"], "version": 1 }'); },
    "files of another type": (path) => { writeFileSync(path, '{ "files": { "main.js": "main.123.js" } }'); },
    "files that are no strings": (path) => { writeFileSync(path, '{ "files": [1] }'); },
    "null": (path) => { writeFileSync(path, "null"); },
    "a list": (path) => { writeFileSync(path, "[]"); },
    "no JSON": (path) => { writeFileSync(path, "files"); },
    "a folder": (path) => { mkdirSync(path); },
    "a symlink to one of ours": (path) => {
      const target = `${path}.target`;
      writeFileSync(target, '{ "files": [] }');
      symlinkSync(target, path);
    },
  };
  const { pid: dead } = spawnSync(process.execPath, ["-e", "0"]);
  for (const [what, make] of Object.entries(foreign)) {
    const dir = freshDir();
    mkdirSync(join(dir, TMP_DIR), { recursive: true });
    writeFileSync(join(dir, TMP_DIR, `a.${String(dead)}.0.tmp.txt`), "partial");
    make(join(dir, "manifest.json"));
    const before = readdirSync(dir, { recursive: true }).sort();
    await rejects(() => openOutputs(dir), "OX_USAGE", /manifest\.json.*--out-dir/);
    assert.deepEqual(readdirSync(dir, { recursive: true }).sort(), before, what);
  }
  // One that comes while the run is going is not replaced either.
  const dir = freshDir();
  const outputs = await openOutputs(dir);
  await outputs.begin();
  writeFileSync(join(dir, "manifest.json"), '{ "name": "My app" }');
  await rejects(() => outputs.finish(), "OX_USAGE", /manifest\.json/);
  assert.deepEqual(manifest(dir), { name: "My app" });
});

void test("the manifest of an earlier run stays until the run begins or writes a file", async () => {
  const stale = (): string => {
    const dir = freshDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), '{ "files": ["stale"] }');
    return dir;
  };
  const ended = stale();
  await (await openOutputs(ended)).settle();
  assert.deepEqual(manifest(ended), { files: ["stale"] });
  const begun = stale();
  const outputs = await openOutputs(begun);
  await outputs.begin();
  await outputs.settle();
  assert.equal(existsSync(join(begun, "manifest.json")), false);
  // A write before that (a scene's module, `metadata`).
  const wrote = stale();
  const early = await openOutputs(wrote);
  await early.sink("a.txt", "a");
  await early.settle();
  assert.deepEqual(readdirSync(wrote), ["a.txt"]);
});

void test("the run removes a stale manifest and the temporary files of dead processes", async () => {
  const dir = freshDir();
  mkdirSync(join(dir, TMP_DIR), { recursive: true });
  writeFileSync(join(dir, "manifest.json"), '{ "files": ["stale"] }');
  writeFileSync(join(dir, "kept.txt"), "kept");
  // The pid of a process that has ended.
  const { pid: dead } = spawnSync(process.execPath, ["-e", "0"]);
  const deadFile = `scene.${String(dead)}.0.tmp.glb`;
  const liveFile = `scene.${String(process.ppid)}.0.tmp.glb`;
  writeFileSync(join(dir, TMP_DIR, deadFile), "partial");
  writeFileSync(join(dir, TMP_DIR, liveFile), "being written");
  writeFileSync(join(dir, TMP_DIR, "unrelated"), "x");
  const outputs = await openOutputs(dir);
  await outputs.begin();
  assert.equal(existsSync(join(dir, "manifest.json")), false);
  assert.deepEqual(readdirSync(join(dir, TMP_DIR)).sort(), [liveFile, "unrelated"].sort());
  // The manifest lists only this pass's files.
  await outputs.sink("new.txt", "new");
  assert.deepEqual(await outputs.finish(), ["new.txt"]);
  assert.equal(readFileSync(join(dir, "kept.txt"), "utf8"), "kept");
});

void test("a failed pass: settle waits for the writes in flight and writes no manifest", async () => {
  const dir = freshDir();
  const outputs = await openOutputs(dir);
  const p = outputs.sink("late.bin", new Uint8Array(1 << 20));
  await outputs.settle();
  await p;
  assert.ok(existsSync(join(dir, "late.bin")));
  assert.equal(existsSync(join(dir, "manifest.json")), false);
  assert.equal(existsSync(join(dir, TMP_DIR)), false);
});
