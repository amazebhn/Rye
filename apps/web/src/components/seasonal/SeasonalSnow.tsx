import React, { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

/**
 * A very light pixel snow under the Christmas string (and New Year's), the user's one explicit exception to "nothing
 * moves" in seasonal decorations: a few flakes of one or two drawn pixels drifting slowly down with a slight sway,
 * fading in under the string and out before the composer. Kept off the message column (a flake fades out as it nears
 * the composer's width; on a phone, where the column is the screen, all of it is faint), so it never covers text
 * legibly. About 15–30 on a wide screen, 8 on a phone.
 *
 * One canvas over the window (portalled to the body, fixed, taking no pointer), drawn 30 times a second with only the
 * flakes' own pixels cleared and drawn, clipped to the chat's area (under the header, above the composer, between the
 * content area's edges), so the sidebar and a docked panel cover it. Flakes are in window coordinates, so the sidebar
 * sliding moves none of them. Paused while the tab is hidden (no animation frames), absent under reduced motion and
 * on paper (print.css). Same switch as the rest: Settings → Advanced → Seasonal decorations.
 */

interface Flake {
  x: number;
  y: number;
  /** Falling speed (CSS px a second), sway (px and Hz), its phase, size in drawn pixels, and how opaque at most. */
  vy: number;
  amp: number;
  hz: number;
  phase: number;
  size: number;
  alpha: number;
}

const FPS = 30;
/** Pixels of margin area for each flake on a wide screen, and the most there may be. */
const AREA_PER_FLAKE = 15000;
const MOST = 30;
const PHONE_FLAKES = 8;
/** How far above the composer flakes are gone, and how far under the string they take to appear (CSS px). */
const FADE_OUT = 90;
const FADE_IN = 30;
/** How far either side of the column flakes fade out over (CSS px). */
const COLUMN_FADE = 24;

const rand = (a: number, b: number) => a + Math.random() * (b - a);
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** The chat's composer (not Quick chat's or ⌘K's): the message column is its width. */
function composer(): DOMRect | null {
  const boxes = [...document.querySelectorAll<HTMLElement>(".input-box")].filter(
    (el) => !el.closest(".quick-chat, .chat-search-overlay, .user-edit") && el.getClientRects().length > 0,
  );
  const rects = boxes.map((el) => el.getBoundingClientRect()).sort((a, b) => b.width - a.width);
  return rects[0] ?? null;
}

export default function SeasonalSnow({ px, phone, anchor }: { px: number; phone: boolean; anchor: React.RefObject<HTMLDivElement | null> }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx || reduced) return;
    // One canvas pixel to a drawn pixel (scaled up crisp, `image-rendering: pixelated`): a ninth of the pixels of a
    // full-resolution canvas on a 2× screen, which is what the compositor has to take each frame. Drawn in CSS pixels.
    const size = () => {
      canvas.width = Math.ceil(window.innerWidth / px);
      canvas.height = Math.ceil(window.innerHeight / px);
      canvas.style.width = `${canvas.width * px}px`;
      canvas.style.height = `${canvas.height * px}px`;
      ctx.setTransform(1 / px, 0, 0, 1 / px, 0, 0);
      dirty = [];
    };
    let dirty: Array<[number, number, number]> = [];
    size();
    let colour = "";
    let colourAt = 0;
    const flakes: Flake[] = [];
    const cost = { frames: 0, ms: 0 };

    const area = () => {
      const header = anchor.current?.getBoundingClientRect();
      if (!header) return null;
      const box = composer();
      const top = header.top + Math.min(header.height, 50);
      const bottom = box ? box.top - 8 : window.innerHeight;
      const column = box ? { left: box.left, right: box.right } : null;
      return { left: header.left, right: header.right, top, bottom, column };
    };
    type Area = NonNullable<ReturnType<typeof area>>;
    /** A new flake somewhere in the margins either side of the column (anywhere when there are none to speak of). */
    const spawn = (a: Area, anywhere: boolean): Flake => {
      const spans: Array<[number, number]> = [];
      if (a.column) {
        if (a.column.left - COLUMN_FADE - a.left > 20) spans.push([a.left + 4, a.column.left - COLUMN_FADE]);
        if (a.right - a.column.right - COLUMN_FADE > 20) spans.push([a.column.right + COLUMN_FADE, a.right - 4]);
      }
      if (!spans.length) spans.push([a.left + 4, a.right - 4]);
      const total = spans.reduce((s, [l, r]) => s + (r - l), 0);
      let pick = Math.random() * total;
      let x = spans[0][0];
      for (const [l, r] of spans) {
        if (pick <= r - l) {
          x = l + pick;
          break;
        }
        pick -= r - l;
      }
      return {
        x,
        y: anywhere ? rand(a.top, a.bottom) : a.top - rand(0, 40),
        vy: rand(9, 18),
        amp: rand(3, 10),
        hz: rand(0.12, 0.3),
        phase: rand(0, Math.PI * 2),
        size: Math.random() < 0.25 ? 2 : 1,
        alpha: rand(0.55, 0.9),
      };
    };
    const wanted = (a: Area) => {
      if (phone) return PHONE_FLAKES;
      const columnWidth = a.column ? Math.max(0, Math.min(a.right, a.column.right) - Math.max(a.left, a.column.left)) : 0;
      const margins = Math.max(0, a.right - a.left - columnWidth - 2 * COLUMN_FADE);
      return clamp(Math.round((margins * Math.max(0, a.bottom - a.top)) / AREA_PER_FLAKE), 4, MOST);
    };

    let raf = 0;
    let last = performance.now();
    let t = 0;
    const frame = (time: number) => {
      raf = requestAnimationFrame(frame);
      if (time - last < 1000 / FPS - 2) return;
      const dt = Math.min(0.1, (time - last) / 1000);
      last = time;
      t += dt;
      const started = performance.now();
      const a = area();
      for (const [x, y, s] of dirty) ctx.clearRect(x - px, y - px, s + 2 * px, s + 2 * px);
      dirty = [];
      if (!a || a.bottom - a.top < 60) return;
      if (time - colourAt > 2000) {
        colour = getComputedStyle(document.documentElement).getPropertyValue("--seasonal-snow").trim() || colour;
        colourAt = time;
      }
      const want = wanted(a);
      while (flakes.length < want) flakes.push(spawn(a, true));
      if (flakes.length > want) flakes.length = want;
      // On a phone (or any screen whose column is nearly all of it) the flakes cross it, faint.
      const narrow = !a.column || a.column.right - a.column.left > (a.right - a.left) * 0.8;
      ctx.save();
      ctx.beginPath();
      ctx.rect(a.left, a.top, a.right - a.left, a.bottom - a.top);
      ctx.clip();
      ctx.fillStyle = colour || "#fff";
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.y += f.vy * dt;
        if (f.y > a.bottom || f.x < a.left - 40 || f.x > a.right + 40) {
          flakes[i] = spawn(a, false);
          continue;
        }
        const x = f.x + f.amp * Math.sin(t * f.hz * Math.PI * 2 + f.phase);
        let alpha = f.alpha * clamp((a.bottom - f.y) / FADE_OUT, 0, 1) * clamp((f.y - a.top) / FADE_IN, 0, 1);
        if (a.column) {
          const outside = Math.max(a.column.left - x, x - a.column.right);
          alpha *= narrow ? 0.3 : clamp(outside / COLUMN_FADE, 0, 1);
        }
        if (alpha < 0.02) continue;
        const s = f.size * px;
        // On the drawn-pixel grid, so each flake is crisp and steps a whole drawn pixel at a time.
        const sx = Math.round(x / px) * px;
        const sy = Math.round(f.y / px) * px;
        ctx.globalAlpha = alpha;
        ctx.fillRect(sx, sy, s, s);
        dirty.push([sx, sy, s]);
      }
      ctx.restore();
      cost.frames += 1;
      cost.ms += performance.now() - started;
    };
    raf = requestAnimationFrame(frame);
    window.addEventListener("resize", size);
    const debug = window as unknown as { __ryeSnow?: unknown };
    if (import.meta.env.DEV) {
      debug.__ryeSnow = {
        cost: () => ({ frames: cost.frames, msPerFrame: cost.frames ? +(cost.ms / cost.frames).toFixed(3) : 0 }),
        flakes: () => flakes.length,
        reset: () => {
          cost.frames = 0;
          cost.ms = 0;
        },
      };
    }
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", size);
      if (import.meta.env.DEV) delete debug.__ryeSnow;
    };
  }, [px, phone, anchor, reduced]);

  if (reduced) return null;
  return createPortal(<canvas ref={ref} className="seasonal-snow" aria-hidden="true" />, document.body);
}
