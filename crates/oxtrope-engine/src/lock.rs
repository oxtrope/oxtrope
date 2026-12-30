//! The render lock: one video render with a GPU at a time per machine slot. `flock` on
//! `~/Library/Caches/oxtrope/render.lock.<i>`, `i < renderSlots`, opened with `O_CLOEXEC`; `still`
//! and `run --gpu=none` take none. A render that finds every slot taken waits for one,
//! interruptibly: a signal, the launcher's end or another session error ends the wait with the
//! sticky error.

use std::fs::{File, OpenOptions};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use oxtrope_core::temp::io_error;
use oxtrope_core::{PipelineError, StickyError, log};

/// How often a waiting render tries the slots again.
const POLL: Duration = Duration::from_millis(50);

/// A held slot; dropping it closes the file, which releases the `flock`.
#[derive(Debug)]
pub struct RenderLock {
    _file: File,
    path: PathBuf,
}

impl RenderLock {
    /// The slot's lock file.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// `~/Library/Caches/oxtrope`.
pub fn default_dir() -> Result<PathBuf, PipelineError> {
    let home = std::env::var_os("HOME")
        .filter(|h| !h.is_empty())
        .ok_or_else(|| PipelineError::usage("HOME is not set: no place for the render lock"))?;
    Ok(PathBuf::from(home).join("Library/Caches/oxtrope"))
}

/// Takes the first free slot of `slots` (≥ 1) in `dir`, waiting while all are taken; the wait
/// ends early with the sticky error (a signal). One info line says that it waits.
pub fn acquire(dir: &Path, slots: u32, sticky: &StickyError) -> Result<RenderLock, PipelineError> {
    if slots == 0 {
        return Err(PipelineError::usage("renderSlots must be ≥ 1"));
    }
    std::fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
    let shutdown = sticky.shutdown();
    let mut said = false;
    loop {
        for i in 0..slots {
            let path = dir.join(format!("render.lock.{i}"));
            let file = OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .custom_flags(libc::O_CLOEXEC)
                .open(&path)
                .map_err(|e| io_error(&path, e))?;
            // SAFETY: a valid open descriptor owned by `file`.
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
                return Ok(RenderLock { _file: file, path });
            }
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EWOULDBLOCK) {
                return Err(io_error(&path, err));
            }
        }
        if !said {
            said = true;
            log::info(&format!(
                "oxtrope: waiting for the render lock ({slots} slot{} in {})",
                if slots == 1 { "" } else { "s" },
                dir.display()
            ));
        }
        if shutdown.recv_timeout(POLL).is_err() && sticky.get().is_some() {
            return Err(crate::pipeline::same_kind(
                sticky.get().expect("checked above"),
            ));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Instant;

    use super::*;

    fn dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ox-lock-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    /// A second render waits until the first lets go; with two slots both run.
    #[test]
    fn a_second_render_waits_for_the_slot() {
        let d = dir("wait");
        let sticky = StickyError::new();
        let first = acquire(&d, 1, &sticky).unwrap();
        assert!(first.path().ends_with("render.lock.0"));
        let d2 = d.clone();
        let t = std::thread::spawn(move || {
            let started = Instant::now();
            let l = acquire(&d2, 1, &StickyError::new()).unwrap();
            (started.elapsed(), l.path().to_path_buf())
        });
        std::thread::sleep(Duration::from_millis(300));
        drop(first);
        let (waited, path) = t.join().unwrap();
        assert!(waited >= Duration::from_millis(250), "{waited:?}");
        assert!(path.ends_with("render.lock.0"));
        let a = acquire(&d, 2, &sticky).unwrap();
        let b = acquire(&d, 2, &sticky).unwrap();
        assert_ne!(a.path(), b.path());
        assert_eq!(acquire(&d, 0, &sticky).unwrap_err().exit_code(), 2);
    }

    /// A signal during the wait ends it with the signal's code.
    #[test]
    fn a_signal_ends_the_wait() {
        let d = dir("signal");
        let held = acquire(&d, 1, &StickyError::new()).unwrap();
        let sticky = Arc::new(StickyError::new());
        let s2 = Arc::clone(&sticky);
        let t = std::thread::spawn(move || acquire(&d, 1, &s2));
        std::thread::sleep(Duration::from_millis(150));
        sticky.record(PipelineError::Signal { signo: 2 });
        let err = t.join().unwrap().unwrap_err();
        assert_eq!(err.exit_code(), 130);
        drop(held);
    }
}
