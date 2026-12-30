// Release packaging: `npm pack` tarballs with the version in the name, the platform package's Mach-O files (`.node`,
// `oxtrope-diff`, `oxtrope-replay`, the vendored `skia-canvas` binary, the ANGLE dylibs) signed ad hoc as the last step
// (`codesign --verify --strict`), the packages pinned to each other (`@oxtrope/react` pins the others), a project that
// installs `@oxtrope/react` alone, and a released tarball never rewritten. Needs a built tree (`npm run build`), and the
// network when npm's cache has no copy of a dependency yet.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import ts from "typescript";
import { help } from "../../packages/cli/src/commands.ts";
import { ANGLE_BUILD, checkUnreleased, checkVersions, packRelease, sign, type Released } from "../release/release.mjs";
import { linkedCrates, NOTICES, notices } from "../release/rust-notices.mjs";

const repo = new URL("../../", import.meta.url).pathname;
const readJson = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const version = readJson(join(repo, "packages/runtime/package.json")).version as string;
const skiaPin = readJson(join(repo, "packages/runtime/scripts/skia-canvas.json")) as { file: string; sha256: string };
const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

let tmp = "";
let out = "";
let released: Released[] = [];

const tarball = (name: string): string => {
  const r = released.find((p) => p.name === name);
  assert.ok(r, `${name} released`);
  return r.path;
};
/** Unpacks a tarball into `<dir>/package`. */
const unpack = (file: string, dir: string): string => {
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", file, "-C", dir]);
  return join(dir, "package");
};
const list = (file: string): string[] =>
  execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).trim().split("\n");

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "oxtrope-release-"));
  out = join(tmp, "releases");
  released = await packRelease(out);
});
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

void test("five tarballs with the version in the name, integrity of their bytes", () => {
  assert.deepEqual(released.map((r) => r.name).sort(), [
    "@oxtrope/2d",
    "@oxtrope/cli",
    "@oxtrope/react",
    "@oxtrope/runtime",
    "@oxtrope/runtime-darwin-arm64",
  ]);
  for (const r of released) {
    const expected = `${r.name.slice(1).replace("/", "-")}-${version}.tgz`;
    assert.equal(r.path, join(out, expected));
    assert.equal(r.version, version);
    const sha512 = createHash("sha512").update(readFileSync(r.path)).digest("base64");
    assert.equal(r.integrity, `sha512-${sha512}`);
    // Every package carries the repository's licenses, as they are.
    const pkg = unpack(r.path, join(tmp, `license-${r.name.slice("@oxtrope/".length)}`));
    for (const license of ["LICENSE", "COMPANY-LICENSE.md"])
      assert.equal(readFileSync(join(pkg, license), "utf8"), readFileSync(join(repo, license), "utf8"), `${license} of ${r.name}`);
    assert.equal(readJson(join(pkg, "package.json")).license, "SEE LICENSE IN LICENSE");
  }
});

void test("@oxtrope/react ships the documentation, and what names it finds it there", () => {
  const pkg = unpack(tarball("@oxtrope/react"), join(tmp, "docs"));
  for (const page of ["index.md", "commands.md"]) assert.ok(existsSync(join(pkg, "docs", page)), page);
  // An installed package: node_modules/@oxtrope/react/ is the package.
  const texts = { types: readFileSync(join(pkg, "dist/index.d.ts"), "utf8").slice(0, 400), readme: readFileSync(join(pkg, "README.md"), "utf8"), help: help() };
  for (const [name, text] of Object.entries(texts)) {
    const [, path] = /node_modules\/@oxtrope\/react\/([\w/.-]*\w)/.exec(text) ?? [];
    assert.ok(path !== undefined && existsSync(join(pkg, path)), `${name}: ${String(path)}`);
  }
});

void test("the platform package's .node, oxtrope-diff, oxtrope-replay and ANGLE dylibs are signed ad hoc and pass codesign --verify --strict", () => {
  const files = list(tarball("@oxtrope/runtime-darwin-arm64"));
  const pkg = unpack(tarball("@oxtrope/runtime-darwin-arm64"), join(tmp, "platform"));
  for (const name of ["oxtrope.darwin-arm64.node", "oxtrope-diff", "oxtrope-replay", "libEGL.dylib", "libGLESv2.dylib"]) {
    assert.ok(files.includes(`package/${name}`), files.join("\n"));
    const file = join(pkg, name);
    // Throws on a non-zero exit: an invalid signature is killed at load on arm64.
    execFileSync("codesign", ["--verify", "--strict", "--verbose=2", file], { stdio: "pipe" });
    // `codesign -dv` writes to stderr.
    const details = spawnSync("codesign", ["-dv", file], { encoding: "utf8" }).stderr;
    assert.match(details, /Signature=adhoc/, name);
    // Not the linker's signature: it was replaced as the last step on the binary.
    assert.doesNotMatch(details, /linker-signed/, name);
  }
  // The binaries stay executable through the tarball.
  for (const name of ["oxtrope-diff", "oxtrope-replay"]) assert.equal(statSync(join(pkg, name)).mode & 0o111, 0o111, name);
  const manifest = readJson(join(pkg, "package.json"));
  assert.deepEqual(manifest.os, ["darwin"]);
  assert.deepEqual(manifest.cpu, ["arm64"]);
  // Nothing else ships.
  assert.deepEqual(files.sort(), [
    "package/COMPANY-LICENSE.md", "package/LICENSE", "package/README.md", "package/angle.NOTICES.txt", "package/libEGL.dylib", "package/libGLESv2.dylib", "package/oxtrope-diff",
    "package/oxtrope-replay", "package/oxtrope.NOTICES.txt", "package/oxtrope.darwin-arm64.node", "package/package.json",
    "package/skia-canvas.NOTICES.txt", "package/skia-canvas.darwin-arm64.node",
  ]);
});

void test("the ANGLE dylibs ship from the recorded build with @loader_path install names and their notices", () => {
  const pkg = unpack(tarball("@oxtrope/runtime-darwin-arm64"), join(tmp, "platform-angle"));
  for (const name of ["libEGL.dylib", "libGLESv2.dylib"]) {
    const built = join(repo, "vendor/angle/aarch64-apple-darwin", name);
    assert.equal(sha256(readFileSync(built)), ANGLE_BUILD.artifacts[name]?.sha256, name);
    // Signed by build-angle.sh, and a valid ad-hoc signature is not replaced in the staging copy: the bytes stay the build's.
    assert.equal(sha256(readFileSync(join(pkg, name))), sha256(readFileSync(built)), name);
    assert.equal(execFileSync("otool", ["-D", join(pkg, name)], { encoding: "utf8" }).trim().split("\n").at(-1), `@loader_path/${name}`);
  }
  const notices = readFileSync(join(pkg, "angle.NOTICES.txt"), "utf8");
  assert.equal(notices, readFileSync(join(repo, "packages/runtime/npm/darwin-arm64/angle.NOTICES.txt"), "utf8"));
  assert.ok(notices.includes(ANGLE_BUILD.angle.revision));
});

void test("signing keeps the bytes of a valid ad-hoc signature and replaces the linker's and a broken one", () => {
  const signature = (file: string): string => {
    execFileSync("codesign", ["--verify", "--strict", file], { stdio: "pipe" });
    return spawnSync("codesign", ["-dv", file], { encoding: "utf8" }).stderr;
  };
  const file = join(tmp, "oxtrope-diff-signing");
  copyFileSync(join(repo, "packages/runtime/native/oxtrope-diff"), file);
  assert.match(signature(file), /linker-signed/, "the built file has the linker's signature");
  sign(file);
  assert.match(signature(file), /Signature=adhoc/);
  assert.doesNotMatch(signature(file), /linker-signed/);
  // An identifier `sign` would not write: signing again would change the bytes on any version of codesign.
  execFileSync("codesign", ["--force", "--sign", "-", "-i", "other", file], { stdio: "pipe" });
  const signed = readFileSync(file);
  sign(file);
  assert.ok(readFileSync(file).equals(signed), "a valid ad-hoc signature stays");
  // A changed byte inside the signed pages: the signature is still ad hoc, but not valid.
  const broken = Buffer.from(signed);
  const at = broken.length >> 1;
  broken[at] = (broken[at] ?? 0) ^ 0xff;
  writeFileSync(file, broken);
  assert.throws(() => signature(file));
  sign(file);
  assert.match(signature(file), /Signature=adhoc/);
});

void test("the vendored skia-canvas binary ships signed ad hoc, from the pinned input, with its license notices", () => {
  const pkg = unpack(tarball("@oxtrope/runtime-darwin-arm64"), join(tmp, "platform-skia"));
  const node = join(pkg, skiaPin.file);
  execFileSync("codesign", ["--verify", "--strict", node], { stdio: "pipe" });
  const details = spawnSync("codesign", ["-dv", node], { encoding: "utf8" }).stderr;
  assert.match(details, /Signature=adhoc/);
  assert.doesNotMatch(details, /linker-signed/);
  // The pin covers the input: the built tree's file has it, the signed copy does not.
  assert.equal(sha256(readFileSync(join(repo, "packages/runtime/native", skiaPin.file))), skiaPin.sha256);
  assert.notEqual(sha256(readFileSync(node)), skiaPin.sha256);
  const notices = readFileSync(join(pkg, "skia-canvas.NOTICES.txt"), "utf8");
  assert.equal(notices, readFileSync(join(repo, "packages/runtime/npm/darwin-arm64/skia-canvas.NOTICES.txt"), "utf8"));
  for (const component of ["skia-canvas 4.0.2 (MIT)", "Skia m158.4 (BSD-3-Clause)"]) assert.ok(notices.includes(component), component);
});

void test("the Rust crates' license notices ship in the platform package, current with Cargo.lock", () => {
  const pkg = unpack(tarball("@oxtrope/runtime-darwin-arm64"), join(tmp, "platform-rust"));
  const shipped = readFileSync(join(pkg, "oxtrope.NOTICES.txt"), "utf8");
  assert.equal(shipped, readFileSync(NOTICES, "utf8"));
  // Generated again from Cargo.lock and the crate sources: the checked-in file is current.
  assert.equal(shipped, notices(), "run node scripts/release/rust-notices.mjs");
  // Every linked registry crate is listed; the Unicode-3.0 crates are there with their texts.
  const listed = new Set([...shipped.matchAll(/^ {2}(\S+) (\S+) \(/gm)].map((m) => `${m[1] ?? ""} v${m[2] ?? ""}`));
  const linked = [...linkedCrates("oxtrope-node")].filter((c) => !c.startsWith("oxtrope-"));
  assert.deepEqual([...listed].sort(), linked.sort());
  for (const crate of ["yoke", "zerofrom"]) assert.match(shipped, new RegExp(`^${crate} \\S+ \\(Unicode-3\\.0\\) LICENSE$`, "m"), crate);
  assert.match(shipped, /UNICODE LICENSE V3/);
  // Every crate has a text: its own files, or its upstream text from scripts/release/rust-notices-overrides.json.
  const headers = shipped.split("\n").filter((l) => /^\S+ \S+ \(.*\)( |,)/.test(l));
  for (const crate of listed) {
    const [name, v] = crate.split(" v");
    assert.ok(headers.some((h) => h.startsWith(`${name ?? ""} ${v ?? ""} (`)), `${crate} has no license text`);
  }
  assert.match(shipped, /^ {2}Rust standard library \S+ \(MIT OR Apache-2\.0\)$/m);
  assert.match(shipped, /^Copyright \(c\) The Rust Project Developers/m);
  // oxtrope-diff and oxtrope-replay, the other Rust binaries of the package, link no crate the addon does not.
  for (const crate of ["oxtrope-diff", "oxtrope-engine"]) {
    const other = [...linkedCrates(crate)].filter((c) => !c.startsWith("oxtrope-"));
    assert.deepEqual(other.filter((c) => !listed.has(c)), [], crate);
  }
});

void test("a vendored binary whose SHA-256 is not its pin is refused before signing; nothing is released", async () => {
  const dir = join(tmp, "unpinned");
  const binaries = [
    { built: join(repo, "packages/runtime/native/oxtrope.darwin-arm64.node"), name: "oxtrope.darwin-arm64.node" },
    { built: join(repo, "packages/runtime/native/oxtrope-diff"), name: "oxtrope-diff" },
    { built: join(repo, "packages/runtime/native/oxtrope-replay"), name: "oxtrope-replay" },
    { built: join(repo, "packages/runtime/native", skiaPin.file), name: skiaPin.file, sha256: "0".repeat(64) },
    ...["libEGL.dylib", "libGLESv2.dylib"].map((name) => ({
      built: join(repo, "vendor/angle/aarch64-apple-darwin", name), name, sha256: ANGLE_BUILD.artifacts[name]?.sha256 ?? "",
    })),
  ];
  await assert.rejects(packRelease(dir, { binaries }), /has SHA-256 [0-9a-f]{64}; the pin is 0{64}/);
  assert.equal(existsSync(dir), false);
});

void test("@oxtrope/runtime pins its platform package and @oxtrope/2d; @oxtrope/cli the runtime; @oxtrope/react the React-free packages and the CLI", () => {
  const runtime = list(tarball("@oxtrope/runtime"));
  assert.ok(runtime.includes("package/native/index.js"));
  assert.ok(runtime.includes("package/dist/node/driver.js"));
  // The binary ships only in the platform package; build metadata does not ship.
  assert.deepEqual(runtime.filter((f) => f.endsWith(".node") || f.endsWith(".tsbuildinfo")), []);
  const runtimePkg = readJson(join(unpack(tarball("@oxtrope/runtime"), join(tmp, "runtime")), "package.json"));
  assert.deepEqual(runtimePkg.optionalDependencies, { "@oxtrope/runtime-darwin-arm64": version });
  // `src/` is not shipped: the workspace-only `oxtrope-source` condition must not point at it.
  assert.doesNotMatch(JSON.stringify(runtimePkg.exports), /oxtrope-source/);
  assert.deepEqual(runtimePkg.exports, {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./driver": { types: "./dist/node/driver.d.ts", default: "./dist/node/driver.js" },
    "./frontend": { types: "./dist/node/frontend.d.ts", default: "./dist/node/frontend.js" },
  });

  assert.equal((runtimePkg.dependencies as Record<string, string>)["@oxtrope/2d"], version);
  // The React-free packages: no React in the released manifests, peers included.
  const react = (m: Record<string, unknown>): string[] =>
    ["dependencies", "peerDependencies", "optionalDependencies"].flatMap((f) => Object.keys(m[f] ?? {}))
      .filter((n) => n === "react" || n === "react-reconciler" || n.startsWith("@react-three/"));
  assert.deepEqual(react(runtimePkg), []);

  // @oxtrope/2d: its dist and the Unicode data notice, no source condition.
  const twoD = list(tarball("@oxtrope/2d"));
  assert.ok(twoD.includes("package/dist/index.js") && twoD.includes("package/dist/mount-dom.js"));
  // The React bindings and the react-dom mount are `@oxtrope/react`'s.
  assert.deepEqual(twoD.filter((f) => /\/(dom|reconciler|primitives|host)\.js$/.test(f)), []);
  assert.ok(twoD.includes("package/NOTICES.txt"));
  assert.deepEqual(twoD.filter((f) => f.endsWith(".tsbuildinfo") || f.includes("/src/")), []);
  const twoDPkg = readJson(join(unpack(tarball("@oxtrope/2d"), join(tmp, "2d")), "package.json"));
  assert.deepEqual(twoDPkg.exports, {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./data-url": { types: "./dist/data-url.d.ts", default: "./dist/data-url.js" },
  });
  assert.deepEqual(react(twoDPkg), []);

  // @oxtrope/react: its dist, the root and the react-dom mount, pinned to the React-free packages; React as peers.
  const reactFiles = list(tarball("@oxtrope/react"));
  assert.ok(reactFiles.includes("package/dist/index.js") && reactFiles.includes("package/dist/browser/index.js"), reactFiles.join("\n"));
  assert.deepEqual(reactFiles.filter((f) => f.endsWith(".tsbuildinfo") || f.includes("/src/")), []);
  const reactPkg = readJson(join(unpack(tarball("@oxtrope/react"), join(tmp, "react")), "package.json"));
  assert.deepEqual(reactPkg.exports, {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./browser": { types: "./dist/browser/index.d.ts", default: "./dist/browser/index.js" },
  });
  const reactDeps = reactPkg.dependencies as Record<string, string>;
  assert.equal(reactDeps["@oxtrope/2d"], version);
  assert.equal(reactDeps["@oxtrope/runtime"], version);
  assert.equal(reactDeps["@oxtrope/cli"], version);
  assert.deepEqual(reactPkg.bin, { oxtrope: "./dist/oxtrope.js" });
  assert.deepEqual(Object.keys(reactPkg.peerDependencies as object).sort(), ["@react-three/fiber", "react", "three"]);

  const cli = list(tarball("@oxtrope/cli"));
  assert.ok(cli.includes("package/dist/oxtrope.js"));
  assert.deepEqual(cli.filter((f) => f.endsWith(".tsbuildinfo")), []);
  const cliPkg = readJson(join(unpack(tarball("@oxtrope/cli"), join(tmp, "cli")), "package.json"));
  assert.deepEqual(cliPkg.dependencies, { "@oxtrope/runtime": version });
  assert.deepEqual(cliPkg.exports, { ".": { types: "./dist/oxtrope.d.ts", default: "./dist/oxtrope.js" } });
});

void test("one package has the command, none depends on itself through another, and each declares what it imports", () => {
  const fields = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
  const packages = released.map((r) => {
    const dir = unpack(r.path, join(tmp, `graph-${r.name.slice("@oxtrope/".length)}`));
    const manifest = readJson(join(dir, "package.json"));
    return { name: r.name, dir, manifest, needs: fields.flatMap((f) => Object.keys(manifest[f] ?? {})) };
  });
  // npm links the commands of hoisted dependencies too: two packages with the same one would compete for the name.
  assert.deepEqual(packages.filter((p) => p.manifest.bin !== undefined).map((p) => p.name), ["@oxtrope/react"]);

  // In the order they are packed, each package needs only those before it.
  packages.forEach((p, i) => {
    const later = packages.slice(i).map((q) => q.name);
    // The platform package comes first: the runtime names it as optional.
    assert.deepEqual(p.needs.filter((n) => later.includes(n)), [], p.name);
  });

  for (const { name, dir, needs } of packages.filter((p) => existsSync(join(p.dir, "dist")))) {
    const imported = readdirSync(join(dir, "dist"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".js"))
      .flatMap((f) => ts.preProcessFile(readFileSync(join(dir, "dist", f), "utf8"), true, true).importedFiles.map((i) => i.fileName))
      .filter((s) => !/^(?:\.|node:)/.test(s)).map((s) => s.split("/").slice(0, s.startsWith("@") ? 2 : 1).join("/"));
    assert.deepEqual([...new Set(imported)].filter((n) => !needs.includes(n)), [], name);
  }
});

/** A registry of the released packages alone, for npm's scope `@oxtrope`. */
const registry = createServer((request, response) => {
  // Not into the user's npm cache: every run has a new port, and a repeated one would serve an old build.
  response.setHeader("cache-control", "no-store");
  const path = decodeURIComponent(request.url ?? "");
  const r = released.find(({ name, path: file }) => path === `/${name}` || path === `/${name}/${file.replace(/^.*\//, "")}`);
  if (r === undefined) response.writeHead(404).end("{}");
  else if (path.endsWith(".tgz")) response.end(readFileSync(r.path));
  else {
    const manifest = JSON.parse(execFileSync("tar", ["-xzOf", r.path, "package/package.json"], { encoding: "utf8" })) as object;
    const dist = { tarball: `http://${request.headers.host ?? ""}/${r.name}/${r.path.replace(/^.*\//, "")}`, integrity: r.integrity };
    response.end(JSON.stringify({ name: r.name, "dist-tags": { latest: r.version }, versions: { [r.version]: { ...manifest, dist } } }));
  }
});

// `linked` stands in for pnpm: a package sees only what it declares, and the project only @oxtrope/react.
for (const strategy of ["hoisted", "linked"]) {
  void test(`the README's install command and first render work in an empty project (npm, ${strategy})`, async (t) => {
    const readme = readFileSync(join(repo, "packages/react/README.md"), "utf8");
    const block = (language: string): string => new RegExp(`^\`\`\`${language}\n([\\s\\S]*?)^\`\`\`$`, "m").exec(readme)?.[1] ?? "";
    const [install, scene, render] = [block(""), block("tsx"), block("sh")];
    assert.equal(install, "npm install --save-exact @oxtrope/react\n");

    await new Promise<void>((resolve) => { registry.listen(0, "localhost", resolve); });
    t.after(() => registry.close());
    const project = join(tmp, `empty-${strategy}`);
    mkdirSync(project);
    writeFileSync(join(project, ".npmrc"), [
      `@oxtrope:registry=http://localhost:${String((registry.address() as AddressInfo).port)}`,
      `install-strategy=${strategy}`, "prefer-offline=true", "audit=false", "fund=false", "update-notifier=false",
    ].join("\n"));
    // As a user's shell runs npm: without what the `npm test` around this one set.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name) && name !== "NODE_OPTIONS"));
    const sh = async (command: string, more = {}): Promise<unknown> =>
      promisify(execFile)("sh", ["-c", command], { cwd: project, env: { ...env, ...more }, timeout: 120_000 });

    await sh(install);
    assert.deepEqual(readJson(join(project, "package.json")).dependencies, { "@oxtrope/react": version });
    assert.ok(existsSync(join(project, "node_modules/.bin/oxtrope")));
    // Only the hoisted project sees the packages that came along.
    assert.equal(existsSync(join(project, "node_modules/react")), strategy === "hoisted");

    // A canvas on top of the README's scene: it loads the vendored skia-canvas, which only the runtime declares.
    writeFileSync(join(project, "index.tsx"), `${scene}document.createElement("canvas").getContext("2d");\n`);
    // The caches of the command go to a temporary home, npm's stays the user's.
    await sh(render, { HOME: tmp });
    const frames = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height,nb_frames", "-of", "csv=p=0", join(project, "hello.mp4")], { encoding: "utf8" });
    assert.equal(frames.trim(), "1280,720,120");
  });
}

void test("the unpacked packages run: oxtrope --version loads the addon from the platform package; a React scene renders", () => {
  // A node_modules from the five tarballs; the runtime's and the React frontend's other dependencies link to the
  // workspace's copies.
  const nm = join(tmp, "install/node_modules");
  mkdirSync(join(nm, "@oxtrope"), { recursive: true });
  for (const [name, dir] of [
    ["@oxtrope/2d", "2d"],
    ["@oxtrope/cli", "cli"],
    ["@oxtrope/react", "react"],
    ["@oxtrope/runtime", "runtime"],
    ["@oxtrope/runtime-darwin-arm64", "platform"],
  ] as const) {
    unpack(tarball(name), join(tmp, "install", dir));
    symlinkSync(join(tmp, "install", dir, "package"), join(nm, name));
  }
  const deps = ["runtime", "react"].flatMap((p) => Object.keys(readJson(join(repo, "packages", p, "package.json")).dependencies as object));
  for (const dep of new Set(deps.filter((d) => !d.startsWith("@oxtrope/")))) symlinkSync(join(repo, "node_modules", dep), join(nm, dep));
  assert.equal(existsSync(join(nm, "@oxtrope/runtime/native/oxtrope.darwin-arm64.node")), false);
  assert.equal(existsSync(join(nm, "@oxtrope/runtime/native/oxtrope-diff")), false);
  assert.equal(existsSync(join(nm, "@oxtrope/runtime/native/oxtrope-replay")), false);

  const bin = join(nm, "@oxtrope/react/dist/oxtrope.js");
  // The installed command keeps its caches in a temporary home.
  const env = { ...process.env, HOME: tmp };
  const v = JSON.parse(
    execFileSync(process.execPath, [bin, "--version", "--json"], {
      encoding: "utf8", env,
    }),
  ) as { version: string; angle_revision: unknown };
  assert.equal(v.version, version);
  assert.equal(v.angle_revision, ANGLE_BUILD.angle.revision);

  // `oxtrope diff` runs the platform package's signed oxtrope-diff.
  const png = join(repo, "crates/oxtrope-diff/testdata/ref.png");
  const diff = JSON.parse(
    execFileSync(process.execPath, [bin, "diff", png, png, "--json"], {
      encoding: "utf8", env,
    }),
  ) as { ssim: number };
  assert.equal(diff.ssim, 1);

  // `oxtrope replay` runs the platform package's signed oxtrope-replay: a directory that is no recording is code 2 with
  // its line.
  const empty = join(tmp, "no-recording");
  mkdirSync(empty);
  const replayed = spawnSync(process.execPath, [bin, "replay", empty], { encoding: "utf8", env });
  assert.equal(replayed.status, 2, replayed.stderr);
  assert.match(replayed.stderr, /^oxtrope: 2 recording .*record\.json: no such file: not a --record recording/m);

  // The released runtime loads skia-canvas with the platform package's binary.
  const probe = `import(${JSON.stringify(join(nm, "@oxtrope/runtime/dist/node/canvas.js"))}).then((m) => {
    m.installCanvas();
    document.createElement("canvas").getContext("2d").fillRect(0, 0, 1, 1);
    const so = process.report.getReport().sharedObjects;
    console.log(JSON.stringify(so.filter((p) => p.includes("skia"))));
  })`;
  const loaded = JSON.parse(execFileSync(process.execPath, ["-e", probe], { encoding: "utf8" })) as string[];
  assert.deepEqual(loaded, [realpathSync(join(tmp, "install/platform/package", skiaPin.file))]);

  // A project whose `#engine` re-exports `@oxtrope/react`: the launcher tree's React frontend draws it with the project's
  // `react`, through the released runtime's frame loop.
  const project = join(tmp, "project");
  mkdirSync(join(project, "node_modules/@react-three"), { recursive: true });
  mkdirSync(join(project, "public"));
  for (const peer of ["react", "three", "@react-three/fiber"]) symlinkSync(join(repo, "node_modules", peer), join(project, "node_modules", peer));
  const files: Record<string, string> = {
    "package.json": '{ "type": "module", "imports": { "#engine": { "oxtrope": "./oxtrope.ts", "default": "./oxtrope.ts" } } }',
    "oxtrope.ts": 'export * from "@oxtrope/react";',
    "index.tsx": [
      'import { useLayoutEffect } from "react";',
      'import { Group, Rect, Shot, emit, register, useFrame } from "#engine";',
      "const Probe = () => {",
      "  const frame = useFrame();",
      '  useLayoutEffect(() => { emit("PROBE", { frame }); }, [frame]);',
      '  return <Shot><Group w={4} h={4}><Rect fill="red" /></Group></Shot>;',
      "};",
      'register([{ id: "Probe", component: Probe, width: 4, height: 4, fps: 30, durationInFrames: 2 }]);',
    ].join("\n"),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text);
  const run = execFileSync(process.execPath, [bin, "run", "index.tsx", "Probe", "--gpu=none"], {
    cwd: project, encoding: "utf8", env,
  });
  assert.deepEqual(run.split("\n").filter((l) => l.startsWith("PROBE ")), ['PROBE {"frame":0}', 'PROBE {"frame":1}']);
});

void test("the release check refuses a package off the shared version and a missing or different pin", () => {
  const manifests = (): Record<string, { name: string; version: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }> => ({
    "@oxtrope/runtime-darwin-arm64": { name: "@oxtrope/runtime-darwin-arm64", version: "1.0.0" },
    "@oxtrope/2d": { name: "@oxtrope/2d", version: "1.0.0" },
    "@oxtrope/runtime": {
      name: "@oxtrope/runtime", version: "1.0.0", dependencies: { "@oxtrope/2d": "1.0.0" },
      optionalDependencies: { "@oxtrope/runtime-darwin-arm64": "1.0.0" },
    },
    "@oxtrope/cli": { name: "@oxtrope/cli", version: "1.0.0", dependencies: { "@oxtrope/runtime": "1.0.0" } },
    "@oxtrope/react": {
      name: "@oxtrope/react", version: "1.0.0",
      dependencies: { "@oxtrope/2d": "1.0.0", "@oxtrope/cli": "1.0.0", "@oxtrope/runtime": "1.0.0" },
    },
  });
  assert.equal(checkVersions(manifests()).version, "1.0.0");
  // The workspace passes as it is.
  assert.equal(checkVersions().version, version);
  const broken: [string, (m: ReturnType<typeof manifests>) => void, RegExp][] = [
    ["react off the version", (m) => { m["@oxtrope/react"] = { ...m["@oxtrope/react"], version: "1.0.1" } as never; }, /versions differ/],
    ["react without its runtime pin", (m) => { delete m["@oxtrope/react"]?.dependencies?.["@oxtrope/runtime"]; }, /@oxtrope\/react must pin @oxtrope\/runtime/],
    ["react with a range", (m) => { (m["@oxtrope/react"]?.dependencies ?? {})["@oxtrope/2d"] = "^1.0.0"; }, /@oxtrope\/react must pin @oxtrope\/2d to 1\.0\.0/],
    ["react without the cli", (m) => { delete m["@oxtrope/react"]?.dependencies?.["@oxtrope/cli"]; }, /@oxtrope\/react must pin @oxtrope\/cli/],
    ["a stray @oxtrope range", (m) => { (m["@oxtrope/2d"] ??= { name: "@oxtrope/2d", version: "1.0.0" }).dependencies = { "@oxtrope/x": "2.0.0" }; }, /names @oxtrope\/x at 2\.0\.0/],
  ];
  for (const [what, change, message] of broken) {
    const m = manifests();
    change(m);
    assert.throws(() => checkVersions(m), message, what);
  }
});

void test("a released tarball is never rewritten", async () => {
  const before = released.map((r) => readFileSync(r.path));
  await assert.rejects(packRelease(out), /already released/);
  released.forEach((r, i) => {
    assert.ok(readFileSync(r.path).equals(before[i] ?? Buffer.alloc(0)), r.path);
  });
});

void test("a version any tarball in the release directory already has is refused, whatever its package", async () => {
  // 0.1.7 shipped without an `@oxtrope/2d` tarball: a package new to the release must not reuse a released version.
  const dir = join(tmp, "taken");
  mkdirSync(dir);
  const other = join(dir, `oxtrope-retired-${version}.tgz`);
  copyFileSync(tarball("@oxtrope/cli"), other);
  await assert.rejects(packRelease(dir), /version .* already released/);
  assert.deepEqual(readdirSync(dir), [`oxtrope-retired-${version}.tgz`]);
  // Another version's tarball, one whose version only ends the same, and a missing directory are no conflict.
  rmSync(other);
  for (const name of [`oxtrope-retired-${version}1.tgz`, `oxtrope-retired-1${version}.tgz`, "oxtrope-retired-0.0.0.tgz"]) {
    copyFileSync(tarball("@oxtrope/cli"), join(dir, name));
  }
  assert.doesNotThrow(() => { checkUnreleased(dir, version); });
  assert.doesNotThrow(() => { checkUnreleased(join(tmp, "none"), version); });
});

void test("a failure on the second package leaves the release directory empty", async () => {
  const dir = join(tmp, "failed");
  let calls = 0;
  await assert.rejects(
    packRelease(dir, {
      copyFile: (from, to, mode) => {
        calls += 1;
        if (calls === 2) throw new Error("forced failure");
        copyFileSync(from, to, mode);
      },
    }),
    /forced failure/,
  );
  assert.equal(calls, 2);
  assert.deepEqual(readdirSync(dir), []);
});
