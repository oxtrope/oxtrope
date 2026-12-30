// Runtime import direction (`packages/runtime`): `core/` is the scene API without DOM and the addon; `node/` and
// `browser/` import `core/`, never the other way. Every module specifier a `core/` source names (static, type-only,
// re-export, dynamic `import()`, `require`, `import x = require`, `typeof import()`, triple-slash references) must stay
// inside `core/`: no package at all (core/ is React-free). `packages/runtime/tsconfig.core.json` (run by
// `npm run lint`) keeps DOM and Node globals out: its programme must compile today and reject an injected use.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";

const runtime = new URL("../../packages/runtime/", import.meta.url).pathname;
const core = new URL("../../packages/runtime/src/core/", import.meta.url).pathname;

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Every source file under `dir`, recursively, as absolute paths. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && SOURCE.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .sort();
}

/** The package name of a bare specifier: `@scope/name` or `name`, without a subpath. */
const packageName = (spec: string): string => spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");

/** Why `spec`, named in `file`, breaks the direction; `null` when it is allowed. */
function violation(file: string, spec: string): string | null {
  if (spec.startsWith("./") || spec.startsWith("../")) {
    const target = resolve(file, "..", spec);
    return target === core.slice(0, -1) || target.startsWith(core) ? null : "leaves core/";
  }
  if (spec.startsWith("node:")) return "a Node module";
  if (spec.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(spec)) return "an absolute path or URL";
  return `a package (${packageName(spec)})`;
}

/**
 * Every `import(…)` or `require(…)` call in `text` whose first argument is not a plain string literal (a variable,
 * a template literal, a concatenation): `preProcessFile` does not see these, so they are rejected outright.
 */
function computedLoads(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      const arg = node.arguments[0];
      if ((isImport || isRequire) && (arg === undefined || !ts.isStringLiteral(arg))) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        found.push(`${isImport ? "import()" : "require()"} at line ${String(line)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** One message per forbidden specifier in `text`, the contents of `file` (an absolute path under `core/`). */
function forbiddenImports(file: string, text: string): string[] {
  const info = ts.preProcessFile(text, true, true);
  const name = relative(core, file).split(sep).join("/");
  const errors: string[] = [];
  const check = (spec: string, kind: string): void => {
    const why = violation(file, spec);
    if (why !== null) errors.push(`core/${name}: ${kind} "${spec}" is ${why}`);
  };
  for (const f of info.importedFiles) check(f.fileName, "import");
  // A bare reference path is relative to the file; an absolute path or URL goes to `violation` as it is.
  for (const f of info.referencedFiles)
    check(/^(?:\.|\/|[a-z][a-z0-9+.-]*:)/i.test(f.fileName) ? f.fileName : `./${f.fileName}`, "reference path");
  for (const f of info.typeReferenceDirectives) check(f.fileName, "reference types");
  for (const f of info.libReferenceDirectives) errors.push(`core/${name}: reference lib "${f.fileName}" widens core's lib`);
  for (const call of computedLoads(file, text))
    errors.push(`core/${name}: ${call} has no string literal specifier, so its target cannot be checked`);
  return errors;
}

void test("core/ imports only its own files", () => {
  const files = sources(core);
  assert.ok(files.length > 0, `no sources under ${core}`);
  assert.deepEqual(
    files.flatMap((f) => forbiddenImports(f, readFileSync(f, "utf8"))),
    [],
  );
});

void test("every forbidden import form fails, the allowed ones pass", () => {
  const file = join(core, "injected.ts");
  const nested = join(core, "sub", "injected.ts");
  const forbidden: string[] = [
    `import { runtime } from "../node/runtime.ts";`,
    `import type { Stage } from "../node/stage.ts";`,
    `export { x } from "../browser/index.ts";`,
    `export type * from "../browser/index.ts";`,
    `import "../index.ts";`,
    `import { readFile } from "node:fs/promises";`,
    `import type { Buffer } from "node:buffer";`,
    `const m = await import("node:path");`,
    `const addon = require("@oxtrope/runtime-darwin-arm64");`,
    `import addon = require("../../oxtrope.node");`,
    `type Fs = typeof import("fs");`,
    `let r: import("react-dom").Root;`,
    `import { createRoot } from "react-dom/client";`,
    `import { x } from "@oxtrope/runtime";`,
    `import { createElement, type ReactNode } from "react";`,
    `import type { ReactNode } from "react";`,
    `import { jsx } from "react/jsx-runtime";`,
    `/// <reference types="react" />`,
    `import { x } from "/abs/path.ts";`,
    `import { x } from "file:///abs/path.ts";`,
    `/// <reference types="node" />`,
    `/// <reference path="../node/globals.ts" />`,
    `/// <reference lib="dom" />`,
    `/// <reference path="/abs/x.d.ts" />`,
    "const name = 'node:fs'; const m = await import(name);",
    "const m = await import(`node:${'fs'}`);",
    "const m = await import(`./register.ts`);",
    "const m = require(['node', 'fs'].join(':'));",
  ];
  for (const src of forbidden) assert.equal(forbiddenImports(file, src).length, 1, src);
  assert.equal(forbiddenImports(nested, `import { x } from "../../node/runtime.ts";`).length, 1);
  assert.equal(forbiddenImports(join(core, "x.ts"), `import { x } from "../core-extra/y.ts";`).length, 1);

  const allowed: string[] = [
    `import { usageError } from "./errors.ts";`,
    `import type { VideoConfig } from "./register.ts";`,
    `export * from "./shot.ts";`,
    `const t = await import("./register.ts");`,
    `/// <reference path="register.ts" />`,
    `// import { x } from "node:fs"; in a comment`,
    `const s = "import x from 'node:fs'";`,
  ];
  for (const src of allowed) assert.deepEqual(forbiddenImports(file, src), [], src);
  assert.deepEqual(forbiddenImports(nested, `import { x } from "../errors.ts";`), []);
});

/** Diagnostics of the `tsconfig.core.json` programme, with `extra` (file name → contents) added under `core/`. */
function coreDiagnostics(extra: Readonly<Record<string, string>> = {}): string[] {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(runtime, "tsconfig.core.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => assert.fail(ts.flattenDiagnosticMessageText(d.messageText, "\n")),
  });
  assert.ok(parsed !== undefined);
  assert.deepEqual(parsed.errors, []);
  const injected = new Map(Object.entries(extra).map(([name, text]) => [join(core, name), text]));
  const host = ts.createCompilerHost(parsed.options);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.fileExists = (f) => injected.has(f) || fileExists(f);
  host.readFile = (f) => injected.get(f) ?? readFile(f);
  const program = ts.createProgram([...parsed.fileNames, ...injected.keys()], parsed.options, host);
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => `${d.file?.fileName ?? ""}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
}

void test("core/ compiles without DOM and Node globals", () => {
  assert.deepEqual(coreDiagnostics(), []);
});

void test("a DOM or Node global in core/ does not compile", () => {
  const uses: string[] = [
    `export const a = document.title;`,
    `export const b = window.innerWidth;`,
    `export const d = new OffscreenCanvas(1, 1);`,
    `export const e = process.env;`,
    `export const f = Buffer.from("x");`,
    `export const g = require("x");`,
    `export const h = __dirname;`,
    `export const i = setTimeout(() => {}, 0);`,
    `export const j = new TextEncoder();`,
    // DOM type names.
    `export type K = HTMLCanvasElement;`,
    `export type B = Blob;`,
  ];
  for (const src of uses) {
    const errors = coreDiagnostics({ "injected.ts": src });
    assert.ok(errors.length > 0 && errors.every((e) => e.includes("injected.ts")), `${src}: ${JSON.stringify(errors)}`);
  }
  assert.deepEqual(coreDiagnostics({ "injected.ts": `export const ok = new Map<string, number>().size;` }), []);
});
