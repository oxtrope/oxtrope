// The React-free 2D scene model: the primitives as plain objects with their props, the `Shot` boundary and the `Stage`
// node. Both backends read it: `buildPacket` (./native.ts) lowers it to the layers of `submit_packet`, `mountDom`
// (./mount-dom.ts) draws it into the DOM. A React frontend builds it from its host tree (`@oxtrope/react`). This module
// imports nothing.

/**
 * Moves, turns and scales the image inside the box of a `Sprite`, about the center of the box, in the order translate,
 * rotate, scale.
 *
 * @interface
 */
export type SourceTransform = Pick<Transform, "translate" | "scale" | "rotate">;

/**
 * Moves, turns, scales and skews a `Group` about `origin`, in the order translate, rotate, scale, skewX, matrix, whatever
 * the order of the keys. Every number must be finite, otherwise `OX_SCENE`.
 */
export interface Transform {
  /** How far to move, in px. */
  readonly translate?: {
    /** To the right; default 0. */
    readonly x?: number;
    /** Down; default 0. */
    readonly y?: number;
  };
  /** A factor for both axes, or one per axis; default 1. A negative factor mirrors. */
  readonly scale?: number | {
    /** The horizontal factor; default 1. */
    readonly x?: number;
    /** The vertical factor; default 1. */
    readonly y?: number;
  };
  /** Degrees clockwise; default 0. */
  readonly rotate?: number;
  /** Degrees, as CSS `skewX()`; default 0. */
  readonly skewX?: number;
  /** The point that stays in place when turning, scaling and skewing; default the center of the group's box. */
  readonly origin?: {
    /** px from the left edge of the group's box. */
    readonly x: number;
    /** px from the top edge of the group's box. */
    readonly y: number;
  };
  /**
   * A further matrix about `origin`, the last in the order above, as in a CSS `transform` list. With 6 numbers it is CSS
   * `matrix(a, b, c, d, e, f)`. With 9, `[a, b, c, d, e, f, g, h, i]`, it draws in perspective: (x, y) goes to
   * ((a·x + c·y + e) / w, (b·x + d·y + f) / w) with w = g·x + h·y + i, and only where w > 0.
   */
  readonly matrix?: readonly number[];
}

/**
 * A blend mode, by its CSS name. `normal` draws over what lies below. Any other mode mixes the colors, in sRGB, with what
 * lies under the element in the nearest `Shot` or `Group` that is composited apart (one with an `opacity` below 1, a
 * `blend`, a `filter`, a `backdropBlur` or a `Mask`), else in the frame.
 */
export type Blend =
  | "normal" | "multiply" | "screen" | "overlay" | "darken" | "lighten" | "color-dodge" | "color-burn" | "hard-light"
  | "soft-light" | "difference" | "exclusion" | "hue" | "saturation" | "color" | "luminosity";

/** Every blend mode. */
export const BLENDS: readonly Blend[] = [
  "normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light",
  "difference", "exclusion", "hue", "saturation", "color", "luminosity",
];

/** The `blend` every primitive takes; default `normal`. */
export interface Blended {
  /** How it blends with what lies under it; default `normal`. */
  readonly blend?: Blend;
}

/** The `layer` hint of a `Group` and of the vector primitives. The DOM backend checks it and draws the same. */
export interface LayerHinted {
  /**
   * A hint for speed; default `false`. Set it on text, a rectangle or SVG that changes every frame beside others that
   * stand still, which are then not drawn again. The picture stays the same but for rounding.
   */
  readonly layer?: boolean;
}

export interface GroupBase extends Blended, LayerHinted {
  /** The left edge in px from the left edge of the parent's box; default 0. */
  readonly x?: number;
  /** The top edge in px from the top edge of the parent's box; default 0. */
  readonly y?: number;
  /** The width of the box in px, ≥ 0; default the parent's. */
  readonly w?: number;
  /** The height of the box in px, ≥ 0; default the parent's. */
  readonly h?: number;
  /** Moves, turns, scales and skews the group; default none. */
  readonly transform?: Transform;
  /**
   * The opacity of the group as a whole, 0 to 1 (clamped); default 1. Where its elements overlap, the lower one does not
   * show through.
   */
  readonly opacity?: number;
  /**
   * Cuts the content at the group's box: `true` at the rectangle, `{ radius }` at rounded corners, in px and at most half
   * the shorter side. Default `false`.
   */
  readonly clip?: boolean | {
    /** The corner radius in px, ≥ 0 and at most half the shorter side (clamped); default 0. */
    readonly radius?: number;
  };
  /** Filters on the finished picture of the group, one after another, after its `clip`; default none. */
  readonly filter?: readonly GroupFilter[];
  /**
   * Blurs what lies under the group's box, with the rounded corners of its `clip`, before the content is drawn: a blur
   * radius in px, ≥ 0, twice the standard deviation; default 0. Not supported around a `Shot` (`OX_USAGE`).
   */
  readonly backdropBlur?: number;
}

/** One filter of a `Group`: an object with exactly one of these keys. */
export type GroupFilter =
  | {
    /**
     * 20 numbers, four rows of five. Each row gives one of r, g, b and a of a pixel as a sum over its old r, g, b, a and
     * the constant 1. The colors are sRGB from 0 to 1, not multiplied by alpha.
     */
    readonly colorMatrix: readonly number[];
  }
  | {
    /** A blur radius in px, ≥ 0: twice the standard deviation of the Gaussian. */
    readonly blur: number;
  }
  | {
    /** A shadow in the shape of the content, under it. */
    readonly dropShadow: {
      /** How far it lies to the right, in px; default 0. */
      readonly x?: number;
      /** How far it lies down, in px; default 0. */
      readonly y?: number;
      /** A blur radius in px, ≥ 0; default 0. */
      readonly blur?: number;
      /** A CSS color; default black. */
      readonly color?: string;
    };
  };

/** One color of a gradient. */
export interface GradientStop {
  /** Where the color is, from 0 (the start of the gradient) to 1 (its end). */
  readonly offset: number;
  /** A CSS color. */
  readonly color: string;
}

/** A gradient along a line, by default from the top of the rectangle to its bottom. Set both `from` and `to`, or none. */
export interface LinearGradient {
  /** Where the gradient starts: `[x, y]` in px of the rectangle's box. */
  readonly from?: readonly [number, number];
  /** Where the gradient ends: `[x, y]` in px of the rectangle's box. */
  readonly to?: readonly [number, number];
  /** The colors, at least one. Before the first and after the last, their colors go on. */
  readonly stops: readonly GradientStop[];
}

/** A gradient from a point outwards in circles. */
export interface RadialGradient {
  /** Where the gradient starts: `[x, y]` in px of the rectangle's box. */
  readonly center: readonly [number, number];
  /** The distance in px at which the gradient ends, ≥ 0. */
  readonly radius: number;
  /** The colors, at least one. Beyond `radius` the color of the last goes on. */
  readonly stops: readonly GradientStop[];
}

/** A gradient clockwise around a point, one full turn. */
export interface ConicGradient {
  /** The point it turns around: `[x, y]` in px of the rectangle's box. */
  readonly center: readonly [number, number];
  /** The direction in which it starts and ends, in degrees clockwise from straight up. */
  readonly angle: number;
  /** The colors, at least one. */
  readonly stops: readonly GradientStop[];
}

/** A gradient for the `fill` of a `Rect`. Which kind it is follows from its keys; keys of two kinds are `OX_SCENE`. */
export type Gradient = LinearGradient | RadialGradient | ConicGradient;

/** The props of `Rect`. */
export interface RectProps extends Blended, LayerHinted {
  /** A CSS color or a gradient; default none. */
  readonly fill?: string | Gradient;
  /** The CSS color of the outline, which is drawn inside the box; default none. */
  readonly stroke?: string;
  /** The width of the outline in px, ≥ 0; default 1. */
  readonly strokeWidth?: number;
  /** The corner radius in px, ≥ 0; default 0. */
  readonly radius?: number;
}

/**
 * A 2D canvas used as an image, such as `document.createElement("canvas")` gives. Its pixels are read once: make a new
 * canvas for new content. Keep one that several components use in a `Map` of the module, not in `useMemo`.
 */
export interface CanvasSource {
  /** The width in px of the canvas. */
  readonly width: number;
  /** The height in px of the canvas. */
  readonly height: number;
  /** The method of a canvas that gives its 2D context, through which the pixels are read. */
  getContext(kind: "2d"): { getImageData(x: number, y: number, w: number, h: number): { readonly data: ArrayLike<number> } } | null;
}

/** A rectangle of an image, in px of the image. */
export interface Cutout {
  /** The left edge. */
  readonly x: number;
  /** The top edge. */
  readonly y: number;
  /** The width, > 0. */
  readonly w: number;
  /** The height, > 0. */
  readonly h: number;
}

/** The props of `Sprite`. */
export interface SpriteProps extends Blended {
  /** The image: an address from `staticFile`, or a canvas. */
  readonly src: string | CanvasSource;
  /** The part of the image to draw; default all of it. It may reach past the image only with `repeat`. */
  readonly uv?: Cutout;
  /**
   * How the image, or its part `uv`, fits the box: `fill` (the default) stretches it, `contain` keeps its proportions and
   * shows all of it, `cover` keeps them and fills the box, cut at its edges.
   */
  readonly fit?: "fill" | "contain" | "cover";
  /** `true` keeps hard pixels when the image is scaled, as for pixel art; default `false`, smooth. */
  readonly nearest?: boolean;
  /** A CSS color the image is multiplied with, or a brightness factor ≥ 0, which may exceed 1; default none. */
  readonly tint?: string | number;
  /**
   * An image, as in `src`, whose alpha decides what of the sprite is seen. It is stretched over the rectangle the sprite
   * draws. Default none.
   */
  readonly mask?: string | CanvasSource;
  /** How it blends with what lies under it; default `normal`. */
  readonly blend?: Blend;
  /** `true` repeats the image outside `uv`, so a `uv` that moves scrolls it; default `false`. */
  readonly repeat?: boolean;
  /**
   * Moves, turns and scales the image inside the box, about its center. The box and `mask` stay where they are, and
   * nothing is drawn outside the box. Default none.
   */
  readonly srcTransform?: SourceTransform;
}

/** The font of a `Text` or of one of its runs. */
export interface FontSpec {
  /** A CSS `font-family` list of registered or installed fonts; default `sans-serif`. A name that is neither is skipped with a warning. */
  readonly family?: string;
  /** The weight, 1 to 1000; default 400. */
  readonly weight?: number;
  /** Upright or italic; default `normal`. */
  readonly style?: "normal" | "italic";
  /** The font size in px, > 0; default 12. */
  readonly size?: number;
  /** The distance between baselines in px, ≥ 0; default 1.2 × `size`. */
  readonly lineHeight?: number;
  /** Extra space between characters in px, may be negative; default 0. */
  readonly letterSpacing?: number;
  /**
   * The other axes of a variable font, by their OpenType tags, such as `{ wdth: 75 }`; an axis the font lacks is ignored.
   * `wght` and `ital` are refused: use `weight` and `style`. The object of a run replaces that of the `Text` as a whole.
   */
  readonly variations?: Readonly<Record<string, number>>;
}

/** A part of a `Text` with a style of its own. The runs are one text: a line breaks between words, not between runs. */
export interface TextRun {
  /** The characters of the run; `\n` starts a new line. */
  readonly text: string;
  /** What differs from the font of the `Text`: the keys left out are taken from there. */
  readonly font?: FontSpec;
  /** A CSS color; default that of the `Text`. */
  readonly color?: string;
}

/** The props of `Text`. */
export interface TextProps extends Blended, LayerHinted {
  /** What to draw: a string, or runs with styles of their own. `\n` starts a new line. */
  readonly text: string | readonly TextRun[];
  /** The font; what is left out has its default. */
  readonly font?: FontSpec;
  /** A CSS color; default black. */
  readonly color?: string;
  /** Where the lines sit within the width of `wrap`, or of the box without it; default `left`. */
  readonly align?: "left" | "center" | "right";
  /** The width in px, > 0, at which lines wrap between words; default `none`, where only `\n` starts a new line. */
  readonly wrap?: number | "none";
  /** A shadow right behind the letters; default none. */
  readonly shadow?: {
    /** The blur radius in px, ≥ 0, as in CSS `text-shadow`: twice the standard deviation. */
    readonly blur: number;
    /** A CSS color. */
    readonly color: string;
  };
}

export interface SvgBase extends Blended, LayerHinted {
  /** The part of the drawing shown in the box, as in SVG: `"x y width height"`. Without it one unit is one px. */
  readonly viewBox?: string;
  /** How the `viewBox` fits the box, as in SVG; default `xMidYMid meet`: all of it, centered. */
  readonly preserveAspectRatio?: string;
}

/** The props of `Video`. */
export interface VideoProps extends Blended {
  /** The video file: an address from `staticFile`. */
  readonly src: string;
  /**
   * The moment of the clip to show, in frames of the composition, not of the clip: ≥ 0, may be a fraction; past the end
   * the last picture stays. `useFrame()` plays the clip from its start at its own speed, `90 + useFrame() * 2` from frame
   * 90 at double speed, `useFrame() % 60` repeats its first 60 frames.
   */
  readonly frame: number;
  /** The width of the box in px, > 0. */
  readonly w: number;
  /** The height of the box in px, > 0. */
  readonly h: number;
  /**
   * How the picture fits the box: `fill` (the default) stretches it, `contain` keeps its proportions and shows all of it,
   * `cover` keeps them and fills the box, cut at its edges.
   */
  readonly fit?: "contain" | "fill" | "cover";
}

/** The size of an image source in px. */
export interface SourceSize {
  readonly width: number;
  readonly height: number;
  /**
   * The source did not load (a missing or undecodable file): the native backend then lowers the `Sprite` over its whole
   * source, so the packet's own check refuses the file with the same message and element path as a `Sprite` without
   * `uv`/`fit`; `width`/`height` are not read.
   */
  readonly failed?: true;
}

// ---- Nodes ----

export interface GroupNode extends GroupBase {
  readonly kind: "Group";
  readonly children?: readonly Node2D[];
}

/**
 * The mask of its parent `Group`: only as a direct child of a `Group`, at most one, holding no `Shot`. Its subtree is
 * drawn in the group's box but not shown: its alpha (`mode` `alpha`, default) or its luma (`luma`: BT.709 weights on
 * its premultiplied sRGB) keeps the group (`op` `source-in`, default) or cuts it out (`destination-out`), after the
 * group's filters. The group's clip does not cut the mask.
 */
export interface MaskNode {
  readonly kind: "Mask";
  /** What of the mask counts: its opacity (`alpha`, the default) or its brightness (`luma`). */
  readonly mode?: "alpha" | "luma";
  /**
   * What the mask does to the group: `source-in` (the default) keeps the group where the mask is, `destination-out` cuts
   * the mask out of it.
   */
  readonly op?: "source-in" | "destination-out";
  readonly children?: readonly Node2D[];
}

export interface RectNode extends RectProps {
  readonly kind: "Rect";
}

export interface SpriteNode extends SpriteProps {
  readonly kind: "Sprite";
}

export interface TextNode extends TextProps {
  readonly kind: "Text";
}

/**
 * An SVG element of an `Svg`: its `type` (the SVG element name) and its attributes under the model's own naming and
 * value rules: names the SVG specification spells in camelCase stay, `xlink*`/`xml*` names get their namespace prefix,
 * `className` is `class`, `xmlnsXlink` is `xmlns:xlink`, any other camelCase name is written hyphenated (`strokeWidth`
 * → `stroke-width`); a finite number is written as its JavaScript string without a unit (a non-finite one = code 1), a
 * boolean `"true"`/`"false"`, an array its items' strings joined with `,`; `null`, `undefined` and a function are not
 * written; any other object = code 1. A `style` attribute is code 1.
 */
export interface SvgElement {
  readonly type: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly children?: readonly SvgChild[];
}

/** An SVG element or a text (its characters, escaped when written). */
export type SvgChild = SvgElement | string;

export interface SvgNode extends SvgBase {
  readonly kind: "Svg";
  readonly children?: readonly SvgChild[];
}

export interface VideoNode extends VideoProps {
  readonly kind: "Video";
}

/** A color grade of a `Stage`, applied in the order vignette, lift, saturation, contrast. */
export interface Grade {
  /** A factor for the saturation, ≥ 0: 0 is gray; default 1. */
  readonly saturate?: number;
  /** A factor for the contrast, ≥ 0: 0 is flat gray; default 1. */
  readonly contrast?: number;
  /** How dark the corners become, 0 to 1 (black); default 0. */
  readonly vignette?: number;
  /** How much `liftColor` brightens the picture, the dark parts most, 0 to 1; default 0. */
  readonly lift?: number;
  /** The CSS color of `lift`; default `#fff`. */
  readonly liftColor?: string;
}

/** What a `Stage`'s draw callback gets. */
export interface StageDrawContext<Renderer = unknown> {
  /** The `StageRendererProxy` of this stage. */
  readonly renderer: Renderer;
  /** size · dpr. */
  readonly buffer: { readonly width: number; readonly height: number };
  /** The frame (fractional for a sample) and `virtualNowMs`. */
  readonly frame: number;
  readonly timeMs: number;
  /** Set for sub-frames. */
  readonly sample?: { readonly i: number; readonly n: number };
}

/**
 * The 3D host: a `Stage3d` layer of `width` × `height` px at its parent box's origin, under any group matrix. The frame
 * loop draws it; the backends only place it.
 */
export interface StageNode<Renderer = unknown> extends Blended {
  readonly kind: "Stage";
  /** Identity across frames: the same key = the same `stage_id` and its GPU resources. */
  readonly key: string;
  readonly width: number;
  readonly height: number;
  readonly dpr?: number;
  readonly toneMapping?: "aces" | "none";
  readonly grade?: Grade;
  /**
   * The loop calls `draw` once per sample where `renderEnv().subFrames` is on, at `frame − subFrameOffset(i, n,
   * shutter)`; `samples` an integer ≥ 1, `shutter` finite frames ≥ 0.
   */
  readonly subFrames?: { readonly samples: number; readonly shutter: number };
  /** Only while the loop draws the stage, between `begin_stage` and `end_stage`; sets its camera and shadows. */
  draw(ctx: StageDrawContext<Renderer>): void;
  /** Changed since its last draw. */
  dirty(): boolean;
  /**
   * The canvases its next draw may upload as textures: the loop reads those drawn in this frame ahead of the upload.
   * Only a hint for speed: a canvas left out is read at its upload.
   */
  canvases?(): Iterable<unknown>;
}

/**
 * How far back from the frame sample `i` of `n` lies, in frames: the shutter is open over `(frame − shutter, frame]`,
 * cut into `n` equal parts, each sampled at its end, oldest first, so the last sample (`i = n − 1`) is the frame itself
 * and `n = 1` is the frame alone.
 */
export const subFrameOffset = (i: number, n: number, shutter: number): number => (shutter * (n - 1 - i)) / n;

/** Where a `Shot` is in the frame. */
export interface ShotTransform {
  /** How far to the right, as a fraction of the frame's width, not px: 1 is out of sight; default 0. */
  readonly x?: number;
  /** How far down, as a fraction of the frame's height, not px; default 0. */
  readonly y?: number;
  /** A factor for the size, about the center of the frame; default 1. At 0 or below, nothing is drawn. */
  readonly scale?: number;
}

/** The explicit shot boundary: its children get the next `shot_idx` in tree order. */
export interface ShotNode {
  readonly kind: "Shot";
  readonly transform?: ShotTransform;
  readonly opacity?: number;
  readonly children?: readonly Node2D[];
}

/** A node of the 2D scene tree. */
export type Node2D = ShotNode | GroupNode | MaskNode | RectNode | SpriteNode | TextNode | SvgNode | VideoNode | StageNode;

/** The model's node kinds; a node of another kind (HTML, say) is code 1 in both backends. */
export const KINDS: readonly Node2D["kind"][] = ["Shot", "Group", "Mask", "Rect", "Sprite", "Text", "Svg", "Video", "Stage"];

/** The kinds that become layers. Outside an active `Shot`, while one is active, each run of them is a panel. */
export const LAYER_KINDS: readonly Node2D["kind"][] = ["Rect", "Sprite", "Text", "Svg", "Video", "Stage"];
