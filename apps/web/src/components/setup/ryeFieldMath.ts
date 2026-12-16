// The welcome page's painted landscape (RyeField.tsx): the pure parts, kept apart so they can be tested
// (packages/agent-core/tests/rye-field.test.ts). No DOM, no WebGL.
//
// Coordinates: "view units" are screen heights. x is 0 at the screen's middle (the screen spans ±aspect/2), y is 0 at
// its foot and 1 at its top.

/**
 * The detail of each path. `maxPixels` caps the canvas (the display buffer, at most 2× DPR); the layers are baked at
 * the canvas's density times `bake` times each layer's own scale. The lite path bakes smaller and caps lower.
 */
export const FIELD_DETAIL = {
  full: { maxPixels: 4_200_000, bake: 1 },
  lite: { maxPixels: 1_300_000, bake: 0.75 },
} as const;

export type FieldDetail = (typeof FIELD_DETAIL)[keyof typeof FIELD_DETAIL];

/** Small devices (four cores or fewer, or a phone-width window) take the lighter path. */
export function isLiteDevice(cores: number | undefined, phoneWidth: boolean): boolean {
  return (cores || 8) <= 4 || phoneWidth;
}

/** Whether WebGL is drawn on the processor (no GPU): SwiftShader, llvmpipe, Microsoft's Basic Render Driver… */
export function isSoftwareRenderer(renderer: string): boolean {
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(renderer);
}

/**
 * The canvas's buffer for `cssWidth` × `cssHeight`: at most 2× the device's pixel ratio, then held under `maxPixels`
 * so a huge window costs no more than a large one.
 */
export function canvasSize(cssWidth: number, cssHeight: number, dpr: number, maxPixels: number): { width: number; height: number } {
  const ratio = Math.min(Math.max(dpr || 1, 1), 2);
  let width = Math.max(1, cssWidth * ratio);
  let height = Math.max(1, cssHeight * ratio);
  const over = (width * height) / maxPixels;
  if (over > 1) {
    const shrink = Math.sqrt(over);
    width /= shrink;
    height /= shrink;
  }
  return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
}

// --- The framing ---------------------------------------------------------------------------------------------------

export interface FieldView {
  /** Where the hill's crest meets the sky at the screen's middle, as a share of the height from the foot. */
  horizon: number;
  /** How much the crest rises across the screen (view units per view unit, toward the right). */
  slope: number;
  aspect: number;
  portrait: boolean;
}

/**
 * The hill fills the lower quarter, its crest rising gently to the right; the content sits in the sky above it (on a
 * wide screen the welcome's last line ends about a third of the way up, so the crest stays under it).
 */
export function viewFor(width: number, height: number): FieldView {
  const aspect = Math.max(0.2, width / Math.max(1, height));
  const portrait = aspect < 0.87;
  return { horizon: portrait ? 0.27 : 0.25, slope: portrait ? 0.06 : 0.05, aspect, portrait };
}

/** The highest the crest reaches anywhere on screen (its slope plus its swell, see crestAt). */
export function crestTop(view: FieldView): number {
  return view.horizon + view.slope * (view.aspect / 2 + LAYER_MARGIN) + CREST_SWELL;
}

/** How far the crest's own undulation rises above its line. */
export const CREST_SWELL = 0.03;

/** The crest's swell at x, 0–1: a slow rise and fall with a few smaller ones on it (sums of sines, mirrored in GLSL). */
export function crestSwell(x: number): number {
  const slow = 0.5 + 0.5 * Math.sin(x * 2.3 + 0.9);
  const small = 0.5 + 0.25 * Math.sin(x * 5.1 + 1.3) + 0.15 * Math.sin(x * 11.7 + 0.4) + 0.1 * Math.sin(x * 23.3 + 2.1);
  return 0.6 * slow + 0.4 * small;
}

/** Where the hill's crest meets the sky at x (view units). Mirrored in the shaders' crest(). */
export function crestAt(x: number, view: FieldView): number {
  return view.horizon + view.slope * x + CREST_SWELL * crestSwell(x);
}

/** The GLSL of crestAt, for the shaders (uView.x is the horizon, uSun.w the slope). */
export const CREST_GLSL = `
float crest(float x) {
  float slow = 0.5 + 0.5 * sin(x * 2.3 + 0.9);
  float small = 0.5 + 0.25 * sin(x * 5.1 + 1.3) + 0.15 * sin(x * 11.7 + 0.4) + 0.1 * sin(x * 23.3 + 2.1);
  return uView.x + uSun.w * x + ${CREST_SWELL.toFixed(4)} * (0.6 * slow + 0.4 * small);
}`;

// --- Layers ----------------------------------------------------------------------------------------------------------

export type LayerName = "sky" | "cloudsHigh" | "cloudsLow" | "hill";

export interface LayerSpec {
  name: LayerName;
  /** Bake density, relative to the canvas's (smooth layers need fewer pixels). */
  scale: number;
  /** Parallax: 0 never moves with the camera, 1 moves with it fully. */
  depth: number;
}

/** The layers, back to front (the order they are composited in). */
export const LAYERS: readonly LayerSpec[] = [
  { name: "sky", scale: 0.5, depth: 0 },
  { name: "cloudsHigh", scale: 0.8, depth: 0.03 },
  { name: "cloudsLow", scale: 0.8, depth: 0.06 },
  { name: "hill", scale: 1, depth: 0.6 },
];

/**
 * How the cloud banks drift: slowly to and fro across `reach` (view units) over `period` seconds, so the composition
 * (big masses in the corners, open sky behind the text) holds while they move.
 */
export const CLOUD_DRIFT = {
  cloudsHigh: { reach: 0.045, period: 340 },
  cloudsLow: { reach: 0.07, period: 230 },
} as const;

/** Extra room baked round every layer, so the camera's drift and the wind never show an edge. */
export const LAYER_MARGIN = 0.035;

/** A rectangle in view units. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Where each layer is baked, in view units. Every layer covers the screen across (the clouds their drift too). */
export function layerRect(name: LayerName, view: FieldView): Rect {
  const m = LAYER_MARGIN;
  const left = -view.aspect / 2 - m;
  const full = view.aspect + 2 * m;
  const H = view.horizon;
  switch (name) {
    case "sky":
      return { x: left, y: H - 0.12, w: full, h: 1 + m - (H - 0.12) };
    case "cloudsHigh": {
      const r = CLOUD_DRIFT.cloudsHigh.reach;
      return { x: left - r, y: 0.5, w: full + 2 * r, h: 1 + m - 0.5 };
    }
    case "cloudsLow": {
      const r = CLOUD_DRIFT.cloudsLow.reach;
      return { x: left - r, y: H - 0.08, w: full + 2 * r, h: 0.6 - (H - 0.08) };
    }
    case "hill":
      return { x: left, y: -m, w: full, h: crestTop(view) + 0.03 + 2 * m };
  }
}

/** A layer's texture size for a canvas of `density` pixels per view unit (its height in pixels). */
export function layerSize(name: LayerName, view: FieldView, density: number, detail: FieldDetail): { width: number; height: number } {
  const spec = LAYERS.find((l) => l.name === name)!;
  const r = layerRect(name, view);
  const d = density * detail.bake * spec.scale;
  return { width: Math.max(2, Math.round(r.w * d)), height: Math.max(2, Math.round(r.h * d)) };
}

/** Bytes of GPU memory the baked layers take (RGBA8 with mipmaps). */
export function bakeBytes(view: FieldView, density: number, detail: FieldDetail): number {
  let bytes = 0;
  for (const l of LAYERS) {
    const s = layerSize(l.name, view, density, detail);
    bytes += s.width * s.height * 4 * (4 / 3);
  }
  return Math.round(bytes);
}

/** A bake is redone when the framing or the density changes this much (small resizes keep the bake). */
export function bakeKey(view: FieldView, density: number, dusk: boolean): string {
  return `${dusk ? "dusk" : "day"}:${view.portrait ? "p" : "l"}:${Math.round(view.aspect * 12)}:${Math.round(Math.log2(Math.max(1, density)) * 6)}`;
}

// --- Time ------------------------------------------------------------------------------------------------------------

const TAU = Math.PI * 2;
export const wrap = (value: number, period: number) => ((value % period) + period) % period;

/** The camera's slow drift and push-in: one whole loop takes this many seconds. */
export const CAMERA_PERIOD = 96;
/** Seconds a floating seed takes to cross. */
export const FLUFF_PERIOD = 40;
/** Seconds the cloud shadows take to slide once across the hill (they loop). */
export const SHADOW_PERIOD = 150;
/**
 * The wind's components, in cycles a second. Kept slow: brightness that turns more than about twice a second reads
 * as flicker, so even the quickest here turns a little under once every five seconds.
 */
export const WIND_HZ = { wave: 0.05, gust: 0.09, sway: 0.18, swell: 0.035 } as const;
/** The stars' slow twinkle and the sun's breathing, in cycles a second. */
export const TWINKLE_HZ = 0.1;
export const BREATH_HZ = 0.045;

export interface FieldMotion {
  /** Where the camera is in its loop, 0–1. */
  phase: number;
  /** The wind's phases, each 0–2π: waves of light rolling over the grass, the gusts, the blades' sway, the swell. */
  wind: [number, number, number, number];
  /** Floating seeds' clock, 0–1. */
  fluff: number;
  /** The cloud shadows' slide over the hill, 0–2π. */
  shadow: number;
  /** The stars' twinkle and the sun's breathing, 0–2π. */
  twinkle: number;
  breath: number;
}

/**
 * Where everything is after `seconds`, every value wrapped to the period it repeats on, so the GPU never sees a large
 * number and nothing jumps when a value wraps.
 */
export function fieldMotion(seconds: number): FieldMotion {
  const s = Math.max(0, seconds);
  return {
    phase: wrap(s / CAMERA_PERIOD, 1),
    wind: [wrap(s * TAU * WIND_HZ.wave, TAU), wrap(s * TAU * WIND_HZ.gust, TAU), wrap(s * TAU * WIND_HZ.sway, TAU), wrap(s * TAU * WIND_HZ.swell, TAU)],
    fluff: wrap(s / FLUFF_PERIOD, 1),
    shadow: wrap((s / SHADOW_PERIOD) * TAU, TAU),
    twinkle: wrap(s * TAU * TWINKLE_HZ, TAU),
    breath: wrap(s * TAU * BREATH_HZ, TAU),
  };
}

/** How far the high and low cloud banks have drifted after `seconds` (each within ±its reach, see CLOUD_DRIFT). */
export function cloudDrift(seconds: number): [number, number] {
  const s = Math.max(0, seconds);
  const { cloudsHigh: hi, cloudsLow: lo } = CLOUD_DRIFT;
  return [hi.reach * Math.sin(TAU * wrap(s / hi.period, 1)), lo.reach * Math.sin(TAU * wrap(s / lo.period, 1) + 1.3)];
}

/** The camera's drift: sideways, a slight bob, and a push in (zoom − 1), all at full parallax (depth 1). */
export const CAMERA = { sway: 0.012, bob: 0.004, push: 0.022 } as const;

/**
 * The camera on its loop: a slow sideways drift, a slight bob and a push in and back out, smooth everywhere and the
 * same at phase 0 and 1, so it loops without a seam.
 */
export function cameraAt(phase: number): { x: number; y: number; zoom: number } {
  const a = TAU * phase;
  return {
    x: CAMERA.sway * Math.sin(a),
    y: CAMERA.bob * Math.sin(2 * a),
    zoom: 1 + CAMERA.push * (0.5 - 0.5 * Math.cos(a)),
  };
}

/**
 * Where a screen point (view units) samples a layer of parallax `depth` for the camera `cam`: the camera's offset
 * scaled by depth, and the push in, about the horizon's middle. Mirrored in the composite shader.
 */
export function layerPoint(x: number, y: number, depth: number, cam: { x: number; y: number; zoom: number }, view: FieldView): { x: number; y: number } {
  const z = 1 + (cam.zoom - 1) * depth;
  return { x: (x - cam.x * depth) / z, y: view.horizon + (y - view.horizon - cam.y * depth) / z };
}

/** The most the wind moves the grass's pixels, in view units (the composite shader's amplitude). */
export const WIND_AMPLITUDE = { grass: 0.0065 } as const;
