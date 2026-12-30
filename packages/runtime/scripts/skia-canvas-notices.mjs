// Writes the license notices of the vendored `skia-canvas` binary into npm/darwin-arm64/skia-canvas.NOTICES.txt, which
// ships in `@oxtrope/runtime-darwin-arm64` beside the binary. Run again when the pin (skia-canvas.json) changes.
//
//   node scripts/skia-canvas-notices.mjs <skia-canvas checkout at the pinned tag>
//
// What the binary contains: skia-canvas (MIT); the Rust crates it links for aarch64-apple-darwin with the
// `metal` feature its prebuild uses (`cargo tree -e normal,no-proc-macro`: no build scripts, no proc macros),
// each with the license files of its crate; Skia (BSD-3-Clause) at the milestone `skia-bindings` names, and the
// Skia third-party libraries that `skia-bindings` builds in on macOS (textlayout, svg, webp; no FreeType).
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
/* global fetch */
import { readPin } from "./fetch-skia-canvas.mjs";

const RUNTIME = new URL("../", import.meta.url).pathname;
const OUT = join(RUNTIME, "npm/darwin-arm64/skia-canvas.NOTICES.txt");
const TRIPLE = "aarch64-apple-darwin";
const FEATURES = ["--features", "metal"];

/** Skia's third-party libraries built into the binary on macOS: DEPS key → license files at that revision. */
const SKIA_THIRD_PARTY = /** @type {const} */ ([
  ["expat", ["expat/COPYING"]],
  ["harfbuzz", ["COPYING"]],
  ["icu", ["LICENSE"]],
  ["libjpeg-turbo", ["LICENSE.md", "README.ijg"]],
  ["libpng", ["LICENSE"]],
  ["libwebp", ["COPYING", "PATENTS"]],
  ["wuffs", ["LICENSE"]],
  ["zlib", ["LICENSE"]],
]);

/** @param {string} url @returns {Promise<string>} */
async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${String(res.status)}`);
  return res.text();
}

/** A file at a revision of a googlesource repository. @param {string} repo @param {string} rev @param {string} path */
const gitiles = async (repo, rev, path) => Buffer.from(await get(`${repo}/+/${rev}/${path}?format=TEXT`), "base64").toString("utf8");

/** @param {string} cwd @param {string[]} args */
const cargo = (cwd, args) => execFileSync("cargo", args, { cwd, encoding: "utf8", maxBuffer: 1 << 28 });

/** @typedef {{ name: string, version: string, license: string | null, manifest_path: string, metadata: unknown }} CargoPackage */

/** The license files at the top of a crate. @param {string} dir */
const licenseFiles = (dir) => readdirSync(dir)
  .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f) && statSync(join(dir, f)).isFile())
  .sort();

/** @param {string} checkout @returns {Promise<string>} */
async function notices(checkout) {
  const pin = readPin();
  const linked = new Set(cargo(checkout, ["tree", "--locked", "--target", TRIPLE, ...FEATURES, "-e", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}"])
    .split("\n").map((l) => l.replace(/ \(.*$/, "").trim()).filter((l) => l !== ""));
  /** @type {unknown} */
  const metaJson = JSON.parse(cargo(checkout, ["metadata", "--locked", "--format-version", "1", "--filter-platform", TRIPLE, ...FEATURES]));
  const meta = /** @type {{ packages: CargoPackage[] }} */ (metaJson);
  const crates = meta.packages.filter((p) => linked.has(`${p.name} v${p.version}`) && p.name !== "skia-canvas")
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const bindings = crates.find((p) => p.name === "skia-bindings");
  const milestone = /** @type {{ skia?: string } | undefined} */ (bindings?.metadata)?.skia;
  if (milestone === undefined) throw new Error("skia-bindings names no Skia milestone in package.metadata.skia");

  /** One text → the components it covers. @type {Map<string, string[]>} */
  const texts = new Map();
  /** @param {string} component @param {string} text */
  const add = (component, text) => {
    const key = text.replace(/\r\n/g, "\n").trim();
    texts.set(key, [...(texts.get(key) ?? []), component]);
  };

  add(`skia-canvas ${pin.version}`, readFileSync(join(checkout, "LICENSE"), "utf8"));
  const skiaRaw = `https://raw.githubusercontent.com/rust-skia/skia/${milestone}`;
  add(`Skia ${milestone}`, await get(`${skiaRaw}/LICENSE`));
  const deps = await get(`${skiaRaw}/DEPS`);
  for (const [name, files] of SKIA_THIRD_PARTY) {
    const m = new RegExp(`"third_party/externals/${name}"\\s*:\\s*"([^"@]+)@([0-9a-f]+)"`).exec(deps);
    if (m === null || m[1] === undefined || m[2] === undefined) throw new Error(`no ${name} in Skia ${milestone} DEPS`);
    for (const file of files) add(`${name} (Skia third_party, ${m[2].slice(0, 12)}) ${file}`, await gitiles(m[1], m[2], file));
  }
  /** @type {string[]} */
  const unlicensed = [];
  for (const c of crates) {
    const dir = dirname(c.manifest_path);
    const files = licenseFiles(dir);
    if (files.length === 0) unlicensed.push(`${c.name} ${c.version} (${c.license ?? "no license field"})`);
    for (const f of files) add(`${c.name} ${c.version} (${c.license ?? "?"}) ${f}`, readFileSync(join(dir, f), "utf8"));
  }

  const rule = "=".repeat(78);
  const out = [
    `Third-party notices for skia-canvas.darwin-arm64.node: skia-canvas ${pin.version}, the prebuilt darwin-arm64`,
    `binary of its GitHub release (SHA-256 before signing ${pin.sha256}).`,
    "",
    "Components:",
    `  skia-canvas ${pin.version} (MIT)`,
    `  Skia ${milestone} (BSD-3-Clause), with ${SKIA_THIRD_PARTY.map(([n]) => n).join(", ")}`,
    ...crates.map((c) => `  ${c.name} ${c.version} (${c.license ?? "?"})`),
    "",
    ...(unlicensed.length === 0 ? [] : ["Crates without a license file (their license field applies):", ...unlicensed.map((u) => `  ${u}`), ""]),
  ];
  for (const [text, components] of texts) out.push(rule, ...components, rule, "", text, "");
  return out.join("\n");
}

if (import.meta.main) {
  const checkout = process.argv[2];
  if (checkout === undefined) throw new Error("usage: node scripts/skia-canvas-notices.mjs <skia-canvas checkout>");
  writeFileSync(OUT, await notices(checkout));
  process.stdout.write(`${OUT}\n`);
}
