/**
 * Boards (docs/design/board.md): the one object the `/boards/` routes, the board tools and the turn context use.
 *
 * - **Off until used.** `board.db` is opened only once it exists and created only by the first board: before that
 *   every read answers empty and nothing is written, so a Rye whose user never makes a board behaves as before.
 * - **Every change is a group** of whole-row snapshots (boards/store.ts): one user action or one agent tool call,
 *   applied all or nothing (one SQLite transaction; a refused operation rolls back everything before it) and undone
 *   whole. A user's ⌘Z undoes the user's latest group and never one of an agent's; an agent's call is undone from the
 *   History list.
 * - **Layout (the user's rule, 2026-12-12).** No caller but a user's drag or resize gives a position. A new card is
 *   placed beside what it links to (`placeCard`) and the board is settled (`settleCards`) so nothing overlaps: the
 *   new card holds its place and the cards round it move aside. A dragged or resized card is pinned there and the
 *   others settle round it. Pinned cards never move by themselves.
 * - **Whose cards.** An agent may add and link, and may change or remove cards an agent made. A card the user made or
 *   pinned is changed or removed by an agent only when the user's message points at it (its chip): `pointed`.
 * - **The board's chat** is an ordinary chat with a server-owned `board_id`, made with the board (`chats.create`). A
 *   deleted board takes its chat out of the board (the chat stays, as a plain chat) and puts it back if restored;
 *   a deleted chat leaves the board and every card.
 * - **Sticky notes (2026-12-13).** A note needs no title (it is just its text; `cardLabel` names it where a line is
 *   needed) and has a colour. The web app edits one in place and saves as the user types; every save of one editing
 *   session joins that session's group (`continueGroup`), each card's history row folded into one, so ⌘Z undoes the
 *   session whole, and a note made and emptied in one session leaves no history at all.
 * - **Text labels (2026-12-14).** Kind `text`: a heading or annotation, just its text like a note (no title, no
 *   colour), placed, moved and edited in place like one.
 * - **Images and files (2026-12-14).** Kinds `image` and `file`: a file the user dropped or pasted on the board,
 *   uploaded to the chat attachments store first; the card holds its id (`data.attachment`), and what the card says of
 *   it (name, type, size, a PDF's first lines) is read from that store. Only the user adds them. The attachments'
 *   prune keeps every file a card or a history row names (`referencedAttachmentIds`).
 */

import { existsSync } from "node:fs";
import {
  BOARD_CARD_BODY_CHARS,
  BOARD_CARD_KINDS,
  BOARD_CARD_TITLE_CHARS,
  BOARD_FILE_PREVIEW_CHARS,
  BOARD_LINK_LABEL_CHARS,
  BOARD_LINK_TARGETS,
  BOARD_NOTE_COLORS,
  BOARD_NOTE_MARKS,
  BOARD_STACK_NAME_CHARS,
  isNoteMark,
  isQuestionMark,
  readCardKind,
  readLinkKind,
  BOARD_RESULT_BYTES,
  BOARD_RESULT_ROWS,
  BOARD_TITLE_CHARS,
  CARD_MAX,
  CARD_MIN,
  CARD_SIZES,
  LINK_PREVIEW_SIZES,
  anchorSide,
  cardLabel,
  hiddenInStacks,
  moveInList,
  stackOrderFor,
  imageCardSize,
  isAttachmentKind,
  isTextOnlyKind,
  cardRef,
  parseCardRef,
  placeCard,
  settleCards,
  type BoardAttachment,
  type BoardCard,
  type BoardCardData,
  type BoardCardKind,
  type BoardCardSource,
  type BoardDetail,
  type BoardHistoryEntry,
  type BoardLinkKind,
  type BoardNoteMark,
  type BoardLinkPreview,
  type BoardLinkTarget,
  type BoardResultData,
  type BoardResultOrigin,
  type BoardSummary,
  type LayoutAnchor,
} from "@rye/shared";
import { BoardStore, arrowFromRow, cardFromRow, isFreeArrow, linkFromRow, linkKindOf, type CardRow, type LinkRow, type OpRow } from "./store.js";

export class BoardError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 = 400,
    readonly code: string = "invalid",
  ) {
    super(message);
  }
}

/** A deleted board is kept this long (with Undo), then purged with everything of its own. */
export const DELETED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** At most this many operations in one call (the agent's tool, or one request). */
export const MAX_OPS = 12;
const CHART_CHARS = 60_000;
/** board.db meta key: `repairChatLinks` has run. */
const REPAIR_KEY = "chat_links_repaired";

/** What a stored result looks like to the board (results/store.ts `StoredResult`, and the call that made it). */
export interface ResultSource {
  label: string;
  kind: "table" | "text";
  columns: string[];
  rows: Record<string, unknown>[];
  createdAt: number;
  origin?: BoardResultOrigin;
}

export interface BoardsServiceOptions {
  dbPath: string;
  now?: () => number;
  /** The board's chat, in chats.db. Absent (tests of the store alone): boards have no chat. */
  chats?: {
    create(boardId: string, title: string): string | null;
    setBoard(chatId: string, boardId: string | null): void;
    exists(chatId: string): boolean;
    title?(chatId: string): string | undefined;
  };
  /** A stored result in a session (`res_…`), with the call that made it. */
  result?: (id: string, sessionId?: string) => ResultSource | null;
  /**
   * An uploaded file (chat/attachments.ts), for an image or file card: what the store read it as. Absent (tests of
   * the store alone): the card's own description of its file is taken as given.
   */
  attachment?: (id: string) => AttachmentSource | null;
  /**
   * A page's preview for an address card the user added (boards/link-preview.ts, its picture stored as an attachment).
   * Absent (tests, unless given): link cards stay plain.
   */
  linkPreview?: (url: string) => Promise<BoardLinkPreview | null>;
  log?: (line: string) => void;
}

/** What the attachments store knows of a file an image or file card shows. */
export interface AttachmentSource {
  name: string;
  mime: string;
  kind: "image" | "pdf" | "text";
  size: number;
  pages?: number | null;
  /** A PDF's or text file's text (its start becomes the card's preview). */
  text?: string | null;
}

export type BoardEvent = { type: "changed"; boardId: string; version: number; revision: number; actor: string } | { type: "deleted"; boardId: string } | { type: "ping" };

/** One operation, as the routes and the agent's tool give it. Cards are named by number ("c7", 7) or by `as`. */
export type BoardOp =
  | {
      op: "add";
      /** "question" and "finding" are still taken (a note marked question, or a claim). */
      kind: BoardCardKind | "question" | "finding";
      title: string;
      body?: string;
      /** A note's mark (BOARD_NOTE_MARKS). Absent: "" for the user's notes, "claim" for an agent's. */
      mark?: string;
      /** The old status of a question or finding ("answered", "refuted"…), read as its mark. */
      status?: string;
      /** A name later operations of the same call can use for this card ("r1"). */
      as?: string;
      data?: BoardCardData;
      /** A stored result to copy into a result card ("res_…", in `sessionId`). */
      resultId?: string;
      /** Links from the new card: `source` (it cites `to`), `arrow` (to a question: it answers it), `from` (a chart's result). */
      links?: Array<{ to: string | number; kind: string; label?: string }>;
      /** The user's own spot (a double-click on the board): placed there and pinned. Never from the agent. */
      at?: { x: number; y: number };
      source?: BoardCardSource;
      /** A note's colour (BOARD_NOTE_COLORS). */
      color?: string;
    }
  | { op: "update"; card: string | number; title?: string; body?: string; mark?: string; status?: string; data?: BoardCardData; color?: string }
  | { op: "remove"; card: string | number }
  /** A link between two cards; one that is there already takes the new label. */
  | { op: "link"; from: string | number; to: string | number; kind: string; label?: string }
  | { op: "unlink"; from: string | number; to: string | number }
  // The user's drawn arrows (never the agent's): an end is a card (by number) or a free point on the board.
  | { op: "arrow"; from: ArrowEndInput; to: ArrowEndInput; kind?: string; label?: string }
  /** One end of an arrow or a link (`arrow`: its id) moved: onto a card it attaches, elsewhere it is a free point. */
  | { op: "arrow-end"; arrow: number; end: "from" | "to"; to: ArrowEndInput; kind?: string }
  /** An arrow's or link's label (by its id; "" takes it off), typed on the board. */
  | { op: "label"; arrow: number; label: string }
  /** An arrow's free ends moved together (its body dragged); an end on a card stays on it. */
  | { op: "arrow-move"; arrow: number; dx: number; dy: number }
  | { op: "arrow-remove"; arrow: number }
  // Stacks (the user's, never the agent's): `cards` piled onto `onto` (joining its stack when it has one), on top.
  | { op: "stack"; cards: Array<string | number>; onto: string | number }
  /** `cards` taken out of their stacks; `at`: where a single card taken out goes (the fan dragged from), pinned there. */
  | { op: "unstack"; cards: Array<string | number>; at?: { x: number; y: number } }
  /** The stack `card` is in renamed ("" goes back to the default, its cover's label). Layout only. */
  | { op: "stack-name"; card: string | number; name: string }
  /** `card` moved to `index` (0 is the cover) among its stack's cards, the others keeping their order. Layout only. */
  | { op: "stack-order"; card: string | number; index: number };

/** An arrow's end as given: a card (by number, "c7" or 7) or a point on the board. */
export type ArrowEndInput = { card: string | number } | { x: number; y: number };

/** Where a point may be on the board. */
const COORD_MAX = 1_000_000;

export interface ApplyContext {
  /** "user", "rye" or an agent's id. */
  actor: string;
  chatId?: string | null;
  sessionId?: string;
  /** The agent's rule: cards the user made can only be changed or removed when they are in `pointed` (card ids). */
  agent?: { pointed: ReadonlySet<number> };
  /** What the history list calls this group ("Added 2 cards"); made from the operations when absent. */
  summary?: string;
  /**
   * The group of an editing session's earlier save (a sticky note typed in place): joined when it is still this
   * actor's latest group and not undone, else a new group starts. The result's `group` says which.
   */
  continueGroup?: string;
}

export interface ApplyResult {
  group: string;
  /** One line per operation, for the agent ("Added c12 (finding, evidence c3, c5)."). */
  lines: string[];
  added: BoardCard[];
  /** Cards the settle moved to make room (their new places). */
  moved: Array<{ id: number; x: number; y: number }>;
  version: number;
  revision: number;
}

const isAgent = (actor: string) => actor !== "user";
/** A kind as history and the agent's results name it. */
const kindWord = (kind: string) => (kind === "text" ? "text label" : kind);
/** A card as history and the agent's results name it, its mark included: "question", "question, answered", "note". */
const cardWord = (kind: string, mark: string) =>
  kind !== "note" ? kindWord(kind) : mark === "question" ? "question" : mark === "answered" ? "question, answered" : mark === "ruled-out" ? "note, ruled out" : "note";
/** A card row's kind and mark as read: a legacy question or finding is a note (`readCardKind`). */
const rowCard = (row: CardRow) => readCardKind(row.kind, row.status, row.mark);
const LINK_KIND_LIST = "source, arrow or from";
/** A link as the agent is told it: "c4 → c2 (source)", "c1 → c3 "because"", "c5 → c4 (from)". */
const linkWord = (kind: BoardLinkKind, label: string) => (kind === "arrow" ? (label ? ` "${label}"` : "") : ` (${kind})`);
const who = (actor: string) => (actor === "user" ? "the user" : actor === "rye" ? "Rye" : `agent ${actor}`);
const oneLine = (s: string, max: number) => s.replace(/\s+/g, " ").trim().slice(0, max);

function newId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** Board ids are `b` and 12 hex digits: safe in an address and never mistaken for a page's. */
export const BOARD_ID_RE = /^b[0-9a-f]{12}$/;

export class BoardsService {
  private db: BoardStore | null = null;
  private readonly listeners = new Map<string, Set<(e: BoardEvent) => void>>();
  private readonly anyListeners = new Set<(e: BoardEvent) => void>();

  constructor(private readonly options: BoardsServiceOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** The store if `board.db` exists (opening it then); null before the first board. */
  store(): BoardStore | null {
    if (this.db) return this.db;
    if (!existsSync(this.options.dbPath)) return null;
    this.db = new BoardStore(this.options.dbPath);
    return this.db;
  }

  private open(): BoardStore {
    return this.store() ?? (this.db = new BoardStore(this.options.dbPath));
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  // ── Events ───────────────────────────────────────────────────────────────

  /** Changes to one board (its page follows them), or to every board (`*`). */
  subscribe(boardId: string, fn: (e: BoardEvent) => void): () => void {
    if (boardId === "*") {
      this.anyListeners.add(fn);
      return () => this.anyListeners.delete(fn);
    }
    const set = this.listeners.get(boardId) ?? new Set();
    set.add(fn);
    this.listeners.set(boardId, set);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(boardId);
    };
  }

  private emit(e: BoardEvent): void {
    const id = "boardId" in e ? e.boardId : "";
    for (const fn of [...(this.listeners.get(id) ?? []), ...this.anyListeners]) {
      try {
        fn(e);
      } catch {
        // A listener that failed (a closed stream) is its own problem.
      }
    }
  }

  private changed(boardId: string, actor: string): void {
    const v = this.db?.version(boardId);
    if (v) this.emit({ type: "changed", boardId, version: v.version, revision: v.revision, actor });
  }

  // ── Boards ───────────────────────────────────────────────────────────────

  list(): BoardSummary[] {
    const db = this.store();
    if (!db) return [];
    db.purge(this.now() - DELETED_KEEP_MS);
    return db.listBoards();
  }

  private boardOrThrow(db: BoardStore | null, id: string) {
    const row = db && BOARD_ID_RE.test(id) ? db.boardRow(id) : null;
    if (!db || !row) throw new BoardError("There is no such board.", 404, "not_found");
    return row;
  }

  get(id: string): BoardDetail {
    const db = this.store();
    const row = this.boardOrThrow(db, id);
    const summary = db!.boardSummary(id)!;
    return { ...summary, version: row.version, cards: db!.cardRows(id).map(cardFromRow), links: db!.linkRows(id).map(linkFromRow), arrows: db!.arrowRows(id).map(arrowFromRow) };
  }

  /** The board a chat is docked in (a deleted board counts as none). */
  boardForChat(chatId: string | undefined | null): string | null {
    if (!chatId) return null;
    const db = this.store();
    const id = db?.boardOfChat(chatId) ?? null;
    return id && db!.boardRow(id) ? id : null;
  }

  create(body: { title?: unknown }): BoardDetail {
    const title = typeof body.title === "string" && body.title.trim() ? oneLine(body.title, BOARD_TITLE_CHARS) : "Untitled board";
    const db = this.open();
    const id = newId("b");
    const now = this.now();
    db.createBoard(id, title, now);
    this.attachNewChat(db, id, title);
    this.options.log?.(`[boards] created ${id}`);
    this.changed(id, "user");
    return this.get(id);
  }

  private attachNewChat(db: BoardStore, id: string, title: string): string | null {
    const chatId = this.options.chats?.create(id, title) ?? null;
    if (chatId) db.addChat(id, chatId, this.now());
    return chatId;
  }

  /** A new chat for a board whose chat was deleted (size A has one at a time). */
  startChat(id: string): BoardDetail {
    const db = this.store();
    const row = this.boardOrThrow(db, id);
    const live = db!.chatsOf(id).filter((c) => this.options.chats?.exists(c) ?? true);
    if (live.length === 0) this.attachNewChat(db!, id, row.title);
    this.changed(id, "user");
    return this.get(id);
  }

  rename(id: string, body: { title?: unknown }): BoardDetail {
    const db = this.store();
    this.boardOrThrow(db, id);
    if (typeof body.title !== "string" || !body.title.trim()) throw new BoardError("A board needs a title.");
    db!.setTitle(id, oneLine(body.title, BOARD_TITLE_CHARS), this.now());
    this.changed(id, "user");
    return this.get(id);
  }

  /**
   * Files a board in a chat folder, or unfiles it (null). `exists` says whether a folder id is real (the chat folders
   * live in chat-folders.json, which this service doesn't read). Nothing else about the board changes: no history, no
   * event, no `updated_at`, as moving a chat into a folder changes nothing else about it.
   */
  setFolder(id: string, folderId: unknown, exists: (folderId: string) => boolean): BoardSummary {
    const db = this.store();
    this.boardOrThrow(db, id);
    if (folderId !== null && (typeof folderId !== "string" || !exists(folderId))) throw new BoardError("folder_id must be an existing folder id or null.");
    db!.setFolder(id, folderId ?? "");
    return db!.boardSummary(id)!;
  }

  /** A chat folder was deleted: its boards are unfiled, as its chats are. Never creates board.db. */
  unfileFolder(folderId: string): string[] {
    return this.store()?.unfileFolder(folderId) ?? [];
  }

  /**
   * Deletes a board for a week (restore undoes it). Its chat is not deleted: it leaves the board and is a plain chat
   * in the chat list again, until the board is restored. Returns the chats that left.
   */
  remove(id: string): { chatIds: string[] } {
    const db = this.store();
    this.boardOrThrow(db, id);
    db!.setDeleted(id, this.now());
    const chatIds = db!.chatsOf(id);
    for (const chatId of chatIds) this.options.chats?.setBoard(chatId, null);
    this.emit({ type: "deleted", boardId: id });
    return { chatIds };
  }

  restore(id: string): BoardDetail {
    const db = this.store();
    const row = db && BOARD_ID_RE.test(id) ? db.boardRow(id, { deleted: true }) : null;
    if (!db || !row) throw new BoardError("There is no such board.", 404, "not_found");
    db.setDeleted(id, null);
    for (const chatId of db.chatsOf(id)) {
      // A chat docked in another board since (it can't be, in size A) or deleted is left alone.
      if (this.options.chats?.exists(chatId) && db.boardOfChat(chatId) === id) this.options.chats.setBoard(chatId, id);
    }
    this.changed(id, "user");
    return this.get(id);
  }

  /**
   * One-off repair of chats docked in a board that isn't theirs (`attached`: every chat whose board_id is set). A
   * board's own chat is the first existing chat its `board_chats` records (the one made with it, or by Start a new
   * chat; size A has one). Only that chat keeps its board_id, and only while the board isn't deleted (deleting clears
   * it; restoring sets it again). Any other chat naming the board has board_id cleared, so it is a plain chat in the
   * sidebar again, and any other chat recorded beside the own one is unrecorded (else the board's agent would run in
   * it, and restoring the board would dock it again). A board recording no chat takes a lone chat naming it as its own
   * (and records it); several are all let go, and the board offers "Start a new chat". No chat, card or board is
   * deleted. Runs once, remembered in board.db's meta (`chat_links_repaired`); without board.db no board exists, so
   * every link is cleared.
   */
  repairChatLinks(attached: Array<{ id: string; boardId: string }>): { detached: Array<{ chatId: string; boardId: string }>; recorded: string[]; unrecorded: Array<{ chatId: string; boardId: string }> } {
    const out = { detached: [] as Array<{ chatId: string; boardId: string }>, recorded: [] as string[], unrecorded: [] as Array<{ chatId: string; boardId: string }> };
    const db = this.store();
    if (db?.meta(REPAIR_KEY)) return out;
    const exists = (chatId: string) => this.options.chats?.exists(chatId) ?? true;
    const claimants = new Map<string, string[]>();
    for (const c of attached) claimants.set(c.boardId, [...(claimants.get(c.boardId) ?? []), c.id]);
    const boards = new Set([...claimants.keys(), ...(db?.boardsWithChats() ?? [])]);
    for (const boardId of boards) {
      const row = db?.boardRow(boardId, { deleted: true }) ?? null;
      const chatIds = claimants.get(boardId) ?? [];
      let own: string | null = null;
      if (row && db) {
        const recorded = db.chatsOf(boardId);
        own = recorded.find(exists) ?? null;
        if (!own && chatIds.length === 1) {
          own = chatIds[0];
          db.addChat(boardId, own, this.now());
          out.recorded.push(own);
        }
        for (const chatId of recorded) {
          if (chatId === own || !exists(chatId)) continue;
          db.unlinkChat(boardId, chatId);
          out.unrecorded.push({ chatId, boardId });
        }
      }
      const docked = row && row.deleted_at === null ? own : null;
      for (const chatId of chatIds) {
        if (chatId === docked) continue;
        this.options.chats?.setBoard(chatId, null);
        out.detached.push({ chatId, boardId });
      }
    }
    db?.setMeta(REPAIR_KEY, String(this.now()));
    for (const d of out.detached) this.options.log?.(`[boards] repair: chat ${d.chatId} is not board ${d.boardId}'s own chat (or the board is gone); cleared its board_id, it is a plain chat again`);
    for (const d of out.unrecorded) this.options.log?.(`[boards] repair: chat ${d.chatId} was recorded beside board ${d.boardId}'s own chat; unrecorded it`);
    for (const id of out.recorded) this.options.log?.(`[boards] repair: recorded chat ${id} as its board's own chat`);
    return out;
  }

  /** A chat was deleted: its board forgets it and keeps every card. */
  chatRemoved(chatId: string): void {
    const db = this.store();
    const board = db?.removeChat(chatId);
    if (board) this.changed(board, "user");
  }

  // ── Cards ────────────────────────────────────────────────────────────────

  /** Applies operations as one group, all or nothing. */
  apply(id: string, ops: BoardOp[], ctx: ApplyContext): ApplyResult {
    const db = this.store();
    this.boardOrThrow(db, id);
    if (!Array.isArray(ops) || ops.length === 0) throw new BoardError("Nothing to do: give at least one operation.");
    if (ops.length > MAX_OPS) throw new BoardError(`At most ${MAX_OPS} operations at once.`);
    const joining = typeof ctx.continueGroup === "string" && /^g[0-9a-f]{12}$/.test(ctx.continueGroup) && db!.latestGroup(id, ctx.actor) === ctx.continueGroup;
    const group = joining ? ctx.continueGroup! : newId("g");
    const now = this.now();
    const result = db!.transaction(() => new Batch(db!, id, group, ctx, now, this.options, joining).run(ops));
    this.changed(id, ctx.actor);
    // Only an address the user added is read for its preview (never one an agent chose).
    if (ctx.actor === "user") this.previewLinks(id, result.added);
    return result;
  }

  private readonly previewing = new Set<string>();

  /** Reads each new address card's page in the background (boards/link-preview.ts); a failure leaves a plain link. */
  private previewLinks(boardId: string, added: BoardCard[]): void {
    const fetcher = this.options.linkPreview;
    if (!fetcher) return;
    for (const card of added) {
      const link = card.data.link;
      if (card.kind !== "link" || link?.type !== "url" || link.preview) continue;
      const key = `${boardId}:${card.id}`;
      if (this.previewing.has(key)) continue;
      this.previewing.add(key);
      void fetcher(link.ref)
        .then((preview) => {
          if (preview) this.setLinkPreview(boardId, card.id, link.ref, preview);
        })
        .catch((err) => this.options.log?.(`[boards] link preview failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => this.previewing.delete(key));
    }
  }

  /**
   * A page's preview on its card. Not a change anyone made: no history, no new `rev` (so undoing the card's add still
   * works), only the version moves so the pages redraw it. A card removed or pointed elsewhere since is left alone.
   */
  setLinkPreview(boardId: string, cardId: number, ref: string, preview: BoardLinkPreview): boolean {
    const db = this.store();
    const row = db?.cardRow(boardId, cardId);
    if (!db || !row || row.deleted_at !== null) return false;
    const data = JSON.parse(row.data || "{}") as BoardCardData;
    if (data.link?.type !== "url" || data.link.ref !== ref) return false;
    data.link = { ...data.link, preview };
    // A card still at a plain link's size grows to show it (a size the user chose is kept); the others make room.
    const plain = row.w === CARD_SIZES.link.w && row.h === CARD_SIZES.link.h;
    const size = plain ? LINK_PREVIEW_SIZES[preview.image && preview.imageKind === "image" ? "image" : "text"] : { w: row.w, h: row.h };
    db.transaction(() => {
      db.putCard({ ...row, data: JSON.stringify(data), w: size.w, h: size.h });
      if (plain) {
        const rows = db.cardRows(boardId);
        const hidden = hiddenInStacks(rows.map(cardFromRow));
        const rects = rows.filter((r) => !hidden.has(r.id)).map((r) => ({ id: r.id, x: r.x, y: r.y, w: r.w, h: r.h, pinned: r.pinned === 1 }));
        for (const [id, at] of settleCards(rects, { hold: new Set([cardId]) })) {
          const other = db.cardRow(boardId, id)!;
          db.putCard({ ...other, x: at.x, y: at.y });
        }
      }
      db.bump(boardId, this.now(), false);
    });
    this.changed(boardId, "user");
    return true;
  }

  /**
   * The user moved or resized cards: each is pinned where they left it, and the others settle round it. Moves are
   * not changes the agent is told about.
   */
  move(id: string, moves: Array<{ card: number; x: number; y: number; w?: number; h?: number; pinned?: boolean }>, actor = "user"): ApplyResult {
    const db = this.store();
    this.boardOrThrow(db, id);
    if (!Array.isArray(moves) || moves.length === 0 || moves.length > 500) throw new BoardError("Give the cards to move.");
    const group = newId("g");
    const now = this.now();
    const result = db!.transaction(() => new Batch(db!, id, group, { actor }, now, this.options).moves(moves));
    this.changed(id, actor);
    return result;
  }

  /**
   * Undo one group: `group` (an agent's call, from History), or the latest of `actor`'s that isn't undone (the user's
   * ⌘Z). Rows that changed again since are left as they are (`kept`).
   */
  undo(id: string, opts: { group?: string; actor?: string }): { group: string | null; restored: number; kept: number } {
    const db = this.store();
    this.boardOrThrow(db, id);
    const group = opts.group ?? db!.latestGroup(id, opts.actor ?? "user");
    if (!group) return { group: null, restored: 0, kept: 0 };
    const ops = db!.groupOps(id, group);
    if (ops.length === 0) throw new BoardError("There is no such change.", 404, "not_found");
    if (ops.some((o) => o.undone)) throw new BoardError("That change was already undone.", 409, "undone");
    const now = this.now();
    const out = db!.transaction(() => new Batch(db!, id, `undo:${group}`, { actor: opts.actor ?? "user", summary: `Undid: ${ops[0].group_summary}` }, now, this.options).undo(group, ops));
    this.changed(id, opts.actor ?? "user");
    return { group, ...out };
  }

  history(id: string, limit = 30): BoardHistoryEntry[] {
    const db = this.store();
    this.boardOrThrow(db, id);
    return db!.history(id, Math.min(Math.max(limit, 1), 100));
  }

  /** A card by number, for the references and the tools. */
  card(id: string, number: number): BoardCard | null {
    const db = this.store();
    if (!db || !db.boardRow(id)) return null;
    const row = db.cardByNumber(id, number);
    return row ? cardFromRow(row) : null;
  }

  /** What a chat's agent was last shown of the board, and recording what it is shown now (boards/context.ts). */
  seen(id: string, chatId: string): number | null {
    return this.store()?.seen(id, chatId) ?? null;
  }

  setSeen(id: string, chatId: string, revision: number): void {
    this.store()?.setSeen(id, chatId, revision);
  }

  changesSince(id: string, revision: number, chatId: string): string[] {
    return (this.store()?.changesSince(id, revision, { chatId, notActor: "user" }) ?? []).map((c) => c.note);
  }

  /**
   * The chat attachments image and file cards hold, wherever undo or a restore could bring them back (BoardStore
   * `attachmentIds`): the attachments' prune keeps them. Empty before the first board (nothing is created).
   */
  referencedAttachmentIds(): Set<string> {
    return this.store()?.attachmentIds() ?? new Set();
  }
}

/** The card's row as JSON, for history. */
const snap = (row: CardRow | LinkRow | null) => (row ? JSON.stringify(row) : null);

/** One group's work inside its transaction. A BoardError anywhere rolls everything back. */
class Batch {
  private readonly lines: string[] = [];
  private readonly added: number[] = [];
  private readonly named = new Map<string, number>();
  private noteCount = 0;
  private revision = 0;
  private summaryParts: string[] = [];

  constructor(
    private readonly db: BoardStore,
    private readonly boardId: string,
    private readonly group: string,
    private readonly ctx: ApplyContext,
    private readonly now: number,
    private readonly options: BoardsServiceOptions,
    /** Saves of one editing session after its first: this group already has rows, and a card's row is folded into. */
    private readonly joining = false,
  ) {}

  /** This group's earlier row for a card or link (only while joining an editing session's group). */
  private priorRow(target: "card" | "link", id: number): OpRow | undefined {
    if (!this.joining) return undefined;
    return this.db.groupOps(this.boardId, this.group).find((o) => o.target === target && (o.before || o.after) && (JSON.parse((o.after ?? o.before)!) as { id: number }).id === id);
  }

  private record(target: "card" | "link", before: CardRow | LinkRow | null, after: CardRow | LinkRow | null, note: string | null): void {
    if (note) this.noteCount++;
    const prior = before || after ? this.priorRow(target, (after ?? before)!.id) : undefined;
    if (prior) {
      // One row per card per session: its state before the session and after this save, so undo takes the session
      // back whole. A card made and taken away within the session leaves no row at all.
      if (prior.before === null && after?.deleted_at !== null && after?.deleted_at !== undefined) {
        this.db.deleteOp(prior.seq);
        if (note) this.noteCount--;
      } else this.db.updateOp(prior.seq, snap(after), note ?? prior.note);
      return;
    }
    this.db.addOp({
      board_id: this.boardId,
      at: this.now,
      actor: this.ctx.actor,
      chat_id: this.ctx.chatId ?? null,
      group_id: this.group,
      group_summary: "",
      target,
      before: snap(before),
      after: snap(after),
      note,
      // Set for the whole group once it is known (finish).
      revision: 0,
      undone: 0,
    });
  }

  private finish(): ApplyResult {
    const content = this.noteCount > 0;
    this.revision = this.db.bump(this.boardId, this.now, content);
    // A session's later saves keep the name its first gave the group ("Added 1 card").
    const earlier = this.joining
      ? (this.db.db.query("SELECT group_summary FROM ops WHERE board_id = ? AND group_id = ? AND group_summary != '' LIMIT 1").get(this.boardId, this.group) as { group_summary: string } | null)?.group_summary
      : undefined;
    const summary = this.ctx.summary ?? earlier ?? summarize(this.summaryParts);
    this.db.db.query("UPDATE ops SET revision = ?, group_summary = ? WHERE board_id = ? AND group_id = ?").run(this.revision, summary, this.boardId, this.group);
    const v = this.db.version(this.boardId)!;
    return {
      group: this.group,
      lines: this.lines,
      added: this.added.map((id) => cardFromRow(this.db.cardRow(this.boardId, id)!)),
      moved: this.movedOut,
      version: v.version,
      revision: v.revision,
    };
  }

  private movedOut: Array<{ id: number; x: number; y: number }> = [];

  private resolve(ref: string | number, what: string): CardRow {
    if (typeof ref === "string" && this.named.has(ref)) return this.db.cardRow(this.boardId, this.named.get(ref)!)!;
    const n = parseCardRef(ref);
    const row = n === null ? null : this.db.cardByNumber(this.boardId, n);
    if (!row) {
      const known = this.db.cardRows(this.boardId).map((r) => cardRef(r.number));
      const near = known.slice(-8).join(", ");
      throw new BoardError(`${what} ${JSON.stringify(ref)} doesn't exist on this board.${near ? ` Cards: ${near}${known.length > 8 ? ", …" : ""}.` : " The board has no cards."}`, 404, "not_found");
    }
    return row;
  }

  /** The agent's rule: a card the user made or pinned is changed only when the user pointed at it. */
  private mayChange(row: CardRow, verb: string): void {
    if (!this.ctx.agent || isAgent(row.created_by)) return;
    if (this.ctx.agent.pointed.has(row.id)) return;
    throw new BoardError(`${cardRef(row.number)} is the user's card: you may ${verb} it only when the user's message points at it. Add a new card or ask them instead.`, 403, "not_yours");
  }

  run(ops: BoardOp[]): ApplyResult {
    for (const [i, op] of ops.entries()) {
      try {
        this.one(op);
      } catch (err) {
        if (err instanceof BoardError) throw new BoardError(`Operation ${i + 1} (${(op as { op?: string })?.op ?? "?"}): ${err.message}`, err.status, err.code);
        throw err;
      }
    }
    this.layout(new Set(this.added));
    return this.finish();
  }

  private one(op: BoardOp): void {
    if (!op || typeof op !== "object") throw new BoardError("Each operation must be an object.");
    switch (op.op) {
      case "add":
        return this.add(op);
      case "update":
        return this.update(op);
      case "remove":
        return this.remove(op);
      case "link":
        return this.link(op);
      case "unlink":
        return this.unlink(op);
      case "arrow":
      case "arrow-end":
      case "arrow-move":
      case "arrow-remove":
      case "label":
        // Drawn arrows are the user's: the agent links cards instead (and so can't move or remove these; it labels a
        // link with the link operation).
        if (isAgent(this.ctx.actor)) throw new BoardError(`Unknown operation "${op.op}": use add, update, remove, link or unlink.`);
        if (op.op === "arrow") return this.drawArrow(op);
        if (op.op === "arrow-end") return this.moveArrowEnd(op);
        if (op.op === "arrow-move") return this.moveArrow(op);
        if (op.op === "label") return this.labelArrow(op);
        return this.removeArrow(op);
      case "stack":
      case "unstack":
      case "stack-name":
      case "stack-order":
        // Piling cards is the user's arrangement: the agent places nothing.
        if (isAgent(this.ctx.actor)) throw new BoardError(`Unknown operation "${op.op}": use add, update, remove, link or unlink.`);
        if (op.op === "stack-order") return this.orderStack(op);
        return op.op === "stack" ? this.stack(op) : op.op === "unstack" ? this.unstack(op) : this.nameStack(op);
      default:
        throw new BoardError(`Unknown operation "${String((op as { op?: unknown }).op)}": use add, update, remove, link or unlink.`);
    }
  }

  private add(given: Extract<BoardOp, { op: "add" }>): void {
    // A question or a finding (the old kinds) is a note marked as one.
    const legacy = given.kind === "question" || given.kind === "finding";
    const op = { ...given, kind: (legacy ? "note" : given.kind) as BoardCardKind };
    if (!BOARD_CARD_KINDS.includes(op.kind)) throw new BoardError(`kind must be one of ${BOARD_CARD_KINDS.join(", ")}.`);
    if (op.at && isAgent(this.ctx.actor)) throw new BoardError("Cards are placed by Rye; give no position.");
    // An agent's note states something unless it says otherwise: a claim, which shows "No source yet" until it cites one.
    const mark: BoardNoteMark = op.mark !== undefined
      ? cleanMark(op.kind, op.mark)
      : legacy
        ? markFromStatus(given.kind, op.status)
        : op.kind === "note" && isAgent(this.ctx.actor)
          ? "claim"
          : "";
    let data = cleanData(op.kind, op.data ?? {}, this.ctx.actor);
    if (op.resultId !== undefined) {
      if (op.kind !== "result") throw new BoardError("resultId is for a result card.");
      const stored = typeof op.resultId === "string" && /^res_[a-zA-Z0-9]{1,40}$/.test(op.resultId) ? this.options.result?.(op.resultId, this.ctx.sessionId) : null;
      if (!stored) throw new BoardError(`No stored result ${JSON.stringify(op.resultId)} in this chat (results expire after 7 days).`, 404, "not_found");
      data = { ...data, result: copyResult(stored, op.resultId, this.now) };
    }
    if (op.kind === "result" && !data.result) throw new BoardError("A result card needs resultId (a stored result, res_…) or its rows.");
    if (op.kind === "chart" && !data.chart) throw new BoardError("A chart card needs data.chart (a chart spec).");
    if (op.kind === "link" && !data.link) throw new BoardError("A link card needs data.link {type, ref}.");
    if (isAttachmentKind(op.kind)) {
      if (isAgent(this.ctx.actor)) throw new BoardError("Images and files are added by the user, dropped on the board.");
      if (!data.attachment) throw new BoardError(`An ${op.kind} card needs data.attachment: an uploaded file (att_…).`);
      data = { ...data, attachment: this.storedAttachment(data.attachment) };
      if (op.kind === "image" && data.attachment!.kind !== "image") throw new BoardError(`${data.attachment!.name} isn't an image: add it as a file.`);
    }
    // A note or a text label is just its text: no title is made up for it.
    const title = oneLine(String(op.title ?? ""), BOARD_CARD_TITLE_CHARS) || (isTextOnlyKind(op.kind) ? "" : defaultTitle(op.kind, data));
    const body = typeof op.body === "string" ? op.body.slice(0, BOARD_CARD_BODY_CHARS) : "";
    if (isTextOnlyKind(op.kind) && !title && !body.trim()) throw new BoardError(`A ${op.kind === "text" ? "text label" : "note"} needs its text: give body.`);
    const color = cleanColor(op.kind, op.color);
    const links = (op.links ?? []).map((l) => {
      const kind = readLinkKind(l?.kind);
      if (!kind) throw new BoardError(`A link's kind is ${LINK_KIND_LIST}.`);
      if (kind === "source" && op.kind !== "note") throw new BoardError("Only a note cites sources.");
      return { to: this.resolve(l.to, "Card"), kind, label: cleanLabel(l.label) };
    });
    const size = sizeFor(op.kind, data);
    const number = this.db.nextCardNumber(this.boardId);
    const source: BoardCardSource = op.source ?? { via: isAgent(this.ctx.actor) ? "agent" : "user", ...(this.ctx.chatId ? { chatId: this.ctx.chatId } : {}) };
    const row: Omit<CardRow, "id"> = {
      board_id: this.boardId,
      number,
      kind: op.kind,
      title,
      body,
      status: "",
      mark,
      data: JSON.stringify(data),
      source: JSON.stringify(source),
      x: op.at ? Math.round(op.at.x) : 0,
      y: op.at ? Math.round(op.at.y) : 0,
      w: size.w,
      h: size.h,
      pinned: op.at ? 1 : 0,
      color,
      rev: 1,
      created_by: this.ctx.actor,
      updated_by: this.ctx.actor,
      created_at: this.now,
      updated_at: this.now,
      deleted_at: null,
    };
    // An arrow to a question makes the new note an answer: it goes beside the question.
    const answers = (l: { to: CardRow; kind: BoardLinkKind }) => l.kind === "arrow" && op.kind === "note" && !isQuestionMark(mark) && isQuestionMark(rowCard(l.to).mark) && rowCard(l.to).kind === "note";
    if (!op.at) {
      const anchors: LayoutAnchor[] = links.map((l) => ({ id: l.to.id, side: anchorSide(answers(l) ? "answers" : l.kind, true) }));
      const at = placeCard(this.rects(), size, anchors);
      row.x = at.x;
      row.y = at.y;
    }
    const id = this.db.putCard(row);
    if (typeof op.as === "string" && op.as) this.named.set(op.as, id);
    const after = this.db.cardRow(this.boardId, id)!;
    this.added.push(id);
    for (const l of links) this.putLink(id, l.to.id, l.kind, l.label);
    // "source c2, c3, answers c1, from c4, arrow to c5 "because"".
    const refs = (list: typeof links) => list.map((l) => cardRef(l.to.number)).join(", ");
    const sources = links.filter((l) => l.kind === "source");
    const answered = links.filter(answers);
    const parts = [
      ...(sources.length ? [`source${sources.length === 1 ? "" : "s"} ${refs(sources)}`] : []),
      ...(answered.length ? [`answers ${refs(answered)}`] : []),
      ...links.filter((l) => l.kind === "from").map((l) => `from ${cardRef(l.to.number)}`),
      ...links.filter((l) => l.kind === "arrow" && !answered.includes(l)).map((l) => `arrow to ${cardRef(l.to.number)}${l.label ? ` "${l.label}"` : ""}`),
      ...(mark === "claim" && !sources.length ? ["no source yet"] : []),
    ];
    const tail = parts.length ? `, ${parts.join(", ")}` : "";
    const word = cardWord(op.kind, mark);
    this.record("card", null, after, `added ${cardRef(number)} ${word} "${cardLabel({ title, body }, 80)}"${tail} (by ${who(this.ctx.actor)})`);
    this.lines.push(`Added ${cardRef(number)} (${word}${tail}).`);
    this.summaryParts.push(op.kind === "text" ? "add-text" : op.kind === "image" ? "add-image" : op.kind === "file" ? "add-file" : "add");
  }

  /**
   * A dropped file as the attachments store knows it: name, type, size and a PDF's or text file's first lines come
   * from the store, never the page; only an image's pixel size is the page's (the store doesn't read it).
   */
  private storedAttachment(given: BoardAttachment): BoardAttachment {
    const lookup = this.options.attachment;
    if (!lookup) return given;
    const found = lookup(given.id);
    if (!found) throw new BoardError("That file isn't uploaded (or it was removed): drop it again.", 404, "not_found");
    const preview = found.kind !== "image" && found.text ? found.text.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, BOARD_FILE_PREVIEW_CHARS) : "";
    return {
      id: given.id,
      name: oneLine(found.name, 200) || "file",
      mime: found.mime,
      kind: found.kind,
      size: found.size,
      ...(found.kind === "image" && given.width && given.height ? { width: given.width, height: given.height } : {}),
      ...(found.pages ? { pages: found.pages } : {}),
      ...(preview ? { preview } : {}),
    };
  }

  private update(op: Extract<BoardOp, { op: "update" }>): void {
    const before = this.resolve(op.card, "Card");
    const read = rowCard(before);
    const kind = read.kind;
    // Ticking a question answered (or opening it again) is anyone's: the agent may do it on the user's question too.
    const onlyMark = Object.keys(op).every((k) => k === "op" || k === "card" || k === "mark");
    const tick = onlyMark && isQuestionMark(read.mark) && typeof op.mark === "string" && isQuestionMark(op.mark);
    if (!tick) this.mayChange(before, "change");
    // A legacy question or finding is written as the note it is read as, its old status column kept.
    const next: CardRow = { ...before, kind, mark: read.mark };
    const changed: string[] = [];
    if (op.title !== undefined) {
      const t = oneLine(String(op.title), BOARD_CARD_TITLE_CHARS);
      if (!t && !isTextOnlyKind(kind)) throw new BoardError("A card's title can't be empty.");
      if (t !== before.title) changed.push("title");
      next.title = t;
    }
    let recoloured = false;
    if (op.color !== undefined) {
      next.color = cleanColor(kind, op.color);
      recoloured = next.color !== (before.color ?? "");
    }
    if (op.body !== undefined) {
      const b = String(op.body).slice(0, BOARD_CARD_BODY_CHARS);
      if (b !== before.body) changed.push("text");
      next.body = b;
    }
    const markGiven = op.mark !== undefined ? cleanMark(kind, op.mark) : op.status !== undefined && kind === "note" ? markFromStatus(read.mark === "claim" || read.mark === "ruled-out" ? "finding" : "question", op.status) : undefined;
    if (markGiven !== undefined) {
      if (markGiven !== read.mark) changed.push(markGiven ? `marked ${markWords[markGiven]}` : "mark cleared");
      next.mark = markGiven;
    }
    if (op.data !== undefined) {
      if (kind === "result" && isAgent(this.ctx.actor) && op.data.result) throw new BoardError("A result card's rows can't be rewritten; add a new result card.");
      if (op.data.attachment !== undefined) throw new BoardError("A card's file can't be changed: drop the new file on the board.");
      const prior = JSON.parse(before.data || "{}") as BoardCardData;
      const merged: BoardCardData = { ...prior, ...cleanData(kind, op.data, this.ctx.actor) };
      // A link still pointing at the same page keeps the preview read for it (only the server sets one).
      if (merged.link && prior.link?.preview && merged.link.type === prior.link.type && merged.link.ref === prior.link.ref) {
        merged.link = { ...merged.link, preview: prior.link.preview };
      }
      next.data = JSON.stringify(merged);
      if (next.data !== before.data) changed.push("data");
    }
    if (changed.length === 0 && !recoloured) {
      this.lines.push(`${cardRef(before.number)} unchanged.`);
      return;
    }
    next.rev = before.rev + 1;
    next.updated_by = this.ctx.actor;
    next.updated_at = this.now;
    this.db.putCard(next);
    // A colour alone is the user's arrangement, like a move: the agent isn't told. A note made earlier in this
    // editing session is still news of an added card.
    const made = this.priorRow("card", before.id)?.before === null;
    const label = cardLabel(next, 80);
    const note = changed.length === 0
      ? null
      : made
        ? `added ${cardRef(before.number)} ${cardWord(kind, next.mark ?? "")} "${label}" (by ${who(this.ctx.actor)})`
        : `updated ${cardRef(before.number)} (${changed.join(", ")}) "${label}" (by ${who(this.ctx.actor)})`;
    this.record("card", before, this.db.cardRow(this.boardId, before.id)!, note);
    this.lines.push(`Updated ${cardRef(before.number)} (${[...changed, ...(recoloured ? ["colour"] : [])].join(", ")}).`);
    this.summaryParts.push(changed.length ? "update" : "color");
  }

  private remove(op: Extract<BoardOp, { op: "remove" }>): void {
    const before = this.resolve(op.card, "Card");
    this.mayChange(before, "remove");
    this.db.putCard({ ...before, deleted_at: this.now, updated_by: this.ctx.actor, updated_at: this.now });
    this.record("card", before, this.db.cardRow(this.boardId, before.id)!, `removed ${cardRef(before.number)} "${cardLabel(before, 80)}" (by ${who(this.ctx.actor)})`);
    this.lines.push(`Removed ${cardRef(before.number)}.`);
    this.summaryParts.push("remove");
  }

  /**
   * A link between two cards, unless that link is there already: then only its label changes, when one is given
   * ("made", "relabelled", or "same").
   */
  private putLink(from: number, to: number, kind: BoardLinkKind, label?: string): "made" | "relabelled" | "same" {
    if (from === to) throw new BoardError("A card can't link to itself.");
    const existing = this.db.linkRows(this.boardId).find((l) => l.from_card === from && l.to_card === to && linkKindOf(l) === kind);
    if (existing) {
      if (label === undefined || label === (existing.label ?? "")) return "same";
      this.db.putLink({ ...existing, kind, label });
      this.record("link", existing, this.db.linkRow(this.boardId, existing.id), null);
      return "relabelled";
    }
    const id = this.db.putLink({ board_id: this.boardId, from_card: from, to_card: to, kind, label: label ?? "", created_by: this.ctx.actor, created_at: this.now, deleted_at: null });
    // The note is the card's own (`added … source c3`) or the link op's; the row alone is history.
    this.record("link", null, this.db.linkRow(this.boardId, id), null);
    return "made";
  }

  private link(op: Extract<BoardOp, { op: "link" }>): void {
    const kind = readLinkKind(op.kind ?? "arrow");
    if (!kind) throw new BoardError(`kind is ${LINK_KIND_LIST}.`);
    const from = this.resolve(op.from, "Card");
    const to = this.resolve(op.to, "Card");
    if (kind === "source" && rowCard(from).kind !== "note") throw new BoardError("Only a note cites sources: link from the note to its source.");
    const label = op.label === undefined ? undefined : cleanLabel(op.label);
    const done = this.putLink(from.id, to.id, kind, label);
    const pair = `${cardRef(from.number)} → ${cardRef(to.number)}${linkWord(kind, label ?? "")}`;
    if (done === "made") this.noteOnly(`linked ${pair} (by ${who(this.ctx.actor)})`);
    if (done === "relabelled") this.noteOnly(`${label ? "labelled" : "took the label off"} ${pair} (by ${who(this.ctx.actor)})`);
    this.lines.push(done === "made" ? `Linked ${pair}.` : done === "relabelled" ? `Labelled ${pair}.` : `${pair} was already linked.`);
    this.summaryParts.push(done === "relabelled" ? "label" : "link");
  }

  /** The user's label on an arrow or a link (by its row's id). A link's is news for the agent; a free arrow's isn't. */
  private labelArrow(op: Extract<BoardOp, { op: "label" }>): void {
    const before = this.arrowRow(op.arrow);
    const label = cleanLabel(op.label);
    if (label === (before.label ?? "")) {
      this.lines.push("Label unchanged.");
      return;
    }
    this.db.putLink({ ...before, label });
    const after = this.db.linkRow(this.boardId, before.id)!;
    this.record("link", before, after, this.linkNote(before, after));
    this.lines.push(label ? `Labelled the arrow "${label}".` : "Took the arrow's label off.");
    this.summaryParts.push("label");
  }

  private unlink(op: Extract<BoardOp, { op: "unlink" }>): void {
    const from = this.resolve(op.from, "Card");
    const to = this.resolve(op.to, "Card");
    const rows = this.db.linkRows(this.boardId).filter((l) => (l.from_card === from.id && l.to_card === to.id) || (l.from_card === to.id && l.to_card === from.id));
    if (rows.length === 0) throw new BoardError(`${cardRef(from.number)} and ${cardRef(to.number)} aren't linked.`, 404, "not_found");
    for (const row of rows) {
      this.db.putLink({ ...row, deleted_at: this.now });
      this.record("link", row, this.db.linkRow(this.boardId, row.id), null);
    }
    this.noteOnly(`unlinked ${cardRef(from.number)} and ${cardRef(to.number)} (by ${who(this.ctx.actor)})`);
    this.lines.push(`Unlinked ${cardRef(from.number)} and ${cardRef(to.number)}.`);
    this.summaryParts.push("unlink");
  }

  // ── The user's drawn arrows ──
  // A row of `links` whose end is a card or (card 0) a point. With both ends on cards it is a link like any other, and
  // the agent is told it was made or taken away; anything else about an arrow (drawing it loose, moving a free end) is
  // the user's drawing, recorded for undo with no note, so it bumps `version` and never `revision`.

  /** An end as given: a card's row (by number) or a point (rounded, on the board). */
  private end(raw: ArrowEndInput, what: string): { card: CardRow | null; x: number; y: number } {
    if (!raw || typeof raw !== "object") throw new BoardError(`${what} must be a card or a point.`);
    if ("card" in raw && raw.card !== undefined && raw.card !== null) return { card: this.resolve(raw.card, "Card"), x: 0, y: 0 };
    const { x, y } = raw as { x: unknown; y: unknown };
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) throw new BoardError(`${what} needs a card or a point {x, y}.`);
    return { card: null, x: Math.round(Math.min(Math.max(x, -COORD_MAX), COORD_MAX)), y: Math.round(Math.min(Math.max(y, -COORD_MAX), COORD_MAX)) };
  }

  private arrowRow(id: unknown): LinkRow {
    const row = typeof id === "number" && Number.isSafeInteger(id) ? this.db.linkRow(this.boardId, id) : null;
    if (!row || row.deleted_at !== null) throw new BoardError("There is no such arrow on this board.", 404, "not_found");
    return row;
  }

  /** What the agent is told when a row turns into a link, stops being one, or joins other cards ("" for none). */
  private linkNote(before: LinkRow | null, after: LinkRow): string | null {
    const live = (r: LinkRow | null) => !!r && r.deleted_at === null && !isFreeArrow(r);
    const num = (cardId: number) => this.db.cardRow(this.boardId, cardId)?.number ?? 0;
    const pair = (r: LinkRow) => `${cardRef(num(r.from_card))} → ${cardRef(num(r.to_card))}${linkWord(linkKindOf(r), r.label ?? "")}`;
    const by = `(by ${who(this.ctx.actor)})`;
    const was = live(before);
    const is = live(after);
    if (!was && is) return `linked ${pair(after)} ${by}`;
    if (was && !is) return `unlinked ${cardRef(num(before!.from_card))} and ${cardRef(num(before!.to_card))} ${by}`;
    if (was && is && (before!.from_card !== after.from_card || before!.to_card !== after.to_card || linkKindOf(before!) !== linkKindOf(after))) return `relinked ${pair(before!)} as ${pair(after)} ${by}`;
    if (was && is && (before!.label ?? "") !== (after.label ?? "")) return `${after.label ? "labelled" : "took the label off"} ${pair(after)} ${by}`;
    return null;
  }

  /** Writes an arrow's row as `next`; with both ends on cards it must be a link that doesn't exist yet. */
  private putArrow(before: LinkRow | null, next: Omit<LinkRow, "id"> & { id?: number }): LinkRow | null {
    if (next.from_card && next.from_card === next.to_card) throw new BoardError("A card can't link to itself.");
    if (!isFreeArrow(next) && next.deleted_at === null) {
      const same = this.db.linkRows(this.boardId).find((l) => l.id !== next.id && l.from_card === next.from_card && l.to_card === next.to_card && linkKindOf(l) === linkKindOf(next));
      if (same) {
        // Already linked that way: the arrow joins the link that is there.
        if (!before) return null;
        next = { ...next, deleted_at: this.now };
      }
    }
    const id = this.db.putLink(next);
    const after = this.db.linkRow(this.boardId, id)!;
    this.record("link", before, after, this.linkNote(before, after));
    return after;
  }

  private drawArrow(op: Extract<BoardOp, { op: "arrow" }>): void {
    const from = this.end(op.from, "from");
    const to = this.end(op.to, "to");
    // The user's arrows are plain (one style, an optional label): what an arrow means is in its words.
    const kind = readLinkKind(op.kind ?? "arrow");
    if (!kind) throw new BoardError(`kind is ${LINK_KIND_LIST}.`);
    if (kind === "source" && from.card && rowCard(from.card).kind !== "note") throw new BoardError("Only a note cites sources.");
    if (!from.card && !to.card && from.x === to.x && from.y === to.y) throw new BoardError("An arrow needs two different ends.");
    const row = this.putArrow(null, {
      board_id: this.boardId,
      from_card: from.card?.id ?? 0,
      to_card: to.card?.id ?? 0,
      kind,
      label: cleanLabel(op.label),
      created_by: this.ctx.actor,
      created_at: this.now,
      deleted_at: null,
      from_x: from.x,
      from_y: from.y,
      to_x: to.x,
      to_y: to.y,
    });
    const linked = row && !isFreeArrow(row);
    this.lines.push(linked ? `Linked ${cardRef(from.card!.number)} → ${cardRef(to.card!.number)}${linkWord(kind, row.label ?? "")}.` : row ? "Drew an arrow." : "Those cards were already linked.");
    this.summaryParts.push(linked ? "link" : "arrow");
  }

  private moveArrowEnd(op: Extract<BoardOp, { op: "arrow-end" }>): void {
    const before = this.arrowRow(op.arrow);
    if (op.end !== "from" && op.end !== "to") throw new BoardError('end is "from" or "to".');
    const at = this.end(op.to, op.end);
    const kind = op.kind === undefined ? linkKindOf(before) : readLinkKind(op.kind);
    if (!kind) throw new BoardError(`kind is ${LINK_KIND_LIST}.`);
    // A source moved onto a card that isn't a note can't cite: it becomes a plain arrow.
    const fromCard = op.end === "from" ? at.card : before.from_card ? this.db.cardRow(this.boardId, before.from_card) : null;
    const finalKind: BoardLinkKind = kind === "source" && fromCard && rowCard(fromCard).kind !== "note" ? "arrow" : kind;
    const keepKind = finalKind === linkKindOf(before) ? before.kind : finalKind;
    const next: LinkRow = op.end === "from"
      ? { ...before, kind: keepKind, from_card: at.card?.id ?? 0, from_x: at.x, from_y: at.y }
      : { ...before, kind: keepKind, to_card: at.card?.id ?? 0, to_x: at.x, to_y: at.y };
    // A free end left where it was (or an end left on its card) is no change.
    const unchanged = next.from_card === before.from_card && next.to_card === before.to_card && next.kind === before.kind
      && (next.from_card || (next.from_x === before.from_x && next.from_y === before.from_y))
      && (next.to_card || (next.to_x === before.to_x && next.to_y === before.to_y));
    if (unchanged) {
      this.lines.push("Arrow unchanged.");
      return;
    }
    if (!next.from_card && !next.to_card && next.from_x === next.to_x && next.from_y === next.to_y) throw new BoardError("An arrow needs two different ends.");
    const after = this.putArrow(before, next);
    this.lines.push(after && !isFreeArrow(after) && after.deleted_at === null ? "Linked the arrow's cards." : "Moved an arrow's end.");
    this.summaryParts.push(after && !isFreeArrow(after) && isFreeArrow(before) ? "link" : !isFreeArrow(before) && after && isFreeArrow(after) ? "unlink" : "arrow-move");
  }

  private moveArrow(op: Extract<BoardOp, { op: "arrow-move" }>): void {
    const before = this.arrowRow(op.arrow);
    if (!isFreeArrow(before)) throw new BoardError("A link between two cards moves with its cards.");
    const d = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(Math.max(v, -COORD_MAX), COORD_MAX)) : 0);
    const dx = d(op.dx);
    const dy = d(op.dy);
    if (dx === 0 && dy === 0) {
      this.lines.push("Arrow unchanged.");
      return;
    }
    const next: LinkRow = { ...before };
    if (!before.from_card) {
      next.from_x = (before.from_x ?? 0) + dx;
      next.from_y = (before.from_y ?? 0) + dy;
    }
    if (!before.to_card) {
      next.to_x = (before.to_x ?? 0) + dx;
      next.to_y = (before.to_y ?? 0) + dy;
    }
    this.putArrow(before, next);
    this.lines.push("Moved an arrow.");
    this.summaryParts.push("arrow-move");
  }

  private removeArrow(op: Extract<BoardOp, { op: "arrow-remove" }>): void {
    const before = this.arrowRow(op.arrow);
    this.db.putLink({ ...before, deleted_at: this.now });
    const after = this.db.linkRow(this.boardId, before.id)!;
    this.record("link", before, after, this.linkNote(before, after));
    this.lines.push("Removed an arrow.");
    this.summaryParts.push(isFreeArrow(before) ? "arrow-remove" : "unlink");
  }

  /** A history row that carries only a note for the agent (a link made or taken away). */
  private noteOnly(note: string): void {
    this.noteCount++;
    this.db.addOp({ board_id: this.boardId, at: this.now, actor: this.ctx.actor, chat_id: this.ctx.chatId ?? null, group_id: this.group, group_summary: "", target: "link", before: null, after: null, note, revision: 0, undone: 0 });
  }

  // ── Stacks: the user's piles (never the agent's). Recorded with no note, like a move: `version` only. ──

  /** The live cards of a stack, bottom to top: the last is the cover (`boardStacks` lists them the other way round). */
  private stackRows(stack: string): CardRow[] {
    if (!stack) return [];
    return this.db.cardRows(this.boardId).filter((r) => r.stack === stack).sort((a, b) => (a.stack_order ?? 0) - (b.stack_order ?? 0) || a.number - b.number);
  }

  private stack(op: Extract<BoardOp, { op: "stack" }>): void {
    if (!Array.isArray(op.cards) || op.cards.length === 0) throw new BoardError("Give the cards to stack.");
    if (op.cards.length > 100) throw new BoardError("At most 100 cards in one stack at once.");
    const onto = this.resolve(op.onto, "Card");
    const cards: CardRow[] = [];
    for (const ref of op.cards) {
      const row = this.resolve(ref, "Card");
      if (row.id !== onto.id && !cards.some((c) => c.id === row.id)) cards.push(row);
    }
    if (cards.length === 0) throw new BoardError("Stack at least one other card onto it.");
    const stack = onto.stack && this.stackRows(onto.stack).length > 1 ? onto.stack : newId("s");
    let order = Math.max(0, ...this.stackRows(stack).map((r) => r.stack_order ?? 0));
    // Cards joining a named stack take its name; a new stack starts with none (its cover's label).
    const name = this.stackRows(stack).find((r) => r.stack_name)?.stack_name ?? "";
    const put = (row: CardRow, stackOrder: number) => {
      const next: CardRow = { ...row, stack, stack_order: stackOrder, stack_name: name, x: onto.x, y: onto.y, pinned: 1, updated_at: this.now };
      this.db.putCard(next);
      this.record("card", row, this.db.cardRow(this.boardId, row.id)!, null);
    };
    // The card piled onto is at the bottom when it starts the stack; the ones put on it go on top, in order, so the
    // last of them is the new cover (as in Wren, where a card dropped on a stack becomes its first).
    if (onto.stack !== stack) put(onto, ++order);
    else if (!onto.pinned) put(onto, onto.stack_order ?? order);
    for (const row of cards) put(this.db.cardRow(this.boardId, row.id)!, ++order);
    const count = this.stackRows(stack).length;
    this.lines.push(`Stacked ${cards.length} card${cards.length === 1 ? "" : "s"} onto ${cardRef(onto.number)} (${count} in the stack).`);
    this.summaryParts.push("stack");
  }

  private unstack(op: Extract<BoardOp, { op: "unstack" }>): void {
    if (!Array.isArray(op.cards) || op.cards.length === 0) throw new BoardError("Give the cards to take out of their stack.");
    const rows: CardRow[] = [];
    for (const ref of op.cards) {
      const row = this.resolve(ref, "Card");
      if (row.stack && !rows.some((r) => r.id === row.id)) rows.push(row);
    }
    if (rows.length === 0) {
      this.lines.push("Those cards aren't in a stack.");
      return;
    }
    const at = op.at && rows.length === 1 && Number.isFinite(op.at.x) && Number.isFinite(op.at.y)
      ? { x: Math.round(Math.min(Math.max(op.at.x, -COORD_MAX), COORD_MAX)), y: Math.round(Math.min(Math.max(op.at.y, -COORD_MAX), COORD_MAX)) }
      : null;
    const stacks = new Set(rows.map((r) => r.stack!));
    const tops = new Set([...stacks].map((s) => this.stackRows(s).at(-1)?.id));
    for (const row of rows) {
      // Taken out to a spot: pinned there. Otherwise the top keeps the pile's place and the rest are placed round it.
      const next: CardRow = { ...row, stack: "", stack_order: 0, stack_name: "", updated_at: this.now, ...(at ?{ x: at.x, y: at.y, pinned: 1 } : tops.has(row.id) ? {} : { pinned: 0 }) };
      this.db.putCard(next);
      this.record("card", row, this.db.cardRow(this.boardId, row.id)!, null);
    }
    // A stack left with one card is no stack.
    for (const s of stacks) {
      const left = this.stackRows(s);
      if (left.length === 1) {
        this.db.putCard({ ...left[0], stack: "", stack_order: 0, stack_name: "", updated_at: this.now });
        this.record("card", left[0], this.db.cardRow(this.boardId, left[0].id)!, null);
      }
    }
    this.lines.push(`Took ${rows.length} card${rows.length === 1 ? "" : "s"} out of ${stacks.size === 1 ? "a stack" : `${stacks.size} stacks`}.`);
    this.summaryParts.push("unstack");
  }

  /** The stack a card is in renamed: written on each of its cards. Like a move, the agent isn't told. */
  private nameStack(op: Extract<BoardOp, { op: "stack-name" }>): void {
    if (typeof op.name !== "string") throw new BoardError("Give the stack's name (\"\" for its default).");
    const row = this.resolve(op.card, "Card");
    const members = this.stackRows(row.stack ?? "");
    if (members.length < 2) throw new BoardError(`${cardRef(row.number)} isn't in a stack.`);
    const name = op.name.replace(/\s+/g, " ").trim().slice(0, BOARD_STACK_NAME_CHARS);
    if (members.every((m) => (m.stack_name ?? "") === name)) return;
    for (const m of members) {
      this.db.putCard({ ...m, stack_name: name, updated_at: this.now });
      this.record("card", m, this.db.cardRow(this.boardId, m.id)!, null);
    }
    this.lines.push(name ? `Named the stack "${name}".` : "Gave the stack its default name back.");
    this.summaryParts.push("stack-name");
  }

  /**
   * A card moved within its stack (dragged in the opened group, Alt+arrow, "Make cover"): the cards' stored orders are
   * rewritten from the new order, cover first (`stackOrderFor`, only the ones that change). Like a move, the agent isn't
   * told; it bumps `version`, and History says whether the cover changed.
   */
  private orderStack(op: Extract<BoardOp, { op: "stack-order" }>): void {
    if (typeof op.index !== "number" || !Number.isFinite(op.index)) throw new BoardError("Give the place to move the card to (0 is the cover).");
    const row = this.resolve(op.card, "Card");
    const members = this.stackRows(row.stack ?? "").reverse();
    if (members.length < 2) throw new BoardError(`${cardRef(row.number)} isn't in a stack.`);
    const from = members.findIndex((m) => m.id === row.id);
    const order = moveInList(members, from, op.index);
    const to = order.findIndex((m) => m.id === row.id);
    const changes = stackOrderFor(order.map((m) => m.id), new Map(members.map((m) => [m.id, m.stack_order ?? 0])));
    if (to === from && changes.size === 0) return;
    for (const m of members) {
      const next = changes.get(m.id);
      if (next === undefined) continue;
      this.db.putCard({ ...m, stack_order: next, updated_at: this.now });
      this.record("card", m, this.db.cardRow(this.boardId, m.id)!, null);
    }
    const coverChanged = members[0].id !== order[0].id;
    this.lines.push(to === 0 ? `Made ${cardRef(row.number)} the stack's cover.` : `Moved ${cardRef(row.number)} to place ${to + 1} of ${order.length} in its stack.`);
    this.summaryParts.push(coverChanged ? "stack-cover" : "stack-order");
  }

  /** The cards' frames for placing and settling: a stack is its top card (the ones under it share its spot). */
  private rects() {
    const rows = this.db.cardRows(this.boardId);
    const hidden = hiddenInStacks(rows.map(cardFromRow));
    return rows.filter((r) => !hidden.has(r.id)).map((r) => ({ id: r.id, x: r.x, y: r.y, w: r.w, h: r.h, pinned: r.pinned === 1 }));
  }

  /** Settles the board with `hold` keeping their places; records every move in the group. */
  private layout(hold: ReadonlySet<number>): void {
    const moved = settleCards(this.rects(), { hold });
    for (const [id, at] of [...moved.entries()].sort((a, b) => a[0] - b[0])) {
      const before = this.db.cardRow(this.boardId, id)!;
      this.db.putCard({ ...before, x: at.x, y: at.y });
      this.record("card", before, this.db.cardRow(this.boardId, id)!, null);
      if (!this.added.includes(id)) this.movedOut.push({ id, x: at.x, y: at.y });
    }
  }

  moves(moves: Array<{ card: number; x: number; y: number; w?: number; h?: number; pinned?: boolean }>): ApplyResult {
    const held = new Set<number>();
    const unpinned: CardRow[] = [];
    for (const m of moves) {
      const before = this.db.cardRow(this.boardId, Number(m?.card));
      if (!before || before.deleted_at !== null) throw new BoardError(`There is no card ${m?.card} on this board.`, 404, "not_found");
      if (m.pinned === false) {
        // "Let Rye place it": unpinned and placed afresh beside what it links to.
        unpinned.push(before);
        continue;
      }
      const num = (v: unknown, fallback: number, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(Math.max(Math.round(v), lo), hi) : fallback);
      const next: CardRow = {
        ...before,
        x: num(m.x, before.x, -1_000_000, 1_000_000),
        y: num(m.y, before.y, -1_000_000, 1_000_000),
        w: num(m.w, before.w, CARD_MIN.w, CARD_MAX.w),
        h: num(m.h, before.h, CARD_MIN.h, CARD_MAX.h),
        pinned: 1,
        updated_at: this.now,
      };
      this.db.putCard(next);
      this.record("card", before, this.db.cardRow(this.boardId, before.id)!, null);
      held.add(before.id);
      // A pile moves whole: the cards under the one dragged go to its spot.
      if (before.stack && (next.x !== before.x || next.y !== before.y)) {
        for (const member of this.stackRows(before.stack)) {
          if (member.id === before.id || held.has(member.id) || (member.x === next.x && member.y === next.y)) continue;
          this.db.putCard({ ...member, x: next.x, y: next.y, pinned: 1, updated_at: this.now });
          this.record("card", member, this.db.cardRow(this.boardId, member.id)!, null);
          held.add(member.id);
        }
      }
    }
    for (const before of unpinned) {
      const links = this.db.linkRows(this.boardId).filter((l) => l.from_card === before.id || l.to_card === before.id);
      const anchors = links.map((l) => ({ id: l.from_card === before.id ? l.to_card : l.from_card, side: anchorSide(linkKindOf(l), l.from_card === before.id) }));
      const others = this.rects().filter((r) => r.id !== before.id);
      const at = placeCard(others, { w: before.w, h: before.h }, anchors);
      this.db.putCard({ ...before, x: at.x, y: at.y, pinned: 0, updated_at: this.now });
      this.record("card", before, this.db.cardRow(this.boardId, before.id)!, null);
      held.add(before.id);
    }
    this.layout(held);
    this.summaryParts.push(unpinned.length && !moves.some((m) => m.pinned !== false) ? "place" : moves.some((m) => m.w !== undefined || m.h !== undefined) ? "resize" : "move");
    return this.finish();
  }

  undo(group: string, ops: OpRow[]): { restored: number; kept: number } {
    let restored = 0;
    let kept = 0;
    /** Whether the undo changed anything the agent is told about (so the revision moves). */
    let content = false;
    const touched = new Set<number>();
    for (const op of [...ops].reverse()) {
      if (!op.before && !op.after) continue;
      if (op.target === "card") {
        const after = op.after ? (JSON.parse(op.after) as CardRow) : null;
        const before = op.before ? (JSON.parse(op.before) as CardRow) : null;
        const id = (after ?? before)!.id;
        const current = this.db.cardRow(this.boardId, id);
        if (!current || !after) continue;
        const positionOnly = before !== null && sameContent(before, after);
        const same = positionOnly
          ? current.x === after.x && current.y === after.y && current.w === after.w && current.h === after.h && current.pinned === after.pinned && (current.stack ?? "") === (after.stack ?? "") && (current.stack_order ?? 0) === (after.stack_order ?? 0) && (current.stack_name ?? "") === (after.stack_name ?? "")
          : current.rev === after.rev && current.deleted_at === after.deleted_at;
        if (!same) {
          kept++;
          continue;
        }
        if (positionOnly) {
          // A place, a size, a pin or a stack: the user's arrangement, put back as it was.
          this.db.putCard({ ...current, x: before!.x, y: before!.y, w: before!.w, h: before!.h, pinned: before!.pinned, stack: before!.stack ?? "", stack_order: before!.stack_order ?? 0, stack_name: before!.stack_name ?? "" });
          this.record("card", current, this.db.cardRow(this.boardId, id)!, null);
        } else if (!before) {
          // Undoing an add takes the card off the board.
          this.db.putCard({ ...current, deleted_at: this.now, updated_at: this.now });
          this.record("card", current, this.db.cardRow(this.boardId, id)!, `removed ${cardRef(current.number)} "${cardLabel(current, 80)}" (an undo by ${who(this.ctx.actor)})`);
        } else {
          this.db.putCard({ ...before, rev: current.rev + 1, x: before.deleted_at === null && current.deleted_at !== null ? before.x : current.x, y: before.deleted_at === null && current.deleted_at !== null ? before.y : current.y, updated_at: this.now });
          touched.add(id);
          this.record("card", current, this.db.cardRow(this.boardId, id)!, `${current.deleted_at !== null ? "restored" : "reverted"} ${cardRef(before.number)} "${cardLabel(before, 80)}" (an undo by ${who(this.ctx.actor)})`);
        }
        if (!positionOnly) content = true;
        restored++;
      } else {
        const after = op.after ? (JSON.parse(op.after) as LinkRow) : null;
        const before = op.before ? (JSON.parse(op.before) as LinkRow) : null;
        const id = (after ?? before)!.id;
        const current = this.db.linkRow(this.boardId, id);
        // Changed again since (moved, attached, removed): left as it is.
        if (!current || !after || !sameLinkRow(current, after)) {
          kept++;
          continue;
        }
        this.db.putLink(before ? { ...before } : { ...current, deleted_at: this.now });
        const now = this.db.linkRow(this.boardId, id)!;
        this.record("link", current, now, null);
        // Only a link between two cards appearing or going is news for the agent; an arrow's drawing isn't.
        if (linkKey(current) !== linkKey(now)) content = true;
        restored++;
      }
    }
    if (content) this.noteOnly(`undid a change (by ${who(this.ctx.actor)})`);
    this.db.markUndone(this.boardId, group);
    // A card that came back may sit on another: make room round it.
    this.layout(touched);
    this.finish();
    return { restored, kept };
  }
}

/** Two snapshots of a links row are the same arrow: same ends (cards or points), kind, label and deletion. */
function sameLinkRow(a: LinkRow, b: LinkRow): boolean {
  const pt = (v: number | null | undefined) => v ?? null;
  return a.from_card === b.from_card && a.to_card === b.to_card && a.kind === b.kind && (a.label ?? "") === (b.label ?? "") && a.deleted_at === b.deleted_at
    && (a.from_card !== 0 || (pt(a.from_x) === pt(b.from_x) && pt(a.from_y) === pt(b.from_y)))
    && (a.to_card !== 0 || (pt(a.to_x) === pt(b.to_x) && pt(a.to_y) === pt(b.to_y)));
}

/** A links row as the agent sees it: the link it is, with its label ("" when it is a free arrow or gone). */
const linkKey = (r: LinkRow) => (r.deleted_at === null && !isFreeArrow(r) ? `${r.from_card}>${r.to_card}:${linkKindOf(r)}:${r.label ?? ""}` : "");

function sameContent(a: CardRow, b: CardRow): boolean {
  return a.title === b.title && a.body === b.body && a.status === b.status && (a.mark ?? null) === (b.mark ?? null) && a.data === b.data && a.deleted_at === b.deleted_at && a.kind === b.kind && (a.color ?? "") === (b.color ?? "");
}

/** How a mark is said in history and in the agent's results ("marked answered"). */
const markWords: Record<BoardNoteMark, string> = { "": "plain", question: "a question", answered: "answered", claim: "needs a source", "ruled-out": "ruled out" };

/** A note's mark as given (`BOARD_NOTE_MARKS`; true/false words are not taken). Only a note has one. */
function cleanMark(kind: BoardCardKind, raw: unknown): BoardNoteMark {
  if (raw === undefined || raw === null || raw === "") return "";
  const m = String(raw).toLowerCase().trim().replace(/[\s_]+/g, "-");
  if (!isNoteMark(m)) throw new BoardError(`A note's mark is one of ${BOARD_NOTE_MARKS.filter(Boolean).join(", ")}, or "".`);
  if (kind !== "note") throw new BoardError("Only a note can be marked.");
  return m;
}

/** An old question's or finding's status as its mark: answered, refuted → ruled out, anything else open or a claim. */
function markFromStatus(kind: string, status: unknown): BoardNoteMark {
  const s = typeof status === "string" ? status.toLowerCase().trim() : "";
  if (kind === "question") return s === "answered" ? "answered" : "question";
  return s === "refuted" ? "ruled-out" : "claim";
}

/** An arrow's label: one line, at most `BOARD_LINK_LABEL_CHARS`; "" for none. */
function cleanLabel(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  return oneLine(String(raw), BOARD_LINK_LABEL_CHARS);
}

/** A note's colour: one of BOARD_NOTE_COLORS, or "" (the default, yellow). Other kinds have none. */
function cleanColor(kind: BoardCardKind, raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "";
  if (kind !== "note") throw new BoardError("Only a note has a colour.");
  const c = String(raw).toLowerCase().trim();
  if (!(BOARD_NOTE_COLORS as readonly string[]).includes(c)) throw new BoardError(`A note's colour is one of ${BOARD_NOTE_COLORS.join(", ")}.`);
  return c;
}

function summarize(parts: string[]): string {
  const count = (k: string) => parts.filter((p) => p === k).length;
  const out: string[] = [];
  const add = count("add") + count("add-text") + count("add-image") + count("add-file");
  const only = (k: string) => count(k) === add;
  if (add) {
    out.push(
      add === 1 && count("add-text") === 1
        ? "added a text label"
        : only("add-image")
          ? `added ${add === 1 ? "an image" : `${add} images`}`
          : only("add-file")
            ? `added ${add === 1 ? "a file" : `${add} files`}`
            : `added ${add} card${add === 1 ? "" : "s"}`,
    );
  }
  const upd = count("update");
  if (upd) out.push(`changed ${upd} card${upd === 1 ? "" : "s"}`);
  const rem = count("remove");
  if (rem) out.push(`removed ${rem} card${rem === 1 ? "" : "s"}`);
  const link = count("link") + count("unlink");
  if (link) out.push(`${count("link") ? "linked" : "unlinked"} ${link === 1 ? "two cards" : `${link} pairs`}`);
  if (count("move")) out.push("moved cards");
  if (count("resize")) out.push("resized a card");
  if (count("place")) out.push("let Rye place a card");
  if (count("color")) out.push(`recoloured ${count("color") === 1 ? "a note" : `${count("color")} notes`}`);
  if (count("arrow")) out.push(count("arrow") === 1 ? "drew an arrow" : `drew ${count("arrow")} arrows`);
  if (count("arrow-move")) out.push("moved an arrow");
  if (count("label")) out.push(count("label") === 1 ? "labelled an arrow" : `labelled ${count("label")} arrows`);
  if (count("arrow-remove")) out.push(count("arrow-remove") === 1 ? "removed an arrow" : `removed ${count("arrow-remove")} arrows`);
  if (count("stack")) out.push("stacked cards");
  if (count("stack-name")) out.push("renamed a stack");
  if (count("stack-cover")) out.push("changed a stack's cover");
  else if (count("stack-order")) out.push("reordered a stack");
  if (count("unstack")) out.push("took cards out of a stack");
  const s = out.join(", ") || "changed the board";
  return s[0].toUpperCase() + s.slice(1);
}

function cleanData(kind: BoardCardKind, raw: BoardCardData, actor: string): BoardCardData {
  if (typeof raw !== "object" || raw === null) throw new BoardError("data must be an object.");
  const out: BoardCardData = {};
  if (raw.chart !== undefined) {
    if (kind !== "chart") throw new BoardError("data.chart is for a chart card.");
    const text = typeof raw.chart === "string" ? raw.chart : JSON.stringify(raw.chart);
    if (!text || text.length > CHART_CHARS) throw new BoardError("The chart spec is missing or too long.");
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    } catch {
      throw new BoardError("data.chart must be a chart spec (a JSON object, as in a ```chart block).");
    }
    out.chart = text;
  }
  if (raw.link !== undefined) {
    if (kind !== "link") throw new BoardError("data.link is for a link card.");
    out.link = cleanLinkTarget(raw.link);
  }
  if (raw.attachment !== undefined) {
    if (!isAttachmentKind(kind)) throw new BoardError("data.attachment is for an image or file card.");
    if (isAgent(actor)) throw new BoardError("Images and files are added by the user, dropped on the board.");
    out.attachment = cleanAttachment(raw.attachment);
  }
  if (raw.result !== undefined) {
    if (kind !== "result") throw new BoardError("data.result is for a result card.");
    // The agent copies stored results by id (resultId); rows straight from a model are refused.
    if (isAgent(actor)) throw new BoardError("Give a stored result's id as resultId instead of its rows.");
    out.result = cleanResult(raw.result);
  }
  return out;
}

function cleanLinkTarget(raw: BoardLinkTarget): BoardLinkTarget {
  if (!raw || typeof raw !== "object" || !BOARD_LINK_TARGETS.includes(raw.type)) throw new BoardError(`A link's type is one of ${BOARD_LINK_TARGETS.join(", ")}.`);
  const ref = typeof raw.ref === "string" ? raw.ref.trim() : typeof raw.ref === "number" ? String(raw.ref) : "";
  if (!ref || ref.length > 2048 || /[\0\n]/.test(ref)) throw new BoardError("A link needs ref: what it points at.");
  if (raw.type === "url" && !/^https?:\/\//i.test(ref)) throw new BoardError("A URL link must start with http:// or https://.");
  if (raw.type === "task" && !/^\d{1,9}$/.test(ref)) throw new BoardError("A task link's ref is the task's id.");
  return {
    type: raw.type,
    ref,
    ...(typeof raw.label === "string" && raw.label.trim() ? { label: oneLine(raw.label, 200) } : {}),
    ...(typeof raw.sessionId === "string" && /^[\w-]{1,128}$/.test(raw.sessionId) ? { sessionId: raw.sessionId } : {}),
  };
}

/** An image or file card's file as the page gave it: an attachment id, and what is said about it (checked again by `storedAttachment`). */
function cleanAttachment(raw: BoardAttachment): BoardAttachment {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !/^att_[a-z0-9]{16}$/.test(raw.id)) throw new BoardError("data.attachment needs the uploaded file's id (att_…).");
  const kind = raw.kind === "image" || raw.kind === "pdf" ? raw.kind : "text";
  const px = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 100_000 ? Math.round(v) : undefined);
  const width = px(raw.width);
  const height = px(raw.height);
  return {
    id: raw.id,
    name: oneLine(String(raw.name ?? ""), 200) || "file",
    mime: oneLine(String(raw.mime ?? ""), 100),
    kind,
    size: typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 ? Math.round(raw.size) : 0,
    ...(width && height ? { width, height } : {}),
  };
}

function cleanResult(raw: BoardResultData): BoardResultData {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.columns) || !Array.isArray(raw.rows)) throw new BoardError("A result needs columns and rows.");
  const columns = raw.columns.map((c) => String(c)).slice(0, 200);
  const rows = raw.rows.slice(0, BOARD_RESULT_ROWS).map((r) => (r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : {}));
  const out: BoardResultData = {
    label: oneLine(String(raw.label ?? ""), 200),
    columns,
    rows,
    totalRows: typeof raw.totalRows === "number" && raw.totalRows >= rows.length ? Math.floor(raw.totalRows) : raw.rows.length,
    takenAt: typeof raw.takenAt === "number" ? raw.takenAt : Date.now(),
    ...(raw.origin && typeof raw.origin === "object" ? { origin: cleanOrigin(raw.origin) } : {}),
    ...(typeof raw.resultId === "string" && /^res_[a-zA-Z0-9]{1,40}$/.test(raw.resultId) ? { resultId: raw.resultId } : {}),
  };
  return fitBytes(out);
}

function cleanOrigin(o: BoardResultOrigin): BoardResultOrigin {
  const s = (v: unknown, max: number) => (typeof v === "string" && v ? v.slice(0, max) : undefined);
  const out: BoardResultOrigin = {};
  const tool = s(o.tool, 128);
  if (tool) out.tool = tool;
  const connection = s(o.connection, 200);
  if (connection) out.connection = connection;
  const database = s(o.database, 200);
  if (database) out.database = database;
  const sql = s(o.sql, 20_000);
  if (sql) out.sql = sql;
  if (o.args && typeof o.args === "object" && JSON.stringify(o.args).length <= 20_000) out.args = o.args;
  return out;
}

/** Fewer rows until the copy is under `BOARD_RESULT_BYTES` (a pin is never bigger than a saved file). */
function fitBytes(r: BoardResultData): BoardResultData {
  let rows = r.rows;
  while (rows.length > 1 && JSON.stringify(rows).length > BOARD_RESULT_BYTES) rows = rows.slice(0, Math.floor(rows.length / 2));
  if (JSON.stringify(rows).length > BOARD_RESULT_BYTES) throw new BoardError("That result is too large to pin.", 400, "too_large");
  return { ...r, rows };
}

export function copyResult(stored: ResultSource, resultId: string, now: number): BoardResultData {
  return fitBytes({
    label: oneLine(stored.label, 200),
    columns: stored.columns.slice(0, 200),
    rows: stored.rows.slice(0, BOARD_RESULT_ROWS),
    totalRows: stored.rows.length,
    takenAt: stored.createdAt || now,
    ...(stored.origin ? { origin: cleanOrigin(stored.origin) } : {}),
    resultId,
  });
}

function defaultTitle(kind: BoardCardKind, data: BoardCardData): string {
  if (kind === "result" && data.result?.label) return oneLine(data.result.label, BOARD_CARD_TITLE_CHARS);
  if (kind === "link" && data.link) return oneLine(data.link.label ?? data.link.ref, BOARD_CARD_TITLE_CHARS);
  if (data.attachment) return oneLine(data.attachment.name, BOARD_CARD_TITLE_CHARS) || (kind === "image" ? "Image" : "File");
  return kind === "chart" ? "Chart" : kind === "result" ? "Result" : kind === "text" ? "Text" : "Note";
}

/** A card's frame: the kind's, a result's shorter when it has few rows. */
export function sizeFor(kind: BoardCardKind, data: BoardCardData): { w: number; h: number } {
  const base = CARD_SIZES[kind];
  if (kind === "result" && data.result) {
    const rows = Math.min(data.result.rows.length, 8);
    return { w: base.w, h: Math.min(base.h, Math.max(160, 100 + rows * 26)) };
  }
  // An image takes its picture's shape; a file without a preview is just its line.
  if (kind === "image") return imageCardSize(data.attachment?.width, data.attachment?.height);
  if (kind === "file" && !data.attachment?.preview) return { w: base.w, h: 88 };
  // A task link: its number and status over a title of up to two lines.
  if (kind === "link" && data.link?.type === "task") return { w: base.w, h: 112 };
  return { ...base };
}
