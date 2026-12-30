// Line breaking (Oxtrope's rule): break opportunities per UAX #14 (the default algorithm, rules LB1–LB31, without
// tailoring), then a line breaks at the last opportunity that still fits the width, a word wider than the width stays
// whole on its own line, and `\n` always breaks. The same rule serves `Text`, the `grid()`/`stack()` labels and scene
// code that wraps with its own measure.
import { CLASSES, EAST_ASIAN_RUNS, LINE_BREAK_RUNS } from "./linebreak-data.ts";

type Cls = (typeof CLASSES)[number];

const lbStarts: number[] = [];
const lbValues: Cls[] = [];
for (const run of LINE_BREAK_RUNS.split(",")) {
  const [start = "0", value = "0"] = run.split(":");
  lbStarts.push(parseInt(start, 36));
  lbValues.push(CLASSES[parseInt(value, 36)] ?? "XX");
}
const eaStarts = EAST_ASIAN_RUNS.split(",").map((s) => parseInt(s, 36));

/** The index of the last start ≤ `cp`. */
function runOf(starts: readonly number[], cp: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= cp) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The Line_Break property of a code point. */
export const lineBreakClass = (cp: number): Cls => lbValues[runOf(lbStarts, cp)] ?? "XX";
/** East_Asian_Width F, W or H ($EastAsian of UAX #14). */
const eastAsian = (cp: number): boolean => runOf(eaStarts, cp) % 2 === 1;

const PI = /\p{Pi}/u;
const PF = /\p{Pf}/u;
const MARK = /[\p{Mn}\p{Mc}]/u;
const PICTOGRAPHIC_UNASSIGNED = /(?=\p{Extended_Pictographic})\p{Cn}/u;
const DOTTED_CIRCLE = 0x25cc;
const HYPHEN = 0x2010;

/** Where a break may or must happen before code point `i`. */
export type Break = "mandatory" | "allowed";

/** One unit after LB9: a base and the CM/ZWJ marks it absorbed. The rules see units, not code points. */
interface Unit {
  /** The base's code point and text (the Pi/Pf, East Asian and pictographic tests read the base). */
  cp: number;
  ch: string;
  /** The class after LB1, LB9 and LB10. */
  cls: Cls;
  /** The base's class after LB1 only. */
  raw: Cls;
  /** The UTF-16 offset of the base. */
  offset: number;
  /** Whether the unit ends in a ZWJ (LB8a). */
  zwj: boolean;
}

/** LB1: AI, SG, XX → AL; SA → CM for Mn/Mc, else AL; CJ → NS. */
function resolve(cp: number, ch: string): Cls {
  const c = lineBreakClass(cp);
  switch (c) {
    case "AI":
    case "SG":
    case "XX":
      return "AL";
    case "SA":
      return MARK.test(ch) ? "CM" : "AL";
    case "CJ":
      return "NS";
    default:
      return c;
  }
}

const NO_BASE: ReadonlySet<Cls> = new Set<Cls>(["BK", "CR", "LF", "NL", "SP", "ZW"]);
const AK_LIKE = (u: Unit | undefined): boolean => u !== undefined && (u.cls === "AK" || u.cls === "AS" || u.cp === DOTTED_CIRCLE);

/**
 * The break opportunities of `text` per UAX #14: a map from the UTF-16 offset a line may start at to whether the
 * break there is mandatory. The end of the text (LB3) is not included.
 */
export function breakOpportunities(text: string): Map<number, Break> {
  // LB9: X (CM | ZWJ)* → X, for X not BK, CR, LF, NL, SP or ZW; LB10: a remaining CM or ZWJ is AL. The marks of a
  // unit never break from it (LB9), so the pair rules below run over whole units.
  const units: Unit[] = [];
  let offset = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const raw = resolve(cp, ch);
    const last = units[units.length - 1];
    if (raw === "CM" || raw === "ZWJ") {
      if (last !== undefined && !NO_BASE.has(last.raw)) last.zwj = raw === "ZWJ";
      else units.push({ cp, ch, cls: "AL", raw, offset, zwj: raw === "ZWJ" });
    } else {
      units.push({ cp, ch, cls: raw, raw, offset, zwj: false });
    }
    offset += ch.length;
  }

  const out = new Map<number, Break>();
  const at = (i: number): Unit | undefined => units[i];
  /** The last index before `i` that is not SP (for the `X SP* ×` rules); -1 at the start. */
  const beforeSpaces = (i: number): number => {
    let j = i - 1;
    while (j >= 0 && at(j)?.cls === "SP") j--;
    return j;
  };
  // LB30a: the number of RI units in a row ending at `i - 1`.
  let riRun = 0;

  for (let i = 1; i < units.length; i++) {
    const a = at(i - 1);
    const b = at(i);
    if (a === undefined || b === undefined) continue;
    riRun = a.cls === "RI" ? riRun + 1 : 0;
    const verdict = decide(i, a, b);
    if (verdict !== null) out.set(b.offset, verdict);
  }
  return out;

  /** `null` = no break (×). */
  function decide(i: number, a: Unit, b: Unit): Break | null {
    const A = a.cls;
    const B = b.cls;
    // LB4, LB5
    if (A === "BK") return "mandatory";
    if (A === "CR" && B === "LF") return null;
    if (A === "CR" || A === "LF" || A === "NL") return "mandatory";
    // LB6
    if (B === "BK" || B === "CR" || B === "LF" || B === "NL") return null;
    // LB7
    if (B === "SP" || B === "ZW") return null;
    // LB8: ZW SP* ÷
    const j = beforeSpaces(i);
    const s = at(j);
    if (s?.cls === "ZW") return "allowed";
    // LB8a: ZWJ ×
    if (a.zwj) return null;
    // LB11
    if (A === "WJ" || B === "WJ") return null;
    // LB12, LB12a
    if (A === "GL") return null;
    if (B === "GL" && A !== "SP" && A !== "BA" && A !== "HY") return null;
    // LB13
    if (B === "CL" || B === "CP" || B === "EX" || B === "SY") return null;
    // LB14: OP SP* ×
    if (s?.cls === "OP") return null;
    // LB15a: (sot | BK CR LF NL OP QU GL SP ZW) [QU & Pi] SP* ×
    if (s !== undefined && s.cls === "QU" && PI.test(s.ch)) {
      const before = at(j - 1);
      if (before === undefined || ["BK", "CR", "LF", "NL", "OP", "QU", "GL", "SP", "ZW"].includes(before.cls)) return null;
    }
    // LB15b: × [QU & Pf] (SP | GL | WJ | CL | QU | CP | EX | IS | SY | BK | CR | LF | NL | ZW | eot)
    if (B === "QU" && PF.test(b.ch)) {
      const after = at(i + 1);
      if (after === undefined || ["SP", "GL", "WJ", "CL", "QU", "CP", "EX", "IS", "SY", "BK", "CR", "LF", "NL", "ZW"].includes(after.cls))
        return null;
    }
    // LB15c: SP ÷ IS NU
    if (A === "SP" && B === "IS" && at(i + 1)?.cls === "NU") return "allowed";
    // LB15d: × IS
    if (B === "IS") return null;
    // LB16: (CL | CP) SP* × NS
    if (B === "NS" && (s?.cls === "CL" || s?.cls === "CP")) return null;
    // LB17: B2 SP* × B2
    if (B === "B2" && s?.cls === "B2") return null;
    // LB18: SP ÷
    if (A === "SP") return "allowed";
    // LB19: × [QU - Pi]; [QU - Pf] ×
    if (B === "QU" && !PI.test(b.ch)) return null;
    if (A === "QU" && !PF.test(a.ch)) return null;
    // LB19a
    if (B === "QU") {
      if (!eastAsian(a.cp)) return null;
      const after = at(i + 1);
      if (after === undefined || !eastAsian(after.cp)) return null;
    }
    if (A === "QU") {
      if (!eastAsian(b.cp)) return null;
      const before = at(i - 2);
      if (before === undefined || !eastAsian(before.cp)) return null;
    }
    // LB20
    if (A === "CB" || B === "CB") return "allowed";
    // LB20a: (sot | BK | CR | LF | NL | SP | ZW | CB | GL) (HY | U+2010) × AL
    if ((A === "HY" || a.cp === HYPHEN) && B === "AL") {
      const before = at(i - 2);
      if (before === undefined || ["BK", "CR", "LF", "NL", "SP", "ZW", "CB", "GL"].includes(before.cls)) return null;
    }
    // LB21
    if (B === "BA" || B === "HY" || B === "NS" || A === "BB") return null;
    // LB21a: HL (HY | [BA - $EastAsian]) × [^HL]
    if ((A === "HY" || (A === "BA" && !eastAsian(a.cp))) && at(i - 2)?.cls === "HL" && B !== "HL") return null;
    // LB21b
    if (A === "SY" && B === "HL") return null;
    // LB22
    if (B === "IN") return null;
    // LB23
    if ((A === "AL" || A === "HL") && B === "NU") return null;
    if (A === "NU" && (B === "AL" || B === "HL")) return null;
    // LB23a
    if (A === "PR" && (B === "ID" || B === "EB" || B === "EM")) return null;
    if ((A === "ID" || A === "EB" || A === "EM") && B === "PO") return null;
    // LB24
    if ((A === "PR" || A === "PO") && (B === "AL" || B === "HL")) return null;
    if ((A === "AL" || A === "HL") && (B === "PR" || B === "PO")) return null;
    // LB25
    if (lb25(i, A, B)) return null;
    // LB26
    if (A === "JL" && (B === "JL" || B === "JV" || B === "H2" || B === "H3")) return null;
    if ((A === "JV" || A === "H2") && (B === "JV" || B === "JT")) return null;
    if ((A === "JT" || A === "H3") && B === "JT") return null;
    // LB27
    const hangul = (c: Cls): boolean => c === "JL" || c === "JV" || c === "JT" || c === "H2" || c === "H3";
    if (hangul(A) && B === "PO") return null;
    if (A === "PR" && hangul(B)) return null;
    // LB28
    if ((A === "AL" || A === "HL") && (B === "AL" || B === "HL")) return null;
    // LB28a
    if (A === "AP" && AK_LIKE(b)) return null;
    if (AK_LIKE(a) && (B === "VF" || B === "VI")) return null;
    if (A === "VI" && AK_LIKE(at(i - 2)) && (B === "AK" || b.cp === DOTTED_CIRCLE)) return null;
    if (AK_LIKE(a) && AK_LIKE(b) && at(i + 1)?.cls === "VF") return null;
    // LB29
    if (A === "IS" && (B === "AL" || B === "HL")) return null;
    // LB30
    if ((A === "AL" || A === "HL" || A === "NU") && B === "OP" && !eastAsian(b.cp)) return null;
    if (A === "CP" && !eastAsian(a.cp) && (B === "AL" || B === "HL" || B === "NU")) return null;
    // LB30a: an odd run of RI before joins the next RI.
    if (A === "RI" && B === "RI" && riRun % 2 === 1) return null;
    // LB30b
    if (B === "EM" && (A === "EB" || PICTOGRAPHIC_UNASSIGNED.test(a.ch))) return null;
    // LB31
    return "allowed";
  }

  /** LB25 (Unicode 15.1+): the number rules. */
  function lb25(i: number, A: Cls, B: Cls): boolean {
    /** NU (SY | IS)* ending at index `k`: whether such a sequence ends there. */
    const numberEnds = (k: number): boolean => {
      let m = k;
      while (m >= 0 && (at(m)?.cls === "SY" || at(m)?.cls === "IS")) m--;
      return at(m)?.cls === "NU";
    };
    if ((A === "CL" || A === "CP") && (B === "PO" || B === "PR") && numberEnds(i - 2)) return true;
    if ((B === "PO" || B === "PR") && numberEnds(i - 1)) return true;
    if ((A === "PO" || A === "PR") && B === "OP") {
      const n = at(i + 1);
      if (n?.cls === "NU" || (n?.cls === "IS" && at(i + 2)?.cls === "NU")) return true;
    }
    if ((A === "PO" || A === "PR") && B === "NU") return true;
    if ((A === "HY" || A === "IS") && B === "NU") return true;
    if (B === "NU" && numberEnds(i - 1)) return true;
    return false;
  }
}

/** One line of a broken text. */
export interface Line {
  /** Its text, without the spaces or the `\n` it was broken at. */
  readonly text: string;
  /** Its width, as measured. */
  readonly width: number;
}

const TRAILING_SPACE = /[ \t\u3000]+$/u;
const NEWLINE = /(?:\r\n|[\n\r\v\f\u0085\u2028\u2029])$/u;

/**
 * Breaks a text into lines as `Text` does with `wrap`: at the last place that still fits, between words or where the
 * script allows it (Unicode line breaking), and at every `\n`. A word wider than `width` stays whole on a line of its own.
 * A `\n` at the end gives an empty last line, and an empty text no lines.
 *
 * @param text - The text to break.
 * @param width - The most a line may measure; `Infinity` breaks only at `\n`.
 * @param measure - Gives the width of a piece of text, in the unit of `width`, such as `(s) => measureText(s, font)`.
 */
export function breakLines(text: string, width: number, measure: (s: string) => number): Line[] {
  return breakLinesAt(text, width, (start, end) => measure(text.slice(start, end))).map((l) => ({ text: l.text, width: l.width }));
}

/** A line of `breakLinesAt`: its text starts at UTF-16 offset `start` of the broken text. */
export interface PlacedLine extends Line {
  readonly start: number;
}

/** A line whose width is measured once, when it is first read. */
function unmeasured(text: string, start: number, measure: () => number): PlacedLine {
  let width: number | undefined;
  return {
    text, start,
    get width() {
      return (width ??= measure());
    },
  };
}

/**
 * `breakLines` with each line's start offset, measured by the range `[start, end)` of `text` a line covers (the spaces
 * before a soft break and the newline excluded): styled runs measure a range across their boundaries. Without a width
 * no break depends on a measure, so a line is measured when its `width` is first read. A newline at the end gives an
 * empty last line; an empty text has no lines.
 */
export function breakLinesAt(text: string, width: number, measure: (start: number, end: number) => number): PlacedLine[] {
  if (text === "") return [];
  const ops = breakOpportunities(text);
  // The map is in text order. Without a width only the mandatory breaks end lines.
  const ends: number[] = [];
  for (const [end, kind] of ops) if (width !== Infinity || kind === "mandatory") ends.push(end);
  const lines: PlacedLine[] = [];
  const line = (start: number, end: number): PlacedLine => {
    const s = text.slice(start, end).replace(NEWLINE, "").replace(TRAILING_SPACE, "");
    const measured = (): number => (s === "" ? 0 : measure(start, start + s.length));
    return width === Infinity ? unmeasured(s, start, measured) : { text: s, width: measured(), start };
  };
  let start = 0;
  /** The last opportunity after `start` whose line fits. */
  let fit: { end: number; line: PlacedLine } | null = null;
  for (const end of [...ends, text.length]) {
    if (width === Infinity) {
      lines.push(line(start, end));
      start = end;
      continue;
    }
    const mandatory = end === text.length || ops.get(end) === "mandatory";
    const candidate = line(start, end);
    if (candidate.width <= width || fit === null) {
      fit = { end, line: candidate };
      if (!(candidate.width <= width)) {
        // The first word is wider than the width: it stays whole on its own line.
        lines.push(candidate);
        start = end;
        fit = null;
        continue;
      }
    } else {
      // The line up to `end` does not fit: break at the last opportunity that did.
      lines.push(fit.line);
      start = fit.end;
      const rest = line(start, end);
      fit = { end, line: rest };
      if (!(rest.width <= width)) {
        lines.push(rest);
        start = end;
        fit = null;
        continue;
      }
    }
    if (mandatory) {
      lines.push(fit.line);
      start = end;
      fit = null;
    }
  }
  if (NEWLINE.test(text)) lines.push({ text: "", width: 0, start: text.length });
  return lines;
}
