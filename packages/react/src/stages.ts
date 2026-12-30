// The React `<Stage>` host's handles: what the frontend does with each mounted `<Stage>` in a pass. The runtime's frame
// loop draws the `Stage` nodes of the model (./frontend.ts builds them from these).
import type { StageDrawContext } from "@oxtrope/2d";

/** The host element type a `<Stage>` renders, with the prop `stage: StageHandle`; Z order = tree order. */
export const STAGE_TYPE = "oxtrope-stage";

/** One mounted `<Stage>` (stable across its renders). */
export interface StageHandle {
  /** Its model key: the same handle, the same key, the same `stage_id` across frames. */
  readonly key: string;
  /** Step [1] and settling: commit the stage's children into its R3F root, synchronously. */
  commit(): void;
  /** React has state updates for the stage's own tree that no commit did yet (./pending.ts). */
  pending(): boolean;
  /**
   * Called between `begin_stage` and `end_stage`: draws one frame of the stage's R3F root on its renderer, or one
   * sample of it (`ctx.sample`).
   */
  draw(ctx: StageDrawContext): void;
  /** The model node's `subFrames`: its tree's `useSubFrames` sampling, if any. */
  subFrames(): { readonly samples: number; readonly shutter: number } | undefined;
  /** The model node's `dirty()`: whether it must be drawn again. */
  dirty(): boolean;
  /** The model node's `canvases()`: the canvases its next draw may upload. */
  canvases(): Iterable<unknown>;
}

/** The `<Stage>`s the host tree committed whose own trees are not committed yet. */
export const due = new Set<StageHandle>();

/** The `<Stage>`s whose own trees `commitDue` committed since the pass began. */
const committed = new Set<StageHandle>();

/**
 * Commits the stages that are due. As a passive effect it runs once the whole host tree has its refs and layout
 * effects, so the 3D tree's effects see them, and the passive effects after it see this frame's 3D objects.
 */
export const commitDue = (): void => {
  for (const stage of due) {
    committed.add(stage);
    stage.commit();
  }
};

/**
 * A pass: `render` commits the host tree, and then each `<Stage>` in it that `commitDue` did not reach commits its own.
 * Not one that it did: a second commit of a tree that waits starts its render over, before React asks for what its other
 * components wait for (it does that after the commit, in its own time), so files would load one after another. What a later
 * effect of the pass sets inside such a stage stays pending, so the frontend asks for another pass (./pending.ts).
 */
export function commitPass(render: () => void, stages: () => Iterable<StageHandle>): void {
  committed.clear();
  render();
  commitDue();
  for (const stage of stages()) if (!committed.has(stage)) stage.commit();
}
