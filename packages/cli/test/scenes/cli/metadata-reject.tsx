// A fourth entry of the CLI test scene: `compositions` over a spec whose `metadata(defaultProps)` Promise rejects: exit
// code 1 with the rejection's message.
import { register } from "#engine";

register([
  {
    id: "Rejects", component: () => null, width: 16, height: 16, fps: 30, durationInFrames: 1,
    metadata: () => Promise.reject(new Error("metadata: no such film")),
  },
]);
