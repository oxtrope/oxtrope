//! The CSS Fonts 4 font matching algorithm within one family: stretch, then style, then weight (CSS Fonts
//! 4 §5.2 step 4), the clamping of the weight to the chosen face's `weight` descriptor range, and the
//! missing-face report that replaces synthesis (no face is ever synthesized). Canvas, SVG and `Text` all
//! match here (one matcher); the `matching` cases of `cases.json`.

use oxtrope_core::PipelineError;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Style {
    Normal,
    Italic,
    Oblique,
}

impl Style {
    /// The CSS `font-style` keyword.
    pub fn css(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Italic => "italic",
            Self::Oblique => "oblique",
        }
    }
}

/// A face as the matching sees it: its style, its weight descriptor range and its stretch (percent).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FaceDesc {
    pub style: Style,
    pub weight: (f32, f32),
    pub stretch: f32,
}

/// What a `font` value asks of a family.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Request {
    pub style: Style,
    pub weight: f32,
    pub stretch: f32,
}

/// The face chosen for a request.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Matched {
    /// Index into the faces given to `match_face`.
    pub face: usize,
    /// The requested weight clamped to the face's descriptor range (the `wght` instance).
    pub weight: f32,
    /// The style of the chosen entry: an upright face with an `ital` axis has an italic entry
    /// ([`axis_styles`]).
    pub style: Style,
    /// A weight ≥ 600 was asked for and the face is below 600: reported, not synthesized.
    pub missing_bold: bool,
    /// `italic`/`oblique` was asked for and the family has neither: reported, not synthesized.
    pub missing_italic: bool,
}

/// The weight from which a request counts as bold.
pub const BOLD: f32 = 600.0;

/// Parses a `registerFont` weight descriptor: `"N"` or `"N M"` with 1 ≤ N ≤ M ≤ 1000 (CSS Fonts 4).
pub fn parse_weight_descriptor(value: &str) -> Result<(f32, f32), PipelineError> {
    let bad = || {
        PipelineError::usage(format!(
            "registerFont weight {value:?}: expected \"N\" or \"N M\" with 1 <= N <= M <= 1000"
        ))
    };
    let parts: Vec<&str> = value.split_whitespace().collect();
    let num = |s: &str| -> Option<f32> {
        let ok = !s.is_empty()
            && s.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            && s.bytes().filter(|&b| b == b'.').count() <= 1
            && !s.starts_with('.')
            && !s.ends_with('.');
        ok.then(|| s.parse().ok()).flatten()
    };
    let (lo, hi) = match parts.as_slice() {
        [a] => {
            let a = num(a).ok_or_else(bad)?;
            (a, a)
        }
        [a, b] => (num(a).ok_or_else(bad)?, num(b).ok_or_else(bad)?),
        _ => return Err(bad()),
    };
    if !(1.0..=1000.0).contains(&lo) || lo > hi || hi > 1000.0 {
        return Err(bad());
    }
    Ok((lo, hi))
}

/// The styles a face offers: its own, plus italic for an upright face with an `ital` axis and
/// oblique for one with a `slnt` axis (`usvg` maps `font-style` onto those axes).
pub fn axis_styles(style: Style, ital: bool, slnt: bool) -> Vec<Style> {
    let mut out = vec![style];
    if style == Style::Normal && ital {
        out.push(Style::Italic);
    }
    if style == Style::Normal && slnt {
        out.push(Style::Oblique);
    }
    out
}

/// The order CSS Fonts 4 tries styles in for a requested style.
fn style_order(style: Style) -> [Style; 3] {
    match style {
        Style::Italic => [Style::Italic, Style::Oblique, Style::Normal],
        Style::Oblique => [Style::Oblique, Style::Italic, Style::Normal],
        Style::Normal => [Style::Normal, Style::Oblique, Style::Italic],
    }
}

/// Chooses the face for `req` among one family's `faces` (CSS Fonts 4 §5.2 step 4); `None` if there
/// are none. Ties keep the earlier face.
pub fn match_face(faces: &[FaceDesc], req: Request) -> Option<Matched> {
    if faces.is_empty() {
        return None;
    }
    // Stretch: the closest value, narrower first at or below 100%, wider first above.
    let stretch = closest_stretch(faces, req.stretch);
    let by_stretch: Vec<usize> = (0..faces.len())
        .filter(|&i| faces[i].stretch == stretch)
        .collect();
    // Style.
    let style = style_order(req.style)
        .into_iter()
        .find(|s| by_stretch.iter().any(|&i| faces[i].style == *s))?;
    let by_style: Vec<usize> = by_stretch
        .into_iter()
        .filter(|&i| faces[i].style == style)
        .collect();
    // Weight.
    let face = closest_weight(faces, &by_style, req.weight)?;
    let (lo, hi) = faces[face].weight;
    let weight = req.weight.clamp(lo, hi);
    Some(Matched {
        face,
        weight,
        style,
        missing_bold: req.weight >= BOLD && weight < BOLD,
        missing_italic: req.style != Style::Normal && style == Style::Normal,
    })
}

fn closest_stretch(faces: &[FaceDesc], desired: f32) -> f32 {
    let values = faces.iter().map(|f| f.stretch);
    if values.clone().any(|v| v == desired) {
        return desired;
    }
    let narrower = values
        .clone()
        .filter(|&v| v < desired)
        .fold(None, |m: Option<f32>, v| Some(m.map_or(v, |m| m.max(v))));
    let wider = values
        .filter(|&v| v > desired)
        .fold(None, |m: Option<f32>, v| Some(m.map_or(v, |m| m.min(v))));
    let pick = if desired <= 100.0 {
        narrower.or(wider)
    } else {
        wider.or(narrower)
    };
    pick.unwrap_or(desired)
}

/// The face whose weight range is closest to `w` in the CSS Fonts 4 order.
fn closest_weight(faces: &[FaceDesc], candidates: &[usize], w: f32) -> Option<usize> {
    if let Some(&i) = candidates
        .iter()
        .find(|&&i| faces[i].weight.0 <= w && w <= faces[i].weight.1)
    {
        return Some(i);
    }
    // Rank: (group, distance); lower wins, ties keep the earlier face.
    let rank = |i: usize| -> (u8, f32) {
        let (lo, hi) = faces[i].weight;
        let above = lo > w;
        if (400.0..=500.0).contains(&w) {
            if above && lo <= 500.0 {
                (0, lo - w)
            } else if !above {
                (1, w - hi)
            } else {
                (2, lo - w)
            }
        } else if w < 400.0 {
            if above { (1, lo - w) } else { (0, w - hi) }
        } else if above {
            (0, lo - w)
        } else {
            (1, w - hi)
        }
    };
    candidates.iter().copied().fold(None, |best, i| match best {
        Some(b) if rank(b) <= rank(i) => Some(b),
        _ => Some(i),
    })
}
