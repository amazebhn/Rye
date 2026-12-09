/**
 * The investigation log: every tool call Rye's agent has made, with its arguments and its output, searchable
 * and queryable (docs/design/investigations.md, phase 0).
 *
 * Chat search only covers what was said. The SQL that was run, the schemas described, the code searched and
 * what came back were invisible, so every investigation rediscovered them. Letting an agent search its own
 * verbatim event log is the best-supported way to make it learn from past work ("The Bitter Lesson for Agent
 * Memory", Hatchery, 2026: on a database-exploration benchmark with a schema migration, a strong model went
 * from 0.42 to 0.77 with search over its past events, and written-up notes added nothing on top).
 *
 * The source is the session files (agent/loop.ts), which already hold every tool call and result. This index
 * is built from them, but it is also the record that lasts: compaction and edits can later drop messages from
 * a session file, and events once indexed are kept. Only deleting the chat (its session file goes) removes them.
 * History.db is local, like the session files it reads; nothing here leaves the machine.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { stripTurnContext } from "../agent/turn-context.js";

/** Tools whose calls are not worth remembering: reading this log itself (it would index its own results) and plumbing. */
const NOT_LOGGED = new Set(["history_search_tool", "history_read_tool", "history_query_tool", "load_tools_tool", "guide_tool"]);

/** What tool output looks like when it failed (as agent/loop.ts and the tools write it). */
const FAILED_OUTPUT = /^\s*(error\b|tool execution error|tool timed out|mcp tool error|git error|git blame error|\[no result recorded)/i;

export interface ChatInfo {
  chatId: string;
  title: string;
}

export interface LoggedEvent {
  id: number;
  sessionId: string;
  chatTitle: string | null;
  at: number;
  tool: string;
  args: Record<string, unknown>;
  argsText: string;
  asked: string;
  output: string;
  failed: boolean;
}

/** An event's text columns, as stored: `args` is the arguments' JSON. */
export interface EventText {
  id: number;
  args: string;
  argsText: string;
  asked: string;
  output: string;
}

interface EventRow {
  id: number;
  session_id: string;
  title: string | null;
  at: number;
  tool: string;
  args: string;
  args_text: string;
  asked: string;
  output: string;
  failed: number;
}

const n = (value: number) => value.toLocaleString("en-US");
const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};
const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** The argument values that say what a call did, as one searchable line: `query: SELECT …; connection: main`. */
export function argsText(args: Record<string, unknown>): string {
  return Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("; ");
}

type SessionMessage = {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  timestamp?: number;
};

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c && typeof c === "object" && (c as { type?: string }).type === "text" ? String((c as { text?: unknown }).text ?? "") : "")).join("\n");
}

/**
 * FTS5 MATCH text for what someone typed: each word quoted, so identifiers and operators are words rather than
 * syntax. `prc_v2` becomes the phrase "prc_v2" (FTS splits it into prc, v2 in order), which still finds it.
 */
function matchExpression(query: string, joiner: " " | " OR "): string | null {
  const words = query.match(/[\p{L}\p{N}_.$-]+/gu)?.map((w) => w.replace(/^[.$-]+|[.$-]+$/g, "")).filter((w) => w.length > 0) ?? [];
  if (words.length === 0) return null;
  return words.slice(0, 12).map((w) => `"${w.replace(/"/g, "")}"`).join(joiner);
}

export interface SearchOptions {
  tool?: string;
  sinceDays?: number;
  limit?: number;
  /** The chat asking, so its own hits can be marked. */
  currentSession?: string;
}

export class InvestigationLog {
  private db: Database;
  private readonly dbPath: string;

  /**
   * @param dbPath  history.db
   * @param sessionsDir  where agent/loop.ts keeps one JSON file of messages per session
   * @param chatInfo  the chat a session belongs to (its title), when there is one
   */
  constructor(dbPath: string, private readonly sessionsDir: string, private readonly chatInfo?: (sessionId: string) => ChatInfo | null) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath, { create: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA busy_timeout = 3000");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS files (
        session_id TEXT PRIMARY KEY,
        mtime      REAL NOT NULL,
        size       INTEGER NOT NULL
      )`);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS chats (
        session_id TEXT PRIMARY KEY,
        chat_id    TEXT,
        title      TEXT
      )`);
    this.db.run(`
      CREATE TABLE IF NOT EXISTS events (
        id         INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        call_id    TEXT NOT NULL,
        seq        INTEGER NOT NULL,
        at         INTEGER NOT NULL,
        tool       TEXT NOT NULL,
        args       TEXT NOT NULL,
        args_text  TEXT NOT NULL,
        asked      TEXT NOT NULL DEFAULT '',
        output     TEXT NOT NULL,
        failed     INTEGER NOT NULL DEFAULT 0,
        UNIQUE (session_id, call_id)
      )`);
    this.db.run("CREATE INDEX IF NOT EXISTS events_session ON events(session_id, seq)");
    this.db.run("CREATE INDEX IF NOT EXISTS events_tool_at ON events(tool, at)");
    this.db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
        tool, args_text, asked, output,
        content='events', content_rowid='id', tokenize='porter unicode61'
      )`);
    this.db.run(`CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events BEGIN
      INSERT INTO events_fts(rowid, tool, args_text, asked, output) VALUES (new.id, new.tool, new.args_text, new.asked, new.output);
    END`);
    this.db.run(`CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events BEGIN
      INSERT INTO events_fts(events_fts, rowid, tool, args_text, asked, output) VALUES ('delete', old.id, old.tool, old.args_text, old.asked, old.output);
    END`);
    this.db.run(`CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events BEGIN
      INSERT INTO events_fts(events_fts, rowid, tool, args_text, asked, output) VALUES ('delete', old.id, old.tool, old.args_text, old.asked, old.output);
      INSERT INTO events_fts(rowid, tool, args_text, asked, output) VALUES (new.id, new.tool, new.args_text, new.asked, new.output);
    END`);
    // What history_query_tool sees: one row per call, with the chat's title and a readable time.
    this.db.run(`CREATE VIEW IF NOT EXISTS log AS
      SELECT e.id, c.title AS chat, e.session_id, datetime(e.at / 1000, 'unixepoch') AS at, e.tool, e.args, e.args_text,
             e.asked, length(e.output) AS output_chars, e.failed, e.output
      FROM events e LEFT JOIN chats c ON c.session_id = e.session_id`);
  }

  close(): void {
    this.db.close();
  }

  /**
   * Brings the index up to date with the session files: reads only files that changed, adds their new calls,
   * and forgets sessions whose file is gone (the chat was deleted). Calls already indexed are kept even when a
   * later save of the file no longer has them (compaction, an edit), so the log only grows while its chat lives.
   */
  sync(): { sessions: number; added: number } {
    let files: string[] = [];
    try {
      files = existsSync(this.sessionsDir) ? readdirSync(this.sessionsDir).filter((f) => f.endsWith(".json")) : [];
    } catch {
      files = [];
    }
    const present = new Set<string>();
    const known = new Map(
      (this.db.query("SELECT session_id, mtime, size FROM files").all() as Array<{ session_id: string; mtime: number; size: number }>).map((r) => [r.session_id, r]),
    );
    let sessions = 0;
    let added = 0;
    for (const file of files) {
      const sessionId = file.slice(0, -".json".length);
      present.add(sessionId);
      let st;
      try {
        st = statSync(join(this.sessionsDir, file));
      } catch {
        continue;
      }
      const seen = known.get(sessionId);
      if (seen && seen.mtime === st.mtimeMs && seen.size === st.size) continue;
      let messages: SessionMessage[];
      try {
        const parsed = JSON.parse(readFileSync(join(this.sessionsDir, file), "utf8")) as unknown;
        messages = Array.isArray(parsed) ? (parsed as SessionMessage[]) : [];
      } catch {
        continue; // Mid-write or damaged: try again next time (its mtime/size aren't recorded).
      }
      added += this.indexSession(sessionId, messages);
      this.db.query("INSERT INTO files (session_id, mtime, size) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET mtime = excluded.mtime, size = excluded.size").run(sessionId, st.mtimeMs, st.size);
      sessions++;
    }
    const gone = [...known.keys()].filter((id) => !present.has(id));
    if (gone.length > 0) {
      const tx = this.db.transaction((ids: string[]) => {
        for (const id of ids) {
          this.db.query("DELETE FROM events WHERE session_id = ?").run(id);
          this.db.query("DELETE FROM files WHERE session_id = ?").run(id);
          this.db.query("DELETE FROM chats WHERE session_id = ?").run(id);
        }
      });
      tx(gone);
    }
    // Titles change (the AI title arrives after the first reply), so they are refreshed for every session.
    if (this.chatInfo) {
      const upsert = this.db.query("INSERT INTO chats (session_id, chat_id, title) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET chat_id = excluded.chat_id, title = excluded.title");
      const tx = this.db.transaction((ids: string[]) => {
        for (const id of ids) {
          const info = this.chatInfo!(id);
          upsert.run(id, info?.chatId ?? null, info?.title ?? null);
        }
      });
      tx([...present]);
    }
    return { sessions, added };
  }

  private indexSession(sessionId: string, messages: SessionMessage[]): number {
    const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
    let asked = "";
    const rows: Array<{ callId: string; at: number; tool: string; args: Record<string, unknown>; asked: string; output: string; failed: boolean }> = [];
    for (const m of messages) {
      if (!m || typeof m !== "object") continue;
      if (m.role === "user") {
        const text = stripTurnContext(textOf(m.content)).trim();
        // Rye's own nudges between tool rounds and compaction summaries are not what the user asked.
        if (text && !text.startsWith("[System]") && !text.startsWith("[Context summary")) asked = text;
      } else if (m.role === "assistant" && Array.isArray(m.content)) {
        for (const block of m.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
          if (block?.type === "toolCall" && block.id && block.name) {
            calls.set(block.id, { name: block.name, args: (block.arguments && typeof block.arguments === "object" ? block.arguments : {}) as Record<string, unknown> });
          }
        }
      } else if (m.role === "toolResult" && m.toolCallId) {
        const call = calls.get(m.toolCallId);
        const tool = call?.name ?? m.toolName ?? "";
        if (!tool || NOT_LOGGED.has(tool)) continue;
        const output = textOf(m.content);
        rows.push({
          callId: m.toolCallId,
          at: typeof m.timestamp === "number" ? m.timestamp : Date.now(),
          tool,
          args: call?.args ?? {},
          asked,
          output,
          failed: m.isError === true || FAILED_OUTPUT.test(output),
        });
      }
    }
    if (rows.length === 0) return 0;
    let added = 0;
    const tx = this.db.transaction(() => {
      let seq = (this.db.query("SELECT COALESCE(MAX(seq), -1) AS s FROM events WHERE session_id = ?").get(sessionId) as { s: number }).s;
      const insert = this.db.query(
        "INSERT OR IGNORE INTO events (session_id, call_id, seq, at, tool, args, args_text, asked, output, failed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const r of rows) {
        const res = insert.run(sessionId, r.callId, seq + 1, r.at, r.tool, JSON.stringify(r.args), argsText(r.args), r.asked.slice(0, 4_000), r.output, r.failed ? 1 : 0);
        if (res.changes > 0) {
          seq++;
          added++;
        }
      }
    });
    tx();
    return added;
  }

  private toEvent(row: EventRow): LoggedEvent {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(row.args) as Record<string, unknown>;
    } catch {
      /* kept as {} */
    }
    return {
      id: row.id,
      sessionId: row.session_id,
      chatTitle: row.title,
      at: row.at,
      tool: row.tool,
      args,
      argsText: row.args_text,
      asked: row.asked,
      output: row.output,
      failed: row.failed === 1,
    };
  }

  get(id: number): LoggedEvent | null {
    const row = this.db
      .query("SELECT e.*, c.title FROM events e LEFT JOIN chats c ON c.session_id = e.session_id WHERE e.id = ?")
      .get(id) as EventRow | null;
    return row ? this.toEvent(row) : null;
  }

  /** Full-text search over what each call asked for, what the user had asked, and what came back. Best first. */
  search(query: string, opts: SearchOptions = {}): Array<LoggedEvent & { snippet: string }> {
    const limit = Math.min(Math.max(Math.floor(opts.limit ?? 8), 1), 20);
    const filters: string[] = [];
    const params: Array<string | number> = [];
    if (opts.tool) {
      // An exact tool name, or a prefix ("sql" finds sql_query_tool and sql_schema_tool).
      filters.push("(e.tool = ? OR e.tool LIKE ?)");
      params.push(opts.tool, `${opts.tool.replace(/[%_]/g, "")}%`);
    }
    if (opts.sinceDays && opts.sinceDays > 0) {
      filters.push("e.at >= ?");
      params.push(Date.now() - opts.sinceDays * 86_400_000);
    }
    const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
    const run = (match: string) =>
      this.db
        .query(
          `SELECT e.*, c.title, snippet(events_fts, -1, '«', '»', '…', 24) AS snip
           FROM events_fts JOIN events e ON e.id = events_fts.rowid LEFT JOIN chats c ON c.session_id = e.session_id
           WHERE events_fts MATCH ? ${where}
           ORDER BY bm25(events_fts, 0.5, 4.0, 1.5, 1.0), e.at DESC LIMIT ?`,
        )
        .all(match, ...params, limit) as Array<EventRow & { snip: string }>;
    // Every word first; if nothing has them all, any of them.
    const all = matchExpression(query, " ");
    if (!all) return [];
    let rows = run(all);
    if (rows.length === 0) {
      const any = matchExpression(query, " OR ");
      if (any && any !== all) rows = run(any);
    }
    return rows.map((r) => ({ ...this.toEvent(r), snippet: r.snip }));
  }

  /** The calls just before and after one, in the same chat. */
  neighbours(event: LoggedEvent, around: number): { before: LoggedEvent[]; after: LoggedEvent[] } {
    const seq = (this.db.query("SELECT seq FROM events WHERE id = ?").get(event.id) as { seq: number } | null)?.seq ?? 0;
    const pick = (cmp: string, order: string) =>
      (this.db
        .query(`SELECT e.*, c.title FROM events e LEFT JOIN chats c ON c.session_id = e.session_id WHERE e.session_id = ? AND e.seq ${cmp} ? ORDER BY e.seq ${order} LIMIT ?`)
        .all(event.sessionId, seq, around) as EventRow[]).map((r) => this.toEvent(r));
    return { before: pick("<", "DESC").reverse(), after: pick(">", "ASC") };
  }

  /**
   * Read-only SQL over the `log` view (and the tables behind it). A separate read-only connection, one
   * statement, SELECT or WITH only: nothing here can change the log.
   */
  query(sql: string, maxRows = 100): { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean } | { error: string } {
    const text = sql.trim().replace(/;\s*$/, "");
    if (!/^(select|with)\b/i.test(text)) return { error: "Only a SELECT (or WITH … SELECT) query is allowed." };
    if (text.includes(";")) return { error: "One statement at a time." };
    const ro = new Database(this.dbPath, { readonly: true });
    try {
      ro.run("PRAGMA query_only = 1");
      const stmt = ro.query(text);
      const rows: Record<string, unknown>[] = [];
      let truncated = false;
      for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
        if (rows.length >= maxRows) {
          truncated = true;
          break;
        }
        rows.push(row);
      }
      return { columns: rows.length > 0 ? Object.keys(rows[0]) : stmt.columnNames, rows, truncated };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    } finally {
      ro.close();
    }
  }

  /** One session's events as stored (the text a history tool shows), oldest first. For PII mode's protect pass (pii/migrate.ts). */
  sessionEventTexts(sessionId: string): EventText[] {
    return (this.db.query("SELECT id, args, args_text, asked, output FROM events WHERE session_id = ? ORDER BY seq").all(sessionId) as Array<{
      id: number;
      args: string;
      args_text: string;
      asked: string;
      output: string;
    }>).map((r) => ({ id: r.id, args: r.args, argsText: r.args_text, asked: r.asked, output: r.output }));
  }

  /**
   * Replaces the text of events (their arguments, the question and the output), in one transaction. Ids, times,
   * tools and everything else stay as they are; the search index follows through the update trigger.
   */
  replaceEventTexts(rows: EventText[]): void {
    if (rows.length === 0) return;
    const update = this.db.query("UPDATE events SET args = ?, args_text = ?, asked = ?, output = ? WHERE id = ?");
    this.db.transaction(() => {
      for (const r of rows) update.run(r.args, r.argsText, r.asked, r.output, r.id);
    })();
  }

  /** How much is in the log, for a status line. */
  stats(): { events: number; sessions: number; first: number | null } {
    const r = this.db.query("SELECT COUNT(*) AS events, COUNT(DISTINCT session_id) AS sessions, MIN(at) AS first FROM events").get() as { events: number; sessions: number; first: number | null };
    return r;
  }
}

// ---------------------------------------------------------------------------
// What the tools print
// ---------------------------------------------------------------------------

/** One line naming an event: `#123 · 2026-11-20 14:02 · sql_query_tool · "Refund spike" (failed)`. */
export function eventHeading(e: LoggedEvent, currentSession?: string): string {
  const chat = e.sessionId === currentSession ? "this chat" : e.chatTitle ? `"${oneLine(e.chatTitle, 60)}"` : "an untitled chat";
  return `#${e.id} · ${when(e.at)} · ${e.tool} · ${chat}${e.failed ? " · failed" : ""}`;
}

/**
 * The start of what a call returned, on one line: its first few meaningful lines (table rules dropped) and how
 * long it was. Enough to tell "returned the average" from "returned nothing" without reading the event.
 */
export function outputGist(e: Pick<LoggedEvent, "output" | "failed">): string {
  const lines = e.output.split("\n").map((l) => l.trim()).filter((l) => l && !/^\|?[\s:|-]+\|?$/.test(l));
  if (lines.length === 0) return "(empty)";
  const head = oneLine(lines.slice(0, 3).join(" / "), 240);
  const total = e.output.split("\n").length;
  return total > 3 ? `${head} (${n(total)} lines)` : head;
}

export function formatSearch(query: string, hits: Array<LoggedEvent & { snippet: string }>, total: { events: number }, currentSession?: string): string {
  if (total.events === 0) return "The investigation log is empty: no tool calls have been recorded yet.";
  if (hits.length === 0) return `No earlier tool calls match "${query}" (searched ${n(total.events)}). Try other words: a table, column, file or error text.`;
  const lines = hits.map((h) =>
    [
      eventHeading(h, currentSession),
      ...(h.asked ? [`  asked: ${oneLine(h.asked, 140)}`] : []),
      // The call nearly whole: a query that worked is usually what's wanted, and then no read is needed.
      `  call: ${oneLine(h.argsText, 900) || "(no arguments)"}`,
      `  returned: ${outputGist(h)}`,
      `  match: ${oneLine(h.snippet, 240)}`,
    ].join("\n"),
  );
  return (
    `${hits.length} earlier tool call(s) match "${query}", best first. «…» marks the matching words. ` +
    `Each shows the call and the start of what it returned; read whole outputs with history_read_tool (events=[<numbers>]) only if you need more.\n\n${lines.join("\n\n")}`
  );
}

/** How much of an event's output history_read_tool shows unless asked for all of it. */
export const READ_OUTPUT_CHARS = 3_000;

/** The output's beginning, cut at a line end, and how much was left out. */
function headOf(output: string, max: number): { text: string; omitted: number } {
  if (output.length <= max) return { text: output, omitted: 0 };
  const cut = output.lastIndexOf("\n", max);
  const text = output.slice(0, cut > max / 2 ? cut : max);
  return { text, omitted: output.slice(text.length).split("\n").filter((l) => l.trim()).length };
}

export function formatRead(
  e: LoggedEvent,
  around: { before: LoggedEvent[]; after: LoggedEvent[] },
  currentSession?: string,
  opts: { full?: boolean } = {},
): string {
  const sql = typeof e.args.query === "string" ? e.args.query : typeof e.args.sql === "string" ? e.args.sql : null;
  const others = Object.fromEntries(Object.entries(e.args).filter(([k]) => !(sql && (k === "query" || k === "sql"))));
  const summary = (x: LoggedEvent) => `  #${x.id} ${x.tool}${x.failed ? " (failed)" : ""}: ${oneLine(x.argsText, 140)}`;
  const out = opts.full ? { text: e.output, omitted: 0 } : headOf(e.output, READ_OUTPUT_CHARS);
  return [
    eventHeading(e, currentSession),
    ...(e.asked ? [`The user had asked: ${oneLine(e.asked, 400)}`] : []),
    "",
    ...(sql ? ["Query:", "```sql", sql.trim(), "```"] : []),
    ...(Object.keys(others).length > 0 ? [`Arguments: ${JSON.stringify(others)}`] : []),
    "",
    ...(around.before.length > 0 ? ["Just before, in the same chat:", ...around.before.map(summary), ""] : []),
    "Output:",
    out.text || "(empty)",
    ...(out.omitted > 0 ? [`… ${n(out.omitted)} more line(s) not shown: history_read_tool(events=[${e.id}], full=true) for all of it.`] : []),
    ...(around.after.length > 0 ? ["", "Next, in the same chat:", ...around.after.map(summary)] : []),
  ].join("\n");
}

export const HISTORY_SCHEMA_NOTE =
  "View `log`: id, chat (title), session_id, at (UTC 'YYYY-MM-DD HH:MM:SS'), tool, args (JSON: json_extract(args, '$.query') is a SQL tool's query), " +
  "args_text, asked (the user's message that started that turn), output_chars, failed (0/1), output.";

// The default log, in the data directory, opened on first use.
let shared: InvestigationLog | null = null;
let sharedChatInfo: ((sessionId: string) => ChatInfo | null) | undefined;

/** Lets the server tell the log how to name a session's chat (tools/index.ts's chat store). */
export function setHistoryChatInfo(fn: (sessionId: string) => ChatInfo | null): void {
  sharedChatInfo = fn;
}

export function investigationLog(dataDir: string): InvestigationLog {
  shared ??= new InvestigationLog(join(dataDir, "history.db"), join(dataDir, "sessions"), (id) => sharedChatInfo?.(id) ?? null);
  return shared;
}
