// The composition registry as data, `metadata()` validation and `renderEnv()`: the part of the scene API without React.
// The React bindings (time, `<Shot>`, `useRenderEnv`): the tests of `@oxtrope/react`.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PropsIssuesError,
  compositions,
  register,
  renderEnv,
  resolveAudio,
  resolveProps,
  resolveVideo,
  setRenderEnv,
  type AudioTrack,
  type CompositionSpec,
  type PropsSchema,
  type VideoConfig,
} from "../src/core/index.ts";

const code = (c: string) => (e: unknown) => (e as { code?: unknown }).code === c;

// ---- register and metadata() ----

interface CaptionsProps {
  format: "short" | "wide";
  frames: number;
}

const captions: CompositionSpec<CaptionsProps> = {
  id: "Captions",
  scene: () => [],
  width: 1080,
  height: 1920,
  fps: 30,
  durationInFrames: 30,
  defaultProps: { format: "short", frames: 30 },
  metadata: (p) =>
    p.format === "wide" ? { width: 1920, height: 1080, durationInFrames: p.frames } : { durationInFrames: p.frames },
};

void test("register: specs are data, read back in order without a React pass", () => {
  const still: CompositionSpec = { id: "Sheet", scene: () => [], width: 2400, height: 936, fps: 30, durationInFrames: 1 };
  register([captions, still]);
  const ids = compositions().map((s) => s.id);
  assert.deepEqual(ids.slice(ids.indexOf("Captions"), ids.indexOf("Captions") + 2), ["Captions", "Sheet"]);
});

void test("metadata(props) returns a Partial of the spec over the spec values", async () => {
  assert.deepEqual(await resolveVideo(captions, { format: "short", frames: 90 }), {
    width: 1080, height: 1920, fps: 30, durationInFrames: 90,
  });
  assert.deepEqual(await resolveVideo(captions, { format: "wide", frames: 45 }), {
    width: 1920, height: 1080, fps: 30, durationInFrames: 45,
  });
  const plain: CompositionSpec = { id: "Plain", scene: () => [], width: 640, height: 360, fps: 24, durationInFrames: 10 };
  assert.deepEqual(await resolveVideo(plain, {}), { width: 640, height: 360, fps: 24, durationInFrames: 10 });
});

const BAD_METADATA: unknown[] = [
  { width: 0 },
  { height: -1080 },
  { fps: 29.97 },
  { durationInFrames: Number.NaN },
  { durationInFrames: "30" },
  { width: Number.POSITIVE_INFINITY },
  { durationInFrame: 30 }, // unknown field: a typo must not fall back to the spec value
  null,
  42,
];

const badSpec = (metadata: () => unknown): CompositionSpec => ({
  id: "Bad", scene: () => [], width: 10, height: 10, fps: 30, durationInFrames: 1,
  metadata: metadata as () => Partial<VideoConfig>,
});

const sceneNamingBad = (e: unknown): boolean => code("OX_SCENE")(e) && (e as Error).message.includes("Bad");

void test("metadata() result is validated: integers > 0, otherwise a scene error (exit code 1)", async () => {
  for (const result of BAD_METADATA)
    await assert.rejects(resolveVideo(badSpec(() => result), {}), sceneNamingBad, JSON.stringify(result));
});

// A Promise from `metadata` is awaited and its value validated as a plain result.
void test("metadata() may return a Promise: the resolved value is validated the same way", async () => {
  const later: CompositionSpec<CaptionsProps> = {
    ...captions,
    id: "Later",
    metadata: async (p) => {
      await new Promise((resolve) => setImmediate(resolve));
      return { width: 1920, durationInFrames: p.frames };
    },
  };
  assert.deepEqual(await resolveVideo(later, { format: "short", frames: 12 }), {
    width: 1920, height: 1920, fps: 30, durationInFrames: 12,
  });
  for (const result of BAD_METADATA)
    await assert.rejects(resolveVideo(badSpec(() => Promise.resolve(result)), {}), sceneNamingBad, JSON.stringify(result));
});

void test("metadata(): a rejected Promise fails with its reason (a plain error = exit code 1)", async () => {
  const reason = new Error("props not found");
  await assert.rejects(resolveVideo(badSpec(() => Promise.reject(reason)), {}), (e: unknown) => e === reason);
  // A synchronous throw likewise.
  await assert.rejects(resolveVideo(badSpec(() => { throw reason; }), {}), (e: unknown) => e === reason);
});

void test("metadata(): the host awaits the Promise through its own wait (the readiness limit)", async () => {
  const pending = new Promise<Partial<VideoConfig>>(() => undefined);
  const seen: unknown[] = [];
  const limit = new Error("limit");
  await assert.rejects(
    resolveVideo(badSpec(() => pending), {}, (p) => {
      seen.push(p);
      return Promise.reject(limit);
    }),
    (e: unknown) => e === limit,
  );
  assert.deepEqual(seen, [pending]);
  // A plain result never goes through the wait.
  assert.deepEqual(
    await resolveVideo(badSpec(() => ({ fps: 60 })), {}, () => Promise.reject(limit)),
    { width: 10, height: 10, fps: 60, durationInFrames: 1 },
  );
});

void test("register validates the spec values and ids", () => {
  const spec = (id: string, over: Partial<VideoConfig>): CompositionSpec => ({
    id, scene: () => [], width: 10, height: 10, fps: 30, durationInFrames: 1, ...over,
  });
  assert.throws(() => { register([spec("ZeroFps", { fps: 0 })]); }, code("OX_SCENE"));
  assert.throws(() => { register([spec("HalfFrame", { durationInFrames: 1.5 })]); }, code("OX_SCENE"));
  assert.throws(() => { register([spec("", {})]); }, code("OX_SCENE"));
  register([spec("Once", {})]);
  assert.throws(() => { register([spec("Once", {})]); }, code("OX_SCENE"));
  // a rejected call registers nothing
  assert.throws(() => { register([spec("Fine", {}), spec("Broken", { width: -1 })]); }, code("OX_SCENE"));
  assert.equal(compositions().some((s) => s.id === "Fine"), false);
});

void test("audio(props): register takes it; resolveAudio validates the tracks and gives their defaults", () => {
  const tracks: AudioTrack[] = [
    { src: "voice.wav" },
    { src: "music.mp3", at: 30, trim: [15], volume: [[0, 0], [30, 1.5]] },
    { src: "sfx.wav", trim: [0, 10], volume: 0.5 },
  ];
  const withAudio: CompositionSpec<{ lang: string }> = {
    id: "Voiced", scene: () => [], width: 10, height: 10, fps: 30, durationInFrames: 1,
    defaultProps: { lang: "en" }, audio: ({ lang }) => (lang === "en" ? tracks : []),
  };
  register([withAudio]);
  assert.equal(compositions().some((s) => s.id === "Voiced"), true);
  assert.deepEqual(resolveAudio(withAudio, { lang: "en" }), [
    { src: "voice.wav", at: 0, trim: [0, undefined], volume: [] },
    { src: "music.mp3", at: 30, trim: [15, undefined], volume: [[0, 0], [30, 1.5]] },
    { src: "sfx.wav", at: 0, trim: [0, 10], volume: [[0, 0.5]] },
  ]);
  assert.deepEqual(resolveAudio(withAudio, { lang: "pl" }), []);
  const plain: CompositionSpec = { id: "Silent", scene: () => [], width: 10, height: 10, fps: 30, durationInFrames: 1 };
  assert.deepEqual(resolveAudio(plain, {}), []);
  // Not a function: OX_USAGE at register.
  assert.throws(() => { register([{ ...plain, id: "BadAudio", audio: [] } as unknown as CompositionSpec]); }, code("OX_USAGE"));
  // A bad result: OX_SCENE (exit code 1), as for metadata().
  const returning = (v: unknown): CompositionSpec => ({ ...plain, audio: () => v as AudioTrack[] });
  for (const v of [
    Promise.resolve([]), "voice.wav", [null], [{ src: "" }], [{ src: "a.wav", at: 1.5 }], [{ src: "a.wav", at: 2 ** 32 }],
    [{ src: "a.wav", trim: [] }], [{ src: "a.wav", trim: [3, 3] }], [{ src: "a.wav", volume: [] }], [{ src: "a.wav", volume: Infinity }],
    [{ src: "a.wav", volume: [[1, 1], [0, 1]] }], [{ src: "a.wav", volume: [[1, -1]] }], [{ src: "a.wav", loop: true }],
  ])
    assert.throws(() => resolveAudio(returning(v), {}), code("OX_SCENE"), JSON.stringify(v));
});

// ---- propsSchema ----

type Issue = { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] };
const schemaOf = (validate: (v: unknown) => unknown): PropsSchema<object> =>
  ({ "~standard": { version: 1, vendor: "test", validate } }) as PropsSchema<object>;
const failing = (...issues: Issue[]) => schemaOf(() => ({ issues }));
const specWith = (propsSchema: PropsSchema<object>, defaultProps: object = { a: 1 }): CompositionSpec => ({
  id: "Schema", scene: () => [], width: 10, height: 10, fps: 30, durationInFrames: 1, defaultProps, propsSchema,
});

void test("propsSchema: the props over defaultProps are validated; the schema's output is the props", async () => {
  const seen: unknown[] = [];
  const echo = schemaOf((v) => { seen.push(v); return { value: { ...(v as object), ok: true } }; });
  assert.deepEqual(await resolveProps(specWith(echo), { b: 2 }), { a: 1, b: 2, ok: true });
  assert.deepEqual(seen, [{ a: 1, b: 2 }]);
  // Without a schema: the merge alone.
  const plain: CompositionSpec = { id: "Plain", scene: () => [], width: 10, height: 10, fps: 30, durationInFrames: 1, defaultProps: { a: 1 } };
  assert.deepEqual(await resolveProps(plain, { a: 3 }), { a: 3 });
  assert.deepEqual(await resolveProps(plain, undefined), { a: 1 });
});

void test("propsSchema: issues name the field; OX_SCENE only when every field is one of defaultProps not given, else OX_USAGE", async () => {
  const issue = failing(
    { message: "expected a string", path: ["title"] },
    { message: "too small", path: ["items", 0, { key: "size" }] },
  );
  await assert.rejects(resolveProps(specWith(issue), { title: 3 }), (e: unknown) =>
    code("OX_USAGE")(e) &&
    (e as Error).message === "composition Schema: props field title: expected a string; props field items[0].size: too small (propsSchema)");
  // A missing required field (neither given nor in `defaultProps`): the caller must give it, OX_USAGE.
  await assert.rejects(resolveProps(specWith(failing({ message: "required", path: ["title"] })), { other: 1 }), code("OX_USAGE"));
  // A field of `defaultProps` that the given props do not replace: the spec's own fault, OX_SCENE.
  await assert.rejects(resolveProps(specWith(failing({ message: "bad", path: ["a"] })), undefined), code("OX_SCENE"));
  await assert.rejects(resolveProps(specWith(failing({ message: "bad", path: ["a"] })), { b: 1 }), code("OX_SCENE"));
  // ... but a given `a` replaces it: OX_USAGE; and one usage issue among default issues makes the whole error usage.
  await assert.rejects(resolveProps(specWith(failing({ message: "bad", path: ["a"] })), { a: 2 }), code("OX_USAGE"));
  await assert.rejects(resolveProps(specWith(failing({ message: "bad", path: ["a"] }, { message: "required", path: ["z"] })), undefined), code("OX_USAGE"));
  // An issue without a path (the whole object): OX_USAGE, with or without given props.
  await assert.rejects(resolveProps(specWith(failing({ message: "nope" })), { b: 1 }), (e: unknown) =>
    code("OX_USAGE")(e) && (e as Error).message.includes("composition Schema: props: nope"));
  await assert.rejects(resolveProps(specWith(failing({ message: "nope" })), undefined), code("OX_USAGE"));
  // Symbol keys are shown with their description.
  await assert.rejects(resolveProps(specWith(failing({ message: "x", path: [Symbol("s")] })), {}), (e: unknown) =>
    (e as Error).message.includes("props field [Symbol(s)]: x"));
});

void test("propsSchema: a Promise goes through the host's wait; a throw or a bad result fails with OX_SCENE or its reason", async () => {
  const later = schemaOf((v) => Promise.resolve({ value: v }));
  let waited = 0;
  assert.deepEqual(await resolveProps(specWith(later), {}, (p) => { waited++; return Promise.resolve(p); }), { a: 1 });
  assert.equal(waited, 1);
  const reason = new Error("schema broke");
  await assert.rejects(resolveProps(specWith(schemaOf(() => { throw reason; })), {}), (e: unknown) => e === reason);
  for (const result of [null, 42, {}, { issues: "x" }, { value: 3 }, { value: null }, { issues: [{ path: ["a"] }] }])
    await assert.rejects(resolveProps(specWith(schemaOf(() => result)), {}), (e: unknown) =>
      code("OX_SCENE")(e) && !(e instanceof PropsIssuesError), JSON.stringify(result));
  // Issues, and only issues, are a `PropsIssuesError` (`compositions` falls back to the raw defaults on it).
  await assert.rejects(resolveProps(specWith(failing({ message: "bad", path: ["a"] })), {}), (e: unknown) => e instanceof PropsIssuesError);
});

void test("register: propsSchema must be a Standard Schema v1 object, otherwise OX_USAGE", () => {
  const base: CompositionSpec = { id: "", scene: () => [], width: 10, height: 10, fps: 30, durationInFrames: 1 };
  for (const [i, bad] of [{}, () => true, { "~standard": { version: 2, validate: () => ({}) } }, { "~standard": { version: 1 } }].entries())
    assert.throws(() => { register([{ ...base, id: `BadSchema${String(i)}`, propsSchema: bad as PropsSchema<object> }]); }, code("OX_USAGE"), JSON.stringify(bad));
  register([{ ...base, id: "GoodSchema", propsSchema: schemaOf((v) => ({ value: v })) }]);
});

// ---- renderEnv ----

void test("renderEnv: set by the host; a call before that throws OX_USAGE", () => {
  assert.throws(() => renderEnv(), code("OX_USAGE"));
  setRenderEnv({ mode: "inspect", dpr: 2, subFrames: false, flags: new Set(["clash"]) });
  assert.equal(renderEnv().mode, "inspect");
  assert.equal(renderEnv().flags.has("clash"), true);
});
