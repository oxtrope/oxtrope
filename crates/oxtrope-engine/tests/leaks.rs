//! 3,000 frames of dynamic stages leak no `IOSurface` and no `MTLSharedEvent`. A `Video` session
//! through the same calls the stage host makes (`begin_stage`/`end_stage`/`destroy_stage`,
//! `submit_packet` with `Stage3d` layers) alternates two kinds of shots every 25 frames: a
//! `SplitView` mid-wipe (two stages whose widths change every frame, crossing slot buckets, under
//! keys that come back after every `destroy_stage`) and a `Gallery` of 12 stages under new keys
//! each time, some of which reuse their last frame. Every slot texture (which holds its
//! `IOSurface`) and every stage fence the engine makes is recorded weakly
//! (`oxtrope_core::macos::leaks`): the number alive stays under what the live stages can hold,
//! and is 0 once the session finished. Its own test binary (one process): the record is
//! process-wide, so no other test may make slots or fences while it runs.
#![cfg(target_os = "macos")]

use std::path::{Path, PathBuf};

use oxtrope_assets::AssetsConfig;
use oxtrope_core::macos::leaks::{live_gpu_objects, track_gpu_objects};
use oxtrope_core::{EncodePreset, PanelTransform, SessionMode, StageBeginConfig};

use oxtrope_engine::gl::GlOptions;
use oxtrope_engine::session::{
    LayerInput, Mp4Spec, OutputFormat, OutputSpec, PacketLayer, Session, State, VideoSpec,
};

const W: u32 = 128;
const H: u32 = 72;
const FRAMES: u32 = 3000;
const SHOT: u32 = 25;
const GALLERY: u32 = 12;

fn stage_layer(rect: [f64; 4], stage: (u32, u64)) -> PacketLayer {
    PacketLayer {
        shot_idx: 0,
        group: 0,
        dst_rect: rect,
        opacity: 1.0,
        blend: oxtrope_core::Blend::Normal,
        box_transform: [1.0, 0.0, 0.0, 1.0, 0.0, 0.0],
        box_w: oxtrope_core::W_AFFINE,
        clip: Vec::new(),
        path: format!("Stage[{}]", stage.0),
        input: LayerInput::Stage3d { stage: Some(stage) },
    }
}

/// The stages of frame `f`: `(stage_id, [x, y, w, h], draws)`; a stage that does not draw reuses
/// its last frame (`end_stage` without `begin_stage`).
fn stages_of(f: u32) -> Vec<(u32, [u32; 4], bool)> {
    let shot = f / SHOT;
    let first = f.is_multiple_of(SHOT);
    if shot.is_multiple_of(2) {
        // The wipe: the left panel grows from 8 to 120 px and back.
        let t = f % SHOT;
        let left = 8 + (t * 112 / (SHOT - 1));
        vec![
            (1, [0, 0, left, H], true),
            (2, [left, 0, W - left, H], true),
        ]
    } else {
        (0..GALLERY)
            .map(|i| {
                let id = 100 + shot * GALLERY + i;
                let rect = [(i % 4) * 32, (i / 4) * 24, 32, 24];
                // Every third tile holds its frame between draws every 5 frames.
                let draws = first || !i.is_multiple_of(3) || f.is_multiple_of(5);
                (id, rect, draws)
            })
            .collect()
    }
}

fn temp_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ox-leaks-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn angle_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vendor/angle/aarch64-apple-darwin")
}

#[test]
fn three_thousand_frames_of_dynamic_stages_leak_no_iosurface_or_shared_event() {
    let dir = temp_dir();
    let assets = AssetsConfig {
        public_dir: dir.clone(),
        public_dir_optional: false,
        overlays: vec![],
        stores: vec![],
    };
    track_gpu_objects(true);
    let mut s = Session::create(SessionMode::Video, &assets, vec![], Some("Leaks".into())).unwrap();
    s.set_render_lock(1, Some(dir.join("locks")));
    s.configure(
        VideoSpec {
            width: W,
            height: H,
            fps: 30,
            total_frames: FRAMES,
        },
        OutputSpec {
            path: dir.join("leaks.mp4"),
            transparent: false,
            scale: 1.0,
            format: OutputFormat::Mp4(Mp4Spec::h264(None, EncodePreset::Draft)),
        },
    )
    .unwrap();
    let opts = GlOptions {
        angle_dir: angle_dir(),
        shader_cache_dir: Some(dir.join("shaders")),
        ..GlOptions::default()
    };
    // At most 3 slots (`gpu_ring`) for each of the 12 gallery stages, plus the 2 split stages'
    // retired pools until the compositor gives their slots back: a leak of one slot or fence per
    // shot passes these bounds within a few of the 120 shots.
    let (max_textures, max_events) = (3 * (GALLERY + 2 * 2) as usize, (GALLERY + 2) as usize + 2);
    let mut live: Vec<u32> = Vec::new();
    let mut peak = (0, 0);
    for f in 0..FRAMES {
        let stages = stages_of(f);
        let mut layers = Vec::with_capacity(stages.len());
        for &(id, [x, y, w, h], draws) in &stages {
            if draws {
                s.begin_stage(
                    &opts,
                    &StageBeginConfig {
                        stage_id: id,
                        frame_index: f,
                        width: w,
                        height: h,
                        dpr: 1,
                    },
                )
                .unwrap();
            }
            let stage = s.end_stage(id, None).unwrap();
            layers.push(stage_layer(
                [f64::from(x), f64::from(y), f64::from(w), f64::from(h)],
                stage,
            ));
        }
        // The stages that left the tree are destroyed once the frame's stages are drawn.
        let now: Vec<u32> = stages.iter().map(|s| s.0).collect();
        for id in live.iter().filter(|id| !now.contains(id)) {
            s.destroy_stage(*id).unwrap();
        }
        live = now;
        s.submit_packet(f, vec![PanelTransform::IDENTITY], vec![], layers)
            .unwrap();
        let n = live_gpu_objects();
        peak = (peak.0.max(n.slot_textures), peak.1.max(n.shared_events));
        assert!(
            n.slot_textures <= max_textures && n.shared_events <= max_events,
            "frame {f}: {n:?} alive, bounds {max_textures} textures, {max_events} events"
        );
    }
    let job = s.start_finish();
    let out = job.run().expect("finished");
    drop(job);
    s.end_finish();
    assert_eq!(s.state(), State::Done);
    assert_eq!(out.frames, FRAMES);
    let end = live_gpu_objects();
    track_gpu_objects(false);
    // The record was on: every gallery stage had its slot and fence alive at once.
    assert!(
        peak.0 >= GALLERY as usize && peak.1 >= GALLERY as usize,
        "peak {peak:?}"
    );
    assert_eq!(
        (end.slot_textures, end.shared_events),
        (0, 0),
        "after finish"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
