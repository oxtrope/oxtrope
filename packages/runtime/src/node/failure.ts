// A session failure as the driver and the frame loop see it: one reaction per session, so a rejection before the first
// wait is not an `unhandledRejection`. Imports nothing, so the driver can hold it before the loader hooks are
// registered.

/** `session.failed()` seen through one reaction: `error` is set once the session failed. */
export interface Failure {
  error: { readonly reason: unknown } | null;
  /** Wakes a pending wait. */
  wake: (() => void) | null;
}

export function watchFailure(failed: Promise<never>): Failure {
  const failure: Failure = { error: null, wake: null };
  failed.then(undefined, (reason: unknown) => {
    failure.error = { reason };
    failure.wake?.();
  });
  return failure;
}

export function throwIfFailed(failure: Failure): void {
  if (failure.error !== null) throw failure.error.reason;
}
