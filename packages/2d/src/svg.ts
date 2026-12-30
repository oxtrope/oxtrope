// SVG markup from the model's SVG element objects (SVG comes only from the elements' attributes, no `style`). An
// attribute name of the model becomes the SVG attribute name by the model's own rule: the names SVG spells in camelCase
// stay, `xlink*`/`xml*`/`xmlnsXlink` get their namespace prefix, `className` is `class`, and every other camelCase name
// is written in its hyphenated SVG form (`strokeWidth` → `stroke-width`).
import { sceneError } from "./errors.ts";
import type { SvgChild, SvgElement } from "./model.ts";

/** The ids the backend gives its own SVG definitions; a scene id with this prefix is refused. */
export const OWN_ID_PREFIX = "bf2d-";

/**
 * The refusal of a `<style>` element: SVG comes only from element attributes of the model, so `<style>` and the `style`
 * prop are code 1 in both backends (`<style>` scoping differs between merged native documents and page-global DOM CSS);
 * without them the rasterizer's font pre-pass reads attributes only.
 */
export const STYLE_ELEMENT = "<style> is refused: SVG comes only from element attributes of the model";
/** The refusal of a `style` prop or attribute, the same wording in both backends and the rasterizer. */
export const STYLE_ATTRIBUTE =
  "the style attribute (style prop) is refused: SVG comes only from element attributes of the model; write SVG attributes instead";

/**
 * The SVG elements a frame may contain: the rasterizer's element table, less `<style>` (`SUPPORTED` in
 * `crates/oxtrope-compositor/src/raster/svg.rs`, which a Rust test keeps equal to this list). Any other element is code
 * 1 in both backends.
 */
export const SVG_ELEMENTS: readonly string[] = [
  "a", "circle", "clipPath", "defs", "ellipse", "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite",
  "feConvolveMatrix", "feDiffuseLighting", "feDisplacementMap", "feDistantLight", "feDropShadow", "feFlood",
  "feFuncA", "feFuncB", "feFuncG", "feFuncR", "feGaussianBlur", "feImage", "feMerge", "feMergeNode", "feMorphology",
  "feOffset", "fePointLight", "feSpecularLighting", "feSpotLight", "feTile", "feTurbulence", "filter", "g", "image",
  "line", "linearGradient", "marker", "mask", "path", "pattern", "polygon", "polyline", "radialGradient", "rect",
  "stop", "svg", "switch", "symbol", "text", "textPath", "tref", "tspan", "use",
];

/** Descriptive elements: they draw nothing, so they and their content are allowed and not checked. */
export const SVG_DESCRIPTIVE: readonly string[] = ["title", "desc", "metadata"];

/** SVG attributes whose names are camelCase in the SVG specification (SVG 1.1 and 2). */
const CAMEL = new Set([
  "allowReorder", "attributeName", "attributeType", "autoReverse", "baseFrequency", "baseProfile", "calcMode",
  "clipPathUnits", "contentScriptType", "contentStyleType", "diffuseConstant", "edgeMode", "externalResourcesRequired",
  "filterRes", "filterUnits", "glyphRef", "gradientTransform", "gradientUnits", "kernelMatrix", "kernelUnitLength",
  "keyPoints", "keySplines", "keyTimes", "lengthAdjust", "limitingConeAngle", "markerHeight", "markerUnits",
  "markerWidth", "maskContentUnits", "maskUnits", "numOctaves", "pathLength", "patternContentUnits",
  "patternTransform", "patternUnits", "pointsAtX", "pointsAtY", "pointsAtZ", "preserveAlpha", "preserveAspectRatio",
  "primitiveUnits", "refX", "refY", "repeatCount", "repeatDur", "requiredExtensions", "requiredFeatures",
  "specularConstant", "specularExponent", "spreadMethod", "startOffset", "stdDeviation", "stitchTiles",
  "surfaceScale", "systemLanguage", "tableValues", "targetX", "targetY", "textLength", "viewBox", "viewTarget",
  "xChannelSelector", "yChannelSelector", "zoomAndPan",
]);

/** Namespaced attributes. */
const PREFIXED: Readonly<Record<string, string>> = {
  xlinkActuate: "xlink:actuate", xlinkArcrole: "xlink:arcrole", xlinkHref: "xlink:href", xlinkRole: "xlink:role",
  xlinkShow: "xlink:show", xlinkTitle: "xlink:title", xlinkType: "xlink:type",
  xmlBase: "xml:base", xmlLang: "xml:lang", xmlSpace: "xml:space", xmlnsXlink: "xmlns:xlink",
  className: "class",
};

/** The SVG attribute name of a model attribute name. */
export function attributeName(prop: string): string {
  const prefixed = PREFIXED[prop];
  if (prefixed !== undefined) return prefixed;
  if (CAMEL.has(prop) || !/[A-Z]/.test(prop)) return prop;
  return prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
}

/**
 * The deepest an element of an `Svg` may be nested, the `Svg`'s own children being the first level: the rasterizer's
 * limit (`MAX_DEPTH` in `crates/oxtrope-compositor/src/raster/uses.rs`, which a Rust test keeps equal), refused here
 * before the stack of JavaScript runs out.
 */
export const MAX_SVG_DEPTH = 1024;

/** Code 1 for an element nested `depth` deep in its `Svg`, past `MAX_SVG_DEPTH`; the message has the start of its parent's `path`. */
export function checkSvgDepth(depth: number, path: string): void {
  if (depth > MAX_SVG_DEPTH)
    throw sceneError(`SVG elements nest more than ${String(MAX_SVG_DEPTH)} deep, the limit, at ${path.length > 120 ? `${path.slice(0, 120)}…` : path}`);
}

/** What `escape` changes: markup characters, and the code points below U+0020 and the two noncharacters. */
// eslint-disable-next-line no-control-regex -- exactly the control characters are meant
const SPECIAL = /[&<>"\u0000-\u001f\ufffe\uffff]/;

/** XML escaping of text and attribute values; code points XML 1.0 cannot carry are dropped. */
export function escape(s: string): string {
  if (!SPECIAL.test(s)) return s;
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "&") out += "&amp;";
    else if (ch === "<") out += "&lt;";
    else if (ch === ">") out += "&gt;";
    else if (ch === '"') out += "&quot;";
    else if (ch === "\t" || ch === "\n" || ch === "\r") out += `&#${String(cp)};`;
    else if (cp < 0x20 || cp === 0xfffe || cp === 0xffff) continue;
    else out += ch;
  }
  return out;
}

/** `NameStartChar` of XML 1.0 (fifth edition, §2.3), as code point ranges. */
const NAME_START: readonly (readonly [number, number])[] = [
  [0x3a, 0x3a], [0x41, 0x5a], [0x5f, 0x5f], [0x61, 0x7a], [0xc0, 0xd6], [0xd8, 0xf6], [0xf8, 0x2ff], [0x370, 0x37d],
  [0x37f, 0x1fff], [0x200c, 0x200d], [0x2070, 0x218f], [0x2c00, 0x2fef], [0x3001, 0xd7ff], [0xf900, 0xfdcf],
  [0xfdf0, 0xfffd], [0x10000, 0xeffff],
];
/** `NameChar` beyond `NameStartChar`. */
const NAME_REST: readonly (readonly [number, number])[] = [[0x2d, 0x2e], [0x30, 0x39], [0xb7, 0xb7], [0x300, 0x36f], [0x203f, 0x2040]];
const within = (ranges: readonly (readonly [number, number])[], cp: number): boolean => ranges.some(([lo, hi]) => cp >= lo && cp <= hi);

/** Whether `name` is an XML `Name` (element and attribute names of the serialized SVG). */
export function isXmlName(name: string): boolean {
  let first = true;
  for (const ch of name) {
    const cp = ch.codePointAt(0) ?? 0;
    if (!within(NAME_START, cp) && (first || !within(NAME_REST, cp))) return false;
    first = false;
  }
  return !first;
}

/** One attribute value; `null` = not written. */
export function attributeValue(value: unknown, name: string, path: string): string | null {
  if (value === undefined || value === null || typeof value === "function") return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw sceneError(`SVG attribute ${name}={${String(value)}} is not a finite number, at ${path}`);
    return String(value);
  }
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(String).join(",");
  throw sceneError(`SVG attribute ${name} is an object, not a value, at ${path}`);
}

/** The value of the model attribute written as the SVG attribute `name`, as `serialize` writes it (before an image href's rewrite). */
export function propValue(props: Readonly<Record<string, unknown>>, name: string, path: string): string | null {
  for (const [prop, value] of Object.entries(props))
    if (prop !== "style" && attributeName(prop) === name) return attributeValue(value, prop, path);
  return null;
}

/**
 * The attributes whose value may hold a `url(#id)` reference to another element (SVG 2 properties taking a `<url>`
 * that draw), besides `href`/`xlink:href`.
 */
const URL_ATTRIBUTES = ["fill", "stroke", "clip-path", "mask", "filter", "marker-start", "marker-mid", "marker-end"];

/**
 * The ids a `url(…)` value names with `#`, in any spelling the CSS `<url>` grammar accepts: `url(#a)`, quoted, spaces
 * inside the quotes (`url(' #a ')`), any case of `url` (a superset of what `usvg` resolves, so the refusal covers both
 * backends).
 */
const URL_REFERENCE = /url\(\s*(['"]?)\s*#([^'")\s]+)\s*\1\s*\)/gi;

/** A `#id` reference of a scene SVG element: the id, the attribute and its value, and the element path. */
export interface SceneRef {
  readonly id: string;
  readonly element: string;
  readonly attribute: string;
  readonly value: string;
  readonly path: string;
}

/**
 * The `#id` references of an SVG element named `name` whose attribute values `get` reads by SVG attribute name, in
 * attribute order: an `href`/`xlink:href` starting with `#` (not on `<a>`, a link that draws nothing different), and
 * each `url(#id)` in the attributes of `URL_ATTRIBUTES`. Both backends read the same references.
 */
export function svgReferences(name: string, path: string, get: (attribute: string) => string | null): SceneRef[] {
  const out: SceneRef[] = [];
  if (name !== "a") {
    for (const attribute of ["href", "xlink:href"]) {
      const value = get(attribute);
      const href = value?.trim();
      if (value !== null && href?.startsWith("#") === true) out.push({ id: href.slice(1), element: name, attribute, value, path });
    }
  }
  for (const attribute of URL_ATTRIBUTES) {
    const value = get(attribute);
    if (value === null) continue;
    for (const m of value.matchAll(URL_REFERENCE)) out.push({ id: m[2] ?? "", element: name, attribute, value, path });
  }
  return out;
}

/**
 * `value`, the value of the SVG attribute `attribute`, with each `#id` reference `svgReferences` reads in it (the
 * leading `#` of an `href`/`xlink:href`, each `url(#id)` of `URL_ATTRIBUTES`, spelled as given) naming `prefix + id`:
 * the DOM backend namespaces a scene's ids per backend root.
 */
export function prefixReferences(attribute: string, value: string, prefix: string): string {
  if (attribute === "href" || attribute === "xlink:href") return value.trim().startsWith("#") ? value.replace("#", `#${prefix}`) : value;
  return URL_ATTRIBUTES.includes(attribute) ? value.replace(URL_REFERENCE, (m) => m.replace("#", `#${prefix}`)) : value;
}

/**
 * A `#id` reference stays within its own `Svg`: one whose target is an element of another `Svg` of the frame, or the
 * backend's own id, is code 1 with the element path, in both backends (ids are unique across the frame, but a native
 * layer document merges only consecutive `Svg`s, so a reference across them would resolve in one backend and not the
 * other). `svgs` holds each `Svg`'s ids and references, in tree order; the first refused reference in that order
 * throws. A reference to no element is left to the renderer.
 */
export function checkSvgReferences(svgs: readonly { readonly ids: Iterable<string>; readonly refs: readonly SceneRef[] }[]): void {
  const owner = new Map<string, number>();
  svgs.forEach((svg, i) => {
    for (const id of svg.ids) owner.set(id, i);
  });
  svgs.forEach((svg, i) => {
    for (const r of svg.refs) {
      const at = owner.get(r.id);
      if (r.id.startsWith(OWN_ID_PREFIX) || (at !== undefined && at !== i))
        throw sceneError(`<${r.element}> ${r.attribute} ${JSON.stringify(r.value)} refers to an element outside its own <Svg>; a #id reference stays within its <Svg>, at ${r.path}`);
    }
  });
}

/** A `<use>` of one `Svg` outside descriptive content: the element, its reference and its element path. */
export interface UseRef<N> {
  readonly node: N;
  readonly href: string;
  readonly path: string;
}

/** How `checkUseCycles` reads one backend's elements. */
export interface UseTree<N> {
  /** The `Svg`'s elements by id, outside descriptive content. */
  readonly elements: ReadonlyMap<string, N>;
  /** An element's reference: the plain `href`, else `xlink:href` (SVG 2). */
  readonly href: (node: N) => string | null;
  readonly isUse: (node: N) => boolean;
  readonly children: (node: N) => Iterable<N>;
}

/**
 * Any `<use>` reference cycle is code 1 with the path of the first `<use>` on it in document order, the same check,
 * message and element path in both backends: a use is on a cycle when following the references of the uses in each
 * referenced subtree comes back to it. Per `Svg` (`uses` in document order, `tree`): a reference to another `Svg` is
 * refused before (`checkSvgReferences`).
 */
export function checkUseCycles<N>(uses: readonly UseRef<N>[], tree: UseTree<N>): void {
  if (uses.length === 0) return;
  const cyclic = usesOnCycles(uses, tree);
  for (const { node, href, path } of uses)
    if (cyclic.has(node)) throw sceneError(`<use> href ${JSON.stringify(href)} is in a reference cycle, at ${path}`);
}

/** A vertex of the walk of `usesOnCycles`. */
interface Visit<N> {
  readonly node: N;
  /** The reference of the `<use>` `node`, not `node` itself. */
  readonly reference: boolean;
  /** Its number in visiting order. */
  readonly order: number;
  /** The lowest number it leads back to. */
  low: number;
  /** Its component is known. */
  done: boolean;
  /** The elements it leads to that are not walked yet. */
  readonly next: N[];
  /** Its reference is not walked yet. */
  refers: boolean;
}

/**
 * The uses on a reference cycle: Tarjan's strongly connected components, each element and each reference visited once,
 * without recursion, so the time is linear in the size of the `Svg` whatever its uses point at. An element leads to
 * its children and, a `<use>`, to its reference; a reference leads to the element it names.
 */
function usesOnCycles<N>(uses: readonly UseRef<N>[], tree: UseTree<N>): Set<N> {
  const out = new Set<N>();
  const elements = new Map<N, Visit<N>>();
  const references = new Map<N, Visit<N>>();
  const open: Visit<N>[] = [];
  const way: Visit<N>[] = [];
  let order = 0;
  const enter = (node: N, reference: boolean): void => {
    let next: N[];
    if (reference) {
      const href = tree.href(node)?.trim();
      const target = href?.startsWith("#") === true ? tree.elements.get(href.slice(1)) : undefined;
      next = target === undefined ? [] : [target];
    } else next = [...tree.children(node)];
    const visit: Visit<N> = { node, reference, order, low: order, done: false, next, refers: !reference && tree.isUse(node) };
    order++;
    (reference ? references : elements).set(node, visit);
    open.push(visit);
    way.push(visit);
  };
  for (const { node: start } of uses) {
    if (!references.has(start)) enter(start, true);
    for (let at = way.at(-1); at !== undefined; at = way.at(-1)) {
      const child = at.next.pop();
      if (child !== undefined || at.refers) {
        const node = child ?? at.node;
        const reference = child === undefined;
        if (reference) at.refers = false;
        const known = (reference ? references : elements).get(node);
        if (known === undefined) enter(node, reference);
        else if (!known.done) at.low = Math.min(at.low, known.order);
        continue;
      }
      way.pop();
      const from = way.at(-1);
      if (from !== undefined) from.low = Math.min(from.low, at.low);
      if (at.low !== at.order) continue;
      const component = open.splice(open.lastIndexOf(at));
      for (const v of component) {
        v.done = true;
        if (v.reference && component.length > 1) out.add(v.node);
      }
    }
  }
  return out;
}

/** An `id` of the scene's SVG and the element path that carries it. */
export interface SceneId {
  readonly id: string;
  readonly path: string;
}

/**
 * Element ids are unique within a frame across all `Svg`s: a second `id` is code 1 with both element paths. `seen` maps
 * the ids so far to their paths.
 */
export function checkUniqueIds(ids: Iterable<SceneId>, seen: Map<string, string> = new Map()): void {
  for (const { id, path } of ids) {
    const earlier = seen.get(id);
    if (earlier !== undefined) throw sceneError(`SVG id ${JSON.stringify(id)} appears twice in one frame (first at ${earlier}), at ${path}`);
    seen.set(id, path);
  }
}

/** The elements of one `Svg` that `checkUseCycles` reads, as `serialize` collects them. */
export interface ModelUses {
  readonly uses: UseRef<SvgElement>[];
  readonly elements: Map<string, SvgElement>;
}

/** The element children of an SVG element (its texts left out). */
export const elementChildren = (el: SvgElement): SvgElement[] =>
  (el.children ?? []).filter((c): c is SvgElement => typeof c === "object");

/** `checkUseCycles` over the elements of one `Svg`. */
export function checkModelUseCycles({ uses, elements }: ModelUses): void {
  checkUseCycles(uses, {
    elements, isUse: (n) => n.type === "use",
    href: (n) => propValue(n.attributes ?? {}, "href", "") ?? propValue(n.attributes ?? {}, "xlink:href", ""),
    children: elementChildren,
  });
}

/**
 * One child of an `Svg` or of an SVG element: a text (a string; a number is written as its string) or an element
 * object; anything else is code 1 at `path`.
 */
export function svgChild(child: unknown, path: string): SvgChild {
  const node = childOf(child);
  if (node === null) throw notAChild(path);
  return node;
}

/** `svgChild` without its refusal: `null` = not a child. */
function childOf(child: unknown): SvgChild | null {
  if (typeof child === "string") return child;
  if (typeof child === "number") return String(child);
  return typeof child === "object" && child !== null && typeof (child as { type?: unknown }).type === "string" ? (child as SvgElement) : null;
}
const notAChild = (path: string): Error =>
  sceneError(`an SVG child must be an element object ({ type, attributes, children }) or a text, at ${path}`);

// ---- The native backend's markup ----

/** What the serializer needs to know of a model attribute name, worked out once per name. */
interface AttributeRule {
  /** The SVG attribute name. */
  readonly name: string;
  /** ` name="`. */
  readonly open: string;
  readonly xml: boolean;
  /** An `href` (`xlink:href`) or one of `URL_ATTRIBUTES`: its value may hold a `#id` reference. */
  readonly refers: "href" | "url" | null;
}

/** The rules of the names seen, at most `MAX_RULES` of them (a scene may make up any number of `data-*` names). */
const rules = new Map<string, AttributeRule>();
const MAX_RULES = 1024;

function ruleOf(prop: string): AttributeRule {
  let rule = rules.get(prop);
  if (rule === undefined) {
    const name = attributeName(prop);
    rule = {
      name, open: ` ${name}="`, xml: isXmlName(name),
      refers: name === "href" || name === "xlink:href" ? "href" : URL_ATTRIBUTES.includes(name) ? "url" : null,
    };
    if (rules.size >= MAX_RULES) rules.clear();
    rules.set(prop, rule);
  }
  return rule;
}

/** What a frame's checks need of one `Svg`, in document order. */
export interface SvgFacts {
  /** The scene's ids (`checkUniqueIds`). */
  readonly ids: SceneId[];
  /** The `#id` references outside descriptive content (`checkSvgReferences`). */
  readonly refs: SceneRef[];
  /** The `<use>` elements and the elements by id outside descriptive content (`checkModelUseCycles`). */
  readonly uses: ModelUses;
}

const NO_PROPS: Readonly<Record<string, unknown>> = {};
const DESCRIPTIVE_SET: ReadonlySet<string> = new Set(SVG_DESCRIPTIVE);
const ELEMENT_SET: ReadonlySet<string> = new Set(SVG_ELEMENTS);

/**
 * The markup of SVG children (elements and texts) at the element path `path`; what the frame's checks need goes to
 * `facts`. Runs for every element of every frame: names are looked up, and paths are made only where something keeps
 * them or an error names them.
 */
export function serialize(
  nodes: Iterable<unknown>, path: string, facts: SvgFacts, assetHref?: (href: string) => string | null, descriptive = false, depth = 1,
): string {
  let out = "";
  let previous: string | null = null;
  let index = 0;
  let seen: Map<string, number> | null = null;
  for (const raw of nodes) {
    const node = childOf(raw);
    if (node === null) throw notAChild(`${path} > ?`);
    if (typeof node === "string") {
      out += escape(node);
      continue;
    }
    // The element's number among its type: a run of one type counts without the map.
    if (node.type === previous) index++;
    else {
      seen ??= new Map();
      if (previous !== null) seen.set(previous, index + 1);
      previous = node.type;
      index = seen.get(node.type) ?? 0;
    }
    out += element(node, index, path, facts, assetHref, descriptive || DESCRIPTIVE_SET.has(node.type), depth);
  }
  return out;
}

const elementPath = (parent: string, type: string, id: unknown, index: number): string =>
  `${parent} > ${type}${typeof id === "string" && id !== "" ? `#${id}` : `[${String(index)}]`}`;

/**
 * One element of `serialize`, number `index` among its type; `descriptive`: it is or lies in descriptive content;
 * `depth`: as `checkSvgDepth` counts.
 */
function element(
  node: SvgElement, index: number, parent: string, facts: SvgFacts, assetHref: ((href: string) => string | null) | undefined,
  descriptive: boolean, depth: number,
): string {
  checkSvgDepth(depth, parent);
  const { type } = node;
  const props = node.attributes ?? NO_PROPS;
  const at = (): string => elementPath(parent, type, props.id, index);
  if (!ELEMENT_SET.has(type) && !isXmlName(type)) throw sceneError(`SVG element name ${JSON.stringify(type)} is not an XML name, at ${at()}`);
  if (type === "style") throw sceneError(`${STYLE_ELEMENT}, at ${at()}`);
  const image = assetHref !== undefined && (type === "image" || type === "feImage");
  let attributes = "";
  let refers = false;
  for (const prop in props) {
    if (!Object.hasOwn(props, prop)) continue;
    const value = props[prop];
    if (prop === "style" && value !== undefined && value !== null) throw sceneError(`${STYLE_ATTRIBUTE}, at ${at()}`);
    if (prop === "dangerouslySetInnerHTML") throw sceneError(`dangerouslySetInnerHTML in SVG, at ${at()}`);
    let v = typeof value === "string" ? value : Number.isFinite(value) ? String(value) : attributeValue(value, prop, at());
    if (v === null) continue;
    // An `asset://` image reference in the packet's canonical form (native.ts `assetHref`); other forms stay.
    if (image && (prop === "href" || prop === "xlinkHref") && v.startsWith("asset://")) {
      const href = assetHref(v);
      if (href === null) throw sceneError(`SVG ${prop} ${JSON.stringify(v)}: not a staticFile address (asset://<relPath>), at ${at()}`);
      v = href;
    }
    if (prop === "id" && v.startsWith(OWN_ID_PREFIX))
      throw sceneError(`SVG id ${JSON.stringify(v)}: the prefix ${OWN_ID_PREFIX} is the engine's own, at ${at()}`);
    const rule = ruleOf(prop);
    if (!rule.xml) throw sceneError(`SVG attribute name ${JSON.stringify(rule.name)} is not an XML name, at ${at()}`);
    // A `url(#id)` has both characters; a color has at most one of them.
    if (rule.refers === "href" || (rule.refers === "url" && v.includes("(") && v.includes("#"))) refers = true;
    attributes += `${rule.open}${escape(v)}"`;
  }
  const id = attributeValue(props.id, "id", "");
  if (id !== null) facts.ids.push({ id, path: at() });
  // Descriptive content draws nothing: its references are not checked, as in the DOM backend.
  if (!descriptive) {
    if (refers) {
      const here = at();
      facts.refs.push(...svgReferences(type, here, (name) => propValue(props, name, here)));
    }
    if (id !== null && id !== "") facts.uses.elements.set(id, node);
    if (type === "use") {
      const href = propValue(props, "href", "") ?? propValue(props, "xlink:href", "");
      if (href !== null) facts.uses.uses.push({ node, href, path: at() });
    }
  }
  const { children } = node;
  const inner = children == null || (Array.isArray(children) && children.length === 0) ? "" : serialize(children, at(), facts, assetHref, descriptive, depth + 1);
  return inner === "" ? `<${type}${attributes}/>` : `<${type}${attributes}>${inner}</${type}>`;
}
