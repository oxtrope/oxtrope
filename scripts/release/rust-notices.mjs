// Writes the license notices of the Rust crates linked into the addon into
// packages/runtime/npm/darwin-arm64/oxtrope.NOTICES.txt, which ships in `@oxtrope/runtime-darwin-arm64` beside
// `oxtrope.darwin-arm64.node`. Generated from `Cargo.lock`: the crates `cargo tree --locked` links into `oxtrope-node`
// for aarch64-apple-darwin (normal dependencies, no build scripts or proc macros, no workspace crates), each with the
// license files at the top of its crate source in the cargo registry or in vendor/ (license, copying, notice, copyright
// and authors files). A crate that ships none takes its upstream text from scripts/release/rust-notices-overrides.json; a crate
// with neither, or an entry no crate needs, fails the run. The Rust standard library, linked into every binary, has its
// own entry there. The release test (scripts/test/release.test.ts) checks that the file is current.
//
//   node scripts/release/rust-notices.mjs           writes the file
//   node scripts/release/rust-notices.mjs --check   exits 1 when the file is not current
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";

const REPO = new URL("../../", import.meta.url).pathname;
export const NOTICES = join(REPO, "packages/runtime/npm/darwin-arm64/oxtrope.NOTICES.txt");
const TRIPLE = "aarch64-apple-darwin";
const ADDON = "oxtrope-node";
const OVERRIDES = join(REPO, "scripts/release/rust-notices-overrides.json");

/** @typedef {{ source: string, text: string }} Override */
/** @typedef {{ crates: Record<string, Override>, "rust-std": Override & { license: string } }} Overrides */

/** Code-unit order (no locale). @param {string} a @param {string} b */
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {string[]} args */
const cargo = (args) => execFileSync("cargo", args, { cwd: REPO, encoding: "utf8", maxBuffer: 1 << 28 });

/** @typedef {{ name: string, version: string, license: string | null, manifest_path: string, source: string | null }} CargoPackage */

/** The crates (`name vX.Y.Z`) linked into a workspace crate for the target. @param {string} crate */
export const linkedCrates = (crate) => new Set(
  cargo(["tree", "--locked", "-p", crate, "--target", TRIPLE, "-e", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}"])
    .split("\n").map((l) => l.replace(/ \(.*$/, "").trim()).filter((l) => l !== ""),
);

/** The license files at the top of a crate. @param {string} dir */
const licenseFiles = (dir) => readdirSync(dir)
  .filter((f) => /^(licen[cs]e|copying|notice|copyright|authors)/i.test(f) && statSync(join(dir, f)).isFile())
  .sort(byCodeUnit);

/** The notices text, from `Cargo.lock` and the crate sources. @returns {string} */
export function notices() {
  const linked = linkedCrates(ADDON);
  /** @type {unknown} */
  const metaJson = JSON.parse(cargo(["metadata", "--locked", "--format-version", "1", "--filter-platform", TRIPLE]));
  const meta = /** @type {{ packages: CargoPackage[] }} */ (metaJson);
  // Workspace crates (no registry source) are Oxtrope's own; a vendored crate (vendor/README.md) is a third-party
  // crate with its own license files.
  const vendored = (/** @type {CargoPackage} */ p) => p.source === null && p.manifest_path.startsWith(join(REPO, "vendor") + "/");
  const crates = meta.packages.filter((p) => (p.source !== null || vendored(p)) && linked.has(`${p.name} v${p.version}`))
    .sort((a, b) => byCodeUnit(a.name, b.name) || byCodeUnit(a.version, b.version));
  /** @type {unknown} */
  const overridesJson = JSON.parse(readFileSync(OVERRIDES, "utf8"));
  const overrides = /** @type {Overrides} */ (overridesJson);
  const toolchain = /^channel\s*=\s*"([^"]+)"/m.exec(readFileSync(join(REPO, "rust-toolchain.toml"), "utf8"))?.[1];
  if (toolchain === undefined) throw new Error("rust-toolchain.toml names no channel");

  /** One text → the components it covers. @type {Map<string, string[]>} */
  const texts = new Map();
  /** @param {string} text @param {string} component */
  const add = (text, component) => {
    const key = text.replace(/\r\n/g, "\n").trim();
    texts.set(key, [...(texts.get(key) ?? []), component]);
  };
  const std = overrides["rust-std"];
  add(std.text, `Rust standard library ${toolchain} (${std.license}), from ${std.source}`);
  /** @type {string[]} */
  const missing = [];
  const used = new Set();
  for (const c of crates) {
    const dir = dirname(c.manifest_path);
    const files = licenseFiles(dir);
    for (const f of files) add(readFileSync(join(dir, f), "utf8"), `${c.name} ${c.version} (${c.license ?? "?"}) ${f}`);
    const override = overrides.crates[c.name];
    if (files.length > 0 || override === undefined) {
      if (files.length === 0) missing.push(`${c.name} ${c.version}`);
      continue;
    }
    used.add(c.name);
    add(override.text, `${c.name} ${c.version} (${c.license ?? "?"}), upstream text from ${override.source}`);
  }
  if (missing.length > 0) throw new Error(`no license file and no entry in ${OVERRIDES}: ${missing.join(", ")}`);
  const stale = Object.keys(overrides.crates).filter((name) => !used.has(name));
  if (stale.length > 0) throw new Error(`entries in ${OVERRIDES} no linked crate without a license file needs: ${stale.join(", ")}`);

  const rule = "=".repeat(78);
  const out = [
    "Third-party notices for oxtrope.darwin-arm64.node: the Rust crates linked into it for aarch64-apple-darwin,",
    "from Cargo.lock (written by scripts/release/rust-notices.mjs).",
    "",
    "Components:",
    `  Rust standard library ${toolchain} (${std.license})`,
    ...crates.map((c) => `  ${c.name} ${c.version} (${c.license ?? "?"})`),
    "",
  ];
  for (const [text, components] of texts) out.push(rule, ...components, rule, "", text, "");
  return out.join("\n");
}

if (import.meta.main) {
  const text = notices();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(NOTICES, "utf8");
    } catch {
      // A missing file is not current.
    }
    if (current !== text) {
      process.stderr.write(`${NOTICES} is not current: run node scripts/release/rust-notices.mjs\n`);
      process.exit(1);
    }
  } else {
    writeFileSync(NOTICES, text);
    process.stdout.write(`${NOTICES}\n`);
  }
}
