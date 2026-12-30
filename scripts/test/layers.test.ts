// The React-free packages (`@oxtrope/2d`, `@oxtrope/runtime`; `@oxtrope/motion` once it exists) list no `react`,
// `react-reconciler` or `@react-three/*` dependency or peer and import none of them, transitively included:
// - the manifests: no such name in any dependency field (dev included: their tests run without React too);
// - the installed dependency tree: no package they depend on, at any depth (dependencies, peers, optional ones), is one
//   of them;
// - the sources: every module specifier their sources name (static, type-only, re-export, `import()` with a string,
//   `require`, `import x = require`, `typeof import()`, triple-slash references) is a relative path, a Node module or a
//   package the manifest declares (so the tree above covers it), and never one of them.
// `@oxtrope/2d` imports nothing but its own sources (pure TS).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

const repo = new URL("../../", import.meta.url).pathname;

/** The React-free packages that exist. */
const L1 = ["packages/2d", "packages/runtime", "packages/motion"].filter((dir) => existsSync(join(repo, dir, "package.json")));

/** The packages they may not depend on or import: React, its reconciler, React Three Fiber and its family. */
const reactPackage = (name: string): boolean =>
  name === "react" || name === "react-reconciler" || name.startsWith("@react-three/");

interface Manifest {
  readonly name: string;
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}
const manifestAt = (dir: string): Manifest => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;

/** The names a package needs installed with it: dependencies, peers and optional ones. */
const needs = (m: Manifest): string[] =>
  [...Object.keys(m.dependencies ?? {}), ...Object.keys(m.peerDependencies ?? {}), ...Object.keys(m.optionalDependencies ?? {})];

/** The installed directory of `name` as Node finds it from `from` (`node_modules` up the tree), or `null`. */
function installed(name: string, from: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

/** Every path from `dir`'s package through its installed dependency tree to a React package, as `a > b > react`. */
function reactPaths(dir: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (pkgDir: string, chain: readonly string[]): void => {
    const m = manifestAt(pkgDir);
    for (const name of needs(m)) {
      const path = [...chain, name];
      if (reactPackage(name)) {
        found.push(path.join(" > "));
        continue;
      }
      // An optional dependency for another platform, or a peer the project does not install: nothing below it here.
      const child = installed(name, pkgDir);
      if (child === null || seen.has(child)) continue;
      seen.add(child);
      visit(child, path);
    }
  };
  visit(dir, [manifestAt(dir).name]);
  return found;
}

/** The package name of a bare specifier: `@scope/name` or `name`, without a subpath. */
const packageName = (spec: string): string => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

/**
 * Why the module specifier `spec`, named in `file` of the React-free package `m` at `dir`, breaks the layer rule;
 * `null` when it is allowed. `ownOnly`: the package imports nothing but its own sources (`@oxtrope/2d`).
 */
function violation(spec: string, file: string, dir: string, m: Manifest, ownOnly: boolean): string | null {
  if (spec.startsWith("./") || spec.startsWith("../")) {
    if (!ownOnly) return null;
    return resolve(file, "..", spec).startsWith(join(dir, "src") + "/") ? null : "leaves the package's sources";
  }
  if (spec.startsWith("node:")) return ownOnly ? "a Node module" : null;
  const name = packageName(spec);
  if (reactPackage(name)) return "a React package (this package imports no React)";
  if (ownOnly) return "a package";
  return needs(m).includes(name) ? null : "a package the manifest does not declare";
}

/** The module specifiers a source names (static and string-literal dynamic forms, triple-slash references). */
function specifiers(file: string, text: string): string[] {
  const info = ts.preProcessFile(text, true, true);
  const out = [...info.importedFiles, ...info.typeReferenceDirectives].map((f) => f.fileName);
  for (const f of info.referencedFiles) out.push(/^(?:\.|\/)/.test(f.fileName) ? f.fileName : `./${f.fileName}`);
  // `typeof import("x")` and `import("x")` in a type position: `preProcessFile` sees these too, but not in every form.
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
      out.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...new Set(out)];
}

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const sources = (dir: string): string[] =>
  readdirSync(join(dir, "src"), { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && SOURCE.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .sort();

void test("the React-free packages are 2d and runtime (motion joins if it is built)", () => {
  assert.deepEqual(L1.filter((d) => d !== "packages/motion"), ["packages/2d", "packages/runtime"]);
});

void test("no React-free package's manifest lists react, react-reconciler or @react-three/* in any dependency field", () => {
  for (const dir of L1) {
    const m = manifestAt(join(repo, dir));
    const fields = [m.dependencies, m.peerDependencies, m.optionalDependencies, m.devDependencies];
    assert.deepEqual(fields.flatMap((f) => Object.keys(f ?? {})).filter(reactPackage), [], dir);
  }
});

void test("no package in a React-free package's installed dependency tree is react, react-reconciler or @react-three/*", () => {
  for (const dir of L1) assert.deepEqual(reactPaths(join(repo, dir)), [], dir);
});

void test("the React-free packages' sources import no React package; @oxtrope/2d only its own sources, runtime only declared packages", () => {
  for (const dir of L1) {
    const abs = join(repo, dir);
    const m = manifestAt(abs);
    const ownOnly = m.name === "@oxtrope/2d";
    const files = sources(abs);
    assert.ok(files.length > 5, dir);
    const bad: string[] = [];
    for (const file of files)
      for (const spec of specifiers(file, readFileSync(file, "utf8"))) {
        const why = violation(spec, file, abs, m, ownOnly);
        if (why !== null) bad.push(`${file.slice(repo.length)}: "${spec}" is ${why}`);
      }
    assert.deepEqual(bad, [], dir);
  }
});

void test("every import form of a React package fails the check; the allowed forms pass", () => {
  const dir = join(repo, "packages/runtime");
  const m = manifestAt(dir);
  const file = join(dir, "src/node/injected.ts");
  const check = (text: string, ownOnly = false): string[] =>
    specifiers(file, text).flatMap((s) => violation(s, file, dir, m, ownOnly) ?? []);
  const forbidden = [
    `import { createElement } from "react";`,
    `import type { ReactNode } from "react";`,
    `import { jsx } from "react/jsx-runtime";`,
    `export { useState } from "react";`,
    `export type * from "react";`,
    `import "react";`,
    `const r = await import("react");`,
    `const r = require("react-reconciler");`,
    `import Reconciler = require("react-reconciler");`,
    `type F = typeof import("@react-three/fiber");`,
    `let r: import("@react-three/drei").X;`,
    `/// <reference types="react" />`,
    `import { x } from "left-pad";`,
  ];
  for (const text of forbidden) assert.equal(check(text).length, 1, text);
  const allowed = [
    `import { readFile } from "node:fs/promises";`,
    `import { layout } from "@oxtrope/2d";`,
    `import type { Object3D } from "three";`,
    `import { x } from "./y.ts";`,
    `// import { createElement } from "react"; in a comment`,
    `const s = "import x from 'react'";`,
  ];
  for (const text of allowed) assert.deepEqual(check(text), [], text);
  // @oxtrope/2d: its own sources only.
  const twoD = join(repo, "packages/2d");
  const own = (text: string): string[] =>
    specifiers(join(twoD, "src/x.ts"), text).flatMap((s) => violation(s, join(twoD, "src/x.ts"), twoD, manifestAt(twoD), true) ?? []);
  assert.deepEqual(own(`import { x } from "./model.ts";`), []);
  for (const text of [`import { x } from "node:fs";`, `import { x } from "three";`, `import { x } from "../../runtime/src/index.ts";`])
    assert.equal(own(text).length, 1, text);
});

void test("a React package anywhere in the installed tree is found, with its path", () => {
  // @oxtrope/react depends on React: the walk that finds nothing under the React-free packages finds it there.
  const paths = reactPaths(join(repo, "packages/react"));
  assert.ok(paths.includes("@oxtrope/react > react-reconciler"), paths.join("\n"));
  assert.ok(paths.includes("@oxtrope/react > its-fine > react"), paths.join("\n"));
});
