//! Font matching, the generic table, chain fall-through, the missing-face report, `register_font` with its
//! descriptor, `measure_text`, and the SVG half of the engine test scene. macOS system fonts are used in
//! place and never copied.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::Value;
use usvg::{Options, Resolvers, Tree};

use super::css::{Family, parse_font};
use super::library::{FontLibrary, FontRegistry, StyleAxis};
use super::matching::{FaceDesc, Request, Style, match_face, parse_weight_descriptor};
use super::measure::measure_text;
use super::report::{FontIssue, FontWarnings, issues, svg_issues};
use super::resolver::LibraryResolver;

const CASES: &str = include_str!("cases.json");

fn cases(section: &str) -> Vec<Value> {
    let all: Value = serde_json::from_str(CASES).unwrap();
    all[section].as_array().unwrap().clone()
}

fn style(v: &Value) -> Style {
    match v.as_str().unwrap() {
        "normal" => Style::Normal,
        "italic" => Style::Italic,
        "oblique" => Style::Oblique,
        other => panic!("style {other}"),
    }
}

fn f(v: &Value) -> f32 {
    v.as_f64().unwrap() as f32
}

#[test]
fn matching_cases() {
    for case in cases("matching") {
        let name = case["name"].as_str().unwrap();
        let faces: Vec<FaceDesc> = case["faces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|face| FaceDesc {
                style: style(&face["style"]),
                weight: (f(&face["weight"][0]), f(&face["weight"][1])),
                stretch: face.get("stretch").map_or(100.0, f),
            })
            .collect();
        let req = Request {
            style: style(&case["request"]["style"]),
            weight: f(&case["request"]["weight"]),
            stretch: 100.0,
        };
        let got = match_face(&faces, req);
        let expect = &case["expect"];
        if expect.is_null() {
            assert!(got.is_none(), "{name}");
            continue;
        }
        let got = got.unwrap_or_else(|| panic!("{name}: no face"));
        assert_eq!(
            got.face,
            expect["face"].as_u64().unwrap() as usize,
            "{name}"
        );
        assert_eq!(got.weight, f(&expect["weight"]), "{name}");
        assert_eq!(
            got.missing_bold,
            expect["bold"].as_bool().unwrap(),
            "{name}"
        );
        assert_eq!(
            got.missing_italic,
            expect["italic"].as_bool().unwrap(),
            "{name}"
        );
    }
}

#[test]
fn css_cases() {
    for case in cases("css") {
        let font = case["font"].as_str().unwrap();
        let got = parse_font(font);
        let expect = &case["expect"];
        if expect.is_null() {
            assert!(got.is_none(), "{font:?}: {got:?}");
            continue;
        }
        let got = got.unwrap_or_else(|| panic!("{font:?} does not parse"));
        assert_eq!(got.style, style(&expect["style"]), "{font:?}");
        assert_eq!(got.weight, f(&expect["weight"]), "{font:?}");
        assert!(
            (got.size_px - f(&expect["size"])).abs() < 1e-4,
            "{font:?}: {}",
            got.size_px
        );
        let families: Vec<Family> = expect["families"]
            .as_array()
            .unwrap()
            .iter()
            .map(|fam| match fam.get("generic") {
                Some(g) => Family::Generic(g.as_str().unwrap().to_owned()),
                None => Family::Named(fam["name"].as_str().unwrap().to_owned()),
            })
            .collect();
        assert_eq!(got.families, families, "{font:?}");
    }
}

/// The canvas `font` getter's serialization round-trips through `css.rs`: every valid `css` case
/// parses back from its serialization to the same value, and the serialization of that value is the
/// same string; Oxtrope's form for a few values.
#[test]
fn font_serialization_round_trips() {
    use super::css::serialize_font;
    let mut checked = 0;
    for case in cases("css") {
        let Some(font) = parse_font(case["font"].as_str().unwrap()) else {
            continue;
        };
        let s = serialize_font(&font);
        let back = parse_font(&s).unwrap_or_else(|| panic!("{s:?} does not parse"));
        assert_eq!(back, font, "{s:?}");
        assert_eq!(serialize_font(&back), s);
        checked += 1;
    }
    assert!(checked >= 5, "{checked} cases");
    for (value, want) in [
        ("10px sans-serif", "10px sans-serif"),
        ("normal normal 400 normal 10px Arial", "10px \"Arial\""),
        (
            "italic small-caps bold condensed 12pt 'Chalkboard SE', cursive",
            "italic small-caps 700 condensed 16px \"Chalkboard SE\", cursive",
        ),
        (
            "oblique 350 1in 'serif', serif",
            "oblique 350 96px \"serif\", serif",
        ),
        (r#"10px "A \"B\" \\C""#, r#"10px "A \"B\" \\C""#),
        (
            "lighter 10.5px/2 Marker  Felt",
            "100 10.5px \"Marker Felt\"",
        ),
        ("10pt x", "13.333333px \"x\""),
    ] {
        let font = parse_font(value).unwrap_or_else(|| panic!("{value:?}"));
        let s = serialize_font(&font);
        assert_eq!(s, want, "{value:?}");
        assert_eq!(parse_font(&s).as_ref(), Some(&font), "{s:?}");
    }
}

#[test]
fn descriptor_cases() {
    for case in cases("descriptors") {
        let value = case["value"].as_str().unwrap();
        let got = parse_weight_descriptor(value);
        if case["expect"].is_null() {
            assert_eq!(got.unwrap_err().code(), "OX_USAGE", "{value:?}");
        } else {
            let e = &case["expect"];
            assert_eq!(got.unwrap(), (f(&e[0]), f(&e[1])), "{value:?}");
        }
    }
}

fn system() -> Arc<FontLibrary> {
    FontRegistry::new(Vec::new()).library()
}

/// An installed file by name, found through the database (tests only; no system path in code).
fn installed_file(lib: &FontLibrary, name: &str) -> PathBuf {
    lib.database()
        .faces()
        .find_map(|face| match &face.source {
            fontdb::Source::File(p) if p.file_name().is_some_and(|n| n == name) => Some(p.clone()),
            _ => None,
        })
        .unwrap_or_else(|| panic!("{name} is not installed"))
}

fn generic(g: &str) -> Family {
    Family::Generic(g.to_owned())
}

fn named(n: &str) -> Family {
    Family::Named(n.to_owned())
}

fn req(weight: f32, style: Style) -> Request {
    Request {
        style,
        weight,
        stretch: 100.0,
    }
}

fn family_names(lib: &FontLibrary, id: fontdb::ID) -> String {
    lib.database().face(id).unwrap().families[0].0.clone()
}

#[cfg(target_os = "macos")]
#[test]
fn the_generic_table_macos() {
    let lib = system();
    assert_eq!(
        lib.family_key(&generic("sans-serif")).as_deref(),
        Some("helvetica")
    );
    assert_eq!(lib.family_key(&generic("serif")).as_deref(), Some("times"));
    assert_eq!(
        lib.family_key(&generic("monospace")).as_deref(),
        Some("courier")
    );
    // SF Pro and SF Mono by their files.
    let sf = lib.family_key(&generic("system-ui")).unwrap();
    let sf_file = installed_file(&lib, "SFNS.ttf");
    assert!(lib.faces(&sf).iter().any(|face| {
        matches!(&lib.database().face(face.id).unwrap().source, fontdb::Source::File(p) if *p == sf_file)
    }));
    let mono = lib.family_key(&generic("ui-monospace")).unwrap();
    assert_eq!(mono, ".sf ns mono");
    // SFNS.ttf is variable: its range is its `wght` axis.
    let regular = lib
        .faces(&sf)
        .iter()
        .find(|f| f.desc.style == Style::Normal)
        .unwrap()
        .desc;
    assert_eq!(regular.weight, (1.0, 1000.0));
    for other in [
        "cursive",
        "fantasy",
        "ui-serif",
        "ui-rounded",
        "emoji",
        "math",
        "fangsong",
    ] {
        assert_eq!(lib.family_key(&generic(other)), None, "{other}");
    }
    // A quoted generic name is a family name, which no installed font has.
    assert_eq!(lib.family_key(&named("sans-serif")), None);
}

#[cfg(target_os = "macos")]
#[test]
fn the_chain_falls_through_family_by_family_then_the_fallback_list() {
    let lib = system();
    // The first family that exists draws; nothing is missing.
    let res = lib.resolve(
        &[
            named("BF No Such Family"),
            named("Georgia"),
            generic("cursive"),
        ],
        req(400.0, Style::Normal),
    );
    assert_eq!(res.missing_families, Vec::<String>::new());
    assert_eq!(res.primary.as_ref().unwrap().0, "Georgia");
    let names: Vec<String> = res
        .faces
        .iter()
        .map(|(id, _)| family_names(&lib, *id))
        .collect();
    assert_eq!(names, ["Georgia", "Helvetica", "Apple Color Emoji"]);
    // No family exists: each is reported, the fallback list draws.
    let res = lib.resolve(
        &[named("BF No Such Family"), generic("fantasy")],
        req(400.0, Style::Normal),
    );
    assert_eq!(res.missing_families, ["BF No Such Family", "fantasy"]);
    assert!(res.primary.is_none());
    assert_eq!(family_names(&lib, res.faces[0].0), "Helvetica");
    // Per codepoint: Georgia, then Helvetica, then Apple Color Emoji; U+E000 in none of them.
    let res = lib.resolve(&[named("Georgia")], req(400.0, Style::Normal));
    assert_eq!(
        lib.missing_codepoints(&res, "a😀\u{E000}\u{200D}\n\u{E000}"),
        ['\u{E000}']
    );
}

#[cfg(target_os = "macos")]
#[test]
fn a_missing_bold_or_italic_face_is_reported_not_synthesized() {
    let lib = system();
    let font = |css: &str| parse_font(css).unwrap();
    let issues_of = |css: &str, text: &str| {
        let f = font(css);
        let res = lib.resolve(&f.families, req(f.weight, f.style));
        issues(&lib, &res, text)
    };
    assert_eq!(
        issues_of("italic 700 20px 'Chalkboard SE'", "a"),
        [FontIssue::MissingItalic("Chalkboard SE".into())]
    );
    assert_eq!(
        issues_of("bold 20px 'Arial Rounded MT Bold'", "a"),
        [FontIssue::MissingBold("Arial Rounded MT Bold".into())]
    );
    assert_eq!(issues_of("bold italic 20px Helvetica", "a"), []);
    assert_eq!(issues_of("bold 20px Georgia", "a"), []);
    assert_eq!(
        issues_of("20px 'BF No Such Family'", "a\u{E000}"),
        [
            FontIssue::MissingFamily("BF No Such Family".into()),
            FontIssue::MissingGlyph('\u{E000}')
        ]
    );
}

#[cfg(target_os = "macos")]
#[test]
fn register_font_clamps_to_its_descriptor() {
    let sfns = installed_file(&system(), "SFNS.ttf");
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Var", &sfns, "100 900").unwrap();
    reg.register("BF Var", &sfns, "100 900").unwrap();
    reg.register("BF Narrow", &sfns, "400 500").unwrap();
    let lib = reg.library();
    let w = |css: &str| measure_text(&lib, "Hamburgefonstiv", css);
    // Clamped to 100..900 although the file's axis is 1..1000.
    assert_eq!(w("950 20px 'BF Var'"), w("900 20px 'BF Var'"));
    assert_eq!(w("50 20px 'BF Var'"), w("100 20px 'BF Var'"));
    assert!(w("900 20px 'BF Var'") > w("400 20px 'BF Var'"));
    assert!(w("400 20px 'BF Var'") > w("100 20px 'BF Var'"));
    assert_eq!(w("700 20px 'BF Narrow'"), w("500 20px 'BF Var'"));
    // The registered family shadows nothing else; its matching uses the descriptor.
    let faces = lib.faces("bf var");
    assert_eq!(faces.len(), 1);
    assert_eq!(faces[0].desc.weight, (100.0, 900.0));
    // A registered family of an installed name shadows the installed faces.
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("Georgia", &sfns, "400").unwrap();
    let lib = reg.library();
    assert_eq!(lib.faces("georgia").len(), 1);
}

#[test]
fn register_font_errors() {
    let mut reg = FontRegistry::new(Vec::new());
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let manifest = here.join("Cargo.toml");
    assert_eq!(
        reg.register("F", &manifest, "0 2000").unwrap_err().code(),
        "OX_USAGE"
    );
    assert_eq!(
        reg.register(" ", &manifest, "400").unwrap_err().code(),
        "OX_USAGE"
    );
    assert_eq!(
        reg.register("F", &manifest, "400").unwrap_err().code(),
        "OX_SCENE"
    );
    assert_eq!(
        reg.register("F", &here.join("no-such.ttf"), "400")
            .unwrap_err()
            .code(),
        "OX_IO"
    );
}

fn testdata(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("src/fonts/testdata")
        .join(name)
}

/// `svg` parsed through `lib` and drawn by `resvg` (the rasterizer's text path): RGBA bytes.
fn draw_svg(lib: &Arc<FontLibrary>, svg: &str, w: u32, h: u32) -> Vec<u8> {
    let resolver = LibraryResolver::new(lib.clone());
    let resolvers = Resolvers {
        font: &resolver,
        ..Resolvers::default()
    };
    let tree = Tree::from_str(svg, &Options::default(), &resolvers).unwrap();
    let mut pixmap = resvg::tiny_skia::Pixmap::new(w, h).unwrap();
    resvg::render(
        &tree,
        resvg::tiny_skia::Transform::identity(),
        &mut pixmap.as_mut(),
    );
    pixmap.take()
}

/// A WOFF and a WOFF2 copy of a TrueType face (`testdata/make-woff.py`; the WOFF2 with the `glyf`,
/// `loca` and `hmtx` transforms) measure and draw as that face: `measure_text`, the `Text` line
/// query (`text_line`) and the rasterizer's `<text>` (the path of `Text` and SVG) give the same
/// values and pixels. A variable face's instance between its masters too. The file is told by its
/// signature, whatever its extension.
#[test]
fn woff_and_woff2_measure_and_draw_as_their_truetype_face() {
    let dir = std::env::temp_dir().join(format!("ox-woff-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (stem, text, weight) in [
        ("runs", "ab fi \u{5D0}\u{5D1}a\u{301}", "400"),
        ("var-advances", "Han Ha", "100 900"),
    ] {
        // The WOFF2 copy also under a `.ttf` name: the signature decides.
        let renamed = dir.join(format!("{stem}-woff2.ttf"));
        std::fs::copy(testdata(&format!("{stem}.woff2")), &renamed).unwrap();
        let files = [
            testdata(&format!("{stem}.ttf")),
            testdata(&format!("{stem}.woff")),
            testdata(&format!("{stem}.woff2")),
            renamed,
        ];
        let mut reg = FontRegistry::new(Vec::new());
        for (i, file) in files.iter().enumerate() {
            reg.register(&format!("BF Face {i}"), file, weight).unwrap();
        }
        let lib = reg.library();
        let font = |i: usize| format!("500 20px 'BF Face {i}'");
        let measure = |i: usize| measure_text(&lib, text, &font(i));
        let line = |i: usize| {
            let css = font(i);
            super::runs::text_line(
                &lib,
                &[super::runs::Run {
                    text,
                    css_font: &css,
                    letter_spacing: 0.0,
                    variations: &[],
                }],
            )
            .clusters
        };
        let draw = |i: usize| {
            let svg = format!(
                r#"<svg xmlns="http://www.w3.org/2000/svg" width="200" height="40"><text x="3.3" y="27.6" font-family="'BF Face {i}'" font-size="21.5" style="font-variation-settings:'wght' 500">{text}</text></svg>"#
            );
            draw_svg(&lib, &svg, 200, 40)
        };
        assert!(measure(0) > 0.0, "{stem}");
        let pixels = draw(0);
        assert!(
            pixels.iter().any(|&b| b != 0),
            "{stem}: the TrueType face draws"
        );
        for (i, file) in files.iter().enumerate().skip(1) {
            assert_eq!(measure(i), measure(0), "{stem}: {}", file.display());
            assert_eq!(line(i), line(0), "{stem}: {}", file.display());
            assert!(
                draw(i) == pixels,
                "{stem}: {} draws other pixels",
                file.display()
            );
        }
        if stem == "var-advances" {
            // The instance between the masters: advances with a fraction of a unit.
            assert_ne!(measure(0).fract(), 0.0);
        }
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// The WOFF2 test file really carries the transforms it is meant to test (W3C WOFF 2.0 §5.2:
/// `glyf` and `loca` with transform version 0, `hmtx` with version 1).
#[test]
fn the_woff2_test_files_use_the_table_transforms() {
    for stem in ["runs", "var-advances"] {
        let b = std::fs::read(testdata(&format!("{stem}.woff2"))).unwrap();
        let tables = u16::from_be_bytes([b[12], b[13]]);
        let base128 = |at: &mut usize| {
            let mut v = 0u32;
            loop {
                let c = b[*at];
                *at += 1;
                v = (v << 7) | u32::from(c & 0x7f);
                if c & 0x80 == 0 {
                    return v;
                }
            }
        };
        let mut at = 48;
        let mut versions = Vec::new();
        for _ in 0..tables {
            let flags = b[at];
            at += 1;
            let index = flags & 63;
            if index == 63 {
                at += 4;
            }
            let version = flags >> 6;
            base128(&mut at);
            let transformed = if matches!(index, 10 | 11) {
                version == 0
            } else {
                version != 0
            };
            if transformed {
                base128(&mut at);
            }
            versions.push((index, version, transformed));
        }
        for (index, version) in [(10, 0), (11, 0), (3, 1)] {
            assert!(
                versions.contains(&(index, version, true)),
                "{stem}: table {index}: {versions:?}"
            );
        }
    }
}

/// A WOFF or WOFF2 file that does not decode — cut short at any length, or with a byte changed — is
/// code 1 naming the file, never a panic; a changed byte the decoder does not check may still load,
/// and one that declares a larger font may meet the size bound.
#[test]
fn a_malformed_or_truncated_woff_or_woff2_is_code_1() {
    let dir = std::env::temp_dir().join(format!("ox-woff-bad-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("bad.woff");
    let mut refused = 0;
    for name in [
        "runs.woff",
        "runs.woff2",
        "var-advances.woff",
        "var-advances.woff2",
    ] {
        let good = std::fs::read(testdata(name)).unwrap();
        let kind = if good.starts_with(b"wOF2") {
            "WOFF2"
        } else {
            "WOFF"
        };
        let check = |bytes: &[u8], what: &str| -> bool {
            std::fs::write(&path, bytes).unwrap();
            let mut reg = FontRegistry::new(Vec::new());
            match reg.register("F", &path, "400") {
                Ok(()) => false,
                Err(e) => {
                    assert_eq!(e.code(), "OX_SCENE", "{name} {what}: {e}");
                    let msg = e.to_string();
                    let file = path.display().to_string();
                    assert!(
                        msg.contains(&format!("registerFont(\"F\"): {file} is not a valid {kind} file"))
                            || msg.contains(&format!("registerFont(\"F\"): {file} is not a font file"))
                            // A changed table count or size can declare more than the bound.
                            || msg.contains(&format!("registerFont(\"F\"): {file} is a {kind} file whose font decodes to more than 128 MiB")),
                        "{name} {what}: {msg}"
                    );
                    true
                }
            }
        };
        // Every truncation, down to the bare signature, is refused.
        for len in 4..good.len() {
            assert!(
                check(&good[..len], &format!("cut at {len}")),
                "{name} cut at {len} loads"
            );
            refused += 1;
        }
        // Every byte changed, three ways.
        for at in 4..good.len() {
            for x in [0x01u8, 0x80, 0xff] {
                let mut bad = good.clone();
                bad[at] ^= x;
                if check(&bad, &format!("byte {at} ^ {x:#x}")) {
                    refused += 1;
                }
            }
        }
    }
    assert!(refused > 3000, "{refused}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A WOFF 1.0 file (W3C WOFF 1.0 §3, §4): its header with `total_sfnt` as `totalSfntSize`, a
/// table directory of `(tag, offset, compLength, origLength)` and `data` after it.
fn woff1_file(total_sfnt: u32, tables: &[([u8; 4], u32, u32, u32)], data: &[u8]) -> Vec<u8> {
    let len = 44 + 20 * tables.len() + data.len();
    let mut b = b"wOFF\0\x01\0\0".to_vec();
    b.extend_from_slice(&(len as u32).to_be_bytes());
    b.extend_from_slice(&(tables.len() as u16).to_be_bytes());
    b.extend_from_slice(&[0, 0]);
    b.extend_from_slice(&total_sfnt.to_be_bytes());
    b.resize(44, 0);
    for (tag, offset, comp, orig) in tables {
        b.extend_from_slice(tag);
        for v in [offset, comp, orig, &0] {
            b.extend_from_slice(&v.to_be_bytes());
        }
    }
    b.extend_from_slice(data);
    b
}

/// A WOFF 2.0 file (W3C WOFF 2.0 §4, §5): its header with `total_sfnt` as `totalSfntSize` and a
/// table directory of `(flags, origLength, transformLength)`, then zeros.
fn woff2_file(total_sfnt: u32, tables: &[(u8, u32, Option<u32>)]) -> Vec<u8> {
    let base128 = |b: &mut Vec<u8>, v: u32| {
        let mut groups = vec![(v & 0x7f) as u8];
        let mut v = v >> 7;
        while v > 0 {
            groups.push((v & 0x7f) as u8 | 0x80);
            v >>= 7;
        }
        b.extend(groups.iter().rev());
    };
    let mut b = b"wOF2\0\x01\0\0".to_vec();
    b.extend_from_slice(&0u32.to_be_bytes());
    b.extend_from_slice(&(tables.len() as u16).to_be_bytes());
    b.extend_from_slice(&[0, 0]);
    b.extend_from_slice(&total_sfnt.to_be_bytes());
    b.resize(48, 0);
    for &(flags, orig, transform) in tables {
        b.push(flags);
        base128(&mut b, orig);
        if let Some(t) = transform {
            base128(&mut b, t);
        }
    }
    b.resize(b.len() + 64, 0);
    let len = b.len() as u32;
    b[8..12].copy_from_slice(&len.to_be_bytes());
    b
}

/// A WOFF or WOFF2 file whose directory declares a decoded font, or a WOFF2 Brotli stream, over
/// Oxtrope's bound (128 MiB) is code 1 before anything is inflated or copied; so is a WOFF 1.0
/// directory that copies one stored block many times (a `compLength` over its `origLength`, a tag
/// listed twice), the bomb a small file could make of stored tables.
#[test]
fn a_woff_over_the_decoded_size_bound_is_code_1() {
    let dir = std::env::temp_dir().join(format!("ox-woff-bomb-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    const MIB: u32 = 1024 * 1024;
    let over = 128 * MIB + 1;
    let tag = |i: usize| {
        let mut t = *b"T000";
        t[1..].copy_from_slice(format!("{:03}", i % 1000).as_bytes());
        t[0] = b'A' + (i / 1000) as u8;
        t
    };
    let large = "whose font decodes to more than 128 MiB, Oxtrope's bound";
    let invalid = |kind: &str| format!("is not a valid {kind} file");
    let stored = vec![0u8; MIB as usize];
    let cases: Vec<(&str, Vec<u8>, String)> = vec![
        // One zlib table whose `origLength` is over the bound; its data a few bytes.
        (
            "orig.woff",
            woff1_file(
                1000,
                &[(*b"glyf", 64, 8, over)],
                &[0x78, 0xda, 0xed, 0xc1, 0x01, 0x0d, 0, 0],
            ),
            large.into(),
        ),
        // 2000 entries of `origLength` 0 and `compLength` 1 MiB, all over the same stored MiB.
        (
            "stored.woff",
            {
                let at = 44 + 20 * 2000;
                let tables: Vec<_> = (0..2000).map(|i| (tag(i), at, MIB, 0)).collect();
                woff1_file(1000, &tables, &stored)
            },
            invalid("WOFF"),
        ),
        // 200 stored tables of 1 MiB each, all over the same MiB: 200 MiB decoded.
        (
            "copies.woff",
            {
                let at = 44 + 20 * 200;
                let tables: Vec<_> = (0..200).map(|i| (tag(i), at, MIB, MIB)).collect();
                woff1_file(1000, &tables, &stored)
            },
            large.into(),
        ),
        // A tag listed twice.
        (
            "twice.woff",
            woff1_file(1000, &[(*b"glyf", 84, 4, 4), (*b"glyf", 84, 4, 4)], &[0; 4]),
            invalid("WOFF"),
        ),
        // A header whose `totalSfntSize` is over the bound.
        (
            "total.woff2",
            woff2_file(over, &[(0, 4, None)]),
            large.into(),
        ),
        // Valid directories under a small `totalSfntSize`: a transformed `glyf` of 200 MiB; a
        // `glyf` stream of 200 MiB; two plain tables of 100 MiB each.
        (
            "glyf.woff2",
            woff2_file(1000, &[(10, 200 * MIB, Some(10)), (11, 0, Some(0))]),
            large.into(),
        ),
        (
            "stream.woff2",
            woff2_file(1000, &[(10, 10, Some(200 * MIB)), (11, 0, Some(0))]),
            large.into(),
        ),
        (
            "tables.woff2",
            woff2_file(1000, &[(0, 100 * MIB, None), (5, 100 * MIB, None)]),
            large.into(),
        ),
    ];
    for (name, bytes, why) in cases {
        let path = dir.join(name);
        std::fs::write(&path, bytes).unwrap();
        let mut reg = FontRegistry::new(Vec::new());
        let e = reg.register("F", &path, "400").unwrap_err();
        assert_eq!(e.code(), "OX_SCENE", "{name}: {e}");
        let kind = if name.ends_with("woff2") {
            "WOFF2"
        } else {
            "WOFF"
        };
        let why = if why == large {
            format!("is a {kind} file {large}")
        } else {
            why
        };
        assert!(
            e.to_string()
                .contains(&format!("registerFont(\"F\"): {} {why}", path.display())),
            "{name}: {e}"
        );
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(target_os = "macos")]
#[test]
fn measure_text_through_usvg() {
    let lib = system();
    let helvetica = measure_text(&lib, "Hamburg", "20px Helvetica");
    assert!(helvetica > 50.0 && helvetica < 120.0, "{helvetica}");
    assert_eq!(measure_text(&lib, "Hamburg", "20px sans-serif"), helvetica);
    assert_eq!(
        measure_text(&lib, "Hamburg", "40px Helvetica"),
        helvetica * 2.0
    );
    // An invalid font measures with 10px sans-serif.
    assert_eq!(
        measure_text(&lib, "Hamburg", "nonsense"),
        measure_text(&lib, "Hamburg", "10px sans-serif")
    );
    assert_eq!(measure_text(&lib, "", "20px Helvetica"), 0.0);
    // Spaces are kept, and markup is text.
    assert!(
        measure_text(&lib, "a  b", "20px Helvetica") > measure_text(&lib, "a b", "20px Helvetica")
    );
    assert!(measure_text(&lib, "<&>", "20px Helvetica") > 0.0);
    // A text of only spaces measures its advance (it has no outline), as one space more in a line.
    let space = measure_text(&lib, " ", "20px Helvetica");
    assert!(space > 0.0);
    assert!(
        (measure_text(&lib, "a b", "20px Helvetica")
            - measure_text(&lib, "ab", "20px Helvetica")
            - space)
            .abs()
            < 1e-3
    );
    assert!((measure_text(&lib, "   ", "20px Helvetica") - 3.0 * space).abs() < 1e-3);
    // A line drawn from two faces measures each cluster in its own face: Arial Rounded MT Bold `a`
    // and Helvetica `ż`, not both from Helvetica.
    let rounded = "100px 'Arial Rounded MT Bold'";
    assert!(
        (measure_text(&lib, "aż", rounded)
            - measure_text(&lib, "a", rounded)
            - measure_text(&lib, "ż", "100px Helvetica"))
        .abs()
            < 1e-3
    );
    // Clusters (grapheme clusters, CSS Fonts 4 cluster matching): an emoji with VS16 or a skin
    // tone, a keycap and a base with a combining mark the first face lacks measure as one cluster
    // of one face: the emoji as wide as alone, the mark's base from the face that has the mark.
    for font in ["100px Helvetica", "100px Georgia", rounded] {
        let thumb = measure_text(&lib, "👍🏽", font);
        assert!(thumb > 0.0, "{font}");
        let ab = measure_text(&lib, "a", font) + measure_text(&lib, "b", font);
        assert!(
            (measure_text(&lib, "a👍🏽b", font) - ab - thumb).abs() < 1e-3,
            "{font}"
        );
        let smile = measure_text(&lib, "😀\u{FE0F}", font);
        assert!(
            (measure_text(&lib, "a😀\u{FE0F}b", font) - ab - smile).abs() < 1e-3,
            "{font}"
        );
        assert!(
            measure_text(&lib, "1\u{FE0F}\u{20E3}", font) > 0.0,
            "{font}"
        );
    }
    // In a face without GDEF (Chalkboard SE: `morx`, GPOS) a combining mark has no advance; NFD
    // Polish measures as its precomposed letters.
    let chalk = "100px 'Chalkboard SE'";
    assert_eq!(
        measure_text(&lib, "x\u{301}", chalk),
        measure_text(&lib, "x", chalk)
    );
    for (nfd, base) in [
        ("a\u{328}", "\u{105}"),
        ("e\u{328}", "\u{119}"),
        ("z\u{307}", "\u{17c}"),
    ] {
        assert_eq!(
            measure_text(&lib, nfd, chalk),
            measure_text(&lib, base, chalk)
        );
    }
    for mark in ["x\u{301}", "a\u{328}"] {
        assert_eq!(
            measure_text(&lib, mark, rounded),
            measure_text(&lib, mark, "100px Helvetica"),
            "{mark:?}"
        );
    }
    assert_ne!(
        measure_text(&lib, "Hamburg", "bold 20px Helvetica"),
        helvetica
    );
}

/// The SVG half of the engine test scene: a family neither registered nor installed, and a
/// codepoint with no glyph in the chain or the fallback list, drawn in several `<text>` elements on
/// two frames: exactly one warning each.
#[cfg(target_os = "macos")]
#[test]
fn engine_scene_svg_one_warning_each() {
    let lib = system();
    let scene = r#"<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">
        <text id="nope" x="10" y="30" font-family="'BF No Such Family'" font-size="20">Hello</text>
        <g><text id="glyphs" x="10" y="60" font-family="Helvetica" font-size="20" style="font-variation-settings:'wght' 400">a&#xE000;&#x1F600;b</text></g>
        <text x="10" y="90" font-family="'BF No Such Family'" font-size="20">again</text>
        <text x="10" y="120" font-family="Georgia" font-size="20">&#xE000;</text>
    </svg>"#;
    let resolver = LibraryResolver::new(lib.clone());
    let resolvers = Resolvers {
        font: &resolver,
        ..Resolvers::default()
    };
    let warnings = FontWarnings::default();
    let mut lines = Vec::new();
    for _frame in 0..2 {
        let tree = Tree::from_str(scene, &Options::default(), &resolvers).unwrap();
        // The rasterizer gives every `<text>` an id and its document-order path
        // (`raster::tests::engine_scene_svg_warnings_through_the_rasterizer`); by id here.
        let path_of = |id: &str, _: &[&str]| format!("Scene > Svg[0] > text#{id}");
        for (issue, path) in svg_issues(&lib, &tree, &path_of) {
            lines.extend(warnings.first("FontScene", &issue, &path));
        }
        // After the codepoint without a glyph, the emoji still falls back to Apple Color Emoji.
        let emoji = emoji_glyph_font(tree.root()).expect("the emoji glyph");
        assert_eq!(
            family_names(&lib, lib.id(emoji).unwrap()),
            "Apple Color Emoji"
        );
    }
    assert_eq!(
        lines,
        [
            "oxtrope: warning: font family \"BF No Such Family\" is neither registered nor installed (composition FontScene, at Scene > Svg[0] > text#nope)",
            "oxtrope: warning: codepoint U+E000 has no glyph in the font chain or the fallback list (composition FontScene, at Scene > Svg[0] > text#glyphs)",
        ]
    );
}

fn emoji_glyph_font(group: &usvg::Group) -> Option<u64> {
    group.children().iter().find_map(|node| match node {
        usvg::Node::Group(g) => emoji_glyph_font(g),
        usvg::Node::Text(t) => t
            .layouted()
            .iter()
            .flat_map(|span| &span.positioned_glyphs)
            .find(|g| g.text == "\u{1F600}")
            .map(|g| g.font.0),
        _ => None,
    })
}

/// `usvg` sets `ital`/`slnt` for `font-style`: an upright face with such an axis counts as italic
/// or oblique, so no missing-italic report.
#[test]
fn ital_and_slnt_axes_count_as_styles() {
    use super::matching::axis_styles;
    assert_eq!(axis_styles(Style::Normal, false, false), [Style::Normal]);
    assert_eq!(
        axis_styles(Style::Normal, true, false),
        [Style::Normal, Style::Italic]
    );
    assert_eq!(
        axis_styles(Style::Normal, false, true),
        [Style::Normal, Style::Oblique]
    );
    assert_eq!(axis_styles(Style::Italic, true, true), [Style::Italic]);
    // One variable face with an `ital` axis: its two descriptions, as `FontLibrary::faces` gives them.
    let faces: Vec<FaceDesc> = axis_styles(Style::Normal, true, false)
        .into_iter()
        .map(|style| FaceDesc {
            style,
            weight: (100.0, 900.0),
            stretch: 100.0,
        })
        .collect();
    let italic = match_face(&faces, req(700.0, Style::Italic)).unwrap();
    assert_eq!(
        (italic.face, italic.missing_italic, italic.weight),
        (1, false, 700.0)
    );
    let upright = match_face(&faces, req(400.0, Style::Normal)).unwrap();
    assert_eq!(upright.face, 0);
    // Without the axis, the same request is reported.
    let plain = [FaceDesc {
        style: Style::Normal,
        weight: (100.0, 900.0),
        stretch: 100.0,
    }];
    assert!(
        match_face(&plain, req(700.0, Style::Italic))
            .unwrap()
            .missing_italic
    );
}

#[cfg(target_os = "macos")]
#[test]
fn measure_text_is_cached_per_font_and_text_until_a_registration() {
    let sfns = installed_file(&system(), "SFNS.ttf");
    let mut reg = FontRegistry::new(Vec::new());
    let before = reg.measure_text("Hamburg", "900 20px 'BF Later'");
    assert_eq!(reg.measure_text("Hamburg", "900 20px 'BF Later'"), before);
    assert_eq!(
        before,
        measure_text(&reg.library(), "Hamburg", "900 20px 'BF Later'")
    );
    // A registration drops the cache: the family now exists.
    reg.register("BF Later", &sfns, "100 900").unwrap();
    let after = reg.measure_text("Hamburg", "900 20px 'BF Later'");
    assert_ne!(after, before);
    assert_eq!(
        after,
        measure_text(&reg.library(), "Hamburg", "900 20px 'BF Later'")
    );
}

#[test]
fn warnings_compare_family_names_case_insensitively() {
    let warnings = FontWarnings::default();
    let a = FontIssue::MissingFamily("BF Nope".into());
    let b = FontIssue::MissingFamily("bf nope".into());
    assert!(warnings.first("C", &a, "p").is_some());
    assert!(warnings.first("C", &b, "p").is_none());
    // One record per composition: the session's record is its composition's.
    assert!(!warnings.record(&FontIssue::MissingFamily("BF NOPE".into()), "q"));
    assert!(warnings.record(&FontIssue::MissingBold("BF Nope".into()), "q"));
}

/// The installed faces of a family as (PostScript name, style, weight descriptor), sorted by name.
fn installed_faces(lib: &FontLibrary, family: &str) -> Vec<(String, Style, (f32, f32))> {
    let key = lib
        .family_key(&named(family))
        .unwrap_or_else(|| panic!("{family} is not installed"));
    let mut out: Vec<(String, Style, (f32, f32))> = lib
        .faces(&key)
        .iter()
        .map(|face| {
            let info = lib.database().face(face.id).unwrap();
            (
                info.post_script_name.clone(),
                face.desc.style,
                face.desc.weight,
            )
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Oxtrope's weight rule for installed faces: OS/2 `usWeightClass`; the `fsSelection` BOLD bit or
/// the `head.macStyle` bold bit below 600 → 700; a collision within one family, style and stretch
/// is decided by the subfamily name. Over the whole list of system families (and the generic
/// table's Helvetica, Times, Courier).
#[cfg(target_os = "macos")]
#[test]
fn the_installed_face_weight_rule_over_the_system_list() {
    use Style::{Italic as I, Normal as N};
    let lib = system();
    let w = |n: f32| (n, n);
    let four = |regular: &str, bold: &str, italic: &str, bold_italic: &str| {
        let mut v = vec![
            (regular.to_owned(), N, w(400.0)),
            (bold.to_owned(), N, w(700.0)),
            (italic.to_owned(), I, w(400.0)),
            (bold_italic.to_owned(), I, w(700.0)),
        ];
        v.sort_by(|a, b| a.0.cmp(&b.0));
        v
    };
    // Courier has no OS/2 table: its bold faces are bold through `head.macStyle` (fontdb reads 400).
    assert_eq!(
        installed_faces(&lib, "Courier"),
        four(
            "Courier",
            "Courier-Bold",
            "Courier-Oblique",
            "Courier-BoldOblique"
        )
    );
    // Chalkboard SE Light and Regular both have usWeightClass 400: the subfamily name decides.
    assert_eq!(
        installed_faces(&lib, "Chalkboard SE"),
        [
            ("ChalkboardSE-Bold".to_owned(), N, w(700.0)),
            ("ChalkboardSE-Light".to_owned(), N, w(300.0)),
            ("ChalkboardSE-Regular".to_owned(), N, w(400.0)),
        ]
    );
    // Marker Felt Thin (400) and Wide (700, BOLD bit) do not collide: no subfamily rule.
    assert_eq!(
        installed_faces(&lib, "Marker Felt"),
        [
            ("MarkerFelt-Thin".to_owned(), N, w(400.0)),
            ("MarkerFelt-Wide".to_owned(), N, w(700.0)),
        ]
    );
    assert_eq!(
        installed_faces(&lib, "Arial Rounded MT Bold"),
        [("ArialRoundedMTBold".to_owned(), N, w(400.0))]
    );
    assert_eq!(
        installed_faces(&lib, "Arial Black"),
        [("Arial-Black".to_owned(), N, w(900.0))]
    );
    assert_eq!(
        installed_faces(&lib, "Arial"),
        four(
            "ArialMT",
            "Arial-BoldMT",
            "Arial-ItalicMT",
            "Arial-BoldItalicMT"
        )
    );
    assert_eq!(
        installed_faces(&lib, "Courier New"),
        four(
            "CourierNewPSMT",
            "CourierNewPS-BoldMT",
            "CourierNewPS-ItalicMT",
            "CourierNewPS-BoldItalicMT"
        )
    );
    assert_eq!(
        installed_faces(&lib, "Georgia"),
        four(
            "Georgia",
            "Georgia-Bold",
            "Georgia-Italic",
            "Georgia-BoldItalic"
        )
    );
    assert_eq!(
        installed_faces(&lib, "Times"),
        four(
            "Times-Roman",
            "Times-Bold",
            "Times-Italic",
            "Times-BoldItalic"
        )
    );
    assert_eq!(
        installed_faces(&lib, "Comic Sans MS"),
        [
            ("ComicSansMS".to_owned(), N, w(400.0)),
            ("ComicSansMS-Bold".to_owned(), N, w(700.0)),
        ]
    );
    let mut helvetica = four(
        "Helvetica",
        "Helvetica-Bold",
        "Helvetica-Oblique",
        "Helvetica-BoldOblique",
    );
    helvetica.push(("Helvetica-Light".to_owned(), N, w(300.0)));
    helvetica.push(("Helvetica-LightOblique".to_owned(), I, w(300.0)));
    helvetica.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(installed_faces(&lib, "Helvetica"), helvetica);
}

/// The PostScript name of the face a CSS font resolves to (the chain's first face), and its issues.
#[cfg(target_os = "macos")]
fn resolved_face(lib: &FontLibrary, css: &str) -> (String, f32, Vec<FontIssue>) {
    let font = parse_font(css).unwrap();
    let res = lib.resolve(&font.families, req(font.weight, font.style));
    let (id, m) = res.faces[0];
    let name = lib.database().face(id).unwrap().post_script_name.clone();
    (name, m.weight, issues(lib, &res, "a"))
}

/// Regular, bold and italic requests over the system list resolve to the faces the weight rule
/// gives, with the expected issues.
#[cfg(target_os = "macos")]
#[test]
fn requests_over_the_system_list_resolve_to_the_expected_faces() {
    let lib = system();
    let none: Vec<FontIssue> = Vec::new();
    let cases: &[(&str, &str, f32, Vec<FontIssue>)] = &[
        ("20px Courier", "Courier", 400.0, none.clone()),
        ("bold 20px Courier", "Courier-Bold", 700.0, none.clone()),
        (
            "italic 20px Courier",
            "Courier-Oblique",
            400.0,
            none.clone(),
        ),
        (
            "bold italic 20px Courier",
            "Courier-BoldOblique",
            700.0,
            none.clone(),
        ),
        // 600 is bold: Courier-Bold (700), clamped to its own weight.
        ("600 20px monospace", "Courier-Bold", 700.0, none.clone()),
        (
            "20px 'Chalkboard SE'",
            "ChalkboardSE-Regular",
            400.0,
            none.clone(),
        ),
        (
            "300 20px 'Chalkboard SE'",
            "ChalkboardSE-Light",
            300.0,
            none.clone(),
        ),
        (
            "bold 20px 'Chalkboard SE'",
            "ChalkboardSE-Bold",
            700.0,
            none.clone(),
        ),
        (
            "italic 700 20px 'Chalkboard SE'",
            "ChalkboardSE-Bold",
            700.0,
            vec![FontIssue::MissingItalic("Chalkboard SE".into())],
        ),
        ("20px 'Marker Felt'", "MarkerFelt-Thin", 400.0, none.clone()),
        (
            "bold 20px 'Marker Felt'",
            "MarkerFelt-Wide",
            700.0,
            none.clone(),
        ),
        (
            "italic 20px 'Marker Felt'",
            "MarkerFelt-Thin",
            400.0,
            vec![FontIssue::MissingItalic("Marker Felt".into())],
        ),
        (
            "900 20px 'Arial Rounded MT Bold'",
            "ArialRoundedMTBold",
            400.0,
            vec![FontIssue::MissingBold("Arial Rounded MT Bold".into())],
        ),
        ("20px 'Arial Black'", "Arial-Black", 900.0, none.clone()),
        (
            "bold italic 20px Arial",
            "Arial-BoldItalicMT",
            700.0,
            none.clone(),
        ),
        (
            "bold 20px 'Courier New'",
            "CourierNewPS-BoldMT",
            700.0,
            none.clone(),
        ),
        ("italic 20px Georgia", "Georgia-Italic", 400.0, none.clone()),
        (
            "bold 20px 'Comic Sans MS'",
            "ComicSansMS-Bold",
            700.0,
            none.clone(),
        ),
        ("300 20px Helvetica", "Helvetica-Light", 300.0, none.clone()),
        // 500 on Helvetica (300, 400, 700): 400 (CSS Fonts 4).
        ("500 20px sans-serif", "Helvetica", 400.0, none.clone()),
        (
            "20px 'Segoe Print', 'Comic Sans MS'",
            "ComicSansMS",
            400.0,
            none.clone(),
        ),
    ];
    for (css, face, weight, want) in cases {
        let (got_face, got_weight, got_issues) = resolved_face(&lib, css);
        assert_eq!(
            (got_face.as_str(), got_weight, &got_issues),
            (*face, *weight, want),
            "{css}"
        );
    }
}

/// The canvas side of the one matcher (`resolve_font`): the face file and index of the chain, the
/// clamped weight, the fallback face of each codepoint the first face lacks (from the faces'
/// `cmap`), and the issues; text that draws nothing reports nothing.
#[cfg(target_os = "macos")]
#[test]
fn canvas_resolution_gives_files_weight_fallback_faces_and_issues() {
    use super::canvas::resolve_canvas;
    let lib = system();
    let file = |p: &Path| p.file_name().unwrap().to_string_lossy().into_owned();
    let r = resolve_canvas(
        &lib,
        "bold 20px Courier, Georgia",
        "a\u{E9}\u{1F600}\u{E000}",
    )
    .unwrap();
    assert_eq!((r.size_px, r.style, r.weight), (20.0, Style::Normal, 700.0));
    let faces: Vec<(String, u32)> = r.faces.iter().map(|f| (file(&f.path), f.index)).collect();
    // Courier.ttc face 1 is Courier-Bold; then Georgia Bold, then the fallback list.
    assert_eq!(
        faces,
        [
            ("Courier.ttc".to_owned(), 1),
            ("Georgia Bold.ttf".to_owned(), 0),
            ("Helvetica.ttc".to_owned(), 1),
            ("Apple Color Emoji.ttc".to_owned(), 0),
        ]
    );
    // The emoji is in Apple Color Emoji only; U+E000 in none (reported). Apple Color Emoji is
    // static, so drawing it at 700 is no canvas weight issue.
    assert_eq!(r.fallback, [('\u{1F600}', 3)]);
    assert_eq!(r.issues, [FontIssue::MissingGlyph('\u{E000}')]);
    // No family exists: Helvetica (the fallback list) is the first face; the family is reported.
    let r = resolve_canvas(&lib, "italic 300 12px 'BF Nope'", "x").unwrap();
    assert_eq!(
        (file(&r.faces[0].path), r.faces[0].index, r.weight, r.style),
        ("Helvetica.ttc".to_owned(), 5, 300.0, Style::Italic)
    );
    assert_eq!(r.issues, [FontIssue::MissingFamily("BF Nope".into())]);
    // Nothing drawn, nothing reported; the faces are the same.
    let empty = resolve_canvas(&lib, "italic 300 12px 'BF Nope'", "\u{200D}").unwrap();
    assert_eq!((empty.issues.len(), empty.faces.len()), (0, r.faces.len()));
    assert!(resolve_canvas(&lib, "nonsense", "x").is_none());
}

/// A registered face resolves to the file `registerFont` named, with its descriptor's clamping.
#[cfg(target_os = "macos")]
#[test]
fn canvas_resolution_of_a_registered_face_names_its_file() {
    use super::canvas::resolve_canvas;
    let sfns = installed_file(&system(), "SFNS.ttf");
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Var", &sfns, "100 900").unwrap();
    let lib = reg.library();
    let r = resolve_canvas(&lib, "950 20px 'BF Var'", "a").unwrap();
    assert_eq!(
        (r.faces[0].path.as_path(), r.faces[0].index, r.weight),
        (sfns.as_path(), 0, 900.0)
    );
    assert!(r.issues.is_empty());
}

/// The mark rule (Unicode 16.0, the data of `unicode-bidi` 0.3.18) and a zero advance: Oxtrope's own test font without `GDEF`,
/// with an empty `morx` so the shaper does not zero marks itself (`testdata/make-marks.py`, every glyph 500 of 1000 units). A
/// lone mark measures its advance, 0, as canvas does (not the 1 px `usvg` gives a zero-advance cluster in its text box); U+0897
/// (Mn, new in 16.0) has no advance after `x`; U+1171E (Mn in 15.1, Mc in 16.0) keeps its advance; U+20DD (Me, bidi class NSM:
/// the `ENCLOSING` list) keeps its advance; U+0CBF (Mn of bidi class L: the `OTHER_BIDI` list) has none.
#[test]
fn measure_text_of_marks_and_zero_advances() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/src/fonts/testdata/marks.ttf");
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Marks", Path::new(path), "400").unwrap();
    let lib = reg.library();
    let w = |text: &str| measure_text(&lib, text, "100px 'BF Marks'");
    assert_eq!(w("x"), 50.0);
    assert_eq!(w("\u{301}"), 0.0);
    assert_eq!(w("\u{301}\u{301}"), 0.0);
    assert_eq!(w("x\u{301}"), 50.0);
    assert_eq!(w("x\u{897}"), 50.0);
    assert_eq!(w("x\u{1171E}"), 100.0);
    assert_eq!(w("x\u{20DD}"), 100.0);
    assert_eq!(w("x\u{CBF}"), 50.0);
    // The same in installed faces: a lone mark has no advance.
    let lib = system();
    for font in ["100px 'Chalkboard SE'", "100px Helvetica", "100px Arial"] {
        assert_eq!(measure_text(&lib, "\u{301}", font), 0.0, "{font}");
    }
}

/// Oxtrope's own test font with a `wght` and an `ital` axis and no `slnt` axis
/// (`testdata/make-ital-axes.py`; no installed macOS font has such axes). At `ital` 1 every advance
/// is 1.5 times wider.
fn ital_axes() -> Arc<FontLibrary> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/fonts/testdata/ital-axes.ttf"
    );
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Ital", Path::new(path), "100 900").unwrap();
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/fonts/testdata/italic-static.ttf"
    );
    reg.register("BF Static", Path::new(path), "400").unwrap();
    reg.library()
}

/// `oblique` matched to an italic that is an `ital` axis instance draws that instance (`'ital' 1`),
/// and `measure_text` measures the same face; canvas gets the axis from `resolve_font`
/// (`CanvasFont::ital`). No missing-italic report: the face has the italic.
#[test]
fn oblique_on_an_ital_axis_measures_the_ital_instance() {
    let lib = ital_axes();
    let w = |css: &str| measure_text(&lib, "HaH", css);
    let upright = w("20px 'BF Ital'");
    let italic = w("italic 20px 'BF Ital'");
    assert!(
        (italic - upright * 1.5).abs() < 0.5,
        "{italic} vs {upright}"
    );
    assert_eq!(w("oblique 20px 'BF Ital'"), italic);
    assert_eq!(
        w("oblique 950 20px 'BF Ital'"),
        w("italic 900 20px 'BF Ital'")
    );
    // `H` falls back from the static italic face to "BF Ital", drawn at `ital` 1.
    let chain = "oblique 20px 'BF Static', 'BF Ital'";
    let fallback = measure_text(&lib, "xH", chain) - measure_text(&lib, "x", chain);
    assert!(
        (fallback - measure_text(&lib, "H", "italic 20px 'BF Ital'")).abs() < 0.01,
        "{fallback}"
    );
    for (css, ital) in [
        ("oblique 20px 'BF Ital'", true),
        ("italic 20px 'BF Ital'", true),
        ("20px 'BF Ital'", false),
        ("oblique 20px Helvetica", false),
        ("oblique 20px 'BF Static'", false),
    ] {
        let font = super::canvas::resolve_canvas(&lib, css, "HaH").unwrap();
        assert_eq!(font.ital, ital, "{css}");
        if css.contains("BF ") {
            assert!(font.issues.is_empty(), "{css}: {:?}", font.issues);
        }
    }
    // A later family drawn as its `ital` instance: canvas lays it out as SVG and `measure_text` do,
    // so nothing is reported.
    let chain = "oblique 20px 'BF Static', 'BF Ital'";
    let font = super::canvas::resolve_canvas(&lib, chain, "xHaH").unwrap();
    assert!(!font.ital);
    assert!(font.issues.is_empty(), "{:?}", font.issues);
}

/// Oxtrope's own test font with a `wght` (100–900) and a `slnt` (-20–0) axis and no `ital` axis
/// (`testdata/make-slnt-axis.py`), with the static italic face. At `slnt` -20 every advance is 1.4
/// times wider, linear in between (1.28 at -14).
fn slnt_axis() -> Arc<FontLibrary> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/fonts/testdata/slnt-axis.ttf"
    );
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Slnt", Path::new(path), "100 900").unwrap();
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/fonts/testdata/italic-static.ttf"
    );
    reg.register("BF Static", Path::new(path), "400").unwrap();
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/fonts/testdata/ital-axes.ttf"
    );
    reg.register("BF Ital", Path::new(path), "100 900").unwrap();
    reg.library()
}

/// `italic`/`oblique` on a face with a `slnt` axis and no `ital` axis draws `'slnt' -14`, clamped
/// to the axis range, in `measure_text` (and SVG) and in canvas (`CanvasFont::slnt`); a later
/// face's `slnt` instance is drawn slanted, nothing reported.
#[test]
fn italic_or_oblique_on_a_slnt_axis_draws_slnt_minus_14() {
    let lib = slnt_axis();
    let w = |css: &str| measure_text(&lib, "HaH", css);
    let upright = w("20px 'BF Slnt'");
    let italic = w("italic 20px 'BF Slnt'");
    assert!(
        (italic - upright * 1.28).abs() < 0.5,
        "{italic} vs {upright}"
    );
    assert_eq!(w("oblique 20px 'BF Slnt'"), italic);
    assert_eq!(StyleAxis::slnt((-20.0, 0.0)), StyleAxis::Slnt(-14.0));
    assert_eq!(StyleAxis::slnt((-10.0, 0.0)), StyleAxis::Slnt(-10.0));
    assert_eq!(StyleAxis::slnt((-5.0, 5.0)), StyleAxis::Slnt(-5.0));
    assert_eq!(StyleAxis::Slnt(-14.0).css(), "'slnt' -14");
    assert_eq!(StyleAxis::Ital.css(), "'ital' 1");
    for (css, ital, slnt) in [
        ("italic 20px 'BF Slnt'", false, Some(-14.0)),
        ("oblique 20px 'BF Slnt'", false, Some(-14.0)),
        ("20px 'BF Slnt'", false, None),
        ("italic 20px 'BF Ital'", true, None),
        ("italic 20px 'BF Static'", false, None),
    ] {
        let font = super::canvas::resolve_canvas(&lib, css, "HaH").unwrap();
        assert_eq!((font.ital, font.slnt), (ital, slnt), "{css}");
        assert!(font.issues.is_empty(), "{css}: {:?}", font.issues);
    }
    let chain = "italic 20px 'BF Static', 'BF Slnt'";
    let font = super::canvas::resolve_canvas(&lib, chain, "xH").unwrap();
    assert_eq!(font.slnt, None);
    assert!(font.issues.is_empty(), "{:?}", font.issues);
    // `measure_text` draws the later face slanted.
    let fallback = measure_text(&lib, "xH", chain) - measure_text(&lib, "x", chain);
    assert!(
        (fallback - measure_text(&lib, "H", "italic 20px 'BF Slnt'")).abs() < 0.01,
        "{fallback}"
    );
}

/// A font whose `fvar` gives the `slnt` axis inverted (minimum 0, maximum -20;
/// `testdata/make-slnt-axis.py`) is read low to high: `italic` resolves to `'slnt' -14` in canvas
/// and `measure_text` without a clamp panic.
#[test]
fn an_inverted_slnt_axis_range_is_read_low_to_high() {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/fonts/testdata/slnt-inverted.ttf"
    );
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Inverted", Path::new(path), "100 900")
        .unwrap();
    let lib = reg.library();
    let font = super::canvas::resolve_canvas(&lib, "italic 20px 'BF Inverted'", "HaH").unwrap();
    assert_eq!(font.slnt, Some(-14.0));
    assert!(measure_text(&lib, "HaH", "italic 20px 'BF Inverted'") > 0.0);
    assert_eq!(StyleAxis::slnt((0.0, -10.0)), StyleAxis::Slnt(-10.0));
}

/// Oxtrope's own test font with a `wght`, an `ital` (0–1) and a `slnt` (-20–0) axis
/// (`testdata/make-slnt-axis.py`): every advance is 1.5 times wider at `ital` 1 and 1.28 times at
/// `slnt` -14.
const ITAL_SLNT_AXES: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/fonts/testdata/ital-slnt-axes.ttf"
);

/// `oblique` on a face with both an `ital` and a `slnt` axis is drawn as `'slnt' -14` (clamped to
/// the axis range) in `measure_text` and canvas; `italic` on it stays `'ital' 1`.
#[test]
fn oblique_on_a_face_with_ital_and_slnt_axes_draws_slnt_minus_14() {
    let mut reg = FontRegistry::new(Vec::new());
    reg.register("BF Both", Path::new(ITAL_SLNT_AXES), "100 900")
        .unwrap();
    let lib = reg.library();
    let w = |css: &str| measure_text(&lib, "HaH", css);
    let upright = w("20px 'BF Both'");
    let oblique = w("oblique 20px 'BF Both'");
    let italic = w("italic 20px 'BF Both'");
    assert!(
        (oblique - upright * 1.28).abs() < 0.5,
        "{oblique} vs {upright}"
    );
    assert!(
        (italic - upright * 1.5).abs() < 0.5,
        "{italic} vs {upright}"
    );
    for (css, ital, slnt) in [
        ("oblique 20px 'BF Both'", false, Some(-14.0)),
        ("italic 20px 'BF Both'", true, None),
        ("20px 'BF Both'", false, None),
    ] {
        let font = super::canvas::resolve_canvas(&lib, css, "HaH").unwrap();
        assert_eq!((font.ital, font.slnt), (ital, slnt), "{css}");
        assert!(font.issues.is_empty(), "{css}: {:?}", font.issues);
    }
}

/// Fractional advances (`vendor/usvg.patch`): Oxtrope's own variable test font
/// (`testdata/make-var-advances.py`) at weight 500, between its masters 100 and 900, has advances
/// that end in half a unit (`a` 550.5, `n` 570.5 of 1000); `measure_text` keeps the fraction.
#[test]
fn measure_text_keeps_the_fraction_of_interpolated_advances() {
    let mut reg = FontRegistry::new(Vec::new());
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/fonts/testdata/var-advances.ttf"
    );
    reg.register("BF Var Advances", std::path::Path::new(path), "100 900")
        .unwrap();
    let lib = reg.library();
    let size = 200.0;
    let w = measure_text(&lib, &"a".repeat(10), "500 200px 'BF Var Advances'");
    assert!((w - 10.0 * 550.5 / 1000.0 * size).abs() < 1e-3, "{w}");
    let w = measure_text(&lib, "anan", "500 200px 'BF Var Advances'");
    assert!(
        (w - 2.0 * (550.5 + 570.5) / 1000.0 * size).abs() < 1e-3,
        "{w}"
    );
}

/// A copy of Oxtrope's own test font `marks.ttf` ("BF Marks", glyph `x`) in a fresh directory, with
/// `head.fontRevision` set to `revision` (16.16; table checksums are not checked by the parsers).
fn marks_copy(name: &str, revision: u32) -> PathBuf {
    let src = concat!(env!("CARGO_MANIFEST_DIR"), "/src/fonts/testdata/marks.ttf");
    let mut bytes = std::fs::read(src).unwrap();
    let u16_at = |b: &[u8], o: usize| usize::from(u16::from_be_bytes([b[o], b[o + 1]]));
    let u32_at =
        |b: &[u8], o: usize| u32::from_be_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]) as usize;
    let head = (0..u16_at(&bytes, 4))
        .map(|i| 12 + 16 * i)
        .find(|&r| &bytes[r..r + 4] == b"head")
        .map(|r| u32_at(&bytes, r + 8))
        .unwrap();
    bytes[head + 4..head + 8].copy_from_slice(&revision.to_be_bytes());
    let dir = std::env::temp_dir().join(format!("ox-resolved-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("marks.ttf");
    std::fs::write(&path, bytes).unwrap();
    path
}

/// `FinishReport.fonts`: every face file the library resolved for drawing or measuring, system and
/// registered, once per file, sorted by path; the version is the face's `head.fontRevision` and a
/// hash of the file's bytes. A face only listed as a candidate (the rest of the fallback list) is
/// not resolved; a rebuild after a registration keeps what was resolved.
#[cfg(target_os = "macos")]
#[test]
fn resolved_files_are_the_faces_drawn_or_measured_with_their_versions() {
    let copy = marks_copy("a", 0x0001_8000);
    let mut reg = FontRegistry::new(Vec::new());
    // Measured before a later registration rebuilds the library.
    assert!(measure_text(&reg.library(), "Hi", "20px Georgia") > 0.0);
    reg.register("BF Copy", &copy, "400").unwrap();
    let lib = reg.library();
    // `measure_text` (usvg) resolves the registered face.
    assert_eq!(measure_text(&lib, "x", "100px 'BF Copy'"), 50.0);
    // Canvas: the first face even without text; with text, the fallback face of a codepoint.
    super::canvas::resolve_canvas(&lib, "16px Courier", "").unwrap();
    let font = super::canvas::resolve_canvas(&lib, "16px 'BF Copy'", "xA").unwrap();
    assert_eq!(font.fallback.len(), 1);
    // An SVG `<text>` (the rasterizer's parse) resolves its face through `LibraryResolver`.
    let resolver = LibraryResolver::new(lib.clone());
    let resolvers = Resolvers {
        font: &resolver,
        ..Resolvers::default()
    };
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><text y="15" font-family="Arial">Hi</text></svg>"#;
    lib.mark_drawn(&Tree::from_str(svg, &Options::default(), &resolvers).unwrap());
    // A codepoint no face covers: `usvg` loads every fallback candidate looking for it, but its
    // missing-glyph box comes from the span's face, so only that face is recorded.
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><text y="15" font-family="Georgia">a&#xE000;</text></svg>"#;
    let tree = Tree::from_str(svg, &Options::default(), &resolvers).unwrap();
    let drawn: Vec<_> = tree
        .font_keys()
        .filter_map(|k| lib.id(k.0))
        .filter_map(|id| lib.face_file(id))
        .map(|(p, _)| p)
        .collect();
    assert_eq!(drawn, [installed_file(&lib, "Georgia.ttf")]);
    lib.mark_drawn(&tree);

    let files = reg.resolved_files().report();
    let paths: Vec<PathBuf> = files.iter().map(|f| f.path.clone()).collect();
    let mut expect = vec![
        copy.clone(),
        installed_file(&lib, "Courier.ttc"),
        installed_file(&lib, "Helvetica.ttc"),
        installed_file(&lib, "Georgia.ttf"),
        installed_file(&lib, "Arial.ttf"),
    ];
    expect.sort();
    assert_eq!(paths, expect, "Apple Color Emoji and Times drew no glyph");
    let bytes = std::fs::read(&copy).unwrap();
    let hash: String = {
        use sha2::{Digest, Sha256};
        Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    };
    let copied = files.iter().find(|f| f.path == copy).unwrap();
    assert_eq!(copied.version, format!("1.500 sha256:{hash}"));
    for f in &files {
        let (rev, hash) = f.version.split_once(" sha256:").unwrap();
        assert!(rev.parse::<f64>().is_ok() && hash.len() == 64, "{f:?}");
    }

    // A changed file (another revision, other bytes) gives another version; the same file the same.
    let changed = marks_copy("b", 0x0002_0000);
    let version = |path: &Path| {
        let mut reg = FontRegistry::new(Vec::new());
        reg.register("BF Copy", path, "400").unwrap();
        measure_text(&reg.library(), "x", "100px 'BF Copy'");
        let files = reg.resolved_files().report();
        assert_eq!(files.len(), 1, "{files:?}");
        files[0].version.clone()
    };
    assert_eq!(version(&copy), copied.version);
    assert_ne!(version(&changed), copied.version);
    assert!(version(&changed).starts_with("2.000 sha256:"));
    for p in [copy, changed] {
        std::fs::remove_dir_all(p.parent().unwrap()).unwrap();
    }
}

/// `FinishReport.fonts` for a WOFF or WOFF2 file: the path `registerFont` named, the revision of
/// the font it carries and the SHA-256 of the file's own bytes (so the file can be checked against
/// it), not of the decoded font.
#[test]
fn a_resolved_woff_file_is_reported_with_the_hash_of_its_own_bytes() {
    for name in ["runs.woff", "runs.woff2"] {
        let path = testdata(name);
        let mut reg = FontRegistry::new(Vec::new());
        reg.register("BF Runs", &path, "400").unwrap();
        assert!(measure_text(&reg.library(), "ab", "20px 'BF Runs'") > 0.0);
        let files = reg.resolved_files().report();
        let hash: String = {
            use sha2::{Digest, Sha256};
            Sha256::digest(std::fs::read(&path).unwrap())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        assert_eq!(files.len(), 1, "{files:?}");
        assert_eq!(files[0].path, path);
        assert_eq!(files[0].version, format!("1.000 sha256:{hash}"));
    }
}
