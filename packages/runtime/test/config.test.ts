// The one `oxtrope.config.json` loader and `store(name).version` = `codeDigest`: changing a file the store's entry
// imports changes the version.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { codeDigest, loadConfig, sessionConfig } from "../src/node/config.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ox-config-")));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** A project in a repository: `remotion/` with the config and the module graph of a mesh store. */
const checkout = (): { remotion: string; write: (rel: string, src: string) => void } => {
  const dir = join(root, String(n++));
  const remotion = join(dir, "remotion");
  const write = (rel: string, src: string): void => {
    mkdirSync(dirname(join(remotion, rel)), { recursive: true });
    writeFileSync(join(remotion, rel), src);
  };
  mkdirSync(join(dir, "assets/library"), { recursive: true });
  write("lib/styles/voxels/meshcache.ts", [
    'import { pack } from "./codec";',
    'import type { Shape } from "./types";',
    'import {\n  mesh,\n} from "../../core/mesher";',
    'import * as THREE from "three";',
    "export const x = 1;",
  ].join("\n"));
  write("lib/styles/voxels/codec.ts", 'import { mesh } from "../../core/mesher";\nexport const pack = 1;');
  write("lib/styles/voxels/types.ts", "export type Shape = 1;");
  write("lib/core/mesher/index.ts", "export const mesh = 1;");
  return { remotion, write };
};

const CONFIG = {
  version: 1,
  publicDir: "../assets/library",
  stores: [{
    name: "meshes", dir: "../renders/cache/meshes", maxBytes: 10737418240,
    codeDigest: { entry: "lib/styles/voxels/meshcache.ts" },
  }],
  overlays: [{ prefix: "experiments/foo/shots/", dir: "../assets/library" }],
  renderSlots: 1, shaderCacheDir: "../renders/cache/shaders", fontDirs: ["lib/styles/fonts"],
  studio: { premountSeconds: 2, plugin: null },
};

const writeConfig = (remotion: string, config: unknown): string => {
  const file = join(remotion, "oxtrope.config.json");
  writeFileSync(file, JSON.stringify(config));
  return file;
};

const thrownCode = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: unknown }).code;
  }
  return "no error";
};

void test("relative paths resolve against the config's directory; a full config loads", () => {
  const { remotion } = checkout();
  const checkoutDir = dirname(remotion);
  const c = loadConfig(writeConfig(remotion, CONFIG));
  assert.equal(c.configDir, remotion);
  assert.equal(c.publicDir, join(checkoutDir, "assets/library"));
  assert.deepEqual(c.overlays, [{ prefix: "experiments/foo/shots/", dir: join(checkoutDir, "assets/library") }]);
  assert.equal(c.stores.length, 1);
  const meshes = c.stores[0];
  assert.ok(meshes);
  assert.equal(meshes.name, "meshes");
  assert.equal(meshes.dir, join(checkoutDir, "renders/cache/meshes"));
  assert.equal(meshes.maxBytes, 10737418240);
  assert.match(meshes.version, /^[0-9a-f]{64}$/);
  assert.equal(c.renderSlots, 1);
  assert.equal(c.shaderCacheDir, join(checkoutDir, "renders/cache/shaders"));
  assert.deepEqual(c.fontDirs, [join(remotion, "lib/styles/fonts")]);
  assert.deepEqual(c.studio, { premountSeconds: 2, plugin: null });

  const s = sessionConfig(c, "NoGpu");
  assert.deepEqual(s, {
    mode: "NoGpu",
    public_dir: c.publicDir,
    public_overrides: c.overlays,
    stores: [{ name: "meshes", dir: join(checkoutDir, "renders/cache/meshes"), max_bytes: 10737418240 }],
    shader_cache_dir: c.shaderCacheDir,
    font_dirs: c.fontDirs,
    render_slots: 1,
  });
});

void test("optional fields take their defaults", () => {
  const { remotion } = checkout();
  const c = loadConfig(writeConfig(remotion, { version: 1, publicDir: "../assets/library" }));
  assert.deepEqual(
    [c.stores, c.overlays, c.renderSlots, c.shaderCacheDir, c.fontDirs, c.studio],
    [[], [], 1, null, [], null],
  );
});

void test("unknown keys, a wrong version and bad values are OX_USAGE (code 2)", () => {
  const { remotion } = checkout();
  const bad: unknown[] = [
    { ...CONFIG, plugins: [] },
    { ...CONFIG, version: 2 },
    { ...CONFIG, publicDir: 1 },
    { ...CONFIG, stores: [{ ...CONFIG.stores[0], extra: 1 }] },
    { ...CONFIG, stores: [{ ...CONFIG.stores[0], maxBytes: -1 }] },
    { ...CONFIG, stores: [{ ...CONFIG.stores[0], maxBytes: 0 }] },
    { ...CONFIG, stores: [{ ...CONFIG.stores[0], maxBytes: 1.5 }] },
    { ...CONFIG, stores: [{ ...CONFIG.stores[0], codeDigest: { entry: "missing.ts" } }] },
    { ...CONFIG, stores: [CONFIG.stores[0], CONFIG.stores[0]] },
    { ...CONFIG, overlays: [{ prefix: "a/", dir: "x", more: 1 }] },
    { ...CONFIG, renderSlots: 0 },
    { ...CONFIG, studio: { premountSeconds: 2, plugin: null, x: 1 } },
    { publicDir: "../assets/library" },
    [],
  ];
  for (const config of bad) {
    assert.equal(thrownCode(() => loadConfig(writeConfig(remotion, config))), "OX_USAGE", JSON.stringify(config));
  }
  writeFileSync(join(remotion, "oxtrope.config.json"), "{ not json");
  assert.equal(thrownCode(() => loadConfig(join(remotion, "oxtrope.config.json"))), "OX_USAGE");
  assert.equal(thrownCode(() => loadConfig(join(remotion, "missing.json"))), "OX_USAGE");
});

void test("version: changing one file imported by the entry changes it; an `import type` file does not", () => {
  const { remotion, write } = checkout();
  const file = writeConfig(remotion, CONFIG);
  const version = (): string => loadConfig(file).stores[0]?.version ?? "";
  const v0 = version();
  assert.equal(version(), v0, "stable");
  write("lib/styles/voxels/types.ts", "export type Shape = 2;");
  assert.equal(version(), v0, "import type is not followed");
  write("lib/core/mesher/index.ts", "export const mesh = 2;");
  const v1 = version();
  assert.notEqual(v1, v0, "a file two imports deep (through /index.ts)");
  write("lib/styles/voxels/codec.ts", 'import { mesh } from "../../core/mesher";\nexport const pack = 2;');
  assert.notEqual(version(), v1);
});

void test("codeDigest: SHA-256 over (path relative to the config dir, source) in visit order", () => {
  const { remotion } = checkout();
  const files = [
    "lib/styles/voxels/meshcache.ts",
    "lib/styles/voxels/codec.ts",
    "lib/core/mesher/index.ts",
  ];
  const hash = createHash("sha256");
  for (const rel of files) {
    hash.update(rel).update(readFileSync(join(remotion, rel), "utf8"));
  }
  assert.equal(codeDigest(remotion, "lib/styles/voxels/meshcache.ts"), hash.digest("hex"));
});


/**
 * A fresh project for the import forms: `entry.ts` with `lines`, each leaf file reached only
 * through one form. `version()` recomputes the digest; `touch(rel)` changes one file.
 */
const forms = (
  lines: readonly string[], leaves: readonly string[],
): { version: () => string; touch: (rel: string) => void; write: (rel: string, src: string) => void } => {
  const { remotion, write } = checkout();
  write("entry.ts", [...lines, "export const entry = 1;"].join("\n"));
  for (const rel of leaves) write(rel, "export const v = 0;\n");
  let k = 0;
  return {
    write,
    version: () => codeDigest(remotion, "entry.ts"),
    touch: (rel: string) => {
      write(rel, `export const v = ${String(++k)};\n`);
    },
  };
};

void test("version: a file reached only through each import form changes it", () => {
  const cases: readonly (readonly [string, string])[] = [
    ['import { v } from "./static";', "static.ts"],
    ["import { v } from './single';", "single.ts"],
    ['import d, { v as w } from "./mixed";', "mixed.ts"],
    ['import * as ns from "./star";', "star.ts"],
    ['import {\n  v,\n  type T,\n} from "./multiline";', "multiline.ts"],
    ['export { v } from "./reexport";', "reexport.ts"],
    ["export * from './reexport-star';", "reexport-star.ts"],
    ['export * as ns2 from "./reexport-ns";', "reexport-ns.ts"],
    ['import "./side-effect";', "side-effect.ts"],
    ["import './side-single';", "side-single.ts"],
    ['const lazy = () => import("./dynamic");', "dynamic.ts"],
    ["const lazy2 = () => import('./dynamic-single', { with: {} });", "dynamic-single.ts"],
    ['import { v as i } from "./dir";', "dir/index.tsx"],
    ['import { v as j } from "./component";', "component.tsx"],
    ['import { v as k } from "./esm.js";', "esm.ts"],
    ['import { v as l } from "./esm-tsx.js";', "esm-tsx.tsx"],
    ['import { type A } from "./inline-type";', "inline-type.ts"],
    ['import type from "./default-named-type";', "default-named-type.ts"],
    ['import { v as m } from "./with-ext.ts";', "with-ext.ts"],
    ['import{v as n}from"./compact"', "compact.ts"],
    ['const before = 1; import { v as o } from "./same-line";', "same-line.ts"],
    ['/* c */ import { v as p } from "./after-comment";', "after-comment.ts"],
    ['const lazy3 = () => import(/* c */ "./dynamic-comment");', "dynamic-comment.ts"],
    ['import { /* } */ v as q } from "./brace-comment";', "brace-comment.ts"],
    ['import { v as r } from "./query?raw";', "query.ts"],
    ['import { v as t } from "./fragment.ts#x";', "fragment.ts"],
  ];
  const { version, touch } = forms(cases.map(([line]) => line), cases.map(([, rel]) => rel));
  for (const [line, rel] of cases) {
    const before = version();
    touch(rel);
    assert.notEqual(version(), before, line);
  }
});

void test("version: `import type`/`export type` statements and package imports are not followed", () => {
  const cases: readonly (readonly [string, string])[] = [
    ['import type { T } from "./types";', "types.ts"],
    ["import type * as Types from './types-ns';", "types-ns.ts"],
    ['import type Default from "./types-default";', "types-default.ts"],
    ['export type { T } from "./types-reexport";', "types-reexport.ts"],
    ['export type * from "./types-star";', "types-star.ts"],
    ['import { pkg } from "some-package";', "node_modules/some-package/index.ts"],
    ['// import { v } from "./commented";', "commented.ts"],
    ['const text = `\nimport { v } from "./in-template";\n`;', "in-template.ts"],
    ['const call = (s: string) => s; call("import(\'./in-string\')");', "in-string.ts"],
  ];
  const { version, touch } = forms(cases.map(([line]) => line), cases.map(([, rel]) => rel));
  const v0 = version();
  for (const [line, rel] of cases) {
    touch(rel);
    assert.equal(version(), v0, line);
  }
});

void test("version: resolution follows the loader: an existing file of the written name wins", () => {
  const { remotion, write } = checkout();
  write("entry.ts", ['import { v } from "./x.js";', 'import { w } from "./dual";'].join("\n"));
  write("x.ts", "export const v = 0;\n");
  write("dual.ts", "export const w = 0;\n");
  write("dual.tsx", "export const w = 0;\n");
  const version = (): string => codeDigest(remotion, "entry.ts");
  const v0 = version();
  write("x.ts", "export const v = 1;\n");
  const v1 = version();
  assert.notEqual(v1, v0, "./x.js reaches x.ts without an x.js");
  write("x.js", "export const v = 0;\n");
  const v2 = version();
  assert.notEqual(v2, v1, "x.js now exists and is followed instead");
  write("x.ts", "export const v = 2;\n");
  assert.equal(version(), v2, "x.ts is no longer reached");
  // `.tsx` before `.ts` for an import without an extension, as in the loader.
  write("dual.ts", "export const w = 1;\n");
  assert.equal(version(), v2, "dual.ts is not reached");
  write("dual.tsx", "export const w = 1;\n");
  assert.notEqual(version(), v2, "dual.tsx is reached");
});

void test("codeDigest is the SHA-256 of the entry and its value imports, depth first", () => {
  // A project's graph (`import { a, type B } from "./x"`, `import type` lines, a package
  // import, imports from `../`): the digest is the SHA-256 of (path, source) of the entry and each
  // value import, depth first in source order. Stored entries depend on it, so it must not change.
  const { remotion, write } = checkout();
  const sources: Record<string, string> = {
    "lib/styles/voxels/meshcache.ts": [
      'import { meshWorld, type Bucket, type Seam } from "./mesher";',
      'import type { Pack } from "./pack";',
      'import type { World } from "./world";',
      'import * as THREE from "three";',
      "export const cached = meshWorld;",
    ].join("\n"),
    "lib/styles/voxels/mesher.ts": [
      'import type { Face, Pack } from "./pack";',
      'import { AIR, World, type State } from "./world";',
      "export const meshWorld = AIR;",
    ].join("\n"),
    "lib/styles/voxels/world.ts": 'import type { Vec3 } from "../../core/three/types";\nexport const AIR = 0;\n',
    "lib/styles/voxels/pack.ts": "export type Pack = 1;\n",
    "lib/core/three/types.ts": "export type Vec3 = [number, number, number];\n",
  };
  for (const [rel, src] of Object.entries(sources)) write(rel, src);
  const hash = createHash("sha256");
  for (const rel of ["lib/styles/voxels/meshcache.ts", "lib/styles/voxels/mesher.ts", "lib/styles/voxels/world.ts"])
    hash.update(rel).update(sources[rel] ?? "");
  assert.equal(codeDigest(remotion, "lib/styles/voxels/meshcache.ts"), hash.digest("hex"));
});


void test("version: a CommonJS file (.cts) is followed through require(\"./x\") and import x = require(\"./x\")", () => {
  const { version, touch, write } = forms(['import c from "./common.cjs";'], ["required.ts", "import-equals.ts", "type-only.ts"]);
  write("common.cts", [
    'import type { T } from "./type-only";',
    'import ie = require("./import-equals");',
    'const r = require("./required");',
    "module.exports = { ie, r };",
  ].join("\n"));
  const v0 = version();
  touch("type-only.ts");
  assert.equal(version(), v0, "import type in a .cts");
  for (const rel of ["required.ts", "import-equals.ts"]) {
    const before = version();
    touch(rel);
    assert.notEqual(version(), before, rel);
  }
});

void test("codeDigest: a cycle A ↔ B terminates and hashes each file once", () => {
  const { remotion, write } = checkout();
  const sources: Record<string, string> = {
    "a.ts": 'import { b } from "./b";\nexport const a = 1;\n',
    "b.ts": 'import { a } from "./a";\nexport const b = 2;\n',
  };
  for (const [rel, src] of Object.entries(sources)) write(rel, src);
  const hash = createHash("sha256");
  for (const rel of ["a.ts", "b.ts"]) hash.update(rel).update(sources[rel] ?? "");
  assert.equal(codeDigest(remotion, "a.ts"), hash.digest("hex"));
});

void test("codeDigest: a file is hashed under the path it was reached by (a symlinked directory), and a query is not part of it", () => {
  const { remotion, write } = checkout();
  write("entry.ts", 'import { x } from "./link/x?raw";\nexport const e = 1;\n');
  write("real/x.ts", "export const x = 1;\n");
  symlinkSync(join(remotion, "real"), join(remotion, "link"));
  const hash = createHash("sha256");
  hash.update("entry.ts").update(readFileSync(join(remotion, "entry.ts"), "utf8"));
  hash.update("link/x.ts").update("export const x = 1;\n");
  assert.equal(codeDigest(remotion, "entry.ts"), hash.digest("hex"));
});
