//! The sound pass of the MP4 sinks, once per film after the video is closed: the mix of the
//! resolved track list (`AudioMux`) on the CPU. An `AVMutableComposition` places each track (one
//! composition track per track: `insertTimeRange` of its part at its output time), an
//! `AVMutableAudioMix` gives each its gain curve (`setVolume`/`setVolumeRamp`), and
//! `AVAssetReaderAudioMixOutput` reads the mix as LPCM 48 kHz stereo, 32-bit float. A sample over
//! full scale is clipped at full scale here (the caller prints the warning with the time of the
//! first). The mix goes as AAC-LC 192 kbps into an `AVAssetWriter`: with the closed video passed
//! through (`VideoToolboxSink`), or alone into a temporary `.m4a` (`X264PipeSink`, whose `ffmpeg`
//! pass copies it). Runs on the `encode` thread inside `finish`; every AVFoundation call under
//! `objc2::exception::catch`, each pass in an autorelease pool.

use std::path::Path;
use std::time::{Duration, Instant};

use block2::RcBlock;
use crossbeam_channel::{bounded, select};
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2_av_foundation::{
    AVAsset, AVAssetReader, AVAssetReaderAudioMixOutput, AVAssetReaderOutput, AVAssetReaderStatus,
    AVAssetReaderTrackOutput, AVAssetTrack, AVAssetWriter, AVAssetWriterInput, AVAssetWriterStatus,
    AVAudioMixInputParameters, AVFileTypeAppleM4A, AVFileTypeMPEG4, AVMediaTypeAudio,
    AVMediaTypeVideo, AVMutableAudioMix, AVMutableAudioMixInputParameters, AVMutableComposition,
    AVURLAsset, AVURLAssetPreferPreciseDurationAndTimingKey,
};
use objc2_core_media::{
    CMAudioFormatDescriptionGetStreamBasicDescription, CMFormatDescription, CMSampleBuffer, CMTime,
    CMTimeRange, kCMPersistentTrackID_Invalid, kCMTimeZero,
};
use objc2_foundation::{NSArray, NSDictionary, NSNumber, NSString, NSURL};
use oxtrope_core::{CancelHandle, PipelineError, catch_panic, missing_folder};

use super::muxer::{finish_limit, objc, writer_error};
use crate::audio::{AAC_BIT_RATE, Placed, unsupported};
use crate::encoder_error;

// The keys of AVFAudio's `AVAudioSettings.h` (no `objc2` binding in this workspace's crates).
#[link(name = "AVFAudio", kind = "framework")]
unsafe extern "C" {
    static AVFormatIDKey: &'static NSString;
    static AVSampleRateKey: &'static NSString;
    static AVNumberOfChannelsKey: &'static NSString;
    static AVEncoderBitRateKey: &'static NSString;
    static AVLinearPCMBitDepthKey: &'static NSString;
    static AVLinearPCMIsFloatKey: &'static NSString;
    static AVLinearPCMIsBigEndianKey: &'static NSString;
    static AVLinearPCMIsNonInterleaved: &'static NSString;
}

/// `kAudioFormatLinearPCM` and `kAudioFormatMPEG4AAC` (CoreAudio's `AudioFormatID`s).
const LPCM: u32 = u32::from_be_bytes(*b"lpcm");
const AAC: u32 = u32::from_be_bytes(*b"aac ");

/// The mix's sample rate and channels (LPCM 48 kHz stereo, then AAC-LC).
const RATE: u32 = 48_000;
const CHANNELS: u32 = 2;

/// How often the pass looks at its inputs while neither is ready.
const POLL: Duration = Duration::from_millis(1);

fn url(path: &Path) -> Result<Retained<NSURL>, PipelineError> {
    let s = path
        .to_str()
        .ok_or_else(|| PipelineError::internal(format!("path {}", path.display())))?;
    Ok(NSURL::fileURLWithPath(&NSString::from_str(s)))
}

/// An asset with precise duration and timing (the cut at the output's end is measured on it).
fn asset(path: &Path) -> Result<Retained<AVURLAsset>, PipelineError> {
    let url = url(path)?;
    let yes = NSNumber::new_bool(true);
    // SAFETY: AVFoundation's own key; its value is a boolean `NSNumber`.
    let options = NSDictionary::<NSString, AnyObject>::from_slices(
        &[unsafe { AVURLAssetPreferPreciseDurationAndTimingKey }],
        &[yes.as_ref()],
    );
    // SAFETY: a file URL and options of the documented types.
    Ok(unsafe { AVURLAsset::URLAssetWithURL_options(&url, Some(&options)) })
}

/// The first track of `kind` (`AVMediaTypeAudio`/`Video`) of `asset`, loaded synchronously.
fn first_track(
    asset: &AVAsset,
    audio: bool,
) -> Result<Option<Retained<AVAssetTrack>>, PipelineError> {
    // SAFETY: AVFoundation's own constants.
    let kind = unsafe {
        if audio {
            AVMediaTypeAudio
        } else {
            AVMediaTypeVideo
        }
    }
    .ok_or_else(|| encoder_error("AVFoundation without AVMediaTypeAudio/Video"))?;
    #[expect(
        deprecated,
        reason = "the synchronous track list: the pass runs on its own thread"
    )]
    // SAFETY: an asset and a media type; the synchronous form loads the track list on this
    // thread (the `encode` thread may block).
    let tracks = unsafe { asset.tracksWithMediaType(kind) };
    Ok(tracks.firstObject())
}

/// The length in seconds of a track's file (`name` in messages) AVFoundation reads; code 2 for a
/// file it cannot read as sound, checked before the first frame.
pub(crate) fn file_seconds(path: &Path, name: &str) -> Result<f64, PipelineError> {
    if !path.is_file() {
        let why = format!("no such file{}", missing_folder(path));
        return Err(unsupported(name, &why));
    }
    objc2::rc::autoreleasepool(|_| {
        objc(|| {
            let asset = asset(path)?;
            if first_track(&asset, true)?.is_none() {
                return Err(unsupported(name, "no sound track AVFoundation reads"));
            }
            // SAFETY: a URL asset; with precise timing its duration is the file's.
            let seconds = unsafe { asset.duration().seconds() };
            if seconds.is_finite() && seconds > 0.0 {
                Ok(seconds)
            } else {
                Err(unsupported(name, "a sound track without a duration"))
            }
        })
    })
}

/// The channel count of a sound track (its first format description); `None` if unknown.
fn channels(track: &AVAssetTrack) -> Option<u32> {
    // SAFETY: a sound track's format descriptions are audio `CMFormatDescription`s (toll-free);
    // the stream description, when there is one, lives as long as the description.
    unsafe {
        let descriptions = track.formatDescriptions();
        let first = descriptions.firstObject()?;
        let desc: &CMFormatDescription = &*Retained::as_ptr(&first).cast::<CMFormatDescription>();
        let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc);
        asbd.as_ref().map(|a| a.mChannelsPerFrame)
    }
}

fn number(v: u32) -> Retained<NSNumber> {
    NSNumber::new_u32(v)
}

/// The reader's LPCM: 32-bit float little-endian interleaved, 48 kHz stereo. Float, so a sum over
/// full scale reaches this code unclipped (an integer format would clip it unseen).
fn lpcm_settings() -> Retained<NSDictionary<NSString, AnyObject>> {
    let (id, rate, ch, bits) = (number(LPCM), number(RATE), number(CHANNELS), number(32));
    let (yes, no) = (NSNumber::new_bool(true), NSNumber::new_bool(false));
    // SAFETY: AVFAudio's own key constants.
    let keys = unsafe {
        [
            AVFormatIDKey,
            AVSampleRateKey,
            AVNumberOfChannelsKey,
            AVLinearPCMBitDepthKey,
            AVLinearPCMIsFloatKey,
            AVLinearPCMIsBigEndianKey,
            AVLinearPCMIsNonInterleaved,
        ]
    };
    NSDictionary::from_slices(
        &keys,
        &[
            id.as_ref(),
            rate.as_ref(),
            ch.as_ref(),
            bits.as_ref(),
            yes.as_ref(),
            no.as_ref(),
            no.as_ref(),
        ],
    )
}

/// The writer's AAC-LC: 48 kHz stereo at 192 kbps.
fn aac_settings() -> Retained<NSDictionary<NSString, AnyObject>> {
    let (id, rate, ch, br) = (
        number(AAC),
        number(RATE),
        number(CHANNELS),
        number(AAC_BIT_RATE),
    );
    // SAFETY: AVFAudio's own key constants.
    let keys = unsafe {
        [
            AVFormatIDKey,
            AVSampleRateKey,
            AVNumberOfChannelsKey,
            AVEncoderBitRateKey,
        ]
    };
    NSDictionary::from_slices(
        &keys,
        &[id.as_ref(), rate.as_ref(), ch.as_ref(), br.as_ref()],
    )
}

/// One stream of the pass: a reader output into a writer input; the mix's stream clips its float
/// samples at full scale (`clip`).
struct Pump {
    reader: Retained<AVAssetReader>,
    output: Retained<AVAssetReaderOutput>,
    input: Retained<AVAssetWriterInput>,
    done: bool,
    /// Cumulative sample bytes appended to `input` (for `finish_limit`).
    bytes_appended: u64,
    /// `Some` for the mix: the output time of the first clipped sample once one is found.
    clip: Option<Option<f64>>,
}

impl Pump {
    /// Moves samples while the input takes them. `true`: something moved (or the stream ended).
    fn step(&mut self, writer: &AVAssetWriter, what: &str) -> Result<bool, PipelineError> {
        let mut moved = false;
        // SAFETY: a started reader and writer of this thread; `append` only while ready.
        unsafe {
            while !self.done && self.input.isReadyForMoreMediaData() {
                moved = true;
                match self.output.copyNextSampleBuffer() {
                    Some(sample) => {
                        if let Some(first) = &mut self.clip {
                            let at = clip(&sample)?;
                            if first.is_none() {
                                *first = at;
                            }
                        }
                        if !self.input.appendSampleBuffer(&sample)
                            || writer.status() == AVAssetWriterStatus::Failed
                        {
                            return Err(writer_error(&format!("appending {what}"), writer));
                        }
                        let sample_bytes = sample.total_sample_size();
                        self.bytes_appended = self
                            .bytes_appended
                            .saturating_add(u64::try_from(sample_bytes).unwrap_or(u64::MAX));
                    }
                    None => {
                        if self.reader.status() == AVAssetReaderStatus::Failed {
                            let why = self.reader.error().map_or_else(
                                || "no error".to_owned(),
                                |e| e.localizedDescription().to_string(),
                            );
                            return Err(encoder_error(format!(
                                "AVAssetReader of the {what}: {why}"
                            )));
                        }
                        self.input.markAsFinished();
                        self.done = true;
                    }
                }
            }
        }
        Ok(moved)
    }
}

/// Clips the interleaved float samples of one buffer of the mix at full scale (`[-1, 1]`)
/// in place; the output time of its first clipped sample, if any. The buffer is the reader's own
/// copy (`alwaysCopiesSampleData`), so writing into it touches nothing else.
fn clip(sample: &CMSampleBuffer) -> Result<Option<f64>, PipelineError> {
    // SAFETY: a sample buffer of the mix output: 32-bit float interleaved LPCM in its block
    // buffer (the settings of `lpcm_settings`); each contiguous run is written through the
    // pointer CoreMedia gives for it, within its length.
    unsafe {
        let Some(block) = sample.data_buffer() else {
            return Ok(None);
        };
        let total = block.data_length();
        let start = sample.presentation_time_stamp().seconds();
        let frame_bytes = 4 * CHANNELS as usize;
        let mut first = None;
        let mut offset = 0;
        while offset < total {
            let (mut len, mut ptr) = (0usize, std::ptr::null_mut());
            let status = block.data_pointer(offset, &mut len, std::ptr::null_mut(), &mut ptr);
            if status != 0 || ptr.is_null() || len == 0 {
                return Err(encoder_error(format!(
                    "the sound mix: CMBlockBufferGetDataPointer: OSStatus {status}"
                )));
            }
            // A run of whole, aligned floats; anything else is refused, never read as floats.
            if ptr.align_offset(4) != 0 || len % 4 != 0 {
                return Err(encoder_error(format!(
                    "the sound mix: a run of {len} bytes at offset {offset} is not whole aligned \
                     32-bit floats"
                )));
            }
            let floats = std::slice::from_raw_parts_mut(ptr.cast::<f32>(), len / 4);
            for (i, v) in floats.iter_mut().enumerate() {
                if v.abs() > 1.0 {
                    *v = v.clamp(-1.0, 1.0);
                    if first.is_none() {
                        let frame = (offset + 4 * i) / frame_bytes;
                        first = Some(start + frame as f64 / f64::from(RATE));
                    }
                }
            }
            offset += len;
        }
        Ok(first)
    }
}

fn reader_of(asset: &AVAsset, what: &str) -> Result<Retained<AVAssetReader>, PipelineError> {
    // SAFETY: a valid asset.
    unsafe { AVAssetReader::assetReaderWithAsset_error(asset) }.map_err(|e| {
        encoder_error(format!(
            "AVAssetReader of the {what}: {}",
            e.localizedDescription()
        ))
    })
}

/// The pass: the mix of `placed` into `out` (a temporary path that does not exist yet), with
/// `video` (the closed video-only MP4 of `frames` frames) passed through, or alone as an `.m4a`
/// without it. Every wait has a limit: code 4 after `wait` without a sample moving, and the
/// `finishWriting` limit. Returns the output time of the first sample the mix clipped at full
/// scale, if any.
pub(crate) fn mux(
    video: Option<&Path>,
    placed: &[Placed],
    frames: u32,
    out: &Path,
    wait: Duration,
    cancel: &CancelHandle,
) -> Result<Option<f64>, PipelineError> {
    objc2::rc::autoreleasepool(|_| objc(|| mux_objc(video, placed, frames, out, wait, cancel)))
}

/// The mix of the placed tracks: the composition, its sound tracks and their gain curves.
struct Mix {
    composition: Retained<AVMutableComposition>,
    tracks: Retained<NSArray<AVAssetTrack>>,
    gains: Retained<AVMutableAudioMix>,
}

/// The composition of the placed tracks and their gain curves.
fn mix_of(placed: &[Placed]) -> Result<Mix, PipelineError> {
    // SAFETY: AVFoundation's own constant.
    let audio_kind = unsafe { AVMediaTypeAudio }
        .ok_or_else(|| encoder_error("AVFoundation without AVMediaTypeAudio"))?;
    // SAFETY: a class method that makes a new, empty composition.
    let composition = unsafe { AVMutableComposition::composition() };
    let mut tracks = Vec::with_capacity(placed.len());
    let mut params = Vec::with_capacity(placed.len());
    for p in placed {
        let name = p.name();
        let fps = i32::try_from(p.place.fps).map_err(|_| PipelineError::internal("fps"))?;
        let (src, dst) = (
            i64::try_from(p.place.src_frames).map_err(|_| PipelineError::internal("src"))?,
            i64::try_from(p.place.dst_frames).map_err(|_| PipelineError::internal("dst"))?,
        );
        let source = asset(&p.track.path)?;
        let strack =
            first_track(&source, true)?.ok_or_else(|| unsupported(&name, "no sound track"))?;
        // A one-channel track goes into both channels of the stereo mix at equal power, −3 dB each
        // (AVFoundation alone copies it at 0 dB to both).
        let pan = if channels(&strack) == Some(1) {
            std::f32::consts::FRAC_1_SQRT_2
        } else {
            1.0
        };
        // SAFETY: a composition of this thread and AVFoundation's own media type.
        let ctrack = unsafe {
            composition.addMutableTrackWithMediaType_preferredTrackID(
                audio_kind,
                kCMPersistentTrackID_Invalid,
            )
        }
        .ok_or_else(|| encoder_error(format!("AVMutableComposition: no track for {name}")))?;
        // SAFETY: `CMTimeMake`/`CMTimeMakeWithSeconds`/`CMTimeRangeMake` only build values; the
        // range lies inside the file (`Placement` cuts it at the file's length); the gain points
        // are increasing in time (`gain_curve`), so the ramps do not overlap.
        unsafe {
            let range = CMTimeRange::new(
                CMTime::new(src, fps),
                CMTime::with_seconds(p.place.len, RATE as i32),
            );
            ctrack
                .insertTimeRange_ofTrack_atTime_error(range, &strack, CMTime::new(dst, fps))
                .map_err(|e| {
                    encoder_error(format!(
                        "placing {name} in the output: {}",
                        e.localizedDescription()
                    ))
                })?;
            let input =
                AVMutableAudioMixInputParameters::audioMixInputParametersWithTrack(Some(&ctrack));
            let at = |t: f64| CMTime::with_seconds(t, RATE as i32);
            if let [(t, g)] = p.gains[..] {
                input.setVolume_atTime(g * pan, at(t));
            }
            for w in p.gains.windows(2) {
                let ((t0, g0), (t1, g1)) = (w[0], w[1]);
                input.setVolumeRampFromStartVolume_toEndVolume_timeRange(
                    g0 * pan,
                    g1 * pan,
                    CMTimeRange::new(at(t0), at(t1 - t0)),
                );
            }
            params.push(Retained::into_super(input));
        }
        tracks.push(Retained::into_super(Retained::into_super(ctrack)));
    }
    // SAFETY: a new mix; the parameters array is copied when set.
    let mix = unsafe {
        let mix = AVMutableAudioMix::audioMix();
        let params: Retained<NSArray<AVAudioMixInputParameters>> =
            NSArray::from_retained_slice(&params);
        mix.setInputParameters(&params);
        mix
    };
    Ok(Mix {
        composition,
        tracks: NSArray::from_retained_slice(&tracks),
        gains: mix,
    })
}

fn mux_objc(
    video: Option<&Path>,
    placed: &[Placed],
    frames: u32,
    out: &Path,
    wait: Duration,
    cancel: &CancelHandle,
) -> Result<Option<f64>, PipelineError> {
    if placed.is_empty() {
        return Err(PipelineError::internal("a sound pass without tracks"));
    }
    // SAFETY: AVFoundation's own constants.
    let (Some(audio_kind), Some(video_kind), Some(file_type)) = (
        unsafe { AVMediaTypeAudio },
        unsafe { AVMediaTypeVideo },
        unsafe {
            if video.is_some() {
                AVFileTypeMPEG4
            } else {
                AVFileTypeAppleM4A
            }
        },
    ) else {
        return Err(encoder_error(
            "AVFoundation without its media type constants",
        ));
    };
    let vsource = match video {
        Some(path) => {
            let vasset = asset(path)?;
            let vtrack = first_track(&vasset, false)?
                .ok_or_else(|| encoder_error("the closed video file has no video track"))?;
            Some((vasset, vtrack))
        }
        None => None,
    };
    let Mix {
        composition,
        tracks,
        gains,
    } = mix_of(placed)?;

    // SAFETY: valid assets, tracks and settings of the documented types; outputs and inputs are
    // added before reading and writing start; the format description cast is toll-free.
    let (writer, mut pumps) = unsafe {
        let areader = reader_of(&composition, "sound")?;
        let aout =
            AVAssetReaderAudioMixOutput::assetReaderAudioMixOutputWithAudioTracks_audioSettings(
                &tracks,
                Some(&lpcm_settings()),
            );
        aout.setAudioMix(Some(&gains));
        // The pass clips in place: the reader's own copy of each buffer.
        aout.setAlwaysCopiesSampleData(true);
        if !areader.canAddOutput(&aout) {
            return Err(encoder_error("AVAssetReader cannot read the sound as LPCM"));
        }
        areader.addOutput(&aout);

        let writer = AVAssetWriter::assetWriterWithURL_fileType_error(&*url(out)?, file_type)
            .map_err(|e| {
                encoder_error(format!(
                    "AVAssetWriter at {}: {}",
                    out.display(),
                    e.localizedDescription()
                ))
            })?;
        writer.setShouldOptimizeForNetworkUse(true);
        let mut pumps = Vec::with_capacity(2);
        if let Some((vasset, vtrack)) = &vsource {
            let vreader = reader_of(vasset, "video")?;
            let vout = AVAssetReaderTrackOutput::assetReaderTrackOutputWithTrack_outputSettings(
                vtrack, None,
            );
            vout.setAlwaysCopiesSampleData(false);
            if !vreader.canAddOutput(&vout) {
                return Err(encoder_error("AVAssetReader cannot pass the video through"));
            }
            vreader.addOutput(&vout);
            let descriptions = vtrack.formatDescriptions();
            let hint = descriptions
                .firstObject()
                .ok_or_else(|| encoder_error("the video track has no format description"))?;
            // SAFETY: the track's format descriptions are `CMFormatDescription`s (toll-free).
            let hint: &CMFormatDescription =
                &*Retained::as_ptr(&hint).cast::<CMFormatDescription>();
            let vin =
                AVAssetWriterInput::assetWriterInputWithMediaType_outputSettings_sourceFormatHint(
                    video_kind,
                    None,
                    Some(hint),
                );
            vin.setExpectsMediaDataInRealTime(false);
            pumps.push(Pump {
                reader: vreader,
                output: Retained::into_super(vout),
                input: vin,
                done: false,
                bytes_appended: 0,
                clip: None,
            });
        }
        let ain = AVAssetWriterInput::assetWriterInputWithMediaType_outputSettings(
            audio_kind,
            Some(&aac_settings()),
        );
        ain.setExpectsMediaDataInRealTime(false);
        pumps.push(Pump {
            reader: areader,
            output: Retained::into_super(aout),
            input: ain,
            done: false,
            bytes_appended: 0,
            clip: Some(None),
        });
        for p in &pumps {
            if !writer.canAddInput(&p.input) {
                return Err(writer_error("cannot add an input", &writer));
            }
            writer.addInput(&p.input);
        }
        if !writer.startWriting() {
            return Err(writer_error("startWriting", &writer));
        }
        writer.startSessionAtSourceTime(kCMTimeZero);
        for p in &pumps {
            if !p.reader.startReading() {
                let why = p.reader.error().map_or_else(
                    || "no error".to_owned(),
                    |e| e.localizedDescription().to_string(),
                );
                writer.cancelWriting();
                return Err(encoder_error(format!("AVAssetReader of the pass: {why}")));
            }
        }
        (writer, pumps)
    };
    let pumped = pump(&writer, &mut pumps, wait, cancel);
    if let Err(e) = pumped {
        for p in &pumps {
            // SAFETY: readers of this thread; cancelling is allowed in any state.
            unsafe { p.reader.cancelReading() };
        }
        // SAFETY: the writer of this thread, with no `finishWriting` running.
        unsafe { writer.cancelWriting() };
        return Err(e);
    }
    let bytes_appended = pumps
        .iter()
        .fold(0u64, |acc, p| acc.saturating_add(p.bytes_appended));
    finish(&writer, out, frames, bytes_appended, wait)?;
    Ok(pumps.iter().find_map(|p| p.clip.flatten()))
}

/// Interleaves the streams until all end; code 4 after `wait` with no sample moving, or on the
/// session's cancel (the caller then cancels reading and writing).
fn pump(
    writer: &AVAssetWriter,
    pumps: &mut [Pump],
    wait: Duration,
    cancel: &CancelHandle,
) -> Result<(), PipelineError> {
    let mut since = Instant::now();
    while pumps.iter().any(|p| !p.done) {
        if cancel.is_cancelled() {
            return Err(encoder_error("encoding cancelled"));
        }
        let moved = objc2::rc::autoreleasepool(|_| -> Result<bool, PipelineError> {
            let mut moved = false;
            for p in pumps.iter_mut() {
                let what = if p.clip.is_some() { "sound" } else { "video" };
                moved |= p.step(writer, what)?;
            }
            Ok(moved)
        })?;
        if moved {
            since = Instant::now();
        } else if since.elapsed() >= wait {
            return Err(encoder_error(format!(
                "the sound mux took no sample within {} ms",
                wait.as_millis()
            )));
        } else {
            std::thread::sleep(POLL);
        }
    }
    Ok(())
}

#[cfg(test)]
thread_local! {
    static LAST_FINISH_BYTES: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(super) fn last_finish_bytes() -> u64 {
    LAST_FINISH_BYTES.with(std::cell::Cell::take)
}

/// `finishWritingWithCompletionHandler` (its block in an autorelease pool and `catch_panic`),
/// waited at most [`finish_limit`] of the bytes written; then the status.
fn finish(
    writer: &AVAssetWriter,
    out: &Path,
    frames: u32,
    bytes_appended: u64,
    wait: Duration,
) -> Result<(), PipelineError> {
    let bytes = std::fs::metadata(out)
        .map_or(0, |m| m.len())
        .max(bytes_appended);
    #[cfg(test)]
    LAST_FINISH_BYTES.with(|b| b.set(bytes));
    let limit = finish_limit(wait, bytes);
    let (done_tx, done_rx) = bounded::<Result<(), PipelineError>>(1);
    let handler = RcBlock::new(move || {
        let r = catch_panic(|| objc2::rc::autoreleasepool(|_| ()));
        let _ = done_tx.try_send(r);
    });
    // SAFETY: a writer of this thread whose inputs are all marked finished; AVFoundation copies
    // the block, which only sends on a channel.
    unsafe { writer.finishWritingWithCompletionHandler(&handler) };
    select! {
        recv(done_rx) -> r => r.unwrap_or_else(|_| Err(PipelineError::internal("the completion handler was dropped")))?,
        default(limit) => return Err(encoder_error(format!(
            "the sound mux did not finish writing {bytes} bytes ({frames} frames) within {} ms",
            limit.as_millis()
        ))),
    }
    // SAFETY: a writer of this thread.
    if unsafe { writer.status() } != AVAssetWriterStatus::Completed {
        return Err(writer_error("finishWriting of the sound mux", writer));
    }
    Ok(())
}
