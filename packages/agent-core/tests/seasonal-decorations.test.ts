import { describe, expect, test } from "bun:test";
import { seasonFor, seasonalModeFrom, seasonalSummary, wallDay } from "../../../apps/web/src/components/seasonal/seasons";
import {
  BULB_STYLES,
  BULBS,
  bulbStyleFrom,
  LOWEST_BELOW_SAG,
  nextBulbStyle,
  type BulbStyle,
} from "../../../apps/web/src/components/seasonal/bulbs";
import {
  BAUBLE_COLS,
  BAUBLE_ROWS,
  batPlaces,
  BULB_HIT,
  BULB_STYLE,
  bulbHitBoxes,
  CAP_BELOW,
  HALO,
  HOLLY_COLS,
  layoutString,
  PHONE_SAG,
  planString,
  SAG,
  storedBulbStyle,
  wireY,
} from "../../../apps/web/src/components/seasonal/wire";

// The mini string's larger bulb (the shipped default), whose foot sets how low any bulb may hang.
const BIG_ROWS = BULBS.mini.big!.length;
const rowsOf = (bulb: BulbStyle, big: boolean) => (big ? BULBS[bulb].big! : BULBS[bulb].small).length;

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

  test("droops at most SAG deep between pins (less on a phone) and is pinned up at each holly", () => {
    for (const [width, px] of headers) for (const bulb of BULB_STYLES) {
      const plan = planString(width, px, { bulb });
      expect(plan.sag).toBe(width < 600 ? PHONE_SAG : SAG);
      const ys = Array.from({ length: plan.cols }, (_, x) => wireY(x, plan));
      // Reaches the full droop somewhere (within a row: the lowest point of a skewed swag may fall between columns).
      expect(Math.max(...ys)).toBeLessThanOrEqual(plan.sag);
      expect(Math.max(...ys)).toBeGreaterThanOrEqual(plan.sag - 1);
      plan.anchors.forEach((a, j) => expect(wireY(a, plan)).toBe(plan.pins[j + 1]));
      for (const pin of plan.pins) expect(pin).toBeLessThanOrEqual(1);
      // Lights hang clear of the string's lowest point: a lead never takes a bulb lower than one at the bottom.
      for (const l of plan.lights) expect(l.top).toBeLessThanOrEqual(plan.sag + 2);
    }
  });

  test("no light under a holly sprig or a bauble, and the lights fill the string", () => {
    for (const [width, px] of headers) for (const bulb of BULB_STYLES) {
      const plan = planString(width, px, { bulb });
      // A wider bulb keeps further off: its glass reaches past a mini's by this many columns each side.
      const extra = Math.max(0, Math.floor(BULBS[bulb].small[0].length / 2) - 1);
      for (const l of plan.lights) {
        for (const a of plan.anchors) expect(Math.abs(l.centre - a)).toBeGreaterThanOrEqual(HOLLY_COLS / 2 + 1 + extra);
        for (const b of plan.baubles) expect(Math.abs(l.centre - b.centre)).toBeGreaterThanOrEqual(BAUBLE_COLS / 2 + 3 + extra);
      }
      // About one every `gapCss` CSS pixels (34 for the mini), less what the sprigs and baubles take.
      expect(plan.lights.length).toBeGreaterThanOrEqual(Math.floor(width / BULBS[bulb].gapCss * 0.55));
    }
  });

  test("baubles hang only near the two ends: in a phone's 16px gutter, else the outer tenth", () => {
    for (const [width, px] of headers) {
      const plan = planString(width, px);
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
    for (const [width, px] of headers) for (const bulb of BULB_STYLES) {
      const plan = planString(width, px, { bulb });
      for (const l of plan.lights) {
        const rows = rowsOf(bulb, l.big);
        expect((l.top + rows) * px).toBeLessThanOrEqual(36);
        expect(l.top + rows + HALO).toBeLessThanOrEqual(plan.rows);
      }
    }
  });

  test("every bulb style: planned the same every time, and no bulb lower than the mini string's lowest", () => {
    // The shipped default is C9 (the user's pick, 2026-12-12), and planning with it named is planning with nothing named.
    expect(BULB_STYLE).toBe("c9");
    for (const [width, px] of headers) {
      expect(planString(width, px, { bulb: "c9" })).toEqual(planString(width, px));
      const mini = planString(width, px, { bulb: "mini" });
      // The mini string's lowest possible foot: its larger bulb on no lead at the bottom of the deepest swag.
      expect(mini.sag + CAP_BELOW + BIG_ROWS).toBe(mini.sag + LOWEST_BELOW_SAG);
      for (const bulb of BULB_STYLES) for (const seed of [0, 1, 2, 3]) {
        const plan = planString(width, px, { bulb, seed });
        expect(plan.bulb).toBe(bulb);
        expect(planString(width, px, { bulb, seed })).toEqual(plan);
        // The string itself is the same hand's whatever hangs on it: swags, pins and baubles don't change.
        const same = planString(width, px, { seed });
        expect([plan.anchors, plan.pins, plan.depths, plan.skews, plan.baubles])
          .toEqual([same.anchors, same.pins, same.depths, same.skews, same.baubles]);
        // The layer is the same height, so nothing that sits clear of it (the find bar, the snow) moves.
        expect(plan.rows).toBe(same.rows);
        for (const l of plan.lights) {
          expect(l.top + rowsOf(bulb, l.big)).toBeLessThanOrEqual(plan.sag + LOWEST_BELOW_SAG);
          expect(l.lead).toBeGreaterThanOrEqual(0);
          expect(l.top).toBe(wireY(l.attach, plan) + BULBS[bulb].clip + l.lead);
        }
        // Only the mini string has larger bulbs.
        if (!BULBS[bulb].big) expect(plan.lights.every((l) => !l.big)).toBe(true);
      }
    }
  });

  test("the bulb sprites: rectangular, centred on an odd width, cap rows on top, never taller than the room", () => {
    for (const bulb of BULB_STYLES) {
      const spec = BULBS[bulb];
      for (const rows of [spec.small, ...(spec.big ? [spec.big] : [])]) {
        const cols = rows[0].length;
        expect(cols % 2).toBe(1);
        for (const row of rows) expect(row.length).toBe(cols);
        for (const row of rows) expect(row).toMatch(/^[.SsBDWF]+$/);
        rows.slice(0, spec.capRows).forEach((row) => expect(row).toMatch(/^[.Ss]+$/));
        rows.slice(spec.capRows).forEach((row) => expect(row).toMatch(/^[.BDWF]+$/));
        expect(spec.clip + rows.length).toBeLessThanOrEqual(LOWEST_BELOW_SAG);
        expect(spec.clip).toBeGreaterThanOrEqual(1);
        expect(spec.clip).toBeLessThanOrEqual(CAP_BELOW);
      }
    }
    expect(bulbStyleFrom("c9")).toBe("c9");
    expect(bulbStyleFrom(" Globe ")).toBe("globe");
    expect(bulbStyleFrom("bubble")).toBeUndefined();
    expect(bulbStyleFrom(null)).toBeUndefined();
  });

  test("hung by hand: spans, pin heights and droops clearly differ from swag to swag, lights hang at different lengths", () => {
    for (const seed of [0, 1, 2, 3]) {
      for (const [width, px] of [[1440, 1.5], [2400, 1.5], [1100, 2]] as const) {
        for (const bulb of BULB_STYLES) {
          // Whatever the bulbs, they hang at different lengths and some lean.
          const lights = planString(width, px, { seed, bulb }).lights;
          expect(new Set(lights.map((l) => l.lead)).size).toBeGreaterThanOrEqual(3);
          expect(lights.some((l) => l.centre !== l.attach)).toBe(true);
        }
        const plan = planString(width, px, { seed });
        const bounds = [0, ...plan.anchors, plan.cols - 1];
        const spans = bounds.slice(1).map((b, i) => b - bounds[i]);
        // The longest span at least a third longer than the shortest, and droops at least a third apart.
        expect(Math.max(...spans) / Math.min(...spans)).toBeGreaterThan(1.33);
        expect(Math.min(...plan.depths)).toBeLessThanOrEqual(Math.round(Math.max(...plan.depths) * 0.67));
        expect(new Set(plan.pins).size).toBeGreaterThan(1);
        expect(new Set(plan.lights.map((l) => l.lead)).size).toBeGreaterThanOrEqual(3);
        expect(plan.lights.some((l) => l.centre !== l.attach)).toBe(true);
        for (const l of plan.lights) expect(Math.abs(l.centre - l.attach)).toBeLessThanOrEqual(l.lead >= 2 ? 1 : 0);
      }
    }
  });

  test("not stamped out: lights off even spacing, colours not in a fixed order, a few larger", () => {
    const plan = planString(1440, 1.5);
    const gaps = plan.lights.slice(1).map((l, i) => l.centre - plan.lights[i].centre).filter((g) => g < plan.step * 1.6);
    expect(new Set(gaps).size).toBeGreaterThan(3);
    for (let i = 1; i < plan.lights.length; i++) expect(plan.lights[i].colour).not.toBe(plan.lights[i - 1].colour);
    const order = plan.lights.map((l) => l.colour).join("");
    expect(order).not.toBe("01234".repeat(20).slice(0, order.length));
    // A few larger bulbs: only the mini style has them (the shipped C9 is one size).
    const mini = planString(1440, 1.5, { bulb: "mini" });
    const big = mini.lights.filter((l) => l.big).length;
    expect(big).toBeGreaterThan(0);
    expect(big).toBeLessThan(mini.lights.length / 4);
    // The same every time it is planned.
    expect(planString(1440, 1.5)).toEqual(plan);
  });
});

describe("seasonal decorations: steady while the sidebar slides", () => {
  // The header's right edge stays put while the sidebar slides; its left edge goes from the window's edge to past
  // the sidebar. Every point of the plan must be at the same window x whatever the left edge is.
  const lefts = [0, 1, 37.5, 120, 259.5, 260, 288, 400];
  const inWindow = (layout: ReturnType<typeof layoutString>, px: number) => ({
    rows: layout.rows,
    anchors: layout.plan.anchors.map((a) => layout.origin + a * px),
    lights: layout.plan.lights.map((l) => [layout.origin + l.centre * px, l.top, l.colour, l.big]),
    baubles: layout.plan.baubles.map((b) => [layout.origin + b.centre * px, b.top, b.shape, b.colour]),
    depths: layout.plan.depths,
    pins: layout.plan.pins,
    leads: layout.plan.lights.map((l) => [layout.origin + l.attach * px, l.lead]),
  });

  test("the plan for a given point doesn't change as the visible width changes", () => {
    for (const [right, px] of [[1440, 1.5], [1440, 2], [1100, 1.5], [2400, 1.5], [900, 2]] as const) for (const bulb of BULB_STYLES) {
      const first = inWindow(layoutString(lefts[0], right, px, false, { bulb }), px);
      for (const left of lefts.slice(1)) {
        expect(inWindow(layoutString(left, right, px, false, { bulb }), px)).toEqual(first);
      }
      // Anchored to the right edge: the plan's last column ends there.
      const layout = layoutString(288, right, px, false, { bulb });
      expect(layout.origin + layout.plan.cols * px).toBe(right);
    }
  });

  test("the left end's baubles follow the visible edge, fully in view, in a gap between two neighbouring lights", () => {
    for (const [right, px] of [[1440, 1.5], [1440, 2], [1100, 1.5], [900, 2]] as const) for (const bulb of BULB_STYLES) {
      for (const left of lefts) {
        const layout = layoutString(left, right, px, false, { bulb });
        const visible = right - left;
        expect(layout.floating.length).toBe(visible < 1000 ? 1 : 2);
        for (const b of layout.floating) {
          const x0 = layout.origin + (b.centre - Math.floor(BAUBLE_COLS / 2)) * px;
          expect(x0).toBeGreaterThanOrEqual(left);
          // Near the left end: in the visible width's outer sixth or so (the gaps nearest where planString would put
          // them, past a sprig when one is in the way), over the page's margin rather than the text.
          expect(x0 - left).toBeLessThan(Math.max(visible * 0.18, 130));
          for (const l of layout.plan.lights) expect(Math.abs(l.centre - b.centre)).toBeGreaterThanOrEqual(BAUBLE_COLS / 2 + 3);
          for (const a of layout.plan.anchors) expect(Math.abs(a - b.centre)).toBeGreaterThanOrEqual(HOLLY_COLS / 2);
          expect(b.top + BAUBLE_ROWS).toBeLessThanOrEqual(layout.rows);
        }
      }
    }
  });

  test("a phone is planned as it always was, over its own width with baubles in both gutters", () => {
    for (const [width, px] of [[390, 5 / 3], [390, 2], [700, 2]] as const) for (const bulb of BULB_STYLES) {
      const layout = layoutString(0, width, px, true, { bulb });
      expect(layout.origin).toBe(0);
      expect(layout.floating).toEqual([]);
      expect(layout.plan).toEqual(planString(width, px, { bulb }));
      expect(layout.plan.baubles.length).toBe(2);
    }
  });

  test("bats: the right ones in fixed window places, the left one following the visible edge; a phone's as before", () => {
    const at = batPlaces(0, 1440, 1.5, false);
    for (const left of lefts) {
      const places = batPlaces(left, 1440, 1.5, false);
      expect(places.fixed).toEqual(at.fixed);
      expect(places.floating[0]).toBeGreaterThan(left);
      expect(places.floating[0]).toBeLessThan(places.fixed[0] - 30);
    }
    expect(batPlaces(0, 390, 2, true)).toEqual({ fixed: [0.3, 0.74].map((s) => Math.round(s * 195) * 2), floating: [] });
  });
});

describe("seasonal decorations: clicking a bulb cycles the style", () => {
  test("the cycle: the shipped default first, then vintage, globe, C7, mini, and round again", () => {
    expect(BULB_STYLES).toEqual(["c9", "vintage", "globe", "c7", "mini"]);
    expect(BULB_STYLES[0]).toBe(BULB_STYLE);
    const seen: BulbStyle[] = [];
    let style: BulbStyle = BULB_STYLE;
    for (let i = 0; i < BULB_STYLES.length; i++) {
      seen.push(style);
      style = nextBulbStyle(style);
    }
    expect(seen).toEqual([...BULB_STYLES]);
    expect(style).toBe(BULB_STYLE);
    expect(nextBulbStyle("mini")).toBe("c9");
  });

  test("the stored choice: read as written, else the shipped style", () => {
    for (const style of BULB_STYLES) expect(storedBulbStyle(style)).toBe(style);
    expect(storedBulbStyle(" Vintage ")).toBe("vintage");
    expect(storedBulbStyle(null)).toBe(BULB_STYLE);
    expect(storedBulbStyle(undefined)).toBe(BULB_STYLE);
    expect(storedBulbStyle("")).toBe(BULB_STYLE);
    expect(storedBulbStyle("bubble")).toBe(BULB_STYLE);
    expect(storedBulbStyle("lively")).toBe(BULB_STYLE);
  });

  test("a bulb's click target: round the bulb, never above the rule, a small margin below its foot", () => {
    const headers = [[390, 5 / 3], [390, 2], [768, 2], [1440, 1.5], [1440, 2], [2400, 1.5]] as const;
    for (const [width, px] of headers) for (const bulb of BULB_STYLES) for (const seed of [0, 1, 2]) {
      const plan = planString(width, px, { bulb, seed });
      const hits = bulbHitBoxes(plan, px);
      expect(hits.length).toBe(plan.lights.length);
      const boxes = plan.lights.map((l, i) => ({ l, box: hits[i] }));
      for (const { l, box } of boxes) {
        const sprite = l.big ? BULBS[bulb].big! : BULBS[bulb].small;
        const cols = sprite[0].length;
        // Nothing above the header's rule takes the pointer: the holly and the buttons under it stay clickable.
        expect(box.top).toBeGreaterThanOrEqual(0);
        // It covers the bulb's drawn pixels, with at most a few pixels to spare at the sides.
        const glassLeft = (l.centre - Math.floor(cols / 2)) * px;
        expect(box.left).toBeLessThanOrEqual(glassLeft + 1e-9);
        expect(box.left).toBeGreaterThanOrEqual(glassLeft - BULB_HIT.side - 1e-9);
        expect(box.left + box.width).toBeGreaterThanOrEqual(glassLeft + cols * px - 1e-9);
        expect(box.left + box.width).toBeLessThanOrEqual(glassLeft + cols * px + BULB_HIT.side + 1e-9);
        expect(box.top).toBeLessThanOrEqual(l.top * px);
        const foot = (l.top + sprite.length) * px;
        expect(box.top + box.height).toBeCloseTo(foot + BULB_HIT.below, 6);
        // Never more than the mini string's lowest foot plus a pixel: on a phone (a 3× screen) the first message's
        // text starts at about 30 px under the rule, and the target stays above it.
        expect(box.top + box.height).toBeLessThanOrEqual((plan.sag + LOWEST_BELOW_SAG) * px + BULB_HIT.below + 1e-9);
        if (width < 600 && px < 2) expect(box.top + box.height).toBeLessThan(30);
      }
      // Targets keep at least 2 px apart, so the gaps between bulbs stay click-through.
      const sorted = [...hits].sort((a, b) => a.left - b.left);
      for (let i = 1; i < sorted.length; i++) {
        expect(sorted[i].left - (sorted[i - 1].left + sorted[i - 1].width)).toBeGreaterThanOrEqual(2 - 1e-9);
      }
    }
  });
});
