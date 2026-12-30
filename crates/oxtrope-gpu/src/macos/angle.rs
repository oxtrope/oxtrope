//! Loading ANGLE and its one EGL display.
//!
//! `libEGL.dylib` and `libGLESv2.dylib` are opened with `libloading` from the addon's directory after
//! their SHA-256 matches `vendor/angle/BUILD.json` `artifacts` (embedded at build time): a dylib that is
//! not the recorded build is code 3, so a golden is never keyed to an ANGLE that is not the one loaded. The
//! libraries, the display and the blob-cache functions are per process: ANGLE hands out one display per
//! platform and accepts `eglSetBlobCacheFuncsANDROID` once per display.

use std::ffi::{CStr, c_void};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use objc2::runtime::ProtocolObject;
use objc2_metal::MTLDevice;
use oxtrope_core::{ErrorContext, PipelineError, StickyError, catch_panic};
use sha2::{Digest, Sha256};

use super::egl::*;
use super::gl::GlFns;
use crate::blob::ShaderCache;

/// The ANGLE revision the engine is built against (`vendor/angle/BUILD.json`).
pub const ANGLE_REVISION: &str = env!("OXTROPE_ANGLE_REVISION");

/// The two dylibs and their recorded SHA-256 (`artifacts.<name>.sha256`, the signed file as it ships).
pub const ARTIFACTS: [(&str, &str); 2] = [
    ("libEGL.dylib", env!("OXTROPE_ANGLE_SHA256_EGL")),
    ("libGLESv2.dylib", env!("OXTROPE_ANGLE_SHA256_GLESV2")),
];

/// The EGL extensions checked at start; a missing one is code 3. `EGL_ANGLE_device_metal` is a
/// device extension ([`REQUIRED_DEVICE_EXTENSIONS`]), the rest are the display's.
pub const REQUIRED_EGL_EXTENSIONS: [&str; 5] = [
    "EGL_KHR_surfaceless_context",
    "EGL_ANGLE_metal_texture_client_buffer",
    "EGL_ANGLE_metal_shared_event_sync",
    // For the WebGL-compatibility context and the program cache.
    "EGL_ANGLE_create_context_webgl_compatibility",
    "EGL_ANDROID_blob_cache",
];
/// The extension of the display's `EGLDeviceEXT` checked at start.
pub const REQUIRED_DEVICE_EXTENSIONS: [&str; 1] = ["EGL_ANGLE_device_metal"];

pub(crate) fn gpu_error(msg: impl Into<String>) -> PipelineError {
    PipelineError::Gpu {
        ctx: ErrorContext::default(),
        msg: msg.into(),
    }
}

/// The directory of the Mach-O image that holds `addr` (`dladdr`): the addon's, where ANGLE's
/// dylibs sit.
pub fn directory_of(addr: *const ()) -> Option<PathBuf> {
    let mut info = libc::Dl_info {
        dli_fname: std::ptr::null(),
        dli_fbase: std::ptr::null_mut(),
        dli_sname: std::ptr::null(),
        dli_saddr: std::ptr::null_mut(),
    };
    // SAFETY: `dladdr` only reads the loader's tables; `info` is a valid out value.
    if unsafe { libc::dladdr(addr.cast(), &mut info) } == 0 || info.dli_fname.is_null() {
        return None;
    }
    // SAFETY: `dli_fname` is a NUL-terminated path owned by the loader.
    let path = unsafe { CStr::from_ptr(info.dli_fname) };
    let path =
        Path::new(<std::ffi::OsStr as std::os::unix::ffi::OsStrExt>::from_bytes(path.to_bytes()));
    path.parent().map(Path::to_path_buf)
}

/// ANGLE, loaded once per process.
pub struct Angle {
    _egl_lib: libloading::Library,
    _gles_lib: libloading::Library,
    pub egl: EglFns,
    pub gl: GlFns,
    /// The `EGLDisplay`, kept as an address: the display is a process-wide ANGLE object.
    display: usize,
    /// `registryID` of ANGLE's `MTLDevice` (`EGL_ANGLE_device_metal`).
    pub registry_id: u64,
    pub directory: PathBuf,
}

impl Angle {
    pub fn display(&self) -> EGLDisplay {
        self.display as EGLDisplay
    }
}

static ANGLE: OnceLock<Result<Angle, String>> = OnceLock::new();

/// Checks each dylib of [`ARTIFACTS`] in `dir` against its recorded SHA-256.
pub fn verify_artifacts(dir: &Path, expected: &[(&str, &str)]) -> Result<(), PipelineError> {
    for (name, sha) in expected {
        let path = dir.join(name);
        let bytes = std::fs::read(&path)
            .map_err(|e| gpu_error(format!("ANGLE: cannot read {}: {e}", path.display())))?;
        let actual: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        if actual != *sha {
            return Err(gpu_error(format!(
                "ANGLE: {} has SHA-256 {actual}, but vendor/angle/BUILD.json records {sha} for this \
                 engine (revision {ANGLE_REVISION}); install the dylibs this build was released with",
                path.display()
            )));
        }
    }
    Ok(())
}

/// ANGLE from `dir`, loaded and initialized on the first call of the process; later calls return the
/// same one (or the same error). `registry_id` picks ANGLE's Metal device (the compositor's); the caller
/// checks the device of every session against [`Angle::registry_id`].
pub fn angle(dir: &Path, registry_id: u64) -> Result<&'static Angle, PipelineError> {
    ANGLE
        .get_or_init(|| {
            load(dir, registry_id).map_err(|e| match e {
                PipelineError::Gpu { msg, .. } => msg,
                other => other.to_string(),
            })
        })
        .as_ref()
        .map_err(|msg| gpu_error(msg.clone()))
}

fn load(dir: &Path, registry_id: u64) -> Result<Angle, PipelineError> {
    verify_artifacts(dir, &ARTIFACTS)?;
    let open = |name: &str| {
        let path = dir.join(name);
        // SAFETY: loading runs the dylib's initializers; the file is the recorded ANGLE build (its SHA-256
        // was checked above), whose initializers only set up ANGLE's own state.
        unsafe { libloading::Library::new(&path) }
            .map_err(|e| gpu_error(format!("ANGLE: cannot load {}: {e}", path.display())))
    };
    let egl_lib = open("libEGL.dylib")?;
    let gles_lib = open("libGLESv2.dylib")?;
    let egl = EglFns::load(&egl_lib).map_err(|e| gpu_error(format!("ANGLE libEGL: {e}")))?;
    let gl = GlFns::load(&gles_lib).map_err(|e| gpu_error(format!("ANGLE libGLESv2: {e}")))?;

    let attribs = [
        EGL_PLATFORM_ANGLE_TYPE_ANGLE,
        EGL_PLATFORM_ANGLE_TYPE_METAL_ANGLE,
        EGL_PLATFORM_ANGLE_DEVICE_ID_HIGH_ANGLE,
        (registry_id >> 32) as EGLAttrib,
        EGL_PLATFORM_ANGLE_DEVICE_ID_LOW_ANGLE,
        (registry_id & 0xffff_ffff) as EGLAttrib,
        EGL_NONE as EGLAttrib,
    ];
    // SAFETY: the attribute list is `EGL_NONE`-terminated and lives across the call.
    let display = unsafe {
        (egl.eglGetPlatformDisplay)(
            EGL_PLATFORM_ANGLE_ANGLE,
            EGL_DEFAULT_DISPLAY,
            attribs.as_ptr(),
        )
    };
    if display.is_null() {
        return Err(gpu_error(format!(
            "eglGetPlatformDisplay (Metal) failed: 0x{:x}",
            // SAFETY: no arguments.
            unsafe { (egl.eglGetError)() }
        )));
    }
    let (mut major, mut minor) = (0, 0);
    // SAFETY: `display` is the platform display; the out pointers are valid.
    if unsafe { (egl.eglInitialize)(display, &mut major, &mut minor) } == 0 {
        return Err(gpu_error(format!(
            "eglInitialize (ANGLE Metal) failed: 0x{:x}",
            // SAFETY: no arguments.
            unsafe { (egl.eglGetError)() }
        )));
    }
    // SAFETY: an initialized display; the string is static in ANGLE.
    let extensions = unsafe { cstr((egl.eglQueryString)(display, EGL_EXTENSIONS)) };
    check_extensions("EGL", extensions, &REQUIRED_EGL_EXTENSIONS)?;
    let mut device: EGLAttrib = 0;
    // SAFETY: an initialized display; the out pointer is valid.
    if unsafe { (egl.eglQueryDisplayAttribEXT)(display, EGL_DEVICE_EXT, &mut device) } == 0
        || device == 0
    {
        return Err(gpu_error("ANGLE: the display has no EGLDeviceEXT"));
    }
    // SAFETY: `device` is the display's device; the string is static in ANGLE.
    let device_extensions = unsafe {
        cstr((egl.eglQueryDeviceStringEXT)(
            device as EGLDeviceEXT,
            EGL_EXTENSIONS,
        ))
    };
    check_extensions("EGL device", device_extensions, &REQUIRED_DEVICE_EXTENSIONS)?;
    let mut mtl_device: EGLAttrib = 0;
    // SAFETY: the second step (EGL device → Metal device) on a device with
    // `EGL_ANGLE_device_metal`.
    let ok = unsafe {
        (egl.eglQueryDeviceAttribEXT)(
            device as EGLDeviceEXT,
            EGL_METAL_DEVICE_ANGLE,
            &mut mtl_device,
        ) != 0
    };
    if !ok || mtl_device == 0 {
        return Err(gpu_error("ANGLE: no Metal device (EGL_ANGLE_device_metal)"));
    }
    // SAFETY: `EGL_METAL_DEVICE_ANGLE` is ANGLE's `id<MTLDevice>`, alive as long as the display.
    let mtl: &ProtocolObject<dyn MTLDevice> =
        unsafe { &*(mtl_device as *const ProtocolObject<dyn MTLDevice>) };
    let angle_registry_id = mtl.registryID();

    // SAFETY: called once per process on an initialized display, before any context; the callbacks are
    // `extern "C"` functions that never unwind (`catch_panic` inside).
    unsafe { (egl.eglSetBlobCacheFuncsANDROID)(display, blob_set, blob_get) };

    Ok(Angle {
        _egl_lib: egl_lib,
        _gles_lib: gles_lib,
        egl,
        gl,
        display: display as usize,
        registry_id: angle_registry_id,
        directory: dir.to_owned(),
    })
}

/// Every name of `required` is in the space-separated `present` list; else a code 3 error naming the
/// missing ones.
pub(crate) fn check_extensions(
    what: &str,
    present: &str,
    required: &[&str],
) -> Result<(), PipelineError> {
    let present: Vec<&str> = present.split_ascii_whitespace().collect();
    let missing: Vec<&str> = required
        .iter()
        .copied()
        .filter(|e| !present.contains(e))
        .collect();
    if missing.is_empty() {
        Ok(())
    } else {
        Err(gpu_error(format!(
            "ANGLE Metal lacks the {what} extensions {}",
            missing.join(", ")
        )))
    }
}

/// A C string from ANGLE as UTF-8 (empty for null).
///
/// # Safety
/// `p` is null or a NUL-terminated string alive for the returned lifetime.
pub(crate) unsafe fn cstr<'a>(p: *const std::ffi::c_char) -> &'a str {
    if p.is_null() {
        return "";
    }
    // SAFETY: by the contract above.
    unsafe { CStr::from_ptr(p) }.to_str().unwrap_or("")
}

/// The blob cache of the session whose context is alive, with its sticky error: ANGLE calls the
/// cache from its own threads.
struct BlobSink {
    cache: ShaderCache,
    sticky: Arc<StickyError>,
    /// The value of the last `get`: ANGLE asks for the size, then for the bytes.
    last: Mutex<Option<LastGet>>,
}

/// A key and the value read for it.
type LastGet = (Vec<u8>, Arc<Vec<u8>>);

static BLOB: RwLock<Option<Arc<BlobSink>>> = RwLock::new(None);

/// Installs (or with `None` removes) the blob cache the callbacks use.
pub fn set_blob_cache(cache: Option<(ShaderCache, Arc<StickyError>)>) {
    let sink = cache.map(|(cache, sticky)| {
        Arc::new(BlobSink {
            cache,
            sticky,
            last: Mutex::new(None),
        })
    });
    *BLOB.write().unwrap_or_else(|e| e.into_inner()) = sink;
}

fn blob_sink() -> Option<Arc<BlobSink>> {
    BLOB.read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// A panic in a callback is the session's sticky `Internal` error, never an unwind into ANGLE.
fn guarded_blob<T>(sink: &BlobSink, fallback: T, f: impl FnOnce() -> T) -> T {
    match catch_panic(f) {
        Ok(v) => v,
        Err(e) => {
            sink.sticky.record(e);
            fallback
        }
    }
}

/// # Safety
/// Called by ANGLE with `key`/`value` valid for their sizes.
unsafe extern "C" fn blob_set(
    key: *const c_void,
    key_size: EGLsizeiANDROID,
    value: *const c_void,
    value_size: EGLsizeiANDROID,
) {
    let Some(sink) = blob_sink() else { return };
    if key.is_null() || value.is_null() || key_size <= 0 || value_size <= 0 {
        return;
    }
    // SAFETY: ANGLE passes buffers of the given sizes, alive for the call.
    let (key, value) = unsafe {
        (
            std::slice::from_raw_parts(key.cast::<u8>(), key_size as usize),
            std::slice::from_raw_parts(value.cast::<u8>(), value_size as usize),
        )
    };
    guarded_blob(&sink, (), || (sink.cache.set)(key, value));
}

/// # Safety
/// Called by ANGLE with `key` valid for `key_size` and `value` null or valid for `value_size`.
unsafe extern "C" fn blob_get(
    key: *const c_void,
    key_size: EGLsizeiANDROID,
    value: *mut c_void,
    value_size: EGLsizeiANDROID,
) -> EGLsizeiANDROID {
    let Some(sink) = blob_sink() else { return 0 };
    if key.is_null() || key_size <= 0 {
        return 0;
    }
    // SAFETY: ANGLE passes a key of the given size, alive for the call.
    let key = unsafe { std::slice::from_raw_parts(key.cast::<u8>(), key_size as usize) };
    let found = guarded_blob(&sink, None, || {
        let mut last = sink.last.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((k, v)) = last.as_ref()
            && k == key
        {
            return Some(Arc::clone(v));
        }
        let v = Arc::new((sink.cache.get)(key)?);
        *last = Some((key.to_vec(), Arc::clone(&v)));
        Some(v)
    });
    let Some(bytes) = found else { return 0 };
    if !value.is_null() && value_size as usize >= bytes.len() {
        // SAFETY: `value` holds `value_size >= bytes.len()` bytes (ANGLE's buffer for this call).
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), value.cast::<u8>(), bytes.len()) };
    }
    bytes.len() as EGLsizeiANDROID
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// The blob tests share the process-global sink.
    static SINK: Mutex<()> = Mutex::new(());

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("oxtrope-angle-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn sha(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    #[test]
    fn artifacts_match_or_fail_with_code_3_naming_both_hashes() {
        let dir = temp_dir("sha");
        std::fs::write(dir.join("libEGL.dylib"), b"egl").unwrap();
        let good = sha(b"egl");
        verify_artifacts(&dir, &[("libEGL.dylib", good.as_str())]).unwrap();
        let wrong = sha(b"other");
        let e = verify_artifacts(&dir, &[("libEGL.dylib", wrong.as_str())]).unwrap_err();
        assert_eq!(e.exit_code(), 3);
        let msg = e.to_string();
        assert!(msg.contains(&good) && msg.contains(&wrong), "{msg}");
        let e = verify_artifacts(&dir, &[("libGLESv2.dylib", good.as_str())]).unwrap_err();
        assert_eq!(e.exit_code(), 3);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_embedded_artifacts_are_the_two_dylibs_of_build_json() {
        let names: Vec<&str> = ARTIFACTS.iter().map(|(n, _)| *n).collect();
        assert_eq!(names, ["libEGL.dylib", "libGLESv2.dylib"]);
        for (_, sha) in ARTIFACTS {
            assert_eq!(sha.len(), 64, "{sha}");
        }
        assert_eq!(ANGLE_REVISION.len(), 40);
    }

    #[test]
    fn a_missing_extension_is_code_3_naming_it() {
        check_extensions("EGL", "EGL_A EGL_B", &["EGL_A", "EGL_B"]).unwrap();
        let e = check_extensions("EGL", "EGL_A", &["EGL_A", "EGL_B", "EGL_C"]).unwrap_err();
        assert_eq!(e.exit_code(), 3);
        assert!(e.to_string().contains("EGL_B, EGL_C"), "{e}");
    }

    fn call_set(key: &[u8], value: &[u8]) {
        // SAFETY: buffers of the given sizes, alive for the call.
        unsafe {
            blob_set(
                key.as_ptr().cast(),
                key.len() as EGLsizeiANDROID,
                value.as_ptr().cast(),
                value.len() as EGLsizeiANDROID,
            );
        }
    }

    fn call_get(key: &[u8]) -> Option<Vec<u8>> {
        // SAFETY: a key of the given size; a null value asks for the size.
        let size = unsafe {
            blob_get(
                key.as_ptr().cast(),
                key.len() as EGLsizeiANDROID,
                std::ptr::null_mut(),
                0,
            )
        };
        if size <= 0 {
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        // SAFETY: `buf` holds `size` bytes.
        let n = unsafe {
            blob_get(
                key.as_ptr().cast(),
                key.len() as EGLsizeiANDROID,
                buf.as_mut_ptr().cast(),
                size,
            )
        };
        assert_eq!(n, size);
        Some(buf)
    }

    #[test]
    fn blob_callbacks_store_and_read_through_the_session_cache() {
        let _g = SINK.lock().unwrap_or_else(|e| e.into_inner());
        let map: Arc<Mutex<HashMap<Vec<u8>, Vec<u8>>>> = Arc::default();
        let gets = Arc::new(AtomicUsize::new(0));
        let (m1, m2, g) = (Arc::clone(&map), Arc::clone(&map), Arc::clone(&gets));
        let cache = ShaderCache {
            get: Box::new(move |k| {
                g.fetch_add(1, Ordering::Relaxed);
                m1.lock().unwrap().get(k).cloned()
            }),
            set: Box::new(move |k, v| {
                m2.lock().unwrap().insert(k.to_vec(), v.to_vec());
            }),
        };
        let sticky = Arc::new(StickyError::new());
        set_blob_cache(Some((cache, Arc::clone(&sticky))));
        assert_eq!(call_get(b"k"), None);
        call_set(b"k", b"program");
        assert_eq!(call_get(b"k").as_deref(), Some(&b"program"[..]));
        // The size query and the read are one store read.
        assert_eq!(gets.load(Ordering::Relaxed), 2);
        set_blob_cache(None);
        // No session: a miss, nothing stored.
        assert_eq!(call_get(b"k"), None);
        call_set(b"x", b"y");
        assert!(!map.lock().unwrap().contains_key(&b"x"[..]));
        assert!(sticky.get().is_none());
    }

    #[test]
    fn a_panic_in_a_blob_callback_is_the_sessions_sticky_internal_error() {
        let _g = SINK.lock().unwrap_or_else(|e| e.into_inner());
        let cache = ShaderCache {
            get: Box::new(|_| panic!("get panics")),
            set: Box::new(|_, _| panic!("set panics")),
        };
        let sticky = Arc::new(StickyError::new());
        set_blob_cache(Some((cache, Arc::clone(&sticky))));
        call_set(b"k", b"v");
        let e = sticky.get().expect("recorded");
        assert_eq!(e.code(), "OX_INTERNAL");
        assert!(e.to_string().contains("set panics"), "{e}");
        // The get after it is a miss, and the first error stays.
        assert_eq!(call_get(b"k"), None);
        assert!(sticky.get().unwrap().to_string().contains("set panics"));
        set_blob_cache(None);
    }
}
