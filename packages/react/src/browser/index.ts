// `@oxtrope/react/browser`: the react-dom mount of `@oxtrope/2d`'s DOM backend, `DomBackend`, with the primitives'
// bindings that draw inside it. For a react-dom page, such as a Remotion composition; it loads no Node module.
export {
  DomBackend, Group, Mask, Rect, Sprite, Stage, Svg, Text, Video,
  type CutImage, type DomBackendProps, type DomStageProps, type DomVideoProps,
} from "./dom.ts";
