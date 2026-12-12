/**
 * A SQL driver over local SQLite files, for the investigation benchmark (bench/investigation). Each
 * `<name>.sqlite` in the fixture directory is one database; the selected one is the connection's main
 * schema, the others are attached under their names, so `shop_legacy.items` works from `shop_v2`.
 *
 * Used only when RYE_BENCH_SQL_FIXTURE names a directory AND RYE_DATA_DIR is set (a throwaway data
 * directory): then every configured connection is served from the fixture, and nothing reaches a real
 * database. Like RYE_CODE_FAKE_ENGINE, it is for benchmarks and tests only.
 */

import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { DbConnection } from "./connections.js";
import type { ColumnInfo, Row, SqlDriver, TableKeys } from "./drivers.js";

const DB_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function fixtureDriver(dir: string): SqlDriver {
  const names = () =>
    readdirSync(dir)
      .filter((f) => f.endsWith(".sqlite"))
      .map((f) => basename(f, ".sqlite"))
      .filter((n) => DB_NAME.test(n))
      .sort();
  const open = new Map<string, Database>();

  /** A read-only connection whose main schema is `database`, with the other fixture databases attached. */
  const db = (conn: DbConnection, database?: string): Database => {
    const all = names();
    const name = database ?? conn.database ?? all[0];
    if (!name || !all.includes(name)) throw new Error(`database "${name}" does not exist (databases: ${all.join(", ")})`);
    let handle = open.get(name);
    if (!handle) {
      handle = new Database(join(dir, `${name}.sqlite`), { readonly: true });
      for (const other of all) if (other !== name) handle.run(`ATTACH DATABASE '${join(dir, `${other}.sqlite`).replace(/'/g, "''")}' AS ${other}`);
      handle.run("PRAGMA query_only = 1");
      open.set(name, handle);
    }
    return handle;
  };

  const split = (table: string): { schema: string; name: string } => {
    const [a, b] = table.replace(/["`]/g, "").split(".");
    return b ? { schema: a, name: b } : { schema: "main", name: a };
  };
  const safe = (s: string) => {
    if (!DB_NAME.test(s)) throw new Error(`invalid name: ${s}`);
    return s;
  };

  return {
    async query(conn, sql, database, options) {
      // Bound values go to the statement's `?` / `$1` placeholders (bun:sqlite binds both by position).
      const statement = db(conn, database).query(sql);
      return (options?.params ? statement.all(...(options.params as Array<string | number | bigint | boolean | null>)) : statement.all()) as Row[];
    },
    async tables(conn, database) {
      return (db(conn, database).query("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    },
    async describe(conn, table, database): Promise<ColumnInfo[] | null> {
      const { schema, name } = split(table);
      const rows = db(conn, database).query(`PRAGMA ${safe(schema)}.table_info(${safe(name)})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>;
      if (rows.length === 0) return null;
      return rows.map((r) => ({ name: r.name, type: r.type.toLowerCase() || "any", nullable: r.notnull === 0 && r.pk === 0, key: r.pk > 0 ? "PK" : "", default: r.dflt_value }));
    },
    async keys(conn, table, database): Promise<TableKeys> {
      const { schema, name } = split(table);
      const handle = db(conn, database);
      const fks = handle.query(`PRAGMA ${safe(schema)}.foreign_key_list(${safe(name)})`).all() as Array<{ id: number; table: string; from: string; to: string }>;
      const grouped = new Map<number, { table: string; from: string[]; to: string[] }>();
      for (const f of fks) {
        const g = grouped.get(f.id) ?? { table: f.table, from: [], to: [] };
        g.from.push(f.from);
        g.to.push(f.to);
        grouped.set(f.id, g);
      }
      const indexes = (handle.query(`PRAGMA ${safe(schema)}.index_list(${safe(name)})`).all() as Array<{ name: string; unique: number; origin: string }>).map((ix) => ({
        name: ix.name,
        columns: (handle.query(`PRAGMA ${safe(schema)}.index_info(${safe(ix.name)})`).all() as Array<{ name: string }>).map((c) => c.name),
        unique: ix.unique === 1,
        primary: ix.origin === "pk",
      }));
      // Foreign keys from other tables in the same database that point here.
      const referencedBy: TableKeys["referencedBy"] = [];
      const others = (handle.query(`SELECT name FROM ${safe(schema)}.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>).map((r) => r.name);
      for (const other of others) {
        for (const f of handle.query(`PRAGMA ${safe(schema)}.foreign_key_list(${safe(other)})`).all() as Array<{ table: string; from: string; to: string }>) {
          if (f.table === name) referencedBy.push({ name: `${other}_${f.from}_fk`, columns: [f.from], table: other, otherColumns: [f.to] });
        }
      }
      return {
        indexes,
        foreignKeys: [...grouped.values()].map((g, i) => ({ name: `${name}_fk_${i + 1}`, columns: g.from, table: g.table, otherColumns: g.to })),
        referencedBy,
      };
    },
    async databases() {
      return names();
    },
    async ping() {
      if (names().length === 0) throw new Error(`no fixture databases in ${dir}`);
    },
  };
}

let cached: { dir: string; driver: SqlDriver } | null = null;

/** The fixture driver when the benchmark asks for it (see the header), else null. */
export function benchFixtureDriver(): SqlDriver | null {
  const dir = process.env.RYE_BENCH_SQL_FIXTURE;
  if (!dir || !process.env.RYE_DATA_DIR) return null;
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return null;
  if (cached?.dir !== dir) cached = { dir, driver: fixtureDriver(dir) };
  return cached.driver;
}
