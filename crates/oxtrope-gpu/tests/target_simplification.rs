//! Can `stageFbo` render straight into the slot? An `EGLImage` from an `IOSurface`-backed `MTLTexture`
//! (`EGL_ANGLE_metal_texture_client_buffer`) is the target of `glFramebufferTexture2DMultisampleEXT(samples =
//! 4)` with a D24S8 renderbuffer from `glRenderbufferStorageMultisampleEXT(samples = 4)` beside it. The probe
//! checks completeness and the sample count, then reads the `IOSurface` back from the CPU: a depth + stencil +
//! orientation pattern, and the resolved 4× coverage of a slanted triangle. The slot is `RGBA8Unorm` over an
//! `'RGBA'` `IOSurface`: it needs only `GL_OES_EGL_image` on the session context, while a `BGRA8Unorm` slot
//! would need `GL_EXT_texture_format_BGRA8888` there too (checked here as refused without it).
//! `validation_child` runs the same probe under the Metal validation layers.
#![cfg(target_os = "macos")]

use std::ffi::{CString, c_void};
use std::path::Path;
use std::ptr::NonNull;

use objc2::runtime::ProtocolObject;
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_io_surface::{
    IOSurfaceLockOptions, IOSurfaceRef, kIOSurfaceBytesPerElement, kIOSurfaceHeight,
    kIOSurfacePixelFormat, kIOSurfaceWidth,
};
use objc2_metal::{MTLDevice, MTLPixelFormat, MTLTexture, MTLTextureDescriptor, MTLTextureUsage};
use oxtrope_gpu::macos::angle::{self, Angle};
use oxtrope_gpu::macos::egl::{EGL_METAL_TEXTURE_ANGLE, EGL_NONE, EGLAttrib, EGLDisplay, EGLenum};
use oxtrope_gpu::macos::gl::GlFns;
use oxtrope_gpu::macos::webgl::WebGl;

/// The probe sizes: a small one, and a 4K stage at `dpr = 2` (the largest slot, `W·dpr × H·dpr`).
const SIZES: [(usize, usize); 2] = [(64, 32), (3840, 2160)];
const SAMPLES: i32 = 4;

// GLES 3.0 / extension enums.
const FRAMEBUFFER: u32 = 0x8D40;
const RENDERBUFFER: u32 = 0x8D41;
const TEXTURE_2D: u32 = 0x0DE1;
const COLOR_ATTACHMENT0: u32 = 0x8CE0;
const DEPTH_STENCIL_ATTACHMENT: u32 = 0x821A;
const DEPTH24_STENCIL8: u32 = 0x88F0;
const FRAMEBUFFER_COMPLETE: u32 = 0x8CD5;
const SAMPLES_PNAME: u32 = 0x80A9;
const FRAMEBUFFER_ATTACHMENT_TEXTURE_SAMPLES_EXT: u32 = 0x8D6C;
const COLOR_BUFFER_BIT: u32 = 0x4000;
const DEPTH_BUFFER_BIT: u32 = 0x0100;
const STENCIL_BUFFER_BIT: u32 = 0x0400;
const DEPTH_TEST: u32 = 0x0B71;
const STENCIL_TEST: u32 = 0x0B90;
const LESS: u32 = 0x0201;
const EQUAL: u32 = 0x0202;
const ALWAYS: u32 = 0x0207;
const KEEP: u32 = 0x1E00;
const REPLACE: u32 = 0x1E01;
const ARRAY_BUFFER: u32 = 0x8892;
const STREAM_DRAW: u32 = 0x88E0;
const FLOAT: u32 = 0x1406;
const TRIANGLES: u32 = 0x0004;
const VERTEX_SHADER: u32 = 0x8B31;
const FRAGMENT_SHADER: u32 = 0x8B30;
const LINK_STATUS: u32 = 0x8B82;
const NO_ERROR: u32 = 0;
const INVALID_OPERATION: u32 = 0x0502;

type CreateImage = unsafe extern "C" fn(
    EGLDisplay,
    *mut c_void,
    EGLenum,
    *mut c_void,
    *const EGLAttrib,
) -> *mut c_void;
type DestroyImage = unsafe extern "C" fn(EGLDisplay, *mut c_void) -> u32;
type ImageTarget = unsafe extern "C" fn(u32, *mut c_void);

fn angle_dir() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../vendor/angle/aarch64-apple-darwin")
}

/// A slot format: the `IOSurface` pixel format code and the `MTLTexture` format over it.
#[derive(Clone, Copy)]
struct Format {
    fourcc: [u8; 4],
    metal: MTLPixelFormat,
}

/// The slot format: `RGBA8Unorm`.
const RGBA: Format = Format {
    fourcc: *b"RGBA",
    metal: MTLPixelFormat::RGBA8Unorm,
};
/// The other candidate for the slot format, refused for `stageFbo` without
/// `GL_EXT_texture_format_BGRA8888`.
const BGRA: Format = Format {
    fourcc: *b"BGRA",
    metal: MTLPixelFormat::BGRA8Unorm,
};

/// A `w × h` `IOSurface` of 4 bytes per element, as a stage slot.
fn iosurface(w: usize, h: usize, format: Format) -> CFRetained<IOSurfaceRef> {
    let num = |v: i32| CFNumber::new_i32(v);
    let (w, h, bpe, fmt) = (
        num(w as i32),
        num(h as i32),
        num(4),
        num(i32::from_be_bytes(format.fourcc)),
    );
    // SAFETY: IOSurface's own key constants.
    let keys: [&CFString; 4] = unsafe {
        [
            kIOSurfaceWidth,
            kIOSurfaceHeight,
            kIOSurfaceBytesPerElement,
            kIOSurfacePixelFormat,
        ]
    };
    let values: [&CFType; 4] = [w.as_ref(), h.as_ref(), bpe.as_ref(), fmt.as_ref()];
    let props = CFDictionary::<CFString, CFType>::from_slices(&keys, &values);
    // SAFETY: the dictionary maps IOSurface keys to the CFNumber values they take.
    unsafe { IOSurfaceRef::new(props.as_opaque()) }.expect("IOSurfaceCreate")
}

/// The slot's `MTLTexture` over the `IOSurface` (usage `RenderTarget | ShaderRead`).
fn slot_texture(
    device: &ProtocolObject<dyn MTLDevice>,
    surface: &IOSurfaceRef,
    w: usize,
    h: usize,
    format: Format,
) -> objc2::rc::Retained<ProtocolObject<dyn MTLTexture>> {
    // SAFETY: a plain 2D descriptor with a valid format and sizes within the 16384 limit.
    let desc = unsafe {
        MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
            format.metal,
            w,
            h,
            false,
        )
    };
    desc.setUsage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
    device
        .newTextureWithDescriptor_iosurface_plane(&desc, surface, 0)
        .expect("MTLTexture over the IOSurface")
}

/// The `IOSurface` rows as tightly packed 4-byte pixels, read from the CPU under a read-only lock.
fn read_surface(surface: &IOSurfaceRef, w: usize, h: usize) -> Vec<[u8; 4]> {
    // SAFETY: a null seed is allowed.
    let locked = unsafe { surface.lock(IOSurfaceLockOptions::ReadOnly, std::ptr::null_mut()) };
    assert_eq!(locked, 0);
    let stride = surface.bytes_per_row();
    let base: NonNull<c_void> = surface.base_address();
    let mut out = Vec::with_capacity(w * h);
    for r in 0..h {
        for c in 0..w {
            // SAFETY: the surface is locked; row `r` < height starts at `r * stride` and holds `w` 4-byte
            // pixels.
            let px = unsafe {
                std::ptr::read(
                    base.as_ptr()
                        .cast::<u8>()
                        .add(r * stride + c * 4)
                        .cast::<[u8; 4]>(),
                )
            };
            out.push(px);
        }
    }
    // SAFETY: a null seed is allowed; the surface was locked above with the same options.
    let unlocked = unsafe { surface.unlock(IOSurfaceLockOptions::ReadOnly, std::ptr::null_mut()) };
    assert_eq!(unlocked, 0);
    out
}

struct Gl {
    f: &'static GlFns,
}

impl Gl {
    fn error(&self) -> u32 {
        // SAFETY: no arguments, current context.
        unsafe { (self.f.glGetError)() }
    }

    fn program(&self) -> (u32, i32) {
        let vs = "#version 300 es\nin vec3 p; void main() { gl_Position = vec4(p, 1.0); }";
        let fs = "#version 300 es\nprecision highp float; uniform vec4 c; out vec4 o; void main() { o = c; }";
        // SAFETY: GL object calls on the current context with valid NUL-terminated sources.
        unsafe {
            let p = (self.f.glCreateProgram)();
            for (ty, src) in [(VERTEX_SHADER, vs), (FRAGMENT_SHADER, fs)] {
                let s = (self.f.glCreateShader)(ty);
                let src = CString::new(src).unwrap();
                let ptr = src.as_ptr();
                (self.f.glShaderSource)(s, 1, &ptr, std::ptr::null());
                (self.f.glCompileShader)(s);
                (self.f.glAttachShader)(p, s);
            }
            (self.f.glBindAttribLocation)(p, 0, c"p".as_ptr());
            (self.f.glLinkProgram)(p);
            let mut ok = 0;
            (self.f.glGetProgramiv)(p, LINK_STATUS, &mut ok);
            assert_eq!(ok, 1, "the probe program links");
            (self.f.glUseProgram)(p);
            (p, (self.f.glGetUniformLocation)(p, c"c".as_ptr()))
        }
    }

    /// Draws triangles from `xyz` (NDC) in one color.
    fn draw(&self, loc: i32, color: [f32; 4], xyz: &[f32]) {
        // SAFETY: the bound array buffer gets `xyz` (alive across the call); attribute 0 reads 3 floats per
        // vertex from it.
        unsafe {
            (self.f.glUniform4f)(loc, color[0], color[1], color[2], color[3]);
            (self.f.glBufferData)(
                ARRAY_BUFFER,
                std::mem::size_of_val(xyz) as isize,
                xyz.as_ptr().cast(),
                STREAM_DRAW,
            );
            (self.f.glDrawArrays)(TRIANGLES, 0, (xyz.len() / 3) as i32);
        }
    }
}

/// Two triangles covering `[x0, x1] × [y0, y1]` at depth `z`.
fn quad(x0: f32, y0: f32, x1: f32, y1: f32, z: f32) -> [f32; 18] {
    [
        x0, y0, z, x1, y0, z, x1, y1, z, x0, y0, z, x1, y1, z, x0, y1, z,
    ]
}

// RGBA bytes.
const RED: [u8; 4] = [255, 0, 0, 255];
const BLUE: [u8; 4] = [0, 0, 255, 255];
const GREEN: [u8; 4] = [0, 255, 0, 255];

/// The slanted triangle of the resolve check, in NDC.
const TRI: [[f32; 2]; 3] = [[-1.0, -1.0], [1.0, -1.0], [-0.3, 1.0]];

/// Signed distances (px, positive inside) of pixel centre `(c, r)` (GL rows: `r = 0` at NDC `y = -1`) to the
/// three edges of [`TRI`].
fn edge_distances(c: usize, r: usize, w: usize, h: usize) -> [f64; 3] {
    let v: Vec<(f64, f64)> = TRI
        .iter()
        .map(|p| {
            (
                (f64::from(p[0]) + 1.0) / 2.0 * w as f64,
                (f64::from(p[1]) + 1.0) / 2.0 * h as f64,
            )
        })
        .collect();
    let (px, py) = (c as f64 + 0.5, r as f64 + 0.5);
    let mut d = [0.0; 3];
    for i in 0..3 {
        let (a, b) = (v[i], v[(i + 1) % 3]);
        let (ex, ey) = (b.0 - a.0, b.1 - a.1);
        // Counter-clockwise vertices: the inside is to the left of each edge.
        d[i] = (ex * (py - a.1) - ey * (px - a.0)) / (ex * ex + ey * ey).sqrt();
    }
    d
}

/// The EGL/GLES image entry points of the binding (`EglFns`, `GlFns`).
#[derive(Clone, Copy)]
struct ImageFns {
    create: CreateImage,
    destroy: DestroyImage,
    target: ImageTarget,
}

/// One slot attached as `stageFbo`. `Drop` deletes the GL names and destroys the `EGLImage` before the
/// `MTLTexture` and the `IOSurface` (declared after them in the fields' drop order) are released, also on an
/// early return.
struct Slot {
    a: &'static Angle,
    fns: ImageFns,
    image: *mut c_void,
    tex: u32,
    rb: u32,
    fbo: u32,
    vao: u32,
    vbo: u32,
    // Dropped after `drop` runs, in this order.
    _mtl: objc2::rc::Retained<ProtocolObject<dyn MTLTexture>>,
    surface: CFRetained<IOSurfaceRef>,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let f = &self.a.gl;
        // SAFETY: the names were made by `Slot::attach` on the session context, which is current for the whole
        // probe (0 names are ignored by GL); the image is destroyed once, after the texture that held it.
        unsafe {
            (f.glDeleteFramebuffers)(1, &self.fbo);
            (f.glDeleteRenderbuffers)(1, &self.rb);
            (f.glDeleteTextures)(1, &self.tex);
            (f.glDeleteBuffers)(1, &self.vbo);
            (f.glDeleteVertexArrays)(1, &self.vao);
            if !self.image.is_null() {
                (self.fns.destroy)(self.a.display(), self.image);
            }
        }
    }
}

impl Slot {
    /// Makes the slot (`IOSurface`, `MTLTexture`, `EGLImage`, GL texture) and attaches it as `stageFbo` with a
    /// D24S8 4× renderbuffer. `Err` names the first failing step, with the slot already cleaned up.
    fn attach(
        a: &'static Angle,
        fns: ImageFns,
        device: &ProtocolObject<dyn MTLDevice>,
        w: usize,
        h: usize,
        format: Format,
    ) -> Result<Self, (String, u32)> {
        let surface = iosurface(w, h, format);
        let mtl = slot_texture(device, &surface, w, h, format);
        let mut slot = Slot {
            a,
            fns,
            image: std::ptr::null_mut(),
            tex: 0,
            rb: 0,
            fbo: 0,
            vao: 0,
            vbo: 0,
            _mtl: mtl,
            surface,
        };
        let attribs = [EGL_NONE as EGLAttrib];
        // SAFETY: an initialized display, no context (`EGL_METAL_TEXTURE_ANGLE` takes none), the client buffer
        // is the `id<MTLTexture>` the slot holds (released only after `eglDestroyImage` in `drop`), an
        // `EGL_NONE`-terminated list.
        slot.image = unsafe {
            (fns.create)(
                a.display(),
                std::ptr::null_mut(),
                EGL_METAL_TEXTURE_ANGLE,
                objc2::rc::Retained::as_ptr(&slot._mtl) as *mut c_void,
                attribs.as_ptr(),
            )
        };
        if slot.image.is_null() {
            // SAFETY: no arguments.
            let err = unsafe { (a.egl.eglGetError)() };
            return Err(("eglCreateImage(EGL_METAL_TEXTURE_ANGLE)".into(), err as u32));
        }
        let f = &a.gl;
        let gl = Gl { f };
        let check = |step: &str| match gl.error() {
            NO_ERROR => Ok(()),
            e => Err((step.to_owned(), e)),
        };
        // SAFETY: GL object calls on the current context; every out pointer is a field of `slot`; the image
        // is the one made above.
        unsafe {
            (f.glGenTextures)(1, &mut slot.tex);
            (f.glBindTexture)(TEXTURE_2D, slot.tex);
            (fns.target)(TEXTURE_2D, slot.image);
            check("glEGLImageTargetTexture2DOES")?;
            (f.glGenRenderbuffers)(1, &mut slot.rb);
            (f.glBindRenderbuffer)(RENDERBUFFER, slot.rb);
            (f.glRenderbufferStorageMultisampleEXT)(
                RENDERBUFFER,
                SAMPLES,
                DEPTH24_STENCIL8,
                w as i32,
                h as i32,
            );
            check("glRenderbufferStorageMultisampleEXT(D24S8)")?;
            (f.glGenFramebuffers)(1, &mut slot.fbo);
            (f.glBindFramebuffer)(FRAMEBUFFER, slot.fbo);
            (f.glFramebufferTexture2DMultisampleEXT)(
                FRAMEBUFFER,
                COLOR_ATTACHMENT0,
                TEXTURE_2D,
                slot.tex,
                0,
                SAMPLES,
            );
            check("glFramebufferTexture2DMultisampleEXT on the EGLImage texture")?;
            (f.glFramebufferRenderbuffer)(
                FRAMEBUFFER,
                DEPTH_STENCIL_ATTACHMENT,
                RENDERBUFFER,
                slot.rb,
            );
            check("glFramebufferRenderbuffer(D24S8)")?;
            (f.glGenVertexArrays)(1, &mut slot.vao);
            (f.glBindVertexArray)(slot.vao);
            (f.glGenBuffers)(1, &mut slot.vbo);
            (f.glBindBuffer)(ARRAY_BUFFER, slot.vbo);
            (f.glEnableVertexAttribArray)(0);
            (f.glVertexAttribPointer)(0, 3, FLOAT, 0, 0, std::ptr::null());
        }
        Ok(slot)
    }
}

/// The session context (with `GL_OES_EGL_image` requested by the binding) and the image entry
/// points.
fn session() -> (
    objc2::rc::Retained<ProtocolObject<dyn MTLDevice>>,
    &'static Angle,
    WebGl,
    ImageFns,
) {
    let device = objc2_metal::MTLCreateSystemDefaultDevice().expect("a Metal device");
    let a: &'static Angle = angle::angle(&angle_dir(), device.registryID()).expect("ANGLE loads");
    // The session's context: made current, the internal extensions of `REQUIRED_GL_EXTENSIONS` requested
    // (`GL_EXT_multisampled_render_to_texture`, `GL_OES_EGL_image`) and nothing else, so the scene's WebGL2
    // extension list is unchanged.
    let session = WebGl::create(a, device.registryID(), None, false).expect("context");
    let fns = ImageFns {
        create: a.egl.eglCreateImage,
        destroy: a.egl.eglDestroyImage,
        target: a.gl.glEGLImageTargetTexture2DOES,
    };
    (device, a, session, fns)
}

/// The probe at each of [`SIZES`] on the RGBA slot: `Err` names the step that failed.
fn probe() -> Result<(), String> {
    let (device, a, _session, fns) = session();
    let gl = Gl { f: &a.gl };
    let f = &a.gl;
    let (_, loc) = gl.program();

    // A BGRA8Unorm slot is refused without `GL_EXT_texture_format_BGRA8888` (the record has the ANGLE path).
    match Slot::attach(a, fns, &device, 64, 32, BGRA) {
        Err((step, INVALID_OPERATION))
            if step.starts_with("glFramebufferTexture2DMultisampleEXT") => {}
        Err((step, e)) => {
            return Err(format!(
                "BGRA slot: {step}: 0x{e:x}, want INVALID_OPERATION at the attach"
            ));
        }
        Ok(_) => return Err("BGRA slot: attached without GL_EXT_texture_format_BGRA8888".into()),
    }

    for (w, h) in SIZES {
        let run = || -> Result<(), String> {
            let slot = Slot::attach(a, fns, &device, w, h, RGBA)
                .map_err(|(step, e)| format!("{step}: GL/EGL error 0x{e:x}"))?;
            let (mut samples, mut att_samples) = (0i32, 0i32);
            // SAFETY: GL queries on the current context with `slot.fbo` bound; the out pointers are valid locals.
            let status = unsafe {
                (f.glGetIntegerv)(SAMPLES_PNAME, &mut samples);
                (f.glGetFramebufferAttachmentParameteriv)(
                    FRAMEBUFFER,
                    COLOR_ATTACHMENT0,
                    FRAMEBUFFER_ATTACHMENT_TEXTURE_SAMPLES_EXT,
                    &mut att_samples,
                );
                (f.glCheckFramebufferStatus)(FRAMEBUFFER)
            };
            if status != FRAMEBUFFER_COMPLETE {
                return Err(format!(
                    "stageFbo on the EGLImage is not complete: 0x{status:x}"
                ));
            }
            if samples != SAMPLES || att_samples != SAMPLES {
                return Err(format!(
                    "stageFbo samples {samples}, attachment samples {att_samples}, want {SAMPLES}"
                ));
            }
            let surface = &slot.surface;
            // Frame 1: depth, stencil and the row order. Red writes depth 0.25 and stencil 1 in the left half; blue
            // at depth 0.75 passes only on the right; green (depth ALWAYS, stencil EQUAL 1) on the upper NDC half
            // lands only where red wrote stencil.
            // SAFETY: GL state calls on the current context.
            unsafe {
                (f.glViewport)(0, 0, w as i32, h as i32);
                (f.glClearColor)(0.0, 0.0, 0.0, 1.0);
                (f.glClearDepthf)(1.0);
                (f.glClearStencil)(0);
                (f.glClear)(COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT | STENCIL_BUFFER_BIT);
                (f.glEnable)(DEPTH_TEST);
                (f.glDepthFunc)(LESS);
                (f.glEnable)(STENCIL_TEST);
                (f.glStencilFunc)(ALWAYS, 1, 0xff);
                (f.glStencilOp)(KEEP, KEEP, REPLACE);
            }
            gl.draw(loc, [1.0, 0.0, 0.0, 1.0], &quad(-1.0, -1.0, 0.0, 1.0, -0.5));
            // SAFETY: as above.
            unsafe { (f.glStencilOp)(KEEP, KEEP, KEEP) };
            gl.draw(loc, [0.0, 0.0, 1.0, 1.0], &quad(-1.0, -1.0, 1.0, 1.0, 0.5));
            // SAFETY: as above.
            unsafe {
                (f.glDepthFunc)(ALWAYS);
                (f.glStencilFunc)(EQUAL, 1, 0xff);
            }
            gl.draw(loc, [0.0, 1.0, 0.0, 1.0], &quad(-1.0, 0.0, 1.0, 1.0, 0.0));
            // SAFETY: as above; the attachment list is a valid local; the probe waits on the CPU (the engine signals
            // `produced` instead).
            unsafe {
                (f.glInvalidateFramebuffer)(FRAMEBUFFER, 1, &DEPTH_STENCIL_ATTACHMENT);
                (f.glFinish)();
            }
            let e = gl.error();
            if e != NO_ERROR {
                return Err(format!("frame 1: GL error 0x{e:x}"));
            }
            let px = read_surface(surface, w, h);
            let mut wrong = Vec::new();
            for r in 0..h {
                for c in 0..w {
                    // Memory row r = GL row r (ANGLE does not flip a framebuffer that is not the
                    // default one).
                    let want = match (c < w / 2, r >= h / 2) {
                        (true, true) => GREEN,
                        (true, false) => RED,
                        (false, _) => BLUE,
                    };
                    if px[r * w + c] != want {
                        wrong.push((r, c, px[r * w + c], want));
                    }
                }
            }
            if !wrong.is_empty() {
                return Err(format!(
                    "frame 1: {} pixels differ in the IOSurface, first {:?}",
                    wrong.len(),
                    &wrong[..wrong.len().min(8)]
                ));
            }

            // Frame 2: the 4x resolve. A white slanted triangle on black: pixels more than 1 px inside are 255,
            // more than 1 px outside are 0, edge pixels are k/4 coverage (0, 64, 128, 191, 255 within 1).
            // SAFETY: GL state calls on the current context.
            unsafe {
                (f.glDisable)(DEPTH_TEST);
                (f.glDisable)(STENCIL_TEST);
                (f.glClear)(COLOR_BUFFER_BIT | DEPTH_BUFFER_BIT | STENCIL_BUFFER_BIT);
            }
            let tri: Vec<f32> = TRI.iter().flat_map(|p| [p[0], p[1], 0.0]).collect();
            gl.draw(loc, [1.0, 1.0, 1.0, 1.0], &tri);
            // SAFETY: as in frame 1.
            unsafe {
                (f.glInvalidateFramebuffer)(FRAMEBUFFER, 1, &DEPTH_STENCIL_ATTACHMENT);
                (f.glFinish)();
            }
            let e = gl.error();
            if e != NO_ERROR {
                return Err(format!("frame 2: GL error 0x{e:x}"));
            }
            let px = read_surface(surface, w, h);
            let (mut partial, mut levels) = (0usize, std::collections::BTreeSet::new());
            let mut wrong = Vec::new();
            for r in 0..h {
                for c in 0..w {
                    let p = px[r * w + c];
                    let v = p[0];
                    let d = edge_distances(c, r, w, h);
                    let min = d.iter().copied().fold(f64::INFINITY, f64::min);
                    let quantized = [0u8, 64, 128, 191, 255].iter().any(|q| v.abs_diff(*q) <= 1);
                    let ok = p[1] == v
                        && p[2] == v
                        && p[3] == 255
                        && quantized
                        && (min <= 1.0 || v == 255)
                        && (min >= -1.0 || v == 0);
                    if !ok {
                        wrong.push((r, c, p, min));
                    }
                    if v != 0 && v != 255 {
                        partial += 1;
                        levels.insert((u16::from(v) * 4 + 127) / 255);
                    }
                }
            }
            if !wrong.is_empty() {
                return Err(format!(
                    "frame 2: {} pixels break the 4x coverage rule, first {:?}",
                    wrong.len(),
                    &wrong[..wrong.len().min(8)]
                ));
            }
            // A single-sample target has no partial pixels; the slanted edges cross every row.
            if partial < h {
                return Err(format!(
                    "frame 2: only {partial} edge pixels with partial coverage: no 4x resolve"
                ));
            }

            // Every partial coverage of 4 samples (1, 2 and 3 of 4) appears on the edges.
            if levels.len() != 3 {
                return Err(format!(
                    "frame 2: edge coverages {levels:?} of 4, want 1, 2 and 3"
                ));
            }
            Ok(())
        };
        run().map_err(|e| format!("{w}x{h}: {e}"))?;
    }
    Ok(())
}

/// The verification passes on this machine's ANGLE (`vendor/angle/BUILD.json`) and Metal device.
#[test]
fn stage_fbo_renders_into_the_slot_through_an_egl_image() {
    if let Err(e) = probe() {
        panic!(
            "target simplification fails on ANGLE {}: {e}",
            angle::ANGLE_REVISION
        );
    }
}

/// Runs the probe in a child process under the Metal validation layers.
#[test]
#[ignore = "run by the probe_reports_no_metal_validation_messages test in a child process"]
fn validation_child() {
    probe().expect("probe");
}

#[test]
fn probe_reports_no_metal_validation_messages() {
    let out = std::process::Command::new(std::env::current_exe().expect("test binary"))
        .args([
            "--exact",
            "validation_child",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env("MTL_DEBUG_LAYER", "1")
        .env("MTL_SHADER_VALIDATION", "1")
        // Without it shader validation logs only to the unified log, not to the process.
        .env("MTL_SHADER_VALIDATION_REPORT_TO_STDERR", "1")
        .output()
        .expect("the child runs");
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(out.status.success(), "child failed: {text}");
    assert!(text.contains("test validation_child ... ok"), "{text}");
    for on in [
        "Metal API Validation Enabled",
        "Metal GPU Validation Enabled",
    ] {
        assert!(text.contains(on), "missing `{on}`: {text}");
    }
    let messages: Vec<&str> = text
        .lines()
        .filter(|l| !l.contains("Validation Enabled") && !l.contains("validation_child"))
        .filter(|l| {
            let l = l.to_lowercase();
            ["validation", "assert", "invalid", "error", "fault"]
                .iter()
                .any(|n| l.contains(n))
        })
        .collect();
    assert!(messages.is_empty(), "Metal reported: {messages:#?}\n{text}");
}
