/**
 * `journal.db` (docs/design/journal.md): one line per chat, who it belongs to and in what order, and the summaries
 * folded from them. Derived from `chats.db` and safe to delete: the sweep writes the lines again and the tree is
 * rebuilt from them. Additive, versioned schema like `code.db`.
 *
 * Created only when something is first written (`JournalStore.open(dataDir, { create: true })`); reads of a journal
 * that doesn't exist answer empty without making the file.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TreeLine, TreeSummary } from "./tree.js";

export const JOURNAL_DB = "journal.db";
const SCHEMA_VERSION = 1;

export interface LineRow {
  chatId: string;
  sessionId: string;
  title: string;
  /** As stored: masked with the chat's own scope when the chat was in PII mode. */
  text: string;
  /** The chat's last activity when the line was written. */
  chatAt: number;
  /** How much the chat held then: what "changed substantially" is judged against. */
  messages: number;
  chars: number;
  writtenAt: number;
}

/** What the sweep last made of a chat, so an unchanged chat isn't read again. */
export interface SeenRow {
  chatId: string;
  chatAt: number;
  messages: number;
  /** `line` (has one), `empty` (no real exchange), `skipped` (a kind left out), `failed` (the model gave nothing). */
  status: "line" | "empty" | "skipped" | "failed";
  tries: number;
}

export class JournalStore {
  private constructor(private readonly db: Database) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lines (
        chat_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        chat_at INTEGER NOT NULL,
        messages INTEGER NOT NULL,
        chars INTEGER NOT NULL,
        written_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_owners (
        owner TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (owner, chat_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_line_owners_seq ON line_owners(owner, seq);
      CREATE TABLE IF NOT EXISTS owners (owner TEXT PRIMARY KEY, next_seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS summaries (
        owner TEXT NOT NULL,
        level INTEGER NOT NULL,
        start INTEGER NOT NULL,
        text TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        lines INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        built_at INTEGER NOT NULL,
        PRIMARY KEY (owner, level, start)
      );
      CREATE TABLE IF NOT EXISTS seen (
        chat_id TEXT PRIMARY KEY,
        chat_at INTEGER NOT NULL,
        messages INTEGER NOT NULL,
        status TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.query("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  }

  /** The journal in `dataDir`; null when it doesn't exist and `create` is false. */
  static open(dataDir: string, opts: { create?: boolean } = {}): JournalStore | null {
    const file = join(dataDir, JOURNAL_DB);
    if (!existsSync(file)) {
      if (!opts.create) return null;
      mkdirSync(dataDir, { recursive: true });
    }
    return new JournalStore(new Database(file));
  }

  close(): void {
    this.db.close();
  }

  // ── Per-owner flags ──────────────────────────────────────────────────────

  /** Owners given the full backfill (the user turned their switch on, or pressed Rebuild), not the automatic one. */
  fullBackfillOwners(): Set<string> {
    const rows = this.db.query("SELECT key FROM meta WHERE key LIKE 'full_backfill:%' AND value = '1'").all() as Array<{ key: string }>;
    return new Set(rows.map((r) => r.key.slice("full_backfill:".length)));
  }

  setFullBackfill(owner: string): void {
    this.db.query("INSERT OR REPLACE INTO meta (key, value) VALUES (?, '1')").run(`full_backfill:${owner}`);
  }

  // ── Lines ────────────────────────────────────────────────────────────────

  line(chatId: string): LineRow | null {
    const r = this.db.query("SELECT * FROM lines WHERE chat_id = ?").get(chatId) as Record<string, unknown> | null;
    return r ? toLine(r) : null;
  }

  /** Every chat that has a line. */
  lineChatIds(): string[] {
    return (this.db.query("SELECT chat_id FROM lines").all() as Array<{ chat_id: string }>).map((r) => r.chat_id);
  }

  /**
   * Writes a chat's line. `moveOwners`: owners whose place moves to the end (a new or rewritten line); `owners` are
   * all who answered in it, any missing one added at the end too. Owners no longer answering keep their place.
   */
  putLine(row: LineRow, owners: readonly string[], moved: boolean): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT INTO lines (chat_id, session_id, title, text, chat_at, messages, chars, written_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(chat_id) DO UPDATE SET session_id = excluded.session_id, title = excluded.title, text = excluded.text,
             chat_at = excluded.chat_at, messages = excluded.messages, chars = excluded.chars, written_at = excluded.written_at`,
        )
        .run(row.chatId, row.sessionId, row.title, row.text, row.chatAt, row.messages, row.chars, row.writtenAt);
      for (const owner of owners) {
        const has = this.db.query("SELECT seq FROM line_owners WHERE owner = ? AND chat_id = ?").get(owner, row.chatId);
        if (has && !moved) continue;
        if (has) this.db.query("DELETE FROM line_owners WHERE owner = ? AND chat_id = ?").run(owner, row.chatId);
        this.db.query("INSERT INTO line_owners (owner, chat_id, seq) VALUES (?, ?, ?)").run(owner, row.chatId, this.takeSeq(owner));
      }
    })();
  }

  /** Adds owners to a line that exists (someone else answered since), at the end of their sequence. */
  addOwners(chatId: string, owners: readonly string[]): void {
    this.db.transaction(() => {
      for (const owner of owners) {
        if (this.db.query("SELECT 1 FROM line_owners WHERE owner = ? AND chat_id = ?").get(owner, chatId)) continue;
        this.db.query("INSERT INTO line_owners (owner, chat_id, seq) VALUES (?, ?, ?)").run(owner, chatId, this.takeSeq(owner));
      }
    })();
  }

  ownersOf(chatId: string): string[] {
    return (this.db.query("SELECT owner FROM line_owners WHERE chat_id = ?").all(chatId) as Array<{ owner: string }>).map((r) => r.owner);
  }

  private takeSeq(owner: string): number {
    const row = this.db.query("SELECT next_seq FROM owners WHERE owner = ?").get(owner) as { next_seq: number } | null;
    const seq = row?.next_seq ?? 0;
    this.db.query("INSERT INTO owners (owner, next_seq) VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET next_seq = excluded.next_seq").run(owner, seq + 1);
    return seq;
  }

  nextSeq(owner: string): number {
    return (this.db.query("SELECT next_seq FROM owners WHERE owner = ?").get(owner) as { next_seq: number } | null)?.next_seq ?? 0;
  }

  /** A chat deleted: its line, its places and what the sweep knew of it. Its blocks' summaries go stale. */
  forget(chatId: string): boolean {
    let existed = false;
    this.db.transaction(() => {
      existed = this.db.query("DELETE FROM lines WHERE chat_id = ?").run(chatId).changes > 0;
      this.db.query("DELETE FROM line_owners WHERE chat_id = ?").run(chatId);
      this.db.query("DELETE FROM seen WHERE chat_id = ?").run(chatId);
    })();
    return existed;
  }

  /** An owner's lines in sequence. */
  ownerLines(owner: string): TreeLine[] {
    const rows = this.db
      .query(
        `SELECT o.seq AS seq, l.chat_id AS chat_id, l.text AS text, l.chat_at AS chat_at, l.session_id AS session_id
         FROM line_owners o JOIN lines l ON l.chat_id = o.chat_id WHERE o.owner = ? ORDER BY o.seq`,
      )
      .all(owner) as Array<{ seq: number; chat_id: string; text: string; chat_at: number; session_id: string }>;
    return rows.map((r) => ({ seq: r.seq, chatId: r.chat_id, text: r.text, at: r.chat_at, sessionId: r.session_id }));
  }

  /** How many lines an owner has, and how many of its chats are counted among them. */
  countLines(owner: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM line_owners WHERE owner = ?").get(owner) as { n: number }).n;
  }

  // ── Summaries ────────────────────────────────────────────────────────────

  summaries(owner: string): TreeSummary[] {
    const rows = this.db.query("SELECT * FROM summaries WHERE owner = ? ORDER BY level, start").all(owner) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      level: Number(r.level),
      start: Number(r.start),
      text: String(r.text),
      inputHash: String(r.input_hash),
      lines: Number(r.lines),
      firstAt: Number(r.first_at),
      lastAt: Number(r.last_at),
    }));
  }

  putSummary(owner: string, s: TreeSummary, builtAt: number): void {
    this.db
      .query(
        `INSERT INTO summaries (owner, level, start, text, input_hash, lines, first_at, last_at, built_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, level, start) DO UPDATE SET text = excluded.text, input_hash = excluded.input_hash, lines = excluded.lines,
           first_at = excluded.first_at, last_at = excluded.last_at, built_at = excluded.built_at`,
      )
      .run(owner, s.level, s.start, s.text, s.inputHash, s.lines, s.firstAt, s.lastAt, builtAt);
  }

  deleteSummary(owner: string, level: number, start: number): void {
    this.db.query("DELETE FROM summaries WHERE owner = ? AND level = ? AND start = ?").run(owner, level, start);
  }

  /** Drops an owner's summaries ("Rebuild"): the lines stay, and the tree is made again from them. */
  dropSummaries(owner: string): number {
    return this.db.query("DELETE FROM summaries WHERE owner = ?").run(owner).changes;
  }

  // ── What the sweep knows ─────────────────────────────────────────────────

  seen(chatId: string): SeenRow | null {
    const r = this.db.query("SELECT * FROM seen WHERE chat_id = ?").get(chatId) as Record<string, unknown> | null;
    return r ? { chatId: String(r.chat_id), chatAt: Number(r.chat_at), messages: Number(r.messages), status: r.status as SeenRow["status"], tries: Number(r.tries) } : null;
  }

  allSeen(): Map<string, SeenRow> {
    const rows = this.db.query("SELECT * FROM seen").all() as Array<Record<string, unknown>>;
    return new Map(rows.map((r) => [String(r.chat_id), { chatId: String(r.chat_id), chatAt: Number(r.chat_at), messages: Number(r.messages), status: r.status as SeenRow["status"], tries: Number(r.tries) }]));
  }

  markSeen(row: SeenRow): void {
    this.db
      .query(
        `INSERT INTO seen (chat_id, chat_at, messages, status, tries) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET chat_at = excluded.chat_at, messages = excluded.messages, status = excluded.status, tries = excluded.tries`,
      )
      .run(row.chatId, row.chatAt, row.messages, row.status, row.tries);
  }
}

function toLine(r: Record<string, unknown>): LineRow {
  return {
    chatId: String(r.chat_id),
    sessionId: String(r.session_id),
    title: String(r.title),
    text: String(r.text),
    chatAt: Number(r.chat_at),
    messages: Number(r.messages),
    chars: Number(r.chars),
    writtenAt: Number(r.written_at),
  };
}
