// A fifth entry of the CLI test scene: `compositions` over a spec whose `metadata(defaultProps)` Promise settles after
// 2 s: under the default readiness limit it is listed; under `--ready-timeout=0.3` it is a scene error naming the flag.
import { register } from "#engine";

register([
  {
    id: "Slow", component: () => null, width: 16, height: 16, fps: 30, durationInFrames: 1,
    metadata: async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return { durationInFrames: 4 };
    },
  },
]);
