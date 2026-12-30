//! The conversion of an image's colour description to sRGB at the converting consumers: `Sprite`, SVG
//! `<image>`, canvas `drawImage`, and `texImage2D` with `UNPACK_COLORSPACE_CONVERSION_WEBGL =
//! BROWSER_DEFAULT_WEBGL`.
//!
//! Oxtrope's choices where ICC.1, PNG and H.273 leave one:
//! - **Rendering intent:** media-relative colorimetric. A profile with matrix/TRC tags converts by
//!   them (they also decide its sRGB equivalence: one rule for both); a LUT-only profile by its
//!   `A2B1` table when it has one, else its `A2B0` (which ICC.1 lets stand in for a missing `A2B1`).
//! - **Profile connection:** source device → the profile's PCS (D50 XYZ, or Lab turned to D50 XYZ)
//!   → linear sRGB by the inverse of sRGB's D50 Bradford-adapted colorant matrix → each channel
//!   clipped to [0, 1] → the sRGB curve → rounded to 8 bits. No black-point compensation, no
//!   gamut mapping. Straight alpha passes through unchanged. Every pixel is evaluated in `f64`
//!   from the profile's own tags (a table by n-linear interpolation of its grid), never through
//!   a pre-sampled cube, so the result is within one code of the exact value.
//! - **Descriptions without a profile:** a PNG `gAMA`/`cHRM` pair and a PNG `cICP` are read as the
//!   matrix/TRC profile they describe (primaries adapted from their white to D50 by Bradford, the
//!   tone curve of [`cicp_transfer`] or `1 / gAMA`) and converted the same way.
//! - **Not converted** (drawn as stored, with the one warning per file): an unreadable profile, a
//!   profile of a colour space other than RGB and GRAY (a CMYK JPEG's samples were already turned
//!   to RGB by the decoder), a GRAY profile on samples that are not gray, a table type other than
//!   `mft1`, `mft2` and `mAB `, and a `cICP` other than matrix 0, full range, the primaries of
//!   [`cicp_primaries`] and the SDR transfers of [`cicp_transfer`] (HDR transfers would need a tone
//!   mapping).

use std::sync::{Arc, LazyLock};

use oxtrope_core::{ImagePixels, PixelData};

use crate::color::{
    ColorSource, Curve, Icc, ImageColor, SRGB_GAMA, be32, parse_curve, s15, srgb_encode,
};

/// What a converting consumer draws for an image.
#[derive(Debug, Clone, PartialEq)]
pub enum Converted {
    /// The image is sRGB or equivalent: its own pixels, untouched (no pass over them).
    Same,
    /// The pixels converted to sRGB.
    Pixels(ImagePixels),
    /// Not converted, for this reason (the warning line names it): the image is drawn as stored.
    NotConverted(String),
}

/// The sRGB conversion of `pixels` described by `color`: [`Converted::Same`] for an sRGB
/// description, without reading the pixels.
pub fn to_srgb(pixels: &ImagePixels, color: &ImageColor) -> Converted {
    convert(pixels, color, None)
}

/// [`to_srgb`] with the conversion's rows on `pool`'s workers (the io pool), the bytes the same.
pub fn to_srgb_on(pixels: &ImagePixels, color: &ImageColor, pool: &rayon::ThreadPool) -> Converted {
    convert(pixels, color, Some((pool, JOB_PX)))
}

/// The conversion on the calling thread, or with its rows on a pool in jobs of about `job_px`
/// pixels (whole rows).
fn convert(
    pixels: &ImagePixels,
    color: &ImageColor,
    pool: Option<(&rayon::ThreadPool, usize)>,
) -> Converted {
    if color.is_srgb() {
        return Converted::Same;
    }
    let Some(source) = &color.source else {
        return Converted::NotConverted("its profile cannot be read".to_owned());
    };
    let transform = match Transform::of(source) {
        Ok(t) => t,
        Err(why) => return Converted::NotConverted(why),
    };
    match transform.apply_with(pixels, pool) {
        Ok(p) => Converted::Pixels(p),
        Err(why) => Converted::NotConverted(why),
    }
}

type Mat3 = [[f64; 3]; 3];

/// The D50 PCS white (ICC.1).
const D50: [f64; 3] = [0.9642, 1.0, 0.8249];

fn mul(m: &Mat3, v: [f64; 3]) -> [f64; 3] {
    std::array::from_fn(|i| m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2])
}

fn mat_mul(a: &Mat3, b: &Mat3) -> Mat3 {
    std::array::from_fn(|i| std::array::from_fn(|j| (0..3).map(|k| a[i][k] * b[k][j]).sum()))
}

fn invert(m: &Mat3) -> Option<Mat3> {
    let [[a, b, c], [d, e, f], [g, h, i]] = *m;
    let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    if det.abs() < 1e-12 || !det.is_finite() {
        return None;
    }
    Some([
        [
            (e * i - f * h) / det,
            (c * h - b * i) / det,
            (b * f - c * e) / det,
        ],
        [
            (f * g - d * i) / det,
            (a * i - c * g) / det,
            (c * d - a * f) / det,
        ],
        [
            (d * h - e * g) / det,
            (b * g - a * h) / det,
            (a * e - b * d) / det,
        ],
    ])
}

/// The Bradford cone response matrix.
const BRADFORD: Mat3 = [
    [0.8951, 0.2664, -0.1614],
    [-0.7502, 1.7135, 0.0367],
    [0.0389, -0.0685, 1.0296],
];

/// The linear RGB → D50 XYZ matrix of white `white` and primaries `rgb` (CIE xy): the primaries
/// scaled to make white, then adapted from that white to D50 by Bradford (as ICC colorants are).
fn rgb_to_d50(white: [f64; 2], rgb: [[f64; 2]; 3]) -> Option<Mat3> {
    let xyz = |[x, y]: [f64; 2]| [x / y, 1.0, (1.0 - x - y) / y];
    let p = rgb.map(xyz);
    let cols: Mat3 = std::array::from_fn(|i| std::array::from_fn(|j| p[j][i]));
    let w = xyz(white);
    let s = mul(&invert(&cols)?, w);
    let m: Mat3 = std::array::from_fn(|i| std::array::from_fn(|j| cols[i][j] * s[j]));
    let src = mul(&BRADFORD, w);
    let dst = mul(&BRADFORD, D50);
    let scale: Mat3 = std::array::from_fn(|i| {
        std::array::from_fn(|j| if i == j { dst[i] / src[i] } else { 0.0 })
    });
    let adapt = mat_mul(&invert(&BRADFORD)?, &mat_mul(&scale, &BRADFORD));
    let out = mat_mul(&adapt, &m);
    out.iter().flatten().all(|v| v.is_finite()).then_some(out)
}

/// sRGB's white (D65) and primaries (CIE xy), the defaults of a PNG without `cHRM`.
const SRGB_XY: ([f64; 2], [[f64; 2]; 3]) =
    ([0.3127, 0.3290], [[0.64, 0.33], [0.30, 0.60], [0.15, 0.06]]);

/// D50 XYZ → linear sRGB: the inverse of sRGB's D50-adapted colorant matrix.
fn xyz_to_srgb() -> Mat3 {
    let (w, p) = SRGB_XY;
    invert(&rgb_to_d50(w, p).expect("sRGB's primaries")).expect("an invertible matrix")
}

/// Linear light in [0, 1] → the sRGB code, through a table of 2^16 + 1 steps (the step is below
/// a twentieth of a code everywhere).
struct Encoder(Vec<u8>);

/// The one encode table, built at first use.
static ENCODER: LazyLock<Encoder> = LazyLock::new(Encoder::new);

impl Encoder {
    const STEPS: usize = 1 << 16;

    fn new() -> Self {
        Self(
            (0..=Self::STEPS)
                .map(|i| (srgb_encode(i as f64 / Self::STEPS as f64) * 255.0).round() as u8)
                .collect(),
        )
    }

    fn code(&self, linear: f64) -> u8 {
        let x = if linear.is_nan() {
            0.0
        } else {
            linear.clamp(0.0, 1.0)
        };
        self.0[(x * Self::STEPS as f64).round() as usize]
    }
}

/// The samples a transform reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Samples {
    Rgb,
    Gray,
}

/// How device values reach D50 XYZ.
enum Stage {
    /// Per channel, the linear value of each 8-bit code, then a matrix to D50 XYZ (a GRAY profile:
    /// the one curve, and gray is the PCS white scaled).
    Matrix {
        linear: Box<[[f64; 256]; 3]>,
        m: Mat3,
    },
    /// An ICC table (`mft1`, `mft2`, `mAB `) to the PCS.
    Table { lut: Lut, pcs: Pcs },
}

/// A source description's conversion to sRGB.
pub(crate) struct Transform {
    stage: Stage,
    samples: Samples,
    to_srgb: Mat3,
}

impl Transform {
    /// The conversion of `source`; `Err` names why it is not converted.
    pub(crate) fn of(source: &ColorSource) -> Result<Self, String> {
        let (stage, samples) = match source {
            ColorSource::Icc(bytes) => icc_stage(bytes)?,
            ColorSource::Cicp(cicp) => (cicp_stage(*cicp)?, Samples::Rgb),
            ColorSource::PngGamaChrm { gama, chrm } => {
                (gama_chrm_stage(*gama, *chrm)?, Samples::Rgb)
            }
        };
        Ok(Self {
            stage,
            samples,
            to_srgb: xyz_to_srgb(),
        })
    }

    /// `pixels` (straight RGBA8) converted on the calling thread; a GRAY transform takes gray
    /// samples only.
    pub(crate) fn apply(&self, pixels: &ImagePixels) -> Result<ImagePixels, String> {
        self.apply_with(pixels, None)
    }

    /// [`Transform::apply`], or with the rows split over a pool's workers in jobs of about `job_px`
    /// pixels (whole rows; a first conversion's rows run on the io pool): each pixel is computed by
    /// the same code from the same inputs, so the bytes are the same either way.
    fn apply_with(
        &self,
        pixels: &ImagePixels,
        pool: Option<(&rayon::ThreadPool, usize)>,
    ) -> Result<ImagePixels, String> {
        let PixelData::Rgba8(rgba) = &pixels.data;
        if self.samples == Samples::Gray
            && rgba
                .as_chunks::<4>()
                .0
                .iter()
                .any(|&[r, g, b, _]| r != g || g != b)
        {
            return Err("its GRAY profile is on colour samples".to_owned());
        }
        let kernel = self.kernel();
        let mut out = vec![0u8; rgba.len()];
        match pool {
            // At most one job: on the calling thread, no hand-off (the same bytes).
            None => kernel.run(rgba, &mut out),
            Some((_, job_px)) if rgba.len() / 4 <= job_px => kernel.run(rgba, &mut out),
            Some((pool, job_px)) => {
                use rayon::prelude::*;
                let width = pixels.width.max(1) as usize;
                let chunk = (job_px / width).max(1) * width * 4;
                pool.install(|| {
                    out.par_chunks_mut(chunk)
                        .zip(rgba.par_chunks(chunk))
                        .for_each(|(out, rgba)| kernel.run(rgba, out));
                });
            }
        }
        Ok(ImagePixels {
            width: pixels.width,
            height: pixels.height,
            data: PixelData::Rgba8(out),
        })
    }

    /// The per-pixel step with its per-transform tables made once.
    fn kernel(&self) -> Kernel<'_> {
        match &self.stage {
            // Device linear → linear sRGB in one matrix.
            Stage::Matrix { linear, m } => Kernel::Matrix {
                linear,
                m: mat_mul(&self.to_srgb, m),
            },
            Stage::Table { lut, pcs } => {
                // The input curves of every 8-bit code, once (the same values `Lut::eval` computes).
                let n = lut.inputs;
                let curves: Vec<[f64; 256]> = (0..n)
                    .map(|i| {
                        std::array::from_fn(|c| {
                            let x = c as f64 / 255.0;
                            lut.input.get(i).map_or(x, |curve| curve.eval(x))
                        })
                    })
                    .collect();
                Kernel::Table {
                    curves,
                    lut,
                    pcs: *pcs,
                    to_srgb: self.to_srgb,
                }
            }
        }
    }
}

/// About the pixels of one row-split job of [`to_srgb_on`].
const JOB_PX: usize = 1 << 16;

/// [`Transform`]'s per-pixel step, shared by the jobs of one conversion.
enum Kernel<'a> {
    Matrix {
        linear: &'a [[f64; 256]; 3],
        m: Mat3,
    },
    Table {
        curves: Vec<[f64; 256]>,
        lut: &'a Lut,
        pcs: Pcs,
        to_srgb: Mat3,
    },
}

impl Kernel<'_> {
    /// `rgba` (whole pixels) converted into `out` (the same length).
    fn run(&self, rgba: &[u8], out: &mut [u8]) {
        let enc = &*ENCODER;
        let px = rgba.as_chunks::<4>().0;
        let dst = out.as_chunks_mut::<4>().0;
        match self {
            Self::Matrix { linear, m } => {
                for (&[r, g, b, a], o) in px.iter().zip(dst) {
                    let lin = [
                        linear[0][usize::from(r)],
                        linear[1][usize::from(g)],
                        linear[2][usize::from(b)],
                    ];
                    let [r, g, b] = mul(m, lin).map(|v| enc.code(v));
                    *o = [r, g, b, a];
                }
            }
            Self::Table {
                curves,
                lut,
                pcs,
                to_srgb,
            } => {
                let n = lut.inputs;
                let mut v = [0.0; 3];
                for (&[r, g, b, a], o) in px.iter().zip(dst) {
                    for (i, code) in [r, g, b].into_iter().take(n).enumerate() {
                        v[i] = curves[i][usize::from(code)];
                    }
                    let xyz = pcs.to_xyz(lut.eval_after_input(v, n));
                    let [r, g, b] = mul(to_srgb, xyz).map(|v| enc.code(v));
                    *o = [r, g, b, a];
                }
            }
        }
    }
}

/// Each 8-bit code through `curve`.
fn table_of(curve: &Curve) -> [f64; 256] {
    std::array::from_fn(|i| curve.eval(i as f64 / 255.0))
}

fn icc_stage(bytes: &[u8]) -> Result<(Stage, Samples), String> {
    let icc = Icc::parse(bytes).map_err(|_| "its profile cannot be read".to_owned())?;
    let samples = match &icc.space {
        b"RGB " => Samples::Rgb,
        b"GRAY" => Samples::Gray,
        other => {
            return Err(format!(
                "Oxtrope converts RGB and GRAY profiles only, not {:?}",
                String::from_utf8_lossy(other).trim_end()
            ));
        }
    };
    let pcs = match &icc.pcs {
        b"XYZ " => Pcs::Xyz,
        b"Lab " => Pcs::Lab,
        other => {
            return Err(format!(
                "its PCS {:?} is neither XYZ nor Lab",
                String::from_utf8_lossy(other).trim_end()
            ));
        }
    };
    let inputs = match samples {
        Samples::Rgb => 3,
        Samples::Gray => 1,
    };
    // The intent (module doc): the matrix/TRC tags when the profile has any, else A2B1, else A2B0.
    if !icc.has_matrix_trc() {
        for sig in [b"A2B1", b"A2B0"] {
            if let Some(body) = icc.tags.get(sig) {
                let lut = Lut::parse(body, inputs)
                    .map_err(|why| format!("its {} table {why}", String::from_utf8_lossy(sig)))?;
                let pcs = match (pcs, lut.legacy_lab) {
                    (Pcs::Lab, true) => Pcs::LabLegacy,
                    (p, _) => p,
                };
                return Ok((Stage::Table { lut, pcs }, samples));
            }
        }
    }
    if pcs != Pcs::Xyz {
        return Err("it has no table and a Lab PCS".to_owned());
    }
    let stage = match samples {
        Samples::Rgb => {
            let col = |sig| icc.xyz(sig).ok_or("it has no readable matrix colorants");
            let (r, g, b) = (col(b"rXYZ")?, col(b"gXYZ")?, col(b"bXYZ")?);
            let m: Mat3 = std::array::from_fn(|i| [r[i], g[i], b[i]]);
            let curve = |sig| icc.curve(sig).ok_or("it has no readable tone curves");
            let linear = [
                table_of(&curve(b"rTRC")?),
                table_of(&curve(b"gTRC")?),
                table_of(&curve(b"bTRC")?),
            ];
            Stage::Matrix {
                linear: Box::new(linear),
                m,
            }
        }
        Samples::Gray => {
            let k = table_of(&icc.curve(b"kTRC").ok_or("it has no readable kTRC")?);
            // Gray is the PCS white scaled (ICC.1 monochrome model): every channel the same value.
            let m: Mat3 = std::array::from_fn(|i| [D50[i], 0.0, 0.0]);
            Stage::Matrix {
                linear: Box::new([k, [0.0; 256], [0.0; 256]]),
                m,
            }
        }
    };
    Ok((stage, samples))
}

/// The ICC parametric `[g, a, b, c, d]` of the sRGB curve (IEC 61966-2-1).
const SRGB_CURVE: Curve = Curve::Para(
    3,
    [
        2.4,
        1.0 / 1.055,
        0.055 / 1.055,
        1.0 / 12.92,
        0.04045,
        0.0,
        0.0,
    ],
);

fn matrix_stage(white: [f64; 2], rgb: [[f64; 2]; 3], curve: &Curve) -> Result<Stage, String> {
    let m = rgb_to_d50(white, rgb).ok_or("its chromaticities do not make a colour space")?;
    let t = table_of(curve);
    Ok(Stage::Matrix {
        linear: Box::new([t, t, t]),
        m,
    })
}

/// The profile a PNG `gAMA`/`cHRM` pair describes: the chromaticities of `cHRM` (sRGB's without it)
/// and the power `1 / gAMA` (the sRGB curve without `gAMA` or with one in [`SRGB_GAMA`], as the
/// equivalence rule reads it).
fn gama_chrm_stage(gama: Option<u32>, chrm: Option<[u32; 8]>) -> Result<Stage, String> {
    let (white, rgb) = match chrm {
        Some(c) => {
            let v = |i: usize| f64::from(c[i]) / 100_000.0;
            ([v(0), v(1)], [[v(2), v(3)], [v(4), v(5)], [v(6), v(7)]])
        }
        None => SRGB_XY,
    };
    let curve = match gama.filter(|g| *g != 0 && !SRGB_GAMA.contains(g)) {
        Some(g) => Curve::Gamma(100_000.0 / f64::from(g)),
        None => SRGB_CURVE,
    };
    matrix_stage(white, rgb, &curve)
}

/// The white point and primaries (CIE xy) of an H.273 `ColourPrimaries` code Oxtrope converts
/// (Rec. ITU-T H.273 Table 2): BT.709, BT.470 M and B/G, BT.601, SMPTE 240M, generic film, BT.2020,
/// SMPTE RP 431 (DCI-P3), SMPTE EG 432 (Display P3) and EBU 3213.
pub(crate) fn cicp_primaries(code: u8) -> Option<([f64; 2], [[f64; 2]; 3])> {
    const D65: [f64; 2] = [0.3127, 0.3290];
    const C: [f64; 2] = [0.310, 0.316];
    Some(match code {
        1 => SRGB_XY,
        4 => (C, [[0.67, 0.33], [0.21, 0.71], [0.14, 0.08]]),
        5 => (D65, [[0.64, 0.33], [0.29, 0.60], [0.15, 0.06]]),
        6 | 7 => (D65, [[0.630, 0.340], [0.310, 0.595], [0.155, 0.070]]),
        8 => (C, [[0.681, 0.319], [0.243, 0.692], [0.145, 0.049]]),
        9 => (D65, [[0.708, 0.292], [0.170, 0.797], [0.131, 0.046]]),
        11 => (
            [0.314, 0.351],
            [[0.680, 0.320], [0.265, 0.690], [0.150, 0.060]],
        ),
        12 => (D65, [[0.680, 0.320], [0.265, 0.690], [0.150, 0.060]]),
        22 => (D65, [[0.630, 0.340], [0.295, 0.605], [0.155, 0.077]]),
        _ => return None,
    })
}

/// The tone curve (encoded → linear) of an H.273 `TransferCharacteristics` code Oxtrope converts:
/// the inverse of the BT.709 OETF (1, 6, 14, 15: H.273 names the function, so its inverse decodes
/// it), gamma 2.2 (4) and 2.8 (5), linear (8), the sRGB curve (13). PQ, HLG and the other transfers
/// are not converted (module doc).
pub(crate) fn cicp_transfer(code: u8) -> Option<Curve> {
    // BT.709: V = 1.099 L^0.45 − 0.099 for L ≥ 0.018, else 4.5 L.
    let bt709 = [
        1.0 / 0.45,
        1.0 / 1.099,
        0.099 / 1.099,
        1.0 / 4.5,
        0.081,
        0.0,
        0.0,
    ];
    Some(match code {
        1 | 6 | 14 | 15 => Curve::Para(3, bt709),
        4 => Curve::Gamma(2.2),
        5 => Curve::Gamma(2.8),
        8 => Curve::Gamma(1.0),
        13 => SRGB_CURVE,
        _ => return None,
    })
}

fn cicp_stage(c: [u8; 4]) -> Result<Stage, String> {
    let [primaries, transfer, matrix, full] = c;
    let unsupported = || {
        format!(
            "Oxtrope converts a cICP of matrix 0, full range and SDR primaries and transfers only, not primaries {primaries}, transfer {transfer}, matrix {matrix}, full range {full}"
        )
    };
    if matrix != 0 || full != 1 {
        return Err(unsupported());
    }
    let (white, rgb) = cicp_primaries(primaries).ok_or_else(unsupported)?;
    let curve = cicp_transfer(transfer).ok_or_else(unsupported)?;
    matrix_stage(white, rgb, &curve)
}

/// The PCS of a table's output and its encoding (ICC.1): XYZ with 1.0 at 0x8000 of 16 bits (the
/// same in `lut16Type` and `lutAtoBType`), Lab of `lutAtoBType` and `lut8Type` (L 0–100 over the
/// full range, a and b −128–127), and Lab of `lut16Type` (the legacy 16-bit encoding, L 100 at
/// 0xFF00).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pcs {
    Xyz,
    Lab,
    LabLegacy,
}

impl Pcs {
    /// A table's normalized output ([0, 1] per channel) as D50 XYZ.
    fn to_xyz(self, v: [f64; 3]) -> [f64; 3] {
        match self {
            Self::Xyz => v.map(|n| n * 65535.0 / 32768.0),
            Self::Lab => lab_to_xyz([v[0] * 100.0, v[1] * 255.0 - 128.0, v[2] * 255.0 - 128.0]),
            Self::LabLegacy => lab_to_xyz([
                v[0] * 65535.0 / 65280.0 * 100.0,
                v[1] * 65535.0 / 256.0 - 128.0,
                v[2] * 65535.0 / 256.0 - 128.0,
            ]),
        }
    }
}

/// CIE L*a*b* (D50) → XYZ (CIE 15).
fn lab_to_xyz([l, a, b]: [f64; 3]) -> [f64; 3] {
    let fy = (l + 16.0) / 116.0;
    let fx = fy + a / 500.0;
    let fz = fy - b / 200.0;
    let e = 6.0 / 29.0;
    let finv = |t: f64| {
        if t > e {
            t * t * t
        } else {
            3.0 * e * e * (t - 4.0 / 29.0)
        }
    };
    [D50[0] * finv(fx), D50[1] * finv(fy), D50[2] * finv(fz)]
}

/// An n-dimensional colour lookup table: `grid[i]` points on input `i` (the first input varies
/// slowest), 3 outputs per point, normalized to [0, 1].
struct Clut {
    grid: Vec<usize>,
    data: Vec<f64>,
    /// The data index step of one point along each input.
    strides: [usize; 3],
}

impl Clut {
    fn new(grid: Vec<usize>, data: Vec<f64>) -> Self {
        let mut strides = [0usize; 3];
        let mut stride = 3usize;
        for i in (0..grid.len()).rev() {
            strides[i] = stride;
            stride *= grid[i];
        }
        Self {
            grid,
            data,
            strides,
        }
    }

    /// N-linear interpolation at `x` (inputs in [0, 1]); Oxtrope's choice where ICC.1 leaves the
    /// interpolation open.
    fn eval(&self, x: &[f64]) -> [f64; 3] {
        let n = self.grid.len();
        let mut base = 0usize;
        let mut frac = [0.0f64; 3];
        let strides = &self.strides;
        let mut step = [0usize; 3];
        for i in 0..n {
            let last = self.grid[i] - 1;
            let pos = x[i].clamp(0.0, 1.0) * last as f64;
            let at = (pos.floor() as usize).min(last.saturating_sub(1));
            frac[i] = pos - at as f64;
            base += at * strides[i];
            step[i] = if last == 0 { 0 } else { strides[i] };
        }
        if n == 3 {
            return self.trilinear(base, frac, step);
        }
        self.nlinear(base, frac, step, n)
    }

    /// The general n-linear sum over the `2^n` corners.
    fn nlinear(&self, base: usize, frac: [f64; 3], step: [usize; 3], n: usize) -> [f64; 3] {
        let mut out = [0.0; 3];
        for corner in 0..(1usize << n) {
            let mut w = 1.0;
            let mut at = base;
            for i in 0..n {
                if corner >> i & 1 == 1 {
                    w *= frac[i];
                    at += step[i];
                } else {
                    w *= 1.0 - frac[i];
                }
            }
            if w != 0.0 {
                for (o, v) in out.iter_mut().zip(&self.data[at..at + 3]) {
                    *o += w * v;
                }
            }
        }
        out
    }
}

impl Clut {
    /// [`Clut::nlinear`] for 3 inputs, unrolled: the same weights in the same order (`w0 · w1 · w2`,
    /// `1 · w0` being `w0` exactly; input 0 the lowest corner bit) and the same sum order, so the
    /// same bits.
    #[inline]
    fn trilinear(&self, base: usize, f: [f64; 3], step: [usize; 3]) -> [f64; 3] {
        let g = [1.0 - f[0], 1.0 - f[1], 1.0 - f[2]];
        let mut out = [0.0; 3];
        for corner in 0..8usize {
            let pick = |i: usize| corner >> i & 1 == 1;
            let w = if pick(0) { f[0] } else { g[0] }
                * if pick(1) { f[1] } else { g[1] }
                * if pick(2) { f[2] } else { g[2] };
            if w != 0.0 {
                let at = base
                    + if pick(0) { step[0] } else { 0 }
                    + if pick(1) { step[1] } else { 0 }
                    + if pick(2) { step[2] } else { 0 };
                let v = &self.data[at..at + 3];
                out[0] += w * v[0];
                out[1] += w * v[1];
                out[2] += w * v[2];
            }
        }
        out
    }
}

/// A device-to-PCS table (`A2B0`/`A2B1`) of `n` inputs (1 or 3) and 3 outputs.
struct Lut {
    /// Input curves (`lutAtoBType` A curves; the input tables of `lut8Type`/`lut16Type`).
    input: Vec<Curve>,
    clut: Option<Clut>,
    /// `lutAtoBType` M curves and matrix (with its offsets), applied after the grid.
    m_curves: Option<Vec<Curve>>,
    matrix: Option<(Mat3, [f64; 3])>,
    /// Output curves (`lutAtoBType` B curves; the output tables).
    output: Vec<Curve>,
    /// A `lut16Type`, whose Lab output is in the legacy 16-bit encoding.
    legacy_lab: bool,
    /// The number of inputs (1 or 3).
    inputs: usize,
}

/// Up to `count` curves in sequence from `at` in `body`, each padded to 4 bytes (`lutAtoBType`).
fn curves_at(body: &[u8], at: usize, count: usize) -> Result<Vec<Curve>, String> {
    let mut out = Vec::with_capacity(count);
    let mut at = at;
    for _ in 0..count {
        let (c, len) = body
            .get(at..)
            .and_then(parse_curve)
            .ok_or("has a curve that cannot be read")?;
        out.push(c);
        at += len.div_ceil(4) * 4;
    }
    Ok(out)
}

/// A table of `n` 16-bit (or 8-bit) entries as a curve.
fn sampled(values: impl Iterator<Item = f64>) -> Curve {
    let t: Vec<f64> = values.collect();
    if t.len() < 2 {
        Curve::Gamma(1.0)
    } else {
        Curve::Table(t)
    }
}

impl Lut {
    fn parse(body: &[u8], inputs: usize) -> Result<Self, String> {
        let kind = body.get(..4).ok_or("is too short")?;
        let (n_in, n_out) = (
            usize::from(*body.get(8).ok_or("is too short")?),
            usize::from(*body.get(9).ok_or("is too short")?),
        );
        if n_in != inputs || n_out != 3 {
            return Err(format!(
                "has {n_in} inputs and {n_out} outputs, not {inputs} and 3"
            ));
        }
        match kind {
            b"mft1" | b"mft2" => Self::parse_legacy(body, kind == b"mft2", n_in),
            b"mAB " => Self::parse_ab(body, n_in),
            other => Err(format!(
                "is of type {:?}, which Oxtrope does not convert",
                String::from_utf8_lossy(other)
            )),
        }
    }

    /// `lut8Type` (`mft1`) and `lut16Type` (`mft2`): input tables, grid, output tables. Its matrix
    /// applies to XYZ input only, so a device-to-PCS table ignores it.
    fn parse_legacy(body: &[u8], wide: bool, n_in: usize) -> Result<Self, String> {
        let short = || "is too short".to_owned();
        let grid = usize::from(*body.get(10).ok_or_else(short)?);
        if grid < 2 {
            return Err("has a grid of fewer than 2 points".to_owned());
        }
        let (n, m, mut at, size) = if wide {
            let e = body.get(48..52).ok_or_else(short)?;
            let n = usize::from(u16::from_be_bytes([e[0], e[1]]));
            let m = usize::from(u16::from_be_bytes([e[2], e[3]]));
            (n, m, 52, 2)
        } else {
            (256, 256, 48, 1)
        };
        let value = |at: usize| -> Result<f64, String> {
            if wide {
                let b = body.get(at..at + 2).ok_or_else(short)?;
                Ok(f64::from(u16::from_be_bytes([b[0], b[1]])) / 65535.0)
            } else {
                Ok(f64::from(*body.get(at).ok_or_else(short)?) / 255.0)
            }
        };
        let read = |count: usize, at: &mut usize| -> Result<Vec<f64>, String> {
            let v = (0..count)
                .map(|i| value(*at + i * size))
                .collect::<Result<Vec<_>, _>>()?;
            *at += count * size;
            Ok(v)
        };
        let mut input = Vec::new();
        for _ in 0..n_in {
            input.push(sampled(read(n, &mut at)?.into_iter()));
        }
        let points = grid
            .checked_pow(n_in as u32)
            .ok_or("has too large a grid")?;
        let data = read(
            points.checked_mul(3).ok_or("has too large a grid")?,
            &mut at,
        )?;
        let mut output = Vec::new();
        for _ in 0..3 {
            output.push(sampled(read(m, &mut at)?.into_iter()));
        }
        Ok(Self {
            input,
            clut: Some(Clut::new(vec![grid; n_in], data)),
            m_curves: None,
            matrix: None,
            output,
            // `lut8Type` Lab is the 8-bit encoding (ICC.1 §10.10), `lut16Type` the legacy one.
            legacy_lab: wide,
            inputs: n_in,
        })
    }

    /// `lutAtoBType` (`mAB `): A curves → grid → M curves → matrix → B curves, each element but
    /// the B curves optional (an offset of 0).
    fn parse_ab(body: &[u8], n_in: usize) -> Result<Self, String> {
        let short = || "is too short".to_owned();
        let off = |i: usize| -> Result<usize, String> {
            Ok(be32(body.get(12 + 4 * i..16 + 4 * i).ok_or_else(short)?, 0) as usize)
        };
        let (b, matrix, m, clut, a) = (off(0)?, off(1)?, off(2)?, off(3)?, off(4)?);
        if b == 0 {
            return Err("has no B curves".to_owned());
        }
        let output = curves_at(body, b, 3)?;
        let input = if a == 0 {
            Vec::new()
        } else {
            curves_at(body, a, n_in)?
        };
        let m_curves = if m == 0 {
            None
        } else {
            Some(curves_at(body, m, 3)?)
        };
        let matrix = if matrix == 0 {
            None
        } else {
            body.get(matrix..matrix + 48).ok_or_else(short)?;
            let e = |i: usize| s15(body, matrix + 4 * i);
            Some((
                std::array::from_fn(|r| std::array::from_fn(|c| e(3 * r + c))),
                [e(9), e(10), e(11)],
            ))
        };
        let clut = if clut == 0 {
            None
        } else {
            let head = body.get(clut..clut + 20).ok_or_else(short)?;
            let grid: Vec<usize> = head[..n_in].iter().map(|&g| usize::from(g)).collect();
            if grid.iter().any(|&g| g < 2) {
                return Err("has a grid of fewer than 2 points".to_owned());
            }
            let precision = usize::from(head[16]);
            if !matches!(precision, 1 | 2) {
                return Err(format!("has a grid precision of {precision} bytes"));
            }
            let points: usize = grid.iter().product();
            let data = (0..points * 3)
                .map(|i| {
                    let at = clut + 20 + i * precision;
                    if precision == 2 {
                        let v = body.get(at..at + 2).ok_or_else(short)?;
                        Ok(f64::from(u16::from_be_bytes([v[0], v[1]])) / 65535.0)
                    } else {
                        Ok(f64::from(*body.get(at).ok_or_else(short)?) / 255.0)
                    }
                })
                .collect::<Result<Vec<_>, String>>()?;
            Some(Clut::new(grid, data))
        };
        if clut.is_none() && n_in != 3 {
            return Err("has no grid for a GRAY input".to_owned());
        }
        Ok(Self {
            input,
            clut,
            m_curves,
            matrix,
            output,
            legacy_lab: false,
            inputs: n_in,
        })
    }

    /// The normalized PCS value of device values `x` (each in [0, 1]).
    fn eval(&self, x: &[f64]) -> [f64; 3] {
        let mut v = [0.0; 3];
        for (i, xi) in x.iter().enumerate() {
            v[i] = self.input.get(i).map_or(*xi, |c| c.eval(*xi));
        }
        self.eval_after_input(v, x.len())
    }

    /// [`Self::eval`] from the input curves' values `v` (the first `n`).
    fn eval_after_input(&self, v: [f64; 3], n: usize) -> [f64; 3] {
        let mut v = match &self.clut {
            Some(c) => c.eval(&v[..n]),
            None => v,
        };
        if let Some(m) = &self.m_curves {
            for (vi, c) in v.iter_mut().zip(m) {
                *vi = c.eval(*vi);
            }
        }
        if let Some((m, offset)) = &self.matrix {
            let r = mul(m, v);
            v = std::array::from_fn(|i| (r[i] + offset[i]).clamp(0.0, 1.0));
        }
        for (vi, c) in v.iter_mut().zip(&self.output) {
            *vi = c.eval(*vi);
        }
        v
    }
}

/// The 8-bit codes the LUT-only equivalence check converts: every gray level and the 17³ lattice of
/// codes `round(i · 255 / 16)`, as opaque pixels.
pub(crate) fn equivalence_grid() -> ImagePixels {
    let level = |i: u32| (f64::from(i) * 255.0 / 16.0).round() as u8;
    let mut rgba: Vec<u8> = (0..=255u8).flat_map(|v| [v, v, v, 255]).collect();
    for r in 0..17 {
        for g in 0..17 {
            for b in 0..17 {
                rgba.extend([level(r), level(g), level(b), 255]);
            }
        }
    }
    ImagePixels {
        width: (rgba.len() / 4) as u32,
        height: 1,
        data: PixelData::Rgba8(rgba),
    }
}

/// Whether the conversion of a LUT-only profile leaves every code of [`equivalence_grid`] (gray
/// levels only for a GRAY profile) within one code (such a profile is equivalent to sRGB). A
/// profile Oxtrope does not convert is not.
pub(crate) fn lut_is_srgb(bytes: &[u8]) -> bool {
    let Ok(t) = Transform::of(&ColorSource::Icc(Arc::from(bytes))) else {
        return false;
    };
    let grid = equivalence_grid();
    let grid = match t.samples {
        Samples::Rgb => grid,
        Samples::Gray => {
            let PixelData::Rgba8(rgba) = &grid.data;
            ImagePixels {
                width: 256,
                height: 1,
                data: PixelData::Rgba8(rgba[..256 * 4].to_vec()),
            }
        }
    };
    let Ok(out) = t.apply(&grid) else {
        return false;
    };
    let (PixelData::Rgba8(a), PixelData::Rgba8(b)) = (&grid.data, &out.data);
    a.iter().zip(b).all(|(x, y)| x.abs_diff(*y) <= 1) && nodes_are_srgb(&t)
}

/// The most CLUT nodes the equivalence check evaluates; a larger grid is not judged equivalent
/// (it is converted, which is always right, at its cost).
const MAX_NODES: usize = 1 << 20;

/// Whether every CLUT node of a table profile is within one code of itself through the conversion
/// (checked besides the 8-bit grid): the device value of a node is the input curve inverted at the
/// node's position (bisection; a position no device value reaches is skipped), compared in `f64`
/// before rounding. A table without a grid is judged by the 8-bit grid alone.
fn nodes_are_srgb(t: &Transform) -> bool {
    let Stage::Table { lut, pcs } = &t.stage else {
        return true;
    };
    let Some(clut) = &lut.clut else {
        return true;
    };
    let n = lut.inputs;
    if clut.grid.iter().product::<usize>() > MAX_NODES {
        return false;
    }
    // Per input, the device values of its node positions (`None`: not reached).
    let axes: Vec<Vec<Option<f64>>> = (0..n)
        .map(|i| {
            let g = clut.grid[i];
            (0..g)
                .map(|k| {
                    let p = k as f64 / (g - 1) as f64;
                    match lut.input.get(i) {
                        None => Some(p),
                        Some(c) => invert_curve(c, p),
                    }
                })
                .collect()
        })
        .collect();
    let mut index = vec![0usize; n];
    loop {
        let device: Option<Vec<f64>> = (0..n).map(|i| axes[i][index[i]]).collect();
        if let Some(x) = device {
            let xyz = pcs.to_xyz(lut.eval(&x));
            let out = mul(&t.to_srgb, xyz).map(|v| srgb_encode(v.clamp(0.0, 1.0)) * 255.0);
            let want = |c: usize| x[if n == 1 { 0 } else { c }] * 255.0;
            if (0..3).any(|c| (out[c] - want(c)).abs() > 1.0) {
                return false;
            }
        }
        // The next node, the last input fastest.
        let mut i = n;
        loop {
            if i == 0 {
                return true;
            }
            i -= 1;
            index[i] += 1;
            if index[i] < clut.grid[i] {
                break;
            }
            index[i] = 0;
        }
    }
}

/// The device value in [0, 1] a monotonic curve maps to `y`, by bisection; `None` when `y` lies
/// outside the curve's range by more than 1e-9.
fn invert_curve(c: &Curve, y: f64) -> Option<f64> {
    let (lo, hi) = (c.eval(0.0), c.eval(1.0));
    let rising = hi >= lo;
    if y < lo.min(hi) - 1e-9 || y > lo.max(hi) + 1e-9 {
        return None;
    }
    let (mut a, mut b) = (0.0f64, 1.0f64);
    for _ in 0..60 {
        let m = 0.5 * (a + b);
        if (c.eval(m) < y) == rising {
            a = m;
        } else {
            b = m;
        }
    }
    Some(0.5 * (a + b))
}

#[cfg(test)]
mod tests {
    //! Spec cases of the conversion: expected values computed here in `f64` from the ICC model
    //! (device → PCS by the profile, PCS → sRGB by the inverse sRGB matrix and curve), within one
    //! 8-bit code of the colour engine's.
    use super::*;
    use crate::color::ColorSource;

    /// sRGB's colorants adapted to the D50 PCS (Bradford), columns R, G, B as rows here.
    const SRGB_D50: [[f64; 3]; 3] = [
        [0.436_074_7, 0.222_504_5, 0.013_932_2],
        [0.385_064_9, 0.716_878_6, 0.097_104_5],
        [0.143_080_4, 0.060_616_9, 0.714_173_3],
    ];
    /// The test fixture's wide colorants (testdata/orient/make.py `OTHER`).
    const WIDE_D50: [[f64; 3]; 3] = [
        [0.5151, 0.2412, -0.0011],
        [0.2920, 0.6922, 0.0419],
        [0.1571, 0.0666, 0.7841],
    ];

    fn s15(v: f64) -> [u8; 4] {
        ((v * 65536.0).round() as i32).to_be_bytes()
    }

    fn xyz_tag(v: [f64; 3]) -> Vec<u8> {
        let mut b = b"XYZ \0\0\0\0".to_vec();
        for x in v {
            b.extend(s15(x));
        }
        b
    }

    fn para(p: &[f64]) -> Vec<u8> {
        let kind: u16 = match p.len() {
            1 => 0,
            3 => 1,
            4 => 2,
            5 => 3,
            7 => 4,
            _ => unreachable!(),
        };
        let mut b = b"para\0\0\0\0".to_vec();
        b.extend(kind.to_be_bytes());
        b.extend([0, 0]);
        for &x in p {
            b.extend(s15(x));
        }
        b
    }

    const SRGB_PARA: [f64; 5] = [2.4, 1.0 / 1.055, 0.055 / 1.055, 1.0 / 12.92, 0.04045];

    /// A v4 profile of data colour space `space` and PCS `XYZ ` with `tags` (Oxtrope's own
    /// bytes), the D50 media white point added.
    fn profile(space: &[u8; 4], tags: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let mut tags: Vec<(&[u8; 4], Vec<u8>)> = tags.to_vec();
        tags.push((b"wtpt", xyz_tag([0.9642, 1.0, 0.8249])));
        let mut header = vec![0u8; 128];
        header[8..12].copy_from_slice(&0x0430_0000u32.to_be_bytes());
        header[12..16].copy_from_slice(b"mntr");
        header[16..20].copy_from_slice(space);
        header[20..24].copy_from_slice(b"XYZ ");
        header[36..40].copy_from_slice(b"acsp");
        header[68..80].copy_from_slice(&[s15(0.9642), s15(1.0), s15(0.8249)].concat());
        let mut table = (tags.len() as u32).to_be_bytes().to_vec();
        let mut data: Vec<u8> = Vec::new();
        let base = 128 + 4 + 12 * tags.len();
        for (sig, body) in &tags {
            while !(base + data.len()).is_multiple_of(4) {
                data.push(0);
            }
            table.extend(*sig);
            table.extend(((base + data.len()) as u32).to_be_bytes());
            table.extend((body.len() as u32).to_be_bytes());
            data.extend(body);
        }
        let mut out = header;
        out.extend(table);
        out.extend(data);
        let len = out.len() as u32;
        out[..4].copy_from_slice(&len.to_be_bytes());
        out
    }

    fn matrix_trc(colorants: [[f64; 3]; 3], trc: &[u8]) -> Vec<u8> {
        profile(
            b"RGB ",
            &[
                (b"rXYZ", xyz_tag(colorants[0])),
                (b"gXYZ", xyz_tag(colorants[1])),
                (b"bXYZ", xyz_tag(colorants[2])),
                (b"rTRC", trc.to_vec()),
                (b"gTRC", trc.to_vec()),
                (b"bTRC", trc.to_vec()),
            ],
        )
    }

    fn srgb_decode(v: f64) -> f64 {
        if v <= 0.04045 {
            v / 12.92
        } else {
            ((v + 0.055) / 1.055).powf(2.4)
        }
    }

    fn srgb_encode(y: f64) -> f64 {
        if y <= 0.003_130_8 {
            12.92 * y
        } else {
            1.055 * y.powf(1.0 / 2.4) - 0.055
        }
    }

    fn inverse(m: [[f64; 3]; 3]) -> [[f64; 3]; 3] {
        let [[a, b, c], [d, e, f], [g, h, i]] = m;
        let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
        [
            [
                (e * i - f * h) / det,
                (c * h - b * i) / det,
                (b * f - c * e) / det,
            ],
            [
                (f * g - d * i) / det,
                (a * i - c * g) / det,
                (c * d - a * f) / det,
            ],
            [
                (d * h - e * g) / det,
                (b * g - a * h) / det,
                (a * e - b * d) / det,
            ],
        ]
    }

    /// Linear RGB of colorants `c` (rows R, G, B: XYZ) → XYZ.
    fn to_xyz(c: [[f64; 3]; 3], rgb: [f64; 3]) -> [f64; 3] {
        std::array::from_fn(|k| (0..3).map(|j| c[j][k] * rgb[j]).sum())
    }

    /// D50 XYZ → the sRGB code (clipped, rounded).
    fn srgb_code(xyz: [f64; 3]) -> [u8; 3] {
        let m = inverse(SRGB_D50);
        std::array::from_fn(|k| {
            let lin: f64 = (0..3).map(|j| m[j][k] * xyz[j]).sum();
            (srgb_encode(lin.clamp(0.0, 1.0)) * 255.0).round() as u8
        })
    }

    fn image(px: &[[u8; 4]]) -> ImagePixels {
        ImagePixels {
            width: px.len() as u32,
            height: 1,
            data: PixelData::Rgba8(px.concat()),
        }
    }

    /// The pool of the row-split conversions under test: more workers than this machine may have.
    static POOL: LazyLock<rayon::ThreadPool> = LazyLock::new(|| {
        rayon::ThreadPoolBuilder::new()
            .num_threads(4)
            .build()
            .unwrap()
    });

    /// `px` converted on the calling thread; every case checks that the rows on a pool, one pixel
    /// per job here, give the same bytes.
    fn converted(color: &ImageColor, px: &[[u8; 4]]) -> Vec<[u8; 4]> {
        let got = match to_srgb(&image(px), color) {
            Converted::Pixels(p) => {
                let PixelData::Rgba8(rgba) = p.data;
                rgba.as_chunks::<4>().0.to_vec()
            }
            other => panic!("not converted: {other:?}"),
        };
        let column = ImagePixels {
            width: 1,
            height: px.len() as u32,
            data: PixelData::Rgba8(px.concat()),
        };
        match convert(&column, color, Some((&POOL, 1))) {
            Converted::Pixels(p) => {
                let PixelData::Rgba8(rgba) = p.data;
                assert_eq!(rgba, got.concat(), "rows on the pool");
            }
            other => panic!("not converted on the pool: {other:?}"),
        }
        got
    }

    fn color(source: ColorSource) -> ImageColor {
        ImageColor {
            source: Some(source),
            not_srgb: Some("test".to_owned()),
        }
    }

    /// A sample of codes: the gray ramp's ends and middle, primaries, and mixed colours.
    fn samples() -> Vec<[u8; 4]> {
        let mut v = vec![
            [0, 0, 0, 255],
            [255, 255, 255, 255],
            [128, 128, 128, 255],
            [255, 0, 0, 255],
            [0, 255, 0, 255],
            [0, 0, 255, 255],
            [220, 40, 40, 255],
            [40, 200, 60, 200],
            [40, 60, 220, 0],
            [3, 7, 250, 17],
        ];
        for i in 0..32u8 {
            v.push([i * 8, 255 - i * 7, i.wrapping_mul(37), 255 - i]);
        }
        v
    }

    /// Within one code: a matrix/TRC conversion is evaluated per sample.
    fn assert_within_one(got: &[[u8; 4]], want: &[[u8; 4]], what: &str) {
        assert_within(got, want, 1, what);
    }

    /// Within `tol` codes; alpha exact.
    fn assert_within(got: &[[u8; 4]], want: &[[u8; 4]], tol: u8, what: &str) {
        assert_eq!(got.len(), want.len());
        for (g, w) in got.iter().zip(want) {
            assert_eq!(g[3], w[3], "{what}: alpha passes through ({g:?} vs {w:?})");
            for c in 0..3 {
                assert!(g[c].abs_diff(w[c]) <= tol, "{what}: {g:?} vs {w:?}");
            }
        }
    }

    /// A table profile is evaluated per pixel too: its 2-point grid of a linear map is exact under
    /// n-linear interpolation, its 4096-entry input curves within a code.
    const LUT_TOLERANCE: u8 = 1;

    /// [`samples`] and every 5th code on each axis (52³ colours), out-of-gamut ones included.
    fn lattice() -> Vec<[u8; 4]> {
        let mut px = samples();
        for r in (0..=255u8).step_by(5) {
            for g in (0..=255u8).step_by(5) {
                for b in (0..=255u8).step_by(5) {
                    px.push([r, g, b, 255]);
                }
            }
        }
        px
    }

    /// A matrix/TRC profile: device → XYZ by its colorants and curves, then to sRGB.
    #[test]
    fn a_matrix_trc_profile_converts_through_the_d50_pcs() {
        let p = matrix_trc(WIDE_D50, &para(&SRGB_PARA));
        let px = lattice();
        let want: Vec<[u8; 4]> = px
            .iter()
            .map(|&[r, g, b, a]| {
                let lin = [r, g, b].map(|v| srgb_decode(f64::from(v) / 255.0));
                let [r, g, b] = srgb_code(to_xyz(WIDE_D50, lin));
                [r, g, b, a]
            })
            .collect();
        let got = converted(&color(ColorSource::Icc(Arc::from(p))), &px);
        assert_within_one(&got, &want, "matrix/TRC");
        // Saturated red lies outside sRGB: clipped per channel.
        assert_eq!(got[3][1..3], [0, 0]);
    }

    /// A GRAY profile (`kTRC` gamma 1): linear gray → the sRGB curve, the same on every channel.
    #[test]
    fn a_gray_profile_converts_gray_samples_and_refuses_colour_ones() {
        let p = Arc::<[u8]>::from(profile(b"GRAY", &[(b"kTRC", para(&[1.0]))]));
        let px: Vec<[u8; 4]> = (0..=255u8).step_by(5).map(|v| [v, v, v, 255 - v]).collect();
        let want: Vec<[u8; 4]> = px
            .iter()
            .map(|&[v, _, _, a]| {
                let s = (srgb_encode(f64::from(v) / 255.0) * 255.0).round() as u8;
                [s, s, s, a]
            })
            .collect();
        let c = color(ColorSource::Icc(Arc::clone(&p)));
        assert_within_one(&converted(&c, &px), &want, "GRAY");
        assert_eq!(
            to_srgb(&image(&[[1, 2, 3, 255]]), &c),
            Converted::NotConverted("its GRAY profile is on colour samples".to_owned())
        );
    }

    /// PNG `gAMA` alone (a power `1 / gAMA`) and with `cHRM` (Display P3 primaries).
    #[test]
    fn png_gama_and_chrm_convert_as_the_profile_they_describe() {
        let px = samples();
        // gAMA 100000: linear samples.
        let linear = color(ColorSource::PngGamaChrm {
            gama: Some(100_000),
            chrm: None,
        });
        let want: Vec<[u8; 4]> = px
            .iter()
            .map(|&[r, g, b, a]| {
                let e = |v: u8| (srgb_encode(f64::from(v) / 255.0) * 255.0).round() as u8;
                [e(r), e(g), e(b), a]
            })
            .collect();
        assert_within_one(&converted(&linear, &px), &want, "gAMA 100000");
        // gAMA 45455 (the sRGB curve) with Display P3 chromaticities = cICP 12/13.
        let chrm = color(ColorSource::PngGamaChrm {
            gama: Some(45455),
            chrm: Some([31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000]),
        });
        let cicp = color(ColorSource::Cicp([12, 13, 0, 1]));
        let p3 = p3_reference(&px);
        assert_within_one(&converted(&chrm, &px), &p3, "cHRM P3");
        assert_within_one(&converted(&cicp, &px), &p3, "cICP P3");
    }

    /// Display P3 (D65 white, sRGB curve) to sRGB in `f64`: both share the white, so the linear
    /// map is `M_srgb⁻¹ · M_p3` with the D65 primaries matrices (the D50 adaptation cancels).
    fn p3_reference(px: &[[u8; 4]]) -> Vec<[u8; 4]> {
        fn rgb_to_xyz(white: [f64; 2], prims: [[f64; 2]; 3]) -> [[f64; 3]; 3] {
            let xyz = |[x, y]: [f64; 2]| [x / y, 1.0, (1.0 - x - y) / y];
            let p = prims.map(xyz);
            let w = xyz(white);
            // Solve S so that Σ S_j p_j = w.
            let s = {
                let m = inverse(p);
                std::array::from_fn::<f64, 3, _>(|k| (0..3).map(|j| m[j][k] * w[j]).sum())
            };
            std::array::from_fn(|j| p[j].map(|v| v * s[j]))
        }
        let d65 = [0.3127, 0.3290];
        let p3 = rgb_to_xyz(d65, [[0.680, 0.320], [0.265, 0.690], [0.150, 0.060]]);
        let srgb = inverse(rgb_to_xyz(d65, [[0.64, 0.33], [0.30, 0.60], [0.15, 0.06]]));
        px.iter()
            .map(|&[r, g, b, a]| {
                let lin = [r, g, b].map(|v| srgb_decode(f64::from(v) / 255.0));
                let xyz = to_xyz(p3, lin);
                let out: [u8; 3] = std::array::from_fn(|k| {
                    let l: f64 = (0..3).map(|j| srgb[j][k] * xyz[j]).sum();
                    (srgb_encode(l.clamp(0.0, 1.0)) * 255.0).round() as u8
                });
                [out[0], out[1], out[2], a]
            })
            .collect()
    }

    /// A `lut16Type` (`mft2`) A2B table of an RGB → XYZ profile: input curves `curve` (4096
    /// entries), a 2-point grid holding the linear map of colorants `c` (exact under trilinear
    /// interpolation), identity output curves. PCS XYZ in `lut16Type`: 1.0 = 0x8000.
    fn mft2(c: [[f64; 3]; 3], curve: impl Fn(f64) -> f64) -> Vec<u8> {
        let mut b = b"mft2\0\0\0\0".to_vec();
        b.extend([3, 3, 2, 0]);
        for v in [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0] {
            b.extend(s15(v));
        }
        let n = 4096u16;
        b.extend(n.to_be_bytes());
        b.extend(2u16.to_be_bytes());
        for _ in 0..3 {
            for i in 0..n {
                let y = curve(f64::from(i) / f64::from(n - 1));
                b.extend(((y * 65535.0).round() as u16).to_be_bytes());
            }
        }
        for r in 0..2 {
            for g in 0..2 {
                for bl in 0..2 {
                    let xyz = to_xyz(c, [f64::from(r), f64::from(g), f64::from(bl)]);
                    for v in xyz {
                        b.extend(((v * 32768.0).round().clamp(0.0, 65535.0) as u16).to_be_bytes());
                    }
                }
            }
        }
        for _ in 0..3 {
            b.extend(0u16.to_be_bytes());
            b.extend(65535u16.to_be_bytes());
        }
        b
    }

    /// A LUT-only profile: no matrix/TRC tags, an `A2B0` table. One that reproduces sRGB is equivalent to sRGB
    /// (a no-op); one of wider colorants converts by its table.
    #[test]
    fn lut_only_profiles_convert_by_their_table_and_an_srgb_one_is_a_no_op() {
        // `lut16Type` XYZ has no negative values: the wide colorants with red's Z at 0.
        let mut wide = WIDE_D50;
        wide[0][2] = 0.0;
        let srgb_lut = profile(b"RGB ", &[(b"A2B0", mft2(SRGB_D50, srgb_decode))]);
        assert!(lut_is_srgb(&srgb_lut));
        let decoded = ImageColor::of_icc(Some(srgb_lut));
        assert_eq!(decoded, ImageColor::default());

        let wide_lut = profile(b"RGB ", &[(b"A2B0", mft2(wide, srgb_decode))]);
        assert!(!lut_is_srgb(&wide_lut));
        let decoded = ImageColor::of_icc(Some(wide_lut.clone()));
        assert_eq!(decoded.icc(), Some(&wide_lut[..]));
        let px = lattice();
        let want: Vec<[u8; 4]> = px
            .iter()
            .map(|&[r, g, b, a]| {
                let lin = [r, g, b].map(|v| srgb_decode(f64::from(v) / 255.0));
                let [r, g, b] = srgb_code(to_xyz(wide, lin));
                [r, g, b, a]
            })
            .collect();
        assert_within(&converted(&decoded, &px), &want, LUT_TOLERANCE, "LUT-only");
    }

    /// A table whose 8-bit grid passes but which moves a CLUT node lying between the grid's codes
    /// is not equivalent (the node check), and is converted.
    #[test]
    fn a_table_that_moves_a_node_between_the_grid_codes_is_not_srgb() {
        // Identity A curves, a 33³ grid of the sRGB decode of each node's device position (linear
        // RGB, 16-bit), the sRGB colorants to XYZ. The 8-bit grid's lattice codes sit within 0.07
        // node of even nodes, so node (1, 3, 5) never reaches them nor the gray levels.
        let id = para(&[1.0]);
        let k = 32768.0 / 65535.0;
        let m: [[f64; 3]; 3] = std::array::from_fn(|i| std::array::from_fn(|j| SRGB_D50[j][i] * k));
        let table = |moved: f64| {
            let mut data = Vec::new();
            for r in 0..33 {
                for g in 0..33 {
                    for b in 0..33 {
                        for (c, v) in [r, g, b].into_iter().enumerate() {
                            let mut lin = srgb_decode(f64::from(v) / 32.0);
                            if (r, g, b) == (1, 3, 5) && c == 0 {
                                lin += moved;
                            }
                            data.push((lin * 65535.0).round() as u16);
                        }
                    }
                }
            }
            let ids = [id.clone(), id.clone(), id.clone()];
            profile(
                b"RGB ",
                &[(
                    b"A2B0",
                    mab(
                        3,
                        &ids,
                        Some((m, [0.0; 3])),
                        Some(&ids),
                        Some((vec![33; 3], data)),
                        Some(&ids),
                    ),
                )],
            )
        };
        assert!(lut_is_srgb(&table(0.0)));
        let moved = table(0.02);
        let t = Transform::of(&ColorSource::Icc(Arc::from(moved.as_slice()))).unwrap();
        let grid = equivalence_grid();
        let out = t.apply(&grid).unwrap();
        let (PixelData::Rgba8(a), PixelData::Rgba8(b)) = (&grid.data, &out.data);
        assert!(
            a.iter().zip(b).all(|(x, y)| x.abs_diff(*y) <= 1),
            "the 8-bit grid passes"
        );
        assert!(!lut_is_srgb(&moved), "the node check refuses it");
    }

    /// A `lutAtoBType` (`mAB `) of `n_in` inputs: offsets of B curves, matrix, M curves, grid and A
    /// curves, each element given here or absent.
    fn mab(
        n_in: u8,
        b: &[Vec<u8>],
        matrix: Option<([[f64; 3]; 3], [f64; 3])>,
        m: Option<&[Vec<u8>]>,
        clut: Option<(Vec<u8>, Vec<u16>)>,
        a: Option<&[Vec<u8>]>,
    ) -> Vec<u8> {
        fn pad(v: &mut Vec<u8>) {
            while !v.len().is_multiple_of(4) {
                v.push(0);
            }
        }
        let mut out = b"mAB \0\0\0\0".to_vec();
        out.extend([n_in, 3, 0, 0]);
        out.extend([0u8; 20]);
        let mut offsets = [0u32; 5];
        let curves = |out: &mut Vec<u8>, cs: &[Vec<u8>]| {
            for c in cs {
                out.extend(c);
                pad(out);
            }
        };
        offsets[0] = out.len() as u32;
        curves(&mut out, b);
        if let Some((mm, off)) = matrix {
            offsets[1] = out.len() as u32;
            for row in mm {
                for v in row {
                    out.extend(s15(v));
                }
            }
            for v in off {
                out.extend(s15(v));
            }
        }
        if let Some(cs) = m {
            offsets[2] = out.len() as u32;
            curves(&mut out, cs);
        }
        if let Some((grid, data)) = clut {
            offsets[3] = out.len() as u32;
            let mut g = [0u8; 16];
            g[..grid.len()].copy_from_slice(&grid);
            out.extend(g);
            out.extend([2, 0, 0, 0]);
            for v in data {
                out.extend(v.to_be_bytes());
            }
            pad(&mut out);
        }
        if let Some(cs) = a {
            offsets[4] = out.len() as u32;
            curves(&mut out, cs);
        }
        for (i, o) in offsets.iter().enumerate() {
            out[12 + 4 * i..16 + 4 * i].copy_from_slice(&o.to_be_bytes());
        }
        out
    }

    fn with_pcs(mut p: Vec<u8>, pcs: &[u8; 4]) -> Vec<u8> {
        p[20..24].copy_from_slice(pcs);
        p
    }

    /// `lutAtoBType`: M curves and matrix to XYZ (no grid), and a GRAY grid to Lab (v4 encoding).
    #[test]
    fn lut_a_to_b_tables_with_a_matrix_or_a_lab_grid_convert() {
        let id = para(&[1.0]);
        // XYZ normalized = colorants × linear / (65535 / 32768).
        let k = 32768.0 / 65535.0;
        let m: [[f64; 3]; 3] = std::array::from_fn(|i| std::array::from_fn(|j| WIDE_D50[j][i] * k));
        let t = mab(
            3,
            &[id.clone(), id.clone(), id.clone()],
            Some((m, [0.0; 3])),
            Some(&[para(&SRGB_PARA), para(&SRGB_PARA), para(&SRGB_PARA)]),
            None,
            None,
        );
        let p = profile(b"RGB ", &[(b"A2B0", t)]);
        let px = lattice();
        let want: Vec<[u8; 4]> = px
            .iter()
            .map(|&[r, g, b, a]| {
                let lin = [r, g, b].map(|v| srgb_decode(f64::from(v) / 255.0));
                let xyz = to_xyz(WIDE_D50, lin);
                // The matrix output is clipped to [0, 1] (normalized) before the B curves.
                let xyz = xyz.map(|v| (v * k).clamp(0.0, 1.0) / k);
                let [r, g, b] = srgb_code(xyz);
                [r, g, b, a]
            })
            .collect();
        assert_within_one(
            &converted(&color(ColorSource::Icc(Arc::from(p))), &px),
            &want,
            "mAB matrix",
        );

        // GRAY → Lab: 255 grid points holding the Lab of the sRGB gray at each point (a, b = 0).
        let lab_l = |v: f64| {
            let y = srgb_decode(v);
            let f = if y > (6.0f64 / 29.0).powi(3) {
                y.cbrt()
            } else {
                y / (3.0 * (6.0f64 / 29.0).powi(2)) + 4.0 / 29.0
            };
            116.0 * f - 16.0
        };
        let ab = (128.0 / 255.0 * 65535.0f64).round() as u16;
        let data: Vec<u16> = (0..255)
            .flat_map(|i| {
                [
                    ((lab_l(f64::from(i) / 254.0) / 100.0) * 65535.0).round() as u16,
                    ab,
                    ab,
                ]
            })
            .collect();
        let t = mab(
            1,
            &[id.clone(), id.clone(), id],
            None,
            None,
            Some((vec![255], data)),
            None,
        );
        let p = with_pcs(profile(b"GRAY", &[(b"A2B0", t)]), b"Lab ");
        let px: Vec<[u8; 4]> = (0..=255u8).map(|v| [v, v, v, 255]).collect();
        assert_within_one(
            &converted(&color(ColorSource::Icc(Arc::from(p))), &px),
            &px,
            "GRAY Lab grid",
        );
    }

    /// The intent: `A2B1` over `A2B0`; a profile with matrix/TRC tags converts by them, its table
    /// unused (the tags also decide its equivalence: one rule for both).
    #[test]
    fn the_relative_colorimetric_table_wins_and_matrix_trc_tags_win_over_a_table() {
        let px = samples();
        let both = profile(
            b"RGB ",
            &[
                (b"A2B0", mft2(WIDE_D50, srgb_decode)),
                (b"A2B1", mft2(SRGB_D50, srgb_decode)),
            ],
        );
        let c = color(ColorSource::Icc(Arc::from(both)));
        assert_within(&converted(&c, &px), &px, LUT_TOLERANCE, "A2B1");
        let tags = |table: bool| {
            let mut t: Vec<(&[u8; 4], Vec<u8>)> = vec![
                (b"rXYZ", xyz_tag(WIDE_D50[0])),
                (b"gXYZ", xyz_tag(WIDE_D50[1])),
                (b"bXYZ", xyz_tag(WIDE_D50[2])),
                (b"rTRC", para(&SRGB_PARA)),
                (b"gTRC", para(&SRGB_PARA)),
                (b"bTRC", para(&SRGB_PARA)),
            ];
            if table {
                t.push((b"A2B0", mft2(SRGB_D50, srgb_decode)));
            }
            profile(b"RGB ", &t)
        };
        let with_table = converted(&color(ColorSource::Icc(Arc::from(tags(true)))), &px);
        let matrix_only = converted(&color(ColorSource::Icc(Arc::from(tags(false)))), &px);
        assert_eq!(with_table, matrix_only);
        assert_ne!(with_table, px);
    }

    /// `para` function types 1, 2 and 4 (ICC.1 §10.18) as tone curves of a matrix/TRC profile,
    /// against the formulas evaluated here.
    #[test]
    fn parametric_curve_types_1_2_and_4_convert() {
        let px = lattice();
        type Formula = fn(f64) -> f64;
        let cases: [(&[f64], Formula); 3] = [
            // Type 1: (a·x + b)^g for x ≥ −b/a, else 0.
            (&[2.2, 0.95, 0.05], |x: f64| {
                if x >= -0.05 / 0.95 {
                    (0.95 * x + 0.05).powf(2.2)
                } else {
                    0.0
                }
            }),
            // Type 2: (a·x + b)^g + c for x ≥ −b/a, else c.
            (&[2.0, 0.9, 0.0, 0.05], |x: f64| (0.9 * x).powf(2.0) + 0.05),
            // Type 4: (a·x + b)^g + e for x ≥ d, else c·x + f: sRGB's with offsets.
            (
                &[
                    2.4,
                    1.0 / 1.055,
                    0.055 / 1.055,
                    1.0 / 12.92,
                    0.04045,
                    0.01,
                    0.002,
                ],
                |x: f64| {
                    if x >= 0.04045 {
                        ((x + 0.055) / 1.055).powf(2.4) + 0.01
                    } else {
                        x / 12.92 + 0.002
                    }
                },
            ),
        ];
        for (p, f) in cases {
            // The s15Fixed16 parameters as stored.
            let c = color(ColorSource::Icc(Arc::from(matrix_trc(WIDE_D50, &para(p)))));
            let want: Vec<[u8; 4]> = px
                .iter()
                .map(|&[r, g, b, a]| {
                    // A curve's output is clipped to [0, 1] (ICC.1 §10.18).
                    let lin = [r, g, b].map(|v| f(f64::from(v) / 255.0).clamp(0.0, 1.0));
                    let [r, g, b] = srgb_code(to_xyz(WIDE_D50, lin));
                    [r, g, b, a]
                })
                .collect();
            assert_within(&converted(&c, &px), &want, 1, &format!("para {p:?}"));
        }
    }

    fn xyz_to_lab(xyz: [f64; 3]) -> [f64; 3] {
        let f = |t: f64| {
            let e = 6.0 / 29.0;
            if t > e * e * e {
                t.cbrt()
            } else {
                t / (3.0 * e * e) + 4.0 / 29.0
            }
        };
        let [fx, fy, fz] = [f(xyz[0] / 0.9642), f(xyz[1]), f(xyz[2] / 0.8249)];
        [116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)]
    }

    fn lab_to_xyz_ref([l, a, b]: [f64; 3]) -> [f64; 3] {
        let fy = (l + 16.0) / 116.0;
        let e = 6.0 / 29.0;
        let g = |t: f64| {
            if t > e {
                t * t * t
            } else {
                3.0 * e * e * (t - 4.0 / 29.0)
            }
        };
        [
            0.9642 * g(fy + a / 500.0),
            g(fy),
            0.8249 * g(fy - b / 200.0),
        ]
    }

    /// The Lab of each node of a `grid`³ table of sRGB, quantized in the table's encoding, and the
    /// table (`mft1`: the 8-bit Lab encoding; `mft2`: the legacy 16-bit one, L 100 at 0xFF00).
    fn lab_table(wide: bool, grid: usize) -> (Vec<u8>, Vec<[f64; 3]>) {
        let mut b = if wide {
            b"mft2\0\0\0\0".to_vec()
        } else {
            b"mft1\0\0\0\0".to_vec()
        };
        b.extend([3, 3, grid as u8, 0]);
        for v in [1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0] {
            b.extend(s15(v));
        }
        let ramp = |b: &mut Vec<u8>| {
            for c in 0..256u32 {
                if wide {
                    b.extend(((c * 257) as u16).to_be_bytes());
                } else {
                    b.push(c as u8);
                }
            }
        };
        if wide {
            b.extend(256u16.to_be_bytes());
            b.extend(256u16.to_be_bytes());
        }
        for _ in 0..3 {
            ramp(&mut b);
        }
        let mut stored = Vec::new();
        for r in 0..grid {
            for g in 0..grid {
                for bl in 0..grid {
                    let rgb = [r, g, bl].map(|k| srgb_decode(k as f64 / (grid - 1) as f64));
                    let [l, a, bb] = xyz_to_lab(to_xyz(SRGB_D50, rgb));
                    let q = if wide {
                        let e = [
                            l * 65280.0 / 100.0,
                            (a + 128.0) * 256.0,
                            (bb + 128.0) * 256.0,
                        ]
                        .map(|v| v.round().clamp(0.0, 65535.0));
                        for v in e {
                            b.extend((v as u16).to_be_bytes());
                        }
                        [
                            e[0] * 100.0 / 65280.0,
                            e[1] / 256.0 - 128.0,
                            e[2] / 256.0 - 128.0,
                        ]
                    } else {
                        let e = [l * 255.0 / 100.0, a + 128.0, bb + 128.0]
                            .map(|v| v.round().clamp(0.0, 255.0));
                        b.extend(e.map(|v| v as u8));
                        [e[0] * 100.0 / 255.0, e[1] - 128.0, e[2] - 128.0]
                    };
                    stored.push(q);
                }
            }
        }
        for _ in 0..3 {
            ramp(&mut b);
        }
        (b, stored)
    }

    /// ICC.1 §10.10/§10.11: a Lab-PCS `lut8Type` reads the 8-bit Lab encoding, a `lut16Type` the
    /// legacy 16-bit one; an 18-point grid of non-linear values, sampled at its nodes, against the
    /// stored Lab decoded here.
    #[test]
    fn lab_tables_read_their_own_encodings() {
        let grid = 18;
        for wide in [false, true] {
            let (table, stored) = lab_table(wide, grid);
            let p = with_pcs(profile(b"RGB ", &[(b"A2B0", table)]), b"Lab ");
            let c = color(ColorSource::Icc(Arc::from(p)));
            let mut px = Vec::new();
            let mut want = Vec::new();
            for r in (0..grid).step_by(2) {
                for g in (0..grid).step_by(3) {
                    for b in 0..grid {
                        let code = |k: usize| (k * 255 / (grid - 1)) as u8;
                        px.push([code(r), code(g), code(b), 255]);
                        let [x, y, z] =
                            srgb_code(lab_to_xyz_ref(stored[(r * grid + g) * grid + b]));
                        want.push([x, y, z, 255]);
                    }
                }
            }
            assert_within(
                &converted(&c, &px),
                &want,
                1,
                if wide { "mft2 Lab" } else { "mft1 Lab" },
            );
        }
    }

    /// A table body cut at every length is never a panic, and short of its last padding bytes never
    /// converts (ICC.1: a tag whose data does not fit is unreadable).
    #[test]
    fn a_truncated_table_is_not_converted_and_never_panics() {
        let curve = para(&SRGB_PARA);
        let grid = (
            vec![3u8, 3, 3],
            (0..81u16).map(|i| i * 800).collect::<Vec<_>>(),
        );
        let ab = mab(
            3,
            &[curve.clone(), curve.clone(), curve.clone()],
            Some((SRGB_D50, [0.0; 3])),
            Some(&[curve.clone(), curve.clone(), curve.clone()]),
            Some(grid),
            Some(&[curve.clone(), curve.clone(), curve]),
        );
        let px = samples();
        for (name, body) in [
            ("mft1", lab_table(false, 3).0),
            ("mft2", lab_table(true, 3).0),
            ("mAB", ab),
        ] {
            for len in 0..body.len() {
                let p = profile(b"RGB ", &[(b"A2B0", body[..len].to_vec())]);
                let got = to_srgb(&image(&px), &color(ColorSource::Icc(Arc::from(p))));
                if len + 3 < body.len() {
                    assert!(
                        matches!(got, Converted::NotConverted(_)),
                        "{name} cut at {len}"
                    );
                }
            }
        }
    }

    /// The table path's per-code input tables and the stored strides give the same bytes as
    /// evaluating the table per pixel from the device value.
    #[test]
    fn the_table_path_is_the_per_pixel_evaluation_byte_for_byte() {
        let curve = para(&[2.2]);
        let grid = (
            vec![3u8, 4, 5],
            (0..180u32)
                .map(|i| (i * 7919 % 65535) as u16)
                .collect::<Vec<_>>(),
        );
        let ab = mab(
            3,
            &[curve.clone(), curve.clone(), curve.clone()],
            None,
            None,
            Some(grid),
            Some(&[curve.clone(), para(&SRGB_PARA), curve]),
        );
        let px = lattice();
        for body in [ab, mft2(WIDE_D50, srgb_decode), lab_table(false, 5).0] {
            let lab = body.starts_with(b"mft1");
            let mut p = profile(b"RGB ", &[(b"A2B0", body)]);
            if lab {
                p = with_pcs(p, b"Lab ");
            }
            let source = ColorSource::Icc(Arc::from(p));
            let t = Transform::of(&source).unwrap();
            let Stage::Table { lut, pcs } = &t.stage else {
                panic!("a table");
            };
            let want: Vec<[u8; 4]> = px
                .iter()
                .map(|&[r, g, b, a]| {
                    let xyz = pcs.to_xyz(lut.eval(&[r, g, b].map(|v| f64::from(v) / 255.0)));
                    let [r, g, b] = mul(&t.to_srgb, xyz).map(|v| ENCODER.code(v));
                    [r, g, b, a]
                })
                .collect();
            assert_eq!(converted(&color(source), &px), want);
        }
    }

    /// The unrolled 3-input interpolation is the general one bit for bit.
    #[test]
    fn trilinear_is_the_general_interpolation_bit_for_bit() {
        let data: Vec<f64> = (0..3 * 4 * 5 * 3)
            .map(|i| f64::from((i * 7919 % 1000) as u32) / 999.0)
            .collect();
        let clut = Clut::new(vec![3, 4, 5], data);
        let mut seed = 1u64;
        let mut next = || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 11) as f64 / (1u64 << 53) as f64
        };
        for _ in 0..100_000 {
            let f = [next(), next(), next()];
            let at = [
                (next() * 2.0) as usize,
                (next() * 3.0) as usize,
                (next() * 4.0) as usize,
            ];
            let base = at[0] * clut.strides[0] + at[1] * clut.strides[1] + at[2] * clut.strides[2];
            let step = clut.strides;
            let a = clut.trilinear(base, f, step);
            let b = clut.nlinear(base, f, step, 3);
            assert_eq!(a.map(f64::to_bits), b.map(f64::to_bits));
        }
    }

    /// What is not converted: drawn as stored, with the reason.
    #[test]
    fn unreadable_cmyk_and_unsupported_cicp_are_not_converted() {
        let px = image(&[[1, 2, 3, 4]]);
        let why = |c: &ImageColor| match to_srgb(&px, c) {
            Converted::NotConverted(w) => w,
            other => panic!("{other:?}"),
        };
        let unreadable = ImageColor {
            source: None,
            not_srgb: Some("an unreadable ICC profile (JPEG APP2)".to_owned()),
        };
        assert_eq!(why(&unreadable), "its profile cannot be read");
        let cmyk = profile(b"CMYK", &[(b"A2B0", vec![0; 64])]);
        let w = why(&color(ColorSource::Icc(Arc::from(cmyk))));
        assert!(
            w.contains("RGB and GRAY profiles only") || w.contains("cannot read"),
            "{w}"
        );
        for cicp in [
            [9, 16, 0, 1],
            [9, 18, 0, 1],
            [1, 13, 1, 1],
            [1, 13, 0, 0],
            [2, 13, 0, 1],
        ] {
            assert!(
                why(&color(ColorSource::Cicp(cicp))).starts_with("Oxtrope converts a cICP"),
                "{cicp:?}"
            );
        }
        // An sRGB description: the same pixels, never read.
        assert_eq!(to_srgb(&px, &ImageColor::default()), Converted::Same);
    }

    /// The equivalence grid: every gray level and the 17³ lattice.
    #[test]
    fn the_equivalence_grid_holds_the_gray_ramp_and_the_lattice() {
        let g = equivalence_grid();
        assert_eq!(g.width as usize, 256 + 17 * 17 * 17);
        let PixelData::Rgba8(rgba) = &g.data;
        assert_eq!(&rgba[..8], &[0, 0, 0, 255, 1, 1, 1, 255]);
        assert_eq!(&rgba[rgba.len() - 4..], &[255, 255, 255, 255]);
    }

    /// `to_srgb_on` runs the rows on the pool it is given, not on the calling thread: with the
    /// pool's one worker held, a conversion of more than one job waits for it; the bytes are
    /// [`to_srgb`]'s, a size that is not a whole number of jobs included.
    #[test]
    fn to_srgb_on_runs_the_rows_on_the_pool_with_the_same_bytes() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/orient");
        let (w, h) = (613u32, 241u32);
        let pixels = ImagePixels {
            width: w,
            height: h,
            data: PixelData::Rgba8(
                (0..w * h * 4)
                    .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
                    .collect(),
            ),
        };
        for file in ["icc-other.png", "icc-lut.png", "icc-other.jpg"] {
            let color = crate::decode_file(&dir.join(file)).unwrap().color;
            let Converted::Pixels(want) = to_srgb(&pixels, &color) else {
                panic!("{file}: converted");
            };
            assert_eq!(
                to_srgb_on(&pixels, &color, &POOL),
                Converted::Pixels(want.clone()),
                "{file}"
            );
            assert_eq!(
                convert(&pixels, &color, Some((&POOL, 1000))),
                Converted::Pixels(want),
                "{file}"
            );
        }
        let one = rayon::ThreadPoolBuilder::new()
            .num_threads(1)
            .build()
            .unwrap();
        let (hold, held) = std::sync::mpsc::channel::<()>();
        let (started, start) = std::sync::mpsc::channel::<()>();
        one.spawn(move || {
            started.send(()).unwrap();
            held.recv().unwrap();
        });
        start.recv().unwrap();
        let lut = crate::decode_file(&dir.join("icc-lut.png")).unwrap().color;
        let tiny = ImagePixels {
            width: 4,
            height: 4,
            data: PixelData::Rgba8((0..64u8).map(|i| i.wrapping_mul(37)).collect()),
        };
        // An image of at most one job converts on the calling thread, held worker or not.
        assert_eq!(to_srgb_on(&tiny, &lut, &one), to_srgb(&tiny, &lut));
        let (done, finished) = std::sync::mpsc::channel();
        std::thread::scope(|s| {
            s.spawn(|| done.send(convert(&tiny, &lut, Some((&one, 4)))).unwrap());
            assert!(
                finished
                    .recv_timeout(std::time::Duration::from_millis(200))
                    .is_err(),
                "converted while the pool's worker was held"
            );
            hold.send(()).unwrap();
            let got = finished.recv().unwrap();
            assert_eq!(got, to_srgb(&tiny, &lut));
        });
    }
}

/// The cost of a conversion: a 3840 × 2160 image through each path, release build: `cargo test
/// --release -p oxtrope-assets -- --ignored conversion_cost --nocapture`.
#[cfg(test)]
mod cost {
    use std::path::Path;
    use std::time::Instant;

    use oxtrope_core::{ImagePixels, PixelData};

    #[test]
    #[allow(clippy::print_stdout)] // the timing is the output
    #[ignore = "a timing, run by hand"]
    fn conversion_cost() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/orient");
        let (w, h) = (3840u32, 2160u32);
        let rgba: Vec<u8> = (0..w * h * 4)
            .map(|i| (i.wrapping_mul(2654435761) >> 13) as u8)
            .collect();
        let pixels = ImagePixels {
            width: w,
            height: h,
            data: PixelData::Rgba8(rgba),
        };
        let pool = rayon::ThreadPoolBuilder::new().build().unwrap();
        for file in ["icc-srgb.png", "icc-other.png", "icc-lut.png"] {
            let color = crate::decode_file(&dir.join(file)).unwrap().color;
            let time = |run: &dyn Fn() -> super::Converted| {
                let mut best = f64::MAX;
                for _ in 0..5 {
                    let t = Instant::now();
                    std::hint::black_box(run());
                    best = best.min(t.elapsed().as_secs_f64());
                }
                best
            };
            let here = time(&|| super::to_srgb(&pixels, &color));
            // The caller's wait with the rows on a pool of one worker per core.
            let pooled = time(&|| super::to_srgb_on(&pixels, &color, &pool));
            println!(
                "{file}: {:.1} ms per 3840x2160 ({:.2} ns/px) on the calling thread, {:.1} ms with the rows on {} workers",
                here * 1e3,
                here * 1e9 / f64::from(w * h),
                pooled * 1e3,
                pool.current_num_threads()
            );
        }
    }
}
