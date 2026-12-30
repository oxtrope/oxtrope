// A module of lazy-peers.tsx that imports R3F and not three.
import { useThree } from "@react-three/fiber";

export const hook: unknown = useThree;

export default function Nothing(): null {
  return null;
}
