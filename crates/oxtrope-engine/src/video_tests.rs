//! The checks of a video-only MP4, per codec, on frames fed without JS: `FrameJob`s of solid
//! layers through the pipeline threads (compositor → NV12 BT.709 pass in a `420v` pool buffer →
//! `VideoToolboxSink` with H.264 or HEVC, or `X264PipeSink` with `libx264` in `ffmpeg`; the P010
//! pass in an `x420` buffer → VT HEVC `Main10` for `--pixel-format=yuv420p10le`). The container
//! fields are read by `ffprobe` from FFmpeg on `PATH`, the `moov`/`mdat` order and the `colr`
//! atom by a parser of our own, the pixels by decoding with `ffmpeg` to raw `yuv420p` (no
//! conversion: the stream's own format).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use oxtrope_compositor::fonts::{FontRegistry, FontWarnings};
use oxtrope_core::{
    EncodeConfig, EncodePreset, EncodeStats, LayerPayload, OwnedLayer, PanelTransform,
    PipelineConfig, SinkMode, StickyError, VideoCodec,
};
use serde_json::Value;

use crate::pipeline::{FrameJob, Pipeline, PipelineSpec, Tools};

const FPS: u32 = 30;

fn fresh_dir(name: &str) -> PathBuf {
    static N: AtomicU64 = AtomicU64::new(0);
    let dir = std::env::temp_dir().join(format!(
        "ox-video-{name}-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::Relaxed)
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn solid(rect: [f64; 4], rgb: [f64; 3]) -> OwnedLayer {
    OwnedLayer {
        shot_idx: 0,
        group: 0,
        dst_rect: rect,
        opacity: 1.0,
        blend: oxtrope_core::Blend::Normal,
        box_transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        box_w: oxtrope_core::W_AFFINE,
        clip: Vec::new(),
        path: "Solid".to_owned(),
        payload: LayerPayload::Solid {
            rgba: [rgb[0], rgb[1], rgb[2], 1.0],
        },
    }
}

/// The gray of frame `i` (8-bit sRGB code value): distinct per frame, so the decoded order shows.
fn gray(i: u32) -> u32 {
    40 + (i * 7) % 180
}

/// The left half gray `gray(i)`, the right half a fixed orange.
const ORANGE: [f64; 3] = [1.0, 0.5, 0.0];

fn job(frame_idx: u32, i: u32, w: u32, h: u32) -> FrameJob {
    let (wf, hf) = (f64::from(w), f64::from(h));
    let g = f64::from(gray(i)) / 255.0;
    FrameJob {
        frame_idx,
        shots: vec![PanelTransform::IDENTITY],
        groups: Vec::new(),
        layers: vec![
            solid([0.0, 0.0, wf, hf], [g, g, g]),
            solid([(wf / 2.0).ceil(), 0.0, wf - (wf / 2.0).ceil(), hf], ORANGE),
        ],
        stages: Vec::new(),
    }
}

/// Renders `frames` (composition frame numbers) into `<dir>/out.mp4` with H.264.
fn render(
    dir: &Path,
    w: u32,
    h: u32,
    frames: impl IntoIterator<Item = u32>,
    preset: EncodePreset,
) -> (PathBuf, EncodeStats) {
    render_with(dir, w, h, frames, preset, VideoCodec::h264(preset))
}

/// [`render`] with `codec`.
fn render_with(
    dir: &Path,
    w: u32,
    h: u32,
    frames: impl IntoIterator<Item = u32>,
    preset: EncodePreset,
    codec: VideoCodec,
) -> (PathBuf, EncodeStats) {
    let jobs = frames
        .into_iter()
        .enumerate()
        .map(|(i, f)| job(f, i as u32, w, h));
    render_jobs(dir, w, h, preset, codec, jobs)
}

/// `jobs` into `<dir>/out.mp4` with `codec`.
fn render_jobs(
    dir: &Path,
    w: u32,
    h: u32,
    preset: EncodePreset,
    codec: VideoCodec,
    jobs: impl IntoIterator<Item = FrameJob>,
) -> (PathBuf, EncodeStats) {
    let out = dir.join("out.mp4");
    let sticky = Arc::new(StickyError::new());
    let pipeline = Pipeline::start(spec_with(&out, w, h, preset, codec), &sticky).unwrap();
    for j in jobs {
        pipeline.submit(j, false).unwrap();
    }
    let stats = pipeline.finish();
    assert!(sticky.get().is_none(), "{:?}", sticky.get());
    (out, stats.expect("encode stats"))
}

fn spec(out: &Path, w: u32, h: u32, preset: EncodePreset) -> PipelineSpec {
    spec_with(out, w, h, preset, VideoCodec::h264(preset))
}

fn spec_with(out: &Path, w: u32, h: u32, preset: EncodePreset, codec: VideoCodec) -> PipelineSpec {
    PipelineSpec {
        device: crate::macos::gpu_device().unwrap(),
        config: match preset {
            EncodePreset::Final => PipelineConfig::VIDEO,
            EncodePreset::Draft => PipelineConfig::DRAFT,
        },
        encode: EncodeConfig {
            output_path: out.to_path_buf(),
            width: w,
            height: h,
            fps: FPS,
            mode: SinkMode::Video {
                codec,
                preset,
                audio: None,
            },
        },
        fonts: FontRegistry::new(Vec::new()).library(),
        warnings: Arc::new(FontWarnings::default()),
        composition: "VideoTest".to_owned(),
        tools: Tools::default(),
    }
}

fn ffprobe(path: &Path) -> Value {
    let out = Command::new("ffprobe")
        .args([
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
        ])
        .arg(path)
        .output()
        .expect("ffprobe from FFmpeg on PATH (container checks)");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

/// The decoded frames as `yuv420p` planes, without conversion.
fn decode(path: &Path, w: u32, h: u32) -> Vec<Vec<u8>> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-f", "rawvideo", "-pix_fmt", "yuv420p", "-"])
        .output()
        .expect("ffmpeg on PATH");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let size = (w * h + 2 * w.div_ceil(2) * h.div_ceil(2)) as usize;
    assert_eq!(out.stdout.len() % size, 0);
    out.stdout.chunks(size).map(<[u8]>::to_vec).collect()
}

/// The top-level boxes of an MP4: `(type, offset, size)`.
fn top_boxes(bytes: &[u8]) -> Vec<(String, usize, usize)> {
    let mut boxes = Vec::new();
    let mut at = 0;
    while at + 8 <= bytes.len() {
        let mut size = u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        let kind = String::from_utf8_lossy(&bytes[at + 4..at + 8]).into_owned();
        if size == 1 {
            size = u64::from_be_bytes(bytes[at + 8..at + 16].try_into().unwrap()) as usize;
        } else if size == 0 {
            size = bytes.len() - at;
        }
        assert!(size >= 8, "box {kind} at {at} of size {size}");
        boxes.push((kind, at, size));
        at += size;
    }
    assert_eq!(at, bytes.len(), "the boxes cover the file");
    boxes
}

/// The `colr` box of type `nclx` (ISO/IEC 14496-12, §12.1.5): primaries, transfer, matrix, full
/// range flag.
fn colr_nclx(bytes: &[u8]) -> (u16, u16, u16, bool) {
    let at = bytes
        .windows(8)
        .position(|w| w == b"colrnclx")
        .expect("a colr nclx box")
        + 8;
    let u16_at = |i: usize| u16::from_be_bytes([bytes[i], bytes[i + 1]]);
    (
        u16_at(at),
        u16_at(at + 2),
        u16_at(at + 4),
        bytes[at + 6] & 0x80 != 0,
    )
}

/// The fields every Oxtrope H.264 MP4 has, whatever its size and preset: one video stream,
/// `pix_fmt=yuv420p`, `color_range=tv`, BT.709 color space, transfer and primaries,
/// `chroma_location=left`, `r_frame_rate == avg_frame_rate == fps`, `start_time=0`, `n` frames,
/// `moov` before `mdat`, and the `colr`/`nclx` atom `1-1-1` limited. `chroma_location=left` is no
/// evidence by itself: FFmpeg reports `left` when the SPS has no chroma location (as VT writes
/// it); the proof of the tag is the pool attachment test in `oxtrope-compositor` `nv12_tests.rs`,
/// and [`assert_sps_chroma_left`] checks that the SPS says nothing else.
#[track_caller]
fn assert_container(path: &Path, w: u32, h: u32, n: u32, profile: &str) -> Value {
    assert_container_of(path, "h264", w, h, n, profile)
}

/// [`assert_container`] for the stream of `codec` (`h264`, `hevc`): HEVC also has the
/// `codec_tag_string=hvc1`.
#[track_caller]
fn assert_container_of(path: &Path, codec: &str, w: u32, h: u32, n: u32, profile: &str) -> Value {
    assert_container_as(path, codec, "yuv420p", w, h, n, profile)
}

/// [`assert_container_of`] with the `pix_fmt` of the stream (`yuv420p10le` for HEVC 10-bit).
#[track_caller]
fn assert_container_as(
    path: &Path,
    codec: &str,
    pix_fmt: &str,
    w: u32,
    h: u32,
    n: u32,
    profile: &str,
) -> Value {
    let probe = ffprobe(path);
    assert_eq!(probe["format"]["nb_streams"], 1, "{probe}");
    let s = &probe["streams"][0];
    let fields = [
        ("codec_type", "video"),
        ("codec_name", codec),
        ("profile", profile),
        ("pix_fmt", pix_fmt),
        ("color_range", "tv"),
        ("color_space", "bt709"),
        ("color_transfer", "bt709"),
        ("color_primaries", "bt709"),
        ("chroma_location", "left"),
        ("r_frame_rate", "30/1"),
        ("avg_frame_rate", "30/1"),
    ];
    for (k, v) in fields {
        assert_eq!(s[k], v, "{k} in {s}");
    }
    assert_eq!(
        (s["width"].as_u64(), s["height"].as_u64()),
        (Some(w.into()), Some(h.into()))
    );
    assert_eq!(
        s["start_time"].as_str().map(|t| t.parse::<f64>().unwrap()),
        Some(0.0),
        "{s}"
    );
    assert_eq!(s["nb_frames"], n.to_string(), "{s}");
    if codec == "hevc" {
        assert_eq!(s["codec_tag_string"], "hvc1", "{s}");
    }
    let bytes = std::fs::read(path).unwrap();
    let boxes = top_boxes(&bytes);
    let pos = |k: &str| {
        boxes
            .iter()
            .position(|b| b.0 == k)
            .unwrap_or_else(|| panic!("{k} in {boxes:?}"))
    };
    assert_eq!(boxes[0].0, "ftyp");
    assert!(pos("moov") < pos("mdat"), "{boxes:?}");
    assert_eq!(colr_nclx(&bytes), (1, 1, 1, false));
    assert_sps_chroma_left(path);
    s.clone()
}

/// The SPS (`-bsf:v trace_headers`) either has no chroma location (`chroma_loc_info_present_flag`
/// 0, which decoders read as `left`) or says `left` (`chroma_sample_loc_type_top_field` 0): never
/// a location other than the one the compositor's chroma filter writes (`Left`).
#[track_caller]
fn assert_sps_chroma_left(path: &Path) {
    let out = Command::new("ffmpeg")
        .args(["-hide_banner", "-v", "trace", "-i"])
        .arg(path)
        .args([
            "-c",
            "copy",
            "-bsf:v",
            "trace_headers",
            "-frames:v",
            "1",
            "-f",
            "null",
            "-",
        ])
        .output()
        .expect("ffmpeg on PATH");
    assert!(out.status.success(), "ffmpeg trace_headers");
    let log = String::from_utf8_lossy(&out.stderr);
    let value = |name: &str| {
        log.lines()
            .find(|l| l.split_whitespace().any(|w| w == name))
            .and_then(|l| l.rsplit(' ').next())
            .and_then(|v| v.parse::<u32>().ok())
    };
    assert_eq!(value("vui_parameters_present_flag"), Some(1), "no VUI");
    match value("chroma_loc_info_present_flag") {
        Some(0) => {}
        Some(1) => assert_eq!(value("chroma_sample_loc_type_top_field"), Some(0)),
        other => panic!("chroma_loc_info_present_flag {other:?}"),
    }
}

const KR: f64 = 0.2126;
const KB: f64 = 0.0722;

/// BT.709 8-bit video range Y, Cb, Cr of an sRGB color (ITU-R BT.709-6 items 3.2–3.5).
fn ycbcr(rgb: [f64; 3]) -> [f64; 3] {
    let e = KR * rgb[0] + (1.0 - KR - KB) * rgb[1] + KB * rgb[2];
    [
        16.0 + 219.0 * e,
        128.0 + 224.0 * (rgb[2] - e) / (2.0 * (1.0 - KB)),
        128.0 + 224.0 * (rgb[0] - e) / (2.0 * (1.0 - KR)),
    ]
}

/// The decoded frames hold the composited colors through the BT.709 video-range matrix, in order
/// (frame `i`'s gray at the left, orange at the right), within the encoder's error at these flat
/// areas (2 code values); no frame dropped or reordered.
#[track_caller]
fn assert_pixels(path: &Path, w: u32, h: u32, n: u32) {
    let frames = decode(path, w, h);
    assert_eq!(frames.len(), n as usize);
    let (cw, ch) = (w.div_ceil(2), h.div_ceil(2));
    let orange = ycbcr(ORANGE);
    for (i, f) in frames.iter().enumerate() {
        let g = f64::from(gray(i as u32)) / 255.0;
        let want_gray = ycbcr([g, g, g]);
        let (y, cb, cr) = (
            &f[..(w * h) as usize],
            &f[(w * h) as usize..][..(cw * ch) as usize],
            &f[(w * h + cw * ch) as usize..],
        );
        let near = |got: u8, want: f64, what: &str| {
            assert!(
                (f64::from(got) - want).abs() <= 2.0,
                "frame {i} {what}: {got} vs {want:.2}"
            );
        };
        let (lx, rx, my) = (w / 8, w - 1 - w / 8, h / 2);
        near(y[(my * w + lx) as usize], want_gray[0], "gray Y");
        near(y[(my * w + rx) as usize], orange[0], "orange Y");
        let (lcx, rcx, mcy) = (lx / 2, rx / 2, my / 2);
        near(cb[(mcy * cw + lcx) as usize], 128.0, "gray Cb");
        near(cr[(mcy * cw + lcx) as usize], 128.0, "gray Cr");
        near(cb[(mcy * cw + rcx) as usize], orange[1], "orange Cb");
        near(cr[(mcy * cw + rcx) as usize], orange[2], "orange Cr");
    }
}

/// The container on the standard profile (`--codec=h264`, `Final`): H.264 High with B-frames
/// (`has_b_frames`), and the decoded pixels; `EncodeStats` counts the frames and the file's bytes.
#[test]
fn the_standard_profile_meets_the_container_criteria() {
    let dir = fresh_dir("standard");
    let (w, h, n) = (640, 360, 60);
    let (out, stats) = render(&dir, w, h, 0..n, EncodePreset::Final);
    let s = assert_container(&out, w, h, n, "High");
    assert!(s["has_b_frames"].as_u64().unwrap() > 0, "{s}");
    assert_eq!(stats.frames, n);
    assert_eq!(stats.bytes, std::fs::metadata(&out).unwrap().len());
    assert_pixels(&out, w, h, n);
    let _ = std::fs::remove_dir_all(&dir);
}

/// `--encode-preset=draft`: H.264 Main without frame reordering.
#[test]
fn the_draft_profile_is_main_without_b_frames() {
    let dir = fresh_dir("draft");
    let (w, h, n) = (320, 180, 30);
    let (out, _) = render(&dir, w, h, 0..n, EncodePreset::Draft);
    let s = assert_container(&out, w, h, n, "Main");
    assert_eq!(s["has_b_frames"], 0, "{s}");
    assert_pixels(&out, w, h, n);
    let _ = std::fs::remove_dir_all(&dir);
}

/// Micro-renders of 1 frame (`--frames=42`) and 2 frames (`--frames=0-1`): the B-frame flush
/// completes and `AVAssetWriter` does not hang.
#[test]
fn micro_renders_of_one_and_two_frames_flush() {
    for frames in [42..43, 0..2] {
        let dir = fresh_dir("micro");
        let n = frames.len() as u32;
        let (out, stats) = render(&dir, 320, 180, frames, EncodePreset::Final);
        assert_eq!(stats.frames, n);
        assert_container(&out, 320, 180, n, "High");
        assert_pixels(&out, 320, 180, n);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// PTS come from the sink's own counter, so a slice (`--frames=120-130`) starts at 0 and lasts
/// `11/fps`.
#[test]
fn a_slice_starts_at_zero() {
    let dir = fresh_dir("slice");
    let (out, _) = render(&dir, 320, 180, 120..=130, EncodePreset::Final);
    assert_container(&out, 320, 180, 11, "High");
    let probe = ffprobe(&out);
    let duration: f64 = probe["streams"][0]["duration"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    assert!((duration - 11.0 / 30.0).abs() < 1e-3, "{duration}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// Widths with row padding (`1080×1920`, `1080×1080`, `1400×500`): the strides are read from the
/// buffer. 150 frames at 1080×1080 pass through a pool of at most 10 buffers, so a buffer kept per
/// frame by the sink would exhaust it (code 6) long before the end.
#[test]
fn padded_widths_and_no_pool_buffer_leak() {
    for (w, h, n) in [(1080, 1920, 8), (1080, 1080, 150), (1400, 500, 8)] {
        let dir = fresh_dir("sizes");
        let (out, stats) = render(&dir, w, h, 0..n, EncodePreset::Final);
        assert_eq!(stats.frames, n);
        assert_container(&out, w, h, n, "High");
        assert_pixels(&out, w, h, n);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// An odd side (e.g. 47×29 from `--scale`) cannot be H.264 4:2:0 (crop unit 2): `configure` fails
/// with code 2 instead of a stream one column and row short, and nothing is written.
#[test]
fn an_odd_video_size_is_code_2() {
    for (w, h) in [(47, 29), (48, 29), (47, 30)] {
        let dir = fresh_dir("odd");
        let sticky = Arc::new(StickyError::new());
        let spec = spec(&dir.join("out.mp4"), w, h, EncodePreset::Final);
        let err = Pipeline::start(spec, &sticky).err().expect("refused");
        assert_eq!(err.exit_code(), 2, "{err}");
        assert!(err.to_string().contains("even"), "{err}");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "{w}x{h}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// FFmpeg with `libx264`; without it the x264 tests are skipped with a line on stderr.
fn have_x264(test: &str) -> bool {
    let ok = Command::new("ffmpeg")
        .args(["-hide_banner", "-encoders"])
        .output()
        .is_ok_and(|o| {
            o.status.success()
                && String::from_utf8_lossy(&o.stdout)
                    .split_whitespace()
                    .any(|w| w == "libx264")
        });
    if !ok {
        oxtrope_core::log::info(&format!("skipped {test}: no ffmpeg with libx264 on PATH"));
    }
    ok
}

/// The codecs of the per-codec container tests: `--codec=hevc` (VT HEVC Main, `hvc1`) and, with
/// `libx264` on `PATH`, `--codec=x264` (High). `(codec, ffprobe name, profile)`.
fn codecs(test: &str) -> Vec<(VideoCodec, &'static str, &'static str)> {
    let mut list = vec![(VideoCodec::hevc(EncodePreset::Final, false), "hevc", "Main")];
    if have_x264(test) {
        list.push((VideoCodec::x264(EncodePreset::Final, None), "h264", "High"));
    }
    list
}

/// The container per codec: the fields of [`assert_container`] (with `hvc1` for HEVC), and the
/// decoded pixels, for HEVC and x264 on compositor frames; both reorder frames (`has_b_frames`).
#[test]
fn every_codec_meets_the_container_criteria() {
    for (codec, name, profile) in codecs("every_codec_meets_the_container_criteria") {
        let dir = fresh_dir("codec");
        let (w, h, n) = (640, 360, 60);
        let (out, stats) = render_with(&dir, w, h, 0..n, EncodePreset::Final, codec.clone());
        let s = assert_container_of(&out, name, w, h, n, profile);
        assert!(s["has_b_frames"].as_u64().unwrap() > 0, "{codec:?}: {s}");
        assert_eq!(stats.frames, n);
        assert_eq!(stats.bytes, std::fs::metadata(&out).unwrap().len());
        assert_pixels(&out, w, h, n);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// Edge cases per codec: micro-renders of 1 frame (`--frames=42`) and 2 frames (`--frames=0-1`)
/// flush, and the widths with row padding (`1080×1920`, `1080×1080`, `1400×500`) come out
/// whole.
#[test]
fn every_codec_flushes_micro_renders_and_reads_padded_rows() {
    for (codec, name, profile) in codecs("every_codec_flushes_micro_renders_and_reads_padded_rows")
    {
        for frames in [42..43, 0..2] {
            let dir = fresh_dir("codec-micro");
            let n = frames.len() as u32;
            let (out, stats) =
                render_with(&dir, 320, 180, frames, EncodePreset::Final, codec.clone());
            assert_eq!(stats.frames, n, "{codec:?}");
            assert_container_of(&out, name, 320, 180, n, profile);
            assert_pixels(&out, 320, 180, n);
            let _ = std::fs::remove_dir_all(&dir);
        }
        for (w, h, n) in [(1080, 1920, 8), (1080, 1080, 30), (1400, 500, 8)] {
            let dir = fresh_dir("codec-sizes");
            let (out, stats) = render_with(&dir, w, h, 0..n, EncodePreset::Final, codec.clone());
            assert_eq!(stats.frames, n, "{codec:?}");
            assert_container_of(&out, name, w, h, n, profile);
            assert_pixels(&out, w, h, n);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

/// The decoded frames as `yuv420p10le` planes (10-bit codes), without conversion.
fn decode10(path: &Path, w: u32, h: u32) -> Vec<Vec<u16>> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-f", "rawvideo", "-pix_fmt", "yuv420p10le", "-"])
        .output()
        .expect("ffmpeg on PATH");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let size = 2 * (w * h + 2 * w.div_ceil(2) * h.div_ceil(2)) as usize;
    assert_eq!(out.stdout.len() % size, 0);
    out.stdout
        .chunks(size)
        .map(|f| {
            f.as_chunks::<2>()
                .0
                .iter()
                .map(|b| u16::from_le_bytes(*b))
                .collect()
        })
        .collect()
}

/// The sRGB color of BT.709 10-bit video-range codes (ITU-R BT.709-6 items 3.2–3.5, inverted in
/// f64), each channel clamped to [0, 1].
fn rgb10(y: u16, cb: u16, cr: u16) -> [f64; 3] {
    let e = (f64::from(y) - 64.0) / 876.0;
    let cb = (f64::from(cb) - 512.0) / 896.0;
    let cr = (f64::from(cr) - 512.0) / 896.0;
    let r = e + 2.0 * (1.0 - KR) * cr;
    let b = e + 2.0 * (1.0 - KB) * cb;
    let g = (e - KR * r - KB * b) / (1.0 - KR - KB);
    [r, g, b].map(|c| c.clamp(0.0, 1.0))
}

/// The cells of the 10-bit test frames: every combination of 0, 0.2, …, 1 per channel (216
/// colors), 36 per frame in a 6×6 grid, so [`COLOR_SETS`] frames show each once.
const GRID: u32 = 6;
const COLOR_SETS: u32 = 6;

fn cell_color(set: u32, cell: u32) -> [f64; 3] {
    let k = set * GRID * GRID + cell;
    [k / 36, (k / 6) % 6, k % 6].map(|l| f64::from(l) * 0.2)
}

/// Frame `frame_idx` of the 10-bit test: color set `frame_idx % COLOR_SETS` in a 6×6 grid.
fn cells_job(frame_idx: u32, w: u32, h: u32) -> FrameJob {
    let (cw, ch) = (f64::from(w / GRID), f64::from(h / GRID));
    let layers = (0..GRID * GRID)
        .map(|cell| {
            let (cx, cy) = (f64::from(cell % GRID), f64::from(cell / GRID));
            solid(
                [cx * cw, cy * ch, cw, ch],
                cell_color(frame_idx % COLOR_SETS, cell),
            )
        })
        .collect();
    FrameJob {
        frame_idx,
        shots: vec![PanelTransform::IDENTITY],
        groups: Vec::new(),
        layers,
        stages: Vec::new(),
    }
}

/// `--codec=hevc --pixel-format=yuv420p10le` renders compositor frames through the P010 write into
/// `x420` pool buffers and VT `Main10`: an `hvc1` HEVC `Main 10` stream, `pix_fmt=yuv420p10le`, and
/// every other field of [`assert_container`] (BT.709, `tv` range, `chroma_location=left`, CFR,
/// `start_time=0`, `moov` before `mdat`, the `colr` atom), with frame reordering; its decoded
/// pixels, every combination of 0, 0.2, …, 1 per channel at the centre of a flat cell, within ΔE2000
/// < 1.5 of the composited color. Also a one-frame render (the flush) and a width with row padding
/// (`1400×500`), and the Draft preset (`Main 10` without frame reordering).
#[test]
fn ten_bit_hevc_meets_the_container_criteria_within_delta_e_1_5() {
    let codec = VideoCodec::hevc(EncodePreset::Final, true);
    let dir = fresh_dir("hevc10");
    let (w, h, n) = (1280, 720, 30);
    let (out, stats) = render_jobs(
        &dir,
        w,
        h,
        EncodePreset::Final,
        codec.clone(),
        (0..n).map(|f| cells_job(f, w, h)),
    );
    let s = assert_container_as(&out, "hevc", "yuv420p10le", w, h, n, "Main 10");
    assert!(s["has_b_frames"].as_u64().unwrap() > 0, "{s}");
    assert_eq!(stats.frames, n);
    assert_eq!(stats.bytes, std::fs::metadata(&out).unwrap().len());
    let frames = decode10(&out, w, h);
    assert_eq!(frames.len(), n as usize);
    let (cw, ch) = (w / 2, h / 2);
    let mut worst: f64 = 0.0;
    let (mut grays_checked, mut shifted_out) = (0, false);
    for (i, f) in frames.iter().enumerate() {
        let (y, cb, cr) = (
            &f[..(w * h) as usize],
            &f[(w * h) as usize..][..(cw * ch) as usize],
            &f[(w * h + cw * ch) as usize..],
        );
        for cell in 0..GRID * GRID {
            // The centre of the cell, on an even column and row (its own 2×2 chroma block).
            let px = ((cell % GRID) * (w / GRID) + w / GRID / 2) & !1;
            let py = ((cell / GRID) * (h / GRID) + h / GRID / 2) & !1;
            let c = ((py / 2) * cw + px / 2) as usize;
            let got = rgb10(y[(py * w + px) as usize], cb[c], cr[c]);
            let want = cell_color(i as u32 % COLOR_SETS, cell);
            let de = oxtrope_compositor::delta_e::delta_e2000(want, got);
            worst = worst.max(de);
            assert!(
                de < 1.5,
                "frame {i} cell {cell}: {want:?} → {got:?}: ΔE2000 {de}"
            );
            // The grays 0.2–0.8: 10-bit Y codes 239, 414, 590, 765 (64 + 876·g rounded), none a
            // multiple of 4. The decoded Y is that code ±1 (the encoder on a flat cell); an 8-bit
            // chain shifted to 10 bits (4·round(16 + 219·g): 240, 416, 588, 764) is 2 away at 0.4
            // and 0.6, so a write or encode at 8 bits fails here.
            if want[0] == want[1] && want[1] == want[2] && want[0] > 0.0 && want[0] < 1.0 {
                let code = (64.0 + 876.0 * want[0]).round() as i32;
                let shifted = 4 * (16.0 + 219.0 * want[0]).round() as i32;
                let got_y = i32::from(y[(py * w + px) as usize]);
                assert!(
                    (got_y - code).abs() <= 1,
                    "frame {i} gray {}: Y {got_y}, want {code} ± 1 (8-bit chain: {shifted})",
                    want[0]
                );
                grays_checked += 1;
                shifted_out |= (shifted - code).abs() > 1;
            }
        }
    }
    // Each of the 4 grays shows in 5 of the 30 frames; at least one 8-bit value is outside ±1.
    assert_eq!(grays_checked, 20);
    assert!(shifted_out);
    oxtrope_core::log::info(&format!("10-bit HEVC: worst ΔE2000 {worst:.3}"));
    let _ = std::fs::remove_dir_all(&dir);

    for (w, h, frames) in [(320, 180, 42..43), (1400, 500, 0..8)] {
        let dir = fresh_dir("hevc10-edges");
        let n = frames.len() as u32;
        let (out, stats) = render_jobs(
            &dir,
            w,
            h,
            EncodePreset::Final,
            codec.clone(),
            frames.map(|f| cells_job(f, w, h)),
        );
        assert_eq!(stats.frames, n);
        assert_container_as(&out, "hevc", "yuv420p10le", w, h, n, "Main 10");
        assert_eq!(decode10(&out, w, h).len(), n as usize);
        let _ = std::fs::remove_dir_all(&dir);
    }

    let dir = fresh_dir("hevc10-draft");
    let (w, h, n) = (320, 180, 30);
    let (out, _) = render_jobs(
        &dir,
        w,
        h,
        EncodePreset::Draft,
        VideoCodec::hevc(EncodePreset::Draft, true),
        (0..n).map(|f| cells_job(f, w, h)),
    );
    let s = assert_container_as(&out, "hevc", "yuv420p10le", w, h, n, "Main 10");
    assert_eq!(s["has_b_frames"], 0, "{s}");
    let _ = std::fs::remove_dir_all(&dir);
}
