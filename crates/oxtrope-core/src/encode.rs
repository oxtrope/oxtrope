//! The sink side of the pipeline: `EncodeJob` and the `FrameSink` trait with its configuration.

use std::path::PathBuf;

use crate::{FrameBuffer, OutputTarget, PipelineError};

/// One composited frame from the `compositor` thread to `encode`; the sink computes the `pts`
/// itself.
#[derive(Debug)]
pub struct EncodeJob {
    pub frame_idx: u32,
    pub buffer: FrameBuffer,
}

/// What a sink writes.
#[derive(Debug, Clone, PartialEq)]
pub enum SinkMode {
    /// An MP4; `preset` = `--encode-preset`; `audio` = the sound tracks (`--audio` or the declared
    /// tracks), mixed and muxed after the video is closed.
    Video {
        codec: VideoCodec,
        preset: EncodePreset,
        audio: Option<AudioMux>,
    },
    /// PNG: a single file or the `{frame}` pattern; `transparent` = `--transparent`.
    Image { transparent: bool },
    /// `--raw-rgba`: straight RGBA8 rows to `stdout`, the compositor's straight `Bgra8` swizzled;
    /// `transparent` = `--transparent` (without it each pixel is flattened over opaque black, as in
    /// a PNG without `--transparent`).
    RawPipe { transparent: bool },
}

/// The sound of an MP4: the resolved track list, mixed and muxed after the video is closed. Each
/// `--audio=<file>[@<frame>]` is one track `{ path, start_frame }`; without `--audio` the tracks
/// of `CompositionSpec.audio(props)`. Time in composition frames; with `--frames=a-b` the sink
/// shifts every track by `a`, the composition frame of its first output frame. A list without
/// tracks is no sound.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct AudioMux {
    pub tracks: Vec<MuxTrack>,
}

/// One track of the mix: `path` a sound file; `start_frame` = `at`, the composition frame where the
/// track starts; `trim_start..trim_end` the part of the file in frames at the film's fps (`trim_end`
/// `None` = to the file's end); `volume` the gain keyframes, linear between them, held before the
/// first and after the last (none = gain 1).
#[derive(Debug, Clone, PartialEq)]
pub struct MuxTrack {
    pub path: PathBuf,
    pub start_frame: u32,
    pub trim_start: u32,
    pub trim_end: Option<u32>,
    pub volume: Vec<GainKey>,
}

/// A gain keyframe of a track: at composition frame `frame`, gain `gain` (1 = unchanged).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GainKey {
    pub frame: u32,
    pub gain: f32,
}

impl MuxTrack {
    /// A ready file from composition frame `start_frame`, whole, at gain 1 (`--audio`).
    pub fn file(path: impl Into<PathBuf>, start_frame: u32) -> Self {
        Self {
            path: path.into(),
            start_frame,
            trim_start: 0,
            trim_end: None,
            volume: Vec::new(),
        }
    }

    /// How messages name track `index` (0-based) of the list: `sound track 2 (voice.wav)`.
    pub fn name(&self, index: usize) -> String {
        format!("sound track {} ({})", index + 1, self.path.display())
    }
}

impl AudioMux {
    /// The list's rules, for any caller of the session: a trim that ends after it starts, keyframes
    /// at increasing frames, gains finite and ≥ 0; otherwise `OX_USAGE`.
    pub fn check(&self) -> Result<(), PipelineError> {
        for (i, t) in self.tracks.iter().enumerate() {
            let name = || t.name(i);
            if let Some(end) = t.trim_end
                && end <= t.trim_start
            {
                return Err(PipelineError::usage(format!(
                    "{}: trim [{}, {end}] ends before it starts",
                    name(),
                    t.trim_start
                )));
            }
            if let Some(k) = t
                .volume
                .iter()
                .find(|k| !(k.gain.is_finite() && k.gain >= 0.0))
            {
                return Err(PipelineError::usage(format!(
                    "{}: gain {} at frame {}: a gain is a finite number ≥ 0",
                    name(),
                    k.gain,
                    k.frame
                )));
            }
            if let Some(w) = t.volume.windows(2).find(|w| w[1].frame <= w[0].frame) {
                return Err(PipelineError::usage(format!(
                    "{}: volume keyframe at frame {} after frame {}: keyframes go at increasing \
                     frames",
                    name(),
                    w[1].frame,
                    w[0].frame
                )));
            }
        }
        Ok(())
    }
}

impl SinkMode {
    /// The output sizes this mode can write: every `Video` output is 4:2:0, whose crop unit is 2
    /// luma samples in each axis (H.264: ISO/IEC 14496-10, §7.4.2.1.1 `CropUnitX`/`CropUnitY`;
    /// HEVC alike), so an odd width or height is `OX_USAGE` (code 2) naming the even-size rule;
    /// images and raw RGBA take any size. Checked at `configure` before any thread or pool
    /// exists, and by every `Video` sink.
    pub fn check_output_size(&self, width: u32, height: u32) -> Result<(), PipelineError> {
        match self {
            Self::Video { .. } if !width.is_multiple_of(2) || !height.is_multiple_of(2) => {
                Err(PipelineError::usage(format!(
                    "video output {width}x{height}: 4:2:0 video has even sides only; \
                     choose a --scale that gives an even width and height"
                )))
            }
            _ => Ok(()),
        }
    }
}

/// The codec of a `Video` sink.
#[derive(Debug, Clone, PartialEq)]
pub enum VideoCodec {
    /// `--codec=h264`: VideoToolbox `Quality` in `0..=1` (`--quality`, else the profile's).
    H264 { quality: f32 },
    /// `--codec=hevc`: VideoToolbox HEVC, `Quality` as for H.264; `bit10` =
    /// `--pixel-format=yuv420p10le` (`Main10`, `x420` input).
    Hevc { quality: f32, bit10: bool },
    /// `--codec=x264`: `libx264` in an `ffmpeg` process behind a pipe; `crf` = `--crf` (default
    /// 18), `preset` the x264 preset of the encode preset.
    X264 { crf: u8, preset: String },
}

/// `--encode-preset`: `Final` = the codec's full quality; `Draft` = faster: VideoToolbox at a lower
/// `Quality` without frame reordering, x264 at `veryfast`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EncodePreset {
    Final,
    Draft,
}

impl VideoCodec {
    /// `--codec=h264` with the `Quality` of `preset` (`Final` 0.75, `Draft` 0.55); `--quality`
    /// overrides it.
    pub fn h264(preset: EncodePreset) -> Self {
        Self::H264 {
            quality: match preset {
                EncodePreset::Final => 0.75,
                EncodePreset::Draft => 0.55,
            },
        }
    }

    /// `--codec=hevc` with the `Quality` of `preset` (`Final` 0.75, `Draft` 0.55); `--quality`
    /// overrides it.
    pub fn hevc(preset: EncodePreset, bit10: bool) -> Self {
        Self::Hevc {
            quality: match preset {
                EncodePreset::Final => 0.75,
                EncodePreset::Draft => 0.55,
            },
            bit10,
        }
    }

    /// `--codec=x264`: `--crf`, else 18; the x264 preset `medium` (`Final`) or `veryfast`
    /// (`Draft`).
    pub fn x264(preset: EncodePreset, crf: Option<u8>) -> Self {
        Self::X264 {
            crf: crf.unwrap_or(18),
            preset: match preset {
                EncodePreset::Final => "medium",
                EncodePreset::Draft => "veryfast",
            }
            .to_owned(),
        }
    }

    /// The VideoToolbox `Quality` of a VT codec; `None` for x264.
    pub fn vt_quality(&self) -> Option<f32> {
        match *self {
            Self::H264 { quality } | Self::Hevc { quality, .. } => Some(quality),
            Self::X264 { .. } => None,
        }
    }
}

/// The configuration of one sink.
#[derive(Debug, Clone, PartialEq)]
pub struct EncodeConfig {
    /// A file path or a `{frame}` pattern.
    pub output_path: PathBuf,
    /// Output dimensions after scaling: `round(W·scale) × round(H·scale)`.
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub mode: SinkMode,
}

/// What a sink wrote (JS DTO `EncodeStatsDto`).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct EncodeStats {
    pub frames: u32,
    pub bytes: u64,
    pub encode_ms_p50: f64,
}

/// A sink: created, used and destroyed on the `encode` thread from the platform factory, so it is
/// not `Send`.
pub trait FrameSink {
    /// What the compositor writes for this sink: `output_target(&EncodeConfig)` of
    /// `oxtrope-encode`.
    fn output(&self) -> OutputTarget;
    fn submit_frame(&mut self, job: EncodeJob) -> Result<(), PipelineError>;
    /// Flush and the last `rename`s.
    fn finish(self: Box<Self>) -> Result<EncodeStats, PipelineError>;
    /// Shutdown after an error: unfinished temporary files are removed.
    fn abort(self: Box<Self>);
}
