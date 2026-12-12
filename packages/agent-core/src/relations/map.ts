/**
 * The knowledge map's SQL half (docs/design/investigations.md, phase 1): tables, their columns, and the joins
 * between them, learned from what the agent does rather than written by anyone.
 *
 * - **Declared keys:** every table the schema tool describes is recorded with its columns and foreign keys.
 * - **The query log:** every query that ran is recorded against the tables it read, with the user's question
 *   that turn; every column = column between two tables in a query that returned rows becomes a join with a
 *   use count. This is how a join nobody declared (`orders_v2.cust_ref = customers.ext_ref`) gets known.
 * - **A catalog** of every table on a connection, filled lazily for `find_tables_tool`.
 *
 * Each recorded join keeps a reference to the call it came from (session and tool-call id, the same pair the
 * investigation log is keyed by), so its evidence can be read. Everything shown to the agent is written to
 * `exposures`, so whether the map was used is a query, not a guess.
 *
 * Structure only: names, keys, joins, counts and the user's own questions. Nothing read from query output
 * (row values) is stored here.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ColumnInfo, TableKeys } from "../db/drivers.js";

const SCHEMA_VERSION = 1;
/** Questions remembered per table, newest first: they are what find_tables searches besides names. */
const ASKED_PER_TABLE = 6;

export interface JoinEnd {
  scope: string;
  table: string;
  column: string;
}

export interface KnownJoin {
  id: string;
  a: JoinEnd;
  b: JoinEnd;
  /** fk: declared by the database; query_log: seen in queries that returned rows. */
  source: "fk" | "query_log";
  /** Queries using it that returned rows. */
  uses: number;
  /** Queries using it that returned nothing. */
  empties: number;
  sourceRef: string | null;
}

export interface TableHit {
  scope: string;
  table: string;
  columns: Array<{ name: string; type: string; key: string }>;
  queries: number;
  asked: string[];
}

const now = () => new Date().toISOString();
const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
const norm = (s: string) => s.trim().toLowerCase();

/** `connection/database`, the scope a table lives in. */
export const scopeOf = (connection: string, database: string | null | undefined) => `${norm(connection)}/${norm(database ?? "")}`;
const tableKey = (scope: string, table: string) => `${scope}/${norm(table)}`;
const endKey = (e: JoinEnd) => `${tableKey(e.scope, e.table)}.${norm(e.column)}`;

/** A join's two ends in a fixed order, so the same join seen either way round is one row. */
export function canonicalJoin(x: JoinEnd, y: JoinEnd): { a: JoinEnd; b: JoinEnd; ident: string } {
  const [a, b] = endKey(x) <= endKey(y) ? [x, y] : [y, x];
  return { a, b, ident: `${endKey(a)}=${endKey(b)}` };
}

export class KnowledgeMap {
  private db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA busy_timeout = 3000");
    this.db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.db.run(`CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, scope TEXT,
      props TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (kind, key))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS relations (
      id TEXT PRIMARY KEY, src TEXT NOT NULL REFERENCES entities(id), type TEXT NOT NULL, dst TEXT NOT NULL REFERENCES entities(id),
      ident TEXT NOT NULL, props TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL, source_ref TEXT,
      status TEXT NOT NULL DEFAULT 'active', uses INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_used_at TEXT,
      UNIQUE (src, type, dst, source, ident))`);
    // Queries using a join that returned no rows: a join that keeps coming back empty is probably wrong.
    if (!(this.db.query("SELECT name FROM pragma_table_info('relations')").all() as Array<{ name: string }>).some((c) => c.name === "empties")) {
      this.db.run("ALTER TABLE relations ADD COLUMN empties INTEGER NOT NULL DEFAULT 0");
    }
    this.db.run("CREATE INDEX IF NOT EXISTS relations_src ON relations(src, type)");
    this.db.run("CREATE INDEX IF NOT EXISTS relations_dst ON relations(dst, type)");
    this.db.run(`CREATE TABLE IF NOT EXISTS exposures (
      id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, at TEXT NOT NULL, point TEXT NOT NULL,
      relation_id TEXT, entity_id TEXT, detail TEXT)`);
    this.db.run("CREATE INDEX IF NOT EXISTS exposures_session ON exposures(session_id)");
    this.db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS catalog_fts USING fts5(
      entity_id UNINDEXED, name, columns, asked, scope, tokenize = 'porter unicode61')`);
    this.db.query("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(SCHEMA_VERSION));
  }

  close(): void {
    this.db.close();
  }

  // ── Entities ───────────────────────────────────────────────────────────────

  private table(scope: string, table: string, source: string): { id: string; props: Record<string, unknown> } {
    const key = tableKey(scope, table);
    const row = this.db.query("SELECT id, props FROM entities WHERE kind = 'table' AND key = ?").get(key) as { id: string; props: string } | null;
    if (row) return { id: row.id, props: JSON.parse(row.props) as Record<string, unknown> };
    const newId = id("ent");
    const t = now();
    this.db.query("INSERT INTO entities (id, kind, key, name, scope, props, source, created_at, updated_at) VALUES (?, 'table', ?, ?, ?, '{}', ?, ?, ?)").run(newId, key, norm(table), scope, source, t, t);
    return { id: newId, props: {} };
  }

  private saveTable(entityId: string, scope: string, name: string, props: Record<string, unknown>): void {
    this.db.query("UPDATE entities SET props = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(props), now(), entityId);
    const columns = (props.columns as Array<{ name: string }> | undefined)?.map((c) => c.name).join(" ") ?? "";
    const asked = ((props.asked as string[] | undefined) ?? []).join(" \n ");
    this.db.query("DELETE FROM catalog_fts WHERE entity_id = ?").run(entityId);
    this.db.query("INSERT INTO catalog_fts (entity_id, name, columns, asked, scope) VALUES (?, ?, ?, ?, ?)").run(entityId, name.replace(/_/g, " ") + " " + name, columns.replace(/_/g, " ") + " " + columns, asked, scope);
  }

  /** A table and its columns, as the schema tool or the catalog saw them. */
  recordTable(scope: string, table: string, columns: ColumnInfo[], source: "schema" | "catalog" = "schema"): string {
    const t = this.table(scope, table, source);
    const props = { ...t.props, columns: columns.map((c) => ({ name: c.name, type: c.type, key: c.key })), described_at: now() };
    this.saveTable(t.id, scope, norm(table), props);
    return t.id;
  }

  /** A table's declared foreign keys (both directions), as joins with source `fk`. */
  recordForeignKeys(scope: string, table: string, keys: TableKeys, ref: string | null): void {
    const split = (name: string) => {
      const parts = name.split(".");
      return parts.length > 1 ? { scope: `${scope.split("/")[0]}/${norm(parts[parts.length - 2])}`, table: parts[parts.length - 1] } : { scope, table: name };
    };
    for (const fk of keys.foreignKeys) {
      const other = split(fk.table);
      fk.columns.forEach((c, i) => this.recordJoin({ scope, table, column: c }, { ...other, column: fk.otherColumns[i] ?? "" }, "fk", ref));
    }
    for (const fk of keys.referencedBy) {
      const other = split(fk.table);
      fk.columns.forEach((c, i) => this.recordJoin({ ...other, column: c }, { scope, table, column: fk.otherColumns[i] ?? "" }, "fk", ref));
    }
  }

  /** A query read these tables (and, when it returned rows, joined them this way) for this question. */
  recordQuery(tables: Array<{ scope: string; table: string }>, joins: Array<{ a: JoinEnd; b: JoinEnd }>, opts: { rows: number; asked?: string; ref: string | null }): void {
    const tx = this.db.transaction(() => {
      for (const { scope, table } of tables) {
        const t = this.table(scope, table, "query_log");
        const asked = (t.props.asked as string[] | undefined) ?? [];
        const q = opts.asked?.replace(/\s+/g, " ").trim().slice(0, 240);
        const nextAsked = q && !asked.includes(q) ? [q, ...asked].slice(0, ASKED_PER_TABLE) : asked;
        this.saveTable(t.id, scope, norm(table), { ...t.props, queries: Number(t.props.queries ?? 0) + 1, asked: nextAsked });
      }
      // A join counts as used when its query returned something; an empty result is counted apart, since a
      // join that keeps coming back empty is likely the wrong one.
      for (const j of joins) this.recordJoin(j.a, j.b, "query_log", opts.ref, opts.rows > 0 ? "hit" : "empty");
    });
    tx();
  }

  private recordJoin(x: JoinEnd, y: JoinEnd, source: "fk" | "query_log", ref: string | null, outcome: "hit" | "empty" | "declared" = "declared"): void {
    if (!x.column || !y.column) return;
    const { a, b, ident } = canonicalJoin(x, y);
    const src = this.table(a.scope, a.table, source).id;
    const dst = this.table(b.scope, b.table, source).id;
    const t = now();
    const props = JSON.stringify({ a: { ...a, table: norm(a.table), column: norm(a.column) }, b: { ...b, table: norm(b.table), column: norm(b.column) } });
    this.db
      .query(
        `INSERT INTO relations (id, src, type, dst, ident, props, source, source_ref, uses, empties, created_at, updated_at, last_used_at)
         VALUES (?, ?, 'joins', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(src, type, dst, source, ident) DO UPDATE SET
           uses = relations.uses + excluded.uses, empties = relations.empties + excluded.empties,
           source_ref = CASE WHEN excluded.uses > 0 THEN COALESCE(excluded.source_ref, relations.source_ref) ELSE relations.source_ref END,
           updated_at = excluded.updated_at, last_used_at = COALESCE(excluded.last_used_at, relations.last_used_at)`,
      )
      .run(id("rel"), src, dst, ident, props, source, ref, outcome === "hit" ? 1 : 0, outcome === "empty" ? 1 : 0, t, t, outcome === "hit" ? t : null);
  }

  // ── Reading ────────────────────────────────────────────────────────────────

  /** Every known join touching any of these tables, declared ones first, then the most used. */
  joinsOf(tables: Array<{ scope: string; table: string }>): KnownJoin[] {
    if (tables.length === 0) return [];
    const keys = tables.map((t) => tableKey(t.scope, t.table));
    const marks = keys.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT r.id, r.props, r.source, r.uses, r.empties, r.source_ref FROM relations r
         JOIN entities s ON s.id = r.src JOIN entities d ON d.id = r.dst
         WHERE r.type = 'joins' AND r.status = 'active' AND (s.key IN (${marks}) OR d.key IN (${marks}))
         ORDER BY CASE r.source WHEN 'fk' THEN 0 ELSE 1 END, r.uses - r.empties DESC, r.uses DESC, r.updated_at DESC`,
      )
      .all(...keys, ...keys) as Array<{ id: string; props: string; source: "fk" | "query_log"; uses: number; empties: number; source_ref: string | null }>;
    return rows.map((r) => {
      const p = JSON.parse(r.props) as { a: JoinEnd; b: JoinEnd };
      return { id: r.id, a: p.a, b: p.b, source: r.source, uses: r.uses, empties: r.empties, sourceRef: r.source_ref };
    });
  }

  /** What is known about one table: its query count and the questions it answered. */
  tableInfo(scope: string, table: string): { queries: number; asked: string[] } | null {
    const row = this.db.query("SELECT props FROM entities WHERE kind = 'table' AND key = ?").get(tableKey(scope, table)) as { props: string } | null;
    if (!row) return null;
    const p = JSON.parse(row.props) as { queries?: number; asked?: string[] };
    return { queries: p.queries ?? 0, asked: p.asked ?? [] };
  }

  /** A table's columns as last described (schema tool or catalog) and when, or null if they were never recorded. */
  tableColumns(scope: string, table: string): { columns: Array<{ name: string; type: string; key: string }>; describedAt: number } | null {
    const row = this.db.query("SELECT props FROM entities WHERE kind = 'table' AND key = ?").get(tableKey(scope, table)) as { props: string } | null;
    if (!row) return null;
    const p = JSON.parse(row.props) as { columns?: Array<{ name: string; type: string; key: string }>; described_at?: string };
    if (!p.columns?.length || !p.described_at) return null;
    return { columns: p.columns, describedAt: Date.parse(p.described_at) };
  }

  /** Tables whose name, columns or earlier questions match, best first. `scopePrefix` narrows to a connection. */
  searchTables(query: string, opts: { scopePrefix?: string; limit?: number } = {}): TableHit[] {
    const words = query.match(/[\p{L}\p{N}_]+/gu)?.flatMap((w) => [w, ...w.split("_")]).filter((w) => w.length > 1) ?? [];
    if (words.length === 0) return [];
    const match = [...new Set(words.map((w) => w.toLowerCase()))].slice(0, 16).map((w) => `"${w}"*`).join(" OR ");
    const rows = this.db
      .query(
        `SELECT e.scope, e.name, e.props FROM catalog_fts f JOIN entities e ON e.id = f.entity_id
         WHERE catalog_fts MATCH ? ${opts.scopePrefix ? "AND e.scope LIKE ?" : ""}
         ORDER BY bm25(catalog_fts, 0, 3.0, 2.0, 1.5, 0.2) LIMIT ?`,
      )
      .all(...([match, ...(opts.scopePrefix ? [`${norm(opts.scopePrefix)}/%`] : []), Math.min(Math.max(opts.limit ?? 8, 1), 20)] as Array<string | number>)) as Array<{ scope: string; name: string; props: string }>;
    return rows.map((r) => {
      const p = JSON.parse(r.props) as { columns?: TableHit["columns"]; queries?: number; asked?: string[] };
      return { scope: r.scope, table: r.name, columns: p.columns ?? [], queries: p.queries ?? 0, asked: p.asked ?? [] };
    });
  }

  // ── The catalog's freshness ────────────────────────────────────────────────

  catalogBuiltAt(connection: string): number | null {
    const row = this.db.query("SELECT value FROM meta WHERE key = ?").get(`catalog:${norm(connection)}`) as { value: string } | null;
    return row ? Number(row.value) : null;
  }

  markCatalogBuilt(connection: string, at = Date.now()): void {
    this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(`catalog:${norm(connection)}`, String(at));
  }

  // ── What was shown ─────────────────────────────────────────────────────────

  recordExposure(sessionId: string, point: string, item: { relationId?: string; entityKey?: string; detail?: string }): void {
    this.db.query("INSERT INTO exposures (session_id, at, point, relation_id, entity_id, detail) VALUES (?, ?, ?, ?, ?, ?)").run(sessionId, now(), point, item.relationId ?? null, item.entityKey ?? null, item.detail ?? null);
  }

  /** Joins already shown in this chat, so each is said once. */
  shownJoins(sessionId: string): Set<string> {
    return new Set((this.db.query("SELECT DISTINCT relation_id FROM exposures WHERE session_id = ? AND relation_id IS NOT NULL").all(sessionId) as Array<{ relation_id: string }>).map((r) => r.relation_id));
  }

  stats(): { tables: number; joins: number; exposures: number } {
    const one = (sql: string) => (this.db.query(sql).get() as { n: number }).n;
    return {
      tables: one("SELECT count(*) AS n FROM entities WHERE kind = 'table'"),
      joins: one("SELECT count(*) AS n FROM relations WHERE type = 'joins'"),
      exposures: one("SELECT count(*) AS n FROM exposures"),
    };
  }
}
