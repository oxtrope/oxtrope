// The SVG image rules in the DOM backend: the shared cases the native backend runs too
// (crates/oxtrope-compositor/testdata/svg-image-rules.json: the compositor's raster tests for the size, the engine's
// session tests for the cycles), so the two cannot drift.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assetKey, svgImageCheck } from "../src/dom-shared.ts";
import { MAX_SVG_DEPTH, svgImageHrefs, svgIntrinsicSize } from "../src/svg-image.ts";

interface Rules {
  readonly size: ({ readonly svg: string; readonly size: [number, number] } | { readonly svg: string; readonly error: string })[];
  readonly cycles: { readonly files: Record<string, string>; readonly root: string; readonly cycle: string[] | null }[];
}

const rules = JSON.parse(
  readFileSync(new URL("../../../crates/oxtrope-compositor/testdata/svg-image-rules.json", import.meta.url), "utf8"),
) as Rules;
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

void test("the shared SVG image size cases: the intrinsic size, or the reason there is none", () => {
  for (const c of rules.size) {
    const got = svgIntrinsicSize(bytes(c.svg));
    if ("size" in c) {
      assert.ok(Array.isArray(got), `${c.svg}: ${String(got)}`);
      assert.ok(got.every((v, i) => Math.abs(v - (c.size[i] ?? NaN)) < 1e-9), `${c.svg}: ${got.join(" × ")}`);
    } else assert.equal(got, c.error, c.svg);
  }
});

/** A reader of `files` by their `asset://` addresses, resolved as the native resolver does. */
const reader = (files: Record<string, string>) => (href: string): Promise<Uint8Array> => {
  const rel = decodeURIComponent(href.replace(/^asset:\/\//, "")).split("/").filter((s) => s !== "" && s !== ".").join("/");
  const text = files[rel];
  return text === undefined ? Promise.reject(new Error(`no ${href}`)) : Promise.resolve(bytes(text));
};

void test("the shared SVG image cycle cases: code 1 naming the cycle, else no refusal", async () => {
  for (const [i, c] of rules.cycles.entries()) {
    const read = reader(c.files);
    const root = `asset://${c.root}`;
    const why = await svgImageCheck(read, root, await read(root));
    const want = c.cycle === null ? null : {
      code: 1,
      why: `draws itself through its <image> sources: ${c.cycle.map((n) => `asset://${n}`).join(" → ")}`,
    };
    assert.deepEqual(why, want, `case ${String(i)}`);
  }
});

void test("an asset:// <image> address the resolver refuses is code 1 in its wording, before it is read", async () => {
  const doc = (href: string): string => `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><image href="${href}"/></svg>`;
  const files: Record<string, string> = { "a.svg": "", "b.svg": doc("") };
  const reads: string[] = [];
  const read = (href: string): Promise<Uint8Array> => {
    reads.push(href);
    return reader(files)(href);
  };
  for (const [href, why] of [
    ["asset:////b.svg", 'asset path "//b.svg": absolute path'],
    ["asset://x/../a.svg", 'asset path "x/../a.svg": contains ..'],
    ["asset://a%00.svg", 'asset path "a%00.svg": contains \\0'],
    ["asset://a%2.svg", 'asset path "a%2.svg": bad encoding'],
  ] as const) {
    reads.length = 0;
    assert.deepEqual(await svgImageCheck(read, "asset://root.svg", bytes(doc(href))), { code: 1, why }, href);
    assert.deepEqual(reads, [], href);
  }
  // One leading `/` is stripped; `?` and `#` are part of the name, as natively.
  assert.equal(assetKey("asset:///b.svg"), "asset://b.svg");
  assert.equal(assetKey("asset://a?x#y.svg"), "asset://a?x#y.svg");
});

void test("SVG images nest at most MAX_SVG_DEPTH deep; a source without a size or a resolved image is code 1", async () => {
  const files: Record<string, string> = {};
  const doc = (inner: string): string => `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4">${inner}</svg>`;
  for (let i = 0; i <= MAX_SVG_DEPTH; i++)
    files[`n${String(i)}.svg`] = doc(i === MAX_SVG_DEPTH ? "" : `<image href="asset://n${String(i + 1)}.svg"/>`);
  files["nosize.svg"] = '<svg xmlns="http://www.w3.org/2000/svg"/>';
  files["outer.svg"] = doc('<image href="asset://nosize.svg"/>');
  files["relative.svg"] = doc('<image href="quad.png"/>');
  const read = reader(files);
  const check = async (name: string) => svgImageCheck(read, `asset://${name}`, await read(`asset://${name}`));
  assert.equal(await check("n1.svg"), null);
  assert.deepEqual(await check("n0.svg"), { code: 1, why: `is nested more than ${String(MAX_SVG_DEPTH)} SVG images deep` });
  assert.deepEqual(await check("outer.svg"), {
    code: 1, why: "SVG image asset://nosize.svg: has no size: give its root an absolute width and height, or a viewBox",
  });
  assert.deepEqual(await check("relative.svg"), { code: 1, why: '<image href="quad.png"> has no resolved image' });
});

void test("the <image> references of an SVG file: SVG namespace, plain href over xlink:href, in order, each once, a DTD allowed", () => {
  const svg = '<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd"><svg xmlns="http://www.w3.org/2000/svg" ' +
    'xmlns:xlink="http://www.w3.org/1999/xlink"><!-- <image href="asset://comment.png"/> -->' +
    '<image xlink:href="asset://b.png" href="asset://a.png"/><filter><feImage xlink:href="asset://c.png"/></filter>' +
    '<image href="#own"/><image href="asset://a.png"/><x:image xmlns:x="urn:other" href="asset://other.png"/></svg>';
  assert.deepEqual(svgImageHrefs(bytes(svg)), ["asset://a.png", "asset://c.png"]);
  assert.deepEqual(svgImageHrefs(bytes('<!DOCTYPE svg [<!ENTITY e "x">]><svg xmlns="http://www.w3.org/2000/svg"><image href="asset://a.png"/></svg>')), []);
});
