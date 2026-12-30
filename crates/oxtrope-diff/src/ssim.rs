//! SSIM of one 8-bit plane, Oxtrope's definition: the x264 form.
//!
//! The SSIM of Wang et al. (2004), `(2·μa·μb + C1)(2·σab + C2) / ((μa² + μb² + C1)(σa² + σb² + C2))`
//! with `K1 = 0.01`, `K2 = 0.03`, `L = 255`, over **8×8 uniform windows at a stride of 4 px**
//! (built from 4×4 block sums), averaged over every window; the variances and the covariance are
//! the unbiased ones (`n − 1`). Columns and rows past the last whole 4×4 block are ignored. The
//! classic reference implementation uses an 11×11 Gaussian window (σ = 1.5) instead: on natural
//! images the two agree to a few thousandths; Oxtrope's thresholds (0.98 for 2D scenes, 0.99 for 3D)
//! are numbers in this form.
//!
//! Not `dssim`: that crate is AGPL-3.0, which cannot ship with the engine, and its value is a
//! dissimilarity (`1/SSIM − 1`, multi-scale), not SSIM.

/// The smallest plane the window fits twice in each direction (two 4×4 blocks).
pub const MIN_SIDE: usize = 8;

/// Window size in pixels (8×8) and the constants scaled to sums over it, as in the x264 form:
/// `C1·n²` and `C2·n·(n − 1)` with `n = 64`, rounded to integers.
const N: i64 = 64;
const C1: i64 = 416; // (0.01·255)²·64 = 416.16
const C2: i64 = 235_963; // (0.03·255)²·64·63 = 235 962.72

/// The SSIM of one 8×8 window from its sums: `s1 = Σa`, `s2 = Σb`, `ss = Σa² + Σb²`, `s12 = Σab`.
fn window(s1: i64, s2: i64, ss: i64, s12: i64) -> f64 {
    let vars = ss * N - s1 * s1 - s2 * s2;
    let covar = s12 * N - s1 * s2;
    let num = (2 * s1 * s2 + C1) as f64 * (2 * covar + C2) as f64;
    let den = (s1 * s1 + s2 * s2 + C1) as f64 * (vars + C2) as f64;
    num / den
}

/// The mean SSIM of one plane of two `width × height` images whose samples are every `step`-th
/// byte starting at `offset` (an interleaved channel). Both sides at least `MIN_SIDE`.
pub fn plane(a: &[u8], b: &[u8], width: usize, height: usize, step: usize, offset: usize) -> f64 {
    assert!(
        width >= MIN_SIDE && height >= MIN_SIDE,
        "plane smaller than 8×8"
    );
    let (bw, bh) = (width / 4, height / 4);
    // Sums [Σa, Σb, Σa²+Σb², Σab] of every 4×4 block.
    let mut blocks = vec![[0i64; 4]; bw * bh];
    for (by, row) in blocks.chunks_exact_mut(bw).enumerate() {
        for (bx, sums) in row.iter_mut().enumerate() {
            for y in by * 4..by * 4 + 4 {
                for x in bx * 4..bx * 4 + 4 {
                    let i = (y * width + x) * step + offset;
                    let (pa, pb) = (i64::from(a[i]), i64::from(b[i]));
                    sums[0] += pa;
                    sums[1] += pb;
                    sums[2] += pa * pa + pb * pb;
                    sums[3] += pa * pb;
                }
            }
        }
    }
    let mut total = 0.0;
    for by in 0..bh - 1 {
        for bx in 0..bw - 1 {
            let mut s = [0i64; 4];
            for (dy, dx) in [(0, 0), (0, 1), (1, 0), (1, 1)] {
                let block = &blocks[(by + dy) * bw + bx + dx];
                for (sum, v) in s.iter_mut().zip(block) {
                    *sum += v;
                }
            }
            total += window(s[0], s[1], s[2], s[3]);
        }
    }
    total / ((bw - 1) * (bh - 1)) as f64
}
