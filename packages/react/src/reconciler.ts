// The host reconciler: a light `react-reconciler` host, without `react-dom` and `jsdom`, that commits a React tree as
// plain host nodes (`HostNode`, which `hostToModel` turns into the 2D model). One host config serves both React
// frontends: the one under the runtime's frame loop (the primary renderer of its outer tree, ./host-root.ts) and
// `DomBackend` (a secondary renderer nested inside react-dom, ./browser/dom.ts). Commits are synchronous
// (`updateContainerSync` + `flushSyncWork`).
import { createContext, type ReactNode, type ReactPortal } from "react";
import Reconciler from "react-reconciler";
import { ConcurrentRoot, DefaultEventPriority, NoEventPriority } from "react-reconciler/constants.js";
import { checkSvgDepth } from "@oxtrope/2d";
import { TEXT_NODE, type HostNode } from "./host.ts";
import { HOST } from "./primitives.ts";

/** A committed host element or text (`#text`, its `props.text`), mutated by the reconciler. */
export interface HostInstance extends HostNode {
  props: Record<string, unknown>;
  readonly children: HostInstance[];
  hidden: boolean;
}

interface Container {
  readonly children: HostInstance[];
  /** After each commit of this root (the reconciler's `resetAfterCommit`). */
  readonly onCommit: (() => void) | undefined;
}

const strip = (props: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const key in props) if (key !== "children") out[key] = props[key];
  return out;
};
const node = (type: string, props: Record<string, unknown>): HostInstance => ({ type, props, children: [], hidden: false });
const remove = (list: HostInstance[], child: HostInstance): void => {
  const i = list.indexOf(child);
  if (i >= 0) list.splice(i, 1);
};
const insert = (list: HostInstance[], child: HostInstance, before: HostInstance): void => {
  remove(list, child);
  list.splice(list.indexOf(before), 0, child);
};

const HOST_CONTEXT = { depth: 0 };
/** The host contexts inside an `Svg` by the depth of the elements in them (1: the `Svg`'s children), made once each. */
const SVG_CONTEXTS: { readonly depth: number }[] = [];

/**
 * The host context of the children of `type` in `parent`. It counts the levels of an `Svg` while React renders, which
 * does not recurse: past the limit (code 1) React's commit and the conversion to the model would run out of stack.
 */
function childContext(parent: object, type: string): object {
  const { depth } = parent as { readonly depth: number };
  if (depth === 0 && type !== HOST.Svg) return parent;
  if (depth > 0) checkSvgDepth(depth, `<${type}>`);
  return (SVG_CONTEXTS[depth] ??= { depth: depth + 1 });
}

const setHidden = (instance: HostInstance, hidden: boolean): void => {
  if (instance.hidden !== hidden) mutate();
  instance.hidden = hidden;
};

/**
 * The host tree's mutations so far, over every root: a node added, moved or removed, a change of props or text, a node
 * hidden or shown (the frontend reads it to tell whether a frame is settled). A commit that hands a node equal props
 * (React commits an update for new prop objects) is none: props compare as plain data.
 */
let mutations = 0;
export const hostMutations = (): number => mutations;
const mutate = (): void => {
  mutations++;
};

const isPlain = (v: object): boolean => {
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
/** Equal as data: arrays and plain objects by their entries, anything else by identity (`Object.is`). */
function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => sameData(v, b[i]));
  if (Array.isArray(b) || !isPlain(a) || !isPlain(b)) return false;
  const ka = Object.keys(a);
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(rb, k) && sameData(ra[k], rb[k]));
}

function hostReconciler(primary: boolean) {
  let priority: number = NoEventPriority;
  return Reconciler<
    string, // type
    Record<string, unknown>, // props
    Container,
    HostInstance, // instance
    HostInstance, // text instance
    never, // activity instance
    never, // suspense instance
    never, // hydratable instance
    never, // form instance
    HostInstance, // public instance
    object, // host context
    never, // child set
    ReturnType<typeof setTimeout>, // timeout handle
    -1, // no timeout
    null, // transition status
    null, // suspended state
    null, // inspection config
    never, // form state marker
    never, // hoistable root
    never // resource
  >({
    rendererPackageName: "@oxtrope/react",
    rendererVersion: "0.1.0",
    extraDevToolsConfig: null,
    supportsMutation: true,
    supportsPersistence: false,
    supportsHydration: false,
    // Nested inside react-dom (`DomBackend`), contexts take React's second value slot.
    isPrimaryRenderer: primary,
    supportsMicrotasks: true,
    // The global looked up at each call, as R3F's reconciler does: the frontend (./frontend.ts) watches it.
    scheduleMicrotask: (task: () => void) => {
      queueMicrotask(task);
    },
    // react-reconciler 0.33 calls it only to throttle a Suspense reveal: a retry's commit waits until 300 ms after the
    // last fallback shown, a screen's pacing. A frame has no viewer and waits for every reveal, so the commit runs in
    // the next task instead.
    scheduleTimeout: (commit: () => void) => setTimeout(commit, 0),
    cancelTimeout: clearTimeout,
    noTimeout: -1,
    createInstance: (type, props) => node(type, strip(props)),
    createTextInstance: (text) => node(TEXT_NODE, { text }),
    appendInitialChild: (parent, child) => void parent.children.push(child),
    appendChild: (parent, child) => {
      mutate();
      remove(parent.children, child);
      parent.children.push(child);
    },
    appendChildToContainer: (container, child) => {
      mutate();
      remove(container.children, child);
      container.children.push(child);
    },
    insertBefore: (parent, child, before) => {
      mutate();
      insert(parent.children, child, before);
    },
    insertInContainerBefore: (container, child, before) => {
      mutate();
      insert(container.children, child, before);
    },
    removeChild: (parent, child) => {
      mutate();
      remove(parent.children, child);
    },
    removeChildFromContainer: (container, child) => {
      mutate();
      remove(container.children, child);
    },
    clearContainer: (container) => {
      if (container.children.length > 0) mutate();
      container.children.splice(0);
    },
    commitUpdate: (instance, _type, _old, props) => {
      const next = strip(props);
      if (!sameData(instance.props, next)) mutate();
      instance.props = next;
    },
    commitTextUpdate: (instance, old, text) => {
      if (old !== text) mutate();
      instance.props = { text };
    },
    finalizeInitialChildren: () => false,
    shouldSetTextContent: () => false,
    getRootHostContext: () => HOST_CONTEXT,
    getChildHostContext: childContext,
    getPublicInstance: (instance) => instance,
    prepareForCommit: () => null,
    resetAfterCommit: (container) => { container.onCommit?.(); },
    preparePortalMount: () => undefined,
    hideInstance: (instance) => { setHidden(instance, true); },
    unhideInstance: (instance) => { setHidden(instance, false); },
    hideTextInstance: (instance) => { setHidden(instance, true); },
    unhideTextInstance: (instance) => { setHidden(instance, false); },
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
    // Scene `console.*` output goes to stderr: Node's console does.
    bindToConsole: (method, args, badge) => {
      const log = (console as unknown as Record<string, typeof console.log | undefined>)[method] ?? console.error;
      return log.bind(console, `[${badge}]`, ...(args as unknown[]));
    },
  });
}

type HostReconciler = ReturnType<typeof hostReconciler>;
const reconcilers = new Map<boolean, HostReconciler>();
const reconcilerOf = (primary: boolean): HostReconciler => {
  let r = reconcilers.get(primary);
  if (r === undefined) {
    r = hostReconciler(primary);
    reconcilers.set(primary, r);
  }
  return r;
};

export interface HostRootOptions {
  /** The renderer of the outermost tree (the runtime's driver); `false` = nested inside another renderer (react-dom). */
  readonly primary: boolean;
  /**
   * An exception no error boundary of the tree caught (the driver: exit code 1); errors a scene's own boundary caught
   * are the scene's.
   */
  readonly onError: (err: unknown) => void;
  /** After each commit of the root, its own (a Suspense reveal, a component's state) included, before its layout effects. */
  readonly onCommit?: () => void;
}

export interface HostRoot {
  /** Runs the passive effects a commit of React's own left (`render` would run them first); `false`: none were left. */
  flush(): boolean;
  /** The reconciler's root object (./pending.ts reads it). */
  readonly root: unknown;
  /** Commits `element` as the whole tree, synchronously. */
  render(element: ReactNode): void;
  /** The committed tree. */
  readonly nodes: readonly HostInstance[];
  /** Unmounts the tree, synchronously. */
  unmount(): void;
}

/** A host root over plain host nodes. */
export function createHostRoot(options: HostRootOptions): HostRoot {
  const reconciler = reconcilerOf(options.primary);
  const container: Container = { children: [], onCommit: options.onCommit };
  const ignore = (): void => undefined;
  const root: unknown = reconciler.createContainer(
    container, ConcurrentRoot, null, false, null, "", options.onError, ignore, ignore, () => undefined, null,
  );
  const commit = (element: ReactNode): void => {
    reconciler.updateContainerSync(element, root, null, null);
    reconciler.flushSyncWork();
  };
  return {
    root,
    flush: () => reconciler.flushPassiveEffects(),
    render: commit,
    nodes: container.children,
    unmount: () => { commit(null); },
  };
}

/**
 * A portal of `children` into the element `into`, rendered by whichever renderer renders the portal (`DomBackend`
 * puts it in react-dom's tree: the slots of `Video` and `Stage`).
 */
export function portal(children: ReactNode, into: object, key: string): ReactPortal {
  return reconcilerOf(false).createPortal(children, into, null, key) as unknown as ReactPortal;
}
