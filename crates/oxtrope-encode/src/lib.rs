//! The sinks of the pipeline: `VideoToolboxSink`, H.264 and HEVC in an MP4 (in `src/macos/`),
//! `X264PipeSink`, `libx264` behind a pipe, `ImageSink`, PNG with the `{frame}` pattern, and
//! `RawPipeSink`, straight RGBA8 on `stdout` (`--raw-rgba`). The file sinks write through the
//! temporary files of `oxtrope_core::temp`, and the MP4 sinks mux `--audio` after the video. The
//! PNG, x264 and raw code is platform-neutral.

mod audio;
mod image;
#[cfg(target_os = "macos")]
mod macos;
mod pattern;
#[cfg(any(test, feature = "test-probes"))]
pub mod probe;
mod raw;
mod x264;

use oxtrope_core::{EncodeConfig, ErrorContext, OutputTarget, PipelineError, SinkMode, VideoCodec};

pub use image::{ImageSink, bgra_png, rgba_png};
#[cfg(target_os = "macos")]
pub use macos::VideoToolboxSink;
pub use pattern::OutputPattern;
#[cfg(feature = "test-probes")]
pub use probe::Probe;
pub use raw::RawPipeSink;
pub use x264::X264PipeSink;

/// What the compositor writes for a sink of `config`; the engine passes it to the compositor before
/// the threads start. PNG and `--raw-rgba` are straight alpha; 8-bit video is `420v`, 10-bit HEVC
/// `x420`.
pub fn output_target(config: &EncodeConfig) -> OutputTarget {
    match config.mode {
        SinkMode::Video {
            codec: VideoCodec::Hevc { bit10: true, .. },
            ..
        } => OutputTarget::P010Bt709VideoRange,
        SinkMode::Video { .. } => OutputTarget::Nv12Bt709VideoRange,
        SinkMode::Image { .. } | SinkMode::RawPipe { .. } => OutputTarget::Bgra8 {
            premultiplied: false,
        },
    }
}

/// Waits until `fd` is writable or `timeout` passes (`--raw-rgba` on a non-blocking pipe).
pub(crate) fn wait_writable(fd: std::os::fd::RawFd, timeout: std::time::Duration) {
    #[cfg(target_os = "macos")]
    macos::wait_writable(fd, timeout);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = fd;
        std::thread::sleep(timeout);
    }
}

/// An encoder error (code 4) without a context.
pub(crate) fn encoder_error(msg: impl Into<String>) -> PipelineError {
    PipelineError::Encoder {
        ctx: ErrorContext::default(),
        msg: msg.into(),
        source: None,
    }
}
