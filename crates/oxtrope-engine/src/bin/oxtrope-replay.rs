//! The `oxtrope-replay` binary: `oxtrope replay` runs it as a process, without the addon, and
//! passes its streams and exit code through.
//!
//! ```text
//! oxtrope-replay <record-dir> [--out=<file>]
//! ```
//!
//! Composites the frames of a `--record` recording again (`oxtrope_engine::replay`) into PNGs:
//! `--out` is a PNG path or `{frame}` pattern, relative to the working directory; without it
//! `<record-dir>/replay/{frame}.png`. Nothing on `stdout`. Exit codes: 0, or the error's code; an
//! error is one line on `stderr`, `oxtrope: <code> <what> (<variant>, frame …, stage …, layer …)`,
//! as `errorLines` in `@oxtrope/runtime` writes it; a panic is code 6.

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;

use oxtrope_core::{ErrorContext, PipelineError, catch_panic};

const USAGE: &str = "usage: oxtrope replay <record-dir> [--out=<file>]";

fn parse(args: Vec<OsString>) -> Result<(PathBuf, Option<PathBuf>), PipelineError> {
    let mut dirs = Vec::new();
    let mut out = None;
    for arg in args {
        let text = arg.to_string_lossy();
        if !text.starts_with("--") {
            dirs.push(PathBuf::from(arg));
        } else if let Some(path) = text.strip_prefix("--out=") {
            if path.is_empty() {
                return Err(PipelineError::usage(format!(
                    "--out= needs a file; {USAGE}"
                )));
            }
            if out.replace(PathBuf::from(path)).is_some() {
                return Err(PipelineError::usage("--out given twice"));
            }
        } else {
            let name = text.split('=').next().unwrap_or_default();
            return Err(PipelineError::usage(format!(
                "unknown flag {name}; {USAGE}"
            )));
        }
    }
    let [dir] = <[PathBuf; 1]>::try_from(dirs).map_err(|dirs| {
        PipelineError::usage(format!(
            "expected one recording, got {}; {USAGE}",
            dirs.len()
        ))
    })?;
    Ok((dir, out))
}

fn run(args: Vec<OsString>) -> Result<(), PipelineError> {
    let (dir, out) = parse(args)?;
    let out = out.unwrap_or_else(|| oxtrope_engine::replay::default_out(&dir));
    oxtrope_engine::replay::replay(&dir, &out)?;
    Ok(())
}

/// The error line of a run.
fn error_line(e: &PipelineError) -> String {
    let none = ErrorContext::default();
    let (variant, what, ctx) = match e {
        PipelineError::Scene { ctx, msg } => ("Scene", msg.clone(), ctx),
        PipelineError::Usage { msg } => ("Usage", msg.clone(), &none),
        PipelineError::Gpu { ctx, msg } => ("Gpu", msg.clone(), ctx),
        PipelineError::Encoder { ctx, msg, source } => (
            "Encoder",
            source
                .as_ref()
                .map_or_else(|| msg.clone(), |s| format!("{msg}: {s}")),
            ctx,
        ),
        PipelineError::Io { path, source } => {
            ("Io", format!("{}: {source}", path.display()), &none)
        }
        PipelineError::Memory { msg, .. } => ("Memory", msg.clone(), &none),
        PipelineError::Internal { ctx, msg, .. } => ("Internal", msg.clone(), ctx),
        PipelineError::Signal { signo } => ("Signal", format!("signal {signo}"), &none),
    };
    let part = |v: Option<u32>| v.map_or_else(|| "-".to_owned(), |v| v.to_string());
    format!(
        "oxtrope: {} {what} ({variant}, frame {}, stage {}, layer {})",
        e.exit_code(),
        part(ctx.frame),
        part(ctx.stage_id),
        part(ctx.layer)
    )
}

fn main() -> ExitCode {
    let args = std::env::args_os().skip(1).collect();
    // The panic message reaches the one error line through `catch_panic`.
    oxtrope_core::install_panic_hook();
    match catch_panic(|| {
        oxtrope_core::launcher::end_with_launcher()?;
        run(args)
    })
    .and_then(|r| r)
    {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            oxtrope_core::log::error(&error_line(&e));
            ExitCode::from(u8::try_from(e.exit_code()).unwrap_or(1))
        }
    }
}
