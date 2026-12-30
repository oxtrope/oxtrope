//! Image comparison for perceptual tests and for `oxtrope diff`. `a` is the reference; `b` is the
//! image under test.
//!
//! Definitions:
//! - **RGBA:** both images are composited over black and over white,
//!   `round((c·α + bg·(255 − α)) / 255)` per channel, and every metric is computed on both pairs;
//!   each takes the worse of the two (lower SSIM and PSNR, higher P99, cluster and `pct_over_12`;
//!   a `None` SSIM stays `None` in both).
//!   An alpha error of any colour shows at ≥ half its size over one of the two. When both images
//!   are opaque the two composites are the images themselves: one pass.
//! - **SSIM:** [`ssim::plane`] (the x264 form) on R, G and B, averaged; `None` (JSON `null`) when a
//!   side is under [`MIN_SIDE`]: no 8×8 window fits, and such an image is judged by P99 and the
//!   largest cluster alone.
//! - **PSNR:** `10·log10(255² / MSE)`, MSE over the R, G and B samples of every pixel; `None`
//!   (JSON `null`) when the images are identical (MSE 0).
//! - **Shift-tolerant Δ of a pixel:** per channel, how far `b`'s value lies outside
//!   `[min, max]` of `a`'s 3×3 neighbourhood of the same pixel, and how far `a`'s lies outside
//!   `b`'s (borders replicated), 0 inside; Δ is the largest over R, G, B and both directions.
//!   Antialiasing differences and shifts of up to 1 px stay inside the neighbourhood ranges; a
//!   wrong colour, a moved object or a missing one, however thin, do not.
//! - **P99:** the 99th percentile of Δ over every pixel by nearest rank (the smallest Δ that at
//!   least 99% of the pixels do not exceed), 0–255.
//! - **`largest_cluster_over_12`:** the size in px of the largest 8-connected cluster of pixels
//!   with Δ > 12 (the limit on local errors, independent of the frame size).
//! - **`pct_over_12`:** the percentage (0–100) of all pixels with Δ > 12 (reported, not gated).

// The engine's own PNG decoder, compiled here: this crate depends on `oxtrope-core` only.
#[path = "../../oxtrope-assets/src/png.rs"]
mod png;
mod ssim;

use std::fs;
use std::path::Path;

use oxtrope_core::PipelineError;
use zune_core::bit_depth::BitDepth;
use zune_core::colorspace::ColorSpace;
use zune_core::options::EncoderOptions;
use zune_png::PngEncoder;

pub use ssim::MIN_SIDE;

/// Δ above this counts toward `pct_over_12`.
pub const DELTA_LIMIT: u8 = 12;

/// An 8-bit image with straight (not premultiplied) alpha, 4 bytes per pixel.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    pub width: usize,
    pub height: usize,
    pub rgba: Vec<u8>,
}

impl Image {
    /// Whether any pixel is not opaque.
    pub fn has_alpha(&self) -> bool {
        self.rgba.as_chunks::<4>().0.iter().any(|p| p[3] != 255)
    }
}

/// The metrics `oxtrope diff --json` prints.
#[derive(Debug, Clone, PartialEq)]
pub struct Metrics {
    /// `None` when a side is under [`MIN_SIDE`] (no SSIM window fits).
    pub ssim: Option<f64>,
    /// `None` for identical images (infinite PSNR).
    pub psnr: Option<f64>,
    pub p99: u8,
    /// Pixels in the largest 8-connected cluster with Δ > 12.
    pub largest_cluster_over_12: usize,
    pub pct_over_12: f64,
    pub width: usize,
    pub height: usize,
    /// Either image had a pixel with α < 255: compared over black and over white.
    pub alpha: bool,
}

impl Metrics {
    /// One JSON object: `ssim` (`null` = a side under 8 px), `psnr` (`null` = identical), `p99`,
    /// `largest_cluster_over_12`, `pct_over_12`, `width`, `height`, `alpha`.
    pub fn to_json(&self) -> String {
        let number = |v: Option<f64>| v.map_or_else(|| "null".to_owned(), |v| v.to_string());
        let (ssim, psnr) = (number(self.ssim), number(self.psnr));
        format!(
            "{{\"ssim\":{ssim},\"psnr\":{psnr},\"p99\":{},\"largest_cluster_over_12\":{},\"pct_over_12\":{},\"width\":{},\"height\":{},\"alpha\":{}}}",
            self.p99,
            self.largest_cluster_over_12,
            self.pct_over_12,
            self.width,
            self.height,
            self.alpha
        )
    }
}

/// The result of [`compare`]: the metrics and what the `.diff.png` is drawn from.
#[derive(Debug, Clone)]
pub struct Comparison {
    pub metrics: Metrics,
    /// The reference over black, RGB.
    reference: Vec<u8>,
    /// Δ of every pixel (the larger of the two passes for RGBA).
    delta: Vec<u8>,
    /// The pixel indices of the largest cluster (of the pass it came from).
    cluster: Vec<usize>,
}

/// Decodes a PNG (any colour type and depth; 16 bits are stripped to 8) to straight RGBA8. An
/// undecodable file is a usage error (exit code 2): the inputs are the caller's.
pub fn decode_png(bytes: &[u8], what: &str) -> Result<Image, PipelineError> {
    let bad = |e: String| PipelineError::usage(format!("{what}: not a readable PNG: {e}"));
    let (width, height, rgba) = png::rgba8(bytes).map_err(bad)?;
    if rgba.len() != width * height * 4 {
        return Err(bad(format!("{} bytes for {width}x{height}", rgba.len())));
    }
    Ok(Image {
        width,
        height,
        rgba,
    })
}

/// Reads and decodes a PNG file; a file that cannot be read is a usage error (exit code 2).
pub fn read_png(path: &Path) -> Result<Image, PipelineError> {
    let bytes = fs::read(path)
        .map_err(|e| PipelineError::usage(format!("cannot read {}: {e}", path.display())))?;
    decode_png(&bytes, &path.display().to_string())
}

/// Encodes an RGB8 image as PNG.
pub fn encode_png(width: usize, height: usize, rgb: &[u8]) -> Result<Vec<u8>, PipelineError> {
    let options = EncoderOptions::new(width, height, ColorSpace::RGB, BitDepth::Eight);
    let mut out = Vec::new();
    PngEncoder::new(rgb, options)
        .encode(&mut out)
        .map_err(|e| PipelineError::internal(format!("PNG encoder: {e:?}")))?;
    Ok(out)
}

/// Writes `bytes` to `path` atomically: a temporary `<path>.tmp.<pid>` beside it, then `rename`.
/// A failure is an I/O error (exit code 4) and leaves no temporary file.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), PipelineError> {
    let mut tmp = path.as_os_str().to_owned();
    tmp.push(format!(".tmp.{}", std::process::id()));
    let tmp = Path::new(&tmp);
    let io = |source| PipelineError::Io {
        path: path.to_owned(),
        source,
    };
    let written = fs::write(tmp, bytes).and_then(|()| fs::rename(tmp, path));
    if let Err(e) = written {
        let _ = fs::remove_file(tmp);
        return Err(io(e));
    }
    Ok(())
}

/// `round(v / 255)` for `0 ≤ v ≤ 255²` (exact: 255 is odd, so there is no tie).
fn div255(v: u32) -> u8 {
    ((v + 127) / 255) as u8
}

/// The image composited over the grey level `bg` (0 = black, 255 = white), RGB8.
pub fn over(image: &Image, bg: u8) -> Vec<u8> {
    let bg = u32::from(bg);
    let mut out = Vec::with_capacity(image.width * image.height * 3);
    for p in image.rgba.as_chunks::<4>().0 {
        let a = u32::from(p[3]);
        for &c in &p[..3] {
            out.push(div255(u32::from(c) * a + bg * (255 - a)));
        }
    }
    out
}

/// Per channel min and max of every 3×3 neighbourhood of an RGB8 `w × h` image (borders
/// replicated), separably: over the 3 rows, then over the 3 columns.
fn ranges(img: &[u8], w: usize, h: usize) -> (Vec<u8>, Vec<u8>) {
    let row = w * 3;
    let mut lo_v = vec![0u8; img.len()];
    let mut hi_v = vec![0u8; img.len()];
    for y in 0..h {
        let (up, down) = (y.saturating_sub(1) * row, (y + 1).min(h - 1) * row);
        let here = y * row;
        for i in 0..row {
            let (p, q, r) = (img[up + i], img[here + i], img[down + i]);
            lo_v[here + i] = p.min(q).min(r);
            hi_v[here + i] = p.max(q).max(r);
        }
    }
    let mut lo = vec![0u8; img.len()];
    let mut hi = vec![0u8; img.len()];
    for y in 0..h {
        let base = y * row;
        for x in 0..w {
            let (l, r) = (x.saturating_sub(1), (x + 1).min(w - 1));
            for c in 0..3 {
                let at = |xx: usize| base + xx * 3 + c;
                let i = at(x);
                lo[i] = lo_v[at(l)].min(lo_v[i]).min(lo_v[at(r)]);
                hi[i] = hi_v[at(l)].max(hi_v[i]).max(hi_v[at(r)]);
            }
        }
    }
    (lo, hi)
}

/// The shift-tolerant Δ of every pixel of two RGB8 `w × h` images (module docs): both ways.
pub fn tolerant_delta(a: &[u8], b: &[u8], w: usize, h: usize) -> Vec<u8> {
    let (lo_a, hi_a) = ranges(a, w, h);
    let (lo_b, hi_b) = ranges(b, w, h);
    (0..w * h)
        .map(|p| {
            (p * 3..p * 3 + 3)
                .map(|i| {
                    let outside =
                        |v: u8, lo: u8, hi: u8| lo.saturating_sub(v).max(v.saturating_sub(hi));
                    outside(b[i], lo_a[i], hi_a[i]).max(outside(a[i], lo_b[i], hi_b[i]))
                })
                .max()
                .unwrap_or(0)
        })
        .collect()
}

/// The pixel indices of the largest 8-connected cluster with Δ > 12 (empty when there is none;
/// of equal clusters, the first in row order).
fn largest_cluster(delta: &[u8], w: usize, h: usize) -> Vec<usize> {
    let mut seen = vec![false; delta.len()];
    let mut best = Vec::new();
    let mut stack = Vec::new();
    for start in 0..delta.len() {
        if seen[start] || delta[start] <= DELTA_LIMIT {
            continue;
        }
        seen[start] = true;
        stack.push(start);
        let mut cluster = Vec::new();
        while let Some(p) = stack.pop() {
            cluster.push(p);
            let (x, y) = (p % w, p / w);
            for ny in y.saturating_sub(1)..=(y + 1).min(h - 1) {
                for nx in x.saturating_sub(1)..=(x + 1).min(w - 1) {
                    let q = ny * w + nx;
                    if !seen[q] && delta[q] > DELTA_LIMIT {
                        seen[q] = true;
                        stack.push(q);
                    }
                }
            }
        }
        if cluster.len() > best.len() {
            best = cluster;
        }
    }
    best
}

/// The metrics of one pair of opaque RGB8 images.
struct Pass {
    ssim: Option<f64>,
    psnr: Option<f64>,
    delta: Vec<u8>,
    p99: u8,
    cluster: Vec<usize>,
    pct_over_12: f64,
}

fn pass(ra: &[u8], rb: &[u8], w: usize, h: usize) -> Pass {
    let ssim = (w >= MIN_SIDE && h >= MIN_SIDE)
        .then(|| (0..3).map(|c| ssim::plane(ra, rb, w, h, 3, c)).sum::<f64>() / 3.0);
    let sse: u64 = ra
        .iter()
        .zip(rb)
        .map(|(&x, &y)| u64::from(x.abs_diff(y)).pow(2))
        .sum();
    let psnr = (sse > 0).then(|| {
        let mse = sse as f64 / (w * h * 3) as f64;
        10.0 * (255.0f64 * 255.0 / mse).log10()
    });
    let delta = tolerant_delta(ra, rb, w, h);
    let mut histogram = [0usize; 256];
    for &d in &delta {
        histogram[usize::from(d)] += 1;
    }
    // Nearest rank: the smallest Δ with at least ⌈0.99·N⌉ pixels at or below it.
    let rank = (99 * delta.len()).div_ceil(100);
    let mut seen = 0;
    let p99 = (0..=255u8)
        .find(|&d| {
            seen += histogram[usize::from(d)];
            seen >= rank
        })
        .unwrap_or(255);
    let over: usize = histogram[usize::from(DELTA_LIMIT) + 1..].iter().sum();
    let pct_over_12 = 100.0 * over as f64 / delta.len() as f64;
    let cluster = largest_cluster(&delta, w, h);
    Pass {
        ssim,
        psnr,
        delta,
        p99,
        cluster,
        pct_over_12,
    }
}

/// The lower PSNR, `None` being infinite.
fn worse_psnr(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, None) => a,
        (None, b) => b,
    }
}

/// Compares the image `b` with the reference `a` (module docs). Different sizes are a usage error
/// (exit code 2), as is an empty image: there is nothing to compare. A side under [`MIN_SIDE`] gives `ssim: None`.
pub fn compare(a: &Image, b: &Image) -> Result<Comparison, PipelineError> {
    if (a.width, a.height) != (b.width, b.height) {
        return Err(PipelineError::usage(format!(
            "the images differ in size: {}x{} and {}x{}",
            a.width, a.height, b.width, b.height
        )));
    }
    let (w, h) = (a.width, a.height);
    if w == 0 || h == 0 {
        // PNG forbids it; `compare` is public, and P99 of no pixels is undefined.
        return Err(PipelineError::usage(format!("{w}x{h} has no pixels")));
    }
    let alpha = a.has_alpha() || b.has_alpha();
    let reference = over(a, 0);
    let mut black = pass(&reference, &over(b, 0), w, h);
    if alpha {
        let white = pass(&over(a, 255), &over(b, 255), w, h);
        let delta = black
            .delta
            .iter()
            .zip(&white.delta)
            .map(|(&x, &y)| x.max(y))
            .collect();
        black = Pass {
            // Both `None` (the size is the same) or both `Some`.
            ssim: black.ssim.zip(white.ssim).map(|(x, y)| x.min(y)),
            psnr: worse_psnr(black.psnr, white.psnr),
            delta,
            p99: black.p99.max(white.p99),
            cluster: if white.cluster.len() > black.cluster.len() {
                white.cluster
            } else {
                black.cluster
            },
            pct_over_12: black.pct_over_12.max(white.pct_over_12),
        };
    }
    Ok(Comparison {
        metrics: Metrics {
            ssim: black.ssim,
            psnr: black.psnr,
            p99: black.p99,
            largest_cluster_over_12: black.cluster.len(),
            pct_over_12: black.pct_over_12,
            width: w,
            height: h,
            alpha,
        },
        reference,
        delta: black.delta,
        cluster: black.cluster,
    })
}

/// `.diff.png` colours (the pixels over 12 and the largest cluster marked): a picture for people,
/// its exact look may change.
pub mod colors {
    /// A pixel with Δ > 12.
    pub const OVER_12: [u8; 3] = [255, 0, 0];
    /// A pixel of the largest cluster.
    pub const CLUSTER: [u8; 3] = [255, 255, 0];
    /// The largest cluster's bounding box, 1 px outside it.
    pub const CLUSTER_BOX: [u8; 3] = [0, 255, 255];
}

impl Comparison {
    /// The `.diff.png` picture, RGB8: the reference (over black) at a quarter of its luma as the
    /// background; a non-zero Δ ≤ 12 tints it red by `8·Δ`; Δ > 12 is [`colors::OVER_12`]; the
    /// largest cluster's pixels are [`colors::CLUSTER`], framed by [`colors::CLUSTER_BOX`].
    pub fn diff_image(&self) -> Vec<u8> {
        let w = self.metrics.width;
        let mut out = Vec::with_capacity(self.reference.len());
        for (p, &d) in self.reference.as_chunks::<3>().0.iter().zip(&self.delta) {
            // BT.709 luma, at a quarter: 0..=63.
            let luma =
                (2126 * u32::from(p[0]) + 7152 * u32::from(p[1]) + 722 * u32::from(p[2])) / 10_000;
            let g = (luma / 4) as u8;
            let px = if d > DELTA_LIMIT {
                colors::OVER_12
            } else {
                [g.saturating_add(d.saturating_mul(8)), g, g]
            };
            out.extend_from_slice(&px);
        }
        let Some((x0, y0, x1, y1)) = self.cluster.iter().fold(None, |b, &p| {
            let (x, y) = (p % w, p / w);
            Some(b.map_or(
                (x, y, x, y),
                |(x0, y0, x1, y1): (usize, usize, usize, usize)| {
                    (x0.min(x), y0.min(y), x1.max(x), y1.max(y))
                },
            ))
        }) else {
            return out;
        };
        let h = self.metrics.height;
        let (bx0, by0, bx1, by1) = (
            x0.saturating_sub(1),
            y0.saturating_sub(1),
            (x1 + 1).min(w - 1),
            (y1 + 1).min(h - 1),
        );
        let mut put = |x: usize, y: usize, c: [u8; 3]| {
            out[(y * w + x) * 3..(y * w + x) * 3 + 3].copy_from_slice(&c);
        };
        for x in bx0..=bx1 {
            put(x, by0, colors::CLUSTER_BOX);
            put(x, by1, colors::CLUSTER_BOX);
        }
        for y in by0..=by1 {
            put(bx0, y, colors::CLUSTER_BOX);
            put(bx1, y, colors::CLUSTER_BOX);
        }
        for &p in &self.cluster {
            put(p % w, p / w, colors::CLUSTER);
        }
        out
    }

    /// Δ of pixel `(x, y)`.
    pub fn delta_at(&self, x: usize, y: usize) -> u8 {
        self.delta[y * self.metrics.width + x]
    }
}

#[cfg(test)]
mod tests;
