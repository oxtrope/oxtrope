//! The compositor: composites the `CompositeLayer[]` of a frame into the output. The checks of the
//! input and the texture preparation here are neutral; the Metal kernel is in `src/macos/`. The SVG
//! layer rasterizer and its cache are in `raster`, its fonts in `fonts`.

mod bins;
#[cfg(any(test, feature = "test-probes"))]
pub mod delta_e;
mod effects;
pub mod fonts;
mod input;
mod lower;
#[cfg(target_os = "macos")]
mod macos;
mod pages;
mod painted;
pub mod raster;
pub mod video;

pub use input::{
    Alpha, CompositeInput, MAX_GROUP_DEPTH, MAX_PANELS, MAX_SHOTS, MAX_TEXTURE_SIDE, TexturePixels,
    validate,
};
pub use lower::{Lowered, lower, stage_src_uv};
#[cfg(all(target_os = "macos", any(test, feature = "test-probes")))]
pub use macos::video::probe::ClipProbe;
#[cfg(target_os = "macos")]
pub use macos::video::{AvReader, probe_clip};
#[cfg(target_os = "macos")]
pub use macos::{Compositor, ImageTextures, InFlightComposite, OutputPool};
