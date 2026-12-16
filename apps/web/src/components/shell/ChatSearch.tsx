import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, CornerDownLeft, Search } from "lucide-react";
import type { AgentRecord, ChatRecord } from "../../utils/types";
import { useIsMobile } from "../../utils/viewport";
import { queryTerms, useAgentSection, useChatSection, useNewChatSection, useNotesSection, type OptionProps, type SearchSection } from "./searchSections";
import { useBoardsSection, useTasksSection } from "./searchSections";
import { composeDraft, composeKeyAction, readStoredTab, rememberedTab, searchTabs, storeTab, tabForKey, tabKeyAction, type SearchTabId } from "./searchTabs";

interface Props {
  /** All chats, newest first; shown as "Recent" before anything is typed. */
  chats: ChatRecord[];
  /** The chat list hasn't arrived from the server yet. */
  chatsLoading?: boolean;
  /** Display name for a chat that belongs to an agent (its title is the agent's name). */
  agentName: (agentId: string) => string | undefined;
  /** Open a chat, at a particular message when a message excerpt was chosen (with the chat's find bar on `find`). */
  onOpen: (chatId: string, messageIndex?: number, find?: string) => void;
  /** Open an agent's dedicated chat. */
  onOpenAgent: (agent: AgentRecord) => void;
  /**
   * Open a note on the Notes page, at a line when an excerpt was chosen (with the note's find bar on `find`). Without
   * it, notes aren't searched.
   */
  onOpenNote?: (path: string, line?: number, find?: string) => void;
  /** Start a new chat, with `draft` in the composer when given. Without it, no "New chat" row is offered. */
  onNewChat?: (draft?: string) => void;
  /**
   * Tab (on a phone, the "New chat" row) turns the dialog into just a floating chat input where the search field was,
   * the query so far carried in as its draft; Shift+Tab, Escape or "Back to search" returns to the search as it was left. The composer is the caller's (the chat's own
   * MessageInput, compact) and so is sending, which closes the dialog. Without it, Tab does nothing.
   */
  compose?: {
    /** The composer's draft (kept by the caller under a key of its own). */
    draft: string;
    setDraft: (text: string) => void;
    /** The composer itself. Sending closes the dialog and puts focus in the new chat's composer (the caller's job). */
    render: () => React.ReactNode;
  };
  onClose: () => void;
  /** Chats being worked in: their rows show the spinner, as in the sidebar. */
  runningChatIds?: ReadonlySet<string>;
}

/** The field's words for each tab. */
function placeholderFor(tab: SearchTabId, notes: boolean): string {
  switch (tab) {
    case "chats": return "Search chats and messages";
    case "notes": return "Search notes";
    case "tasks": return "Search tasks";
    case "agents": return "Search agents";
    default: return notes ? "Search chats, notes, tasks and agents" : "Search chats, tasks and agents";
  }
}

/**
 * Search in a dialog over the app (Cmd/Ctrl+K): chats and messages, custom agents, tasks and notes.
 * Each kind of result is a section from searchSections.tsx; this component only lays them out, picks what the chosen
 * type tab shows (searchTabs.ts) and handles the keys.
 */
export default function ChatSearchModal({ chats, chatsLoading = false, agentName, onOpen, onOpenAgent, onOpenNote, onNewChat, compose, onClose, runningChatIds }: Props) {
  const [query, setQuery] = useState("");
  // Tab turns the dialog into a composer (`compose`); the search stays mounted underneath, as it was left.
  const [mode, setMode] = useState<"search" | "compose">("search");
  // After the first switch, each view fades in as it is shown (not on opening: the dialog has its own entrance).
  const [swapped, setSwapped] = useState(false);
  // The query an earlier Tab carried in, so a draft written on since is never replaced (composeDraft).
  const carriedRef = useRef<string | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const composeRef = useRef<HTMLDivElement>(null);
  // Closing drops a draft that is only the carried query; one written on is kept for the next Tab (composeDraft).
  const composeLatest = useRef(compose);
  composeLatest.current = compose;
  useEffect(() => () => {
    const latest = composeLatest.current;
    if (latest && carriedRef.current !== null && latest.draft === carriedRef.current) latest.setDraft("");
  }, []);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const terms = useMemo(() => queryTerms(query), [query]);
  const q = query.trim();

  // All, then one tab per kind. The choice lasts for this browser tab's session (sessionStorage).
  const tabs = useMemo(() => searchTabs({ notes: Boolean(onOpenNote) }), [onOpenNote]);
  const [tab, setTab] = useState<SearchTabId>(() => rememberedTab(tabs, readStoredTab()));
  const chooseTab = (id: SearchTabId) => {
    if (id === tab) return;
    setTab(id);
    storeTab(id);
    listRef.current?.scrollTo({ top: 0 });
  };

  // Every kind of result, in the order drawn. A new kind is one more hook from searchSections.tsx, added here.
  // Agents first: they match instantly, while chat results arrive after a debounce and a fetch.
  // The other way round, the agent row appeared and was then pushed down under the chats.
  const agentSection = useAgentSection({ query: q, terms, full: tab === "agents", onOpenAgent });
  // Tasks match in the browser too, so they sit with the agents, above what has to be fetched.
  const tasksSection = useTasksSection({ query: q, terms, full: tab === "tasks" });
  // Boards too (their titles; a board's cards are read on its page).
  const boardsSection = useBoardsSection({ query: q, terms, full: tab === "boards" });
  // Before a query: "Needs attention" (chats waiting on you), then "Recent".
  const chatSections = useChatSection({ query: q, terms, full: tab === "chats", chats, agentName, onOpen, runningChatIds });
  // After the chats, so notes arriving a moment later don't push the chat results down.
  const notesSection = useNotesSection({ query: onOpenNote ? q : "", terms, full: tab === "notes", onOpenNote: onOpenNote ?? (() => {}) });
  // On a phone there is no Tab key: the "New chat" row is the way into the floating input (the query carried in).
  const stayOpenRef = useRef(false);
  const startComposeRef = useRef<() => void>(() => {});
  const isMobile = useIsMobile();
  const newChat = useNewChatSection({
    query: q,
    onNewChat: isMobile && compose
      ? () => {
          stayOpenRef.current = true;
          startComposeRef.current();
        }
      : onNewChat ?? (() => {}),
  });
  // "New chat" leads before anything is typed, and follows the results once there is a query, so Enter opens the best match.
  const everything: SearchSection[] = [
    ...(onNewChat && !q ? [newChat] : []),
    agentSection,
    tasksSection,
    boardsSection,
    ...chatSections,
    notesSection,
    ...(onNewChat && q ? [newChat] : []),
  ];
  // All shows every section (each capped); a type tab only its own, at its own length.
  const sections = tab === "all" ? everything : everything.filter((section) => section.tab === tab);
  const shown = sections.filter((section) => section.options.length > 0);
  // Everything the arrow keys step through, in the order it is drawn.
  const options = shown.flatMap((section) => section.options);
  const waiting = sections.some((section) => section.pending);
  const errors = sections.flatMap((section) => (section.error ? [section.error] : []));
  const summary = shown.flatMap((section) => (section.summary ? [section.summary] : [])).join(" · ");

  // Put focus back where it was when the dialog closes, caret included (the composer, after "/search" or ⌘K, so a
  // keyboard user carries on typing). Read during the first render: the search field's `autoFocus` takes focus when
  // the dialog mounts, before any effect runs, so an effect would only find the field itself.
  const [returnTo] = useState(() => {
    const el = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    const selection = window.getSelection();
    const range = el && selection && selection.rangeCount > 0 && el.contains(selection.getRangeAt(0).startContainer) ? selection.getRangeAt(0).cloneRange() : null;
    return { el, range };
  });
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      // Only when the dialog has really gone: React's development double mount (StrictMode) runs this cleanup with
      // the dialog still on screen, and restoring then took focus straight back out of the search field. (After a
      // send from the composer, the caller then moves focus on to the new chat's composer.)
      if (dialog?.isConnected) return;
      const { el, range } = returnTo;
      if (!el?.isConnected) return;
      el.focus({ preventScroll: true });
      if (range && range.startContainer.isConnected) {
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
    };
  }, [returnTo]);

  // A different set of rows starts again from the first.
  const optionKeys = options.map((option) => option.key).join("\n");
  useEffect(() => { setActive(0); }, [optionKeys]);
  const activeIndex = Math.min(active, options.length - 1);

  const choose = (index: number) => {
    const option = options[index];
    if (!option) return;
    option.open();
    // A phone's "New chat" row turns the dialog into the floating input instead of closing it (below).
    if (stayOpenRef.current) {
      stayOpenRef.current = false;
      return;
    }
    onClose();
  };

  useEffect(() => {
    listRef.current?.querySelector(".is-active")?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, optionKeys]);

  // The two faces sit in different places (the search centred, the input at the optical middle): a switch glides the
  // dialog from where the face being left had its top to where the new one has it. `glideFrom` is read just before.
  const glideFrom = useRef<number | null>(null);
  const anchorTop = (): number | null => {
    const el = mode === "compose" ? composeRef.current?.querySelector(".input-box") : dialogRef.current;
    return el ? el.getBoundingClientRect().top : null;
  };
  useLayoutEffect(() => {
    const from = glideFrom.current;
    glideFrom.current = null;
    const to = anchorTop();
    const dialog = dialogRef.current;
    if (from === null || to === null || !dialog || Math.abs(from - to) < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    dialog.animate([{ transform: `translateY(${from - to}px)` }, { transform: "none" }], {
      duration: 180,
      easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
    });
  }, [mode]);
  const startCompose = () => {
    if (!compose) return;
    glideFrom.current = anchorTop();
    // Untrimmed, so a trailing space carries on.
    const next = composeDraft(query, compose.draft, carriedRef.current);
    if (next !== compose.draft) compose.setDraft(next);
    carriedRef.current = next === query ? query : carriedRef.current;
    setSwapped(true);
    setMode("compose");
  };
  startComposeRef.current = startCompose;
  const backToSearch = () => {
    glideFrom.current = anchorTop();
    setMode("search");
    // The field keeps its text and caret while hidden; focus it once it shows again.
    requestAnimationFrame(() => fieldRef.current?.focus({ preventScroll: true }));
  };
  // Into the composer: focus in its message field, the caret after the carried text.
  useEffect(() => {
    if (mode !== "compose") return;
    const frame = requestAnimationFrame(() => {
      const el = composeRef.current?.querySelector<HTMLElement>(".chat-input");
      if (!el) return;
      el.focus({ preventScroll: true });
      const selection = window.getSelection();
      if (!selection) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    });
    return () => cancelAnimationFrame(frame);
  }, [mode]);

  // The composer's keys: back to the search, and Tab kept inside the dialog (it is modal).
  const onComposeKeyDown = (event: React.KeyboardEvent) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    const inField = Boolean(target?.closest(".chat-input"));
    const action = composeKeyAction(
      { key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey, isComposing: event.nativeEvent.isComposing },
      { inField, taken: event.defaultPrevented },
    );
    if (action === "back") {
      event.preventDefault();
      event.stopPropagation();
      backToSearch();
      return;
    }
    if (event.key !== "Tab" || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    const stops = Array.from(composeRef.current?.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [contenteditable="true"], input:not([type="hidden"]):not([disabled]), [tabindex]:not([tabindex="-1"])',
    ) ?? []).filter((el) => el.offsetParent !== null);
    if (stops.length === 0) return;
    const at = stops.indexOf(document.activeElement as HTMLElement);
    if (!event.shiftKey && at === stops.length - 1) {
      event.preventDefault();
      stops[0].focus();
    } else if (event.shiftKey && at === 0) {
      event.preventDefault();
      stops[stops.length - 1].focus();
    }
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (mode === "compose") return onComposeKeyDown(event);
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (options.length === 0) return;
      setActive((activeIndex + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      // At an edge of the text (or with nothing typed) the arrows change the type; anywhere else they move the caret.
      const field = event.target instanceof HTMLInputElement ? event.target : null;
      const next = tabForKey(tabs, tab, { key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey, isComposing: event.nativeEvent.isComposing }, field ?? { value: "", selectionStart: 0, selectionEnd: 0 });
      if (next) {
        event.preventDefault();
        chooseTab(next);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(activeIndex);
    } else if (event.key === "Tab") {
      const action = tabKeyAction({ key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey, isComposing: event.nativeEvent.isComposing });
      if (action === "stay") {
        // The search field is the only stop; Shift+Tab keeps focus in the dialog.
        event.preventDefault();
      } else if (action === "compose" && compose) {
        // The dialog becomes a composer for a new chat, with what was typed; the search waits underneath.
        event.preventDefault();
        startCompose();
      } else if (action === "compose") {
        event.preventDefault();
      }
    }
  };

  const optionProps: OptionProps = (key) => {
    const index = options.findIndex((o) => o.key === key);
    return {
      role: "option",
      "aria-selected": index === activeIndex,
      className: index === activeIndex ? "is-active" : undefined,
      onMouseMove: () => setActive(index),
      onClick: () => choose(index),
    };
  };

  const tabLabel = tabs.find((t) => t.id === tab)?.label ?? "All";
  const emptyBefore: Record<SearchTabId, string> = {
    all: chatsLoading ? "Loading chats…" : "No conversations yet.",
    chats: chatsLoading ? "Loading chats…" : "No conversations yet.",
    notes: "Type to search your notes.",
    tasks: "No open tasks.",
    boards: "No boards yet.",
    agents: "No agents yet.",
  };
  const kindWord: Record<SearchTabId, string> = { all: "Nothing", chats: "No chats", notes: "No notes", tasks: "No tasks", boards: "No boards", agents: "No agents" };
  const empty = !q
    ? emptyBefore[tab]
    : waiting ? "Searching…" : errors[0] ?? `${kindWord[tab]} ${tab === "all" ? "matches" : "match"} "${q}".`;

  return createPortal(
    <div
      className={`chat-search-overlay${mode === "compose" ? " is-composing" : ""}`}
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef}
        className={`chat-search-dialog${mode === "compose" ? " is-composing" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "compose" ? "New chat" : "Search"}
        onKeyDown={onKeyDown}
      >
        {/* The search, hidden (not unmounted) while composing, so its text, type, results and caret wait as left. */}
        <div className={`chat-search-view${swapped ? " is-swapped" : ""}`} hidden={mode !== "search"}>
        <label className="chat-search-field">
          <Search size={17} aria-hidden="true" />
          <input
            ref={fieldRef}
            autoFocus
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={placeholderFor(tab, Boolean(onOpenNote))}
            aria-label={placeholderFor(tab, Boolean(onOpenNote))}
            aria-controls="chat-search-list"
            autoComplete="off"
            spellCheck={false}
          />
          {/* Results on screen belong to an earlier query until the new ones arrive. */}
          {waiting && <span className="chat-search-spinner" role="status" aria-label="Searching" />}
        </label>

        {/* The type: All, or one kind, as quiet words. Not a Tab stop (the field is the only one): ← → or a click. */}
        <div className="chat-search-tabs">
          <div className="chat-search-tablist" role="tablist" aria-label="Type">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                id={`chat-search-tab-${t.id}`}
                className={`chat-search-tab${t.id === tab ? " is-active" : ""}`}
                aria-selected={t.id === tab}
                aria-controls="chat-search-list"
                tabIndex={-1}
                // Keep focus (and the caret) in the field.
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => chooseTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div
          ref={listRef}
          id="chat-search-list"
          className="chat-search-list"
          role="listbox"
          aria-label={tab === "all" ? (q ? "Results" : "Recent chats") : `${tabLabel}${q ? " results" : ""}`}
          aria-busy={waiting}
        >
          {shown.length === 0 ? (
            <div className="chat-search-empty" role="status">{empty}</div>
          ) : (
            <>
              {shown.map((section) => (
                <div
                  key={section.id}
                  className={`chat-search-section${section.pending ? " is-stale" : ""}`}
                  role="group"
                  aria-labelledby={`chat-search-group-${section.id}`}
                  data-section={section.id}
                >
                  <div className={`chat-search-group${section.hideLabel ? " chat-search-group--hidden" : ""}`} id={`chat-search-group-${section.id}`}>{section.label}</div>
                  {section.render(optionProps)}
                  {section.more && (section.more.tab ? (
                    <button
                      type="button"
                      className="chat-search-more chat-search-more-link"
                      tabIndex={-1}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => chooseTab(section.more!.tab!)}
                    >
                      {section.more.text}
                    </button>
                  ) : (
                    <div className="chat-search-more">{section.more.text}</div>
                  ))}
                </div>
              ))}
              {/* A kind that couldn't be searched, said under the ones that could. */}
              {errors.map((error) => <div key={error} className="chat-search-more" role="status">{error}</div>)}
            </>
          )}
        </div>

        <div className="chat-search-footer" aria-hidden="true">
          <span><kbd><CornerDownLeft size={11} /></kbd> Open</span>
          <span><kbd>↑</kbd><kbd>↓</kbd> Move</span>
          <span><kbd>←</kbd><kbd>→</kbd> Change type</span>
          {compose && <span><kbd>tab</kbd> Compose</span>}
          <span><kbd>esc</kbd> Close</span>
          {q && summary && <span className="chat-search-count">{summary}</span>}
        </div>
        </div>

        {/* Tab: the dialog becomes just a floating chat input where the search field was, with one quiet line of
            keys under it. Its menus (+, "/", @) open downward here, into the free space below. Enter sends, and the
            dialog closes onto the new chat. */}
        {compose && mode === "compose" && (
          <div ref={composeRef} className="chat-search-compose is-swapped">
            {compose.render()}
            <div className="chat-search-compose-hints">
              <span className="chat-search-keys-only" aria-hidden="true"><kbd><CornerDownLeft size={11} /></kbd> Send</span>
              <span className="chat-search-keys-only" aria-hidden="true"><kbd>shift</kbd><kbd><CornerDownLeft size={11} /></kbd> New line</span>
              {/* The way back for a pointer or a finger; keys say Shift+Tab or Esc. */}
              <button type="button" className="chat-search-back" onClick={backToSearch} title="Back to search (Shift+Tab or Esc)">
                <span className="chat-search-keys-only" aria-hidden="true"><kbd>esc</kbd></span>
                <ArrowLeft size={12} aria-hidden="true" className="chat-search-touch-only" />
                Back to search
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
