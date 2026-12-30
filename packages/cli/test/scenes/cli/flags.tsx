// Engine test scene for the flags every host takes: `--dpr` in `run` (`renderEnv().dpr`, `useStageBuffer` and the
// `NullRenderer` pixel ratio), the `--log` levels (an engine warning for a canvas font fallback, the error line and
// scene `console.*`), and `--width`/`--height` in `run` (the dimension override: `useVideo()` and the dry run's layout).
import { useLayoutEffect } from "react";
import { useThree } from "@react-three/fiber";
import { Group, Stage, Svg, emit, register, renderEnv, staticFile, useFrame, useStageBuffer, useVideo } from "#engine";

/** What the stage sees: the environment's `dpr`, the drawing buffer and the renderer's pixel ratio. */
const Probe = () => {
  const frame = useFrame();
  const buffer = useStageBuffer();
  const gl = useThree((s) => s.gl);
  useLayoutEffect(() => {
    emit("DPR", { frame, dpr: renderEnv().dpr, buffer, pixelRatio: gl.getPixelRatio() });
  }, [frame]);
  return null;
};

const Dpr = () => (
  <Stage width={16} height={9}>
    <Probe />
  </Stage>
);

interface Ctx {
  font: string;
  fillText(text: string, x: number, y: number): void;
}
const newCanvas = (): { getContext(kind: "2d"): Ctx } =>
  (globalThis as unknown as { document: { createElement(tag: "canvas"): { getContext(kind: "2d"): Ctx } } }).document.createElement("canvas");

/**
 * A canvas text in a family that is neither registered nor installed: an engine warning, written once per
 * composition; then scene `console.*` output; `fail` then throws (a scene error, code 1).
 */
const FontWarn = ({ fail }: { fail: boolean }) => {
  const frame = useFrame();
  const ctx = newCanvas().getContext("2d");
  ctx.font = '12px "BF No Such Family"';
  ctx.fillText("A", 0, 10);
  console.log(`scene console.log at frame ${String(frame)}`);
  console.error("scene console.error");
  if (fail) throw new Error("font scene failed");
  return null;
};

/**
 * The size the scene sees (`SIZE`), and an `Svg` with an image file that does not exist in the 10 px right of x = 64:
 * off the 64 px wide frame the layer is culled, so the dry run never reads the file; in a wider frame it is code 1.
 */
const Size = () => {
  const { width, height } = useVideo();
  useLayoutEffect(() => {
    emit("SIZE", { width, height });
  }, [width, height]);
  return (
    <Group x={64} w={10} h={10}>
      <Svg viewBox="0 0 10 10"><image href={staticFile("no-such-image.png")} width="10" height="10" /></Svg>
    </Group>
  );
};

register([
  { id: "Size", component: Size, width: 64, height: 36, fps: 30, durationInFrames: 1 },
  { id: "Dpr", component: Dpr, width: 16, height: 9, fps: 30, durationInFrames: 1 },
  { id: "FontWarn", component: FontWarn, width: 16, height: 16, fps: 30, durationInFrames: 1, defaultProps: { fail: false } },
]);
