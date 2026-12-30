// Engine test scene for the `oxtrope` CLI. The test runs the built binary with this directory as the working directory
// (the project); every composition reports through `emit`, so the test reads only the process's streams and exit code.
import { use, useLayoutEffect } from "react";
import { FileLoader } from "three";
import { emit, register, renderEnv, useFrame } from "#engine";

const codeOf = (err: unknown): string => String((err as { code?: unknown }).code);

/**
 * What the entry saw while it was evaluated: before the first scene load. `renderEnv()` and `emit` are probed
 * separately: in `compositions` (no run) each must be a usage error on its own.
 */
let envAtLoad: Record<string, unknown> | null = null;
let envProbe: string;
try {
  const env = renderEnv();
  envAtLoad = { ...env, flags: [...env.flags] };
  envProbe = "ok";
} catch (err) {
  envProbe = codeOf(err);
}
let emitProbe: string;
try {
  emit("LOAD", { env: envAtLoad, execArgv: process.execArgv, gc: typeof (globalThis as { gc?: unknown }).gc });
  emitProbe = "ok";
} catch (err) {
  emitProbe = codeOf(err);
}
// Text for humans on stdout would break `--json`: it must go to stderr.
console.log(`entry evaluated: renderEnv ${envProbe}, emit ${emitProbe}`);

const useOnFrame = (effect: (frame: number) => void): void => {
  const frame = useFrame();
  useLayoutEffect(() => {
    effect(frame);
  }, [frame]);
};

const Emit = (props: { label: string; keep: number; extra?: string }) => {
  useOnFrame((frame) => {
    const env = renderEnv();
    emit("FRAME", { frame, props, env: { ...env, flags: [...env.flags] } });
    console.log(`console.log at frame ${String(frame)}`);
    console.info("console.info");
  });
  return null;
};

const Meta = ({ count }: { count: number }) => {
  useOnFrame((frame) => {
    emit("META", { frame, count });
  });
  return null;
};

const Throws = () => {
  const frame = useFrame();
  if (frame === 2) throw new Error("boom at frame 2");
  return null;
};

let announced = false;
const never = new Promise<never>(() => undefined);

/** Frame 0 never becomes ready: the process waits until a signal ends it. */
const Hang = () => {
  if (!announced) {
    announced = true;
    emit("PID", { pid: process.pid });
  }
  use(never);
  return null;
};

let blocked = false;

/**
 * Frame 0 blocks the JS thread for 3 s once: a signal in that time only records the session error, and a
 * second signal reaching this process would `_exit` it without the error line. Then the frame is ready.
 */
const Block = () => {
  if (!blocked) {
    blocked = true;
    emit("PID", { pid: process.pid });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
  }
  return null;
};

const Kill = () => {
  useOnFrame(() => {
    process.kill(process.pid, "SIGKILL");
  });
  return null;
};

const loads = new Map<string, Promise<unknown>>();
const loadJson = (url: string): Promise<unknown> => {
  let p = loads.get(url);
  if (p === undefined) {
    p = new FileLoader().loadAsync(url).then((text) => JSON.parse(text as string) as unknown);
    loads.set(url, p);
  }
  return p;
};

/** Reads `asset://<path>` through the three loader patch and `AssetResolver`. */
const Asset = ({ path }: { path: string }) => {
  const json = use(loadJson(`asset://${path}`));
  useOnFrame(() => {
    emit("ASSET", { path, json });
  });
  return null;
};

register([
  { id: "Emit", component: Emit, width: 64, height: 36, fps: 30, durationInFrames: 6, defaultProps: { label: "default", keep: 1 } },
  {
    id: "Meta", component: Meta, width: 10, height: 20, fps: 24, durationInFrames: 1, defaultProps: { count: 4 },
    metadata: ({ count }: { count: number }) => ({ durationInFrames: count, width: 100 }),
  },
  { id: "Throws", component: Throws, width: 16, height: 16, fps: 30, durationInFrames: 5 },
  { id: "Hang", component: Hang, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "Block", component: Block, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "Kill", component: Kill, width: 16, height: 16, fps: 30, durationInFrames: 1 },
  { id: "Asset", component: Asset, width: 16, height: 16, fps: 30, durationInFrames: 1, defaultProps: { path: "cfg/value.json" } },
]);
