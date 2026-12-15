/**
 * A board's page (`/boards/<id>`, docs/design/board.md): the chat's own header across the board and its chat, the
 * board (Rye's own surface, loaded with BoardCanvas) or its Read view, and the board's chat docked in a column at the
 * right, which collapses. The chat is App's own conversation (MessageList and MessageInput, passed in as `chat`), never
 * a copy.
 *
 * - **The header is ChatHeader** (2026-12-15; the user: "The board header should be the same as chat just with the
 *   revision button"), given what App gives it on `/c/<id>` (`header`) and titled with the board's name. Its additions
 *   go through ChatHeader's slots: History (`actions`), the board's rows in its ⋯ menu under a "Board" heading (Rename
 *   board, which edits the title in place through `titleEditor`; Copy as Markdown; Delete board…), and on a phone
 *   History as a row there too.
 * - **On the board, floating** (Wren's chrome): Board / Read at the top left; the chat toggle is the dock's last
 *   button (BoardCanvas), and over Read the dock holds it alone. No seasonal decoration (`decorate={false}`).
 *
 * Narrower than `TABS_BELOW` the board, Read and the chat are one segmented control in a row under the header (a
 * phone: Read and Chat, since it has no canvas).
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Copy, History, Pencil, Trash2, Undo2, X } from "lucide-react";
import { boardMarkdown, cardLabel, cardRef, isAttachmentKind, isTextOnlyKind, type BoardCard, type BoardDetail, type BoardHistoryEntry } from "@rye/shared";
import CodeMenu, { MenuGroup } from "../code/CodeMenu";
import Modal, { ModalCancelButton } from "../shared/Modal";
import ChatHeader, { type ChatHeaderProps } from "../chat/ChatHeader";
import { openAttachment } from "./BoardCardView";
import { BoardChatButton } from "./BoardChatButton";
import type { BoardCanvasHandle } from "./BoardCanvas";
import {
  boardHistory,
  boardOps,
  deleteBoard,
  fetchBoard,
  followBoard,
  moveCards,
  renameBoard,
  restoreBoard,
  startBoardChat,
  undoBoard,
  type ClientOp,
} from "../../utils/boardsApi";
import { BOARD_HEADER_HEADING, BOARD_HEADER_LABELS, boardHeaderRows, pastedNote } from "./boardMenus";
import { readBoardView } from "./boardReading";
import { openAppPath, boardPath } from "../../utils/routes";
import { useIsMobile } from "../../utils/viewport";
import { focusComposerAtEnd } from "../../utils/focusComposer";
import { publish } from "../../utils/sync";
import { showBoardToast } from "./boardToast";
import { dismissTaskToast } from "../tasks/TaskToasts";
import { dropKind, dropLayout, dropRefusal, droppedSize, type DropItem } from "./boardDrop";
import { uploadAttachment } from "../../utils/attachments";
import "../../styles/board.css";

/** An image file's size in pixels (its card takes that shape), or null when the browser can't read it. */
async function imagePixels(file: File): Promise<{ width: number; height: number } | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const out = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    return out.width > 0 && out.height > 0 ? out : null;
  } catch {
    return null;
  }
}

const BoardCanvas = React.lazy(() => import("./BoardCanvas"));
const BoardRead = React.lazy(() => import("./BoardRead"));

/** Below this width of the page the board, Read and the chat are tabs instead of side by side. */
const TABS_BELOW = 900;
/** Whether a board's floating chat is open, per board (`rye.board-chat-open.<id>`; open until closed). */
const chatOpenKey = (boardId: string) => `rye.board-chat-open.${boardId}`;
const VIEW_KEY = "rye.board-view";

type View = "canvas" | "read";
type Pane = View | "chat";

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return (allowed as readonly string[]).includes(v ?? "") ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}
function readView(): View {
  try {
    return readBoardView(localStorage.getItem(VIEW_KEY));
  } catch {
    return "canvas";
  }
}
function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode: for this page only.
  }
}

const ago = (ms: number) => {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

/**
 * The board's chat's header, as App would give it on `/c/<id>`; the board adds its title, History, its ⋯ items and
 * the rename field.
 */
export type BoardChatHeader = Omit<ChatHeaderProps, "chatTitle" | "titleExtra" | "activeAgent" | "titleEditor" | "actions" | "menuItems" | "decorate">;

export interface BoardFrameProps {
  boardId: string;
  /** The board's chat on screen: App's conversation for `chatId`. */
  chat: React.ReactNode;
  header: BoardChatHeader;
  /** The board's chat id, once known (null: its chat was deleted). App shows that chat in the column. */
  onChat: (chatId: string | null, title: string) => void;
  /** Cards selected on the board: App keeps the chat's composer chips in step. */
  onSelectCards: (boardId: string, cards: BoardCard[]) => void;
  agentName: (id: string) => string | undefined;
}

interface EditState {
  card: BoardCard;
  title: string;
  body: string;
}

export default function BoardFrame({ boardId, chat, header, onChat, onSelectCards, agentName }: BoardFrameProps) {
  const isMobile = useIsMobile();
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<BoardCanvasHandle>(null);
  const [board, setBoard] = useState<BoardDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(false);
  // As tabs, the board opens on the view it was last left on (Board or Read).
  const [pane, setPane] = useState<Pane>(readView);
  const [view, setViewState] = useState<View>(readView);
  const [chatOpen, setChatOpen] = useState(() => readStored(chatOpenKey(boardId), ["1", "0"] as const, "1") === "1");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [editing, setEditing] = useState<EditState | null>(null);
  const [history, setHistory] = useState<BoardHistoryEntry[] | null>(null);
  /** A phone's History: a sheet opened from the title's menu. */
  const [historySheet, setHistorySheet] = useState(false);
  const versionRef = useRef(0);

  const setView = (v: View) => {
    setViewState(v);
    store(VIEW_KEY, v);
  };

  const load = useCallback(async () => {
    try {
      const next = await fetchBoard(boardId);
      versionRef.current = next.version;
      setBoard(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't load this board.");
    }
  }, [boardId]);

  useEffect(() => {
    setBoard(null);
    void load();
    return followBoard(
      boardId,
      (version) => {
        if (version !== versionRef.current) void load();
      },
      () => setError("This board was deleted."),
    );
  }, [boardId, load]);

  // App shows the board's chat in the column (and names it), and keeps the composer's card chips in step.
  useEffect(() => {
    if (board) onChat(board.chatId, board.title);
  }, [board?.chatId, board?.title]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < TABS_BELOW));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const tabs = narrow || isMobile;
  // A phone has no canvas: its board is the Read view.
  const shownView: View = isMobile ? "read" : view;
  const tabPane: Pane = isMobile && pane === "canvas" ? "read" : pane;
  const showBoard = !tabs || tabPane !== "chat";
  const showChat = tabs ? tabPane === "chat" : chatOpen;
  const bodyView: View = tabs && tabPane !== "chat" ? tabPane : shownView;

  const selectCards = useCallback(
    (ids: number[]) => {
      if (!board) return;
      onSelectCards(board.id, board.cards.filter((c) => ids.includes(c.id)));
    },
    [board, onSelectCards],
  );

  const after = (p: Promise<unknown>) => p.then(() => load()).catch((err) => showBoardToast("Couldn't change the board", undefined, { icon: "alert", detail: err instanceof Error ? err.message : undefined }));

  const onMove = useCallback(
    (moves: Array<{ card: number; x: number; y: number; w?: number; h?: number }>) => {
      void after(moveCards(boardId, moves.map((m) => ({ ...m, pinned: true }))));
    },
    [boardId], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const undo = useCallback(
    async (group?: string) => {
      try {
        const out = await undoBoard(boardId, group);
        await load();
        if (!out.group) showBoardToast("Nothing to undo", undefined, { icon: "alert", key: "board-undo" });
        else if (out.kept) showBoardToast(`Undone, except ${out.kept} card${out.kept === 1 ? "" : "s"} changed since`, undefined, { key: "board-undo" });
        if (history) setHistory(await boardHistory(boardId));
      } catch (err) {
        showBoardToast("Couldn't undo", undefined, { icon: "alert", detail: err instanceof Error ? err.message : undefined });
      }
    },
    [boardId, load, history],
  );

  const remove = useCallback(
    async (cards: BoardCard[]) => {
      try {
        const out = await boardOps(boardId, cards.map((c) => ({ op: "remove" as const, card: c.number })));
        await load();
        selectCards([]);
        const what = cards.length === 1 ? `${cardRef(cards[0].number)} ${cardLabel(cards[0])}` : `${cards.length} cards`;
        showBoardToast(`Removed ${what}`, { label: "Undo", run: () => void undo(out.group) }, { key: "board-removed", icon: "trash" });
      } catch (err) {
        showBoardToast("Couldn't remove it", undefined, { icon: "alert", detail: err instanceof Error ? err.message : undefined });
      }
    },
    [boardId, load, undo, selectCards],
  );

  const openEdit = useCallback((card: BoardCard) => {
    // An image or file has nothing to edit: it opens.
    if (isAttachmentKind(card.kind)) return openAttachment(card);
    setEditing({ card, title: card.title, body: card.body });
  }, []);

  /** A note or label is just its text (the title is optional); every other kind needs a title. */
  const isNote = (e: EditState) => isTextOnlyKind(e.card.kind);
  const canSave = (e: EditState) => (isNote(e) ? !!(e.title.trim() || e.body.trim()) : !!e.title.trim());

  async function saveEdit() {
    if (!editing || !canSave(editing)) return;
    const { card, title, body } = editing;
    setEditing(null);
    await after(boardOps(boardId, [{ op: "update", card: card.number, title: title.trim(), body }]));
  }

  /** A sticky note typed in place (BoardCanvas): saved, then the board read again before the canvas goes on. */
  const saveNote = useCallback(
    async (list: ClientOp[], group?: string) => {
      try {
        const out = await boardOps(boardId, list, group);
        await load();
        return out;
      } catch (err) {
        showBoardToast("Couldn't save the note", undefined, { icon: "alert", key: "board-note", detail: err instanceof Error ? err.message : undefined });
        throw err;
      }
    },
    [boardId, load],
  );

  // ── The board's context menus (BoardCanvas, BoardRead) ──

  /** "Ask about this": the cards are the selection, so the composer's chips; show the chat and put the cursor in it. */
  const ask = useCallback(
    (cards: BoardCard[]) => {
      selectCards(cards.map((c) => c.id));
      if (tabs) setPane("chat");
      else if (!chatOpen) {
        setChatOpen(true);
        store(chatOpenKey(boardId), "1");
      }
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const input = rootRef.current?.querySelector<HTMLElement>(".board-chat .chat-input");
        if (!input) return;
        input.focus({ preventScroll: true });
        const sel = window.getSelection();
        if (!sel) return;
        const range = document.createRange();
        range.selectNodeContents(input);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }));
    },
    [selectCards, tabs, chatOpen],
  );

  const pasteAt = useCallback(
    (text: string, at: { x: number; y: number }) => {
      const note = pastedNote(text);
      if (note) void after(boardOps(boardId, [{ op: "add", kind: "note", title: note.title, body: note.body, at }]));
    },
    [boardId], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /**
   * Something dropped or pasted on the board: a link card for an address or a chat, note or task from Rye, or each
   * file uploaded as a chat attachment, then every card that uploaded added in one change (one undo), laid out from
   * `at`. A file that can't be added (too large, a kind the attachments store refuses) is a notice and nothing else.
   */
  const dropAt = useCallback(
    (item: DropItem<File>, at: { x: number; y: number }) => {
      if (item.kind !== "files") {
        const [spot] = dropLayout(at, [droppedSize("link")]);
        void after(boardOps(boardId, [{ op: "add", kind: "link", title: "", data: { link: item.target }, at: spot }]));
        return;
      }
      void (async () => {
        const problems: string[] = [];
        const files = item.files.filter((f) => {
          const why = dropRefusal(f);
          if (why) problems.push(why);
          return !why;
        });
        const key = `board-upload-${Date.now()}`;
        if (files.length) showBoardToast(files.length === 1 ? `Adding ${files[0].name}…` : `Adding ${files.length} files…`, undefined, { key });
        const uploaded = await Promise.all(
          files.map(async (file) => {
            try {
              const [ref, px] = await Promise.all([uploadAttachment(file), dropKind(file) === "image" ? imagePixels(file) : Promise.resolve(null)]);
              return { ref, px };
            } catch (err) {
              const why = err instanceof Error ? err.message : "the upload failed";
              // The server's reason usually names the file already.
              problems.push(why.includes(file.name) ? why : `${file.name}: ${why}`);
              return null;
            }
          }),
        );
        dismissTaskToast(key);
        const done = uploaded.filter((u): u is NonNullable<typeof u> => !!u);
        if (done.length) {
          const kinds = done.map((u) => (u.ref.kind === "image" ? "image" : "file") as "image" | "file");
          const spots = dropLayout(at, done.map((u, i) => droppedSize(kinds[i], u.px)));
          const ops: ClientOp[] = done.map((u, i) => ({
            op: "add",
            kind: kinds[i],
            title: "",
            at: spots[i],
            data: { attachment: { id: u.ref.id, name: u.ref.name, mime: u.ref.mime, kind: u.ref.kind, size: u.ref.size, ...(u.px ? { width: u.px.width, height: u.px.height } : {}) } },
          }));
          await after(boardOps(boardId, ops));
        }
        if (problems.length) {
          showBoardToast(problems.length === 1 ? "Couldn't add a file" : `Couldn't add ${problems.length} files`, undefined, { icon: "alert", detail: problems.join(" ") });
        }
      })();
    },
    [boardId], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const pin = useCallback(
    (cards: BoardCard[], pinned: boolean) => {
      if (!cards.length) return;
      void after(moveCards(boardId, cards.map((c) => (pinned ? { card: c.id, x: c.x, y: c.y, pinned: true } : { card: c.id, pinned: false }))));
    },
    [boardId], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const ops = useCallback(
    (list: ClientOp[]) => {
      if (list.length) void after(boardOps(boardId, list));
    },
    [boardId], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /** "Show on board" (the Read view): the canvas, panned to the card, selected. */
  const showOnBoard = useCallback((card: BoardCard) => {
    setView("canvas");
    if (tabs) setPane("canvas");
    const go = (tries: number) => {
      if (canvasRef.current) canvasRef.current.focusCard(card.id);
      else if (tries > 0) window.setTimeout(() => go(tries - 1), 60);
    };
    window.setTimeout(() => go(20), 30);
  }, [tabs]); // eslint-disable-line react-hooks/exhaustive-deps

  async function rename(title: string) {
    setRenaming(null);
    if (!board || !title.trim() || title.trim() === board.title) return;
    await after(renameBoard(boardId, title.trim()));
    publish({ kind: "changed", topic: "boards" });
  }

  async function removeBoard() {
    if (!board) return;
    await deleteBoard(board.id);
    openAppPath("/");
    showBoardToast(`Deleted "${board.title}". Its chat stays in your chats.`, {
      label: "Undo",
      run: () => void restoreBoard(board.id).then(() => openAppPath(boardPath(board.id))),
    });
  }

  async function newChat() {
    try {
      await startBoardChat(boardId);
      await load();
      // The button just clicked is gone: the caret goes in the new chat's composer once it is drawn.
      if (!isMobile) focusComposerAtEnd(20);
    } catch (err) {
      showBoardToast("Couldn't start a chat", undefined, { icon: "alert", detail: err instanceof Error ? err.message : undefined });
    }
  }

  const toggleChat = () => {
    setChatOpen(!chatOpen);
    store(chatOpenKey(boardId), chatOpen ? "0" : "1");
  };

  /** The chat toggle, the dock's last button (over Read, the dock's only one). */
  const chatToggle = { open: chatOpen, onToggle: toggleChat };

  /** The ⋯ menu's Find in chat: the chat's find bar is in its column, so the column is shown first. */
  const findInChat = () => {
    if (tabs) setPane("chat");
    else if (!chatOpen) toggleChat();
    window.setTimeout(() => header.onFind?.(), 30);
  };

  // The segmented control: Board / Read floating on the board beside the chat, Board / Read / Chat (Read / Chat on a
  // phone) as tabs under the header.
  const choices: Array<{ id: Pane; label: string }> = tabs
    ? [...(isMobile ? [] : [{ id: "canvas" as const, label: "Board" }]), { id: "read", label: "Read" }, { id: "chat", label: "Chat" }]
    : [{ id: "canvas", label: "Board" }, { id: "read", label: "Read" }];
  const current: Pane = tabs ? tabPane : shownView;
  const choose = (p: Pane) => {
    if (tabs) setPane(p);
    if (p !== "chat") setView(p);
  };

  const markdown = useMemo(() => (board ? boardMarkdown(board) : ""), [board]);

  /** The history's rows: in the History menu (desktop) and its sheet (a phone). */
  const historyRows = (close: () => void) => (
    <>
      {history === null && <div className="board-history-empty">Loading…</div>}
      {history?.length === 0 && <div className="board-history-empty">Nothing has changed yet.</div>}
      {history?.map((h) => (
        <div key={h.group} className={`board-history-row${h.undone ? " is-undone" : ""}`}>
          <span className="board-history-text">
            <span className="board-history-summary">{h.summary}</span>
            <span className="board-history-meta">{h.actor === "user" ? "You" : h.actor === "rye" ? "Rye" : agentName(h.actor) ?? "An agent"} · {ago(h.at)}{h.undone ? " · undone" : ""}</span>
          </span>
          {!h.undone && !h.group.startsWith("undo:") && (
            <button type="button" role="menuitem" className="board-history-undo" onClick={() => { close(); void undo(h.group); }} title="Undo this change">
              <Undo2 size={13} aria-hidden="true" /> Undo
            </button>
          )}
        </div>
      ))}
    </>
  );

  return (
    <div ref={rootRef} className={`board-page${tabs ? " is-tabbed" : ""}${showChat && !tabs ? " has-chat" : ""}`}>
      {/* The chat's own header (as on `/c/<id>`), titled with the board's name, plus History and the board's ⋯ rows. */}
      <ChatHeader
        {...header}
        chatTitle={board?.title ?? (error ? "Board" : "")}
        onFind={header.onFind ? findInChat : undefined}
        // No holiday decoration on a board (the user; the pet's hat is the companion's own and stays).
        decorate={false}
        titleEditor={
          renaming !== null ? (
            <input
              className="board-head-rename"
              value={renaming}
              autoFocus
              aria-label="Board name (Enter saves, Escape cancels)"
              onChange={(e) => setRenaming(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={() => void rename(renaming)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void rename(renaming);
                if (e.key === "Escape") setRenaming(null);
              }}
            />
          ) : undefined
        }
        actions={
          // On a phone History is a row of the ⋯ menu instead, so the header is a chat's.
          !isMobile && (
            <CodeMenu
              label="Board history"
              title="History"
              trigger={<History size={16} aria-hidden="true" />}
              rootClassName="board-history-btn"
              triggerClassName="chat-header-db-btn"
              menuClassName="board-history-menu"
              align="right"
              onOpenChange={(open) => {
                if (open) void boardHistory(boardId).then(setHistory).catch(() => setHistory([]));
              }}
            >
              {(close) => (
                <div className="board-history">
                  <div className="board-history-head">History</div>
                  {historyRows(close)}
                </div>
              )}
            </CodeMenu>
          )
        }
        menuItems={(close) => (
          <>
            <div className="sidebar-dropdown-separator" role="separator" />
            <MenuGroup label={BOARD_HEADER_HEADING}>
              {boardHeaderRows(isMobile).map((row) => {
                const Icon = { rename: Pencil, copy: Copy, history: History, delete: Trash2 }[row];
                const run = {
                  rename: () => board && setRenaming(board.title),
                  copy: () => board && void navigator.clipboard?.writeText(markdown),
                  history: () => {
                    setHistory(null);
                    setHistorySheet(true);
                    void boardHistory(boardId).then(setHistory).catch(() => setHistory([]));
                  },
                  delete: () => void removeBoard(),
                }[row];
                return (
                  <button
                    key={row}
                    type="button"
                    role="menuitem"
                    className={`sidebar-dropdown-item${row === "delete" ? " code-menu-danger" : ""}`}
                    disabled={!board && row !== "history"}
                    onClick={() => {
                      close();
                      run();
                    }}
                  >
                    <Icon size={17} aria-hidden="true" /> <span>{BOARD_HEADER_LABELS[row]}</span>
                  </button>
                );
              })}
            </MenuGroup>
          </>
        )}
      />
      {tabs && (
        // Narrow: the board, Read and the chat one at a time, chosen in a row under the header (a phone: Read, Chat).
        <div className="board-tabs-row">
          <div className="sop-diff-tabs board-view-tabs" role="tablist" aria-label="Show">
            {choices.map((c) => (
              <button key={c.id} type="button" role="tab" aria-selected={current === c.id} className={`sop-diff-tab${current === c.id ? " active" : ""}`} onClick={() => choose(c.id)}>
                {c.label}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="board-row">
        <div className="board-main" hidden={!showBoard}>
          <div className={`board-body${tabs ? "" : " has-floats"}`}>
            {!tabs && (
              <>
                {/* Wren's pill, floating on the board: what it shows, at the top left. */}
                <div className="board-float board-float--view board-glass" role="tablist" aria-label="Show">
                  {choices.map((c) => (
                    <button key={c.id} type="button" role="tab" aria-selected={current === c.id} className={`board-pill${current === c.id ? " is-on" : ""}`} onClick={() => choose(c.id)}>
                      {c.label}
                    </button>
                  ))}
                </div>
                {/* Read has no canvas and so no dock: the dock's chat toggle alone, where the dock would be. */}
                {shownView === "read" && (
                  <div className="board-dock board-dock--read board-glass" role="toolbar" aria-label="Board">
                    <BoardChatButton chat={chatToggle} />
                  </div>
                )}
              </>
            )}
            {error && !board ? (
              <div className="board-empty">
                <p>{error}</p>
              </div>
            ) : !board ? (
              <div className="board-empty" aria-busy="true" />
            ) : bodyView === "read" ? (
              <React.Suspense fallback={<div className="board-empty" aria-busy="true" />}>
                <BoardRead
                  board={board}
                  agentName={agentName}
                  onEdit={openEdit}
                  onSelect={(c) => selectCards([c.id])}
                  onShow={!isMobile ? showOnBoard : undefined}
                  onOps={ops}
                  onAsk={ask}
                  onPin={pin}
                  onRemove={(cards) => void remove(cards)}
                />
              </React.Suspense>
            ) : (
              <>
                <React.Suspense fallback={<div className="board-empty" aria-busy="true" />}>
                  <BoardCanvas
                    ref={canvasRef}
                    board={board}
                    agentName={agentName}
                    onMove={onMove}
                    onSelect={selectCards}
                    onEdit={openEdit}
                    onRemove={(cards) => void remove(cards)}
                    onUndo={() => void undo()}
                    onAsk={ask}
                    onPasteAt={pasteAt}
                    onDropItems={dropAt}
                    onSaveNote={saveNote}
                    onPin={pin}
                    onOps={ops}
                    chat={tabs ? undefined : chatToggle}
                  />
                </React.Suspense>
                {board.cards.length === 0 && (
                  <div className="board-blank">
                    <p className="board-blank-title">An empty board</p>
                    <p>Ask in the chat beside it, pin a result from any chat, or double-click to add a note.</p>
                  </div>
                )}
                {/* Paper gets the board in reading order (as Copy as Markdown has it), never the surface. */}
                <div className="board-print md-body" aria-hidden="true">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdown}</ReactMarkdown>
                </div>
              </>
            )}
          </div>
        </div>
        {/*
          * Beside the board (not tabbed) the chat floats over it (2026-12-15; the user: "just have the chat floating
          * panel"), so opening and closing it never resizes the board. Only ✕ or the dock's button closes it: the user
          * works on the board with it open.
          */}
        <aside className={`board-chat${tabs ? "" : " is-floating"}`} hidden={!showChat} aria-label="The board's chat">
          {!tabs && (
            <div className="board-chat-head">
              <span className="board-chat-head-title">Chat</span>
              <button type="button" className="board-chat-close" onClick={toggleChat} title="Hide the chat" aria-label="Hide the chat">
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          )}
          {board && !board.chatId ? (
            <div className="board-empty">
              <p>This board's chat was deleted.</p>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => void newChat()}>Start a new chat</button>
            </div>
          ) : (
            chat
          )}
        </aside>
      </div>
      {historySheet && (
        <Modal title="History" onClose={() => setHistorySheet(false)} className="modal--compact board-history-sheet">
          <div className="board-history">{historyRows(() => setHistorySheet(false))}</div>
        </Modal>
      )}
      {editing && (
        <Modal
          title={`Edit ${cardRef(editing.card.number)}`}
          onClose={() => setEditing(null)}
          guardDismiss={editing.title !== editing.card.title || editing.body !== editing.card.body}
          footer={
            <>
              <ModalCancelButton />
              <button type="button" className="btn btn--primary btn--sm" disabled={!canSave(editing)} onClick={() => void saveEdit()}>
                Save
              </button>
            </>
          }
        >
          <form className="board-edit" onSubmit={(e) => { e.preventDefault(); void saveEdit(); }}>
            {/* A note is just its text: the title shows only for a note that already has one. */}
            {(!isNote(editing) || !!editing.card.title) && (
              <label className="board-edit-label">
                Title {isNote(editing) && <span className="board-edit-hint">Optional</span>}
                <input className="board-edit-input" autoFocus value={editing.title} maxLength={200} onChange={(e) => setEditing({ ...editing, title: e.target.value })} />
              </label>
            )}
            <label className="board-edit-label">
              Text <span className="board-edit-hint">Markdown</span>
              <textarea className="board-edit-input board-edit-body" rows={8} autoFocus={isNote(editing) && !editing.card.title} value={editing.body} onChange={(e) => setEditing({ ...editing, body: e.target.value })} />
            </label>
          </form>
        </Modal>
      )}
    </div>
  );
}
