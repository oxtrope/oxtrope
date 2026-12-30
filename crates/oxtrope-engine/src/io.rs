//! The `io` pool: a `rayon` pool that decodes images and rasterizes the loaders' SVG images. Holds nothing
//! of the JS thread; `decode_images` hands it work from the libuv pool (`pool.install`), and the JS thread
//! the rows of a first sRGB conversion.

use std::path::PathBuf;
use std::sync::Arc;

use oxtrope_assets::{ImageColor, ImagePixels};
use oxtrope_compositor::fonts::{FontLibrary, FontWarnings};
use oxtrope_compositor::raster::{STACK_SIZE, rasterize_svg_image};
use oxtrope_core::{ErrorContext, PipelineError, SvgDocument};
use rayon::prelude::*;

use crate::platform::guarded;

/// One image to decode: a resolved file, or bytes (`blob:`).
#[derive(Debug)]
pub enum DecodeSource {
    Path(PathBuf),
    Bytes(Vec<u8>),
    /// A loader's SVG image, resolved on the JS thread and rasterized here.
    Svg(Box<SvgRaster>),
    /// A source the JS thread already refused (an SVG image whose document does not resolve):
    /// its error, in order.
    Failed(Box<PipelineError>),
    /// A job that panics: the pool's panic path under test.
    #[cfg(test)]
    Panic,
}

/// A decoded image, its colour description and the file it came from (`None` for bytes), for the
/// image table.
#[derive(Debug)]
pub struct Decoded {
    pub path: Option<PathBuf>,
    pub pixels: Arc<ImagePixels>,
    pub color: ImageColor,
}

/// A loader's SVG image handed to the decode task: its document with its nested sources resolved on
/// the JS thread, the raster size, and the session's fonts and font warnings.
pub struct SvgRaster {
    pub doc: Arc<SvgDocument>,
    pub size: (u32, u32),
    /// The source's name in errors and warnings.
    pub at: String,
    pub fonts: Arc<FontLibrary>,
    pub warnings: Arc<FontWarnings>,
    pub composition: String,
}

impl std::fmt::Debug for SvgRaster {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SvgRaster")
            .field("at", &self.at)
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

impl SvgRaster {
    /// The raster at its size over the whole document, an sRGB entry without a file; each font
    /// warning written once per session.
    fn rasterize(self) -> Result<Decoded, PipelineError> {
        let (pixels, issues) = rasterize_svg_image(
            &self.doc,
            self.size,
            [0.0, 0.0, 1.0, 1.0],
            (0, 0),
            &self.at,
            &self.fonts,
            ErrorContext::default(),
        )?;
        for (issue, path) in &issues {
            if let Some(line) = self.warnings.first(&self.composition, issue, path) {
                oxtrope_core::log::info(&line);
            }
        }
        Ok(Decoded {
            path: None,
            pixels: Arc::new(pixels),
            color: ImageColor::default(),
        })
    }
}

#[derive(Clone)]
pub struct IoPool(Arc<rayon::ThreadPool>);

impl IoPool {
    pub fn new() -> Result<Self, PipelineError> {
        rayon::ThreadPoolBuilder::new()
            .thread_name(|i| format!("oxtrope-io-{i}"))
            // It draws the loaders' SVG images.
            .stack_size(STACK_SIZE)
            .build()
            .map(|pool| Self(Arc::new(pool)))
            .map_err(|e| PipelineError::internal(format!("io pool: {e}")))
    }

    /// The pool itself, for work the JS thread hands it and waits for: the rows of a first sRGB
    /// conversion.
    pub fn pool(&self) -> &rayon::ThreadPool {
        &self.0
    }

    /// Decodes `sources` in parallel on the pool, in order; the error of the first failing source
    /// (by index, not by time) wins. Each decode is [`guarded`] on its worker thread: an
    /// autorelease pool and `catch_panic`, so a panic is that source's `Internal` error with its
    /// backtrace.
    pub fn decode(&self, sources: Vec<DecodeSource>) -> Result<Vec<Decoded>, PipelineError> {
        let results: Vec<Result<Decoded, PipelineError>> = self.0.install(|| {
            sources
                .into_par_iter()
                .enumerate()
                .map(|(i, source)| {
                    guarded(|| match source {
                        DecodeSource::Path(path) => {
                            let d = oxtrope_assets::decode_file(&path)?;
                            Ok(Decoded {
                                path: Some(path),
                                pixels: Arc::new(d.pixels),
                                color: d.color,
                            })
                        }
                        DecodeSource::Bytes(bytes) => {
                            let d = oxtrope_assets::decode(&bytes, &format!("bytes #{i}"))?;
                            Ok(Decoded {
                                path: None,
                                pixels: Arc::new(d.pixels),
                                color: d.color,
                            })
                        }
                        DecodeSource::Svg(job) => job.rasterize(),
                        DecodeSource::Failed(e) => Err(*e),
                        #[cfg(test)]
                        DecodeSource::Panic => panic!("decode probe"),
                    })
                })
                .collect()
        });
        results.into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn testdata(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../oxtrope-assets/testdata")
            .join(name)
    }

    #[test]
    fn decodes_paths_and_bytes_in_order_on_pool_threads() {
        let pool = IoPool::new().unwrap();
        let bytes = std::fs::read(testdata("gray.png")).unwrap();
        let out = pool
            .decode(vec![
                DecodeSource::Path(testdata("rgba.png")),
                DecodeSource::Bytes(bytes),
                DecodeSource::Path(testdata("rgb.png")),
            ])
            .unwrap();
        let sizes: Vec<_> = out
            .iter()
            .map(|d| (d.path.is_some(), d.pixels.width, d.pixels.height))
            .collect();
        assert_eq!(sizes, [(true, 2, 2), (false, 2, 1), (true, 2, 1)]);
        let on_pool = pool.0.install(|| {
            std::thread::current()
                .name()
                .is_some_and(|n| n.starts_with("oxtrope-io-"))
        });
        assert!(on_pool);
    }

    /// A decode job that panics on a pool thread is caught there, so the batch fails with `Internal`
    /// carrying the backtrace the panic hook stored (the hook logs only a panic outside any
    /// `catch_panic`, and that one stores none).
    #[test]
    fn a_panicking_decode_job_is_internal_with_its_backtrace() {
        oxtrope_core::install_panic_hook();
        let pool = IoPool::new().unwrap();
        let err = pool
            .decode(vec![
                DecodeSource::Path(testdata("rgb.png")),
                DecodeSource::Panic,
            ])
            .unwrap_err();
        assert_eq!(err.code(), "OX_INTERNAL", "{err}");
        assert!(err.to_string().contains("panic: decode probe"), "{err}");
        let backtrace = err.backtrace().expect("a backtrace");
        assert!(backtrace.contains("oxtrope_engine::io"), "{backtrace}");
    }

    #[test]
    fn the_first_failing_source_by_index_names_the_error() {
        let pool = IoPool::new().unwrap();
        // The later source fails fast (no read); the first one fails after a read attempt.
        for _ in 0..20 {
            let err = pool
                .decode(vec![
                    DecodeSource::Path(testdata("missing.png")),
                    DecodeSource::Bytes(b"not an image".to_vec()),
                ])
                .unwrap_err();
            assert!(err.to_string().contains("missing.png"), "{err}");
        }
    }

    #[test]
    fn the_first_error_fails_the_batch() {
        let pool = IoPool::new().unwrap();
        let err = pool
            .decode(vec![
                DecodeSource::Path(testdata("rgb.png")),
                DecodeSource::Bytes(b"not an image".to_vec()),
            ])
            .unwrap_err();
        assert_eq!(err.code(), "OX_SCENE");
    }
}
