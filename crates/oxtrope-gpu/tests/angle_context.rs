//! ANGLE Metal on this machine: the context comes up on the session's device and refuses another
//! one; programs go through the blob cache and come back from it.
#![cfg(target_os = "macos")]

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use objc2_metal::MTLDevice;
use oxtrope_core::StickyError;
use oxtrope_gpu::blob::ShaderCache;
use oxtrope_gpu::macos::angle::{self, Angle};
use oxtrope_gpu::macos::webgl::{Kind, ProgramId, ShaderId, WebGl};

fn angle() -> (&'static Angle, u64) {
    let device = objc2_metal::MTLCreateSystemDefaultDevice().expect("a Metal device");
    let id = device.registryID();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vendor/angle/aarch64-apple-darwin");
    (angle::angle(&dir, id).expect("ANGLE loads"), id)
}

fn link(gl: &mut WebGl, vs: &str) -> bool {
    let fs = "#version 300 es\nprecision highp float; out vec4 o; void main() { o = vec4(1); }";
    let p = gl.create_object(Kind::Program);
    for (ty, src) in [(0x8B31, vs), (0x8B30, fs)] {
        let s = gl.create_shader(ty);
        gl.shader_source(ShaderId(s), src);
        gl.compile_shader(ShaderId(s));
        gl.attach_shader(ProgramId(p), ShaderId(s));
    }
    gl.link_program(ProgramId(p));
    gl.get_program_parameter(ProgramId(p), 0x8B82) == Some(1)
}

#[test]
fn context_on_the_sessions_device_with_the_blob_cache() {
    let (a, id) = angle();
    // Another device's registryID is code 3.
    let Err(e) = WebGl::create(a, id ^ 1, None, false) else {
        panic!("a foreign device was accepted")
    };
    assert_eq!(e.exit_code(), 3);

    let map: Arc<Mutex<HashMap<Vec<u8>, Vec<u8>>>> = Arc::default();
    let (sets, hits) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let cache = || {
        let (m1, m2) = (Arc::clone(&map), Arc::clone(&map));
        let (s, h) = (Arc::clone(&sets), Arc::clone(&hits));
        ShaderCache {
            get: Box::new(move |k| {
                let v = m1.lock().unwrap().get(k).cloned();
                if v.is_some() {
                    h.fetch_add(1, Ordering::Relaxed);
                }
                v
            }),
            set: Box::new(move |k, v| {
                s.fetch_add(1, Ordering::Relaxed);
                m2.lock().unwrap().insert(k.to_vec(), v.to_vec());
            }),
        }
    };
    let vs = "#version 300 es\nin vec4 p; void main() { gl_Position = p * 0.4321; }";
    let sticky = Arc::new(StickyError::new());
    angle::set_blob_cache(Some((cache(), Arc::clone(&sticky))));
    {
        let mut gl = WebGl::create(a, id, None, false).expect("context");
        assert!(link(&mut gl, vs));
    }
    assert!(sets.load(Ordering::Relaxed) > 0, "the link stored a blob");
    let stored = sets.load(Ordering::Relaxed);
    angle::set_blob_cache(Some((cache(), Arc::clone(&sticky))));
    {
        let mut gl = WebGl::create(a, id, None, false).expect("second context");
        assert!(link(&mut gl, vs));
    }
    angle::set_blob_cache(None);
    assert!(
        hits.load(Ordering::Relaxed) > 0,
        "the second context read the blob"
    );
    assert_eq!(
        sets.load(Ordering::Relaxed),
        stored,
        "nothing compiled again"
    );
    assert!(sticky.get().is_none());
}
