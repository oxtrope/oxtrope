// Where every element of the heavy 2D probes (./probe.ts) is at a frame, and its size and color, with no engine in it:
// the same numbers can feed other renderers' scenes that draw the same pictures, to compare with.
//
// Positions, sizes and colors come from one seeded generator per element, so every run and process draws the same
// frame; the moving elements move with `frame`.

/** Rotated rects per merged SVG document in `rotated`: 5000 of them make 56 documents. */
export const RUN = 90;

/** A small deterministic generator (an LCG on 32 bits) seeded per element: values in [0, 1). */
function random(seed: number): () => number {
  let s = (seed * 2654435761 + 1013904223) >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const hex = (v: number): string => Math.floor(v * 255).toString(16).padStart(2, "0");
const color = (r: () => number): string => `#${hex(r())}${hex(r())}${hex(r())}`;

/** One element's box at `frame`: it drifts across the frame and wraps around. */
function place(r: () => number, frame: number, w: number, h: number): { x: number; y: number; s: number } {
  const s = 4 + Math.floor(r() * Math.max(4, Math.min(w, h) / 24));
  const x0 = r() * w;
  const y0 = r() * h;
  const vx = (r() - 0.5) * 8;
  const vy = (r() - 0.5) * 8;
  const wrap = (v: number, m: number): number => ((v % m) + m) % m;
  return { x: Math.round(wrap(x0 + vx * frame, w + s) - s), y: Math.round(wrap(y0 + vy * frame, h + s) - s), s };
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Rect `i`: axis-aligned. */
export function solidBox(i: number, frame: number, w: number, h: number): Box & { readonly color: string } {
  const r = random(i);
  const { x, y, s } = place(r, frame, w, h);
  return { x, y, w: s, h: Math.max(2, Math.round(s * (0.5 + r()))), color: color(r) };
}

/** Rect `i` turned by `angle` degrees about its center. */
export function rotatedBox(i: number, frame: number, w: number, h: number): Box & { readonly angle: number; readonly color: string } {
  const r = random(i);
  const { x, y, s } = place(r, frame, w, h);
  const spin = (r() - 0.5) * 12;
  return { x, y, w: s, h: Math.max(2, Math.round(s * 0.6)), angle: r() * 360 + spin * frame, color: color(r) };
}

/** The place, size and color of text `i`; its characters are the probe's. */
export function textBox(i: number, frame: number, w: number, h: number): Box & { readonly size: number; readonly color: string } {
  const r = random(i);
  const { x, y } = place(r, frame, w, h);
  const size = 10 + Math.floor(r() * 14);
  return { x, y, w: size * 8, h: size * 2, size, color: color(r) };
}

/** A font's ascent and descent as fractions of its size (its `hhea` table). */
export interface Metrics {
  readonly ascent: number;
  readonly descent: number;
}
/** The font of `texts`: Oxtrope's default family, `sans-serif`, is Helvetica on macOS. */
export const HELVETICA: Metrics = { ascent: 0.77002, descent: 0.22998 };
/** The font of `movingTexts`. */
export const ARIAL: Metrics = { ascent: 0.905273, descent: 0.211914 };

/**
 * How far a text's baseline lies under its box's top: that of a line of 1.2 × `size`, at the nearest whole px. Chrome
 * draws baselines on whole px only and Oxtrope where the numbers put them, so a baseline between two px would be a
 * different picture in each.
 */
export const baseline = ({ ascent, descent }: Metrics, size: number): number => Math.round(((1.2 + ascent - descent) / 2) * size);

const fix = (v: number): string => String(Math.round(v * 100) / 100);

/** A closed star of `points` points and curved sides around (cx, cy), as SVG path data. */
export function starPath(cx: number, cy: number, radius: number, points: number, turn = 0): string {
  const at = (k: number, q: number): string => {
    const a = turn + (k * Math.PI) / points;
    return `${fix(cx + radius * q * Math.cos(a))} ${fix(cy + radius * q * Math.sin(a))}`;
  };
  let d = `M${at(0, 1)}`;
  for (let k = 0; k < points; k++) d += `Q${at(2 * k + 1, 0.4)} ${at(2 * k + 2, 1)}`;
  return `${d}Z`;
}

/** A shape of a vector drawing: a filled, stroked star. */
export interface Shape {
  readonly d: string;
  readonly fill: string;
  readonly stroke: string;
}

/** The stroke width of every `Shape`, px. */
export const STROKE = 2;

const drawings = new Map<string, readonly Shape[]>();

/** `n` still shapes spread over a `w × h` drawing; another `seed` is another drawing. Made once, as a scene's constant is. */
export function drawing(seed: number, n: number, w: number, h: number): readonly Shape[] {
  const key = [seed, n, w, h].join(" ");
  let shapes = drawings.get(key);
  if (shapes === undefined) {
    shapes = Array.from({ length: n }, (_, i) => {
      const r = random(seed * 100_003 + i);
      const radius = 10 + r() * 30;
      const inside = (v: number, side: number): number => radius + STROKE + v * (side - 2 * (radius + STROKE));
      const d = starPath(inside(r(), w), inside(r(), h), radius, 5 + Math.floor(r() * 5), r() * Math.PI);
      return { d, fill: color(r), stroke: color(r) };
    });
    drawings.set(key, shapes);
  }
  return shapes;
}

/** The cells of `stillLayers`, 3 × 3 over the frame: the middle one (`MOVING_CELL`) holds the moving layer. */
export const CELLS = 9;
export const MOVING_CELL = 4;
export function cellBox(i: number, w: number, h: number): Box {
  return { x: (i % 3) * (w / 3), y: Math.floor(i / 3) * (h / 3), w: w / 3, h: h / 3 };
}

/** The one moving element of the still probes: the star of `MOVER_PATH`, about (0, 0), moved to (x, y) and turned by `angle`°. */
export interface Mover {
  readonly x: number;
  readonly y: number;
  readonly angle: number;
}
export const MOVER_RADIUS = 80;
export const MOVER_PATH = starPath(0, 0, MOVER_RADIUS, 7);
export const MOVER_FILL = "#ffcc33";
export const MOVER_STROKE = "#402000";

/** The mover at `frame` in a `w × h` box: around an ellipse in 120 frames, 3° of turn a frame, never outside the box. */
export function mover(frame: number, w: number, h: number): Mover {
  const a = (frame * Math.PI) / 60;
  const reach = MOVER_RADIUS + STROKE;
  return { x: w / 2 + (w / 2 - reach) * 0.8 * Math.cos(a), y: h / 2 + (h / 2 - reach) * 0.8 * Math.sin(a), angle: 3 * frame };
}
