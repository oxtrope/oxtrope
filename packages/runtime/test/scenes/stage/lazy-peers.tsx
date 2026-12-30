// Engine test scene: the runtime peers loaded by the scene itself while a `<Stage>` loads them too. R3F's build
// is CommonJS and `require`s three, also while an `import()` of three runs. Keep this file free of static three and R3F
// imports.
import { Suspense, lazy, type FunctionComponent } from "react";
import { Stage, register } from "#engine";

const Red = () => (
  <Stage width={32} height={32}>
    <mesh>
      <planeGeometry args={[100, 100]} />
      <meshBasicMaterial color="red" />
    </mesh>
  </Stage>
);

/** `<Stage>` next to a component that `load` gives, each under its own Suspense: both load in one pass. */
const nextTo = (load: () => Promise<{ default: FunctionComponent }>): FunctionComponent => {
  const Other = lazy(load);
  return function Both() {
    return (
      <>
        <Suspense><Other /></Suspense>
        <Suspense><Red /></Suspense>
      </>
    );
  };
};

const Nothing = (): null => null;

/** The test's CommonJS package, which `require`s three and R3F. */
const COMMONJS: string = "commonjs-lib";

const scenes: Record<string, FunctionComponent> = {
  // A module that imports R3F.
  LazyFiber: nextTo(() => import("./fiber-lib.ts")),
  // The scene's own parallel import of both.
  ParallelPeers: nextTo(async () => {
    await Promise.all([import("@react-three/fiber"), import("three")]);
    return { default: Nothing };
  }),
  // A CommonJS package on top of both gets the one three and the one R3F, three/webgpu loading next to it.
  CommonJsLib: nextTo(async () => {
    const [, lib, fiber, three] = await Promise.all([
      import("three/webgpu"), import(COMMONJS) as Promise<{ default: { fiber: { useThree: unknown }; three: { Mesh: unknown } } }>,
      import("@react-three/fiber"), import("three"),
    ]);
    if (lib.default.fiber.useThree !== fiber.useThree || lib.default.three.Mesh !== three.Mesh) throw new Error("two copies of a peer");
    return { default: Nothing };
  }),
};

register(Object.entries(scenes).map(([id, component]) => ({ id, component, width: 32, height: 32, fps: 30, durationInFrames: 1 })));
