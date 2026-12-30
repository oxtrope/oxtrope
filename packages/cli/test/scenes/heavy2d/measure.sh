#!/usr/bin/env bash
# The heavy 2D probe's timing: run it alone on a quiet machine; it is not a test. Writes into <out dir>:
#
#   serialize.json          JS: `buildPacket` per frame (SVG serialization), ./packets.ts
#   packets/<id>.json       the packets the Rust half reads
#   probe.jsonl             Rust: `resvg` per frame on a cache miss; the compositor per frame (CPU encode, GPU, to
#                           completion) for Bgra8 and 420v (`probe_time` in oxtrope-compositor)
#   kernel-time-1080p.txt   the kernel time of the compositor's own 1080p scene (`kernel_time_1080p`)
#   <id>.profile.jsonl      end to end: `oxtrope render --profile` (`js_ms`, `composite_ms`) of 60 frames
#   summary.txt             the medians of all of the above
#
# The JSON and JSONL logs end up gzipped, the packets deleted.
#
# Usage, from anywhere, after `npm run build` (the end-to-end part runs dist/oxtrope.js, or OX_BIN):
#
#   packages/cli/test/scenes/heavy2d/measure.sh <out dir>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../../.." && pwd)
[ $# -eq 1 ] || { sed -n '2,17p' "$0"; exit 2; }
mkdir -p "$1"
out=$(cd "$1" && pwd)
bin=${OX_BIN:-$root/packages/cli/dist/oxtrope.js}
export PATH=/opt/homebrew/opt/rustup/bin:$PATH
cd "$root"

echo "heavy2d: JS serialization" >&2
node --conditions=oxtrope-source "$here/packets.ts" "$out/packets" 60 10 > /dev/null
mv "$out/packets/serialize.json" "$out/serialize.json"

echo "heavy2d: resvg and the compositor" >&2
cargo build -p oxtrope-compositor --release --lib --tests --locked >&2
OX_PROBE_PACKETS="$out/packets" cargo test -p oxtrope-compositor --release --lib --locked probe_time -- \
  --ignored --nocapture --test-threads=1 | sed -n 's/.*PROBE //p' > "$out/probe.jsonl"
cargo test -p oxtrope-compositor --release --lib --locked kernel_time_1080p -- --ignored --nocapture \
  --test-threads=1 | grep '^kernel_time_1080p' > "$out/kernel-time-1080p.txt"

echo "heavy2d: end to end" >&2
for id in Rects RotatedRects Texts Mixed; do
  (cd "$here" && node "$bin" render index.ts "$id" "$out/$id.mp4" --frames=0-59 --profile="$out/$id.profile.jsonl" >&2)
  rm -f "$out/$id.mp4"
done

node - "$out" > "$out/summary.txt" <<'JS'
const { readFileSync } = require("node:fs");
const out = process.argv[2];
const med = (v) => { const s = [...v].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const f = (v) => v.toFixed(3);
const lines = [];
const ser = JSON.parse(readFileSync(`${out}/serialize.json`, "utf8"));
const probe = readFileSync(`${out}/probe.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l));
lines.push("composition   layers svg  serialize_ms resvg_miss_ms | bgra8 gpu/encode/frame ms | nv12 gpu/encode/frame ms | e2e js_ms composite_ms");
for (const p of probe) {
  const id = p.composition;
  const prof = readFileSync(`${out}/${id}.profile.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l)).slice(5);
  const c = (o) => `${f(o.gpu_ms.median)}/${f(o.encode_ms.median)}/${f(o.frame_ms.median)}`;
  lines.push([id.padEnd(13), String(p.layers).padStart(6), String(p.svg_layers).padStart(4), f(ser[id].serialize_ms.median).padStart(12),
    f(p.resvg_ms.median).padStart(13), "|", c(p.compositor.bgra8), "|", c(p.compositor.nv12), "|",
    f(med(prof.map((r) => r.js_ms))), f(med(prof.map((r) => r.composite_ms)))].join(" "));
}
lines.push("", readFileSync(`${out}/kernel-time-1080p.txt`, "utf8").trim());
process.stdout.write(`${lines.join("\n")}\n`);
JS
# The packets are rebuilt by packets.ts; the logs are kept gzipped.
rm -rf "$out/packets"
gzip -9 -n -f "$out"/*.jsonl "$out/serialize.json" "$out/kernel-time-1080p.txt"
cat "$out/summary.txt"
