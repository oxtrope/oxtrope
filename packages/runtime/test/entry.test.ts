// The package root of `@oxtrope/runtime` is the React-free scene API of the Node host and nothing else: `register`
// (specs with `scene`), `renderEnv()`, fonts, outputs, `store`, `registerCacheEvictor`, `staticFile`,
// `grid()`/`stack()`, `queryText()`, `textPaths()`. Host-only names (the session, the config loader, exit codes) are on
// `./driver`; what a frontend needs of the host on `./frontend`. The React API: `@oxtrope/react`'s entry test.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as entry from "../src/index.ts";
import * as driver from "../src/node/driver.ts";
import * as frontend from "../src/node/frontend.ts";

/** The value exports of the scene API. */
const L1_API = [
  "register", "renderEnv", "registerFont", "measureText", "emit", "writeOutput", "store", "registerCacheEvictor", "staticFile",
  "grid", "stack", "queryText", "textPaths",
];

void test("the package root exports exactly the scene API", () => {
  assert.deepEqual(Object.keys(entry).sort(), [...L1_API].sort());
});

void test("the host-only names are on ./driver", () => {
  for (const name of ["RenderSession", "version", "codeDigest", "loadConfig", "sessionConfig", "EXIT_CODES", "exitCodeOf"])
    assert.ok(name in driver, name);
});

void test("./frontend carries what a frontend needs of the host: readiness, image sizes, the stage host's state, warnings", () => {
  assert.deepEqual(Object.keys(frontend).sort(), [
    "fallbackMounted", "fallbackResolved", "isDrawing", "isReady", "logWarning", "onChange", "randomDraws",
    "readiness", "releaseStage", "reportFatal", "sceneError", "setGlobalEffects", "sourceSizes", "stageRenderer", "track", "usageError",
  ]);
});

void test("register takes specs with scene; a React spec (component) is OX_USAGE", () => {
  assert.throws(
    () => { entry.register([{ id: "R", component: () => null, width: 1, height: 1, fps: 1, durationInFrames: 1 } as never]); },
    (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" &&
      /composition R: a spec with component is a React spec; register it with @oxtrope\/react's register/.test((e as Error).message),
  );
  // Even with a scene: the component marks a React spec.
  assert.throws(
    () => { entry.register([{ id: "R2", component: () => null, scene: () => [], width: 1, height: 1, fps: 1, durationInFrames: 1 } as never]); },
    (e: unknown) => (e as { code?: unknown }).code === "OX_USAGE" && /React spec/.test((e as Error).message),
  );
});
