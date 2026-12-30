// The picture of the `StillPhoto` probe (./probe.ts): 1920 × 1080 opaque RGB, a sky, a sun and rows of hills computed
// from a few sine waves, so it is no one's content and the same on every machine. `public/photo.png` is its output, in
// the repo so that both engines read one file; heavy2d.test.ts checks that the file holds these pixels.
//
//   node photo.ts          writes public/photo.png again
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

export const PHOTO_WIDTH = 1920;
export const PHOTO_HEIGHT = 1080;

/** The hill rows, far to near: the height of the ridge, its wave's size and length in px, its phase, its color. */
const HILLS: readonly (readonly [number, number, number, number, readonly [number, number, number]])[] = [
  [560, 60, 310, 0.4, [120, 134, 168]],
  [680, 80, 420, 2.1, [82, 104, 128]],
  [800, 70, 260, 4.0, [52, 80, 84]],
  [930, 50, 510, 5.2, [28, 50, 44]],
];

function pixel(x: number, y: number): [number, number, number] {
  const t = y / PHOTO_HEIGHT;
  const glow = 1 / (1 + ((x - 1320) ** 2 + (y - 380) ** 2) / 30_000);
  let c: [number, number, number] = [70 + 150 * t + 90 * glow, 110 + 80 * t + 70 * glow, 180 - 10 * t - 10 * glow];
  for (const [base, size, length, phase, [r, g, b]] of HILLS) {
    const ridge = base + size * Math.sin(x / length + phase) + size * 0.3 * Math.sin(x / (length * 0.23) + phase * 3);
    // one px of cover at the ridge, and the hill darker further down
    const cover = Math.min(1, Math.max(0, y - ridge));
    const shade = 1 - Math.min(0.5, Math.max(0, y - ridge) / 900);
    c = [c[0] + (r * shade - c[0]) * cover, c[1] + (g * shade - c[1]) * cover, c[2] + (b * shade - c[2]) * cover];
  }
  return c;
}

/** The picture as RGB bytes, row by row. */
export function photoPixels(): Uint8Array {
  const out = new Uint8Array(PHOTO_WIDTH * PHOTO_HEIGHT * 3);
  let i = 0;
  for (let y = 0; y < PHOTO_HEIGHT; y++)
    for (let x = 0; x < PHOTO_WIDTH; x++)
      for (const v of pixel(x, y)) out[i++] = Math.min(255, Math.max(0, Math.round(v)));
  return out;
}

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
}

/** The picture as a PNG: 8-bit RGB, every row with the filter `Up`. */
export function photoPng(): Buffer {
  const rgb = photoPixels();
  const stride = PHOTO_WIDTH * 3;
  const rows = Buffer.alloc((stride + 1) * PHOTO_HEIGHT);
  for (let y = 0; y < PHOTO_HEIGHT; y++) {
    rows[y * (stride + 1)] = 2;
    for (let i = 0; i < stride; i++)
      rows[y * (stride + 1) + 1 + i] = (rgb[y * stride + i] ?? 0) - (y === 0 ? 0 : (rgb[(y - 1) * stride + i] ?? 0));
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", Buffer.concat([u32(PHOTO_WIDTH), u32(PHOTO_HEIGHT), Buffer.from([8, 2, 0, 0, 0])])),
    chunk("IDAT", deflateSync(rows, { level: 9 })),
    chunk("IEND", new Uint8Array()),
  ]);
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  writeFileSync(fileURLToPath(new URL("public/photo.png", import.meta.url)), photoPng());
