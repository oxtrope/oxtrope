// Cargo build-script directives go to stdout; they are not logs.
#![allow(clippy::print_stdout)]

fn main() {
    // `EngineVersion.platform` starts with the target triple.
    let target = std::env::var("TARGET").expect("cargo sets TARGET");
    println!("cargo:rustc-env=OXTROPE_TARGET={target}");
    // `MTLCreateSystemDefaultDevice` lives in CoreGraphics.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
    }
}
