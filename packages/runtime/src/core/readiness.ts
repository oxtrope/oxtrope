// The readiness registry: mounted `<Ready>` fallbacks and pending runtime promises with their loader keys. Without
// React, so the driver can hold it before the loader hooks are registered. One registry per process (one render = one
// process).

let fallbacks = 0;
/** Pending runtime promises: one entry per `track` call (a key may be pending more than once). */
const pending = new Set<{ readonly key: string; readonly promise: Promise<unknown> }>();
/** What the frame asked for by name so far, and what became of it (`repeats`). */
let known = new Set<string>();
let progress = 0;
let asked = 0;
let repeatsPending = 0;
let repeated = "";
/** Grows every time a fallback resolves: the readiness limit measures from the last one. */
let resolved = 0;
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const listener of [...listeners]) listener();
};

/**
 * Host only: registers a runtime promise under a loader key (an `asset://` path, a store key). The frame is
 * not ready while it is pending, and the readiness limit lists its key. Returns `promise` itself. `named`: the key
 * names one thing (a file), so a second promise under it asks for the same again (`repeats`); `false` for a kind of work.
 */
export function track<T>(key: string, promise: Promise<T>, named = true): Promise<T> {
  const entry = { key, promise: promise as Promise<unknown> };
  pending.add(entry);
  const first = named && !known.has(key);
  if (first) {
    known.add(key);
    progress++;
  } else if (named) {
    asked++;
    repeatsPending++;
    repeated = key;
  }
  const settle = (): void => {
    pending.delete(entry);
    if (first) progress++;
    else if (named) repeatsPending--;
    notify();
  };
  promise.then(settle, settle);
  return promise;
}

/** What a frame asked for again (`repeats`). */
export interface Repeats {
  /** Grows with every key new to the frame, and when the first promise of a key settles. */
  readonly progress: number;
  /** The pending promises under a key the frame had already. */
  readonly pending: number;
  /** Grows with every promise under a key the frame had already; `key`: the last such key. */
  readonly asked: number;
  readonly key: string;
}

/** The frame loop asks this after each pass, to end a frame that only asks for the same again. */
export const repeats = (): Repeats => ({ progress, pending: repeatsPending, asked, key: repeated });

/** The frame loop, at the start of a frame: every key is new again. */
export function forgetKeys(): void {
  known = new Set();
}

/** `<Ready>`: a fallback was mounted. */
export function fallbackMounted(): void {
  fallbacks++;
  notify();
}

/** `<Ready>`: a fallback was unmounted (its content resolved, or the tree went away). */
export function fallbackResolved(): void {
  fallbacks--;
  resolved++;
  notify();
}

export interface ReadinessState {
  /** Mounted `<Ready>` fallbacks. */
  readonly fallbacks: number;
  /** Keys of the pending runtime promises, in registration order. */
  readonly keys: readonly string[];
  /** How many fallbacks have resolved so far. */
  readonly resolved: number;
}

export function readiness(): ReadinessState {
  return { fallbacks, keys: [...pending].map((e) => e.key), resolved };
}

/** The pending runtime promises (the frame loop waits for them); each settles, never rejects. */
export function pendingPromises(): Promise<void>[] {
  return [...pending].map((e) => e.promise.then(() => undefined, () => undefined));
}

/** The frame is ready: no mounted fallbacks and no pending runtime promises. */
export const isReady = (): boolean => fallbacks === 0 && pending.size === 0;

/**
 * Calls `listener` on every change (a fallback mounted or resolved, a runtime promise settled) until the
 * returned function removes it.
 */
export function onChange(listener: () => void): () => void {
  const entry = (): void => {
    listener();
  };
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}
