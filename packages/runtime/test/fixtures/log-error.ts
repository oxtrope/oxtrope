// Child process for log.test.ts (`--log=verbose`): sets the level in argv[2], then
// writes through `logError` an engine error whose `cause` carries a Rust backtrace (the shape of the addon's
// `OX_INTERNAL` panic error), the same error wrapped as `fetch` wraps a failure (a `TypeError` whose `cause` it is),
// a scene error with a JS `cause` (not an engine backtrace) and an error with a cyclic cause chain.
import { logError, set_log_level, type LogLevel } from "../../src/node/log.ts";

set_log_level((process.argv[2] ?? "Info") as LogLevel);
const panic = Object.assign(new Error("engine error: panic: probe (frame 3, stage -, layer -)", {
  cause: new Error("   0: oxtrope_engine::probe\n   1: std::rt::lang_start\n"),
}), { code: "OX_INTERNAL" });
logError(panic);
logError(new TypeError("fetch failed", { cause: panic }));
logError(new Error("scene boom", { cause: new Error("not an engine backtrace") }));
const a = new Error("cycle a");
a.cause = new Error("cycle b", { cause: a });
logError(a);
