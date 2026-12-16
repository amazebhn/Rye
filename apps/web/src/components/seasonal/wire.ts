/**
 * Where everything on the Christmas string goes, in drawn pixels: the garland's swags, the holly pinning it up, the
 * lights along it and the baubles near the ends; and where the Halloween bats hang. Plain functions, tested on their
 * own (packages/agent-core/tests/seasonal-decorations.test.ts). ChristmasLights and HalloweenBats draw what these plan.
 *
 * **Nothing already on screen moves while the chat's width changes** (the user saw the string jitter while the
 * sidebar slid: it was planned again for every frame's width). On a wide screen the string is planned once over the
 * header's right edge measured from the window's left (`layoutString`), and drawn anchored to that right edge, which
 * the sidebar never moves: opening the sidebar covers the left part, closing it uncovers it, and no light, pin or swag
 * changes place. Only the baubles at the left end follow the visible edge (`floatingBaubles`): they fade out while it
 * moves and back in where it settles. A phone (whose drawer overlays the page) plans over its width as before.
 */

import { BULBS, bulbCols, bulbRows, bulbStyleFrom, LOWEST_BELOW_SAG, type BulbStyle } from "./bulbs";

export type { BulbStyle } from "./bulbs";

/**
 * The bulbs the string is shipped with (bulbs.ts: mini, c7, c9, vintage, globe). A click on a bulb hangs the next
 * style (`nextBulbStyle`), kept per browser in `localStorage["rye-season-bulb"]` (prefs.ts).
 */
export const BULB_STYLE: BulbStyle = "c9";

/** The style a stored value names, else the shipped one (nothing stored, or a stale or mistyped value). */
export function storedBulbStyle(raw: string | null | undefined): BulbStyle {
  return bulbStyleFrom(raw) ?? BULB_STYLE;
}

/** How deep a swag droops at most, in drawn pixels; a little less on a phone, where the chat's first line starts closer. */
export const SAG = 9;
export const PHONE_SAG = 6;
/** The garland is three rows thick round its middle line, which runs a row under the wire's height. */
export const GARLAND_BELOW = 2;
/** A bauble's thread (and a mini light's cap) clips onto the garland's lowest full row. */
export const CAP_BELOW = 2;
/** About how wide a swag is, in CSS pixels. */
const SWAG_CSS = 260;
/** The holly sprig at each pin, in drawn pixels (outline included): two leaves standing up in a V, berries on top. */
export const HOLLY_COLS = 30;
export const HOLLY_ROWS = 15;
/**
 * How far the holly's leaves rise above the header's rule, over the header (the user: "stick the leaves up … up into
 * the header", "they could overlay the header"), in CSS pixels: as high as they can go without reaching the bottom of
 * any letter or icon in the header (measured at 1440 and 390: the lowest, a button's icon or the title's descenders,
 * ends 19 px above the rule; 16.5 on a phone), with room for its pin's own rise (`wireShape`: two drawn pixels, one
 * on a phone): at most 18 px on a 1× screen, 16.5 at 2×, 16 on a phone. So no sprig needs moving for the title or a
 * button.
 */
export const HOLLY_RISE_CSS = 14;
/** That rise in whole drawn pixels. */
export function hollyRise(px: number): number {
  return Math.floor(HOLLY_RISE_CSS / px);
}
/** A bauble, in drawn pixels (cap included). Both shapes (round, drop) are this size. */
export const BAUBLE_COLS = 7;
export const BAUBLE_ROWS = 8;
/** A light's glow reaches this far past its glass, in drawn pixels. */
export const HALO = 2;
/** How many colours the lights and baubles take turns in (the `--seasonal-bulb-*` tokens). */
export const COLOURS = 5;

/** A small deterministic spread for the n-th thing (0…1), so places, sizes and colours don't change between renders. */
export function spread(n: number, salt = 0): number {
  const x = Math.sin((n + 1) * 12.9898 + salt * 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/** The droop for a header `width` CSS pixels wide. */
export function sagFor(width: number): number {
  return width < 600 ? PHONE_SAG : SAG;
}

/**
 * Which hand hung the string: every irregular choice below (spans, pin heights, droops, the garland's clumps, the
 * lights' spacing and leads) is seeded by place and by this, so the string is the same on every render and in every
 * tab. In development `localStorage["rye-season-seed"]` tries another (SeasonalDecoration).
 */
export const STRING_SEED = 0;

/**
 * The shape of the wire, in drawn pixels: pinned up at `pins` (heights below the rule at column 0, each anchor and the
 * last column), drooping `depths` deep between them, each swag's lowest point a little off its middle (`skews`).
 */
export interface WireShape {
  cols: number;
  anchors: number[];
  pins: number[];
  depths: number[];
  skews: number[];
}

/**
 * Hung by hand, not stamped (the user: "it's so uniform, the dangle height, garland, etc"): swags of different spans
 * (about ±30%, on a wide header one long lazy one), pinned at slightly different heights (0–2 rows above the rule), each drooping
 * between about a third and all of `sag` (longer swags deeper; the shortest always shallow, the longest always as deep
 * as the string may go), its lowest point off centre. The lowest point
 * anywhere is never below `sag`, so the string reaches no further down than it did.
 */
export function wireShape(cols: number, swags: number, sag: number, seed = STRING_SEED): WireShape {
  const s = seed * 101;
  // Spans from a ladder of 0.72…1.28 (so they always differ clearly), shuffled by the seed, nudged a little; and on a
  // wider header one long lazy swag.
  const ladder = Array.from({ length: swags }, (_, i) => 0.72 + (0.56 * i) / Math.max(1, swags - 1));
  const order = ladder.map((_, i) => i).sort((a, b) => spread(a, 51 + s) - spread(b, 51 + s));
  const weights = order.map((k, i) => ladder[k] * (0.95 + 0.1 * spread(i, 57 + s)));
  if (swags >= 4) weights[weights.indexOf(Math.max(...weights))] *= 1.3;
  const total = weights.reduce((a, b) => a + b, 0);
  const anchors: number[] = [];
  let at = 0;
  for (let i = 0; i < swags - 1; i++) {
    at += weights[i] / total * (cols - 1);
    anchors.push(Math.round(at));
  }
  // Pinned up at slightly different heights, at or a little above the rule (over the header, like the holly; up to
  // two rows, one on a phone, so a sprig on a raised pin still clears the header's title and icons): a raised pin
  // gives its swags more droop without them hanging any lower.
  const pinMax = sag >= SAG ? 2 : 1;
  const pins = Array.from({ length: swags + 1 }, (_, j) => 0 - Math.floor(spread(j, 56 + s) * (pinMax + 1)) || 0);
  const mean = total / swags;
  const room = (i: number) => sag - Math.max(pins[i], pins[i + 1]);
  const depths = weights.map((w, i) => {
    const f = (0.32 + 0.68 * spread(i, 53 + s)) * Math.sqrt(w / mean);
    return Math.max(2, Math.min(room(i), Math.round(sag * Math.min(1, f))));
  });
  // The longest swag hangs as low as the string may go.
  const longest = weights.indexOf(Math.max(...weights));
  depths[longest] = room(longest);
  // And the shortest is a shallow one, so the difference always shows.
  const shortest = weights.indexOf(Math.min(...weights));
  if (shortest !== longest) depths[shortest] = Math.min(depths[shortest], Math.max(2, Math.round(room(shortest) * 0.4)));
  const skews = weights.map((_, i) => 0.78 + 0.44 * spread(i, 54 + s));
  return { cols, anchors, pins, depths, skews };
}

/** The wire's height (drawn pixels below the rule) at column x. */
export function wireY(x: number, w: WireShape): number {
  const bounds = [0, ...w.anchors, w.cols - 1];
  let i = 0;
  while (i < bounds.length - 2 && x > bounds[i + 1]) i++;
  const t = Math.max(0, Math.min(1, (x - bounds[i]) / Math.max(1, bounds[i + 1] - bounds[i])));
  const u = Math.pow(t, w.skews[i]);
  return Math.round(w.pins[i] + (w.pins[i + 1] - w.pins[i]) * t + w.depths[i] * 4 * u * (1 - u));
}

export interface Bauble {
  centre: number;
  /** The row its thread starts on and the row the bauble starts on. */
  thread: number;
  top: number;
  /** 0 round, 1 a drop. */
  shape: number;
  colour: number;
}

export interface Light {
  /** Its middle column and the row its cap starts on. */
  centre: number;
  top: number;
  /**
   * Where it is clipped to the garland and how many rows of lead it hangs on below that (0–3): a light on a lead
   * of two or more leans a column to one side (`centre` is then `attach` ± 1), so they hang at slightly different
   * lengths and angles.
   */
  attach: number;
  lead: number;
  /** Which of the `COLOURS` it is, and whether it is one of the odd larger bulbs. */
  colour: number;
  big: boolean;
}

export interface StringPlan extends WireShape {
  swags: number;
  /** The lowest the wire goes (rows below the rule); `depths` are each swag's droop below its pins (`pins`). */
  sag: number;
  /** Which hand hung it (`STRING_SEED`). */
  seed: number;
  /** Which bulbs hang on it (`BULB_STYLE`). */
  bulb: BulbStyle;
  lights: Light[];
  baubles: Bauble[];
  /** Rows the whole string takes, below the rule. */
  rows: number;
  /** About how many columns apart the lights are. */
  step: number;
}

export interface PlanOptions {
  /** Baubles at both ends (a phone's whole width), or only at the right end (the left one follows the visible edge). */
  ends?: "both" | "right";
  /** Another hand's string (`STRING_SEED` by default). */
  seed?: number;
  /** Other bulbs (`BULB_STYLE` by default): their sizes set the spacing, leads and clearances. */
  bulb?: BulbStyle;
}

/** Columns a bulb reaches past the mini's to each side: the clearance round sprigs and baubles grows by it. */
const extraHalf = (bulb: BulbStyle) => Math.max(0, Math.floor(bulbCols(BULBS[bulb]) / 2) - 1);

const baubleAt = (centre: number, outer: boolean, i: number, plan: WireShape & { sag: number }): Bauble => {
  const thread = wireY(centre, plan) + CAP_BELOW;
  // Hanging lower than the lights, the outer ones a little lower again on a wide header.
  const top = Math.max(thread + 3, plan.sag + 2 + (outer ? 2 : 0));
  return { centre, thread, top, shape: spread(i, 41) > 0.5 ? 1 : 0, colour: Math.floor(spread(i, 42) * COLOURS) };
};

/**
 * The string for a header `width` CSS pixels wide, at `px` CSS pixels a drawn pixel, hung with `options.bulb`'s
 * bulbs (bulbs.ts). Baubles hang only near the ends (over the page's margins, not the text); on a phone one each side,
 * inside the page's 16px gutter. Lights are a little irregular in spacing and colour, and on the mini string now and
 * then one is larger. Every style keeps to the same lowest point (`LOWEST_BELOW_SAG`): a taller bulb gets less lead.
 */
export function planString(width: number, px: number, options: PlanOptions = {}): StringPlan {
  const cols = Math.floor(width / px);
  const sag = sagFor(width);
  const swags = Math.max(2, Math.min(7, Math.round(width / SWAG_CSS)));
  const seed = options.seed ?? STRING_SEED;
  const bulb = options.bulb ?? BULB_STYLE;
  const spec = BULBS[bulb];
  const extra = extraHalf(bulb);
  const wire = wireShape(cols, swags, sag, seed);
  const { anchors } = wire;
  const at = (css: number) => Math.round(css / px);
  const shape = { ...wire, sag };
  // A phone's gutter; one a side where the margins are narrow; two a side on a wide header.
  const gutter = Math.max(Math.floor(BAUBLE_COLS / 2), Math.floor(16 / px) - Math.ceil(BAUBLE_COLS / 2));
  const left = width < 600
    ? [{ centre: gutter, outer: false }]
    : width < 1000
      ? [{ centre: at(width * 0.035), outer: false }]
      : [{ centre: at(width * 0.035), outer: true }, { centre: at(width * 0.09), outer: false }];
  const right = left.map((b) => ({ centre: cols - 1 - b.centre, outer: b.outer })).reverse();
  const ends = options.ends === "right" ? right : [...left, ...right];
  const baubles = ends.map((b, i) => baubleAt(b.centre, b.outer, options.ends === "right" ? 10 + i : i, shape));
  const count = Math.max(4, Math.round(width / spec.gapCss));
  const step = cols / count;
  const lights: Light[] = [];
  let colour = 0;
  let lastBig = false;
  const s = seed * 101;
  for (let n = 0; n < count; n++) {
    // Well off the even spacing, a different colour from the one before, now and then a larger bulb, each on a lead
    // of its own length (none below the string's lowest point, so a light in a swag's bottom hangs close) and those
    // on a longer lead leaning a column one way or the other.
    const attach = Math.round((n + 0.5 + (spread(n, 21 + s) - 0.5) * 0.62) * step);
    if (attach < 4 + extra || attach > cols - 5 - extra) continue;
    if (anchors.some((a) => Math.abs(a - attach) < HOLLY_COLS / 2 + 2 + extra)) continue;
    if (baubles.some((b) => Math.abs(b.centre - attach) < BAUBLE_COLS / 2 + 4 + extra)) continue;
    colour = (colour + 1 + Math.floor(spread(n, 22 + s) * (COLOURS - 1))) % COLOURS;
    const big: boolean = !!spec.big && !lastBig && spread(n, 23 + s) > 0.86;
    lastBig = big;
    const y = wireY(attach, wire);
    const r = spread(n, 26 + s);
    // No lower than the string's lowest point, and no bulb's foot below `LOWEST_BELOW_SAG` (so a taller bulb in a
    // swag's bottom hangs on a shorter lead; for the mini string this never binds).
    const bodyRows = (big ? spec.big! : spec.small).length;
    const room = Math.min(sag - y, sag + LOWEST_BELOW_SAG - (y + spec.clip + bodyRows));
    const lead = Math.min(r < 0.35 ? 0 : r < 0.65 ? 1 : r < 0.88 ? 2 : 3, Math.max(0, room));
    const lean = lead >= 2 ? (spread(n, 27 + s) < 0.5 ? -1 : 1) : 0;
    lights.push({ centre: attach + lean, attach, lead, top: y + spec.clip + lead, colour, big });
  }
  const rows = Math.max(
    HOLLY_ROWS,
    sag + spec.clip + bulbRows(spec) + HALO,
    ...baubles.map((b) => b.top + BAUBLE_ROWS),
  );
  return { ...wire, swags, sag, seed, bulb, lights, baubles, rows, step };
}

/**
 * How far a bulb's click target reaches past its drawn pixels, in CSS pixels: a little to each side and up its lead
 * toward the garland, so a click needn't be pixel-exact, and only 1 px below its foot: on a phone-width window the
 * lowest bulbs end 25–28 px under the rule (by the screen's density) and the first message's text starts at about 30.
 */
export const BULB_HIT = { side: 4, above: 3, below: 1 };

export interface HitBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Each light's click target in the scene, in CSS pixels (the scene's top is the header's rule), in `plan.lights`'
 * order. It never reaches above the rule: the header's buttons are there, under the holly, and must keep their
 * clicks. Two lights hung close together share what lies between them, keeping a gap of at least 2 px, so the page
 * under the string is always reachable between bulbs.
 */
export function bulbHitBoxes(plan: StringPlan, px: number): HitBox[] {
  const spec = BULBS[plan.bulb];
  const glass = plan.lights.map((l) => {
    const sprite = l.big && spec.big ? spec.big : spec.small;
    const cols = sprite[0].length;
    const left = (l.centre - Math.floor(cols / 2)) * px;
    return { l, left, right: left + cols * px, rows: sprite.length };
  });
  return glass.map(({ l, left, right, rows }, i) => {
    const room = (a: number) => Math.max(0, Math.min(BULB_HIT.side, a / 2 - 1));
    const before = glass[i - 1] ? room(left - glass[i - 1].right) : BULB_HIT.side;
    const after = glass[i + 1] ? room(glass[i + 1].left - right) : BULB_HIT.side;
    const top = Math.max(0, (l.top - l.lead) * px - BULB_HIT.above);
    const bottom = (l.top + rows) * px + BULB_HIT.below;
    return { left: left - before, top, width: right - left + before + after, height: bottom - top };
  });
}

/**
 * The baubles at the left end of what is visible, `from` being the first visible column and `visible` the visible
 * width in CSS pixels: where `planString` would put them for a header that wide, moved to the nearest gap between two
 * neighbouring lights (so no light is ever skipped or moved for them), fully in view.
 */
export function floatingBaubles(plan: StringPlan, from: number, visible: number, px: number): Bauble[] {
  const at = (css: number) => Math.round(css / px);
  const wanted = visible < 1000
    ? [{ centre: from + at(visible * 0.035), outer: false }]
    : [{ centre: from + at(visible * 0.035), outer: true }, { centre: from + at(visible * 0.09), outer: false }];
  const half = Math.floor(BAUBLE_COLS / 2);
  const clear = half + 4 + extraHalf(plan.bulb);
  // The free stretches between what is already hanging (each light with room for its glow, each holly sprig, each
  // right-end bauble), and the middle of each as a place for one.
  const blocks = [
    ...plan.lights.map((l) => [l.centre - clear, l.centre + clear]),
    ...plan.anchors.map((a) => [a - HOLLY_COLS / 2 - half, a + HOLLY_COLS / 2 + half]),
    ...plan.baubles.map((b) => [b.centre - BAUBLE_COLS - 3, b.centre + BAUBLE_COLS + 3]),
  ].sort((p, q) => p[0] - q[0]);
  const gaps: number[] = [];
  let reach = -Infinity;
  for (const [lo, hi] of blocks) {
    if (reach > -Infinity && lo >= reach) {
      const mid = Math.round((reach + lo) / 2);
      if (mid - half >= from + 1) gaps.push(mid);
    }
    reach = Math.max(reach, hi);
  }
  const used = new Set<number>();
  const out: Bauble[] = [];
  wanted.forEach((w, i) => {
    const pick = gaps.filter((g) => !used.has(g) && (out.length === 0 || g > out[out.length - 1].centre))
      .sort((a, b) => Math.abs(a - w.centre) - Math.abs(b - w.centre))[0];
    if (pick === undefined) return;
    used.add(pick);
    out.push(baubleAt(pick, w.outer, i, plan));
  });
  return out;
}

export interface StringLayout {
  plan: StringPlan;
  /** The window x (CSS pixels) of the plan's column 0. */
  origin: number;
  /** The left end's baubles, following the visible edge. */
  floating: Bauble[];
  /** Rows the layer holds: the string, and room for a left-end bauble wherever the visible edge settles. */
  rows: number;
}

/**
 * The string for a header whose left and right edges are at window x `left` and `right`. On a phone, as it always
 * was: planned over the header. On a wider screen, planned over `right` alone and anchored there, so nothing in the
 * plan depends on where the left edge is: the sidebar sliding only covers or uncovers the left part.
 */
export function layoutString(
  left: number, right: number, px: number, phone: boolean, options: { seed?: number; bulb?: BulbStyle } = {},
): StringLayout {
  const { seed, bulb } = options;
  if (phone) {
    const plan = planString(right - left, px, { seed, bulb });
    return { plan, origin: left, floating: [], rows: plan.rows };
  }
  const plan = planString(right, px, { ends: "right", seed, bulb });
  const origin = right - plan.cols * px;
  const from = Math.ceil((left - origin) / px - 1e-6);
  return {
    plan,
    origin,
    floating: floatingBaubles(plan, from, right - left, px),
    rows: Math.max(plan.rows, plan.sag + CAP_BELOW + 3 + BAUBLE_ROWS),
  };
}

/**
 * Where the bats hang, in window x of their middles: `fixed` ones at shares of `right` (the right edge, which the
 * sidebar never moves), `floating` ones from the visible left edge (they fade out while it moves and back in where it
 * settles). On a phone as before: across its width, two on a narrow one.
 */
export function batPlaces(left: number, right: number, px: number, phone: boolean): { fixed: number[]; floating: number[] } {
  const width = right - left;
  if (phone) {
    const cols = Math.floor(width / px);
    return { fixed: (width < 600 ? [0.3, 0.74] : [0.22, 0.53, 0.83]).map((at) => left + Math.round(at * cols) * px), floating: [] };
  }
  return { fixed: [0.53, 0.83].map((at) => at * right), floating: [left + 0.22 * width] };
}
