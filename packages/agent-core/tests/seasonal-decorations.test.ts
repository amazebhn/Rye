import { describe, expect, test } from "bun:test";
import { seasonFor, seasonalModeFrom, seasonalSummary, wallDay } from "../../../apps/web/src/components/seasonal/seasons";
import { BAUBLE_COLS, HALO, HOLLY_COLS, PHONE_SAG, planString, SAG, wireY } from "../../../apps/web/src/components/seasonal/wire";

// Noon UTC on a day, so every zone below but the far ones sees the same date.
const day = (iso: string) => new Date(`${iso}T12:00:00Z`);

describe("seasonal decorations: which is up", () => {
  test("Christmas lights from Dec 1 to Jan 6, both days included", () => {
    expect(seasonFor(day("2026-11-30"), "UTC")).toBeNull();
    expect(seasonFor(day("2026-12-01"), "UTC")?.id).toBe("christmas");
    expect(seasonFor(day("2026-12-11"), "UTC")?.id).toBe("christmas");
    expect(seasonFor(day("2026-12-30"), "UTC")?.id).toBe("christmas");
    expect(seasonFor(day("2027-01-02"), "UTC")?.id).toBe("christmas");
    expect(seasonFor(day("2027-01-06"), "UTC")?.id).toBe("christmas");
    expect(seasonFor(day("2027-01-07"), "UTC")).toBeNull();
  });

  test("New Year's Eve and Day win inside the lights' run", () => {
    expect(seasonFor(day("2026-12-31"), "UTC")?.id).toBe("newyear");
    expect(seasonFor(day("2027-01-01"), "UTC")?.id).toBe("newyear");
    expect(seasonFor(day("2026-12-31"), "UTC")?.showing).toContain("Christmas lights until Jan 6");
  });

  test("Halloween bats in the last week of October", () => {
    expect(seasonFor(day("2026-10-23"), "UTC")).toBeNull();
    expect(seasonFor(day("2026-10-24"), "UTC")?.id).toBe("halloween");
    expect(seasonFor(day("2026-10-31"), "UTC")?.id).toBe("halloween");
    expect(seasonFor(day("2026-11-01"), "UTC")).toBeNull();
  });

  test("nothing the rest of the year", () => {
    for (const iso of ["2026-02-14", "2026-03-17", "2026-07-04", "2026-09-30", "2026-11-26"]) {
      expect(seasonFor(day(iso), "UTC")).toBeNull();
    }
  });

  test("the day is the user's, in their time zone", () => {
    // 2026-11-30 at 20:00 in New York is already Dec 1 in UTC and in Tokyo.
    const at = new Date("2026-12-01T01:00:00Z");
    expect(wallDay(at, "America/New_York")).toEqual({ month: 11, day: 30 });
    expect(seasonFor(at, "America/New_York")).toBeNull();
    expect(seasonFor(at, "Asia/Tokyo")?.id).toBe("christmas");
    // Jan 6 ends at midnight where the user is.
    const late = new Date("2027-01-07T03:00:00Z");
    expect(seasonFor(late, "America/Los_Angeles")?.id).toBe("christmas");
    expect(seasonFor(late, "Europe/London")).toBeNull();
  });

  test("no zone, or one the runtime doesn't know: the computer's", () => {
    const at = new Date(2026, 11, 11, 12); // local noon, Dec 11
    expect(seasonFor(at)?.id).toBe("christmas");
    expect(seasonFor(at, "Not/AZone")?.id).toBe("christmas");
    expect(seasonFor(at.getTime(), "")?.id).toBe("christmas");
  });
});

describe("seasonal decorations: the setting's description", () => {
  test("says what is up and until when", () => {
    expect(seasonalSummary(day("2026-12-11"), "UTC")).toBe("Showing now: Christmas lights until Jan 6.");
    expect(seasonalSummary(day("2026-10-28"), "UTC")).toBe("Showing now: Halloween bats until Oct 31.");
  });

  test("otherwise, when the next one starts, across the new year too", () => {
    expect(seasonalSummary(day("2026-06-01"), "UTC")).toBe("Nothing up today. Halloween bats from Oct 24.");
    expect(seasonalSummary(day("2026-11-05"), "UTC")).toBe("Nothing up today. Christmas lights from Dec 1.");
    expect(seasonalSummary(day("2027-01-20"), "UTC")).toBe("Nothing up today. Halloween bats from Oct 24.");
  });
});

describe("seasonal decorations: the setting", () => {
  test("only \"off\" is off; nothing stored, and the three-choice version's \"calm\" and \"lively\", are on", () => {
    expect(seasonalModeFrom(null)).toBe("on");
    expect(seasonalModeFrom(undefined)).toBe("on");
    expect(seasonalModeFrom("off")).toBe("off");
    expect(seasonalModeFrom("lively")).toBe("on");
    expect(seasonalModeFrom("calm")).toBe("on");
    expect(seasonalModeFrom("on")).toBe("on");
  });
});

describe("seasonal decorations: the Christmas string", () => {
  // Header widths in CSS pixels at each screen density's drawn pixel (1×: 2, 2×: 1.5, 3×: 5/3).
  const headers = [[390, 5 / 3], [390, 2], [768, 2], [900, 1.5], [1152, 1.5], [1152, 2], [1440, 2], [2400, 1.5]] as const;
  // A mini bulb, cap and glass.
  const LIGHT_ROWS = 6;

  test("droops SAG deep between pins (less on a phone) and is pinned up at each holly", () => {
    for (const [width, px] of headers) {
      const plan = planString(width, px, LIGHT_ROWS);
      expect(plan.sag).toBe(width < 600 ? PHONE_SAG : SAG);
      const ys = Array.from({ length: plan.cols }, (_, x) => wireY(x, plan.cols, plan.swags, plan.sag));
      expect(Math.max(...ys)).toBe(plan.sag);
      for (const a of plan.anchors) expect(wireY(a, plan.cols, plan.swags, plan.sag)).toBeLessThanOrEqual(1);
    }
  });

  test("no light under a holly sprig or a bauble, and the lights fill the string", () => {
    for (const [width, px] of headers) {
      const plan = planString(width, px, LIGHT_ROWS);
      for (const l of plan.lights) {
        for (const a of plan.anchors) expect(Math.abs(l.centre - a)).toBeGreaterThanOrEqual(HOLLY_COLS / 2 + 1);
        for (const b of plan.baubles) expect(Math.abs(l.centre - b.centre)).toBeGreaterThanOrEqual(BAUBLE_COLS / 2 + 3);
      }
      // About one every 34 CSS pixels, less what the sprigs and baubles take.
      expect(plan.lights.length).toBeGreaterThanOrEqual(Math.floor(width / 34 * 0.55));
    }
  });

  test("baubles hang only near the two ends: in a phone's 16px gutter, else the outer tenth", () => {
    for (const [width, px] of headers) {
      const plan = planString(width, px, LIGHT_ROWS);
      expect(plan.baubles.length).toBe(width < 600 ? 2 : width < 1000 ? 2 : 4);
      for (const b of plan.baubles) {
        const left = (b.centre - Math.floor(BAUBLE_COLS / 2)) * px;
        const right = (b.centre + Math.ceil(BAUBLE_COLS / 2)) * px;
        if (width < 600) expect(left >= 0 && (right <= 16 || left >= width - 16)).toBe(true);
        else expect(right <= width * 0.11 || left >= width * 0.89).toBe(true);
        // Lower than the lights, on a thread from the garland.
        expect(b.top).toBeGreaterThan(b.thread);
        expect(b.top).toBeGreaterThanOrEqual(plan.sag + 2);
      }
    }
  });

  test("the string stays shallow (within 36 CSS pixels under the rule) and the layer holds every light's glow", () => {
    for (const [width, px] of headers) {
      const plan = planString(width, px, LIGHT_ROWS);
      for (const l of plan.lights) {
        expect((l.top + LIGHT_ROWS) * px).toBeLessThanOrEqual(36);
        expect(l.top + LIGHT_ROWS + HALO).toBeLessThanOrEqual(plan.rows);
      }
    }
  });
});
