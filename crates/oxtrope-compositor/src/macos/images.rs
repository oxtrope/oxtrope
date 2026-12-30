//! The textures of `Sprite` images and canvases: premultiplied and copied once, then kept while
//! consecutive frames draw the image.

use std::ptr::NonNull;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_metal::{MTLDevice, MTLPixelFormat, MTLTexture};
use oxtrope_core::macos::send::ImageTexture;
use oxtrope_core::{ImagePixels, PipelineError};

use super::{gpu_error, new_texture, region};
use crate::input::TexturePixels;

type Texture = Retained<ProtocolObject<dyn MTLTexture>>;

/// The texture of one image the last encoded frame drew.
#[derive(Debug)]
pub(super) struct Kept {
    /// The image, not kept alive. Its address names it for as long as this `Weak` lives (the
    /// allocation is not reused), and `ImagePixels` never change once shared, so an equal address
    /// is the same pixels.
    pub(super) image: Weak<ImagePixels>,
    pub(super) texture: ImageTexture,
}

/// The image textures of the last encoded frame, and only of it: the ones its command buffer
/// holds anyway, so the compositor's peak does not grow; they stay until the next frame. A clone is the same set: the session has one
/// for the Governor's Soft level.
#[derive(Debug, Clone, Default)]
pub struct ImageTextures(Arc<Mutex<Vec<Kept>>>);

impl ImageTextures {
    /// The Governor's Soft level: every kept texture goes, from any thread; a frame in flight holds
    /// what it reads, and a later frame uploads its images again, to the same bytes.
    pub fn release(&self) {
        // Metal autoreleases as it frees a texture.
        objc2::rc::autoreleasepool(|_| self.kept().clear());
    }

    /// The bytes of the kept textures' pixels.
    pub fn kept_bytes(&self) -> usize {
        self.kept()
            .iter()
            .map(|k| k.texture.texture().width() * k.texture.texture().height() * 4)
            .sum()
    }

    pub(super) fn kept(&self) -> MutexGuard<'_, Vec<Kept>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Starts a frame that draws `textures`: the textures of every other image go, before the
    /// frame's new ones are allocated. The GPU keeps what a frame in flight reads.
    pub(super) fn start_frame(&self, textures: &[TexturePixels<'_>]) {
        self.kept().retain(|k| {
            textures
                .iter()
                .any(|t| t.image.is_some_and(|i| Arc::as_ptr(i) == k.image.as_ptr()))
        });
    }

    /// The texture of input texture `i`: the kept one of its image, or a new one with its pixels
    /// premultiplied, kept when it has an image to know it by.
    pub(super) fn get(
        &self,
        device: &ProtocolObject<dyn MTLDevice>,
        i: usize,
        t: &TexturePixels<'_>,
    ) -> Result<Texture, PipelineError> {
        if let Some(image) = t.image
            && let Some(k) = self
                .kept()
                .iter()
                .find(|k| k.image.as_ptr() == Arc::as_ptr(image))
        {
            return Ok(k.texture.texture().clone());
        }
        // Unlocked: a release from the JS thread does not wait for the copy.
        let texture = upload(device, i, t)?;
        if let Some(image) = t.image {
            self.kept().push(Kept {
                image: Arc::downgrade(image),
                texture: ImageTexture::new(texture.clone()),
            });
        }
        Ok(texture)
    }
}

/// A new texture with the pixels of `t`, premultiplied.
fn upload(
    device: &ProtocolObject<dyn MTLDevice>,
    i: usize,
    t: &TexturePixels<'_>,
) -> Result<Texture, PipelineError> {
    let tex = new_texture(device, MTLPixelFormat::RGBA8Unorm, t.width, t.height, false)
        .ok_or_else(|| gpu_error(format!("texture {i}: allocation failed")))?;
    let pixels = t.premultiplied();
    // SAFETY: `pixels` holds `width × height` RGBA8 rows of `4 × width` bytes (checked by
    // `validate`), and the region is the whole texture.
    unsafe {
        tex.replaceRegion_mipmapLevel_withBytes_bytesPerRow(
            region(t.width, t.height),
            0,
            NonNull::new(pixels.as_ptr().cast_mut().cast()).expect("slice pointer"),
            t.width as usize * 4,
        );
    }
    Ok(tex)
}
