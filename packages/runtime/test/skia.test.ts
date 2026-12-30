// The vendored `skia-canvas` binary and CPU
// mode (`gpu: false`: no second Metal device): the exact-pinned JS loads the `.node` the pin names, never
// the npm platform package's; a fetched binary is checked against the SHA-256 before it is kept.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { checkInstalledPackage, ensureBinary, readPin } from "../scripts/fetch-skia-canvas.mjs";
import { measureText, registerFont } from "../src/node/fonts.ts";

const here = dirname(fileURLToPath(import.meta.url));
const runtime = join(here, "..");
const pin = readPin();
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const tmp = mkdtempSync(join(tmpdir(), "ox-skia-"));
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

void test("skia-canvas is an exact-pinned dependency of the pinned version; the installed JS matches the pin", () => {
  const pkg = JSON.parse(readFileSync(join(runtime, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  assert.equal(pkg.dependencies["skia-canvas"], pin.version);
  assert.match(pin.version, /^\d+\.\d+\.\d+$/);
  checkInstalledPackage(pin);
  assert.throws(() => { checkInstalledPackage({ ...pin, version: "0.0.0" }); }, /is installed; the pin is 0\.0\.0/);
  assert.throws(() => { checkInstalledPackage({ ...pin, gzSha256: "0".repeat(64) }); }, /publishes darwin-arm64\.gz/);
});

void test("the built tree's binary has the pinned SHA-256", () => {
  assert.equal(sha256(readFileSync(join(runtime, "native", pin.file))), pin.sha256);
});

void test("ensureBinary keeps a matching file, fetches a missing one, and refuses any other hash", async () => {
  const node = new TextEncoder().encode("a binary");
  const gz = gzipSync(node);
  const fake = { ...pin, url: "https://example.invalid/darwin-arm64.gz", gzSha256: sha256(gz), sha256: sha256(node) };
  const dest = join(tmp, "skia.node");
  const urls: string[] = [];
  const get = (url: string): Promise<Uint8Array> => {
    urls.push(url);
    return Promise.resolve(gz);
  };
  assert.equal(await ensureBinary(fake, dest, { get }), "fetched");
  assert.deepEqual(urls, [fake.url]);
  assert.deepEqual(readFileSync(dest), Buffer.from(node));
  assert.equal(await ensureBinary(fake, dest, { get }), "kept");
  assert.equal(urls.length, 1);
  // A file with another hash is never replaced.
  writeFileSync(dest, "other");
  await assert.rejects(ensureBinary(fake, dest, { get }), /has SHA-256 .*; the pin is/);
  assert.equal(readFileSync(dest, "utf8"), "other");
  // A download or its content with another hash leaves nothing.
  rmSync(dest);
  await assert.rejects(ensureBinary({ ...fake, gzSha256: "0".repeat(64) }, dest, { get }), /the pin is 0{64}/);
  await assert.rejects(ensureBinary({ ...fake, sha256: "0".repeat(64) }, dest, { get }), /unpacks to SHA-256/);
  assert.equal(existsSync(dest), false);
});

const probe = (mode: string): { binary: string; addons: string[]; gpuDrivers: string[] } => {
  const r = spawnSync(process.execPath, [join(here, "fixtures/skia-probe.ts"), mode], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as { binary: string; addons: string[]; gpuDrivers: string[] };
};

void test("the runtime loads the vendored binary, not the npm platform package's", () => {
  const { binary, addons } = probe("cpu");
  assert.equal(binary, join(runtime, "native", pin.file));
  assert.ok(addons.includes(binary), addons.join("\n"));
  assert.deepEqual(addons.filter((p) => p.includes("skia")), [binary]);
});

void test("a stray lib/skia.node in the package is never opened: every binary request goes to the vendored file", () => {
  // A copy of the installed package with an unpinned binary where skia-canvas looks first (lib/skia.node).
  const repoModules = join(runtime, "../../node_modules");
  const copy = join(tmp, "stray/node_modules/skia-canvas");
  cpSync(realpathSync(join(repoModules, "skia-canvas")), copy, { recursive: true });
  const stray = join(copy, "lib/skia.node");
  copyFileSync(join(repoModules, "@skia-canvas/darwin-arm64/skia.node"), stray);
  const r = spawnSync(process.execPath, [join(here, "fixtures/skia-stray.ts"), join(copy, "lib/index.js")],
                      { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const addons = JSON.parse(r.stdout) as string[];
  assert.deepEqual(addons.filter((p) => p.includes("skia")), [join(runtime, "native", pin.file)]);
});

void test("gpu: false: drawing, reading back and encoding make no Metal device (the probe sees one when it is made)", () => {
  assert.deepEqual(probe("cpu").gpuDrivers, []);
  assert.notDeepEqual(probe("gpu").gpuDrivers, []);
});

void test("registerFont and measureText outside a session are usage errors", () => {
  assert.throws(() => registerFont("F", "file:///f.ttf"), { code: "OX_USAGE" });
  assert.throws(() => measureText("x", "10px sans-serif"), { code: "OX_USAGE" });
});
