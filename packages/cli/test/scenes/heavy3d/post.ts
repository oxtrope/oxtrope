// The passes after the 3D picture, in half-float targets of the stage's size as a film's look has them: they are a good
// part of the GPU memory the scene is there for (`Chain`: 4 full-size textures, a multisampled colour and depth, two
// depth buffers, a depth texture, 4 half-size, 2 quarter-size and 2 eighth-size textures).
import {
  DepthTexture, FloatType, HalfFloatType, Mesh, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Vector2, WebGLRenderTarget,
  PerspectiveCamera, type Camera, type IUniform, type Texture, type WebGLRenderer,
} from "three";

const VERTEX = /* glsl */ `
varying vec2 at;
void main() {
  at = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const pass = (uniforms: Record<string, IUniform>, body: string): ShaderMaterial => new ShaderMaterial({
  uniforms, vertexShader: VERTEX, depthTest: false, depthWrite: false,
  fragmentShader: `
varying vec2 at;
uniform sampler2D from;
${Object.keys(uniforms).filter((u) => u !== "from").map((u) => `uniform ${UNIFORM_TYPES[u] ?? "sampler2D"} ${u};`).join("\n")}
float distanceAt(vec2 p, sampler2D depth, vec2 range) {
  float z = texture2D(depth, p).r * 2.0 - 1.0;
  return 2.0 * range.x * range.y / (range.y + range.x - z * (range.y - range.x));
}
void main() {
${body}
}`,
});
const UNIFORM_TYPES: Readonly<Record<string, string>> = { range: "vec2", texel: "vec2" };

const HAZE = `
  vec3 c = texture2D(from, at).rgb;
  float far = 1.0 - exp(-distanceAt(at, depth, range) * 0.0007);
  gl_FragColor = vec4(mix(c, vec3(0.55, 0.68, 0.85), far), 1.0);`;
const BRIGHT = `
  vec3 c = texture2D(from, at).rgb;
  gl_FragColor = vec4(c * smoothstep(0.6, 1.2, max(c.r, max(c.g, c.b))), 1.0);`;
const BLUR = `
  vec3 sum = texture2D(from, at).rgb * 0.227;
  sum += (texture2D(from, at + texel * 1.385).rgb + texture2D(from, at - texel * 1.385).rgb) * 0.316;
  sum += (texture2D(from, at + texel * 3.231).rgb + texture2D(from, at - texel * 3.231).rgb) * 0.0703;
  gl_FragColor = vec4(sum, 1.0);`;
const FOCUS = `
  float off = smoothstep(0.35, 0.5, abs(at.y - 0.45));
  gl_FragColor = vec4(mix(texture2D(from, at).rgb, texture2D(soft, at).rgb, off), 1.0);`;
const LIT = `
  vec3 glow = texture2D(half2, at).rgb + texture2D(quarter, at).rgb + texture2D(eighth, at).rgb;
  gl_FragColor = vec4(texture2D(from, at).rgb + glow * 0.25, 1.0);`;
const OUT = `
  vec2 p = at - 0.5;
  gl_FragColor = vec4(texture2D(from, at).rgb * (1.0 - 0.7 * dot(p, p)), 1.0);
  #include <colorspace_fragment>`;

const target = (w: number, h: number, options: { depthBuffer?: boolean; samples?: number; depthTexture?: DepthTexture } = {}): WebGLRenderTarget =>
  new WebGLRenderTarget(Math.max(1, Math.round(w)), Math.max(1, Math.round(h)), { type: HalfFloatType, depthBuffer: false, ...options });

class Chain {
  private readonly picture: WebGLRenderTarget;
  private readonly haze: WebGLRenderTarget;
  private readonly focus: WebGLRenderTarget;
  private readonly lit: WebGLRenderTarget;
  /** Pairs at 1/2, 1/4 and 1/8 of the size for the glow, and one more at 1/2 for the soft picture. */
  private readonly small: readonly (readonly [WebGLRenderTarget, WebGLRenderTarget])[];
  private readonly range = new Vector2();
  private readonly texel = new Vector2();
  private readonly quad = new Mesh(new PlaneGeometry(2, 2));
  private readonly flat = new Scene();
  private readonly eye = new OrthographicCamera();
  private readonly passes = {
    haze: pass({ from: { value: null }, depth: { value: null }, range: { value: this.range } }, HAZE),
    bright: pass({ from: { value: null } }, BRIGHT),
    blur: pass({ from: { value: null }, texel: { value: this.texel } }, BLUR),
    focus: pass({ from: { value: null }, soft: { value: null } }, FOCUS),
    lit: pass({ from: { value: null }, half2: { value: null }, quarter: { value: null }, eighth: { value: null } }, LIT),
    out: pass({ from: { value: null } }, OUT),
  };

  constructor(w: number, h: number) {
    this.picture = target(w, h, { depthBuffer: true, samples: 4, depthTexture: new DepthTexture(w, h, FloatType) });
    this.haze = target(w, h, { depthBuffer: true });
    this.focus = target(w, h, { depthBuffer: true });
    this.lit = target(w, h);
    this.small = [2, 2, 4, 8].map((n) => [target(w / n, h / n), target(w / n, h / n)]);
    this.flat.add(this.quad);
    this.quad.frustumCulled = false;
  }

  private draw(gl: WebGLRenderer, material: ShaderMaterial, from: Texture, to: WebGLRenderTarget | null, more: Record<string, Texture | null> = {}): void {
    for (const [name, value] of Object.entries({ from, ...more })) {
      const uniform = material.uniforms[name];
      if (uniform !== undefined) uniform.value = value;
    }
    this.quad.material = material;
    gl.setRenderTarget(to);
    gl.render(this.flat, this.eye);
  }

  private blur(gl: WebGLRenderer, from: Texture, [across, down]: readonly [WebGLRenderTarget, WebGLRenderTarget]): Texture {
    this.texel.set(1 / across.width, 0);
    this.draw(gl, this.passes.blur, from, across);
    this.texel.set(0, 1 / down.height);
    this.draw(gl, this.passes.blur, across.texture, down);
    return down.texture;
  }

  /** Draws `scene` and all passes, the last one into the stage. */
  render(gl: WebGLRenderer, scene: Scene, camera: Camera): void {
    if (!(camera instanceof PerspectiveCamera)) throw new Error("heavy3d: the haze needs a perspective camera");
    const [soft, half, quarter, eighth] = this.small;
    if (soft === undefined || half === undefined || quarter === undefined || eighth === undefined) return;
    this.range.set(camera.near, camera.far);
    gl.setRenderTarget(this.picture);
    gl.render(scene, camera);
    this.draw(gl, this.passes.haze, this.picture.texture, this.haze, { depth: this.picture.depthTexture });
    const blurred = this.blur(gl, this.haze.texture, soft);
    this.draw(gl, this.passes.focus, this.haze.texture, this.focus, { soft: blurred });
    this.draw(gl, this.passes.bright, this.focus.texture, half[1]);
    const glow = this.blur(gl, half[1].texture, half);
    const wide = this.blur(gl, glow, quarter);
    this.draw(gl, this.passes.lit, this.focus.texture, this.lit, { half2: glow, quarter: wide, eighth: this.blur(gl, wide, eighth) });
    this.draw(gl, this.passes.out, this.lit.texture, null);
  }
}

/** One chain a size for the whole render: shots share it. */
const chains = new Map<string, Chain>();
export const chainOf = (w: number, h: number): Chain => {
  const key = `${String(w)}x${String(h)}`;
  let chain = chains.get(key);
  if (chain === undefined) chains.set(key, (chain = new Chain(w, h)));
  return chain;
};
