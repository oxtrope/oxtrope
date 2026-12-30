// Builds the addon with napi-rs into native/ (`.node`, `index.js`, `index.d.ts`), and the `oxtrope-diff` and
// `oxtrope-replay` binaries into native/ beside it, where `diffBinary()` and `replayBinary()` find them in a build. The
// ANGLE dylibs of scripts/webgl/build-angle.sh are copied beside the addon too: it loads them from its own directory, as in
// the platform package. The addon embeds the SHA-256 of native/index.d.ts as its ABI hash, but napi-rs writes
// index.d.ts after compiling. A second pass rebuilds the crate so it embeds the hash of the file the first pass wrote.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";

const REPO = new URL("../../../", import.meta.url).pathname;
const NATIVE = new URL("../native/", import.meta.url).pathname;

// Panic messages name the source files of crates, which are in the home directory of whoever builds.
const cargo = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
process.env.RUSTFLAGS = `${process.env.RUSTFLAGS ?? ""} --remap-path-prefix=${cargo}=/cargo`.trim();

const args = [
  "build", "--platform", "--release",
  "--manifest-path", "../../crates/oxtrope-node/Cargo.toml",
  "--output-dir", "native", "--esm", "--js", "index.js", "--dts", "index.d.ts",
  "--no-const-enum", // string enums as type-only unions: `mode: "NoGpu"` (erasableSyntaxOnly)
  "--", "--locked",
];
for (let pass = 0; pass < 2; pass++) {
  execFileSync("napi", args, { stdio: "inherit" });
}

/** @type {readonly { crate: string, bin: string }[]} */
const BINARIES = [{ crate: "oxtrope-diff", bin: "oxtrope-diff" }, { crate: "oxtrope-engine", bin: "oxtrope-replay" }];
for (const { crate, bin } of BINARIES) {
  execFileSync("cargo", ["build", "--release", "--locked", "-p", crate, "--bin", bin], { cwd: REPO, stdio: "inherit" });
  // A new file renamed over the old one, never a write in place: macOS kills a signed Mach-O whose pages changed
  // under the kernel's cached signature.
  const dest = join(NATIVE, bin);
  copyFileSync(join(REPO, "target/release", bin), `${dest}.tmp`);
  renameSync(`${dest}.tmp`, dest);
}

// ANGLE: the dylibs as built (their SHA-256 is the record's; the addon checks it at load).
const ANGLE_BUILT = join(REPO, "vendor/angle/aarch64-apple-darwin");
for (const name of ["libEGL.dylib", "libGLESv2.dylib"]) {
  const built = join(ANGLE_BUILT, name);
  if (!existsSync(built)) {
    process.stderr.write(`build-native: ${built} is not built (scripts/webgl/build-angle.sh); gl() will fail with code 3\n`);
    continue;
  }
  copyFileSync(built, join(NATIVE, `${name}.tmp`));
  renameSync(join(NATIVE, `${name}.tmp`), join(NATIVE, name));
}
