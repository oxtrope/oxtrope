// The WebGL2 conformance subset: the pages of `subset.txt`, from the Khronos WebGL
// repository at the commit of scripts/webgl/webgl-cts.json, each on a fresh `Still` session's context, must finish with
// every check passed (the selection and the pages left out, by reason: subset.txt's header). The test files
// test/webgl-cts-<n>.test.ts each run one shard.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { RenderSession } from "../../native/index.js";
import { type PageResult, runPage, testsRoot } from "./harness.ts";

const repo = new URL("../../../../", import.meta.url).pathname;
const pin = JSON.parse(readFileSync(join(repo, "scripts/webgl/webgl-cts.json"), "utf8")) as { commit: string };
const checkout = process.env.OXTROPE_WEBGL_CTS ?? join(homedir(), ".cache/oxtrope-webgl-cts", pin.commit);
const root = testsRoot(checkout);
const lines = readFileSync(new URL("./subset.txt", import.meta.url), "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l !== "" && !l.startsWith("#"));
/** The pages of the subset, in its order. */
const subset = lines.map((l) => l.replace(/ timed$/, ""));
/** Pages whose check is a throughput ratio the machine's load moves (subset.txt, "Timed pages"): skipped in `npm test`
 * with that reason, run by `npm run test:timed` (`OXTROPE_TIMED=1`) alone on a quiet machine. */
const timedPages = new Set(lines.filter((l) => l.endsWith(" timed")).map((l) => l.replace(/ timed$/, "")));
const runTimed = process.env.OXTROPE_TIMED === "1";

const dir = mkdtempSync(join(tmpdir(), "ox-webgl-cts-"));
after(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The test file of shard `index` of `count`: the checkout check, then every `count`-th page of the subset from
 * `index` (the shards run as separate test files, so in parallel processes; one GPU session per process). */
export function ctsShard(index: number, count: number): void {
  void test("the WebGL conformance checkout is present", () => {
    assert.ok(existsSync(root), `no WebGL conformance suite at ${checkout}: run scripts/webgl/fetch-webgl-cts.sh`);
  });
  for (const page of subset.filter((_, i) => i % count === index)) {
    shardPage(page);
  }
}

function shardPage(page: string): void {
  const timed = timedPages.has(page);
  // Under `npm run test:timed` a missing checkout fails the page (the check below), so the timed run cannot pass without
  // running it.
  const skip = timed && !runTimed ? "a throughput ratio the machine's load moves: npm run test:timed, alone on a quiet machine"
    : !existsSync(root) && !(timed && runTimed);
  void test(`${timed ? "timed: " : ""}CTS ${page}`, { skip }, async () => {
    assert.ok(existsSync(root), `no WebGL conformance suite at ${checkout}: run scripts/webgl/fetch-webgl-cts.sh`);
    const r = await runFresh(page);
    assert.deepEqual(r.failed, [], `${page}: ${String(r.failed.length)} failed checks`);
    assert.ok(r.finished, `${page} did not finish`);
    assert.ok(r.passed > 0, `${page} ran no checks`);
  });
}

/** `page` on a fresh `Still` session's context. */
async function runFresh(page: string): Promise<PageResult> {
  const session = RenderSession.create({
    mode: "Still", public_dir: dir, public_overrides: [], stores: [], font_dirs: [], render_slots: 1,
    shader_cache_dir: join(dir, "shaders"),
  });
  session.configure(
    { width: 8, height: 8, fps: 30, total_frames: 1 },
    { path: join(dir, "x.png"), kind: "Png", encode_preset: "Final", transparent: false, scale: 1 },
  );
  try {
    return await runPage(root, page, session);
  } finally {
    session.abort();
  }
}

/** The text of a page and of the scripts it loads from the checkout, for choosing pages that may call a method. */
const sourceOf = (page: string): { own: string; all: string } => {
  const own = readFileSync(join(root, page), "utf8");
  let all = own;
  for (const m of own.matchAll(/<script[^>]*\ssrc\s*=\s*["']([^"']+)["']/g)) {
    const file = join(root, dirname(page), m[1] ?? "");
    if (existsSync(file)) all += readFileSync(file, "utf8");
  }
  return { own, all };
};

/**
 * The coverage of real renders: every method of `r186-calls.txt` (the calls of three.js r186 in
 * `--gl-trace` logs) is called on a page of the subset that passes. For each method not yet seen, the subset's pages
 * that name it are run, those naming it in their own text first, until one calls it; each page run passes in full.
 * A method no page of the subset calls is covered by a spec case of webgl.test.ts instead, named in `BY_SPEC_CASE`.
 */
export function ctsCoverage(): void {
  /** The r186 methods no WebGL 2.0.1 page of the subset calls, and the webgl.test.ts test covering each: the
   * suite calls `blendEquationSeparate` only in WebGL 1 pages, in `context-lost.html` (a `<video>`) and in
   * `oes-draw-buffers-indexed.html` (an extension outside the fixed list). */
  const BY_SPEC_CASE: Readonly<Record<string, string>> = {
    blendEquationSeparate: "blendEquationSeparate: its state, its enums and a draw (the r186 call no subset page makes)",
  };
  void test("the WebGL conformance subset calls every method of the r186 renders on a passing page", { skip: !existsSync(root) }, async () => {
    const methods = readFileSync(new URL("./r186-calls.txt", import.meta.url), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("method "))
      .map((l) => l.slice("method ".length));
    assert.ok(methods.length > 0);
    // The timed pages are not run here: under load they fail for their throughput, not for a call.
    const pages = subset.filter((page) => !timedPages.has(page));
    const sources = new Map(pages.map((page) => [page, sourceOf(page)]));
    const covered = new Map<string, string>();
    const run = new Set<string>();
    for (const method of methods) {
      if (covered.has(method)) continue;
      const call = new RegExp(`\\.${method}\\s*\\(`);
      const named = pages.filter((page) => call.test(sources.get(page)?.all ?? ""));
      const ordered = [...named.filter((page) => call.test(sources.get(page)?.own ?? "")), ...named.filter((page) => !call.test(sources.get(page)?.own ?? ""))];
      for (const page of ordered) {
        if (run.has(page)) continue;
        run.add(page);
        const r = await runFresh(page);
        assert.deepEqual(r.failed, [], `${page}: ${String(r.failed.length)} failed checks`);
        assert.ok(r.finished, `${page} did not finish`);
        for (const c of r.calls) if (!covered.has(c)) covered.set(c, page);
        if (covered.has(method)) break;
      }
    }
    const missing = methods.filter((m) => !covered.has(m));
    assert.deepEqual(missing, Object.keys(BY_SPEC_CASE).filter((m) => methods.includes(m)),
      `methods of r186-calls.txt no subset page calls (${String(run.size)} pages run)`);
    const spec = readFileSync(new URL("../webgl.test.ts", import.meta.url), "utf8");
    for (const name of Object.values(BY_SPEC_CASE)) assert.ok(spec.includes(`void test(${JSON.stringify(name)}`), name);
  });
}
