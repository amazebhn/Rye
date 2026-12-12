/**
 * PII mode: the vault (docs/design/pii-mode.md §7).
 *
 * `pii-vault.db` in the data dir keeps, per chat, which token stands for which value. A chat is
 * known here by its **session id**, which is what a quick chat and a background run have too, so
 * "Save as chat" keeps a quick chat's tokens and a deleted chat's rows go with its session.
 *
 * - `pii_sessions`: the chat's own switch (`enabled`: 1, 0, or NULL to follow its environment), its
 *   two-character token prefix, the next number to issue, and whether its session file currently
 *   holds tokens (`tokenized`).
 * - `pii_values`: one row per value: its number and token, its type, an HMAC of the normalised
 *   value (so a value can be looked up without decrypting anything), the value itself encrypted
 *   with AES-256-GCM, when it was first seen and how it was found (`column`, `pattern`, `known`,
 *   `reserved`).
 * - `pii_columns`: what each database column was classified as (pii/columns.ts).
 *
 * The file is created the first time PII mode is used and never before (`PiiVaultDb.open` is the
 * only thing that makes it). Nothing in it is ever sent anywhere or logged. Schema changes are
 * additive.
 */

import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { PiiColumnClass } from "@rye/shared";
import { isWordChar, type Span } from "./detectors.js";
import { keyCheck, loadOrCreateKey, type KeySource } from "./key.js";
import { formatToken } from "./tokens.js";

export type ValueSource = "column" | "pattern" | "known" | "reserved";

export interface VaultEntry {
  n: number;
  type: string;
  token: string;
  /** Null for a number that is only reserved (token-shaped text met in the source). */
  value: string | null;
  source: ValueSource;
  /** Looked for everywhere in outgoing text. False for values only a pattern may find (a date's month and day). */
  matchable: boolean;
}

export interface SessionRow {
  sessionId: string;
  /** The chat's own switch; null follows its environment's default. */
  enabled: boolean | null;
  prefix: string;
  nextN: number;
  tokenized: boolean;
}

export interface ColumnRow {
  connection: string;
  database: string;
  table: string;
  column: string;
  class: PiiColumnClass;
  reason: "name" | "values";
}

const SCHEMA_VERSION = 1;
const PREFIX_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** How a value is compared: the same email in another case, the same card with other separators, are one value. */
export function normaliseValue(type: string, value: string): string {
  switch (type) {
    case "EMAIL":
    case "IP":
      return value.toLowerCase();
    case "PHONE":
      return (value.trim().startsWith("+") ? "+" : "") + value.replace(/\D/g, "");
    case "CARD":
    case "SSN":
      return value.replace(/\D/g, "");
    case "IBAN":
      return value.replace(/\s+/g, "").toUpperCase();
    default:
      return value;
  }
}

function randomPrefix(): string {
  const bytes = randomBytes(2);
  // The first is a letter, so a prefix never reads as a number.
  return PREFIX_CHARS[bytes[0] % 26] + PREFIX_CHARS[bytes[1] % 36];
}

/** Thrown when the vault file can't be used: a different key, a damaged file. */
export class VaultError extends Error {}

export class PiiVaultDb {
  private readonly db: Database;
  private readonly encKey: Buffer;
  private readonly macKey: Buffer;
  /** Where the key is kept, for Settings → Privacy. */
  readonly keyKind: KeySource["kind"];

  private constructor(path: string, keySource: KeySource) {
    const key = loadOrCreateKey(keySource);
    this.keyKind = keySource.kind;
    this.encKey = createHmac("sha256", key).update("rye-pii-vault enc").digest();
    this.macKey = createHmac("sha256", key).update("rye-pii-vault mac").digest();
    const isNew = path !== ":memory:" && !existsSync(path);
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    // The user's alone, like the key file; set before the journal files are made, which take the same mode.
    if (isNew) chmodSync(path, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pii_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pii_sessions (
        session_id TEXT PRIMARY KEY,
        enabled INTEGER,
        prefix TEXT NOT NULL,
        next_n INTEGER NOT NULL DEFAULT 1,
        tokenized INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pii_values (
        session_id TEXT NOT NULL,
        n INTEGER NOT NULL,
        token TEXT NOT NULL,
        type TEXT NOT NULL,
        hmac TEXT NOT NULL,
        value BLOB,
        first_seen INTEGER NOT NULL,
        source TEXT NOT NULL,
        matchable INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (session_id, n)
      );
      CREATE INDEX IF NOT EXISTS pii_values_lookup ON pii_values (session_id, hmac);
      CREATE TABLE IF NOT EXISTS pii_columns (
        connection TEXT NOT NULL,
        database TEXT NOT NULL,
        tbl TEXT NOT NULL,
        col TEXT NOT NULL,
        class TEXT NOT NULL,
        reason TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (connection, database, tbl, col)
      );
      CREATE TABLE IF NOT EXISTS pii_grants (
        session_id TEXT NOT NULL,
        server TEXT NOT NULL,
        granted_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, server)
      );
    `);
    const check = keyCheck(key);
    const stored = (this.db.query("SELECT value FROM pii_meta WHERE key = 'key_check'").get() as { value: string } | null)?.value;
    if (stored === undefined) {
      this.db.query("INSERT INTO pii_meta (key, value) VALUES ('key_check', ?), ('schema', ?)").run(check, String(SCHEMA_VERSION));
    } else if (stored !== check) {
      this.db.close();
      throw new VaultError("the PII vault was made with a different key than the one found now, so its values can't be read");
    }
  }

  /** Opens the vault, creating the file and its key when they don't exist yet. */
  static open(path: string, keySource: KeySource): PiiVaultDb {
    return new PiiVaultDb(path, keySource);
  }

  static exists(path: string): boolean {
    return existsSync(path);
  }

  close(): void {
    this.db.close();
  }

  // --- sessions ---

  session(sessionId: string): SessionRow | null {
    const row = this.db.query("SELECT session_id, enabled, prefix, next_n, tokenized FROM pii_sessions WHERE session_id = ?").get(sessionId) as
      | { session_id: string; enabled: number | null; prefix: string; next_n: number; tokenized: number }
      | null;
    if (!row) return null;
    return { sessionId: row.session_id, enabled: row.enabled === null ? null : row.enabled === 1, prefix: row.prefix, nextN: row.next_n, tokenized: row.tokenized === 1 };
  }

  /** The session's row, made (with a new prefix, or `prefix` when given) when it has none. */
  ensureSession(sessionId: string, prefix?: string): SessionRow {
    const existing = this.session(sessionId);
    if (existing) return existing;
    const now = Date.now();
    this.db.query("INSERT INTO pii_sessions (session_id, enabled, prefix, next_n, tokenized, created_at, updated_at) VALUES (?, NULL, ?, 1, 0, ?, ?)").run(sessionId, prefix ?? randomPrefix(), now, now);
    return this.session(sessionId)!;
  }

  setEnabled(sessionId: string, enabled: boolean | null): void {
    this.ensureSession(sessionId);
    this.db.query("UPDATE pii_sessions SET enabled = ?, updated_at = ? WHERE session_id = ?").run(enabled === null ? null : enabled ? 1 : 0, Date.now(), sessionId);
  }

  setTokenized(sessionId: string, tokenized: boolean): void {
    this.ensureSession(sessionId);
    this.db.query("UPDATE pii_sessions SET tokenized = ?, updated_at = ? WHERE session_id = ?").run(tokenized ? 1 : 0, Date.now(), sessionId);
  }

  /** Everything about a chat: its switch, its tokens, its values. For a deleted chat. */
  forget(sessionId: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM pii_values WHERE session_id = ?").run(sessionId);
      this.db.query("DELETE FROM pii_grants WHERE session_id = ?").run(sessionId);
      this.db.query("DELETE FROM pii_sessions WHERE session_id = ?").run(sessionId);
    })();
  }

  // --- real values for an MCP server, granted by the user for one chat ---

  grants(sessionId: string): string[] {
    return (this.db.query("SELECT server FROM pii_grants WHERE session_id = ? ORDER BY server").all(sessionId) as Array<{ server: string }>).map((r) => r.server);
  }

  grant(sessionId: string, server: string): void {
    this.ensureSession(sessionId);
    this.db.query("INSERT OR IGNORE INTO pii_grants (session_id, server, granted_at) VALUES (?, ?, ?)").run(sessionId, server, Date.now());
  }

  /** One of a chat's entries by its number, its value decrypted; null when the chat or the number is gone. */
  entry(sessionId: string, n: number): VaultEntry | null {
    const r = this.db.query("SELECT n, token, type, value, source, matchable FROM pii_values WHERE session_id = ? AND n = ?").get(sessionId, n) as
      | { n: number; token: string; type: string; value: Uint8Array | null; source: string; matchable: number }
      | null;
    if (!r) return null;
    return { n: r.n, type: r.type, token: r.token, value: r.value === null ? null : this.decrypt(sessionId, r.n, r.value), source: r.source as ValueSource, matchable: r.matchable === 1 };
  }

  /** The sessions using a prefix (two characters, so more than one chat may share it). */
  sessionsWithPrefix(prefix: string): string[] {
    return (this.db.query("SELECT session_id FROM pii_sessions WHERE prefix = ?").all(prefix) as Array<{ session_id: string }>).map((r) => r.session_id);
  }

  // --- values ---

  private hmac(sessionId: string, type: string, norm: string): string {
    return createHmac("sha256", this.macKey).update(`${sessionId}\0${type}\0${norm}`).digest("hex");
  }

  private encrypt(sessionId: string, n: number, value: string): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encKey, iv);
    cipher.setAAD(Buffer.from(`${sessionId}:${n}`));
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  }

  private decrypt(sessionId: string, n: number, blob: Uint8Array): string {
    const buf = Buffer.from(blob);
    const decipher = createDecipheriv("aes-256-gcm", this.encKey, buf.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${sessionId}:${n}`));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  }

  entries(sessionId: string): VaultEntry[] {
    const rows = this.db.query("SELECT n, token, type, value, source, matchable FROM pii_values WHERE session_id = ? ORDER BY n").all(sessionId) as Array<{
      n: number;
      token: string;
      type: string;
      value: Uint8Array | null;
      source: string;
      matchable: number;
    }>;
    return rows.map((r) => ({
      n: r.n,
      type: r.type,
      token: r.token,
      value: r.value === null ? null : this.decrypt(sessionId, r.n, r.value),
      source: r.source as ValueSource,
      matchable: r.matchable === 1,
    }));
  }

  /** Writes new entries and the session's next number in one transaction. */
  append(sessionId: string, entries: VaultEntry[], nextN: number): void {
    if (entries.length === 0) return;
    const insert = this.db.query("INSERT OR IGNORE INTO pii_values (session_id, n, token, type, hmac, value, first_seen, source, matchable) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const now = Date.now();
    this.db.transaction(() => {
      for (const e of entries) {
        const norm = e.value === null ? "" : normaliseValue(e.type, e.value);
        insert.run(sessionId, e.n, e.token, e.type, this.hmac(sessionId, e.type, norm), e.value === null ? null : this.encrypt(sessionId, e.n, e.value), now, e.source, e.matchable ? 1 : 0);
      }
      this.db.query("UPDATE pii_sessions SET next_n = MAX(next_n, ?), updated_at = ? WHERE session_id = ?").run(nextN, now, sessionId);
    })();
  }

  /** How many values a chat's vault holds (reserved numbers aside). */
  valueCount(sessionId: string): number {
    return (this.db.query("SELECT COUNT(*) AS c FROM pii_values WHERE session_id = ? AND value IS NOT NULL").get(sessionId) as { c: number }).c;
  }

  // --- columns ---

  column(connection: string, database: string, table: string, column: string): ColumnRow | null {
    const row = this.db
      .query("SELECT connection, database, tbl, col, class, reason FROM pii_columns WHERE connection = ? AND database = ? AND tbl = ? AND col = ?")
      .get(connection, database.toLowerCase(), table.toLowerCase(), column.toLowerCase()) as { connection: string; database: string; tbl: string; col: string; class: string; reason: string } | null;
    return row ? { connection: row.connection, database: row.database, table: row.tbl, column: row.col, class: row.class as PiiColumnClass, reason: row.reason as ColumnRow["reason"] } : null;
  }

  /** Records what a column was classified as. A column already recorded keeps its class (decided once). */
  recordColumns(rows: ColumnRow[]): void {
    if (rows.length === 0) return;
    const insert = this.db.query("INSERT OR IGNORE INTO pii_columns (connection, database, tbl, col, class, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const now = Date.now();
    this.db.transaction(() => {
      for (const r of rows) insert.run(r.connection, r.database.toLowerCase(), r.table.toLowerCase(), r.column.toLowerCase(), r.class, r.reason, now);
    })();
  }

  columns(): ColumnRow[] {
    const rows = this.db.query("SELECT connection, database, tbl, col, class, reason FROM pii_columns ORDER BY connection, database, tbl, col").all() as Array<{
      connection: string;
      database: string;
      tbl: string;
      col: string;
      class: string;
      reason: string;
    }>;
    return rows.map((r) => ({ connection: r.connection, database: r.database, table: r.tbl, column: r.col, class: r.class as PiiColumnClass, reason: r.reason as ColumnRow["reason"] }));
  }
}

// ---------------------------------------------------------------------------
// One chat's values, in memory
// ---------------------------------------------------------------------------

/** Values that say "nothing here": never worth a token, and masking them everywhere would wreck the text. */
const PLACEHOLDERS = new Set([
  "null", "none", "n/a", "na", "nan", "nil", "unknown", "undefined", "anonymous", "true", "false", "yes", "no", "test", "tbd", "todo", "-", "--", "---", "?", "??", ".", "..", "...", "x", "xx", "xxx",
]);
const KNOWN_MIN = 2;
const KNOWN_MAX = 2000;

/** Whether a value from a classified column is worth looking for everywhere. */
export function worthMasking(value: string): boolean {
  const v = value.trim();
  if (v.length < KNOWN_MIN || v.length > KNOWN_MAX) return false;
  if (PLACEHOLDERS.has(v.toLowerCase())) return false;
  // A short number (a house number, an age) would be masked wherever that number appears.
  if (/^\d+$/.test(v) && v.length < 5) return false;
  return /[\p{L}\p{N}]/u.test(v);
}

/** Index-preserving lower-casing: only A–Z change, so positions in the folded text are positions in the text. */
function fold(text: string): string {
  return text.replace(/[A-Z]+/g, (m) => m.toLowerCase());
}

interface Known {
  folded: string;
  entry: VaultEntry;
  /** Short words are matched in their own case only ("Will" the customer, not "will" the verb). */
  exact: boolean;
  endsWithWord: boolean;
}

const SEPARATED_DIGITS_RE = /\d(?:[ \-.()/]{0,2}\d){6,}/g;
/** A cut-off value is looked for this far back from the cut, and must be at least this long to count. */
const CUT_WINDOW = 160;
const CUT_MIN = 4;

/** Finds a chat's known values in text: whole values, on word boundaries, plus digit strings written with other separators. */
class KnownIndex {
  private readonly atWordStart = new Map<string, Known[]>();
  private readonly anywhere = new Map<string, Known[]>();
  private readonly byDigits = new Map<string, VaultEntry>();
  size = 0;

  add(entry: VaultEntry): void {
    const value = entry.value;
    if (value === null || !entry.matchable || value.length < KNOWN_MIN) return;
    const folded = fold(value);
    const known: Known = {
      folded,
      entry,
      exact: value.length <= 4 && /^\p{L}+$/u.test(value),
      endsWithWord: isWordChar(value, value.length - 1),
    };
    const map = isWordChar(value, 0) ? this.atWordStart : this.anywhere;
    const key = folded.slice(0, Math.min(3, folded.length));
    const list = map.get(key);
    if (!list) map.set(key, [known]);
    else {
      // Longest first, so the first candidate that fits at a position is the longest.
      let at = 0;
      while (at < list.length && list[at].folded.length >= folded.length) at++;
      list.splice(at, 0, known);
    }
    if (/^[\d \-.()+/]+$/.test(value)) {
      const digits = value.replace(/\D/g, "");
      if (digits.length >= 7 && !this.byDigits.has(digits)) this.byDigits.set(digits, entry);
    }
    this.size++;
  }

  /**
   * A known value cut off at `end` (where text was shortened, before its "…"): the longest stretch
   * of text ending there, from a word's start, that is the beginning of a known value.
   */
  cutAt(text: string, end: number): { start: number; entry: VaultEntry } | null {
    if (this.size === 0) return null;
    const from = Math.max(0, end - CUT_WINDOW);
    const folded = fold(text.slice(from, end));
    for (let i = 0; i + CUT_MIN <= folded.length; i++) {
      const at = from + i;
      const word = isWordChar(text, at);
      if (word && isWordChar(text, at - 1)) continue;
      if (!word && /\s/.test(text[at])) continue;
      const piece = folded.slice(i);
      const list = (word ? this.atWordStart : this.anywhere).get(piece.slice(0, 3));
      if (!list) continue;
      // In the value's own case: "more…" is not the start of the customer "Moreno".
      const written = text.slice(at, end);
      for (const k of list) if (k.folded.length > piece.length && k.entry.value!.startsWith(written)) return { start: at, entry: k.entry };
    }
    return null;
  }

  find(text: string): Array<Span & { entry: VaultEntry }> {
    const out: Array<Span & { entry: VaultEntry }> = [];
    if (this.size === 0 || text.length < KNOWN_MIN) return out;
    const folded = fold(text);
    const tryAt = (map: Map<string, Known[]>, i: number): number => {
      for (const width of [3, 2]) {
        if (i + width > folded.length) continue;
        const list = map.get(folded.substr(i, width));
        if (!list) continue;
        for (const k of list) {
          const end = i + k.folded.length;
          if (end > folded.length || !folded.startsWith(k.folded, i)) continue;
          if (k.exact && text.substr(i, k.folded.length) !== k.entry.value) continue;
          if (k.endsWithWord && isWordChar(text, end)) continue;
          out.push({ start: i, end, type: k.entry.type, value: text.slice(i, end), entry: k.entry });
          return end;
        }
      }
      return -1;
    };
    let i = 0;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 10 || c === 13 || c === 9) {
        i++;
        continue;
      }
      const word = isWordChar(text, i);
      let end = -1;
      if (word) {
        if (!isWordChar(text, i - 1) && this.atWordStart.size > 0) end = tryAt(this.atWordStart, i);
      } else if (this.anywhere.size > 0) {
        end = tryAt(this.anywhere, i);
      }
      i = end > i ? end : i + 1;
    }
    if (this.byDigits.size > 0 && /\d{3}/.test(text)) {
      SEPARATED_DIGITS_RE.lastIndex = 0;
      for (let m = SEPARATED_DIGITS_RE.exec(text); m !== null; m = SEPARATED_DIGITS_RE.exec(text)) {
        const entry = this.byDigits.get(m[0].replace(/\D/g, ""));
        if (!entry) continue;
        if (isWordChar(text, m.index - 1) || isWordChar(text, m.index + m[0].length)) continue;
        // "(202) 555 0143": the bracket that opens the area code belongs to the number.
        const start = text[m.index - 1] === "(" && m[0].includes(")") ? m.index - 1 : m.index;
        out.push({ start, end: m.index + m[0].length, type: entry.type, value: text.slice(start, m.index + m[0].length), entry });
      }
    }
    return out;
  }
}

/** Where a chat's new values are written; absent for a vault that lives only in memory. */
export interface VaultStore {
  append(entries: VaultEntry[], nextN: number): void;
}

/**
 * One chat's tokens and values. The same value always gets the same token; numbers are issued in
 * first-seen order and never reused; a number met in the source text as a token Rye didn't issue is
 * reserved, so it never will be.
 */
export class ChatVault {
  private readonly byKey = new Map<string, VaultEntry>();
  private readonly byN = new Map<number, VaultEntry>();
  private readonly index = new KnownIndex();
  private pending: VaultEntry[] = [];
  private nextN: number;

  constructor(
    readonly prefix: string,
    entries: VaultEntry[] = [],
    nextN = 1,
    private readonly store?: VaultStore,
  ) {
    this.nextN = nextN;
    for (const e of entries) this.adopt(e);
  }

  private adopt(entry: VaultEntry): void {
    this.byN.set(entry.n, entry);
    if (entry.n >= this.nextN) this.nextN = entry.n + 1;
    if (entry.value === null) return;
    this.byKey.set(`${entry.type}\0${normaliseValue(entry.type, entry.value)}`, entry);
    this.index.add(entry);
  }

  /** The entry for a value, issuing its token when the value is new. */
  entryFor(type: string, value: string, source: ValueSource, matchable = true): VaultEntry {
    const key = `${type}\0${normaliseValue(type, value)}`;
    const existing = this.byKey.get(key);
    if (existing) return existing;
    while (this.byN.has(this.nextN)) this.nextN++;
    const n = this.nextN++;
    const entry: VaultEntry = { n, type, token: formatToken(type, this.prefix, n), value, source, matchable };
    this.adopt(entry);
    this.pending.push(entry);
    return entry;
  }

  /** A number that token-shaped text in the source already uses: never issued. */
  reserve(type: string, n: number): void {
    if (this.byN.has(n)) return;
    const entry: VaultEntry = { n, type, token: formatToken(type, this.prefix, n), value: null, source: "reserved", matchable: false };
    this.byN.set(n, entry);
    this.pending.push(entry);
  }

  get(n: number): VaultEntry | undefined {
    return this.byN.get(n);
  }

  /** The chat's known values found in `text`. */
  findKnown(text: string): Array<Span & { entry: VaultEntry }> {
    return this.index.find(text);
  }

  /** A known value that text shortened at `end` cut in half: where its piece starts, and which value it is. */
  findCut(text: string, end: number): { start: number; entry: VaultEntry } | null {
    return this.index.cutAt(text, end);
  }

  /** Writes what was issued since the last call. */
  flush(): void {
    if (this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    this.store?.append(batch, this.nextN);
  }

  /** How many values it holds. */
  get size(): number {
    return this.byKey.size;
  }
}

export { randomPrefix };
