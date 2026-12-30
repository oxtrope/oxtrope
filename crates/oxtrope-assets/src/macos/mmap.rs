//! The `mmap`/`munmap` of store files: the only `unsafe` of the store.

use std::fs::File;
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::FileExt;
use std::ptr::NonNull;

/// A private (copy-on-write) mapping of a whole store file, `len > 0`. Dropping it unmaps.
///
/// `MAP_PRIVATE` with `PROT_READ | PROT_WRITE`: writes (e.g. `sortQuads` sorting indices in place)
/// copy only the touched pages and never reach the file; a read-only mapping would `SIGBUS` on
/// them. Safe only over immutable files: the store never truncates or rewrites a file in place.
#[derive(Debug)]
pub struct MmapMapping {
    ptr: NonNull<u8>,
    len: usize,
}

// SAFETY: the mapping is plain memory owned by this value; nothing in it is tied to a thread.
// Moving the owner to another thread (e.g. the `Mutex` shared with the V8 finalizer) moves the
// right to unmap, nothing else. Not `Sync`: `Mutex<MmapMapping>` needs only `Send`.
unsafe impl Send for MmapMapping {}

impl MmapMapping {
    /// Maps the first `len` bytes of `file` (opened for reading). `len` must be > 0: `mmap`
    /// of length 0 fails with `EINVAL` (the store returns an empty buffer for an empty file).
    pub fn map_private(file: &File, len: usize) -> io::Result<Self> {
        if len == 0 {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        // SAFETY: a fresh mapping at an address of the kernel's choice (no `MAP_FIXED`), over a
        // valid open descriptor; it aliases no Rust memory. The result is checked below.
        let ptr = unsafe {
            libc::mmap(
                std::ptr::null_mut(),
                len,
                libc::PROT_READ | libc::PROT_WRITE,
                libc::MAP_PRIVATE,
                file.as_raw_fd(),
                0,
            )
        };
        if ptr == libc::MAP_FAILED {
            return Err(io::Error::last_os_error());
        }
        let ptr = NonNull::new(ptr.cast::<u8>()).ok_or_else(|| io::Error::other("mmap: null"))?;
        Ok(Self { ptr, len })
    }

    /// The base address: the key of the session's mapping table.
    pub fn as_ptr(&self) -> *mut u8 {
        self.ptr.as_ptr()
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The mapped bytes, for tests only: once the mapping is given to JS, a view may write them.
    #[cfg(test)]
    pub(crate) fn bytes(&self) -> &[u8] {
        // SAFETY: `ptr..ptr+len` is mapped readable for as long as `self` lives.
        unsafe { std::slice::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }

    /// The mapped bytes, writable (copy-on-write, `MAP_PRIVATE`); tests only, as `bytes`.
    #[cfg(test)]
    pub(crate) fn bytes_mut(&mut self) -> &mut [u8] {
        // SAFETY: mapped readable and writable for as long as `self` lives; `&mut self` makes the
        // slice the only Rust access.
        unsafe { std::slice::from_raw_parts_mut(self.ptr.as_ptr(), self.len) }
    }

    /// `mincore`'s flags (`MINCORE_*`) of every page of the mapping, without touching one.
    #[cfg(test)]
    pub(crate) fn page_flags(&self) -> Vec<libc::c_char> {
        // SAFETY: `sysconf` reads a constant of the system.
        let page = usize::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).unwrap();
        let mut flags: Vec<libc::c_char> = vec![0; self.len.div_ceil(page)];
        // SAFETY: the range is this mapping; `flags` has one byte per page of it.
        let rc = unsafe {
            libc::mincore(
                self.ptr.as_ptr().cast_const().cast(),
                self.len,
                flags.as_mut_ptr(),
            )
        };
        assert_eq!(rc, 0, "mincore: {}", io::Error::last_os_error());
        flags
    }
}

/// Bytes asked for at a time (`F_RDADVISE` takes a C `int`). Smaller steps read slower; larger ones
/// make a page the render needs meanwhile wait longer behind them.
const READ_AHEAD_STEP: usize = 8 << 20;

/// Starts reading the first `len` bytes of `file` into the page cache on a thread of its own, so
/// that the first pass over a mapping of it does not wait for the disk page fault by page fault.
/// Only a hint: whatever fails, the faults read the rest. It holds its own descriptor and never
/// touches the mapping, which may go at any time.
///
/// Not `MADV_WILLNEED`: on a writable `MAP_PRIVATE` mapping macOS copies every page at once, so the
/// whole file counts toward the footprint, and the caller waits for it.
pub fn read_ahead(file: &File, len: usize) {
    let Ok(file) = file.try_clone() else { return };
    // A failed spawn is a lost hint, like the rest.
    let _ = std::thread::Builder::new()
        .name("oxtrope-read-ahead".into())
        .spawn(move || {
            for start in (0..len).step_by(READ_AHEAD_STEP) {
                let count = READ_AHEAD_STEP.min(len - start);
                let (Ok(ra_offset), Ok(ra_count)) =
                    (libc::off_t::try_from(start), libc::c_int::try_from(count))
                else {
                    return;
                };
                let step = libc::radvisory {
                    ra_offset,
                    ra_count,
                };
                // SAFETY: a valid open descriptor, and `F_RDADVISE` only reads the `radvisory`,
                // which outlives the call.
                let rc =
                    unsafe { libc::fcntl(file.as_raw_fd(), libc::F_RDADVISE, &raw const step) };
                // The step's last byte waits for its reads. Without the wait the whole file is
                // queued at once, and a fault of the render waits behind all of it.
                let last = (start + count - 1) as u64;
                if rc != 0 || file.read_at(&mut [0], last).is_err() {
                    return;
                }
            }
        });
}

impl Drop for MmapMapping {
    fn drop(&mut self) {
        // SAFETY: unmaps exactly the range `map_private` mapped, once (drop runs once). The caller
        // ensures no JS view still points into it (detach before unmap).
        let rc = unsafe { libc::munmap(self.ptr.as_ptr().cast(), self.len) };
        debug_assert_eq!(rc, 0, "munmap: {}", io::Error::last_os_error());
    }
}

/// Drops the first `len` bytes of a synced `file` from the page cache (no root, unlike `purge`).
/// Through a shared mapping: a private one leaves the file's pages in memory.
#[cfg(test)]
pub(crate) fn evict(file: &File, len: usize) {
    // SAFETY: a fresh read-only mapping at an address of the kernel's choice, over a valid open
    // descriptor; only this function uses it, and it is unmapped below. `MS_INVALIDATE` drops
    // cached pages, which come back from the file.
    unsafe {
        let ptr = libc::mmap(
            std::ptr::null_mut(),
            len,
            libc::PROT_READ,
            libc::MAP_SHARED,
            file.as_raw_fd(),
            0,
        );
        assert_ne!(ptr, libc::MAP_FAILED, "mmap");
        let rc = libc::msync(ptr, len, libc::MS_INVALIDATE);
        assert_eq!(rc, 0, "msync: {}", io::Error::last_os_error());
        libc::munmap(ptr, len);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_dir::TestDir;

    #[test]
    fn a_private_mapping_is_copy_on_write() {
        let t = TestDir::new();
        let path = t.path().join("f");
        std::fs::write(&path, b"hello").unwrap();
        let file = File::open(&path).unwrap();
        let mut m = MmapMapping::map_private(&file, 5).unwrap();
        assert_eq!(m.bytes(), b"hello");
        m.bytes_mut()[0] = b'j';
        assert_eq!(m.bytes(), b"jello");
        assert_eq!(
            std::fs::read(&path).unwrap(),
            b"hello",
            "the file is unchanged"
        );
    }

    #[test]
    fn length_zero_is_einval_without_a_mapping() {
        let t = TestDir::new();
        let path = t.path().join("empty");
        std::fs::write(&path, b"").unwrap();
        let file = File::open(&path).unwrap();
        let e = MmapMapping::map_private(&file, 0).unwrap_err();
        assert_eq!(e.raw_os_error(), Some(libc::EINVAL));
    }
}
