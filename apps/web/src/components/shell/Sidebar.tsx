import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  PenLine,
  PanelLeftClose,
  BookOpen,
  Home,
  Kanban,
  Brain,
  Bot,
  MoreHorizontal,
  MoreVertical,
  NotebookPen,
  Pencil,
  Pin,
  Trash2,
  MessageCircle,
  Share2,
  Folder,
  FolderPlus,
  FolderMinus,
  Check,
  ChevronRight,
  Plus,
  Search,
  Shapes,
  X,
  LayoutDashboard,
} from "lucide-react";

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
import type { ChatKind } from "@rye/shared";
import type { ChatFolder, ChatRecord } from "../../utils/types";
import { kindClient, kindOf, useAvailableKinds, useCreatableKinds, type ChatKindClient } from "../../chat/kinds";
import { openAppPath } from "../../utils/routes";
import { useSidebarNotes, useSidebarNotesMode, type SidebarNote } from "../../utils/sidebarNotes";
import { groupChats, sidebarBoards, type SidebarBoard, type SidebarListEntry } from "../../utils/sidebarList";
import { deleteBoard, reloadBoards, renameBoard, restoreBoard, useBoards } from "../../utils/boardsApi";
import { publish } from "../../utils/sync";
import { showBoardToast } from "../board/boardToast";
import { ChatStatusMarks, WorkingSpinner, useCodeActivityByChat } from "./ChatStatus";
import { useAgents } from "../../contexts/AgentContext";
import AgentAvatar from "../agents/AgentAvatar";
import AgentHoverCard from "../agents/AgentHoverCard";
import UserMenu from "./UserMenu";
import CodeMenu from "../code/CodeMenu";
import { SIDEBAR_PAGES, useUnpinnedPages, type SidebarPage } from "../../utils/sidebarNav";
import Modal, { ModalCancelButton } from "../shared/Modal";
import { BOARD_REF_MIME, SPRING_LOAD_MS, dragRefPayload, springLoads } from "../board/boardDrop";

const COLLAPSED_FOLDERS_KEY = "rye.collapsed-folders";
const DRAG_TYPE = "application/x-rye-chat";
const MENU_WIDTH = 192;

// The browser snapshots the row's square box; a copy on its own compositing layer keeps the corners transparent.
function setRoundedDragImage(e: React.DragEvent<HTMLElement>) {
  const row = e.currentTarget;
  const rect = row.getBoundingClientRect();
  const ghost = row.cloneNode(true) as HTMLElement;
  ghost.classList.add("sidebar-drag-image");
  ghost.style.width = `${rect.width}px`;
  row.parentElement?.appendChild(ghost);
  e.dataTransfer.setDragImage(ghost, e.clientX - rect.left, e.clientY - rect.top);
  window.setTimeout(() => ghost.remove(), 0);
}

function readCollapsed(): Set<string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(COLLAPSED_FOLDERS_KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

// Places a fixed menu beside the trigger, flipping left when it would overflow.
function menuPositionFor(rect: DOMRect) {
  const gap = 8;
  const left = rect.right + gap + MENU_WIDTH <= window.innerWidth
    ? rect.right + gap
    : Math.max(gap, rect.left - MENU_WIDTH - gap);
  return { top: Math.min(rect.top - 8, window.innerHeight - 220), left };
}

// Opens below the trigger with its right edge on the trigger's, kept inside the sidebar and the window.
function dropdownBelow(trigger: HTMLElement) {
  const gap = 8;
  const rect = trigger.getBoundingClientRect();
  const bounds = trigger.closest(".sidebar")?.getBoundingClientRect();
  const minLeft = (bounds?.left ?? 0) + gap;
  const maxLeft = Math.min(bounds?.right ?? window.innerWidth, window.innerWidth) - MENU_WIDTH - gap;
  return { top: rect.bottom + 6, left: Math.max(minLeft, Math.min(rect.right - MENU_WIDTH, maxLeft)) };
}

/** The Chats header's "+" button: a small menu to start a chat, make a folder, or create another kind of chat (Create ▸). */
function NewMenu({ onNewChat, onNewFolder, createKinds = [], onCreateKind, onNewBoard }: {
  onNewChat: () => void;
  /** Gets the trigger, so focus can go back to it when the folder dialog closes. */
  onNewFolder: (trigger: HTMLElement | null) => void;
  /** Kinds that can be created, or set up, from here (`useCreatableKinds`); Create ▸ shows only when there are some. */
  createKinds?: ChatKindClient[];
  onCreateKind?: (kind: ChatKind, trigger: HTMLElement | null) => void;
  /** Create ▸ Board: a board with its docked chat (docs/design/board.md); not a chat kind, so offered on its own. */
  onNewBoard?: () => void;
}) {
  const hasCreate = (createKinds.length > 0 && !!onCreateKind) || !!onNewBoard;
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  /** The Create ▸ list: beside the menu, or (no room on either side, a phone) a sheet over it. */
  const [popout, setPopout] = useState<{ top: number; left: number; width: number; focus: boolean } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const popoutRef = useRef<HTMLDivElement>(null);
  const createRef = useRef<HTMLButtonElement>(null);
  const closeTimer = useRef<number | undefined>(undefined);
  const open = position !== null;

  const close = (focusButton = false) => {
    window.clearTimeout(closeTimer.current);
    setPosition(null);
    setPopout(null);
    if (focusButton) buttonRef.current?.focus();
  };

  const openPopout = (focus: boolean) => {
    window.clearTimeout(closeTimer.current);
    const menu = menuRef.current?.getBoundingClientRect();
    const row = createRef.current?.getBoundingClientRect();
    if (!menu || !row) return;
    const gap = 4;
    const width = MENU_WIDTH;
    const fitsRight = menu.right + gap + width <= window.innerWidth - 8;
    const fitsLeft = menu.left - gap - width >= 8;
    const top = Math.max(8, Math.min(row.top - 5, window.innerHeight - 160));
    const next = fitsRight || fitsLeft
      ? { top, left: fitsRight ? menu.right + gap : menu.left - width - gap, width, focus }
      : { top: Math.min(menu.bottom + 4, window.innerHeight - 8 - 48 * Math.max(1, createKinds.length)), left: 8, width: window.innerWidth - 16, focus };
    setPopout((current) => (current && !focus ? current : next));
  };

  const scheduleClosePopout = () => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      if (popoutRef.current?.contains(document.activeElement)) return;
      setPopout(null);
    }, 220);
  };

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  useEffect(() => {
    if (popout?.focus) popoutRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }, [popout]);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target) && !popoutRef.current?.contains(target)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      // From the Create list, Escape goes back to its row first.
      if (popoutRef.current?.contains(document.activeElement)) {
        setPopout(null);
        createRef.current?.focus();
        return;
      }
      close(true);
    };
    const onResize = () => close();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  const show = () => {
    if (buttonRef.current) setPosition(dropdownBelow(buttonRef.current));
  };

  const menuKeys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowRight" && document.activeElement === createRef.current) {
      e.preventDefault();
      openPopout(true);
      return;
    }
    let next: number;
    if (e.key === "ArrowDown") next = (at + 1) % items.length;
    else if (e.key === "ArrowUp") next = (at - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else {
      // Tab leaves the menu: close it rather than let focus fall to the page behind it.
      if (e.key === "Tab") {
        e.preventDefault();
        close(true);
      }
      return;
    }
    e.preventDefault();
    items[next]?.focus();
    if (items[next] !== createRef.current) setPopout(null);
  };

  const popoutKeys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setPopout(null);
      createRef.current?.focus();
    } else if (e.key === "Tab") {
      e.preventDefault();
      close(true);
    }
  };

  const run = (action: () => void) => {
    setPosition(null);
    setPopout(null);
    action();
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="icon-btn muted sidebar-new-btn"
        onClick={() => (open ? close() : show())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            show();
          }
        }}
        title="New chat or folder"
        aria-label="New chat or folder"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? "sidebar-new-menu" : undefined}
      >
        <Plus size={16} />
      </button>
      {position && (
        <div
          ref={menuRef}
          id="sidebar-new-menu"
          className="sidebar-dropdown sidebar-new-menu"
          role="menu"
          aria-label="New"
          style={{ top: position.top, left: position.left }}
          onKeyDown={menuKeys}
          // The pointer and the arrow keys move one highlight, not two.
          onMouseMove={(e) => {
            const item = (e.target as HTMLElement).closest<HTMLButtonElement>('[role="menuitem"]');
            if (item && item !== document.activeElement) item.focus();
            if (item && item !== createRef.current && popout) setPopout(null);
          }}
        >
          <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={() => run(onNewChat)}>
            <PenLine size={17} aria-hidden="true" />
            <span>New chat</span>
          </button>
          <button
            type="button"
            className="sidebar-dropdown-item"
            role="menuitem"
            onClick={() => run(() => onNewFolder(buttonRef.current))}
          >
            <FolderPlus size={17} aria-hidden="true" />
            <span>New folder…</span>
          </button>
          {hasCreate && (
            <button
              ref={createRef}
              type="button"
              className="sidebar-dropdown-item"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={popout !== null}
              aria-controls={popout ? "sidebar-create-menu" : undefined}
              onMouseEnter={() => openPopout(false)}
              onMouseLeave={scheduleClosePopout}
              onClick={() => openPopout(true)}
            >
              <Shapes size={17} aria-hidden="true" />
              <span>Create</span>
              <ChevronRight className="sidebar-dropdown-chevron" size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      {position && popout && hasCreate && (
        <div
          ref={popoutRef}
          id="sidebar-create-menu"
          className="sidebar-dropdown sidebar-new-menu sidebar-create-popout"
          role="menu"
          aria-label="Create"
          style={{ top: popout.top, left: popout.left, width: popout.width }}
          onKeyDown={popoutKeys}
          onMouseEnter={() => window.clearTimeout(closeTimer.current)}
          onMouseLeave={scheduleClosePopout}
          onMouseMove={(e) => {
            const item = (e.target as HTMLElement).closest<HTMLButtonElement>('[role="menuitem"]');
            if (item && item !== document.activeElement) item.focus();
          }}
        >
          {createKinds.map((kind) => (
            <button
              key={kind.id}
              type="button"
              className="sidebar-dropdown-item"
              role="menuitem"
              onClick={() => run(() => onCreateKind?.(kind.id, buttonRef.current))}
            >
              <kind.icon size={17} aria-hidden="true" />
              <span>{kind.newMenuLabel}</span>
            </button>
          ))}
          {onNewBoard && (
            <button type="button" className="sidebar-dropdown-item" role="menuitem" onClick={() => run(onNewBoard)}>
              <LayoutDashboard size={17} aria-hidden="true" />
              <span>Board</span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

type FolderModal =
  | { kind: "create"; moveChatId?: string }
  | { kind: "rename"; folder: ChatFolder }
  | { kind: "delete"; folder: ChatFolder };

interface Props {
  chats: ChatRecord[];
  folders: ChatFolder[];
  onCreateFolder: (name: string) => Promise<ChatFolder>;
  onRenameFolder: (id: string, name: string) => Promise<void>;
  onDeleteFolder: (id: string) => Promise<void>;
  onMoveChats: (ids: string[], folderId: string | null) => Promise<void>;
  activeChatId: string | undefined;
  runningChatIds: ReadonlySet<string>;
  /** "board": one board's page (its row is highlighted). */
  activePanel: "home" | "chat" | "sops" | "memory" | "notes" | "tasks" | "board" | "agents" | "settings";
  onNewChat: () => void;
  onClose: () => void;
  onSwitch: (chat: ChatRecord) => void;
  /** Open the chat search dialog (also on Cmd/Ctrl+K). */
  onOpenSearch: () => void;
  /** The chat list hasn't arrived from the server yet. */
  chatsLoading?: boolean;
  /** Delete a chat. The sidebar asks for confirmation before calling it. */
  onDelete: (id: string, e?: React.MouseEvent) => void;
  onRename: (id: string, title: string) => void;
  /** Home ("/"): the greeting, large composer and starter prompts. */
  onOpenHome?: () => void;
  onOpenSops: () => void;
  onOpenMemory: () => void;
  /** Tasks: todos and reminders. */
  onOpenTasks: () => void;
  /** + ▸ Create ▸ Board. */
  onNewBoard?: () => void;
  /** One board (`/boards/<id>`): each board is a row of the chat list, by its last activity. */
  onOpenBoard?: (id: string) => void;
  /** The board on screen: its row is highlighted. */
  activeBoardId?: string | null;
  /** The boards' own chats, which `chats` leaves out: their row carries their marks (running, waiting, unread). */
  boardChats?: ChatRecord[];
  /** A board deleted or restored from its row: its chat leaves or rejoins its board, so the chat list is read again. */
  onBoardDeleted?: (id: string) => void;
  onBoardRestored?: (id: string) => void;
  /** Notes: the Markdown vault and its editor. */
  onOpenNotes: () => void;
  /** One note (its vault path), from the sidebar's recent notes (Settings → General → Sidebar). */
  onOpenNote?: (path: string) => void;
  /** The note on screen, if the Notes page is showing one: its sidebar row is highlighted. */
  activeNotePath?: string | null;
  onOpenAgents: () => void;
  onOpenSettings: () => void;
  /** Phone width: the sidebar is a drawer over the content (App.tsx), open or slid away. */
  drawer?: { open: boolean };
  /** A chat made from + ▸ Create (a code session…): open it, fetching the list first if needed. */
  onOpenChat?: (chatId: string, title: string) => void;
  /** Desktop: sliding in after being collapsed, or out before it unmounts (App waits for onMotionEnd). */
  motion?: "in" | "out" | null;
  onMotionEnd?: (motion: "in" | "out") => void;
}

export default function Sidebar({
  chats,
  folders,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onMoveChats,
  activeChatId,
  runningChatIds,
  activePanel,
  onNewChat,
  onClose,
  onSwitch,
  onDelete,
  onRename,
  onOpenSearch,
  chatsLoading = false,
  onOpenHome,
  onOpenSops,
  onOpenMemory,
  onOpenTasks,
  onNewBoard,
  onOpenBoard,
  activeBoardId = null,
  boardChats = [],
  onBoardDeleted,
  onBoardRestored,
  onOpenNotes,
  onOpenNote,
  activeNotePath = null,
  onOpenAgents,
  onOpenSettings,
  drawer,
  onOpenChat,
  motion = null,
  onMotionEnd,
}: Props) {
  // The nav items carry no counts (the user's call), so the sidebar doesn't load SOPs or memories.
  const { agentById } = useAgents();
  // The pages in the user's order, pinned or under "More" (Settings → General → Sidebar).
  const unpinned = useUnpinnedPages();
  const pageOpeners: Record<SidebarPage, { Icon: typeof Home; open: (() => void) | undefined }> = {
    home: { Icon: Home, open: onOpenHome },
    notes: { Icon: NotebookPen, open: onOpenNotes },
    tasks: { Icon: Kanban, open: onOpenTasks },
    agents: { Icon: Bot, open: onOpenAgents },
    memory: { Icon: Brain, open: onOpenMemory },
    sops: { Icon: BookOpen, open: onOpenSops },
  };
  const pages = SIDEBAR_PAGES.map((p) => ({ ...p, ...pageOpeners[p.key] }));
  const pinnedPages = pages.filter((p) => !unpinned.has(p.key));
  const morePages = pages.filter((p) => unpinned.has(p.key));
  // Recent notes, mixed in with the chats or in a section of their own (Settings → General → Sidebar); off by default.
  const notesMode = useSidebarNotesMode();
  const recentNotes = useSidebarNotes(onOpenNote ? notesMode : "off");
  // Boards are rows of the chat list (always), by the later of the board's change and its chat's.
  const { boards } = useBoards();
  const boardRows = useMemo(
    () => (onOpenBoard && boards ? sidebarBoards(boards, boardChats) : []),
    [onOpenBoard, boards, boardChats],
  );
  // A board row's menu opened at the pointer (right-click) or under the row (Shift+F10): which row, and where.
  const [boardMenuAt, setBoardMenuAt] = useState<{ id: string; x: number; y: number; token: number } | null>(null);
  const [boardMenuOpenId, setBoardMenuOpenId] = useState<string | null>(null);
  const boardMenuKeyAt = useRef(0);
  /** The board row a drag is resting on (it opens after SPRING_LOAD_MS), and the one that just opened (a flash). */
  const [springBoard, setSpringBoard] = useState<string | null>(null);
  const [springFlash, setSpringFlash] = useState<string | null>(null);
  const springTimer = useRef(0);
  useEffect(() => {
    // A drag that ends anywhere (dropped, Escape) stops any row waiting to open.
    const stop = () => {
      window.clearTimeout(springTimer.current);
      setSpringBoard(null);
    };
    window.addEventListener("dragend", stop, true);
    window.addEventListener("drop", stop, true);
    return () => {
      window.removeEventListener("dragend", stop, true);
      window.removeEventListener("drop", stop, true);
      window.clearTimeout(springTimer.current);
    };
  }, []);
  // Chat kinds the server supports (chat/kinds.tsx): with only plain chats, no filter and no Create ▸.
  const kinds = useAvailableKinds();
  // Create ▸ also lists kinds that only need setting up; those open their setup dialog, which turns
  // into the "New…" dialog as soon as the kind becomes available.
  const createKinds = useCreatableKinds();
  const [creatingKind, setCreatingKind] = useState<ChatKind | null>(null);
  const createReturnFocusRef = useRef<HTMLElement | null>(null);
  const creatingReady = creatingKind !== null && kinds.some((k) => k.id === creatingKind);
  const CreateDialog = creatingKind && creatingReady ? kindClient(creatingKind)?.NewDialog : undefined;
  const SetupDialog = creatingKind && !creatingReady ? kindClient(creatingKind)?.SetupDialog : undefined;
  // Code sessions' live state, for the row indicators (ChatStatusMarks).
  const codeActivity = useCodeActivityByChat();
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 });
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  // A board being renamed from its row (the same dialog as a chat's).
  const [renamingBoard, setRenamingBoard] = useState<{ id: string; title: string } | null>(null);
  const [submenuPosition, setSubmenuPosition] = useState<{ top: number; left: number } | null>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const [folderMenuId, setFolderMenuId] = useState<string | null>(null);
  const [folderModal, setFolderModal] = useState<FolderModal | null>(null);
  /** The chat waiting for "Delete chat" to be confirmed. */
  const [confirmDeleteChat, setConfirmDeleteChat] = useState<{ id: string; title: string; code?: boolean } | null>(null);
  const [folderName, setFolderName] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [folderBusy, setFolderBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  // The folder dialog doesn't restore focus itself; this is where it goes when the dialog closes.
  const folderReturnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (folderModal || !folderReturnFocusRef.current) return;
    folderReturnFocusRef.current.focus();
    folderReturnFocusRef.current = null;
  }, [folderModal]);

  useEffect(() => {
    if (!openMenuId && !folderMenuId) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMenus();
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [openMenuId, folderMenuId]);

  useEffect(() => {
    if (submenuPosition) submenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [submenuPosition]);

  function closeMenus() {
    setOpenMenuId(null);
    setFolderMenuId(null);
    setSubmenuPosition(null);
  }

  function toggleFolder(id: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      try {
        window.localStorage.setItem(COLLAPSED_FOLDERS_KEY, JSON.stringify([...next]));
      } catch {
        // Not persisted in private mode.
      }
      return next;
    });
  }

  function moveChat(chatId: string, folderId: string | null) {
    closeMenus();
    void onMoveChats([chatId], folderId).catch(() => {});
  }

  function openFolderModal(modal: FolderModal) {
    closeMenus();
    setFolderModal(modal);
    setFolderName(modal.kind === "rename" ? modal.folder.name : "");
    setFolderError(null);
  }

  async function submitFolderModal(event?: React.FormEvent) {
    event?.preventDefault();
    if (!folderModal || folderBusy) return;
    const name = folderName.trim();
    if (folderModal.kind !== "delete" && !name) return;
    setFolderBusy(true);
    setFolderError(null);
    try {
      if (folderModal.kind === "delete") await onDeleteFolder(folderModal.folder.id);
      else if (folderModal.kind === "rename") await onRenameFolder(folderModal.folder.id, name);
      else {
        const folder = await onCreateFolder(name);
        if (folderModal.moveChatId) await onMoveChats([folderModal.moveChatId], folder.id);
      }
      setFolderModal(null);
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : String(err));
    } finally {
      setFolderBusy(false);
    }
  }

  // Drag a chat onto a folder to file it, or onto the unfiled list to remove it from its folder.
  function dropProps(target: string | null) {
    const key = target ?? "";
    return {
      onDragOver: (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        if (dropTarget !== key) setDropTarget(key);
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget(null);
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        setDropTarget(null);
        const chat = chats.find((c) => c.id === e.dataTransfer.getData(DRAG_TYPE));
        if (chat && (chat.folderId ?? null) !== target) void onMoveChats([chat.id], target).catch(() => {});
      },
    };
  }

  async function shareChat(listed: ChatRecord) {
    // The sidebar's list holds titles only for chats that haven't been opened; get the messages first.
    let chat = listed;
    if (listed.partial) {
      try {
        const res = await fetch(`/chat/history/${listed.id}`);
        if (!res.ok) return;
        chat = (await res.json()) as ChatRecord;
      } catch {
        return;
      }
    }
    const transcript = chat.messages
      .filter((message) => message.kind !== "approval")
      .map((message) =>
        message.kind === "answer"
          ? `Answered: ${message.content}`
          : `${message.role === "user" ? "You" : "Rye"}: ${message.content}`
      )
      .join("\n\n");
    try {
      if (navigator.share) {
        await navigator.share({ title: chat.title, text: transcript });
      } else {
        await navigator.clipboard.writeText(transcript);
      }
    } catch {
      // Closing the native share sheet is not an error the UI needs to surface.
    }
    setOpenMenuId(null);
  }

  function startRename(chat: ChatRecord) {
    setOpenMenuId(null);
    setRenamingBoard(null);
    setRenamingId(chat.id);
    setRenameValue(chat.title);
  }

  function commitRename(event?: React.FormEvent) {
    event?.preventDefault();
    const title = renameValue.trim();
    if (renamingBoard) {
      const board = renamingBoard;
      setRenamingBoard(null);
      if (title && title !== board.title) {
        void renameBoard(board.id, title)
          .then(() => {
            publish({ kind: "changed", topic: "boards" });
            return reloadBoards();
          })
          .catch((err) => showBoardToast("Couldn't rename the board", undefined, { icon: "alert", detail: err instanceof Error ? err.message : undefined }));
      }
      return;
    }
    if (renamingId && title) {
      onRename(renamingId, title);
    }
    setRenamingId(null);
  }

  /** Deletes a board from its row: kept for a week on the server, so the notice offers Undo. Its chat becomes a chat. */
  async function removeBoard(board: SidebarBoard["board"]) {
    try {
      await deleteBoard(board.id);
    } catch (err) {
      showBoardToast("Couldn't delete the board", undefined, { icon: "alert", detail: err instanceof Error ? err.message : undefined });
      return;
    }
    onBoardDeleted?.(board.id);
    showBoardToast(`Deleted "${board.title}". Its chat stays in your chats.`, {
      label: "Undo",
      run: () => void restoreBoard(board.id).then(() => onBoardRestored?.(board.id), () => {}),
    });
  }

  function renderEntry(entry: SidebarListEntry) {
    return entry.kind === "chat" ? renderChat(entry.chat) : entry.kind === "note" ? renderNote(entry.note) : renderBoard(entry.board);
  }

  /**
   * A board: its icon and title, like a chat row; its chat's marks (the chat itself isn't listed); opens its page. Its
   * ⋯ menu (Rename, Delete with Undo) also opens at the pointer on a right-click, or under the row on Shift+F10 or the
   * ContextMenu key. Boards aren't filed in chat folders (that would need a folder field on the board, server-owned).
   */
  function renderBoard({ board, chat }: SidebarBoard) {
    const isActive = activePanel === "board" && activeBoardId === board.id;
    const menuOpen = boardMenuOpenId === board.id;
    const menuAtRow = (row: HTMLElement) => {
      const r = row.getBoundingClientRect();
      setBoardMenuAt({ id: board.id, x: r.left + 12, y: r.bottom, token: Date.now() });
    };
    // Spring-loading: a task, chat, note, file or address dragged onto the row and held there opens the board, and the
    // drag carries on onto it (the drop makes a link card there). The row flashes as it opens.
    const leaveSpring = () => {
      window.clearTimeout(springTimer.current);
      setSpringBoard((id) => (id === board.id ? null : id));
    };
    return (
      <div
        key={`board:${board.id}`}
        className={`sidebar-item sidebar-board${isActive ? " active" : ""}${springBoard === board.id ? " is-springing" : ""}${springFlash === board.id ? " is-sprung" : ""}`}
        tabIndex={0}
        aria-current={isActive ? "page" : undefined}
        title={board.title}
        onClick={() => onOpenBoard?.(board.id)}
        onDragEnter={(e) => {
          if (!onOpenBoard || !springLoads(e.dataTransfer.types) || springBoard === board.id) return;
          window.clearTimeout(springTimer.current);
          setSpringBoard(board.id);
          springTimer.current = window.setTimeout(() => {
            setSpringBoard(null);
            setSpringFlash(board.id);
            window.setTimeout(() => setSpringFlash((id) => (id === board.id ? null : id)), 600);
            if (!isActive) onOpenBoard(board.id);
          }, SPRING_LOAD_MS);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) leaveSpring();
        }}
        onDrop={leaveSpring}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpenBoard?.(board.id);
          } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
            e.preventDefault();
            boardMenuKeyAt.current = Date.now();
            menuAtRow(e.currentTarget);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          // The keyboard's own contextmenu event (after Shift+F10 or the menu key) carries no pointer: the menu is
          // already open under the row.
          if (Date.now() - boardMenuKeyAt.current < 500) return;
          if (e.clientX === 0 && e.clientY === 0) menuAtRow(e.currentTarget);
          else setBoardMenuAt({ id: board.id, x: e.clientX, y: e.clientY, token: Date.now() });
        }}
      >
        <span className="sidebar-kind-icon" aria-hidden="true">
          <LayoutDashboard size={16} />
        </span>
        <span className="sidebar-item-title">
          <span className="attach-sr-only">Board: </span>
          {board.title}
        </span>
        {chat && <ChatStatusMarks chat={chat} running={runningChatIds} codeActivity={codeActivity} isActive={isActive} />}
        <div
          className={`sidebar-item-menu${menuOpen ? " open" : ""}`}
          // The menu is portalled, but in React it is this row's child: its clicks, keys and right-clicks stop here.
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          <CodeMenu
            label={`Options for ${board.title}`}
            title="Options"
            triggerClassName="icon-btn sidebar-menu-btn"
            menuClassName="sidebar-board-menu"
            openAt={boardMenuAt?.id === board.id ? boardMenuAt : null}
            onOpenChange={(open) => {
              setBoardMenuOpenId((id) => (open ? board.id : id === board.id ? null : id));
              if (!open) setBoardMenuAt((at) => (at?.id === board.id ? null : at));
            }}
            trigger={<MoreVertical size={14} />}
          >
            {(close) => (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-dropdown-item"
                  onClick={() => {
                    close();
                    closeMenus();
                    setRenamingId(null);
                    setRenamingBoard({ id: board.id, title: board.title });
                    setRenameValue(board.title);
                  }}
                >
                  <Pencil size={17} />
                  <span>Rename</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-dropdown-item danger"
                  onClick={() => {
                    close();
                    void removeBoard(board);
                  }}
                >
                  <Trash2 size={17} />
                  <span>Delete</span>
                </button>
              </>
            )}
          </CodeMenu>
        </div>
      </div>
    );
  }

  /** A recent note: its icon, its file name (as the Notes tree shows it); opens it on the Notes page. */
  function renderNote(note: SidebarNote) {
    const isActive = activePanel === "notes" && activeNotePath === note.path;
    const path = note.path.replace(/\.md$/i, "");
    return (
      <div
        key={`note:${note.path}`}
        className={`sidebar-item sidebar-note${isActive ? " active" : ""}`}
        onClick={() => onOpenNote?.(note.path)}
        title={note.title !== note.name ? `${path} · ${note.title}` : path}
        // Dragged onto a board, it becomes a link card to the note.
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(BOARD_REF_MIME, dragRefPayload({ type: "note", ref: note.path, label: note.name }));
          e.dataTransfer.effectAllowed = "copy";
          setRoundedDragImage(e);
        }}
      >
        <span className="sidebar-kind-icon" aria-hidden="true">
          <NotebookPen size={16} />
        </span>
        <span className="sidebar-item-title">
          <span className="attach-sr-only">Note: </span>
          {note.name}
        </span>
      </div>
    );
  }

  function renderChat(chat: ChatRecord) {
    // Only while the chat itself is showing: a page (Settings, SOPs…) keeps the last chat open behind it.
    const isActive = activePanel === "chat" && chat.id === activeChatId;
    // A code chat (when the server has code sessions) shows its kind's icon and its session's state.
    const kind = kindOf(chat);
    const KindIcon = kind !== "chat" && kinds.some((k) => k.id === kind) ? kindClient(kind)?.icon : undefined;
    const menuOpen = openMenuId === chat.id;
    const currentFolderId = chat.folderId && folders.some((f) => f.id === chat.folderId) ? chat.folderId : undefined;
    const chatAgent = chat.agentId ? agentById.get(chat.agentId) : undefined;
    return (
      <div
        key={chat.id}
        className={`sidebar-item${isActive ? " active" : ""}`}
        onClick={() => onSwitch(chat)}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_TYPE, chat.id);
          // Onto a board, it becomes a link card to the chat (moving it into a folder stays a move).
          e.dataTransfer.setData(BOARD_REF_MIME, dragRefPayload({ type: "chat", ref: chat.id, label: chatAgent ? chatAgent.name : chat.title }));
          e.dataTransfer.effectAllowed = "copyMove";
          setRoundedDragImage(e);
        }}
        onDragEnd={() => setDropTarget(null)}
        // A right-click (a two-finger click) opens the row's ⋯ menu at the pointer instead of the browser's.
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuPosition({ top: Math.min(e.clientY, window.innerHeight - 220), left: Math.min(e.clientX, window.innerWidth - MENU_WIDTH - 8) });
          setSubmenuPosition(null);
          setFolderMenuId(null);
          setOpenMenuId(chat.id);
        }}
      >
        {chatAgent && (
          <span style={{ marginRight: 8, display: "inline-flex", alignItems: "center", flexShrink: 0 }}>
            <AgentHoverCard agent={chatAgent} placement="right">
              <AgentAvatar agent={chatAgent} size="xs" hideTooltip />
            </AgentHoverCard>
          </span>
        )}
        {!chatAgent && KindIcon && (
          <span className="sidebar-kind-icon" aria-hidden="true">
            <KindIcon size={16} />
          </span>
        )}
        <span className="sidebar-item-title">
          {KindIcon && <span className="attach-sr-only">{kindClient(kind)?.label}: </span>}
          {chatAgent ? chatAgent.name : chat.title}
        </span>
        <ChatStatusMarks chat={chat} running={runningChatIds} codeActivity={codeActivity} isActive={isActive} />
        <div
          className={`sidebar-item-menu${menuOpen ? " open" : ""}`}
          onClick={(e) => e.stopPropagation()}
          // A right-click on the open menu or its backdrop never reopens it at the row (the backdrop's closes it).
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            if ((e.target as HTMLElement).classList.contains("sidebar-dropdown-backdrop")) closeMenus();
          }}
        >
          <button
            className="icon-btn sidebar-menu-btn"
            onClick={(e) => {
              e.stopPropagation();
              setMenuPosition(menuPositionFor(e.currentTarget.getBoundingClientRect()));
              setSubmenuPosition(null);
              setFolderMenuId(null);
              setOpenMenuId(menuOpen ? null : chat.id);
            }}
            title="Options"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <MoreVertical size={14} />
          </button>
          {menuOpen && (
            <>
              <div
                className="sidebar-dropdown-backdrop"
                aria-hidden="true"
                onClick={(e) => {
                  e.stopPropagation();
                  closeMenus();
                }}
              />
              <div
                className="sidebar-dropdown"
                role="menu"
                style={{ top: menuPosition.top, left: menuPosition.left }}
              >
                <button
                  className="sidebar-dropdown-item"
                  role="menuitem"
                  onClick={(e) => {
                    e.stopPropagation();
                    void shareChat(chat);
                  }}
                >
                  <Share2 size={17} />
                  <span>Share</span>
                </button>
                <button
                  className="sidebar-dropdown-item"
                  role="menuitem"
                  onClick={(e) => {
                    e.stopPropagation();
                    startRename(chat);
                  }}
                >
                  <Pencil size={17} />
                  <span>Rename</span>
                </button>
                <button
                  className="sidebar-dropdown-item sidebar-dropdown-project"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={submenuPosition !== null}
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const right = menuPosition.left + MENU_WIDTH + 4;
                    setSubmenuPosition(submenuPosition ? null : {
                      top: Math.max(8, Math.min(rect.top - 5, window.innerHeight - 280)),
                      left: right + MENU_WIDTH <= window.innerWidth ? right : Math.max(8, menuPosition.left - MENU_WIDTH - 4),
                    });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowRight") e.currentTarget.click();
                  }}
                >
                  <Folder size={17} />
                  <span>Move to folder</span>
                  <ChevronRight className="sidebar-dropdown-chevron" size={16} />
                </button>
                <button
                  className="sidebar-dropdown-item danger"
                  role="menuitem"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeMenus();
                    // Deleting can't be undone, so ask first.
                    setConfirmDeleteChat({ id: chat.id, title: chatAgent?.name ?? chat.title, ...(KindIcon && kind === "code" ? { code: true } : {}) });
                  }}
                >
                  <Trash2 size={17} />
                  <span>Delete</span>
                </button>
              </div>
              {submenuPosition && (
                <div
                  ref={submenuRef}
                  className="sidebar-dropdown sidebar-submenu"
                  role="menu"
                  aria-label="Move to folder"
                  style={{ top: submenuPosition.top, left: submenuPosition.left }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft") setSubmenuPosition(null);
                  }}
                >
                  {folders.map((folder) => (
                    <button
                      key={folder.id}
                      className="sidebar-dropdown-item"
                      role="menuitemradio"
                      aria-checked={folder.id === currentFolderId}
                      disabled={folder.id === currentFolderId}
                      onClick={() => moveChat(chat.id, folder.id)}
                    >
                      {folder.id === currentFolderId ? <Check size={17} /> : <Folder size={17} />}
                      <span className="sidebar-dropdown-label">{folder.name}</span>
                    </button>
                  ))}
                  {folders.length > 0 && <div className="sidebar-dropdown-separator" role="separator" />}
                  <button
                    className="sidebar-dropdown-item"
                    role="menuitem"
                    onClick={() => openFolderModal({ kind: "create", moveChatId: chat.id })}
                  >
                    <FolderPlus size={17} />
                    <span>New folder…</span>
                  </button>
                  {currentFolderId && (
                    <button className="sidebar-dropdown-item" role="menuitem" onClick={() => moveChat(chat.id, null)}>
                      <FolderMinus size={17} />
                      <span>Remove from folder</span>
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`sidebar${drawer ? ` sidebar--drawer${drawer.open ? " is-open" : ""}` : ""}${
        !drawer && motion === "in" ? " is-entering" : ""
      }${!drawer && motion === "out" ? " is-leaving" : ""}`}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget && motion) onMotionEnd?.(motion);
      }}
      id="app-sidebar"
      role={drawer ? "dialog" : undefined}
      aria-modal={drawer ? true : undefined}
      aria-label={drawer ? "Menu" : undefined}
    >
      <div className="sidebar-header">
        <span className="sidebar-wordmark">
          {/* The app's logo (the favicon: assets/rye.svg), as a company shows its mark beside its name. */}
          <img src="/rye.svg" alt="" className="sidebar-logo" width={20} height={20} />
          Rye
        </span>
        {drawer ? (
          <button type="button" className="icon-btn faint sidebar-close-btn" onClick={onClose} title="Close menu" aria-label="Close menu">
            <X size={20} aria-hidden="true" />
          </button>
        ) : (
          <button type="button" className="icon-btn sidebar-collapse-btn" onClick={onClose} title="Close sidebar" aria-label="Close sidebar">
            <PanelLeftClose size={18} />
          </button>
        )}
      </div>

      {/* The pages, in the user's order; the ones unpinned (Settings → General → Sidebar) are under "More". Settings
          itself is in the profile menu at the foot. */}
      <div className="sidebar-section">
        {pinnedPages.map((page) => (
          <button
            key={page.key}
            type="button"
            className={`sidebar-nav-item${activePanel === page.key ? " active" : ""}`}
            onClick={page.open}
            disabled={!page.open}
          >
            <page.Icon size={13} />
            <span>{page.name}</span>
          </button>
        ))}
        {morePages.length > 0 && (
          <CodeMenu
            label="More pages"
            title="More pages"
            align="left"
            rootClassName="sidebar-more"
            menuClassName="sidebar-more-menu"
            triggerClassName={`sidebar-nav-item${morePages.some((p) => p.key === activePanel) ? " active" : ""}`}
            trigger={
              <>
                <MoreHorizontal size={13} />
                <span>More</span>
              </>
            }
          >
            {(close) => (
              <>
                {morePages.map((page) => (
                  <button
                    key={page.key}
                    type="button"
                    role="menuitem"
                    className={`sidebar-dropdown-item${activePanel === page.key ? " is-current" : ""}`}
                    aria-current={activePanel === page.key ? "page" : undefined}
                    disabled={!page.open}
                    onClick={() => { close(); page.open?.(); }}
                  >
                    <page.Icon size={15} aria-hidden="true" />
                    <span>{page.name}</span>
                  </button>
                ))}
                <div className="sidebar-user-sep" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-dropdown-item"
                  onClick={() => { close(); onOpenSettings(); }}
                >
                  <Pin size={15} aria-hidden="true" />
                  <span>Choose what's pinned…</span>
                </button>
              </>
            )}
          </CodeMenu>
        )}
      </div>

      {/* Recent notes in a section of their own (Settings → General → Sidebar → Separate section): the latest few,
          above the chats so they stay in view; the header opens the Notes page. */}
      {notesMode === "separate" && recentNotes.length > 0 && (
        <div className="sidebar-section sidebar-notes-section">
          <div className="sidebar-section-label">
            <span>Notes</span>
            <span className="sidebar-section-actions">
              <button className="icon-btn muted" onClick={onOpenNotes} title="All notes" aria-label="Open Notes">
                <NotebookPen size={15} />
              </button>
            </span>
          </div>
          <div className="sidebar-notes-list">{recentNotes.slice(0, 5).map(renderNote)}</div>
        </div>
      )}

      {/* Chats */}
      <div className="sidebar-section sidebar-chats-section">
        <div className="sidebar-section-label">
          <span>Chats</span>
          <span className="sidebar-section-actions">
            <button
              className="icon-btn muted"
              onClick={onOpenSearch}
              title={`Search chats${notesMode !== "off" ? " and notes" : ""} (${isMac ? "⌘K" : "Ctrl+K"})`}
              aria-label={notesMode !== "off" ? "Search chats, messages and notes" : "Search chats and messages"}
            >
              <Search size={15} />
            </button>
            <NewMenu
              onNewChat={() => {
                closeMenus();
                onNewChat();
              }}
              onNewFolder={(trigger) => {
                folderReturnFocusRef.current = trigger;
                openFolderModal({ kind: "create" });
              }}
              createKinds={createKinds}
              onCreateKind={(kind, trigger) => {
                closeMenus();
                createReturnFocusRef.current = trigger;
                setCreatingKind(kind);
              }}
              onNewBoard={onNewBoard ? () => {
                closeMenus();
                onNewBoard();
              } : undefined}
            />
          </span>
        </div>
        <div className="sidebar-list">
          {chats.length === 0 && folders.length === 0 && boardRows.length === 0 && (
            // Until the list has arrived, "none yet" would be a guess.
            <div className="sidebar-empty" role="status">{chatsLoading ? "Loading chats…" : "No conversations yet."}</div>
          )}
          {folders.map((folder) => {
            const items = chats.filter((c) => c.folderId === folder.id);
            const isCollapsed = collapsed.has(folder.id);
            const anyRunning = items.some((c) => runningChatIds.has(c.id));
            const anyUnread = items.some((c) => c.unread);
            const holdsActive = isCollapsed && activePanel === "chat" && items.some((c) => c.id === activeChatId);
            const menuOpen = folderMenuId === folder.id;
            return (
              <div
                key={folder.id}
                className={`sidebar-folder${dropTarget === folder.id ? " drop-target" : ""}`}
                {...dropProps(folder.id)}
              >
                <div className={`sidebar-folder-row${holdsActive ? " active" : ""}`}>
                  <button
                    type="button"
                    className="sidebar-folder-toggle"
                    aria-expanded={!isCollapsed}
                    aria-current={holdsActive ? "true" : undefined}
                    title={holdsActive ? "Contains the open chat" : undefined}
                    onClick={() => toggleFolder(folder.id)}
                  >
                    <ChevronRight size={13} className="sidebar-folder-chevron" aria-hidden="true" />
                    <Folder size={13} aria-hidden="true" />
                    <span className="sidebar-folder-name">{folder.name}</span>
                    {isCollapsed && (anyRunning || anyUnread) && (
                      <span className="sidebar-item-indicators">
                        {anyRunning && <WorkingSpinner />}
                        {anyUnread && <span className="sidebar-unread" role="img" aria-label="Unread" />}
                      </span>
                    )}
                    <span className="sidebar-sops-count" aria-label={`${items.length} chats`}>{items.length}</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn sidebar-folder-menu-btn"
                    onClick={(e) => {
                      setMenuPosition(menuPositionFor(e.currentTarget.getBoundingClientRect()));
                      setOpenMenuId(null);
                      setFolderMenuId(menuOpen ? null : folder.id);
                    }}
                    aria-label={`Options for ${folder.name}`}
                    title="Folder options"
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                  >
                    <MoreHorizontal size={14} />
                  </button>
                  {menuOpen && (
                    <>
                      <div className="sidebar-dropdown-backdrop" aria-hidden="true" onClick={closeMenus} />
                      <div className="sidebar-dropdown" role="menu" style={{ top: menuPosition.top, left: menuPosition.left }}>
                        <button
                          className="sidebar-dropdown-item"
                          role="menuitem"
                          autoFocus
                          onClick={() => openFolderModal({ kind: "rename", folder })}
                        >
                          <Pencil size={17} />
                          <span>Rename</span>
                        </button>
                        <button
                          className="sidebar-dropdown-item danger"
                          role="menuitem"
                          onClick={() => openFolderModal({ kind: "delete", folder })}
                        >
                          <Trash2 size={17} />
                          <span>Delete</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
                {!isCollapsed && (
                  <div className="sidebar-folder-items">
                    {items.length === 0 ? <div className="sidebar-folder-empty">No chats</div> : items.map(renderChat)}
                  </div>
                )}
              </div>
            );
          })}
          <div
            className={`sidebar-unfiled${dropTarget === "" ? " drop-target" : ""}`}
            {...dropProps(null)}
          >
          {groupChats(
            chats.filter((c) => !c.folderId || !folders.some((f) => f.id === c.folderId)),
            notesMode === "mixed" ? recentNotes : [],
            boardRows,
          ).map((group) => (
            <div className="sidebar-list-group" key={group.label}>
              <div className="sidebar-list-group-label">{group.label}</div>
              {group.items.map(renderEntry)}
            </div>
          ))}
          </div>
        </div>
      </div>

      {/* Who you are (opening the theme and Settings). The environment and its connections are the chat's, so they
          are in the chat header (EnvStatus). */}
      <div className="sidebar-footer">
        <UserMenu active={activePanel === "settings"} onOpenSettings={onOpenSettings} />
      </div>

      {(renamingId || renamingBoard) && (
        <Modal
          title={renamingBoard ? "Rename board" : "Rename chat"}
          description={renamingBoard ? "Give this board a name that's easy to find later." : "Give this chat a name that's easy to find later."}
          className="sidebar-rename-modal modal--compact"
          onClose={() => {
            setRenamingId(null);
            setRenamingBoard(null);
          }}
          lockBackdrop
          guardDismiss={renameValue.trim() !== (renamingBoard ? renamingBoard.title : chats.find((c) => c.id === renamingId)?.title ?? "").trim()}
          guardMessage={`Your new ${renamingBoard ? "board" : "chat"} name hasn't been saved. If you close now, it will be lost.`}
          footer={
            <>
              <ModalCancelButton />
              <button
                type="submit"
                form="sidebar-rename-form"
                className="btn btn--primary btn--sm"
                disabled={!renameValue.trim()}
              >
                Rename
              </button>
            </>
          }
        >
          <form id="sidebar-rename-form" className="sidebar-rename-form" onSubmit={commitRename}>
            <label className="sidebar-rename-label" htmlFor="sidebar-rename-title">
              {renamingBoard ? "Board name" : "Chat name"}
            </label>
            <input
              id="sidebar-rename-title"
              className="sidebar-rename-modal-input"
              value={renameValue}
              onChange={(event) => setRenameValue(event.target.value)}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
            />
          </form>
        </Modal>
      )}

      {CreateDialog && (
        <CreateDialog
          onClose={() => {
            setCreatingKind(null);
            createReturnFocusRef.current?.focus();
            createReturnFocusRef.current = null;
          }}
          onCreated={(chatId, title) => {
            setCreatingKind(null);
            createReturnFocusRef.current = null;
            onOpenChat?.(chatId, title);
          }}
        />
      )}

      {SetupDialog && (
        <SetupDialog
          onClose={() => {
            setCreatingKind(null);
            createReturnFocusRef.current?.focus();
            createReturnFocusRef.current = null;
          }}
          onOpenPage={(path) => {
            setCreatingKind(null);
            createReturnFocusRef.current = null;
            openAppPath(path);
            // A page chosen from the phone drawer closes it, as the nav items do.
            if (drawer?.open) onClose();
          }}
        />
      )}

      {confirmDeleteChat && (
        <Modal
          title={`Delete “${confirmDeleteChat.title.length > 60 ? `${confirmDeleteChat.title.slice(0, 60)}…` : confirmDeleteChat.title}”?`}
          description={
            confirmDeleteChat.code
              ? "The chat is deleted and its code session is archived: its snapshots stay, so it can be restored from Settings → Code. Branches you created are kept."
              : "The chat and all its messages are deleted. This can't be undone."
          }
          className="sidebar-rename-modal modal--compact"
          onClose={() => setConfirmDeleteChat(null)}
          footer={
            <>
              <ModalCancelButton autoFocus />
              <button
                type="button"
                className="btn btn--danger btn--sm"
                onClick={() => {
                  const { id } = confirmDeleteChat;
                  setConfirmDeleteChat(null);
                  onDelete(id);
                }}
              >
                Delete chat
              </button>
            </>
          }
        >
          {null}
        </Modal>
      )}

      {folderModal?.kind === "delete" && (
        <Modal
          title={`Delete “${folderModal.folder.name}”?`}
          description="The chats in this folder are not deleted. They move back to your chat list."
          className="sidebar-rename-modal modal--compact"
          onClose={() => setFolderModal(null)}
          footer={
            <>
              <ModalCancelButton />
              <button
                type="button"
                className="btn btn--danger btn--sm"
                disabled={folderBusy}
                onClick={() => void submitFolderModal()}
              >
                Delete folder
              </button>
            </>
          }
        >
          {folderError && <div className="settings-error" role="alert">{folderError}</div>}
        </Modal>
      )}

      {folderModal && folderModal.kind !== "delete" && (
        <Modal
          title={folderModal.kind === "rename" ? "Rename folder" : "New folder"}
          description={folderModal.kind === "create" && folderModal.moveChatId ? "The chat moves into the new folder." : undefined}
          className="sidebar-rename-modal modal--compact"
          onClose={() => setFolderModal(null)}
          lockBackdrop
          footer={
            <>
              <ModalCancelButton />
              <button
                type="submit"
                form="sidebar-folder-form"
                className="btn btn--primary btn--sm"
                disabled={!folderName.trim() || folderBusy}
              >
                {folderModal.kind === "rename" ? "Rename" : "Create"}
              </button>
            </>
          }
        >
          <form id="sidebar-folder-form" className="sidebar-rename-form" onSubmit={(e) => void submitFolderModal(e)}>
            <label className="sidebar-rename-label" htmlFor="sidebar-folder-name">
              Folder name
            </label>
            <input
              id="sidebar-folder-name"
              className="sidebar-rename-modal-input"
              value={folderName}
              maxLength={60}
              onChange={(event) => setFolderName(event.target.value)}
              aria-invalid={folderError ? true : undefined}
              aria-describedby={folderError ? "sidebar-folder-error" : undefined}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
            />
            {folderError && <div id="sidebar-folder-error" className="settings-error" role="alert">{folderError}</div>}
          </form>
        </Modal>
      )}
    </div>
  );
}