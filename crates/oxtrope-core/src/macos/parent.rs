//! The end of the parent process: a kqueue process event.

use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::ptr;
use std::time::Duration;

/// A registered watch on the parent process `pid`.
pub(crate) struct ParentWatch {
    pid: libc::pid_t,
    /// `None`: `pid` had ended already.
    queue: Option<OwnedFd>,
}

impl ParentWatch {
    pub(crate) fn new(pid: libc::pid_t) -> io::Result<Self> {
        // SAFETY: `kqueue` takes nothing.
        let fd = unsafe { libc::kqueue() };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a new descriptor that nothing else owns. A kqueue is not inherited by `fork`.
        let queue = unsafe { OwnedFd::from_raw_fd(fd) };
        let ident = usize::try_from(pid).map_err(io::Error::other)?;
        let change = libc::kevent {
            ident,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_ONESHOT,
            fflags: libc::NOTE_EXIT,
            data: 0,
            udata: ptr::null_mut(),
        };
        // SAFETY: one valid change, no room for events, no timeout.
        let rc = unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                &raw const change,
                1,
                ptr::null_mut(),
                0,
                ptr::null(),
            )
        };
        if rc >= 0 {
            return Ok(Self {
                pid,
                queue: Some(queue),
            });
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ESRCH) {
            return Ok(Self { pid, queue: None });
        }
        Err(err)
    }

    /// Blocks until the parent has ended. The parent is asked for only at the start: a debugger
    /// that attaches later becomes the parent, which is no end. It is asked twice, since a process
    /// that is just exiting may take the registration after it has sent its events, and hand its
    /// children on only after that.
    pub(crate) fn wait(self) -> io::Result<()> {
        let Some(queue) = &self.queue else {
            return Ok(());
        };
        for timeout in [Some(Duration::from_secs(1)), None] {
            // SAFETY: `getppid` takes nothing and cannot fail.
            if unsafe { libc::getppid() } != self.pid || wait_event(queue, timeout)? {
                return Ok(());
            }
        }
        Ok(())
    }
}

/// Waits for the queue's event; `false` when `timeout` passed first.
fn wait_event(queue: &OwnedFd, timeout: Option<Duration>) -> io::Result<bool> {
    let timeout = timeout.map(|t| libc::timespec {
        tv_sec: t.as_secs().cast_signed(),
        tv_nsec: t.subsec_nanos().into(),
    });
    let mut event = libc::kevent {
        ident: 0,
        filter: 0,
        flags: 0,
        fflags: 0,
        data: 0,
        udata: ptr::null_mut(),
    };
    loop {
        // SAFETY: no changes, room for one event, and a timeout that is null or outlives the call.
        let n = unsafe {
            libc::kevent(
                queue.as_raw_fd(),
                ptr::null(),
                0,
                &raw mut event,
                1,
                timeout.as_ref().map_or(ptr::null(), ptr::from_ref),
            )
        };
        if n >= 0 {
            return Ok(n > 0);
        }
        let err = io::Error::last_os_error();
        // A signal handler ran on this thread.
        if err.kind() != io::ErrorKind::Interrupted {
            return Err(err);
        }
    }
}

/// Ends the process at once: no `atexit` handler, no destructor.
pub(crate) fn exit_now(code: i32) -> ! {
    // SAFETY: `_exit` has no precondition and does not return.
    unsafe { libc::_exit(code) }
}
