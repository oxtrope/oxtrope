// The order of a group's effects on one pixel: random trees of full-frame `Rect`s, and the colour that pixel has by the
// rules (`treePixel`, read from the tree alone), by a packet (`packetPixel`: as the compositor blends it) and by the DOM
// backend's elements (`domPixel`: CSS compositing). Colours are premultiplied; a filter is a colour matrix that turns the
// channels, as a backdrop blur is taken to do, so nothing depends on neighbouring pixels.
import type { Node2D, Packet } from "../src/index.ts";
import { elements, styleOf, type FakeNode } from "./fake-dom.ts";

export type Px = readonly [number, number, number, number];
type Any = Readonly<Record<string, unknown>> & { readonly kind: string; readonly children?: readonly Any[] };

const NONE: Px = [0, 0, 0, 0];
/** What the frame holds before the tree: a colour every blend shows on. */
const FRAME: Px = [0.2, 0.5, 0.7, 1];
const TURN = [0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0];

const times = (c: Px, k: number): Px => [c[0] * k, c[1] * k, c[2] * k, c[3] * k];
const turned = (c: Px): Px => [c[2], c[0], c[1], c[3]];
const luma = (c: Px): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/** A backdrop blur over `c` with weight `w`, modelled as a turn of the channels: it shows what it read. */
const frosted = (c: Px, w: number): Px => {
  const t = turned(c);
  return [t[0] * w + c[0] * (1 - w), t[1] * w + c[1] * (1 - w), t[2] * w + c[2] * (1 - w), c[3]];
};

/** `s` blended into `b`, on premultiplied colours. */
function blend(mode: string, s: Px, b: Px): Px {
  const mix = (x: number, y: number): number => {
    const both = mode === "multiply" ? x * y : mode === "screen" ? x * b[3] + y * s[3] - x * y : x * b[3];
    return x * (1 - b[3]) + y * (1 - s[3]) + both;
  };
  if (!["normal", "multiply", "screen"].includes(mode)) throw new Error(`blend ${mode}`);
  return [mix(s[0], b[0]), mix(s[1], b[1]), mix(s[2], b[2]), s[3] + b[3] * (1 - s[3])];
}

/** What a mask of pixel `m` keeps. */
const kept = (m: Px, mode: string, op: string): number => {
  const k = mode === "luma" ? luma(m) : m[3];
  return op === "source-in" ? k : 1 - k;
};

function colorOf(css: string, opacity = 1): Px {
  const [r = 0, g = 0, b = 0, a = 1] = (/\((.*)\)/.exec(css)?.[1] ?? "").split(",").map(Number);
  return times([r / 255, g / 255, b / 255, 1], a * opacity);
}

// ---- Random trees ----

/** mulberry32. */
export function randomOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const holdsShot = (list: readonly object[]): boolean =>
  (list as readonly Any[]).some((n) => n.kind === "Shot" || holdsShot(n.children ?? []));

/** A tree of half-transparent `Rect`s (none hides what lies under it) and `Group`s with every effect, `Mask`s that draw nothing and radii of 0 among them, and up to two `Shot`s. */
export function randomTree(seed: number): Node2D[] {
  const random = randomOf(seed);
  const chance = (p: number): boolean => random() < p;
  const byte = (): string => String(Math.floor(random() * 256));
  let shots = chance(0.5) ? 0 : chance(0.7) ? 1 : 2;
  const mode = (p: number): object => (chance(p) ? { blend: chance(0.5) ? "screen" : "multiply" } : {});
  const leaf = (): object => ({
    kind: "Rect", fill: `rgba(${byte()},${byte()},${byte()},${chance(0.3) ? "0.75" : "0.5"})`, ...(chance(0.5) ? { radius: 3 } : {}), ...mode(0.25),
  });
  /** Nodes that draw nothing. */
  const nothing = (): object[] => [
    [], [{ kind: "Group", w: 0, h: 0, children: [leaf()] }], [{ kind: "Group", opacity: 0, children: [leaf()] }], [{ kind: "Rect" }],
  ][Math.floor(random() * 4)] as object[];
  const node = (depth: number, shot: boolean): object => {
    if (depth === 0 || chance(0.3)) return leaf();
    if (shot && shots > 0 && chance(0.4)) {
      shots--;
      return { kind: "Shot", ...(chance(0.3) ? { opacity: 0.5 } : {}), children: chance(0.1) ? nothing() : list(depth - 1, false) };
    }
    const children = list(depth - 1, shot);
    if (chance(0.45)) {
      const empty = chance(0.6);
      const mask = {
        kind: "Mask", ...(chance(0.3) ? { mode: "luma" } : {}), ...(chance(empty ? 0.9 : 0.5) ? { op: "destination-out" } : {}),
        children: empty ? nothing() : list(depth - 1, false),
      };
      children.splice(Math.floor(random() * (children.length + 1)), 0, mask);
    }
    const filter = chance(0.2) ? [{ colorMatrix: TURN }] : chance(0.15) ? [{ blur: 0 }] : undefined;
    // Around a `Shot` a backdrop blur is code 2.
    const backdropBlur = chance(0.1) ? 0 : chance(0.15) && !holdsShot(children) ? 4 : undefined;
    return {
      kind: "Group", ...(chance(0.25) ? { opacity: 0.5 } : {}), ...mode(0.25), ...(filter === undefined ? {} : { filter }),
      ...(backdropBlur === undefined ? {} : { backdropBlur }), children,
    };
  };
  const list = (depth: number, shot: boolean): object[] => {
    // Around a `Shot` a group mostly holds nothing else (a compositor group is in one panel).
    const n = shot && shots > 0 && chance(0.5) ? 1 : 1 + Math.floor(random() * 3);
    return Array.from({ length: n }, () => node(depth, shot));
  };
  return list(4, true) as Node2D[];
}

// ---- The rules ----

/** The pixel of a tree by the order of a group's effects: content, filters, mask, opacity, blend. */
export function treePixel(nodes: readonly Node2D[]): Px {
  const into = (acc: Px, list: readonly Any[]): Px => {
    for (const n of list) {
      if (n.kind === "Mask") continue;
      const mode = (n.blend as string | undefined) ?? "normal";
      if (n.kind === "Rect") {
        if (n.fill !== undefined) acc = blend(mode, colorOf(n.fill as string), acc);
        continue;
      }
      const children = n.children ?? [];
      const mask = children.find((c) => c.kind === "Mask");
      const opacity = (n.opacity as number | undefined) ?? 1;
      if (n.w === 0) continue;
      if (n.kind === "Group" && opacity === 1 && mode === "normal" && n.filter === undefined && n.backdropBlur === undefined && mask === undefined) {
        acc = into(acc, children);
        continue;
      }
      let own = into(NONE, children);
      if ((n.filter as readonly object[] | undefined)?.some((f) => "colorMatrix" in f) === true) own = turned(own);
      const keep = opacity * (mask === undefined ? 1
        : kept(into(NONE, mask.children ?? []), (mask.mode as string | undefined) ?? "alpha", (mask.op as string | undefined) ?? "source-in"));
      if (((n.backdropBlur as number | undefined) ?? 0) > 0) acc = frosted(acc, keep);
      acc = blend(mode, times(own, keep), acc);
    }
    return acc;
  };
  return into(FRAME, nodes as unknown as readonly Any[]);
}

// ---- A packet ----

/** The rectangles of an SVG layer: their fills under the opacities around them. */
function documentPixel(svg: string): Px {
  let acc = NONE;
  const open: { opacity: number; acc: Px }[] = [];
  for (const [tag] of svg.matchAll(/<[^>]*>/g)) {
    if (tag.startsWith("</")) {
      const g = open.pop();
      if (g !== undefined) acc = g.opacity === 1 ? acc : blend("normal", times(acc, g.opacity), g.acc);
      continue;
    }
    const attr = (name: string): string | undefined => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1];
    if (tag.startsWith("<rect")) acc = blend("normal", colorOf(attr("fill") ?? "", Number(attr("fill-opacity") ?? 1)), acc);
    if (tag.endsWith("/>")) continue;
    const opacity = Number(attr("opacity") ?? 1);
    open.push({ opacity, acc });
    if (opacity !== 1) acc = NONE;
  }
  return acc;
}

/** The pixel a packet gives, as the compositor blends its layers, groups and panels. */
export function packetPixel(p: Packet): Px {
  const items = p.layers.map((l) => {
    const chain: number[] = [];
    for (let g = l.group; g !== 0; g = p.groups[g - 1]?.parent ?? 0) chain.unshift(g);
    const color = l.kind === "Backdrop" ? NONE : times(l.rgba === undefined ? documentPixel(new TextDecoder().decode(l.bytes)) : (l.rgba as unknown as Px), l.opacity);
    return { chain, color, blend: l.blend ?? "normal", shot: l.shot_idx };
  });
  type Item = (typeof items)[number];
  const into = (acc: Px, list: readonly Item[], depth: number): Px => {
    for (let i = 0; i < list.length;) {
      const first = list[i] as Item;
      const id = first.chain[depth];
      if (id === undefined) {
        acc = blend(first.blend, first.color, acc);
        i++;
        continue;
      }
      let end = i;
      while (end < list.length && list[end]?.chain[depth] === id) end++;
      const own = list.slice(i, end);
      i = end;
      const g = p.groups[id - 1];
      if (g === undefined) throw new Error(`group ${String(id)}`);
      const inMask = (l: Item): boolean => g.mask !== undefined && l.chain[depth + 1] === g.mask.group;
      let color = into(NONE, own.filter((l) => !inMask(l)), depth + 1);
      for (const f of g.filters ?? []) color = f.kind === "colorMatrix" ? turned(color) : color;
      const keep = g.opacity * (g.mask === undefined ? 1 : kept(into(NONE, own.filter(inMask), depth + 1), g.mask.mode, g.mask.op));
      if (g.backdrop_blur !== undefined) acc = frosted(acc, keep);
      acc = blend(g.blend ?? "normal", times(color, keep), acc);
    }
    return acc;
  };
  let frame = FRAME;
  for (const [i, shot] of p.shots.entries()) {
    const own = items.filter((l) => l.shot === i);
    frame = shot.isolated === false ? into(frame, own, 0) : blend(shot.blend ?? "normal", times(into(NONE, own, 0), shot.opacity), frame);
  }
  return frame;
}

// ---- The DOM ----

/** The pixel the elements of `mountDom` give (CSS compositing: an element with any of these properties is isolated). */
export function domPixel(root: FakeNode): Px {
  const byId = new Map<string, FakeNode>();
  const index = (n: FakeNode): void => {
    const id = n.getAttribute("id");
    if (id !== null) byId.set(id, n);
    n.childNodes.forEach(index);
  };
  index(root);
  const only = (n: FakeNode, ...path: string[]): FakeNode => {
    for (const name of path) n = elements(n).find((e) => e.localName === name) ?? (() => { throw new Error(`no <${name}>`); })();
    return n;
  };
  /** Whether a backdrop in `n` reads the accumulator of `n`: none of the elements between is isolated. */
  const backdropIn = (n: FakeNode): boolean => elements(n).some((e) =>
    e.getAttribute("data-ox") === "Backdrop" || (e.getAttribute("data-ox-defs") === null && !isolates(e) && backdropIn(e)));
  const isolates = (n: FakeNode): boolean =>
    ["opacity", "mix-blend-mode", "isolation", "filter", "mask", "transform"].some((k) => styleOf(n).has(k));
  const into = (acc: Px, n: FakeNode): Px => {
    if (n.getAttribute("data-ox-defs") !== null) return acc;
    const style = styleOf(n);
    const isolated = isolates(n);
    if (n.getAttribute("data-ox") === "Rect") {
      const r = only(n, "rect");
      return blend(style.get("mix-blend-mode") ?? "normal", colorOf(r.getAttribute("fill") ?? "", Number(r.getAttribute("fill-opacity") ?? 1)), acc);
    }
    const backdrop = n.getAttribute("data-ox") === "Backdrop";
    if (!isolated && !backdrop) return elements(n).reduce(into, acc);
    // A backdrop reads up to its Backdrop Root (Filter Effects 2 §3), which `isolation` alone does not make.
    if (!["opacity", "mix-blend-mode", "filter", "mask"].some((k) => style.has(k)) && !backdrop && backdropIn(n)) throw new Error("no Backdrop Root");
    let own = elements(n).reduce(into, NONE);
    if (style.get("filter")?.startsWith("url(") === true) own = turned(own);
    let keep = Number(style.get("opacity") ?? 1);
    const id = /^url\(#(.*)\)$/.exec(style.get("mask") ?? "")?.[1];
    if (id !== undefined) {
      const g = only(byId.get(id) as FakeNode, "g");
      const filter = byId.get(/^url\(#(.*)\)$/.exec(g.getAttribute("filter") ?? "")?.[1] ?? "") as FakeNode;
      const m = elements(only(g, "foreignObject", "div")).reduce(into, NONE);
      keep *= kept(m, elements(filter).some((e) => e.localName === "feComposite") ? "luma" : "alpha",
        elements(filter).some((e) => e.localName === "feComponentTransfer") ? "destination-out" : "source-in");
    }
    return backdrop ? frosted(acc, keep) : blend(style.get("mix-blend-mode") ?? "normal", times(own, keep), acc);
  };
  return elements(root).reduce(into, FRAME);
}

export const samePixel = (a: Px, b: Px): boolean => a.every((v, i) => Math.abs(v - (b[i] ?? NaN)) < 1e-9);
