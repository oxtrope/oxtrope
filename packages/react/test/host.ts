// A minimal synchronous react-reconciler host for unit tests of the React bindings. Test-only: the frontend's own
// host is ../src/host-root.ts. It renders the tree into plain nodes and commits synchronously, as the driver does
// (`updateContainerSync` + `flushSyncWork`).
import { createContext, type ReactNode } from "react";
import Reconciler from "react-reconciler";
import { DefaultEventPriority, LegacyRoot, NoEventPriority } from "react-reconciler/constants.js";

export interface TestNode {
  type: string;
  props: Record<string, unknown>;
  children: TestNode[];
}
interface Container {
  children: TestNode[];
}

const strip = (props: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(props).filter(([key]) => key !== "children"));
const remove = (list: TestNode[], node: TestNode): void => {
  const i = list.indexOf(node);
  if (i >= 0) list.splice(i, 1);
};
const insert = (list: TestNode[], node: TestNode, before: TestNode): void => {
  remove(list, node);
  list.splice(list.indexOf(before), 0, node);
};

const HOST_CONTEXT = {};
let priority: number = NoEventPriority;

const reconciler = Reconciler<
  string, // type
  Record<string, unknown>, // props
  Container,
  TestNode, // instance
  TestNode, // text instance
  never, // activity instance
  never, // suspense instance
  never, // hydratable instance
  never, // form instance
  TestNode, // public instance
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
  rendererPackageName: "oxtrope-test-host",
  rendererVersion: "0.0.0",
  extraDevToolsConfig: null,
  supportsMutation: true,
  supportsPersistence: false,
  supportsHydration: false,
  isPrimaryRenderer: false,
  supportsMicrotasks: true,
  scheduleMicrotask: queueMicrotask,
  scheduleTimeout: setTimeout,
  cancelTimeout: clearTimeout,
  noTimeout: -1,
  createInstance: (type, props) => ({ type, props: strip(props), children: [] }),
  createTextInstance: (text) => ({ type: "#text", props: { text }, children: [] }),
  appendInitialChild: (parent, child) => void parent.children.push(child),
  appendChild: (parent, child) => void parent.children.push(child),
  appendChildToContainer: (container, child) => void container.children.push(child),
  insertBefore: (parent, child, before) => { insert(parent.children, child, before); },
  insertInContainerBefore: (container, child, before) => { insert(container.children, child, before); },
  removeChild: (parent, child) => { remove(parent.children, child); },
  removeChildFromContainer: (container, child) => { remove(container.children, child); },
  clearContainer: (container) => void container.children.splice(0),
  commitUpdate: (instance, _type, _old, props) => void (instance.props = strip(props)),
  commitTextUpdate: (instance, _old, text) => void (instance.props = { text }),
  finalizeInitialChildren: () => false,
  shouldSetTextContent: () => false,
  getRootHostContext: () => HOST_CONTEXT,
  getChildHostContext: () => HOST_CONTEXT,
  getPublicInstance: (instance) => instance,
  prepareForCommit: () => null,
  resetAfterCommit: () => undefined,
  preparePortalMount: () => undefined,
  hideInstance: () => undefined,
  unhideInstance: () => undefined,
  hideTextInstance: () => undefined,
  unhideTextInstance: () => undefined,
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
  bindToConsole: (_method, args, badge) => console.log.bind(console, badge, ...(args as unknown[])),
});

/** Renders `element` synchronously into a new root (left mounted) and returns its host nodes; a render error is rethrown. */
/** A root that keeps its tree across renders, so a test sees mounts and unmounts between frames. */
export function createRoot(): { render(element: ReactNode): TestNode[] } {
  const container: Container = { children: [] };
  const errors: unknown[] = [];
  const fail = (e: unknown): void => {
    errors.push(e);
  };
  const root: unknown = reconciler.createContainer(
    container, LegacyRoot, null, false, null, "", fail, fail, fail, () => undefined, null,
  );
  return {
    render(element: ReactNode): TestNode[] {
      reconciler.updateContainerSync(element, root, null, null);
      reconciler.flushSyncWork();
      if (errors.length > 0) throw errors.splice(0)[0];
      return container.children;
    },
  };
}

export function render(element: ReactNode): TestNode[] {
  return createRoot().render(element);
}

/** Host nodes of `type` in tree order (depth first, back to front). */
export function find(nodes: readonly TestNode[], type: string): TestNode[] {
  return nodes.flatMap((n) => [...(n.type === type ? [n] : []), ...find(n.children, type)]);
}
