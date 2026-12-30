// Scenes that write or read the same file in every pass of a frame, and never settle, and ones that wait for many files
// and do. `via` names what a frame does.
import { use, useEffect, useMemo, useState } from "react";
import { register, useFrame, writeOutput } from "#engine";
import { register as registerScenes } from "@oxtrope/runtime";
// Host-only: a runtime promise with a loader key, as the loader shims register theirs.
import { track } from "@oxtrope/runtime/frontend";

export const log: unknown[] = [];

/** A file read without a cache: a new runtime promise at every call. */
const read = (key: string): Promise<string> =>
  track(`asset://${key}`, new Promise<string>((resolve) => setImmediate(() => { resolve(key); })));

interface Canvas { width: number; height: number; getContext(kind: "2d"): unknown; toBlob(done: () => void): void }
const { document } = globalThis as unknown as { document: { createElement(tag: "canvas"): Canvas } };

const Random = () => {
  void read(`random-${String(Math.random())}.bin`);
  return null;
};
const Used = () => {
  use(read("used.bin"));
  return null;
};
const State = () => {
  const [n, setN] = useState(0);
  useEffect(() => { void writeOutput("state.txt", String(n)).then(() => { setN(n + 1); }); });
  return null;
};
/** Its effect also sets new state at every render, so React renders between the passes; reads that end one by one, as writes to
 * one path do, pile up. */
let last = Promise.resolve();
const readInTurn = (key: string): Promise<void> =>
  track(`asset://${key}`, (last = last.then(() => new Promise<void>((resolve) => setTimeout(resolve, 1)))));
const Piled = () => {
  const [, set] = useState({});
  useEffect(() => {
    for (let i = 0; i < 20; i++) void readInTurn("piled.bin");
    set({});
  });
  return null;
};

/** A `requestAnimationFrame` callback that writes and queues itself: a pass each turn of the event loop, one write a pass. */
const { requestAnimationFrame } = globalThis as unknown as { requestAnimationFrame: (callback: () => void) => number };
const RafWrites = () => {
  useEffect(() => {
    const step = (): void => {
      void writeOutput("log.txt", "x");
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, []);
  return null;
};

/** Reads one file again and again beside one that never comes. */
let never: Promise<void> | undefined;
const Beside = () => {
  never ??= track("asset://never.bin", new Promise<void>(() => undefined));
  use(read("beside.bin"));
  return null;
};
/** Reads one file again and again until a large one is there, at the `count`th read. */
let loaded = (): void => undefined;
let large: Promise<void> | undefined;
let there = false;
const Polls = ({ count }: { count: number }) => {
  const [n, setN] = useState(0);
  large ??= track("asset://large.bin", new Promise<void>((resolve) => { loaded = resolve; }));
  useEffect(() => {
    if (there) {
      log.push({ polls: n });
      return;
    }
    if (n === count) {
      there = true;
      loaded();
    }
    void read("poll.bin").then(() => { setN(n + 1); });
  }, [n, count]);
  return null;
};

/** A promise of the scene's own, which no key names: done after `ms`. */
let own: Promise<void> | undefined;
let done = false;
const ownFor = (ms: number): Promise<void> =>
  (own ??= new Promise((resolve) => setTimeout(() => { done = true; resolve(); }, ms)));
const OWN_MS = 3000;
/** Reads a file at each render that waits for the own promise: the `useMemo` is lost when it suspends. */
const Lost = ({ ms }: { ms: number }) => {
  useMemo(() => { void read("lost.bin"); }, []);
  use(ownFor(ms));
  return null;
};
/** Many of them: when the promise settles, each reads once more, in one pass. */
const Burst = () => {
  Math.random();
  return Array.from({ length: 300 }, (_, i) => <Lost key={i} ms={300} />);
};
const LostOwn = () => {
  Math.random();
  return <Lost ms={OWN_MS} />;
};
/** Reads a status file again and again until the own promise is done. */
const PollsOwn = () => {
  const [n, setN] = useState(0);
  useEffect(() => {
    void ownFor(OWN_MS);
    if (!done) void read("status.json").then(() => { setN(n + 1); });
  }, [n]);
  return null;
};

/** Writes in its body: nothing renders it again, so the frame ends. */
const Body = () => {
  void writeOutput("body.txt", "x");
  return null;
};
/** Files at once, then a chain of new files, then a chain that reads one file. */
const Chains = ({ count }: { count: number }) => {
  const frame = useFrame();
  useEffect(() => {
    for (let i = 0; i < count; i++) void read(`at-once/${String(i)}`);
    void (async () => {
      for (let i = 0; i < count; i++) await read(`chain/${String(i)}`);
      for (let i = 0; i < count; i++) await read("one");
      log.push({ frame, chains: count });
    })();
  }, [frame, count]);
  return null;
};
/** An export that a state drives: each step reads one shared file and a new one. */
const Steps = ({ count }: { count: number }) => {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (i === count) log.push({ steps: i });
    else void read("shared").then(() => read(`step/${String(i)}`)).then(() => { setI(i + 1); });
  }, [i, count]);
  return null;
};
/** The same, each step also overwriting one file without waiting, slower than the steps come: over 1,000 such requests pile up. */
const Overwrites = ({ count }: { count: number }) => {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (i === count) {
      log.push({ overwrites: i });
      return;
    }
    void readInTurn("progress.json");
    void read(`part/${String(i)}`).then(() => { setI(i + 1); });
  }, [i, count]);
  return null;
};
/** The same with one `toBlob` a step, whose key names no file. */
const Blobs = ({ count }: { count: number }) => {
  const [i, setI] = useState(0);
  useEffect(() => {
    if (i === count) {
      log.push({ blobs: i });
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    canvas.getContext("2d");
    canvas.toBlob(() => { setI(i + 1); });
  }, [i, count]);
  return null;
};

const base = { width: 32, height: 18, fps: 30, durationInFrames: 1 };

registerScenes([
  { id: "Seam", scene: () => { void readInTurn("seam.bin"); return []; }, ...base },
]);
registerScenes([
  {
    id: "SeamOwn", ...base,
    scene: (ctx) => {
      const wait = ownFor(OWN_MS);
      if (!done) {
        ctx.defer(wait);
        void read("cfg.json");
      }
      return [];
    },
  },
]);
register([
  { id: "Burst", component: Burst, ...base },
  { id: "LostOwn", component: LostOwn, ...base },
  { id: "PollsOwn", component: PollsOwn, ...base },
  { id: "Random", component: Random, ...base },
  { id: "Used", component: Used, ...base },
  { id: "State", component: State, ...base },
  { id: "Piled", component: Piled, ...base },
  { id: "RafWrites", component: RafWrites, ...base },
  { id: "Beside", component: Beside, ...base },
  { id: "Polls", component: Polls, ...base, defaultProps: { count: 1100 } },
  { id: "Body", component: Body, ...base, durationInFrames: 2 },
  { id: "Chains", component: Chains, ...base, durationInFrames: 2, defaultProps: { count: 1100 } },
  { id: "Steps", component: Steps, ...base, defaultProps: { count: 1100 } },
  { id: "Overwrites", component: Overwrites, ...base, defaultProps: { count: 2500 } },
  { id: "Blobs", component: Blobs, ...base, defaultProps: { count: 1100 } },
]);
