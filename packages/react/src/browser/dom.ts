// The react-dom mount of the DOM 2D backend (`@oxtrope/react/browser`), for a react-dom page such as a Remotion
// composition. React adds no drawing of its own here: under `DomBackend` a nested host root (../reconciler.ts, a secondary
// renderer inside react-dom) commits the React children as host nodes, `hostToModel` (../host.ts) turns them into the
// React-free model, and a layout effect draws it with `@oxtrope/2d`'s `mountDom`, which checks and refuses as the
// native backend does. The host supplies the frame size, the browser measure, the video component (in Remotion
// `<Freeze frame>` + `<OffthreadVideo muted>`) and the stage slot (in Remotion a `ThreeCanvas` with the grade as
// CSS), so this package imports no host library.
//
// - Contexts: the scene's contexts above `DomBackend` are bridged into the nested root (its-fine), so the scene's
//   components see them as in one tree.
// - Every commit of the nested root is drawn: the frame's render, and a commit inside it (a Suspense reveal, a
//   component's own state) through an update of the outer tree, so its refusal reaches the host's error boundary and
//   its readiness holds the outer tree before that commit paints; until then the previous complete frame stays.
// - Readiness reaches the outer tree: a suspension no Suspense of the scene catches, and `mountDom`'s readiness
//   promises (images read, sniffed, decoded, cut), suspend `DomBackend` itself, so the host's Suspense (in Remotion,
//   one whose fallback holds the frame with `delayRender`) waits until the frame is complete.
// - Slots: the `Video` and `Stage` layers `mountDom` writes are filled by portals of the host's components, rendered in
//   react-dom's tree under the contexts at the primitive's place in the scene; each portal renders into an element of
//   its own (`display: contents`) that moves into the layer of each frame (`mountDom` gives a kept layer empty too), so
//   its content keeps its state.
import {
  Fragment, Suspense, createContext, createElement as h, use, useContext, useEffect, useLayoutEffect, useReducer, useRef,
  useState, type ComponentType, type ReactNode,
} from "react";
import { FiberProvider, useContextBridge } from "its-fine";
import {
  PrimitiveError, mountDom,
  type CutImage, type DomContainer, type DomSlotElement, type DomVideoProps, type FontMetrics, type Measure, type MeasureRuns, type MountDomOptions,
  type Node2D,
  type RectProps, type SpriteProps, type StageNode, type TextProps, type VideoNode, type VideoProps,
} from "@oxtrope/2d";
import { hostToModel, type HostNode } from "../host.ts";
import { HOST, type GroupProps, type MaskProps, type SvgProps } from "../primitives.ts";
import { createHostRoot, portal, type HostRoot } from "../reconciler.ts";

export type { CutImage, DomVideoProps } from "@oxtrope/2d";

/** A usage error of the mount (`OX_USAGE`), as `@oxtrope/2d`'s backend raises its own. */
const usageError = (message: string): PrimitiveError => new PrimitiveError("OX_USAGE", message);
/** A size of the frame as the 2D backends check one: a finite number. */
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const show = (v: unknown): string => (typeof v === "number" || v === undefined ? String(v) : JSON.stringify(v));

/**
 * What the host's stage slot draws: the `<Stage>`'s props as given — `width` × `height` px of its box, the 3D children
 * and the stage state (`dpr`, `camera`, `shadows`, `toneMapping`, `grade`). It fills its layer; its elements (the 3D
 * canvas, the host's own wrappers) are not primitives and are not checked.
 */
export interface DomStageProps {
  readonly width: number;
  readonly height: number;
  readonly children?: ReactNode;
  readonly [prop: string]: unknown;
}

export interface DomBackendProps {
  /** The frame in px: the root box of the primitives. */
  readonly width: number;
  readonly height: number;
  /** `measureText(text, cssFont, letterSpacing)` for `Text`: the width as drawn; default the browser canvas. */
  readonly measureText?: Measure;
  /** For `Text` with styled runs in several fonts: `mountDom`'s `measureRuns`/`fontMetrics`. */
  readonly measureRuns?: MeasureRuns;
  readonly fontMetrics?: (cssFont: string) => FontMetrics;
  /** Draws `Video`; without it a `Video` is code 2. It fills its parent element and plays no audio. */
  readonly video?: ComponentType<DomVideoProps>;
  /** Draws `Stage`, as `video` draws `Video`; without it a `Stage` is code 2. */
  readonly stage?: ComponentType<DomStageProps>;
  /**
   * The output has alpha: the root paints nothing under the frame. Default `false`: the root paints opaque black
   * (0,0,0,1), as the native compositor does.
   */
  readonly transparent?: boolean;
  /**
   * Loads and decodes the image at `href` (an address, after `readImage` and the sniff, or a canvas's data URL) and
   * gives its natural size; the frame waits for it, for `src` and `mask`, so it is not taken before the image paints.
   * The same promise for one `href`. Default: a file is decoded from the bytes `readImage` read (a `Blob` object URL
   * through the browser `Image` with `decode()`, drawn from that URL: one request per file), a canvas's data URL
   * through `Image`.
   */
  readonly loadImage?: (href: string) => Promise<SourceSizeOf>;
  /**
   * Reads the bytes of the image file at `href` (a `Sprite` `src`/`mask` address, an SVG `<image>`/`<feImage>` href),
   * which the backend sniffs before drawing. PNG, JPEG, WebP and SVG are supported. HEIC and AVIF give code 2 naming
   * the format, other unsupported formats code 1, as natively. An SVG `data:` URL href gets its payload from the Fetch
   * data: URL processor instead. The backend keeps only the sniff and the decoded image per `href`, never the bytes.
   * Default the browser `fetch`. A host outside a browser (Node unit tests) that passes a `loadImage` must pass a
   * `readImage` too: every file is sniffed, a host `loadImage` included.
   */
  readonly readImage?: (href: string) => Promise<Uint8Array>;
  /**
   * Cuts the rectangle `x`, `y`, `w` × `h` (whole source px, inside the image) out of the loaded image at `href` (as
   * `loadImage` gives it) into an image of its own and gives that image's href, ready to paint. A `Sprite` `uv` cutout
   * draws from it, never from the whole source under a clip, so no sampling reaches past the cutout (an anti-aliased
   * clip edge at a fractional device px, or smoothing, would show the next atlas cell). Called once per source image
   * and rectangle: every `Sprite` and frame drawing that rectangle shares the cut, so pass the same function on every
   * render (the cuts are kept per function, as the images are per `loadImage`). `wrap` (the 6th argument, `true` for a
   * smoothed `repeat`): the image must be `w + 2` × `h + 2`, the rectangle with one more px on each side wrapped within
   * it (the column left of it is its last column, the row below it its first row, and so on), so the smoothing at the
   * repeat's tile edge blends the rectangle's last px into its first, as natively, where a tile drawn from the
   * rectangle alone would clamp at the edge. Without `wrap` it is `w` × `h`. The backend loads each cut (`loadImage`)
   * and refuses another size with code 2, so a cutter that ignores `wrap` fails instead of being stretched. Default:
   * the browser canvas from the already decoded source (a file's image, the canvas itself), a PNG `Blob` object URL
   * decoded through `Image`; a host outside a browser (Node unit tests) passes its own.
   */
  readonly cutImage?: CutImage;
  /**
   * Whether `src` is an address the host's `staticFile` built (in Remotion, its own `staticFile`); a
   * `Sprite`/`Video` source that is neither such an address nor a canvas is code 1, as natively. Default: a
   * root-relative path (`/…`, not `//…`), as Remotion's `staticFile` returns.
   */
  readonly isStaticFile?: (src: string) => boolean;
  readonly children?: ReactNode;
}

type SourceSizeOf = Awaited<ReturnType<NonNullable<MountDomOptions["loadImage"]>>>;

/** A context bridge (its-fine): the contexts at one place of a tree, for a subtree rendered elsewhere. */
type Bridge = ComponentType<{ readonly children?: ReactNode }>;

/** One `Video` or `Stage` of the scene (stable across its renders): its contexts and, for a stage, its latest props. */
interface SlotHandle {
  readonly bridge: Bridge;
  props: DomStageProps | null;
}

/** A filled slot of the frame drawn last: the portal's content and the element it renders into. */
interface Slot {
  readonly key: string;
  readonly el: object;
  readonly content: ReactNode;
}

const HTML_NS = "http://www.w3.org/1999/xhtml";
/** The host types of the DOM bindings of `Video` and `Stage`, and their prop holding the `SlotHandle`. */
const DOM_VIDEO = "oxtrope-dom-video";
const DOM_STAGE = "oxtrope-dom-stage";
const SLOT = "oxtrope-slot";

const videoHandles = new WeakMap<VideoNode, SlotHandle>();
const stageHandles = new WeakMap<StageNode, SlotHandle>();
const slotKeys = new WeakMap<SlotHandle, string>();
let nextSlot = 0;
const keyOf = (handle: SlotHandle): string => {
  let key = slotKeys.get(handle);
  if (key === undefined) {
    key = `ox-slot-${String(nextSlot++)}`;
    slotKeys.set(handle, key);
  }
  return key;
};

/** The model node of a DOM `Video` or `Stage` host element; `undefined` = another type. */
function foreign(node: HostNode): Node2D | undefined {
  if (node.type !== DOM_VIDEO && node.type !== DOM_STAGE) return undefined;
  const { [SLOT]: slot, ...props } = node.props;
  const handle = slot as SlotHandle;
  if (node.type === DOM_VIDEO) {
    const video = { ...props, kind: "Video" } as unknown as VideoNode;
    videoHandles.set(video, handle);
    return video;
  }
  const stage: StageNode = {
    ...props, kind: "Stage", key: keyOf(handle), width: props.width as number, height: props.height as number,
    // The host's stage slot draws it, not the loop.
    draw: () => undefined,
    dirty: () => true,
  };
  stageHandles.set(stage, handle);
  return stage;
}

/** No contexts to bridge. */
const NoBridge: Bridge = ({ children }) => children;

/** The state of one `DomBackend` across its frames: its nested root, the frame's container and slots. */
class Mounted {
  readonly root: HostRoot;
  props: DomBackendProps | null = null;
  container: DomContainer | null = null;
  /** Inside the layout effect that renders the nested root: its commits are drawn when it returns. */
  inEffect = false;
  /** An exception the nested root's render left uncaught, inside the layout effect. */
  error: { readonly error: unknown } | null = null;
  /** The nested root shows the fallback of its own Suspense: the outer tree waits for this. */
  held: PromiseWithResolvers<undefined> | null = null;
  /** Asks the outer tree to draw a commit of the nested root (`Redraw`). */
  requestDraw: (() => void) | null = null;
  unmounted = false;
  setWait: (wait: Promise<unknown>) => void = () => undefined;
  setFailure: (failure: { readonly error: unknown }) => void = () => undefined;
  updateSlots: (() => void) | null = null;
  slots: readonly Slot[] = [];
  /** Each slot's own element, which the portal renders into. */
  readonly slotElements = new WeakMap<SlotHandle, DomSlotElement>();
  /**
   * The handles of `Video`s that are not this entry's binding (`@oxtrope/2d`'s own `Video` host element), by their
   * order in the frame: filled under the contexts at `DomBackend`.
   */
  readonly plainVideos: SlotHandle[] = [];

  constructor() {
    this.root = createHostRoot({
      primary: false,
      onError: (error) => {
        if (this.inEffect) this.error ??= { error };
        else this.setFailure({ error });
      },
      onCommit: () => { this.committed(); },
    });
  }

  /** The frame: renders the scene into the nested root and draws its model (`draw`). */
  frame(container: DomContainer | null, props: DomBackendProps, tree: ReactNode): void {
    this.container = container;
    this.props = props;
    this.inEffect = true;
    try {
      this.root.render(tree);
    } finally {
      this.inEffect = false;
    }
    const failed = this.error;
    this.error = null;
    if (failed !== null) throw failed.error;
    if (this.held === null) this.draw();
  }

  /**
   * A commit of the nested root outside the frame's render: drawn through the outer tree (`Redraw`'s update and layout
   * effect, without rendering the nested root again), so its readiness suspends `DomBackend` in that same outer commit,
   * before it paints; until then the previous complete frame stays.
   */
  committed(): void {
    if (this.inEffect || this.unmounted) return;
    this.requestDraw?.();
  }

  /** `Redraw`'s layout effect after a commit of the nested root outside the frame's render. */
  redraw(): void {
    if (this.unmounted || this.held !== null) return;
    this.draw();
  }

  hold(): void {
    if (this.held !== null) return;
    this.held = Promise.withResolvers<undefined>();
    this.setWait(this.held.promise);
  }

  release(): void {
    this.held?.resolve(undefined);
    this.held = null;
  }

  /** Draws the nested root's model into the container; the frame's readiness promises make the outer tree wait. */
  draw(): void {
    const { container, props } = this;
    if (container === null || props === null) return;
    const doc = container.ownerDocument;
    if (doc === null) throw usageError("<DomBackend>: its element has no ownerDocument");
    const slots: Slot[] = [];
    const fill = (slot: DomSlotElement, handle: SlotHandle | undefined, content: (bridge: Bridge) => ReactNode): void => {
      if (handle === undefined) return;
      let el = this.slotElements.get(handle);
      if (el === undefined) {
        el = doc.createElementNS(HTML_NS, "div");
        el.setAttribute("style", "display: contents");
        this.slotElements.set(handle, el);
      }
      // `mountDom` gives the layer empty (a kept layer too): the element moves into it, its content stays mounted.
      slot.appendChild(el as never);
      slots.push({ key: keyOf(handle), el, content: content(handle.bridge) });
    };
    const { video: VideoSlot, stage: StageSlot } = props;
    let plain = 0;
    const videoHandle = (node: VideoNode): SlotHandle => {
      const own = videoHandles.get(node);
      if (own !== undefined) return own;
      this.plainVideos[plain] ??= { bridge: NoBridge, props: null };
      return this.plainVideos[plain++] as SlotHandle;
    };
    const options: MountDomOptions = {
      width: props.width, height: props.height,
      ...(props.measureText === undefined ? {} : { measureText: props.measureText }),
      ...(props.measureRuns === undefined ? {} : { measureRuns: props.measureRuns }),
      ...(props.fontMetrics === undefined ? {} : { fontMetrics: props.fontMetrics }),
      ...(props.transparent === undefined ? {} : { transparent: props.transparent }),
      ...(props.loadImage === undefined ? {} : { loadImage: props.loadImage }),
      ...(props.readImage === undefined ? {} : { readImage: props.readImage }),
      ...(props.cutImage === undefined ? {} : { cutImage: props.cutImage }),
      ...(props.isStaticFile === undefined ? {} : { isStaticFile: props.isStaticFile }),
      // Without the host's component a `Video` or `Stage` is refused in `mountDom`'s walk, with its element path,
      // before anything is written.
      ...(VideoSlot === undefined ? {} : {
        video: (slot: DomSlotElement, video: DomVideoProps, node: VideoNode) => {
          fill(slot, videoHandle(node), (B) => h(B, null, h(VideoSlot, video)));
        },
      }),
      ...(StageSlot === undefined ? {} : {
        stage: (slot: DomSlotElement, node: StageNode) => {
          const handle = stageHandles.get(node);
          const stageProps = handle?.props;
          if (stageProps === null || stageProps === undefined) return;
          fill(slot, handle, (B) => h(B, null, h(StageSlot, stageProps)));
        },
      }),
    };
    const { pending } = mountDom(hostToModel(this.root.nodes, { foreign }).nodes, container, options);
    if (slots.length > 0 || this.slots.length > 0) {
      this.slots = slots;
      this.updateSlots?.();
    }
    if (pending.length > 0) this.setWait(Promise.all(pending));
  }

  unmount(): void {
    this.unmounted = true;
    this.release();
    this.root.unmount();
  }
}

/** Inside a `DomBackend`'s nested root: the primitives' bindings draw only there. */
const Inside = createContext<Mounted | null>(null);

function useInside(who: string): void {
  if (useContext(Inside) === null) throw usageError(`${who} outside <DomBackend>: the DOM backend draws primitives only inside its root`);
}

/** The fallback of the nested root's own Suspense: a suspension the scene does not catch holds the outer tree. */
function Held({ mounted }: { readonly mounted: Mounted }): ReactNode {
  useLayoutEffect(() => {
    mounted.hold();
  }, [mounted]);
  return null;
}

/** Beside the scene in that Suspense: shown again, the outer tree goes on. */
function Shown({ mounted }: { readonly mounted: Mounted }): ReactNode {
  useLayoutEffect(() => {
    mounted.release();
  }, [mounted]);
  return null;
}

/**
 * Draws a commit of the nested root made outside the frame's render (a Suspense reveal, a component's own state): an
 * update of the outer tree, so the draw's errors reach the host's error boundary and its readiness promises suspend
 * `DomBackend` in the same outer commit.
 */
function Redraw({ mounted }: { readonly mounted: Mounted }): ReactNode {
  const [requests, request] = useReducer((n: number) => n + 1, 0);
  const drawn = useRef(requests);
  useLayoutEffect(() => {
    mounted.requestDraw = request;
    return () => {
      mounted.requestDraw = null;
    };
  }, [mounted]);
  useLayoutEffect(() => {
    if (drawn.current === requests) return;
    drawn.current = requests;
    mounted.redraw();
  }, [mounted, requests]);
  return null;
}

/** The portals of the frame's `Video` and `Stage` slots. */
function Slots({ mounted }: { readonly mounted: Mounted }): ReactNode {
  const [, update] = useReducer((n: number) => n + 1, 0);
  useLayoutEffect(() => {
    mounted.updateSlots = update;
    return () => {
      mounted.updateSlots = null;
    };
  }, [mounted]);
  return mounted.slots.map((s) => portal(s.content, s.el, s.key));
}

function Mount(props: DomBackendProps): ReactNode {
  const { width, height } = props;
  if (!(finite(width) && finite(height) && width > 0 && height > 0))
    throw usageError(`<DomBackend> frame ${show(width)}×${show(height)}`);
  const OuterContexts = useContextBridge();
  const [mounted] = useState(() => new Mounted());
  const [failure, setFailure] = useState<{ readonly error: unknown } | null>(null);
  const [wait, setWait] = useState<Promise<unknown> | null>(null);
  mounted.setFailure = setFailure;
  // A settled wait is cleared by an update of this component, not left to React's retry of the suspended `use`: a
  // retry's commit is throttled to 300 ms after the host's last Suspense fallback, and each wave of a frame's readiness
  // (a suspension of the scene, the images, their cuts) shows one, so every wave would cost 300 ms. A rejection stays
  // with `use`, which throws it to the host's boundary.
  mounted.setWait = (next) => {
    setWait(next);
    next.then(() => { setWait((current) => (current === next ? null : current)); }, () => undefined);
  };
  const ref = useRef<DomContainer>(null);
  // Every render of `DomBackend` is a frame: the scene committed in the nested root, then drawn.
  useLayoutEffect(() => {
    mounted.frame(ref.current, props, h(OuterContexts, null, h(Inside, { value: mounted }, h(FiberProvider, null,
      h(Suspense, { fallback: h(Held, { mounted }) }, h(Shown, { mounted }), props.children)))));
  });
  // Unmounted only on a real unmount: an outer Suspense that hides `DomBackend` disconnects its layout effects only.
  useEffect(() => {
    mounted.unmounted = false;
    return () => {
      mounted.unmount();
    };
  }, [mounted]);
  if (failure !== null) throw failure.error;
  if (wait !== null) use(wait);
  return h(Fragment, null, h("div", { ref, "data-ox-mount": "true", style: { display: "contents" } }), h(Redraw, { mounted }), h(Slots, { mounted }));
}

/**
 * The root of the primitives: draws the frame box (clipped to the frame and isolated, so blending stays in the frame;
 * opaque black unless `transparent`) with the scene's primitives in it, inside an element of its own.
 */
export function DomBackend(props: DomBackendProps): ReactNode {
  return h(FiberProvider, null, h(Mount, props));
}

// ---- The primitives' bindings: host elements of the nested root (`hostToModel` reads them) ----

export function Group(props: GroupProps): ReactNode {
  useInside("<Group>");
  return h(HOST.Group, props);
}

export function Mask(props: MaskProps): ReactNode {
  useInside("<Mask>");
  return h(HOST.Mask, props);
}

export function Rect(props: RectProps): ReactNode {
  useInside("<Rect>");
  return h(HOST.Rect, props);
}

export function Text(props: TextProps): ReactNode {
  useInside("<Text>");
  return h(HOST.Text, props);
}

export function Svg(props: SvgProps): ReactNode {
  useInside("<Svg>");
  return h(HOST.Svg, props);
}

export function Sprite(props: SpriteProps): ReactNode {
  useInside("<Sprite>");
  return h(HOST.Sprite, props);
}

/** `Video`: its layer is filled by the host's video component, under the contexts at this place. */
export function Video(props: VideoProps): ReactNode {
  useInside("<Video>");
  const bridge = useContextBridge();
  const [handle] = useState((): SlotHandle => ({ bridge, props: null }));
  return h(DOM_VIDEO, { ...props, [SLOT]: handle });
}

/**
 * The 3D host in the DOM backend: a `data-ox="Stage"` layer of `width` × `height` px at its parent box's origin with
 * the box's matrix (as the native `Stage3d` layer), under any group matrix, filled by the host's stage slot with these
 * props (the 3D children included) under the contexts at this place.
 */
export function Stage(props: DomStageProps): ReactNode {
  useInside("<Stage>");
  const bridge = useContextBridge();
  const [handle] = useState((): SlotHandle => ({ bridge, props }));
  useLayoutEffect(() => {
    handle.props = props;
  });
  const { children, ...box } = props;
  void children;
  return h(DOM_STAGE, { ...box, [SLOT]: handle });
}
