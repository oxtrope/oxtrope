// An entry of the CLI test scene that logs the calls of `global.gc()` and V8's pretenuring flag: each frame and the end
// of the process write what was called since the start to stderr. With `OX_TEST_GC=text` the scene has put a text where
// `gc` was.
import { syncBuiltinESMExports } from "node:module";
import v8 from "node:v8";
import { useLayoutEffect, useState } from "react";
import { Stage, register, useFrame } from "#engine";

const host = globalThis as { gc?: unknown };
const gc = host.gc as () => void;
const calls: string[] = [];
host.gc = process.env.OX_TEST_GC === "text" ? "not a function" : () => {
  calls.push("gc");
  gc();
};
const setFlags = v8.setFlagsFromString;
v8.setFlagsFromString = (flags) => {
  calls.push(flags);
  setFlags(flags);
};
// The engine's named import sees the replacement too.
syncBuiltinESMExports();
const log = (at: string) => { console.log(["COLLECTED", at, ...calls].join(" ")); };
process.once("exit", () => { log("end"); });

/** A stage from frame `stageFrom` on; with `brief` one that is gone again before the first frame is drawn. */
const Collect = ({ stageFrom, brief }: { stageFrom: number; brief: boolean }) => {
  const frame = useFrame();
  const [passing, setPassing] = useState(brief);
  useLayoutEffect(() => { setPassing(false); }, []);
  useLayoutEffect(() => { log(String(frame)); }, [frame]);
  return passing || frame >= stageFrom ? <Stage width={16} height={16}>{null}</Stage> : null;
};
register([{ id: "Collect", component: Collect, width: 16, height: 16, fps: 30, durationInFrames: 3, defaultProps: { stageFrom: 99, brief: false } }]);
