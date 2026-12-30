//! The macOS clip decoder: `AVAssetReader` + `AVAssetReaderTrackOutput` returning `420v`/`x420` buffers (`420f`/`xf20`
//! for a full-range source) backed by an `IOSurface` and Metal-compatible (`kCVPixelBufferIOSurfacePropertiesKey: {}`,
//! `kCVPixelBufferMetalCompatibilityKey: true`), never locked on the CPU (the compositor samples them through
//! `CVMetalTextureCache`). Every Objective-C call that can throw runs under `objc2::exception::catch` (an `NSException`
//! of `AVAssetReader` is `Encoder`, code 4) and in an autorelease pool.

use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2_av_foundation::{
    AVAssetReader, AVAssetReaderStatus, AVAssetReaderTrackOutput, AVAssetTrack,
    AVMediaCharacteristicContainsAlphaChannel, AVMediaTypeVideo, AVURLAsset,
};
use objc2_core_foundation::{
    CFBoolean, CFData, CFDictionary, CFNumber, CFRetained, CFString, CFType,
};
use objc2_core_media::{
    CMFormatDescription, CMTime, CMTimeFlags, CMTimeRange,
    kCMFormatDescriptionExtension_BitsPerComponent, kCMFormatDescriptionExtension_Depth,
    kCMFormatDescriptionExtension_FullRangeVideo,
    kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms,
    kCMFormatDescriptionExtension_TransferFunction, kCMFormatDescriptionExtension_YCbCrMatrix,
    kCMTimePositiveInfinity,
};
use objc2_core_video::{
    CVPixelBuffer, kCVImageBufferChromaLocation_Center, kCVImageBufferChromaLocationTopFieldKey,
    kCVImageBufferTransferFunction_ITU_R_2100_HLG, kCVImageBufferTransferFunction_SMPTE_ST_2084_PQ,
    kCVImageBufferYCbCrMatrix_ITU_R_601_4, kCVImageBufferYCbCrMatrix_ITU_R_2020,
    kCVImageBufferYCbCrMatrixKey, kCVPixelBufferIOSurfacePropertiesKey,
    kCVPixelBufferMetalCompatibilityKey, kCVPixelBufferPixelFormatTypeKey,
    kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
    kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
    kCVPixelFormatType_420YpCbCr10BiPlanarFullRange,
    kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange,
};
use objc2_foundation::{NSArray, NSDictionary, NSError, NSString, NSURL};
use oxtrope_core::macos::send::PixelBuffer;
use oxtrope_core::{ErrorContext, FrameBuffer, PipelineError, missing_folder};

use crate::video::{ClipInfo, ClipReader, DecodedFrame, FrameTime, Pts, YuvColor, quarter_turn};

/// How long loading a clip's tracks may take.
const LOAD_WAIT: Duration = Duration::from_secs(30);

/// The containers `AVAssetReader` is used for.
const CONTAINERS: [&str; 3] = ["mp4", "mov", "m4v"];

const fn fourcc(s: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*s)
}

/// H.264, HEVC and ProRes sample descriptions.
const H264: [u32; 2] = [fourcc(b"avc1"), fourcc(b"avc3")];
const HEVC: [u32; 2] = [fourcc(b"hvc1"), fourcc(b"hev1")];
const PRORES: [u32; 6] = [
    fourcc(b"apco"),
    fourcc(b"apcs"),
    fourcc(b"apcn"),
    fourcc(b"apch"),
    fourcc(b"ap4h"),
    fourcc(b"ap4x"),
];

fn encoder_error(msg: String) -> PipelineError {
    PipelineError::Encoder {
        ctx: ErrorContext::default(),
        msg,
        source: None,
    }
}

/// Runs `f` in an autorelease pool under `objc2::exception::catch`: an `NSException` of
/// `AVAssetReader` is `Encoder`.
fn objc<T>(path: &Path, f: impl FnOnce() -> Result<T, PipelineError>) -> Result<T, PipelineError> {
    objc2::rc::autoreleasepool(|_| {
        objc2::exception::catch(AssertUnwindSafe(f)).map_err(|e| {
            encoder_error(format!(
                "AVAssetReader on {}: Objective-C exception {e:?}",
                path.display()
            ))
        })?
    })
}

fn describe(e: Option<Retained<NSError>>) -> String {
    e.map_or_else(
        || "no error".to_owned(),
        |e| e.localizedDescription().to_string(),
    )
}

/// The clip's video track, checked.
struct Track {
    asset: Retained<AVURLAsset>,
    track: Retained<AVAssetTrack>,
    info: ClipInfo,
    /// Read as `x420`/`xf20`: a source of more than 8 bits per sample.
    ten_bit: bool,
    /// Read as `420f`/`xf20`: the sample description says `FullRangeVideo`.
    full_range: bool,
    /// One nominal sample duration (`1 / nominalFrameRate`, else `minFrameDuration`).
    frame_duration: CMTime,
    /// The start and the end of the track's time range.
    start: CMTime,
    end: CMTime,
}

/// The clip at `path` as the decoder reads it: an MP4, MOV or M4V whose video track is H.264, HEVC or
/// ProRes, else code 2 with its path; a source with alpha (ProRes 4444 with alpha, HEVC with alpha) is code
/// 2 (the `Video` layer is opaque); a track whose `preferredTransform` is not a quarter turn or a mirror is
/// code 2 too (its display rectangle has corners outside the frame: an alpha source); a BT.2020 matrix or a
/// PQ/HLG transfer is code 2 (out of scope). A missing file is code 1 with its full path (as an image's).
pub fn probe_clip(path: &Path) -> Result<ClipInfo, PipelineError> {
    open_track(path).map(|t| t.info)
}

fn unsupported(path: &Path, why: &str) -> PipelineError {
    PipelineError::usage(format!(
        "clip {}: {why}; <Video> reads MP4, MOV or M4V files with H.264, HEVC (8- or 10-bit) or \
         ProRes",
        path.display()
    ))
}

fn open_track(path: &Path) -> Result<Track, PipelineError> {
    if !path.is_file() {
        return Err(PipelineError::Scene {
            ctx: ErrorContext::default(),
            msg: format!(
                "clip {} does not exist or is not a file{}",
                path.display(),
                missing_folder(path)
            ),
        });
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase);
    if !ext.as_deref().is_some_and(|e| CONTAINERS.contains(&e)) {
        return Err(unsupported(path, "not an .mp4, .mov or .m4v file"));
    }
    let text = path
        .to_str()
        .ok_or_else(|| unsupported(path, "a path that is not UTF-8"))?;
    let asset = objc(path, || {
        let url = NSURL::fileURLWithPath(&NSString::from_str(text));
        // SAFETY: a file URL and no options.
        Ok(unsafe { AVURLAsset::URLAssetWithURL_options(&url, None) })
    })?;
    let tracks = load_video_tracks(path, &asset)?;
    let track = objc(path, || Ok(tracks.firstObject()))?
        .ok_or_else(|| unsupported(path, "no video track"))?;
    objc(path, || check_track(path, asset.clone(), track))
}

/// `loadTracksWithMediaType:completionHandler:`, waited for at most [`LOAD_WAIT`]; the array is
/// then read on this thread (the handler sends only the outcome, no Apple object).
fn load_video_tracks(
    path: &Path,
    asset: &AVURLAsset,
) -> Result<Retained<NSArray<AVAssetTrack>>, PipelineError> {
    let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);
    // SAFETY: AVFoundation's own constant.
    let video = unsafe { AVMediaTypeVideo }
        .ok_or_else(|| encoder_error("AVFoundation without AVMediaTypeVideo".to_owned()))?;
    objc(path, || {
        let block = RcBlock::new(
            move |tracks: *mut NSArray<AVAssetTrack>, error: *mut NSError| {
                // No panic leaves an FFI callback; the body is a send.
                let _ = oxtrope_core::catch_panic(|| {
                    objc2::rc::autoreleasepool(|_| {
                        let sent = if tracks.is_null() {
                            // SAFETY: AVFoundation passes an error or nil, alive for the call.
                            Err(describe(unsafe { Retained::retain(error) }))
                        } else {
                            Ok(())
                        };
                        let _ = tx.try_send(sent);
                    });
                });
            },
        );
        // SAFETY: a media type constant and a block AVFoundation copies and calls once.
        unsafe { asset.loadTracksWithMediaType_completionHandler(video, &block) };
        Ok(())
    })?;
    match rx.recv_timeout(LOAD_WAIT) {
        Ok(Ok(())) => objc(path, || {
            // The tracks are loaded: the synchronous accessor returns them without blocking.
            // SAFETY: a media type constant.
            #[allow(deprecated)]
            Ok(unsafe { asset.tracksWithMediaType(video) })
        }),
        Ok(Err(why)) => Err(unsupported(
            path,
            &format!("AVFoundation cannot open it ({why})"),
        )),
        Err(_) => Err(encoder_error(format!(
            "clip {}: its tracks did not load within {} s",
            path.display(),
            LOAD_WAIT.as_secs()
        ))),
    }
}

fn extension(desc: &CMFormatDescription, key: &CFString) -> Option<CFRetained<CFType>> {
    // SAFETY: a valid format description and key.
    unsafe { desc.extension(key) }.map(|v| {
        // SAFETY: a property list object is a CF object.
        unsafe { CFRetained::cast_unchecked::<CFType>(v) }
    })
}

fn number_of(v: Option<CFRetained<CFType>>) -> Option<i64> {
    v.and_then(|v| v.downcast_ref::<CFNumber>().and_then(CFNumber::as_i64))
}

fn string_is(v: Option<&CFType>, want: &CFString) -> bool {
    v.and_then(|v| v.downcast_ref::<CFString>())
        .is_some_and(|s| s == want)
}

/// `bitDepthLumaMinus8 + 8` of an HEVC sample description's `hvcC` record
/// (ISO/IEC 14496-15 §8.3.3.1: byte 17, low 3 bits).
fn hevc_bit_depth(desc: &CMFormatDescription) -> Option<u8> {
    let atoms = extension(
        desc,
        // SAFETY: CoreMedia's own constant.
        unsafe { kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms },
    )?;
    let atoms = atoms.downcast::<CFDictionary>().ok()?;
    // SAFETY: the dictionary's keys are atom names (`CFString`), its values CF objects.
    let atoms = unsafe { atoms.cast_unchecked::<CFString, CFType>() };
    let hvcc = atoms.get(&CFString::from_str("hvcC"))?;
    let data = hvcc.downcast_ref::<CFData>()?;
    let bytes = data.to_vec();
    bytes.get(17).map(|b| (b & 7) + 8)
}

fn check_track(
    path: &Path,
    asset: Retained<AVURLAsset>,
    track: Retained<AVAssetTrack>,
) -> Result<Track, PipelineError> {
    // SAFETY: a loaded track of this asset; its format descriptions are `CMFormatDescription`s.
    let descs = unsafe { track.formatDescriptions() };
    let desc = descs
        .firstObject()
        .ok_or_else(|| unsupported(path, "a video track without a sample description"))?;
    // SAFETY: the objects of `formatDescriptions` are `CMFormatDescription`s.
    let desc: &CMFormatDescription = unsafe { &*Retained::as_ptr(&desc).cast() };
    // SAFETY: a valid format description.
    let codec = unsafe { desc.media_sub_type() };
    let name = String::from_utf8_lossy(&codec.to_be_bytes()).into_owned();
    let prores = PRORES.contains(&codec);
    if !(H264.contains(&codec) || HEVC.contains(&codec) || prores) {
        return Err(unsupported(path, &format!("video codec '{name}'")));
    }
    // SAFETY: AVFoundation's own constant.
    let alpha_key = unsafe { AVMediaCharacteristicContainsAlphaChannel };
    // SAFETY: a loaded track and a media characteristic.
    let tagged_alpha = alpha_key.is_some_and(|k| unsafe { track.hasMediaCharacteristic(k) });
    // ProRes 4444 with alpha has a sample depth of 32 (24 without).
    // SAFETY: CoreMedia's own constant.
    let depth = number_of(extension(desc, unsafe {
        kCMFormatDescriptionExtension_Depth
    }));
    if tagged_alpha || (prores && depth == Some(32)) {
        return Err(PipelineError::usage(format!(
            "clip {}: a source with alpha ('{name}') is not supported yet: \
             the Video layer is opaque, alpha needs a second decode format and a blended layer; draw \
             the frames as PNG files with a Sprite",
            path.display()
        )));
    }
    // SAFETY: CoreMedia's own constants.
    let (matrix, transfer) = unsafe {
        (
            extension(desc, kCMFormatDescriptionExtension_YCbCrMatrix),
            extension(desc, kCMFormatDescriptionExtension_TransferFunction),
        )
    };
    // SAFETY: CoreVideo's own constants.
    let hdr = unsafe {
        string_is(matrix.as_deref(), kCVImageBufferYCbCrMatrix_ITU_R_2020)
            || string_is(
                transfer.as_deref(),
                kCVImageBufferTransferFunction_SMPTE_ST_2084_PQ,
            )
            || string_is(
                transfer.as_deref(),
                kCVImageBufferTransferFunction_ITU_R_2100_HLG,
            )
    };
    if hdr {
        return Err(unsupported(
            path,
            "a BT.2020 or PQ/HLG (HDR) source, out of scope",
        ));
    }
    // SAFETY: a loaded track.
    let (size, turn, range) = unsafe {
        (
            track.naturalSize(),
            track.preferredTransform(),
            track.timeRange(),
        )
    };
    let (w, h) = (size.width.round(), size.height.round());
    if !(w >= 1.0
        && h >= 1.0
        && w <= f64::from(crate::MAX_TEXTURE_SIDE)
        && h <= f64::from(crate::MAX_TEXTURE_SIDE))
    {
        return Err(unsupported(path, &format!("a frame of {w}x{h} px")));
    }
    // A quarter turn or a mirror is drawn; another angle leaves the display rectangle's corners
    // outside the frame, which an opaque layer cannot draw.
    let Some(((dw, dh), turn)) = quarter_turn(turn.a, turn.b, turn.c, turn.d, w as u32, h as u32)
    else {
        return Err(PipelineError::usage(format!(
            "clip {}: its preferredTransform [{} {} {} {}] turns it by an angle other than a \
             quarter turn, which is not supported yet: such a track leaves \
             transparent corners and the Video layer is opaque; turn an upright file with a Group",
            path.display(),
            turn.a,
            turn.b,
            turn.c,
            turn.d
        )));
    };
    // SAFETY: CoreMedia's own constant.
    let bits = number_of(extension(desc, unsafe {
        kCMFormatDescriptionExtension_BitsPerComponent
    }));
    let ten_bit = prores
        || bits.is_some_and(|b| b > 8)
        || (HEVC.contains(&codec) && hevc_bit_depth(desc).is_some_and(|b| b > 8));
    // SAFETY: CoreMedia's own constant.
    let full_range = extension(desc, unsafe {
        kCMFormatDescriptionExtension_FullRangeVideo
    })
    .and_then(|v| v.downcast_ref::<CFBoolean>().map(CFBoolean::as_bool))
    .unwrap_or(false);
    // SAFETY: `CMTimeAdd` only computes a value.
    let end = unsafe { CMTime::add(range.start, range.duration) };
    // SAFETY: a loaded track; `CMTimeMakeWithSeconds` only builds a value.
    let frame_duration = unsafe {
        let rate = track.nominalFrameRate();
        if rate > 0.0 {
            CMTime::with_seconds(1.0 / f64::from(rate), 600_000)
        } else {
            track.minFrameDuration()
        }
    };
    Ok(Track {
        asset,
        track,
        info: ClipInfo {
            width: dw,
            height: dh,
            turn,
        },
        ten_bit,
        full_range,
        frame_duration,
        start: range.start,
        end,
    })
}

/// The reader of one decoder thread: a new `AVAssetReader` at each restart, with `timeRange = [t,
/// ∞)`.
pub struct AvReader {
    path: PathBuf,
    /// `None` only while dropping (its objects go in a pool).
    track: Option<Track>,
    reader: Option<(Retained<AVAssetReader>, Retained<AVAssetReaderTrackOutput>)>,
    /// From the clip's first buffer.
    color: Option<YuvColor>,
    /// Samples read since the reader opened (the test probes count them).
    #[cfg(any(test, feature = "test-probes"))]
    read: u32,
    #[cfg(any(test, feature = "test-probes"))]
    probe: probe::ClipProbe,
}

impl std::fmt::Debug for AvReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AvReader")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl AvReader {
    /// Opens and checks the clip ([`probe_clip`]) on the calling thread, which owns the reader.
    pub fn open(path: &Path) -> Result<Self, PipelineError> {
        let track = open_track(path)?;
        Ok(Self {
            path: path.to_path_buf(),
            track: Some(track),
            reader: None,
            color: None,
            #[cfg(any(test, feature = "test-probes"))]
            read: 0,
            #[cfg(any(test, feature = "test-probes"))]
            probe: probe::ClipProbe::take(path),
        })
    }

    fn track(&self) -> Result<&Track, PipelineError> {
        self.track
            .as_ref()
            .ok_or_else(|| PipelineError::internal("a clip reader used while dropping"))
    }
}

/// The decompression settings of a track: its own range and depth (`420v`, `x420`, `420f`,
/// `xf20`), so VideoToolbox converts neither, IOSurface-backed and Metal-compatible.
fn output_settings(track: &Track) -> CFRetained<CFDictionary<CFString, CFType>> {
    let format = match (track.ten_bit, track.full_range) {
        (false, false) => kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        (true, false) => kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange,
        (false, true) => kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
        (true, true) => kCVPixelFormatType_420YpCbCr10BiPlanarFullRange,
    };
    let format = CFNumber::new_i32(format as i32);
    let empty: CFRetained<CFDictionary<CFString, CFType>> = CFDictionary::empty();
    let yes = CFBoolean::new(true);
    // SAFETY: CoreVideo's own key constants.
    let keys = unsafe {
        [
            kCVPixelBufferPixelFormatTypeKey,
            kCVPixelBufferIOSurfacePropertiesKey,
            kCVPixelBufferMetalCompatibilityKey,
        ]
    };
    CFDictionary::<CFString, CFType>::from_slices(
        &keys,
        &[format.as_ref(), empty.as_ref(), yes.as_ref()],
    )
}

/// The color tags of a clip's first buffer its format does not carry.
fn color_of(buffer: &CVPixelBuffer) -> YuvColor {
    // SAFETY: a valid buffer and CoreVideo's own keys; a null mode pointer is allowed.
    let (matrix, chroma) = unsafe {
        (
            buffer.attachment(kCVImageBufferYCbCrMatrixKey, std::ptr::null_mut()),
            buffer.attachment(
                kCVImageBufferChromaLocationTopFieldKey,
                std::ptr::null_mut(),
            ),
        )
    };
    YuvColor {
        // An untagged matrix is BT.709 (Oxtrope's choice for an SDR source).
        // SAFETY: CoreVideo's own constants.
        bt601: unsafe { string_is(matrix.as_deref(), kCVImageBufferYCbCrMatrix_ITU_R_601_4) },
        // Any location but `Center` is drawn as `Left`, the H.264/HEVC default.
        // SAFETY: CoreVideo's own constant.
        chroma_center: unsafe { string_is(chroma.as_deref(), kCVImageBufferChromaLocation_Center) },
    }
}

impl Drop for AvReader {
    fn drop(&mut self) {
        let path = self.path.clone();
        let reader = self.reader.take();
        let track = self.track.take();
        // The reader's and the track's objects go in a pool on this thread.
        let _ = objc(&path, || {
            if let Some((r, output)) = reader {
                // SAFETY: a reader of this thread.
                unsafe { r.cancelReading() };
                drop((r, output));
            }
            drop(track);
            Ok(())
        });
    }
}

impl ClipReader for AvReader {
    fn frame_duration(&self) -> Option<Pts> {
        let track = self.track.as_ref()?;
        let d = track.frame_duration;
        (d.flags.contains(CMTimeFlags::Valid) && d.timescale > 0 && d.value > 0).then_some(Pts {
            value: d.value,
            timescale: d.timescale,
        })
    }

    fn first_time(&self) -> Option<Pts> {
        let start = self.track.as_ref()?.start;
        (start.flags.contains(CMTimeFlags::Valid) && start.timescale > 0).then_some(Pts {
            value: start.value,
            timescale: start.timescale,
        })
    }

    fn start(&mut self, from: FrameTime) -> Result<(), PipelineError> {
        let path = self.path.clone();
        if let Some((old, _)) = self.reader.take() {
            objc(&path, || {
                // SAFETY: a reader of this thread.
                unsafe { old.cancelReading() };
                Ok(())
            })?;
        }
        let track = self.track()?;
        let settings = output_settings(track);
        let reader = objc(&path, || {
            // The start, never after `from` ([`FrameTime::start_pts`]); before the track's first sample, at
            // that sample; past the track's end, at its last sample (shown one tick before the end).
            let at = from.start_pts();
            // SAFETY: `CMTimeMake` only builds a value.
            let start = unsafe { CMTime::new(at.value, at.timescale) };
            let (first, end) = (track.start, track.end);
            let valid = |t: CMTime| t.flags.contains(CMTimeFlags::Valid) && t.timescale > 0;
            // SAFETY: valid times; `CMTimeCompare`, `CMTimeSubtract` only compute values.
            let start = unsafe {
                if valid(end) && CMTime::compare(start, end) >= 0 {
                    CMTime::subtract(end, CMTime::new(1, end.timescale))
                } else if valid(first) && CMTime::compare(start, first) < 0 {
                    first
                } else {
                    start
                }
            };
            // SAFETY: an asset loaded on this thread.
            let reader = unsafe { AVAssetReader::assetReaderWithAsset_error(&track.asset) }
                .map_err(|e| {
                    encoder_error(format!(
                        "AVAssetReader on {}: {}",
                        path.display(),
                        e.localizedDescription()
                    ))
                })?;
            // SAFETY: the dictionary's keys are `CFString`s (bridged to `NSString`) and its
            // values property-list objects, as the output settings take them.
            let settings: &NSDictionary<NSString, objc2::runtime::AnyObject> =
                unsafe { &*CFRetained::as_ptr(&settings).as_ptr().cast() };
            // SAFETY: a video track of the reader's asset and decompression settings; the reader is
            // new, so its time range and outputs may be set.
            unsafe {
                let output =
                    AVAssetReaderTrackOutput::assetReaderTrackOutputWithTrack_outputSettings(
                        &track.track,
                        Some(settings),
                    );
                // The buffers are only read (by the GPU): no copy.
                output.setAlwaysCopiesSampleData(false);
                if !reader.canAddOutput(&output) {
                    return Err(encoder_error(format!(
                        "AVAssetReader on {}: cannot add the track output: {}",
                        path.display(),
                        describe(reader.error())
                    )));
                }
                reader.addOutput(&output);
                reader.setTimeRange(CMTimeRange {
                    start,
                    duration: kCMTimePositiveInfinity,
                });
                if !reader.startReading() {
                    return Err(encoder_error(format!(
                        "AVAssetReader on {}: startReading: {}",
                        path.display(),
                        describe(reader.error())
                    )));
                }
                Ok((reader, output))
            }
        })?;
        self.reader = Some(reader);
        Ok(())
    }

    fn next_frame(&mut self) -> Result<Option<DecodedFrame>, PipelineError> {
        #[cfg(any(test, feature = "test-probes"))]
        {
            self.probe.before(self.read)?;
            self.read += 1;
        }
        let path = self.path.clone();
        let color_slot = &mut self.color;
        let Some((reader, output)) = &self.reader else {
            return Err(PipelineError::internal("next_frame before start"));
        };
        objc(&path, || {
            loop {
                // SAFETY: an output of this thread's started reader.
                let Some(sample) = (unsafe { output.copyNextSampleBuffer() }) else {
                    // SAFETY: as above.
                    let status = unsafe { reader.status() };
                    if status == AVAssetReaderStatus::Completed {
                        return Ok(None);
                    }
                    return Err(encoder_error(format!(
                        "AVAssetReader on {}: status {}: {}",
                        path.display(),
                        status.0,
                        // SAFETY: as above.
                        describe(unsafe { reader.error() })
                    )));
                };
                // SAFETY: a sample buffer of the output.
                let (image, pts) =
                    unsafe { (sample.image_buffer(), sample.presentation_time_stamp()) };
                // A sample without an image (or a time) draws nothing: the next one.
                let Some(image) = image else { continue };
                if !pts.flags.contains(CMTimeFlags::Valid) || pts.timescale <= 0 {
                    continue;
                }
                let buffer = PixelBuffer::new(image);
                let color = *color_slot.get_or_insert_with(|| color_of(buffer.buffer()));
                let buffer = FrameBuffer::from_pixel_buffer(buffer)?;
                return Ok(Some(DecodedFrame {
                    buffer,
                    color,
                    pts: Pts {
                        value: pts.value,
                        timescale: pts.timescale,
                    },
                }));
            }
        })
    }
}

/// Fault probes of the decoder thread: test builds of this crate and the `test-probes` feature (the
/// engine's pipeline tests) only.
#[cfg(any(test, feature = "test-probes"))]
pub mod probe {
    use std::collections::HashMap;
    use std::path::{Path, PathBuf};
    use std::sync::{LazyLock, Mutex};
    use std::time::Duration;

    use oxtrope_core::PipelineError;

    /// What the next reader of a clip does wrong on purpose, counted in samples read.
    #[derive(Debug, Default, Clone, Copy)]
    pub struct ClipProbe {
        /// Panics before reading this sample.
        pub panic_at: Option<u32>,
        /// Raises an `NSException` inside `objc2::exception::catch` before reading this sample.
        pub nsexception_at: Option<u32>,
        /// Sleeps this long before every sample.
        pub delay: Option<Duration>,
    }

    static FOR_PATH: LazyLock<Mutex<HashMap<PathBuf, ClipProbe>>> = LazyLock::new(Mutex::default);

    impl ClipProbe {
        /// The next reader opened on `path`, on any thread.
        pub fn arm_for(path: &Path, p: ClipProbe) {
            FOR_PATH
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(path.to_path_buf(), p);
        }

        pub(super) fn take(path: &Path) -> Self {
            FOR_PATH
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(path)
                .unwrap_or_default()
        }

        pub(super) fn before(&self, read: u32) -> Result<(), PipelineError> {
            if let Some(d) = self.delay {
                std::thread::sleep(d);
            }
            if self.panic_at == Some(read) {
                panic!("decoder probe");
            }
            if self.nsexception_at == Some(read) {
                return super::objc(Path::new("probe"), || {
                    use objc2::rc::Retained;
                    use objc2::runtime::AnyObject;
                    use objc2::{class, msg_send};
                    use objc2_foundation::NSString;
                    let name = NSString::from_str("OxtropeProbe");
                    let reason = NSString::from_str("decoder probe");
                    // SAFETY: `+[NSException exceptionWithName:reason:userInfo:]` with two strings
                    // and nil; the result is an `NSException`, which `throw` raises.
                    let e: Retained<AnyObject> = unsafe {
                        msg_send![class!(NSException), exceptionWithName: &*name, reason: &*reason, userInfo: std::ptr::null::<AnyObject>()]
                    };
                    // SAFETY: an `NSException` is an Objective-C exception object.
                    let e = unsafe { Retained::cast_unchecked::<objc2::exception::Exception>(e) };
                    objc2::exception::throw(e)
                });
            }
            Ok(())
        }
    }
}
