// `Text` font fallback reports through the native backend with the session's
// fonts: a family neither registered nor installed, a codepoint with no glyph in the chain or the fallback list and
// a missing bold face, each drawn twice on two frames: exactly one warning each, naming the session's composition
// (`SessionConfig.composition`) and the `Text`'s element path, written by the session in Rust (one formatter,
// one log writer). In a child process, whose stderr carries the lines. macOS system fonts.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";

const darwin = { skip: process.platform !== "darwin" };
const fixture = fileURLToPath(new URL("fixtures/text-warnings.ts", import.meta.url));

void test("Text font fallback: exactly one warning per family and codepoint, with the Text's element path", darwin, () => {
  const r = spawnSync(process.execPath, [fixture], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "[1,1]");
  assert.deepEqual(r.stderr.split("\n").filter((l) => l.startsWith("oxtrope: warning:")), [
    'oxtrope: warning: font family "BF No Such Family" is neither registered nor installed (composition TextWarnings, at Group[0] > Text[0])',
    "oxtrope: warning: codepoint U+E000 has no glyph in the font chain or the fallback list (composition TextWarnings, at Group[0] > Text[1])",
    'oxtrope: warning: font family "Arial Rounded MT Bold" has no face of weight 600 or more; drawn with its own weight (no synthesis) (composition TextWarnings, at Group[0] > Text[2])',
  ]);
});
