// The vendored `skia-canvas` binary: the darwin-arm64 `.node` of the exact-pinned `skia-canvas` npm package, fetched
// once from its GitHub release into native/ and checked against the SHA-256 in skia-canvas.json. The release script
// ships it in `@oxtrope/runtime-darwin-arm64` and signs it there; the runtime loads it instead of the one npm installs
// (src/node/skia.ts).
//
//   node scripts/fetch-skia-canvas.mjs      (part of `npm run build:native`)
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { gunzipSync } from "node:zlib";
/* global fetch */

/** @typedef {{ version: string, file: string, url: string, gzSha256: string, sha256: string }} Pin */

const RUNTIME = new URL("../", import.meta.url).pathname;

/** The pin: version, release URL, SHA-256 of the `.gz` and of the `.node` before signing. @returns {Pin} */
export function readPin() {
  /** @type {unknown} */
  const json = JSON.parse(readFileSync(join(RUNTIME, "scripts/skia-canvas.json"), "utf8"));
  return /** @type {Pin} */ (json);
}

/** @param {Uint8Array} bytes */
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * The installed `skia-canvas` JS must be the pinned version, published with the same `.gz` hash: the binary
 * and the JS of one release only. @param {Pin} pin @param {string} from a directory to resolve it from
 */
export function checkInstalledPackage(pin, from = RUNTIME) {
  const main = createRequire(join(from, "package.json")).resolve("skia-canvas");
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(join(dirname(main), "../package.json"), "utf8"));
  const json = /** @type {{ version?: string, prebuild?: Record<string, string> }} */ (parsed);
  if (json.version !== pin.version) throw new Error(`skia-canvas ${String(json.version)} is installed; the pin is ${pin.version}`);
  const published = json.prebuild?.["darwin-arm64.gz"];
  if (published !== `sha256:${pin.gzSha256}`) {
    throw new Error(`skia-canvas ${pin.version} publishes darwin-arm64.gz as ${String(published)}; the pin is sha256:${pin.gzSha256}`);
  }
}

/** @typedef {(url: string) => Promise<Uint8Array>} Download */

/** @type {Download} */
const download = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${String(res.status)}`);
  return new Uint8Array(await res.arrayBuffer());
};

/**
 * Makes `dest` the pinned binary: kept when its SHA-256 matches, fetched when missing. A file with another hash
 * is an error, never replaced silently. Writes through a temporary file, so a failed fetch leaves nothing.
 * @param {Pin} pin @param {string} dest @param {{ get?: Download }} [options] @returns {Promise<"kept" | "fetched">}
 */
export async function ensureBinary(pin, dest, { get = download } = {}) {
  if (existsSync(dest)) {
    const actual = sha256(readFileSync(dest));
    if (actual !== pin.sha256) {
      throw new Error(`${dest} has SHA-256 ${actual}; the pin is ${pin.sha256}. Remove it to fetch the pinned binary.`);
    }
    return "kept";
  }
  const gz = await get(pin.url);
  const gzActual = sha256(gz);
  if (gzActual !== pin.gzSha256) throw new Error(`${pin.url} has SHA-256 ${gzActual}; the pin is ${pin.gzSha256}`);
  const node = gunzipSync(gz);
  const actual = sha256(node);
  if (actual !== pin.sha256) throw new Error(`${pin.url} unpacks to SHA-256 ${actual}; the pin is ${pin.sha256}`);
  const tmp = `${dest}.tmp.${String(process.pid)}`;
  try {
    writeFileSync(tmp, node);
    renameSync(tmp, dest);
  } finally {
    rmSync(tmp, { force: true });
  }
  return "fetched";
}

if (import.meta.main) {
  const pin = readPin();
  checkInstalledPackage(pin);
  const dest = join(RUNTIME, "native", pin.file);
  const how = await ensureBinary(pin, dest);
  process.stdout.write(`skia-canvas ${pin.version}: ${how} ${dest}\n`);
}
