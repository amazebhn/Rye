/**
 * The board's tool dock (BoardCanvas): which tool is on and the keys that pick one, as plain functions (tested from
 * packages/agent-core/tests/boards-web.test.ts).
 *
 * - **Select** (V): the default. Click selects, drag moves, a drag on the empty board draws a marquee.
 * - **Sticky note** (N): the next click on the empty board puts a note there, the caret in it.
 * - **Text** (T): the same for a text label.
 * - **Arrow** (A): drag from a card or the empty board to another card or anywhere (or click one end, then the other):
 *   between two cards a plain arrow (a link), else an arrow with a free end.
 *
 * A tool stays on after it is used (the user: place several notes or arrows in a row), until Escape, V or another
 * tool is picked; the dock shows the one that is on.
 */

import type { BoardCard } from "@rye/shared";
import type { ArrowEndOp, ClientOp } from "../../utils/boardsApi";
import type { EndAt } from "./viewport";

export type BoardTool = "select" | "note" | "text" | "arrow";

export const BOARD_TOOLS: ReadonlyArray<{ id: BoardTool; key: string; label: string; hint: string }> = [
  { id: "select", key: "V", label: "Select", hint: "Select and move cards" },
  { id: "note", key: "N", label: "Sticky note", hint: "Click the board to add a note" },
  { id: "text", key: "T", label: "Text", hint: "Click the board to add a text label" },
  { id: "arrow", key: "A", label: "Arrow", hint: "Drag from a card or the board to another card or anywhere" },
];

/** A tool's tooltip: "Sticky note (N)". */
export const toolTitle = (tool: BoardTool): string => {
  const t = BOARD_TOOLS.find((x) => x.id === tool)!;
  return `${t.label} (${t.key})`;
};

/**
 * The tool a key picks on the board, or null: V, N, T or A on its own (any case; no ⌘, Ctrl or ⌥, which are the
 * browser's and the app's, and not while typing), and Escape, which is always Select.
 */
export function toolForKey(e: { key: string; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }): BoardTool | null {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === "Escape") return "select";
  if (e.key.length !== 1) return null;
  return BOARD_TOOLS.find((t) => t.key === e.key.toUpperCase())?.id ?? null;
}

/** The tool that is on after one use (a note placed, an arrow drawn): the same one. Only Escape, V or a pick changes it. */
export const toolAfterUse = (tool: BoardTool): BoardTool => tool;

/** What a click on the empty board does with a tool on: places a note or a text label there, or nothing special. */
export const placesOnClick = (tool: BoardTool): "note" | "text" | null => (tool === "note" ? "note" : tool === "text" ? "text" : null);

// ── Drawn arrows: what letting go of one makes (2026-12-14) ──
// An arrow ends on a card when let go on one, else at a free point. With both ends on cards it is a link (what the
// agent reads): always a plain arrow, in the direction it was drawn (notes with sources: no kind is guessed from the
// cards; a label says what it means, and a note's menu makes a card one of its sources). With a free end it is the
// user's drawing (`arrow`), which the agent never sees.

const endOp = (e: EndAt, byId: ReadonlyMap<number, BoardCard>): ArrowEndOp | null => {
  if (e.card === null) return { x: Math.round(e.x), y: Math.round(e.y) };
  const card = byId.get(e.card);
  return card ? { card: card.number } : null;
};

/**
 * The ops a newly drawn arrow makes: a link between two cards, an arrow with a free end, or nothing (from a card to
 * itself, or two points closer than `minLength` board units: a click, not a drawing).
 */
export function drawnArrowOps(from: EndAt, to: EndAt, cards: readonly BoardCard[], minLength = 0): ClientOp[] {
  const byId = new Map(cards.map((c) => [c.id, c]));
  if (from.card !== null && from.card === to.card) return [];
  if (from.card === null && to.card === null && Math.hypot(to.x - from.x, to.y - from.y) < minLength) return [];
  if (from.card !== null && to.card !== null) {
    const a = byId.get(from.card);
    const b = byId.get(to.card);
    return a && b ? [{ op: "link", from: a.number, to: b.number, kind: "arrow" }] : [];
  }
  const f = endOp(from, byId);
  const t = endOp(to, byId);
  return f && t ? [{ op: "arrow", from: f, to: t }] : [];
}

/**
 * A free arrow turned round (its menu's Reverse direction, after Wren's): made again from its far end, with its kind
 * and label, in one undoable group.
 */
export function reverseArrowOps(arrow: { id: number; from: EndAt; to: EndAt; kind?: string; label?: string }, cards: readonly BoardCard[]): ClientOp[] {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const f = endOp(arrow.to, byId);
  const t = endOp(arrow.from, byId);
  if (!f || !t) return [];
  return [{ op: "arrow-remove", arrow: arrow.id }, { op: "arrow", from: f, to: t, ...(arrow.kind ? { kind: arrow.kind } : {}), ...(arrow.label ? { label: arrow.label } : {}) }];
}

/**
 * The op for one end of an arrow (or a link) dragged to `next`: nothing when it lands where it was or on the card the
 * other end is on. The arrow keeps its kind and label (the server makes a source moved off a note a plain arrow).
 */
export function endMoveOps(arrow: { id: number; from: EndAt; to: EndAt }, end: "from" | "to", next: EndAt, cards: readonly BoardCard[]): ClientOp[] {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const was = arrow[end];
  const other = end === "from" ? arrow.to : arrow.from;
  if (next.card !== null && next.card === other.card) return [];
  if (next.card !== null ? next.card === was.card : was.card === null && Math.round(was.x) === next.x && Math.round(was.y) === next.y) return [];
  const to = endOp(next, byId);
  return to ? [{ op: "arrow-end", arrow: arrow.id, end, to }] : [];
}
