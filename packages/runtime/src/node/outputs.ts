// The `run` host's writer of scene outputs: `writeOutput(relPath, data)` → `<out-dir>/<relPath>`, atomically (a
// temporary file in `<out-dir>/.oxtrope-tmp/<stem>.<pid>.<n>.tmp.<ext>`, `fsync`, `rename`), streamed from a `Blob`; at
// the end of a successful pass `<out-dir>/manifest.json` = `{ "files": string[] }` (sorted), itself written atomically.
//
// Failures: no `--out-dir`, a bad path or data = `OX_USAGE` (exit code 2); a file system error = `OX_IO` (exit code 4).
// Each fails the run (`reportFatal`) even if the scene catches the rejection, so a scene's own error handling (an
// `<item>/error` file) cannot turn a lost output into a complete pass. A failed pass writes no manifest, and the stale
// one of an earlier run is removed before the first frame or the first write: a manifest means the pass that wrote those
// files completed. A `manifest.json` no run wrote is `OX_USAGE` when the out-dir is opened, before any change to it.
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { Readable } from "node:stream";
import { getSystemErrorMessage } from "node:util";
import { OxtropeError, ioError, usageError } from "../core/errors.ts";
import { MANIFEST, TMP_DIR, checkOutputPath, type OutputData, type OutputSink } from "../core/outputs.ts";
import { track } from "../core/readiness.ts";
import { reportFatal } from "./stages.ts";

export { TMP_DIR } from "../core/outputs.ts";

export interface Outputs {
  /** The writer `installRuntime` gives `writeOutput`. */
  readonly sink: OutputSink;
  /** The run's arguments are checked: the manifest of an earlier run goes. A write before it does the same. */
  readonly begin: () => Promise<void>;
  /**
   * The end of a successful pass: waits for every write, throws the first failure, then writes `manifest.json`
   * and returns its `files`. Without an out-dir: no manifest (and any write already failed the run).
   */
  finish(): Promise<readonly string[]>;
  /** A failed pass: waits for the writes in flight (each removes its temporary file); no manifest. */
  settle(): Promise<void>;
}

/** A file system error as `OX_IO`; an `OX_*` error passes through. */
function asIo(path: string, err: unknown): unknown {
  if (err instanceof OxtropeError) return err;
  const e = err as { code?: unknown; errno?: unknown; message?: unknown };
  const detail = typeof e.code === "string" && typeof e.errno === "number"
    ? `${e.code}: ${getSystemErrorMessage(e.errno)}`
    : String(e.message ?? err);
  return ioError(path, detail);
}

/** The temporary name of `name`: `<stem>.<pid>.<n>.tmp.<ext>`, `<ext>` without a dot (`bin` if none). */
let next = 0;
function tempName(name: string): string {
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 && dot < name.length - 1 ? [name.slice(0, dot), name.slice(dot + 1)] : [name, "bin"];
  return `${stem}.${String(process.pid)}.${String(next++)}.tmp.${ext}`;
}

const TEMP = /\.(\d+)\.\d+\.tmp\.[^.]+$/;

/** Whether `pid` runs (`EPERM`: it runs under another user). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: unknown }).code === "EPERM";
  }
}

/**
 * Startup cleanup of temporary files. Node has no `flock`, so a writer's liveness is told by the `<pid>` in the name. A
 * file is removed only when that pid no longer runs; a live or reused pid keeps it (the safe direction: at worst an
 * orphan stays).
 */
async function removeAbandoned(tmpDir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(tmpDir);
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return;
    throw asIo(tmpDir, err);
  }
  for (const name of names) {
    const pid = TEMP.exec(name)?.[1];
    if (pid !== undefined && Number(pid) !== process.pid && !alive(Number(pid)))
      await rm(join(tmpDir, name), { force: true }).catch((err: unknown) => { throw asIo(join(tmpDir, name), err); });
  }
}

/** Removes the temporary directory once it is empty (another writer may still use it). */
async function removeTmpDirIfEmpty(tmpDir: string): Promise<void> {
  try {
    await rmdir(tmpDir);
  } catch {
    // not empty, or gone
  }
}

/** Whether `text` is what `finish` writes: an object whose only key is `files`, a list of strings. */
function isManifest(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof value !== "object" || value === null || Object.keys(value).join() !== "files") return false;
  const { files } = value as { files: unknown };
  return Array.isArray(files) && files.every((f) => typeof f === "string");
}

/** Throws `OX_USAGE` when `<dir>/manifest.json` exists and no run wrote it (a symlink too: a run makes none). */
async function refuseForeignManifest(dir: string): Promise<void> {
  const path = join(dir, MANIFEST);
  let ours: boolean;
  try {
    ours = (await lstat(path)).isFile() && isManifest(await readFile(path, "utf8"));
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return;
    throw asIo(path, err);
  }
  if (!ours)
    throw usageError(`${path} was not written by oxtrope, and a run with --out-dir replaces the ${MANIFEST} there; name another folder in --out-dir`);
}

/** What a write takes: bytes, a `Blob` (streamed) or another object with the `Blob` reading method (read whole). */
type Bytes = Uint8Array | Blob | { readonly arrayBuffer: () => unknown };

function checkData(relPath: string, data: unknown): Bytes {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (data instanceof Blob) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  // `OutputData`'s blob member is structural (`size`, `type`, `arrayBuffer()`; core/ has no DOM `Blob`): any object
  // whose `arrayBuffer` is a function is read through it.
  if (typeof data === "object" && data !== null && typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function")
    return data as { readonly arrayBuffer: () => unknown };
  throw usageError(`writeOutput(${JSON.stringify(relPath)}): the data must be bytes or a string, got ${data === null ? "null" : typeof data}`);
}

/** The bytes of a blob-like object: its `arrayBuffer()` must give an `ArrayBuffer` (code 2 otherwise). */
async function readBlobLike(relPath: string, data: { readonly arrayBuffer: () => unknown }): Promise<Uint8Array> {
  const buffer = await data.arrayBuffer();
  if (!(buffer instanceof ArrayBuffer))
    throw usageError(`writeOutput(${JSON.stringify(relPath)}): the data's arrayBuffer() must give an ArrayBuffer`);
  return new Uint8Array(buffer);
}

/** How many times a write makes the temporary directory again when another process removed it (as `LOCK_ATTEMPTS`, temp.rs). */
const TMP_ATTEMPTS = 100;
/**
 * What `mkdir` and `open` give when the directory goes or comes back in between (APFS: `EINVAL` too). The same code
 * from a lasting cause, such as a file in the directory's place, is thrown after the last attempt.
 */
const TMP_RACE = new Set<unknown>(["ENOENT", "EINVAL", "EEXIST", "ENOTDIR"]);

/**
 * Makes `tmpDir` and creates `tmp` in it. Another writer of the same directory removes `tmpDir` whenever it is empty
 * (`remove_dir_if_empty` in crates/oxtrope-core/src/temp.rs, the launcher, `removeTmpDirIfEmpty`), also between the
 * two calls; once `tmp` exists it stays.
 */
async function createTemp(tmpDir: string, tmp: string): Promise<FileHandle> {
  for (let attempt = 1; ; attempt++) {
    try {
      await mkdir(tmpDir, { recursive: true });
      return await open(tmp, "wx");
    } catch (err) {
      if (attempt === TMP_ATTEMPTS || !TMP_RACE.has((err as { code?: unknown }).code)) throw err;
    }
  }
}

/** Removes a failed write's temporary file; the write's own error counts, not this one's (`ENOTDIR`: no such directory). */
async function removeTemp(tmp: string): Promise<void> {
  await rm(tmp, { force: true }).catch(() => undefined);
}

/**
 * Writes `bytes` to `<dir>/<relPath>` through a temporary file in `<dir>/.oxtrope-tmp/`; the parent directories
 * are made and must resolve inside `dir` (a symlink does not lead out of it). On failure the temporary file is
 * removed and the target is untouched.
 */
async function writeAtomic(dir: string, relPath: string, bytes: Uint8Array | Blob): Promise<void> {
  const target = join(dir, relPath);
  const parent = dirname(target);
  try {
    await mkdir(parent, { recursive: true });
  } catch (err) {
    throw asIo(parent, err);
  }
  const real = await realpath(parent).catch((err: unknown) => { throw asIo(parent, err); });
  if (real !== dir && !real.startsWith(dir + sep))
    throw usageError(`writeOutput(${JSON.stringify(relPath)}): ${parent} resolves to ${real}, outside the out-dir`);
  const tmpDir = join(dir, TMP_DIR);
  const tmp = join(tmpDir, tempName(basename(relPath)));
  try {
    const file = await createTemp(tmpDir, tmp);
    try {
      if (bytes instanceof Blob) {
        // Streamed: the Blob's chunks go to the file as they come.
        for await (const chunk of Readable.fromWeb(bytes.stream())) await file.write(chunk as Uint8Array);
      } else {
        await file.writeFile(bytes);
      }
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (err) {
    await removeTemp(tmp);
    throw asIo(tmp, err);
  }
  try {
    await rename(tmp, target);
  } catch (err) {
    await removeTemp(tmp);
    throw asIo(target, err);
  }
}

/**
 * Opens the out-dir of a `run` (`--out-dir`): refuses one with a `manifest.json` no run wrote, makes it and removes the
 * temporary files of dead processes. `undefined` = a run without `--out-dir`: every `writeOutput` is `OX_USAGE`.
 */
export async function openOutputs(outDir: string | undefined): Promise<Outputs> {
  let dir: string | undefined;
  if (outDir !== undefined) {
    try {
      await mkdir(outDir, { recursive: true });
      dir = await realpath(outDir);
    } catch (err) {
      throw asIo(outDir, err);
    }
    await refuseForeignManifest(dir);
    await removeAbandoned(join(dir, TMP_DIR));
    await removeTmpDirIfEmpty(join(dir, TMP_DIR));
  }

  const files = new Set<string>();
  const inFlight = new Set<Promise<void>>();
  /** The last write of each path: the next one waits for it, so writes land in call order. */
  const lastWrite = new Map<string, Promise<void>>();
  let failure: { readonly error: unknown } | undefined;

  let begun: Promise<void> | undefined;
  const begin = (): Promise<void> => (begun ??= (async () => {
    if (dir === undefined) return;
    await refuseForeignManifest(dir);
    const path = join(dir, MANIFEST);
    await rm(path, { force: true }).catch((err: unknown) => { throw asIo(path, err); });
  })());

  const write = async (relPath: string, data: OutputData, previous: Promise<void> | undefined): Promise<void> => {
    checkOutputPath(relPath);
    const checked = checkData(relPath, data);
    if (dir === undefined) throw usageError(`writeOutput(${JSON.stringify(relPath)}): this run has no --out-dir`);
    const bytes = checked instanceof Uint8Array || checked instanceof Blob ? checked : await readBlobLike(relPath, checked);
    await begin();
    await previous;
    await writeAtomic(dir, relPath, bytes);
    files.add(relPath);
  };

  const sink: OutputSink = (relPath, data) => {
    const key = typeof relPath === "string" ? relPath : String(relPath);
    const previous = lastWrite.get(key)?.then(() => undefined, () => undefined);
    const work = write(relPath, data, previous);
    lastWrite.set(key, work);
    inFlight.add(work);
    work.then(() => {
      inFlight.delete(work);
    }, (err: unknown) => {
      inFlight.delete(work);
      failure ??= { error: err };
      reportFatal(err);
    });
    // A runtime promise: the frame is not ready while the write runs.
    return track(`writeOutput ${key}`, work);
  };

  const drain = async (): Promise<void> => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };

  return {
    sink,
    begin,
    async finish() {
      await drain();
      try {
        if (failure !== undefined) throw failure.error;
        if (dir === undefined) return [];
        const list = [...files].sort();
        await refuseForeignManifest(dir);
        await writeAtomic(dir, MANIFEST, Buffer.from(JSON.stringify({ files: list }) + "\n"));
        return list;
      } finally {
        if (dir !== undefined) await removeTmpDirIfEmpty(join(dir, TMP_DIR));
      }
    },
    async settle() {
      await drain();
      if (dir !== undefined) await removeTmpDirIfEmpty(join(dir, TMP_DIR));
    },
  };
}
