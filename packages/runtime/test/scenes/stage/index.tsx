// Engine test scenes of the GPU stages: `Stage` nodes of the model and
// their R3F `<Stage>` counterparts drawn through the WebGLRenderer singleton into a `Still` session's PNGs. Each
// composition records what it saw in `log`; stage.test.ts reads it with the PNGs (fixtures/render-scene.ts).
import { createContext, use, useContext, useEffect, useLayoutEffect, useMemo, type ReactNode } from "react";
import { useFrame as useR3FFrame, useThree } from "@react-three/fiber";
import {
  AdditiveBlending, CanvasTexture, Color, LinearSRGBColorSpace, Mesh, MeshBasicMaterial, OrthographicCamera, Plane, PlaneGeometry, SRGBColorSpace, Scene, Vector3, Vector4, VSMShadowMap, WebGLRenderTarget,
  type Camera, type ColorRepresentation, type WebGLRenderer,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { AtFrame, From, Group, Stage, register, useFrame, useStageBuffer, useSubFrames, type Grade } from "#engine";
import { register as registerScenes, type SceneContext } from "@oxtrope/runtime";
import type { Node2D, StageNode } from "@oxtrope/2d";

export const log: unknown[] = [];

const VIDEO = { width: 64, height: 32, fps: 30, durationInFrames: 10 };

/** An orthographic camera over `[-w, w] × [-h, h]` at z = 5, kept as given (`manual`: R3F leaves its frustum). */
const camera = (w: number, h: number): OrthographicCamera => {
  const c = new OrthographicCamera(-w, w, h, -h, 0.1, 10);
  c.position.set(0, 0, 5);
  (c as OrthographicCamera & { manual: boolean }).manual = true;
  return c;
};

// ---- The same picture from a Stage node of the model and from its R3F counterpart ----

interface Quad {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly angle: number;
  readonly color: ColorRepresentation;
}
const QUADS: readonly Quad[] = [
  { x: -1, y: 0, size: 1.5, angle: 0, color: "#ff0000" },
  { x: 1, y: 0.1, size: 1.2, angle: 0.5, color: "#3366cc" },
];
type Tone = { readonly toneMapping: "aces" | "none" };

let quadScene: { scene: Scene; camera: Camera } | null = null;
/** The quads as a plain three.js scene, built once. */
const quads = (): { scene: Scene; camera: Camera } => {
  if (quadScene !== null) return quadScene;
  const scene = new Scene();
  for (const q of QUADS) {
    const mesh = new Mesh(new PlaneGeometry(q.size, q.size), new MeshBasicMaterial({ color: q.color }));
    mesh.position.set(q.x, q.y, 0);
    mesh.rotation.z = q.angle;
    scene.add(mesh);
  }
  quadScene = { scene, camera: camera(2, 1) };
  return quadScene;
};

const l1Quads = (ctx: SceneContext<Tone>): Node2D[] => [{
  kind: "Stage", key: "quads", width: 64, height: 32, toneMapping: ctx.props.toneMapping, grade: { contrast: 1.2, vignette: 0.3 },
  draw: (d) => {
    const { scene, camera: cam } = quads();
    (d.renderer as WebGLRenderer).render(scene, cam);
  },
  dirty: () => true,
}];

const quadCamera = camera(2, 1);
const R3FQuads = ({ toneMapping }: Tone) => (
  <Stage width={64} height={32} camera={quadCamera} toneMapping={toneMapping} grade={{ contrast: 1.2, vignette: 0.3 }}>
    {QUADS.map((q, i) => (
      <mesh key={i} position={[q.x, q.y, 0]} rotation={[0, 0, q.angle]}>
        <planeGeometry args={[q.size, q.size]} />
        <meshBasicMaterial color={q.color} />
      </mesh>
    ))}
  </Stage>
);

// ---- Stage state as data, useStageBuffer per panel, an unmounted stage ----

const PANEL = "#cc6633";

/** A plane over the whole stage in `color`; logs the stage's buffer each frame. */
const Fill = ({ name, color = PANEL }: { name: string; color?: ColorRepresentation }) => {
  const frame = useFrame();
  const buffer = useStageBuffer();
  useLayoutEffect(() => {
    log.push({ name, frame, buffer });
  }, [name, frame, buffer]);
  return (
    <mesh>
      <planeGeometry args={[4, 4]} />
      <meshBasicMaterial color={color} />
    </mesh>
  );
};

const panel = (name: string, x: number, w: number, toneMapping: "aces" | "none"): ReactNode => (
  <Group x={x} w={w} h={32}>
    <Stage width={w} height={32} camera={camera(1, 1)} toneMapping={toneMapping}>
      <Fill name={name} />
    </Stage>
  </Group>
);

/** Frame 0: `none` | `aces`; frame 1: the left stage unmounted; frame 2 on: a new left stage. */
const Split = () => {
  const frame = useFrame();
  return (
    <Group>
      {frame === 0 && panel("left", 0, 24, "none")}
      {frame >= 2 && panel("left again", 0, 24, "none")}
      {panel("right", 24, 40, "aces")}
    </Group>
  );
};

/** One panel of `Split` alone, as the reference for its exposure. */
const SplitAlone = ({ side }: { side: "left" | "right" }) =>
  side === "left" ? panel("left", 0, 24, "none") : panel("right", 24, 40, "aces");

// ---- Seek: an animated stage ----

const Turning = () => {
  const frame = useFrame();
  return (
    <mesh rotation={[0, 0, frame * 0.3]}>
      <planeGeometry args={[1.2, 1.2]} />
      <meshBasicMaterial color="#33cc66" />
    </mesh>
  );
};
const Spin = () => (
  <Stage width={64} height={32} camera={camera(2, 1)}>
    <Turning />
  </Stage>
);

// ---- The grade ----

const Graded = ({ grade }: { grade: Grade }) => (
  <Stage width={64} height={32} camera={camera(1, 1)} toneMapping="none" grade={grade}>
    <Fill name="graded" />
  </Stage>
);

// ---- Reuse: a Stage node drawn only when dirty or when its props change; a key that leaves is destroyed ----

const REUSE_COLORS = ["#ff0000", "#00ff00", "#0000ff", "#ffff00", "#ff00ff", "#00ffff"] as const;
let reuseDirty = true;
let reuseDraws = 0;
let reuseScene: { scene: Scene; material: MeshBasicMaterial; camera: Camera } | null = null;

/**
 * Frames 0–1: 32 × 16 (frame 1 reuses frame 0); frame 2: dirty (drawn); frame 3: reused; frame 4: 40 × 16 (props
 * changed: drawn); frame 5: no stage; frame 6: back (drawn anew: destroyed at frame 5); frame 7 reused. Each draw
 * fills the stage with the next color of `REUSE_COLORS`.
 */
const l1Reuse = (ctx: SceneContext): Node2D[] => {
  if (ctx.frame === 5) return [];
  if (ctx.frame === 2) reuseDirty = true;
  const node: StageNode = {
    kind: "Stage", key: "reuse", width: ctx.frame >= 4 ? 40 : 32, height: 16, toneMapping: "none",
    draw: (d) => {
      reuseScene ??= (() => {
        const material = new MeshBasicMaterial();
        const scene = new Scene();
        scene.add(new Mesh(new PlaneGeometry(4, 4), material));
        return { scene, material, camera: camera(1, 1) };
      })();
      reuseScene.material.color.set(REUSE_COLORS[reuseDraws % REUSE_COLORS.length] ?? "#000");
      reuseDraws++;
      (d.renderer as WebGLRenderer).render(reuseScene.scene, reuseScene.camera);
      reuseDirty = false;
      log.push({ draw: ctx.frame });
    },
    dirty: () => reuseDirty,
  };
  return [node];
};

// ---- Viewport and scissor per stage ----

const view = (r: WebGLRenderer): { viewport: number[]; scissor: number[]; scissorTest: boolean } => ({
  viewport: r.getViewport(new Vector4()).toArray(), scissor: r.getScissor(new Vector4()).toArray(), scissorTest: r.getScissorTest(),
});

/**
 * Stage `a` (32 × 16, 40 × 20 from frame 2) sets its viewport, scissor box and test at frame 0; stage `b` (16 × 16) is
 * drawn after it every frame. Each logs the renderer's view state at the start of its draw.
 */
const l1Viewport = (ctx: SceneContext): Node2D[] => {
  const stage = (key: string, width: number, height: number, set: boolean): StageNode => ({
    kind: "Stage", key, width, height,
    draw: (d) => {
      const r = d.renderer as WebGLRenderer;
      log.push({ key, frame: ctx.frame, ...view(r) });
      if (set) {
        r.setViewport(1, 2, 3, 4);
        r.setScissor(2, 3, 4, 5);
        r.setScissorTest(true);
      }
    },
    dirty: () => true,
  });
  return [
    stage("a", ctx.frame >= 2 ? 40 : 32, ctx.frame >= 2 ? 20 : 16, ctx.frame === 0),
    { kind: "Group", x: 40, children: [stage("b", 16, 16, false)] },
  ];
};

// ---- A render() outside the stage's draw ----

type When = "commit" | "other" | "member";
const l1Outside = (ctx: SceneContext<{ when: When }>): Node2D[] => {
  const nodes: StageNode[] = [];
  const keep: { renderer?: WebGLRenderer } = {};
  for (const key of ["first", "second"])
    nodes.push({
      kind: "Stage", key, width: 8, height: 8,
      draw: (d) => {
        const r = d.renderer as WebGLRenderer;
        // The second stage's draw calls the first stage's renderer, or reads one of its members.
        if (key === "second" && keep.renderer !== undefined) {
          if (ctx.props.when === "other") keep.renderer.render(new Scene(), camera(1, 1));
          if (ctx.props.when === "member") log.push({ autoClear: keep.renderer.autoClear });
        }
        keep.renderer = r;
      },
      dirty: () => true,
    });
  if (ctx.props.when === "commit" && ctx.frame === 1 && outsideRenderer !== null) outsideRenderer.render(new Scene(), camera(1, 1));
  return nodes;
};
let outsideRenderer: WebGLRenderer | null = null;
const l1Keep = (): Node2D[] => [{
  kind: "Stage", key: "kept", width: 8, height: 8,
  draw: (d) => {
    outsideRenderer = d.renderer as WebGLRenderer;
  },
  dirty: () => true,
}];

// ---- three's OrbitControls on the stage's canvas ----

const Orbit = () => {
  const { camera: cam, gl } = useThree();
  useEffect(() => {
    const controls = new OrbitControls(cam, gl.domElement);
    controls.update();
    const canvas = gl.domElement as unknown as { getRootNode(): unknown };
    log.push({ controls: "made", root: canvas.getRootNode() === canvas });
    return () => {
      controls.dispose();
      log.push({ controls: "disposed" });
    };
  }, [cam, gl]);
  return null;
};
/** A render target drawn into every frame and disposed at unmount, the end of the run included (GL deletes then). */
const Target = () => {
  const { gl, scene, camera: cam } = useThree();
  const target = useMemo(() => new WebGLRenderTarget(8, 8), []);
  useR3FFrame(() => {
    gl.setRenderTarget(target);
    gl.render(scene, cam);
    gl.setRenderTarget(null);
  });
  useEffect(() => () => {
    target.dispose();
    log.push({ target: "disposed" });
  }, [target]);
  return null;
};

const Controls = () => {
  const frame = useFrame();
  return (
    <Stage width={64} height={32}>
      {frame === 0 && <Orbit />}
      <Target />
      <Turning />
    </Stage>
  );
};

/**
 * A Stage node with `subFrames`: drawn once without `sample` where `renderEnv().subFrames` is
 * off, once per sample where it is on; each draw logs the frame it is given. The props replace the sampling.
 */
const l1SubFrames = (ctx: SceneContext<{ samples: number; shutter: number }>): Node2D[] => [{
  kind: "Stage", key: "sub", width: 8, height: 8, subFrames: { samples: ctx.props.samples, shutter: ctx.props.shutter },
  draw: (d) => {
    log.push({ frame: d.frame, sample: d.sample ?? null });
  },
  dirty: () => true,
}];

// ---- useSubFrames: a motion blur accumulated over the samples ----

/**
 * A 1 × 2 quad moving 2 units (32 px) right per frame. With sub-frames, each sample adds the quad at 1/n (additive,
 * the stage cleared at the first), so a pixel the quad covers in k of n samples is k/n white; without, the frame's own
 * draw. Logs each commit's frame (a layout effect without deps) and each `onSample`.
 */
const BlurQuad = ({ samples, shutter }: { samples: number; shutter: number }) => {
  const frame = useFrame();
  const { gl, scene, camera: cam } = useThree();
  const material = useMemo(() => new MeshBasicMaterial({ color: "#fff", transparent: true, blending: AdditiveBlending }), []);
  const sampled = useMemo(() => ({ at: -1 }), []);
  useLayoutEffect(() => {
    log.push({ commit: frame });
  });
  useSubFrames({ samples, shutter }, (i, n) => {
    log.push({ sample: i, n });
    material.opacity = 1 / n;
    gl.autoClear = i === 0;
    gl.render(scene, cam);
    gl.autoClear = true;
    if (i === n - 1) sampled.at = Math.round(frame);
  });
  // The frame's own render (priority 1 takes it over from R3F): only when no samples drew this frame.
  useR3FFrame(() => {
    if (sampled.at === Math.round(frame)) return;
    material.opacity = 1;
    gl.render(scene, cam);
  }, 1);
  return (
    <mesh position={[-1 + 2 * frame, 0, 0]} material={material}>
      <planeGeometry args={[1, 2]} />
    </mesh>
  );
};
const blurCamera = camera(2, 1);
const Blur = (p: { samples: number; shutter: number }) => (
  <Stage width={64} height={32} camera={blurCamera} toneMapping="none">
    <BlurQuad {...p} />
  </Stage>
);

/** Misuses of `useSubFrames`: a sample that suspends, two samplings in one stage, the hook outside a stage. */
const never = new Promise<never>(() => undefined);
const SuspendAtSample = () => {
  const frame = useFrame();
  if (!Number.isInteger(frame)) use(never);
  return null;
};
const Sampler = ({ samples }: { samples: number }) => {
  useSubFrames({ samples, shutter: 0.5 }, () => undefined);
  return null;
};
const BlurBad = ({ mode }: { mode: "suspend" | "two" | "outside" }) =>
  mode === "outside" ? <Sampler samples={2} /> : (
    <Stage width={16} height={16}>
      <Sampler samples={2} />
      {mode === "two" ? <Sampler samples={3} /> : <SuspendAtSample />}
    </Stage>
  );

// ---- `propsOnly`: the default stage draws every frame; a propsOnly one only on what it sees ----

/** Logs each draw from the mesh's `onBeforeRender` (not a `useFrame` subscriber). */
const logged = (mesh: Mesh, outer: () => number): Mesh => {
  mesh.onBeforeRender = () => {
    log.push({ draw: outer() });
  };
  return mesh;
};

/**
 * Default stage under `<AtFrame frame={0}>`: `useFrame` moves the quad from the outer frame (a closure, no React
 * commit), so each frame is a new picture.
 */
const Imperative = () => {
  const outer = useFrame();
  return (
    <OuterFrame.Provider value={outer}>
      <AtFrame frame={0}>
        <Stage width={64} height={32} camera={camA} toneMapping="none">
          <ImperativeQuad />
        </Stage>
      </AtFrame>
    </OuterFrame.Provider>
  );
};
const ImperativeQuad = () => {
  const outer = useContext(OuterFrame);
  const mesh = useMemo(() => new Mesh(new PlaneGeometry(1, 2), new MeshBasicMaterial({ color: "#fff" })), []);
  useR3FFrame(() => {
    mesh.position.x = -1.5 + 0.5 * outer;
  });
  return <primitive object={mesh} />;
};

/** `propsOnly`: the quad's position is a prop from the frame, `floor(frame / 3)`, so it changes at frames 0, 3, 6, 9. */
const Stepped = () => {
  const frame = useFrame();
  const mesh = useMemo(() => logged(new Mesh(new PlaneGeometry(1, 2), new MeshBasicMaterial({ color: "#fff" })), () => frameNow), []);
  frameNow = frame;
  return (
    <Stage width={64} height={32} camera={camA} toneMapping="none" propsOnly>
      <primitive object={mesh} position={[-1.5 + 0.5 * Math.floor(frame / 3), 0, 0]} />
    </Stage>
  );
};
let frameNow = -1;

/**
 * `Stepped` with a motion blur: 4 samples over half a frame, added at 1/4 each, the frame's render taken over. Frame 3
 * blurs the steps x = 0 and x = 1, frame 4 is all x = 1, though its commit equals frame 3's.
 */
const SteppedBlur = () => (
  <Stage width={64} height={32} camera={camA} toneMapping="none" propsOnly>
    <SteppedBlurQuad />
  </Stage>
);
/** Reads the frame inside the stage, so each sample commit re-times it. */
const SteppedBlurQuad = () => {
  const frame = useFrame();
  const { gl, scene, camera: cam } = useThree();
  const material = useMemo(() => new MeshBasicMaterial({ color: "#fff", transparent: true, blending: AdditiveBlending }), []);
  useSubFrames({ samples: 4, shutter: 0.5 }, (i, n) => {
    material.opacity = 1 / n;
    gl.autoClear = i === 0;
    gl.render(scene, cam);
    gl.autoClear = true;
  });
  useR3FFrame(() => undefined, 1);
  return (
    <mesh position={[-1.5 + 0.5 * Math.floor(frame / 3), 0, 0]} material={material}>
      <planeGeometry args={[1, 2]} />
    </mesh>
  );
};

/** `propsOnly`: at frame 2 an effect recolors the quad imperatively and calls `invalidate()`; nothing else changes. */
const Invalidated = () => {
  const frame = useFrame();
  frameNow = frame;
  return (
    <Stage width={64} height={32} camera={camA} toneMapping="none" propsOnly>
      <InvalidatedQuad frame={frame} />
    </Stage>
  );
};
const InvalidatedQuad = ({ frame }: { frame: number }) => {
  const invalidate = useThree((s) => s.invalidate);
  const mesh = useMemo(() => logged(new Mesh(new PlaneGeometry(1, 2), new MeshBasicMaterial({ color: "#ff0000" })), () => frameNow), []);
  useLayoutEffect(() => {
    if (frame !== 2) return;
    (mesh.material as MeshBasicMaterial).color.set("#00ff00");
    invalidate();
  }, [frame, mesh, invalidate]);
  return <primitive object={mesh} />;
};

/** `propsOnly` that is not a boolean: the scene's (code 1). */
const BadPropsOnly = () => (
  <Stage width={16} height={16} propsOnly={"yes" as unknown as boolean}>
    <mesh />
  </Stage>
);

/**
 * A sampler under `<From frame={1}>`, rendered at frame 1 with 4 samples: it is mounted only at the last sample (the
 * earlier ones fall before 1), so only `onSample(3, 4)` reaches it, and the stage's sampling holds for every sample.
 */
const LateSampler = () => {
  const frame = useFrame();
  useSubFrames({ samples: 4, shutter: 0.5 }, (i, n) => {
    log.push({ sample: i, n, frame });
  });
  return null;
};
const SampledFrom = () => (
  <Stage width={16} height={16}>
    <From frame={1}>
      <LateSampler />
    </From>
  </Stage>
);

/**
 * R3F's clock under `<AtFrame>`: a quad placed from `state.clock.elapsedTime` (seconds)
 * in the stage that sees `floor(frame / 2) · 2`; frame 3 keeps frame 2's picture, which a render of frame 3 alone
 * must give too.
 */
const ClockQuad = () => {
  const mesh = useMemo(() => new Mesh(new PlaneGeometry(1, 2), new MeshBasicMaterial({ color: "#fff" })), []);
  useR3FFrame((state) => {
    mesh.position.x = -1.5 + state.clock.elapsedTime * 10;
  });
  return <primitive object={mesh} />;
};
const ClockFrozen = ({ propsOnly }: { propsOnly: boolean }) => {
  const outer = useFrame();
  return (
    <AtFrame frame={Math.floor(outer / 2) * 2}>
      <Stage width={64} height={32} camera={camA} toneMapping="none" propsOnly={propsOnly}>
        <ClockQuad />
      </Stage>
    </AtFrame>
  );
};

// ---- R3F dirty(): a stage under <AtFrame> drawn only when something changed ----

const camA = camera(2, 1);
const camB = camera(1, 1);
/** Logs each draw (R3F's clock runs only in a draw). */
const Draws = () => {
  const outer = useContext(OuterFrame);
  useR3FFrame(() => {
    log.push({ draw: outer });
  });
  return null;
};
const OuterFrame = createContext(-1);
/**
 * The stage sees `floor(frame / 2) · 2`. From frame 3 the quad is green (a prop change from outside the frozen frame:
 * an R3F mutation), from frame 7 the camera is another object, from frame 9 shadows are on. Frames 1 and 5 change
 * nothing, so they keep the previous frame.
 */
const Frozen = ({ propsOnly }: { propsOnly: boolean }) => {
  const outer = useFrame();
  return (
    <OuterFrame.Provider value={outer}>
      <AtFrame frame={Math.floor(outer / 2) * 2}>
        <Stage width={64} height={32} camera={outer >= 7 ? camB : camA} shadows={outer >= 9} toneMapping="none" propsOnly={propsOnly}>
          <Draws />
          <FrozenQuad color={outer >= 3 ? "#00ff00" : "#ff0000"} />
        </Stage>
      </AtFrame>
    </OuterFrame.Provider>
  );
};
const FrozenQuad = ({ color }: { color: string }) => {
  const frame = useFrame();
  return (
    <mesh position={[-1.5 + 0.25 * frame, 0, 0]}>
      <planeGeometry args={[1, 2]} />
      <meshBasicMaterial color={color} />
    </mesh>
  );
};

// ---- Seek: a stage whose dirty() is false draws again before a frame that does not follow the previous one ----

/** A 16 × 16 stage filled with `REUSE_COLORS[frame]`, never dirty: only a first draw or a seek draws it. */
const l1Seek = (ctx: SceneContext): Node2D[] => [{
  kind: "Stage", key: "seek", width: 16, height: 16, toneMapping: "none",
  draw: (d) => {
    reuseScene ??= (() => {
      const material = new MeshBasicMaterial();
      const scene = new Scene();
      scene.add(new Mesh(new PlaneGeometry(4, 4), material));
      return { scene, material, camera: camera(1, 1) };
    })();
    reuseScene.material.color.set(REUSE_COLORS[ctx.frame % REUSE_COLORS.length] ?? "#000");
    (d.renderer as WebGLRenderer).render(reuseScene.scene, reuseScene.camera);
    log.push({ draw: ctx.frame });
  },
  dirty: () => false,
}];

// ---- The renderer's state members per stage ----

const empty = new Scene();
/** What a stage sees of the renderer's state members at the start of its draw. */
const members = (r: WebGLRenderer): Record<string, unknown> => ({
  clear: [`#${r.getClearColor(new Color()).getHexString()}`, r.getClearAlpha()],
  outputColorSpace: r.outputColorSpace,
  shadowMap: [r.shadowMap.enabled, r.shadowMap.type],
  autoClear: r.autoClear,
  toneMappingExposure: r.toneMappingExposure,
  clippingPlanes: r.clippingPlanes.length,
});

/**
 * Stage `a` (x 0) sets a white opaque clear color, a linear output, VSM shadows, `autoClear` off for depth, exposure 2
 * and a clipping plane at frame 0; stages `b` (x 16) before it and `c` (x 32) after it draw an empty scene every
 * frame (autoClear: their clear color). Each logs what it sees at the start of its draw.
 */
const l1State = (ctx: SceneContext): Node2D[] => {
  const stage = (key: string, x: number): Node2D => ({
    kind: "Group", x, children: [{
      kind: "Stage", key, width: 16, height: 16,
      draw: (d) => {
        const r = d.renderer as WebGLRenderer;
        log.push({ key, frame: ctx.frame, ...members(r) });
        if (key === "a" && ctx.frame === 0) {
          r.setClearColor("#fff", 1);
          r.outputColorSpace = LinearSRGBColorSpace;
          r.shadowMap.enabled = true;
          r.shadowMap.type = VSMShadowMap;
          r.autoClearDepth = false;
          r.toneMappingExposure = 2;
          r.clippingPlanes.push(new Plane(new Vector3(0, 0, 1), 10));
        }
        r.render(empty, camera(1, 1));
      },
      dirty: () => true,
    } satisfies StageNode],
  });
  return [stage("b", 16), stage("a", 0), stage("c", 32)];
};

/** A stage that sets its context's `drawingBufferColorSpace` (WebGL 1.0 §5.14) to `"display-p3"`. */
const l1P3 = (): Node2D[] => [{
  kind: "Stage", key: "p3", width: 8, height: 8,
  draw: (d) => {
    const gl = (d.renderer as WebGLRenderer).getContext() as unknown as { drawingBufferColorSpace: string };
    gl.drawingBufferColorSpace = "display-p3";
  },
  dirty: () => true,
}];

// ---- The grade on a reused frame and on a stage that draws nothing ----

const GRADES: readonly Grade[] = [{}, { saturate: 0 }, { lift: 1, liftColor: "rgb(0, 0, 255)" }];

/** A 16 × 16 stage in `PANEL`, drawn once (never dirty) with `GRADES[frame]`. */
const l1GradedReuse = (ctx: SceneContext): Node2D[] => [{
  kind: "Stage", key: "graded", width: 16, height: 16, toneMapping: "none", grade: GRADES[ctx.frame % GRADES.length] ?? {},
  draw: (d) => {
    const scene = new Scene();
    scene.add(new Mesh(new PlaneGeometry(4, 4), new MeshBasicMaterial({ color: PANEL })));
    (d.renderer as WebGLRenderer).render(scene, camera(1, 1));
    log.push({ draw: ctx.frame });
  },
  dirty: () => false,
}];

/** A 16 × 16 stage that draws nothing, with the grade of the props. */
const l1Lift = (ctx: SceneContext<{ grade: Grade }>): Node2D[] => [{
  kind: "Stage", key: "lift", width: 16, height: 16, grade: ctx.props.grade,
  draw: () => undefined,
  dirty: () => true,
}];

// ---- Canvases read ahead: canvases drawn in the frame that uploads them ----

// The runtime's `document` and canvas: the project has no DOM types.
type Picture = InstanceType<typeof import("skia-canvas").Canvas>;
declare const document: { createElement(tag: "canvas"): Picture };

const PICTURES = 6;
/** Picture `i`: 1024 × 1024 with alpha, a gradient, a circle, a hole and picture `i − 1` drawn into it. */
const picture = (i: number, before: Picture | undefined): Picture => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1024;
  const ctx = canvas.getContext("2d");
  const g = ctx.createLinearGradient(0, 0, 1024, 1024);
  g.addColorStop(0, `hsla(${String(i * 60)}, 80%, 50%, 0.4)`);
  g.addColorStop(1, `hsl(${String(i * 60 + 90)}, 70%, 60%)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 1024, 1024);
  ctx.fillStyle = "#fff8";
  ctx.beginPath();
  ctx.arc(512, 512, 300, 0, 7);
  ctx.fill();
  ctx.clearRect(100 + i * 40, 100, 80, 300);
  if (before !== undefined) ctx.drawImage(before, 600, 600, 300, 300);
  return canvas;
};
const pictures = (): Picture[] => {
  const all: Picture[] = [];
  for (let i = 0; i < PICTURES; i++) all.push(picture(i, all.at(-1)));
  return all;
};
const redraw = (canvas: Picture | undefined): void => {
  if (canvas === undefined) throw new Error("no picture");
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#00ff00";
  ctx.fillRect(0, 0, 1024, 1024);
};
/** Its texture; R3F would set the colour space of a `map` itself. */
const pictureMap = (canvas: Picture | undefined): CanvasTexture => {
  const map = new CanvasTexture(canvas as never);
  map.colorSpace = SRGBColorSpace;
  return map;
};
const pictureX = (i: number): number => (i - (PICTURES - 1) / 2) * 0.6;

/** The pictures side by side; `ahead`: the node names its canvases. The last one is drawn again in the draw.
 * Frame 0 defers once, as the React frontend does: the canvases are read between its two passes. */
let shown: { scene: Scene; canvases: Picture[] } | null = null;
const l1Pictures = (ctx: SceneContext<{ ahead: boolean }>): Node2D[] => {
  if (shown === null) {
    const scene = new Scene();
    const canvases = pictures();
    canvases.forEach((canvas, i) => {
      const mesh = new Mesh(new PlaneGeometry(0.6, 1.8), new MeshBasicMaterial({ map: pictureMap(canvas), transparent: true }));
      mesh.position.x = pictureX(i);
      scene.add(mesh);
    });
    shown = { scene, canvases };
  }
  const { scene, canvases } = shown;
  if (ctx.frame === 0 && log.length === 0) ctx.defer(Promise.resolve());
  log.push({ pass: ctx.frame });
  return [{
    kind: "Stage", key: "pictures", width: 64, height: 32, toneMapping: "none",
    draw: (d) => {
      if (d.frame === 0) redraw(canvases.at(-1));
      (d.renderer as WebGLRenderer).render(scene, quadCamera);
    },
    dirty: () => true,
    ...(ctx.props.ahead ? { canvases: () => canvases } : {}),
  }];
};

const PictureMesh = ({ canvas, x, visible = true }: { canvas: Picture | undefined; x: number; visible?: boolean }) => {
  const map = useMemo(() => pictureMap(canvas), [canvas]);
  return (
    <mesh position-x={x} visible={visible}>
      <planeGeometry args={[0.6, 1.8]} />
      <meshBasicMaterial map={map} transparent />
    </mesh>
  );
};
/** The same picture by R3F, the last canvas drawn again in `useFrame`; one more canvas out of view, one hidden. */
const Pictures = () => {
  const canvases = useMemo(pictures, []);
  const [outside, hidden] = useMemo(() => [picture(7, undefined), picture(8, undefined)], []);
  useR3FFrame(({ clock }) => {
    if (clock.elapsedTime === 0) redraw(canvases.at(-1));
  });
  return (
    <>
      {canvases.map((canvas, i) => <PictureMesh key={i} canvas={canvas} x={pictureX(i)} />)}
      <PictureMesh canvas={outside} x={9} />
      <PictureMesh canvas={hidden} x={0} visible={false} />
    </>
  );
};
const R3FPictures = () => <Stage width={64} height={32} camera={quadCamera} toneMapping="none"><Pictures /></Stage>;

/** Pictures that take long to draw (big blurs), made before the first frame; two deferred passes. */
let slow: Picture[] = [];
const makeSlow = (): object => {
  slow = [1, 2, 3, 4].map((i) => {
    const canvas = picture(i, undefined);
    const ctx = canvas.getContext("2d");
    ctx.filter = "blur(80px)";
    for (let k = 0; k < 3000; k++) ctx.fillRect((k % 50) * 10, 100, 500, 500);
    return canvas;
  });
  return {};
};
const l1Slow = (ctx: SceneContext): Node2D[] => {
  if (log.length < 2) ctx.defer(Promise.resolve());
  log.push({ pass: ctx.frame });
  return [{ kind: "Stage", key: "slow", width: 64, height: 32, draw: () => undefined, dirty: () => true, canvases: () => slow }];
};

/** Canvases drawn in render, without `useMemo`: each render has new ones, and with `random` each pass renders. */
const Unkept = ({ random }: { random: boolean }) => {
  useFrame();
  if (random) Math.random();
  return <>{pictures().map((canvas, i) => <PictureMesh key={i} canvas={canvas} x={pictureX(i)} />)}</>;
};
const R3FUnkept = ({ random }: { random: boolean }) =>
  <Stage width={64} height={32} camera={quadCamera} toneMapping="none"><Unkept random={random} /></Stage>;

registerScenes([
  { id: "L1Slow", scene: l1Slow, metadata: makeSlow, ...VIDEO },
  { id: "L1Pictures", scene: l1Pictures, defaultProps: { ahead: true }, ...VIDEO },
  { id: "L1SubFrames", scene: l1SubFrames, defaultProps: { samples: 4, shutter: 0.5 }, ...VIDEO },
  { id: "L1Seek", scene: l1Seek, ...VIDEO },
  { id: "L1State", scene: l1State, ...VIDEO },
  { id: "L1P3", scene: l1P3, ...VIDEO },
  { id: "L1GradedReuse", scene: l1GradedReuse, ...VIDEO },
  { id: "L1Lift", scene: l1Lift, defaultProps: { grade: { lift: 0.5, liftColor: "#ff0000" } }, ...VIDEO },
  { id: "L1Quads", scene: l1Quads, defaultProps: { toneMapping: "aces" }, ...VIDEO },
  { id: "L1Reuse", scene: l1Reuse, ...VIDEO },
  { id: "L1Viewport", scene: l1Viewport, ...VIDEO },
  { id: "L1Outside", scene: (ctx: SceneContext<{ when: When }>) => [...l1Keep(), ...l1Outside(ctx)], defaultProps: { when: "other" }, ...VIDEO },
]);
register([
  { id: "R3FUnkept", component: R3FUnkept, defaultProps: { random: false }, ...VIDEO },
  { id: "R3FPictures", component: R3FPictures, ...VIDEO },
  { id: "R3FQuads", component: R3FQuads, defaultProps: { toneMapping: "aces" }, ...VIDEO },
  { id: "Split", component: Split, ...VIDEO },
  { id: "SplitAlone", component: SplitAlone, defaultProps: { side: "left" }, ...VIDEO },
  { id: "Spin", component: Spin, ...VIDEO },
  { id: "Graded", component: Graded, defaultProps: { grade: { saturate: 0 } }, ...VIDEO },
  { id: "Controls", component: Controls, ...VIDEO },
  { id: "Blur", component: Blur, defaultProps: { samples: 6, shutter: 0.5 }, ...VIDEO },
  { id: "Frozen", component: Frozen, defaultProps: { propsOnly: false }, ...VIDEO },
  { id: "Imperative", component: Imperative, ...VIDEO },
  { id: "Stepped", component: Stepped, ...VIDEO },
  { id: "SteppedBlur", component: SteppedBlur, ...VIDEO },
  { id: "Invalidated", component: Invalidated, ...VIDEO },
  { id: "BadPropsOnly", component: BadPropsOnly, ...VIDEO },
  { id: "SampledFrom", component: SampledFrom, ...VIDEO },
  { id: "ClockFrozen", component: ClockFrozen, defaultProps: { propsOnly: false }, ...VIDEO },
  { id: "BlurBad", component: BlurBad, defaultProps: { mode: "suspend" }, ...VIDEO },
]);
