// Engine test scene of `ResourceRegistry`: every asset loads once per render.
// `Shared` cuts to a new shot every 8 frames, 4 shots. Each shot mounts its own stage and loads its assets anew through
// the plain three.js loaders, with no cache of its own: two textures (`TextureLoader`), a glTF model whose buffer is an
// external `.bin` and whose texture is the first of the two images (`GLTFLoader`), a clip file (`FileLoader`, JSON) and
// an HDRI (`HDRLoader`). Every shot draws the same pictures at the same shot-relative times, so frame `f` and `f + 8`
// are the same picture. Each shot logs on stderr whether its textures are its own objects sharing their
// `TextureSource` with the first shot's, and the glTF texture's `flipY`.
// `Setter` writes `.image` on textures over a shared source (the writer gets a fresh source). `Aliases` loads one file
// under two URLs at once, and a corrupt PNG twice, one after the other. `Forms` draws a loaded image on a canvas in two
// shots (its canvas form released at the shot end and at a Soft release).
// `Hdri` cuts every 2 frames, 4 shots; each shot loads `env.hdr` anew through
// `HDRLoader` and draws it as a PMREM environment (`MeshStandardMaterial.envMap`) and as a plain map. Each frame logs
// three's count of GPU textures (`renderer.info.memory.textures`: one more per upload and per PMREM built) and each
// shot whether its texture is its own object over the first shot's `TextureSource`. `HdriOwn` is the same picture from
// textures the scene parses itself (`fetch` + `HDRLoader.createDataTexture`, outside the engine's loaders): the
// reference for the pixels. `HdriDispose` is `Hdri` where each shot also builds the PMREM with a `PMREMGenerator` of its
// own and disposes it and the generator, and disposes its texture when it unmounts; each shot logs whether its PMREMs
// (its own and the one three's renderer gave the material) are the first shot's. `HdriWrite` writes the decoded data in
// shot 1 (`HdriOwnWrite` the same on its own textures, the reference); `HdriTypes` loads the file under two parse options.
import {
  EquirectangularReflectionMapping, FloatType, ImageLoader, PMREMGenerator, type Mesh, type MeshBasicMaterial, type MeshStandardMaterial,
  type WebGLRenderTarget,
} from "three";
import { use, useEffect, useLayoutEffect, useRef } from "react";
import { useFrame as useStageClock, useThree } from "@react-three/fiber";
import { FileLoader, OrthographicCamera, TextureLoader, type DataTexture, type Texture } from "three";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import { Group, Rect, Stage, register, staticFile, useFrame } from "#engine";

const W = 64;
const H = 36;
const SHOT = 8;

const camera = (() => {
  const c = new OrthographicCamera(-1.6, 1.6, 1, -1, 0.1, 10);
  c.position.set(0, 0, 5);
  (c as OrthographicCamera & { manual: boolean }).manual = true;
  return c;
})();

interface Assets {
  readonly a: Texture;
  readonly b: Texture;
  readonly gltf: GLTF;
  readonly clips: { spin: { frames: number; turn: number } };
  readonly sky: DataTexture;
}

/** One load of every asset per shot: what a scene without a cache of its own does at each mount. */
const loads = new Map<number, Promise<Assets>>();
const assetsOf = (shot: number): Promise<Assets> => {
  let p = loads.get(shot);
  if (p === undefined) {
    p = Promise.all([
      new TextureLoader().loadAsync(staticFile("a.png")),
      new TextureLoader().loadAsync(staticFile("b.png")),
      new GLTFLoader().loadAsync(staticFile("model.gltf")),
      new FileLoader().setResponseType("json").loadAsync(staticFile("clips.json")),
      new HDRLoader().loadAsync(staticFile("sky.hdr")),
    ]).then(([a, b, gltf, clips, sky]) => ({ a, b, gltf, clips: clips as unknown as Assets["clips"], sky }));
    loads.set(shot, p);
  }
  return p;
};

const ShotView = ({ shot, frame }: { shot: number; frame: number }) => {
  const { a, b, gltf, clips, sky } = use(assetsOf(shot));
  const first = use(assetsOf(0));
  useLayoutEffect(() => {
    const map = ((gltf.scene.getObjectByName("tri") as Mesh).material as MeshBasicMaterial).map;
    console.log(`SHARED ${JSON.stringify({
      shot, own: shot === 0 || (a !== first.a && b !== first.b), a: a.source === first.a.source, b: b.source === first.b.source,
      image: a.image === first.a.image, flipY: [a.flipY, map?.flipY], gltf: map?.source === a.source,
      sky: shot === 0 || (sky !== first.sky && sky.source === first.sky.source),
    })}`);
  }, [shot, a, b, gltf, sky, first]);
  const t = (frame % clips.spin.frames) * clips.spin.turn;
  return (
    <Group x={2} y={2} w={60} h={32}>
      <Stage width={60} height={32} camera={camera} toneMapping="none">
        <mesh position={[-1, 0.45, 0]} rotation={[0, 0, t]}>
          <planeGeometry args={[0.8, 0.8]} />
          <meshBasicMaterial map={a} />
        </mesh>
        <mesh position={[0, 0.45, 0]}>
          <planeGeometry args={[0.8, 0.4]} />
          <meshBasicMaterial map={b} />
        </mesh>
        <mesh position={[1, 0.45, 0]}>
          <planeGeometry args={[0.8, 0.4]} />
          <meshBasicMaterial map={sky} />
        </mesh>
        <primitive object={gltf.scene} position={[0, -0.45, 0]} rotation={[0, 0, -t]} />
      </Stage>
    </Group>
  );
};

const Shared = () => {
  const frame = useFrame();
  const shot = Math.floor(frame / SHOT);
  return (
    <Group>
      <Rect fill="#202020" />
      <ShotView key={shot} shot={shot} frame={frame} />
    </Group>
  );
};

/** `.image` on textures over a shared source: the writer's own fresh source; the shared one and later loads unchanged (started by the first render). */
const runSetter = async () => {
  const load = (): Promise<Texture> => new TextureLoader().loadAsync(staticFile("a.png"));
  const [t1, t2] = await Promise.all([load(), load()]);
  const other = await new ImageLoader().loadAsync(staticFile("b.png"));
  const before = t2.source;
  const shared = t1.source === before;
  const aImage: unknown = t2.image;
  t1.image = other;
  const copy = t2.clone();
  copy.image = other;
  const t3 = await load();
  // The same for an HDRI's textures.
  const hdr = (): Promise<DataTexture> => new HDRLoader().loadAsync(staticFile("env.hdr"));
  const [h1, h2] = await Promise.all([hdr(), hdr()]);
  const hdrSource = h2.source;
  const pixel = { data: new Uint16Array(4), width: 1, height: 1 };
  h1.image = pixel;
  const h3 = await hdr();
  return {
    shared,
    t1: t1.image === other && t1.source !== before,
    copy: copy.image === other && copy.source !== before,
    t2: t2.source === before && t2.image === aImage,
    t3: t3.source === before && t3.image === aImage,
    hdri: h1.source !== hdrSource && h1.image === pixel && h2.source === hdrSource && h3.source === hdrSource && h3.image !== pixel,
  };
};
let setter: ReturnType<typeof runSetter> | undefined;

const Setter = () => {
  const result = use((setter ??= runSetter()));
  useLayoutEffect(() => {
    console.log(`SETTER ${JSON.stringify(result)}`);
  }, [result]);
  return <Rect fill="#202020" />;
};

/**
 * `Forms`: a shot change at frame 32 (shot 0 is 32 frames, so a forced Governor check at frame
 * 29 falls inside it). Each shot loads `a.png` anew through `TextureLoader` and draws its image on a canvas at every
 * frame; the stage only marks the shot. The image's premultiplied canvas form goes at the shot end and at a Soft
 * release, and counts in the image entry's cost while it is held.
 */
const FSHOT = 32;
const formLoads = new Map<number, Promise<Texture>>();
interface FormCanvas { width: number; height: number; getContext(kind: "2d"): { drawImage(image: unknown, x: number, y: number): void } }
const FormsView = ({ shot }: { shot: number }) => {
  let p = formLoads.get(shot);
  if (p === undefined) formLoads.set(shot, (p = new TextureLoader().loadAsync(staticFile("a.png"))));
  const a = use(p);
  const frame = useFrame();
  useLayoutEffect(() => {
    const doc = (globalThis as unknown as { document: { createElement(tag: "canvas"): FormCanvas } }).document;
    const canvas = doc.createElement("canvas");
    canvas.width = canvas.height = 8;
    canvas.getContext("2d").drawImage(a.image, 0, 0);
  }, [a, frame]);
  return (
    <Group x={2} y={2} w={60} h={32}>
      <Stage width={60} height={32} camera={camera} toneMapping="none" />
    </Group>
  );
};
const Forms = () => {
  const frame = useFrame();
  const shot = frame < FSHOT ? 0 : 1;
  return (
    <Group>
      <Rect fill="#202020" />
      <FormsView key={shot} shot={shot} />
    </Group>
  );
};

/** The outcome of a load: `ok`, or the error's OX code. */
const outcome = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: unknown) => String((e as { code?: unknown }).code));

const runAliases = async () => {
  const files = await Promise.all([
    new FileLoader().loadAsync(staticFile("clips.json")),
    new FileLoader().loadAsync("asset://./clips.json"),
  ]);
  const first = await outcome(new TextureLoader().loadAsync(staticFile("bad.png")));
  const second = await outcome(new TextureLoader().loadAsync(staticFile("bad.png")));
  return { same: files[0] === files[1], text: files[1], bad: [first, second] };
};
let aliases: ReturnType<typeof runAliases> | undefined;

const Aliases = () => {
  const result = use((aliases ??= runAliases()));
  useLayoutEffect(() => {
    console.log(`ALIASES ${JSON.stringify(result)}`);
  }, [result]);
  return <Rect fill="#202020" />;
};

const HSHOT = 2;

/** A write into an HDRI texture's data: red off (half float 0), then `needsUpdate`. */
const redOff = (t: DataTexture): void => {
  const data = t.image.data as Uint16Array;
  for (let i = 0; i < data.length; i += 4) data[i] = 0;
  t.needsUpdate = true;
};

/**
 * One load of `env.hdr` per shot, through the engine's loaders (`HDRLoader`) or parsed by the scene itself (`own`).
 * `write`: the data written (`redOff`) in shot 1, which writes the engine's one decoded copy for every later load too;
 * the scene's own textures are separate, so they are written in every shot from 1 on, for the same pictures.
 */
const envs = new Map<string, Promise<DataTexture>>();
const envOf = (own: boolean, shot: number, write = false): Promise<DataTexture> => {
  const key = `${String(own)}:${String(shot)}:${String(write)}`;
  let p = envs.get(key);
  if (p === undefined) {
    p = (own
      ? fetch(staticFile("env.hdr")).then((r) => r.arrayBuffer()).then((bytes) => new HDRLoader().createDataTexture(bytes))
      : new HDRLoader().loadAsync(staticFile("env.hdr"))
    ).then((t) => {
      t.mapping = EquirectangularReflectionMapping;
      if (write && (own ? shot >= 1 : shot === 1)) redOff(t);
      return t;
    });
    envs.set(key, p);
  }
  return p;
};

/** three's count of GPU textures after the frames drawn so far (one more per upload and per PMREM). */
const Probe = ({ frame }: { frame: number }) => {
  const { gl } = useThree();
  useLayoutEffect(() => {
    console.log(`HDRI ${JSON.stringify({ frame, textures: gl.info.memory.textures })}`);
  }, [gl, frame]);
  return null;
};

type EnvMode = "engine" | "own" | "dispose" | "write" | "ownWrite";

/** `HdriDispose`: the first shot's PMREMs, its own generator's and the renderer's for its material. */
const firstPmrem: { own?: WebGLRenderTarget; material?: unknown } = {};

/**
 * `HdriDispose`: in the shot's first draw a `PMREMGenerator` of its own builds the PMREM, which is disposed with the
 * generator; at the shot's 2nd frame the PMREM three's renderer gave the material; the texture disposed at unmount.
 */
const Disposer = ({ shot, frame, env, material }: {
  shot: number; frame: number; env: Texture; material: { readonly current: MeshStandardMaterial | null };
}) => {
  const { gl } = useThree();
  const built = useRef(false);
  useStageClock(() => {
    if (built.current) return;
    built.current = true;
    const generator = new PMREMGenerator(gl);
    const rt = generator.fromEquirectangular(env);
    firstPmrem.own ??= rt;
    console.log(`PMREM ${JSON.stringify({ shot, own: rt === firstPmrem.own })}`);
    rt.dispose();
    generator.dispose();
  });
  useLayoutEffect(() => {
    if (frame % HSHOT !== 1 || material.current === null) return;
    const envMap = (gl.properties.get(material.current) as { envMap?: unknown }).envMap;
    firstPmrem.material ??= envMap;
    console.log(`MATERIAL ${JSON.stringify({ shot, pmrem: envMap !== undefined && envMap === firstPmrem.material })}`);
  }, [gl, shot, frame, material]);
  useEffect(() => () => {
    env.dispose();
  }, [env]);
  return null;
};

const EnvView = ({ mode, shot, frame }: { mode: EnvMode; shot: number; frame: number }) => {
  const own = mode === "own" || mode === "ownWrite";
  const write = mode === "write" || mode === "ownWrite";
  const env = use(envOf(own, shot, write));
  const first = use(envOf(own, 0, write));
  const material = useRef<MeshStandardMaterial>(null);
  useLayoutEffect(() => {
    console.log(`ENV ${JSON.stringify({ shot, own: shot === 0 || env !== first, source: env.source === first.source })}`);
  }, [shot, env, first]);
  return (
    <Group x={2} y={2} w={60} h={32}>
      <Stage width={60} height={32} camera={camera} toneMapping="none">
        <mesh position={[-0.8, 0, 0]}>
          <sphereGeometry args={[0.8, 32, 16]} />
          <meshStandardMaterial ref={material} envMap={env} metalness={1} roughness={0.35} />
        </mesh>
        <mesh position={[0.85, 0, 0]}>
          <planeGeometry args={[1.4, 0.7]} />
          <meshBasicMaterial map={env} />
        </mesh>
        <Probe frame={frame} />
        {mode === "dispose" && <Disposer shot={shot} frame={frame} env={env} material={material} />}
      </Stage>
    </Group>
  );
};

/** One file under two parse options: `HDRLoader`'s default (half floats) and `FloatType`. */
const runTypes = async () => {
  const [half, float] = await Promise.all([
    new HDRLoader().loadAsync(staticFile("env.hdr")),
    new HDRLoader().setDataType(FloatType).loadAsync(staticFile("env.hdr")),
  ]);
  return { types: [half.type, float.type], data: [half.image.data?.constructor.name, float.image.data?.constructor.name], same: half.source === float.source };
};
let types: ReturnType<typeof runTypes> | undefined;

const HdriTypes = () => {
  const result = use((types ??= runTypes()));
  useLayoutEffect(() => {
    console.log(`TYPES ${JSON.stringify(result)}`);
  }, [result]);
  return <Rect fill="#202020" />;
};

const hdri = (mode: EnvMode) => function Hdri() {
  const frame = useFrame();
  const shot = Math.floor(frame / HSHOT);
  return (
    <Group>
      <Rect fill="#202020" />
      <EnvView key={shot} mode={mode} shot={shot} frame={frame} />
    </Group>
  );
};

register([
  { id: "Shared", component: Shared, width: W, height: H, fps: 30, durationInFrames: 4 * SHOT },
  { id: "Hdri", component: hdri("engine"), width: W, height: H, fps: 30, durationInFrames: 4 * HSHOT },
  { id: "HdriOwn", component: hdri("own"), width: W, height: H, fps: 30, durationInFrames: 4 * HSHOT },
  { id: "HdriDispose", component: hdri("dispose"), width: W, height: H, fps: 30, durationInFrames: 4 * HSHOT },
  { id: "HdriWrite", component: hdri("write"), width: W, height: H, fps: 30, durationInFrames: 4 * HSHOT },
  { id: "HdriOwnWrite", component: hdri("ownWrite"), width: W, height: H, fps: 30, durationInFrames: 4 * HSHOT },
  { id: "HdriTypes", component: HdriTypes, width: W, height: H, fps: 30, durationInFrames: 1 },
  { id: "Setter", component: Setter, width: W, height: H, fps: 30, durationInFrames: 1 },
  { id: "Aliases", component: Aliases, width: W, height: H, fps: 30, durationInFrames: 1 },
  { id: "Forms", component: Forms, width: W, height: H, fps: 30, durationInFrames: FSHOT + 4 },
]);
