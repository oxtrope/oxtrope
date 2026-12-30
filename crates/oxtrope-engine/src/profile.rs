//! `--profile=<out.jsonl>`: one `FrameProfile` JSON line per frame, appended on the `encode` thread when
//! the frame closes (after the sink took it). JS does not read it. Each line is flushed whole, so a run
//! that dies keeps its last line (exit codes 138/139).

use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::time::Instant;

use oxtrope_core::temp::io_error;
use oxtrope_core::{PipelineError, StoreEvent};

use crate::platform::MemoryProbe;

/// What the pipeline needs for `--profile`.
#[derive(Debug, Clone)]
pub struct ProfileSpec {
    pub path: PathBuf,
    pub memory: MemoryProbe,
}

/// What the JS/GL thread measured for one frame: `js_ms` = from the return of the previous
/// `submit_packet` (the first frame: of `configure`) to this call; `wait_ms` = the wait in
/// `submit_packet` for room in the `FrameJob` channel (backpressure); the frame's store event;
/// the last V8 heap the Governor passed to `memory_snapshot`; when `submit_packet` was called
/// (the end of `js_ms` and the start of `wait_ms` on the `--trace` timeline).
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FrameTiming {
    pub js_ms: f64,
    /// The engine's own share of `js_ms` (the engine timers).
    pub engine: EngineTimes,
    pub wait_ms: f64,
    pub store: StoreEvent,
    pub v8_heap_mb: f64,
    pub called: Option<Instant>,
}

/// Where a crossing into the engine during a frame's `js_ms` is counted (the engine timers): each
/// call of a native engine method (the WebGL binding, the session's stage, sprite, text, store and
/// other calls) is one crossing, timed once and counted in exactly one part, so the parts are
/// disjoint.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Crossing {
    /// `compileShader`, `linkProgram`, `getProgramParameter`, `getProgramInfoLog`,
    /// `getShaderParameter`, `getShaderInfoLog` (ANGLE's blob-cache load and store inside them).
    Link,
    /// `tex[Sub]Image{2D,3D}` from any source and `compressedTex[Sub]Image{2D,3D}`.
    Upload,
    /// `readPixels` (to memory or the pack buffer) and `getBufferSubData`.
    Readback,
    /// `drawArrays*`, `drawElements*`, `drawRangeElements`, `multiDraw*` (ANGLE's pipeline creation inside them).
    Draw,
    /// `bufferData`, `bufferSubData`.
    Buffer,
    /// The session's `gl`, `begin_stage`, `end_stage` and `destroy_stage` (the stage's flush).
    Stage,
    /// Every other call of the binding (`useProgram` among them).
    Other,
    /// The session's `upload_canvas_rgba` and `release_canvas` (`Sprite` canvases).
    Sprite,
    /// The session's font and text calls (`register_font`, `resolve_font`, `measure_text`,
    /// `measure_runs`, `font_metrics`, `text_line`, `text_paths`, `canvas_picture`, `canvas_text`,
    /// `release_text_cache`).
    Text,
    /// The session's `store_get`, `store_put`, `store_release`.
    Store,
    /// Every other native call of the session (images, assets, sound).
    NativeOther,
}

/// The engine timers of one frame: ms per part, the programs linked, the pixels uploaded.
/// `readback_ms`, `draw_image_ms` and `sprite_read_ms` hold what the JS layer measured outside the
/// crossings (the canvas readback of an upload, the Canvas 2D shim's `drawImage`, the readback of a
/// `Sprite` canvas), passed by `note_js`; `readback_ms` also holds the binding's readbacks.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct EngineTimes {
    pub link_ms: f64,
    pub upload_ms: f64,
    pub readback_ms: f64,
    pub draw_ms: f64,
    pub draw_image_ms: f64,
    pub buffer_ms: f64,
    pub stage_ms: f64,
    pub binding_other_ms: f64,
    pub sprite_ms: f64,
    pub sprite_read_ms: f64,
    pub text_ms: f64,
    pub store_ms: f64,
    pub native_other_ms: f64,
    pub programs: u32,
    pub upload_px: u64,
}

impl EngineTimes {
    /// One crossing of `ms` into its part.
    pub fn add(&mut self, c: Crossing, ms: f64) {
        let part = match c {
            Crossing::Link => &mut self.link_ms,
            Crossing::Upload => &mut self.upload_ms,
            Crossing::Readback => &mut self.readback_ms,
            Crossing::Draw => &mut self.draw_ms,
            Crossing::Buffer => &mut self.buffer_ms,
            Crossing::Stage => &mut self.stage_ms,
            Crossing::Other => &mut self.binding_other_ms,
            Crossing::Sprite => &mut self.sprite_ms,
            Crossing::Text => &mut self.text_ms,
            Crossing::Store => &mut self.store_ms,
            Crossing::NativeOther => &mut self.native_other_ms,
        };
        *part += ms;
    }

    /// What the JS layer measured outside the crossings since the last packet.
    pub fn note_js(&mut self, readback_ms: f64, draw_image_ms: f64, sprite_read_ms: f64) {
        for (part, ms) in [
            (&mut self.readback_ms, readback_ms),
            (&mut self.draw_image_ms, draw_image_ms),
            (&mut self.sprite_read_ms, sprite_read_ms),
        ] {
            if ms.is_finite() && ms > 0.0 {
                *part += ms;
            }
        }
    }

    /// `engine_ms`: the sum of the disjoint parts.
    pub fn engine_ms(&self) -> f64 {
        self.link_ms
            + self.upload_ms
            + self.readback_ms
            + self.draw_ms
            + self.draw_image_ms
            + self.buffer_ms
            + self.stage_ms
            + self.binding_other_ms
            + self.sprite_ms
            + self.sprite_read_ms
            + self.text_ms
            + self.store_ms
            + self.native_other_ms
    }
}

/// The parts of a line measured before `encode` (JS/GL and `compositor`).
#[derive(Debug, Clone, Default)]
pub(crate) struct FrameMeasure {
    pub timing: FrameTiming,
    pub active_shots: u8,
    /// `(stage_id, seq)` of the frame's stage frames, for `gpu_ms`.
    pub stages: Vec<(u32, u64)>,
    /// From the compositor taking the job to its command buffer's completion.
    pub composite_ms: f64,
    /// When the compositor took the job (the start of `composite_ms`).
    pub received: Option<Instant>,
}

const MB: f64 = 1024.0 * 1024.0;

/// The writer of one session's profile, owned by the `encode` thread.
pub(crate) struct ProfileWriter {
    spec: ProfileSpec,
    out: BufWriter<File>,
}

impl ProfileWriter {
    /// Creates (truncates) the file; one that cannot be written fails `configure` (code 4).
    pub fn create(spec: ProfileSpec) -> Result<Self, PipelineError> {
        if let Some(dir) = spec.path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
        }
        let file = File::create(&spec.path).map_err(|e| io_error(&spec.path, e))?;
        Ok(Self {
            spec,
            out: BufWriter::new(file),
        })
    }

    /// Appends the line of frame `frame` (the field names of `FrameProfile`); `gpu_ms` is the
    /// largest GPU time of its drawn stage frames.
    pub fn write(
        &mut self,
        frame: u32,
        m: &FrameMeasure,
        gpu_ms: f64,
        encode_ms: f64,
    ) -> Result<(), PipelineError> {
        let snapshot = self.spec.memory.snapshot()?;
        // The fields in the order of `FrameProfile`; a number that is not finite is `null`.
        let n = |v: f64| serde_json::Value::from(v).to_string();
        let e = &m.timing.engine;
        let line = format!(
            "{{\"frame\":{frame},\"active_shots\":{},\"js_ms\":{},\"engine_ms\":{},\"gpu_ms\":{},\"composite_ms\":{},\
             \"encode_ms\":{},\"wait_ms\":{},\"footprint_mb\":{},\"gpu_alloc_mb\":{},\"v8_heap_mb\":{},\
             \"store\":\"{}\",\"link_ms\":{},\"upload_ms\":{},\"readback_ms\":{},\"draw_ms\":{},\
             \"draw_image_ms\":{},\"buffer_ms\":{},\"stage_ms\":{},\"binding_other_ms\":{},\"sprite_ms\":{},\"sprite_read_ms\":{},\
             \"text_ms\":{},\"store_ms\":{},\"native_other_ms\":{},\"programs\":{},\"upload_px\":{}}}\n",
            m.active_shots,
            n(m.timing.js_ms),
            n(e.engine_ms()),
            n(gpu_ms),
            n(m.composite_ms),
            n(encode_ms),
            n(m.timing.wait_ms),
            n(snapshot.footprint as f64 / MB),
            n(snapshot.gpu_allocated as f64 / MB),
            n(m.timing.v8_heap_mb),
            m.timing.store.name(),
            n(e.link_ms),
            n(e.upload_ms),
            n(e.readback_ms),
            n(e.draw_ms),
            n(e.draw_image_ms),
            n(e.buffer_ms),
            n(e.stage_ms),
            n(e.binding_other_ms),
            n(e.sprite_ms),
            n(e.sprite_read_ms),
            n(e.text_ms),
            n(e.store_ms),
            n(e.native_other_ms),
            e.programs,
            e.upload_px,
        );
        self.out
            .write_all(line.as_bytes())
            .and_then(|()| self.out.flush())
            .map_err(|e| io_error(&self.spec.path, e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Each crossing goes to exactly one part, the JS layer's timers add to theirs, and `engine_ms`
    /// is the sum of the parts.
    #[test]
    fn engine_ms_is_the_sum_of_disjoint_parts() {
        let mut t = EngineTimes::default();
        let parts = [
            (Crossing::Link, 1.0),
            (Crossing::Upload, 2.0),
            (Crossing::Readback, 4.0),
            (Crossing::Draw, 8.0),
            (Crossing::Buffer, 16.0),
            (Crossing::Stage, 32.0),
            (Crossing::Other, 64.0),
            (Crossing::Sprite, 512.0),
            (Crossing::Text, 1024.0),
            (Crossing::Store, 2048.0),
            (Crossing::NativeOther, 4096.0),
        ];
        for (c, ms) in parts {
            t.add(c, ms);
        }
        t.note_js(128.0, 256.0, 8192.0);
        t.note_js(f64::NAN, -1.0, f64::INFINITY);
        assert_eq!(
            (
                t.link_ms,
                t.upload_ms,
                t.readback_ms,
                t.draw_ms,
                t.buffer_ms
            ),
            (1.0, 2.0, 132.0, 8.0, 16.0)
        );
        assert_eq!(
            (t.stage_ms, t.binding_other_ms, t.draw_image_ms),
            (32.0, 64.0, 256.0)
        );
        assert_eq!(
            (
                t.sprite_ms,
                t.sprite_read_ms,
                t.text_ms,
                t.store_ms,
                t.native_other_ms
            ),
            (512.0, 8192.0, 1024.0, 2048.0, 4096.0)
        );
        assert_eq!(t.engine_ms(), 16383.0);
    }
}
