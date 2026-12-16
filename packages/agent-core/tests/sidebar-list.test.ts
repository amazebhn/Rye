/**
 * The sidebar's chat list (apps/web/src/utils/sidebarList.ts): boards are rows among the chats by their last activity,
 * notes slot in the same way, and Boards starts under "More" (utils/sidebarNav.ts).
 */
import { describe, expect, test } from "bun:test";
import type { BoardSummary } from "@rye/shared";
import { folderEntries, groupChats, sidebarBoards } from "../../../apps/web/src/utils/sidebarList";
import { unpinnedFrom } from "../../../apps/web/src/utils/sidebarNav";
import type { ChatRecord } from "../../../apps/web/src/utils/types";
import type { SidebarNote } from "../../../apps/web/src/utils/sidebarNotes";

const NOW = Date.UTC(2026, 11, 12, 15, 0);
const HOUR = 3_600_000;
const MIN_MS = 60_000;
const DAY = 24 * HOUR;

const chat = (id: string, ago: number, extra: Partial<ChatRecord> = {}): ChatRecord =>
  ({ id, title: id, messages: [], updatedAt: NOW - ago, ...extra }) as ChatRecord;
const board = (id: string, ago: number, chatId: string | null = null): BoardSummary => ({
  id,
  title: `Board ${id}`,
  createdAt: NOW - 40 * DAY,
  updatedAt: NOW - ago,
  revision: 1,
  cardCount: 0,
  chatId,
});
const note = (path: string, ago: number): SidebarNote => ({ path, name: path, title: path, at: NOW - ago });

const labels = (groups: ReturnType<typeof groupChats>) =>
  groups.map((g) => [g.label, g.items.map((e) => (e.kind === "chat" ? e.chat.id : e.kind === "note" ? `note:${e.note.path}` : `board:${e.board.board.id}`))]);

describe("boards in the sidebar's chat list", () => {
  test("a board's last activity is the later of its own change and its chat's", () => {
    const chats = [chat("bc1", 1 * HOUR, { boardId: "b1" }), chat("bc2", 5 * DAY, { boardId: "b2" })];
    const rows = sidebarBoards([board("b1", 3 * DAY, "bc1"), board("b2", 2 * HOUR, "bc2"), board("b3", 10 * DAY, null)], chats);
    expect(rows.map((r) => [r.board.id, NOW - r.at, r.chat?.id])).toEqual([
      ["b1", 1 * HOUR, "bc1"],
      ["b2", 2 * HOUR, "bc2"],
      ["b3", 10 * DAY, undefined],
    ]);
    // A chat the app hasn't listed yet: the board's own time, no marks.
    expect(sidebarBoards([board("b4", 4 * HOUR, "missing")], chats)[0]).toEqual({ board: board("b4", 4 * HOUR, "missing"), at: NOW - 4 * HOUR });
  });

  test("boards mix with chats and notes by time, in the same Today / Yesterday / … groups", () => {
    const chats = [chat("c1", 1 * HOUR), chat("c2", 6 * HOUR), chat("c3", 30 * HOUR), chat("c4", 20 * DAY)];
    const boards = sidebarBoards([board("b1", 3 * HOUR), board("b2", 26 * HOUR), board("b3", 40 * DAY)], []);
    const notes = [note("n1", 2 * HOUR)];
    expect(labels(groupChats(chats, notes, boards, NOW))).toEqual([
      ["Today", ["c1", "note:n1", "board:b1", "c2"]],
      ["Yesterday", ["board:b2", "c3"]],
      ["Previous 30 days", ["c4"]],
      ["Older", ["board:b3"]],
    ]);
  });

  test("a board older than every chat in its group goes last; a group of boards alone is still a group", () => {
    expect(labels(groupChats([chat("c1", 1 * HOUR)], [], sidebarBoards([board("b1", 20 * HOUR), board("b2", 3 * DAY)], []), NOW))).toEqual([
      ["Today", ["c1", "board:b1"]],
      ["Previous 7 days", ["board:b2"]],
    ]);
    expect(labels(groupChats([], [], [], NOW))).toEqual([]);
  });

  test("a folder's rows: its chats in order, its boards slotted in by last activity, no date groups", () => {
    const chats = [chat("c1", 1 * HOUR), chat("c2", 3 * DAY), chat("c3", 60 * DAY)];
    const boards = sidebarBoards([board("b1", 2 * HOUR), board("b2", 90 * DAY), board("b3", 30 * MIN_MS)], []);
    const ids = folderEntries(chats, boards).map((e) => (e.kind === "chat" ? e.chat.id : e.kind === "board" ? `board:${e.board.board.id}` : ""));
    expect(ids).toEqual(["board:b3", "c1", "board:b1", "c2", "c3", "board:b2"]);
    expect(folderEntries([], sidebarBoards([board("b1", HOUR)], [])).map((e) => e.kind)).toEqual(["board"]);
    expect(folderEntries(chats).map((e) => e.kind)).toEqual(["chat", "chat", "chat"]);
  });

  test("without boards or notes the grouping is what it was", () => {
    const chats = [chat("c1", 1 * HOUR), chat("c2", 30 * HOUR), chat("c3", 8 * DAY), chat("c4", 90 * DAY)];
    expect(labels(groupChats(chats, [], [], NOW))).toEqual([
      ["Today", ["c1"]],
      ["Yesterday", ["c2"]],
      ["Previous 30 days", ["c3"]],
      ["Older", ["c4"]],
    ]);
  });
});

describe("the sidebar's nav pages", () => {
  test("every page is pinned when nothing is stored; Boards is no page", () => {
    expect([...unpinnedFrom(null)]).toEqual([]);
    expect([...unpinnedFrom("not json")]).toEqual([]);
  });

  test("what the user stored wins; a stored \"boards\" from the day it was a page is ignored", () => {
    expect([...unpinnedFrom("[]")]).toEqual([]);
    expect([...unpinnedFrom('["memory"]')]).toEqual(["memory"]);
    expect([...unpinnedFrom('["boards","sops","nope"]')].sort()).toEqual(["sops"]);
  });
});
