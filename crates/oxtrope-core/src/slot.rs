//! `FrameSlot` and `SlotReleased`: a stage's output slot and its return message.

/// One output slot of a stage: the stage image at `W·dpr × H·dpr`, the color of its `stageFbo`,
/// `width × height` of its 64 px bucket. Opaque and immutable after creation; `GpuFrameHandle`
/// keeps it alive while the compositor reads it.
///
/// The storage comes with its users: the `IOSurface`/`MTLTexture` with the stage output on
/// ANGLE Metal (made and read only through [`crate::macos::slot`]), and a pure-Rust stand-in
/// under `test-mocks` that holds only the id and the size, so the slot state machine runs
/// without a GPU.
#[derive(Debug)]
pub struct FrameSlot {
    slot_id: u32,
    width: u32,
    height: u32,
    pub(crate) storage: SlotStorage,
}

#[derive(Debug)]
pub(crate) enum SlotStorage {
    /// No platform storage (`test-mocks`).
    #[cfg(any(test, feature = "test-mocks"))]
    Mock,
    /// The `IOSurface` and the `MTLTexture` over it.
    #[cfg(target_os = "macos")]
    Surface(crate::macos::send::SlotSurface),
}

impl FrameSlot {
    /// A slot without platform storage (`test-mocks`): what a `SlotAllocator` mock creates.
    #[cfg(any(test, feature = "test-mocks"))]
    pub fn mock(slot_id: u32, width: u32, height: u32) -> Self {
        Self {
            slot_id,
            width,
            height,
            storage: SlotStorage::Mock,
        }
    }

    #[cfg(target_os = "macos")]
    pub(crate) fn with_surface(
        slot_id: u32,
        width: u32,
        height: u32,
        surface: crate::macos::send::SlotSurface,
    ) -> Self {
        Self {
            slot_id,
            width,
            height,
            storage: SlotStorage::Surface(surface),
        }
    }

    pub fn slot_id(&self) -> u32 {
        self.slot_id
    }

    /// The bucket width, not the active sub-rect of a frame.
    pub fn width(&self) -> u32 {
        self.width
    }

    /// The bucket height, not the active sub-rect of a frame.
    pub fn height(&self) -> u32 {
        self.height
    }
}

/// `compositor → JS/GL`: the compositor dropped the `GpuFrameHandle` of frame `seq` in slot
/// `slot_id` after its command buffer completed; the JS/GL thread hands it to the slot pool
/// (`on_slot_released`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SlotReleased {
    pub stage_id: u32,
    pub slot_id: u32,
    pub seq: u64,
}
