//! `SIGINT`/`SIGTERM`: `signal-hook` in the addon, no JS handler.
//!
//! The first signal goes to every live session as `PipelineError::Signal` through its sticky
//! error, which rejects `failed()`; JS then sets the exit code and aborts. With no live session
//! the signal takes its default action. A second signal is `_exit(128 + signo)` without
//! cleanup.
//!
//! The launcher's end counts as `SIGTERM`, unless a signal came before it ([`watch_launcher`]).

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, OnceLock, Weak};

use oxtrope_core::{PipelineError, SIGINT, SIGTERM, StickyError, catch_panic, launcher};
use signal_hook::iterator::Signals;
use signal_hook::low_level::emulate_default_handler;

static LIVE: Mutex<Vec<Weak<StickyError>>> = Mutex::new(Vec::new());
/// Whether the process was told to stop: the next signal ends it at once.
static STOPPING: LazyLock<Arc<AtomicBool>> = LazyLock::new(Arc::default);

fn live() -> MutexGuard<'static, Vec<Weak<StickyError>>> {
    LIVE.lock().unwrap_or_else(|e| e.into_inner())
}

/// Installs the handlers once per process (on the first session, not on `version()`).
fn install() -> Result<(), PipelineError> {
    static INSTALLED: OnceLock<Result<(), String>> = OnceLock::new();
    INSTALLED
        .get_or_init(|| try_install().map_err(|e| e.to_string()))
        .clone()
        .map_err(|e| PipelineError::internal(format!("signal handlers: {e}")))
}

fn try_install() -> std::io::Result<()> {
    for signo in [SIGINT, SIGTERM] {
        crate::macos::signals::reset_to_default(signo)?;
        // Registered before the flag, so the signal that sets the flag does not exit.
        signal_hook::flag::register_conditional_shutdown(
            signo,
            128 + signo,
            Arc::clone(&STOPPING),
        )?;
        signal_hook::flag::register(signo, Arc::clone(&STOPPING))?;
    }
    let mut signals = Signals::new([SIGINT, SIGTERM])?;
    std::thread::Builder::new()
        .name("oxtrope-signals".into())
        .spawn(move || {
            for signo in signals.forever() {
                // No panic ends this thread: the next signal is still delivered.
                if let Err(e) = catch_panic(|| deliver(signo)) {
                    oxtrope_core::log::info(&format!("oxtrope: signal thread: {e}"));
                }
            }
        })?;
    Ok(())
}

fn deliver(signo: i32) {
    let sessions: Vec<Arc<StickyError>> = live().iter().filter_map(Weak::upgrade).collect();
    if sessions.is_empty() {
        if let Err(e) = emulate_default_handler(signo) {
            oxtrope_core::log::info(&format!("oxtrope: signal {signo}: {e}"));
        }
        return;
    }
    for sticky in sessions {
        sticky.record(PipelineError::Signal { signo });
    }
}

/// In a child of the launcher `pid`: the launcher's end does what a first `SIGTERM` does. After a
/// signal the process is stopping already, and the launcher's end must not cut its cleanup short.
/// Either way it ends without cleanup 10 s later.
pub fn watch_launcher(pid: u32) -> Result<(), PipelineError> {
    launcher::watch(pid, || {
        if !STOPPING.swap(true, Ordering::SeqCst) {
            deliver(SIGTERM);
        }
    })
}

/// A live session for the signal thread; dropping it removes the session.
pub struct SignalRegistration {
    sticky: Weak<StickyError>,
}

/// Installs the handlers if needed and makes `sticky` receive the first signal.
pub fn register(sticky: &Arc<StickyError>) -> Result<SignalRegistration, PipelineError> {
    install()?;
    let weak = Arc::downgrade(sticky);
    let mut live = live();
    live.retain(|w| w.strong_count() > 0);
    live.push(weak.clone());
    Ok(SignalRegistration { sticky: weak })
}

impl Drop for SignalRegistration {
    fn drop(&mut self) {
        live().retain(|w| !w.ptr_eq(&self.sticky) && w.strong_count() > 0);
    }
}

#[cfg(test)]
pub(crate) fn is_live(sticky: &Weak<StickyError>) -> bool {
    live().iter().any(|w| w.ptr_eq(sticky))
}
