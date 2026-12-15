import { describe, expect, test } from "bun:test";
import { towardSubmenu } from "../../../apps/web/src/components/shared/SubmenuRow";

// The environment menu's layout: the row at x 900–1200, y 100–132; its submenu to the left, x 600–896, y 96–400.
const row = { left: 900, right: 1200 };
const left = { left: 600, right: 896, top: 96, bottom: 400 };
// The profile menu's: the submenu to the right of the row.
const right = { left: 1204, right: 1400, top: 96, bottom: 300 };

describe("towardSubmenu", () => {
  test("a move down and toward a submenu on the left counts", () => {
    expect(towardSubmenu({ x: 950, y: 120 }, { x: 930, y: 140 }, left, row)).toBe(true);
    expect(towardSubmenu({ x: 950, y: 120 }, { x: 905, y: 200 }, left, row)).toBe(true);
  });

  test("a move straight down, or away from it, doesn't", () => {
    expect(towardSubmenu({ x: 950, y: 120 }, { x: 950, y: 160 }, left, row)).toBe(false);
    expect(towardSubmenu({ x: 950, y: 120 }, { x: 990, y: 140 }, left, row)).toBe(false);
  });

  test("past the submenu's bottom doesn't", () => {
    expect(towardSubmenu({ x: 950, y: 380 }, { x: 940, y: 430 }, left, row)).toBe(false);
  });

  test("the same toward a submenu on the right", () => {
    expect(towardSubmenu({ x: 1150, y: 120 }, { x: 1170, y: 140 }, right, row)).toBe(true);
    expect(towardSubmenu({ x: 1150, y: 120 }, { x: 1130, y: 140 }, right, row)).toBe(false);
  });

  test("a submenu over its row (a phone) never counts", () => {
    expect(towardSubmenu({ x: 950, y: 120 }, { x: 950, y: 150 }, { left: 900, right: 1200, top: 136, bottom: 300 }, row)).toBe(false);
  });
});
