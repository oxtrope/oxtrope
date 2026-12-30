// Release packaging: `npm pack` tarballs of `@oxtrope/runtime-darwin-arm64`, `@oxtrope/2d`, `@oxtrope/runtime`,
// `@oxtrope/cli` and `@oxtrope/react`, with the version in the name, into `releases/` (outside git). All share one
// version and pin each other to it exactly. A project installs `@oxtrope/react`, which depends on the others and has the
// `oxtrope` command, so the `resolve` hook finds one instance of each from there. No npm publishing.
//
//   npm run release
//
// The run refuses a dirty working tree, before and after the build: the addon embeds `git rev-parse HEAD` as
// `EngineVersion.commit`, so a release from uncommitted code would name a commit it was not built from. It deletes
// `dist/`, builds (`npm run build`), stages the platform package, signs every Mach-O in it ad hoc as the last step
// (`sign` below), adds the repository's two licenses to every package and the user documentation (scripts/docs/docs.mjs) to
// `@oxtrope/react`, and packs. A released tarball is never rewritten: a
// change is a new version. The vendored `skia-canvas` binary is checked against its pinned SHA-256 before signing:
// signing changes its bytes. The ANGLE dylibs (`scripts/webgl/build-angle.sh`), which that script already signed, are checked
// against the SHA-256 of their build record, vendor/angle/BUILD.json, and ship as those bytes.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { writeDocs } from "../docs/docs.mjs";

/** @typedef {{ name: string, version: string, path: string, integrity: string }} Released */

const REPO = new URL("../../", import.meta.url).pathname;
const RUNTIME = join(REPO, "packages/runtime");
const PLATFORM = join(RUNTIME, "npm/darwin-arm64");
const CLI = join(REPO, "packages/cli");
const TWO_D = join(REPO, "packages/2d");
const REACT = join(REPO, "packages/react");
/** In every package, from the root of the repository. */
const LICENSES = ["LICENSE", "COMPANY-LICENSE.md"];
/** @typedef {{ built: string, name: string, sha256?: string }} PlatformBinary */
/** @type {unknown} */
const pin = JSON.parse(readFileSync(join(RUNTIME, "scripts/skia-canvas.json"), "utf8"));
/** The vendored `skia-canvas` pin (packages/runtime/scripts/skia-canvas.json). */
const SKIA_CANVAS = /** @type {{ file: string, sha256: string }} */ (pin);
const ANGLE = join(REPO, "vendor/angle");
/** @type {unknown} */
const angleRecord = JSON.parse(readFileSync(join(ANGLE, "BUILD.json"), "utf8"));
/** The ANGLE build record (vendor/angle/BUILD.json, written by scripts/webgl/build-angle.sh). */
export const ANGLE_BUILD = /** @type {{ angle: { revision: string }, artifacts: Record<string, { sha256: string }> }} */ (angleRecord);
/** @param {string} name @returns {PlatformBinary} */
const angleDylib = (name) => {
  const artifact = ANGLE_BUILD.artifacts[name];
  if (artifact === undefined) throw new Error(`${name} is not in vendor/angle/BUILD.json: run scripts/webgl/build-angle.sh`);
  return { built: join(ANGLE, "aarch64-apple-darwin", name), name, sha256: artifact.sha256 };
};
/** The Mach-O files of the platform package: built file → name in the package, with the SHA-256 a vendored file must
 * have before signing. The ANGLE dylibs sit next to the addon, which loads them from its own directory.
 * @type {readonly PlatformBinary[]} */
const PLATFORM_BINARIES = [
  { built: join(RUNTIME, "native/oxtrope.darwin-arm64.node"), name: "oxtrope.darwin-arm64.node" },
  { built: join(RUNTIME, "native/oxtrope-diff"), name: "oxtrope-diff" },
  { built: join(RUNTIME, "native/oxtrope-replay"), name: "oxtrope-replay" },
  { built: join(RUNTIME, "native", SKIA_CANVAS.file), name: SKIA_CANVAS.file, sha256: SKIA_CANVAS.sha256 },
  angleDylib("libEGL.dylib"),
  angleDylib("libGLESv2.dylib"),
];

/** @typedef {{ name: string, version: string, dependencies?: Record<string, string>, optionalDependencies?: Record<string, string>, peerDependencies?: Record<string, string>, files?: string[] }} Manifest */
/** @param {string} dir @returns {Manifest} */
const manifest = (dir) => {
  /** @type {unknown} */
  const json = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  return /** @type {Manifest} */ (json);
};

/**
 * The pins of a release: each package's `field` names the other packages at the shared version, exactly. The platform
 * package pins nothing. Throws on the first pin that is missing or differs.
 * @param {Record<string, Manifest>} manifests by name
 * @param {string} version
 * @param {readonly { from: string, field: "dependencies" | "optionalDependencies", to: string }[]} pins
 */
export function checkPins(manifests, version, pins) {
  for (const { from, field, to } of pins) {
    const m = manifests[from];
    if (m === undefined) throw new Error(`no manifest for ${from}`);
    if (m[field]?.[to] !== version) throw new Error(`${from} must pin ${to} to ${version} in ${field}, has ${String(m[field]?.[to])}`);
  }
}

/** The pins by package name: the runtime its 2D model and its platform package, the CLI the runtime, the React frontend
 * the React-free packages it binds and the CLI. */
export const PINS = /** @type {const} */ ([
  { from: "@oxtrope/runtime", field: "dependencies", to: "@oxtrope/2d" },
  { from: "@oxtrope/runtime", field: "optionalDependencies", to: "@oxtrope/runtime-darwin-arm64" },
  { from: "@oxtrope/cli", field: "dependencies", to: "@oxtrope/runtime" },
  { from: "@oxtrope/react", field: "dependencies", to: "@oxtrope/2d" },
  { from: "@oxtrope/react", field: "dependencies", to: "@oxtrope/runtime" },
  { from: "@oxtrope/react", field: "dependencies", to: "@oxtrope/cli" },
]);

/**
 * Checks that the five packages share one version and pin each other to it exactly (`PINS`), and that no other
 * `@oxtrope/*` dependency is named at another version.
 * @param {Record<string, Manifest>} [manifests] by name; default the workspace's
 */
export function checkVersions(manifests = Object.fromEntries([PLATFORM, TWO_D, RUNTIME, CLI, REACT].map((dir) => {
  const m = manifest(dir);
  return [m.name, m];
}))) {
  const all = Object.values(manifests);
  const runtime = manifests["@oxtrope/runtime"];
  if (runtime === undefined) throw new Error("no manifest for @oxtrope/runtime");
  const { version } = runtime;
  const off = all.filter((m) => m.version !== version);
  if (off.length > 0) throw new Error(`versions differ: ${all.map((m) => `${m.name} ${m.version}`).join(", ")}`);
  checkPins(manifests, version, PINS);
  for (const m of all)
    for (const field of /** @type {const} */ (["dependencies", "optionalDependencies", "peerDependencies"]))
      for (const [name, range] of Object.entries(m[field] ?? {}))
        if (name.startsWith("@oxtrope/") && range !== version)
          throw new Error(`${m.name} names ${name} at ${range} in ${field}; the release pins every @oxtrope/* package to ${version}`);
  return { version, packages: all.map((m) => m.name) };
}

/** Signs a Mach-O ad hoc and verifies it (an invalid signature is killed at load on arm64). A file that already has a
 * valid ad-hoc signature, not the linker's, keeps its bytes: the signature's bytes and size depend on the macOS version
 * of `codesign`, so signing again would ship an ANGLE dylib other than the recorded one.
 * @param {string} file */
export function sign(file) {
  const valid = spawnSync("codesign", ["--verify", "--strict", file], { stdio: "ignore" }).status === 0;
  const details = spawnSync("codesign", ["-dv", file], { encoding: "utf8" }).stderr; // `-dv` writes to stderr
  if (valid && details.includes("Signature=adhoc") && !details.includes("linker-signed")) return;
  execFileSync("codesign", ["--force", "--sign", "-", file], { stdio: "pipe" });
  execFileSync("codesign", ["--verify", "--strict", file], { stdio: "pipe" });
}

/** Copies the platform package with its binaries and the other files of its `files` (license notices) into a
 * staging directory and signs the binaries there (never the build output in place: a running process may have
 * it loaded). A vendored binary whose SHA-256 is not the pinned one is refused before signing.
 * @param {string} stage @param {readonly PlatformBinary[]} binaries */
function stagePlatform(stage, binaries) {
  mkdirSync(stage);
  const files = manifest(PLATFORM).files ?? [];
  const names = new Set(binaries.map((b) => b.name));
  for (const file of ["package.json", "README.md", ...files.filter((f) => !names.has(f) && !LICENSES.includes(f))]) {
    copyFileSync(join(PLATFORM, file), join(stage, file));
  }
  for (const { built, name, sha256 } of binaries) {
    if (!files.includes(name)) throw new Error(`${name} is missing from "files" of ${PLATFORM}/package.json`);
    if (!existsSync(built)) throw new Error(`${built} is not built: run ${built.startsWith(ANGLE) ? "scripts/webgl/build-angle.sh" : "npm run build"}`);
    // One read: the bytes checked are the bytes staged.
    const bytes = readFileSync(built);
    if (bytes.includes(homedir())) throw new Error(`${built} names your home directory`);
    if (sha256 !== undefined) {
      const actual = createHash("sha256").update(bytes).digest("hex");
      if (actual !== sha256) throw new Error(`${built} has SHA-256 ${actual}; the pin is ${sha256}`);
    }
    // The built file's mode: `oxtrope-diff` and `oxtrope-replay` stay executable in the tarball.
    writeFileSync(join(stage, name), bytes, { mode: statSync(built).mode & 0o777 });
    sign(join(stage, name)); // the last step on the binary
  }
}

/** Removes the `oxtrope-source` condition (the workspace's own source, `src/` is not shipped) from an
 * `exports` value. @param {unknown} value @returns {unknown} */
function withoutSource(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "oxtrope-source")
      .map(([key, v]) => [key, withoutSource(v)]),
  );
}

/** Copies a package's `dist/` and `extra` files into a staging directory, with a manifest whose `exports` name
 * only shipped files. @param {string} dir @param {string} stage @param {readonly string[]} extra */
function stageBuilt(dir, stage, extra) {
  mkdirSync(stage, { recursive: true });
  cpSync(join(dir, "dist"), join(stage, "dist"), { recursive: true });
  for (const file of extra) copyFileSync(join(dir, file), join(stage, file));
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const json = /** @type {Record<string, unknown>} */ (parsed);
  json.exports = withoutSource(json.exports);
  writeFileSync(join(stage, "package.json"), JSON.stringify(json, null, 2) + "\n");
}

/** Copies the runtime package's shipped files into a staging directory, with a manifest whose `exports`
 * name only shipped files. @param {string} stage */
function stageRuntime(stage) {
  mkdirSync(join(stage, "native"), { recursive: true });
  cpSync(join(RUNTIME, "dist"), join(stage, "dist"), { recursive: true });
  for (const file of ["README.md", "native/index.js", "native/index.d.ts"]) copyFileSync(join(RUNTIME, file), join(stage, file));
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(join(RUNTIME, "package.json"), "utf8"));
  const json = /** @type {Record<string, unknown>} */ (parsed);
  json.exports = withoutSource(json.exports);
  writeFileSync(join(stage, "package.json"), JSON.stringify(json, null, 2) + "\n");
}

/** @typedef {{ name: string, version: string, filename: string, integrity: string }} Packed */
/** `npm pack` of one directory into `dest`. @param {string} dir @param {string} dest @returns {Packed} */
function npmPack(dir, dest) {
  const out = execFileSync("npm", ["pack", "--json", "--pack-destination", dest], {
    cwd: dir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  /** @type {unknown} */
  const json = JSON.parse(out);
  const [result] = /** @type {Packed[]} */ (json);
  if (result === undefined) throw new Error(`npm pack printed no result in ${dir}`);
  return result;
}

/** @typedef {(from: string, to: string, mode: number) => void} CopyFile */

/** Refuses `version` when any tarball in `outDir` already has it, whatever its package: a package new to the release
 * (0.1.7 shipped without `@oxtrope/2d`) must not reuse a released version. `npm pack` names end in `-<version>.tgz`.
 * @param {string} outDir @param {string} version */
export function checkUnreleased(outDir, version) {
  const suffix = `-${version}.tgz`;
  const taken = existsSync(outDir) ? readdirSync(outDir).filter((f) => f.endsWith(suffix)) : [];
  if (taken.length > 0) {
    throw new Error(`version ${version} already released (${taken.join(", ")} in ${outDir}): a change is a new version`);
  }
}

/** Packs the five packages into `outDir`. Needs a built tree. All five are packed and verified in a work
 * directory first, then copied; it throws, leaving `outDir` as it was, when any tarball exists or anything
 * fails, so a failed run never uses up a version. `options.copyFile` and `options.binaries` are for tests
 * (a forced failure, another pin).
 * @param {string} outDir @param {{ copyFile?: CopyFile, binaries?: readonly PlatformBinary[] }} [options] @returns {Promise<Released[]>} */
export async function packRelease(outDir, { copyFile = copyFileSync, binaries = PLATFORM_BINARIES } = {}) {
  const { version } = checkVersions();
  checkUnreleased(outDir, version);
  const work = mkdtempSync(join(tmpdir(), "oxtrope-pack-"));
  try {
    const packedDir = join(work, "packed");
    mkdirSync(packedDir);
    stagePlatform(join(work, "platform"), binaries);
    stageBuilt(TWO_D, join(work, "2d"), ["README.md", "NOTICES.txt"]);
    stageRuntime(join(work, "runtime"));
    stageBuilt(REACT, join(work, "react"), ["README.md"]);
    await writeDocs(join(work, "react/docs"));
    stageBuilt(CLI, join(work, "cli"), ["README.md"]);
    const packed = ["platform", "2d", "runtime", "cli", "react"].map((name) => {
      const dir = join(work, name);
      for (const license of LICENSES) copyFileSync(join(REPO, license), join(dir, license));
      const r = npmPack(dir, packedDir);
      const from = join(packedDir, r.filename);
      const integrity = `sha512-${createHash("sha512").update(readFileSync(from)).digest("base64")}`;
      if (r.integrity !== integrity) throw new Error(`${r.filename}: npm reports ${r.integrity}, file is ${integrity}`);
      return { name: r.name, version: r.version, from, path: join(outDir, r.filename), integrity };
    });
    mkdirSync(outDir, { recursive: true });
    /** @type {string[]} */
    const created = [];
    try {
      for (const p of packed) {
        // COPYFILE_EXCL: fails instead of replacing a tarball that appeared meanwhile.
        copyFile(p.from, p.path, constants.COPYFILE_EXCL);
        created.push(p.path);
      }
    } catch (e) {
      for (const path of created) rmSync(path, { force: true });
      throw e;
    }
    return packed.map(({ name, version: v, path, integrity }) => ({ name, version: v, path, integrity }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Refuses a dirty working tree (see the header). @param {string} when */
function requireClean(when) {
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: REPO, encoding: "utf8" });
  if (status !== "") {
    throw new Error(`the working tree is dirty ${when}; the release would not match its commit:\n${status}`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 0) throw new Error(`unknown argument: ${args.join(" ")}`);
  requireClean("before the build");
  checkVersions();
  for (const dir of [TWO_D, RUNTIME, CLI, REACT]) rmSync(join(dir, "dist"), { recursive: true, force: true });
  execFileSync("npm", ["run", "build"], { cwd: REPO, stdio: "inherit" });
  // The build regenerates tracked files (native/index.js, native/index.d.ts): they must match the commit.
  requireClean("after the build");
  for (const r of await packRelease(join(REPO, "releases"))) {
    process.stdout.write(`${r.path}\n  ${r.name}@${r.version}\n  ${r.integrity}\n`);
  }
}

if (import.meta.main) await main();
