/**
 * Notes in the main sidebar (Settings → General → Sidebar), per browser: off (the default), mixed in with the chats
 * by time, or a section of their own. The user asked for notes to be openable from the sidebar "mixed in with chats",
 * with a setting "to have combine or separate".
 *
 * Which notes: the ones worked on lately, by when the file last changed (here, in Obsidian, anywhere); in the separate
 * section also by when it was last opened in this browser. Mixed in with the chats, a note only counts once something
 * is written in it, so opening a note never adds it there. The last 30 days, at most 20. Nothing is fetched while it's off, so a Rye
 * that doesn't use notes never touches the vault.
 */

import { useCallback, useEffect, useState } from "react";
import { noteName } from "@rye/shared";
import { fetchNotesTree, subscribeNotesEvents } from "./notesApi";
import { useSyncRefresh } from "./sync";

export type SidebarNotesMode = "off" | "mixed" | "separate";

/** `short` is the segmented control's label in Settings → General → Sidebar; `name` its tooltip. */
export const SIDEBAR_NOTES_CHOICES: Array<{ key: SidebarNotesMode; name: string; short: string }> = [
  { key: "off", name: "Off", short: "Off" },
  { key: "mixed", name: "Mixed with chats", short: "Mixed" },
  { key: "separate", name: "Separate section", short: "Separate" },
];

const MODE_KEY = "rye-sidebar-notes";
const OPENED_KEY = "rye-notes-opened";
const CHANGED = "rye-sidebar-notes-changed";
const WINDOW_MS = 30 * 86_400_000;
const MAX_NOTES = 20;

export interface SidebarNote {
  path: string;
  /** The file's name without `.md`: what the row shows, as the Notes tree does. */
  name: string;
  /** Front matter `title`, else the first heading, else the file name: the row's tooltip when it differs. */
  title: string;
  /** When it was last worked on: when the file changed, or (in its own section) when it was opened here, whichever is later. */
  at: number;
}

export function readSidebarNotesMode(): SidebarNotesMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    return v === "mixed" || v === "separate" ? v : "off";
  } catch {
    return "off";
  }
}

export function setSidebarNotesMode(mode: SidebarNotesMode): void {
  try {
    if (mode === "off") localStorage.removeItem(MODE_KEY);
    else localStorage.setItem(MODE_KEY, mode);
  } catch {
    // Private mode: the change lasts for this page only.
  }
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: mode }));
}

export function useSidebarNotesMode(): SidebarNotesMode {
  const [mode, setMode] = useState(readSidebarNotesMode);
  useEffect(() => {
    const here = (e: Event) => setMode((e as CustomEvent<SidebarNotesMode>).detail);
    const elsewhere = (e: StorageEvent) => {
      if (e.key === MODE_KEY || e.key === null) setMode(readSidebarNotesMode());
    };
    window.addEventListener(CHANGED, here);
    window.addEventListener("storage", elsewhere);
    return () => {
      window.removeEventListener(CHANGED, here);
      window.removeEventListener("storage", elsewhere);
    };
  }, []);
  return mode;
}

function readOpened(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(OPENED_KEY) ?? "{}") as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** Records that a note was opened here, so it counts as recent work even if it wasn't edited. */
export function markNoteOpened(path: string, now = Date.now()): void {
  const opened = readOpened();
  opened[path] = now;
  // Only what can still count as recent is kept.
  for (const [p, t] of Object.entries(opened)) if (now - t > WINDOW_MS) delete opened[p];
  try {
    localStorage.setItem(OPENED_KEY, JSON.stringify(opened));
  } catch {
    // Private mode: forgotten with the page.
  }
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: readSidebarNotesMode() }));
}

/** The notes worked on lately, newest first; [] while the setting is off. */
export function useSidebarNotes(mode: SidebarNotesMode): SidebarNote[] {
  const [notes, setNotes] = useState<SidebarNote[]>([]);
  const enabled = mode !== "off";

  const load = useCallback(() => {
    if (!enabled) return;
    fetchNotesTree()
      .then((tree) => {
        // Mixed in with the chats, only notes that were written in count (an empty new note doesn't), so reading
        // a note never puts it among the chats (the user: "so it doesn't pollute"). Its own section also lists notes opened lately.
        const opened = mode === "separate" ? readOpened() : {};
        const now = Date.now();
        const recent = tree.notes
          .filter((n) => mode === "separate" || n.size > 0)
          .map((n) => ({ path: n.path, name: noteName(n.path), title: n.title, at: Math.max(n.mtime, opened[n.path] ?? 0) }))
          .filter((n) => now - n.at <= WINDOW_MS)
          .sort((a, b) => b.at - a.at)
          .slice(0, MAX_NOTES);
        setNotes(recent);
      })
      .catch(() => {
        // No notes server (or vault) yet: nothing to show.
      });
  }, [enabled, mode]);

  useEffect(() => {
    if (!enabled) {
      setNotes([]);
      return;
    }
    load();
    // A note changed anywhere (this tab, another, Obsidian) or was opened here.
    const unsubscribe = subscribeNotesEvents(() => load(), load);
    const opened = () => load();
    window.addEventListener(CHANGED, opened);
    return () => {
      unsubscribe();
      window.removeEventListener(CHANGED, opened);
    };
  }, [enabled, load]);
  useSyncRefresh("notes", load);
  return notes;
}
