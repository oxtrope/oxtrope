// Files of the platform package `@oxtrope/runtime-darwin-arm64`: the vendored `skia-canvas` binary and the
// `oxtrope-diff` and `oxtrope-replay` binaries. A build has them in this package's native/ (`npm run build:native`, as
// `native/index.js` finds the addon); a release has them in the platform package.
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { usageError } from "../core/errors.ts";

export const PLATFORM_PACKAGE = "@oxtrope/runtime-darwin-arm64";
const require = createRequire(import.meta.url);

/** The path of the platform file `name`; a missing file is an installation error (`OX_USAGE`, exit code 2). */
export function platformFile(name: string, what: string): string {
  const local = fileURLToPath(new URL(`../../native/${name}`, import.meta.url));
  if (existsSync(local)) return local;
  try {
    return require.resolve(`${PLATFORM_PACKAGE}/${name}`);
  } catch (err) {
    throw usageError(`${what} is missing (${local}, ${PLATFORM_PACKAGE}): ${String(err)}`);
  }
}

/** The `oxtrope-diff` binary: the CLI runs it as a process, without the addon. */
export const diffBinary = (): string => platformFile("oxtrope-diff", "the oxtrope-diff binary");

/** The `oxtrope-replay` binary: the CLI runs it as a process, without the addon. */
export const replayBinary = (): string => platformFile("oxtrope-replay", "the oxtrope-replay binary");
