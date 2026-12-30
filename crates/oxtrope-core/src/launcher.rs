//! The end of the launcher (`oxtrope`), which starts every command as a child process: a child must
//! not run on alone, holding the render lock with nobody left to stop it. A native thread waits for
//! the launcher's end, so it is seen also while JS or a native call never returns; a process that
//! the launcher did not start has no such thread.

use std::time::Duration;

use crate::macos::parent::{ParentWatch, exit_now};
use crate::{PipelineError, SIGTERM, catch_panic, log};

/// The launcher's pid, in the environment of the processes it starts.
pub const LAUNCHER_PID: &str = "OXTROPE_LAUNCHER_PID";

/// How long the process may take to end after its launcher did; then it ends without cleanup.
const GRACE: Duration = Duration::from_secs(10);

/// Starts the watch on the launcher `pid`, the parent of this process. Once it has ended (also when
/// it had before this call) `stop` runs, on a thread of its own, and a process that is still there
/// 10 s later ends with `_exit(143)`.
pub fn watch(pid: u32, stop: impl FnOnce() + Send + 'static) -> Result<(), PipelineError> {
    let failed = |e: std::io::Error| PipelineError::internal(format!("launcher watch: {e}"));
    let pid = i32::try_from(pid)
        .ok()
        .filter(|&pid| pid > 0)
        .ok_or_else(|| PipelineError::usage(format!("launcher watch: no process {pid}")))?;
    let parent = ParentWatch::new(pid).map_err(failed)?;
    std::thread::Builder::new()
        .name("oxtrope-launcher".into())
        .spawn(move || {
            if let Err(e) = catch_panic(|| parent.wait()).and_then(|ended| ended.map_err(failed)) {
                log::info(&format!("oxtrope: {e}"));
                return;
            }
            // Not on this thread: a `stop` that blocks (a log line into a full pipe) must not keep
            // the process alive.
            let stopping = std::thread::Builder::new()
                .name("oxtrope-stop".into())
                .spawn(move || {
                    if let Err(e) = catch_panic(stop) {
                        log::info(&format!("oxtrope: launcher watch: {e}"));
                    }
                });
            if stopping.is_ok() {
                std::thread::sleep(GRACE);
            }
            exit_now(128 + SIGTERM);
        })
        .map_err(failed)?;
    Ok(())
}

/// For a binary without signal handling: ends it with its launcher, if one started it
/// ([`LAUNCHER_PID`]), as `SIGTERM` would.
pub fn end_with_launcher() -> Result<(), PipelineError> {
    let Some(pid) = std::env::var_os(LAUNCHER_PID) else {
        return Ok(());
    };
    let pid = pid
        .to_str()
        .and_then(|p| p.parse().ok())
        .ok_or_else(|| PipelineError::usage(format!("{LAUNCHER_PID} is not a process id")))?;
    watch(pid, || exit_now(128 + SIGTERM))
}
