// The frames of one run: an inclusive range with a step, or an explicit list whose order is kept. Bad input is
// `OX_USAGE` (code 2).
import { usageError } from "../core/errors.ts";

/**
 * `--frames=<from>[-<to>]` (inclusive) and `--every-nth-frame=<N>`, or `--frame=a,b,c`. Without `from` the
 * range starts at 0, without `to` it ends at the composition's last frame (known after `metadata`).
 */
export type FrameSelection =
  | { readonly from?: number; readonly to?: number; readonly everyNth?: number }
  | { readonly list: readonly number[] };

function frameIndex(what: string, v: number, durationInFrames: number): number {
  if (!Number.isInteger(v) || v < 0 || v >= durationInFrames)
    throw usageError(`${what} ${String(v)} is not a frame of 0..${String(durationInFrames - 1)}`);
  return v;
}

/** The frames to render in order; without a selection every frame of the composition. */
export function planFrames(durationInFrames: number, selection?: FrameSelection): number[] {
  if (selection === undefined) return Array.from({ length: durationInFrames }, (_, i) => i);
  if ("list" in selection) {
    if (selection.list.length === 0) throw usageError("--frame lists no frame");
    return selection.list.map((f) => frameIndex("--frame", f, durationInFrames));
  }
  const from = frameIndex("--frames start", selection.from ?? 0, durationInFrames);
  const to = frameIndex("--frames end", selection.to ?? durationInFrames - 1, durationInFrames);
  if (to < from) throw usageError(`--frames=${String(from)}-${String(to)} ends before it starts`);
  const step = selection.everyNth ?? 1;
  if (!Number.isInteger(step) || step < 1) throw usageError(`--every-nth-frame=${String(step)} is not an integer >= 1`);
  const frames: number[] = [];
  for (let f = from; f <= to; f += step) frames.push(f);
  return frames;
}
