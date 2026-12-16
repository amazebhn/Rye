/**
 * The board as something to read (2026-12-14; it replaced the Outline): what a phone shows, the accessible way through
 * a board, and the order Copy as Markdown and paper follow. A search field (⌘F inside it) narrows every section:
 *
 * - **Questions**, each with the notes that answer it nested under it (an arrow from a note into a question);
 * - **Notes** (and text labels), a colour bar each, edited in place: a click on the text edits it, Enter saves,
 *   Shift+Enter is a new line, Escape cancels;
 * - **Data**: results and charts, each with Open;
 * - **Files and links**.
 *
 * A note's sources are chips under it (a click goes to that source's row), a result among them with a small preview
 * of its rows. A stack's cards come together. A row's hover shows "Show on board" (the canvas, panned to the card and
 * selecting it) and ⋯, the card's menu from the canvas (`BoardContextMenu`). Who made a card is named only when it
 * wasn't the user.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { FileCheck, LocateFixed, Maximize2, MoreHorizontal, Search, X } from "lucide-react";
import { boardStacks, cardLabel, cardRef, chartSpecFor, isAttachmentKind, readSections, type BoardCard, type BoardDetail, type BoardResultData } from "@rye/shared";
import BoardCardView, { ImageViewer, NoteMarks, NoteText, ResultViewer, cardOrigin, labelText, noteColor, openAttachment, openLinkTarget } from "./BoardCardView";
import { BoardContextMenu, type MenuActions, type MenuState } from "./BoardCanvas";
import { cardFacts, chipLabel, filterSections, previewOwners, sectionCount } from "./boardReading";
import { cardsToStack } from "./boardStacks";
import type { ClientOp } from "../../utils/boardsApi";

export interface BoardReadProps {
  board: BoardDetail;
  agentName: (id: string) => string | undefined;
  /** A card that isn't a note or label edited in the dialog. */
  onEdit: (card: BoardCard) => void;
  /** Focus on a row: the card is the selection (so the composer's chip). */
  onSelect: (card: BoardCard) => void;
  /** "Show on board": the canvas, panned to the card, which is selected. None on a phone (no canvas). */
  onShow?: (card: BoardCard) => void;
  onOps: (ops: ClientOp[]) => void;
  onAsk: (cards: BoardCard[]) => void;
  onPin: (cards: BoardCard[], pinned: boolean) => void;
  onRemove: (cards: BoardCard[]) => void;
}

export default function BoardRead({ board, agentName, onEdit, onSelect, onShow, onOps, onAsk, onPin, onRemove }: BoardReadProps) {
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [viewing, setViewing] = useState<BoardCard | null>(null);
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const [flash, setFlash] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const all = useMemo(() => readSections(board.cards, board.links), [board.cards, board.links]);
  const shown = useMemo(() => filterSections(all, query), [all, query]);
  const facts = useMemo(() => cardFacts(board.cards, board.links), [board.cards, board.links]);
  const stacks = useMemo(() => boardStacks(board.cards), [board.cards]);
  // A result two notes cite shows its rows once, under the first of them; the other shows its chip, "shown above".
  const owners = useMemo(() => previewOwners(shown, facts), [shown, facts]);

  // ⌘F / Ctrl+F while the Read view is on screen goes to its search, not the chat's or the browser's.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "f") return;
      const el = rootRef.current;
      if (!el || !el.isConnected || el.closest("[hidden]")) return;
      // The chat's own composer and messages keep their find.
      const active = document.activeElement;
      if (active && active.closest(".board-chat")) return;
      e.preventDefault();
      e.stopPropagation();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const goTo = (card: BoardCard) => {
    setQuery("");
    setFlash(card.id);
    window.setTimeout(() => {
      const row = rootRef.current?.querySelector<HTMLElement>(`[data-read-card="${card.id}"]`);
      row?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      row?.focus({ preventScroll: true });
    }, 30);
    window.setTimeout(() => setFlash((f) => (f === card.id ? null : f)), 1600);
  };

  /** A "shown above" chip: to the preview of that result under the card that shows it, lit for a moment. */
  const [flashPreview, setFlashPreview] = useState<string | null>(null);
  const goToPreview = (owner: number, source: number) => {
    const key = `${owner}-${source}`;
    const el = rootRef.current?.querySelector<HTMLElement>(`[data-read-preview="${key}"]`);
    if (!el) return;
    el.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    el.focus({ preventScroll: true });
    setFlashPreview(key);
    window.setTimeout(() => setFlashPreview((f) => (f === key ? null : f)), 1600);
  };

  const saveText = (card: BoardCard, text: string) => {
    setEditing(null);
    if (text === card.body) return;
    if (!text.trim() && !card.title.trim()) return;
    onOps([{ op: "update", card: card.number, body: text }]);
  };

  const edit = (card: BoardCard) => {
    if (isAttachmentKind(card.kind)) return openAttachment(card, setViewing);
    if (card.kind === "note" || card.kind === "text") setEditing({ id: card.id, text: card.body });
    else onEdit(card);
  };

  const actions: MenuActions = {
    edit,
    expand: edit,
    ask: onAsk,
    pin: onPin,
    remove: onRemove,
    view: (card) => setViewing(card),
    ops: onOps,
    openStack: (card) => onShow?.(card),
    // Only the board's opened stack offers "Take out of the stack".
    takeOut: () => {},
    stack: (picked) => {
      const ordered = [...picked].sort((a, b) => a.y - b.y || a.x - b.x);
      const onto = ordered[0];
      const piled = cardsToStack(ordered.slice(1).map((c) => c.id), board.cards).filter((c) => c.id !== onto.id && (!onto.stack || c.stack !== onto.stack));
      if (piled.length) onOps([{ op: "stack", cards: piled.map((c) => c.number), onto: onto.number }]);
    },
    unstack: (picked) => {
      const list = cardsToStack(picked.map((c) => c.id), board.cards).filter((c) => c.stack);
      if (list.length) onOps([{ op: "unstack", cards: list.map((c) => c.number) }]);
    },
    // The Read view opens only cards' menus: none of the board's own (add here, paste, fit, labels, pickers).
    addNote: () => {},
    addText: () => {},
    addQuestion: () => {},
    label: () => {},
    paste: () => {},
    fit: () => {},
    upload: () => {},
    pick: () => {},
  };

  const openMenu = (card: BoardCard, el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    onSelect(card);
    setMenu({ type: "cards", at: { x: r.left, y: r.bottom + 4 }, ids: [card.id], returnTo: el });
  };

  const row = (card: BoardCard, nested = false) => {
    const f = facts.get(card.id);
    const by = card.createdBy === "user" && card.source.via !== "pin" ? null : cardOrigin(card, agentName);
    const pile = card.stack ? stacks.get(card.stack) : undefined;
    const typing = editing?.id === card.id;
    const textual = card.kind === "note" || card.kind === "text";
    const sources = f?.sources ?? [];
    // Its own previews: the results whose rows are shown here (previewOwners); one shown under an earlier card is a chip.
    const resultSources = sources.filter((s) => owners.get(s.id) === card.id);
    return (
      <li
        key={card.id}
        className={`board-read-row${nested ? " is-nested" : ""}${card.kind === "note" ? ` is-note is-${noteColor(card)}` : ""}${card.mark === "ruled-out" ? " is-ruled-out" : ""}${flash === card.id ? " is-flash" : ""}${pile && pile.length > 1 ? " in-stack" : ""}`}
        data-read-card={card.id}
        tabIndex={-1}
        onFocus={(e) => e.target === e.currentTarget && onSelect(card)}
        onContextMenu={(e) => {
          e.preventDefault();
          onSelect(card);
          setMenu({ type: "cards", at: { x: e.clientX, y: e.clientY }, ids: [card.id], returnTo: e.currentTarget });
        }}
      >
        <div className="board-read-main">
          <div className="board-read-line">
            <span className="board-read-number">{cardRef(card.number)}</span>
            {pile && pile.length > 1 && <span className="board-read-tag">Stack of {pile.length}</span>}
            {by && <span className="board-read-by">{by}</span>}
          </div>
          {textual ? (
            typing ? (
              <textarea
                className="board-read-editor"
                value={editing.text}
                autoFocus
                rows={Math.min(12, Math.max(2, editing.text.split("\n").length + 1))}
                aria-label={`Text of ${cardRef(card.number)} (Enter saves, Escape cancels)`}
                onChange={(e) => setEditing({ id: card.id, text: e.target.value })}
                onBlur={() => saveText(card, editing.text)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    saveText(card, editing.text);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setEditing(null);
                  }
                }}
              />
            ) : (
              <button type="button" className={`board-read-text${card.kind === "text" ? " is-label" : ""}`} onClick={() => edit(card)} title="Click to edit">
                {card.kind === "text" ? (
                  labelText(card)
                ) : (
                  <>
                    {card.title && <strong className="board-read-title">{card.title}</strong>}
                    {card.body.trim() ? <NoteText text={card.body} /> : !card.title && <span className="board-read-empty">Empty note</span>}
                  </>
                )}
              </button>
            )
          ) : (
            <div className="board-read-face">
              <BoardCardView card={card} origin={cardOrigin(card, agentName)} chart={chartSpecFor(card, board.cards, board.links)} facts={f} reading onOpenFile={(c) => openAttachment(c, setViewing)} />
            </div>
          )}
          {card.kind === "note" && <NoteMarks card={card} facts={f} />}
          {sources.length > 0 && (
            <div className="board-read-sources" aria-label="Sources">
              {sources.map((s) => {
                const owner = owners.get(s.id);
                const above = owner !== undefined && owner !== card.id;
                return above ? (
                  <button key={s.id} type="button" className="board-read-chip is-above" onClick={() => goToPreview(owner, s.id)} title={`${cardRef(s.number)}'s rows are shown above, under ${cardRef(board.cards.find((c) => c.id === owner)?.number ?? 0)}: go to them`}>
                    <FileCheck size={12} aria-hidden="true" />
                    {chipLabel(s)}
                    <span className="board-read-chip-note">· shown above</span>
                  </button>
                ) : (
                  <button key={s.id} type="button" className="board-read-chip" onClick={() => goTo(s)} title={`Go to ${cardRef(s.number)}`}>
                    <FileCheck size={12} aria-hidden="true" />
                    {chipLabel(s)}
                  </button>
                );
              })}
            </div>
          )}
          {resultSources.map((s) => (
            <MiniTable key={s.id} result={s.data.result!} anchor={`${card.id}-${s.id}`} lit={flashPreview === `${card.id}-${s.id}`} />
          ))}
        </div>
        <div className="board-read-actions">
          {card.data.result && (
            <button type="button" className="bcard-btn" onClick={() => setViewing(card)} title="Open the whole table" aria-label={`Open ${cardRef(card.number)}`}>
              <Maximize2 size={13} aria-hidden="true" />
            </button>
          )}
          {card.data.link && !card.data.result && (
            <button type="button" className="bcard-btn" onClick={() => openLinkTarget(card.data.link!)} title="Open" aria-label={`Open ${cardRef(card.number)}`}>
              <Maximize2 size={13} aria-hidden="true" />
            </button>
          )}
          {onShow && (
            <button type="button" className="bcard-btn board-read-show" onClick={() => onShow(card)} title="Show on board" aria-label={`Show ${cardRef(card.number)} on the board`}>
              <LocateFixed size={13} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="bcard-btn" onClick={(e) => openMenu(card, e.currentTarget)} title="More" aria-label={`${cardRef(card.number)} ${cardLabel(card, 40)}: more`} aria-haspopup="menu">
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        </div>
      </li>
    );
  };

  const total = sectionCount(all);
  const found = sectionCount(shown);

  return (
    <div ref={rootRef} className="board-read" aria-label={`${board.title}: read`}>
      <div className="board-read-inner">
        <div className="board-read-search">
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            placeholder="Search this board"
            aria-label="Search this board"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
          />
          {query && (
            <button type="button" className="board-read-clear" onClick={() => setQuery("")} aria-label="Clear the search">
              <X size={13} aria-hidden="true" />
            </button>
          )}
          <span className="board-read-count" aria-live="polite">{query ? `${found} of ${total}` : `${total} card${total === 1 ? "" : "s"}`}</span>
        </div>
        {total === 0 ? (
          <div className="board-read-blank">
            <p className="board-blank-title">An empty board</p>
            <p>Ask in its chat, pin a result from any chat, or add a note on the board.</p>
          </div>
        ) : found === 0 ? (
          <p className="board-read-none">Nothing on this board matches “{query}”.</p>
        ) : (
          <>
            {shown.questions.length > 0 && (
              <section className="board-read-section" aria-label="Questions">
                <h2 className="board-read-heading">Questions</h2>
                <ol className="board-read-list">
                  {shown.questions.map((q) => (
                    <React.Fragment key={q.card.id}>
                      {row(q.card)}
                      {q.answers.length > 0 && (
                        <li className="board-read-answers">
                          <ol className="board-read-list">{q.answers.map((a) => row(a, true))}</ol>
                        </li>
                      )}
                    </React.Fragment>
                  ))}
                </ol>
              </section>
            )}
            {shown.notes.length > 0 && (
              <section className="board-read-section" aria-label="Notes">
                <h2 className="board-read-heading">Notes</h2>
                <ol className="board-read-list">{shown.notes.map((c) => row(c))}</ol>
              </section>
            )}
            {shown.data.length > 0 && (
              <section className="board-read-section" aria-label="Data">
                <h2 className="board-read-heading">Data</h2>
                <ol className="board-read-list">{shown.data.map((c) => row(c))}</ol>
              </section>
            )}
            {shown.files.length > 0 && (
              <section className="board-read-section" aria-label="Files and links">
                <h2 className="board-read-heading">Files and links</h2>
                <ol className="board-read-list">{shown.files.map((c) => row(c))}</ol>
              </section>
            )}
          </>
        )}
      </div>
      {menu && (
        <BoardContextMenu menu={menu} board={board} clip={{ state: "none" }} scope={rootRef.current} onClose={() => setMenu(null)} actions={actions} />
      )}
      {viewing?.data.result && <ResultViewer result={viewing.data.result} title={viewing.title} onClose={() => setViewing(null)} />}
      {viewing?.kind === "image" && <ImageViewer card={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

/** A result source's first rows under the note citing it: 3 rows of its first 4 columns. */
function MiniTable({ result, anchor, lit }: { result: BoardResultData; anchor: string; lit: boolean }) {
  const cols = result.columns.slice(0, 4);
  const rows = result.rows.slice(0, 3);
  const text = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  return (
    <div className={`board-read-mini${lit ? " is-flash" : ""}`} data-read-preview={anchor} tabIndex={-1} aria-label={`${result.label}: first rows`}>
      <table>
        <thead>
          <tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>{cols.map((c) => <td key={c}>{text(r[c])}</td>)}</tr>
          ))}
        </tbody>
      </table>
      {(result.totalRows > rows.length || result.columns.length > cols.length) && (
        <p className="board-read-mini-more">{result.totalRows.toLocaleString()} rows · {result.columns.length} columns</p>
      )}
    </div>
  );
}
