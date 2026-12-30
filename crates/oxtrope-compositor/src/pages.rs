//! Page-aligned pixel memory, neutral code: an `Svg` raster is written by `resvg` straight into whole pages, so the
//! macOS compositor can wrap them as an `MTLBuffer` without a copy (`newBufferWithBytesNoCopy`, which takes only a
//! page-aligned pointer and a length of whole pages) and draw a texture on that buffer.

/// The page size the buffers are sized to: 16 KiB, the VM page of macOS on Apple silicon (where the
/// maps are aligned to it; a multiple of the 4 KiB page of other systems).
pub const PAGE_SIZE: usize = 16384;

/// `len` bytes at the start of whole zeroed pages, an anonymous map (page-aligned, zeroed by the
/// kernel); the bytes past `len` stay zero.
pub struct PageBuffer {
    map: memmap2::MmapMut,
    len: usize,
}

impl std::fmt::Debug for PageBuffer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PageBuffer")
            .field("len", &self.len)
            .field("capacity", &self.capacity())
            .finish()
    }
}

impl PageBuffer {
    /// `len` zero bytes in `ceil(len / PAGE_SIZE)` new pages (one page for `len == 0`, so the
    /// pointer is always a real map). The kernel zeroes them as they are first touched.
    ///
    /// # Panics
    /// When the system refuses the map (out of address space), as an allocation failure does.
    pub fn zeroed(len: usize) -> Self {
        let n = len.div_ceil(PAGE_SIZE).max(1);
        let map = memmap2::MmapMut::map_anon(n * PAGE_SIZE)
            .unwrap_or_else(|e| panic!("raster pages: an anonymous map of {n} pages: {e}"));
        // A map starts on a VM page: 16 KiB on macOS, which `newBufferWithBytesNoCopy` needs.
        #[cfg(target_os = "macos")]
        debug_assert_eq!(map.as_ptr() as usize % PAGE_SIZE, 0);
        Self { map, len }
    }

    /// Makes a used buffer `len` zero bytes, in place when its pages hold them (the bytes past
    /// `len` are zeroed too, so the invariant holds); otherwise in new pages.
    pub fn reset(&mut self, len: usize) {
        if len > self.capacity() {
            *self = Self::zeroed(len);
            return;
        }
        let used = self.len.max(len);
        self.map[..used].fill(0);
        self.len = len;
    }

    /// The bytes in use.
    pub fn bytes(&self) -> &[u8] {
        &self.map[..self.len]
    }

    pub fn bytes_mut(&mut self) -> &mut [u8] {
        let len = self.len;
        &mut self.map[..len]
    }

    /// The whole pages: what an `MTLBuffer` without a copy wraps (page-aligned, whole pages).
    pub fn whole(&self) -> &[u8] {
        &self.map
    }

    /// The bytes the pages hold.
    pub fn capacity(&self) -> usize {
        self.map.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The memory is page-aligned and whole pages, zeroed, at any length.
    #[test]
    fn buffers_are_whole_zeroed_pages() {
        for len in [
            0,
            1,
            4,
            PAGE_SIZE - 1,
            PAGE_SIZE,
            PAGE_SIZE + 1,
            1920 * 1080 * 4,
        ] {
            let b = PageBuffer::zeroed(len);
            let page = if cfg!(target_os = "macos") {
                PAGE_SIZE
            } else {
                4096
            };
            assert_eq!(b.whole().as_ptr() as usize % page, 0, "{len}");
            assert_eq!(b.capacity() % PAGE_SIZE, 0);
            assert!(b.capacity() >= len.max(1) && b.capacity() < len + PAGE_SIZE + 1);
            assert_eq!(b.bytes().len(), len);
            assert!(b.whole().iter().all(|&v| v == 0));
        }
    }

    /// A reset keeps the pages when they hold the new length and zeroes every byte that was used;
    /// a longer length takes new pages.
    #[test]
    fn a_reset_zeroes_in_place_or_grows() {
        let mut b = PageBuffer::zeroed(3 * PAGE_SIZE);
        b.bytes_mut().fill(7);
        let ptr = b.whole().as_ptr();
        b.reset(PAGE_SIZE / 2);
        assert_eq!(b.whole().as_ptr(), ptr, "in place");
        assert_eq!(b.bytes().len(), PAGE_SIZE / 2);
        assert!(b.whole().iter().all(|&v| v == 0), "the old bytes are zero");
        b.reset(5 * PAGE_SIZE);
        assert_eq!(b.capacity(), 5 * PAGE_SIZE);
        assert!(b.whole().iter().all(|&v| v == 0));
    }
}
