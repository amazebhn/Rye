/**
 * `bites.db` (docs/design/bites.md §7.1): the bites the user defined, in Settings → Bites or by asking the agent
 * (save_bite_tool: `source` "agent", `source_ref` "session:<the chat's session>").
 *
 * - **The schema is additive and versioned**, like `code.db` and `tasks.db` (`meta.schema_version`,
 *   `SCHEMA_VERSION`): a new column goes in its `…_COLUMNS` list and is added with `ALTER TABLE … ADD COLUMN` behind
 *   a `PRAGMA table_info` check; nothing is ever dropped or rewritten.
 * - **`meta.definitions_version`** goes up on every change, so the web app recompiles its recognizers only then, and
 *   the lookup cache never answers for an older definition.
 * - A bite's columns and lookups are replaced together with the bite, in one transaction.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { biteSlug, type Bite, type BiteColumn, type BiteDraft, type BiteLookup, type BiteRecognizer, type BiteSource, type BiteSurface } from "@rye/shared";

export const SCHEMA_VERSION = 1;

const BITE_COLUMNS: Array<[name: string, decl: string]> = [
  ["slug", "TEXT NOT NULL DEFAULT ''"],
  ["name", "TEXT NOT NULL DEFAULT ''"],
  ["description", "TEXT NOT NULL DEFAULT ''"],
  ["recognizer", "TEXT NOT NULL DEFAULT '{}'"],
  ["enabled", "INTEGER NOT NULL DEFAULT 1"],
  ["surfaces", `TEXT NOT NULL DEFAULT '["replies","messages","tables"]'`],
  ["source", "TEXT NOT NULL DEFAULT 'user'"],
  ["source_ref", "TEXT"],
  ["created_at", "INTEGER NOT NULL DEFAULT 0"],
  ["updated_at", "INTEGER NOT NULL DEFAULT 0"],
];

const COLUMN_COLUMNS: Array<[name: string, decl: string]> = [
  ["bite_id", "INTEGER NOT NULL DEFAULT 0"],
  ["position", "INTEGER NOT NULL DEFAULT 0"],
  ["connection", "TEXT NOT NULL DEFAULT ''"],
  ["database_name", "TEXT NOT NULL DEFAULT ''"],
  ["table_name", "TEXT NOT NULL DEFAULT ''"],
  ["column_name", "TEXT NOT NULL DEFAULT ''"],
];

const LOOKUP_COLUMNS: Array<[name: string, decl: string]> = [
  ["bite_id", "INTEGER NOT NULL DEFAULT 0"],
  ["position", "INTEGER NOT NULL DEFAULT 0"],
  ["connection", "TEXT NOT NULL DEFAULT ''"],
  ["database_name", "TEXT NOT NULL DEFAULT ''"],
  ["sql", "TEXT NOT NULL DEFAULT ''"],
  ["fields", "TEXT NOT NULL DEFAULT '[]'"],
  ["timeout_ms", "INTEGER NOT NULL DEFAULT 5000"],
];

interface BiteRow {
  id: number;
  slug: string;
  name: string;
  description: string;
  recognizer: string;
  enabled: number;
  surfaces: string;
  source: string;
  source_ref: string | null;
  created_at: number;
  updated_at: number;
}

const parse = <T>(text: string, fallback: T): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export class BiteStore {
  private readonly db: Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  /** Create what is missing; only ever adds tables and columns. */
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bites (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS bite_columns (id INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE TABLE IF NOT EXISTS bite_lookups (id INTEGER PRIMARY KEY AUTOINCREMENT);
    `);
    this.addColumns("bites", BITE_COLUMNS);
    this.addColumns("bite_columns", COLUMN_COLUMNS);
    this.addColumns("bite_lookups", LOOKUP_COLUMNS);
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_bite_columns_bite ON bite_columns(bite_id, position);
      CREATE INDEX IF NOT EXISTS idx_bite_lookups_bite ON bite_lookups(bite_id, position);
    `);
    const current = Number(this.meta("schema_version") ?? 0);
    if (current < SCHEMA_VERSION) this.setMeta("schema_version", String(SCHEMA_VERSION));
  }

  private addColumns(table: string, columns: Array<[string, string]>): void {
    const have = new Set((this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const [name, decl] of columns) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
    }
  }

  private meta(key: string): string | null {
    return (this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  schemaVersion(): number {
    return Number(this.meta("schema_version") ?? 0);
  }

  /** Column names of a table, for tests that check the schema. */
  columns(table: "bites" | "bite_columns" | "bite_lookups"): string[] {
    return (this.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  }

  definitionsVersion(): number {
    return Number(this.meta("definitions_version") ?? 0);
  }

  private bump(): void {
    this.setMeta("definitions_version", String(this.definitionsVersion() + 1));
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  private hydrate(row: BiteRow): Bite {
    const columns = (this.db.query("SELECT connection, database_name, table_name, column_name FROM bite_columns WHERE bite_id = ? ORDER BY position, id").all(row.id) as Array<{
      connection: string;
      database_name: string;
      table_name: string;
      column_name: string;
    }>).map((c): BiteColumn => ({ connection: c.connection, database: c.database_name, table: c.table_name, column: c.column_name }));
    const lookups = (this.db.query("SELECT connection, database_name, sql, fields, timeout_ms FROM bite_lookups WHERE bite_id = ? ORDER BY position, id").all(row.id) as Array<{
      connection: string;
      database_name: string;
      sql: string;
      fields: string;
      timeout_ms: number;
    }>).map((l): BiteLookup => ({ connection: l.connection, database: l.database_name, sql: l.sql, fields: parse(l.fields, []), timeoutMs: l.timeout_ms }));
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      recognizer: parse<BiteRecognizer>(row.recognizer, { kind: "regex", pattern: "" }),
      enabled: row.enabled === 1,
      surfaces: parse<BiteSurface[]>(row.surfaces, ["replies", "messages", "tables"]),
      columns,
      lookups,
      source: (row.source as BiteSource) || "user",
      sourceRef: row.source_ref,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Every bite, oldest first (the order overlaps are settled in). */
  list(): Bite[] {
    return (this.db.query("SELECT * FROM bites ORDER BY id").all() as BiteRow[]).map((r) => this.hydrate(r));
  }

  get(id: number): Bite | null {
    const row = this.db.query("SELECT * FROM bites WHERE id = ?").get(id) as BiteRow | null;
    return row ? this.hydrate(row) : null;
  }

  bySlug(slug: string): Bite | null {
    const row = this.db.query("SELECT * FROM bites WHERE slug = ?").get(slug) as BiteRow | null;
    return row ? this.hydrate(row) : null;
  }

  // ── Writing ───────────────────────────────────────────────────────────────

  /** A slug no other bite has: "order-number", else "order-number-2"… */
  private freeSlug(name: string, except?: number): string {
    const base = biteSlug(name);
    for (let n = 1; ; n++) {
      const slug = n === 1 ? base : `${base}-${n}`;
      const row = this.db.query("SELECT id FROM bites WHERE slug = ?").get(slug) as { id: number } | null;
      if (!row || row.id === except) return slug;
    }
  }

  private writeParts(id: number, draft: BiteDraft): void {
    this.db.query("DELETE FROM bite_columns WHERE bite_id = ?").run(id);
    this.db.query("DELETE FROM bite_lookups WHERE bite_id = ?").run(id);
    const col = this.db.query("INSERT INTO bite_columns (bite_id, position, connection, database_name, table_name, column_name) VALUES (?, ?, ?, ?, ?, ?)");
    draft.columns.forEach((c, i) => col.run(id, i, c.connection, c.database, c.table, c.column));
    const look = this.db.query("INSERT INTO bite_lookups (bite_id, position, connection, database_name, sql, fields, timeout_ms) VALUES (?, ?, ?, ?, ?, ?, ?)");
    draft.lookups.forEach((l, i) => look.run(id, i, l.connection, l.database, l.sql, JSON.stringify(l.fields), l.timeoutMs));
  }

  create(draft: BiteDraft, now: number, source: BiteSource = "user", sourceRef: string | null = null): Bite {
    const id = this.db.transaction(() => {
      const slug = this.freeSlug(draft.name);
      const res = this.db
        .query("INSERT INTO bites (slug, name, description, recognizer, enabled, surfaces, source, source_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(slug, draft.name, draft.description, JSON.stringify(draft.recognizer), draft.enabled ? 1 : 0, JSON.stringify(draft.surfaces), source, sourceRef, now, now);
      const newId = Number(res.lastInsertRowid);
      this.writeParts(newId, draft);
      this.bump();
      return newId;
    }).immediate();
    return this.get(id)!;
  }

  update(id: number, draft: BiteDraft, now: number): Bite | null {
    const done = this.db.transaction(() => {
      const existing = this.get(id);
      if (!existing) return false;
      const slug = existing.name === draft.name ? existing.slug : this.freeSlug(draft.name, id);
      this.db
        .query("UPDATE bites SET slug = ?, name = ?, description = ?, recognizer = ?, enabled = ?, surfaces = ?, updated_at = ? WHERE id = ?")
        .run(slug, draft.name, draft.description, JSON.stringify(draft.recognizer), draft.enabled ? 1 : 0, JSON.stringify(draft.surfaces), now, id);
      this.writeParts(id, draft);
      this.bump();
      return true;
    }).immediate();
    return done ? this.get(id) : null;
  }

  remove(id: number): boolean {
    return this.db.transaction(() => {
      const res = this.db.query("DELETE FROM bites WHERE id = ?").run(id);
      if (res.changes === 0) return false;
      this.db.query("DELETE FROM bite_columns WHERE bite_id = ?").run(id);
      this.db.query("DELETE FROM bite_lookups WHERE bite_id = ?").run(id);
      this.bump();
      return true;
    }).immediate();
  }
}
