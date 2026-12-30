//! Platform selection.

use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::{PipelineError, SessionMode, catch_panic};

pub use crate::macos::memory::MemoryProbe;

/// What `init()` returns for a session: the memory probe and, for a GPU session, the one shared
/// `GpuDevice` that the thread factories (the compositor and its output pool on the `compositor`
/// thread, the sink on `encode`) get.
#[derive(Debug)]
pub struct Platform {
    pub memory: MemoryProbe,
    pub gpu: Option<GpuDevice>,
}

/// The one platform choice of a session. `NoGpu` creates no device; `Still` and `Video` create the
/// device also without 3D (the ANGLE context stays lazy).
pub fn init(mode: SessionMode) -> Result<Platform, PipelineError> {
    match mode {
        SessionMode::NoGpu => Ok(Platform {
            memory: MemoryProbe::new(None),
            gpu: None,
        }),
        SessionMode::Still | SessionMode::Video => {
            let gpu = crate::macos::gpu_device()?;
            Ok(Platform {
                memory: MemoryProbe::new(Some(gpu.clone())),
                gpu: Some(gpu),
            })
        }
    }
}

/// Runs `f` in an autorelease pool: every `#[napi]` method does.
pub fn autoreleasepool<T>(f: impl FnOnce() -> T) -> T {
    crate::macos::autoreleasepool(f)
}

/// The JS/GL thread's autorelease pool of one frame: the `WebGl2Binding` methods open no pool of
/// their own, and ANGLE autoreleases some objects outside its own (a label string per new
/// `MTLBuffer`), so the session holds this pool from its first `gl()` and drains it at each
/// `submit_packet`. `!Send`: pushed, drained and dropped on its thread, and only where no scoped
/// pool of that thread ([`autoreleasepool`]) is open, since popping it pops every pool pushed
/// after it.
pub struct FramePool(crate::macos::HeldPool);

impl FramePool {
    pub fn push() -> Self {
        Self(crate::macos::HeldPool::push())
    }

    /// Releases the frame's autoreleased objects and opens the next frame's pool.
    pub fn drain(&mut self) {
        self.0.drain();
    }
}

/// One unit of work on a thread of the engine (a pipeline loop iteration, a `rayon` job of the
/// `io` or `raster` pool): in an autorelease pool and `catch_panic` on that thread, so a panic
/// becomes `Internal` there, with the backtrace the addon's panic hook stored, and no worker
/// panic escapes uncaught.
pub fn guarded<T>(f: impl FnOnce() -> Result<T, PipelineError>) -> Result<T, PipelineError> {
    catch_panic(|| autoreleasepool(f)).and_then(|r| r)
}

/// `EngineVersion.platform`: target triple, OS version and build, GPU.
pub fn description() -> String {
    let os = crate::macos::os_version();
    let gpu = crate::macos::gpu_name().unwrap_or_else(|| "no GPU".to_owned());
    format!("{}; {os}; {gpu}", env!("OXTROPE_TARGET"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn description_has_target_os_and_gpu() {
        let d = description();
        let parts: Vec<&str> = d.split("; ").collect();
        assert_eq!(parts.len(), 3, "{d}");
        assert_eq!(parts[0], "aarch64-apple-darwin");
        assert!(parts[1].starts_with("macOS "), "{d}");
        assert!(!parts[2].is_empty(), "{d}");
    }

    #[test]
    fn still_and_video_have_the_device_no_gpu_none() {
        assert!(init(SessionMode::Video).unwrap().gpu.is_some());
        assert!(init(SessionMode::NoGpu).unwrap().gpu.is_none());
        assert!(init(SessionMode::Still).unwrap().gpu.is_some());
    }

    // An object autoreleased while the frame pool is the thread's top pool lives until `drain`
    // (or the pool's drop), not longer; a scoped pool inside it drains its own objects first.
    #[test]
    fn the_frame_pool_releases_its_objects_at_drain_and_drop() {
        use objc2::rc::{Retained, Weak};
        use objc2::runtime::NSObject;
        let autoreleased = || {
            let obj = NSObject::new();
            let weak = Weak::from_retained(&obj);
            let _ = Retained::autorelease_ptr(obj);
            weak
        };
        let mut pool = FramePool::push();
        let first = autoreleased();
        let inner = autoreleasepool(autoreleased);
        assert!(
            inner.load().is_none(),
            "the scoped pool released its object"
        );
        assert!(first.load().is_some(), "alive until the frame ends");
        pool.drain();
        assert!(first.load().is_none(), "released at drain");
        let second = autoreleased();
        assert!(second.load().is_some());
        drop(pool);
        assert!(second.load().is_none(), "released when the pool goes");
    }
}
