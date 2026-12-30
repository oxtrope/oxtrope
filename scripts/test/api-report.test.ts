// The report of the public API (scripts/docs/api-report.mjs), which is committed: a change of the API shows in its diff.
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS } from "../../packages/cli/src/commands.ts";
import { apiReport, REPORT } from "../docs/api-report.mjs";
import { readApi } from "../docs/docs.mjs";

const api = await readApi();
const report = apiReport(api);

void test("the committed report is current", () => {
  assert.ok(readFileSync(REPORT, "utf8") === report, "the public API is not what packages/react/api-report.txt says: npm run api-report, then look at its diff");
});

void test("the report has every export with its fields, and every command with its flags", () => {
  for (const page of api.project.children ?? [])
    for (const e of page.children ?? []) {
      const [, text] = new RegExp(`^(?:function|const|interface|type) ${e.name}\\b([^]*?)\\n\\n`, "m").exec(report) ?? [];
      assert.ok(text !== undefined, e.name);
      for (const field of e.children ?? []) assert.match(text, new RegExp(`^  (?:readonly )?"?${field.name}"?\\??[:(]`, "m"), `${e.name}.${field.name}`);
    }
  for (const [name, { flags }] of Object.entries(COMMANDS)) {
    const [, text = ""] = new RegExp(`^oxtrope ${name}\\b.*\\n((?: .*\\n)*)`, "m").exec(report) ?? [];
    assert.deepEqual([...text.matchAll(/^ {2}--([\w-]+)/gm)].map(([, flag]) => flag), Object.keys(flags).sort(), name);
  }
});

void test("the report shows what is inside a type: methods, readonly, and types that are not exported", () => {
  assert.match(report, /^function grid\(spec: \{\n {2}readonly cell: \{\n {4}readonly h: number;\n/m);
  assert.match(report, /^ {2}put\(key: string, parts: .*\): Promise<void>;$/m);
  assert.match(report, /^interface SvgElement \{$/m);
  // A union in an order of its own, not in the one TypeScript met its members in.
  assert.match(report, /shadows\?: .*"basic" \| "percentage" \| "soft"/);
  // TypeDoc writes `any` for what it cannot show; the API has none.
  assert.doesNotMatch(report, /\bany\b|\/\*|\*\//);
});
