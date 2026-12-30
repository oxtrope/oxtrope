//! The CSS `font` shorthand as `measureText(text, cssFont)` and `ctx.font` take it: `[style || variant
//! || weight || stretch]? size[/line-height]? family#`. Relative sizes resolve against the canvas
//! default of 10px. Canvas fonts parse here too (`canvas::resolve_canvas`); the `css` cases of
//! `cases.json`.

use super::matching::Style;

/// A family of a `font-family` list: a generic keyword (unquoted only) or a name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Family {
    Generic(String),
    Named(String),
}

/// A parsed `font` value.
#[derive(Debug, Clone, PartialEq)]
pub struct CssFont {
    pub style: Style,
    pub weight: f32,
    /// Stretch in percent (100 = normal).
    pub stretch: f32,
    /// `small-caps` in the shorthand's `font-variant` slot (CSS 2.1 values only, as HTML's `font`).
    pub small_caps: bool,
    pub size_px: f32,
    pub families: Vec<Family>,
    /// The variation axes a `Text` font sets besides the shorthand (`FontSpec.variations`),
    /// canonical ([`parse_variations`]): none for a CSS `font` value.
    pub variations: Variations,
}

/// Variation axis settings in their canonical form: one value per tag (the last one given, as
/// CSS `font-variation-settings`), sorted by tag.
pub type Variations = Vec<([u8; 4], f32)>;

/// Parses a `font-variation-settings` value of a `Text` font: `normal`, the empty string, or a
/// comma-separated list of `<tag> <number>` with the tag quoted (`'` or `"`) and spelled as an
/// OpenType axis tag (a letter, then letters, digits or trailing spaces); `None` for anything else.
/// The result is canonical: one value per tag (the last), sorted by tag.
pub fn parse_variations(value: &str) -> Option<Variations> {
    let value = value.trim();
    let mut out: Variations = Vec::new();
    if value.is_empty() || value.eq_ignore_ascii_case("normal") {
        return Some(out);
    }
    for part in value.split(',') {
        let part = part.trim();
        let quote = part.chars().next().filter(|c| *c == '\'' || *c == '"')?;
        let rest = &part[1..];
        let end = rest.find(quote)?;
        let tag = axis_tag(&rest[..end])?;
        let n: f32 = rest[end + 1..].trim().parse().ok()?;
        if !n.is_finite() {
            return None;
        }
        out.retain(|(t, _)| *t != tag);
        out.push((tag, n));
    }
    out.sort_by_key(|v| v.0);
    Some(out)
}

/// `tag` as the bytes of an OpenType axis tag (`fvar`: a letter, then letters or digits, spaces
/// only as trailing padding); `None` for any other string.
pub fn axis_tag(tag: &str) -> Option<[u8; 4]> {
    let b: [u8; 4] = tag.as_bytes().try_into().ok()?;
    let body = tag.trim_end_matches(' ');
    let ok = b[0].is_ascii_alphabetic() && body.bytes().all(|c| c.is_ascii_alphanumeric());
    ok.then_some(b)
}

/// Variations as `font-variation-settings` entries, each `'tag' value` (the shortest decimal that
/// reads back as the same `f32`), joined by `, `; empty for none.
pub fn variation_entries(v: &[([u8; 4], f32)]) -> String {
    v.iter()
        .map(|(t, n)| format!("'{}' {n}", String::from_utf8_lossy(t)))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The CSS Fonts 4 generic family keywords.
const GENERICS: &[&str] = &[
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "emoji",
    "math",
    "fangsong",
];

/// Keywords that are not a family name.
const RESERVED: &[&str] = &[
    "inherit",
    "initial",
    "unset",
    "revert",
    "revert-layer",
    "default",
];

/// The default size relative sizes resolve against (the canvas default font is `10px sans-serif`).
const BASE_PX: f32 = 10.0;

const STRETCHES: &[(&str, f32)] = &[
    ("ultra-condensed", 50.0),
    ("extra-condensed", 62.5),
    ("condensed", 75.0),
    ("semi-condensed", 87.5),
    ("semi-expanded", 112.5),
    ("expanded", 125.0),
    ("extra-expanded", 150.0),
    ("ultra-expanded", 200.0),
];

const SIZE_KEYWORDS: &[(&str, f32)] = &[
    ("xx-small", 9.0),
    ("x-small", 10.0),
    ("small", 13.0),
    ("medium", 16.0),
    ("large", 18.0),
    ("x-large", 24.0),
    ("xx-large", 32.0),
    ("xxx-large", 48.0),
    ("larger", BASE_PX * 1.2),
    ("smaller", BASE_PX / 1.2),
];

/// A stretch keyword in percent (`stretch` maps `fontdb::Stretch` the same way).
pub fn stretch_percent(keyword: &str) -> Option<f32> {
    if keyword == "normal" {
        return Some(100.0);
    }
    STRETCHES
        .iter()
        .find(|(k, _)| *k == keyword)
        .map(|(_, v)| *v)
}

/// Parses a `font` value; `None` for an invalid one (a canvas then keeps its font).
pub fn parse_font(value: &str) -> Option<CssFont> {
    let (head, families) = split_families(value)?;
    let tokens: Vec<&str> = head.split_whitespace().collect();
    let (size_token, prefix) = tokens.split_last()?;
    if prefix.len() > 4 {
        return None;
    }
    let (mut style, mut variant, mut weight, mut stretch) = (None, None, None, None);
    for token in prefix {
        let t = token.to_ascii_lowercase();
        if t == "normal" {
            continue;
        }
        let slot_filled = match t.as_str() {
            "italic" => style.replace(Style::Italic).is_some(),
            "oblique" => style.replace(Style::Oblique).is_some(),
            "small-caps" => variant.replace(()).is_some(),
            "bold" => weight.replace(700.0).is_some(),
            "bolder" => weight.replace(700.0).is_some(),
            "lighter" => weight.replace(100.0).is_some(),
            _ => {
                if let Some(s) = stretch_percent(&t) {
                    stretch.replace(s).is_some()
                } else {
                    let n = number(&t)?;
                    if !(1.0..=1000.0).contains(&n) {
                        return None;
                    }
                    weight.replace(n).is_some()
                }
            }
        };
        if slot_filled {
            return None;
        }
    }
    let size_part = size_token.split('/').next()?;
    let size_px = size(&size_part.to_ascii_lowercase())?;
    Some(CssFont {
        style: style.unwrap_or(Style::Normal),
        weight: weight.unwrap_or(400.0),
        stretch: stretch.unwrap_or(100.0),
        small_caps: variant.is_some(),
        size_px,
        families,
        variations: Vec::new(),
    })
}

/// Oxtrope's own serialization of a parsed `font` value, what the canvas `font` getter returns: the shorthand's slots in their
/// CSS order, each only when it is not its initial value: the style (`italic`, `oblique`), `small-caps`, the weight as a number,
/// the stretch keyword, then the size in px and the family list. Numbers are the shortest decimal that reads back as the same
/// `f32`; a generic family is its keyword, every named family a double-quoted string (`"` and `\` escaped), so a name that is
/// also a keyword stays a name. [`parse_font`] reads it back to the same value, and the serialization of that value is the same
/// string.
pub fn serialize_font(font: &CssFont) -> String {
    let mut out = String::new();
    match font.style {
        Style::Normal => {}
        Style::Italic => out.push_str("italic "),
        Style::Oblique => out.push_str("oblique "),
    }
    if font.small_caps {
        out.push_str("small-caps ");
    }
    if font.weight != 400.0 {
        out.push_str(&format!("{} ", font.weight));
    }
    if let Some((k, _)) = STRETCHES.iter().find(|(_, v)| *v == font.stretch) {
        out.push_str(k);
        out.push(' ');
    }
    out.push_str(&format!("{}px ", font.size_px));
    let families: Vec<String> = font
        .families
        .iter()
        .map(|f| match f {
            Family::Generic(g) => g.clone(),
            Family::Named(n) => format!("\"{}\"", n.replace('\\', "\\\\").replace('"', "\\\"")),
        })
        .collect();
    out.push_str(&families.join(", "));
    out
}

/// A plain CSS number (no unit, no sign).
fn number(t: &str) -> Option<f32> {
    if t.is_empty() || !t.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return None;
    }
    t.parse::<f32>().ok().filter(|n| n.is_finite())
}

fn size(t: &str) -> Option<f32> {
    if let Some((_, px)) = SIZE_KEYWORDS.iter().find(|(k, _)| *k == t) {
        return Some(*px);
    }
    let split = t
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(t.len());
    let (n, unit) = t.split_at(split);
    let n = number(n)?;
    let px = match unit {
        "px" => n,
        "pt" => n * 4.0 / 3.0,
        "pc" => n * 16.0,
        "in" => n * 96.0,
        "cm" => n * 96.0 / 2.54,
        "mm" => n * 96.0 / 25.4,
        "q" => n * 96.0 / 101.6,
        "em" | "rem" => n * BASE_PX,
        "%" => n * BASE_PX / 100.0,
        _ => return None,
    };
    Some(px)
}

/// Splits `value` into the part before the family list and the families. The family list starts at
/// the first token after the size; the size is the first token that parses as one.
fn split_families(value: &str) -> Option<(&str, Vec<Family>)> {
    // The head is a run of whitespace-separated tokens ending with the size token.
    let mut offset = 0;
    let bytes = value.as_bytes();
    loop {
        while offset < bytes.len() && bytes[offset].is_ascii_whitespace() {
            offset += 1;
        }
        if offset >= bytes.len() || bytes[offset] == b'"' || bytes[offset] == b'\'' {
            return None;
        }
        let end = value[offset..]
            .find(|c: char| c.is_ascii_whitespace())
            .map_or(value.len(), |e| offset + e);
        let token = value[offset..end].to_ascii_lowercase();
        let size_part = token.split('/').next().unwrap_or("");
        if size(size_part).is_some() {
            let families = parse_families(&value[end..])?;
            return Some((&value[..end], families));
        }
        offset = end;
    }
}

/// Parses a `font-family` list: comma-separated quoted strings or runs of identifiers.
pub fn parse_families(list: &str) -> Option<Vec<Family>> {
    let mut families = Vec::new();
    let mut chars = list.chars().peekable();
    loop {
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        match chars.peek().copied() {
            None => return None,
            Some(q @ ('"' | '\'')) => {
                chars.next();
                let mut name = String::new();
                loop {
                    match chars.next()? {
                        '\\' => name.push(chars.next()?),
                        c if c == q => break,
                        c => name.push(c),
                    }
                }
                families.push(Family::Named(name));
            }
            Some(_) => {
                let mut words = Vec::new();
                let mut word = String::new();
                while let Some(&c) = chars.peek() {
                    if c == ',' {
                        break;
                    }
                    chars.next();
                    if c.is_whitespace() {
                        if !word.is_empty() {
                            words.push(std::mem::take(&mut word));
                        }
                    } else {
                        word.push(c);
                    }
                }
                if !word.is_empty() {
                    words.push(word);
                }
                if words.is_empty() || !words.iter().all(|w| identifier(w)) {
                    return None;
                }
                if words.len() == 1 {
                    let lower = words[0].to_ascii_lowercase();
                    if RESERVED.contains(&lower.as_str()) {
                        return None;
                    }
                    if GENERICS.contains(&lower.as_str()) {
                        families.push(Family::Generic(lower));
                    } else {
                        families.push(Family::Named(words.remove(0)));
                    }
                } else {
                    families.push(Family::Named(words.join(" ")));
                }
            }
        }
        while chars.peek().is_some_and(|c| c.is_whitespace()) {
            chars.next();
        }
        match chars.next() {
            None => return Some(families),
            Some(',') => continue,
            Some(_) => return None,
        }
    }
}

/// A CSS identifier (no escapes): `-?[_a-zA-Z\u{80}+][_a-zA-Z0-9-\u{80}+]*`.
fn identifier(w: &str) -> bool {
    let body = w.strip_prefix('-').unwrap_or(w);
    let mut chars = body.chars();
    let start = |c: char| c == '_' || c.is_ascii_alphabetic() || !c.is_ascii();
    match chars.next() {
        Some(c) if start(c) => chars.all(|c| start(c) || c.is_ascii_digit() || c == '-'),
        _ => false,
    }
}
