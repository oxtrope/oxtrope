// Random scenes for settling: `FRAMES` frames of each seed's scene, one after another.
// A scene is state (`vars`) in 2D and inside `<Stage>`s, effects that each set one from others before it, so every chain
// ends, and components that draw what they read. With `forced` a frame goes on until several passes change nothing: what
// it draws then is what it should draw without.
import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import type { Mesh } from "three";
import type { Node2D } from "@oxtrope/2d";
import { Rect, Stage, useFrame } from "@oxtrope/react";
import { register, type SceneContext } from "@oxtrope/runtime";
import { reactScene } from "../../../../react/src/frontend.ts";

export const log: { frame: number; passes: number; drawn: unknown[] }[] = [];
const FRAMES = 4;
const raf = globalThis as unknown as { requestAnimationFrame(f: () => void): number; cancelAnimationFrame(id: number): void };

/** Mulberry32: numbers in [0, 1) from a seed. */
const numbers = (seed: number): (() => number) => {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const mix = (id: number, values: readonly number[]): number => values.reduce((h, v) => (h * 31 + v + 7) % 9973, id * 101);

/** `at`: a place, 0 = 2D, else a `<Stage>`. A place reads the state of 2D and its own. */
interface Var { id: number; at: number }
interface Effect { id: number; at: number; kind: "effect" | "layout" | "raf"; reads: number[]; frame: boolean; deps: boolean }
interface Draw { id: number; at: number; reads: number[]; frame: boolean; random: boolean; odd: boolean }
interface Plan { stages: number; remounts: boolean; vars: Var[]; effects: Effect[]; draws: Draw[] }

const planOf = (seed: number): Plan => {
  const next = numbers(seed * 7919 + 1);
  const chance = (p: number): boolean => next() < p;
  const below = (n: number): number => Math.floor(next() * n);
  const stages = below(3), draw = chance(0.25);
  const vars = Array.from({ length: 3 + below(6) }, (_, id): Var => ({ id, at: chance(0.5) ? 0 : below(stages + 1) }));
  const reads = (at: number, before: number, p: number): number[] =>
    vars.filter((v) => v.id < before && (v.at === 0 || v.at === at) && chance(p)).map((v) => v.id);
  const effects = vars.map(({ id }): Effect => {
    const at = below(stages + 1), of = reads(at, id, 0.7);
    const kind = chance(0.6) ? "effect" : chance(0.5) ? "layout" : "raf";
    return { id, at, kind, reads: of, frame: of.length === 0 || chance(0.3), deps: chance(0.7) };
  });
  const draws = Array.from({ length: 2 + stages * 2 }, (_, i): Draw => {
    const at = i % (stages + 1);
    return { id: i, at, reads: reads(at, vars.length, 0.7), frame: chance(0.5), random: draw && chance(0.6), odd: chance(0.2) };
  });
  return { stages, remounts: chance(0.3), vars, effects: chance(0.5) ? effects : effects.toReversed(), draws };
};

/** The setter of each state while mounted, and its last value, for one that mounts later. */
const setters = new Map<string, (v: number) => void>();
const last = new Map<string, number>();
const set = (key: string, v: number): void => {
  last.set(key, v);
  setters.get(key)?.(v);
};
const meshes = new Map<number, Mesh>();
const Values = createContext<ReadonlyMap<number, number>>(new Map());
const useValues = (reads: readonly number[]): number[] => {
  const values = useContext(Values);
  return reads.map((id) => values.get(id) ?? -1);
};
const useSeed = (): number => Math.floor(useFrame() / FRAMES);

const State = ({ id, children }: { id: number; children: ReactNode }) => {
  const key = `${String(useSeed())}/${String(id)}`;
  const [value, setValue] = useState(-1);
  useLayoutEffect(() => {
    setters.set(key, setValue);
    const v = last.get(key);
    if (v !== undefined) setValue(v);
    return () => { setters.delete(key); };
  }, [key]);
  return <Values value={new Map([...useContext(Values), [id, value]])}>{children}</Values>;
};
const Runs = ({ of }: { of: Effect }) => {
  const key = `${String(useSeed())}/${String(of.id)}`;
  const value = mix(of.id, [...useValues(of.reads), of.frame ? useFrame() : 0]);
  const useIt = of.kind === "layout" ? useLayoutEffect : useEffect;
  useIt(() => {
    if (of.kind !== "raf") {
      set(key, value);
      return undefined;
    }
    const id = raf.requestAnimationFrame(() => { set(key, value); });
    return () => { raf.cancelAnimationFrame(id); };
  }, of.deps ? [key, value, of.kind] : undefined);
  return null;
};
const Draws = ({ of }: { of: Draw }) => {
  const frame = useFrame();
  const values = useValues(of.reads);
  if (of.odd && frame % 2 === 0) return null;
  const value = mix(of.id, [...values, of.frame ? frame : 0]) + (of.random ? Math.random() : 0);
  if (of.at === 0) return <Rect fill="red" radius={value} />;
  return <mesh position={[value, 0, 0]} ref={(mesh) => {
    if (mesh !== null) meshes.set(of.id, mesh);
    return () => { meshes.delete(of.id); };
  }} />;
};
/** What is at a place, inside its state. */
const Place = ({ plan, at, children }: { plan: Plan; at: number; children?: ReactNode }) =>
  plan.vars.filter((v) => v.at === at).reduce((inner: ReactNode, v) => <State id={v.id}>{inner}</State>, (
    <>
      {plan.effects.filter((e) => e.at === at).map((e) => <Runs key={`e${String(e.id)}`} of={e} />)}
      {children}
      {plan.draws.filter((d) => d.at === at).map((d) => <Draws key={`d${String(d.id)}`} of={d} />)}
    </>
  ));
const Random = () => {
  const frame = useFrame();
  const seed = useSeed();
  const plan = planOf(seed);
  return (
    <Place key={seed} plan={plan} at={0}>
      {Array.from({ length: plan.stages }, (_, i) => (
        <Stage key={plan.remounts ? `${String(i)}/${String(frame >> 1)}` : i} width={16} height={9}><Place plan={plan} at={i + 1} /></Stage>
      ))}
    </Place>
  );
};

/** What the pass would draw: the `Rect`s' radii in tree order, and each mesh's place. */
const drawnBy = (nodes: readonly Node2D[]): unknown[] => [
  nodes.flatMap((n) => (n.kind === "Rect" ? [n.radius] : [])), [...meshes].sort(([a], [b]) => a - b).map(([id, mesh]) => [id, mesh.position.x]),
];
const { scene, dispose } = reactScene(Random);
let still = 0;
register([{
  id: "Random", width: 32, height: 18, fps: 30, durationInFrames: 1_000_000, defaultProps: { forced: false }, dispose,
  scene: (ctx: SceneContext<{ forced: boolean }>) => {
    const nodes = scene(ctx);
    const drawn = drawnBy(nodes);
    const entry = log.at(-1);
    if (entry?.frame !== ctx.frame) {
      log.push({ frame: ctx.frame, passes: 1, drawn });
      still = 0;
    } else {
      still = JSON.stringify(entry.drawn) === JSON.stringify(drawn) ? still + 1 : 0;
      Object.assign(entry, { passes: entry.passes + 1, drawn });
    }
    if (ctx.props.forced && still < 5) ctx.defer(new Promise((resolve) => setImmediate(resolve)));
    return nodes;
  },
}]);
