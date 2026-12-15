/**
 * A note opened larger (2026-12-14; the user: a long note should open in a bigger view), as Wren's full-page sheet: a
 * white page over a blurred veil, a bar with where it is ("Board › Note c12", the note's tone as a dot) and Edit or
 * Done, then its whole text rendered as Markdown at reading size, edited right there (a click on the text, Edit, or
 * Enter; the board's note keys, `noteKeyEdit`), saved by the board's own note session (BoardCanvas: the same saves and
 * undo group as typing on the board). Opened by a double-click on a note whose text is cut off, its menu's "Open", or
 * the expand control on its corner.
 *
 * A dialog over the page (portalled, the modals' layer): Escape finishes the editing first, then closes; a click on
 * the veil closes; focus goes back to the card (BoardCanvas `closeExpanded`).
 */

import { useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Check, Pencil, X } from "lucide-react";
import { cardRef, type BoardCard } from "@rye/shared";
import { NOTE_COLOR_NAMES, NoteText, noteColor } from "./BoardCardView";
import { noteKeyEdit } from "./noteEditing";

export default function ExpandedNote({ card, editing, onEdit, onText, onDone, onClose }: {
  card: BoardCard;
  /** The text being typed, while it is (null: reading). */
  editing: { text: string; closing: boolean } | null;
  onEdit: () => void;
  onText: (text: string) => void;
  onDone: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<{ start: number; end: number } | null>(null);
  const typing = editing !== null && !editing.closing;
  useLayoutEffect(() => {
    const el = inputRef.current;
    const at = caret.current;
    if (!el || !at) return;
    caret.current = null;
    el.setSelectionRange(at.start, at.end);
  });

  // Focus: the dialog when it opens (so Escape and Enter reach it), the text box when editing starts.
  useEffect(() => {
    dialogRef.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (!typing) return;
    const el = inputRef.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  }, [typing]);
  useEffect(() => {
    if (!typing && editing === null) dialogRef.current?.focus({ preventScroll: true });
  }, [typing, editing]);

  const text = editing ? editing.text : card.body;
  const color = noteColor(card);

  return createPortal(
    <div
      className="board-note-overlay"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="board-note-page"
        role="dialog"
        aria-modal="true"
        aria-label={`Note ${cardRef(card.number)}`}
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (typing) onDone();
            else onClose();
            return;
          }
          if (typing && e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onDone();
            return;
          }
          if (!typing && e.key === "Enter" && e.target === e.currentTarget) {
            e.preventDefault();
            onEdit();
            return;
          }
          // Tab stays in the dialog: its buttons and the text box (in a list, Tab indents instead).
          if (e.key === "Tab" && !e.defaultPrevented) {
            const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>("button, textarea") ?? [])];
            if (items.length === 0) return;
            const at = items.indexOf(document.activeElement as HTMLElement);
            const next = e.shiftKey ? (at <= 0 ? items.length - 1 : at - 1) : (at + 1) % items.length;
            e.preventDefault();
            items[next].focus();
          }
        }}
      >
        <div className="board-note-bar">
          <span className="board-note-crumb">
            <span className={`board-note-dot tone-${color}`} title={NOTE_COLOR_NAMES[color]} aria-hidden="true" />
            Board <span aria-hidden="true">›</span> <b>Note {cardRef(card.number)}</b>
          </span>
          {typing ? (
            <button type="button" className="board-note-bar-btn is-primary" onClick={onDone} title="Done (⌘Enter)">
              <Check size={14} aria-hidden="true" /> Done
            </button>
          ) : (
            <button type="button" className="board-note-bar-btn" onClick={onEdit} title="Edit (Enter)">
              <Pencil size={14} aria-hidden="true" /> Edit
            </button>
          )}
          <button type="button" className="board-note-bar-btn is-icon" onClick={onClose} aria-label="Close" title="Close (Esc)">
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="board-note-sheet">
          {card.title && <h2 className="board-note-sheet-title">{card.title}</h2>}
          {typing ? (
            <textarea
              ref={inputRef}
              className="bcard-note-input board-note-sheet-input"
              value={text}
              placeholder="Write something…"
              aria-label={`Text of ${cardRef(card.number)}`}
              spellCheck
              onChange={(e) => onText(e.target.value)}
              onKeyDown={(e) => {
                const el = e.currentTarget;
                const edit = noteKeyEdit(e.nativeEvent, el.value, el.selectionStart, el.selectionEnd);
                if (!edit) return;
                e.preventDefault();
                caret.current = { start: edit.start, end: edit.end };
                onText(edit.value);
              }}
            />
          ) : (
            <div
              className="board-note-sheet-text"
              onClick={(e) => {
                // A click on the text edits it (a link in it still opens).
                if (!(e.target as Element).closest("a")) onEdit();
              }}
            >
              {text.trim() ? <NoteText text={text} /> : <p className="board-note-sheet-empty">Write something…</p>}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
