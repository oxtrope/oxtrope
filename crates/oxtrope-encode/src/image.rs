//! `ImageSink`: PNG files, a single one or one per frame through the `{frame}` pattern, each
//! written atomically. Platform-neutral code.

use std::io::Write;
use std::time::Instant;

use oxtrope_core::{
    EncodeConfig, EncodeJob, EncodeStats, ErrorContext, FrameBuffer, FrameSink, OutputTarget,
    PipelineError, PixelFormat, SinkMode,
};

use crate::output_target;
use crate::pattern::OutputPattern;
use oxtrope_core::temp::{io_error, remove_abandoned, remove_dir_if_empty, write_atomic};

/// The PNG sink. The compositor writes straight `Bgra8` for it (`output_target`); with
/// `transparent` the PNG is straight RGBA. Without it the PNG is RGB, flattened here: each pixel is
/// composited over opaque black, `rgb·a/255` (rounded). An output without alpha starts its
/// accumulator at `(0,0,0,1)`, while the compositor's `Bgra8` accumulator starts at `(0,0,0,0)`;
/// for premultiplied source-over the two are the same, since `src + (0,0,0,1)·(1 − src.a)` has the
/// color `src.rgb` (premultiplied) and alpha 1, which is what flattening the finished frame over
/// black gives.
#[derive(Debug)]
pub struct ImageSink {
    config: EncodeConfig,
    pattern: OutputPattern,
    transparent: bool,
    frames: u32,
    bytes: u64,
    encode_ms: Vec<f64>,
}

impl ImageSink {
    /// Parses the output path (`OX_USAGE` if it is not a valid PNG path or pattern), creates its
    /// directory and removes the abandoned temporary files there.
    pub fn new(config: EncodeConfig) -> Result<Self, PipelineError> {
        let SinkMode::Image { transparent } = config.mode else {
            return Err(PipelineError::internal(format!(
                "an image sink for {:?}",
                config.mode
            )));
        };
        if config.width == 0 || config.height == 0 {
            return Err(PipelineError::usage(format!(
                "image output {}x{}",
                config.width, config.height
            )));
        }
        let pattern = OutputPattern::parse(&config.output_path)?;
        let dir = pattern.dir();
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir).map_err(|e| io_error(dir, e))?;
        }
        remove_abandoned(dir)?;
        Ok(Self {
            config,
            pattern,
            transparent,
            frames: 0,
            bytes: 0,
            encode_ms: Vec::new(),
        })
    }

    /// The PNG bytes of one frame. Takes the buffer by value, so it goes back to the pool before
    /// the file system work.
    fn encode(&self, frame_idx: u32, buffer: FrameBuffer) -> Result<Vec<u8>, PipelineError> {
        let ctx = ErrorContext {
            frame: Some(frame_idx),
            ..ErrorContext::default()
        };
        let (width, height) = (self.config.width, self.config.height);
        if buffer.format() != PixelFormat::Bgra8Unorm
            || buffer.width() != width
            || buffer.height() != height
        {
            return Err(PipelineError::Internal {
                ctx,
                msg: format!(
                    "frame {}x{} {:?} for a {width}x{height} Bgra8 PNG output",
                    buffer.width(),
                    buffer.height(),
                    buffer.format()
                ),
                backtrace: None,
            });
        }
        let mapped = buffer.map_read()?;
        let [plane] = mapped.planes() else {
            return Err(PipelineError::Internal {
                ctx,
                msg: format!("{} planes of a Bgra8 frame", mapped.planes().len()),
                backtrace: None,
            });
        };
        bgra_png(width, height, self.transparent, plane.rows(), ctx)
    }
}

/// The PNG of a frame the compositor wrote as straight `Bgra8` (`width × height`, `rows` without
/// the stride padding), as [`ImageSink`] writes it: straight RGBA with `transparent`, else RGB
/// flattened over opaque black. Also the output image of a `--record` frame.
pub fn bgra_png<'a>(
    width: u32,
    height: u32,
    transparent: bool,
    rows: impl Iterator<Item = &'a [u8]>,
    ctx: ErrorContext,
) -> Result<Vec<u8>, PipelineError> {
    let channels = if transparent { 4 } else { 3 };
    let mut pixels = Vec::with_capacity(width as usize * height as usize * channels);
    // Row by row, without the `stride` padding: BGRA → RGBA, or RGB flattened over opaque black
    // without `--transparent`.
    for row in rows {
        for bgra in row.as_chunks::<4>().0 {
            let [b, g, r, a] = *bgra;
            if transparent {
                pixels.extend_from_slice(&[r, g, b, a]);
            } else {
                let over_black = |c: u8| ((u32::from(c) * u32::from(a) + 127) / 255) as u8;
                pixels.extend_from_slice(&[over_black(r), over_black(g), over_black(b)]);
            }
        }
    }
    if pixels.len() != width as usize * height as usize * channels {
        return Err(PipelineError::Internal {
            ctx,
            msg: format!(
                "{} bytes of pixels for a {width}x{height} PNG",
                pixels.len()
            ),
            backtrace: None,
        });
    }
    let color = if transparent {
        png::ColorType::Rgba
    } else {
        png::ColorType::Rgb
    };
    png_bytes(width, height, color, &pixels, ctx)
}

/// An 8-bit PNG of `width × height` pixels of `color` (`Rgb` or `Rgba` rows, no padding).
fn png_bytes(
    width: u32,
    height: u32,
    color: png::ColorType,
    pixels: &[u8],
    ctx: ErrorContext,
) -> Result<Vec<u8>, PipelineError> {
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, width, height);
    encoder.set_color(color);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let encoder_error = |e: png::EncodingError| PipelineError::Encoder {
        ctx,
        msg: "PNG".to_owned(),
        source: Some(Box::new(e)),
    };
    let mut writer = encoder.write_header().map_err(encoder_error)?;
    writer.write_image_data(pixels).map_err(encoder_error)?;
    writer.finish().map_err(encoder_error)?;
    Ok(png)
}

/// The PNG of straight RGBA8 rows (`width × height`, no padding): the debug images of
/// `--dump-layers`. A buffer of another length is code 6.
pub fn rgba_png(
    width: u32,
    height: u32,
    rgba: &[u8],
    ctx: ErrorContext,
) -> Result<Vec<u8>, PipelineError> {
    if rgba.len() != width as usize * height as usize * 4 {
        return Err(PipelineError::Internal {
            ctx,
            msg: format!("{} bytes of RGBA8 for {width}x{height}", rgba.len()),
            backtrace: None,
        });
    }
    png_bytes(width, height, png::ColorType::Rgba, rgba, ctx)
}

impl FrameSink for ImageSink {
    fn output(&self) -> OutputTarget {
        output_target(&self.config)
    }

    fn submit_frame(&mut self, job: EncodeJob) -> Result<(), PipelineError> {
        if self.pattern.is_single() && self.frames > 0 {
            // A backstop: the CLI and the session refuse more than one frame for such a path before
            // rendering, so reaching this is an engine error.
            return Err(PipelineError::internal(format!(
                "output path {} has no {{frame}}: one frame only",
                self.config.output_path.display()
            )));
        }
        let start = Instant::now();
        let EncodeJob { frame_idx, buffer } = job;
        let png = self.encode(frame_idx, buffer)?;
        let target = self.pattern.path_for(frame_idx);
        let bytes = write_atomic(&target, |file| {
            file.write_all(&png).map_err(|e| io_error(&target, e))
        })?;
        self.frames += 1;
        self.bytes += bytes;
        self.encode_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        Ok(())
    }

    fn finish(self: Box<Self>) -> Result<EncodeStats, PipelineError> {
        remove_dir_if_empty(self.pattern.dir());
        Ok(EncodeStats {
            frames: self.frames,
            bytes: self.bytes,
            encode_ms_p50: median(self.encode_ms),
        })
    }

    fn abort(self: Box<Self>) {
        // Every frame is renamed or removed inside `submit_frame`; nothing is pending here.
        remove_dir_if_empty(self.pattern.dir());
    }
}

/// The median; `0` for no values. Two middle values: their mean.
pub(crate) fn median(mut values: Vec<f64>) -> f64 {
    values.sort_unstable_by(f64::total_cmp);
    let n = values.len();
    match n {
        0 => 0.0,
        _ if n % 2 == 1 => values[n / 2],
        _ => (values[n / 2 - 1] + values[n / 2]) / 2.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxtrope_core::temp::TMP_DIR;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};

    /// A fresh empty directory under the system temporary directory.
    fn fresh_dir(name: &str) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ox-encode-{name}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tmp_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = match fs::read_dir(dir.join(TMP_DIR)) {
            Ok(entries) => entries
                .map(|e| e.unwrap().file_name().into_string().unwrap())
                .collect(),
            Err(_) => vec![],
        };
        names.sort();
        names
    }

    fn config(output_path: &Path, width: u32, height: u32, transparent: bool) -> EncodeConfig {
        EncodeConfig {
            output_path: output_path.to_path_buf(),
            width,
            height,
            fps: 30,
            mode: SinkMode::Image { transparent },
        }
    }

    fn sink(output_path: &Path, width: u32, height: u32, transparent: bool) -> Box<ImageSink> {
        Box::new(ImageSink::new(config(output_path, width, height, transparent)).unwrap())
    }

    /// A `width × height` BGRA frame whose rows are `pad` bytes longer than the pixels, the padding
    /// filled with `0xEE`; returns the frame and its pixels as straight RGBA without padding.
    fn frame(
        width: u32,
        height: u32,
        pad: usize,
        alpha: impl Fn(u32, u32) -> u8,
    ) -> (FrameBuffer, Vec<u8>) {
        let stride = width as usize * 4 + pad;
        let mut data = vec![0xEE; stride * height as usize];
        let mut rgba = Vec::new();
        for y in 0..height {
            for x in 0..width {
                let (r, g, b, a) = (
                    (x * 37 + y) as u8,
                    (y * 53 + 7) as u8,
                    (x ^ y) as u8,
                    alpha(x, y),
                );
                let i = y as usize * stride + x as usize * 4;
                data[i..i + 4].copy_from_slice(&[b, g, r, a]);
                rgba.extend_from_slice(&[r, g, b, a]);
            }
        }
        let buffer =
            FrameBuffer::from_vec(width, height, PixelFormat::Bgra8Unorm, stride, data).unwrap();
        (buffer, rgba)
    }

    /// Decodes a PNG: (color type, width, height, pixels).
    fn decode(path: &Path) -> (png::ColorType, u32, u32, Vec<u8>) {
        let decoder = png::Decoder::new(std::io::BufReader::new(fs::File::open(path).unwrap()));
        let mut reader = decoder.read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut pixels).unwrap();
        assert_eq!(info.bit_depth, png::BitDepth::Eight);
        pixels.truncate(info.buffer_size());
        (info.color_type, info.width, info.height, pixels)
    }

    fn submit(
        sink: &mut ImageSink,
        frame_idx: u32,
        buffer: FrameBuffer,
    ) -> Result<(), PipelineError> {
        sink.submit_frame(EncodeJob { frame_idx, buffer })
    }

    #[test]
    fn the_compositor_writes_straight_bgra8_for_png() {
        let dir = fresh_dir("target");
        for transparent in [false, true] {
            let s = sink(&dir.join("a.png"), 4, 4, transparent);
            assert_eq!(
                s.output(),
                OutputTarget::Bgra8 {
                    premultiplied: false
                }
            );
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    // `--transparent` → straight RGBA, decoded back equal to the input; the `stride` padding is not
    // written.
    #[test]
    fn a_transparent_png_decodes_to_the_straight_rgba_input() {
        let dir = fresh_dir("rgba");
        let out = dir.join("still.png");
        let mut s = sink(&out, 13, 5, true);
        let (buffer, rgba) = frame(13, 5, 12, |x, y| (x * 19 + y * 3) as u8);
        submit(&mut s, 0, buffer).unwrap();
        let stats = s.finish().unwrap();
        assert_eq!(decode(&out), (png::ColorType::Rgba, 13, 5, rgba));
        assert_eq!(stats.frames, 1);
        assert_eq!(stats.bytes, fs::metadata(&out).unwrap().len());
        assert!(stats.encode_ms_p50 > 0.0);
        assert!(!dir.join(TMP_DIR).exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    // Without `--transparent` the frame is opaque: the PNG is RGB.
    #[test]
    fn an_opaque_png_is_rgb_without_the_padding() {
        let dir = fresh_dir("rgb");
        let out = dir.join("still.png");
        let mut s = sink(&out, 7, 3, false);
        let (buffer, rgba) = frame(7, 3, 4, |_, _| 255);
        submit(&mut s, 0, buffer).unwrap();
        s.finish().unwrap();
        let rgb: Vec<u8> = rgba
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|p| [p[0], p[1], p[2]])
            .collect();
        assert_eq!(decode(&out), (png::ColorType::Rgb, 7, 3, rgb));
        fs::remove_dir_all(&dir).unwrap();
    }

    // Without `--transparent` the frame is flattened over opaque black: an empty background is
    // black and an antialiased edge is its color times its coverage.
    #[test]
    fn an_opaque_png_flattens_alpha_over_black() {
        let dir = fresh_dir("flatten");
        let out = dir.join("still.png");
        let mut s = sink(&out, 5, 1, false);
        // Straight BGRA: empty background (its color is ignored), a half-covered edge, a barely
        // covered pixel, an opaque pixel and a 3/4-covered white.
        let bgra = [
            [200, 100, 50, 0],
            [10, 128, 255, 128],
            [255, 255, 255, 1],
            [30, 20, 10, 255],
            [255, 255, 255, 191],
        ];
        let buffer =
            FrameBuffer::from_vec(5, 1, PixelFormat::Bgra8Unorm, 20, bgra.concat()).unwrap();
        submit(&mut s, 0, buffer).unwrap();
        s.finish().unwrap();
        let rgb = [
            [0, 0, 0],
            [128, 64, 5],
            [1, 1, 1],
            [10, 20, 30],
            [191, 191, 191],
        ];
        assert_eq!(decode(&out), (png::ColorType::Rgb, 5, 1, rgb.concat()));
        fs::remove_dir_all(&dir).unwrap();
    }

    // `{frame}` → a PNG per frame named by `job.frame_idx`, in the order they come.
    #[test]
    fn the_frame_pattern_writes_one_file_per_frame() {
        let dir = fresh_dir("frames");
        let mut s = sink(&dir.join("seq/f{frame:04}.png"), 3, 2, true);
        let mut expected = vec![];
        for idx in [12, 3, 10000] {
            let (buffer, rgba) = frame(3, 2, 0, move |x, _| (idx + x) as u8);
            submit(&mut s, idx, buffer).unwrap();
            expected.push((idx, rgba));
        }
        let stats = s.finish().unwrap();
        let mut names: Vec<String> = fs::read_dir(dir.join("seq"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["f0003.png", "f0012.png", "f10000.png"]);
        let mut bytes = 0;
        for (idx, rgba) in expected {
            let path = dir.join(format!("seq/f{idx:04}.png"));
            assert_eq!(decode(&path).3, rgba, "frame {idx}");
            bytes += fs::metadata(&path).unwrap().len();
        }
        assert_eq!((stats.frames, stats.bytes), (3, bytes));
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_single_file_takes_one_frame_only() {
        let dir = fresh_dir("single");
        let out = dir.join("still.png");
        let mut s = sink(&out, 2, 2, true);
        submit(&mut s, 5, frame(2, 2, 0, |_, _| 1).0).unwrap();
        let e = submit(&mut s, 6, frame(2, 2, 0, |_, _| 2).0).unwrap_err();
        assert_eq!(e.exit_code(), 6, "{e}");
        assert_eq!(decode(&out).3, frame(2, 2, 0, |_, _| 1).1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_frame_of_another_size_is_code_6() {
        let dir = fresh_dir("size");
        let mut s = sink(&dir.join("still.png"), 4, 4, true);
        let e = submit(&mut s, 0, frame(4, 3, 0, |_, _| 255).0).unwrap_err();
        assert_eq!(e.exit_code(), 6, "{e}");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn invalid_output_paths_are_code_2() {
        let dir = fresh_dir("invalid");
        for (path, w, h) in [("f{frame:4}.png", 4, 4), ("f.jpg", 4, 4), ("f.png", 0, 4)] {
            let e = ImageSink::new(config(&dir.join(path), w, h, false)).unwrap_err();
            assert_eq!(e.exit_code(), 2, "{path}: {e}");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    // A failed write is code 4, leaves the old target and removes the temporary files.
    #[test]
    fn a_failed_write_is_code_4_and_cleans_up() {
        let dir = fresh_dir("io");
        let out = dir.join("f{frame}.png");
        let mut s = sink(&out, 2, 2, true);
        fs::create_dir_all(dir.join("f1.png/inside")).unwrap();
        let e = submit(&mut s, 1, frame(2, 2, 0, |_, _| 255).0).unwrap_err();
        assert_eq!(e.exit_code(), 4, "{e}");
        assert!(dir.join("f1.png/inside").is_dir());
        assert_eq!(tmp_names(&dir), Vec::<String>::new());
        s.abort();
        assert!(!dir.join(TMP_DIR).exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    // A new sink removes abandoned temporary files, never those of a live writer.
    #[test]
    fn a_new_sink_removes_abandoned_temporary_files() {
        let dir = fresh_dir("start");
        let tmp = dir.join(TMP_DIR);
        fs::create_dir_all(&tmp).unwrap();
        for name in [
            "f1.99.0.lock",
            "f1.99.0.tmp.png",
            "f2.98.0.lock",
            "f2.98.0.tmp.png",
        ] {
            fs::write(tmp.join(name), b"x").unwrap();
        }
        let held = fs::File::open(tmp.join("f2.98.0.lock")).unwrap();
        held.lock().unwrap();
        let s = sink(&dir.join("f{frame}.png"), 2, 2, true);
        assert_eq!(tmp_names(&dir), ["f2.98.0.lock", "f2.98.0.tmp.png"]);
        s.abort();
        drop(held);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn median_of_frame_times() {
        assert_eq!(median(vec![]), 0.0);
        assert_eq!(median(vec![3.0, 1.0, 2.0]), 2.0);
        assert_eq!(median(vec![4.0, 1.0, 2.0, 3.0]), 2.5);
    }
}
