// Scene outputs. `emit(tag, json)` writes one `TAG {json}` line; where the line goes is the host's: `run` writes it to
// `stdout` (the only lines there), a page to its console or panel. `writeOutput(relPath, data)` writes
// `<out-dir>/<relPath>`; the writer is the host's too (`run`: node/outputs.ts, atomic, with `manifest.json` at the end
// of the pass).
import { usageError } from "./errors.ts";

/** Writes one whole line, `\n` included. */
export type EmitSink = (line: string) => void;

let sink: EmitSink | undefined;

/** Host only (`installRuntime`): where `emit` lines go in this run; `undefined` = no outputs. */
export function setEmitSink(next: EmitSink | undefined): void {
  sink = next;
}

/** A tag is one word: the line splits at its first space (`CLASH {…}`). */
const TAG = /^[^\s{]+$/;

/**
 * Prints one line, the tag and a JSON value, to the standard output, for a script that reads it; what a scene logs goes to
 * the standard error. `oxtrope render` refuses it with `--json` or `--raw-rgba`, which use that output themselves.
 *
 * @param tag - One word without spaces and without `{`.
 * @param json - Any value `JSON.stringify` can write; another one is `OX_USAGE`.
 */
export function emit(tag: string, json: unknown): void {
  if (typeof tag !== "string" || !TAG.test(tag))
    throw usageError(`emit(): the tag must be one word without spaces, got ${JSON.stringify(tag)}`);
  const text = JSON.stringify(json) as string | undefined;
  if (text === undefined) throw usageError(`emit(${JSON.stringify(tag)}): the value has no JSON form`);
  if (sink === undefined) throw usageError(`emit(${JSON.stringify(tag)}) outside a run: this host has no outputs`);
  sink(`${tag} ${text}\n`);
}

/** What `writeOutput` can write: a string (as UTF-8), bytes, or a `Blob`, such as `canvas.toBlob` gives. */
export type OutputData = string | ArrayBuffer | ArrayBufferView | BlobData;

/**
 * A `Blob` as `writeOutput` reads it (the runtime takes the `Blob` global), typed without the DOM and Node libraries,
 * which core/ does not see.
 */
interface BlobData {
  readonly size: number;
  readonly type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** Writes one output; the promise settles when the file is in place (or the write failed). */
export type OutputSink = (relPath: string, data: OutputData) => Promise<void>;

let outputSink: OutputSink | undefined;

/** Host only (`installRuntime`): the writer of this run; `undefined` = no outputs (`compositions`). */
export function setOutputSink(next: OutputSink | undefined): void {
  outputSink = next;
}

/** The manifest the runner writes at the end of the pass; no scene output may take its name. */
export const MANIFEST = "manifest.json";
/** The host's directory of temporary files in the out-dir; not a scene output either. */
export const TMP_DIR = ".oxtrope-tmp";

/**
 * Throws `OX_USAGE` unless `relPath` names a file inside the out-dir: a non-empty relative `/`-separated path
 * whose segments are neither empty, `.` nor `..`, without `\` or NUL, and neither `manifest.json` nor under
 * `.oxtrope-tmp/` (in any case). The checked path is the one the manifest lists.
 */
export function checkOutputPath(relPath: string): void {
  if (typeof relPath !== "string") throw usageError(`writeOutput(): the path must be a string, got ${typeof relPath}`);
  const what = `writeOutput(${JSON.stringify(relPath)})`;
  if (relPath.includes("\\") || relPath.includes("\0")) throw usageError(`${what}: a path uses "/" only and no NUL`);
  const segments = relPath.split("/");
  if (relPath.startsWith("/") || segments.some((s) => s === "" || s === "." || s === ".."))
    throw usageError(`${what}: the path must be relative and stay inside the out-dir (no "", "." or ".." segments)`);
  // Reserved names compare case-insensitively: APFS is case-insensitive by default. Two scene paths that differ
  // only in case (`a.txt`, `A.txt`) still name one file there; the last write wins and both are listed.
  if (relPath.toLowerCase() === MANIFEST) throw usageError(`${what}: ${MANIFEST} is the runner's`);
  if (segments[0]?.toLowerCase() === TMP_DIR) throw usageError(`${what}: ${TMP_DIR}/ holds the runner's temporary files`);
}

/**
 * Writes a file into the folder given by `--out-dir`, without which it is `OX_USAGE`; a `manifest.json` there lists the
 * files at the end. The frame waits for the file. Call it in an effect that depends on the frame, and do not set state
 * when it is done: a write that causes the next one keeps the frame from ending.
 *
 * @param relPath - The path in that folder, with `/` between folders. It may not leave the folder (`..`), nor be
 *   `manifest.json` or inside `.oxtrope-tmp`.
 * @param data - What to write.
 *
 * @example
 * ```tsx
 * import { useEffect } from "react";
 * import { Text, useFrame, writeOutput } from "@oxtrope/react";
 *
 * export function Counted() {
 *   const frame = useFrame();
 *   useEffect(() => {
 *     void writeOutput(`frames/${String(frame)}.json`, JSON.stringify({ frame }));
 *   }, [frame]);
 *   return <Text text={String(frame)} color="#ffffff" />;
 * }
 * ```
 */
export function writeOutput(relPath: string, data: OutputData): Promise<void> {
  if (outputSink === undefined)
    throw usageError(`writeOutput(${JSON.stringify(relPath)}) outside a run: this host has no outputs`);
  return outputSink(relPath, data);
}
