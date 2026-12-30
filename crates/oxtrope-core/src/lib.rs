//! Types and messages shared between the Oxtrope crates.

// The engine targets macOS only.
#[cfg(not(target_os = "macos"))]
compile_error!("oxtrope supports macOS only");

mod composite;
mod encode;
mod error;
mod frame;
mod group_effects;
mod image;
pub mod launcher;
mod layer;
pub mod log;
mod memory;
mod missing;
mod pipeline;
mod profile;
mod session;
mod slot;
mod stage;
pub mod temp;

#[cfg(target_os = "macos")]
pub mod macos;

pub use composite::{
    Blend, CompositeClip, CompositeLayer, GroupFilter, GroupMask, LayerGroup, OutputTarget,
    PanelTransform,
};
pub use encode::{
    AudioMux, EncodeConfig, EncodeJob, EncodePreset, EncodeStats, FrameSink, GainKey, MuxTrack,
    SinkMode, VideoCodec,
};
pub use error::{
    BoxError, CancelHandle, ErrorContext, Never, OnError, PipelineError, SIGINT, SIGTERM, Shutdown,
    StickyError, catch_panic, catching_panics, install_panic_hook, record_panic_backtrace,
};
pub use frame::{FrameBuffer, MappedFrame, PixelFormat, Plane};
pub use group_effects::{EffectAt, EffectFault, EffectGroup, EffectLayer, check_group_effects};
pub use image::{DecodedFormat, ImagePixels, PixelData};
pub use layer::{
    LayerClip, LayerPayload, OwnedGroup, OwnedLayer, SpriteLayer, SvgDocument, SvgImage, VideoFit,
    VideoLayer, W_AFFINE,
};
pub use memory::{MemoryPressure, MemorySnapshot};
pub use missing::missing_folder;
pub use pipeline::PipelineConfig;
pub use profile::{GpuTimes, StoreEvent};
pub use session::SessionMode;
pub use slot::{FrameSlot, SlotReleased};
pub use stage::{GpuFence, GpuFrameHandle, GradeParams, StageBeginConfig};
