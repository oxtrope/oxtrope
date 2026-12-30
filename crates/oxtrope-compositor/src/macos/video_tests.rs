//! The macOS clip decoder and the kernel's `VideoYuv` branch. Test clips are made by each test with
//! `ffmpeg` on `PATH` (generated media only) in a directory of its own. BT.709/BT.601 values come
//! from ITU-R BT.709-6 §3 and BT.601-7 §2.5 (8-bit video range: `Y = 16 + 219·E'Y`, `C = 128 +
//! 224·E'C`; 10-bit: `64 + 876·E'Y`, `512 + 896·E'C`), computed here in f64 independently of the
//! kernel.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::ptr::{NonNull, null_mut};
use std::time::{Duration, Instant};

use crossbeam_channel::bounded;
use objc2_core_foundation::{CFDictionary, CFRetained, CFString, CFType};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferCreate, CVPixelBufferGetBaseAddressOfPlane,
    CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetHeightOfPlane,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
    kCVPixelBufferIOSurfacePropertiesKey, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    kCVPixelFormatType_420YpCbCr10BiPlanarFullRange,
    kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange,
};
use oxtrope_core::macos::send::PixelBuffer;
use oxtrope_core::{
    CompositeLayer, FrameBuffer, Never, OutputTarget, PanelTransform, PipelineConfig,
    PipelineError, PixelFormat, VideoFit,
};

use super::tests::{Frame, compositor, solid};
use super::video::{AvReader, probe::ClipProbe, probe_clip};
use crate::delta_e::delta_e2000;
use crate::video::{ClipDecoder, FrameTime, Pts, Wait, fit_video};
use crate::{CompositeInput, Compositor, OutputPool};

// ---- Test clips ----

fn fresh_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ox-clip-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Runs `ffmpeg -y -v error <args> <out>`; the clip at `out`.
fn ffmpeg(out: &Path, args: &[&str]) -> PathBuf {
    let status = Command::new("ffmpeg")
        .args(["-y", "-v", "error", "-nostdin"])
        .args(args)
        .arg(out)
        .status()
        .expect("ffmpeg on PATH");
    assert!(status.success(), "ffmpeg {args:?} {}", out.display());
    out.to_path_buf()
}

/// A moving test pattern, `rate` fps, `secs` s, `w × h`.
fn pattern(w: u32, h: u32, rate: u32, secs: u32) -> String {
    format!("testsrc2=size={w}x{h}:rate={rate}:duration={secs}")
}

/// H.264 with B-frames and a short GOP (so a restart lands inside a GOP).
fn h264(dir: &Path) -> PathBuf {
    ffmpeg(
        &dir.join("h264.mp4"),
        &[
            "-f",
            "lavfi",
            "-i",
            &pattern(64, 48, 24, 3),
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-g",
            "12",
            "-bf",
            "2",
        ],
    )
}

fn hevc10(dir: &Path) -> PathBuf {
    ffmpeg(
        &dir.join("hevc10.mp4"),
        &[
            "-f",
            "lavfi",
            "-i",
            &pattern(64, 48, 25, 2),
            "-c:v",
            "libx265",
            "-pix_fmt",
            "yuv420p10le",
            "-tag:v",
            "hvc1",
            "-x265-params",
            "log-level=error:keyint=10",
        ],
    )
}

fn prores(dir: &Path) -> PathBuf {
    ffmpeg(
        &dir.join("prores.mov"),
        &[
            "-f",
            "lavfi",
            "-i",
            &pattern(64, 48, 30, 1),
            "-c:v",
            "prores_ks",
            "-profile:v",
            "2",
            "-pix_fmt",
            "yuv422p10le",
        ],
    )
}

// ---- Reading through the decoder thread ----

struct Reading {
    decoder: ClipDecoder,
    shutdown: oxtrope_core::Shutdown,
    _stop: crossbeam_channel::Sender<Never>,
}

impl Reading {
    fn new(path: &Path) -> Self {
        let (stop, shutdown) = bounded::<Never>(0);
        let p = path.to_path_buf();
        let decoder = ClipDecoder::spawn(
            path,
            PipelineConfig::VIDEO.decode_ring,
            shutdown.clone(),
            move || AvReader::open(&p),
        )
        .unwrap();
        Self {
            decoder,
            shutdown,
            _stop: stop,
        }
    }

    fn try_frame(&mut self, frame: u32, fps: u32) -> Result<crate::video::FrameRef, PipelineError> {
        self.try_at(f64::from(frame), fps)
    }

    fn try_at(&mut self, frame: f64, fps: u32) -> Result<crate::video::FrameRef, PipelineError> {
        let wait = Wait {
            deadline: Instant::now() + Duration::from_secs(10),
            limit_ms: 10_000,
            shutdown: &self.shutdown,
        };
        self.decoder.frame_at(FrameTime { frame, fps }, wait)
    }

    /// The frame's Y and CbCr bytes without row padding, and its pts.
    fn planes(&mut self, frame: u32, fps: u32) -> (Vec<u8>, (i64, i32)) {
        self.planes_at(f64::from(frame), fps)
    }

    fn planes_at(&mut self, frame: f64, fps: u32) -> (Vec<u8>, (i64, i32)) {
        let f = self.try_at(frame, fps).unwrap();
        let mapped = f.buffer.map_read().unwrap();
        let bytes = mapped
            .planes()
            .iter()
            .flat_map(|p| p.rows().flatten().copied())
            .collect();
        (bytes, (f.pts.value, f.pts.timescale))
    }
}

/// On H.264 (B-frames, GOP 12), HEVC 10-bit and ProRes, the frame after a jump (backwards, far
/// ahead, a step back, as `still --frame=44,46,45` and `--frames` give them) equals the frame of
/// sequential reading, byte for byte in both planes. The composition runs at 30 fps over clips of
/// 24, 25 and 30 fps.
#[test]
fn a_jump_gives_the_frame_of_sequential_reading() {
    let dir = fresh_dir("jump");
    for (clip, format, frames) in [
        (h264(&dir), PixelFormat::Nv12VideoRange, 90),
        (hevc10(&dir), PixelFormat::P010VideoRange, 60),
        (prores(&dir), PixelFormat::P010VideoRange, 30),
    ] {
        let mut seq = Reading::new(&clip);
        let sequential: Vec<_> = (0..frames).map(|f| seq.planes(f, 30)).collect();
        assert_eq!(
            seq.try_frame(0, 30).unwrap().buffer.format(),
            format,
            "{}",
            clip.display()
        );
        // Frames of different samples differ (the check below can tell frames apart).
        assert_ne!(sequential[0].1, sequential[12].1);
        assert_ne!(sequential[0].0, sequential[12].0);
        let mut jump = Reading::new(&clip);
        for f in [44, 46, 45, 3, 3, 89, 0, 20, 21, 25, 60, 59, 1, 0, 17, 13] {
            let f = f % frames;
            let got = jump.planes(f, 30);
            let want = &sequential[f as usize];
            let diff = got.0.iter().zip(&want.0).filter(|(a, b)| a != b).count();
            assert!(
                diff == 0,
                "{}: frame {f}: {diff} of {} bytes differ",
                clip.display(),
                got.0.len()
            );
            assert_eq!(got.0, want.0, "{}: frame {f}", clip.display());
        }
        // A fractional frame deep in the clip (its reader starts at floor(t · 1000) ms, never
        // after t) gives the sample of sequential reading.
        let mut seq = Reading::new(&clip);
        for f in 0..=20 {
            seq.planes(f, 30);
        }
        let want = seq.planes_at(20.6, 30).0;
        assert_eq!(
            Reading::new(&clip).planes_at(20.6, 30).0,
            want,
            "{}: frame 20.6",
            clip.display()
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The frame grid on a variable-frame-rate clip: samples at 0, 0.1, …, 0.5, then every 0.25 s
/// (sample `n` has luma `16 + 16·n`), read at 10 fps: each frame shows the last sample with `pts ≤
/// frame / fps`; past the end, the last sample.
#[test]
fn the_frame_grid_on_a_variable_frame_rate_clip() {
    let dir = fresh_dir("vfr");
    let clip = ffmpeg(
        &dir.join("vfr.mp4"),
        &[
            "-f",
            "lavfi",
            "-i",
            "color=black:s=32x32:r=1:d=10,format=yuv420p,geq=lum='16+16*N':cb=128:cr=128",
            "-vf",
            "settb=1/1000,setpts='if(lt(N,5),N*100,500+(N-5)*250)'",
            "-fps_mode",
            "passthrough",
            "-enc_time_base",
            "1/1000",
            "-video_track_timescale",
            "1000",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-bf",
            "0",
            "-g",
            "4",
        ],
    );
    let mut r = Reading::new(&clip);
    let sample = |r: &mut Reading, f: u32| {
        let (bytes, _) = r.planes(f, 10);
        let luma = &bytes[..32 * 32];
        let mean = luma.iter().map(|&b| f64::from(b)).sum::<f64>() / luma.len() as f64;
        ((mean - 16.0) / 16.0).round() as i64
    };
    let got: Vec<i64> = (0..30).map(|f| sample(&mut r, f)).collect();
    // t = f / 10: samples at 0, .1, .2, .3, .4, .5, .75, 1.0, 1.25, …, 1.75 (sample 9 is the last).
    let want: Vec<i64> = (0..30)
        .map(|f| {
            let t = f64::from(f) / 10.0;
            let times: Vec<f64> = (0..10)
                .map(|n| {
                    if n < 5 {
                        f64::from(n) * 0.1
                    } else {
                        0.5 + f64::from(n - 5) * 0.25
                    }
                })
                .collect();
            times.iter().rposition(|&p| p <= t + 1e-9).unwrap() as i64
        })
        .collect();
    assert_eq!(got, want);
    // The same frames after jumps.
    let mut j = Reading::new(&clip);
    for f in [29, 7, 6, 13, 0, 12] {
        assert_eq!(sample(&mut j, f), want[f as usize], "frame {f}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A file `AVAssetReader` is not used for (another container, another codec, no video track, not a
/// media file) is code 2 naming its path; a missing file is code 1 with its full path (as an
/// image's). A source with alpha (ProRes 4444 with alpha, HEVC with alpha) is code 2;
/// ProRes 4444 without alpha is accepted.
#[test]
fn inputs_and_alpha_are_refused_with_their_codes() {
    let dir = fresh_dir("refuse");
    let src = pattern(32, 32, 10, 1);
    let lavfi = ["-f", "lavfi", "-i", src.as_str()];
    let with = |extra: &[&'static str]| -> Vec<&str> {
        lavfi.iter().copied().chain(extra.iter().copied()).collect()
    };
    let cases: Vec<(PathBuf, &str)> = vec![
        (
            ffmpeg(&dir.join("vp9.webm"), &with(&["-c:v", "libvpx-vp9"])),
            "not an .mp4, .mov or .m4v file",
        ),
        (
            ffmpeg(&dir.join("h264.mkv"), &with(&["-c:v", "libx264"])),
            "not an .mp4, .mov or .m4v file",
        ),
        (
            ffmpeg(&dir.join("mpeg4.mp4"), &with(&["-c:v", "mpeg4"])),
            "video codec 'mp4v'",
        ),
        (
            ffmpeg(
                &dir.join("audio.mp4"),
                &["-f", "lavfi", "-i", "sine=d=1", "-c:a", "aac"],
            ),
            "no video track",
        ),
    ];
    for (path, why) in &cases {
        let e = probe_clip(path).unwrap_err();
        assert_eq!(e.exit_code(), 2, "{e}");
        let msg = e.to_string();
        assert!(
            msg.contains(&path.display().to_string()) && msg.contains(why),
            "{msg}"
        );
    }
    let garbage = dir.join("text.mp4");
    std::fs::write(&garbage, "not a movie").unwrap();
    let e = probe_clip(&garbage).unwrap_err();
    assert_eq!(e.exit_code(), 2, "{e}");
    assert!(
        e.to_string().contains(&garbage.display().to_string()),
        "{e}"
    );
    let missing = dir.join("no/such.mp4");
    let e = probe_clip(&missing).unwrap_err();
    assert_eq!(e.exit_code(), 1, "{e}");
    assert!(
        e.to_string().contains(&missing.display().to_string()),
        "{e}"
    );

    let alpha = format!("{src},format=yuva444p10le");
    let prores4444a = ffmpeg(
        &dir.join("prores4444a.mov"),
        &[
            "-f",
            "lavfi",
            "-i",
            &alpha,
            "-c:v",
            "prores_ks",
            "-profile:v",
            "4",
            "-pix_fmt",
            "yuva444p10le",
        ],
    );
    let rgba = format!("{src},format=rgba");
    let hevca = ffmpeg(
        &dir.join("hevca.mov"),
        &[
            "-f",
            "lavfi",
            "-i",
            &rgba,
            "-c:v",
            "hevc_videotoolbox",
            "-alpha_quality",
            "0.75",
            "-pix_fmt",
            "bgra",
            "-tag:v",
            "hvc1",
        ],
    );
    for path in [&prores4444a, &hevca] {
        let e = probe_clip(path).unwrap_err();
        assert_eq!(e.exit_code(), 2, "{}: {e}", path.display());
        let msg = e.to_string();
        assert!(
            msg.contains("not supported yet") && msg.contains(&path.display().to_string()),
            "{msg}"
        );
    }
    let prores4444 = ffmpeg(
        &dir.join("prores4444.mov"),
        &[
            "-f",
            "lavfi",
            "-i",
            &src,
            "-c:v",
            "prores_ks",
            "-profile:v",
            "4",
            "-pix_fmt",
            "yuv444p10le",
        ],
    );
    assert_eq!(
        probe_clip(&prores4444).unwrap(),
        crate::video::ClipInfo {
            width: 32,
            height: 32,
            turn: crate::video::IDENTITY,
        }
    );
    let _ = std::fs::remove_dir_all(&dir);
}

/// A panic in the decoder thread is `Internal` (code 6) with its message, an `NSException` in a
/// wrapped `AVAssetReader` call is `Encoder` (code 4); either reaches the frame's request as its
/// error, never a hang.
#[test]
fn faults_in_the_decoder_thread_reach_the_compositor_with_their_codes() {
    oxtrope_core::install_panic_hook();
    let dir = fresh_dir("faults");
    let clip = h264(&dir);
    ClipProbe::arm_for(
        &clip,
        ClipProbe {
            panic_at: Some(3),
            ..ClipProbe::default()
        },
    );
    let mut r = Reading::new(&clip);
    r.try_frame(0, 24).unwrap();
    let e = r.try_frame(5, 24).unwrap_err();
    assert_eq!(e.exit_code(), 6, "{e}");
    assert!(e.to_string().contains("decoder probe"), "{e}");
    ClipProbe::arm_for(
        &clip,
        ClipProbe {
            nsexception_at: Some(0),
            ..ClipProbe::default()
        },
    );
    let mut r = Reading::new(&clip);
    let e = r.try_frame(0, 24).unwrap_err();
    assert_eq!(e.exit_code(), 4, "{e}");
    assert!(e.to_string().contains("Objective-C exception"), "{e}");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- The kernel's VideoYuv branch ----

/// A `420v` or `x420` IOSurface-backed frame of `w × h` (even) whose 2×2 blocks are filled by
/// `code(x, y) -> (y, cb, cr)` in code values (8- or 10-bit).
fn yuv_frame(
    w: u32,
    h: u32,
    ten_bit: bool,
    code: impl Fn(u32, u32) -> (u16, u16, u16),
) -> FrameBuffer {
    yuv_frame_as(w, h, ten_bit, false, code)
}

/// As [`yuv_frame`], `420f`/`xf20` when `full`.
fn yuv_frame_as(
    w: u32,
    h: u32,
    ten_bit: bool,
    full: bool,
    code: impl Fn(u32, u32) -> (u16, u16, u16),
) -> FrameBuffer {
    let empty: CFRetained<CFDictionary<CFString, CFType>> = CFDictionary::empty();
    // SAFETY: CoreVideo's own key constant.
    let attrs = CFDictionary::<CFString, CFType>::from_slices(
        &[unsafe { kCVPixelBufferIOSurfacePropertiesKey }],
        &[empty.as_ref()],
    );
    let format = match (ten_bit, full) {
        (true, false) => kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange,
        (false, false) => kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        (true, true) => kCVPixelFormatType_420YpCbCr10BiPlanarFullRange,
        (false, true) => kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
    };
    let mut out: *mut CVPixelBuffer = null_mut();
    // SAFETY: valid sizes, a format CoreVideo knows, attributes of the documented types, a valid
    // pointer to a buffer pointer.
    let status = unsafe {
        CVPixelBufferCreate(
            None,
            w as usize,
            h as usize,
            format,
            Some(attrs.as_opaque()),
            NonNull::from(&mut out),
        )
    };
    assert_eq!(status, 0);
    // SAFETY: a `Create` function returns a +1 reference.
    let buf = unsafe { CFRetained::from_raw(NonNull::new(out).unwrap()) };
    // SAFETY: lock/unlock pair around writes inside each plane's `bytesPerRow × height` bytes.
    unsafe {
        assert_eq!(
            CVPixelBufferLockBaseAddress(&buf, CVPixelBufferLockFlags::empty()),
            0
        );
        for plane in 0..2 {
            let base = CVPixelBufferGetBaseAddressOfPlane(&buf, plane).cast::<u8>();
            let stride = CVPixelBufferGetBytesPerRowOfPlane(&buf, plane);
            let rows = CVPixelBufferGetHeightOfPlane(&buf, plane);
            let data = std::slice::from_raw_parts_mut(base, stride * rows);
            let samples = if plane == 0 { w } else { w / 2 };
            for (r, row) in data.chunks_mut(stride).enumerate() {
                for x in 0..samples {
                    let (px, py) = if plane == 0 {
                        (x, r as u32)
                    } else {
                        (2 * x, 2 * r as u32)
                    };
                    let (yc, cb, cr) = code(px, py);
                    let vals: &[u16] = if plane == 0 { &[yc] } else { &[cb, cr] };
                    for (k, &v) in vals.iter().enumerate() {
                        let i = x as usize * vals.len() + k;
                        if ten_bit {
                            row[i * 2..i * 2 + 2].copy_from_slice(&(v << 6).to_le_bytes());
                        } else {
                            row[i] = v as u8;
                        }
                    }
                }
            }
        }
        CVPixelBufferUnlockBaseAddress(&buf, CVPixelBufferLockFlags::empty());
    }
    FrameBuffer::from_pixel_buffer(PixelBuffer::new(buf)).unwrap()
}

/// One `VideoYuv` layer over the whole `w × h` frame sampling clip frame 0 with `flags`.
fn video_layer(flags: u32) -> CompositeLayer {
    CompositeLayer {
        kind: CompositeLayer::VIDEO_YUV,
        shot_idx: 0,
        group: 0,
        tex_idx_0: 0,
        tex_idx_1: 1,
        dst_rect: [0.0, 0.0, 1.0, 1.0],
        src_uv: [0.0, 0.0, 1.0, 1.0],
        color: [1.0; 4],
        box_transform: CompositeLayer::IDENTITY,
        transform: CompositeLayer::IDENTITY,
        mask_tex_idx: CompositeLayer::NO_MASK,
        blend: CompositeLayer::BLEND_NORMAL,
        clip_first: 0,
        clip_count: 0,
        flags,
        box_w: CompositeLayer::W_AFFINE,
    }
}

/// The straight RGBA8 pixels of `layer` over `video` composited into a `w × h` `Bgra8` frame.
fn draw(
    c: &Compositor,
    w: u32,
    h: u32,
    layer: CompositeLayer,
    video: &FrameBuffer,
) -> Vec<[u8; 4]> {
    let input = CompositeInput {
        shots: &[PanelTransform::IDENTITY],
        groups: &[],
        filters: &[],
        layers: std::slice::from_ref(&layer),
        clips: &[],
        textures: &[],
        stages: &[],
        videos: &[video],
    };
    let mut bgra = vec![0u8; (w * h * 4) as usize];
    c.composite_into(
        &input,
        OutputTarget::Bgra8 {
            premultiplied: false,
        },
        w,
        h,
        &mut bgra,
    )
    .unwrap();
    bgra.chunks(4).map(|p| [p[2], p[1], p[0], p[3]]).collect()
}

const KR709: f64 = 0.2126;
const KB709: f64 = 0.0722;
const KR601: f64 = 0.299;
const KB601: f64 = 0.114;

/// `(E'Y, E'Cb, E'Cr)` of gamma-encoded `rgb`.
fn ycbcr(rgb: [f64; 3], kr: f64, kb: f64) -> [f64; 3] {
    let y = kr * rgb[0] + (1.0 - kr - kb) * rgb[1] + kb * rgb[2];
    [
        y,
        (rgb[2] - y) / (2.0 * (1.0 - kb)),
        (rgb[0] - y) / (2.0 * (1.0 - kr)),
    ]
}

/// sRGB test colors: every combination of 0, 0.2, 0.4, 0.6, 0.8, 1 per channel.
fn test_colors() -> Vec<[f64; 3]> {
    let levels = [0.0, 0.2, 0.4, 0.6, 0.8, 1.0];
    let mut out = Vec::new();
    for r in levels {
        for g in levels {
            for b in levels {
                out.push([r, g, b]);
            }
        }
    }
    out
}

fn rgb_of(p: [u8; 4]) -> [f64; 3] {
    [p[0], p[1], p[2]].map(|c| f64::from(c) / 255.0)
}

/// The colour round trip of a `Video` frame through each video output (`420v` and `x420`): white
/// `(1,1,1)` written has `UV == (128,128)` (`x420`: `(512,512)`, Y 940, each 10-bit code in the
/// high bits of its 16-bit sample) and decodes to `(255,255,255)` exactly; every test color
/// round-trips `sRGB → NV12/P010 → decode` (the compositor's own write, then a `VideoYuv` layer
/// over that buffer) within ΔE2000 < 1.5.
#[test]
fn a_video_frame_round_trips_srgb_through_nv12_and_p010_within_delta_e_1_5() {
    let c = compositor();
    let (w, h) = (2, 2);
    for (target, flags) in [
        (OutputTarget::Nv12Bt709VideoRange, 0),
        (
            OutputTarget::P010Bt709VideoRange,
            CompositeLayer::FLAG_TEN_BIT,
        ),
    ] {
        let pool = OutputPool::new(w, h, target, &PipelineConfig::VIDEO).unwrap();
        let mut worst: f64 = 0.0;
        for rgb in test_colors() {
            let out = pool.get().unwrap();
            let f = Frame::new(
                w,
                h,
                vec![solid(
                    [0.0, 0.0, 2.0, 2.0],
                    w,
                    h,
                    [rgb[0], rgb[1], rgb[2], 1.0],
                )],
            );
            let input = CompositeInput {
                shots: &f.shots,
                groups: &f.groups,
                filters: &[],
                layers: &f.layers,
                clips: &f.clips,
                textures: &f.textures,
                stages: &[],
                videos: &[],
            };
            c.composite_to(&input, target, &out, super::TEST_GPU_WAIT)
                .unwrap();
            if rgb == [1.0; 3] {
                let mapped = out.map_read().unwrap();
                let (y, uv) = (&mapped.planes()[0].data, &mapped.planes()[1].data);
                if flags == 0 {
                    assert_eq!(&uv[..2], &[128, 128]);
                    assert_eq!(y[0], 235);
                } else {
                    let u16_at = |d: &[u8], i: usize| u16::from_le_bytes([d[2 * i], d[2 * i + 1]]);
                    assert_eq!([u16_at(uv, 0), u16_at(uv, 1)], [512 << 6, 512 << 6]);
                    assert_eq!(u16_at(y, 0), 940 << 6);
                }
            }
            let px = draw(&c, w, h, video_layer(flags), &out);
            if rgb == [1.0; 3] {
                assert_eq!(px[0], [255, 255, 255, 255], "{target:?}");
            }
            for p in &px {
                assert_eq!(p[3], 255, "a Video layer is opaque");
                let de = delta_e2000(rgb, rgb_of(*p));
                worst = worst.max(de);
                assert!(de < 1.5, "{target:?}: {rgb:?} → {p:?}: ΔE2000 {de}");
            }
        }
        // The 8-bit round trip is lossy, so the check sees an error; 10 bits carry these 8-bit
        // test colors back exactly.
        if flags == 0 {
            assert!(worst > 0.0, "the round trip is lossy: the check sees it");
        }
    }
}

/// The same round trip through a 10-bit (`x420`) frame, BT.709 video range, and through BT.601 and
/// full-range codes (`FLAG_BT601`, `FLAG_FULL_RANGE`) in an 8-bit frame: each color written with
/// that matrix and range in f64 decodes within ΔE2000 < 1.5; white is exactly `(255,255,255)`.
#[test]
fn ten_bit_bt601_and_full_range_frames_decode_within_delta_e_1_5() {
    let c = compositor();
    let (w, h) = (2, 2);
    type Encode = fn([f64; 3]) -> (u16, u16, u16);
    let cases: [(&str, bool, u32, Encode); 3] = [
        ("x420 BT.709", true, CompositeLayer::FLAG_TEN_BIT, |rgb| {
            let [y, cb, cr] = ycbcr(rgb, KR709, KB709);
            let q = |v: f64| v.round() as u16;
            (
                q(64.0 + 876.0 * y),
                q(512.0 + 896.0 * cb),
                q(512.0 + 896.0 * cr),
            )
        }),
        ("420v BT.601", false, CompositeLayer::FLAG_BT601, |rgb| {
            let [y, cb, cr] = ycbcr(rgb, KR601, KB601);
            let q = |v: f64| v.round() as u16;
            (
                q(16.0 + 219.0 * y),
                q(128.0 + 224.0 * cb),
                q(128.0 + 224.0 * cr),
            )
        }),
        (
            "BT.709 full range",
            false,
            CompositeLayer::FLAG_FULL_RANGE,
            |rgb| {
                let [y, cb, cr] = ycbcr(rgb, KR709, KB709);
                let q = |v: f64| v.round().clamp(0.0, 255.0) as u16;
                (q(255.0 * y), q(128.0 + 255.0 * cb), q(128.0 + 255.0 * cr))
            },
        ),
    ];
    for (name, ten_bit, flags, encode) in cases {
        let mut worst: f64 = 0.0;
        for rgb in test_colors() {
            let codes = encode(rgb);
            let full = flags & CompositeLayer::FLAG_FULL_RANGE != 0;
            let frame = yuv_frame_as(w, h, ten_bit, full, |_, _| codes);
            let px = draw(&c, w, h, video_layer(flags), &frame);
            if rgb == [1.0; 3] {
                assert_eq!(px[0], [255, 255, 255, 255], "{name}");
            }
            let de = delta_e2000(rgb, rgb_of(px[0]));
            worst = worst.max(de);
            assert!(
                de < 1.5,
                "{name}: {rgb:?} {codes:?} → {:?}: ΔE2000 {de}",
                px[0]
            );
        }
        assert!(worst < 1.5, "{name}");
    }
}

/// Drawn 1:1, luma column `2i` shows chroma sample `i` exactly and column `2i + 1` the mean of `i`
/// and `i + 1`; with `FLAG_CHROMA_CENTER` columns `2i`, `2i + 1` sit a quarter sample either side
/// of sample `i`.
#[test]
fn chroma_is_sampled_at_the_clip_chroma_location() {
    let c = compositor();
    let (w, h) = (8, 2);
    // Mid-grey luma; Cr 128 + 40 in chroma columns 0–1 (no channel clips), 128 in columns 2–3.
    let frame = yuv_frame(w, h, false, |x, _| {
        (126, 128, if x < 4 { 168 } else { 128 })
    });
    let red = |p: [u8; 4]| i32::from(p[0]) - i32::from(p[1]);
    let left: Vec<i32> = draw(&c, w, h, video_layer(0), &frame)[..8]
        .iter()
        .map(|p| red(*p))
        .collect();
    let center: Vec<i32> = draw(
        &c,
        w,
        h,
        video_layer(CompositeLayer::FLAG_CHROMA_CENTER),
        &frame,
    )[..8]
        .iter()
        .map(|p| red(*p))
        .collect();
    // Left: columns 0–2 full, 3 half way, 4–7 none.
    let full = left[0];
    assert!(full > 60, "{left:?}");
    assert_eq!(&left[..3], &[full; 3], "{left:?}");
    assert!((left[3] - full / 2).abs() <= 2, "{left:?}");
    assert_eq!(&left[4..], &[0; 4], "{left:?}");
    // Center: columns 0–2 full, 3 three quarters, 4 one quarter, 5–7 none.
    assert_eq!(&center[..3], &[full; 3], "{center:?}");
    assert!((center[3] - full * 3 / 4).abs() <= 2, "{center:?}");
    assert!((center[4] - full / 4).abs() <= 2, "{center:?}");
    assert_eq!(&center[5..], &[0; 3], "{center:?}");
}

/// The lowering's `fit` through the kernel: a 2:1 clip in an 8×8 box with `contain` draws rows 2–5
/// only (the rest transparent), with `cover` the clip's middle half; `opacity` scales the layer.
#[test]
fn fit_and_opacity_reach_the_kernel() {
    let c = compositor();
    // Columns 0–1 white, 2–3 black (4×2 clip).
    let frame = yuv_frame(4, 2, false, |x, _| (if x < 2 { 235 } else { 16 }, 128, 128));
    let layer = |fit| {
        let (bt, uv) = fit_video(fit, (4.0, 2.0), (8.0, 8.0), [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
        CompositeLayer {
            box_transform: bt.map(|v| v as f32),
            src_uv: uv.map(|v| v as f32),
            ..video_layer(0)
        }
    };
    let px = draw(&c, 8, 8, layer(VideoFit::Contain), &frame);
    for y in 0..8 {
        let a = px[y * 8 + 1][3];
        assert_eq!(a, if (2..6).contains(&y) { 255 } else { 0 }, "row {y}");
    }
    assert_eq!(px[3 * 8 + 1][..3], [255, 255, 255]);
    assert_eq!(px[3 * 8 + 6][..3], [0, 0, 0]);
    // Cover: source columns 1–3 of 4 across 8 px: px 0 is the white column 1, px 7 black.
    let px = draw(&c, 8, 8, layer(VideoFit::Cover), &frame);
    assert!(px.iter().all(|p| p[3] == 255));
    assert_eq!(px[0][..3], [255, 255, 255]);
    assert_eq!(px[7][..3], [0, 0, 0]);
    let half = CompositeLayer {
        color: [0.5; 4],
        ..video_layer(0)
    };
    let px = draw(&c, 4, 2, half, &frame);
    assert_eq!(px[0], [255, 255, 255, 128]);
}

/// Each of the 16 modes on a translucent `VideoYuv` layer over a backdrop follows the spec's
/// formulas (`blend_tests::blend_ref`), the source being the same layer drawn alone.
#[test]
fn every_blend_mode_on_a_video_layer_follows_the_spec() {
    use super::blend_tests::blend_ref;
    use oxtrope_core::Blend;
    let c = compositor();
    let frame = yuv_frame(2, 2, false, |_, _| (150, 100, 170));
    let n = Blend::ALL.len() as u32;
    let premul = OutputTarget::Bgra8 {
        premultiplied: true,
    };
    let composite = |layers: &[CompositeLayer], w: u32| -> Vec<[u8; 4]> {
        let input = CompositeInput {
            shots: &[PanelTransform::IDENTITY],
            groups: &[],
            filters: &[],
            layers,
            clips: &[],
            textures: &[],
            stages: &[],
            videos: &[&frame],
        };
        let mut bgra = vec![0u8; (w * 4) as usize];
        c.composite_into(&input, premul, w, 1, &mut bgra).unwrap();
        bgra.chunks(4).map(|p| [p[2], p[1], p[0], p[3]]).collect()
    };
    let video = |x: f32, blend: Blend| CompositeLayer {
        dst_rect: [x, 0.0, x + 1.0 / n as f32, 1.0],
        color: [0.7; 4],
        blend: blend.code(),
        ..video_layer(0)
    };
    let src = composite(&[video(0.0, Blend::Normal)], n)[0].map(|v| f64::from(v) / 255.0);
    let backdrop = [0.6, 0.2, 0.1, 0.9].map(|v: f64| f64::from(v as f32));
    let mut layers = vec![solid([0.0, 0.0, n as f32, 1.0], n, 1, backdrop)];
    for (k, mode) in Blend::ALL.into_iter().enumerate() {
        layers.push(video(k as f32 / n as f32, mode));
    }
    let px = composite(&layers, n);
    for (k, mode) in Blend::ALL.into_iter().enumerate() {
        let want =
            blend_ref(mode, src, backdrop).map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
        assert!(
            px[k].iter().zip(&want).all(|(g, w)| g.abs_diff(*w) <= 2),
            "{mode:?}: got {:?}, want {want:?}",
            px[k]
        );
    }
}

/// A `VideoYuv` layer is checked as the lowering builds it: planes `2k`, `2k+1` of a clip frame of
/// the input, no sprite fields, `FLAG_TEN_BIT` as its frame (else code 6).
#[test]
fn malformed_video_layers_are_engine_errors() {
    let c = compositor();
    let frame = yuv_frame(2, 2, false, |_, _| (16, 128, 128));
    for bad in [
        CompositeLayer {
            tex_idx_0: 2,
            tex_idx_1: 3,
            ..video_layer(0)
        },
        CompositeLayer {
            tex_idx_1: 0,
            ..video_layer(0)
        },
        CompositeLayer {
            mask_tex_idx: 0,
            ..video_layer(0)
        },
        video_layer(CompositeLayer::FLAG_TEN_BIT),
        video_layer(CompositeLayer::FLAG_NEAREST),
    ] {
        let input = CompositeInput {
            shots: &[PanelTransform::IDENTITY],
            groups: &[],
            filters: &[],
            layers: std::slice::from_ref(&bad),
            clips: &[],
            textures: &[],
            stages: &[],
            videos: &[&frame],
        };
        let mut out = vec![0u8; 16];
        let e = c
            .composite_into(
                &input,
                OutputTarget::Bgra8 {
                    premultiplied: true,
                },
                2,
                2,
                &mut out,
            )
            .unwrap_err();
        assert_eq!(e.exit_code(), 6, "{bad:?}: {e}");
    }
}

/// A real clip through the decoder and the kernel: a solid 8-bit H.264 frame of sRGB
/// `(0.2, 0.4, 0.6)` (`ffmpeg`'s BT.709 conversion, tagged) is read as BT.709 video range with
/// `Left` chroma, and the kernel draws its codes as the BT.709 formula gives them (within 1/255).
#[test]
fn a_decoded_clip_frame_draws_its_color() {
    let dir = fresh_dir("color");
    let clip = ffmpeg(
        &dir.join("solid.mp4"),
        &[
            "-f",
            "lavfi",
            "-i",
            "color=c=0x336699:s=32x32:r=10:d=1",
            "-vf",
            "scale=out_color_matrix=bt709:out_range=tv",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-colorspace",
            "bt709",
            "-crf",
            "1",
        ],
    );
    let mut r = Reading::new(&clip);
    let f = r.try_frame(3, 10).unwrap();
    assert_eq!(
        f.color,
        crate::video::YuvColor::default(),
        "BT.709, video range, Left"
    );
    // The frame's own codes at (16, 16), decoded with BT.709 video range in f64.
    let (y, cb, cr) = {
        let mapped = f.buffer.map_read().unwrap();
        let [yp, cp] = mapped.planes() else {
            panic!("two planes")
        };
        let ci = 8 * cp.stride + 8 * 2;
        (
            f64::from(yp.data[16 * yp.stride + 16]),
            f64::from(cp.data[ci]),
            f64::from(cp.data[ci + 1]),
        )
    };
    let (ey, ecb, ecr) = (
        (y - 16.0) / 219.0,
        (cb - 128.0) / 224.0,
        (cr - 128.0) / 224.0,
    );
    let r = ey + 2.0 * (1.0 - KR709) * ecr;
    let b = ey + 2.0 * (1.0 - KB709) * ecb;
    let g = (ey - KR709 * r - KB709 * b) / (1.0 - KR709 - KB709);
    let want = [r, g, b].map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
    let c = compositor();
    let px = draw(&c, 32, 32, video_layer(f.flags()), &f.buffer);
    let got = px[16 * 32 + 16];
    for k in 0..3 {
        assert!(got[k].abs_diff(want[k]) <= 1, "{got:?} vs {want:?}");
        // And near the color the clip was made of (FFmpeg's own RGB → YCbCr rounding).
        assert!(got[k].abs_diff([0x33, 0x66, 0x99][k]) <= 4, "{got:?}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// A luma plane of `w × h` as `ffmpeg` decodes `clip` (its own reading of the track's display
/// matrix applied: autorotate), as `gray` bytes.
fn ffmpeg_luma(clip: &Path) -> Vec<u8> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-nostdin", "-i"])
        .arg(clip)
        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"])
        .output()
        .expect("ffmpeg on PATH");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

/// A track turned by a quarter turn or mirrored by its `preferredTransform` (as phones record) is
/// drawn turned: its display size has the sides swapped for 90° and 270°, and the kernel draws each
/// pixel where `ffmpeg`'s own autorotate puts it (a 32×16 clip, white in its top-left quadrant
/// only, so every turn and mirror differs).
#[test]
fn a_turned_track_is_drawn_turned() {
    let dir = fresh_dir("turn");
    let base = ffmpeg(
        &dir.join("base.mp4"),
        &[
            "-f",
            "lavfi",
            "-i",
            "color=black:s=32x16:r=10:d=1,format=yuv420p,geq=lum='if(lt(X,16)*lt(Y,8),235,16)':cb=128:cr=128",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
        ],
    );
    let c = compositor();
    let cases: [(&str, &[&str], (u32, u32)); 5] = [
        ("r90.mp4", &["-display_rotation", "90"], (16, 32)),
        ("r180.mp4", &["-display_rotation", "180"], (32, 16)),
        ("r270.mp4", &["-display_rotation", "-90"], (16, 32)),
        ("hflip.mp4", &["-display_hflip"], (32, 16)),
        ("vflip.mp4", &["-display_vflip"], (32, 16)),
    ];
    let mut seen = Vec::new();
    for (name, flags, size) in cases {
        let out = dir.join(name);
        let status = Command::new("ffmpeg")
            .args(["-y", "-v", "error", "-nostdin"])
            .args(flags)
            .arg("-i")
            .arg(&base)
            .args(["-c", "copy"])
            .arg(&out)
            .status()
            .expect("ffmpeg on PATH");
        assert!(status.success());
        let info = probe_clip(&out).unwrap();
        assert_eq!((info.width, info.height), size, "{name}");
        let mut r = Reading::new(&out);
        let f = r.try_frame(0, 10).unwrap();
        let (bt, uv) =
            crate::video::apply_turn(info.turn, crate::video::IDENTITY, [0.0, 0.0, 1.0, 1.0]);
        let layer = CompositeLayer {
            box_transform: bt.map(|v| v as f32),
            src_uv: uv.map(|v| v as f32),
            ..video_layer(f.flags())
        };
        let (w, h) = size;
        let px = draw(&c, w, h, layer, &f.buffer);
        let want = ffmpeg_luma(&out);
        assert_eq!(want.len(), (w * h) as usize, "{name}");
        let ours: Vec<bool> = px.iter().map(|p| p[0] > 128).collect();
        let theirs: Vec<bool> = want.iter().map(|&l| l > 128).collect();
        // The quadrant edges are filtered (and the chroma there): compare away from them.
        for y in 0..h {
            for x in 0..w {
                let near = |v: u32, edge: u32| v + 1 >= edge && v <= edge;
                if near(x, w / 2) || near(y, h / 2) {
                    continue;
                }
                let i = (y * w + x) as usize;
                assert_eq!(ours[i], theirs[i], "{name}: pixel ({x}, {y})");
            }
        }
        seen.push(ours);
    }
    // The turns and mirrors of this pattern differ (the check above can tell them apart).
    assert_ne!(seen[1], seen[3]);
    assert_ne!(seen[1], seen[4]);
    assert_ne!(seen[3], seen[4]);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A full-range source is read as `420f` (no conversion by VideoToolbox) and drawn through the
/// kernel's full-range path: a solid H.264 clip with `video_full_range_flag` decodes to the BT.709
/// full-range formula of its own codes within 1/255.
#[test]
fn a_full_range_clip_is_read_and_drawn_as_full_range() {
    let dir = fresh_dir("full");
    let clip = ffmpeg(
        &dir.join("full.mp4"),
        &[
            "-f",
            "lavfi",
            "-i",
            "color=c=0x336699:s=32x32:r=10:d=1",
            "-vf",
            "scale=out_color_matrix=bt709:out_range=pc",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuvj420p",
            "-color_range",
            "pc",
            "-colorspace",
            "bt709",
            "-crf",
            "1",
        ],
    );
    let mut r = Reading::new(&clip);
    let f = r.try_frame(3, 10).unwrap();
    assert_eq!(f.buffer.format(), PixelFormat::Nv12FullRange);
    assert_ne!(f.flags() & CompositeLayer::FLAG_FULL_RANGE, 0);
    let (y, cb, cr) = {
        let mapped = f.buffer.map_read().unwrap();
        let [yp, cp] = mapped.planes() else {
            panic!("two planes")
        };
        let ci = 8 * cp.stride + 8 * 2;
        (
            f64::from(yp.data[16 * yp.stride + 16]),
            f64::from(cp.data[ci]),
            f64::from(cp.data[ci + 1]),
        )
    };
    let (ey, ecb, ecr) = (y / 255.0, (cb - 128.0) / 255.0, (cr - 128.0) / 255.0);
    let r = ey + 2.0 * (1.0 - KR709) * ecr;
    let b = ey + 2.0 * (1.0 - KB709) * ecb;
    let g = (ey - KR709 * r - KB709 * b) / (1.0 - KR709 - KB709);
    let want = [r, g, b].map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8);
    let c = compositor();
    let got = draw(&c, 32, 32, video_layer(f.flags()), &f.buffer)[16 * 32 + 16];
    for k in 0..3 {
        assert!(got[k].abs_diff(want[k]) <= 1, "{got:?} vs {want:?}");
        assert!(got[k].abs_diff([0x33, 0x66, 0x99][k]) <= 4, "{got:?}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The reader's start is never after `t` (`floor(frame · 1000) / (fps · 1000)` for a fractional
/// frame, exact for a whole one).
#[test]
fn the_reader_start_is_never_after_t() {
    for (frame, fps) in [
        (44.6, 30),
        (0.1, 24),
        (1_234.567_89, 60),
        (7.0, 25),
        (0.000_9, 30),
    ] {
        let Pts { value, timescale } = FrameTime { frame, fps }.start_pts();
        assert!(
            value as f64 * f64::from(fps) <= frame * f64::from(timescale),
            "{frame} at {fps}: {value}/{timescale}"
        );
        assert!((value as f64 / f64::from(timescale) - frame / f64::from(fps)).abs() < 1e-3);
    }
    assert_eq!(
        FrameTime {
            frame: 7.0,
            fps: 25
        }
        .start_pts(),
        Pts {
            value: 7,
            timescale: 25
        }
    );
}
