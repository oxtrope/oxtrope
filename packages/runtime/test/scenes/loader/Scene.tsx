// A scene component (JSX `react-jsx`) through `#engine`.
import { useFrame } from "#engine";
import { double } from "@scene/math";

interface Shape {
  readonly label: string;
}

export const Scene = (props: Shape) => {
  const frame = useFrame();
  return <scene label={props.label} frame={double(frame)} />;
};

/** Throws on a known line, for the inline source map test. */
export function fail(): never {
  throw new Error("scene failure");
}
