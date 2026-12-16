/**
 * Boards on the web (docs/design/board.md; server: packages/agent-core/src/boards/). One list per tab, refreshed by
 * the `boards` sync topic, and a board's page follows `/boards/<id>/events`. The sidebar lists every board among the
 * chats (`utils/sidebarList.ts`), so the list is fetched when the app opens (an empty list until a board exists: the
 * server answers it without creating `board.db`).
 */

import { useCallback, useEffect, useState } from "react";
import type { BoardCard, BoardDetail, BoardHistoryEntry, BoardSummary } from "@rye/shared";
import { publish, useSyncRefresh } from "./sync";

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body;
}

const post = (path: string, body: unknown = {}, method = "POST") =>
  fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

// ── The list ───────────────────────────────────────────────────────────────

let listCache: BoardSummary[] | null = null;
const listeners = new Set<(boards: BoardSummary[] | null) => void>();

export async function reloadBoards(): Promise<BoardSummary[]> {
  const res = await fetch("/boards/");
  const { boards } = await json<{ boards: BoardSummary[] }>(res);
  listCache = boards;
  for (const fn of listeners) fn(boards);
  return boards;
}

/** Every board, newest first (null while the first fetch is out). */
export function useBoards(): { boards: BoardSummary[] | null; reload: () => void } {
  const [boards, setBoards] = useState<BoardSummary[] | null>(listCache);
  useEffect(() => {
    listeners.add(setBoards);
    if (listCache === null) void reloadBoards().catch(() => setBoards([]));
    return () => {
      listeners.delete(setBoards);
    };
  }, []);
  const reload = useCallback(() => void reloadBoards().catch(() => {}), []);
  useSyncRefresh("boards", reload);
  return { boards, reload };
}

export async function createBoard(title?: string): Promise<BoardDetail> {
  const board = await json<BoardDetail>(await post("/boards/", title ? { title } : {}));
  void reloadBoards().catch(() => {});
  // The board's chat is new: other tabs (and this one's list) read it.
  publish({ kind: "changed", topic: "chats" });
  return board;
}

export async function renameBoard(id: string, title: string): Promise<BoardDetail> {
  return json<BoardDetail>(await post(`/boards/${id}`, { title }, "PATCH"));
}

export async function deleteBoard(id: string): Promise<{ chatIds: string[] }> {
  const out = await json<{ chatIds: string[] }>(await fetch(`/boards/${id}`, { method: "DELETE" }));
  void reloadBoards().catch(() => {});
  publish({ kind: "changed", topic: "chats" });
  return out;
}

export async function restoreBoard(id: string): Promise<BoardDetail> {
  const out = await json<BoardDetail>(await post(`/boards/${id}/restore`));
  void reloadBoards().catch(() => {});
  publish({ kind: "changed", topic: "chats" });
  return out;
}

/**
 * Files a board in a chat folder, or unfiles it (null): the board's own field on the server, never its chat's. The
 * list is read again (and other tabs told, by the `boards` topic every write to /boards/ publishes).
 */
export async function setBoardFolder(id: string, folderId: string | null): Promise<void> {
  await json(await post(`/boards/${id}/folder`, { folder_id: folderId }));
  await reloadBoards().catch(() => []);
}

// ── One board ──────────────────────────────────────────────────────────────

export const fetchBoard = async (id: string) => json<BoardDetail>(await fetch(`/boards/${id}`));

export interface OpResult {
  group: string;
  added: BoardCard[];
  moved: Array<{ id: number; x: number; y: number }>;
  version: number;
}

export type ClientOp =
  | { op: "add"; kind: BoardCard["kind"]; title: string; body?: string; mark?: BoardCard["mark"]; at?: { x: number; y: number }; data?: BoardCard["data"]; links?: Array<{ to: string | number; kind: string; label?: string }>; color?: string }
  | { op: "update"; card: number; title?: string; body?: string; mark?: BoardCard["mark"]; color?: string }
  | { op: "remove"; card: number }
  | { op: "link"; from: number; to: number; kind: string; label?: string }
  | { op: "unlink"; from: number; to: number }
  // The user's drawn arrows: an end is a card (by number) or a point on the board (boardTools.ts makes these).
  | { op: "arrow"; from: ArrowEndOp; to: ArrowEndOp; kind?: string; label?: string }
  | { op: "arrow-end"; arrow: number; end: "from" | "to"; to: ArrowEndOp; kind?: string }
  /** An arrow's or link's label, by its id ("" takes it off). */
  | { op: "label"; arrow: number; label: string }
  | { op: "arrow-move"; arrow: number; dx: number; dy: number }
  | { op: "arrow-remove"; arrow: number }
  // Stacks: cards piled onto one (on top of it), or taken out (one card dragged out of the fan goes to `at`).
  | { op: "stack"; cards: number[]; onto: number }
  | { op: "unstack"; cards: number[]; at?: { x: number; y: number } }
  /** The stack `card` is in renamed ("" for its default name). */
  | { op: "stack-name"; card: number; name: string }
  /** `card` moved to `index` among its stack's cards (0 is the cover, drawn on the pile). */
  | { op: "stack-order"; card: number; index: number };

/** An arrow's end as the server takes it: a card's number, or a point on the board. */
export type ArrowEndOp = { card: number } | { x: number; y: number };

/**
 * One undoable group. `group` joins an editing session's earlier save (a sticky note typed in place) while it is
 * still the user's latest change; the answer's `group` is the one this save went into.
 */
export async function boardOps(id: string, ops: ClientOp[], group?: string): Promise<OpResult> {
  return json<OpResult>(await post(`/boards/${id}/ops`, group ? { ops, group } : { ops }));
}

export async function moveCards(id: string, moves: Array<{ card: number; x?: number; y?: number; w?: number; h?: number; pinned?: boolean }>): Promise<OpResult> {
  return json<OpResult>(await post(`/boards/${id}/move`, { moves }));
}

export async function undoBoard(id: string, group?: string): Promise<{ group: string | null; restored: number; kept: number }> {
  return json(await post(`/boards/${id}/undo`, group ? { group } : {}));
}

export async function boardHistory(id: string): Promise<BoardHistoryEntry[]> {
  return (await json<{ history: BoardHistoryEntry[] }>(await fetch(`/boards/${id}/history`))).history;
}

export async function startBoardChat(id: string): Promise<BoardDetail> {
  const out = await json<BoardDetail>(await post(`/boards/${id}/chat`));
  publish({ kind: "changed", topic: "chats" });
  return out;
}

/** Pins a stored result (by id, from a chat's session) or a card made here (a reply's table, chart or selection). */
export async function pinToBoard(
  id: string,
  what: { resultId: string; sessionId: string; chatId?: string; messageIndex?: number } | { card: { kind: BoardCard["kind"]; title: string; body?: string; data?: BoardCard["data"] }; chatId?: string; chatTitle?: string; messageIndex?: number },
): Promise<OpResult> {
  return json<OpResult>(await post(`/boards/${id}/pin`, what));
}

/**
 * Follows one board's changes: `onChange` with the new version when something changed (by anyone).
 *
 * **Only while the tab is visible** (the blank board, 2026-12-16): an event stream holds one of the few connections
 * a browser allows per site across all its tabs (6 over HTTP/1.1, which the dev server's proxy speaks), so a few tabs
 * left on boards used every one, and the next board opened (or the next tab's page) waited for a free connection with
 * nothing on screen until a reload let go of that tab's own. A hidden tab closes its stream; shown again, it reopens
 * it and calls `onResume` (the page reads the board, since nothing was announced meanwhile).
 */
export function followBoard(id: string, onChange: (version: number) => void, onDeleted: () => void, onResume?: () => void): () => void {
  let source: EventSource | null = null;
  let closed = false;
  let retry: number | undefined;
  let failed = false;
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  const stop = () => {
    window.clearTimeout(retry);
    retry = undefined;
    source?.close();
    source = null;
  };
  const onVisibility = () => {
    if (closed) return;
    if (hidden()) stop();
    else if (!source && retry === undefined) {
      open();
      onResume?.();
    }
  };
  const open = () => {
    retry = undefined;
    if (closed || hidden()) return;
    source = new EventSource(`/boards/${id}/events`);
    // Back after an error (the server restarted, `bun --watch`): what changed meanwhile wasn't announced either.
    source.onopen = () => {
      if (!failed) return;
      failed = false;
      onResume?.();
    };
    source.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data as string) as { type: string; version?: number };
        if (event.type === "changed" && typeof event.version === "number") onChange(event.version);
        else if (event.type === "deleted") onDeleted();
      } catch {
        // A frame that isn't ours.
      }
    };
    source.onerror = () => {
      failed = true;
      source?.close();
      source = null;
      if (!closed) retry = window.setTimeout(open, 3_000);
    };
  };
  open();
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    closed = true;
    document.removeEventListener("visibilitychange", onVisibility);
    stop();
  };
}
