// The scene call site of an engine warning raised from canvas: canvas has no element path, so a warning names the first
// stack frame outside the runtime.
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The runtime's trees: this package's `src/` and `dist/`. Both, because the CLI runs `dist/` with
 * `--enable-source-maps`, which maps its stack frames back to `src/`.
 */
const packageDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const runtimeTrees = ["src", "dist"].flatMap((tree) => {
  const dir = join(packageDir, tree) + sep;
  return [dir, pathToFileURL(dir).href];
});

/** The first stack frame outside the runtime (and Node's own): `file:line:column`, or `unknown call site`. */
export function callSite(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  const stack = new Error().stack ?? "";
  Error.stackTraceLimit = limit;
  for (const line of stack.split("\n").slice(1)) {
    const at = line.trim().replace(/^at\s+/, "");
    const loc = /\(([^)]*)\)$/.exec(at)?.[1] ?? at;
    if (runtimeTrees.some((t) => loc.startsWith(t)) || loc.startsWith("node:") || loc === "<anonymous>") continue;
    return loc.startsWith("file:") ? fileURLToPath(loc) : loc;
  }
  return "unknown call site";
}
