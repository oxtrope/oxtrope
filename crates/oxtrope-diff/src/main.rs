//! The `oxtrope-diff` binary: `oxtrope diff` runs it as a process, without the addon, and passes
//! its `stdout`, `stderr` and exit code through.
//!
//! ```text
//! oxtrope-diff <a.png> <b.png> [--diff-out=<d.png>] --json
//! ```
//!
//! `<a.png>` is the reference (its 3×3 neighbourhoods bound Δ); metrics: `oxtrope_diff` crate docs.
//! `--json` is required (there is no text output); it prints one JSON line on `stdout`.
//! `--diff-out` writes the `.diff.png` with the pixels over 12 marked, atomically. Exit codes: 0
//! with the metrics whatever they are (the thresholds belong to the caller); 2 for a bad argument,
//! an unreadable or undecodable input, a missing `--json` or different sizes (an image with a side
//! under 8 px is compared, with `"ssim":null`); 4 when `--diff-out` cannot be written; 6 for a
//! panic (`Internal`; the default panic hook is silenced so the error stays one line).
//! An error is one line on `stderr`: `oxtrope: <code> <what> (<variant>, frame -, stage -,
//! layer -)`.

use std::ffi::OsString;
use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

use oxtrope_core::{PipelineError, catch_panic};
use oxtrope_diff::{compare, encode_png, read_png, write_atomic};

const USAGE: &str = "usage: oxtrope diff <a.png> <b.png> [--diff-out=<d.png>] --json";

struct Args {
    a: PathBuf,
    b: PathBuf,
    diff_out: Option<PathBuf>,
}

fn parse(args: Vec<OsString>) -> Result<Args, PipelineError> {
    let mut paths = Vec::new();
    let mut diff_out = None;
    let mut json = false;
    for arg in args {
        let text = arg.to_string_lossy();
        if !text.starts_with("--") {
            paths.push(PathBuf::from(arg));
        } else if text == "--json" {
            if json {
                return Err(PipelineError::usage("--json given twice"));
            }
            json = true;
        } else if let Some(path) = text.strip_prefix("--diff-out=") {
            if path.is_empty() {
                return Err(PipelineError::usage(
                    "--diff-out needs a value: --diff-out=<d.png>",
                ));
            }
            if diff_out.replace(PathBuf::from(path)).is_some() {
                return Err(PipelineError::usage("--diff-out given twice"));
            }
        } else if text == "--diff-out" {
            return Err(PipelineError::usage(
                "--diff-out needs a value: --diff-out=<d.png>",
            ));
        } else {
            let name = text.split('=').next().unwrap_or_default();
            return Err(PipelineError::usage(format!(
                "unknown flag {name}; {USAGE}"
            )));
        }
    }
    let [a, b] = <[PathBuf; 2]>::try_from(paths).map_err(|paths| {
        PipelineError::usage(format!("expected two images, got {}; {USAGE}", paths.len()))
    })?;
    if !json {
        return Err(PipelineError::usage(format!(
            "--json is required: the output is one JSON line; {USAGE}"
        )));
    }
    Ok(Args { a, b, diff_out })
}

fn run(args: Vec<OsString>) -> Result<(), PipelineError> {
    let args = parse(args)?;
    let a = read_png(&args.a)?;
    let b = read_png(&args.b)?;
    let comparison = compare(&a, &b)?;
    if let Some(path) = &args.diff_out {
        let m = &comparison.metrics;
        write_atomic(
            path,
            &encode_png(m.width, m.height, &comparison.diff_image())?,
        )?;
    }
    let out = comparison.metrics.to_json() + "\n";
    // The report is the command's output (data), not a log line.
    #[allow(clippy::disallowed_methods)]
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(out.as_bytes())
        .and_then(|()| stdout.flush())
        .map_err(|source| PipelineError::Io {
            path: PathBuf::from("<stdout>"),
            source,
        })
}

/// The error line, as `errorLines` in `@oxtrope/runtime` writes it.
fn error_line(e: &PipelineError) -> String {
    let (variant, what) = match e {
        PipelineError::Usage { msg } => ("Usage", msg.clone()),
        PipelineError::Io { path, source } => ("Io", format!("{}: {source}", path.display())),
        PipelineError::Internal { msg, .. } => ("Internal", msg.clone()),
        other => ("Internal", other.to_string()),
    };
    format!(
        "oxtrope: {} {what} ({variant}, frame -, stage -, layer -)\n",
        e.exit_code()
    )
}

/// Debug builds only (the integration tests): `OXTROPE_DIFF_TEST_PANIC=1` panics inside the run,
/// to test the exit code 6 path. Release builds have no such switch.
fn test_panic() {
    if cfg!(debug_assertions) && std::env::var_os("OXTROPE_DIFF_TEST_PANIC").is_some() {
        panic!("test panic");
    }
}

fn main() -> ExitCode {
    let args = std::env::args_os().skip(1).collect();
    // Silent: the panic message reaches the one error line through `catch_panic`.
    std::panic::set_hook(Box::new(|_| {}));
    match catch_panic(|| {
        test_panic();
        oxtrope_core::launcher::end_with_launcher()?;
        run(args)
    })
    .and_then(|r| r)
    {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            oxtrope_core::log::error(error_line(&e).trim_end_matches('\n'));
            ExitCode::from(u8::try_from(e.exit_code()).unwrap_or(1))
        }
    }
}
