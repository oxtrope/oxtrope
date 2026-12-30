//! macOS platform probes (Apple types only in `src/macos/`).

pub(crate) mod capture;
pub(crate) mod memory;
pub(crate) mod signals;

use objc2_foundation::NSProcessInfo;
use objc2_metal::{MTLCreateSystemDefaultDevice, MTLDevice};

/// `macOS Version 26.6.2 (Build 25G83)`.
pub(crate) fn os_version() -> String {
    let info = NSProcessInfo::processInfo();
    format!("macOS {}", info.operatingSystemVersionString())
}

/// Name of the default Metal device, `None` without one.
pub(crate) fn gpu_name() -> Option<String> {
    MTLCreateSystemDefaultDevice().map(|device| device.name().to_string())
}

/// `registryID` of the session's device: ANGLE's device must be the same one.
pub(crate) fn registry_id(device: &oxtrope_core::macos::send::GpuDevice) -> u64 {
    device.device().registryID()
}

/// The one shared device of a GPU session (`MTLCreateSystemDefaultDevice()`); a Mac without one is
/// code 3.
pub(crate) fn gpu_device()
-> Result<oxtrope_core::macos::send::GpuDevice, oxtrope_core::PipelineError> {
    MTLCreateSystemDefaultDevice()
        .map(oxtrope_core::macos::send::GpuDevice::new)
        .ok_or_else(|| oxtrope_core::PipelineError::Gpu {
            ctx: oxtrope_core::ErrorContext::default(),
            msg: "no Metal device".to_owned(),
        })
}

/// Runs `f` in an autorelease pool: ObjC objects autoreleased by `f` are released when it returns.
/// After a panic the pool is left to the enclosing one.
pub(crate) fn autoreleasepool<T>(f: impl FnOnce() -> T) -> T {
    objc2::rc::autoreleasepool(|_| f())
}

/// An autorelease pool held across calls on the thread that pushed it:
/// `objc_autoreleasePoolPush` here, `objc_autoreleasePoolPop` in `drain` and `Drop`. The raw
/// token keeps it on its thread (`!Send`). Popping it also pops any pool pushed after it on the
/// thread, so the owner pops only where no scoped pool of the thread is open.
pub(crate) struct HeldPool(*mut std::ffi::c_void);

impl HeldPool {
    pub(crate) fn push() -> Self {
        // SAFETY: no precondition; the token is popped on this thread (`!Send`).
        Self(unsafe { objc2::ffi::objc_autoreleasePoolPush() })
    }

    /// Releases what the pool holds and starts it again.
    pub(crate) fn drain(&mut self) {
        // SAFETY: the token is this thread's, pushed and not yet popped (every pop pushes again,
        // or ends with `self`); the owner calls it outside any scoped pool (type doc).
        unsafe { objc2::ffi::objc_autoreleasePoolPop(self.0) };
        self.0 = Self::push().into_token();
    }

    /// The token, without the pop of `Drop`.
    fn into_token(self) -> *mut std::ffi::c_void {
        let token = self.0;
        std::mem::forget(self);
        token
    }
}

impl Drop for HeldPool {
    fn drop(&mut self) {
        // SAFETY: as in `drain`.
        unsafe { objc2::ffi::objc_autoreleasePoolPop(self.0) };
    }
}
