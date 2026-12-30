//! The session's fonts: one `Arc<fontdb::Database>` with the system fonts, the `fontDirs` of the config
//! and the files `registerFont` registered (`register_font`), and the resolution of a `font-family` chain
//! family by family: the registered families first, then installed ones, generic families through
//! Oxtrope's fixed per-platform table, then the fixed per-codepoint fallback list.

use std::collections::{BTreeMap, HashMap};
use std::hash::BuildHasherDefault;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use fontdb::{Database, ID, Source};
use oxtrope_core::{ErrorContext, PipelineError};

use super::cache::KeyHasher;
use super::css::Family;
use super::matching::{self, FaceDesc, Matched, Request, Style};

/// The generic family table of macOS. A family is a name, or the family of the face in a
/// system file (no system path: the file name only). Every other generic keyword matches nothing
/// and falls through the chain.
#[cfg(target_os = "macos")]
const GENERIC_TABLE: &[(&str, Generic)] = &[
    ("sans-serif", Generic::Name("Helvetica")),
    ("serif", Generic::Name("Times")),
    ("monospace", Generic::Name("Courier")),
    ("system-ui", Generic::File("SFNS.ttf")),
    ("ui-monospace", Generic::File("SFNSMono.ttf")),
];
#[cfg(not(target_os = "macos"))]
const GENERIC_TABLE: &[(&str, Generic)] = &[];

/// The fixed fallback list after the chain, per codepoint (macOS).
#[cfg(target_os = "macos")]
pub const FALLBACK_LIST: &[&str] = &["Helvetica", "Apple Color Emoji"];
#[cfg(not(target_os = "macos"))]
pub const FALLBACK_LIST: &[&str] = &[];

#[derive(Debug, Clone, Copy)]
enum Generic {
    Name(&'static str),
    File(&'static str),
}

/// Registered families (lowercase name) → their faces with the descriptor ranges.
type RegisteredFaces = HashMap<String, Vec<(ID, (f32, f32))>>;

/// The file a registered face was loaded from (its bytes are held in memory).
type RegisteredPaths = HashMap<ID, PathBuf>;

/// The weights of installed faces by subfamily name, for faces that collide. Checked in this order
/// on the name in lowercase without spaces, hyphens or underscores, so `extralight` is found before
/// `light` and `semibold` before `bold`.
const SUBFAMILY_WEIGHTS: &[(&str, f32)] = &[
    ("extralight", 200.0),
    ("extrabold", 800.0),
    ("semibold", 600.0),
    ("thin", 100.0),
    ("light", 300.0),
    ("medium", 500.0),
    ("black", 900.0),
    ("bold", 700.0),
    ("regular", 400.0),
];

/// A `registerFont` registration: one `font-face` rule (family, file, weight descriptor).
#[derive(Debug, Clone, PartialEq)]
struct Registration {
    family: String,
    path: PathBuf,
    weight: (f32, f32),
}

/// The fonts of a session before and after the database is built (one database from the fonts
/// registered at startup). `register_font` is allowed only before the first frame; a build before a
/// later registration is dropped and made again.
#[derive(Debug, Default)]
pub struct FontRegistry {
    font_dirs: Vec<PathBuf>,
    registered: Vec<Registration>,
    /// The bytes of each registered file, read once.
    files: HashMap<PathBuf, Arc<Vec<u8>>>,
    built: Option<Arc<FontLibrary>>,
    /// The text layout, outline and metrics cache over `built`: every laid-out text, font box,
    /// outline, face instance and parsed CSS font string, with the outline table's bytes in its
    /// bound; emptied with it and at the Governor's Soft level.
    pub(super) cache: super::cache::TextCache,
    /// The buffer a cache key is written into (no allocation on a hit); after `layout` it holds
    /// that layout's key.
    key: Vec<u8>,
    /// The outline ids `canvas_text` hands out.
    outlines: OutlineTable,
    /// The face files resolved so far, kept across rebuilds (`FinishReport.fonts`).
    resolved: Arc<ResolvedFiles>,
}

/// The outline table (`canvas_text`): an id per distinct outline (face, glyph, variation
/// coordinates) within a generation; an id's outline is sent with the first `canvas_text` that
/// hands the id out. A new generation (the Soft level, a registration, the table past a quarter of
/// the cache's bound) starts with no ids, so every outline is sent again. Its bytes are reserved in
/// the cache's bound: its ids, each colour glyph's source it keeps for `canvas_picture`, and each
/// picture sent, which the binding keeps for the generation.
#[derive(Debug, Default)]
struct OutlineTable {
    generation: u64,
    ids: HashMap<super::cache::Key, u32, BuildHasherDefault<KeyHasher>>,
    /// The colour glyphs' outlines by id, for their pictures.
    colors: HashMap<u32, Arc<super::text::Outline>>,
    bytes: usize,
}

impl OutlineTable {
    /// Starts a new generation and returns its bytes to `cache`; returns the bytes the ids held.
    fn reset(&mut self, cache: &mut super::cache::TextCache) -> usize {
        self.generation += 1;
        self.ids.clear();
        self.colors.clear();
        let bytes = std::mem::take(&mut self.bytes);
        cache.unreserve(bytes);
        bytes
    }
}

/// A CSS font, an invalid one as `10px sans-serif` (as `measure_text` measures it), and its
/// serialization, from `cache` (keyed by the string, written into `key`).
fn font_entry(
    cache: &mut super::cache::TextCache,
    key: &mut Vec<u8>,
    css_font: &str,
    variations: &[([u8; 4], f32)],
) -> Arc<(super::css::CssFont, String)> {
    key.clear();
    key.push(super::cache::kind::FONT);
    key.extend_from_slice(css_font.as_bytes());
    write_variations(key, variations);
    if let Some(super::cache::Value::Font(f)) = cache.get(key) {
        return f;
    }
    let mut font = super::css::parse_font(css_font)
        .or_else(|| super::css::parse_font(super::measure::DEFAULT_FONT))
        .expect("the default font parses");
    font.variations = variations.to_vec();
    // A font with axes of its own (a `Text` font) is another font: its axes follow its
    // serialization after a NUL, which no CSS font string holds.
    let mut serialized = super::css::serialize_font(&font);
    if !variations.is_empty() {
        serialized.push('\0');
        serialized.push_str(&super::css::variation_entries(variations));
    }
    let entry = Arc::new((font, serialized));
    cache.insert(key.clone(), super::cache::Value::Font(Arc::clone(&entry)));
    entry
}

/// Appends variation settings to a key: a 3, then each tag and value's bits (nothing for none).
fn write_variations(key: &mut Vec<u8>, variations: &[([u8; 4], f32)]) {
    if variations.is_empty() {
        return;
    }
    key.push(3);
    for (tag, v) in variations {
        key.extend_from_slice(tag);
        key.extend_from_slice(&v.to_bits().to_le_bytes());
    }
}

/// Writes the cache key of a line of runs into `key`: each run's css font, text, letter spacing
/// and variations.
fn runs_key(key: &mut Vec<u8>, runs: &[super::runs::Run<'_>]) {
    key.clear();
    key.push(super::cache::kind::LINE);
    for r in runs {
        key.extend_from_slice(r.css_font.as_bytes());
        key.push(1);
        key.extend_from_slice(r.text.as_bytes());
        key.push(2);
        key.extend_from_slice(&r.letter_spacing.to_bits().to_le_bytes());
        write_variations(key, r.variations);
        key.push(4);
    }
}

/// The cache key of a face instance (`kind`: `INSTANCE`) or of a glyph's outline (`OUTLINE`, with
/// the glyph id) at `coords`.
fn face_key(kind: u8, face: u64, glyph: Option<u32>, coords: &[([u8; 4], f32)]) -> Vec<u8> {
    let mut key = Vec::with_capacity(1 + 8 + 4 + coords.len() * 8);
    key.push(kind);
    key.extend_from_slice(&face.to_le_bytes());
    if let Some(g) = glyph {
        key.extend_from_slice(&g.to_le_bytes());
    }
    for (tag, v) in coords {
        key.extend_from_slice(tag);
        key.extend_from_slice(&v.to_bits().to_le_bytes());
    }
    key
}

impl FontRegistry {
    pub fn new(font_dirs: Vec<PathBuf>) -> Self {
        Self {
            font_dirs,
            ..Self::default()
        }
    }

    /// Registers `path` as `family` with the weight descriptor `weight` (`"N"` | `"N M"`). A bad
    /// descriptor or family is a usage error; a file that is not a font, or a WOFF/WOFF2 file that
    /// does not decode within its bound (`woff`), is a scene error. The same (family, file, descriptor) twice is one registration.
    pub fn register(
        &mut self,
        family: &str,
        path: &Path,
        weight: &str,
    ) -> Result<(), PipelineError> {
        if family.trim().is_empty() {
            return Err(PipelineError::usage(format!(
                "registerFont: family {family:?} is not a name"
            )));
        }
        let weight = matching::parse_weight_descriptor(weight)?;
        let reg = Registration {
            family: family.to_owned(),
            path: path.to_owned(),
            weight,
        };
        if self.registered.contains(&reg) {
            return Ok(());
        }
        if !self.files.contains_key(path) {
            let bytes = std::fs::read(path).map_err(|source| PipelineError::Io {
                path: path.to_owned(),
                source,
            })?;
            // A WOFF or WOFF2 file, by its signature whatever its name, is decoded to the font it
            // carries; the report names the file and hashes its own bytes.
            let bytes = match super::woff::Kind::of(&bytes) {
                None => bytes,
                Some(kind) => {
                    let refused = |why: &str| PipelineError::Scene {
                        ctx: ErrorContext::default(),
                        msg: format!("registerFont({family:?}): {} {why}", path.display()),
                    };
                    let sfnt = super::woff::decode(&bytes, kind).map_err(|r| match r {
                        super::woff::Refusal::Malformed => {
                            refused(&format!("is not a valid {} file", kind.name()))
                        }
                        super::woff::Refusal::TooLarge => refused(&format!(
                            "is a {} file whose font decodes to more than {} MiB, Oxtrope's bound",
                            kind.name(),
                            super::woff::MAX_DECODED >> 20
                        )),
                    })?;
                    self.resolved.set_file_hash(path, &bytes);
                    sfnt
                }
            };
            if face_count(&bytes) == 0 {
                return Err(PipelineError::Scene {
                    ctx: ErrorContext::default(),
                    msg: format!(
                        "registerFont({family:?}): {} is not a font file",
                        path.display()
                    ),
                });
            }
            self.files.insert(path.to_owned(), Arc::new(bytes));
        }
        self.registered.push(reg);
        self.built = None;
        self.release_text_cache();
        Ok(())
    }

    /// `measure_text` over the built library: the width of the text's layout ([`Self::layout`]).
    pub fn measure_text(&mut self, text: &str, css_font: &str) -> f64 {
        self.measure_spaced(text, css_font, 0.0)
    }

    /// `measure_text` with letter spacing as drawn: the width of the text's layout with that
    /// spacing, the run canvas draws.
    pub fn measure_spaced(&mut self, text: &str, css_font: &str, letter_spacing: f64) -> f64 {
        self.measure_with(text, css_font, letter_spacing, &[])
    }

    /// [`Self::measure_spaced`] in a font with variation axes of its own (a `Text` font), canonical
    /// (`css::parse_variations`).
    pub fn measure_with(
        &mut self,
        text: &str,
        css_font: &str,
        letter_spacing: f64,
        variations: &[([u8; 4], f32)],
    ) -> f64 {
        let state = super::text::TextState {
            letter_spacing,
            ..super::text::TextState::default()
        };
        self.layout_with(text, css_font, variations, &state)
            .line
            .width
    }

    /// The layout of `text` in `css_font` with a canvas text state, cached by (font, text, state):
    /// the font by its serialization, so values that parse alike share it. An invalid font lays out
    /// with `10px sans-serif`.
    pub fn layout(
        &mut self,
        text: &str,
        css_font: &str,
        state: &super::text::TextState,
    ) -> Arc<super::text::TextLayout> {
        self.layout_with(text, css_font, &[], state)
    }

    /// [`Self::layout`] in a font with variation axes of its own, cached with them.
    pub fn layout_with(
        &mut self,
        text: &str,
        css_font: &str,
        variations: &[([u8; 4], f32)],
        state: &super::text::TextState,
    ) -> Arc<super::text::TextLayout> {
        let entry = font_entry(&mut self.cache, &mut self.key, css_font, variations);
        let (font, serialized) = &*entry;
        let key = &mut self.key;
        key.clear();
        key.push(super::cache::kind::LAYOUT);
        key.extend_from_slice(serialized.as_bytes());
        key.push(0);
        state.write_key(key);
        key.extend_from_slice(text.as_bytes());
        if let Some(super::cache::Value::Layout(l)) = self.cache.get(key) {
            return l;
        }
        let font = font.clone();
        let lib = self.library();
        let layout = Arc::new(super::text::TextLayout::new(super::text::layout(
            &lib, text, &font, state,
        )));
        self.cache.insert(
            self.key.clone(),
            super::cache::Value::Layout(Arc::clone(&layout)),
        );
        layout
    }

    /// `text_line` (the glyph and cluster query) over the built library, cached by each run's font,
    /// text and letter spacing.
    pub fn text_line(&mut self, runs: &[super::runs::Run<'_>]) -> Arc<super::runs::Line> {
        runs_key(&mut self.key, runs);
        if let Some(super::cache::Value::Line(l)) = self.cache.get(&self.key) {
            return l;
        }
        let line = Arc::new(super::runs::text_line(&self.library(), runs));
        self.cache.insert(
            self.key.clone(),
            super::cache::Value::Line(Arc::clone(&line)),
        );
        line
    }

    /// `measure_runs` over the built library: the width of the line of runs (`text_line`).
    pub fn measure_runs(&mut self, runs: &[super::runs::Run<'_>]) -> f64 {
        self.text_line(runs).width
    }

    /// `font_metrics`: the font box's ascent and descent.
    pub fn font_metrics(&mut self, css_font: &str) -> super::runs::Metrics {
        self.font_metrics_with(css_font, &[])
    }

    /// [`Self::font_metrics`] of a font with variation axes of its own: its first face's ascent and
    /// descent at those axes.
    pub fn font_metrics_with(
        &mut self,
        css_font: &str,
        variations: &[([u8; 4], f32)],
    ) -> super::runs::Metrics {
        let b = self.font_box_with(css_font, variations);
        super::runs::Metrics {
            ascent: b.ascent,
            descent: b.descent,
        }
    }

    /// The box and baselines of `css_font`, cached by the font's serialization.
    pub fn font_box(&mut self, css_font: &str) -> super::text::FontBox {
        self.font_box_with(css_font, &[])
    }

    /// [`Self::font_box`] of a font with variation axes of its own.
    pub fn font_box_with(
        &mut self,
        css_font: &str,
        variations: &[([u8; 4], f32)],
    ) -> super::text::FontBox {
        let entry = font_entry(&mut self.cache, &mut self.key, css_font, variations);
        let (font, serialized) = &*entry;
        let mut key = Vec::with_capacity(1 + serialized.len());
        key.push(super::cache::kind::FONT_BOX);
        key.extend_from_slice(serialized.as_bytes());
        if let Some(super::cache::Value::FontBox(b)) = self.cache.get(&key) {
            return b;
        }
        let font = font.clone();
        let b = super::text::font_box(&self.library(), &font);
        self.cache.insert(key, super::cache::Value::FontBox(b));
        b
    }

    /// A face of `key` at `coords`, as the patched `usvg` instances it, cached; `None` when the
    /// face does not load.
    fn instance(&mut self, key: u64, coords: &[([u8; 4], f32)]) -> Option<skrifa::Font> {
        let k = face_key(super::cache::kind::INSTANCE, key, None, coords);
        if let Some(super::cache::Value::Instance(f)) = self.cache.get(&k) {
            return f;
        }
        let font = if coords.is_empty() {
            let lib = self.library();
            lib.id(key)
                .and_then(|id| lib.face_data(id))
                .and_then(|data| skrifa::Font::new(data.data, data.index))
        } else {
            self.instance(key, &[])
                .map(|base| super::text::instance(&base, coords))
        };
        self.cache
            .insert(k, super::cache::Value::Instance(font.clone()));
        font
    }

    /// The outline of glyph `id` of `face` (per face, glyph and variation coordinates), cached.
    pub fn outline(
        &mut self,
        face: &super::runs::LineFace,
        id: u32,
    ) -> Option<Arc<super::text::Outline>> {
        let key = face_key(
            super::cache::kind::OUTLINE,
            face.key,
            Some(id),
            &face.coords,
        );
        if let Some(super::cache::Value::Outline(o)) = self.cache.get(&key) {
            return o;
        }
        let o = self
            .instance(face.key, &face.coords)
            .and_then(|font| super::text::outline(&font, id))
            .map(Arc::new);
        self.cache
            .insert(key, super::cache::Value::Outline(o.clone()));
        o
    }

    /// The outline plan of `line`: each distinct (face, glyph) once, in order of first use, with
    /// its outline's box.
    fn plan(&mut self, line: &super::runs::Line) -> super::text::OutlinePlan {
        let mut plan = super::text::OutlinePlan::default();
        let mut seen: HashMap<(u32, u32), u32> = HashMap::new();
        for g in line.clusters.iter().flat_map(|c| &c.glyphs) {
            let slot = if let Some(&slot) = seen.get(&(g.face, g.id)) {
                slot
            } else {
                let o = line
                    .faces
                    .get(g.face as usize)
                    .and_then(|f| self.outline(f, g.id));
                plan.distinct.push(super::text::PlanGlyph {
                    face: g.face,
                    id: g.id,
                    bounds: o.as_ref().and_then(|o| o.bounds),
                    drawn: o.as_ref().is_some_and(|o| !o.d.is_empty() && !o.color),
                    color: o.is_some_and(|o| o.color),
                });
                let slot = u32::try_from(plan.distinct.len() - 1).unwrap_or(u32::MAX);
                seen.insert((g.face, g.id), slot);
                slot
            };
            plan.slots.push(slot);
        }
        plan
    }

    /// `canvas_text`: `text` in `css_font` with `state` as a run of glyph ids, positions (from the
    /// left edge on the alphabetic baseline), faces and outline ids, with its `TextMetrics` and the
    /// outlines whose ids are new in the outline table's generation. The layout, its outline plan,
    /// its metrics and its ids, the font box and the outlines come from the cache.
    pub fn canvas_text(
        &mut self,
        text: &str,
        css_font: &str,
        state: &super::text::TextState,
    ) -> super::text::CanvasText {
        use super::text::{CanvasCluster, CanvasFace, CanvasGlyph, CanvasText};
        if self.outlines.bytes > self.cache.stats().bound / 4 {
            self.outlines.reset(&mut self.cache);
        }
        let layout = self.layout(text, css_font, state);
        let line = &layout.line;
        if layout.plan.get().is_none() {
            let plan = self.plan(line);
            let bytes = plan.bytes();
            if layout.plan.set(plan).is_ok() {
                // `self.key` still holds the layout's key.
                self.cache.grow(&self.key, bytes);
            }
        }
        let plan = layout.plan.get().expect("the plan was just set");
        let fb = self.font_box(css_font);
        let metrics = *layout.metrics.get_or_init(|| {
            super::text::metrics(line, &fb, |i| {
                plan.slots
                    .get(i)
                    .and_then(|s| plan.distinct.get(*s as usize))
                    .and_then(|p| p.bounds)
            })
        });
        let mut outlines = Vec::new();
        let ids = {
            let mut held = layout.ids.lock().unwrap_or_else(|e| e.into_inner());
            if held.0 != self.outlines.generation || held.1.len() != plan.distinct.len() {
                let mut ids = Vec::with_capacity(plan.distinct.len());
                for p in &plan.distinct {
                    let face = line.faces.get(p.face as usize);
                    // An id for every glyph canvas draws: by its outline, or by its colour picture,
                    // which its outline entry carries.
                    let Some(face) = face.filter(|_| p.drawn || p.color) else {
                        ids.push(u32::MAX);
                        continue;
                    };
                    let key = face_key(
                        super::cache::kind::OUTLINE,
                        face.key,
                        Some(p.id),
                        &face.coords,
                    );
                    if let Some(&id) = self.outlines.ids.get(&key) {
                        ids.push(id);
                        continue;
                    }
                    let id = u32::try_from(self.outlines.ids.len()).unwrap_or(u32::MAX - 1);
                    let bytes = std::mem::size_of::<super::cache::Key>() + key.capacity() + 4 + 32;
                    self.outlines.bytes += bytes;
                    self.cache.reserve(bytes);
                    self.outlines.ids.insert(key, id);
                    if let Some(o) = self.outline(face, p.id) {
                        if let Some(source) = &o.source {
                            let bytes = source.bytes();
                            self.outlines.bytes += bytes;
                            self.cache.reserve(bytes);
                            self.outlines.colors.insert(id, Arc::clone(&o));
                        }
                        outlines.push((id, o));
                    }
                    ids.push(id);
                }
                *held = (self.outlines.generation, ids);
            }
            held.1.clone()
        };
        let mut slots = plan.slots.iter();
        CanvasText {
            width: line.width,
            clusters: line
                .clusters
                .iter()
                .map(|c| CanvasCluster {
                    start: c.start,
                    end: c.end,
                    x: c.x,
                    advance: c.advance,
                    rtl: c.rtl,
                    glyphs: c
                        .glyphs
                        .iter()
                        .map(|g| {
                            let slot = slots.next().map(|s| *s as usize);
                            CanvasGlyph {
                                face: g.face,
                                id: g.id,
                                x: g.x,
                                // From the origin to the alphabetic baseline.
                                y: g.y + fb.alphabetic,
                                outline: slot
                                    .and_then(|s| ids.get(s))
                                    .copied()
                                    .filter(|id| *id != u32::MAX),
                                color: slot
                                    .and_then(|s| plan.distinct.get(s))
                                    .is_some_and(|p| p.color),
                            }
                        })
                        .collect(),
                })
                .collect(),
            faces: line
                .faces
                .iter()
                .map(|f| CanvasFace {
                    path: f.path.clone(),
                    index: f.index,
                    scale: f.scale,
                })
                .collect(),
            generation: self.outlines.generation,
            outlines,
            metrics,
        }
    }

    /// `canvas_picture`: the picture of the colour glyph with outline id `id` in `generation`,
    /// built now; its bytes count in the outline table until the generation ends (the binding keeps
    /// it as long). `None` for an id that is not a colour glyph of the current generation.
    pub fn canvas_picture(&mut self, generation: u64, id: u32) -> Option<super::color::Picture> {
        if generation != self.outlines.generation {
            return None;
        }
        let picture = self.outlines.colors.get(&id)?.source.as_ref()?.picture();
        let bytes = picture.bytes();
        self.outlines.bytes += bytes;
        self.cache.reserve(bytes);
        Some(picture)
    }

    /// The Governor's Soft level: empties the text cache and starts a new outline generation;
    /// returns the bytes they held.
    pub fn release_text_cache(&mut self) -> usize {
        self.cache.clear() + self.outlines.reset(&mut self.cache)
    }

    /// What the text cache holds and its hits and misses so far, with the outline table's bytes.
    pub fn text_cache_stats(&self) -> super::cache::CacheStats {
        super::cache::CacheStats {
            outline_ids: self.outlines.bytes,
            ..self.cache.stats()
        }
    }

    /// A registry whose text cache holds at most `bound` bytes (tests of the bound).
    #[cfg(test)]
    pub fn with_cache_bound(mut self, bound: usize) -> Self {
        self.cache = super::cache::TextCache::with_bound(bound);
        self
    }

    /// The database and the resolution over it, built at the first use.
    pub fn library(&mut self) -> Arc<FontLibrary> {
        if let Some(lib) = &self.built {
            return lib.clone();
        }
        let mut db = system_fonts().clone();
        for dir in &self.font_dirs {
            db.load_fonts_dir(dir);
        }
        let mut registered: RegisteredFaces = HashMap::new();
        let mut paths: RegisteredPaths = HashMap::new();
        let mut sources: HashMap<&Path, Vec<ID>> = HashMap::new();
        for reg in &self.registered {
            let ids = sources.entry(&reg.path).or_insert_with(|| {
                let data = self.files[&reg.path].clone();
                db.load_font_source(Source::Binary(data)).to_vec()
            });
            for &id in ids.iter() {
                paths.insert(id, reg.path.clone());
            }
            let faces = registered.entry(reg.family.to_lowercase()).or_default();
            faces.extend(ids.iter().map(|&id| (id, reg.weight)));
        }
        let mut lib = FontLibrary::new(db, registered, paths);
        lib.resolved = self.resolved.clone();
        let lib = Arc::new(lib);
        self.built = Some(lib.clone());
        lib
    }

    /// What the library is built from: the `fontDirs` and each registration as `(family, file,
    /// weight descriptor)`, in registration order; the descriptor is `"N"` or `"N M"`, which
    /// [`Self::register`] parses back to the same range (with `--record`, `oxtrope-replay` builds
    /// the same library from them).
    pub fn setup(&self) -> (Vec<PathBuf>, Vec<(String, PathBuf, String)>) {
        let regs = self
            .registered
            .iter()
            .map(|r| {
                let (lo, hi) = r.weight;
                let weight = if lo == hi {
                    format!("{lo}")
                } else {
                    format!("{lo} {hi}")
                };
                (r.family.clone(), r.path.clone(), weight)
            })
            .collect();
        (self.font_dirs.clone(), regs)
    }

    /// The face files every library of this registry resolved (`FinishReport.fonts`), a handle that
    /// sees later resolutions too (the rasterizer threads resolve until the pipeline drains).
    pub fn resolved_files(&self) -> Arc<ResolvedFiles> {
        self.resolved.clone()
    }
}

/// A face file in the render report (`FinishReport.fonts`): its path (the file `registerFont` named
/// for a registered face) and its version, `"<head.fontRevision> sha256:<hash>"`: the revision to
/// three decimals (`unknown` without a readable `head` table) of the lowest face index resolved in
/// the file, and the SHA-256 of the file's bytes as drawn, in hex (a stdlib hash, so a caller can
/// check a file against it).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FontFile {
    pub path: PathBuf,
    pub version: String,
}

/// The face files a session resolved to draw or measure text: each face a glyph of a parsed `usvg`
/// tree comes from (SVG, `Text`, `measure_text`; [`FontLibrary::mark_drawn`]) and, for canvas, the
/// first face of each `resolve_font` and the fallback face of each codepoint of its text. Candidates
/// that draw nothing (the rest of the fallback list) are not listed. One entry per file, with the
/// bytes that were drawn (an installed file stays mapped) and the lowest face index resolved in it.
#[derive(Default)]
pub struct ResolvedFiles {
    files: Mutex<BTreeMap<PathBuf, (FileData, u32)>>,
    /// The hash of a registered file whose drawn bytes are decoded from it (WOFF, WOFF2): the
    /// file's own bytes, so a caller can check the file against it (`FontFileDto`).
    file_hashes: Mutex<HashMap<PathBuf, String>>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

impl std::fmt::Debug for ResolvedFiles {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let files = self.files.lock().unwrap_or_else(|e| e.into_inner());
        f.debug_list().entries(files.keys()).finish()
    }
}

impl ResolvedFiles {
    fn set_file_hash(&self, path: &Path, file: &[u8]) {
        let mut hashes = self.file_hashes.lock().unwrap_or_else(|e| e.into_inner());
        hashes.insert(path.to_owned(), sha256_hex(file));
    }

    fn insert(&self, path: PathBuf, data: FileData, index: u32) {
        let mut files = self.files.lock().unwrap_or_else(|e| e.into_inner());
        let entry = files.entry(path).or_insert((data, index));
        entry.1 = entry.1.min(index);
    }

    /// The files with their versions, sorted by path; hashes each file once per call.
    pub fn report(&self) -> Vec<FontFile> {
        let files: Vec<(PathBuf, FileData, u32)> = {
            let files = self.files.lock().unwrap_or_else(|e| e.into_inner());
            files
                .iter()
                .map(|(p, (d, i))| (p.clone(), d.clone(), *i))
                .collect()
        };
        let hashes = self
            .file_hashes
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        files
            .into_iter()
            .map(|(path, data, index)| {
                let bytes = (*data).as_ref();
                let revision = skrifa::FontRef::from_index(bytes, index)
                    .ok()
                    .and_then(|font| {
                        use skrifa::raw::TableProvider;
                        font.head().ok()
                    })
                    .map_or_else(
                        || "unknown".to_owned(),
                        |head| format!("{:.3}", head.font_revision().to_f64()),
                    );
                let hash = hashes
                    .get(&path)
                    .cloned()
                    .unwrap_or_else(|| sha256_hex(bytes));
                FontFile {
                    path,
                    version: format!("{revision} sha256:{hash}"),
                }
            })
            .collect()
    }
}

fn face_count(bytes: &[u8]) -> usize {
    let mut db = Database::new();
    db.load_font_source(Source::Binary(Arc::new(bytes.to_vec())))
        .len()
}

/// The installed fonts, loaded once per process (`load_system_fonts`, no system paths in code).
fn system_fonts() -> &'static Database {
    static SYSTEM: OnceLock<Database> = OnceLock::new();
    SYSTEM.get_or_init(|| {
        let mut db = Database::new();
        db.load_system_fonts();
        db
    })
}

/// One face of a family, with what the matching needs.
#[derive(Debug, Clone, Copy)]
pub struct Face {
    pub id: ID,
    pub desc: FaceDesc,
}

/// The faces a chain resolves to for one request.
#[derive(Debug, Clone, Default)]
pub struct Resolution {
    /// The candidate faces per codepoint, in order: one per family of the chain that exists, then
    /// one per family of the fallback list; each face once.
    pub faces: Vec<(ID, Matched)>,
    /// The family of each face of `faces` as written in the chain (or the fallback list's name).
    pub face_families: Vec<String>,
    /// The families of the chain when none of them exists (each reported).
    pub missing_families: Vec<String>,
    /// The first family of the chain that exists and its match, for the missing-face report.
    pub primary: Option<(String, Matched)>,
}

/// The resolved database of a session; `Send + Sync` for the rasterizer threads.
pub struct FontLibrary {
    db: Arc<Database>,
    /// `usvg` font keys: index into `ids`.
    ids: Vec<ID>,
    keys: HashMap<ID, u64>,
    /// Registered families (lowercase name) → faces with their descriptor ranges.
    registered: RegisteredFaces,
    /// The files of the registered faces.
    registered_paths: RegisteredPaths,
    /// Installed families (lowercase name, every name a face carries) → faces.
    installed: HashMap<String, Vec<ID>>,
    /// Families resolved so far (lowercase name → faces), with the `wght` ranges read from `fvar`.
    families: Mutex<HashMap<String, Arc<Vec<Face>>>>,
    coverage: Mutex<HashMap<(ID, char), bool>>,
    /// Per (face, glyph): the unbounded COLRv1 composite mode it uses, which Oxtrope refuses.
    unbounded: Mutex<HashMap<(ID, u32), Option<skrifa::font::glyph::color::CompositeMode>>>,
    /// Installed font files mapped so far, once per file (a collection's faces share it).
    file_data: Mutex<HashMap<PathBuf, FileData>>,
    /// The generic table's file entries resolved to their family (lowercase), once.
    file_families: HashMap<&'static str, String>,
    /// The face files resolved to draw or measure (shared with the registry).
    resolved: Arc<ResolvedFiles>,
}

/// The bytes of a font file: mapped (installed files) or owned (registered files).
type FileData = Arc<dyn AsRef<[u8]> + Send + Sync>;

impl std::fmt::Debug for FontLibrary {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FontLibrary")
            .field("faces", &self.ids.len())
            .finish()
    }
}

impl FontLibrary {
    /// The files loaded from `fontDirs`, once per file even for collections. The registry clones
    /// the system database before loading the directories, so system faces retain their IDs.
    /// Explicit registrations use binary sources.
    pub fn directory_files(&self) -> std::collections::BTreeSet<&Path> {
        let system = system_fonts();
        self.db
            .faces()
            .filter(|face| system.face(face.id).is_none())
            .filter_map(|face| match &face.source {
                Source::File(p) | Source::SharedFile(p, _) => Some(p.as_path()),
                Source::Binary(_) => None,
            })
            .collect()
    }

    fn new(db: Database, registered: RegisteredFaces, registered_paths: RegisteredPaths) -> Self {
        let ids: Vec<ID> = db.faces().map(|f| f.id).collect();
        let keys = ids
            .iter()
            .enumerate()
            .map(|(i, id)| (*id, i as u64))
            .collect();
        let mut installed: HashMap<String, Vec<ID>> = HashMap::new();
        let registered_ids: Vec<ID> = registered.values().flatten().map(|(id, _)| *id).collect();
        for face in db.faces() {
            if registered_ids.contains(&face.id) {
                continue;
            }
            let mut names: Vec<String> = face
                .families
                .iter()
                .map(|(n, _)| n.to_lowercase())
                .collect();
            names.dedup();
            for name in names {
                installed.entry(name).or_default().push(face.id);
            }
        }
        let mut file_families = HashMap::new();
        for (_, entry) in GENERIC_TABLE {
            let Generic::File(file) = *entry else {
                continue;
            };
            let family = db.faces().find_map(|face| {
                let path = match &face.source {
                    Source::File(p) | Source::SharedFile(p, _) => p,
                    Source::Binary(_) => return None,
                };
                (path.file_name()? == file)
                    .then(|| face.families.first().map(|(n, _)| n.to_lowercase()))?
            });
            if let Some(family) = family {
                file_families.insert(file, family);
            }
        }
        Self {
            db: Arc::new(db),
            ids,
            keys,
            registered,
            registered_paths,
            installed,
            families: Mutex::new(HashMap::new()),
            coverage: Mutex::new(HashMap::new()),
            unbounded: Mutex::new(HashMap::new()),
            file_data: Mutex::new(HashMap::new()),
            file_families,
            resolved: Arc::default(),
        }
    }

    /// Records the faces whose glyphs a parsed tree holds as resolved ([`ResolvedFiles`]): only
    /// those, not every face `usvg` loaded to look for a glyph (the fallback candidates).
    pub fn mark_drawn(&self, tree: &usvg::Tree) {
        for key in tree.font_keys() {
            if let Some(id) = self.id(key.0) {
                self.mark_resolved(id);
            }
        }
    }

    /// The first glyph of a parsed tree's text that is a COLR glyph with an unbounded COLRv1
    /// composite mode (`clear`, `src`, `src_in`, `dest_in`, `src_out`, `dest_atop`), which Oxtrope
    /// refuses in `Text`, SVG and canvas alike: its cluster's text, its family and the refusal.
    /// Looked up once per (face, glyph).
    pub fn refused_color_glyph(&self, tree: &usvg::Tree) -> Option<(String, String, String)> {
        let mut found = None;
        self.refused_in(tree.root(), &mut found);
        found
    }

    fn refused_in(&self, g: &usvg::Group, found: &mut Option<(String, String, String)>) {
        for node in g.children() {
            if found.is_some() {
                return;
            }
            if let usvg::Node::Text(t) = node {
                for span in t.layouted() {
                    for glyph in &span.positioned_glyphs {
                        let Some(id) = self.id(glyph.font.0) else {
                            continue;
                        };
                        let key = (id, glyph.id.0);
                        let cached = self
                            .unbounded
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .get(&key)
                            .copied();
                        let mode = cached.unwrap_or_else(|| {
                            let mode = self
                                .face_data(id)
                                .and_then(|d| skrifa::Font::new(d.data, d.index))
                                .and_then(|font| super::color::unbounded_mode(&font, glyph.id.0));
                            self.unbounded
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .insert(key, mode);
                            mode
                        });
                        if let Some(mode) = mode {
                            let family = self
                                .db
                                .face(id)
                                .and_then(|f| f.families.first().map(|(n, _)| n.clone()))
                                .unwrap_or_default();
                            *found = Some((
                                glyph.text.clone(),
                                family,
                                super::color::unbounded_refusal(mode),
                            ));
                            return;
                        }
                    }
                }
            }
            if let usvg::Node::Group(c) = node {
                self.refused_in(c, found);
            }
            node.subroots(|sub| self.refused_in(sub, found));
        }
    }

    /// Records a face as resolved to draw or measure text ([`ResolvedFiles`]).
    pub fn mark_resolved(&self, id: ID) {
        let (Some((path, index)), Some(data)) = (self.face_file(id), self.face_data(id)) else {
            return;
        };
        self.resolved.insert(path, data.data, index);
    }

    pub fn database(&self) -> &Arc<Database> {
        &self.db
    }

    /// The data of a face for `usvg`: registered bytes as they are, an installed file mapped once
    /// (never read onto the heap).
    pub fn face_data(&self, id: ID) -> Option<usvg::FontData> {
        let (source, index) = self.db.face_source(id)?;
        let data: FileData = match source {
            Source::Binary(data) | Source::SharedFile(_, data) => data,
            Source::File(path) => {
                let mut files = self.file_data.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(data) = files.get(&path) {
                    data.clone()
                } else {
                    let data = map_file(&path)?;
                    files.insert(path, data.clone());
                    data
                }
            }
        };
        Some(usvg::FontData { data, index })
    }

    /// Runs `f` on a face's font (`skrifa`), over its mapped data.
    pub(crate) fn with_font<T>(
        &self,
        id: ID,
        f: impl FnOnce(&skrifa::FontRef<'_>) -> Option<T>,
    ) -> Option<T> {
        let data = self.face_data(id)?;
        let font = skrifa::FontRef::from_index(data.as_bytes(), data.index).ok()?;
        f(&font)
    }

    /// The `usvg` key of a face.
    pub fn key(&self, id: ID) -> Option<u64> {
        self.keys.get(&id).copied()
    }

    /// The face of a `usvg` key.
    pub fn id(&self, key: u64) -> Option<ID> {
        self.ids.get(usize::try_from(key).ok()?).copied()
    }

    /// The family a chain entry names: a registered or installed family name, or the generic
    /// table's family; `None` if it names nothing.
    pub fn family_key(&self, family: &Family) -> Option<String> {
        match family {
            Family::Named(name) => {
                let lower = name.to_lowercase();
                (self.registered.contains_key(&lower) || self.installed.contains_key(&lower))
                    .then_some(lower)
            }
            Family::Generic(g) => {
                let (_, entry) = GENERIC_TABLE.iter().find(|(k, _)| k == g)?;
                match entry {
                    Generic::Name(name) => self.family_key(&Family::Named((*name).to_owned())),
                    Generic::File(file) => self.file_families.get(file).cloned(),
                }
            }
        }
    }

    /// The file and the face index in it of a face: the file `registerFont` named for a registered
    /// face, the installed file otherwise (canvas draws exactly this face).
    pub fn face_file(&self, id: ID) -> Option<(PathBuf, u32)> {
        let (source, index) = self.db.face_source(id)?;
        let path = match source {
            Source::File(path) | Source::SharedFile(path, _) => path,
            Source::Binary(_) => self.registered_paths.get(&id)?.clone(),
        };
        Some((path, index))
    }

    /// The faces of a family key (`family_key`): registered faces shadow installed ones.
    pub fn faces(&self, key: &str) -> Arc<Vec<Face>> {
        let mut families = self.families.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(faces) = families.get(key) {
            return faces.clone();
        }
        let faces: Vec<Face> = if let Some(reg) = self.registered.get(key) {
            reg.iter()
                .flat_map(|&(id, weight)| {
                    self.descs(id, Some(weight))
                        .map(move |desc| Face { id, desc })
                })
                .collect()
        } else {
            let ids = self.installed.get(key).map_or(&[][..], Vec::as_slice);
            let weights = self.installed_weights(ids);
            ids.iter()
                .flat_map(|&id| {
                    let weight = weights.get(&id).map(|&w| (w, w));
                    self.descs(id, weight).map(move |desc| Face { id, desc })
                })
                .collect()
        };
        let faces = Arc::new(faces);
        families.insert(key.to_owned(), faces.clone());
        faces
    }

    /// The weights of a family's installed static faces by Oxtrope's rule: the OS/2 `usWeightClass`
    /// (400 without an OS/2 table, as `fontdb` reads it), 700 for a face below 600 with the OS/2
    /// `fsSelection` BOLD bit or the `head.macStyle` bold bit; faces of the same style and stretch
    /// that still share a weight take the weight of their subfamily name. Variable faces (a `wght`
    /// axis) are not listed: their range is the axis.
    fn installed_weights(&self, ids: &[ID]) -> HashMap<ID, f32> {
        let mut weights = HashMap::new();
        let mut groups: HashMap<(fontdb::Style, u32, u32), Vec<ID>> = HashMap::new();
        for &id in ids {
            let Some(info) = self.db.face(id) else {
                continue;
            };
            if self.axes(id).wght.is_some() {
                continue;
            }
            let bold = self
                .with_font(id, |font| {
                    use skrifa::raw::TableProvider;
                    use skrifa::raw::tables::{head::MacStyle, os2::SelectionFlags};
                    let os2 = font
                        .os2()
                        .is_ok_and(|t| t.fs_selection().contains(SelectionFlags::BOLD));
                    let head = font
                        .head()
                        .is_ok_and(|t| t.mac_style().contains(MacStyle::BOLD));
                    Some(os2 || head)
                })
                .unwrap_or(false);
            let class = f32::from(info.weight.0);
            let weight = if bold && class < matching::BOLD {
                700.0
            } else {
                class
            };
            weights.insert(id, weight);
            groups
                .entry((
                    info.style,
                    stretch_percent(info.stretch).to_bits(),
                    weight.to_bits(),
                ))
                .or_default()
                .push(id);
        }
        for ids in groups.values().filter(|ids| ids.len() > 1) {
            for &id in ids {
                if let Some(w) = self.subfamily_weight(id) {
                    weights.insert(id, w);
                }
            }
        }
        weights
    }

    /// The weight a face's subfamily name gives (`SUBFAMILY_WEIGHTS`): the typographic subfamily
    /// (name ID 17) when the face has one, as its family is the typographic family (ID 16) in
    /// `fontdb`, else the subfamily (ID 2).
    fn subfamily_weight(&self, id: ID) -> Option<f32> {
        use skrifa::MetadataProvider;
        use skrifa::string::StringId;
        let name = self.with_font(id, |font| {
            [
                StringId::TYPOGRAPHIC_SUBFAMILY_NAME,
                StringId::SUBFAMILY_NAME,
            ]
            .into_iter()
            .find_map(|sid| font.localized_strings(sid).english_or_first())
            .map(|s| s.chars().collect::<String>())
        })?;
        let key: String = name
            .chars()
            .filter(|c| !matches!(c, ' ' | '-' | '_'))
            .flat_map(char::to_lowercase)
            .collect();
        SUBFAMILY_WEIGHTS
            .iter()
            .find(|(word, _)| key.contains(word))
            .map(|(_, w)| *w)
    }

    /// A face's descriptions: registered faces use their descriptor, installed ones their `wght`
    /// axis (a variable face) or their weight by the installed-face rule (`installed_weights`). An upright face with an `ital` or
    /// `slnt` axis also counts as italic or oblique, because `usvg` sets those axes for `font-style`.
    fn descs(&self, id: ID, descriptor: Option<(f32, f32)>) -> impl Iterator<Item = FaceDesc> {
        let info = self.db.face(id);
        let axes = self.axes(id);
        let found = info.map(|info| {
            let style = match info.style {
                fontdb::Style::Normal => Style::Normal,
                fontdb::Style::Italic => Style::Italic,
                fontdb::Style::Oblique => Style::Oblique,
            };
            let weight = descriptor.unwrap_or_else(|| {
                axes.wght
                    .unwrap_or((f32::from(info.weight.0), f32::from(info.weight.0)))
            });
            let stretch = stretch_percent(info.stretch);
            matching::axis_styles(style, axes.ital, axes.slnt.is_some())
                .into_iter()
                .map(move |style| FaceDesc {
                    style,
                    weight,
                    stretch,
                })
        });
        found.into_iter().flatten()
    }

    fn axes(&self, id: ID) -> Axes {
        use skrifa::MetadataProvider;
        self.with_font(id, |font| {
            let mut axes = Axes::default();
            for axis in font.axes().iter() {
                let tag = axis.tag();
                // A font's `fvar` may give an axis inverted; the range is read low to high, so a
                // clamp to it never panics.
                let (a, b) = (axis.min_value(), axis.max_value());
                let range = (a.min(b), a.max(b));
                if tag == skrifa::Tag::new(b"wght") {
                    axes.wght = Some(range);
                } else if tag == skrifa::Tag::new(b"ital") {
                    axes.ital = true;
                } else if tag == skrifa::Tag::new(b"slnt") {
                    axes.slnt = Some(range);
                }
            }
            Some(axes)
        })
        .unwrap_or_default()
    }

    /// Whether a match is the italic instance of an upright face's `ital` axis ([`matching::axis_styles`]):
    /// drawn with `'ital' 1`, since `usvg` and `skia-canvas` set that axis only for `italic` (`usvg` sets
    /// `slnt` for `oblique`).
    pub fn ital_instance(&self, id: ID, m: &Matched) -> bool {
        m.style == Style::Italic
            && self
                .db
                .face(id)
                .is_some_and(|f| f.style == fontdb::Style::Normal)
            && self.axes(id).ital
    }

    /// The `'slnt'` setting of a match that is the oblique instance of an upright face's `slnt`
    /// axis ([`matching::axis_styles`]; an `oblique` request matched to it, or an `italic` one on a
    /// face without an `ital` axis, matched as `Oblique`): [`StyleAxis::slnt`] of the axis range, written explicitly
    /// because `usvg` maps `italic` to `ital` and `oblique` to its own slant. A face with both axes counts too: its
    /// italic instance stays `'ital' 1` ([`Self::ital_instance`]), its oblique one is `'slnt'`.
    pub fn slnt_instance(&self, id: ID, m: &Matched) -> Option<StyleAxis> {
        if m.style != Style::Oblique
            || !self
                .db
                .face(id)
                .is_some_and(|f| f.style == fontdb::Style::Normal)
        {
            return None;
        }
        self.axes(id).slnt.map(StyleAxis::slnt)
    }

    /// The `'slnt'` setting of the first face of a resolution that draws as a `slnt` instance
    /// ([`Self::slnt_instance`]): the setting reaches every face of the text, and the faces
    /// without the axis ignore it.
    pub fn slnt(&self, res: &Resolution) -> Option<StyleAxis> {
        res.faces
            .iter()
            .find_map(|(id, m)| self.slnt_instance(*id, m))
    }

    /// Whether a face of a resolution (the chain's or the fallback list's) draws as an `ital` axis
    /// instance ([`Self::ital_instance`]): the axis setting reaches every face of the text, and the
    /// faces without the axis ignore it.
    pub fn ital(&self, res: &Resolution) -> bool {
        res.faces.iter().any(|(id, m)| self.ital_instance(*id, m))
    }

    /// Resolves a chain for a request: family by family, then the fallback list.
    pub fn resolve(&self, families: &[Family], req: Request) -> Resolution {
        let mut out = Resolution::default();
        let push = |out: &mut Resolution, key: &str, family: String| -> Option<Matched> {
            let faces = self.faces(key);
            let descs: Vec<FaceDesc> = faces.iter().map(|f| f.desc).collect();
            let m = matching::match_face(&descs, req)?;
            let id = faces[m.face].id;
            if !out.faces.iter().any(|(i, _)| *i == id) {
                out.faces.push((id, m));
                out.face_families.push(family);
            }
            Some(m)
        };
        for family in families {
            if let Some(key) = self.family_key(family) {
                let m = push(&mut out, &key, display(family));
                if out.primary.is_none() {
                    out.primary = m.map(|m| (display(family), m));
                }
            }
        }
        if out.primary.is_none() {
            out.missing_families = families.iter().map(display).collect();
        }
        for name in FALLBACK_LIST {
            if let Some(key) = self.family_key(&Family::Named((*name).to_owned())) {
                push(&mut out, &key, (*name).to_owned());
            }
        }
        out
    }

    /// Whether a face has a glyph for `c` (its character map).
    pub fn covers(&self, id: ID, c: char) -> bool {
        use skrifa::MetadataProvider;
        let mut cache = self.coverage.lock().unwrap_or_else(|e| e.into_inner());
        *cache
            .entry((id, c))
            .or_insert_with(|| self.with_font(id, |font| font.charmap().map(c)).is_some())
    }

    /// The codepoints of `text` no face of the resolution has a glyph for (default-ignorable and
    /// control codepoints draw nothing and are skipped), each once, in order.
    pub fn missing_codepoints(&self, res: &Resolution, text: &str) -> Vec<char> {
        let mut out: Vec<char> = Vec::new();
        for c in text.chars() {
            if ignorable(c) || out.contains(&c) {
                continue;
            }
            if !res.faces.iter().any(|(id, _)| self.covers(*id, c)) {
                out.push(c);
            }
        }
        out
    }
}

/// The variation axes of a face that matching reads.
#[derive(Debug, Clone, Copy, Default)]
struct Axes {
    wght: Option<(f32, f32)>,
    ital: bool,
    /// The `slnt` axis range.
    slnt: Option<(f32, f32)>,
}

/// The style axis setting a face is drawn with besides `wght`: `'ital' 1` for the italic instance
/// of an `ital` axis, `'slnt' <value>` for the oblique instance of a `slnt` axis (on a face with
/// both axes, `italic` matches the former and `oblique` the latter).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum StyleAxis {
    Ital,
    Slnt(f32),
}

impl StyleAxis {
    /// The slant Oxtrope draws `italic`/`oblique` with on a `slnt` axis: -14 (the CSS `oblique`
    /// default angle, 14 degrees, as `slnt` counts it), clamped to the axis `range` (either order).
    pub const SLNT: f32 = -14.0;

    pub fn slnt(range: (f32, f32)) -> Self {
        Self::Slnt(
            Self::SLNT
                .max(range.0.min(range.1))
                .min(range.0.max(range.1)),
        )
    }

    /// The setting as a `font-variation-settings` entry.
    pub fn css(&self) -> String {
        match self {
            Self::Ital => "'ital' 1".to_owned(),
            Self::Slnt(v) => format!("'slnt' {v}"),
        }
    }
}

/// A font file mapped into memory (`src/macos/files.rs`); read elsewhere.
#[cfg(target_os = "macos")]
fn map_file(path: &Path) -> Option<FileData> {
    crate::macos::files::map_file(path)
}
#[cfg(not(target_os = "macos"))]
fn map_file(path: &Path) -> Option<FileData> {
    Some(Arc::new(std::fs::read(path).ok()?))
}

/// A chain entry as written.
pub fn display(family: &Family) -> String {
    match family {
        Family::Named(n) | Family::Generic(n) => n.clone(),
    }
}

fn stretch_percent(s: fontdb::Stretch) -> f32 {
    use fontdb::Stretch::*;
    match s {
        UltraCondensed => 50.0,
        ExtraCondensed => 62.5,
        Condensed => 75.0,
        SemiCondensed => 87.5,
        Normal => 100.0,
        SemiExpanded => 112.5,
        Expanded => 125.0,
        ExtraExpanded => 150.0,
        UltraExpanded => 200.0,
    }
}

/// Codepoints that draw nothing: controls and `Default_Ignorable_Code_Point` (Unicode).
pub fn ignorable(c: char) -> bool {
    let u = c as u32;
    c.is_control()
        || matches!(u,
            0x00AD | 0x034F | 0x061C | 0x115F..=0x1160 | 0x17B4..=0x17B5 | 0x180B..=0x180F
            | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x206F | 0x3164 | 0xFE00..=0xFE0F
            | 0xFEFF | 0xFFA0 | 0xFFF0..=0xFFF8 | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A
            | 0xE0000..=0xE0FFF)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    /// A copy of an installed single-face file with OS/2 `usWeightClass`, OS/2 `fsSelection` and
    /// `head.macStyle` set (table checksums are not checked by the parsers).
    fn patched(name: &str, class: u16, fs_selection: u16, mac_style: u16) -> Vec<u8> {
        let path = system_fonts()
            .faces()
            .find_map(|f| match &f.source {
                Source::File(p) if p.file_name().is_some_and(|n| n == name) => Some(p.clone()),
                _ => None,
            })
            .unwrap_or_else(|| panic!("{name} is not installed"));
        let mut bytes = std::fs::read(path).unwrap();
        let u16_at = |b: &[u8], o: usize| u16::from_be_bytes([b[o], b[o + 1]]);
        let u32_at = |b: &[u8], o: usize| u32::from_be_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
        let table = |b: &[u8], tag: &[u8; 4]| {
            (0..usize::from(u16_at(b, 4)))
                .map(|i| 12 + 16 * i)
                .find(|&r| &b[r..r + 4] == tag)
                .map(|r| u32_at(b, r + 8) as usize)
                .unwrap()
        };
        let os2 = table(&bytes, b"OS/2");
        let head = table(&bytes, b"head");
        bytes[os2 + 4..os2 + 6].copy_from_slice(&class.to_be_bytes());
        bytes[os2 + 62..os2 + 64].copy_from_slice(&fs_selection.to_be_bytes());
        bytes[head + 44..head + 46].copy_from_slice(&mac_style.to_be_bytes());
        bytes
    }

    /// The weight the installed-face rule gives the only face of a database.
    fn weight_of(bytes: Vec<u8>) -> (f32, f32) {
        let mut db = Database::new();
        db.load_font_source(Source::Binary(Arc::new(bytes)));
        let lib = FontLibrary::new(db, HashMap::new(), HashMap::new());
        let faces = lib.faces("georgia");
        assert_eq!(faces.len(), 1);
        faces[0].desc.weight
    }

    /// Below 600 with the OS/2 `fsSelection` BOLD bit (0x20) or the `head.macStyle` bold bit (0x01)
    /// → 700; otherwise `usWeightClass`.
    #[test]
    fn the_bold_bits_below_600_give_700() {
        assert_eq!(
            weight_of(patched("Georgia.ttf", 400, 0x40, 0)),
            (400.0, 400.0)
        );
        assert_eq!(
            weight_of(patched("Georgia.ttf", 400, 0x20, 0)),
            (700.0, 700.0)
        );
        assert_eq!(
            weight_of(patched("Georgia.ttf", 500, 0x20, 0)),
            (700.0, 700.0)
        );
        assert_eq!(
            weight_of(patched("Georgia.ttf", 400, 0x40, 1)),
            (700.0, 700.0)
        );
        // 600 and above keep their class.
        assert_eq!(
            weight_of(patched("Georgia.ttf", 600, 0x20, 1)),
            (600.0, 600.0)
        );
        assert_eq!(
            weight_of(patched("Georgia.ttf", 900, 0x20, 0)),
            (900.0, 900.0)
        );
    }
}
