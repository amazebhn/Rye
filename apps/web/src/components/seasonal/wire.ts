/**
 * Where everything on the Christmas string goes, in drawn pixels: the garland's swags, the holly pinning it up, the
 * lights along it and the baubles near the ends. Plain functions, tested on their own
 * (packages/agent-core/tests/seasonal-decorations.test.ts). ChristmasLights draws what this plans.
 */

/** How deep a swag droops, in drawn pixels; a little less on a phone, where the chat's first line starts closer. */
export const SAG = 9;
export const PHONE_SAG = 6;
/** The garland is three rows thick round its middle line, which runs a row under the wire's height. */
export const GARLAND_BELOW = 2;
/** A light's cap clips onto the garland's lowest full row. */
export const CAP_BELOW = 2;
/** About how wide a swag is, in CSS pixels. */
const SWAG_CSS = 260;
/** About how far apart the lights are, in CSS pixels. */
const LIGHT_GAP_CSS = 34;
/** The holly sprig at each pin, in drawn pixels (outline included). */
export const HOLLY_COLS = 28;
export const HOLLY_ROWS = 14;
/** A bauble, in drawn pixels (cap included). */
export const BAUBLE_COLS = 7;
export const BAUBLE_ROWS = 8;
/** A light's glow reaches this far past its glass, in drawn pixels. */
export const HALO = 2;

/** The droop for a header `width` CSS pixels wide. */
export function sagFor(width: number): number {
  return width < 600 ? PHONE_SAG : SAG;
}

/** The wire's height (drawn pixels below the rule) at column x of `cols`, drooping `sag` deep in `swags` swags. */
export function wireY(x: number, cols: number, swags: number, sag = SAG): number {
  const length = (cols - 1) / swags;
  const i = Math.min(Math.floor(x / length), swags - 1);
  const t = (x - i * length) / length;
  return Math.round(sag * 4 * t * (1 - t));
}

export interface StringPlan {
  cols: number;
  swags: number;
  sag: number;
  /** Columns where the string is pinned up (a holly sprig each). */
  anchors: number[];
  /** Each light's middle column and the row its cap starts on. */
  lights: Array<{ centre: number; top: number }>;
  /** Each bauble's middle column, the row its thread starts on and the row the bauble starts on. */
  baubles: Array<{ centre: number; thread: number; top: number }>;
  /** Rows the whole string takes, below the rule. */
  rows: number;
}

/**
 * The string for a header `width` CSS pixels wide, at `px` CSS pixels a drawn pixel, with lights `lightRows` tall (cap
 * and glass). Baubles hang only near the two ends (over the page's margins, not the text); on a phone one each side,
 * inside the page's 16px gutter.
 */
export function planString(width: number, px: number, lightRows: number): StringPlan {
  const cols = Math.floor(width / px);
  const sag = sagFor(width);
  const swags = Math.max(2, Math.min(7, Math.round(width / SWAG_CSS)));
  const length = (cols - 1) / swags;
  const anchors = Array.from({ length: swags - 1 }, (_, i) => Math.round((i + 1) * length));
  const at = (css: number) => Math.round(css / px);
  // A phone's gutter; one a side where the margins are narrow; two a side on a wide header.
  const gutter = Math.max(Math.floor(BAUBLE_COLS / 2), Math.floor(16 / px) - Math.ceil(BAUBLE_COLS / 2));
  const ends = width < 600
    ? [gutter, cols - 1 - gutter]
    : width < 1000
      ? [at(width * 0.035), cols - 1 - at(width * 0.035)]
      : [at(width * 0.035), at(width * 0.09), cols - 1 - at(width * 0.09), cols - 1 - at(width * 0.035)];
  const baubles = ends.map((centre, i) => {
    const thread = wireY(centre, cols, swags, sag) + CAP_BELOW;
    // Hanging lower than the lights, the outer ones a little lower again on a wide header.
    const top = Math.max(thread + 3, sag + 2 + (ends.length === 4 && (i === 0 || i === 3) ? 2 : 0));
    return { centre, thread, top };
  });
  const count = Math.max(4, Math.round(width / LIGHT_GAP_CSS));
  const step = cols / count;
  const lights: StringPlan["lights"] = [];
  for (let n = 0; n < count; n++) {
    const centre = Math.round((n + 0.5) * step);
    if (centre < 3 || centre > cols - 4) continue;
    if (anchors.some((a) => Math.abs(a - centre) < HOLLY_COLS / 2 + 1)) continue;
    if (baubles.some((b) => Math.abs(b.centre - centre) < BAUBLE_COLS / 2 + 3)) continue;
    lights.push({ centre, top: wireY(centre, cols, swags, sag) + CAP_BELOW });
  }
  const rows = Math.max(
    HOLLY_ROWS,
    sag + CAP_BELOW + lightRows + HALO,
    ...baubles.map((b) => b.top + BAUBLE_ROWS),
  );
  return { cols, swags, sag, anchors, lights, baubles, rows };
}
