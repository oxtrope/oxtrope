// The user documentation (scripts/docs/docs.mjs). The generator itself refuses a missing description and a name on no page; the
// test looks at the pages too, since that check depends on how TypeDoc sorts what it reads.
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS } from "../../packages/cli/src/commands.ts";
import { writeDocs } from "../docs/docs.mjs";

const repo = new URL("../../", import.meta.url).pathname;
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ox-docs-")));
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const read = async (name: string): Promise<Map<string, string>> => {
  const dir = join(tmp, name);
  await writeDocs(dir);
  return new Map(readdirSync(dir).sort().map((f) => [f, readFileSync(join(dir, f), "utf8")]));
};
const pages = await read("a");

/** The anchors of a page's headings, as GitHub and its followers make them; the text has no code blocks. */
function slugs(text: string): Set<string> {
  const seen = new Map<string, number>();
  return new Set([...text.matchAll(/^#+ (.+)$/gm)].map(([, title = ""]) => {
    const base = title.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_ -]/gu, "").replaceAll(" ", "-");
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return n === 0 ? base : `${base}-${String(n)}`;
  }));
}

/** The links of the pages that lead nowhere, as `<file>: <target>`. */
function deadLinks(all: ReadonlyMap<string, string>): string[] {
  const text = (file: string): string => (all.get(file) ?? "").replace(/^```[\s\S]*?^```$/gm, "");
  const anchors = new Map([...all.keys()].map((file) => [file, slugs(text(file))]));
  return [...all.keys()].flatMap((from) => [...text(from).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1] ?? "").filter((target) => {
    const [file = "", anchor] = target.split("#");
    const found = anchors.get(file === "" ? from : file);
    return !target.startsWith("https://") && (found === undefined || (anchor !== undefined && !found.has(anchor)));
  }).map((target) => `${from}: ${target}`));
}

void test("the same source gives the same bytes, and nothing of the machine or the version", async () => {
  assert.deepEqual(await read("b"), pages);
  const { version } = JSON.parse(readFileSync(join(repo, "packages/react/package.json"), "utf8")) as { version: string };
  for (const [file, text] of pages)
    for (const found of [version, repo.slice(0, -1), "scripts/docs"]) assert.ok(!text.includes(found), `${file} has ${found}`);
});

void test("the pages have lower-case names, a title and a front page that links to each", () => {
  const front = pages.get("index.md") ?? "";
  assert.match(front, /node_modules\/@oxtrope\/react\/docs\/index\.md/);
  for (const [file, text] of pages) {
    assert.match(file, /^[a-z0-9-]+\.md$/);
    assert.match(text, /^---\ntitle: "[^"]+"\n---\n\n/, file);
    if (file !== "index.md") assert.ok(front.includes(`](${file})`), `index.md does not link to ${file}`);
  }
});

void test("every link and anchor of the pages leads somewhere", () => {
  assert.deepEqual(deadLinks(pages), []);
  // Two headings of one name: the second gets `-1`.
  const two = "# Store()\n\n# Store\n\n[a](#store-1) [b](#store-2) [c](b.md) [d](c.md#x)\n";
  assert.deepEqual(deadLinks(new Map([["a.md", two], ["c.md", "```\n# x\n```\n"]])), ["a.md: #store-2", "a.md: b.md", "a.md: c.md#x"]);
});

void test("every export, field and parameter has a description; the insides of inline types may have none", () => {
  for (const [file, text] of pages) {
    assert.deepEqual(text.match(/^\| `[^`.]+` \|.*\| - \|$/gm) ?? [], [], file);
    // After the heading of an export, or of each of its call signatures, and its code: text, not a heading or a table.
    for (const part of text.replace(/^(## .*)\n+### Call Signature$/gm, "$1").split(/^(?:## |### (?=Call Signature))/m).slice(1))
      assert.match(part.replace(/^```[\s\S]*?^```$/m, ""), /^.*\n+[^#|\s]/, `${file}: ${part.split("\n", 1)[0] ?? ""}`);
  }
});

/** The names in the first column of the tables of `text`, up to a `=` or `?`. */
const rows = (text: string): string[] => [...text.matchAll(/^\| `([^`=?]+)[^|]*(?:\\\|[^|]*)*\|/gm)].map(([, name = ""]) => name);

void test("the page of the commands has every argument and flag of each", () => {
  const parts = (pages.get("commands.md") ?? "").split(/^## oxtrope /m).slice(1);
  assert.deepEqual(parts.map((p) => [p.split("\n", 1)[0], rows(p.split("## Exit codes")[0] ?? "")]),
    Object.entries(COMMANDS).map(([name, c]) => [name, [...Object.keys(c.arguments), ...Object.keys(c.flags).map((f) => `--${f}`)]]));
});

void test("the sample of the configuration has every key the page describes, and the page nothing of preview hosts", () => {
  const page = pages.get("configuration.md") ?? "";
  const [file = ""] = page.split(/^## ConfigOverlay$/m);
  const sample = JSON.parse(/^```json\n([\s\S]*?)^```$/m.exec(file)?.[1] ?? "") as object;
  assert.deepEqual(Object.keys(sample).sort(), rows(file).sort());
  assert.doesNotMatch(page, /studio|premount/);
});

void test("methods that reach a type through `Omit` keep their descriptions", () => {
  const page = pages.get("compositions.md") ?? "";
  for (const name of ["metadata", "audio"]) assert.match(page, new RegExp(`^\\| \`${name}\\?\` \\|.*\\| [A-Z][^|]{20,} \\|$`, "m"));
});
