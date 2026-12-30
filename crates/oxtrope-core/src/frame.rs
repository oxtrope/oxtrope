//! `FrameBuffer` and `PixelFormat`: the platform-neutral frame types.

use crate::PipelineError;

/// The pixel layout of a [`FrameBuffer`] or a stage slot. `Bgra8Unorm`: one plane of 4 bytes per
/// pixel in the order B, G, R, A (macOS `32BGRA`); whether the color is premultiplied is the
/// `OutputTarget` the compositor wrote. `Rgba8Unorm`: the order R, G, B, A, the stage slot
/// (premultiplied sRGB bytes, `GpuFrameHandle.pixel_format`). `Nv12VideoRange`: macOS `420v`, two
/// planes: Y at one byte per pixel, then interleaved Cb, Cr at two bytes per `ceil(w/2) ×
/// ceil(h/2)` chroma sample. `P010VideoRange`: macOS `x420`, the same two planes at 16 bits per
/// sample with the 10-bit value in the high bits; a frame of the clip decoder for a source of more
/// than 8 bits. `Nv12FullRange`, `P010FullRange`: macOS `420f`, `xf20`, the same planes with
/// full-range codes; frames of the clip decoder for a full-range source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PixelFormat {
    Bgra8Unorm,
    Rgba8Unorm,
    Nv12VideoRange,
    P010VideoRange,
    Nv12FullRange,
    P010FullRange,
}

impl PixelFormat {
    /// Bytes per pixel of the first plane.
    pub const fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Bgra8Unorm | Self::Rgba8Unorm => 4,
            Self::Nv12VideoRange | Self::Nv12FullRange => 1,
            Self::P010VideoRange | Self::P010FullRange => 2,
        }
    }

    /// A two-plane YUV 4:2:0 layout (`420v`, `x420`, `420f`, `xf20`).
    pub const fn is_yuv(self) -> bool {
        !matches!(self, Self::Bgra8Unorm | Self::Rgba8Unorm)
    }

    /// 16 bits per sample with a 10-bit value (`x420`, `xf20`).
    pub const fn is_ten_bit(self) -> bool {
        matches!(self, Self::P010VideoRange | Self::P010FullRange)
    }

    /// Full-range codes (`420f`, `xf20`).
    pub const fn is_full_range(self) -> bool {
        matches!(self, Self::Nv12FullRange | Self::P010FullRange)
    }

    /// `(width, height, bytes per sample)` of each plane of a `width × height` frame.
    pub fn planes(self, width: u32, height: u32) -> Vec<(u32, u32, usize)> {
        match self {
            Self::Bgra8Unorm | Self::Rgba8Unorm => vec![(width, height, 4)],
            Self::Nv12VideoRange | Self::Nv12FullRange => vec![
                (width, height, 1),
                (width.div_ceil(2), height.div_ceil(2), 2),
            ],
            Self::P010VideoRange | Self::P010FullRange => vec![
                (width, height, 2),
                (width.div_ceil(2), height.div_ceil(2), 4),
            ],
        }
    }
}

/// One plane of a mapped frame: `rows` rows of `row_bytes` pixel bytes, each starting `stride`
/// bytes after the one before. The bytes between `row_bytes` and `stride` are padding (the
/// platform aligns `stride`, so readers never compute it from the width).
#[derive(Debug, Clone, Copy)]
pub struct Plane<'a> {
    pub data: &'a [u8],
    pub stride: usize,
    pub row_bytes: usize,
    pub rows: u32,
}

impl<'a> Plane<'a> {
    /// The pixel bytes of every row, top-down, without the padding.
    pub fn rows(&self) -> impl Iterator<Item = &'a [u8]> + use<'a> {
        let (data, stride, row_bytes) = (self.data, self.stride, self.row_bytes);
        (0..self.rows as usize).map(move |r| &data[r * stride..r * stride + row_bytes])
    }
}

/// The planes of a [`FrameBuffer`] readable on the CPU (`FrameBuffer::map_read()`); the mapping
/// ends when this is dropped.
#[derive(Debug)]
pub struct MappedFrame<'a> {
    planes: Vec<Plane<'a>>,
    /// Unlocks the base address after the planes (macOS storage).
    #[cfg(target_os = "macos")]
    _lock: Option<crate::macos::send::BaseAddressLock<'a>>,
}

impl<'a> MappedFrame<'a> {
    pub fn planes(&self) -> &[Plane<'a>] {
        &self.planes
    }
}

/// A frame of pixels: a buffer of the compositor's output pool, handed to the sink in `EncodeJob`.
/// macOS storage: a `CVPixelBuffer` newtype from `src/macos/send.rs`; tests without Apple frameworks
/// use the `test-mocks` `Vec<u8>`.
#[derive(Debug)]
pub struct FrameBuffer {
    width: u32,
    height: u32,
    format: PixelFormat,
    storage: Storage,
}

#[derive(Debug)]
enum Storage {
    /// Pure-Rust storage for tests without Apple frameworks (feature `test-mocks`).
    #[cfg(any(test, feature = "test-mocks"))]
    Vec { stride: usize, data: Vec<u8> },
    /// A buffer of the output pool.
    #[cfg(target_os = "macos")]
    Pixel(crate::macos::send::PixelBuffer),
}

impl FrameBuffer {
    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn format(&self) -> PixelFormat {
        self.format
    }

    /// Maps the pixels for reading on the CPU (macOS: `CVPixelBufferLockBaseAddress` with
    /// `ReadOnly`): one plane per [`PixelFormat::planes`] entry.
    pub fn map_read(&self) -> Result<MappedFrame<'_>, PipelineError> {
        let shapes = self.format.planes(self.width, self.height);
        match self.storage {
            #[cfg(any(test, feature = "test-mocks"))]
            Storage::Vec { stride, ref data } => {
                let (w, h, bpp) = shapes[0];
                Ok(MappedFrame {
                    planes: vec![Plane {
                        data,
                        stride,
                        row_bytes: w as usize * bpp,
                        rows: h,
                    }],
                    #[cfg(target_os = "macos")]
                    _lock: None,
                })
            }
            #[cfg(target_os = "macos")]
            Storage::Pixel(ref buffer) => {
                let lock = buffer.lock_read()?;
                if lock.planes.len() != shapes.len() {
                    return Err(PipelineError::internal(format!(
                        "CVPixelBuffer {}x{} {:?}: {} planes",
                        self.width,
                        self.height,
                        self.format,
                        lock.planes.len()
                    )));
                }
                let mut planes = Vec::with_capacity(shapes.len());
                for (&(data, stride), &(w, h, bpp)) in lock.planes.iter().zip(&shapes) {
                    let row_bytes = w as usize * bpp;
                    let needed = (h as usize - 1) * stride + row_bytes;
                    if stride < row_bytes || data.len() < needed {
                        return Err(PipelineError::internal(format!(
                            "CVPixelBuffer {}x{} {:?}: a plane of {} bytes with stride {stride}",
                            self.width,
                            self.height,
                            self.format,
                            data.len()
                        )));
                    }
                    planes.push(Plane {
                        data,
                        stride,
                        row_bytes,
                        rows: h,
                    });
                }
                Ok(MappedFrame {
                    planes,
                    _lock: Some(lock),
                })
            }
        }
    }

    /// A buffer of the output pool: `32BGRA` or `420v`; or a frame of the clip decoder: `420v`,
    /// `x420`, `420f` or `xf20`. Anything else is an engine invariant: code 6.
    #[cfg(target_os = "macos")]
    pub fn from_pixel_buffer(
        buffer: crate::macos::send::PixelBuffer,
    ) -> Result<Self, PipelineError> {
        const BGRA: u32 = u32::from_be_bytes(*b"BGRA");
        const NV12: u32 = u32::from_be_bytes(*b"420v");
        const P010: u32 = u32::from_be_bytes(*b"x420");
        const NV12_FULL: u32 = u32::from_be_bytes(*b"420f");
        const P010_FULL: u32 = u32::from_be_bytes(*b"xf20");
        let (w, h) = (buffer.width(), buffer.height());
        let format = match buffer.pixel_format() {
            BGRA => PixelFormat::Bgra8Unorm,
            NV12 => PixelFormat::Nv12VideoRange,
            P010 => PixelFormat::P010VideoRange,
            NV12_FULL => PixelFormat::Nv12FullRange,
            P010_FULL => PixelFormat::P010FullRange,
            other => {
                return Err(PipelineError::internal(format!(
                    "pixel buffer {w}x{h} of format {other:#x}; only 32BGRA, 420v, x420, 420f and xf20"
                )));
            }
        };
        if w == 0 || h == 0 || w > u32::MAX as usize || h > u32::MAX as usize {
            return Err(PipelineError::internal(format!(
                "pool buffer {w}x{h} of format {:#x}",
                buffer.pixel_format()
            )));
        }
        Ok(Self {
            width: w as u32,
            height: h as u32,
            format,
            storage: Storage::Pixel(buffer),
        })
    }

    /// The `CVPixelBuffer` of a pool buffer, for the compositor's target texture
    /// (`CVMetalTextureCache`); `None` for other storage.
    #[cfg(target_os = "macos")]
    pub fn pixel_buffer(&self) -> Option<&crate::macos::send::PixelBuffer> {
        match &self.storage {
            Storage::Pixel(buffer) => Some(buffer),
            #[cfg(any(test, feature = "test-mocks"))]
            Storage::Vec { .. } => None,
        }
    }

    /// A frame in a `Vec<u8>` (`test-mocks`): `height` rows of `width` pixels, each row `stride`
    /// bytes after the one before; the last row may end without padding. One plane only: a planar
    /// format or a size that does not fit is an engine invariant: code 6.
    #[cfg(any(test, feature = "test-mocks"))]
    pub fn from_vec(
        width: u32,
        height: u32,
        format: PixelFormat,
        stride: usize,
        data: Vec<u8>,
    ) -> Result<Self, PipelineError> {
        let row_bytes = width as usize * format.bytes_per_pixel();
        let needed = (height as usize)
            .checked_sub(1)
            .map(|rows| rows * stride + row_bytes);
        if width == 0
            || format.planes(width, height).len() != 1
            || stride < row_bytes
            || needed.is_none_or(|n| data.len() < n)
        {
            return Err(PipelineError::internal(format!(
                "frame buffer {width}x{height} {format:?} with stride {stride} and {} bytes",
                data.len()
            )));
        }
        Ok(Self {
            width,
            height,
            format,
            storage: Storage::Vec { stride, data },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn map_read_gives_the_rows_without_padding() {
        // 2x2 BGRA, stride 12: 4 padding bytes per row, none after the last row.
        let mut data = vec![0xEE; 12 + 8];
        data[..8].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        data[12..20].copy_from_slice(&[9, 10, 11, 12, 13, 14, 15, 16]);
        let buf = FrameBuffer::from_vec(2, 2, PixelFormat::Bgra8Unorm, 12, data).unwrap();
        let mapped = buf.map_read().unwrap();
        let [plane] = mapped.planes() else {
            panic!("one plane")
        };
        assert_eq!((plane.stride, plane.row_bytes, plane.rows), (12, 8, 2));
        let rows: Vec<&[u8]> = plane.rows().collect();
        assert_eq!(
            rows,
            [
                &[1, 2, 3, 4, 5, 6, 7, 8][..],
                &[9, 10, 11, 12, 13, 14, 15, 16]
            ]
        );
    }

    #[test]
    fn a_size_that_does_not_fit_is_code_6() {
        let bgra = PixelFormat::Bgra8Unorm;
        for (w, h, stride, len) in [(2, 2, 7, 16), (2, 2, 8, 15), (0, 1, 0, 0), (2, 2, 12, 19)] {
            let e = FrameBuffer::from_vec(w, h, bgra, stride, vec![0; len]).unwrap_err();
            assert_eq!(e.exit_code(), 6, "{w}x{h} stride {stride} len {len}");
        }
        assert!(FrameBuffer::from_vec(2, 2, bgra, 12, vec![0; 20]).is_ok());
        // The mock storage holds one plane: `420v` is two.
        let nv12 = PixelFormat::Nv12VideoRange;
        assert_eq!(
            FrameBuffer::from_vec(2, 2, nv12, 2, vec![0; 6])
                .unwrap_err()
                .exit_code(),
            6
        );
    }

    #[test]
    fn nv12_planes_are_full_size_y_and_half_size_cbcr() {
        let nv12 = PixelFormat::Nv12VideoRange;
        assert_eq!(nv12.planes(4, 2), [(4, 2, 1), (2, 1, 2)]);
        // Odd sides round the chroma up.
        assert_eq!(nv12.planes(5, 3), [(5, 3, 1), (3, 2, 2)]);
        assert_eq!(PixelFormat::Bgra8Unorm.planes(5, 3), [(5, 3, 4)]);
    }
}
