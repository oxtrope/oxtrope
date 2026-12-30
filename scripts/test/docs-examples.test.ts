// The examples of the user documentation, as its pages show them, and the samples of the README of @oxtrope/react: each
// type-checks and runs as written, in a project of its own with the files it names. A new one fails the first test until a project here uses it.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { writeDocs } from "../docs/docs.mjs";

const repo = new URL("../../", import.meta.url).pathname;
const bin = join(repo, "packages/cli/dist/oxtrope.js");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-examples-")));
// The caches of the user go here, not to the real home.
process.env.HOME = tmp;
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

// `npx oxtrope` in a project runs the installed command: here the built one.
const tools = join(tmp, "tools");
mkdirSync(tools);
writeFileSync(join(tools, "npx"), `#!/bin/sh\n[ "$1" = oxtrope ] && shift && exec "${process.execPath}" "${bin}" "$@"\n`, { mode: 0o755 });

const docs = join(tmp, "docs");
await writeDocs(docs);

/** The `ts`, `tsx`, `json` and `sh` blocks, by `<file> <name in the last heading of level 2> <n>` (n from 1 under it). */
const examples = new Map<string, string>();
for (const file of [
  ...readdirSync(docs).map((f) => join(docs, f)),
  join(repo, "packages/react/README.md"),
]) {
  // The generator writes a declaration right below a heading; what is anywhere else is an example.
  const text = readFileSync(file, "utf8")
    .replace(file.startsWith(docs) ? /^(#+ (?!Examples?$).*\n\n)```ts\n[\s\S]*?^```$/gm : /$^/, "$1");
  let heading = "", n = 0;
  for (const m of text.matchAll(/^## (.*)$|^```(\w*)\n([\s\S]*?)^```$/gm)) {
    if (m[1] !== undefined) [heading, n] = [m[1].replace(/\W+/g, " ").trim(), 0];
    else if (/^(?:tsx?|json|sh)$/.test(m[2] ?? "")) examples.set(`${file.replace(/^.*\//, "")} ${heading} ${String(++n)}`, m[3] ?? "");
  }
}

interface Project {
  /** Without the configuration file and the public folder, as a new user has it. */
  readonly bare?: boolean;
  /** The examples it holds, by the path of their file. */
  readonly examples: Readonly<Record<string, string>>;
  /** Files beside them, by path. */
  readonly files?: Readonly<Record<string, string>>;
  readonly setup?: (dir: string) => void;
  /** The `oxtrope` arguments that run it, or the example that is a command line. */
  readonly args: readonly string[] | string;
  /** Checks what the run made. */
  readonly check?: (dir: string) => void;
}

const still = ["still", "index.tsx", "S", "out.png"];
/** An entry file whose composition `S` is `component`, an expression. */
const entry = (component: string, imports: string): Record<string, string> => ({
  "index.tsx": `import { register, Rect, Text } from "@oxtrope/react";\n${imports}\nvoid [Rect, Text];\n` +
    `register([{ id: "S", component: ${component}, width: 64, height: 36, fps: 30, durationInFrames: 2 }]);\n`,
});
/** The project of an example that exports a component. */
const component = (name: string, example: string, more: Partial<Project> = {}): Project =>
  ({ examples: { "scene.tsx": example }, files: entry(name, `import { ${name} } from "./scene.tsx";`), args: still, ...more });

const ffmpeg = (...args: string[]): void => {
  const r = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};

const PROJECTS: readonly Project[] = [
  { examples: { "index.tsx": "README.md A first render 1" }, args: "README.md A first render 2", bare: true },
  {
    examples: { "index.tsx": "compositions.md register 1" },
    // Its `metadata` and its sound are read by a render, not by a still.
    args: ["render", "index.tsx", "Intro", "out.mp4", "--scale=0.25", "--frames=0-2"],
    setup: (dir) => {
      ffmpeg("-i", "sine=duration=6", join(dir, "public/music.mp3"));
      ffmpeg("-i", "testsrc=size=64x64", "-frames:v", "1", join(dir, "public/photo.png"));
    },
  },
  component("Title", "environment.md Ready 1", { setup: (dir) => { writeFileSync(join(dir, "public/data.json"), '{ "title": "Hello" }'); } }),
  component("Push", "shots.md Shot 1"),
  component("Cube", "3d.md Stage 1"),
  component("LabelledBall", "3d.md Stage 2"),
  component("MovingBall", "3d.md useSubFrames 1"),
  component("Counted", "assets.md writeOutput 1", { args: [...still, "--out-dir=out"] }),
  component("Letters", "text.md textPaths 1"),
  {
    examples: { "font.ts": "text.md registerFont 1", "fonts.d.ts": "text.md registerFont 2" },
    files: entry('() => <Text text="a" font={{ family: "Inter" }} />', 'import "./font.ts";'),
    setup: (dir) => {
      mkdirSync(join(dir, "fonts"));
      copyFileSync(join(repo, "crates/oxtrope-compositor/src/fonts/testdata/var-advances.woff2"), join(dir, "fonts/Inter-Variable.woff2"));
    },
    args: still,
  },
  {
    examples: { "oxtrope.config.json": "configuration.md ConfigFile 1" },
    files: { ...entry('() => <Rect fill="red" />', ""), "src/bake.ts": "export {};\n" },
    setup: (dir) => {
      for (const d of ["extra-textures", "fonts"]) mkdirSync(join(dir, d));
    },
    args: still,
  },
  {
    examples: {},
    files: {
      "src/index.tsx": 'import { register, Rect } from "@oxtrope/react";\n' +
        'register([{ id: "Intro", component: () => <Rect fill="rgba(255, 0, 0, 0.5)" />, width: 1920, height: 1080, fps: 30, durationInFrames: 2 }]);\n',
    },
    args: "commands.md oxtrope render 1",
    check: (dir) => {
      const r = spawnSync("ffmpeg", ["-v", "error", "-i", join(dir, "out.mov"), "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 2 ** 25 });
      assert.equal(r.stdout.length, 2 * 1920 * 1080 * 4, r.stderr.toString());
      assert.ok(Math.abs((r.stdout[3] ?? 0) - 128) < 3, `alpha ${String(r.stdout[3])}`);
    },
  },
];

const TSCONFIG = {
  compilerOptions: {
    target: "es2024", lib: ["es2024"], module: "preserve", moduleResolution: "bundler", jsx: "react-jsx",
    customConditions: ["oxtrope"], allowImportingTsExtensions: true, types: ["node"], strict: true,
    noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true, skipLibCheck: true, noEmit: true,
  },
  include: ["."],
};

/** Writes a project: its files, a public directory, the repo's packages. */
function write(name: string, p: Project): string {
  const dir = join(tmp, name.replace(/\W+/g, "-"));
  const files: Record<string, string> = {
    "tsconfig.json": JSON.stringify(TSCONFIG),
    "package.json": '{ "type": "module" }',
    ...(p.bare === true ? {} : { "oxtrope.config.json": '{ "version": 1, "publicDir": "./public" }' }),
    ...p.files,
    ...Object.fromEntries(Object.entries(p.examples).map(([path, example]) => [path, examples.get(example) ?? ""])),
  };
  if (p.bare !== true) mkdirSync(join(dir, "public"), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
  p.setup?.(dir);
  return dir;
}

/** The examples of a project. */
const names = (p: Project): string[] => [...Object.values(p.examples), ...(typeof p.args === "string" ? [p.args] : [])];

void test("every example is run here", () => {
  assert.deepEqual([...examples.keys()].sort(), PROJECTS.flatMap(names).sort());
});

void test("the README of the repository installs and names the docs as that of @oxtrope/react does, and leads to the first video in between", () => {
  const section = (file: string, title: string): string =>
    new RegExp(`^## ${title}\\n[^]*?(?=^## |$(?![^]))`, "m").exec(readFileSync(join(repo, file), "utf8"))?.[0].trimEnd() ?? `no ${title} in ${file}`;
  assert.equal(section("README.md", "Install"),
    `${section("packages/react/README.md", "Install")}\n\nThen make your first video: [Getting started](https://oxtrope.dev/docs/start/).`);
  assert.equal(section("README.md", "Documentation"), section("packages/react/README.md", "Documentation"));
});

for (const p of PROJECTS) {
  const name = names(p).join(", ");
  const dir = write(name, p);
  void test(`example ${name} type-checks`, () => {
    const r = spawnSync(process.execPath, [join(repo, "node_modules/typescript/lib/tsc.js"), "-p", dir], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout);
  });
  void test(`example ${name} runs`, { skip: process.platform !== "darwin" }, () => {
    const [command, args] = typeof p.args === "string" ? ["sh", ["-o", "pipefail", "-c", examples.get(p.args) ?? ""]] : [process.execPath, [bin, ...p.args]];
    const r = spawnSync(command, args, { cwd: dir, encoding: "utf8", timeout: 60_000, env: { ...process.env, PATH: `${tools}:${process.env.PATH ?? ""}` } });
    assert.equal(r.status, 0, r.stderr);
    p.check?.(dir);
  });
}
