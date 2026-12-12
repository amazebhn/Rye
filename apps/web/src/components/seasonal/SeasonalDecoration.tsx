import React, { lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { useIsMobile } from "../../utils/viewport";
import { bulbStyleFrom, type BulbStyle } from "./bulbs";
import ChristmasLights from "./ChristmasLights";
import HalloweenBats, { BAT_ROWS } from "./HalloweenBats";
import NewYearConfetti, { CONFETTI_DEPTH, useConfettiBurst } from "./NewYearConfetti";
import { useDrawnPixel } from "./pixel";
import { useSeason, useSeasonalOn } from "./prefs";
import type { SeasonId } from "./seasons";
import { batPlaces, hollyRise, layoutString } from "./wire";

const SeasonalSnow = lazy(() => import("./SeasonalSnow"));

/**
 * Development only: `localStorage["rye-season-seed"] = "<n>"` hangs the string by another hand (`STRING_SEED`), to
 * compare a few. Ignored in a build.
 */
function previewSeed(): number | undefined {
  if (!import.meta.env.DEV) return undefined;
  try {
    const raw = localStorage.getItem("rye-season-seed");
    const n = raw === null ? NaN : Number(raw);
    return Number.isInteger(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Development only: `localStorage["rye-season-bulb"] = "c9"` (or "mini", "c7", "vintage", "globe") hangs other bulbs
 * on the string (bulbs.ts; `BULB_STYLE` is the one shipped), so the user can try each. Ignored in a build.
 */
function previewBulb(): BulbStyle | undefined {
  if (!import.meta.env.DEV) return undefined;
  try {
    return bulbStyleFrom(localStorage.getItem("rye-season-bulb"));
  } catch {
    return undefined;
  }
}

/**
 * Today's seasonal decoration, hanging under the top bar it is mounted in (ChatHeader): nothing when the setting is
 * off or no season is up. One absolutely placed layer under the bar's rule that takes no pointer and is never laid
 * out, so the bar and the page under it don't move; not printed (print.css), and still and lit under reduced motion.
 * Christmas and New Year add a very light snow (SeasonalSnow), under the same switch.
 */
export default function SeasonalDecoration() {
  const on = useSeasonalOn();
  const season = useSeason();
  if (!on || !season) return null;
  return <Layer id={season.id} />;
}

/** How long the header's edges must stay put before they count as settled (ms): a slide's frames come every 16 ms. */
const SETTLE_MS = 180;

interface Edges {
  left: number;
  right: number;
}

/**
 * The layer's left and right edges in window x, as they last settled, and whether the left edge is moving now (the
 * sidebar sliding). Read again only once they have stayed put for `SETTLE_MS`, so a slide or a resize re-plans the
 * decoration once, after it ends, never every frame (the jitter the user saw).
 */
function useSettledEdges(ref: React.RefObject<HTMLDivElement | null>): { edges: Edges | null; leftMoving: boolean } {
  const [edges, setEdges] = useState<Edges | null>(null);
  const [leftMoving, setLeftMoving] = useState(false);
  const settled = useRef<Edges | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = (): Edges => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right };
    };
    const first = read();
    settled.current = first;
    setEdges(first);
    let timer = 0;
    const observer = new ResizeObserver(() => {
      const now = read();
      const was = settled.current;
      if (was && Math.abs(now.left - was.left) < 0.5 && Math.abs(now.right - was.right) < 0.5) return;
      if (was && Math.abs(now.left - was.left) >= 0.5) setLeftMoving(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const at = read();
        settled.current = at;
        setEdges(at);
        setLeftMoving(false);
      }, SETTLE_MS);
    });
    observer.observe(el);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [ref]);
  return { edges, leftMoving };
}

function Layer({ id }: { id: SeasonId }) {
  const ref = useRef<HTMLDivElement>(null);
  const px = useDrawnPixel();
  const phone = useIsMobile();
  const burst = useConfettiBurst(id === "newyear");
  const { edges, leftMoving } = useSettledEdges(ref);

  const width = edges ? edges.right - edges.left : 0;
  const string = edges && id !== "halloween"
    ? layoutString(edges.left, edges.right, px, phone, { seed: previewSeed(), bulb: previewBulb() })
    : null;
  const rows = id === "halloween" ? BAT_ROWS : string && string.plan.cols >= 40 ? string.rows : 0;
  // The holly's leaves rise above the rule, over the header: the layer starts that much higher (seasonal.css) and
  // everything else is drawn that much lower in it, so it hangs where it always did.
  const rise = string && rows ? hollyRise(px) * px : 0;
  const height = rise + Math.max(rows * px, burst ? CONFETTI_DEPTH : 0);
  // How far the string hangs below the bar (the confetti's passing depth left out), for things floating at the top of
  // the chat that should sit clear of it: the find bar (find-bar.css), and the snow, which starts under it.
  const drop = rows * px;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--seasonal-drop", `${drop}px`);
    return () => {
      root.style.removeProperty("--seasonal-drop");
    };
  }, [drop]);

  // The scene everything is drawn in, in fixed window coordinates: on a wide screen it ends at the header's right edge
  // (which the sidebar never moves) and starts at the window's left (or the string's first column), so the layer's
  // own left edge sliding only covers or uncovers it; on a phone it is the header, as before.
  const origin = !edges ? 0 : string ? string.origin : phone ? edges.left : 0;
  const sceneWidth = !edges ? 0 : string ? string.plan.cols * px : edges.right - origin;
  const scene: React.CSSProperties = phone ? { left: 0, width: sceneWidth, top: rise } : { right: 0, width: sceneWidth, top: rise };
  return (
    <div
      ref={ref}
      className={`seasonal seasonal--${id}`}
      aria-hidden="true"
      style={{ height, ["--seasonal-px" as string]: `${px}px`, ["--seasonal-rise" as string]: `${rise}px` } as React.CSSProperties}
    >
      {edges && width > 0 && (
        <div className="seasonal-scene" style={scene}>
          {id === "halloween"
            ? width / px >= 40 && <HalloweenBats places={batPlaces(edges.left, edges.right, px, phone)} origin={origin} px={px} away={leftMoving} />
            : string && <ChristmasLights layout={string} px={px} away={leftMoving} />}
          {burst && <NewYearConfetti width={sceneWidth} px={px} />}
        </div>
      )}
      {id !== "halloween" && (
        <Suspense fallback={null}>
          <SeasonalSnow px={px} phone={phone} anchor={ref} />
        </Suspense>
      )}
    </div>
  );
}
