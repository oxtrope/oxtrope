//! The WebGL2 binding core on an ANGLE WebGL-compatibility context: thin GL calls, so ANGLE does
//! the WebGL validation; this layer adds what a GL context has no notion of:
//!
//! - **Handles**: every WebGL object is an id of this table, never reused in a session, mapped to its GL name;
//!   a deleted or foreign id is `INVALID_OPERATION` without a GL call, so a recycled GL name never revives a
//!   deleted object. A handle the scene drops without `delete*` is deleted when the JS layer collects it
//!   ([`WebGl::collect`]); the calls whose effect the JS layer's holds follow return whether GL applied them
//!   ([`WebGl::applied`]).
//! - **Errors:** errors made here are queued and `getError` returns them before GL's own.
//! - **The default framebuffer:** a surfaceless context has none, so the binding owns a virtual one, built
//!   as a stage's `stageFbo` (an `RGBA8` texture attached with `glFramebufferTexture2DMultisampleEXT`,
//!   samples 4, and a `D24S8` renderbuffer from `glRenderbufferStorageMultisampleEXT`, samples 4).
//!   `bindFramebuffer(target, null)` binds it; queries report it as null and its attachments as `BACK`,
//!   `DEPTH`, `STENCIL`. Its size is the drawing-buffer size (300 × 150 until set). Between `begin_stage`
//!   and `end_stage` the stage's slot is the default framebuffer instead: its `stageFbo`
//!   ([`WebGl::attach_stage`]), at the active size `W·dpr × H·dpr`.
//! - **`--gl-trace`**: with a trace file the JS layer logs every call through [`WebGl::trace`],
//!   which reads `glGetError` after the call and keeps the error for the scene's next `getError`.
//!
//! `!Send`: the context is current only on the JS/GL thread.

use std::collections::HashMap;
use std::ffi::{CString, c_char, c_void};
use std::io::Write;
use std::path::Path;

use oxtrope_core::PipelineError;

use super::angle::{Angle, check_extensions, cstr, gpu_error};
use super::egl::*;
use super::gl::GlFns;

/// GL enums this layer reads or writes itself (values from the pinned revision's headers).
pub mod consts {
    pub const NO_ERROR: u32 = 0;
    pub const INVALID_ENUM: u32 = 0x0500;
    pub const INVALID_VALUE: u32 = 0x0501;
    pub const INVALID_OPERATION: u32 = 0x0502;
    pub const OUT_OF_MEMORY: u32 = 0x0505;
    pub const FRAMEBUFFER: u32 = 0x8D40;
    pub const READ_FRAMEBUFFER: u32 = 0x8CA8;
    pub const DRAW_FRAMEBUFFER: u32 = 0x8CA9;
    pub const TEXTURE_2D: u32 = 0x0DE1;
    pub const RGBA8: u32 = 0x8058;
    pub const DEPTH24_STENCIL8: u32 = 0x88F0;
    pub const RENDERBUFFER: u32 = 0x8D41;
    pub const COLOR_ATTACHMENT0: u32 = 0x8CE0;
    pub const DEPTH_STENCIL_ATTACHMENT: u32 = 0x821A;
    pub const DEPTH_ATTACHMENT: u32 = 0x8D00;
    pub const STENCIL_ATTACHMENT: u32 = 0x8D20;
    pub const BACK: u32 = 0x0405;
    pub const NONE: u32 = 0;
    pub const TEXTURE_BINDING_2D: u32 = 0x8069;
    pub const RENDERBUFFER_BINDING: u32 = 0x8CA7;
    pub const DRAW_FRAMEBUFFER_BINDING: u32 = 0x8CA6;
    pub const READ_FRAMEBUFFER_BINDING: u32 = 0x8CAA;
    pub const EXTENSIONS: u32 = 0x1F03;
    pub const REQUESTABLE_EXTENSIONS_ANGLE: u32 = 0x93A8;
    pub const COLOR: u32 = 0x1800;
    pub const DEPTH: u32 = 0x1801;
    pub const STENCIL: u32 = 0x1802;
    pub const FRAMEBUFFER_DEFAULT: u32 = 0x8218;
    pub const PIXEL_PACK_BUFFER: u32 = 0x88EB;
    pub const PIXEL_PACK_BUFFER_BINDING: u32 = 0x88ED;
    pub const ARRAY_BUFFER_BINDING: u32 = 0x8894;
    pub const PIXEL_UNPACK_BUFFER_BINDING: u32 = 0x88EF;
    pub const FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE: u32 = 0x8CD0;
    pub const FRAMEBUFFER_ATTACHMENT_OBJECT_NAME: u32 = 0x8CD1;
    pub const READ_BUFFER: u32 = 0x0C02;
    pub const DRAW_BUFFER0: u32 = 0x8825;
    pub const ACTIVE_UNIFORMS: u32 = 0x8B86;
    pub const LINK_STATUS: u32 = 0x8B82;
    pub const MAP_READ_BIT: u32 = 0x0001;
    pub const RENDERBUFFER_SAMPLES: u32 = 0x8CAB;
    pub const SAMPLES: u32 = 0x80A9;
}
use consts::*;

/// The GL extensions the stage output needs: the multisampled render to texture of `stageFbo`,
/// and `GL_OES_EGL_image` for the slot's `EGLImage` texture (`glEGLImageTargetTexture2DOES`).
/// Requested internally, never in the scene's fixed extension list; missing at start = code 3.
pub const REQUIRED_GL_EXTENSIONS: [&str; 2] =
    ["GL_EXT_multisampled_render_to_texture", "GL_OES_EGL_image"];

/// The sample count of the default framebuffer (`samples=4`).
pub const DEFAULT_SAMPLES: i32 = 4;

/// The kinds of WebGL object handles.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u32)]
pub enum Kind {
    Buffer = 1,
    Texture = 2,
    Framebuffer = 3,
    Renderbuffer = 4,
    Program = 5,
    Shader = 6,
    VertexArray = 7,
    Query = 8,
    Sampler = 9,
    TransformFeedback = 10,
    Sync = 11,
    UniformLocation = 12,
}

impl Kind {
    /// The WebGL interface name, as `--gl-trace` writes a handle.
    pub fn interface(self) -> &'static str {
        match self {
            Self::Buffer => "WebGLBuffer",
            Self::Texture => "WebGLTexture",
            Self::Framebuffer => "WebGLFramebuffer",
            Self::Renderbuffer => "WebGLRenderbuffer",
            Self::Program => "WebGLProgram",
            Self::Shader => "WebGLShader",
            Self::VertexArray => "WebGLVertexArrayObject",
            Self::Query => "WebGLQuery",
            Self::Sampler => "WebGLSampler",
            Self::TransformFeedback => "WebGLTransformFeedback",
            Self::Sync => "WebGLSync",
            Self::UniformLocation => "WebGLUniformLocation",
        }
    }

    pub fn from_u32(v: u32) -> Option<Self> {
        Some(match v {
            1 => Self::Buffer,
            2 => Self::Texture,
            3 => Self::Framebuffer,
            4 => Self::Renderbuffer,
            5 => Self::Program,
            6 => Self::Shader,
            7 => Self::VertexArray,
            8 => Self::Query,
            9 => Self::Sampler,
            10 => Self::TransformFeedback,
            11 => Self::Sync,
            12 => Self::UniformLocation,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy)]
struct Obj {
    kind: Kind,
    /// The GL name (a `GLsync` address for `Sync`, the location for `UniformLocation`).
    name: usize,
    /// `UniformLocation`: the program's id and its link count when the location was made.
    program: u32,
    link: u32,
}

/// `getActiveAttrib`/`getActiveUniform`/`getTransformFeedbackVarying` (WebGL `WebGLActiveInfo`).
#[derive(Debug, Clone)]
pub struct ActiveInfo {
    pub size: i32,
    pub type_: u32,
    pub name: String,
}

/// The virtual default framebuffer (module docs).
struct DefaultFramebuffer {
    fbo: u32,
    color: u32,
    depth_stencil: u32,
    width: i32,
    height: i32,
}

/// One WebGL2 context: the session's `EGLContext` (one per session) and its binding state.
pub struct WebGl {
    angle: &'static Angle,
    context: EGLContext,
    objects: HashMap<u32, Obj>,
    by_name: HashMap<(Kind, usize), u32>,
    /// Deleted handles whose name stays in `by_name` (GL may still report the object: an attachment, a VAO's
    /// buffer, an attached shader) until the scene can no longer hold the handle (`forget_deleted`).
    zombies: HashMap<u32, (Kind, usize)>,
    next_id: u32,
    /// Link count per program id: a location of an older link is stale.
    links: HashMap<u32, u32>,
    /// One handle per (program id, link count, GL location): `getUniformLocation` called each frame makes
    /// no new entries.
    locations: HashMap<(u32, u32, i32), u32>,
    /// `(VAO GL name, index)` of attributes last set by `vertexAttribPointer` with `normalized` true:
    /// `VERTEX_ATTRIB_ARRAY_NORMALIZED` returns that flag (WebGL 2.0 §3.7.8 refers to GLES 3.0 §6.1.12,
    /// where it is the value set; ANGLE derives it from the format and reports false for `FLOAT`).
    normalized: std::collections::HashSet<(u32, u32)>,
    /// The program in use (handle id), read from GL once after each `useProgram`; `None` = not read yet.
    current_program: Option<u32>,
    /// GL objects deleted so far (`delete<Object>` and collection), for the test that none is deleted twice.
    gl_deletes: u64,
    /// `OUT_OF_MEMORY` seen in GL's error state: GL's state is undefined after it (GLES 3.0 §2.5), so the
    /// session fails with `Gpu` (code 3) at the end of the call ([`Self::take_fatal`]).
    fatal: Option<PipelineError>,
    errors: Vec<u32>,
    default_fb: DefaultFramebuffer,
    /// The `stageFbo` of the stage drawing now and its active size: the default framebuffer while
    /// it is set.
    stage: Option<(u32, i32, i32)>,
    /// Whether a stage has been attached to this context yet: the first one sets the viewport and
    /// scissor box to its size (the WebGL initial state), later ones leave them to the renderer.
    stage_seen: bool,
    /// `OXTROPE_DEBUG=1`: every traced call is followed by `glFinish` and a GL error is written to
    /// the log.
    debug: bool,
    trace: Option<std::io::BufWriter<std::fs::File>>,
    /// An error queued since the last trace line (the trace names it).
    traced_error: Option<u32>,
}

/// The argument conversion of the generated thin calls: scalars pass as they are, a handle id becomes
/// its GL name (`None` = a deleted or wrong-kind handle, `INVALID_OPERATION`).
pub trait GlArg {
    type Gl;
    /// The GL value, or the error of a refused handle.
    fn resolve(self, gl: &WebGl) -> Result<Self::Gl, u32>;
}

macro_rules! scalar_arg {
    ($($t:ty),*) => { $( impl GlArg for $t { type Gl = $t; fn resolve(self, _: &WebGl) -> Result<$t, u32> { Ok(self) } } )* };
}
scalar_arg!(u32, i32, f32, isize);

impl GlArg for bool {
    type Gl = u8;
    fn resolve(self, _: &WebGl) -> Result<u8, u32> {
        Ok(u8::from(self))
    }
}

macro_rules! handle_ids {
    ($($id:ident => $kind:ident),* $(,)?) => {
        $(
            /// A handle id of one kind (0 = null).
            #[derive(Debug, Clone, Copy, PartialEq, Eq)]
            pub struct $id(pub u32);
            impl GlArg for $id {
                type Gl = u32;
                fn resolve(self, gl: &WebGl) -> Result<u32, u32> {
                    gl.resolve_handle(Kind::$kind, self.0).map(|n| n as u32)
                }
            }
        )*
    };
}
handle_ids!(
    BufferId => Buffer,
    TextureId => Texture,
    FramebufferId => Framebuffer,
    RenderbufferId => Renderbuffer,
    ProgramId => Program,
    ShaderId => Shader,
    VertexArrayId => VertexArray,
    QueryId => Query,
    SamplerId => Sampler,
    TransformFeedbackId => TransformFeedback,
);

/// The texture targets a call takes (WebGL 1.0 §5.14.8, WebGL 2.0 §3.7.6), for [`WebGl::no_texture`].
pub(super) mod tex_targets {
    const TEXTURE_2D: u32 = 0x0DE1;
    const CUBE_MAP: u32 = 0x8513;
    const FACES: [u32; 6] = [0x8515, 0x8516, 0x8517, 0x8518, 0x8519, 0x851A];
    const TEXTURE_3D: u32 = 0x806F;
    const TEXTURE_2D_ARRAY: u32 = 0x8C1A;
    /// `texParameter*`, `getTexParameter`, `generateMipmap`.
    pub const OBJECT: &[u32] = &[TEXTURE_2D, CUBE_MAP, TEXTURE_3D, TEXTURE_2D_ARRAY];
    /// `texStorage2D`.
    pub const STORAGE_2D: &[u32] = &[TEXTURE_2D, CUBE_MAP];
    /// The 2D image calls (`texImage2D`, `copyTexImage2D`, `compressedTexImage2D`, their sub calls).
    pub const IMAGE_2D: &[u32] = &[
        TEXTURE_2D, FACES[0], FACES[1], FACES[2], FACES[3], FACES[4], FACES[5],
    ];
    /// The 3D calls (`texImage3D`, `texStorage3D`, `copyTexSubImage3D`, `compressedTexImage3D`, …).
    pub const IMAGE_3D: &[u32] = &[TEXTURE_3D, TEXTURE_2D_ARRAY];
}

/// Thin calls on a texture target: [`WebGl::no_texture`] first, then as [`thin!`].
macro_rules! thin_tex {
    ($( fn $method:ident => $glfn:ident ( target, $( $arg:ident : $ty:ty ),* ) in $valid:expr; )*) => {
        impl WebGl {
            $(
                #[allow(clippy::too_many_arguments)]
                pub fn $method(&mut self, target: u32, $( $arg: $ty ),*) {
                    if self.no_texture(target, $valid) {
                        return;
                    }
                    // SAFETY: scalar arguments only, on the context current on this thread; ANGLE's
                    // WebGL validation checks their values.
                    unsafe { (self.angle.gl.$glfn)( target, $( $arg ),* ) }
                }
            )*
        }
    };
}

thin_tex! {
    fn gl_copy_tex_image_2d => glCopyTexImage2D(target, level: i32, internalformat: u32, x: i32, y: i32, w: i32, h: i32, border: i32) in tex_targets::IMAGE_2D;
    fn gl_copy_tex_sub_image_2d => glCopyTexSubImage2D(target, level: i32, xoff: i32, yoff: i32, x: i32, y: i32, w: i32, h: i32) in tex_targets::IMAGE_2D;
    fn gl_copy_tex_sub_image_3d => glCopyTexSubImage3D(target, level: i32, xoff: i32, yoff: i32, zoff: i32, x: i32, y: i32, w: i32, h: i32) in tex_targets::IMAGE_3D;
    fn generate_mipmap => glGenerateMipmap(target, ) in tex_targets::OBJECT;
    fn tex_parameterf => glTexParameterf(target, pname: u32, param: f32) in tex_targets::OBJECT;
    fn tex_parameteri => glTexParameteri(target, pname: u32, param: i32) in tex_targets::OBJECT;
    fn tex_storage_2d => glTexStorage2D(target, levels: i32, internalformat: u32, w: i32, h: i32) in tex_targets::STORAGE_2D;
    fn tex_storage_3d => glTexStorage3D(target, levels: i32, internalformat: u32, w: i32, h: i32, d: i32) in tex_targets::IMAGE_3D;
}

/// As [`thin!`], returning whether the call was applied: a refused handle or a GL error is `false`.
macro_rules! thin_held {
    ($( fn $method:ident => $glfn:ident ( $( $arg:ident : $ty:ty ),* ); )*) => {
        impl WebGl {
            $(
                #[allow(clippy::too_many_arguments)]
                pub fn $method(&mut self, $( $arg: $ty ),*) -> bool {
                    $( let Some($arg) = self.arg($arg) else {
                        return false;
                    }; )*
                    let gl = self.angle;
                    // SAFETY: scalar and GL-name arguments only, on the context current on this thread;
                    // ANGLE's WebGL validation checks their values.
                    self.applied(|| unsafe { (gl.gl.$glfn)( $( $arg ),* ) })
                }
            )*
        }
    };
}

/// Thin calls whose arguments are scalars and handles (one Rust function per WebGL method).
macro_rules! thin {
    ($( fn $method:ident => $glfn:ident ( $( $arg:ident : $ty:ty ),* ); )*) => {
        impl WebGl {
            $(
                #[allow(clippy::too_many_arguments)]
                pub fn $method(&mut self, $( $arg: $ty ),*) {
                    $( let Some($arg) = self.arg($arg) else {
                        return;
                    }; )*
                    // SAFETY: scalar and GL-name arguments only, on the context current on this thread;
                    // ANGLE's WebGL validation checks their values.
                    unsafe { (self.angle.gl.$glfn)( $( $arg ),* ) }
                }
            )*
        }
    };
}

thin! {
    fn blend_color => glBlendColor(r: f32, g: f32, b: f32, a: f32);
    fn blend_equation => glBlendEquation(mode: u32);
    fn blend_equation_separate => glBlendEquationSeparate(rgb: u32, alpha: u32);
    fn blend_func => glBlendFunc(s: u32, d: u32);
    fn blend_func_separate => glBlendFuncSeparate(src_rgb: u32, dst_rgb: u32, src_a: u32, dst_a: u32);
    fn clear => glClear(mask: u32);
    fn clear_color => glClearColor(r: f32, g: f32, b: f32, a: f32);
    fn clear_depth => glClearDepthf(d: f32);
    fn clear_stencil => glClearStencil(s: i32);
    fn color_mask => glColorMask(r: bool, g: bool, b: bool, a: bool);
    fn compile_shader => glCompileShader(shader: ShaderId);
    fn cull_face => glCullFace(mode: u32);
    fn depth_func => glDepthFunc(func: u32);
    fn depth_mask => glDepthMask(flag: bool);
    fn depth_range => glDepthRangef(near: f32, far: f32);
    fn disable => glDisable(cap: u32);
    fn disable_vertex_attrib_array => glDisableVertexAttribArray(index: u32);
    fn draw_arrays => glDrawArrays(mode: u32, first: i32, count: i32);
    fn enable => glEnable(cap: u32);
    fn enable_vertex_attrib_array => glEnableVertexAttribArray(index: u32);
    fn finish => glFinish();
    fn flush => glFlush();
    fn front_face => glFrontFace(mode: u32);
    fn hint => glHint(target: u32, mode: u32);
    fn line_width => glLineWidth(width: f32);
    fn pixel_storei => glPixelStorei(pname: u32, param: i32);
    fn polygon_offset => glPolygonOffset(factor: f32, units: f32);
    fn renderbuffer_storage => glRenderbufferStorage(target: u32, internalformat: u32, w: i32, h: i32);
    fn sample_coverage => glSampleCoverage(value: f32, invert: bool);
    fn scissor => glScissor(x: i32, y: i32, w: i32, h: i32);
    fn stencil_func => glStencilFunc(func: u32, reference: i32, mask: u32);
    fn stencil_func_separate => glStencilFuncSeparate(face: u32, func: u32, reference: i32, mask: u32);
    fn stencil_mask => glStencilMask(mask: u32);
    fn stencil_mask_separate => glStencilMaskSeparate(face: u32, mask: u32);
    fn stencil_op => glStencilOp(fail: u32, zfail: u32, zpass: u32);
    fn stencil_op_separate => glStencilOpSeparate(face: u32, fail: u32, zfail: u32, zpass: u32);
    fn validate_program => glValidateProgram(program: ProgramId);
    fn vertex_attrib_4f => glVertexAttrib4f(index: u32, x: f32, y: f32, z: f32, w: f32);
    fn viewport => glViewport(x: i32, y: i32, w: i32, h: i32);
    // WebGL2
    fn gl_blit_framebuffer => glBlitFramebuffer(sx0: i32, sy0: i32, sx1: i32, sy1: i32, dx0: i32, dy0: i32, dx1: i32, dy1: i32, mask: u32, filter: u32);
    fn clear_bufferfi => glClearBufferfi(buffer: u32, drawbuffer: i32, depth: f32, stencil: i32);
    fn copy_buffer_sub_data => glCopyBufferSubData(read: u32, write: u32, read_offset: isize, write_offset: isize, size: isize);
    fn draw_arrays_instanced => glDrawArraysInstanced(mode: u32, first: i32, count: i32, instances: i32);
    fn pause_transform_feedback => glPauseTransformFeedback();
    fn renderbuffer_storage_multisample => glRenderbufferStorageMultisample(target: u32, samples: i32, internalformat: u32, w: i32, h: i32);
    fn resume_transform_feedback => glResumeTransformFeedback();
    fn sampler_parameterf => glSamplerParameterf(sampler: SamplerId, pname: u32, param: f32);
    fn sampler_parameteri => glSamplerParameteri(sampler: SamplerId, pname: u32, param: i32);
    fn uniform_block_binding => glUniformBlockBinding(program: ProgramId, index: u32, binding: u32);
    fn vertex_attrib_divisor => glVertexAttribDivisor(index: u32, divisor: u32);
    fn vertex_attrib_i4i => glVertexAttribI4i(index: u32, x: i32, y: i32, z: i32, w: i32);
    fn vertex_attrib_i4ui => glVertexAttribI4ui(index: u32, x: u32, y: u32, z: u32, w: u32);
    // EXT_clip_control
    fn clip_control => glClipControlEXT(origin: u32, depth: u32);
}

// Thin calls whose effect the JS layer's holds follow: each returns whether GL applied it
// (`WebGl::applied`), as a refused call keeps the old binding.
thin_held! {
    fn end_transform_feedback => glEndTransformFeedback();
    fn begin_transform_feedback => glBeginTransformFeedback(mode: u32);
    fn active_texture => glActiveTexture(texture: u32);
    fn attach_shader => glAttachShader(program: ProgramId, shader: ShaderId);
    fn bind_buffer => glBindBuffer(target: u32, buffer: BufferId);
    fn bind_renderbuffer => glBindRenderbuffer(target: u32, renderbuffer: RenderbufferId);
    fn bind_texture => glBindTexture(target: u32, texture: TextureId);
    fn detach_shader => glDetachShader(program: ProgramId, shader: ShaderId);
    fn begin_query => glBeginQuery(target: u32, query: QueryId);
    fn bind_buffer_base => glBindBufferBase(target: u32, index: u32, buffer: BufferId);
    fn bind_buffer_range => glBindBufferRange(target: u32, index: u32, buffer: BufferId, offset: isize, size: isize);
    fn bind_sampler => glBindSampler(unit: u32, sampler: SamplerId);
    fn bind_transform_feedback => glBindTransformFeedback(target: u32, tf: TransformFeedbackId);
    fn bind_vertex_array => glBindVertexArray(array: VertexArrayId);
    fn end_query => glEndQuery(target: u32);
}

impl WebGl {
    /// The session's context: checks that ANGLE's device is the session's (`registry_id`), creates the
    /// WebGL-compatibility ES 3.0 context, makes it current without a surface, checks
    /// [`REQUIRED_GL_EXTENSIONS`] and builds the virtual default framebuffer. Every failure is code 3.
    pub fn create(
        angle: &'static Angle,
        registry_id: u64,
        trace: Option<&Path>,
        debug: bool,
    ) -> Result<Self, PipelineError> {
        if angle.registry_id != registry_id {
            return Err(gpu_error(format!(
                "ANGLE's Metal device (registryID {:#x}) is not the compositor's ({registry_id:#x})",
                angle.registry_id
            )));
        }
        let egl = &angle.egl;
        let display = angle.display();
        let attribs = [
            EGL_CONTEXT_MAJOR_VERSION,
            3,
            EGL_CONTEXT_MINOR_VERSION,
            0,
            EGL_CONTEXT_WEBGL_COMPATIBILITY_ANGLE,
            EGL_TRUE,
            // WebGL has no client-side arrays and no implicit object creation by `bind*`.
            EGL_CONTEXT_CLIENT_ARRAYS_ENABLED_ANGLE,
            EGL_FALSE,
            EGL_CONTEXT_BIND_GENERATES_RESOURCE_CHROMIUM,
            EGL_FALSE,
            // WebGL zero-initializes every resource and bounds every access.
            EGL_ROBUST_RESOURCE_INITIALIZATION_ANGLE,
            EGL_TRUE,
            EGL_CONTEXT_OPENGL_ROBUST_ACCESS_EXT,
            EGL_TRUE,
            EGL_NONE,
        ];
        // SAFETY: an initialized display, no config (`EGL_KHR_no_config_context`), an `EGL_NONE`-terminated
        // attribute list alive across the call.
        let context = unsafe {
            (egl.eglCreateContext)(display, EGL_NO_CONFIG_KHR, EGL_NO_CONTEXT, attribs.as_ptr())
        };
        if context.is_null() {
            return Err(gpu_error(format!(
                "eglCreateContext (WebGL-compatible ES 3.0) failed: 0x{:x}",
                // SAFETY: no arguments.
                unsafe { (egl.eglGetError)() }
            )));
        }
        // SAFETY: surfaceless make-current (`EGL_KHR_surfaceless_context`, checked at load).
        if unsafe { (egl.eglMakeCurrent)(display, EGL_NO_SURFACE, EGL_NO_SURFACE, context) } == 0 {
            // SAFETY: no arguments; then the context made above.
            let err = unsafe { (egl.eglGetError)() };
            // SAFETY: the context made above, not current.
            unsafe { (egl.eglDestroyContext)(display, context) };
            return Err(gpu_error(format!(
                "eglMakeCurrent (surfaceless) failed: 0x{err:x}"
            )));
        }
        let trace = match trace {
            Some(path) => Some(std::io::BufWriter::new(
                std::fs::File::create(path).map_err(|e| PipelineError::Io {
                    path: path.to_owned(),
                    source: e,
                })?,
            )),
            None => None,
        };
        let mut gl = Self {
            angle,
            context,
            objects: HashMap::new(),
            by_name: HashMap::new(),
            next_id: 1,
            zombies: HashMap::new(),
            links: HashMap::new(),
            locations: HashMap::new(),
            current_program: None,
            gl_deletes: 0,
            fatal: None,
            normalized: std::collections::HashSet::new(),
            errors: Vec::new(),
            default_fb: DefaultFramebuffer {
                fbo: 0,
                color: 0,
                depth_stencil: 0,
                width: 0,
                height: 0,
            },
            stage: None,
            stage_seen: false,
            debug,
            trace,
            traced_error: None,
        };
        check_extensions("GL", &gl.gl_extensions(), &REQUIRED_GL_EXTENSIONS)?;
        for name in REQUIRED_GL_EXTENSIONS {
            gl.request_extension(name);
        }
        gl.set_drawing_buffer_size(300, 150);
        // WebGL 1.0 §5.14.4 (viewport) and §5.14.3 (scissor box): both start at the drawing buffer's size; a
        // surfaceless context starts them at 0x0.
        // SAFETY: scalar arguments, current context.
        unsafe {
            (gl.fns().glViewport)(0, 0, 300, 150);
            (gl.fns().glScissor)(0, 0, 300, 150);
            // WebGL 2.0 §5 "PRIMITIVE_RESTART_FIXED_INDEX is always enabled"; the scene cannot change it.
            (gl.fns().glEnable)(0x8D69);
        }
        // SAFETY: no arguments, current context.
        let err = unsafe { (gl.fns().glGetError)() };
        if err != NO_ERROR {
            return Err(gpu_error(format!(
                "the default framebuffer could not be made: GL error 0x{err:x}"
            )));
        }
        Ok(gl)
    }

    pub(super) fn fns(&self) -> &'static GlFns {
        &self.angle.gl
    }

    /// The loaded ANGLE (its EGL and GL entry points and the display), for the stage output.
    pub fn angle(&self) -> &'static Angle {
        self.angle
    }

    /// Whether this context is the one current on this thread.
    pub fn is_current(&self) -> bool {
        // SAFETY: no arguments.
        unsafe { (self.angle.egl.eglGetCurrentContext)() == self.context }
    }

    // --- errors ---------------------------------------------------------------------------------

    /// Queues a WebGL error made by this layer (once per kind, as GL error flags).
    pub fn synthesize(&mut self, error: u32) {
        self.note_out_of_memory(error);
        if !self.errors.contains(&error) {
            self.errors.push(error);
        }
        self.traced_error.get_or_insert(error);
    }

    /// Moves the errors GL holds into this layer's queue before a call whose own GL errors this layer reads
    /// (so the scene still sees them from `getError`). GL may hold several flag-code pairs (GLES 3.0 §2.5):
    /// all are moved; the binding keeps one per kind.
    pub fn stash_pending_error(&mut self) {
        loop {
            // SAFETY: no arguments, current context.
            let err = unsafe { (self.fns().glGetError)() };
            if err == NO_ERROR {
                return;
            }
            self.note_out_of_memory(err);
            if !self.errors.contains(&err) {
                self.errors.push(err);
            }
        }
    }

    /// `OUT_OF_MEMORY` leaves GL's state undefined (GLES 3.0 §2.5), so no later frame of the session can be
    /// trusted: it becomes the session's sticky `Gpu` error, taken by the binding after the call.
    fn note_out_of_memory(&mut self, error: u32) {
        if error == OUT_OF_MEMORY && self.fatal.is_none() {
            self.fatal = Some(gpu_error(
                "GL_OUT_OF_MEMORY: the WebGL context's state is undefined after it (GLES 3.0 §2.5)",
            ));
        }
    }

    /// The sticky error a call raised (`OUT_OF_MEMORY`), once.
    pub fn take_fatal(&mut self) -> Option<PipelineError> {
        self.fatal.take()
    }

    /// Runs a call whose effect the JS layer's holds follow and returns whether GL applied it: GL's pending
    /// errors join the queue first, then an error of the call itself is queued and is `false` (a command that
    /// raises an error has no effect, GLES 3.0 §2.5). Reading the error state is cheaper than reading the
    /// binding back, which needs a query of its own per call.
    pub fn applied(&mut self, call: impl FnOnce()) -> bool {
        self.stash_pending_error();
        call();
        // SAFETY: no arguments, current context.
        let err = unsafe { (self.fns().glGetError)() };
        if err != NO_ERROR {
            self.synthesize(err);
        }
        err == NO_ERROR
    }

    /// Sizes of the handle tables (objects, names, uniform locations), for the tests that per-frame
    /// create/delete does not grow them.
    pub fn table_sizes(&self) -> [usize; 3] {
        [
            self.objects.len(),
            self.by_name.len() + self.zombies.len(),
            self.locations.len(),
        ]
    }

    /// The scene's handle object of `id` was collected (the JS layer's finalizer): a live object is deleted as
    /// if by `delete<Object>` (WebGL 1.0 §5.14.5–§5.14.9: "automatically marked for deletion when the JS object
    /// is destroyed"); nothing GL uses holds it, as the JS layer holds what GL holds. Then its name entry goes
    /// ([`Self::forget_deleted`]). An id deleted before is not deleted again. With `--gl-trace`, a deletion by
    /// collection is a `collect(<interface>#<id>)` line.
    pub fn collect(&mut self, id: u32) {
        if let Some(kind) = self.objects.get(&id).map(|o| o.kind)
            && kind != Kind::UniformLocation
        {
            self.delete_object(kind, id);
            if let Some(out) = self.trace.as_mut() {
                let _ = writeln!(out, "collect({}#{id})", kind.interface());
            }
        }
        self.forget_deleted(id);
    }

    /// The scene's handle object of a deleted `id` is gone (the JS layer's finalizer): GL may still report the
    /// name, but no getter can return the handle any more, so its name entry goes.
    pub fn forget_deleted(&mut self, id: u32) {
        if let Some(key) = self.zombies.remove(&id)
            && self.by_name.get(&key) == Some(&id)
        {
            self.by_name.remove(&key);
        }
    }

    /// `getError`: this layer's queued errors first, then GL's.
    pub fn get_error(&mut self) -> u32 {
        // GL's flags join this layer's queue first, so a kind both hold is reported once (several flag-code
        // pairs allowed, GLES 3.0 §2.5; the binding keeps one per kind).
        self.stash_pending_error();
        if self.errors.is_empty() {
            NO_ERROR
        } else {
            self.errors.remove(0)
        }
    }

    // --- --gl-trace -----------------------------------------------------------------------------

    /// Whether every call goes through [`WebGl::trace`]: `--gl-trace` or `OXTROPE_DEBUG=1`.
    pub fn tracing(&self) -> bool {
        self.trace.is_some() || self.debug
    }

    /// One `--gl-trace` line: the call as the JS layer wrote it, then the error after it. A GL
    /// error read here stays queued for the scene's next `getError`.
    pub fn trace(&mut self, line: &str) -> Result<(), PipelineError> {
        if self.debug {
            // `OXTROPE_DEBUG=1`: synchronous GL, so a GPU fault shows at its call.
            // SAFETY: no arguments, current context.
            unsafe { (self.fns().glFinish)() };
        }
        loop {
            // SAFETY: no arguments, current context.
            let gl_error = unsafe { (self.fns().glGetError)() };
            if gl_error == NO_ERROR {
                break;
            }
            self.synthesize(gl_error);
        }
        let error = self.traced_error.take().unwrap_or(NO_ERROR);
        if self.debug && error != NO_ERROR {
            oxtrope_core::log::info(&format!(
                "oxtrope: debug: GL error 0x{error:04x} after {line}"
            ));
        }
        if let Some(out) = self.trace.as_mut() {
            // A line with an error is flushed at once, so a run that dies after it keeps it.
            let written = if error == NO_ERROR {
                writeln!(out, "{line}")
            } else {
                writeln!(out, "{line} ! 0x{error:04x}").and_then(|()| out.flush())
            };
            written.map_err(|e| PipelineError::Io {
                path: "--gl-trace".into(),
                source: e,
            })?;
        }
        Ok(())
    }

    /// Writes the buffered trace lines.
    pub fn flush_trace(&mut self) {
        if let Some(out) = self.trace.as_mut() {
            let _ = out.flush();
        }
    }

    // --- extensions -----------------------------------------------------------------------------

    /// The GL extensions enabled or requestable on this context.
    pub fn gl_extensions(&self) -> String {
        // SAFETY: current context; the strings are owned by ANGLE and live while the context does.
        let (enabled, requestable) = unsafe {
            (
                cstr((self.fns().glGetString)(EXTENSIONS).cast::<c_char>()),
                cstr((self.fns().glGetString)(REQUESTABLE_EXTENSIONS_ANGLE).cast::<c_char>()),
            )
        };
        format!("{enabled} {requestable}")
    }

    /// Enables a GL extension (`GL_ANGLE_request_extension`); `false` if ANGLE does not have it.
    pub fn request_extension(&mut self, name: &str) -> bool {
        let extensions = self.gl_extensions();
        if !extensions.split_ascii_whitespace().any(|e| e == name) {
            return false;
        }
        let Ok(c) = CString::new(name) else {
            return false;
        };
        // SAFETY: a NUL-terminated name, current context.
        unsafe { (self.fns().glRequestExtensionANGLE)(c.as_ptr()) };
        true
    }

    // --- handles --------------------------------------------------------------------------------

    fn insert(&mut self, kind: Kind, name: usize, program: u32, link: u32) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        self.objects.insert(
            id,
            Obj {
                kind,
                name,
                program,
                link,
            },
        );
        self.by_name.insert((kind, name), id);
        id
    }

    /// The GL name of a live handle of `kind`; `Some(0)` for the null id.
    pub fn name_of(&self, kind: Kind, id: u32) -> Option<usize> {
        if id == 0 {
            return Some(0);
        }
        self.objects
            .get(&id)
            .filter(|o| o.kind == kind)
            .map(|o| o.name)
    }

    /// A handle argument's GL name. A handle of another kind, an unknown id, or a deleted one is `INVALID_OPERATION`
    /// (WebGL 1.0 §5.14: binding a deleted object), except a deleted program or shader: GL still has it while it
    /// is attached or in use (GLES 3.0 §7.3, §7.1), so its name is passed on; once GL destroyed it, `INVALID_VALUE`,
    /// GL's error for a name that is no program or shader.
    pub fn resolve_handle(&self, kind: Kind, id: u32) -> Result<usize, u32> {
        if let Some(name) = self.name_of(kind, id) {
            return Ok(name);
        }
        if matches!(kind, Kind::Program | Kind::Shader) && id != 0 && id < self.next_id {
            return match self.zombies.get(&id) {
                Some(&(k, name))
                    if k == kind
                        && self.by_name.get(&(k, name)) == Some(&id)
                        && self.gl_object_alive(k, name) =>
                {
                    Ok(name)
                }
                Some(&(k, _)) if k != kind => Err(INVALID_OPERATION),
                _ => Err(INVALID_VALUE),
            };
        }
        Err(INVALID_OPERATION)
    }

    /// Whether GL still has the program or shader `name` (flagged for deletion, still attached or in use). The name
    /// is not reused while the handle's entry stands: a new object of that name replaces it (`insert`).
    fn gl_object_alive(&self, kind: Kind, name: usize) -> bool {
        let fns = self.fns();
        // SAFETY: a scalar name, current context.
        unsafe {
            match kind {
                Kind::Program => (fns.glIsProgram)(name as u32) != 0,
                Kind::Shader => (fns.glIsShader)(name as u32) != 0,
                _ => false,
            }
        }
    }

    /// `resolve` with the refusal queued as the scene's error.
    pub fn arg<A: GlArg>(&mut self, a: A) -> Option<A::Gl> {
        match a.resolve(self) {
            Ok(v) => Some(v),
            Err(e) => {
                self.synthesize(e);
                None
            }
        }
    }

    /// The handle id of a GL name of `kind` (0 if none, or for the default framebuffer).
    pub fn id_of(&self, kind: Kind, name: usize) -> u32 {
        if name == 0 {
            return 0;
        }
        // A deleted object GL still reports is still referenced (a container keeps it alive, GLES 3.0 §D.1.2),
        // so its handle is returned; a name GL reused belongs to the newer handle (`create_object` replaces it).
        self.by_name.get(&(kind, name)).copied().unwrap_or(0)
    }

    /// `create<Object>()` for every kind made by `glGen*` or `glCreateProgram`; 0 on failure.
    pub fn create_object(&mut self, kind: Kind) -> u32 {
        let fns = self.fns();
        let mut name = 0u32;
        // SAFETY: one name into a valid `u32`, current context.
        unsafe {
            match kind {
                Kind::Buffer => (fns.glGenBuffers)(1, &mut name),
                Kind::Texture => (fns.glGenTextures)(1, &mut name),
                Kind::Framebuffer => (fns.glGenFramebuffers)(1, &mut name),
                Kind::Renderbuffer => (fns.glGenRenderbuffers)(1, &mut name),
                Kind::VertexArray => (fns.glGenVertexArrays)(1, &mut name),
                Kind::Query => (fns.glGenQueries)(1, &mut name),
                Kind::Sampler => (fns.glGenSamplers)(1, &mut name),
                Kind::TransformFeedback => (fns.glGenTransformFeedbacks)(1, &mut name),
                Kind::Program => name = (fns.glCreateProgram)(),
                Kind::Shader | Kind::Sync | Kind::UniformLocation => {
                    self.synthesize(INVALID_OPERATION);
                    return 0;
                }
            }
        }
        if name == 0 {
            return 0;
        }
        self.insert(kind, name as usize, 0, 0)
    }

    /// `createShader(type)`: 0 (null) when GL refuses the type.
    pub fn create_shader(&mut self, type_: u32) -> u32 {
        // SAFETY: scalar argument, current context.
        let name = unsafe { (self.fns().glCreateShader)(type_) };
        if name == 0 {
            return 0;
        }
        self.insert(Kind::Shader, name as usize, 0, 0)
    }

    /// `delete<Object>(obj)`: a null or already deleted handle does nothing; a handle of another kind is
    /// `INVALID_OPERATION`.
    pub fn delete_object(&mut self, kind: Kind, id: u32) {
        if id == 0 {
            return;
        }
        let Some(obj) = self.objects.get(&id).copied() else {
            // An id below `next_id` was made and deleted before: nothing to do. Any other is not a handle.
            if id >= self.next_id {
                self.synthesize(INVALID_OPERATION);
            }
            return;
        };
        if obj.kind != kind {
            return self.synthesize(INVALID_OPERATION);
        }
        self.objects.remove(&id);
        let name = obj.name;
        // Objects no container keeps alive leave the name table at once; a buffer, texture, renderbuffer,
        // shader or program GL may still report (an attachment, a VAO, a program in use) keeps its entry while the
        // scene can hold the handle (`forget_deleted`).
        if self.by_name.get(&(kind, name)) == Some(&id) {
            if matches!(
                kind,
                Kind::Buffer | Kind::Texture | Kind::Renderbuffer | Kind::Shader | Kind::Program
            ) {
                self.zombies.insert(id, (kind, name));
            } else {
                self.by_name.remove(&(kind, name));
            }
        }
        if kind == Kind::Program && self.current_program != Some(id) {
            self.drop_locations(id);
        }
        let n = name as u32;
        let fns = self.fns();
        // SAFETY: one live GL name of the matching kind, current context.
        unsafe {
            match kind {
                Kind::Buffer => (fns.glDeleteBuffers)(1, &n),
                Kind::Texture => (fns.glDeleteTextures)(1, &n),
                Kind::Framebuffer => {
                    (fns.glDeleteFramebuffers)(1, &n);
                    // A deleted bound framebuffer leaves the default one bound (GL binds 0).
                    self.rebind_default_if_unbound();
                }
                Kind::Renderbuffer => (fns.glDeleteRenderbuffers)(1, &n),
                Kind::VertexArray => {
                    (fns.glDeleteVertexArrays)(1, &n);
                    self.normalized.retain(|&(vao, _)| vao != n);
                }
                Kind::Query => (fns.glDeleteQueries)(1, &n),
                Kind::Sampler => (fns.glDeleteSamplers)(1, &n),
                Kind::TransformFeedback => (fns.glDeleteTransformFeedbacks)(1, &n),
                Kind::Program => (fns.glDeleteProgram)(n),
                Kind::Shader => (fns.glDeleteShader)(n),
                Kind::Sync => (fns.glDeleteSync)(name as *mut c_void),
                Kind::UniformLocation => return,
            }
        }
        self.gl_deletes += 1;
    }

    /// GL objects deleted so far (an explicit `delete<Object>` followed by collection deletes
    /// once).
    pub fn gl_deletes(&self) -> u64 {
        self.gl_deletes
    }

    /// `is<Object>(obj)`: a live handle of `kind` that GL also reports as an object; a deleted program or
    /// shader while GL still has it (attached, in use: GLES 3.0 §7.1, §7.3), as for the other calls
    /// ([`Self::resolve_handle`]).
    pub fn is_object(&mut self, kind: Kind, id: u32) -> bool {
        if id == 0 {
            return false;
        }
        let name = if matches!(kind, Kind::Program | Kind::Shader) {
            self.resolve_handle(kind, id).ok()
        } else {
            self.name_of(kind, id)
        };
        let Some(name) = name else {
            return false;
        };
        let n = name as u32;
        let fns = self.fns();
        // SAFETY: a GL name (or `GLsync`) of the matching kind, current context.
        let r = unsafe {
            match kind {
                Kind::Buffer => (fns.glIsBuffer)(n),
                Kind::Texture => (fns.glIsTexture)(n),
                Kind::Framebuffer => (fns.glIsFramebuffer)(n),
                Kind::Renderbuffer => (fns.glIsRenderbuffer)(n),
                Kind::VertexArray => (fns.glIsVertexArray)(n),
                Kind::Query => (fns.glIsQuery)(n),
                Kind::Sampler => (fns.glIsSampler)(n),
                Kind::TransformFeedback => (fns.glIsTransformFeedback)(n),
                Kind::Program => (fns.glIsProgram)(n),
                Kind::Shader => (fns.glIsShader)(n),
                Kind::Sync => (fns.glIsSync)(name as *mut c_void),
                Kind::UniformLocation => 1,
            }
        };
        r != 0
    }

    /// Whether `id` is a handle of `kind` that was deleted (WebGL refuses some calls on those).
    pub fn is_deleted(&self, kind: Kind, id: u32) -> bool {
        let _ = kind;
        id != 0 && id < self.next_id && !self.objects.contains_key(&id)
    }

    // --- the default framebuffer -----------------------------------------------------------------

    /// Sets the drawing-buffer size: the default framebuffer's storage is made again at `width × height`
    /// (both at least 1); the scene's bindings are kept.
    pub fn set_drawing_buffer_size(&mut self, width: i32, height: i32) {
        // A size GL cannot allocate gives a smaller drawing buffer (WebGL 1.0 §2.2): each side at most the
        // texture, renderbuffer and viewport limits.
        let limits = [
            self.get_integers(0x0D33 /* MAX_TEXTURE_SIZE */, 1),
            self.get_integers(0x84E8 /* MAX_RENDERBUFFER_SIZE */, 1),
            self.get_integers(0x0D3A /* MAX_VIEWPORT_DIMS */, 2),
        ];
        let max = |i: usize| {
            limits
                .iter()
                .filter_map(|l| l.get(i.min(l.len().saturating_sub(1))).copied())
                .min()
                .unwrap_or(i32::MAX)
                .max(1)
        };
        let (mut width, mut height) = (width.clamp(1, max(0)), height.clamp(1, max(1)));
        if self.default_fb.fbo != 0
            && (width, height) == (self.default_fb.width, self.default_fb.height)
        {
            return;
        }
        // Within the limits GL may still refuse the memory: half the size until it allocates. GL's errors of
        // the internal calls never reach the scene; one queued before stays its own.
        self.stash_pending_error();
        while !self.allocate_default_framebuffer(width, height) && (width, height) != (1, 1) {
            (width, height) = ((width / 2).max(1), (height / 2).max(1));
        }
    }

    /// Makes the default framebuffer's storage at `width × height`; false if GL refused it.
    fn allocate_default_framebuffer(&mut self, width: i32, height: i32) -> bool {
        let fns = self.fns();
        let (mut tex, mut rb, mut draw, mut read) = (0, 0, 0, 0);
        // SAFETY: GL state queries and object calls on internal names, current context; every out pointer
        // is a valid `i32`/`u32`.
        unsafe {
            (fns.glGetIntegerv)(TEXTURE_BINDING_2D, &mut tex);
            (fns.glGetIntegerv)(RENDERBUFFER_BINDING, &mut rb);
            (fns.glGetIntegerv)(DRAW_FRAMEBUFFER_BINDING, &mut draw);
            (fns.glGetIntegerv)(READ_FRAMEBUFFER_BINDING, &mut read);
            let old = [self.default_fb.color];
            if old[0] != 0 {
                (fns.glDeleteTextures)(1, old.as_ptr());
                (fns.glDeleteRenderbuffers)(1, &self.default_fb.depth_stencil);
            } else {
                (fns.glGenFramebuffers)(1, &mut self.default_fb.fbo);
            }
            let fb = &mut self.default_fb;
            (fns.glGenTextures)(1, &mut fb.color);
            (fns.glBindTexture)(TEXTURE_2D, fb.color);
            (fns.glTexStorage2D)(TEXTURE_2D, 1, RGBA8, width, height);
            (fns.glGenRenderbuffers)(1, &mut fb.depth_stencil);
            (fns.glBindRenderbuffer)(RENDERBUFFER, fb.depth_stencil);
            (fns.glRenderbufferStorageMultisampleEXT)(
                RENDERBUFFER,
                DEFAULT_SAMPLES,
                DEPTH24_STENCIL8,
                width,
                height,
            );
            (fns.glBindFramebuffer)(FRAMEBUFFER, fb.fbo);
            (fns.glFramebufferTexture2DMultisampleEXT)(
                FRAMEBUFFER,
                COLOR_ATTACHMENT0,
                TEXTURE_2D,
                fb.color,
                0,
                DEFAULT_SAMPLES,
            );
            (fns.glFramebufferRenderbuffer)(
                FRAMEBUFFER,
                DEPTH_STENCIL_ATTACHMENT,
                RENDERBUFFER,
                fb.depth_stencil,
            );
            fb.width = width;
            fb.height = height;
            let fbo = fb.fbo as i32;
            (fns.glBindTexture)(TEXTURE_2D, tex as u32);
            (fns.glBindRenderbuffer)(RENDERBUFFER, rb as u32);
            let restore = |b: i32| if b == 0 { fbo } else { b } as u32;
            (fns.glBindFramebuffer)(DRAW_FRAMEBUFFER, restore(draw));
            (fns.glBindFramebuffer)(READ_FRAMEBUFFER, restore(read));
            (fns.glGetError)() == NO_ERROR
        }
    }

    /// The drawing-buffer size: the stage's active size while a stage draws.
    pub fn drawing_buffer_size(&self) -> (i32, i32) {
        match self.stage {
            Some((_, w, h)) => (w, h),
            None => (self.default_fb.width, self.default_fb.height),
        }
    }

    /// The GL framebuffer behind the scene's null: the drawing stage's `stageFbo`, else the binding's own.
    fn default_fbo(&self) -> u32 {
        self.stage.map_or(self.default_fb.fbo, |(fbo, ..)| fbo)
    }

    /// `begin_stage`: the stage's `stageFbo` (complete, `width × height` or larger: its bucket)
    /// becomes the default framebuffer at the active size `width × height` (GL rows `0..height`); a
    /// draw or read binding of the default framebuffer moves to it.
    ///
    /// - **Cleared:** `preserveDrawingBuffer` is false, so each frame's drawing buffer starts as WebGL
    ///   §2.2 leaves it after a presentation: color `0, 0, 0, 0`, depth 1, stencil 0, the whole bucket.
    ///   The scene's clear values, write masks, scissor test, rasterizer discard, draw buffer and
    ///   binding are kept.
    /// - **Viewport and scissor box:** set to `(0, 0, width, height)` only at the first stage of the
    ///   context, as WebGL sets them at context creation; afterwards they are the scene's (the renderer
    ///   sets them when the size changes).
    ///
    /// GL errors of these calls never reach the scene.
    pub fn attach_stage(&mut self, fbo: u32, width: i32, height: i32) {
        self.stash_pending_error();
        let old = self.default_fbo();
        self.stage = Some((fbo, width, height));
        self.move_default_bindings(old, fbo);
        self.clear_stage(fbo);
        let first = !std::mem::replace(&mut self.stage_seen, true);
        // SAFETY: scalar arguments, current context.
        unsafe {
            if first {
                (self.fns().glViewport)(0, 0, width, height);
                (self.fns().glScissor)(0, 0, width, height);
            }
            (self.fns().glGetError)();
        }
    }

    /// The implicit clear of a new frame (WebGL §2.2) on `fbo`, the scene's state kept around it.
    fn clear_stage(&mut self, fbo: u32) {
        const COLOR_CLEAR_VALUE: u32 = 0x0C22;
        const DEPTH_CLEAR_VALUE: u32 = 0x0B73;
        const STENCIL_CLEAR_VALUE: u32 = 0x0B91;
        const COLOR_WRITEMASK: u32 = 0x0C23;
        const DEPTH_WRITEMASK: u32 = 0x0B72;
        const STENCIL_WRITEMASK: u32 = 0x0B98;
        const STENCIL_BACK_WRITEMASK: u32 = 0x8CA5;
        const SCISSOR_TEST: u32 = 0x0C11;
        const RASTERIZER_DISCARD: u32 = 0x8C89;
        const FRONT: u32 = 0x0404;
        const BACK_FACE: u32 = 0x0405;
        const ALL: u32 = 0x4000 | 0x0100 | 0x0400; // COLOR | DEPTH | STENCIL_BUFFER_BIT
        let f = self.fns();
        let (mut color, mut depth, mut stencil) = ([0f32; 4], 0f32, 0i32);
        let (mut cmask, mut dmask) = ([0u8; 4], 0u8);
        let (mut smask, mut sback, mut draw, mut buf0) = (0i32, 0i32, 0i32, 0i32);
        // SAFETY: state queries into buffers of their sizes, then scalar state calls on the current
        // context; every value read is written back.
        unsafe {
            (f.glGetFloatv)(COLOR_CLEAR_VALUE, color.as_mut_ptr());
            (f.glGetFloatv)(DEPTH_CLEAR_VALUE, &mut depth);
            (f.glGetIntegerv)(STENCIL_CLEAR_VALUE, &mut stencil);
            (f.glGetBooleanv)(COLOR_WRITEMASK, cmask.as_mut_ptr());
            (f.glGetBooleanv)(DEPTH_WRITEMASK, &mut dmask);
            (f.glGetIntegerv)(STENCIL_WRITEMASK, &mut smask);
            (f.glGetIntegerv)(STENCIL_BACK_WRITEMASK, &mut sback);
            (f.glGetIntegerv)(DRAW_FRAMEBUFFER_BINDING, &mut draw);
            let scissor = (f.glIsEnabled)(SCISSOR_TEST) != 0;
            let discard = (f.glIsEnabled)(RASTERIZER_DISCARD) != 0;
            (f.glBindFramebuffer)(DRAW_FRAMEBUFFER, fbo);
            (f.glGetIntegerv)(DRAW_BUFFER0, &mut buf0);
            let attachment0 = COLOR_ATTACHMENT0;
            (f.glDrawBuffers)(1, &attachment0);
            (f.glDisable)(SCISSOR_TEST);
            (f.glDisable)(RASTERIZER_DISCARD);
            (f.glColorMask)(1, 1, 1, 1);
            (f.glDepthMask)(1);
            (f.glStencilMaskSeparate)(FRONT, u32::MAX);
            (f.glStencilMaskSeparate)(BACK_FACE, u32::MAX);
            (f.glClearColor)(0.0, 0.0, 0.0, 0.0);
            (f.glClearDepthf)(1.0);
            (f.glClearStencil)(0);
            (f.glClear)(ALL);
            (f.glClearColor)(color[0], color[1], color[2], color[3]);
            (f.glClearDepthf)(depth);
            (f.glClearStencil)(stencil);
            (f.glColorMask)(cmask[0], cmask[1], cmask[2], cmask[3]);
            (f.glDepthMask)(dmask);
            (f.glStencilMaskSeparate)(FRONT, smask as u32);
            (f.glStencilMaskSeparate)(BACK_FACE, sback as u32);
            if discard {
                (f.glEnable)(RASTERIZER_DISCARD);
            }
            if scissor {
                (f.glEnable)(SCISSOR_TEST);
            }
            let buf0 = buf0 as u32;
            (f.glDrawBuffers)(1, &buf0);
            (f.glBindFramebuffer)(DRAW_FRAMEBUFFER, draw as u32);
        }
    }

    /// `end_stage`: the binding's own default framebuffer is the default one again; a binding of
    /// the stage's `stageFbo` moves back to it.
    pub fn detach_stage(&mut self) {
        let Some((fbo, ..)) = self.stage.take() else {
            return;
        };
        self.move_default_bindings(fbo, self.default_fb.fbo);
    }

    /// The `stageFbo` of the drawing stage, if one draws.
    pub fn stage_fbo(&self) -> Option<u32> {
        self.stage.map(|(fbo, ..)| fbo)
    }

    /// Rebinds the draw and read bindings of framebuffer `from` to `to`.
    fn move_default_bindings(&mut self, from: u32, to: u32) {
        let fns = self.fns();
        for (query, target) in [
            (DRAW_FRAMEBUFFER_BINDING, DRAW_FRAMEBUFFER),
            (READ_FRAMEBUFFER_BINDING, READ_FRAMEBUFFER),
        ] {
            let mut bound = 0;
            // SAFETY: state query into a valid `i32`, then a bind of an internal name, current context.
            unsafe {
                (fns.glGetIntegerv)(query, &mut bound);
                if bound as u32 == from {
                    (fns.glBindFramebuffer)(target, to);
                }
            }
        }
    }

    /// GL binds framebuffer 0 when a bound one is deleted; the scene's "null" is the default framebuffer.
    fn rebind_default_if_unbound(&mut self) {
        let fns = self.fns();
        let fbo = self.default_fbo();
        for (query, target) in [
            (DRAW_FRAMEBUFFER_BINDING, DRAW_FRAMEBUFFER),
            (READ_FRAMEBUFFER_BINDING, READ_FRAMEBUFFER),
        ] {
            let mut bound = 0;
            // SAFETY: state query into a valid `i32`, then a bind of the internal name, current context.
            unsafe {
                (fns.glGetIntegerv)(query, &mut bound);
                if bound == 0 {
                    (fns.glBindFramebuffer)(target, fbo);
                }
            }
        }
    }

    fn default_bound(&self, target: u32) -> bool {
        let query = if target == READ_FRAMEBUFFER {
            READ_FRAMEBUFFER_BINDING
        } else {
            DRAW_FRAMEBUFFER_BINDING
        };
        let mut bound = 0;
        // SAFETY: state query into a valid `i32`, current context.
        unsafe { (self.fns().glGetIntegerv)(query, &mut bound) };
        bound as u32 == self.default_fbo()
    }

    /// `bindFramebuffer`: null binds the default framebuffer. Whether it was applied ([`Self::applied`]).
    pub fn bind_framebuffer(&mut self, target: u32, framebuffer: FramebufferId) -> bool {
        let Some(name) = self.arg(framebuffer) else {
            return false;
        };
        let name = if name == 0 { self.default_fbo() } else { name };
        let fns = self.fns();
        // SAFETY: scalar target and a GL framebuffer name, current context.
        self.applied(|| unsafe { (fns.glBindFramebuffer)(target, name) })
    }

    /// The default framebuffer takes no attachments (WebGL 1.0 §5.14.6: `INVALID_OPERATION` with
    /// framebuffer 0 bound); GL would attach to the FBO behind it. Returns whether it refused.
    fn attaching_to_default(&mut self, target: u32) -> bool {
        let refused =
            matches!(target, 0x8D40 | 0x8CA9 | READ_FRAMEBUFFER) && self.default_bound(target);
        if refused {
            self.synthesize(INVALID_OPERATION);
        }
        refused
    }

    /// `COLOR_ATTACHMENTm` with `m` ≥ `MAX_COLOR_ATTACHMENTS` is no attachment of GLES 3.0 Table 4.6, so
    /// `INVALID_ENUM` (§4.4.2.3, §4.4.2.4, §6.1.13); ANGLE gives `INVALID_OPERATION`, the error later GLES
    /// versions chose. Returns whether it refused.
    fn color_attachment_past_max(&mut self, attachment: u32) -> bool {
        const MAX_COLOR_ATTACHMENTS: u32 = 0x8CDF;
        if !(COLOR_ATTACHMENT0..=COLOR_ATTACHMENT0 + 31).contains(&attachment) {
            return false;
        }
        let max = self
            .get_integers(MAX_COLOR_ATTACHMENTS, 1)
            .first()
            .copied()
            .unwrap_or(0);
        let refused = i64::from(attachment - COLOR_ATTACHMENT0) >= i64::from(max);
        if refused {
            self.synthesize(INVALID_ENUM);
        }
        refused
    }

    pub fn framebuffer_renderbuffer(
        &mut self,
        target: u32,
        attachment: u32,
        rbtarget: u32,
        renderbuffer: RenderbufferId,
    ) -> bool {
        let Some(rb) = self.arg(renderbuffer) else {
            return false;
        };
        if self.color_attachment_past_max(attachment) || self.attaching_to_default(target) {
            return false;
        }
        let fns = self.fns();
        // SAFETY: scalar arguments and a GL renderbuffer name, current context.
        self.applied(|| unsafe {
            (fns.glFramebufferRenderbuffer)(target, attachment, rbtarget, rb)
        })
    }

    pub fn framebuffer_texture_2d(
        &mut self,
        target: u32,
        attachment: u32,
        textarget: u32,
        texture: TextureId,
        level: i32,
    ) -> bool {
        let Some(t) = self.arg(texture) else {
            return false;
        };
        if self.color_attachment_past_max(attachment) || self.attaching_to_default(target) {
            return false;
        }
        let fns = self.fns();
        // SAFETY: scalar arguments and a GL texture name, current context.
        self.applied(|| unsafe {
            (fns.glFramebufferTexture2D)(target, attachment, textarget, t, level)
        })
    }

    pub fn framebuffer_texture_layer(
        &mut self,
        target: u32,
        attachment: u32,
        texture: TextureId,
        level: i32,
        layer: i32,
    ) -> bool {
        let Some(t) = self.arg(texture) else {
            return false;
        };
        if self.color_attachment_past_max(attachment) || self.attaching_to_default(target) {
            return false;
        }
        let fns = self.fns();
        // SAFETY: scalar arguments and a GL texture name, current context.
        self.applied(|| unsafe {
            (fns.glFramebufferTextureLayer)(target, attachment, t, level, layer)
        })
    }

    pub fn check_framebuffer_status(&mut self, target: u32) -> u32 {
        // SAFETY: scalar argument, current context.
        unsafe { (self.fns().glCheckFramebufferStatus)(target) }
    }

    /// An attachment of the default framebuffer as WebGL names it, as the FBO's attachment.
    fn default_attachment(attachment: u32) -> Option<u32> {
        match attachment {
            BACK | COLOR => Some(COLOR_ATTACHMENT0),
            DEPTH => Some(DEPTH_ATTACHMENT),
            STENCIL => Some(STENCIL_ATTACHMENT),
            _ => None,
        }
    }

    /// `drawBuffers`: on the default framebuffer `[BACK]` or `[NONE]` (WebGL2 §5.38).
    pub fn draw_buffers(&mut self, buffers: &[u32]) {
        let mapped: Vec<u32>;
        let buffers = if self.default_bound(DRAW_FRAMEBUFFER) {
            match buffers {
                [BACK] => {
                    mapped = vec![COLOR_ATTACHMENT0];
                    &mapped
                }
                [NONE] => buffers,
                _ => return self.synthesize(INVALID_OPERATION),
            }
        } else {
            buffers
        };
        // SAFETY: `buffers.len()` enums, current context.
        unsafe { (self.fns().glDrawBuffers)(buffers.len() as i32, buffers.as_ptr()) };
    }

    /// `readBuffer`: on the default framebuffer `BACK` or `NONE`.
    pub fn read_buffer(&mut self, src: u32) {
        let src = if self.default_bound(READ_FRAMEBUFFER) {
            match src {
                BACK => COLOR_ATTACHMENT0,
                NONE => NONE,
                _ => return self.synthesize(INVALID_OPERATION),
            }
        } else {
            src
        };
        // SAFETY: scalar argument, current context.
        unsafe { (self.fns().glReadBuffer)(src) };
    }

    fn framebuffer_attachments(&mut self, target: u32, attachments: &[u32]) -> Option<Vec<u32>> {
        if !self.default_bound(target) {
            return Some(attachments.to_vec());
        }
        attachments
            .iter()
            .map(|&a| Self::default_attachment(a))
            .collect::<Option<Vec<_>>>()
            .or_else(|| {
                self.synthesize(INVALID_ENUM);
                None
            })
    }

    pub fn invalidate_framebuffer(&mut self, target: u32, attachments: &[u32]) {
        let Some(a) = self.framebuffer_attachments(target, attachments) else {
            return;
        };
        // SAFETY: `a.len()` enums, current context.
        unsafe { (self.fns().glInvalidateFramebuffer)(target, a.len() as i32, a.as_ptr()) };
    }

    #[allow(clippy::too_many_arguments)]
    pub fn invalidate_sub_framebuffer(
        &mut self,
        target: u32,
        attachments: &[u32],
        x: i32,
        y: i32,
        w: i32,
        h: i32,
    ) {
        let Some(a) = self.framebuffer_attachments(target, attachments) else {
            return;
        };
        // SAFETY: `a.len()` enums, current context.
        unsafe {
            (self.fns().glInvalidateSubFramebuffer)(target, a.len() as i32, a.as_ptr(), x, y, w, h)
        };
    }

    /// `getFramebufferAttachmentParameter` as an integer; `object` = the attachment's handle id when
    /// `pname` is `FRAMEBUFFER_ATTACHMENT_OBJECT_NAME` (the JS layer picks the kind from the type).
    pub fn get_framebuffer_attachment_parameter(
        &mut self,
        target: u32,
        attachment: u32,
        pname: u32,
    ) -> Option<i32> {
        let attachment = if self.default_bound(target) {
            match Self::default_attachment(attachment) {
                Some(a) => {
                    if pname == FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE {
                        return Some(FRAMEBUFFER_DEFAULT as i32);
                    }
                    if pname == FRAMEBUFFER_ATTACHMENT_OBJECT_NAME {
                        self.synthesize(INVALID_ENUM);
                        return None;
                    }
                    a
                }
                None => {
                    self.synthesize(INVALID_ENUM);
                    return None;
                }
            }
        } else {
            if self.color_attachment_past_max(attachment) {
                return None;
            }
            match self.framebuffer_object_attachment(target, attachment, pname) {
                Ok(a) => a,
                Err(e) => {
                    self.synthesize(e);
                    return None;
                }
            }
        };
        self.gl_framebuffer_attachment_parameter(target, attachment, pname)
    }

    fn gl_framebuffer_attachment_parameter(
        &mut self,
        target: u32,
        attachment: u32,
        pname: u32,
    ) -> Option<i32> {
        let mut v = [0i32; 1];
        let mut len = 0;
        // SAFETY: one `i32` with its count, current context.
        unsafe {
            (self.fns().glGetFramebufferAttachmentParameterivRobustANGLE)(
                target,
                attachment,
                pname,
                1,
                &mut len,
                v.as_mut_ptr(),
            )
        };
        (len == 1).then_some(v[0])
    }

    /// The query rules for a framebuffer object where ANGLE answers otherwise: the attachment to query
    /// (`Ok`), or the error (`Err`).
    /// - A `pname` outside the WebGL 2.0 table of `getFramebufferAttachmentParameter` is `INVALID_ENUM`,
    ///   whatever is attached.
    /// - `DEPTH_STENCIL_ATTACHMENT` with the same object at depth and stencil (or none at both) gives that
    ///   object, though at different layers or levels (GLES 3.0.6 §6.1.13 "the same object", as the CTS
    ///   checks; Oxtrope's choice where WebGL 2.0 says "different images"; ANGLE asks for the same
    ///   image): the depth attachment is queried; different objects stay GL's `INVALID_OPERATION`.
    /// - An attachment of type `NONE` answers `OBJECT_TYPE` and `OBJECT_NAME` only; any other `pname` of
    ///   the table is `INVALID_OPERATION` (GLES 3.0 §6.1.13).
    fn framebuffer_object_attachment(
        &mut self,
        target: u32,
        attachment: u32,
        pname: u32,
    ) -> Result<u32, u32> {
        const COMPONENT_TYPE: u32 = 0x8211;
        // COLOR_ENCODING, COMPONENT_TYPE, RED/GREEN/BLUE/ALPHA/DEPTH/STENCIL_SIZE (0x8210..=0x8217),
        // OBJECT_TYPE, OBJECT_NAME, TEXTURE_LEVEL, TEXTURE_CUBE_MAP_FACE, TEXTURE_LAYER (0x8CD0..=0x8CD4).
        if !(0x8210..=0x8217).contains(&pname) && !(0x8CD0..=0x8CD4).contains(&pname) {
            return Err(INVALID_ENUM);
        }
        let mut attachment = attachment;
        self.stash_pending_error();
        let type_of = |gl: &mut Self, a: u32| -> Result<i32, u32> {
            let t = gl.gl_framebuffer_attachment_parameter(
                target,
                a,
                FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE,
            );
            // SAFETY: no arguments, current context.
            match unsafe { (gl.fns().glGetError)() } {
                NO_ERROR => Ok(t.unwrap_or(NONE as i32)),
                e => Err(e),
            }
        };
        if attachment == DEPTH_STENCIL_ATTACHMENT && pname != COMPONENT_TYPE {
            let depth = type_of(self, DEPTH_ATTACHMENT)?;
            let stencil = type_of(self, STENCIL_ATTACHMENT)?;
            let name_of = |gl: &mut Self, a: u32| {
                gl.gl_framebuffer_attachment_parameter(
                    target,
                    a,
                    FRAMEBUFFER_ATTACHMENT_OBJECT_NAME,
                )
            };
            if depth == stencil
                && (depth == NONE as i32
                    || name_of(self, DEPTH_ATTACHMENT) == name_of(self, STENCIL_ATTACHMENT))
            {
                attachment = DEPTH_ATTACHMENT;
            }
        }
        if attachment == DEPTH_STENCIL_ATTACHMENT
            || matches!(
                pname,
                FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE | FRAMEBUFFER_ATTACHMENT_OBJECT_NAME
            )
        {
            return Ok(attachment);
        }
        if type_of(self, attachment)? == NONE as i32 {
            return Err(INVALID_OPERATION);
        }
        Ok(attachment)
    }

    // --- state queries --------------------------------------------------------------------------

    /// `glGetIntegerv` with at most `n` values (robust: never more than the buffer).
    pub fn get_integers(&mut self, pname: u32, n: usize) -> Vec<i32> {
        let mut v = vec![0i32; n.max(1)];
        let mut len = 0;
        // SAFETY: a buffer of `v.len()` values with its count, current context.
        unsafe {
            (self.fns().glGetIntegervRobustANGLE)(pname, v.len() as i32, &mut len, v.as_mut_ptr())
        };
        v.truncate(len.max(0) as usize);
        self.map_default_read(pname, &mut v);
        v
    }

    /// The default framebuffer's draw and read buffers read as `BACK` (WebGL2).
    fn map_default_read(&self, pname: u32, v: &mut [i32]) {
        let fb_target = match pname {
            READ_BUFFER => READ_FRAMEBUFFER,
            DRAW_BUFFER0 => DRAW_FRAMEBUFFER,
            _ => return,
        };
        if let Some(x) = v.first_mut()
            && *x == COLOR_ATTACHMENT0 as i32
            && self.default_bound(fb_target)
        {
            *x = BACK as i32;
        }
    }

    pub fn get_floats(&mut self, pname: u32, n: usize) -> Vec<f32> {
        let mut v = vec![0f32; n.max(1)];
        let mut len = 0;
        // SAFETY: a buffer of `v.len()` values with its count, current context.
        unsafe {
            (self.fns().glGetFloatvRobustANGLE)(pname, v.len() as i32, &mut len, v.as_mut_ptr())
        };
        v.truncate(len.max(0) as usize);
        v
    }

    pub fn get_booleans(&mut self, pname: u32, n: usize) -> Vec<bool> {
        let mut v = vec![0u8; n.max(1)];
        let mut len = 0;
        // SAFETY: a buffer of `v.len()` values with its count, current context.
        unsafe {
            (self.fns().glGetBooleanvRobustANGLE)(pname, v.len() as i32, &mut len, v.as_mut_ptr())
        };
        v.truncate(len.max(0) as usize);
        v.into_iter().map(|b| b != 0).collect()
    }

    pub fn get_integer64(&mut self, pname: u32) -> Option<i64> {
        let mut v = 0i64;
        let mut len = 0;
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetInteger64vRobustANGLE)(pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_indexed_integer64(&mut self, pname: u32, index: u32) -> Option<i64> {
        let mut v = 0i64;
        let mut len = 0;
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetInteger64i_vRobustANGLE)(pname, index, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_indexed_integer(&mut self, pname: u32, index: u32) -> Option<i32> {
        let mut v = 0i32;
        let mut len = 0;
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetIntegeri_vRobustANGLE)(pname, index, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    /// A binding query whose value is a GL name, as the handle id of `kind` (0 = null).
    pub fn get_bound(&mut self, kind: Kind, pname: u32) -> Option<u32> {
        let v = self.get_integers(pname, 1);
        let name = *v.first()? as u32 as usize;
        if kind == Kind::Framebuffer && name == self.default_fbo() as usize {
            return Some(0);
        }
        Some(self.id_of(kind, name))
    }

    pub fn get_indexed_bound(&mut self, kind: Kind, pname: u32, index: u32) -> Option<u32> {
        let name = self.get_indexed_integer(pname, index)? as u32 as usize;
        Some(self.id_of(kind, name))
    }

    /// `glGetString` (`VERSION`, `RENDERER`, …), for the JS layer's WebGL strings.
    pub fn get_string(&mut self, name: u32) -> Option<String> {
        // SAFETY: scalar argument; the string is owned by ANGLE, copied at once.
        let p = unsafe { (self.fns().glGetString)(name) };
        if p.is_null() {
            return None;
        }
        // SAFETY: a NUL-terminated string from ANGLE.
        Some(unsafe { cstr(p.cast::<c_char>()) }.to_owned())
    }

    pub fn is_enabled(&mut self, cap: u32) -> bool {
        // SAFETY: scalar argument, current context.
        unsafe { (self.fns().glIsEnabled)(cap) != 0 }
    }

    // --- buffers --------------------------------------------------------------------------------

    /// `bufferData(target, size, usage)`: zero-filled storage.
    pub fn buffer_data_size(&mut self, target: u32, size: isize, usage: u32) {
        // SAFETY: a null data pointer allocates `size` bytes; current context.
        unsafe { (self.fns().glBufferData)(target, size, std::ptr::null(), usage) };
    }

    /// `bufferData(target, data, usage)` with the bytes the JS layer cut from the view.
    pub fn buffer_data(&mut self, target: u32, data: &[u8], usage: u32) {
        // SAFETY: `data` holds `data.len()` bytes for the call, current context.
        unsafe {
            (self.fns().glBufferData)(target, data.len() as isize, data.as_ptr().cast(), usage)
        };
    }

    pub fn buffer_sub_data(&mut self, target: u32, offset: isize, data: &[u8]) {
        // SAFETY: `data` holds `data.len()` bytes for the call, current context.
        unsafe {
            (self.fns().glBufferSubData)(target, offset, data.len() as isize, data.as_ptr().cast())
        };
    }

    /// `getBufferSubData`: maps the range for reading and copies it into `dst`.
    pub fn get_buffer_sub_data(&mut self, target: u32, offset: isize, dst: &mut [u8]) {
        if dst.is_empty() {
            return;
        }
        let fns = self.fns();
        // SAFETY: GL maps `dst.len()` bytes or returns null (with its error); the copy reads only the
        // mapped range; the buffer is unmapped before return. Current context.
        unsafe {
            let p = (fns.glMapBufferRange)(target, offset, dst.len() as isize, MAP_READ_BIT);
            if p.is_null() {
                return;
            }
            std::ptr::copy_nonoverlapping(p.cast::<u8>(), dst.as_mut_ptr(), dst.len());
            (fns.glUnmapBuffer)(target);
        }
    }

    pub fn get_buffer_parameter(&mut self, target: u32, pname: u32) -> Option<i64> {
        let mut v = 0i64;
        let mut len = 0;
        // SAFETY: one value with its count, current context.
        unsafe {
            (self.fns().glGetBufferParameteri64vRobustANGLE)(target, pname, 1, &mut len, &mut v)
        };
        (len == 1).then_some(v)
    }

    // --- drawing --------------------------------------------------------------------------------

    pub fn draw_elements(&mut self, mode: u32, count: i32, type_: u32, offset: isize) {
        if self.negative(offset) {
            return;
        }
        // SAFETY: with client arrays off, the "pointer" is an offset into the element buffer, which
        // ANGLE's WebGL validation checks; current context.
        unsafe { (self.fns().glDrawElements)(mode, count, type_, offset as *const c_void) };
    }

    pub fn draw_elements_instanced(
        &mut self,
        mode: u32,
        count: i32,
        type_: u32,
        offset: isize,
        instances: i32,
    ) {
        if self.negative(offset) {
            return;
        }
        // SAFETY: as `draw_elements`.
        unsafe {
            (self.fns().glDrawElementsInstanced)(
                mode,
                count,
                type_,
                offset as *const c_void,
                instances,
            )
        };
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_range_elements(
        &mut self,
        mode: u32,
        start: u32,
        end: u32,
        count: i32,
        type_: u32,
        offset: isize,
    ) {
        if self.negative(offset) {
            return;
        }
        // SAFETY: as `draw_elements`.
        unsafe {
            (self.fns().glDrawRangeElements)(
                mode,
                start,
                end,
                count,
                type_,
                offset as *const c_void,
            )
        };
    }

    pub fn multi_draw_arrays(
        &mut self,
        mode: u32,
        firsts: &[i32],
        counts: &[i32],
        instances: Option<&[i32]>,
    ) {
        let n = firsts.len().min(counts.len());
        if instances.is_some_and(|i| i.len() < n) {
            return self.synthesize(INVALID_VALUE);
        }
        // SAFETY: every array holds at least `n` values, current context.
        unsafe {
            match instances {
                Some(i) => (self.fns().glMultiDrawArraysInstancedANGLE)(
                    mode,
                    firsts.as_ptr(),
                    counts.as_ptr(),
                    i.as_ptr(),
                    n as i32,
                ),
                None => (self.fns().glMultiDrawArraysANGLE)(
                    mode,
                    firsts.as_ptr(),
                    counts.as_ptr(),
                    n as i32,
                ),
            }
        }
    }

    pub fn multi_draw_elements(
        &mut self,
        mode: u32,
        counts: &[i32],
        type_: u32,
        offsets: &[i32],
        instances: Option<&[i32]>,
    ) {
        let n = counts.len().min(offsets.len());
        if instances.is_some_and(|i| i.len() < n) {
            return self.synthesize(INVALID_VALUE);
        }
        let ptrs: Vec<*const c_void> = offsets[..n]
            .iter()
            .map(|&o| o as isize as *const c_void)
            .collect();
        // SAFETY: every array holds at least `n` values; the "pointers" are element-buffer offsets
        // (client arrays off) that ANGLE validates. Current context.
        unsafe {
            match instances {
                Some(i) => (self.fns().glMultiDrawElementsInstancedANGLE)(
                    mode,
                    counts.as_ptr(),
                    type_,
                    ptrs.as_ptr(),
                    i.as_ptr(),
                    n as i32,
                ),
                None => (self.fns().glMultiDrawElementsANGLE)(
                    mode,
                    counts.as_ptr(),
                    type_,
                    ptrs.as_ptr(),
                    n as i32,
                ),
            }
        }
    }

    /// `clearBuffer{fv,iv,uiv}` with at least the values the buffer needs (4, or 1 for depth/stencil).
    pub fn clear_bufferfv(&mut self, buffer: u32, drawbuffer: i32, values: &[f32]) {
        if values.len() < if buffer == COLOR { 4 } else { 1 } {
            return self.synthesize(INVALID_VALUE);
        }
        // SAFETY: enough values for `buffer`, current context.
        unsafe { (self.fns().glClearBufferfv)(buffer, drawbuffer, values.as_ptr()) };
    }

    pub fn clear_bufferiv(&mut self, buffer: u32, drawbuffer: i32, values: &[i32]) {
        if values.len() < if buffer == COLOR { 4 } else { 1 } {
            return self.synthesize(INVALID_VALUE);
        }
        // SAFETY: enough values for `buffer`, current context.
        unsafe { (self.fns().glClearBufferiv)(buffer, drawbuffer, values.as_ptr()) };
    }

    pub fn clear_bufferuiv(&mut self, buffer: u32, drawbuffer: i32, values: &[u32]) {
        if values.len() < 4 {
            return self.synthesize(INVALID_VALUE);
        }
        // SAFETY: four values, current context.
        unsafe { (self.fns().glClearBufferuiv)(buffer, drawbuffer, values.as_ptr()) };
    }

    // --- reading --------------------------------------------------------------------------------

    /// The active size while the scene reads from the default framebuffer of a stage: the bucket's
    /// padding past it is outside the framebuffer, so reads are clipped to it (WebGL 1.0 §5.13.12
    /// `readPixels` and §5.14.8 `copyTex*`: pixels outside are untouched, or 0 for `copyTexImage2D`;
    /// WebGL 2.0 §5.38 `blitFramebuffer`: untouched). `None` = GL's own bounds hold.
    fn read_clip(&self, w: i32, h: i32) -> Option<(i32, i32)> {
        let (_, cw, ch) = self.stage?;
        (w >= 0 && h >= 0 && self.default_bound(READ_FRAMEBUFFER)).then_some((cw, ch))
    }

    /// `(x0, y0, w, h)` of `(x, y, w, h)` inside `cw × ch`, or `None` if it is all inside already.
    /// An empty part has `w` or `h` 0.
    fn clipped(
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        (cw, ch): (i32, i32),
    ) -> Option<(i32, i32, i32, i32)> {
        let axis = |p: i32, n: i32, lim: i32| {
            let (p, n, lim) = (i64::from(p), i64::from(n), i64::from(lim));
            let lo = p.clamp(0, lim);
            let hi = (p + n).clamp(0, lim);
            (lo as i32, (hi - lo).max(0) as i32)
        };
        let (x0, w0) = axis(x, w, cw);
        let (y0, h0) = axis(y, h, ch);
        ((x0, y0, w0, h0) != (x, y, w, h)).then_some((x0, y0, w0, h0))
    }

    /// The bytes a `w × h` `readPixels` of `format`/`type_` writes under GL's pack state, `None` for an
    /// enum GL will refuse.
    fn pack_size(&mut self, w: i32, h: i32, format: u32, type_: u32) -> Option<i64> {
        let mut v = |pname| self.get_integers(pname, 1).first().copied().unwrap_or(0);
        let store = crate::unpack::Unpack {
            alignment: v(0x0D05),   // PACK_ALIGNMENT
            row_length: v(0x0D02),  // PACK_ROW_LENGTH
            skip_pixels: v(0x0D04), // PACK_SKIP_PIXELS
            skip_rows: v(0x0D03),   // PACK_SKIP_ROWS
        };
        crate::unpack::transfer_size(store, w, h, format, type_)
    }

    /// Runs `read` with the pack skips moved by `(dx, dy)` within rows of `w` pixels, so a clipped
    /// read lands where the whole one would have put it; the pack state is restored after.
    fn with_pack_offset(&mut self, dx: i32, dy: i32, w: i32, read: impl FnOnce(&mut Self)) {
        const PACK_ROW_LENGTH: u32 = 0x0D02;
        const PACK_SKIP_ROWS: u32 = 0x0D03;
        const PACK_SKIP_PIXELS: u32 = 0x0D04;
        let f = self.fns();
        let (mut row, mut rows, mut pixels) = (0, 0, 0);
        // SAFETY: state queries into `i32`s and scalar pack states, current context.
        unsafe {
            (f.glGetIntegerv)(PACK_ROW_LENGTH, &mut row);
            (f.glGetIntegerv)(PACK_SKIP_ROWS, &mut rows);
            (f.glGetIntegerv)(PACK_SKIP_PIXELS, &mut pixels);
            (f.glPixelStorei)(PACK_ROW_LENGTH, if row == 0 { w } else { row });
            (f.glPixelStorei)(PACK_SKIP_ROWS, rows + dy);
            (f.glPixelStorei)(PACK_SKIP_PIXELS, pixels + dx);
        }
        read(self);
        // SAFETY: as above.
        unsafe {
            (f.glPixelStorei)(PACK_ROW_LENGTH, row);
            (f.glPixelStorei)(PACK_SKIP_ROWS, rows);
            (f.glPixelStorei)(PACK_SKIP_PIXELS, pixels);
        }
    }

    /// A `readPixels` of `(x, y, w, h)` through `read(gl, x, y, w, h)`, clipped to the stage's active
    /// size ([`Self::read_clip`]). `(format, type_, room)`: the bytes the destination has from where
    /// the read starts (`None` = left to GL). A clipped read is checked against the whole request, as GL
    /// checks an unclipped one (WebGL 2.0 §3.7.10: too small a destination is `INVALID_OPERATION`), since
    /// GL sees only the part inside.
    fn clipped_read(
        &mut self,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        (format, type_, room): (u32, u32, Option<i64>),
        read: impl FnOnce(&mut Self, i32, i32, i32, i32),
    ) {
        let clip = self
            .read_clip(w, h)
            .and_then(|c| Self::clipped(x, y, w, h, c));
        if clip.is_some()
            && let Some(room) = room
            && let Some(need) = self.pack_size(w, h, format, type_)
            && need > room
        {
            return self.synthesize(INVALID_OPERATION);
        }
        match clip {
            None => read(self, x, y, w, h),
            Some((x0, y0, 0, _) | (x0, y0, _, 0)) => read(self, x0, y0, 0, 0),
            Some((x0, y0, w0, h0)) => {
                self.with_pack_offset(x0 - x, y0 - y, w, |gl| read(gl, x0, y0, w0, h0))
            }
        }
    }

    /// `copyTexImage2D`; from a stage's default framebuffer the texels past its active size are 0
    /// (WebGL 1.0 §5.14.8): the image is defined from a rectangle wholly outside the framebuffer (all
    /// 0), then the part inside is copied into it.
    #[allow(clippy::too_many_arguments)]
    pub fn copy_tex_image_2d(
        &mut self,
        target: u32,
        level: i32,
        internalformat: u32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        border: i32,
    ) {
        let Some((x0, y0, w0, h0)) = self
            .read_clip(w, h)
            .and_then(|c| Self::clipped(x, y, w, h, c))
        else {
            return self.gl_copy_tex_image_2d(target, level, internalformat, x, y, w, h, border);
        };
        self.stash_pending_error();
        self.gl_copy_tex_image_2d(target, level, internalformat, -w, -h, w, h, border);
        // SAFETY: no arguments, current context.
        let err = unsafe { (self.fns().glGetError)() };
        if err != NO_ERROR {
            return self.synthesize(err);
        }
        if w0 > 0 && h0 > 0 {
            self.gl_copy_tex_sub_image_2d(target, level, x0 - x, y0 - y, x0, y0, w0, h0);
        }
    }

    /// `copyTexSubImage2D`, clipped to a stage's active size (texels past it untouched).
    #[allow(clippy::too_many_arguments)]
    pub fn copy_tex_sub_image_2d(
        &mut self,
        target: u32,
        level: i32,
        xoff: i32,
        yoff: i32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
    ) {
        match self
            .read_clip(w, h)
            .and_then(|c| Self::clipped(x, y, w, h, c))
        {
            None => self.gl_copy_tex_sub_image_2d(target, level, xoff, yoff, x, y, w, h),
            Some((x0, y0, w0, h0)) => self.gl_copy_tex_sub_image_2d(
                target,
                level,
                xoff + x0 - x,
                yoff + y0 - y,
                x0,
                y0,
                w0,
                h0,
            ),
        }
    }

    /// `copyTexSubImage3D`, clipped to a stage's active size (texels past it untouched).
    #[allow(clippy::too_many_arguments)]
    pub fn copy_tex_sub_image_3d(
        &mut self,
        target: u32,
        level: i32,
        xoff: i32,
        yoff: i32,
        zoff: i32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
    ) {
        match self
            .read_clip(w, h)
            .and_then(|c| Self::clipped(x, y, w, h, c))
        {
            None => self.gl_copy_tex_sub_image_3d(target, level, xoff, yoff, zoff, x, y, w, h),
            Some((x0, y0, w0, h0)) => self.gl_copy_tex_sub_image_3d(
                target,
                level,
                xoff + x0 - x,
                yoff + y0 - y,
                zoff,
                x0,
                y0,
                w0,
                h0,
            ),
        }
    }

    /// `blitFramebuffer`; from a stage's default framebuffer the source rectangle is clipped to its
    /// active size and the destination by the same mapping, so destination pixels whose source is
    /// past it stay untouched (WebGL 2.0 §5.38).
    #[allow(clippy::too_many_arguments)]
    pub fn blit_framebuffer(
        &mut self,
        sx0: i32,
        sy0: i32,
        sx1: i32,
        sy1: i32,
        dx0: i32,
        dy0: i32,
        dx1: i32,
        dy1: i32,
        mask: u32,
        filter: u32,
    ) {
        let Some((cw, ch)) = self.read_clip(0, 0) else {
            return self.gl_blit_framebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter);
        };
        // One axis: the source ends clamped to [0, lim], the destination ends mapped linearly.
        let axis = |s0: i32, s1: i32, d0: i32, d1: i32, lim: i32| {
            let (s0f, s1f, d0f, d1f) = (f64::from(s0), f64::from(s1), f64::from(d0), f64::from(d1));
            let map = |s: f64| (d0f + (s - s0f) * (d1f - d0f) / (s1f - s0f)).round() as i32;
            let (c0, c1) = (s0.clamp(0, lim), s1.clamp(0, lim));
            if (c0, c1) == (s0, s1) || s0 == s1 {
                (s0, s1, d0, d1)
            } else {
                (c0, c1, map(f64::from(c0)), map(f64::from(c1)))
            }
        };
        let (sx0, sx1, dx0, dx1) = axis(sx0, sx1, dx0, dx1, cw);
        let (sy0, sy1, dy0, dy1) = axis(sy0, sy1, dy0, dy1, ch);
        self.gl_blit_framebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter);
    }

    /// `readPixels` into `dst` (robust: ANGLE writes at most `dst.len()` bytes, else `INVALID_OPERATION`).
    #[allow(clippy::too_many_arguments)]
    pub fn read_pixels(
        &mut self,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        format: u32,
        type_: u32,
        dst: &mut [u8],
    ) {
        // WebGL 2.0 §3.7.10: the client-memory form with a pack buffer bound is `INVALID_OPERATION` (GL would
        // read `dst`'s address as an offset into the buffer).
        if self.buffer_bound(PIXEL_PACK_BUFFER_BINDING) {
            return self.synthesize(INVALID_OPERATION);
        }
        let size = i32::try_from(dst.len()).unwrap_or(i32::MAX);
        let room = Some(dst.len() as i64);
        self.clipped_read(x, y, w, h, (format, type_, room), |gl, x, y, w, h| {
            let (mut len, mut cols, mut rows) = (0, 0, 0);
            // SAFETY: `dst` holds `size` bytes; ANGLE writes no more. Current context.
            unsafe {
                (gl.fns().glReadPixelsRobustANGLE)(
                    x,
                    y,
                    w,
                    h,
                    format,
                    type_,
                    size,
                    &mut len,
                    &mut cols,
                    &mut rows,
                    dst.as_mut_ptr().cast(),
                )
            };
        });
    }

    /// `readPixels` into the bound `PIXEL_PACK_BUFFER` at `offset`.
    #[allow(clippy::too_many_arguments)]
    pub fn read_pixels_to_buffer(
        &mut self,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        format: u32,
        type_: u32,
        offset: isize,
    ) {
        // WebGL 2.0 §3.7.10: the offset form without a pack buffer is `INVALID_OPERATION`; GL would write to
        // the address `offset`.
        if !self.buffer_bound(PIXEL_PACK_BUFFER_BINDING) {
            return self.synthesize(INVALID_OPERATION);
        }
        const BUFFER_SIZE: u32 = 0x8764;
        let mut buffer_size = 0i64;
        // SAFETY: one `i64` out value, current context (a pack buffer is bound).
        unsafe {
            (self.fns().glGetBufferParameteri64v)(PIXEL_PACK_BUFFER, BUFFER_SIZE, &mut buffer_size)
        };
        let room = (offset >= 0).then(|| buffer_size - offset as i64);
        // SAFETY: a pack buffer is bound (checked above), so the pointer is an offset into it, validated by
        // ANGLE against the buffer's size. Current context.
        self.clipped_read(x, y, w, h, (format, type_, room), |gl, x, y, w, h| unsafe {
            (gl.fns().glReadPixels)(x, y, w, h, format, type_, offset as *mut c_void)
        });
    }

    /// WebGL 1.0 §5.14.8: a call on a texture target in `valid` with no `WebGLTexture` bound to it is
    /// `INVALID_OPERATION` (GL has a default texture 0 and takes the call; ANGLE's WebGL mode does not
    /// refuse it). A target outside `valid` is left to GL (`INVALID_ENUM`). Returns whether it refused.
    pub(super) fn no_texture(&mut self, target: u32, valid: &[u32]) -> bool {
        if !valid.contains(&target) {
            return false;
        }
        let binding = match target {
            0x0DE1 => 0x8069,          // TEXTURE_2D → TEXTURE_BINDING_2D
            0x8513..=0x851A => 0x8514, // the cube map and its faces → TEXTURE_BINDING_CUBE_MAP
            0x806F => 0x806A,          // TEXTURE_3D → TEXTURE_BINDING_3D
            _ => 0x8C1D,               // TEXTURE_2D_ARRAY → TEXTURE_BINDING_2D_ARRAY
        };
        let none = !self.buffer_bound(binding);
        if none {
            self.synthesize(INVALID_OPERATION);
        }
        none
    }

    /// Whether an object is bound at the binding point `pname` (a `*_BINDING`).
    pub(super) fn buffer_bound(&mut self, pname: u32) -> bool {
        self.get_integers(pname, 1).first().is_some_and(|&b| b != 0)
    }

    /// The client-memory upload forms with an unpack buffer bound are `INVALID_OPERATION` (WebGL 2.0
    /// §3.7.6; GL would read the data's address as an offset into the buffer). Returns whether it refused.
    fn unpack_buffer_bound(&mut self) -> bool {
        let bound = self.buffer_bound(PIXEL_UNPACK_BUFFER_BINDING);
        if bound {
            self.synthesize(INVALID_OPERATION);
        }
        bound
    }

    // --- textures, samplers, renderbuffers -------------------------------------------------------

    #[allow(clippy::too_many_arguments)]
    pub fn compressed_tex_image_2d(
        &mut self,
        target: u32,
        level: i32,
        format: u32,
        w: i32,
        h: i32,
        border: i32,
        data: &[u8],
    ) {
        if self.no_texture(target, tex_targets::IMAGE_2D) {
            return;
        }
        if self.unpack_buffer_bound() {
            return;
        }
        // SAFETY: `data` holds the `data.len()` bytes passed as the image size, current context.
        unsafe {
            (self.fns().glCompressedTexImage2D)(
                target,
                level,
                format,
                w,
                h,
                border,
                data.len() as i32,
                data.as_ptr().cast(),
            )
        };
    }

    #[allow(clippy::too_many_arguments)]
    pub fn compressed_tex_sub_image_2d(
        &mut self,
        target: u32,
        level: i32,
        x: i32,
        y: i32,
        w: i32,
        h: i32,
        format: u32,
        data: &[u8],
    ) {
        if self.no_texture(target, tex_targets::IMAGE_2D) {
            return;
        }
        if self.unpack_buffer_bound() {
            return;
        }
        // SAFETY: as `compressed_tex_image_2d`.
        unsafe {
            (self.fns().glCompressedTexSubImage2D)(
                target,
                level,
                x,
                y,
                w,
                h,
                format,
                data.len() as i32,
                data.as_ptr().cast(),
            )
        };
    }

    #[allow(clippy::too_many_arguments)]
    pub fn compressed_tex_image_3d(
        &mut self,
        target: u32,
        level: i32,
        format: u32,
        w: i32,
        h: i32,
        d: i32,
        border: i32,
        data: &[u8],
    ) {
        if self.no_texture(target, tex_targets::IMAGE_3D) {
            return;
        }
        if self.unpack_buffer_bound() {
            return;
        }
        // SAFETY: as `compressed_tex_image_2d`.
        unsafe {
            (self.fns().glCompressedTexImage3D)(
                target,
                level,
                format,
                w,
                h,
                d,
                border,
                data.len() as i32,
                data.as_ptr().cast(),
            )
        };
    }

    #[allow(clippy::too_many_arguments)]
    pub fn compressed_tex_sub_image_3d(
        &mut self,
        target: u32,
        level: i32,
        x: i32,
        y: i32,
        z: i32,
        w: i32,
        h: i32,
        d: i32,
        format: u32,
        data: &[u8],
    ) {
        if self.no_texture(target, tex_targets::IMAGE_3D) {
            return;
        }
        if self.unpack_buffer_bound() {
            return;
        }
        // SAFETY: as `compressed_tex_image_2d`.
        unsafe {
            (self.fns().glCompressedTexSubImage3D)(
                target,
                level,
                x,
                y,
                z,
                w,
                h,
                d,
                format,
                data.len() as i32,
                data.as_ptr().cast(),
            )
        };
    }

    pub fn get_tex_parameter_i(&mut self, target: u32, pname: u32) -> Option<i32> {
        if self.no_texture(target, tex_targets::OBJECT) {
            return None;
        }
        let (mut v, mut len) = (0i32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetTexParameterivRobustANGLE)(target, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_tex_parameter_f(&mut self, target: u32, pname: u32) -> Option<f32> {
        if self.no_texture(target, tex_targets::OBJECT) {
            return None;
        }
        let (mut v, mut len) = (0f32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetTexParameterfvRobustANGLE)(target, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_sampler_parameter_i(&mut self, sampler: SamplerId, pname: u32) -> Option<i32> {
        let s = self.arg(sampler)?;
        let (mut v, mut len) = (0i32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetSamplerParameterivRobustANGLE)(s, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_sampler_parameter_f(&mut self, sampler: SamplerId, pname: u32) -> Option<f32> {
        let s = self.arg(sampler)?;
        let (mut v, mut len) = (0f32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetSamplerParameterfvRobustANGLE)(s, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_renderbuffer_parameter(&mut self, target: u32, pname: u32) -> Option<i32> {
        let (mut v, mut len) = (0i32, 0);
        // SAFETY: one value with its count, current context.
        unsafe {
            (self.fns().glGetRenderbufferParameterivRobustANGLE)(target, pname, 1, &mut len, &mut v)
        };
        (len == 1).then_some(v)
    }

    /// `getInternalformatParameter` (`SAMPLES`): the sample counts, at most 32.
    pub fn get_internalformat_parameter(
        &mut self,
        target: u32,
        format: u32,
        pname: u32,
    ) -> Option<Vec<i32>> {
        let mut v = vec![0i32; 32];
        let mut len = 0;
        // SAFETY: a buffer of 32 values with its count, current context.
        unsafe {
            (self.fns().glGetInternalformativRobustANGLE)(
                target,
                format,
                pname,
                v.len() as i32,
                &mut len,
                v.as_mut_ptr(),
            )
        };
        if len < 0 {
            return None;
        }
        // `SAMPLES` with no count: GL writes nothing, WebGL returns an empty list.
        v.truncate(len as usize);
        Some(v)
    }

    // --- shaders and programs --------------------------------------------------------------------

    pub fn shader_source(&mut self, shader: ShaderId, source: &str) {
        let Some(s) = self.arg(shader) else {
            return;
        };
        let ptr = source.as_ptr().cast::<c_char>();
        let len = source.len() as i32;
        // SAFETY: one string of `len` bytes (no NUL needed with a length), current context.
        unsafe { (self.fns().glShaderSource)(s, 1, &ptr, &len) };
    }

    fn string_query(
        &mut self,
        object: u32,
        len_pname: u32,
        is_program: bool,
        read: unsafe extern "C" fn(u32, i32, *mut i32, *mut c_char),
    ) -> String {
        let mut n = 0;
        let mut l = 0;
        // SAFETY: one value with its count, current context.
        unsafe {
            if is_program {
                (self.fns().glGetProgramivRobustANGLE)(object, len_pname, 1, &mut l, &mut n)
            } else {
                (self.fns().glGetShaderivRobustANGLE)(object, len_pname, 1, &mut l, &mut n)
            }
        };
        if n <= 0 {
            return String::new();
        }
        let mut buf = vec![0u8; n as usize];
        let mut written = 0;
        // SAFETY: a buffer of `n` bytes with its size, current context.
        unsafe { read(object, n, &mut written, buf.as_mut_ptr().cast()) };
        buf.truncate(written.clamp(0, n) as usize);
        String::from_utf8_lossy(&buf).into_owned()
    }

    pub fn get_shader_source(&mut self, shader: ShaderId) -> Option<String> {
        let s = self.arg(shader)?;
        let read = self.fns().glGetShaderSource;
        Some(self.string_query(s, 0x8B88 /* SHADER_SOURCE_LENGTH */, false, read))
    }

    pub fn get_shader_info_log(&mut self, shader: ShaderId) -> Option<String> {
        let s = self.arg(shader)?;
        let read = self.fns().glGetShaderInfoLog;
        Some(self.string_query(s, 0x8B84 /* INFO_LOG_LENGTH */, false, read))
    }

    pub fn get_program_info_log(&mut self, program: ProgramId) -> Option<String> {
        let p = self.arg(program)?;
        let read = self.fns().glGetProgramInfoLog;
        Some(self.string_query(p, 0x8B84 /* INFO_LOG_LENGTH */, true, read))
    }

    pub fn get_shader_parameter(&mut self, shader: ShaderId, pname: u32) -> Option<i32> {
        let s = self.arg(shader)?;
        let (mut v, mut len) = (0i32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetShaderivRobustANGLE)(s, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_program_parameter(&mut self, program: ProgramId, pname: u32) -> Option<i32> {
        let p = self.arg(program)?;
        let (mut v, mut len) = (0i32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetProgramivRobustANGLE)(p, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn get_shader_precision_format(&mut self, shader_type: u32, precision: u32) -> [i32; 3] {
        let mut range = [0i32; 2];
        let mut prec = 0;
        // SAFETY: two range values and one precision, current context.
        unsafe {
            (self.fns().glGetShaderPrecisionFormat)(
                shader_type,
                precision,
                range.as_mut_ptr(),
                &mut prec,
            )
        };
        [range[0], range[1], prec]
    }

    /// `linkProgram`: a new link makes the program's older uniform locations stale.
    pub fn link_program(&mut self, program: ProgramId) {
        let Some(p) = self.arg(program) else {
            return;
        };
        // SAFETY: scalar argument, current context.
        unsafe { (self.fns().glLinkProgram)(p) };
        *self.links.entry(program.0).or_insert(0) += 1;
        self.drop_locations(program.0);
    }

    /// Removes the uniform-location handles of `program` (a relink or its deletion makes them stale).
    fn drop_locations(&mut self, program: u32) {
        let objects = &mut self.objects;
        self.locations.retain(|&(p, _, _), id| {
            if p == program {
                objects.remove(id);
                false
            } else {
                true
            }
        });
    }

    /// `useProgram`; whether GL now uses the program asked for (the binding read back, below).
    pub fn use_program(&mut self, program: ProgramId) -> bool {
        let Some(p) = self.arg(program) else {
            return false;
        };
        // SAFETY: scalar argument, current context.
        unsafe { (self.fns().glUseProgram)(p) };
        // Read back once here (a refused `useProgram` leaves the old program in use); uniform calls use it.
        let prev = self.current_program;
        self.current_program = self.get_bound(Kind::Program, 0x8B8D /* CURRENT_PROGRAM */);
        // A program deleted while in use goes when it is no longer used: its locations go with it.
        if let Some(prev) =
            prev.filter(|p| Some(*p) != self.current_program && !self.objects.contains_key(p))
        {
            self.drop_locations(prev);
        }
        self.current_program == Some(program.0)
    }

    pub fn bind_attrib_location(&mut self, program: ProgramId, index: u32, name: &str) {
        let Some(p) = self.arg(program) else {
            return;
        };
        let Ok(c) = CString::new(name) else {
            return self.synthesize(INVALID_VALUE);
        };
        // SAFETY: a NUL-terminated name, current context.
        unsafe { (self.fns().glBindAttribLocation)(p, index, c.as_ptr()) };
    }

    fn named_query(
        &mut self,
        program: ProgramId,
        name: &str,
        f: unsafe extern "C" fn(u32, *const c_char) -> i32,
    ) -> i32 {
        let Some(p) = self.arg(program) else {
            return -1;
        };
        let Ok(c) = CString::new(name) else {
            return -1;
        };
        // SAFETY: a NUL-terminated name, current context.
        unsafe { f(p, c.as_ptr()) }
    }

    pub fn get_attrib_location(&mut self, program: ProgramId, name: &str) -> i32 {
        let f = self.fns().glGetAttribLocation;
        self.named_query(program, name, f)
    }

    pub fn get_frag_data_location(&mut self, program: ProgramId, name: &str) -> i32 {
        let f = self.fns().glGetFragDataLocation;
        self.named_query(program, name, f)
    }

    pub fn get_uniform_block_index(&mut self, program: ProgramId, name: &str) -> u32 {
        let Some(p) = self.arg(program) else {
            return u32::MAX;
        };
        let Ok(c) = CString::new(name) else {
            return u32::MAX;
        };
        // SAFETY: a NUL-terminated name, current context.
        unsafe { (self.fns().glGetUniformBlockIndex)(p, c.as_ptr()) }
    }

    /// `getUniformLocation`: a handle of the location in this link of the program, or 0 (null).
    pub fn get_uniform_location(&mut self, program: ProgramId, name: &str) -> u32 {
        let location = {
            let f = self.fns().glGetUniformLocation;
            self.named_query(program, name, f)
        };
        if location < 0 {
            return 0;
        }
        let link = self.links.get(&program.0).copied().unwrap_or(0);
        if let Some(&id) = self.locations.get(&(program.0, link, location)) {
            return id;
        }
        let id = self.next_id;
        self.next_id += 1;
        self.objects.insert(
            id,
            Obj {
                kind: Kind::UniformLocation,
                name: location as usize,
                program: program.0,
                link,
            },
        );
        self.locations.insert((program.0, link, location), id);
        id
    }

    /// The GL location of a location handle, if it belongs to the program in use at its link.
    fn location(&mut self, id: u32) -> Option<i32> {
        if id == 0 {
            return Some(-1);
        }
        let obj = self
            .objects
            .get(&id)
            .filter(|o| o.kind == Kind::UniformLocation)
            .copied();
        let current = match self.current_program {
            Some(p) => Some(p),
            None => {
                let p = self.get_bound(Kind::Program, 0x8B8D /* CURRENT_PROGRAM */);
                self.current_program = p;
                p
            }
        };
        match obj {
            Some(o)
                if Some(o.program) == current
                    && self.links.get(&o.program).copied().unwrap_or(0) == o.link =>
            {
                Some(o.name as i32)
            }
            _ => {
                self.synthesize(INVALID_OPERATION);
                None
            }
        }
    }

    /// `uniform{1,2,3,4}{f,i,ui}[v]`: `n` components per element, `values` whole elements.
    pub fn uniformf(&mut self, location: u32, n: usize, values: &[f32]) {
        let Some(loc) = self.location(location) else {
            return;
        };
        if values.is_empty() || !values.len().is_multiple_of(n) {
            return self.synthesize(INVALID_VALUE);
        }
        let count = (values.len() / n) as i32;
        let fns = self.fns();
        let p = values.as_ptr();
        // SAFETY: `count * n` values, current context.
        unsafe {
            match n {
                1 => (fns.glUniform1fv)(loc, count, p),
                2 => (fns.glUniform2fv)(loc, count, p),
                3 => (fns.glUniform3fv)(loc, count, p),
                _ => (fns.glUniform4fv)(loc, count, p),
            }
        }
    }

    pub fn uniformi(&mut self, location: u32, n: usize, values: &[i32]) {
        let Some(loc) = self.location(location) else {
            return;
        };
        if values.is_empty() || !values.len().is_multiple_of(n) {
            return self.synthesize(INVALID_VALUE);
        }
        let count = (values.len() / n) as i32;
        let fns = self.fns();
        let p = values.as_ptr();
        // SAFETY: `count * n` values, current context.
        unsafe {
            match n {
                1 => (fns.glUniform1iv)(loc, count, p),
                2 => (fns.glUniform2iv)(loc, count, p),
                3 => (fns.glUniform3iv)(loc, count, p),
                _ => (fns.glUniform4iv)(loc, count, p),
            }
        }
    }

    pub fn uniformui(&mut self, location: u32, n: usize, values: &[u32]) {
        let Some(loc) = self.location(location) else {
            return;
        };
        if values.is_empty() || !values.len().is_multiple_of(n) {
            return self.synthesize(INVALID_VALUE);
        }
        let count = (values.len() / n) as i32;
        let fns = self.fns();
        let p = values.as_ptr();
        // SAFETY: `count * n` values, current context.
        unsafe {
            match n {
                1 => (fns.glUniform1uiv)(loc, count, p),
                2 => (fns.glUniform2uiv)(loc, count, p),
                3 => (fns.glUniform3uiv)(loc, count, p),
                _ => (fns.glUniform4uiv)(loc, count, p),
            }
        }
    }

    /// `uniformMatrix{2,3,4}[x{2,3,4}]fv`: `cols × rows` values per matrix.
    pub fn uniform_matrix(
        &mut self,
        location: u32,
        cols: usize,
        rows: usize,
        transpose: bool,
        values: &[f32],
    ) {
        let Some(loc) = self.location(location) else {
            return;
        };
        let n = cols * rows;
        if values.is_empty() || !values.len().is_multiple_of(n) {
            return self.synthesize(INVALID_VALUE);
        }
        let count = (values.len() / n) as i32;
        let t = u8::from(transpose);
        let fns = self.fns();
        let p = values.as_ptr();
        // SAFETY: `count * cols * rows` values, current context.
        unsafe {
            match (cols, rows) {
                (2, 2) => (fns.glUniformMatrix2fv)(loc, count, t, p),
                (3, 3) => (fns.glUniformMatrix3fv)(loc, count, t, p),
                (4, 4) => (fns.glUniformMatrix4fv)(loc, count, t, p),
                (2, 3) => (fns.glUniformMatrix2x3fv)(loc, count, t, p),
                (2, 4) => (fns.glUniformMatrix2x4fv)(loc, count, t, p),
                (3, 2) => (fns.glUniformMatrix3x2fv)(loc, count, t, p),
                (3, 4) => (fns.glUniformMatrix3x4fv)(loc, count, t, p),
                (4, 2) => (fns.glUniformMatrix4x2fv)(loc, count, t, p),
                (4, 3) => (fns.glUniformMatrix4x3fv)(loc, count, t, p),
                _ => self.synthesize(INVALID_VALUE),
            }
        }
    }

    /// `getUniform`: the location's values read as floats, ints and uints (up to 16 each); the JS layer
    /// picks the view by the uniform's type from `getActiveUniform`.
    pub fn get_uniform(
        &mut self,
        program: ProgramId,
        location: u32,
    ) -> Option<(Vec<f32>, Vec<i32>, Vec<u32>)> {
        let p = self.arg(program)?;
        let obj = self
            .objects
            .get(&location)
            .filter(|o| o.kind == Kind::UniformLocation)
            .copied();
        let Some(o) = obj.filter(|o| {
            o.program == program.0 && self.links.get(&o.program).copied().unwrap_or(0) == o.link
        }) else {
            self.synthesize(INVALID_OPERATION);
            return None;
        };
        let loc = o.name as i32;
        self.stash_pending_error();
        let (mut f, mut i, mut u) = ([0f32; 16], [0i32; 16], [0u32; 16]);
        let (mut lf, mut li, mut lu) = (0, 0, 0);
        let fns = self.fns();
        // The robust `bufSize` of `glGetUniform*` is in bytes.
        let bytes = std::mem::size_of_val(&f) as i32;
        let mut first_error = NO_ERROR;
        // SAFETY: 16-value buffers (`bytes` bytes each) with their counts, current context. A read of the
        // wrong component type sets a GL error, read below; the scene sees one only if no read succeeded.
        unsafe {
            (fns.glGetUniformfvRobustANGLE)(p, loc, bytes, &mut lf, f.as_mut_ptr());
            first_error = match (fns.glGetError)() {
                NO_ERROR => first_error,
                e => e,
            };
            (fns.glGetUniformivRobustANGLE)(p, loc, bytes, &mut li, i.as_mut_ptr());
            let e = (fns.glGetError)();
            if first_error == NO_ERROR {
                first_error = e;
            }
            (fns.glGetUniformuivRobustANGLE)(p, loc, bytes, &mut lu, u.as_mut_ptr());
            let e = (fns.glGetError)();
            if first_error == NO_ERROR {
                first_error = e;
            }
        }
        if lf <= 0 && li <= 0 && lu <= 0 {
            if first_error != NO_ERROR {
                self.synthesize(first_error);
            }
            return None;
        }
        Some((
            f[..lf.clamp(0, 16) as usize].to_vec(),
            i[..li.clamp(0, 16) as usize].to_vec(),
            u[..lu.clamp(0, 16) as usize].to_vec(),
        ))
    }

    fn active_info(
        &mut self,
        program: ProgramId,
        index: u32,
        len_pname: u32,
        f: unsafe extern "C" fn(u32, u32, i32, *mut i32, *mut i32, *mut u32, *mut c_char),
    ) -> Option<ActiveInfo> {
        let p = self.arg(program)?;
        let (mut max, mut l) = (0, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetProgramivRobustANGLE)(p, len_pname, 1, &mut l, &mut max) };
        let mut buf = vec![0u8; max.max(1) as usize];
        let (mut written, mut size, mut type_) = (0, 0, 0u32);
        self.stash_pending_error();
        // SAFETY: a name buffer of `buf.len()` bytes with its size and three out values, current context.
        unsafe {
            f(
                p,
                index,
                buf.len() as i32,
                &mut written,
                &mut size,
                &mut type_,
                buf.as_mut_ptr().cast(),
            );
        }
        // SAFETY: no arguments, current context.
        let err = unsafe { (self.fns().glGetError)() };
        if err != NO_ERROR {
            self.synthesize(err);
            return None;
        }
        buf.truncate(written.clamp(0, buf.len() as i32) as usize);
        Some(ActiveInfo {
            size,
            type_,
            name: String::from_utf8_lossy(&buf).into_owned(),
        })
    }

    pub fn get_active_attrib(&mut self, program: ProgramId, index: u32) -> Option<ActiveInfo> {
        let f = self.fns().glGetActiveAttrib;
        self.active_info(
            program, index, 0x8B8A, /* ACTIVE_ATTRIBUTE_MAX_LENGTH */
            f,
        )
    }

    pub fn get_active_uniform(&mut self, program: ProgramId, index: u32) -> Option<ActiveInfo> {
        let f = self.fns().glGetActiveUniform;
        self.active_info(
            program, index, 0x8B87, /* ACTIVE_UNIFORM_MAX_LENGTH */
            f,
        )
    }

    pub fn get_transform_feedback_varying(
        &mut self,
        program: ProgramId,
        index: u32,
    ) -> Option<ActiveInfo> {
        let f = self.fns().glGetTransformFeedbackVarying;
        self.active_info(
            program, index, 0x8C76, /* TRANSFORM_FEEDBACK_VARYING_MAX_LENGTH */
            f,
        )
    }

    /// `getAttachedShaders`: the handle ids.
    pub fn get_attached_shaders(&mut self, program: ProgramId) -> Option<Vec<u32>> {
        let p = self.arg(program)?;
        let mut names = [0u32; 8];
        let mut n = 0;
        // SAFETY: a buffer of 8 names with its size, current context.
        unsafe { (self.fns().glGetAttachedShaders)(p, 8, &mut n, names.as_mut_ptr()) };
        Some(
            names[..n.clamp(0, 8) as usize]
                .iter()
                .map(|&s| {
                    self.by_name
                        .get(&(Kind::Shader, s as usize))
                        .copied()
                        .unwrap_or(0)
                })
                .collect(),
        )
    }

    pub fn transform_feedback_varyings(
        &mut self,
        program: ProgramId,
        varyings: &[String],
        mode: u32,
    ) {
        let Some(p) = self.arg(program) else {
            return;
        };
        let Ok(c) = varyings
            .iter()
            .map(|v| CString::new(v.as_str()))
            .collect::<Result<Vec<_>, _>>()
        else {
            return self.synthesize(INVALID_VALUE);
        };
        let ptrs: Vec<*const c_char> = c.iter().map(|s| s.as_ptr()).collect();
        // SAFETY: `ptrs.len()` NUL-terminated names alive across the call, current context.
        unsafe {
            (self.fns().glTransformFeedbackVaryings)(p, ptrs.len() as i32, ptrs.as_ptr(), mode)
        };
    }

    pub fn get_uniform_indices(
        &mut self,
        program: ProgramId,
        names: &[String],
    ) -> Option<Vec<u32>> {
        let p = self.arg(program)?;
        let c = names
            .iter()
            .map(|v| CString::new(v.as_str()))
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        let ptrs: Vec<*const c_char> = c.iter().map(|s| s.as_ptr()).collect();
        let mut out = vec![0u32; ptrs.len()];
        // SAFETY: `ptrs.len()` names in and as many indices out, current context.
        unsafe {
            (self.fns().glGetUniformIndices)(p, ptrs.len() as i32, ptrs.as_ptr(), out.as_mut_ptr())
        };
        Some(out)
    }

    pub fn get_active_uniforms(
        &mut self,
        program: ProgramId,
        indices: &[u32],
        pname: u32,
    ) -> Option<Vec<i32>> {
        let p = self.arg(program)?;
        let mut out = vec![0i32; indices.len()];
        self.stash_pending_error();
        // SAFETY: `indices.len()` indices in and as many values out, current context.
        unsafe {
            (self.fns().glGetActiveUniformsiv)(
                p,
                indices.len() as i32,
                indices.as_ptr(),
                pname,
                out.as_mut_ptr(),
            );
        }
        // SAFETY: no arguments, current context.
        let err = unsafe { (self.fns().glGetError)() };
        if err != NO_ERROR {
            self.synthesize(err);
            return None;
        }
        Some(out)
    }

    /// `getActiveUniformBlockParameter`: up to `n` values (indices of a block's uniforms).
    pub fn get_active_uniform_block_parameter(
        &mut self,
        program: ProgramId,
        index: u32,
        pname: u32,
        n: usize,
    ) -> Option<Vec<i32>> {
        let p = self.arg(program)?;
        let mut out = vec![0i32; n.max(1)];
        let mut len = 0;
        // SAFETY: a buffer of `out.len()` values with its count, current context.
        unsafe {
            (self.fns().glGetActiveUniformBlockivRobustANGLE)(
                p,
                index,
                pname,
                out.len() as i32,
                &mut len,
                out.as_mut_ptr(),
            )
        };
        if len <= 0 {
            return None;
        }
        out.truncate(len as usize);
        Some(out)
    }

    pub fn get_active_uniform_block_name(
        &mut self,
        program: ProgramId,
        index: u32,
    ) -> Option<String> {
        let p = self.arg(program)?;
        let mut n = self
            .get_active_uniform_block_parameter(
                program, index, 0x8A41, /* UNIFORM_BLOCK_NAME_LENGTH */
                1,
            )?
            .first()
            .copied()?;
        n = n.max(1);
        let mut buf = vec![0u8; n as usize];
        let mut written = 0;
        // SAFETY: a buffer of `n` bytes with its size, current context.
        unsafe {
            (self.fns().glGetActiveUniformBlockName)(
                p,
                index,
                n,
                &mut written,
                buf.as_mut_ptr().cast(),
            )
        };
        buf.truncate(written.clamp(0, n) as usize);
        Some(String::from_utf8_lossy(&buf).into_owned())
    }

    // --- vertex attributes ----------------------------------------------------------------------

    /// `getVertexAttrib` for one pname: up to 4 floats, ints or uints (the JS layer picks by pname).
    pub fn get_vertex_attrib(&mut self, index: u32, pname: u32) -> (Vec<f32>, Vec<i32>, Vec<u32>) {
        let (mut f, mut i, mut u) = ([0f32; 4], [0i32; 4], [0u32; 4]);
        let (mut lf, mut li, mut lu) = (0, 0, 0);
        let fns = self.fns();
        // SAFETY: four-value buffers with their counts, current context.
        unsafe {
            if pname == 0x8626 {
                // CURRENT_VERTEX_ATTRIB: all three readings, the JS layer picks by the attribute's type.
                (fns.glGetVertexAttribfvRobustANGLE)(index, pname, 4, &mut lf, f.as_mut_ptr());
                (fns.glGetVertexAttribIivRobustANGLE)(index, pname, 4, &mut li, i.as_mut_ptr());
                (fns.glGetVertexAttribIuivRobustANGLE)(index, pname, 4, &mut lu, u.as_mut_ptr());
            } else {
                (fns.glGetVertexAttribivRobustANGLE)(index, pname, 4, &mut li, i.as_mut_ptr());
            }
        }
        if pname == 0x886A /* VERTEX_ATTRIB_ARRAY_NORMALIZED */ && li == 1 {
            let vao = self
                .get_integers(0x85B5 /* VERTEX_ARRAY_BINDING */, 1)
                .first()
                .copied()
                .unwrap_or(0) as u32;
            i[0] = i32::from(self.normalized.contains(&(vao, index)));
        }
        (
            f[..lf.clamp(0, 4) as usize].to_vec(),
            i[..li.clamp(0, 4) as usize].to_vec(),
            u[..lu.clamp(0, 4) as usize].to_vec(),
        )
    }

    pub fn get_vertex_attrib_offset(&mut self, index: u32, pname: u32) -> isize {
        let mut p: *mut c_void = std::ptr::null_mut();
        let mut len = 0;
        // SAFETY: one pointer-sized value with its count, current context.
        unsafe {
            (self.fns().glGetVertexAttribPointervRobustANGLE)(index, pname, 1, &mut len, &mut p)
        };
        p as isize
    }

    #[allow(clippy::too_many_arguments)]
    pub fn vertex_attrib_pointer(
        &mut self,
        index: u32,
        size: i32,
        type_: u32,
        normalized: bool,
        stride: i32,
        offset: isize,
    ) -> bool {
        if self.negative(offset) || self.client_array(offset) {
            return false;
        }
        self.stash_pending_error();
        // SAFETY: with client arrays off, the "pointer" is an offset into the bound `ARRAY_BUFFER`, which
        // ANGLE's WebGL validation checks; current context.
        unsafe {
            (self.fns().glVertexAttribPointer)(
                index,
                size,
                type_,
                u8::from(normalized),
                stride,
                offset as *const c_void,
            )
        };
        self.track_normalized(index, normalized)
    }

    /// Records the `normalized` flag of an accepted `vertexAttrib[I]Pointer` (a refused one keeps its GL
    /// error queued and the old flag). Returns whether the call was applied (the JS layer's holds).
    fn track_normalized(&mut self, index: u32, normalized: bool) -> bool {
        // SAFETY: no arguments, current context.
        let err = unsafe { (self.fns().glGetError)() };
        if err != NO_ERROR {
            self.synthesize(err);
            return false;
        }
        let vao = self
            .get_integers(0x85B5 /* VERTEX_ARRAY_BINDING */, 1)
            .first()
            .copied()
            .unwrap_or(0) as u32;
        if normalized {
            self.normalized.insert((vao, index));
        } else {
            self.normalized.remove(&(vao, index));
        }
        true
    }

    pub fn vertex_attrib_i_pointer(
        &mut self,
        index: u32,
        size: i32,
        type_: u32,
        stride: i32,
        offset: isize,
    ) -> bool {
        if self.negative(offset) || self.client_array(offset) {
            return false;
        }
        self.stash_pending_error();
        // SAFETY: as `vertex_attrib_pointer`.
        unsafe {
            (self.fns().glVertexAttribIPointer)(index, size, type_, stride, offset as *const c_void)
        };
        self.track_normalized(index, false)
    }

    /// A negative offset of a pointer parameter is `INVALID_VALUE` (WebGL 1.0 §5.14.10, `vertexAttribPointer` and
    /// `drawElements`); GL would take it as an address. Returns whether it refused.
    fn negative(&mut self, offset: isize) -> bool {
        if offset < 0 {
            self.synthesize(INVALID_VALUE);
        }
        offset < 0
    }

    /// WebGL 1.0 §6.6 (no client-side arrays): a non-zero offset with no `ARRAY_BUFFER` bound is
    /// `INVALID_OPERATION`. Returns whether it refused.
    fn client_array(&mut self, offset: isize) -> bool {
        let refused = offset != 0 && !self.buffer_bound(ARRAY_BUFFER_BINDING);
        if refused {
            self.synthesize(INVALID_OPERATION);
        }
        refused
    }

    // --- queries and syncs ----------------------------------------------------------------------

    pub fn get_query(&mut self, target: u32, pname: u32) -> Option<u32> {
        let (mut v, mut len) = (0i32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetQueryivRobustANGLE)(target, pname, 1, &mut len, &mut v) };
        if len != 1 {
            return None;
        }
        Some(self.id_of(Kind::Query, v as u32 as usize))
    }

    pub fn get_query_parameter(&mut self, query: QueryId, pname: u32) -> Option<u32> {
        let q = self.arg(query)?;
        let (mut v, mut len) = (0u32, 0);
        // SAFETY: one value with its count, current context.
        unsafe { (self.fns().glGetQueryObjectuivRobustANGLE)(q, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }

    pub fn fence_sync(&mut self, condition: u32, flags: u32) -> u32 {
        // SAFETY: scalar arguments, current context.
        let sync = unsafe { (self.fns().glFenceSync)(condition, flags) };
        if sync.is_null() {
            return 0;
        }
        self.insert(Kind::Sync, sync as usize, 0, 0)
    }

    fn sync_of(&mut self, id: u32) -> Option<*mut c_void> {
        match self.name_of(Kind::Sync, id) {
            Some(s) if s != 0 => Some(s as *mut c_void),
            _ => {
                self.synthesize(INVALID_OPERATION);
                None
            }
        }
    }

    pub fn client_wait_sync(&mut self, sync: u32, flags: u32, timeout: u64) -> u32 {
        let Some(s) = self.sync_of(sync) else {
            return 0x911D; // WAIT_FAILED
        };
        // SAFETY: a live `GLsync`, current context.
        unsafe { (self.fns().glClientWaitSync)(s, flags, timeout) }
    }

    pub fn wait_sync(&mut self, sync: u32, flags: u32, timeout: i64) {
        let Some(s) = self.sync_of(sync) else { return };
        // SAFETY: a live `GLsync`, current context.
        unsafe { (self.fns().glWaitSync)(s, flags, timeout as u64) };
    }

    pub fn get_sync_parameter(&mut self, sync: u32, pname: u32) -> Option<i32> {
        let s = self.sync_of(sync)?;
        let (mut v, mut len) = (0i32, 0);
        // SAFETY: one value with its size, current context.
        unsafe { (self.fns().glGetSynciv)(s, pname, 1, &mut len, &mut v) };
        (len == 1).then_some(v)
    }
}

impl Drop for WebGl {
    /// Shutdown of the context: `eglMakeCurrent(NO_CONTEXT)`, then the context.
    fn drop(&mut self) {
        self.flush_trace();
        let egl = &self.angle.egl;
        let display = self.angle.display();
        // SAFETY: the display and the context this value made; releasing currency first.
        unsafe {
            if (egl.eglGetCurrentContext)() == self.context {
                (egl.eglMakeCurrent)(display, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT);
            }
            (egl.eglDestroyContext)(display, self.context);
        }
    }
}

/// Whether the GL extension list names `name`.
pub fn has_extension(list: &str, name: &str) -> bool {
    list.split_ascii_whitespace().any(|e| e == name)
}
