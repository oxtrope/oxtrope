// The heavy 2D probe as an engine test scene: the compositions of ./probe.ts through the runtime's `register`,
// without React. The 1920 × 1080 ones, with `n` as a prop, are timed by `./measure.sh`; the small ones are its engine goldens
// (packages/cli/test/goldens.ts), many layers over many kernel tiles.
import { register, type SceneContext } from "@oxtrope/runtime";
import { probeTree, type ProbeProps } from "./probe.ts";

const scene = (ctx: SceneContext<ProbeProps>) => probeTree(ctx.props, ctx.frame, ctx.video.width, ctx.video.height);

const HD = { width: 1920, height: 1080, fps: 30, durationInFrames: 60 } as const;
const SMALL = { width: 240, height: 136, fps: 30, durationInFrames: 2 } as const;

register([
  { id: "Rects", scene, ...HD, defaultProps: { kind: "rects", n: 5000 } },
  { id: "RotatedRects", scene, ...HD, defaultProps: { kind: "rotated", n: 5000 } },
  { id: "Texts", scene, ...HD, defaultProps: { kind: "texts", n: 1000 } },
  { id: "Mixed", scene, ...HD, defaultProps: { kind: "mixed", n: 3000 } },
  { id: "MovingTexts", scene, ...HD, defaultProps: { kind: "movingTexts", n: 1000 } },
  { id: "StillLayers", scene, ...HD, defaultProps: { kind: "stillLayers", n: 250 } },
  { id: "StillPhoto", scene, ...HD, defaultProps: { kind: "stillPhoto", n: 1 } },
  { id: "LargeSvg", scene, ...HD, defaultProps: { kind: "largeSvg", n: 2000 } },
  { id: "RectsSmall", scene, ...SMALL, defaultProps: { kind: "rects", n: 600 } },
  { id: "RotatedSmall", scene, ...SMALL, defaultProps: { kind: "rotated", n: 400 } },
  { id: "MixedSmall", scene, ...SMALL, defaultProps: { kind: "mixed", n: 450 } },
]);
