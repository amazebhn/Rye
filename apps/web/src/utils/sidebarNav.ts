/**
 * The sidebar's pages (Settings → General → Sidebar), per browser: which are pinned in the sidebar and which sit
 * under "More". The order is fixed (the user's: Home, Notes, Tasks, Agents, Memory, SOPs); Settings isn't one of
 * them, it is in the profile menu at the sidebar's foot. Every page is pinned until the user unpins it. Boards are not a
 * page: each board is a row of the chat list (the user: "I want boards to be sidebar items like chat and notes not a
 * section", then "'All boards' section doesn't need to be a thing", 2026-12-13). A stored "boards" from the day it was a
 * page is ignored (`isPage`).
 */

import { useEffect, useState } from "react";

export type SidebarPage = "home" | "notes" | "tasks" | "agents" | "memory" | "sops";

export const SIDEBAR_PAGES: ReadonlyArray<{ key: SidebarPage; name: string }> = [
  { key: "home", name: "Home" },
  { key: "notes", name: "Notes" },
  { key: "tasks", name: "Tasks" },
  { key: "agents", name: "Agents" },
  { key: "memory", name: "Memory" },
  { key: "sops", name: "SOPs" },
];

const KEY = "rye-sidebar-unpinned";
const CHANGED = "rye-sidebar-pages-changed";
const isPage = (v: unknown): v is SidebarPage => SIDEBAR_PAGES.some((p) => p.key === v);

/** Under "More" while nothing is stored. */
export const DEFAULT_UNPINNED: readonly SidebarPage[] = [];

/** The pages under "More", from what is stored (`null`: nothing, the default). Plain, for the tests. */
export function unpinnedFrom(stored: string | null): ReadonlySet<SidebarPage> {
  if (stored === null) return new Set(DEFAULT_UNPINNED);
  try {
    const parsed = JSON.parse(stored) as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter(isPage) : DEFAULT_UNPINNED);
  } catch {
    return new Set(DEFAULT_UNPINNED);
  }
}

/** The pages moved under "More". */
export function readUnpinned(): ReadonlySet<SidebarPage> {
  try {
    return unpinnedFrom(localStorage.getItem(KEY));
  } catch {
    return new Set(DEFAULT_UNPINNED);
  }
}

export function setPagePinned(page: SidebarPage, pinned: boolean): void {
  const unpinned = new Set(readUnpinned());
  if (pinned) unpinned.delete(page);
  else unpinned.add(page);
  try {
    // Stored even when empty: an empty list ("everything pinned") is a choice, unlike nothing stored (the default).
    const keys = SIDEBAR_PAGES.map((p) => p.key).filter((k) => unpinned.has(k));
    if (keys.length === DEFAULT_UNPINNED.length && DEFAULT_UNPINNED.every((k) => unpinned.has(k))) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(keys));
  } catch {
    // Private mode: the change lasts for this page only.
  }
  window.dispatchEvent(new CustomEvent(CHANGED));
}

/** The pages under "More", kept current when it changes in this tab or another. */
export function useUnpinnedPages(): ReadonlySet<SidebarPage> {
  const [unpinned, setUnpinned] = useState(readUnpinned);
  useEffect(() => {
    const here = () => setUnpinned(readUnpinned());
    const elsewhere = (e: StorageEvent) => {
      if (e.key === KEY || e.key === null) setUnpinned(readUnpinned());
    };
    window.addEventListener(CHANGED, here);
    window.addEventListener("storage", elsewhere);
    return () => {
      window.removeEventListener(CHANGED, here);
      window.removeEventListener("storage", elsewhere);
    };
  }, []);
  return unpinned;
}
