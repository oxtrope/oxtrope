// The host element of the test scene.
declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      scene: { label: string; frame: number };
    }
  }
}
export {};
