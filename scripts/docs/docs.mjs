// The user documentation: `npm run docs` writes it to out/docs, as Markdown made from the comments in the source.
// scripts/docs/pages/ has one entry file per page: its exports are the names on the page, its comment says what the page is
// about. The page of the commands is made from the table that `oxtrope --help` prints too. The front page is the comment at the top of packages/react/src/index.ts, with a list of the pages.
// It reads the source, so it needs no build. It fails on a name, field or parameter without a description, on a name of
// `@oxtrope/react` that is on no page, and on any warning of TypeDoc.
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { Application, Comment, Converter, PageEvent, ReflectionKind } from "typedoc";
import ts from "typescript";
import { COMMANDS, EVERYWHERE, EXITS, STREAMS, flagSyntax, flagText, usageOf } from "../../packages/cli/src/commands.ts";

/** @import { Context, DeclarationReflection, ParameterReflection, ProjectReflection, Reflection } from "typedoc" */
/** @import { Command } from "../../packages/cli/src/commands.ts" */

const root = fileURLToPath(new URL("../..", import.meta.url));
const EXPORT = [
  ReflectionKind.Class, ReflectionKind.Enum, ReflectionKind.Function, ReflectionKind.Interface, ReflectionKind.TypeAlias, ReflectionKind.Variable,
];
const MEMBER = [ReflectionKind.Accessor, ReflectionKind.EnumMember, ReflectionKind.Method, ReflectionKind.Property];
const FRONT = join(root, "packages/react/src/index.ts");
/** The file and the title of each page, in the order of the front page. */
const PAGES = new Map([
  ["compositions", "Compositions and sound"],
  ["time", "Time"],
  ["shots", "Shots"],
  ["2d", "2D: boxes, images and video"],
  ["text", "Text and fonts"],
  ["3d", "3D"],
  ["assets", "Files and caches"],
  ["environment", "Environment and readiness"],
  ["configuration", "The configuration file"],
]);

/** @param {string} title @param {string} text */
const page = (title, text) => `---\ntitle: ${JSON.stringify(title)}\n---\n\n${text}`;

const COMMANDS_ABOUT = "What `npx oxtrope` can do: the commands with their flags, and the exit codes.";

/** @param {string[]} head @param {readonly (readonly string[])[]} rows */
const table = (head, rows) => rows.length === 0 ? "" :
  `${[head, head.map(() => "------"), ...rows].map((r) => `| ${r.map((c) => c.replaceAll("|", "\\|")).join(" | ")} |`).join("\n")}\n\n`;

/** The page of the commands. */
function commandsPage() {
  const names = /** @type {(keyof typeof COMMANDS)[]} */ (Object.keys(COMMANDS));
  const commands = names.map((name) => {
    /** @type {Command} */
    const { description, arguments: args, flags, example } = COMMANDS[name];
    return `## oxtrope ${name}\n\n\`\`\`\n${usageOf(name)}\n\`\`\`\n\n${description}\n\n` +
      table(["Argument", "Description"], Object.entries(args).map(([a, text]) => [`\`${a}\``, text])) +
      table(["Flag", "Description"], Object.entries(flags).map(([f, flag]) => [`\`${flagSyntax(f, flag)}\``, flagText(flag)])) +
      (example === undefined ? "" : `${example.title}:\n\n\`\`\`sh\n${example.code}\n\`\`\`\n\n`);
  });
  return page("The commands", `${COMMANDS_ABOUT} Paths start at the folder the command is run in.\n\n${STREAMS}\n\n` +
    table(["General flag", "Description"], Object.entries(EVERYWHERE).map(([f, text]) => [`\`${f}\``, text])) +
    `${commands.join("")}## Exit codes\n\nAn error is one line on the standard error that starts with \`oxtrope:\` and the code.\n\n` +
    table(["Code", "Name", "Meaning"], EXITS).trimEnd() + "\n");
}

/** The front page's text: the first comment of the package root, which its `.d.ts` keeps. */
function frontText() {
  const text = /^\/\*\*\n([\s\S]*?)\n \* @packageDocumentation\n \*\/$/m.exec(readFileSync(FRONT, "utf8"))?.[1];
  if (text === undefined) throw new Error(`${relative(root, FRONT)} has no comment with @packageDocumentation`);
  return text.replace(/^ \* ?/gm, "").trim();
}

/**
 * Whether the user must find a description of it: an export, or a field or parameter of one. What is inside the type of
 * a field or a parameter needs none.
 * @param {Reflection} r
 */
function isDirect(r) {
  if (r.kindOf(EXPORT)) return true;
  const owner = r.parent;
  if (owner === undefined) return false;
  // The fields of `type A = { … } | { … }` are below nodes without a name.
  if (owner.kindOf(ReflectionKind.TypeLiteral)) return owner.parent?.kindOf(ReflectionKind.TypeAlias) === true;
  return owner.kindOf(EXPORT) || (r.kindOf(ReflectionKind.Parameter) && owner.parent?.kindOf(EXPORT) === true);
}

/** @param {ProjectReflection} project */
function undescribed(project) {
  return [...EXPORT, ...MEMBER, ReflectionKind.Parameter].flatMap((kind) => project.getReflectionsByKind(kind))
    .filter((r) => {
      const signatures = /** @type {DeclarationReflection} */ (r).signatures ?? [];
      const described = signatures.length > 0 ? signatures.every((s) => s.hasComment() || r.hasComment()) : r.hasComment();
      return isDirect(r) && !described;
    })
    .map((r) => `no description: ${r.getFullName()}`);
}

/**
 * The names `@oxtrope/react` exports that are not on exactly one page.
 * @param {ProjectReflection} project @param {readonly string[]} names
 */
function misplaced(project, names) {
  const pages = project.children ?? [];
  return names.flatMap((name) => {
    const on = pages.filter((p) => p.children?.some((c) => c.name === name)).map((p) => p.name);
    return on.length === 1 ? [] : [`${name} is on ${on.length === 0 ? "no page" : `the pages ${on.join(", ")}`}: scripts/docs/pages/ gives each name one`];
  });
}

/** @param {Context} context @returns {string[]} */
function exportsOfReact(context) {
  for (const program of context.programs) {
    const file = program.getSourceFile(FRONT);
    const symbol = file === undefined ? undefined : program.getTypeChecker().getSymbolAtLocation(file);
    if (symbol !== undefined) return program.getTypeChecker().getExportsOfModule(symbol).map((s) => s.name);
  }
  throw new Error(`${relative(root, FRONT)} is not part of the program`);
}

/** Repairs what TypeDoc loses or shows of the code's inside. @param {Context} context */
function repair(context) {
  const { project } = context;
  context.setActiveProgram(context.programs[0]);
  for (const r of /** @type {DeclarationReflection[]} */ (MEMBER.flatMap((kind) => project.getReflectionsByKind(kind)))) {
    // A method that comes through `Omit` or `Pick` loses its comment: take it from the declaration.
    if (r.hasComment() || r.signatures?.some((s) => s.hasComment())) continue;
    const declaration = context.getSymbolFromReflection(r)?.declarations?.find((d) => ts.isMethodSignature(d));
    const comment = declaration === undefined ? undefined : context.getSignatureComment(declaration);
    if (comment !== undefined) r.comment = comment;
  }
  /** @param {Reflection} r */
  const position = (r) => context.getSymbolFromReflection(r)?.declarations?.[0]?.pos ?? Infinity;
  for (const r of /** @type {DeclarationReflection[]} */ (project.getReflectionsByKind(ReflectionKind.Interface))) {
    // The fields of a base that is not exported are listed; its name says nothing to a user.
    delete r.extendedTypes;
    // `Omit` also mixes up the order of the fields.
    if (r.name === "CompositionSpec")
      for (const list of [r.children, r.childrenIncludingDocuments]) list?.sort((a, b) => position(a) - position(b));
  }
  for (const p of /** @type {ParameterReflection[]} */ (project.getReflectionsByKind(ReflectionKind.Parameter))) {
    // The parameter of a component; `{ … }` in the code has no name.
    if (p.name === "__namedParameters") p.name = "props";
    if (p.name === "props" && !p.hasComment() && p.type?.type === "reference")
      p.comment = new Comment([{ kind: "text", text: "The props of the component." }]);
  }
}

/** What TypeDoc reads from the source, one module per page. The API report (scripts/docs/api-report.mjs) is made from it too. */
export async function readApi() {
  const app = await Application.bootstrapWithPlugins(/** @type {object} */ ({
    plugin: ["typedoc-plugin-markdown"],
    entryPoints: [...PAGES.keys()].map((p) => join(root, "scripts/docs/pages", `${p}.ts`)),
    tsconfig: join(root, "scripts/docs/pages/tsconfig.json"),
    basePath: join(root, "scripts/docs/pages"),
    name: "Oxtrope",
    readme: "none",
    router: "module",
    entryFileName: "index",
    sortEntryPoints: false,
    // Within a kind, the order of the exports in the entry file.
    sort: ["kind"],
    groupOrder: ["Functions", "Variables", "Interfaces", "Type Aliases"],
    // No line numbers and no commit: the pages change only with what they say.
    disableSources: true,
    hidePageHeader: true,
    hidePageTitle: true,
    hideBreadcrumbs: true,
    hideGroupHeadings: true,
    useCodeBlocks: true,
    tableColumnSettings: { hideModifiers: true, hideInherited: true, hideOverrides: true },
    parametersFormat: "table",
    interfacePropertiesFormat: "table",
    typeAliasPropertiesFormat: "table",
    typeDeclarationFormat: "table",
    logLevel: "Warn",
  }));
  /** @type {string[]} */
  let names = [];
  /** @type {readonly ts.Program[]} */
  let programs = [];
  app.converter.on(Converter.EVENT_RESOLVE_BEGIN, (context) => {
    names = exportsOfReact(context);
    programs = context.programs;
    repair(context);
  });
  const project = await app.convert();
  if (project === undefined) throw new Error("the source does not compile");
  const problems = [...undescribed(project), ...misplaced(project, names)];
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { app, project, programs };
}

/**
 * Writes the documentation into the folder `out`, in place of what is there. The same source gives the same bytes.
 * @param {string} out
 */
export async function writeDocs(out) {
  const { app, project } = await readApi();
  app.renderer.on(PageEvent.END, (event) => {
    const title = PAGES.get(event.model.name);
    if (title !== undefined) {
      // Without the anchors of table rows, which nothing links to.
      const text = (event.contents ?? "").replace(/<a id="[^"]*"><\/a> ?/g, "");
      event.contents = page(title, text);
      return;
    }
    // The types are named where they are used.
    const list = (event.project.children ?? []).map((p) => {
      const about = Comment.combineDisplayParts(p.comment?.summary).replaceAll("\n", " ");
      const shown = (p.children ?? []).filter((c) => c.kindOf([ReflectionKind.Function, ReflectionKind.Variable])).map((c) => `\`${c.name}\``).join(", ");
      return `- [${PAGES.get(p.name) ?? p.name}](${p.name}.md): ${about}${shown === "" ? "" : ` ${shown}`}\n`;
    });
    event.contents = page("Oxtrope", `${frontText()}\n\n## Pages\n\n${list.join("")}- [The commands](commands.md): ${COMMANDS_ABOUT}\n`);
  });
  app.validate(project);
  await app.outputs.writeOutput({ name: "markdown", path: resolve(out) }, project);
  writeFileSync(join(out, "commands.md"), commandsPage());
  if (app.logger.hasErrors() || app.logger.hasWarnings()) throw new Error("TypeDoc reported the problems above");
}

if (import.meta.main) {
  const [out] = process.argv.slice(2);
  try {
    if (out === undefined) throw new Error("usage: node scripts/docs/docs.mjs <folder>");
    await writeDocs(out);
  } catch (e) {
    process.stderr.write(`docs: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}
