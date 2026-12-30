// Entry point: registers its composition during module evaluation.
import { register } from "#engine";
import { Scene } from "./Scene";
import { dual } from "./dual";
import { requiredTiming } from "./required";
import timing from "./data/timing.json";
import ttf from "./fonts/Face.ttf";
import otf from "./fonts/Face.otf";
import woff from "./fonts/Face.woff";
import woff2 from "./fonts/Face.woff2";

register([{ id: "LoaderScene", component: Scene, width: 320, height: 180, ...timing }]);

export { fail } from "./Scene";
export const probe = { dual, timing, requiredTiming, fonts: [ttf, otf, woff, woff2] };
