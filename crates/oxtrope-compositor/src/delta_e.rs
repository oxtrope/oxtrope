//! CIEDE2000 colour difference (CIE 15:2004 §8.3), the measure of the round trip `sRGB → NV12/P010 →
//! decode` (ΔE2000 < 1.5): between two sRGB colours through XYZ (D65) and CIELAB. Test-only
//! (`cfg(test)` or the `test-probes` feature): the compositor's NV12/P010 tests and the engine's
//! 10-bit HEVC test.

/// CIEDE2000 between two sRGB colours, each channel in [0, 1].
pub fn delta_e2000(a: [f64; 3], b: [f64; 3]) -> f64 {
    ciede2000(lab(a), lab(b))
}

/// CIELAB (D65) of an sRGB colour, each channel in [0, 1].
fn lab(rgb: [f64; 3]) -> [f64; 3] {
    let lin = rgb.map(|c| {
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    });
    let x = 0.4124564 * lin[0] + 0.3575761 * lin[1] + 0.1804375 * lin[2];
    let y = 0.2126729 * lin[0] + 0.7151522 * lin[1] + 0.0721750 * lin[2];
    let z = 0.0193339 * lin[0] + 0.1191920 * lin[1] + 0.9503041 * lin[2];
    let f = |t: f64| {
        if t > 216.0 / 24389.0 {
            t.cbrt()
        } else {
            (24389.0 / 27.0 * t + 16.0) / 116.0
        }
    };
    let (fx, fy, fz) = (f(x / 0.95047), f(y), f(z / 1.08883));
    [116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)]
}

/// CIEDE2000 between two CIELAB colours.
pub fn ciede2000(l1: [f64; 3], l2: [f64; 3]) -> f64 {
    use std::f64::consts::PI;
    let (dg, rad) = (180.0 / PI, PI / 180.0);
    let c1 = l1[1].hypot(l1[2]);
    let c2 = l2[1].hypot(l2[2]);
    let cm = (c1 + c2) / 2.0;
    let g = 0.5 * (1.0 - (cm.powi(7) / (cm.powi(7) + 25f64.powi(7))).sqrt());
    let a1 = (1.0 + g) * l1[1];
    let a2 = (1.0 + g) * l2[1];
    let c1p = a1.hypot(l1[2]);
    let c2p = a2.hypot(l2[2]);
    let h = |b: f64, a: f64| {
        if b == 0.0 && a == 0.0 {
            0.0
        } else {
            (b.atan2(a) * dg).rem_euclid(360.0)
        }
    };
    let h1 = h(l1[2], a1);
    let h2 = h(l2[2], a2);
    let dl = l2[0] - l1[0];
    let dc = c2p - c1p;
    let dh = if c1p * c2p == 0.0 {
        0.0
    } else if (h2 - h1).abs() <= 180.0 {
        h2 - h1
    } else if h2 - h1 > 180.0 {
        h2 - h1 - 360.0
    } else {
        h2 - h1 + 360.0
    };
    let dhh = 2.0 * (c1p * c2p).sqrt() * (dh / 2.0 * rad).sin();
    let lm = (l1[0] + l2[0]) / 2.0;
    let cpm = (c1p + c2p) / 2.0;
    let hm = if c1p * c2p == 0.0 {
        h1 + h2
    } else if (h1 - h2).abs() <= 180.0 {
        (h1 + h2) / 2.0
    } else if h1 + h2 < 360.0 {
        (h1 + h2 + 360.0) / 2.0
    } else {
        (h1 + h2 - 360.0) / 2.0
    };
    let t = 1.0 - 0.17 * ((hm - 30.0) * rad).cos()
        + 0.24 * (2.0 * hm * rad).cos()
        + 0.32 * ((3.0 * hm + 6.0) * rad).cos()
        - 0.20 * ((4.0 * hm - 63.0) * rad).cos();
    let d_theta = 30.0 * (-((hm - 275.0) / 25.0).powi(2)).exp();
    let rc = 2.0 * (cpm.powi(7) / (cpm.powi(7) + 25f64.powi(7))).sqrt();
    let sl = 1.0 + 0.015 * (lm - 50.0).powi(2) / (20.0 + (lm - 50.0).powi(2)).sqrt();
    let sc = 1.0 + 0.045 * cpm;
    let sh = 1.0 + 0.015 * cpm * t;
    let rt = -(2.0 * d_theta * rad).sin() * rc;
    ((dl / sl).powi(2) + (dc / sc).powi(2) + (dhh / sh).powi(2) + rt * (dc / sc) * (dhh / sh))
        .sqrt()
}

#[cfg(test)]
mod tests {
    use super::ciede2000;

    /// The CIEDE2000 implementation on pairs of Sharma, Wu and Dalal's test data (2005, table 1).
    #[test]
    fn ciede2000_matches_the_published_test_pairs() {
        for (a, b, want) in [
            ([50.0, 2.6772, -79.7751], [50.0, 0.0, -82.7485], 2.0425),
            ([50.0, 2.5, 0.0], [50.0, 0.0, -2.5], 4.3065),
            ([50.0, 2.5, 0.0], [73.0, 25.0, -18.0], 27.1492),
            (
                [60.2574, -34.0099, 36.2677],
                [60.4626, -34.1751, 39.4387],
                1.2644,
            ),
            (
                [22.7233, 20.0904, -46.6940],
                [23.0331, 14.9730, -42.5619],
                2.0373,
            ),
        ] {
            let got = ciede2000(a, b);
            assert!((got - want).abs() < 1e-4, "{a:?} {b:?}: {got} vs {want}");
        }
    }
}
