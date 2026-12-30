// Layout in JS: grids and columns of cells as positions in px. `grid()` places equal cells in
// rows of `columns`; `stack()` places cells of their own sizes one after another. A cell may have a label below it,
// broken into lines by Oxtrope's rule at the cell's width; the label height comes from the backend's `measureText`,
// and a row (grid) or cell (stack) grows by its tallest label.
import { sceneError } from "./errors.ts";
import type { FontSpec } from "./model.ts";
import { layoutLines, resolveFont, type Measure } from "./text.ts";

/**
 * A label's box and lines, below its cell.
 *
 * @inline
 */
export interface LabelBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly lines: readonly string[];
}

/**
 * Where a cell goes, in px.
 *
 * @inline
 */
export interface Cell {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** Without a label text: absent. */
  readonly label?: LabelBox;
}

/**
 * Where the cells of a grid or a stack go, in px.
 *
 * @inline
 */
export interface Placed {
  /**
   * The cells, in the order given: each has its box `x`, `y`, `w`, `h` and, if it has a label, `label` with the box of the
   * label and its `lines`.
   */
  readonly cells: readonly Cell[];
  /** The width of all cells together. */
  readonly w: number;
  /** The height of all cells and labels together. */
  readonly h: number;
}

/**
 * The labels below the cells.
 *
 * @inline
 */
export interface Labels {
  /** One text per cell, `undefined` for none. It wraps at the width of the cell. */
  readonly texts: readonly (string | undefined)[];
  /** The font the labels are drawn with, for measuring them. */
  readonly font?: FontSpec;
  /** px between a cell and its label, ≥ 0; default 0. */
  readonly gap?: number;
}

/**
 * The grid that `grid` places.
 *
 * @inline
 */
export interface GridSpec {
  /** The number of cells: an integer ≥ 0. */
  readonly count: number;
  /** The number of cells in a row: an integer ≥ 1. */
  readonly columns: number;
  /** The size of every cell in px, ≥ 0. */
  readonly cell: { readonly w: number; readonly h: number };
  /** px between cells, ≥ 0: one value, or one per axis; default 0. */
  readonly gap?: number | {
    /** Between columns. */
    readonly x: number;
    /** Between rows. */
    readonly y: number;
  };
  /** Labels below the cells; default none. */
  readonly labels?: Labels;
  /** The left edge of the grid in px; default 0. */
  readonly x?: number;
  /** The top edge of the grid in px; default 0. */
  readonly y?: number;
}

/**
 * The column or row that `stack` places.
 *
 * @inline
 */
export interface StackSpec {
  /** The size of each cell in px: `w` and `h`, both ≥ 0. */
  readonly cells: readonly { readonly w: number; readonly h: number }[];
  /** `column`: top to bottom; `row`: left to right. */
  readonly direction: "column" | "row";
  /** px between cells, ≥ 0; default 0. */
  readonly gap?: number;
  /** Labels below the cells; default none. */
  readonly labels?: Labels;
  /** The left edge of the first cell in px; default 0. */
  readonly x?: number;
  /** The top edge of the first cell in px; default 0. */
  readonly y?: number;
}

/** A value for an error message. */
const show = (v: unknown): string => (typeof v === "number" || v === undefined ? String(v) : JSON.stringify(v));

const bad = (what: string): never => {
  throw sceneError(`layout: ${what} is not valid`);
};
const nonNegative = (v: unknown, what: string): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : bad(`${what} ${show(v)}`);
const finiteOr = (v: unknown, fallback: number, what: string): number =>
  v === undefined ? fallback : typeof v === "number" && Number.isFinite(v) ? v : bad(`${what} ${show(v)}`);

/** The label of cell `i` at width `w`: its lines and height. */
function labelOf(labels: Labels | undefined, i: number, w: number, measure: Measure): { lines: string[]; h: number; gap: number } | undefined {
  const text = labels?.texts[i];
  if (labels === undefined || text === undefined) return undefined;
  const font = resolveFont(labels.font, (what) => bad(`labels.${what}`));
  const lines = layoutLines(text, font, w, measure).map((l) => l.text);
  return { lines, h: lines.length * font.lineHeight, gap: nonNegative(labels.gap ?? 0, "labels.gap") };
}

/** The backend's `grid()` and `stack()` over its `measureText`. */
export function layout(measure: Measure): { readonly grid: (spec: GridSpec) => Placed; readonly stack: (spec: StackSpec) => Placed } {
  function grid(spec: GridSpec): Placed {
    const count = nonNegative(spec.count, "count");
    const columns = nonNegative(spec.columns, "columns");
    if (!Number.isInteger(count) || !Number.isInteger(columns) || columns < 1) bad(`count ${String(count)} or columns ${String(columns)}`);
    const w = nonNegative(spec.cell.w, "cell.w");
    const h = nonNegative(spec.cell.h, "cell.h");
    const gap = typeof spec.gap === "object" ? spec.gap : { x: spec.gap ?? 0, y: spec.gap ?? 0 };
    const gx = nonNegative(gap.x, "gap.x");
    const gy = nonNegative(gap.y, "gap.y");
    const ox = finiteOr(spec.x, 0, "x");
    const oy = finiteOr(spec.y, 0, "y");
    const labels = Array.from({ length: count }, (_, i) => labelOf(spec.labels, i, w, measure));
    const cells: Cell[] = [];
    let y = oy;
    let right = ox;
    for (let row = 0; row * columns < count; row++) {
      const first = row * columns;
      const inRow = labels.slice(first, first + columns);
      const labelH = Math.max(0, ...inRow.map((l) => (l === undefined ? 0 : l.gap + l.h)));
      for (let col = 0; col < columns && first + col < count; col++) {
        const x = ox + col * (w + gx);
        const l = inRow[col];
        cells.push(l === undefined ? { x, y, w, h } : { x, y, w, h, label: { x, y: y + h + l.gap, w, h: l.h, lines: l.lines } });
        right = Math.max(right, x + w);
      }
      y += h + labelH + gy;
    }
    const height = cells.length === 0 ? 0 : y - gy - oy;
    return { cells, w: right - ox, h: height };
  }

  function stack(spec: StackSpec): Placed {
    if ((spec.direction as string) !== "column" && (spec.direction as string) !== "row") bad(`direction ${JSON.stringify(spec.direction)}`);
    const gap = nonNegative(spec.gap ?? 0, "gap");
    const ox = finiteOr(spec.x, 0, "x");
    const oy = finiteOr(spec.y, 0, "y");
    const cells: Cell[] = [];
    let at = 0;
    let across = 0;
    spec.cells.forEach((c, i) => {
      const w = nonNegative(c.w, `cells[${String(i)}].w`);
      const h = nonNegative(c.h, `cells[${String(i)}].h`);
      const l = labelOf(spec.labels, i, w, measure);
      const total = h + (l === undefined ? 0 : l.gap + l.h);
      const x = spec.direction === "row" ? ox + at : ox;
      const y = spec.direction === "row" ? oy : oy + at;
      cells.push(l === undefined ? { x, y, w, h } : { x, y, w, h, label: { x, y: y + h + l.gap, w, h: l.h, lines: l.lines } });
      at += (spec.direction === "row" ? w : total) + gap;
      across = Math.max(across, spec.direction === "row" ? total : w);
    });
    const along = cells.length === 0 ? 0 : at - gap;
    return spec.direction === "row" ? { cells, w: along, h: across } : { cells, w: across, h: along };
  }

  return { grid, stack };
}
