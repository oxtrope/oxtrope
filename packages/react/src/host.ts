// The React host tree → the 2D model: the primitives' React components render host elements (`HOST`), which a host
// reconciler commits; that tree is converted to the React-free model of `@oxtrope/2d` that both backends read. This is
// the one place a React element becomes a model node, for both React frontends (the runtime's frame loop and the
// react-dom mount, ./browser/dom.ts): hidden subtrees (a Suspense fallback shown) are left out; the SVG intrinsics
// under an `<Svg>` (a raw `<svg>` included) become the model's SVG element objects, with the React-only props dropped
// and `children` as the element's content; every other prop is passed on unchanged. A host element that is not a
// primitive (HTML, an SVG intrinsic outside `<Svg>`) becomes a node of its own type, which the backends refuse (code 1)
// with its element path.
import type { Node2D, SourceSize, SvgChild, SvgElement } from "@oxtrope/2d";
import { HOST } from "./primitives.ts";

/** A committed host element or text (`#text`), as a host reconciler builds it. */
export interface HostNode {
  readonly type: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly HostNode[];
  /** Hidden by a Suspense boundary that shows its fallback: not part of the frame. */
  readonly hidden: boolean;
}

/** The host type of a text. */
export const TEXT_NODE = "#text";

/** React props that are not SVG attributes (dropped here). */
export const REACT_ONLY: ReadonlySet<string> = new Set(["key", "ref", "suppressHydrationWarning", "suppressContentEditableWarning"]);

export interface HostModelOptions {
  /**
   * The model node of a host type of another package (`<Shot>`, `<Stage>`), given its converted children; `undefined`
   * = not such a type.
   */
  readonly foreign?: (node: HostNode, children: () => Node2D[]) => Node2D | undefined;
}

export interface HostModel {
  readonly nodes: Node2D[];
  /**
   * The image sizes the `Sprite` bindings read (`SourceSizes`), by `src`: what `buildPacket` needs for a `uv` cutout
   * or a `fit` other than `fill`.
   */
  readonly sizes: ReadonlyMap<string, SourceSize>;
}

const KIND: ReadonlyMap<string, string> = new Map(Object.entries(HOST).map(([kind, type]) => [type, kind]));

/** The model of a committed host tree. */
export function hostToModel(nodes: readonly HostNode[], options: HostModelOptions = {}): HostModel {
  const sizes = new Map<string, SourceSize>();
  return { nodes: list(nodes), sizes };

  function list(hosts: readonly HostNode[]): Node2D[] {
    const out: Node2D[] = [];
    for (const h of hosts) if (!h.hidden) out.push(one(h));
    return out;
  }

  function one(h: HostNode): Node2D {
    // A text outside `Text` and `Svg`: a string in the tree, which the backends refuse.
    if (h.type === TEXT_NODE) return textOf(h) as unknown as Node2D;
    const kind = KIND.get(h.type);
    switch (kind) {
      case "Group":
      case "Mask":
        return { ...h.props, kind, children: list(h.children) };
      case "Svg":
        return { ...h.props, kind, children: svgChildren(h.children) };
      case "Sprite": {
        const { size, ...props } = h.props;
        if (typeof props.src === "string" && size !== undefined) sizes.set(props.src, size as SourceSize);
        return { ...props, kind } as Node2D;
      }
      case "Rect":
      case "Text":
      case "Video":
        return { ...h.props, kind } as Node2D;
    }
    const foreign = options.foreign?.(h, () => list(h.children));
    if (foreign !== undefined) return foreign;
    return { ...h.props, kind: h.type, children: list(h.children) } as unknown as Node2D;
  }
}

function textOf(h: HostNode): string {
  const t = h.props.text;
  return typeof t === "string" || typeof t === "number" ? String(t) : "";
}

const notAttribute = (prop: string): boolean => prop === "children" || REACT_ONLY.has(prop);

/** The SVG attributes in `props`: `props` itself (the backends only read them) unless one of them is not an attribute. */
function svgAttributes(props: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  for (const prop in props)
    if (notAttribute(prop)) return Object.fromEntries(Object.entries(props).filter(([k]) => !notAttribute(k)));
  return props;
}

/** The SVG element objects of host SVG children. */
function svgChildren(hosts: readonly HostNode[]): SvgChild[] {
  const out: SvgChild[] = [];
  for (const h of hosts) {
    if (h.hidden) continue;
    if (h.type === TEXT_NODE) {
      out.push(textOf(h));
      continue;
    }
    const el: SvgElement = { type: h.type, attributes: svgAttributes(h.props), children: svgChildren(h.children) };
    out.push(el);
  }
  return out;
}
