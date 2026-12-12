/**
 * Tools over the investigation log (history/log.ts): search, read and query every earlier tool call.
 * Group `history`, loaded with the investigation groups (sql, code_search, aws) and when the user refers
 * to earlier work, so it is at hand whenever something might have been looked up before.
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { DATA_DIR } from "../config.js";
import { formatTable } from "../results/query.js";
import { eventHeading, formatRead, formatSearch, HISTORY_SCHEMA_NOTE, investigationLog, type InvestigationLog, type LoggedEvent } from "../history/log.js";
import { currentPiiScope } from "../pii/service.js";
import { carryFromChat, unknownTokensNote } from "../chat/carry-pii.js";

export const HISTORY_TOOL_NAMES = ["history_search_tool", "history_read_tool", "history_query_tool"] as const;

export const historyTools: Tool[] = [
  {
    name: "history_search_tool",
    description:
      "Search every earlier tool call in Rye, across all chats: the SQL that was run, schemas described, code searched, logs read, and what came back. " +
      "Search before exploring something that may have been looked up before (which table holds X, a column after a migration, a query that worked, an error seen earlier), " +
      "and reuse what you find rather than rediscovering it. Each match shows the call (a query nearly whole) and the start of what it returned, " +
      "which is often enough; read whole outputs with history_read_tool.",
    parameters: Type.Object({
      query: Type.String({ description: "Words to find: table or column names, an error message, a file path, a service. Specific words work best." }),
      tool: Type.Optional(Type.String({ description: "Only calls to this tool, or tools starting with it (e.g. 'sql', 'code_search_tool')." })),
      since_days: Type.Optional(Type.Integer({ minimum: 1, description: "Only calls from the last N days." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "How many matches (default 8)." })),
    }),
  },
  {
    name: "history_read_tool",
    description:
      "Read earlier tool calls (up to 5 in one go): what the user had asked, the exact call (a SQL query in full), its output (the first 3,000 characters unless full), " +
      "and, for a single event, the calls just before and after it in the same chat.",
    parameters: Type.Object({
      events: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }), { maxItems: 5, description: "Event numbers from history_search_tool (the #123s)." })),
      event: Type.Optional(Type.Integer({ minimum: 1, description: "One event number (same as events=[n])." })),
      full: Type.Optional(Type.Boolean({ description: "The whole output instead of its first 3,000 characters." })),
      around: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: "How many neighbouring calls to list on each side (default 3 for one event, 0 for several)." })),
    }),
  },
  {
    name: "history_query_tool",
    description:
      "Run one read-only SQL query (SQLite) over the log of earlier tool calls, for questions search can't answer: which tables were queried most, every query against a table, " +
      `failures by tool, what was looked at last week. ${HISTORY_SCHEMA_NOTE} Full-text search is in events_fts (MATCH); prefer history_search_tool for words. At most 100 rows.`,
    parameters: Type.Object({
      sql: Type.String({ description: "One SELECT (or WITH … SELECT), e.g. SELECT json_extract(args, '$.query') AS q, at FROM log WHERE tool = 'sql_query_tool' AND args_text LIKE '%returns%' ORDER BY at DESC LIMIT 20" }),
    }),
  },
];

/** The log in the data directory, brought up to date before every use (only changed session files are read). */
function freshLog(): InvestigationLog {
  const log = investigationLog(DATA_DIR);
  log.sync();
  return log;
}

export function historySearch(
  args: { query?: string; tool?: string; since_days?: number; limit?: number },
  sessionId?: string,
  log: InvestigationLog = freshLog(),
): string {
  const query = String(args.query ?? "").trim();
  if (!query) return "Say what to look for: a table, a column, an error, a file.";
  const hits = log.search(query, { tool: args.tool, sinceDays: args.since_days, limit: args.limit, currentSession: sessionId });
  const unknown = new Set<string>();
  return formatSearch(query, hits.map((h) => piiEvent(h, unknown)), log.stats(), sessionId) + unknownTokensNote(unknown);
}

/**
 * PII mode: an event as this chat's model may see it. Other chats' events hold their own tokens (their session
 * files are saved as their models saw them), which mean nothing here: they are translated into this chat's tokens
 * through the vault, value by value, and then everything is masked as this chat masks, before the formatting
 * below cuts anything ("mask, then cut"). The chat's title is masked too. A no-op outside PII mode.
 */
function piiEvent<T extends LoggedEvent>(e: T, unknown: Set<string>): T {
  if (!currentPiiScope()) return e;
  const fields = carryFromChat(
    { args: e.args, argsText: e.argsText, asked: e.asked, output: e.output, chatTitle: e.chatTitle, ...("snippet" in e ? { snippet: (e as { snippet: string }).snippet } : {}) },
    e.sessionId,
    unknown,
  );
  return { ...e, ...fields };
}

const MAX_READ = 5;

export function historyRead(
  args: { event?: number | string; events?: Array<number | string> | number | string; full?: boolean; around?: number },
  sessionId?: string,
  log: InvestigationLog = freshLog(),
): string {
  const asked = [...(Array.isArray(args.events) ? args.events : args.events !== undefined ? [args.events] : []), ...(args.event !== undefined ? [args.event] : [])];
  const ids = [...new Set(asked.map((x) => Number(String(x).replace(/^#/, ""))))];
  if (ids.length === 0 || ids.some((id) => !Number.isInteger(id) || id < 1)) return "Give event numbers from history_search_tool, e.g. events=[123, 130].";
  const several = ids.length > 1;
  const around = Math.min(Math.max(Math.floor(args.around ?? (several ? 0 : 3)), 0), 10);
  const unknown = new Set<string>();
  const parts = ids.slice(0, MAX_READ).map((id) => {
    const found = log.get(id);
    if (!found) return `No event #${id} in the log. It may belong to a chat that was deleted.`;
    const near = log.neighbours(found, around);
    const event = piiEvent(found, unknown);
    return formatRead(event, { before: near.before.map((x) => piiEvent(x, unknown)), after: near.after.map((x) => piiEvent(x, unknown)) }, sessionId, { full: args.full === true });
  });
  if (ids.length > MAX_READ) parts.push(`(Read ${MAX_READ} of ${ids.length}; ask again for the rest.)`);
  return parts.join("\n\n---\n\n") + unknownTokensNote(unknown);
}

export function historyQuery(args: { sql?: string }, log: InvestigationLog = freshLog()): string {
  const sql = String(args.sql ?? "").trim();
  if (!sql) return `Give one SELECT. ${HISTORY_SCHEMA_NOTE}`;
  const res = log.query(sql);
  if ("error" in res) return `Error: ${res.error}\n${HISTORY_SCHEMA_NOTE}`;
  if (res.rows.length === 0) return "No rows.";
  // PII mode: each row translated from the chat it came from when the query selected its session_id, else by the
  // tokens' own prefixes (before formatTable cuts any cell).
  const unknown = new Set<string>();
  const rows = currentPiiScope()
    ? res.rows.map((row) => carryFromChat(row, typeof row.session_id === "string" ? row.session_id : null, unknown))
    : res.rows;
  return `${res.rows.length} row(s)${res.truncated ? " (stopped at 100: narrow the query)" : ""}\n\n${formatTable(res.columns, rows)}${unknownTokensNote(unknown)}`;
}

export { eventHeading };
