// A third entry of the driver test scene: `compositions` over a spec whose `metadata(defaultProps)` Promise
// never settles (the readiness limit).
import { register } from "#engine";
import { later } from "./metadata.tsx";

export { log } from "./metadata.tsx";

register([{ ...later, id: "Never", defaultProps: { mode: "never", frames: 3 } }]);
