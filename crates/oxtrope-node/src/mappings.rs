//! The session's table of `mmap` buffers given to JS (`store_get`, `store_release`). Keyed by the
//! mapping's base address; each entry holds a weak `napi_ref` (refcount 0) to the external
//! `ArrayBuffer` and the `Arc<Mutex<Option<MmapMapping>>>` it shares with the buffer's V8
//! finalizer. Whoever takes the `Option` first unmaps; the other sees `None`.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::{ArrayBuffer, JsValue};
use napi::{Env, sys};
use oxtrope_assets::MmapMapping;
use oxtrope_core::{PipelineError, StickyError, catch_panic};

type Shared = Arc<Mutex<Option<MmapMapping>>>;

struct Entry {
    mapping: Shared,
    /// Weak: the table never keeps a buffer alive.
    buffer: sys::napi_ref,
}

#[derive(Default, Clone)]
pub(crate) struct Mappings(Rc<RefCell<HashMap<usize, Entry>>>);

/// Unmaps under the lock (`Option::take`, then drop while still holding it). Poison-tolerant:
/// a panic elsewhere must not leak the mapping.
fn unmap(mapping: &Shared) {
    let mut guard = mapping.lock().unwrap_or_else(|e| e.into_inner());
    drop(guard.take());
}

fn napi_error(what: &str, status: sys::napi_status) -> PipelineError {
    PipelineError::internal(format!("{what}: napi status {status}"))
}

fn delete_ref(env: &Env, r: sys::napi_ref) {
    // SAFETY: `r` was created by `napi_create_reference` in this env and is deleted exactly once
    // (the entry owning it was removed from the table first).
    let _ = unsafe { sys::napi_delete_reference(env.raw(), r) };
}

/// What the V8 finalizer of an external buffer owns (`catch_unwind` inside).
struct Finalizer {
    mapping: Shared,
    table: Weak<RefCell<HashMap<usize, Entry>>>,
    addr: usize,
    sticky: Arc<StickyError>,
}

impl Finalizer {
    fn run(self, env: Env) {
        let sticky = Arc::clone(&self.sticky);
        let result = catch_panic(move || {
            unmap(&self.mapping);
            // The buffer is gone: its entry (if still this mapping's) leaves the table. Skipped
            // if the table is borrowed right now; `detach_all` then finds a dead weak ref.
            if let Some(table) = self.table.upgrade()
                && let Ok(mut table) = table.try_borrow_mut()
                && table
                    .get(&self.addr)
                    .is_some_and(|e| Arc::ptr_eq(&e.mapping, &self.mapping))
                && let Some(entry) = table.remove(&self.addr)
            {
                delete_ref(&env, entry.buffer);
            }
        });
        if let Err(panic) = result {
            oxtrope_core::log::info(&format!("oxtrope: ArrayBuffer finalizer: {panic}"));
            sticky.record(panic);
        }
    }
}

impl Mappings {
    /// One external `ArrayBuffer` over `mapping`. If the runtime refuses external buffers, napi-rs
    /// copies into a V8 buffer and the finalizer unmaps at once: not tracked.
    pub(crate) fn give<'env>(
        &self,
        env: &'env Env,
        mapping: MmapMapping,
        sticky: &Arc<StickyError>,
    ) -> Result<ArrayBuffer<'env>, PipelineError> {
        let (ptr, len) = (mapping.as_ptr(), mapping.len());
        let addr = ptr as usize;
        let shared: Shared = Arc::new(Mutex::new(Some(mapping)));
        let hint = Finalizer {
            mapping: Arc::clone(&shared),
            table: Rc::downgrade(&self.0),
            addr,
            sticky: Arc::clone(sticky),
        };
        // SAFETY: `ptr..ptr+len` stays mapped until the finalizer (or `release`/`detach_all`, which
        // detach the buffer first) takes the mapping out of `shared`; the finalizer is the only
        // other owner of the data. A clean mapping is not reported to
        // `napi_adjust_external_memory`: the size of a large file would force a full GC.
        let buffer = unsafe {
            ArrayBuffer::from_external(env, ptr, len, hint, |env, hint: Finalizer| hint.run(env))
        }
        .map_err(|e| PipelineError::internal(format!("external ArrayBuffer: {}", e.reason)))?;
        if buffer.as_ptr() != ptr.cast_const() {
            return Ok(buffer); // the copy fallback: not tracked, `release` of it is a no-op
        }
        let mut r = std::ptr::null_mut();
        // SAFETY: a valid `napi_value` of this env; refcount 0 makes the reference weak.
        let status = unsafe { sys::napi_create_reference(env.raw(), buffer.raw(), 0, &mut r) };
        if status != sys::Status::napi_ok {
            return Err(napi_error("napi_create_reference", status));
        }
        let old = self.0.borrow_mut().insert(
            addr,
            Entry {
                mapping: shared,
                buffer: r,
            },
        );
        // A stale entry at a reused address: its buffer is gone (an address is mapped once).
        if let Some(old) = old {
            delete_ref(env, old.buffer);
        }
        Ok(buffer)
    }

    /// `store_release(buf)`: the mapping by the buffer's address, detach (views get `byteLength =
    /// 0`), drop the reference, unmap only after the detach succeeded.
    ///
    /// A buffer that is not tracked is a no-op: an empty or already released buffer, and the copy
    /// a runtime without external buffers gets (`give`), which owns no mapping. A failed detach is
    /// `Internal`; the mapping is then left to the buffer's V8 finalizer, never unmapped under a
    /// buffer still attached.
    pub(crate) fn release(&self, env: &Env, buffer: ArrayBuffer<'_>) -> Result<(), PipelineError> {
        if buffer.is_empty() {
            return Ok(());
        }
        let addr = buffer.as_ptr() as usize;
        // The borrow ends before `detach`: a finalizer that runs inside it may borrow the table.
        let entry = self.0.borrow_mut().remove(&addr);
        let Some(entry) = entry else {
            return Ok(());
        };
        let detached = buffer.detach();
        delete_ref(env, entry.buffer);
        match detached {
            Ok(()) => {
                unmap(&entry.mapping);
                Ok(())
            }
            Err(e) => Err(PipelineError::internal(format!(
                "store release: detach failed ({}); the buffer's finalizer unmaps",
                e.reason
            ))),
        }
    }

    /// `finish`/`abort`: detach every live buffer, then unmap. A mapping is unmapped only when its
    /// buffer was collected (null weak reference) or detached successfully; otherwise it is left to
    /// the buffer's V8 finalizer.
    pub(crate) fn detach_all(&self, env: &Env) {
        let entries: Vec<Entry> = self.0.borrow_mut().drain().map(|(_, e)| e).collect();
        for entry in entries {
            let mut value = std::ptr::null_mut();
            // SAFETY: `entry.buffer` is a live reference of this env; a collected buffer gives
            // a null value.
            let status =
                unsafe { sys::napi_get_reference_value(env.raw(), entry.buffer, &mut value) };
            let unmappable = status == sys::Status::napi_ok
                && (value.is_null() || {
                    // SAFETY: `value` is the external `ArrayBuffer` this entry was created for.
                    let detached = unsafe { sys::napi_detach_arraybuffer(env.raw(), value) };
                    detached == sys::Status::napi_ok
                });
            delete_ref(env, entry.buffer);
            if unmappable {
                unmap(&entry.mapping);
            } else {
                oxtrope_core::log::info("oxtrope: store buffer not detached; its finalizer unmaps");
            }
        }
    }

    /// The session object was collected (no `finish`/`abort`): only the references go; each mapping
    /// is unmapped by its buffer's V8 finalizer, never under a live buffer.
    pub(crate) fn forget_all(&self, env: &Env) {
        let entries: Vec<Entry> = self.0.borrow_mut().drain().map(|(_, e)| e).collect();
        for entry in entries {
            delete_ref(env, entry.buffer);
        }
    }

    /// Mappings still taken by nobody: for tests of the table.
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.0.borrow().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_taker_unmaps_and_the_other_sees_none() {
        let dir = std::env::temp_dir().join(format!("ox-node-map-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("f");
        std::fs::write(&path, b"abcd").unwrap();
        let file = std::fs::File::open(&path).unwrap();
        let shared: Shared = Arc::new(Mutex::new(Some(
            MmapMapping::map_private(&file, 4).unwrap(),
        )));
        let finalizer_side = Arc::clone(&shared);
        unmap(&shared);
        assert!(finalizer_side.lock().unwrap().is_none());
        unmap(&finalizer_side);
        assert_eq!(Mappings::default().len(), 0);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
