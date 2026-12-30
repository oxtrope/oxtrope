// The compositor kernel: one thread per output pixel, a threadgroup per tile of pixels; each tile
// composites only the layers whose bounds touch it. Composition in sRGB premultiplied, per the
// Compositing and Blending spec.
#include <metal_stdlib>
using namespace metal;

// oxtrope_core::CompositeLayer, #[repr(C)]: 148 bytes, 4-byte aligned.
struct CompositeLayer {
    uint kind;
    uint shot_idx;
    uint group;
    uint tex_idx_0;
    uint tex_idx_1;
    packed_float4 dst_rect;
    packed_float4 src_uv;
    packed_float4 color;
    float box_transform[6];
    float transform[6];
    uint mask_tex_idx;
    uint blend;
    uint clip_first;
    uint clip_count;
    uint flags;
    float box_w[3];       // the projective row of box_transform
};
static_assert(sizeof(CompositeLayer) == 148, "layout of oxtrope_core::CompositeLayer");

// oxtrope_core::CompositeClip, #[repr(C)]: 48 bytes, 4-byte aligned.
struct CompositeClip {
    float transform[6];
    float size[2];
    float radius;
    float w[3];           // the projective row of transform
};
static_assert(sizeof(CompositeClip) == 48, "layout of oxtrope_core::CompositeClip");

// Mirrors of the structs in src/macos/mod.rs. A panel: a `<Shot>` (isolated) or a run of layers
// outside one (not isolated: the identity transform, its layers straight into the frame
// accumulator). A `<Shot>` blends into the frame with `blend` (normal for a panel that is not
// isolated).
struct Shot { float x; float y; float scale; float opacity; uint isolated; uint blend; };
// A compositor group and what its close applies: its colour matrices (`matrices[matrix_first ..][..
// matrix_count]`), its mask (an intermediate texture over `mask_rect`, normalized shot space;
// NO_MASK = none), opacity, blend.
struct Group {
    uint parent;
    float opacity;
    uint blend;
    uint matrix_first;
    uint matrix_count;
    uint mask_tex;
    uint mask_mode;       // MASK_LUMA | MASK_OUT
    float mask_rect[4];
};
static_assert(sizeof(Group) == 44, "layout of KGroup in src/effects.rs");
struct Params {
    uint n_layers;
    uint n_shots;
    uint width;           // the pixels this pass writes: a window of the frame
    uint height;
    uint frame_w;         // the frame in output px (normalized positions are of it)
    uint frame_h;
    int origin_x;         // the window's first pixel in the frame (shot px; may lie outside it)
    int origin_y;
    uint unbounded;       // a texture of a subtree: its one panel is not cut to the frame
    uint opaque;          // the accumulator starts at (0,0,0,1)
    uint premultiplied;   // OutputTarget::Bgra8 { premultiplied }
    uint n_textures;      // the stage textures follow the others in the argument buffer
    uint n_stages;        // then two plane textures (Y, CbCr) per clip frame
    uint tile_w;          // threads of a threadgroup: tile_w × tile_h ≤ TILE_MAX
    uint tile_h;
    uint bins_x;          // bins per row: a bin is BIN_TILES × BIN_TILES tiles (src/bins.rs)
};
constant uint BIN_TILES = 8;
// The grade of one stage frame (GradeParams), one per entry of the frame's stages.
struct StageGrade {
    float saturate;
    float contrast;
    float vignette;
    float lift;
    float lift_r;
    float lift_g;
    float lift_b;
    uint graded;          // 0: the frame has no grade (step 1 only)
};
static_assert(sizeof(StageGrade) == 32, "layout of StageGrade in src/macos/mod.rs");
// One layer of a bin's list (src/bins.rs) with what a tile tests it by, its dst_rect, shot and the
// tiles of the bin it may be painted in (bit 8 · y + x, the low word first), so the test waits on no load but the entry's own (32 bytes: aligned loads). In device memory: each
// thread of a SIMD-group reads a different one, which the constant address space serves one at a
// time.
struct BinEntry {
    float4 rect;
    uint shot;
    uint layer;
    uint tiles[2];
};
static_assert(sizeof(BinEntry) == 32, "layout of BinEntry in src/bins.rs");
// One texture of the argument buffer: its MTLResourceID (Metal 3, tier 2 argument buffers).
struct Tex { texture2d<float> t; };

constant uint STAGE_3D = 0;
constant uint VIDEO_YUV = 1;
constant uint RGBA = 2;
constant uint SOLID_RECT = 3;
constant uint BACKDROP = 4;
// oxtrope_core::Blend::code.
constant uint BLEND_NORMAL = 0;
constant uint BLEND_SCREEN = 1;
constant uint BLEND_MULTIPLY = 2;
constant uint BLEND_OVERLAY = 3;
constant uint BLEND_DARKEN = 4;
constant uint BLEND_LIGHTEN = 5;
constant uint BLEND_COLOR_DODGE = 6;
constant uint BLEND_COLOR_BURN = 7;
constant uint BLEND_HARD_LIGHT = 8;
constant uint BLEND_SOFT_LIGHT = 9;
constant uint BLEND_DIFFERENCE = 10;
constant uint BLEND_EXCLUSION = 11;
constant uint BLEND_HUE = 12;
constant uint BLEND_SATURATION = 13;
constant uint BLEND_COLOR = 14;
constant uint BLEND_LUMINOSITY = 15;
constant uint NO_MASK = 0xffffffffu;
constant uint FLAG_BT601 = 1u << 0;
constant uint FLAG_FULL_RANGE = 1u << 1;
constant uint FLAG_CHROMA_CENTER = 1u << 2;
constant uint FLAG_NEAREST = 1u << 3;
constant uint FLAG_TEN_BIT = 1u << 4;
constant uint FLAG_UV_REPEAT = 1u << 5;
constant uint FLAG_BOX_AA = 1u << 6;
// A mask's mode (Group.mask_mode, a Backdrop layer's flags): its luma, not its alpha; × (1 − m).
constant uint MASK_LUMA = 1u << 7;
constant uint MASK_OUT = 1u << 8;
// The layer's box or a clip of its stack is projective.
constant uint FLAG_PERSPECTIVE = 1u << 9;
// Whether the frame has a layer with FLAG_BOX_AA: without one, the pipeline is compiled without the
// AA path, so a frame of unturned layers costs what it cost before.
constant bool BOX_AA [[function_constant(0)]];
// Whether a tile composites only the layers whose bounds touch it: always, except in the tests'
// reference pipeline, which composites every layer at every pixel and must give the same bytes.
constant bool CULL [[function_constant(1)]];
// Whether the frame has a layer with a mode other than normal and screen, or a group or shot with
// a mode other than normal: without one, the pipeline is compiled without the other modes, so such a
// frame does not pay for them.
constant bool BLENDS [[function_constant(2)]];
// Whether composite_nv12 writes x420 (P010: 10-bit codes in 16-bit samples) instead of 420v; a
// specialization of its own, so the 420v write is unchanged.
constant bool TEN_BIT [[function_constant(3)]];
// Whether the frame has a group colour matrix, a mask or a backdrop blur: without one, the pipeline
// is compiled without those paths.
constant bool EFFECTS [[function_constant(4)]];
// Whether the pass has a layer with FLAG_PERSPECTIVE: without one, the pipeline is compiled without
// the projective paths, so a frame without perspective does not pay for them. Even with them, a layer
// without the flag takes the affine paths, so its bytes are the same in both pipelines.
constant bool PERSPECTIVE [[function_constant(5)]];
// Accumulators: [0] the shot, [1..] the open compositor groups (MAX_GROUP_DEPTH in input.rs).
constant uint MAX_LEVELS = 16;

constexpr sampler LINEAR_CLAMP(coord::normalized, filter::linear, address::clamp_to_edge);
constexpr sampler NEAREST_CLAMP(coord::normalized, filter::nearest, address::clamp_to_edge);
constexpr sampler LINEAR_REPEAT(coord::normalized, filter::linear, address::repeat);
constexpr sampler NEAREST_REPEAT(coord::normalized, filter::nearest, address::repeat);
constexpr sampler LINEAR_ZERO(coord::normalized, filter::linear, address::clamp_to_zero);

// source-over, premultiplied.
static float4 over(float4 src, float4 dst) { return src + dst * (1.0 - src.a); }

// screen, premultiplied: cs·(1−αb) + cb·(1−αs) + αs·αb·B(Cb, Cs) with B = Cb + Cs − Cb·Cs
// reduces to cs + cb − cs·cb for every channel, alpha included.
static float4 screen(float4 src, float4 dst) { return src + dst - src * dst; }

// The colour of a premultiplied pixel: c / α within [0, 1]; 0 where α is 0 (the colour of a fully
// transparent pixel is Oxtrope's choice: the spec leaves it undefined, and the term it enters is
// multiplied by that α).
static float3 unpremultiplied(float4 c) {
    return c.a > 0.0 ? saturate(c.rgb / c.a) : float3(0.0);
}

// B(Cb, Cs) of the separable modes (Compositing and Blending Level 1), per channel.
static float3 hard_light(float3 cb, float3 cs) {
    float3 m = cb * (2.0 * cs);
    float3 s2 = 2.0 * cs - 1.0;
    float3 sc = cb + s2 - cb * s2;
    return select(sc, m, cs <= 0.5);
}

static float3 separable(uint mode, float3 cb, float3 cs) {
    switch (mode) {
        case BLEND_MULTIPLY: return cb * cs;
        case BLEND_SCREEN: return cb + cs - cb * cs;
        case BLEND_OVERLAY: return hard_light(cs, cb);
        case BLEND_DARKEN: return min(cb, cs);
        case BLEND_LIGHTEN: return max(cb, cs);
        case BLEND_COLOR_DODGE: {
            float3 d = select(min(1.0, cb / max(1.0 - cs, 1e-30)), float3(1.0), cs >= 1.0);
            return select(d, float3(0.0), cb == 0.0);
        }
        case BLEND_COLOR_BURN: {
            float3 b = select(1.0 - min(1.0, (1.0 - cb) / max(cs, 1e-30)), float3(0.0), cs == 0.0);
            return select(b, float3(1.0), cb >= 1.0);
        }
        case BLEND_HARD_LIGHT: return hard_light(cb, cs);
        case BLEND_SOFT_LIGHT: {
            float3 d = select(sqrt(cb), ((16.0 * cb - 12.0) * cb + 4.0) * cb, cb <= 0.25);
            float3 lo = cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb);
            float3 hi = cb + (2.0 * cs - 1.0) * (d - cb);
            return select(hi, lo, cs <= 0.5);
        }
        case BLEND_DIFFERENCE: return abs(cb - cs);
        default: return cb + cs - 2.0 * cb * cs;  // BLEND_EXCLUSION
    }
}

// The non-separable modes' helpers (Compositing and Blending Level 1).
static float lum(float3 c) { return dot(c, float3(0.3, 0.59, 0.11)); }

static float3 clip_color(float3 c) {
    float l = lum(c);
    float n = min(c.r, min(c.g, c.b));
    float x = max(c.r, max(c.g, c.b));
    // l lies between n and x, so each divisor is positive where its branch runs (f32 rounding
    // of l aside, which the guards keep from dividing by 0).
    if (n < 0.0 && l - n > 0.0) {
        c = l + (c - l) * l / (l - n);
    }
    if (x > 1.0 && x - l > 0.0) {
        c = l + (c - l) * (1.0 - l) / (x - l);
    }
    return c;
}

static float3 set_lum(float3 c, float l) { return clip_color(c + (l - lum(c))); }

static float sat(float3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }

// SetSat: the largest channel becomes s, the smallest 0, the middle one in proportion; all 0 when
// the channels are equal.
static float3 set_sat(float3 c, float s) {
    float n = min(c.r, min(c.g, c.b));
    float x = max(c.r, max(c.g, c.b));
    return x > n ? (c - n) * s / (x - n) : float3(0.0);
}

// src blended with `mode` over dst, premultiplied: normal is source-over; the other modes are co =
// cs·(1 − αb) + cb·(1 − αs) + αs·αb·B(Cb, Cs), αo = αs + αb·(1 − αs). Where αs = 0 (a layer outside
// its bounds, which the tiles skip) every mode gives dst exactly.
static float4 blend(uint mode, float4 src, float4 dst) {
    if (mode == BLEND_NORMAL) {
        return over(src, dst);
    }
    if (!BLENDS || mode == BLEND_SCREEN) {
        return screen(src, dst);
    }
    float3 cs = unpremultiplied(src);
    float3 cb = unpremultiplied(dst);
    float3 b;
    switch (mode) {
        case BLEND_HUE: b = set_lum(set_sat(cs, sat(cb)), lum(cb)); break;
        case BLEND_SATURATION: b = set_lum(set_sat(cb, sat(cs)), lum(cb)); break;
        case BLEND_COLOR: b = set_lum(cs, lum(cb)); break;
        case BLEND_LUMINOSITY: b = set_lum(cb, lum(cs)); break;
        default: b = separable(mode, cb, cs);
    }
    float3 rgb = src.rgb * (1.0 - dst.a) + dst.rgb * (1.0 - src.a) + (src.a * dst.a) * b;
    return float4(rgb, src.a + dst.a - src.a * dst.a);
}

// A group colour matrix: 4×5, rows R, G, B, A, columns R, G, B, A, 1, on the straight colour (0
// where α is 0), each result clamped to [0, 1], then premultiplied; a pixel of α 0 stays
// transparent.
static float4 color_matrix(const constant float* m, float4 c) {
    if (!(c.a > 0.0)) {
        return float4(0.0);
    }
    float4 u = float4(saturate(c.rgb / c.a), c.a);
    float4 o = saturate(float4(dot(float4(m[0], m[1], m[2], m[3]), u) + m[4],
                               dot(float4(m[5], m[6], m[7], m[8]), u) + m[9],
                               dot(float4(m[10], m[11], m[12], m[13]), u) + m[14],
                               dot(float4(m[15], m[16], m[17], m[18]), u) + m[19]));
    return float4(o.rgb * o.a, o.a);
}

// A mask's coverage at shot-space position uvs: its texture over `rect` (0 outside), its alpha or
// its luma (BT.709 weights on the premultiplied sRGB colour), × (1 − m) for destination-out.
static float mask_value(texture2d<float> t, float4 rect, uint mode, float2 uvs) {
    float4 c = t.sample(LINEAR_ZERO, (uvs - rect.xy) / (rect.zw - rect.xy), level(0));
    float m = (mode & MASK_LUMA) != 0 ? dot(c.rgb, float3(0.2126, 0.7152, 0.0722)) : c.a;
    m = saturate(m);
    return (mode & MASK_OUT) != 0 ? 1.0 - m : m;
}

// CSS matrix(a, b, c, d, e, f) applied to p.
static float2 affine(const constant float* m, float2 p) {
    return float2(m[0] * p.x + m[2] * p.y + m[4], m[1] * p.x + m[3] * p.y + m[5]);
}

// Coverage of a clip's rounded rectangle at p (shot px), 1 output px of AA. The signed distance d
// to the rectangle is taken in box px, at b = the clip transform of p; divided by the length of its
// gradient in shot px (the box px per shot px along the distance's direction: the clip transform
// may rotate, skew and scale) it is the distance in shot px, times the shot scale in output px.
// `proj` (PERSPECTIVE): the clip's row w divides b, the gradient is the projective map's at p, and
// where w ≤ 0 (the clip's plane behind the viewer) the coverage is 0.
static float clip_coverage(constant CompositeClip& C, float2 p, float scale, bool proj) {
    float2 b = affine(C.transform, p);
    float cw = 1.0;
    if (PERSPECTIVE && proj) {
        cw = C.w[0] * p.x + C.w[1] * p.y + C.w[2];
        if (!(cw > 0.0)) {
            return 0.0;
        }
        b /= cw;
    }
    float2 h = float2(C.size[0], C.size[1]) * 0.5;
    float r = min(C.radius, min(h.x, h.y));
    float2 s = b - h;
    float2 q = abs(s) - (h - r);
    float d;
    float2 g;  // the gradient of d in box px
    if (q.x > 0.0 && q.y > 0.0) {
        float l = length(q);
        d = l - r;
        g = q / l;
    } else {
        d = max(q.x, q.y) - r;
        g = q.x > q.y ? float2(1.0, 0.0) : float2(0.0, 1.0);
    }
    g = select(-g, g, s >= 0.0);
    // d(b)/d(p): rows (a, c) and (b, d) of the matrix.
    float2 gp = g.x * float2(C.transform[0], C.transform[2]) + g.y * float2(C.transform[1], C.transform[3]);
    if (PERSPECTIVE && proj) {
        // d(b)/d(p) = (T − b ⊗ (w0, w1)) / w.
        gp = (gp - dot(g, b) * float2(C.w[0], C.w[1])) / cw;
    }
    return saturate(0.5 - d * scale / max(length(gp), 1e-12));
}

static float4 sample_tex(constant Tex* texs, uint idx, float2 uv, bool nearest, bool repeat) {
    texture2d<float> t = texs[idx].t;
    if (repeat) {
        return nearest ? t.sample(NEAREST_REPEAT, uv, level(0)) : t.sample(LINEAR_REPEAT, uv, level(0));
    }
    return nearest ? t.sample(NEAREST_CLAMP, uv, level(0)) : t.sample(LINEAR_CLAMP, uv, level(0));
}

// A smoothed sample of `src_uv` per axis. An axis the cutout lies inside the source on samples only
// the source texels covering the cutout: without `repeat` the position is clamped to their centers;
// with `repeat` (the position already wrapped within the cutout) the bilinear footprint wraps within
// them, as a whole source wraps. An axis a repeating cutout spans whole or reaches past on wraps
// over the whole source. Inside/whole are judged with DOM's 1e-6 px tolerance, or the f32 rounding
// of `src_uv` in px (size · 2⁻²²) where that is larger.
static float4 sample_smooth(texture2d<float> t, float4 suv, float2 uv, bool repeat) {
    float2 size = float2(t.get_width(), t.get_height());
    float2 lo = min(suv.xy, suv.zw) * size;
    float2 hi = max(suv.xy, suv.zw) * size;
    float2 eps = max(float2(1e-6), size * 0x1p-22);
    bool2 inside = lo >= -eps && hi <= size + eps;
    bool2 whole = lo <= eps && hi >= size - eps;
    // The covering texels [i0, i1); a cutout within one texel samples that texel.
    float2 i0 = max(floor(lo + eps), 0.0);
    float2 i1 = min(ceil(hi - eps), size);
    bool2 narrow = i1 <= i0;
    i1 = select(i1, min(i0 + 1.0, size), narrow);
    i0 = select(i0, i1 - 1.0, narrow);
    bool2 over_source = repeat && (!inside || whole);
    i0 = select(i0, float2(0.0), over_source);
    i1 = select(i1, size, over_source);
    float2 p = uv * size;
    if (!repeat) {
        return t.sample(LINEAR_CLAMP, clamp(p, i0 + 0.5, i1 - 0.5) / size, level(0));
    }
    if (all(over_source)) {
        return t.sample(LINEAR_REPEAT, uv, level(0));
    }
    // Bilinear by hand, texel indices wrapped modulo [i0, i1).
    float2 q = p - 0.5;
    float2 f = floor(q);
    float2 w = q - f;
    float2 n = i1 - i0;
    float2 c0 = i0 + (f - i0 - n * floor((f - i0) / n));
    c0 = clamp(c0, i0, i1 - 1.0);  // f32 rounding of the modulo
    float2 c1 = select(c0 + 1.0, i0, c0 + 1.0 >= i1);
    uint2 a = uint2(c0);
    uint2 b = uint2(c1);
    float4 top = mix(t.read(uint2(a.x, a.y)), t.read(uint2(b.x, a.y)), w.x);
    float4 bottom = mix(t.read(uint2(a.x, b.y)), t.read(uint2(b.x, b.y)), w.x);
    return mix(top, bottom, w.y);
}

// Steps 2–4 of the Final Stage Pass on the premultiplied stage sample c at position t in the
// stage's box (top-left origin, [0, 1)²).
static float4 grade(constant StageGrade& G, float4 c, float2 t) {
    if (G.graded == 0) {
        return c;
    }
    // 2. Vignette: ellipse farthest-corner, transparent at 45 %, black at v at 100 %.
    float r = M_SQRT2_F * length(t - 0.5);
    float av = G.vignette * saturate((r - 0.45) / 0.55);
    c = over(float4(0.0, 0.0, 0.0, av), c);
    // 3. Lift: screen of the lift color at opacity l.
    c = screen(float4(G.lift * float3(G.lift_r, G.lift_g, G.lift_b), G.lift), c);
    // 4. saturate(s) → contrast(c) on the unpremultiplied color, each clamped to [0, 1].
    if (c.a > 0.0) {
        float3 u = min(c.rgb / c.a, 1.0);
        float l = dot(u, float3(0.213, 0.715, 0.072));
        u = saturate(l + G.saturate * (u - l));
        u = saturate((u - 0.5) * G.contrast + 0.5);
        c.rgb = u * c.a;
    }
    return c;
}

// A clip frame's color at uv (`VideoYuv`): Y and CbCr sampled bilinearly, the CbCr plane at the
// chroma location of the clip (Left: each chroma sample sits on the first of its two luma columns,
// so the chroma position is shifted by a quarter of a chroma sample; Center: on the pair's centre),
// then BT.709 or BT.601 YCbCr → R'G'B' (ITU-R BT.709-6 §3, BT.601-7 §2.5) from video or full range,
// 8-bit (`420v`) or 10-bit in 16-bit samples (`x420`). The result is opaque, the R'G'B' values taken
// as sRGB-encoded with no transfer conversion.
static float4 video_color(texture2d<float> luma, texture2d<float> chroma, float2 uv, uint flags) {
    float2 ysize = float2(luma.get_width(), luma.get_height());
    float2 csize = float2(chroma.get_width(), chroma.get_height());
    float2 c = uv * ysize * 0.5;
    if ((flags & FLAG_CHROMA_CENTER) == 0) {
        c.x += 0.25;
    }
    float y = luma.sample(LINEAR_CLAMP, uv, level(0)).r;
    float2 cbcr = chroma.sample(LINEAR_CLAMP, c / csize, level(0)).rg;
    // The sample codes: 8-bit values in [0, 255], or 10-bit values in [0, 1023] (the high bits of
    // each 16-bit sample).
    bool ten = (flags & FLAG_TEN_BIT) != 0;
    float scale = ten ? 65535.0 / 64.0 : 255.0;
    float max_code = ten ? 1023.0 : 255.0;
    float unit = ten ? 4.0 : 1.0;
    y *= scale;
    cbcr *= scale;
    float e_y;
    float2 e_c;
    if ((flags & FLAG_FULL_RANGE) != 0) {
        e_y = y / max_code;
        e_c = (cbcr - 128.0 * unit) / max_code;
    } else {
        e_y = (y - 16.0 * unit) / (219.0 * unit);
        e_c = (cbcr - 128.0 * unit) / (224.0 * unit);
    }
    // E'R = E'Y + 2(1 − Kr)·E'Cr, E'B = E'Y + 2(1 − Kb)·E'Cb, E'G from E'Y = Kr·R + Kg·G + Kb·B.
    float kr = (flags & FLAG_BT601) != 0 ? 0.299 : 0.2126;
    float kb = (flags & FLAG_BT601) != 0 ? 0.114 : 0.0722;
    float kg = 1.0 - kr - kb;
    float r = e_y + 2.0 * (1.0 - kr) * e_c.y;
    float b = e_y + 2.0 * (1.0 - kb) * e_c.x;
    float g = (e_y - kr * r - kb * b) / kg;
    return float4(saturate(float3(r, g, b)), 1.0);
}

// The premultiplied color of layer L at shot-space position uvs (p = the same in shot px, size =
// the frame in px).
// A `Backdrop` layer (EFFECTS) returns its texture × its weight and the weight in `weight`: inside
// its area the accumulator is replaced by its color by that weight (composite_layer).
static float4 layer_color(constant CompositeLayer& L, float2 uvs, float2 p, float scale, float2 size,
                          constant Tex* texs, constant CompositeClip* clips,
                          constant StageGrade* grades, uint n_textures, uint n_stages,
                          thread float& weight) {
    float4 dst = float4(L.dst_rect);
    float2 ext = dst.zw - dst.xy;
    float2 rel = (uvs - dst.xy) / ext;
    const constant float* m = L.box_transform;
    bool proj = PERSPECTIVE && (L.flags & FLAG_PERSPECTIVE) != 0;
    // The position in the layer's box (rotated, skewed or mirrored by its group matrix).
    float2 bx;
    float cover = 1.0;
    if (!BOX_AA || (L.flags & FLAG_BOX_AA) == 0) {
        // The box's edges are axis-aligned (dst_rect itself, a mirror, a quarter turn): hard edges.
        if (!(all(rel >= 0.0) && all(rel < 1.0))) {  // NaN-safe
            return float4(0.0);
        }
        bx = affine(m, rel);
        if (!(all(bx >= 0.0) && all(bx < 1.0))) {
            return float4(0.0);
        }
    } else {
        // A turned box: 1 output px of AA on its edges, as a clip with radius 0. Its fringe reaches
        // 0.5 output px past dst_rect.
        float2 dpx = ext * size * scale;  // dst_rect in output px
        float2 f = 0.5 / dpx;
        if (!(all(rel >= -f) && all(rel < 1.0 + f))) {
            return float4(0.0);
        }
        bx = affine(m, rel);
        // Rows of d(bx)/d(output px): the distance past each pair of edges in output px.
        float2 g0 = float2(m[0], m[2]) / dpx;
        float2 g1 = float2(m[1], m[3]) / dpx;
        if (proj) {
            // A projective box: bx = (affine part) / w, drawn only where w > 0 (the plane in front
            // of the viewer); each pixel's own inverse map, so the sampling is perspective-correct.
            // Its Jacobian rows: (M − bx ⊗ (w0, w1)) / w.
            float w = L.box_w[0] * rel.x + L.box_w[1] * rel.y + L.box_w[2];
            if (!(w > 0.0)) {
                return float4(0.0);
            }
            bx /= w;
            float2 wl = float2(L.box_w[0], L.box_w[1]);
            g0 = (float2(m[0], m[2]) - bx.x * wl) / (w * dpx);
            g1 = (float2(m[1], m[3]) - bx.y * wl) / (w * dpx);
        }
        float2 out = max(-bx, bx - 1.0);
        float d = max(out.x / max(length(g0), 1e-12), out.y / max(length(g1), 1e-12));
        cover = saturate(0.5 - d);
        if (!(cover > 0.0)) {
            return float4(0.0);
        }
        bx = clamp(bx, 0.0, 0.99999994);  // inside [0, 1), as on the hard path
    }
    if (EFFECTS && L.kind == BACKDROP) {
        // The blurred backdrop over src_uv (normalized shot space), weighted by the group's
        // opacity (color.a), mask (its rectangle in transform[0..4]), box and clips.
        // Its window is the share color.rg of its texture (a bucket): clamped to those texels.
        float4 r = float4(L.src_uv);
        texture2d<float> bt = texs[L.tex_idx_0].t;
        float2 share = float2(L.color[0], L.color[1]);
        float2 half_texel = 0.5 / float2(bt.get_width(), bt.get_height());
        float2 buv = clamp((uvs - r.xy) / (r.zw - r.xy) * share, half_texel, share - half_texel);
        float4 c = bt.sample(LINEAR_CLAMP, buv, level(0));
        float w = cover * L.color[3];
        if (L.mask_tex_idx != NO_MASK) {
            float4 mr = float4(L.transform[0], L.transform[1], L.transform[2], L.transform[3]);
            w *= mask_value(texs[L.mask_tex_idx].t, mr, L.flags, uvs);
        }
        for (uint k = 0; k < L.clip_count; k++) {
            w *= clip_coverage(clips[L.clip_first + k], p, scale, proj);
        }
        weight = w;
        return c * w;
    }
    float4 color = float4(L.color);
    float4 src;
    if (L.kind == SOLID_RECT) {
        src = color;
    } else {
        bool nearest = (L.flags & FLAG_NEAREST) != 0;
        bool repeat = (L.flags & FLAG_UV_REPEAT) != 0;
        // Position in the box → position in src_uv.
        float2 t = affine(L.transform, bx);
        if (repeat) {
            t = fract(t);
        } else if (!(all(t >= 0.0) && all(t <= 1.0))) {
            return float4(0.0);
        }
        float4 suv = float4(L.src_uv);
        float2 uv = mix(suv.xy, suv.zw, t);
        if (L.kind == VIDEO_YUV) {
            uint base = n_textures + n_stages;
            src = video_color(texs[base + L.tex_idx_0].t, texs[base + L.tex_idx_1].t, uv, L.flags);
        } else if (L.kind == STAGE_3D) {
            // The Final Stage Pass: step 1 is this sample of the slot's active sub-rect (src_uv
            // flips it), steps 2–4 the grade at the box position.
            src = sample_smooth(texs[n_textures + L.tex_idx_0].t, suv, uv, false);
            src = grade(grades[L.tex_idx_0], src, bx);
        } else {
            src = nearest ? sample_tex(texs, L.tex_idx_0, uv, true, repeat)
                          : sample_smooth(texs[L.tex_idx_0].t, suv, uv, repeat);
        }
        src *= color;
        // A color multiplier above 1 (tint) keeps the color valid: rgb ≤ a, as a straight
        // color clamped to 1.
        src.rgb = clamp(src.rgb, 0.0, src.a);
        if (L.mask_tex_idx != NO_MASK) {
            src *= sample_tex(texs, L.mask_tex_idx, bx, nearest, false).a;
        }
    }
    src *= cover;
    // The clip stack: coverages multiply.
    for (uint c = 0; c < L.clip_count; c++) {
        src *= clip_coverage(clips[L.clip_first + c], p, scale, proj);
    }
    return src;
}

// The accumulators of one pixel in one shot (steps 3 and 5): level 0 the shot, levels 1..depth the
// open compositor groups (open[k] the group of level k, open[0] = 0), innermost last. The innermost
// one is `top`, a register; the levels below it wait in `acc`, which a dynamic index puts in
// memory, so a layer that enters and leaves no group touches only `top`.
struct Levels {
    float4 top;
    float4 acc[MAX_LEVELS];
    uint open[MAX_LEVELS];
    uint depth;
};

// Closes the innermost open group (step 5): its colour matrices and mask (EFFECTS), `group *=
// opacity`, blended into its parent with its mode (only normal without BLENDS).
static void close_group(thread Levels& lv, constant Group* groups, constant float* matrices,
                        constant Tex* texs, float2 uvs) {
    constant Group& G = groups[lv.open[lv.depth] - 1];
    float4 g = lv.top;
    if (EFFECTS) {
        for (uint k = 0; k < G.matrix_count; k++) {
            g = color_matrix(matrices + 20 * (G.matrix_first + k), g);
        }
        if (G.mask_tex != NO_MASK) {
            float4 mr = float4(G.mask_rect[0], G.mask_rect[1], G.mask_rect[2], G.mask_rect[3]);
            g *= mask_value(texs[G.mask_tex].t, mr, G.mask_mode, uvs);
        }
    }
    g *= G.opacity;
    lv.depth--;
    lv.top = BLENDS ? blend(G.blend, g, lv.acc[lv.depth]) : over(g, lv.acc[lv.depth]);
}

// The layer's group chain (step 5): the groups it leaves are closed (`group *= opacity`, blended
// into the parent), the ones it enters opened; then its color blends into the innermost (step 3).
static void composite_layer(thread Levels& lv, constant CompositeLayer& L, float2 uvs, float2 p,
                            float scale, float2 size, constant Group* groups, constant Tex* texs,
                            constant CompositeClip* clips, constant StageGrade* grades,
                            constant float* matrices, uint n_textures, uint n_stages) {
    // The open groups are the chain of the innermost one (each was opened as a chain's tail), so a
    // layer in the innermost open group (or in none, with none open) leaves and enters nothing.
    if (L.group != lv.open[lv.depth]) {
        // The layer's group chain, innermost first.
        uint chain[MAX_LEVELS];
        uint n = 0;
        for (uint g = L.group; g != 0 && n < MAX_LEVELS - 1; g = groups[g - 1].parent) {
            chain[n++] = g;
        }
        uint k = 0;
        while (k < lv.depth && k < n && lv.open[k + 1] == chain[n - 1 - k]) {
            k++;
        }
        while (lv.depth > k) {
            close_group(lv, groups, matrices, texs, uvs);
        }
        while (lv.depth < n) {
            lv.acc[lv.depth] = lv.top;
            lv.depth++;
            lv.open[lv.depth] = chain[n - lv.depth];
            lv.top = float4(0.0);
        }
    }
    // Step 3.
    float weight = 0.0;
    float4 src = layer_color(L, uvs, p, scale, size, texs, clips, grades, n_textures, n_stages,
                             weight);
    if (EFFECTS && L.kind == BACKDROP) {
        lv.top = src + lv.top * (1.0 - weight);
    } else {
        lv.top = blend(L.blend, src, lv.top);
    }
}

// Whether layer L can give a pixel of the tile a non-zero color in shot `sh`: its dst_rect, grown by
// 2 output px (a turned box's AA fringe reaches 0.5 output px past it), meets the shot-space range
// [slo, shi] of the tile's pixel centres. Outside it layer_color returns exactly 0, which leaves
// every accumulator unchanged (every mode of 0 is the identity, a group of only such layers adds
// 0), so skipping the layer there keeps every byte. NaN anywhere keeps the layer.
static bool touches(float4 d, float2 slo, float2 shi, float2 margin) {
    return !(shi.x < d.x - margin.x || slo.x > d.z + margin.x ||
             shi.y < d.y - margin.y || slo.y > d.w + margin.y);
}

// One threadgroup composites one tile of the output (the kernel does not loop over all layers per
// pixel). TILE_MAX bounds the threads of a threadgroup (the host picks the tile to fit it and the
// pipeline's limit).
constant uint TILE_MAX = 256;

// Where a thread of the tile is: its pixel (clamped to the frame, as the NV12 write clamps its
// edges) and whether it composites it; the tile's pixel-centre range in normalized output space.
struct TileCtx {
    float2 uv;        // this thread's pixel centre, normalized
    bool live;        // false: a thread whose pixel the pass does not need
    float2 lo;        // the tile's lowest and highest pixel centres, normalized
    float2 hi;
    uint lane;        // thread index in the SIMD-group and the SIMD-group's width
    uint simd_w;
    uint bin;         // the tile's bin: its entries are bins[bin_starts[bin] .. bin_starts[bin + 1]]
    uint tile;        // the tile's bit in an entry's `tiles`
};

// The color of a tile's pixel: compositing steps 1–5 from the accumulator `frame` ((0,0,0,0) for an output with alpha, (0,0,0,1)
// for video). A panel outside a `<Shot>` starts its accumulator at `frame` and leaves it there: its layers go straight into the
// frame. Every thread of the threadgroup calls it (it holds SIMD-group functions); per chunk of a SIMD-group's width of the
// tile's bin entries (src/bins.rs: every layer that can touch one of its tiles, in layer order) each thread tests one layer
// against the tile, the hits are kept as the SIMD-group's ballot, a mask in layer order, and each pixel composites only the
// layers of its mask. The test, and so the mask, depends only on the tile, so every SIMD-group of the tile keeps the same layers.
// Every SIMD-group is full (the host's tile is a whole number of them, Tile::of in src/macos/mod.rs), so each lane's entry is in
// the ballot and each lane a shuffle reads is live.
static float4 composite_tile(thread const TileCtx& T, float4 frame, constant Params& P,
                             constant CompositeLayer* layers, constant Shot* shots,
                             constant Group* groups, constant Tex* texs,
                             constant CompositeClip* clips, constant StageGrade* grades,
                             const device uint* bin_starts, const device BinEntry* bins,
                             constant float* matrices) {
    float2 size = float2(P.frame_w, P.frame_h);
    bool bounded = P.unbounded == 0;
    for (uint s = 0; s < P.n_shots; s++) {
        Shot sh = shots[s];
        // Step 2 (uniform over the threadgroup).
        if (sh.scale <= 1e-6 || sh.opacity <= 0.0) {
            continue;
        }
        // The shot-space range of the tile's pixel centres (the map is increasing in each axis),
        // with a margin of 2 output px against rounding.
        float2 slo = (T.lo - 0.5 - float2(sh.x, sh.y)) / sh.scale + 0.5;
        float2 shi = (T.hi - 0.5 - float2(sh.x, sh.y)) / sh.scale + 0.5;
        float2 margin = 2.0 / (size * sh.scale);
        // The whole tile outside the shot: no pixel composites it (uniform).
        if (CULL && bounded && (any(shi < -margin) || any(slo > 1.0 + margin))) {
            continue;
        }
        float2 uvs = (T.uv - 0.5 - float2(sh.x, sh.y)) / sh.scale + 0.5;
        bool active = T.live && (!bounded || (all(uvs >= 0.0) && all(uvs <= 1.0)));
        float2 p = uvs * size;
        // A panel outside a `<Shot>` starts at the frame and leaves its result there (uniform).
        bool isolated = sh.isolated != 0;
        Levels lv;
        lv.depth = 0;
        if (isolated) {
            lv.top = float4(0.0);
        } else {
            lv.top = frame;
        }
        lv.open[0] = 0;
        // The threads that composite nothing (outside the frame or the shot) run the layers with
        // the others and drop the result: a branch around each layer costs every thread more.
        if (CULL) {
            uint first = bin_starts[T.bin];
            uint end = bin_starts[T.bin + 1];
            for (uint base = first; base < end; base += T.simd_w) {
                uint j = base + T.lane;
                uint i = 0;
                bool hit = false;
                if (j < end) {
                    BinEntry e = bins[j];
                    i = e.layer;
                    hit = e.shot == s && ((e.tiles[T.tile / 32] >> (T.tile % 32)) & 1) != 0 &&
                          touches(float4(e.rect), slo, shi, margin);
                }
                ulong mask = ulong(static_cast<simd_vote::vote_t>(simd_ballot(hit)));
                while (mask != 0) {
                    ushort k = ushort(ctz(mask));
                    mask &= mask - 1;
                    composite_layer(lv, layers[simd_shuffle(i, k)], uvs, p, sh.scale, size, groups,
                                    texs, clips, grades, matrices, P.n_textures, P.n_stages);
                }
            }
        } else if (active) {
            for (uint i = 0; i < P.n_layers; i++) {
                if (layers[i].shot_idx == s) {
                    composite_layer(lv, layers[i], uvs, p, sh.scale, size, groups, texs, clips,
                                    grades, matrices, P.n_textures, P.n_stages);
                }
            }
        }
        if (!active) {
            continue;
        }
        while (lv.depth > 0) {
            close_group(lv, groups, matrices, texs, uvs);
        }
        // Step 4: the shot blended into the frame with its mode; a panel that is not isolated is
        // already in `frame` (the identity transform, opacity 1).
        if (isolated) {
            float4 shot = lv.top * sh.opacity;
            frame = BLENDS ? blend(sh.blend, shot, frame) : over(shot, frame);
        } else {
            frame = lv.top;
        }
    }
    return frame;
}

// The Bgra8 output: one thread per pixel, a threadgroup per tile of tile_w × tile_h pixels.
kernel void composite(texture2d<float, access::write> out [[texture(0)]],
                      constant Params& P [[buffer(0)]],
                      constant CompositeLayer* layers [[buffer(1)]],
                      constant Shot* shots [[buffer(2)]],
                      constant Group* groups [[buffer(3)]],
                      constant Tex* texs [[buffer(4)]],
                      constant CompositeClip* clips [[buffer(5)]],
                      constant StageGrade* grades [[buffer(6)]],
                      const device uint* bin_starts [[buffer(7)]],
                      const device BinEntry* bins [[buffer(8)]],
                      constant float* matrices [[buffer(9)]],
                      uint2 tg [[threadgroup_position_in_grid]],
                      uint2 tid [[thread_position_in_threadgroup]],
                      uint lane [[thread_index_in_simdgroup]],
                      uint simd_w [[threads_per_simdgroup]]) {
    uint2 last = uint2(P.width - 1, P.height - 1);
    uint2 origin = tg * uint2(P.tile_w, P.tile_h);
    uint2 at = origin + tid;
    // The window's pixels in the frame (the identity for the frame itself).
    int2 shift = int2(P.origin_x, P.origin_y);
    float2 size = float2(P.frame_w, P.frame_h);
    TileCtx T;
    T.uv = (float2(int2(min(at, last)) + shift) + 0.5) / size;
    T.live = all(at <= last);
    T.lo = (float2(int2(origin) + shift) + 0.5) / size;
    T.hi = (float2(int2(min(origin + uint2(P.tile_w, P.tile_h) - 1, last)) + shift) + 0.5) / size;
    T.lane = lane;
    T.simd_w = simd_w;
    T.bin = (tg.y / BIN_TILES) * P.bins_x + tg.x / BIN_TILES;
    T.tile = (tg.y % BIN_TILES) * BIN_TILES + tg.x % BIN_TILES;
    // Step 1: Bgra8 is an output with alpha; a backdrop's texture of a video's frame starts opaque.
    float4 frame = composite_tile(T, float4(0.0, 0.0, 0.0, float(P.opaque)), P, layers, shots, groups,
                                  texs, clips, grades, bin_starts, bins, matrices);
    if (!T.live) {
        return;
    }
    // The Bgra8 write: straight alpha unless premultiplied.
    if (P.premultiplied == 0) {
        frame.rgb = frame.a > 1e-5 ? saturate(frame.rgb / frame.a) : float3(0.0);
    }
    out.write(frame, at);
}

// The NV12 write, BT.709 video range: Y = 219/255 · (Kr, Kg, Kb), Cb and Cr with sum 0.
constant float3 BT709_Y  = float3( 0.182586,  0.614231,  0.062007);
constant float3 BT709_CB = float3(-0.100644, -0.338572,  0.439216);
constant float3 BT709_CR = float3( 0.439216, -0.398942, -0.040274);
// The P010 write, in 10-bit codes: Y = 876 · (Kr, Kg, Kb) (sum 876), Cb and Cr 896 · the unit
// rows (sum 0), offsets 64 and 512; video range [64, 940] and [64, 960].
constant float3 BT709_Y10  = float3( 186.2376,    626.5152,     63.2472);
constant float3 BT709_CB10 = float3(-102.656607, -345.343393,  448.0);
constant float3 BT709_CR10 = float3( 448.0,      -406.921006,  -41.078994);

// A 10-bit code as the UNORM value of a 16-bit sample holding it in its high bits: quantized to
// 10 bits before the write, so the stored sample is exactly code · 64.
static float p010_sample(float code) { return round(code) * 64.0 / 65535.0; }

// The 420v output, or x420 with TEN_BIT. The video accumulator (0,0,0,1) makes every pixel opaque, so its
// premultiplied color is the color. Chroma location Left: the horizontal filter [0.25, 0.5, 0.25] on columns
// (max(2x−1, 0), 2x, 2x+1), averaged over rows (2y, 2y+1); an odd last column or row is clamped to the edge. A
// threadgroup of tile_w × tile_h threads composites one pixel each: the tile's own tile_w − 2 columns (even, so
// whole 2×2 blocks), the column left of them that the first block's filter reads, and one unused column; each own
// pixel writes its Y, then one thread per 2×2 block filters the colors the tile shares in threadgroup memory, so no
// pixel is composited twice inside a tile.
kernel void composite_nv12(texture2d<float, access::write> luma [[texture(0)]],
                           texture2d<float, access::write> chroma [[texture(1)]],
                           constant Params& P [[buffer(0)]],
                           constant CompositeLayer* layers [[buffer(1)]],
                           constant Shot* shots [[buffer(2)]],
                           constant Group* groups [[buffer(3)]],
                           constant Tex* texs [[buffer(4)]],
                           constant CompositeClip* clips [[buffer(5)]],
                           constant StageGrade* grades [[buffer(6)]],
                           const device uint* bin_starts [[buffer(7)]],
                           const device BinEntry* bins [[buffer(8)]],
                           constant float* matrices [[buffer(9)]],
                           uint2 tg [[threadgroup_position_in_grid]],
                           uint2 tid [[thread_position_in_threadgroup]],
                           uint lid [[thread_index_in_threadgroup]],
                           uint lane [[thread_index_in_simdgroup]],
                           uint simd_w [[threads_per_simdgroup]]) {
    threadgroup float3 colors[TILE_MAX];
    int2 last = int2(P.width - 1, P.height - 1);
    uint own_w = P.tile_w - 2;
    // Own columns origin.x .. origin.x + own_w − 1; thread column 0 is origin.x − 1.
    int2 origin = int2(tg * uint2(own_w, P.tile_h));
    int2 at = origin + int2(tid) - int2(1, 0);
    float2 size = float2(P.width, P.height);
    TileCtx T;
    T.uv = (float2(clamp(at, int2(0), last)) + 0.5) / size;
    T.live = tid.x < P.tile_w - 1;
    T.lo = (float2(clamp(origin - int2(1, 0), int2(0), last)) + 0.5) / size;
    T.hi = (float2(clamp(origin + int2(own_w - 1, P.tile_h - 1), int2(0), last)) + 0.5) / size;
    T.lane = lane;
    T.simd_w = simd_w;
    T.bin = (tg.y / BIN_TILES) * P.bins_x + tg.x / BIN_TILES;
    T.tile = (tg.y % BIN_TILES) * BIN_TILES + tg.x % BIN_TILES;
    float3 c = composite_tile(T, float4(0.0, 0.0, 0.0, 1.0), P, layers, shots, groups, texs, clips,
                              grades, bin_starts, bins, matrices).rgb;
    colors[lid] = c;
    // Y of the tile's own pixels inside the frame.
    if (tid.x >= 1 && tid.x <= own_w && all(at <= last)) {
        if (TEN_BIT) {
            float y10 = clamp(dot(c, BT709_Y10) + 64.0, 64.0, 940.0);
            luma.write(float4(p010_sample(y10)), uint2(at));
        } else {
            float y8 = clamp(dot(c, BT709_Y) + 16.0 / 255.0, 16.0 / 255.0, 235.0 / 255.0);
            luma.write(float4(y8), uint2(at));
        }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    // One thread per 2×2 block of the tile: block (bx, by) reads thread columns 2·tid.x .. 2·tid.x + 2
    // (frame columns 2bx − 1 .. 2bx + 1, each clamped) and rows 2·tid.y, 2·tid.y + 1.
    if (tid.x >= own_w / 2 || tid.y >= P.tile_h / 2) {
        return;
    }
    uint2 block = uint2(origin) / 2 + tid;
    if (block.x >= (P.width + 1) / 2 || block.y >= (P.height + 1) / 2) {
        return;
    }
    float3 filtered = float3(0.0);
    for (uint r = 0; r < 2; r++) {
        uint row = (2 * tid.y + r) * P.tile_w + 2 * tid.x;
        float3 c[3];
        for (uint k = 0; k < 3; k++) {
            c[k] = colors[row + k];
        }
        filtered += 0.5 * (0.25 * c[0] + 0.5 * c[1] + 0.25 * c[2]);
    }
    if (TEN_BIT) {
        float2 uv10 = clamp(float2(dot(filtered, BT709_CB10), dot(filtered, BT709_CR10)) + 512.0,
                            64.0, 960.0);
        chroma.write(float4(p010_sample(uv10.x), p010_sample(uv10.y), 0.0, 0.0), block);
    } else {
        float2 uv8 = clamp(float2(dot(filtered, BT709_CB), dot(filtered, BT709_CR)) + 128.0 / 255.0,
                           16.0 / 255.0, 240.0 / 255.0);
        chroma.write(float4(uv8, 0.0, 0.0), block);
    }
}

// ---- The filter passes, on RGBA16F textures of premultiplied colour, one thread per texel ----

struct BlurParams {
    int radius;           // ⌈3σ⌉: weights[0 ..= radius]
    uint horizontal;
    uint clamp;           // taps past `size`: its edge texels; else transparent
    uint mode;            // 0 RGBA; 1 the alpha of an RGBA source into R16F; 2 R16F's red into R16F
    uint4 region;         // the texels written, [x0, y0, x1, y1)
    uint2 size;           // the window's texels (the texture, a bucket, may be larger)
};

constant int BLUR_TILE = 256;    // threads per threadgroup, along the axis
constant int BLUR_CHUNK = 2048;  // texels staged at once (half4: 16 KiB of threadgroup memory)

// One axis of a Gaussian blur: Σ weights[|i|] · src(p + i), i in −radius ..= radius, in that
// order. A threadgroup is BLUR_TILE consecutive texels of one row (column) of the region; it
// stages the source texels its taps reach in chunks of BLUR_CHUNK (as half4: the RGBA16F/R16F
// values exactly), so each source texel is read once per tile, not once per tap. A tap past
// `size` adds weight × 0 where `blur_direct` skips it: the same sum, the accumulator starting at
// +0 and every term ≥ +0.
kernel void blur(texture2d<float, access::read> src [[texture(0)]],
                 texture2d<float, access::write> dst [[texture(1)]],
                 constant BlurParams& P [[buffer(0)]],
                 constant float* weights [[buffer(1)]],
                 uint2 group [[threadgroup_position_in_grid]],
                 uint lid [[thread_index_in_threadgroup]]) {
    threadgroup half4 seg[BLUR_CHUNK];
    bool h = P.horizontal != 0;
    int end = int(h ? P.region.z : P.region.w);
    int across = int(h ? P.region.y : P.region.x) + int(group.y);
    int n = int(h ? P.size.x : P.size.y);
    int start = int(h ? P.region.x : P.region.y) + int(group.x) * BLUR_TILE;
    int me = start + int(lid);
    int first = start - P.radius;
    int last = min(start + BLUR_TILE, end) - 1 + P.radius;
    float4 acc = float4(0.0);
    for (int c = first; c <= last; c += BLUR_CHUNK) {
        int len = min(BLUR_CHUNK, last - c + 1);
        for (int k = int(lid); k < len; k += BLUR_TILE) {
            int q = c + k;
            if (P.clamp != 0) {
                q = clamp(q, 0, n - 1);
            }
            float4 v = float4(0.0);
            if (q >= 0 && q < n) {
                float4 t = src.read(h ? uint2(q, across) : uint2(across, q));
                v = P.mode == 0 ? t : float4(P.mode == 1 ? t.a : t.r, 0.0, 0.0, 0.0);
            }
            seg[k] = half4(v);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
        if (me < end) {
            int i0 = max(-P.radius, c - me);
            int i1 = min(P.radius, c + len - 1 - me);
            for (int i = i0; i <= i1; i++) {
                acc += weights[abs(i)] * float4(seg[me + i - c]);
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    if (me < end) {
        uint2 at = h ? uint2(me, across) : uint2(across, me);
        dst.write(P.mode == 0 ? acc : float4(acc.x, 0.0, 0.0, 0.0), at);
    }
}

struct BlurDirectParams {
    int radius;
    uint horizontal;
    uint clamp;
};

// `blur` without its staging, one thread per texel reading every tap from the texture: the tests'
// reference that `blur` gives the same bytes; no frame runs it.
kernel void blur_direct(texture2d<float, access::read> src [[texture(0)]],
                        texture2d<float, access::write> dst [[texture(1)]],
                        constant BlurDirectParams& P [[buffer(0)]],
                        constant float* weights [[buffer(1)]],
                        uint2 at [[thread_position_in_grid]]) {
    int2 size = int2(dst.get_width(), dst.get_height());
    if (at.x >= uint(size.x) || at.y >= uint(size.y)) {
        return;
    }
    int2 step = P.horizontal != 0 ? int2(1, 0) : int2(0, 1);
    float4 acc = float4(0.0);
    for (int i = -P.radius; i <= P.radius; i++) {
        int2 q = int2(at) + step * i;
        if (P.clamp != 0) {
            q = clamp(q, int2(0), size - 1);
        } else if (any(q < 0) || any(q >= size)) {
            continue;
        }
        acc += weights[abs(i)] * src.read(uint2(q));
    }
    dst.write(acc, at);
}

struct MatrixParams {
    float m[20];
    uint4 region;         // the texels written
};

kernel void matrix_filter(texture2d<float, access::read> src [[texture(0)]],
                          texture2d<float, access::write> dst [[texture(1)]],
                          constant MatrixParams& P [[buffer(0)]],
                          uint2 gid [[thread_position_in_grid]]) {
    uint2 at = P.region.xy + gid;
    if (any(at >= P.region.zw)) {
        return;
    }
    dst.write(color_matrix(P.m, src.read(at)), at);
}

struct ShadowParams {
    float2 offset;        // px
    uint2 size;           // the window's texels
    float4 color;         // premultiplied
    uint4 region;         // the texels written
    uint red;             // `blurred` is R16F (its red is the alpha)
};

static float shadow_tap(texture2d<float, access::read> t, int2 q, int2 n, bool red) {
    if (any(q < 0) || any(q >= n)) {
        return 0.0;
    }
    float4 v = t.read(uint2(q));
    return red ? v.r : v.a;
}

// The content over its shadow: color × the blurred alpha at the texel centre moved back by the
// offset (bilinear, transparent past the window).
kernel void drop_shadow(texture2d<float, access::read> content [[texture(0)]],
                        texture2d<float, access::read> blurred [[texture(1)]],
                        texture2d<float, access::write> dst [[texture(2)]],
                        constant ShadowParams& P [[buffer(0)]],
                        uint2 gid [[thread_position_in_grid]]) {
    uint2 at = P.region.xy + gid;
    if (any(at >= P.region.zw)) {
        return;
    }
    // Texel space: the centre (at + 0.5) moved by −offset, less the half texel of the centres.
    float2 p = float2(at) - P.offset;
    float2 i0 = floor(p);
    float2 f = p - i0;
    int2 b = int2(i0);
    int2 n = int2(P.size);
    bool red = P.red != 0;
    float a = mix(mix(shadow_tap(blurred, b, n, red), shadow_tap(blurred, b + int2(1, 0), n, red), f.x),
                  mix(shadow_tap(blurred, b + int2(0, 1), n, red), shadow_tap(blurred, b + int2(1, 1), n, red), f.x),
                  f.y);
    float4 c = content.read(at);
    dst.write(c + P.color * a * (1.0 - c.a), at);
}

// A reduced blur level has one extra texel on all sides. For a backdrop
// this carries the repeated edge, even if the last box was only partly full.
struct ScaleParams {
    uint4 region;
    uint2 size;
    uint border;
    uint clamp;
    uint alpha;
    float expand;
    uint2 pad;
};

kernel void blur_scale(texture2d<float, access::read> src [[texture(0)]],
                       texture2d<float, access::write> dst [[texture(1)]],
                       constant ScaleParams& P [[buffer(0)]],
                       uint2 gid [[thread_position_in_grid]]) {
    uint2 p = gid + P.region.xy;
    if (any(p >= P.region.zw)) return;
    if (P.expand > 0) {
        // Pixel centres in reduced texels, plus one border texel.
        float2 at = (float2(p) + 0.5) / P.expand + 0.5;
        uint2 b = uint2(at);
        float2 t = at - float2(b);
        dst.write(mix(mix(src.read(b), src.read(b + uint2(1, 0)), t.x),
                      mix(src.read(b + uint2(0, 1)), src.read(b + uint2(1)), t.x), t.y), p);
        return;
    }
    int2 base = (int2(p) - 1) * 2 + int(P.border);
    int2 hi = int2(P.size) - 1;
    float4 sum = 0.0;
    for (int i = 0; i < 4; ++i) {
        int2 q = base + int2(i & 1, i >> 1);
        if (P.clamp || (all(q >= 0) && all(q <= hi))) {
            sum += src.read(uint2(clamp(q, int2(0), hi)));
        }
    }
    dst.write((P.alpha ? float4(sum.a) : sum) * 0.25, p);
}
