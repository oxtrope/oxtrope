// The image data: URL vector list (crates/oxtrope-assets/testdata/data-url-images.json) with its placeholders
// expanded from the testdata files: one list for SVG `<image href>` in DOM (packages/react/test/dom.test.ts) and
// natively (packages/cli/test/still.test.ts; the Rust session test expands it on its own), ImageLoader/TextureLoader,
// FileLoader and fetch (packages/runtime/test/shims.test.ts).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const TESTDATA = fileURLToPath(new URL("../../../../crates/oxtrope-assets/testdata/", import.meta.url));

export interface DataUrlImage {
  /** The URL with its placeholders expanded. */
  readonly url: string;
  /** What `FileLoader` and `fetch` return: the testdata file's bytes or a text; `null` = the processor rejects it. */
  readonly bytes: Uint8Array | null;
  /** The testdata file of `bytes`, when it is one. */
  readonly file: string | null;
  /** At an image loader: "ok" (the pixels of `file`), "svg" (rasterized at its own size: `svgPixels`), or the exit code. */
  readonly image: "ok" | "svg" | 1 | 2;
  /** For "svg": `[width, height, the RGBA of every px]`. */
  readonly svgPixels: readonly [number, number, readonly number[]] | null;
  /** At an SVG `<image href>`: `image`, or "svg" (drawn as an SVG image). */
  readonly imageHref: "ok" | "svg" | 1 | 2;
}

interface Raw {
  readonly url: string;
  readonly bytes: string | { readonly text: string } | null;
  readonly image: "ok" | "svg" | 1 | 2;
  readonly imageHref?: "ok" | "svg" | 1 | 2;
  readonly svgPixels?: [number, number, number[]];
}

const file = (name: string): Buffer => readFileSync(`${TESTDATA}${name}`);
const pctAll = (b: Uint8Array): string => [...b].map((x) => `%${x.toString(16).padStart(2, "0").toUpperCase()}`).join("");

function expand(url: string): string {
  return url.replace(/\{(b64|b64sp|b64pct|pct):([^}]+)\}/g, (_, kind: string, name: string) => {
    const bytes = file(name);
    const b64 = bytes.toString("base64");
    switch (kind) {
      case "b64":
        return b64;
      case "b64sp":
        return b64.replace(/.{4}/g, "$& ").trimEnd();
      case "b64pct":
        return b64.replace(/[+/=]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
      default:
        return pctAll(bytes);
    }
  });
}

export const DATA_URL_IMAGES: readonly DataUrlImage[] = (JSON.parse(readFileSync(`${TESTDATA}data-url-images.json`, "utf8")) as {
  vectors: Raw[];
}).vectors.map((v) => ({
  url: expand(v.url),
  bytes: v.bytes === null ? null : typeof v.bytes === "string" ? new Uint8Array(file(v.bytes)) : new TextEncoder().encode(v.bytes.text),
  file: typeof v.bytes === "string" ? v.bytes : null,
  image: v.image,
  imageHref: v.imageHref ?? v.image,
  svgPixels: v.svgPixels ?? null,
}));
