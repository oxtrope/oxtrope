// Lazy loading of skia-canvas and three.js: a 2D-only render that touches neither canvas nor three
// loads neither, while first access to Canvas 2D globals or `import "three"` initializes them transparently.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { fakeLauncher } from "./fixtures/launcher.ts";

const ROOT = resolve(import.meta.dirname, "../../..");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-lazy-")));
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

void test("installCanvas defers loading skia-canvas until first canvas or global access without double init", () => {
  const out = execFileSync(process.execPath, [
    "--conditions=oxtrope-source",
    "--input-type=module",
    "-e",
    `
      import { installCanvas } from "./packages/runtime/src/node/canvas.ts";
      installCanvas();
      installCanvas();
      const before = Object.getOwnPropertyDescriptor(globalThis, "HTMLCanvasElement")?.get !== undefined;
      const c = document.createElement("canvas");
      const after = Object.getOwnPropertyDescriptor(globalThis, "HTMLCanvasElement")?.get === undefined;
      console.log(JSON.stringify({ before, after, isCanvas: c instanceof HTMLCanvasElement, w: c.width, h: c.height }));
    `,
  ], { cwd: ROOT, encoding: "utf8" }).trim();
  assert.deepEqual(JSON.parse(out), { before: true, after: true, isCanvas: true, w: 300, h: 150 });
});

void test("the first canvas leaves the Canvas 2D globals a scene set itself, and fills in the others", () => {
  const out = execFileSync(process.execPath, [
    "--conditions=oxtrope-source",
    "--input-type=module",
    "-e",
    `
      import { installCanvas } from "./packages/runtime/src/node/canvas.ts";
      installCanvas();
      class OwnPath {}
      class OwnData {}
      globalThis.Path2D = OwnPath; // by assignment
      Object.defineProperty(globalThis, "ImageData", { configurable: true, get: () => OwnData }); // by definition, an accessor
      const c = document.createElement("canvas");
      c.getContext("2d").fillRect(0, 0, 1, 1);
      console.log(JSON.stringify({
        path: globalThis.Path2D === OwnPath, data: globalThis.ImageData === OwnData, canvas: c instanceof HTMLCanvasElement,
      }));
    `,
  ], { cwd: ROOT, encoding: "utf8" }).trim();
  assert.deepEqual(JSON.parse(out), { path: true, data: true, canvas: true });
});

void test("armLoaders defers loading three.js and patches loaders on first import", () => {
  const out = execFileSync(process.execPath, [
    "--conditions=oxtrope-source",
    "--input-type=module",
    "-e",
    `
      import { registerHooks } from "node:module";
      import { registerLoader, THREE_LOAD_HOOK } from "./packages/runtime/src/node/loader.ts";
      import { armLoaders, disarmLoaders } from "./packages/runtime/src/node/runtime.ts";
      registerLoader({ projectDir: process.cwd() });
      let loadedThree = false;
      registerHooks({ load(url, ctx, next) { if (url.includes("/three/")) loadedThree = true; return next(url, ctx); } });
      let calledRead = false;
      const fakeSession = { read_asset: async () => { calledRead = true; return new Uint8Array([1, 2, 3]); }, resolve_asset: (p) => p };
      const getThree = armLoaders(fakeSession, process.cwd());
      const before = loadedThree;
      const three = await import("three");
      const after = loadedThree;
      const same = getThree() === three;
      const patched = await new Promise((resolve) => {
        const fl = new three.FileLoader();
        fl.setResponseType("arraybuffer");
        fl.load("asset://test.bin", () => resolve(calledRead), undefined, () => resolve(false));
      });
      disarmLoaders();
      const disarmed = !(THREE_LOAD_HOOK in globalThis);
      console.log(JSON.stringify({ before, after, same, patched, disarmed }));
    `,
  ], { cwd: ROOT, encoding: "utf8" }).trim();
  assert.deepEqual(JSON.parse(out), { before: false, after: true, same: true, patched: true, disarmed: true });
});

void test("a render of a scene without 3D and canvas loads neither three nor skia-canvas", { skip: process.platform !== "darwin" }, () => {
  const launcher = fakeLauncher(join(tmp, "launcher"));
  const project = join(tmp, "project");
  mkdirSync(join(project, "node_modules/@react-three"), { recursive: true });
  for (const name of ["react", "three", "@react-three/fiber"]) symlinkSync(join(ROOT, "node_modules", name), join(project, "node_modules", name));
  // At the end of the process: three.core.js sets `__THREE__`; skia-canvas is CommonJS, so it is in the require cache.
  const report = `import { createRequire } from "node:module";
    process.on("exit", () => {
      const skia = Object.keys(createRequire("/").cache).some((f) => f.includes("/node_modules/skia-canvas/"));
      process.stderr.write("LOADED " + JSON.stringify({ three: "__THREE__" in globalThis, skia }) + "\\n");
    });`;
  const loaded = (entry: string, id: string): unknown => {
    const args = {
      projectDir: project, launcherDir: launcher, entry: join(import.meta.dirname, "scenes", entry), id,
      still: { path: join(tmp, `${id}-{frame}.png`) },
    };
    const r = spawnSync(process.execPath, [
      `--import=data:text/javascript,${encodeURIComponent(report)}`, join(import.meta.dirname, "fixtures/render-scene.ts"), JSON.stringify(args),
    ], { encoding: "utf8", timeout: 60_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(/^LOADED (.*)$/m.exec(r.stderr)?.[1] ?? "null");
  };
  assert.deepEqual(loaded("driver/plain-2d.tsx", "Plain"), { three: false, skia: false });
  // The controls: the check sees each of them.
  assert.deepEqual(loaded("driver/plain-2d.tsx", "Canvas"), { three: false, skia: true });
  assert.equal((loaded("stage/no-three.tsx", "NoThree") as { three: unknown }).three, true);
});
