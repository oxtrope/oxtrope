//! Fault probes of the sinks: test builds of this crate and the `test-probes` feature (the engine's
//! pipeline tests) only.

use std::cell::Cell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

/// What the next sink created on this thread does wrong on purpose.
#[derive(Debug, Default, Clone, Copy)]
pub struct Probe {
    pub panic_in_callback: bool,
    pub panic_in_handler: bool,
    /// The VT callback sleeps this long before it returns (holds its token).
    pub callback_delay: Option<Duration>,
    /// `finish` signals the `CancelHandle` after the muxer finished the file, before the rename.
    pub cancel_after_mux: bool,
    /// `submit_frame` invalidates the VT session before encoding this `out_idx`, so VT answers with
    /// `kVTInvalidSessionErr`.
    pub invalidate_at: Option<u32>,
    /// `X264PipeSink`: its I/O thread panics before writing this `out_idx`.
    pub panic_in_io_at: Option<u32>,
    /// `X264PipeSink`: the `ffmpeg` process is killed before this `out_idx` goes in (an encoder
    /// that dies mid-render).
    pub kill_encoder_at: Option<u32>,
    /// `X264PipeSink`: the `ffmpeg` process gets `SIGSTOP` before this `out_idx` goes in (an
    /// encoder that hangs).
    pub stop_encoder_at: Option<u32>,
    /// The `--audio` mux pass panics.
    pub panic_in_audio_mux: bool,
    /// The session's `CancelHandle` is signalled as the `--audio` mux pass starts (the pass stops,
    /// `cancelReading`/`cancelWriting` or the second `ffmpeg` killed).
    pub cancel_in_audio_mux: bool,
}

thread_local! {
    static NEXT: Cell<Probe> = Cell::new(Probe::default());
}

static FOR_PATH: LazyLock<Mutex<HashMap<PathBuf, Probe>>> = LazyLock::new(Mutex::default);

impl Probe {
    pub fn arm(p: Probe) {
        NEXT.with(|n| n.set(p));
    }

    /// The next sink created writing `path`, on any thread (a pipeline creates its sink on the
    /// `encode` thread).
    pub fn arm_for(path: &Path, p: Probe) {
        FOR_PATH
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(path.to_path_buf(), p);
    }

    /// The probe of the sink being created (and none for the next one): this thread's, else the
    /// one armed for its output path.
    pub(crate) fn take(path: &Path) -> Self {
        let p = NEXT.with(Cell::take);
        let by_path = FOR_PATH
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(path);
        by_path.unwrap_or(p)
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn in_callback(&self) {
        if let Some(d) = self.callback_delay {
            std::thread::sleep(d);
        }
        if self.panic_in_callback {
            panic!("VT callback probe");
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn panic_in_handler(&self) -> bool {
        self.panic_in_handler
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn cancel_after_mux(&self) -> bool {
        self.cancel_after_mux
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn invalidate_at(&self, out_idx: u32) -> bool {
        self.invalidate_at == Some(out_idx)
    }

    pub(crate) fn panic_in_io(&self, out_idx: u32) {
        if self.panic_in_io_at == Some(out_idx) {
            panic!("x264 I/O thread probe");
        }
    }

    pub(crate) fn kill_encoder_at(&self, out_idx: u32) -> bool {
        self.kill_encoder_at == Some(out_idx)
    }

    /// The mux pass starts: the probes of the pass (`cancel` is the sink's `CancelHandle`).
    pub(crate) fn stop_encoder_at(&self, out_idx: u32) -> bool {
        self.stop_encoder_at == Some(out_idx)
    }

    pub(crate) fn audio_mux(&self, cancel: &oxtrope_core::CancelHandle) {
        if self.cancel_in_audio_mux {
            cancel.cancel();
        }
        if self.panic_in_audio_mux {
            panic!("audio mux probe");
        }
    }
}
