// A third entry of the driver test scene: `compositions` over a spec whose `metadata(defaultProps)` Promise
// rejects.
import { register } from "#engine";
import { later } from "./metadata.tsx";

export { log } from "./metadata.tsx";

register([{ ...later, id: "Reject", defaultProps: { mode: "reject", frames: 3 } }]);
