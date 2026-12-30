// One list of `asset://` addresses run through every reader:
// `fetch` (packages/runtime/test/shims.test.ts) and the packet's image sources, `Sprite` `src` and SVG
// `<image href>` in a still (packages/cli/test/still.test.ts). Each public dir has `img/quad.png` and, made by the
// test, `img/locked.png` that the process cannot read. `expect`: the file `quad.png`, or the exit code.
export interface AssetUrlVector {
  readonly url: string;
  readonly expect: "quad" | 1 | 4;
}

export const ASSET_URL_VECTORS: readonly AssetUrlVector[] = [
  { url: "asset://img/quad.png", expect: "quad" },
  // WHATWG URL: dot segments, `%2e` segments, the fragment, tabs and newlines.
  { url: "asset://img/x/../quad.png", expect: "quad" },
  { url: "asset://img/x/%2E%2e/quad.png", expect: "quad" },
  { url: "asset://img/quad.png#frag", expect: "quad" },
  { url: "asset://img/qu\tad.png", expect: "quad" },
  { url: "asset://img/qu\nad.png", expect: "quad" },
  // Not a supported address = code 1 everywhere: another scheme, `asset:` without `//`,
  // leading or trailing spaces.
  { url: "https://example.com/img/quad.png", expect: 1 },
  { url: "asset:img/quad.png", expect: 1 },
  { url: "asset:/img/quad.png", expect: 1 },
  { url: " asset://img/quad.png", expect: 1 },
  { url: "asset://img/quad.png ", expect: 1 },
  // Missing, a directory, a file as a parent = Scene; a path outside the library = Scene.
  { url: "asset://img/missing.png", expect: 1 },
  { url: "asset://img", expect: 1 },
  { url: "asset://img/quad.png/x", expect: 1 },
  { url: "asset://../outside.png", expect: 1 },
  // Any other read error = Io (root can read it: the tests expect "quad" then).
  { url: "asset://img/locked.png", expect: 4 },
];
