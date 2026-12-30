//! `MemorySnapshot` (JS DTO `MemorySnapshotDto`).

/// System memory pressure from `DISPATCH_SOURCE_TYPE_MEMORYPRESSURE`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MemoryPressure {
    #[default]
    Normal,
    Warn,
    Critical,
}

/// One reading of the memory probe. Bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MemorySnapshot {
    /// Process `phys_footprint`.
    pub footprint: u64,
    /// Free memory: free + inactive + purgeable + speculative pages.
    pub free: u64,
    /// `MTLDevice.currentAllocatedSize`; `0` in a `NoGpu` session.
    pub gpu_allocated: u64,
    /// `MTLDevice.recommendedMaxWorkingSetSize`; `0` in a `NoGpu` session.
    pub gpu_budget: u64,
    pub pressure: MemoryPressure,
}
