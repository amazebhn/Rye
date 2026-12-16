/**
 * A note's colours as a row of round swatches (2026-12-14; the user found the old list of named rows untidy): the
 * dock's colour popover and a note's context menu both draw this. Each swatch is a `menuitemradio` (so the menus'
 * ↑/↓ and focus-on-open reach it) named by its colour, the chosen one ringed with a check; ←/→ step along the row.
 */

import { Check } from "lucide-react";
import { BOARD_NOTE_COLORS, type BoardNoteColor } from "@rye/shared";
import { NOTE_COLOR_NAMES } from "./BoardCardView";

export function NoteSwatches({ value, label, onPick }: {
  /** The chosen colour; null when several notes of different colours are being changed. */
  value: BoardNoteColor | null;
  label: string;
  onPick: (color: BoardNoteColor) => void;
}) {
  return (
    <div
      className="board-swatches"
      role="group"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-swatch]")];
        const at = items.indexOf(document.activeElement as HTMLElement);
        if (at < 0) return;
        e.preventDefault();
        e.stopPropagation();
        items[(at + (e.key === "ArrowRight" ? 1 : items.length - 1)) % items.length]?.focus();
      }}
    >
      {BOARD_NOTE_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          role="menuitemradio"
          aria-checked={c === value}
          aria-label={NOTE_COLOR_NAMES[c]}
          title={NOTE_COLOR_NAMES[c]}
          data-swatch={c}
          {...(c === value ? { "data-menu-focus": "" } : {})}
          className={`board-swatch-btn is-${c}${c === value ? " is-on" : ""}`}
          onClick={() => onPick(c)}
        >
          {c === value && <Check size={13} strokeWidth={2.5} aria-hidden="true" />}
        </button>
      ))}
    </div>
  );
}
