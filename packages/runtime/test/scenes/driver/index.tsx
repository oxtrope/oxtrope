// Engine test scene for the `render()` driver and the headless `<Stage>` host. Each composition records what it saw in
// `log`; the fixture reads it after the run.
import { startTransition, Suspense, use, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { addAfterEffect, addEffect, useFrame as useStageClock, useThree } from "@react-three/fiber";
import {
  BoxGeometry, CubeCamera, Group, InstancedMesh, MathUtils, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Sprite, SpriteMaterial, Texture, Vector2,
  WebGLCubeRenderTarget, WebGLRenderTarget,
  type Material,
} from "three";
import { PLYExporter } from "three/examples/jsm/exporters/PLYExporter.js";
import {
  From, Group as Group2d, Ready, Rect, Shot, Sprite as Sprite2d, Stage, Svg, register, renderEnv, staticFile, useFrame, useStageBuffer,
  useVideo, type AudioTrack, type CanvasSource,
} from "#engine";
// Scenes without React: specs with `scene` go through the runtime's own `register`.
import { register as registerScenes, type SceneContext } from "@oxtrope/runtime";
// Host-only: a runtime promise with a loader key, as the loader shims register theirs.
import { track } from "@oxtrope/runtime/frontend";
import type { Node2D } from "@oxtrope/2d";
// The React frontend's `scene` itself, to count its passes (`passCounted`).
import { reactScene } from "../../../../react/src/frontend.ts";

export const log: unknown[] = [];

const say = (line: string): void => {
  process.stderr.write(line + "\n");
};

/** A promise per key that resolves after `ms` on a real timer; optionally a runtime promise with that key. */
const later = (() => {
  const cache = new Map<string, Promise<string>>();
  return (key: string, ms: number, tracked: boolean): Promise<string> => {
    let p = cache.get(key);
    if (p === undefined) {
      p = new Promise<string>((resolve) => setTimeout(() => { resolve(key); }, ms));
      if (tracked) void track(key, p);
      cache.set(key, p);
    }
    return p;
  };
})();

// ---- Hooks: React hooks through the project's own `react` copy, own time ----

/** Logs once per committed frame (a frame commits more than once, also while it settles). */
const useLogFrame = (frame: number, entry: () => Record<string, unknown>, when = true): void => {
  useLayoutEffect(() => {
    if (when) log.push(entry());
  }, [frame]);
};

const Late = () => {
  const late = useFrame();
  useLogFrame(late, () => ({ late }));
  return null;
};

const Hooks = ({ label }: { label: string }) => {
  const frame = useFrame();
  const [first] = useState(frame);
  const doubled = useMemo(() => frame * 2, [frame]);
  const video = useVideo();
  useLogFrame(frame, () => ({ label, frame, first, doubled, video, mode: renderEnv().mode }));
  return (
    <From frame={2}>
      <Late />
    </From>
  );
};

// ---- Readiness: suspensions under the root <Ready> ----

const Waits = () => {
  const frame = useFrame();
  const tracked = use(later(`test:tracked/${String(frame)}`, 20, true));
  const plain = use(later(`test:plain/${String(frame)}`, 40, false));
  useLogFrame(frame, () => ({ frame, tracked, plain }));
  return null;
};

let never: Promise<string> | undefined;

const Never = () => {
  say("suspended");
  use((never ??= track("asset://models/never.glb", new Promise<string>(() => undefined))));
  return null;
};

// Steps: each resolves a fallback within the limit, all together take longer than it.
const Step = ({ n }: { n: number }): ReactNode => {
  const frame = useFrame();
  use(later(`test:step/${String(frame)}/${String(n)}`, 150, false));
  useLogFrame(frame, () => ({ frame, steps: n }), n === 3);
  if (n === 3) return null;
  return (
    <Ready>
      <Step n={n + 1} />
    </Ready>
  );
};

const Steps = () => <Step n={1} />;

// A state value set by a passive effect: current when the stage is drawn (settling yields to the event loop).
const Effect = () => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useEffect(() => {
    setV(frame);
  }, [frame]);
  return (
    <Stage width={16} height={9}>
      <EffectProbe v={v} />
    </Stage>
  );
};

const EffectProbe = ({ v }: { v: number }) => {
  const frame = useFrame();
  useStageClock(() => {
    log.push({ frame, v });
  });
  return null;
};

// Many frames that never suspend: a signal must still end the run (settling races session.failed()).
const Long = () => {
  const frame = useFrame();
  useLogFrame(frame, () => {
    if (frame === 0) say("started");
    return { frame };
  });
  return null;
};

// `performance` entries: React's development build adds `performance.measure` entries on every commit.
const Entries = () => {
  const frame = useFrame();
  useLogFrame(frame, () => ({ frame, entries: performance.getEntries().length }));
  return null;
};

const Throws = () => {
  throw new Error("scene boom");
};

// ---- Seeded `Math.random` across settling passes and in the draw ----

/** One entry per frame; each commit pass overwrites `commit`, so it holds the drawn (last) pass's values. */
const randomDraws = new Map<number, Record<string, unknown>>();
/** The first frame this process renders suspends on a runtime load: it takes more settling passes. */
let firstRandomFrame: number | undefined;

const SuspendsFirst = ({ frame }: { frame: number }) => {
  firstRandomFrame ??= frame;
  if (frame === firstRandomFrame) use(later("test:random/first", 30, true));
  return null;
};

const RandomClock = ({ entry }: { entry: Record<string, unknown> }) => {
  useStageClock(() => {
    entry.draw = [Math.random(), Math.random()];
  });
  return null;
};

const RandomPasses = () => {
  const frame = useFrame();
  let entry = randomDraws.get(frame);
  if (entry === undefined) {
    entry = { kind: "random", frame };
    randomDraws.set(frame, entry);
    log.push(entry);
  }
  entry.commit = [Math.random(), Math.random()];
  return (
    <>
      <Stage width={16} height={9}>
        <RandomClock entry={entry} />
      </Stage>
      <Ready>
        <SuspendsFirst frame={frame} />
      </Ready>
    </>
  );
};

// ---- The headless <Stage> ----

const Probe = () => {
  const frame = useFrame(); // own time, bridged into the R3F root
  const buffer = useStageBuffer();
  const { gl, scene, camera, size } = useThree();
  const loaded = use(later(`test:stage/${String(frame)}`, 20, true)); // under the stage's own <Ready>
  useLayoutEffect(() => {
    const before = addEffect((t) => { log.push({ kind: "before", t }); });
    const afterward = addAfterEffect((t) => { log.push({ kind: "after", t }); });
    return () => {
      before();
      afterward();
    };
  }, []);
  useStageClock((state) => {
    log.push({ kind: "advance", frame, elapsed: state.clock.elapsedTime, renders: gl.info.render.frame });
  });
  useLayoutEffect(() => {
    let outside: unknown = "drawn";
    try {
      gl.render(scene, camera);
    } catch (err) {
      outside = (err as { code?: unknown }).code;
    }
    log.push({ kind: "commit", frame, loaded, buffer, size: [size.width, size.height], outside });
  }, [frame]);
  return (
    <mesh>
      <boxGeometry />
      <meshBasicMaterial />
    </mesh>
  );
};

const StageScene = () => (
  <Stage width={160} height={90} dpr={2} camera={{ position: [0, 0, 5] }}>
    <Probe />
  </Stage>
);

const Bad = () => {
  throw new Error("stage boom");
};

const StageThrows = () => (
  <Stage width={16} height={9}>
    <Bad />
  </Stage>
);

// ---- Shots: layers in shots; a nested <Shot> or a layer outside an active <Shot> is a scene error ----

const ShotProbe = ({ name }: { name: string }) => {
  const frame = useFrame();
  useStageClock(() => {
    log.push({ name, frame });
  });
  return null;
};

const shotStage = (name: string) => (
  <Stage width={16} height={9}>
    <ShotProbe name={name} />
  </Stage>
);

// A stage alone until frame 2, then two shots, overlapping at frame 4.
const Shots = () => {
  const frame = useFrame();
  return (
    <>
      {frame < 2 && shotStage("loose")}
      {frame >= 2 && frame < 5 && <From frame={2}><Shot transform={{ x: 0.5 }}>{shotStage("first")}</Shot></From>}
      <From frame={4}><Shot opacity={0.5}>{shotStage("second")}</Shot></From>
    </>
  );
};

// ---- The NoGpu dry run: the 2D lowering and submit_packet validate-only ----

// HTML in a frame is refused as in a render: code 1 with the element path.
const HtmlScene = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    log.push({ html: frame });
  }, [frame]);
  return (
    <Group2d x={4}>
      <Rect fill="red" />
      <div>
        <span className="label">frame {frame}</span>
      </div>
    </Group2d>
  );
};

const ForeignObject = () => (
  <Group2d x={4}>
    <Svg viewBox="0 0 10 10">
      <rect width={10} height={10} fill="red" />
      <foreignObject width={10} height={10} />
    </Svg>
  </Group2d>
);

/** `n` isolated-opacity groups, each with two layers, so none folds (at most 15 deep). */
const nestGroups = (n: number): ReactNode =>
  n === 0 ? <Rect fill="red" /> : <Group2d opacity={0.5}><Rect fill="blue" />{nestGroups(n - 1)}</Group2d>;
const Deep = ({ depth }: { depth: number }) => <>{nestGroups(depth)}</>;

const MissingImage = () => <Group2d x={2}><Sprite2d src={staticFile("img/missing.png")} /></Group2d>;
// With a cutout or a fit the Sprite needs the size first: the same refusal, from the packet.
const MissingImageUv = () => <Group2d x={2}><Sprite2d src={staticFile("img/missing.png")} uv={{ x: 0, y: 0, w: 2, h: 2 }} /></Group2d>;
const MissingImageCover = () => <Group2d x={2}><Sprite2d src={staticFile("img/missing.png")} fit="cover" /></Group2d>;

/** The library's `img/atlas.png` is 8×4: a cutout within it draws, one past it is code 1. */
const Atlas = ({ w }: { w: number }) => {
  const frame = useFrame();
  useLayoutEffect(() => {
    log.push({ atlas: frame });
  }, [frame]);
  return <Group2d x={2}><Sprite2d src={staticFile("img/atlas.png")} uv={{ x: 0, y: 0, w, h: 4 }} /></Group2d>;
};

/** A canvas that counts its pixel reads: the dry run takes its handle and size without reading it. */
let countedCanvas: (CanvasSource & { reads: number }) | undefined;
const counted = (): CanvasSource & { reads: number } => {
  if (countedCanvas === undefined) {
    const canvas: CanvasSource & { reads: number } = {
      width: 6, height: 3, reads: 0,
      getContext: () => ({
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          canvas.reads++;
          return { data: new Uint8ClampedArray(w * h * 4) };
        },
      }),
    };
    countedCanvas = canvas;
  }
  return countedCanvas;
};

const CanvasSprite = () => {
  const frame = useFrame();
  const canvas = counted();
  useLayoutEffect(() => {
    log.push({ canvas: frame, reads: canvas.reads });
  }, [frame]);
  return <Group2d x={3}><Sprite2d src={canvas} uv={{ x: 1, y: 0, w: 4, h: 3 }} /></Group2d>;
};

const ShotNested = () => (
  <Shot>
    <Shot>{shotStage("inner")}</Shot>
  </Shot>
);

// The loose stage stays after the shot starts at frame 3: a panel below the shot.
const ShotLoose = () => (
  <>
    {shotStage("loose")}
    <From frame={3}><Shot>{shotStage("shot")}</Shot></From>
  </>
);

// ---- NullRenderer: the stage's `gl` without a GPU ----

// One material per kind, made in a fixed order: three sorts opaque items by material id before depth.
const materials = (() => {
  let made: { opaque: MeshBasicMaterial; later: MeshBasicMaterial; hidden: MeshBasicMaterial; glass: MeshBasicMaterial } | undefined;
  return () => (made ??= {
    opaque: new MeshBasicMaterial(),
    later: new MeshBasicMaterial(), // a higher id than `opaque`
    hidden: new MeshBasicMaterial({ visible: false }),
    glass: new MeshBasicMaterial({ transparent: true, opacity: 0.5 }),
  });
})();

/** What the stage's renderer called during the current frame, in order. */
const calls: string[] = [];

/** A mesh whose `onBeforeRender`/`onAfterRender` record their name and arguments. */
function probeMesh(name: string, material: Material | Material[], at: [number, number, number], instanced = false): Mesh {
  const geometry = new BoxGeometry(0.5, 0.5, 0.5);
  const mesh = instanced ? new InstancedMesh(geometry, material, 1) : new Mesh(geometry, material);
  mesh.name = name;
  mesh.position.set(...at);
  mesh.onBeforeRender = (_renderer, scene, camera, geometry, mat, given) => {
    const args = scene instanceof Scene && camera instanceof PerspectiveCamera && geometry === mesh.geometry;
    // three passes the geometry group (or null); its types say an Object3D `Group`
    const group = given as unknown as { readonly materialIndex?: number } | null;
    calls.push(`before:${name}${args ? "" : " (bad args)"}${group === null ? "" : ` group ${String(group.materialIndex)}`}${mat === materials().glass ? " glass" : ""}`);
  };
  mesh.onAfterRender = () => {
    calls.push(`after:${name}`);
  };
  return mesh;
}

/** The scene graph of `NullRender`: visible, layers, frustum, material visibility, render order, a nested render. */
function nullScene(): { root: Group; mini: Scene; miniCamera: PerspectiveCamera; target: WebGLRenderTarget } {
  const { opaque, later, hidden, glass } = materials();
  const root = new Group();
  const sky = probeMesh("sky", opaque, [1000, 0, 0]);
  sky.frustumCulled = false; // off screen, but not culled
  sky.renderOrder = -10;
  const culled = probeMesh("culled", opaque, [1000, 0, 0]);
  const near = probeMesh("near", opaque, [0, 0, 2]);
  const far = probeMesh("far", opaque, [0, 0, -3]);
  // Nearer than every `opaque` mesh: a later material, and the same material on an instanced mesh (variant 2).
  const nearest = probeMesh("nearest", later, [0, 0.3, 4]);
  const instanced = probeMesh("instanced", opaque, [0, -0.3, 3.5], true);
  const multi = probeMesh("multi", [opaque, hidden], [1, 0, 1]);
  const invisible = probeMesh("invisible", hidden, [0, 1, 0]);
  const hiddenParent = probeMesh("hidden", opaque, [0, -1, 0]);
  hiddenParent.visible = false;
  hiddenParent.add(probeMesh("hidden-child", opaque, [0, 0, 0]));
  const layered = probeMesh("layered", opaque, [-1, 0, 0]);
  layered.layers.set(2); // the camera sees layer 0 only; its child is on layer 0
  layered.add(probeMesh("layered-child", opaque, [0, 0, 0]));
  const glassFront = probeMesh("glass-front", glass, [0, 0.5, 2]);
  const glassBack = probeMesh("glass-back", glass, [0, 0.5, -2]);
  glass.onBeforeRender = (_r, _s, _c, _g, object) => {
    calls.push(`material:${object.name}`);
  };
  // A group's render order orders its subtree before everything else's own (three's `groupOrder`).
  const front = new Group();
  front.renderOrder = -5;
  front.add(probeMesh("grouped", opaque, [0, -0.5, 0]));
  const sprite = new Sprite(new SpriteMaterial({ transparent: true }));
  sprite.onBeforeRender = () => { calls.push("before:sprite"); };
  sprite.onAfterRender = () => { calls.push("after:sprite"); };
  root.add(sky, culled, near, far, nearest, instanced, multi, invisible, hiddenParent, layered, glassFront, glassBack, front, sprite);

  // A mirror-like nested render: `near` draws another scene into a target once per frame.
  const mini = new Scene();
  mini.add(probeMesh("mini", opaque, [0, 0, 0]));
  mini.onBeforeRender = () => { calls.push("mini:before"); };
  mini.onAfterRender = () => { calls.push("mini:after"); };
  const miniCamera = new PerspectiveCamera();
  miniCamera.position.set(0, 0, 5);
  const target = new WebGLRenderTarget(4, 4);
  return { root, mini, miniCamera, target };
}

const NullProbe = () => {
  const frame = useFrame();
  const { gl, scene, camera, size } = useThree();
  const [graph] = useState(nullScene);
  const now = useMemo(() => ({ frame }), []);
  now.frame = frame;
  const [firstSize] = useState(() => [size.width, size.height]);
  useLayoutEffect(() => {
    const near = graph.root.getObjectByName("near") as Mesh;
    let mirrored = -1;
    near.onBeforeRender = (renderer) => {
      calls.push("before:near");
      if (mirrored === renderer.info.render.frame) return;
      mirrored = renderer.info.render.frame;
      const previous = renderer.getRenderTarget();
      renderer.setRenderTarget(graph.target);
      renderer.render(graph.mini, graph.miniCamera);
      calls.push(`target restored: ${String(renderer.getRenderTarget() === graph.target)}`);
      renderer.setRenderTarget(previous);
    };
    scene.onBeforeRender = (_r, _s, cam) => {
      calls.push(`scene:before${cam === camera ? "" : " (other camera)"}`);
    };
    scene.onAfterRender = (renderer, _s, cam) => {
      calls.push(`scene:after${cam === camera ? "" : " (other camera)"}`);
      const buffer = renderer.getDrawingBufferSize(new Vector2());
      const { info } = renderer;
      log.push({ kind: "null", frame: now.frame, calls: calls.splice(0), renders: info.render.frame, buffer: [buffer.x, buffer.y], drawCalls: info.render.calls });
      // `info.autoReset`: a sentinel draw count, kept by the next frame's render() only while autoReset is off (frame 1)
      info.render.calls = 7;
      info.autoReset = now.frame !== 0;
    };
    // A split screen's side (a camera with a cropped view): the scene sets `aspect`; the runner never overwrites it.
    if (camera instanceof PerspectiveCamera) {
      camera.aspect = 0.25;
      camera.updateProjectionMatrix();
    }
  }, [graph, scene, camera]);
  useStageClock(() => {
    log.push({ kind: "clock", frame, aspect: (camera as PerspectiveCamera).aspect, size: firstSize, target: gl.getRenderTarget() === null });
  });
  return <primitive object={graph.root} />;
};

const NullRender = () => (
  <Stage width={200} height={100} dpr={2} camera={{ position: [0, 0, 10] }}>
    <NullProbe />
  </Stage>
);

/** A render-list item as `setOpaqueSort`/`setTransparentSort` comparators get it (three's `WebGLRenderList` item). */
interface SortItem {
  readonly object: { readonly name: string };
}
const byName = (a: SortItem, b: SortItem): number => (a.object.name < b.object.name ? -1 : a.object.name > b.object.name ? 1 : 0);

/**
 * `setOpaqueSort`/`setTransparentSort` order the objects `render()` visits: frame 0 with
 * three's default sorts, frame 1 with custom ones (opaque by name descending, transparent by name ascending),
 * frame 2 after `null` restores the defaults. Also logs the pixel ratio of a stage without `dpr` (`--dpr`).
 */
const NullSortProbe = () => {
  const frame = useFrame();
  const { gl, scene } = useThree();
  const [root] = useState(() => {
    const { opaque, glass } = materials();
    const group = new Group();
    const mesh = (name: string, material: Material, z: number): Mesh => {
      const m = new Mesh(new BoxGeometry(0.5, 0.5, 0.5), material);
      m.name = name;
      m.position.set(0, 0, z);
      m.onBeforeRender = () => { calls.push(name); };
      return m;
    };
    // default: opaque front to back (a, b, c), transparent back to front (y, x)
    group.add(mesh("b", opaque, 0), mesh("a", opaque, 2), mesh("c", opaque, -2), mesh("x", glass, 1), mesh("y", glass, -1));
    return group;
  });
  const now = useMemo(() => ({ frame }), []);
  now.frame = frame;
  useLayoutEffect(() => {
    scene.onBeforeRender = () => {
      const custom = now.frame === 1;
      gl.setOpaqueSort(custom ? (a: SortItem, b: SortItem) => byName(b, a) : null);
      gl.setTransparentSort(custom ? byName : null);
    };
    scene.onAfterRender = (renderer) => {
      log.push({ kind: "sort", frame: now.frame, calls: calls.splice(0), pixelRatio: renderer.getPixelRatio(), dpr: renderEnv().dpr });
    };
  }, [scene, gl]);
  return <primitive object={root} />;
};

const NullSorts = () => (
  <Stage width={200} height={100} camera={{ position: [0, 0, 10] }}>
    <NullSortProbe />
  </Stage>
);

/**
 * `CubeCamera.update` in a stage's draw (R3F `useFrame`): it reads `coordinateSystem`, renders the scene once per cube
 * face into its target, then restores the renderer's target, cube face and mip level.
 */
const NullCubeProbe = () => {
  const frame = useFrame();
  const { gl, scene } = useThree();
  const [cube] = useState(() => {
    const camera = new CubeCamera(0.1, 100, new WebGLCubeRenderTarget(4));
    const probe = new Mesh(new BoxGeometry(0.5, 0.5, 0.5), materials().opaque);
    return { camera, probe };
  });
  useStageClock(() => {
    const before = new WebGLRenderTarget(2, 2);
    gl.setRenderTarget(before, 2, 1);
    const faces: number[] = [];
    const walks = gl.info.render.frame;
    cube.probe.onBeforeRender = (renderer) => { faces.push(renderer.getActiveCubeFace()); };
    cube.camera.update(gl, scene);
    cube.probe.onBeforeRender = () => undefined;
    log.push({
      kind: "cube", frame, faces, walks: gl.info.render.frame - walks,
      restored: [gl.getRenderTarget() === before, gl.getActiveCubeFace(), gl.getActiveMipmapLevel()],
    });
    gl.setRenderTarget(null);
  });
  return <primitive object={cube.probe} />;
};

const NullCube = () => (
  <Stage width={200} height={100} camera={{ position: [0, 0, 10] }}>
    <NullCubeProbe />
  </Stage>
);

// ---- requestAnimationFrame: a queue drained to empty inside the frame ----

const g = globalThis as unknown as {
  requestAnimationFrame: (cb: (t: number) => void) => number;
  cancelAnimationFrame: (handle: number) => void;
};

/** Logs `entry()` in each frame's draw (inside a `<Stage>`'s clock). */
const AtDraw = ({ entry }: { entry: () => Record<string, unknown> }) => {
  useStageClock(() => {
    log.push(entry());
  });
  return null;
};

const drawLog = (entry: () => Record<string, unknown>, children?: ReactNode) => (
  <Stage width={16} height={9}>
    <AtDraw entry={entry} />
    {children}
  </Stage>
);

/** What the queue did per frame: callback runs in order, with their timestamps. */
const rafRuns = new Map<number, unknown[]>();
const runsOf = (frame: number): unknown[] => {
  let runs = rafRuns.get(frame);
  if (runs === undefined) {
    runs = [];
    rafRuns.set(frame, runs);
  }
  return runs;
};

/** Three's `PLYExporter.parse(…, onDone)` calls `onDone` from a rAF callback: it runs before the draw. */
const plyDone = new Map<number, number>();
const RafExporter = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    const mesh = new Mesh(new BoxGeometry());
    new PLYExporter().parse(mesh, (ply) => {
      plyDone.set(frame, ply.length);
    }, {});
  }, [frame]);
  return drawLog(() => ({ frame, plyBytes: plyDone.get(frame) ?? null }));
};

/**
 * HTML's map of animation frame callbacks per pass: a snapshot runs in order with `virtualNowMs`; a callback queued
 * by a callback runs in the next pass; `cancelAnimationFrame` before the run (also by an earlier callback of the same
 * snapshot) keeps it from running; a non-callable argument is a TypeError; handles are positive and increasing.
 */
/** The passes of each frame so far (`passCounted`): a component may render in some of them only. */
const passes = new Map<number, number>();
/**
 * `component` as its `scene`, its passes counted in `passes`. With `log`, one entry per frame: its passes and the
 * 2D nodes of the last one, which is what the frame draws.
 */
const passCounted = <P extends object>(
  component: (props: P) => ReactNode, logged = false,
): { scene: (ctx: SceneContext<P>) => Node2D[]; dispose: () => void } => {
  const { scene, dispose } = reactScene(component);
  let entry: Record<string, unknown> = {};
  return {
    dispose,
    scene: (ctx) => {
      const { frame } = ctx;
      const pass = (passes.get(frame) ?? 0) + 1;
      passes.set(frame, pass);
      const nodes = scene(ctx);
      if (pass === 1) entry = { frame };
      if (pass === 1 && logged) log.push(entry);
      Object.assign(entry, { passes: pass, drawn: nodes.filter((n) => n.kind !== "Stage") });
      return nodes;
    },
  };
};
const RafQueue = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    const runs = runsOf(frame);
    const handles: number[] = [];
    const queue = (name: string, then?: () => void): number => {
      const h = g.requestAnimationFrame((t) => {
        runs.push([name, t, passes.get(frame)]);
        then?.();
      });
      handles.push(h);
      return h;
    };
    queue("a", () => {
      g.cancelAnimationFrame(later);
      queue("a-child", () => queue("a-grandchild"));
    });
    const later = queue("cancelled-by-a");
    const gone = queue("cancelled-at-once");
    g.cancelAnimationFrame(gone);
    g.cancelAnimationFrame(123_456_789); // an unknown handle: nothing happens
    queue("b");
    let typeError = false;
    try {
      g.requestAnimationFrame(42 as unknown as () => void);
    } catch (err) {
      typeError = err instanceof TypeError;
    }
    runs.push(["typeError", typeError]);
    runs.push(["handles", handles.every((h, i) => h > 0 && (i === 0 || h > (handles[i - 1] ?? 0)))]);
  }, [frame]);
  return drawLog(() => ({ frame, runs: rafRuns.get(frame) ?? [] }));
};

/**
 * `useEffect` without deps that queues a callback and cancels it in its cleanup: every commit queues one. The
 * callback writes the timestamp and the first value of the drain's `r` seed, and sets state only when it changed
 * (React schedules an update for every `setState` once a fiber's alternate holds stale lanes, even with an equal
 * value), so the frame settles; seek equals sequential.
 */
const RafEffect = () => {
  const frame = useFrame();
  const [state, setState] = useState({ t: -1, r: -1 });
  useEffect(() => {
    const id = g.requestAnimationFrame((now) => {
      const r = Math.random();
      if (state.t !== now || state.r !== r) setState({ t: now, r });
    });
    return () => {
      g.cancelAnimationFrame(id);
    };
  });
  return drawLog(() => ({ frame, ...state }));
};

/** The drawn (last) commit's value per frame: one entry per frame, overwritten by every commit pass. */
const lastCommit = new Map<string, Record<string, unknown>>();
const useLastCommit = (key: string, frame: number, value: unknown): void => {
  useLayoutEffect(() => {
    let entry = lastCommit.get(`${key}/${String(frame)}`);
    if (entry === undefined) {
      entry = { frame };
      lastCommit.set(`${key}/${String(frame)}`, entry);
      log.push(entry);
    }
    entry.v = value;
  });
};

/** A callback that defers its `setState` by a promise: the update comes in the turn after the drain. */
const RafDeferred = () => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useLayoutEffect(() => {
    g.requestAnimationFrame(() => {
      void Promise.resolve().then(() => { setV(frame); });
    });
  }, [frame]);
  useLastCommit("deferred", frame, v);
  return null;
};

/** The same from `useEffect` without deps (cancelled in its cleanup), setting state only when it changed. */
const RafDeferredEffect = () => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useEffect(() => {
    const id = g.requestAnimationFrame(() => {
      void Promise.resolve().then(() => {
        if (v !== frame) setV(frame);
      });
    });
    return () => {
      g.cancelAnimationFrame(id);
    };
  });
  useLastCommit("deferred-effect", frame, v);
  return null;
};

/** The same pattern, but the callback sets new state every time: the readiness limit, naming requestAnimationFrame. */
const RafStateLoop = () => {
  const [, setN] = useState(0);
  useEffect(() => {
    const id = g.requestAnimationFrame(() => {
      setN((n) => n + 1);
    });
    return () => {
      g.cancelAnimationFrame(id);
    };
  });
  return null;
};

/**
 * The exact settle rule: once per frame a callback sets state to the frame. Where
 * the state is drawn (`host`: a `Rect`'s radius; `r3f`: a mesh's position, the state inside the `<Stage>`) the commit
 * that applies it mutates the tree, so the frame takes one more pass; where it is not (`none`, `r3f-none`) it does not.
 * `passCounted` logs the passes.
 */
type ProgressWhere = "none" | "host" | "r3f" | "r3f-none";
const useFrameState = (): number => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useLayoutEffect(() => {
    g.requestAnimationFrame(() => {
      setV(frame);
    });
  }, [frame]);
  return v;
};
const ProgressMesh = ({ drawn }: { drawn: boolean }) => {
  const v = useFrameState();
  return (
    <mesh position={[drawn ? v : 0, 0, 0]}>
      <boxGeometry />
      <meshBasicMaterial />
    </mesh>
  );
};
const ProgressHost = ({ drawn }: { drawn: boolean }) => {
  const v = useFrameState();
  return <Rect fill="red" radius={drawn ? Math.max(v, 0) : 0} />;
};
const RafProgress = ({ where }: { where: ProgressWhere }) => {
  if (where === "none" || where === "host") return <ProgressHost drawn={where === "host"} />;
  return (
    <Stage width={16} height={9} camera={{ position: [0, 0, 5] }}>
      <ProgressMesh drawn={where === "r3f"} />
    </Stage>
  );
};

/**
 * Seek equals sequential with rAF: a callback queues another, which sets state from its
 * timestamp and `Math.random()`, logged in the draw. The first frame each process renders suspends the whole
 * component, so its `<Stage>` mounts (three's `generateUUID` draws) in the same settling pass that drains the first
 * callback: the drain's own `r` seed keeps the callback's draws independent of that.
 */
let firstRafFrame: number | undefined;
const RafSeek = () => {
  const frame = useFrame();
  const [value, setValue] = useState<unknown>(null);
  firstRafFrame ??= frame;
  if (frame === firstRafFrame) use(later("test:raf/first", 30, true));
  useLayoutEffect(() => {
    g.requestAnimationFrame((t) => {
      const r = Math.random();
      g.requestAnimationFrame((t2) => {
        setValue({ frame, t, t2, r: [r, Math.random()] });
      });
    });
  }, [frame]);
  return drawLog(() => ({ frame, value }));
};

/** A callback that re-queues itself forever: the readiness limit, naming requestAnimationFrame. */
const RafForever = () => {
  useLayoutEffect(() => {
    const tick = (): void => {
      g.requestAnimationFrame(tick);
    };
    g.requestAnimationFrame(tick);
  }, []);
  return null;
};

/** A callback queued from `onAfterRender` (in a stage's draw): OX_SCENE naming requestAnimationFrame and the draw. */
const RafAfterRender = () => {
  const mesh = useMemo(() => {
    const m = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    m.onAfterRender = () => {
      g.requestAnimationFrame(() => undefined);
    };
    return m;
  }, []);
  return (
    <Stage width={16} height={9} camera={{ position: [0, 0, 5] }}>
      <primitive object={mesh} />
    </Stage>
  );
};

/** Queued from `useFrame` (in a stage's draw) and caught by the scene: the run still fails (no silent drop). */
const CaughtClock = () => {
  useStageClock(() => {
    try {
      g.requestAnimationFrame(() => undefined);
    } catch {
      // swallowed by the scene
    }
  });
  return null;
};

const RafCaughtInDraw = () => (
  <Stage width={16} height={9}>
    <CaughtClock />
  </Stage>
);

/** A callback that throws: a scene error. */
const RafThrows = () => {
  useLayoutEffect(() => {
    g.requestAnimationFrame(() => {
      throw new Error("raf boom");
    });
  }, []);
  return null;
};

// ---- metadata(props) and defaultProps ----

const Meta = ({ frames, label }: { frames: number; label: string }) => {
  const frame = useFrame();
  const duration = useVideo().durationInFrames;
  useLogFrame(frame, () => ({ frame, frames, label, duration }));
  return null;
};

const base = { width: 320, height: 180, fps: 30, durationInFrames: 6 };
// ---- Scenes without React ----

/**
 * `scene(ctx)`: the pass log of each frame (`ctx` fields, the pass count, a draw of `Math.random`); the first pass of a
 * frame defers a promise that resolves on a real timer, later passes defer nothing (clean), so each frame takes 2.
 */
const seamPasses = new Map<number, number>();
const seamWait = (ctx: SceneContext): Node2D[] => {
  const pass = (seamPasses.get(ctx.frame) ?? 0) + 1;
  seamPasses.set(ctx.frame, pass);
  log.push({ frame: ctx.frame, pass, video: ctx.video, props: ctx.props, mode: ctx.env.mode, random: Math.random() });
  if (pass === 1) ctx.defer(later(`test:seam/${String(ctx.frame)}`, 20, false));
  return [];
};

/**
 * A three.js object made in each settling pass of a frame (the first defers, so there are two),
 * and two `MathUtils.generateUUID()` calls; `Math.random` is reseeded per pass, the uuids must still differ.
 */
const uuidPasses = new Map<number, number>();
const seamUuid = (ctx: SceneContext): Node2D[] => {
  const pass = (uuidPasses.get(ctx.frame) ?? 0) + 1;
  uuidPasses.set(ctx.frame, pass);
  log.push({ frame: ctx.frame, pass, texture: new Texture().uuid, uuids: [MathUtils.generateUUID(), MathUtils.generateUUID()] });
  if (pass === 1) ctx.defer(later(`test:uuid/${String(ctx.frame)}`, 20, false));
  return [];
};

/** A deferred promise that rejects: the frame fails with its reason (exit code 1). */
const seamReject = (ctx: SceneContext): Node2D[] => {
  ctx.defer(Promise.reject(new Error(`seam rejected at frame ${String(ctx.frame)}`)));
  return [];
};

/** A scene that defers in every pass a promise that never settles: the readiness limit. */
const seamNever = (ctx: SceneContext): Node2D[] => {
  ctx.defer(new Promise(() => undefined));
  return [];
};

/** A scene that defers an already resolved promise in every pass (always dirty): the readiness limit, no hang. */
const seamDirty = (ctx: SceneContext): Node2D[] => {
  ctx.defer(Promise.resolve());
  return [];
};

/**
 * A scene without React using `requestAnimationFrame`: the loop drains the queue; the callback changes the scene's own
 * state and the scene reports the change by deferring, so the drawn pass sees it.
 */
let rafValue = -1;
const seamRaf = (ctx: SceneContext): Node2D[] => {
  if (rafValue !== ctx.frame) {
    g.requestAnimationFrame((now) => {
      rafValue = ctx.frame;
      log.push({ frame: ctx.frame, raf: now });
    });
    ctx.defer(Promise.resolve());
  }
  log.push({ frame: ctx.frame, seen: rafValue });
  return [{ kind: "Rect", fill: "#ff0000" }];
};

/** A model tree with a `Shot` nested in a `Shot`: the loop's pre-draw shot check refuses it. */
const seamShotNested = (): Node2D[] => [{ kind: "Shot", children: [{ kind: "Shot" } as unknown as Node2D] }];

/** A `Stage` node of the model (not the React `<Stage>`): drawn with its renderer. */
let seamRenderer: unknown = null;
const seamStage = (): Node2D[] => [{
  kind: "Stage", key: "l1", width: 32, height: 18,
  draw: (ctx) => {
    const r = ctx.renderer as { constructor: { name: string }; getSize(v: Vector2): Vector2; render(s: Scene, c: PerspectiveCamera): void };
    const same = seamRenderer === null || seamRenderer === r;
    seamRenderer = r;
    // `render()` is allowed here, in the draw.
    r.render(new Scene(), new PerspectiveCamera());
    const size = r.getSize(new Vector2());
    log.push({
      frame: ctx.frame, timeMs: ctx.timeMs, buffer: ctx.buffer, nullRenderer: r.constructor.name === "NullRenderer", same,
      size: [size.x, size.y], drawing: true,
    });
  },
  dirty: () => true,
}];

/** `dispose`: logged once per run, after the last frame or after a failure (frame 1 with `fail`). */
const seamDispose = (ctx: SceneContext<{ fail: boolean }>): Node2D[] => {
  log.push({ frame: ctx.frame });
  if (ctx.props.fail && ctx.frame === 1) throw new Error("SeamDispose fails at frame 1");
  return [];
};

/** An effect that holds an interval until its cleanup: the run must end (the roots unmount at the end of the run). */
const Interval = ({ fail }: { fail: boolean }) => {
  const frame = useFrame();
  useEffect(() => {
    const id = setInterval(() => undefined, 1000);
    return () => {
      clearInterval(id);
    };
  }, []);
  if (fail && frame === 1) throw new Error("Interval fails at frame 1");
  return null;
};

/** Commits while a plain (untracked) promise suspends for 300 ms: counted per frame, so settling shows no busy loop. */
const suspendRenders = new Map<number, number>();
const SuspendCount = () => {
  const frame = useFrame();
  suspendRenders.set(frame, (suspendRenders.get(frame) ?? 0) + 1);
  use(later(`test:count/${String(frame)}`, 300, false));
  useLogFrame(frame, () => ({ frame, renders: suspendRenders.get(frame) }));
  return null;
};

// ---- One render of a component in a settled frame ----

/** What a component draws: a `Rect` whose radius is `value`. */
const Drawn = ({ value }: { value: number }) => <Rect fill="red" radius={value} />;

/** Renders per component and frame, counted in the render body. */
const renders = new Map<string, number>();
const useCountRender = (name: string): void => {
  const key = `${name}/${String(useFrame())}`;
  renders.set(key, (renders.get(key) ?? 0) + 1);
};
const CountedRect = () => {
  useCountRender("2d");
  return <Drawn value={useFrame()} />;
};
const CountedMesh = () => {
  useCountRender("3d");
  return <mesh position={[useFrame(), 0, 0]}><boxGeometry /></mesh>;
};
const RendersOnce = () => {
  const frame = useFrame();
  useCountRender("root");
  useOwnPromise();
  return (
    <>
      <CountedRect />
      {drawLog(() => ({
        frame, passes: passes.get(frame), renders: ["root", "2d", "3d"].map((n) => renders.get(`${n}/${String(frame)}`)),
      }), <CountedMesh />)}
    </>
  );
};

/** State set in an effect, a layout effect, a `requestAnimationFrame` callback. */
const StateEffect = () => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useEffect(() => { setV(frame); }, [frame]);
  return <Drawn value={v} />;
};
const StateLayout = () => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useLayoutEffect(() => { setV(frame); }, [frame]);
  return <Drawn value={v} />;
};
const StateRaf = () => <Drawn value={useFrameState()} />;

/** A 2D label that follows a 3D object: the object's own effect sets the label's state. */
const Follow = ({ onMove }: { onMove: (x: number) => void }) => {
  const frame = useFrame();
  const { scene } = useThree();
  useLayoutEffect(() => {
    onMove(scene.getObjectByName("followed")?.position.x ?? NaN);
  }, [frame, scene, onMove]);
  return <mesh name="followed" position={[frame, 0, 0]}><boxGeometry /></mesh>;
};
const StateStage = () => {
  const [x, setX] = useState(-1);
  return (
    <>
      <Stage width={16} height={9}><Follow onMove={setX} /></Stage>
      <Drawn value={x} />
    </>
  );
};

/**
 * The scene's own Suspense, not a `<Ready>`: the frame is ready with its fallback, and the promise settles at once.
 * What suspends comes with the frame, or with state set in an effect or a callback.
 */
const settled = new Map<number, Promise<number>>();
const useSettled = (value: number): number => {
  let p = settled.get(value);
  if (p === undefined) settled.set(value, (p = Promise.resolve(value)));
  return use(p);
};
const Settled = ({ value }: { value: number }) => <Drawn value={useSettled(value)} />;
const useEffectFrame = (): number => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useEffect(() => { setV(frame); }, [frame]);
  return v;
};
const OwnSuspense = () => <Suspense fallback={<Drawn value={-1} />}><Settled value={useFrame()} /></Suspense>;
const SuspenseEffect = () => <Suspense fallback={<Drawn value={-1} />}><Settled value={useEffectFrame()} /></Suspense>;
const SuspenseRaf = () => <Suspense fallback={<Drawn value={-1} />}><Settled value={useFrameState()} /></Suspense>;
const SuspenseKeyed = () => {
  const frame = useFrame();
  const v = useEffectFrame();
  return <Suspense key={frame} fallback={null}>{v === frame ? <Settled value={v} /> : null}</Suspense>;
};
const SettledMesh = ({ value }: { value: number }) => <mesh name="settled" position={[useSettled(value), 0, 0]} />;
const SuspendingMesh = () => <Suspense fallback={null}><SettledMesh value={useEffectFrame()} /></Suspense>;
const DrawnMesh = () => {
  const frame = useFrame();
  const { scene } = useThree();
  return <AtDraw entry={() => ({ frame, x: scene.getObjectByName("settled")?.position.x })} />;
};
const SuspenseStage = () => (
  <Stage width={16} height={9}><SuspendingMesh /><DrawnMesh /></Stage>
);

/** 2D `useEffect`s that read a 3D object (`where`: the reader's place, or what is special of the `<Stage>`). */
type EffectWhere = "above" | "before" | "new" | "state" | "leaves";
const Moved = ({ mesh, x }: { mesh: RefObject<Mesh | null>; x?: number }) => {
  const frame = useFrame();
  return <mesh ref={mesh} position={[x ?? frame, 0, 0]} />;
};
const useReadX = (mesh: RefObject<Mesh | null>, on: number): number => {
  const [x, setX] = useState(-1);
  useEffect(() => { setX(mesh.current?.position.x ?? 99); }, [mesh, on]);
  return x;
};
const ReadsX = ({ mesh }: { mesh: RefObject<Mesh | null> }) => <Drawn value={useReadX(mesh, useFrame())} />;
const StageEffect = ({ where }: { where: EffectWhere }) => {
  const frame = useFrame();
  const mesh = useRef<Mesh>(null);
  const v = useEffectFrame();
  const above = useReadX(mesh, where === "state" ? v : frame);
  return (
    <>
      {where === "before" || where === "leaves" ? <ReadsX mesh={mesh} /> : <Drawn value={above} />}
      {where === "leaves" && frame % 2 === 1 ? null : (
        <Stage key={where === "new" ? frame : "same"} width={16} height={9}>
          {where === "state" ? <Moved mesh={mesh} x={v} /> : <Moved mesh={mesh} />}
        </Stage>
      )}
    </>
  );
};

/** Promises of the scene's own, one listener for both outcomes, in every commit (`then(f, f)`). */
const useOwnPromise = (): void => {
  useEffect(() => {
    const done = (): void => undefined;
    void Promise.resolve().then(done, done);
  });
};

/** Waits 300 ms with a `<Stage>` mounted, whose `configure` settles a promise of R3F's own at every commit. */
const StageWaits = () => {
  const frame = useFrame();
  useOwnPromise();
  return (
    <>
      <Stage width={16} height={9}><mesh /></Stage>
      <Ready><Waiting frame={frame} /></Ready>
    </>
  );
};
const Waiting = ({ frame }: { frame: number }) => {
  use(later(`test:stage-waits/${String(frame)}`, 300, false));
  return null;
};

/**
 * A `<Stage>` whose meshes each wait for a file of their own, as at a shot change. A frame's files arrive once all are
 * asked for, or those asked for after 2 s: `asked` is how many that were, whatever the machine's speed.
 */
const FILES = 8;
interface Files { asked: Set<number>; arrived: Promise<number>; arrive: () => void }
const files = new Map<number, Files>();
const filesOf = (frame: number): Files => {
  let of = files.get(frame);
  if (of === undefined) {
    const { promise, resolve } = Promise.withResolvers<number>();
    const asked = new Set<number>();
    const timer = setTimeout(() => { resolve(asked.size); }, 2000);
    files.set(frame, of = { asked, arrived: promise, arrive: () => { clearTimeout(timer); resolve(asked.size); } });
  }
  return of;
};
const FileMesh = ({ file, tracked }: { file: number; tracked: boolean }) => {
  const { asked, arrived, arrive } = filesOf(useFrame());
  // As the loaders do: under the scene's own `<Suspense>` the frame waits for the file too.
  if (tracked && !asked.has(file)) void track(`test:file/${String(file)}`, arrived);
  asked.add(file);
  if (asked.size === FILES) arrive();
  use(arrived);
  return <mesh><boxGeometry /></mesh>;
};
const StageFiles = ({ own }: { own: boolean }) => {
  const frame = useFrame();
  const meshes = Array.from({ length: FILES }, (_, file) => <FileMesh key={file} file={file} tracked={own} />);
  return (
    <Stage key={frame} width={16} height={9}>
      {own ? <Suspense fallback={null}>{meshes}<FilesAsked /></Suspense> : <>{meshes}<FilesAsked /></>}
    </Stage>
  );
};
const FilesAsked = () => {
  const frame = useFrame();
  const asked = use(filesOf(frame).arrived);
  return <AtDraw entry={() => ({ frame, asked })} />;
};

/** State inside a `<Stage>`, set by a 2D `useEffect`. */
const PushedMesh = ({ push }: { push: RefObject<((x: number) => void) | null> }) => {
  const [x, setX] = useState(-1);
  useLayoutEffect(() => { push.current = setX; }, [push]);
  return <mesh name="settled" position={[x, 0, 0]} />;
};
const StagePushed = () => {
  const frame = useFrame();
  const push = useRef<((x: number) => void) | null>(null);
  useEffect(() => { push.current?.(frame); }, [frame]);
  return <Stage width={16} height={9}><PushedMesh push={push} /><DrawnMesh /></Stage>;
};

/**
 * State inside a `<Stage>` set in a frame's later passes: `y` renders the `<Stage>` again, and an effect of `y` moves the
 * mesh. `via`: what sets `y`, or what is special of the scene; `back`: the mesh's place as a 3D effect tells it to 2D.
 */
type LaterVia = "effect" | "raf" | "several" | "back" | "random" | "random3d" | "alone" | "ready" | "endless";
const ToldMesh = ({ push, tell }: { push: RefObject<((x: number) => void) | null>; tell: (x: number) => void }) => {
  const [x, setX] = useState(-1);
  useLayoutEffect(() => { push.current = setX; }, [push]);
  useEffect(() => { tell(x); }, [x, tell]);
  return <mesh name="settled" position={[x, 0, 0]} />;
};
/** Draws `Math.random` when its state renders it alone, after the 2D tree's draw. */
const RandomPushed = ({ push }: { push: RefObject<((x: number) => void) | null> }) => {
  const [x, setX] = useState(-1);
  useLayoutEffect(() => { push.current = setX; }, [push]);
  return <mesh name="settled" position={[x + Math.random(), 0, 0]} />;
};
const Random3d = ({ on }: { on: boolean }) => (on ? <mesh name="random" position={[Math.random(), 0, 0]} /> : null);
const StageLater = ({ via }: { via: LaterVia }) => {
  const frame = useFrame();
  const [y, setY] = useState(-1);
  const [back, setBack] = useState(-1);
  const push = useRef<((x: number) => void) | null>(null);
  useEffect(() => {
    if (via !== "raf") {
      setY(frame);
      return undefined;
    }
    const id = g.requestAnimationFrame(() => { setY(frame); });
    return () => { g.cancelAnimationFrame(id); };
  }, [frame, via]);
  useEffect(() => { push.current?.(y); }, [y]);
  // An effect that never comes to rest: every render sets new state.
  const [, setAny] = useState({});
  useEffect(() => { if (via === "endless") setAny({}); });
  return (
    <>
      {via === "alone" ? <RandomRect /> : null}
      {via === "several" ? <Stage width={16} height={9}><mesh /></Stage> : null}
      {via === "several" && frame % 2 === 0 ? <Stage key={frame} width={16} height={9}><mesh /></Stage> : null}
      <Stage width={16} height={9}>
        {via === "back" ? <ToldMesh push={push} tell={setBack} /> : null}
        {via === "alone" ? <RandomPushed push={push} /> : null}
        {via === "back" || via === "alone" ? null : <PushedMesh push={push} />}
        <Random3d on={via === "random3d"} />
        <DrawnMesh />
      </Stage>
      {via === "ready" ? <Ready><Waiting15 frame={frame} /></Ready> : null}
      {via === "random" ? <RandomRect /> : null}
      <Drawn value={Math.max(0, via === "back" ? back : y)} />
    </>
  );
};
const Waiting15 = ({ frame }: { frame: number }) => {
  use(later(`test:stage-later/${String(frame)}`, 15, false));
  return null;
};

/** Three effects of one component, each setting the state the next one reads; `raf`: the first in a callback. */
const useSteps = (raf: boolean): number => {
  const frame = useFrame();
  const [a, setA] = useState(0);
  const [b, setB] = useState(0);
  const [c, setC] = useState(0);
  useEffect(() => {
    if (!raf) {
      setA(frame);
      return undefined;
    }
    const id = g.requestAnimationFrame(() => { setA(frame); });
    return () => { g.cancelAnimationFrame(id); };
  }, [frame, raf]);
  useEffect(() => { setB(a); }, [a]);
  useEffect(() => { setC(b); }, [b]);
  return c;
};
const Steps2d = ({ raf }: { raf: boolean }) => <Drawn value={useSteps(raf)} />;
const Steps3d = ({ raf }: { raf: boolean }) => <mesh name="settled" position={[useSteps(raf), 0, 0]} />;
const StateSteps = ({ three, raf }: { three: boolean; raf: boolean }) => (
  three ? <Stage width={16} height={9}><Steps3d raf={raf} /><DrawnMesh /></Stage> : <Steps2d raf={raf} />
);
/** An effect that takes `steps` renders to come to rest. */
const StateFits = ({ steps }: { steps: number }) => {
  const frame = useFrame();
  const [at, setAt] = useState({ frame: -1, step: 0 });
  useEffect(() => {
    if (at.frame !== frame) setAt({ frame, step: 0 });
    else if (at.step < steps) setAt({ frame, step: at.step + 1 });
  }, [frame, steps, at]);
  return <Drawn value={at.step === steps ? Math.max(0, at.frame) : 0} />;
};

/** A promise that never settles, under the scene's own `<Suspense>`: the frame is ready with the fallback. */
const nothing = new Promise<never>(() => undefined);
const Forever = () => use(nothing);
const SetsLater = ({ where }: { where: "2d" | "hidden" | "transition" }) => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useEffect(() => {
    if (where === "transition") startTransition(() => { setV(frame); });
  }, [frame, where]);
  if (where === "2d") return <Suspense fallback={null}><Forever /></Suspense>;
  // Hidden, once shown, by a sibling that suspends; or a transition into what suspends.
  if (where === "hidden") return <Suspense fallback={null}><Stage width={16} height={9}><Steps3d raf={false} /></Stage>{frame > 1 ? <Forever /> : null}</Suspense>;
  return <Suspense fallback={null}>{v >= 0 ? <Forever /> : null}</Suspense>;
};
const NeverSettles = ({ where }: { where: "2d" | "hidden" | "transition" }) => <><Drawn value={useFrame()} /><SetsLater where={where} /></>;

/** At rest, but a callback sets the same state again in every pass, above a component that draws `Math.random`. */
const RandomRaf = () => {
  const [x, setX] = useState(0);
  const [a] = useState(0), [b] = useState(0), [c] = useState(0), [d] = useState(0);
  useEffect(() => {
    const id = g.requestAnimationFrame(() => { setX(7); });
    return () => { g.cancelAnimationFrame(id); };
  });
  return <RandomRect plus={x + a + b + c + d} />;
};

/** A steady frame that draws `Math.random` beside a `<Stage>`. */
const RandomSteady = () => <><RandomRect /><Stage width={16} height={9}><mesh position={[useFrame(), 0, 0]} /></Stage></>;

/** Three steps between 2D and 3D: a 3D effect sets 2D state, its 2D effect 3D state, its 3D effect 2D state. */
const StageChain = () => {
  const [a, setA] = useState(-1);
  const [c, setC] = useState(-1);
  const push = useRef<((x: number) => void) | null>(null);
  useEffect(() => { push.current?.(a); }, [a]);
  return (
    <>
      <Stage width={16} height={9}>
        <Follow onMove={setA} />
        <ToldMesh push={push} tell={setC} />
        <DrawnMesh />
      </Stage>
      <Drawn value={Math.max(0, c)} />
    </>
  );
};

/** `Math.random` in render, beside a sibling (`between`) that renders again, or not, for a reason of its own. */
const RandomRect = ({ plus = 0 }: { plus?: number }) => {
  useFrame();
  return <Drawn value={Math.random() + plus} />;
};
const RandomState = ({ layout }: { layout: boolean }) => {
  const frame = useFrame();
  const [v, setV] = useState(-1);
  useEffect(() => { if (!layout) setV(frame); }, [frame, layout]);
  useLayoutEffect(() => { if (layout) setV(frame); }, [frame, layout]);
  return <RandomRect plus={v} />;
};
const RandomSuspends = () => {
  const frame = useFrame();
  use(later(`test:random/${String(frame)}`, 15, false));
  return <RandomRect plus={frame} />;
};
const RandomMounts = () => {
  const [v] = useState(() => Math.random());
  return <Drawn value={v} />;
};
type RandomBetween = "effect" | "layout" | "suspends" | "mounts" | "sprite";
const RandomBeside = ({ between }: { between: RandomBetween }) => {
  const frame = useFrame();
  return (
    <>
      <RandomRect />
      {between === "effect" || between === "layout" ? <RandomState layout={between === "layout"} /> : null}
      {between === "suspends" ? <Ready><RandomSuspends /></Ready> : null}
      {between === "mounts" ? <RandomMounts key={frame} /> : null}
      {between === "sprite" && frame >= 1 ? <Sprite2d src={staticFile("img/atlas.png")} fit="contain" /> : null}
      <RandomRect />
    </>
  );
};

registerScenes([
  { id: "RafQueue", ...passCounted(RafQueue), ...base, durationInFrames: 2 },
  { id: "RafProgress", ...passCounted(RafProgress, true), ...base, defaultProps: { where: "none" } },
  { id: "RendersOnce", ...passCounted(RendersOnce), ...base },
  { id: "StateEffect", ...passCounted(StateEffect, true), ...base },
  { id: "StateLayout", ...passCounted(StateLayout, true), ...base },
  { id: "StateRaf", ...passCounted(StateRaf, true), ...base },
  { id: "StateStage", ...passCounted(StateStage, true), ...base },
  { id: "OwnSuspense", ...passCounted(OwnSuspense, true), ...base },
  { id: "SuspenseEffect", ...passCounted(SuspenseEffect, true), ...base },
  { id: "SuspenseRaf", ...passCounted(SuspenseRaf, true), ...base },
  { id: "SuspenseKeyed", ...passCounted(SuspenseKeyed, true), ...base },
  { id: "SuspenseStage", ...passCounted(SuspenseStage), ...base },
  { id: "StageEffect", ...passCounted(StageEffect, true), ...base, defaultProps: { where: "above" } },
  { id: "StageWaits", ...passCounted(StageWaits, true), ...base, durationInFrames: 2 },
  { id: "StageFiles", ...reactScene(StageFiles), ...base, durationInFrames: 3 },
  { id: "StagePushed", ...passCounted(StagePushed), ...base },
  { id: "StageLater", ...passCounted(StageLater, true), ...base, defaultProps: { via: "effect" } },
  { id: "StateSteps", ...passCounted(StateSteps, true), ...base, defaultProps: { three: false, raf: false } },
  { id: "StateFits", ...passCounted(StateFits, true), ...base, defaultProps: { steps: 60 } },
  { id: "RandomSteady", ...passCounted(RandomSteady, true), ...base },
  { id: "NeverSettles", ...passCounted(NeverSettles, true), ...base, defaultProps: { where: "2d" } },
  { id: "RandomRaf", ...passCounted(RandomRaf, true), ...base },
  { id: "StageChain", ...passCounted(StageChain, true), ...base },
  { id: "RandomBeside", ...passCounted(RandomBeside, true), ...base, defaultProps: { between: "effect" } },
  { id: "SeamWait", scene: seamWait, ...base, defaultProps: { label: "seam" } },
  { id: "SeamReject", scene: seamReject, ...base },
  { id: "SeamUuid", scene: seamUuid, ...base },
  { id: "SeamNever", scene: seamNever, ...base },
  { id: "SeamDirty", scene: seamDirty, ...base },
  { id: "SeamRaf", scene: seamRaf, ...base, durationInFrames: 2 },
  { id: "SeamShotNested", scene: seamShotNested, ...base },
  { id: "SeamStage", scene: seamStage, ...base },
  {
    id: "SeamDispose", scene: seamDispose, ...base, durationInFrames: 3, defaultProps: { fail: false },
    dispose: () => { log.push({ dispose: true }); },
  },
]);

register([
  { id: "Interval", component: Interval, ...base, durationInFrames: 3, defaultProps: { fail: false } },
  { id: "SuspendCount", component: SuspendCount, ...base, durationInFrames: 2 },
  { id: "Hooks", component: Hooks, ...base, defaultProps: { label: "default" } },
  // Declared sound tracks from the props, so a test can give bad ones; `audio()` logs each read.
  {
    id: "Voiced", component: Hooks, ...base,
    defaultProps: { label: "voiced", tracks: [{ src: staticFile("a.wav"), at: 2, volume: [[0, 1], [3, 0.5]] }] as unknown[] },
    audio: ({ tracks }: { tracks: unknown[] }) => {
      log.push({ audio: tracks.length });
      return tracks as AudioTrack[];
    },
  },
  { id: "Waits", component: Waits, ...base },
  { id: "Never", component: Never, ...base },
  { id: "Throws", component: Throws, ...base },
  { id: "Steps", component: Steps, ...base },
  { id: "Effect", component: Effect, ...base, durationInFrames: 4 },
  { id: "Long", component: Long, ...base, durationInFrames: 1_000_000 },
  { id: "Entries", component: Entries, ...base, durationInFrames: 50 },
  { id: "Stage", component: StageScene, ...base },
  { id: "StageThrows", component: StageThrows, ...base },
  { id: "Shots", component: Shots, ...base },
  { id: "ShotNested", component: ShotNested, ...base },
  { id: "HtmlScene", component: HtmlScene, ...base },
  { id: "ForeignObject", component: ForeignObject, ...base },
  { id: "Deep15", component: Deep, ...base, defaultProps: { depth: 15 } },
  { id: "Deep16", component: Deep, ...base, defaultProps: { depth: 16 } },
  { id: "MissingImage", component: MissingImage, ...base },
  { id: "MissingImageUv", component: MissingImageUv, ...base },
  { id: "MissingImageCover", component: MissingImageCover, ...base },
  { id: "AtlasWithin", component: Atlas, ...base, defaultProps: { w: 8 } },
  { id: "AtlasPast", component: Atlas, ...base, defaultProps: { w: 9 } },
  { id: "CanvasSprite", component: CanvasSprite, ...base, durationInFrames: 3 },
  { id: "ShotLoose", component: ShotLoose, ...base },
  { id: "NullRender", component: NullRender, ...base },
  { id: "NullSorts", component: NullSorts, ...base, durationInFrames: 3 },
  { id: "NullCube", component: NullCube, ...base, durationInFrames: 2 },
  { id: "RandomPasses", component: RandomPasses, ...base, durationInFrames: 6 },
  { id: "RafExporter", component: RafExporter, ...base, durationInFrames: 3 },
  { id: "RafSeek", component: RafSeek, ...base },
  { id: "RafForever", component: RafForever, ...base },
  { id: "RafAfterRender", component: RafAfterRender, ...base },
  { id: "RafCaughtInDraw", component: RafCaughtInDraw, ...base },
  { id: "RafThrows", component: RafThrows, ...base },
  { id: "RafEffect", component: RafEffect, ...base },
  { id: "RafStateLoop", component: RafStateLoop, ...base },
  { id: "RafDeferred", component: RafDeferred, ...base },
  { id: "RafDeferredEffect", component: RafDeferredEffect, ...base },
  {
    id: "RafMetadataCaught", component: Meta, ...base, defaultProps: { frames: 3, label: "default" },
    metadata: () => {
      try {
        g.requestAnimationFrame(() => undefined);
      } catch {
        // swallowed by the scene
      }
      return {};
    },
  },
  {
    id: "RafMetadata", component: Meta, ...base, defaultProps: { frames: 3, label: "default" },
    metadata: () => {
      g.requestAnimationFrame(() => undefined);
      return {};
    },
  },
  {
    id: "Meta", component: Meta, ...base, defaultProps: { frames: 3, label: "default" },
    metadata: (props: { frames: number }) => ({ durationInFrames: props.frames }),
  },
]);
