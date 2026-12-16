/**
 * `board.db` (docs/design/board.md §9.4): boards, their cards and links, which chats belong to each, the history of
 * changes (for undo and for telling the agent what changed), and what each chat's agent was last shown.
 *
 * - **The schema is additive and versioned**, like `code.db`, `tasks.db` and `bites.db` (`meta.schema_version`,
 *   `SCHEMA_VERSION`): a new column goes in its `…_COLUMNS` list and is added with `ALTER TABLE … ADD COLUMN` behind a
 *   `PRAGMA table_info` check; nothing is ever dropped or rewritten.
 * - **Created by the first board** (boards/service.ts opens it only then, or once the file exists).
 * - **History is whole-row snapshots.** Every change writes an `ops` row with the card or link as it was before and
 *   after; undoing a group puts the `before` rows back, newest first, skipping any that changed again since.
 * - **Two counters per board.** `revision` moves with changes the agent is told about (cards' content and links);
 *   `version` with every change, moves included, so a page knows it is current while rearranging costs no tokens.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { readCardKind, readLinkKind } from "@rye/shared";
import type { BoardArrow, BoardCard, BoardCardData, BoardCardSource, BoardHistoryEntry, BoardLink, BoardLinkKind, BoardSummary } from "@rye/shared";

/**
 * 2: cards.color (a sticky note's colour, 2026-12-13).
 * 3: links.from_x/from_y/to_x/to_y (2026-12-14): an arrow the user drew with a free end is a links row whose
 *    `from_card` or `to_card` is 0, at that point. `linkRows` never returns one (its card doesn't exist), so what the
 *    agent reads as links is unchanged; `arrowRows` returns them.
 * 4: cards.stack/stack_order (2026-12-14): cards piled into one stack share a `stack` id ("" for none) and its spot;
 *    the one with the highest `stack_order` is on top (the cover). Reordering (the `stack-order` op) keeps that
 *    meaning, so no row was rewritten when stacks became reorderable: they are listed cover first as they are read.
 * 5: cards.mark and links.label (2026-12-14, notes with sources): a note's mark (question, answered, claim, ruled
 *    out) and an arrow's typed label. Both are null in rows written before, which are read through `readCardKind`
 *    and `readLinkKind` (a question row is a note marked question, a finding a claim, an evidence link a source…);
 *    their `kind` and `status` columns are never rewritten. A card or link changed since is written with today's
 *    kind and its mark or label.
 * 6: cards.stack_name (2026-12-14): a stack's name, the same on every card of the stack ("" for the default, the
 *    cover's label). Layout only, like `stack`: renaming bumps `version`, never `revision`.
 * 7: boards.folder_id (2026-12-16): the chat folder a board is filed in ("" for none), set only through
 *    `PATCH /boards/:id {folder_id}` and cleared when its folder is deleted. The board's, never its chat's: a client
 *    save of a chat can't move its board. Touches neither `version` nor `updated_at` (a chat's folder doesn't either).
 */
export const SCHEMA_VERSION = 7;

const BOARD_COLUMNS: Array<[string, string]> = [
  ["title", "TEXT NOT NULL DEFAULT ''"],
  ["revision", "INTEGER NOT NULL DEFAULT 0"],
  ["version", "INTEGER NOT NULL DEFAULT 0"],
  ["last_card_number", "INTEGER NOT NULL DEFAULT 0"],
  ["created_at", "INTEGER NOT NULL DEFAULT 0"],
  ["updated_at", "INTEGER NOT NULL DEFAULT 0"],
  ["deleted_at", "INTEGER"],
  ["folder_id", "TEXT NOT NULL DEFAULT ''"],
];

const CARD_COLUMNS: Array<[string, string]> = [
  ["board_id", "TEXT NOT NULL DEFAULT ''"],
  ["number", "INTEGER NOT NULL DEFAULT 0"],
  ["kind", "TEXT NOT NULL DEFAULT 'note'"],
  ["title", "TEXT NOT NULL DEFAULT ''"],
  ["body", "TEXT NOT NULL DEFAULT ''"],
  ["status", "TEXT NOT NULL DEFAULT ''"],
  ["data", "TEXT NOT NULL DEFAULT '{}'"],
  ["source", "TEXT NOT NULL DEFAULT '{}'"],
  ["x", "INTEGER NOT NULL DEFAULT 0"],
  ["y", "INTEGER NOT NULL DEFAULT 0"],
  ["w", "INTEGER NOT NULL DEFAULT 280"],
  ["h", "INTEGER NOT NULL DEFAULT 160"],
  ["pinned", "INTEGER NOT NULL DEFAULT 0"],
  ["rev", "INTEGER NOT NULL DEFAULT 1"],
  ["created_by", "TEXT NOT NULL DEFAULT 'user'"],
  ["updated_by", "TEXT NOT NULL DEFAULT 'user'"],
  ["created_at", "INTEGER NOT NULL DEFAULT 0"],
  ["updated_at", "INTEGER NOT NULL DEFAULT 0"],
  ["deleted_at", "INTEGER"],
  // A note's colour (BOARD_NOTE_COLORS); "" is the default, yellow.
  ["color", "TEXT NOT NULL DEFAULT ''"],
  // The stack the card is piled in ("" for none), and its place in the pile (the highest is on top).
  ["stack", "TEXT NOT NULL DEFAULT ''"],
  ["stack_order", "INTEGER NOT NULL DEFAULT 0"],
  // The stack's name, written on each of its cards ("" for the default: the cover's label).
  ["stack_name", "TEXT NOT NULL DEFAULT ''"],
  // A note's mark (BOARD_NOTE_MARKS); null in rows from before schema 5 (read from kind and status).
  ["mark", "TEXT"],
];

const LINK_COLUMNS: Array<[string, string]> = [
  ["board_id", "TEXT NOT NULL DEFAULT ''"],
  ["from_card", "INTEGER NOT NULL DEFAULT 0"],
  ["to_card", "INTEGER NOT NULL DEFAULT 0"],
  ["kind", "TEXT NOT NULL DEFAULT 'relates'"],
  ["created_by", "TEXT NOT NULL DEFAULT 'user'"],
  ["created_at", "INTEGER NOT NULL DEFAULT 0"],
  ["deleted_at", "INTEGER"],
  // A free end's point (its card is 0); null for an end on a card.
  ["from_x", "REAL"],
  ["from_y", "REAL"],
  ["to_x", "REAL"],
  ["to_y", "REAL"],
  // An arrow's label; null in rows from before schema 5 ("").
  ["label", "TEXT"],
];

const OP_COLUMNS: Array<[string, string]> = [
  ["board_id", "TEXT NOT NULL DEFAULT ''"],
  ["at", "INTEGER NOT NULL DEFAULT 0"],
  ["actor", "TEXT NOT NULL DEFAULT 'user'"],
  ["chat_id", "TEXT"],
  ["group_id", "TEXT NOT NULL DEFAULT ''"],
  ["group_summary", "TEXT NOT NULL DEFAULT ''"],
  ["target", "TEXT NOT NULL DEFAULT 'card'"],
  ["before", "TEXT"],
  ["after", "TEXT"],
  // A line for the agent ("added c12 finding …"), or null for a change it isn't told about (a move).
  ["note", "TEXT"],
  ["revision", "INTEGER NOT NULL DEFAULT 0"],
  ["undone", "INTEGER NOT NULL DEFAULT 0"],
];

export interface CardRow {
  id: number;
  board_id: string;
  number: number;
  kind: string;
  title: string;
  body: string;
  status: string;
  data: string;
  source: string;
  x: number;
  y: number;
  w: number;
  h: number;
  pinned: number;
  rev: number;
  created_by: string;
  updated_by: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  color: string;
  /** Absent in rows written before schema 4 (history snapshots): read as "" and 0. */
  stack?: string;
  stack_order?: number;
  /** Absent in rows written before schema 6: read as "". */
  stack_name?: string;
  /** Null (or absent, in snapshots) in rows from before schema 5: read from `kind` and `status`. */
  mark?: string | null;
}

export interface LinkRow {
  id: number;
  board_id: string;
  from_card: number;
  to_card: number;
  kind: string;
  created_by: string;
  created_at: number;
  deleted_at: number | null;
  from_x?: number | null;
  from_y?: number | null;
  to_x?: number | null;
  to_y?: number | null;
  label?: string | null;
}

/** Whether a links row has a free end (an arrow the user drew), rather than joining two cards. */
export const isFreeArrow = (row: Pick<LinkRow, "from_card" | "to_card">): boolean => !row.from_card || !row.to_card;

interface BoardRow {
  id: string;
  title: string;
  revision: number;
  version: number;
  last_card_number: number;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  folder_id?: string;
}

export interface OpRow {
  seq: number;
  board_id: string;
  at: number;
  actor: string;
  chat_id: string | null;
  group_id: string;
  group_summary: string;
  target: "card" | "link";
  before: string | null;
  after: string | null;
  note: string | null;
  revision: number;
  undone: number;
}

const parse = <T>(text: string, fallback: T): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export function cardFromRow(row: CardRow): BoardCard {
  const { kind, mark } = readCardKind(row.kind, row.status, row.mark);
  return {
    id: row.id,
    number: row.number,
    kind,
    mark,
    title: row.title,
    body: row.body,
    status: row.status,
    data: parse<BoardCardData>(row.data, {}),
    source: parse<BoardCardSource>(row.source, { via: "user" }),
    x: row.x,
    y: row.y,
    w: row.w,
    h: row.h,
    pinned: row.pinned === 1,
    color: row.color ?? "",
    stack: row.stack ?? "",
    stackOrder: row.stack_order ?? 0,
    stackName: row.stack ? (row.stack_name ?? "") : "",
    rev: row.rev,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A link row's kind as today's (evidence → source, answers and relates → arrow; anything unknown an arrow). */
export const linkKindOf = (row: Pick<LinkRow, "kind">): BoardLinkKind => readLinkKind(row.kind) ?? "arrow";

export function linkFromRow(row: LinkRow): BoardLink {
  return { id: row.id, from: row.from_card, to: row.to_card, kind: linkKindOf(row), label: row.label ?? "", createdBy: row.created_by };
}

export function arrowFromRow(row: LinkRow): BoardArrow {
  const end = (card: number, x: number | null | undefined, y: number | null | undefined) => (card ? { card, x: 0, y: 0 } : { card: null, x: x ?? 0, y: y ?? 0 });
  return { id: row.id, from: end(row.from_card, row.from_x, row.from_y), to: end(row.to_card, row.to_x, row.to_y), kind: linkKindOf(row), label: row.label ?? "", createdBy: row.created_by };
}

export class BoardStore {
  readonly db: Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS boards (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS links (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS ops (seq INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS board_chats (board_id TEXT NOT NULL, chat_id TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (board_id, chat_id));
      CREATE TABLE IF NOT EXISTS seen (board_id TEXT NOT NULL, chat_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (board_id, chat_id));
    `);
    this.addColumns("boards", BOARD_COLUMNS);
    this.addColumns("cards", CARD_COLUMNS);
    this.addColumns("links", LINK_COLUMNS);
    this.addColumns("ops", OP_COLUMNS);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_cards_board ON cards(board_id, number);
      CREATE INDEX IF NOT EXISTS idx_links_board ON links(board_id);
      CREATE INDEX IF NOT EXISTS idx_ops_board ON ops(board_id, seq);
      CREATE INDEX IF NOT EXISTS idx_board_chats_chat ON board_chats(chat_id);
    `);
    const current = Number(this.meta("schema_version") ?? 0);
    if (current < SCHEMA_VERSION) this.setMeta("schema_version", String(SCHEMA_VERSION));
  }

  private addColumns(table: string, columns: Array<[string, string]>): void {
    const have = new Set((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const [name, decl] of columns) if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
  }

  meta(key: string): string | null {
    return (this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  schemaVersion(): number {
    return Number(this.meta("schema_version") ?? 0);
  }

  columns(table: "boards" | "cards" | "links" | "ops"): string[] {
    return (this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  // ── Boards ───────────────────────────────────────────────────────────────

  private summary(row: BoardRow): BoardSummary {
    const count = (this.db.query("SELECT COUNT(*) AS n FROM cards WHERE board_id = ? AND deleted_at IS NULL").get(row.id) as { n: number }).n;
    return {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: row.revision,
      cardCount: count,
      chatId: this.chatsOf(row.id)[0] ?? null,
      ...(row.folder_id ? { folderId: row.folder_id } : {}),
    };
  }

  boardRow(id: string, opts: { deleted?: boolean } = {}): BoardRow | null {
    const row = this.db.query("SELECT * FROM boards WHERE id = ?").get(id) as BoardRow | null;
    if (!row) return null;
    if (row.deleted_at !== null && !opts.deleted) return null;
    return row;
  }

  listBoards(): BoardSummary[] {
    return (this.db.query("SELECT * FROM boards WHERE deleted_at IS NULL ORDER BY updated_at DESC").all() as BoardRow[]).map((r) => this.summary(r));
  }

  boardSummary(id: string): BoardSummary | null {
    const row = this.boardRow(id);
    return row ? this.summary(row) : null;
  }

  version(id: string): { revision: number; version: number } | null {
    const row = this.boardRow(id, { deleted: true });
    return row ? { revision: row.revision, version: row.version } : null;
  }

  createBoard(id: string, title: string, now: number): void {
    this.db.query("INSERT INTO boards (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, title, now, now);
  }

  setTitle(id: string, title: string, now: number): void {
    this.db.query("UPDATE boards SET title = ?, updated_at = ?, version = version + 1 WHERE id = ?").run(title, now, id);
  }

  /** Files a board in a chat folder ("" unfiles it). Neither `version` nor `updated_at` moves. */
  setFolder(id: string, folderId: string): void {
    this.db.query("UPDATE boards SET folder_id = ? WHERE id = ?").run(folderId, id);
  }

  /** A deleted folder's boards are unfiled (deleted boards too, so a restore doesn't name a gone folder). */
  unfileFolder(folderId: string): string[] {
    const ids = (this.db.query("SELECT id FROM boards WHERE folder_id = ?").all(folderId) as Array<{ id: string }>).map((r) => r.id);
    if (ids.length) this.db.query("UPDATE boards SET folder_id = '' WHERE folder_id = ?").run(folderId);
    return ids;
  }

  setDeleted(id: string, at: number | null): void {
    this.db.query("UPDATE boards SET deleted_at = ?, version = version + 1 WHERE id = ?").run(at, id);
  }

  /** Boards deleted before `cutoff`, gone for good with everything of theirs. */
  purge(cutoff: number): string[] {
    const ids = (this.db.query("SELECT id FROM boards WHERE deleted_at IS NOT NULL AND deleted_at < ?").all(cutoff) as Array<{ id: string }>).map((r) => r.id);
    for (const id of ids) {
      this.transaction(() => {
        for (const t of ["cards", "links", "ops", "board_chats", "seen"]) this.db.query(`DELETE FROM ${t} WHERE board_id = ?`).run(id);
        this.db.query("DELETE FROM boards WHERE id = ?").run(id);
      });
    }
    return ids;
  }

  /** Bump the counters after a change: `content` when the agent is told about it. Returns the new revision. */
  bump(id: string, now: number, content: boolean): number {
    this.db.query(`UPDATE boards SET version = version + 1, updated_at = ?${content ? ", revision = revision + 1" : ""} WHERE id = ?`).run(now, id);
    return (this.db.query("SELECT revision FROM boards WHERE id = ?").get(id) as { revision: number }).revision;
  }

  nextCardNumber(id: string): number {
    this.db.query("UPDATE boards SET last_card_number = last_card_number + 1 WHERE id = ?").run(id);
    return (this.db.query("SELECT last_card_number AS n FROM boards WHERE id = ?").get(id) as { n: number }).n;
  }

  // ── Chats ────────────────────────────────────────────────────────────────

  /** The board's chats, oldest first (one in size A). */
  chatsOf(id: string): string[] {
    return (this.db.query("SELECT chat_id FROM board_chats WHERE board_id = ? ORDER BY created_at, chat_id").all(id) as Array<{ chat_id: string }>).map((r) => r.chat_id);
  }

  boardOfChat(chatId: string): string | null {
    return (this.db.query("SELECT board_id FROM board_chats WHERE chat_id = ?").get(chatId) as { board_id: string } | null)?.board_id ?? null;
  }

  /** Every board that records a chat, deleted ones too (the chat-link repair). */
  boardsWithChats(): string[] {
    return (this.db.query("SELECT DISTINCT board_id FROM board_chats").all() as Array<{ board_id: string }>).map((r) => r.board_id);
  }

  /** Forgets one board-chat link (the repair, for a chat recorded beside the board's own). */
  unlinkChat(id: string, chatId: string): void {
    this.db.query("DELETE FROM board_chats WHERE board_id = ? AND chat_id = ?").run(id, chatId);
  }

  addChat(id: string, chatId: string, now: number): void {
    this.db.query("INSERT OR IGNORE INTO board_chats (board_id, chat_id, created_at) VALUES (?, ?, ?)").run(id, chatId, now);
  }

  removeChat(chatId: string): string | null {
    const board = this.boardOfChat(chatId);
    this.db.query("DELETE FROM board_chats WHERE chat_id = ?").run(chatId);
    this.db.query("DELETE FROM seen WHERE chat_id = ?").run(chatId);
    return board;
  }

  seen(id: string, chatId: string): number | null {
    return (this.db.query("SELECT revision FROM seen WHERE board_id = ? AND chat_id = ?").get(id, chatId) as { revision: number } | null)?.revision ?? null;
  }

  setSeen(id: string, chatId: string, revision: number): void {
    this.db.query("INSERT INTO seen (board_id, chat_id, revision) VALUES (?, ?, ?) ON CONFLICT(board_id, chat_id) DO UPDATE SET revision = excluded.revision").run(id, chatId, revision);
  }

  // ── Cards and links ──────────────────────────────────────────────────────

  cardRows(id: string): CardRow[] {
    return this.db.query("SELECT * FROM cards WHERE board_id = ? AND deleted_at IS NULL ORDER BY number").all(id) as CardRow[];
  }

  cardRow(id: string, cardId: number): CardRow | null {
    return this.db.query("SELECT * FROM cards WHERE board_id = ? AND id = ?").get(id, cardId) as CardRow | null;
  }

  cardByNumber(id: string, number: number): CardRow | null {
    return this.db.query("SELECT * FROM cards WHERE board_id = ? AND number = ? AND deleted_at IS NULL").get(id, number) as CardRow | null;
  }

  linkRows(id: string): LinkRow[] {
    // A link to a removed card isn't shown (it comes back with the card on undo).
    return this.db
      .query(
        `SELECT l.* FROM links l WHERE l.board_id = ? AND l.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM cards c WHERE c.id = l.from_card AND c.deleted_at IS NULL)
           AND EXISTS (SELECT 1 FROM cards c WHERE c.id = l.to_card AND c.deleted_at IS NULL)
         ORDER BY l.id`,
      )
      .all(id) as LinkRow[];
  }

  /** The user's arrows with a free end; one whose card end is on a removed card isn't shown (it comes back with it). */
  arrowRows(id: string): LinkRow[] {
    return this.db
      .query(
        `SELECT l.* FROM links l WHERE l.board_id = ? AND l.deleted_at IS NULL AND (l.from_card = 0 OR l.to_card = 0)
           AND (l.from_card = 0 OR EXISTS (SELECT 1 FROM cards c WHERE c.id = l.from_card AND c.deleted_at IS NULL))
           AND (l.to_card = 0 OR EXISTS (SELECT 1 FROM cards c WHERE c.id = l.to_card AND c.deleted_at IS NULL))
         ORDER BY l.id`,
      )
      .all(id) as LinkRow[];
  }

  linkRow(id: string, linkId: number): LinkRow | null {
    return this.db.query("SELECT * FROM links WHERE board_id = ? AND id = ?").get(id, linkId) as LinkRow | null;
  }

  /** Writes a card row as given (an insert when `id` is 0). Returns its id. */
  putCard(row: Omit<CardRow, "id"> & { id?: number }): number {
    if (!row.id) {
      const res = this.db
        .query(
          `INSERT INTO cards (board_id, number, kind, title, body, status, data, source, x, y, w, h, pinned, rev, created_by, updated_by, created_at, updated_at, deleted_at, color, stack, stack_order, mark, stack_name)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(row.board_id, row.number, row.kind, row.title, row.body, row.status, row.data, row.source, row.x, row.y, row.w, row.h, row.pinned, row.rev, row.created_by, row.updated_by, row.created_at, row.updated_at, row.deleted_at, row.color ?? "", row.stack ?? "", row.stack_order ?? 0, row.mark ?? null, row.stack_name ?? "");
      return Number(res.lastInsertRowid);
    }
    this.db
      .query(
        `UPDATE cards SET number = ?, kind = ?, title = ?, body = ?, status = ?, data = ?, source = ?, x = ?, y = ?, w = ?, h = ?, pinned = ?, rev = ?,
           created_by = ?, updated_by = ?, created_at = ?, updated_at = ?, deleted_at = ?, color = ?, stack = ?, stack_order = ?, mark = ?, stack_name = ? WHERE id = ? AND board_id = ?`,
      )
      .run(row.number, row.kind, row.title, row.body, row.status, row.data, row.source, row.x, row.y, row.w, row.h, row.pinned, row.rev, row.created_by, row.updated_by, row.created_at, row.updated_at, row.deleted_at, row.color ?? "", row.stack ?? "", row.stack_order ?? 0, row.mark ?? null, row.stack_name ?? "", row.id, row.board_id);
    return row.id;
  }

  putLink(row: Omit<LinkRow, "id"> & { id?: number }): number {
    // A point is kept only for a free end.
    const fx = row.from_card ? null : (row.from_x ?? 0);
    const fy = row.from_card ? null : (row.from_y ?? 0);
    const tx = row.to_card ? null : (row.to_x ?? 0);
    const ty = row.to_card ? null : (row.to_y ?? 0);
    if (!row.id) {
      const res = this.db
        .query("INSERT INTO links (board_id, from_card, to_card, kind, created_by, created_at, deleted_at, from_x, from_y, to_x, to_y, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.board_id, row.from_card, row.to_card, row.kind, row.created_by, row.created_at, row.deleted_at, fx, fy, tx, ty, row.label ?? null);
      return Number(res.lastInsertRowid);
    }
    this.db
      .query("UPDATE links SET from_card = ?, to_card = ?, kind = ?, created_by = ?, created_at = ?, deleted_at = ?, from_x = ?, from_y = ?, to_x = ?, to_y = ?, label = ? WHERE id = ? AND board_id = ?")
      .run(row.from_card, row.to_card, row.kind, row.created_by, row.created_at, row.deleted_at, fx, fy, tx, ty, row.label ?? null, row.id, row.board_id);
    return row.id;
  }

  // ── History ──────────────────────────────────────────────────────────────

  addOp(op: Omit<OpRow, "seq">): void {
    this.db
      .query(
        `INSERT INTO ops (board_id, at, actor, chat_id, group_id, group_summary, target, before, after, note, revision, undone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(op.board_id, op.at, op.actor, op.chat_id, op.group_id, op.group_summary, op.target, op.before, op.after, op.note, op.revision, op.undone);
  }

  /** A later save of the same edit session folds into its group's row for that card or link (`Batch.record`). */
  updateOp(seq: number, after: string | null, note: string | null): void {
    this.db.query("UPDATE ops SET after = ?, note = ? WHERE seq = ?").run(after, note, seq);
  }

  deleteOp(seq: number): void {
    this.db.query("DELETE FROM ops WHERE seq = ?").run(seq);
  }

  groupOps(id: string, group: string): OpRow[] {
    return this.db.query("SELECT * FROM ops WHERE board_id = ? AND group_id = ? ORDER BY seq").all(id, group) as OpRow[];
  }

  markUndone(id: string, group: string): void {
    this.db.query("UPDATE ops SET undone = 1 WHERE board_id = ? AND group_id = ?").run(id, group);
  }

  /** The latest group by `actor` (in `chatId` when given) that isn't undone and isn't itself an undo. */
  latestGroup(id: string, actor: string): string | null {
    const row = this.db
      .query("SELECT group_id FROM ops WHERE board_id = ? AND actor = ? AND undone = 0 AND group_id NOT LIKE 'undo:%' ORDER BY seq DESC LIMIT 1")
      .get(id, actor) as { group_id: string } | null;
    return row?.group_id ?? null;
  }

  history(id: string, limit: number): BoardHistoryEntry[] {
    const rows = this.db
      .query(
        `SELECT group_id, MIN(actor) AS actor, MIN(chat_id) AS chat_id, MAX(at) AS at, MIN(group_summary) AS summary, MIN(undone) AS undone, MAX(seq) AS last
         FROM ops WHERE board_id = ? GROUP BY group_id ORDER BY last DESC LIMIT ?`,
      )
      .all(id, limit) as Array<{ group_id: string; actor: string; chat_id: string | null; at: number; summary: string; undone: number }>;
    return rows.map((r) => ({ group: r.group_id, actor: r.actor, chatId: r.chat_id, at: r.at, summary: r.summary, undone: r.undone === 1 }));
  }

  /**
   * Every chat attachment ("att_…") an image or file card names anywhere it could come back from: a card on the board,
   * a card removed (undo restores it), a card on a deleted board still in its week, and the history rows' snapshots.
   * The attachments' prune keeps these (server.ts); a purged board's rows are gone, and its files with the next prune.
   */
  attachmentIds(): Set<string> {
    const out = new Set<string>();
    const take = (text: string | null) => {
      if (text) for (const id of text.match(/\batt_[a-z0-9]{16}\b/g) ?? []) out.add(id);
    };
    for (const r of this.db.query("SELECT data FROM cards WHERE data LIKE '%att\\_%' ESCAPE '\\'").all() as Array<{ data: string }>) take(r.data);
    for (const r of this.db.query("SELECT before, after FROM ops WHERE before LIKE '%att\\_%' ESCAPE '\\' OR after LIKE '%att\\_%' ESCAPE '\\'").all() as Array<{ before: string | null; after: string | null }>) {
      take(r.before);
      take(r.after);
    }
    return out;
  }

  /** Notes of changes after `revision`, oldest first, leaving out those made by `skipActor` in `skipChat`. */
  changesSince(id: string, revision: number, skip?: { chatId: string; notActor: string }): Array<{ note: string; actor: string }> {
    const rows = this.db
      .query("SELECT note, actor, chat_id FROM ops WHERE board_id = ? AND revision > ? AND note IS NOT NULL ORDER BY seq")
      .all(id, revision) as Array<{ note: string; actor: string; chat_id: string | null }>;
    return rows.filter((r) => !(skip && r.chat_id === skip.chatId && r.actor !== skip.notActor)).map((r) => ({ note: r.note, actor: r.actor }));
  }
}
