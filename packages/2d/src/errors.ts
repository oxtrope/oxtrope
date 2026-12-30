// Errors of the 2D primitives with their `OX_*` code: `OX_SCENE` (exit code 1, a scene error such as a nested `<Shot>`
// or an unsupported SVG input) and `OX_USAGE` (exit code 2, such as a clip in a rotated group). The package does not
// depend on the runtime, so it has its own error class; the runtime reads `code`.

export type PrimitiveErrorCode = "OX_SCENE" | "OX_USAGE";

export class PrimitiveError extends Error {
  readonly code: PrimitiveErrorCode;
  constructor(code: PrimitiveErrorCode, message: string) {
    super(message);
    this.name = "OxtropeError";
    this.code = code;
  }
}

export const sceneError = (message: string): PrimitiveError => new PrimitiveError("OX_SCENE", message);
export const usageError = (message: string): PrimitiveError => new PrimitiveError("OX_USAGE", message);
