//! Font files mapped into memory instead of read onto the heap: a face touches only the pages its
//! tables use (an `Apple Color Emoji.ttc` is about 192 MB).

use std::path::Path;
use std::sync::Arc;

/// The file mapped read-only, or `None` if it cannot be opened or mapped.
pub(crate) fn map_file(path: &Path) -> Option<Arc<dyn AsRef<[u8]> + Send + Sync>> {
    let file = std::fs::File::open(path).ok()?;
    // SAFETY: the mapping is read-only and private to this process; the files are installed or
    // configured font files that Oxtrope never writes. Another process truncating one while it is
    // mapped is outside the contract (fontdb's `make_shared_face_data` documents the same condition).
    let map = unsafe { memmap2::Mmap::map(&file) }.ok()?;
    Some(Arc::new(map))
}
