import React, { useEffect, useState } from "react";

/**
 * Pixel art at the companion's scale: one drawn pixel covers a whole number of device pixels, 2 on a 1× screen and 3
 * on a 2× one (the same sum as `pixelSize` in components/fun/toonRenderer.ts, kept here so the header doesn't load the
 * companion's renderer). Returns CSS pixels.
 */
export function drawnPixel(dpr: number): number {
  return Math.max(2, Math.round(dpr * 1.5)) / dpr;
}

/** One drawn pixel in CSS pixels, following the window to a screen of another density. */
export function useDrawnPixel(): number {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const query = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const changed = () => setDpr(window.devicePixelRatio || 1);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, [dpr]);
  return drawnPixel(dpr);
}

/** A sprite's rows, one character a pixel ("." is empty), as one path per mark (a run of one mark is one rectangle). */
export function spritePaths(rows: string[]): Record<string, string> {
  const paths: Record<string, string> = {};
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const mark = row[x];
      let end = x + 1;
      while (end < row.length && row[end] === mark) end++;
      if (mark !== "." && mark !== " ") paths[mark] = (paths[mark] ?? "") + `M${x} ${y}h${end - x}v1h-${end - x}z`;
      x = end;
    }
  });
  return paths;
}

/**
 * A sprite as an SVG `px` CSS pixels to each of its pixels; `classes` names the class (and so the colour, set in
 * seasonal.css from tokens) of each mark.
 */
export function Sprite({ rows, classes, px, className, style }: {
  rows: string[];
  classes: Record<string, string>;
  px: number;
  className?: string;
  /** Timing for the sprite's own animation (seasonal.css), set per sprite. */
  style?: React.CSSProperties;
}) {
  const paths = spritePaths(rows);
  const w = Math.max(...rows.map((r) => r.length));
  return (
    <svg
      className={className}
      style={style}
      viewBox={`0 0 ${w} ${rows.length}`}
      width={w * px}
      height={rows.length * px}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
    >
      {Object.entries(paths).map(([mark, d]) => <path key={mark} className={classes[mark]} d={d} />)}
    </svg>
  );
}

/** A small deterministic spread for the n-th thing (0…1), so twinkles and places don't change on every render. */
export function spread(n: number, salt = 0): number {
  const x = Math.sin((n + 1) * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}
