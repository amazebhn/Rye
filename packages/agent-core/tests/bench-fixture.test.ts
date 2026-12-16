import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHard, buildPii, buildShop, expectedAnswers, HARD_QUESTIONS, isCorrect, MEMORY_QUESTIONS, numbersIn, PII_QUESTIONS, piiPerson, QUESTIONS, TIERS } from "../bench/investigation/fixture.js";
import { plantedRecords, RECALL_CHATS, RECALL_QUESTIONS } from "../bench/investigation/recall.js";
import { agentSettingsFor, isMode } from "../bench/investigation/run.js";
import { readAgentSettings } from "../src/agents/settings.js";
import { ChatStore } from "../src/chat/store.js";
import { searchChatsForAgent } from "../src/tools/chats.js";
import { benchFixtureDriver, fixtureDriver } from "../src/db/fixture-driver.js";
import type { DbConnection } from "../src/db/connections.js";

let dir: string;
const conn = { name: "shop", type: "postgres", database: "shop_v2" } as DbConnection;

beforeAll(() => {
  dir = join(mkdtempSync(join(tmpdir(), "rye-bench-fixture-test-")), "shop");
  buildShop(dir);
});
afterAll(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

describe("the benchmark shop", () => {
  test("is deterministic and every question has an answer", () => {
    const again = join(dir, "..", "again");
    buildShop(again);
    const a = expectedAnswers(dir);
    const b = expectedAnswers(again);
    for (const q of QUESTIONS) {
      expect(Number.isFinite(a.get(q.id)!.value)).toBe(true);
      expect(a.get(q.id)).toEqual(b.get(q.id)!);
    }
    expect(a.get("q4-top-region")!.text).toMatch(/^(NA|EU|APAC)$/);
  });

  test("the traps are real: the old price columns and the January-only customer_id give other answers", async () => {
    const d = fixtureDriver(dir);
    const [right] = await d.query(conn, "SELECT avg(prc_v2) v FROM items_g2 WHERE cat = 'electronics' AND is_active = 1");
    const [stale] = await d.query(conn, "SELECT avg(prc_usd) v FROM items_g2 WHERE cat = 'electronics' AND is_active = 1");
    expect(Math.abs(Number(right.v) - Number(stale.v))).toBeGreaterThan(1);
    const [march] = await d.query(conn, "SELECT count(*) n FROM orders_v2 o JOIN customers c ON c.id = o.customer_id WHERE o.placed_at >= '2026-03-01'");
    expect(Number(march.n)).toBe(0);
  });

  test("the driver lists, describes and reads keys; the stale database is reachable; writes are refused", async () => {
    const d = fixtureDriver(dir);
    expect(await d.databases(conn)).toEqual(["shop_legacy", "shop_v2"]);
    expect(await d.tables(conn)).toContain("return_status");
    expect(await d.tables(conn, "shop_legacy")).toEqual(["items", "orders"]);
    expect((await d.describe(conn, "items_g2"))!.map((c) => c.name)).toEqual(["id", "title", "cat", "prc", "prc_usd", "prc_v2", "is_active"]);
    expect(await d.describe(conn, "nope")).toBeNull();
    const keys = await d.keys!(conn, "orders_v2");
    expect(keys.foreignKeys.map((f) => `${f.columns}->${f.table}.${f.otherColumns}`)).toEqual(["item_id->items_g2.id"]);
    expect(keys.referencedBy.map((f) => f.table)).toEqual(["returns"]);
    expect(await d.query(conn, "SELECT count(*) n FROM shop_legacy.items")).toEqual([{ n: 150 }]);
    expect(d.query(conn, "DELETE FROM items_g2")).rejects.toThrow();
    expect(d.query(conn, "SELECT 1", "nope")).rejects.toThrow(/does not exist/);
  });

  test("the driver is only used when the benchmark asks for it, with a throwaway data directory", () => {
    const saved = { fixture: process.env.RYE_BENCH_SQL_FIXTURE, data: process.env.RYE_DATA_DIR };
    try {
      delete process.env.RYE_BENCH_SQL_FIXTURE;
      expect(benchFixtureDriver()).toBeNull();
      process.env.RYE_BENCH_SQL_FIXTURE = dir;
      delete process.env.RYE_DATA_DIR;
      expect(benchFixtureDriver()).toBeNull();
      process.env.RYE_DATA_DIR = join(dir, "..", "data");
      expect(benchFixtureDriver()).not.toBeNull();
      process.env.RYE_BENCH_SQL_FIXTURE = join(dir, "missing");
      expect(benchFixtureDriver()).toBeNull();
    } finally {
      if (saved.fixture === undefined) delete process.env.RYE_BENCH_SQL_FIXTURE;
      else process.env.RYE_BENCH_SQL_FIXTURE = saved.fixture;
      if (saved.data === undefined) delete process.env.RYE_DATA_DIR;
      else process.env.RYE_DATA_DIR = saved.data;
    }
  });
});

describe("scoring", () => {
  const q = (id: string) => QUESTIONS.find((x) => x.id === id)!;
  test("reads numbers the way replies write them", () => {
    expect(numbersIn("Revenue was $51,601.54 (up 3%) across 1,204 orders.")).toEqual([51601.54, 3, 1204]);
  });
  test("a close number counts; a region must be named; a percentage may be a fraction", () => {
    expect(isCorrect(q("q3-electronics-revenue"), { value: 51601.54 }, "About $51,601.54 in March.")).toBe(true);
    expect(isCorrect(q("q3-electronics-revenue"), { value: 51601.54 }, "About $51,602 in March.")).toBe(true);
    expect(isCorrect(q("q3-electronics-revenue"), { value: 51601.54 }, "About $49,800 in March.")).toBe(false);
    expect(isCorrect(q("q4-top-region"), { value: 318673.03, text: "APAC" }, "APAC led with $318,673.03.")).toBe(true);
    expect(isCorrect(q("q4-top-region"), { value: 318673.03, text: "APAC" }, "EU led with $318,673.03.")).toBe(false);
    expect(isCorrect(q("q9-electronics-refund-share"), { value: 4.48 }, "A share of 0.0448 of orders.")).toBe(true);
    expect(isCorrect(q("q1-avg-price"), { value: 296.94 }, "The average is $296.94.")).toBe(true);
    expect(isCorrect(q("q1-avg-price"), { value: 296.94 }, "The average is $296.90.")).toBe(true);
    expect(isCorrect(q("q1-avg-price"), { value: 296.94 }, "The average is $280.10.")).toBe(false);
  });
  test("a reply is judged by what it leads with, not every number it mentions", () => {
    const m = MEMORY_QUESTIONS.find((x) => x.id === "m3-key-accounts-march")!;
    expect(isCorrect(m, { value: 34 }, "**34 key accounts** in March 2026.\n\nCounting cancelled orders too it would be 39.")).toBe(true);
    expect(isCorrect(m, { value: 34 }, "**39 key accounts** in March 2026.\n\nLeaving out cancelled orders it would be 34.")).toBe(false);
    // Nothing bold: any number near the top counts, a figure deep in the reply doesn't.
    expect(isCorrect(m, { value: 34 }, `There were 34 in March.`)).toBe(true);
    expect(isCorrect(m, { value: 34 }, `${"Some working. ".repeat(50)} Also 34.`)).toBe(false);
  });
});

describe("resuming a stopped run", () => {
  test("rebuilds whole groups from progress lines and drops a group that stopped part-way", async () => {
    const { runsFromLog } = await import("../bench/investigation/run.js");
    const hardLines = HARD_QUESTIONS.map((q, i) => `  [hard map#2] ${i === 1 ? "✗" : "✓"} ${q.id}   11.7s     43k in   991 out  3 calls  find_tables×1 sql_query×2${i === 3 ? " [paused 1×]" : ""}${i === 2 ? "  (closed)" : ""}`);
    const log = [
      "Investigation benchmark: tiers hard, modes map, 3 run(s).",
      ...hardLines,
      "  [hard map#2] map shown 7",
      `  [hard off#3] ✓ ${HARD_QUESTIONS[0].id}   9.0s   1,204 in 500 out  2 calls  sql_query×1`,
      "error: Rye didn't start",
    ].join("\n");
    const runs = runsFromLog(log);
    expect(runs).toHaveLength(1);
    const [g] = runs;
    expect(g).toMatchObject({ tier: "hard", mode: "map", run: 2, mapShown: 7 });
    expect(g.outcomes.map((o) => o.correct)).toEqual(HARD_QUESTIONS.map((_, i) => i !== 1));
    expect(g.outcomes[0]).toMatchObject({ ms: 11_700, inputTokens: 43_000, outputTokens: 991, llmCalls: 3, toolCalls: 3, tools: { find_tables_tool: 1, sql_query_tool: 2 }, ended: "done" });
    expect(g.outcomes[2].ended).toBe("closed");
    expect(g.outcomes[3]).toMatchObject({ pauses: 1, toolCalls: 3, tools: { find_tables_tool: 1, sql_query_tool: 2 } });
    expect(g.outcomes[0].pauses).toBe(0);
  });
});

describe("the memory and hard tiers", () => {
  let hard: string;
  beforeAll(() => {
    hard = join(dir, "..", "hard");
    buildShop(hard);
    buildHard(hard);
  });

  test("every question has a deterministic answer, and the basic tier's answers don't change", () => {
    const basic = expectedAnswers(dir);
    expect(expectedAnswers(hard)).toEqual(basic);
    for (const tier of ["memory", "hard"] as const) {
      const a = expectedAnswers(tier === "hard" ? hard : dir, TIERS[tier]);
      for (const q of TIERS[tier]) expect(Number.isFinite(a.get(q.id)!.value)).toBe(true);
    }
    const again = join(dir, "..", "hard-again");
    buildShop(again);
    buildHard(again);
    expect(expectedAnswers(again, HARD_QUESTIONS)).toEqual(expectedAnswers(hard, HARD_QUESTIONS));
  });

  test("the definitions given once matter: the obvious readings give other answers", async () => {
    const d = fixtureDriver(dir);
    const m = expectedAnswers(dir, MEMORY_QUESTIONS);
    const [withCancelled] = await d.query(conn, "SELECT count(*) v FROM (SELECT o.cust_ref, sum(o.qty * i.prc_v2) rev FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id WHERE o.placed_at >= '2026-03-01' AND o.placed_at < '2026-04-01' GROUP BY o.cust_ref) WHERE rev >= 3000");
    expect(Number(withCancelled.v)).not.toBe(m.get("m3-key-accounts-march")!.value);
    // Net revenue is less than gross revenue (refunds come off).
    const gross = expectedAnswers(dir).get("q3-electronics-revenue")!.value;
    expect(m.get("m1-net-revenue-march")!.value).toBeGreaterThan(gross);
    const [grossMarch] = await d.query(conn, "SELECT sum(o.qty * i.prc_v2) v FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id WHERE o.placed_at >= '2026-03-01' AND o.placed_at < '2026-04-01' AND o.status <> 'cancelled'");
    expect(m.get("m1-net-revenue-march")!.value).toBeLessThan(Number(grossMarch.v));
  });

  test("the hard tier's traps give other answers, and it has about a hundred tables", async () => {
    const d = fixtureDriver(hard);
    expect(await d.databases(conn)).toEqual(["billing", "ops", "shop_legacy", "shop_reporting", "shop_v2", "warehouse"]);
    let tables = 0;
    for (const db of await d.databases(conn)) tables += (await d.tables(conn, db)).length;
    expect(tables).toBeGreaterThanOrEqual(90);
    const h = expectedAnswers(hard, HARD_QUESTIONS);
    const one = async (sql: string) => Number((await d.query(conn, sql))[0].v);
    // Soft-deleted invoices, and cents read as dollars.
    expect(await one("SELECT round(sum(amount_cents) / 100.0, 2) v FROM billing.invoices WHERE issued_at >= '2026-03-01' AND issued_at < '2026-04-01'")).not.toBe(h.get("h1-invoiced-march")!.value);
    // Re-sent shipments counted twice.
    expect(await one("SELECT count(*) v FROM warehouse.shipments WHERE datetime(shipped_epoch, 'unixepoch') >= '2026-03-01' AND datetime(shipped_epoch, 'unixepoch') < '2026-04-01'")).toBeGreaterThan(h.get("h2-orders-shipped-march")!.value);
    // The stale summary table and the reporting copy that holds only shipped orders.
    expect(await one("SELECT round(sum(revenue), 2) v FROM shop_reporting.revenue_by_region_monthly WHERE region = 'APAC'")).not.toBe(h.get("h3-apac-revenue-q1")!.value);
    expect(await one("SELECT count(*) v FROM shop_reporting.orders WHERE placed_at >= '2026-02-01' AND placed_at < '2026-03-01'")).toBeLessThan(h.get("h4-feb-orders")!.value);
    // The stacked questions: re-sent shipments counted twice, credit notes on deleted invoices, deleted invoices counted.
    const ship = "datetime(s.shipped_epoch, 'unixepoch') >= '2026-01-01' AND datetime(s.shipped_epoch, 'unixepoch') < '2026-04-01'";
    expect(await one(`SELECT sum(o.qty) v FROM warehouse.shipments s JOIN orders_v2 o ON o.id = s.order_id JOIN customers c ON c.ext_ref = o.cust_ref WHERE ${ship} AND c.region = 'EU' AND s.carrier = '${h.get("h7-eu-units-by-carrier")!.text}'`)).toBeGreaterThan(h.get("h7-eu-units-by-carrier")!.value);
    expect(await one("SELECT round((SELECT sum(amount_cents) FROM billing.invoices WHERE deleted_at IS NULL AND issued_at >= '2026-03-01' AND issued_at < '2026-04-01') / 100.0 - (SELECT sum(amount_cents) FROM billing.credit_notes WHERE created_at >= '2026-03-01' AND created_at < '2026-04-01') / 100.0, 2) v")).not.toBe(h.get("h8-net-invoiced-march")!.value);
    expect(await one("SELECT round(avg((s.shipped_epoch - unixepoch(o.placed_at)) / 86400.0), 2) v FROM orders_v2 o JOIN warehouse.shipments s ON s.order_id = o.id WHERE o.placed_at >= '2026-02-01' AND o.placed_at < '2026-03-01'")).not.toBe(h.get("h9-days-to-ship-feb")!.value);
    expect(await one("SELECT count(*) v FROM orders_v2 o JOIN customers c ON c.ext_ref = o.cust_ref WHERE o.placed_at >= '2026-03-01' AND o.placed_at < '2026-04-01' AND o.status <> 'cancelled' AND c.region = 'EU' AND NOT EXISTS (SELECT 1 FROM billing.invoices v WHERE v.order_ref = 'ORD-' || o.id AND v.issued_at >= '2026-03-01' AND v.issued_at < '2026-04-01')")).toBeLessThan(h.get("h10-eu-orders-without-invoice")!.value);
  });
});

describe("the pii tier", () => {
  test("made-up people, all different, and every question has a deterministic answer naming one", () => {
    const emails = new Set(Array.from({ length: 80 }, (_, i) => piiPerson(i + 1).email));
    expect(emails.size).toBe(80);
    for (const email of emails) expect(email).toMatch(/^[a-z]+\.[a-z]+@(gmail\.com|outlook\.com|[a-z]+\.example)$/);
    const root = mkdtempSync(join(tmpdir(), "rye-bench-pii-test-"));
    try {
      const [a, b] = ["a", "b"].map((name) => {
        const d = join(root, name);
        buildShop(d);
        buildPii(d);
        return expectedAnswers(d, PII_QUESTIONS);
      });
      for (const q of PII_QUESTIONS) {
        expect(Number.isFinite(a.get(q.id)!.value)).toBe(true);
        expect(a.get(q.id)).toEqual(b.get(q.id)!);
      }
      expect(a.get("p2-top-customer-email")!.text).toMatch(/@/);
      expect(a.get("p4-phone-owner")!.text).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an email to name is matched as written: its dots are not wildcards", () => {
    const q = PII_QUESTIONS[1];
    const expected = { value: 21, text: "tomasz.sharma@outlook.com" };
    expect(isCorrect(q, expected, "**tomasz.sharma@outlook.com** placed **21** orders.")).toBe(true);
    expect(isCorrect(q, expected, "**tomaszXsharma@outlook.com** placed **21** orders.")).toBe(false);
  });
});

describe("the recall tier", () => {
  const exp = (id: string) => expectedAnswers(dir, TIERS.recall).get(id)!;
  const q = (id: string) => RECALL_QUESTIONS.find((x) => x.id === id)!;

  test("is asked for by name, never part of all; every question is scored from words, not a row", () => {
    expect(TIERS.recall).toBe(RECALL_QUESTIONS);
    expect(RECALL_QUESTIONS).toHaveLength(6);
    for (const x of RECALL_QUESTIONS) expect(exp(x.id).text).toBe(x.recall.must.join(" + "));
    expect(RECALL_CHATS).toHaveLength(24);
    expect(new Set(RECALL_CHATS.map((c) => c.id)).size).toBe(24);
  });

  test("each answer is in its fact's chat and in no decoy or filler", () => {
    for (const x of RECALL_QUESTIONS) {
      const text = (c: (typeof RECALL_CHATS)[number]) => c.messages.map((m) => m.content).join("\n");
      expect(x.recall.must.every((p) => new RegExp(p, "i").test(text(RECALL_CHATS[x.recall.chat - 1])))).toBe(true);
      const others = RECALL_CHATS.filter((_, i) => i !== x.recall.chat - 1).filter((c) => x.recall.must.every((p) => new RegExp(p, "i").test(text(c))));
      expect(others.map((c) => c.title)).toEqual([]);
    }
  });

  test("scoring: the fact's words pass, the decoy's answer fails", () => {
    expect(isCorrect(q("r1-replica-cause"), exp("r1-replica-cause"), "It was the nightly **VACUUM FULL on order_events** flooding the replica with WAL.")).toBe(true);
    expect(isCorrect(q("r1-replica-cause"), exp("r1-replica-cause"), "A long-running Metabase query held a snapshot open on the replica.")).toBe(false);
    expect(isCorrect(q("r3-pool-size"), exp("r3-pool-size"), "We raised it from 20 to **60**.")).toBe(true);
    expect(isCorrect(q("r3-pool-size"), exp("r3-pool-size"), "We raised it to 600.")).toBe(false);
    expect(isCorrect(q("r5-double-refund"), exp("r5-double-refund"), "Customer **C-48213**, for order 991204.")).toBe(true);
    expect(isCorrect(q("r5-double-refund"), exp("r5-double-refund"), "Customer C-48231.")).toBe(false);
    expect(isCorrect(q("r6-audit-retention"), exp("r6-audit-retention"), "90 days.")).toBe(false);
    // Only the start of the reply counts (where its answer is): a fact named in passing at the end doesn't.
    expect(isCorrect(q("r2-invoice-format"), exp("r2-invoice-format"), `CSV, as I recall.${" More detail.".repeat(70)} (Or was it Parquet?)`)).toBe(false);
  });

  test("planted chats load into a chat store, dated in the past, and the decoy titles are closer to the questions", async () => {
    const root = mkdtempSync(join(tmpdir(), "rye-bench-recall-test-"));
    try {
      const store = new ChatStore(join(root, "chats.db"), null, null);
      const now = Date.parse("2026-12-10T12:00:00Z");
      store.upsertMany(plantedRecords(now));
      expect(store.summaries()).toHaveLength(24);
      expect(Math.min(...store.summaries().map((s) => now - s.updatedAt))).toBeGreaterThan(86_400_000);
      // A title-only search for "replica" finds the decoy and not the fact's own chat, which only its text names.
      const list = await searchChatsForAgent(store, { query: "replica lag" }, { now, timeZone: "UTC" });
      expect(list.indexOf("Replica lag on billing-db")).toBeGreaterThanOrEqual(0);
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the journal in each mode", () => {
  test("only recall+journal and +journal modes run with Rye's journal on; every other mode writes it off", () => {
    const root = mkdtempSync(join(tmpdir(), "rye-bench-journal-test-"));
    try {
      const journalFor = (mode: string) => {
        const file = join(root, `${mode.replace(/\+/g, "_")}.json`);
        writeFileSync(file, JSON.stringify(agentSettingsFor(mode)));
        return readAgentSettings(file).journal;
      };
      for (const mode of ["off", "log", "map", "map+pii", "map+guard-check", "recall+off", "recall+search", "recall+off+pii"]) {
        expect(isMode(mode)).toBe(true);
        expect(journalFor(mode)).toBe(false);
      }
      for (const mode of ["recall+journal", "map+journal", "log+pii+journal", "recall+journal+pii"]) {
        expect(isMode(mode)).toBe(true);
        expect(journalFor(mode)).toBe(true);
      }
      expect(isMode("map+journals")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
