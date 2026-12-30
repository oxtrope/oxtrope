// Crate dependency direction: every workspace-internal edge in `cargo metadata` (normal, dev and build dependencies
// alike) must be one `ALLOWED` lists.
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";

const repo = new URL("../../", import.meta.url).pathname;

/**
 * Allowed workspace-internal dependencies: node → engine → {gpu, compositor, encode, assets} → core; leaf crates do not
 * depend on each other. engine joins the leaf crates and uses core types; node uses only engine, gpu, assets and core.
 * oxtrope-diff uses core only, and nothing depends on it.
 */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  "oxtrope-core": [],
  "oxtrope-gpu": ["oxtrope-core"],
  "oxtrope-compositor": ["oxtrope-core"],
  "oxtrope-encode": ["oxtrope-core"],
  "oxtrope-assets": ["oxtrope-core"],
  "oxtrope-diff": ["oxtrope-core"],
  "oxtrope-engine": [
    "oxtrope-gpu",
    "oxtrope-compositor",
    "oxtrope-encode",
    "oxtrope-assets",
    "oxtrope-core",
  ],
  "oxtrope-node": [
    "oxtrope-engine",
    "oxtrope-gpu",
    "oxtrope-assets",
    "oxtrope-core",
  ],
};

interface Metadata {
  packages: { name: string; id: string; dependencies: { name: string; kind: string | null }[] }[];
  workspace_members: string[];
}

/** Returns one message per workspace crate or workspace-internal edge the layout does not allow. */
function forbiddenEdges(meta: Metadata): string[] {
  const members = new Set(meta.workspace_members);
  const workspace = meta.packages.filter((p) => members.has(p.id));
  const names = new Set(workspace.map((p) => p.name));
  const errors: string[] = [];
  for (const p of workspace) {
    const allowed = ALLOWED[p.name];
    if (allowed === undefined) {
      errors.push(`${p.name}: a workspace crate not in the layout`);
      continue;
    }
    for (const d of p.dependencies) {
      if (!names.has(d.name)) continue;
      if (!allowed.includes(d.name)) errors.push(`${p.name} → ${d.name} (${d.kind ?? "normal"}): not allowed`);
    }
  }
  return errors;
}

const metadata = (): Metadata =>
  JSON.parse(
    execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps", "--locked"], {
      cwd: repo,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }),
  ) as Metadata;

/** A copy of `meta` with one extra dependency of `from` on `to`. */
const withEdge = (meta: Metadata, from: string, to: string, kind: string | null = null): Metadata => ({
  ...meta,
  packages: meta.packages.map((p) =>
    p.name === from ? { ...p, dependencies: [...p.dependencies, { name: to, kind }] } : p,
  ),
});

void test("the workspace's crate dependencies follow the layout", () => {
  assert.deepEqual(forbiddenEdges(metadata()), []);
});

void test("an upward, leaf-to-leaf or diff edge fails, in every dependency kind", () => {
  const meta = metadata();
  // [from, to, kind, allowed]; the allowed ones are control cases.
  const cases: [string, string, string | null, boolean][] = [
    ["oxtrope-core", "oxtrope-assets", null, false],
    ["oxtrope-assets", "oxtrope-engine", null, false],
    ["oxtrope-engine", "oxtrope-node", null, false],
    ["oxtrope-assets", "oxtrope-core", null, true],
    ["oxtrope-core", "oxtrope-engine", "dev", false],
    ["oxtrope-assets", "oxtrope-diff", "build", false],
    ["oxtrope-diff", "oxtrope-assets", null, false],
    ["oxtrope-engine", "oxtrope-diff", null, false],
    ["oxtrope-node", "oxtrope-diff", "dev", false],
    // oxtrope-compositor: a leaf crate, → core only; only engine joins it.
    ["oxtrope-compositor", "oxtrope-core", null, true],
    ["oxtrope-engine", "oxtrope-compositor", null, true],
    ["oxtrope-compositor", "oxtrope-assets", null, false],
    ["oxtrope-compositor", "oxtrope-assets", "dev", false],
    ["oxtrope-compositor", "oxtrope-engine", null, false],
    ["oxtrope-compositor", "oxtrope-diff", "build", false],
    ["oxtrope-assets", "oxtrope-compositor", null, false],
    ["oxtrope-core", "oxtrope-compositor", null, false],
    ["oxtrope-node", "oxtrope-compositor", null, false],
    // oxtrope-encode: a leaf crate, → core only; only engine joins it.
    ["oxtrope-encode", "oxtrope-core", null, true],
    ["oxtrope-encode", "oxtrope-core", "dev", true],
    ["oxtrope-engine", "oxtrope-encode", null, true],
    ["oxtrope-encode", "oxtrope-compositor", null, false],
    ["oxtrope-encode", "oxtrope-assets", "dev", false],
    ["oxtrope-encode", "oxtrope-engine", null, false],
    ["oxtrope-encode", "oxtrope-diff", "build", false],
    ["oxtrope-compositor", "oxtrope-encode", null, false],
    ["oxtrope-assets", "oxtrope-encode", "dev", false],
    ["oxtrope-core", "oxtrope-encode", null, false],
    ["oxtrope-node", "oxtrope-encode", null, false],
    ["oxtrope-diff", "oxtrope-encode", null, false],
  ];
  for (const [from, to, kind, allowed] of cases) {
    const errors = forbiddenEdges(withEdge(meta, from, to, kind));
    const what = `${from} → ${to} (${kind ?? "normal"})`;
    if (allowed) assert.deepEqual(errors, [], what);
    else assert.equal(errors.length, 1, `${what}: ${JSON.stringify(errors)}`);
  }
});

void test("a workspace crate the layout does not name fails", () => {
  const meta = metadata();
  const extra = { name: "oxtrope-extra", id: "extra-id", dependencies: [] };
  const errors = forbiddenEdges({
    packages: [...meta.packages, extra],
    workspace_members: [...meta.workspace_members, extra.id],
  });
  assert.equal(errors.length, 1, JSON.stringify(errors));
});
