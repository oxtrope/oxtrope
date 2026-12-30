// Scene URLs: the one JS resolver every reader of a scene address uses — `fetch`, the `FileLoader`/`ImageLoader`
// patches and `loadImage` — and the `blob:` object URL map. Scenes have no network: only `asset://` (read through
// `AssetResolver`), `blob:` and `data:` URLs load; a `data:` URL goes through `@oxtrope/2d`'s Fetch data: URL
// processor, the one JS implementation, from its React-free entry (the driver loads no `react` before the scene's).
import { randomUUID } from "node:crypto";
import { addressLabel, isDataUrl, processDataUrl } from "@oxtrope/2d/data-url";
import { sceneError, usageError } from "../core/errors.ts";

/** `blob:` addresses → their `Blob` (a `Map<string, Blob>`). */
const objectUrls = new Map<string, Blob>();

export function createObjectURL(obj: Blob): string {
  if (!(obj instanceof Blob)) throw usageError("URL.createObjectURL: only a Blob has an object URL");
  const url = `blob:oxtrope/${randomUUID()}`;
  objectUrls.set(url, obj);
  return url;
}

export function revokeObjectURL(url: string): void {
  objectUrls.delete(url);
}

/**
 * Leading or trailing C0 controls or spaces, which the URL parser would strip: such an address is not a supported
 * one (Oxtrope's choice; code 1 like any other unsupported address).
 */
const isC0OrSpace = (ch: string | undefined): boolean => ch !== undefined && ch.charCodeAt(0) <= 0x20;
const hasOuterSpace = (raw: string): boolean => isC0OrSpace(raw[0]) || isC0OrSpace(raw.at(-1));

/**
 * The canonical form of an `asset://` address: parsed per WHATWG URL (tabs and newlines removed, dot and `%2e`
 * segments normalized), fragment dropped; `null` for anything that is not `asset://<relPath>`. `sceneUrl` and the
 * packet's image sources (`Sprite`, `Video`, SVG `<image>`; ./packet.ts) both use it, so every reader resolves one
 * address to one file.
 */
export function assetHref(raw: string): string | null {
  if (hasOuterSpace(raw) || !URL.canParse(raw)) return null;
  const parsed = new URL(raw);
  parsed.hash = "";
  return parsed.protocol === "asset:" && parsed.href.startsWith("asset://") ? parsed.href : null;
}

/** A scene address, resolved: `href` is the WHATWG-parsed URL without its fragment. */
export type SceneUrl =
  | { readonly scheme: "asset"; readonly href: string; readonly rel: string }
  | { readonly scheme: "blob"; readonly href: string; readonly blob: Blob }
  | { readonly scheme: "data"; readonly href: string; readonly mimeType: string; readonly body: Uint8Array };

/**
 * Resolves a scene address. The URL is parsed per WHATWG URL (tabs and newlines removed, dot segments and
 * `%2e` segments normalized) and its fragment dropped. `asset://<relPath>` gives the relative path for
 * `AssetResolver` (which percent-decodes and validates it); `asset:` without `//` is not a `staticFile` address. A
 * `blob:` URL is looked up in the object URL map now; an unknown or revoked one is `OX_SCENE`. A `data:` URL is
 * processed now (the Fetch data: URL processor); one the processor rejects is `OX_SCENE`. Anything else (another
 * scheme, `asset:` without `//`, a relative or unparsable address, leading or trailing spaces) is not a supported
 * address: `OX_SCENE` too.
 */
export function sceneUrl(raw: string, what = "url"): SceneUrl {
  const unsupported = (why: string): Error =>
    sceneError(`${what} ${JSON.stringify(raw)}: ${why}; scenes load only asset://<relPath>, blob: and data: URLs (no network)`);
  if (hasOuterSpace(raw)) throw unsupported("leading or trailing spaces");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw unsupported("not an absolute URL");
  }
  const asset = assetHref(raw);
  if (asset !== null) return { scheme: "asset", href: asset, rel: asset.slice("asset://".length) };
  parsed.hash = "";
  const href = parsed.href;
  if (parsed.protocol === "blob:") {
    const blob = objectUrls.get(href);
    if (blob === undefined) throw sceneError(`${what} ${href}: no such object URL (revoked or never created)`);
    return { scheme: "blob", href, blob };
  }
  if (isDataUrl(raw)) {
    // The serialization without the fragment, not through the `hash` setter (which strips an opaque path's spaces).
    const full = new URL(raw).href;
    const url = full.includes("#") ? full.slice(0, full.indexOf("#")) : full;
    const data = processDataUrl(raw);
    if (!data.ok) throw sceneError(`${what} ${addressLabel(url)}: ${data.why} (Fetch data: URL processor)`);
    return { scheme: "data", href: url, mimeType: data.mimeType, body: data.body };
  }
  if (parsed.protocol === "asset:") throw unsupported("not a staticFile address (asset://<relPath>)");
  throw unsupported(`the ${parsed.protocol.slice(0, -1)}: scheme`);
}
