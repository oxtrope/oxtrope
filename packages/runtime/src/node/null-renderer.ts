// `NullRenderer`: the stage's `gl` in `run --gpu=none`, without a GPU context. Its members are the ones the constructor
// of the pinned three r186 `src/renderers/WebGLRenderer.js` assigns (`this.<name> =` and, in `initGLContext`,
// `_this.<name> =`; not the prototype), in three kinds:
// - state: stores and returns its values (size, viewport, scissor and scissor test, drawing-buffer size, pixel
//   ratio, which R3F sets from the stage's `dpr` = `--dpr`, clear colour and alpha, `autoClear*`, clipping planes,
//   the render target (also reset by `resetState`), the sorts `render()` uses, the plain fields);
// - no-op: no observable effect without a GPU (`clear*`, `compile`, `compileAsync` resolves, `initTexture`,
//   `initRenderTarget`, `setEffects`, `setNodesHandler`; `dispose`/`forceContextLoss*`: the singleton
//   outlives a stage);
// - GPU stub: reads the GPU, hands it GPU objects or starts its own loop, and throws `OX_USAGE` naming the member
//   and the kind of run (`run --gpu=none`, the only run without the GPU stages).
// No catch-all `Proxy`: a member three adds in an update is caught by the drift test (`driver.test.ts`).
// `isWebGLRenderer` is `false`: this is not a `WebGLRenderer`, and three reads the flag to pick a path that needs
// `state` (`CubeCamera.update`), which would refuse a scene that only walks. From the prototype it has the
// `coordinateSystem` getter (WebGL's), which `CubeCamera.update` reads first to orient its six cameras.
// `render(scene, camera)` draws nothing, but walks the scene the way three r186's `WebGLRenderer.render` and
// `projectObject` do (camera layers, `visible`, frustum, material visibility, render lists and their sort;
// not the GPU-only parts: XR cameras, the background, the shadow and transmission passes),
// calls the hooks a draw calls (`scene.onBeforeRender`, each item's `onBeforeRender`, its material's
// `onBeforeRender`, its `onAfterRender`, then `scene.onAfterRender`) and counts `info.render.frame`.
// As in the stage host, `render()` works only while the frame loop draws the stages.
import type {
  BufferGeometry, Camera, Color, ColorRepresentation, Frustum, Material, Matrix4, Object3D, Vector2, Vector3, Vector4,
} from "three";
import { usageError } from "../core/errors.ts";
import { isDrawing } from "./stages.ts";

type Three = typeof import("three");
/** A geometry group (`BufferGeometry.groups`): which material an index range draws with. */
type GeometryGroup = BufferGeometry["groups"][number];

/** One render-list entry (three's `WebGLRenderList` item), as the sort comparators get it. */
export interface Item {
  readonly id: number;
  readonly object: Object3D;
  readonly geometry: BufferGeometry;
  readonly material: Material;
  readonly materialVariant: number;
  readonly groupOrder: number;
  readonly renderOrder: number;
  readonly z: number;
  readonly group: GeometryGroup | null;
}

/** The parts of a drawable three object `projectObject` reads (`Mesh`, `Line`, `Points`, `Sprite`). */
interface Drawable extends Object3D {
  readonly isMesh?: boolean;
  readonly isLine?: boolean;
  readonly isPoints?: boolean;
  readonly isSprite?: boolean;
  readonly isGroup?: boolean;
  readonly isLOD?: boolean;
  readonly isInstancedMesh?: boolean;
  readonly isSkinnedMesh?: boolean;
  readonly autoUpdate?: boolean;
  readonly geometry: BufferGeometry;
  readonly material: Material | Material[];
  readonly boundingSphere?: { readonly center: Vector3 } | null;
  readonly skeleton?: { update(): void };
  computeBoundingSphere?(): void;
  update?(camera: Camera): void;
}

/** A renderer hook of `target` called as three calls it: as a method, the renderer first. */
type Hook = (this: object, renderer: NullRenderer, scene: Object3D, camera: Camera, ...rest: unknown[]) => void;
const callHook = (target: object, name: string, ...args: Parameters<Hook>): void => {
  ((target as Readonly<Record<string, unknown>>)[name] as Hook).call(target, ...args);
};

/** `Material.id` (in three, not in its types). */
const idOf = (material: Material): number => (material as unknown as { readonly id: number }).id;

/** three's `painterSortStable` (opaque items). */
const painter = (a: Item, b: Item): number =>
  a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || idOf(a.material) - idOf(b.material) ||
  a.materialVariant - b.materialVariant || a.z - b.z || a.id - b.id;

/** three's `reversePainterSortStable` (transmissive and transparent items). */
const reversePainter = (a: Item, b: Item): number =>
  a.groupOrder - b.groupOrder || a.renderOrder - b.renderOrder || b.z - a.z || a.id - b.id;

const variantOf = (object: Drawable): number => (object.isInstancedMesh === true ? 2 : 0) + (object.isSkinnedMesh === true ? 1 : 0);

/** The render target state: whatever the scene set, read back as is; its `viewport` when it has one. */
type Target = { readonly viewport?: Vector4 } | null;

/** A render-list comparator (`setOpaqueSort`/`setTransparentSort`); `null` = three's default sort. */
export type ListSort = ((a: Item, b: Item) => number) | null;

/** The stand-in canvas: R3F's root key, sized like three sizes its canvas. */
export interface NullCanvas {
  width: number;
  height: number;
  style: Record<string, string>;
}

export class NullRenderer {
  // ---- state: plain fields ----
  readonly isWebGLRenderer = false;
  readonly domElement: NullCanvas;
  readonly debug = {
    checkShaderErrors: true,
    diagnostics: { keywords: false },
    onShaderError: null as unknown,
  };
  autoClear = true;
  autoClearColor = true;
  autoClearDepth = true;
  autoClearStencil = true;
  sortObjects = true;
  clippingPlanes: unknown[] = [];
  localClippingEnabled = false;
  toneMapping = 0;
  toneMappingExposure = 1;
  transmissionResolutionScale = 1;
  _outputColorSpace = "srgb";
  readonly renderLists = { dispose: (): void => undefined };
  readonly shadowMap = { enabled: false, autoUpdate: true, needsUpdate: false, type: 1 };
  readonly info = {
    autoReset: true,
    memory: { geometries: 0, textures: 0 },
    render: { frame: 0, calls: 0, triangles: 0, points: 0, lines: 0 },
    programs: null as unknown,
    reset(): void {
      this.render.calls = 0;
      this.render.triangles = 0;
      this.render.points = 0;
      this.render.lines = 0;
    },
  };
  readonly xr = {
    enabled: false,
    isPresenting: false,
    addEventListener: (): void => undefined,
    removeEventListener: (): void => undefined,
  };

  readonly #three: Three;
  readonly #projScreen: Matrix4;
  readonly #frustum: Frustum;
  readonly #point: Vector3;
  /** The `info.render.frame` each skeleton was last updated at. */
  readonly #skeletonFrames = new WeakMap<object, number>();
  #target: Target = null;
  #activeCubeFace = 0;
  #activeMipmapLevel = 0;
  readonly #clearColor: Color;
  #clearAlpha = 1;
  #width: number;
  #height: number;
  #pixelRatio = 1;
  readonly #viewport: Vector4;
  readonly #scissor: Vector4;
  #scissorTest = false;
  /** The viewport in use, in drawing-buffer pixels (`getCurrentViewport`). */
  readonly #currentViewport: Vector4;
  #opaqueSort: ListSort = null;
  #transparentSort: ListSort = null;

  constructor(three: Three, canvas: NullCanvas) {
    this.#three = three;
    this.domElement = canvas;
    this.#projScreen = new three.Matrix4();
    this.#frustum = new three.Frustum();
    this.#point = new three.Vector3();
    this.#clearColor = new three.Color(0x000000);
    this.#width = canvas.width;
    this.#height = canvas.height;
    this.#viewport = new three.Vector4(0, 0, this.#width, this.#height);
    this.#scissor = new three.Vector4(0, 0, this.#width, this.#height);
    this.#currentViewport = new three.Vector4(0, 0, this.#width, this.#height);
  }

  /** A GPU stub's refusal: the member and the kind of run. */
  #noGpu(member: string): Error {
    return usageError(`gl.${member} needs a GPU: not available in run --gpu=none (NullRenderer)`);
  }

  /** WebGL's clip-space convention, as three's (prototype getter; `CubeCamera.update` reads it). */
  get coordinateSystem(): number {
    return this.#three.WebGLCoordinateSystem;
  }

  get outputColorSpace(): string {
    return this._outputColorSpace;
  }

  set outputColorSpace(colorSpace: string) {
    this._outputColorSpace = colorSpace;
  }

  /**
   * `WebGLRenderer.render` without drawing; re-entrant (a hook may render another scene, as mirrors do).
   * Outside the drawing of the stages by the frame loop: `OX_USAGE`.
   */
  render(scene: Object3D, camera: Camera): void {
    if (!isDrawing()) throw usageError("render() outside a <Stage>'s draw: a <Stage> draws only when the frame loop draws it");
    const isScene = (scene as { readonly isScene?: boolean }).isScene === true;
    if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
    if (camera.parent === null && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
    if (isScene) callHook(scene, "onBeforeRender", this, scene, camera, this.#target);

    // The projection is done before any item hook runs, so the matrices are shared; the lists are per call,
    // so a nested render keeps the outer one's (three's render-list stack).
    const reversedDepth = (camera as { reversedDepth?: boolean }).reversedDepth === true;
    const projScreen = this.#projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const frustum = this.#frustum.setFromProjectionMatrix(projScreen, this.#three.WebGLCoordinateSystem, reversedDepth);
    const frame = this.info.render.frame;
    const lists = { opaque: [] as Item[], transmissive: [] as Item[], transparent: [] as Item[] };
    const push = (object: Drawable, geometry: BufferGeometry, material: Material, groupOrder: number, z: number, group: GeometryGroup | null): void => {
      const item: Item = {
        id: object.id, object, geometry, material, materialVariant: variantOf(object), groupOrder,
        renderOrder: object.renderOrder, z: reversedDepth ? -z : z, group,
      };
      const transmission = (material as { transmission?: number }).transmission ?? 0;
      (transmission > 0 ? lists.transmissive : material.transparent ? lists.transparent : lists.opaque).push(item);
    };
    // `WebGLObjects.update`: once per frame, a skinned mesh's skeleton (bone matrices on the CPU).
    const update = (object: Drawable): BufferGeometry => {
      const skeleton = object.isSkinnedMesh === true ? object.skeleton : undefined;
      if (skeleton !== undefined && this.#skeletonFrames.get(skeleton) !== frame) {
        skeleton.update();
        this.#skeletonFrames.set(skeleton, frame);
      }
      return object.geometry;
    };
    const project = (object: Drawable, groupOrder: number): void => {
      if (!object.visible) return;
      if (object.layers.test(camera.layers)) {
        if (object.isGroup === true) {
          groupOrder = object.renderOrder;
        } else if (object.isLOD === true) {
          if (object.autoUpdate === true) object.update?.(camera);
        } else if (object.isSprite === true) {
          if (!object.frustumCulled || object.intersectsFrustum(frustum)) {
            this.#point.setFromMatrixPosition(object.matrixWorld).applyMatrix4(projScreen);
            const geometry = update(object);
            const material = object.material as Material;
            if (material.visible) push(object, geometry, material, groupOrder, this.#point.z, null);
          }
        } else if (object.isMesh === true || object.isLine === true || object.isPoints === true) {
          if (!object.frustumCulled || object.intersectsFrustum(frustum)) {
            const geometry = update(object);
            const material = object.material;
            if (object.boundingSphere !== undefined) {
              if (object.boundingSphere === null) object.computeBoundingSphere?.();
              this.#point.copy(object.boundingSphere?.center ?? this.#point.set(0, 0, 0));
            } else {
              if (geometry.boundingSphere === null) geometry.computeBoundingSphere();
              this.#point.copy(geometry.boundingSphere?.center ?? this.#point.set(0, 0, 0));
            }
            this.#point.applyMatrix4(object.matrixWorld).applyMatrix4(projScreen);
            const z = this.#point.z;
            if (Array.isArray(material)) {
              for (const group of geometry.groups) {
                const groupMaterial = material[group.materialIndex ?? 0];
                if (groupMaterial?.visible === true) push(object, geometry, groupMaterial, groupOrder, z, group);
              }
            } else if (material.visible) {
              push(object, geometry, material, groupOrder, z, null);
            }
          }
        }
      }
      for (const child of object.children) project(child as Drawable, groupOrder);
    };
    project(scene as Drawable, 0);
    if (this.sortObjects) {
      lists.opaque.sort(this.#opaqueSort ?? painter);
      lists.transmissive.sort(this.#transparentSort ?? reversePainter);
      lists.transparent.sort(this.#transparentSort ?? reversePainter);
    }
    this.info.render.frame++;
    if (this.info.autoReset) this.info.reset();
    for (const list of [lists.opaque, lists.transmissive, lists.transparent]) {
      for (const { object, geometry, material, group } of list) {
        callHook(object, "onBeforeRender", this, scene, camera, geometry, material, group);
        object.modelViewMatrix.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld);
        object.normalMatrix.getNormalMatrix(object.modelViewMatrix);
        callHook(material, "onBeforeRender", this, scene, camera, geometry, object, group);
        callHook(object, "onAfterRender", this, scene, camera, geometry, material, group);
      }
    }
    if (isScene) callHook(scene, "onAfterRender", this, scene, camera);
  }

  // ---- state ----

  setOpaqueSort(method: ListSort): void {
    this.#opaqueSort = method;
  }

  setTransparentSort(method: ListSort): void {
    this.#transparentSort = method;
  }

  setRenderTarget(target: Target, activeCubeFace = 0, activeMipmapLevel = 0): void {
    this.#target = target;
    this.#activeCubeFace = activeCubeFace;
    this.#activeMipmapLevel = activeMipmapLevel;
    this.#updateCurrentViewport();
  }

  getRenderTarget(): Target {
    return this.#target;
  }

  getActiveCubeFace(): number {
    return this.#activeCubeFace;
  }

  getActiveMipmapLevel(): number {
    return this.#activeMipmapLevel;
  }

  getClearColor(target: Color): Color {
    return target.copy(this.#clearColor);
  }

  setClearColor(color: ColorRepresentation, alpha = 1): void {
    this.#clearColor.set(color);
    this.#clearAlpha = alpha;
  }

  getClearAlpha(): number {
    return this.#clearAlpha;
  }

  setClearAlpha(alpha: number): void {
    this.#clearAlpha = alpha;
  }

  getPixelRatio(): number {
    return this.#pixelRatio;
  }

  /** As three's: keeps the size, so the drawing buffer and the viewport follow the ratio. */
  setPixelRatio(ratio: number | undefined): void {
    if (ratio === undefined) return;
    this.#pixelRatio = ratio;
    this.setSize(this.#width, this.#height, false);
  }

  getSize(target: Vector2): Vector2 {
    return target.set(this.#width, this.#height);
  }

  /** Sets the size, sizes the stand-in canvas to the drawing buffer, and the viewport to `(0, 0, width, height)`. */
  setSize(width: number, height: number, updateStyle = true): void {
    this.#width = width;
    this.#height = height;
    this.domElement.width = Math.floor(width * this.#pixelRatio);
    this.domElement.height = Math.floor(height * this.#pixelRatio);
    if (updateStyle) {
      this.domElement.style.width = `${String(width)}px`;
      this.domElement.style.height = `${String(height)}px`;
    }
    this.setViewport(0, 0, width, height);
  }

  /** `size · pixelRatio`, floored, as three's. */
  getDrawingBufferSize(target: Vector2): Vector2 {
    return target.set(this.#width * this.#pixelRatio, this.#height * this.#pixelRatio).floor();
  }

  setDrawingBufferSize(width: number, height: number, pixelRatio: number): void {
    this.#width = width;
    this.#height = height;
    this.#pixelRatio = pixelRatio;
    this.domElement.width = Math.floor(width * pixelRatio);
    this.domElement.height = Math.floor(height * pixelRatio);
    this.setViewport(0, 0, width, height);
  }

  getCurrentViewport(target: Vector4): Vector4 {
    return target.copy(this.#currentViewport);
  }

  getViewport(target: Vector4): Vector4 {
    return target.copy(this.#viewport);
  }

  setViewport(x: number | Vector4, y = 0, width = 0, height = 0): void {
    if (typeof x === "number") this.#viewport.set(x, y, width, height);
    else this.#viewport.copy(x);
    this.#currentViewport.copy(this.#viewport).multiplyScalar(this.#pixelRatio).round();
  }

  getScissor(target: Vector4): Vector4 {
    return target.copy(this.#scissor);
  }

  setScissor(x: number | Vector4, y = 0, width = 0, height = 0): void {
    if (typeof x === "number") this.#scissor.set(x, y, width, height);
    else this.#scissor.copy(x);
  }

  getScissorTest(): boolean {
    return this.#scissorTest;
  }

  setScissorTest(enabled: boolean): void {
    this.#scissorTest = enabled;
  }

  /**
   * A bound target's own viewport, else the renderer's in drawing-buffer pixels, floored as three's
   * `setRenderTarget` computes it (`setViewport` rounds), so the value equals the GPU path's for the same scene.
   */
  #updateCurrentViewport(): void {
    const own = this.#target?.viewport;
    if (own !== undefined) this.#currentViewport.copy(own);
    else this.#currentViewport.copy(this.#viewport).multiplyScalar(this.#pixelRatio).floor();
  }

  // ---- no-ops: no observable effect without a GPU ----

  clear(): void {
    // no buffers
  }

  clearColor(): void {
    // no buffers
  }

  clearDepth(): void {
    // no buffers
  }

  clearStencil(): void {
    // no buffers
  }

  // (Fields, so the signatures keep three's parameters the bodies do not read.)
  /** No shaders to compile: an empty set of materials compiled. */
  readonly compile: (scene: Object3D, camera: Camera, targetScene?: Object3D | null) => Set<Material> = () => new Set();

  /** Resolves with `scene`, as three's does once its materials are ready. */
  readonly compileAsync: (scene: Object3D, camera: Camera, targetScene?: Object3D | null) => Promise<Object3D> =
    (scene) => Promise.resolve(scene);

  /** No texture upload. */
  readonly initTexture: (texture: unknown) => void = () => undefined;

  /** No framebuffer. */
  readonly initRenderTarget: (target: unknown) => void = () => undefined;

  /** Post-processing changes pixels only, and there are none. */
  readonly setEffects: (effects: unknown) => void = () => undefined;

  /** Hands the handler this renderer, as three's does; node materials compile to shaders only, so it is not kept. */
  readonly setNodesHandler: (nodesHandler: { setRenderer(renderer: NullRenderer): void }) => void = (nodesHandler) => {
    nodesHandler.setRenderer(this);
  };

  /**
   * State: unbinds the render target and resets the cube face and mip level to 0; the current viewport is left as it
   * is, and there is no GL state.
   */
  resetState(): void {
    this.#target = null;
    this.#activeCubeFace = 0;
    this.#activeMipmapLevel = 0;
  }

  dispose(): void {
    // the singleton outlives a stage
  }

  forceContextLoss(): void {
    // the singleton outlives a stage
  }

  forceContextRestore(): void {
    // no context
  }

  // ---- GPU stubs: OX_USAGE naming the member and `run --gpu=none` ----

  get capabilities(): never {
    throw this.#noGpu("capabilities");
  }

  get extensions(): never {
    throw this.#noGpu("extensions");
  }

  get properties(): never {
    throw this.#noGpu("properties");
  }

  get state(): never {
    throw this.#noGpu("state");
  }

  getContext(): never {
    throw this.#noGpu("getContext()");
  }

  getContextAttributes(): never {
    throw this.#noGpu("getContextAttributes()");
  }

  renderBufferDirect(): never {
    throw this.#noGpu("renderBufferDirect()");
  }

  setAnimationLoop(): never {
    throw this.#noGpu("setAnimationLoop() (the frame loop drives the stage)");
  }

  setRenderTargetTextures(): never {
    throw this.#noGpu("setRenderTargetTextures()");
  }

  setRenderTargetFramebuffer(): never {
    throw this.#noGpu("setRenderTargetFramebuffer()");
  }

  readRenderTargetPixels(): never {
    throw this.#noGpu("readRenderTargetPixels()");
  }

  readRenderTargetPixelsAsync(): never {
    throw this.#noGpu("readRenderTargetPixelsAsync()");
  }

  copyFramebufferToTexture(): never {
    throw this.#noGpu("copyFramebufferToTexture()");
  }

  copyTextureToTexture(): never {
    throw this.#noGpu("copyTextureToTexture()");
  }
}
