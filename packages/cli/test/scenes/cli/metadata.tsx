// A third entry of the CLI test scene: `metadata(props)` returning a Promise, awaited under the readiness limit on
// every host: `compositions`, `run` and `still`. `mode` picks what the Promise does; with the default props it
// resolves, so `compositions` lists the spec.
import { useLayoutEffect } from "react";
import { Rect, emit, register, renderEnv, useFrame, useVideo } from "#engine";

interface Props {
  mode: "ok" | "reject" | "never";
  frames: number;
}

const Later = () => {
  const frame = useFrame();
  const video = useVideo();
  // Once per frame (a frame commits more than once); `emit` is for `run`, `still` draws.
  useLayoutEffect(() => {
    if (renderEnv().mode === "inspect") emit("FRAME", { frame, video });
  }, [frame]);
  return <Rect fill="#0080ff" />;
};

register([
  {
    id: "Later", component: Later, width: 16, height: 16, fps: 30, durationInFrames: 1, defaultProps: { mode: "ok", frames: 3 },
    metadata: async ({ mode, frames }: Props) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (mode === "reject") throw new Error("metadata: no such film");
      if (mode === "never") return new Promise<never>(() => undefined);
      return { width: 40, height: 10, durationInFrames: frames };
    },
  },
]);
