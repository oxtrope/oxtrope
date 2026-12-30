//! The native text layout, outline and metrics cache. One cache per session's font registry holds every
//! laid-out text (`measure_text`, `measure_runs`, `text_line` and canvas text alike), each font's box and
//! baselines, each glyph outline per (face, glyph, variation coordinates), the face instances the
//! outlines are drawn from and each parsed CSS font string. Its bound holds all text memory: the entries
//! and the bytes reserved outside them (the registry's outline table). An insert or a reservation past it
//! drops the least recently used entries until a quarter of the bound is free; a registration (a new
//! library) and the Soft level empty it.

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::Arc;

use super::css::CssFont;
use super::runs::Line;
use super::text::{FontBox, Outline, TextLayout};

/// The cache's byte bound: 32 MiB.
pub const TEXT_CACHE_BYTES: usize = 32 << 20;

/// What an entry is cached by: a kind byte ([`kind`]), then the kind's fields as bytes. Byte keys
/// let a lookup reuse one buffer (no allocation on a hit).
pub type Key = Vec<u8>;

/// The kinds of entry, the first byte of a key.
pub mod kind {
    /// A text in one font: the font's serialization (`css::serialize_font`), a NUL, the text
    /// state's fixed bytes (`TextState::write_key`), then the text.
    pub const LAYOUT: u8 = 1;
    /// A line of styled runs (`text_line`): each run's font, text and spacing.
    pub const LINE: u8 = 2;
    /// A font's box and baselines, by the font's serialization.
    pub const FONT_BOX: u8 = 3;
    /// A glyph outline: the face's `usvg` key, the glyph id and the variation coordinates (tag,
    /// value bits).
    pub const OUTLINE: u8 = 4;
    /// A face instance at variation coordinates (none: the default instance).
    pub const INSTANCE: u8 = 5;
    /// A CSS font string, parsed and serialized (the cache keys fonts by serialization).
    pub const FONT: u8 = 6;
    /// The outline paths of a text document (`text_paths`): the document.
    pub const PATHS: u8 = 7;
}

fn key_bytes(key: &Key) -> usize {
    std::mem::size_of::<Key>() + key.capacity()
}

/// A cached value.
#[derive(Clone)]
pub enum Value {
    Layout(Arc<TextLayout>),
    Line(Arc<Line>),
    FontBox(FontBox),
    /// `None`: the glyph has no outline (a bitmap glyph, an empty glyph).
    Outline(Option<Arc<Outline>>),
    /// `None`: the face does not load.
    Instance(Option<skrifa::Font>),
    /// A CSS font (an invalid one as `10px sans-serif`) and its serialization.
    Font(Arc<(CssFont, String)>),
    /// The outline paths of a text document.
    Paths(Arc<super::paths::TextPaths>),
}

/// The bytes counted for a face instance: its parsed tables' state, not the font file (mapped or
/// held by the library). Measured with a counting allocator after outlining up to 20 000 glyphs: at
/// most 3 072 bytes (Helvetica `glyf` 2 560, Hiragino Sans W3 `CFF` 3 072, SF NS variable 2 560 at
/// its default, 3 296 for the default and an instance at two axes together); 4 096 bounds each.
const INSTANCE_BYTES: usize = 4096;

/// The bytes counted per entry for the map's own slot.
const SLOT_BYTES: usize = 32;

impl Value {
    fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + match self {
                Self::Layout(l) => l.bytes(),
                Self::Line(l) => l.bytes(),
                Self::FontBox(_) => 0,
                Self::Outline(o) => o.as_ref().map_or(0, |o| o.bytes()),
                Self::Instance(_) => INSTANCE_BYTES,
                Self::Paths(p) => p.bytes(),
                Self::Font(f) => {
                    // The `Arc`'s counts, the font, its families' strings and the serialization.
                    16 + std::mem::size_of::<(CssFont, String)>()
                        + f.0.families.capacity() * std::mem::size_of::<super::css::Family>()
                        + f.0
                            .families
                            .iter()
                            .map(|f| match f {
                                super::css::Family::Generic(n) | super::css::Family::Named(n) => {
                                    n.capacity()
                                }
                            })
                            .sum::<usize>()
                        + f.1.capacity()
                        + f.0.variations.capacity() * std::mem::size_of::<([u8; 4], f32)>()
                }
            }
    }
}

/// A fast hasher for the cache's keys (the multiply-rotate of `rustc`'s `FxHasher`, 8 bytes a
/// step): no allocation and no per-process seed (the keys are the scene's own strings, not input
/// from a network).
#[derive(Default)]
pub struct KeyHasher(u64);

impl Hasher for KeyHasher {
    fn write(&mut self, bytes: &[u8]) {
        const K: u64 = 0x51_7c_c1_b7_27_22_0a_95;
        let (words, rest) = bytes.as_chunks::<8>();
        for w in words {
            self.0 = (self.0.rotate_left(5) ^ u64::from_le_bytes(*w)).wrapping_mul(K);
        }
        for &b in rest {
            self.0 = (self.0.rotate_left(5) ^ u64::from(b)).wrapping_mul(K);
        }
    }
    fn finish(&self) -> u64 {
        self.0
    }
}

struct Entry {
    value: Value,
    bytes: usize,
    tick: u64,
}

/// What the cache holds and how it was used, for tests and the Governor's log line.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CacheStats {
    pub entries: usize,
    pub bytes: usize,
    pub bound: usize,
    /// Lookups that found their entry, of every kind: a canvas run or a width also looks up its
    /// parsed CSS font string (`kind::FONT`), and a canvas run its font box.
    pub hits: u64,
    /// Lookups that did not, counted as `hits` are (parsed-font lookups included).
    pub misses: u64,
    /// The bytes of the registry's outline table, reserved in the bound next to `bytes` (`bytes +
    /// outline_ids` stays within it): at most about a quarter of the bound before the table starts
    /// a new generation.
    pub outline_ids: usize,
}

/// The byte-bounded cache: least recently used entries go first when an insert passes the bound.
/// A hit only stamps its entry with the use count; the order is sorted out when entries must go.
pub struct TextCache {
    map: HashMap<Key, Entry, BuildHasherDefault<KeyHasher>>,
    tick: u64,
    bytes: usize,
    /// Bytes held outside the entries and counted in the bound (the outline table).
    reserved: usize,
    bound: usize,
    hits: u64,
    misses: u64,
}

impl std::fmt::Debug for TextCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TextCache")
            .field("stats", &self.stats())
            .finish()
    }
}

impl Default for TextCache {
    fn default() -> Self {
        Self::with_bound(TEXT_CACHE_BYTES)
    }
}

impl TextCache {
    /// A cache that holds at most `bound` bytes.
    pub fn with_bound(bound: usize) -> Self {
        Self {
            map: HashMap::default(),
            tick: 0,
            bytes: 0,
            reserved: 0,
            bound,
            hits: 0,
            misses: 0,
        }
    }

    /// The value of `key`, counted as a hit (and made the most recent) or a miss.
    pub fn get(&mut self, key: &[u8]) -> Option<Value> {
        let Some(entry) = self.map.get_mut(key) else {
            self.misses += 1;
            return None;
        };
        self.hits += 1;
        self.tick += 1;
        entry.tick = self.tick;
        Some(entry.value.clone())
    }

    /// Caches `value` under `key`; past the bound, drops the least recently used entries until a
    /// quarter of the bound is free. A value larger than the whole bound is not kept.
    pub fn insert(&mut self, key: Key, value: Value) {
        let bytes = key_bytes(&key) + value.bytes() + SLOT_BYTES;
        if bytes > self.bound {
            return;
        }
        self.tick += 1;
        if let Some(old) = self.map.insert(
            key,
            Entry {
                value,
                bytes,
                tick: self.tick,
            },
        ) {
            self.bytes -= old.bytes;
        }
        self.bytes += bytes;
        self.evict();
    }

    /// Counts `more` bytes into the entry of `key` (a value that grew: a layout's outline plan),
    /// then keeps the bound.
    pub fn grow(&mut self, key: &[u8], more: usize) {
        if let Some(e) = self.map.get_mut(key) {
            e.bytes += more;
            self.bytes += more;
            self.evict();
        }
    }

    /// Counts `more` bytes held outside the entries (the outline table) in the bound, then keeps
    /// it.
    pub fn reserve(&mut self, more: usize) {
        self.reserved += more;
        self.evict();
    }

    /// Returns `less` reserved bytes (the outline table's new generation).
    pub fn unreserve(&mut self, less: usize) {
        self.reserved = self.reserved.saturating_sub(less);
    }

    fn evict(&mut self) {
        if self.bytes + self.reserved > self.bound {
            let mut order: Vec<(u64, Key)> =
                self.map.iter().map(|(k, e)| (e.tick, k.clone())).collect();
            // The order is sorted only here, so a hit costs one stamp.
            order.sort_unstable_by_key(|(t, _)| *t);
            let target = self.bound - self.bound / 4;
            for (_, k) in order {
                if self.bytes + self.reserved <= target {
                    break;
                }
                if let Some(e) = self.map.remove(&k) {
                    self.bytes -= e.bytes;
                }
            }
        }
    }

    /// Empties the cache's entries (a registration, the Governor's Soft level); returns the bytes
    /// they held. The reserved bytes are their holder's to return.
    pub fn clear(&mut self) -> usize {
        let bytes = self.bytes;
        self.map.clear();
        self.bytes = 0;
        bytes
    }

    pub fn stats(&self) -> CacheStats {
        CacheStats {
            entries: self.map.len(),
            bytes: self.bytes,
            bound: self.bound,
            hits: self.hits,
            misses: self.misses,
            outline_ids: 0,
        }
    }
}

#[cfg(test)]
mod tests {
    //! One bound for all text memory: the entries, the outline table and the parsed CSS font
    //! strings together stay within it.
    use std::path::Path;

    use super::super::library::FontRegistry;
    use super::super::text::TextState;

    const BOUND: usize = 64 << 10;

    fn registry() -> FontRegistry {
        let mut reg = FontRegistry::new(Vec::new()).with_cache_bound(BOUND);
        for (family, file) in [
            ("BF Metrics", "metrics.ttf"),
            ("BF Metrics Var", "metrics-var.ttf"),
        ] {
            let path = Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("src/fonts/testdata")
                .join(file);
            reg.register(family, &path, "100 900").unwrap();
        }
        reg
    }

    /// The outline table counts inside the bound: canvas runs at 800 weights of a variable face
    /// (an outline id per glyph and instance) next to widths of distinct strings keep the entries
    /// and the table together within it, and the Soft level returns both.
    #[test]
    fn the_outline_table_counts_inside_the_bound() {
        let mut reg = registry();
        let mut peak = (0, 0);
        for w in 100..900 {
            reg.canvas_text(
                "abo",
                &format!("{w} 24px 'BF Metrics Var'"),
                &TextState::default(),
            );
            reg.measure_text(&format!("ab o {w}"), "13px 'BF Metrics'");
            let s = reg.text_cache_stats();
            assert!(s.bytes + s.outline_ids <= BOUND, "{s:?}");
            peak = (
                peak.0.max(s.bytes + s.outline_ids),
                peak.1.max(s.outline_ids),
            );
        }
        assert!(
            peak.0 > BOUND / 2 && peak.1 > BOUND / 8,
            "both grew: {peak:?}"
        );
        let s = reg.text_cache_stats();
        assert_eq!(reg.release_text_cache(), s.bytes + s.outline_ids);
    }

    /// A parsed CSS font string is an entry: its bytes count (a long string by its length), the
    /// least recently used go with the others, and the Soft level empties them.
    #[test]
    fn parsed_css_font_strings_count_inside_the_bound() {
        let mut reg = registry();
        let long = |n: usize| format!("24px{}'BF Metrics'", " ".repeat(n));
        let before = reg.text_cache_stats().bytes;
        let w = reg.measure_text("ab", &long(20_000));
        assert_eq!(
            w,
            reg.measure_text("ab", "24px 'BF Metrics'"),
            "the same font"
        );
        assert!(
            reg.text_cache_stats().bytes - before > 20_000,
            "{:?}",
            reg.text_cache_stats()
        );
        for n in 0..40 {
            reg.measure_text("ab", &long(10_000 + n));
            let s = reg.text_cache_stats();
            assert!(s.bytes + s.outline_ids <= BOUND, "{s:?}");
        }
        reg.release_text_cache();
        assert_eq!(reg.text_cache_stats().bytes, 0);
    }
}
