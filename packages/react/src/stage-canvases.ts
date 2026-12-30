// `StageNode.canvases` of the R3F `<Stage>`: the canvases of the textures its next draw will upload, for the runtime to
// read ahead of the upload. It is a hint for speed: a canvas left out (a portal's scene, an effect pass, an object or a
// camera `useFrame` moves into view) is read at its upload, one too many is read in vain. So it follows three's own
// choice, visible objects in the camera's frustum, and changes nothing in the scene: world matrices and bounding spheres
// three has not computed yet are computed aside, as a `useFrame` before the render may still read or change what they
// come from.
import type { Camera, Material, Matrix4, Object3D, Scene } from "three";

type Three = typeof import("three");

/** A canvas as a texture's image: what has a `getContext`. */
const isCanvas = (image: unknown): image is object =>
  typeof image === "object" && image !== null && typeof (image as { getContext?: unknown }).getContext === "function";

/** Adds the canvas of `value` to `out`, if it is a texture of one. */
function addTexture(value: unknown, out: Set<object>): void {
  if (typeof value !== "object" || value === null || (value as { isTexture?: unknown }).isTexture !== true) return;
  const { image } = value as { image: unknown };
  if (isCanvas(image)) out.add(image);
}

/** The canvases of a material's own textures and of its uniforms. */
function materialCanvases(material: Material): Set<object> {
  const out = new Set<object>();
  for (const value of Object.values(material)) addTexture(value, out);
  const { uniforms } = material as { uniforms?: Record<string, { value?: unknown } | null> };
  for (const uniform of Object.values(uniforms ?? {})) addTexture(uniform?.value, out);
  return out;
}

/** World matrices as the next render will compute them, kept aside. */
class WorldMatrices {
  readonly #three: Three;
  readonly #known = new Map<Object3D, Matrix4>();

  constructor(three: Three) {
    this.#three = three;
  }

  of(object: Object3D): Matrix4 {
    let world = this.#known.get(object);
    if (world !== undefined) return world;
    if (!object.matrixWorldAutoUpdate) world = object.matrixWorld;
    else {
      world = this.#local(object);
      if (object.parent !== null) world.premultiply(this.of(object.parent));
    }
    this.#known.set(object, world);
    return world;
  }

  /** `object.matrix` after `updateMatrix`, which is undone. */
  #local(object: Object3D): Matrix4 {
    if (!object.matrixAutoUpdate) return new this.#three.Matrix4().copy(object.matrix);
    const { matrixWorldNeedsUpdate } = object;
    const before = new this.#three.Matrix4().copy(object.matrix);
    object.updateMatrix();
    const local = new this.#three.Matrix4().copy(object.matrix);
    object.matrix.copy(before);
    object.matrixWorldNeedsUpdate = matrixWorldNeedsUpdate;
    return local;
  }
}

/** The canvases of the textures a render of `scene` by `camera` would upload. */
export function stageCanvases(three: Three, scene: Scene, camera: Camera): Set<object> {
  const out = new Set<object>();
  addTexture(scene.background, out);
  addTexture(scene.environment, out);
  const world = new WorldMatrices(three);
  const frustum = new three.Frustum().setFromProjectionMatrix(
    new three.Matrix4().copy(world.of(camera)).invert().premultiply(camera.projectionMatrix),
    three.WebGLCoordinateSystem, (camera as { reversedDepth?: boolean }).reversedDepth === true,
  );
  const inView = (object: Object3D): boolean => {
    const { geometry, boundingSphere, isSprite } = object as {
      geometry?: InstanceType<Three["BufferGeometry"]>; boundingSphere?: unknown; isSprite?: boolean;
    };
    // Its own sphere (instanced, skinned, batched) or test (a sprite): taken as in view.
    if (!object.frustumCulled || geometry === undefined || boundingSphere !== undefined || isSprite === true) return true;
    const known = geometry.boundingSphere;
    if (known === null) geometry.computeBoundingSphere();
    const sphere = new three.Sphere();
    if (geometry.boundingSphere !== null) sphere.copy(geometry.boundingSphere);
    geometry.boundingSphere = known;
    return frustum.intersectsSphere(sphere.applyMatrix4(world.of(object)));
  };
  const known = new Map<Material, Set<object>>();
  const canvasesOf = (material: Material): Set<object> => {
    let canvases = known.get(material);
    if (canvases === undefined) known.set(material, (canvases = materialCanvases(material)));
    return canvases;
  };
  scene.traverseVisible((object) => {
    const { material, map } = object as { material?: Material | Material[]; map?: unknown };
    // A spot light's map.
    addTexture(map, out);
    if (material === undefined) return;
    const missing = (Array.isArray(material) ? material : [material])
      .flatMap((m) => [...canvasesOf(m)]).filter((canvas) => !out.has(canvas));
    if (missing.length > 0 && inView(object)) for (const canvas of missing) out.add(canvas);
  });
  return out;
}
