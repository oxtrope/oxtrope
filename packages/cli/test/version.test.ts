// `oxtrope --version [--json]` reports `EngineVersion`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";

const tmp = mkdtempSync(join(tmpdir(), "ox-version-"));
// The caches of the user go here, not to the real home.
process.env.HOME = tmp;
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const pkg = (rel: string): URL => new URL(rel, import.meta.url);
const bin = pkg("../dist/oxtrope.js");
const readJson = (url: URL): { version: string } =>
  JSON.parse(readFileSync(url, "utf8")) as { version: string };

/** What the build reads: a change here makes the built addon and binaries stale. */
const BUILD_INPUTS = ["crates", "vendor/angle/BUILD.json", ":(glob)packages/*/src/**", ":(glob)packages/**/package.json", "Cargo.toml", "Cargo.lock", "package.json", "package-lock.json", "rust-toolchain.toml"];

/** The ANGLE pin of the build record, which the addon embeds. */
const angleRevision = (JSON.parse(readFileSync(pkg("../../../vendor/angle/BUILD.json"), "utf8")) as { angle: { revision: string } }).angle.revision;

const run = (...args: string[]): string =>
  execFileSync(process.execPath, [bin.pathname, ...args], { encoding: "utf8" });

void test("--version --json prints EngineVersion", () => {
  const v = JSON.parse(run("--version", "--json")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(v).sort(), ["abi_hash", "angle_revision", "commit", "platform", "version"]);

  const cliVersion = readJson(pkg("../package.json")).version;
  assert.equal(v.version, cliVersion);
  assert.equal(readJson(pkg("../../runtime/package.json")).version, cliVersion);

  // The commit the addon was built from: a stale build fails here (rebuild with `npm run build`).
  // Stale = the sources changed since that commit; commits that touch only docs leave the build current.
  const commit = String(v.commit);
  assert.match(commit, /^[0-9a-f]{40}$/);
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" });
  git("merge-base", "--is-ancestor", commit, "HEAD"); // throws when the build is from another branch
  const changed = git("diff", "--name-only", commit, "HEAD", "--", ...BUILD_INPUTS).trim();
  assert.equal(changed, "", `the addon was built at ${commit.slice(0, 7)}; since then:\n${changed}`);
  // The engine ships ANGLE: the revision of the build record, a full commit hash.
  assert.match(angleRevision, /^[0-9a-f]{40}$/);
  assert.equal(v.angle_revision, angleRevision);
  // ABI hash = SHA-256 of the generated index.d.ts.
  const dts = readFileSync(pkg("../../runtime/native/index.d.ts"));
  assert.equal(v.abi_hash, createHash("sha256").update(dts).digest("hex"));
  // Target triple + OS version/build + GPU.
  assert.match(String(v.platform), /^aarch64-apple-darwin; macOS .+\(Build .+\); .+$/);
});

void test("--version prints the version for humans", () => {
  const text = run("--version");
  const cliVersion = readJson(pkg("../package.json")).version;
  assert.match(text, new RegExp(`^oxtrope ${cliVersion.replaceAll(".", "\\.")}\\n`));
  assert.ok(text.includes(`ANGLE: ${angleRevision}\n`), text);
});
