// Cargo build-script directives go to stdout; they are not logs.
#![allow(clippy::print_stdout)]

use std::path::PathBuf;

/// Embeds the ANGLE build record (`vendor/angle/BUILD.json`): the revision and the SHA-256 of each dylib
/// (`artifacts.<name>.sha256`, the signed file as it ships), which loading checks before it opens a dylib
/// (a mismatch is code 3).
fn main() {
    let crate_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets it"));
    let record_path = crate_dir.join("../../vendor/angle/BUILD.json");
    println!("cargo:rerun-if-changed={}", record_path.display());
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&record_path).expect("vendor/angle/BUILD.json"))
            .expect("vendor/angle/BUILD.json is JSON");
    let revision = record["angle"]["revision"]
        .as_str()
        .filter(|r| r.len() == 40 && r.bytes().all(|b| b.is_ascii_hexdigit()))
        .expect("vendor/angle/BUILD.json: angle.revision is a full commit hash");
    println!("cargo:rustc-env=OXTROPE_ANGLE_REVISION={revision}");
    for (name, var) in [
        ("libEGL.dylib", "OXTROPE_ANGLE_SHA256_EGL"),
        ("libGLESv2.dylib", "OXTROPE_ANGLE_SHA256_GLESV2"),
    ] {
        let sha = record["artifacts"][name]["sha256"]
            .as_str()
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            .unwrap_or_else(|| panic!("vendor/angle/BUILD.json: artifacts.{name}.sha256"));
        println!("cargo:rustc-env={var}={sha}");
    }
}
