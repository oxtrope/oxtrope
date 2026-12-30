// Canvases made in one frame and used in a later one, or never (the verbose line about unused ones).
import { CanvasTexture } from "three";
import { Sprite, Stage, register, useFrame, type CanvasSource } from "#engine";

interface Context extends NonNullable<ReturnType<CanvasSource["getContext"]>> {
  fillRect(x: number, y: number, w: number, h: number): void;
  drawImage(source: Canvas, x: number, y: number): void;
  createPattern(source: Canvas, repetition: string): unknown;
}
interface Canvas extends CanvasSource { getContext(kind: "2d"): Context; toDataURL(): string; toBlob(done: () => void): void }
const { document } = globalThis as unknown as { document: { createElement(tag: "canvas"): Canvas } };

const paint = (): Canvas => {
  const canvas = document.createElement("canvas");
  Object.assign(canvas, { width: 4, height: 4 });
  canvas.getContext("2d").fillRect(0, 0, 4, 4);
  return canvas;
};

const target = paint();
const uses: ((canvas: Canvas) => void)[] = [
  (c) => { c.getContext("2d").getImageData(0, 0, 1, 1); },
  (c) => { c.toDataURL(); },
  (c) => { c.toBlob(() => undefined); },
  (c) => { target.getContext("2d").drawImage(c, 0, 0); },
  (c) => { target.getContext("2d").createPattern(c, "repeat"); },
];

let used: Canvas[] = [];
let texture: CanvasTexture | undefined;
let sprite: Canvas | undefined;

/** Frame 0 makes `unused` canvases for nothing and one for each use; frame 2 uses those. Frame 1 makes `later` for nothing. */
const Unused = ({ unused, later }: { unused: number; later: number }) => {
  const frame = useFrame();
  if (frame === 0 && sprite === undefined) {
    for (let i = 0; i < unused; i++) paint();
    used = uses.map(paint);
    sprite = paint();
    texture = new CanvasTexture(paint() as never);
  }
  if (frame === 1) for (let i = 0; i < later; i++) paint();
  if (frame !== 2 || sprite === undefined || texture === undefined) return null;
  for (const [i, canvas] of used.entries()) uses[i]?.(canvas);
  return (
    <>
      <Stage width={32} height={18}><mesh position={[0, 0, 4]}><planeGeometry /><meshBasicMaterial map={texture} /></mesh></Stage>
      <Sprite src={sprite} />
    </>
  );
};

register([{ id: "Unused", component: Unused, width: 32, height: 18, fps: 30, durationInFrames: 3, defaultProps: { unused: 500, later: 0 } }]);
