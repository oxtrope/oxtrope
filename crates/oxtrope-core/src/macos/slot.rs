//! The macOS storage of a stage slot and its `produced` fence: the only constructor of an `IOSurface`
//! slot and the only access to its `IOSurface`/`MTLTexture` and to the `MTLSharedEvent` of a
//! `GpuFence`, for `src/macos/` of the gpu and compositor crates.

use objc2::runtime::ProtocolObject;
use objc2_core_foundation::{CFDictionary, CFNumber, CFString, CFType};
use objc2_io_surface::{
    IOSurfaceRef, kIOSurfaceBytesPerElement, kIOSurfaceHeight, kIOSurfacePixelFormat,
    kIOSurfaceWidth,
};
use objc2_metal::{
    MTLDevice, MTLPixelFormat, MTLSharedEvent, MTLTexture, MTLTextureDescriptor, MTLTextureUsage,
};

use super::send::{GpuDevice, SharedEvent, SlotSurface};
use crate::slot::SlotStorage;
use crate::stage::FenceStorage;
use crate::{ErrorContext, FrameSlot, GpuFence, PipelineError};

/// The largest slot side: the Metal 2D texture limit on Apple silicon.
const MAX_SIDE: u32 = 16384;

fn gpu(msg: String) -> PipelineError {
    PipelineError::Gpu {
        ctx: ErrorContext::default(),
        msg,
    }
}

/// A `width × height` slot of the shared device: an `'RGBA'` `IOSurface` of 4 bytes per element
/// and an `RGBA8Unorm` `MTLTexture` over its plane 0 with usage `RenderTarget | ShaderRead`. A
/// size outside `1..=16384` is an engine invariant (code 6); an allocation the system refuses is
/// code 3.
pub fn new_slot(
    device: &GpuDevice,
    slot_id: u32,
    width: u32,
    height: u32,
) -> Result<FrameSlot, PipelineError> {
    if !(1..=MAX_SIDE).contains(&width) || !(1..=MAX_SIDE).contains(&height) {
        return Err(PipelineError::internal(format!(
            "slot {slot_id}: size {width}x{height} outside 1..={MAX_SIDE}"
        )));
    }
    let num = |v: u32| CFNumber::new_i32(v as i32);
    let (w, h, bpe, fmt) = (
        num(width),
        num(height),
        num(4),
        CFNumber::new_i32(i32::from_be_bytes(*b"RGBA")),
    );
    // SAFETY: IOSurface's own key constants.
    let keys: [&CFString; 4] = unsafe {
        [
            kIOSurfaceWidth,
            kIOSurfaceHeight,
            kIOSurfaceBytesPerElement,
            kIOSurfacePixelFormat,
        ]
    };
    let values: [&CFType; 4] = [w.as_ref(), h.as_ref(), bpe.as_ref(), fmt.as_ref()];
    let props = CFDictionary::<CFString, CFType>::from_slices(&keys, &values);
    // SAFETY: the dictionary maps IOSurface keys to the CFNumber values they take.
    let surface = unsafe { IOSurfaceRef::new(props.as_opaque()) }
        .ok_or_else(|| gpu(format!("slot {slot_id}: IOSurfaceCreate {width}x{height}")))?;
    // SAFETY: a plain 2D descriptor with a valid format and sizes within the 16384 limit.
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            MTLPixelFormat::RGBA8Unorm,
            width as usize,
            height as usize,
            false,
        )
    };
    desc.setUsage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
    let texture = device
        .device()
        .newTextureWithDescriptor_iosurface_plane(&desc, &surface, 0)
        .ok_or_else(|| gpu(format!("slot {slot_id}: MTLTexture over the IOSurface")))?;
    super::leaks::note_texture(&texture);
    Ok(FrameSlot::with_surface(
        slot_id,
        width,
        height,
        SlotSurface { surface, texture },
    ))
}

/// The slot's `MTLTexture` (the compositor's `Stage3D` source, the `EGLImage` client buffer);
/// `None` for a mock slot.
pub fn slot_texture(slot: &FrameSlot) -> Option<&ProtocolObject<dyn MTLTexture>> {
    match &slot.storage {
        SlotStorage::Surface(s) => Some(&s.texture),
        #[cfg(any(test, feature = "test-mocks"))]
        SlotStorage::Mock => None,
    }
}

/// The slot's `IOSurface`; `None` for a mock slot.
pub fn slot_surface(slot: &FrameSlot) -> Option<&IOSurfaceRef> {
    match &slot.storage {
        SlotStorage::Surface(s) => Some(&s.surface),
        #[cfg(any(test, feature = "test-mocks"))]
        SlotStorage::Mock => None,
    }
}

/// A stage's `produced` fence on the shared device (one `MTLSharedEvent` per stage), at value 0.
/// Code 3 if the device refuses it.
pub fn new_fence(device: &GpuDevice) -> Result<GpuFence, PipelineError> {
    let event = device
        .device()
        .newSharedEvent()
        .ok_or_else(|| gpu("no MTLSharedEvent".to_owned()))?;
    super::leaks::note_event(&event);
    Ok(GpuFence(FenceStorage::Event(SharedEvent(event))))
}

/// The fence's `MTLSharedEvent` (the GL signal, `eglCreateSync(EGL_SYNC_METAL_SHARED_EVENT_ANGLE)`;
/// the compositor's `encodeWaitForEvent`); `None` for a mock fence.
pub fn fence_event(fence: &GpuFence) -> Option<&ProtocolObject<dyn MTLSharedEvent>> {
    match &fence.0 {
        FenceStorage::Event(e) => Some(&e.0),
        #[cfg(any(test, feature = "test-mocks"))]
        FenceStorage::Mock(_) => None,
    }
}

/// `IOSurfaceLock`'s read-only option (`kIOSurfaceLockReadOnly`).
const LOCK_READ_ONLY: u32 = 1;

/// The `IOSurface` of `slot` locked for the call of `f` with its base address and row stride; a
/// mock slot, a sub-rect `width × height` outside the slot or a lock the system refuses is code 6.
fn with_locked<T>(
    slot: &FrameSlot,
    (width, height): (u32, u32),
    read_only: bool,
    f: impl FnOnce(*mut u8, usize) -> T,
) -> Result<T, PipelineError> {
    let surface = slot_surface(slot)
        .ok_or_else(|| PipelineError::internal(format!("slot {}: no IOSurface", slot.slot_id())))?;
    if width > slot.width() || height > slot.height() {
        return Err(PipelineError::internal(format!(
            "slot {}: rows {width}x{height} outside its {}x{}",
            slot.slot_id(),
            slot.width(),
            slot.height()
        )));
    }
    let options =
        objc2_io_surface::IOSurfaceLockOptions(if read_only { LOCK_READ_ONLY } else { 0 });
    // SAFETY: a null seed is allowed; unlocked below with the same options.
    let locked = unsafe { surface.lock(options, std::ptr::null_mut()) };
    if locked != 0 {
        return Err(PipelineError::internal(format!(
            "slot {}: IOSurfaceLock returned {locked}",
            slot.slot_id()
        )));
    }
    /// Unlocks the surface when dropped, also when `f` panics.
    struct Unlock<'a>(&'a IOSurfaceRef, objc2_io_surface::IOSurfaceLockOptions);
    impl Drop for Unlock<'_> {
        fn drop(&mut self) {
            // SAFETY: paired with the lock that made this guard, with the same options.
            unsafe { self.0.unlock(self.1, std::ptr::null_mut()) };
        }
    }
    let _unlock = Unlock(surface, options);
    Ok(f(
        surface.base_address().as_ptr().cast::<u8>(),
        surface.bytes_per_row(),
    ))
}

/// The slot's pixels in columns `0..width` of memory rows `0..height`, RGBA8 as stored
/// (premultiplied, GL row order: row 0 is the bottom row of the image), without padding:
/// `--record` reads a stage frame's active sub-rect with it once the GPU wrote it.
pub fn read_slot_rows(slot: &FrameSlot, width: u32, height: u32) -> Result<Vec<u8>, PipelineError> {
    let row = width as usize * 4;
    with_locked(slot, (width, height), true, |base, stride| {
        let mut out = Vec::with_capacity(row * height as usize);
        for r in 0..height as usize {
            // SAFETY: the surface is locked; row `r` < its height starts at `r * stride` and holds
            // at least `width` 4-byte pixels (checked against the slot's size).
            out.extend_from_slice(unsafe { std::slice::from_raw_parts(base.add(r * stride), row) });
        }
        out
    })
}

/// Writes `rgba` (`width × height` RGBA8, as [`read_slot_rows`] returns them) into the slot's
/// columns `0..width` of memory rows `0..height`: `oxtrope-replay` puts a recorded stage frame
/// back. A buffer of another length is code 6.
pub fn write_slot_rows(
    slot: &FrameSlot,
    width: u32,
    height: u32,
    rgba: &[u8],
) -> Result<(), PipelineError> {
    let row = width as usize * 4;
    if rgba.len() != row * height as usize {
        return Err(PipelineError::internal(format!(
            "slot {}: {} bytes for {width}x{height} RGBA8 rows",
            slot.slot_id(),
            rgba.len()
        )));
    }
    with_locked(slot, (width, height), false, |base, stride| {
        for (r, src) in rgba.chunks_exact(row.max(1)).enumerate() {
            // SAFETY: the surface is locked for writing; row `r` < `height` ≤ its height starts at
            // `r * stride` and holds at least `width` 4-byte pixels.
            unsafe { std::ptr::copy_nonoverlapping(src.as_ptr(), base.add(r * stride), row) };
        }
    })
}
