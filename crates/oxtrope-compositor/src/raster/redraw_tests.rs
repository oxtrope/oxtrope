//! The redraw of what changed: a raster made from the layer's last one has every byte of the raster of an
//! empty cache, for the documents of `crop_tests` beside a moving element and for random documents under
//! random changes.

use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
use std::time::{Duration, Instant};

use super::crop_tests::{Fixture, SIDE, cases, difference};
use super::{CACHE_BYTES, RasterCache, RasterRef};
use crate::painted::Painted;

const ALIGN: usize = 16;

fn cache() -> RasterCache {
    RasterCache::new(ALIGN).unwrap()
}

/// The steps drawn and the steps there were of each raster made from a last one since the last call.
fn redrawn(cache: &RasterCache) -> Vec<(usize, usize)> {
    std::mem::take(&mut *cache.redrawn.lock().unwrap())
}

/// The painted cells of a raster that its marks miss, if any: the tiles would not draw them.
pub(super) fn unmarked(r: &RasterRef) -> Option<String> {
    let t = r.texture();
    let missing = t
        .painted
        .unwrap()
        .missing(&Painted::scan(t.rgba, t.width, t.height));
    (missing > 0).then(|| format!("{missing} painted cells not marked"))
}

/// Where a raster differs from the one an empty cache makes, or is painted without a mark, if it is.
fn wrong(got: &Option<RasterRef>, want: &Option<RasterRef>) -> Option<String> {
    let (got, want) = match (got, want) {
        (Some(got), Some(want)) => (got, want),
        (None, None) => return None,
        _ => return Some("one raster is empty".to_owned()),
    };
    if let Some(why) = unmarked(got).or_else(|| unmarked(want)) {
        return Some(why);
    }
    let at = |r: &RasterRef| (r.origin(), r.width(), r.height(), r.padded_width());
    if at(got) != at(want) {
        return Some(format!("{:?}, not {:?}", at(got), at(want)));
    }
    let (n, max, first) = difference(got.pixels(), want.pixels(), got.padded_width());
    (n > 0).then(|| format!("{n} bytes differ by up to {max}, first {first:?}"))
}

fn svg((w, h): (u32, u32), body: &str) -> String {
    format!(r#"<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}">{body}</svg>"#)
}

/// The marks are those of the steps, not of their box: of a document of one step, of several, and of a
/// group whose steps lie apart; and of the whole document when only a part of it was drawn again.
#[test]
fn the_marks_are_the_steps_of_the_document() {
    let fixture = Fixture::new();
    let size = (640, 480);
    let dot = |x: u32, y: u32| format!(r#"<rect x="{x}" y="{y}" width="8" height="8"/>"#);
    let ends = dot(8, 8) + &dot(620, 460);
    let docs = [
        (dot(300, 200), 1),
        (ends.clone(), 2),
        (format!(r#"<g opacity=".5">{ends}</g>"#), 2),
        (format!(r#"<g opacity=".5">{ends}{}</g>"#, dot(300, 200)), 3),
    ];
    let cache = cache();
    for (body, dots) in docs {
        // The second time with the last dot moved.
        for body in [body.clone(), body.replacen("x=\"620\"", "x=\"610\"", 1)] {
            let r = fixture
                .layer_raster(&cache, &svg(size, &body), size)
                .unwrap();
            assert_eq!(unmarked(&r), None, "{body}");
            // 8 px and the margin of 4 around them, rounded out to cells.
            let marked = r.texture().painted.unwrap().count();
            assert!(
                (1..=dots * 3 * 5).contains(&marked),
                "{body}: {marked} cells"
            );
        }
    }
    assert!(redrawn(&cache).iter().any(|(some, all)| some < all));
}

/// Every document of the crop's table (filters, masks, clip paths, thin and long-mitred strokes,
/// curves the frame cuts, text, patterns, images, gradients) under and over an element that moves
/// across it by fractions of a px.
#[test]
fn a_mover_beside_every_table_document_gives_the_bytes_of_a_full_redraw() {
    let fixture = Fixture::new();
    let mut bad = Vec::new();
    let mut spared = 0;
    for case in cases() {
        let cache = cache();
        for step in 0..3u32 {
            let (x, y) = (232.3 + 9.7 * f64::from(step), 251.6 + 7.3 * f64::from(step));
            let mover = format!(
                r##"<g opacity=".8" transform="rotate({step} 300 300)"><path d="M{x} {y}q30 5 40 45t-60 -9z" fill="#0a8" stroke="#208" stroke-width="1.5"/></g>"##
            );
            // Something in two corners, so that the crop does not follow the mover.
            let ends = format!(
                r#"<rect width="3" height="3"/><rect x="{0}" y="{0}" width="3" height="3"/>"#,
                SIDE - 3
            );
            let doc = case
                .svg
                .replacen("</svg>", &format!("{mover}{ends}</svg>"), 1);
            let got = fixture.raster(&cache, &doc, SIDE);
            let want = fixture.raster(&self::cache(), &doc, SIDE);
            if let Some(why) = wrong(&got, &want) {
                bad.push(format!("{}, step {step}: {why}", case.name));
            }
            spared += redrawn(&cache)
                .iter()
                .filter(|(some, all)| some < all)
                .count();
        }
    }
    assert!(bad.is_empty(), "{}:\n{}", bad.len(), bad.join("\n"));
    assert!(
        spared > cases().len(),
        "redrawn in part only {spared} times"
    );
}

/// A small deterministic generator (splitmix64).
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }

    fn range(&mut self, from: f64, to: f64) -> f64 {
        let v = from + (to - from) * (self.next() >> 11) as f64 / (1u64 << 53) as f64;
        (v * 100.0).round() / 100.0
    }

    fn color(&mut self) -> String {
        format!("#{:06x}", self.next() & 0xff_ffff)
    }
}

/// One element of a random document.
#[derive(Clone)]
struct Element {
    kind: usize,
    x: f64,
    y: f64,
    turn: f64,
    size: f64,
    fill: String,
    stroke: String,
    width: f64,
    opacity: f64,
    /// Its paint server, clip path, mask or filter in [`defs`], where its kind has one.
    def: usize,
}

const KINDS: usize = 19;

impl Element {
    fn new(r: &mut Random, (w, h): (u32, u32)) -> Self {
        Self {
            kind: r.below(KINDS),
            // Past every edge of the frame too.
            x: r.range(-30.0, f64::from(w) + 30.0),
            y: r.range(-30.0, f64::from(h) + 30.0),
            turn: r.range(-180.0, 180.0),
            size: r.range(3.0, 45.0),
            fill: r.color(),
            stroke: r.color(),
            width: [0.13, 0.5, 1.0, 2.7, 9.0][r.below(5)],
            opacity: if r.below(3) == 0 {
                r.range(0.05, 1.0)
            } else {
                1.0
            },
            def: r.below(2),
        }
    }

    /// One thing about it changes.
    fn change(&mut self, r: &mut Random, size: (u32, u32)) {
        let other = Self::new(r, size);
        match r.below(9) {
            0 | 1 => {
                self.x += r.range(-0.9, 0.9);
                self.y += r.range(-0.9, 0.9);
            }
            2 => (self.x, self.y) = (other.x, other.y),
            3 => self.turn = other.turn,
            4 => self.fill = other.fill,
            5 => (self.stroke, self.width) = (other.stroke, other.width),
            6 => self.opacity = other.opacity,
            7 => self.size = other.size,
            _ => self.def = other.def,
        }
    }

    fn markup(&self) -> String {
        let Self {
            x,
            y,
            turn,
            size: s,
            fill,
            stroke,
            width,
            opacity,
            def,
            ..
        } = self;
        let paint = format!(
            r#"fill="{fill}" stroke="{stroke}" stroke-width="{width}" opacity="{opacity}""#
        );
        let place = format!(r#"transform="translate({x} {y}) rotate({turn})""#);
        let curve = format!("M{} {}C{s} 0 0 {s} {s} {s}Q0 {s} {} 3Z", -s, -s / 2.0, -s);
        let rect = format!(
            r#"x="{}" y="{}" width="{s}" height="{}""#,
            -s / 2.0,
            -s / 3.0,
            s * 0.7
        );
        match self.kind {
            0 => format!(r#"<rect x="{x}" y="{y}" width="{s}" height="{s}" {paint}/>"#),
            1 => format!(r#"<circle cx="{x}" cy="{y}" r="{s}" {paint}/>"#),
            2 => format!(r#"<path d="{curve}" {place} {paint}/>"#),
            3 => format!(
                r#"<path d="M0 0L{s} 4L0 8" {place} fill="none" stroke="{stroke}" stroke-width="{width}" stroke-miterlimit="20"/>"#
            ),
            4 => format!(
                r#"<g {place}><path d="{curve}" transform="scale(1 .1)" fill="none" stroke="{stroke}" stroke-width="{width}"/></g>"#
            ),
            5 => format!(
                r#"<path d="{curve}" {place} fill="none" stroke="{stroke}" stroke-width="{width}" stroke-dasharray="5 {}" stroke-linecap="square"/>"#,
                1.0 + s / 9.0
            ),
            6 => format!(r##"<rect {rect} {place} fill="url(#lin{def})" opacity="{opacity}"/>"##),
            7 => format!(
                r##"<path d="{curve}" {place} fill="url(#rad{def})" stroke="url(#lin{def})" stroke-width="{width}"/>"##
            ),
            8 => format!(r##"<rect {rect} {place} fill="url(#pat{def})"/>"##),
            9 => format!(r##"<use href="#sym{def}" {place} fill="{fill}" opacity="{opacity}"/>"##),
            10 => format!(
                r##"<g {place} clip-path="url(#clip{def})"><path d="{curve}" {paint}/></g>"##
            ),
            11 => format!(r##"<g {place} mask="url(#mask{def})"><rect {rect} {paint}/></g>"##),
            12 => format!(
                r##"<g transform="translate({x} {y})" filter="url(#blur{def})"><rect {rect} {paint}/></g>"##
            ),
            13 => format!(r##"<g {place} filter="url(#blur{def})"><rect {rect} {paint}/></g>"##),
            14 => format!(
                r##"<g {place} opacity="{opacity}"><circle r="{s}" fill="{fill}"/><g transform="skewX(9)"><rect {rect} fill="{stroke}"/></g></g>"##
            ),
            15 => format!(
                r##"<text {place} font-family="Arial" font-size="{s}" fill="{fill}">Wag{def}</text>"##
            ),
            16 => format!(
                r##"<image href="{}" {rect} {place} opacity="{opacity}"/>"##,
                ["px.png", "doc.svg"][*def]
            ),
            17 => format!(
                r##"<g {place}><path d="{curve}" fill="{fill}" mix-blend-mode="multiply"/></g>"##
            ),
            _ => format!(r##"<rect {rect} {place} fill="url(#bf2d-{def})"/>"##),
        }
    }
}

/// The definitions the elements name, two of each, drawn with the colours and lengths of `v`.
fn defs(v: &[f64; 2], colors: &[String; 2]) -> String {
    (0..2)
        .map(|i| {
            let (v, c) = (v[i], &colors[i]);
            format!(
                r##"<linearGradient id="lin{i}"><stop stop-color="{c}"/><stop offset="{v}" stop-color="#fff" stop-opacity=".3"/></linearGradient>
<radialGradient id="rad{i}" cx="{v}"><stop stop-color="#024"/><stop offset="1" stop-color="{c}"/></radialGradient>
<conicGradient id="bf2d-{i}" startAngle="{}"><stop stop-color="{c}"/><stop offset="1" stop-color="#ff0"/></conicGradient>
<pattern id="pat{i}" width="7" height="6" patternUnits="userSpaceOnUse"><rect width="{}" height="3" fill="{c}"/></pattern>
<g id="sym{i}"><rect x="-9" y="-5" width="18" height="{}"/><circle r="6" fill="{c}"/></g>
<clipPath id="clip{i}"><circle r="{}"/></clipPath>
<mask id="mask{i}" maskUnits="userSpaceOnUse" x="-40" y="-40" width="80" height="80"><rect x="-9" y="-9" width="30" height="30" fill="{c}"/></mask>
<filter id="blur{i}"><feGaussianBlur stdDeviation="{}"/></filter>"##,
                v * 90.0,
                2.0 + v * 4.0,
                4.0 + v * 9.0,
                5.0 + v * 20.0,
                0.5 + v * 3.0
            )
        })
        .collect()
}

/// The attributes of the group a third of a random document's elements are in, most of which give it
/// a layer: none, an opacity, a clip path, a mask, both, a filter, a blend mode.
const WRAPS: [&str; 7] = [
    "",
    r#"opacity=".6""#,
    r##"clip-path="url(#wide)""##,
    r##"mask="url(#fade)""##,
    r##"clip-path="url(#wide)" mask="url(#fade)" opacity=".8""##,
    r##"filter="url(#blur1)""##,
    r#"mix-blend-mode="multiply""#,
];

/// The size of random document `seed` and the document at each of `steps` steps, each a few changes
/// after the one before.
fn random_documents(seed: u64, steps: usize) -> ((u32, u32), Vec<String>) {
    let r = &mut Random(seed);
    // Below and above the crop's least size; a width of its own padding.
    let size = [(227, 150), (320, 200), (640, 480)][r.below(3)];
    let count = [1, 3, 12, 40][r.below(4)] + r.below(4);
    let mut elements: Vec<Element> = (0..count).map(|_| Element::new(r, size)).collect();
    let mut lengths = [r.range(0.1, 1.0), r.range(0.1, 1.0)];
    let mut colors = [r.color(), r.color()];
    let mut group = (0.0, r.below(WRAPS.len()));
    let mut out = Vec::new();
    for _ in 0..steps {
        let draw = |elements: &[Element]| elements.iter().map(Element::markup).collect::<String>();
        let (first, rest) = elements.split_at(elements.len() / 3);
        out.push(svg(
            size,
            &format!(
                r##"{}<clipPath id="wide"><circle cx="110" cy="80" r="{}"/></clipPath><mask id="fade" maskUnits="userSpaceOnUse" x="0" y="0" width="700" height="500"><rect width="700" height="500" fill="url(#lin0)"/></mask><g transform="translate({} 0)" {}>{}</g><svg width="{}" height="{}">{}</svg>"##,
                defs(&lengths, &colors),
                99.0 + lengths[1],
                group.0,
                WRAPS[group.1],
                draw(first),
                size.0 - 9 * (seed % 2) as u32,
                size.1,
                draw(rest)
            ),
        ));
        for _ in 0..1 + r.below(3) {
            let i = r.below(elements.len());
            match r.below(14) {
                0 => elements.insert(i, Element::new(r, size)),
                1 if elements.len() > 1 => drop(elements.remove(i)),
                2 => {
                    let j = r.below(elements.len());
                    elements.swap(i, j);
                }
                3 => group.0 = r.range(-3.0, 3.0),
                4 => group.1 = r.below(WRAPS.len()),
                5 => lengths[r.below(2)] = r.range(0.1, 1.0),
                6 => colors[r.below(2)] = r.color(),
                _ => elements[i].change(r, size),
            }
        }
    }
    (size, out)
}

/// Random documents, each changed step by step: elements moved (by fractions of a px, or anywhere,
/// also past the edges), turned, repainted, resized, added, removed and reordered, alone and several
/// at a time, at the top, in a group whose transform or attributes change ([`WRAPS`]) or in an inner
/// `<svg>`, and definitions changed under the elements that name them. Every raster is the one an
/// empty cache makes.
#[test]
fn random_changes_give_the_bytes_of_a_full_redraw() {
    /// What the documents of some seeds gave: the wrong ones, parts drawn, all parts, steps that drew
    /// only a part, steps.
    #[derive(Default)]
    struct Tally {
        bad: Vec<String>,
        some: usize,
        all: usize,
        partly: usize,
        steps: usize,
    }
    let run = |seeds: &mut dyn Iterator<Item = u64>| {
        let fixture = Fixture::new();
        let mut t = Tally::default();
        for seed in seeds {
            let (size, docs) = random_documents(seed, 10);
            let cache = cache();
            for (step, doc) in docs.iter().enumerate() {
                let got = fixture.layer_raster(&cache, doc, size);
                let want = fixture.layer_raster(&self::cache(), doc, size);
                if let Some(why) = wrong(&got, &want) {
                    t.bad.push(format!("seed {seed}, step {step}: {why}"));
                }
                t.steps += usize::from(step > 0);
                for n in redrawn(&cache) {
                    t.some += n.0;
                    t.all += n.1;
                    t.partly += usize::from(n.0 < n.1);
                }
            }
        }
        t
    };
    const THREADS: usize = 4;
    let t = std::thread::scope(|scope| {
        let parts: Vec<_> = (0..THREADS)
            .map(|k| scope.spawn(move || run(&mut (0..120u64).skip(k).step_by(THREADS))))
            .collect();
        parts.into_iter().fold(Tally::default(), |mut sum, part| {
            let t = part.join().unwrap();
            sum.bad.extend(t.bad);
            sum.some += t.some;
            sum.all += t.all;
            sum.partly += t.partly;
            sum.steps += t.steps;
            sum
        })
    });
    assert!(t.bad.is_empty(), "{}:\n{}", t.bad.len(), t.bad.join("\n"));
    // Not proved by full redraws.
    assert!(
        t.partly * 2 > t.steps && t.some * 3 < t.all * 2,
        "{} of {} steps drew only a part, {} of {} parts",
        t.partly,
        t.steps,
        t.some,
        t.all
    );
}

/// `n` still shapes and one moving element inside, the shape of the `LargeSvg` probe
/// (`packages/cli/test/scenes/heavy2d`): in an inner `<svg>`, whose viewport clips.
fn large(n: usize, x: f64) -> String {
    let r = &mut Random(7);
    let mut body = String::new();
    for i in 0..n {
        if i == n / 2 {
            body += &format!(r##"<circle cx="{x}" cy="200" r="12" fill="#fc3" stroke="#420"/>"##);
        }
        let (x, y) = (r.range(0.0, 640.0), r.range(0.0, 480.0));
        let (fill, stroke) = (r.color(), r.color());
        body += &format!(
            r#"<path d="M{x} {y}q9 2 14 11t-20 -3z" fill="{fill}" stroke="{stroke}" stroke-width="2"/>"#
        );
    }
    svg(
        (640, 480),
        &format!(
            r#"<g transform="matrix(1,0,0,1,0,0)"><svg width="640" height="480">{body}</svg></g>"#
        ),
    )
}

/// The probe's shape: a moving element among many still ones redraws only the few it passes, also
/// while a frame in flight holds the last raster, which stays as it was, and for frames in any
/// order; another layer's raster is not taken for this one's.
#[test]
fn one_moving_element_redraws_only_the_parts_around_it() {
    let fixture = Fixture::new();
    let size = (640, 480);
    let cache = cache();
    let mut in_flight = Vec::new();
    for (frame, x) in [100.0, 103.3, 106.6, 300.2, 103.4, 500.0]
        .into_iter()
        .enumerate()
    {
        let doc = large(500, x);
        let raster = fixture.layer_raster(&cache, &doc, size);
        cache.end_frame();
        let want = fixture.layer_raster(&self::cache(), &doc, size);
        assert_eq!(wrong(&raster, &want), None, "frame {frame}");
        match redrawn(&cache)[..] {
            [] => assert_eq!(frame, 0),
            [(some, 501)] => assert!((1..60).contains(&some), "frame {frame} drew {some} parts"),
            ref other => panic!("frame {frame}: {other:?}"),
        }
        in_flight.push((raster, want));
    }
    for (raster, want) in &in_flight {
        assert_eq!(wrong(raster, want), None, "a raster in flight changed");
    }
    // The same document at another size, and one with a smaller viewport, start over.
    fixture.layer_raster(&cache, &large(500, 1.0), (600, 480));
    assert_eq!(redrawn(&cache), []);
    let smaller = large(500, 1.0).replacen(r#"width="640""#, r#"width="333.5""#, 1);
    let got = fixture.layer_raster(&cache, &smaller, size);
    assert_eq!(redrawn(&cache), []);
    assert_eq!(
        wrong(&got, &fixture.layer_raster(&self::cache(), &smaller, size)),
        None
    );
}

/// What a raster keeps for the next one counts in the cache's bytes (32 bytes a step; no document,
/// no tree and no second raster), stays within the bound, and goes at the Governor's Soft level,
/// after which the layer is drawn whole.
#[test]
fn the_kept_parts_count_in_the_bound_and_go_at_the_release() {
    let fixture = Fixture::new();
    let size = (640, 480);
    let cache = cache();
    let pages = (640 * 480 * 4usize).next_multiple_of(crate::pages::PAGE_SIZE);
    drop(fixture.layer_raster(&cache, &large(500, 1.0), size));
    cache.end_frame();
    let one = cache.kept_bytes();
    assert!(
        (pages + 501 * 32..=pages + 520 * 32).contains(&one),
        "{one} bytes, pages {pages}"
    );
    for x in 2..150 {
        drop(fixture.layer_raster(&cache, &large(500, f64::from(x)), size));
        assert!(cache.kept_bytes() <= CACHE_BYTES);
        cache.end_frame();
    }
    assert_eq!(redrawn(&cache).len(), 148);
    cache.release();
    assert_eq!(cache.kept_bytes(), 0);
    drop(fixture.layer_raster(&cache, &large(500, 0.0), size));
    assert_eq!(redrawn(&cache), []);
}

/// The clip of an inner `<svg>` around the whole layer is not drawn (`resvg` patch item 5): the
/// bytes are those of the same rectangle with a point more, which is drawn, whether it ends at the
/// layer's edges, past them or inside, by a fraction of a px too.
#[test]
fn a_clip_rectangle_around_the_layer_draws_as_any_clip_path() {
    let fixture = Fixture::new();
    let r = &mut Random(3);
    let body: String = (0..40)
        .map(|_| Element::new(r, (200, 150)))
        .filter(|e| e.kind < 6)
        .map(|e| e.markup())
        .collect();
    for (x0, y0, x1, y1) in [
        (0.0, 0.0, 200.0, 150.0),
        (-7.3, -0.2, 200.4, 163.0),
        (0.0, 0.0, 199.6, 150.0),
        (0.3, 0.0, 200.0, 150.0),
        (0.0, 12.0, 200.0, 140.5),
    ] {
        let draw = |clip: String| {
            let doc = svg(
                (200, 150),
                &format!(
                    r##"<clipPath id="c">{clip}</clipPath><g clip-path="url(#c)">{body}</g>"##
                ),
            );
            fixture.layer_raster(&cache(), &doc, (200, 150))
        };
        let rect = draw(format!(
            r#"<rect x="{x0}" y="{y0}" width="{}" height="{}"/>"#,
            x1 - x0,
            y1 - y0
        ));
        let path = draw(format!("<path d=\"M{x0} {y0}H50H{x1}V{y1}H{x0}Z\"/>"));
        assert_eq!(wrong(&rect, &path), None, "{x0} {y0} {x1} {y1}");
    }
}

/// `usvg` patch item 18: a group's layer box, which outlines only the strokes that may reach out of
/// it, is the box of every child's outlined stroke.
#[test]
fn a_layer_box_is_that_of_every_stroke() {
    let r = &mut Random(11);
    for round in 0..40 {
        let body: String = (0..30)
            .map(|_| {
                let (x, y) = (r.range(0.0, 300.0), r.range(0.0, 200.0));
                let join = ["miter", "round", "bevel", "miter-clip"][r.below(4)];
                let (w, limit) = (r.range(0.1, 12.0), r.range(1.0, 30.0));
                format!(
                    r#"<path d="M{x} {y}l{} 3l-20 {}q5 9 {} 2" stroke="red" stroke-width="{w}" stroke-linejoin="{join}" stroke-linecap="square" stroke-miterlimit="{limit}"/>"#,
                    r.range(-30.0, 30.0),
                    r.range(-9.0, 9.0),
                    r.range(-30.0, 30.0)
                )
            })
            .collect();
        let doc = svg((300, 200), &format!(r#"<g opacity=".5">{body}</g>"#));
        let tree =
            usvg::Tree::from_str(&doc, &usvg::Options::default(), &usvg::Resolvers::default())
                .unwrap();
        let [usvg::Node::Group(group)] = tree.root().children() else {
            panic!("one group");
        };
        let all = group
            .stroke_bounding_box()
            .and_then(|b| b.to_non_zero_rect());
        assert_eq!(group.layer_bounding_box(), all, "round {round}");
    }
}

/// Every attribute a drawing depends on is compared: a document that differs from the last one in
/// one of them alone draws as from an empty cache, and differs from the last one's picture.
#[test]
fn one_changed_attribute_is_drawn_again() {
    let fixture = Fixture::new();
    let size = (200, 150);
    let filter = |f: &str| {
        format!(
            r##"<filter id="f" x="-.4" y="-.4" width="1.8" height="1.8">{f}</filter><rect x="60" y="50" width="70" height="40" fill="#c63" filter="url(#f)"/>"##
        )
    };
    let linear = |attrs: &str, stop: &str| {
        format!(
            r##"<linearGradient id="g" {attrs}><stop offset=".2" stop-color="#fe2"/><stop offset=".6" {stop}/></linearGradient><rect x="40" y="30" width="110" height="80" fill="url(#g)"/>"##
        )
    };
    let blue = r##"stop-color="#23c""##;
    let line = |attrs: &str| {
        format!(
            r##"<path d="M40 40L150 60L50 90" fill="none" stroke="#339" stroke-width="9" {attrs}/>"##
        )
    };
    let shape = |attrs: &str| {
        format!(
            r##"<path d="M40 40H150V110H40ZM60 55H120V95H60Z" fill="#a40" stroke="#04a" stroke-width="6" {attrs}/>"##
        )
    };
    let group = |defs: &str, attrs: &str| {
        format!(
            r##"{defs}<g {attrs}><rect x="40" y="30" width="80" height="60" fill="#a40"/><circle cx="110" cy="80" r="30" fill="#04a"/></g>"##
        )
    };
    let mask = |attrs: &str, inner: &str| {
        group(
            &format!(
                r##"<mask id="m" {attrs}><rect x="30" y="20" width="120" height="90" fill="#7c4" fill-opacity=".9" {inner}/></mask>"##
            ),
            r##"mask="url(#m)""##,
        )
    };
    let clip = |attrs: &str| {
        group(
            &format!(
                r##"<clipPath id="k"><circle cx="100" cy="70" r="37"/></clipPath><clipPath id="c" {attrs}><rect x="50" y="40" width="70" height="55"/></clipPath>"##
            ),
            r##"clip-path="url(#c)""##,
        )
    };
    let pattern = |attrs: &str| {
        format!(
            r##"<pattern id="p" patternUnits="userSpaceOnUse" {attrs}><rect width="5" height="4" fill="#a40"/></pattern><rect x="40" y="30" width="110" height="80" fill="url(#p)"/>"##
        )
    };
    let conic = |attrs: &str| {
        format!(
            r##"<conicGradient id="bf2d-0" {attrs}><stop stop-color="#fe2"/><stop offset="1" stop-color="#23c"/></conicGradient><rect x="40" y="30" width="110" height="80" fill="url(#bf2d-0)"/>"##
        )
    };
    let radial = |attrs: &str| {
        format!(
            r##"<radialGradient id="g" {attrs}><stop stop-color="#fe2"/><stop offset="1" stop-color="#23c"/></radialGradient><rect x="40" y="30" width="110" height="80" fill="url(#g)"/>"##
        )
    };
    let image = |href: &str, attrs: &str| {
        format!(r#"<image href="{href}" x="40" y="30" width="90" height="80" {attrs}/>"#)
    };
    let cases = [
        (
            linear(r#"x2=".5""#, blue),
            linear(r#"x2=".5" spreadMethod="repeat""#, blue),
        ),
        (
            linear("", blue),
            linear(r#"color-interpolation="linearRGB""#, blue),
        ),
        (
            linear("", blue),
            linear(r#"gradientTransform="rotate(20)""#, blue),
        ),
        (linear("", blue), linear(r#"x2=".7""#, blue)),
        (
            linear("", blue),
            linear("", &format!(r#"{blue} stop-opacity=".5""#)),
        ),
        (linear("", blue), linear("", r##"stop-color="#24c""##)),
        (radial(""), radial(r#"fx=".3""#)),
        (radial(""), radial(r#"fr=".2""#)),
        (radial(""), radial(r#"r=".3""#)),
        (radial(""), radial(r#"cy=".3""#)),
        (conic(""), conic(r#"startAngle="40""#)),
        (conic(""), conic(r#"endAngle="200""#)),
        (conic(""), conic(r#"cx=".3""#)),
        (line(""), line(r#"stroke-linejoin="round""#)),
        (line(""), line(r#"stroke-linecap="square""#)),
        (line(""), line(r#"stroke-miterlimit="9""#)),
        (line(""), line(r#"stroke-dasharray="9 5""#)),
        (
            line(r#"stroke-dasharray="9 5""#),
            line(r#"stroke-dasharray="9 5" stroke-dashoffset="4""#),
        ),
        (line(""), line(r#"stroke-opacity=".5""#)),
        (line(""), line(r#"visibility="hidden""#)),
        (shape(""), shape(r#"fill-rule="evenodd""#)),
        (shape(""), shape(r#"fill-opacity=".5""#)),
        (
            shape(r#"stroke-opacity=".5""#),
            shape(r#"stroke-opacity=".5" paint-order="stroke""#),
        ),
        (
            shape(r#"transform="rotate(5)""#),
            shape(r#"transform="rotate(5)" shape-rendering="crispEdges""#),
        ),
        (group("", r#"opacity=".5""#), group("", r#"opacity=".6""#)),
        (
            group("", r#"opacity=".5""#),
            group("", r#"opacity=".5" transform="translate(1.5 0)""#),
        ),
        (mask("", ""), mask(r#"mask-type="alpha""#, "")),
        (mask("", ""), mask(r#"color-interpolation="linearRGB""#, "")),
        (mask("", ""), mask(r#"width=".6""#, "")),
        (mask("", ""), mask("", r#"transform="translate(20 0)""#)),
        (clip(""), clip(r#"transform="translate(7 0)""#)),
        (clip(""), clip(r##"clip-path="url(#k)""##)),
        (
            pattern(r#"width="9" height="8""#),
            pattern(r#"width="9" height="7""#),
        ),
        (
            pattern(r#"width="9" height="8""#),
            pattern(r#"width="9" height="8" patternTransform="rotate(9)""#),
        ),
        (
            filter(r#"<feGaussianBlur stdDeviation="3"/>"#),
            filter(r#"<feGaussianBlur stdDeviation="3.5"/>"#),
        ),
        (
            filter(r#"<feColorMatrix type="saturate" values=".5"/>"#),
            filter(r#"<feColorMatrix type="saturate" values=".4"/>"#),
        ),
        (
            filter(r#"<feImage href="px.png"/>"#),
            filter(r#"<feImage href="doc.svg"/>"#),
        ),
        (image("px.png", ""), image("doc.svg", "")),
        (
            image("px.png", ""),
            image("px.png", r#"image-rendering="optimizeSpeed""#),
        ),
        (
            image("px.png", ""),
            image("px.png", r#"preserveAspectRatio="none""#),
        ),
    ];
    // Another step beside it, so that a last raster is started from.
    let doc = |body: &str| svg(size, &format!(r#"{body}<rect width="9" height="9"/>"#));
    let mut bad = Vec::new();
    for (a, b) in cases {
        for (a, b) in [(&a, &b), (&b, &a)] {
            let cache = cache();
            let first = fixture.layer_raster(&cache, &doc(a), size);
            let got = fixture.layer_raster(&cache, &doc(b), size);
            let want = fixture.layer_raster(&self::cache(), &doc(b), size);
            if redrawn(&cache).is_empty() || wrong(&first, &want).is_none() {
                bad.push(format!("no change is shown by {b}"));
            }
            if let Some(why) = wrong(&got, &want) {
                bad.push(format!("{why}: {a} then {b}"));
            }
        }
    }
    assert!(bad.is_empty(), "{}:\n{}", bad.len(), bad.join("\n"));
}

/// An image's bytes are hashed once, not on every frame that draws it nor at every use, and a
/// document of one step, which has nothing to spare, not at all.
#[test]
fn an_image_is_hashed_once() {
    let fixture = Fixture::new();
    let hashed = |cache: &RasterCache| cache.png.hashed.load(std::sync::atomic::Ordering::Relaxed);
    let image = |x: u32| format!(r#"<image href="px.png" x="{x}" y="9" width="60" height="50"/>"#);
    let cache = cache();
    for x in 0..3 {
        fixture.layer_raster(&cache, &svg((200, 150), &image(x)), (200, 150));
    }
    assert_eq!((hashed(&cache), redrawn(&cache).len()), (0, 0), "one step");
    for x in 0..3 {
        let body = format!(
            r#"{}{}<rect x="{x}" width="9" height="9"/>"#,
            image(20),
            image(90)
        );
        fixture.layer_raster(&cache, &svg((200, 150), &body), (200, 150));
    }
    assert_eq!(
        (hashed(&cache), redrawn(&cache).len()),
        (1, 2),
        "two uses, three frames"
    );
}

fn pool(threads: usize) -> rayon::ThreadPool {
    rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build()
        .unwrap()
}

/// The bands of each raster drawn since the last call.
fn banded(cache: &RasterCache) -> Vec<usize> {
    std::mem::take(&mut *cache.banded.lock().unwrap())
}

/// A raster cut into bands anywhere has the bytes of one thread, for the crop's table and for random
/// documents, drawn whole and from a last raster.
#[test]
fn bands_give_the_bytes_of_one_thread() {
    let fixture = Fixture::new();
    let pool = pool(3);
    let mut bad = Vec::new();
    let mut check = |name: &str, bands: usize, size: (u32, u32), docs: &[String]| {
        let cache = RasterCache { bands, ..cache() };
        for (step, doc) in docs.iter().enumerate() {
            let got = pool.install(|| fixture.layer_raster(&cache, doc, size));
            let want = fixture.layer_raster(&self::cache(), doc, size);
            if let Some(why) = wrong(&got, &want) {
                bad.push(format!("{name}, step {step}, {bands} bands: {why}"));
            }
            let drawn = banded(&cache);
            assert!(drawn.iter().all(|n| (2..=bands).contains(n)), "{drawn:?}");
        }
    };
    for (i, case) in cases().iter().enumerate() {
        let docs = [case.svg.to_string()];
        check(case.name.as_ref(), 2 + i % 5, (SIDE, SIDE), &docs);
    }
    for seed in 0..48u64 {
        let (size, docs) = random_documents(1000 + seed, 3);
        check(&format!("seed {seed}"), 2 + seed as usize % 6, size, &docs);
    }
    assert!(bad.is_empty(), "{}:\n{}", bad.len(), bad.join("\n"));
}

/// `n` short texts over the frame, moved by `shift`: the shape of the `Texts` and `MovingTexts`
/// probes.
fn texts(n: usize, shift: f64) -> String {
    let r = &mut Random(5);
    let body: String = (0..n)
        .map(|i| {
            let (x, y) = (r.range(-9.0, 620.0) + shift, r.range(0.0, 490.0));
            let (size, fill) = (r.range(8.0, 20.0), r.color());
            format!(
                r#"<text x="{x}" y="{y}" font-family="Arial" font-size="{size}" fill="{fill}">item {i}</text>"#
            )
        })
        .collect();
    svg((640, 480), &body)
}

/// The probes' text scenes and a large drawing under one opacity, on pools of 1 to 8 threads and
/// outside a pool: the same bytes. Bands are drawn on two threads and more, never more than there
/// are threads, and none for a small drawing or for a few changed steps of a large one.
#[test]
fn large_drawings_have_the_same_bytes_on_any_number_of_threads() {
    let fixture = Fixture::new();
    let size = (640, 480);
    let group = large(300, 40.0).replacen("<g ", r#"<g opacity=".7" "#, 1);
    for doc in [texts(200, 0.0), texts(200, 3.4), group] {
        let want = fixture.layer_raster(&cache(), &doc, size);
        for threads in [1, 2, 3, 4, 8] {
            let cache = cache();
            let got = pool(threads).install(|| fixture.layer_raster(&cache, &doc, size));
            assert_eq!(wrong(&got, &want), None, "{threads} threads");
            let bands = banded(&cache);
            assert!(
                bands.len() == 1 && bands[0] <= threads && (bands[0] > 1) == (threads > 1),
                "{bands:?} bands on {threads} threads"
            );
        }
    }
    let cache = cache();
    pool(4).install(|| {
        fixture.layer_raster(&cache, &texts(20, 0.0), size);
        fixture.layer_raster(&cache, &large(300, 100.0), size);
        fixture.layer_raster(&cache, &large(300, 103.0), size);
    });
    let bands = banded(&cache);
    assert!(bands[0] == 1 && bands[1] > 1 && bands[2] == 1, "{bands:?}");
}

/// A drawing whose steps mostly reach across the frame is not cut: every band would draw them all.
#[test]
fn a_drawing_of_tall_steps_is_not_cut_into_bands() {
    let fixture = Fixture::new();
    let body: String = (0..300)
        .map(|i| format!(r##"<path d="M{i} 0q9 240 0 480h9V0z" fill="#a40" fill-opacity=".1"/>"##))
        .collect();
    let cache = cache();
    pool(4).install(|| fixture.layer_raster(&cache, &svg((640, 480), &body), (640, 480)));
    assert_eq!(banded(&cache), [1]);
}

/// A panic in any band is the layer's `Internal` error, with the backtrace of the thread that
/// panicked, and leaves no entry in the cache.
#[test]
fn a_panic_in_a_band_is_internal_with_its_backtrace() {
    oxtrope_core::install_panic_hook();
    let fixture = Fixture::new();
    let pool = pool(3);
    let probes: [fn(usize); 3] = [
        |band| assert!(band != 0, "band probe"),
        |band| assert!(band != 1, "band probe"),
        |band| assert!(band != 2, "band probe"),
    ];
    for probe in probes {
        let cache = RasterCache {
            bands: 3,
            band_probe: Some(probe),
            ..cache()
        };
        let e = pool
            .install(|| fixture.try_layer(&cache, &texts(9, 0.0), (640, 480)))
            .unwrap_err();
        assert_eq!((e.code(), e.exit_code()), ("OX_INTERNAL", 6), "{e}");
        assert!(e.to_string().contains("panic: band probe"), "{e}");
        assert!(e.backtrace().is_some_and(|b| b.contains("raster")), "{e}");
        assert!(cache.entries().is_empty());
    }
}

/// A thread that waits for a band another draws takes no job queued behind the raster, which could be
/// the next frame's. The second band queues such a job and lasts 300 ms: with `rayon`'s own wait the
/// first thread would run it meanwhile.
#[test]
fn a_thread_waiting_for_a_band_takes_no_other_job() {
    static SECOND: AtomicBool = AtomicBool::new(false);
    static OTHER: AtomicBool = AtomicBool::new(false);
    static TAKEN: AtomicBool = AtomicBool::new(false);
    fn wait(ms: u64, flag: &AtomicBool) -> bool {
        let started = Instant::now();
        while !flag.load(SeqCst) && started.elapsed() < Duration::from_millis(ms) {
            std::thread::sleep(Duration::from_millis(1));
        }
        flag.load(SeqCst)
    }
    let probe = |band: usize| {
        if band == 0 {
            // The second band is then the other thread's.
            assert!(wait(10_000, &SECOND), "no second thread");
        } else {
            rayon::spawn(|| OTHER.store(true, SeqCst));
            SECOND.store(true, SeqCst);
            TAKEN.store(wait(300, &OTHER), SeqCst);
        }
    };
    let cache = RasterCache {
        bands: 2,
        band_probe: Some(probe),
        ..cache()
    };
    let fixture = Fixture::new();
    pool(2).install(|| fixture.layer_raster(&cache, &texts(9, 0.0), (640, 480)));
    assert_eq!(banded(&cache), [2]);
    assert!(!TAKEN.load(SeqCst), "the waiting thread took another job");
}

/// The rasters of a frame made before the one before it ended are kept as those of any frame,
/// whichever of the two was ready first.
#[test]
fn the_rasters_of_a_frame_ahead_are_kept_when_it_ends() {
    let fixture = Fixture::new();
    let size = (200, 150);
    let doc = |frame: usize, i: usize| {
        svg(
            size,
            &format!(r#"<rect x="{frame}" y="{i}" width="9" height="9"/>"#),
        )
    };
    let draw = |cache: &RasterCache, frame: usize| {
        (0..9)
            .map(|i| fixture.layer_ahead(cache, frame as u64, &doc(frame, i), size))
            .collect::<Vec<_>>()
    };
    for ahead_first in [false, true] {
        let cache = cache();
        let page = {
            drop(draw(&cache, 0));
            cache.end_frame();
            cache.kept_bytes() / 9
        };
        for frame in (1..9).step_by(2) {
            let (a, b) = if ahead_first {
                let b = draw(&cache, frame + 1);
                (draw(&cache, frame), b)
            } else {
                (draw(&cache, frame), draw(&cache, frame + 1))
            };
            cache.end_frame();
            drop(a);
            cache.end_frame();
            drop(b);
            // The last frame's nine, and none of an older one past the entries kept.
            assert_eq!(cache.kept_bytes(), 9 * page, "frame {frame}");
            let hits = cache.entries().len();
            drop(
                (0..9)
                    .map(|i| {
                        fixture.layer_ahead(&cache, frame as u64 + 2, &doc(frame + 1, i), size)
                    })
                    .collect::<Vec<_>>(),
            );
            assert_eq!(cache.entries().len(), hits, "all hits");
        }
    }
}
