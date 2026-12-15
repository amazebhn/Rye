/**
 * Add ▸ Chat… and Add ▸ Note… on the empty board's menu (2026-12-14): a searchable list of the user's chats or notes
 * at the click, in the + menu's picker look (`.attach-picker`), from the same lists "[[" uses (utils/contextLinks.ts).
 * Choosing one adds a link card there (the drop pipeline's `ref`). ↑/↓ move, Enter picks, Escape closes.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { MessageSquare, NotebookPen, Search } from "lucide-react";
import type { BoardLinkTarget } from "@rye/shared";
import PointMenu from "../shared/PointMenu";
import { suggestLinkTargetsOf, useLinkTargets } from "../../utils/contextLinks";

export default function BoardLinkPicker({ kind, at, excludeChat, scope, returnFocus, onPick, onClose }: {
  kind: "chat" | "note";
  /** Window coordinates of the click. */
  at: { x: number; y: number };
  /** The board's own chat: never offered (it is already beside the board). */
  excludeChat?: string | null;
  scope: HTMLElement | null;
  returnFocus: HTMLElement | null;
  onPick: (target: BoardLinkTarget) => void;
  onClose: () => void;
}) {
  const targets = useLinkTargets(true);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => suggestLinkTargetsOf(targets, kind, query, 12, excludeChat ?? undefined), [targets, kind, query, excludeChat]);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  const Icon = kind === "chat" ? MessageSquare : NotebookPen;
  const noun = kind === "chat" ? "chats" : "notes";

  return (
    <PointMenu at={at} label={kind === "chat" ? "Add a chat" : "Add a note"} menuClassName="board-link-picker" onClose={onClose} scope={scope} returnFocus={returnFocus}>
      {(close) => {
        const choose = (i: number) => {
          const t = shown[i];
          if (!t) return;
          close();
          onPick({ type: kind, ref: t.target, label: t.label });
        };
        return (
          <div className="attach-picker">
            <div className="attach-picker-search">
              <Search size={13} aria-hidden="true" />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={kind === "chat" ? "Find a chat…" : "Find a note…"}
                aria-label={kind === "chat" ? "Find a chat" : "Find a note"}
                aria-controls={`board-picker-${kind}`}
                aria-activedescendant={shown[active] ? `board-picker-${kind}-${active}` : undefined}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    e.stopPropagation();
                    if (shown.length) setActive((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    choose(active);
                  }
                }}
              />
            </div>
            {!targets.loaded ? (
              <p className="attach-picker-empty">Loading…</p>
            ) : shown.length === 0 ? (
              <p className="attach-picker-empty">{query.trim() ? `No ${noun} match "${query.trim()}".` : `No ${noun} yet.`}</p>
            ) : (
              <ul className="attach-picker-list" id={`board-picker-${kind}`} role="listbox">
                {shown.map((t, i) => (
                  <li
                    key={t.target}
                    id={`board-picker-${kind}-${i}`}
                    role="option"
                    aria-selected={i === active}
                    className={`attach-picker-option${i === active ? " is-active" : ""}`}
                    onMouseEnter={() => setActive(i)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      choose(i);
                    }}
                  >
                    <Icon size={14} aria-hidden="true" />
                    <span className="attach-picker-label">{t.label}</span>
                    <span className="board-link-picker-detail">{t.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      }}
    </PointMenu>
  );
}
