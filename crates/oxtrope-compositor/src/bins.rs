//! The layers each part of the output can show, neutral code. The kernel runs one threadgroup per
//! tile of pixels and composites only the layers whose bounds touch its tile; to find them, a tile
//! tests the layers of its bin, a square of [`BIN_TILES`] × [`BIN_TILES`] tiles, which this module
//! lists on the CPU. A bin's list holds every layer that can touch one of its tiles (a superset:
//! the tile's own test refines it), in layer order, so a tile still composites in Z order and skips
//! only layers that give it exactly 0. An entry also says in which of its bin's tiles the layer may
//! be painted: an `Svg` raster can span the frame and paint little of it.

use oxtrope_core::{CompositeLayer, PanelTransform};

use crate::painted::Painted;

/// The side of a bin in tiles.
pub const BIN_TILES: u32 = 8;

/// The tiles of one kernel over a frame: tile `(tx, ty)` composites the pixel columns
/// `tx·own_w − halo ..= tx·own_w + own_w − 1` and rows `ty·tile_h ..= ty·tile_h + tile_h − 1`
/// (each clamped to the frame).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileGrid {
    pub width: u32,
    pub height: u32,
    pub own_w: u32,
    pub tile_h: u32,
    /// Columns left of its own a tile composites (the NV12 write's chroma filter: 1).
    pub halo: u32,
}

impl TileGrid {
    pub fn tiles(&self) -> (u32, u32) {
        (
            self.width.div_ceil(self.own_w),
            self.height.div_ceil(self.tile_h),
        )
    }

    pub fn bins(&self) -> (u32, u32) {
        let (tx, ty) = self.tiles();
        (tx.div_ceil(BIN_TILES), ty.div_ceil(BIN_TILES))
    }
}

/// One layer of a bin's list as the kernel reads it (`BinEntry` in `composite.metal`): its index
/// and what a tile tests it by, its `dst_rect`, shot and tiles, so the test waits on no other load;
/// 32 bytes, so the kernel's loads are aligned.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BinEntry {
    pub rect: [f32; 4],
    pub shot: u32,
    pub layer: u32,
    /// Bit `8·y + x`, the low word first: the layer may be painted in tile `(x, y)` of the bin.
    pub tiles: [u32; 2],
}

const _: () = assert!(size_of::<BinEntry>() == 32);
const _: () = assert!(BIN_TILES * BIN_TILES == 64);

/// A mask of a bin's tiles as [`BinEntry::tiles`].
fn words(tiles: u64) -> [u32; 2] {
    [tiles as u32, (tiles >> 32) as u32]
}

/// The layers of each bin: bin `b` (row-major) holds `entries[starts[b] .. starts[b + 1]]`, layer
/// indices ascending. Kept across frames: [`Bins::fill`] reuses its vectors.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Bins {
    pub starts: Vec<u32>,
    pub entries: Vec<BinEntry>,
    /// Each layer's bin rectangle (scratch of `fill`).
    ranges: Vec<Option<[u32; 4]>>,
    /// The marks of one layer as `fill` reads them.
    scratch: Scratch,
}

#[derive(Debug, Clone, Default, PartialEq)]
struct Scratch {
    /// The cells of each tile column of the layer's bins.
    columns: Vec<Option<(u32, u32)>>,
    /// One row of the marks.
    row: Vec<u64>,
    /// The layer's masks in one row of bins.
    tiles: Vec<u64>,
}

/// The marks of a layer's texture and the map of each axis from the window's output px to its
/// texels, `texel = a·px + b`.
struct Marks<'p> {
    painted: &'p Painted,
    x: (f64, f64),
    y: (f64, f64),
}

impl<'p> Marks<'p> {
    /// `None`: every tile of the layer composites it. Its texture has no marks, or it is turned,
    /// repeated or in perspective, so a tile's texels are not one upright rectangle.
    fn of(
        l: &CompositeLayer,
        painted: &[Option<&'p Painted>],
        shots: &[PanelTransform],
        frame: [f64; 2],
        origin: [f64; 2],
    ) -> Option<Self> {
        let upright = l.kind == CompositeLayer::RGBA
            && l.box_transform == CompositeLayer::IDENTITY
            && l.transform == CompositeLayer::IDENTITY
            && l.box_w == CompositeLayer::W_AFFINE
            && l.flags & CompositeLayer::FLAG_UV_REPEAT == 0;
        if !upright {
            return None;
        }
        let painted = (*painted.get(l.tex_idx_0 as usize)?)?;
        let s = shots.get(l.shot_idx as usize)?;
        let (tw, th) = painted.size();
        let axis = |k: usize, shift: f64, size: u32| {
            let [d0, d1] = [l.dst_rect[k], l.dst_rect[k + 2]].map(f64::from);
            let [u0, u1] = [l.src_uv[k], l.src_uv[k + 2]].map(f64::from);
            // Output px → shot space → `dst_rect` → `src_uv` → texels.
            let texels = (u1 - u0) / (d1 - d0) * f64::from(size);
            let a = texels / (frame[k] * s.scale);
            let shot0 = (origin[k] / frame[k] - 0.5 - shift) / s.scale + 0.5;
            let b = (shot0 - d0) * texels + u0 * f64::from(size);
            (a.is_finite() && b.is_finite()).then_some((a, b))
        };
        Some(Self {
            painted,
            x: axis(0, s.x, tw)?,
            y: axis(1, s.y, th)?,
        })
    }

    /// The cells the output px `first..=last` of an axis sample: the texels at their centres and 1
    /// around them, half for the bilinear filter, half against the kernel's `f32` rounding.
    fn cells(
        (a, b): (f64, f64),
        first: f64,
        last: f64,
        size: u32,
        cell: u32,
    ) -> Option<(u32, u32)> {
        let (t0, t1) = (a * (first + 0.5) + b, a * (last + 0.5) + b);
        Painted::cells(t0.min(t1) - 1.0, t0.max(t1) + 1.0, size, cell)
    }

    /// The cells of the tile columns of the bins `bx0..=bx1`, the same in every row.
    fn columns(&self, grid: TileGrid, (bx0, bx1): (u32, u32), out: &mut Scratch) {
        let tiles = bx0 * BIN_TILES..((bx1 + 1) * BIN_TILES).min(grid.tiles().0);
        out.columns.clear();
        out.columns.extend(tiles.map(|tx| {
            let first = f64::from(tx * grid.own_w) - f64::from(grid.halo);
            let last = f64::from(((tx + 1) * grid.own_w).min(grid.width) - 1);
            Self::cells(self.x, first, last, self.painted.size().0, Painted::CELL_W)
        }));
    }

    /// The masks in bin row `by` of the bins `columns` was called for.
    fn tiles(&self, grid: TileGrid, by: u32, out: &mut Scratch) {
        let per_bin = BIN_TILES as usize;
        out.tiles.clear();
        out.tiles.resize(out.columns.len().div_ceil(per_bin), 0);
        for ty in by * BIN_TILES..((by + 1) * BIN_TILES).min(grid.tiles().1) {
            let first = f64::from(ty * grid.tile_h);
            let last = f64::from(((ty + 1) * grid.tile_h).min(grid.height) - 1);
            let height = self.painted.size().1;
            let Some(rows) = Self::cells(self.y, first, last, height, Painted::CELL_H) else {
                continue;
            };
            self.painted.row(rows, &mut out.row);
            for (mask, columns) in out.tiles.iter_mut().zip(out.columns.chunks(per_bin)) {
                for (x, cells) in columns.iter().enumerate() {
                    let painted = cells.is_some_and(|c| Painted::any(&out.row, c));
                    *mask |= u64::from(painted) << ((ty % BIN_TILES) as usize * per_bin + x);
                }
            }
        }
    }
}

/// The output px a layer can give a non-zero color in, `[x0, y0, x1, y1]`: its `dst_rect` through
/// its shot's transform (`uv = (uv_s − 0.5)·scale + 0.5 + (x, y)`), grown by 3 px (the kernel's own
/// test grows it by 2, a turned box's AA fringe reaches 0.5 past it). `None`: a shot the kernel
/// skips (`scale ≤ 1e-6` or `opacity ≤ 0`), which draws nothing.
fn output_px(l: &CompositeLayer, shots: &[PanelTransform], w: f64, h: f64) -> Option<[f64; 4]> {
    let s = shots.get(l.shot_idx as usize)?;
    if s.scale as f32 <= 1e-6 || s.opacity as f32 <= 0.0 {
        return None;
    }
    let [x0, y0, x1, y1] = l.dst_rect.map(f64::from);
    let map = |v: f64, shift: f64, size: f64| ((v - 0.5) * s.scale + 0.5 + shift) * size;
    const MARGIN: f64 = 3.0;
    Some([
        map(x0, s.x, w) - MARGIN,
        map(y0, s.y, h) - MARGIN,
        map(x1, s.x, w) + MARGIN,
        map(y1, s.y, h) + MARGIN,
    ])
}

/// The tile range `[t0, t1]` along one axis whose pixels can meet `[lo, hi]` (px), one tile wider
/// on each side than needed, clamped to `0..n`; `None` when it is empty.
fn tile_range(lo: f64, hi: f64, own: u32, halo: u32, n: u32) -> Option<(u32, u32)> {
    // NaN-free here (validate: finite numbers); the casts saturate.
    let own = f64::from(own);
    let t0 = ((lo / own).floor() - 1.0).max(0.0);
    let t1 = (((hi + f64::from(halo)) / own).floor() + 1.0).min(f64::from(n) - 1.0);
    (t0 <= t1).then_some((t0 as u32, t1 as u32))
}

/// Lists the layers of each bin of `grid`.
#[cfg(test)]
pub fn bin_layers(layers: &[CompositeLayer], shots: &[PanelTransform], grid: TileGrid) -> Bins {
    let mut bins = Bins::default();
    bins.fill(layers, shots, grid);
    bins
}

impl Bins {
    /// Lists the layers of each bin of `grid`, in place.
    #[cfg(test)]
    pub fn fill(&mut self, layers: &[CompositeLayer], shots: &[PanelTransform], grid: TileGrid) {
        self.fill_window(layers, shots, &[], grid, [grid.width, grid.height], [0, 0]);
    }

    /// [`Self::fill`] for a grid over a window of a `frame` px frame whose first pixel is `origin`
    /// in it (a texture of a group effect; it may reach past the frame). `painted[t]`: the marks of
    /// texture `t`; an index past them has none.
    pub fn fill_window(
        &mut self,
        layers: &[CompositeLayer],
        shots: &[PanelTransform],
        painted: &[Option<&Painted>],
        grid: TileGrid,
        frame: [u32; 2],
        origin: [i32; 2],
    ) {
        let (ntx, nty) = grid.tiles();
        let (nbx, nby) = grid.bins();
        let (w, h) = (f64::from(frame[0]), f64::from(frame[1]));
        let (ox, oy) = (f64::from(origin[0]), f64::from(origin[1]));
        // Each layer's bin rectangle, then counts, offsets and the lists in layer order.
        self.ranges.clear();
        self.ranges.extend(layers.iter().map(|l| {
            let [x0, y0, x1, y1] = output_px(l, shots, w, h)?;
            let [x0, y0, x1, y1] = [x0 - ox, y0 - oy, x1 - ox, y1 - oy];
            let (tx0, tx1) = tile_range(x0, x1, grid.own_w, grid.halo, ntx)?;
            let (ty0, ty1) = tile_range(y0, y1, grid.tile_h, 0, nty)?;
            Some([
                tx0 / BIN_TILES,
                ty0 / BIN_TILES,
                tx1 / BIN_TILES,
                ty1 / BIN_TILES,
            ])
        }));
        let n_bins = (nbx * nby) as usize;
        let starts = &mut self.starts;
        starts.clear();
        starts.resize(n_bins + 1, 0);
        for [bx0, by0, bx1, by1] in self.ranges.iter().flatten() {
            for by in *by0..=*by1 {
                for bx in *bx0..=*bx1 {
                    starts[(by * nbx + bx) as usize + 1] += 1;
                }
            }
        }
        for b in 0..n_bins {
            starts[b + 1] += starts[b];
        }
        // Each bin's next free place, counted up from its start (kept in `starts[b]`, which ends
        // at bin `b + 1`'s start, then shifted back).
        self.entries.clear();
        self.entries.resize(
            starts[n_bins] as usize,
            BinEntry {
                rect: [0.0; 4],
                shot: 0,
                layer: 0,
                tiles: [0; 2],
            },
        );
        for (i, (r, l)) in self.ranges.iter().zip(layers).enumerate() {
            let Some([bx0, by0, bx1, by1]) = *r else {
                continue;
            };
            let marks = Marks::of(l, painted, shots, [w, h], [ox, oy]);
            if let Some(m) = &marks {
                m.columns(grid, (bx0, bx1), &mut self.scratch);
            }
            let mut entry = BinEntry {
                rect: l.dst_rect,
                shot: l.shot_idx,
                layer: i as u32,
                tiles: words(u64::MAX),
            };
            for by in by0..=by1 {
                if let Some(m) = &marks {
                    m.tiles(grid, by, &mut self.scratch);
                }
                for bx in bx0..=bx1 {
                    if marks.is_some() {
                        entry.tiles = words(self.scratch.tiles[(bx - bx0) as usize]);
                    }
                    let b = (by * nbx + bx) as usize;
                    self.entries[starts[b] as usize] = entry;
                    starts[b] += 1;
                }
            }
        }
        starts.copy_within(0..n_bins, 1);
        starts[0] = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layer(shot: u32, px: [f32; 4], w: f32, h: f32) -> CompositeLayer {
        CompositeLayer {
            kind: CompositeLayer::SOLID_RECT,
            shot_idx: shot,
            group: 0,
            tex_idx_0: 0,
            tex_idx_1: 0,
            dst_rect: [px[0] / w, px[1] / h, px[2] / w, px[3] / h],
            src_uv: [0.0, 0.0, 1.0, 1.0],
            color: [1.0; 4],
            box_transform: CompositeLayer::IDENTITY,
            transform: CompositeLayer::IDENTITY,
            mask_tex_idx: CompositeLayer::NO_MASK,
            blend: CompositeLayer::BLEND_NORMAL,
            clip_first: 0,
            clip_count: 0,
            flags: 0,
            box_w: CompositeLayer::W_AFFINE,
        }
    }

    impl Bins {
        /// The layer indices of bin `b`.
        fn list(&self, b: usize) -> Vec<u32> {
            self.entries[self.starts[b] as usize..self.starts[b + 1] as usize]
                .iter()
                .map(|e| e.layer)
                .collect()
        }
    }

    const BGRA: TileGrid = TileGrid {
        width: 1920,
        height: 1080,
        own_w: 16,
        tile_h: 16,
        halo: 0,
    };

    /// The pixel range of tile `(tx, ty)` as the kernel composites it.
    fn tile_px(g: TileGrid, tx: u32, ty: u32) -> [f64; 4] {
        let x0 = (i64::from(tx * g.own_w) - i64::from(g.halo)).max(0) as f64;
        let x1 = f64::from((tx * g.own_w + g.own_w - 1).min(g.width - 1));
        let y0 = f64::from(ty * g.tile_h);
        let y1 = f64::from((ty * g.tile_h + g.tile_h - 1).min(g.height - 1));
        [x0, y0, x1, y1]
    }

    /// Every layer whose output px meet a tile's pixel centres is in the tile's bin, in layer
    /// order, for both kernels' tiles and moved, scaled shots; a skipped shot's layers in none.
    #[test]
    fn a_bin_lists_every_layer_its_tiles_can_show_in_order() {
        let nv12 = TileGrid {
            own_w: 30,
            tile_h: 8,
            halo: 1,
            ..BGRA
        };
        let shots = [
            PanelTransform::IDENTITY,
            PanelTransform {
                x: 0.13,
                y: -0.07,
                scale: 0.7,
                opacity: 0.8,
                isolated: true,
                blend: oxtrope_core::Blend::Normal,
            },
            PanelTransform {
                x: 0.0,
                y: 0.0,
                scale: 1e-7,
                opacity: 1.0,
                isolated: true,
                blend: oxtrope_core::Blend::Normal,
            },
        ];
        let (w, h) = (1920.0f32, 1080.0f32);
        let mut layers = vec![layer(0, [0.0, 0.0, w, h], w, h)];
        let mut seed = 7u64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 11) as f32 / (1u64 << 53) as f32
        };
        for i in 0..2000 {
            let (x, y, s) = (
                next() * 2100.0 - 90.0,
                next() * 1260.0 - 90.0,
                1.0 + next() * 80.0,
            );
            layers.push(layer(i % 2, [x, y, x + s, y + s * 0.7], w, h));
        }
        layers.push(layer(2, [0.0, 0.0, w, h], w, h));
        for g in [BGRA, nv12] {
            let bins = bin_layers(&layers, &shots, g);
            let (ntx, nty) = g.tiles();
            let (nbx, _) = g.bins();
            for b in 0..bins.starts.len() - 1 {
                let list = bins.list(b);
                assert!(
                    list.windows(2).all(|p| p[0] < p[1]),
                    "bin {b} in layer order"
                );
                assert!(
                    !list.contains(&(layers.len() as u32 - 1)),
                    "a skipped shot's layer"
                );
            }
            for ty in 0..nty {
                for tx in 0..ntx {
                    let b = ((ty / BIN_TILES) * nbx + tx / BIN_TILES) as usize;
                    let list = bins.list(b);
                    let [px0, py0, px1, py1] = tile_px(g, tx, ty);
                    for (i, l) in layers.iter().enumerate().take(layers.len() - 1) {
                        let s = shots[l.shot_idx as usize];
                        // Exact: the layer's output px against the tile's pixel centres.
                        let map = |v: f32, shift: f64, size: f64| {
                            ((f64::from(v) - 0.5) * s.scale + 0.5 + shift) * size
                        };
                        let [x0, y0, x1, y1] = l.dst_rect;
                        let touches = map(x1, s.x, 1920.0) >= px0 + 0.5
                            && map(x0, s.x, 1920.0) <= px1 + 0.5
                            && map(y1, s.y, 1080.0) >= py0 + 0.5
                            && map(y0, s.y, 1080.0) <= py1 + 0.5;
                        if touches {
                            assert!(
                                list.contains(&(i as u32)),
                                "{g:?}: layer {i} missing from tile ({tx}, {ty})"
                            );
                        }
                    }
                }
            }
        }
    }

    /// A tile's bit is set wherever one of its pixels samples a painted texel, for moved and scaled
    /// shots, scaled, mirrored and cropped sources, both kernels' tiles and a window of the frame;
    /// a tile well away from every painted texel has none. A turned layer, a projective one, one with a
    /// source transform and a repeated one keep every tile.
    #[test]
    fn a_layers_tiles_are_those_it_is_painted_in() {
        let (tw, th) = (640u32, 360u32);
        let spots = [(0u32, 0u32), (639, 359), (201, 97), (333, 340), (410, 12)];
        let areas = spots.map(|(x, y)| [x, y, x + 1, y + 1].map(|v| v as u16));
        let marks = Painted::new(tw, th, areas);
        let painted = [None, Some(&marks)];
        let (w, h) = (1920u32, 1080u32);
        let moved = PanelTransform {
            x: 0.13,
            y: -0.07,
            scale: 0.7,
            ..PanelTransform::IDENTITY
        };
        let nv12 = TileGrid {
            own_w: 30,
            tile_h: 8,
            halo: 1,
            ..BGRA
        };
        let window = TileGrid {
            width: 700,
            height: 500,
            ..BGRA
        };
        let uvs = [
            [0.0, 0.0, 1.0, 1.0],
            [1.0, 0.0, 0.0, 1.0],
            [0.1, 0.2, 0.9, 0.7],
        ];
        let dsts = [
            [100.0f32, 50.0, 740.0, 410.0],
            [10.3, 20.7, 1900.1, 1000.2],
            [600.5, 300.0, 800.25, 420.0],
        ];
        let (mut kept, mut all) = (0, 0);
        for (grid, origin) in [(BGRA, [0, 0]), (nv12, [0, 0]), (window, [-40, 130])] {
            for shot in [PanelTransform::IDENTITY, moved] {
                for (uv, dst) in uvs.iter().flat_map(|u| dsts.iter().map(move |d| (*u, *d))) {
                    let upright = CompositeLayer {
                        kind: CompositeLayer::RGBA,
                        tex_idx_0: 1,
                        src_uv: uv,
                        ..layer(0, dst, w as f32, h as f32)
                    };
                    let others = [
                        CompositeLayer {
                            box_transform: [0.0, 1.0, -1.0, 0.0, 1.0, 0.0],
                            ..upright
                        },
                        CompositeLayer {
                            box_w: [0.1, 0.0, 1.0],
                            ..upright
                        },
                        CompositeLayer {
                            transform: [0.5, 0.0, 0.0, 1.0, 0.25, 0.0],
                            ..upright
                        },
                        CompositeLayer {
                            flags: CompositeLayer::FLAG_UV_REPEAT,
                            ..upright
                        },
                    ];
                    let mut bins = Bins::default();
                    let layers: Vec<_> = std::iter::once(upright).chain(others).collect();
                    bins.fill_window(&layers, &[shot], &painted, grid, [w, h], origin);
                    let (ntx, nty) = grid.tiles();
                    let (nbx, _) = grid.bins();
                    for (ty, tx) in (0..nty).flat_map(|ty| (0..ntx).map(move |tx| (ty, tx))) {
                        let b = ((ty / BIN_TILES) * nbx + tx / BIN_TILES) as usize;
                        let bit = (ty % BIN_TILES) * BIN_TILES + tx % BIN_TILES;
                        let [px0, py0, px1, py1] = tile_px(grid, tx, ty);
                        // The texel position of an output px centre, and the tile's distance to a spot.
                        let texel = |v: f64, k: usize, shift: f64, frame: u32, size: u32| {
                            let p = (v + 0.5 + f64::from(origin[k])) / f64::from(frame);
                            let p = (p - 0.5 - shift) / shot.scale + 0.5;
                            let [d0, d1] = [upright.dst_rect[k], upright.dst_rect[k + 2]];
                            let rel = (p - f64::from(d0)) / f64::from(d1 - d0);
                            let [u0, u1] = [uv[k], uv[k + 2]].map(f64::from);
                            (u0 + (u1 - u0) * rel) * f64::from(size)
                        };
                        let away = |a: f64, b: f64, at: u32| {
                            let at = f64::from(at) + 0.5;
                            (a.min(b) - at).max(at - a.max(b)).max(0.0)
                        };
                        let xs = [px0, px1].map(|v| texel(v, 0, shot.x, w, tw));
                        let ys = [py0, py1].map(|v| texel(v, 1, shot.y, h, th));
                        let near = |dx: f64, dy: f64| {
                            spots.iter().any(|&(x, y)| {
                                away(xs[0], xs[1], x) < dx && away(ys[0], ys[1], y) < dy
                            })
                        };
                        let range = bins.starts[b] as usize..bins.starts[b + 1] as usize;
                        for e in &bins.entries[range] {
                            let set = (e.tiles[bit as usize / 32] >> (bit % 32)) & 1 == 1;
                            if e.layer > 0 {
                                assert!(set, "layer {} keeps tile ({tx}, {ty})", e.layer);
                                continue;
                            }
                            all += 1;
                            kept += u32::from(set);
                            // The bilinear filter reaches a texel less than 1 from the position.
                            assert!(
                                set || !near(1.0, 1.0),
                                "{grid:?} {uv:?} {dst:?}: ({tx}, {ty}) lost"
                            );
                            // The marks are cells: at most 1.5 texels and a cell more than needed.
                            let (cw, ch) = (Painted::CELL_W, Painted::CELL_H);
                            assert!(
                                !set || near(f64::from(cw) + 1.5, f64::from(ch) + 1.5),
                                "({tx}, {ty}) kept"
                            );
                        }
                    }
                }
            }
        }
        assert!(0 < kept && kept * 4 < all, "{kept} of {all} tiles kept");
    }

    /// A full-frame layer is in every bin; a frame of small layers lists each in few bins.
    #[test]
    fn bins_are_few_per_small_layer() {
        let (w, h) = (1920.0f32, 1080.0f32);
        let layers = [
            layer(0, [0.0, 0.0, w, h], w, h),
            layer(0, [500.0, 500.0, 520.0, 510.0], w, h),
        ];
        let bins = bin_layers(&layers, &[PanelTransform::IDENTITY], BGRA);
        let (nbx, nby) = BGRA.bins();
        assert_eq!((nbx, nby), (15, 9));
        let count = |i: u32| bins.entries.iter().filter(|e| e.layer == i).count();
        assert_eq!(count(0), 135);
        assert!(count(1) <= 4, "{}", count(1));
    }
}
