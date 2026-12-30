//! The compositor's output pool and the target textures over its buffers (`CVMetalTextureCache`,
//! `MTLTextureUsageShaderRead | ShaderWrite`).

use std::ptr::{NonNull, null_mut};

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_video::{
    CVAttachmentMode, CVMetalTexture, CVMetalTextureCache, CVMetalTextureGetTexture, CVPixelBuffer,
    CVPixelBufferGetHeightOfPlane, CVPixelBufferGetWidthOfPlane, CVPixelBufferPool,
    kCVImageBufferChromaLocation_Left, kCVImageBufferChromaLocationTopFieldKey,
    kCVImageBufferColorPrimaries_ITU_R_709_2, kCVImageBufferColorPrimariesKey,
    kCVImageBufferTransferFunction_ITU_R_709_2, kCVImageBufferTransferFunctionKey,
    kCVImageBufferYCbCrMatrix_ITU_R_709_2, kCVImageBufferYCbCrMatrixKey, kCVMetalTextureUsage,
    kCVPixelBufferHeightKey, kCVPixelBufferIOSurfacePropertiesKey,
    kCVPixelBufferMetalCompatibilityKey, kCVPixelBufferPixelFormatTypeKey,
    kCVPixelBufferPoolAllocationThresholdKey, kCVPixelBufferPoolMinimumBufferCountKey,
    kCVPixelBufferWidthKey, kCVPixelFormatType_32BGRA,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange, kCVReturnSuccess,
    kCVReturnWouldExceedAllocationThreshold,
};
use objc2_metal::{MTLPixelFormat, MTLTexture, MTLTextureUsage};
use oxtrope_core::macos::send::{GpuDevice, PixelBuffer};
use oxtrope_core::{FrameBuffer, OutputTarget, PipelineConfig, PipelineError};

use super::gpu_error;

fn number(v: i32) -> CFRetained<CFNumber> {
    CFNumber::new_i32(v)
}

/// The `CVPixelBufferPool` of one session's output size and target: `32BGRA` (`Bgra8`), `420v` (`Nv12Bt709VideoRange`) or `x420`
/// (`P010Bt709VideoRange`, HEVC 10-bit), with `kCVPixelBufferIOSurfacePropertiesKey = {}` and
/// `kCVPixelBufferMetalCompatibilityKey = true`, at least `pool_min_buffers` and at most `pool_max_buffers` buffers. Every
/// `420v` and `x420` buffer carries the BT.709 attachments (`kCVAttachmentMode_ShouldPropagate`), and never
/// `kCVImageBufferGammaLevelKey` or `kCVImageBufferICCProfileKey`.
#[derive(Debug)]
pub struct OutputPool {
    pool: CFRetained<CVPixelBufferPool>,
    aux: CFRetained<CFDictionary<CFString, CFType>>,
    width: u32,
    height: u32,
    video: bool,
}

// SAFETY: `CVPixelBufferPool` is documented thread-safe for buffer creation (its retain/release and
// `CVPixelBufferPoolCreatePixelBuffer` may be called from any thread). The aux attribute dictionary
// is immutable.
unsafe impl Send for OutputPool {}

impl OutputPool {
    /// A pool for `target`: `32BGRA`, `420v`, or `x420` (`P010Bt709VideoRange`, HEVC 10-bit).
    pub fn new(
        width: u32,
        height: u32,
        target: OutputTarget,
        config: &PipelineConfig,
    ) -> Result<Self, PipelineError> {
        let (Ok(w), Ok(h)) = (i32::try_from(width), i32::try_from(height)) else {
            return Err(PipelineError::usage(format!(
                "output size {width}x{height}"
            )));
        };
        let (format, video) = match target {
            OutputTarget::Bgra8 { .. } => (kCVPixelFormatType_32BGRA, false),
            OutputTarget::Nv12Bt709VideoRange => {
                (kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, true)
            }
            OutputTarget::P010Bt709VideoRange => {
                (kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange, true)
            }
        };
        let io_surface: CFRetained<CFDictionary<CFString, CFType>> = CFDictionary::empty();
        let yes = number(1);
        let format = number(format as i32);
        let (w, h) = (number(w), number(h));
        // SAFETY: the keys are CoreVideo's own `CFString` constants.
        let keys: [&CFString; 5] = unsafe {
            [
                kCVPixelBufferPixelFormatTypeKey,
                kCVPixelBufferWidthKey,
                kCVPixelBufferHeightKey,
                kCVPixelBufferIOSurfacePropertiesKey,
                kCVPixelBufferMetalCompatibilityKey,
            ]
        };
        let values: [&CFType; 5] = [
            format.as_ref(),
            w.as_ref(),
            h.as_ref(),
            io_surface.as_ref(),
            yes.as_ref(),
        ];
        let buffer_attrs = CFDictionary::<CFString, CFType>::from_slices(&keys, &values);
        let min = number(i32::from(config.pool_min_buffers));
        // SAFETY: CoreVideo's own key constant.
        let pool_attrs = CFDictionary::<CFString, CFType>::from_slices(
            &[unsafe { kCVPixelBufferPoolMinimumBufferCountKey }],
            &[min.as_ref()],
        );
        let max = number(i32::from(config.pool_max_buffers));
        // SAFETY: CoreVideo's own key constant.
        let aux = CFDictionary::<CFString, CFType>::from_slices(
            &[unsafe { kCVPixelBufferPoolAllocationThresholdKey }],
            &[max.as_ref()],
        );
        let mut out: *mut CVPixelBufferPool = null_mut();
        // SAFETY: both dictionaries map `CFString` keys to the value types CoreVideo documents for
        // them, and `out` is a valid pointer to a pool pointer.
        let status = unsafe {
            CVPixelBufferPool::create(
                None,
                Some(pool_attrs.as_opaque()),
                Some(buffer_attrs.as_opaque()),
                NonNull::from(&mut out),
            )
        };
        let pool = NonNull::new(out)
            .filter(|_| status == kCVReturnSuccess)
            .ok_or_else(|| gpu_error(format!("CVPixelBufferPoolCreate: CVReturn {status}")))?;
        Ok(Self {
            // SAFETY: a `Create` function returns a +1 reference.
            pool: unsafe { CFRetained::from_raw(pool) },
            aux,
            width,
            height,
            video,
        })
    }

    /// A free buffer of the pool. More than `pool_max_buffers` in use is an engine invariant
    /// (backpressure keeps the pipeline below it): code 6.
    pub fn get(&self) -> Result<FrameBuffer, PipelineError> {
        let mut out: *mut CVPixelBuffer = null_mut();
        // SAFETY: the aux dictionary holds the allocation threshold as a `CFNumber`, and `out` is a
        // valid pointer to a pixel buffer pointer.
        let status = unsafe {
            CVPixelBufferPool::create_pixel_buffer_with_aux_attributes(
                None,
                &self.pool,
                Some(self.aux.as_opaque()),
                NonNull::from(&mut out),
            )
        };
        if status == kCVReturnWouldExceedAllocationThreshold {
            return Err(PipelineError::internal(format!(
                "the output pool of {}x{} is exhausted",
                self.width, self.height
            )));
        }
        let buffer = NonNull::new(out)
            .filter(|_| status == kCVReturnSuccess)
            .ok_or_else(|| {
                gpu_error(format!(
                    "CVPixelBufferPoolCreatePixelBuffer: CVReturn {status}"
                ))
            })?;
        // SAFETY: a `Create` function returns a +1 reference.
        let buffer = unsafe { CFRetained::from_raw(buffer) };
        if self.video {
            tag_bt709(&buffer);
        }
        FrameBuffer::from_pixel_buffer(PixelBuffer::new(buffer))
    }
}

/// The BT.709 attachments on a `420v` or `x420` buffer, `kCVAttachmentMode_ShouldPropagate`: primaries,
/// transfer function and Y'CbCr matrix `ITU_R_709_2`, chroma location `Left` (where the kernel's filter
/// puts it). Set on every buffer the pool hands out (a recycled buffer keeps them).
fn tag_bt709(buffer: &CVPixelBuffer) {
    // SAFETY: CoreVideo's own key and value constants, each value a `CFString` as its key takes.
    let pairs: [(&CFString, &CFString); 4] = unsafe {
        [
            (
                kCVImageBufferColorPrimariesKey,
                kCVImageBufferColorPrimaries_ITU_R_709_2,
            ),
            (
                kCVImageBufferTransferFunctionKey,
                kCVImageBufferTransferFunction_ITU_R_709_2,
            ),
            (
                kCVImageBufferYCbCrMatrixKey,
                kCVImageBufferYCbCrMatrix_ITU_R_709_2,
            ),
            (
                kCVImageBufferChromaLocationTopFieldKey,
                kCVImageBufferChromaLocation_Left,
            ),
        ]
    };
    for (key, value) in pairs {
        // SAFETY: a valid buffer; the value has the type CoreVideo documents for the key.
        unsafe {
            buffer.set_attachment(key, value.as_ref(), CVAttachmentMode::ShouldPropagate);
        }
    }
}

/// The `CVMetalTextureCache` of the compositor thread (never leaves it).
#[derive(Debug)]
pub(crate) struct TextureCache {
    cache: CFRetained<CVMetalTextureCache>,
    /// `kCVMetalTextureUsage = ShaderRead | ShaderWrite`.
    usage: CFRetained<CFDictionary<CFString, CFType>>,
    /// `kCVMetalTextureUsage = ShaderRead`: a plane of a decoded clip frame.
    read: CFRetained<CFDictionary<CFString, CFType>>,
}

/// A target texture over a pool buffer; the `CVMetalTexture` keeps the texture's backing alive
/// until the GPU work completes and this is dropped.
pub(crate) struct Target {
    pub texture: Retained<ProtocolObject<dyn MTLTexture>>,
    _cv: CFRetained<CVMetalTexture>,
}

impl TextureCache {
    pub fn new(device: &GpuDevice) -> Result<Self, PipelineError> {
        let mut out: *mut CVMetalTextureCache = null_mut();
        // SAFETY: a valid device and a valid pointer to a cache pointer; no attributes.
        let status = unsafe {
            CVMetalTextureCache::create(None, None, device.device(), None, NonNull::from(&mut out))
        };
        let cache = NonNull::new(out)
            .filter(|_| status == kCVReturnSuccess)
            .ok_or_else(|| gpu_error(format!("CVMetalTextureCacheCreate: CVReturn {status}")))?;
        let usage_of = |usage: MTLTextureUsage| {
            let n = number(usage.0 as i32);
            // SAFETY: CoreVideo's own key constant.
            CFDictionary::<CFString, CFType>::from_slices(
                &[unsafe { kCVMetalTextureUsage }],
                &[n.as_ref()],
            )
        };
        Ok(Self {
            // SAFETY: a `Create` function returns a +1 reference.
            cache: unsafe { CFRetained::from_raw(cache) },
            usage: usage_of(MTLTextureUsage::ShaderRead | MTLTextureUsage::ShaderWrite),
            read: usage_of(MTLTextureUsage::ShaderRead),
        })
    }

    /// The `ShaderRead` texture of `format` over plane `plane` of a decoded clip frame (an
    /// `IOSurface`-backed, Metal-compatible `420v`/`x420` buffer): `R8Unorm`/`RG8Unorm` (`420v`) or
    /// `R16Unorm`/`RG16Unorm` (`x420`).
    pub fn source(
        &self,
        buffer: &PixelBuffer,
        plane: usize,
        format: MTLPixelFormat,
    ) -> Result<Target, PipelineError> {
        self.texture(buffer, plane, format, &self.read)
    }

    /// The texture of `format` over plane `plane` of a pool buffer, `ShaderRead | ShaderWrite`:
    /// plane 0 `BGRA8Unorm` of `32BGRA`, or plane 0 `R8Unorm` (Y) and plane 1 `RG8Unorm` (CbCr)
    /// of `420v` (`R16Unorm`, `RG16Unorm` of `x420`).
    pub fn target(
        &self,
        buffer: &PixelBuffer,
        plane: usize,
        format: MTLPixelFormat,
    ) -> Result<Target, PipelineError> {
        self.texture(buffer, plane, format, &self.usage)
    }

    fn texture(
        &self,
        buffer: &PixelBuffer,
        plane: usize,
        format: MTLPixelFormat,
        usage: &CFDictionary<CFString, CFType>,
    ) -> Result<Target, PipelineError> {
        let pb = buffer.buffer();
        let (w, h) = if format == MTLPixelFormat::BGRA8Unorm {
            (buffer.width(), buffer.height())
        } else {
            (
                CVPixelBufferGetWidthOfPlane(pb, plane),
                CVPixelBufferGetHeightOfPlane(pb, plane),
            )
        };
        let mut out: *mut CVMetalTexture = null_mut();
        // SAFETY: a Metal-compatible IOSurface-backed buffer of the output pool (`OutputPool`) or
        // of the clip decoder, a plane it has with that plane's own size and a format of its sample
        // layout (the callers above), the usage as a `CFNumber`, and a valid pointer to a texture
        // pointer.
        let status = unsafe {
            CVMetalTextureCache::create_texture_from_image(
                None,
                &self.cache,
                pb,
                Some(usage.as_opaque()),
                format,
                w,
                h,
                plane,
                NonNull::from(&mut out),
            )
        };
        let cv = NonNull::new(out)
            .filter(|_| status == kCVReturnSuccess)
            .ok_or_else(|| {
                gpu_error(format!(
                    "CVMetalTextureCacheCreateTextureFromImage: CVReturn {status}"
                ))
            })?;
        // SAFETY: a `Create` function returns a +1 reference.
        let cv = unsafe { CFRetained::from_raw(cv) };
        let texture = CVMetalTextureGetTexture(&cv)
            .ok_or_else(|| gpu_error("CVMetalTextureGetTexture: no texture"))?;
        Ok(Target { texture, _cv: cv })
    }

    /// `CVMetalTextureCacheFlush` on the compositor thread, after a frame's textures go.
    pub fn flush(&self) {
        self.cache.flush(0);
    }
}
