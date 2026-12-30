//! The Metal compositor.

use std::ffi::c_void;
use std::mem::size_of;
use std::panic::AssertUnwindSafe;
use std::ptr::NonNull;
use std::sync::{Arc, Mutex, OnceLock, PoisonError, mpsc};
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_foundation::NSString;
use objc2_metal::{
    MTLBuffer, MTLCommandBuffer, MTLCommandBufferStatus, MTLCommandEncoder, MTLCommandQueue,
    MTLComputeCommandEncoder, MTLComputePipelineState, MTLDataType, MTLDevice,
    MTLFunctionConstantValues, MTLLibrary, MTLOrigin, MTLPixelFormat, MTLRegion, MTLResourceID,
    MTLResourceOptions, MTLResourceUsage, MTLSize, MTLStorageMode, MTLTexture,
    MTLTextureDescriptor, MTLTextureUsage,
};
use oxtrope_core::macos::send::GpuDevice;
use oxtrope_core::macos::slot::{fence_event, slot_texture};
use oxtrope_core::{
    Blend, CompositeLayer, ErrorContext, FrameBuffer, GpuFrameHandle, OutputTarget, PipelineError,
    PixelFormat,
};

use crate::bins::{BinEntry, Bins, TileGrid};
use crate::effects::{KGroup, Pass, Plan, TexSize, Window};
use crate::input::{CompositeInput, TexturePixels, validate};
use crate::pages::PageBuffer;
use crate::painted::Painted;
use effects::FilterPass;

#[cfg(test)]
mod blend_tests;
#[cfg(test)]
mod blur_scale_tests;
#[cfg(test)]
mod crop_tests;
mod effects;
#[cfg(test)]
mod effects_tests;
pub(crate) mod files;
mod images;
#[cfg(test)]
mod images_tests;
#[cfg(test)]
mod nv12_tests;
#[cfg(test)]
mod persp_tests;
mod pool;
#[cfg(test)]
mod probe_time;
#[cfg(test)]
mod stage_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tile_tests;
pub(crate) mod video;
#[cfg(test)]
mod video_tests;

pub use images::ImageTextures;
pub use pool::OutputPool;
use pool::TextureCache;

type CommandBuffer = Retained<ProtocolObject<dyn MTLCommandBuffer>>;
type Buffer = Retained<ProtocolObject<dyn MTLBuffer>>;

const SOURCE: &str = include_str!("composite.metal");

/// `Shot` in `composite.metal`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Shot {
    x: f32,
    y: f32,
    scale: f32,
    opacity: f32,
    isolated: u32,
    blend: u32,
}

impl Shot {
    fn of(s: &oxtrope_core::PanelTransform) -> Self {
        Self {
            x: s.x as f32,
            y: s.y as f32,
            scale: s.scale as f32,
            opacity: s.opacity as f32,
            isolated: u32::from(s.isolated),
            blend: s.blend.code(),
        }
    }
}

/// `Params` in `composite.metal`.
#[repr(C)]
#[derive(Clone, Copy)]
struct Params {
    n_layers: u32,
    n_shots: u32,
    /// The pixels of the pass: a window of the frame (the frame itself for the output).
    width: u32,
    height: u32,
    /// The frame in output px, and the window's first pixel in it.
    frame_w: u32,
    frame_h: u32,
    origin_x: i32,
    origin_y: i32,
    /// A subtree's texture: its panel is not cut to the frame.
    unbounded: u32,
    /// The accumulator starts opaque black (a backdrop of a video's frame).
    opaque: u32,
    premultiplied: u32,
    n_textures: u32,
    /// The clip frames' planes follow the stage textures.
    n_stages: u32,
    /// The threads of a threadgroup, one tile ([`Tile`]).
    tile_w: u32,
    tile_h: u32,
    /// Bins per row (`crate::bins`).
    bins_x: u32,
}

/// The threadgroup of a kernel: `w × h` threads, one tile of the output. `composite` composites a
/// `w × h` tile of pixels; `composite_nv12` its `w − 2` own columns (whole 2×2 blocks), the column
/// left of them and one unused column, `h` rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Tile {
    w: u32,
    h: u32,
}

/// `TILE_MAX` in `composite.metal`: the threads of a threadgroup at most (its threadgroup arrays).
const TILE_MAX: usize = 256;

impl Tile {
    /// The largest power-of-two thread count within `TILE_MAX` and the pipeline's limit, `w`
    /// columns wide (16 for `composite`: near-square tiles; 32 for `composite_nv12`: one simdgroup
    /// per row, so the 2 extra columns cost 1/16); `h` even for whole 2×2 blocks. A pipeline that
    /// cannot run 64 threads per threadgroup is code 3. The thread count, a power of two of at
    /// least 64, is a whole number of SIMD-groups (32 threads on Apple GPUs): the kernel's ballot
    /// over a SIMD-group must see every lane of it, none past the threadgroup's end.
    fn of(
        pipeline: &ProtocolObject<dyn MTLComputePipelineState>,
        nv12: bool,
    ) -> Result<Self, PipelineError> {
        let limit = pipeline.maxTotalThreadsPerThreadgroup().min(TILE_MAX);
        if limit < 64 {
            return Err(gpu_error(format!(
                "compositor pipeline: {limit} threads per threadgroup; the kernel needs 64"
            )));
        }
        let threads = 1usize << limit.ilog2();
        let w = if nv12 { 32 } else { 16 };
        Ok(Self {
            w: w as u32,
            h: (threads / w) as u32,
        })
    }

    /// The tiles over a `width × height` frame (`composite_nv12`: `w − 2` own columns and one to
    /// their left).
    fn grid(self, width: u32, height: u32, nv12: bool) -> TileGrid {
        TileGrid {
            width,
            height,
            own_w: if nv12 { self.w - 2 } else { self.w },
            tile_h: self.h,
            halo: u32::from(nv12),
        }
    }
}

/// What a pipeline writes: the `Bgra8` kernel `composite`, or `composite_nv12` into `420v`
/// (`TEN_BIT` false) or `x420` (`TEN_BIT` true) planes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kernel {
    Bgra8 = 0,
    Nv12 = 1,
    P010 = 2,
}

impl Kernel {
    /// `composite_nv12`: a 2×2 chroma block per thread and its tile's halo column.
    fn yuv(self) -> bool {
        self != Self::Bgra8
    }
}

/// The pipelines of one cell of `Pipelines.lazy`, `[perspective]`, each compiled on first use.
type Lazy = [OnceLock<Pipeline>; 2];

/// The specializations of the kernels, `[kernel][box_aa][blends][effects][perspective]`, for one
/// value of `CULL`: the `Bgra8` and `420v` ones without the blend modes beyond normal and screen
/// (`BLENDS` false), without the group effect paths (`EFFECTS` false) and without the projective
/// paths (`PERSPECTIVE` false) compiled at setup; the others (those with `BLENDS`, `EFFECTS` or
/// `PERSPECTIVE`, and every `x420` one) on the first frame that needs them, so a run without such
/// modes, effects, perspective or a 10-bit output never compiles them and its frames do not pay
/// for them.
#[derive(Debug)]
struct Pipelines {
    library: Retained<ProtocolObject<dyn MTLLibrary>>,
    cull: bool,
    /// `[Bgra8, Nv12][box_aa]` without `BLENDS`.
    plain: [[Pipeline; 2]; 2],
    /// `[kernel][box_aa][blends][effects][perspective]`; the cells `plain` holds stay empty.
    lazy: [[[[Lazy; 2]; 2]; 2]; 3],
}

impl Pipelines {
    fn new(
        library: Retained<ProtocolObject<dyn MTLLibrary>>,
        cull: bool,
    ) -> Result<Self, PipelineError> {
        let plain = [Kernel::Bgra8, Kernel::Nv12].map(|k| {
            [false, true].map(|box_aa| compile(&library, k, box_aa, false, false, false, cull))
        });
        let [[b0, b1], [n0, n1]] = plain;
        Ok(Self {
            library,
            cull,
            plain: [[b0?, b1?], [n0?, n1?]],
            lazy: Default::default(),
        })
    }

    /// The pipeline of a pass; a lazy one compiled now if it is the first such pass.
    fn get(
        &self,
        kernel: Kernel,
        box_aa: bool,
        blends: bool,
        effects: bool,
        perspective: bool,
    ) -> Result<&Pipeline, PipelineError> {
        let (k, a) = (kernel as usize, usize::from(box_aa));
        if !blends && !effects && !perspective && kernel != Kernel::P010 {
            return Ok(&self.plain[k][a]);
        }
        let cell =
            &self.lazy[k][a][usize::from(blends)][usize::from(effects)][usize::from(perspective)];
        if let Some(p) = cell.get() {
            return Ok(p);
        }
        let p = compile(
            &self.library,
            kernel,
            box_aa,
            blends,
            effects,
            perspective,
            self.cull,
        )?;
        Ok(cell.get_or_init(move || p))
    }
}

/// One specialization of a kernel (`composite` for `Bgra8`, `composite_nv12` for `420v` and
/// `x420`) by its function constants `BOX_AA` (0), `CULL` (1), `BLENDS` (2), `TEN_BIT` (3),
/// `EFFECTS` (4) and `PERSPECTIVE` (5); a compile error is code 3.
fn compile(
    library: &ProtocolObject<dyn MTLLibrary>,
    kernel: Kernel,
    box_aa: bool,
    blends: bool,
    effects: bool,
    perspective: bool,
    cull: bool,
) -> Result<Pipeline, PipelineError> {
    let constants = MTLFunctionConstantValues::new();
    let ten_bit = kernel == Kernel::P010;
    let values = [box_aa, cull, blends, ten_bit, effects, perspective];
    for (index, value) in values.iter().enumerate() {
        // SAFETY: `value` is a live `bool`, the type of `BOX_AA` (function constant 0), `CULL`
        // (1), `BLENDS` (2), `TEN_BIT` (3), `EFFECTS` (4) and `PERSPECTIVE` (5); Metal copies it
        // now.
        unsafe {
            constants.setConstantValue_type_atIndex(
                NonNull::from(value).cast::<c_void>(),
                MTLDataType::Bool,
                index,
            );
        }
    }
    let name = if kernel.yuv() {
        "composite_nv12"
    } else {
        "composite"
    };
    let function = library
        .newFunctionWithName_constantValues_error(&NSString::from_str(name), &constants)
        .map_err(|e| gpu_error(format!("compositor kernel: {}", e.localizedDescription())))?;
    let state = library
        .device()
        .newComputePipelineStateWithFunction_error(&function)
        .map_err(|e| gpu_error(format!("compositor pipeline: {}", e.localizedDescription())))?;
    let tile = Tile::of(&state, kernel.yuv())?;
    Ok(Pipeline { state, tile })
}

/// One specialization of a kernel and its tile.
#[derive(Debug)]
struct Pipeline {
    state: Retained<ProtocolObject<dyn MTLComputePipelineState>>,
    tile: Tile,
}

/// `StageGrade` in `composite.metal`: the grade of one stage frame.
#[repr(C)]
#[derive(Clone, Copy)]
struct StageGrade {
    saturate: f32,
    contrast: f32,
    vignette: f32,
    lift: f32,
    lift_rgb: [f32; 3],
    graded: u32,
}

impl StageGrade {
    fn of(stage: &GpuFrameHandle) -> Self {
        let g = stage.grade.unwrap_or_default();
        Self {
            saturate: g.saturate as f32,
            contrast: g.contrast as f32,
            vignette: g.vignette as f32,
            lift: g.lift as f32,
            lift_rgb: g.lift_rgb.map(|c| c as f32),
            graded: u32::from(stage.grade.is_some()),
        }
    }
}

/// The compositor of one session: created and used on the `compositor` thread, so its Metal queue
/// and pipeline never leave it.
#[derive(Debug)]
pub struct Compositor {
    device: GpuDevice,
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    /// `[kernel][box_aa][blends][effects][perspective]`: the kernels `composite` (`Bgra8`) and
    /// `composite_nv12` (`420v`, and `x420` with `TEN_BIT`), each without the turned-box AA path
    /// (`BOX_AA` false) and with it, without the blend modes other than normal and screen (`BLENDS`
    /// false) and with them, without the group effect paths (`EFFECTS` false) and with them, and
    /// without the projective paths (`PERSPECTIVE` false) and with them: a pass takes each path
    /// only when its layers or groups need it.
    pipelines: Pipelines,
    /// The same without tile culling (`CULL` false: every layer at every pixel), the tests'
    /// reference, taken while `unculled` is set.
    #[cfg(test)]
    reference: Pipelines,
    #[cfg(test)]
    unculled: std::sync::atomic::AtomicBool,
    textures: TextureCache,
    /// One texture per `Svg` raster drawn, on its pages, kept while the raster lives: see
    /// [`PageTexture`].
    page_textures: Mutex<Vec<PageTexture>>,
    /// The textures of the images and canvases the last frame drew.
    images: ImageTextures,
    /// The bins of the last frame, their vectors reused (`crate::bins`).
    bins: Mutex<Bins>,
    /// Buffers for the tiles' data of a frame (its bins), reused: a frame's
    /// completed handler gives its buffer back.
    tile_buffers: TileBuffers,
    /// `minimumLinearTextureAlignmentForPixelFormat(.rgba8Unorm)`: the row alignment of a texture
    /// on a raster's pages.
    row_align: usize,
    /// The group effects' intermediate textures.
    effect_textures: effects::EffectTextures,
    /// The group filter kernels.
    filters: effects::Filters,
    #[cfg(test)]
    force_exact: bool,
    /// The GPU time of the last frame in seconds (`f64` bits), for the kernel time measurement.
    #[cfg(test)]
    last_gpu_seconds: std::sync::atomic::AtomicU64,
}

pub(crate) fn gpu_error(msg: impl Into<String>) -> PipelineError {
    PipelineError::Gpu {
        ctx: ErrorContext::default(),
        msg: msg.into(),
    }
}

impl Compositor {
    /// Compiles the kernel on the shared device; a compile error is code 3.
    pub fn new(device: &GpuDevice) -> Result<Self, PipelineError> {
        catch_objc("compositor setup", || Self::build(device))
    }

    fn build(device: &GpuDevice) -> Result<Self, PipelineError> {
        let mtl = device.device();
        let library = mtl
            .newLibraryWithSource_options_error(&NSString::from_str(SOURCE), None)
            .map_err(|e| gpu_error(format!("compositor kernel: {}", e.localizedDescription())))?;
        let pipelines = Pipelines::new(library.clone(), true)?;
        let filters = effects::Filters::new(library.clone());
        #[cfg(test)]
        let reference = Pipelines::new(library, false)?;
        let queue = mtl
            .newCommandQueue()
            .ok_or_else(|| gpu_error("no Metal command queue"))?;
        Ok(Self {
            device: device.clone(),
            queue,
            pipelines,
            row_align: mtl.minimumLinearTextureAlignmentForPixelFormat(MTLPixelFormat::RGBA8Unorm),
            #[cfg(test)]
            reference,
            #[cfg(test)]
            unculled: std::sync::atomic::AtomicBool::new(false),
            textures: TextureCache::new(device)?,
            page_textures: Mutex::new(Vec::new()),
            images: ImageTextures::default(),
            bins: Mutex::new(Bins::default()),
            tile_buffers: TileBuffers::default(),
            effect_textures: effects::EffectTextures::default(),
            filters,
            #[cfg(test)]
            force_exact: false,
            #[cfg(test)]
            last_gpu_seconds: std::sync::atomic::AtomicU64::new(0),
        })
    }

    /// Whether each group filter kernel was compiled (only on the first frame that needs it).
    #[cfg(test)]
    fn filters_compiled(&self) -> [bool; 3] {
        self.filters.compiled()
    }

    /// The textures it keeps of images and canvases, for the Governor's release.
    pub fn image_textures(&self) -> ImageTextures {
        self.images.clone()
    }

    /// The `bytesPerRow` alignment of an RGBA8 texture on a buffer
    /// (`minimumLinearTextureAlignmentForPixelFormat(.rgba8Unorm)`), read at runtime for the raster
    /// buffers (M4: 16 B).
    pub fn raster_row_alignment(&self) -> Result<usize, PipelineError> {
        Ok(self.row_align)
    }

    /// Composites one frame into `out` (`width × height` BGRA8 pixels, top-down, no padding) and
    /// waits for the GPU (at most [`TEST_GPU_WAIT`]): the test entry, through a texture of its own
    /// and a read-back.
    pub fn composite_into(
        &self,
        input: &CompositeInput<'_>,
        target: OutputTarget,
        width: u32,
        height: u32,
        out: &mut [u8],
    ) -> Result<(), PipelineError> {
        self.composite_into_within(input, target, width, height, out, TEST_GPU_WAIT)
    }

    /// [`Self::composite_into`] with its GPU wait limit `gpu_wait` (code 3 past it).
    pub fn composite_into_within(
        &self,
        input: &CompositeInput<'_>,
        target: OutputTarget,
        width: u32,
        height: u32,
        out: &mut [u8],
        gpu_wait: Duration,
    ) -> Result<(), PipelineError> {
        validate(input, width, height)?;
        let OutputTarget::Bgra8 { premultiplied } = target else {
            return Err(PipelineError::internal(format!(
                "the read-back entry writes Bgra8, not {target:?}"
            )));
        };
        let len = width as usize * height as usize * 4;
        if out.len() != len {
            return Err(PipelineError::internal(format!(
                "output buffer of {} bytes for {width}x{height}",
                out.len()
            )));
        }
        catch_objc("compositor", || {
            let mtl = self.device.device();
            let target_tex = new_texture(mtl, MTLPixelFormat::BGRA8Unorm, width, height, true)
                .ok_or_else(|| gpu_error("output texture: allocation failed"))?;
            let target = Target::Bgra8 {
                texture: &target_tex,
                premultiplied,
            };
            self.run(input, target, width, height, gpu_wait)?;
            // SAFETY: `out` holds `height` rows of `4 × width` bytes (checked above), the region
            // is the whole shared-storage texture, and the GPU work writing it has completed.
            unsafe {
                target_tex.getBytes_bytesPerRow_fromRegion_mipmapLevel(
                    NonNull::new(out.as_mut_ptr().cast()).expect("slice pointer"),
                    width as usize * 4,
                    region(width, height),
                    0,
                );
            }
            Ok(())
        })
    }

    /// Composites one frame into `out`, a buffer of the output pool (target textures from `CVMetalTextureCache`, written
    /// directly: the `32BGRA` plane for `Bgra8`, the Y and CbCr planes of `420v` for `Nv12Bt709VideoRange` and of `x420`
    /// for `P010Bt709VideoRange`), and waits for the GPU through `addCompletedHandler` for at most `gpu_wait`
    /// (`gpu_wait_ms`; past it: code 3). The synchronous form of [`Self::composite_begin`] (`still`, `--dump-layers`).
    pub fn composite_to(
        &self,
        input: &CompositeInput<'_>,
        target: OutputTarget,
        out: &FrameBuffer,
        gpu_wait: Duration,
    ) -> Result<(), PipelineError> {
        let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
        let pending = self.composite_begin(
            input,
            target,
            out,
            Box::new(move |_| {
                let _ = done_tx.try_send(());
            }),
        )?;
        if done_rx.recv_timeout(gpu_wait).is_err() {
            // The command buffer and its block keep the resources alive past the timeout.
            std::mem::forget(pending);
            return Err(gpu_error(format!(
                "compositor: the GPU did not complete the frame within {} ms",
                gpu_wait.as_millis()
            )));
        }
        self.composite_end(pending)
    }

    /// Encodes and commits one frame into `out` (as [`Self::composite_to`]) without waiting: the
    /// compositor's in-flight queue. `done` runs once from the completed handler (light,
    /// non-blocking) with whether the command buffer completed; then [`Self::composite_end`] on
    /// this thread, in FIFO order.
    pub fn composite_begin(
        &self,
        input: &CompositeInput<'_>,
        target: OutputTarget,
        out: &FrameBuffer,
        done: Box<dyn FnOnce(bool) + Send>,
    ) -> Result<InFlightComposite, PipelineError> {
        let (width, height) = (out.width(), out.height());
        validate(input, width, height)?;
        let want = match target {
            OutputTarget::Bgra8 { .. } => PixelFormat::Bgra8Unorm,
            OutputTarget::Nv12Bt709VideoRange => PixelFormat::Nv12VideoRange,
            OutputTarget::P010Bt709VideoRange => PixelFormat::P010VideoRange,
        };
        if out.format() != want {
            return Err(PipelineError::internal(format!(
                "a {:?} output buffer for {target:?}",
                out.format()
            )));
        }
        let buffer = out
            .pixel_buffer()
            .ok_or_else(|| PipelineError::internal("an output buffer outside the pool"))?;
        let result = catch_objc("compositor", || match target {
            OutputTarget::Bgra8 { premultiplied } => {
                let t = self
                    .textures
                    .target(buffer, 0, MTLPixelFormat::BGRA8Unorm)?;
                let out = Target::Bgra8 {
                    texture: &t.texture,
                    premultiplied,
                };
                let (command, mut targets) = self.encode(input, out, width, height, done)?;
                targets.push(t);
                Ok(InFlightComposite {
                    command,
                    _targets: targets,
                })
            }
            OutputTarget::Nv12Bt709VideoRange | OutputTarget::P010Bt709VideoRange => {
                // `420v`: 8-bit planes; `x420`: 16-bit samples, the 10-bit code in the high bits.
                let ten_bit = target == OutputTarget::P010Bt709VideoRange;
                let (y, uv) = if ten_bit {
                    (MTLPixelFormat::R16Unorm, MTLPixelFormat::RG16Unorm)
                } else {
                    (MTLPixelFormat::R8Unorm, MTLPixelFormat::RG8Unorm)
                };
                let luma = self.textures.target(buffer, 0, y)?;
                let chroma = self.textures.target(buffer, 1, uv)?;
                let out = Target::Yuv {
                    luma: &luma.texture,
                    chroma: &chroma.texture,
                    ten_bit,
                };
                let (command, mut targets) = self.encode(input, out, width, height, done)?;
                targets.extend([luma, chroma]);
                Ok(InFlightComposite {
                    command,
                    _targets: targets,
                })
            }
        });
        if result.is_err() {
            self.textures.flush();
        }
        result
    }

    /// A frame of [`Self::composite_begin`] after its completed handler ran: its status (an
    /// error is code 3), then its target textures go and `CVMetalTextureCacheFlush` runs on this
    /// thread.
    pub fn composite_end(&self, pending: InFlightComposite) -> Result<(), PipelineError> {
        let result = catch_objc("compositor", || self.check(&pending.command));
        drop(pending);
        self.textures.flush();
        self.release_page_textures();
        result
    }

    /// Uploads, encodes and waits at most `gpu_wait` (code 3 past it); every Objective-C call of a
    /// frame is in here, so the callers run it under `catch_objc`.
    fn run(
        &self,
        input: &CompositeInput<'_>,
        out: Target<'_>,
        width: u32,
        height: u32,
        gpu_wait: Duration,
    ) -> Result<(), PipelineError> {
        let (done_tx, done_rx) = mpsc::sync_channel::<()>(1);
        let (command, sources) = self.encode(
            input,
            out,
            width,
            height,
            Box::new(move |_| {
                let _ = done_tx.try_send(());
            }),
        )?;
        // Past a timeout the command buffer and the block keep the resources alive.
        if done_rx.recv_timeout(gpu_wait).is_err() {
            std::mem::forget(sources);
            return Err(gpu_error(format!(
                "compositor: the GPU did not complete the frame within {} ms",
                gpu_wait.as_millis()
            )));
        }
        drop(sources);
        let result = self.check(&command);
        drop(command);
        self.release_page_textures();
        result
    }

    /// Drops the textures of rasters only the compositor still holds (the raster cache evicted
    /// them and no frame pins them), on this thread after their frames completed: the GPU has let
    /// go, so Metal frees each buffer now and its deallocator releases the pages. A frame still in
    /// flight holds its rasters (`RasterRef`), so their textures stay.
    fn release_page_textures(&self) {
        let mut held = self
            .page_textures
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        held.retain(|t| Arc::strong_count(&t.pages) > PageTexture::OWN_REFS);
    }

    /// Uploads, encodes and commits one frame; `done` runs once from the command buffer's completed
    /// handler (on Metal's thread, light and non-blocking) with whether it completed without an
    /// error. Returns the command buffer and the `CVMetalTexture`s over the clip frames' planes,
    /// which the caller holds until the GPU completed the frame. Every Objective-C call is in here:
    /// callers use `catch_objc`.
    fn encode(
        &self,
        input: &CompositeInput<'_>,
        out: Target<'_>,
        width: u32,
        height: u32,
        done: Box<dyn FnOnce(bool) + Send>,
    ) -> Result<(CommandBuffer, Vec<pool::Target>), PipelineError> {
        let mtl = self.device.device();
        self.images.start_frame(input.textures);
        let textures = input
            .textures
            .iter()
            .enumerate()
            .map(|(i, t)| {
                // An `Svg` raster: drawn in place on its pages.
                if let Some(pages) = t.pages {
                    return self.page_texture(i, t, pages);
                }
                self.images.get(mtl, i, t)
            })
            .collect::<Result<Vec<_>, PipelineError>>()?;

        // The stage slots: read in place, after the GPU wait for `ready`.
        let stage_textures = input
            .stages
            .iter()
            .enumerate()
            .map(|(i, s)| {
                let tex = slot_texture(&s.slot).ok_or_else(|| {
                    PipelineError::internal(format!("stage frame {i}: a slot without a texture"))
                })?;
                let event = fence_event(&s.ready).ok_or_else(|| {
                    PipelineError::internal(format!("stage frame {i}: a fence without an event"))
                })?;
                Ok((tex, event))
            })
            .collect::<Result<Vec<_>, PipelineError>>()?;
        let grades: Vec<StageGrade> = input.stages.iter().map(StageGrade::of).collect();

        // The clip frames: their Y and CbCr planes read in place through the texture cache,
        // `R8`/`RG8` for `420v`/`420f`, `R16`/`RG16` for `x420`/`xf20`.
        let mut sources = Vec::with_capacity(input.videos.len() * 2);
        for (i, v) in input.videos.iter().enumerate() {
            let buffer = v.pixel_buffer().ok_or_else(|| {
                PipelineError::internal(format!("clip frame {i}: not a CVPixelBuffer"))
            })?;
            let (y, uv) = if v.format().is_ten_bit() {
                (MTLPixelFormat::R16Unorm, MTLPixelFormat::RG16Unorm)
            } else {
                (MTLPixelFormat::R8Unorm, MTLPixelFormat::RG8Unorm)
            };
            sources.push(self.textures.source(buffer, 0, y)?);
            sources.push(self.textures.source(buffer, 1, uv)?);
        }

        // A video output starts opaque black, which the planner's backdrops of the frame start from
        // too.
        let video = matches!(out, Target::Yuv { .. });
        // The passes before the kernel's own, and its own pass over the frame (`None`: the input as
        // it is).
        let plan: Option<Plan> = {
            #[cfg(test)]
            let exact = self.force_exact;
            #[cfg(not(test))]
            let exact = false;
            if exact {
                crate::effects::plan_with(input, width, height, video, f32::INFINITY)?
            } else {
                crate::effects::plan(input, width, height, video)?
            }
        };
        let (inter_sizes, inter): (Vec<TexSize>, Vec<effects::Texture>) = match &plan {
            Some(p) => self
                .effect_textures
                .take(mtl, &p.textures)?
                .into_iter()
                .unzip(),
            None => {
                self.effect_textures.tick();
                (Vec::new(), Vec::new())
            }
        };
        let ids: Vec<MTLResourceID> = textures
            .iter()
            .chain(&inter)
            .map(|t| t.gpuResourceID())
            .chain(stage_textures.iter().map(|(t, _)| t.gpuResourceID()))
            .chain(sources.iter().map(|t| t.texture.gpuResourceID()))
            .collect();
        const _: () = assert!(size_of::<MTLResourceID>() == 8);
        let painted: Vec<_> = input.textures.iter().map(|t| t.painted).collect();
        let shared = Shared {
            tex_buf: new_buffer(mtl, &ids)?,
            clip_buf: new_buffer(mtl, input.clips)?,
            grade_buf: new_buffer(mtl, &grades)?,
            n_input: textures.len() as u32,
            n_textures: (textures.len() + inter.len()) as u32,
            n_stages: input.stages.len() as u32,
            textures: &textures,
            inter: &inter,
            painted: &painted,
            stages: &stage_textures,
            sources: &sources,
            frame: [width, height],
        };
        #[cfg(test)]
        let pipelines = if self.unculled.load(std::sync::atomic::Ordering::Relaxed) {
            &self.reference
        } else {
            &self.pipelines
        };
        #[cfg(not(test))]
        let pipelines = &self.pipelines;

        let command = self
            .queue
            .commandBuffer()
            .ok_or_else(|| gpu_error("compositor: no command buffer"))?;
        // A GPU wait for each stage frame's `ready` (`produced` ≥ its `seq`) before the dispatch;
        // no CPU wait.
        for ((_, event), stage) in stage_textures.iter().zip(input.stages) {
            command.encodeWaitForEvent_value(ProtocolObject::from_ref(*event), stage.seq);
        }
        let mut tile_bufs: Vec<Buffer> = Vec::new();
        let whole = Window {
            x: 0,
            y: 0,
            w: width,
            h: height,
        };
        match &plan {
            None => {
                let groups: Vec<KGroup> = input.groups.iter().map(KGroup::plain).collect();
                let shots: Vec<Shot> = input.shots.iter().map(Shot::of).collect();
                let scene = PassScene {
                    layers: input.layers,
                    groups: &groups,
                    shots: &shots,
                    matrices: &[],
                };
                self.encode_pass(
                    &command,
                    pipelines,
                    out,
                    &scene,
                    whole,
                    false,
                    false,
                    &shared,
                    &mut tile_bufs,
                )?;
            }
            Some(p) => {
                // Consecutive filter passes share one compute encoder (its dispatches run in
                // order); a kernel pass ends it.
                let mut filters: Option<effects::Encoder> = None;
                for pass in &p.passes {
                    let filter = match pass {
                        Pass::Composite {
                            scene,
                            window,
                            target,
                            unbounded,
                            opaque,
                        } => {
                            if let Some(enc) = filters.take() {
                                enc.endEncoding();
                            }
                            let shots: Vec<Shot> = scene.shots.iter().map(Shot::of).collect();
                            let view = PassScene {
                                layers: &scene.layers,
                                groups: &scene.groups,
                                shots: &shots,
                                matrices: &scene.matrices,
                            };
                            let target = Target::Bgra8 {
                                texture: &inter[*target as usize],
                                premultiplied: true,
                            };
                            self.encode_pass(
                                &command,
                                pipelines,
                                target,
                                &view,
                                *window,
                                *unbounded,
                                *opaque,
                                &shared,
                                &mut tile_bufs,
                            )?;
                            continue;
                        }
                        &Pass::Scale { src, dst, params } => FilterPass::Scale {
                            src: &inter[src as usize],
                            dst: &inter[dst as usize],
                            params,
                        },
                        &Pass::Blur {
                            src,
                            dst,
                            sigma,
                            horizontal,
                            clamp,
                            mode,
                            size,
                            region,
                        } => FilterPass::Blur {
                            src: &inter[src as usize],
                            dst: &inter[dst as usize],
                            sigma,
                            horizontal,
                            clamp,
                            mode,
                            size,
                            region,
                        },
                        &Pass::Matrix {
                            src,
                            dst,
                            ref matrix,
                            region,
                        } => FilterPass::Matrix {
                            src: &inter[src as usize],
                            dst: &inter[dst as usize],
                            matrix,
                            region,
                        },
                        &Pass::Shadow {
                            content,
                            blurred,
                            dst,
                            offset,
                            color,
                            red,
                            size,
                            region,
                        } => FilterPass::Shadow {
                            content: &inter[content as usize],
                            blurred: &inter[blurred as usize],
                            dst: &inter[dst as usize],
                            offset,
                            color,
                            red,
                            size,
                            region,
                        },
                    };
                    let enc = match &filters {
                        Some(enc) => enc,
                        None => filters.insert(effects::Filters::encoder(&command)?),
                    };
                    self.filters.encode(enc, filter)?;
                }
                if let Some(enc) = filters.take() {
                    enc.endEncoding();
                }
                let shots: Vec<Shot> = p.main.shots.iter().map(Shot::of).collect();
                let scene = PassScene {
                    layers: &p.main.layers,
                    groups: &p.main.groups,
                    shots: &shots,
                    matrices: &p.main.matrices,
                };
                self.encode_pass(
                    &command,
                    pipelines,
                    out,
                    &scene,
                    whole,
                    false,
                    false,
                    &shared,
                    &mut tile_bufs,
                )?;
            }
        }
        // `useResource` does not retain: the block holds the textures and the stage frames
        // (their slots) until the GPU is done with them, also past a caller's timeout; the
        // clip frames' `CVMetalTexture`s go back to the caller, which holds them (with the
        // frames) on its own thread until then. Taken and dropped inside the block's pool: released
        // with the block, Metal would free them on its worker with no pool.
        let held = std::cell::Cell::new(Some((textures.clone(), input.stages.to_vec())));
        let tile_bufs = std::cell::Cell::new(Some(tile_bufs));
        let tile_buffers = Arc::clone(&self.tile_buffers.free);
        let inter = std::cell::Cell::new(Some(inter_sizes.into_iter().zip(inter).collect()));
        let effect_textures = self.effect_textures.returns();
        let done = std::cell::Cell::new(Some(done));
        let handler = RcBlock::new(move |cb: NonNull<ProtocolObject<dyn MTLCommandBuffer>>| {
            // No panic leaves an FFI callback; the block is light.
            let _ = oxtrope_core::catch_panic(|| {
                objc2::rc::autoreleasepool(|_| {
                    // SAFETY: Metal passes the completed command buffer, alive for the
                    // call.
                    let ok = unsafe { cb.as_ref() }.status() == MTLCommandBufferStatus::Completed;
                    // What the frame read goes before `done`, so it is released by the time
                    // `composite_end` runs (the raster pages).
                    drop(held.take());
                    // The GPU is done with the tiles' data: its buffers serve a later frame,
                    // and the effect textures too.
                    if let Some(b) = tile_bufs.take() {
                        tile_buffers
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .extend(b);
                    }
                    if let Some(t) = inter.take() {
                        effect_textures.give_back(t);
                    }
                    if let Some(f) = done.take() {
                        f(ok);
                    }
                });
            });
        });
        // SAFETY: Metal copies the block before `addCompletedHandler` returns and calls it
        // once, on its own thread; the block runs `done` (`Send`) and drops what it holds
        // there: Metal textures (releasable on any thread) and stage frames (`Send`).
        unsafe { command.addCompletedHandler(RcBlock::as_ptr(&handler)) };
        command.commit();
        Ok((command, sources))
    }

    /// Encodes one pass of the kernel: `scene` over `window` of the frame into `out` (the output,
    /// or an intermediate texture of a group effect), its specialization by what the scene holds,
    /// its bins, and residency for every texture it reads.
    #[allow(clippy::too_many_arguments)]
    fn encode_pass(
        &self,
        command: &ProtocolObject<dyn MTLCommandBuffer>,
        pipelines: &Pipelines,
        out: Target<'_>,
        scene: &PassScene<'_>,
        window: Window,
        unbounded: bool,
        opaque: bool,
        shared: &Shared<'_>,
        tile_bufs: &mut Vec<Buffer>,
    ) -> Result<(), PipelineError> {
        let mtl = self.device.device();
        let premultiplied = matches!(
            out,
            Target::Bgra8 {
                premultiplied: true,
                ..
            }
        );
        let box_aa = scene
            .layers
            .iter()
            .any(|l| l.flags & CompositeLayer::FLAG_BOX_AA != 0);
        // A layer mode beyond normal and screen, or a group or panel mode beyond normal (the kernel
        // without `BLENDS` closes every group and shot source-over).
        let blends = scene.layers.iter().any(|l| l.blend > Blend::Screen.code())
            || scene.groups.iter().any(|g| g.blend != Blend::Normal.code())
            || scene.shots.iter().any(|s| s.blend != Blend::Normal.code());
        // A colour matrix, a mask or a backdrop.
        let effects = scene
            .layers
            .iter()
            .any(|l| l.kind == CompositeLayer::BACKDROP)
            || scene
                .groups
                .iter()
                .any(|g| g.matrix_count > 0 || g.mask_tex != CompositeLayer::NO_MASK);
        // A projective box or clip.
        let perspective = scene
            .layers
            .iter()
            .any(|l| l.flags & CompositeLayer::FLAG_PERSPECTIVE != 0);
        let kernel = match out {
            Target::Bgra8 { .. } => Kernel::Bgra8,
            Target::Yuv { ten_bit: false, .. } => Kernel::Nv12,
            Target::Yuv { ten_bit: true, .. } => Kernel::P010,
        };
        let pipeline = pipelines.get(kernel, box_aa, blends, effects, perspective)?;
        // The layers each bin of tiles tests (`crate::bins`).
        let grid = pipeline.tile.grid(window.w, window.h, kernel.yuv());
        let mut bins = self.bins.lock().unwrap_or_else(PoisonError::into_inner);
        let panels: Vec<oxtrope_core::PanelTransform> = scene
            .shots
            .iter()
            .map(|s| oxtrope_core::PanelTransform {
                x: f64::from(s.x),
                y: f64::from(s.y),
                scale: f64::from(s.scale),
                opacity: f64::from(s.opacity),
                isolated: s.isolated != 0,
                blend: Blend::from_code(s.blend).unwrap_or_default(),
            })
            .collect();
        bins.fill_window(
            scene.layers,
            &panels,
            shared.painted,
            grid,
            shared.frame,
            [window.x, window.y],
        );
        let params = Params {
            n_layers: scene.layers.len() as u32,
            n_shots: scene.shots.len() as u32,
            width: window.w,
            height: window.h,
            frame_w: shared.frame[0],
            frame_h: shared.frame[1],
            origin_x: window.x,
            origin_y: window.y,
            unbounded: u32::from(unbounded),
            opaque: u32::from(opaque),
            premultiplied: u32::from(premultiplied),
            n_textures: shared.n_textures,
            n_stages: shared.n_stages,
            tile_w: pipeline.tile.w,
            tile_h: pipeline.tile.h,
            bins_x: grid.bins().0,
        };
        let layer_buf = new_buffer(mtl, scene.layers)?;
        let shot_buf = new_buffer(mtl, scene.shots)?;
        let group_buf = new_buffer(mtl, scene.groups)?;
        // No matrices (every frame without effects): `setBytes` of one zero matrix, no buffer.
        let matrix_buf = if scene.matrices.is_empty() {
            None
        } else {
            Some(new_buffer(mtl, scene.matrices)?)
        };
        let (tile_buf, tile_offsets) = self.tile_buffers.write(mtl, &bins)?;
        drop(bins);
        // The intermediates the pass reads (its layers' textures and masks, its groups' masks).
        let (lo, hi) = (shared.n_input, shared.n_textures);
        let mut reads: Vec<u32> = scene
            .layers
            .iter()
            .filter(|l| l.kind == CompositeLayer::RGBA || l.kind == CompositeLayer::BACKDROP)
            .flat_map(|l| [l.tex_idx_0, l.mask_tex_idx])
            .chain(scene.groups.iter().map(|g| g.mask_tex))
            .filter(|&t| t >= lo && t < hi)
            .collect();
        reads.sort_unstable();
        reads.dedup();

        let enc = command
            .computeCommandEncoder()
            .ok_or_else(|| gpu_error("compositor: no compute encoder"))?;
        enc.setComputePipelineState(&pipeline.state);
        // SAFETY: every index is a `[[texture(n)]]`/`[[buffer(n)]]` of `composite` (texture 0,
        // the BGRA8 target or an RGBA16F intermediate, `width × height` of the window) or
        // `composite_nv12` (textures 0 and 1, the Y and CbCr planes of the frame: R8/RG8, or R16/RG16 with
        // `TEN_BIT`), and the
        // buffers hold the types the kernel reads there: `Params`, `n_layers` `CompositeLayer`s
        // (static_assert on the 148-byte layout), `n_shots` `Shot`s, the 44-byte groups every
        // `group`/`parent` index points into, one `MTLResourceID` per texture index (the
        // intermediates after the input's, the stage slots after the `n_textures`), the
        // `CompositeClip`s (48 bytes) every clip range points into, one 32-byte `StageGrade` per
        // stage frame a `Stage3D` index points into, two plane textures per clip frame after the
        // stage textures (all checked by `validate` and built by the planner), the bins' offsets
        // (one per bin plus one) and entries (32-byte `BinEntry`s, each with a layer index, each
        // bin's range inside the list), and 20 floats per colour matrix a group's range points
        // into. `setBytes` copies `params` now.
        unsafe {
            match out {
                Target::Bgra8 { texture, .. } => enc.setTexture_atIndex(Some(texture), 0),
                Target::Yuv { luma, chroma, .. } => {
                    enc.setTexture_atIndex(Some(luma), 0);
                    enc.setTexture_atIndex(Some(chroma), 1);
                }
            }
            enc.setBytes_length_atIndex(
                NonNull::from(&params).cast::<c_void>(),
                size_of::<Params>(),
                0,
            );
            enc.setBuffer_offset_atIndex(Some(&layer_buf), 0, 1);
            enc.setBuffer_offset_atIndex(Some(&shot_buf), 0, 2);
            enc.setBuffer_offset_atIndex(Some(&group_buf), 0, 3);
            enc.setBuffer_offset_atIndex(Some(&shared.tex_buf), 0, 4);
            enc.setBuffer_offset_atIndex(Some(&shared.clip_buf), 0, 5);
            enc.setBuffer_offset_atIndex(Some(&shared.grade_buf), 0, 6);
            for (k, offset) in tile_offsets.into_iter().enumerate() {
                enc.setBuffer_offset_atIndex(Some(&tile_buf), offset, 7 + k);
            }
            match &matrix_buf {
                Some(b) => enc.setBuffer_offset_atIndex(Some(b), 0, 9),
                None => {
                    let none = [0.0f32; 20];
                    enc.setBytes_length_atIndex(
                        NonNull::from(&none).cast::<c_void>(),
                        size_of_val(&none),
                        9,
                    );
                }
            }
        }
        // The argument buffer references the textures by ID: make them resident.
        for t in shared.textures {
            enc.useResource_usage(ProtocolObject::from_ref(&**t), MTLResourceUsage::Read);
        }
        for &k in &reads {
            let t = &shared.inter[(k - lo) as usize];
            enc.useResource_usage(ProtocolObject::from_ref(&**t), MTLResourceUsage::Read);
        }
        for (t, _) in shared.stages {
            enc.useResource_usage(ProtocolObject::from_ref(*t), MTLResourceUsage::Read);
        }
        for t in shared.sources {
            enc.useResource_usage(
                ProtocolObject::from_ref(&*t.texture),
                MTLResourceUsage::Read,
            );
        }
        // One threadgroup per tile, its threads one tile's pixels.
        let tile = pipeline.tile;
        let (tiles_x, tiles_y) = grid.tiles();
        enc.dispatchThreadgroups_threadsPerThreadgroup(
            MTLSize {
                width: tiles_x as usize,
                height: tiles_y as usize,
                depth: 1,
            },
            MTLSize {
                width: tile.w as usize,
                height: tile.h as usize,
                depth: 1,
            },
        );
        enc.endEncoding();
        tile_bufs.push(tile_buf);
        Ok(())
    }

    /// After the completed handler: the command buffer's status (an error is code 3).
    fn check(&self, command: &ProtocolObject<dyn MTLCommandBuffer>) -> Result<(), PipelineError> {
        if command.status() != MTLCommandBufferStatus::Completed {
            let why = command.error().map_or_else(
                || "unknown".to_owned(),
                |e| e.localizedDescription().to_string(),
            );
            return Err(gpu_error(format!("compositor command buffer: {why}")));
        }
        #[cfg(test)]
        {
            // SAFETY: `GPUStartTime`/`GPUEndTime` take no arguments and return a `CFTimeInterval`
            // (`f64`); the command buffer has completed.
            let (start, end): (f64, f64) = unsafe {
                (
                    objc2::msg_send![command, GPUStartTime],
                    objc2::msg_send![command, GPUEndTime],
                )
            };
            self.last_gpu_seconds.store(
                (end - start).to_bits(),
                std::sync::atomic::Ordering::Relaxed,
            );
        }
        Ok(())
    }
}

/// A committed frame of [`Compositor::composite_begin`]: its command buffer and the
/// `CVMetalTexture`s over the pool buffer, held until the GPU completed it.
pub struct InFlightComposite {
    command: Retained<ProtocolObject<dyn MTLCommandBuffer>>,
    _targets: Vec<pool::Target>,
}

impl std::fmt::Debug for InFlightComposite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("InFlightComposite")
    }
}

/// A stage frame's slot texture and its `ready` event.
type StageSlot<'s> = (
    &'s ProtocolObject<dyn MTLTexture>,
    &'s ProtocolObject<dyn objc2_metal::MTLSharedEvent>,
);

/// What one pass of the kernel composites (`crate::effects::Scene` in the kernel's types).
struct PassScene<'s> {
    layers: &'s [CompositeLayer],
    groups: &'s [KGroup],
    shots: &'s [Shot],
    matrices: &'s [[f32; 20]],
}

/// What every pass of a frame binds: the argument buffer of texture IDs (the input's textures, the
/// intermediates, the stage slots, the clip frames' planes), the clips, the grades, and the
/// textures to make resident.
struct Shared<'s> {
    tex_buf: Buffer,
    clip_buf: Buffer,
    grade_buf: Buffer,
    /// The input's textures; the intermediates follow them, `n_textures` in all.
    n_input: u32,
    n_textures: u32,
    n_stages: u32,
    textures: &'s [Retained<ProtocolObject<dyn MTLTexture>>],
    inter: &'s [effects::Texture],
    /// The marks of the input's textures.
    painted: &'s [Option<&'s Painted>],
    stages: &'s [StageSlot<'s>],
    sources: &'s [pool::Target],
    /// The frame in output px.
    frame: [u32; 2],
}

/// Where a frame is written: a `BGRA8Unorm` texture, or the two planes of a `420v` buffer
/// (`R8Unorm`, `RG8Unorm`) or, `ten_bit`, of an `x420` one (`R16Unorm`, `RG16Unorm`).
#[derive(Clone, Copy)]
enum Target<'a> {
    Bgra8 {
        texture: &'a ProtocolObject<dyn MTLTexture>,
        premultiplied: bool,
    },
    Yuv {
        luma: &'a ProtocolObject<dyn MTLTexture>,
        chroma: &'a ProtocolObject<dyn MTLTexture>,
        ten_bit: bool,
    },
}

/// The GPU wait limit of the test entry [`Compositor::composite_into`] (the pipeline passes its
/// `gpu_wait_ms`).
pub const TEST_GPU_WAIT: Duration = Duration::from_secs(10);

/// Runs `f` under `objc2::exception::catch`: an `NSException` thrown by a Metal call becomes
/// `PipelineError::Gpu` instead of unwinding through Rust.
fn catch_objc<T>(
    what: &str,
    f: impl FnOnce() -> Result<T, PipelineError>,
) -> Result<T, PipelineError> {
    objc2::exception::catch(AssertUnwindSafe(f))
        .map_err(|e| gpu_error(format!("{what}: Objective-C exception {e:?}")))?
}

fn region(width: u32, height: u32) -> MTLRegion {
    MTLRegion {
        origin: MTLOrigin { x: 0, y: 0, z: 0 },
        size: MTLSize {
            width: width as usize,
            height: height as usize,
            depth: 1,
        },
    }
}

fn new_texture(
    device: &ProtocolObject<dyn MTLDevice>,
    format: MTLPixelFormat,
    width: u32,
    height: u32,
    write: bool,
) -> Option<Retained<ProtocolObject<dyn MTLTexture>>> {
    // SAFETY: a plain 2D descriptor with a valid format and sizes in 1..=16384 (`validate`).
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            format,
            width as usize,
            height as usize,
            false,
        )
    };
    desc.setStorageMode(MTLStorageMode::Shared);
    desc.setUsage(if write {
        MTLTextureUsage::ShaderRead | MTLTextureUsage::ShaderWrite
    } else {
        MTLTextureUsage::ShaderRead
    });
    device.newTextureWithDescriptor(&desc)
}

/// An RGBA8 texture drawn in place on a raster's pages, without a copy: an `MTLBuffer` over the whole
/// pages (page-aligned, whole pages, as `newBufferWithBytesNoCopy` needs) and a texture on it with rows of
/// `4 · width` bytes, which must be a multiple of `row_align` (the raster cache pads its rows to it). The
/// buffer's deallocator holds a clone of the `Arc` until Metal frees the buffer, so the pages outlive
/// every GPU read, also past a caller's GPU timeout; the texture holds its buffer.
pub(super) fn page_texture(
    device: &ProtocolObject<dyn MTLDevice>,
    t: &TexturePixels<'_>,
    pages: &Arc<PageBuffer>,
    row_align: usize,
) -> Result<Retained<ProtocolObject<dyn MTLTexture>>, PipelineError> {
    let row = t.width as usize * 4;
    if row_align == 0 || !row.is_multiple_of(row_align) {
        // The raster cache pads its rows to the alignment: another row is a bug (code 6).
        return Err(PipelineError::internal(format!(
            "raster rows of {row} B are not a multiple of the {row_align} B texture alignment"
        )));
    }
    let whole = pages.whole();
    let held = std::cell::Cell::new(Some(Arc::clone(pages)));
    // No panic leaves an FFI callback.
    let release = RcBlock::new(move |_: NonNull<c_void>, _: usize| {
        let _ = oxtrope_core::catch_panic(|| drop(held.take()));
    });
    // SAFETY: `whole` is page-aligned and whole pages (`PageBuffer`), and it stays allocated while
    // the buffer lives: the deallocator block, which Metal copies and calls once when it frees the
    // buffer (on any thread: the `Arc` of a `Send + Sync` buffer), holds a clone of its `Arc`. The
    // pixels never change once rasterized, so the GPU and the CPU never write them at the same
    // time.
    let buffer = unsafe {
        device.newBufferWithBytesNoCopy_length_options_deallocator(
            NonNull::new(whole.as_ptr().cast_mut().cast::<c_void>()).expect("slice pointer"),
            whole.len(),
            MTLResourceOptions::StorageModeShared,
            Some(&release),
        )
    }
    .ok_or_else(|| gpu_error("a buffer on the raster's pages: allocation failed"))?;
    // SAFETY: a plain 2D descriptor with a valid format and sizes in 1..=16384 (`validate`).
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            MTLPixelFormat::RGBA8Unorm,
            t.width as usize,
            t.height as usize,
            false,
        )
    };
    desc.setStorageMode(MTLStorageMode::Shared);
    desc.setUsage(MTLTextureUsage::ShaderRead);
    buffer
        .newTextureWithDescriptor_offset_bytesPerRow(&desc, 0, row)
        .ok_or_else(|| gpu_error("a texture on the raster's pages: allocation failed"))
}

/// A texture on a raster's pages ([`page_texture`]), kept across the frames that draw the raster.
#[derive(Debug)]
struct PageTexture {
    pages: Arc<PageBuffer>,
    width: u32,
    height: u32,
    texture: Retained<ProtocolObject<dyn MTLTexture>>,
}

impl PageTexture {
    /// The `Arc`s of the pages the compositor holds itself: this one and the buffer
    /// deallocator's (the buffer lives while the texture does).
    const OWN_REFS: usize = 2;
}

impl Compositor {
    /// The texture of input texture `i`, a raster on `pages`: the one kept for that raster, or a
    /// new one, kept until the raster goes ([`Self::release_page_textures`]).
    fn page_texture(
        &self,
        i: usize,
        t: &TexturePixels<'_>,
        pages: &Arc<PageBuffer>,
    ) -> Result<Retained<ProtocolObject<dyn MTLTexture>>, PipelineError> {
        let mut held = self
            .page_textures
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(k) = held
            .iter()
            .find(|k| Arc::ptr_eq(&k.pages, pages) && (k.width, k.height) == (t.width, t.height))
        {
            return Ok(k.texture.clone());
        }
        let texture =
            page_texture(self.device.device(), t, pages, self.row_align).map_err(|e| match e {
                PipelineError::Internal { .. } => e,
                e => gpu_error(format!("texture {i}: {e}")),
            })?;
        held.push(PageTexture {
            pages: Arc::clone(pages),
            width: t.width,
            height: t.height,
            texture: texture.clone(),
        });
        Ok(texture)
    }
}

/// The buffers of the tiles' data: per frame one shared-storage buffer with the bins' offsets and
/// their lists of [`BinEntry`]s, each at a 256-byte offset. A frame takes a free buffer that holds
/// its data, or a new one, and its completed handler gives it back, so the CPU never writes a
/// buffer the GPU may still read.
#[derive(Debug, Default)]
struct TileBuffers {
    free: Arc<Mutex<Vec<Buffer>>>,
}

impl TileBuffers {
    /// A buffer with the frame's tile data and the offsets of its two parts (buffers 7 and 8).
    fn write(
        &self,
        device: &ProtocolObject<dyn MTLDevice>,
        bins: &Bins,
    ) -> Result<(Buffer, [usize; 2]), PipelineError> {
        // Each part at least 32 bytes: Metal validation checks a bound buffer holds its type.
        let part = |bytes: usize| bytes.max(32).next_multiple_of(256);
        let entries_at = part(4 * bins.starts.len());
        let len = entries_at + part(size_of::<BinEntry>() * bins.entries.len());
        let buffer = {
            let mut free = self.free.lock().unwrap_or_else(PoisonError::into_inner);
            match free.iter().position(|b| b.length() >= len) {
                Some(k) => free.swap_remove(k),
                None => {
                    drop(free);
                    device
                        .newBufferWithLength_options(
                            len.next_power_of_two().max(16384),
                            MTLResourceOptions::StorageModeShared,
                        )
                        .ok_or_else(|| gpu_error("buffer allocation failed"))?
                }
            }
        };
        let base = buffer.contents().cast::<u8>();
        // SAFETY: the buffer holds `len` bytes (shared storage, CPU-visible) and no frame in flight
        // reads it (a free buffer's frame completed; a new one has none). The parts are disjoint
        // and 256-byte aligned within a page-aligned allocation, so each write is aligned.
        unsafe {
            std::ptr::copy_nonoverlapping(
                bins.starts.as_ptr(),
                base.cast::<u32>().as_ptr(),
                bins.starts.len(),
            );
            std::ptr::copy_nonoverlapping(
                bins.entries.as_ptr(),
                base.add(entries_at).cast::<BinEntry>().as_ptr(),
                bins.entries.len(),
            );
        }
        Ok((buffer, [0, entries_at]))
    }
}

/// A shared-storage buffer with a copy of `items`. An empty list binds a zeroed buffer of one
/// element (at least 16 bytes): the kernel never reads it, but Metal validation checks that a
/// bound buffer holds the argument's type.
fn new_buffer<T: Copy>(
    device: &ProtocolObject<dyn MTLDevice>,
    items: &[T],
) -> Result<Retained<ProtocolObject<dyn MTLBuffer>>, PipelineError> {
    let bytes = size_of_val(items);
    if bytes == 0 {
        // Shared-storage buffers start zeroed.
        return device
            .newBufferWithLength_options(
                size_of::<T>().max(16),
                MTLResourceOptions::StorageModeShared,
            )
            .ok_or_else(|| gpu_error("buffer allocation failed"));
    }
    // SAFETY: `items` holds `bytes` readable bytes, which Metal copies before returning.
    unsafe {
        device.newBufferWithBytes_length_options(
            NonNull::new(items.as_ptr().cast_mut().cast::<c_void>()).expect("slice pointer"),
            bytes,
            MTLResourceOptions::StorageModeShared,
        )
    }
    .ok_or_else(|| gpu_error("buffer allocation failed"))
}

const _: () = assert!(size_of::<CompositeLayer>() == 148);
const _: () = assert!(size_of::<StageGrade>() == 32);
const _: () = assert!(size_of::<oxtrope_core::CompositeClip>() == 48);
