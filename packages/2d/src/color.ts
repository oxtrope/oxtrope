// Colors of the primitives (`Rect.fill`/`stroke`, `Text.color`, `Sprite.tint`): the CSS Color 4 sRGB forms — hex (3,
// 4, 6, 8 digits), `rgb()`/`rgba()`, `hsl()`/`hsla()` (comma or space syntax, `/ alpha`), the named colors and
// `transparent`. One parser for both layer kinds, so a solid `Rect` and its SVG form agree.
import { sceneError } from "./errors.ts";

/** Straight (not premultiplied) sRGB components, each 0–1. */
export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** CSS Color 4 named colors (sRGB, 0xRRGGBB). */
const NAMED: Readonly<Record<string, number>> = {
  aliceblue: 0xf0f8ff, antiquewhite: 0xfaebd7, aqua: 0x00ffff, aquamarine: 0x7fffd4, azure: 0xf0ffff,
  beige: 0xf5f5dc, bisque: 0xffe4c4, black: 0x000000, blanchedalmond: 0xffebcd, blue: 0x0000ff,
  blueviolet: 0x8a2be2, brown: 0xa52a2a, burlywood: 0xdeb887, cadetblue: 0x5f9ea0, chartreuse: 0x7fff00,
  chocolate: 0xd2691e, coral: 0xff7f50, cornflowerblue: 0x6495ed, cornsilk: 0xfff8dc, crimson: 0xdc143c,
  cyan: 0x00ffff, darkblue: 0x00008b, darkcyan: 0x008b8b, darkgoldenrod: 0xb8860b, darkgray: 0xa9a9a9,
  darkgreen: 0x006400, darkgrey: 0xa9a9a9, darkkhaki: 0xbdb76b, darkmagenta: 0x8b008b, darkolivegreen: 0x556b2f,
  darkorange: 0xff8c00, darkorchid: 0x9932cc, darkred: 0x8b0000, darksalmon: 0xe9967a, darkseagreen: 0x8fbc8f,
  darkslateblue: 0x483d8b, darkslategray: 0x2f4f4f, darkslategrey: 0x2f4f4f, darkturquoise: 0x00ced1,
  darkviolet: 0x9400d3, deeppink: 0xff1493, deepskyblue: 0x00bfff, dimgray: 0x696969, dimgrey: 0x696969,
  dodgerblue: 0x1e90ff, firebrick: 0xb22222, floralwhite: 0xfffaf0, forestgreen: 0x228b22, fuchsia: 0xff00ff,
  gainsboro: 0xdcdcdc, ghostwhite: 0xf8f8ff, gold: 0xffd700, goldenrod: 0xdaa520, gray: 0x808080,
  green: 0x008000, greenyellow: 0xadff2f, grey: 0x808080, honeydew: 0xf0fff0, hotpink: 0xff69b4,
  indianred: 0xcd5c5c, indigo: 0x4b0082, ivory: 0xfffff0, khaki: 0xf0e68c, lavender: 0xe6e6fa,
  lavenderblush: 0xfff0f5, lawngreen: 0x7cfc00, lemonchiffon: 0xfffacd, lightblue: 0xadd8e6, lightcoral: 0xf08080,
  lightcyan: 0xe0ffff, lightgoldenrodyellow: 0xfafad2, lightgray: 0xd3d3d3, lightgreen: 0x90ee90,
  lightgrey: 0xd3d3d3, lightpink: 0xffb6c1, lightsalmon: 0xffa07a, lightseagreen: 0x20b2aa,
  lightskyblue: 0x87cefa, lightslategray: 0x778899, lightslategrey: 0x778899, lightsteelblue: 0xb0c4de,
  lightyellow: 0xffffe0, lime: 0x00ff00, limegreen: 0x32cd32, linen: 0xfaf0e6, magenta: 0xff00ff,
  maroon: 0x800000, mediumaquamarine: 0x66cdaa, mediumblue: 0x0000cd, mediumorchid: 0xba55d3,
  mediumpurple: 0x9370db, mediumseagreen: 0x3cb371, mediumslateblue: 0x7b68ee, mediumspringgreen: 0x00fa9a,
  mediumturquoise: 0x48d1cc, mediumvioletred: 0xc71585, midnightblue: 0x191970, mintcream: 0xf5fffa,
  mistyrose: 0xffe4e1, moccasin: 0xffe4b5, navajowhite: 0xffdead, navy: 0x000080, oldlace: 0xfdf5e6,
  olive: 0x808000, olivedrab: 0x6b8e23, orange: 0xffa500, orangered: 0xff4500, orchid: 0xda70d6,
  palegoldenrod: 0xeee8aa, palegreen: 0x98fb98, paleturquoise: 0xafeeee, palevioletred: 0xdb7093,
  papayawhip: 0xffefd5, peachpuff: 0xffdab9, peru: 0xcd853f, pink: 0xffc0cb, plum: 0xdda0dd,
  powderblue: 0xb0e0e6, purple: 0x800080, rebeccapurple: 0x663399, red: 0xff0000, rosybrown: 0xbc8f8f,
  royalblue: 0x4169e1, saddlebrown: 0x8b4513, salmon: 0xfa8072, sandybrown: 0xf4a460, seagreen: 0x2e8b57,
  seashell: 0xfff5ee, sienna: 0xa0522d, silver: 0xc0c0c0, skyblue: 0x87ceeb, slateblue: 0x6a5acd,
  slategray: 0x708090, slategrey: 0x708090, snow: 0xfffafa, springgreen: 0x00ff7f, steelblue: 0x4682b4,
  tan: 0xd2b48c, teal: 0x008080, thistle: 0xd8bfd8, tomato: 0xff6347, turquoise: 0x40e0d0, violet: 0xee82ee,
  wheat: 0xf5deb3, white: 0xffffff, whitesmoke: 0xf5f5f5, yellow: 0xffff00, yellowgreen: 0x9acd32,
};

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** A number or percentage component; `scale` is the value of 100%. */
function component(token: string, scale: number): number | null {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(%?)$/i.exec(token);
  if (m === null) return null;
  const v = Number(m[1]);
  return m[2] === "%" ? (v / 100) * scale : v;
}

/** The arguments of `rgb(…)`/`hsl(…)`: comma or space separated, an optional `/ alpha`. */
function args(body: string): { parts: string[]; alpha: string | undefined } | null {
  const trimmed = body.trim();
  if (trimmed.includes(",")) {
    const parts = trimmed.split(",").map((s) => s.trim());
    if (parts.length !== 3 && parts.length !== 4) return null;
    return { parts: parts.slice(0, 3), alpha: parts[3] };
  }
  const [main = "", alpha, extra] = trimmed.split("/").map((s) => s.trim());
  if (extra !== undefined) return null;
  const parts = main.split(/\s+/);
  if (parts.length !== 3) return null;
  return { parts, alpha };
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = (((h % 360) + 360) % 360) / 30;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number): number => {
    const k = (n + hue) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [f(0), f(8), f(4)];
}

/** The number of the hex digits of `s` after its first character; -1 when one is not a hex digit. */
function hexNumber(s: string): number {
  let n = 0;
  for (let i = 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const digit = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1;
    if (digit < 0) return -1;
    n = n * 16 + digit;
  }
  return n;
}

/** Parses a CSS color, `null` when it is not one. */
export function parseColor(input: string): Rgba | null {
  // `#rrggbb`, the form of most scenes, without the regexes.
  if (input.length === 7 && input.charCodeAt(0) === 35) {
    const n = hexNumber(input);
    if (n >= 0) return { r: (n >> 16) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 };
  }
  const s = input.trim().toLowerCase();
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  const named = NAMED[s];
  if (named !== undefined) return { r: ((named >> 16) & 255) / 255, g: ((named >> 8) & 255) / 255, b: (named & 255) / 255, a: 1 };
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(s)?.[1];
  if (hex !== undefined) {
    const digits = (hex.length <= 4 ? hex.replace(/./g, "$&$&") : hex).match(/../g) ?? [];
    const [r = 0, g = 0, b = 0, a = 255] = digits.map((d) => parseInt(d, 16));
    return { r: r / 255, g: g / 255, b: b / 255, a: a / 255 };
  }
  const fn = /^(rgba?|hsla?)\((.*)\)$/.exec(s);
  if (fn === null) return null;
  const parsed = args(fn[2] ?? "");
  if (parsed === null) return null;
  const alpha = parsed.alpha === undefined ? 1 : component(parsed.alpha, 1);
  if (alpha === null) return null;
  if (fn[1]?.startsWith("rgb") === true) {
    const [r, g, b] = parsed.parts.map((p) => component(p, 255));
    if (r == null || g == null || b == null) return null;
    return { r: clamp01(r / 255), g: clamp01(g / 255), b: clamp01(b / 255), a: clamp01(alpha) };
  }
  const h = component(parsed.parts[0]?.replace(/deg$/, "") ?? "", 1);
  const sat = component(parsed.parts[1] ?? "", 1);
  const light = component(parsed.parts[2] ?? "", 1);
  if (h === null || sat === null || light === null) return null;
  const [r, g, b] = hslToRgb(h, clamp01(sat), clamp01(light));
  return { r: clamp01(r), g: clamp01(g), b: clamp01(b), a: clamp01(alpha) };
}

/** Parses a color prop of the primitive at `path`: a value that is not a CSS color is a scene error (code 1). */
export function colorOf(value: unknown, what: string, path: string): Rgba {
  const c = typeof value === "string" ? parseColor(value) : null;
  if (c === null) throw sceneError(`${what} ${JSON.stringify(value)} is not a CSS color, at ${path}`);
  return c;
}

/** Premultiplied `[r, g, b, a]` times `opacity`. */
export const premultiplied = (c: Rgba, opacity = 1): number[] => {
  const a = c.a * opacity;
  return [c.r * a, c.g * a, c.b * a, a];
};

/** The SVG paint of a color: `rgb(…)` with 8-bit channels, and its opacity (`fill-opacity`/`stop-opacity`). */
export function svgColor(c: Rgba): { paint: string; opacity: number } {
  const to8 = (v: number): number => Math.round(v * 255);
  return { paint: `rgb(${String(to8(c.r))},${String(to8(c.g))},${String(to8(c.b))})`, opacity: c.a };
}
