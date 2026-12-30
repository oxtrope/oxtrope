//! The clip decoder of the `Video` primitive, neutral part: Oxtrope's frame grid, the decoder
//! thread per `(src, instance_id)` that reads sequentially into the `decode_ring` ring, the restart
//! of its reader for a frame outside the ring, and the `fit` of a frame in the layer's box. The
//! platform reader (`AVAssetReader`) is in `src/macos/video.rs`.

use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::thread::JoinHandle;
use std::time::Instant;

use crossbeam_channel::{Receiver, Sender, at, bounded, select, unbounded};
use oxtrope_core::{
    CompositeLayer, ErrorContext, FrameBuffer, PipelineError, Shutdown, VideoFit, catch_panic,
};

/// A presentation time `value / timescale` seconds (`CMTime`); `timescale > 0`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pts {
    pub value: i64,
    pub timescale: i32,
}

/// The time of composition frame `frame`: `t = frame / fps` (`useVideo().fps`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameTime {
    /// Finite, ≥ 0 (a `useSubFrames` frame may be fractional).
    pub frame: f64,
    pub fps: u32,
}

impl FrameTime {
    /// Whether a sample at `pts` is at or before `t` (`pts ≤ t`), compared as
    /// `value · fps ≤ frame · timescale`: exact for whole frames (every product is an integer
    /// below 2^53 for any clip shorter than ~10^5 hours at the largest `CMTime` timescales).
    pub fn shows(self, pts: Pts) -> bool {
        pts.value as f64 * f64::from(self.fps) <= self.frame * f64::from(pts.timescale)
    }

    /// `t` in seconds.
    pub fn seconds(self) -> f64 {
        self.frame / f64::from(self.fps)
    }

    /// Where a reader starts for `t`, never after it: `frame / fps` exactly for a whole frame, else
    /// `floor(frame · 1000) / (fps · 1000)`.
    pub fn start_pts(self) -> Pts {
        let fps = self.fps.clamp(1, i32::MAX as u32 / 1000) as i32;
        if self.frame.fract() == 0.0 && self.frame < i64::MAX as f64 {
            Pts {
                value: self.frame as i64,
                timescale: fps,
            }
        } else {
            Pts {
                value: (self.frame * 1000.0).floor().min(i64::MAX as f64) as i64,
                timescale: fps * 1000,
            }
        }
    }

    /// `self ≥ other` as times, compared without division.
    fn at_or_after(self, other: FrameTime) -> bool {
        self.frame * f64::from(other.fps) >= other.frame * f64::from(self.fps)
    }
}

/// The color tags of a clip that its buffer's format does not carry, read from its first buffer:
/// the matrix and the chroma location. The range and the sample depth are the buffer's format
/// (`420f`/`xf20`, `x420`/`xf20`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct YuvColor {
    pub bt601: bool,
    pub chroma_center: bool,
}

impl DecodedFrame {
    /// The `VideoYuv` flags for this frame: `BIT0 bt601`, `BIT1 full_range`, `BIT2 chroma_center`,
    /// `BIT4 ten_bit`.
    pub fn flags(&self) -> u32 {
        let bit = |on: bool, flag: u32| if on { flag } else { 0 };
        let format = self.buffer.format();
        bit(self.color.bt601, CompositeLayer::FLAG_BT601)
            | bit(format.is_full_range(), CompositeLayer::FLAG_FULL_RANGE)
            | bit(self.color.chroma_center, CompositeLayer::FLAG_CHROMA_CENTER)
            | bit(format.is_ten_bit(), CompositeLayer::FLAG_TEN_BIT)
    }
}

/// One decoded sample: a YUV [`FrameBuffer`] (`420v`, `x420`, `420f` or `xf20`) with the clip's
/// color tags and its presentation time.
#[derive(Debug)]
pub struct DecodedFrame {
    pub buffer: FrameBuffer,
    pub color: YuvColor,
    pub pts: Pts,
}

/// A decoded frame as the `compositor` thread holds it: the ring's current frame and every
/// in-flight composite that samples it share one buffer.
pub type FrameRef = Rc<DecodedFrame>;

/// What the probe of a clip file found: the display size of its video track (its natural size
/// turned by its `preferredTransform`) and that turn.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ClipInfo {
    pub width: u32,
    pub height: u32,
    /// The quarter turn or mirror, as a CSS `matrix()` from the normalized display position to the
    /// normalized position in the decoded frame ([`IDENTITY`] for none).
    pub turn: [f64; 6],
}

/// The identity `matrix()`.
pub const IDENTITY: [f64; 6] = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];

/// The turn of a track whose `preferredTransform` has the linear part `[a, b; c, d]` (CoreGraphics:
/// `x' = a·x + c·y`, `y' = b·x + d·y`, y down), if it is a quarter turn or a mirror: returns the
/// display size of a `w × h` frame and the [`ClipInfo::turn`] matrix. Any other angle: `None`.
pub fn quarter_turn(
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    w: u32,
    h: u32,
) -> Option<((u32, u32), [f64; 6])> {
    let unit = |v: f64| v == 1.0 || v == -1.0;
    if b == 0.0 && c == 0.0 && unit(a) && unit(d) {
        // u' = u or 1 − u, v' = v or 1 − v: its own inverse.
        Some(((w, h), [a, 0.0, 0.0, d, (1.0 - a) / 2.0, (1.0 - d) / 2.0]))
    } else if a == 0.0 && d == 0.0 && unit(b) && unit(c) {
        // u' = v or 1 − v (by c), v' = u or 1 − u (by b); inverted: u from v', v from u'.
        Some(((h, w), [0.0, c, b, 0.0, (1.0 - b) / 2.0, (1.0 - c) / 2.0]))
    } else {
        None
    }
}

/// `m ∘ n` of two CSS `matrix()` values (`n` first).
pub fn compose(m: [f64; 6], n: [f64; 6]) -> [f64; 6] {
    [
        m[0] * n[0] + m[2] * n[1],
        m[1] * n[0] + m[3] * n[1],
        m[0] * n[2] + m[2] * n[3],
        m[1] * n[2] + m[3] * n[3],
        m[0] * n[4] + m[2] * n[5] + m[4],
        m[1] * n[4] + m[3] * n[5] + m[5],
    ]
}

/// The quarter turn `turn` ([`ClipInfo::turn`]) applied after `fit`: the box position goes on
/// into the decoded frame, and the `src_uv` crop, an axis-aligned rectangle in display space, is
/// the same rectangle in the frame. A quarter turn maps the unit square onto itself, so where the
/// layer draws does not change.
pub fn apply_turn(
    turn: [f64; 6],
    box_transform: [f64; 6],
    src_uv: [f64; 4],
) -> ([f64; 6], [f64; 4]) {
    let at = |x: f64, y: f64| {
        (
            turn[0] * x + turn[2] * y + turn[4],
            turn[1] * x + turn[3] * y + turn[5],
        )
    };
    let (x0, y0) = at(src_uv[0], src_uv[1]);
    let (x1, y1) = at(src_uv[2], src_uv[3]);
    (
        compose(turn, box_transform),
        [x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1)],
    )
}

/// What a decoder thread reads: the platform's `AVAssetReader` reader, or a test mock. Created and
/// used on the decoder thread only.
pub trait ClipReader {
    /// (Re)starts reading at `timeRange = [from, ∞)`, never after `from`: the first sample read is
    /// the one shown at `from` (its pts may be reported as the range start), the clip's first
    /// sample when `from` is before it, or the last sample when `from` is past the end.
    fn start(&mut self, from: FrameTime) -> Result<(), PipelineError>;
    /// The next sample in presentation order; `None` at the end.
    fn next_frame(&mut self) -> Result<Option<DecodedFrame>, PipelineError>;
    /// The start of the track's time range (its first sample), if known.
    fn first_time(&self) -> Option<Pts>;
    /// One nominal sample duration of the track, if known: a restart begins this much before `t`.
    fn frame_duration(&self) -> Option<Pts>;
}

/// Starts `reader` so that its first sample is the one shown at `from` or an earlier one, and
/// returns that first sample. It starts one nominal sample duration before `from`: `AVAssetReader`
/// reports the range start as the pts of the sample it trims there, so the sample shown at `from`
/// then comes after it with its own pts, and a step back within that sample needs no restart. A
/// reader may begin after the sample shown at `from` (`AVAssetReader` on HEVC begins at a later
/// sync sample): while its first sample is after `from` and the clip has samples at or before
/// `from`, it starts again 1 s earlier, then 2 s, 4 s, … down to the track's start; the owner reads
/// on from there to `from`.
fn start_at<R: ClipReader>(
    reader: &mut R,
    from: FrameTime,
) -> Result<Option<DecodedFrame>, PipelineError> {
    // `at` at or before the track's first sample: nothing earlier to start at.
    let before_clip = |r: &R, at: FrameTime| {
        r.first_time().is_some_and(|first| {
            at.frame * f64::from(first.timescale) <= first.value as f64 * f64::from(at.fps)
        })
    };
    let lead = reader
        .frame_duration()
        .filter(|d| d.value > 0 && d.timescale > 0)
        .map_or(0.0, |d| {
            d.value as f64 / f64::from(d.timescale) * f64::from(from.fps)
        });
    let mut at = FrameTime {
        frame: (from.frame - lead).max(0.0),
        ..from
    };
    let mut back = 1.0;
    loop {
        reader.start(at)?;
        let first = reader.next_frame()?;
        match &first {
            Some(f) if !from.shows(f.pts) && at.frame > 0.0 && !before_clip(reader, at) => {
                at = FrameTime {
                    frame: (at.frame - back * f64::from(at.fps)).max(0.0),
                    ..at
                };
                back *= 2.0;
            }
            _ => return Ok(first),
        }
    }
}

/// A message of the decoder thread, tagged with the restart it answers.
enum Msg {
    Frame(DecodedFrame),
    End,
    Failed(PipelineError),
}

struct Tagged {
    generation: u64,
    msg: Msg,
}

/// The decoder of one `(src, instance_id)`, owned by the `compositor` thread: a thread reads the
/// clip sequentially ahead into a channel of `decode_ring − 2` frames, so with the current frame
/// and the next one the ring holds `decode_ring`. A frame outside the ring (the first request, a
/// frame before the current one, a jump of more than `decode_ring` composition frames ahead)
/// restarts the reader at its time.
pub struct ClipDecoder {
    path: PathBuf,
    restart: Option<Sender<(u64, FrameTime)>>,
    frames: Receiver<Tagged>,
    thread: Option<JoinHandle<()>>,
    ring: usize,
    generation: u64,
    /// The composition frame of the last request.
    last: Option<FrameTime>,
    /// The last sample with `pts ≤ t` of the last request (or the first sample of a reader started
    /// at 0, for a `t` before it).
    current: Option<FrameRef>,
    /// The sample after `current`, read to know `current` is the last one with `pts ≤ t`.
    next: Option<FrameRef>,
    /// The reader of the current generation reached the end.
    ended: bool,
    /// When `current` is the first sample of a restart: a time it is known to be shown at,
    /// whatever its pts says (`AVAssetReader` reports the range start as the pts of the sample it
    /// trims, which may be after the sample's own start): the restart's request time, or time 0
    /// when the request came before the clip's first sample.
    shown_from: Option<FrameTime>,
}

impl std::fmt::Debug for ClipDecoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ClipDecoder")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

/// Where a frame wait ends: the `gpu_wait_ms` limit and the session's `Shutdown`.
#[derive(Clone, Copy)]
pub struct Wait<'a> {
    pub deadline: Instant,
    pub limit_ms: u128,
    pub shutdown: &'a Shutdown,
}

impl ClipDecoder {
    /// Starts the decoder thread of the clip at `path`; `open` builds the reader on that thread, at
    /// the first request. `ring` = `decode_ring`.
    pub fn spawn<R, F>(
        path: &Path,
        ring: u8,
        shutdown: Shutdown,
        open: F,
    ) -> Result<Self, PipelineError>
    where
        R: ClipReader,
        F: FnOnce() -> Result<R, PipelineError> + Send + 'static,
    {
        let ring = usize::from(ring.max(3));
        let (restart_tx, restart_rx) = unbounded::<(u64, FrameTime)>();
        let (frames_tx, frames_rx) = bounded::<Tagged>(ring - 2);
        let thread = std::thread::Builder::new()
            .name("oxtrope-decode".into())
            .spawn(move || decoder_thread(open, &restart_rx, &frames_tx, &shutdown))
            .map_err(|e| PipelineError::internal(format!("decoder thread: {e}")))?;
        Ok(Self {
            path: path.to_path_buf(),
            restart: Some(restart_tx),
            frames: frames_rx,
            thread: Some(thread),
            ring,
            generation: 0,
            last: None,
            current: None,
            next: None,
            ended: false,
            shown_from: None,
        })
    }

    /// The last sample with `pts ≤ t`; for a `t` before the clip's first sample, that first sample.
    /// Waits for the decoder thread in a `select!` with `Shutdown` and the `gpu_wait_ms` limit
    /// (past it: code 3).
    pub fn frame_at(&mut self, t: FrameTime, wait: Wait<'_>) -> Result<FrameRef, PipelineError> {
        let outside = match (self.last, &self.current) {
            (Some(last), Some(current)) => {
                let known = self.shown_from.is_some_and(|from| t.at_or_after(from));
                let before = !t.shows(current.pts) && !known;
                before || t.frame - last.frame > self.ring as f64
            }
            _ => true,
        };
        self.last = Some(t);
        if outside {
            self.restart_at(t, wait)?;
        }
        loop {
            if let Some(next) = &self.next {
                if !t.shows(next.pts) {
                    break;
                }
                self.current = self.next.take();
                self.shown_from = None;
                continue;
            }
            if self.ended {
                break;
            }
            match self.receive(t, wait)? {
                Some(frame) => {
                    let frame = Rc::new(frame);
                    if self.current.is_none() {
                        self.current = Some(frame);
                    } else {
                        self.next = Some(frame);
                    }
                }
                None => self.ended = true,
            }
        }
        self.current.clone().ok_or_else(|| {
            PipelineError::usage(format!("clip {} has no video frame", self.path.display()))
        })
    }

    /// Restarts the reader at `t` ([`start_at`]: its first sample is at or before `t` unless `t` is
    /// before the clip): a first sample after `t` means `t` is before the clip's first sample,
    /// which is then shown for every time before it, with no restart at 0.
    fn restart_at(&mut self, t: FrameTime, wait: Wait<'_>) -> Result<(), PipelineError> {
        self.send_restart(t)?;
        match self.receive(t, wait)? {
            Some(f) => {
                self.shown_from = Some(if t.shows(f.pts) {
                    t
                } else {
                    FrameTime { frame: 0.0, ..t }
                });
                self.current = Some(Rc::new(f));
            }
            None => self.ended = true,
        }
        Ok(())
    }

    fn send_restart(&mut self, from: FrameTime) -> Result<(), PipelineError> {
        self.generation += 1;
        self.current = None;
        self.next = None;
        self.ended = false;
        self.shown_from = None;
        let sent = self
            .restart
            .as_ref()
            .map(|r| r.send((self.generation, from)));
        match sent {
            Some(Ok(())) => Ok(()),
            _ => Err(self.gone()),
        }
    }

    /// The next sample of the current generation (`None`: the end), dropping those of an earlier
    /// one.
    fn receive(
        &mut self,
        t: FrameTime,
        wait: Wait<'_>,
    ) -> Result<Option<DecodedFrame>, PipelineError> {
        loop {
            let tagged = select! {
                recv(self.frames) -> m => m.map_err(|_| self.gone())?,
                recv(wait.shutdown) -> _ => {
                    return Err(PipelineError::internal("the clip decoder stopped at Shutdown"));
                },
                recv(at(wait.deadline)) -> _ => {
                    return Err(PipelineError::Gpu {
                        ctx: ErrorContext::default(),
                        msg: format!(
                            "the clip decoder did not deliver frame {} of {} within gpu_wait_ms ({} ms)",
                            t.frame,
                            self.path.display(),
                            wait.limit_ms
                        ),
                    });
                },
            };
            if tagged.generation != self.generation {
                continue;
            }
            return match tagged.msg {
                Msg::Frame(f) => Ok(Some(f)),
                Msg::End => Ok(None),
                Msg::Failed(e) => Err(e),
            };
        }
    }

    fn gone(&self) -> PipelineError {
        PipelineError::internal(format!(
            "the decoder thread of {} ended",
            self.path.display()
        ))
    }
}

impl Drop for ClipDecoder {
    fn drop(&mut self) {
        // Disconnects the restart channel and the frame channel: the thread ends at its next wait.
        self.restart = None;
        let (_, empty) = bounded(0);
        drop(std::mem::replace(&mut self.frames, empty));
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// The loop of one decoder thread: waits for a restart, starts the reader there, then reads sample
/// after sample into the bounded frame channel until the end, a newer restart, the owner's drop or
/// `Shutdown`. A reader error goes to the owner, which fails the frame; a panic (caught here, never
/// across the thread's boundary) goes to it as `Internal` and ends the thread, since its state is
/// not consistent after one.
fn decoder_thread<R, F>(
    open: F,
    restart: &Receiver<(u64, FrameTime)>,
    frames: &Sender<Tagged>,
    shutdown: &Shutdown,
) where
    R: ClipReader,
    F: FnOnce() -> Result<R, PipelineError>,
{
    let mut open = Some(open);
    let mut reader: Option<R> = None;
    let mut pending: Option<(u64, FrameTime)> = None;
    'restart: loop {
        let mut request = match pending.take() {
            Some(r) => r,
            None => select! {
                recv(restart) -> r => match r {
                    Ok(r) => r,
                    Err(_) => break,
                },
                recv(shutdown) -> _ => break,
            },
        };
        // Only the latest restart matters.
        while let Ok(r) = restart.try_recv() {
            request = r;
        }
        let (generation, from) = request;
        let started = catch_panic(|| {
            if reader.is_none() {
                let open = open
                    .take()
                    .ok_or_else(|| PipelineError::internal("the clip reader failed to open"))?;
                reader = Some(open()?);
            }
            start_at(reader.as_mut().expect("opened above"), from)
        });
        let mut panicked = false;
        let mut msg = match started {
            Ok(Ok(Some(f))) => Some(Msg::Frame(f)),
            Ok(Ok(None)) => Some(Msg::End),
            Ok(Err(e)) => Some(Msg::Failed(e)),
            Err(panic) => {
                panicked = true;
                Some(Msg::Failed(panic))
            }
        };
        loop {
            let m = match msg.take() {
                Some(m) => m,
                None => match catch_panic(|| reader.as_mut().expect("started").next_frame()) {
                    Ok(Ok(Some(f))) => Msg::Frame(f),
                    Ok(Ok(None)) => Msg::End,
                    Ok(Err(e)) => Msg::Failed(e),
                    Err(panic) => {
                        panicked = true;
                        Msg::Failed(panic)
                    }
                },
            };
            let last = !matches!(m, Msg::Frame(_));
            select! {
                send(frames, Tagged { generation, msg: m }) -> sent => if sent.is_err() { break 'restart },
                recv(restart) -> r => match r {
                    Ok(r) => {
                        pending = Some(r);
                        continue 'restart;
                    }
                    Err(_) => break 'restart,
                },
                recv(shutdown) -> _ => break 'restart,
            }
            if panicked {
                break 'restart;
            }
            if last {
                continue 'restart;
            }
        }
    }
}

/// `fit` of a `vw × vh` clip (its display size) in the layer's `bw × bh` box (layer px, `VideoRef`
/// `w, h`) as CSS `object-fit` with the default `object-position` (centred), which CSS computes in
/// the box's own px whatever transform draws it (the lowering composes `fit` into
/// `box_transform`/`src_uv`). `box_transform` maps the normalized position in `dst_rect` to the
/// normalized position in the box. `fill` keeps both; `contain` maps the box onto the centred
/// content rectangle, so the layer draws only there; `cover` crops `src_uv` to the centred visible
/// part of the clip. Returns `(box_transform, src_uv)`.
pub fn fit_video(
    fit: VideoFit,
    (vw, vh): (f64, f64),
    (bw, bh): (f64, f64),
    box_transform: [f64; 6],
) -> ([f64; 6], [f64; 4]) {
    let [a, b, c, d, e, f] = box_transform;
    let full = [0.0, 0.0, 1.0, 1.0];
    if fit == VideoFit::Fill || vw <= 0.0 || vh <= 0.0 || bw <= 0.0 || bh <= 0.0 {
        return (box_transform, full);
    }
    match fit {
        VideoFit::Contain => {
            let s = (bw / vw).min(bh / vh);
            let (sx, sy) = (vw * s / bw, vh * s / bh);
            let (ox, oy) = ((1.0 - sx) / 2.0, (1.0 - sy) / 2.0);
            (
                [a / sx, b / sy, c / sx, d / sy, (e - ox) / sx, (f - oy) / sy],
                full,
            )
        }
        VideoFit::Cover => {
            let s = (bw / vw).max(bh / vh);
            let (uw, uh) = (bw / (vw * s), bh / (vh * s));
            (
                box_transform,
                [
                    (1.0 - uw) / 2.0,
                    (1.0 - uh) / 2.0,
                    (1.0 + uw) / 2.0,
                    (1.0 + uh) / 2.0,
                ],
            )
        }
        VideoFit::Fill => unreachable!("returned above"),
    }
}

#[cfg(test)]
mod tests;
