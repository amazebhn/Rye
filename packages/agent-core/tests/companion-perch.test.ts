import { describe, expect, test } from "bun:test";
import { carry, carryTreat, TREAT_MARGIN, treatSpan, treatSpot, treatTarget } from "../../../apps/web/src/components/fun/perch";

// A seeded random, so every run tries the same spots.
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

// The duck's and the capybara's mouths are about this far ahead of their middles (CSS px).
const MOUTHS = [14, 22, 30];

describe("companion: carried with its perch", () => {
  test("a perch that slides takes it along exactly; one that changes size keeps its share of the length", () => {
    const from = { left: 400, right: 1000 };
    expect(carry(700, from, { left: 544, right: 1144 })).toBe(844);
    expect(carry(400, from, { left: 100, right: 400 })).toBe(100);
    expect(carry(1000, from, { left: 100, right: 400 })).toBe(400);
    expect(carry(550, from, { left: 0, right: 300 })).toBe(75);
    // A step past an end stays a step past it (scaled), so the usual clamp brings it back.
    expect(carry(1003, from, { left: 0, right: 600 })).toBeCloseTo(603, 9);
  });
});

describe("companion: treats only where it can reach them", () => {
  test("every treat comes up inside the span, where its mouth gets over it from either side", () => {
    for (const mouth of MOUTHS) {
      for (const width of [130, 200, 420, 640, 900, 1500]) {
        const random = seeded(width * 31 + mouth);
        const span = treatSpan(width, mouth);
        for (let i = 0; i < 400; i++) {
          const here = random() * width;
          const offset = treatSpot(here, [here], width, mouth, random);
          if (offset === null) continue;
          expect(span).not.toBeNull();
          expect(offset).toBeGreaterThanOrEqual(span!.lo);
          expect(offset).toBeLessThanOrEqual(span!.hi);
          // Reachable from both sides without the animal's middle leaving the perch [0, width].
          expect(offset - mouth).toBeGreaterThanOrEqual(0);
          expect(offset + mouth).toBeLessThanOrEqual(width);
          expect(Math.abs(offset - here)).toBeGreaterThan(40);
        }
      }
    }
  });

  test("no treat on a perch too short to hold one", () => {
    expect(treatSpan(2 * 22 + 2 * TREAT_MARGIN + 39, 22)).toBeNull();
    expect(treatSpot(10, [10], 100, 22, Math.random)).toBeNull();
  });

  test("a treat stays inside the span however the perch shrinks or grows, moving with it, never jumping", () => {
    for (const mouth of MOUTHS) {
      const span = treatSpan(800, mouth)!;
      for (const offset of [span.lo, (span.lo + span.hi) / 2, span.hi, span.lo + 3]) {
        for (const to of [800, 799, 700, 560, 300, 1200]) {
          const moved = carryTreat(offset, 800, to, mouth);
          const next = treatSpan(to, mouth);
          if (!next) {
            expect(moved).toBeNull();
            continue;
          }
          expect(moved!).toBeGreaterThanOrEqual(next.lo - 1e-9);
          expect(moved!).toBeLessThanOrEqual(next.hi + 1e-9);
        }
        // The same perch: not moved at all. A tiny change: a tiny move (one frame of a slide).
        expect(carryTreat(offset, 800, 800, mouth)).toBeCloseTo(offset, 9);
        expect(Math.abs(carryTreat(offset, 800, 797, mouth)! - offset)).toBeLessThanOrEqual(3 + 1e-9);
      }
    }
  });

  test("a perch with no room left: the treat goes (withers), rather than sit out of reach", () => {
    expect(carryTreat(300, 800, 90, 22)).toBeNull();
  });

  test("walking to a treat inside the span ends with its mouth over it and its middle on the perch", () => {
    for (const mouth of MOUTHS) {
      const perch = { left: 300, right: 900 };
      const span = treatSpan(600, mouth)!;
      for (const offset of [span.lo, 250, span.hi]) {
        const treatX = perch.left + offset;
        for (const x of [perch.left, treatX - 1, treatX + 1, perch.right]) {
          const target = treatTarget(perch, treatX, x, mouth);
          expect(target).toBeGreaterThanOrEqual(perch.left);
          expect(target).toBeLessThanOrEqual(perch.right);
          expect(Math.abs(Math.abs(target - treatX) - mouth)).toBeLessThan(1e-9);
        }
      }
      // A treat somehow past the end (never placed there): the target is still on the perch, never into the edge.
      expect(treatTarget(perch, perch.right + 50, perch.right - 10, mouth)).toBe(perch.right);
    }
  });
});
