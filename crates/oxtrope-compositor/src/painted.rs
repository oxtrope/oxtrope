//! Where an `Svg` raster may be painted, neutral code: the rasterizer makes the marks from the bounds of
//! what it draws, and the tiles of the compositor skip the raster where it has none (`crate::bins`).

/// Which cells of [`Painted::CELL_W`] × [`Painted::CELL_H`] px of a raster may hold a pixel that is
/// not zero: one bit per cell, rows of whole words.
#[derive(Debug, Clone, PartialEq)]
pub struct Painted {
    width: u32,
    height: u32,
    /// Words per row of cells.
    words: usize,
    bits: Vec<u64>,
}

/// The bits `x0..=x1` of a row of words, word by word.
fn span((x0, x1): (u32, u32)) -> impl Iterator<Item = (usize, u64)> {
    let (w0, w1) = (x0 / 64, x1 / 64);
    (w0..=w1).map(move |w| {
        let from = if w == w0 {
            u64::MAX << (x0 % 64)
        } else {
            u64::MAX
        };
        let to = if w == w1 {
            u64::MAX >> (63 - x1 % 64)
        } else {
            u64::MAX
        };
        (w as usize, from & to)
    })
}

impl Painted {
    pub const CELL_W: u32 = 8;
    pub const CELL_H: u32 = 4;

    /// The marks of a `width × height` px texture painted at most in `areas`, each
    /// `[left, top, right, bottom)` inside it; an empty one marks nothing.
    pub fn new(width: u32, height: u32, areas: impl IntoIterator<Item = [u16; 4]>) -> Self {
        let words = width.div_ceil(Self::CELL_W).div_ceil(64) as usize;
        let mut bits = vec![0; words * height.div_ceil(Self::CELL_H) as usize];
        for [left, top, right, bottom] in areas.into_iter().map(|a| a.map(u32::from)) {
            if left >= right || top >= bottom {
                continue;
            }
            let columns = (left / Self::CELL_W, (right - 1) / Self::CELL_W);
            for y in top / Self::CELL_H..=(bottom - 1) / Self::CELL_H {
                for (w, mask) in span(columns) {
                    bits[y as usize * words + w] |= mask;
                }
            }
        }
        Self {
            width,
            height,
            words,
            bits,
        }
    }

    /// The size of the texture, px.
    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// The cells of `cell` px that the px `lo..=hi` of an axis of `size` px lie in; `None`: none.
    pub fn cells(lo: f64, hi: f64, size: u32, cell: u32) -> Option<(u32, u32)> {
        let lo = lo.floor().max(0.0);
        let hi = hi.floor().min(f64::from(size) - 1.0);
        (lo <= hi).then(|| (lo as u32 / cell, hi as u32 / cell))
    }

    /// The cell rows `y0..=y1` or-ed into one.
    pub fn row(&self, (y0, y1): (u32, u32), out: &mut Vec<u64>) {
        out.clear();
        out.resize(self.words, 0);
        for y in y0 as usize..=y1 as usize {
            for (o, w) in out.iter_mut().zip(&self.bits[y * self.words..]) {
                *o |= w;
            }
        }
    }

    /// Whether one of the cells `x0..=x1` of a [`Self::row`] is marked.
    pub fn any(row: &[u64], columns: (u32, u32)) -> bool {
        span(columns).any(|(w, mask)| row[w] & mask != 0)
    }
}

#[cfg(test)]
impl Painted {
    /// The marks of the px of `rgba` that are not zero, one area each: what the rasterizer's have to
    /// hold.
    pub(crate) fn scan(rgba: &[u8], width: u32, height: u32) -> Self {
        let painted = rgba.as_chunks::<4>().0.iter().enumerate();
        let painted = painted.filter(|(_, px)| **px != [0; 4]).map(|(i, _)| {
            let (x, y) = ((i as u32 % width) as u16, (i as u32 / width) as u16);
            [x, y, x + 1, y + 1]
        });
        Self::new(width, height, painted)
    }

    /// The marked cells.
    pub(crate) fn count(&self) -> u32 {
        self.bits.iter().map(|w| w.count_ones()).sum()
    }

    /// The cells marked in `other` and not here.
    pub(crate) fn missing(&self, other: &Self) -> u32 {
        assert_eq!(self.size(), other.size());
        let bits = self.bits.iter().zip(&other.bits);
        bits.map(|(a, b)| (b & !a).count_ones()).sum()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cells an area touches are marked and no others, over words and in the last, narrower and
    /// lower cells; an empty area marks none.
    #[test]
    fn the_cells_of_the_areas_are_marked() {
        let (w, h) = (1034u32, 21u32); // three words of cells, the last cell of 2 px
        let areas = [
            [0u16, 0, 1, 1],
            [7, 3, 9, 5],
            [500, 9, 530, 10],
            [1033, 20, 1034, 21],
            [0; 4],
            [40, 8, 40, 12],
        ];
        let p = Painted::new(w, h, areas);
        assert_eq!(p.size(), (w, h));
        let mut row = Vec::new();
        for cy in 0..h.div_ceil(Painted::CELL_H) {
            p.row((cy, cy), &mut row);
            for cx in 0..w.div_ceil(Painted::CELL_W) {
                let (x, y) = (cx * Painted::CELL_W, cy * Painted::CELL_H);
                let want = areas.iter().map(|a| a.map(u32::from)).any(|[l, t, r, b]| {
                    l < r && l < x + Painted::CELL_W && x < r && t < y + Painted::CELL_H && y < b
                });
                assert_eq!(Painted::any(&row, (cx, cx)), want, "cell ({cx}, {cy})");
            }
        }
        // A range over words, and one between two marks.
        p.row((0, 5), &mut row);
        assert!(Painted::any(&row, (3, 64)));
        assert!(!Painted::any(&row, (67, 128)));
        assert_eq!(Painted::cells(-3.0, -0.5, w, 8), None);
        assert_eq!(Painted::cells(-3.0, 8.2, w, 8), Some((0, 1)));
        assert_eq!(Painted::cells(1033.9, 2000.0, w, 8), Some((129, 129)));
        assert_eq!(Painted::cells(1034.0, 2000.0, w, 8), None);
    }
}
