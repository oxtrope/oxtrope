// The loader's transforms kept on disk: one file per entry and loader version, with the JavaScript of every TypeScript
// file the entry has reached, each under its path and the SHA-256 of its source. A cache that cannot be read, written
// or trusted is a miss: the loader transforms the file again, and nothing else changes.
//
// The file: the index's length and CRC-32 (two uint32), the index (JSON), then the texts in UTF-8.
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { crc32 } from "node:zlib";

/** A text in the file: its source's SHA-256, its offset after the index, its length in bytes and its CRC-32. */
type Entry = readonly [source: string, offset: number, bytes: number, crc: number];
const HEADER_BYTES = 8;

export class TransformCache {
  readonly #file: string;
  /** Open until the next save: another process that saves replaces the file, never these bytes. */
  #fd: number | null = null;
  #texts = 0;
  #saved = new Map<string, Entry>();
  readonly #fresh = new Map<string, { readonly source: string; readonly code: string }>();

  constructor(file: string) {
    this.#file = file;
    this.#open();
  }

  #open(): void {
    try {
      this.#fd = openSync(this.#file, "r");
      const header = this.#read(0, HEADER_BYTES);
      const bytes = header.readUInt32LE(0);
      if (bytes > fstatSync(this.#fd).size) return;
      const index = this.#read(HEADER_BYTES, bytes);
      if (crc32(index) !== header.readUInt32LE(4)) return;
      this.#saved = new Map(JSON.parse(index.toString()) as [string, Entry][]);
      this.#texts = HEADER_BYTES + bytes;
    } catch {
      // no cache yet, or not a readable one
    }
  }

  /** The JavaScript of `path`, if it is kept for exactly this source (its SHA-256). */
  get(path: string, source: string): string | undefined {
    const entry = this.#saved.get(path);
    if (entry?.[0] !== source) return undefined;
    try {
      return this.#text(entry).toString();
    } catch {
      return undefined;
    }
  }

  put(path: string, source: string, code: string): void {
    this.#fresh.set(path, { source, code });
  }

  /**
   * When anything was put since the last save: a new file with that and what the old one held (another composition of
   * the entry may reach other files), without the sources that are gone. Written aside, then renamed, then read from.
   */
  save(): void {
    if (this.#fresh.size === 0) return;
    const temp = `${this.#file}.${String(process.pid)}.tmp`;
    try {
      const index: [string, Entry][] = [];
      const texts: Buffer[] = [];
      let offset = 0;
      const add = (path: string, source: string, text: Buffer): void => {
        index.push([path, [source, offset, text.length, crc32(text)]]);
        texts.push(text);
        offset += text.length;
      };
      for (const [path, { source, code }] of this.#fresh) add(path, source, Buffer.from(code));
      for (const [path, entry] of this.#saved) {
        if (this.#fresh.has(path) || !existsSync(path)) continue;
        try {
          add(path, entry[0], this.#text(entry));
        } catch {
          // a damaged text is left out
        }
      }
      const json = Buffer.from(JSON.stringify(index));
      const header = Buffer.alloc(HEADER_BYTES);
      header.writeUInt32LE(json.length, 0);
      header.writeUInt32LE(crc32(json), 4);
      mkdirSync(dirname(this.#file), { recursive: true });
      writeFileSync(temp, Buffer.concat([header, json, ...texts]));
      renameSync(temp, this.#file);
    } catch {
      // a folder that cannot be written costs the next run its time, not this one its result
      try {
        rmSync(temp, { force: true });
      } catch {
        // the same folder
      }
    }
    if (this.#fd !== null) closeSync(this.#fd);
    this.#fd = null;
    this.#saved.clear();
    this.#fresh.clear();
    this.#open();
  }

  #text([, offset, bytes, crc]: Entry): Buffer {
    const text = this.#read(this.#texts + offset, bytes);
    if (crc32(text) !== crc) throw new Error("damaged");
    return text;
  }

  #read(position: number, bytes: number): Buffer {
    if (this.#fd === null) throw new Error("no cache file");
    const buffer = Buffer.allocUnsafe(bytes);
    if (readSync(this.#fd, buffer, 0, bytes, position) !== bytes) throw new Error("cut short");
    return buffer;
  }
}
