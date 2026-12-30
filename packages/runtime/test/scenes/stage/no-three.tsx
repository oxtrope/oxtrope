// Engine test scene: a `<Stage>` in a scene that imports neither `three` nor `three/webgpu` (one `three` per
// process): the stage host loads both peers itself, at the first `<Stage>`. Keep this file free of three imports.
import { Stage, register } from "#engine";

const Red = () => (
  <Stage width={32} height={32}>
    <mesh>
      <planeGeometry args={[100, 100]} />
      <meshBasicMaterial color="red" />
    </mesh>
  </Stage>
);

register([{ id: "NoThree", component: Red, width: 32, height: 32, fps: 30, durationInFrames: 2 }]);
