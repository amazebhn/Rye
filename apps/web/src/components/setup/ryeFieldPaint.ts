// The welcome page's painted landscape (RyeField.tsx): where every brush stroke goes and what colour it is. Pure (no
// DOM, no WebGL), seeded, so the same view paints the same picture; tested in
// packages/agent-core/tests/rye-field.test.ts.
//
// A layer is painted the way a background painter works in gouache: block in the masses of value, then mid strokes,
// then detail and highlights, then the edges. Colours are chosen per value zone from the scene's palette (never lit by
// a formula), each stroke nudged a little off its zone's colour.
import { crestAt, layerRect, type FieldView, type LayerName } from "./ryeFieldMath";

export type RGB = [number, number, number];

/** Floats per stroke: x, y (its root), angle, length · width, bend, seed, kind · r, g, b, alpha · soft, dry, taper, grain. */
export const STROKE_FLOATS = 16;

/** The brush each stroke is made with (the stroke shader's `kind`). */
export const BRUSH = {
  /** A flat brush: blunt start, streaky with bristles, tapering at the end by `taper`. */
  flat: 0,
  /** A flicked grass stroke: a full root narrowing to a point, curving over at the tip by `bend`. */
  flick: 1,
  /** A wash: a round, uneven puddle of thinned paint, darker where it dries at its rim. */
  wash: 2,
  /** A dry-brush wisp: long, broken, tapering both ends. */
  wisp: 3,
  /**
   * A blade of grass, painted from its foot up: widest and darkest at the foot, narrowing to a fine light tip (the depth of
   * that ramp is `taper`), bending over by `bend`. Its tip weight goes into the hill's mask, so the wind moves only tips.
   */
  blade: 4,
} as const;

// --- Palettes ----------------------------------------------------------------------------------------------------------

const hex = (value: string): RGB => {
  const n = parseInt(value.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
};

/** A scene's colours: the sky and the light the shaders need, then the painter's colours per value zone. */
export interface ScenePalette {
  dusk: boolean;
  /** The sun's glow: x (times the screen's half width), height above the horizon, radius (view units). */
  sun: [number, number, number];
  skyTop: RGB; skyMid: RGB; skyLow: RGB; glow: RGB; haze: RGB; star: RGB;
  cloudDeep: RGB; cloudShade: RGB; cloudTeal: RGB; cloudMid: RGB; cloudLit: RGB; cloudHigh: RGB;
  cloudWarm: RGB; cloudPink: RGB; cloudFar: RGB; cloudLavender: RGB;
  grassBase: RGB; grassDeep: RGB; grassDark: RGB; grassCool: RGB; grassMid: RGB; grassLight: RGB; grassPale: RGB;
  grassTip: RGB; dryMauve: RGB; dryOchre: RGB; crestHaze: RGB; rim: RGB; speck: RGB;
  /** The cloud shadows sliding over the hill, and the gusts' sheen. */
  shadow: RGB; sheen: RGB;
}

const palette = (dusk: boolean, sun: [number, number, number], c: Record<string, string>): ScenePalette =>
  ({ dusk, sun, ...Object.fromEntries(Object.entries(c).map(([k, v]) => [k, hex(v)])) }) as ScenePalette;

// A summer afternoon: turquoise overhead fading to a warm cream at the horizon; cumulus with cool blue-grey bellies and
// cream tops going peach toward the low sun at the left; the hill's grass in masses of deep and yellow green, with dry
// mauve and ochre patches. Sampled from the user's reference, then adjusted by eye.
export const DAY = palette(false, [-0.74, 0.06, 0.55], {
  skyTop: "#5fbcc4", skyMid: "#9dd3ce", skyLow: "#e4dcc0", glow: "#f1cfb4", haze: "#cfd8c4", star: "#fff6e0",
  cloudDeep: "#73808e", cloudShade: "#87939e", cloudTeal: "#87a9ad", cloudMid: "#b9bcb7", cloudLit: "#ebe4d1",
  cloudHigh: "#f8f2e3", cloudWarm: "#e8ad8a", cloudPink: "#e6bfb3", cloudFar: "#97a8b3", cloudLavender: "#9893ad",
  grassBase: "#507a35", grassDeep: "#2d4521", grassDark: "#41602a", grassCool: "#3b5c3e", grassMid: "#5b8b3b",
  grassLight: "#77a043", grassPale: "#a1c35c", grassTip: "#cbdc8d", dryMauve: "#b39390", dryOchre: "#ad9f5b",
  crestHaze: "#a4b98c", rim: "#e9d9a6", speck: "#eef0d8", shadow: "#36503a", sheen: "#c6dc86",
});

// Blue hour: a deep teal-to-indigo sky with a few stars and the last warm light low at the left; clouds with deep
// blue-grey bellies, warm only along the edges that face the set sun; a dark cool hill with a warm rim on its crest.
export const DUSK = palette(true, [-0.74, -0.02, 0.55], {
  skyTop: "#081330", skyMid: "#14355a", skyLow: "#33466e", glow: "#a2625c", haze: "#2c3c5e", star: "#f4f0ff",
  cloudDeep: "#121836", cloudShade: "#1c2448", cloudTeal: "#1b3150", cloudMid: "#2c3663", cloudLit: "#434c7d",
  cloudHigh: "#56609a", cloudWarm: "#cf8a6b", cloudPink: "#a96a6c", cloudFar: "#2a3560", cloudLavender: "#2c2a55",
  grassBase: "#122830", grassDeep: "#07111a", grassDark: "#0e1f29", grassCool: "#102536", grassMid: "#183439",
  grassLight: "#22474a", grassPale: "#2f5c5a", grassTip: "#4d7774", dryMauve: "#2e2a3d", dryOchre: "#2b3434",
  crestHaze: "#263553", rim: "#c08262", speck: "#4c5d6a", shadow: "#03080c", sheen: "#2c4a48",
});

// --- Noise and chance ---------------------------------------------------------------------------------------------------

/** A seeded random number generator (mulberry32): the same seed, the same sequence. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(x: number, y: number, s: number): number {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(s | 0, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth value noise, 0–1. */
export function noise2(x: number, y: number, s = 0): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy, s);
  const b = hash2(ix + 1, iy, s);
  const c = hash2(ix, iy + 1, s);
  const d = hash2(ix + 1, iy + 1, s);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

/** Fractal value noise, 0–1. */
export function fbm2(x: number, y: number, s = 0, octaves = 3): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * noise2(x, y, s + i * 17);
    norm += amp;
    x = x * 2.03 + 1.7;
    y = y * 2.03 + 9.2;
    amp *= 0.5;
  }
  return sum / norm;
}

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** A colour nudged off its value: a little lighter or darker, a little warmer or cooler, as mixed paint is. */
function nudge(c: RGB, r: () => number, amount: number): RGB {
  const v = 1 + (r() - 0.5) * amount;
  const w = (r() - 0.5) * amount * 0.5;
  return [clamp(c[0] * v + w * 0.6), clamp(c[1] * v + w * 0.15), clamp(c[2] * v - w * 0.5)];
}

// --- The sky's colour (mirrored in the sky shader) ------------------------------------------------------------------

/** The sky's colour at a point: a vertical gradient and the sun's warm glow. Mirrored in RyeField's SKY_FS. */
export function skyColour(p: ScenePalette, view: FieldView, x: number, y: number): RGB {
  const H = view.horizon;
  const t = clamp((y - H) / (1 - H));
  let c = mix(p.skyLow, p.skyMid, smooth(0, 0.45, t));
  c = mix(c, p.skyTop, smooth(0.35, 1, t));
  const sx = p.sun[0] * view.aspect * 0.5;
  const sy = H + p.sun[1];
  const dx = (x - sx) / (p.sun[2] * 1.6);
  const dy = (y - sy) / (p.sun[2] * 0.6);
  const g = Math.exp(-(dx * dx + dy * dy) * 1.5);
  return mix(c, p.glow, g * (p.dusk ? 0.75 : 0.55));
}

/** How near the sun's side a point is, 0–1. */
const sunward = (p: ScenePalette, view: FieldView, x: number) => {
  const d = (x - p.sun[0] * view.aspect * 0.5) / (0.55 + 0.25 * view.aspect);
  return Math.exp(-d * d);
};

// --- Strokes ----------------------------------------------------------------------------------------------------------

interface StrokeSpec {
  x: number; y: number; angle: number; length: number; width: number; bend?: number; kind: number;
  colour: RGB; alpha: number; soft?: number; dry?: number; taper?: number; grain?: number;
}

class Strokes {
  private data: number[] = [];
  private n = 0;
  constructor(private readonly r: () => number) {}
  get count() { return this.n; }
  add(s: StrokeSpec) {
    this.data.push(
      s.x, s.y, s.angle, s.length,
      s.width, s.bend ?? 0, Math.floor(this.r() * 997) + 0.5, s.kind,
      s.colour[0], s.colour[1], s.colour[2], clamp(s.alpha),
      clamp(s.soft ?? 0.3), clamp(s.dry ?? 0), clamp(s.taper ?? 0.5), clamp(s.grain ?? 0.5),
    );
    this.n++;
  }
  /** A wash dab centred on (cx, cy): `rx` along `angle`, `ry` across. */
  dab(cx: number, cy: number, rx: number, ry: number, angle: number, colour: RGB, alpha: number, soft = 0.5, dry = 0.1, grain = 0.5) {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    this.add({ x: cx - c * rx, y: cy - s * rx, angle, length: 2 * rx, width: ry, kind: BRUSH.wash, colour, alpha, soft, dry, grain });
  }
  done(): Float32Array { return new Float32Array(this.data); }
}

/** What a layer's painting needs: its view, its palette, the size of one of its pixels (view units), the lite path. */
export interface PaintContext {
  view: FieldView;
  palette: ScenePalette;
  pixel: number;
  lite: boolean;
}

/** Every stroke of a layer, in the order they are laid down (STROKE_FLOATS floats each). */
export function paintLayer(name: LayerName, ctx: PaintContext): Float32Array {
  const seed = { sky: 11, cloudsHigh: 23, cloudsLow: 37, hill: 51 }[name] + (ctx.palette.dusk ? 1000 : 0);
  const s = new Strokes(rng(seed * 7919 + (ctx.view.portrait ? 3 : 0)));
  if (name === "sky") paintSky(s, ctx);
  else if (name === "hill") paintHill(s, ctx);
  else for (const cloud of cloudPlan(name, ctx.view)) paintCloud(s, ctx, cloud);
  return s.done();
}

// --- The sky ------------------------------------------------------------------------------------------------------------

/** Broad horizontal washes over the shader's gradient, so the sky reads as brushed paint; a soft high haze. */
function paintSky(s: Strokes, { view, palette: p, pixel, lite }: PaintContext) {
  const r = rng(101 + (p.dusk ? 7 : 0));
  const rect = layerRect("sky", view);
  const rows = lite ? 34 : 52;
  for (let i = 0; i < rows; i++) {
    const y = rect.y + (rect.h * (i + r())) / rows;
    const h = (y - view.horizon) / (1 - view.horizon);
    let x = rect.x - 0.1 * r();
    while (x < rect.x + rect.w) {
      const length = 0.18 + 0.45 * r();
      const width = Math.max(4 * pixel, 0.012 + 0.03 * r());
      const yy = y + (r() - 0.5) * 0.03;
      let c = skyColour(p, view, x + length / 2, yy + (r() - 0.5) * 0.05);
      // Now and then a lighter, hazier pull of paint low down, or a deeper one high up.
      if (r() < 0.3) c = mix(c, h < 0.4 ? p.haze : p.skyTop, 0.18 * r());
      s.add({
        x, y: yy, angle: (r() - 0.5) * 0.05, length, width, kind: BRUSH.flat, colour: nudge(c, r, 0.035),
        alpha: 0.22 + 0.3 * r(), soft: 0.8, dry: 0.25 + 0.3 * r(), taper: 0.6, grain: 0.7,
      });
      x += length * (0.45 + 0.4 * r());
    }
  }
  // A soft high haze: a few long thin pulls of pale colour, never dense.
  const hazeN = p.dusk ? 8 : 14;
  for (let i = 0; i < hazeN; i++) {
    const y = 0.72 + 0.24 * r();
    const x = rect.x + rect.w * r();
    const c = mix(skyColour(p, view, x, y), p.dusk ? p.cloudLit : p.cloudLit, 0.35);
    s.add({
      x, y, angle: 0.02 + (r() - 0.5) * 0.06, length: 0.15 + 0.3 * r(), width: 0.008 + 0.014 * r(), bend: (r() - 0.5) * 0.05,
      kind: BRUSH.wisp, colour: c, alpha: (p.dusk ? 0.08 : 0.12) + 0.1 * r(), soft: 0.9, dry: 0.7, taper: 1, grain: 0.9,
    });
  }
}

// --- Clouds -------------------------------------------------------------------------------------------------------------

/** One cloud to paint: its middle and base, size, how warm toward the sun and how hazy (far) it is. */
export interface CloudPlan {
  x: number;
  base: number;
  width: number;
  height: number;
  seed: number;
  warm: number;
  haze: number;
  /** A near, big mass (full treatment) or a far one at the horizon (fewer, softer strokes). */
  near: boolean;
}

/**
 * Where the clouds go: big masses in the top corners and low hazy ones at the horizon's sides, leaving the sky behind
 * the welcome's text open. On a phone the big masses keep to the very top, above the paragraph.
 */
export function cloudPlan(name: LayerName, view: FieldView): CloudPlan[] {
  const A = view.aspect / 2;
  const H = view.horizon;
  if (name === "cloudsHigh") {
    if (view.portrait) {
      return [
        { x: -A + 0.02, base: 0.905, width: 0.5, height: 0.17, seed: 3, warm: 0.3, haze: 0, near: true },
        { x: A + 0.04, base: 0.875, width: 0.46, height: 0.16, seed: 8, warm: 0.1, haze: 0, near: true },
      ];
    }
    // Wide, flattened masses streaming off the sides, a long flat streak ahead of each (like a band of cloud strung
    // out by the wind), and a thin one high in the middle.
    return [
      { x: -A + 0.08, base: 0.765, width: 1.0, height: 0.27, seed: 1, warm: 0.35, haze: 0, near: true },
      { x: A - 0.08, base: 0.7, width: 0.96, height: 0.23, seed: 5, warm: 0.15, haze: 0, near: true },
      { x: -A + 0.12, base: 0.65, width: Math.min(0.5, A * 0.55), height: 0.045, seed: 29, warm: 0.5, haze: 0.08, near: true },
      { x: A - 0.05, base: 0.64, width: Math.min(0.44, A * 0.5), height: 0.04, seed: 31, warm: 0.3, haze: 0.1, near: true },
      { x: A * 0.3 + 0.02, base: 0.915, width: 0.32, height: 0.05, seed: 9, warm: 0.05, haze: 0.3, near: false },
    ];
  }
  if (name === "cloudsLow") {
    if (view.portrait) {
      return [
        { x: -A + 0.06, base: H - 0.015, width: 0.38, height: 0.12, seed: 21, warm: 1, haze: 0.35, near: false },
        { x: A - 0.02, base: H + 0.01, width: 0.3, height: 0.07, seed: 24, warm: 0.2, haze: 0.45, near: false },
      ];
    }
    return [
      { x: -A + 0.26, base: H - 0.025, width: 0.7, height: 0.17, seed: 13, warm: 1, haze: 0.04, near: false },
      { x: A - 0.32, base: H + 0.012, width: 0.42, height: 0.075, seed: 17, warm: 0.2, haze: 0.45, near: false },
      { x: 0.12, base: H - 0.005, width: 0.2, height: 0.04, seed: 19, warm: 0.4, haze: 0.6, near: false },
    ];
  }
  return [];
}

interface Lobe {
  x: number;
  y: number;
  rx: number;
  ry: number;
  /** How high in its cloud, 0 (the base) to 1 (the top). */
  rel: number;
}

/** A cloud's billows: a row of wide flattened ones along the base, smaller puffier ones heaped on them, leaning. */
export function cloudLobes(plan: CloudPlan): Lobe[] {
  const r = rng(plan.seed * 131 + 7);
  const lobes: Lobe[] = [];
  const n = 3 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    const t = (i + 0.5) / n;
    const rx = (plan.width / n) * (0.62 + 0.42 * r());
    const ry = rx * (0.36 + 0.16 * r()) * Math.min(1, (plan.height / plan.width) * 3.2);
    lobes.push({ x: plan.x - plan.width / 2 + t * plan.width + (r() - 0.5) * (plan.width / n) * 0.5, y: plan.base + ry * 0.5, rx, ry, rel: 0 });
  }
  const lean = r() < 0.5 ? -1 : 1;
  const heaps = plan.near ? 8 + Math.floor(r() * 6) : 2 + Math.floor(r() * 3);
  for (let j = 0, tries = 0; j < heaps && tries < 80; tries++) {
    // Heaped toward the middle (of two picks, the one nearer it), so the cloud domes rather than squares off.
    const a = lobes[Math.floor(r() * lobes.length)];
    const b = lobes[Math.floor(r() * lobes.length)];
    const parent = Math.abs(a.x - plan.x) < Math.abs(b.x - plan.x) ? a : b;
    const ang = Math.PI / 2 + (r() - 0.5) * 2.2 + lean * 0.35;
    const rx = parent.rx * (0.5 + 0.4 * r());
    const ry = rx * (0.38 + 0.22 * r());
    const x = parent.x + Math.cos(ang) * parent.rx * 0.6;
    const y = parent.y + Math.sin(ang) * parent.ry * 0.85;
    if (y + ry * 0.8 > plan.base + plan.height || y < plan.base) continue;
    lobes.push({ x, y, rx, ry, rel: 0 });
    j++;
  }
  // Fragments torn off the ends, trailing in the wind with sky between them.
  if (plan.near) {
    const ends = lobes.slice(0, n);
    for (const dir of [-1, 1]) {
      const end = dir < 0 ? Math.min(...ends.map((l) => l.x - l.rx)) : Math.max(...ends.map((l) => l.x + l.rx));
      // Toward the middle of the screen (where the text is) one small flat shred at most, close in; off the outer side
      // the cloud streams away in a few.
      const inward = dir === -Math.sign(plan.x || 1);
      const bits = inward ? (r() < 0.6 ? 1 : 0) : 1 + Math.floor(r() * 3);
      let at = end;
      for (let i = 0; i < bits; i++) {
        const rx = plan.width * (inward ? 0.025 + 0.02 * r() : 0.035 + 0.04 * r()) * (1 - i * 0.25);
        at += dir * (rx * (0.9 + 0.5 * r()) + plan.width * 0.01);
        // Not so far that it leaves the layer.
        if (Math.abs(at - plan.x) + rx > plan.width * 0.56) break;
        const ry = rx * (0.22 + 0.1 * r()) * Math.min(1, (plan.height / plan.width) * 4);
        lobes.push({ x: at, y: plan.base + plan.height * (0.2 + 0.2 * r()), rx, ry, rel: 0 });
        at += dir * rx;
      }
    }
  }
  for (const l of lobes) l.rel = clamp((l.y + l.ry - plan.base) / plan.height);
  return lobes;
}

/**
 * A billow's lit plane: one broad soft wash laid toward the light, melting into the shadow under it, two broad soft
 * strokes across it following its curve, then its rim in short overlapping strokes along the edge, crisp only where the
 * sky is just beyond (where another billow overlaps, the rim stays soft). No small touches inside, so the light has no
 * stipple or mottle.
 */
function paintLitPlane(s: Strokes, l: Lobe, la: number, lobes: Lobe[], exposure: number, colour: (x: number, y: number) => RGB, r: () => number, minR: number) {
  const at = (a: number, d: number): [number, number] => [l.x + Math.cos(a) * l.rx * d, l.y + Math.sin(a) * l.ry * d];
  const outside = (x: number, y: number) => lobes.every((o) => o === l || ((x - o.x) / o.rx) ** 2 + ((y - o.y) / o.ry) ** 2 > 1);
  const alpha = 0.6 + 0.35 * exposure;
  const [px, py] = at(la, 0.28);
  s.dab(px, py, Math.max(minR, l.rx * 0.8), Math.max(minR, l.ry * 0.74), (r() - 0.5) * 0.12, colour(px, py), alpha, 0.42, 0.05, 0.15);
  // Across it, along its curve (the tangent there), broad and soft.
  for (const d of [0.42, 0.66]) {
    const a = la + (r() - 0.5) * 0.35;
    const [x, y] = at(a, d);
    const tangent = Math.atan2(Math.cos(a) * l.ry, -Math.sin(a) * l.rx);
    const length = l.rx * (0.9 + 0.3 * r()) * (1.2 - d);
    s.add({
      x: x - Math.cos(tangent) * length * 0.5, y: y - Math.sin(tangent) * length * 0.5, angle: tangent, length,
      width: Math.max(minR, l.ry * 0.28), kind: BRUSH.flat, colour: colour(x, y), alpha: alpha * 0.85, soft: 0.6, dry: 0.03, taper: 0.4, grain: 0.1,
    });
  }
  // The rim, across the top of the billow only (on its steep sides short strokes stand on end and read as a comb).
  const span = 0.75 + 0.2 * r();
  const step = 0.3;
  for (let a = la - span; a <= la + span; a += step * (0.8 + 0.4 * r())) {
    const [ox, oy] = at(a, 1.12);
    const sky = outside(ox, oy);
    const [x, y] = at(a, 0.86);
    const tangent = Math.atan2(Math.cos(a) * l.ry, -Math.sin(a) * l.rx);
    const [xa, ya] = at(a - step, 0.86);
    const [xb, yb] = at(a + step, 0.86);
    const length = Math.max(minR, Math.hypot(xb - xa, yb - ya));
    s.add({
      x: x - Math.cos(tangent) * length * 0.5, y: y - Math.sin(tangent) * length * 0.5, angle: tangent, length,
      width: Math.max(minR, l.ry * 0.26), kind: BRUSH.flat, colour: mix(colour(x, y), [1, 1, 1], sky ? 0.04 : 0), alpha,
      soft: sky ? 0.08 + 0.1 * r() : 0.45, dry: 0.04, taper: 0.6, grain: 0.12,
    });
  }
}

function paintCloud(s: Strokes, { view, palette: p, pixel, lite }: PaintContext, plan: CloudPlan) {
  const r = rng(plan.seed * 977 + (p.dusk ? 31 : 0));
  const lobes = cloudLobes(plan);
  const dusk = p.dusk;
  const sw = sunward(p, view, plan.x);
  const sx = p.sun[0] * view.aspect * 0.5;
  const sy = view.horizon + p.sun[1];
  const sky = (x: number, y: number) => skyColour(p, view, x, y);
  const haze = (c: RGB, x: number, y: number, extra = 0) => mix(c, sky(x, y), clamp(plan.haze + extra));
  const minR = 3 * pixel;
  const density = lite ? 0.7 : 1;
  const far = !plan.near;
  // Where the light comes from, as an angle seen from a billow's middle: by day from above and the sun's side; at dusk
  // from the set sun, low at the left, so the undersides and sunward edges catch it.
  const lightAngle = (l: Lobe) => (dusk ? Math.atan2(sy - l.y, sx - l.x) : Math.PI / 2 + 0.45 * Math.sign(sx - l.x) * Math.min(1, Math.abs(sx - l.x) * 2));
  const warmth = (l: Lobe) => clamp(plan.warm * (0.5 + 0.5 * sunward(p, view, l.x)) + (dusk ? 0 : 0.12));

  const field = (x: number, y: number) => {
    let m = -Infinity;
    for (const l of lobes) m = Math.max(m, 1 - ((x - l.x) / l.rx) ** 2 - ((y - l.y) / l.ry) ** 2);
    return m;
  };
  const relOf = (y: number) => clamp((y - plan.base) / plan.height);
  // A cloud streaming off the side of the screen is painted only as far as can ever drift into view.
  const edge = view.aspect / 2 + 0.2;
  const bx0 = Math.max(-edge, Math.min(...lobes.map((l) => l.x - l.rx)));
  const bx1 = Math.min(edge, Math.max(...lobes.map((l) => l.x + l.rx)));
  const by1 = Math.max(...lobes.map((l) => l.y + l.ry));
  const softness = far ? 0.55 : 0.32;

  // 1. Block in the belly: the lower part of the whole cloud as one mass of cool blue-grey, wide flat washes, the sky
  //    showing through toward the bottom.
  const cell = Math.max(4 * pixel, plan.height * (far ? 0.22 : 0.15));
  for (let y = plan.base - cell * 0.15; y < plan.base + plan.height * 0.45; y += cell * 0.5) {
    for (let x = bx0 - cell * 0.3; x < bx1; x += cell * (0.55 + 0.45 * r())) {
      const yy = y + (r() - 0.5) * cell * 0.35;
      if (field(x, yy) < -0.08 || r() > density + 0.15) continue;
      // Never poking out above the billows (it would ring their tops in grey).
      if (field(x, yy + cell * 0.6) < 0) continue;
      const low = 1 - relOf(yy) / 0.45;
      // Deepest just under the light, the sky's teal creeping in toward the bottom.
      let c = mix(p.cloudShade, p.cloudTeal, clamp(0.1 + 0.45 * low * r()));
      if (r() < 0.6) c = mix(c, p.cloudDeep, 0.35 + 0.35 * r());
      // The low clouds in the sun's glow have lavender-grey bellies under their pink.
      if (far) c = mix(c, p.cloudLavender, 0.75 * plan.warm);
      const rx = cell * (0.9 + 0.8 * r());
      // Its lower edge is feathered (lost), the rest firmer; rounder touches, so the belly isn't a stack of stripes.
      s.dab(x, yy, rx, rx * (0.42 + 0.22 * r()), (r() - 0.5) * 0.12, nudge(haze(c, x, yy), r, 0.05), 0.6 + 0.25 * r(), far ? softness : low > 0.7 ? 0.45 : 0.22, 0.15, 0.6);
    }
  }
  // 2. The upper body in the mid tone, so the light has something to sit on.
  for (let y = plan.base + plan.height * 0.25; y < by1; y += cell * 0.5) {
    for (let x = bx0; x < bx1; x += cell * (0.55 + 0.45 * r())) {
      const yy = y + (r() - 0.5) * cell * 0.35;
      if (field(x, yy) < 0.05 || r() > density + 0.15) continue;
      let c = mix(p.cloudMid, p.cloudShade, clamp(0.5 - relOf(yy)) * r());
      c = mix(c, p.cloudPink, plan.warm * (far ? 0.55 : 0.3) * r());
      const rx = cell * (0.7 + 0.6 * r());
      s.dab(x, yy, rx, rx * (0.4 + 0.2 * r()), (r() - 0.5) * 0.25, nudge(haze(c, x, yy), r, 0.05), 0.65 + 0.2 * r(), far ? softness : 0.2, 0.15, 0.55);
    }
  }

  // 3. The billows, lowest first so each one above overlaps the one below with a found edge: a shadow side, then a
  //    lit cap toward the light, then strokes dragged along its edge.
  const order = [...lobes].sort((a, b) => a.y + a.ry - (b.y + b.ry));
  for (const l of order) {
    const la = lightAngle(l);
    const side = Math.cos(la) >= 0 ? 1 : -1;
    const others = lobes.filter((o) => o !== l);
    const tx = l.x + Math.cos(la) * l.rx * 0.9;
    const ty = l.y + Math.sin(la) * l.ry * 0.9;
    const buried = others.some((o) => 1 - ((tx - o.x) / o.rx) ** 2 - ((ty - o.y) / o.ry) ** 2 > 0.15);
    // How much light this billow gets: by day the higher the more; at dusk those low and toward the sun.
    const exposure = (buried ? 0.45 : 1) * (dusk ? (0.3 + 0.7 * (1 - l.rel)) * (0.25 + 0.75 * sw) : 0.3 + 0.7 * l.rel);
    const belly = !dusk && l.rel < 0.3;
    // (a) Its shadow side, low and away from the light: a crescent once the cap goes over it. High in the heap it is
    //     only a step darker than the light (a billow's turning edge), low down the belly's blue-grey.
    {
      const x = l.x - side * l.rx * 0.15;
      const y = l.y - l.ry * (belly ? 0.3 : 0.42);
      let c = belly ? mix(p.cloudShade, p.cloudTeal, 0.3 * r()) : mix(p.cloudMid, dusk ? p.cloudShade : p.cloudShade, dusk ? 0.3 : 0.35 - 0.25 * l.rel);
      if (far) c = mix(c, p.cloudLavender, 0.6 * plan.warm);
      // Smoky where it meets the light above (soft), firmer low in the belly.
      s.dab(x, y, l.rx * (belly ? 0.72 : 0.62) * (0.9 + 0.2 * r()), l.ry * (0.5 + 0.1 * r()), (r() - 0.5) * 0.2, nudge(haze(c, x, y), r, 0.04), dusk ? 0.5 : belly ? 0.7 : 0.6, far || dusk ? 0.55 : belly ? 0.3 : 0.5, 0.12, 0.5);
    }
    // (b) Its lit plane. Near clouds by day: a few broad soft strokes laid along the billow's curve toward the light
    //     (no dabs, so the light has no stipple or mottle), melting into the shadow below, and crisp only where the
    //     plane meets the sky. Far clouds keep a few broader, softer touches. At dusk the light is too low and dim for
    //     a sculpted plane (one reads as a ring): scattered soft touches.
    const scattered = far || dusk;
    if (!scattered && !belly) {
      paintLitPlane(s, l, la, lobes, exposure, (x, y) => {
        const c = mix(mix(p.cloudLit, p.cloudHigh, 0.35 + 0.55 * l.rel + 0.1 * r()), p.cloudWarm, warmth(l) * 0.12);
        return nudge(haze(c, x, y), r, 0.02);
      }, r, minR);
      continue;
    }
    const caps = far ? Math.round(2 + 3 * r()) : dusk ? Math.round(3 + 4 * r()) : 2;
    for (let i = 0; i < caps; i++) {
      const a = la + (scattered ? (r() - 0.5) * 1.9 : (r() - 0.5) * (i === 0 ? 0.3 : 1.2));
      const d = scattered ? 0.3 + 0.32 * r() : i === 0 ? 0.24 + 0.06 * r() : 0.45 + 0.1 * r();
      const x = l.x + Math.cos(a) * l.rx * d;
      const y = l.y + Math.sin(a) * l.ry * d;
      let c: RGB;
      let alpha: number;
      if (dusk) {
        c = mix(p.cloudMid, p.cloudLit, far ? 0.6 + 0.4 * r() : 0.3 + 0.4 * r());
        alpha = 0.55 * exposure;
      } else if (belly) {
        c = mix(p.cloudShade, p.cloudMid, 0.35 * r());
        alpha = 0.4;
      } else {
        // The lit plane is one value: cream, lighter on the topmost billows.
        c = mix(p.cloudLit, p.cloudHigh, far ? 0.35 * r() : 0.25 + 0.5 * l.rel);
        // Low clouds near the sun's glow are lit peach and pink, not white.
        c = far ? mix(c, mix(p.cloudPink, p.cloudWarm, r()), plan.warm * (0.55 + 0.35 * r())) : mix(c, p.cloudWarm, warmth(l) * 0.2 * (i === 0 ? 0.5 : r()));
        alpha = far ? 0.75 + 0.25 * exposure : i === 0 ? 0.96 : 0.6 + 0.3 * exposure;
      }
      // At dusk the bodies stay lavender (the big masses only faintly warmed: warm dabs read as glowing ovals); the
      // last light is the thin touches along the sunward edge below. The far, low clouds by the glow take more.
      if (dusk) c = mix(c, p.cloudWarm, clamp(warmth(l) * 0.4 + sw) * smooth(0.3, 0.95, Math.cos(a - la)) * (far ? 0.85 : 0.18));
      const plane = !scattered && i === 0;
      const rx = far ? l.rx * (0.6 + 0.2 * r()) : dusk ? l.rx * (0.4 + 0.2 * r()) : plane ? l.rx * (0.8 + 0.06 * r()) : l.rx * (0.35 + 0.15 * r());
      const ry = far ? l.ry * (0.62 + 0.15 * r()) : dusk ? l.ry * (0.4 + 0.15 * r()) : plane ? l.ry * (0.76 + 0.06 * r()) : l.ry * (0.35 + 0.12 * r());
      s.dab(x, y, Math.max(minR, rx), Math.max(minR, ry), (r() - 0.5) * (plane ? 0.15 : 0.4), nudge(haze(c, x, y), r, plane ? 0.02 : 0.04), alpha,
        far ? 0.5 : dusk ? (belly ? 0.55 : 0.45) : plane ? 0.06 : 0.25, plane ? 0.08 : 0.18, plane ? 0.35 : 0.5);
    }
    // (c) At dusk, the last light: thin warm strokes along the part of the billow's outline that faces the set sun,
    //     where the sky is just beyond it.
    //     Not on the billows along the base (a line under the cloud), and never standing on end.
    if (dusk && !far && l.rel > 0.35) {
      const w = clamp(warmth(l) + sw * 0.5);
      // Toward the sun and a little up: the sides of the upper billows that still see it over the horizon.
      const aim = Math.atan2(0.35, Math.sign(sx - l.x) || 1);
      for (let a = aim - 0.8; a <= aim + 0.8; a += 0.22 * (0.8 + 0.4 * r())) {
        const out = [l.x + Math.cos(a) * l.rx * 1.12, l.y + Math.sin(a) * l.ry * 1.12];
        if (field(out[0], out[1]) > 0 || r() > w * 2) continue;
        // Just inside the edge, following its curve (bowed outward like the edge), so no end pokes into the sky.
        const edgeAt = (t: number): [number, number] => [l.x + Math.cos(t) * l.rx * 0.88, l.y + Math.sin(t) * l.ry * 0.88];
        const half = 0.14 + 0.08 * r();
        const [x0, y0] = edgeAt(a - half);
        const [x1, y1] = edgeAt(a + half);
        const [xm, ym] = edgeAt(a);
        const length = Math.hypot(x1 - x0, y1 - y0);
        const angle = Math.atan2(y1 - y0, x1 - x0);
        if (length < minR || Math.abs(Math.cos(angle)) < 0.45 || ym < plan.base + plan.height * 0.25) continue;
        const sag = Math.hypot(xm - (x0 + x1) / 2, ym - (y0 + y1) / 2);
        s.add({
          x: x0, y: y0, angle, length, bend: -sag / (0.5 * length),
          width: Math.max(pixel, l.ry * (0.03 + 0.02 * r())), kind: BRUSH.flat, colour: nudge(mix(p.cloudWarm, p.cloudPink, 0.5 * r()), r, 0.04),
          alpha: (0.3 + 0.25 * r()) * (0.5 + 0.5 * w), soft: 0.3, dry: 0.35, taper: 1, grain: 0.5,
        });
      }
    }
  }

  // 3b. The flat underside: long horizontal strokes of the darkest blue-grey along the base, its bottom edge found,
  //     its top melting into the billows above.
  {
    const by0 = Math.min(...lobes.map((l) => l.y - l.ry));
    const n = Math.round((far ? 4 : 8) * density);
    for (let i = 0, tries = 0; i < n && tries < n * 8; tries++) {
      const length = plan.width * (0.15 + 0.35 * r());
      const x = plan.x + (r() - 0.5) * plan.width * 0.9 - length * 0.5;
      const width = Math.max(2 * pixel, plan.height * (0.05 + 0.1 * r()));
      // Low: from the very bottom up a little way, the darkest at the bottom.
      const up = r() * r();
      const y = by0 + width * 0.7 + plan.height * 0.22 * up;
      if (field(x + length * 0.15, y) < -0.05 || field(x + length * 0.85, y) < -0.05) continue;
      const c = mix(mix(p.cloudDeep, p.cloudShade, 0.25 + 0.6 * up * r()), p.cloudTeal, 0.2 * r());
      // Long flattened puddles of paint (no pointed brush ends); at dusk thinner, so the last light under the
      // sunward billows still shows through.
      const cx = x + length * 0.5;
      s.dab(cx, y, length * 0.5, width, (r() - 0.5) * 0.04, nudge(haze(c, cx, y), r, 0.04), (dusk ? 0.3 : far ? 0.45 : 0.6) + 0.25 * r(), far ? 0.5 : 0.3, 0.3 + 0.2 * r(), 0.7);
      i++;
    }
  }

  // 4. Where the light turns to shadow, the warm reflected glow: soft peach washes low on the lit masses (on near
  //    clouds only the lower ones, so the lit tops stay clean).
  if (!dusk) {
    for (const l of lobes) {
      const w = warmth(l);
      if (l.rel < 0.25 || (!far && l.rel > 0.55) || r() > 0.35 + w) continue;
      const la = lightAngle(l);
      const a = la + (r() < 0.5 ? -1 : 1) * (1.2 + 0.5 * r());
      const x = l.x + Math.cos(a) * l.rx * 0.5;
      const y = l.y + Math.sin(a) * l.ry * 0.5;
      const rx = Math.max(minR, l.rx * (0.3 + 0.2 * r()));
      s.dab(x, y, rx, rx * 0.5, (r() - 0.5) * 0.3, haze(mix(p.cloudWarm, p.cloudPink, r()), x, y), (0.2 + 0.3 * w) * (0.6 + 0.4 * r()), 0.55, 0.2, 0.5);
    }
  }

  // 5. Edges: torn dry-brush streaks trailing under the base and out of the sides, and the sky worked back in here and
  //    there so the outline is lost in places and found in others.
  const streaks = Math.round((far ? 3 : 6) * density);
  for (let i = 0; i < streaks; i++) {
    const length = plan.width * (0.12 + 0.3 * r());
    const fromSide = r() < 0.35;
    const x = fromSide
      ? (r() < 0.5 ? plan.x - plan.width * (0.5 + 0.1 * r()) - length * 0.6 : plan.x + plan.width * (0.4 + 0.1 * r()))
      : plan.x + (r() - 0.5) * plan.width - length * 0.5;
    const y = fromSide ? plan.base + plan.height * (0.05 + 0.2 * r()) : plan.base - 0.006 - 0.018 * r();
    if (x + length < -edge || x > edge) continue;
    const c = mix(r() < 0.6 ? p.cloudShade : p.cloudMid, sky(x, y), 0.35 + 0.3 * r());
    s.add({
      x, y, angle: (r() - 0.5) * 0.08, length, width: Math.max(2 * pixel, 0.004 + 0.007 * r()), bend: (r() - 0.5) * 0.04, kind: BRUSH.wisp,
      colour: c, alpha: 0.2 + 0.25 * r(), soft: 0.7, dry: 0.6 + 0.2 * r(), taper: 1, grain: 0.9,
    });
  }
  if (!far) {
    // Lost edges: sky dabbed back over the lower sides of a few billows.
    for (const l of lobes) {
      if (r() < 0.45) continue;
      const a = -Math.PI / 2 + (r() < 0.5 ? -1 : 1) * (0.5 + 0.9 * r());
      const x = l.x + Math.cos(a) * l.rx * 1.08;
      const y = l.y + Math.sin(a) * l.ry * 1.08;
      // Only where it is really an edge (outside every other billow), so it never punches a hole.
      if (field(x, y) > -0.05) continue;
      const rx = Math.max(minR, l.rx * (0.18 + 0.15 * r()));
      s.dab(x, y, rx, rx * 0.5, (r() - 0.5) * 0.3, sky(x, y), 0.3 + 0.3 * r(), 0.75, 0.3, 0.6);
    }
    // Torn fragments hanging under the base, the sky between them.
    const torn = Math.round((3 + 4 * r()) * density);
    for (let i = 0; i < torn; i++) {
      const x = plan.x + (r() - 0.5) * plan.width * 0.9;
      const y = plan.base - plan.height * (0.04 + 0.1 * r());
      const rx = Math.max(minR, plan.width * (0.03 + 0.05 * r()));
      s.dab(x, y, rx, rx * (0.22 + 0.15 * r()), (r() - 0.5) * 0.2, haze(mix(p.cloudShade, p.cloudTeal, 0.4 * r()), x, y, 0.15), 0.4 + 0.3 * r(), 0.35, 0.4, 0.8);
    }
  }
}

// --- The hill -----------------------------------------------------------------------------------------------------------

/** Distance below the crest at which the hill's strokes are largest (its foot); used for perspective. */
const NEAR = 0.012;

/**
 * The ground's light at a point, about 0–1: bold bands of light and shadow that the wind sweeps diagonally across the
 * slope (thinner toward the crest, in perspective), each with a fairly crisp edge, and dry mauve streaks among them.
 */
export function hillLight(view: FieldView, x: number, y: number): { v: number; dry: number; shade: number; light: number } {
  const f = Math.max(0, crestAt(x, view) - y);
  // On the ground: into the distance in 1/f, so the bands foreshorten toward the crest.
  const gz = 0.16 / (f + 0.05);
  // Across the bands: tilted so they sweep diagonally, warped so no two run parallel.
  const q = gz + 0.85 * x + 0.35 * (fbm2(x * 1.1, gz * 0.5, 5, 2) - 0.5);
  const along = x * 0.8 + 0.15 * gz;
  const bands = fbm2(q * 2.4, along, 1, 3);
  const light = smooth(0.53, 0.58, bands);
  const dark = 1 - smooth(0.42, 0.47, bands);
  const swell = fbm2(x * 1.3 + 7.7, gz * 0.45, 3, 2);
  // Dry patches lie in streaks along the bands, more of them near the crest at the left (toward the sun).
  const nearCrestLeft = (1 - smooth(0.02, 0.12, f)) * smooth(0.3, -0.6, x);
  // Broken into patches along the streak (never a continuous path), the strokes in them still mostly green.
  const patchy = smooth(0.45, 0.6, fbm2(x * 4.5 + 2.2, gz * 2.5, 6, 2));
  const dry = smooth(0.57, 0.64, fbm2(along * 1.6 + 9.3, q * 3.2, 4, 3) + 0.12 * nearCrestLeft) * (1 - 0.7 * dark) * patchy;
  // Toward the crest the haze softens the shadow bands (aerial perspective), so it never reads as a dark strip.
  const far = 0.55 + 0.45 * smooth(0.02, 0.09, f);
  // The ground itself stays a mid green; the shadow bands are mostly made by the dark strokes painted over them.
  const v = 0.54 + 0.22 * light - 0.18 * dark * far + 0.3 * (swell - 0.5) + 0.05 * (1 - smooth(0, 0.04, f));
  return { v: clamp(v), dry, shade: dark, light };
}

/** The grass colour for a light value: the palette's zones, chosen, not blended across. */
function grassZone(p: ScenePalette, v: number, cool: number): RGB {
  const zones: RGB[] = [p.grassDeep, p.grassDark, p.grassMid, p.grassLight, p.grassPale];
  const z = clamp(v * 4.6 - 0.3, 0, 4);
  const i = Math.floor(z);
  const c = mix(zones[i], zones[Math.min(4, i + 1)], smooth(0.6, 1, z - i) * 0.6);
  return mix(c, p.grassCool, cool * 0.45);
}

/** The direction the wind combs the grass at a point (radians; 0 is to the right). */
function windAngle(x: number, f: number): number {
  const n = fbm2(x * 1.6 + 2.0, f * 6.0, 8, 2);
  return 0.12 + 0.5 * (n - 0.5) + 0.35 * smooth(0.05, 0.35, f);
}

function paintHill(s: Strokes, { view, palette: p, pixel, lite }: PaintContext) {
  const r = rng(p.dusk ? 777 : 555);
  const rect = layerRect("hill", view);
  const x0 = rect.x - 0.02;
  const x1 = rect.x + rect.w + 0.02;
  const fMax = crestAt(x1, view) - rect.y + 0.02;
  const dusk = p.dusk;
  /** Perspective: 0 at the crest, 1 at the foot of the screen. */
  const persp = (f: number) => (f + NEAR) / (view.horizon + 0.05 + NEAR);
  const sunX = p.sun[0] * view.aspect * 0.5;
  const sunSide = (x: number) => Math.exp(-(((x - sunX) / (0.6 + 0.3 * view.aspect)) ** 2));
  const haze = (c: RGB, f: number) => mix(c, p.crestHaze, (1 - smooth(0, 0.1, f)) * (dusk ? 0.3 : 0.5));
  const cluster = (x: number, f: number, salt: number) => fbm2(x * 3.1 + salt, (0.16 / (f + 0.05)) * 2.2, 40 + salt, 2);
  const budget = lite ? 0.55 : 1;
  /** Stroke size by depth: smaller toward the crest, but never so small that the mid hill reads as a smooth tone. */
  const sz = (k: number) => 0.22 + 0.78 * k;

  /** Walks rows from the crest to the foot, `step(k)` apart, calling `at(x, y, f, k)` at jittered spots `gap(k)` apart. */
  const rows = (step: (k: number) => number, gap: (k: number) => number, at: (x: number, y: number, f: number, k: number) => void) => {
    for (let f = 0; f < fMax; ) {
      const k = persp(f);
      const g = gap(k);
      for (let x = x0 + r() * g; x < x1; x += g * (0.6 + 0.8 * r())) {
        const ff = f + (r() - 0.5) * step(k) * 0.9;
        if (ff < -0.002) continue;
        at(x, crestAt(x, view) - ff, ff, persp(Math.max(0, ff)));
      }
      f += step(k);
    }
  };

  // 1. Block in: big flat strokes laying down the masses of light and shade.
  rows(
    (k) => Math.max(3 * pixel, 0.03 * sz(k)),
    (k) => Math.max(6 * pixel, 0.075 * sz(k)) / Math.sqrt(budget),
    (x, y, f, k) => {
      const { v, shade } = hillLight(view, x, y);
      const length = Math.max(6 * pixel, 0.13 * sz(k) * (0.7 + 0.6 * r()));
      const width = Math.max(3 * pixel, length * (0.2 + 0.1 * r()));
      // The ground carries the bands' masses of light and shade; the blades standing on it are sparse enough to show it.
      const c = haze(nudge(grassZone(p, v - 0.04 * shade, shade), r, 0.05), f);
      // Never poking above the crest (its silhouette is the crest strokes' job).
      s.add({
        x: x - length * 0.45, y: Math.min(y, crestAt(x, view) - width * 0.7), angle: windAngle(x, f) * 0.6 * smooth(0, 0.05, f) + (r() - 0.5) * 0.15 + view.slope * (1 - smooth(0, 0.05, f)),
        length, width,
        kind: BRUSH.flat, colour: c, alpha: 0.92, soft: 0.3, dry: 0.25, taper: 0.7, grain: 0.55,
      });
    },
  );

  /**
   * The angle a sweep rises at, from horizontal (radians): 25–50°, rising to the right with the wind, laid flatter in
   * the light bands (where the wind lays the grass over and shows its pale side) and varying with the gusts.
   */
  //    In the distance the slope foreshortens it: the sweeps lie flatter toward the crest.
  const rise = (x: number, f: number, light: number) =>
    0.6 - 0.14 * light - 0.2 * (1 - smooth(0.01, 0.12, f)) + 0.3 * (fbm2(x * 2.3 + 4.1, (0.16 / (f + 0.05)) * 0.9, 12, 2) - 0.5);
  /** The length of a sweep at depth k: long near the viewer, shorter toward the crest; varying a lot. Bigger when lite. */
  const reach = (k: number) => (lite ? 1.35 : 1) * Math.max(6 * pixel, (0.017 + 0.105 * k * k) * (0.35 + 1.1 * r() * r() + 0.25 * r()));

  /**
   * One sweep: `n` long blades from one movement of the brush, their feet spread along a short line, fanned a little,
   * each rising into the wind and curving up at the tip (a few drooping), thick and dark at the foot, fine and light
   * at the tip. `pick()` gives each blade's colour, ramp and opacity.
   */
  const sweep = (x: number, y: number, f: number, length: number, n: number, angle: number, pick: () => { c: RGB; ramp: number; alpha: number }) => {
    const curl = 0.12 + 0.3 * r();
    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0 : i / (n - 1) - 0.5;
      const len = length * (0.55 + 0.6 * r()) * (1 - 0.3 * Math.abs(t));
      const { c, ramp, alpha } = pick();
      const bx = x + t * length * 0.18 + (r() - 0.5) * length * 0.05;
      s.add({
        x: bx, y: Math.min(y + t * length * 0.03, crestAt(bx, view) - 0.0005), angle: angle + t * 0.22 + (r() - 0.5) * 0.12, length: len,
        // A loaded brush: fuller at the foot near the viewer, never a leaf.
        width: Math.max(0.9 * pixel, Math.min(len * (0.035 + 0.025 * r()), (lite ? 0.0045 : 0.003) + 0.0022 * r())),
        bend: r() < 0.82 ? curl * (0.7 + 0.6 * r()) : -0.15 - 0.2 * r(),
        kind: BRUSH.blade, colour: haze(c, f), alpha, soft: 0.2, dry: 0.15 + 0.3 * r(), taper: ramp, grain: 0.5,
      });
    }
  };

  // 2. The grass, crest to foot, in overlapping sweeps, each row over the feet of the one behind. Colour comes from the
  //    bands: pale yellow-green sweeps in the light, dark olive in the shadow, mauve and ochre where dry.
  rows(
    (k) => Math.max(2 * pixel, 0.004 + 0.016 * k * k) * (lite ? 1.25 : 1),
    (k) => (Math.max(4 * pixel, 0.009 + 0.045 * k * k) / budget) * (lite ? 0.75 : 1),
    (x, y, f, k) => {
      const clump = cluster(x, f, 7);
      // Thinner in places, so the ground's colour shows between the sweeps.
      if (r() > 0.35 + 1.1 * clump) return;
      const { v, shade, dry, light } = hillLight(view, x, y);
      const isDry = dry > 0.25 && r() < dry * 1.2;
      // One colour per sweep (the brush reloaded per movement), varied a little blade to blade.
      let tc: RGB;
      let ramp: number;
      if (isDry) {
        tc = mix(r() < 0.6 ? p.dryMauve : p.dryOchre, p.grassMid, 0.3 * r());
        ramp = 0.5;
      } else if (light > 0.5 && r() < 0.85) {
        tc = dusk ? mix(p.grassLight, p.grassPale, r()) : r() < 0.35 ? mix(p.grassTip, p.grassPale, r()) : mix(p.grassLight, p.grassPale, 0.2 + 0.7 * r());
        if (!dusk && sunSide(x) > 0.4) tc = mix(tc, p.rim, 0.15 * sunSide(x));
        ramp = 0.8;
      } else if (shade > 0.5) {
        tc = r() < 0.45 ? mix(p.grassDeep, p.dryOchre, dusk ? 0 : 0.15 * r()) : mix(p.grassDark, p.grassMid, 0.5 * r());
        ramp = 0.6;
      } else {
        // The mid tones: mostly mid greens, a good share of lighter yellow-green sweeps among them.
        tc = r() < 0.3 ? mix(p.grassLight, p.grassTip, 0.4 * r()) : grassZone(p, v + (r() - 0.4) * 0.3, shade * 0.6);
        ramp = 0.7;
      }
      if (r() < 0.2) tc = mix(tc, p.grassCool, 0.3 + 0.35 * r());
      sweep(x, y, f, reach(k) * (0.7 + 0.5 * clump), 2 + Math.floor(r() * (k > 0.35 ? 5 : 3)), rise(x, f, light), () => ({ c: nudge(tc, r, 0.06), ramp, alpha: 0.85 + 0.15 * r() }));
    },
  );

  // 2b. Accents: long sweeps that catch the eye, over the rest. Pale cream-yellow in the sun, dark olive fans in the
  //     shadow bands.
  rows(
    (k) => Math.max(3 * pixel, 0.009 + 0.032 * k * k) * (lite ? 1.25 : 1),
    (k) => (Math.max(6 * pixel, 0.024 + 0.08 * k * k) / budget) * (lite ? 0.75 : 1),
    (x, y, f, k) => {
      const { shade, light } = hillLight(view, x, y);
      const sunny = light > 0.4 && r() < 0.35 + 0.6 * light;
      const dark = !sunny && shade > 0.35 && r() < 0.25 + 0.7 * shade;
      if (!sunny && !dark) return;
      if (cluster(x, f, 9) < 0.34 || f < 0.025) return;
      sweep(x, y, f, reach(k) * (1.2 + 0.5 * r()), sunny ? 2 + Math.floor(r() * 3) : 3 + Math.floor(r() * 4), rise(x, f, light) - 0.05, () => {
        if (sunny) {
          let c = dusk ? mix(p.grassPale, p.grassTip, r()) : mix(p.grassTip, p.speck, 0.3 + 0.45 * r());
          if (!dusk && sunSide(x) > 0.4) c = mix(c, p.rim, 0.25 * sunSide(x));
          return { c, ramp: 0.35, alpha: 0.8 + 0.2 * r() };
        }
        const c = mix(mix(p.grassDeep, p.grassDark, 0.4 * r()), p.dryOchre, dusk ? 0 : 0.18 * r());
        return { c, ramp: 0.3, alpha: 0.8 + 0.2 * r() };
      });
    },
  );

  // 3. The crest against the sky: short steep strokes out of the last row, their tips breaking the line, in the hazy
  //    greens of the distance (mauve where dry), never a flat edge.
  for (let x = x0; x < x1; x += Math.max(1.5 * pixel, 0.0045) * (0.5 + r())) {
    const f = 0.0015 + 0.004 * r();
    const { dry, light } = hillLight(view, x, crestAt(x, view) - f);
    const length = Math.max(4 * pixel, 0.006 + 0.012 * r() * r());
    sweep(x, crestAt(x, view) - f, f, length, 2 + Math.floor(r() * 3), rise(x, 0, light) + 0.35, () => {
      let c = mix(p.crestHaze, r() < 0.5 ? p.grassLight : p.grassMid, 0.3 + 0.4 * r());
      if (dry > 0.2 && r() < dry + 0.2) c = mix(c, p.dryMauve, 0.4 + 0.3 * r());
      return { c, ramp: 0.5, alpha: 0.6 + 0.35 * r() };
    });
  }
  if (dusk) {
    for (let x = x0; x < x1; ) {
      // A soft glow of last light on the grass tips, overlapping touches so it never reads as a dashed line.
      const length = 0.07 + 0.14 * r();
      const glow = 0.3 + 0.9 * sunSide(x);
      s.add({
        x, y: crestAt(x + length / 2, view) - 0.002 - 0.006 * r(), angle: view.slope + (r() - 0.5) * 0.03, length,
        width: Math.max(2 * pixel, 0.003 + 0.004 * r()), kind: BRUSH.wisp, colour: nudge(mix(p.rim, p.crestHaze, 0.3 * r()), r, 0.05),
        alpha: (0.18 + 0.22 * r()) * glow, soft: 0.9, dry: 0.3, taper: 1, grain: 0.6,
      });
      x += length * (0.25 + 0.3 * r());
    }
  }

  // 6. A few pale seed heads among the near grass, in loose clusters: each a short upright tick, not a dot.
  const specks = Math.round((lite ? 40 : 80) * (dusk ? 0.4 : 1));
  for (let i = 0, tries = 0; i < specks && tries < specks * 8; tries++) {
    const x = x0 + (x1 - x0) * r();
    const f = 0.06 + (fMax - 0.06) * r() ** 0.7;
    if (cluster(x, f, 5) < 0.6) continue;
    const k = persp(f);
    const length = Math.max(3 * pixel, 0.006 * k + 0.002);
    s.add({
      x, y: crestAt(x, view) - f, angle: 1.2 + (r() - 0.5) * 0.6, length, width: Math.max(1 * pixel, length * 0.22), bend: -0.15,
      kind: BRUSH.flick, colour: nudge(mix(p.speck, p.grassTip, 0.4 * r()), r, 0.05), alpha: 0.45 + 0.3 * r(), soft: 0.35, grain: 0.3,
    });
    i++;
  }
}
