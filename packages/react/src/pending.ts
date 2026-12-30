// Whether React still has state updates for a root that no commit did yet. React has no public way to ask, so this reads
// one bit set of its root, `pendingLanes`. Checked against react-reconciler 0.33.0 (./host-root.ts, an exact dependency)
// and the copy bundled in @react-three/fiber 9.8.2 (./stage.ts, through its exported `_roots`; the peer range is ~9.8.2):
// the field, and the values of its bits. A root without it is an error: taken for "no work", it would draw frames too
// early without a word. Bits that moved fail ../test/pending.test.ts.
import { usageError } from "@oxtrope/runtime/frontend";

/**
 * The lanes of ordinary state updates: sync (2), continuous (8) and default (32), each with its hydration lane (1, 4, 16).
 * The higher ones do not count: transitions, deferred values and retries of what suspended. They can wait for a promise as
 * long as it takes, and whether they do cannot be told after a commit of the root, which marks them all as ready to try.
 */
const UPDATE_LANES = 63;

/** `root`: the reconciler's root object; `of`: the package it is from, for the error. */
export function hasPendingWork(root: unknown, of: string): boolean {
  const { pendingLanes } = (root ?? {}) as { pendingLanes?: unknown };
  if (typeof pendingLanes !== "number")
    throw usageError(
      `${of}: its React root has no pendingLanes, from which @oxtrope/react tells that a frame is settled; it is ` +
        "checked with react-reconciler 0.33.0 and @react-three/fiber 9.8.2: install these versions",
    );
  return (pendingLanes & UPDATE_LANES) !== 0;
}
