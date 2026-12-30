// Mapping the frame flags onto `FrameSelection` (`--frames`, `--every-nth-frame`, `--frame`); the bounds against a
// composition are `planFrames`'s, checked in cli.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { frameSelection, parseArgs, value } from "../src/args.ts";
import { COMMANDS } from "../src/commands.ts";

const select = (...args: string[]) => {
  const p = parseArgs(args, COMMANDS.still.flags);
  return frameSelection(p, value(p, "frame"));
};

const usage = (fn: () => unknown, what: RegExp): void => {
  assert.throws(fn, (err: { code?: unknown; message?: unknown }) => err.code === "OX_USAGE" && what.test(String(err.message)));
};

void test("--frames=<from>[-<to>], open end, --every-nth-frame", () => {
  assert.equal(select(), undefined);
  assert.deepEqual(select("--frames=42"), { from: 42, to: 42 });
  assert.deepEqual(select("--frames=0-1"), { from: 0, to: 1 });
  assert.deepEqual(select("--frames=120-"), { from: 120 });
  assert.deepEqual(select("--frames=0-20", "--every-nth-frame=10"), { from: 0, to: 20, everyNth: 10 });
  assert.deepEqual(select("--every-nth-frame=6"), { everyNth: 6 });
});

void test("--frame=a,b,c keeps its order", () => {
  assert.deepEqual(select("--frame=44,46,45"), { list: [44, 46, 45] });
});

void test("bad frame flags are usage errors", () => {
  usage(() => select("--frames=-5"), /expected <from>\[-<to>\]/);
  usage(() => select("--frames=a-b"), /not a frame number/);
  usage(() => select("--frames=1.5"), /not a frame number/);
  usage(() => select("--every-nth-frame=x"), /not a frame number/);
  usage(() => select("--frame=1", "--frames=1"), /does not combine/);
  usage(() => select("--frame=1", "--every-nth-frame=2"), /does not combine/);
  usage(() => select("--frames=1", "--frames=2"), /given twice/);
});
