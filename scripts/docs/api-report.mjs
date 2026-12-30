// The public API as one text: `npm run api-report` writes it to packages/react/api-report.txt, which is committed. It holds
// the signatures of `@oxtrope/react`, the keys of the configuration file, the arguments and flags of the commands and the exit codes, without
// descriptions, so its diff shows what a change does to the API. Names, fields and flags are sorted: moving one changes nothing.
// It reads the source as the documentation does (scripts/docs/docs.mjs) and needs no build.
import { writeFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { makeRecursiveVisitor, ReflectionKind, ReflectionType } from "typedoc";
import ts from "typescript";
import { COMMANDS, EVERYWHERE, EXITS, flagSyntax, usageOf } from "../../packages/cli/src/commands.ts";
import { readApi } from "./docs.mjs";

/** @import { DeclarationReflection, ProjectReflection, SignatureReflection, SomeType, TypeParameterReflection } from "typedoc" */
/** @import { Command } from "../../packages/cli/src/commands.ts" */

export const REPORT = fileURLToPath(new URL("../../packages/react/api-report.txt", import.meta.url));

/** By code units, so that the order does not depend on the machine's language. @param {{ name: string }} a @param {{ name: string }} b */
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
/** @param {SomeType | undefined} type @param {string} of */
function typeText(type, of) {
  if (type === undefined) throw new Error(`${of} has no type`);
  return type.toString();
}

/** @param {readonly TypeParameterReflection[] | undefined} parameters */
const typeParameters = (parameters = []) => parameters.length === 0 ? "" : `<${parameters.map((p) =>
  p.name + (p.type === undefined ? "" : ` extends ${p.type.toString()}`) + (p.default === undefined ? "" : ` = ${p.default.toString()}`)).join(", ")}>`;

/** `<T>(a: A, b?: B): R`, or with `=>`. @param {SignatureReflection} s @param {string} [returns] */
const signature = (s, returns = ": ") => {
  const parameters = (s.parameters ?? []).map((p) =>
    `${p.flags.isRest ? "..." : ""}${p.name}${p.flags.isOptional || p.defaultValue !== undefined ? "?" : ""}: ${typeText(p.type, p.getFullName())}`);
  return `${typeParameters(s.typeParameters)}(${parameters.join(", ")})${returns}${typeText(s.type, s.getFullName())}`;
};

/** The fields of an interface or an object type, one per line. @param {DeclarationReflection} r */
function fields(r) {
  const lines = [
    ...(r.signatures ?? []).map((s) => `${signature(s)};\n`),
    ...(r.indexSignatures ?? []).map((s) => {
      const [key] = s.parameters ?? [];
      return `${s.flags.isReadonly ? "readonly " : ""}[key: ${typeText(key?.type, s.getFullName())}]: ${typeText(s.type, s.getFullName())};\n`;
    }),
    ...(r.children ?? []).toSorted(byName).flatMap((c) => {
      const name = `${c.flags.isReadonly ? "readonly " : ""}${/^[\w$]+$/.test(c.name) ? c.name : JSON.stringify(c.name)}${c.flags.isOptional ? "?" : ""}`;
      return c.signatures === undefined ? [`${name}: ${typeText(c.type ?? c.getSignature?.type, c.getFullName())};\n`] : c.signatures.map((s) => `${name}${signature(s)};\n`);
    }),
  ];
  return lines.length === 0 ? "{}" : `{\n${lines.join("").replace(/^(?=.)/gm, "  ")}}`;
}

/** @param {DeclarationReflection} r */
function declaration(r) {
  const name = r.name + typeParameters(r.typeParameters);
  if (r.kindOf(ReflectionKind.Function)) return (r.signatures ?? []).map((s) => `function ${r.name}${signature(s)};\n`).join("");
  if (r.kindOf(ReflectionKind.Variable)) return `const ${name}: ${typeText(r.type, r.name)};\n`;
  if (r.kindOf(ReflectionKind.Interface)) return `interface ${name} ${fields(r)}\n`;
  // The fields of `type A = { … }` are the alias's own, or below its type.
  if (r.kindOf(ReflectionKind.TypeAlias)) return `type ${name} = ${r.type === undefined ? fields(r) : r.type.toString()};\n`;
  throw new Error(`${r.name} is a ${ReflectionKind.singularString(r.kind)}, which the API report cannot show yet`);
}

/** TypeDoc's own text of an object type leaves out `readonly` and the signatures of methods. @this {ReflectionType} */
function objectText() {
  const { signatures = [], children, indexSignatures } = this.declaration;
  const [first, second] = signatures;
  const isFunction = first !== undefined && second === undefined && children === undefined && indexSignatures === undefined;
  return isFunction ? signature(first, " => ") : fields(this.declaration);
}

/** @param {readonly DeclarationReflection[]} exports */
function declarations(exports) {
  const original = Object.getOwnPropertyDescriptor(ReflectionType.prototype, "getTypeString");
  if (original === undefined) throw new Error("TypeDoc prints object types in another way now: change scripts/docs/api-report.mjs");
  Object.defineProperty(ReflectionType.prototype, "getTypeString", { ...original, value: objectText });
  // The order of a union that TypeScript worked out itself changes with code that has nothing to do with it.
  const sorted = makeRecursiveVisitor({
    union(t) { t.types.sort((a, b) => byName({ name: a.toString() }, { name: b.toString() })); },
  });
  try {
    for (const r of Object.values(exports[0]?.project.reflections ?? {})) /** @type {{ type?: SomeType }} */ (r).type?.visit(sorted);
    return exports.toSorted(byName).map(declaration).join("\n");
  } finally {
    Object.defineProperty(ReflectionType.prototype, "getTypeString", original);
  }
}

/**
 * The types of this repository that the signatures name but the package does not export, as their source has them: a change
 * of one changes the API too. Those of other packages are only named.
 * @param {ProjectReflection} project @param {readonly ts.Program[]} programs
 */
function unexported(project, programs) {
  const printer = ts.createPrinter({ removeComments: true });
  /** @type {Map<string, string>} */
  const found = new Map();
  const exported = new Set((project.children ?? []).flatMap((p) => p.children ?? []).map((r) => r.name));
  /** @param {ts.Declaration} d @param {ts.TypeChecker} checker */
  const add = (d, checker) => {
    const file = d.getSourceFile();
    if (ts.isTypeParameterDeclaration(d) || file.fileName.includes("/node_modules/")) return;
    if (!ts.isInterfaceDeclaration(d) && !ts.isTypeAliasDeclaration(d)) throw new Error(`the API report cannot show ${d.getText()} yet`);
    const name = d.name.text;
    if (found.has(name) || exported.has(name)) return;
    found.set(name, printer.printNode(ts.EmitHint.Unspecified, d, file).replace(/^export /, ""));
    /** @param {ts.Node} node */
    const visit = (node) => {
      const name = ts.isTypeReferenceNode(node) ? node.typeName : ts.isExpressionWithTypeArguments(node) ? node.expression :
        ts.isTypeQueryNode(node) ? node.exprName : undefined;
      if (name !== undefined) {
        const symbol = checker.getSymbolAtLocation(name);
        const target = symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
        for (const t of target?.declarations ?? []) add(t, checker);
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(d, visit);
  };
  const visitor = makeRecursiveVisitor({
    reference({ name, reflection, symbolId }) {
      const path = symbolId?.fileName;
      if (reflection !== undefined || path === undefined || path.includes("/node_modules/")) return;
      const program = programs.find((p) => p.getSourceFile(path) !== undefined);
      const declared = (program?.getSourceFile(path)?.statements ?? []).filter((s) => (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && s.name.text === name);
      if (program === undefined || declared.length === 0) throw new Error(`the API report cannot find the type ${name} in ${path}`);
      for (const d of declared) add(/** @type {ts.InterfaceDeclaration} */ (d), program.getTypeChecker());
    },
  });
  for (const r of Object.values(project.reflections)) /** @type {{ type?: SomeType }} */ (r).type?.visit(visitor);
  for (const p of /** @type {TypeParameterReflection[]} */ (project.getReflectionsByKind(ReflectionKind.TypeParameter))) p.default?.visit(visitor);
  return [...found.keys()].sort().map((name) => `${found.get(name) ?? ""}\n`).join("\n");
}

/** The commands with their arguments and flags. */
const commands = () => /** @type {(keyof typeof COMMANDS)[]} */ (Object.keys(COMMANDS)).sort().map((name) => {
  /** @type {Command} */
  const { flags } = COMMANDS[name];
  const lines = Object.entries(flags).map(([f, flag]) =>
    `${flagSyntax(f, flag)}${flag.required === true ? " (required)" : ""}${flag.repeat === true ? " (repeatable)" : ""}`);
  return `${usageOf(name)}\n${lines.sort().map((l) => `  ${l}\n`).join("")}`;
}).join("\n");

/**
 * The text of the report. The same API gives the same text.
 * @param {{ project: ProjectReflection, programs: readonly ts.Program[] }} api of `readApi`
 */
export function apiReport({ project, programs }) {
  const pages = project.children ?? [];
  /** @param {boolean} configuration */
  const exports = (configuration) => pages.filter((p) => (p.name === "configuration") === configuration).flatMap((p) => p.children ?? []);
  return "The public API, without descriptions. Made by `npm run api-report`; do not edit.\n\n" +
    `==== @oxtrope/react ====\n\n${declarations(exports(false))}\n` +
    `==== Types these name, not exported ====\n\n${unexported(project, programs)}\n` +
    `==== oxtrope.config.json ====\n\n${declarations(exports(true))}\n` +
    `==== The commands ====\n\n${Object.keys(EVERYWHERE).map((f) => `${f}\n`).join("")}\n${commands()}\n` +
    `==== Exit codes ====\n\n${EXITS.map(([codes, names]) => `${codes} ${names.replaceAll("`", "")}`.trimEnd() + "\n").join("")}`;
}

if (import.meta.main) writeFileSync(REPORT, apiReport(await readApi()));
