import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildShop } from "../bench/investigation/fixture.js";
import { fixtureDriver } from "../src/db/fixture-driver.js";

import { KnowledgeMap } from "../src/relations/map.js";
import { setKnowledgeMapForTests } from "../src/relations/attach.js";
import { findTables, sqlQuery, sqlSchema } from "../src/tools/sql.js";

let root: string;
let shopDir: string;
let map: KnowledgeMap;

const driver = (() => {
  let d: ReturnType<typeof fixtureDriver> | null = null;
  return () => (d ??= fixtureDriver(shopDir));
})();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rye-knowledge-map-test-"));
  shopDir = join(root, "shop");
  buildShop(shopDir);
  
});
afterAll(() => {

  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  map = new KnowledgeMap(join(root, `relations-${crypto.randomUUID()}.db`));
  setKnowledgeMapForTests(map);
});
afterEach(() => {
  setKnowledgeMapForTests(null);
  map.close();
});

const query = (sql: string, sessionId = "s1", callId = crypto.randomUUID(), asked = "a question") =>
  sqlQuery({ query: sql, connection: "mysql", database: "shop_v2" }, sessionId, driver, undefined, { callId, asked });
const NOTE = "Known to Rye";
const RIGHT = "SELECT c.region, sum(o.qty * i.prc_v2) AS revenue FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id JOIN customers c ON c.ext_ref = o.cust_ref GROUP BY c.region";
const WRONG = "SELECT c.region, count(*) AS n FROM orders_v2 o JOIN customers c ON c.id = o.customer_id WHERE o.placed_at >= '2026-03-01' GROUP BY c.region";

describe("the knowledge map", () => {
  test("a query that returned rows records its tables, its joins and the question, pointing at its call", async () => {
    await query(RIGHT, "s1", "call-1", "Which region brought in the most revenue?");
    expect(map.stats()).toMatchObject({ tables: 3, joins: 2 });
    const joins = map.joinsOf([{ scope: "mysql/shop_v2", table: "customers" }]);
    expect(joins).toHaveLength(1);
    expect(joins[0]).toMatchObject({ source: "query_log", uses: 1, sourceRef: "s1:call-1" });
    expect(`${joins[0].a.table}.${joins[0].a.column}=${joins[0].b.table}.${joins[0].b.column}`).toBe("customers.ext_ref=orders_v2.cust_ref");
    expect(map.tableInfo("mysql/shop_v2", "orders_v2")).toEqual({ queries: 1, asked: ["Which region brought in the most revenue?"] });
    await query(RIGHT, "s2");
    expect(map.joinsOf([{ scope: "mysql/shop_v2", table: "customers" }])[0].uses).toBe(2);
  });

  test("a join from a query that returned nothing is counted apart, never suggested, and warned about when used again", async () => {
    const out = await query(WRONG);
    expect(out).toStartWith("(no rows)");
    const [j] = map.joinsOf([{ scope: "mysql/shop_v2", table: "customers" }]);
    expect(j).toMatchObject({ uses: 0, empties: 1 });
    expect(map.tableInfo("mysql/shop_v2", "customers")!.queries).toBe(1);
    // Not offered to a later query on these tables…
    expect(await query("SELECT count(*) AS n FROM customers", "later")).not.toContain("customer_id");
    // …and using it again draws a warning, here on a query that does return rows (January).
    const again = await query("SELECT count(*) AS n FROM orders_v2 o JOIN customers c ON c.id = o.customer_id", "later");
    expect(again).toContain("⚠ The join customers.id = orders_v2.customer_id returned nothing in 1 of 1 earlier queries");
    // And a join with more empty results than rows doesn't argue against a better one.
    await query(RIGHT, "x");
    expect(await query(RIGHT, "y")).not.toContain("⚠");
  });

  test("T2: a query joining two tables on something other than their known join is warned, and still runs", async () => {
    await query(RIGHT, "earlier");
    const out = await query("SELECT c.region, count(*) AS n FROM orders_v2 o JOIN customers c ON c.id = o.customer_id GROUP BY c.region", "now");
    expect(out).toContain("| region | n |");
    expect(out).toContain(NOTE);
    expect(out).toContain("⚠ This query joins on customers.id = orders_v2.customer_id, but these tables are known to join on customers.ext_ref = orders_v2.cust_ref (used in 1 earlier query that returned rows)");
    // A query using the known join gets no warning.
    expect(await query(RIGHT, "now")).not.toContain("⚠");
  });

  test("T1: describing a table attaches the joins earlier queries found that no key declares, once per chat", async () => {
    await query(RIGHT, "earlier", "c1", "Which region brought in the most revenue in Q1?");
    const first = await sqlSchema({ table: "orders_v2", connection: "mysql", database: "shop_v2" }, driver, { sessionId: "now", callId: "c2" });
    expect(first).toContain("Foreign keys"); // the schema tool's own section
    expect(first).toContain(NOTE);
    expect(first).toContain("Used in 1 earlier query, for: \"Which region brought in the most revenue in Q1?\"");
    expect(first).toContain("Joins (not declared as a key): customers.ext_ref = orders_v2.cust_ref (used in 1 earlier query that returned rows)");
    // The declared one (item_id → items_g2.id) is printed by the schema tool itself, not repeated.
    expect(first.split(NOTE)[1]).not.toContain("item_id");
    const again = await sqlSchema({ table: "orders_v2", connection: "mysql", database: "shop_v2" }, driver, { sessionId: "now", callId: "c3" });
    expect(again).not.toContain("Joins (not declared");
    // Describing records the table's columns and its declared keys.
    expect(map.joinsOf([{ scope: "mysql/shop_v2", table: "items_g2" }]).some((j) => j.source === "fk")).toBe(true);
  });

  test("T1 on a query: joins learned before, to tables this query doesn't touch, are offered once", async () => {
    await query(RIGHT, "earlier");
    const out = await query("SELECT count(*) AS n FROM orders_v2 WHERE status <> 'cancelled'", "now");
    expect(out).toContain("• customers.ext_ref = orders_v2.cust_ref (used in 1 earlier query that returned rows)");
    expect(await query("SELECT count(*) AS n FROM orders_v2", "now")).not.toContain(NOTE);
  });

  test("everything shown is in the exposure log", async () => {
    await query(RIGHT, "earlier");
    await query(WRONG.replace("WHERE o.placed_at >= '2026-03-01' ", ""), "now");
    await sqlSchema({ table: "orders_v2", connection: "mysql", database: "shop_v2" }, driver, { sessionId: "now" });
    expect(map.stats().exposures).toBeGreaterThanOrEqual(3);
    // The known customer join (the warning), the items join learned before (T1), and the January-only join the
    // second query used and returned rows with, which describing orders_v2 then offered (T1).
    expect(map.shownJoins("now").size).toBe(3);
    expect(map.shownJoins("earlier").size).toBe(0);
  });
});

describe("find_tables_tool", () => {
  test("builds the catalog of every database on first use, then finds tables by name and column", async () => {
    const out = await findTables({ query: "returns refund" }, driver, { sessionId: "s" });
    expect(out).toContain("1. mysql / shop_v2.returns — id, order_id, refund_cents, status_code, created_at");
    expect(map.catalogBuiltAt("mysql")).not.toBeNull();
    // The stale database is catalogued too: a search shows where look-alike tables live.
    expect(await findTables({ query: "items price" }, driver)).toContain("shop_legacy.items");
  });

  test("questions earlier queries answered make a table findable by words its columns don't have", async () => {
    await findTables({ query: "anything" }, driver);
    expect(await findTables({ query: "electronics" }, driver)).not.toContain("items_g2");
    await query("SELECT avg(prc_v2) FROM items_g2 WHERE cat = 'electronics'", "s", "c", "What is the average price of electronics?");
    const out = await findTables({ query: "electronics" }, driver);
    expect(out).toContain("shop_v2.items_g2");
    expect(out).toContain("used in 1 earlier query, e.g. for \"What is the average price of electronics?\"");
  });

  test("a hit lists its known joins", async () => {
    await query(RIGHT, "s");
    const out = await findTables({ query: "customers region" }, driver);
    expect(out).toContain("joins: customers.ext_ref = orders_v2.cust_ref (1× in queries)");
  });

  test("off, it says so", async () => {
    setKnowledgeMapForTests(null);
    expect(await findTables({ query: "x" }, driver)).toContain("knowledge map is off");
    // And the SQL tools work as before, with no note.
    expect(await query(RIGHT)).not.toContain(NOTE);
  });
});
