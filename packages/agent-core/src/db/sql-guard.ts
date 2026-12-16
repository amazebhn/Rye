/**
 * Queries that name a column or table that isn't there (small models guess `price` where the table has `prc_v2`).
 *
 * - **Enrich** (`[context] sql_guard = "enrich"`): when the database refuses a query for an unknown column or table
 *   (Postgres 42703 / 42P01, MySQL ER_BAD_FIELD_ERROR / ER_NO_SUCH_TABLE, SQLite "no such column/table"), the
 *   error is followed by the real columns of the tables the query names, near matches for the bad name and, for
 *   an unknown table, the closest tables. The next query can then be right without a separate schema call.
 * - **Check** (`"check"`): before running, the columns a query names are compared with the columns Rye already
 *   knows for its tables (this module's cache, filled by the schema tool and by the describes done here, and the
 *   knowledge map's catalog). Only a name that is certainly unknown counts (see `certainUnknownColumns`), and the
 *   table is described again before refusing, so a stale cache never blocks a query: on any doubt, it runs.
 *
 * Names and types only: no row value is read or kept. Table and column names are schema, not personal data, so
 * PII mode needs nothing here (it masks values, and these messages carry none).
 */

import { getSettings } from "../config.js";
import { knowledgeMap } from "../relations/attach.js";
import { scopeOf } from "../relations/map.js";
import { parseSql, scrub, type TableRef } from "../relations/sql-parse.js";
import type { DbConnection } from "./connections.js";
import type { SqlDriver } from "./drivers.js";

export type SqlGuardMode = "off" | "enrich" | "check";

export function sqlGuardMode(): SqlGuardMode {
  return getSettings().context.sql_guard;
}

// ---------------------------------------------------------------------------
// Reading the database's error
// ---------------------------------------------------------------------------

export interface UnknownName {
  kind: "column" | "table";
  /** The name without its qualifier, unquoted. */
  name: string;
  /** For a column, the table or alias written before it; for a table, its database or schema. */
  qualifier: string | null;
}

const unquote = (s: string) => s.trim().replace(/^["`[]+|["`\]]+$/g, "");

function splitQualified(raw: string, kind: UnknownName["kind"]): UnknownName {
  const parts = raw.split(".").map(unquote).filter(Boolean);
  const name = parts.pop() ?? unquote(raw);
  return { kind, name, qualifier: parts.length > 0 ? parts[parts.length - 1] : null };
}

const ERROR_SHAPES: Array<{ kind: UnknownName["kind"]; re: RegExp }> = [
  // SQLite (and the benchmark's fixture): "no such column: o.price", "no such table: main.items".
  { kind: "column", re: /no such column:\s*([^\s()]+)/i },
  { kind: "table", re: /no such table:\s*([^\s()]+)/i },
  // MySQL: "Unknown column 'o.price' in 'field list'", "Table 'shop.items' doesn't exist".
  { kind: "column", re: /unknown column '([^']+)'/i },
  { kind: "table", re: /table '([^']+)' doesn't exist/i },
  // Postgres: 'column "price" does not exist', "column o.price does not exist", 'relation "items" does not exist'.
  { kind: "column", re: /column ((?:"[^"]+"|[\w$]+)(?:\.(?:"[^"]+"|[\w$]+))*) does not exist/i },
  { kind: "table", re: /relation ((?:"[^"]+"|[\w$]+)(?:\.(?:"[^"]+"|[\w$]+))*) does not exist/i },
];

/** The unknown column or table a database error names, or null when the error is about something else. */
export function unknownNameIn(message: string): UnknownName | null {
  for (const { kind, re } of ERROR_SHAPES) {
    const m = message.match(re);
    if (m) return splitQualified(m[1], kind);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Near matches
// ---------------------------------------------------------------------------

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const isSubsequence = (short: string, long: string) => {
  let i = 0;
  for (const ch of long) if (ch === short[i]) i++;
  return i === short.length;
};

/** How alike two identifiers are, 0–1: typos, abbreviations (price → prc), prefixes and shared words, also word by word (price → prc_v2). */
export function nameSimilarity(x: string, y: string): number {
  let score = wholeSimilarity(x, y);
  const parts = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const [px, py] = [parts(x), parts(y)];
  const compound = /[^a-z0-9]/i;
  if (compound.test(y)) for (const p of py) score = Math.max(score, 0.95 * wholeSimilarity(x, p));
  if (compound.test(x)) for (const p of px) score = Math.max(score, 0.9 * wholeSimilarity(p, y));
  return score;
}

function wholeSimilarity(x: string, y: string): number {
  const a = x.toLowerCase().replace(/[^a-z0-9]/g, "");
  const b = y.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!a || !b) return 0;
  if (a === b) return 1;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const ratio = short.length / long.length;
  let score = 1 - levenshtein(a, b) / long.length;
  // A short name inside a much longer one ("ref" in "refundamount") says little.
  if (short.length >= 3 && ratio >= 0.34 && long.includes(short)) score = Math.max(score, 0.6 + 0.35 * ratio);
  if (short.length >= 3 && ratio >= 0.34 && isSubsequence(short, long) && short[0] === long[0]) score = Math.max(score, 0.5 + 0.35 * ratio);
  let prefix = 0;
  while (prefix < short.length && short[prefix] === long[prefix]) prefix++;
  if (prefix >= 3) score = Math.max(score, 0.45 + 0.4 * (prefix / short.length) * Math.max(ratio, 0.5));
  const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  const wa = words(x);
  const wb = words(y);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  if (shared > 0) score = Math.max(score, 0.45 + 0.4 * (shared / Math.max(wa.size, wb.size)));
  return Math.min(score, 0.99);
}

/** Up to `limit` candidates most like `name`, best first, above a floor. */
export function similarNames(name: string, candidates: string[], limit = 3): string[] {
  return [...new Set(candidates)]
    .map((c) => ({ c, s: nameSimilarity(name, c) }))
    .filter((x) => x.s > 0.5)
    .sort((p, q) => q.s - p.s || p.c.localeCompare(q.c))
    .slice(0, limit)
    .map((x) => x.c);
}

// ---------------------------------------------------------------------------
// What Rye knows of the schema
// ---------------------------------------------------------------------------

export interface KnownColumn {
  name: string;
  type: string;
  key?: string;
  /** False when the column is declared NOT NULL; unknown (the knowledge map's columns) when absent. */
  nullable?: boolean;
}

/** Columns learned here, by the schema tool and by this module's own describes, are trusted this long. */
const CACHE_TTL_MS = 30 * 60_000;
/** The knowledge map's columns (from the schema tool or the daily catalog) are only a hint after this. */
const MAP_TTL_MS = 24 * 60 * 60_000;
const MAX_TABLES = 4;
const MAX_COLUMNS = 80;
const MAX_TABLE_NAMES = 40;
/** The note added to an error never grows past this. */
const MAX_NOTE_CHARS = 3_000;

const columnCache = new Map<string, { columns: KnownColumn[]; at: number }>();
const tableListCache = new Map<string, { tables: string[]; at: number }>();

const norm = (s: string) => unquote(s).toLowerCase();
const cacheKey = (connection: string, database: string | null | undefined, table: string) => `${norm(connection)}|${norm(database ?? "")}|${norm(table)}`;

/** The schema tool and this module's describes report what they saw. */
export function rememberColumns(connection: string, database: string | null | undefined, table: string, columns: KnownColumn[]): void {
  columnCache.set(cacheKey(connection, database, table), { columns: columns.map((c) => ({ name: c.name, type: c.type, key: c.key ?? "", nullable: c.nullable })), at: Date.now() });
}

/** For tests: start from nothing. */
export function clearSchemaCache(): void {
  columnCache.clear();
  tableListCache.clear();
}

interface Ctx {
  conn: DbConnection;
  driver: SqlDriver;
  query: string;
  /** The `database` the tool was given, if any. */
  database?: string;
}

/** How a table written in a query is described: a qualifier is a database on MySQL, a schema on Postgres. */
function describeTarget(ctx: Ctx, ref: Pick<TableRef, "database" | "table">): { database: string | undefined; name: string } {
  if (ctx.conn.type === "mysql") return { database: ref.database ?? ctx.database, name: ref.table };
  return { database: ctx.database, name: ref.database ? `${ref.database}.${ref.table}` : ref.table };
}

/** The scope the knowledge map keeps a table under (it records tables by their last name in their database). */
function mapScope(ctx: Ctx, ref: Pick<TableRef, "database">): string {
  return scopeOf(ctx.conn.name, ref.database ?? ctx.database ?? ctx.conn.database ?? null);
}

/** Known columns without asking the database: this cache, then the knowledge map. Null when unknown or stale. */
function cachedColumns(ctx: Ctx, ref: Pick<TableRef, "database" | "table">): KnownColumn[] | null {
  const t = describeTarget(ctx, ref);
  const hit = columnCache.get(cacheKey(ctx.conn.name, t.database ?? ctx.conn.database, t.name));
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.columns;
  try {
    const fromMap = knowledgeMap()?.tableColumns(mapScope(ctx, ref), ref.table);
    if (fromMap && Date.now() - fromMap.describedAt < MAP_TTL_MS) return fromMap.columns;
  } catch {
    /* the map is only a hint */
  }
  return null;
}

/** Columns from the database itself (refreshing the cache), or null when the table isn't there or can't be read. */
async function describeFresh(ctx: Ctx, ref: Pick<TableRef, "database" | "table">): Promise<KnownColumn[] | null> {
  const t = describeTarget(ctx, ref);
  try {
    const columns = await ctx.driver.describe(ctx.conn, t.name, t.database);
    if (!columns) {
      columnCache.delete(cacheKey(ctx.conn.name, t.database ?? ctx.conn.database, t.name));
      return null;
    }
    rememberColumns(ctx.conn.name, t.database ?? ctx.conn.database, t.name, columns);
    return columns.map((c) => ({ name: c.name, type: c.type, key: c.key, nullable: c.nullable }));
  } catch {
    return null;
  }
}

async function tablesIn(ctx: Ctx, database: string | undefined): Promise<string[] | null> {
  const key = `${norm(ctx.conn.name)}|${norm(database ?? ctx.conn.database ?? "")}`;
  const hit = tableListCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.tables;
  try {
    const tables = await ctx.driver.tables(ctx.conn, database);
    tableListCache.set(key, { tables, at: Date.now() });
    return tables;
  } catch {
    return null;
  }
}

/**
 * What to add when sql_schema_tool is asked for a table that isn't there (a guessed name: "items" for items_g2):
 * the closest tables, the database's tables, and the closest one's columns. "" when the list can't be read.
 */
export async function explainMissingTable(ctx: Omit<Ctx, "query">, table: string): Promise<string> {
  try {
    const all = (await tablesIn({ ...ctx, query: "" }, ctx.database)) ?? [];
    if (all.length === 0) return "";
    const last = (t: string) => t.split(".").pop()!;
    const near = similarNames(last(table), all.map(last)).map((n) => all.find((t) => last(t) === n)!);
    const where = ctx.database ?? ctx.conn.database;
    const lines = [
      `${near.length ? `Closest: ${quoted(near)}. ` : ""}Tables${where ? ` in ${where}` : ""}: ${all.slice(0, MAX_TABLE_NAMES).join(", ")}${all.length > MAX_TABLE_NAMES ? `, … (${all.length} in all; find_tables_tool searches them)` : ""}`,
    ];
    if (near[0]) {
      const cols = await describeFresh({ ...ctx, query: "" }, { database: null, table: near[0] });
      if (cols) lines.push(`Columns of ${near[0]}: ${columnList(cols, COLUMN_LISTS_CHARS / 2)}`);
    }
    return `\n${bounded(lines)}`;
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Which names in a query are certainly not columns of its tables
// ---------------------------------------------------------------------------

type Tok = { text: string; kind: "ident" | "dq" | "num" | "op" | "str" };

function tokenize(sql: string): Tok[] {
  const out: Tok[] = [];
  for (const m of scrub(sql).matchAll(/''|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][\w$]*|\d+(?:\.\d+)?(?:e[+-]?\d+)?|::|<>|!=|<=|>=|\|\||\S/gi)) {
    const t = m[0];
    const kind: Tok["kind"] = t === "''" ? "str" : t.startsWith('"') ? "dq" : /^[`[]/.test(t) || /^[A-Za-z_]/.test(t) ? "ident" : /^\d/.test(t) ? "num" : "op";
    out.push({ text: t, kind });
  }
  return out;
}

/** Words that are SQL, never a column: keywords, types, date parts, functions written without parentheses. */
const SQL_WORDS = new Set(
  (
    "select distinct all from where and or not in is null like ilike glob regexp rlike between exists case when then else end as on using join left right inner " +
    "outer full cross natural group by order having limit offset fetch first next rows row only union intersect except asc desc nulls last with recursive " +
    "over partition window range groups preceding following unbounded current filter within lateral escape similar to any some array values true false unknown " +
    "interval cast convert collate at time zone div mod xor binary separator top percent ties against match boolean mode natural " +
    "int integer bigint smallint tinyint mediumint numeric decimal real float double precision text varchar char character varying nchar date datetime timestamp " +
    "timestamptz timetz bool json jsonb uuid signed unsigned bytea money serial bigserial blob clob " +
    "year month day hour minute second week quarter dow doy epoch isodow isoyear decade century millennium milliseconds microseconds timezone timezone_hour " +
    "timezone_minute day_hour day_minute day_second hour_minute hour_second minute_second year_month microsecond " +
    "current_date current_time current_timestamp localtime localtimestamp current_user session_user user current_schema current_catalog current_role " +
    "default distinctrow straight_join sql_calc_found_rows sql_no_cache high_priority for update share nowait skip locked of key"
  ).split(/\s+/),
);
/** Columns every row has without being declared. */
const SYSTEM_COLUMNS = new Set(["ctid", "xmin", "xmax", "cmin", "cmax", "tableoid", "oid", "rowid", "_rowid_"]);

/** Tokens that can come right before a column in an expression. */
const BEFORE_COLUMN = new Set(["select", "distinct", "where", "and", "or", "not", "by", "on", "having", "when", "then", "else", "case", "(", ",", "=", "<", ">", "<=", ">=", "<>", "!=", "+", "-", "*", "/", "%", "||"]);
/** Tokens that can come right after a column in an expression. */
const AFTER_COLUMN = new Set([",", ")", "from", "where", "and", "or", "as", "is", "in", "not", "like", "ilike", "between", "asc", "desc", "group", "order", "limit", "having", "then", "end", "else", "when", "=", "<", ">", "<=", ">=", "<>", "!=", "+", "-", "*", "/", "%", "||", ";"]);

const low = (t: Tok | undefined) => (t ? (t.kind === "ident" ? norm(t.text) : t.text.toLowerCase()) : "");

export interface UnknownColumn {
  /** The table the name was checked against (as written in the query, with its database if it had one). */
  table: string;
  column: string;
  /** As written: "o.price" or "price". */
  written: string;
}

/**
 * Columns a query names that are certainly not in the tables it reads, given those tables' columns. A reader, not a
 * parser, so it reports only what it can be sure of and stays silent otherwise:
 * - `q.col` where `q` is the alias or name of exactly one table the query reads (not a CTE, not a derived table or a
 *   select-list alias, not an alias used twice), that table's columns are known, and `col` matches none of them in
 *   any letter case;
 * - a bare `col` only in a plain SELECT from one table (no join, subquery, CTE or set operation), in a column's
 *   place, not a keyword, function, type or alias defined in the query, never double-quoted (a string in MySQL).
 * `columnsOf` gives a table's columns, or null when they aren't known (then that table is not checked).
 */
export function certainUnknownColumns(sql: string, columnsOf: (ref: TableRef) => KnownColumn[] | null): UnknownColumn[] {
  // Text the reader can't see through: escaped quotes, dollar quoting, MySQL's # comments.
  if (/\\|\$\w*\$|#/.test(sql)) return [];
  const parsed = parseSql(sql);
  if (parsed.tables.length === 0) return [];
  const toks = tokenize(sql);
  const kw = (i: number) => low(toks[i]);

  // Table names in FROM / JOIN positions (and FROM lists): never column references.
  const tableTok = new Set<number>();
  const markName = (start: number): number => {
    let i = start;
    if (toks[i]?.kind !== "ident" && toks[i]?.kind !== "dq") return i;
    tableTok.add(i);
    while (toks[i + 1]?.text === "." && toks[i + 2] && (toks[i + 2].kind === "ident" || toks[i + 2].kind === "dq")) {
      tableTok.add(i + 1).add(i + 2);
      i += 2;
    }
    return i + 1;
  };
  for (let i = 0; i < toks.length; i++) {
    const w = kw(i);
    if (w !== "from" && w !== "join") continue;
    let j = markName(i + 1);
    if (w === "from") {
      // FROM a x, b y: skip an alias, then a comma starts another table.
      for (;;) {
        if (kw(j) === "as") j++;
        if (toks[j]?.kind === "ident" && !SQL_WORDS.has(kw(j))) j++;
        if (toks[j]?.text !== ",") break;
        j = markName(j + 1);
      }
    }
  }

  // Names the query defines: aliases after AS, after a closing parenthesis (derived tables, `count(*) n`), and
  // after another name or a literal (`SELECT prc_v2 p`).
  const defined = new Set<string>();
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind !== "ident" && t.kind !== "dq") continue;
    const prev = toks[i - 1];
    const p = low(prev);
    if (p === "as" || prev.text === ")" || prev.kind === "num" || prev.kind === "str" || ((prev.kind === "ident" || prev.kind === "dq") && !SQL_WORDS.has(p) && toks[i - 2]?.text !== "::")) {
      defined.add(norm(t.text));
    }
  }
  // CTE names (WITH x AS (…), y AS (…)).
  for (const m of scrub(sql).matchAll(/(?:\bwith\s+(?:recursive\s+)?|,\s*)("[^"]+"|`[^`]+`|[A-Za-z_][\w$]*)\s*(?:\([^)]*\)\s*)?as\s*\(/gi)) defined.add(norm(m[1]));

  const out: UnknownColumn[] = [];
  const seen = new Set<string>();
  const report = (ref: TableRef, column: string, written: string) => {
    const key = `${ref.database ?? ""}.${ref.table}.${column.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ table: ref.database ? `${ref.database}.${ref.table}` : ref.table, column, written });
  };
  const has = (cols: KnownColumn[], name: string) => SYSTEM_COLUMNS.has(name.toLowerCase()) || cols.some((c) => c.name.toLowerCase() === name.toLowerCase());

  // Qualified: q.col (not db.table.col, not schema.function(…)).
  for (let i = 0; i + 2 < toks.length; i++) {
    if (toks[i + 1].text !== "." || tableTok.has(i) || tableTok.has(i + 2)) continue;
    const q = toks[i];
    const c = toks[i + 2];
    if ((q.kind !== "ident" && q.kind !== "dq") || (c.kind !== "ident" && c.kind !== "dq")) continue;
    if (toks[i - 1]?.text === "." || toks[i + 3]?.text === "." || toks[i + 3]?.text === "(") continue;
    const qual = norm(q.text);
    if (defined.has(qual) && !parsed.tables.some((t) => t.alias === qual)) continue;
    const byAlias = parsed.tables.filter((t) => t.alias === qual);
    const candidates = byAlias.length > 0 ? byAlias : parsed.tables.filter((t) => t.table === qual && t.alias === null);
    const distinct = new Set(candidates.map((t) => `${t.database ?? ""}.${t.table}`));
    if (distinct.size !== 1) continue;
    // A derived table or CTE that reuses the alias of a real table elsewhere in the query: can't tell which is meant.
    if (byAlias.length > 0 && tokensDefineDerivedAlias(toks, qual)) continue;
    const ref = candidates[0];
    const cols = columnsOf(ref);
    if (!cols || cols.length === 0) continue;
    const col = unquote(c.text);
    if (!has(cols, col)) report(ref, col, `${unquote(q.text)}.${col}`);
  }

  // Unqualified: only a plain single-table SELECT.
  const plain =
    parsed.tables.length === 1 &&
    kw(0) === "select" &&
    !toks.some((t, i) => ["join", "union", "intersect", "except", "with"].includes(low(t)) || (t.text === "(" && low(toks[i + 1]) === "select"));
  if (plain) {
    const ref = parsed.tables[0];
    const cols = columnsOf(ref);
    if (cols && cols.length > 0) {
      for (let i = 1; i < toks.length; i++) {
        const t = toks[i];
        if (t.kind !== "ident" || tableTok.has(i)) continue;
        const name = norm(t.text);
        if (SQL_WORDS.has(name) || defined.has(name) || name === ref.table || name === ref.alias) continue;
        const prev = toks[i - 1];
        const next = toks[i + 1];
        if (prev.text === "." || next?.text === "." || next?.text === "(" || prev.text === "::" || prev.text === ":" || prev.text === "@") continue;
        if (!BEFORE_COLUMN.has(low(prev)) || !(next === undefined || AFTER_COLUMN.has(low(next)))) continue;
        const col = unquote(t.text);
        if (!has(cols, col)) report(ref, col, col);
      }
    }
  }
  return out;
}

/** Whether `alias` names a derived table or CTE: `) alias`, `) AS alias`, or `alias AS (`. */
function tokensDefineDerivedAlias(toks: Tok[], alias: string): boolean {
  for (let i = 0; i < toks.length; i++) {
    if (low(toks[i]) !== alias) continue;
    const p = toks[i - 1]?.text;
    const pp = toks[i - 2]?.text;
    if (p === ")" || (low(toks[i - 1]) === "as" && pp === ")")) return true;
    if (low(toks[i + 1]) === "as" && toks[i + 2]?.text === "(") return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// The message
// ---------------------------------------------------------------------------

/**
 * The note's last line. It used to add "there is no need to describe these tables again", which saved a schema call
 * but also skipped what sql_schema_tool adds (keys, nullability, and in the knowledge map the joins earlier queries
 * learned), so a small model joined on the wrong key.
 */
const CLOSING = "Use only these names. sql_schema_tool also shows a table's keys and the joins known for it.";

/** Room for the column lists of one note, shared between its tables. */
const COLUMN_LISTS_CHARS = 2_200;

/**
 * "name type, …" within `room` characters (and MAX_COLUMNS), saying how many were left out. A column declared NOT
 * NULL says so (a key doesn't need to), as the schema tool does: of two look-alike columns, the one that may be
 * empty is often the old one.
 */
function columnList(cols: KnownColumn[], room = COLUMN_LISTS_CHARS): string {
  const items = cols.map((c) => {
    const pk = /^(pk|pri)$/i.test(c.key ?? "");
    return `${c.name} ${c.type}${pk ? " PK" : c.nullable === false ? " NOT NULL" : ""}`.trim();
  });
  const shown: string[] = [];
  let used = 0;
  for (const item of items) {
    if (shown.length >= MAX_COLUMNS || (shown.length > 0 && used + item.length + 2 > room)) break;
    shown.push(item);
    used += item.length + 2;
  }
  return shown.join(", ") + (shown.length < cols.length ? `, … (${cols.length} in all; sql_schema_tool shows every one)` : "");
}

function columnLines(schemas: Map<string, KnownColumn[]>): string[] {
  const room = Math.floor(COLUMN_LISTS_CHARS / Math.max(1, schemas.size));
  return [...schemas].map(([table, cols]) => `Columns of ${table}: ${columnList(cols, room)}`);
}

const label = (ref: Pick<TableRef, "database" | "table">) => (ref.database ? `${ref.database}.${ref.table}` : ref.table);
const quoted = (names: string[]) => names.join(", ");

/** The tables a query reads, one entry per table (not per alias), at most MAX_TABLES. */
/** parseSql, also reading tables inside a parenthesised join (`FROM (orders o JOIN customers c ON …)`), which it skips. */
function parseJoins(sql: string) {
  return parseSql(sql.replace(/\b(from|join)\s*\(\s*(?!select\b|with\b|values\b)/gi, "$1 "));
}

/** Each table of the query (as `label` writes it) to the alias the query gave it. */
function aliasesOf(sql: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const t of parseJoins(sql).tables) if (t.alias && t.alias !== t.table && !out.has(label(t))) out.set(label(t), t.alias);
  return out;
}

function tablesOfQuery(sql: string): TableRef[] {
  const out: TableRef[] = [];
  for (const t of parseJoins(sql).tables) {
    if (!out.some((o) => o.table === t.table && o.database === t.database)) out.push(t);
  }
  return out.slice(0, MAX_TABLES);
}

function bounded(lines: string[]): string {
  let text = lines.join("\n");
  if (text.length > MAX_NOTE_CHARS) text = `${text.slice(0, MAX_NOTE_CHARS - 1).replace(/\n[^\n]*$/, "")}\n…`;
  return text;
}

/**
 * What follows "has no column "x"": one near spelling is offered as the likely name; several are listed without
 * ranking, since spelling can't tell which is meant: on the benchmark's shop, "did you mean prc, prc_usd, prc_v2?"
 * puts first `prc` (old prices, in cents) and "did you mean customer_id, cust_ref?" puts first `customer_id` (filled
 * only in January), the fixture's two traps, and the first version of this guard scored 5 of 10 in both its runs.
 */
export function nearPhrase(near: string[]): string {
  if (near.length === 0) return ".";
  if (near.length === 1) return `; did you mean ${near[0]}?`;
  return `. Columns with similar names: ${quoted(near)}. They may not hold the same thing: look at their values before choosing.`;
}

function unknownColumnLines(unknown: UnknownColumn[], schemas: Map<string, KnownColumn[]>, aliases: Map<string, string> = new Map()): string[] {
  const lines: string[] = [];
  for (const u of unknown.slice(0, 6)) {
    const cols = schemas.get(u.table) ?? [];
    // Another table of the query has it: that's what was meant, more likely than a near spelling.
    const owners = [...schemas.entries()].filter(([t, c]) => t !== u.table && c.some((k) => norm(k.name) === norm(u.column))).map(([t]) => (aliases.has(t) ? `${t} (write ${aliases.get(t)}.${u.column})` : t));
    if (owners.length > 0) {
      lines.push(`${u.table} has no column "${u.column}"; "${u.column}" is a column of ${owners.join(", ")}.`);
      continue;
    }
    const near = similarNames(u.column, cols.map((c) => c.name));
    lines.push(`${u.table} has no column "${u.column}"${nearPhrase(near)}`);
  }
  return lines;
}

/**
 * What to add to a database error that names an unknown column or table: the real columns of the query's tables,
 * near matches, and for a table, the closest tables. "" when the error is about something else or nothing useful
 * could be read. Never throws.
 */
export async function explainUnknownName(ctx: Ctx, message: string): Promise<string> {
  try {
    const unknown = unknownNameIn(message);
    if (!unknown) return "";
    const refs = tablesOfQuery(ctx.query);
    const schemas = new Map<string, KnownColumn[]>();
    const missing: TableRef[] = [];
    // The cache may be what misled: read every table of the query again.
    for (const ref of refs) {
      const cols = await describeFresh(ctx, ref);
      if (cols) schemas.set(label(ref), cols);
      else missing.push(ref);
    }
    const lines: string[] = [];

    if (unknown.kind === "table") {
      const database = ctx.conn.type === "mysql" ? (unknown.qualifier ?? ctx.database) : ctx.database;
      const schemaPrefix = ctx.conn.type === "mysql" ? null : unknown.qualifier;
      const all = (await tablesIn(ctx, database)) ?? [];
      // Postgres lists schema.table outside public; compare by the last part, and in the schema asked for when one was.
      let names = all.filter((t) => !schemaPrefix || t.toLowerCase().startsWith(`${schemaPrefix.toLowerCase()}.`) || (schemaPrefix.toLowerCase() === "public" && !t.includes(".")));
      // A qualifier that is no schema here may be another database on the server (attached, or a MySQL-like reading).
      if (names.length === 0 && schemaPrefix) names = ((await tablesIn(ctx, schemaPrefix)) ?? []).map((t) => `${schemaPrefix}.${t}`);
      const pool = names.length > 0 ? names : all;
      const near = similarNames(unknown.name, pool.map((t) => t.split(".").pop()!)).map((n) => pool.find((t) => t.split(".").pop() === n)!);
      const where = database ?? ctx.conn.database;
      // The table is there, only not under that qualifier (the current database named as a prefix, a wrong schema).
      const bare = unknown.qualifier ? all.find((t) => t.toLowerCase() === unknown.name.toLowerCase()) : undefined;
      if (bare) {
        lines.push(`"${unknown.qualifier}.${unknown.name}" can't be named that way on this connection, but ${bare} is in ${where ?? "the default database"}: write it as ${bare}, without "${unknown.qualifier}.".`);
        const cols = await describeFresh(ctx, { database: null, table: bare });
        if (cols && !schemas.has(bare)) lines.push(`Columns of ${bare}: ${columnList(cols, COLUMN_LISTS_CHARS / 2)}`);
        lines.push(...columnLines(schemas));
        return `\n\n${bounded(lines)}`;
      }
      lines.push(`There is no table named "${unknown.qualifier ? `${unknown.qualifier}.` : ""}${unknown.name}"${where ? ` in ${where}` : ""}.${near.length ? ` Closest: ${quoted(near)}.` : ""}`);
      if (pool.length > 0) {
        lines.push(`Tables${where ? ` in ${where}` : ""}: ${pool.slice(0, MAX_TABLE_NAMES).join(", ")}${pool.length > MAX_TABLE_NAMES ? `, … (${pool.length} in all; find_tables_tool or sql_schema_tool lists them)` : ""}`);
      }
      // The closest table's columns, so the next query can use it straight away.
      if (near[0] && !schemas.has(near[0])) {
        const parts = near[0].split(".");
        const ref = ctx.conn.type === "mysql" ? { database: database ?? null, table: parts.pop()! } : { database: parts.length > 1 ? parts[0] : null, table: parts.pop()! };
        const cols = await describeFresh(ctx, ref);
        if (cols) lines.push(`Columns of ${near[0]}: ${columnList(cols, COLUMN_LISTS_CHARS / 2)}`);
      }
    } else {
      // Nothing could be read: the database's own words are all there is.
      if (schemas.size === 0) return "";
      const certain = certainUnknownColumns(ctx.query, (ref) => schemas.get(label(ref)) ?? null);
      // The name the database reported, against the table its qualifier names (or every table of the query).
      if (!certain.some((u) => u.column.toLowerCase() === unknown.name.toLowerCase())) {
        const parsed = parseJoins(ctx.query);
        const q = unknown.qualifier?.toLowerCase() ?? null;
        const owner = q ? (parsed.tables.find((t) => t.alias === q) ?? parsed.tables.find((t) => t.table === q)) : refs.length === 1 ? refs[0] : undefined;
        const has = (table: string) => (schemas.get(table) ?? []).some((c) => norm(c.name) === norm(unknown.name));
        const holders = [...schemas.keys()].filter(has);
        const ownerKnown = !!owner && schemas.has(label(owner));
        // Written as another table's column: say whose it is (with the alias the query gave that table).
        const elsewhere = holders.filter((t) => !owner || t !== label(owner));
        const named = (t: string) => {
          const alias = parsed.tables.find((p) => label(p) === t)?.alias;
          return alias ? `${t} (write ${alias}.${unknown.name})` : t;
        };
        if (unknown.qualifier && (!ownerKnown || !has(label(owner!))) && elsewhere.length > 0) {
          lines.push(`${unknown.qualifier} has no column "${unknown.name}"; "${unknown.name}" is a column of ${elsewhere.map(named).join(", ")}.`);
        } else if (ownerKnown ? has(label(owner!)) : holders.length > 0) {
          // The column exists, only not where it is used (an outer query reading a subquery that didn't select it, an alias out of scope).
          const where = ownerKnown ? label(owner!) : holders.join(", ");
          lines.push(`"${unknown.name}" is a column of ${where}, but it isn't visible where the query uses it: a subquery or derived table must select it before an outer query can use it, and an alias only works inside its own query.`);
        } else if (ownerKnown) certain.unshift({ table: label(owner!), column: unknown.name, written: unknown.qualifier ? `${unknown.qualifier}.${unknown.name}` : unknown.name });
        else {
          const everywhere = [...schemas.values()].flat().map((c) => c.name);
          const near = similarNames(unknown.name, everywhere);
          const subject = unknown.qualifier && !owner ? `${unknown.qualifier} has no column "${unknown.name}"` : `No table in this query has a column "${unknown.name}"`;
          lines.push(`${subject}${nearPhrase(near)}`);
        }
      }
      lines.push(...unknownColumnLines(certain, schemas, aliasesOf(ctx.query)));
    }
    lines.push(...columnLines(schemas));
    for (const ref of missing) if (unknown.kind === "column" || norm(ref.table) !== norm(unknown.name)) lines.push(`(${label(ref)}: not found or not readable)`);
    if (schemas.size > 0 || unknown.kind === "table") lines.push(CLOSING);
    return lines.length > 0 ? `\n\n${bounded(lines)}` : "";
  } catch (err) {
    console.warn(`[sql guard] ${err instanceof Error ? err.message : String(err)}`);
    return "";
  }
}

/**
 * Before running (mode "check"): a refusal naming the columns that certainly aren't there, or null to run the query.
 * Judged first against columns already known, then confirmed against the database before refusing; anything
 * uncertain (a table not described yet, a describe that fails) runs. Never throws.
 */
export async function precheckColumns(ctx: Ctx): Promise<string | null> {
  try {
    if (!/^\s*(?:\(\s*)*(select|with)\b/i.test(ctx.query)) return null;
    const suspects = certainUnknownColumns(ctx.query, (ref) => cachedColumns(ctx, ref));
    if (suspects.length === 0) return null;
    // Confirm with the database: the cache may be older than a migration.
    const schemas = new Map<string, KnownColumn[]>();
    for (const ref of tablesOfQuery(ctx.query)) {
      const cols = await describeFresh(ctx, ref);
      if (cols) schemas.set(label(ref), cols);
    }
    const unknown = certainUnknownColumns(ctx.query, (ref) => schemas.get(label(ref)) ?? null);
    if (unknown.length === 0) return null;
    const lines = [
      `Error: not run. ${unknownColumnLines(unknown, schemas, aliasesOf(ctx.query)).join(" ")}`,
      ...columnLines(schemas),
      CLOSING,
    ];
    return bounded(lines);
  } catch (err) {
    console.warn(`[sql guard] ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
