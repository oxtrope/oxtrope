// Child process for log.test.ts (`set_log_level`, `log_line`): sets the level in
// argv[2] (`Error` | `Info` | `Verbose`; none = the default), writes one line per level through `log_line`, then
// tries a second `set_log_level` and prints its outcome on stdout.
import { log_line, set_log_level, type LogLevel } from "../../native/index.js";

const level = process.argv[2];
if (level !== undefined) set_log_level(level as LogLevel);
for (const l of ["Error", "Info", "Verbose"] as const) log_line(l, `line at ${l}`);
// A line of several lines is written whole.
log_line("Error", "first\n  second");
try {
  set_log_level("Verbose");
  process.stdout.write("second: ok\n");
} catch (err) {
  const e = err as { code?: unknown; message?: unknown };
  process.stdout.write(`second: ${String(e.code)} ${String(e.message)}\n`);
}
// The level did not change.
log_line("Verbose", "verbose after the second call");
