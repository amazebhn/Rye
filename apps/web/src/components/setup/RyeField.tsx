import React, { useEffect, useRef } from "react";
import { MOBILE_QUERY } from "../../utils/viewport";
import {
  bakeBytes,
  bakeKey,
  cameraAt,
  canvasSize,
  cloudDrift,
  CREST_GLSL,
  fieldMotion,
  FIELD_DETAIL,
  isLiteDevice,
  isSoftwareRenderer,
  LAYERS,
  layerRect,
  layerSize,
  viewFor,
  WIND_AMPLITUDE,
  type FieldDetail,
  type FieldView,
  type LayerName,
  type Rect,
} from "./ryeFieldMath";
import { DAY, DUSK, paintLayer, STROKE_FLOATS, type ScenePalette } from "./ryeFieldPaint";
import "../../styles/rye-field.css";

/**
 * The welcome page's background: a grassy hill under a big summer sky, painted stroke by stroke like a hand-painted
 * anime background in gouache, at blue hour in a dark theme.
 *
 * 1. **Painted once.** Each layer (the sky, a high bank of clouds, a low one at the horizon, the hill) is a texture
 *    painted when the field mounts, when the theme changes and when the window changes shape enough: a simple base
 *    (the sky's gradient, the hill's flat underpainting) and then tens of thousands of brush strokes laid out by
 *    ryeFieldPaint.ts (block-in, mid strokes, detail and highlights, edges), drawn as instanced quads whose shader
 *    gives each its gouache texture: bristle streaks, dry-brush breaks, uneven opacity, a darker rim on washes. A few
 *    thousand strokes per animation frame, the CSS fallback showing until all are done. Mipmapped.
 * 2. **Each frame only composites them**: a slow camera drift with parallax per layer, the cloud banks drifting to and
 *    fro, the grass swaying with rolling gusts that lay it flat (a lighter sheen), cloud shadows sliding over the hill,
 *    stars at dusk, a few floating seeds, a static grain. Nothing is re-painted per frame, so nothing can shimmer.
 *
 * Follows `data-theme` live. ≤30 fps; paused when hidden or inactive; one still frame under reduced motion and on a
 * renderer with no GPU. CSS fallback (styles/rye-field.css) until the bake is done and without WebGL2.
 */
export default function RyeField({ active = true }: { active?: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  const updateRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const field = startField(host, () => activeRef.current);
    updateRef.current = field.update;
    return () => {
      updateRef.current = null;
      field.stop();
    };
  }, []);

  useEffect(() => {
    activeRef.current = active;
    updateRef.current?.();
  }, [active]);

  return <div ref={hostRef} className={active ? "rye-field" : "rye-field is-off"} aria-hidden="true" />;
}

// --- The palette the shaders use -------------------------------------------------------------------------------------

/** The palette entries the shaders read, in the order of their uPal array. */
const PAL = ["skyTop", "skyMid", "skyLow", "glow", "haze", "star", "grassBase", "shadow", "sheen", "crestHaze"] as const;

const shaderPalette = (scene: ScenePalette) => new Float32Array(PAL.flatMap((name) => scene[name]));

const PAL_DEFINES = PAL.map((name, i) => `#define ${name.replace(/[A-Z]/g, (c) => "_" + c).toUpperCase()} uPal[${i}]`).join("\n");

/** The sun's glow in view units for a view. */
const sunFor = (scene: ScenePalette, view: FieldView): [number, number, number] => [
  scene.sun[0] * view.aspect * 0.5,
  view.horizon + scene.sun[1],
  scene.sun[2],
];

// --- Shaders -------------------------------------------------------------------------------------------------------

const QUAD_VS = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

// Shared by every pass: noise, the palette, the hill's crest.
const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform vec3 uPal[${PAL.length}];
uniform vec4 uView;   // horizon (the crest at the middle), aspect, dusk, portrait (1 on a phone)
uniform vec4 uSun;    // the sun's glow: x, y, radius (view units); the crest's slope
${PAL_DEFINES}
layout(location = 0) out vec4 oColor;

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}
float vnoise(vec2 x) {
  vec2 i = floor(x);
  vec2 f = fract(x);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash12(i);
  float b = hash12(i + vec2(1.0, 0.0));
  float c = hash12(i + vec2(0.0, 1.0));
  float d = hash12(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p, int oct) {
  float a = 0.0;
  float b = 0.5;
  float n = 0.0;
  mat2 R = mat2(0.8, -0.6, 0.6, 0.8);
  for (int i = 0; i < 6; i++) {
    if (i >= oct) break;
    a += b * vnoise(p);
    n += b;
    p = R * p * 2.03 + vec2(1.7, 9.2);
    b *= 0.5;
  }
  return a / n;
}
${CREST_GLSL}
`;

// Every base pass: the point of the layer this pixel paints (view units) and the size of a pixel there.
const BAKE_HEAD = `
uniform vec4 uRect;  // the layer's rectangle: x, y, w, h (view units)
uniform vec2 uSize;  // its texture's pixels
vec2 P;
float PX;
`;

const bakeMain = (fn: string) => `
void main() {
  P = uRect.xy + gl_FragCoord.xy / uSize * uRect.zw;
  PX = uRect.z / uSize.x;
  oColor = ${fn}();
}`;

// The sky's ground: its gradient and the sun's glow (mirrors skyColour in ryeFieldPaint.ts; brush strokes go over it).
const SKY_FS = `${COMMON}${BAKE_HEAD}
vec4 sky() {
  float H = uView.x;
  float t = clamp((P.y - H) / (1.0 - H), 0.0, 1.0);
  vec3 c = mix(SKY_LOW, SKY_MID, smoothstep(0.0, 0.45, t));
  c = mix(c, SKY_TOP, smoothstep(0.35, 1.0, t));
  vec2 d = (P - uSun.xy) / (uSun.z * vec2(1.6, 0.6));
  c = mix(c, GLOW, exp(-dot(d, d) * 1.5) * mix(0.55, 0.75, uView.z));
  return vec4(c, 1.0);
}
${bakeMain("sky")}`;

// The hill's underpainting: one flat coat under the crest, which the strokes cover.
const HILL_FS = `${COMMON}${BAKE_HEAD}
vec4 hill() {
  float a = clamp(0.5 - (P.y - crest(P.x) + 0.002) / PX, 0.0, 1.0);
  return vec4(GRASS_BASE * a, a);
}
${bakeMain("hill")}`;

// The brush: one instanced quad per stroke, laid along it.
const STROKE_VS = `#version 300 es
precision highp float;
in vec2 aCorner;
in vec4 aA;  // x, y (the root), angle, length
in vec4 aB;  // width, bend, seed, kind
in vec4 aC;  // colour, alpha
in vec4 aD;  // soft, dry, taper, grain
uniform vec4 uRect;
uniform vec2 uSize;
out float vS;
out float vAcross;
flat out vec4 vB;
flat out vec4 vC;
flat out vec4 vD;
flat out float vLen;
void main() {
  float len = aA.w;
  float w = aB.x;
  float px = uRect.z / uSize.x;
  vec2 dir = vec2(cos(aA.z), sin(aA.z));
  vec2 nrm = vec2(-dir.y, dir.x);
  float pad = 1.5 * px / max(len, px);
  float s = mix(-0.04 - pad, 1.04 + pad, aCorner.x * 0.5 + 0.5);
  float across = aCorner.y * (w * 1.35 + abs(aB.y) * len + 1.5 * px);
  vec2 p = aA.xy + dir * (s * len) + nrm * across;
  gl_Position = vec4((p - uRect.xy) / uRect.zw * 2.0 - 1.0, 0.0, 1.0);
  vS = s;
  vAcross = across;
  vB = aB;
  vC = aC;
  vD = aD;
  vLen = len;
}`;

const STROKE_FS = `${COMMON}
uniform vec4 uRect;
uniform vec2 uSize;
in float vS;
in float vAcross;
flat in vec4 vB;
flat in vec4 vC;
flat in vec4 vD;
flat in float vLen;
layout(location = 1) out vec4 oMask;
void main() {
  float s = vS;
  float len = vLen;
  float w = vB.x;
  float bend = vB.y;
  float kind = vB.w;
  float soft = vD.x;
  float dry = vD.y;
  float taper = vD.z;
  float grain = vD.w;
  float px = uRect.z / uSize.x;
  vec2 sd = vec2(vB.z * 1.37, vB.z * 0.71);
  // The stroke's centre line curves: a flick or a blade bends over toward its tip, other strokes bow gently.
  float off = kind == 1.0 || kind == 4.0 ? bend * len * s * s : bend * len * 2.0 * s * (1.0 - s);
  float a = vAcross - off;
  // Ragged edges: the brush's edge wanders along the stroke.
  float rag = vnoise(vec2(s * len / max(w, px) * 0.8, a > 0.0 ? 1.3 : 5.7) + sd) - 0.5;
  float cov;
  float rim = 0.0;
  float wEff = w;
  if (kind == 2.0) {
    // A wash: an uneven puddle, its rim wandering and darker where the paint pooled as it dried.
    vec2 q = vec2((s - 0.5) * 2.0, a / max(w, px));
    // Its outline wanders at two scales (lobed, then bitten), so no two puddles have the same shape.
    float r = length(q) + (vnoise(q * 1.7 + sd) - 0.5) * 0.42 + (vnoise(q * 5.1 + sd * 2.3) - 0.5) * 0.16 * (0.4 + soft);
    float pxN = px / max(w, px);
    cov = 1.0 - smoothstep(1.0 - soft * 0.9 - pxN, 1.0 + pxN, r);
    rim = smoothstep(0.55, 0.95, r) * (1.0 - smoothstep(0.95, 1.05, r));
  } else {
    // A loaded brush pressed down, then lifted: a blunt, slightly swollen start, the width held most of the way and
    // narrowing only near the end, where the paint runs out (the dry-brush below breaks it up) — not a needle point.
    // A blade grows from the ground: widest at its foot, narrowing steadily to a fine point at the tip.
    float start = kind == 4.0 ? smoothstep(-0.03, 0.0, s) : kind == 1.0 ? smoothstep(-0.02, 0.05, s) * (1.0 + 0.15 * (1.0 - smoothstep(0.0, 0.25, s))) : smoothstep(-0.02, 0.12, s);
    float body = kind == 4.0 ? pow(clamp(1.0 - s, 0.0, 1.0), 0.85) + 0.04 * (1.0 - s)
      : kind == 1.0 ? 1.0 - 0.7 * smoothstep(0.3, 1.02, s)
      : kind == 3.0 ? sin(clamp(s, 0.0, 1.0) * 3.14159) : 1.0 - taper * smoothstep(0.45, 1.02, s);
    float ww = w * sqrt(start) * body * (1.0 + rag * 0.7 * (0.35 + soft));
    wEff = max(ww, 0.6 * px);
    float d = abs(a) / wEff;
    float pxN = px / wEff;
    cov = 1.0 - smoothstep(1.0 - soft * 0.75 - pxN, 1.0 + pxN, d);
    cov *= clamp(ww / (0.6 * px), 0.0, 1.0) * step(-0.03, s) * (1.0 - smoothstep(1.0, 1.03, s));
  }
  // Bristles and dry brush: streaks along the stroke (only where the brush is wide enough to show them), and the paint
  // running out toward its end.
  // Bristles show on any stroke a couple of pixels wide (a narrow brush still has a few hairs).
  float bf = clamp(wEff / (2.0 * px), 0.0, 1.0);
  float along = s * len / max(wEff * 3.5, px);
  float streak = vnoise(vec2(along, a / max(wEff, px) * 3.2) + sd * 1.9) * 0.65 + vnoise(vec2(along * 2.6, a / max(wEff, px) * 8.0) + sd * 3.1) * 0.35;
  streak = mix(0.6, streak, bf);
  float dryness = dry * (0.45 + 0.7 * clamp(s, 0.0, 1.0));
  // Flicks run out of paint toward their end whatever their dryness, so the tail breaks into bristle marks.
  if (kind == 1.0) dryness = max(dryness, 0.75 * smoothstep(0.45, 1.0, s));
  cov *= smoothstep(dryness - 0.2, dryness + 0.12, streak + 0.12);
  // Uneven opacity across the stroke, a darker rim on washes.
  float lump = vnoise(vec2(s * 2.0, a / max(wEff, px) * 0.8) + sd * 0.37);
  cov *= 1.0 - grain * 0.35 * (1.0 - streak) - 0.12 * grain * (1.0 - lump);
  // The paper's tooth: where the paint thins (edges, dry passages) it catches on the grain and breaks up, instead of
  // fading smoothly the way a vector edge does.
  float tooth = vnoise(gl_FragCoord.xy * 0.55 + sd * 5.0) * 0.6 + vnoise(gl_FragCoord.xy * 1.3 + sd * 7.0) * 0.4;
  cov = cov * smoothstep(0.0, 0.55, cov + (tooth - 0.5) * 0.7 * (0.4 + grain));
  // The pooled rim only shows on a well loaded wash; on a thin glaze it would draw a ring.
  float alpha = clamp(vC.a * cov * (1.0 + rim * 0.3 * smoothstep(0.5, 0.9, vC.a)), 0.0, 1.0);
  // The paint isn't one flat colour: lighter and darker along the bristles and through the load, and where the stroke
  // thins it shows a little more of the pigment's own darker edge.
  vec3 c = vC.rgb * (1.0 + (streak - 0.5) * 0.2 * grain + (lump - 0.5) * 0.1) - rim * 0.03;
  // A blade goes from dark at its foot (in the shade of the others) to light at its tip, which catches the light: that
  // ramp is what makes grass stand. Its depth rides on the stroke's taper value.
  float tipW = 0.0;
  if (kind == 4.0) {
    float t = clamp(s, 0.0, 1.0);
    c *= mix(1.0 - 0.5 * taper, 1.0 + 0.32 * taper, smoothstep(0.0, 0.9, t));
    tipW = t * t;
  }
  oColor = vec4(clamp(c, 0.0, 1.0) * alpha, alpha);
  oMask = vec4(vec3(tipW * alpha), alpha);
}`;

// The frame: the layers composited with parallax and drift; the grass swaying under rolling gusts; cloud shadows over
// the hill; stars, seeds, grain.
const COMPOSITE_FS = `${COMMON}
uniform sampler2D uL0;
uniform sampler2D uL1;
uniform sampler2D uL2;
uniform sampler2D uL3;
uniform sampler2D uTip;  // the hill's tip weight
uniform vec4 uRects[4];
uniform float uDepth[4];
uniform vec2 uRes;
uniform vec4 uCam;    // x, y, zoom − 1, -
uniform vec4 uDrift;  // high clouds, low clouds, fluff clock, aspect of the screen
uniform vec4 uWind;   // phases: the light, the gusts, the sway, the swell
uniform vec4 uTime;   // twinkle, breath, the cloud shadows' slide, -
uniform int uSolo;    // development: draw only up to this layer (−1 = all)
const float GRASS_A = ${WIND_AMPLITUDE.grass};

vec2 lp(vec2 s, float k) {
  float z = 1.0 + uCam.z * k;
  return vec2((s.x - uCam.x * k) / z, uView.x + (s.y - uView.x - uCam.y * k) / z);
}
vec2 uvOf(int i, vec2 p) { vec4 r = uRects[i]; return (p - r.xy) / r.zw; }
vec3 lay(vec3 c, vec4 l) { return c * (1.0 - l.a) + l.rgb; }
// Each layer is empty outside its rectangle.
vec4 samp(sampler2D t, int i, vec2 p) {
  vec2 uv = uvOf(i, p);
  vec2 e = step(vec2(0.0), uv) * step(uv, vec2(1.0));
  return texture(t, uv) * (e.x * e.y);
}

void main() {
  float aspect = uDrift.w;
  vec2 s = vec2((gl_FragCoord.x / uRes.x - 0.5) * aspect, gl_FragCoord.y / uRes.y);
  float dusk = uView.z;
  float spx = 1.0 / uRes.y;
  vec3 c = samp(uL0, 0, lp(s, uDepth[0])).rgb;
  // Stars, at dusk: a few steady points that brighten and dim over seconds.
  if (dusk > 0.5) {
    vec2 g = s / 0.034;
    vec2 gi = floor(g);
    float st = 0.0;
    for (int j = -1; j <= 1; j++)
      for (int i = -1; i <= 1; i++) {
        vec2 o = gi + vec2(float(i), float(j));
        float h = hash12(o + 0.7);
        if (h < 0.8) continue;
        vec2 pos = (o + 0.1 + 0.8 * hash22(o)) * 0.034;
        float d = length(s - pos) / spx;
        float tw = 0.72 + 0.28 * sin(uTime.x + h * 40.0);
        st += (h - 0.8) / 0.2 * tw * exp(-d * d * 0.9);
      }
    c += STAR * st * 0.8 * smoothstep(uView.x + 0.2, uView.x + 0.55, s.y);
  }
  if (uSolo == 0) { oColor = vec4(c, 1.0); return; }
  vec2 p = lp(s, uDepth[2]);
  p.x -= uDrift.y;
  c = lay(c, samp(uL2, 2, p));
  p = lp(s, uDepth[1]);
  p.x -= uDrift.x;
  c = lay(c, samp(uL1, 1, p));
  if (uSolo == 2) { oColor = vec4(c, 1.0); return; }
  // The grass, swaying under rolling gusts: broad bands sweeping to the right. Each blade bends from its foot: the
  // sway is scaled by the baked tip weight (0 at a blade's base, 1 at its tip), so the ground stays put.
  p = lp(s, uDepth[3]);
  float cr = crest(p.x);
  float f = max(cr - p.y, 0.0);
  float near = mix(0.35, 1.0, smoothstep(0.0, 0.2, f));
  float gb = p.x * 1.5 - 1.1 * f + 0.25 * sin(p.x * 2.1 + uWind.w);
  float gust = smoothstep(0.15, 0.95, 0.5 + 0.5 * sin(gb * 2.4 - uWind.y)) * (0.75 + 0.25 * sin(uWind.x + p.x * 0.9));
  vec2 sway = GRASS_A * near * vec2((0.35 + 0.65 * gust) * sin(p.x * 5.0 + p.y * 7.0 - uWind.z) + 0.6 * gust, -0.3 * gust);
  // The weight where this pixel's blade will be, read twice (a tip that moves into the sky has no weight under it).
  vec2 tuv = uvOf(3, p);
  vec4 tw = textureLod(uTip, tuv, 1.5);
  float w = tw.r / max(tw.a, 0.02);
  tw = textureLod(uTip, uvOf(3, p - sway * w), 1.5);
  w = max(w, tw.r / max(tw.a, 0.02));
  p -= sway * w;
  vec4 h = samp(uL3, 3, p);
  vec3 hc = h.rgb;
  // The gust's sheen: the laid-over grass shows its paler side.
  hc = mix(hc, SHEEN * h.a, gust * smoothstep(0.0, 0.05, f) * mix(0.16, 0.1, dusk));
  // Cloud shadows sliding slowly over the hill (a loop through the noise, so it never jumps).
  vec2 gp = vec2(p.x * 0.9, 0.16 / (f + 0.05) * 0.55) + 0.8 * vec2(cos(uTime.z), sin(uTime.z));
  // A flat shape with a broken edge, as a painter lays a shadow over finished grass, not an airbrushed blur.
  float sh = smoothstep(0.53, 0.6, fbm(gp * vec2(1.0, 0.8) + vec2(3.3, 1.7), 4)) * smoothstep(0.0, 0.03, f);
  hc = mix(hc, mix(hc * 0.74, SHADOW * h.a, 0.22), sh * mix(0.2, 0.22, dusk));
  c = lay(c, vec4(hc, h.a));
  // A few seeds of fluff drifting across, catching the light.
  for (int i = 0; i < 7; i++) {
    float fi = float(i);
    float h1 = hash11(fi * 3.17 + 0.3);
    float h2 = hash11(fi * 5.91 + 1.1);
    float h3 = hash11(fi * 7.37 + 2.9);
    float t = fract(uDrift.z + h1);
    float x = mix(-aspect * 0.5 - 0.06, aspect * 0.5 + 0.06, t);
    float y = 0.12 + 0.55 * h2 + 0.025 * sin(6.2832 * (t * 1.5 + h3));
    float r = 0.0016 + 0.0016 * h3;
    float d = length(s - vec2(x, y)) / r;
    float fade = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.92, 1.0, t));
    c = mix(c, mix(GLOW, vec3(1.0), 0.5) * mix(1.0, 0.8, dusk), exp(-d * d) * fade * mix(0.6, 0.35, dusk));
  }
  // A quiet vignette and a static grain (it never changes, so it can't flicker).
  vec2 v = (gl_FragCoord.xy / uRes - 0.5) * vec2(aspect, 1.0) / max(aspect, 1.0);
  c *= mix(vec3(1.0), mix(vec3(0.96, 0.94, 0.9), vec3(0.8, 0.8, 0.9), dusk), clamp(dot(v, v) * 1.2, 0.0, 1.0));
  c += (hash12(gl_FragCoord.xy) - 0.5) * (1.6 / 255.0);
  oColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

/** The base pass each layer starts from (clouds start clear). */
const BASE_FS: Partial<Record<LayerName, string>> = { sky: SKY_FS, hill: HILL_FS };

// --- The host ------------------------------------------------------------------------------------------------------

const FRAME_MS = 1000 / 30;
/** Where the clock starts, and where a still frame is drawn. */
const START_SECONDS = 30;

function compile(gl: WebGL2RenderingContext, type: number, source: string, name: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  if (import.meta.env.DEV) console.warn("[rye-field]", name, gl.getShaderInfoLog(shader));
  gl.deleteShader(shader);
  return null;
}

interface Program {
  program: WebGLProgram;
  u: (name: string) => WebGLUniformLocation | null;
}

function link(gl: WebGL2RenderingContext, vs: string, fs: string, name: string, attribs: string[]): Program | null {
  const v = compile(gl, gl.VERTEX_SHADER, vs, name + " (vertex)");
  const f = compile(gl, gl.FRAGMENT_SHADER, fs, name);
  const program = gl.createProgram();
  if (!v || !f || !program) return null;
  gl.attachShader(program, v);
  gl.attachShader(program, f);
  attribs.forEach((a, i) => gl.bindAttribLocation(program, i, a));
  gl.linkProgram(program);
  gl.deleteShader(v);
  gl.deleteShader(f);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    if (import.meta.env.DEV) console.warn("[rye-field]", name, gl.getProgramInfoLog(program));
    return null;
  }
  const cache = new Map<string, WebGLUniformLocation | null>();
  return {
    program,
    u: (key) => {
      if (!cache.has(key)) cache.set(key, gl.getUniformLocation(program, key));
      return cache.get(key)!;
    },
  };
}

declare global {
  interface Window {
    /** Development builds only: the field's state, its costs and a few levers, for browser checks. */
    __ryeField?: {
      cost: (frames?: number) => Record<string, number>;
      bake: () => Record<string, number>;
      layer: (name: string) => string;
      verify: () => Record<string, boolean>;
      state: () => Record<string, unknown>;
      seek: (seconds: number) => void;
      solo: (layer: number) => void;
    };
  }
}

function readForceMotion(): boolean {
  try {
    return localStorage.getItem("rye-field-motion") === "on";
  } catch {
    return false;
  }
}

/** One baked layer: its texture and where it sits (view units), and its strokes while it is being painted. */
interface Baked {
  tex: WebGLTexture;
  /** The hill's tip weight (0 at a blade's base, 1 at its tip, premultiplied), so the wind bends blades, not ground. */
  mask?: WebGLTexture;
  rect: Rect;
  width: number;
  height: number;
  strokes?: { buffer: WebGLBuffer; count: number };
}

/** A finished (or growing) set of layers, painted for one view, density and theme. */
interface Bake {
  key: string;
  view: FieldView;
  scene: ScenePalette;
  density: number;
  layers: Partial<Record<LayerName, Baked>>;
  ms: Record<string, number>;
  strokes: Record<string, number>;
}

const BAKE_ORDER: LayerName[] = ["sky", "cloudsHigh", "cloudsLow", "hill"];
/** Rows of a base pass, and strokes, painted per frame, so no frame waits long on the bake. */
const STRIP_ROWS = 160;
const STROKE_BATCH = 5000;
type Job =
  | { name: LayerName; kind: "base"; from: number; to: number }
  | { name: LayerName; kind: "strokes"; from: number; to: number }
  | { name: LayerName; kind: "plan" }
  | { name: LayerName; kind: "finish" };

/** Mount the field's canvas in `host` and run it while `isActive()`; does nothing (CSS fallback) without WebGL2. */
function startField(host: HTMLElement, isActive: () => boolean): { update: () => void; stop: () => void } {
  // A fresh canvas per mount: a canvas whose context was lost on unmount can't hand out a new one (StrictMode remounts).
  const canvas = document.createElement("canvas");
  canvas.className = "rye-field-canvas";
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
    powerPreference: "low-power",
  });
  const none = { update: () => {}, stop: () => {} };
  if (!gl) return none;

  // A renderer with no GPU draws one still frame (development builds can keep it moving with
  // localStorage["rye-field-motion"] = "on", for checks in a headless browser).
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const software = isSoftwareRenderer(info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "");
  const forceMotion = import.meta.env.DEV && readForceMotion();
  const still = software && !forceMotion;
  const lite = isLiteDevice(navigator.hardwareConcurrency, window.matchMedia(MOBILE_QUERY).matches) || (software && !import.meta.env.DEV);
  const detail: FieldDetail = lite ? FIELD_DETAIL.lite : FIELD_DETAIL.full;

  let lost = false;
  let quad: WebGLVertexArrayObject | null = null;
  let corners: WebGLVertexArrayObject | null = null;
  let composite: Program | null = null;
  let brush: Program | null = null;
  const basePrograms = new Map<string, Program | null>();
  let current: Bake | null = null;
  let pending: { bake: Bake; queue: Job[] } | null = null;
  let bakeRaf = 0;
  let rebakeTimer = 0;
  let solo = -1;

  const init = (): boolean => {
    composite = link(gl, QUAD_VS, COMPOSITE_FS, "composite", ["aPos"]);
    brush = link(gl, STROKE_VS, STROKE_FS, "brush", ["aCorner", "aA", "aB", "aC", "aD"]);
    if (!composite || !brush) return false;
    quad = gl.createVertexArray();
    gl.bindVertexArray(quad);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    // One triangle that covers the viewport.
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    // A stroke's quad: four corners, each stroke's own data per instance (pointed at when it is drawn).
    corners = gl.createVertexArray();
    gl.bindVertexArray(corners);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    for (let i = 1; i <= 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);
    basePrograms.clear();
    current = null;
    pending = null;
    return true;
  };

  const baseProgram = (name: LayerName): Program | null => {
    const fs = BASE_FS[name];
    if (!fs) return null;
    if (!basePrograms.has(name)) basePrograms.set(name, link(gl, QUAD_VS, fs, name, ["aPos"]));
    return basePrograms.get(name) ?? null;
  };

  const dropLayer = (l: Baked | undefined) => {
    if (!l) return;
    gl.deleteTexture(l.tex);
    if (l.mask) gl.deleteTexture(l.mask);
    if (l.strokes) gl.deleteBuffer(l.strokes.buffer);
    l.strokes = undefined;
  };
  const dropBake = (b: Bake | null) => {
    if (!b) return;
    for (const l of Object.values(b.layers)) dropLayer(l);
    b.layers = {};
  };

  let theme: ScenePalette = DAY;
  const readTheme = () => {
    theme = document.documentElement.getAttribute("data-theme") === "dark" ? DUSK : DAY;
  };

  /** Fits the canvas to the host; true when its size changed (it was cleared and must be drawn again). */
  const fitCanvas = (): boolean => {
    const cssW = host.clientWidth || window.innerWidth;
    const cssH = host.clientHeight || window.innerHeight;
    const size = canvasSize(cssW, cssH, window.devicePixelRatio, detail.maxPixels);
    if (canvas.width === size.width && canvas.height === size.height) return false;
    canvas.width = size.width;
    canvas.height = size.height;
    return true;
  };

  const wantedKey = () => bakeKey(viewFor(canvas.width, canvas.height), canvas.height, theme.dusk);

  const uniformsFor = (p: Program, b: Bake) => {
    const sun = sunFor(b.scene, b.view);
    gl.uniform3fv(p.u("uPal"), shaderPalette(b.scene));
    gl.uniform4f(p.u("uView"), b.view.horizon, b.view.aspect, b.scene.dusk ? 1 : 0, b.view.portrait ? 1 : 0);
    gl.uniform4f(p.u("uSun"), sun[0], sun[1], sun[2], b.view.slope);
  };

  /** The layer's texture, made (and cleared) the first time it is painted into. */
  const layerOf = (b: Bake, name: LayerName): Baked => {
    let layer = b.layers[name];
    if (layer) return layer;
    const rect = layerRect(name, b.view);
    const { width, height } = layerSize(name, b.view, b.density, detail);
    const texture = () => {
      const tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texStorage2D(gl.TEXTURE_2D, Math.floor(Math.log2(Math.max(width, height))) + 1, gl.RGBA8, width, height);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tex;
    };
    layer = { tex: texture(), mask: name === "hill" ? texture() : undefined, rect, width, height };
    b.layers[name] = layer;
    withTarget(layer, () => {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    });
    return layer;
  };

  /** Paints into a layer; `both` also writes its tip-weight mask (the brush's second output), when it has one. */
  const withTarget = (layer: Baked, paint: () => void, both = true) => {
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, layer.tex, 0);
    if (layer.mask) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, layer.mask, 0);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, both ? gl.COLOR_ATTACHMENT1 : gl.NONE]);
    }
    gl.viewport(0, 0, layer.width, layer.height);
    paint();
    if (layer.mask) gl.drawBuffers([gl.COLOR_ATTACHMENT0]);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fbo);
  };

  /** Runs one job of a bake. A "plan" job lays out the layer's strokes and returns the jobs that paint them. */
  const runJob = (b: Bake, job: Job): Job[] => {
    const layer = layerOf(b, job.name);
    if (job.kind === "base") {
      const p = baseProgram(job.name);
      if (!p) return [];
      withTarget(layer, () => {
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, job.from, layer.width, Math.min(job.to, layer.height) - job.from);
        gl.disable(gl.BLEND);
        gl.useProgram(p.program);
        uniformsFor(p, b);
        gl.uniform4f(p.u("uRect"), layer.rect.x, layer.rect.y, layer.rect.w, layer.rect.h);
        gl.uniform2f(p.u("uSize"), layer.width, layer.height);
        gl.bindVertexArray(quad);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        gl.disable(gl.SCISSOR_TEST);
      }, false);
      return [];
    }
    if (job.kind === "plan") {
      const data = paintLayer(job.name, { view: b.view, palette: b.scene, pixel: layer.rect.w / layer.width, lite });
      const count = data.length / STROKE_FLOATS;
      const buffer = gl.createBuffer()!;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      layer.strokes = { buffer, count };
      b.strokes[job.name] = count;
      const jobs: Job[] = [];
      for (let from = 0; from < count; from += STROKE_BATCH) jobs.push({ name: job.name, kind: "strokes", from, to: Math.min(count, from + STROKE_BATCH) });
      return jobs;
    }
    if (job.kind === "strokes") {
      const p = brush;
      const st = layer.strokes;
      if (!p || !st) return [];
      withTarget(layer, () => {
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.useProgram(p.program);
        uniformsFor(p, b);
        gl.uniform4f(p.u("uRect"), layer.rect.x, layer.rect.y, layer.rect.w, layer.rect.h);
        gl.uniform2f(p.u("uSize"), layer.width, layer.height);
        gl.bindVertexArray(corners);
        gl.bindBuffer(gl.ARRAY_BUFFER, st.buffer);
        const stride = STROKE_FLOATS * 4;
        for (let i = 0; i < 4; i++) gl.vertexAttribPointer(i + 1, 4, gl.FLOAT, false, stride, job.from * stride + i * 16);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, job.to - job.from);
        gl.bindVertexArray(null);
        gl.disable(gl.BLEND);
      });
      return [];
    }
    // finish: mipmaps, and the strokes' buffer let go.
    if (layer.strokes) gl.deleteBuffer(layer.strokes.buffer);
    layer.strokes = undefined;
    gl.bindTexture(gl.TEXTURE_2D, layer.tex);
    gl.generateMipmap(gl.TEXTURE_2D);
    if (layer.mask) {
      gl.bindTexture(gl.TEXTURE_2D, layer.mask);
      gl.generateMipmap(gl.TEXTURE_2D);
    }
    return [];
  };

  const jobsFor = (b: Bake): Job[] => {
    const queue: Job[] = [];
    for (const name of BAKE_ORDER) {
      if (BASE_FS[name]) {
        const { height } = layerSize(name, b.view, b.density, detail);
        for (let from = 0; from < height; from += STRIP_ROWS) queue.push({ name, kind: "base", from, to: Math.min(height, from + STRIP_ROWS) });
      }
      queue.push({ name, kind: "plan" }, { name, kind: "finish" });
    }
    return queue;
  };

  const newBake = (): Bake => {
    const view = viewFor(canvas.width, canvas.height);
    return { key: wantedKey(), view, scene: theme, density: canvas.height, layers: {}, ms: {}, strokes: {} };
  };

  const finishBake = (b: Bake) => {
    dropBake(current);
    current = b;
    pending = null;
    draw();
    // Fades the CSS fallback out as the canvas fades in.
    host.setAttribute("data-live", "");
    update();
  };

  /** Paints a few jobs a frame (about 12 ms of work), so no frame waits long; the old bake (or the fallback) shows. */
  const bakeStep = () => {
    bakeRaf = 0;
    if (lost || !pending) return;
    const t0 = performance.now();
    while (pending.queue.length && performance.now() - t0 < 12) {
      const job = pending.queue.shift()!;
      const t1 = performance.now();
      const more = runJob(pending.bake, job);
      pending.queue.unshift(...more);
      pending.bake.ms[job.name] = (pending.bake.ms[job.name] ?? 0) + (performance.now() - t1);
      // A batch of strokes is the most to do in one frame.
      if (job.kind === "strokes") break;
    }
    if (pending.queue.length) bakeRaf = requestAnimationFrame(bakeStep);
    else finishBake(pending.bake);
  };

  const startBake = () => {
    if (lost) return;
    if (pending) dropBake(pending.bake);
    const bake = newBake();
    pending = { bake, queue: jobsFor(bake) };
    if (!bakeRaf) bakeRaf = requestAnimationFrame(bakeStep);
  };

  let seconds = START_SECONDS;

  const draw = () => {
    const b = current;
    if (lost || !composite || !b) return;
    const p = composite;
    const m = fieldMotion(seconds);
    const cam = cameraAt(m.phase);
    const drift = cloudDrift(seconds);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.disable(gl.BLEND);
    gl.useProgram(p.program);
    uniformsFor(p, b);
    LAYERS.forEach((l, i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, b.layers[l.name]!.tex);
      gl.uniform1i(p.u(`uL${i}`), i);
    });
    gl.activeTexture(gl.TEXTURE0 + LAYERS.length);
    gl.bindTexture(gl.TEXTURE_2D, b.layers.hill!.mask!);
    gl.uniform1i(p.u("uTip"), LAYERS.length);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform4fv(p.u("uRects"), new Float32Array(LAYERS.flatMap((l) => {
      const r = b.layers[l.name]!.rect;
      return [r.x, r.y, r.w, r.h];
    })));
    gl.uniform1fv(p.u("uDepth"), new Float32Array(LAYERS.map((l) => l.depth)));
    gl.uniform2f(p.u("uRes"), canvas.width, canvas.height);
    gl.uniform4f(p.u("uCam"), cam.x, cam.y, cam.zoom - 1, 0);
    gl.uniform4f(p.u("uDrift"), drift[0], drift[1], m.fluff, canvas.width / canvas.height);
    gl.uniform4f(p.u("uWind"), ...m.wind);
    gl.uniform4f(p.u("uTime"), m.twinkle, m.breath, m.shadow, 0);
    gl.uniform1i(p.u("uSolo"), solo);
    gl.bindVertexArray(quad);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
  };

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  let raf = 0;
  let last = 0;
  let sinceDraw = 0;
  const shouldRun = () => !!current && !lost && !still && isActive() && !document.hidden && !reducedMotion.matches;
  const frame = (now: number) => {
    raf = 0;
    if (!shouldRun()) return;
    // Clamp the step so a stalled tab resumes where it left off rather than jumping ahead.
    const step = last ? Math.min(now - last, 100) : 0;
    last = now;
    sinceDraw += step;
    if (sinceDraw >= FRAME_MS) {
      seconds += sinceDraw / 1000;
      sinceDraw = 0;
      draw();
    }
    raf = requestAnimationFrame(frame);
  };
  function update() {
    if (shouldRun()) {
      if (!raf) {
        last = 0;
        raf = requestAnimationFrame(frame);
      }
    } else if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  if (!init()) {
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return none;
  }
  readTheme();
  host.append(canvas);
  fitCanvas();
  startBake();

  const onResize = () => {
    if (lost) return;
    if (fitCanvas()) draw();
    // A different shape or density is baked again once the window settles; small changes keep the bake.
    window.clearTimeout(rebakeTimer);
    const key = wantedKey();
    if (key !== (pending?.bake.key ?? current?.key)) rebakeTimer = window.setTimeout(startBake, 220);
  };
  const resizeObserver = new ResizeObserver(onResize);
  resizeObserver.observe(host);
  const themeObserver = new MutationObserver(() => {
    const before = theme;
    readTheme();
    if (theme !== before) startBake();
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  document.addEventListener("visibilitychange", update);
  reducedMotion.addEventListener("change", update);

  const onLost = (event: Event) => {
    event.preventDefault();
    lost = true;
    if (bakeRaf) cancelAnimationFrame(bakeRaf);
    bakeRaf = 0;
    update();
    canvas.hidden = true;
    host.removeAttribute("data-live");
  };
  const onRestored = () => {
    lost = false;
    if (!init()) return;
    canvas.hidden = false;
    fitCanvas();
    startBake();
  };
  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);

  if (import.meta.env.DEV) {
    const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    const readLayer = (l: Baked): Uint8Array => {
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, l.tex, 0);
      const out = new Uint8Array(l.width * l.height * 4);
      gl.readPixels(0, 0, l.width, l.height, gl.RGBA, gl.UNSIGNED_BYTE, out);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(fbo);
      return out;
    };
    /** Paints one whole layer of a bake, job after job, waiting for the GPU after each (for timing). */
    const bakeWhole = (b: Bake, name: LayerName, timed: Record<string, number>) => {
      const queue = jobsFor(b).filter((j) => j.name === name);
      let ms = 0;
      while (queue.length) {
        const job = queue.shift()!;
        const t0 = performance.now();
        queue.unshift(...runJob(b, job));
        sync();
        const dt = performance.now() - t0;
        ms += dt;
        timed.longestJob = Math.max(timed.longestJob ?? 0, Math.round(dt));
      }
      timed[name] = Math.round(ms);
      return ms;
    };
    window.__ryeField = {
      // Draws `frames` frames back to back, waiting for each (reading a pixel back makes Chrome wait): ms per frame.
      cost: (frames = 5) => {
        sync();
        const t0 = performance.now();
        for (let i = 0; i < frames; i++) {
          seconds += 1 / 30;
          draw();
          sync();
        }
        return { frame: Math.round(((performance.now() - t0) / frames) * 10) / 10 };
      },
      // Paints everything again, job by job, waiting for each: ms per layer, the longest job, and in all.
      bake: () => {
        const b = newBake();
        const out: Record<string, number> = {};
        sync();
        let total = 0;
        for (const name of BAKE_ORDER) total += bakeWhole(b, name, out);
        out.total = Math.round(total);
        for (const [k, v] of Object.entries(b.strokes)) out[`strokes.${k}`] = v;
        b.ms = out;
        dropBake(current);
        current = b;
        draw();
        return out;
      },
      // One baked layer as a PNG address (premultiplied, upside down as GL stores it).
      layer: (name: string) => {
        const l = current?.layers[name as LayerName];
        if (!l) return "";
        const px = readLayer(l);
        const c = document.createElement("canvas");
        c.width = l.width;
        c.height = l.height;
        const ctx = c.getContext("2d")!;
        const img = ctx.createImageData(l.width, l.height);
        for (let i = 0; i < px.length; i += 4) {
          img.data[i] = px[i];
          img.data[i + 1] = px[i + 1];
          img.data[i + 2] = px[i + 2];
          img.data[i + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);
        return c.toDataURL("image/png");
      },
      // Paints every layer twice and compares the pixels.
      verify: () => {
        const a = newBake();
        const b = newBake();
        const out: Record<string, boolean> = {};
        for (const name of BAKE_ORDER) {
          bakeWhole(a, name, {});
          bakeWhole(b, name, {});
          const x = readLayer(a.layers[name]!);
          const y = readLayer(b.layers[name]!);
          out[name] = x.length === y.length && x.every((v, i) => v === y[i]);
        }
        dropBake(a);
        dropBake(b);
        return out;
      },
      state: () => ({
        baked: !!current && !pending,
        lite,
        software,
        still,
        canvas: [canvas.width, canvas.height],
        key: current?.key,
        layers: current ? Object.fromEntries(Object.entries(current.layers).map(([k, l]) => [k, [l!.width, l!.height]])) : null,
        bakeMs: current ? Object.fromEntries(Object.entries(current.ms).map(([k, v]) => [k, Math.round(v)])) : null,
        strokes: current?.strokes,
        bakeMB: current ? Math.round((bakeBytes(current.view, current.density, detail) / 1048576) * 10) / 10 : null,
        seconds,
        running: raf !== 0,
        theme: theme === DUSK ? "dusk" : "day",
      }),
      seek: (s: number) => {
        seconds = s;
        draw();
      },
      // Draws the layers only up to one: 0 the sky, 2 the clouds (−1 everything).
      solo: (layer: number) => {
        solo = layer;
        draw();
      },
    };
  }

  return {
    update,
    stop: () => {
      if (raf) cancelAnimationFrame(raf);
      if (bakeRaf) cancelAnimationFrame(bakeRaf);
      window.clearTimeout(rebakeTimer);
      raf = 0;
      bakeRaf = 0;
      lost = true;
      resizeObserver.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", update);
      reducedMotion.removeEventListener("change", update);
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      canvas.remove();
      host.removeAttribute("data-live");
      if (import.meta.env.DEV) delete window.__ryeField;
    },
  };
}
