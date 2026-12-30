//! Decoded image pixels, shared between the decoder (`oxtrope-assets`) and the compositor and
//! rasterizer, which get them as `Arc<ImagePixels>`.

/// The pixel format of a decoded image (`DecodedFormat`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodedFormat {
    /// `.jpg`, `.png`, `.webp`: 4 bytes per pixel, straight alpha.
    Rgba8,
}

/// Decoded pixels, always top-down, never flipped.
#[derive(Debug, Clone, PartialEq)]
pub enum PixelData {
    Rgba8(Vec<u8>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ImagePixels {
    pub width: u32,
    pub height: u32,
    pub data: PixelData,
}

impl ImagePixels {
    pub fn format(&self) -> DecodedFormat {
        match self.data {
            PixelData::Rgba8(_) => DecodedFormat::Rgba8,
        }
    }

    /// A byte copy for JS (`read_image_bytes`).
    pub fn to_bytes(&self) -> Vec<u8> {
        match &self.data {
            PixelData::Rgba8(bytes) => bytes.clone(),
        }
    }
}
