// The launcher's removal of a heap-aborted child's temporary files: only the files whose writer pid is the child's go,
// whatever their stems hold.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { outputDirs, removeTempFiles, tempOwner } from "../src/tempfiles.ts";

const tmp = mkdtempSync(join(tmpdir(), "ox-tempfiles-"));
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

void test("tempOwner reads the writer's pid from the end of the name only", () => {
  assert.equal(tempOwner("frame.4242.0.tmp.png"), 4242);
  assert.equal(tempOwner("frame.4242.0.lock"), 4242);
  // the child's pid elsewhere in the name is not the writer's
  assert.equal(tempOwner("x.4242.777.3.tmp.png"), 777);
  assert.equal(tempOwner("v4242.777.3.lock"), 777);
  assert.equal(tempOwner("4242.png"), undefined);
  assert.equal(tempOwner("a.4242.b.tmp.png"), undefined);
});

void test("removeTempFiles removes the pid's files and keeps another writer's, even with the pid in their stems", () => {
  const dir = join(tmp, "out");
  const temp = join(dir, ".oxtrope-tmp");
  mkdirSync(temp, { recursive: true });
  const mine = ["h.4242.0.tmp.png", "h.4242.0.lock", "clip.4242.1.tmp.mp4"];
  const decoys = ["x.4242.777.0.tmp.png", "x.4242.777.0.lock", "4242.777.1.tmp.png", "y.42421.0.tmp.png", "notes.txt"];
  for (const n of [...mine, ...decoys]) writeFileSync(join(temp, n), "");
  removeTempFiles([dir], 4242);
  assert.deepEqual(readdirSync(temp).sort(), [...decoys].sort());
  // with only the pid's files, the directory goes too
  for (const n of decoys) rmSync(join(temp, n));
  writeFileSync(join(temp, "h.4242.2.tmp.png"), "");
  removeTempFiles([dir], 4242);
  assert.deepEqual(readdirSync(dir), []);
});

void test("outputDirs: a still's or render's output directory and --out-dir", () => {
  assert.deepEqual(outputDirs(["still", "e.tsx", "Id", "/o/f-{frame}.png", "--frame=1", "--out-dir=/x"]), ["/o", "/x"]);
  assert.deepEqual(outputDirs(["run", "e.tsx", "Id", "--gpu=none"]), []);
});
