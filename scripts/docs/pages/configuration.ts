/**
 * The optional file `oxtrope.config.json` in the folder the commands are run in. Without it the public folder is `public`
 * there, which may be missing, and the project has no stores. The flags of the commands, such as `--quality`, do not go
 * here: keep them in a script of `package.json`.
 *
 * @module
 */
export type { ConfigFile, ConfigOverlay, ConfigStore } from "../../../packages/runtime/src/node/config.ts";
