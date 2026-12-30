// Cargo build-script directives go to stdout; they are not logs.
#![allow(clippy::print_stdout)]

use std::path::{Path, PathBuf};
use std::process::Command;

use sha2::{Digest, Sha256};

fn main() {
    napi_build::setup();
    // By default the linker writes the path of the build into the addon, home directory and all.
    println!("cargo:rustc-cdylib-link-arg=-Wl,-install_name,@rpath/oxtrope.node");

    let crate_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("cargo sets it"));
    let repo = crate_dir.join("../..");

    // ABI hash: SHA-256 of the `index.d.ts` napi-rs generates for this crate. `npm run build:native`
    // regenerates the file; a changed signature changes it, and cargo then runs this script again, so the
    // next build embeds the new hash.
    let dts = repo.join("packages/runtime/native/index.d.ts");
    println!("cargo:rerun-if-changed={}", dts.display());
    let abi_hash = match std::fs::read(&dts) {
        Ok(bytes) => hex(&Sha256::digest(&bytes)),
        Err(_) => "unknown".to_owned(),
    };
    println!("cargo:rustc-env=OXTROPE_ABI_HASH={abi_hash}");

    // The ANGLE revision the engine ships (`EngineVersion.angle_revision`): the pin of the build record
    // `vendor/angle/BUILD.json` that `scripts/webgl/build-angle.sh` builds and the release packs.
    let record_path = repo.join("vendor/angle/BUILD.json");
    println!("cargo:rerun-if-changed={}", record_path.display());
    let record: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&record_path).expect("vendor/angle/BUILD.json"))
            .expect("vendor/angle/BUILD.json is JSON");
    let revision = record["angle"]["revision"]
        .as_str()
        .filter(|r| r.len() == 40 && r.bytes().all(|b| b.is_ascii_hexdigit()))
        .expect("vendor/angle/BUILD.json: angle.revision is a full commit hash");
    println!("cargo:rustc-env=OXTROPE_ANGLE_REVISION={revision}");

    // Commit of the build (`EngineVersion.commit`).
    let commit = git(&repo, &["rev-parse", "HEAD"]).unwrap_or_else(|| "unknown".to_owned());
    println!("cargo:rustc-env=OXTROPE_COMMIT={commit}");
    for path in ["HEAD", "packed-refs"] {
        if let Some(p) = git(&repo, &["rev-parse", "--git-path", path]) {
            println!("cargo:rerun-if-changed={}", repo.join(p).display());
        }
    }
    if let Some(head_ref) = git(&repo, &["symbolic-ref", "-q", "HEAD"])
        && let Some(p) = git(&repo, &["rev-parse", "--git-path", &head_ref])
    {
        println!("cargo:rerun-if-changed={}", repo.join(p).display());
    }
}

fn git(repo: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
