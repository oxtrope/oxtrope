// A launcher tree for the engine tests that load scenes through the hooks:
// `node_modules/@oxtrope/{runtime,2d,react}` whose entries re-export the workspace's src/, so the scenes, the frontend
// (`@oxtrope/react`) and the fixture's own imports of src/ share one module instance each. The hooks resolve with the
// conditions `oxtrope`, `node`, `import` only, so the entries are plain files, not the `oxtrope-source` condition.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packages = fileURLToPath(new URL("../../../", import.meta.url));

/** Each package's entries: subpath → its source under `packages/`. */
const ENTRIES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "@oxtrope/runtime": { ".": "runtime/src/index.ts", "./frontend": "runtime/src/node/frontend.ts" },
  "@oxtrope/2d": { ".": "2d/src/index.ts", "./data-url": "2d/src/data-url.ts" },
  "@oxtrope/react": { ".": "react/src/index.ts", "./browser": "react/src/browser/index.ts" },
};

const write = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** Writes the launcher tree into `dir` and returns `dir`. */
export function fakeLauncher(dir: string): string {
  for (const [name, entries] of Object.entries(ENTRIES)) {
    const pkg = join(dir, "node_modules", name);
    const exports: Record<string, string> = {};
    for (const [subpath, source] of Object.entries(entries)) {
      const file = subpath === "." ? "index.ts" : `${subpath.slice(2)}.ts`;
      exports[subpath] = `./${file}`;
      write(join(pkg, file), `export * from ${JSON.stringify(pathToFileURL(join(packages, source)).href)};\n`);
    }
    write(join(pkg, "package.json"), JSON.stringify({ name, type: "module", exports }));
  }
  return dir;
}
