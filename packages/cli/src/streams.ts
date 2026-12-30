// Writes to `stdout`/`stderr` through `fs.writeSync`: a line is out, whole, before the process ends.
import { writeSync } from "node:fs";

const pause = new Int32Array(new SharedArrayBuffer(4));

/** All of `text` to `fd`; a full non-blocking pipe (`EAGAIN`) is retried after 1 ms. */
export function writeAll(fd: number, text: string): void {
  let buf = Buffer.from(text);
  while (buf.length > 0) {
    try {
      buf = buf.subarray(writeSync(fd, buf));
    } catch (err) {
      if ((err as { code?: unknown }).code !== "EAGAIN") throw err;
      Atomics.wait(pause, 0, 0, 1);
    }
  }
}
