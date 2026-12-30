// A town with its meshes, kept in the store `meshes`: a cold run builds and stores them, a warm one maps them. This file
// is the store's `codeDigest.entry`, so an edit here or in ./town.ts builds anew.
//
// An entry: `HEAD` 32-bit numbers (the magic, then the quads of each bucket), then for each bucket its attributes in the
// order of `ATTRIBUTES` and its index. Everything is 4 bytes wide, so the header's counts give every offset.
import { store, type Store } from "#engine";
import { ATTRIBUTES, BUCKETS, buildTown, meshTown, type Bucket, type Town, type TownSpec } from "./town.ts";

const MAGIC = 0x4e573354;
const HEAD = 16;

export interface StoredTown {
  readonly town: Town;
  readonly buckets: readonly Bucket[];
  /** Whether this run built the meshes or found them in the store. */
  readonly how: "built" | "read";
  /** Unmaps the entry: only once nothing draws its arrays any more. */
  readonly release: () => void;
}

const decode = (buf: ArrayBuffer): Bucket[] => {
  const head = new Uint32Array(buf, 0, HEAD);
  if (head[0] !== MAGIC) throw new Error("heavy3d: not a mesh entry");
  let at = HEAD * 4;
  return BUCKETS.map((kind, i) => {
    const quads = head[1 + i] ?? 0;
    const attributes = ATTRIBUTES.map(([, n]) => {
      const view = new Float32Array(buf, at, quads * 4 * n);
      at += view.byteLength;
      return view;
    });
    const index = new Uint32Array(buf, at, quads * 6);
    at += index.byteLength;
    return { kind, quads, attributes, index };
  });
};

/** Meshes the town into the store. The built arrays end with this call: the caller reads them back as mapped pages. */
const build = async (into: Store, key: string, town: Town): Promise<void> => {
  const buckets = meshTown(town);
  const head = new Uint32Array(HEAD);
  head.set([MAGIC, ...buckets.map((b) => b.quads)]);
  await into.put(key, [head, ...buckets.flatMap((b) => [...b.attributes, b.index])]);
};

export async function loadTown(spec: TownSpec): Promise<StoredTown> {
  const meshes = store("meshes");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([meshes.version, spec])));
  const key = Buffer.from(digest).toString("hex");
  // The cells and the light are made in every run: the cars read them.
  const town = buildTown(spec);
  let how: StoredTown["how"] = "read";
  let buf = await meshes.get(key);
  if (buf === null) {
    how = "built";
    await build(meshes, key, town);
    buf = await meshes.get(key);
  }
  if (buf === null) throw new Error("heavy3d: the store lost the entry it was given");
  const mapped = buf;
  return { town, buckets: decode(mapped), how, release: () => { meshes.release(mapped); } };
}
