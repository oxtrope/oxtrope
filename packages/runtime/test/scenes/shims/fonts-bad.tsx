// Engine test scene: a font that does not load fails the run at the driver's font wait, before frame 0.
// The scene ignores the promise, as a project's font module may.
import { register, registerFont } from "#engine";

export const log: unknown[] = [];

// This file is not a font.
void registerFont("BF Broken", import.meta.url);

const Never = () => {
  log.push({ rendered: true });
  return null;
};

register([{ id: "BadFont", component: Never, width: 320, height: 180, fps: 30, durationInFrames: 1 }]);
