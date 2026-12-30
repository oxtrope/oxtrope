// Engine test scene for `writeOutput` and `run --out-dir` and for `GLTFExporter` through the shims (`instanceof`,
// `document.createElement("canvas")`, `Image`). The test reads the out-dir, the streams and the exit code. Images come
// from `asset://tex/` (the test points it at crates/oxtrope-assets/testdata) and the files of an earlier run from
// `asset://out/`.
import { use, useLayoutEffect } from "react";
import {
  BoxGeometry, CanvasTexture, Mesh, MeshBasicMaterial, Scene, TextureLoader, type Material, type Texture,
} from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { emit, register, useFrame, writeOutput } from "#engine";

/** The Canvas 2D calls this scene makes (the scene has no DOM types). */
interface Ctx {
  fillStyle: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(image: object, x: number, y: number): void;
  getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
}
interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: "2d"): Ctx;
  toBlob(cb: (b: Blob | null) => void, type?: string, quality?: number): void;
}
const newCanvas = (width: number, height: number): CanvasLike => {
  const canvas = (globalThis as unknown as { document: { createElement(tag: "canvas"): CanvasLike } }).document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
};

/** A promise per key, made once (Suspense `use`). */
const once = (() => {
  const cache = new Map<string, Promise<unknown>>();
  return <T,>(key: string, make: () => Promise<T>): Promise<T> => {
    let p = cache.get(key);
    if (p === undefined) {
      p = make();
      cache.set(key, p);
    }
    return p as Promise<T>;
  };
})();

const useOnFrame = (effect: (frame: number) => void): void => {
  const frame = useFrame();
  useLayoutEffect(() => {
    effect(frame);
  }, [frame]);
};

/** 4×4, four 2×2 quadrants: red, green (top), blue, yellow (bottom). */
function paint(): CanvasLike {
  const canvas = newCanvas(4, 4);
  const ctx = canvas.getContext("2d");
  for (const [x, y, colour] of [[0, 0, "#ff0000"], [2, 0, "#00ff00"], [0, 2, "#0000ff"], [2, 2, "#ffff00"]] as const) {
    ctx.fillStyle = colour;
    ctx.fillRect(x, y, 2, 2);
  }
  return canvas;
}

/**
 * A three scene whose materials map a painted canvas and a decoded image, exported with `GLTFExporter`
 * (`binary: true`) to `<dir>/scene.glb`; the canvas as a JPEG (`toBlob`) to `<dir>/photo.jpg`; a JSON string to
 * `<dir>/meta.json`. All under `<Ready>`: export work waits under Suspense.
 */
const Export = ({ dir }: { dir: string }) => {
  use(once("export", async () => {
    const photo = await new TextureLoader().loadAsync("asset://tex/rgba.png");
    const canvas = paint();
    const scene = new Scene();
    const box = new BoxGeometry(1, 1, 1);
    const painted = new Mesh(box, new MeshBasicMaterial({ map: new CanvasTexture(canvas as never) }));
    painted.name = "painted";
    const decoded = new Mesh(box, new MeshBasicMaterial({ map: photo }));
    decoded.name = "decoded";
    scene.add(painted, decoded);
    const glb = (await new GLTFExporter().parseAsync(scene, { binary: true })) as ArrayBuffer;
    await writeOutput(`${dir}/scene.glb`, glb);
    const jpeg = await new Promise<Blob | null>((resolve) => { canvas.toBlob(resolve, "image/jpeg", 0.95); });
    if (jpeg === null) throw new Error("no JPEG");
    await writeOutput(`${dir}/photo.jpg`, jpeg);
    await writeOutput(`${dir}/meta.json`, JSON.stringify({ meshes: scene.children.map((m) => m.name) }));
  }));
  return null;
};

/**
 * A painted canvas's mesh, then 30 more meshes, exported with `GLTFExporter` to `order.glb`: the canvas's image
 * gets its buffer view when its `toBlob` callback runs, which in Chrome is after every mesh's (a task, HTML).
 */
const ExportOrder = () => {
  use(once("order", async () => {
    const scene = new Scene();
    scene.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial({ map: new CanvasTexture(paint() as never) })));
    for (let i = 0; i < 30; i++) scene.add(new Mesh(new BoxGeometry(2 + i, 1, 1), new MeshBasicMaterial()));
    await writeOutput("order.glb", (await new GLTFExporter().parseAsync(scene, { binary: true })) as ArrayBuffer);
  }));
  return null;
};

/**
 * `writes`: `[path, text]` pairs written at frame 0. `wait: false` starts them in an effect without awaiting:
 * the run still waits for them (a write is a runtime promise). `swallow`: the scene catches the rejection.
 */
const Write = ({ writes, wait, swallow }: { writes: [string, string][]; wait: boolean; swallow: boolean }) => {
  const all = (): Promise<unknown> => {
    const p = Promise.all(writes.map(([path, text]) => writeOutput(path, text)));
    return swallow ? p.catch(() => undefined) : p;
  };
  if (wait) use(once("write", all));
  useOnFrame((frame) => {
    if (!wait && frame === 0) void all();
  });
  return null;
};

/** RGBA8 pixels of an image through a canvas (`drawImage` takes a `BareImage`). */
function pixels(image: { width: number; height: number }): number[] {
  const ctx = newCanvas(image.width, image.height).getContext("2d");
  ctx.drawImage(image, 0, 0);
  return [...ctx.getImageData(0, 0, image.width, image.height).data];
}

const describe = (texture: Texture | null): Record<string, unknown> => {
  const image = texture?.image as { width: number; height: number } | undefined;
  if (image === undefined) return { image: null };
  return { width: image.width, height: image.height, flipY: texture?.flipY, pixels: pixels(image) };
};

/**
 * Reads an earlier run's files back through the engine: the `.glb` with `GLTFLoader` (its embedded images through
 * `blob:` and the decoder) and the JPEG with `TextureLoader`.
 */
const Reimport = ({ dir }: { dir: string }) => {
  const gltf = use(once("glb", () => new GLTFLoader().loadAsync(`asset://out/${dir}/scene.glb`)));
  const jpeg = use(once("jpg", () => new TextureLoader().loadAsync(`asset://out/${dir}/photo.jpg`)));
  useOnFrame(() => {
    const maps: Record<string, unknown> = {};
    gltf.scene.traverse((o) => {
      if (o instanceof Mesh) maps[o.name] = describe((o.material as Material & { map: Texture | null }).map);
    });
    emit("REIMPORT", { maps, jpeg: describe(jpeg) });
  });
  return null;
};

const base = { width: 16, height: 16, fps: 30, durationInFrames: 1 };
register([
  { id: "Export", component: Export, ...base, defaultProps: { dir: "model" } },
  { id: "Write", component: Write, ...base, defaultProps: { writes: [["a.txt", "a"]], wait: true, swallow: false } },
  { id: "Reimport", component: Reimport, ...base, defaultProps: { dir: "model" } },
  { id: "ExportOrder", component: ExportOrder, ...base },
]);
