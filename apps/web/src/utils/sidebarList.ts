/**
 * The sidebar's unfiled list: chats, recent notes (when mixed in, Settings → General → Sidebar) and boards, grouped
 * Today / Yesterday / Previous 7 days / Previous 30 days / Older. Plain, so it is tested
 * (packages/agent-core/tests/sidebar-list.test.ts).
 *
 * Boards are rows of the list like chats (the user: "I want boards to be sidebar items like chat and notes not a
 * section"), by their last activity: the later of the board's own change and its chat's. A board's chat is not listed
 * itself (it lives on its board's page), so its row stands for both.
 */

import type { BoardSummary } from "@rye/shared";
import type { ChatRecord } from "./types";
import type { SidebarNote } from "./sidebarNotes";

export interface SidebarBoard {
  board: BoardSummary;
  /** The board's chat from the app's chat list, for its marks (running, waiting, unread); absent until it is listed. */
  chat?: ChatRecord;
  /** Its last activity: the board's own update or its chat's, whichever is later. */
  at: number;
}

export type SidebarListEntry =
  | { kind: "chat"; chat: ChatRecord; at: number }
  | { kind: "note"; note: SidebarNote; at: number }
  | { kind: "board"; board: SidebarBoard; at: number };

export interface SidebarListGroup {
  label: string;
  items: SidebarListEntry[];
}

/** Each board with its chat (from `chats`, which holds the boards' chats) and its last activity. */
export function sidebarBoards(boards: readonly BoardSummary[], chats: readonly ChatRecord[]): SidebarBoard[] {
  const byId = new Map(chats.map((c) => [c.id, c]));
  return boards.map((board) => {
    const chat = board.chatId ? byId.get(board.chatId) : undefined;
    return { board, ...(chat ? { chat } : {}), at: Math.max(board.updatedAt ?? 0, chat?.updatedAt ?? 0) };
  });
}

const DAY = 86_400_000;

/**
 * Groups chats by time bucket, then slots notes and boards in by their time. Within a bucket chats keep their order
 * (the list's own, newest first) and each note or board goes before the first entry older than it.
 */
export function groupChats(
  chats: readonly ChatRecord[],
  notes: readonly SidebarNote[] = [],
  boards: readonly SidebarBoard[] = [],
  now = Date.now(),
): SidebarListGroup[] {
  const groups: SidebarListGroup[] = [
    { label: "Today", items: [] },
    { label: "Yesterday", items: [] },
    { label: "Previous 7 days", items: [] },
    { label: "Previous 30 days", items: [] },
    { label: "Older", items: [] },
  ];
  const bucket = (at: number) => {
    const age = now - at;
    return age < DAY ? 0 : age < 2 * DAY ? 1 : age < 7 * DAY ? 2 : age < 30 * DAY ? 3 : 4;
  };
  for (const chat of chats) groups[bucket(chat.updatedAt ?? 0)].items.push({ kind: "chat", chat, at: chat.updatedAt ?? 0 });
  for (const note of notes) slot(groups[bucket(note.at)].items, { kind: "note", note, at: note.at });
  for (const board of boards) slot(groups[bucket(board.at)].items, { kind: "board", board, at: board.at });
  return groups.filter((g) => g.items.length > 0);
}

/** Puts `entry` before the first item older than it (items newest first; a tie goes after). */
function slot(items: SidebarListEntry[], entry: SidebarListEntry): void {
  const before = items.findIndex((e) => e.at < entry.at);
  items.splice(before === -1 ? items.length : before, 0, entry);
}

/**
 * A chat folder's rows: its chats in their order (the list's own, newest first) with its boards slotted in by their
 * last activity, by the same rule as the unfiled list, without the date groups (a folder has none).
 */
export function folderEntries(chats: readonly ChatRecord[], boards: readonly SidebarBoard[] = []): SidebarListEntry[] {
  const items: SidebarListEntry[] = chats.map((chat) => ({ kind: "chat", chat, at: chat.updatedAt ?? 0 }));
  for (const board of boards) slot(items, { kind: "board", board, at: board.at });
  return items;
}
