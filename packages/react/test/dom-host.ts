// A DOM-shaped test host for the DOM 2D backend: a primary `react-reconciler` host standing in for react-dom (the outer
// tree `DomBackend` lives in), with portals into its elements, and a document whose elements `mountDom` writes through
// the DOM API (`createElementNS`, `createTextNode`, `setAttribute`, `removeAttribute`, `appendChild`, `insertBefore`,
// `removeChild`, `replaceChildren`); the document's `log` lists those writes (an element created, a node inserted into
// or removed from a written element). Elements have the `Node`/`Element` members the tests read (`localName`,
// `namespaceURI`, `children`, `childNodes`, `parentElement`, `getAttribute`), and `hidden` while a Suspense boundary
// hides them, as React does in the DOM. An element `mountDom` wrote shows its attributes in `props` in React's prop
// form (camelCase names, numbers, the `style` text as an object with px values as numbers), so assertions read both
// kinds alike. Commits are synchronous, so layout effects (the backend's mount) run inside `render`.
import { createContext, type ReactNode } from "react";
import Reconciler from "react-reconciler";
import { ConcurrentRoot, DefaultEventPriority, NoEventPriority } from "react-reconciler/constants.js";
import { attributeName } from "../../2d/src/svg.ts";

export const SVG_NS = "http://www.w3.org/2000/svg";
export const HTML_NS = "http://www.w3.org/1999/xhtml";

export interface DomNode {
  readonly localName: string;
  readonly namespaceURI: string;
  /** React's props; for an element `mountDom` wrote, its attributes in React's prop form (`writtenProps`). */
  readonly props: Record<string, unknown>;
  /** Elements and texts (`#text`, `props.text`). */
  readonly nodes: DomNode[];
  parentElement: DomNode | null;
  /** As `Node.parentNode`: the parent element. */
  readonly parentNode: DomNode | null;
  readonly firstChild: DomNode | null;
  readonly lastChild: DomNode | null;
  hidden: boolean;
  /** Written through the document (`mountDom`), not created by React. */
  readonly written: boolean;
  /** Child elements, as `Element.children`. */
  readonly children: DomNode[];
  /** Elements and texts, as `Node.childNodes`. */
  readonly childNodes: DomNode[];
  /** 1 an element, 3 a text. */
  readonly nodeType: number;
  readonly textContent: string | null;
  /** Attributes set on the element itself (`setAttribute`), over React's props. */
  readonly attrs: Map<string, string>;
  readonly ownerDocument: TestDocument;
  getAttribute(name: string): string | null;
  getAttributeNames(): string[];
  setAttribute(name: string, value: string): void;
  setAttributeNS(ns: string | null, name: string, value: string): void;
  removeAttribute(name: string): void;
  appendChild(child: DomNode): DomNode;
  insertBefore(child: DomNode, before: DomNode | null): DomNode;
  removeChild(child: DomNode): DomNode;
  replaceChildren(...nodes: DomNode[]): void;
}

export interface TestDocument {
  createElementNS(namespace: string, name: string): DomNode;
  createTextNode(text: string): DomNode;
  /** The DOM API's writes in order: `create <name>`, `insert`, `remove`. */
  readonly log: string[];
}

const strip = (props: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(props).filter(([key]) => key !== "children" && key !== "ref" && key !== "key"));

/** The DOM attribute a React prop sets: SVG names in SVG elements, `class` for `className`; `style` as `k:v;` pairs. */
function attribute(node: Pick<DomNode, "props" | "namespaceURI">, name: string): string | null {
  for (const [prop, value] of Object.entries(node.props)) {
    const attr = prop.startsWith("data-") ? prop : node.namespaceURI === SVG_NS ? attributeName(prop) : prop === "className" ? "class" : prop.toLowerCase();
    if (attr !== name || value === undefined || value === null || value === false || typeof value === "function") continue;
    if (prop === "style") return Object.entries(value as Record<string, unknown>).map(([k, v]) => `${k}:${String(v)};`).join("");
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
  }
  return null;
}

/** A number written as a string (`0.5`, `-3`, `1e-7`), as JavaScript writes it. */
const numberOf = (v: string): string | number => (v.trim() !== "" && String(Number(v)) === v ? Number(v) : v);
const camel = (name: string): string =>
  name.startsWith("data-") ? name : name === "xml:space" ? "xmlSpace" : name === "xlink:href" ? "xlinkHref" : name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

/** An inline style's text as React's style object: camelCase properties, `Npx` and plain numbers as numbers. */
export function styleObject(text: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const decl of text.split(";")) {
    const i = decl.indexOf(":");
    if (i <= 0) continue;
    const value = decl.slice(i + 1).trim();
    const px = /^(-?[0-9.]+(?:e[-+]?\d+)?)px$/.exec(value);
    out[camel(decl.slice(0, i).trim())] = px !== null ? Number(px[1]) : numberOf(value);
  }
  return out;
}

/** The attributes of an element `mountDom` wrote, in React's prop form. */
function writtenProps(attrs: ReadonlyMap<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of attrs) out[camel(name)] = name === "style" ? styleObject(value) : name.startsWith("data-") ? value : numberOf(value);
  // `data-ox-opacity` is a number as React wrote it.
  if (typeof out["data-ox-opacity"] === "string") out["data-ox-opacity"] = Number(out["data-ox-opacity"]);
  return out;
}

const remove = (list: DomNode[], child: DomNode): void => {
  const i = list.indexOf(child);
  if (i >= 0) list.splice(i, 1);
};
/** `child` out of its current parent (an element or the root container). */
const detach = (child: DomNode): void => {
  if (child.parentElement !== null) remove(child.parentElement.nodes, child);
  child.parentElement = null;
};

function element(doc: TestDocument, localName: string, namespaceURI: string, props: Record<string, unknown> | null): DomNode {
  let reactProps = props ?? {};
  const node: DomNode = {
    localName, namespaceURI, nodes: [], parentElement: null, hidden: false, attrs: new Map(), written: props === null, ownerDocument: doc,
    get props() {
      return node.written && localName !== "#text" ? writtenProps(node.attrs) : reactProps;
    },
    set props(p: Record<string, unknown>) {
      reactProps = p;
    },
    get children() {
      return node.nodes.filter((n) => n.localName !== "#text");
    },
    get childNodes() {
      return node.nodes;
    },
    get parentNode() {
      return node.parentElement;
    },
    get firstChild() {
      return node.nodes[0] ?? null;
    },
    get lastChild() {
      return node.nodes.at(-1) ?? null;
    },
    nodeType: localName === "#text" ? 3 : 1,
    get textContent() {
      return localName === "#text" ? String(node.props.text) : null;
    },
    getAttribute: (name) => node.attrs.get(name) ?? (node.written ? null : attribute(node, name)),
    getAttributeNames: () => [...node.attrs.keys()],
    setAttribute: (name, value) => {
      node.attrs.set(name, value);
    },
    setAttributeNS: (_ns, name, value) => {
      node.attrs.set(name, value);
    },
    removeAttribute: (name) => {
      node.attrs.delete(name);
    },
    appendChild: (child) => node.insertBefore(child, null),
    insertBefore: (child, before) => {
      if (child === before) return child;
      detach(child);
      const at = before === null ? node.nodes.length : node.nodes.indexOf(before);
      if (at < 0) throw new Error("insertBefore: the reference node is not a child");
      node.nodes.splice(at, 0, child);
      child.parentElement = node;
      doc.log.push("insert");
      return child;
    },
    removeChild: (child) => {
      if (child.parentElement !== node) throw new Error("removeChild: not a child");
      detach(child);
      doc.log.push("remove");
      return child;
    },
    replaceChildren: (...children) => {
      for (const c of [...node.nodes]) detach(c);
      for (const c of children) node.appendChild(c);
    },
  };
  return node;
}

/** The document of the test host: React's elements and the ones `mountDom` writes. */
export const document: TestDocument = {
  log: [],
  createElementNS: (namespace, name) => {
    document.log.push(`create ${name}`);
    return element(document, name, namespace, null);
  },
  createTextNode: (text) => {
    const t = element(document, "#text", HTML_NS, { text });
    return Object.assign(t, { written: true });
  },
};

/** React sets the attributes whose prop changed: those drop an attribute set on the element itself. */
function update(instance: DomNode, props: Record<string, unknown>): void {
  const old = instance.props;
  (instance as { props: Record<string, unknown> }).props = props;
  for (const name of [...instance.attrs.keys()]) {
    const before = attribute({ props: old, namespaceURI: instance.namespaceURI }, name);
    if (before !== attribute(instance, name)) instance.attrs.delete(name);
  }
}

interface Container {
  readonly nodes: DomNode[];
}

type Ns = typeof SVG_NS | typeof HTML_NS;

/** A React append into an element or a container (the root's, or a portal's element). */
const isElement = (c: Container | DomNode): c is DomNode => "localName" in c;
const append = (parent: Container | DomNode, child: DomNode): void => {
  detach(child);
  remove(parent.nodes, child);
  parent.nodes.push(child);
  child.parentElement = isElement(parent) ? parent : null;
};
const insert = (parent: Container | DomNode, child: DomNode, before: DomNode): void => {
  detach(child);
  remove(parent.nodes, child);
  parent.nodes.splice(parent.nodes.indexOf(before), 0, child);
  child.parentElement = isElement(parent) ? parent : null;
};
const removeFrom = (parent: Container | DomNode, child: DomNode): void => {
  remove(parent.nodes, child);
  child.parentElement = null;
};

let priority: number = NoEventPriority;

const reconciler = Reconciler<
  string, Record<string, unknown>, Container | DomNode, DomNode, DomNode, never, never, never, never, DomNode, Ns, never,
  ReturnType<typeof setTimeout>, -1, null, null, null, never, never, never
>({
  rendererPackageName: "oxtrope-2d-test-dom",
  rendererVersion: "0.0.0",
  extraDevToolsConfig: null,
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  isPrimaryRenderer: true,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  noTimeout: -1,
  createInstance: (type, props, _root, ns) => element(document, type, type === "svg" ? SVG_NS : ns, strip(props)),
  createTextInstance: (text) => element(document, "#text", HTML_NS, { text }),
  appendInitialChild: (parent, child) => { append(parent, child); },
  appendChild: (parent, child) => { append(parent, child); },
  appendChildToContainer: (container, child) => { append(container, child); },
  insertBefore: (parent, child, before) => { insert(parent, child, before); },
  insertInContainerBefore: (container, child, before) => { insert(container, child, before); },
  removeChild: (parent, child) => { removeFrom(parent, child); },
  removeChildFromContainer: (container, child) => { removeFrom(container, child); },
  clearContainer: (container) => {
    for (const c of [...container.nodes]) removeFrom(container, c);
  },
  commitUpdate: (instance, _type, _old, props) => { update(instance, strip(props)); },
  commitTextUpdate: (instance, _old, text) => {
    (instance as { props: Record<string, unknown> }).props = { text };
  },
  finalizeInitialChildren: () => false,
  shouldSetTextContent: () => false,
  getRootHostContext: () => HTML_NS,
  getChildHostContext: (parent, type) => (type === "foreignObject" ? HTML_NS : type === "svg" ? SVG_NS : parent),
  getPublicInstance: (instance) => instance,
  prepareForCommit: () => null,
  resetAfterCommit: () => undefined,
  preparePortalMount: () => undefined,
  hideInstance: (instance) => { instance.hidden = true; },
  unhideInstance: (instance) => { instance.hidden = false; },
  hideTextInstance: (instance) => { instance.hidden = true; },
  unhideTextInstance: (instance) => { instance.hidden = false; },
  resetTextContent: () => undefined,
  detachDeletedInstance: () => undefined,
  getInstanceFromNode: () => null,
  beforeActiveInstanceBlur: () => undefined,
  afterActiveInstanceBlur: () => undefined,
  prepareScopeUpdate: () => undefined,
  getInstanceFromScope: () => null,
  setCurrentUpdatePriority: (p) => void (priority = p),
  getCurrentUpdatePriority: () => priority,
  resolveUpdatePriority: () => (priority === NoEventPriority ? DefaultEventPriority : priority),
  resolveEventType: () => null,
  resolveEventTimeStamp: () => -1.1,
  shouldAttemptEagerTransition: () => false,
  trackSchedulerEvent: () => undefined,
  requestPostPaintCallback: () => undefined,
  maySuspendCommit: () => false,
  maySuspendCommitOnUpdate: () => false,
  maySuspendCommitInSyncRender: () => false,
  preloadInstance: () => true,
  startSuspendingCommit: () => null,
  suspendInstance: () => undefined,
  suspendOnActiveViewTransition: () => undefined,
  waitForCommitToBeReady: () => null,
  getSuspendedCommitReason: () => null,
  NotPendingTransition: null,
  HostTransitionContext: createContext(null) as unknown as Reconciler.ReactContext<null>,
  resetFormInstance: () => undefined,
  bindToConsole: (method, args, badge) => {
    const log = (console as unknown as Record<string, typeof console.log | undefined>)[method] ?? console.error;
    return log.bind(console, `[${badge}]`, ...(args as unknown[]));
  },
});

/**
 * Commits `element` synchronously into a root that stays mounted: its nodes and the errors no boundary caught, also
 * those of later commits (a Suspense reveal, a commit inside the backend's own root); `update` commits the next frame.
 */
export function mount(element: ReactNode): { readonly nodes: DomNode[]; readonly errors: unknown[]; readonly update: (next: ReactNode) => void } {
  const container: Container = { nodes: [] };
  const errors: unknown[] = [];
  const ignore = (): void => undefined;
  const root: unknown = reconciler.createContainer(
    container, ConcurrentRoot, null, false, null, "", (e: unknown) => errors.push(e), ignore, ignore, () => undefined, null,
  );
  const update = (next: ReactNode): void => {
    reconciler.updateContainerSync(next, root, null, null);
    reconciler.flushSyncWork();
  };
  update(element);
  return { nodes: container.nodes, errors, update };
}

/** Commits `element` synchronously and returns the root nodes; an error no boundary caught is thrown. */
export function render(element: ReactNode): DomNode[] {
  return renderFrames([element]);
}

/**
 * Commits each of `frames` in turn into one root (an update, as a host's next frame) and returns the root nodes after
 * the last; an error no boundary caught is thrown.
 */
export function renderFrames(frames: readonly ReactNode[]): DomNode[] {
  const container: Container = { nodes: [] };
  const errors: unknown[] = [];
  const ignore = (): void => undefined;
  const root: unknown = reconciler.createContainer(
    container, ConcurrentRoot, null, false, null, "", (e: unknown) => errors.push(e), ignore, ignore, () => undefined, null,
  );
  for (const element of frames) {
    reconciler.updateContainerSync(element, root, null, null);
    reconciler.flushSyncWork();
    if (errors.length > 0) break;
  }
  if (errors.length > 0) {
    reconciler.updateContainerSync(null, root, null, null);
    reconciler.flushSyncWork();
    throw errors[0];
  }
  return container.nodes;
}

/** Every element under `nodes` in document order. */
export function all(nodes: readonly DomNode[]): DomNode[] {
  return nodes.flatMap((n) => (n.localName === "#text" ? [] : [n, ...all(n.nodes)]));
}

/** The elements of `nodes` (deep) with this `data-ox` primitive name or this local name. */
export const find = (nodes: readonly DomNode[], name: string): DomNode[] =>
  all(nodes).filter((n) => n.props["data-ox"] === name || (n.props["data-ox"] === undefined && n.localName === name));

/** Whether `n` shows: neither it nor an ancestor is hidden by a Suspense boundary. */
export function shown(n: DomNode): boolean {
  for (let e: DomNode | null = n; e !== null; e = e.parentElement) if (e.hidden) return false;
  return true;
}

/** The text of a node's text children. */
export const textOf = (n: DomNode): string => n.nodes.map((c) => (c.localName === "#text" ? String(c.props.text) : textOf(c))).join("");
