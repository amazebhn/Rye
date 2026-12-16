import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RenderMessage } from "../../utils/types";
import { IS_MAC } from "../../utils/shortcuts";
import FindBar from "../shared/FindBar";
import { findableText, findCountLabel, findMatches, firstMatchFrom, isFindShortcut, stepMatch } from "../shared/findText";
import { messageFindText, type ChatFindView } from "./MessageList";

/*
 * Find in a chat (⌘F / Ctrl+F over a conversation): Rye's own find bar, because MessageList draws only a window of a
 * long chat's messages and the browser's find can't see the rest. The chat is searched as data (each message's text,
 * findText.ts); MessageList paints what is drawn and, for a match outside its window, draws the messages round it
 * (`find` prop, the same way a jump from search does).
 *
 * App mounts the bar (`bar`) over the message area and hands `view` to MessageList. ⌘F opens it while a chat is on
 * screen, unless focus is in something with its own find (a note's editor) or a dialog is open; anywhere else the
 * browser's own find is left alone. ⌘K opens it on a message (`open({query, at})`).
 */

interface Options {
  chatId: string | undefined;
  messages: RenderMessage[];
  /** A chat with messages is on screen: ⌘F is ours. */
  available: boolean;
  /** Opened on a message that doesn't hold the query as written (search matched another word form): show it anyway. */
  onMissing?: (index: number) => void;
}

interface FindState {
  chatId: string;
  query: string;
  /** Which match to start at once the matches for `query` are known: the first at or after this message, or after the first message on screen. */
  seek: number | "visible" | null;
}

export interface ChatFind {
  view: ChatFindView | undefined;
  bar: React.ReactNode;
  open: (opts?: { chatId?: string; query?: string; at?: number }) => void;
  close: () => void;
}

const DEBOUNCE_MS = 120;

/** The first message whose row reaches into the visible part of the message list. */
function firstVisibleMessage(): number {
  const list = document.querySelector<HTMLElement>(".chat-stage .message-list");
  if (!list) return 0;
  const top = list.getBoundingClientRect().top + 8;
  for (const row of list.querySelectorAll<HTMLElement>("[data-message-start]")) {
    if (row.getBoundingClientRect().bottom > top) return Number(row.dataset.messageStart);
  }
  return 0;
}

function focusComposer() {
  const inputs = Array.from(document.querySelectorAll<HTMLElement>(".chat-input"));
  inputs.find((el) => !el.closest(".quick-chat"))?.focus({ preventScroll: true });
}

export function useChatFind({ chatId, messages, available, onMissing }: Options): ChatFind {
  const [state, setState] = useState<FindState | null>(null);
  const isOpen = Boolean(state && chatId && state.chatId === chatId);
  const [debounced, setDebounced] = useState("");
  const [current, setCurrent] = useState<number | null>(null);
  const [token, setToken] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnToRef = useRef<HTMLElement | null>(null);
  // Like a browser, the bar remembers what it looked for last.
  const lastQueryRef = useRef("");

  // Another chat closes it (a jump from search opens it on the chat it goes to).
  useEffect(() => {
    if (state && state.chatId !== chatId) setState(null);
  }, [chatId, state]);

  const query = isOpen ? state!.query : "";
  useEffect(() => {
    if (!query || !debounced) {
      setDebounced(query);
      return;
    }
    const timer = window.setTimeout(() => setDebounced(query), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  // Searched as data, only while open. A message's text is read as it is drawn (findableText).
  const texts = useMemo(() => (isOpen ? messages.map((m) => {
    const text = messageFindText(m);
    return text ? findableText(text) : null;
  }) : []), [isOpen, messages]);
  const { matches, capped } = useMemo(() => findMatches(texts, debounced), [texts, debounced]);

  // Choose where to start once the matches for what was typed are known.
  const onMissingRef = useRef(onMissing);
  onMissingRef.current = onMissing;
  useEffect(() => {
    if (!isOpen || !state || state.seek === null || debounced !== state.query) return;
    // An opened chat's messages arrive a moment after it is shown.
    if (messages.length === 0 || (typeof state.seek === "number" && messages.length <= state.seek)) return;
    let at: number;
    if (state.seek === "visible") at = firstMatchFrom(matches, firstVisibleMessage());
    else {
      const seek = state.seek;
      at = matches.findIndex((m) => m.index === seek);
      if (at === -1) onMissingRef.current?.(seek);
    }
    setCurrent(at >= 0 ? at : null);
    setToken((t) => t + 1);
    setState((s) => (s ? { ...s, seek: null } : s));
    // A chat opened from search takes focus into its composer when its messages arrive (MentionComposer's
    // autoFocusTrigger), which is the moment this runs: the bar keeps it, so Enter steps instead of sending.
    if (typeof state.seek === "number") {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active && active.closest(".chat-find")) return;
        if (active && active !== document.body && !active.closest(".chat-input")) return;
        inputRef.current?.focus({ preventScroll: true });
      });
    }
  }, [isOpen, state, debounced, matches, messages.length]);

  // Messages arriving (a reply streaming) keep the current match where it is, or the last one when it is gone.
  useEffect(() => {
    if (current !== null && current >= matches.length) setCurrent(matches.length ? matches.length - 1 : null);
  }, [current, matches.length]);

  const open = useCallback((opts?: { chatId?: string; query?: string; at?: number }) => {
    const target = opts?.chatId ?? chatId;
    if (!target) return;
    const active = document.activeElement;
    const inBar = active instanceof HTMLElement && active.closest(".chat-find");
    if (!opts && isOpen) {
      inputRef.current?.focus();
      inputRef.current?.select();
      return;
    }
    if (!inBar) returnToRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    const q = opts?.query ?? lastQueryRef.current;
    if (opts?.query !== undefined) lastQueryRef.current = opts.query;
    setState({ chatId: target, query: q, seek: opts?.at ?? "visible" });
    if (isOpen) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [chatId, isOpen]);

  const close = useCallback(() => {
    setState(null);
    setCurrent(null);
    const back = returnToRef.current;
    returnToRef.current = null;
    // Focus goes back where it was (the composer, a message), else to the composer.
    window.requestAnimationFrame(() => {
      if (back?.isConnected && !back.closest(".chat-find")) back.focus({ preventScroll: true });
      else focusComposer();
    });
  }, []);

  const step = useCallback((dir: 1 | -1) => {
    if (!state) return;
    // Enter pressed before the search for the last keys ran: search now, starting from what is on screen.
    if (debounced !== state.query) {
      setDebounced(state.query);
      setState((s) => (s ? { ...s, seek: "visible" } : s));
      return;
    }
    const next = stepMatch(matches.length, current, dir);
    if (next < 0) return;
    setCurrent(next);
    setToken((t) => t + 1);
  }, [state, debounced, matches.length, current]);

  // ⌘F over a chat, and ⌘G / ⇧⌘G while the bar is open but focus is elsewhere (the bar's field handles its own).
  const keys = useRef({ available, isOpen, open, step });
  keys.current = { available, isOpen, open, step };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const active = document.activeElement;
      const target = event.target instanceof Element ? event.target : null;
      if (isFindShortcut(event, IS_MAC)) {
        const { available: on } = keys.current;
        if (!on) return;
        // A note's editor (the task sheet's notes) has its own find; a dialog or Quick chat isn't the chat.
        if (target?.closest(".cm-editor, .quick-chat, [aria-modal='true']") || active?.closest(".cm-editor, .quick-chat")) return;
        // A dialog over the chat (the phone's drawer is marked modal even while shut; open, it makes the chat inert).
        if (Array.from(document.querySelectorAll("[aria-modal='true']")).some((el) => !el.classList.contains("sidebar--drawer"))) return;
        if (document.querySelector(".chat-stage")?.closest("[inert]")) return;
        event.preventDefault();
        keys.current.open();
        return;
      }
      const mod = IS_MAC ? event.metaKey : event.ctrlKey;
      if (keys.current.isOpen && mod && !event.altKey && event.key.toLowerCase() === "g" && !target?.closest(".chat-find")) {
        event.preventDefault();
        keys.current.step(event.shiftKey ? -1 : 1);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const view = isOpen && debounced
    ? { query: debounced, current: current !== null && matches[current] ? { index: matches[current].index, occurrence: matches[current].occurrence } : null, token }
    : undefined;

  const bar = isOpen ? (
    <div className="chat-find">
      <FindBar
        inputRef={inputRef}
        label="Find in chat"
        query={state!.query}
        onQuery={(q) => {
          lastQueryRef.current = q;
          setState((s) => (s ? { ...s, query: q, seek: "visible" } : s));
        }}
        countLabel={findCountLabel(debounced, matches.length, current, capped)}
        hasMatches={matches.length > 0}
        onNext={() => step(1)}
        onPrev={() => step(-1)}
        onClose={close}
      />
    </div>
  ) : null;

  return { view, bar, open, close };
}
