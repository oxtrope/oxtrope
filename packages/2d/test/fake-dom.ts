// A React-free DOM-shaped document for `mountDom`: elements with a namespace, their attributes (with the namespace of
// `setAttributeNS`, in the order first set, as the DOM keeps them), child nodes and texts; `appendChild`,
// `insertBefore`, `removeChild` and `replaceChildren` move a node out of its old parent, as the DOM does. Every write
// goes to the document's `log` (an element or text created, an attribute set or removed, a node inserted or removed),
// so a test can see what a frame wrote.
export interface FakeNode {
  readonly localName: string;
  readonly namespaceURI: string | null;
  readonly attrs: Map<string, string>;
  readonly ns: Map<string, string>;
  readonly childNodes: FakeNode[];
  /** A text: its characters. */
  readonly text?: string;
  parent: FakeNode | null;
  readonly parentNode: FakeNode | null;
  readonly firstChild: FakeNode | null;
  readonly lastChild: FakeNode | null;
  getAttribute(name: string): string | null;
  getAttributeNames(): string[];
  setAttribute(name: string, value: string): void;
  setAttributeNS(namespace: string | null, name: string, value: string): void;
  removeAttribute(name: string): void;
  appendChild(child: FakeNode): FakeNode;
  insertBefore(child: FakeNode, before: FakeNode | null): FakeNode;
  removeChild(child: FakeNode): FakeNode;
  replaceChildren(...nodes: FakeNode[]): void;
  readonly ownerDocument: FakeDocument;
}

export interface FakeDocument {
  createElementNS(namespace: string, name: string): FakeNode;
  createTextNode(text: string): FakeNode;
  /** The writes in order: `create <name>`, `text`, `set <name>`, `remove-attr <name>`, `insert`, `remove`. */
  readonly log: string[];
}

function detach(child: FakeNode): void {
  const p = child.parent;
  if (p === null) return;
  const i = p.childNodes.indexOf(child);
  if (i >= 0) p.childNodes.splice(i, 1);
  child.parent = null;
}

function node(doc: FakeDocument, localName: string, namespaceURI: string | null, text?: string): FakeNode {
  const insert = (child: FakeNode, before: FakeNode | null): FakeNode => {
    if (child === before) return child;
    detach(child);
    const i = before === null ? -1 : n.childNodes.indexOf(before);
    if (before !== null && i < 0) throw new Error("insertBefore: the reference node is not a child");
    child.parent = n;
    if (i < 0) n.childNodes.push(child);
    else n.childNodes.splice(i, 0, child);
    doc.log.push("insert");
    return child;
  };
  const n: FakeNode = {
    localName, namespaceURI, attrs: new Map(), ns: new Map(), childNodes: [], parent: null, ownerDocument: doc,
    ...(text === undefined ? {} : { text }),
    get parentNode() {
      return n.parent;
    },
    get firstChild() {
      return n.childNodes[0] ?? null;
    },
    get lastChild() {
      return n.childNodes.at(-1) ?? null;
    },
    getAttribute: (name) => n.attrs.get(name) ?? null,
    getAttributeNames: () => [...n.attrs.keys()],
    setAttribute: (name, value) => {
      doc.log.push(`set ${name}`);
      n.attrs.set(name, value);
    },
    setAttributeNS: (namespace, name, value) => {
      doc.log.push(`set ${name}`);
      n.attrs.set(name, value);
      if (namespace !== null) n.ns.set(name, namespace);
    },
    removeAttribute: (name) => {
      doc.log.push(`remove-attr ${name}`);
      n.attrs.delete(name);
      n.ns.delete(name);
    },
    appendChild: (child) => insert(child, null),
    insertBefore: insert,
    removeChild: (child) => {
      if (child.parent !== n) throw new Error("removeChild: not a child");
      detach(child);
      doc.log.push("remove");
      return child;
    },
    replaceChildren: (...nodes) => {
      for (const c of [...n.childNodes]) detach(c);
      for (const c of nodes) insert(c, null);
    },
  };
  return n;
}

export function fakeDocument(): FakeDocument {
  const doc: FakeDocument = {
    log: [],
    createElementNS: (namespace, name) => {
      doc.log.push(`create ${name}`);
      return node(doc, name, namespace);
    },
    createTextNode: (text) => {
      doc.log.push("text");
      return node(doc, "#text", null, text);
    },
  };
  return doc;
}

/** A container element of a new document. */
export const container = (): FakeNode => fakeDocument().createElementNS("http://www.w3.org/1999/xhtml", "div");

/** Every element under `n` (itself included) in document order. */
export function all(n: FakeNode): FakeNode[] {
  return n.localName === "#text" ? [] : [n, ...n.childNodes.flatMap(all)];
}

/** The elements under `n` with `data-ox` = `primitive`. */
export const find = (n: FakeNode, primitive: string): FakeNode[] => all(n).filter((e) => e.getAttribute("data-ox") === primitive);

/** The element children (texts left out). */
export const elements = (n: FakeNode): FakeNode[] => n.childNodes.filter((c) => c.localName !== "#text");

/** The characters of the texts under `n`. */
export const textOf = (n: FakeNode): string => n.childNodes.map((c) => c.text ?? textOf(c)).join("");

/** An element as written: tag, namespace, attributes in order with their namespaces, children (texts as strings). */
export type Written = { readonly tag: string; readonly ns: string | null; readonly attrs: [string, string, string | null][]; readonly children: Written[] } | string;
export const written = (n: FakeNode): Written =>
  n.text ?? { tag: n.localName, ns: n.namespaceURI, attrs: [...n.attrs].map(([k, v]) => [k, v, n.ns.get(k) ?? null]), children: n.childNodes.map(written) };

/** The inline style of an element as a map. */
export function styleOf(n: FakeNode): Map<string, string> {
  const out = new Map<string, string>();
  for (const decl of (n.getAttribute("style") ?? "").split(";")) {
    const i = decl.indexOf(":");
    if (i > 0) out.set(decl.slice(0, i).trim(), decl.slice(i + 1).trim());
  }
  return out;
}
