// The heavy 3D scene: the memory load of a long 3D film, made from code. Four voxel towns are drawn one after another in
// one process, three smaller ones and a large one (./town.ts): their meshes go through a store (./meshes.ts), an earlier
// town is freed at the end of its shot, and the picture runs through a chain of half-float targets (./post.ts). What
// fills the memory, and why it is here:
// - GPU: the meshes, the targets, a shadow map, a painted canvas texture a billboard; the last small town's meshes,
//   which are freed after the large town's upload;
// - outside V8: the cells and the light of the town, and in a cold run the arrays of the mesher;
// - V8: an object a car a frame, which live until a full collection.
// What its peaks cannot show: an engine cost under about 1.3 GB that arises after the store's `put` does not move the
// cold peak, which the mesher sets (the content column and the warm peak show it if it lasts), and the GPU number is the
// same whether the third town's buffers were deleted or leaked. Compare the scene only with its own earlier runs.
// `Heavy3d` is the measured size; `Heavy3dSmall` the same scene as a test. Props: `size` scales the towns' sides, `lead`
// and `last` are the frames of each small town and of the large one.
import { use, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useFrame as useDraw, useThree } from "@react-three/fiber";
import {
  Box3, BufferAttribute, BufferGeometry, CanvasTexture, Color, DataTexture, DoubleSide, DynamicDrawUsage, InstancedMesh, Matrix4, MeshLambertMaterial,
  Object3D, Quaternion, SRGBColorSpace, Sphere, Vector3, type DirectionalLight, type Material,
} from "three";
import { From, Stage, register, registerCacheEvictor, useFrame, useStageBuffer, useVideo, type CompositionSpec } from "#engine";
import { loadTown, type StoredTown } from "./meshes.ts";
import { chainOf } from "./post.ts";
import { ATTRIBUTES, TILES, TOWN_HEIGHT, carAt, lightOf, random, townSpecs, type Bucket, type Sign, type TownSpec } from "./town.ts";

interface Props {
  readonly size: number;
  readonly lead: number;
  readonly last: number;
}

// ---- materials, shared by every town ----

/** The atlas: a tile a block, light noise that the vertex colours tint; leaves and glass have holes. */
const atlas = ((): DataTexture => {
  const tile = 16;
  const side = tile * TILES;
  const data = new Uint8Array(side * side * 4);
  const next = random(5);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const block = Math.floor(y / tile) * TILES + Math.floor(x / tile);
      const edge = x % tile === 0 || y % tile === 0;
      const hole = block === 14 ? next() < 0.3 : block === 13 && !edge && (x + y) % 5 !== 0;
      data.set([1, 1, 1, 0].map((v, i) => (i === 3 ? (hole ? 0 : 255) : v * Math.floor(200 + 55 * next()))), (y * side + x) * 4);
    }
  const texture = new DataTexture(data, side, side);
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
})();

/** Lambert with the mesher's own light: sky light and corner shade darken, lit windows glow, leaves sway. */
const blockMaterial = (options: ConstructorParameters<typeof MeshLambertMaterial>[0]): MeshLambertMaterial => {
  const material = new MeshLambertMaterial({ map: atlas, vertexColors: true, ...options });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace("#include <common>", "#include <common>\nattribute vec4 light;\nvarying vec4 cellLight;")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\ncellLight = light;\ntransformed.x += (light.w - 0.5) * 0.3;");
    shader.fragmentShader = shader.fragmentShader
      .replace("#include <common>", "#include <common>\nvarying vec4 cellLight;")
      .replace("#include <opaque_fragment>",
               "outgoingLight = outgoingLight * mix(0.25, 1.0, cellLight.x) * cellLight.z + vec3(1.0, 0.75, 0.4) * cellLight.y;\n#include <opaque_fragment>");
  };
  return material;
};
const MATERIALS: Readonly<Record<Bucket["kind"], Material>> = {
  solid: blockMaterial({}),
  cutout: blockMaterial({ alphaTest: 0.5 }),
  water: blockMaterial({ transparent: true, opacity: 0.7, depthWrite: false }),
};
const CAR = new MeshLambertMaterial();

// ---- towns in memory ----

interface Shown extends StoredTown {
  readonly geometries: readonly { readonly kind: Bucket["kind"]; readonly geometry: BufferGeometry }[];
  readonly boards: readonly { readonly sign: Sign; readonly geometry: BufferGeometry; readonly material: MeshLambertMaterial }[];
}
interface Kept {
  /** The frames of the shot that draws the town. */
  readonly from: number;
  readonly to: number;
  readonly name: string;
  readonly promise: Promise<Shown>;
  shown?: Shown;
  /** Scenes that draw it now. */
  users: number;
}
const kept = new Map<string, Kept>();

/** Forgets the towns `needed` does not name: their GPU objects first, then the mapping they were read from. */
const free = (needed: (k: Kept) => boolean): void => {
  for (const [key, k] of kept) {
    if (k.shown === undefined || needed(k)) continue;
    for (const { geometry } of k.shown.geometries) geometry.dispose();
    for (const { geometry, material } of k.shown.boards) {
      geometry.dispose();
      material.map?.dispose();
      material.dispose();
    }
    k.shown.release();
    kept.delete(key);
    console.log(`HEAVY3D ${k.name} freed`);
  }
};
registerCacheEvictor("shot", ({ remaining }) => {
  free((k) => k.users > 0 || remaining === null || remaining.some((f) => f >= k.from && f <= k.to));
});
registerCacheEvictor("soft", () => { free((k) => k.users > 0); });
registerCacheEvictor("hard", () => { free((k) => k.users > 0); });

interface Canvas2d {
  width: number;
  height: number;
  getContext(kind: "2d"): { fillStyle: string; fillRect(x: number, y: number, w: number, h: number): void };
}

/** A billboard: a curved panel with a geometry and a painted canvas of its own. */
const board = (sign: Sign): Shown["boards"][number] => {
  const next = random(sign.seed);
  const canvas = (globalThis as unknown as { document: { createElement(tag: "canvas"): Canvas2d } }).document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const ctx = canvas.getContext("2d");
  const colour = (): string => `rgb(${[0, 1, 2].map(() => String(Math.floor(60 + 195 * next()))).join(", ")})`;
  ctx.fillStyle = colour();
  ctx.fillRect(0, 0, 128, 128);
  for (let i = 0; i < 24; i++) {
    ctx.fillStyle = colour();
    ctx.fillRect(Math.floor(next() * 110), Math.floor(next() * 110), 4 + Math.floor(next() * 40), 4 + Math.floor(next() * 20));
  }
  const map = new CanvasTexture(canvas);
  map.colorSpace = SRGBColorSpace;

  const n = 60;
  const position: number[] = [], normal: number[] = [], uv: number[] = [], index: number[] = [];
  const bend = 0.4 + 0.6 * next();
  for (let j = 0; j <= n; j++)
    for (let i = 0; i <= n; i++) {
      const a = (i / n - 0.5) * 2 * bend;
      position.push(5 * Math.sin(a) / bend, (j / n - 0.5) * 6, 5 * (Math.cos(a) - 1) / bend);
      normal.push(Math.sin(a), 0, Math.cos(a));
      uv.push(i / n, j / n);
      const v = j * (n + 1) + i;
      if (i < n && j < n) index.push(v, v + 1, v + n + 2, v, v + n + 2, v + n + 1);
    }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(position), 3));
  geometry.setAttribute("normal", new BufferAttribute(new Float32Array(normal), 3));
  geometry.setAttribute("uv", new BufferAttribute(new Float32Array(uv), 2));
  geometry.setIndex(new BufferAttribute(new Uint32Array(index), 1));
  return { sign, geometry, material: new MeshLambertMaterial({ map, side: DoubleSide }) };
};

/** Orders the water's quads from the farthest to the nearest, in place in the index (a mapped entry copies those pages). */
const sortWater = ({ quads, attributes: [position], index }: Bucket, eye: Vector3): void => {
  if (position === undefined) return;
  const far = new Float32Array(quads);
  for (let q = 0; q < quads; q++)
    far[q] = ((position[q * 12] ?? 0) - eye.x) ** 2 + ((position[q * 12 + 1] ?? 0) - eye.y) ** 2 + ((position[q * 12 + 2] ?? 0) - eye.z) ** 2;
  const order = Uint32Array.from({ length: quads }, (_, q) => q).sort((a, b) => (far[b] ?? 0) - (far[a] ?? 0) || a - b);
  order.forEach((q, i) => { index.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], i * 6); });
};

const show = async (spec: TownSpec): Promise<Shown> => {
  const stored = await loadTown(spec);
  const { width, depth } = spec;
  const box = new Box3(new Vector3(-width / 2, -TOWN_HEIGHT, -depth / 2), new Vector3(width / 2, TOWN_HEIGHT, depth / 2));
  const geometries = stored.buckets.map((bucket) => {
    if (bucket.kind === "water") sortWater(bucket, eyeAt(spec, 0));
    const geometry = new BufferGeometry();
    ATTRIBUTES.forEach(([name, n], i) => {
      const array = bucket.attributes[i];
      if (array !== undefined) geometry.setAttribute(name, new BufferAttribute(array, n));
    });
    geometry.setIndex(new BufferAttribute(bucket.index, 1));
    geometry.boundingBox = box;
    geometry.boundingSphere = box.getBoundingSphere(new Sphere());
    return { kind: bucket.kind, geometry };
  });
  const quads = stored.buckets.reduce((sum, b) => sum + b.quads, 0);
  console.log(`HEAVY3D ${spec.name} ${stored.how}: ${String(width)}x${String(TOWN_HEIGHT)}x${String(depth)} cells, ${String(quads)} quads, ` +
              `${String(stored.town.cars.length)} cars, ${String(stored.town.signs.length)} billboards`);
  return { ...stored, geometries, boards: stored.town.signs.map(board) };
};

const townOf = (spec: TownSpec, from: number, to: number): Kept => {
  const key = `${spec.name} ${String(spec.width)}`;
  let k = kept.get(key);
  if (k === undefined) {
    const made: Kept = {
      from, to, name: spec.name, users: 0,
      promise: show(spec).then((shown) => {
        made.shown = shown;
        return shown;
      }),
    };
    kept.set(key, (k = made));
  }
  return k;
};

// ---- the picture ----

/** From above the south-east with most of the town in view, moving slowly. */
const eyeAt = (spec: TownSpec, frame: number): Vector3 => {
  const r = Math.max(spec.width, spec.depth);
  const a = 0.7 + frame * 0.002;
  return new Vector3(Math.sin(a) * r * 0.3, 60 + r * 0.16, Math.cos(a) * r * 0.42);
};

const SHADOW = 60;

const Picture = ({ spec, from, to }: { spec: TownSpec; from: number; to: number }) => {
  const frame = useFrame();
  const entry = townOf(spec, from, to);
  const { town, geometries, boards } = use(entry.promise);
  const camera = useThree((s) => s.camera);
  const buffer = useStageBuffer();
  const sun = useRef<DirectionalLight>(null);

  useEffect(() => {
    entry.users++;
    return () => { entry.users--; };
  }, [entry]);

  // The traffic: where every car is and how lit, an object each for this frame; the nearest are drawn. So few that their
  // upload takes ANGLE no new buffers to speak of, and it keeps the freed town's in its free list.
  const fleet = useMemo(() => {
    const mesh = new InstancedMesh(CAR_BODY, CAR, Math.min(DRAWN, town.cars.length));
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return mesh;
  }, [town]);
  useEffect(() => () => { fleet.dispose(); }, [fleet]);
  const eye = eyeAt(spec, frame);
  const cars = town.cars.map((car) => {
    const at = carAt(town, car, frame);
    const position = new Vector3(at.x - spec.width / 2, at.y - 32 + 0.5, at.z - spec.depth / 2);
    const turn = new Quaternion().setFromAxisAngle(Object3D.DEFAULT_UP, (car.alongX ? Math.PI / 2 : 0) + (car.speed < 0 ? Math.PI : 0));
    const lit = lightOf(town.light, (Math.floor(at.z) * spec.width + Math.floor(at.x)) * TOWN_HEIGHT + at.y);
    return { matrix: new Matrix4().compose(position, turn, SCALE), color: new Color().setHSL(car.hue, 0.6, 0.45).multiplyScalar(0.3 + 0.7 * lit), position, turn, far: position.distanceToSquared(eye) };
  }).sort((a, b) => a.far - b.far);
  useLayoutEffect(() => {
    cars.slice(0, fleet.count).forEach((car, i) => {
      fleet.setMatrixAt(i, car.matrix);
      fleet.setColorAt(i, car.color);
    });
    fleet.instanceMatrix.needsUpdate = true;
    if (fleet.instanceColor !== null) fleet.instanceColor.needsUpdate = true;
  }, [cars, fleet]);

  useLayoutEffect(() => {
    camera.position.copy(eyeAt(spec, frame));
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    if (sun.current !== null) {
      sun.current.position.set(60, 90, 40);
      sun.current.shadow.camera.updateProjectionMatrix();
    }
  }, [camera, frame, spec]);

  // A subscriber with a priority draws the stage itself (R3F): the picture and its passes.
  useDraw(({ gl, scene, camera: view }) => { chainOf(buffer.width, buffer.height).render(gl, scene, view); }, 1);

  return (
    <>
      <color attach="background" args={["#8fb4dc"]} />
      <hemisphereLight args={["#bcd4ff", "#5a5040", 1.6]} />
      <directionalLight ref={sun} intensity={2.4} castShadow shadow-mapSize={[2048, 2048]} shadow-camera-left={-SHADOW} shadow-camera-right={SHADOW}
        shadow-camera-top={SHADOW} shadow-camera-bottom={-SHADOW} shadow-camera-far={300} shadow-bias={-0.002} />
      {geometries.map(({ kind, geometry }) => (
        <mesh key={kind} geometry={geometry} material={MATERIALS[kind]} receiveShadow frustumCulled={false} dispose={null} />
      ))}
      {boards.map(({ sign, geometry, material }) => (
        <mesh key={sign.seed} geometry={geometry} material={material} position={[sign.x - spec.width / 2, sign.y - 32, sign.z - spec.depth / 2]}
          frustumCulled={false} dispose={null} />
      ))}
      <primitive object={fleet} />
    </>
  );
};

/** Cars drawn at once. */
const DRAWN = 1000;
const SCALE = new Vector3(0.9, 0.8, 1.8);
const CAR_BODY = new BufferGeometry();
{
  // A unit box without its bottom.
  const sides = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]] as const;
  const position: number[] = [], normal: number[] = [], index: number[] = [];
  sides.forEach(([x, y, z], i) => {
    const n = new Vector3(x, y, z), a = new Vector3(y, z, x), b = n.clone().cross(a);
    for (const [s, t] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      position.push(...n.clone().addScaledVector(a, s).addScaledVector(b, t).multiplyScalar(0.5).toArray());
      normal.push(x, y, z);
    }
    index.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3);
  });
  CAR_BODY.setAttribute("position", new BufferAttribute(new Float32Array(position), 3));
  CAR_BODY.setAttribute("normal", new BufferAttribute(new Float32Array(normal), 3));
  CAR_BODY.setIndex(index);
}

const Heavy3d = ({ size, lead, last }: Props) => {
  const { width, height } = useVideo();
  return townSpecs(size).map((spec, i, all) => {
    const from = i * lead;
    const frames = i === all.length - 1 ? last : lead;
    return (
      <From key={spec.name} frame={from} durationInFrames={frames}>
        <Stage width={width} height={height} shadows toneMapping="aces" camera={{ fov: 60, near: 1, far: 6000 }}>
          <Picture spec={spec} from={from} to={from + frames - 1} />
        </Stage>
      </From>
    );
  });
};

const composition = (id: string, width: number, height: number, defaultProps: Props): CompositionSpec<Props> => ({
  id, component: Heavy3d, width, height, fps: 30, durationInFrames: 1, defaultProps,
  metadata: ({ lead, last }) => ({ durationInFrames: 3 * lead + last }),
});

register([
  composition("Heavy3d", 1920, 1080, { size: 1, lead: 30, last: 60 }),
  composition("Heavy3dSmall", 240, 136, { size: 0.16, lead: 2, last: 4 }),
]);
