//! The MP4 sinks on `420v` frames made on the CPU (no compositor, no JS): the HEVC profile of
//! `VideoToolboxSink`, `X264PipeSink`, the sound mux on both sinks (`--audio`, declared tracks, a
//! mix over full scale) and error injection in the sink threads and the mux pass. The full
//! container checks per codec run on compositor frames in `oxtrope-engine` (`video_tests`). FFmpeg
//! on `PATH` reads the files; without `ffmpeg`/`ffprobe` a test is skipped with a log line, not
//! failed, except with `CI` set (there it fails). Without `libx264` only the x264 cases are
//! skipped. The sound file is made here.

use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use oxtrope_core::{
    AudioMux, CancelHandle, EncodeConfig, EncodeJob, EncodePreset, FrameSink, GainKey, MuxTrack,
    PipelineConfig, PipelineError, SinkMode, VideoCodec,
};

use super::VideoToolboxSink;
use super::tests::{frame, fresh_dir, tmp_names};
use crate::X264PipeSink;
use crate::audio::{Placed, place};
use crate::probe::Probe;

const FPS: u32 = 30;

/// Whether `tool` runs; if not, the skip line (with `CI` set: a failure).
fn have(tool: &str, test: &str) -> bool {
    let ok = Command::new(tool)
        .arg("-version")
        .output()
        .is_ok_and(|o| o.status.success());
    assert!(
        ok || std::env::var_os("CI").is_none(),
        "{test}: no {tool} on PATH, and CI is set (FFmpeg reads the files)"
    );
    if !ok {
        oxtrope_core::log::info(&format!(
            "skipped {test}: no {tool} on PATH (FFmpeg reads the files)"
        ));
    }
    ok
}

/// FFmpeg and FFprobe on `PATH`.
fn have_ffmpeg(test: &str) -> bool {
    have("ffmpeg", test) && have("ffprobe", test)
}

/// FFmpeg with `libx264`; if not, the skip line.
fn have_x264(test: &str) -> bool {
    if !have_ffmpeg(test) {
        return false;
    }
    let out = Command::new("ffmpeg")
        .args(["-hide_banner", "-encoders"])
        .output()
        .unwrap();
    let ok = String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .any(|w| w == "libx264");
    if !ok {
        oxtrope_core::log::info(&format!("skipped {test}: this ffmpeg has no libx264"));
    }
    ok
}

/// An `AudioMux` of one ready file from composition frame `at` (`--audio=<file>@<at>`).
fn one(path: impl Into<std::path::PathBuf>, at: u32) -> AudioMux {
    AudioMux {
        tracks: vec![MuxTrack::file(path, at)],
    }
}

fn video(codec: VideoCodec, audio: Option<AudioMux>) -> SinkMode {
    SinkMode::Video {
        codec,
        preset: EncodePreset::Final,
        audio,
    }
}

fn config(path: &Path, w: u32, h: u32, mode: SinkMode) -> EncodeConfig {
    EncodeConfig {
        output_path: path.to_path_buf(),
        width: w,
        height: h,
        fps: FPS,
        mode,
    }
}

fn sink(cfg: EncodeConfig) -> Result<Box<dyn FrameSink>, PipelineError> {
    let x264 = matches!(
        cfg.mode,
        SinkMode::Video {
            codec: VideoCodec::X264 { .. },
            ..
        }
    );
    Ok(if x264 {
        Box::new(X264PipeSink::new(
            cfg,
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )?)
    } else {
        Box::new(VideoToolboxSink::new(
            cfg,
            &PipelineConfig::VIDEO,
            CancelHandle::new(),
        )?)
    })
}

/// Frames `first..first + n` of the composition into a sink of `cfg`.
fn render(cfg: EncodeConfig, first: u32, n: u32) -> Result<(), PipelineError> {
    let (w, h) = (cfg.width, cfg.height);
    let mut s = sink(cfg)?;
    for i in 0..n {
        if let Err(e) = s.submit_frame(EncodeJob {
            frame_idx: first + i,
            buffer: frame(w, h, i),
        }) {
            s.abort();
            return Err(e);
        }
    }
    s.finish().map(|_| ())
}

fn ffprobe(path: &Path) -> serde_like::Probe {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type,codec_name,codec_tag_string,profile,pix_fmt,nb_frames,duration,start_time,sample_rate,channels",
            "-of",
            "default=noprint_wrappers=0",
        ])
        .arg(path)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_like::Probe::parse(&String::from_utf8_lossy(&out.stdout))
}

/// `ffprobe`'s `default` writer, read without a JSON dependency: one map per `[STREAM]`.
mod serde_like {
    use std::collections::HashMap;

    #[derive(Debug)]
    pub(super) struct Probe(pub Vec<HashMap<String, String>>);

    impl Probe {
        pub(super) fn parse(text: &str) -> Self {
            let mut streams = Vec::new();
            let mut cur: Option<HashMap<String, String>> = None;
            for line in text.lines() {
                match line {
                    "[STREAM]" => cur = Some(HashMap::new()),
                    "[/STREAM]" => streams.extend(cur.take()),
                    _ => {
                        if let (Some(m), Some((k, v))) = (cur.as_mut(), line.split_once('=')) {
                            m.insert(k.to_owned(), v.to_owned());
                        }
                    }
                }
            }
            Self(streams)
        }

        pub(super) fn stream(&self, kind: &str) -> &HashMap<String, String> {
            self.0
                .iter()
                .find(|s| s.get("codec_type").map(String::as_str) == Some(kind))
                .unwrap_or_else(|| panic!("no {kind} stream in {self:?}"))
        }

        pub(super) fn f64(&self, kind: &str, key: &str) -> f64 {
            self.stream(kind)[key].parse().unwrap()
        }
    }
}

/// The size and data hash of each video packet (`-c copy`, `framemd5`): equal lists mean the
/// video bytes are identical, whatever the container's time base.
fn video_packets(path: &Path) -> Vec<(String, String)> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-map", "0:v:0", "-c", "copy", "-f", "framemd5", "-"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter(|l| !l.starts_with('#'))
        .map(|l| {
            let f: Vec<&str> = l.split(',').map(str::trim).collect();
            (f[4].to_owned(), f[5].to_owned())
        })
        .collect()
}

/// The top-level box types of an MP4, in order.
fn top_boxes(path: &Path) -> Vec<String> {
    let bytes = fs::read(path).unwrap();
    let mut out = Vec::new();
    let mut at = 0;
    while at + 8 <= bytes.len() {
        let mut size = u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        if size == 1 {
            size = u64::from_be_bytes(bytes[at + 8..at + 16].try_into().unwrap()) as usize;
        }
        out.push(String::from_utf8_lossy(&bytes[at + 4..at + 8]).into_owned());
        assert!(size >= 8);
        at += size;
    }
    out
}

/// The container of a muxed file: `moov` before `mdat`, the video starting at 0.
#[track_caller]
fn assert_muxed_container(path: &Path) {
    let boxes = top_boxes(path);
    let pos = |k: &str| {
        boxes
            .iter()
            .position(|b| b == k)
            .unwrap_or_else(|| panic!("{k} in {boxes:?}"))
    };
    assert!(pos("moov") < pos("mdat"), "{boxes:?}");
    let p = ffprobe(path);
    assert_eq!(p.f64("video", "start_time"), 0.0, "{p:?}");
}

/// The left channel of the decoded sound as 48 kHz 32-bit float samples, unclipped (`f32le`;
/// the mix is stereo, and a mono file sounds alike in both channels).
fn samples_f32(path: &Path) -> Vec<f32> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args([
            "-map",
            "0:a:0",
            "-af",
            "pan=mono|c0=c0",
            "-f",
            "f32le",
            "-ar",
            "48000",
            "-",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect()
}

/// The decoded sound as 48 kHz mono 16-bit samples.
fn samples(path: &Path) -> Vec<i16> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args([
            "-map", "0:a:0", "-f", "s16le", "-ac", "1", "-ar", "48000", "-",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| i16::from_le_bytes(*b))
        .collect()
}

/// A 48 kHz mono 16-bit WAV of `seconds`: silence, then a 1 kHz tone of amplitude 0.5 from
/// `onset` seconds.
fn wav(path: &Path, seconds: f64, onset: f64) {
    tone(path, seconds, onset, 0.5);
}

/// As `wav`, with the tone's amplitude (full scale = 1).
fn tone(path: &Path, seconds: f64, onset: f64, amplitude: f64) {
    tone_channels(path, seconds, onset, amplitude, 1);
}

/// As `tone`, with `channels` channels carrying the same tone.
fn tone_channels(path: &Path, seconds: f64, onset: f64, amplitude: f64, channels: u16) {
    let n = (seconds * 48_000.0) as u32;
    let mut data = Vec::with_capacity(n as usize * 2 * usize::from(channels));
    for i in 0..n {
        let t = f64::from(i) / 48_000.0;
        let v = if t >= onset {
            (amplitude * (2.0 * std::f64::consts::PI * 1000.0 * t).sin() * 32767.0) as i16
        } else {
            0
        };
        for _ in 0..channels {
            data.extend_from_slice(&v.to_le_bytes());
        }
    }
    let block = 2 * channels;
    let mut b = Vec::new();
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + data.len() as u32).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes()); // PCM
    b.extend_from_slice(&channels.to_le_bytes());
    b.extend_from_slice(&48_000u32.to_le_bytes());
    b.extend_from_slice(&(48_000 * u32::from(block)).to_le_bytes());
    b.extend_from_slice(&block.to_le_bytes());
    b.extend_from_slice(&16u16.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&(data.len() as u32).to_le_bytes());
    b.extend_from_slice(&data);
    fs::write(path, b).unwrap();
}

/// The time of the first sample louder than a quarter of the tone, in seconds.
fn onset(s: &[i16]) -> f64 {
    let i = s
        .iter()
        .position(|v| v.unsigned_abs() > 4000)
        .expect("a tone in the sound");
    i as f64 / 48_000.0
}

/// Hardware HEVC Main in an `hvc1` MP4, with frame reordering, every frame in.
#[test]
fn the_hevc_profile_writes_main_hvc1() {
    if !have("ffprobe", "the_hevc_profile_writes_main_hvc1") {
        return;
    }
    let dir = fresh_dir("hevc");
    let out = dir.join("a.mp4");
    let codec = VideoCodec::hevc(EncodePreset::Final, false);
    render(config(&out, 320, 180, video(codec, None)), 0, 30).unwrap();
    let p = ffprobe(&out);
    let v = p.stream("video");
    assert_eq!(v["codec_name"], "hevc", "{v:?}");
    assert_eq!(v["codec_tag_string"], "hvc1", "{v:?}");
    assert_eq!(v["profile"], "Main", "{v:?}");
    assert_eq!(v["nb_frames"], "30", "{v:?}");
    assert!(tmp_names(&dir).is_empty());
    let _ = fs::remove_dir_all(&dir);
}

/// `--pixel-format=yuv420p10le`: the sink writes `x420` frames (its output is
/// `P010Bt709VideoRange`), and a `420v` frame is an engine invariant (code 6), as an `x420` one is
/// for an 8-bit sink. The file itself (`Main 10`, `yuv420p10le`) is checked on compositor frames in
/// `oxtrope-engine` (`video_tests`).
#[test]
fn a_ten_bit_hevc_sink_takes_x420_frames_only() {
    let dir = fresh_dir("hevc10");
    for preset in [EncodePreset::Final, EncodePreset::Draft] {
        let mode = SinkMode::Video {
            codec: VideoCodec::hevc(preset, true),
            preset,
            audio: None,
        };
        let mut s = sink(config(&dir.join("a.mp4"), 64, 48, mode)).unwrap();
        assert_eq!(s.output(), oxtrope_core::OutputTarget::P010Bt709VideoRange);
        let e = s
            .submit_frame(EncodeJob {
                frame_idx: 0,
                buffer: frame(64, 48, 0),
            })
            .unwrap_err();
        assert_eq!(e.exit_code(), 6, "{e}");
        assert!(e.to_string().contains("x420"), "{e}");
        s.abort();
    }
    assert!(tmp_names(&dir).is_empty());
    let _ = fs::remove_dir_all(&dir);
}

/// The frames reach `libx264` through the pipe row by row without the stride padding (330 px: a
/// padded `420v` stride); the file is H.264 `yuv420p` with every frame, written atomically, and its
/// luma matches the frames.
#[test]
fn x264_writes_the_frames_through_the_pipe() {
    if !have_x264("x264_writes_the_frames_through_the_pipe") {
        return;
    }
    let dir = fresh_dir("x264");
    let out = dir.join("a.mp4");
    let (w, h, n) = (330, 180, 12);
    render(
        config(
            &out,
            w,
            h,
            video(VideoCodec::x264(EncodePreset::Final, Some(12)), None),
        ),
        0,
        n,
    )
    .unwrap();
    let p = ffprobe(&out);
    let v = p.stream("video");
    assert_eq!(v["codec_name"], "h264", "{v:?}");
    assert_eq!(v["pix_fmt"], "yuv420p", "{v:?}");
    assert_eq!(v["nb_frames"], n.to_string(), "{v:?}");
    // The decoded luma of frame i is the ramp `16 + (x + y + 4i) % 220` of `frame()`.
    let dec = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(&out)
        .args(["-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])
        .output()
        .unwrap();
    let size = (w * h * 3 / 2) as usize;
    assert_eq!(dec.stdout.len(), size * n as usize);
    for (i, f) in dec.stdout.chunks(size).enumerate() {
        for (x, y) in [(5, 5), (100, 60), (200, 120), (320, 170)] {
            let want = 16 + (x + y + 4 * i as u32) % 220;
            let got = u32::from(f[(y * w + x) as usize]);
            assert!(
                got.abs_diff(want) <= 4,
                "frame {i} ({x},{y}): {got} vs {want}"
            );
        }
    }
    assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    let _ = fs::remove_dir_all(&dir);
}

/// A panic in the x264 sink's I/O thread is code 6, an `ffmpeg` that dies mid-render code 4; either
/// way the render ends without hanging and leaves no `*.tmp.*` file.
#[test]
fn x264_thread_and_process_failures_end_with_their_code() {
    if !have_x264("x264_thread_and_process_failures_end_with_their_code") {
        return;
    }
    for (probe, code) in [
        (
            Probe {
                panic_in_io_at: Some(3),
                ..Probe::default()
            },
            6,
        ),
        (
            Probe {
                kill_encoder_at: Some(3),
                ..Probe::default()
            },
            4,
        ),
    ] {
        let dir = fresh_dir("x264-fail");
        let out = dir.join("a.mp4");
        Probe::arm(probe);
        let start = Instant::now();
        let e = render(
            config(
                &out,
                64,
                48,
                video(VideoCodec::x264(EncodePreset::Final, None), None),
            ),
            0,
            40,
        )
        .unwrap_err();
        assert_eq!(e.exit_code(), code, "{e}");
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "{:?}",
            start.elapsed()
        );
        assert!(!out.exists());
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
        let _ = fs::remove_dir_all(&dir);
    }
}

/// An `--audio` file the mux cannot read is code 2 when the sink is made, before the first frame,
/// on both MP4 sinks.
#[test]
fn an_unreadable_audio_file_is_code_2_before_the_first_frame() {
    let x264 = have_x264("an_unreadable_audio_file_is_code_2_before_the_first_frame (x264)");
    let dir = fresh_dir("audio-bad");
    let text = dir.join("notes.wav");
    fs::write(&text, "not a sound file").unwrap();
    let mut codecs = vec![VideoCodec::h264(EncodePreset::Final)];
    if x264 {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    for codec in codecs {
        for path in [text.clone(), dir.join("missing.wav")] {
            let mux = one(path, 0);
            let Err(e) = sink(config(
                &dir.join("a.mp4"),
                64,
                48,
                video(codec.clone(), Some(mux)),
            )) else {
                panic!("{codec:?}: a sink with an unreadable --audio file");
            };
            assert_eq!(e.exit_code(), 2, "{codec:?}: {e}");
            assert!(e.to_string().contains("sound track 1 ("), "{e}");
        }
        // The second of two tracks: the message names it.
        let good = dir.join("tone.wav");
        wav(&good, 1.0, 0.0);
        let mux = AudioMux {
            tracks: vec![MuxTrack::file(&good, 0), MuxTrack::file(&text, 10)],
        };
        let Err(e) = sink(config(
            &dir.join("a.mp4"),
            64,
            48,
            video(codec.clone(), Some(mux)),
        )) else {
            panic!("{codec:?}: a sink with an unreadable second track");
        };
        assert_eq!(e.exit_code(), 2, "{codec:?}: {e}");
        assert!(e.to_string().contains("sound track 2 ("), "{e}");
    }
    let _ = fs::remove_dir_all(&dir);
}

/// The sound pass of `codec`'s sink on its own: the closed video `plain` of `n` frames and the mix
/// of `placed` into `out`; the first clipped time.
fn mux_pass(
    codec: &VideoCodec,
    plain: &Path,
    placed: &[Placed],
    n: u32,
    out: &Path,
) -> Option<f64> {
    let (wait, cancel) = (Duration::from_secs(10), CancelHandle::new());
    if matches!(codec, VideoCodec::X264 { .. }) {
        let m4a = out.with_extension("m4a");
        let clipped = super::audio::mux(None, placed, n, &m4a, wait, &cancel).unwrap();
        crate::audio::mux_ffmpeg(plain, &m4a, out, wait, &cancel).unwrap();
        fs::remove_file(&m4a).unwrap();
        clipped
    } else {
        super::audio::mux(Some(plain), placed, n, out, wait, &cancel).unwrap()
    }
}

/// The video after the mux is byte-identical to the video before it (passthrough), on both MP4
/// sinks' passes, with one track and with several.
#[test]
fn the_audio_mux_passes_the_video_through() {
    if !have_ffmpeg("the_audio_mux_passes_the_video_through") {
        return;
    }
    let mut codecs = vec![VideoCodec::h264(EncodePreset::Final)];
    if have_x264("the_audio_mux_passes_the_video_through (x264)") {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    let dir = fresh_dir("audio-pass");
    let sound = dir.join("tone.wav");
    wav(&sound, 3.0, 0.0);
    let n = 45;
    let lists = [
        vec![(MuxTrack::file(&sound, 0), 3.0)],
        vec![
            (MuxTrack::file(&sound, 0), 3.0),
            (
                MuxTrack {
                    trim_start: 10,
                    volume: vec![GainKey {
                        frame: 0,
                        gain: 0.5,
                    }],
                    ..MuxTrack::file(&sound, 20)
                },
                3.0,
            ),
        ],
    ];
    for codec in codecs {
        for tracks in &lists {
            let placed = place(tracks, 0, FPS, n);
            let plain = dir.join("plain.mp4");
            render(config(&plain, 320, 180, video(codec.clone(), None)), 0, n).unwrap();
            let muxed = dir.join("muxed.mp4");
            mux_pass(&codec, &plain, &placed, n, &muxed);
            let before = video_packets(&plain);
            if !matches!(codec, VideoCodec::X264 { .. }) {
                // `finish_limit` gets the bytes of every sample appended, of both streams: the
                // video's packets and the mix (48 kHz stereo `f32`, as long as the video), many
                // buffers each.
                let video: u64 = before.iter().map(|p| p.0.parse::<u64>().unwrap()).sum();
                let sound = u64::from(n) * 48_000 / u64::from(FPS) * 2 * 4;
                assert_eq!(super::audio::last_finish_bytes(), video + sound);
            }
            assert_eq!(before.len(), n as usize);
            assert_eq!(video_packets(&muxed), before, "{codec:?}");
            let p = ffprobe(&muxed);
            let a = p.stream("audio");
            assert_eq!(a["codec_name"], "aac", "{a:?}");
            assert_eq!(
                (a["sample_rate"].as_str(), a["channels"].as_str()),
                ("48000", "2")
            );
            assert_muxed_container(&muxed);
            fs::remove_file(&plain).unwrap();
            fs::remove_file(&muxed).unwrap();
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

/// `--audio` through each MP4 sink: `--frames=120-240` with `@0` gives the sound from `120/fps` (a
/// tone that starts at 4.5 s in the file starts at 0.5 s in the output), `121/fps` long (± 10 ms);
/// `@30` on frames from 0 starts the file at `30/fps`.
#[test]
fn audio_is_placed_by_its_frame_and_the_first_output_frame() {
    let test = "audio_is_placed_by_its_frame_and_the_first_output_frame";
    if !have_ffmpeg(test) {
        return;
    }
    let mut codecs = vec![
        VideoCodec::h264(EncodePreset::Final),
        VideoCodec::hevc(EncodePreset::Final, false),
    ];
    if have_x264(&format!("{test} (x264)")) {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    let dir = fresh_dir("audio-place");
    let sound = dir.join("tone.wav");
    wav(&sound, 20.0, 4.5);
    for codec in codecs {
        let out = dir.join("slice.mp4");
        let mux = one(sound.clone(), 0);
        render(
            config(&out, 320, 180, video(codec.clone(), Some(mux))),
            120,
            121,
        )
        .unwrap();
        let s = samples(&out);
        let len = s.len() as f64 / 48_000.0;
        assert!((len - 121.0 / 30.0).abs() <= 0.010, "{codec:?}: {len}");
        let p = ffprobe(&out);
        assert!(
            (p.f64("audio", "duration") - 121.0 / 30.0).abs() <= 0.010,
            "{codec:?}: {p:?}"
        );
        assert!(
            (onset(&s) - 0.5).abs() <= 0.010,
            "{codec:?}: onset {}",
            onset(&s)
        );
        assert_eq!(p.stream("video")["nb_frames"], "121");
        assert_muxed_container(&out);
        fs::remove_file(&out).unwrap();

        // @30 on frames 0..: the file's tone (4.5 s in) at 1 + 4.5 s; the sound still ends with
        // the video.
        let out = dir.join("late.mp4");
        let mux = one(sound.clone(), 30);
        render(
            config(&out, 320, 180, video(codec.clone(), Some(mux))),
            0,
            180,
        )
        .unwrap();
        let s = samples(&out);
        assert!(
            (onset(&s) - 5.5).abs() <= 0.010,
            "{codec:?}: onset {}",
            onset(&s)
        );
        let len = s.len() as f64 / 48_000.0;
        assert!((len - 6.0).abs() <= 0.010, "{codec:?}: {len}");
        fs::remove_file(&out).unwrap();
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    }
    let _ = fs::remove_dir_all(&dir);
}

/// A panic in either MP4 sink's sound pass (two tracks) is code 6; no output, no `*.tmp.*` (the
/// x264 sink's `.m4a` included).
#[test]
fn a_panic_in_the_audio_pass_is_code_6() {
    let mut codecs = vec![VideoCodec::h264(EncodePreset::Final)];
    if have_x264("a_panic_in_the_audio_pass_is_code_6 (x264)") {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    let dir = fresh_dir("audio-panic");
    let sound = dir.join("tone.wav");
    wav(&sound, 1.0, 0.0);
    for codec in codecs {
        let out = dir.join("a.mp4");
        Probe::arm(Probe {
            panic_in_audio_mux: true,
            ..Probe::default()
        });
        let mux = AudioMux {
            tracks: vec![MuxTrack::file(&sound, 0), MuxTrack::file(&sound, 2)],
        };
        let e = render(config(&out, 64, 48, video(codec.clone(), Some(mux))), 0, 5).unwrap_err();
        assert_eq!(e.exit_code(), 6, "{codec:?}: {e}");
        assert!(e.to_string().contains("audio mux probe"), "{e}");
        assert!(!out.exists());
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    }
    let _ = fs::remove_dir_all(&dir);
}

/// A cancel while the `--audio` pass runs stops it (AVFoundation reading and writing cancelled; the
/// second `ffmpeg` killed): code 4 "encoding cancelled", at once, no output, no `*.tmp.*`.
#[test]
fn a_cancel_during_the_audio_pass_stops_it() {
    let mut codecs = vec![VideoCodec::h264(EncodePreset::Final)];
    if have_x264("a_cancel_during_the_audio_pass_stops_it (x264)") {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    let dir = fresh_dir("audio-cancel");
    let sound = dir.join("tone.wav");
    wav(&sound, 10.0, 0.0);
    for codec in codecs {
        let out = dir.join("a.mp4");
        Probe::arm(Probe {
            cancel_in_audio_mux: true,
            ..Probe::default()
        });
        let mux = one(sound.clone(), 0);
        let start = Instant::now();
        let e = render(
            config(&out, 320, 180, video(codec.clone(), Some(mux))),
            0,
            120,
        )
        .unwrap_err();
        assert_eq!(e.exit_code(), 4, "{codec:?}: {e}");
        assert!(e.to_string().contains("encoding cancelled"), "{e}");
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "{:?}",
            start.elapsed()
        );
        assert!(!out.exists());
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    }
    let _ = fs::remove_dir_all(&dir);
}

/// An `ffmpeg` stopped with `SIGSTOP` mid-render takes no more frames; the render ends with code 4
/// within the `gpu_wait_ms` limits, not a hang, and leaves no `*.tmp.*`.
#[test]
fn a_stopped_x264_process_is_code_4_within_the_limit() {
    if !have_x264("a_stopped_x264_process_is_code_4_within_the_limit") {
        return;
    }
    let dir = fresh_dir("x264-stop");
    let out = dir.join("a.mp4");
    let (w, h) = (320, 180);
    let pipeline = PipelineConfig {
        gpu_wait_ms: 500,
        ..PipelineConfig::VIDEO
    };
    Probe::arm(Probe {
        stop_encoder_at: Some(3),
        ..Probe::default()
    });
    let mut s = X264PipeSink::new(
        config(
            &out,
            w,
            h,
            video(VideoCodec::x264(EncodePreset::Final, None), None),
        ),
        &pipeline,
        CancelHandle::new(),
    )
    .unwrap();
    let start = Instant::now();
    let mut err = None;
    for i in 0..60 {
        if let Err(e) = s.submit_frame(EncodeJob {
            frame_idx: i,
            buffer: frame(w, h, i),
        }) {
            err = Some(e);
            break;
        }
    }
    let e = match err {
        Some(e) => {
            Box::new(s).abort();
            e
        }
        None => Box::new(s).finish().unwrap_err(),
    };
    assert_eq!(e.exit_code(), 4, "{e}");
    // One frame wait (500 ms), or the stall rule after the input closes; never a hang.
    assert!(
        start.elapsed() < Duration::from_secs(10),
        "{:?}",
        start.elapsed()
    );
    assert!(!out.exists());
    assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    let _ = fs::remove_dir_all(&dir);
}

/// `--audio` on frames that skip (`--every-nth-frame=2`) is code 2 at the first skipped frame, on
/// both MP4 sinks; no output, no `*.tmp.*`.
#[test]
fn audio_with_skipped_frames_is_code_2() {
    let mut codecs = vec![VideoCodec::h264(EncodePreset::Final)];
    if have_x264("audio_with_skipped_frames_is_code_2 (x264)") {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    let dir = fresh_dir("audio-nth");
    let sound = dir.join("tone.wav");
    wav(&sound, 1.0, 0.0);
    for codec in codecs {
        let out = dir.join("a.mp4");
        let mux = one(sound.clone(), 0);
        let mut s = sink(config(&out, 64, 48, video(codec.clone(), Some(mux)))).unwrap();
        s.submit_frame(EncodeJob {
            frame_idx: 0,
            buffer: frame(64, 48, 0),
        })
        .unwrap();
        let e = s
            .submit_frame(EncodeJob {
                frame_idx: 2,
                buffer: frame(64, 48, 1),
            })
            .unwrap_err();
        s.abort();
        assert_eq!(e.exit_code(), 2, "{codec:?}: {e}");
        assert!(e.to_string().contains("N times faster"), "{e}");
        assert!(!out.exists());
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    }
    let _ = fs::remove_dir_all(&dir);
}

/// The MP4 sinks of the declared-track tests: H.264 and HEVC on VideoToolbox, x264 with `libx264`.
fn sound_codecs(test: &str) -> Vec<VideoCodec> {
    let mut codecs = vec![
        VideoCodec::h264(EncodePreset::Final),
        VideoCodec::hevc(EncodePreset::Final, false),
    ];
    if have_x264(&format!("{test} (x264)")) {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    codecs
}

/// The time of the last sample louder than a quarter of a 0.5 tone, in seconds after its start
/// (the end of the sample).
fn last_sound(s: &[f32]) -> f64 {
    let i = s
        .iter()
        .rposition(|v| v.abs() > 0.125)
        .expect("a tone in the sound");
    (i + 1) as f64 / 48_000.0
}

/// The RMS of 10 ms (10 periods of the 1 kHz tone) centred on `t` seconds.
fn rms_at(s: &[f32], t: f64) -> f64 {
    let c = (t * 48_000.0).round() as usize;
    let w = &s[c - 240..c + 240];
    (w.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>() / w.len() as f64).sqrt()
}

fn db(ratio: f64) -> f64 {
    20.0 * ratio.log10()
}

/// Declared tracks on both MP4 sinks: a tone track with `at=30` starts at `30/fps` (± 10 ms); its
/// last sample is at `min(at + length, film end)/fps` (± 10 ms), so a track longer than the film is
/// cut at the film's end; `trim` takes the file's part in frames.
#[test]
fn declared_tracks_start_at_at_and_end_at_the_earlier_of_their_end_and_the_film_end() {
    let test = "declared_tracks_start_at_at_and_end_at_the_earlier_of_their_end_and_the_film_end";
    if !have_ffmpeg(test) {
        return;
    }
    let dir = fresh_dir("declared-place");
    let short = dir.join("short.wav");
    wav(&short, 1.0, 0.0);
    let long = dir.join("long.wav");
    wav(&long, 5.0, 0.0);
    for codec in sound_codecs(test) {
        let cases = [
            // 1 s of tone at frame 30 of 90: from 1 s to 2 s.
            (MuxTrack::file(&short, 30), 1.0, 2.0),
            // 5 s of tone at frame 60 of 90: from 2 s, cut at the film's end (3 s).
            (MuxTrack::file(&long, 60), 2.0, 3.0),
            // Frames 15..45 of the long file at frame 30: from 1 s, 1 s long.
            (
                MuxTrack {
                    trim_start: 15,
                    trim_end: Some(45),
                    ..MuxTrack::file(&long, 30)
                },
                1.0,
                2.0,
            ),
        ];
        for (track, start, end) in cases {
            let out = dir.join("declared.mp4");
            let mux = AudioMux {
                tracks: vec![track.clone()],
            };
            render(
                config(&out, 320, 180, video(codec.clone(), Some(mux))),
                0,
                90,
            )
            .unwrap();
            let s = samples_f32(&out);
            let on = s.iter().position(|v| v.abs() > 0.125).unwrap() as f64 / 48_000.0;
            assert!(
                (on - start).abs() <= 0.010,
                "{codec:?} {track:?}: onset {on}"
            );
            let last = last_sound(&s);
            assert!(
                (last - end).abs() <= 0.010,
                "{codec:?} {track:?}: last {last}"
            );
            assert_eq!(ffprobe(&out).stream("video")["nb_frames"], "90");
            fs::remove_file(&out).unwrap();
        }
        assert!(tmp_names(&dir).is_empty(), "{:?}", tmp_names(&dir));
    }
    let _ = fs::remove_dir_all(&dir);
}

/// Declared tracks on both MP4 sinks: the level at each `volume` keyframe within 0.5 dB of the
/// source's amplitude times the keyframe's gain, held before the first keyframe and after the last,
/// linear between keyframes. A stereo source of amplitude 0.5 gives 0.5 per channel at gain 1; a
/// mono one 0.5/√2 per channel (a one-channel track is placed at equal power, −3 dB per channel).
#[test]
fn declared_track_gain_matches_each_volume_keyframe() {
    let test = "declared_track_gain_matches_each_volume_keyframe";
    if !have_ffmpeg(test) {
        return;
    }
    let dir = fresh_dir("declared-gain");
    let keys = [(30, 1.0f32), (60, 0.25), (75, 1.5), (90, 0.5)];
    // Before the first keyframe the gain is held at its value (1).
    let checks: Vec<(f64, f64)> = [(0.5, 1.0)]
        .into_iter()
        .chain(
            keys.iter()
                .map(|&(f, g)| (f64::from(f) / 30.0, f64::from(g))),
        )
        // Held after the last; linear halfway between 60 (0.25) and 75 (1.5).
        .chain([(3.5, 0.5), (67.5 / 30.0, 0.875)])
        .collect();
    for (channels, per_channel) in [(2u16, 0.5), (1, 0.5 / 2f64.sqrt())] {
        let sound = dir.join(format!("tone{channels}.wav"));
        tone_channels(&sound, 4.0, 0.0, 0.5, channels);
        let track = MuxTrack {
            volume: keys
                .iter()
                .map(|&(frame, gain)| GainKey { frame, gain })
                .collect(),
            ..MuxTrack::file(&sound, 0)
        };
        for codec in sound_codecs(test) {
            let out = dir.join("gain.mp4");
            let mux = AudioMux {
                tracks: vec![track.clone()],
            };
            render(
                config(&out, 320, 180, video(codec.clone(), Some(mux))),
                0,
                120,
            )
            .unwrap();
            let s = samples_f32(&out);
            for &(t, gain) in &checks {
                // A sine's amplitude is its RMS times √2.
                let got = rms_at(&s, t) * 2f64.sqrt();
                let want = per_channel * gain;
                assert!(
                    db(got / want).abs() <= 0.5,
                    "{codec:?}, {channels} ch: amplitude {got:.4} at {t:.3} s, want {want:.4} \
                     ({:.2} dB)",
                    db(got / want)
                );
            }
            fs::remove_file(&out).unwrap();
        }
    }
    let _ = fs::remove_dir_all(&dir);
}

/// Declared tracks on both MP4 sinks: `--frames=a-b` gives the same samples as the full render from
/// `a/fps`, within one AAC frame (1024 samples) of alignment; two tracks with a gain ramp across
/// `a` and one that started before it.
#[test]
fn a_slice_has_the_samples_of_the_full_render_from_its_first_frame() {
    let test = "a_slice_has_the_samples_of_the_full_render_from_its_first_frame";
    if !have_ffmpeg(test) {
        return;
    }
    let dir = fresh_dir("declared-slice");
    let a = dir.join("a.wav");
    wav(&a, 3.0, 0.2);
    let b = dir.join("b.wav");
    tone(&b, 2.0, 0.0, 0.3);
    let tracks = vec![
        MuxTrack {
            volume: vec![
                GainKey {
                    frame: 20,
                    gain: 0.2,
                },
                GainKey {
                    frame: 70,
                    gain: 1.0,
                },
            ],
            ..MuxTrack::file(&a, 10)
        },
        MuxTrack {
            trim_start: 6,
            ..MuxTrack::file(&b, 50)
        },
    ];
    for codec in sound_codecs(test) {
        let full = dir.join("full.mp4");
        let mux = AudioMux {
            tracks: tracks.clone(),
        };
        render(
            config(&full, 320, 180, video(codec.clone(), Some(mux.clone()))),
            0,
            120,
        )
        .unwrap();
        let slice = dir.join("slice.mp4");
        let (first, n) = (40u32, 50u32);
        render(
            config(&slice, 320, 180, video(codec.clone(), Some(mux))),
            first,
            n,
        )
        .unwrap();
        let (f, s) = (samples_f32(&full), samples_f32(&slice));
        let from = (f64::from(first) / 30.0 * 48_000.0) as usize;
        // Compare inside the slice, away from its two ends (AAC's edges).
        let (lo, hi) = (2048usize, s.len() - 2048);
        let residual = |shift: isize| -> f64 {
            let mut err = 0.0;
            let mut sig = 0.0;
            let start = (from + lo).wrapping_add_signed(shift);
            for (got, want) in s[lo..hi].iter().zip(&f[start..start + (hi - lo)]) {
                let r = f64::from(*want);
                err += (f64::from(*got) - r).powi(2);
                sig += r.powi(2);
            }
            err / sig
        };
        let (shift, err) = (-1024isize..=1024)
            .map(|d| (d, residual(d)))
            .min_by(|x, y| x.1.total_cmp(&y.1))
            .unwrap();
        // Within one AAC frame; the same samples up to AAC's coding noise (−30 dB).
        assert!(
            db(err.sqrt()) < -30.0,
            "{codec:?}: {:.1} dB at shift {shift}",
            db(err.sqrt())
        );
        let len = s.len() as f64 / 48_000.0;
        assert!(
            (len - f64::from(n) / 30.0).abs() <= 0.010,
            "{codec:?}: {len}"
        );
        fs::remove_file(&full).unwrap();
        fs::remove_file(&slice).unwrap();
    }
    let _ = fs::remove_dir_all(&dir);
}

/// A mix over full scale is clipped at full scale, and the pass reports the time of the first
/// clipped sample (the sink prints the warning with it); a mix that stays under full scale reports
/// none.
#[test]
fn a_mix_over_full_scale_is_clipped_at_full_scale() {
    let test = "a_mix_over_full_scale_is_clipped_at_full_scale";
    if !have_ffmpeg(test) {
        return;
    }
    let mut codecs = vec![VideoCodec::h264(EncodePreset::Final)];
    if have_x264(&format!("{test} (x264)")) {
        codecs.push(VideoCodec::x264(EncodePreset::Final, None));
    }
    let dir = fresh_dir("declared-clip");
    let loud = dir.join("loud.wav");
    tone(&loud, 3.0, 0.0, 0.8);
    let n = 90;
    for codec in codecs {
        let plain = dir.join("plain.mp4");
        render(config(&plain, 320, 180, video(codec.clone(), None)), 0, n).unwrap();
        // Two 0.8 tones in phase from frame 30 (1 s): 1.6 there, unclipped.
        let over = place(
            &[
                (MuxTrack::file(&loud, 0), 3.0),
                (MuxTrack::file(&loud, 30), 3.0),
            ],
            0,
            FPS,
            n,
        );
        let out = dir.join("over.mp4");
        let at = mux_pass(&codec, &plain, &over, n, &out).expect("a clipped sample");
        assert!(
            (at - 1.0).abs() <= 0.002,
            "{codec:?}: first clipped at {at}"
        );
        let s = samples_f32(&out);
        let peak = |a: f64, b: f64| {
            s[(a * 48_000.0) as usize..(b * 48_000.0) as usize]
                .iter()
                .fold(0.0f32, |m, v| m.max(v.abs()))
        };
        // One tone alone (each channel of a mono file's level in the stereo mix); two would sum
        // over full scale, but the mix is clipped there (AAC's coding ringing aside).
        let single = peak(0.1, 0.9);
        assert!(
            2.0 * single > 1.05,
            "{codec:?}: {single}: the test sums over full scale"
        );
        let both = peak(1.1, 2.9);
        assert!(
            (0.95..=1.1).contains(&both),
            "{codec:?}: peak {both}, one tone {single}"
        );
        let line = crate::audio::clip_line(&over, at, 0, FPS);
        assert!(
            line.contains("sound track 1") && line.contains("sound track 2"),
            "{line}"
        );
        fs::remove_file(&out).unwrap();
        // The same tracks at half gain: 0.8 at most, nothing clipped.
        let half = |t: MuxTrack| MuxTrack {
            volume: vec![GainKey {
                frame: 0,
                gain: 0.5,
            }],
            ..t
        };
        let under = place(
            &[
                (half(MuxTrack::file(&loud, 0)), 3.0),
                (half(MuxTrack::file(&loud, 30)), 3.0),
            ],
            0,
            FPS,
            n,
        );
        assert_eq!(mux_pass(&codec, &plain, &under, n, &out), None, "{codec:?}");
        fs::remove_file(&out).unwrap();
        fs::remove_file(&plain).unwrap();
    }
    let _ = fs::remove_dir_all(&dir);
}
