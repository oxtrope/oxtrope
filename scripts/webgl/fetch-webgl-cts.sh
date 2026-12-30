#!/usr/bin/env bash
# Fetches the Khronos WebGL repository (the WebGL2 Conformance Test Suite, the IDL and the extension specs) at the
# revision of scripts/webgl/webgl-cts.json into ~/.cache/oxtrope-webgl-cts/<commit> (outside the repo, like the ANGLE
# working path). Only the paths of the pin are checked out (sparse, no history). The CTS subset test
# (packages/runtime/test/webgl-cts/suite.ts, run by webgl-cts-<n>.test.ts) and scripts/webgl/gen-webgl-idl.mjs read it there.
#
#   scripts/webgl/fetch-webgl-cts.sh
set -euo pipefail
cd "$(dirname "$0")"
pin=webgl-cts.json
repo=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["repository"])' "$pin")
commit=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["commit"])' "$pin")
paths=$(python3 -I -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1]))["paths"]))' "$pin")
dest="${OXTROPE_WEBGL_CTS:-$HOME/.cache/oxtrope-webgl-cts/$commit}"
if [ -d "$dest/.git" ] && [ "$(git -C "$dest" rev-parse HEAD)" = "$commit" ]; then
  echo "webgl-cts: $dest is at $commit"
  exit 0
fi
rm -rf "$dest.tmp"
git init -q "$dest.tmp"
git -C "$dest.tmp" remote add origin "$repo"
git -C "$dest.tmp" config core.sparseCheckout true
printf '%s\n' "$paths" > "$dest.tmp/.git/info/sparse-checkout"
git -C "$dest.tmp" fetch -q --depth 1 --filter=blob:none origin "$commit"
git -C "$dest.tmp" checkout -q FETCH_HEAD
[ "$(git -C "$dest.tmp" rev-parse HEAD)" = "$commit" ] || { echo "webgl-cts: fetched the wrong commit" >&2; exit 1; }
rm -rf "$dest"
mv "$dest.tmp" "$dest"
echo "webgl-cts: $dest at $commit"
