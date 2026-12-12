import React from "react";
import { spread, Sprite } from "./pixel";
import { BAUBLE_COLS, GARLAND_BELOW, HALO, HOLLY_COLS, planString, wireY } from "./wire";

/**
 * A fir garland drooping under the chat header's rule, pinned up with holly, small lights hanging from it and a few
 * baubles near the ends (where they hang over the page's margins, not the text). Everything is on the drawn-pixel grid
 * (one drawn pixel = the companion's), and nothing moves: each light only brightens and dims a little, slowly and out
 * of step with its neighbours. Under reduced motion every light is lit and still (seasonal.css).
 */

// A mini bulb hanging straight from its cap: S the cap, B the glass, D its shaded side, W a glint. (The user tried
// round fairy lights beside these and chose these.)
const LIGHT = [
  ".S.",
  "SSS",
  "BWB",
  "BBD",
  "BBD",
  ".D.",
];
const CAP_ROWS = 2;
const isGlass = (c: string) => c === "B" || c === "D" || c === "W";
const CAP_CLASSES = { S: "seasonal-cap" };
const GLASS_CLASSES = { B: "seasonal-fill", D: "seasonal-shade", W: "seasonal-shine" };

/** The glow round a light's glass: G the near ring, g the far one. Nothing above the glass (the cap is there). */
function haloRows(rows: string[], capRows: number): string[] {
  const glass: Array<[number, number]> = [];
  rows.forEach((row, y) => [...row].forEach((c, x) => { if (isGlass(c)) glass.push([x, y]); }));
  return Array.from({ length: rows.length + HALO }, (_, y) =>
    Array.from({ length: rows[0].length + HALO * 2 }, (_, x) => {
      const near = Math.min(...glass.map(([gx, gy]) => Math.abs(gx - (x - HALO)) + Math.abs(gy - y)));
      return near === 0 || y < capRows ? "." : near === 1 ? "G" : near === 2 ? "g" : ".";
    }).join(""));
}

const only = (rows: string[], keep: (c: string) => boolean) => rows.map((r) => [...r].map((c) => (keep(c) ? c : ".")).join(""));

const SHAPE = {
  cap: only(LIGHT, (c) => c === "S"),
  glass: only(LIGHT, isGlass),
  halo: haloRows(LIGHT, CAP_ROWS),
};
const HALO_CLASSES = { G: "seasonal-glow-near", g: "seasonal-glow-far" };

// The holly at each pin: two spiky leaves with a lit vein (L, l) and three berries under them (R, r their shaded side,
// W a glint), all outlined (o) so the sprig stands clear of the garland behind it.
const LEAF = [
  "..L...L....",
  ".LLL.LLL.L.",
  "LLLLLLLLLLL",
  ".LlllllllLL",
  "..LLLLLLLLL",
  "...L...L...",
];
const BERRY = [
  ".RR.",
  "RWRR",
  "RRRr",
  ".Rr.",
];
function hollyRows(): string[] {
  const w = 26;
  const h = 12;
  const grid = Array.from({ length: h }, () => Array<string>(w).fill("."));
  const stamp = (rows: string[], x0: number, y0: number, mirror = false) => rows.forEach((row, y) => [...row].forEach((c, x) => {
    if (c !== ".") grid[y0 + y][x0 + (mirror ? row.length - 1 - x : x)] = c;
  }));
  stamp(LEAF, 0, 0);
  stamp(LEAF, w - LEAF[0].length, 0, true);
  // The leaves meet over the berries.
  for (let x = 11; x < 15; x++) { grid[2][x] = "L"; grid[3][x] = "L"; }
  stamp(BERRY, 8, 4);
  stamp(BERRY, 14, 4);
  stamp(BERRY, 11, 7);
  // The outline: every empty cell beside the sprig, a cell's border all round.
  const out = Array.from({ length: h + 2 }, (_, y) => Array.from({ length: w + 2 }, (_, x) => grid[y - 1]?.[x - 1] ?? "."));
  return out.map((row, y) => row.map((c, x) => {
    if (c !== ".") return c;
    const near = [[0, -1], [0, 1], [-1, 0], [1, 0]].some(([dx, dy]) => (out[y + dy]?.[x + dx] ?? ".") !== ".");
    return near ? "o" : ".";
  }).join(""));
}
const HOLLY = hollyRows();
const HOLLY_CLASSES = {
  L: "seasonal-holly-leaf", l: "seasonal-holly-vein", R: "seasonal-holly-berry", r: "seasonal-holly-shade",
  W: "seasonal-shine", o: "seasonal-holly-line",
};

// A bauble: C its cap, O the glass, D its shaded side, W a glint.
const BAUBLE = [
  "..CCC..",
  ".OOOOO.",
  "OWOOOOO",
  "OWOOOOD",
  "OOOOOOD",
  "OOOOOOD",
  ".OOOOD.",
  "..ODD..",
];
const BAUBLE_CLASSES = { C: "seasonal-cap", O: "seasonal-fill", D: "seasonal-shade", W: "seasonal-shine" };

const LIGHT_COLOURS = ["is-red", "is-gold", "is-green", "is-blue", "is-orange"];
const BAUBLE_COLOURS = ["is-red", "is-gold", "is-blue", "is-red"];

/**
 * The garland as rows of marks: G fir, g lighter needle tips, T a speck of gold tinsel. Three rows round its middle
 * line, ragged at the top and bottom, with needles poking out here and there.
 */
function garlandRows(cols: number, swags: number, sag: number): string[] {
  const height = sag + GARLAND_BELOW + 2;
  const grid = Array.from({ length: height }, () => Array<string>(cols).fill("."));
  const put = (x: number, y: number, mark: string) => { if (y >= 0 && y < height) grid[y][x] = mark; };
  for (let x = 0; x < cols; x++) {
    const mid = wireY(x, cols, swags, sag) + 1;
    const tone = (salt: number) => (spread(x, salt) > 0.62 ? "g" : "G");
    if (spread(x, 12) > 0.22) put(x, mid - 1, tone(17));
    put(x, mid, spread(x, 16) > 0.9 ? "T" : tone(18));
    if (spread(x, 13) > 0.15) put(x, mid + 1, tone(19));
    if (spread(x, 14) > 0.84) put(x, mid - 2, "g");
    if (spread(x, 15) > 0.8) put(x, mid + 2, spread(x, 20) > 0.7 ? "T" : "g");
  }
  return grid.map((row) => row.join(""));
}
const GARLAND_CLASSES = { G: "seasonal-garland", g: "seasonal-garland-tip", T: "seasonal-tinsel" };

/** Rows of drawn pixels the string takes below the rule at this width (the layer's height). */
export function lightsRows(width: number, px: number): number {
  return planString(width, px, LIGHT.length).rows;
}

export default function ChristmasLights({ width, px }: { width: number; px: number }) {
  const plan = planString(width, px, LIGHT.length);
  if (plan.cols < 40) return null;
  const lightCols = LIGHT[0].length;
  return (
    <div className="seasonal-lights">
      <Sprite className="seasonal-garland-strip" rows={garlandRows(plan.cols, plan.swags, plan.sag)} classes={GARLAND_CLASSES} px={px} />
      {plan.baubles.map((b, i) => (
        <span
          key={`b${i}`}
          className={`seasonal-bauble ${BAUBLE_COLOURS[i % BAUBLE_COLOURS.length]}`}
          style={{ left: (b.centre - Math.floor(BAUBLE_COLS / 2)) * px, top: b.thread * px }}
        >
          <span className="seasonal-thread" style={{ left: Math.floor(BAUBLE_COLS / 2) * px, width: px, height: (b.top - b.thread) * px }} />
          <span className="seasonal-bauble-body" style={{ top: (b.top - b.thread) * px }}>
            <Sprite rows={BAUBLE} classes={BAUBLE_CLASSES} px={px} />
          </span>
        </span>
      ))}
      {plan.lights.map((l, i) => {
        // Every light on its own slow beat, 3.5–7 s a way, starting part way through.
        const twinkle = 3.5 + spread(i, 1) * 3.5;
        return (
          <span
            key={i}
            className={`seasonal-light ${LIGHT_COLOURS[i % LIGHT_COLOURS.length]}`}
            style={{
              left: (l.centre - Math.floor(lightCols / 2) - HALO) * px,
              top: l.top * px,
              ["--twinkle" as string]: `${twinkle}s`,
              ["--twinkle-delay" as string]: `${-spread(i, 2) * twinkle * 2}s`,
            } as React.CSSProperties}
          >
            <Sprite className="seasonal-glow" rows={SHAPE.halo} classes={HALO_CLASSES} px={px} />
            <Sprite className="seasonal-light-cap" rows={SHAPE.cap} classes={CAP_CLASSES} px={px} />
            <Sprite className="seasonal-light-glass" rows={SHAPE.glass} classes={GLASS_CLASSES} px={px} />
          </span>
        );
      })}
      {plan.anchors.map((a, i) => (
        <span key={`h${i}`} className="seasonal-holly" style={{ left: (a - HOLLY_COLS / 2) * px }}>
          <Sprite rows={HOLLY} classes={HOLLY_CLASSES} px={px} />
        </span>
      ))}
    </div>
  );
}
