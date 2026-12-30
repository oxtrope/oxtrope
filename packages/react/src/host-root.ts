// The host root of the frontend under the runtime's frame loop: the host reconciler (./reconciler.ts) as the primary
// renderer, without `react-dom` and `jsdom`, building the `SceneNode` tree of the outer React tree. Commits are
// synchronous (`updateContainerSync` + `flushSyncWork`). The runtime's driver loads the scene's entry, and with it this
// package, after the loader hooks, so the driver's and the scenes' `react` is one.
import type { ReactNode } from "react";
import { hasPendingWork } from "./pending.ts";
import { createHostRoot, type HostInstance } from "./reconciler.ts";
import { STAGE_TYPE, type StageHandle } from "./stages.ts";

/** A host element (`<Shot>`'s `oxtrope-shot`, `<Stage>`'s `oxtrope-stage`, 2D primitives) or a text. */
export type SceneNode = HostInstance;

export interface Host {
  /** Runs the passive effects that a commit between two passes left; `false`: none were left. */
  flush(): boolean;
  /** React has state updates for the tree, or for the own tree of an active `<Stage>`, that no commit did yet (./pending.ts). */
  pending(): boolean;
  /** Commits `element` as the whole tree, synchronously. */
  render(element: ReactNode): void;
  /** The active `<Stage>`s in Z order (tree order, back to front), outside hidden subtrees. */
  stages(): StageHandle[];
  /** The committed tree. */
  readonly nodes: readonly SceneNode[];
  /** Unmounts the tree, synchronously. */
  unmount(): void;
}

function collectStages(nodes: readonly SceneNode[], out: StageHandle[]): StageHandle[] {
  for (const n of nodes) {
    if (n.hidden) continue;
    if (n.type === STAGE_TYPE) out.push(n.props.stage as StageHandle);
    collectStages(n.children, out);
  }
  return out;
}

/**
 * A host root. An exception that no error boundary in the scene catches goes to `onError` (the driver: exit code 1);
 * errors a scene's own boundary caught are the scene's.
 */
export function createHost(onError: (err: unknown) => void): Host {
  const root = createHostRoot({ primary: true, onError });
  return {
    flush: () => root.flush(),
    pending: () => hasPendingWork(root.root, "react-reconciler") || collectStages(root.nodes, []).some((stage) => stage.pending()),
    render: (element) => { root.render(element); },
    stages: () => collectStages(root.nodes, []),
    nodes: root.nodes,
    unmount: () => { root.unmount(); },
  };
}
