// The Fetch data: URL processor: the one JS implementation the loaders, `fetch` and the DOM backend use. It runs the
// vector list the Rust processor runs (crates/oxtrope-assets/testdata/data-urls.json, `oxtrope_assets::data_url`), so
// the two cannot drift.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDataUrl, processDataUrl } from "../src/data-url.ts";

interface Vector {
  readonly url: string;
  readonly mime?: string;
  readonly text?: string;
  readonly hex?: string;
  readonly fail?: true;
  readonly notData?: true;
}

const vectors = (JSON.parse(readFileSync(new URL("../../../crates/oxtrope-assets/testdata/data-urls.json", import.meta.url), "utf8")) as {
  vectors: Vector[];
}).vectors;

void test("the shared data: URL vector list (body, MIME type, failure, not a data: URL)", () => {
  assert.ok(vectors.length > 30);
  for (const v of vectors) {
    const label = JSON.stringify(v.url);
    if (v.notData === true) {
      assert.equal(isDataUrl(v.url), false, label);
      continue;
    }
    assert.equal(isDataUrl(v.url), true, label);
    const got = processDataUrl(v.url);
    if (v.fail === true) {
      assert.equal(got.ok, false, label);
      continue;
    }
    assert.ok(got.ok, label);
    const want = v.text !== undefined ? new TextEncoder().encode(v.text) : Buffer.from(v.hex ?? "", "hex");
    assert.deepEqual([...got.body], [...want], label);
    assert.equal(got.mimeType, v.mime, label);
  }
});

void test("the processor's failure reasons are the Rust processor's", () => {
  assert.deepEqual(processDataUrl("data:text/plain"), { ok: false, why: "no comma after the MIME type" });
  assert.deepEqual(processDataUrl("data:;base64,a"), { ok: false, why: "the body is not forgiving-base64" });
});
