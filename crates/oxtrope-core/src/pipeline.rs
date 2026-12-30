//! `PipelineConfig`: the sizes of the pipeline's rings, pools and channels.

/// One constant per kind of output: [`PipelineConfig::VIDEO`], [`PipelineConfig::DRAFT`],
/// [`PipelineConfig::STILL`] and [`PipelineConfig::RAW_PIPE`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipelineConfig {
    /// Slots per stage: 3 for video, 1 for still/Gallery.
    pub gpu_ring: u8,
    /// Compositor output pool.
    pub pool_min_buffers: u8,
    /// Hard pool limit (`kCVPixelBufferPoolAllocationThresholdKey`).
    pub pool_max_buffers: u8,
    /// Capacity of the JS → compositor channel (`FrameJob`).
    pub max_in_flight: u8,
    /// Capacity of the compositor → encode channel (`EncodeJob`).
    pub encode_queue: u8,
    /// Frames per clip (from the first `Video` user).
    pub decode_ring: u8,
    /// GPU wait limit (fence, slot); no limit with `--inspect` and `OXTROPE_METAL_CAPTURE`.
    pub gpu_wait_ms: u32,
}

impl PipelineConfig {
    /// Video with `--encode-preset=final`: `gpu_ring` 3, output pool 6–10 buffers, `max_in_flight`
    /// 4, `encode_queue` 2.
    pub const VIDEO: Self = Self {
        gpu_ring: 3,
        pool_min_buffers: 6,
        pool_max_buffers: 10,
        max_in_flight: 4,
        encode_queue: 2,
        decode_ring: 8,
        gpu_wait_ms: 10_000,
    };

    /// Video with `--encode-preset=draft`: output pool 4–7 buffers, `max_in_flight` 3.
    pub const DRAFT: Self = Self {
        pool_min_buffers: 4,
        pool_max_buffers: 7,
        max_in_flight: 3,
        ..Self::VIDEO
    };

    /// `still`, with no overlap, as every frame ends with its PNG write: `gpu_ring` 1, output pool
    /// 1–2 buffers, `max_in_flight` 1, `encode_queue` 1, `gpu_wait_ms` 10 000.
    pub const STILL: Self = Self {
        gpu_ring: 1,
        pool_min_buffers: 1,
        pool_max_buffers: 2,
        max_in_flight: 1,
        encode_queue: 1,
        decode_ring: 8,
        gpu_wait_ms: 10_000,
    };

    /// `--raw-rgba`: no VideoToolbox B-frame window, so a 1–2 buffer output pool with rendezvous
    /// handoff (`encode_queue: 0`, `max_in_flight: 1`) keeps straight-RGBA memory bounded while
    /// overlapping compositing and pipe writes.
    pub const RAW_PIPE: Self = Self {
        pool_min_buffers: 1,
        pool_max_buffers: 2,
        max_in_flight: 1,
        encode_queue: 0,
        ..Self::VIDEO
    };
}
