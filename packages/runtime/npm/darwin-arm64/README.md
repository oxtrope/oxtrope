# `@oxtrope/runtime-darwin-arm64`

The `aarch64-apple-darwin` binaries of `@oxtrope/runtime`, installed as its optional dependency. The license notices of the Rust crates linked into the addon are in `oxtrope.NOTICES.txt` (written from `Cargo.lock` by [`scripts/release/rust-notices.mjs`](https://github.com/oxtrope/oxtrope/blob/main/scripts/release/rust-notices.mjs)).

It also carries the vendored `skia-canvas` binary (`skia-canvas.darwin-arm64.node`, pinned in [`scripts/skia-canvas.json`](https://github.com/oxtrope/oxtrope/blob/main/packages/runtime/scripts/skia-canvas.json)) and its license notices, `skia-canvas.NOTICES.txt` (written by [`scripts/skia-canvas-notices.mjs`](https://github.com/oxtrope/oxtrope/blob/main/packages/runtime/scripts/skia-canvas-notices.mjs)).

The ANGLE dylibs, `libEGL.dylib` and `libGLESv2.dylib` (Metal backend only), are built by [`scripts/webgl/build-angle.sh`](https://github.com/oxtrope/oxtrope/blob/main/scripts/webgl/build-angle.sh) at the revision of its record, [`vendor/angle/BUILD.json`](https://github.com/oxtrope/oxtrope/blob/main/vendor/angle/BUILD.json); their license notices are in `angle.NOTICES.txt` (written by the same script).
