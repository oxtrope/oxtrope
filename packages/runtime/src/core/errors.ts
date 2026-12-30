// Errors as JS errors with an `OX_*` code. The runtime throws `OX_SCENE` (scene error), `OX_USAGE` (API called outside
// the host or with bad arguments), `OX_IO` (a scene output that could not be written) and `OX_MEMORY` (render
// admission); the addon throws every code of `EXIT_CODES`.
export type CoreErrorCode = "OX_SCENE" | "OX_USAGE" | "OX_IO" | "OX_MEMORY";

export class OxtropeError extends Error {
  readonly code: CoreErrorCode;
  constructor(code: CoreErrorCode, message: string) {
    super(message);
    this.name = "OxtropeError";
    this.code = code;
  }
}

export const sceneError = (message: string): OxtropeError => new OxtropeError("OX_SCENE", message);
export const usageError = (message: string): OxtropeError => new OxtropeError("OX_USAGE", message);
/** `PipelineError::Memory` (`memory: {msg}`): not enough memory at render admission. */
export const memoryError = (message: string): OxtropeError => new OxtropeError("OX_MEMORY", `memory: ${message}`);
/** `PipelineError::Io` (`I/O: {path}`) from the runtime's own file writes. */
export const ioError = (path: string, detail: string): OxtropeError => new OxtropeError("OX_IO", `I/O: ${path}: ${detail}`);

/**
 * A `fetch` refusal: a `TypeError`, as Fetch requires for a network error, carrying the OX code in `.code`, from which
 * `exitCodeOf` reads the exit code.
 */
export const fetchError = (code: ErrorCode, message: string, cause?: unknown): TypeError & { readonly code: ErrorCode } =>
  Object.assign(new TypeError(message, cause === undefined ? undefined : { cause }), { code });

// Exit code of each `OX_*` code. A test in oxtrope-core (`src/error.rs`) compares this table with
// `PipelineError::exit_code()` for every variant, so keep one `OX_<KIND>: <code>,` entry per line.
export const EXIT_CODES = {
  OX_SCENE: 1,
  OX_USAGE: 2,
  OX_GPU: 3,
  OX_ENCODER: 4,
  OX_IO: 4,
  OX_MEMORY: 5,
  OX_INTERNAL: 6,
  OX_SIGINT: 130,
  OX_SIGTERM: 143,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;

const isErrorCode = (code: unknown): code is ErrorCode => typeof code === "string" && Object.hasOwn(EXIT_CODES, code);

/** The process exit code for an error: `EXIT_CODES[err.code] ?? 1` (a JS exception without `OX_` = `Scene`). */
export const exitCodeOf = (err: unknown): number => {
  const code: unknown = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return isErrorCode(code) ? EXIT_CODES[code] : 1;
};

/** The `PipelineError` variant of each `OX_*` code, for the error line. */
const VARIANTS: Readonly<Record<ErrorCode, string>> = {
  OX_SCENE: "Scene",
  OX_USAGE: "Usage",
  OX_GPU: "Gpu",
  OX_ENCODER: "Encoder",
  OX_IO: "Io",
  OX_MEMORY: "Memory",
  OX_INTERNAL: "Internal",
  OX_SIGINT: "Signal",
  OX_SIGTERM: "Signal",
};

const frames = new WeakMap<object, number>();

/** Host only: the frame an error happened in, unless it already has one (the first frame wins). */
export function setErrorFrame(err: unknown, frame: number): void {
  if (typeof err === "object" && err !== null && !frames.has(err)) frames.set(err, frame);
}

/** The context the addon appends to its messages: `ErrorContext`'s Display, `-` for unknown. */
const NATIVE_CONTEXT = / \(frame (\d+|-), stage (\d+|-), layer (\d+|-)\)$/;

/**
 * The one error line: `oxtrope: <code> <what> (variant, frame, stage, layer)`, `-` for an unknown part. `code` is the
 * exit code; a message's further lines (a transform code frame) follow on their own lines. The stack is not part of it:
 * the host writes it separately at `--log=verbose`.
 */
export function errorLines(err: unknown): string {
  const code = exitCodeOf(err);
  const thrown: unknown = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  const variant = isErrorCode(thrown) ? VARIANTS[thrown] : "Scene";
  const message = err instanceof Error ? err.message : String(err);
  const [first = "", ...rest] = message.split("\n");
  let what = first;
  let frame = typeof err === "object" && err !== null ? frames.get(err) : undefined;
  let stage: string | undefined;
  let layer: string | undefined;
  const native = NATIVE_CONTEXT.exec(what);
  if (native !== null) {
    what = what.slice(0, native.index);
    if (native[1] !== "-") frame = Number(native[1]);
    if (native[2] !== "-") stage = native[2];
    if (native[3] !== "-") layer = native[3];
  }
  const part = (v: number | string | undefined): string => (v === undefined ? "-" : String(v));
  let out = `oxtrope: ${String(code)} ${what} (${variant}, frame ${part(frame)}, stage ${part(stage)}, layer ${part(layer)})\n`;
  for (const line of rest) out += `  ${line}\n`;
  return out;
}
