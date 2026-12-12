/**
 * The SQL guard (db/sql-guard.ts): a query naming a column or table that isn't there gets the real ones in its error
 * ("enrich"), and with "check" one naming a column certainly not in a known table isn't run. Against the
 * benchmark's SQLite fixture and stub drivers; never a real database.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShop } from "../bench/investigation/fixture.js";
import type { DbConnection } from "../src/db/connections.js";
import type { ColumnInfo, SqlDriver } from "../src/db/drivers.js";
import { fixtureDriver } from "../src/db/fixture-driver.js";
import {
  certainUnknownColumns,
  clearSchemaCache,
  explainUnknownName,
  precheckColumns,
  rememberColumns,
  similarNames,
  unknownNameIn,
  type KnownColumn,
} from "../src/db/sql-guard.js";
import { setKnowledgeMapForTests } from "../src/relations/attach.js";
import { KnowledgeMap } from "../src/relations/map.js";
import type { TableRef } from "../src/relations/sql-parse.js";
import { SQL_COLUMNS_HINT, SQL_QUERY_TOOL, sqlQuery, sqlSchema, sqlTools } from "../src/tools/sql.js";

let root: string;
let shopDir: string;
let fixture: SqlDriver;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rye-sql-guard-test-"));
  shopDir = join(root, "shop");
  buildShop(shopDir);
  fixture = fixtureDriver(shopDir);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const saved = { guard: process.env.RYE_CONTEXT_SQL_GUARD, hint: process.env.RYE_CONTEXT_SQL_COLUMNS_HINT };
const setGuard = (mode: "off" | "enrich" | "check") => (process.env.RYE_CONTEXT_SQL_GUARD = mode);
beforeEach(() => clearSchemaCache());
afterEach(() => {
  for (const [key, value] of [["RYE_CONTEXT_SQL_GUARD", saved.guard], ["RYE_CONTEXT_SQL_COLUMNS_HINT", saved.hint]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The fixture, counting the queries it was asked to run. */
function counting(base: SqlDriver = fixture): { driver: SqlDriver; queries: string[]; describes: string[] } {
  const queries: string[] = [];
  const describes: string[] = [];
  return {
    queries,
    describes,
    driver: {
      ...base,
      query: (c, sql, db) => (queries.push(sql), base.query(c, sql, db)),
      describe: (c, t, db) => (describes.push(`${db ?? ""}:${t}`), base.describe(c, t, db)),
    },
  };
}

// The legacy [mysql] connection is there when nothing else is configured; its type decides how tables are described.
const run = (sql: string, driver: SqlDriver = fixture) => sqlQuery({ query: sql, connection: "mysql", database: "shop_v2" }, undefined, () => driver);
const GUESS = "SELECT AVG(price) FROM items_g2 WHERE category = 'electronics' AND active = 1";

// ---------------------------------------------------------------------------

describe("reading the database's error", () => {
  test("each engine's unknown column and unknown table", () => {
    expect(unknownNameIn('column "price" does not exist (42703)')).toEqual({ kind: "column", name: "price", qualifier: null });
    expect(unknownNameIn("column o.price does not exist (42703)")).toEqual({ kind: "column", name: "price", qualifier: "o" });
    expect(unknownNameIn('column "O"."Price" does not exist')).toEqual({ kind: "column", name: "Price", qualifier: "O" });
    expect(unknownNameIn('relation "orders" does not exist (42P01)')).toEqual({ kind: "table", name: "orders", qualifier: null });
    expect(unknownNameIn('relation "sales.orders" does not exist')).toEqual({ kind: "table", name: "orders", qualifier: "sales" });
    expect(unknownNameIn("relation sales.orders does not exist")).toEqual({ kind: "table", name: "orders", qualifier: "sales" });
    expect(unknownNameIn("Unknown column 'o.price' in 'field list' (ER_BAD_FIELD_ERROR)")).toEqual({ kind: "column", name: "price", qualifier: "o" });
    expect(unknownNameIn("Table 'shop.orders' doesn't exist (ER_NO_SUCH_TABLE)")).toEqual({ kind: "table", name: "orders", qualifier: "shop" });
    expect(unknownNameIn("no such column: price (SQLITE_ERROR)")).toEqual({ kind: "column", name: "price", qualifier: null });
    expect(unknownNameIn("no such table: main.orders")).toEqual({ kind: "table", name: "orders", qualifier: "main" });
  });

  test("other errors are left alone", () => {
    for (const m of ['syntax error at or near "FORM"', 'column reference "id" is ambiguous', "division by zero", "ambiguous column name: id", "near \"FROM\": syntax error"]) {
      expect(unknownNameIn(m)).toBeNull();
    }
  });
});

describe("near matches", () => {
  const cols = ["id", "title", "cat", "prc", "prc_usd", "prc_v2", "is_active", "qty", "placed_at", "cust_ref", "status"];
  test("abbreviations, prefixes, typos and words", () => {
    expect(similarNames("price", cols)).toEqual(["prc", "prc_usd", "prc_v2"]);
    expect(similarNames("category", cols)).toEqual(["cat"]);
    expect(similarNames("active", cols)).toEqual(["is_active"]);
    expect(similarNames("quantity", cols)).toEqual(["qty"]);
    expect(similarNames("plaecd_at", cols)[0]).toBe("placed_at");
    expect(similarNames("orders", ["customers", "items_g2", "orders_v2", "returns"])).toEqual(["orders_v2"]);
  });
  test("nothing when nothing is alike", () => {
    expect(similarNames("total", cols)).toEqual([]);
    expect(similarNames("amount", cols)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

const SCHEMA: Record<string, KnownColumn[]> = {
  items_g2: ["id", "title", "cat", "prc", "prc_usd", "prc_v2", "is_active"].map((name) => ({ name, type: "text" })),
  orders_v2: ["id", "item_id", "customer_id", "cust_ref", "qty", "placed_at", "status"].map((name) => ({ name, type: "text" })),
  customers: ["id", "ext_ref", "name", "region"].map((name) => ({ name, type: "text" })),
};
const lookup = (ref: TableRef) => SCHEMA[ref.table] ?? null;
const unknown = (sql: string) => certainUnknownColumns(sql, lookup).map((u) => `${u.table}.${u.column}`);

describe("which names are certainly not columns", () => {
  test("bare names in a plain single-table SELECT", () => {
    expect(unknown(GUESS)).toEqual(["items_g2.price", "items_g2.category", "items_g2.active"]);
    expect(unknown("SELECT * FROM orders_v2 WHERE status = cancelled")).toEqual(["orders_v2.cancelled"]);
    expect(unknown("SELECT status, count(*) FROM orders_v2 WHERE status <> 'x' AND qty > 1 GROUP BY status ORDER BY 2 DESC LIMIT 5")).toEqual([]);
  });

  test("qualified names against the table their alias or name means", () => {
    expect(unknown("SELECT sum(o.quantity * i.prc_v2) FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id WHERE o.order_date >= '2026-03-01'")).toEqual([
      "orders_v2.quantity",
      "orders_v2.order_date",
    ]);
    expect(unknown("SELECT orders_v2.price FROM orders_v2")).toEqual(["orders_v2.price"]);
    expect(unknown('SELECT o."quantity" FROM orders_v2 o')).toEqual(["orders_v2.quantity"]);
    expect(unknown("SELECT i.price FROM shop_v2.items_g2 i")).toEqual(["shop_v2.items_g2.price"]);
  });

  test("bare names in a join, subquery, CTE or set operation are not judged", () => {
    expect(unknown("SELECT price FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id")).toEqual([]);
    expect(unknown("SELECT price FROM items_g2 WHERE id IN (SELECT item_id FROM orders_v2)")).toEqual([]);
    expect(unknown("SELECT price FROM items_g2 UNION SELECT qty FROM orders_v2")).toEqual([]);
  });

  test("aliases the query defines, in ORDER BY, HAVING and outer queries", () => {
    expect(unknown("SELECT o.qty AS n FROM orders_v2 o ORDER BY n")).toEqual([]);
    expect(unknown("SELECT cat, avg(prc_v2) avg_price FROM items_g2 GROUP BY cat HAVING avg_price > 5 ORDER BY avg_price DESC")).toEqual([]);
    expect(unknown("SELECT prc_v2 p FROM items_g2 ORDER BY p")).toEqual([]);
    expect(unknown("SELECT CASE WHEN qty > 2 THEN 'big' ELSE 'small' END AS size FROM orders_v2 ORDER BY size")).toEqual([]);
  });

  test("CTEs and derived tables, even one reusing a table's alias", () => {
    expect(unknown("WITH t AS (SELECT qty AS q FROM orders_v2) SELECT t.q, t.bogus FROM t")).toEqual([]);
    expect(unknown("WITH orders_v2 AS (SELECT 1 AS made_up) SELECT orders_v2.made_up FROM orders_v2")).toEqual([]);
    expect(unknown("SELECT x.total FROM (SELECT sum(qty) AS total FROM orders_v2) x")).toEqual([]);
    expect(unknown("SELECT o.total FROM (SELECT sum(qty) total FROM orders_v2 o) o")).toEqual([]);
    expect(unknown("SELECT o.total FROM (SELECT sum(qty) total FROM orders_v2 o) AS o")).toEqual([]);
  });

  test("an alias used for two tables is ambiguous", () => {
    expect(unknown("SELECT o.price FROM orders_v2 o WHERE EXISTS (SELECT 1 FROM items_g2 o)")).toEqual([]);
  });

  test("quoted identifiers, other letter case, three-part names and SELECT *", () => {
    expect(unknown('SELECT "o"."Qty", O.STATUS FROM orders_v2 "o"')).toEqual([]);
    expect(unknown("SELECT shop_v2.items_g2.price FROM shop_v2.items_g2")).toEqual([]);
    expect(unknown("SELECT * FROM items_g2")).toEqual([]);
    expect(unknown("SELECT o.* FROM orders_v2 o")).toEqual([]);
    // In MySQL a double-quoted word is a string.
    expect(unknown('SELECT * FROM items_g2 WHERE cat = "toys"')).toEqual([]);
  });

  test("functions, keywords, types, casts, date parts and system columns", () => {
    expect(unknown("SELECT count(*), max(placed_at), strftime('%Y', placed_at) FROM orders_v2 WHERE placed_at >= date('now')")).toEqual([]);
    expect(unknown("SELECT current_date, current_timestamp, qty::numeric, CAST(qty AS REAL), CAST(qty AS DOUBLE PRECISION) FROM orders_v2")).toEqual([]);
    expect(unknown("SELECT extract(year FROM placed_at) FROM orders_v2")).toEqual([]);
    expect(unknown("SELECT ctid, rowid FROM orders_v2 WHERE status IS NOT NULL AND qty BETWEEN 1 AND 3")).toEqual([]);
    expect(unknown("SELECT count(DISTINCT status) FILTER (WHERE qty > 1) FROM orders_v2")).toEqual([]);
    expect(unknown("SELECT pg_catalog.now() FROM orders_v2")).toEqual([]);
  });

  test("tables whose columns aren't known are not judged, nor text the reader can't see through", () => {
    expect(unknown("SELECT price FROM unknown_table")).toEqual([]);
    expect(unknown("SELECT u.price FROM unknown_table u")).toEqual([]);
    expect(unknown("SELECT price FROM generate_series(1, 3) g")).toEqual([]);
    expect(unknown("SELECT price FROM items_g2 WHERE title = 'it\\'s'")).toEqual([]);
    expect(unknown("SELECT price FROM items_g2 WHERE title = $$x$$")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe("enrich: the error comes with the real names", () => {
  test("off leaves the database's error as it was", async () => {
    setGuard("off");
    const out = await run(GUESS);
    expect(out).toBe('MySQL "mysql" error: no such column: price (SQLITE_ERROR)');
  });

  test("an unknown column: every bad name with near matches, and the table's columns", async () => {
    setGuard("enrich");
    const out = await run(GUESS);
    expect(out).toStartWith('MySQL "mysql" error: no such column: price (SQLITE_ERROR)\n\n');
    expect(out).toContain('items_g2 has no column "category"; did you mean cat?');
    expect(out).toContain('items_g2 has no column "active"; did you mean is_active?');
    expect(out).toContain("Columns of items_g2: id integer PK, title text NOT NULL, cat text NOT NULL, prc integer, prc_usd real, prc_v2 real NOT NULL, is_active integer NOT NULL");
    expect(out.length).toBeLessThan(900);
  });

  test("several near spellings are listed unranked, never as 'did you mean' (the benchmark's wrong answers)", async () => {
    setGuard("enrich");
    // "did you mean prc, prc_usd, prc_v2?" sent a small model to prc (old prices in cents), "customer_id, cust_ref?" to
    // customer_id (filled only in January).
    const price = await run(GUESS);
    expect(price).toContain('items_g2 has no column "price". Columns with similar names: prc, prc_usd, prc_v2. They may not hold the same thing: look at their values before choosing.');
    expect(price).not.toContain("did you mean prc");
    const customer = await run("SELECT c.region, sum(o.qty) FROM orders_v2 o JOIN customers c ON c.id = o.customer GROUP BY c.region");
    expect(customer).toContain('orders_v2 has no column "customer". Columns with similar names: customer_id, cust_ref.');
    // Describing the table again is not discouraged: it shows keys and, with the knowledge map, the joins learned.
    expect(customer).not.toContain("no need to describe");
    expect(customer).toContain("sql_schema_tool also shows a table's keys and the joins known for it.");
  });

  test("a join: the tables' columns, and the bad name against its alias's table", async () => {
    setGuard("enrich");
    const out = await run("SELECT c.region, sum(o.qty) FROM orders_v2 o JOIN customers c ON c.customer_ref = o.cust_ref GROUP BY c.region");
    expect(out).toContain('customers has no column "customer_ref"; did you mean ext_ref?');
    expect(out).toContain("Columns of orders_v2: id integer PK, item_id integer NOT NULL, customer_id integer, cust_ref text NOT NULL");
    expect(out).toContain("Columns of customers: id integer PK, ext_ref text NOT NULL, name text NOT NULL, region text NOT NULL");
  });

  test("a column that exists but isn't visible where it is used is said to be out of scope, not missing", async () => {
    setGuard("enrich");
    // Seen in the benchmark: an outer query summing a column its subquery didn't select ("did you mean qty?" for qty).
    const out = await run("SELECT region, SUM(qty) FROM (SELECT c.region, COUNT(*) n FROM orders_v2 o JOIN customers c ON c.id = o.customer_id GROUP BY c.region) GROUP BY region");
    expect(out).toContain('"qty" is a column of orders_v2, but it isn\'t visible where the query uses it');
    expect(out).not.toContain("did you mean qty");
    expect(out).not.toContain("has no column");
    const single = await run("SELECT qty FROM (SELECT id FROM orders_v2)");
    expect(single).toContain('"qty" is a column of orders_v2, but it isn\'t visible');
  });

  test("a column written with the wrong table's alias: whose column it is, never 'did you mean' the same name", async () => {
    setGuard("enrich");
    // Seen in the benchmark, with the join in parentheses: "o has no column "region"; did you mean region?"
    const out = await run("SELECT o.region, sum(o.qty) FROM (orders_v2 o JOIN customers c ON c.ext_ref = o.cust_ref) GROUP BY o.region");
    expect(out).toContain('"region" is a column of customers (write c.region).');
    expect(out).not.toContain("did you mean region");
    expect(out).toContain("Columns of orders_v2:");
    const plain = await run("SELECT o.region FROM orders_v2 o JOIN customers c ON c.ext_ref = o.cust_ref");
    expect(plain).toContain('orders_v2 has no column "region"; "region" is a column of customers (write c.region).');
  });

  test("an unknown table: the closest, the database's tables and the closest one's columns", async () => {
    setGuard("enrich");
    const out = await run("SELECT count(*) FROM orderz");
    expect(out).toContain('There is no table named "orderz" in shop_v2. Closest: orders_v2.');
    expect(out).toContain("Tables in shop_v2: customers, items_g2, orders_v2, return_status, returns");
    expect(out).toContain("Columns of orders_v2: id integer PK");
  });

  test("a table that is there, only not under the prefix written: drop the prefix", async () => {
    setGuard("enrich");
    const out = await run("SELECT count(*) FROM shop_v2.items_g2 WHERE cat = 'toys'");
    expect(out).toContain('"shop_v2.items_g2" can\'t be named that way on this connection, but items_g2 is in shop_v2: write it as items_g2, without "shop_v2.".');
    expect(out).toContain("Columns of items_g2: id integer PK");
  });

  test("sql_schema_tool asked for a table that isn't there: the closest and its columns; off leaves the one line", async () => {
    setGuard("enrich");
    const out = await sqlSchema({ table: "items", connection: "mysql", database: "shop_v2" }, () => fixture);
    expect(out).toStartWith(`Table 'items' not found on MySQL "mysql".\n`);
    expect(out).toContain("Closest: items_g2. Tables in shop_v2: customers, items_g2, orders_v2, return_status, returns");
    expect(out).toContain("Columns of items_g2: id integer PK");
    setGuard("off");
    expect(await sqlSchema({ table: "items", connection: "mysql", database: "shop_v2" }, () => fixture)).toBe(`Table 'items' not found on MySQL "mysql".`);
  });

  test("an error about something else is unchanged", async () => {
    setGuard("enrich");
    expect(await run("SELECT count(* FROM items_g2")).toBe('MySQL "mysql" error: near "FROM": syntax error (SQLITE_ERROR)');
  });

  test("a query that works is unchanged", async () => {
    setGuard("enrich");
    expect(await run("SELECT count(*) AS n FROM items_g2")).toContain("| n |");
  });

  test("Postgres's error shape: columns described as schema.table, the query's own database kept", async () => {
    const conn = { name: "pg", type: "postgres", database: "shop" } as DbConnection;
    const described: string[] = [];
    const driver: SqlDriver = {
      ...fixture,
      async query() {
        throw Object.assign(new Error('column "price" does not exist'), { errno: "42703" });
      },
      async describe(_c, table, database) {
        described.push(`${database ?? ""}:${table}`);
        return table === "sales.items" ? [{ name: "unit_price", type: "numeric(10,2)", nullable: false, key: "", default: null }] : null;
      },
    };
    const out = await explainUnknownName({ conn, driver, query: "SELECT price FROM sales.items", database: "shop" }, 'column "price" does not exist (42703)');
    expect(described).toEqual(["shop:sales.items"]);
    expect(out).toContain('sales.items has no column "price"; did you mean unit_price?');
    expect(out).toContain("Columns of sales.items: unit_price numeric(10,2)");
  });

  test("MySQL's error shape: a database-qualified table is described in that database", async () => {
    const conn = { name: "my", type: "mysql", database: "shop" } as DbConnection;
    const described: string[] = [];
    const driver: SqlDriver = {
      ...fixture,
      async describe(_c, table, database) {
        described.push(`${database ?? ""}:${table}`);
        return [{ name: "item_price", type: "decimal(10,2)", nullable: true, key: "", default: null }];
      },
    };
    const out = await explainUnknownName({ conn, driver, query: "SELECT i.price FROM archive.items i" }, "Unknown column 'i.price' in 'field list' (ER_BAD_FIELD_ERROR)");
    expect(described).toEqual(["archive:items"]);
    expect(out).toContain('archive.items has no column "price"; did you mean item_price?');
  });

  test("bounded: wide tables share the room, each list says how many it left out, and the note stays under 3,000 characters", async () => {
    const conn = { name: "pg", type: "postgres", database: "dw" } as DbConnection;
    const wide: ColumnInfo[] = Array.from({ length: 500 }, (_, i) => ({ name: `a_rather_long_column_name_${i}`, type: "character varying(255)", nullable: true, key: "", default: null }));
    const driver: SqlDriver = { ...fixture, describe: async () => wide };
    const out = await explainUnknownName({ conn, driver, query: "SELECT a.x, b.y, c.z, d.w, e.v FROM t1 a JOIN t2 b ON a.id = b.id JOIN t3 c ON c.id = b.id JOIN t4 d ON d.id = c.id JOIN t5 e ON e.id = d.id" }, "column a.x does not exist");
    expect(out.length).toBeLessThanOrEqual(3_002);
    expect(out).toContain('t1 has no column "x"');
    for (const t of ["t1", "t2", "t3", "t4"]) expect(out).toContain(`Columns of ${t}: a_rather_long_column_name_0 character varying(255)`);
    expect(out).toContain("(500 in all; sql_schema_tool shows every one)");
  });

  test("a describe that fails leaves the error as the database wrote it", async () => {
    setGuard("enrich");
    const driver: SqlDriver = {
      ...fixture,
      describe: async () => {
        throw new Error("permission denied");
      },
      tables: async () => {
        throw new Error("permission denied");
      },
    };
    expect(await run(GUESS, driver)).toBe('MySQL "mysql" error: no such column: price (SQLITE_ERROR)');
  });
});

// ---------------------------------------------------------------------------

describe("check: refused before running only when certain", () => {
  test("a table never described runs (the database decides), then a second guess is refused without running", async () => {
    setGuard("check");
    const c = counting();
    const first = await run(GUESS, c.driver);
    expect(c.queries).toHaveLength(1);
    expect(first).toContain("error: no such column: price");
    const second = await run("SELECT avg(price) FROM items_g2", c.driver);
    expect(c.queries).toHaveLength(1);
    expect(second).toStartWith('Error: not run. items_g2 has no column "price". Columns with similar names: prc, prc_usd, prc_v2.');
    expect(second).toContain("Columns of items_g2: id integer PK");
  });

  test("columns the schema tool showed are used; the refusal names every bad column", async () => {
    setGuard("check");
    const c = counting();
    await sqlSchema({ table: "orders_v2", connection: "mysql", database: "shop_v2" }, () => c.driver);
    const out = await run("SELECT sum(o.quantity) FROM orders_v2 o WHERE o.order_date >= '2026-03-01'", c.driver);
    expect(c.queries).toHaveLength(0);
    expect(out).toContain('orders_v2 has no column "quantity"; did you mean qty?');
    expect(out).toContain('orders_v2 has no column "order_date".');
  });

  test("a stale cache never blocks a query: the table is described again before refusing", async () => {
    setGuard("check");
    rememberColumns("mysql", "shop_v2", "orders_v2", [{ name: "id", type: "integer" }]);
    const c = counting();
    const out = await run("SELECT sum(qty) AS n FROM orders_v2", c.driver);
    expect(c.describes).toEqual(["shop_v2:orders_v2"]);
    expect(c.queries).toHaveLength(1);
    expect(out).toContain("| n |");
  });

  test("a describe that fails before refusing means run", async () => {
    setGuard("check");
    rememberColumns("mysql", "shop_v2", "items_g2", [{ name: "id", type: "integer" }]);
    const c = counting({ ...fixture, describe: async () => { throw new Error("timeout"); } });
    await run("SELECT avg(prc_v2) AS v FROM items_g2", c.driver);
    expect(c.queries).toHaveLength(1);
  });

  test("valid queries on known tables run as before", async () => {
    setGuard("check");
    const c = counting();
    await sqlSchema({ table: "items_g2", connection: "mysql", database: "shop_v2" }, () => c.driver);
    const out = await run("SELECT cat, round(avg(prc_v2), 2) AS avg_price FROM items_g2 WHERE is_active = 1 GROUP BY cat ORDER BY avg_price DESC", c.driver);
    expect(c.queries).toHaveLength(1);
    expect(out).toContain("| cat | avg_price |");
  });

  test("cached columns expire after 30 minutes: then the query runs without a describe", async () => {
    setGuard("check");
    rememberColumns("mysql", "shop_v2", "items_g2", [{ name: "id", type: "integer" }]);
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try {
      const c = counting();
      await run("SELECT avg(prc_v2) AS v FROM items_g2", c.driver);
      expect(c.describes).toEqual([]);
      expect(c.queries).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });

  test("the knowledge map's catalog counts as known columns", async () => {
    setGuard("check");
    const map = new KnowledgeMap(join(root, `relations-${crypto.randomUUID()}.db`));
    setKnowledgeMapForTests(map);
    try {
      map.recordTable("mysql/shop_v2", "customers", (await fixture.describe({} as DbConnection, "customers", "shop_v2"))!, "catalog");
      const c = counting();
      const out = await run("SELECT c.customer_name FROM customers c", c.driver);
      expect(c.queries).toHaveLength(0);
      expect(out).toStartWith('Error: not run. customers has no column "customer_name"; did you mean name');
    } finally {
      setKnowledgeMapForTests(null);
      map.close();
    }
  });

  test("enrich alone never refuses", async () => {
    setGuard("enrich");
    const c = counting();
    await run(GUESS, c.driver);
    await run(GUESS, c.driver);
    expect(c.queries).toHaveLength(2);
  });

  test("precheckColumns leaves statements other than SELECT and WITH alone", async () => {
    const conn = { name: "mysql", type: "mysql", database: "shop_v2" } as DbConnection;
    rememberColumns("mysql", "shop_v2", "items_g2", [{ name: "id", type: "integer" }]);
    expect(await precheckColumns({ conn, driver: fixture, query: "EXPLAIN SELECT price FROM items_g2" })).toBeNull();
    expect(await precheckColumns({ conn, driver: fixture, query: "SHOW COLUMNS FROM items_g2" })).toBeNull();
  });
});

describe("the hint in sql_query_tool's description", () => {
  const description = () => sqlTools.find((t) => t.name === SQL_QUERY_TOOL)!.description;
  test("only when sql_columns_hint is on, and one sentence", () => {
    process.env.RYE_CONTEXT_SQL_COLUMNS_HINT = "0";
    expect(description()).not.toContain(SQL_COLUMNS_HINT.trim());
    process.env.RYE_CONTEXT_SQL_COLUMNS_HINT = "1";
    expect(description()).toContain(SQL_COLUMNS_HINT.trim());
    expect(SQL_COLUMNS_HINT.trim().split(/(?<=\.)\s/).length).toBe(1);
  });
});
