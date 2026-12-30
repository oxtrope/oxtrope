//! The pipeline threads of a GPU session: `compositor` (rasterizes the frame's `Svg` documents on
//! the `raster` pool, those of the frame after it at the same time, lowers the layers, composites
//! into a buffer of the output pool) and `encode` (the sink: PNG or, for `Video`, the VideoToolbox
//! MP4). `still` waits in `submit` for each frame's write (no overlap); a `Video` session does not,
//! so JS draws frame N+1 while the GPU and the compositor work on N and the sink on N−1. The
//! compositor keeps at most two committed frames in flight and finishes them in FIFO order.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crossbeam_channel::{Receiver, Sender, TryRecvError, at, bounded, never, select, unbounded};
use oxtrope_compositor::fonts::{FontLibrary, FontWarnings};
use oxtrope_compositor::raster::{self, FontContext, RasterCache, RasterRef, Rasterized, SvgLayer};
use oxtrope_compositor::video::{ClipDecoder, FrameRef, FrameTime, Wait};
use oxtrope_compositor::{
    AvReader, CompositeInput, Compositor, ImageTextures, InFlightComposite, OutputPool, lower,
};
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::{
    EncodeConfig, EncodeJob, EncodeStats, ErrorContext, FrameBuffer, FrameSink, GpuFrameHandle,
    GpuTimes, LayerPayload, OwnedGroup, OwnedLayer, PanelTransform, PipelineConfig, PipelineError,
    Shutdown, SinkMode, SlotReleased, StickyError, VideoCodec, log,
};
use oxtrope_encode::{ImageSink, RawPipeSink, VideoToolboxSink, X264PipeSink};

use crate::dump::{DumpFrame, dump_frame};
use crate::macos::capture::MetalCapture;
use crate::platform::{autoreleasepool, guarded};
use crate::profile::{FrameMeasure, FrameTiming, ProfileSpec, ProfileWriter};
use crate::record::{RecordSpec, Recorder};
use crate::trace::{GpuSpan, TraceWriter};

/// One frame from the JS/GL thread to `compositor`: `stages` are the stage frames its `Stage3d`
/// layers index (`LayerPayload::Stage`).
#[derive(Debug)]
pub struct FrameJob {
    pub frame_idx: u32,
    pub shots: Vec<PanelTransform>,
    pub groups: Vec<OwnedGroup>,
    pub layers: Vec<OwnedLayer>,
    pub stages: Vec<GpuFrameHandle>,
}

/// What the threads of a session need, fixed at `configure`.
#[derive(Debug)]
pub struct PipelineSpec {
    pub device: GpuDevice,
    pub config: PipelineConfig,
    pub encode: EncodeConfig,
    pub fonts: Arc<FontLibrary>,
    pub warnings: Arc<FontWarnings>,
    /// The composition of the warning lines (`SessionConfig.composition`).
    pub composition: String,
    /// The debugging tools the session runs.
    pub tools: Tools,
}

/// The optional debugging tools on a pipeline (none by default).
#[derive(Debug, Default)]
pub struct Tools {
    /// `--dump-layers=<dir>`: each frame's layers, stages and packet there.
    pub dump_layers: Option<PathBuf>,
    /// `--profile=<out.jsonl>`: one line per frame, written by `encode`.
    pub profile: Option<ProfileSpec>,
    /// `--trace=<out.json>`: the same measurements on a Chrome Trace timeline, written by `encode`.
    pub trace: Option<PathBuf>,
    /// The stage watchdog's GPU times (`gpu_ms`), read with `--profile` or `--trace`.
    pub gpu_times: GpuTimes,
    /// `--record=<dir>`: each frame's packet, stage frames, pixels and PNG, for `oxtrope replay`.
    pub record: Option<RecordSpec>,
    /// `OXTROPE_METAL_CAPTURE=<frame>`: stopped when that frame's pass completed.
    pub capture: Option<MetalCapture>,
}

/// A frame in the `FrameJob` channel, with what the JS/GL thread measured for `--profile`.
struct Queued {
    job: FrameJob,
    timing: Option<FrameTiming>,
    /// Where its `wait_ms` ends, stamped by both threads.
    waited: Arc<WaitEnd>,
}

/// The end of a frame's `wait_ms`: the first moment the frame is seen in the `FrameJob` channel.
/// The JS thread stamps it when its send returns and the compositor when it takes the frame; the
/// earlier stamp wins, so a JS thread preempted after the send (machine under load) cannot end
/// the wait after the compositor started the frame, which would put the `--trace` spans out of
/// order.
struct WaitEnd {
    /// When `submit_packet` started waiting for room in the channel.
    started: Instant,
    /// The wait in ms as f64 bits, `u64::MAX` until the first stamp. Non-negative f64s order as
    /// their bits do, so `fetch_min` keeps the earlier stamp.
    bits: AtomicU64,
}

impl WaitEnd {
    fn new(started: Instant) -> Self {
        Self {
            started,
            bits: AtomicU64::new(u64::MAX),
        }
    }

    /// One thread saw the frame in the channel at `at`.
    fn entered(&self, at: Instant) {
        let ms = at.saturating_duration_since(self.started).as_secs_f64() * 1e3;
        self.bits.fetch_min(ms.to_bits(), Ordering::AcqRel);
    }

    /// The wait in ms (0 before the first stamp, which the compositor's own stamp rules out).
    fn ms(&self) -> f64 {
        match self.bits.load(Ordering::Acquire) {
            u64::MAX => 0.0,
            bits => f64::from_bits(bits),
        }
    }
}

/// A composited frame in the `EncodeJob` channel, with its `--profile` measurements.
struct Encoded {
    job: EncodeJob,
    measure: Option<FrameMeasure>,
    /// Test builds: the `encode` thread panics at this frame.
    #[cfg(test)]
    panic: bool,
}

/// The running threads; `finish` or `abort` ends them.
pub struct Pipeline {
    jobs: Option<Sender<Queued>>,
    /// The frames the sink wrote, in order (`still` waits for each).
    written: Receiver<u32>,
    /// `compositor → JS/GL`: unbounded; the stage backend gets it with the GL context.
    released: Receiver<SlotReleased>,
    compositor: Option<JoinHandle<()>>,
    encode: Option<JoinHandle<Option<EncodeStats>>>,
    /// The `compositor` thread's raster cache, `None` until that thread is up.
    rasters: Option<RasterCache>,
    /// Its kept image textures, empty until that thread is up.
    images: ImageTextures,
    sticky: Arc<StickyError>,
}

/// A thread's setup result; `compositor` hands over its raster cache and image textures with it.
type Ready = Result<Option<(RasterCache, ImageTextures)>, PipelineError>;

/// Records an error from a thread: the first one is the session's.
fn fail(sticky: &StickyError, error: PipelineError) {
    sticky.record(error);
}

impl Pipeline {
    /// Starts `compositor` and `encode`; returns once both have built their objects on their own
    /// thread, so a kernel that does not compile (code 3) or an output that cannot be written fails
    /// `configure`.
    pub fn start(spec: PipelineSpec, sticky: &Arc<StickyError>) -> Result<Self, PipelineError> {
        // Before any thread or pool (a `Video` output has even sides).
        spec.encode
            .mode
            .check_output_size(spec.encode.width, spec.encode.height)?;
        let config = spec.config;
        let (jobs_tx, jobs_rx) = bounded::<Queued>(usize::from(config.max_in_flight.max(1)));
        let (enc_tx, enc_rx) = bounded::<Encoded>(usize::from(config.encode_queue));
        let (written_tx, written_rx) = unbounded::<u32>();
        // Unbounded: a bounded one would deadlock `submit_packet` with the compositor.
        let (released_tx, released_rx) = unbounded::<SlotReleased>();
        let (ready_tx, ready_rx) = bounded::<Ready>(2);

        let encode_cfg = spec.encode.clone();
        let pipeline_cfg = spec.config;
        let measures = Measures {
            profile: spec.tools.profile.clone(),
            trace: spec.tools.trace.clone(),
            gpu_times: spec.tools.gpu_times.clone(),
            origin: Instant::now(),
        };
        let encode = {
            let sticky = Arc::clone(sticky);
            let shutdown = sticky.shutdown();
            let ready = ready_tx.clone();
            std::thread::Builder::new()
                .name("oxtrope-encode".into())
                .spawn(move || {
                    let ends = EncodeEnds {
                        jobs: enc_rx,
                        written: written_tx,
                        ready,
                    };
                    encode_thread(
                        encode_cfg,
                        &pipeline_cfg,
                        measures,
                        ends,
                        &sticky,
                        &shutdown,
                    )
                })
                .map_err(|e| PipelineError::internal(format!("encode thread: {e}")))?
        };
        let compositor = {
            let sticky = Arc::clone(sticky);
            let shutdown = sticky.shutdown();
            std::thread::Builder::new()
                .name("oxtrope-compositor".into())
                .spawn(move || {
                    compositor_thread(
                        spec,
                        jobs_rx,
                        enc_tx,
                        released_tx,
                        ready_tx,
                        &sticky,
                        &shutdown,
                    );
                })
                .map_err(|e| PipelineError::internal(format!("compositor thread: {e}")))?
        };
        let mut pipeline = Self {
            jobs: Some(jobs_tx),
            written: written_rx,
            released: released_rx,
            compositor: Some(compositor),
            encode: Some(encode),
            rasters: None,
            images: ImageTextures::default(),
            sticky: Arc::clone(sticky),
        };
        for _ in 0..2 {
            // Each thread sends one setup result, or drops the sender by panicking.
            let setup = ready_rx.recv().unwrap_or_else(|_| {
                Err(PipelineError::internal(
                    "a pipeline thread ended during setup",
                ))
            });
            let e = match setup {
                Ok(kept) => {
                    if let Some((rasters, images)) = kept {
                        pipeline.rasters = Some(rasters);
                        pipeline.images = images;
                    }
                    continue;
                }
                Err(e) => e,
            };
            // The session fails with this error; `Shutdown` stops the other thread.
            fail(sticky, same_kind(&e));
            pipeline.join();
            return Err(e);
        }
        Ok(pipeline)
    }

    /// The `SlotReleased` receiver for the session's stage backend. A clone, so a GL context that
    /// failed to come up leaves it for the next attempt; one backend reads it.
    pub fn released(&self) -> Receiver<SlotReleased> {
        self.released.clone()
    }

    /// The bytes [`Self::release_rasters`] would free now, for tests.
    #[cfg(test)]
    pub(crate) fn kept_raster_bytes(&self) -> usize {
        self.rasters.as_ref().map_or(0, RasterCache::kept_bytes)
    }

    /// The Governor's Soft level: the kept rasters of `Svg` layers go ([`RasterCache::release`]).
    pub fn release_rasters(&self) {
        if let Some(cache) = &self.rasters {
            cache.release();
        }
    }

    /// The textures of images and canvases it keeps, for the Governor's Soft level.
    pub fn images(&self) -> &ImageTextures {
        &self.images
    }

    /// Hands one frame to `compositor` (waits for room in the channel or the `Shutdown` disconnect);
    /// with `wait` also for its write (`still`). After a pipeline error it returns the sticky error
    /// instead of hanging.
    pub fn submit(&self, job: FrameJob, wait: bool) -> Result<(), PipelineError> {
        self.submit_timed(job, wait, None)
    }

    /// [`Self::submit`] with the frame's `--profile` measurements; its `wait_ms` is measured here.
    pub fn submit_timed(
        &self,
        job: FrameJob,
        wait: bool,
        timing: Option<FrameTiming>,
    ) -> Result<(), PipelineError> {
        let frame = job.frame_idx;
        let shutdown = self.sticky.shutdown();
        let jobs = self
            .jobs
            .as_ref()
            .ok_or_else(|| PipelineError::usage("the pipeline is finishing"))?;
        #[cfg(test)]
        let late = tests::late_stamp(&job.layers);
        let waited = Arc::new(WaitEnd::new(Instant::now()));
        let queued = Queued {
            job,
            timing,
            waited: Arc::clone(&waited),
        };
        // The one place JS waits for the rest of the pipeline (`wait_ms`).
        select! {
            send(jobs, queued) -> sent => if sent.is_err() { return Err(self.stopped()); },
            recv(shutdown) -> _ => return Err(self.stopped()),
        }
        // Test builds: the JS thread preempted between the send and its stamp.
        #[cfg(test)]
        if let Some(d) = late {
            std::thread::sleep(d);
        }
        // The compositor may have taken the frame already; it stamps it too (`WaitEnd`).
        waited.entered(Instant::now());
        if wait {
            loop {
                select! {
                    recv(self.written) -> f => match f {
                        Ok(f) if f == frame => break,
                        Ok(_) => {}
                        Err(_) => return Err(self.stopped()),
                    },
                    recv(shutdown) -> _ => return Err(self.stopped()),
                }
            }
        }
        Ok(())
    }

    /// The sticky error (cloned as its kind and text: the original stays with the session).
    fn stopped(&self) -> PipelineError {
        match self.sticky.get() {
            Some(e) => same_kind(e),
            None => PipelineError::internal("the pipeline stopped without an error"),
        }
    }

    /// Shutdown after success: the channels close in pipeline order, `compositor` drains its queue,
    /// `encode` finishes the sink. `None`: the session failed (the error is sticky).
    pub fn finish(mut self) -> Option<EncodeStats> {
        drop(self.jobs.take());
        if let Some(c) = self.compositor.take()
            && c.join().is_err()
        {
            fail(
                &self.sticky,
                PipelineError::internal("the compositor thread panicked"),
            );
        }
        let stats = match self.encode.take().map(JoinHandle::join) {
            Some(Ok(stats)) => stats,
            Some(Err(_)) => {
                fail(
                    &self.sticky,
                    PipelineError::internal("the encode thread panicked"),
                );
                None
            }
            None => None,
        };
        stats.filter(|_| self.sticky.get().is_none())
    }

    /// Shutdown after an error: the caller recorded the sticky error, which disconnected
    /// `Shutdown`; `compositor` ends its loop, `encode` aborts the sink.
    pub fn abort(mut self) {
        self.join();
    }

    fn join(&mut self) {
        drop(self.jobs.take());
        if let Some(c) = self.compositor.take() {
            let _ = c.join();
        }
        self.rasters = None;
        if let Some(e) = self.encode.take() {
            let _ = e.join();
        }
    }
}

impl Drop for Pipeline {
    fn drop(&mut self) {
        if self.compositor.is_some() || self.encode.is_some() {
            if self.sticky.get().is_none() {
                self.sticky.record(PipelineError::usage("session aborted"));
            }
            self.join();
        }
    }
}

/// A copy of an error for a second caller: same variant (so the same `OX_` code), same text.
pub(crate) fn same_kind(e: &PipelineError) -> PipelineError {
    match e {
        PipelineError::Scene { ctx, msg } => PipelineError::Scene {
            ctx: *ctx,
            msg: msg.clone(),
        },
        PipelineError::Usage { msg } => PipelineError::Usage { msg: msg.clone() },
        PipelineError::Gpu { ctx, msg } => PipelineError::Gpu {
            ctx: *ctx,
            msg: msg.clone(),
        },
        PipelineError::Encoder { ctx, msg, .. } => PipelineError::Encoder {
            ctx: *ctx,
            msg: msg.clone(),
            source: None,
        },
        PipelineError::Io { path, source } => PipelineError::Io {
            path: path.clone(),
            source: std::io::Error::new(source.kind(), source.to_string()),
        },
        PipelineError::Memory { msg, snapshot } => PipelineError::Memory {
            msg: msg.clone(),
            snapshot: *snapshot,
        },
        PipelineError::Internal {
            ctx,
            msg,
            backtrace,
        } => PipelineError::Internal {
            ctx: *ctx,
            msg: msg.clone(),
            backtrace: backtrace.clone(),
        },
        PipelineError::Signal { signo } => PipelineError::Signal { signo: *signo },
    }
}

/// The `raster` pool: 2–4 threads.
fn raster_pool() -> Result<rayon::ThreadPool, PipelineError> {
    let n = std::thread::available_parallelism().map_or(2, |n| n.get().clamp(2, 4));
    rayon::ThreadPoolBuilder::new()
        .num_threads(n)
        .thread_name(|i| format!("oxtrope-raster-{i}"))
        .stack_size(oxtrope_compositor::raster::STACK_SIZE)
        .build()
        .map_err(|e| PipelineError::internal(format!("raster pool: {e}")))
}

/// Committed frames the compositor keeps in flight at most (the `FrameJob` branch is armed only
/// below it, so `SlotReleased` is not starved and the `CVPixelBufferPool` not exhausted).
const MAX_IN_FLIGHT_COMPOSITES: usize = 2;

/// The most px bytes the `Svg` layers of a frame may have for its rasters to start ahead of its turn,
/// or two output frames where that is more: the memory one more frame's rasters may cost. A frame of
/// more has many layers and fills the pool by itself.
const AHEAD_BYTES: u64 = 64 << 20;

struct CompositorState {
    compositor: Compositor,
    pool: OutputPool,
    rasters: RasterCache,
    raster_pool: rayon::ThreadPool,
    /// What the raster jobs share.
    raster_ends: Arc<RasterEnds>,
    target: oxtrope_core::OutputTarget,
    width: u32,
    height: u32,
    /// `gpu_wait_ms`: past it a frame is code 3.
    gpu_wait: Duration,
    /// `--dump-layers`.
    dump: Option<PathBuf>,
    /// `--record`.
    record: RefCell<Option<Recorder>>,
    /// `OXTROPE_METAL_CAPTURE`.
    capture: Option<MetalCapture>,
    /// `--profile` or `--trace`: measure each frame.
    profile: bool,
    /// The clip decoders of the frame drawn last.
    decoders: RefCell<Decoders>,
}

/// The clip decoders, one per `(path, instance_id)`: created at the first frame that draws it,
/// released after a frame that does not, so the decoders alive are those of the clips one frame
/// draws, not every clip instance of the film; a returning instance pays one restart.
struct Decoders {
    live: HashMap<(PathBuf, u32), ClipDecoder>,
    /// Frames in each decoder's ring (`decode_ring`).
    ring: u8,
    /// The composition's fps: a `Video` layer's `t = frame / fps`.
    fps: u32,
    /// `gpu_wait_ms`: the longest wait for a decoder.
    wait: Duration,
    shutdown: Shutdown,
}

/// Sent by the completed handler of a frame's command buffer.
struct CompletedComposite {
    ticket: u64,
    ok: bool,
    /// When the completed handler ran: the end of `composite_ms`.
    at: Instant,
}

/// One committed frame: what the GPU reads until it completed, and its `EncodeJob`.
struct InFlight {
    ticket: u64,
    /// `Some((ok, completed at))` once its `CompletedComposite` arrived.
    done: Option<(bool, Instant)>,
    /// When its command buffer was committed: `gpu_wait_ms` counts from here.
    committed: Instant,
    pending: InFlightComposite,
    frame_idx: u32,
    shots: Vec<PanelTransform>,
    groups: Vec<OwnedGroup>,
    layers: Vec<OwnedLayer>,
    /// Raster cache uses end when the frame completes.
    rasters: Vec<Option<RasterRef>>,
    stages: Vec<GpuFrameHandle>,
    /// The clip frames of its `Video` layers, in layer order: read by the GPU until it completed.
    videos: Vec<Option<FrameRef>>,
    buffer: FrameBuffer,
    measure: Option<(FrameMeasure, Instant, Arc<WaitEnd>)>,
    #[cfg(test)]
    panic_encode: bool,
}

/// What every raster job needs besides its frame.
struct RasterEnds {
    cache: RasterCache,
    fonts: Arc<FontLibrary>,
    warnings: Arc<FontWarnings>,
    composition: String,
    shutdown: Shutdown,
    done: Sender<FrameRasters>,
}

impl RasterEnds {
    fn fonts(&self) -> FontContext<'_> {
        FontContext {
            lib: &self.fonts,
            warnings: &self.warnings,
            composition: &self.composition,
        }
    }
}

/// The rasters of one frame, from the `raster` pool to the compositor thread, with the layers they
/// were made of.
struct FrameRasters {
    ticket: u64,
    layers: Vec<OwnedLayer>,
    results: Vec<Result<Option<Rasterized>, PipelineError>>,
}

/// A frame the compositor took and has not composited: its rasters may be ready before its turn.
struct Waiting {
    ticket: u64,
    /// `job.layers` is empty while a raster job has them.
    queued: Queued,
    received: Instant,
    rasters: Rasters,
}

enum Rasters {
    /// Not started: too large to go ahead, or it draws a document the frame before it is drawing.
    Later,
    /// On the pool; the cache keys of its `Svg` layers.
    Running(HashSet<u64>),
    /// In layer order, `None` for a layer without one.
    Ready(Vec<Result<Option<Rasterized>, PipelineError>>),
}

impl Waiting {
    /// The keys of its `Svg` layers in the raster cache and the most bytes their rasters take.
    fn svgs(&self) -> (HashSet<u64>, u64) {
        let (mut keys, mut bytes) = (HashSet::new(), 0);
        for layer in &self.queued.job.layers {
            if let LayerPayload::Svg { bytes: svg, .. } = &layer.payload {
                let (w, h) = layer.raster_size().unwrap_or_default();
                keys.insert(raster::key(svg, w, h));
                bytes += u64::from(w) * u64::from(h) * 4;
            }
        }
        (keys, bytes)
    }
}

/// Starts the rasters of the waiting frames that may run now: those of the next one to composite,
/// and before its turn (`busy`: the GPU has all the frames it takes; or a frame waits before it)
/// those of a frame of at most `ahead_bytes` that draws no document the frame before it is still
/// drawing: that one's raster is reused, not made twice.
fn start_rasters(
    waiting: &mut VecDeque<Waiting>,
    busy: bool,
    ahead_bytes: u64,
    pool: &rayon::ThreadPool,
    ends: &Arc<RasterEnds>,
) {
    for i in 0..waiting.len() {
        if !matches!(waiting[i].rasters, Rasters::Later) {
            continue;
        }
        let (keys, bytes) = waiting[i].svgs();
        let running = waiting
            .range(..i)
            .any(|before| matches!(&before.rasters, Rasters::Running(k) if !k.is_disjoint(&keys)));
        if running || ((busy || i > 0) && bytes > ahead_bytes) {
            continue;
        }
        let frame = &mut waiting[i];
        let layers = std::mem::take(&mut frame.queued.job.layers);
        let (ticket, frame_idx) = (frame.ticket, frame.queued.job.frame_idx);
        frame.rasters = Rasters::Running(keys);
        spawn_rasters(pool, ends, ticket, frame_idx, layers);
    }
}

/// Gives a waiting frame its rasters and its layers back.
fn rasterized(waiting: &mut VecDeque<Waiting>, done: FrameRasters) {
    if let Some(f) = waiting.iter_mut().find(|f| f.ticket == done.ticket) {
        f.queued.job.layers = done.layers;
        f.rasters = Rasters::Ready(done.results);
    }
}

fn compositor_thread(
    spec: PipelineSpec,
    jobs: Receiver<Queued>,
    encode: Sender<Encoded>,
    released: Sender<SlotReleased>,
    ready: Sender<Ready>,
    sticky: &StickyError,
    shutdown: &Shutdown,
) {
    let (rasters_tx, rasters_rx) = unbounded::<FrameRasters>();
    let setup = guarded(|| {
        let compositor = Compositor::new(&spec.device)?;
        let rasters = RasterCache::new(compositor.raster_row_alignment()?)?
            .for_frame((spec.encode.width, spec.encode.height));
        let target = oxtrope_encode::output_target(&spec.encode);
        let record = spec
            .tools
            .record
            .clone()
            .map(|r| {
                Recorder::create(
                    r,
                    &spec.fonts,
                    spec.encode.width,
                    spec.encode.height,
                    spec.encode.fps,
                    &spec.composition,
                )
            })
            .transpose()?;
        Ok(CompositorState {
            pool: OutputPool::new(spec.encode.width, spec.encode.height, target, &spec.config)?,
            raster_ends: Arc::new(RasterEnds {
                cache: rasters.clone(),
                fonts: Arc::clone(&spec.fonts),
                warnings: Arc::clone(&spec.warnings),
                composition: spec.composition.clone(),
                shutdown: shutdown.clone(),
                done: rasters_tx,
            }),
            rasters,
            raster_pool: raster_pool()?,
            target,
            width: spec.encode.width,
            height: spec.encode.height,
            gpu_wait: Duration::from_millis(u64::from(spec.config.gpu_wait_ms)),
            dump: spec.tools.dump_layers.clone(),
            record: RefCell::new(record),
            capture: spec.tools.capture.clone(),
            profile: spec.tools.profile.is_some() || spec.tools.trace.is_some(),
            decoders: RefCell::new(Decoders {
                live: HashMap::new(),
                ring: spec.config.decode_ring,
                fps: spec.encode.fps,
                wait: Duration::from_millis(u64::from(spec.config.gpu_wait_ms)),
                shutdown: shutdown.clone(),
            }),
            compositor,
        })
    });
    let state = match setup {
        Ok(state) => {
            let _ = ready.send(Ok(Some((
                state.rasters.clone(),
                state.compositor.image_textures(),
            ))));
            state
        }
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    drop(ready);
    let (done_tx, done_rx) = unbounded::<CompletedComposite>();
    let max_in_flight = MAX_IN_FLIGHT_COMPOSITES.min(usize::from(spec.config.max_in_flight.max(1)));
    let mut in_flight: VecDeque<InFlight> = VecDeque::new();
    // The next frame to composite, and one more than the GPU takes, whose rasters go ahead; not in
    // the modes that keep one frame at a time for their memory (raw pipe) or wait for it (still).
    let mut waiting: VecDeque<Waiting> = VecDeque::new();
    let ahead = usize::from(spec.config.max_in_flight > 1);
    let output_bytes = u64::from(state.width) * u64::from(state.height) * 4;
    let ahead_bytes = AHEAD_BYTES.max(2 * output_bytes);
    let mut next_ticket = 0u64;
    let mut jobs_open = true;
    let ends = Ends {
        encode: &encode,
        released: &released,
        shutdown,
    };
    let result = loop {
        // The completions first (priority over new frames), then the frames at the head of the
        // queue that completed, in FIFO order.
        while let Ok(c) = done_rx.try_recv() {
            mark(&mut in_flight, c);
        }
        let mut ended = Ok(());
        while in_flight.front().is_some_and(|f| f.done.is_some()) {
            let f = in_flight.pop_front().expect("checked");
            let frame = f.frame_idx;
            if let Err(e) = guarded(|| complete(&state, f, &ends)) {
                ended = Err(with_frame(e, frame));
                break;
            }
        }
        if let Err(e) = ended {
            break Err(e);
        }
        if in_flight.len() < max_in_flight
            && let Some(f) = waiting.pop_front_if(|f| matches!(f.rasters, Rasters::Ready(_)))
        {
            let frame = f.queued.job.frame_idx;
            match guarded(|| begin(&state, f, done_tx.clone())) {
                Ok(f) => in_flight.push_back(f),
                Err(e) => break Err(with_frame(e, frame)),
            }
            continue;
        }
        if !jobs_open && in_flight.is_empty() && waiting.is_empty() {
            // Finish: the queue is drained; dropping `encode` lets the sink finish.
            break Ok(());
        }
        start_rasters(
            &mut waiting,
            in_flight.len() >= max_in_flight,
            ahead_bytes,
            &state.raster_pool,
            &state.raster_ends,
        );
        let take = jobs_open
            && waiting.len() < 1 + ahead
            && in_flight.len() + waiting.len() < max_in_flight + ahead;
        let job_rx = if take { jobs.clone() } else { never() };
        let deadline = in_flight
            .front()
            .map_or_else(never, |f| at(f.committed + state.gpu_wait));
        select! {
            recv(done_rx) -> c => if let Ok(c) = c { mark(&mut in_flight, c); },
            recv(rasters_rx) -> r => if let Ok(r) = r { rasterized(&mut waiting, r); },
            recv(job_rx) -> job => match job {
                Ok(q) => {
                    let received = Instant::now();
                    q.waited.entered(received);
                    let svg = |l: &OwnedLayer| matches!(l.payload, LayerPayload::Svg { .. });
                    let any = q.job.layers.iter().any(svg);
                    waiting.push_back(Waiting {
                        ticket: next_ticket,
                        queued: q,
                        received,
                        // Nothing to rasterize (most 3D frames): ready without the pool.
                        rasters: if any { Rasters::Later } else { Rasters::Ready(Vec::new()) },
                    });
                    next_ticket += 1;
                }
                Err(_) => jobs_open = false,
            },
            recv(deadline) -> _ => {
                let f = in_flight.front().expect("a deadline has a frame");
                break Err(PipelineError::Gpu {
                    ctx: ErrorContext { frame: Some(f.frame_idx), ..ErrorContext::default() },
                    msg: format!(
                        "compositor: the GPU did not complete the frame within gpu_wait_ms ({} ms)",
                        state.gpu_wait.as_millis()
                    ),
                });
            },
            recv(shutdown) -> _ => break Ok(()),
        }
    };
    // The teardown is a unit of work in a pool too: dropping the state and the frames still held
    // releases Metal and CoreVideo objects, which autorelease their device (the texture cache's
    // textures, `CVMetalTextureCache` finalize).
    autoreleasepool(move || {
        if let Err(e) = result {
            fail(sticky, e);
        }
        // The raster jobs end first: each stops at its next layer once `Shutdown` is seen.
        while waiting
            .iter()
            .any(|f| matches!(f.rasters, Rasters::Running(_)))
        {
            match rasters_rx.recv() {
                Ok(r) => rasterized(&mut waiting, r),
                Err(_) => break,
            }
        }
        drop(waiting);
        // After `Shutdown` (or an error) the thread waits, with a limit, for its queued command
        // buffers before it drops what they read.
        let limit = Instant::now() + state.gpu_wait;
        while in_flight.iter().any(|f| f.done.is_none()) {
            match done_rx.recv_deadline(limit) {
                Ok(c) => mark(&mut in_flight, c),
                Err(_) => {
                    // Past the limit the command buffers' blocks keep their resources alive.
                    for f in in_flight.drain(..) {
                        std::mem::forget(f.pending);
                    }
                    break;
                }
            }
        }
        drop(in_flight);
        drop(state);
    });
}

/// What finishing a frame sends on.
struct Ends<'a> {
    encode: &'a Sender<Encoded>,
    released: &'a Sender<SlotReleased>,
    shutdown: &'a Shutdown,
}

fn mark(in_flight: &mut VecDeque<InFlight>, c: CompletedComposite) {
    if let Some(f) = in_flight.iter_mut().find(|f| f.ticket == c.ticket) {
        f.done = Some((c.ok, c.at));
    }
}

/// Adds the frame to an error's context when it has none (the error line names it).
fn with_frame(e: PipelineError, frame: u32) -> PipelineError {
    let set = |ctx: ErrorContext| ErrorContext {
        frame: ctx.frame.or(Some(frame)),
        ..ctx
    };
    match e {
        PipelineError::Scene { ctx, msg } => PipelineError::Scene { ctx: set(ctx), msg },
        PipelineError::Gpu { ctx, msg } => PipelineError::Gpu { ctx: set(ctx), msg },
        PipelineError::Internal {
            ctx,
            msg,
            backtrace,
        } => PipelineError::Internal {
            ctx: set(ctx),
            msg,
            backtrace,
        },
        PipelineError::Encoder { ctx, msg, source } => PipelineError::Encoder {
            ctx: set(ctx),
            msg,
            source,
        },
        other => other,
    }
}

/// One frame's rasters in the making, shared by its jobs.
struct RasterJobs {
    ends: Arc<RasterEnds>,
    ticket: u64,
    frame_idx: u32,
    layers: Vec<OwnedLayer>,
    /// In layer order, `None` for a layer without a raster.
    results: Mutex<Vec<Result<Option<Rasterized>, PipelineError>>>,
}

/// Rasterizes a frame's `Svg` layers, each a job of the pool; the last one to end sends the
/// [`FrameRasters`]. So no thread of the pool waits for a frame, and the pool takes the jobs in the
/// order of the frames. `ticket`: the frames before this one, whose cache frame ends when its turn
/// comes ([`RasterCache::end_frame`] in [`begin`]).
fn spawn_rasters(
    pool: &rayon::ThreadPool,
    ends: &Arc<RasterEnds>,
    ticket: u64,
    frame_idx: u32,
    layers: Vec<OwnedLayer>,
) {
    let svg = |l: &OwnedLayer| matches!(l.payload, LayerPayload::Svg { .. });
    let svgs: Vec<usize> = (0..layers.len()).filter(|&i| svg(&layers[i])).collect();
    let results = Mutex::new(layers.iter().map(|_| Ok(None)).collect());
    let frame = Arc::new(RasterJobs {
        ends: Arc::clone(ends),
        ticket,
        frame_idx,
        layers,
        results,
    });
    for i in svgs {
        let frame = Arc::clone(&frame);
        pool.spawn_fifo(move || {
            let made = frame.raster(i);
            frame.results.lock().unwrap_or_else(|e| e.into_inner())[i] = made;
            RasterJobs::end(frame);
        });
    }
    RasterJobs::end(frame);
}

impl RasterJobs {
    /// The raster of layer `i`, [`guarded`] on its worker thread: a panic is that layer's
    /// `Internal` error with its backtrace, never a panic on the worker.
    fn raster(&self, i: usize) -> Result<Option<Rasterized>, PipelineError> {
        let layer = &self.layers[i];
        let LayerPayload::Svg { bytes, images, .. } = &layer.payload else {
            return Ok(None);
        };
        // The session failed: nobody reads this frame's rasters.
        if matches!(
            self.ends.shutdown.try_recv(),
            Err(TryRecvError::Disconnected)
        ) {
            return Ok(None);
        }
        let (width, height) = layer.raster_size().unwrap_or_default();
        guarded(|| {
            #[cfg(test)]
            tests::raster_probe(&layer.path);
            let svg = SvgLayer {
                svg: bytes,
                width,
                height,
                path: &layer.path,
                images,
                ctx: ErrorContext {
                    frame: Some(self.frame_idx),
                    stage_id: None,
                    layer: Some(i as u32),
                },
            };
            let cache = &self.ends.cache;
            let made = cache.rasterize_in(self.ticket, &svg, &self.ends.fonts())?;
            Ok(Some(made))
        })
    }

    /// One user of the frame's jobs ends; the last one sends what they made.
    fn end(frame: Arc<Self>) {
        let Some(frame) = Arc::into_inner(frame) else {
            return;
        };
        // Non-blocking (unbounded).
        let _ = frame.ends.done.send(FrameRasters {
            ticket: frame.ticket,
            layers: frame.layers,
            results: frame
                .results
                .into_inner()
                .unwrap_or_else(|e| e.into_inner()),
        });
    }
}

/// The first half of one frame whose rasters are ready, in the order of the frames: the cache's
/// frame ends, the rasters' errors (the first in layer order), their font issues recorded in layer
/// order and the new warning lines written through the one log writer, the lowering and the pass into
/// a pool buffer, committed without waiting; its completed handler sends `CompletedComposite {
/// ticket, ok }`.
fn begin(
    state: &CompositorState,
    frame: Waiting,
    done: Sender<CompletedComposite>,
) -> Result<InFlight, PipelineError> {
    let Waiting {
        ticket,
        queued,
        received,
        rasters,
    } = frame;
    let Queued {
        job,
        timing,
        waited,
    } = queued;
    let FrameJob {
        frame_idx,
        shots,
        groups,
        layers,
        stages,
    } = job;
    #[cfg(test)]
    let panic_encode = tests::probe(&layers)?;
    state.rasters.end_frame();
    let Rasters::Ready(results) = rasters else {
        return Err(PipelineError::internal("a frame without its rasters"));
    };
    let outs = results.into_iter().collect::<Result<Vec<_>, _>>()?;
    let fonts = state.raster_ends.fonts();
    let mut rasters: Vec<_> = outs
        .into_iter()
        .map(|out| {
            let out = out?;
            for line in out.warnings(&fonts) {
                log::info(&line);
            }
            out.raster
        })
        .collect();
    // One per layer, also for a frame that went without the pool.
    rasters.resize_with(layers.len(), || None);
    let videos = state.decoders.borrow_mut().frames(frame_idx, &layers)?;
    let buffer = state.pool.get()?;
    let pending = {
        let lowered = lower(
            state.width,
            state.height,
            &groups,
            &layers,
            &rasters,
            &stages,
            &videos,
        );
        let input = CompositeInput {
            shots: &shots,
            groups: &lowered.groups,
            filters: &lowered.filters,
            layers: &lowered.layers,
            clips: &lowered.clips,
            textures: &lowered.textures,
            stages: &stages,
            videos: &lowered.videos,
        };
        state.compositor.composite_begin(
            &input,
            state.target,
            &buffer,
            Box::new(move |ok| {
                // Non-blocking (unbounded); the compositor thread may be gone at shutdown.
                let _ = done.send(CompletedComposite {
                    ticket,
                    ok,
                    at: Instant::now(),
                });
            }),
        )?
    };
    let measure = state.profile.then(|| {
        let m = FrameMeasure {
            timing: timing.unwrap_or_default(),
            active_shots: shots.len().min(usize::from(u8::MAX)) as u8,
            stages: stages.iter().map(|h| (h.stage_id, h.seq)).collect(),
            composite_ms: 0.0,
            received: Some(received),
        };
        (m, received, waited)
    });
    Ok(InFlight {
        ticket,
        done: None,
        committed: Instant::now(),
        pending,
        frame_idx,
        shots,
        groups,
        layers,
        rasters,
        stages,
        videos,
        buffer,
        measure,
        #[cfg(test)]
        panic_encode,
    })
}

impl Decoders {
    /// The clip frame of each `Video` layer, in layer order (`None` for another layer), from the
    /// decoder of its `(path, instance_id)`; the decoders this frame does not use are released
    /// (their threads joined, their readers dropped). The wait for a decoder thread ends with
    /// `Shutdown` or past `gpu_wait_ms`.
    fn frames(
        &mut self,
        frame_idx: u32,
        layers: &[OwnedLayer],
    ) -> Result<Vec<Option<FrameRef>>, PipelineError> {
        let used: Vec<(PathBuf, u32)> = layers
            .iter()
            .filter_map(|l| match &l.payload {
                LayerPayload::Video(v) => Some((v.path.clone(), v.instance_id)),
                _ => None,
            })
            .collect();
        self.live.retain(|key, _| used.contains(key));
        if used.is_empty() {
            return Ok(Vec::new());
        }
        let wait = Wait {
            deadline: Instant::now() + self.wait,
            limit_ms: self.wait.as_millis(),
            shutdown: &self.shutdown,
        };
        let mut out = Vec::with_capacity(layers.len());
        for (i, l) in layers.iter().enumerate() {
            let LayerPayload::Video(v) = &l.payload else {
                out.push(None);
                continue;
            };
            let decoder = match self.live.entry((v.path.clone(), v.instance_id)) {
                std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                std::collections::hash_map::Entry::Vacant(e) => {
                    let path = v.path.clone();
                    e.insert(ClipDecoder::spawn(
                        &v.path,
                        self.ring,
                        self.shutdown.clone(),
                        move || AvReader::open(&path),
                    )?)
                }
            };
            let t = FrameTime {
                frame: v.frame,
                fps: self.fps,
            };
            let frame = decoder
                .frame_at(t, wait)
                .map_err(|e| with_layer(e, frame_idx, i as u32, &l.path))?;
            out.push(Some(frame));
        }
        Ok(out)
    }

    /// The decoders alive.
    #[cfg(test)]
    fn len(&self) -> usize {
        self.live.len()
    }
}

/// `e` with the frame, layer and element path of the `Video` layer that met it.
fn with_layer(mut e: PipelineError, frame: u32, layer: u32, at: &str) -> PipelineError {
    let here = ErrorContext {
        frame: Some(frame),
        stage_id: None,
        layer: Some(layer),
    };
    match &mut e {
        PipelineError::Scene { ctx, msg }
        | PipelineError::Gpu { ctx, msg }
        | PipelineError::Encoder { ctx, msg, .. }
        | PipelineError::Internal { ctx, msg, .. } => {
            *ctx = here;
            msg.push_str(&format!(", at {at}"));
        }
        PipelineError::Usage { msg } => msg.push_str(&format!(", at {at} {here}")),
        _ => {}
    }
    e
}

/// The second half, in FIFO order once the frame's command buffer completed: its status (an error
/// is code 3), `CVMetalTextureCacheFlush`, the `--dump-layers` files, the raster uses and the
/// stage handles end, `SlotReleased` for each stage slot, then the `EncodeJob` to the bounded
/// `encode` channel (in `select!` with `Shutdown`).
fn complete(state: &CompositorState, f: InFlight, ends: &Ends<'_>) -> Result<(), PipelineError> {
    let InFlight {
        done,
        pending,
        frame_idx,
        shots,
        groups,
        layers,
        rasters,
        stages,
        videos,
        buffer,
        measure,
        ..
    } = f;
    #[cfg(test)]
    let panic = f.panic_encode;
    let ended = state.compositor.composite_end(pending);
    if matches!(done, Some((false, _))) && ended.is_ok() {
        return Err(PipelineError::Gpu {
            ctx: ErrorContext::default(),
            msg: "compositor command buffer: not completed".to_owned(),
        });
    }
    ended?;
    if let Some(capture) = &state.capture {
        capture.end(frame_idx);
    }
    let frame = DumpFrame {
        frame_idx,
        width: state.width,
        height: state.height,
        shots: &shots,
        groups: &groups,
        layers: &layers,
        rasters: &rasters,
        stages: &stages,
        videos: &videos,
    };
    if let Some(dir) = &state.dump {
        dump_frame(&state.compositor, dir, &frame, state.gpu_wait)?;
    }
    if let Some(recorder) = state.record.borrow_mut().as_mut() {
        recorder.frame(&state.compositor, &frame, state.gpu_wait)?;
    }
    // The pass has completed: the rasters' GPU uses end here, and the stage slots are read no more
    // (`SlotReleased` after the command buffer).
    drop(rasters);
    drop(videos);
    for h in stages {
        let msg = SlotReleased {
            stage_id: h.stage_id,
            slot_id: h.slot_id,
            seq: h.seq,
        };
        drop(h);
        // The JS/GL side is gone only at the session's end, which gives every slot back anyway.
        let _ = ends.released.send(msg);
    }
    // To the command buffer's completion, not to this point (a stalled `encode` channel is not
    // compositor time).
    let completed = done.map_or_else(Instant::now, |(_, at)| at);
    let measure = measure.map(|(mut m, received, waited)| {
        m.composite_ms = completed.saturating_duration_since(received).as_secs_f64() * 1e3;
        m.timing.wait_ms = waited.ms();
        m
    });
    let out = Encoded {
        job: EncodeJob { frame_idx, buffer },
        measure,
        #[cfg(test)]
        panic,
    };
    select! {
        send(ends.encode, out) -> sent => sent.map_err(|_| PipelineError::internal("the encode thread is gone")),
        recv(ends.shutdown) -> _ => Ok(()),
    }
}

/// The sink of `config.mode` (the platform's sink factory): `Video` with H.264 or HEVC →
/// `VideoToolboxSink`, with x264 → `X264PipeSink` (both with the session's `CancelHandle`),
/// `Image` → `ImageSink`, `RawPipe` → `RawPipeSink`. Called on the `encode` thread, which owns the
/// sink.
fn new_sink(
    config: EncodeConfig,
    pipeline: &PipelineConfig,
    sticky: &StickyError,
) -> Result<Box<dyn FrameSink>, PipelineError> {
    Ok(match config.mode {
        SinkMode::Video {
            codec: VideoCodec::X264 { .. },
            ..
        } => Box::new(X264PipeSink::new(config, pipeline, sticky.sink_cancel())?),
        SinkMode::Video { .. } => Box::new(VideoToolboxSink::new(
            config,
            pipeline,
            sticky.sink_cancel(),
        )?),
        SinkMode::RawPipe { .. } => {
            Box::new(RawPipeSink::new(config, pipeline, sticky.sink_cancel())?)
        }
        SinkMode::Image { .. } => Box::new(ImageSink::new(config)?),
    })
}

/// The channel ends of the `encode` thread.
struct EncodeEnds {
    jobs: Receiver<Encoded>,
    written: Sender<u32>,
    ready: Sender<Ready>,
}

/// The measurements the `encode` thread writes: `--profile` and `--trace`.
struct Measures {
    profile: Option<ProfileSpec>,
    trace: Option<PathBuf>,
    gpu_times: GpuTimes,
    /// The trace's time 0: the pipeline's start.
    origin: Instant,
}

fn encode_thread(
    config: EncodeConfig,
    pipeline: &PipelineConfig,
    measures: Measures,
    ends: EncodeEnds,
    sticky: &StickyError,
    shutdown: &Shutdown,
) -> Option<EncodeStats> {
    let EncodeEnds {
        jobs,
        written,
        ready,
    } = ends;
    let Measures {
        profile,
        trace,
        gpu_times,
        origin,
    } = measures;
    // The sink is created, used and destroyed on this thread; the profile and trace files with it,
    // so one that cannot be written fails `configure` too.
    let setup = guarded(|| {
        let writer = profile.map(ProfileWriter::create).transpose()?;
        let tracer = trace.map(|t| TraceWriter::create(t, origin)).transpose()?;
        Ok((new_sink(config, pipeline, sticky)?, writer, tracer))
    });
    let (sink, mut writer, mut tracer): (Box<dyn FrameSink>, _, _) = match setup {
        Ok(made) => {
            let _ = ready.send(Ok(None));
            made
        }
        Err(e) => {
            let _ = ready.send(Err(e));
            return None;
        }
    };
    drop(ready);
    let mut sink = Some(sink);
    loop {
        let job = select! {
            recv(jobs) -> job => job.ok(),
            recv(shutdown) -> _ => {
                if let Some(s) = sink.take() { autoreleasepool(|| s.abort()); }
                return None;
            }
        };
        let Some(Encoded {
            job,
            measure,
            #[cfg(test)]
            panic,
        }) = job
        else {
            let s = sink.take()?;
            // `compositor` ended after an error (its sender dropped before `Shutdown` was seen):
            // abort, never finish.
            if sticky.get().is_some() {
                autoreleasepool(|| s.abort());
                return None;
            }
            // Every frame is in: finish the sink (flush, last renames), then close the trace.
            let finished = guarded(|| s.finish()).and_then(|stats| {
                tracer.take().map(TraceWriter::finish).transpose()?;
                Ok(stats)
            });
            return match finished {
                Ok(stats) => Some(stats),
                Err(e) => {
                    fail(sticky, e);
                    None
                }
            };
        };
        let frame = job.frame_idx;
        let s = sink.as_mut()?;
        let started = Instant::now();
        let submitted = guarded(|| {
            #[cfg(test)]
            if panic {
                panic!("encode probe");
            }
            s.submit_frame(job)
        })
        .and_then(|()| {
            // The line when the frame closes, after the sink took it; the trace's spans with it.
            let Some(m) = measure.as_ref() else {
                return Ok(());
            };
            let encode_ms = started.elapsed().as_secs_f64() * 1e3;
            guarded(|| {
                let gpu: Vec<GpuSpan> = m
                    .stages
                    .iter()
                    .filter_map(|&(stage, seq)| {
                        gpu_times.take(stage, seq).map(|(at, ms)| (stage, at, ms))
                    })
                    .collect();
                if let Some(w) = writer.as_mut() {
                    let gpu_ms = gpu.iter().map(|g| g.2).fold(0.0, f64::max);
                    w.write(frame, m, gpu_ms, encode_ms)?;
                }
                if let Some(t) = tracer.as_mut() {
                    t.write(frame, m, &gpu, (started, encode_ms))?;
                }
                Ok(())
            })
        });
        match submitted {
            Ok(()) => {
                let _ = written.send(frame);
            }
            Err(e) => {
                fail(sticky, with_frame(e, frame));
                if let Some(s) = sink.take() {
                    autoreleasepool(|| s.abort());
                }
                return None;
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::Arc;

    use oxtrope_core::{Blend, install_panic_hook};

    use oxtrope_compositor::fonts::{FontRegistry, FontWarnings};

    use super::*;

    /// The layer path whose raster job panics (test builds only).
    pub(crate) const PANIC_PATH: &str = "__panic_probe__";

    /// How many raster jobs of `__meet__<name>` have started, by path.
    static MET: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

    /// Probes of a raster job, on its worker: [`PANIC_PATH`] panics, `__slow__<ms>` sleeps,
    /// `__meet__<name>` ends once two jobs of that path run at the same time (else panics after 10 s),
    /// `__alone__<name>` runs for 300 ms and panics if another job of that path runs meanwhile.
    pub(crate) fn raster_probe(path: &str) {
        assert!(path != PANIC_PATH, "raster probe");
        if let Some(ms) = path.strip_prefix("__slow__") {
            let ms = ms.split('_').next().expect("ms").parse().expect("ms");
            std::thread::sleep(Duration::from_millis(ms));
        }
        if path.starts_with("__meet__") {
            let met = || MET.lock().unwrap_or_else(|e| e.into_inner());
            met().push(path.to_owned());
            let started = Instant::now();
            while met().iter().filter(|p| *p == path).count() < 2 {
                assert!(started.elapsed() < Duration::from_secs(10), "alone");
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        if path.starts_with("__alone__") {
            let met = || MET.lock().unwrap_or_else(|e| e.into_inner());
            met().push(path.to_owned());
            let started = Instant::now();
            while started.elapsed() < Duration::from_millis(300) {
                let running = met().iter().filter(|p| *p == path).count();
                assert!(running == 1, "beside another frame's");
                std::thread::sleep(Duration::from_millis(1));
            }
            met().retain(|p| p != path);
        }
    }

    /// Fault probes of a frame's layer paths (test builds only), run by `begin` on the
    /// compositor thread: `__hold__<ms>` sleeps, `__panic_compositor__` panics there,
    /// `__nsexception__` raises an `NSException` inside `objc2::exception::catch` (mapped to
    /// `Gpu` as the compositor's Metal calls are), `__panic_encode__` makes `encode` panic at
    /// this frame (the return value).
    pub(crate) fn probe(layers: &[OwnedLayer]) -> Result<bool, PipelineError> {
        let mut panic_encode = false;
        for l in layers {
            if let Some(ms) = l.path.strip_prefix("__hold__") {
                std::thread::sleep(Duration::from_millis(ms.parse().expect("ms")));
            }
            match l.path.as_str() {
                "__panic_compositor__" => panic!("compositor probe"),
                "__nsexception__" => raise_nsexception()?,
                "__panic_encode__" => panic_encode = true,
                _ => {}
            }
        }
        Ok(panic_encode)
    }

    /// The JS side's probe (test builds only), read by `submit_timed`: a layer path
    /// `__late_stamp__<ms>` sleeps that long between the send and the JS thread's `wait_ms` stamp.
    pub(crate) fn late_stamp(layers: &[OwnedLayer]) -> Option<Duration> {
        layers.iter().find_map(|l| {
            let ms = l.path.strip_prefix("__late_stamp__")?;
            Some(Duration::from_millis(ms.parse().expect("ms")))
        })
    }

    fn raise_nsexception() -> Result<(), PipelineError> {
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;
        use objc2::{class, msg_send};
        use objc2_foundation::NSString;
        let caught = objc2::exception::catch(|| {
            let name = NSString::from_str("OxtropeProbe");
            let reason = NSString::from_str("compositor probe");
            // SAFETY: `+[NSException exceptionWithName:reason:userInfo:]` with two strings and
            // nil; the result is an `NSException`, which `throw` raises.
            let e: Retained<AnyObject> = unsafe {
                msg_send![class!(NSException), exceptionWithName: &*name, reason: &*reason, userInfo: std::ptr::null::<AnyObject>()]
            };
            // SAFETY: an `NSException` is an Objective-C exception object.
            let e = unsafe { Retained::cast_unchecked::<objc2::exception::Exception>(e) };
            objc2::exception::throw(e)
        });
        match caught {
            Ok(never) => never,
            Err(e) => Err(PipelineError::Gpu {
                ctx: ErrorContext::default(),
                msg: format!("compositor: Objective-C exception {e:?}"),
            }),
        }
    }

    fn svg(path: &str) -> OwnedLayer {
        OwnedLayer {
            shot_idx: 0,
            group: 0,
            dst_rect: [0.0, 0.0, 8.0, 4.0],
            opacity: 1.0,
            blend: Blend::Normal,
            box_transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            box_w: oxtrope_core::W_AFFINE,
            clip: Vec::new(),
            path: path.to_owned(),
            payload: LayerPayload::Svg {
                bytes: br#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><rect width="8" height="4"/></svg>"#.to_vec(),
                images: HashMap::new(),
                size: None,
            },
        }
    }

    fn raster(row_align: usize) -> Raster {
        let (open, shutdown) = bounded(0);
        let (done, ready) = unbounded();
        let ends = RasterEnds {
            cache: RasterCache::new(row_align).unwrap(),
            fonts: FontRegistry::new(Vec::new()).library(),
            warnings: Arc::new(FontWarnings::default()),
            composition: "Probe".to_owned(),
            shutdown,
            done,
        };
        Raster {
            pool: raster_pool().unwrap(),
            ends: Arc::new(ends),
            ready,
            _open: open,
        }
    }

    /// The raster pool of a session without its compositor thread.
    struct Raster {
        pool: rayon::ThreadPool,
        ends: Arc<RasterEnds>,
        ready: Receiver<FrameRasters>,
        _open: Sender<oxtrope_core::Never>,
    }

    impl Raster {
        /// One frame's rasters.
        fn draw(&self, ticket: u64, frame: u32, layers: &[OwnedLayer]) -> FrameRasters {
            spawn_rasters(&self.pool, &self.ends, ticket, frame, layers.to_vec());
            self.ready.recv().unwrap()
        }
    }

    use std::path::Path;

    use oxtrope_core::{EncodePreset, PixelFormat};

    fn fresh_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ox-pipe-{name}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Every file under `dir` (`.oxtrope-tmp/*.tmp.*` and `.lock` included).
    fn files(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        let mut todo = vec![dir.to_path_buf()];
        while let Some(d) = todo.pop() {
            for e in std::fs::read_dir(&d).into_iter().flatten().flatten() {
                if e.path().is_dir() {
                    todo.push(e.path());
                } else {
                    out.push(e.path().strip_prefix(dir).unwrap().display().to_string());
                }
            }
        }
        out.sort();
        out
    }

    const W: u32 = 16;
    const H: u32 = 8;

    /// A `Video` pipeline (H.264 Final) writing `<dir>/out.mp4`.
    fn video(dir: &Path, gpu_wait_ms: u32) -> PipelineSpec {
        PipelineSpec {
            device: crate::macos::gpu_device().unwrap(),
            config: PipelineConfig {
                gpu_wait_ms,
                ..PipelineConfig::VIDEO
            },
            encode: EncodeConfig {
                output_path: dir.join("out.mp4"),
                width: W,
                height: H,
                fps: 30,
                mode: SinkMode::Video {
                    codec: VideoCodec::h264(EncodePreset::Final),
                    preset: EncodePreset::Final,
                    audio: None,
                },
            },
            fonts: FontRegistry::new(Vec::new()).library(),
            warnings: Arc::new(FontWarnings::default()),
            composition: "PipelineTest".to_owned(),
            tools: Tools::default(),
        }
    }

    /// A frame of one solid layer and the probe layers `paths` (each a solid too).
    fn frame(frame_idx: u32, paths: &[&str]) -> FrameJob {
        let solid = |path: &str| OwnedLayer {
            shot_idx: 0,
            group: 0,
            dst_rect: [0.0, 0.0, f64::from(W), f64::from(H)],
            opacity: 1.0,
            box_transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            box_w: oxtrope_core::W_AFFINE,
            clip: Vec::new(),
            path: path.to_owned(),
            payload: LayerPayload::Solid {
                rgba: [0.2, 0.4, f64::from(frame_idx % 8) / 8.0, 1.0],
            },
            blend: Blend::Normal,
        };
        FrameJob {
            frame_idx,
            shots: vec![PanelTransform::IDENTITY],
            groups: Vec::new(),
            layers: std::iter::once("Rect[0]")
                .chain(paths.iter().copied())
                .map(solid)
                .collect(),
            stages: Vec::new(),
        }
    }

    /// In a `Video` session `submit` does not wait for the frame (JS of frame N+1 runs while the
    /// compositor and the GPU work on N and the sink on N−1): with the compositor held 400 ms on
    /// frame 0, frames 0–4 are submitted at once (frame 0 taken, `max_in_flight` 4 in the
    /// channel); `still` (`wait`) returns only after its write. Then the MP4 is finished.
    #[test]
    fn a_video_submit_overlaps_the_compositor_and_the_sink() {
        let dir = fresh_dir("overlap");
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(video(&dir, 10_000), &sticky).unwrap();
        let started = Instant::now();
        p.submit(frame(0, &["__hold__400"]), false).unwrap();
        for f in 1..=4 {
            p.submit(frame(f, &[]), false).unwrap();
        }
        let queued = started.elapsed();
        assert!(queued < Duration::from_millis(250), "{queued:?}");
        let started = Instant::now();
        p.submit(frame(5, &["__hold__300"]), true).unwrap();
        assert!(started.elapsed() >= Duration::from_millis(300));
        let stats = p.finish().expect("finished");
        assert!(sticky.get().is_none(), "{:?}", sticky.get());
        assert_eq!(stats.frames, 6);
        assert_eq!(files(&dir), vec!["out.mp4"]);
    }

    /// Submits frames from 0 with the probes of `fault` at frame `at`, until `submit` fails;
    /// returns the session's error and that the pipeline ended (no hang), leaving no file.
    fn inject(
        name: &str,
        spec: impl FnOnce(&Path) -> PipelineSpec,
        at: u32,
        fault: FrameJob,
    ) -> PipelineError {
        let dir = fresh_dir(name);
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(spec(&dir), &sticky).unwrap();
        let mut fault = Some(fault);
        let mut f = 0;
        let started = Instant::now();
        loop {
            let job = if f == at {
                fault.take().unwrap()
            } else {
                frame(f, &[])
            };
            if p.submit(job, false).is_err() {
                break;
            }
            f += 1;
            assert!(
                f < 10_000 && started.elapsed() < Duration::from_secs(20),
                "no error"
            );
        }
        assert!(p.finish().is_none());
        assert_eq!(files(&dir), Vec::<String>::new(), "{name}: no file left");
        let e = sticky.get().expect("the sticky error");
        same_kind(e)
    }

    /// On the `compositor` thread a panic is `Internal` (code 6), an `NSException` in a call
    /// wrapped in `objc2::exception::catch` is `Gpu` (code 3); either ends the pipeline, `submit`
    /// returns the error instead of hanging, the sink aborts and no `*.tmp.*` stays.
    #[test]
    fn a_compositor_panic_or_nsexception_ends_the_render_with_its_code() {
        install_panic_hook();
        let e = inject(
            "panic",
            |d| video(d, 10_000),
            3,
            frame(3, &["__panic_compositor__"]),
        );
        assert_eq!(e.exit_code(), 6, "{e}");
        assert!(e.to_string().contains("compositor probe"), "{e}");
        let e = inject(
            "nsexc",
            |d| video(d, 10_000),
            2,
            frame(2, &["__nsexception__"]),
        );
        assert_eq!(e.exit_code(), 3, "{e}");
        assert!(e.to_string().contains("Objective-C exception"), "{e}");
    }

    /// An 8-bit H.264 clip of `frames` frames at 30 fps made by `ffmpeg` in a directory of its own
    /// (the render's directory must stay empty on failure).
    fn clip(name: &str, frames: u32) -> PathBuf {
        let dir = fresh_dir(&format!("{name}-clip"));
        let out = dir.join("clip.mp4");
        let status = std::process::Command::new("ffmpeg")
            .args(["-y", "-v", "error", "-nostdin", "-f", "lavfi", "-i"])
            .arg(format!(
                "testsrc2=size=32x16:rate=30,trim=end_frame={frames}"
            ))
            .args(["-c:v", "libx264", "-pix_fmt", "yuv420p"])
            .arg(&out)
            .status()
            .expect("ffmpeg on PATH");
        assert!(status.success());
        out
    }

    /// Frame `frame_idx` with one `Video` layer showing source frame `frame_idx` of `clip`.
    fn clip_frame(clip: &Path, frame_idx: u32) -> FrameJob {
        let mut job = frame(frame_idx, &[]);
        job.layers.push(video_layer(clip, 0, f64::from(frame_idx)));
        job
    }

    /// A `Video` layer of instance `instance_id` of `clip` (32×16) at source frame `frame`.
    fn video_layer(clip: &Path, instance_id: u32, frame: f64) -> OwnedLayer {
        OwnedLayer {
            shot_idx: 0,
            group: 0,
            dst_rect: [0.0, 0.0, f64::from(W), f64::from(H)],
            opacity: 1.0,
            blend: Blend::Normal,
            box_transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
            box_w: oxtrope_core::W_AFFINE,
            clip: Vec::new(),
            path: "Video[0]".to_owned(),
            payload: LayerPayload::Video(oxtrope_core::VideoLayer {
                path: clip.to_path_buf(),
                instance_id,
                frame,
                fit: oxtrope_core::VideoFit::Contain,
                size: (32, 16),
                turn: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
                box_size: (f64::from(W), f64::from(H)),
            }),
        }
    }

    /// A decoder is released after a frame that does not draw its `(path, instance_id)`: forty clip
    /// instances drawn one after another (as `Clip`s of a film) leave one decoder alive, two drawn
    /// at once two, a frame without a `Video` none; a returning instance gets a new decoder (one
    /// restart).
    #[test]
    fn decoders_of_clips_no_longer_drawn_are_released() {
        let clip = clip("release", 30);
        let (_stop, shutdown) = bounded::<oxtrope_core::Never>(0);
        let mut d = Decoders {
            live: HashMap::new(),
            ring: PipelineConfig::VIDEO.decode_ring,
            fps: 30,
            wait: Duration::from_secs(10),
            shutdown,
        };
        for i in 0..40 {
            let frames = d
                .frames(i, &[video_layer(&clip, i, f64::from(i % 30))])
                .unwrap();
            assert!(frames[0].is_some());
            assert_eq!(d.len(), 1, "frame {i}");
        }
        let two = [video_layer(&clip, 0, 3.0), video_layer(&clip, 1, 5.0)];
        assert_eq!(d.frames(40, &two).unwrap().len(), 2);
        assert_eq!(d.len(), 2);
        assert!(d.frames(41, &frame(41, &[]).layers).unwrap().is_empty());
        assert_eq!(d.len(), 0);
        assert!(d.frames(42, &[video_layer(&clip, 0, 4.0)]).unwrap()[0].is_some());
        assert_eq!(d.len(), 1);
    }

    /// A `Video` render reads its clip through the decoder of `(path, instance_id)`, created at the
    /// first `Video` layer, and writes the MP4.
    #[test]
    fn a_video_layer_renders_through_its_clip_decoder() {
        let clip = clip("render", 12);
        let dir = fresh_dir("clip-render");
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(video(&dir, 10_000), &sticky).unwrap();
        for f in 0..12 {
            p.submit(clip_frame(&clip, f), false).unwrap();
        }
        let stats = p.finish().expect("finished");
        assert!(sticky.get().is_none(), "{:?}", sticky.get());
        assert_eq!(stats.frames, 12);
        assert_eq!(files(&dir), vec!["out.mp4"]);
    }

    /// A panic on the decoder thread is `Internal` (code 6), an `NSException` in a wrapped
    /// `AVAssetReader` call `Encoder` (code 4), a decoder slower than `gpu_wait_ms` `Gpu` (code 3);
    /// each ends the render through the compositor, `submit` returns instead of hanging, the sink
    /// aborts and no file stays.
    #[test]
    fn a_decoder_fault_ends_the_render_with_its_code() {
        install_panic_hook();
        let probe = |clip: &Path, p: oxtrope_compositor::ClipProbe| {
            oxtrope_compositor::ClipProbe::arm_for(clip, p);
        };
        let c = clip("dec-panic", 30);
        probe(
            &c,
            oxtrope_compositor::ClipProbe {
                // Sample 1 tells that sample 0 is the last one at t = 0.
                panic_at: Some(1),
                ..Default::default()
            },
        );
        let e = inject("dec-panic", |d| video(d, 10_000), 0, clip_frame(&c, 0));
        assert_eq!(e.exit_code(), 6, "{e}");
        assert!(e.to_string().contains("decoder probe"), "{e}");
        let c = clip("dec-nsexc", 30);
        probe(
            &c,
            oxtrope_compositor::ClipProbe {
                nsexception_at: Some(0),
                ..Default::default()
            },
        );
        let e = inject("dec-nsexc", |d| video(d, 10_000), 1, clip_frame(&c, 1));
        assert_eq!(e.exit_code(), 4, "{e}");
        assert!(e.to_string().contains("Objective-C exception"), "{e}");
        assert!(e.to_string().contains("Video[0]"), "{e}");
        let c = clip("dec-slow", 30);
        probe(
            &c,
            oxtrope_compositor::ClipProbe {
                delay: Some(Duration::from_millis(400)),
                ..Default::default()
            },
        );
        let e = inject("dec-slow", |d| video(d, 100), 2, clip_frame(&c, 2));
        assert_eq!(e.exit_code(), 3, "{e}");
        assert!(e.to_string().contains("gpu_wait_ms"), "{e}");
    }

    /// On the `encode` thread a panic is `Internal` (code 6), the sink aborts.
    #[test]
    fn an_encode_panic_ends_the_render_with_code_6() {
        install_panic_hook();
        let e = inject(
            "encode",
            |d| video(d, 10_000),
            4,
            frame(4, &["__panic_encode__"]),
        );
        assert_eq!(e.exit_code(), 6, "{e}");
        assert!(e.to_string().contains("encode probe"), "{e}");
    }

    /// In the sink, `kVTInvalidSessionErr` from VideoToolbox (the session invalidated by the
    /// sink's probe before frame 3) is `Encoder` (code 4): `submit` returns it, the pipeline
    /// ends, the sink aborts and no `*.tmp.*` stays.
    #[test]
    fn an_invalid_vt_session_ends_the_render_with_code_4() {
        let e = inject(
            "vt-invalid",
            |d| {
                oxtrope_encode::Probe::arm_for(
                    &d.join("out.mp4"),
                    oxtrope_encode::Probe {
                        invalidate_at: Some(3),
                        ..oxtrope_encode::Probe::default()
                    },
                );
                video(d, 10_000)
            },
            u32::MAX,
            frame(0, &[]),
        );
        assert_eq!((e.code(), e.exit_code()), ("OX_ENCODER", 4), "{e}");
        assert!(e.to_string().contains("-12903"), "{e}");
    }

    /// `wait_ms` and the `--trace` span `wait`: the wait ends when the frame is in the channel. The
    /// JS thread's stamp after the send can come late (preempted under load) and even after the
    /// compositor took the frame, so the compositor stamps it too and the earlier stamp wins: the
    /// `wait` span never ends after the compositor span starts, whichever thread runs first.
    #[test]
    fn the_wait_ends_at_the_first_stamp_of_the_frame_in_the_channel() {
        let started = Instant::now();
        let ms = |d: Duration| d.as_secs_f64() * 1e3;
        // The compositor took the frame before the JS thread stamped it.
        let late = WaitEnd::new(started);
        let received = started + Duration::from_micros(700);
        late.entered(received);
        late.entered(started + Duration::from_micros(900));
        assert_eq!(late.ms(), ms(Duration::from_micros(700)));
        // The JS thread stamped it first.
        let early = WaitEnd::new(started);
        early.entered(started + Duration::from_micros(300));
        early.entered(started + Duration::from_micros(500));
        assert_eq!(early.ms(), ms(Duration::from_micros(300)));
        // No wait: zero, not the unset mark.
        let none = WaitEnd::new(started);
        none.entered(started);
        assert_eq!(none.ms(), 0.0);
    }

    /// `--trace` and `wait_ms`: a JS thread held 50 ms between its send and its stamp
    /// (`__late_stamp__`) while the compositor takes the frame at once (empty channel) and holds it
    /// 150 ms (`__hold__`, so the JS stamp lands before the frame closes): the `wait` span still
    /// ends by the compositor span's start, `wait_ms` ≤ received − called.
    #[test]
    fn a_late_js_stamp_does_not_end_the_wait_after_the_compositor_took_the_frame() {
        let dir = fresh_dir("late-stamp");
        let trace = dir.join("t.json");
        let mut spec = video(&dir, 10_000);
        spec.tools.trace = Some(trace.clone());
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(spec, &sticky).unwrap();
        for f in 0..3 {
            let timing = FrameTiming {
                called: Some(Instant::now()),
                ..FrameTiming::default()
            };
            p.submit_timed(
                frame(f, &["__late_stamp__50", "__hold__150"]),
                true,
                Some(timing),
            )
            .unwrap();
        }
        assert!(p.finish().is_some());
        let events: Vec<serde_json::Value> =
            serde_json::from_str(&std::fs::read_to_string(&trace).unwrap()).unwrap();
        let span = |name: &str, track: &str, f: u32| -> (f64, f64) {
            let tid = events
                .iter()
                .find(|e| {
                    e["ph"] == "M" && e["name"] == "thread_name" && e["args"]["name"] == track
                })
                .map(|e| e["tid"].clone())
                .expect(track);
            let e = events
                .iter()
                .find(|e| {
                    e["ph"] == "X"
                        && e["tid"] == tid
                        && e["name"] == name
                        && e["args"]["frame"] == f
                })
                .unwrap_or_else(|| panic!("{track} {name} {f}"));
            (e["ts"].as_f64().unwrap(), e["dur"].as_f64().unwrap())
        };
        for f in 0..3 {
            let (called, wait_us) = span("wait", "JS", f);
            let (received, _) = span(&format!("frame {f}"), "compositor", f);
            // 1 µs of rounding between two stamps of one clock.
            assert!(
                called + wait_us <= received + 1.0,
                "frame {f}: wait {wait_us} µs from {called}, compositor from {received}"
            );
        }
    }

    /// Compositor death while JS waits on a full `FrameJob` channel: the waiting `submit` returns
    /// the compositor's error (`select!` with `Shutdown`).
    #[test]
    fn compositor_death_with_a_full_channel_wakes_the_waiting_submit() {
        install_panic_hook();
        let dir = fresh_dir("full");
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(video(&dir, 10_000), &sticky).unwrap();
        p.submit(frame(0, &["__hold__300", "__panic_compositor__"]), false)
            .unwrap();
        // Frames 1–4 fill the channel; frame 5 waits for room until the compositor dies.
        for f in 1..=4 {
            p.submit(frame(f, &[]), false).unwrap();
        }
        let started = Instant::now();
        let e = p.submit(frame(5, &[]), false).unwrap_err();
        assert!(started.elapsed() >= Duration::from_millis(150));
        assert_eq!(e.exit_code(), 6, "{e}");
        assert!(p.finish().is_none());
        assert_eq!(files(&dir), Vec::<String>::new());
    }

    /// A stage frame whose `produced` never comes (`GpuFence` timeout): the compositor's
    /// in-flight frame passes `gpu_wait_ms` → `Gpu` (code 3); the sticky error signals the
    /// registered fence with `u64::MAX`, so the queued command buffer completes and the thread
    /// joins.
    #[test]
    fn a_stage_fence_past_gpu_wait_ms_is_code_3() {
        let device = crate::macos::gpu_device().unwrap();
        let slot = Arc::new(oxtrope_core::macos::slot::new_slot(&device, 0, W, H).unwrap());
        let fence = oxtrope_core::macos::slot::new_fence(&device).unwrap();
        let dir = fresh_dir("fence");
        let sticky = Arc::new(StickyError::new());
        sticky.register_fence(9, fence.clone());
        let p = Pipeline::start(video(&dir, 300), &sticky).unwrap();
        let mut job = frame(0, &[]);
        job.stages.push(GpuFrameHandle {
            slot_id: slot.slot_id(),
            slot,
            stage_id: 9,
            seq: 1,
            frame_index: 0,
            width: W,
            height: H,
            pixel_format: PixelFormat::Rgba8Unorm,
            ready: fence.clone(),
            grade: None,
        });
        p.submit(job, false).unwrap();
        let started = Instant::now();
        let mut f = 1;
        while p.submit(frame(f, &[]), false).is_ok() {
            f += 1;
            assert!(started.elapsed() < Duration::from_secs(10), "no timeout");
        }
        assert!(p.finish().is_none());
        let e = sticky.get().unwrap();
        assert_eq!(e.exit_code(), 3, "{e}");
        assert!(e.to_string().contains("gpu_wait_ms (300 ms)"), "{e}");
        assert_eq!(fence.value(), u64::MAX);
        assert_eq!(files(&dir), Vec::<String>::new());
    }

    /// Each frame's rasters end the cache's frame, so between frames it holds all that frame drew,
    /// and what it did not draw only up to 4 entries.
    #[test]
    fn the_rasters_of_a_frame_are_kept_until_the_next_ones() {
        let raster = raster(16);
        let cache = &raster.ends.cache;
        let draw = |frame: u32, layers: &[OwnedLayer]| {
            let out = raster.draw(u64::from(frame), frame, layers);
            cache.end_frame();
            drop(out);
        };
        let layer = |n: usize| {
            let mut l = svg("Svg[0]");
            if let LayerPayload::Svg { bytes, .. } = &mut l.payload {
                bytes.extend(format!("<!--{n}-->").bytes());
            }
            l
        };
        // A raster is whole 16 KiB pages.
        let page = 16384;
        let still: Vec<_> = (0..12).map(layer).collect();
        for frame in 0..3 {
            draw(frame, &still);
            assert_eq!(cache.kept_bytes(), 12 * page, "frame {frame}");
        }
        draw(3, &[layer(50)]);
        assert_eq!(cache.kept_bytes(), 4 * page);
    }

    /// A raster job that panics on a `raster` pool thread is caught there: that layer's result
    /// is `Internal` with the backtrace the panic hook stored (the hook logs only a panic
    /// outside any `catch_panic`, and that one stores none); the other layers rasterize.
    #[test]
    fn a_panicking_raster_job_is_internal_with_its_backtrace() {
        oxtrope_core::install_panic_hook();
        let layers = [svg("Svg[0]"), svg(PANIC_PATH)];
        let mut out = raster(256).draw(0, 3, &layers).results;
        let err = out.pop().unwrap().unwrap_err();
        assert!(out.pop().unwrap().unwrap().is_some());
        assert_eq!(err.code(), "OX_INTERNAL", "{err}");
        assert!(err.to_string().contains("panic: raster probe"), "{err}");
        let backtrace = err.backtrace().expect("a backtrace");
        assert!(
            backtrace.contains("oxtrope_engine::pipeline"),
            "{backtrace}"
        );
    }

    /// Frame `frame_idx` with an `Svg` layer for each of `paths`, its document `frame_idx`'s own.
    fn svg_frame(frame_idx: u32, paths: &[&str]) -> FrameJob {
        let mut job = frame(frame_idx, &[]);
        job.layers.extend(paths.iter().enumerate().map(|(i, path)| {
            let mut layer = svg(path);
            if let LayerPayload::Svg { bytes, .. } = &mut layer.payload {
                *bytes = format!(
                    r##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="4"><circle cx="{}.3" cy="{i}.7" r="2.4" fill="#{:06x}"/></svg>"##,
                    frame_idx % 8,
                    (frame_idx + 1) * 0x1b_35c7 % 0xff_ffff
                )
                .into_bytes();
            }
            layer
        }));
        job
    }

    /// The rasters of frame N+1 run while N's run: each of the two waits for the other to start.
    #[test]
    fn the_next_frames_rasters_run_beside_this_ones() {
        let dir = fresh_dir("ahead");
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(video(&dir, 20_000), &sticky).unwrap();
        for f in 0..2 {
            p.submit(svg_frame(f, &["__meet__ahead"]), false).unwrap();
        }
        let stats = p.finish();
        assert!(sticky.get().is_none(), "{:?}", sticky.get());
        assert_eq!(stats.unwrap().frames, 2);
    }

    /// With one frame in flight (`still`, the raw pipe) a frame's rasters start only once those of
    /// the frame before it are done, though that frame is already submitted.
    #[test]
    fn one_frame_in_flight_has_no_rasters_ahead() {
        for (name, config) in [
            ("__alone__still", PipelineConfig::STILL),
            ("__alone__raw", PipelineConfig::RAW_PIPE),
        ] {
            let dir = fresh_dir(name);
            let mut spec = video(&dir, 10_000);
            spec.config = config;
            spec.encode.mode = SinkMode::Image { transparent: false };
            spec.encode.output_path = dir.join("f-{frame}.png");
            let sticky = Arc::new(StickyError::new());
            let p = Pipeline::start(spec, &sticky).unwrap();
            for f in 0..2 {
                // The second fails only after an error of the first, which is then the sticky one.
                let _ = p.submit(svg_frame(f, &[name]), false);
            }
            let stats = p.finish();
            assert!(sticky.get().is_none(), "{name}: {:?}", sticky.get());
            assert_eq!(stats.unwrap().frames, 2);
        }
    }

    /// A PNG sequence of `frames`, submitted in that order, waiting for each write or not: its files.
    fn pngs(name: &str, frames: &[u32], wait: bool) -> Vec<(String, Vec<u8>)> {
        let dir = fresh_dir(name);
        let mut spec = video(&dir, 10_000);
        spec.encode.mode = SinkMode::Image { transparent: false };
        spec.encode.output_path = dir.join("f-{frame}.png");
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(spec, &sticky).unwrap();
        for &f in frames {
            // Uneven, so that a frame's rasters are often ready before those of the one before it.
            let slow = if f % 2 == 0 { "__slow__9" } else { "Svg[0]" };
            p.submit(svg_frame(f, &[slow, "Svg[1]", "Svg[2]"]), wait)
                .unwrap();
        }
        assert!(p.finish().is_some(), "{:?}", sticky.get());
        let read = |f: String| {
            let bytes = std::fs::read(dir.join(&f)).unwrap();
            (f, bytes)
        };
        files(&dir).into_iter().map(read).collect()
    }

    /// Every frame has the same bytes one at a time and in flight, in order and out of it.
    #[test]
    fn frames_in_flight_in_any_order_have_the_same_bytes() {
        let in_order: Vec<u32> = (0..16).collect();
        let alone = pngs("alone", &in_order, true);
        assert_eq!(alone.len(), 16);
        assert!(alone.windows(2).all(|w| w[0].1 != w[1].1));
        assert!(pngs("in-flight", &in_order, false) == alone);
        let mixed: Vec<u32> = (0..16).map(|i| i * 7 % 16).collect();
        assert!(pngs("mixed", &mixed, false) == alone);
    }

    /// The session's error is the first in the order of the frames, not of the threads, and names
    /// its own frame, layer and path: a frame ahead that fails first waits for its turn.
    #[test]
    fn a_frame_aheads_error_waits_for_its_turn() {
        install_panic_hook();
        let bad = |f: u32, path: &str| {
            let mut job = svg_frame(f, &["Svg[0]", path]);
            if let LayerPayload::Svg { bytes, .. } = &mut job.layers[2].payload {
                *bytes = b"<svg".to_vec();
            }
            job
        };
        for (name, first, frame) in [
            ("both", bad(0, "__slow__150"), 0),
            ("ahead", svg_frame(0, &["__slow__150"]), 1),
        ] {
            let dir = fresh_dir(name);
            let sticky = Arc::new(StickyError::new());
            let p = Pipeline::start(video(&dir, 10_000), &sticky).unwrap();
            p.submit(first, false).unwrap();
            let _ = p.submit(bad(1, "Late[1]"), false);
            assert!(p.finish().is_none());
            let e = sticky.get().unwrap();
            assert_eq!((e.code(), e.exit_code()), ("OX_SCENE", 1), "{e}");
            let (path, at) = (
                ["__slow__150", "Late[1]"][frame],
                format!("(frame {frame}, stage -, layer 2)"),
            );
            assert!(e.to_string().contains(path), "{e}");
            assert!(e.to_string().ends_with(&at), "{e}");
            assert_eq!(files(&dir), Vec::<String>::new());
        }
    }

    /// An abort while the rasters of two frames run ends at their next layers, joins the threads
    /// and leaves no file.
    #[test]
    fn an_abort_stops_the_rasters_of_both_frames() {
        let dir = fresh_dir("abort-rasters");
        let sticky = Arc::new(StickyError::new());
        let p = Pipeline::start(video(&dir, 10_000), &sticky).unwrap();
        // 6 s of work on 4 threads.
        for f in 0..2 {
            p.submit(svg_frame(f, &["__slow__100"; 120]), false)
                .unwrap();
        }
        std::thread::sleep(Duration::from_millis(50));
        let started = Instant::now();
        sticky.record(PipelineError::usage("session aborted"));
        p.abort();
        assert!(started.elapsed() < Duration::from_secs(2), "{started:?}");
        assert_eq!(files(&dir), Vec::<String>::new());
    }

    /// A frame goes ahead only when its rasters are bounded and none of its documents is being
    /// drawn by the frame before it; it starts when its turn comes.
    #[test]
    fn a_frame_goes_ahead_within_the_bound_and_never_draws_a_document_twice() {
        let Raster {
            pool,
            ends,
            ready,
            _open,
        } = raster(16);
        let job = |ticket: u64, job: FrameJob| Waiting {
            ticket,
            queued: Queued {
                job,
                timing: None,
                waited: Arc::new(WaitEnd::new(Instant::now())),
            },
            received: Instant::now(),
            rasters: Rasters::Later,
        };
        // Whether each frame's rasters started, the first one's still on the pool.
        let started = |second: FrameJob, busy: bool, bytes: u64| {
            let mut waiting = VecDeque::from([job(0, svg_frame(0, &["Svg[0]"])), job(1, second)]);
            start_rasters(&mut waiting, busy, bytes, &pool, &ends);
            let states: Vec<bool> = waiting
                .iter()
                .map(|f| !matches!(f.rasters, Rasters::Later))
                .collect();
            for _ in states.iter().filter(|s| **s) {
                rasterized(&mut waiting, ready.recv().unwrap());
            }
            // Its turn: the frame before it is composited.
            if states == [true, false] {
                waiting.pop_front();
                start_rasters(&mut waiting, false, bytes, &pool, &ends);
                rasterized(&mut waiting, ready.recv().unwrap());
                assert!(matches!(waiting[0].rasters, Rasters::Ready(_)));
            }
            states
        };
        // A layer of 8 × 4 px: 128 bytes.
        let two = || svg_frame(1, &["Svg[0]", "Svg[1]"]);
        assert_eq!(started(two(), false, 256), [true, true]);
        assert_eq!(started(two(), false, 255), [true, false], "over the bound");
        assert_eq!(started(two(), true, 127), [false, false], "before its turn");
        let same = svg_frame(0, &["Svg[0]", "Svg[1]"]);
        assert_eq!(started(same, false, 1 << 20), [true, false], "one document");
    }
}
