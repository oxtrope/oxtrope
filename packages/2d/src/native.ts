// The native 2D backend: the 2D model (./model.ts) → the layers and compositor groups of `submit_packet`. Matrices
// compose in JS; consecutive vector primitives (`Text`, non-solid `Rect`, `Svg`) merge into one SVG document, and
// `Sprite`, `Solid`, `Video`, `Stage3d` and a shot or compositor group boundary break the merge (Z order = tree order).
// Rust only rasterizes the finished documents.
import { premultiplied, svgColor } from "./color.ts";
import type { CanvasHandles } from "./canvas.ts";
import { sceneError, usageError } from "./errors.ts";
import { thinStrokeReach } from "./strokes.ts";
import {
  IDENTITY, apply3, bounds, empty, fmt, intersect, invert, invert3, isIdentity, jacobian, lift, multiply, multiply3,
  normalized3, polygonBounds, scale, wAt as wAt3, snap, stretch, svgMatrix, toUnit, translate, union, unitTo, visiblePart, type Box,
  type Matrix, type Projective,
} from "./matrix.ts";
import {
  KINDS, type Blend, type CanvasSource, type Node2D, type SourceSize, type SourceTransform, type StageNode,
} from "./model.ts";
import {
  backdropAroundShot, blendOf, checkGroupDepth, countShots, cutoutOf, degenerateColor, effectAcrossPanels, effectLinear, groupBox, groupEffectsOf, hasEffects, hasStyle, imageSourceOf,
  isolationOf, layerHint, maskOf, rectShape,
  solidFill, spriteMode, stageBox, styleRefusal, textLayout, tintOf, transformOf, videoOf, type GradientPaint,
} from "./props.ts";
import { shadowFilter, textElement } from "./paths.ts";
import {
  OWN_ID_PREFIX, checkModelUseCycles, checkSvgReferences, checkUniqueIds, escape, serialize, type ModelUses,
  type SceneId, type SceneRef,
} from "./svg.ts";
import { PanelCursor, blendsShot, hasMask, opensPanel, shotPanels, type PanelTransform } from "./shots.ts";
import type { PlacedLine } from "./linebreak.ts";
import type { LayoutMemo, Measure, RunEngine } from "./text.ts";

// ---- The packet (the `#[napi(object)]` DTOs keep their Rust field names in JS) ----

/** `Backdrop`: the backdrop of a group with `backdrop_blur`, the first layer of its group; no payload. */
export type FrameLayerKind = "Stage3d" | "Svg" | "Sprite" | "Video" | "Solid" | "Backdrop";

export interface StageFrameRef {
  readonly stage_id: number;
  readonly seq: number;
}

/**
 * A `Sprite` layer's source: `src`/`mask` are an `asset://` address or a canvas handle; `uv` the normalized `[u0, v0,
 * u1, v1]` of the source; `transform` the CSS `matrix(a, b, c, d, e, f)` from the normalized position in the layer's
 * box to the normalized position in `uv` (identity without `srcTransform` or a partly visible `fit`); `tint` a
 * premultiplied `[r, g, b, a]` multiplier.
 */
export interface SpriteRef {
  readonly src: string | number;
  readonly mask?: string | number;
  readonly uv: number[];
  readonly transform: number[];
  readonly tint: number[];
  readonly nearest: boolean;
  readonly repeat: boolean;
}

/**
 * `source_frame` is the explicit `frame` of the `Video` primitive; `asset_path` the `staticFile` path; `w`, `h` its box
 * in layer px (`object_fit` is computed in it).
 */
export interface VideoRef {
  readonly asset_path: string;
  readonly instance_id: number;
  readonly source_frame: number;
  readonly object_fit: "contain" | "fill" | "cover";
  readonly w: number;
  readonly h: number;
}

/**
 * One clip of a layer's clip stack: `transform` the CSS `matrix()` from output px (before the `PanelTransform`) to the
 * px of the clipping group's box `[0, 0, size[0], size[1]]`, or 9 numbers with its projective row appended (a clip in a
 * plane); `radius` its corner radius there.
 */
export interface FrameClip {
  readonly transform: number[];
  readonly size: number[];
  readonly radius: number;
}

/** One layer; `dst_rect` and `clip` in output px before the `PanelTransform`. */
export interface FrameLayer {
  readonly kind: FrameLayerKind;
  /** The panel (`Packet.shots`). */
  readonly shot_idx: number;
  readonly group: number;
  /** `[x, y, w, h]`. */
  readonly dst_rect: number[];
  readonly opacity: number;
  /** How the layer blends into its group or panel; absent = `normal`. */
  readonly blend?: Blend;
  readonly stage?: StageFrameRef;
  /** `Svg`: the finished SVG document, UTF-8. */
  readonly bytes?: Uint8Array;
  readonly sprite?: SpriteRef;
  readonly video?: VideoRef;
  /** `Solid`: premultiplied `[r, g, b, a]`, 0–1. */
  readonly rgba?: number[];
  /**
   * The CSS `matrix()` from the normalized position in `dst_rect` to the normalized position in the layer's box (the
   * box turns, skews and mirrors with its groups; `dst_rect` is its bounds); 9 numbers with its projective row `g, h,
   * i` appended for a box in a plane; absent = the identity.
   */
  readonly box_transform?: number[];
  /** `Svg`: the raster's `[w, h]` in px, a plane's document; absent = `dst_rect`'s size. */
  readonly size?: number[];
  /** The clip stack, outermost first; absent = no clip. */
  readonly clip?: FrameClip[];
  /**
   * The element path of the layer, the prefix of its error and font warning paths; a merged document: its first
   * primitive.
   */
  readonly path: string;
}

/**
 * One filter of a compositor group, lengths in output px: `matrix` for `colorMatrix` (row-major 4×5 on straight sRGB),
 * `sigma` for `blur` and `dropShadow`, `offset` and premultiplied `rgba` for `dropShadow`.
 */
export interface GroupFilter {
  readonly kind: "colorMatrix" | "blur" | "dropShadow";
  readonly matrix?: number[];
  readonly sigma?: number;
  readonly offset?: number[];
  readonly rgba?: number[];
}

/**
 * A compositor group: a `Group` with isolated opacity, a `blend` or an effect, multiplied by `opacity` and blended into
 * its parent with `blend` (absent = `normal`); `parent` 0 = the panel, n = `groups[n − 1]`. Its effects: `mask` the
 * group of its `Mask` child, `filters` in order, `backdrop_blur` the σ of its backdrop blur in output px, `clip` its
 * ancestors' clip stack (outermost first, from the nearest ancestor with a blur or drop shadow down, that one's own
 * clip included), which cuts its filtered result.
 */
export interface LayerGroup {
  readonly parent: number;
  readonly opacity: number;
  readonly blend?: Blend;
  readonly mask?: { readonly group: number; readonly mode: "alpha" | "luma"; readonly op: "source-in" | "destination-out" };
  readonly filters?: GroupFilter[];
  readonly backdrop_blur?: number;
  readonly clip?: FrameClip[];
}

export interface Packet {
  /** The frame's panels (`shotPanels`): `shot_idx` indexes them. */
  readonly shots: PanelTransform[];
  /** Parents before children. */
  readonly groups: LayerGroup[];
  /** Z order, back to front. */
  readonly layers: FrameLayer[];
}

export interface NativeOptions {
  /** The frame (the composition's layout box) in px. */
  readonly width: number;
  readonly height: number;
  /**
   * The output in px, `round(W·scale) × round(H·scale)` for `--scale`: the frame maps onto it, per axis, so the layers'
   * `dst_rect`, clips and SVG documents are in output px. Default: the frame.
   */
  readonly output?: { readonly width: number; readonly height: number };
  readonly measureText: Measure;
  /**
   * The rasterizer's layout of one line of styled runs in more than one font, and a font's ascent and descent (natively
   * `measure_runs`/`font_metrics`). Without it a `Text` with runs in more than one font is code 2.
   */
  readonly runEngine?: RunEngine;
  /**
   * Reports the font issues of `text` in `cssFont` with the `Text`'s element `path`; an invalid font is a scene error.
   * The clamped weight is the rasterizer's (its pre-pass writes it on every `<text>`).
   */
  readonly reportFont: (cssFont: string, text: string, path: string) => void;
  readonly canvases: CanvasHandles;
  /**
   * The canonical form of an `asset://` address (the runtime's scene URL resolver): every image source in the packet
   * (`Sprite` `src`/`mask`, `Video` `src`, SVG `<image>`/`<feImage>` `href`) goes through it, so the packet resolves
   * one address to the file `fetch` and the loaders read; `null` = not a `staticFile` address. Without it the addresses
   * are passed as written.
   */
  readonly assetHref?: (address: string) => string | null;
}

const KIND_SET: ReadonlySet<string> = new Set(KINDS);

/** A node as the walk reads it: any kind (another one is refused), its props and children. */
type AnyNode = Readonly<Record<string, unknown>> & { readonly kind: string; readonly children?: readonly unknown[] };
const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

// ---- Walk state and items ----

/** A compositor group while the tree is walked; `id` once a layer in it is emitted. */
interface GroupObj {
  opacity: number;
  readonly blend: Blend;
  parent: GroupObj | null;
  id?: number;
  /** Its effects, in output px. */
  readonly effects?: Effects;
}

interface Effects {
  readonly filters: GroupFilter[];
  readonly backdrop: number;
  readonly clip: FrameClip[];
  /** How far its filters move content, in output px: a document in it is cut to the frame grown by this. */
  readonly reach: number;
  mask?: { readonly obj: GroupObj; readonly mode: "alpha" | "luma"; readonly op: "source-in" | "destination-out" };
}

/**
 * A plane: the box of a `Group` with a projective matrix, and everything under it. Its vector primitives merge into
 * documents of their own drawn in plane px, each one raster drawn in perspective.
 */
interface Plane {
  /** Plane px → output px. */
  readonly h: Projective;
}

/** A clipping group's box `[0, 0, w, h]` under `m` (box → its plane's px, output px outside a plane), with its clamped `radius`. */
interface ClipBox {
  readonly m: Matrix;
  readonly plane: Plane | null;
  readonly w: number;
  readonly h: number;
  readonly radius: number;
  /** Its bounds in its plane's px (output px outside a plane). */
  readonly bounds: Box;
}

interface Ctx {
  /** Box → output px; in a plane, box → plane px. */
  readonly m: Matrix;
  /** The innermost plane above; `null` = none. */
  readonly plane: Plane | null;
  /** The layer-break hint above: vector items of another token never merge. */
  readonly token: object | null;
  readonly w: number;
  readonly h: number;
  /** The panel. */
  readonly shot: number;
  /** Inside a `Shot`. */
  readonly inShot: boolean;
  /** The clipping groups above, outermost first: the clip stack of non-SVG layers. */
  readonly clips: readonly ClipBox[];
  /** Whether something may lie under it in its compositor group or panel. */
  readonly under: boolean;
  readonly path: string;
}

/**
 * SVG markup in output px; `ids` gives document-unique ids for the backend's own definitions. A `blend` other than
 * `normal` makes it a document of its own.
 */
interface VectorItem {
  readonly kind: "vector";
  readonly shot: number;
  readonly blend: Blend;
  group: GroupObj | null;
  /** The boxes of what it draws; `boxWithin` joins them. */
  readonly boxes: readonly ItemBox[];
  readonly path: string;
  /** The scene's SVG ids in this item (one id twice in one document is a scene error). */
  readonly ids: readonly SceneId[];
  readonly write: (ids: () => string) => string;
  /** Its plane: `boxes` and the markup in plane px; `null` = output px. */
  readonly plane: Plane | null;
  readonly token: object | null;
  /** The clips above in other planes (compositor clips of its document). */
  readonly clips: readonly ClipBox[];
  /**
   * In a plane: how far (raster px) a thin stroke the rasterizer widens reaches past `boxes` when the document is drawn
   * at scale `k`; absent = 0.
   */
  readonly reachAt?: (k: number) => number;
}

type LayerBody = Omit<FrameLayer, "shot_idx" | "group" | "path" | "blend">;

/** The box of a drawing, or a `Text`'s before its lines are measured: it holds `inside` and lies in `around`. */
type ItemBox = Box | { readonly inside: Box; readonly around: Box; readonly measure: () => Box };

const EVERYWHERE: Box = [-Infinity, -Infinity, Infinity, Infinity];

const sameBox = (a: Box, b: Box): boolean => a.every((v, i) => Object.is(v, b[i]));

/**
 * The part of `limit` the items' joined box covers. A text is measured only when its width can change it: a text whose
 * widest box adds nothing to that part adds nothing at its own width.
 */
function boxWithin(items: readonly VectorItem[], limit: Box): Box {
  const boxes = items.flatMap((i) => i.boxes);
  let joined = boxes.map((b) => ("measure" in b ? b.inside : b)).reduce(union);
  let part = intersect(joined, limit);
  for (const b of boxes) {
    if (!("measure" in b) || sameBox(intersect(union(joined, b.around), limit), part)) continue;
    joined = union(joined, b.measure());
    part = intersect(joined, limit);
  }
  return part;
}

interface LayerItem {
  readonly kind: "layer";
  readonly shot: number;
  readonly blend: Blend;
  group: GroupObj | null;
  readonly path: string;
  layer: LayerBody;
  /**
   * A layer in a plane: its `dst_rect`, `box_transform` and clips, once the frame (grown by the reach of the filters
   * around it) is known; `null` = not drawn.
   */
  readonly place?: (frame: Box) => Place | null;
}

type Item = VectorItem | LayerItem;

type Place = { dst_rect: number[]; box_transform?: number[]; clip?: FrameClip[] };


/**
 * A `Rect` gradient as an element of its layer document: the vertical form over the filled rectangle's bounding box,
 * the others in box px (`userSpaceOnUse`); conic as the rasterizer's own `<conicGradient>` (offset 0 straight up from
 * (`cx`, `cy`), clockwise), its start angle a rotation about the center.
 */
function gradientElement(g: GradientPaint, id: string): string {
  const stops = g.stops.map((s) => {
    const c = svgColor(s.color);
    return `<stop offset="${fmt(s.offset)}" stop-color="${c.paint}"${c.opacity < 1 ? ` stop-opacity="${fmt(c.opacity)}"` : ""}/>`;
  }).join("");
  const user = `id="${id}" gradientUnits="userSpaceOnUse"`;
  switch (g.kind) {
    case "vertical":
      return `<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1">${stops}</linearGradient>`;
    case "linear":
      return `<linearGradient ${user} x1="${fmt(g.from[0])}" y1="${fmt(g.from[1])}" x2="${fmt(g.to[0])}" y2="${fmt(g.to[1])}">${stops}</linearGradient>`;
    case "radial":
      return `<radialGradient ${user} cx="${fmt(g.center[0])}" cy="${fmt(g.center[1])}" r="${fmt(g.radius)}">${stops}</radialGradient>`;
    case "conic": {
      const [cx, cy] = [fmt(g.center[0]), fmt(g.center[1])];
      const turn = g.angle === 0 ? "" : ` gradientTransform="rotate(${fmt(g.angle)} ${cx} ${cy})"`;
      return `<conicGradient ${user} cx="${cx}" cy="${cy}"${turn}>${stops}</conicGradient>`;
    }
  }
}

/**
 * The packet of one frame's model. `sourceSize` gives the size of an image `src` (an address) that a `Sprite` cutout or
 * a `fit` other than `fill` needs (`{ failed: true }`: the file did not load); a canvas gives its own. `stageFrame`
 * gives a `Stage` node's frame of this frame (`end_stage`'s `StageFrameRef`), which its `Stage3d` layer carries;
 * without one (the `NoGpu` dry run) the layer has none.
 */
export function buildPacket(
  nodes: readonly Node2D[], options: NativeOptions, sourceSize?: (src: string) => SourceSize | undefined,
  stageFrame?: (node: StageNode) => StageFrameRef | undefined,
): Packet {
  // The lines of each `Text`, kept across the frames of one options object (one run: its fonts do not change).
  const memo: LayoutMemo = memos.get(options) ?? new Map<string, readonly PlacedLine[]>();
  memos.set(options, memo);
  const videoIds = new WeakMap<object, number>();
  let nextVideo = 1;
  /** Each `Svg`'s scene ids and `#id` references (`checkSvgReferences`) and `<use>` elements (`checkModelUseCycles`), in tree order. */
  const svgs: { ids: string[]; refs: SceneRef[]; uses: ModelUses }[] = [];

  // The frame's layout box → output px: the 2D layers are drawn at the output size.
  const output = options.output ?? { width: options.width, height: options.height };
  const root: Ctx = {
    m: output.width === options.width && output.height === options.height
      ? IDENTITY : scale(output.width / options.width, output.height / options.height),
    w: options.width, h: options.height, shot: 0, inShot: false, clips: [], under: true, path: "", plane: null, token: null,
  };
  /** Box px → output px. */
  const full = (c: { readonly m: Matrix; readonly plane: Plane | null }): Projective =>
    c.plane === null ? lift(c.m) : multiply3(c.plane.h, lift(c.m));
  // The shot rules first: nesting, at most 2; then each `Shot` and each layer outside one takes its panel.
  const panels = shotPanels(nodes);
  const cursor = new PanelCursor(panels.some((p) => p.isolated !== false));
  const items = walk(nodes, root, null);
  return { shots: panels, ...assemble(items) };

  /** `mask`: the parent `Group`'s hook for a `Mask` child (elsewhere a `Mask` is code 1). */
  function walk(
    list: readonly unknown[], ctx: Ctx, outer: GroupObj | null, mask?: (node: AnyNode, here: Ctx) => void,
  ): Item[] {
    const out: Item[] = [];
    const seen = new Map<string, number>();
    for (const raw of list) {
      const isText = typeof raw === "string" || typeof raw === "number";
      const kind = isText ? "text" : typeof raw === "object" && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
      const name = typeof kind === "string" ? kind : "?";
      const index = seen.get(name) ?? 0;
      seen.set(name, index + 1);
      const path = `${ctx.path === "" ? "" : `${ctx.path} > `}${name}[${String(index)}]`;
      if (isText) throw sceneError(`text ${JSON.stringify(String(raw))} outside <Text> and <Svg>, at ${path}`);
      if (typeof kind !== "string") throw sceneError(`not a 2D model node (an object with a kind), at ${path}`);
      const node = raw as AnyNode;
      // A layer outside a `Shot` takes its panel, also where it draws nothing.
      const under = ctx.under || out.length > 0;
      let here: Ctx = !ctx.inShot && opensPanel(node) ? { ...ctx, path, under, shot: cursor.loose() } : { ...ctx, path, under };
      // The layer-break hint: its subtree's vector primitives merge only among themselves.
      if (HINTED.has(kind) && layerHint(node, `<${kind}>`, path)) here = { ...here, token: {} };
      // No primitive takes a `style`, also where it would draw nothing.
      if (hasStyle(node) && KIND_SET.has(kind)) throw sceneError(`${styleRefusal(name)}, at ${path}`);
      switch (kind) {
        case "Shot":
          out.push(...walk(node.children ?? [], { ...here, shot: cursor.shot(), inShot: true, under: false }, null));
          continue;
        case "Group":
          out.push(...group(node, here, outer));
          continue;
        case "Mask":
          if (mask === undefined) throw sceneError(`a <Mask> is only a direct child of a <Group>, at ${path}`);
          mask(node, here);
          continue;
        case "Rect":
          out.push(...rect(node, here, outer));
          continue;
        case "Text":
          out.push(...text(node, here, outer));
          continue;
        case "Svg":
          out.push(svg(node, here, outer));
          continue;
        case "Sprite":
          out.push(...sprite(node, here, outer));
          continue;
        case "Video":
          out.push(...video(node, here, outer));
          continue;
        case "Stage": {
          // A `Stage3d` layer of `width` × `height` at the parent box's origin, with the frame the loop drew.
          const { w, h } = stageBox(node, path);
          const stage = stageFrame?.(raw as StageNode);
          out.push(...placed(here, outer, blendOf(node.blend, "<Stage>", path), [0, 0, w, h], (place) => ({
            kind: "Stage3d", opacity: 1, ...(stage === undefined ? {} : { stage }), ...place,
          })));
          continue;
        }
      }
      throw sceneError(
        `<${kind}> is not a 2D primitive: HTML is not supported and SVG elements go inside <Svg>, at ${path}`,
      );
    }
    return out;
  }

  // ---- Group ----

  function group(node: AnyNode, ctx: Ctx, outer: GroupObj | null): Item[] {
    const { w, h, local, plane: projective, opacity, clip, blend } = groupBox(node, ctx.w, ctx.h, ctx.path);
    const effects = groupEffectsOf(node, ctx.path);
    // A projective matrix opens a plane: the box is the plane, its px the plane's.
    const plane: Plane | null = projective === null ? ctx.plane : { h: multiply3(full(ctx), projective) };
    const m = projective === null ? multiply(ctx.m, local) : IDENTITY;
    const holdsShot = countShots(node.children ?? []) > 0;
    if (opacity <= 0) {
      // Its shots and layers still take their panels, as `shotPanels` counts them.
      if (ctx.inShot) return [];
      cursor.skip(node.children ?? []);
      return [];
    }
    const box: ClipBox | null = clip === null ? null : { m, plane, w, h, radius: clip.radius, bounds: bounds(m, [0, 0, w, h]) };
    // Under a spatial filter the clips above cut the filtered result (`LayerGroup.clip`), not the content: its
    // children's clip stacks start at its own clip.
    const above = spatial(effects.filters) ? [] : ctx.clips;
    const isolates = opacity < 1 || blend !== "normal" || effects.isolates || hasMask(node.children ?? []);
    const inner: Ctx = {
      ...ctx, m, plane, w, h, clips: box === null ? above : [...above, box], under: !isolates && ctx.under,
    };
    if (holdsShot && !ctx.inShot && effects.backdrop > 0) throw usageError(backdropAroundShot(ctx.path));
    // The `Mask` child: drawn in the group's box, under the clips above the group, not its own; around a `Shot`, in the
    // shot's panel (walked once the shot has its panel).
    const masked: { items: Item[]; mode: "alpha" | "luma"; op: "source-in" | "destination-out" }[] = [];
    const inShotMask: { node: AnyNode; here: Ctx; mode: "alpha" | "luma"; op: "source-in" | "destination-out" }[] = [];
    let items = walk(node.children ?? [], inner, outer, (maskNode, here) => {
      if (masked.length > 0 || inShotMask.length > 0) throw sceneError(`a <Group> has at most one <Mask>, at ${here.path}`);
      const { mode, op } = maskOf(maskNode, here.path);
      if (countShots(maskNode.children ?? []) > 0) throw sceneError(`a <Mask> holds no <Shot>, at ${here.path}`);
      if (holdsShot && !ctx.inShot) inShotMask.push({ node: maskNode, here, mode, op });
      else masked.push({ items: walk(maskNode.children ?? [], { ...here, m, plane, w, h, clips: ctx.clips, under: false }, outer), mode, op });
    });
    for (const { node: maskNode, here, mode, op } of inShotMask) {
      const shot = items[0]?.shot ?? here.shot;
      masked.push({ items: walk(maskNode.children ?? [], { ...here, m, plane, w, h, clips: ctx.clips, shot, inShot: true, under: false }, outer), mode, op });
    }
    if (box !== null) items = clipVectors(items, box, outer);
    // An empty mask keeps nothing (`source-in`) or cuts nothing (`destination-out`).
    const mask = masked[0]?.items.length === 0 ? undefined : masked[0];
    if (masked[0]?.items.length === 0 && masked[0].op === "source-in") return [];
    if (hasEffects(effects, mask !== undefined)) return withEffects(items, mask, inner, box);
    if (holdsShot && blend !== "normal") {
      // Around a `Shot`: the shot carries the blend (`PanelTransform.blend`, `shotPanels`), and the group's opacity
      // lowers inside it; around layers outside a shot (its shot drawing nothing) the group is a compositor group.
      const first = items[0];
      if (first !== undefined && items.some((i) => i.shot !== first.shot))
        throw sceneError(`a <Group> with blend spans more than one panel (a <Shot>, or the layers outside one between shots), at ${ctx.path}`);
      if (first === undefined || panels[first.shot]?.isolated !== false)
        return opacity < 1 ? isolate(items, opacity, "normal", outer, ctx.path) : items;
    }
    if (opacity < 1 || blend !== "normal") return isolate(items, opacity, blend, outer, ctx.path);
    // An effect that does nothing (a `Mask` that cuts nothing, a radius of 0) still isolates, so no blend or backdrop
    // inside reaches what lies under the group. A `Shot`'s panel is isolated.
    const loose = holdsShot ? items.filter((i) => panels[i.shot]?.isolated === false) : items;
    const idle = effects.isolates || masked.length > 0;
    if (idle && (loose.some((i) => reachesUnder(i, outer)) || (holdsShot && blendsShot(node.children ?? [])))) {
      if (items.some((i) => i.shot !== items[0]?.shot)) throw sceneError(effectAcrossPanels(ctx.path));
      if (ctx.under && loose.length > 0) adopt(items, outer, { opacity, blend, parent: outer });
    }
    return items;

    /**
     * A group with a filter, a mask or a backdrop blur: always a compositor group, its backdrop first, its `Mask`
     * child's layers in a group of their own inside it. Lengths in box px become output px by √|det| of the group's
     * matrix (a blur stays round), a shadow's offset by its linear part; in a plane, of its Jacobian (`effectLinear`).
     */
    function withEffects(
      content: Item[], mask: (typeof masked)[number] | undefined, innerCtx: Ctx, own: ClipBox | null,
    ): Item[] {
      const j = effectLinear(full({ m, plane }), w, h);
      const k = Math.sqrt(Math.abs(j[0] * j[3] - j[1] * j[2]));
      const sigma = (radius: number): number => (radius / 2) * k;
      // How far (output px) a blur spreads content: what lies this near outside the frame is still drawn, since the blur
      // moves it in. The same rule as the compositor's (effects.rs, `reach_with`), σ and the reduced σ rounded to `f32`.
      const blurReach = (radius: number): number => {
        const sd = Math.fround(sigma(radius));
        if (sd <= 16) return 3 * sigma(radius);
        const factor = 2 ** Math.ceil(Math.log2(sd / 16));
        const reduced = Math.fround(Math.sqrt((sd / factor) ** 2 - 0.25));
        return factor * (Math.ceil(3 * reduced) + 2);
      };
      let reach = 0;
      const filters = effects.filters.map((f): GroupFilter => {
        switch (f.kind) {
          case "colorMatrix":
            return { kind: "colorMatrix", matrix: [...f.matrix] };
          case "blur":
            reach += Math.ceil(blurReach(f.radius));
            return { kind: "blur", sigma: sigma(f.radius) };
          case "dropShadow": {
            const offset = [j[0] * f.x + j[2] * f.y, j[1] * f.x + j[3] * f.y];
            reach += Math.ceil(blurReach(f.radius) + Math.abs(offset[0] ?? 0) + Math.abs(offset[1] ?? 0));
            return { kind: "dropShadow", sigma: sigma(f.radius), offset, rgba: premultiplied(f.color) };
          }
        }
      });
      // The backdrop: the group's box under its own clip (rounded corners) and the clips above.
      const backdrop = effects.backdrop > 0
        ? placed({ ...innerCtx, clips: own === null ? ctx.clips : [...ctx.clips, own] }, outer, "normal", [0, 0, w, h],
          (place) => ({ kind: "Backdrop", opacity: 1, ...place }))
        : [];
      if (content.length === 0 && backdrop.length === 0) return [];
      const all = [...backdrop, ...content, ...(mask?.items ?? [])];
      const first = all[0];
      if (first === undefined) return [];
      if (all.some((i) => i.shot !== first.shot))
        throw sceneError(effectAcrossPanels(ctx.path));
      // Around a `Shot` the shot carries the group's blend (`shotPanels`); its effects lower inside it.
      const groupBlend = holdsShot && panels[first.shot]?.isolated !== false ? "normal" : blend;
      const clips: FrameClip[] = [];
      for (const c of ctx.clips) {
        const fc = frameClip(c);
        if (fc === null) return [];
        clips.push(fc);
      }
      const g: GroupObj = {
        opacity, blend: groupBlend, parent: outer,
        effects: { filters, backdrop: sigma(effects.backdrop), clip: clips, reach },
      };
      adopt([...backdrop, ...content], outer, g);
      if (mask !== undefined && g.effects !== undefined) {
        const mg: GroupObj = { opacity: 1, blend: "normal", parent: g };
        adopt(mask.items, outer, mg);
        g.effects.mask = { obj: mg, mode: mask.mode, op: mask.op };
      }
      return all;
    }
  }

  /** Whether `item` (walked under `outer`) blends with, or its group blurs, what lies under it outside its groups below `outer`. */
  function reachesUnder(item: Item, outer: GroupObj | null): boolean {
    let g = item.group;
    if (g === outer) return item.blend !== "normal";
    while (g !== null && g.parent !== outer) g = g.parent;
    return g !== null && (g.blend !== "normal" || (g.effects?.backdrop ?? 0) > 0);
  }

  /** Puts `items` (walked under `outer`) into the compositor group `g`: their groups below `outer` nest in it. */
  function adopt(items: readonly Item[], outer: GroupObj | null, g: GroupObj): void {
    for (const item of items) {
      if (item.group === outer) {
        item.group = g;
        continue;
      }
      // Items share groups, so an earlier item may have moved this one's into `g` (a mask's `g` has a parent below `outer`).
      let inner = item.group;
      while (inner !== null && inner !== g && inner.parent !== outer) inner = inner.parent;
      if (inner !== null && inner !== g) inner.parent = g;
    }
  }

  /**
   * Wraps each run of vector items in a `<clipPath>` of the group's box with its radius (SVG layers); a run inside a
   * group with a spatial filter below `outer` stays as it is (the clip cuts that group's filtered result,
   * `LayerGroup.clip`).
   */
  function clipVectors(items: Item[], { m, plane, w, h, radius, bounds: clipBox }: ClipBox, outer: GroupObj | null): Item[] {
    const filtered = (g: GroupObj | null): boolean =>
      g !== null && g !== outer && (spatial(g.effects?.filters ?? []) || filtered(g.parent));
    return runs(items).flatMap((run): Item[] => {
      const first = run[0];
      // A run in another plane (a plane inside the clipping group) carries the clip as a compositor clip (`clips`).
      if (first?.kind !== "vector" || filtered(first.group) || first.plane !== plane) return run;
      const vectors = run as VectorItem[];
      const box = boxWithin(vectors, clipBox);
      if (empty(box)) return [];
      return [{
        kind: "vector", shot: first.shot, blend: first.blend, group: first.group, boxes: [box], path: first.path, ids: vectors.flatMap((v) => v.ids),
        plane: first.plane, token: first.token, clips: first.clips, ...reachOfAll(vectors),
        write: (ids) => {
          const id = ids();
          const rounded = radius > 0 ? ` rx="${fmt(radius)}" ry="${fmt(radius)}"` : "";
          return `<clipPath id="${id}" clipPathUnits="userSpaceOnUse"><rect width="${fmt(w)}" height="${fmt(h)}"${rounded} transform="${svgMatrix(m)}"/></clipPath>` +
            `<g clip-path="url(#${id})">${vectors.map((v) => v.write(ids)).join("")}</g>`;
        },
      }];
    });
  }

  /**
   * Isolated `Group` opacity (`isolationOf`): `normal` SVG only → `<g opacity>`, one `normal` layer → its multiplier,
   * else a compositor group (a lone layer of another blend included, and items under an effect or a blend of an inner
   * group: the opacity comes after those); a `Group` with a `blend` other than `normal`: always a compositor group,
   * blended into its parent.
   */
  function isolate(items: Item[], opacity: number, blend: Blend, outer: GroupObj | null, path: string): Item[] {
    const first = items[0];
    if (first === undefined) return [];
    if (items.some((i) => i.shot !== first.shot))
      throw sceneError(`a <Group> with ${blend === "normal" ? "opacity" : "blend"} spans more than one panel (a <Shot>, or the layers outside one between shots), at ${path}`);
    const effected = (g: GroupObj | null): boolean =>
      g !== null && g !== outer && (g.effects !== undefined || g.blend !== "normal" || effected(g.parent));
    let lowering = blend === "normal" ? isolationOf(items, items.some((i) => effected(i.group))) : "group";
    // `<g opacity>` only inside one document: items of several planes or layer-break hints form a compositor group.
    if (lowering === "vector" && items.some((i) => i.kind === "vector" && first.kind === "vector" && (i.plane !== first.plane || i.token !== first.token)))
      lowering = "group";
    if (lowering === "vector" && first.kind === "vector") {
      const vectors = items as VectorItem[];
      return [{
        kind: "vector", shot: first.shot, blend: "normal", group: first.group, boxes: vectors.flatMap((v) => v.boxes), path: first.path,
        plane: first.plane, token: first.token, clips: first.clips, ...reachOfAll(vectors),
        ids: vectors.flatMap((v) => v.ids), write: (ids) => `<g opacity="${fmt(opacity)}">${vectors.map((v) => v.write(ids)).join("")}</g>`,
      }];
    }
    if (lowering === "multiplier" && first.kind === "layer") {
      first.layer = { ...first.layer, opacity: first.layer.opacity * opacity };
      return items;
    }
    adopt(items, outer, { opacity, blend, parent: outer });
    return items;
  }

  // ---- Leaves ----

  /** The leaf's box under the context matrix as an SVG group. */
  function place(ctx: Ctx, markup: string): string {
    return `<g transform="${svgMatrix(ctx.m)}">${markup}</g>`;
  }

  function vector(
    ctx: Ctx, outer: GroupObj | null, blend: Blend, box: ItemBox, write: (ids: () => string) => string, ids: readonly SceneId[] = [],
  ): VectorItem {
    return {
      kind: "vector", shot: ctx.shot, blend, group: outer, boxes: [box], path: ctx.path, ids, write, plane: ctx.plane, token: ctx.token,
      clips: ctx.plane === null ? [] : ctx.clips.filter((c) => c.plane !== ctx.plane),
    };
  }

  /**
   * A non-SVG layer whose box is `v` (box px) under the context matrix: `dst_rect` its bounds, `box_transform` from the
   * normalized `dst_rect` to the normalized box (omitted when the identity), and the clip stack of the clipping groups
   * above, each clip's own box and radius. A layer outside the bounds of a clip grown by 1 px (its AA fringe), or under
   * a degenerate clip, is not emitted.
   */
  /** `b` grown by `px` on every side. */
  function grow(b: Box, px: number): Box {
    return [b[0] - px, b[1] - px, b[2] + px, b[3] + px];
  }

  function placed(ctx: Ctx, outer: GroupObj | null, blend: Blend, v: Box, body: (place: Place) => LayerBody): LayerItem[] {
    if (ctx.plane !== null) return [projected(ctx, outer, blend, v, body)];
    const d = bounds(ctx.m, v);
    if (empty(d)) return [];
    const inv = invert(ctx.m);
    if (inv === null) return [];
    const clip: FrameClip[] = [];
    for (const c of ctx.clips) {
      const back = invert(c.m);
      // The clip's AA fringe reaches past its bounds: grown by 1 px, the cull keeps what it covers.
      if (back === null || c.w <= 0 || c.h <= 0 || empty(intersect(grow(c.bounds, 1), d))) return [];
      clip.push({ transform: [...snap(back)], size: [c.w, c.h], radius: c.radius });
    }
    // p in [0,1]² of d → output px → box px → [0,1]² of v.
    const toBox = snap(multiply(multiply(toUnit(v), inv), unitTo(d)));
    const place = {
      dst_rect: rectOf(d), ...(isIdentity(toBox) ? {} : { box_transform: [...toBox] }), ...(clip.length === 0 ? {} : { clip }),
    };
    return [{ kind: "layer", shot: ctx.shot, blend, group: outer, path: ctx.path, layer: body(place) }];
  }

  /**
   * A non-SVG layer in a plane: its box `v` under the projective map box px → output px; `dst_rect` the bounds of the
   * part drawn (in front of the viewer, inside the frame grown by the reach of the filters around it), `box_transform`
   * 9 numbers, the clip stack each clip in its own plane.
   */
  function projected(ctx: Ctx, outer: GroupObj | null, blend: Blend, v: Box, body: (place: Place) => LayerBody): LayerItem {
    const p = full(ctx);
    const clips = ctx.clips;
    return {
      kind: "layer", shot: ctx.shot, blend, group: outer, path: ctx.path, layer: body({ dst_rect: [0, 0, 0, 0] }),
      place: (frame) => {
        const d = projectedBounds(p, v, frame);
        const back = invert3(p);
        if (d === null || back === null) return null;
        const clip: FrameClip[] = [];
        for (const c of clips) {
          const fc = frameClip(c);
          if (fc === null || c.w <= 0 || c.h <= 0) return null;
          // The clip's AA fringe reaches past it: grown by 1 px, the cull keeps what it covers.
          const out = projectedBounds(full(c), [0, 0, c.w, c.h], grow(d, 1));
          if (out === null) return null;
          clip.push(fc);
        }
        const toBox = normalized3(multiply3(multiply3(lift(toUnit(v)), back), lift(unitTo(d))));
        return { dst_rect: rectOf(d), box_transform: [...toBox], ...(clip.length === 0 ? {} : { clip }) };
      },
    };
  }

  /** The bounds in output px of the part of `box` that `p` draws inside `frame`; `null` = none. */
  function projectedBounds(p: Projective, box: Box, frame: Box): Box | null {
    const part = visiblePart(p, box, frame);
    if (part.length === 0) return null;
    // Cut to the frame again: the cut corners land on it up to rounding.
    const d = intersect(polygonBounds(part.map(([x, y]) => apply3(p, x, y))), frame);
    return empty(d) ? null : d;
  }

  /** A clip of the clip stack: output px → its box px, 9 numbers in a plane; `null` = degenerate. */
  function frameClip(c: ClipBox): FrameClip | null {
    if (c.plane === null) {
      const back = invert(c.m);
      return back === null ? null : { transform: [...snap(back)], size: [c.w, c.h], radius: c.radius };
    }
    const back = invert3(full(c));
    return back === null ? null : { transform: [...normalized3(back)], size: [c.w, c.h], radius: c.radius };
  }

  function rect(node: AnyNode, ctx: Ctx, outer: GroupObj | null): Item[] {
    const shape = rectShape(node, ctx.path);
    if (shape === null) return [];
    const { fill, stroke, strokeWidth: sw, inset } = shape;
    const { w, h } = ctx;
    const blend = blendOf(node.blend, "<Rect>", ctx.path);
    const solid = solidFill(shape, ctx.m);
    if (solid !== null)
      return placed(ctx, outer, blend, [0, 0, w, h], (place) => ({ kind: "Solid", opacity: 1, rgba: premultiplied(solid), ...place }));
    const iw = w - 2 * inset;
    const ih = h - 2 * inset;
    if (iw <= 0 || ih <= 0) return [];
    // A thin stroke drawn wider than its width by the rasterizer reaches past the box: half its thickest drawn width
    // times √2 at a 90° miter corner. The layer box grows by that reach. In a plane the document's scale is known only
    // once its items are (`planeDocument`): the reach goes with the item.
    const m = ctx.m;
    const reachAt = stroke === null || ctx.plane === null ? undefined
      : (k: number): number => thinStrokeReach(sw, [k * m[0], k * m[1], k * m[2], k * m[3]], Math.SQRT2);
    const reach = stroke === null || ctx.plane !== null ? 0 : thinStrokeReach(sw, ctx.m, Math.SQRT2);
    const box = bounds(ctx.m, [0, 0, w, h]);
    const item = vector(ctx, outer, blend, reach > 0 ? grow(box, Math.ceil(reach)) : box, (ids) => {
      let defs = "";
      let fillAttr = ` fill="none"`;
      const color = fill === null ? null : "r" in fill ? fill : degenerateColor(fill);
      if (color !== null) {
        const c = svgColor(color);
        fillAttr = ` fill="${c.paint}"${c.opacity < 1 ? ` fill-opacity="${fmt(c.opacity)}"` : ""}`;
      } else if (fill !== null && !("r" in fill)) {
        const id = ids();
        defs = gradientElement(fill, id);
        fillAttr = ` fill="url(#${id})"`;
      }
      let strokeAttr = "";
      if (stroke !== null) {
        const c = svgColor(stroke);
        strokeAttr = ` stroke="${c.paint}" stroke-width="${fmt(sw)}"${c.opacity < 1 ? ` stroke-opacity="${fmt(c.opacity)}"` : ""}`;
      }
      const r = shape.rx;
      const rounded = r > 0 ? ` rx="${fmt(r)}" ry="${fmt(r)}"` : "";
      const pos = inset > 0 ? ` x="${fmt(inset)}" y="${fmt(inset)}"` : "";
      return place(ctx, `${defs}<rect${pos} width="${fmt(iw)}" height="${fmt(ih)}"${rounded}${fillAttr}${strokeAttr}/>`);
    });
    return [reachAt === undefined ? item : { ...item, reachAt }];
  }

  function text(node: AnyNode, ctx: Ctx, outer: GroupObj | null): Item[] {
    const t = textLayout(node, ctx.w, { measure: options.measureText, ...(options.runEngine === undefined ? {} : { runs: options.runEngine }) }, memo, ctx.path);
    if (t === null) return [];
    const { font, shadow, unmeasured } = t;
    const box: ItemBox = unmeasured === null
      ? bounds(ctx.m, t.padded)
      : { inside: bounds(ctx.m, unmeasured.inside), around: bounds(ctx.m, unmeasured.around), measure: () => bounds(ctx.m, t.padded) };
    if (t.runs === null) options.reportFont(font.css, t.text, ctx.path);
    else for (const r of t.runs) if (r.text !== "") options.reportFont(r.font.css, r.text, ctx.path);
    return [vector(ctx, outer, blendOf(node.blend, "<Text>", ctx.path), box, (ids) => {
      if (shadow === null) return place(ctx, textElement(t, ""));
      const id = ids();
      return place(ctx, `${shadowFilter(t, id)}${textElement(t, ` filter="url(#${id})"`)}`);
    })];
  }

  function svg(node: AnyNode, ctx: Ctx, outer: GroupObj | null): VectorItem {
    const p = node;
    const viewBox = p.viewBox;
    const par = p.preserveAspectRatio;
    if (viewBox !== undefined && typeof viewBox !== "string") throw sceneError(`<Svg> viewBox must be a string, at ${ctx.path}`);
    if (par !== undefined && typeof par !== "string") throw sceneError(`<Svg> preserveAspectRatio must be a string, at ${ctx.path}`);
    const ids: SceneId[] = [];
    const refs: SceneRef[] = [];
    const uses: ModelUses = { uses: [], elements: new Map() };
    const inner = serialize(node.children ?? [], ctx.path, { ids, refs, uses }, options.assetHref);
    svgs.push({ ids: ids.map((i) => i.id), refs, uses });
    const attrs = `width="${fmt(ctx.w)}" height="${fmt(ctx.h)}"` +
      (viewBox === undefined ? "" : ` viewBox="${escape(viewBox)}"`) +
      (par === undefined ? "" : ` preserveAspectRatio="${escape(par)}"`);
    return vector(
      ctx, outer, blendOf(node.blend, "<Svg>", ctx.path), bounds(ctx.m, [0, 0, ctx.w, ctx.h]),
      () => place(ctx, `<svg ${attrs}>${inner}</svg>`), ids,
    );
  }

  function sprite(node: AnyNode, ctx: Ctx, outer: GroupObj | null): Item[] {
    const p = node;
    const src = sourceOf(p.src, "src", ctx.path);
    const mask = p.mask === undefined ? undefined : sourceOf(p.mask, "mask", ctx.path);
    const size = (typeof p.src === "string" ? sourceSize?.(p.src) : { width: (p.src as CanvasSource).width, height: (p.src as CanvasSource).height });
    const { fit, repeat } = spriteMode(p, ctx.path);
    const blend = blendOf(p.blend, "<Sprite>", ctx.path);
    const [tr, tg, tb, ta] = tintOf(p.tint, ctx.path);
    const tint = [tr * ta, tg * ta, tb * ta, ta];
    if (size?.failed === true) {
      // The source did not load: the whole source over the box, for `submit_packet` to refuse the file with this
      // layer's path, as without `uv`/`fit`.
      return placed(ctx, outer, blend, [0, 0, ctx.w, ctx.h], (place) => ({
        kind: "Sprite", opacity: 1,
        sprite: {
          src, ...(mask === undefined ? {} : { mask }), uv: [0, 0, 1, 1], transform: [1, 0, 0, 1, 0, 0], tint,
          nearest: p.nearest === true, repeat,
        },
        ...place,
      }));
    }
    if ((p.uv !== undefined || fit !== "fill") && size === undefined)
      throw usageError(`<Sprite> ${p.uv === undefined ? `fit ${fit}` : "uv"} needs the source size, which the backend did not give, at ${ctx.path}`);
    const { w, h } = ctx;
    // The cutout in source px and normalized (without a size: the whole source, as a 1×1 unit).
    const sw = size?.width ?? 1;
    const sh = size?.height ?? 1;
    const cut = cutoutOf(p.uv, { width: sw, height: sh }, repeat, ctx.path);
    // The drawn rectangle R in the box, and its visible part V.
    let r: Box = [0, 0, w, h];
    if (fit !== "fill") {
      const k = fit === "contain" ? Math.min(w / cut.w, h / cut.h) : Math.max(w / cut.w, h / cut.h);
      const rw = cut.w * k;
      const rh = cut.h * k;
      r = [(w - rw) / 2, (h - rh) / 2, (w + rw) / 2, (h + rh) / 2];
    }
    // The source moved inside the unmoved box (`srcTransform`, about the box center); the box stays the layer's
    // `dst_rect`, so the moved source (and a repeat's tiles) never leaves it.
    const st = p.srcTransform as SourceTransform | undefined;
    const box: Box = [0, 0, w, h];
    const moved = st === undefined ? null
      : transformOf(st, w, h, ctx.path, "<Sprite> srcTransform");
    const back = moved === null ? IDENTITY : invert(moved);
    if (back === null) return [];
    const v = moved === null ? intersect(r, box) : repeat ? box : intersect(bounds(moved, r), box);
    if (empty(v)) return [];
    // `uv` is the source part drawn: without `srcTransform` the part under V, with it the whole cutout. `toUv` maps
    // box px to the normalized position in `uv`.
    const rw = r[2] - r[0];
    const rh = r[3] - r[1];
    const part: Box = moved === null ? [(v[0] - r[0]) / rw, (v[1] - r[1]) / rh, (v[2] - r[0]) / rw, (v[3] - r[1]) / rh] : [0, 0, 1, 1];
    const toUv = moved === null
      ? multiply(scale(1 / (v[2] - v[0]), 1 / (v[3] - v[1])), translate(-v[0], -v[1]))
      : multiply(multiply(scale(1 / rw, 1 / rh), translate(-r[0], -r[1])), back);
    const u0 = cut.x / sw;
    const v0 = cut.y / sh;
    const du = cut.w / sw;
    const dv = cut.h / sh;
    const uvRect = [u0 + part[0] * du, v0 + part[1] * dv, u0 + part[2] * du, v0 + part[3] * dv];
    // The sprite's own mapping in its box: the normalized position in V → box px → the normalized position in uv.
    const transform = [...snap(multiply(toUv, unitTo(v)))];
    return placed(ctx, outer, blend, v, (place) => ({
      kind: "Sprite", opacity: 1,
      sprite: {
        src, ...(mask === undefined ? {} : { mask }), uv: uvRect, transform, tint,
        nearest: p.nearest === true, repeat,
      },
      ...place,
    }));
  }

  function video(node: AnyNode, ctx: Ctx, outer: GroupObj | null): Item[] {
    const spec = videoOf(node, isAsset, ctx.path);
    const { frame, w, h, fit } = spec;
    const src = canonical(spec.src, "<Video> src", ctx.path);
    let id = videoIds.get(node);
    if (id === undefined) {
      id = nextVideo++;
      videoIds.set(node, id);
    }
    const instance = id;
    return placed(ctx, outer, blendOf(node.blend, "<Video>", ctx.path), [0, 0, w, h], (place) => ({
      kind: "Video", opacity: 1,
      video: { asset_path: src.slice("asset://".length), instance_id: instance, source_frame: frame, object_fit: fit, w, h },
      ...place,
    }));
  }

  function sourceOf(value: unknown, what: "src" | "mask", path: string): string | number {
    const s = imageSourceOf(value, what, isAsset, path);
    return "address" in s ? canonical(s.address, `<Sprite> ${what}`, path) : options.canvases.handleOf(s.canvas, path);
  }

  /** An address in the packet's canonical form (`options.assetHref`); one it refuses is code 1. */
  function canonical(address: string, what: string, path: string): string {
    if (options.assetHref === undefined) return address;
    const href = options.assetHref(address);
    if (href === null) throw sceneError(`${what} ${JSON.stringify(address)}: not a staticFile address (asset://<relPath>), at ${path}`);
    return href;
  }

  // ---- Documents and groups ----

  function assemble(all: Item[]): Omit<Packet, "shots"> {
    const groups: LayerGroup[] = [];
    const layers: FrameLayer[] = [];
    const depths: number[] = [];
    const masks: GroupObj[] = [];
    const idOf = (g: GroupObj | null): number => {
      if (g === null) return 0;
      if (g.id === undefined) {
        const parent = idOf(g.parent);
        const e = g.effects;
        groups.push({
          parent, opacity: g.opacity, ...(g.blend === "normal" ? {} : { blend: g.blend }),
          ...(e === undefined || e.filters.length === 0 ? {} : { filters: e.filters }),
          ...(e === undefined || e.backdrop <= 0 ? {} : { backdrop_blur: e.backdrop }),
          ...(e === undefined || e.clip.length === 0 ? {} : { clip: e.clip }),
        });
        g.id = groups.length;
        depths[g.id] = (depths[parent] ?? 0) + 1;
        if (e?.mask !== undefined) masks.push(g);
      }
      return g.id;
    };
    /** How far the filters of the groups around `g` move content (output px). */
    const reachOf = (g: GroupObj | null): number => (g === null ? 0 : (g.effects?.reach ?? 0) + reachOf(g.parent));
    /** The group of a layer, its compositor groups nested at most `MAX_GROUP_DEPTH` deep (code 1). */
    const groupOf = (item: Item): number => {
      const id = idOf(item.group);
      checkGroupDepth(depths[id] ?? 0, item.path);
      return id;
    };
    // Scene SVG ids are unique within the frame, across all documents.
    checkUniqueIds(all.flatMap((i) => (i.kind === "vector" ? i.ids : [])));
    // A `#id` reference stays within its own `Svg`, so a merged document's references and `<use>` cycles are each one
    // `Svg`'s.
    checkSvgReferences(svgs);
    // Here with the DOM backend's function, so a cycle has the same message and element path in both (the rasterizer's
    // own check stays for any packet).
    for (const { uses } of svgs) checkModelUseCycles(uses);
    for (const run of runs(all)) {
      const first = run[0];
      if (first === undefined) continue;
      // Content just outside the frame moves into it under a blur or a shadow around it.
      const reach = reachOf(first.group);
      const frame: Box = [-reach, -reach, output.width + reach, output.height + reach];
      if (first.kind === "layer") {
        const place = first.place === undefined ? {} : first.place(frame);
        if (place === null) continue;
        layers.push({
          ...first.layer, ...place, shot_idx: first.shot, group: groupOf(first), ...blendField(first.blend), path: first.path,
        });
        continue;
      }
      const vectors = run as VectorItem[];
      if (first.plane !== null) {
        const layer = planeDocument(vectors, first.plane, frame);
        if (layer !== null) layers.push({ ...layer, shot_idx: first.shot, group: groupOf(first), ...blendField(first.blend), path: first.path });
        continue;
      }
      const b = boxWithin(vectors, frame);
      if (empty(b)) continue;
      const x0 = Math.floor(b[0]);
      const y0 = Math.floor(b[1]);
      const w = Math.ceil(b[2]) - x0;
      const h = Math.ceil(b[3]) - y0;
      let n = 0;
      const ids = (): string => `${OWN_ID_PREFIX}${String(n++)}`;
      const body = vectors.map((v) => v.write(ids)).join("");
      const moved = x0 === 0 && y0 === 0 ? body : `<g transform="translate(${String(-x0)},${String(-y0)})">${body}</g>`;
      const doc = `<svg xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}" width="${String(w)}" height="${String(h)}">${moved}</svg>`;
      layers.push({
        kind: "Svg", shot_idx: first.shot, group: groupOf(first), dst_rect: [x0, y0, w, h], opacity: 1,
        ...blendField(first.blend), bytes: new TextEncoder().encode(doc), path: first.path,
      });
    }
    /**
     * A plane's document: its items' box (grown by widened thin strokes), or the part of it drawn when the plane is cut
     * by w ≥ ε or `frame`, rasterized at the largest stretch along that part's edges rounded up to a step of 2^(1/4)
     * (capped at 16384 px a side and 4 output frames of px), 1 px of margin; `box_transform` maps it in perspective,
     * `size` gives its raster size.
     */
    function planeDocument(vectors: readonly VectorItem[], plane: Plane, frame: Box): LayerBody | null {
      const first = vectors[0];
      if (first === undefined) return null;
      const bbox = boxWithin(vectors, EVERYWHERE);
      const first0 = visiblePart(plane.h, bbox, frame);
      if (first0.length === 0) return null;
      // The largest stretch along the visible part's edges (each sampled at t = 0, ¼, ½, ¾), rounded up to a step of
      // 2^(1/4), so a moving plane keeps its raster over runs of frames and its resolution never drops below the
      // stretch.
      const edgeStretch = Math.max(...first0.flatMap((p0, i) => {
        const p1 = first0[(i + 1) % first0.length] ?? p0;
        return [0, 0.25, 0.5, 0.75].map((t) => stretch(jacobian(plane.h, p0[0] + t * (p1[0] - p0[0]), p0[1] + t * (p1[1] - p0[1]))));
      }));
      if (!(edgeStretch > 0) || !Number.isFinite(edgeStretch)) return null;
      let step = Math.ceil(4 * Math.log2(edgeStretch) - 1e-9);
      const scaleOf = (n: number): number => Number(fmt(2 ** (n / 4)));
      // A thin stroke the rasterizer draws wider reaches past its item's box: at the raster's scale, in plane px.
      const padOf = (k: number): number => Math.max(0, ...vectors.map((v) => (v.reachAt?.(k) ?? 0) / k));
      const boxOf = (k: number): Box => grow(bbox, padOf(k));
      // The whole document in front of the viewer and inside the frame: the window is its whole box (the same every
      // frame the plane moves within the frame); else the bounds of its visible part.
      const windowBox = (k: number): Box | null => {
        const box = boxOf(k);
        const part = visiblePart(plane.h, box, frame);
        if (part.length === 0) return null;
        const corners: [number, number][] = [[box[0], box[1]], [box[2], box[1]], [box[2], box[3]], [box[0], box[3]]];
        const whole = corners.every(([x, y]) => {
          if (!(wAt3(plane.h, x, y) > 0)) return false;
          const [X, Y] = apply3(plane.h, x, y);
          return X >= frame[0] && X <= frame[2] && Y >= frame[1] && Y <= frame[3];
        });
        return whole ? box : polygonBounds(part);
      };
      const windowOf = (k: number): Box | null => {
        const pb = windowBox(k);
        if (pb === null) return null;
        return [Math.floor(pb[0] * k) - 1, Math.floor(pb[1] * k) - 1, Math.ceil(pb[2] * k) + 1, Math.ceil(pb[3] * k) + 1];
      };
      // Capped at 16384 px a side and 4 output frames of px: one step down at a time.
      const cap = 4 * output.width * output.height;
      for (;;) {
        const win = windowOf(scaleOf(step));
        if (win === null) return null;
        const [x0, y0, x1, y1] = win;
        if (x1 - x0 <= MAX_SIDE && y1 - y0 <= MAX_SIDE && (x1 - x0) * (y1 - y0) <= cap) break;
        step--;
      }
      // The scale as the document writes it, so the raster and `box_transform` agree.
      const k = scaleOf(step);
      if (!(k > 0)) return null;
      const box = boxOf(k);
      const part = visiblePart(plane.h, box, frame);
      if (part.length === 0) return null;
      const d = intersect(polygonBounds(part.map(([x, y]) => apply3(plane.h, x, y))), frame);
      const back = invert3(plane.h);
      const win = windowOf(k);
      if (empty(d) || back === null || win === null) return null;
      const [x0, y0, x1, y1] = win;
      const w = x1 - x0;
      const h = y1 - y0;
      let n = 0;
      const ids = (): string => `${OWN_ID_PREFIX}${String(n++)}`;
      const body = vectors.map((v) => v.write(ids)).join("");
      const doc = `<svg xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}" width="${String(w)}" height="${String(h)}">` +
        `<g transform="matrix(${fmt(k)},0,0,${fmt(k)},${String(-x0)},${String(-y0)})">${body}</g></svg>`;
      // The normalized dst_rect → output px → plane px → raster px → the normalized raster.
      const toRaster = multiply3(lift(toUnit([0, 0, w, h])), lift([k, 0, 0, k, -x0, -y0]));
      const toBox = normalized3(multiply3(multiply3(toRaster, back), lift(unitTo(d))));
      const clip: FrameClip[] = [];
      for (const c of first.clips) {
        const fc = frameClip(c);
        if (fc === null || c.w <= 0 || c.h <= 0) return null;
        if (projectedBounds(full(c), [0, 0, c.w, c.h], grow(d, 1)) === null) return null;
        clip.push(fc);
      }
      return {
        kind: "Svg", dst_rect: rectOf(d), opacity: 1, bytes: new TextEncoder().encode(doc), box_transform: [...toBox],
        size: [w, h], ...(clip.length === 0 ? {} : { clip }),
      };
    }
    // A mask's group gets its id with its first layer, after the masked group's own.
    for (const g of masks) {
      const e = g.effects;
      const id = g.id;
      if (e?.mask === undefined || id === undefined) continue;
      const { obj, mode, op } = e.mask;
      const entry = groups[id - 1];
      if (entry === undefined) continue;
      if (obj.id !== undefined) groups[id - 1] = { ...entry, mask: { group: obj.id, mode, op } };
      // A mask none of whose layers is drawn keeps nothing (`source-in`) or cuts nothing.
      else if (op === "source-in") groups[id - 1] = { ...entry, opacity: 0 };
    }
    return { groups, layers };
  }
}

const memos = new WeakMap<NativeOptions, LayoutMemo>();

/**
 * Maximal runs: consecutive `normal` vector items of one panel and group together, every layer item and every vector
 * item of another blend alone.
 */
function runs(items: readonly Item[]): Item[][] {
  const out: Item[][] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    const prev = last?.[last.length - 1];
    const merges = item.kind === "vector" && prev?.kind === "vector" && item.blend === "normal" && prev.blend === "normal" &&
      prev.shot === item.shot && prev.group === item.group && prev.plane === item.plane && prev.token === item.token;
    if (merges) last?.push(item);
    else out.push([item]);
  }
  return out;
}

/** A layer's `blend` field: absent for `normal`. */
const blendField = (blend: Blend): { blend?: Blend } => (blend === "normal" ? {} : { blend });

const rectOf = (b: Box): number[] => [b[0], b[1], b[2] - b[0], b[3] - b[1]];

/** The `reachAt` of items merged into one: the largest of theirs. */
function reachOfAll(vectors: readonly VectorItem[]): { reachAt?: (k: number) => number } {
  const all = vectors.flatMap((v) => (v.reachAt === undefined ? [] : [v.reachAt]));
  return all.length === 0 ? {} : { reachAt: (k) => Math.max(...all.map((r) => r(k))) };
}

/** The primitives that take the layer-break hint. */
const HINTED: ReadonlySet<string> = new Set(["Group", "Rect", "Text", "Svg"]);

/** A plane document's raster side at most (the texture limit). */
const MAX_SIDE = 16384;

/** The native form of a `staticFile` address. */
const isAsset = (s: string): boolean => s.startsWith("asset://");

/** Whether a group's filters move content (a blur or a drop shadow). */
const spatial = (filters: readonly { readonly kind: string }[]): boolean => filters.some((f) => f.kind !== "colorMatrix");
