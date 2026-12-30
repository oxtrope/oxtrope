// The `getParameter` table of WebGL 2 (WebGL 1.0 §5.14.3 and WebGL 2.0 §3.7.2 tables): the JS type each pname
// returns. The binding reads the GL value through the native getter of that type.
import { CONTEXT_CONSTANTS as GL } from "./idl.ts";
import { KIND, type ObjectKind } from "./objects.ts";

export type ParamType =
  | { readonly t: "int" }
  | { readonly t: "uint" }
  | { readonly t: "enum" }
  | { readonly t: "float" }
  | { readonly t: "bool" }
  | { readonly t: "int64" }
  | { readonly t: "floats"; readonly n: number }
  | { readonly t: "ints"; readonly n: number }
  | { readonly t: "bools"; readonly n: number }
  | { readonly t: "object"; readonly kind: ObjectKind }
  | { readonly t: "formats" }
  | { readonly t: "string" };

const int = { t: "int" } as const;
const uint = { t: "uint" } as const;
const enm = { t: "enum" } as const;
const float = { t: "float" } as const;
const bool = { t: "bool" } as const;
const int64 = { t: "int64" } as const;
const floats = (n: number): ParamType => ({ t: "floats", n });
const ints = (n: number): ParamType => ({ t: "ints", n });
const object = (kind: ObjectKind): ParamType => ({ t: "object", kind });

/** The pnames of the context itself (no extension). `VERSION`, `VENDOR`, … and the `*_WEBGL` unpack states are
 * the binding's own, answered without GL. */
export const PARAMETERS = new Map<number, ParamType>([
  [GL.ACTIVE_TEXTURE, enm],
  [GL.ALIASED_LINE_WIDTH_RANGE, floats(2)],
  [GL.ALIASED_POINT_SIZE_RANGE, floats(2)],
  [GL.ALPHA_BITS, int],
  [GL.ARRAY_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.BLEND, bool],
  [GL.BLEND_COLOR, floats(4)],
  [GL.BLEND_DST_ALPHA, enm],
  [GL.BLEND_DST_RGB, enm],
  [GL.BLEND_EQUATION_ALPHA, enm],
  [GL.BLEND_EQUATION_RGB, enm],
  [GL.BLEND_SRC_ALPHA, enm],
  [GL.BLEND_SRC_RGB, enm],
  [GL.BLUE_BITS, int],
  [GL.COLOR_CLEAR_VALUE, floats(4)],
  [GL.COLOR_WRITEMASK, { t: "bools", n: 4 }],
  [GL.COMPRESSED_TEXTURE_FORMATS, { t: "formats" }],
  [GL.CULL_FACE, bool],
  [GL.CULL_FACE_MODE, enm],
  [GL.CURRENT_PROGRAM, object(KIND.Program)],
  [GL.DEPTH_BITS, int],
  [GL.DEPTH_CLEAR_VALUE, float],
  [GL.DEPTH_FUNC, enm],
  [GL.DEPTH_RANGE, floats(2)],
  [GL.DEPTH_TEST, bool],
  [GL.DEPTH_WRITEMASK, bool],
  [GL.DITHER, bool],
  [GL.ELEMENT_ARRAY_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.FRAMEBUFFER_BINDING, object(KIND.Framebuffer)],
  [GL.FRONT_FACE, enm],
  [GL.GENERATE_MIPMAP_HINT, enm],
  [GL.GREEN_BITS, int],
  [GL.IMPLEMENTATION_COLOR_READ_FORMAT, enm],
  [GL.IMPLEMENTATION_COLOR_READ_TYPE, enm],
  [GL.LINE_WIDTH, float],
  [GL.MAX_COMBINED_TEXTURE_IMAGE_UNITS, int],
  [GL.MAX_CUBE_MAP_TEXTURE_SIZE, int],
  [GL.MAX_FRAGMENT_UNIFORM_VECTORS, int],
  [GL.MAX_RENDERBUFFER_SIZE, int],
  [GL.MAX_TEXTURE_IMAGE_UNITS, int],
  [GL.MAX_TEXTURE_SIZE, int],
  [GL.MAX_VARYING_VECTORS, int],
  [GL.MAX_VERTEX_ATTRIBS, int],
  [GL.MAX_VERTEX_TEXTURE_IMAGE_UNITS, int],
  [GL.MAX_VERTEX_UNIFORM_VECTORS, int],
  [GL.MAX_VIEWPORT_DIMS, ints(2)],
  [GL.PACK_ALIGNMENT, int],
  [GL.POLYGON_OFFSET_FACTOR, float],
  [GL.POLYGON_OFFSET_FILL, bool],
  [GL.POLYGON_OFFSET_UNITS, float],
  [GL.RED_BITS, int],
  [GL.RENDERBUFFER_BINDING, object(KIND.Renderbuffer)],
  [GL.SAMPLE_ALPHA_TO_COVERAGE, bool],
  [GL.SAMPLE_BUFFERS, int],
  [GL.SAMPLE_COVERAGE, bool],
  [GL.SAMPLE_COVERAGE_INVERT, bool],
  [GL.SAMPLE_COVERAGE_VALUE, float],
  [GL.SAMPLES, int],
  [GL.SCISSOR_BOX, ints(4)],
  [GL.SCISSOR_TEST, bool],
  [GL.STENCIL_BACK_FAIL, enm],
  [GL.STENCIL_BACK_FUNC, enm],
  [GL.STENCIL_BACK_PASS_DEPTH_FAIL, enm],
  [GL.STENCIL_BACK_PASS_DEPTH_PASS, enm],
  [GL.STENCIL_BACK_REF, int],
  [GL.STENCIL_BACK_VALUE_MASK, uint],
  [GL.STENCIL_BACK_WRITEMASK, uint],
  [GL.STENCIL_BITS, int],
  [GL.STENCIL_CLEAR_VALUE, int],
  [GL.STENCIL_FAIL, enm],
  [GL.STENCIL_FUNC, enm],
  [GL.STENCIL_PASS_DEPTH_FAIL, enm],
  [GL.STENCIL_PASS_DEPTH_PASS, enm],
  [GL.STENCIL_REF, int],
  [GL.STENCIL_TEST, bool],
  [GL.STENCIL_VALUE_MASK, uint],
  [GL.STENCIL_WRITEMASK, uint],
  [GL.SUBPIXEL_BITS, int],
  [GL.TEXTURE_BINDING_2D, object(KIND.Texture)],
  [GL.TEXTURE_BINDING_CUBE_MAP, object(KIND.Texture)],
  [GL.UNPACK_ALIGNMENT, int],
  [GL.VIEWPORT, ints(4)],
  // WebGL 2
  [GL.COPY_READ_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.COPY_WRITE_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.DRAW_FRAMEBUFFER_BINDING, object(KIND.Framebuffer)],
  [GL.FRAGMENT_SHADER_DERIVATIVE_HINT, enm],
  [GL.MAX_3D_TEXTURE_SIZE, int],
  [GL.MAX_ARRAY_TEXTURE_LAYERS, int],
  [GL.MAX_COLOR_ATTACHMENTS, int],
  [GL.MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS, int64],
  [GL.MAX_COMBINED_UNIFORM_BLOCKS, int],
  [GL.MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS, int64],
  [GL.MAX_DRAW_BUFFERS, int],
  [GL.MAX_ELEMENT_INDEX, int64],
  [GL.MAX_ELEMENTS_INDICES, int],
  [GL.MAX_ELEMENTS_VERTICES, int],
  [GL.MAX_FRAGMENT_INPUT_COMPONENTS, int],
  [GL.MAX_FRAGMENT_UNIFORM_BLOCKS, int],
  [GL.MAX_FRAGMENT_UNIFORM_COMPONENTS, int],
  [GL.MAX_PROGRAM_TEXEL_OFFSET, int],
  [GL.MAX_SAMPLES, int],
  [GL.MAX_SERVER_WAIT_TIMEOUT, int64],
  [GL.MAX_TEXTURE_LOD_BIAS, float],
  [GL.MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS, int],
  [GL.MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS, int],
  [GL.MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS, int],
  [GL.MAX_UNIFORM_BLOCK_SIZE, int64],
  [GL.MAX_UNIFORM_BUFFER_BINDINGS, int],
  [GL.MAX_VARYING_COMPONENTS, int],
  [GL.MAX_VERTEX_OUTPUT_COMPONENTS, int],
  [GL.MAX_VERTEX_UNIFORM_BLOCKS, int],
  [GL.MAX_VERTEX_UNIFORM_COMPONENTS, int],
  [GL.MIN_PROGRAM_TEXEL_OFFSET, int],
  [GL.PACK_ROW_LENGTH, int],
  [GL.PACK_SKIP_PIXELS, int],
  [GL.PACK_SKIP_ROWS, int],
  [GL.PIXEL_PACK_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.PIXEL_UNPACK_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.RASTERIZER_DISCARD, bool],
  [GL.READ_BUFFER, enm],
  [GL.READ_FRAMEBUFFER_BINDING, object(KIND.Framebuffer)],
  [GL.SAMPLER_BINDING, object(KIND.Sampler)],
  [GL.TEXTURE_BINDING_2D_ARRAY, object(KIND.Texture)],
  [GL.TEXTURE_BINDING_3D, object(KIND.Texture)],
  [GL.TRANSFORM_FEEDBACK_ACTIVE, bool],
  [GL.TRANSFORM_FEEDBACK_BINDING, object(KIND.TransformFeedback)],
  [GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.TRANSFORM_FEEDBACK_PAUSED, bool],
  [GL.UNIFORM_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.UNIFORM_BUFFER_OFFSET_ALIGNMENT, int],
  [GL.UNPACK_IMAGE_HEIGHT, int],
  [GL.UNPACK_ROW_LENGTH, int],
  [GL.UNPACK_SKIP_IMAGES, int],
  [GL.UNPACK_SKIP_PIXELS, int],
  [GL.UNPACK_SKIP_ROWS, int],
  [GL.VERTEX_ARRAY_BINDING, object(KIND.VertexArray)],
]);

/** The pnames an extension adds, valid once `getExtension` enabled it. */
export const EXTENSION_PARAMETERS: Readonly<Record<string, ReadonlyMap<number, ParamType>>> = {
  EXT_texture_filter_anisotropic: new Map([[0x84ff /* MAX_TEXTURE_MAX_ANISOTROPY_EXT */, float]]),
  WEBGL_clip_cull_distance: new Map<number, ParamType>([
    // CLIP_DISTANCE0..7_WEBGL: the `enable` caps, read as booleans.
    ...Array.from({ length: 8 }, (_, i): [number, ParamType] => [0x3000 + i, bool]),
    [0x0d32 /* MAX_CLIP_DISTANCES_WEBGL */, int],
    [0x82f9 /* MAX_CULL_DISTANCES_WEBGL */, int],
    [0x82fa /* MAX_COMBINED_CLIP_AND_CULL_DISTANCES_WEBGL */, int],
  ]),
  EXT_clip_control: new Map([
    [0x935c /* CLIP_ORIGIN_EXT */, enm],
    [0x935d /* CLIP_DEPTH_MODE_EXT */, enm],
  ]),
};

/** `getIndexedParameter` targets (WebGL 2.0 §3.7.2). */
export const INDEXED_PARAMETERS = new Map<number, ParamType>([
  [GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.TRANSFORM_FEEDBACK_BUFFER_SIZE, int64],
  [GL.TRANSFORM_FEEDBACK_BUFFER_START, int64],
  [GL.UNIFORM_BUFFER_BINDING, object(KIND.Buffer)],
  [GL.UNIFORM_BUFFER_SIZE, int64],
  [GL.UNIFORM_BUFFER_START, int64],
]);
