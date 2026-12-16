import React, { useEffect, useRef } from "react";
import { CaseSensitive, ChevronDown, ChevronUp, Regex, Replace, ReplaceAll, WholeWord, X } from "lucide-react";
import { IS_MAC } from "../../utils/shortcuts";
import { findBarKey, isFindShortcut } from "./findText";
import "../../styles/find-bar.css";

/*
 * Rye's find bar, compact like a browser's own: a field, "3 of 12", previous / next and close. The chat (⌘F over a
 * conversation, components/chat/ChatFind.tsx) and a note's editor (its CodeMirror search panel, notes/editor/
 * NoteFind.tsx) both draw this one component; it only lays out and handles keys, its owner does the finding.
 *
 * With `replace` a small chevron at the start opens a second row downward: the replacement, Replace, Replace all and
 * the options (match case, whole word, regular expression) as small toggles. Collapsed it is just text search.
 */

export interface FindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
}

export interface FindReplace {
  value: string;
  onChange: (value: string) => void;
  onReplace: () => void;
  onReplaceAll: () => void;
  options: FindOptions;
  onOption: (name: keyof FindOptions, on: boolean) => void;
  expanded: boolean;
  onToggle: () => void;
}

interface Props {
  query: string;
  onQuery: (query: string) => void;
  /** "3 of 12", "No results"…; empty while the field is. Drawn at a fixed width so the buttons never move. */
  countLabel: string;
  /** Previous and next are off when there is nothing to go to. */
  hasMatches: boolean;
  onNext: () => void;
  onPrev: () => void;
  /** Escape or ×. The owner puts focus back where it belongs. */
  onClose: () => void;
  /** What the field is called for screen readers ("Find in chat"). */
  label: string;
  inputRef?: React.Ref<HTMLInputElement>;
  /** Focus the field and select its text when the bar appears. */
  autoFocus?: boolean;
  /** The query can't be searched as written (a regular expression that doesn't compile). */
  invalid?: boolean;
  replace?: FindReplace;
  className?: string;
}

const OPTIONS: Array<{ name: keyof FindOptions; label: string; icon: typeof CaseSensitive }> = [
  { name: "caseSensitive", label: "Match case", icon: CaseSensitive },
  { name: "wholeWord", label: "Whole word", icon: WholeWord },
  { name: "regexp", label: "Regular expression", icon: Regex },
];

export default function FindBar({ query, onQuery, countLabel, hasMatches, onNext, onPrev, onClose, label, inputRef, autoFocus = true, invalid = false, replace, className = "" }: Props) {
  const ownRef = useRef<HTMLInputElement | null>(null);
  const setInput = (el: HTMLInputElement | null) => {
    ownRef.current = el;
    if (typeof inputRef === "function") inputRef(el);
    else if (inputRef) (inputRef as React.MutableRefObject<HTMLInputElement | null>).current = el;
  };
  useEffect(() => {
    if (!autoFocus) return;
    ownRef.current?.focus({ preventScroll: true });
    ownRef.current?.select();
    // Once, when the bar appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKeyDown = (event: React.KeyboardEvent<HTMLInputElement>, field: "find" | "replace") => {
    // ⌘F again, from either field: back to the find field with its text selected (never the browser's own find).
    if (isFindShortcut(event, IS_MAC)) {
      event.preventDefault();
      event.stopPropagation();
      ownRef.current?.focus();
      ownRef.current?.select();
      return;
    }
    const action = findBarKey({ key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey, isComposing: event.nativeEvent.isComposing }, IS_MAC);
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "close") onClose();
    // In the replacement field Enter replaces this match (and goes on to the next); ⌘G still only moves.
    else if (field === "replace" && event.key === "Enter" && replace) replace.onReplace();
    else if (action === "next") onNext();
    else onPrev();
  };

  return (
    <div className={`find-bar${replace?.expanded ? " is-expanded" : ""}${className ? ` ${className}` : ""}`} role="search" aria-label={label}>
      <div className="find-bar-row">
        {replace && (
          <button
            type="button"
            className={`find-bar-btn find-bar-toggle${replace.expanded ? " is-on" : ""}`}
            aria-label={replace.expanded ? "Hide replace" : "Show replace"}
            aria-expanded={replace.expanded}
            title={replace.expanded ? "Hide replace" : "Replace"}
            onMouseDown={(e) => e.preventDefault()}
            onClick={replace.onToggle}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        )}
        <input
          ref={setInput}
          className={`find-bar-input${invalid ? " is-invalid" : ""}`}
          type="text"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => onKeyDown(e, "find")}
          placeholder="Find"
          aria-label={label}
          aria-invalid={invalid || undefined}
          autoComplete="off"
          spellCheck={false}
        />
        <span className="find-bar-count" aria-live="polite">{countLabel}</span>
        <button type="button" className="find-bar-btn" aria-label="Previous match" title={IS_MAC ? "Previous (⇧↵, ⇧⌘G)" : "Previous (Shift+Enter)"} disabled={!hasMatches} onMouseDown={(e) => e.preventDefault()} onClick={onPrev}>
          <ChevronUp size={15} aria-hidden="true" />
        </button>
        <button type="button" className="find-bar-btn" aria-label="Next match" title={IS_MAC ? "Next (↵, ⌘G)" : "Next (Enter)"} disabled={!hasMatches} onMouseDown={(e) => e.preventDefault()} onClick={onNext}>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
        <button type="button" className="find-bar-btn" aria-label="Close find" title="Close (esc)" onMouseDown={(e) => e.preventDefault()} onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      {replace?.expanded && (
        <div className="find-bar-row find-bar-row--replace">
          <input
            className="find-bar-input"
            type="text"
            value={replace.value}
            onChange={(e) => replace.onChange(e.target.value)}
            onKeyDown={(e) => onKeyDown(e, "replace")}
            placeholder="Replace"
            aria-label="Replace with"
            autoComplete="off"
            spellCheck={false}
          />
          <button type="button" className="find-bar-btn" aria-label="Replace" title="Replace (↵ in this field)" disabled={!hasMatches} onMouseDown={(e) => e.preventDefault()} onClick={replace.onReplace}>
            <Replace size={15} aria-hidden="true" />
          </button>
          <button type="button" className="find-bar-btn" aria-label="Replace all" title="Replace all" disabled={!hasMatches} onMouseDown={(e) => e.preventDefault()} onClick={replace.onReplaceAll}>
            <ReplaceAll size={15} aria-hidden="true" />
          </button>
          <span className="find-bar-options" role="group" aria-label="Options">
            {OPTIONS.map(({ name, label: optionLabel, icon: Icon }) => (
              <button
                key={name}
                type="button"
                className={`find-bar-btn find-bar-option${replace.options[name] ? " is-on" : ""}`}
                aria-label={optionLabel}
                aria-pressed={replace.options[name]}
                title={optionLabel}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => replace.onOption(name, !replace.options[name])}
              >
                <Icon size={15} aria-hidden="true" />
              </button>
            ))}
          </span>
        </div>
      )}
    </div>
  );
}

const EXPANDED_KEY = "rye.find-replace-open";

/** Whether the replace row was left open last time, in this browser. */
export function readReplaceExpanded(): boolean {
  try {
    return window.localStorage.getItem(EXPANDED_KEY) === "1";
  } catch {
    return false;
  }
}

export function storeReplaceExpanded(open: boolean): void {
  try {
    if (open) window.localStorage.setItem(EXPANDED_KEY, "1");
    else window.localStorage.removeItem(EXPANDED_KEY);
  } catch {
    // Private mode: it lasts while the bar is open.
  }
}
