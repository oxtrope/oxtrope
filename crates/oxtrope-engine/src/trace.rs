//! `--trace=<out.json>`: the measurements of `--profile` on a timeline, in the Chrome Trace Event
//! format (its JSON Array form: one complete event, `"ph":"X"`, per span), for `chrome://tracing`
//! or Perfetto. One track per part of the pipeline, named by a `thread_name` metadata event: `JS`
//! (the JS/GL thread: the frame's `js_ms`, then its `wait_ms` as `wait`), `GPU stage <id>` (each
//! drawn stage frame's `gpu_ms`; one track per stage, since the frames of two stages overlap on
//! the GPU), `compositor` (`composite_ms`) and `encode` (`encode_ms`). Times in µs from the
//! pipeline's start. Written on the `encode` thread when a frame closes, as the profile line is,
//! and flushed per frame; the closing `]` comes when the sink finished, and a run that dies keeps
//! a file the format still reads (its `]` is optional).

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::time::Instant;

use oxtrope_core::PipelineError;
use oxtrope_core::temp::io_error;
use serde_json::{Value, json};

use crate::profile::FrameMeasure;

/// The tracks, as `tid`s of the one process, in their display order.
const JS: u32 = 1;
const COMPOSITOR: u32 = 3;
const ENCODE: u32 = 4;
const TRACKS: [(u32, &str); 3] = [(JS, "JS"), (COMPOSITOR, "compositor"), (ENCODE, "encode")];
/// The track of stage `id`'s GPU spans is `GPU_TRACKS + id`, shown between `JS` and `compositor`.
const GPU_TRACKS: u32 = 1000;
const GPU_ORDER: u32 = 2;

/// One drawn stage frame's GPU span: `(stage_id, start, ms)`.
pub(crate) type GpuSpan = (u32, Instant, f64);

/// The writer of one session's trace, owned by the `encode` thread.
pub(crate) struct TraceWriter {
    path: PathBuf,
    out: BufWriter<File>,
    origin: Instant,
    pid: u32,
    /// The stages whose GPU track is named.
    stages: HashSet<u32>,
}

impl TraceWriter {
    /// Creates (truncates) the file and writes the track names; one that cannot be written fails
    /// `configure` (code 4).
    pub fn create(path: PathBuf, origin: Instant) -> Result<Self, PipelineError> {
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
        }
        let file = File::create(&path).map_err(|e| io_error(&path, e))?;
        let mut w = Self {
            path,
            out: BufWriter::new(file),
            origin,
            pid: std::process::id(),
            stages: HashSet::new(),
        };
        let mut head = String::from("[\n");
        let process = json!({
            "name": "process_name", "ph": "M", "pid": w.pid, "tid": 0,
            "args": { "name": "oxtrope" },
        });
        head.push_str(&process.to_string());
        for (tid, name) in TRACKS {
            for e in w.track(tid, name, tid) {
                head.push_str(",\n");
                head.push_str(&e.to_string());
            }
        }
        w.put(&head)?;
        Ok(w)
    }

    /// The metadata events naming track `tid` and placing it at `order`.
    fn track(&self, tid: u32, name: &str, order: u32) -> [Value; 2] {
        [
            json!({
                "name": "thread_name", "ph": "M", "pid": self.pid, "tid": tid,
                "args": { "name": name },
            }),
            json!({
                "name": "thread_sort_index", "ph": "M", "pid": self.pid, "tid": tid,
                "args": { "sort_index": order },
            }),
        ]
    }

    fn put(&mut self, text: &str) -> Result<(), PipelineError> {
        self.out
            .write_all(text.as_bytes())
            .and_then(|()| self.out.flush())
            .map_err(|e| io_error(&self.path, e))
    }

    /// µs from the pipeline's start (0 for an instant before it).
    fn us(&self, at: Instant) -> f64 {
        at.saturating_duration_since(self.origin).as_secs_f64() * 1e6
    }

    fn span(&self, name: String, tid: u32, start: Instant, ms: f64, frame: u32) -> Value {
        json!({
            "name": name, "ph": "X", "pid": self.pid, "tid": tid,
            "ts": self.us(start), "dur": ms.max(0.0) * 1e3,
            "args": { "frame": frame },
        })
    }

    /// Appends the spans of frame `frame`: its JS time and wait (when `submit_packet` was called,
    /// minus `js_ms`), its stage frames' GPU spans, its compositor span and its encode span.
    pub fn write(
        &mut self,
        frame: u32,
        m: &FrameMeasure,
        gpu: &[GpuSpan],
        encode: (Instant, f64),
    ) -> Result<(), PipelineError> {
        let mut events = Vec::new();
        if let Some(called) = m.timing.called {
            let js = std::time::Duration::from_secs_f64(m.timing.js_ms.max(0.0) / 1e3);
            let start = called.checked_sub(js).unwrap_or(self.origin);
            events.push(self.span(format!("frame {frame}"), JS, start, m.timing.js_ms, frame));
            events.push(self.span("wait".to_owned(), JS, called, m.timing.wait_ms, frame));
        }
        for &(stage, start, ms) in gpu {
            let tid = GPU_TRACKS.saturating_add(stage);
            if self.stages.insert(stage) {
                events.extend(self.track(tid, &format!("GPU stage {stage}"), GPU_ORDER));
            }
            events.push(self.span(format!("frame {frame}"), tid, start, ms, frame));
        }
        if let Some(received) = m.received {
            let name = format!("frame {frame}");
            events.push(self.span(name, COMPOSITOR, received, m.composite_ms, frame));
        }
        let (start, ms) = encode;
        events.push(self.span(format!("frame {frame}"), ENCODE, start, ms, frame));
        let mut text = String::new();
        for e in events {
            text.push_str(",\n");
            text.push_str(&e.to_string());
        }
        self.put(&text)
    }

    /// Closes the array: the sink finished.
    pub fn finish(mut self) -> Result<(), PipelineError> {
        self.put("\n]\n")
    }
}
