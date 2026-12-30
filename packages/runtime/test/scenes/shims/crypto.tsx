// Engine test scene for the global `crypto`: `crypto.getRandomValues`, `crypto.randomUUID` and
// `node:crypto` stay Node's real sources, random in every run: the runtime does not replace the global
// `crypto`. The checks run at module evaluation and inside a frame.
import { webcrypto } from "node:crypto";
import { useLayoutEffect } from "react";
import { register, useFrame } from "#engine";

export const log: unknown[] = [];

const own = (): Record<string, boolean> => ({
  global: globalThis.crypto === webcrypto,
  getRandomValues: globalThis.crypto.getRandomValues === webcrypto.getRandomValues,
  randomUUID: globalThis.crypto.randomUUID === webcrypto.randomUUID,
});

log.push({ evalCrypto: own() });

const Crypto = () => {
  const frame = useFrame();
  useLayoutEffect(() => {
    log.push({ frame, ...own() });
  }, [frame]);
  return null;
};

register([{ id: "Crypto", component: Crypto, width: 16, height: 16, fps: 30, durationInFrames: 1 }]);
