// The ANGLE build: the installed dylibs are the ones the build record vendor/angle/BUILD.json names, with
// `@loader_path` install names, signed ad hoc as the last step, and the binaries stay out of git. The full rebuild
// check is `scripts/webgl/build-angle.sh --verify` (a clean ANGLE build, minutes); this test checks the installed state
// against the record. Needs `scripts/webgl/build-angle.sh` to have run.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

const repo = new URL("../../", import.meta.url).pathname;
const dest = join(repo, "vendor/angle/aarch64-apple-darwin");
const notices = join(repo, "packages/runtime/npm/darwin-arm64/angle.NOTICES.txt");
interface Artifact { sha256: string; sha256_unsigned: string; exports_sha256: string; exports: number; bytes: number }
interface Record {
  angle: { revision: string };
  depot_tools: { commit: string };
  patches?: { file: string; sha256: string; task: string }[];
  working_path: string;
  xcode: { version: string; build: string; sdk_version: string; sdk_build: string };
  deps: { deps_sha256: string; revinfo_sha256: string; depot_tools: string; clang: string; gn: string; ninja: string };
  gn_args: string[];
  artifacts: { [lib: string]: Artifact };
  notices_sha256: string;
}
const record = JSON.parse(readFileSync(join(repo, "vendor/angle/BUILD.json"), "utf8")) as Record;
const LIBS = ["libEGL.dylib", "libGLESv2.dylib"] as const;
const sha256 = (b: Uint8Array | string): string => createHash("sha256").update(b).digest("hex");
const run = (cmd: string, ...args: string[]): string => execFileSync(cmd, args, { encoding: "utf8" });

void test("the record pins the ANGLE revision, depot_tools, Xcode/SDK, DEPS and the GN mac profile", () => {
  assert.match(record.angle.revision, /^[0-9a-f]{40}$/);
  assert.match(record.depot_tools.commit, /^[0-9a-f]{40}$/);
  assert.match(record.deps.depot_tools, /^[0-9a-f]{40}$/);
  assert.match(record.deps.deps_sha256, /^[0-9a-f]{64}$/);
  assert.match(record.deps.revinfo_sha256, /^[0-9a-f]{64}$/);
  for (const tool of ["clang", "gn", "ninja"] as const) assert.notEqual(record.deps[tool].trim(), "", tool);
  assert.equal(record.working_path, "~/.cache/bareframe-angle");
  for (const v of Object.values(record.xcode)) assert.notEqual(v, "");
  // The macOS profile, then the reproducibility and build-tool arguments of the script.
  for (const arg of ['target_os = "mac"', 'target_cpu = "arm64"', 'mac_deployment_target = "14.0"', "is_debug = false",
    "is_component_build = false", "angle_enable_metal = true", "angle_enable_gl = false", "angle_enable_vulkan = false",
    "angle_enable_null = false", "angle_enable_d3d11 = false", "angle_enable_wgpu = false", "angle_enable_swiftshader = false",
    "angle_build_tests = false", "symbol_level = 0"]) {
    assert.ok(record.gn_args.includes(arg), arg);
  }
  assert.deepEqual(Object.keys(record.artifacts).sort(), [...LIBS]);
});

void test("both dylibs are the recorded files: @loader_path install names, system dependencies only, macOS 14.0", () => {
  for (const lib of LIBS) {
    const file = join(dest, lib);
    const a = record.artifacts[lib];
    assert.ok(a, lib);
    const bytes = readFileSync(file);
    assert.equal(sha256(bytes), a.sha256, `${lib}: not the recorded build (run scripts/webgl/build-angle.sh)`);
    assert.equal(bytes.length, a.bytes);
    assert.equal(run("otool", "-D", file).trim().split("\n").at(-1), `@loader_path/${lib}`);
    const deps = run("otool", "-L", file).trim().split("\n").slice(2).map((l) => l.trim().split(" ")[0] ?? "");
    for (const dep of deps) assert.match(dep, /^(\/System\/Library\/|\/usr\/lib\/|@loader_path\/lib(EGL|GLESv2)\.dylib$)/, `${lib} → ${dep}`);
    assert.match(run("otool", "-l", file), /minos 14\.0\n/);
    const exported = run("nm", "-gUj", file).trim().split("\n").sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    assert.equal(exported.length, a.exports);
    assert.equal(sha256(exported.join("\n") + "\n"), a.exports_sha256);
  }
  // The entry points the binding loads: EGL from libEGL, GLES from libGLESv2.
  assert.ok(run("nm", "-gUj", join(dest, "libEGL.dylib")).includes("_eglGetPlatformDisplay\n"));
  assert.ok(run("nm", "-gUj", join(dest, "libGLESv2.dylib")).includes("_glDrawArrays\n"));
});

void test("both dylibs are signed ad hoc as the last step and pass codesign --verify --strict", () => {
  const tmp = mkdtempSync(join(tmpdir(), "oxtrope-angle-"));
  try {
    for (const lib of LIBS) {
      const file = join(dest, lib);
      execFileSync("codesign", ["--verify", "--strict", "--verbose=2", file], { stdio: "pipe" });
      const details = spawnSync("codesign", ["-dv", file], { encoding: "utf8" }).stderr;
      assert.match(details, /Signature=adhoc/, lib);
      assert.doesNotMatch(details, /linker-signed/, lib);
      // The SHA-256 with the signature removed: the installed dylib against the record.
      const copy = join(tmp, lib);
      copyFileSync(file, copy);
      execFileSync("codesign", ["--remove-signature", copy]);
      assert.equal(sha256(readFileSync(copy)), record.artifacts[lib]?.sha256_unsigned, lib);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

void test("the ANGLE notices are the recorded ones and name the revision and the linked components", () => {
  const text = readFileSync(notices, "utf8");
  assert.equal(sha256(text), record.notices_sha256);
  assert.ok(text.includes(`at ${record.angle.revision} by scripts/webgl/build-angle.sh`));
  for (const component of ["ANGLE", "Abseil", "libc++", "zlib"]) assert.match(text, new RegExp(`^ {2}${component.replace("+", "\\+")}\\b`, "m"), component);
});

void test("the Oxtrope patches to ANGLE are the files the record lists, by SHA-256, each a git diff with its note", () => {
  for (const p of record.patches ?? []) {
    assert.match(p.file, /^patches\/\d{4}-[a-z0-9-]+\.patch$/);
    const text = readFileSync(join(repo, "vendor/angle", p.file));
    assert.equal(sha256(text), p.sha256, `${p.file}: not the recorded patch`);
    const [note, diff] = text.toString("utf8").split(/^(?=diff --git )/m);
    assert.ok(note?.startsWith(`Oxtrope patch to ANGLE ${record.angle.revision}`), `${p.file}: the note names the pin`);
    assert.ok(diff?.startsWith("diff --git a/"), p.file);
    assert.notEqual(p.task.trim(), "");
  }
});

void test("the binaries never enter git: the dylibs are ignored; the record and the patches are the only files kept", () => {
  for (const lib of LIBS) {
    assert.ok(statSync(join(dest, lib)).isFile());
    assert.equal(spawnSync("git", ["-C", repo, "check-ignore", "-q", join(dest, lib)]).status, 0, lib);
  }
  assert.equal(spawnSync("git", ["-C", repo, "check-ignore", "-q", join(repo, "vendor/angle/BUILD.json")]).status, 1);
  const kept = ["vendor/angle/BUILD.json", ...(record.patches ?? []).map((p) => `vendor/angle/${p.file}`)].sort();
  assert.deepEqual(run("git", "-C", repo, "ls-files", "--cached", "--others", "--exclude-standard", "vendor/angle").trim().split("\n").sort(), kept);
});
