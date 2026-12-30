// Engine lines from JS: every one goes through the addon's one filter point, `oxtrope_core::log`, at its level; JS
// filters nothing itself. The level is set once per process by `set_log_level` (the CLI, after parsing `--log`, before
// the config load).
import { log_line, set_log_level as setNativeLevel, type LogLevel } from "../../native/index.js";
import { errorLines } from "../core/errors.ts";

export { log_line, type LogLevel };

let verbose = false;

/** Sets the process's level, once. */
export function set_log_level(level: LogLevel): void {
  setNativeLevel(level);
  verbose = level === "Verbose";
}

/** For what is only worth gathering for a verbose line; the line itself still goes through `log_line`. */
export const isVerbose = (): boolean => verbose;

/** `--log=<value>` → the addon's `LogLevel`. */
export const LOG_LEVELS: Readonly<Record<"error" | "info" | "verbose", LogLevel>> = {
  error: "Error",
  info: "Info",
  verbose: "Verbose",
};

/** An engine warning (shown at `info` and above), one line through the one filter point. */
export function logWarning(text: string): void {
  log_line("Info", `oxtrope: warning: ${text}`);
}

/**
 * The Rust backtrace an engine panic carries: the `cause` of the first `OX_INTERNAL` error on the error's cause chain
 * (the error itself, or an error wrapping it, as `fetch` wraps a failure in its own `TypeError`), at most 8 links deep
 * (a chain may be cyclic).
 */
function rustBacktrace(err: Error): string | undefined {
  let link: unknown = err;
  for (let depth = 0; depth < 8 && link instanceof Error; depth++) {
    if ((link as { code?: unknown }).code === "OX_INTERNAL")
      return link.cause instanceof Error ? link.cause.message.replace(/\n$/, "") : undefined;
    link = link.cause;
  }
  return undefined;
}

/**
 * The error line of a process at `error`, and at `verbose` the JS stack and the Rust backtrace of an engine panic on
 * its cause chain (`rustBacktrace`). Each `log_line` call is written whole as one write; a line of another thread (a
 * Rust warning) may fall between them.
 */
export function logError(err: unknown): void {
  log_line("Error", errorLines(err).replace(/\n$/, ""));
  if (!(err instanceof Error)) return;
  if (err.stack !== undefined) log_line("Verbose", err.stack);
  const backtrace = rustBacktrace(err);
  if (backtrace !== undefined) log_line("Verbose", `Rust backtrace:\n${backtrace}`);
}
