// The composition registry as data: `register(specs)`, `CompositionSpec` with its frontend-neutral `scene`,
// `metadata(props)`. React-free: the React frontend's `register` (which takes `component` and wraps it into `scene`) is
// a layer above, in `@oxtrope/react`.
import type { RenderEnv } from "./env.ts";
import { OxtropeError, sceneError, usageError } from "./errors.ts";

/** The size, frame rate and length of a composition; each is an integer > 0. */
export interface VideoConfig {
  /** The width of the picture in px. */
  readonly width: number;
  /** The height of the picture in px. */
  readonly height: number;
  /** Frames per second. */
  readonly fps: number;
  /** The length in frames; 1 for a still. */
  readonly durationInFrames: number;
}

/**
 * What the frame loop gives a frontend for one pass of frame `frame`: the props, the resolved composition values
 * (`useVideo()` binds to them), `renderEnv()`, and `defer`, which registers a readiness promise of this pass. A pass
 * that deferred nothing is clean: the frontend reports dirty by deferring. `defer` takes promises until the loop has
 * drained the pass's `requestAnimationFrame` callbacks; later calls are ignored. A deferred promise that rejects fails
 * the frame with its reason (exit code 1).
 */
export interface SceneContext<P = object> {
  readonly frame: number;
  readonly props: P;
  readonly video: VideoConfig;
  readonly env: RenderEnv;
  defer(promise: PromiseLike<unknown>): void;
}

/**
 * A composition's scene, called for each pass of a frame: returns the scene tree, the 2D model of `@oxtrope/2d`, as one
 * node or a list.
 * Typed loosely here: core/ imports no package; the loop checks the model.
 */
export type Scene<P = object> = { pass(ctx: SceneContext<P>): unknown }["pass"];

/** A sound track of a composition. Its times are in frames of the composition: integers ≥ 0. */
export interface AudioTrack {
  /** The sound file, such as MP3, WAV or M4A, or a video file, whose sound is taken: an address from `staticFile`. */
  readonly src: string;
  /** The frame of the composition the track starts at; default 0. */
  readonly at?: number;
  /**
   * The part of the file to play: from `start` up to `end`, else to its end. Counted in frames of the composition too, so
   * `[fps, 3 * fps]` is its second and third second. Default the whole file.
   */
  readonly trim?: readonly [start: number, end?: number];
  /**
   * The loudness as a factor ≥ 0, 1 being the file's own (the default), or keyframes `[frame, gain]` at increasing frames
   * of the composition: linear between them, and held before the first and after the last.
   */
  readonly volume?: number | readonly (readonly [frame: number, gain: number])[];
}

/** One problem a props schema found; the `Issue` of Standard Schema v1. */
export interface PropsIssue {
  /** What is wrong, shown in the error. */
  readonly message: string;
  /** The keys that lead to the field, from the outside in, as they are or as `{ key }`; without it the props as a whole. */
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
}

/**
 * What the `validate` of a props schema returns: the checked props, or the problems. The `Result` of Standard Schema v1.
 *
 * @typeParam P - The checked props.
 */
export type PropsResult<P> = {
  /** The checked props, an object; the composition gets these. */
  readonly value: P;
  /** Absent when the props are good. */
  readonly issues?: undefined;
} | {
  /** The problems, at least one. */
  readonly issues: readonly PropsIssue[];
};

/**
 * A check of the props: any object with the Standard Schema v1 interface, which validator libraries such as Zod, Valibot
 * and ArkType implement and which can be written by hand.
 *
 * @typeParam P - The checked props.
 */
export interface PropsSchema<P = unknown> {
  /** The interface of Standard Schema. */
  readonly "~standard": {
    /** The version of the interface: 1. */
    readonly version: 1;
    /** The name of the library that made the schema, or your own. */
    readonly vendor: string;
    /** Takes `defaultProps` with the given props over them, and returns the checked props or the problems, or a promise. */
    readonly validate: (value: unknown) => PropsResult<P> | PromiseLike<PropsResult<P>>;
  };
}

export interface CompositionSpec<P extends object = object> extends VideoConfig {
  /** The name given to `oxtrope render` and `oxtrope still`: not empty, and used once in the project. */
  readonly id: string;
  /** The scene: called for each pass of a frame, returns the tree to draw. */
  readonly scene: Scene<P>;
  /**
   * The end of a run: called once after the last frame, also after a failure, by the loop's host; a frontend releases
   * what it holds there (the React `register` unmounts its roots, so effects that hold timers end).
   */
  dispose?(): void;
  /** The props the composition gets where `--props` does not give them. */
  readonly defaultProps?: P;
  /**
   * Checks the props before the first frame; what it returns is what the composition, `metadata` and `audio` get. A bad
   * field ends the run with an error that names it: `OX_USAGE`, or `OX_SCENE` when only `defaultProps` are at fault.
   */
  readonly propsSchema?: PropsSchema<P>;
  /**
   * Computes the size, frame rate or length from the props of the run, for example a length that follows a text: returns
   * the values that replace those of the spec, or a promise of them. Any other key is `OX_SCENE`.
   */
  metadata?(props: P): Partial<VideoConfig> | PromiseLike<Partial<VideoConfig>>;
  /**
   * The sound for the props of the run, mixed into the MP4: returns the tracks; a promise of them is refused. `--audio` on
   * the command line replaces all of them.
   */
  audio?(props: P): readonly AudioTrack[];
}

const FIELDS = ["width", "height", "fps", "durationInFrames"] as const;

const registry = new Map<string, CompositionSpec>();

/** Validates the composition values: integers > 0, otherwise a scene error (exit code 1). */
function validated(id: string, values: Record<string, unknown>, from: string): VideoConfig {
  for (const field of FIELDS) {
    const v = values[field];
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0)
      throw sceneError(`composition ${id}: ${from} ${field} must be an integer > 0, got ${typeof v === "string" ? JSON.stringify(v) : String(v)}`);
  }
  return { width: values.width as number, height: values.height as number, fps: values.fps as number,
           durationInFrames: values.durationInFrames as number };
}

/** Adds specs to the registry; read after `import(entry)` without a React pass. All or nothing. */
export function register(specs: readonly CompositionSpec[]): void {
  const ids = new Set<string>();
  for (const spec of specs) {
    if (typeof spec.id !== "string" || spec.id === "") throw sceneError("composition id must be a non-empty string");
    if (registry.has(spec.id) || ids.has(spec.id)) throw sceneError(`composition ${spec.id} is registered twice`);
    if (typeof (spec as { component?: unknown }).component === "function")
      throw usageError(`composition ${spec.id}: a spec with component is a React spec; register it with @oxtrope/react's register`);
    if (typeof spec.scene !== "function") throw usageError(`composition ${spec.id}: scene must be a function`);
    if (spec.dispose !== undefined && typeof spec.dispose !== "function")
      throw usageError(`composition ${spec.id}: dispose must be a function`);
    validated(spec.id, spec as unknown as Record<string, unknown>, "spec");
    if (spec.audio !== undefined && typeof spec.audio !== "function")
      throw usageError(`composition ${spec.id}: audio must be a function`);
    if (spec.propsSchema !== undefined && !isPropsSchema(spec.propsSchema))
      throw usageError(`composition ${spec.id}: propsSchema must be a Standard Schema v1 object ({ "~standard": { version: 1, validate } })`);
    ids.add(spec.id);
  }
  for (const spec of specs) registry.set(spec.id, spec);
}

/** Host only: the registered specs in registration order. */
export function compositions(): readonly CompositionSpec[] {
  return [...registry.values()];
}

/** How the host awaits a Promise from `metadata`: the driver bounds it by the readiness limit. */
export type AwaitMetadata = <T>(promise: PromiseLike<T>) => Promise<T>;

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as { then?: unknown }).then === "function";

/**
 * Host only: the composition values for `props`: the spec values overridden by `metadata(props)`, validated. A
 * Promise (any thenable) from `metadata` is awaited through `wait` and its value validated the same way; a
 * rejection or a throw fails with its own reason.
 */
export async function resolveVideo<P extends object>(
  spec: CompositionSpec<P>, props: P, wait: AwaitMetadata = (promise) => Promise.resolve(promise),
): Promise<VideoConfig> {
  if (!spec.metadata) return validated(spec.id, spec as unknown as Record<string, unknown>, "spec");
  const returned: unknown = spec.metadata(props);
  const result: unknown = isThenable(returned) ? await wait(returned) : returned;
  if (typeof result !== "object" || result === null)
    throw sceneError(`composition ${spec.id}: metadata() must return an object, got ${String(result)}`);
  for (const key of Object.keys(result))
    if (!(FIELDS as readonly string[]).includes(key))
      throw sceneError(`composition ${spec.id}: metadata() returned unknown field ${key}`);
  const merged: Record<string, unknown> = {};
  for (const field of FIELDS) merged[field] = field in result ? (result as Record<string, unknown>)[field] : spec[field];
  return validated(spec.id, merged, "metadata()");
}

function isPropsSchema(v: unknown): v is PropsSchema {
  if (typeof v !== "object" || v === null) return false;
  const std = (v as { "~standard"?: unknown })["~standard"];
  return typeof std === "object" && std !== null && (std as { version?: unknown }).version === 1 &&
    typeof (std as { validate?: unknown }).validate === "function";
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

/** A field path as the error shows it: `style.color`, `items[0].size`, `["a b"]`, `[Symbol(s)]`. */
function fieldPath(path: readonly unknown[]): string {
  let out = "";
  for (const segment of path) {
    const key: unknown = typeof segment === "object" && segment !== null ? (segment as { key?: unknown }).key : segment;
    if (typeof key === "number") out += `[${String(key)}]`;
    else if (typeof key === "string") out += IDENTIFIER.test(key) ? (out === "" ? key : `.${key}`) : `[${JSON.stringify(key)}]`;
    else out += `[${String(key)}]`;
  }
  return out;
}

const pathOf = (issue: PropsIssue): readonly unknown[] => (Array.isArray(issue.path) ? issue.path : []);
const headKey = (path: readonly unknown[]): unknown => {
  const head = path[0];
  return typeof head === "object" && head !== null ? (head as { key?: unknown }).key : head;
};

/** The error of `resolveProps` when the schema reported issues (not a throw, a bad result or a wait that ended). */
export class PropsIssuesError extends OxtropeError {}

/**
 * Host only: the props of a run (before `metadata` and the first frame): the `given` props (`--props`) over the spec's
 * `defaultProps`, validated by its `propsSchema` if it has one, whose output is the result. A Promise from `validate`
 * is awaited through `wait`. Issues fail with one error naming every field: `OX_SCENE` (exit code 1) only when every
 * issue's field (the first key of its path) is an own key of `defaultProps` that the given props do not replace, so the
 * spec's own defaults are at fault; everything else, a field from the given props, a missing field or a whole-object
 * issue, is `OX_USAGE` (exit code 2). A throw fails with its own reason; a result that is not a Standard Schema result,
 * or a value that is not an object, is `OX_SCENE`.
 */
export async function resolveProps<P extends object>(
  spec: CompositionSpec<P>, given: object | undefined, wait: AwaitMetadata = (promise) => Promise.resolve(promise),
): Promise<P> {
  const props = { ...spec.defaultProps, ...given } as P;
  const schema = spec.propsSchema;
  if (schema === undefined) return props;
  const bad = (why: string): Error => sceneError(`composition ${spec.id}: propsSchema ${why}`);
  const returned: unknown = schema["~standard"].validate(props);
  const result: unknown = isThenable(returned) ? await wait(returned) : returned;
  if (typeof result !== "object" || result === null) throw bad(`returned ${String(result)}, not a result`);
  const issues = (result as { issues?: unknown }).issues;
  if (issues !== undefined) {
    if (!Array.isArray(issues) || issues.length === 0 ||
        !issues.every((i) => typeof i === "object" && i !== null && typeof (i as { message?: unknown }).message === "string"))
      throw bad("returned issues that are not a list of { message, path? }");
    const list = issues as PropsIssue[];
    const defaults: object = spec.defaultProps ?? {};
    const supplied: object = given ?? {};
    const fromDefaults = list.every((i) => {
      const key = headKey(pathOf(i));
      return (typeof key === "string" || typeof key === "number") && Object.hasOwn(defaults, key) && !Object.hasOwn(supplied, key);
    });
    const text = list.map((i) => {
      const path = pathOf(i);
      return path.length === 0 ? `props: ${i.message}` : `props field ${fieldPath(path)}: ${i.message}`;
    }).join("; ");
    const message = `composition ${spec.id}: ${text} (propsSchema)`;
    throw new PropsIssuesError(fromDefaults ? "OX_SCENE" : "OX_USAGE", message);
  }
  const value = (result as { value?: unknown }).value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad(`returned value ${shown(value)}, not a props object`);
  return value as P;
}

/** A declared track after `resolveAudio`: the fields of `AudioTrack` with their defaults, `volume` as keyframes. */
export interface ResolvedTrack {
  readonly src: string;
  readonly at: number;
  readonly trim: readonly [start: number, end: number | undefined];
  /** `[frame, gain]` at increasing frames; empty = gain 1. A constant gain is one keyframe at frame 0. */
  readonly volume: readonly (readonly [frame: number, gain: number])[];
}

const TRACK_FIELDS = ["src", "at", "trim", "volume"];
const U32 = 0xffff_ffff;
const isFrame = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= U32;
const isGain = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const shown = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : Array.isArray(v) ? JSON.stringify(v) : String(v));

/**
 * Host only: the declared sound tracks of `spec` for `props`, validated; `[]` without `audio`. The result must be an
 * array of `AudioTrack`s, synchronously; anything else (a Promise, an unknown field, a frame that is not an integer ≥
 * 0, a trim that ends before it starts, a negative or non-finite gain, keyframes out of order) is a scene error (exit
 * code 1, as for `metadata`).
 */
export function resolveAudio<P extends object>(spec: CompositionSpec<P>, props: P): ResolvedTrack[] {
  if (!spec.audio) return [];
  const returned: unknown = spec.audio(props);
  const bad = (why: string): Error => sceneError(`composition ${spec.id}: audio() ${why}`);
  if (isThenable(returned)) throw bad("must return an array of tracks, not a Promise");
  if (!Array.isArray(returned)) throw bad(`must return an array of tracks, got ${shown(returned)}`);
  return (returned as unknown[]).map((raw, i): ResolvedTrack => {
    const name = `track ${String(i + 1)}`;
    if (typeof raw !== "object" || raw === null) throw bad(`${name} must be an object, got ${shown(raw)}`);
    const t = raw as Record<string, unknown>;
    for (const key of Object.keys(t)) if (!TRACK_FIELDS.includes(key)) throw bad(`${name} has unknown field ${key}`);
    if (typeof t.src !== "string" || t.src === "") throw bad(`${name} src must be a staticFile address, got ${shown(t.src)}`);
    const at = t.at ?? 0;
    if (!isFrame(at)) throw bad(`${name} at must be a frame (an integer ≥ 0), got ${shown(at)}`);
    let trim: [number, number | undefined] = [0, undefined];
    if (t.trim !== undefined) {
      const tr = t.trim;
      if (!Array.isArray(tr) || tr.length < 1 || tr.length > 2 || !isFrame(tr[0]) || (tr[1] !== undefined && !isFrame(tr[1])))
        throw bad(`${name} trim must be [start, end?] in frames (integers ≥ 0), got ${shown(tr)}`);
      const [start, end] = tr as [number, number | undefined];
      if (end !== undefined && end <= start) throw bad(`${name} trim ${shown(tr)} ends before it starts`);
      trim = [start, end];
    }
    let volume: (readonly [number, number])[] = [];
    if (typeof t.volume === "number") {
      if (!isGain(t.volume)) throw bad(`${name} volume must be a gain ≥ 0, got ${shown(t.volume)}`);
      volume = [[0, t.volume]];
    } else if (t.volume !== undefined) {
      const keys = t.volume;
      if (!Array.isArray(keys) || keys.length === 0) throw bad(`${name} volume must be a gain or [frame, gain] keyframes, got ${shown(keys)}`);
      volume = (keys as unknown[]).map((k) => {
        if (!Array.isArray(k) || k.length !== 2 || !isFrame(k[0]) || !isGain(k[1]))
          throw bad(`${name} volume keyframe ${shown(k)} must be [frame, gain] (an integer frame ≥ 0, a gain ≥ 0)`);
        return [k[0], k[1]] as const;
      });
      const back = volume.findIndex((k, j) => j > 0 && k[0] <= (volume[j - 1]?.[0] ?? -1));
      if (back > 0) throw bad(`${name} volume keyframe at frame ${String(volume[back]?.[0])} after frame ${String(volume[back - 1]?.[0])}: keyframes go at increasing frames`);
    }
    return { src: t.src, at, trim, volume };
  });
}
