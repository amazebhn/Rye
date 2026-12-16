/**
 * Where the knowledge map meets the SQL tools (docs/design/investigations.md §2): after a query or a table
 * description it records what was learned (W1) and returns a short "Known to Rye" note for the result, so
 * what earlier work found reaches the agent at the moment it touches the same tables, without the agent
 * having to ask for it.
 *
 * - T1, attach: joins learned from earlier queries (not declared keys, which the schema tool prints itself)
 *   for the tables just touched, each said once per chat, plus how often a table was used and for what.
 * - T2, check: a query that joins two tables on a condition other than the ones known for them gets a
 *   warning with the known ones. It still runs: the note only asks the agent to check.
 *
 * Off unless the server enabled it (`enableKnowledgeMap`) and `[context] knowledge_map` is on, so tests and
 * scripts that call the SQL tools never write to a real data directory.
 */

import { join } from "node:path";
import { getSettings } from "../config.js";
import type { ColumnInfo, TableKeys } from "../db/drivers.js";
import { canonicalJoin, KnowledgeMap, scopeOf, type JoinEnd, type KnownJoin } from "./map.js";
import { parseSql } from "./sql-parse.js";

let dataDir: string | null = null;
let shared: KnowledgeMap | null = null;

/** Called by the server once: the map lives in its data directory. */
export function enableKnowledgeMap(dir: string): void {
  dataDir = dir;
}

/** The map, or null when it isn't enabled (by the server, and in settings). */
export function knowledgeMap(): KnowledgeMap | null {
  if (!dataDir || !getSettings().context.knowledge_map) return null;
  shared ??= new KnowledgeMap(join(dataDir, "relations.db"));
  return shared;
}

/** For tests: a map of their own, or none. */
export function setKnowledgeMapForTests(map: KnowledgeMap | null): void {
  shared = map;
  dataDir = map ? "(test)" : null;
}

const MAX_LINES = 5;
const HEADING = "Known to Rye (from declared keys and earlier queries that returned rows; hints to check, not facts):";

export interface CallInfo {
  sessionId?: string;
  callId?: string;
  /** The user's message this turn. */
  asked?: string;
}

const ref = (c: CallInfo) => (c.sessionId && c.callId ? `${c.sessionId}:${c.callId}` : null);
const dbOf = (scope: string) => scope.slice(scope.indexOf("/") + 1);

function joinText(j: { a: JoinEnd; b: JoinEnd }, database: string | null): string {
  const name = (e: JoinEnd) => (database && dbOf(e.scope) !== database.toLowerCase() ? `${dbOf(e.scope)}.${e.table}` : e.table);
  return `${name(j.a)}.${j.a.column} = ${name(j.b)}.${j.b.column}`;
}

function evidence(j: KnownJoin): string {
  if (j.source === "fk") return "declared foreign key";
  const used = `used in ${j.uses} earlier ${j.uses === 1 ? "query" : "queries"} that returned rows`;
  return j.empties > 0 ? `${used}; ${j.empties} other${j.empties === 1 ? "" : "s"} returned nothing` : used;
}

/** A join worth suggesting: declared, or one that has returned rows more often than not. */
const trusted = (j: KnownJoin) => j.source === "fk" || j.uses > j.empties;

const identOf = (j: { a: JoinEnd; b: JoinEnd }) => canonicalJoin(j.a, j.b).ident;
const tableId = (e: { scope: string; table: string }) => `${e.scope}/${e.table}`;

function note(lines: string[]): string {
  return lines.length > 0 ? `\n\n${HEADING}\n${lines.slice(0, MAX_LINES + 2).join("\n")}` : "";
}

/** After a query ran: check its joins against the known ones (T2), attach joins learned before (T1), then record it (W1). */
export function noteForQuery(
  map: KnowledgeMap,
  q: { connection: string; database: string | null; query: string; rows: number },
  call: CallInfo,
): string {
  const parsed = parseSql(q.query);
  if (parsed.tables.length === 0) return "";
  const tables = [...new Map(parsed.tables.map((t) => {
    const e = { scope: scopeOf(q.connection, t.database ?? q.database), table: t.table };
    return [tableId(e), e] as const;
  })).values()];
  const joins = parsed.joins.map((j) => ({
    a: { scope: scopeOf(q.connection, j.a.database ?? q.database), table: j.a.table, column: j.a.column },
    b: { scope: scopeOf(q.connection, j.b.database ?? q.database), table: j.b.table, column: j.b.column },
  }));
  const used = new Set(joins.map(identOf));
  const known = map.joinsOf(tables);
  const shown = call.sessionId ? map.shownJoins(call.sessionId) : new Set<string>();
  const lines: string[] = [];
  const mentioned = new Set<string>();

  // T2: this query joins A and B, and none of its conditions is one known for A and B.
  const pairs = new Map<string, { a: string; b: string; written: string[] }>();
  for (const j of joins) {
    const [x, y] = [tableId(j.a), tableId(j.b)].sort();
    const p = pairs.get(`${x}|${y}`) ?? { a: x, b: y, written: [] };
    p.written.push(joinText(j, q.database));
    pairs.set(`${x}|${y}`, p);
  }
  for (const p of pairs.values()) {
    const between = known.filter((k) => [tableId(k.a), tableId(k.b)].sort().join("|") === `${p.a}|${p.b}`);
    const good = between.filter(trusted);
    if (good.length > 0 && !good.some((k) => used.has(identOf(k)))) {
      const alts = good.slice(0, 2).map((k) => `${joinText(k, q.database)} (${evidence(k)})`).join(" or ");
      lines.push(`⚠ This query joins on ${p.written.join(" and ")}, but these tables are known to join on ${alts}. Check which is right before trusting the result.`);
      for (const k of good.slice(0, 2)) {
        mentioned.add(k.id);
        if (call.sessionId) map.recordExposure(call.sessionId, "T2", { relationId: k.id, detail: p.written.join("; ") });
      }
      continue;
    }
    // The join written here has come back empty more often than not before: likely the wrong one.
    const doubtful = between.find((k) => used.has(identOf(k)) && k.source === "query_log" && k.empties > 0 && k.empties >= k.uses);
    if (doubtful) {
      lines.push(`⚠ The join ${joinText(doubtful, q.database)} returned nothing in ${doubtful.empties} of ${doubtful.uses + doubtful.empties} earlier queries. If this result looks thin or empty, check the join (a column filled only for some rows, or a different key).`);
      mentioned.add(doubtful.id);
      if (call.sessionId) map.recordExposure(call.sessionId, "T2", { relationId: doubtful.id, detail: "doubtful join" });
    }
  }

  // T1: joins learned from earlier queries, from these tables to others, not yet said in this chat.
  const learned = known.filter((k) => k.source === "query_log" && trusted(k) && !used.has(identOf(k)) && !mentioned.has(k.id) && !shown.has(k.id));
  for (const k of learned.slice(0, MAX_LINES - lines.length)) {
    lines.push(`• ${joinText(k, q.database)} (${evidence(k)})`);
    if (call.sessionId) map.recordExposure(call.sessionId, "T1", { relationId: k.id });
  }

  map.recordQuery(tables, joins, { rows: q.rows, asked: call.asked, ref: ref(call) });
  return note(lines);
}

/** After a table was described: record its columns and keys (W1), and attach what earlier queries learned about it (T1). */
export function noteForDescribe(
  map: KnowledgeMap,
  d: { connection: string; database: string | null; table: string; columns: ColumnInfo[]; keys: TableKeys | null },
  call: CallInfo,
): string {
  const parts = d.table.replace(/["`]/g, "").split(".");
  const table = parts[parts.length - 1].toLowerCase();
  const database = parts.length > 1 ? parts[parts.length - 2] : d.database;
  const scope = scopeOf(d.connection, database);
  map.recordTable(scope, table, d.columns);
  if (d.keys) map.recordForeignKeys(scope, table, d.keys, ref(call));

  const lines: string[] = [];
  const info = map.tableInfo(scope, table);
  if (info && info.queries > 0) {
    const examples = info.asked.slice(0, 2).map((a) => `"${a.length > 110 ? `${a.slice(0, 110)}…` : a}"`).join("; ");
    lines.push(`• Used in ${info.queries} earlier ${info.queries === 1 ? "query" : "queries"}${examples ? `, for: ${examples}` : ""}.`);
    if (call.sessionId) map.recordExposure(call.sessionId, "T1", { entityKey: `${scope}/${table}`, detail: "usage" });
  }
  const all = map.joinsOf([{ scope, table }]);
  const declared = new Set(all.filter((k) => k.source === "fk").map(identOf));
  const shown = call.sessionId ? map.shownJoins(call.sessionId) : new Set<string>();
  const learned = all.filter((k) => k.source === "query_log" && trusted(k) && !declared.has(identOf(k)) && !shown.has(k.id));
  for (const k of learned.slice(0, MAX_LINES)) {
    lines.push(`• Joins (not declared as a key): ${joinText(k, database)} (${evidence(k)})`);
    if (call.sessionId) map.recordExposure(call.sessionId, "T1", { relationId: k.id });
  }
  return note(lines);
}

/** How `find_tables_tool` prints a hit's known joins: declared first, then learned, at most three. */
export function joinsLine(map: KnowledgeMap, scope: string, table: string, database: string | null): string {
  const joins = map.joinsOf([{ scope, table }]).filter(trusted).slice(0, 3);
  return joins.length > 0 ? `joins: ${joins.map((k) => `${joinText(k, database)} (${k.source === "fk" ? "declared" : `${k.uses}× in queries`})`).join("; ")}` : "";
}
