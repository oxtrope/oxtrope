//! What a document draws, part by part, so that a raster can be made from the layer's last one by
//! drawing only around what changed.
//!
//! A raster is its parts ([`resvg::Part`]) drawn one after another, and a part writes only within
//! its bounds. So a pixel that no changed part reaches, in the old document or the new one, is
//! drawn by the same parts in the same order in both, and keeps its bytes. The same holds inside
//! the layer of an isolated group without filters, while the group itself is the same. The other
//! pixels are drawn again by every part that reaches them, each whole and in the same place, so with
//! the very operations of a full redraw: clipping a part instead would move where `tiny-skia` cuts
//! its curves, and with it their edges by some levels.
//!
//! The same holds for the px of a band of rows, so several threads draw one raster, each its band
//! ([`Changed::bands`]).

use std::fmt::Write;
use std::ops::Range;
use std::sync::Arc;

use resvg::{Part, Skipped};
use twox_hash::XxHash3_128;
use usvg::{Group, ImageKind, Node, Paint, Transform};

use super::{CROP_MARGIN, PngMemo};

/// The window of a layer a raster holds: `(x, y, width, height)`, layer px.
pub(super) type Window = (u32, u32, u32, u32);

/// One part of a raster, as the next raster's is compared with it.
#[derive(Debug)]
pub(super) struct Drawn {
    /// `xxh3_128` of everything its drawing depends on ([`Content`]).
    hash: u128,
    /// The px of the window it may write, `[left, top, right, bottom)`; empty (all 0) for none.
    area: [u16; 4],
    /// The parts of a group's layer; `None` for a part that is one step.
    layer: Option<Box<Layer>>,
}

/// The layer of an isolated group without filters.
#[derive(Debug)]
struct Layer {
    /// `xxh3_128` of what the group does with it and where it lies, all but its parts.
    hash: u128,
    parts: Vec<Drawn>,
}

impl Drawn {
    /// `parts` with the `bounds` of each ([`Part::drawn_bounds`]), of a raster of `window`.
    /// `png` keeps the hashes of its images' bytes.
    pub fn list(
        parts: &[Part<'_>],
        bounds: &[Option<[f32; 4]>],
        window: Window,
        png: &PngMemo,
    ) -> Vec<Self> {
        let mut content = Content {
            bytes: Vec::new(),
            png,
            images: Vec::new(),
        };
        let parts = parts.iter().zip(bounds);
        parts
            .map(|(part, bounds)| Self::of(part, *bounds, window, &mut content))
            .collect()
    }

    fn of(
        part: &Part<'_>,
        bounds: Option<[f32; 4]>,
        window: Window,
        content: &mut Content<'_>,
    ) -> Self {
        let area = area(bounds, window);
        content.bytes.clear();
        content.transform(part.transform);
        let group = match part.node {
            Node::Group(group) if !part.parts.is_empty() => group,
            node => {
                content.node(node);
                return Self {
                    hash: content.hash(),
                    area,
                    layer: None,
                };
            }
        };
        content.floats([part.thin_stroke_reach()]);
        content.layer(group);
        let hash = content.hash();
        let parts: Vec<Self> = part
            .parts
            .iter()
            .map(|p| Self::of(p, p.drawn_bounds(), window, content))
            .collect();
        content.bytes.clear();
        content.bytes.extend(hash.to_le_bytes());
        for p in &parts {
            content.bytes.extend(p.hash.to_le_bytes());
        }
        Self {
            hash: content.hash(),
            area,
            layer: Some(Box::new(Layer { hash, parts })),
        }
    }

    /// Puts the area of each step of `list` into `out`: where a raster of these parts may be painted,
    /// also one of which only the changed parts were drawn. A group's steps, not the group: its own
    /// area is their box.
    pub fn areas(list: &[Self], out: &mut Vec<[u16; 4]>) {
        for part in list {
            match &part.layer {
                Some(layer) => Self::areas(&layer.parts, out),
                None => out.push(part.area),
            }
        }
    }

    /// The memory of `list`, its own and its layers'.
    pub fn bytes(list: &Vec<Self>) -> usize {
        let layers = list.iter().filter_map(|p| p.layer.as_ref());
        list.capacity() * size_of::<Self>()
            + layers
                .map(|l| size_of::<Layer>() + Self::bytes(&l.parts))
                .sum::<usize>()
    }
}

/// `bounds` with the crop's margin (anti-aliasing, layers rounded to whole px), cut to `window` and
/// in its px.
pub(super) fn area(bounds: Option<[f32; 4]>, (x, y, w, h): Window) -> [u16; 4] {
    let Some([left, top, right, bottom]) = bounds else {
        return [0; 4];
    };
    // A side is at most the texture limit, 16384; the cast saturates.
    let cut = |v: f32, from: u32, len: u32| (v - from as f32).clamp(0.0, len as f32) as u16;
    let out = [
        cut((left - CROP_MARGIN).floor(), x, w),
        cut((top - CROP_MARGIN).floor(), y, h),
        cut((right + CROP_MARGIN).ceil(), x, w),
        cut((bottom + CROP_MARGIN).ceil(), y, h),
    ];
    if out[0] < out[2] && out[1] < out[3] {
        out
    } else {
        [0; 4]
    }
}

/// The steps of `parts`, those in its groups' layers included.
pub(super) fn steps(parts: &[Part<'_>]) -> usize {
    parts.iter().map(|p| steps(&p.parts).max(1)).sum()
}

/// The side of the squares the changed px are counted in.
pub(super) const TILE: usize = 8;

/// The least steps drawn in bands: fewer take a millisecond or two on one thread.
const BAND_STEPS: usize = 128;
/// The most work the bands together may do, against one thread's.
const BAND_REPEAT: f32 = 1.5;
/// The px that take as long as a step does whatever its size (a small path or a word: some 50 µs), of
/// a fill and of a filter. An estimate: it decides where the bands lie and whether there are any,
/// never a byte.
const STEP_PX: f32 = 16384.0;
const FILTER_PX: f32 = 1024.0;

/// `n` bands of about as many rows of a window's tiles, for tests.
#[cfg(test)]
pub(super) fn even((_, _, _, h): Window, n: usize) -> Vec<Range<usize>> {
    let rows = (h as usize).div_ceil(TILE);
    split(&vec![1.0; rows], rows as f32, n)
}

/// Cuts the rows into at most `n` ranges of about equal work.
fn split(by_row: &[f32], total: f32, n: usize) -> Vec<Range<usize>> {
    let mut out = Vec::with_capacity(n);
    let (mut start, mut sum) = (0, 0.0);
    for (row, work) in by_row.iter().enumerate() {
        sum += work;
        if out.len() + 1 < n && sum >= total * (out.len() + 1) as f32 / n as f32 {
            out.push(start..row + 1);
            start = row + 1;
        }
    }
    if start < by_row.len() {
        out.push(start..by_row.len());
    }
    out
}

/// The tiles of a raster to draw: those changed parts reach, or all; of a whole raster or one band.
#[derive(Debug)]
pub(super) struct Changed {
    columns: usize,
    tiles: Vec<bool>,
}

impl Changed {
    /// Every tile: a raster drawn from nothing.
    pub fn all((_, _, w, h): Window) -> Self {
        let columns = (w as usize).div_ceil(TILE);
        Self {
            columns,
            tiles: vec![true; columns * (h as usize).div_ceil(TILE)],
        }
    }

    /// These tiles in `rows` (of tiles) alone.
    pub fn band(&self, rows: &Range<usize>) -> Self {
        let (from, to) = (rows.start * self.columns, rows.end * self.columns);
        let mut tiles = vec![false; self.tiles.len()];
        tiles[from..to].copy_from_slice(&self.tiles[from..to]);
        Self {
            columns: self.columns,
            tiles,
        }
    }

    /// The bands of tile rows to draw `parts`, listed in `drawn`, in on `threads` threads, top to
    /// bottom; one for a drawing not worth more: of few steps, or with much of its work in steps
    /// that reach across the bands, each of which draws them whole.
    pub fn bands(&self, parts: &[Part<'_>], drawn: &[Drawn], threads: usize) -> Vec<Range<usize>> {
        let rows = self.tiles.len() / self.columns;
        let mut steps = Vec::new();
        if threads > 1 {
            self.work(parts, drawn, &mut steps);
        }
        if steps.len() >= BAND_STEPS {
            let total: f32 = steps.iter().map(|s| s.1).sum();
            // The work by tile row, a step's spread over its rows.
            let mut by_row = vec![0.0f32; rows];
            for (at, work) in &steps {
                let each = work / at.len() as f32;
                by_row[at.clone()].iter_mut().for_each(|w| *w += each);
            }
            // One thread is left to the next frame, whose document is checked and parsed on one
            // meanwhile. Fewer bands repeat less.
            for n in [(threads - 1).max(2), 2] {
                let bands = split(&by_row, total, n);
                let drawn: f32 = steps
                    .iter()
                    .map(|(at, work)| {
                        let reach = |b: &&Range<usize>| b.start < at.end && at.start < b.end;
                        work * bands.iter().filter(reach).count() as f32
                    })
                    .sum();
                if bands.len() > 1 && drawn <= total * BAND_REPEAT {
                    return bands;
                }
            }
        }
        std::iter::once(0..rows).collect()
    }

    /// The tile rows and the estimated work of each step that reaches these tiles.
    fn work(&self, parts: &[Part<'_>], drawn: &[Drawn], out: &mut Vec<(Range<usize>, f32)>) {
        for (part, drawn) in parts.iter().zip(drawn) {
            if !self.reaches(drawn.area) {
                continue;
            }
            if let Some(layer) = &drawn.layer {
                self.work(&part.parts, &layer.parts, out);
                continue;
            }
            let [left, top, right, bottom] = drawn.area.map(usize::from);
            let px = ((right - left) * (bottom - top)) as f32;
            let filtered = matches!(part.node, Node::Group(g) if !g.filters().is_empty());
            let each = if filtered { FILTER_PX } else { STEP_PX };
            out.push((top / TILE..bottom.div_ceil(TILE), 1.0 + px / each));
        }
    }

    /// Where the rasters of one window with the parts `old` and `new` may differ.
    pub fn between(old: &[Drawn], new: &[Drawn], (_, _, w, h): Window) -> Self {
        let columns = (w as usize).div_ceil(TILE);
        let mut out = Self {
            columns,
            tiles: vec![false; columns * (h as usize).div_ceil(TILE)],
        };
        out.compare(old, new);
        out
    }

    /// Adds the parts after the common start and before the common end: one by one when they are as
    /// many (moved or repainted), a group of the same layer by the parts in it; else all of them
    /// (added, removed).
    fn compare(&mut self, old: &[Drawn], new: &[Drawn]) {
        let same = |(a, b): &(&Drawn, &Drawn)| a.hash == b.hash;
        let start = old.iter().zip(new).take_while(same).count();
        let (old, new) = (&old[start..], &new[start..]);
        let end = old.iter().rev().zip(new.iter().rev());
        let end = end.take_while(same).count();
        let (old, new) = (&old[..old.len() - end], &new[..new.len() - end]);
        if old.len() != new.len() {
            for part in old.iter().chain(new) {
                self.add(part.area);
            }
            return;
        }
        for (old, new) in old.iter().zip(new).filter(|pair| !same(pair)) {
            match (&old.layer, &new.layer) {
                (Some(a), Some(b)) if a.hash == b.hash => self.compare(&a.parts, &b.parts),
                _ => {
                    self.add(old.area);
                    self.add(new.area);
                }
            }
        }
    }

    /// Puts into `skipped` the `parts`, listed in `drawn`, that draw in no changed tile. Returns the
    /// steps left and the steps there are.
    pub fn skip(
        &self,
        parts: &[Part<'_>],
        drawn: &[Drawn],
        skipped: &mut Skipped,
    ) -> (usize, usize) {
        let (mut left, mut all) = (0, 0);
        for (part, drawn) in parts.iter().zip(drawn) {
            let reaches = self.reaches(drawn.area);
            if !reaches {
                skipped.insert(part.node);
            }
            let (some, of) = match &drawn.layer {
                Some(layer) => self.skip(&part.parts, &layer.parts, skipped),
                None => (1, 1),
            };
            left += if reaches { some } else { 0 };
            all += of;
        }
        (left, all)
    }

    /// The least px box `[left, top, right, bottom)` around the changed tiles, cut to the window;
    /// `None` when nothing changed.
    pub fn bounds(&self, (_, _, w, h): Window) -> Option<[u32; 4]> {
        let rows = || self.tiles.chunks_exact(self.columns);
        let left = rows().filter_map(|r| r.iter().position(|&t| t)).min()?;
        let right = rows().filter_map(|r| r.iter().rposition(|&t| t)).max()? + 1;
        let top = rows().position(|r| r.contains(&true))?;
        let bottom = rows().rposition(|r| r.contains(&true))? + 1;
        let px = |tile: usize, most: u32| ((tile * TILE) as u32).min(most);
        Some([px(left, w), px(top, h), px(right, w), px(bottom, h)])
    }

    /// The tiles an area reaches, as one range per row of tiles.
    fn rows(
        &self,
        [left, top, right, bottom]: [u16; 4],
    ) -> impl Iterator<Item = (usize, usize)> + use<> {
        let columns = self.columns;
        let (first, last) = (usize::from(left) / TILE, usize::from(right).div_ceil(TILE));
        (usize::from(top) / TILE..usize::from(bottom).div_ceil(TILE))
            .map(move |y| (y * columns + first, y * columns + last))
    }

    fn add(&mut self, area: [u16; 4]) {
        for (from, to) in self.rows(area) {
            self.tiles[from..to].fill(true);
        }
    }

    /// Whether an area reaches a changed tile.
    fn reaches(&self, area: [u16; 4]) -> bool {
        self.rows(area)
            .any(|(from, to)| self.tiles[from..to].contains(&true))
    }

    /// Copies every px outside the changed tiles from `old` to `new`, rasters with rows of `stride`
    /// bytes.
    pub fn keep_rest(&self, old: &[u8], new: &mut [u8], stride: usize) {
        for (y, (old, new)) in old
            .chunks_exact(stride)
            .zip(new.chunks_exact_mut(stride))
            .enumerate()
        {
            let row = &self.tiles[y / TILE * self.columns..][..self.columns];
            let mut x = 0;
            for run in row.chunk_by(|a, b| a == b) {
                // The last tile may reach past the row, whose padding past it is zero in both.
                let end = (x + run.len() * TILE * 4).min(stride);
                if !run[0] {
                    new[x..end].copy_from_slice(&old[x..end]);
                }
                x = end;
            }
        }
    }
}

/// Everything the drawing of a node depends on, as bytes: what `resvg` reads of it, floats by their
/// bits, lists by their length first, each kind under its own tag. Ids are left out: they draw
/// nothing, and the backend numbers its own by their place in the document. The transform and the
/// window the node is drawn under are the caller's.
#[derive(Debug)]
struct Content<'a> {
    bytes: Vec<u8>,
    png: &'a PngMemo,
    /// The hashes of the image files met so far, by the address of their bytes, which the tree
    /// holds: one used many times is hashed once, also past the images `png` keeps.
    images: Vec<(*const Vec<u8>, u128)>,
}

impl Content<'_> {
    fn hash(&self) -> u128 {
        XxHash3_128::oneshot(&self.bytes)
    }

    fn tag(&mut self, tag: u8) {
        self.bytes.push(tag);
    }

    fn len(&mut self, len: usize) {
        self.bytes.extend((len as u64).to_le_bytes());
    }

    /// An image file by the hash of its bytes, which are megabytes.
    fn image(&mut self, data: &Arc<Vec<u8>>) {
        let at = Arc::as_ptr(data);
        let known = self.images.iter().find(|(p, _)| *p == at);
        let hash = known.map(|(_, hash)| *hash).unwrap_or_else(|| {
            let hash = self.png.hash(data);
            self.images.push((at, hash));
            hash
        });
        self.bytes.extend(hash.to_le_bytes());
    }

    fn floats<const N: usize>(&mut self, values: [f32; N]) {
        for v in values {
            self.bytes.extend(v.to_bits().to_le_bytes());
        }
    }

    fn transform(&mut self, t: Transform) {
        self.floats([t.sx, t.ky, t.kx, t.sy, t.tx, t.ty]);
    }

    fn node(&mut self, node: &Node) {
        match node {
            Node::Group(group) => {
                self.tag(0);
                self.group(group);
            }
            Node::Path(path) => {
                self.tag(1);
                self.path(path);
            }
            Node::Image(image) => {
                self.tag(2);
                self.tag(u8::from(image.is_visible()));
                self.tag(image.rendering_mode() as u8);
                match image.kind() {
                    ImageKind::JPEG(data)
                    | ImageKind::PNG(data)
                    | ImageKind::GIF(data)
                    | ImageKind::WEBP(data) => {
                        // Told apart by their signatures.
                        self.tag(0);
                        self.image(data);
                    }
                    ImageKind::SVG(tree) => {
                        self.tag(1);
                        self.group(tree.root());
                    }
                }
            }
            // Drawn as its outlines.
            Node::Text(text) => {
                self.tag(3);
                self.group(text.flattened());
            }
        }
    }

    fn group(&mut self, group: &Group) {
        self.layer(group);
        self.len(group.children().len());
        for node in group.children() {
            self.node(node);
        }
    }

    /// A group without its children.
    fn layer(&mut self, group: &Group) {
        self.transform(group.transform());
        self.floats([group.opacity().get()]);
        self.tag(group.blend_mode() as u8);
        self.tag(u8::from(group.isolate()));
        if group.should_isolate() {
            // Where its layer is cut: from more than the drawn outlines for a text.
            let layer = group.layer_bounding_box();
            self.tag(u8::from(layer.is_some()));
            if let Some(b) = layer {
                self.floats([b.left(), b.top(), b.right(), b.bottom()]);
            }
        }
        let mut clip = group.clip_path();
        while let Some(c) = clip {
            self.tag(1);
            self.transform(c.transform());
            self.group(c.root());
            clip = c.clip_path();
        }
        self.tag(0);
        let mut mask = group.mask();
        while let Some(m) = mask {
            self.tag(1);
            let r = m.rect();
            self.floats([r.left(), r.top(), r.right(), r.bottom()]);
            self.tag(m.kind() as u8);
            self.tag(m.color_interpolation() as u8);
            self.group(m.root());
            mask = m.mask();
        }
        self.tag(0);
        self.len(group.filters().len());
        for filter in group.filters() {
            // `feImage`'s content as any group, the rest by its `Debug` form, which holds every
            // field (floats in digits that give them back).
            let Ok(rest) = filter.as_ref().as_ref().try_map_images(|image| {
                self.group(image);
                Ok::<_, std::convert::Infallible>(())
            });
            let mut text = String::new();
            write!(text, "{rest:?}").expect("a String takes any text");
            self.len(text.len());
            self.bytes.extend(text.as_bytes());
        }
    }

    fn path(&mut self, path: &usvg::Path) {
        self.tag(u8::from(path.is_visible()));
        self.tag(path.paint_order() as u8);
        self.tag(path.rendering_mode() as u8);
        self.tag(u8::from(path.fill().is_some()));
        if let Some(fill) = path.fill() {
            self.floats([fill.opacity().get()]);
            self.tag(fill.rule() as u8);
            self.paint(fill.paint());
        }
        self.tag(u8::from(path.stroke().is_some()));
        if let Some(stroke) = path.stroke() {
            self.floats([
                stroke.opacity().get(),
                stroke.width().get(),
                stroke.miterlimit().get(),
                stroke.dashoffset(),
            ]);
            self.tag(stroke.linecap() as u8);
            self.tag(stroke.linejoin() as u8);
            let dashes = stroke.dasharray().unwrap_or_default();
            self.len(dashes.len());
            for dash in dashes {
                self.floats([*dash]);
            }
            self.paint(stroke.paint());
        }
        let (verbs, points) = (path.data().verbs(), path.data().points());
        self.len(verbs.len());
        self.bytes.extend(verbs.iter().map(|v| *v as u8));
        self.len(points.len());
        for p in points {
            self.floats([p.x, p.y]);
        }
    }

    fn paint(&mut self, paint: &Paint) {
        match paint {
            Paint::Color(c) => {
                self.tag(0);
                self.bytes.extend([c.red, c.green, c.blue]);
            }
            Paint::LinearGradient(g) => {
                self.tag(1);
                self.floats([g.x1(), g.y1(), g.x2(), g.y2()]);
                self.gradient(g);
            }
            Paint::RadialGradient(g) => {
                self.tag(2);
                self.floats([g.cx(), g.cy(), g.r().get(), g.fx(), g.fy(), g.fr().get()]);
                self.gradient(g);
            }
            Paint::ConicGradient(g) => {
                self.tag(3);
                self.floats([g.cx(), g.cy(), g.start_angle(), g.end_angle()]);
                self.gradient(g);
            }
            Paint::Pattern(p) => {
                self.tag(4);
                self.transform(p.transform());
                let r = p.rect();
                self.floats([r.left(), r.top(), r.right(), r.bottom()]);
                self.group(p.root());
            }
        }
    }

    fn gradient(&mut self, g: &usvg::BaseGradient) {
        self.transform(g.transform());
        self.tag(g.spread_method() as u8);
        self.tag(g.color_interpolation() as u8);
        self.len(g.stops().len());
        for stop in g.stops() {
            self.floats([stop.offset().get(), stop.opacity().get()]);
            let c = stop.color();
            self.bytes.extend([c.red, c.green, c.blue]);
        }
    }
}
