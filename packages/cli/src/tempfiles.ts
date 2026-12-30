// The child's temporary output files, removed by the launcher when V8 aborted the child for a heap past its budget, or
// when the launcher killed it.
// Their names (`writeOutput` in packages/runtime/src/node/outputs.ts and the engine's `TempFileGuard`):
// `<dir>/.oxtrope-tmp/<stem>.<pid>.<n>.tmp.<ext>` and `<stem>.<pid>.<n>.lock`.
import { readdirSync, rmdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TMP_DIR } from "@oxtrope/runtime/driver";

/** A temporary file's name, anchored at its end: the writer's pid is the first group, whatever the stem holds. */
const TEMP_NAME = /\.(\d+)\.\d+\.(?:tmp\.[^.]+|lock)$/;

/** The pid of the process that writes the temporary file `name`; `undefined` for any other name. */
export const tempOwner = (name: string): number | undefined => {
  const pid = TEMP_NAME.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
};

/**
 * The directories a `still` or `render` writes into: its output's (the third positional argument) and `--out-dir`'s.
 * Only these hold the child's temporary files.
 */
export function outputDirs(args: readonly string[]): string[] {
  const [command, ...rest] = args;
  const dirs: string[] = [];
  const positional = rest.filter((a) => !a.startsWith("--"));
  if ((command === "still" || command === "render") && positional[2] !== undefined) dirs.push(dirname(resolve(positional[2])));
  for (const a of rest) if (a.startsWith("--out-dir=")) dirs.push(resolve(a.slice("--out-dir=".length)));
  return dirs;
}

/** Removes the temporary files whose writer is `pid` (only those), then each temporary directory left empty. */
export function removeTempFiles(dirs: readonly string[], pid: number): void {
  for (const dir of dirs) {
    const tmp = join(dir, TMP_DIR);
    let names: string[];
    try {
      names = readdirSync(tmp);
    } catch {
      continue;
    }
    for (const name of names) if (tempOwner(name) === pid) rmSync(join(tmp, name), { force: true });
    try {
      rmdirSync(tmp);
    } catch {
      // another writer's files remain
    }
  }
}
