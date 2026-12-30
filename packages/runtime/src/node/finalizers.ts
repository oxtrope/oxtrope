// The one runtime-wide `FinalizationRegistry` (images decoded from bytes; canvas handles): every handle type registers
// here with its own release, instead of a registry per type.
import { log_line } from "./log.ts";

/** A release runs after its object was collected, maybe after the session ended: it must not throw. */
const registry = new FinalizationRegistry<() => void>((release) => {
  try {
    release();
  } catch (err) {
    // `forget_image`/`release_canvas` never throw; a rethrow here would be an uncaught exception at a random point of
    // the render, long after the object it was about. Reported (an engine warning), never rethrown.
    log_line("Info", `oxtrope: release failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

/**
 * Calls `release` once after `target` is collected. `release` must not reach `target` (it would keep it alive):
 * it closes over the native id and the session only.
 */
export function releaseWhenCollected(target: object, release: () => void): void {
  registry.register(target, release);
}
