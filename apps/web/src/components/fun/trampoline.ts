/**
 * The trampoline a very high drop bounces on (Companion.tsx, carry.ts), as pixel art at the animal's drawn-pixel size:
 * seen three-quarters, a little from above (the user: "could have a slight perspective"), so its frame is an ellipse
 * with the bed inside it, springs along its far edge, and four legs down to the perch. As the bed is pressed its middle
 * darkens and its underside bulges out below the near side of the frame. Plain data, no DOM: rows of characters, one
 * per drawn pixel, that Companion.tsx turns into SVGs (`pixelSvg`).
 *
 * Two layers: `back` (the far legs, the far half of the frame, the bed and its underside) goes under the animal, and
 * `front` (the near half of the frame and the near legs) over it, so its feet sink behind the near rim as the bed dips.
 *
 * Rows are counted in drawn pixels from the line the animal stands on (0), up negative. `lift` is how many rows its bed
 * rests above that line (0: folded flat), `sag` how many rows the middle of its bed is pressed below its rest: the
 * animal's feet are at `sag - lift` (carry.ts `bedSurface`), so the bed is drawn exactly under them.
 */

/** Its width in drawn pixels, and its frame's half-height as an ellipse (how much it is seen from above). */
export const TRAMP_W = 60;
export const TRAMP_RY = 5;

/**
 * Its colours (its own, like the treats'): outline, frame, the frame's shaded side, legs, bed, the bed pressed deep,
 * the bed's sheen, springs.
 */
export const TRAMP_COLORS = {
  X: "#2c2430",
  R: "#3f8fd2",
  r: "#2b6aa6",
  L: "#8a8f99",
  B: "#2f3a52",
  k: "#1c2232",
  b: "#45557a",
  S: "#c3c9d4",
};

const RX = TRAMP_W / 2 - 0.5;
const RXI = RX - 4.5;
const RYI = TRAMP_RY - 2;

export interface TrampolineArt {
  back: string[];
  front: string[];
  /** The row (counted as above) of the first row of both layers: draw them that many drawn pixels below the line. */
  top: number;
}

/** The trampoline with its bed resting `lift` rows above the line and pressed `sag` rows below that (whole rows). */
export function trampolineArt(lift: number, sag: number): TrampolineArt {
  const L = Math.max(0, Math.round(lift));
  const s0 = Math.max(0, Math.round(sag));
  const rim = -L;
  const cx = (TRAMP_W - 1) / 2;
  const top = rim - TRAMP_RY - 1;
  const bottom = Math.max(TRAMP_RY + 1, rim + TRAMP_RY + 3, rim + Math.ceil(RYI) + s0 + 2);
  const layer = () => Array.from({ length: bottom - top + 1 }, () => [...".".repeat(TRAMP_W)]);
  const back = layer();
  const front = layer();
  const put = (grid: string[][], c: number, y: number, ch: string) => {
    const row = grid[y - top];
    if (row && c >= 0 && c < TRAMP_W) row[c] = ch;
  };
  const inOuter = (c: number, y: number) => ((c - cx) / RX) ** 2 + ((y - rim) / TRAMP_RY) ** 2 <= 1;
  const inInner = (c: number, y: number) => ((c - cx) / RXI) ** 2 + ((y - rim) / RYI) ** 2 <= 1;

  // A leg at angle `a` round the frame (radians; + toward you), straight down from `below` rows under the frame's
  // edge there (a near leg starts under the frame's side) to the ellipse it stands on, round the line.
  const leg = (grid: string[][], a: number, below: number) => {
    const c = Math.round(cx + RX * 0.86 * Math.cos(a)) - 1;
    const from = Math.round(rim + TRAMP_RY * Math.sin(a)) + below;
    const to = Math.round(TRAMP_RY * 0.8 * Math.sin(a));
    for (let y = from; y <= to; y++) {
      put(grid, c, y, "X");
      put(grid, c + 1, y, y === to ? "X" : "L");
    }
  };
  leg(back, Math.PI + 0.3, 0);
  leg(back, -0.3, 0);

  // The underside of the bed, bulging below the frame as it is pressed: deepest in the middle.
  if (s0 > 0) {
    for (let c = 0; c < TRAMP_W; c++) {
      const k = 1 - ((c - cx) / RXI) ** 2;
      if (k <= 0) continue;
      const low = Math.round(rim + RYI * Math.sqrt(k) + s0 * k);
      for (let y = rim; y <= low; y++) put(back, c, y, "B");
      put(back, c, low + 1, "X");
    }
  }

  // The frame and the bed in it, pixel by pixel: the bed and the far half of the frame behind, the near half in front.
  for (let y = rim - TRAMP_RY; y <= rim + TRAMP_RY; y++) {
    for (let c = 0; c < TRAMP_W; c++) {
      if (!inOuter(c, y)) continue;
      if (inInner(c, y)) {
        // The bed: springs along its far edge, its near edge a dark seam; darker in the middle the harder it is
        // pressed; a little sheen toward the far side.
        const edge = !inInner(c - 1, y) || !inInner(c + 1, y) || !inInner(c, y - 1) || !inInner(c, y + 1);
        const r2 = ((c - cx) / RXI) ** 2 + ((y - rim) / RYI) ** 2;
        if (edge) put(y > rim ? front : back, c, y, y < rim ? (c % 2 ? "S" : "X") : "X");
        else if (s0 > 0 && r2 < Math.min(0.55, 0.12 * s0)) put(back, c, y, "k");
        else put(back, c, y, y < rim - RYI * 0.4 && c % 2 === 0 ? "b" : "B");
        continue;
      }
      // The near half's lower edge isn't outlined: its side, in shade, continues below it.
      const edge = !inOuter(c - 1, y) || !inOuter(c + 1, y) || !inOuter(c, y - 1) || (y <= rim && !inOuter(c, y + 1));
      put(y > rim ? front : back, c, y, edge ? "X" : y < rim && inInner(c, y + 1) ? "r" : "R");
    }
  }
  // The frame's side, in shade under its near half, and the outline under that.
  for (let c = 0; c < TRAMP_W; c++) {
    let lowest = -Infinity;
    for (let y = rim; y <= rim + TRAMP_RY; y++) if (inOuter(c, y)) lowest = y;
    if (lowest === -Infinity) continue;
    put(front, c, lowest + 1, "r");
    put(front, c, lowest + 2, "X");
  }
  leg(front, Math.PI - 0.9, 3);
  leg(front, 0.9, 3);

  const rows = (grid: string[][]) => grid.map((r) => r.join(""));
  return { back: rows(back), front: rows(front), top };
}
