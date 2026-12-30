// A second entry of the driver test scene: `metadata(props)` returning a Promise, awaited under the readiness limit and
// validated as a plain result. `mode` picks what the Promise does; with the default props every spec resolves, so
// `compositions` lists them.
import { register, useFrame, useVideo, type CompositionSpec } from "#engine";
// Host-only: a runtime promise with a loader key, as the loader shims register theirs.
import { track } from "../../../src/core/readiness.ts";

export const log: unknown[] = [];

export interface MetaProps {
  mode: "ok" | "bad" | "reject" | "never";
  frames: number;
}

const Later = () => {
  const frame = useFrame();
  const video = useVideo();
  log.push({ frame, video });
  return null;
};

/** Resolves on a real timer, so the value arrives after the call returned. */
const after = <T,>(ms: number, value: T): Promise<T> =>
  new Promise((resolve) => setTimeout(() => { resolve(value); }, ms));

export const later: CompositionSpec<MetaProps> = {
  id: "Later", component: Later, width: 16, height: 16, fps: 30, durationInFrames: 1,
  defaultProps: { mode: "ok", frames: 3 },
  metadata: ({ mode, frames }: MetaProps) => {
    if (mode === "bad") return after(10, { width: 0 });
    if (mode === "reject") return after(10, null).then(() => { throw new Error("metadata: no such film"); });
    if (mode === "never") {
      // The line a test waits for before it signals the process (a session failure during the wait).
      process.stderr.write("metadata pending\n");
      return track("test:metadata/never", new Promise<never>(() => undefined));
    }
    return after(10, { width: 48, height: 24, durationInFrames: frames });
  },
};

register([later]);
