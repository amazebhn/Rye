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

export default function HalloweenBats({ width, px }: { width: number; px: number }) {
  const cols = Math.floor(width / px);
  if (cols < 40) return null;
  // Two on a phone, three on a wider header, spread unevenly so they don't read as a pattern.
  const places = width < 600 ? [0.3, 0.74] : [0.22, 0.53, 0.83];
  return (
    <div className="seasonal-bats">
      {places.map((at, i) => {
        const left = Math.round(at * cols) - Math.floor(OPEN[0].length / 2);
        // A stretch every 20–30 s, each bat on its own beat.
        const stretch = 20 + spread(i, 3) * 10;
        return (
          <span
            key={i}
            className="seasonal-bat"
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
