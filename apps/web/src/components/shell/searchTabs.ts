/*
 * The search dialog's type tabs (ChatSearch.tsx): All, then one per kind of thing it searches. Plain functions, no
 * React, so the key rules are tested on their own (packages/agent-core/tests/search-tabs.test.ts).
 */

export type SearchTabId = "all" | "chats" | "notes" | "tasks" | "boards" | "agents";

export interface SearchTab {
  id: SearchTabId;
  label: string;
}

/** In the order drawn. Notes only where the dialog can open a note. */
export function searchTabs({ notes }: { notes: boolean }): SearchTab[] {
  return [
    { id: "all", label: "All" },
    { id: "chats", label: "Chats" },
    ...(notes ? [{ id: "notes" as const, label: "Notes" }] : []),
    { id: "tasks", label: "Tasks" },
    { id: "boards", label: "Boards" },
    { id: "agents", label: "Agents" },
  ];
}

/** What the search field holds where a key is pressed. */
export interface FieldState {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
}

export interface KeyState {
  key: string;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  /** An IME composition is going: its arrows are the composition's. */
  isComposing?: boolean;
}

/**
 * The tab ← or → moves to, or null when the key is the field's: the caret must be at that edge of the text with
 * nothing selected (or the field empty), and no modifier held (Shift extends a selection, ⌥ and ⌘ jump by word or
 * line). It stops at the first and last tab rather than wrapping, so holding ← to reach the start of the text never
 * carries on round to the last tab.
 */
export function tabForKey(tabs: readonly SearchTab[], current: SearchTabId, key: KeyState, field: FieldState): SearchTabId | null {
  if (key.key !== "ArrowLeft" && key.key !== "ArrowRight") return null;
  if (key.shiftKey || key.altKey || key.metaKey || key.ctrlKey || key.isComposing) return null;
  const { value, selectionStart, selectionEnd } = field;
  const collapsed = selectionStart !== null && selectionStart === selectionEnd;
  const atEdge = value === "" || (collapsed && (key.key === "ArrowLeft" ? selectionStart === 0 : selectionStart === value.length));
  if (!atEdge) return null;
  const index = tabs.findIndex((tab) => tab.id === current);
  const next = index + (key.key === "ArrowLeft" ? -1 : 1);
  if (index < 0 || next < 0 || next >= tabs.length) return null;
  return tabs[next].id;
}

/**
 * What Tab does in the search dialog. Tab alone composes: the dialog turns into a composer for a new chat, in the same
 * place, with the query as its draft (the search is kept; see `composeKeyAction`). Shift+Tab stays put (`"stay"`: the
 * field is the dialog's only stop, so focus neither moves nor leaves the dialog). Tab with ⌘, Ctrl or ⌥ is the
 * browser's or the system's (null), and so is any key that isn't Tab, or Tab while an IME composition is going.
 */
export function tabKeyAction(key: KeyState): "compose" | "stay" | null {
  if (key.key !== "Tab" || key.isComposing) return null;
  if (key.metaKey || key.ctrlKey || key.altKey) return null;
  return key.shiftKey ? "stay" : "compose";
}

/**
 * What a key does while the dialog is the composer. `"back"` returns to the search as it was left (text, type and
 * results): Escape, from anywhere in the dialog (a second Escape, in the search, closes it), and Shift+Tab from the
 * message field, the way Tab came in. Everything else is the composer's (null): Enter sends, Shift+Tab from a button
 * steps back through the dialog. A key a menu in the composer already took (`taken`: the "/" or @ list's Escape) and
 * an IME composition's keys never go back.
 */
export function composeKeyAction(key: KeyState, where: { inField: boolean; taken?: boolean }): "back" | null {
  if (where.taken || key.isComposing) return null;
  if (key.key === "Escape") return key.metaKey || key.ctrlKey || key.altKey ? null : "back";
  if (key.key === "Tab" && key.shiftKey && where.inField && !key.metaKey && !key.ctrlKey && !key.altKey) return "back";
  return null;
}

/**
 * The query carried into the composer on Tab. What was typed in the composer is never thrown away: the query replaces
 * the draft only while the draft is empty or still exactly what an earlier Tab carried in.
 */
export function composeDraft(query: string, draft: string, carried: string | null): string {
  return draft === "" || draft === carried ? query : draft;
}

/**
 * What a find bar opened from a result looks for (a chat's message hit, a note's line hit): the query as typed,
 * without the quotes a phrase is written with, since the find bar matches the text literally.
 */
export function findQuery(query: string): string {
  return query.replace(/"/g, " ").replace(/\s+/g, " ").trim();
}

const TAB_KEY = "rye.search-tab";

/** The tab chosen last in this browser tab (kept for the session only), if it is offered. */
export function rememberedTab(tabs: readonly SearchTab[], stored: string | null): SearchTabId {
  return tabs.find((tab) => tab.id === stored)?.id ?? "all";
}

export function readStoredTab(): string | null {
  try {
    return window.sessionStorage.getItem(TAB_KEY);
  } catch {
    return null;
  }
}

export function storeTab(id: SearchTabId): void {
  try {
    window.sessionStorage.setItem(TAB_KEY, id);
  } catch {
    // Private mode: it lasts while the dialog is open.
  }
}
