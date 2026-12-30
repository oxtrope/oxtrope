//! The only `Send`/`Sync` newtypes around Apple objects.

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_core_foundation::CFRetained;
use objc2_core_media::CMSampleBuffer;
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferGetBaseAddress, CVPixelBufferGetBaseAddressOfPlane,
    CVPixelBufferGetBytesPerRow, CVPixelBufferGetBytesPerRowOfPlane, CVPixelBufferGetDataSize,
    CVPixelBufferGetHeight, CVPixelBufferGetHeightOfPlane, CVPixelBufferGetPixelFormatType,
    CVPixelBufferGetPlaneCount, CVPixelBufferGetWidth, CVPixelBufferIsPlanar,
    CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
    kCVReturnSuccess,
};
use objc2_metal::MTLDevice;

use crate::PipelineError;

/// The one shared `MTLDevice` of a GPU session: created by `platform::init()`, handed to the
/// factories of the objects assigned to threads.
#[derive(Debug, Clone)]
pub struct GpuDevice(Retained<ProtocolObject<dyn MTLDevice>>);

// SAFETY: `MTLDevice` is documented as thread-safe: its methods may be called from any thread,
// and the device has no thread affinity (Metal Programming Guide, "Thread safety").
unsafe impl Send for GpuDevice {}
// SAFETY: as above; `GpuDevice` gives out only `&ProtocolObject<dyn MTLDevice>`.
unsafe impl Sync for GpuDevice {}

impl GpuDevice {
    pub fn new(device: Retained<ProtocolObject<dyn MTLDevice>>) -> Self {
        Self(device)
    }

    pub fn device(&self) -> &ProtocolObject<dyn MTLDevice> {
        &self.0
    }
}

/// A `CVPixelBuffer` of the compositor's output pool: `Send`, handed from the `compositor` thread
/// to `encode` inside a `FrameBuffer`.
#[derive(Debug)]
pub struct PixelBuffer(CFRetained<CVPixelBuffer>);

// SAFETY: a `CVPixelBuffer` is a reference-counted CoreFoundation object; its retain/release are
// thread-safe, and Oxtrope uses one from one thread at a time (the compositor writes it through
// the GPU and waits, then moves it to `encode`, which only reads it under a base-address lock).
unsafe impl Send for PixelBuffer {}

impl PixelBuffer {
    pub fn new(buffer: CFRetained<CVPixelBuffer>) -> Self {
        Self(buffer)
    }

    pub fn buffer(&self) -> &CVPixelBuffer {
        &self.0
    }

    pub fn width(&self) -> usize {
        CVPixelBufferGetWidth(&self.0)
    }

    pub fn height(&self) -> usize {
        CVPixelBufferGetHeight(&self.0)
    }

    /// The four-character pixel format (`32BGRA` = `kCVPixelFormatType_32BGRA`).
    pub fn pixel_format(&self) -> u32 {
        CVPixelBufferGetPixelFormatType(&self.0)
    }

    /// Maps the pixels for reading (`CVPixelBufferLockBaseAddress(ReadOnly)`); unlocked when the
    /// lock is dropped.
    pub(crate) fn lock_read(&self) -> Result<BaseAddressLock<'_>, PipelineError> {
        // SAFETY: a valid pixel buffer; every lock is paired with the unlock in `Drop`.
        let status =
            unsafe { CVPixelBufferLockBaseAddress(&self.0, CVPixelBufferLockFlags::ReadOnly) };
        if status != kCVReturnSuccess {
            return Err(PipelineError::internal(format!(
                "CVPixelBufferLockBaseAddress: CVReturn {status}"
            )));
        }
        let mut planes = Vec::new();
        if CVPixelBufferIsPlanar(&self.0) {
            for i in 0..CVPixelBufferGetPlaneCount(&self.0) {
                let base = CVPixelBufferGetBaseAddressOfPlane(&self.0, i);
                let stride = CVPixelBufferGetBytesPerRowOfPlane(&self.0, i);
                let len = stride * CVPixelBufferGetHeightOfPlane(&self.0, i);
                planes.push((base, stride, len));
            }
        } else {
            let base = CVPixelBufferGetBaseAddress(&self.0);
            let stride = CVPixelBufferGetBytesPerRow(&self.0);
            planes.push((base, stride, CVPixelBufferGetDataSize(&self.0)));
        }
        if planes.iter().any(|p| p.0.is_null()) {
            // SAFETY: paired with the successful lock above; no lock object exists yet.
            unsafe { CVPixelBufferUnlockBaseAddress(&self.0, CVPixelBufferLockFlags::ReadOnly) };
            return Err(PipelineError::internal(
                "CVPixelBuffer without a base address",
            ));
        }
        let planes = planes
            .into_iter()
            .map(|(base, stride, len)| {
                // SAFETY: while locked, a plane's base address points to `bytesPerRow × height`
                // readable bytes of that plane (the whole buffer's data size for a non-planar one)
                // that nothing writes (the GPU work writing them has completed before the buffer
                // reached the reader); the slice lives no longer than the lock, which borrows the
                // buffer.
                let data =
                    unsafe { std::slice::from_raw_parts(base.cast::<u8>().cast_const(), len) };
                (data, stride)
            })
            .collect();
        // The one lock object: its `Drop` is the one unlock.
        Ok(BaseAddressLock {
            buffer: &self.0,
            planes,
        })
    }
}

/// A read-only base-address lock of a [`PixelBuffer`].
#[derive(Debug)]
pub(crate) struct BaseAddressLock<'a> {
    buffer: &'a CVPixelBuffer,
    /// Each plane's bytes and `bytesPerRow`, in plane order (one for a non-planar buffer).
    pub planes: Vec<(&'a [u8], usize)>,
}

impl Drop for BaseAddressLock<'_> {
    fn drop(&mut self) {
        // SAFETY: paired with the successful lock in `lock_read`, same flags.
        let status = unsafe {
            CVPixelBufferUnlockBaseAddress(self.buffer, CVPixelBufferLockFlags::ReadOnly)
        };
        // An unlock without its lock (`kCVReturnUnlockedBaseAddress`, -6663 ...) is a bug here.
        debug_assert_eq!(status, kCVReturnSuccess, "CVPixelBufferUnlockBaseAddress");
    }
}

/// The storage of a stage slot: an `'RGBA'` `IOSurface` and the `RGBA8Unorm` `MTLTexture` over it.
/// Lives in a `FrameSlot` shared by the JS/GL thread (GL writes it through an `EGLImage`) and
/// `compositor` (the kernel reads it).
#[derive(Debug)]
pub struct SlotSurface {
    pub(crate) surface: CFRetained<objc2_io_surface::IOSurfaceRef>,
    pub(crate) texture: Retained<ProtocolObject<dyn objc2_metal::MTLTexture>>,
}

// SAFETY: an `IOSurface` is a kernel object shared between processes and threads; its
// CoreFoundation retain/release are thread-safe. An `MTLTexture` may be used from any thread
// (Metal Programming Guide, "Thread safety"). Neither is mutated through `SlotSurface`: the
// contents change only on the GPU, ordered by `produced` and `SlotReleased`.
unsafe impl Send for SlotSurface {}
// SAFETY: as above; only shared references are handed out.
unsafe impl Sync for SlotSurface {}

/// The texture of a `Sprite`'s image: written once by the `compositor` thread before anything
/// shares it, then only read by the GPU; the JS/GL thread may release it (the Governor's Soft
/// level).
#[derive(Debug, Clone)]
pub struct ImageTexture(Retained<ProtocolObject<dyn objc2_metal::MTLTexture>>);

// SAFETY: an `MTLTexture` may be used and released from any thread (Metal Programming Guide,
// "Thread safety"), and its contents do not change once it is wrapped (above).
unsafe impl Send for ImageTexture {}

impl ImageTexture {
    pub fn new(texture: Retained<ProtocolObject<dyn objc2_metal::MTLTexture>>) -> Self {
        Self(texture)
    }

    pub fn texture(&self) -> &Retained<ProtocolObject<dyn objc2_metal::MTLTexture>> {
        &self.0
    }
}

/// A stage's `produced` timeline: an `MTLSharedEvent`.
#[derive(Debug, Clone)]
pub struct SharedEvent(pub(crate) Retained<ProtocolObject<dyn objc2_metal::MTLSharedEvent>>);

// SAFETY: `MTLSharedEvent` is thread-safe: it is signaled and waited on from any thread and
// device by design (`signaledValue`, `notifyListener:atValue:block:`).
unsafe impl Send for SharedEvent {}
// SAFETY: as above.
unsafe impl Sync for SharedEvent {}

impl SharedEvent {
    pub(crate) fn value(&self) -> u64 {
        use objc2_metal::MTLSharedEvent;
        self.0.signaledValue()
    }

    /// Sets `value` unless the timeline is already at or past it; not atomic against another
    /// signaler (`GpuFence::signal` states the sound uses).
    pub(crate) fn raise(&self, value: u64) {
        use objc2_metal::MTLSharedEvent;
        if self.0.signaledValue() < value {
            self.0.setSignaledValue(value);
        }
    }

    pub(crate) fn wait(&self, value: u64, timeout: std::time::Duration) -> bool {
        use objc2_metal::MTLSharedEvent;
        let ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
        self.0.waitUntilSignaledValue_timeoutMS(value, ms)
    }
}

/// One encoded frame from `VTCompressionOutputCallback` to the muxer thread of the VideoToolbox
/// sink: a `CMSampleBuffer` retained in the callback.
#[derive(Debug)]
pub struct EncodedSample(CFRetained<CMSampleBuffer>);

// SAFETY: a `CMSampleBuffer` is a reference-counted CoreFoundation object with thread-safe
// retain/release; once VideoToolbox hands it to the output callback it is complete and immutable
// (its data is ready), and only the muxer thread uses it after the callback sent it.
unsafe impl Send for EncodedSample {}

impl EncodedSample {
    pub fn new(sample: CFRetained<CMSampleBuffer>) -> Self {
        Self(sample)
    }

    pub fn sample(&self) -> &CMSampleBuffer {
        &self.0
    }
}
