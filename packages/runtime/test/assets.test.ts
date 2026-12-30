// `AssetResolver` and `store(name)` through `mmap` in a NoGpu session (`resolve_asset`, `read_asset`, `store_*`): the
// path resolver and the file store.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { RenderSession, type SessionConfig } from "../native/index.js";
import { installStores, store } from "../src/node/store.ts";
import { staticFile } from "../src/index.ts";
import { sceneUrl } from "../src/node/urls.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ox-assets-")));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

let n = 0;
/** A fresh library, overlay and store: `storeDir` as configured, `meshes` the store's own folder in it. */
const fixture = (): { lib: string; shots: string; storeDir: string; meshes: string; config: SessionConfig } => {
  const dir = join(root, String(n++));
  const lib = join(dir, "library");
  const shots = join(dir, "renders/shots");
  const storeDir = join(dir, "cache/meshes");
  const meshes = join(storeDir, "oxtrope-store");
  mkdirSync(join(lib, "tex"), { recursive: true });
  mkdirSync(shots, { recursive: true });
  writeFileSync(join(lib, "tex/a b.png"), "library a");
  writeFileSync(join(shots, "1.png"), "overlay 1");
  const config: SessionConfig = {
    mode: "NoGpu",
    public_dir: lib,
    public_overrides: [{ prefix: "experiments/foo/shots/", dir: shots }],
    stores: [{ name: "meshes", dir: storeDir, max_bytes: 1 << 20 }],
    font_dirs: [],
    render_slots: 1,
  };
  return { lib, shots, storeDir, meshes, config };
};

const thrown = (fn: () => unknown): { code?: unknown; message?: unknown } => {
  try {
    fn();
  } catch (err) {
    return err as { code?: unknown; message?: unknown };
  }
  throw new Error("no error");
};

const rejection = async (p: Promise<unknown>): Promise<{ code?: unknown }> => {
  try {
    await p;
  } catch (err) {
    return err as { code?: unknown };
  }
  throw new Error("resolved");
};

const text = (buf: ArrayBuffer): string => Buffer.from(buf).toString();

/** How many path segments `fn` encodes. */
const encodings = (fn: () => void): number => {
  const encode = globalThis.encodeURIComponent;
  let count = 0;
  globalThis.encodeURIComponent = (text) => {
    count++;
    return encode(text);
  };
  try {
    fn();
  } finally {
    globalThis.encodeURIComponent = encode;
  }
  return count;
};

void test("staticFile: the first and the repeated call give the same address, each segment encoded", () => {
  const addresses = {
    "a.png": "asset://a.png",
    "tex/deep/a b.png": "asset://tex/deep/a%20b.png",
    "zażółć/日本.png": "asset://za%C5%BC%C3%B3%C5%82%C4%87/%E6%97%A5%E6%9C%AC.png",
    "a#1?b=c%20.png": "asset://a%231%3Fb%3Dc%2520.png",
    "/a//b/": "asset:///a//b/",
    "": "asset://",
    "__proto__": "asset://__proto__",
  };
  for (const [path, address] of Object.entries(addresses)) {
    assert.equal(staticFile(path), address, path);
    assert.equal(staticFile(path), address, path);
  }
});

void test("staticFile: a path is encoded once, also when its string is built anew; a refused one is not remembered", () => {
  const ask = (i: number): string => staticFile(["once", `${String(i)} x.png`].join("/"));
  assert.equal(encodings(() => { for (let i = 0; i < 100; i++) ask(i % 25); }), 25 * 2);
  assert.equal(encodings(() => { for (let i = 0; i < 100; i++) ask(i % 25); }), 0);
  for (let i = 0; i < 2; i++) {
    assert.equal(encodings(() => { assert.throws(() => staticFile("\ud800.png"), { name: "URIError", message: "URI malformed" }); }), 1);
  }
});

void test("staticFile: a film of 50,000 different paths leaves only a bounded number remembered", () => {
  const total = 50_000, path = (i: number): string => `sequence-${String(i)}.png`;
  for (let i = 0; i < total; i++) staticFile(path(i));
  const again = encodings(() => { for (let i = total - 1; i >= 0; i--) assert.equal(staticFile(path(i)), `asset://${path(i)}`); });
  assert.ok(total - again <= 4096, `${String(total - again)} paths were still remembered`);
});

void test("resolve_asset: percent-decoded, overlay first, then the library; bad paths are OX_SCENE", () => {
  const { lib, shots, config } = fixture();
  const session = RenderSession.create(config);
  assert.equal(session.resolve_asset("tex/a%20b.png"), join(lib, "tex/a b.png"));
  assert.equal(session.resolve_asset("/tex/a%20b.png"), join(lib, "tex/a b.png"));
  assert.equal(session.resolve_asset("experiments/foo/shots/1.png"), join(shots, "1.png"));
  for (const bad of ["../x", "a/%2E%2E/%2E%2E/x", "//etc/passwd", "a%00b", "%zz"]) {
    assert.equal(thrown(() => session.resolve_asset(bad)).code, "OX_SCENE", bad);
  }
  session.abort();
});

void test("a missing public dir is OX_USAGE at create", () => {
  const { config } = fixture();
  assert.equal(thrown(() => RenderSession.create({ ...config, public_dir: join(root, "nope") })).code, "OX_USAGE");
});

void test("read_asset reads through the resolver; a missing file or a directory is OX_SCENE", async () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  const bytes = await session.read_asset("experiments/foo/shots/1.png");
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(Buffer.from(bytes).toString(), "overlay 1");
  assert.equal((await rejection(session.read_asset("tex/missing.png"))).code, "OX_SCENE");
  assert.equal((await rejection(session.read_asset("tex"))).code, "OX_SCENE");
  assert.equal(thrown(() => session.read_asset("../x")).code, "OX_SCENE");
  session.abort();
  assert.equal(thrown(() => session.read_asset("tex/a%20b.png")).code, "OX_USAGE");
});

void test("a read_asset task finishing after abort() rejects with the sticky error", async () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  const reading = session.read_asset("tex/a%20b.png");
  session.abort();
  const err = await rejection(reading);
  assert.equal(err.code, "OX_USAGE");
});

void test("store_put writes atomically; store_get maps the file, null without one", () => {
  const { meshes, config } = fixture();
  const session = RenderSession.create(config);
  assert.equal(session.store_get("meshes", "k"), null);
  session.store_put("meshes", "k", [Buffer.from("MCM1"), new Uint8Array([1, 2, 3])]);
  assert.deepEqual([...readFileSync(join(meshes, "k"))], [77, 67, 77, 49, 1, 2, 3]);
  assert.deepEqual(readdirSync(join(meshes, ".oxtrope-tmp")), [], "no temporary file left");
  const buf = session.store_get("meshes", "k");
  assert.ok(buf instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(buf)], [77, 67, 77, 49, 1, 2, 3]);
  session.abort();
});

void test("a mapping is copy-on-write: writes through a view never reach the file", () => {
  const { meshes, config } = fixture();
  const session = RenderSession.create(config);
  session.store_put("meshes", "k", [Buffer.from("abcd")]);
  const buf = session.store_get("meshes", "k");
  assert.ok(buf);
  new Uint8Array(buf)[0] = 0x58; // "X"
  assert.equal(text(buf), "Xbcd");
  assert.equal(readFileSync(join(meshes, "k"), "utf8"), "abcd");
  const again = session.store_get("meshes", "k");
  assert.ok(again);
  assert.equal(text(again), "abcd", "a second mapping sees the file");
  session.abort();
});

void test("an empty file is an empty ArrayBuffer (no mmap)", () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  session.store_put("meshes", "empty", []);
  const buf = session.store_get("meshes", "empty");
  assert.ok(buf instanceof ArrayBuffer);
  assert.equal(buf.byteLength, 0);
  session.store_release(buf);
  session.abort();
});

void test("store_release detaches the buffer (views get byteLength 0); twice is a no-op", () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  session.store_put("meshes", "k", [new Uint8Array(4096).fill(7)]);
  const buf = session.store_get("meshes", "k");
  assert.ok(buf);
  const view = new Float32Array(buf, 16, 8);
  assert.equal(view.byteLength, 32);
  session.store_release(buf);
  assert.equal(buf.byteLength, 0);
  assert.equal(view.byteLength, 0);
  assert.ok(buf.detached);
  session.store_release(buf);
  // A buffer that is not a tracked mapping (here a plain one; also the copy a runtime without
  // external buffers gets) is a no-op and stays attached.
  const plain = new ArrayBuffer(8);
  session.store_release(plain);
  assert.equal(plain.byteLength, 8);
  session.abort();
});

void test("unknown store and bad keys are OX_SCENE", () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  assert.equal(thrown(() => session.store_get("nope", "k")).code, "OX_SCENE");
  assert.equal(thrown(() => { session.store_put("nope", "k", []); }).code, "OX_SCENE");
  for (const key of ["", "a/b", "..", ".lock", "a\0b"]) {
    assert.equal(thrown(() => session.store_get("meshes", key)).code, "OX_SCENE", key);
  }
  session.abort();
});

void test("abort detaches the remaining mappings; later store calls throw the sticky error", () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  session.store_put("meshes", "a", [Buffer.from("aaaa")]);
  session.store_put("meshes", "b", [Buffer.from("bbbb")]);
  const a = session.store_get("meshes", "a");
  const b = session.store_get("meshes", "b");
  assert.ok(a && b);
  session.store_release(a);
  session.abort();
  assert.ok(a.detached && b.detached);
  assert.equal(thrown(() => session.store_get("meshes", "a")).code, "OX_USAGE");
});

void test("finish detaches the remaining mappings", async () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  session.store_put("meshes", "a", [Buffer.from("aaaa")]);
  const a = session.store_get("meshes", "a");
  assert.ok(a);
  const finishing = session.finish();
  assert.equal(thrown(() => session.store_get("meshes", "a")).code, "OX_USAGE");
  await finishing;
  assert.ok(a.detached);
});

void test("store calls work while a read_asset task is pending", async () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  const reading = session.read_asset("tex/a%20b.png");
  session.store_put("meshes", "k", [Buffer.from("x")]);
  const buf = session.store_get("meshes", "k");
  assert.ok(buf);
  session.store_release(buf);
  assert.equal(Buffer.from(await reading).toString(), "library a");
  session.abort();
});

void test("a collected session never unmaps under a live buffer (the buffer's finalizer does)", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const { config } = fixture();
  const state = { collected: false };
  const registry = new FinalizationRegistry(() => {
    state.collected = true;
  });
  const buf = (() => {
    const session = RenderSession.create(config);
    registry.register(session, undefined);
    session.store_put("meshes", "k", [Buffer.from("live")]);
    return session.store_get("meshes", "k");
  })();
  assert.ok(buf);
  for (let i = 0; i < 50 && !state.collected; i++) {
    gc();
    await new Promise((r) => setImmediate(r));
  }
  assert.ok(state.collected, "the session object was collected");
  assert.equal(text(buf), "live");
  assert.equal(buf.detached, false);
});

void test("store_get sets mtime (prune order); prune past max_bytes keeps the newest", () => {
  const { storeDir, meshes, config } = fixture();
  const session = RenderSession.create({ ...config, stores: [{ name: "meshes", dir: storeDir, max_bytes: 8 }] });
  session.store_put("meshes", "old", [Buffer.from("1234")]);
  session.store_put("meshes", "new", [Buffer.from("5678")]);
  const newBuf = session.store_get("meshes", "new");
  assert.ok(newBuf);
  const before = statSync(join(meshes, "old")).mtimeMs;
  const buf = session.store_get("meshes", "old");
  assert.ok(buf);
  assert.ok(statSync(join(meshes, "old")).mtimeMs >= before);
  session.store_put("meshes", "third", [Buffer.from("1234")]);
  const names = readdirSync(meshes).filter((f) => !f.startsWith(".")).sort();
  assert.deepEqual(names, ["old", "third"], "the read made `old` newer than `new`");
  assert.equal(text(newBuf), "5678", "a pruned file stays readable through its mapping");
  session.abort();
});

void test("an oversized put is OX_USAGE before any write: the store keeps its files, old keys readable", () => {
  const { storeDir, meshes, config } = fixture();
  const session = RenderSession.create({ ...config, stores: [{ name: "meshes", dir: storeDir, max_bytes: 8 }] });
  session.store_put("meshes", "a", [Buffer.from("aaaa")]);
  session.store_put("meshes", "b", [Buffer.from("bbbb")]);
  const err = thrown(() => {
    session.store_put("meshes", "big", [Buffer.from("12345"), Buffer.from("6789")]);
  });
  assert.equal(err.code, "OX_USAGE");
  for (const part of ['"meshes"', '"big"', "9 bytes", "maxBytes 8", "raise maxBytes"])
    assert.ok(String(err.message).includes(part), `${String(err.message)} names ${part}`);
  assert.deepEqual(readdirSync(meshes).filter((f) => !f.startsWith(".")).sort(), ["a", "b"]);
  assert.deepEqual(readdirSync(join(meshes, ".oxtrope-tmp")), []);
  for (const key of ["a", "b"]) {
    const buf = session.store_get("meshes", key);
    assert.ok(buf);
    assert.equal(text(buf), key.repeat(4));
  }
  session.abort();
});

void test("a put near max_bytes keeps the new key readable while older keys are pruned", () => {
  const { storeDir, meshes, config } = fixture();
  const session = RenderSession.create({ ...config, stores: [{ name: "meshes", dir: storeDir, max_bytes: 10 }] });
  session.store_put("meshes", "a", [Buffer.from("aaaa")]);
  session.store_put("meshes", "b", [Buffer.from("bbbb")]);
  // Older keys whose mtime is ahead of the new file (a read elsewhere, a clock step): still pruned first.
  const ahead = Date.now() / 1000 + 100;
  for (const key of ["a", "b"]) utimesSync(join(meshes, key), ahead, ahead);
  session.store_put("meshes", "near", [Buffer.from("1234567"), Buffer.from("8")]);
  const near = session.store_get("meshes", "near");
  assert.ok(near);
  assert.equal(text(near), "12345678");
  assert.equal(session.store_get("meshes", "a"), null);
  assert.equal(session.store_get("meshes", "b"), null);
  session.abort();
});

void test("max_bytes 0 in a SessionConfig is OX_USAGE (an integer >= 1)", () => {
  const { storeDir, config } = fixture();
  const err = thrown(() => RenderSession.create({ ...config, stores: [{ name: "meshes", dir: storeDir, max_bytes: 0 }] }));
  assert.equal(err.code, "OX_USAGE");
});

void test("store(name): version, get/put/release over the session; ArrayBufferView parts without a copy", async () => {
  const { config } = fixture();
  const session = RenderSession.create(config);
  assert.equal(thrown(() => store("meshes")).code, "OX_USAGE", "before the host installs the stores");
  installStores(session, new Map([["meshes", "v1"]]));
  const meshes = store("meshes");
  assert.equal(meshes.version, "v1");
  assert.equal(await meshes.get("k"), null);
  const floats = new Float32Array([1, 2, 3, 4]);
  await meshes.put("k", [new Uint16Array([0x4241]), floats.subarray(1, 3)]);
  const buf = await meshes.get("k");
  assert.ok(buf);
  assert.deepEqual([...new Uint8Array(buf, 0, 2)], [0x41, 0x42]);
  assert.deepEqual([...new Float32Array(buf.slice(2))], [2, 3]);
  // Calls keep their order, awaited or not.
  const before = meshes.get("one");
  await meshes.put("one", new Uint8Array([9]));
  assert.equal(await before, null);
  const one = await meshes.get("one");
  assert.ok(one);
  assert.deepEqual([...new Uint8Array(one)], [9]);
  meshes.release(buf);
  assert.ok(buf.detached);
  assert.equal(thrown(() => store("other")).code, "OX_SCENE");
  // Over `max_bytes` (1 MiB here): the runtime promise rejects with OX_USAGE.
  assert.equal((await rejection(meshes.put("big", new Uint8Array((1 << 20) + 1)))).code, "OX_USAGE");
  assert.equal(await meshes.get("big"), null);
  assert.equal((await rejection(meshes.get("../x"))).code, "OX_SCENE");
  session.abort();
});

void test("staticFile → asset:// → AssetResolver round trip; staticFile needs no session", async () => {
  // no RenderSession exists yet: staticFile is a pure path function
  assert.equal(staticFile("tex/a b.png"), "asset://tex/a%20b.png");
  assert.equal(staticFile("shared/3d/x.glb"), "asset://shared/3d/x.glb");
  const { lib, config } = fixture();
  const names = ["a b.png", "100% #1?.png", "zażółć,(x)&y+z=1;@!.png", "ünï ☃.json"];
  for (const name of names) writeFileSync(join(lib, "tex", name), `bytes of ${name}`);
  const session = RenderSession.create(config);
  for (const name of names) {
    const url = staticFile(`tex/${name}`);
    // Through the scene URL resolver every reader uses: WHATWG parse, the path unchanged.
    const resolved = sceneUrl(url);
    assert.ok(resolved.scheme === "asset", url);
    const rel = resolved.rel;
    assert.equal(rel.split("/").length, 2, url); // a `/` in a name stays inside its segment
    assert.equal(session.resolve_asset(rel), join(lib, "tex", name), url);
    assert.equal(text((await session.read_asset(rel)).buffer as ArrayBuffer), `bytes of ${name}`, url);
  }
  session.abort();
});
