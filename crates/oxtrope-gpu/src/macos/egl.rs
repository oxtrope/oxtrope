//! The EGL entry points and constants Oxtrope uses, from ANGLE's `libEGL.dylib`. Values from the headers
//! of the pinned ANGLE revision (`include/EGL/egl.h`, `eglext.h`, `eglext_angle.h`).

use std::ffi::{c_char, c_void};

pub type EGLDisplay = *mut c_void;
pub type EGLContext = *mut c_void;
pub type EGLConfig = *mut c_void;
pub type EGLSurface = *mut c_void;
pub type EGLDeviceEXT = *mut c_void;
pub type EGLImage = *mut c_void;
pub type EGLClientBuffer = *mut c_void;
pub type EGLSync = *mut c_void;
pub type EGLint = i32;
pub type EGLBoolean = u32;
pub type EGLenum = u32;
pub type EGLAttrib = isize;
pub type EGLsizeiANDROID = isize;

pub type SetBlobFn = unsafe extern "C" fn(
    key: *const c_void,
    key_size: EGLsizeiANDROID,
    value: *const c_void,
    value_size: EGLsizeiANDROID,
);
pub type GetBlobFn = unsafe extern "C" fn(
    key: *const c_void,
    key_size: EGLsizeiANDROID,
    value: *mut c_void,
    value_size: EGLsizeiANDROID,
) -> EGLsizeiANDROID;

pub const EGL_TRUE: EGLint = 1;
pub const EGL_FALSE: EGLint = 0;
pub const EGL_NONE: EGLint = 0x3038;
pub const EGL_SUCCESS: EGLint = 0x3000;
pub const EGL_EXTENSIONS: EGLint = 0x3055;
pub const EGL_DEFAULT_DISPLAY: *mut c_void = std::ptr::null_mut();
pub const EGL_NO_CONTEXT: EGLContext = std::ptr::null_mut();
pub const EGL_NO_SURFACE: EGLSurface = std::ptr::null_mut();
pub const EGL_NO_CONFIG_KHR: EGLConfig = std::ptr::null_mut();
pub const EGL_CONTEXT_MAJOR_VERSION: EGLint = 0x3098;
pub const EGL_CONTEXT_MINOR_VERSION: EGLint = 0x30FB;
pub const EGL_CONTEXT_OPENGL_ROBUST_ACCESS_EXT: EGLint = 0x30BF;
pub const EGL_DEVICE_EXT: EGLint = 0x322C;
pub const EGL_PLATFORM_ANGLE_ANGLE: EGLenum = 0x3202;
pub const EGL_PLATFORM_ANGLE_TYPE_ANGLE: EGLAttrib = 0x3203;
pub const EGL_PLATFORM_ANGLE_TYPE_METAL_ANGLE: EGLAttrib = 0x3489;
pub const EGL_PLATFORM_ANGLE_DEVICE_ID_HIGH_ANGLE: EGLAttrib = 0x34D6;
pub const EGL_PLATFORM_ANGLE_DEVICE_ID_LOW_ANGLE: EGLAttrib = 0x34D7;
pub const EGL_CONTEXT_WEBGL_COMPATIBILITY_ANGLE: EGLint = 0x33AC;
pub const EGL_CONTEXT_BIND_GENERATES_RESOURCE_CHROMIUM: EGLint = 0x33AD;
pub const EGL_CONTEXT_CLIENT_ARRAYS_ENABLED_ANGLE: EGLint = 0x3452;
pub const EGL_ROBUST_RESOURCE_INITIALIZATION_ANGLE: EGLint = 0x3453;
pub const EGL_METAL_DEVICE_ANGLE: EGLint = 0x34A6;
/// `EGL_ANGLE_metal_texture_client_buffer`: an `EGLImage` from an `id<MTLTexture>`.
pub const EGL_METAL_TEXTURE_ANGLE: EGLenum = 0x34A7;
pub const EGL_NO_IMAGE: EGLImage = std::ptr::null_mut();
pub const EGL_NO_SYNC: EGLSync = std::ptr::null_mut();
/// `EGL_ANGLE_metal_shared_event_sync`: the `produced` signal on a stage's `MTLSharedEvent`.
pub const EGL_SYNC_METAL_SHARED_EVENT_ANGLE: EGLenum = 0x34D8;
pub const EGL_SYNC_METAL_SHARED_EVENT_OBJECT_ANGLE: EGLAttrib = 0x34D9;
pub const EGL_SYNC_METAL_SHARED_EVENT_SIGNAL_VALUE_LO_ANGLE: EGLAttrib = 0x34DA;
pub const EGL_SYNC_METAL_SHARED_EVENT_SIGNAL_VALUE_HI_ANGLE: EGLAttrib = 0x34DB;

/// The `libEGL.dylib` functions, resolved once at load.
#[allow(non_snake_case)]
pub struct EglFns {
    pub eglGetPlatformDisplay:
        unsafe extern "C" fn(EGLenum, *mut c_void, *const EGLAttrib) -> EGLDisplay,
    pub eglInitialize: unsafe extern "C" fn(EGLDisplay, *mut EGLint, *mut EGLint) -> EGLBoolean,
    pub eglQueryString: unsafe extern "C" fn(EGLDisplay, EGLint) -> *const c_char,
    pub eglGetError: unsafe extern "C" fn() -> EGLint,
    pub eglCreateContext:
        unsafe extern "C" fn(EGLDisplay, EGLConfig, EGLContext, *const EGLint) -> EGLContext,
    pub eglDestroyContext: unsafe extern "C" fn(EGLDisplay, EGLContext) -> EGLBoolean,
    pub eglMakeCurrent:
        unsafe extern "C" fn(EGLDisplay, EGLSurface, EGLSurface, EGLContext) -> EGLBoolean,
    pub eglGetCurrentContext: unsafe extern "C" fn() -> EGLContext,
    pub eglQueryDisplayAttribEXT:
        unsafe extern "C" fn(EGLDisplay, EGLint, *mut EGLAttrib) -> EGLBoolean,
    pub eglQueryDeviceAttribEXT:
        unsafe extern "C" fn(EGLDeviceEXT, EGLint, *mut EGLAttrib) -> EGLBoolean,
    pub eglQueryDeviceStringEXT: unsafe extern "C" fn(EGLDeviceEXT, EGLint) -> *const c_char,
    pub eglSetBlobCacheFuncsANDROID: unsafe extern "C" fn(EGLDisplay, SetBlobFn, GetBlobFn),
    /// The slot's `EGLImage`.
    pub eglCreateImage: unsafe extern "C" fn(
        EGLDisplay,
        EGLContext,
        EGLenum,
        EGLClientBuffer,
        *const EGLAttrib,
    ) -> EGLImage,
    pub eglDestroyImage: unsafe extern "C" fn(EGLDisplay, EGLImage) -> EGLBoolean,
    /// The `produced` signal (`EGL_SYNC_METAL_SHARED_EVENT_ANGLE`, without `EGL_SYNC_CONDITION`).
    pub eglCreateSync: unsafe extern "C" fn(EGLDisplay, EGLenum, *const EGLAttrib) -> EGLSync,
    pub eglDestroySync: unsafe extern "C" fn(EGLDisplay, EGLSync) -> EGLBoolean,
}

impl EglFns {
    /// Resolves every function from `lib`; a missing one names itself.
    pub fn load(lib: &libloading::Library) -> Result<Self, String> {
        macro_rules! sym {
            ($name:ident) => {{
                // SAFETY: the symbol is the EGL function of that name, whose C signature the field's
                // type spells (the pinned revision's `egl.h`/`eglext.h`).
                let s = unsafe { lib.get(concat!(stringify!($name), "\0").as_bytes()) }
                    .map_err(|e| format!("{}: {e}", stringify!($name)))?;
                *s
            }};
        }
        Ok(Self {
            eglGetPlatformDisplay: sym!(eglGetPlatformDisplay),
            eglInitialize: sym!(eglInitialize),
            eglQueryString: sym!(eglQueryString),
            eglGetError: sym!(eglGetError),
            eglCreateContext: sym!(eglCreateContext),
            eglDestroyContext: sym!(eglDestroyContext),
            eglMakeCurrent: sym!(eglMakeCurrent),
            eglGetCurrentContext: sym!(eglGetCurrentContext),
            eglQueryDisplayAttribEXT: sym!(eglQueryDisplayAttribEXT),
            eglQueryDeviceAttribEXT: sym!(eglQueryDeviceAttribEXT),
            eglQueryDeviceStringEXT: sym!(eglQueryDeviceStringEXT),
            eglSetBlobCacheFuncsANDROID: sym!(eglSetBlobCacheFuncsANDROID),
            eglCreateImage: sym!(eglCreateImage),
            eglDestroyImage: sym!(eglDestroyImage),
            eglCreateSync: sym!(eglCreateSync),
            eglDestroySync: sym!(eglDestroySync),
        })
    }
}
