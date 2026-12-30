// The CTS runner has no compositor. A frame must still submit its commands to ANGLE
// before the page starts the next frame.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RenderSession } from "../native/index.js";
import { runPage } from "./webgl-cts/harness.ts";

void test("CTS animation frames submit their draws without waiting or counting a page call", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ox-cts-frame-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const session = RenderSession.create({
    mode: "Still", public_dir: dir, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
  });
  t.after(() => { session.abort(); });
  session.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  const binding = session.gl();
  t.mock.method(session, "gl", () => binding);
  const calls: string[] = [];
  for (const name of ["clear", "flush", "finish"] as const) {
    t.mock.method(binding, name, () => { calls.push(name); });
  }
  writeFileSync(join(dir, "frames.html"), `<script>
    const gl = document.createElement('canvas').getContext('webgl2');
    requestAnimationFrame(() => {
      gl.clear(gl.COLOR_BUFFER_BIT);
      requestAnimationFrame(() => {
        gl.clear(gl.COLOR_BUFFER_BIT);
        parent.webglTestHarness.notifyFinished();
      });
    });
  </script>`);
  const page = await runPage(dir, "frames.html", session);
  assert.deepEqual(page.failed, []);
  assert.ok(page.finished);
  assert.deepEqual(calls, ["clear", "flush", "clear", "flush"]);
  assert.ok(!page.calls.includes("flush"));
});
