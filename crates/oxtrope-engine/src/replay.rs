//! `oxtrope replay <record-dir> [--out=<file>]`: a `--record` recording composited again without
//! Node and React, through the session's own pipeline (compositor and PNG sink) on the recorded
//! `FrameJob`s, one frame at a time as `still` does. Each PNG equals the recording's `frame.png`
//! bitwise.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use oxtrope_compositor::fonts::FontWarnings;
use oxtrope_core::{
    EncodeConfig, PipelineConfig, PipelineError, SessionMode, SinkMode, StickyError,
};
use oxtrope_encode::OutputPattern;

use crate::macos::capture::MetalCapture;
use crate::pipeline::{Pipeline, PipelineSpec};
use crate::platform;
use crate::record::Recording;

/// Where the PNGs go without `--out`: `<record-dir>/replay/<frame>.png`.
pub fn default_out(dir: &Path) -> PathBuf {
    dir.join("replay").join("{frame}.png")
}

/// Replays every frame of the recording at `dir` into `out` (a PNG path or `{frame}` pattern), in
/// the recorded order; returns the frames written. A recording of several frames into a path
/// without `{frame}` is code 2 before any frame; errors carry their own codes.
pub fn replay(dir: &Path, out: &Path) -> Result<u32, PipelineError> {
    let rec = Recording::open(dir)?;
    if rec.frames.is_empty() {
        return Err(PipelineError::usage(format!(
            "recording {}: no frames",
            dir.display()
        )));
    }
    if OutputPattern::parse(out)?.is_single() && rec.frames.len() > 1 {
        return Err(PipelineError::usage(format!(
            "--out={}: {} frames into a path without {{frame}}; use {{frame}}",
            out.display(),
            rec.frames.len()
        )));
    }
    // The setup, each frame and the finish are each a unit of work in its own autorelease pool.
    let platform = platform::autoreleasepool(|| platform::init(SessionMode::Still))?;
    let device = platform
        .gpu
        .ok_or_else(|| PipelineError::internal("a Still platform without a GPU device"))?;
    // `OXTROPE_METAL_CAPTURE` as in a session: the trace document beside the PNGs.
    let pattern = OutputPattern::parse(out)?;
    let dir_out = match pattern.dir() {
        d if d.as_os_str().is_empty() => Path::new("."),
        d => d,
    };
    let capture = MetalCapture::from_env(&device, dir_out)?;
    let sticky = Arc::new(StickyError::new());
    let spec = PipelineSpec {
        device: device.clone(),
        config: PipelineConfig::STILL,
        encode: EncodeConfig {
            output_path: out.to_path_buf(),
            width: rec.width,
            height: rec.height,
            fps: rec.fps,
            mode: SinkMode::Image {
                transparent: rec.transparent,
            },
        },
        fonts: rec.library.clone(),
        warnings: Arc::new(FontWarnings::default()),
        composition: rec.composition.clone(),
        tools: crate::pipeline::Tools {
            capture: capture.clone(),
            ..Default::default()
        },
    };
    let pipeline = platform::autoreleasepool(|| Pipeline::start(spec, &sticky))?;
    for &frame in &rec.frames {
        // One autorelease pool per frame: the frame's slots, fences and textures go with it. As in
        // `still`, each frame is written before the next.
        let submitted = platform::autoreleasepool(|| {
            let job = rec.frame_job(frame, &device)?;
            if let Some(c) = &capture {
                c.begin(frame)?;
            }
            pipeline.submit(job, true)
        });
        if let Err(e) = submitted {
            pipeline.abort();
            return Err(e);
        }
    }
    match platform::autoreleasepool(|| pipeline.finish()) {
        Some(stats) => Ok(stats.frames),
        None => Err(sticky.get().map_or_else(
            || PipelineError::internal("the replay pipeline stopped without an error"),
            crate::pipeline::same_kind,
        )),
    }
}
