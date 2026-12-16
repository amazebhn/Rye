import React from "react";
import { spread, Sprite } from "./pixel";

/**
 * A few small pixel bats hanging upside down from the chat header's rule, wings wrapped, their eyes glowing softly.
 * They hang still, and now and then one stretches its wings for a moment (a swap of sprites, seasonal.css). Under
 * reduced motion they stay wrapped.
 */

// X the bat, E its eyes. Upside down: feet on the rule, ears at the bottom.
const FOLDED = [
  "..X.X..",
  "..XXX..",
  ".XXXXX.",
  "XXXXXXX",
  "XXXXXXX",
  ".XXXXX.",
  "..XXX..",
  ".XEXEX.",
  ".XXXXX.",
  ".X...X.",
];
const OPEN = [
  "....X.X....",
  "....XXX....",
  "X..XXXXX..X",
  "XXXXXXXXXXX",
  ".XX.XXX.XX.",
  "..X.XXX.X..",
  "....XXX....",
  "...XEXEX...",
  "...XXXXX...",
  "...X...X...",
];
const CLASSES = { X: "seasonal-bat-fill", E: "seasonal-bat-eye" };

export const BAT_ROWS = OPEN.length;

/**
 * The bats at `places` (window x of their middles, `batPlaces` in wire.ts: fixed ones that never move, and ones that
 * follow the visible left edge, faded out while it moves, `away`), drawn in a scene whose left edge is at window x
 * `origin`.
 */
export default function HalloweenBats({ places, origin, px, away }: {
  places: { fixed: number[]; floating: number[] };
  origin: number;
  px: number;
  away: boolean;
}) {
  // Spread unevenly so they don't read as a pattern; each keeps its beat wherever it hangs.
  const bats = [
    ...places.floating.map((x, i) => ({ x, i, floating: true })),
    ...places.fixed.map((x, i) => ({ x, i: i + places.floating.length, floating: false })),
  ];
  return (
    <div className="seasonal-bats">
      {bats.map(({ x, i, floating }) => {
        const left = Math.round((x - origin) / px) - Math.floor(OPEN[0].length / 2);
        // A stretch every 20–30 s, each bat on its own beat.
        const stretch = 20 + spread(i, 3) * 10;
        return (
          <span
            key={i}
            className={`seasonal-bat${floating ? ` is-floating${away ? " is-away" : ""}` : ""}`}
            style={{ left: left * px, animationDuration: `${stretch}s`, animationDelay: `${-spread(i, 4) * stretch}s` }}
          >
            <span className="seasonal-bat-folded">
              <Sprite rows={FOLDED} classes={CLASSES} px={px} />
            </span>
            <Sprite className="seasonal-bat-open" rows={OPEN} classes={CLASSES} px={px} />
          </span>
        );
      })}
    </div>
  );
}
