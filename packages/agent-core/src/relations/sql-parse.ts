/**
 * What a SQL query touches: its tables (with their aliases resolved) and the column equalities between two of
 * them (`o.item_id = i.id`), which is how joins are written whether in ON or WHERE. A small reader, not a
 * parser: it sees through comments, string literals, aliases, `schema.table` names and CTE names, which is
 * enough for the queries an agent writes; anything it can't read it simply doesn't report.
 */

export interface TableRef {
  /** The database or schema written before the table (`shop_v2.items_g2`), else null. */
  database: string | null;
  table: string;
  alias: string | null;
}

export interface ColumnRef {
  database: string | null;
  table: string;
  column: string;
}

export interface Equality {
  a: ColumnRef;
  b: ColumnRef;
}

export interface ParsedSql {
  tables: TableRef[];
  /** Column = column between two different tables, as written. */
  joins: Equality[];
}

const IDENT = String.raw`(?:"[^"]+"|\`[^\`]+\`|\[[^\]]+\]|[A-Za-z_][\w$]*)`;
const NAME = String.raw`(${IDENT}(?:\s*\.\s*${IDENT}){0,2})`;
const NOT_ALIAS = new Set([
  "on", "using", "where", "join", "left", "right", "inner", "outer", "full", "cross", "natural", "group", "order", "limit",
  "having", "union", "intersect", "except", "window", "lateral", "as", "set", "values", "and", "or", "when", "then", "offset", "fetch", "for",
]);
const CLAUSE_END = /\b(where|join|left|right|inner|full|cross|natural|group|order|limit|having|union|intersect|except|window|on|using)\b|\)|$/i;

const unquote = (s: string) => s.trim().replace(/^["`[]|["`\]]$/g, "");
const lower = (s: string) => unquote(s).toLowerCase();

/** Comments removed and string literals emptied, so neither is mistaken for SQL. */
export function scrub(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:[^']|'')*'/g, "''");
}

function splitName(name: string): { database: string | null; table: string } {
  const parts = name.split(/\s*\.\s*/).map(lower);
  // db.schema.table keeps the last two; schema.table or db.table keeps both.
  return parts.length === 1 ? { database: null, table: parts[0] } : { database: parts[parts.length - 2], table: parts[parts.length - 1] };
}

export function parseSql(sql: string): ParsedSql {
  const text = scrub(sql);
  const ctes = new Set<string>();
  for (const m of text.matchAll(new RegExp(String.raw`(?:\bwith\s+(?:recursive\s+)?|,\s*)(${IDENT})\s*(?:\([^)]*\)\s*)?as\s*\(`, "gi"))) ctes.add(lower(m[1]));

  const tables: TableRef[] = [];
  const add = (name: string, alias: string | undefined) => {
    const { database, table } = splitName(name);
    if (ctes.has(table) && database === null) return;
    const a = alias && !NOT_ALIAS.has(alias.toLowerCase()) ? lower(alias) : null;
    if (!tables.some((t) => t.table === table && t.database === database && t.alias === a)) tables.push({ database, table, alias: a });
  };
  // An alias is never a keyword: "FROM m JOIN x" must leave JOIN for the next match.
  const notKeyword = String.raw`(?!(?:${[...NOT_ALIAS].join("|")})\b)`;
  const ref = String.raw`${NAME}(?:\s+(?:as\s+)?${notKeyword}(${IDENT}))?`;
  for (const m of text.matchAll(new RegExp(String.raw`\b(from|join)\s+${ref}`, "gi"))) {
    add(m[2], m[3]);
    // A FROM list: "FROM a x, b y" (not inside a select list: only up to where the clause ends).
    if (m[1].toLowerCase() === "from") {
      const rest = text.slice((m.index ?? 0) + m[0].length);
      const end = rest.search(CLAUSE_END);
      const clause = end >= 0 ? rest.slice(0, end) : rest;
      for (const c of clause.matchAll(new RegExp(String.raw`,\s*${ref}`, "gi"))) add(c[1], c[2]);
    }
  }

  // Which table a qualifier means: an alias first, else a table's own name.
  const resolve = (qualifier: string): TableRef | null => {
    const q = lower(qualifier);
    return tables.find((t) => t.alias === q) ?? tables.find((t) => t.table === q && (t.alias === null || !tables.some((u) => u.alias === q))) ?? null;
  };
  const joins: Equality[] = [];
  const col = String.raw`(${IDENT})\s*\.\s*(${IDENT})`;
  for (const m of text.matchAll(new RegExp(String.raw`${col}\s*=\s*${col}`, "g"))) {
    const left = resolve(m[1]);
    const right = resolve(m[3]);
    if (!left || !right || (left.table === right.table && left.database === right.database)) continue;
    const a = { database: left.database, table: left.table, column: lower(m[2]) };
    const b = { database: right.database, table: right.table, column: lower(m[4]) };
    if (!joins.some((j) => sameEquality(j, { a, b }))) joins.push({ a, b });
  }
  return { tables, joins };
}

const sameCol = (x: ColumnRef, y: ColumnRef) => x.table === y.table && x.column === y.column && x.database === y.database;
export const sameEquality = (x: Equality, y: Equality) => (sameCol(x.a, y.a) && sameCol(x.b, y.b)) || (sameCol(x.a, y.b) && sameCol(x.b, y.a));
