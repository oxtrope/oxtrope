#!/usr/bin/env bash
# Builds ANGLE (Metal backend only) for aarch64-apple-darwin into vendor/angle/aarch64-apple-darwin/:
#
#   scripts/webgl/build-angle.sh            fetch if needed, build, install the dylibs, write the notices and the record
#   scripts/webgl/build-angle.sh --verify   rebuild from a clean out directory and compare with the record; changes nothing
#
# The pin (the ANGLE revision, the depot_tools commit, the Oxtrope patches with their SHA-256) is read from the
# record, vendor/angle/BUILD.json; the build writes the rest of it (Xcode/SDK, DEPS, the SHA-256 of
# `gclient revinfo --actual`, toolchain, the SHA-256 and exports of each dylib). Binaries never enter git:
# vendor/angle/aarch64-apple-darwin/ is ignored (.gitignore). The license notices go to the platform package
# (packages/runtime/npm/darwin-arm64/angle.NOTICES.txt).
#
# Patches: each file the record's `patches` lists (vendor/angle/patches/, SHA-256 checked) is applied to the ANGLE
# checkout with `git apply` after the clean-checkout check and taken off again when the script ends, so the checkout
# stays at the pin between runs (a patch left on by an interrupted run is taken off before the check).
#
# Reproducibility: a fixed working path (WORK below, the same on every run), a clean out directory, `symbol_level = 0`,
# `ZERO_AR_DATE=1` (also set by ANGLE's linker driver), and lld, whose output is reproducible by default (`-reproducible`
# is its default behavior; ANGLE's GN build has no argument to add linker flags). --verify checks that each
# installed dylib is the recorded file (SHA-256) and that the rebuilt one equals it byte for byte, load commands
# included, once both are signed by this macOS's codesign: its signature bytes, and the __LINKEDIT size it leaves even
# when the signature is removed, depend on the macOS version (27.3.1 writes others than 26.6.2). The exported symbols
# (nm) are checked against the record.
#
# Environment: full Xcode (`xcode-select -p` inside an Xcode.app) with the Metal toolchain. OXTROPE_ANGLE_JOBS caps
# ninja's jobs (default 8).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
RECORD="$REPO/vendor/angle/BUILD.json"
DEST="$REPO/vendor/angle/aarch64-apple-darwin"
NOTICES="$REPO/packages/runtime/npm/darwin-arm64/angle.NOTICES.txt"
# The fixed working path (recorded in BUILD.json as `working_path`). It and OUT_REL keep the engine's old name: the
# recorded build was made there, and --verify compares with it.
WORK_RECORDED="~/.cache/bareframe-angle"
WORK="$HOME/.cache/bareframe-angle"
DEPOT="$WORK/depot_tools"
SRC="$WORK/angle"
OUT_REL="out/bareframe-mac"
OUT="$SRC/$OUT_REL"
JOBS="${OXTROPE_ANGLE_JOBS:-8}"
LIBS=(libEGL.dylib libGLESv2.dylib)
TARGETS=(//:libEGL //:libGLESv2)

die() { echo "build-angle: $*" >&2; exit 1; }
log() { echo "build-angle: $*" >&2; }

MODE=build
case "${1:-}" in
  "") ;;
  --verify) MODE=verify ;;
  *) die "unknown argument: $1 (usage: scripts/webgl/build-angle.sh [--verify])" ;;
esac
[ $# -le 1 ] || die "one argument at most"

# The GN profile for macOS, plus the reproducibility and build-tool arguments of this script.
GN_ARGS='target_os = "mac"
target_cpu = "arm64"
mac_deployment_target = "14.0"
is_debug = false
is_component_build = false
angle_enable_metal = true
angle_enable_gl = false
angle_enable_vulkan = false
angle_enable_null = false
angle_enable_d3d11 = false
angle_enable_wgpu = false
angle_enable_swiftshader = false
angle_build_tests = false
symbol_level = 0
use_siso = false'

# A field of the record by its `/`-separated path.
json() { python3 -I -c "import json,sys; d=json.load(open(sys.argv[1])); [d:=d[k] for k in sys.argv[2].split('/')]; print(d)" "$RECORD" "$1"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

[ -f "$RECORD" ] || die "no record at $RECORD"
REVISION="$(json angle/revision)"
ANGLE_URL="$(json angle/repository)"
DEPOT_COMMIT="$(json depot_tools/commit)"
DEPOT_URL="$(json depot_tools/repository)"
[[ "$REVISION" =~ ^[0-9a-f]{40}$ ]] || die "angle.revision in $RECORD is not a commit: $REVISION"
[ "$(json working_path)" = "$WORK_RECORDED" ] || die "working_path in $RECORD is not $WORK_RECORDED"
# The patches, in order: one `<file>\t<sha256>` line each, the file relative to vendor/angle.
PATCHES="$(python3 -I -c "import json,sys; [print(p['file'] + '\t' + p['sha256']) for p in json.load(open(sys.argv[1])).get('patches', [])]" "$RECORD")"
PATCH_FILES=()
while IFS=$'\t' read -r file want; do
  [ -n "$file" ] || continue
  [[ "$file" =~ ^patches/[0-9]{4}-[a-z0-9-]+\.patch$ ]] || die "patch $file in $RECORD is not patches/NNNN-<name>.patch"
  f="$REPO/vendor/angle/$file"
  [ -f "$f" ] || die "patch $file in $RECORD is missing"
  [ "$(sha "$f")" = "$want" ] || die "patch $file has SHA-256 $(sha "$f"), the record has $want"
  PATCH_FILES+=("$f")
done <<< "$PATCHES"
# Takes the patches off the checkout, last first, each only if it is on.
unpatch() {
  local i
  for (( i=${#PATCH_FILES[@]}-1; i>=0; i-- )); do
    if git -C "$SRC" apply -R --check "${PATCH_FILES[$i]}" 2>/dev/null; then git -C "$SRC" apply -R "${PATCH_FILES[$i]}"; fi
  done
}

# --- Environment: full Xcode, its SDK and the Metal toolchain ---------------------------------------------------------
DEVDIR="$(xcode-select -p)"
[[ "$DEVDIR" == *.app/Contents/Developer ]] || die "full Xcode is needed (xcode-select -p = $DEVDIR)"
xcrun -sdk macosx metal --version >/dev/null 2>&1 || die "the Metal toolchain is missing (xcodebuild -downloadComponent MetalToolchain)"
XCODE_VERSION="$(xcodebuild -version | sed -n 's/^Xcode //p')"
XCODE_BUILD="$(xcodebuild -version | sed -n 's/^Build version //p')"
SDK_VERSION="$(xcrun --sdk macosx --show-sdk-version)"
SDK_BUILD="$(xcrun --sdk macosx --show-sdk-build-version)"
if [ "$MODE" = verify ]; then
  for pair in "xcode/version:$XCODE_VERSION" "xcode/build:$XCODE_BUILD" "xcode/sdk_version:$SDK_VERSION" "xcode/sdk_build:$SDK_BUILD"; do
    key="${pair%%:*}"; have="${pair#*:}"; want="$(json "$key")"
    [ "$have" = "$want" ] || die "--verify needs the recorded SDK environment: $key is $have, the record has $want"
  done
fi

# --- Fetch: depot_tools and ANGLE at the pin (a missing or other checkout only) ---------------------------------------
mkdir -p "$WORK"
if [ ! -d "$DEPOT/.git" ]; then
  log "fetching depot_tools $DEPOT_COMMIT"
  git init -q "$DEPOT"
  git -C "$DEPOT" remote add origin "$DEPOT_URL"
  git -C "$DEPOT" fetch -q --depth 1 origin "$DEPOT_COMMIT"
  git -C "$DEPOT" checkout -q FETCH_HEAD
fi
[ "$(git -C "$DEPOT" rev-parse HEAD)" = "$DEPOT_COMMIT" ] ||
  die "$DEPOT is at $(git -C "$DEPOT" rev-parse HEAD), the record pins $DEPOT_COMMIT"
export PATH="$DEPOT:$PATH" DEPOT_TOOLS_UPDATE=0 DEPOT_TOOLS_METRICS=0

STAMP="$SRC/.bareframe-synced"
# Patches left on by an interrupted run come off first, so the checkout is the pin for the sync and the check below.
if [ -d "$SRC/.git" ] && [ ${#PATCH_FILES[@]} -gt 0 ]; then unpatch; fi
if [ ! -d "$SRC/.git" ]; then
  git init -q "$SRC"
  git -C "$SRC" remote add origin "$ANGLE_URL"
fi
if [ "$(git -C "$SRC" rev-parse -q --verify HEAD || true)" != "$REVISION" ] || [ "$(cat "$STAMP" 2>/dev/null || true)" != "$REVISION" ]; then
  [ "$MODE" = build ] || die "--verify needs the checkout at $REVISION: run scripts/webgl/build-angle.sh first"
  log "fetching ANGLE $REVISION and its DEPS (gclient sync)"
  rm -f "$STAMP"
  git -C "$SRC" fetch -q --depth 1 origin "$REVISION"
  git -C "$SRC" checkout -q FETCH_HEAD
  [ -f "$SRC/.gclient" ] || (cd "$SRC" && python3 scripts/bootstrap.py)
  (cd "$SRC" && gclient sync --no-history --shallow -j 8)
  echo "$REVISION" > "$STAMP"
fi
# The synced repositories as they are on disk (`gclient revinfo --actual`: each git dependency at its HEAD, each CIPD
# package at its instance): its SHA-256 goes into the record and --verify compares it. Every git checkout among them,
# ANGLE's included, must have no local changes to tracked files.
REVINFO="$(cd "$SRC" && gclient revinfo --actual)"
REVINFO_SHA="$(printf '%s\n' "$REVINFO" | shasum -a 256 | cut -d' ' -f1)"
dirty=""
while IFS= read -r line; do
  case "$line" in *chrome-infra-packages.appspot.com*) continue ;; esac
  dep="${line%%: *}"
  [ -e "$SRC/$dep/.git" ] || continue # a Google Storage object (the clang build, ...): its revision is in the line
  changes="$(git -C "$SRC/$dep" status --porcelain --untracked-files=no --ignore-submodules=all)"
  [ -z "$changes" ] || dirty="$dirty $dep"
done <<< "$REVINFO"
[ -z "$dirty" ] || die "local changes in the synced repositories:$dirty"
if [ "$MODE" = verify ] && [ "$REVINFO_SHA" != "$(json deps/revinfo_sha256)" ]; then
  die "--verify needs the recorded checkout: gclient revinfo --actual has SHA-256 $REVINFO_SHA, the record has $(json deps/revinfo_sha256)"
fi

# --- Patches: on for the build, off again when the script ends ---------------------------------------------------------
STAGE=""
cleanup() {
  [ ${#PATCH_FILES[@]} -eq 0 ] || unpatch
  [ -z "$STAGE" ] || rm -rf "$STAGE"
}
trap cleanup EXIT
for f in ${PATCH_FILES[@]+"${PATCH_FILES[@]}"}; do
  log "applying $(basename "$f")"
  git -C "$SRC" apply "$f" || die "$f does not apply to ANGLE $REVISION"
done

# --- Build: a clean out directory at the fixed path --------------------------------------------------------------------
export ZERO_AR_DATE=1
rm -rf "$OUT"
mkdir -p "$OUT"
printf '%s\n' "$GN_ARGS" > "$OUT/args.gn"
log "gn gen $OUT_REL; ninja -j $JOBS ${LIBS[*]}"
START=$(date +%s)
(cd "$SRC" && buildtools/mac/gn gen "$OUT_REL" --ide=json --json-file-name=project.json >/dev/null)
(cd "$SRC" && third_party/ninja/ninja -C "$OUT_REL" -j "$JOBS" libEGL libGLESv2)
BUILD_SECONDS=$(( $(date +%s) - START ))

# --- Install names, signature ------------------------------------------------------------------------------------------
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/oxtrope-angle.XXXXXX")"
for lib in "${LIBS[@]}"; do
  cp "$OUT/$lib" "$STAGE/$lib"
  chmod 755 "$STAGE/$lib"
  install_name_tool -id "@loader_path/$lib" "$STAGE/$lib" 2>/dev/null
  # A dependency on the other ANGLE dylib goes through @loader_path (no DYLD_LIBRARY_PATH). At this revision libEGL
  # does not link libGLESv2: it opens it at run time from its own directory (ANGLE's SearchType::ModuleDir).
  for dep in $(otool -L "$STAGE/$lib" | tail -n +3 | awk '{print $1}'); do
    case "$(basename "$dep")" in
      libEGL.dylib|libGLESv2.dylib) install_name_tool -change "$dep" "@loader_path/$(basename "$dep")" "$STAGE/$lib" 2>/dev/null ;;
    esac
  done
  codesign --force --sign - "$STAGE/$lib" 2>/dev/null # the last step on the binary
  codesign --verify --strict "$STAGE/$lib"
done

# Checks of a staged dylib: its id, dependencies only on the other ANGLE dylib or the system, a valid signature.
check_dylib() {
  local f="$1" lib; lib="$(basename "$1")"
  [ "$(otool -D "$f" | tail -n 1)" = "@loader_path/$lib" ] || die "$f: install name is not @loader_path/$lib"
  for dep in $(otool -L "$f" | tail -n +3 | awk '{print $1}'); do
    case "$dep" in
      /System/Library/*|/usr/lib/*|@loader_path/libEGL.dylib|@loader_path/libGLESv2.dylib) ;;
      *) die "$f depends on $dep" ;;
    esac
  done
  codesign --verify --strict "$f" || die "$f: codesign --verify --strict failed"
}
unsigned_sha() { local t; t="$STAGE/unsigned-$(basename "$1")"; cp "$1" "$t"; codesign --remove-signature "$t"; sha "$t"; }
exports() { nm -gUj "$1" | LC_ALL=C sort; }
exports_sha() { exports "$1" | shasum -a 256 | cut -d' ' -f1; }

for lib in "${LIBS[@]}"; do check_dylib "$STAGE/$lib"; done

if [ "$MODE" = verify ]; then
  fail=0
  for lib in "${LIBS[@]}"; do
    s="$STAGE/$lib"; d="$DEST/$lib"; key="artifacts/$lib"
    [ -f "$d" ] || die "$d is missing: run scripts/webgl/build-angle.sh"
    check_dylib "$d"
    [ "$(sha "$d")" = "$(json "$key/sha256")" ] || { log "$d is not the recorded file"; fail=1; }
    n="$STAGE/resigned/$lib" # the same file name: codesign takes the identifier from it
    mkdir -p "$STAGE/resigned"
    cp "$d" "$n"
    codesign --force --sign - "$n" 2>/dev/null
    if cmp -s "$s" "$n"; then log "$lib ok (signed here: $(sha "$s"))"; else log "$lib differs: rebuilt $(sha "$s"), $d signed here $(sha "$n")"; fail=1; fi
    [ "$(exports_sha "$s")" = "$(json "$key/exports_sha256")" ] || { log "$lib: exported symbols differ from the record"; fail=1; }
  done
  python3 -I "$REPO/scripts/webgl/angle-notices.py" "$SRC" "$OUT" "$REVISION" "${TARGETS[@]}" > "$STAGE/notices.txt"
  cmp -s "$STAGE/notices.txt" "$NOTICES" || { log "$NOTICES is not current"; fail=1; }
  [ "$fail" = 0 ] || die "--verify failed"
  log "--verify ok: the rebuild matches $RECORD ($BUILD_SECONDS s)"
  exit 0
fi

# --- Install and record ------------------------------------------------------------------------------------------------
python3 -I "$REPO/scripts/webgl/angle-notices.py" "$SRC" "$OUT" "$REVISION" "${TARGETS[@]}" > "$STAGE/notices.txt"
rm -rf "$DEST"
mkdir -p "$DEST"
for lib in "${LIBS[@]}"; do cp "$STAGE/$lib" "$DEST/$lib"; done
cp "$STAGE/notices.txt" "$NOTICES"

# Every value is computed first, so `set -e` stops on a failed command; the writer takes them from its environment.
OX_DEPS_SHA="$(sha "$SRC/DEPS")"
OX_DEPS_DEPOT="$(git -C "$SRC/third_party/depot_tools" rev-parse HEAD)"
OX_CLANG="$(cat "$SRC/third_party/llvm-build/Release+Asserts/cr_build_revision")"
OX_GN="$(cd "$SRC" && buildtools/mac/gn --version)"
OX_NINJA="$(cd "$SRC" && third_party/ninja/ninja --version)"
OX_NOTICES_SHA="$(sha "$NOTICES")"
: > "$STAGE/artifacts.tsv"
for lib in "${LIBS[@]}"; do
  a_sha="$(sha "$DEST/$lib")"
  a_unsigned="$(unsigned_sha "$DEST/$lib")"
  a_exports_sha="$(exports_sha "$DEST/$lib")"
  a_exports="$(exports "$DEST/$lib" | wc -l | tr -d ' ')"
  a_bytes="$(stat -f %z "$DEST/$lib")"
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$lib" "$a_sha" "$a_unsigned" "$a_exports_sha" "$a_exports" "$a_bytes" >> "$STAGE/artifacts.tsv"
done
export OX_XCODE_VERSION="$XCODE_VERSION" OX_XCODE_BUILD="$XCODE_BUILD" OX_SDK_VERSION="$SDK_VERSION" OX_SDK_BUILD="$SDK_BUILD" \
  OX_DEPS_SHA OX_DEPS_DEPOT OX_REVINFO_SHA="$REVINFO_SHA" OX_CLANG OX_GN OX_NINJA OX_GN_ARGS="$GN_ARGS" \
  OX_OUT_DIR="angle/$OUT_REL" OX_NOTICES_SHA
python3 -I - "$RECORD" "$STAGE/artifacts.tsv" <<'EOF'
import json, os, sys
path, tsv = sys.argv[1], sys.argv[2]
e = os.environ
d = json.load(open(path))
d["xcode"] = {"version": e["OX_XCODE_VERSION"], "build": e["OX_XCODE_BUILD"], "sdk_version": e["OX_SDK_VERSION"], "sdk_build": e["OX_SDK_BUILD"]}
d["deps"] = {"deps_sha256": e["OX_DEPS_SHA"], "revinfo_sha256": e["OX_REVINFO_SHA"], "depot_tools": e["OX_DEPS_DEPOT"],
             "clang": e["OX_CLANG"], "gn": e["OX_GN"], "ninja": e["OX_NINJA"]}
d["gn_args"] = e["OX_GN_ARGS"].splitlines()
d["env"] = {"ZERO_AR_DATE": "1"}
d["out_dir"] = e["OX_OUT_DIR"]
d["artifacts"] = {}
for line in open(tsv).read().splitlines():
    lib, sha, unsigned, exports_sha, exports, size = line.split("\t")
    d["artifacts"][lib] = {"sha256": sha, "sha256_unsigned": unsigned, "exports_sha256": exports_sha, "exports": int(exports), "bytes": int(size)}
d["notices_sha256"] = e["OX_NOTICES_SHA"]
for k, v in [*d["xcode"].items(), *d["deps"].items()]:
    if not v:
        sys.exit(f"build-angle: empty record field {k}")
with open(path, "w") as f:
    json.dump(d, f, indent=2)
    f.write("\n")
EOF
log "installed ${LIBS[*]} into $DEST; record $RECORD ($BUILD_SECONDS s)"
