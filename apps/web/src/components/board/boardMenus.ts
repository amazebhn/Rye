/**
 * What the board's context menus offer and do (right-click, a trackpad's two-finger click, Shift+F10), as plain
 * functions: tested from packages/agent-core/tests/boards-web.test.ts. The menus themselves are drawn by BoardCanvas
 * (`PointMenu`); every action goes through the existing routes (`/ops`, `/move`) and so through their undo groups.
 */

import { BOARD_CARD_BODY_CHARS, LAYOUT_GRID, cardRef, isQuestionMark, type BoardCard, type BoardLink, type BoardLinkKind, type BoardNoteMark } from "@rye/shared";
import { tableText, type TableCopyFormat } from "../../utils/tableCopy";
import type { ClientOp } from "../../utils/boardsApi";

export type CardMenuItem = "expand" | "edit" | "color" | "marks" | "sources" | "ask" | "pin" | "unpin" | "link" | "copy" | "view" | "open" | "open-stack" | "unstack" | "make-cover" | "take-out" | "remove";
export type SelectionMenuItem = "ask" | "color" | "link-pair" | "stack" | "unstack" | "pin" | "unpin" | "remove";

/**
 * What can be added from a menu: a sticky note, a question (a note marked as one) or a text label, each typed in place
 * (notes with sources, 2026-12-14: there are no separate question and finding cards any more).
 */
export type AddKind = "note" | "question" | "text";

/**
 * Every menu that adds things lists them the same way (2026-12-14; the user: "the context menu should just have add
 * as a subheader not add to ..."): a heading, "Add", over plain items named by `ADD_LABELS`, placed at the click.
 */
export function addMenuKinds(): AddKind[] {
  return ["note", "question", "text"];
}

export const ADD_HEADING = "Add";
export const ADD_LABELS: Readonly<Record<AddKind, string>> = { note: "Note", question: "Question", text: "Text" };

/**
 * The board's rows in its chat header's ⋯ menu (2026-12-15: the header is the chat's own, so the board's title menu
 * moved there), under a "Board" heading after the chat's own rows. On a phone History is a row here too; elsewhere it
 * is the header's History button.
 */
export type BoardHeaderRow = "rename" | "copy" | "history" | "delete";
export const BOARD_HEADER_HEADING = "Board";
export const BOARD_HEADER_LABELS: Readonly<Record<BoardHeaderRow, string>> = { rename: "Rename board", copy: "Copy as Markdown", history: "History", delete: "Delete board…" };
export function boardHeaderRows(phone: boolean): BoardHeaderRow[] {
  return phone ? ["rename", "copy", "history", "delete"] : ["rename", "copy", "delete"];
}

/**
 * A note's marks as menu toggles (notes with sources): each with whether it is on and the mark a click sets. A
 * question offers Answered and to stop being one; any other note: Question, Needs a source (a claim: "No source yet"
 * shows while it cites nothing) and Ruled out. The marks are one at a time, so turning one on turns the others off.
 */
export function markToggles(card: Pick<BoardCard, "kind" | "mark">): Array<{ mark: Exclude<BoardNoteMark, "">; label: string; on: boolean; next: BoardNoteMark }> {
  if (card.kind !== "note") return [];
  const m = card.mark;
  if (isQuestionMark(m)) {
    return [
      { mark: "question", label: "Question", on: true, next: "" },
      { mark: "answered", label: "Answered", on: m === "answered", next: m === "answered" ? "question" : "answered" },
    ];
  }
  return [
    { mark: "question", label: "Question", on: false, next: "question" },
    { mark: "claim", label: "Needs a source", on: m === "claim", next: m === "claim" ? "" : "claim" },
    { mark: "ruled-out", label: "Ruled out", on: m === "ruled-out", next: m === "ruled-out" ? "" : "ruled-out" },
  ];
}

/**
 * A note's Sources ▸ submenu: every other card that can be cited (not text labels or questions), each with whether
 * the note cites it now and the ops a click makes (cite it, or stop citing it), one undoable group.
 */
export function sourceChoices(note: BoardCard, cards: readonly BoardCard[], links: readonly BoardLink[]): Array<{ card: BoardCard; on: boolean; ops: ClientOp[] }> {
  if (note.kind !== "note" || isQuestionMark(note.mark)) return [];
  const cited = new Set(links.filter((l) => l.kind === "source" && l.from === note.id).map((l) => l.to));
  const numberOf = (id: number) => cards.find((c) => c.id === id)?.number;
  return cards
    .filter((c) => c.id !== note.id && c.kind !== "text" && !(c.kind === "note" && isQuestionMark(c.mark)))
    .sort((a, b) => a.number - b.number)
    .map((card) => {
      const on = cited.has(card.id);
      const link = links.find((l) => l.kind === "source" && l.from === note.id && l.to === card.id);
      const ops: ClientOp[] = on && link ? relinkOps(link, null, links, numberOf) : [{ op: "link", from: note.number, to: card.number, kind: "source" }];
      return { card, on, ops };
    });
}

/**
 * The cards a right-click on `clicked` is about, as Finder decides: the whole selection when the card is in it, else
 * just that card (which becomes the selection).
 */
export function contextSelection(clicked: number, selected: readonly number[]): number[] {
  return selected.includes(clicked) ? [...selected] : [clicked];
}

/**
 * One card's menu, in order: what can be done with this card. `others`: whether the board has another card to link
 * to. `stacked`: a pile's top card (true), or a card shown in its opened group ("open": it can be taken out, and has
 * no place of its own to pin, and is made the cover unless it is it already: `cover`).
 */
export function cardMenuItems(card: BoardCard, others: boolean, stacked: boolean | "open" = false, cover = false): CardMenuItem[] {
  // A pile's top card: the stack first (open it, take it apart), then the card's own items.
  const pile: CardMenuItem[] = stacked === "open" ? (cover ? ["take-out"] : ["make-cover", "take-out"]) : stacked ? ["open-stack", "unstack"] : [];
  const pin: CardMenuItem[] = stacked === "open" ? [] : [card.pinned ? "unpin" : "pin"];
  // An image or file has nothing to edit: it opens (an image in the viewer, a file in a new tab) first instead.
  const file = card.data.attachment ? (card.kind === "image" ? "view" : "open") : null;
  // A note's menu is Wren's (2026-12-15; the user: "the menu for arrows and notes made more sense"): Edit, Open full
  // page, the colour swatches inline, then (a rule) what Rye adds (its marks, its sources, Ask about this, Link to…,
  // Copy text, Pin), then (a rule) Delete.
  if (card.kind === "note") {
    const out: CardMenuItem[] = [...pile, "edit", "expand", "color", "marks", ...(others && !isQuestionMark(card.mark) ? (["sources"] as const) : []), "ask"];
    if (others) out.push("link");
    out.push("copy", ...pin, "remove");
    return out;
  }
  const out: CardMenuItem[] = file ? [...pile, file, "ask", ...pin] : [...pile, "edit", "ask", ...pin];
  if (others) out.push("link");
  out.push("copy");
  if (card.data.result) out.push("view");
  if (card.data.link && openable(card)) out.push("open");
  out.push("remove");
  return out;
}

/**
 * An arrow's menu, Wren's order (Edit label, Reverse direction, a rule, Remove arrow) with Rye's source switch after
 * Reverse when the arrow can make a note cite a card (`canSource`). A source link isn't reversed (it is drawn from the
 * source into its note; its switch turns it back into a plain arrow). `kind` null: a free arrow.
 */
export type ArrowMenuItem = "label" | "reverse" | "source" | "remove";
export function arrowMenuItems(kind: BoardLinkKind | null, canSource: boolean): ArrowMenuItem[] {
  return ["label", ...(kind === "source" ? [] : (["reverse"] as const)), ...(canSource ? (["source"] as const) : []), "remove"];
}

/**
 * Several cards' menu. A colour when every one is a note; linking for exactly two; stacking them; taking apart any
 * stack among them (`stacked`: a card that is in a stack of two or more); pinning for any not pinned yet, unpinning
 * for any pinned.
 */
export function selectionMenuItems(cards: readonly BoardCard[], stacked: (card: BoardCard) => boolean = (c) => !!c.stack): SelectionMenuItem[] {
  const out: SelectionMenuItem[] = ["ask"];
  if (cards.length > 0 && cards.every((c) => c.kind === "note")) out.push("color");
  if (cards.length === 2) out.push("link-pair");
  if (cards.length >= 2) out.push("stack");
  if (cards.some(stacked)) out.push("unstack");
  if (cards.some((c) => !c.pinned)) out.push("pin");
  if (cards.some((c) => c.pinned)) out.push("unpin");
  out.push("remove");
  return out;
}

/** Whether a link card's target can be opened from here (what `openLinkTarget` would do something with). */
export function openable(card: BoardCard): boolean {
  const t = card.data.link;
  if (!t) return false;
  if (t.type === "chat" || t.type === "note") return !!t.ref;
  if (t.type === "task") return /^\d+$/.test(t.ref);
  if (t.type === "url") return /^https?:\/\//i.test(t.ref);
  return t.type === "artifact" && !!t.sessionId;
}

/** A plain arrow between two cards made from a menu (two selected): from the first to the second, as drawn. */
export function plainLink(a: BoardCard, b: BoardCard): { from: number; to: number; kind: "arrow" } {
  return { from: a.number, to: b.number, kind: "arrow" };
}

/** A link change from its menu: to `kind`, turned round when `reverse`, keeping its label. */
export interface Relink {
  kind: BoardLinkKind;
  reverse?: boolean;
}

/**
 * The ops that change one link (`change`) or take it away (`null`), as one undoable group. The server's `unlink`
 * takes away every link between the two cards, so any other link between them is made again (with its label).
 */
export function relinkOps(link: BoardLink, change: Relink | BoardLinkKind | null, links: readonly BoardLink[], numberOf: (id: number) => number | undefined): ClientOp[] {
  const from = numberOf(link.from);
  const to = numberOf(link.to);
  if (from === undefined || to === undefined) return [];
  const c: Relink | null = typeof change === "string" ? { kind: change } : change;
  const between = links.filter((l) => l.id !== link.id && ((l.from === link.from && l.to === link.to) || (l.from === link.to && l.to === link.from)));
  const [nf, nt] = c?.reverse ? [link.to, link.from] : [link.from, link.to];
  const ops: ClientOp[] = [{ op: "unlink", from, to }];
  for (const l of between) {
    const f = numberOf(l.from);
    const t = numberOf(l.to);
    if (f !== undefined && t !== undefined && !(c && l.from === nf && l.to === nt && l.kind === c.kind)) ops.push({ op: "link", from: f, to: t, kind: l.kind, ...(l.label ? { label: l.label } : {}) });
  }
  if (c) ops.push({ op: "link", from: c.reverse ? to : from, to: c.reverse ? from : to, kind: c.kind, ...(link.label ? { label: link.label } : {}) });
  return ops;
}

/**
 * An arrow's "source" switch (its menu): which note it would make cite which card, or back. A source link (note →
 * card it cites) becomes a plain arrow from the source into the note, as it is drawn; a plain arrow touching a note
 * becomes that note's source (the note being the end it points into, else the end it leaves). Null when neither end
 * can cite (no note, or a question).
 */
export function sourceSwitch(link: BoardLink, cards: readonly BoardCard[]): { label: string; on: boolean; change: Relink } | null {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const from = byId.get(link.from);
  const to = byId.get(link.to);
  if (!from || !to) return null;
  const cites = (c: BoardCard) => c.kind === "note" && !isQuestionMark(c.mark);
  // What can be cited: anything but a text label or a question (the same rule as `sourceChoices`).
  const citable = (c: BoardCard) => c.kind !== "text" && !(c.kind === "note" && isQuestionMark(c.mark));
  if (link.kind === "source") return { label: `${cardRef(to.number)} is a source of ${cardRef(from.number)}`, on: true, change: { kind: "arrow", reverse: true } };
  if (link.kind !== "arrow") return null;
  if (cites(to) && citable(from)) return { label: `Use ${cardRef(from.number)} as a source of ${cardRef(to.number)}`, on: false, change: { kind: "source", reverse: true } };
  if (cites(from) && citable(to)) return { label: `Use ${cardRef(to.number)} as a source of ${cardRef(from.number)}`, on: false, change: { kind: "source" } };
  return null;
}

/**
 * A card's text for the clipboard: its title (a note may have none), then its text, a result's rows (in the chosen
 * table format) or a link's target.
 */
export function cardText(card: BoardCard, format: TableCopyFormat = "tsv"): string {
  const parts = [card.title.trim()];
  if (card.body.trim()) parts.push(card.body.trim());
  const r = card.data.result;
  if (r) parts.push(tableText(format, r.columns, r.rows.map((row) => r.columns.map((c) => row[c]))).trim());
  const t = card.data.link;
  if (t) parts.push(t.label && t.label !== t.ref ? `${t.label}: ${t.ref}` : t.ref);
  if (card.data.attachment?.preview) parts.push(card.data.attachment.preview);
  return parts.filter(Boolean).join("\n\n");
}

/** Pasted text as a sticky note: just its text (a note needs no title), cut to a card's length. */
export function pastedNote(text: string): { title: string; body: string } | null {
  const clean = text.replace(/\r\n?/g, "\n").trim();
  if (!clean) return null;
  return { title: "", body: clean.slice(0, BOARD_CARD_BODY_CHARS) };
}

/** Where a card added "here" goes: the clicked point on the board, on the board's grid. */
export function snapToGrid(p: { x: number; y: number }): { x: number; y: number } {
  return { x: Math.round(p.x / LAYOUT_GRID) * LAYOUT_GRID, y: Math.round(p.y / LAYOUT_GRID) * LAYOUT_GRID };
}

/** "c3, c5 and c7" (a menu row's name for several cards). */
export function cardsLabel(cards: readonly BoardCard[]): string {
  const refs = cards.map((c) => cardRef(c.number));
  if (refs.length <= 2) return refs.join(" and ");
  return refs.length <= 4 ? `${refs.slice(0, -1).join(", ")} and ${refs[refs.length - 1]}` : `${refs.length} cards`;
}

/** The context-menu keys on a focused card: Shift+F10, or the keyboard's own ContextMenu key. */
export const isMenuKey = (e: { key: string; shiftKey: boolean; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean }) =>
  e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey);
