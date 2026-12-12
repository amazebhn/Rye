import { useEffect, useState } from "react";
import { formatContextLink, noteName, type ContextLinkKind, type NoteSummary } from "@rye/shared";
import { fetchNotesTree } from "./notesApi";

/**
 * What "[[" in the composer can point the message at: the user's notes and their other chats (`@rye/shared`
 * links.ts writes the link). Both lists are asked for the first time "[[" is typed, never before, and again when
 * they are more than 30 seconds old, so a chat that never links anything fetches nothing.
 */

export interface LinkTarget {
  kind: ContextLinkKind;
  /** The note's path, or the chat's id. */
  target: string;
  /** What the pill shows: the note's file name, the chat's title. */
  label: string;
  /** A second line in the list: the note's folder, "Chat". */
  detail: string;
  /** A note's title (front matter or first heading) when it differs from its name: matched too, never shown. */
  title?: string;
  at: number;
}

export interface Targets {
  notes: LinkTarget[];
  chats: LinkTarget[];
  loaded: boolean;
  /**
   * There are notes to point at: the vault exists or holds notes. Before the first load it is what the last load in
   * this browser found (`VAULT_HINT`), so "/note" is offered (or not) from the first "/" without the menu changing
   * when the list arrives.
   */
  vault: boolean;
}

/** What the last load found about the vault, kept per browser; only a hint until the tree arrives. */
const VAULT_HINT = "rye.notes-vault";
function vaultHint(): boolean {
  try {
    return localStorage.getItem(VAULT_HINT) === "1";
  } catch {
    return false;
  }
}

let cache: Targets = { notes: [], chats: [], loaded: false, vault: typeof localStorage === "undefined" ? false : vaultHint() };
let fetchedAt = 0;
let inFlight: Promise<void> | null = null;
const listeners = new Set<() => void>();

interface ChatSummaryRow {
  id: string;
  title?: string;
  updatedAt?: number;
  kind?: string;
}

function load(): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const [tree, chats] = await Promise.all([
      fetchNotesTree().catch(() => null),
      fetch("/chat/history?summary=1").then((r) => (r.ok ? (r.json() as Promise<ChatSummaryRow[] | { chats?: ChatSummaryRow[] }>) : [])).catch(() => []),
    ]);
    const chatRows = Array.isArray(chats) ? chats : chats.chats ?? [];
    const notes = (tree?.notes ?? []).map((n: NoteSummary) => {
      const folder = n.path.includes("/") ? n.path.slice(0, n.path.lastIndexOf("/")) : "";
      const label = noteName(n.path);
      return { kind: "note" as const, target: n.path, label, detail: folder || "Note", ...(n.title && n.title !== label ? { title: n.title } : {}), at: n.mtime };
    });
    // A tree that failed to load says nothing about the vault: the hint stands.
    const vault = tree ? Boolean(tree.vault?.exists) || notes.length > 0 : cache.vault;
    if (tree) {
      try {
        localStorage.setItem(VAULT_HINT, vault ? "1" : "0");
      } catch {
        // Private mode: the hint is only for this page.
      }
    }
    cache = {
      notes,
      chats: chatRows
        .filter((c) => c.id && formatContextLink("chat", c.id, c.title ?? "") !== null)
        .map((c) => ({ kind: "chat" as const, target: c.id, label: c.title?.trim() || "Untitled chat", detail: c.kind === "code" ? "Code session" : "Chat", at: c.updatedAt ?? 0 })),
      loaded: true,
      vault,
    };
    fetchedAt = Date.now();
    for (const l of listeners) l();
  })().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** The notes and chats, asked for once `wanted` (and again when stale). */
export function useLinkTargets(wanted: boolean): Targets {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((t) => t + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  useEffect(() => {
    if (wanted && (!cache.loaded || Date.now() - fetchedAt > 30_000)) void load();
  }, [wanted]);
  return cache;
}

/** A chat's title as last listed (the pill shows its own label; this is for the card). */
export const linkTargetOf = (kind: ContextLinkKind, target: string): LinkTarget | undefined =>
  (kind === "note" ? cache.notes : cache.chats).find((t) => t.target === target);

/**
 * The notes and chats matching what follows "[[": every word of the query starts a word of the name (or, for a
 * note, of its path), newest first; with nothing typed, the newest. At most `limit`, notes and chats together,
 * each kind keeping at least a third of the rows when it has matches. `excludeChat`: the chat being written in, never
 * offered (its own history is already there).
 */
export function suggestLinkTargets(targets: Targets, query: string, limit = 8, excludeChat?: string): LinkTarget[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (t: LinkTarget) => {
    if (excludeChat && t.kind === "chat" && t.target === excludeChat) return false;
    if (words.length === 0) return true;
    const hay = `${t.label} ${t.kind === "note" ? `${t.target} ${t.title ?? ""}` : ""}`.toLowerCase();
    const starts = hay.split(/[\s/._-]+/).filter(Boolean);
    return words.every((w) => starts.some((s) => s.startsWith(w)) || hay.includes(w));
  };
  const newest = (a: LinkTarget, b: LinkTarget) => b.at - a.at;
  const notes = targets.notes.filter(matches).sort(newest);
  const chats = targets.chats.filter(matches).sort(newest);
  const keep = Math.ceil(limit / 3);
  const fromNotes = Math.min(notes.length, Math.max(keep, limit - chats.length));
  const fromChats = Math.min(chats.length, limit - fromNotes);
  return [...notes.slice(0, fromNotes), ...chats.slice(0, fromChats)];
}

/** "/chat …" and "/note …": one kind only, matched the same way (newest first, by name, or for a note its path or title). */
export function suggestLinkTargetsOf(targets: Targets, kind: ContextLinkKind, query: string, limit = 8, excludeChat?: string): LinkTarget[] {
  const only = kind === "note" ? { ...targets, chats: [] } : { ...targets, notes: [] };
  return suggestLinkTargets(only, query, limit, excludeChat);
}

/** The text "[[" turns into once a note or chat is chosen. */
export const linkText = (t: Pick<LinkTarget, "kind" | "target" | "label">): string | null => formatContextLink(t.kind, t.target, t.label);
