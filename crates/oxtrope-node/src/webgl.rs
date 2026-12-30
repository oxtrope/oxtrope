//! `WebGl2Binding` (`gl()`): the native half of the WebGL2 binding. Each method is a thin call on the session's
//! `oxtrope_gpu` context; the JS `WebGL2RenderingContext` (`@oxtrope/runtime`, `node/webgl/`) resolves overloads,
//! views and handle objects and calls these with handle ids and byte views.
//!
//! Every method runs in `catch_unwind`: a panic is the session's sticky `Internal` error and the session `Failed`.
//! No autorelease pool of its own: ANGLE Metal opens one where it makes Metal objects (`ANGLE_MTL_OBJC_SCOPE`,
//! confirmed at the pinned revision), and what ANGLE autoreleases outside those goes to the session's frame pool
//! (`RenderSession::frame_pool`).

use std::cell::RefCell;
use std::rc::Rc;

use napi::bindgen_prelude::ObjectFinalize;
use napi::bindgen_prelude::{Float32Array, Int32Array, Uint8Array, Uint32Array};
use napi::{Env, Result};
use napi_derive::napi;
use oxtrope_core::PixelData;
use oxtrope_core::{PipelineError, catch_panic};
use oxtrope_engine::platform::autoreleasepool;
use oxtrope_engine::session::State;
use oxtrope_gpu::macos::uploads::{CompressedUpload, Pixels, TexUpload};
use oxtrope_gpu::macos::webgl::{
    ActiveInfo, BufferId, FramebufferId, Kind, ProgramId, QueryId, RenderbufferId, SamplerId,
    ShaderId, TextureId, TransformFeedbackId, VertexArrayId, WebGl,
};
use oxtrope_gpu::unpack::{SourcePixels, UnpackFlags};

use oxtrope_engine::profile::Crossing;

use crate::{Code, SessionInner, coded, count, crossing, install_panic_hook, refused};

/// `WebGLActiveInfo` fields.
#[napi(object)]
pub struct ActiveInfoDto {
    pub size: i32,
    #[napi(js_name = "type")]
    pub type_: u32,
    pub name: String,
}

impl From<ActiveInfo> for ActiveInfoDto {
    fn from(a: ActiveInfo) -> Self {
        Self {
            size: a.size,
            type_: a.type_,
            name: a.name,
        }
    }
}

/// The values of a `getUniform`/`getVertexAttrib` read as each component type; the JS layer picks one.
#[napi(object)]
pub struct ValuesDto {
    pub floats: Vec<f64>,
    pub ints: Vec<i32>,
    pub uints: Vec<u32>,
}

impl From<(Vec<f32>, Vec<i32>, Vec<u32>)> for ValuesDto {
    fn from((f, i, u): (Vec<f32>, Vec<i32>, Vec<u32>)) -> Self {
        Self {
            floats: f.into_iter().map(f64::from).collect(),
            ints: i,
            uints: u,
        }
    }
}

/// The native WebGL2 binding of a session (holds the session, throws after finish/abort).
#[napi(custom_finalize)]
pub struct WebGl2Binding {
    pub(crate) inner: Rc<RefCell<SessionInner>>,
}

impl ObjectFinalize for WebGl2Binding {
    /// The binding may be the session's last owner (its `RenderSession` collected first): then the frame pool goes
    /// first, outside any scoped pool, and the session's teardown runs in one, as in `RenderSession::finalize`.
    fn finalize(self, _env: Env) -> Result<()> {
        let result = catch_panic(move || {
            if Rc::strong_count(&self.inner) == 1
                && let Ok(mut inner) = self.inner.try_borrow_mut()
            {
                inner.frame_pool = None;
            }
            autoreleasepool(move || drop(self));
        });
        if let Err(e) = result {
            oxtrope_core::log::info(&format!("oxtrope: WebGL binding finalizer: {e}"));
        }
        Ok(())
    }
}

fn to_kind(k: u32) -> std::result::Result<Kind, PipelineError> {
    Kind::from_u32(k).ok_or_else(|| PipelineError::internal(format!("unknown handle kind {k}")))
}

impl WebGl2Binding {
    /// One binding call: the session is `Configured` (its context alive), and a panic is sticky `Internal` with the
    /// session `Failed`; so is a GL `OUT_OF_MEMORY` the call saw, as `Gpu` (`WebGl::take_fatal`: GL's state is
    /// undefined after it).
    fn with<T>(&self, f: impl FnOnce(&mut WebGl) -> T) -> Result<T, Code> {
        install_panic_hook();
        let inner = &self.inner;
        let result = catch_panic(|| -> Result<T, Code> {
            let mut inner = inner.borrow_mut();
            inner
                .session
                .enter(&[State::Configured], "a WebGL call")
                .map_err(refused)?;
            let gl = inner.session.webgl().ok_or_else(|| {
                coded(&PipelineError::usage(
                    "the session's WebGL context is gone (after finish or abort)",
                ))
            })?;
            let r = f(gl);
            if let Some(e) = gl.take_fatal() {
                let err = coded(&e);
                inner.session.fail(e);
                return Err(err);
            }
            Ok(r)
        });
        match result {
            Ok(r) => r,
            Err(e) => {
                let err = coded(&e);
                if let Ok(mut inner) = inner.try_borrow_mut() {
                    inner.session.fail(e);
                }
                Err(err)
            }
        }
    }

    /// A `delete*` call: after the session left `Configured` (`Finishing`, `Done`, `Failed`), or with a sticky
    /// error, it does nothing and does not throw, since a scene's `FinalizationRegistry` may run it at any time and
    /// the teardown frees every GL object; in `Configured` it is a binding call like the others.
    fn delete(&self, f: impl FnOnce(&mut WebGl)) -> Result<(), Code> {
        if self.deletes_ignored() {
            return Ok(());
        }
        self.with(f)
    }

    fn with_result<T>(
        &self,
        f: impl FnOnce(&mut WebGl) -> std::result::Result<T, PipelineError>,
    ) -> Result<T, Code> {
        self.with(f)?.map_err(|e| coded(&e))
    }
}

/// The bytes of a JS view the call writes into.
fn js_bytes(view: &mut Uint8Array) -> &mut [u8] {
    // SAFETY: the call is synchronous on the JS thread, so no JS code runs (and touches the buffer) while
    // the slice lives, and no other Rust reference to it exists.
    unsafe { view.as_mut() }
}

/// The binding's methods: each one call of `WebGl` inside `with`, timed as one crossing of its part (`[Part]`; a
/// method without one is `Other`).
macro_rules! forward {
    (@part) => { Crossing::Other };
    (@part $part:ident) => { Crossing::$part };
    ($( $([$part:ident])? fn $name:ident ( $( $arg:ident : $ty:ty ),* ) -> $ret:ty => |$gl:ident| $body:expr ; )*) => {
        #[napi]
        impl WebGl2Binding {
            $(
                #[napi]
                #[allow(clippy::too_many_arguments)]
                pub fn $name(&self, $( $arg: $ty ),*) -> Result<$ret, Code> {
                    crossing(&self.inner, forward!(@part $($part)?), || self.with(|$gl| $body))
                }
            )*
        }
    };
}

#[napi]
impl WebGl2Binding {
    /// `delete<Object>` of a handle id (any kind); nothing after the session left `Configured`.
    #[napi]
    pub fn delete_object(&self, kind: u32, id: u32) -> Result<(), Code> {
        crossing(&self.inner, Crossing::Other, || {
            self.delete(|gl| {
                if let Ok(k) = to_kind(kind) {
                    gl.delete_object(k, id);
                }
            })
        })
    }

    /// `linkProgram`: a `Link` crossing, and one more program in the frame's count after it returned.
    #[napi]
    pub fn link_program(&self, program: u32) -> Result<(), Code> {
        let r = crossing(&self.inner, Crossing::Link, || {
            self.with(|gl| gl.link_program(ProgramId(program)))
        });
        // Counted once the call returned (a refused or failed call links nothing).
        if r.is_ok() {
            count(&self.inner, |t| t.programs += 1);
        }
        r
    }

    /// The context's own deletion of a handle the scene dropped; nothing after the session left `Configured`.
    #[napi]
    pub fn collect(&self, id: u32) -> Result<(), Code> {
        crossing(&self.inner, Crossing::Other, || {
            self.delete(|gl| gl.collect(id))
        })
    }

    /// Whether the session left `Configured` (`Finishing`, `Done`, `Failed`) or holds a sticky error (a pipeline
    /// error before the session turns `Failed`), where `delete*` does nothing: the JS layer skips the other calls
    /// of a `delete*` (the implicit `endQuery`, an error, the trace line) there. Never throws.
    #[napi]
    pub fn deletes_ignored(&self) -> bool {
        crossing(&self.inner, Crossing::Other, || {
            self.inner.try_borrow().is_ok_and(|inner| {
                inner.session.sticky().get().is_some()
                    || matches!(
                        inner.session.state(),
                        State::Finishing | State::Done | State::Failed
                    )
            })
        })
    }
}

forward! {
    // --- errors, trace, drawing buffer, extensions
    fn get_error() -> u32 => |gl| gl.get_error();
    fn synthesize_error(error: u32) -> () => |gl| gl.synthesize(error);
    fn tracing() -> bool => |gl| gl.tracing();
    fn set_drawing_buffer_size(width: i32, height: i32) -> () => |gl| gl.set_drawing_buffer_size(width, height);
    fn drawing_buffer_size() -> Vec<i32> => |gl| { let (w, h) = gl.drawing_buffer_size(); vec![w, h] };
    fn gl_extensions() -> String => |gl| gl.gl_extensions();
    fn request_extension(name: String) -> bool => |gl| gl.request_extension(&name);
    // --- handles
    fn create_object(kind: u32) -> u32 => |gl| match to_kind(kind) { Ok(k) => gl.create_object(k), Err(_) => 0 };
    fn create_shader(type_: u32) -> u32 => |gl| gl.create_shader(type_);
    fn is_object(kind: u32, id: u32) -> bool => |gl| to_kind(kind).is_ok_and(|k| gl.is_object(k, id));
    fn id_of_name(kind: u32, name: u32) -> u32 => |gl| to_kind(kind).map_or(0, |k| gl.id_of(k, name as usize));
    fn is_deleted(kind: u32, id: u32) -> bool => |gl| to_kind(kind).is_ok_and(|k| gl.is_deleted(k, id));
    fn gl_deletes() -> f64 => |gl| gl.gl_deletes() as f64;
    fn table_sizes() -> Vec<u32> => |gl| gl.table_sizes().iter().map(|&n| n as u32).collect();
    // --- state
    fn active_texture(texture: u32) -> bool => |gl| gl.active_texture(texture);
    fn blend_color(r: f64, g: f64, b: f64, a: f64) -> () => |gl| gl.blend_color(r as f32, g as f32, b as f32, a as f32);
    fn blend_equation(mode: u32) -> () => |gl| gl.blend_equation(mode);
    fn blend_equation_separate(rgb: u32, alpha: u32) -> () => |gl| gl.blend_equation_separate(rgb, alpha);
    fn blend_func(s: u32, d: u32) -> () => |gl| gl.blend_func(s, d);
    fn blend_func_separate(sr: u32, dr: u32, sa: u32, da: u32) -> () => |gl| gl.blend_func_separate(sr, dr, sa, da);
    fn clear(mask: u32) -> () => |gl| gl.clear(mask);
    fn clear_color(r: f64, g: f64, b: f64, a: f64) -> () => |gl| gl.clear_color(r as f32, g as f32, b as f32, a as f32);
    fn clear_depth(d: f64) -> () => |gl| gl.clear_depth(d as f32);
    fn clear_stencil(s: i32) -> () => |gl| gl.clear_stencil(s);
    fn color_mask(r: bool, g: bool, b: bool, a: bool) -> () => |gl| gl.color_mask(r, g, b, a);
    fn cull_face(mode: u32) -> () => |gl| gl.cull_face(mode);
    fn depth_func(func: u32) -> () => |gl| gl.depth_func(func);
    fn depth_mask(flag: bool) -> () => |gl| gl.depth_mask(flag);
    fn depth_range(near: f64, far: f64) -> () => |gl| gl.depth_range(near as f32, far as f32);
    fn disable(cap: u32) -> () => |gl| gl.disable(cap);
    fn enable(cap: u32) -> () => |gl| gl.enable(cap);
    fn finish() -> () => |gl| gl.finish();
    fn flush() -> () => |gl| gl.flush();
    fn front_face(mode: u32) -> () => |gl| gl.front_face(mode);
    fn hint(target: u32, mode: u32) -> () => |gl| gl.hint(target, mode);
    fn is_enabled(cap: u32) -> bool => |gl| gl.is_enabled(cap);
    fn line_width(width: f64) -> () => |gl| gl.line_width(width as f32);
    fn pixel_storei(pname: u32, param: i32) -> () => |gl| gl.pixel_storei(pname, param);
    fn polygon_offset(factor: f64, units: f64) -> () => |gl| gl.polygon_offset(factor as f32, units as f32);
    fn sample_coverage(value: f64, invert: bool) -> () => |gl| gl.sample_coverage(value as f32, invert);
    fn scissor(x: i32, y: i32, w: i32, h: i32) -> () => |gl| gl.scissor(x, y, w, h);
    fn stencil_func(func: u32, reference: i32, mask: u32) -> () => |gl| gl.stencil_func(func, reference, mask);
    fn stencil_func_separate(face: u32, func: u32, reference: i32, mask: u32) -> () => |gl| gl.stencil_func_separate(face, func, reference, mask);
    fn stencil_mask(mask: u32) -> () => |gl| gl.stencil_mask(mask);
    fn stencil_mask_separate(face: u32, mask: u32) -> () => |gl| gl.stencil_mask_separate(face, mask);
    fn stencil_op(fail: u32, zfail: u32, zpass: u32) -> () => |gl| gl.stencil_op(fail, zfail, zpass);
    fn stencil_op_separate(face: u32, fail: u32, zfail: u32, zpass: u32) -> () => |gl| gl.stencil_op_separate(face, fail, zfail, zpass);
    fn viewport(x: i32, y: i32, w: i32, h: i32) -> () => |gl| gl.viewport(x, y, w, h);
    fn clip_control(origin: u32, depth: u32) -> () => |gl| gl.clip_control(origin, depth);
    // --- queries
    fn get_integers(pname: u32, n: u32) -> Vec<i32> => |gl| gl.get_integers(pname, n as usize);
    fn get_floats(pname: u32, n: u32) -> Vec<f64> => |gl| gl.get_floats(pname, n as usize).into_iter().map(f64::from).collect();
    fn get_booleans(pname: u32, n: u32) -> Vec<bool> => |gl| gl.get_booleans(pname, n as usize);
    fn get_integer64(pname: u32) -> Option<f64> => |gl| gl.get_integer64(pname).map(|v| v as f64);
    fn get_indexed_integer(pname: u32, index: u32) -> Option<i32> => |gl| gl.get_indexed_integer(pname, index);
    fn get_indexed_integer64(pname: u32, index: u32) -> Option<f64> => |gl| gl.get_indexed_integer64(pname, index).map(|v| v as f64);
    fn get_bound(kind: u32, pname: u32) -> Option<u32> => |gl| to_kind(kind).ok().and_then(|k| gl.get_bound(k, pname));
    fn get_indexed_bound(kind: u32, pname: u32, index: u32) -> Option<u32> => |gl| to_kind(kind).ok().and_then(|k| gl.get_indexed_bound(k, pname, index));
    fn get_string(name: u32) -> Option<String> => |gl| gl.get_string(name);
    fn get_shader_precision_format(shader_type: u32, precision: u32) -> Vec<i32> => |gl| gl.get_shader_precision_format(shader_type, precision).to_vec();
    fn get_internalformat_parameter(target: u32, format: u32, pname: u32) -> Option<Vec<i32>> => |gl| gl.get_internalformat_parameter(target, format, pname);
    // --- buffers
    fn bind_buffer(target: u32, buffer: u32) -> bool => |gl| gl.bind_buffer(target, BufferId(buffer));
    fn bind_buffer_base(target: u32, index: u32, buffer: u32) -> bool => |gl| gl.bind_buffer_base(target, index, BufferId(buffer));
    fn bind_buffer_range(target: u32, index: u32, buffer: u32, offset: f64, size: f64) -> bool => |gl| gl.bind_buffer_range(target, index, BufferId(buffer), offset as isize, size as isize);
    [Buffer] fn buffer_data_size(target: u32, size: f64, usage: u32) -> () => |gl| gl.buffer_data_size(target, size as isize, usage);
    [Buffer] fn buffer_data(target: u32, data: Uint8Array, usage: u32) -> () => |gl| gl.buffer_data(target, &data, usage);
    [Buffer] fn buffer_sub_data(target: u32, offset: f64, data: Uint8Array) -> () => |gl| gl.buffer_sub_data(target, offset as isize, &data);
    [Readback] fn get_buffer_sub_data(target: u32, offset: f64, dst: Uint8Array) -> () => |gl| { let mut dst = dst; gl.get_buffer_sub_data(target, offset as isize, js_bytes(&mut dst)) };
    fn copy_buffer_sub_data(read: u32, write: u32, read_offset: f64, write_offset: f64, size: f64) -> () => |gl| gl.copy_buffer_sub_data(read, write, read_offset as isize, write_offset as isize, size as isize);
    fn get_buffer_parameter(target: u32, pname: u32) -> Option<f64> => |gl| gl.get_buffer_parameter(target, pname).map(|v| v as f64);
    // --- vertex arrays and attributes
    fn bind_vertex_array(array: u32) -> bool => |gl| gl.bind_vertex_array(VertexArrayId(array));
    fn enable_vertex_attrib_array(index: u32) -> () => |gl| gl.enable_vertex_attrib_array(index);
    fn disable_vertex_attrib_array(index: u32) -> () => |gl| gl.disable_vertex_attrib_array(index);
    fn vertex_attrib_pointer(index: u32, size: i32, type_: u32, normalized: bool, stride: i32, offset: f64) -> bool => |gl| gl.vertex_attrib_pointer(index, size, type_, normalized, stride, offset as isize);
    fn vertex_attrib_i_pointer(index: u32, size: i32, type_: u32, stride: i32, offset: f64) -> bool => |gl| gl.vertex_attrib_i_pointer(index, size, type_, stride, offset as isize);
    fn vertex_attrib_divisor(index: u32, divisor: u32) -> () => |gl| gl.vertex_attrib_divisor(index, divisor);
    fn vertex_attrib_4f(index: u32, x: f64, y: f64, z: f64, w: f64) -> () => |gl| gl.vertex_attrib_4f(index, x as f32, y as f32, z as f32, w as f32);
    fn vertex_attrib_i4i(index: u32, x: i32, y: i32, z: i32, w: i32) -> () => |gl| gl.vertex_attrib_i4i(index, x, y, z, w);
    fn vertex_attrib_i4ui(index: u32, x: u32, y: u32, z: u32, w: u32) -> () => |gl| gl.vertex_attrib_i4ui(index, x, y, z, w);
    fn get_vertex_attrib(index: u32, pname: u32) -> ValuesDto => |gl| gl.get_vertex_attrib(index, pname).into();
    fn get_vertex_attrib_offset(index: u32, pname: u32) -> f64 => |gl| gl.get_vertex_attrib_offset(index, pname) as f64;
    // --- drawing
    [Draw] fn draw_arrays(mode: u32, first: i32, count: i32) -> () => |gl| gl.draw_arrays(mode, first, count);
    [Draw] fn draw_arrays_instanced(mode: u32, first: i32, count: i32, instances: i32) -> () => |gl| gl.draw_arrays_instanced(mode, first, count, instances);
    [Draw] fn draw_elements(mode: u32, count: i32, type_: u32, offset: f64) -> () => |gl| gl.draw_elements(mode, count, type_, offset as isize);
    [Draw] fn draw_elements_instanced(mode: u32, count: i32, type_: u32, offset: f64, instances: i32) -> () => |gl| gl.draw_elements_instanced(mode, count, type_, offset as isize, instances);
    [Draw] fn draw_range_elements(mode: u32, start: u32, end: u32, count: i32, type_: u32, offset: f64) -> () => |gl| gl.draw_range_elements(mode, start, end, count, type_, offset as isize);
    [Draw] fn multi_draw_arrays(mode: u32, firsts: Int32Array, counts: Int32Array, instances: Option<Int32Array>) -> () => |gl| gl.multi_draw_arrays(mode, &firsts, &counts, instances.as_deref());
    [Draw] fn multi_draw_elements(mode: u32, counts: Int32Array, type_: u32, offsets: Int32Array, instances: Option<Int32Array>) -> () => |gl| gl.multi_draw_elements(mode, &counts, type_, &offsets, instances.as_deref());
    fn clear_bufferfv(buffer: u32, drawbuffer: i32, values: Float32Array) -> () => |gl| gl.clear_bufferfv(buffer, drawbuffer, &values);
    fn clear_bufferiv(buffer: u32, drawbuffer: i32, values: Int32Array) -> () => |gl| gl.clear_bufferiv(buffer, drawbuffer, &values);
    fn clear_bufferuiv(buffer: u32, drawbuffer: i32, values: Uint32Array) -> () => |gl| gl.clear_bufferuiv(buffer, drawbuffer, &values);
    fn clear_bufferfi(buffer: u32, drawbuffer: i32, depth: f64, stencil: i32) -> () => |gl| gl.clear_bufferfi(buffer, drawbuffer, depth as f32, stencil);
    // --- framebuffers and renderbuffers
    fn bind_framebuffer(target: u32, framebuffer: u32) -> bool => |gl| gl.bind_framebuffer(target, FramebufferId(framebuffer));
    fn bind_renderbuffer(target: u32, renderbuffer: u32) -> bool => |gl| gl.bind_renderbuffer(target, RenderbufferId(renderbuffer));
    fn check_framebuffer_status(target: u32) -> u32 => |gl| gl.check_framebuffer_status(target);
    fn framebuffer_renderbuffer(target: u32, attachment: u32, rbtarget: u32, renderbuffer: u32) -> bool => |gl| gl.framebuffer_renderbuffer(target, attachment, rbtarget, RenderbufferId(renderbuffer));
    fn framebuffer_texture_2d(target: u32, attachment: u32, textarget: u32, texture: u32, level: i32) -> bool => |gl| gl.framebuffer_texture_2d(target, attachment, textarget, TextureId(texture), level);
    fn framebuffer_texture_layer(target: u32, attachment: u32, texture: u32, level: i32, layer: i32) -> bool => |gl| gl.framebuffer_texture_layer(target, attachment, TextureId(texture), level, layer);
    fn get_framebuffer_attachment_parameter(target: u32, attachment: u32, pname: u32) -> Option<i32> => |gl| gl.get_framebuffer_attachment_parameter(target, attachment, pname);
    fn renderbuffer_storage(target: u32, internalformat: u32, w: i32, h: i32) -> () => |gl| gl.renderbuffer_storage(target, internalformat, w, h);
    fn renderbuffer_storage_multisample(target: u32, samples: i32, internalformat: u32, w: i32, h: i32) -> () => |gl| gl.renderbuffer_storage_multisample(target, samples, internalformat, w, h);
    fn get_renderbuffer_parameter(target: u32, pname: u32) -> Option<i32> => |gl| gl.get_renderbuffer_parameter(target, pname);
    fn blit_framebuffer(sx0: i32, sy0: i32, sx1: i32, sy1: i32, dx0: i32, dy0: i32, dx1: i32, dy1: i32, mask: u32, filter: u32) -> () => |gl| gl.blit_framebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter);
    fn draw_buffers(buffers: Uint32Array) -> () => |gl| gl.draw_buffers(&buffers);
    fn read_buffer(src: u32) -> () => |gl| gl.read_buffer(src);
    fn invalidate_framebuffer(target: u32, attachments: Uint32Array) -> () => |gl| gl.invalidate_framebuffer(target, &attachments);
    fn invalidate_sub_framebuffer(target: u32, attachments: Uint32Array, x: i32, y: i32, w: i32, h: i32) -> () => |gl| gl.invalidate_sub_framebuffer(target, &attachments, x, y, w, h);
    [Readback] fn read_pixels(x: i32, y: i32, w: i32, h: i32, format: u32, type_: u32, dst: Uint8Array) -> () => |gl| { let mut dst = dst; gl.read_pixels(x, y, w, h, format, type_, js_bytes(&mut dst)) };
    [Readback] fn read_pixels_to_buffer(x: i32, y: i32, w: i32, h: i32, format: u32, type_: u32, offset: f64) -> () => |gl| gl.read_pixels_to_buffer(x, y, w, h, format, type_, offset as isize);
    // --- textures and samplers
    fn bind_texture(target: u32, texture: u32) -> bool => |gl| gl.bind_texture(target, TextureId(texture));
    fn tex_parameterf(target: u32, pname: u32, param: f64) -> () => |gl| gl.tex_parameterf(target, pname, param as f32);
    fn tex_parameteri(target: u32, pname: u32, param: i32) -> () => |gl| gl.tex_parameteri(target, pname, param);
    fn get_tex_parameter_i(target: u32, pname: u32) -> Option<i32> => |gl| gl.get_tex_parameter_i(target, pname);
    fn get_tex_parameter_f(target: u32, pname: u32) -> Option<f64> => |gl| gl.get_tex_parameter_f(target, pname).map(f64::from);
    fn generate_mipmap(target: u32) -> () => |gl| gl.generate_mipmap(target);
    fn tex_storage_2d(target: u32, levels: i32, internalformat: u32, w: i32, h: i32) -> () => |gl| gl.tex_storage_2d(target, levels, internalformat, w, h);
    fn tex_storage_3d(target: u32, levels: i32, internalformat: u32, w: i32, h: i32, d: i32) -> () => |gl| gl.tex_storage_3d(target, levels, internalformat, w, h, d);
    fn copy_tex_image_2d(target: u32, level: i32, internalformat: u32, x: i32, y: i32, w: i32, h: i32, border: i32) -> () => |gl| gl.copy_tex_image_2d(target, level, internalformat, x, y, w, h, border);
    fn copy_tex_sub_image_2d(target: u32, level: i32, xoff: i32, yoff: i32, x: i32, y: i32, w: i32, h: i32) -> () => |gl| gl.copy_tex_sub_image_2d(target, level, xoff, yoff, x, y, w, h);
    fn copy_tex_sub_image_3d(target: u32, level: i32, xoff: i32, yoff: i32, zoff: i32, x: i32, y: i32, w: i32, h: i32) -> () => |gl| gl.copy_tex_sub_image_3d(target, level, xoff, yoff, zoff, x, y, w, h);
    [Upload] fn compressed_tex_image_2d(target: u32, level: i32, format: u32, w: i32, h: i32, border: i32, data: Uint8Array) -> () => |gl| gl.compressed_tex_image_2d(target, level, format, w, h, border, &data);
    [Upload] fn compressed_tex_sub_image_2d(target: u32, level: i32, x: i32, y: i32, w: i32, h: i32, format: u32, data: Uint8Array) -> () => |gl| gl.compressed_tex_sub_image_2d(target, level, x, y, w, h, format, &data);
    [Upload] fn compressed_tex_image_3d(target: u32, level: i32, format: u32, w: i32, h: i32, d: i32, border: i32, data: Uint8Array) -> () => |gl| gl.compressed_tex_image_3d(target, level, format, w, h, d, border, &data);
    [Upload] fn compressed_tex_sub_image_3d(target: u32, level: i32, x: i32, y: i32, z: i32, w: i32, h: i32, d: i32, format: u32, data: Uint8Array) -> () => |gl| gl.compressed_tex_sub_image_3d(target, level, x, y, z, w, h, d, format, &data);
    fn bind_sampler(unit: u32, sampler: u32) -> bool => |gl| gl.bind_sampler(unit, SamplerId(sampler));
    fn sampler_parameterf(sampler: u32, pname: u32, param: f64) -> () => |gl| gl.sampler_parameterf(SamplerId(sampler), pname, param as f32);
    fn sampler_parameteri(sampler: u32, pname: u32, param: i32) -> () => |gl| gl.sampler_parameteri(SamplerId(sampler), pname, param);
    fn get_sampler_parameter_i(sampler: u32, pname: u32) -> Option<i32> => |gl| gl.get_sampler_parameter_i(SamplerId(sampler), pname);
    fn get_sampler_parameter_f(sampler: u32, pname: u32) -> Option<f64> => |gl| gl.get_sampler_parameter_f(SamplerId(sampler), pname).map(f64::from);
    // --- shaders and programs
    fn attach_shader(program: u32, shader: u32) -> bool => |gl| gl.attach_shader(ProgramId(program), ShaderId(shader));
    fn detach_shader(program: u32, shader: u32) -> bool => |gl| gl.detach_shader(ProgramId(program), ShaderId(shader));
    fn shader_source(shader: u32, source: String) -> () => |gl| gl.shader_source(ShaderId(shader), &source);
    [Link] fn compile_shader(shader: u32) -> () => |gl| gl.compile_shader(ShaderId(shader));
    fn get_shader_source(shader: u32) -> Option<String> => |gl| gl.get_shader_source(ShaderId(shader));
    [Link] fn get_shader_info_log(shader: u32) -> Option<String> => |gl| gl.get_shader_info_log(ShaderId(shader));
    [Link] fn get_shader_parameter(shader: u32, pname: u32) -> Option<i32> => |gl| gl.get_shader_parameter(ShaderId(shader), pname);
    fn use_program(program: u32) -> bool => |gl| gl.use_program(ProgramId(program));
    fn validate_program(program: u32) -> () => |gl| gl.validate_program(ProgramId(program));
    [Link] fn get_program_info_log(program: u32) -> Option<String> => |gl| gl.get_program_info_log(ProgramId(program));
    [Link] fn get_program_parameter(program: u32, pname: u32) -> Option<i32> => |gl| gl.get_program_parameter(ProgramId(program), pname);
    fn bind_attrib_location(program: u32, index: u32, name: String) -> () => |gl| gl.bind_attrib_location(ProgramId(program), index, &name);
    fn get_attrib_location(program: u32, name: String) -> i32 => |gl| gl.get_attrib_location(ProgramId(program), &name);
    fn get_frag_data_location(program: u32, name: String) -> i32 => |gl| gl.get_frag_data_location(ProgramId(program), &name);
    fn get_uniform_location(program: u32, name: String) -> u32 => |gl| gl.get_uniform_location(ProgramId(program), &name);
    fn get_active_attrib(program: u32, index: u32) -> Option<ActiveInfoDto> => |gl| gl.get_active_attrib(ProgramId(program), index).map(Into::into);
    fn get_active_uniform(program: u32, index: u32) -> Option<ActiveInfoDto> => |gl| gl.get_active_uniform(ProgramId(program), index).map(Into::into);
    fn get_transform_feedback_varying(program: u32, index: u32) -> Option<ActiveInfoDto> => |gl| gl.get_transform_feedback_varying(ProgramId(program), index).map(Into::into);
    fn get_attached_shaders(program: u32) -> Option<Vec<u32>> => |gl| gl.get_attached_shaders(ProgramId(program));
    fn get_uniform(program: u32, location: u32) -> Option<ValuesDto> => |gl| gl.get_uniform(ProgramId(program), location).map(Into::into);
    fn uniformf(location: u32, n: u32, values: Float32Array) -> () => |gl| gl.uniformf(location, n as usize, &values);
    fn uniformi(location: u32, n: u32, values: Int32Array) -> () => |gl| gl.uniformi(location, n as usize, &values);
    fn uniformui(location: u32, n: u32, values: Uint32Array) -> () => |gl| gl.uniformui(location, n as usize, &values);
    fn uniform_matrix(location: u32, cols: u32, rows: u32, transpose: bool, values: Float32Array) -> () => |gl| gl.uniform_matrix(location, cols as usize, rows as usize, transpose, &values);
    fn get_uniform_block_index(program: u32, name: String) -> u32 => |gl| gl.get_uniform_block_index(ProgramId(program), &name);
    fn get_uniform_indices(program: u32, names: Vec<String>) -> Option<Vec<u32>> => |gl| gl.get_uniform_indices(ProgramId(program), &names);
    fn get_active_uniforms(program: u32, indices: Uint32Array, pname: u32) -> Option<Vec<i32>> => |gl| gl.get_active_uniforms(ProgramId(program), &indices, pname);
    fn get_active_uniform_block_parameter(program: u32, index: u32, pname: u32, n: u32) -> Option<Vec<i32>> => |gl| gl.get_active_uniform_block_parameter(ProgramId(program), index, pname, n as usize);
    fn get_active_uniform_block_name(program: u32, index: u32) -> Option<String> => |gl| gl.get_active_uniform_block_name(ProgramId(program), index);
    fn uniform_block_binding(program: u32, index: u32, binding: u32) -> () => |gl| gl.uniform_block_binding(ProgramId(program), index, binding);
    fn transform_feedback_varyings(program: u32, varyings: Vec<String>, mode: u32) -> () => |gl| gl.transform_feedback_varyings(ProgramId(program), &varyings, mode);
    // --- queries, syncs, transform feedback
    fn begin_query(target: u32, query: u32) -> bool => |gl| gl.begin_query(target, QueryId(query));
    fn end_query(target: u32) -> bool => |gl| gl.end_query(target);
    fn get_query(target: u32, pname: u32) -> Option<u32> => |gl| gl.get_query(target, pname);
    fn get_query_parameter(query: u32, pname: u32) -> Option<u32> => |gl| gl.get_query_parameter(QueryId(query), pname);
    fn fence_sync(condition: u32, flags: u32) -> u32 => |gl| gl.fence_sync(condition, flags);
    fn client_wait_sync(sync: u32, flags: u32, timeout: f64) -> u32 => |gl| gl.client_wait_sync(sync, flags, timeout.max(0.0) as u64);
    fn wait_sync(sync: u32, flags: u32, timeout: f64) -> () => |gl| gl.wait_sync(sync, flags, timeout as i64);
    fn get_sync_parameter(sync: u32, pname: u32) -> Option<i32> => |gl| gl.get_sync_parameter(sync, pname);
    fn bind_transform_feedback(target: u32, tf: u32) -> bool => |gl| gl.bind_transform_feedback(target, TransformFeedbackId(tf));
    fn begin_transform_feedback(mode: u32) -> bool => |gl| gl.begin_transform_feedback(mode);
    fn end_transform_feedback() -> bool => |gl| gl.end_transform_feedback();
    fn pause_transform_feedback() -> () => |gl| gl.pause_transform_feedback();
    fn resume_transform_feedback() -> () => |gl| gl.resume_transform_feedback();
}

/// One `tex[Sub]Image{2D,3D}` call (`TexUpload`): the entry point and its scalar arguments.
#[napi(object)]
pub struct TexUploadDto {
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
    #[napi(js_name = "type")]
    pub type_: u32,
    /// The context's `UNPACK_FLIP_Y_WEBGL` and `UNPACK_PREMULTIPLY_ALPHA_WEBGL`.
    pub flip_y: bool,
    pub premultiply: bool,
}

impl TexUploadDto {
    fn split(&self) -> (TexUpload, UnpackFlags) {
        (
            TexUpload {
                three_d: self.three_d,
                sub: self.sub,
                target: self.target,
                level: self.level,
                internalformat: self.internalformat,
                x: self.x,
                y: self.y,
                z: self.z,
                width: self.width,
                height: self.height,
                depth: self.depth,
                border: self.border,
                format: self.format,
                type_: self.type_,
            },
            UnpackFlags {
                flip_y: self.flip_y,
                premultiply: self.premultiply,
            },
        )
    }
}

/// One `compressedTex[Sub]Image{2D,3D}(…, imageSize, offset)` call from the unpack buffer.
#[napi(object)]
pub struct CompressedUploadDto {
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
    pub offset: f64,
}

/// An unpack-buffer offset from JS (`GLintptr`): an integer, so the cast is exact.
fn offset_of(v: f64) -> i64 {
    v as i64
}

#[napi]
impl WebGl2Binding {
    /// `tex[Sub]Image{2D,3D}` in its GLES form: `data` an `ArrayBufferView`'s bytes from its `srcOffset`, or
    /// `offset` into the `PIXEL_UNPACK_BUFFER`, or neither (`null`).
    #[napi]
    pub fn tex_upload(
        &self,
        upload: TexUploadDto,
        data: Option<Uint8Array>,
        offset: Option<f64>,
    ) -> Result<(), Code> {
        let (t, flags) = upload.split();
        crossing(&self.inner, Crossing::Upload, || {
            self.with(|gl| {
                let pixels = match (&offset, &data) {
                    (Some(o), _) => Pixels::Buffer(offset_of(*o)),
                    (None, Some(d)) => Pixels::Client(d),
                    (None, None) => Pixels::Zero,
                };
                gl.tex_upload(t, pixels, flags);
            })
        })
    }

    /// `tex[Sub]Image{2D,3D}` from a canvas or an `ImageData`: their RGBA8 pixels, `width × height`, copied from
    /// the other addon or JS. Straight alpha, or the canvas's own premultiplied bytes (`premultiplied`) for an
    /// upload with `UNPACK_PREMULTIPLY_ALPHA_WEBGL` set, taken as they are.
    #[napi]
    pub fn tex_upload_pixels(
        &self,
        upload: TexUploadDto,
        rgba: Uint8Array,
        width: u32,
        height: u32,
        premultiplied: bool,
    ) -> Result<(), Code> {
        let (t, flags) = upload.split();
        // A premultiplied source only where the upload multiplies alpha in (the JS layer's rule).
        let premultiplied = premultiplied && flags.premultiply;
        let r = crossing(&self.inner, Crossing::Upload, || {
            self.with(|gl| {
                let src = SourcePixels {
                    width,
                    height,
                    rgba: &rgba,
                    premultiplied,
                };
                gl.tex_upload_source(t, src, flags)
            })
        });
        // The pixels of an upload that went to GL (`upload_px` of `--profile`).
        if matches!(r, Ok(true)) {
            count(&self.inner, |e| {
                e.upload_px += u64::from(width) * u64::from(height);
            });
        }
        r.map(|_| ())
    }

    /// `tex[Sub]Image{2D,3D}` from a `BareImage`: its pixels from the session's image table, without a copy into
    /// JS, converted to sRGB when `convert` (`UNPACK_COLORSPACE_CONVERSION_WEBGL = BROWSER_DEFAULT_WEBGL`; `NONE`
    /// keeps its values). Returns whether the upload needs the ICC warning: `convert` with a description not
    /// equivalent to sRGB that is not converted; the JS layer then names the call site in `report_image_color`.
    #[napi]
    pub fn tex_upload_image(
        &self,
        upload: TexUploadDto,
        image_id: u32,
        convert: bool,
    ) -> Result<bool, Code> {
        let (t, flags) = upload.split();
        crossing(&self.inner, Crossing::Upload, || {
            self.in_session(|inner| {
                inner
                    .session
                    .enter(&[State::Configured], "a WebGL call")
                    .map_err(refused)?;
                let (pixels, warn) = inner
                    .session
                    .image_for_upload(image_id, convert)
                    .map_err(|e| coded(&e))?;
                let gl = inner.session.webgl().ok_or_else(|| {
                    coded(&PipelineError::usage(
                        "the session's WebGL context is gone (after finish or abort)",
                    ))
                })?;
                let PixelData::Rgba8(rgba) = &pixels.data;
                let src = SourcePixels {
                    width: pixels.width,
                    height: pixels.height,
                    rgba,
                    premultiplied: false,
                };
                // The warning only for pixels that went to GL (an upload refused before is not drawn).
                let uploaded = gl.tex_upload_source(t, src, flags);
                // The pixels of an upload that went to GL (`upload_px` of `--profile`).
                if uploaded && let Some(e) = inner.session.engine_times() {
                    e.upload_px += u64::from(pixels.width) * u64::from(pixels.height);
                }
                Ok(uploaded && warn)
            })
        })
    }

    /// The ICC warning of an upload `tex_upload_image` flagged, naming the scene call site.
    #[napi]
    pub fn report_image_color(&self, image_id: u32, call_site: String) -> Result<(), Code> {
        crossing(&self.inner, Crossing::Other, || {
            self.in_session(|inner| {
                inner
                    .session
                    .enter(&[State::Configured], "a WebGL call")
                    .map_err(refused)?;
                inner.session.report_image_color(image_id, &call_site);
                Ok(())
            })
        })
    }

    /// `f` on the session, a panic failing it (OX_INTERNAL), as the generated methods do.
    fn in_session<T>(
        &self,
        f: impl FnOnce(&mut SessionInner) -> Result<T, Code>,
    ) -> Result<T, Code> {
        install_panic_hook();
        let inner = &self.inner;
        let result = catch_panic(|| f(&mut inner.borrow_mut()));
        match result {
            Ok(r) => r,
            Err(e) => {
                let err = coded(&e);
                if let Ok(mut inner) = inner.try_borrow_mut() {
                    inner.session.fail(e);
                }
                Err(err)
            }
        }
    }

    /// `compressedTex[Sub]Image{2D,3D}` from the unpack buffer.
    #[napi]
    pub fn compressed_tex_upload_buffer(&self, upload: CompressedUploadDto) -> Result<(), Code> {
        let c = CompressedUpload {
            three_d: upload.three_d,
            sub: upload.sub,
            target: upload.target,
            level: upload.level,
            x: upload.x,
            y: upload.y,
            z: upload.z,
            width: upload.width,
            height: upload.height,
            depth: upload.depth,
            border: upload.border,
            format: upload.format,
            image_size: upload.image_size,
            offset: offset_of(upload.offset),
        };
        crossing(&self.inner, Crossing::Upload, || {
            self.with(|gl| gl.compressed_tex_upload_buffer(c))
        })
    }
}

#[napi]
impl WebGl2Binding {
    /// One `--gl-trace` line; an I/O failure of the trace file is `OX_IO`.
    #[napi]
    pub fn trace(&self, line: String) -> Result<(), Code> {
        crossing(&self.inner, Crossing::Other, || {
            self.with_result(|gl| gl.trace(&line))
        })
    }
}

/// Test builds only (feature `test-panic`): a panic inside a binding call, for the test that every `WebGl2Binding`
/// method runs in `catch_unwind`.
#[cfg(feature = "test-panic")]
#[napi]
impl WebGl2Binding {
    #[napi]
    pub fn test_panic(&self) -> Result<(), Code> {
        self.with(|_| panic!("test panic in a WebGL call (feature test-panic)"))
    }
}
