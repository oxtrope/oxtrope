//! The leak check: which `MTLTexture`s over a slot's `IOSurface` and which `MTLSharedEvent`s the
//! engine made are still alive. Off by default; a test turns it on, and from then on
//! [`super::slot::new_slot`] and [`super::slot::new_fence`] (the only constructors of the two)
//! record a weak reference to each object they make. An object is alive while anything retains it
//! (the engine, the compositor, ANGLE's `EGLImage`, a Metal listener): a weak reference is
//! cleared only at its deallocation, so the count sees every owner, not only the engine's own.
//! The slot texture stands for its `IOSurface`, which it retains
//! (`newTextureWithDescriptor:iosurface:plane:`), next to the slot's own reference.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use objc2::rc::{Retained, Weak};
use objc2::runtime::ProtocolObject;
use objc2_metal::{MTLSharedEvent, MTLTexture};

static ON: AtomicBool = AtomicBool::new(false);

/// A weak reference held across threads: `objc_loadWeakRetained` and the weak table are
/// thread-safe, and nothing is done with a loaded object but dropping it.
struct Tracked<T: objc2::Message>(Weak<T>);
// SAFETY: see `Tracked`: the weak table of the ObjC runtime is thread-safe.
unsafe impl<T: objc2::Message> Send for Tracked<T> {}

static TEXTURES: Mutex<Vec<Tracked<ProtocolObject<dyn MTLTexture>>>> = Mutex::new(Vec::new());
static EVENTS: Mutex<Vec<Tracked<ProtocolObject<dyn MTLSharedEvent>>>> = Mutex::new(Vec::new());

/// The engine's slot textures (each over its `IOSurface`) and stage fences still alive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LiveGpuObjects {
    pub slot_textures: usize,
    pub shared_events: usize,
}

/// Turns the record on or off; turning it on forgets what was recorded before.
pub fn track_gpu_objects(on: bool) {
    TEXTURES.lock().unwrap_or_else(|e| e.into_inner()).clear();
    EVENTS.lock().unwrap_or_else(|e| e.into_inner()).clear();
    ON.store(on, Ordering::SeqCst);
}

/// The recorded objects not yet deallocated.
pub fn live_gpu_objects() -> LiveGpuObjects {
    LiveGpuObjects {
        slot_textures: live(&TEXTURES),
        shared_events: live(&EVENTS),
    }
}

fn live<T: objc2::Message>(v: &Mutex<Vec<Tracked<T>>>) -> usize {
    let mut v = v.lock().unwrap_or_else(|e| e.into_inner());
    v.retain(|t| t.0.load().is_some());
    v.len()
}

pub(crate) fn note_texture(texture: &Retained<ProtocolObject<dyn MTLTexture>>) {
    if ON.load(Ordering::Relaxed) {
        TEXTURES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(Tracked(Weak::from_retained(texture)));
    }
}

pub(crate) fn note_event(event: &Retained<ProtocolObject<dyn MTLSharedEvent>>) {
    if ON.load(Ordering::Relaxed) {
        EVENTS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(Tracked(Weak::from_retained(event)));
    }
}
