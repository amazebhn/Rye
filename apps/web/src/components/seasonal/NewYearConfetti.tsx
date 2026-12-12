import React, { useEffect, useState } from "react";
import { spread } from "./pixel";

/**
 * Pixel confetti falling from the chat header's rule on New Year, once a day in this browser. Never under reduced
 * motion.
 */

const KEY = "rye-seasonal-confetti";
const COLOURS = ["is-red", "is-gold", "is-green", "is-blue", "is-orange"];
/** How far below the rule it falls, in CSS pixels; the layer is this tall while it does. */
export const CONFETTI_DEPTH = 140;
/** How long a burst lasts, in milliseconds (the slowest bit's fall plus its delay). */
export const CONFETTI_MS = 3600;

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Whether this visit gets New Year's burst; marks the day as done (once a day, across tabs and reloads). */
function claimBurst(): boolean {
  if (reducedMotion()) return false;
  try {
    if (localStorage.getItem(KEY) === today()) return false;
    localStorage.setItem(KEY, today());
  } catch {
    // Private mode: a burst per page, which is still only on New Year's two days.
  }
  return true;
}

/** When this page's burst ends (0: none); asked once per page, so a remount (React's development double mount, a
 *  header redrawn) carries on the same burst instead of losing it or starting another. */
let burstUntil = 0;
let asked = false;

/** Whether New Year's burst is falling now (`active`: it is New Year and decorations are on). */
export function useConfettiBurst(active: boolean): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!active) return;
    if (!asked) {
      asked = true;
      if (claimBurst()) burstUntil = Date.now() + CONFETTI_MS;
    }
    const left = burstUntil - Date.now();
    if (left <= 0) return;
    setOn(true);
    const timer = window.setTimeout(() => setOn(false), left);
    return () => window.clearTimeout(timer);
  }, [active]);
  return on;
}

/** One burst across the whole width. */
export default function NewYearConfetti({ width, px }: { width: number; px: number }) {
  const count = width < 600 ? 18 : 36;
  return (
    <div className="seasonal-confetti">
      {Array.from({ length: count }, (_, i) => {
        const x = Math.round((spread(i, 5) * (width - 40) + 20) / px) * px;
        const fall = 50 + spread(i, 6) * (CONFETTI_DEPTH - 60);
        const drift = (spread(i, 7) - 0.5) * 36;
        const tall = spread(i, 8) > 0.5;
        return (
          <span
            key={i}
            className={`seasonal-confetti-bit ${COLOURS[i % COLOURS.length]}`}
            style={{
              left: x,
              width: px,
              height: tall ? px * 2 : px,
              // Whole drawn pixels, so each bit lands crisp.
              ["--fall" as string]: `${Math.round(fall / px) * px}px`,
              ["--drift" as string]: `${Math.round(drift / px) * px}px`,
              animationDuration: `${1.8 + spread(i, 9) * 1.2}s`,
              animationDelay: `${spread(i, 10) * 0.5}s`,
            }}
          />
        );
      })}
    </div>
  );
}
