// The DOM 2D backend as a React-free function from the model to the DOM: `mountDom(model, container, options)` draws
// one frame's model into `container` with `div`/`svg`, the same semantics as the native backend and the same refusals
// with the same codes: matrices compose in JS and each leaf carries its whole matrix; a `Group` clip is a box with
// `overflow: hidden` while its box stays an axis-aligned rectangle, else a `clip-path` wrapper around each leaf with
// the leaf's blend on the outermost wrapper; isolated `Group` opacity is CSS `opacity`; the root paints opaque black
// unless the output has alpha. React mounts it with react-dom through `DomBackend` (`@oxtrope/react/browser`).
//
// The model is complete before anything is written, so the checks run on the model (a node of another kind, HTML say,
// is code 1 with its element path) and a refused frame leaves the container as it was. A `Shot` is a box of the frame
// with its `PanelTransform` (`uv_s = (uv − 0.5 − (x, y)) / scale + 0.5`, clipped to the frame, composited on its own,
// then multiplied by `opacity`). Image loading, sniffing and cutouts are returned as readiness promises
// (`DomMount.pending`): a `Sprite` whose image is not ready is left out, and the frame is complete once a call returns
// no pending promise (the caller waits for them and asks again). The backend's own SVG ids come from a per-root counter
// under the root's prefix, and the scene's ids and `#id` references are written with the root's scene prefix, so two
// roots on one page never resolve into each other.
//
// Each call patches the previous call's elements: the DOM is the one a fresh mount of the model writes (the same
// elements, attributes in order, texts), but an element of the previous frame is kept where the new frame has one of
// the same name in its place, and only what changed is written; an unchanged subtree (a `Sprite`, an SVG `<image>`)
// keeps its elements even when siblings before it come and go. A frame whose writing throws (a host slot) leaves the
// next call a fresh mount.
import { svgColor } from "./color.ts";
import { sceneError, usageError } from "./errors.ts";
import {
  DESCRIPTIVE, ELEMENTS, WHOLE_EPS, browserFontMetrics, browserMeasure, browserMemo, browserReadImage, clipPathOf, cssMatrix, cssTransform, cutoutImage,
  drawable, grow, imageCheck, imageOf, isIdentity, memos, near, nextRootIds, peek, refused, rootRelative,
  type CutImage, type DomVideoProps, type ImageHost,
} from "./dom-shared.ts";
import {
  IDENTITY, bounds, empty, fmt, intersect, invert, invert3, lift, multiply, multiply3, rectilinear, scale, translate, type Box,
  type Matrix, type Projective,
} from "./matrix.ts";
import {
  KINDS, LAYER_KINDS, type Blend, type Node2D, type SourceSize, type SourceTransform, type StageNode, type SvgElement, type VideoNode,
} from "./model.ts";
import {
  backdropAroundShot, blendOf, checkGroupDepth, countShots, cutoutOf, degenerateColor, effectAcrossPanels, effectLinear, finite, groupBox, groupEffectsOf, hasEffects, hasStyle, isolationOf,
  layerHint, maskOf, rectShape, show, solidFill,
  spriteMode, stageBox, styleRefusal, lineContent, textLayout, tintOf, transformOf, videoOf, type GradientPaint, type GroupBox, type GroupEffects,
  type Lowered,
} from "./props.ts";
import { PanelCursor, blendsShot, hasMask, opensPanel, panelOf, shotPanels } from "./shots.ts";
import {
  OWN_ID_PREFIX, STYLE_ATTRIBUTE, STYLE_ELEMENT, attributeName, attributeValue, checkSvgReferences, checkUniqueIds,
  checkSvgDepth, checkUseCycles, isXmlName, prefixReferences, svgChild, svgReferences, type SceneRef, type UseRef,
} from "./svg.ts";
import { sumOfPieces, type FontMetrics, type LayoutMemo, type Measure, type MeasureRuns, type RunEngine } from "./text.ts";

/** The `Element` members a host slot's fill may use. */
export interface DomSlotElement {
  setAttribute(name: string, value: string): void;
  setAttributeNS(namespace: string | null, name: string, value: string): void;
  appendChild(child: never): unknown;
}

/** The `Element` members `mountDom` writes: a slot's, and those that patch the previous frame's elements. */
export interface DomElement extends DomSlotElement {
  getAttribute(name: string): string | null;
  getAttributeNames(): string[];
  removeAttribute(name: string): void;
  /** The first child node, `null` without one. */
  readonly firstChild: unknown;
  insertBefore(child: never, before: never): unknown;
  removeChild(child: never): unknown;
}

/** The `Document` members `mountDom` uses. */
export interface DomDocument {
  createElementNS(namespace: string, name: string): DomElement;
  createTextNode(text: string): unknown;
}

/**
 * The element `mountDom` draws into: its content is replaced by the frame's root on the first call, and that root is
 * patched by the next calls while it is still the container's only child (else the frame is a fresh mount again).
 */
export interface DomContainer {
  readonly ownerDocument: DomDocument | null;
  /** The first and last child nodes (`null` without one): the root written last must be the only one to be patched. */
  readonly firstChild: unknown;
  readonly lastChild: unknown;
  replaceChildren(...nodes: never[]): void;
}

/** What the host's video slot draws: `src` at `frame` (composition frames), `width` × `height`, no audio. */
export type MountVideo = DomVideoProps;

export interface MountDomOptions {
  /** The frame in px: the root box. */
  readonly width: number;
  readonly height: number;
  /**
   * `measureText(text, cssFont, letterSpacing)` for `Text`: the width as drawn with the letter spacing; default the
   * browser canvas (its `letterSpacing`).
   */
  readonly measureText?: Measure;
  /**
   * The width of one line of styled runs in several fonts or letter spacings; default the sum of its pieces through
   * `measureText`, each with its letter spacing.
   */
  readonly measureRuns?: MeasureRuns;
  /**
   * A font's ascent and descent for runs in several fonts; default the browser canvas's font box
   * (`fontBoundingBoxAscent`/`Descent`), with a `measureText` of its own required.
   */
  readonly fontMetrics?: (cssFont: string) => FontMetrics;
  /** The output has alpha: the root paints nothing under the frame (default opaque black). */
  readonly transparent?: boolean;
  /** As `DomBackendProps.loadImage`. */
  readonly loadImage?: (href: string) => Promise<SourceSize>;
  /** As `DomBackendProps.readImage`. */
  readonly readImage?: (href: string) => Promise<Uint8Array>;
  /** As `DomBackendProps.cutImage`. */
  readonly cutImage?: CutImage;
  /** As `DomBackendProps.isStaticFile`; default a root-relative path. */
  readonly isStaticFile?: (src: string) => boolean;
  /**
   * Fills a `Video`'s slot element, which fills its layer, given the checked props and the model node; without it a
   * `Video` is code 2.
   */
  readonly video?: (slot: DomSlotElement, props: MountVideo, node: VideoNode) => void;
  /** Fills a `Stage`'s slot element of `width` × `height` px; without it a `Stage` is code 2. */
  readonly stage?: (slot: DomSlotElement, node: StageNode) => void;
}

export interface DomMount {
  /**
   * The readiness promises of this frame (images read, sniffed, decoded and cut): while any is pending the frame is
   * not complete; call `mountDom` again once they settle (a rejected one is thrown by that call).
   */
  readonly pending: readonly Promise<unknown>[];
}

const HTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";

/** An element to write: its namespace, name, attributes in order, inline style, children, and a host slot. */
interface VElement {
  readonly ns: string;
  readonly tag: string;
  readonly attrs: [string, string][];
  readonly children: (VElement | string)[];
  readonly slot?: (el: DomSlotElement) => void;
}

/** One root across its frames: the prefix of the backend's own ids and of the scene's ids; the elements written last. */
interface RootState {
  readonly ids: string;
  readonly scene: string;
  tree: Written | null;
}

/** An element written into the DOM: what it holds now (attributes as written, in order), its node and children. */
interface Written {
  readonly ns: string;
  readonly tag: string;
  readonly attrs: readonly (readonly [string, string])[];
  readonly hash: number;
  readonly node: DomElement;
  readonly children: readonly (Written | WrittenText)[];
}

/** A text written into the DOM. */
interface WrittenText {
  readonly text: string;
  readonly hash: number;
  readonly node: unknown;
}

const rootStates = new WeakMap<object, RootState>();

/**
 * A rotated or skewed clip: the clipping group's box `[0, 0, w, h]` under `m` (→ frame px) with its radius; in a plane
 * `p`, the box → frame px as a projective map.
 */
interface TurnedClip {
  readonly m: Matrix;
  readonly p?: Projective;
  readonly w: number;
  readonly h: number;
  readonly radius: number;
}

/** The parent box of a node. */
interface Frame {
  /** The box → the px of the current shot (or the frame); in a plane, → the plane's px. */
  readonly m: Matrix;
  /** The innermost plane above: its px → the shot's (or the frame's); absent = none. */
  readonly plane?: Projective;
  /** The containing element's coordinates → those px: a translation. */
  readonly base: Matrix;
  readonly w: number;
  readonly h: number;
  readonly turned: readonly TurnedClip[];
  /**
   * The groups above a `Shot` still to draw: inside the shot's box, outermost first (`shot`), and around each layer
   * outside a `Shot` under them (a panel).
   */
  readonly deferred: readonly Deferred[];
  /** Inside a `Shot`. */
  readonly inShot: boolean;
  /** Whether something may lie under it in its compositor group or panel (as natively, for the depth check). */
  readonly under: boolean;
  readonly path: string;
}

/** A group above a `Shot`, drawn inside the shot's box; its `Mask` child is walked there, in the shot's panel. */
interface Deferred {
  readonly g: GroupBox;
  readonly m: Matrix;
  readonly plane?: Projective;
  readonly fx: GroupFx | null;
  readonly mask?: DeferredMask;
}

interface DeferredMask {
  readonly node: AnyNode;
  readonly path: string;
  readonly mode: "alpha" | "luma";
  readonly op: "source-in" | "destination-out";
  readonly effects: GroupEffects;
  readonly turned: readonly TurnedClip[];
  /** Once a shot walked it: its items (the depth and panel checks) and the group's effects with it. */
  walked?: { readonly items: Item[]; readonly fx: GroupFx };
}

/**
 * A group's effects in CSS: its `filter` value, the `<svg>` of its filter and mask definitions (written first inside
 * its element), its `mask` value.
 */
interface GroupFx {
  readonly filter: string | null;
  readonly defs: VElement[];
  readonly mask: string | null;
  /** A `backdropBlur` lies inside: the element is a Backdrop Root. */
  readonly rooted?: boolean;
}

/** A group's wrapper element: its attributes and style, and the base matrix inside it. */
interface Wrapper {
  readonly attrs: [string, string][];
  readonly style: [string, string | number][];
  readonly base: Matrix;
  /** Its effects' filter and mask definitions, its first children (a deferred group's). */
  readonly defs?: readonly VElement[];
}

/** The wrappers of deferred groups, outermost first, and the base matrix inside the innermost. */
interface Wrappers {
  readonly wrappers: readonly Wrapper[];
  readonly base: Matrix;
}

/** A lowered item with the compositor groups around it in its subtree and its element path (the depth check). */
type Item = Lowered & {
  readonly depth: number; readonly path: string; readonly shot?: number;
  /** In a compositor group (`depth` > 0): whether the outermost one blends with, or blurs, what lies under it. */
  readonly reaches?: boolean;
};

/** Whether an item blends with what lies under it, or its group blurs it. */
const reachesUnder = (i: Item): boolean => (i.depth > 0 ? i.reaches === true : i.blend !== "normal");

/** What a walk returns: the elements and the items of the depth check. */
interface Out {
  readonly els: VElement[];
  readonly items: Item[];
}

type AnyNode = Readonly<Record<string, unknown>> & { readonly kind: string; readonly children?: readonly unknown[] };

const KIND_SET: ReadonlySet<string> = new Set(KINDS);
const LAYERS: ReadonlySet<string> = new Set(LAYER_KINDS);
/** The primitives that take the layer-break hint. */
const HINTED: ReadonlySet<string> = new Set(["Group", "Rect", "Text", "Svg"]);

/** Box px → frame px: `m`, after it the plane's map. */
const fullOf = (m: Matrix, plane: Projective | undefined): Projective => (plane === undefined ? lift(m) : multiply3(plane, lift(m)));

/** A group's lengths → frame px for its effects (`effectLinear`). */
const linearOf = (m: Matrix, plane: Projective | undefined, g: GroupBox): Matrix => effectLinear(fullOf(m, plane), g.w, g.h);

/** CSS text from properties in order: a number is px, except `opacity`. */
/** Whether a `Group` with a `backdropBlur` lies in `children`'s subtrees. */
function holdsBackdrop(children: readonly unknown[]): boolean {
  return children.some((c) => {
    if (typeof c !== "object" || c === null) return false;
    const n = c as { readonly backdropBlur?: unknown; readonly children?: readonly unknown[] };
    return (typeof n.backdropBlur === "number" && n.backdropBlur > 0) || holdsBackdrop(n.children ?? []);
  });
}

function css(props: readonly (readonly [string, string | number])[]): string {
  return props.map(([k, v]) => `${k}: ${typeof v === "number" && k !== "opacity" ? `${String(v)}px` : String(v)}`).join("; ");
}

const el = (ns: string, tag: string, attrs: [string, string][], children: (VElement | string)[] = [], slot?: (e: DomSlotElement) => void): VElement =>
  ({ ns, tag, attrs, children, ...(slot === undefined ? {} : { slot }) });
const svgEl = (tag: string, attrs: Record<string, string | number | undefined>, ...children: (VElement | string)[]): VElement =>
  el(SVG_NS, tag, Object.entries(attrs).filter((e): e is [string, string | number] => e[1] !== undefined).map(([k, v]) => [k, String(v)]), children);

/** An SVG gradient element of a `Rect`: vertical over the filled rect, else box px. */
function gradientEl(g: Exclude<GradientPaint, { kind: "conic" }>, id: string): VElement {
  const stops = g.stops.map((s) => {
    const c = svgColor(s.color);
    return svgEl("stop", { offset: s.offset, "stop-color": c.paint, "stop-opacity": c.opacity < 1 ? c.opacity : undefined });
  });
  switch (g.kind) {
    case "vertical": return svgEl("linearGradient", { id, x1: 0, y1: 0, x2: 0, y2: 1 }, ...stops);
    case "linear":
      return svgEl("linearGradient", { id, gradientUnits: "userSpaceOnUse", x1: g.from[0], y1: g.from[1], x2: g.to[0], y2: g.to[1] }, ...stops);
    case "radial": return svgEl("radialGradient", { id, gradientUnits: "userSpaceOnUse", cx: g.center[0], cy: g.center[1], r: g.radius }, ...stops);
  }
}

/** Stops added between two stops of different alpha and color: the browser's premultiplied error ≤ 1/(4·16²). */
const CONIC_STEPS = 16;

/**
 * A conic `Rect` gradient as CSS: `from` = its angle (0 = up, clockwise, as Oxtrope's), the center in box px, sRGB. CSS
 * interpolates premultiplied, Oxtrope straight: between two stops whose alpha and color differ, `CONIC_STEPS - 1` stops
 * of the straight interpolation are added, as `color(srgb r g b / a)` floats. Offsets below the one before count as it.
 */
function conicCss(g: Extract<GradientPaint, { kind: "conic" }>): string {
  // The 8-bit colors the SVG stops get (`svgColor`), as floats from 0 to 1.
  const to8 = (v: number): number => Math.round(v * 255) / 255;
  let prev = 0;
  const stops = g.stops.map((s, i) => {
    const offset = i === 0 ? s.offset : Math.max(s.offset, prev);
    prev = offset;
    return { offset, c: [to8(s.color.r), to8(s.color.g), to8(s.color.b), s.color.a] };
  });
  const out: { offset: number; c: number[] }[] = [];
  stops.forEach((b, i) => {
    const a = stops[i - 1];
    if (a !== undefined && b.offset > a.offset && a.c[3] !== b.c[3] && a.c.slice(0, 3).some((v, k) => v !== b.c[k]))
      for (let k = 1; k < CONIC_STEPS; k++) {
        const f = k / CONIC_STEPS;
        out.push({ offset: a.offset + (b.offset - a.offset) * f, c: a.c.map((v, j) => v + ((b.c[j] ?? 0) - v) * f) });
      }
    out.push(b);
  });
  // CSS needs two stops; one stop paints its color.
  const only = out.length === 1 ? out[0] : undefined;
  const list = only === undefined ? out : [{ offset: 0, c: only.c }, { offset: 1, c: only.c }];
  // `color(srgb …)` takes floats from 0 to 1 exactly; legacy `rgba()` with fractional parts may be rounded to 8 bits.
  const stopCss = list.map((s) => {
    const [r, gr, b, a] = s.c.map(fmt);
    return `color(srgb ${String(r)} ${String(gr)} ${String(b)} / ${String(a)}) ${fmt(s.offset * 100)}%`;
  }).join(", ");
  return `conic-gradient(from ${fmt(g.angle)}deg at ${fmt(g.center[0])}px ${fmt(g.center[1])}px in srgb, ${stopCss})`;
}

/**
 * Draws one frame of `model` into `container` (replacing its content) and returns the frame's readiness promises.
 * Throws an `OX_SCENE` (code 1) or `OX_USAGE` (code 2) error before writing anything when the model is refused.
 */
export function mountDom(model: readonly Node2D[], container: DomContainer, options: MountDomOptions): DomMount {
  const { width, height } = options;
  if (!(finite(width) && finite(height) && width > 0 && height > 0)) throw usageError(`mountDom frame ${show(width)}×${show(height)}`);
  let root = rootStates.get(container);
  if (root === undefined) {
    const ids = nextRootIds();
    root = { ids, scene: `${ids}s-`, tree: null };
    rootStates.set(container, root);
  }
  const state = root;
  const measure = options.measureText ?? browserMeasure;
  // Runs in several fonts are measured piece by piece (the browser canvas shapes one font at a time).
  const missingMetrics = (): never => {
    throw usageError("<Text> runs in several fonts in the DOM backend with its own measureText need its fontMetrics");
  };
  const runEngine: RunEngine = {
    measureRuns: options.measureRuns ?? sumOfPieces(measure),
    fontMetrics: options.fontMetrics ?? (options.measureText === undefined ? browserFontMetrics : missingMetrics),
  };
  let memo: LayoutMemo | undefined = measure === browserMeasure ? browserMemo() : memos.get(measure);
  if (memo === undefined) {
    memo = new Map();
    memos.set(measure, memo);
  }
  const lines = memo;
  const host: ImageHost = {
    loadImage: options.loadImage ?? null, readImage: options.readImage ?? browserReadImage,
    cutImage: options.cutImage ?? null, isAddress: options.isStaticFile ?? rootRelative,
  };
  const pending: Promise<unknown>[] = [];
  let own = 0;
  const ownId = (): string => `${state.ids}o-${String(own++)}`;
  /**
   * Elements outside a `Shot` under groups that hold one: the wrappers of those groups (outermost first), until each
   * group has its own around them (`joinLoose`).
   */
  const looseIn = new Map<VElement, readonly Wrapper[]>();
  /** Scene SVG ids in the frame, their element paths; each `Svg`'s ids, references and `<use>` elements. */
  const sceneIds = new Map<string, string>();
  const svgs: { ids: string[]; refs: SceneRef[]; elements: Map<string, SvgElement>; uses: UseRef<SvgElement>[] }[] = [];

  // The shot rules (no nesting, at most 2 shots); each `Shot` and each layer outside one takes its panel.
  const panels = shotPanels(model);
  const cursor = new PanelCursor(panels.some((p) => p.isolated !== false));
  const top: Frame = { m: IDENTITY, base: IDENTITY, w: width, h: height, turned: [], deferred: [], inShot: false, under: true, path: "" };
  const { els } = walk(model, top);
  checkSvgReferences(svgs);
  for (const svg of svgs) {
    checkUseCycles(svg.uses, {
      elements: svg.elements, isUse: (n) => n.type === "use",
      href: (n) => sceneValue(n, "href") ?? sceneValue(n, "xlink:href"),
      children: (n) => (n.children ?? []).filter((c): c is SvgElement => typeof c === "object"),
    });
  }
  const rootEl = el(HTML_NS, "div", [
    ["data-ox-root", "true"],
    ["style", css([
      ["position", "absolute"], ["left", 0], ["top", 0], ["width", width], ["height", height], ["overflow", "hidden"],
      ["isolation", "isolate"], ...(options.transparent === true ? [] : [["background", "rgb(0,0,0)"] as const]),
    ])],
  ], els);
  const doc = container.ownerDocument;
  if (doc === null) throw usageError("mountDom: the container has no ownerDocument");
  const hashes = new Map<VElement, number>();
  hashOf(rootEl, hashes);
  // The root written last is patched while it is the container's only child; anything else there = a fresh mount.
  const previous = state.tree !== null && container.firstChild === state.tree.node && container.lastChild === state.tree.node ? state.tree : null;
  // Until the frame is written, a throw (a host slot's fill) leaves the next call a fresh mount.
  state.tree = null;
  if (previous === null) {
    const tree = write(doc, rootEl, hashes);
    container.replaceChildren(tree.node as never);
    state.tree = tree;
  } else {
    try {
      state.tree = patch(doc, previous, rootEl, hashes);
    } catch (e) {
      // No half-written frame stays in the container.
      container.replaceChildren();
      throw e;
    }
  }
  return { pending };

  // ---- Walk ----

  /** Each run of `els` outside a `Shot` in one element of the group at `depth` (`own`, else as `looseIn` has it). */
  function joinLoose(els: readonly VElement[], depth: number, own: Wrapper | null): VElement[] {
    const out: VElement[] = [];
    let run: VElement[] = [];
    els.forEach((e, i) => {
      const wrappers = looseIn.get(e);
      if (wrappers === undefined) {
        out.push(e);
        return;
      }
      run.push(e);
      const next = els[i + 1];
      if (next !== undefined && looseIn.has(next)) return;
      const joined = wrapIn([own ?? wrappers[depth] as Wrapper], run);
      if (depth > 0) for (const j of joined) looseIn.set(j, wrappers);
      out.push(...joined);
      run = [];
    });
    return out;
  }

  /** `mask`: the parent `Group`'s hook for a `Mask` child (elsewhere a `Mask` is code 1). */
  function walk(list: readonly unknown[], frame: Frame, mask?: (node: AnyNode, here: Frame) => void): Out {
    const els: VElement[] = [];
    const items: Item[] = [];
    const seen = new Map<string, number>();
    for (const raw of list) {
      const isText = typeof raw === "string" || typeof raw === "number";
      const kind = isText ? "text" : typeof raw === "object" && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
      const name = typeof kind === "string" ? kind : "?";
      const index = seen.get(name) ?? 0;
      seen.set(name, index + 1);
      const path = `${frame.path === "" ? "" : `${frame.path} > `}${name}[${String(index)}]`;
      if (isText) throw sceneError(`text ${JSON.stringify(String(raw))} outside <Text> and <Svg>, at ${path}`);
      if (typeof kind !== "string") throw sceneError(`not a 2D model node (an object with a kind), at ${path}`);
      const node = raw as AnyNode;
      if (!KIND_SET.has(kind))
        throw sceneError(`<${kind}> is not a 2D primitive: HTML is not supported and SVG elements go inside <Svg>, at ${path}`);
      if (hasStyle(node)) throw sceneError(`${styleRefusal(kind)}, at ${path}`);
      // The layer-break hint: checked as natively; the DOM draws the same either way.
      if (HINTED.has(kind)) layerHint(node, `<${kind}>`, path);
      let here: Frame = { ...frame, path, under: frame.under || items.length > 0 };
      // A layer outside a `Shot` takes its panel.
      const loose = !frame.inShot && LAYERS.has(kind);
      const panel = loose ? cursor.loose() : undefined;
      // A `Group` with a backdrop blur draws its backdrop in the panel it is in, as a layer (`opensPanel`).
      const backdropPanel = !frame.inShot && !loose && opensPanel(node) ? cursor.loose() : undefined;
      // The groups above a `Shot` (`deferred`) are drawn around the nodes under them with no `Shot` in it (`joinLoose`),
      // so what it holds is placed in their boxes as in the shot's.
      let wrapped: Wrappers | null = null;
      const holdsShot = kind === "Shot" || (kind === "Group" && countShots(node.children ?? []) > 0);
      if (!frame.inShot && frame.deferred.length > 0 && !holdsShot) {
        wrapped = deferredWrappers(frame, true);
        if (wrapped === null) {
          // A degenerate clip: nothing drawn, its layers still take their panels.
          if (kind === "Group") cursor.skip(node.children ?? []);
          continue;
        }
        here = { ...here, base: wrapped.base, deferred: [] };
      }
      let out: Out | null;
      switch (kind) {
        case "Shot":
          out = shot(node, here);
          break;
        case "Group":
          out = group(node, here, backdropPanel);
          break;
        case "Mask":
          if (mask === undefined) throw sceneError(`a <Mask> is only a direct child of a <Group>, at ${path}`);
          mask(node, here);
          out = null;
          break;
        case "Rect":
          out = leaf(rect(node, here), here);
          break;
        case "Text":
          out = leaf(text(node, here), here);
          break;
        case "Svg":
          out = leaf(svg(node, here), here);
          break;
        case "Sprite":
          out = sprite(node, here);
          break;
        case "Video":
          out = leaf(video(node, here), here);
          break;
        default:
          out = leaf(stage(node as unknown as StageNode, here), here);
      }
      if (out === null) continue;
      if (wrapped !== null) for (const e of out.els) looseIn.set(e, wrapped.wrappers);
      els.push(...out.els);
      items.push(...(panel === undefined ? out.items : out.items.map((i) => ({ ...i, shot: panel }))));
    }
    return { els, items };
  }

  /**
   * The wrappers of the groups `frame` defers (outermost first) and the base inside them; `null` = degenerate. The
   * deferred groups start at the frame root (every group above them holds the `Shot` too), so the base starts at the
   * identity. Inside a shot their blends are left out: the shot carries the blend (`PanelTransform.blend`).
   */
  function deferredWrappers(frame: Frame, withBlend: boolean, shotIndex?: number): Wrappers | null {
    const wrappers: Wrapper[] = [];
    let base: Matrix = IDENTITY;
    for (const d of frame.deferred) {
      const g = withBlend ? d.g : { ...d.g, blend: "normal" as const };
      let fx = d.fx;
      if (d.mask !== undefined && shotIndex !== undefined) {
        // Its `Mask` child in the shot's box and panel: walked in the group's element, as without a `Shot`.
        const dm = d.mask;
        const plain = groupWrapper(g, d.m, base, null, d.plane);
        if (plain === null) return null;
        const out = walk(dm.node.children ?? [], {
          m: d.m, ...(d.plane === undefined ? {} : { plane: d.plane }), base: plain.base, w: d.g.w, h: d.g.h, turned: dm.turned,
          deferred: [], inShot: true, under: false, path: dm.path,
        });
        const mask = out.items.length === 0 ? null : { els: out.els, mode: dm.mode, op: dm.op };
        fx = { ...effectsFx(dm.effects, linearOf(d.m, d.plane, d.g), plain.base, mask), rooted: d.fx?.rooted ?? false };
        dm.walked = { items: out.items, fx };
      }
      const w0 = groupWrapper(g, d.m, base, fx, d.plane);
      const w = w0 === null || fx === null ? w0 : { ...w0, defs: fx.defs };
      if (w === null) return null;
      wrappers.push(w);
      base = w.base;
    }
    return { wrappers, base };
  }

  /** `content` inside the wrappers, the first outermost. */
  function wrapIn(wrappers: readonly Wrapper[], content: VElement[]): VElement[] {
    let out = content;
    for (let i = wrappers.length - 1; i >= 0; i--) {
      const w = wrappers[i] as Wrapper;
      out = [el(HTML_NS, "div", [...w.attrs, ["style", css(w.style)]], [...(w.defs ?? []), ...out])];
    }
    return out;
  }

  function leaf(v: { el: VElement; lowered: Lowered } | null, frame: Frame): Out | null {
    return v === null ? null : { els: [v.el], items: [{ ...v.lowered, depth: 0, path: frame.path }] };
  }

  // ---- Shot ----

  function shot(node: AnyNode, frame: Frame): Out | null {
    const panel = panelOf(node as never);
    const index = cursor.shot();
    // The groups above the shot draw inside its box (`deferred`): the shot's own transform comes after their matrix,
    // clips and opacity, as natively (the clips apply in output px, before the `PanelTransform`).
    const wrapped = deferredWrappers(frame, false, index);
    const inner: Frame = { ...frame, base: wrapped?.base ?? IDENTITY, deferred: [], inShot: true, under: false };
    const out = walk(node.children ?? [], inner);
    const items = out.items.map((i) => ({ ...i, shot: index }));
    // Skipped at scale ≤ 1e-6 or opacity ≤ 0, under a degenerate clip, or with nothing drawn (a `Mask` around it may
    // then mask the layers beside it, its definitions in the frame once); its content is still checked.
    if (panel.scale <= 1e-6 || panel.opacity <= 0 || wrapped === null || items.length === 0) return { els: [], items };
    const content = wrapIn(wrapped.wrappers, out.els);
    // Shot px → frame px: about the frame center, scaled, moved by (x, y) of the frame.
    const m = multiply(multiply(translate((0.5 + panel.x) * width, (0.5 + panel.y) * height), scale(panel.scale, panel.scale)), translate(-width / 2, -height / 2));
    const style: [string, string | number][] = [
      ["position", "absolute"], ["left", 0], ["top", 0], ["width", width], ["height", height], ["overflow", "hidden"],
      ["isolation", "isolate"],
    ];
    if (!isIdentity(m)) style.push(["transform-origin", "0 0"], ["transform", cssMatrix(m)]);
    // A backdrop inside reads the shot's accumulator: the shot is its Backdrop Root (Filter Effects 2 §3).
    if (holdsBackdrop(node.children ?? [])) style.push(["filter", "opacity(1)"]);
    if (panel.opacity < 1) style.push(["opacity", panel.opacity]);
    // The blend of the outermost isolating group above it (`shotPanels`).
    const blend = panels[index]?.blend ?? "normal";
    if (blend !== "normal") style.push(["mix-blend-mode", blend]);
    return { els: [el(HTML_NS, "div", [["data-ox", "Shot"], ["style", css(style)]], content)], items };
  }

  // ---- Group ----

  /**
   * A `Group`'s element in the containing element whose coordinates map to frame px by `base`: its box when its clip
   * keeps the box an axis-aligned rectangle (a mirror or quarter turn included), its isolated opacity; `base` for its
   * children. `null` = a degenerate container.
   */
  function groupWrapper(g: GroupBox, m: Matrix, base: Matrix, fx: GroupFx | null = null, plane?: Projective): Wrapper | null {
    const style: [string, string | number][] = [["position", "absolute"], ["left", 0], ["top", 0]];
    let inner = base;
    // In a plane every clip is a clip-path wrapper (`clipped`).
    if (g.clip !== null && rectilinear(m) && plane === undefined) {
      const { radius } = g.clip;
      // The clip box in frame px, its radius scaled per axis.
      const b = bounds(m, [0, 0, g.w, g.h]);
      const target = translate(b[0], b[1]);
      const inv = invert(base);
      if (inv === null) return null;
      const rel = multiply(inv, target);
      style.length = 0;
      style.push(["position", "absolute"], ["left", rel[4]], ["top", rel[5]], ["width", b[2] - b[0]], ["height", b[3] - b[1]], ["overflow", "hidden"]);
      if (radius > 0) {
        const rx = radius * (Math.abs(m[0]) + Math.abs(m[2]));
        const ry = radius * (Math.abs(m[1]) + Math.abs(m[3]));
        style.push(["border-radius", near(rx, ry) ? rx : `${fmt(rx)}px / ${fmt(ry)}px`]);
      }
      inner = target;
    }
    // Isolated: CSS `opacity` composites the subtree separately, then multiplies it once; a `blend` composites it
    // separately too, then blends it into its parent (CSS `mix-blend-mode`). Its effects: CSS applies `filter`, then
    // the element's clip, `mask` and `opacity` — the native backend's order, the `overflow` clip cutting the content
    // before the filter. Isolated as a compositor group.
    if (fx !== null) {
      style.push(["isolation", "isolate"]);
      // A backdrop inside reads this group's accumulator: a `filter` or `mask` makes it a Backdrop Root (Filter Effects
      // 2 §3), and without either an identity filter does.
      if (fx.filter !== null) style.push(["filter", fx.filter]);
      else if (fx.mask === null && fx.rooted) style.push(["filter", "opacity(1)"]);
      if (fx.mask !== null) style.push(["mask", fx.mask]);
    }
    if (g.opacity < 1) style.push(["opacity", g.opacity]);
    if (g.blend !== "normal") style.push(["mix-blend-mode", g.blend]);
    const attrs: [string, string][] = [["data-ox", "Group"]];
    if (g.opacity < 1) attrs.push(["data-ox-opacity", String(g.opacity)]);
    if (g.blend !== "normal") attrs.push(["data-ox-blend", g.blend]);
    return { attrs, style, base: inner };
  }

  function group(node: AnyNode, frame: Frame, backdropPanel?: number): Out | null {
    const g = groupBox(node, frame.w, frame.h, frame.path);
    const effects = groupEffectsOf(node, frame.path);
    const children = node.children ?? [];
    if (g.opacity <= 0) {
      // Its shots and layers still take their panels, as `shotPanels` counts them.
      if (!frame.inShot) cursor.skip(children);
      return null;
    }
    const isolated = g.opacity < 1 || g.blend !== "normal";
    // A projective matrix opens a plane: the box is the plane, its px the plane's.
    const plane = g.plane === null ? frame.plane : multiply3(fullOf(frame.m, frame.plane), g.plane);
    const m = g.plane === null ? multiply(frame.m, g.local) : IDENTITY;
    const planeField = plane === undefined ? {} : { plane };
    // A clip under a rotation or skew, or in a plane: a clip-path wrapper around each leaf.
    const turned = g.clip !== null && (!rectilinear(m) || plane !== undefined)
      ? [...frame.turned, { m, w: g.w, h: g.h, radius: g.clip.radius, ...(plane === undefined ? {} : { p: fullOf(m, plane) }) }]
      : frame.turned;
    const under = !(isolated || effects.isolates || hasMask(children)) && frame.under;
    const reaches = g.blend !== "normal" || effects.backdrop > 0;
    if (countShots(children) > 0) {
      // Above a `Shot`: drawn inside each shot's box (`shot`), so no element here; its `Mask` child too, in the shot's
      // panel. A backdrop around a `Shot` is code 2 (as natively).
      if (effects.backdrop > 0 && !frame.inShot) throw usageError(backdropAroundShot(frame.path));
      const maskNode = children.find((c): c is AnyNode => typeof c === "object" && c !== null && (c as { kind?: unknown }).kind === "Mask");
      let dm: DeferredMask | undefined;
      if (maskNode !== undefined) {
        const path = `${frame.path === "" ? "" : `${frame.path} > `}Mask[0]`;
        const { mode, op } = maskOf(maskNode, path);
        if (countShots(maskNode.children ?? []) > 0) throw sceneError(`a <Mask> holds no <Shot>, at ${path}`);
        dm = { node: maskNode, path, mode, op, effects, turned: frame.turned };
      }
      const fx = effects.isolates || dm !== undefined ? { ...effectsFx(effects, linearOf(m, plane, g), frame.base, null), rooted: holdsBackdrop(children) } : null;
      let masks = 0;
      const entry: Deferred = { g, m, ...planeField, fx, ...(dm === undefined ? {} : { mask: dm }) };
      const inner = walk(children, { ...frame, m, ...planeField, w: g.w, h: g.h, turned, under, deferred: [...frame.deferred, entry] }, (_, here) => {
        if (++masks > 1) throw sceneError(`a <Group> has at most one <Mask>, at ${here.path}`);
      });
      // An empty mask keeps nothing (`source-in`), as natively: its content is in no panel.
      if (dm?.op === "source-in" && dm.walked?.items.length === 0) return null;
      const loose = inner.items.filter((i) => i.shot !== undefined && panels[i.shot]?.isolated === false);
      // Where its `Shot` draws nothing, its `Mask` child masks the layers beside it, in their panel, as natively.
      const beside = dm?.walked !== undefined && loose.length > 0 && loose.length === inner.items.length ? dm.walked : undefined;
      const masked = beside === undefined ? null : groupWrapper(g, m, deferredWrappers(frame, true)?.base ?? IDENTITY, beside.fx, plane);
      const els = joinLoose(inner.els, frame.deferred.length, masked === null || beside === undefined ? null : { ...masked, defs: beside.fx.defs });
      const panel = inner.items[0]?.shot;
      const maskItems = (dm?.walked?.items ?? []).map((i): Item => (panel === undefined ? i : { ...i, shot: panel }));
      const all = [...inner.items, ...maskItems];
      const first = all[0];
      const effected = hasEffects(effects, maskItems.length > 0);
      if ((isolated || effected) && all.some((i) => i.shot !== first?.shot))
        throw sceneError(`a <Group> with ${effected ? "a filter, mask or backdropBlur" : g.blend === "normal" ? "opacity" : "blend"} spans more than one panel (a <Shot>, or the layers outside one between shots), at ${frame.path}`);
      // In a shot its blend is the shot's (`PanelTransform.blend`); around layers outside a shot it is a group's.
      const inShotPanel = first?.shot !== undefined && panels[first.shot]?.isolated !== false;
      const blend = inShotPanel ? "normal" : g.blend;
      if (effected) return { els, items: isolate(inner.items, true, "normal", frame.path, true, reaches) };
      // An effect that does nothing still isolates, as natively.
      if (!isolated && (effects.isolates || dm !== undefined) && (loose.some(reachesUnder) || blendsShot(children))) {
        if (inner.items.some((i) => i.shot !== first?.shot)) throw sceneError(effectAcrossPanels(frame.path));
        if (frame.under && loose.length > 0) return { els, items: isolate(inner.items, true, "normal", frame.path, true) };
      }
      return { els, items: isolate(inner.items, g.opacity < 1 || blend !== "normal", blend, frame.path) };
    }
    // The base of its element: as `groupWrapper` places it (its clip box, or the containing element's).
    const plain = groupWrapper(g, m, frame.base, null, plane);
    if (plain === null) {
      if (!frame.inShot) cursor.skip(children);
      return null;
    }
    // Its `Mask` child: walked in the group's element, under the clips above it, not its own.
    const masked: { out: Out; mode: "alpha" | "luma"; op: "source-in" | "destination-out" }[] = [];
    const maskHook = (maskNode: AnyNode, here: Frame): void => {
      if (masked.length > 0) throw sceneError(`a <Group> has at most one <Mask>, at ${here.path}`);
      const { mode, op } = maskOf(maskNode, here.path);
      if (countShots(maskNode.children ?? []) > 0) throw sceneError(`a <Mask> holds no <Shot>, at ${here.path}`);
      masked.push({ out: walk(maskNode.children ?? [], { ...here, m, ...planeField, base: plain.base, w: g.w, h: g.h, turned: frame.turned, under: false }), mode, op });
    };
    // Without a `Shot` inside, its layers are in one panel.
    const inner = walk(children, { ...frame, m, ...planeField, base: plain.base, w: g.w, h: g.h, turned, under }, maskHook);
    const found = masked[0];
    // An empty mask keeps nothing (`source-in`) or cuts nothing (`destination-out`), as natively.
    if (found?.out.items.length === 0 && found.op === "source-in") return null;
    const mask = found?.out.items.length === 0 ? undefined : found;
    if (!hasEffects(effects, mask !== undefined)) {
      if ((effects.isolates || found !== undefined) && !isolated) {
        // An effect that does nothing still isolates, as natively.
        const w = groupWrapper(g, m, frame.base, { filter: null, defs: [], mask: null, rooted: holdsBackdrop(children) }, plane) ?? plain;
        const forced = frame.under && inner.items.some(reachesUnder);
        return { els: [el(HTML_NS, "div", [...w.attrs, ["style", css(w.style)]], inner.els)], items: isolate(inner.items, forced, "normal", frame.path, true) };
      }
      return { els: [el(HTML_NS, "div", [...plain.attrs, ["style", css(plain.style)]], inner.els)], items: isolate(inner.items, isolated, g.blend, frame.path) };
    }
    // A group with effects: a compositor group, its backdrop a sibling before its element.
    const backdrop = effects.backdrop > 0 ? [backdropItem(frame.path, backdropPanel)] : [];
    if (inner.items.length === 0 && backdrop.length === 0) return null;
    const all = [...backdrop, ...inner.items, ...(mask?.out.items ?? [])];
    const first = all[0];
    if (all.some((i) => i.shot !== first?.shot))
      throw sceneError(effectAcrossPanels(frame.path));
    const fx: GroupFx = {
      ...effectsFx(effects, linearOf(m, plane, g), plain.base, mask === undefined ? null : { els: mask.out.els, mode: mask.mode, op: mask.op }),
      rooted: holdsBackdrop(children),
    };
    const w = groupWrapper(g, m, frame.base, fx, plane);
    if (w === null) return null;
    const els: VElement[] = [];
    if (effects.backdrop > 0) els.push(backdropEl(g, effects.backdrop, m, plane, w, fx));
    els.push(el(HTML_NS, "div", [...w.attrs, ["data-ox-effects", "true"], ["style", css(w.style)]], [...fx.defs, ...inner.els]));
    const items = [
      ...isolate([...backdrop, ...inner.items], true, "normal", frame.path, true, reaches),
      ...isolate(isolate(mask?.out.items ?? [], true, "normal", frame.path, true), true, "normal", frame.path, true, reaches),
    ];
    return { els, items };
  }

  /** The depth check's item of a group's backdrop: a layer of the group, in the panel the group draws in. */
  function backdropItem(path: string, panel: number | undefined): Item {
    return { kind: "layer", blend: "normal", depth: 0, path, ...(panel === undefined ? {} : { shot: panel }) };
  }

  /**
   * A group's effects in CSS, lengths in frame px (σ = radius / 2 · √|det j|, a shadow's offset through `j`, the group
   * matrix's linear part or, in a plane, its Jacobian: `effectLinear`): `blur(σ)`; `drop-shadow(dx dy 2σ color)` (CSS
   * takes 2σ); a colour matrix as an SVG `feColorMatrix` on straight sRGB, with a gate that keeps a pixel of alpha 0
   * transparent when the alpha row adds a constant. The mask: an SVG `<mask>` (alpha) of its subtree in a
   * `<foreignObject>`, filtered to its alpha or its luma (BT.709 weights on the premultiplied colour, `feComposite`
   * arithmetic with the alpha) and inverted for `destination-out`. The definitions cover the frame, in the group
   * element's px (`base`).
   */
  function effectsFx(
    e: GroupEffects, m: Matrix /* `j` */, base: Matrix,
    mask: { els: VElement[]; mode: "alpha" | "luma"; op: "source-in" | "destination-out" } | null,
  ): GroupFx {
    const k = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
    const sigma = (radius: number): number => (radius / 2) * k;
    // The frame in the element's px, grown by every filter's reach.
    let reach = 0;
    for (const f of e.filters) if (f.kind !== "colorMatrix") reach += 3 * sigma(f.radius) + (f.kind === "dropShadow" ? Math.abs(f.x * k) + Math.abs(f.y * k) : 0);
    const inv = invert(base) ?? IDENTITY;
    const r = grow(bounds(inv, [0, 0, width, height]), Math.ceil(reach) + 1);
    const region = { x: r[0], y: r[1], width: r[2] - r[0], height: r[3] - r[1] };
    const defs: VElement[] = [];
    const parts: string[] = [];
    for (const f of e.filters) {
      switch (f.kind) {
        case "blur":
          parts.push(`blur(${fmt(sigma(f.radius))}px)`);
          break;
        case "dropShadow": {
          const dx = m[0] * f.x + m[2] * f.y;
          const dy = m[1] * f.x + m[3] * f.y;
          const { r: cr, g: cg, b: cb, a } = f.color;
          parts.push(`drop-shadow(${fmt(dx)}px ${fmt(dy)}px ${fmt(2 * sigma(f.radius))}px color(srgb ${fmt(cr)} ${fmt(cg)} ${fmt(cb)} / ${fmt(a)}))`);
          break;
        }
        case "colorMatrix": {
          const id = ownId();
          const gate = (f.matrix[19] ?? 0) !== 0;
          defs.push(svgEl("filter", { id, filterUnits: "userSpaceOnUse", ...region, "color-interpolation-filters": "sRGB" },
            svgEl("feColorMatrix", { in: "SourceGraphic", type: "matrix", values: f.matrix.map(fmt).join(" "), result: "m" }),
            ...(gate
              ? [
                svgEl("feComponentTransfer", { in: "SourceAlpha", result: "g" }, svgEl("feFuncA", { type: "discrete", tableValues: `0${" 1".repeat(255)}` })),
                svgEl("feComposite", { in: "m", in2: "g", operator: "in" }),
              ]
              : [])));
          parts.push(`url(#${id})`);
          break;
        }
      }
    }
    let maskCss: string | null = null;
    if (mask !== null) {
      const fid = ownId();
      const mid = ownId();
      const row = mask.mode === "luma" ? "0.2126 0.7152 0.0722 0" : "0 0 0 1";
      defs.push(
        svgEl("filter", { id: fid, filterUnits: "userSpaceOnUse", ...region, "color-interpolation-filters": "sRGB" },
          svgEl("feColorMatrix", { in: "SourceGraphic", type: "matrix", values: `0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 ${row} 0`, result: "v" }),
          ...(mask.mode === "luma" ? [svgEl("feComposite", { in: "v", in2: "SourceAlpha", operator: "arithmetic", k1: 1, k2: 0, k3: 0, k4: 0, result: "v" })] : []),
          ...(mask.op === "destination-out" ? [svgEl("feComponentTransfer", { in: "v" }, svgEl("feFuncA", { type: "linear", slope: -1, intercept: 1 }))] : [])),
        svgEl("mask", { id: mid, maskUnits: "userSpaceOnUse", ...region, style: "mask-type: alpha" },
          svgEl("g", { filter: `url(#${fid})` },
            svgEl("foreignObject", { ...region },
              el(HTML_NS, "div", [["style", css([["position", "absolute"], ["left", -region.x], ["top", -region.y]])]], mask.els)))),
      );
      maskCss = `url(#${mid})`;
    }
    const svgDefs = defs.length === 0 ? [] : [el(SVG_NS, "svg", [["data-ox-defs", "true"], ["width", "0"], ["height", "0"], ["style", "position: absolute"]], [svgEl("defs", {}, ...defs)])];
    return { filter: parts.length === 0 ? null : parts.join(" "), defs: svgDefs, mask: maskCss };
  }

  /**
   * A group's backdrop: a sibling before its element at the element's origin, its box (under the group's own clip and
   * its radius) as `clip-path`, `backdrop-filter: blur(σ)`, the group's opacity and mask. CSS blurs the backdrop root's
   * content (the nearest compositor group, shot or root above), as natively the parent's accumulator.
   */
  function backdropEl(g: GroupBox, radius: number, m: Matrix, plane: Projective | undefined, w: Wrapper, fx: GroupFx): VElement {
    if (plane !== undefined) {
      // In a plane: the box in its own px, drawn in perspective, the blur σ by `effectLinear`.
      const j = linearOf(m, plane, g);
      const rel = multiply3(lift(invert(w.base) ?? IDENTITY), fullOf(m, plane));
      const style: [string, string | number][] = [
        ["position", "absolute"], ["left", 0], ["top", 0], ["width", g.w], ["height", g.h], ["transform-origin", "0 0"],
        ["transform", cssTransform(rel)],
        ["clip-path", clipPathOf(IDENTITY, g.w, g.h, g.clip?.radius ?? 0)],
        ["backdrop-filter", `blur(${fmt((radius / 2) * Math.sqrt(Math.abs(j[0] * j[3] - j[1] * j[2])))}px)`],
      ];
      if (fx.mask !== null) style.push(["mask", fx.mask]);
      if (g.opacity < 1) style.push(["opacity", g.opacity]);
      return el(HTML_NS, "div", [["data-ox", "Backdrop"], ["style", css(style)]]);
    }
    const inv = invert(w.base) ?? IDENTITY;
    const local = multiply(inv, m);
    const b = bounds(local, [0, 0, g.w, g.h]);
    const k = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
    const at = w.style.filter(([key]) => key === "left" || key === "top");
    const style: [string, string | number][] = [
      ["position", "absolute"], ...(at.length === 0 ? [["left", 0], ["top", 0]] as [string, number][] : at),
      // Its box from the element's origin: what lies above or left of it is outside every clip above (`groupWrapper`).
      ["width", Math.max(0, b[2])], ["height", Math.max(0, b[3])],
      ["clip-path", clipPathOf(local, g.w, g.h, g.clip?.radius ?? 0)],
      ["backdrop-filter", `blur(${fmt((radius / 2) * k)}px)`],
    ];
    if (fx.mask !== null) style.push(["mask", fx.mask]);
    if (g.opacity < 1) style.push(["opacity", g.opacity]);
    return el(HTML_NS, "div", [["data-ox", "Backdrop"], ["style", css(style)]]);
  }

  /**
   * The depth check's items of an isolated group (counted as the native lowering nests them, `isolationOf`; a group
   * with a `blend` other than `normal` is always a compositor group); `reaches`: it blends with or blurs what lies under it.
   */
  function isolate(items: Item[], isolated: boolean, blend: Blend, path: string, forced = false, reaches = blend !== "normal"): Item[] {
    if (!isolated) return items;
    switch (blend === "normal" && !forced ? isolationOf(items, items.some((i) => i.depth > 0)) : "group") {
      case "none":
        return [];
      case "vector":
        return [{ kind: "vector", blend: "normal", depth: 0, path: items[0]?.path ?? path, ...(items[0]?.shot === undefined ? {} : { shot: items[0].shot }) }];
      case "multiplier":
        return items;
      case "group": {
        const grouped = items.map((i) => ({ ...i, depth: i.depth + 1, reaches }));
        for (const i of grouped) checkGroupDepth(i.depth, i.path);
        return grouped;
      }
    }
  }

  // ---- Leaves ----

  /** A leaf's position: its box matrix relative to the containing element; `null` = a degenerate container. */
  function leafStyle(frame: Frame): [string, string | number][] | null {
    const inv = invert(frame.base);
    if (inv === null) return null;
    const style: [string, string | number][] = [["position", "absolute"], ["left", 0], ["top", 0], ["transform-origin", "0 0"]];
    if (frame.plane !== undefined) {
      // In a plane: the box → the containing element's px in perspective.
      style.push(["transform", cssTransform(multiply3(lift(inv), fullOf(frame.m, frame.plane)))]);
      return style;
    }
    const rel = multiply(inv, frame.m);
    if (!isIdentity(rel)) style.push(["transform", cssMatrix(rel)]);
    return style;
  }

  /**
   * A leaf under the frame's rotated or skewed clips: one wrapper per clip, outermost first, each a `clip-path` in the
   * containing element's px; a leaf with a `blend` other than `normal` blends from the outermost wrapper (CSS
   * `mix-blend-mode`). Without such clips: the leaf with its blend.
   */
  function clipped(frame: Frame, leafOf: (style: [string, string | number][]) => VElement, style: [string, string | number][], blend: Blend): VElement {
    const screen: [string, string][] = blend === "normal" ? [] : [["mix-blend-mode", blend]];
    if (frame.turned.length === 0) return leafOf([...style, ...screen]);
    const inv = invert(frame.base) ?? IDENTITY;
    if (frame.turned.some((c) => c.p !== undefined)) return clippedInPlanes(frame, inv, leafOf, style, screen);
    let node = leafOf(style);
    for (let i = frame.turned.length - 1; i >= 0; i--) {
      const c = frame.turned[i] as TurnedClip;
      node = el(HTML_NS, "div", [["data-ox-clip", "true"], ["style", css([
        ["position", "absolute"], ["left", 0], ["top", 0], ["clip-path", clipPathOf(multiply(inv, c.m), c.w, c.h, c.radius)],
        ...(i === 0 ? screen : []),
      ])]], [node]);
    }
    return node;
  }

  /**
   * A leaf under clips of which one lies in a plane: each wrapper takes the coordinates of its clip's box (its
   * transform from the wrapper outside it), so its `clip-path` is the box in its own px, as a projective map cannot
   * draw a rounded corner's image as an ellipse; the leaf's transform is from the innermost clip's box.
   */
  function clippedInPlanes(
    frame: Frame, inv: Matrix, leafOf: (style: [string, string | number][]) => VElement, style: [string, string | number][],
    screen: [string, string][],
  ): VElement {
    // Box px → frame px of each clip, outermost first.
    const maps = frame.turned.map((c) => c.p ?? lift(c.m));
    const leafMap = fullOf(frame.m, frame.plane);
    const last = maps[maps.length - 1];
    const backLast = last === undefined ? null : invert3(last);
    const leafRel = backLast === null ? null : multiply3(backLast, leafMap);
    let node = leafOf([...style.filter(([k]) => k !== "transform"), ...(leafRel === null ? [] : [["transform", cssTransform(leafRel)] as [string, string]])]);
    for (let i = frame.turned.length - 1; i >= 0; i--) {
      const c = frame.turned[i] as TurnedClip;
      const outer = i === 0 ? lift(inv) : invert3(maps[i - 1] as Projective);
      const rel = outer === null ? null : multiply3(outer, maps[i] as Projective);
      node = el(HTML_NS, "div", [["data-ox-clip", "true"], ["style", css([
        ["position", "absolute"], ["left", 0], ["top", 0], ["transform-origin", "0 0"],
        ...(rel === null ? [] : [["transform", cssTransform(rel)] as [string, string]]),
        ["clip-path", clipPathOf(IDENTITY, c.w, c.h, c.radius)],
        ...(i === 0 ? screen : []),
      ])]], [node]);
    }
    return node;
  }

  /** The outer `<svg>` of a vector or sprite leaf. */
  function leafSvg(primitive: string, layer: string, frame: Frame, style: [string, string | number][], overflow: string, extra: [string, string][], children: VElement[]): VElement {
    return el(SVG_NS, "svg", [
      ["data-ox", primitive], ["data-ox-layer", layer], ["style", css(style)], ["width", String(frame.w)], ["height", String(frame.h)],
      ...extra, ["overflow", overflow],
    ], children);
  }

  function rect(node: AnyNode, frame: Frame): { el: VElement; lowered: Lowered } | null {
    const shape = rectShape(node, frame.path);
    if (shape === null) return null;
    // Natively a solid, axis-aligned `Rect` is a `Solid` layer.
    const solid = solidFill(shape, frame.m) !== null;
    const blend = blendOf(node.blend, "<Rect>", frame.path);
    const { fill, stroke, strokeWidth, inset, rx } = shape;
    const iw = frame.w - 2 * inset;
    const ih = frame.h - 2 * inset;
    const style = leafStyle(frame);
    if (iw <= 0 || ih <= 0 || style === null) return null;
    const attrs: Record<string, string | number | undefined> = {};
    if (inset > 0) Object.assign(attrs, { x: inset, y: inset });
    Object.assign(attrs, { width: iw, height: ih });
    if (rx > 0) Object.assign(attrs, { rx, ry: rx });
    const shapeAttrs = { ...attrs };
    const defs: VElement[] = [];
    const color = fill === null ? null : "r" in fill ? fill : degenerateColor(fill);
    let conic: VElement | null = null;
    if (fill === null) attrs.fill = "none";
    else if (color !== null) {
      const c = svgColor(color);
      attrs.fill = c.paint;
      if (c.opacity < 1) attrs["fill-opacity"] = c.opacity;
    } else if (!("r" in fill) && fill.kind === "conic") {
      // SVG has no conic paint: a CSS conic-gradient on a div over the box, clipped to the filled rect.
      const id = ownId();
      defs.push(svgEl("defs", {}, svgEl("clipPath", { id }, svgEl("rect", shapeAttrs))));
      conic = svgEl("foreignObject", { x: 0, y: 0, width: frame.w, height: frame.h, "clip-path": `url(#${id})` },
        el(HTML_NS, "div", [["style", css([["width", "100%"], ["height", "100%"], ["background", conicCss(fill)]])]]));
      attrs.fill = "none";
    } else if (!("r" in fill)) {
      const id = ownId();
      defs.push(svgEl("defs", {}, gradientEl(fill, id)));
      attrs.fill = `url(#${id})`;
    }
    if (stroke !== null) {
      const c = svgColor(stroke);
      Object.assign(attrs, { stroke: c.paint, "stroke-width": strokeWidth, "stroke-opacity": c.opacity < 1 ? c.opacity : undefined });
    }
    const shapes = conic === null ? [svgEl("rect", attrs)] : stroke === null ? [conic] : [conic, svgEl("rect", attrs)];
    const v = clipped(frame, (st) => leafSvg("Rect", solid ? "normal" : "vector", frame, st, "visible", [], [...defs, ...shapes]), style, blend);
    return { el: v, lowered: { kind: solid ? "layer" : "vector", blend } };
  }

  function text(node: AnyNode, frame: Frame): { el: VElement; lowered: Lowered } | null {
    const t = textLayout(node, frame.w, { measure, runs: runEngine }, lines, frame.path);
    // A capability limit, as `queryText`'s: the browser canvas that measures the lines has no variation axes, so a line
    // would wrap and align at another width than it is drawn.
    if (t !== null && (t.font.variations !== "" || (t.runs ?? []).some((r) => r.font.variations !== "")))
      throw usageError(`<Text> font.variations in the DOM backend: the browser canvas that measures its lines has no variation axes, at ${frame.path}`);
    const blend = blendOf(node.blend, "<Text>", frame.path);
    const style = leafStyle(frame);
    if (t === null || style === null) return null;
    const { font, shadow, padded } = t;
    const c = svgColor(t.color);
    const attrs: Record<string, string | number | undefined> = { "font-family": font.family, "font-size": font.size, "font-weight": font.weight };
    if (font.style === "italic") attrs["font-style"] = "italic";
    if (font.letterSpacing !== 0) attrs["letter-spacing"] = font.letterSpacing;
    attrs.fill = c.paint;
    if (c.opacity < 1) attrs["fill-opacity"] = c.opacity;
    Object.assign(attrs, { "text-anchor": t.anchor, "dominant-baseline": t.baseline === "central" ? "central" : undefined, "xml:space": "preserve" });
    const defs: VElement[] = [];
    if (shadow !== null) {
      const id = ownId();
      const sc = svgColor(shadow.color);
      defs.push(svgEl("defs", {}, svgEl("filter", {
        id, filterUnits: "userSpaceOnUse", x: padded[0], y: padded[1], width: padded[2] - padded[0], height: padded[3] - padded[1],
      }, svgEl("feDropShadow", { dx: 0, dy: 0, stdDeviation: shadow.sigma, "flood-color": sc.paint, "flood-opacity": sc.opacity }))));
      attrs.filter = `url(#${id})`;
    }
    const spans = t.lines.flatMap((l, i) => (l.text === "" ? [] : [svgEl("tspan", { x: t.anchorX, y: t.lineY(i) },
      ...lineContent(t, i).map((c) => (typeof c === "string" ? c : svgEl("tspan", Object.fromEntries(c.attrs), c.text))))]));
    const v = clipped(frame, (st) => leafSvg("Text", "vector", frame, st, "visible", [], [...defs, svgEl("text", attrs, ...spans)]), style, blend);
    return { el: v, lowered: { kind: "vector", blend } };
  }

  // ---- Svg ----

  /** The scene's value of an SVG attribute of a model element (by its SVG name), as the native backend reads it. */
  function sceneValue(n: SvgElement, name: string): string | null {
    for (const [prop, value] of Object.entries(n.attributes ?? {}))
      if (prop !== "style" && attributeName(prop) === name) return attributeValue(value, prop, "");
    return null;
  }

  function svg(node: AnyNode, frame: Frame): { el: VElement; lowered: Lowered } | null {
    const { viewBox, preserveAspectRatio } = node;
    if (viewBox !== undefined && typeof viewBox !== "string") throw sceneError(`<Svg> viewBox must be a string, at ${frame.path}`);
    if (preserveAspectRatio !== undefined && typeof preserveAspectRatio !== "string")
      throw sceneError(`<Svg> preserveAspectRatio must be a string, at ${frame.path}`);
    const refs = { ids: [] as string[], refs: [] as SceneRef[], elements: new Map<string, SvgElement>(), uses: [] as UseRef<SvgElement>[] };
    const children = svgChildren(node.children ?? [], frame.path, false, refs);
    svgs.push(refs);
    const blend = blendOf(node.blend, "<Svg>", frame.path);
    const style = leafStyle(frame);
    if (style === null) return null;
    const extra: [string, string][] = [];
    if (viewBox !== undefined) extra.push(["viewBox", viewBox]);
    if (preserveAspectRatio !== undefined) extra.push(["preserveAspectRatio", preserveAspectRatio]);
    const v = clipped(frame, (st) => el(SVG_NS, "svg", [
      ["data-ox", "Svg"], ["data-ox-layer", "vector"], ["style", css(st)], ["width", String(frame.w)], ["height", String(frame.h)],
      ...extra, ["overflow", "hidden"],
    ], children), style, blend);
    return { el: v, lowered: { kind: "vector", blend } };
  }

  /**
   * The elements of SVG children with the refusals of the native backend and the rasterizer (code 1 with the element
   * path): an element outside the rasterizer's table (`<foreignObject>` included), `<style>`, a `style` attribute, a
   * `use`/`textPath`/`tref` reference outside the document, a scene id with the backend's own prefix, an id already in
   * the frame; an `<image>`/`<feImage>` file is sniffed as natively (a readiness promise until read). Descriptive
   * content (`title`, `desc`, `metadata`) draws nothing: only the attribute rules hold there. Ids and `#id` references
   * are written with the root's scene prefix.
   */
  function svgChildren(
    list: readonly unknown[], path: string, descriptive: boolean,
    refs: { ids: string[]; refs: SceneRef[]; elements: Map<string, SvgElement>; uses: UseRef<SvgElement>[] }, depth = 1,
  ): (VElement | string)[] {
    const out: (VElement | string)[] = [];
    const seen = new Map<string, number>();
    for (const raw of list) {
      const child = svgChild(raw, `${path} > ?`);
      if (typeof child === "string") {
        out.push(child);
        continue;
      }
      checkSvgDepth(depth, path);
      const name = child.type;
      const index = seen.get(name) ?? 0;
      seen.set(name, index + 1);
      const attrs = child.attributes ?? {};
      const rawId = attrs.id;
      const here = `${path} > ${name}${typeof rawId === "string" && rawId !== "" ? `#${rawId}` : `[${String(index)}]`}`;
      const fail = (why: string): never => {
        throw sceneError(`${why}, at ${here}`);
      };
      if (!isXmlName(name)) fail(`SVG element name ${JSON.stringify(name)} is not an XML name`);
      const inDescriptive = descriptive || DESCRIPTIVE.has(name);
      if (name === "style") fail(STYLE_ELEMENT);
      if (!inDescriptive) {
        if (name === "foreignObject") fail("<foreignObject> is not supported (no HTML in a frame)");
        if (!ELEMENTS.has(name)) fail(`<${name}> is not supported by the rasterizer`);
      }
      // The attributes by the model's rule (`serialize` in ./svg.ts), the scene's values.
      const written: [string, string][] = [];
      for (const [prop, value] of Object.entries(attrs)) {
        if (prop === "style" && value !== undefined && value !== null) fail(STYLE_ATTRIBUTE);
        if (prop === "dangerouslySetInnerHTML") fail("dangerouslySetInnerHTML in SVG");
        const v = attributeValue(value, prop, here);
        if (v === null) continue;
        const attr = attributeName(prop);
        if (!isXmlName(attr)) fail(`SVG attribute name ${JSON.stringify(attr)} is not an XML name`);
        written.push([attr, v]);
      }
      const get = (a: string): string | null => written.find(([n]) => n === a)?.[1] ?? null;
      const id = get("id");
      if (id?.startsWith(OWN_ID_PREFIX) === true) fail(`SVG id ${JSON.stringify(id)}: the prefix ${OWN_ID_PREFIX} is the engine's own`);
      if (id !== null && id !== "") {
        checkUniqueIds([{ id, path: here }], sceneIds);
        refs.ids.push(id);
        if (!inDescriptive) refs.elements.set(id, child);
      }
      let found: SceneRef[] = [];
      if (!inDescriptive) {
        found = svgReferences(name, here, get);
        refs.refs.push(...found);
        const href = get("href") ?? get("xlink:href");
        if ((name === "use" || name === "textPath" || name === "tref") && href !== null && !href.startsWith("#"))
          fail(`<${name}> href ${JSON.stringify(href)} refers outside the document; only #id references`);
        if (name === "use" && href !== null) refs.uses.push({ node: child, href, path: here });
        if ((name === "image" || name === "feImage") && href !== null && !href.startsWith("#")) {
          const check = imageCheck(host.readImage, href, here);
          if (check !== null) {
            const why = peek(check);
            if (why.pending) pending.push(check);
            else if (why.value !== null) throw refused(href, why.value, here);
          }
        }
      }
      // Written with the root's scene prefix: the id, and each `#id` reference outside descriptive content.
      const referring = new Set(found.map((r) => r.attribute));
      const dom: [string, string][] = written.map(([a, v]) => {
        if (a === "id" && v !== "") return [a, `${state.scene}${v}`];
        return referring.has(a) ? [a, prefixReferences(a, v, state.scene)] : [a, v];
      });
      out.push(el(SVG_NS, name, dom, svgChildren(child.children ?? [], here, inDescriptive, refs, depth + 1)));
    }
    return out;
  }

  // ---- Sprite ----

  function sprite(node: AnyNode, frame: Frame): Out | null {
    const p = node;
    const path = frame.path;
    const { fit, repeat } = spriteMode(p, path);
    const blend = blendOf(p.blend, "<Sprite>", path);
    const tint = tintOf(p.tint, path);
    // The source and the mask: loaded, sniffed and decoded (readiness promises until then).
    const sourceReady = imageOf(p.src, "src", host, path);
    const maskReady = p.mask === undefined ? undefined : imageOf(p.mask, "mask", host, path);
    const sourceImage = peek(sourceReady);
    const maskImage = maskReady === undefined ? undefined : peek(maskReady);
    if (sourceImage.pending) pending.push(sourceReady);
    if (maskReady !== undefined && maskImage?.pending === true) pending.push(maskReady);
    if (sourceImage.pending || maskImage?.pending === true) return null;
    const drawn = drawable(sourceImage.value, p.src, path);
    const maskHref = maskImage === undefined ? undefined : drawable(maskImage.value, p.mask, path).href;
    const { href, size } = drawn;
    const { w, h: bh } = frame;
    const cut = cutoutOf(p.uv, size, repeat, path);
    const sw = size.width;
    const sh = size.height;
    const insideX = cut.x >= -WHOLE_EPS && cut.x + cut.w <= sw + WHOLE_EPS;
    const insideY = cut.y >= -WHOLE_EPS && cut.y + cut.h <= sh + WHOLE_EPS;
    const inside = insideX && insideY;
    // The cutout's own image (`cutoutImage`): a readiness promise until made.
    const wrap = repeat && p.nearest !== true;
    const cutout = wrap || insideX || insideY ? cutoutImage(host, drawn, cut, insideX, insideY, wrap) : null;
    let cutHref = href;
    if (cutout !== null) {
      const made = peek(cutout.href);
      if (made.pending) {
        pending.push(cutout.href);
        return null;
      }
      cutHref = made.value;
    }
    let r: Box = [0, 0, w, bh];
    if (fit !== "fill") {
      const k = fit === "contain" ? Math.min(w / cut.w, bh / cut.h) : Math.max(w / cut.w, bh / cut.h);
      r = [(w - cut.w * k) / 2, (bh - cut.h * k) / 2, (w + cut.w * k) / 2, (bh + cut.h * k) / 2];
    }
    const st = p.srcTransform as SourceTransform | undefined;
    const moved = st === undefined ? null : transformOf(st, w, bh, path, "<Sprite> srcTransform");
    const style = leafStyle(frame);
    if (style === null || (moved !== null && invert(moved) === null)) return null;
    const box: Box = [0, 0, w, bh];
    const v = moved === null ? intersect(r, box) : repeat ? box : intersect(bounds(moved, r), box);
    if (empty(v)) return null;
    const [tileId, sourceId, tintId, maskId] = [ownId(), ownId(), ownId(), ownId()];
    const image = (src: string, at?: Box): VElement => svgEl("image", {
      href: src, x: at?.[0], y: at?.[1], width: at === undefined ? sw : at[2] - at[0], height: at === undefined ? sh : at[3] - at[1],
      preserveAspectRatio: "none", style: p.nearest === true ? "image-rendering: pixelated" : undefined,
    });
    const drawnAt = cutout === null ? undefined : wrap ? grow(cutout.at, 1) : cutout.at;
    const source = (): VElement => image(cutHref, drawnAt);
    const defs: VElement[] = [];
    const viewBox = `${fmt(cut.x)} ${fmt(cut.y)} ${fmt(cut.w)} ${fmt(cut.h)}`;
    const [rx0, ry0, rx1, ry1] = r;
    let content: VElement;
    if (repeat) {
      if (!inside) {
        const [sx0, sy0, sx1, sy1] = cutout?.at ?? [0, 0, sw, sh];
        defs.push(svgEl("pattern", { id: sourceId, patternUnits: "userSpaceOnUse", x: sx0, y: sy0, width: sx1 - sx0, height: sy1 - sy0 }, source()));
      }
      defs.push(svgEl("pattern", {
        id: tileId, patternUnits: "userSpaceOnUse", x: rx0, y: ry0, width: rx1 - rx0, height: ry1 - ry0, viewBox,
        preserveAspectRatio: "none", patternTransform: moved === null ? undefined : cssMatrix(moved),
      }, inside ? source() : svgEl("rect", { x: cut.x, y: cut.y, width: cut.w, height: cut.h, fill: `url(#${sourceId})` })));
      const area = moved === null ? r : box;
      content = svgEl("rect", { x: area[0], y: area[1], width: area[2] - area[0], height: area[3] - area[1], fill: `url(#${tileId})` });
    } else {
      const inner = svgEl("svg", { x: rx0, y: ry0, width: rx1 - rx0, height: ry1 - ry0, viewBox, preserveAspectRatio: "none", overflow: "hidden" }, source());
      content = moved === null ? inner : svgEl("g", { transform: cssMatrix(moved) }, inner);
    }
    const [tr, tg, tb, ta] = tint;
    if (tr !== 1 || tg !== 1 || tb !== 1 || ta !== 1) {
      // Straight color × the tint, alpha × its alpha; channels clamp to 1 (blending in sRGB).
      const values = [tr, 0, 0, 0, 0, 0, tg, 0, 0, 0, 0, 0, tb, 0, 0, 0, 0, 0, ta, 0].map(fmt).join(" ");
      defs.push(svgEl("filter", { id: tintId, filterUnits: "userSpaceOnUse", x: 0, y: 0, width: w, height: bh, "color-interpolation-filters": "sRGB" },
        svgEl("feColorMatrix", { type: "matrix", values })));
      content = svgEl("g", { filter: `url(#${tintId})` }, content);
    }
    if (maskHref !== undefined) {
      defs.push(svgEl("mask", { id: maskId, maskUnits: "userSpaceOnUse", x: 0, y: 0, width: w, height: bh, style: "mask-type: alpha" }, image(maskHref, v)));
      content = svgEl("g", { mask: `url(#${maskId})` }, content);
    }
    const children = defs.length === 0 ? [content] : [svgEl("defs", {}, ...defs), content];
    const leafEl = clipped(frame, (s) => leafSvg("Sprite", blend, frame, s, "hidden", [], children), style, blend);
    return { els: [leafEl], items: [{ kind: "layer", blend, depth: 0, path }] };
  }

  // ---- Video and Stage ----

  function video(node: AnyNode, frame: Frame): { el: VElement; lowered: Lowered } | null {
    const { src, frame: sourceFrame, w, h, fit } = videoOf(node, host.isAddress, frame.path);
    const blend = blendOf(node.blend, "<Video>", frame.path);
    const fill = options.video;
    if (fill === undefined) throw usageError(`<Video> in the DOM backend needs the host's video slot (<DomBackend video>, mountDom's video option), at ${frame.path}`);
    const style = leafStyle(frame);
    if (style === null || w <= 0 || h <= 0) return null;
    const v = clipped(frame, (st) => el(HTML_NS, "div", [["data-ox", "Video"], ["data-ox-layer", "normal"], ["style", css([...st, ["width", w], ["height", h]])]], [],
      (slot) => {
        fill(slot, { src, frame: sourceFrame, fit, width: w, height: h }, node as unknown as VideoNode);
      }), style, blend);
    return { el: v, lowered: { kind: "layer", blend } };
  }

  function stage(node: StageNode, frame: Frame): { el: VElement; lowered: Lowered } | null {
    const fill = options.stage;
    const { w, h } = stageBox(node as unknown as AnyNode, frame.path);
    const blend = blendOf(node.blend, "<Stage>", frame.path);
    if (fill === undefined) throw usageError(`<Stage> in the DOM backend needs the host's stage slot (<DomBackend stage>, mountDom's stage option), at ${frame.path}`);
    const style = leafStyle(frame);
    if (style === null || w <= 0 || h <= 0) return null;
    const v = clipped(frame, (st) => el(HTML_NS, "div", [["data-ox", "Stage"], ["data-ox-layer", "normal"], ["style", css([...st, ["width", w], ["height", h]])]], [],
      (slot) => {
        fill(slot, node);
      }), style, blend);
    return { el: v, lowered: { kind: "layer", blend } };
  }
}

/** The namespace of an attribute name with a prefix (`xlink:`, `xml:`, `xmlns`), else `null`. */
function attributeNamespace(name: string): string | null {
  if (name.startsWith("xlink:")) return XLINK_NS;
  if (name.startsWith("xml:")) return XML_NS;
  if (name === "xmlns" || name.startsWith("xmlns:")) return XMLNS_NS;
  return null;
}

/** The attributes as the DOM holds them after setting `attrs` in order: a repeated name at its first place, its last value. */
function effective(attrs: readonly [string, string][]): (readonly [string, string])[] {
  const out = new Map<string, string>();
  for (const [name, value] of attrs) out.set(name, value);
  return [...out];
}

/** FNV-1a over `s`, from `h`. */
function mix(h: number, s: string): number {
  let x = h;
  for (let i = 0; i < s.length; i++) x = Math.imul(x ^ s.charCodeAt(i), 16777619);
  return x >>> 0;
}

const SEED = 2166136261;
const textHash = (text: string): number => mix(mix(SEED, "#text"), text);

/**
 * A hash of a written element's subtree (name, attributes in order, children), kept in `hashes`: equal subtrees hash
 * equal, so the patch finds an unchanged child of the previous frame wherever it is among its siblings. A collision
 * only costs writes: a matched pair is still compared and patched.
 */
function hashOf(v: VElement, hashes: Map<VElement, number>): number {
  let h = mix(SEED, `${v.ns}\u0001${v.tag}`);
  for (const [name, value] of v.attrs) h = mix(mix(h, `\u0002${name}\u0003`), value);
  for (const c of v.children) h = Math.imul(h ^ (typeof c === "string" ? textHash(c) : hashOf(c, hashes)), 16777619) >>> 0;
  hashes.set(v, h);
  return h;
}

/** Sets an attribute (with the namespace of its prefix). */
function setAttribute(node: DomElement, name: string, value: string): void {
  const ns = attributeNamespace(name);
  if (ns === null) node.setAttribute(name, value);
  else node.setAttributeNS(ns, name, value);
}

/** The DOM nodes of an element of the frame, new. */
function write(doc: DomDocument, v: VElement, hashes: ReadonlyMap<VElement, number>): Written {
  const node = doc.createElementNS(v.ns, v.tag);
  const attrs = effective(v.attrs);
  for (const [name, value] of attrs) setAttribute(node, name, value);
  const children = v.children.map((c) => writeChild(doc, c, hashes));
  for (const c of children) node.appendChild(c.node as never);
  v.slot?.(node);
  return { ns: v.ns, tag: v.tag, attrs, hash: hashes.get(v) ?? 0, node, children };
}

function writeChild(doc: DomDocument, c: VElement | string, hashes: ReadonlyMap<VElement, number>): Written | WrittenText {
  return typeof c === "string" ? { text: c, hash: textHash(c), node: doc.createTextNode(c) } : write(doc, c, hashes);
}

const isText = (w: Written | WrittenText): w is WrittenText => "text" in w;

/**
 * The previous frame's element `old` (the same namespace and name as `v`) made into `v`'s: the attributes that changed
 * set, the ones gone removed (all set again in order when the order would differ from a fresh element's), the
 * children patched (`patchChildren`), the host slot filled. A slot's layer is given to the fill as a fresh mount gives
 * it: what the previous fill put there is removed and its attributes are the backend's again (read from the element,
 * since the fill may have set any).
 */
function patch(doc: DomDocument, old: Written, v: VElement, hashes: ReadonlyMap<VElement, number>): Written {
  const { node } = old;
  const attrs = effective(v.attrs);
  const held: readonly (readonly [string, string])[] = v.slot === undefined
    ? old.attrs
    : node.getAttributeNames().map((n) => [n, node.getAttribute(n) ?? ""] as const);
  if (v.slot !== undefined) for (let c = node.firstChild; c !== null; c = node.firstChild) node.removeChild(c as never);
  const same = attrs.length === held.length && attrs.every(([n, value], i) => {
    const o = held[i];
    return o !== undefined && o[0] === n && o[1] === value;
  });
  if (!same) {
    const next = new Map(attrs);
    const before = new Map(held);
    // The DOM keeps a name's place when its value changes and appends a new name: the order that gives.
    const order = [...held.map(([n]) => n).filter((n) => next.has(n)), ...attrs.map(([n]) => n).filter((n) => !before.has(n))];
    if (order.every((n, i) => attrs[i]?.[0] === n)) {
      for (const [n] of held) if (!next.has(n)) node.removeAttribute(n);
      for (const [n, value] of attrs) if (before.get(n) !== value) setAttribute(node, n, value);
    } else {
      for (const [n] of held) node.removeAttribute(n);
      for (const [n, value] of attrs) setAttribute(node, n, value);
    }
  }
  const children = patchChildren(doc, node, old.children, v.children, hashes);
  v.slot?.(node);
  return { ns: v.ns, tag: v.tag, attrs, hash: hashes.get(v) ?? 0, node, children };
}

/**
 * The children of `parent` made into `next`'s. Each new child takes a previous child: first one with the same hash
 * (an unchanged subtree, wherever it was), then one of the same namespace, name and `data-ox` in order (patched);
 * the others are new. Previous children no new one took are removed, and the kept ones moved only where their order
 * changed. A host slot's own content is not among the children, so it stays.
 */
function patchChildren(
  doc: DomDocument, parent: DomElement, old: readonly (Written | WrittenText)[], next: readonly (VElement | string)[],
  hashes: ReadonlyMap<VElement, number>,
): (Written | WrittenText)[] {
  if (old.length === 0 && next.length === 0) return [];
  const used = new Array<boolean>(old.length).fill(false);
  const taken = new Array<number>(next.length).fill(-1);
  const byHash = new Map<number, number[]>();
  for (const [i, o] of old.entries()) {
    const list = byHash.get(o.hash);
    if (list === undefined) byHash.set(o.hash, [i]);
    else list.push(i);
  }
  const kindOf = (c: VElement | string): string => (typeof c === "string" ? "#text" : `${c.ns} ${c.tag}`);
  const oldKind = (o: Written | WrittenText): string => (isText(o) ? "#text" : `${o.ns} ${o.tag}`);
  for (const [j, c] of next.entries()) {
    const list = byHash.get(typeof c === "string" ? textHash(c) : hashes.get(c) ?? 0);
    if (list === undefined) continue;
    const k = list.findIndex((i) => !used[i] && oldKind(old[i] as Written | WrittenText) === kindOf(c));
    if (k < 0) continue;
    const i = list[k] as number;
    list.splice(k, 1);
    used[i] = true;
    taken[j] = i;
  }
  // Then by name in order: an element of the same namespace, name and `data-ox` (a text is new unless unchanged).
  const keyOf = (ns: string, tag: string, attrs: readonly (readonly [string, string])[]): string =>
    `${ns} ${tag} ${attrs.find(([n]) => n === "data-ox")?.[1] ?? ""}`;
  const byKey = new Map<string, number[]>();
  for (const [i, o] of old.entries()) {
    if (used[i] === true || isText(o)) continue;
    const key = keyOf(o.ns, o.tag, o.attrs);
    const list = byKey.get(key);
    if (list === undefined) byKey.set(key, [i]);
    else list.push(i);
  }
  const children: (Written | WrittenText)[] = next.map((c, j) => {
    let i = taken[j] as number;
    if (i < 0 && typeof c !== "string") {
      const list = byKey.get(keyOf(c.ns, c.tag, c.attrs));
      const k = list?.findIndex((x) => used[x] !== true) ?? -1;
      if (list !== undefined && k >= 0) {
        i = list[k] as number;
        list.splice(0, k + 1);
        used[i] = true;
      }
    }
    if (i < 0) return writeChild(doc, c, hashes);
    const o = old[i] as Written | WrittenText;
    if (typeof c === "string") {
      if (isText(o) && o.text === c) return o;
      used[i] = false;
      return writeChild(doc, c, hashes);
    }
    return patch(doc, o as Written, c, hashes);
  });
  // The previous children no new one took, out; the rest in the new order, moved only where it differs.
  const current: unknown[] = [];
  for (const [i, o] of old.entries()) {
    if (used[i] === true) current.push(o.node);
    else parent.removeChild(o.node as never);
  }
  for (const [j, c] of children.entries()) {
    if (current[j] === c.node) continue;
    parent.insertBefore(c.node as never, (current[j] ?? null) as never);
    const at = current.indexOf(c.node, j + 1);
    if (at >= 0) current.splice(at, 1);
    current.splice(j, 0, c.node);
  }
  return children;
}
