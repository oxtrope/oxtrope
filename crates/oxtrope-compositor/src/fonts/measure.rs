//! `measure_text`: the advance width of a text in a CSS font through the rasterizer's own text layout
//! (`usvg`), the same that draws SVG text. The clamped weight reaches `usvg` as
//! `font-variation-settings: "wght" <weight>` (`usvg` takes `font-weight` unclamped). The text carries
//! an underline, so that a text of only spaces, which has no outline (and `usvg` drops a text without
//! one), is kept; the advance is the underline's extent. Letter spacing is the text's
//! `letter-spacing`, so the width is the one drawn (after each shaper cluster but the last, none for
//! scripts without it). A session measures through its registry's text cache instead
//! (`FontRegistry::measure_spaced`: the width of the text's layout, the run canvas draws); this
//! function, the underline's extent of the same `<text>`, is the independent check of that width in
//! the tests.

use std::fmt::Write as _;

use super::css::{CssFont, Family};
use super::library::{FontLibrary, StyleAxis};
use super::matching::{Request, Style};

/// The font an invalid value measures with, as a canvas keeps its default.
pub const DEFAULT_FONT: &str = "10px sans-serif";

#[cfg(test)]
pub(crate) use check::{measure_spaced, measure_text};

/// The axes the chain's face draws `font` with: the weight, the request clamped to the matched
/// face's range, whether a face of the resolution is an `ital` axis instance (`'ital' 1`) and the
/// `'slnt'` setting of a `slnt` axis instance.
pub fn drawn_axes(lib: &FontLibrary, font: &CssFont) -> (f32, bool, Option<StyleAxis>) {
    let req = Request {
        style: font.style,
        weight: font.weight,
        stretch: font.stretch,
    };
    let res = lib.resolve(&font.families, req);
    let weight = res.faces.first().map_or(font.weight, |(_, m)| m.weight);
    (weight, lib.ital(&res), lib.slnt(&res))
}

/// The `font-variation-settings` value (XML-escaped) a `<text>` or `<tspan>` in `font` is drawn
/// with, as the rasterizer's pre-pass writes it: the font's own axes (`CssFont::variations`), then
/// the drawn axes ([`drawn_axes`]) the font does not set itself (`'wght'` always, `'ital' 1` and
/// `'slnt'` for an axis instance), as the pre-pass leaves a `wght`, `ital` or `slnt` the document
/// sets.
pub fn axes_value(lib: &FontLibrary, font: &CssFont) -> String {
    let (weight, ital, slnt) = drawn_axes(lib, font);
    let sets = |tag: &[u8; 4]| font.variations.iter().any(|(t, _)| t == tag);
    let mut entries = vec![super::css::variation_entries(&font.variations)];
    if !sets(b"wght") {
        entries.push(format!("'wght' {weight}"));
    }
    if ital && !sets(b"ital") {
        entries.push("'ital' 1".to_owned());
    }
    if let Some(StyleAxis::Slnt(v)) = slnt.filter(|_| !sets(b"slnt")) {
        entries.push(format!("'slnt' {v}"));
    }
    entries.retain(|e| !e.is_empty());
    xml(&entries.join(", "))
}

/// One `<text>` with `font`, the drawn axes ([`drawn_axes`]) as `font-variation-settings`, the text
/// state's letter and word spacing (px, when non-zero and finite), `font-kerning: none` without
/// kerning, `font-variant: small-caps` for the font's or the state's small caps, `direction="rtl"`
/// for a right-to-left paragraph, and an underline (the box of a text of only spaces).
pub fn text_svg(
    lib: &FontLibrary,
    text: &str,
    font: &CssFont,
    state: &super::text::TextState,
) -> String {
    let style = match font.style {
        Style::Normal => "normal",
        Style::Italic => "italic",
        Style::Oblique => "oblique",
    };
    let mut svg = String::from(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><text x="0" y="0" xml:space="preserve" text-decoration="underline""#,
    );
    if state.rtl {
        // The bidi paragraph level (canvas `direction`, `usvg` item 14).
        svg.push_str(r#" direction="rtl""#);
    }
    let _ = write!(
        svg,
        r#" font-family="{}" font-size="{}" font-style="{style}" font-weight="{}"{}{}{}{}{} font-variation-settings="{}">"#,
        xml(&family_list(&font.families)),
        font.size_px,
        font.weight.round(),
        stretch_attr(font.stretch),
        spacing_attr(state.letter_spacing),
        word_spacing_attr(state.word_spacing),
        if state.kerning {
            ""
        } else {
            // `usvg` reads `font-kerning` from `style` only; SVG 1.1 `kerning="0"` is the same.
            r#" kerning="0""#
        },
        if font.small_caps || state.small_caps {
            r#" font-variant="small-caps""#
        } else {
            ""
        },
        axes_value(lib, font),
    );
    svg.push_str(&xml(text));
    svg.push_str("</text></svg>");
    svg
}

/// ` letter-spacing="<px>"` for a non-zero, finite spacing, written as the drawn `Text` writes it
/// ([`svg_number`]), so the measured and the drawn spacing are the same value.
pub fn spacing_attr(letter_spacing: f64) -> String {
    let v = svg_number(letter_spacing);
    if letter_spacing.is_finite() && v != "0" {
        format!(r#" letter-spacing="{v}""#)
    } else {
        String::new()
    }
}

/// ` word-spacing="<px>"` for a non-zero, finite spacing, written as [`spacing_attr`] writes letter
/// spacing.
pub fn word_spacing_attr(word_spacing: f64) -> String {
    let v = svg_number(word_spacing);
    if word_spacing.is_finite() && v != "0" {
        format!(r#" word-spacing="{v}""#)
    } else {
        String::new()
    }
}

/// A number as `@oxtrope/2d` writes it into SVG (`fmt`, `packages/2d/src/matrix.ts`): rounded to
/// 6 decimals, a tie away from zero (`Number.prototype.toFixed`), then the shortest decimal that
/// reads back as that value, no `-0`. Values from 2^96 up are written as they are (no decimals
/// to round there for a spacing that matters).
pub fn svg_number(v: f64) -> String {
    if !v.is_finite() || v.abs() >= 2f64.powi(96) {
        return v.to_string();
    }
    // The exact decimal expansion of |v| (an f64 has at most 1074 fractional digits).
    let exact = format!("{:.1074}", v.abs());
    let (int, frac) = exact.split_once('.').unwrap_or((&exact, ""));
    let (keep, rest) = frac.split_at(6.min(frac.len()));
    let mut n: u128 = format!("{int}{keep:0<6}").parse().unwrap_or(0);
    if rest.as_bytes().first().is_some_and(|d| *d >= b'5') {
        n += 1;
    }
    let rounded: f64 = format!("{}.{:06}", n / 1_000_000, n % 1_000_000)
        .parse()
        .unwrap_or(0.0);
    if rounded == 0.0 {
        "0".to_owned()
    } else if v < 0.0 {
        format!("{}", -rounded)
    } else {
        format!("{rounded}")
    }
}

/// ` font-stretch="<keyword>"` for a stretch other than normal.
fn stretch_attr(percent: f32) -> String {
    const KEYWORDS: &[&str] = &[
        "ultra-condensed",
        "extra-condensed",
        "condensed",
        "semi-condensed",
        "semi-expanded",
        "expanded",
        "extra-expanded",
        "ultra-expanded",
    ];
    KEYWORDS
        .iter()
        .find(|k| super::css::stretch_percent(k) == Some(percent))
        .map_or_else(String::new, |k| format!(r#" font-stretch="{k}""#))
}

/// A `font-family` list in CSS syntax: generic keywords bare, names quoted.
pub fn family_list(families: &[Family]) -> String {
    families
        .iter()
        .map(|f| match f {
            Family::Generic(g) => g.clone(),
            Family::Named(n) => format!("'{}'", n.replace('\\', "\\\\").replace('\'', "\\'")),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// XML text and attribute escaping; codepoints XML 1.0 cannot carry are dropped.
pub fn xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' | '\r' => {
                let _ = write!(out, "&#{};", c as u32);
            }
            c if (c as u32) < 0x20 || c == '\u{FFFE}' || c == '\u{FFFF}' => {}
            c => out.push(c),
        }
    }
    out
}

/// The independent measure of the spec cases (test builds only).
#[cfg(test)]
mod check {
    use std::sync::Arc;

    use usvg::{Group, Node, Options, Resolvers, Tree};

    use super::super::css::parse_font;
    use super::super::library::FontLibrary;
    use super::super::resolver::LibraryResolver;
    use super::{DEFAULT_FONT, text_svg};

    /// The advance width of `text` in `css_font`; an invalid font measures with `10px sans-serif`.
    pub fn measure_text(lib: &Arc<FontLibrary>, text: &str, css_font: &str) -> f64 {
        measure_spaced(lib, text, css_font, 0.0)
    }

    /// The advance width of `text` in `css_font` drawn with `letter_spacing` px; an invalid font
    /// measures with `10px sans-serif`.
    pub fn measure_spaced(
        lib: &Arc<FontLibrary>,
        text: &str,
        css_font: &str,
        letter_spacing: f64,
    ) -> f64 {
        let font = parse_font(css_font)
            .or_else(|| parse_font(DEFAULT_FONT))
            .expect("the default font parses");
        if text.is_empty() {
            return 0.0;
        }
        let state = super::super::text::TextState {
            letter_spacing,
            ..super::super::text::TextState::default()
        };
        let svg = text_svg(lib, text, &font, &state);
        let resolver = LibraryResolver::new(lib.clone());
        let resolvers = Resolvers {
            font: &resolver,
            ..Resolvers::default()
        };
        let Ok(tree) = Tree::from_str(&svg, &Options::default(), &resolvers) else {
            return 0.0;
        };
        lib.mark_drawn(&tree); // `FinishReport.fonts`
        first_text_width(tree.root()).map_or(0.0, f64::from)
    }

    /// The advance of the first text: the extent of its underline, which spans each cluster's advance
    /// (the width; where an advance is negative, the pen's extent, `usvg` item 13).
    /// Not the text box, which `usvg` gives a zero-advance cluster (a lone mark) 1 px wide in; a text
    /// whose clusters all have zero advance has no underline and measures 0, as in canvas.
    fn first_text_width(group: &Group) -> Option<f32> {
        group.children().iter().find_map(|node| match node {
            Node::Text(t) => {
                let (mut left, mut right) = (f32::INFINITY, f32::NEG_INFINITY);
                for line in t
                    .layouted()
                    .iter()
                    .filter_map(|span| span.underline.as_ref())
                {
                    let b = line.data().bounds();
                    left = left.min(b.left());
                    right = right.max(b.right());
                }
                Some(if right > left { right - left } else { 0.0 })
            }
            Node::Group(g) => first_text_width(g),
            _ => None,
        })
    }
}
