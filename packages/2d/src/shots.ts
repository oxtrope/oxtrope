// The panels of a model frame: the `PanelTransform` of each active `Shot` and, while a `Shot` is active, of each run of
// layers outside one (below, between or above the shots), in tree order (`shot_idx` = the index); shots do not nest,
// and at most `MAX_SHOTS` are active. The DOM backend draws them (`mountDom`); the frame loop lowers them to
// `submit_packet`'s `shots`.
import { sceneError } from "./errors.ts";
import { BLENDS, LAYER_KINDS, type Blend, type Node2D, type ShotNode } from "./model.ts";

export type { ShotTransform } from "./model.ts";

/**
 * A `Shot` as the engine places it in the frame, all its values filled in; or what is drawn outside any `Shot`, which is
 * not moved.
 */
export interface PanelTransform {
  /** How far to the right, as a fraction of the frame's width, not px. */
  readonly x: number;
  /** How far down, as a fraction of the frame's height, not px. */
  readonly y: number;
  /** A factor for the size, about the center of the frame. */
  readonly scale: number;
  /** The opacity of the whole panel, 0 to 1. */
  readonly opacity: number;
  /** `false` for what is drawn outside any `Shot`, straight into the frame; absent for a `Shot`. */
  readonly isolated?: false;
  /** How a `Shot` blends into the frame, from the `blend` of the `Group` around it; absent for `normal`. */
  readonly blend?: Blend;
}

/** The panel of layers outside a `Shot`: the identity transform, not isolated. */
export const IDENTITY_PANEL: PanelTransform = Object.freeze({ x: 0, y: 0, scale: 1, opacity: 1, isolated: false });

/** At most 2 shots are active at once (an overlap). */
export const MAX_SHOTS = 2;

function numeric(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw sceneError(`<Shot> ${name} must be a finite number, got ${String(value)}`);
  return value;
}

/** Not clamped as a `Group`'s is: a value outside 0 to 1 is refused. */
function opacityOf(value: unknown): number {
  const opacity = numeric("opacity", value);
  if (opacity < 0 || opacity > 1) throw sceneError(`<Shot> opacity must be from 0 to 1, got ${String(opacity)}`);
  return opacity;
}

/** A `Shot`'s `PanelTransform`: its `transform` (default the identity) and `opacity` (default 1). */
export function panelOf(shot: ShotNode): PanelTransform {
  const { x = 0, y = 0, scale = 1 } = shot.transform ?? {};
  return {
    x: numeric("transform.x", x),
    y: numeric("transform.y", y),
    scale: numeric("transform.scale", scale),
    opacity: opacityOf(shot.opacity ?? 1),
  };
}

const LAYERS: ReadonlySet<string> = new Set(LAYER_KINDS);

/**
 * Whether a node draws in the panel it is in: a layer, or a `Group` with a backdrop blur (its backdrop is drawn before
 * its children). An invalid `backdropBlur` counts as none here: the backends refuse it with its element path.
 */
export function opensPanel(n: object): boolean {
  const { kind, backdropBlur } = n as { kind?: unknown; backdropBlur?: unknown };
  if (typeof kind === "string" && LAYERS.has(kind)) return true;
  return kind === "Group" && typeof backdropBlur === "number" && Number.isFinite(backdropBlur) && backdropBlur > 0;
}
const BLEND_SET: ReadonlySet<unknown> = new Set(BLENDS);

/** Whether a `Group`'s children hold a `Mask`. */
export const hasMask = (children: readonly unknown[]): boolean =>
  children.some((c) => (c as { kind?: unknown } | null)?.kind === "Mask");

/**
 * Whether a `Group` isolates its content (opacity < 1, a `blend` other than `normal`, a `filter`, a `backdropBlur` or a
 * `Mask` child, also one that does nothing), and its blend. The backends refuse an invalid value with its element path.
 */
function isolation(n: object): Blend | null {
  const { opacity, blend, filter, backdropBlur } = n as Readonly<Record<string, unknown>>;
  const mode = BLEND_SET.has(blend) ? (blend as Blend) : "normal";
  const faded = typeof opacity === "number" && Number.isFinite(opacity) && opacity < 1;
  const effect = (Array.isArray(filter) && filter.length > 0) || backdropBlur !== undefined || hasMask(childrenOf(n));
  return faded || mode !== "normal" || effect ? mode : null;
}

/** Whether a `Shot` in `list` has a blend from a `Group` in `list`: the outermost isolating one above it. */
export function blendsShot(list: readonly unknown[]): boolean {
  return list.some((n) => {
    if (typeof n !== "object" || n === null || (n as { kind?: unknown }).kind !== "Group") return false;
    const children = childrenOf(n);
    const mode = isolation(n);
    return mode === null ? blendsShot(children) : mode !== "normal" && hasShot(children);
  });
}

/** Whether a `Shot` lies in `list`'s subtrees. */
function hasShot(list: readonly unknown[]): boolean {
  return list.some((n) => typeof n === "object" && n !== null && ((n as { kind?: unknown }).kind === "Shot" || hasShot(childrenOf(n))));
}

/**
 * The children of `n` and whether they are a `Group`'s holding a `Shot`: its `Mask` child then draws in the shot's
 * panel, so it opens none.
 */
function walkedChildren(n: object): { readonly list: readonly unknown[]; readonly maskInShot: boolean } {
  const list = childrenOf(n);
  return { list, maskInShot: (n as { kind?: unknown }).kind === "Group" && hasShot(list) };
}

/** The children of a node that are model nodes (an `Svg`'s are SVG elements). */
function childrenOf(n: object): readonly unknown[] {
  const { kind, children } = n as { kind?: unknown; children?: unknown };
  return kind !== "Svg" && Array.isArray(children) ? children : [];
}

/**
 * Gives each `Shot` and each layer outside a `Shot` its panel index (`shot_idx`) in tree order, by the rule of
 * `shotPanels`: a backend walking the tree calls `shot()` at each `Shot`, `loose()` at each layer node outside one, and
 * `skip(children)` for a subtree it does not walk, so its indices are those of `shotPanels`.
 */
export class PanelCursor {
  #next = 0;
  #open = false;
  readonly #shots: boolean;

  /** `shots`: whether the frame has an active `Shot` (else every layer is in panel 0). */
  constructor(shots: boolean) {
    this.#shots = shots;
  }

  shot(): number {
    this.#open = false;
    return this.#next++;
  }

  loose(): number {
    if (!this.#shots) return 0;
    if (!this.#open) {
      this.#open = true;
      this.#next++;
    }
    return this.#next - 1;
  }

  /** Moves past a subtree outside any `Shot` that is not walked (`maskInShot`: the children of a `Group` holding one). */
  skip(list: readonly unknown[], maskInShot = false): void {
    for (const n of list) {
      if (typeof n !== "object" || n === null) continue;
      const kind = (n as { kind?: unknown }).kind;
      if (kind === "Shot") {
        this.shot();
        continue;
      }
      if (kind === "Mask" && maskInShot) continue;
      if (opensPanel(n)) this.loose();
      const c = walkedChildren(n);
      this.skip(c.list, c.maskInShot);
    }
  }
}

/**
 * The panels of a frame in tree order: each active `Shot`, and while one is active each run of layers outside a `Shot`
 * (`IDENTITY_PANEL`); no `Shot` = panel 0, `IDENTITY_PANEL`, for every layer. A `Shot`
 * nested in a `Shot` and more than 2 shots are scene errors.
 */
export function shotPanels(nodes: readonly Node2D[]): PanelTransform[] {
  const panels: PanelTransform[] = [];
  let open = false;
  let shots = 0;
  // `blend`: the blend of the outermost isolating `Group` above, `null` while there is none.
  // `maskInShot`: `list` is the children of a `Group` holding a `Shot`, whose `Mask` draws in the shot's panel.
  const walk = (list: readonly unknown[], inShot: boolean, blend: Blend | null, maskInShot = false): void => {
    for (const n of list) {
      if (typeof n !== "object" || n === null) continue;
      const kind = (n as { kind?: unknown }).kind;
      if (kind === "Mask" && maskInShot) continue;
      if (kind === "Shot") {
        if (inShot) throw sceneError("a <Shot> nested in a <Shot>; shots are siblings");
        const panel = panelOf(n as ShotNode);
        panels.push(blend === null || blend === "normal" ? panel : { ...panel, blend });
        shots++;
        open = false;
        walk(childrenOf(n), true, null);
        continue;
      }
      if (!inShot && opensPanel(n) && !open) {
        panels.push(IDENTITY_PANEL);
        open = true;
      }
      const c = walkedChildren(n);
      walk(c.list, inShot, blend ?? (!inShot && kind === "Group" ? isolation(n) : null), !inShot && c.maskInShot);
    }
  };
  walk(nodes, false, null);
  if (shots > MAX_SHOTS)
    throw sceneError(`${String(shots)} active <Shot>s in one frame; at most ${String(MAX_SHOTS)} may overlap`);
  if (shots === 0) return [IDENTITY_PANEL];
  return panels;
}
