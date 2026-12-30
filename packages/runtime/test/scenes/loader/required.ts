// JSON through `require()`: the load hook leaves it to Node's own JSON loader.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
export const requiredTiming = require("./data/timing.json") as { fps: number };
