/**
 * The sidebar's pages (Settings → General → Sidebar), per browser: which are pinned in the sidebar and which sit
 * under "More". The order is fixed (the user's: Home, Notes, Tasks, Agents, Memory, SOPs); Settings isn't one of
 * them, it is in the profile menu at the sidebar's foot. Every page is pinned until the user unpins it.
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

/** The pages moved under "More". */
export function readUnpinned(): ReadonlySet<SidebarPage> {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter(isPage) : []);
  } catch {
    return new Set();
  }
}

export function setPagePinned(page: SidebarPage, pinned: boolean): void {
  const unpinned = new Set(readUnpinned());
  if (pinned) unpinned.delete(page);
  else unpinned.add(page);
  try {
    if (unpinned.size === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(SIDEBAR_PAGES.map((p) => p.key).filter((k) => unpinned.has(k))));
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
