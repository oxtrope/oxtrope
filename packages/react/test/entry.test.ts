// The package root of `@oxtrope/react` is the whole scene API for React scenes and nothing else (it is the one module
// `#engine` re-exports). One name, one export: every name it shares with `@oxtrope/runtime` or `@oxtrope/2d` is the same
// object there, except the ones it binds itself (`register`, taking `component`).
import { test } from "node:test";
import assert from "node:assert/strict";
import * as runtime from "@oxtrope/runtime";
import * as twoD from "@oxtrope/2d";
import * as entry from "../src/index.ts";
import * as browser from "../src/browser/index.ts";

/** The value exports of the scene API. A name added to the root must be added here. */
const SCENE_API = [
  // Time
  "useFrame", "useVideo", "From", "AtFrame",
  // Shot
  "Shot",
  // Sub-frames
  "useSubFrames",
  // Compositions
  "register",
  // Environment
  "renderEnv", "useRenderEnv",
  // Readiness
  "Ready",
  // Fonts
  "registerFont", "measureText",
  // Outputs
  "emit", "writeOutput",
  // Store and memory
  "store", "registerCacheEvictor",
  // 3D
  "Stage", "useStageBuffer",
  // 2D
  "Group", "Mask", "Rect", "Sprite", "Text", "Svg", "Video", "grid", "stack", "breakLines", "queryText", "textPaths",
  // Assets
  "staticFile",
];

/** The names `@oxtrope/react` binds over a name of `@oxtrope/runtime` or `@oxtrope/2d`. */
const BOUND = ["register"];

void test("the package root exports exactly the scene API", () => {
  assert.deepEqual(Object.keys(entry).sort(), [...SCENE_API].sort());
});

void test("one name, one export: a name shared with an L1 package is the same object, unless the React frontend binds it", () => {
  const l1: Record<string, unknown> = { ...twoD, ...runtime };
  const shared = Object.keys(entry).filter((name) => name in l1);
  assert.ok(shared.length >= 10, shared.join(", "));
  const different = shared.filter((name) => (entry as Record<string, unknown>)[name] !== l1[name]);
  assert.deepEqual(different, BOUND);
  // Those two packages share no name with different values either.
  assert.deepEqual(Object.keys(runtime).filter((n) => n in twoD && (runtime as Record<string, unknown>)[n] !== (twoD as Record<string, unknown>)[n]), []);
});

void test("the React register takes only component: a spec with scene is OX_USAGE naming the runtime's register", () => {
  const base = { width: 1, height: 1, fps: 1, durationInFrames: 1 };
  assert.throws(
    () => { entry.register([{ id: "L1", scene: () => [], ...base } as never]); },
    (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /@oxtrope\/runtime's register/.test((e as Error).message),
  );
  assert.throws(
    () => { entry.register([{ id: "None", ...base } as never]); },
    (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /component must be a function/.test((e as Error).message),
  );
  // `scene` and `dispose` belong to the frontend: given on a component spec they are refused, not overwritten.
  for (const key of ["scene", "dispose"]) {
    assert.throws(
      () => { entry.register([{ id: "Both", component: () => null, [key]: () => [], ...base }]); },
      (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" &&
        new RegExp(`composition Both: a component spec has no ${key}`).test((e as Error).message),
    );
  }
});

void test("./browser is the react-dom mount of the DOM backend with the primitives' bindings that draw inside it", () => {
  assert.deepEqual(Object.keys(browser).sort(), ["DomBackend", "Group", "Mask", "Rect", "Sprite", "Stage", "Svg", "Text", "Video"]);
});
