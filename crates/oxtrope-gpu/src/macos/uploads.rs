//! The pixel uploads of the WebGL2 binding: `texImage2D`, `texSubImage2D`, `texImage3D`, `texSubImage3D`
//! from client memory (an `ArrayBufferView`), from the bound `PIXEL_UNPACK_BUFFER`, and from a
//! `TexImageSource` (`BareImage`, canvas, `ImageData`), and the `compressedTex*` uploads from the unpack
//! buffer. The pixel work GL has no notion of (the WebGL unpack states, the source region, the format
//! conversion) is in [`crate::unpack`]; its tight result goes to GL with tight unpack parameters for
//! that call, restored after.
//!
//! What this layer checks itself (WebGL 2.0 §3.7.6, §5.35; ANGLE does the rest):
//! - no `WebGLTexture` bound to a valid target: `INVALID_OPERATION` (WebGL 1.0 §5.14.8; GL has a
//!   default texture 0 and takes the call, ANGLE's WebGL mode does not refuse it);
//! - client memory or a source with an unpack buffer bound, and the offset form without one:
//!   `INVALID_OPERATION` (GL would read an address as an offset, or an offset as an address);
//! - a negative unpack-buffer offset: `INVALID_VALUE`;
//! - `UNPACK_FLIP_Y_WEBGL` or `UNPACK_PREMULTIPLY_ALPHA_WEBGL` with an unpack-buffer upload, or with a
//!   3D upload from client memory: `INVALID_OPERATION`;
//! - a source's internal format, format and type outside WebGL 2.0's table, and its region outside the
//!   source ([`crate::unpack::check_source_formats`], [`crate::unpack::source_upload`]).

use std::ffi::c_void;

use super::webgl::consts::*;
use super::webgl::{WebGl, tex_targets};
use crate::unpack::{
    SourcePixels, SourceRegion, Unpack, UnpackFlags, check_source_formats, source_upload,
    view_upload,
};

/// The targets of the 2D or the 3D calls.
fn targets(three_d: bool) -> &'static [u32] {
    if three_d {
        tex_targets::IMAGE_3D
    } else {
        tex_targets::IMAGE_2D
    }
}

const UNPACK_ROW_LENGTH: u32 = 0x0CF2;
const UNPACK_SKIP_ROWS: u32 = 0x0CF3;
const UNPACK_SKIP_PIXELS: u32 = 0x0CF4;
const UNPACK_ALIGNMENT: u32 = 0x0CF5;
const UNPACK_SKIP_IMAGES: u32 = 0x806D;
const UNPACK_IMAGE_HEIGHT: u32 = 0x806E;
const UNPACK_PARAMETERS: [u32; 6] = [
    UNPACK_ALIGNMENT,
    UNPACK_ROW_LENGTH,
    UNPACK_SKIP_PIXELS,
    UNPACK_SKIP_ROWS,
    UNPACK_IMAGE_HEIGHT,
    UNPACK_SKIP_IMAGES,
];
/// The tight values of [`UNPACK_PARAMETERS`]: rows of the upload width, aligned to one byte.
const TIGHT: [i32; 6] = [1, 0, 0, 0, 0, 0];

/// One `tex[Sub]Image{2D,3D}` call: which entry point (`three_d`, `sub`) and its scalar arguments
/// (`internalformat` and `border` for the image calls, the offsets for the sub-image calls, `depth`
/// and `z` for the 3D ones).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TexUpload {
    pub three_d: bool,
    pub sub: bool,
    pub target: u32,
    pub level: i32,
    pub internalformat: i32,
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub width: i32,
    pub height: i32,
    pub depth: i32,
    pub border: i32,
    pub format: u32,
    pub type_: u32,
}

/// Where the pixels of a GLES-form upload come from.
#[derive(Debug, Clone, Copy)]
pub enum Pixels<'a> {
    /// `null` (image calls only): GL allocates, zero-filled (robust resource initialization).
    Zero,
    /// An `ArrayBufferView`'s bytes from its `srcOffset`, read under the GLES unpack parameters.
    Client(&'a [u8]),
    /// A byte offset into the bound `PIXEL_UNPACK_BUFFER`.
    Buffer(i64),
}

/// One `compressedTex[Sub]Image{2D,3D}` call from the unpack buffer (`imageSize`, `offset`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompressedUpload {
    pub three_d: bool,
    pub sub: bool,
    pub target: u32,
    pub level: i32,
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub width: i32,
    pub height: i32,
    pub depth: i32,
    pub border: i32,
    pub format: u32,
    pub image_size: i32,
    pub offset: i64,
}

impl WebGl {
    fn unpack_values(&mut self) -> [i32; 6] {
        UNPACK_PARAMETERS.map(|p| self.get_integers(p, 1).first().copied().unwrap_or(0))
    }

    fn set_unpack(&mut self, values: [i32; 6]) {
        for (p, v) in UNPACK_PARAMETERS.into_iter().zip(values) {
            // SAFETY: scalar arguments, current context.
            unsafe { (self.fns().glPixelStorei)(p, v) };
        }
    }

    /// Runs `f` with tight unpack parameters ([`TIGHT`]) and restores the scene's after.
    fn tight<T>(&mut self, saved: [i32; 6], f: impl FnOnce(&mut Self) -> T) -> T {
        let changed = saved != TIGHT;
        if changed {
            self.set_unpack(TIGHT);
        }
        let out = f(self);
        if changed {
            self.set_unpack(saved);
        }
        out
    }

    /// The GL call of `t`: the robust form with `size` for client memory, the plain one for `null`
    /// and for an unpack-buffer offset (ANGLE checks the offset against the buffer).
    fn gl_tex(&self, t: &TexUpload, size: Option<usize>, ptr: *const c_void) {
        let g = self.fns();
        let n = size.map(|s| i32::try_from(s).unwrap_or(i32::MAX));
        // SAFETY: `ptr` is null, an offset into the bound unpack buffer (the caller checked one is
        // bound), or points at `size` readable bytes that ANGLE reads no further than; scalar
        // arguments otherwise, current context.
        unsafe {
            match (t.three_d, t.sub, n) {
                (false, false, Some(n)) => (g.glTexImage2DRobustANGLE)(
                    t.target,
                    t.level,
                    t.internalformat,
                    t.width,
                    t.height,
                    t.border,
                    t.format,
                    t.type_,
                    n,
                    ptr,
                ),
                (false, false, None) => (g.glTexImage2D)(
                    t.target,
                    t.level,
                    t.internalformat,
                    t.width,
                    t.height,
                    t.border,
                    t.format,
                    t.type_,
                    ptr,
                ),
                (false, true, Some(n)) => (g.glTexSubImage2DRobustANGLE)(
                    t.target, t.level, t.x, t.y, t.width, t.height, t.format, t.type_, n, ptr,
                ),
                (false, true, None) => (g.glTexSubImage2D)(
                    t.target, t.level, t.x, t.y, t.width, t.height, t.format, t.type_, ptr,
                ),
                (true, false, Some(n)) => (g.glTexImage3DRobustANGLE)(
                    t.target,
                    t.level,
                    t.internalformat,
                    t.width,
                    t.height,
                    t.depth,
                    t.border,
                    t.format,
                    t.type_,
                    n,
                    ptr,
                ),
                (true, false, None) => (g.glTexImage3D)(
                    t.target,
                    t.level,
                    t.internalformat,
                    t.width,
                    t.height,
                    t.depth,
                    t.border,
                    t.format,
                    t.type_,
                    ptr,
                ),
                (true, true, Some(n)) => (g.glTexSubImage3DRobustANGLE)(
                    t.target, t.level, t.x, t.y, t.z, t.width, t.height, t.depth, t.format,
                    t.type_, n, ptr,
                ),
                (true, true, None) => (g.glTexSubImage3D)(
                    t.target, t.level, t.x, t.y, t.z, t.width, t.height, t.depth, t.format,
                    t.type_, ptr,
                ),
            }
        }
    }

    /// `tex[Sub]Image{2D,3D}` from client memory, `null` or the unpack buffer (module docs for the
    /// checks of this layer); `flags` are the context's WebGL unpack states.
    pub fn tex_upload(&mut self, t: TexUpload, pixels: Pixels<'_>, flags: UnpackFlags) {
        if self.no_texture(t.target, targets(t.three_d)) {
            return;
        }
        let flagged = flags.flip_y || flags.premultiply;
        let bound = self.buffer_bound(PIXEL_UNPACK_BUFFER_BINDING);
        match pixels {
            Pixels::Buffer(offset) => {
                if offset < 0 {
                    return self.synthesize(INVALID_VALUE);
                }
                if !bound || flagged {
                    return self.synthesize(INVALID_OPERATION);
                }
                let Ok(offset) = usize::try_from(offset) else {
                    return self.synthesize(INVALID_VALUE);
                };
                self.gl_tex(&t, None, offset as *const c_void);
            }
            Pixels::Zero => {
                if bound {
                    return self.synthesize(INVALID_OPERATION);
                }
                self.gl_tex(&t, None, std::ptr::null());
            }
            Pixels::Client(data) => {
                if bound {
                    return self.synthesize(INVALID_OPERATION);
                }
                if !flagged {
                    return self.gl_tex(&t, Some(data.len()), data.as_ptr().cast());
                }
                // WebGL 2.0 §5.35: the WebGL unpack states refuse a 3D upload from client memory.
                if t.three_d {
                    return self.synthesize(INVALID_OPERATION);
                }
                let saved = self.unpack_values();
                let unpack = Unpack {
                    alignment: saved[0],
                    row_length: saved[1],
                    skip_pixels: saved[2],
                    skip_rows: saved[3],
                };
                match view_upload(data, t.width, t.height, unpack, t.format, t.type_, flags) {
                    Err(e) => self.synthesize(e),
                    // A pair this layer does not know: GL reports it on the data as given.
                    Ok(None) => self.gl_tex(&t, Some(data.len()), data.as_ptr().cast()),
                    Ok(Some(tight)) => self.tight(saved, |gl| {
                        gl.gl_tex(&t, Some(tight.len()), tight.as_ptr().cast());
                    }),
                }
            }
        }
    }

    /// `tex[Sub]Image{2D,3D}` from a `TexImageSource`: `t.width`/`t.height` are the region's size
    /// (the source's for the WebGL 1.0 overloads), `src` its straight RGBA8 pixels. Returns whether
    /// the pixels went to GL (false when this layer refused the call).
    pub fn tex_upload_source(
        &mut self,
        t: TexUpload,
        src: SourcePixels<'_>,
        flags: UnpackFlags,
    ) -> bool {
        if self.no_texture(t.target, targets(t.three_d)) {
            return false;
        }
        if self.buffer_bound(PIXEL_UNPACK_BUFFER_BINDING) {
            self.synthesize(INVALID_OPERATION);
            return false;
        }
        let internal = (!t.sub).then_some(t.internalformat as u32);
        if let Err(e) = check_source_formats(internal, t.format, t.type_) {
            self.synthesize(e);
            return false;
        }
        let depth = if t.three_d { t.depth } else { 1 };
        if t.width < 0 || t.height < 0 || depth < 0 {
            self.synthesize(INVALID_VALUE);
            return false;
        }
        let saved = self.unpack_values();
        let region = SourceRegion {
            skip_pixels: saved[2],
            skip_rows: saved[3],
            // WebGL 2.0 §5.35: UNPACK_SKIP_IMAGES and UNPACK_IMAGE_HEIGHT apply to the 3D calls only.
            image_height: if t.three_d { saved[4] } else { 0 },
            skip_images: if t.three_d { saved[5] } else { 0 },
            width: t.width,
            height: t.height,
            depth,
        };
        match source_upload(src, region, flags, t.format, t.type_) {
            Err(e) => {
                self.synthesize(e);
                false
            }
            Ok(tight) => {
                self.tight(saved, |gl| {
                    gl.gl_tex(&t, Some(tight.len()), tight.as_ptr().cast());
                });
                true
            }
        }
    }

    /// `compressedTex[Sub]Image{2D,3D}(…, imageSize, offset)` from the bound unpack buffer.
    pub fn compressed_tex_upload_buffer(&mut self, c: CompressedUpload) {
        if self.no_texture(c.target, targets(c.three_d)) {
            return;
        }
        if c.offset < 0 {
            return self.synthesize(INVALID_VALUE);
        }
        if !self.buffer_bound(PIXEL_UNPACK_BUFFER_BINDING) {
            return self.synthesize(INVALID_OPERATION);
        }
        let Ok(offset) = usize::try_from(c.offset) else {
            return self.synthesize(INVALID_VALUE);
        };
        let ptr = offset as *const c_void;
        let g = self.fns();
        // SAFETY: an unpack buffer is bound (checked above), so `ptr` is an offset into it that ANGLE
        // checks against its size with `image_size`; scalar arguments, current context.
        unsafe {
            match (c.three_d, c.sub) {
                (false, false) => (g.glCompressedTexImage2D)(
                    c.target,
                    c.level,
                    c.format,
                    c.width,
                    c.height,
                    c.border,
                    c.image_size,
                    ptr,
                ),
                (false, true) => (g.glCompressedTexSubImage2D)(
                    c.target,
                    c.level,
                    c.x,
                    c.y,
                    c.width,
                    c.height,
                    c.format,
                    c.image_size,
                    ptr,
                ),
                (true, false) => (g.glCompressedTexImage3D)(
                    c.target,
                    c.level,
                    c.format,
                    c.width,
                    c.height,
                    c.depth,
                    c.border,
                    c.image_size,
                    ptr,
                ),
                (true, true) => (g.glCompressedTexSubImage3D)(
                    c.target,
                    c.level,
                    c.x,
                    c.y,
                    c.z,
                    c.width,
                    c.height,
                    c.depth,
                    c.format,
                    c.image_size,
                    ptr,
                ),
            }
        }
    }
}
