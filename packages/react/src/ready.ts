// `<Ready>`: a Suspense boundary whose mounted fallbacks the runtime's readiness registry counts. The frontend mounts
// one at the root of each composition, and `<Stage>` its own.
import { Suspense, createElement, useLayoutEffect, type ReactNode } from "react";
import { fallbackMounted, fallbackResolved } from "@oxtrope/runtime/frontend";

/** The fallback: counted while mounted. Renders nothing. */
function Pending(): ReactNode {
  useLayoutEffect(() => {
    fallbackMounted();
    return fallbackResolved;
  }, []);
  return null;
}

/** The props of `Ready`. */
export interface ReadyProps {
  /** What may suspend. */
  readonly children?: ReactNode;
}

/**
 * A Suspense boundary that the frame waits for: a frame is drawn only when nothing under a `Ready` is suspended. One is
 * already around every composition and inside every `Stage`; another one lets the rest of the tree mount meanwhile. Do
 * not use React's own `<Suspense>` for what the picture needs: the frame does not wait for it.
 *
 * @example Data from a file
 * The promise is made once, outside the component: one made while it renders is a new one every time, and the frame would
 * never be ready.
 * ```tsx
 * import { use } from "react";
 * import { staticFile, Text } from "@oxtrope/react";
 *
 * const data = fetch(staticFile("data.json")).then((response) => response.json() as Promise<{ title: string }>);
 *
 * export function Title() {
 *   const { title } = use(data);
 *   return <Text text={title} font={{ size: 48 }} color="#ffffff" />;
 * }
 * ```
 */
export function Ready({ children }: ReadyProps): ReactNode {
  return createElement(Suspense, { fallback: createElement(Pending) }, children);
}
