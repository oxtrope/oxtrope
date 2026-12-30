//! The sound of an MP4: the resolved track list (`AudioMux`: each `--audio`, or the declared tracks
//! of `CompositionSpec.audio`), where each track's sound goes in the output, its gain curve, and
//! the `X264PipeSink` mux pass (the mix as a temporary `.m4a`, then a second `ffmpeg` process,
//! `-c:v copy`). The mix itself is AVFoundation (`macos/audio.rs`), once per film.

use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant, SystemTime};

use oxtrope_core::{AudioMux, CancelHandle, MuxTrack, PipelineError, catch_panic};

use crate::encoder_error;

/// The AAC-LC bit rate of the mux.
pub(crate) const AAC_BIT_RATE: u32 = 192_000;

/// Where a track's sound sits in an output of `frames` frames at `fps` whose frame 0 is composition
/// frame `first_frame` (`at` is a composition frame, `trim` the part of the file in frames at the
/// film's fps, and with `--frames=a-b` every track starts `a` frames earlier): the part of the file
/// from `src_start` seconds, `len` seconds long, placed at `dst_start` seconds of the output. A
/// track is cut at the output's end and at the end of its trim or file; it is not padded.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct Placement {
    /// Frames of the file skipped at its start (the trim's start, and the part before the output).
    pub src_frames: u64,
    /// Frames of the output before the track starts.
    pub dst_frames: u64,
    pub fps: u32,
    /// Seconds of sound in the output.
    pub len: f64,
}

impl Placement {
    #[cfg(test)]
    pub(crate) fn src_start(&self) -> f64 {
        self.src_frames as f64 / f64::from(self.fps)
    }

    pub(crate) fn dst_start(&self) -> f64 {
        self.dst_frames as f64 / f64::from(self.fps)
    }

    /// The placement of `track` (a file of `file_len` seconds); `None` when no part of it falls
    /// inside the output (the sink says so in a log line, and the track is left out).
    pub(crate) fn of(
        track: &MuxTrack,
        first_frame: u32,
        fps: u32,
        frames: u32,
        file_len: f64,
    ) -> Option<Self> {
        let offset = i64::from(track.start_frame) - i64::from(first_frame);
        let src_frames = u64::from(track.trim_start) + (-offset).max(0).unsigned_abs();
        let dst_frames = offset.max(0).unsigned_abs();
        let fps_f = f64::from(fps);
        let src_end = track
            .trim_end
            .map_or(file_len, |e| file_len.min(f64::from(e) / fps_f));
        let video_len = f64::from(frames) / fps_f;
        let len = (src_end - src_frames as f64 / fps_f).min(video_len - dst_frames as f64 / fps_f);
        (len > 0.0).then_some(Self {
            src_frames,
            dst_frames,
            fps,
            len,
        })
    }

    /// Whether the track sounds at `t` seconds of the output.
    pub(crate) fn covers(&self, t: f64) -> bool {
        t >= self.dst_start() && t < self.dst_start() + self.len
    }
}

/// The sound of a sink: the track list, checked, and each track's file length in seconds, read when
/// the sink is made, so an unsupported file is code 2 before the first frame.
#[derive(Debug, Clone)]
pub(crate) struct Sound {
    pub mux: AudioMux,
    pub files: Vec<(MuxTrack, f64)>,
}

impl Sound {
    /// `None` without tracks.
    pub(crate) fn of(audio: Option<&AudioMux>) -> Result<Option<Self>, PipelineError> {
        let Some(mux) = audio.filter(|a| !a.tracks.is_empty()) else {
            return Ok(None);
        };
        mux.check()?;
        let files = mux
            .tracks
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let len = crate::macos::audio::file_seconds(&t.path, &t.name(i))?;
                Ok((t.clone(), len))
            })
            .collect::<Result<_, PipelineError>>()?;
        Ok(Some(Self {
            mux: mux.clone(),
            files,
        }))
    }
}

/// A track of the mix with its placement and its gain curve in the output.
#[derive(Debug, Clone)]
pub(crate) struct Placed {
    /// The track's index in the list (messages name it).
    pub index: usize,
    pub track: MuxTrack,
    pub place: Placement,
    /// `(seconds of the output, gain)`, increasing in time, the first at 0: the gain is linear
    /// between two points and held after the last.
    pub gains: Vec<(f64, f32)>,
}

impl Placed {
    pub(crate) fn name(&self) -> String {
        self.track.name(self.index)
    }
}

/// The gain curve of `track` in an output whose frame 0 is composition frame `first_frame`
/// (keyframes in composition frames, linear between them, held before the first and after the last;
/// no keyframe = gain 1): the gain at output time 0, then every keyframe after it.
pub(crate) fn gain_curve(track: &MuxTrack, first_frame: u32, fps: u32) -> Vec<(f64, f32)> {
    let keys = &track.volume;
    let Some(last) = keys.last() else {
        return vec![(0.0, 1.0)];
    };
    let at = |frame: u32| -> f32 {
        match keys.iter().position(|k| k.frame >= frame) {
            None => last.gain,
            Some(0) => keys[0].gain,
            Some(i) => {
                let (a, b) = (keys[i - 1], keys[i]);
                let w = f64::from(frame - a.frame) / f64::from(b.frame - a.frame);
                (f64::from(a.gain) + (f64::from(b.gain) - f64::from(a.gain)) * w) as f32
            }
        }
    };
    let mut curve = vec![(0.0, at(first_frame))];
    curve.extend(
        keys.iter()
            .filter(|k| k.frame > first_frame)
            .map(|k| (f64::from(k.frame - first_frame) / f64::from(fps), k.gain)),
    );
    curve
}

/// The placed tracks of `mux` (each a file of the given length in seconds) in an output of
/// `frames` frames from composition frame `first_frame`; a track outside the output is left out
/// with a log line.
pub(crate) fn place(
    tracks: &[(MuxTrack, f64)],
    first_frame: u32,
    fps: u32,
    frames: u32,
) -> Vec<Placed> {
    tracks
        .iter()
        .enumerate()
        .filter_map(|(index, (track, len))| {
            let Some(place) = Placement::of(track, first_frame, fps, frames, *len) else {
                oxtrope_core::log::info(&outside_line(track, index));
                return None;
            };
            Some(Placed {
                index,
                track: track.clone(),
                place,
                gains: gain_curve(track, first_frame, fps),
            })
        })
        .collect()
}

/// With sound tracks the output's frames are consecutive composition frames. The sound plays at the
/// composition's rate, so a picture that skips frames (`--every-nth-frame` > 1, or a list with
/// gaps) would play faster than the sound: code 2. The CLI and the render driver refuse it before
/// the first frame; this is the sinks' check for any other caller of the session.
pub(crate) fn check_consecutive(
    audio: Option<&AudioMux>,
    first_frame: Option<u32>,
    out_idx: u32,
    frame_idx: u32,
) -> Result<(), PipelineError> {
    let (Some(audio), Some(first)) = (audio, first_frame) else {
        return Ok(());
    };
    let Some(track) = audio.tracks.first() else {
        return Ok(());
    };
    if u64::from(frame_idx) == u64::from(first) + u64::from(out_idx) {
        return Ok(());
    }
    Err(PipelineError::usage(format!(
        "{}: output frame {out_idx} is composition frame {frame_idx}, not {}; the picture would \
         not play at the sound's rate (e.g. N times faster with --every-nth-frame=N), so the \
         combination has no defined meaning",
        track.name(0),
        u64::from(first) + u64::from(out_idx)
    )))
}

/// The log line of a track that falls outside the output.
pub(crate) fn outside_line(track: &MuxTrack, index: usize) -> String {
    format!(
        "oxtrope: {} from frame {}: no part of it falls inside the output; it is left out of \
         the sound",
        track.name(index),
        track.start_frame
    )
}

/// The warning of a mix over full scale, which is clipped there: the time of the first clipped
/// sample and the tracks that sound there.
pub(crate) fn clip_line(placed: &[Placed], at: f64, first_frame: u32, fps: u32) -> String {
    let names: Vec<String> = placed
        .iter()
        .filter(|p| p.place.covers(at))
        .map(Placed::name)
        .collect();
    let frame = u64::from(first_frame) + (at * f64::from(fps)).floor() as u64;
    format!(
        "oxtrope: warning: the sound mix is over full scale and is clipped at full scale, first \
         at {at:.3} s of the output (composition frame {frame}); sounding there: {}",
        if names.is_empty() {
            "no track".to_owned()
        } else {
            names.join(", ")
        }
    )
}

/// The refusal of a file the mux cannot read as sound (code 2).
pub(crate) fn unsupported(name: &str, why: &str) -> PipelineError {
    PipelineError::usage(format!(
        "{name}: {why} (a sound file AVFoundation reads, e.g. WAV, AIFF, MP3, AAC/M4A)"
    ))
}

/// The `X264PipeSink` mux pass: a second `ffmpeg` with the video copied (`-c:v copy`,
/// byte-identical) and the mix (`mix`, the temporary `.m4a` of AAC-LC 192 kbps, as long as the
/// video) copied too, into `out` (a temporary path); limited as the x264 process is.
pub(crate) fn mux_ffmpeg(
    video: &Path,
    mix: &Path,
    out: &Path,
    wait: Duration,
    cancel: &CancelHandle,
) -> Result<(), PipelineError> {
    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-v", "error", "-nostdin", "-y", "-i"])
        .arg(video)
        .arg("-i")
        .arg(mix)
        .args([
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
        ])
        .arg(out)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| encoder_error(format!("the sound mux pass: cannot run ffmpeg: {e}")))?;
    let mut err = child.stderr.take().expect("piped stderr");
    let reader = std::thread::Builder::new()
        .name("oxtrope-x264-mux-err".into())
        .spawn(move || {
            catch_panic(|| {
                let mut text = String::new();
                let _ = std::io::Read::read_to_string(&mut err, &mut text);
                text
            })
            .unwrap_or_default()
        })
        .map_err(|e| PipelineError::internal(format!("the mux pass's stderr thread: {e}")))?;
    let status = wait_progress(&mut child, out, wait, cancel);
    let text = reader.join().unwrap_or_default();
    match status {
        Waited::Exit(s) if s.success() => Ok(()),
        Waited::Exit(s) => Err(encoder_error(format!(
            "the sound mux pass: ffmpeg {s}: {}",
            text.trim()
        ))),
        Waited::Stalled => Err(encoder_error(format!(
            "the sound mux pass: ffmpeg wrote nothing for {} ms",
            wait.as_millis()
        ))),
        Waited::Cancelled => Err(encoder_error("encoding cancelled")),
    }
}

/// How a wait for a process ended.
#[derive(Debug)]
pub(crate) enum Waited {
    Exit(ExitStatus),
    /// No change for `wait`: the process was killed.
    Stalled,
    /// The `CancelHandle`: the process was killed.
    Cancelled,
}

/// Waits for `child` while `watch` keeps changing (size, modification time): `Stalled` (and the
/// process killed) once it has not changed for `wait`; `Cancelled` (killed) on the session's
/// cancel.
pub(crate) fn wait_progress(
    child: &mut Child,
    watch: &Path,
    wait: Duration,
    cancel: &CancelHandle,
) -> Waited {
    let stamp = || {
        std::fs::metadata(watch)
            .ok()
            .map(|m| (m.len(), m.modified().unwrap_or(SystemTime::UNIX_EPOCH)))
    };
    let (mut last, mut since) = (stamp(), Instant::now());
    let end = loop {
        match child.try_wait() {
            Ok(Some(status)) => return Waited::Exit(status),
            Ok(None) => {}
            Err(_) => break Waited::Stalled,
        }
        if cancel.is_cancelled() {
            break Waited::Cancelled;
        }
        let now = stamp();
        if now != last {
            (last, since) = (now, Instant::now());
        } else if since.elapsed() >= wait {
            break Waited::Stalled;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    let _ = child.kill();
    let _ = child.wait();
    end
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxtrope_core::GainKey;

    fn mux(start_frame: u32) -> AudioMux {
        AudioMux {
            tracks: vec![MuxTrack::file("a.wav", start_frame)],
        }
    }

    /// With sound tracks the output's frames are consecutive; a step (`--every-nth-frame`) is code
    /// 2 naming the rate; without tracks any step passes.
    #[test]
    fn sound_needs_consecutive_frames() {
        let m = mux(0);
        assert!(check_consecutive(Some(&m), None, 0, 120).is_ok());
        assert!(check_consecutive(Some(&m), Some(120), 1, 121).is_ok());
        let e = check_consecutive(Some(&m), Some(120), 1, 122).unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        assert!(e.to_string().contains("N times faster"), "{e}");
        assert!(check_consecutive(None, Some(120), 1, 122).is_ok());
        assert!(check_consecutive(Some(&AudioMux::default()), Some(120), 1, 122).is_ok());
    }

    /// `at` is a composition frame; `--frames=a-b` shifts every track by `a`, and the sound is cut
    /// at the output's end.
    #[test]
    fn placement_shifts_by_the_first_frame_and_cuts_at_the_end() {
        let t = |f| MuxTrack::file("a.wav", f);
        // --frames=120-240 with @0: the file from 120/30 s, 121 frames long.
        let p = Placement::of(&t(0), 120, 30, 121, 20.0).unwrap();
        assert_eq!((p.src_frames, p.dst_frames), (120, 0));
        assert!((p.src_start() - 4.0).abs() < 1e-9);
        assert!((p.len - 121.0 / 30.0).abs() < 1e-9);
        // @30 on a full render: silence for 1 s, then the file.
        let p = Placement::of(&t(30), 0, 30, 90, 20.0).unwrap();
        assert_eq!((p.src_frames, p.dst_frames), (0, 30));
        assert!((p.len - 2.0).abs() < 1e-9);
        // A short file ends before the output does: not padded.
        let p = Placement::of(&t(0), 0, 30, 90, 1.5).unwrap();
        assert!((p.len - 1.5).abs() < 1e-9);
        // Outside the output: no sound track.
        assert_eq!(Placement::of(&t(200), 0, 30, 90, 5.0), None);
        assert_eq!(Placement::of(&t(0), 200, 30, 10, 5.0), None);
    }

    /// `trim` is the part of the file in frames at the film's fps; with `--frames=a-b` a track that
    /// started before `a` plays from `a − at` frames into its trim.
    #[test]
    fn trim_selects_the_part_of_the_file() {
        let t = MuxTrack {
            trim_start: 15,
            trim_end: Some(75),
            ..MuxTrack::file("a.wav", 30)
        };
        // Full render: 60 trimmed frames (2 s) from 0.5 s of the file, at 1 s.
        let p = Placement::of(&t, 0, 30, 300, 10.0).unwrap();
        assert_eq!((p.src_frames, p.dst_frames), (15, 30));
        assert!((p.len - 2.0).abs() < 1e-9);
        // From frame 45: 15 frames into the trim, at 0.
        let p = Placement::of(&t, 45, 30, 300, 10.0).unwrap();
        assert_eq!((p.src_frames, p.dst_frames), (30, 0));
        assert!((p.len - 1.5).abs() < 1e-9);
        // A trim past the file's end: the file's end.
        let p = Placement::of(&t, 0, 30, 300, 1.0).unwrap();
        assert!((p.len - 0.5).abs() < 1e-9);
        // A trim that starts after the file ends: nothing.
        let late = MuxTrack {
            trim_start: 60,
            ..MuxTrack::file("a.wav", 0)
        };
        assert_eq!(Placement::of(&late, 0, 30, 300, 1.0), None);
    }

    /// Keyframes in composition frames, linear between them, held before the first and after the
    /// last; with `--frames=a-b` the curve starts at its value at `a`.
    #[test]
    fn the_gain_curve_is_in_output_time() {
        let k = |frame, gain| GainKey { frame, gain };
        let t = MuxTrack {
            volume: vec![k(30, 0.0), k(60, 1.0), k(90, 0.5)],
            ..MuxTrack::file("a.wav", 0)
        };
        assert_eq!(
            gain_curve(&t, 0, 30),
            vec![(0.0, 0.0), (1.0, 0.0), (2.0, 1.0), (3.0, 0.5)]
        );
        assert_eq!(
            gain_curve(&t, 45, 30),
            vec![(0.0, 0.5), (0.5, 1.0), (1.5, 0.5)]
        );
        assert_eq!(gain_curve(&t, 120, 30), vec![(0.0, 0.5)]);
        assert_eq!(
            gain_curve(&MuxTrack::file("a.wav", 0), 7, 30),
            vec![(0.0, 1.0)]
        );
        let constant = MuxTrack {
            volume: vec![k(0, 0.25)],
            ..MuxTrack::file("a.wav", 0)
        };
        assert_eq!(gain_curve(&constant, 10, 30), vec![(0.0, 0.25)]);
    }

    /// The list's rules hold for any caller of the session: code 2.
    #[test]
    fn a_bad_track_list_is_code_2() {
        let k = |frame, gain| GainKey { frame, gain };
        for t in [
            MuxTrack {
                trim_start: 10,
                trim_end: Some(10),
                ..MuxTrack::file("a.wav", 0)
            },
            MuxTrack {
                volume: vec![k(0, f32::NAN)],
                ..MuxTrack::file("a.wav", 0)
            },
            MuxTrack {
                volume: vec![k(0, -1.0)],
                ..MuxTrack::file("a.wav", 0)
            },
            MuxTrack {
                volume: vec![k(5, 1.0), k(5, 0.5)],
                ..MuxTrack::file("a.wav", 0)
            },
        ] {
            let e = AudioMux { tracks: vec![t] }.check().unwrap_err();
            assert_eq!(e.exit_code(), 2, "{e}");
            assert!(e.to_string().contains("sound track 1 (a.wav)"), "{e}");
        }
        assert!(mux(0).check().is_ok());
    }

    /// The warning names the time of the first clipped sample and the tracks that sound there.
    #[test]
    fn the_clip_warning_names_the_time_and_the_tracks() {
        let placed = place(
            &[
                (MuxTrack::file("a.wav", 0), 2.0),
                (MuxTrack::file("b.wav", 30), 2.0),
                (MuxTrack::file("c.wav", 0), 0.5),
            ],
            0,
            30,
            90,
        );
        let line = clip_line(&placed, 1.25, 0, 30);
        assert!(line.contains("1.250 s"), "{line}");
        assert!(line.contains("composition frame 37"), "{line}");
        assert!(
            line.contains("sound track 1 (a.wav), sound track 2 (b.wav)"),
            "{line}"
        );
        assert!(!line.contains("c.wav"), "{line}");
    }
}
