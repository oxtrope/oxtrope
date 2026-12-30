// A sixth entry of the CLI test scene: large allocations freed in the child (its `MallocLargeCache`). At its
// `metadata()` the scene holds 32 buffers of 16 MiB, drops them and collects; `run` emits its resident size before,
// while held and after, and the variable as the child sees it.
import { emit, register } from "#engine";

const MiB = 2 ** 20;
const rss = (): number => Math.round(process.memoryUsage.rss() / MiB);
const gc = (globalThis as { gc?: () => void }).gc;
/** The resident size while 32 buffers of 16 MiB are held; they are dropped on return. */
const hold = (): number => {
  const held: Uint8Array[] = [];
  for (let i = 0; i < 32; i++) held.push(new Uint8Array(16 * MiB).fill(1));
  const size = rss();
  return held.length === 32 ? size : 0;
};

register([
  {
    id: "FreeLarge", component: () => null, width: 16, height: 16, fps: 30, durationInFrames: 1,
    metadata: async () => {
      const before = rss();
      const holding = hold();
      // V8 frees a collected buffer's backing store after the collection (its sweeper): collect and wait until the
      // resident size falls by 448 MiB, at most 2 s
      for (const end = Date.now() + 2000; Date.now() < end && holding - rss() < 448; ) {
        gc?.();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      emit("FREED", { before, holding, after: rss(), variable: process.env.MallocLargeCache ?? null, gc: typeof gc });
      return {};
    },
  },
]);
