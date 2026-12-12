/**
 * Where the companion (Companion.tsx) is along its perch, and where its treats may be: plain functions, tested in
 * packages/agent-core/tests/companion-perch.test.ts. A perch is a span of window x coordinates its middle keeps to
 * (the composer's top edge less 44px each side, else the foot of the content area).
 *
 * Everything on the perch is kept in the perch's own terms, so when the perch moves or changes size (the sidebar
 * sliding open or shut, a window resize, a docked panel, a different perch altogether) the animal, where it is walking
 * to and its treats are carried with it in the same frame, never left at a screen position the composer has slid away
 * from.
 */

export interface Span {
  left: number;
  right: number;
}

/** How far inside the reachable span a treat comes up, so it is never right at an end. */
export const TREAT_MARGIN = 20;
/** The least room a treat needs: a perch with less has none. */
export const TREAT_ROOM = 40;

/** `v` (a window x) on perch `from`, carried to the same place along perch `to` (by its share of the length). */
export function carry(v: number, from: Span, to: Span): number {
  const length = from.right - from.left;
  if (length < 1) return to.left + (v - from.left);
  return to.left + ((v - from.left) / length) * (to.right - to.left);
}

/**
 * Where along a perch `width` long (offsets from its left end) a treat may be: where the animal, whose middle keeps to
 * the perch, gets its mouth (`mouth` pixels ahead of its middle) over it from either side, with a margin. Null when
 * the perch is too short to hold one.
 */
export function treatSpan(width: number, mouth: number): { lo: number; hi: number } | null {
  const lo = mouth + TREAT_MARGIN;
  const hi = width - mouth - TREAT_MARGIN;
  return hi - lo >= TREAT_ROOM ? { lo, hi } : null;
}

/**
 * A treat's offset on a perch `from` long, carried to a perch `to` long: its share of the reachable span kept, so a
 * treat inside the span stays inside it (no jump, no clamp) however the perch grows or shrinks. Null when the new perch
 * has no room for treats (the treat goes).
 */
export function carryTreat(offset: number, from: number, to: number, mouth: number): number | null {
  const a = treatSpan(from, mouth);
  const b = treatSpan(to, mouth);
  if (!b) return null;
  if (!a) return Math.min(b.hi, Math.max(b.lo, offset));
  const share = Math.min(1, Math.max(0, (offset - a.lo) / Math.max(1, a.hi - a.lo)));
  return b.lo + share * (b.hi - b.lo);
}

/**
 * Where a new treat comes up on a perch `width` long, or null: a short walk (60–200px) from the animal (`here`, its
 * offset), clear of `taken` (the animal and the other treats) by more than 40px, and always inside `treatSpan`.
 * `random` is Math.random in use, a seeded one in tests.
 */
export function treatSpot(here: number, taken: number[], width: number, mouth: number, random: () => number): number | null {
  const span = treatSpan(width, mouth);
  if (!span) return null;
  const apart = (offset: number) => Math.min(...taken.map((t) => Math.abs(t - offset)));
  const tries = Array.from({ length: 8 }, () => {
    const dir = random() < 0.5 ? -1 : 1;
    const along = here + dir * (60 + random() * 140);
    return Math.min(span.hi, Math.max(span.lo, along));
  }).sort((a, b) => apart(b) - apart(a));
  const best = tries[0];
  return apart(best) > 40 ? best : null;
}

/**
 * Where the animal walks to eat the treat at window x `treatX`: its mouth over it, from the side it is on, kept on the
 * perch so it never walks into an end. For a treat inside `treatSpan` that is always exactly mouth's reach.
 */
export function treatTarget(perch: Span, treatX: number, x: number, mouth: number): number {
  const target = treatX - (x < treatX ? 1 : -1) * mouth;
  return Math.min(perch.right, Math.max(perch.left, target));
}
