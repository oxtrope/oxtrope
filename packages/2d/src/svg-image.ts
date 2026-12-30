// The SVG image rules the DOM backend checks as the native compositor does (native: `oxtrope-compositor` raster/svg.rs
// `intrinsic_size` and `image_hrefs`, `oxtrope-engine` session.rs `svg_document`): an SVG image's intrinsic size, and
// the `<image>` references it draws through. The shared cases: crates/oxtrope-compositor/testdata/svg-image-rules.json,
// run by both backends.

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

/** How deep SVG images may nest inside SVG images (native `MAX_SVG_DEPTH`): deeper is code 1. */
export const MAX_SVG_DEPTH = 16;

/** CSS px per unit of an absolute length (CSS Values 4 §6.2); `em`, `ex` and `%` are not absolute. */
const PX_PER: Readonly<Record<string, number>> = { "": 1, px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 4 / 3, pc: 16 };
const NUMBER = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?`;
const LENGTH = new RegExp(String.raw`^\s*(${NUMBER})(px|in|cm|mm|pt|pc|em|ex|%)?\s*$`);
const ENTITIES: Readonly<Record<string, string>> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

interface Element {
  /** The local name and the namespace its prefix (or the default) maps to on this element. */
  readonly name: string;
  readonly ns: string | undefined;
  readonly attrs: ReadonlyMap<string, string>;
}

/** The attribute values of a start tag's text, character references decoded. */
function attributes(tag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  for (const m of tag.matchAll(/([^\s=/<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const raw = m[2] ?? m[3] ?? "";
    const value = raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (all, ref: string) => {
      if (ref.startsWith("#x")) return String.fromCodePoint(parseInt(ref.slice(2), 16));
      if (ref.startsWith("#")) return String.fromCodePoint(parseInt(ref.slice(1), 10));
      return ENTITIES[ref] ?? all;
    });
    attrs.set(m[1] ?? "", value);
  }
  return attrs;
}

/** A start tag `<name attrs>`, its namespace from its own `xmlns` declarations or `inherited`. */
function element(name: string, attrs: ReadonlyMap<string, string>, inherited: ReadonlyMap<string, string>): Element {
  const colon = name.indexOf(":");
  const prefix = colon < 0 ? "" : name.slice(0, colon);
  const key = prefix === "" ? "xmlns" : `xmlns:${prefix}`;
  return { name: colon < 0 ? name : name.slice(colon + 1), ns: attrs.get(key) ?? inherited.get(key), attrs };
}

/** The document's text with comments, CDATA sections, processing instructions and the DOCTYPE blanked out. */
function markup(text: string): string {
  return text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^[>]|\[[\s\S]*?\])*>/g, " ");
}

type Parsed = { readonly root: Element; readonly text: string } | { readonly why: string };

/** The root element of an SVG file, read with the file options (a DTD without entity declarations). */
function parse(bytes: Uint8Array): Parsed {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { why: "is not UTF-8" };
  }
  if (text.includes("<!ENTITY")) return { why: "an entity declaration (<!ENTITY>) is refused" };
  const body = markup(text);
  const m = /<([^\s/>!?]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(body);
  if (m === null) return { why: "does not parse" };
  return { root: element(m[1] ?? "", attributes(m[2] ?? ""), new Map()), text: body };
}

/** An absolute length in px, or `null` (missing, not a length, `em`/`ex`/`%`). */
function absolutePx(value: string | undefined): number | null {
  const m = value === undefined ? null : LENGTH.exec(value);
  if (m === null) return null;
  const per = PX_PER[m[2] ?? ""];
  return per === undefined ? null : Number(m[1]) * per;
}

/** A valid `viewBox`'s width and height (both finite and > 0), else `null`. */
function viewBoxSize(value: string | undefined): [number, number] | null {
  if (value === undefined) return null;
  const parts = value.trim().split(/\s*,\s*|\s+/);
  if (parts.length !== 4 || !parts.every((p) => new RegExp(`^${NUMBER}$`).test(p))) return null;
  const [w, h] = [Number(parts[2]), Number(parts[3])];
  return w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h) ? [w, h] : null;
}

/**
 * The intrinsic size of an SVG image in CSS px (Oxtrope's rule): the root's `width` and `height` when both are
 * absolute; one absolute and a `viewBox`: the other from its aspect ratio; neither and a `viewBox`: its size. Otherwise
 * the reason, in the native words (code 1 at the caller).
 */
export function svgIntrinsicSize(bytes: Uint8Array): [number, number] | string {
  const parsed = parse(bytes);
  if ("why" in parsed) return parsed.why;
  const { root } = parsed;
  if (root.name !== "svg" || root.ns !== SVG_NS) return "its root is not an <svg> element in the SVG namespace";
  const w = absolutePx(root.attrs.get("width"));
  const h = absolutePx(root.attrs.get("height"));
  const box = viewBoxSize(root.attrs.get("viewBox"));
  let size: [number, number];
  if (w !== null && h !== null) size = [w, h];
  else if (w !== null && box !== null) size = [w, (w * box[1]) / box[0]];
  else if (h !== null && box !== null) size = [(h * box[0]) / box[1], h];
  else if (w === null && h === null && box !== null) size = box;
  else return "has no size: give its root an absolute width and height, or a viewBox";
  if (!size.every((v) => Number.isFinite(v) && v > 0))
    return `has the size ${String(size[0])} × ${String(size[1])} px; each side must be a finite number > 0`;
  return size;
}

/**
 * The references of an SVG file's `<image>`/`<feImage>` elements in the SVG namespace, in document order, each once,
 * `#id` references left out (native `image_hrefs`): the plain `href`, else `xlink:href`. A file that does not parse
 * has none.
 */
export function svgImageHrefs(bytes: Uint8Array): string[] {
  const parsed = parse(bytes);
  if ("why" in parsed) return [];
  const rootNs = new Map<string, string>();
  for (const [k, v] of parsed.root.attrs) if (k === "xmlns" || k.startsWith("xmlns:")) rootNs.set(k, v);
  const out: string[] = [];
  for (const m of parsed.text.matchAll(/<([^\s/>!?]+)((?:[^>"']|"[^"]*"|'[^']*')*)>/g)) {
    const el = element(m[1] ?? "", attributes(m[2] ?? ""), rootNs);
    if (el.ns !== SVG_NS || (el.name !== "image" && el.name !== "feImage")) continue;
    let href = el.attrs.get("href");
    if (href === undefined) {
      for (const [k, v] of el.attrs) {
        const colon = k.indexOf(":");
        if (colon > 0 && k.slice(colon + 1) === "href" && (el.attrs.get(`xmlns:${k.slice(0, colon)}`) ?? rootNs.get(`xmlns:${k.slice(0, colon)}`)) === XLINK_NS) {
          href = v;
          break;
        }
      }
    }
    if (href !== undefined && !href.startsWith("#") && !out.includes(href)) out.push(href);
  }
  return out;
}
