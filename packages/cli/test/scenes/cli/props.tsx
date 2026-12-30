// Engine test scene for the props schema (`propsSchema`, validated before the first frame) and the `--fps`/`--duration`
// overrides. The schema is written by hand against the Standard Schema v1 interface (`~standard`), as any validator
// library that implements it would give one: `title` a non-empty string, `count` an integer ≥ 1, `style.color`
// (optional) a string; its output adds `checked: true`, and a missing `count` comes out as 4 (a schema default), so the
// scene and `metadata` show that they got the validated value. `metadata(props)` sets `fps` to 25 and
// `durationInFrames` from `count`, so the `--fps` and `--duration` overrides are seen to win over it.
import { useLayoutEffect } from "react";
import { emit, register, useFrame, useVideo } from "#engine";

interface Props {
  title: string;
  count?: number;
  style?: { color?: string };
  checked?: boolean;
}

type Issue = { message: string; path?: (PropertyKey | { key: PropertyKey })[] };
type Result = { value: Props } | { issues: Issue[] };

function check(value: unknown): Result {
  const issues: Issue[] = [];
  const v = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof v.title !== "string" || v.title === "") issues.push({ message: "expected a non-empty string", path: ["title"] });
  if (v.count !== undefined && (typeof v.count !== "number" || !Number.isInteger(v.count) || v.count < 1))
    issues.push({ message: "expected an integer ≥ 1", path: [{ key: "count" }] });
  if (v.style !== undefined) {
    const style = v.style as Record<string, unknown> | null;
    if (typeof style !== "object" || style === null) issues.push({ message: "expected an object", path: ["style"] });
    else if (style.color !== undefined && typeof style.color !== "string")
      issues.push({ message: "expected a string", path: ["style", { key: "color" }] });
  }
  return issues.length > 0 ? { issues } : { value: { ...(v as unknown as Props), count: (v.count as number | undefined) ?? 4, checked: true } };
}

const schema = { "~standard": { version: 1 as const, vendor: "ox-test", validate: check } };
/** The same schema answering through a Promise (Standard Schema v1 allows either). */
const asyncSchema = { "~standard": { version: 1 as const, vendor: "ox-test", validate: (v: unknown) => Promise.resolve(check(v)) } };

const Probe = (props: Props) => {
  const frame = useFrame();
  const video = useVideo();
  useLayoutEffect(() => {
    emit("FRAME", { frame, props, video });
  }, [frame]);
  return null;
};

register([
  {
    id: "Props", component: Probe, width: 16, height: 16, fps: 30, durationInFrames: 1,
    defaultProps: { title: "hello", count: 2 }, propsSchema: schema,
    metadata: (p: Props) => ({ fps: 25, durationInFrames: p.count ?? 1 }),
  },
  // `count` comes from the schema's default: `compositions` and a render without `--props` both see 4 frames.
  {
    id: "Defaulted", component: Probe, width: 16, height: 16, fps: 30, durationInFrames: 1,
    defaultProps: { title: "hello" }, propsSchema: schema,
    metadata: (p: Props) => ({ durationInFrames: p.count ?? 1 }),
  },
  // No default for the required `title`: a run must give it in `--props` (code 2 without).
  {
    id: "Required", component: Probe, width: 16, height: 16, fps: 30, durationInFrames: 1,
    defaultProps: { count: 1 }, propsSchema: schema,
  },
  {
    id: "AsyncProps", component: Probe, width: 16, height: 16, fps: 30, durationInFrames: 1,
    defaultProps: { title: "hello", count: 2 }, propsSchema: asyncSchema,
  },
  // The spec's own defaults break its schema: a scene error (code 1), not a usage error.
  {
    id: "BadDefaults", component: Probe, width: 16, height: 16, fps: 30, durationInFrames: 1,
    defaultProps: { title: "", count: 2 }, propsSchema: schema,
  },
]);
