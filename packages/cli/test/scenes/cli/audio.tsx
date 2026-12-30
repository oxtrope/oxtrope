// A second entry of the CLI test scene: a spec with declared sound tracks, which `compositions` lists and `run` runs
// without reading them (only an MP4 render mixes them).
import { register, staticFile } from "#engine";

register([
  {
    id: "Voiced", component: () => null, width: 16, height: 16, fps: 30, durationInFrames: 2,
    audio: () => [{ src: staticFile("voice.wav"), at: 1, volume: 0.5 }],
  },
]);
