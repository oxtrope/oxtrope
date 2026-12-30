// The TS/TSX loader, on the engine test scene `scenes/loader/` and on
// temporary projects: resolve rules, load rules, the `#engine` seam with the `oxtrope` condition,
// one `@oxtrope/runtime` per process, the transforms kept on disk.
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { promisify } from "node:util";
import { TransformCache } from "../src/node/transform-cache.ts";
import { registerLoader, threeUuidFromCrypto } from "../src/node/loader.ts";
import { fakeLauncher } from "./fixtures/launcher.ts";

const here = dirname(fileURLToPath(import.meta.url));
const scene = join(here, "scenes/loader");
const repoNodeModules = join(here, "../../../node_modules");
const root = realpathSync(mkdtempSync(join(tmpdir(), "ox-loader-")));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Loaded {
  exports?: Record<string, unknown>;
  ids?: string[];
  tree?: unknown;
  stack?: string;
  error?: { code?: unknown; message?: unknown };
}

const write = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** Runs the fixture driver in a fresh process: `registerLoader`, then `import(entry)`. */
const load = (projectDir: string, entry: string, launcherDir = fakeLauncher(join(root, "launcher-src")), cacheDir?: string): Loaded => {
  const args = ["--enable-source-maps", join(here, "fixtures/load-scene.ts"), projectDir, entry, launcherDir, ...(cacheDir === undefined ? [] : [cacheDir])];
  return JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" })) as Loaded;
};

void test("the engine test scene loads through the hooks: resolve and load rules, #engine, register at import", () => {
  const got = load(scene, join(scene, "index.ts"));
  assert.equal(got.error, undefined);
  // `register` ran during module evaluation, on the same registry the host reads (one runtime instance).
  assert.deepEqual(got.ids, ["LoaderScene"]);
  const probe = got.exports?.probe as Record<string, unknown>;
  // `.tsx` before `.ts` for an import without an extension.
  assert.equal(probe.dual, "tsx");
  // JSON through `import` without `with { type: "json" }`, and through `require()` (Node's own loader).
  assert.deepEqual(probe.timing, { fps: 30, durationInFrames: 90 });
  assert.deepEqual(probe.requiredTiming, { fps: 30, durationInFrames: 90 });
  // Font files: a virtual module whose default export is the file URL.
  assert.deepEqual(probe.fonts, ["ttf", "otf", "woff", "woff2"].map((ext) => pathToFileURL(join(scene, `fonts/Face.${ext}`)).href));
  // JSX `automatic` through the scene's `react`, `#engine` → `useFrame`, tsconfig `paths` + `/index.ts`.
  assert.deepEqual(got.tree, [{ kind: "scene", label: "x", frame: 8, children: [] }]);
  // The inline source map points at the line in the .tsx source.
  assert.match(got.stack ?? "", /Scene\.tsx:16:/);
});

void test("#engine takes the oxtrope condition; @oxtrope/* resolves from the launcher tree, the runtime peers from the project", () => {
  const launcher = join(root, "launcher");
  const project = join(root, "project");
  // Launcher tree: the @oxtrope packages, one more importing `three`, and its own `three`.
  fakeLauncher(launcher);
  write(join(launcher, "node_modules/@oxtrope/probe/package.json"), '{ "name": "@oxtrope/probe", "type": "module", "exports": "./index.js" }');
  write(join(launcher, "node_modules/@oxtrope/probe/index.js"), 'export { marker } from "three";');
  write(join(launcher, "node_modules/three/package.json"), '{ "name": "three", "type": "module", "exports": "./index.js" }');
  write(join(launcher, "node_modules/three/index.js"), 'export const marker = "launcher";');
  // Project (`remotion/`): no @oxtrope packages of its own, its own `three` and `react`.
  mkdirSync(join(project, "node_modules"), { recursive: true });
  symlinkSync(join(repoNodeModules, "react"), join(project, "node_modules/react"));
  write(join(project, "node_modules/three/package.json"), '{ "name": "three", "type": "module", "exports": "./index.js" }');
  write(join(project, "node_modules/three/index.js"), 'export const marker = "project";');
  // `#engine` without a tsconfig: only the hook's own `oxtrope` condition picks the branch.
  write(join(project, "package.json"),
        '{ "type": "module", "imports": { "#engine": { "oxtrope": "./oxtrope.ts", "default": "./default.ts" } } }');
  write(join(project, "oxtrope.ts"), 'export * from "@oxtrope/react";');
  write(join(project, "default.ts"), 'throw new Error("#engine resolved to the default condition");');
  write(join(project, "index.tsx"), [
    'import { register, useFrame } from "#engine";',
    'import { marker as probeThree } from "@oxtrope/probe";',
    'import { marker } from "three";',
    "const Scene = () => <scene frame={useFrame()} />;",
    'register([{ id: "Peers", component: Scene, width: 2, height: 2, fps: 1, durationInFrames: 1 }]);',
    "export const probe = { probeThree, marker };",
  ].join("\n"));

  const got = load(project, join(project, "index.tsx"), launcher);
  assert.equal(got.error, undefined);
  assert.deepEqual(got.ids, ["Peers"]);
  assert.deepEqual(got.exports?.probe, { probeThree: "project", marker: "project" });
  assert.deepEqual(got.tree, [{ kind: "scene", frame: 4, children: [] }]);
});

void test("a runtime peer the project does not have comes from the launcher tree; one it has never does, in part either", () => {
  const launcher = fakeLauncher(join(root, "launcher-peers"));
  const three = (dir: string, marker: string, subpaths: string): void => {
    write(join(dir, "node_modules/three/package.json"), `{ "name": "three", "type": "module", "exports": { ".": "./index.js"${subpaths} } }`);
    write(join(dir, "node_modules/three/index.js"), `export const marker = "${marker}";`);
    write(join(dir, "node_modules/three/more.js"), `export const more = "${marker}";`);
  };
  three(launcher, "launcher", ', "./more": "./more.js"');
  symlinkSync(join(repoNodeModules, "react"), join(launcher, "node_modules/react"));
  const probe = 'import { marker } from "three";\nimport { more } from "three/more";\nexport const probe = { marker, more };\n';

  const without = join(root, "no-peers");
  write(join(without, "package.json"), '{ "type": "module" }');
  write(join(without, "index.ts"), probe);
  const got = load(without, join(without, "index.ts"), launcher);
  assert.equal(got.error, undefined);
  assert.deepEqual(got.exports?.probe, { marker: "launcher", more: "launcher" });

  const older = join(root, "older-peer");
  write(join(older, "package.json"), '{ "type": "module" }');
  write(join(older, "index.ts"), probe);
  three(older, "project", "");
  symlinkSync(join(repoNodeModules, "react"), join(older, "node_modules/react"));
  assert.match(JSON.stringify(load(older, join(older, "index.ts"), launcher).error), /three\/more/);
});

void test("require() and import of a peer get the same instance: one three per process", () => {
  // `three` 0.186 maps `exports["."]` to `{ import, require }`; R3F 9.8 (no `exports`) is CJS and calls
  // `require("three")`. With the `import` condition for every request, both get the ESM build.
  const project = join(root, "split");
  mkdirSync(join(project, "node_modules"), { recursive: true });
  symlinkSync(join(repoNodeModules, "react"), join(project, "node_modules/react"));
  write(join(project, "node_modules/three/package.json"),
        '{ "name": "three", "exports": { ".": { "import": "./three.module.js", "require": "./three.cjs" } } }');
  write(join(project, "node_modules/three/three.module.js"), 'export const build = "esm"; export const token = {};');
  write(join(project, "node_modules/three/three.cjs"), 'exports.build = "cjs"; exports.token = {};');
  write(join(project, "node_modules/@react-three/fiber/package.json"), '{ "name": "@react-three/fiber", "main": "dist/index.cjs.js" }');
  write(join(project, "node_modules/@react-three/fiber/dist/index.cjs.js"), 'const THREE = require("three"); exports.three = THREE;');
  write(join(project, "package.json"), '{ "type": "module" }');
  write(join(project, "index.ts"), [
    'import * as THREE from "three";',
    'import fiber from "@react-three/fiber";',
    "const required = (fiber as { three: typeof THREE }).three;",
    "export const probe = { imported: THREE.build, required: required.build, same: required.token === THREE.token };",
  ].join("\n"));

  const got = load(project, join(project, "index.ts"));
  assert.equal(got.error, undefined);
  assert.deepEqual(got.exports?.probe, { imported: "esm", required: "esm", same: true });
});

void test("TypeScript ESM specifiers: ./x.js → x.ts/x.tsx, .mjs → .mts, .cjs → .cts; an existing file wins", () => {
  const project = join(root, "ts-specifiers");
  write(join(project, "package.json"), '{ "type": "module" }');
  write(join(project, "only-ts.ts"), 'export const v: string = "ts";\n');
  write(join(project, "only-tsx.tsx"), 'export const v: string = "tsx";\n');
  write(join(project, "both.ts"), 'export const v: string = "ts";\n');
  write(join(project, "both.js"), 'export const v = "js";\n');
  // An enum: Node's own type stripping refuses it, so `.mts`/`.cts` go through the loader's transform too.
  write(join(project, "esm.mts"), 'enum E { V = "mts" }\nexport const v: string = E.V;\n');
  write(join(project, "both-esm.mts"), 'export const v: string = "mts";\n');
  write(join(project, "both-esm.mjs"), 'export const v = "mjs";\n');
  // TypeScript's CommonJS forms: `import type` (erased), `import x = require()`, `export =`; non-ASCII text.
  write(join(project, "helper.cts"), 'export = { label: "żółw" };\n');
  write(join(project, "cjs.cts"), [
    'import type { Unused } from "./only-ts.js";',
    'import helper = require("./helper.cjs");',
    'enum E { V = "cts" }',
    "const v: string = E.V;",
    'export = { v, isModule: typeof require === "function", label: helper.label };',
  ].join("\n"));
  write(join(project, "index.ts"), [
    'import { v as onlyTs } from "./only-ts.js";',
    'import { v as onlyTsx } from "./only-tsx.js";',
    'import { v as both } from "./both.js";',
    'import { v as mts } from "./esm.mjs";',
    'import { v as bothEsm } from "./both-esm.mjs";',
    'import cjs from "./cjs.cjs";',
    "export const probe = { onlyTs, onlyTsx, both, mts, bothEsm, cjs };",
  ].join("\n"));

  const got = load(project, join(project, "index.ts"));
  assert.equal(got.error, undefined);
  assert.deepEqual(got.exports?.probe, {
    onlyTs: "ts", onlyTsx: "tsx", both: "js", mts: "mts", bothEsm: "mjs", cjs: { v: "cts", isModule: true, label: "żółw" },
  });
});

void test("a .cts file with ESM import/export is a scene error naming the file and the CommonJS form", () => {
  const project = join(root, "cts-esm");
  write(join(project, "package.json"), '{ "type": "module" }');
  write(join(project, "a.ts"), "export const a = 1;\n");
  write(join(project, "esm.cts"), 'import { a } from "./a.js";\nexport const b = a;\n');
  write(join(project, "index.ts"), 'import b from "./esm.cjs";\nexport const probe = b;\n');
  const err = load(project, join(project, "index.ts")).error;
  assert.equal(err?.code, "OX_SCENE");
  assert.match(String(err.message), /esm\.cts/);
  assert.match(String(err.message), /import x = require/);
});

void test("a query or fragment on a relative specifier stays on the URL, not the file path", () => {
  const project = join(root, "query");
  write(join(project, "package.json"), '{ "type": "module" }');
  write(join(project, "x.ts"), "export const v: string = import.meta.url;\n");
  write(join(project, "index.ts"), [
    'import { v as query } from "./x.ts?a=1";',
    'import { v as fragment } from "./x#f";',
    "export const probe = { query, fragment };",
  ].join("\n"));
  const got = load(project, join(project, "index.ts"));
  assert.equal(got.error, undefined);
  const href = pathToFileURL(join(project, "x.ts")).href;
  assert.deepEqual(got.exports?.probe, { query: `${href}?a=1`, fragment: `${href}#f` });
});

void test("a syntax error is a scene error naming the file; a missing module is Node's not-found error", () => {
  const project = join(root, "errors");
  write(join(project, "package.json"), '{ "type": "module" }');
  write(join(project, "broken.tsx"), "export const x = <div>;\n");
  write(join(project, "missing.ts"), 'export { y } from "./nowhere";\n');

  const broken = load(project, join(project, "broken.tsx")).error;
  assert.equal(broken?.code, "OX_SCENE");
  assert.match(String(broken.message), /broken\.tsx/);

  const missing = load(project, join(project, "missing.ts")).error;
  assert.equal(missing?.code, "ERR_MODULE_NOT_FOUND");
});

void test("without a cache folder nothing is kept: a file loaded again is transformed again, even with the same mtime and size", async () => {
  const file = join(root, "nocache/a.tsx");
  // Whole seconds, so the file system keeps the mtime exactly.
  const mtime = Math.floor(Date.now() / 1000) - 60;
  write(file, "export const a: number = 1;\n");
  utimesSync(file, mtime, mtime);
  const hooks = registerLoader({ projectDir: root });
  try {
    // `.tsx` loads only through the hooks; each query is a new module for Node, the same path for the hook.
    const first = (await import(`${pathToFileURL(file).href}?1`)) as { a: number };
    assert.equal(first.a, 1);
    write(file, "export const a: number = 2;\n");
    utimesSync(file, mtime, mtime);
    assert.equal(statSync(file).mtimeMs, mtime * 1000);
    const second = (await import(`${pathToFileURL(file).href}?2`)) as { a: number };
    assert.equal(second.a, 2);
  } finally {
    hooks.deregister();
  }
});

void test("the loader registers once per process", () => {
  const hooks = registerLoader({ projectDir: scene });
  try {
    assert.throws(() => registerLoader({ projectDir: scene }), (err: { code?: unknown }) => err.code === "OX_USAGE");
  } finally {
    hooks.deregister();
  }
});

void test("three's generateUUID is replaced by crypto in its build, line count kept; another one is code 2", () => {
  // the build next to the package's entry (`three` → build/three.module.js, which imports three.core.js)
  const file = join(dirname(fileURLToPath(import.meta.resolve("three"))), "three.core.js");
  const text = readFileSync(file, "utf8");
  const out = threeUuidFromCrypto(file, text);
  assert.equal(out.split("\n").length, text.split("\n").length);
  assert.match(out, /function generateUUID\(\) \{\n\n\treturn globalThis\.crypto\.randomUUID\(\);\n\n\}/);
  assert.doesNotMatch(out, /Math\.random\(\) \* 0xffffffff/);
  // a file without the declaration is left alone; a changed declaration is refused (the pin, three r186)
  assert.equal(threeUuidFromCrypto("x.js", "const a = 1;"), "const a = 1;");
  assert.throws(() => threeUuidFromCrypto("x.js", "function generateUUID() { return 'x'; }"), (e: { code?: string }) => e.code === "OX_USAGE");
});

void test("every way into three r186 gets crypto uuids: import, require, build/three.cjs, src/math/MathUtils.js", () => {
  // r186's "require" export (build/three.cjs) re-exports three.module.js, so the patched three.core.js serves it; the
  // `./src/*` export is a second copy of the sources, whose MathUtils.js declares its own generateUUID.
  const project = join(root, "uuids");
  mkdirSync(join(project, "node_modules"), { recursive: true });
  symlinkSync(join(repoNodeModules, "three"), join(project, "node_modules/three"));
  write(join(project, "package.json"), '{ "type": "module" }');
  write(join(project, "index.ts"), [
    'import { createRequire } from "node:module";',
    'import * as esm from "three";',
    'import { generateUUID as fromSrc } from "three/src/math/MathUtils.js";',
    "const require = createRequire(import.meta.url);",
    'const required = require("three") as typeof esm;',
    'const cjs = require(require.resolve("three").replace(/three\\.module\\.js$/, "three.cjs")) as typeof esm;',
    "const random = Math.random;",
    "Math.random = () => 0.5;",
    "const two = (f: () => string): string[] => [f(), f()];",
    "export const uuids = { esm: two(esm.MathUtils.generateUUID), required: two(required.MathUtils.generateUUID),",
    "  cjs: two(cjs.MathUtils.generateUUID), src: two(fromSrc) };",
    "Math.random = random;",
    "export const sameInstance = required.MathUtils === esm.MathUtils && cjs.MathUtils === esm.MathUtils;",
  ].join("\n"));
  const got = load(project, join(project, "index.ts"));
  assert.equal(got.error, undefined);
  assert.equal(got.exports?.sameInstance, true);
  const uuids = got.exports.uuids as Record<string, string[]>;
  assert.deepEqual(Object.keys(uuids), ["esm", "required", "cjs", "src"]);
  for (const [way, [a, b]] of Object.entries(uuids)) {
    // with Math.random fixed, the Math.random generateUUID gives the same uuid twice
    assert.notEqual(a, b, way);
    assert.match(a ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, way);
  }
});

void test("a CommonJS three build that declares r186's generateUUID gets it from crypto too", () => {
  // Not r186's own build.cjs (a require(esm), above): a CJS bundle with the function inside, as three shipped before.
  const core = readFileSync(join(repoNodeModules, "three/build/three.core.js"), "utf8");
  const lut = core.slice(core.indexOf("const _lut = "), core.indexOf("];", core.indexOf("const _lut = ")) + 2);
  const start = core.indexOf("function generateUUID() {");
  const declared = core.slice(start, core.indexOf("return uuid.toLowerCase();\n\n}", start) + "return uuid.toLowerCase();\n\n}".length);
  const project = join(root, "uuids-cjs");
  write(join(project, "package.json"), '{ "type": "module" }');
  write(join(project, "node_modules/three/package.json"), '{ "name": "three", "type": "module", "exports": { "require": "./build/three.cjs" } }');
  write(join(project, "node_modules/three/build/three.cjs"), `"use strict";\n${lut}\n${declared}\nexports.generateUUID = generateUUID;\n`);
  write(join(project, "index.ts"), [
    'import { createRequire } from "node:module";',
    "const require = createRequire(import.meta.url);",
    'const three = require("./node_modules/three/build/three.cjs") as { generateUUID: () => string };',
    "const random = Math.random;",
    "Math.random = () => 0.5;",
    "export const uuids = [three.generateUUID(), three.generateUUID()];",
    "Math.random = random;",
  ].join("\n"));
  const got = load(project, join(project, "index.ts"));
  assert.equal(got.error, undefined);
  const [a, b] = got.exports?.uuids as string[];
  assert.notEqual(a, b);
  assert.match(a ?? "", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

/** A project of two TypeScript files with a cache folder of its own; `seen` runs it and returns what it exports. */
const cached = (name: string) => {
  const project = join(root, name);
  const cacheDir = join(root, `${name}-cache`);
  const entry = join(project, "index.ts");
  const part = join(project, "part.ts");
  write(entry, 'export { a, fail } from "./part";\n');
  write(part, 'export const a: number = 1;\ninterface Gone { x: 1 }\nexport function fail(): Gone {\n  throw new Error("here");\n}\n');
  const run = (): Loaded => load(project, entry, undefined, cacheDir);
  return {
    project, cacheDir, entry, part, run,
    seen: (): unknown => run().exports?.a,
    file: (): string => {
      const files = readdirSync(cacheDir);
      assert.equal(files.length, 1, files.join());
      return join(cacheDir, files[0] ?? "");
    },
  };
};

void test("the transform cache: a second run takes the kept JavaScript, with the lines of the TypeScript file", () => {
  const c = cached("warm");
  // Node's compile cache with it, as in the binary: it takes the hook's sources and keeps the positions too.
  process.env.NODE_COMPILE_CACHE = join(root, "warm-node");
  after(() => {
    delete process.env.NODE_COMPILE_CACHE;
  });
  const cold = c.run();
  const kept = readFileSync(c.file());
  const warm = c.run();
  assert.deepEqual(warm, cold);
  assert.match(warm.stack ?? "", /warm\/part\.ts:4:9/);
  assert.deepEqual(readFileSync(c.file()), kept, "a run that transforms nothing writes nothing");
  // The kept text is what runs: another one for the same source shows.
  const cache = new TransformCache(c.file());
  cache.put(c.part, hash("sha256", readFileSync(c.part)), "export const a = 99; export const fail = 0;");
  cache.save();
  assert.equal(c.seen(), 99);
});

void test("the transform cache: an edited file is never served from it, even with the same mtime and size", () => {
  const c = cached("edited");
  const mtime = Math.floor(Date.now() / 1000) - 60;
  utimesSync(c.part, mtime, mtime);
  assert.equal(c.seen(), 1);
  write(c.part, readFileSync(c.part, "utf8").replace("= 1;", "= 2;"));
  utimesSync(c.part, mtime, mtime);
  assert.equal(c.seen(), 2);
  assert.equal(c.seen(), 2);
});

void test("the transform cache: a changed loader.ts or transform-cache.ts, or another oxc-transform version, starts a new file", () => {
  const c = cached("versions");
  // A copy of the loader and of oxc-transform, so that both can change.
  const engine = join(root, "versions-engine");
  cpSync(join(here, "../src"), join(engine, "src"), { recursive: true });
  mkdirSync(join(engine, "node_modules"));
  for (const name of readdirSync(repoNodeModules).filter((n) => !n.startsWith(".") && n !== "oxc-transform"))
    symlinkSync(join(repoNodeModules, name), join(engine, "node_modules", name));
  cpSync(join(repoNodeModules, "oxc-transform"), join(engine, "node_modules/oxc-transform"), { recursive: true });
  const loader = join(engine, "src/node/loader.ts");
  const manifest = join(engine, "node_modules/oxc-transform/package.json");
  const script = `const { registerLoader } = await import(${JSON.stringify(pathToFileURL(loader).href)});
    registerLoader({ projectDir: ${JSON.stringify(c.project)}, transformCache: { dir: ${JSON.stringify(c.cacheDir)}, entry: ${JSON.stringify(c.entry)} } });
    console.log(String((await import(${JSON.stringify(pathToFileURL(c.entry).href)})).a));`;
  const files = (): number => {
    assert.equal(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }), "1\n");
    return readdirSync(c.cacheDir).length;
  };
  assert.equal(files(), 1);
  assert.equal(files(), 1);
  const text = readFileSync(loader, "utf8");
  write(loader, text.replace('target: "es2024"', 'target: "es2022"'));
  assert.notEqual(readFileSync(loader, "utf8"), text);
  assert.equal(files(), 2);
  const { version, ...rest } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
  write(manifest, JSON.stringify({ ...rest, version: `${version}-other` }));
  assert.equal(files(), 3);
  const layout = join(engine, "src/node/transform-cache.ts");
  write(layout, readFileSync(layout, "utf8").replace("HEADER_BYTES = 8", "HEADER_BYTES = 12"));
  assert.equal(files(), 4);
  assert.equal(files(), 4);
});

void test("the transform cache: damaged, cut short or empty, it is a miss and is written again", () => {
  const c = cached("damaged");
  assert.equal(c.seen(), 1);
  const good = readFileSync(c.file());
  const flipped = (at: number): Buffer => {
    const b = Buffer.from(good);
    b[at] = (b[at] ?? 0) ^ 1;
    return b;
  };
  const code = good.indexOf("const a = 1");
  assert.ok(code > 0);
  for (const bad of [flipped(0), flipped(3), flipped(5), flipped(12), flipped(code + 10), good.subarray(0, code), good.subarray(0, 5), Buffer.alloc(0), Buffer.alloc(good.length)]) {
    writeFileSync(c.file(), bad);
    assert.equal(c.seen(), 1);
    assert.equal(readFileSync(c.file()).length, good.length);
    assert.equal(c.seen(), 1);
  }
});

void test("the transform cache: a folder that cannot be made or written changes nothing", () => {
  const c = cached("readonly");
  mkdirSync(c.cacheDir);
  chmodSync(c.cacheDir, 0o555);
  assert.equal(c.seen(), 1);
  assert.deepEqual(readdirSync(c.cacheDir), []);
  rmSync(c.cacheDir, { recursive: true });
  writeFileSync(c.cacheDir, "a file in its place");
  assert.equal(c.seen(), 1);
});

void test("the transform cache: runs of one entry at the same time leave one whole file", async () => {
  const c = cached("together");
  const launcher = fakeLauncher(join(root, "launcher-src"));
  const args = [join(here, "fixtures/load-scene.ts"), c.project, c.entry, launcher, c.cacheDir];
  const runs = await Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath, args, { encoding: "utf8" })));
  for (const r of runs) assert.equal((JSON.parse(r.stdout) as Loaded).exports?.a, 1);
  const source = hash("sha256", readFileSync(c.part));
  assert.match(new TransformCache(c.file()).get(c.part, source) ?? "", /const a = 1/);
});

void test("the transform cache keeps what other runs of the entry reached, without the files that are gone", () => {
  const file = join(root, "union/cache");
  const kept = join(root, "union/kept.ts");
  write(kept, "");
  const save = (path: string, code: string): void => {
    const cache = new TransformCache(file);
    cache.put(path, "s", code);
    cache.save();
  };
  save(kept, "one: ąę");
  save(join(root, "union/gone.ts"), "two");
  save(join(root, "union/new.ts"), "three");
  const cache = new TransformCache(file);
  assert.equal(cache.get(kept, "s"), "one: ąę");
  assert.equal(cache.get(kept, "another source"), undefined);
  assert.equal(cache.get(join(root, "union/gone.ts"), "s"), undefined);
  assert.equal(cache.get(join(root, "union/new.ts"), "s"), "three");
  assert.ok(!existsSync(join(root, "union/gone.ts")));
});
