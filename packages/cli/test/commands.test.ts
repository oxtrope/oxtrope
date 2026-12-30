// The table of the commands: the help comes from it without the engine, the parsers read every flag of it (that they
// read no other is the type of `Parsed`), and it agrees with what is written elsewhere: the Rust parsers of `diff` and
// `replay`, the exit codes and the defaults.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { EXIT_CODES, READY_TIMEOUT_S } from "@oxtrope/runtime/driver";
import { MIN_MEMORY_MIB } from "../../runtime/src/node/governor.ts";
import { COMMANDS, EXITS, help, type Command } from "../src/commands.ts";

const path = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const bin = path("../dist/oxtrope.js");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-commands-")));
// The caches of the user go here, not to the real home.
process.env.HOME = tmp;
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const names = Object.keys(COMMANDS) as (keyof typeof COMMANDS)[];

void test("--help prints the help of the table, without an engine child or the native addon", () => {
  // Node's permission model refuses child processes and native addons.
  const oxtrope = (...args: string[]) =>
    spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", bin, ...args], { encoding: "utf8" });
  assert.notEqual(oxtrope("--version").status, 0, "the addon is refused");
  for (const [args, text] of [
    [["--help"], help()], [["--inspect", "still", "--help"], help("still")],
    ...names.map((n) => [[n, "--help"], help(n)] as const), [["still", "index.tsx", "--frame=1", "--help"], help("still")],
  ] as const) {
    const r = oxtrope(...args);
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, text, ""], args.join(" "));
  }
  assert.match(help(), /node_modules\/@oxtrope\/react\/docs\/index\.md\n$/);
  for (const text of [help(), ...names.map((n) => help(n))]) assert.doesNotMatch(text, /https?:|`|.{101}/);
});

void test("each command reads every flag of the table: a bad value of it is refused by name", { skip: process.platform !== "darwin" }, async () => {
  const run = async (args: readonly string[]): Promise<{ status: number | null; stderr: string }> => {
    const child = spawn(process.execPath, [path("../dist/child.js"), path("../dist"), ...args], { cwd: path("scenes/cli/"), stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s: string) => { stderr += s; });
    return new Promise((resolve) => child.on("close", (status) => { resolve({ status, stderr }); }));
  };
  const cases: { name: string; flag: string; args: string[] }[] = [];
  const switches: string[] = [];
  for (const [name, args] of [
    ["compositions", ["index.tsx"]], ["run", ["index.tsx", "Emit"]], ["still", ["index.tsx", "Emit", join(tmp, "a.png")]],
    ["render", ["index.tsx", "Emit", join(tmp, "a.mp4")]],
  ] as const) {
    for (const [flag, f] of Object.entries((COMMANDS[name] as Command).flags)) {
      if (f.value === undefined) switches.push(`${name} ${flag}`);
      else cases.push({ name, flag, args: [name, ...args, ...(name === "run" && flag !== "gpu" ? ["--gpu=none"] : []), `--${flag}=${flag === "public-dir" ? "/no/such/folder" : ""}`] });
    }
  }
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let c = cases.pop(); c !== undefined; c = cases.pop()) {
      const r = await run(c.args);
      assert.equal(r.status, 2, `${c.args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, c.flag === "public-dir" ? /public dir \/no\/such\/folder/ : new RegExp(`--${c.flag}\\b`), c.args.join(" "));
    }
  }));
  // A switch has no bad value: what each of these does is tested where its command is.
  assert.deepEqual(switches, ["compositions json", "still transparent", "render json", "render raw-rgba", "render transparent"]);
});

void test("the arguments and flags of diff and replay are those of their own parsers", () => {
  for (const [name, file] of [["diff", "oxtrope-diff/src/main.rs"], ["replay", "oxtrope-engine/src/bin/oxtrope-replay.rs"]] as const) {
    const source = readFileSync(path(`../../../crates/${file}`), "utf8");
    const usage = /const USAGE: &str = "usage: oxtrope (.*)";/.exec(source)?.[1] ?? "";
    const command: Command = COMMANDS[name];
    const flags = Object.entries(command.flags).map(([f, { value }]) => `--${f}${value === undefined ? "" : `=${value}`}`);
    assert.deepEqual([...usage.matchAll(/--[a-z-]+(?:=<[^>]+>)?/g)].map(String).sort(), flags.sort(), usage);
    assert.deepEqual(usage.replace(/--.*/, "").match(/<[^>]+>/g), Object.keys(command.arguments), usage);
    // The flags the parser looks for, not only its usage line.
    const parsed = new Set([...source.matchAll(/"(--[a-z][a-z-]*)/g)].map((m) => m[1]));
    assert.deepEqual([...parsed].sort(), Object.keys(command.flags).map((f) => `--${f}`).sort(), name);
  }
});

void test("the exit codes and the defaults in the descriptions are the engine's", () => {
  const codes = EXITS.flatMap(([code, name]) => {
    const all = code.split(", ");
    return (name.match(/\w+/g) ?? []).map((n, i) => [n, Number(all[i] ?? all[0])]);
  });
  assert.deepEqual(Object.fromEntries(codes), EXIT_CODES);
  const { render } = COMMANDS;
  assert.ok(render.flags["ready-timeout"].description.endsWith(` Default ${String(READY_TIMEOUT_S)}.`));
  assert.ok(render.flags["min-memory"].description.endsWith(` Default ${String(MIN_MEMORY_MIB)}.`));
  const encode = readFileSync(path("../../../crates/oxtrope-core/src/encode.rs"), "utf8");
  const quality = new Set([...encode.matchAll(/EncodePreset::Final => (0\.\d+)/g)].map((m) => m[1]));
  assert.deepEqual([...quality], [/Default (0\.\d+)/.exec(render.flags.quality.description)?.[1]]);
  assert.equal(/crf\.unwrap_or\((\d+)\)/.exec(encode)?.[1], /Default (\d+)/.exec(render.flags.crf.description)?.[1]);
});
