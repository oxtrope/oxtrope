//! `OXTROPE_METAL_CAPTURE=<frame>`: `MTLCaptureManager` records frame `<frame>` of a GPU session
//! into `oxtrope-<frame>.gputrace`, a GPU trace document for Xcode, beside the session's output file
//! (the working directory for `--raw-rgba`). The capture's object is the session's one device, so it
//! holds the frame's stage draws (ANGLE's command buffers) and its compositor pass: it starts at the
//! frame's first GPU work on the JS/GL thread (`begin_stage` or `submit_packet` of that frame) and
//! stops on the `compositor` thread once that frame's pass completed. Metal reads
//! `MTL_CAPTURE_ENABLED=1` before the device exists; the `oxtrope` launcher sets it for its child
//! when the variable is set.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use objc2_foundation::{NSString, NSURL};
use objc2_metal::{MTLCaptureDescriptor, MTLCaptureDestination, MTLCaptureManager};
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::{PipelineError, log};

/// The environment variable.
pub const VAR: &str = "OXTROPE_METAL_CAPTURE";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Waiting,
    Capturing,
    Done,
}

#[derive(Debug)]
struct Inner {
    frame: u32,
    path: PathBuf,
    device: GpuDevice,
    state: Mutex<State>,
}

/// The capture of one frame, shared by the session and its compositor thread.
#[derive(Debug, Clone)]
pub struct MetalCapture(Arc<Inner>);

impl MetalCapture {
    /// The capture `OXTROPE_METAL_CAPTURE` asks for, writing into `dir`; `None` without the
    /// variable. A value that is not a frame number, or a Metal without capture to a file (no
    /// `MTL_CAPTURE_ENABLED=1`), is `OX_USAGE`.
    pub fn from_env(device: &GpuDevice, dir: &Path) -> Result<Option<Self>, PipelineError> {
        let Some(value) = std::env::var_os(VAR) else {
            return Ok(None);
        };
        let value = value.to_string_lossy();
        let frame: u32 = value
            .parse()
            .ok()
            .filter(|_| value.bytes().all(|b| b.is_ascii_digit()))
            .ok_or_else(|| {
                PipelineError::usage(format!("{VAR}={value}: expected a frame number"))
            })?;
        // SAFETY: the shared manager has no precondition.
        let manager = unsafe { MTLCaptureManager::sharedCaptureManager() };
        if !manager.supportsDestination(MTLCaptureDestination::GPUTraceDocument) {
            return Err(PipelineError::usage(format!(
                "{VAR}: Metal cannot capture to a file in this process; MTL_CAPTURE_ENABLED=1 must be \
                 set before Metal loads (the oxtrope launcher sets it for its child)"
            )));
        }
        Ok(Some(Self(Arc::new(Inner {
            frame,
            path: dir.join(format!("oxtrope-{frame}.gputrace")),
            device: device.clone(),
            state: Mutex::new(State::Waiting),
        }))))
    }

    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Frame `frame` starts its GPU work: the capture starts if it is the frame and has not run.
    /// A trace document of that name from an earlier run is replaced; a capture Metal refuses is
    /// code 3.
    pub fn begin(&self, frame: u32) -> Result<(), PipelineError> {
        let mut state = self.state();
        if frame != self.0.frame || *state != State::Waiting {
            return Ok(());
        }
        let path = &self.0.path;
        match std::fs::remove_dir_all(path).or_else(|_| std::fs::remove_file(path)) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(oxtrope_core::temp::io_error(path, e)),
        }
        let desc = MTLCaptureDescriptor::new();
        // SAFETY: the capture object is a live `MTLDevice`, one of the kinds the descriptor takes.
        unsafe { desc.setCaptureObject(Some(self.0.device.device().as_ref())) };
        desc.setDestination(MTLCaptureDestination::GPUTraceDocument);
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        desc.setOutputURL(Some(&url));
        // SAFETY: the shared manager has no precondition.
        let manager = unsafe { MTLCaptureManager::sharedCaptureManager() };
        manager
            .startCaptureWithDescriptor_error(&desc)
            .map_err(|e| PipelineError::Gpu {
                ctx: oxtrope_core::ErrorContext {
                    frame: Some(frame),
                    ..Default::default()
                },
                msg: format!("{VAR}: MTLCaptureManager: {}", e.localizedDescription()),
            })?;
        *state = State::Capturing;
        Ok(())
    }

    /// Frame `frame`'s pass completed: the capture stops if it is the frame, and its path is
    /// logged (`info`).
    pub fn end(&self, frame: u32) {
        let mut state = self.state();
        if frame != self.0.frame || *state != State::Capturing {
            return;
        }
        // SAFETY: the shared manager has no precondition.
        unsafe { MTLCaptureManager::sharedCaptureManager() }.stopCapture();
        *state = State::Done;
        log::info(&format!(
            "oxtrope: Metal capture of frame {frame}: {}",
            self.0.path.display()
        ));
    }
}

impl Drop for Inner {
    /// A capture the frame never finished (the run failed) is stopped, so Metal closes the file.
    fn drop(&mut self) {
        let state = self.state.get_mut().unwrap_or_else(|e| e.into_inner());
        if *state == State::Capturing {
            // SAFETY: the shared manager has no precondition.
            unsafe { MTLCaptureManager::sharedCaptureManager() }.stopCapture();
        }
    }
}
