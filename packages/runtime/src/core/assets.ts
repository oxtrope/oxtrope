// `staticFile`: a library file's address on the native backend. A pure path function, so it works without a session,
// also during module evaluation.

// Scenes ask for the same few paths thousands of times a frame, so addresses are remembered.

const addresses = new Map<string, string>();
/** Far above the paths a frame uses; at the limit all are forgotten, so a frame sequence cannot fill the memory. */
const MAX_ADDRESSES = 4096;

/**
 * The address of a file of the project, for `Sprite`, `Video`, an SVG `<image>`, a sound track, `fetch` and the loaders of
 * three.js (an HDR image needs its `HDRLoader`). It can be called anywhere; a missing file fails when it is read.
 *
 * @param relPath - The path of the file in the public folder of the project, with `/` between folders: `publicDir` of
 *   `oxtrope.config.json`, or `public` without that file.
 */
export const staticFile = (relPath: string): string => {
  let address = addresses.get(relPath);
  if (address === undefined) {
    address = `asset://${relPath.split("/").map(encodeURIComponent).join("/")}`;
    if (addresses.size >= MAX_ADDRESSES) addresses.clear();
    addresses.set(relPath, address);
  }
  return address;
};
