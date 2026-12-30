// `StageNode.canvases` of the R3F `<Stage>` (../src/stage-canvases.ts): the canvases three's next render uploads, and
// nothing in the scene changed by asking.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as three from "three";
import { stageCanvases } from "../src/stage-canvases.ts";

/** A canvas by its one mark. */
const canvas = (name: string): object => ({ name, width: 4, height: 4, getContext: () => null });
const texture = (name: string): three.Texture => new three.Texture(canvas(name) as never);
const names = (found: Set<object>): string[] => [...found].map((c) => (c as { name: string }).name).sort();
const at = (name: string, x: number, parent: three.Object3D): three.Mesh => {
  const mesh = new three.Mesh(new three.PlaneGeometry(1, 1), new three.MeshBasicMaterial({ map: texture(name) }));
  mesh.position.x = x;
  parent.add(mesh);
  return mesh;
};

void test("visible objects in the camera's view, by their world matrices; every map, uniform, background; not images", () => {
  const scene = new three.Scene();
  scene.background = texture("background");
  const moved = new three.Group();
  moved.position.x = 100;
  moved.rotation.y = Math.PI;
  scene.add(moved);
  at("centre", 0, scene);
  at("far", 50, scene);
  at("moved into view", 100, moved);
  at("moved out of view", 0, moved);
  at("hidden", 0, scene).visible = false;
  at("never culled", 50, scene).frustumCulled = false;
  const several = at("first", 0, scene);
  several.material = [
    new three.MeshStandardMaterial({ map: texture("array map"), normalMap: texture("normal") }),
    new three.ShaderMaterial({ uniforms: { tex: { value: texture("uniform") }, k: { value: 1 } } }),
  ] as never;
  const plain = at("replaced", 0, scene);
  plain.material = new three.MeshBasicMaterial({ map: new three.Texture({ width: 4, height: 4 } as never) });
  const shared = at("shared", 50, scene);
  const inside = at("x", 0, scene);
  inside.material = shared.material;
  const camera = new three.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.z = 5;

  assert.deepEqual(names(stageCanvases(three, scene, camera)),
    ["array map", "background", "centre", "moved into view", "never culled", "normal", "shared", "uniform"]);
  // The camera's own place counts.
  camera.position.x = 50;
  assert.ok(names(stageCanvases(three, scene, camera)).includes("far"));
});

void test("asking changes nothing: matrices, their flags and bounding spheres stay as they were", () => {
  const scene = new three.Scene();
  const group = new three.Group();
  group.position.set(1, 2, 3);
  scene.add(group);
  const mesh = at("m", 0.5, group);
  const camera = new three.PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.set(1, 2, 9);
  const state = (): unknown => [scene, group, mesh, camera].map((o) => [o.matrix.toArray(), o.matrixWorld.toArray(), o.matrixWorldNeedsUpdate]);
  const before = state();
  assert.deepEqual(names(stageCanvases(three, scene, camera)), ["m"]);
  assert.deepEqual(state(), before);
  assert.equal(mesh.geometry.boundingSphere, null);
});
