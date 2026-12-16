import React, { useMemo } from "react";
import { BULB_STYLES, BULBS, type BulbSpec, type BulbStyle } from "./bulbs";
import { spread, Sprite } from "./pixel";
import {
  BAUBLE_COLS, bulbHitBoxes, GARLAND_BELOW, HALO, HOLLY_COLS, HOLLY_ROWS, hollyRise, wireY,
  type Bauble, type Light, type StringLayout, type StringPlan,
} from "./wire";

/**
 * A fir garland drooping under the chat header's rule, pinned up with holly, small lights hanging from it and a few
 * baubles near the ends (where they hang over the page's margins, not the text). Everything is on the drawn-pixel grid
 * (one drawn pixel = the companion's) and in the fixed coordinates `layoutString` plans (wire.ts): nothing changes
 * place while the chat's width changes; only the left end's baubles fade out and back in where the visible edge
 * settles (`away`).
 *
 * Nothing moves position. Each light's glow brightens and dims slowly on its own beat, and now and then one dims
 * almost out and comes back; a few specks of tinsel catch the light (seasonal.css: opacity only). Under reduced motion
 * every light is lit and still.
 *
 * A click on a bulb hangs the next bulb style (the user: "What if the bulb styles just cycle when I click the strand
 * and we just save it locally"); the swap is instant. Only the bulbs take the pointer, nothing else in the layer.
 */

// The bulbs are sprites in bulbs.ts (the mini bulb the user chose over round fairy lights, and the other styles to
// try): S the cap, s a ridge on it, B the glass, D its shaded side, F a paler core, W a glint or streak.
const isGlass = (c: string) => c === "B" || c === "D" || c === "W" || c === "F";
const isCap = (c: string) => c === "S" || c === "s";
const CAP_CLASSES = { S: "seasonal-cap", s: "seasonal-cap-ridge" };
const GLASS_CLASSES = { B: "seasonal-fill", D: "seasonal-shade", W: "seasonal-shine", F: "seasonal-core" };

/**
 * The glow round a light's glass: G the near ring, g the far one. Nothing above the glass (the cap is there). It
 * follows the glass's outline a step at a time, or for a `round` bulb (the globe) is a soft disc.
 */
function haloRows(rows: string[], capRows: number, round: boolean): string[] {
  const glass: Array<[number, number]> = [];
  rows.forEach((row, y) => [...row].forEach((c, x) => { if (isGlass(c)) glass.push([x, y]); }));
  const far = (dx: number, dy: number) => (round ? Math.hypot(dx, dy) : Math.abs(dx) + Math.abs(dy));
  const [nearMax, farMax] = round ? [1.5, 2.3] : [1, 2];
  return Array.from({ length: rows.length + HALO }, (_, y) =>
    Array.from({ length: rows[0].length + HALO * 2 }, (_, x) => {
      const near = Math.min(...glass.map(([gx, gy]) => far(gx - (x - HALO), gy - y)));
      return near === 0 || y < capRows ? "." : near <= nearMax ? "G" : near <= farMax ? "g" : ".";
    }).join(""));
}

const only = (rows: string[], keep: (c: string) => boolean) => rows.map((r) => [...r].map((c) => (keep(c) ? c : ".")).join(""));

interface Shape {
  cols: number;
  cap: string[];
  glass: string[];
  halo: string[];
}
const shapeOf = (rows: string[], spec: BulbSpec): Shape => ({
  cols: rows[0].length,
  cap: only(rows, isCap),
  glass: only(rows, isGlass),
  halo: haloRows(rows, spec.capRows, spec.halo === "round"),
});
const SHAPES = Object.fromEntries(BULB_STYLES.map((style) => {
  const spec = BULBS[style];
  const small = shapeOf(spec.small, spec);
  return [style, { small, big: spec.big ? shapeOf(spec.big, spec) : small }];
})) as Record<BulbStyle, { small: Shape; big: Shape }>;
const HALO_CLASSES = { G: "seasonal-glow-near", g: "seasonal-glow-far" };

/**
 * The holly at each pin: two spiky leaves standing up and out from the pin in a V (the user: they "blend in", so they
 * stick up from the garland, in a brighter yellow-green, with a dark outline), and three berries on top where they
 * meet. L the leaf's lit upper half, K its lower half, l the vein, R a berry, r its shaded side, W a glint, o outline.
 */
function hollyRows(): string[] {
  const w = HOLLY_COLS - 2;
  const h = HOLLY_ROWS - 2;
  const grid = Array.from({ length: h }, () => Array<string>(w).fill("."));
  const leaf = (bx: number, by: number, tx: number, ty: number) => {
    const lx = tx - bx;
    const ly = ty - by;
    const len = Math.hypot(lx, ly);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const px = x + 0.5 - bx;
        const py = y + 0.5 - by;
        const t = (px * lx + py * ly) / (len * len);
        if (t < 0 || t > 1) continue;
        // Signed distance from the midrib; negative is the leaf's upper side.
        const d = (px * ly - py * lx) / len * Math.sign(lx || 1);
        let half = 3 * Math.pow(Math.sin(Math.PI * Math.min(1, t * 1.08)), 0.75);
        // Holly's spikes: three points along each edge.
        for (const s of [0.32, 0.56, 0.8]) half += 1.1 * Math.max(0, 1 - Math.abs(t - s) / 0.07);
        if (Math.abs(d) > half) continue;
        grid[y][x] = Math.abs(d) < 0.5 && t > 0.12 && t < 0.88 ? "l" : d > 0 ? "L" : "K";
      }
    }
  };
  leaf(w / 2, h - 3.5, w - 0.6, 0.6);
  leaf(w / 2, h - 3.5, 0.6, 0.6);
  const BERRY = [".RR.", "RWRr", "RRRr", ".rr."];
  const stamp = (x0: number, y0: number) => BERRY.forEach((row, y) => [...row].forEach((c, x) => {
    if (c !== "." && grid[y0 + y]?.[x0 + x] !== undefined) grid[y0 + y][x0 + x] = c;
  }));
  stamp(w / 2 - 5, h - 7);
  stamp(w / 2 + 1, h - 7);
  stamp(w / 2 - 2, h - 4);
  // The outline: every empty cell beside the sprig, a cell's border all round.
  const out = Array.from({ length: h + 2 }, (_, y) => Array.from({ length: w + 2 }, (_, x) => grid[y - 1]?.[x - 1] ?? "."));
  return out.map((row, y) => row.map((c, x) => {
    if (c !== ".") return c;
    const near = [[0, -1], [0, 1], [-1, 0], [1, 0]].some(([dx, dy]) => (out[y + dy]?.[x + dx] ?? ".") !== ".");
    return near ? "o" : ".";
  }).join(""));
}
const HOLLY = hollyRows();
const HOLLY_CLASSES = {
  L: "seasonal-holly-leaf", K: "seasonal-holly-leaf-shade", l: "seasonal-holly-vein", R: "seasonal-holly-berry",
  r: "seasonal-holly-shade", W: "seasonal-shine", o: "seasonal-holly-line",
};

// Baubles, two shapes (round and a drop; the user: "very uniform"): C the cap, O the glass, D its shaded side, W a glint.
const BAUBLES = [
  [
    "..CCC..",
    ".OOOOO.",
    "OWOOOOO",
    "OWOOOOD",
    "OOOOOOD",
    "OOOOOOD",
    ".OOOOD.",
    "..ODD..",
  ],
  [
    "..CCC..",
    "..OOO..",
    ".OWOOO.",
    ".OWOOD.",
    "OOOOOOD",
    ".OOOOD.",
    "..OOD..",
    "...D...",
  ],
];
const BAUBLE_CLASSES = { C: "seasonal-cap", O: "seasonal-fill", D: "seasonal-shade", W: "seasonal-shine" };

const COLOUR_CLASSES = ["is-red", "is-gold", "is-green", "is-blue", "is-orange"];

/**
 * The garland as rows of marks: G fir, H a deeper, bluer fir, Y a yellower one, g lighter needle tips, T gold tinsel,
 * and a, b, c specks of tinsel that catch the light now and then (each set on its own beat). Hung by hand, not stamped
 * (the user: "it's so uniform … garland, etc"): it swells and thins along its length, gathers in clumps here and there,
 * has the odd sprig sticking out, shifts between three greens in patches, and its tinsel winds round it (in front,
 * crossing from its top to its bottom, then behind it) rather than running alongside. All seeded by column and seed.
 */
function garlandRows(plan: StringPlan): string[] {
  const { cols, sag } = plan;
  const s = plan.seed * 101;
  // From GARLAND_ABOVE rows above the rule (a raised pin's needles) to below the lowest point.
  const height = GARLAND_ABOVE + sag + GARLAND_BELOW + 5;
  const grid = Array.from({ length: height }, () => Array<string>(cols).fill("."));
  const put = (x: number, y: number, mark: string) => {
    const row = y + GARLAND_ABOVE;
    if (x >= 0 && x < cols && row >= 0 && row < height) grid[row][x] = mark;
  };
  // Where needles gather: every 30–80 columns, 3–8 to each side.
  const clumps: Array<{ at: number; half: number }> = [];
  for (let c = 8 + spread(0, 61 + s) * 30, k = 0; c < cols; k++, c += 30 + spread(k, 62 + s) * 50) {
    clumps.push({ at: c, half: 3 + spread(k, 63 + s) * 5 });
  }
  // A turn every 11–15 columns: steep enough to read as winding round, not as a line alongside.
  const period = 11 + spread(0, 64 + s) * 4;
  const phase = spread(0, 65 + s) * Math.PI * 2;
  for (let x = 0; x < cols; x++) {
    const mid = wireY(x, plan) + 1;
    const clump = Math.max(0, ...clumps.map((c) => 1 - Math.abs(x - c.at) / c.half));
    // How full the garland is here: swelling and thinning along it, fuller in a clump.
    const full = 0.42 + 0.3 * Math.sin(x * 0.071 + 1.3 + s) + 0.22 * Math.sin(x * 0.029 + 0.4 + s * 0.7) + 0.7 * clump;
    // Which green this stretch is.
    const hue = Math.sin(x * 0.043 + s * 1.7) + 0.5 * Math.sin(x * 0.13 + 2 + s);
    const base = hue > 0.8 ? "Y" : hue < -0.75 ? "H" : "G";
    const tone = (salt: number) => {
      const r = spread(x, salt + s);
      return r > 0.64 ? "g" : r < 0.1 ? (base === "G" ? "H" : "G") : base;
    };
    if (spread(x, 12 + s) > 0.3 - 0.3 * full) put(x, mid - 1, tone(17));
    put(x, mid, tone(18));
    if (spread(x, 13 + s) > 0.2 - 0.2 * full) put(x, mid + 1, tone(19));
    if (spread(x, 14 + s) > 1.02 - 0.5 * full) put(x, mid - 2, spread(x, 28 + s) > 0.5 ? "g" : base);
    if (spread(x, 15 + s) > 0.98 - 0.5 * full) put(x, mid + 2, tone(20));
    if (full > 0.85 && spread(x, 25 + s) > 0.5) put(x, mid + 3, "g");
    if (clump > 0.45 && spread(x, 29 + s) > 0.55) put(x, mid - 3, "g");
    // Now and then a sprig sticking out, up and over or down and over.
    if (spread(x, 70 + s) > 0.972) {
      const up = spread(x, 71 + s) < 0.5;
      const dir = spread(x, 72 + s) < 0.5 ? -1 : 1;
      for (let k = 1; k <= 3; k++) put(x + dir * (k - 1), up ? mid - 1 - k : mid + 1 + k, k === 3 ? "g" : base);
    }
  }
  // The tinsel, winding round: in front from crest to trough, then behind.
  for (let x = 0; x < cols; x++) {
    const a = (x / period) * Math.PI * 2 + phase;
    if (Math.cos(a) < -0.15) continue;
    const y = wireY(x, plan) + 1 + Math.round(1.6 * Math.sin(a));
    const r = spread(x, 24 + s);
    put(x, y, r < 0.1 ? "a" : r < 0.2 ? "b" : r < 0.3 ? "c" : "T");
  }
  return grid.map((row) => row.join(""));
}
/** Rows the garland's strip starts above the rule: a pin raised two rows, and its needles above that. */
const GARLAND_ABOVE = 5;
const GARLAND_CLASSES = {
  G: "seasonal-garland", H: "seasonal-garland-deep", Y: "seasonal-garland-warm", g: "seasonal-garland-tip",
  T: "seasonal-tinsel", a: "seasonal-tinsel", b: "seasonal-tinsel", c: "seasonal-tinsel",
};

/** A light's lead, from the garland down to its cap, as runs of one column: [column, first row, rows]. */
function leadRuns(l: Light): Array<[number, number, number]> {
  if (!l.lead) return [];
  const start = l.top - l.lead;
  const lean = l.centre - l.attach;
  if (!lean) return [[l.attach, start, l.lead]];
  // Straight down from the clip, then a step over to where it leans.
  const first = Math.ceil(l.lead / 2);
  return [[l.attach, start, first], [l.centre, start + first, l.lead - first]];
}
/** The specks of one set (a, b or c) alone, drawn in white over the garland and faded in and out (opacity only). */
const glintRows = (rows: string[], mark: string) => only(rows, (c) => c === mark).map((r) => r.replaceAll(mark, "W"));
const GLINT_CLASSES = { W: "seasonal-shine" };

function BaubleOn({ b, px, className = "" }: { b: Bauble; px: number; className?: string }) {
  return (
    <span
      className={`seasonal-bauble ${COLOUR_CLASSES[b.colour]}${className}`}
      style={{ left: (b.centre - Math.floor(BAUBLE_COLS / 2)) * px, top: b.thread * px }}
    >
      <span className="seasonal-thread" style={{ left: Math.floor(BAUBLE_COLS / 2) * px, width: px, height: (b.top - b.thread) * px }} />
      <span className="seasonal-bauble-body" style={{ top: (b.top - b.thread) * px }}>
        <Sprite rows={BAUBLES[b.shape]} classes={BAUBLE_CLASSES} px={px} />
      </span>
    </span>
  );
}

export default function ChristmasLights({ layout, px, away, onCycle }: {
  layout: StringLayout;
  px: number;
  away: boolean;
  /** A click on a bulb: hang the next bulb style (prefs.ts). */
  onCycle?: () => void;
}) {
  const { plan, floating } = layout;
  const hint = `Bulbs: ${BULBS[plan.bulb].label} · click for another`;
  const garland = useMemo(() => garlandRows(plan), [plan]);
  const hits = useMemo(() => bulbHitBoxes(plan, px), [plan, px]);
  if (plan.cols < 40) return null;
  return (
    <div className="seasonal-lights">
      <span className="seasonal-garland-strip" style={{ top: -GARLAND_ABOVE * px }}>
        <Sprite rows={garland} classes={GARLAND_CLASSES} px={px} />
        {["a", "b", "c"].map((mark, i) => (
          <Sprite key={mark} className={`seasonal-glint seasonal-glint-${i + 1}`} rows={glintRows(garland, mark)} classes={GLINT_CLASSES} px={px} />
        ))}
      </span>
      {plan.baubles.map((b) => <BaubleOn key={`b${b.centre}`} b={b} px={px} />)}
      {/* Keyed by place: one that moves to another gap (the edge settled elsewhere, other bulbs hung) is a new one
          and fades in there (seasonal.css), rather than jumping. */}
      {floating.map((b) => <BaubleOn key={`f${b.centre}`} b={b} px={px} className={` is-floating${away ? " is-away" : ""}`} />)}
      {plan.lights.flatMap((l) => leadRuns(l).map(([x, y, rows]) => (
        <span key={`w${l.attach}-${x}`} className="seasonal-thread" style={{ left: x * px, top: y * px, width: px, height: rows * px }} />
      )))}
      {plan.lights.map((l) => {
        const shape = l.big ? SHAPES[plan.bulb].big : SHAPES[plan.bulb].small;
        const n = l.centre;
        // Every light on its own slow beat, a soft brightening and dimming 2.4–4.6 s each way, starting part way
        // through; about one in three also dims almost out for a moment every 14–26 s.
        const twinkle = 2.4 + spread(n, 1) * 2.2;
        const dips = spread(n, 3) < 0.34;
        const dip = 14 + spread(n, 4) * 12;
        return (
          <span
            key={`l${n}`}
            className={`seasonal-light seasonal-light--${plan.bulb} ${COLOUR_CLASSES[l.colour]}`}
            style={{
              left: (l.centre - Math.floor(shape.cols / 2) - HALO) * px,
              top: l.top * px,
              ["--twinkle" as string]: `${twinkle.toFixed(2)}s`,
              ["--twinkle-delay" as string]: `${(-spread(n, 2) * twinkle * 2).toFixed(2)}s`,
            } as React.CSSProperties}
          >
            <span
              className={`seasonal-lamp${dips ? " is-dipping" : ""}`}
              style={dips ? { animationDuration: `${dip.toFixed(1)}s`, animationDelay: `${(-spread(n, 5) * dip).toFixed(1)}s` } : undefined}
            >
              <span className="seasonal-twinkle">
                <Sprite className="seasonal-glow" rows={shape.halo} classes={HALO_CLASSES} px={px} />
                <Sprite className="seasonal-light-glass" rows={shape.glass} classes={GLASS_CLASSES} px={px} />
              </span>
            </span>
            <Sprite className="seasonal-light-cap" rows={shape.cap} classes={CAP_CLASSES} px={px} />
          </span>
        );
      })}
      {plan.anchors.map((a, j) => (
        // At its pin's own height (the pins aren't on a ruler line).
        <span key={`h${a}`} className="seasonal-holly" style={{ left: (a - HOLLY_COLS / 2) * px, top: (plan.pins[j + 1] - hollyRise(px)) * px }}>
          <Sprite rows={HOLLY} classes={HOLLY_CLASSES} px={px} />
        </span>
      ))}
      {onCycle && hits.map((box, i) => {
        // The only things in the layer that take the pointer (seasonal.css): a small box round each bulb, never above
        // the header's rule (`bulbHitBoxes`), so the holly and the gaps between bulbs stay click-through. Decoration,
        // so out of the tab order; Settings → Advanced → Seasonal decorations picks a style too.
        return (
          <span
            key={`c${plan.lights[i].centre}`}
            className="seasonal-bulb-hit"
            title={hint}
            style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
            onClick={(e) => {
              e.stopPropagation();
              onCycle();
            }}
          />
        );
      })}
    </div>
  );
}
