//! The GPU side of group masks, filters and backdrop blur: the pool of intermediate textures and the
//! filter passes. The planning is neutral (`crate::effects`); the kernel's passes over a subtree are
//! `Compositor::encode_pass`.

use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_foundation::NSString;
use objc2_metal::{
    MTLCommandBuffer, MTLComputeCommandEncoder, MTLComputePipelineState, MTLDevice, MTLLibrary,
    MTLPixelFormat, MTLSize, MTLStorageMode, MTLTexture, MTLTextureDescriptor, MTLTextureUsage,
};
use oxtrope_core::PipelineError;

use super::{gpu_error, new_buffer};
use crate::effects::{BlurMode, Region, ScaleParams, TexSize, gaussian};

pub(super) type Texture = Retained<ProtocolObject<dyn MTLTexture>>;
type State = Retained<ProtocolObject<dyn MTLComputePipelineState>>;
pub(super) type Encoder = Retained<ProtocolObject<dyn MTLComputeCommandEncoder>>;

/// The intermediate textures of the group effects (RGBA16F, or R16F for a drop shadow's alpha;
/// private storage, read and written by the GPU only), in sides of whole
/// [`crate::effects::BUCKET`]s: a frame
/// takes one per size it needs from the free list or allocates it, and its completed handler
/// gives them back. A texture no frame took for [`IDLE_FRAMES`] frames is released, frames
/// without effects counting too ([`EffectTextures::tick`]), so the pool holds about what the
/// recent frames used. They are Metal allocations of the session's device, so
/// `MTLDevice.currentAllocatedSize` counts them (`gpu_allocated`).
#[derive(Debug, Default)]
pub(super) struct EffectTextures {
    pool: Arc<Pool>,
    /// Textures allocated so far (tests: reuse).
    #[cfg(test)]
    allocated: std::sync::atomic::AtomicUsize,
}

#[derive(Debug, Default)]
pub(super) struct Pool {
    free: Mutex<Free>,
    /// The free list may hold a texture: a frame without effects skips the lock otherwise.
    held: AtomicBool,
}

#[derive(Debug, Default)]
struct Free {
    /// The frames so far.
    epoch: u64,
    /// Free textures, with the epoch they came back in.
    list: Vec<(u64, TexSize, Texture)>,
}

/// After how many frames that did not take it a texture is released.
const IDLE_FRAMES: u64 = 2;

impl Free {
    /// One more frame: the textures idle for [`IDLE_FRAMES`] frames go.
    fn advance(&mut self) {
        self.epoch += 1;
        let epoch = self.epoch;
        self.list.retain(|(e, _, _)| e + IDLE_FRAMES > epoch);
    }
}

impl EffectTextures {
    /// Textures of `sizes` for one frame (one frame more for the pool's idle count).
    pub(super) fn take(
        &self,
        device: &ProtocolObject<dyn MTLDevice>,
        sizes: &[TexSize],
    ) -> Result<Vec<(TexSize, Texture)>, PipelineError> {
        let mut free = self
            .pool
            .free
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        free.advance();
        let mut out = Vec::with_capacity(sizes.len());
        for &size in sizes {
            let found = free.list.iter().position(|(_, s, _)| *s == size);
            let texture = match found {
                Some(k) => free.list.swap_remove(k).2,
                None => {
                    #[cfg(test)]
                    self.allocated
                        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    new_effect_texture(device, size)?
                }
            };
            out.push((size, texture));
        }
        Ok(out)
    }

    /// A frame without effects: one frame more for the pool's idle count; without a pooled
    /// texture, one atomic load.
    pub(super) fn tick(&self) {
        if !self.pool.held.load(Ordering::Acquire) {
            return;
        }
        let mut free = self
            .pool
            .free
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        free.advance();
        if free.list.is_empty() {
            self.pool.held.store(false, Ordering::Release);
        }
    }

    /// The pool the frames' completed handlers give their textures back to.
    pub(super) fn returns(&self) -> Arc<Pool> {
        Arc::clone(&self.pool)
    }

    /// The textures in the free list (tests).
    #[cfg(test)]
    pub(super) fn pooled(&self) -> usize {
        self.pool
            .free
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .list
            .len()
    }

    /// The textures allocated so far (tests).
    #[cfg(test)]
    pub(super) fn allocated(&self) -> usize {
        self.allocated.load(std::sync::atomic::Ordering::Relaxed)
    }
}

impl Pool {
    pub(super) fn give_back(&self, textures: Vec<(TexSize, Texture)>) {
        let mut free = self.free.lock().unwrap_or_else(PoisonError::into_inner);
        let epoch = free.epoch;
        free.list
            .extend(textures.into_iter().map(|(s, t)| (epoch, s, t)));
        // Under the lock, so a `tick` that empties the list does not clear it after this.
        self.held.store(!free.list.is_empty(), Ordering::Release);
    }
}

fn new_effect_texture(
    device: &ProtocolObject<dyn MTLDevice>,
    size: TexSize,
) -> Result<Texture, PipelineError> {
    let TexSize { w, h, alpha } = size;
    let format = if alpha {
        MTLPixelFormat::R16Float
    } else {
        MTLPixelFormat::RGBA16Float
    };
    // SAFETY: a plain 2D descriptor with a valid format and sizes in 1..=16384 (the planner's
    // buckets of its windows).
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            format, w as usize, h as usize, false,
        )
    };
    desc.setStorageMode(MTLStorageMode::Private);
    desc.setUsage(MTLTextureUsage::ShaderRead | MTLTextureUsage::ShaderWrite);
    device
        .newTextureWithDescriptor(&desc)
        .ok_or_else(|| gpu_error(format!("a {w}x{h} effect texture: allocation failed")))
}

/// The filter kernels (`blur`, `matrix_filter`, `drop_shadow` in `composite.metal`), each
/// compiled on the first frame that needs it.
#[derive(Debug)]
pub(super) struct Filters {
    library: Retained<ProtocolObject<dyn MTLLibrary>>,
    scale: OnceLock<State>,
    blur: OnceLock<State>,
    matrix: OnceLock<State>,
    shadow: OnceLock<State>,
}

/// `BlurParams` in `composite.metal`.
#[repr(C, align(16))]
struct BlurParams {
    radius: i32,
    horizontal: u32,
    clamp: u32,
    mode: u32,
    region: Region,
    size: [u32; 2],
    pad: [u32; 2],
}

/// `MatrixParams` in `composite.metal`.
#[repr(C, align(16))]
struct MatrixParams {
    m: [f32; 20],
    region: Region,
}

/// `ShadowParams` in `composite.metal`.
#[repr(C, align(16))]
struct ShadowParams {
    offset: [f32; 2],
    size: [u32; 2],
    color: [f32; 4],
    region: Region,
    red: u32,
    pad: [u32; 3],
}

const _: () = assert!(size_of::<ScaleParams>() == 48);
const _: () = assert!(size_of::<BlurParams>() == 48);
const _: () = assert!(size_of::<MatrixParams>() == 96);
const _: () = assert!(size_of::<ShadowParams>() == 64);

/// Threads per `blur` threadgroup along its axis (`BLUR_TILE` in `composite.metal`).
const BLUR_TILE: usize = 256;
/// The most weights `setBytes` takes (4 KiB); more go in a buffer.
const MAX_SET_BYTES_WEIGHTS: usize = 1024;

/// One filter pass.
pub(super) enum FilterPass<'a> {
    Scale {
        src: &'a Texture,
        dst: &'a Texture,
        params: ScaleParams,
    },
    Blur {
        src: &'a Texture,
        dst: &'a Texture,
        sigma: f32,
        horizontal: bool,
        clamp: bool,
        mode: BlurMode,
        size: [u32; 2],
        region: Region,
    },
    Matrix {
        src: &'a Texture,
        dst: &'a Texture,
        matrix: &'a [f32; 20],
        region: Region,
    },
    Shadow {
        content: &'a Texture,
        blurred: &'a Texture,
        dst: &'a Texture,
        offset: [f32; 2],
        color: [f32; 4],
        red: bool,
        size: [u32; 2],
        region: Region,
    },
}

impl Filters {
    pub(super) fn new(library: Retained<ProtocolObject<dyn MTLLibrary>>) -> Self {
        Self {
            library,
            scale: OnceLock::new(),
            blur: OnceLock::new(),
            matrix: OnceLock::new(),
            shadow: OnceLock::new(),
        }
    }

    /// The compositor's library (tests: `blur_direct`).
    #[cfg(test)]
    pub(super) fn library(&self) -> &ProtocolObject<dyn MTLLibrary> {
        &self.library
    }

    /// Whether each filter kernel was compiled (`blur`, `matrix_filter`, `drop_shadow`).
    #[cfg(test)]
    pub(super) fn compiled(&self) -> [bool; 3] {
        [&self.blur, &self.matrix, &self.shadow].map(|c| c.get().is_some())
    }

    fn state(&self, cell: &OnceLock<State>, name: &str) -> Result<State, PipelineError> {
        if let Some(s) = cell.get() {
            return Ok(s.clone());
        }
        let state = compile(&self.library, name)?;
        Ok(cell.get_or_init(move || state).clone())
    }

    /// A compute encoder for a run of consecutive filter passes.
    pub(super) fn encoder(
        command: &ProtocolObject<dyn MTLCommandBuffer>,
    ) -> Result<Encoder, PipelineError> {
        command
            .computeCommandEncoder()
            .ok_or_else(|| gpu_error("compositor: no compute encoder"))
    }

    /// Encodes one filter pass into `enc` (its dispatches run in order: a serial encoder).
    pub(super) fn encode(
        &self,
        enc: &ProtocolObject<dyn MTLComputeCommandEncoder>,
        pass: FilterPass<'_>,
    ) -> Result<(), PipelineError> {
        match pass {
            FilterPass::Scale { src, dst, params } => {
                let state = self.state(&self.scale, "blur_scale")?;
                enc.setComputePipelineState(&state);
                // SAFETY: the source and destination of blur_scale and its 48-byte parameters.
                unsafe {
                    enc.setTexture_atIndex(Some(src), 0);
                    enc.setTexture_atIndex(Some(dst), 1);
                    set_bytes(enc, &params, 0);
                }
                dispatch_region(enc, params.region);
                Ok(())
            }
            FilterPass::Blur {
                src,
                dst,
                sigma,
                horizontal,
                clamp,
                mode,
                size,
                region,
            } => {
                let state = self.state(&self.blur, "blur")?;
                encode_blur(
                    enc,
                    &state,
                    self.library.device().as_ref(),
                    [src, dst],
                    sigma,
                    horizontal,
                    clamp,
                    mode,
                    size,
                    region,
                )
            }
            FilterPass::Matrix {
                src,
                dst,
                matrix,
                region,
            } => {
                let state = self.state(&self.matrix, "matrix_filter")?;
                let params = MatrixParams { m: *matrix, region };
                enc.setComputePipelineState(&state);
                // SAFETY: `matrix_filter`'s textures (the window's texels in both) and its
                // `MatrixParams` (20 floats, then a 16-byte aligned uint4), copied now.
                unsafe {
                    enc.setTexture_atIndex(Some(src), 0);
                    enc.setTexture_atIndex(Some(dst), 1);
                    set_bytes(enc, &params, 0);
                }
                dispatch_region(enc, region);
                Ok(())
            }
            FilterPass::Shadow {
                content,
                blurred,
                dst,
                offset,
                color,
                red,
                size,
                region,
            } => {
                let state = self.state(&self.shadow, "drop_shadow")?;
                let params = ShadowParams {
                    offset,
                    size,
                    color,
                    region,
                    red: u32::from(red),
                    pad: [0; 3],
                };
                enc.setComputePipelineState(&state);
                // SAFETY: `drop_shadow`'s three textures and its `ShadowParams` (the Metal
                // layout: float2, uint2, float4, uint4, uint), copied now.
                unsafe {
                    enc.setTexture_atIndex(Some(content), 0);
                    enc.setTexture_atIndex(Some(blurred), 1);
                    enc.setTexture_atIndex(Some(dst), 2);
                    set_bytes(enc, &params, 0);
                }
                dispatch_region(enc, region);
                Ok(())
            }
        }
    }
}

/// A compute pipeline of the library's function `name`.
pub(super) fn compile(
    library: &ProtocolObject<dyn MTLLibrary>,
    name: &str,
) -> Result<State, PipelineError> {
    let function = library
        .newFunctionWithName(&NSString::from_str(name))
        .ok_or_else(|| gpu_error(format!("compositor kernel: no function {name}")))?;
    library
        .device()
        .newComputePipelineStateWithFunction_error(&function)
        .map_err(|e| gpu_error(format!("{name} pipeline: {}", e.localizedDescription())))
}

/// One axis of a Gaussian blur of `textures[0]` into `textures[1]` over `region`, by `state`
/// (`blur`, or the tests' unstaged reference): one threadgroup of [`BLUR_TILE`] threads per tile of
/// a row (column) of the region.
#[allow(clippy::too_many_arguments)]
pub(super) fn encode_blur(
    enc: &ProtocolObject<dyn MTLComputeCommandEncoder>,
    state: &ProtocolObject<dyn MTLComputePipelineState>,
    device: &ProtocolObject<dyn MTLDevice>,
    textures: [&Texture; 2],
    sigma: f32,
    horizontal: bool,
    clamp: bool,
    mode: BlurMode,
    size: [u32; 2],
    region: Region,
) -> Result<(), PipelineError> {
    let (along, across) = if horizontal {
        (
            region[2].saturating_sub(region[0]),
            region[3].saturating_sub(region[1]),
        )
    } else {
        (
            region[3].saturating_sub(region[1]),
            region[2].saturating_sub(region[0]),
        )
    };
    if along == 0 || across == 0 {
        return Ok(());
    }
    let weights = gaussian(sigma);
    let params = BlurParams {
        radius: (weights.len() - 1) as i32,
        horizontal: u32::from(horizontal),
        clamp: u32::from(clamp),
        mode: mode as u32,
        region,
        size,
        pad: [0; 2],
    };
    enc.setComputePipelineState(state);
    // SAFETY: textures 0 and 1 and buffers 0 and 1 are `blur`'s: the source and destination
    // (holding the window's `size` texels), `BlurParams` (copied now) and `radius + 1` weights
    // (copied now, or a buffer the encoder retains).
    unsafe {
        enc.setTexture_atIndex(Some(textures[0]), 0);
        enc.setTexture_atIndex(Some(textures[1]), 1);
        set_bytes(enc, &params, 0);
        if weights.len() <= MAX_SET_BYTES_WEIGHTS {
            enc.setBytes_length_atIndex(
                NonNull::new(weights.as_ptr().cast_mut().cast::<c_void>()).expect("vec pointer"),
                size_of_val(weights.as_slice()),
                1,
            );
        } else {
            let buf = new_buffer(device, &weights)?;
            enc.setBuffer_offset_atIndex(Some(&buf), 0, 1);
        }
    }
    enc.dispatchThreadgroups_threadsPerThreadgroup(
        MTLSize {
            width: (along as usize).div_ceil(BLUR_TILE),
            height: across as usize,
            depth: 1,
        },
        MTLSize {
            width: BLUR_TILE,
            height: 1,
            depth: 1,
        },
    );
    Ok(())
}

/// `setBytes` of one value at buffer `index`.
///
/// # Safety
/// `T` is the layout the bound function reads at `index`.
unsafe fn set_bytes<T>(enc: &ProtocolObject<dyn MTLComputeCommandEncoder>, v: &T, index: usize) {
    // SAFETY: `v` is `size_of::<T>()` readable bytes, which Metal copies now.
    unsafe {
        enc.setBytes_length_atIndex(NonNull::from(v).cast::<c_void>(), size_of::<T>(), index);
    }
}

/// One thread per texel of `region`, in 16 × 16 threadgroups (the kernels skip the texels past
/// it); nothing for an empty region.
fn dispatch_region(enc: &ProtocolObject<dyn MTLComputeCommandEncoder>, region: Region) {
    let (w, h) = (
        region[2].saturating_sub(region[0]) as usize,
        region[3].saturating_sub(region[1]) as usize,
    );
    if w == 0 || h == 0 {
        return;
    }
    enc.dispatchThreadgroups_threadsPerThreadgroup(
        MTLSize {
            width: w.div_ceil(16),
            height: h.div_ceil(16),
            depth: 1,
        },
        MTLSize {
            width: 16,
            height: 16,
            depth: 1,
        },
    );
}
