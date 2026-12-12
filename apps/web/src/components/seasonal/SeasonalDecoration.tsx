import React, { useLayoutEffect, useRef, useState } from "react";
import ChristmasLights, { lightsRows } from "./ChristmasLights";
import HalloweenBats, { BAT_ROWS } from "./HalloweenBats";
import NewYearConfetti, { CONFETTI_DEPTH, useConfettiBurst } from "./NewYearConfetti";
import { useDrawnPixel } from "./pixel";
import { useSeason, useSeasonalOn } from "./prefs";
import type { SeasonId } from "./seasons";

/**
 * Today's seasonal decoration, hanging under the top bar it is mounted in (ChatHeader): nothing when the setting is
 * off or no season is up. One absolutely placed layer under the bar's rule that takes no pointer and is never laid
 * out, so the bar and the page under it don't move; not printed (print.css), and still and lit under reduced motion.
 */
export default function SeasonalDecoration() {
  const on = useSeasonalOn();
  const season = useSeason();
  if (!on || !season) return null;
  return <Layer id={season.id} />;
}

function Layer({ id }: { id: SeasonId }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const px = useDrawnPixel();
  const burst = useConfettiBurst(id === "newyear");

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const rows = id === "halloween" ? BAT_ROWS : width > 0 ? lightsRows(width, px) : 0;
  const height = Math.max(rows * px, burst ? CONFETTI_DEPTH : 0);
  // How far the string hangs below the bar (the confetti's passing depth left out), for things floating at the top of
  // the chat that should sit clear of it: the find bar (find-bar.css).
  const drop = rows * px;
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--seasonal-drop", `${drop}px`);
    return () => {
      root.style.removeProperty("--seasonal-drop");
    };
  }, [drop]);
  return (
    <div
      ref={ref}
      className={`seasonal seasonal--${id}`}
      aria-hidden="true"
      style={{ height, ["--seasonal-px" as string]: `${px}px` } as React.CSSProperties}
    >
      {width > 0 && (id === "halloween"
        ? <HalloweenBats width={width} px={px} />
        : <ChristmasLights width={width} px={px} />)}
      {width > 0 && burst && <NewYearConfetti width={width} px={px} />}
    </div>
  );
}
