// The project directory of a heavy 3D run: the render's working directory (`render <this folder>/index.tsx …`), with the
// store and the shader cache in it, so runs in different directories share nothing. `node project.ts <dir>` makes one
// for measure.sh; an existing one keeps its caches.
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

export function makeProject(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const real = realpathSync(dir);
  writeFileSync(join(real, "oxtrope.config.json"), `${JSON.stringify({
    version: 1,
    publicDir: ".",
    stores: [{ name: "meshes", dir: "meshes", maxBytes: 10 * 2 ** 30, codeDigest: { entry: relative(real, join(import.meta.dirname, "meshes.ts")) } }],
    shaderCacheDir: "shaders",
  }, null, 2)}\n`);
  // The one `react` of a render is looked up from the project.
  const modules = join(real, "node_modules");
  if (!existsSync(modules)) symlinkSync(join(import.meta.dirname, "../../../../../node_modules"), modules);
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (dir === undefined) throw new Error("usage: node project.ts <dir>");
  makeProject(dir);
}
