// The code cache: Node's compile cache and the loader's transforms, in one folder of the user's caches, never in the
// project. The launcher keeps it within its bound.
import { readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

const MAX_BYTES = 256 * 2 ** 20;

/** The folder, or `undefined` when the user has no home (`HOME` empty or relative, or unset for an unknown uid): no cache. */
export function codeCacheDir(): string | undefined {
  try {
    const home = homedir();
    return isAbsolute(home) ? join(home, "Library/Caches/oxtrope/code") : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Removes the files written longest ago until the folder is within `maxBytes`. Whatever goes wrong is left for the next
 * run; a file another process has open stays readable to it, and one it still needs is written again.
 */
export function pruneCodeCache(dir: string, maxBytes = MAX_BYTES): void {
  try {
    const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).flatMap((e) => {
      const path = join(e.parentPath, e.name);
      const stat = statSync(path, { throwIfNoEntry: false });
      return stat === undefined ? [] : [{ path, bytes: stat.size, written: stat.mtimeMs }];
    });
    let total = files.reduce((sum, f) => sum + f.bytes, 0);
    if (total <= maxBytes) return;
    for (const f of files.sort((a, b) => a.written - b.written)) {
      if (total <= maxBytes) return;
      rmSync(f.path, { force: true });
      total -= f.bytes;
    }
  } catch {
    // no folder yet, or one that cannot be read or written
  }
}
