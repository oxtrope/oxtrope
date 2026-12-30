//! The session's WebGL2 context (`gl()`): made lazily at the first `gl()` or `begin_stage`, one per session
//! and one GPU session with a context per process, with ANGLE's program cache in a file store, and the
//! session's stage backend over it (the slots, `produced` and the `gpu_wait_ms` watchdog).

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crossbeam_channel::Receiver;
use oxtrope_assets::{FileStore, StoreConfig};
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::{GpuTimes, PipelineConfig, PipelineError, SlotReleased, StickyError, log};
use oxtrope_gpu::blob::{self, SHADER_CACHE_MAX_BYTES, ShaderCache};
use oxtrope_gpu::macos::angle::{self, ANGLE_REVISION};
use oxtrope_gpu::macos::stage::{GlSlots, GlTarget};
use oxtrope_gpu::macos::webgl::WebGl;
use oxtrope_gpu::stage::Stages;

/// The session's stage backend over its context.
pub type GlStages = Stages<WebGl, GlTarget>;

/// What the stage backend needs from `configure`.
#[derive(Debug)]
pub struct StageSetup {
    pub config: PipelineConfig,
    /// The output size: the bucket limit is `video·dpr`.
    pub video: (u32, u32),
    pub released: Receiver<SlotReleased>,
    /// `--profile` (`gpu_ms`): where the watchdog records each stage frame's GPU time.
    pub gpu_times: Option<GpuTimes>,
}

/// Where `gl()` finds ANGLE and what it writes (`SessionConfig`).
#[derive(Debug, Clone, Default)]
pub struct GlOptions {
    /// The directory of `libEGL.dylib` and `libGLESv2.dylib`: the addon's.
    pub angle_dir: PathBuf,
    /// `shaderCacheDir`; `None` = `~/Library/Caches/oxtrope/shaders`.
    pub shader_cache_dir: Option<PathBuf>,
    /// `--gl-trace=<file>`.
    pub gl_trace: Option<PathBuf>,
    /// `OXTROPE_DEBUG=1`: synchronous GL with its errors logged, slot state assertions.
    pub debug: bool,
}

/// A WebGL context lives in this process (a second concurrent GPU session → `OX_USAGE`; it would
/// overwrite the current `EGLContext` on its thread, and the blob-cache sink is process-global).
static ACTIVE: AtomicBool = AtomicBool::new(false);

/// The session's context; it holds the process-wide guard while it lives.
pub struct GlContext {
    webgl: WebGl,
    /// Given back first when the context goes (the slots, then the context).
    stages: Option<GlStages>,
}

impl GlContext {
    /// Loads ANGLE (once per process; the dylibs' SHA-256 checked), checks the device against the
    /// session's, installs the program cache and makes the context. Code 3 on a GPU failure, `OX_USAGE` for
    /// a second context on this thread.
    pub fn create(
        device: &GpuDevice,
        sticky: &Arc<StickyError>,
        opts: &GlOptions,
        platform: &str,
        stages: StageSetup,
    ) -> Result<Self, PipelineError> {
        if ACTIVE
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(PipelineError::usage(
                "gl(): another session's GPU context is active in this process (one concurrent GPU \
                 session per process)",
            ));
        }
        let made = Self::make(device, sticky, opts, platform, stages);
        if made.is_err() {
            ACTIVE.store(false, Ordering::Release);
        }
        made
    }

    fn make(
        device: &GpuDevice,
        sticky: &Arc<StickyError>,
        opts: &GlOptions,
        platform: &str,
        setup: StageSetup,
    ) -> Result<Self, PipelineError> {
        let registry_id = crate::macos::registry_id(device);
        let angle = angle::angle(&opts.angle_dir, registry_id)?;
        let base = match &opts.shader_cache_dir {
            Some(dir) => dir.clone(),
            None => blob::default_base(&home()?),
        };
        let dir = blob::cache_dir(&base, ANGLE_REVISION, &blob::platform_hash(platform));
        let store = Arc::new(FileStore::open(&StoreConfig {
            name: "shaders".to_owned(),
            dir,
            max_bytes: SHADER_CACHE_MAX_BYTES,
        })?);
        // Beside the run: the programs of an old version can be thousands of files.
        let current = store.dir().to_owned();
        let _ = std::thread::Builder::new()
            .name("shader-cache".to_owned())
            .spawn(move || remove_unused_caches(&current));
        angle::set_blob_cache(Some((shader_cache(store), Arc::clone(sticky))));
        let made = WebGl::create(angle, registry_id, opts.gl_trace.as_deref(), opts.debug)
            .and_then(|webgl| {
                let wait = Duration::from_millis(u64::from(setup.config.gpu_wait_ms));
                let target = GlTarget::new(
                    angle,
                    device.clone(),
                    Arc::clone(sticky),
                    wait,
                    setup.gpu_times.clone(),
                )?;
                let stages = Stages::new(
                    target,
                    GlSlots::new(angle, device.clone()),
                    &setup.config,
                    setup.video,
                    setup.released,
                    Arc::clone(sticky),
                    opts.debug,
                )?;
                Ok(Self {
                    webgl,
                    stages: Some(stages),
                })
            });
        if made.is_err() {
            angle::set_blob_cache(None);
        }
        made
    }

    pub fn webgl(&mut self) -> &mut WebGl {
        &mut self.webgl
    }

    /// The context and its stage backend, borrowed together (the backend draws with it).
    pub fn parts(&mut self) -> (&mut WebGl, &mut GlStages) {
        (
            &mut self.webgl,
            self.stages
                .as_mut()
                .expect("stages live as long as the context"),
        )
    }
}

impl Drop for GlContext {
    fn drop(&mut self) {
        // Every slot (its `EGLImage`, GL texture and `stageFbo`) back while the context is current,
        // then the context itself with the `WebGl`.
        if let Some(stages) = self.stages.take() {
            drop(stages.shutdown(&mut self.webgl));
        }
        angle::set_blob_cache(None);
        ACTIVE.store(false, Ordering::Release);
    }
}

fn home() -> Result<PathBuf, PipelineError> {
    std::env::var_os("HOME").map(PathBuf::from).ok_or_else(|| {
        PipelineError::usage("HOME is not set: set shaderCacheDir in oxtrope.config.json")
    })
}

/// How long no run may have used a shader cache folder before it goes.
const CACHE_UNUSED: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// Each version of ANGLE and macOS has its own cache folder, so an update leaves the old one behind:
/// removes those beside `current` that no run has used for [`CACHE_UNUSED`]. A folder that cannot be
/// read or removed stays for a later run, and one that is stopped halfway goes on there.
fn remove_unused_caches(current: &Path) {
    let Some(entries) = current.parent().and_then(|base| base.read_dir().ok()) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path != current
            && entry
                .file_name()
                .to_str()
                .is_some_and(blob::is_cache_dir_name)
        {
            let _ = oxtrope_assets::remove_unused_store(&path, CACHE_UNUSED, blob::is_key_name);
        }
    }
}

/// ANGLE's blob cache over a file store: one file per key, written through a temporary file and `rename`,
/// LRU at 512 MB under `flock`. A cache that cannot be read is a miss; a write that fails is logged once
/// and the program stays compiled in memory.
fn shader_cache(store: Arc<FileStore>) -> ShaderCache {
    let reader = Arc::clone(&store);
    let warned = Arc::new(std::sync::atomic::AtomicBool::new(false));
    ShaderCache {
        get: Box::new(move |key| reader.read(&blob::key_name(key)).ok().flatten()),
        set: Box::new(move |key, value| {
            if let Err(e) = store.put(&blob::key_name(key), &[value])
                && !warned.swap(true, std::sync::atomic::Ordering::Relaxed)
            {
                log::info(&format!(
                    "oxtrope: warning: the shader cache {} could not be written ({e}); programs \
                     compile again next run",
                    store.dir().display()
                ));
            }
        }),
    }
}
