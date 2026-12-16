/**
 * The board surface's geometry, as plain functions (tested from packages/agent-core/tests/boards-web.test.ts): the
 * view (pan and zoom), turning a point on screen into one on the board and back, zooming toward a point, fitting the
 * cards in the frame, and which cards a marquee touches. BoardCanvas draws with them; nothing here knows the DOM.
 *
 * A point on screen (relative to the surface's top left) is `world × zoom + (x, y)`.
 */

export interface View {
  x: number;
  y: number;
  zoom: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 2;
/** The zoom control's − and + step. */
export const ZOOM_STEP = 1.25;

export const clampZoom = (z: number): number => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number.isFinite(z) ? z : 1));

export const screenToWorld = (view: View, p: Point): Point => ({ x: (p.x - view.x) / view.zoom, y: (p.y - view.y) / view.zoom });

export const worldToScreen = (view: View, p: Point): Point => ({ x: p.x * view.zoom + view.x, y: p.y * view.zoom + view.y });

/** The view zoomed to `zoom` (clamped) with the board point under `p` (screen) staying under it. */
export function zoomAt(view: View, zoom: number, p: Point): View {
  const next = clampZoom(zoom);
  const k = next / view.zoom;
  return { x: p.x - (p.x - view.x) * k, y: p.y - (p.y - view.y) * k, zoom: next };
}

/**
 * How much one wheel event zooms (⌘/Ctrl + wheel, or a trackpad pinch, which the browser sends as a wheel with
 * ctrlKey and small deltas). A mouse wheel's notch is capped, so one notch is about 1.4× and a pinch follows the
 * fingers smoothly.
 */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
  const px = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1);
  return Math.exp(-Math.max(-60, Math.min(60, px)) * 0.006);
}

/** A wheel event's pan in screen pixels (a trackpad's two-finger scroll, or a mouse wheel; Shift turns it sideways). */
export function wheelPan(e: { deltaX: number; deltaY: number; deltaMode: number; shiftKey: boolean }): Point {
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
  const dx = e.deltaX * unit;
  const dy = e.deltaY * unit;
  return e.shiftKey && dx === 0 ? { x: -dy, y: 0 } : { x: -dx, y: -dy };
}

/** The smallest rectangle holding every rect, or null for none. */
export function boundsOf(rects: readonly Rect[]): Rect | null {
  if (rects.length === 0) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * The view that shows every rect in a frame of `size`, centred, with `padding` (a share of the frame) round them,
 * never larger than `maxZoom` (so a board of two cards isn't blown up) nor outside the zoom range. No cards: the
 * board's origin at the frame's top left, at 100%.
 */
export function fitView(rects: readonly Rect[], size: { w: number; h: number }, padding = 0.06, maxZoom = 1, coverRight = 0): View {
  const b = boundsOf(rects);
  // `coverRight`: pixels at the frame's right that something floats over (the board's chat), left out of the fit.
  const w = Math.max(size.w * 0.4, size.w - Math.max(0, coverRight));
  if (!b || w <= 0 || size.h <= 0) return { x: 24, y: 24, zoom: 1 };
  const availW = w * (1 - padding * 2);
  const availH = size.h * (1 - padding * 2);
  const zoom = clampZoom(Math.min(maxZoom, availW / Math.max(1, b.w), availH / Math.max(1, b.h)));
  return { x: w / 2 - (b.x + b.w / 2) * zoom, y: size.h / 2 - (b.y + b.h / 2) * zoom, zoom };
}

/** The view with `p` (a board point) in the frame's middle, at `zoom`. */
export function centreOn(p: Point, size: { w: number; h: number }, zoom: number): View {
  const z = clampZoom(zoom);
  return { x: size.w / 2 - p.x * z, y: size.h / 2 - p.y * z, zoom: z };
}

/** The rectangle between two corners, whichever way it was dragged. */
export function rectBetween(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}

const touches = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** The cards a marquee touches (any part of them, as Figma and FigJam select), in the order given. */
export function marqueeHits<T extends Rect & { id: number }>(cards: readonly T[], box: Rect): number[] {
  if (box.w <= 0 && box.h <= 0) return [];
  return cards.filter((c) => touches(c, box)).map((c) => c.id);
}

/** The zoom control's next level: a step up or down, landing on 100% when it passes it. */
export function stepZoom(zoom: number, dir: 1 | -1): number {
  const next = dir > 0 ? zoom * ZOOM_STEP : zoom / ZOOM_STEP;
  if ((zoom < 1 && next > 1) || (zoom > 1 && next < 1)) return 1;
  return clampZoom(next);
}

/** Where a link's end sits on a card's side (its middle). */
export function sidePoint(r: Rect, side: "left" | "right" | "top" | "bottom"): Point {
  switch (side) {
    case "left":
      return { x: r.x, y: r.y + r.h / 2 };
    case "right":
      return { x: r.x + r.w, y: r.y + r.h / 2 };
    case "top":
      return { x: r.x + r.w / 2, y: r.y };
    default:
      return { x: r.x + r.w / 2, y: r.y + r.h };
  }
}

/**
 * A link's path between two sides: a smooth curve leaving each card straight out of its side (the way React Flow's
 * bezier edges ran, which the board drew before), and the point halfway for its label.
 */
export function linkPath(a: Point, aSide: string, b: Point, bSide: string): { d: string; mid: Point } {
  const dist = Math.max(40, Math.min(160, Math.hypot(b.x - a.x, b.y - a.y) / 2));
  const out = (p: Point, side: string): Point =>
    side === "left" ? { x: p.x - dist, y: p.y } : side === "right" ? { x: p.x + dist, y: p.y } : side === "top" ? { x: p.x, y: p.y - dist } : { x: p.x, y: p.y + dist };
  const c1 = out(a, aSide);
  const c2 = out(b, bSide);
  const mid = {
    x: 0.125 * a.x + 0.375 * c1.x + 0.375 * c2.x + 0.125 * b.x,
    y: 0.125 * a.y + 0.375 * c1.y + 0.375 * c2.y + 0.125 * b.y,
  };
  const r = (n: number) => Math.round(n * 10) / 10;
  return { d: `M${r(a.x)},${r(a.y)} C${r(c1.x)},${r(c1.y)} ${r(c2.x)},${r(c2.y)} ${r(b.x)},${r(b.y)}`, mid };
}

// ── Arrows ──────────────────────────────────────────────────────────────────

export type Side = "left" | "right" | "top" | "bottom";

/** The direction out of a card through a side. */
export const outward = (side: Side): Point =>
  side === "left" ? { x: -1, y: 0 } : side === "right" ? { x: 1, y: 0 } : side === "top" ? { x: 0, y: -1 } : { x: 0, y: 1 };

/**
 * Which sides an arrow from `a` to `b` leaves and enters by. Along the axis where the two cards have a clear gap
 * between them (so the curve never runs back over either card); when both axes have one, or neither does (the cards
 * overlap), the one that separates their middles more for their sizes, as `linkSides` decides.
 */
export function arrowSides(a: Rect, b: Rect): { source: Side; target: Side } {
  const dx = b.x + b.w / 2 - (a.x + a.w / 2);
  const dy = b.y + b.h / 2 - (a.y + a.h / 2);
  const gapX = dx >= 0 ? b.x - (a.x + a.w) : a.x - (b.x + b.w);
  const gapY = dy >= 0 ? b.y - (a.y + a.h) : a.y - (b.y + b.h);
  const horizontalAxis = () => (dx >= 0 ? { source: "right" as const, target: "left" as const } : { source: "left" as const, target: "right" as const });
  const verticalAxis = () => (dy >= 0 ? { source: "bottom" as const, target: "top" as const } : { source: "top" as const, target: "bottom" as const });
  if (gapX > 0 && gapY <= 0) return horizontalAxis();
  if (gapY > 0 && gapX <= 0) return verticalAxis();
  const horizontal = Math.abs(dx) / ((a.w + b.w) / 2 || 1) >= Math.abs(dy) / ((a.h + b.h) / 2 || 1);
  return horizontal ? horizontalAxis() : verticalAxis();
}

/**
 * Where on a card's side an arrow end sits when `count` ends share that side: spread over its middle, in order
 * (`index`), so arrows into one side don't meet in a point. One end sits in the middle.
 */
export function sideSlot(r: Rect, side: Side, index = 0, count = 1): Point {
  const span = count > 1 ? Math.min(0.6, 0.2 * (count - 1)) : 0;
  const t = count > 1 ? 0.5 - span / 2 + (span * index) / (count - 1) : 0.5;
  if (side === "left" || side === "right") return { x: side === "left" ? r.x : r.x + r.w, y: r.y + r.h * t };
  return { x: r.x + r.w * t, y: side === "top" ? r.y : r.y + r.h };
}

export interface ArrowPath {
  /** The line: leaves `start` straight out of its side, comes into the target straight, stops under the head. */
  d: string;
  /** Halfway along the curve: where the kind label goes. */
  mid: Point;
  /** The arrowhead's point, on the target card's edge. */
  tip: Point;
  /** The direction the head points (radians, screen y downward). */
  angle: number;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const bezier = (a: Point, b: Point, c: Point, d: Point, t: number): Point => {
  const u = 1 - t;
  return {
    x: u * u * u * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t * t * t * d.x,
    y: u * u * u * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t * t * t * d.y,
  };
};

/**
 * An arrow from a point on one card's side to a point on another's: a cubic curve that leaves straight out of the
 * first side and arrives straight into the second, so it rounds off instead of cutting across either card. The line
 * stops `head` × 0.8 short of the tip, which the head covers (`arrowHead`), so the line never pokes through its point.
 */
export function arrowPath(start: Point, startSide: Side, tip: Point, tipSide: Side, head = 0): ArrowPath {
  const into = outward(tipSide);
  const n = { x: -into.x, y: -into.y };
  const end = { x: tip.x - n.x * head * 0.8, y: tip.y - n.y * head * 0.8 };
  const out = outward(startSide);
  const dist = Math.max(24, Math.min(160, Math.hypot(end.x - start.x, end.y - start.y) / 2));
  const c1 = { x: start.x + out.x * dist, y: start.y + out.y * dist };
  const c2 = { x: end.x - n.x * dist, y: end.y - n.y * dist };
  const r = round1;
  return {
    d: `M${r(start.x)},${r(start.y)} C${r(c1.x)},${r(c1.y)} ${r(c2.x)},${r(c2.y)} ${r(end.x)},${r(end.y)}`,
    mid: bezier(start, c1, c2, end, 0.5),
    tip,
    angle: Math.atan2(n.y, n.x),
  };
}

/** An arrow from a card's side to a loose point (one being drawn, before it snaps to a card): its head along the curve. */
export function looseArrowPath(start: Point, startSide: Side, to: Point, head = 0): ArrowPath {
  const out = outward(startSide);
  const dist = Math.max(16, Math.min(120, Math.hypot(to.x - start.x, to.y - start.y) / 2));
  const c = { x: start.x + out.x * dist, y: start.y + out.y * dist };
  let dx = to.x - c.x;
  let dy = to.y - c.y;
  const len = Math.hypot(dx, dy) || 1;
  dx /= len;
  dy /= len;
  const end = { x: to.x - dx * head * 0.8, y: to.y - dy * head * 0.8 };
  const r = round1;
  return { d: `M${r(start.x)},${r(start.y)} Q${r(c.x)},${r(c.y)} ${r(end.x)},${r(end.y)}`, mid: { x: (start.x + 2 * c.x + to.x) / 4, y: (start.y + 2 * c.y + to.y) / 4 }, tip: to, angle: Math.atan2(dy, dx) };
}

/** An arrowhead: a narrow triangle of length `size` with its point at `tip`, pointing along `angle`. */
export function arrowHead(tip: Point, angle: number, size: number): string {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const back = { x: tip.x - cos * size, y: tip.y - sin * size };
  const half = size * 0.5;
  const r = round1;
  return `M${r(tip.x)},${r(tip.y)} L${r(back.x - sin * half)},${r(back.y + cos * half)} L${r(back.x + sin * half)},${r(back.y - cos * half)} Z`;
}

// ── Free arrows (2026-12-14; the user: "Arrows can be arbitrarily drawn not just the snap") ──

/** One end of an arrow: on a card (`card`, drawn from where the card is now) or a free point (`card` null, at x, y). */
export interface EndAt {
  card: number | null;
  x: number;
  y: number;
}

export interface ArrowRoute extends ArrowPath {
  /** Where the line starts (the `from` end's handle). */
  start: Point;
}

/** An arrow into a card's side from a free point: a curve arriving straight into the side, the head on its edge. */
export function intoSidePath(start: Point, tip: Point, tipSide: Side, head = 0): ArrowPath {
  const out = outward(tipSide);
  const n = { x: -out.x, y: -out.y };
  const end = { x: tip.x - n.x * head * 0.8, y: tip.y - n.y * head * 0.8 };
  const dist = Math.max(16, Math.min(120, Math.hypot(end.x - start.x, end.y - start.y) / 2));
  const c = { x: end.x + out.x * dist, y: end.y + out.y * dist };
  const r = round1;
  return { d: `M${r(start.x)},${r(start.y)} Q${r(c.x)},${r(c.y)} ${r(end.x)},${r(end.y)}`, mid: { x: (start.x + 2 * c.x + tip.x) / 4, y: (start.y + 2 * c.y + tip.y) / 4 }, tip, angle: Math.atan2(n.y, n.x) };
}

/** A straight arrow between two free points, the line stopping under the head. */
export function straightArrowPath(start: Point, tip: Point, head = 0): ArrowPath {
  const len = Math.hypot(tip.x - start.x, tip.y - start.y) || 1;
  const ux = (tip.x - start.x) / len;
  const uy = (tip.y - start.y) / len;
  const end = { x: tip.x - ux * Math.min(head * 0.8, len), y: tip.y - uy * Math.min(head * 0.8, len) };
  const r = round1;
  return { d: `M${r(start.x)},${r(start.y)} L${r(end.x)},${r(end.y)}`, mid: { x: (start.x + tip.x) / 2, y: (start.y + tip.y) / 2 }, tip, angle: Math.atan2(uy, ux) };
}

/**
 * An arrow between two ends, each on a card (`rects`, by card id) or a free point: between two cards, the facing
 * sides (`arrowSides`, `arrowPath`); from a card to a point, out of the side facing it; from a point into a card, into
 * the side facing it; point to point, a straight line. Null when an end's card isn't there (removed).
 */
export function arrowRoute(from: EndAt, to: EndAt, rects: ReadonlyMap<number, Rect>, head = 0): ArrowRoute | null {
  const a = from.card !== null ? rects.get(from.card) : null;
  const b = to.card !== null ? rects.get(to.card) : null;
  if ((from.card !== null && !a) || (to.card !== null && !b)) return null;
  const pa = { x: from.x, y: from.y, w: 0, h: 0 };
  const pb = { x: to.x, y: to.y, w: 0, h: 0 };
  if (a && b) {
    const s = arrowSides(a, b);
    const start = sideSlot(a, s.source);
    return { ...arrowPath(start, s.source, sideSlot(b, s.target), s.target, head), start };
  }
  if (a) {
    const side = arrowSides(a, pb).source;
    const start = sideSlot(a, side);
    return { ...looseArrowPath(start, side, { x: to.x, y: to.y }, head), start };
  }
  const start = { x: from.x, y: from.y };
  if (b) {
    const side = arrowSides(pa, b).target;
    return { ...intoSidePath(start, sideSlot(b, side), side, head), start };
  }
  return { ...straightArrowPath(start, { x: to.x, y: to.y }, head), start };
}

/** Which end of a drawn arrow a board point is on (within `radius`, board units; the nearer, the tip on a tie), or null. */
export function arrowEndAt(route: { start: Point; tip: Point }, p: Point, radius: number): "from" | "to" | null {
  const ds = Math.hypot(p.x - route.start.x, p.y - route.start.y);
  const dt = Math.hypot(p.x - route.tip.x, p.y - route.tip.y);
  if (dt <= radius && dt <= ds) return "to";
  if (ds <= radius) return "from";
  return null;
}

/**
 * Where an arrow's end lands when let go at `p`: on the card under it (widened by `margin` for snapping; `exclude`, the
 * card the other end is on, never), else a free point there, on whole board units.
 */
export function dropEnd<T extends Rect & { id: number }>(cards: readonly T[], p: Point, margin = 0, exclude?: number | null): EndAt {
  const card = cardAt(cards, p, margin, exclude ?? undefined);
  return card !== null ? { card, x: 0, y: 0 } : { card: null, x: Math.round(p.x), y: Math.round(p.y) };
}

/** An arrow with its free ends moved by (dx, dy) (its body dragged); an end on a card stays there. */
export function shiftFreeEnds(from: EndAt, to: EndAt, dx: number, dy: number): { from: EndAt; to: EndAt } {
  const shift = (e: EndAt): EndAt => (e.card !== null ? e : { card: null, x: Math.round(e.x + dx), y: Math.round(e.y + dy) });
  return { from: shift(from), to: shift(to) };
}

/** The card under a board point, the topmost (last drawn) first; `margin` (board units) widens each card for snapping. */
export function cardAt<T extends Rect & { id: number }>(cards: readonly T[], p: Point, margin = 0, exclude?: number): number | null {
  for (let i = cards.length - 1; i >= 0; i--) {
    const c = cards[i];
    if (c.id === exclude) continue;
    if (p.x >= c.x - margin && p.x <= c.x + c.w + margin && p.y >= c.y - margin && p.y <= c.y + c.h + margin) return c.id;
  }
  return null;
}

/** The side of a card nearest a point on it (where an arrow drawn from there leaves, until it snaps to a target). */
export function nearestSide(r: Rect, p: Point): Side {
  const d = { left: Math.abs(p.x - r.x), right: Math.abs(r.x + r.w - p.x), top: Math.abs(p.y - r.y), bottom: Math.abs(r.y + r.h - p.y) };
  return (Object.keys(d) as Side[]).reduce((best, s) => (d[s] < d[best] ? s : best), "right" as Side);
}

/**
 * The dot grid's spacing on screen: the board's grid at this zoom, doubled while it would be denser than `min`
 * pixels, so the dots stay a quiet texture when zoomed out instead of disappearing.
 */
export function gridSpacing(grid: number, zoom: number, min = 12): number {
  let g = grid * zoom;
  if (!(g > 0)) return grid;
  while (g < min) g *= 2;
  return g;
}

/** The zoom control's label: "100%". */
export const zoomLabel = (zoom: number): string => `${Math.round(zoom * 100)}%`;
