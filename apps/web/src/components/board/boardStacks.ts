/**
 * Stacks on the board (2026-12-14; the user: "group or stack items"), the parts that are plain functions (tested from
 * packages/agent-core/tests/boards-web.test.ts). BoardCanvas and StackView draw them:
 *
 * - **Making one:** drag a card (or the selection) over another and hold it there `STACK_HOLD_MS`: the card under it
 *   is highlighted, and letting go piles the dragged cards on it (`stack` op). With several selected, the menu's
 *   "Stack" does the same onto the first of them in reading order.
 * - **The pile** is the stack's cover (its first card) at its own size, up to three plain sheets behind it, leaning
 *   (Wren's, boardTilt.ts: `pileBack`). Hovering it lifts it and splays the sheets (`PILE_LIFT`, `pileSplay`, CSS); a
 *   click on it (no drag, `opensStack`) or Enter opens the group.
 * - **The opened group** (StackView) lays the cards out in a grid in the stack's order, cover first, at their own board
 *   sizes, 100% on screen (`stackGrid`, `placeStackGrid`), each leaning by its place (`spreadTilt`).
 * - **Reordering** (after Wren's Explore, `stacks.js`): a card dragged over the grid goes to the slot nearest the
 *   pointer (`reorderTarget`) and the card in that place is ringed in the accent (`slotCard`, Wren's indicator; nothing
 *   slides); let go, that is its place, and the first place is the cover. Alt+an arrow key moves the focused card one
 *   place (`keyReorder`).
 * - **Taking out:** a card dragged out of the grid, onto the dimmed board or past the bar, is taken out of the stack
 *   where it is let go (`leavesStack`).
 */

import type { BoardCard } from "@rye/shared";
import { CARD_TILT_DEFAULT, spreadTilt } from "./boardTilt";

/** How long a dragged card must hover over another before letting go stacks them. */
export const STACK_HOLD_MS = 1000;

/**
 * Where the dragged cards would be stacked, as the pointer hovers: `aim` is the card under the pointer and since when.
 * Returns the next aim and whether the hold is long enough to stack onto it.
 */
export function stackAim(prev: { target: number; since: number } | null, target: number | null, now: number): { aim: { target: number; since: number } | null; ready: boolean } {
  if (target === null) return { aim: null, ready: false };
  const aim = prev && prev.target === target ? prev : { target, since: now };
  return { aim, ready: now - aim.since >= STACK_HOLD_MS };
}

/** The cards a drag stacks: the ones dragged, with every card piled under any of them (a pile moves whole). */
export function cardsToStack(dragged: readonly number[], cards: readonly BoardCard[]): BoardCard[] {
  const ids = new Set(dragged);
  const stacks = new Set(cards.filter((c) => ids.has(c.id) && c.stack).map((c) => c.stack));
  return cards.filter((c) => ids.has(c.id) || (c.stack && stacks.has(c.stack)));
}

/**
 * The stack a press on a card opens, if any: a plain click (no drag, no Shift or ⌘, not cancelled) with the Select
 * tool on the top card of a pile of two or more. A drag moves the pile instead.
 */
export function opensStack(
  press: { moved: boolean; additive: boolean; cancelled: boolean },
  card: Pick<BoardCard, "stack"> | undefined,
  stacks: ReadonlyMap<string, readonly unknown[]>,
  tool: string,
): string | null {
  if (press.moved || press.additive || press.cancelled || tool !== "select" || !card?.stack) return null;
  return (stacks.get(card.stack)?.length ?? 0) > 1 ? card.stack : null;
}

/** The space between the opened group's cards (screen px). */
export const STACK_GRID_GAP = 32;

/** How many columns the opened group has: 2, or 3 when there are many (5 or more) and all are small. */
export function stackColumns(cards: ReadonlyArray<{ w: number; h: number }>): number {
  if (cards.length <= 1) return 1;
  if (cards.length >= 5 && cards.every((c) => c.w <= 280 && c.h <= 260)) return 3;
  return 2;
}

/**
 * The columns for an opened group `room` px wide: `stackColumns`, fewer when the grid wouldn't fit across (a board
 * beside its chat), down to one; the cards keep their size and the overlay scrolls down instead of sideways.
 */
export function fitColumns(cards: ReadonlyArray<{ id: number; w: number; h: number }>, room: number): number {
  let cols = stackColumns(cards);
  while (cols > 1 && stackGrid(cards, cols).width > room) cols--;
  return cols;
}

export interface GridSpot {
  id: number;
  /** Its top left in the grid (screen px). */
  x: number;
  y: number;
  /** Its own board size, never scaled. */
  w: number;
  h: number;
  rotate: number;
}

export interface StackGrid {
  columns: number;
  spots: GridSpot[];
  width: number;
  height: number;
}

/**
 * The opened group's layout, in stack order (cover first), row by row: each card at its own board size (nothing is
 * scaled up or down), centred in its column (as wide as the column's widest card) and at the top of its row (as tall as
 * the row's tallest), `gap` apart. Each leans by its place in the order (Wren's spread tilt, `spreadTilt`, scaled by
 * the "Card tilt" setting `tilt`).
 */
export function stackGrid(cards: ReadonlyArray<{ id: number; w: number; h: number }>, columns = stackColumns(cards), gap = STACK_GRID_GAP, tilt = CARD_TILT_DEFAULT): StackGrid {
  const cols = Math.max(1, Math.min(columns, cards.length));
  const rows = Math.ceil(cards.length / cols);
  const colW = Array.from({ length: cols }, (_, c) => Math.max(0, ...cards.filter((_, i) => i % cols === c).map((k) => k.w)));
  const rowH = Array.from({ length: rows }, (_, r) => Math.max(0, ...cards.slice(r * cols, r * cols + cols).map((k) => k.h)));
  const colX = colW.map((_, c) => colW.slice(0, c).reduce((s, w) => s + w, 0) + c * gap);
  const rowY = rowH.map((_, r) => rowH.slice(0, r).reduce((s, h) => s + h, 0) + r * gap);
  const spots = cards.map((k, i) => {
    const c = i % cols;
    const r = Math.floor(i / cols);
    return { id: k.id, x: Math.round(colX[c] + (colW[c] - k.w) / 2), y: rowY[r], w: k.w, h: k.h, rotate: spreadTilt(i, tilt) };
  });
  return {
    columns: cols,
    spots,
    width: cards.length ? colX[cols - 1] + colW[cols - 1] : 0,
    height: cards.length ? rowY[rows - 1] + rowH[rows - 1] : 0,
  };
}

/**
 * Where the grid goes in the overlay (`area`, the board's own size on screen) under its bar (`top`: the bar's foot):
 * centred in the room below the bar, never above `top` or nearer the sides than `pad`. When it is wider or taller than
 * that room the overlay scrolls: `content` is the size it scrolls over.
 */
export function placeStackGrid(grid: Pick<StackGrid, "width" | "height">, area: { w: number; h: number }, top: number, pad = 32): { x: number; y: number; content: { w: number; h: number } } {
  const x = Math.max(pad, Math.round((area.w - grid.width) / 2));
  const y = Math.max(top, Math.round(top + (area.h - top - pad - grid.height) / 2));
  return { x, y, content: { w: Math.max(area.w, x + grid.width + pad), h: Math.max(area.h, y + grid.height + pad) } };
}

/**
 * Where a card dragged in the opened group would go: the place (0 is the cover) of the slot whose middle is nearest
 * the pointer (Wren's rule, `stacks.js`), among the slots as they were when the drag began. Those don't move while the
 * others slide aside to show the new place, so the target can't flicker between two. `pointer` is in the grid's own
 * coordinates; `spots` are in the stack's order.
 */
export function reorderTarget(pointer: { x: number; y: number }, spots: ReadonlyArray<Pick<GridSpot, "x" | "y" | "w" | "h">>): number {
  let best = 0;
  let bestD = Infinity;
  spots.forEach((s, i) => {
    const d = Math.hypot(pointer.x - (s.x + s.w / 2), pointer.y - (s.y + s.h / 2));
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

/**
 * Wren's drop indicator while `dragged` is carried over the opened group (`stacks.js`: the fan card in the target slot
 * gets the `slot` ring): the id of the card now in the place it would land in, ringed in the accent. Nothing moves
 * aside. Null when it is over its own place (letting go changes nothing), out of the grid (`"out"`: it leaves the
 * stack) or not carried (`null`).
 */
export function slotCard(ids: readonly number[], dragged: number, target: number | "out" | null): number | null {
  if (target === null || target === "out" || !ids.includes(dragged)) return null;
  const at = ids[Math.min(Math.max(0, target), ids.length - 1)];
  return at === undefined || at === dragged ? null : at;
}

/**
 * Alt+an arrow key on a card of the opened group: its new place, one earlier (← ↑) or later (→ ↓), or null for any
 * other key or a move past either end.
 */
export function keyReorder(e: { key: string; altKey: boolean; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean }, index: number, count: number): number | null {
  if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return null;
  const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
  if (step === undefined) return null;
  const next = index + step;
  return next >= 0 && next < count ? next : null;
}

/** What is said when a card moves within the stack (a live region): its place, and that it is the cover when first. */
export function reorderAnnouncement(ref: string, index: number, count: number): string {
  return index === 0 ? `Moved ${ref} to position 1, now the cover.` : `Moved ${ref} to position ${index + 1} of ${count}.`;
}

/**
 * Whether a card dragged in the opened group and let go at `pointer` leaves the stack: anywhere outside the grid (the
 * dimmed board round it) or past the bar (above `barBottom`). All in the overlay's own screen coordinates.
 */
export function leavesStack(pointer: { x: number; y: number }, grid: { x: number; y: number; w: number; h: number }, barBottom: number): boolean {
  if (pointer.y < barBottom) return true;
  return pointer.x < grid.x || pointer.x > grid.x + grid.w || pointer.y < grid.y || pointer.y > grid.y + grid.h;
}
