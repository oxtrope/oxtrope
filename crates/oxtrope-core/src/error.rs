//! Pipeline errors, exit codes and the sticky session error.

use std::any::Any;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use crate::{GpuFence, MemorySnapshot};

/// `SIGINT` and `SIGTERM` on macOS: the signals the addon handles.
pub const SIGINT: i32 = 2;
pub const SIGTERM: i32 = 15;

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

/// Where an error happened. Display: `(frame, stage, layer)`, `-` for an unknown part.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ErrorContext {
    pub frame: Option<u32>,
    pub stage_id: Option<u32>,
    pub layer: Option<u32>,
}

impl fmt::Display for ErrorContext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let part = |v: Option<u32>| v.map_or_else(|| "-".to_owned(), |v| v.to_string());
        write!(
            f,
            "(frame {}, stage {}, layer {})",
            part(self.frame),
            part(self.stage_id),
            part(self.layer)
        )
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PipelineError {
    #[error("scene: {msg} {ctx}")]
    Scene { ctx: ErrorContext, msg: String },
    #[error("usage: {msg}")]
    Usage { msg: String },
    #[error("GPU: {msg} {ctx}")]
    Gpu { ctx: ErrorContext, msg: String },
    #[error("encoder: {msg} {ctx}")]
    Encoder {
        ctx: ErrorContext,
        msg: String,
        #[source]
        source: Option<BoxError>,
    },
    #[error("I/O: {path}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("memory: {msg}")]
    Memory {
        msg: String,
        snapshot: MemorySnapshot,
    },
    /// A panic caught by `catch_unwind`, a violated invariant. `backtrace`: the Rust stack of a
    /// panic, stored by the addon's panic hook for `catch_panic` (written at `--log=verbose`, not
    /// part of the error line); `None` for an invariant built by hand.
    #[error("engine error: {msg} {ctx}")]
    Internal {
        ctx: ErrorContext,
        msg: String,
        backtrace: Option<String>,
    },
    #[error("signal {signo}")]
    Signal { signo: i32 },
}

impl PipelineError {
    /// The process exit code.
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::Scene { .. } => 1,
            Self::Usage { .. } => 2,
            Self::Gpu { .. } => 3,
            Self::Encoder { .. } | Self::Io { .. } => 4,
            Self::Memory { .. } => 5,
            Self::Internal { .. } => 6,
            Self::Signal { signo } => 128 + signo,
        }
    }

    /// The `code` of the JS error; the CLI maps it to the exit code through `EXIT_CODES` in
    /// `@oxtrope/runtime`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Scene { .. } => "OX_SCENE",
            Self::Usage { .. } => "OX_USAGE",
            Self::Gpu { .. } => "OX_GPU",
            Self::Encoder { .. } => "OX_ENCODER",
            Self::Io { .. } => "OX_IO",
            Self::Memory { .. } => "OX_MEMORY",
            Self::Internal { .. } => "OX_INTERNAL",
            Self::Signal { signo: SIGINT } => "OX_SIGINT",
            Self::Signal { signo: SIGTERM } => "OX_SIGTERM",
            // The addon handles only SIGINT and SIGTERM; any other signal here is a bug.
            Self::Signal { .. } => "OX_INTERNAL",
        }
    }

    pub fn usage(msg: impl Into<String>) -> Self {
        Self::Usage { msg: msg.into() }
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self::Internal {
            ctx: ErrorContext::default(),
            msg: msg.into(),
            backtrace: None,
        }
    }

    /// The Rust stack of an `Internal` panic error, if one was captured.
    pub fn backtrace(&self) -> Option<&str> {
        match self {
            Self::Internal { backtrace, .. } => backtrace.as_deref(),
            _ => None,
        }
    }
}

thread_local! {
    /// The backtrace of the last panic on this thread, from the panic hook, until `catch_panic`
    /// takes it.
    static PANIC_BACKTRACE: RefCell<Option<String>> = const { RefCell::new(None) };
    /// How many `catch_panic` calls run on this thread: the hook knows whether a panic is caught.
    static CATCHING: Cell<u32> = const { Cell::new(0) };
}

/// Stores the backtrace of a panic for the `catch_panic` that catches it on this thread: called by
/// the addon's panic hook, which runs on the panicking thread before the unwind.
pub fn record_panic_backtrace(backtrace: String) {
    PANIC_BACKTRACE.with(|b| *b.borrow_mut() = Some(backtrace));
}

/// Whether a `catch_panic` runs on this thread (a panic here becomes `Internal`).
pub fn catching_panics() -> bool {
    CATCHING.with(Cell::get) > 0
}

/// The panic hook the addon installs once, at its first call: it captures the backtrace on the
/// panicking thread and stores it for the `catch_panic` that catches the panic there
/// (`Internal::backtrace`), printing nothing, since the panic reaches the one error line through
/// `catch_panic`. A panic outside any `catch_panic` (a bug: every entry point, thread loop and pool
/// job has one) is written through the one log writer at `error` with its backtrace, so it is never
/// silent.
pub fn install_panic_hook() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        std::panic::set_hook(Box::new(|info| {
            let backtrace = std::backtrace::Backtrace::force_capture().to_string();
            if catching_panics() {
                record_panic_backtrace(backtrace);
            } else {
                crate::log::error(&format!(
                    "oxtrope: panic outside catch_unwind: {info}\n{backtrace}"
                ));
            }
        }));
    });
}

/// Runs `f`, turning a panic into `PipelineError::Internal` with the backtrace the panic hook
/// stored, if any. The state `f` touched is not consistent after a panic: the caller moves its
/// session to `Failed`.
pub fn catch_panic<T>(f: impl FnOnce() -> T) -> Result<T, PipelineError> {
    // A backtrace stored before this call belongs to no panic of `f`.
    PANIC_BACKTRACE.with(|b| b.borrow_mut().take());
    CATCHING.with(|c| c.set(c.get() + 1));
    let result = catch_unwind(AssertUnwindSafe(f));
    CATCHING.with(|c| c.set(c.get() - 1));
    result.map_err(|payload| PipelineError::Internal {
        ctx: ErrorContext::default(),
        msg: format!("panic: {}", panic_message(&*payload)),
        backtrace: PANIC_BACKTRACE.with(|b| b.borrow_mut().take()),
    })
}

fn panic_message(payload: &(dyn Any + Send)) -> &str {
    if let Some(s) = payload.downcast_ref::<&str>() {
        s
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s
    } else {
        "(no message)"
    }
}

/// Called once with the first session error: rejects `failed()`.
pub type OnError = Box<dyn FnOnce(&PipelineError) + Send>;

/// Never sent: `Shutdown` only disconnects.
#[derive(Debug)]
pub enum Never {}

/// A clone in every thread; the sender is dropped by the first error: every wait is a `select!` on
/// its own channel and this one, and the disconnect wakes them all at once.
pub type Shutdown = crossbeam_channel::Receiver<Never>;

/// A sink's cancel signal: a neutral `Arc<AtomicBool>` with wake-up. Clones share it;
/// [`CancelHandle::cancel`] sets the flag and disconnects [`CancelHandle::wake`], so a blocking
/// wait in the sink (the VideoToolbox in-flight semaphore, the muxer) that `select!`s on it ends
/// at once.
#[derive(Debug, Clone)]
pub struct CancelHandle {
    flag: Arc<AtomicBool>,
    tx: Arc<Mutex<Option<crossbeam_channel::Sender<Never>>>>,
    rx: crossbeam_channel::Receiver<Never>,
}

impl Default for CancelHandle {
    fn default() -> Self {
        let (tx, rx) = crossbeam_channel::bounded(0);
        Self {
            flag: Arc::default(),
            tx: Arc::new(Mutex::new(Some(tx))),
            rx,
        }
    }
}

impl CancelHandle {
    pub fn new() -> Self {
        Self::default()
    }

    /// Idempotent; wakes every wait on [`CancelHandle::wake`].
    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        drop(self.tx.lock().unwrap_or_else(|e| e.into_inner()).take());
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// Disconnected once cancelled: a `select!` arm on it is the wake-up.
    pub fn wake(&self) -> &crossbeam_channel::Receiver<Never> {
        &self.rx
    }
}

/// The sticky session error, shared by every thread of a session. The first error wins, drops
/// the `Shutdown` sender, signals the sink's `CancelHandle` and calls `on_error`; later errors
/// go to the log only.
pub struct StickyError {
    error: Arc<OnceLock<PipelineError>>,
    shutdown: Mutex<Option<crossbeam_channel::Sender<Never>>>,
    shutdown_rx: Shutdown,
    /// The `produced` fence of every live stage, by `stage_id`.
    fences: Mutex<HashMap<u32, GpuFence>>,
    /// Interrupts any blocking in the sink.
    sink_cancel: CancelHandle,
    on_error: Mutex<Option<OnError>>,
}

impl Default for StickyError {
    fn default() -> Self {
        let (tx, rx) = crossbeam_channel::bounded(0);
        Self {
            error: Arc::default(),
            shutdown: Mutex::new(Some(tx)),
            shutdown_rx: rx,
            fences: Mutex::default(),
            sink_cancel: CancelHandle::new(),
            on_error: Mutex::default(),
        }
    }
}

impl StickyError {
    pub fn new() -> Self {
        Self::default()
    }

    /// A `Shutdown` receiver for a thread or a wait: disconnected once an error is recorded.
    pub fn shutdown(&self) -> Shutdown {
        self.shutdown_rx.clone()
    }

    pub fn get(&self) -> Option<&PipelineError> {
        self.error.get()
    }

    /// The sink's `CancelHandle`, given to the sink when it is created.
    pub fn sink_cancel(&self) -> CancelHandle {
        self.sink_cancel.clone()
    }

    /// Records `error` if it is the first one and calls `on_error`; returns whether it was.
    pub fn record(&self, error: PipelineError) -> bool {
        match self.error.set(error) {
            Ok(()) => {
                // Step 1 of the shutdown after an error wakes any blocking in the sink and every
                // `select!`, in no set order. A thread woken here can run before step 2 signals the
                // fences below.
                self.sink_cancel.cancel();
                drop(
                    self.shutdown
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .take(),
                );
                // Step 2: the registered fences copied under the lock, signaled after it, so GPU-side
                // waits on `produced` end without a Metal call under a mutex. In a pool of its own:
                // the caller's thread (any engine thread, a signal or a watchdog) may be between
                // its units of work.
                crate::macos::autoreleasepool(|| {
                    let fences: Vec<GpuFence> = self.fences().values().cloned().collect();
                    for fence in fences {
                        fence.signal(u64::MAX);
                    }
                    let on_error = self.lock().take();
                    if let (Some(on_error), Some(error)) = (on_error, self.error.get()) {
                        on_error(error);
                    }
                });
                true
            }
            Err(later) => {
                crate::log::info(&format!("oxtrope: later error (logged only): {later}"));
                false
            }
        }
    }

    /// Registers a stage's `produced` fence; after the first error it is signaled with `u64::MAX`
    /// at once.
    pub fn register_fence(&self, stage_id: u32, fence: GpuFence) {
        self.fences().insert(stage_id, fence.clone());
        if self.error.get().is_some() {
            fence.signal(u64::MAX);
        }
    }

    /// The stage left (`destroy_stage`).
    pub fn remove_fence(&self, stage_id: u32) {
        self.fences().remove(&stage_id);
    }

    fn fences(&self) -> std::sync::MutexGuard<'_, HashMap<u32, GpuFence>> {
        self.fences.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Sets the callback for the first error; runs it now if the error already exists.
    pub fn set_on_error(&self, on_error: OnError) {
        let mut slot = self.lock();
        match self.error.get() {
            Some(error) => {
                drop(slot);
                on_error(error);
            }
            None => *slot = Some(on_error),
        }
    }

    /// Takes the callback back without calling it (`finish`/`abort` release `failed()`).
    pub fn take_on_error(&self) -> Option<OnError> {
        self.lock().take()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<OnError>> {
        // Poison-tolerant: a panic elsewhere must not hide the first error.
        self.on_error.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// One value of every variant. The `match` has no wildcard: a new variant fails to
    /// compile here until it is added to the list (and to `EXIT_CODES`).
    fn every_variant() -> Vec<PipelineError> {
        let all = vec![
            PipelineError::Scene {
                ctx: ErrorContext::default(),
                msg: "s".into(),
            },
            PipelineError::usage("u"),
            PipelineError::Gpu {
                ctx: ErrorContext::default(),
                msg: "g".into(),
            },
            PipelineError::Encoder {
                ctx: ErrorContext::default(),
                msg: "e".into(),
                source: None,
            },
            PipelineError::Io {
                path: "/x".into(),
                source: std::io::Error::other("io"),
            },
            PipelineError::Memory {
                msg: "m".into(),
                snapshot: MemorySnapshot::default(),
            },
            PipelineError::internal("i"),
            PipelineError::Signal { signo: SIGINT },
            PipelineError::Signal { signo: SIGTERM },
        ];
        for e in &all {
            match e {
                PipelineError::Scene { .. }
                | PipelineError::Usage { .. }
                | PipelineError::Gpu { .. }
                | PipelineError::Encoder { .. }
                | PipelineError::Io { .. }
                | PipelineError::Memory { .. }
                | PipelineError::Internal { .. }
                | PipelineError::Signal { .. } => {}
            }
        }
        all
    }

    /// `EXIT_CODES` from `@oxtrope/runtime` (one `OX_<KIND>: <code>,` per line).
    fn js_exit_codes() -> BTreeMap<String, i32> {
        let src = include_str!("../../../packages/runtime/src/core/errors.ts");
        let body = src
            .split_once("export const EXIT_CODES = {")
            .and_then(|(_, rest)| rest.split_once("} as const;"))
            .map(|(body, _)| body)
            .expect("EXIT_CODES table in errors.ts");
        body.lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(|l| {
                let (key, value) = l.split_once(':').expect("`OX_X: n,` entry");
                let value = value
                    .trim()
                    .trim_end_matches(',')
                    .parse()
                    .expect("integer code");
                (key.trim().to_owned(), value)
            })
            .collect()
    }

    // The CLI's exit-code table matches `PipelineError::exit_code()` for every variant.
    #[test]
    fn exit_code_table_matches_every_variant() {
        let table = js_exit_codes();
        let mut seen = BTreeMap::new();
        for e in every_variant() {
            let code = e.code();
            assert_eq!(table.get(code), Some(&e.exit_code()), "{code} for {e:?}");
            seen.insert(code.to_owned(), e.exit_code());
        }
        assert_eq!(seen, table, "EXIT_CODES has codes no variant produces");
    }

    // The CLI's error line names the variant; `VARIANTS` in errors.ts maps each code to it.
    #[test]
    fn variant_table_names_the_variant_of_every_code() {
        let src = include_str!("../../../packages/runtime/src/core/errors.ts");
        let body = src
            .split_once("const VARIANTS: Readonly<Record<ErrorCode, string>> = {")
            .and_then(|(_, rest)| rest.split_once("};"))
            .map(|(body, _)| body)
            .expect("VARIANTS table in errors.ts");
        let table: BTreeMap<String, String> = body
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .map(|l| {
                let (key, value) = l.split_once(':').expect("`OX_X: \"Variant\",` entry");
                let value = value.trim().trim_end_matches(',').trim_matches('"');
                (key.trim().to_owned(), value.to_owned())
            })
            .collect();
        let mut seen = BTreeMap::new();
        for e in every_variant() {
            let debug = format!("{e:?}");
            let name = debug
                .split([' ', '{', '('])
                .next()
                .expect("variant name")
                .to_owned();
            seen.insert(e.code().to_owned(), name);
        }
        assert_eq!(seen, table);
    }

    #[test]
    fn each_error_kind_has_its_exit_code() {
        let codes: Vec<i32> = every_variant()
            .iter()
            .map(PipelineError::exit_code)
            .collect();
        assert_eq!(codes, [1, 2, 3, 4, 4, 5, 6, 130, 143]);
    }

    #[test]
    fn display_carries_the_context() {
        let e = PipelineError::Scene {
            ctx: ErrorContext {
                frame: Some(44),
                stage_id: None,
                layer: Some(3),
            },
            msg: "boom".into(),
        };
        assert_eq!(e.to_string(), "scene: boom (frame 44, stage -, layer 3)");
    }

    #[test]
    fn catch_panic_maps_a_panic_to_internal() {
        let e = catch_panic(|| -> u32 { panic!("bad slot {}", 7) }).unwrap_err();
        assert_eq!(e.code(), "OX_INTERNAL");
        assert_eq!(e.exit_code(), 6);
        assert!(e.to_string().contains("panic: bad slot 7"), "{e}");
        assert_eq!(catch_panic(|| 5).unwrap(), 5);
    }

    /// The backtrace a panic hook stored on the panicking thread (`record_panic_backtrace`)
    /// goes into `Internal::backtrace` of the `catch_panic` that caught it, once; without a
    /// hook (or a stale one from before the call) there is none, and the Display (the error
    /// line) never carries it.
    #[test]
    fn catch_panic_takes_the_backtrace_the_hook_stored() {
        let e = catch_panic(|| -> u32 {
            record_panic_backtrace("0: oxtrope::frame\n1: std::rt".to_owned());
            panic!("bad slot")
        })
        .unwrap_err();
        let PipelineError::Internal { backtrace, .. } = &e else {
            panic!("{e:?}");
        };
        assert_eq!(backtrace.as_deref(), Some("0: oxtrope::frame\n1: std::rt"));
        assert!(!e.to_string().contains("std::rt"), "{e}");
        // Taken once: the next panic without a stored backtrace has none, and a stale one stored
        // before the call is not a later panic's.
        record_panic_backtrace("stale".to_owned());
        let e = catch_panic(|| -> u32 { panic!("again") }).unwrap_err();
        assert!(
            matches!(
                &e,
                PipelineError::Internal {
                    backtrace: None,
                    ..
                }
            ),
            "{e:?}"
        );
        assert!(matches!(
            PipelineError::internal("x"),
            PipelineError::Internal {
                backtrace: None,
                ..
            }
        ));
    }

    /// The first error signals every registered fence with `u64::MAX`; a fence registered after it
    /// at once; a removed one is left alone.
    #[test]
    fn the_first_error_signals_the_registered_fences() {
        let sticky = StickyError::new();
        let (a, b, c) = (GpuFence::mock(), GpuFence::mock(), GpuFence::mock());
        sticky.register_fence(1, a.clone());
        sticky.register_fence(2, b.clone());
        sticky.remove_fence(2);
        sticky.record(PipelineError::internal("probe"));
        assert_eq!((a.value(), b.value()), (u64::MAX, 0));
        sticky.register_fence(3, c.clone());
        assert_eq!(c.value(), u64::MAX);
    }

    #[test]
    fn first_error_wins_and_calls_on_error_once() {
        let sticky = StickyError::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let c = Arc::clone(&calls);
        sticky.set_on_error(Box::new(move |e| {
            assert_eq!(e.code(), "OX_SIGINT");
            c.fetch_add(1, Ordering::SeqCst);
        }));
        assert!(sticky.record(PipelineError::Signal { signo: SIGINT }));
        assert!(!sticky.record(PipelineError::usage("later")));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(sticky.get().map(PipelineError::code), Some("OX_SIGINT"));
    }

    #[test]
    fn on_error_set_after_the_error_runs_at_once() {
        let sticky = StickyError::new();
        sticky.record(PipelineError::internal("x"));
        let calls = Arc::new(AtomicUsize::new(0));
        let c = Arc::clone(&calls);
        sticky.set_on_error(Box::new(move |_| {
            c.fetch_add(1, Ordering::SeqCst);
        }));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(sticky.take_on_error().is_none());
    }

    #[test]
    fn taken_on_error_is_not_called() {
        let sticky = StickyError::new();
        sticky.set_on_error(Box::new(|_| panic!("must not run")));
        assert!(sticky.take_on_error().is_some());
        sticky.record(PipelineError::usage("session aborted"));
    }

    #[test]
    fn record_from_many_threads_calls_on_error_once() {
        let sticky = Arc::new(StickyError::new());
        let calls = Arc::new(AtomicUsize::new(0));
        let c = Arc::clone(&calls);
        sticky.set_on_error(Box::new(move |_| {
            c.fetch_add(1, Ordering::SeqCst);
        }));
        let threads: Vec<_> = (0..8)
            .map(|i| {
                let s = Arc::clone(&sticky);
                std::thread::spawn(move || s.record(PipelineError::internal(format!("t{i}"))))
            })
            .collect();
        let firsts = threads
            .into_iter()
            .map(|t| t.join().unwrap())
            .filter(|first| *first)
            .count();
        assert_eq!(firsts, 1);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    /// The first error disconnects every `Shutdown` receiver, which wakes a `select!` waiting on
    /// its own channel.
    #[test]
    fn the_first_error_disconnects_shutdown() {
        let sticky = Arc::new(StickyError::new());
        let shutdown = sticky.shutdown();
        assert!(matches!(
            shutdown.try_recv(),
            Err(crossbeam_channel::TryRecvError::Empty)
        ));
        let (_tx, own) = crossbeam_channel::bounded::<()>(1);
        let s = Arc::clone(&sticky);
        let waiter = std::thread::spawn(move || {
            crossbeam_channel::select! {
                recv(own) -> _ => "own",
                recv(shutdown) -> _ => "shutdown",
            }
        });
        std::thread::sleep(std::time::Duration::from_millis(20));
        s.record(PipelineError::usage("session aborted"));
        assert_eq!(waiter.join().unwrap(), "shutdown");
        assert!(matches!(
            sticky.shutdown().try_recv(),
            Err(crossbeam_channel::TryRecvError::Disconnected)
        ));
    }

    /// The first error signals the sink's `CancelHandle`; a wait that `select!`s on its `wake` ends
    /// at once, and every clone sees the flag.
    #[test]
    fn the_first_error_cancels_the_sink() {
        let sticky = StickyError::new();
        let cancel = sticky.sink_cancel();
        assert!(!cancel.is_cancelled());
        assert!(matches!(
            cancel.wake().try_recv(),
            Err(crossbeam_channel::TryRecvError::Empty)
        ));
        let waiter = {
            let cancel = cancel.clone();
            std::thread::spawn(move || {
                crossbeam_channel::select! {
                    recv(cancel.wake()) -> _ => cancel.is_cancelled(),
                    default(std::time::Duration::from_secs(10)) => false,
                }
            })
        };
        sticky.record(PipelineError::usage("first"));
        assert!(waiter.join().unwrap());
        assert!(sticky.sink_cancel().is_cancelled());
        // Idempotent.
        cancel.cancel();
        assert!(cancel.is_cancelled());
    }
}
