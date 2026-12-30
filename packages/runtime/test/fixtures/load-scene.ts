// Child process for loader.test.ts: registers the loader, imports a scene
// entry and prints what it saw as one JSON line. The test's launcher tree makes the scene's
// `@oxtrope/runtime` this package's src/ (one instance with the imports below); runs with `--enable-source-maps`.
// argv: <projectDir> <entry> [launcherDir] [transform cache folder]
import { pathToFileURL } from "node:url";
import { compositions } from "../../src/core/register.ts";
import { registerLoader } from "../../src/node/loader.ts";

const [projectDir, entry, launcherDir, cacheDir] = process.argv.slice(2);
if (projectDir === undefined || entry === undefined) throw new Error("usage: load-scene <projectDir> <entry> [launcherDir] [cacheDir]");
registerLoader({
  projectDir,
  ...(launcherDir === undefined ? {} : { launcherDir }),
  ...(cacheDir === undefined ? {} : { transformCache: { dir: cacheDir, entry } }),
});

const out: Record<string, unknown> = {};
try {
  const mod = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
  out.exports = Object.fromEntries(Object.entries(mod).filter(([, v]) => typeof v !== "function"));
  out.ids = compositions().map((spec) => spec.id);
  const spec = compositions()[0];
  if (spec !== undefined) {
    const video = { width: spec.width, height: spec.height, fps: spec.fps, durationInFrames: spec.durationInFrames };
    // One pass of the spec's `scene`: the React register wrapped the scene's component into it.
    out.tree = spec.scene({
      frame: 4, props: { label: "x" }, video, env: { mode: "inspect", dpr: 1, subFrames: false, flags: new Set() },
      defer: () => undefined,
    });
  }
  if (typeof mod.fail === "function") {
    try {
      (mod.fail as () => void)();
    } catch (err) {
      out.stack = (err as Error).stack;
    }
  }
} catch (err) {
  const e = err as { code?: unknown; message?: unknown };
  out.error = { code: e.code, message: e.message };
}
process.stdout.write(JSON.stringify(out) + "\n");
