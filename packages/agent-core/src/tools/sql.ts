/**
 * SQL tools: read-only queries and schema inspection against the databases
 * configured for the active environment (MySQL or PostgreSQL, any number).
 */

import { type Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describeConnections, describeProblems, engineName, listConnections, pickConnection, LEGACY_MYSQL_NAME, type DbConnection } from "../db/connections.js";
import { QUERY_TIMEOUT_MS, QueryTimeoutError, driverFor, errorText, type SqlDriver, type TableKeys } from "../db/drivers.js";
import { storeOrInline } from "../results/query.js";
import { benchFixtureDriver } from "../db/fixture-driver.js";
import { joinsLine, knowledgeMap, noteForDescribe, noteForQuery, type CallInfo } from "../relations/attach.js";
import { scopeOf } from "../relations/map.js";
import { piiOnSqlDescribe, piiOnSqlRows } from "../pii/columns.js";
import { explainMissingTable, explainUnknownName, precheckColumns, rememberColumns, sqlGuardMode } from "../db/sql-guard.js";
import { getSettings } from "../config.js";

export const SQL_QUERY_TOOL = "sql_query_tool";
export const SQL_SCHEMA_TOOL = "sql_schema_tool";
export const SQL_LIST_DATABASES_TOOL = "sql_list_databases_tool";

/** Test seam: which driver serves a connection. */
export type DriverLookup = (conn: DbConnection) => SqlDriver;
// The benchmark's fixture (db/fixture-driver.ts) serves every connection when, and only when, it is asked for.
const realDriver: DriverLookup = (conn) => benchFixtureDriver() ?? driverFor(conn.type);

// Statements that only read. Postgres additionally runs everything in a read-only transaction,
// which the server enforces; for MySQL this check is the guard, so it stays strict.
const READ_ONLY_START: Record<DbConnection["type"], RegExp> = {
  mysql: /^\s*(?:\(\s*)*(select|show|describe|desc|explain|with)\b/i,
  postgres: /^\s*(?:\(\s*)*(select|show|explain|with|values|table)\b/i,
};
// A CTE can wrap a write (WITH x AS (DELETE … RETURNING …) SELECT …). Postgres refuses that in a
// read-only transaction; for MySQL it is refused here.
const WRITE_KEYWORD = /\b(insert|update|delete|replace|drop|alter|create|truncate|grant|revoke|rename|call|load|set|lock|handler)\b/i;

/** Why a statement may not run, or null if it may. */
export function readOnlyViolation(type: DbConnection["type"], query: string): string | null {
  const allowed = type === "mysql" ? "SELECT, WITH, SHOW, DESCRIBE, EXPLAIN" : "SELECT, WITH, VALUES, TABLE, SHOW, EXPLAIN";
  if (!READ_ONLY_START[type].test(query)) return `Only read-only statements (${allowed}) are permitted.`;
  // More than one statement would let a write ride behind a SELECT.
  const withoutStrings = query.replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`[^`]*`/g, "''");
  if (/;\s*\S/.test(withoutStrings.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ""))) return "Run one statement at a time.";
  if (type === "mysql" && /^\s*(?:\(\s*)*with\b/i.test(query) && WRITE_KEYWORD.test(withoutStrings)) {
    return `Only read-only statements (${allowed}) are permitted.`;
  }
  // MySQL's EXPLAIN ANALYZE runs the statement it explains, and it accepts UPDATE and DELETE (DESCRIBE and
  // DESC are EXPLAIN's synonyms). Postgres would refuse the write in its read-only transaction; MySQL wouldn't.
  if (type === "mysql" && /^\s*(?:\(\s*)*(explain|describe|desc)\b/i.test(query) && WRITE_KEYWORD.test(withoutStrings)) {
    return "EXPLAIN may only explain a read-only statement.";
  }
  return null;
}

const where = (conn: DbConnection) => `${engineName(conn.type)} "${conn.name}"`;

/** The knowledge map's note for a result, or "" when the map is off. A failure here never fails the tool. */
function mapNote(make: (map: NonNullable<ReturnType<typeof knowledgeMap>>) => string): string {
  const map = knowledgeMap();
  if (!map) return "";
  try {
    return make(map);
  } catch (err) {
    console.warn(`[knowledge map] ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}

export async function sqlQuery(
  args: { query: string; connection?: string; database?: string },
  sessionId?: string,
  driver: DriverLookup = realDriver,
  source = SQL_QUERY_TOOL,
  call: CallInfo = {},
): Promise<string> {
  const conn = pickConnection(args.connection);
  if ("error" in conn) return `Error: ${conn.error}`;
  const query = String(args.query ?? "").trim();
  const violation = readOnlyViolation(conn.type, query);
  if (violation) return `Error: ${violation}`;
  // Columns guessed rather than seen (db/sql-guard.ts): refused before running when certainly not there ("check"),
  // and an unknown column or table in the database's error comes with the real ones ("enrich" and "check").
  const guard = sqlGuardMode();
  const guardCtx = { conn, driver: driver(conn), query, database: args.database };
  if (guard === "check") {
    const refusal = await precheckColumns(guardCtx);
    if (refusal) return refusal;
  }
  try {
    const rows = await driver(conn).query(conn, query, args.database);
    const note = mapNote((map) => noteForQuery(map, { connection: conn.name, database: args.database ?? conn.database ?? null, query, rows: rows.length }, { sessionId, ...call }));
    if (rows.length === 0) return `(no rows)${note}`;
    // PII mode: values in columns that hold personal data become known to the chat's vault, so the guard masks
    // them wherever they go. The rows the user sees are untouched. Does nothing outside PII mode.
    piiOnSqlRows({ connection: conn.name, database: args.database ?? conn.database ?? null, query, rows });
    return storeOrInline({ sessionId, source, label: query, columns: Object.keys(rows[0]), rows }) + note;
  } catch (err) {
    if (err instanceof QueryTimeoutError) {
      const seconds = err.timeoutMs / 1000;
      return err.cancelled
        ? `${where(conn)} error: the query ran longer than ${seconds}s and was cancelled on the server. ` +
            "Narrow it with a WHERE clause on an indexed column, add a LIMIT, or check it with EXPLAIN before retrying."
        : `${where(conn)} error: the query ran longer than ${seconds}s, and Rye could not cancel it, ` +
            `so it may still be running on the server (${err.hint}). Ask the user to check.`;
    }
    const message = errorText(err);
    const enriched = guard === "off" ? "" : await explainUnknownName(guardCtx, message);
    return `${where(conn)} error: ${message}${enriched}`;
  }
}

/** A table's keys as the schema tool shows them: indexes, then joins out, then joins in. */
export function formatKeys(keys: TableKeys): string[] {
  const list = (cols: string[]) => cols.join(", ");
  const lines = ["Indexes:"];
  if (keys.indexes.length === 0) lines.push("  (none)");
  for (const ix of keys.indexes) {
    const kind = ix.primary ? "PRIMARY KEY " : ix.unique ? "UNIQUE " : "";
    const method = ix.method ? ` USING ${ix.method}` : "";
    const where = ix.where ? ` WHERE ${ix.where}` : "";
    lines.push(`  - ${ix.name}: ${kind}(${list(ix.columns)})${method}${where}`);
  }
  if (keys.foreignKeys.length > 0) {
    lines.push("Foreign keys (join to):");
    for (const fk of keys.foreignKeys) lines.push(`  - (${list(fk.columns)}) → ${fk.table} (${list(fk.otherColumns)})  [${fk.name}]`);
  }
  if (keys.referencedBy.length > 0) {
    lines.push("Referenced by (joins from):");
    for (const fk of keys.referencedBy) lines.push(`  - ${fk.table} (${list(fk.columns)}) → (${list(fk.otherColumns)})  [${fk.name}]`);
  }
  if (keys.foreignKeys.length === 0 && keys.referencedBy.length === 0) {
    lines.push("Foreign keys: none declared (joins, if any, are by convention: look for matching *_id columns).");
  }
  return lines;
}

export async function sqlSchema(
  args: { table?: string; connection?: string; database?: string },
  driver: DriverLookup = realDriver,
  call: CallInfo = {},
): Promise<string> {
  const conn = pickConnection(args.connection);
  if ("error" in conn) return `Error: ${conn.error}`;
  try {
    if (args.table) {
      const columns = await driver(conn).describe(conn, args.table, args.database);
      if (!columns) {
        const missing = `Table '${args.table}' not found on ${where(conn)}.`;
        return sqlGuardMode() === "off" ? missing : missing + (await explainMissingTable({ conn, driver: driver(conn), database: args.database }, args.table));
      }
      // PII mode: classify the table's columns once, by name and type (pii/columns.ts). Nothing outside PII mode.
      piiOnSqlDescribe({ connection: conn.name, database: args.database ?? conn.database ?? null, table: args.table, columns });
      rememberColumns(conn.name, args.database ?? conn.database, args.table, columns);
      const lines = [`Schema for table: ${args.table} (${where(conn)})`, ""];
      for (const col of columns) {
        lines.push(`  ${col.name}: ${col.type} ${col.nullable ? "NULL" : "NOT NULL"}${col.key ? ` [${col.key}]` : ""}${col.default != null ? ` DEFAULT ${col.default}` : ""}`);
      }
      const keysFn = driver(conn).keys;
      let keys: TableKeys | null = null;
      if (keysFn) {
        try {
          keys = await keysFn.call(driver(conn), conn, args.table, args.database);
          lines.push("", ...formatKeys(keys));
        } catch (err) {
          // Columns are still useful; say why the keys are missing rather than failing the whole call.
          lines.push("", `(Indexes and foreign keys unavailable: ${errorText(err)})`);
        }
      }
      const table = args.table;
      return lines.join("\n") + mapNote((map) => noteForDescribe(map, { connection: conn.name, database: args.database ?? conn.database ?? null, table, columns, keys }, call));
    }
    const tables = await driver(conn).tables(conn, args.database);
    if (tables.length === 0) return `No tables found on ${where(conn)}.`;
    return `Tables on ${where(conn)}${args.database ? `, database ${args.database}` : ""}:\n${tables.map((t) => `  - ${t}`).join("\n")}`;
  } catch (err) {
    return `${where(conn)} schema error: ${errorText(err)}`;
  }
}

/** The connections of this environment, and the databases on one of them. */
export async function sqlListDatabases(args: { connection?: string } = {}, driver: DriverLookup = realDriver): Promise<string> {
  const { connections, problems } = listConnections();
  const header = connections.length
    ? `Connections in this environment:\n${describeConnections(connections)}`
    : "No database connection is configured for this environment.";
  const broken = problems.length ? `\nMisconfigured (unusable): ${describeProblems(problems)}` : "";
  if (connections.length === 0) return header + broken;

  const conn = pickConnection(args.connection);
  if ("error" in conn) return `Error: ${conn.error}\n\n${header}${broken}`;
  try {
    const names = await driver(conn).databases(conn);
    const listed = names.length
      ? names.map((d) => (d === conn.database ? `  - ${d} (default)` : `  - ${d}`)).join("\n")
      : "  (none accessible to this user)";
    return `${header}${broken}\n\nDatabases on ${where(conn)}:\n${listed}`;
  } catch (err) {
    return `${header}${broken}\n\n${where(conn)} error: ${errorText(err)}`;
  }
}

// ---------------------------------------------------------------------------
// find_tables_tool: the catalog
// ---------------------------------------------------------------------------

export const FIND_TABLES_TOOL = "find_tables_tool";
/** The catalog is rebuilt when older than this. */
const CATALOG_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Bounds on one catalog build, so a large warehouse can't stall a turn. */
const CATALOG_MAX_DATABASES = 20;
const CATALOG_MAX_TABLES = 400;
const CATALOG_BUDGET_MS = 20_000;

/**
 * Fills the catalog for a connection when it is missing or a day old: every database's tables with their
 * columns, within the bounds above. Names and types only; no rows are read.
 */
async function buildCatalog(map: NonNullable<ReturnType<typeof knowledgeMap>>, conn: DbConnection, driver: DriverLookup): Promise<string | null> {
  const built = map.catalogBuiltAt(conn.name);
  if (built !== null && Date.now() - built < CATALOG_MAX_AGE_MS) return null;
  const started = Date.now();
  const d = driver(conn);
  let databases: string[];
  try {
    databases = await d.databases(conn);
  } catch {
    databases = conn.database ? [conn.database] : [];
  }
  // The default database first: it is the one most questions are about.
  databases = [...new Set([...(conn.database ? [conn.database] : []), ...databases])].slice(0, CATALOG_MAX_DATABASES);
  let count = 0;
  let cut = false;
  for (const database of databases) {
    let tables: string[];
    try {
      tables = await d.tables(conn, database);
    } catch {
      continue;
    }
    for (const t of tables) {
      if (count >= CATALOG_MAX_TABLES || Date.now() - started > CATALOG_BUDGET_MS) {
        cut = true;
        break;
      }
      try {
        const columns = await d.describe(conn, t, database);
        if (columns) map.recordTable(scopeOf(conn.name, database), t.split(".").pop()!, columns, "catalog");
        count++;
      } catch {
        /* one unreadable table doesn't stop the rest */
      }
    }
    if (cut) break;
  }
  map.markCatalogBuilt(conn.name);
  return cut ? `(The catalog of ${conn.name} stopped at ${count} tables; tables not reached can still be found with sql_schema_tool.)` : null;
}

export async function findTables(args: { query?: string; connection?: string }, driver: DriverLookup = realDriver, call: CallInfo = {}): Promise<string> {
  const map = knowledgeMap();
  if (!map) return "The knowledge map is off ([context] knowledge_map), so there is no catalog to search. Use sql_schema_tool.";
  const query = String(args.query ?? "").trim();
  if (!query) return "Say what to look for: a thing (\"refunds\"), a column (\"price\"), or the question you're answering.";
  const { connections } = listConnections();
  const targets = args.connection ? connections.filter((c) => c.name === args.connection) : connections;
  if (targets.length === 0) return args.connection ? `No connection named '${args.connection}'. Connections: ${connections.map((c) => c.name).join(", ") || "none"}.` : "No database connection is configured for this environment.";
  const notes: string[] = [];
  for (const conn of targets) {
    const n = await buildCatalog(map, conn, driver);
    if (n) notes.push(n);
  }
  const hits = map.searchTables(query, { scopePrefix: args.connection, limit: 8 });
  if (hits.length === 0) return [`No tables match "${query}" by name, column or earlier question. Try other words, or list a database's tables with sql_schema_tool.`, ...notes].join("\n");
  const lines = hits.map((h, i) => {
    const [connection, database] = h.scope.split("/");
    const cols = h.columns.map((c) => c.name);
    const shown = cols.slice(0, 14).join(", ") + (cols.length > 14 ? `, … (${cols.length} in all)` : "");
    const usage = h.queries > 0 ? `\n   used in ${h.queries} earlier ${h.queries === 1 ? "query" : "queries"}${h.asked[0] ? `, e.g. for "${h.asked[0].slice(0, 110)}"` : ""}` : "";
    const joins = joinsLine(map, h.scope, h.table, database);
    if (call.sessionId) map.recordExposure(call.sessionId, "find", { entityKey: `${h.scope}/${h.table}`, detail: query });
    return `${i + 1}. ${connection} / ${database}.${h.table}${cols.length > 0 ? ` — ${shown}` : ""}${usage}${joins ? `\n   ${joins}` : ""}`;
  });
  return [`Tables that may hold "${query}", best first (by table and column names and by what earlier queries on them answered):`, ...lines, ...notes].join("\n");
}

/** The old MySQL-only tool names, still answered so saved SOPs, skills and chats that mention them keep working. */
export const LEGACY_MYSQL_TOOLS: Record<string, string> = {
  mysql_query_tool: SQL_QUERY_TOOL,
  mysql_schema_tool: SQL_SCHEMA_TOOL,
  mysql_list_databases_tool: SQL_LIST_DATABASES_TOOL,
};

/** The connection an old mysql_* call meant: the [mysql] section if it is there, else the first MySQL connection. */
export function legacyMysqlConnection(): string | undefined {
  const mysql = listConnections().connections.filter((c) => c.type === "mysql");
  return (mysql.find((c) => c.name === LEGACY_MYSQL_NAME) ?? mysql[0])?.name;
}

export { QUERY_TIMEOUT_MS };

// ---------------------------------------------------------------------------
// Tool definitions (pi-ai format)
// ---------------------------------------------------------------------------

const CONNECTION_ARG = Type.Optional(
  Type.String({ description: "Name of the database connection to use. Omit for the environment's default (the first one listed)." }),
);

/** `[context] sql_columns_hint`: one sentence, added only when on. */
export const SQL_COLUMNS_HINT = "Name only columns you have seen in this chat (from sql_schema_tool or an earlier result); otherwise describe the table first. ";

const SQL_QUERY_DESCRIPTION =
  "Run one read-only SQL statement against a configured database (MySQL or PostgreSQL; the connection decides the dialect). " +
  "Only reading statements are permitted (SELECT, WITH, SHOW, EXPLAIN, and DESCRIBE on MySQL). " +
  "An environment can have several connections: pass 'connection' to choose one (see sql_list_databases_tool for their names and engines). " +
  "Pass 'database' to run against another database on the same server than the connection's default. " +
  "{hint}" +
  "Join along the foreign keys sql_schema_tool lists, and filter on indexed columns. " +
  "Before a query that could be slow (a large table, no LIMIT, a filter or join on a column with no index, a function wrapped round an indexed column), " +
  "check its plan with plain EXPLAIN first (MySQL: EXPLAIN FORMAT=TREE), which shows the plan without running the query: " +
  "a full or sequential scan of a big table means rewrite it to use an index or narrow it. EXPLAIN ANALYZE runs the query, so only use it on one already known to be quick.";

export const sqlTools: Tool[] = [
  {
    name: SQL_QUERY_TOOL,
    // A getter, so the hint follows the setting without a restart.
    get description() {
      return SQL_QUERY_DESCRIPTION.replace("{hint}", getSettings().context.sql_columns_hint ? SQL_COLUMNS_HINT : "");
    },
    parameters: Type.Object({
      query: Type.String({ description: "The SQL statement, in the dialect of the connection's engine." }),
      connection: CONNECTION_ARG,
      database: Type.Optional(Type.String({ description: "Database (PostgreSQL) or schema (MySQL) to run against. Omit to use the connection's default." })),
    }),
  },
  {
    name: SQL_SCHEMA_TOOL,
    description:
      "Inspect a database's schema. With a table name, returns its columns (type, nullability, key, default), its indexes, " +
      "its foreign keys and the tables whose foreign keys point at it (how to join it); without, lists the tables. " +
      "On PostgreSQL, tables outside the public schema are named schema.table. Use 'connection' and 'database' as in sql_query_tool.",
    parameters: Type.Object({
      table: Type.Optional(Type.String({ description: "Table to describe (schema.table on PostgreSQL if not in public). Omit to list all tables." })),
      connection: CONNECTION_ARG,
      database: Type.Optional(Type.String({ description: "Database/schema to inspect. Omit to use the connection's default." })),
    }),
  },
  {
    name: FIND_TABLES_TOOL,
    description:
      "Find which tables hold something, across every database of every connection at once: by table and column names, and by the questions earlier queries on each table answered. " +
      "Use it first when you don't know where the data is, instead of listing databases and describing tables one by one. " +
      "Each hit shows its connection, database, columns, how often it was queried and its known joins. The first call on a connection builds a catalog (names only), which can take a few seconds.",
    parameters: Type.Object({
      query: Type.String({ description: "What you're looking for, in words or column names: \"refunds by region\", \"item price\", \"customer email\"." }),
      connection: Type.Optional(Type.String({ description: "Only this connection. Omit to search them all." })),
    }),
  },
  {
    name: SQL_LIST_DATABASES_TOOL,
    description:
      "List the database connections configured for the active environment (name, engine, default database, what each holds), " +
      "and the databases on one of them. Use it to find the right 'connection' and 'database' before querying.",
    parameters: Type.Object({
      connection: Type.Optional(Type.String({ description: "Connection whose databases to list. Omit for the default connection." })),
    }),
  },
];
