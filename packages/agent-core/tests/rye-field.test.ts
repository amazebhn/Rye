// The welcome page's painted landscape: the pure parts (apps/web/src/components/setup/ryeFieldMath.ts).
import { describe, expect, test } from "bun:test";
import {
  bakeBytes,
  bakeKey,
  CAMERA,
  CAMERA_PERIOD,
  cameraAt,
  canvasSize,
  CLOUD_DRIFT,
  cloudDrift,
  CREST_SWELL,
  crestAt,
  crestTop,
  fieldMotion,
  FIELD_DETAIL,
  FLUFF_PERIOD,
  isLiteDevice,
  isSoftwareRenderer,
  LAYER_MARGIN,
  layerPoint,
  layerRect,
  LAYERS,
  layerSize,
  viewFor,
  WIND_AMPLITUDE,
  WIND_HZ,
  BREATH_HZ,
  TWINKLE_HZ,
} from "../../../apps/web/src/components/setup/ryeFieldMath";
import {
  BRUSH,
  cloudLobes,
  cloudPlan,
  DAY,
  DUSK,
  paintLayer,
  STROKE_FLOATS,
} from "../../../apps/web/src/components/setup/ryeFieldPaint";

const TAU = Math.PI * 2;
const angleGap = (a: number, b: number) => {
  const d = Math.abs(a - b) % TAU;
  return Math.min(d, TAU - d);
};

describe("motion", () => {
  test("every value stays small and wraps without a jump", () => {
    for (const s of [0, 1, 59.9, 1e5, 1e7 + 0.3]) {
      const m = fieldMotion(s);
      expect(m.phase).toBeGreaterThanOrEqual(0);
      expect(m.phase).toBeLessThan(1);
      expect(m.fluff).toBeLessThan(1);
      for (const w of [...m.wind, m.twinkle, m.breath]) {
        expect(w).toBeGreaterThanOrEqual(0);
        expect(w).toBeLessThan(TAU + 1e-9);
      }
    }
    // A frame apart, every phase moves only a little, wherever the clock is (no seam when one wraps).
    for (const s of [0, 1 / 0.06 - 1 / 60, CAMERA_PERIOD - 1 / 60, FLUFF_PERIOD * 3 - 1 / 60, 12345.678]) {
      const a = fieldMotion(s);
      const b = fieldMotion(s + 1 / 30);
      for (let i = 0; i < 4; i++) expect(angleGap(a.wind[i], b.wind[i])).toBeLessThan(0.05);
      expect(angleGap(a.twinkle, b.twinkle)).toBeLessThan(0.05);
      expect(Math.min(Math.abs(a.phase - b.phase), 1 - Math.abs(a.phase - b.phase))).toBeLessThan(0.001);
    }
  });

  test("nothing turns faster than about once in five seconds (quicker reads as flicker)", () => {
    for (const hz of [...Object.values(WIND_HZ), TWINKLE_HZ, BREATH_HZ]) expect(hz).toBeLessThanOrEqual(0.2);
  });

  test("the camera loops without a seam and moves smoothly", () => {
    const a = cameraAt(0);
    const b = cameraAt(1);
    expect(Math.abs(a.x - b.x)).toBeLessThan(1e-9);
    expect(Math.abs(a.y - b.y)).toBeLessThan(1e-9);
    expect(Math.abs(a.zoom - b.zoom)).toBeLessThan(1e-9);
    const step = 1 / (30 * CAMERA_PERIOD);
    for (let p = 0; p < 1; p += 0.013) {
      const c = cameraAt(p);
      const d = cameraAt(p + step);
      expect(Math.abs(c.x - d.x)).toBeLessThan(0.0001);
      expect(Math.abs(c.zoom - d.zoom)).toBeLessThan(0.0001);
      expect(Math.abs(c.x)).toBeLessThanOrEqual(CAMERA.sway + 1e-9);
      expect(Math.abs(c.y)).toBeLessThanOrEqual(CAMERA.bob + 1e-9);
      expect(c.zoom).toBeGreaterThanOrEqual(1);
      expect(c.zoom).toBeLessThanOrEqual(1 + CAMERA.push + 1e-9);
    }
  });

  test("clouds drift to and fro within their reach, smoothly, so the composition holds", () => {
    const reach = [CLOUD_DRIFT.cloudsHigh.reach, CLOUD_DRIFT.cloudsLow.reach];
    for (const s of [0, 30, 229.99, 1e6, 1e7 + 0.3]) {
      const a = cloudDrift(s);
      const b = cloudDrift(s + 1 / 30);
      for (let i = 0; i < 2; i++) {
        expect(Math.abs(a[i])).toBeLessThanOrEqual(reach[i] + 1e-9);
        expect(Math.abs(a[i] - b[i])).toBeLessThan(0.0002);
      }
    }
  });

  test("the cloud shadows' slide wraps", () => {
    for (const s of [0, 149.99, 1e6]) {
      const m = fieldMotion(s);
      expect(m.shadow).toBeGreaterThanOrEqual(0);
      expect(m.shadow).toBeLessThan(TAU + 1e-9);
      expect(angleGap(m.shadow, fieldMotion(s + 1 / 30).shadow)).toBeLessThan(0.01);
    }
  });
});

describe("devices", () => {
  test("the canvas is capped at 2× and at its pixel budget, the lite path smaller", () => {
    expect(canvasSize(1440, 900, 1, FIELD_DETAIL.full.maxPixels)).toEqual({ width: 1440, height: 900 });
    expect(canvasSize(1440, 900, 3, 1e9)).toEqual({ width: 2880, height: 1800 });
    const big = canvasSize(2560, 1440, 2, FIELD_DETAIL.full.maxPixels);
    expect(big.width * big.height).toBeLessThanOrEqual(FIELD_DETAIL.full.maxPixels * 1.01);
    const lite = canvasSize(390, 844, 3, FIELD_DETAIL.lite.maxPixels);
    expect(lite.width * lite.height).toBeLessThanOrEqual(FIELD_DETAIL.lite.maxPixels * 1.01);
    expect(FIELD_DETAIL.lite.bake).toBeLessThan(FIELD_DETAIL.full.bake);
  });

  test("lite on four cores or fewer, or a phone-width window", () => {
    expect(isLiteDevice(4, false)).toBe(true);
    expect(isLiteDevice(8, true)).toBe(true);
    expect(isLiteDevice(10, false)).toBe(false);
    expect(isLiteDevice(undefined, false)).toBe(false);
  });

  test("a renderer with no GPU is recognised", () => {
    expect(isSoftwareRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)")).toBe(true);
    expect(isSoftwareRenderer("llvmpipe (LLVM 15.0.7, 256 bits)")).toBe(true);
    expect(isSoftwareRenderer("ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11)")).toBe(true);
    expect(isSoftwareRenderer("ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)")).toBe(false);
  });
});

describe("framing and layers", () => {
  const views = [viewFor(1440, 900), viewFor(390, 844), viewFor(2560, 1080), viewFor(1024, 1366), viewFor(800, 900)];

  test("a phone is framed upright, a wide screen across", () => {
    expect(viewFor(390, 844).portrait).toBe(true);
    expect(viewFor(1440, 900).portrait).toBe(false);
    // On a wide screen the crest stays under the welcome's last line (about a third of the way up).
    const wide = viewFor(1440, 900);
    expect(wide.horizon + CREST_SWELL).toBeLessThan(0.32);
  });

  test("every layer covers the screen under the camera's widest drift and the wind", () => {
    for (const view of views) {
      const extremes = [0, 0.25, 0.5, 0.75].map(cameraAt);
      for (const l of LAYERS) {
        const r = layerRect(l.name, view);
        for (const cam of extremes) {
          for (const sx of [-view.aspect / 2, view.aspect / 2]) {
            const p = layerPoint(sx, 0.5, l.depth, cam, view);
            const slack = l.name === "hill" ? WIND_AMPLITUDE.grass : l.name === "sky" ? 0 : CLOUD_DRIFT[l.name].reach;
            expect(p.x - slack).toBeGreaterThanOrEqual(r.x - 1e-9);
            expect(p.x + slack).toBeLessThanOrEqual(r.x + r.w + 1e-9);
          }
        }
      }
      // The sky reaches the top; the hill holds its whole crest and reaches the foot; below the sky's foot it's hill.
      const sky = layerRect("sky", view);
      expect(sky.y + sky.h).toBeGreaterThanOrEqual(1 + LAYER_MARGIN - 1e-9);
      const hill = layerRect("hill", view);
      expect(hill.y).toBeLessThanOrEqual(-LAYER_MARGIN + 1e-9);
      expect(hill.y + hill.h).toBeGreaterThan(crestTop(view));
      const lowestCrest = view.horizon - view.slope * (view.aspect / 2 + LAYER_MARGIN);
      expect(sky.y).toBeLessThan(lowestCrest - 0.02);
    }
  });

  test("the crest is the same everywhere it is read, and never above its top", () => {
    for (const view of views) {
      for (let x = -view.aspect / 2; x <= view.aspect / 2; x += 0.05) {
        expect(crestAt(x, view)).toBeLessThanOrEqual(crestTop(view) + 1e-9);
      }
    }
  });

  test("the bake stays small and its key changes only when it must", () => {
    const view = viewFor(1440, 900);
    expect(bakeBytes(view, 900, FIELD_DETAIL.full)).toBeLessThan(24 * 1024 * 1024);
    const phone = viewFor(780, 1688);
    expect(bakeBytes(phone, 1688, FIELD_DETAIL.lite)).toBeLessThan(24 * 1024 * 1024);
    expect(bakeKey(view, 900, false)).toBe(bakeKey(viewFor(1450, 905), 905, false));
    expect(bakeKey(view, 900, false)).not.toBe(bakeKey(view, 900, true));
    expect(bakeKey(view, 900, false)).not.toBe(bakeKey(viewFor(900, 1400), 1400, false));
    const s = layerSize("hill", view, 900, FIELD_DETAIL.full);
    expect(s.width).toBeGreaterThan(1000);
    expect(layerSize("sky", view, 900, FIELD_DETAIL.full).width).toBeLessThan(s.width);
  });
});

describe("the painting", () => {
  const wide = viewFor(1440, 900);
  const phone = viewFor(390, 844);
  const ctx = (view: ReturnType<typeof viewFor>, dusk = false, lite = false) => ({ view, palette: dusk ? DUSK : DAY, pixel: 1 / 900, lite });

  test("the big clouds keep the sky behind the text open", () => {
    // Wide: any billow reaching into the text's column (|x| < 0.33) stays above the paragraph.
    for (const view of [wide, viewFor(1280, 800), viewFor(800, 900)]) {
      for (const p of cloudPlan("cloudsHigh", view)) {
        if (!p.near) continue;
        for (const l of cloudLobes(p)) if (Math.abs(l.x) - l.rx < 0.33) expect(l.y - l.ry).toBeGreaterThan(0.62);
      }
    }
    // Phone: the big masses keep to the very top, above the title.
    for (const p of cloudPlan("cloudsHigh", phone)) for (const l of cloudLobes(p)) expect(l.y - l.ry).toBeGreaterThan(0.78);
    // Low clouds sit on the horizon, never up in the sky.
    for (const view of [wide, phone]) for (const p of cloudPlan("cloudsLow", view)) expect(p.base).toBeLessThan(view.horizon + 0.05);
  });

  test("strokes are the same every time, well formed, and within their layer", () => {
    for (const view of [wide, phone]) {
      for (const dusk of [false, true]) {
        for (const name of ["sky", "cloudsHigh", "cloudsLow", "hill"] as const) {
          const a = paintLayer(name, ctx(view, dusk));
          const b = paintLayer(name, ctx(view, dusk));
          expect(a.length % STROKE_FLOATS).toBe(0);
          expect(a.length).toBe(b.length);
          expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
          const kinds = new Set<number>(Object.values(BRUSH));
          const rect = layerRect(name, view);
          for (let i = 0; i < a.length; i += STROKE_FLOATS) {
            for (let j = 0; j < STROKE_FLOATS; j++) expect(Number.isFinite(a[i + j])).toBe(true);
            expect(kinds.has(a[i + 7])).toBe(true);
            for (const c of [a[i + 8], a[i + 9], a[i + 10], a[i + 11]]) {
              expect(c).toBeGreaterThanOrEqual(0);
              expect(c).toBeLessThanOrEqual(1);
            }
            // Rooted within the layer, give or take a stroke's length.
            expect(a[i]).toBeGreaterThan(rect.x - 0.5);
            expect(a[i]).toBeLessThan(rect.x + rect.w + 0.5);
          }
        }
      }
    }
  });

  test("the hill is painted in tens of thousands of strokes, fewer on the lite path", () => {
    const full = paintLayer("hill", ctx(wide)).length / STROKE_FLOATS;
    const lite = paintLayer("hill", ctx(wide, false, true)).length / STROKE_FLOATS;
    expect(full).toBeGreaterThan(10_000);
    expect(full).toBeLessThan(80_000);
    expect(lite).toBeLessThan(full);
    expect(paintLayer("cloudsHigh", ctx(wide)).length / STROKE_FLOATS).toBeGreaterThan(200);
  });
});
