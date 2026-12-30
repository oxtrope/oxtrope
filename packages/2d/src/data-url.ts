// The Fetch data: URL processor: the one JS implementation, shared by the runtime's three loaders and `fetch` and the
// DOM backend's SVG `<image>`. The Rust processor (`oxtrope_assets::data_url`, for SVG `<image href>` in the native
// backend) runs the same vector list (crates/oxtrope-assets/testdata/data-urls.json). The MIME type picks no decoder;
// it is parsed and serialized here only for `fetch`'s `Content-Type`.

/** A processed `data:` URL, or why the processor rejected it (the Rust processor's reasons). */
export type DataUrl =
  | { readonly ok: true; readonly mimeType: string; readonly body: Uint8Array }
  | { readonly ok: false; readonly why: string };

const NO_COMMA = "no comma after the MIME type";
const BAD_BASE64 = "the body is not forgiving-base64";

const isC0OrSpace = (ch: string | undefined): boolean => ch !== undefined && ch.charCodeAt(0) <= 0x20;

/**
 * Whether `raw` is a `data:` URL: it parses per WHATWG URL with the `data` scheme and has no leading or trailing C0
 * control or space (the URL parser would strip them; Oxtrope does not).
 */
export function isDataUrl(raw: string): boolean {
  if (isC0OrSpace(raw[0]) || isC0OrSpace(raw.at(-1)) || !URL.canParse(raw)) return false;
  return new URL(raw).protocol === "data:";
}

/** An address for a message: at most 80 characters, quoted. */
export const addressLabel = (raw: string): string => JSON.stringify(raw.length > 80 ? `${raw.slice(0, 80)}…` : raw);

const ASCII_WHITESPACE = new Set([0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const isAsciiWhitespace = (c: string): boolean => ASCII_WHITESPACE.has(c.charCodeAt(0));
const trimAscii = (s: string): string => {
  let a = 0;
  let b = s.length;
  while (a < b && isAsciiWhitespace(s.charAt(a))) a++;
  while (b > a && isAsciiWhitespace(s.charAt(b - 1))) b--;
  return s.slice(a, b);
};

/** WHATWG URL percent-decode of a string's UTF-8 bytes: `%` and two hex digits is a byte, any other `%` stays. */
function percentDecode(input: string): Uint8Array {
  const bytes = new TextEncoder().encode(input);
  const out = new Uint8Array(bytes.length);
  const hex = (b: number | undefined): number => {
    if (b === undefined) return -1;
    if (b >= 0x30 && b <= 0x39) return b - 0x30;
    if (b >= 0x41 && b <= 0x46) return b - 0x37;
    if (b >= 0x61 && b <= 0x66) return b - 0x57;
    return -1;
  };
  let n = 0;
  for (let i = 0; i < bytes.length; i++) {
    const h = hex(bytes[i + 1]);
    const l = hex(bytes[i + 2]);
    if (bytes[i] === 0x25 && h >= 0 && l >= 0) {
      out[n++] = h * 16 + l;
      i += 2;
    } else {
      out[n++] = bytes[i] ?? 0;
    }
  }
  return out.slice(0, n);
}

/** Infra forgiving-base64 decode over the isomorphic decode of `input`; `null` = failure. */
function forgivingBase64(input: Uint8Array): Uint8Array | null {
  let data = input.filter((b) => !ASCII_WHITESPACE.has(b));
  if (data.length % 4 === 0) {
    if (data.at(-1) === 0x3d && data.at(-2) === 0x3d) data = data.subarray(0, data.length - 2);
    else if (data.at(-1) === 0x3d) data = data.subarray(0, data.length - 1);
  }
  if (data.length % 4 === 1) return null;
  const value = (b: number): number => {
    if (b >= 0x41 && b <= 0x5a) return b - 0x41;
    if (b >= 0x61 && b <= 0x7a) return b - 0x61 + 26;
    if (b >= 0x30 && b <= 0x39) return b - 0x30 + 52;
    if (b === 0x2b) return 62;
    if (b === 0x2f) return 63;
    return -1;
  };
  const out = new Uint8Array(Math.floor((data.length * 3) / 4));
  let n = 0;
  let buffer = 0;
  let bits = 0;
  for (const b of data) {
    const v = value(b);
    if (v < 0) return null;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (buffer >> bits) & 0xff;
      buffer &= (1 << bits) - 1;
    }
  }
  return out.slice(0, n);
}

/**
 * The Fetch data: URL processor over `raw`, a `data:` URL (`isDataUrl`): the URL serialized per WHATWG URL without its
 * fragment, the MIME type string before the first `,` (ASCII whitespace stripped), the body percent-decoded, and
 * forgiving-base64 decoded when the MIME type string ends with `;`, spaces and `base64` (ASCII case-insensitive); a
 * MIME type starting with `;` gets `text/plain` in front, one that does not parse is `text/plain;charset=US-ASCII`.
 */
export function processDataUrl(raw: string): DataUrl {
  const href = new URL(raw).href;
  const hash = href.indexOf("#");
  const input = (hash < 0 ? href : href.slice(0, hash)).slice("data:".length);
  const comma = input.indexOf(",");
  if (comma < 0) return { ok: false, why: NO_COMMA };
  let mime = trimAscii(input.slice(0, comma));
  let body = percentDecode(input.slice(comma + 1));
  const base64 = /;[ ]*base64$/i.exec(mime);
  if (base64 !== null) {
    mime = mime.slice(0, base64.index);
    const decoded = forgivingBase64(body);
    if (decoded === null) return { ok: false, why: BAD_BASE64 };
    body = decoded;
  }
  if (mime.startsWith(";")) mime = `text/plain${mime}`;
  return { ok: true, mimeType: serializeMimeType(parseMimeType(mime)) ?? "text/plain;charset=US-ASCII", body };
}

// ---- MIME Sniffing: parse and serialize a MIME type ----

export interface MimeType {
  readonly type: string;
  readonly subtype: string;
  readonly parameters: Map<string, string>;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const QUOTED_STRING_TOKEN = /^[\t\u0020-\u007e\u0080-\u00ff]*$/;
const isHttpWhitespace = (c: string | undefined): boolean => c === "\t" || c === "\n" || c === "\r" || c === " ";

/** MIME Sniffing "parse a MIME type"; `null` = failure. Shared with the runtime's `FileReader` (blob type `charset`). */
export function parseMimeType(input: string): MimeType | null {
  let s = input;
  while (isHttpWhitespace(s[0])) s = s.slice(1);
  while (isHttpWhitespace(s.at(-1))) s = s.slice(0, -1);
  let pos = 0;
  const collect = (stop: (c: string) => boolean): string => {
    const start = pos;
    while (pos < s.length && !stop(s.charAt(pos))) pos++;
    return s.slice(start, pos);
  };
  const type = collect((c) => c === "/");
  if (type === "" || !TOKEN.test(type) || pos >= s.length) return null;
  pos++;
  let subtype = collect((c) => c === ";");
  while (isHttpWhitespace(subtype.at(-1))) subtype = subtype.slice(0, -1);
  if (subtype === "" || !TOKEN.test(subtype)) return null;
  const parameters = new Map<string, string>();
  while (pos < s.length) {
    pos++;
    collect((c) => !isHttpWhitespace(c));
    const name = collect((c) => c === ";" || c === "=").toLowerCase();
    if (pos < s.length) {
      if (s.charAt(pos) === ";") continue;
      pos++;
    }
    if (pos >= s.length) break;
    let value: string;
    if (s.charAt(pos) === '"') {
      value = quotedString();
      collect((c) => c === ";");
    } else {
      value = collect((c) => c === ";");
      while (isHttpWhitespace(value.at(-1))) value = value.slice(0, -1);
      if (value === "") continue;
    }
    if (name !== "" && TOKEN.test(name) && QUOTED_STRING_TOKEN.test(value) && !parameters.has(name)) parameters.set(name, value);
  }
  return { type: type.toLowerCase(), subtype: subtype.toLowerCase(), parameters };

  /** Fetch "collect an HTTP quoted string" with extract-value. */
  function quotedString(): string {
    let value = "";
    pos++;
    for (;;) {
      value += collect((c) => c === '"' || c === "\\");
      if (pos >= s.length) break;
      const quoteOrBackslash = s.charAt(pos);
      pos++;
      if (quoteOrBackslash === "\\") {
        if (pos >= s.length) {
          value += "\\";
          break;
        }
        value += s.charAt(pos);
        pos++;
      } else {
        break;
      }
    }
    return value;
  }
}

/** MIME Sniffing "serialize a MIME type"; `null` in, `null` out. */
function serializeMimeType(mime: MimeType | null): string | null {
  if (mime === null) return null;
  let out = `${mime.type}/${mime.subtype}`;
  for (const [name, value] of mime.parameters) {
    const quoted = value === "" || !TOKEN.test(value) ? `"${value.replace(/["\\]/g, (c) => `\\${c}`)}"` : value;
    out += `;${name}=${quoted}`;
  }
  return out;
}
