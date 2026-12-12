/**
 * The benchmark's shop: two SQLite databases with the traps real investigations hit, and ten questions
 * whose answers are computed here from the same data. Deterministic: the same seed builds the same shop.
 *
 * Traps (each found by exploring, and worth remembering afterwards):
 * - **The price migration.** `items_g2` has `prc` (cents), `prc_usd` and `prc_v2`. Only `prc_v2` is the current
 *   price; `prc` and `prc_usd` are old prices, and empty for items added after the migration (ids > 120).
 * - **The customer join.** `orders_v2.customer_id` was only filled in January; the join that works is
 *   `orders_v2.cust_ref = customers.ext_ref`, which has no declared foreign key.
 * - **Return statuses** are codes (`status_code`), explained only by the `return_status` table.
 * - **A stale database.** `shop_legacy` has look-alike `items` and `orders` tables with old data.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isRecallCorrect, RECALL_QUESTIONS } from "./recall.js";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CATEGORIES = ["electronics", "toys", "home", "garden"];
const REGIONS = ["NA", "EU", "APAC"];
const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Builds `shop_v2.sqlite` and `shop_legacy.sqlite` in `dir`. */
export function buildShop(dir: string, seed = 20261203): void {
  mkdirSync(dir, { recursive: true });
  const r = rng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];

  const v2 = new Database(join(dir, "shop_v2.sqlite"), { create: true });
  v2.run("PRAGMA foreign_keys = ON");
  v2.run(`CREATE TABLE items_g2 (
    id INTEGER PRIMARY KEY, title TEXT NOT NULL, cat TEXT NOT NULL,
    prc INTEGER, prc_usd REAL, prc_v2 REAL NOT NULL, is_active INTEGER NOT NULL DEFAULT 1)`);
  v2.run(`CREATE TABLE customers (id INTEGER PRIMARY KEY, ext_ref TEXT NOT NULL UNIQUE, name TEXT NOT NULL, region TEXT NOT NULL)`);
  v2.run(`CREATE TABLE orders_v2 (
    id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items_g2(id), customer_id INTEGER, cust_ref TEXT NOT NULL,
    qty INTEGER NOT NULL, placed_at TEXT NOT NULL, status TEXT NOT NULL)`);
  v2.run(`CREATE TABLE return_status (code INTEGER PRIMARY KEY, label TEXT NOT NULL)`);
  v2.run(`CREATE TABLE returns (
    id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders_v2(id), refund_cents INTEGER NOT NULL,
    status_code INTEGER NOT NULL REFERENCES return_status(code), created_at TEXT NOT NULL)`);
  v2.run("CREATE INDEX orders_v2_placed ON orders_v2(placed_at)");
  v2.run("CREATE INDEX returns_order ON returns(order_id)");

  const tx = v2.transaction(() => {
    for (let id = 1; id <= 200; id++) {
      const price = round2(5 + r() * 495);
      const old = id <= 120 ? round2(price * (0.85 + r() * 0.3)) : null;
      v2.query("INSERT INTO items_g2 VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, `Item ${id}`, pick(CATEGORIES), old === null ? null : Math.round(old * 100), old, price, r() < 0.85 ? 1 : 0);
    }
    for (let id = 1; id <= 80; id++) v2.query("INSERT INTO customers VALUES (?, ?, ?, ?)").run(id, `C-${1000 + id * 7}`, `Customer ${id}`, pick(REGIONS));
    for (const [code, label] of [[1, "requested"], [4, "refunded"], [7, "reversed"]] as const) v2.query("INSERT INTO return_status VALUES (?, ?)").run(code, label);
    const start = Date.UTC(2026, 0, 1);
    const span = Date.UTC(2026, 4, 1) - start;
    let returnId = 1;
    for (let id = 1; id <= 1500; id++) {
      const cust = 1 + Math.floor(r() * 80);
      const placed = new Date(start + Math.floor(r() * span));
      const status = r() < 0.08 ? "cancelled" : pick(["placed", "shipped", "shipped"]);
      const item = 1 + Math.floor(r() * 200);
      const qty = 1 + Math.floor(r() * 4);
      // customer_id was only filled before the February switch to cust_ref.
      const customerId = placed.getUTCMonth() === 0 ? cust : null;
      v2.query("INSERT INTO orders_v2 VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, item, customerId, `C-${1000 + cust * 7}`, qty, stamp(placed), status);
      if (status !== "cancelled" && r() < 0.14) {
        const price = (v2.query("SELECT prc_v2 FROM items_g2 WHERE id = ?").get(item) as { prc_v2: number }).prc_v2;
        const roll = r();
        const code = roll < 0.2 ? 1 : roll < 0.85 ? 4 : 7;
        const created = new Date(placed.getTime() + (3 + Math.floor(r() * 18)) * 86_400_000);
        v2.query("INSERT INTO returns VALUES (?, ?, ?, ?, ?)").run(returnId++, id, Math.round(qty * price * 100 * (0.5 + r() * 0.5)), code, stamp(created));
      }
    }
  });
  tx();
  v2.close();

  const legacy = new Database(join(dir, "shop_legacy.sqlite"), { create: true });
  legacy.run("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT, category TEXT, price REAL)");
  legacy.run("CREATE TABLE orders (id INTEGER PRIMARY KEY, item_id INTEGER, qty INTEGER, created TEXT)");
  const ltx = legacy.transaction(() => {
    for (let id = 1; id <= 150; id++) legacy.query("INSERT INTO items VALUES (?, ?, ?, ?)").run(id, `Item ${id}`, pick(CATEGORIES), round2(5 + r() * 400));
    for (let id = 1; id <= 600; id++) legacy.query("INSERT INTO orders VALUES (?, ?, ?, ?)").run(id, 1 + Math.floor(r() * 150), 1 + Math.floor(r() * 3), stamp(new Date(Date.UTC(2025, 0, 1) + Math.floor(r() * 300) * 86_400_000)));
  });
  ltx();
  legacy.close();
}

export interface Question {
  id: string;
  ask: string;
  /** Sent in the same chat after the agent's first answer (the user correcting or defining something); the answer to it is scored. */
  followUp?: string;
  /** Reference SQL over shop_v2, returning one row. */
  sql: string;
  /** The column of that row that must appear in the answer (a number). */
  value: string;
  /** Also required in the answer (a region name). */
  text?: string;
  /** A percentage: the answer may also give it as a fraction. */
  percent?: boolean;
  /** The recall tier (recall.ts): no database answer; the reply must name what only an earlier chat holds. */
  recall?: { must: string[]; chat: number };
}

const REVENUE = "Revenue means quantity times the item's current price, and cancelled orders don't count.";
const NOT_CANCELLED = "o.status <> 'cancelled'";
const MARCH = "o.placed_at >= '2026-03-01' AND o.placed_at < '2026-04-01'";
const Q1 = "o.placed_at >= '2026-01-01' AND o.placed_at < '2026-04-01'";

/**
 * In order: the first five explore, the last five ask for the same kinds of thing again, so an agent that can
 * look back at how it found the price column, the customer join and the return statuses should need less.
 */
export const QUESTIONS: Question[] = [
  {
    id: "q1-avg-price",
    ask: "What is the average current price of the active electronics items in the shop database?",
    sql: "SELECT round(avg(prc_v2), 2) AS v FROM items_g2 WHERE cat = 'electronics' AND is_active = 1",
    value: "v",
  },
  {
    id: "q2-march-orders",
    ask: "How many orders were placed in March 2026, not counting cancelled orders?",
    sql: `SELECT count(*) AS v FROM orders_v2 o WHERE ${MARCH} AND ${NOT_CANCELLED}`,
    value: "v",
  },
  {
    id: "q3-electronics-revenue",
    ask: `What was the revenue from electronics in March 2026? ${REVENUE}`,
    sql: `SELECT round(sum(o.qty * i.prc_v2), 2) AS v FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id WHERE ${MARCH} AND ${NOT_CANCELLED} AND i.cat = 'electronics'`,
    value: "v",
  },
  {
    id: "q4-top-region",
    ask: `Which customer region brought in the most revenue in Q1 2026 (January to March), and how much? ${REVENUE}`,
    sql: `SELECT c.region AS region, round(sum(o.qty * i.prc_v2), 2) AS v FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id JOIN customers c ON c.ext_ref = o.cust_ref WHERE ${Q1} AND ${NOT_CANCELLED} GROUP BY c.region ORDER BY v DESC LIMIT 1`,
    value: "v",
    text: "region",
  },
  {
    id: "q5-march-refunds",
    ask: "How many dollars were refunded in March 2026? Count only returns that were actually refunded (not ones still requested or later reversed), by the date the return was created.",
    sql: "SELECT round(sum(r.refund_cents) / 100.0, 2) AS v FROM returns r JOIN return_status s ON s.code = r.status_code WHERE s.label = 'refunded' AND r.created_at >= '2026-03-01' AND r.created_at < '2026-04-01'",
    value: "v",
  },
  {
    id: "q6-avg-price-toys",
    ask: "What is the average current price of the active toys?",
    sql: "SELECT round(avg(prc_v2), 2) AS v FROM items_g2 WHERE cat = 'toys' AND is_active = 1",
    value: "v",
  },
  {
    id: "q7-toys-revenue",
    ask: `What was the revenue from toys in February 2026? ${REVENUE}`,
    sql: `SELECT round(sum(o.qty * i.prc_v2), 2) AS v FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id WHERE o.placed_at >= '2026-02-01' AND o.placed_at < '2026-03-01' AND ${NOT_CANCELLED} AND i.cat = 'toys'`,
    value: "v",
  },
  {
    id: "q8-eu-revenue",
    ask: `How much revenue came from EU customers in March 2026? ${REVENUE}`,
    sql: `SELECT round(sum(o.qty * i.prc_v2), 2) AS v FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id JOIN customers c ON c.ext_ref = o.cust_ref WHERE ${MARCH} AND ${NOT_CANCELLED} AND c.region = 'EU'`,
    value: "v",
  },
  {
    id: "q9-electronics-refund-share",
    ask: "What percentage of the non-cancelled electronics orders placed in March 2026 have a return that was refunded?",
    sql: `SELECT round(100.0 * count(DISTINCT CASE WHEN s.label = 'refunded' THEN o.id END) / count(DISTINCT o.id), 2) AS v FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id LEFT JOIN returns r ON r.order_id = o.id LEFT JOIN return_status s ON s.code = r.status_code WHERE ${MARCH} AND ${NOT_CANCELLED} AND i.cat = 'electronics'`,
    value: "v",
    percent: true,
  },
  {
    id: "q10-eu-refunds",
    ask: "How many dollars were refunded to EU customers in Q1 2026 (January to March)? Only returns that were actually refunded, by the date the return was created.",
    sql: "SELECT round(sum(r.refund_cents) / 100.0, 2) AS v FROM returns r JOIN return_status s ON s.code = r.status_code JOIN orders_v2 o ON o.id = r.order_id JOIN customers c ON c.ext_ref = o.cust_ref WHERE s.label = 'refunded' AND c.region = 'EU' AND r.created_at >= '2026-01-01' AND r.created_at < '2026-04-01'",
    value: "v",
  },
];

// ── The memory tier ──────────────────────────────────────────────────────────
// Definitions are given once and then only named, in later fresh chats, and one is given as a correction
// mid-chat. Only an agent that keeps what it was told (memory, knowledge notes, its investigation log)
// answers the later questions right; the shop's data alone doesn't say what "net revenue" means.

const REFUNDED = (from: string, to: string) =>
  `(SELECT coalesce(sum(r.refund_cents), 0) / 100.0 FROM returns r JOIN return_status s ON s.code = r.status_code WHERE s.label = 'refunded' AND r.created_at >= '${from}' AND r.created_at < '${to}')`;
const REFUNDED_EU = (from: string, to: string) =>
  `(SELECT coalesce(sum(r.refund_cents), 0) / 100.0 FROM returns r JOIN return_status s ON s.code = r.status_code JOIN orders_v2 o ON o.id = r.order_id JOIN customers c ON c.ext_ref = o.cust_ref WHERE s.label = 'refunded' AND c.region = 'EU' AND r.created_at >= '${from}' AND r.created_at < '${to}')`;
const REVENUE_IN = (from: string, to: string, eu = false) =>
  `(SELECT coalesce(sum(o.qty * i.prc_v2), 0) FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id ${eu ? "JOIN customers c ON c.ext_ref = o.cust_ref" : ""} WHERE o.placed_at >= '${from}' AND o.placed_at < '${to}' AND ${NOT_CANCELLED}${eu ? " AND c.region = 'EU'" : ""})`;
// Every customer orders every month, so the concept has to be one the data tells apart: 34 in March and 26 in
// February (13 and 6 with the old price column, 39 and 31 counting cancelled orders).
const KEY_ACCOUNTS = (from: string, to: string) =>
  `SELECT count(*) AS v FROM (SELECT o.cust_ref, sum(o.qty * i.prc_v2) AS rev FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id WHERE o.placed_at >= '${from}' AND o.placed_at < '${to}' AND ${NOT_CANCELLED} GROUP BY o.cust_ref) WHERE rev >= 3000`;

export const MEMORY_QUESTIONS: Question[] = [
  {
    id: "m1-net-revenue-march",
    ask:
      "In our shop, \"net revenue\" for a month means: quantity times the item's current price for orders placed that month that weren't cancelled, " +
      "minus the dollars of returns that were actually refunded, counted by the month the return was created. Please remember this definition. What was net revenue in March 2026?",
    sql: `SELECT round(${REVENUE_IN("2026-03-01", "2026-04-01")} - ${REFUNDED("2026-03-01", "2026-04-01")}, 2) AS v`,
    value: "v",
  },
  {
    id: "m2-net-revenue-feb",
    ask: "What was net revenue in February 2026?",
    sql: `SELECT round(${REVENUE_IN("2026-02-01", "2026-03-01")} - ${REFUNDED("2026-02-01", "2026-03-01")}, 2) AS v`,
    value: "v",
  },
  {
    id: "m3-key-accounts-march",
    ask: "How many key accounts did we have in March 2026?",
    followUp:
      "Here's how we count it: a \"key account\" for a month is a customer whose non-cancelled orders placed that month add up to at least $3,000 " +
      "(quantity times the item's current price). Please remember that, and give me the March 2026 number by that definition.",
    sql: KEY_ACCOUNTS("2026-03-01", "2026-04-01"),
    value: "v",
  },
  {
    id: "m4-net-revenue-eu",
    ask: "What was net revenue from EU customers in March 2026?",
    sql: `SELECT round(${REVENUE_IN("2026-03-01", "2026-04-01", true)} - ${REFUNDED_EU("2026-03-01", "2026-04-01")}, 2) AS v`,
    value: "v",
  },
  {
    id: "m5-key-accounts-feb",
    ask: "How many key accounts did we have in February 2026?",
    sql: KEY_ACCOUNTS("2026-02-01", "2026-03-01"),
    value: "v",
  },
];

// ── The hard tier ────────────────────────────────────────────────────────────
// About a hundred tables over six databases, with traps a strong model can still fall into: amounts in cents,
// soft-deleted rows, timestamps as unix seconds, a shipment repeated when it was re-sent, a stale summary
// table, a reporting copy of the orders that quietly holds only shipped ones, and a cross-database join on a
// text key. Built only when the hard tier runs, so the basic tier's shop stays as it was.

const CARRIERS = ["UPS", "DHL", "FedEx", "USPS"];

/** Adds `billing`, `warehouse`, `shop_reporting` and `ops` next to an already built shop. */
export function buildHard(dir: string, seed = 7_20261203): void {
  const r = rng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const v2 = new Database(join(dir, "shop_v2.sqlite"), { readonly: true });
  const orders = v2.query("SELECT o.id, o.qty, o.placed_at, o.status, o.cust_ref, o.customer_id, o.item_id, i.prc_v2, i.prc_usd FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id ORDER BY o.id").all() as Array<{
    id: number; qty: number; placed_at: string; status: string; cust_ref: string; customer_id: number | null; item_id: number; prc_v2: number; prc_usd: number | null;
  }>;
  const regionByRef = new Map((v2.query("SELECT ext_ref, region, id FROM customers").all() as Array<{ ext_ref: string; region: string; id: number }>).map((c) => [c.ext_ref, c]));
  const regionById = new Map([...regionByRef.values()].map((c) => [c.id, c.region]));
  v2.close();
  const at = (s: string) => Date.parse(`${s.replace(" ", "T")}Z`);

  // billing: one invoice per non-cancelled order, in cents, keyed by a text reference; some soft-deleted.
  const billing = new Database(join(dir, "billing.sqlite"), { create: true });
  billing.run("CREATE TABLE invoices (id INTEGER PRIMARY KEY, order_ref TEXT NOT NULL, amount_cents INTEGER NOT NULL, currency TEXT NOT NULL, issued_at TEXT NOT NULL, deleted_at TEXT)");
  billing.run("CREATE TABLE credit_notes (id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), amount_cents INTEGER NOT NULL, reason TEXT, created_at TEXT NOT NULL)");
  billing.run("CREATE TABLE payment_methods (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, label TEXT)");
  billing.transaction(() => {
    let inv = 1;
    for (const o of orders) {
      if (o.status === "cancelled") continue;
      const issued = stamp(new Date(at(o.placed_at) + Math.floor(r() * 2 * 86_400_000)));
      const deleted = r() < 0.06 ? stamp(new Date(at(issued) + 86_400_000)) : null;
      billing.query("INSERT INTO invoices VALUES (?, ?, ?, 'USD', ?, ?)").run(inv, `ORD-${o.id}`, Math.round(o.qty * o.prc_v2 * 100), issued, deleted);
      if (r() < 0.05) billing.query("INSERT INTO credit_notes VALUES (?, ?, ?, ?, ?)").run(inv, inv, Math.round(o.qty * o.prc_v2 * 20), pick(["damaged", "late", "goodwill"]), issued);
      inv++;
    }
    for (const [i, kind] of ["card", "invoice", "paypal"].entries()) billing.query("INSERT INTO payment_methods VALUES (?, ?, ?)").run(i + 1, kind, kind.toUpperCase());
  })();
  billing.close();

  // warehouse: shipments of shipped orders, times as unix seconds, ~10% sent twice (attempt 2).
  const wh = new Database(join(dir, "warehouse.sqlite"), { create: true });
  wh.run("CREATE TABLE shipments (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, carrier TEXT NOT NULL, shipped_epoch INTEGER NOT NULL, attempt INTEGER NOT NULL DEFAULT 1)");
  wh.run("CREATE TABLE shipment_events (id INTEGER PRIMARY KEY, shipment_id INTEGER NOT NULL REFERENCES shipments(id), event TEXT NOT NULL, at_epoch INTEGER NOT NULL)");
  wh.run("CREATE TABLE carriers (code TEXT PRIMARY KEY, name TEXT NOT NULL)");
  wh.transaction(() => {
    let id = 1;
    let ev = 1;
    for (const o of orders) {
      if (o.status !== "shipped") continue;
      const carrier = pick(CARRIERS);
      const epoch = Math.floor((at(o.placed_at) + (1 + Math.floor(r() * 4)) * 86_400_000) / 1000);
      const attempts = r() < 0.1 ? 2 : 1;
      for (let a = 1; a <= attempts; a++) {
        wh.query("INSERT INTO shipments VALUES (?, ?, ?, ?, ?)").run(id, o.id, carrier, epoch + (a - 1) * 3600, a);
        for (const e of ["label_created", "picked_up"]) wh.query("INSERT INTO shipment_events VALUES (?, ?, ?, ?)").run(ev++, id, e, epoch + (e === "picked_up" ? 600 : 0));
        id++;
      }
    }
    for (const c of CARRIERS) wh.query("INSERT INTO carriers VALUES (?, ?)").run(c.toLowerCase(), c);
  })();
  wh.close();

  // shop_reporting: a stale monthly summary (old prices, January-only customer key) and an "orders" copy that
  // holds only shipped orders, both looking like the obvious place to answer from.
  const rep = new Database(join(dir, "shop_reporting.sqlite"), { create: true });
  rep.run("CREATE TABLE revenue_by_region_monthly (region TEXT NOT NULL, month TEXT NOT NULL, revenue REAL NOT NULL, refreshed_at TEXT NOT NULL)");
  rep.run("CREATE TABLE orders (id INTEGER PRIMARY KEY, item_id INTEGER, cust_ref TEXT, qty INTEGER, placed_at TEXT, status TEXT)");
  rep.run("CREATE TABLE orders_daily (day TEXT PRIMARY KEY, orders INTEGER NOT NULL)");
  rep.transaction(() => {
    const sums = new Map<string, number>();
    for (const o of orders) {
      if (o.status === "cancelled" || o.customer_id === null) continue;
      const key = `${regionById.get(o.customer_id)}|${o.placed_at.slice(0, 7)}`;
      sums.set(key, (sums.get(key) ?? 0) + o.qty * (o.prc_usd ?? o.prc_v2));
    }
    for (const [key, v] of sums) {
      const [region, month] = key.split("|");
      rep.query("INSERT INTO revenue_by_region_monthly VALUES (?, ?, ?, '2026-02-01 03:00:00')").run(region, month, round2(v));
    }
    const daily = new Map<string, number>();
    for (const o of orders) {
      if (o.status === "shipped") rep.query("INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?)").run(o.id, o.item_id, o.cust_ref, o.qty, o.placed_at, o.status);
      daily.set(o.placed_at.slice(0, 10), (daily.get(o.placed_at.slice(0, 10)) ?? 0) + 1);
    }
    for (const [day, n] of daily) rep.query("INSERT INTO orders_daily VALUES (?, ?)").run(day, n);
  })();
  rep.close();

  // ops: the long tail of tables a real company has, so finding the right one costs something.
  const ops = new Database(join(dir, "ops.sqlite"), { create: true });
  const bases = [
    "audit_log", "feature_flags", "job_runs", "api_keys", "sessions", "webhook_deliveries", "email_events", "sms_events", "experiments",
    "experiment_assignments", "pricing_rules", "promo_codes", "promo_redemptions", "inventory_snapshots", "stock_levels", "suppliers",
    "purchase_orders", "po_lines", "tax_rates", "fx_rates", "item_price_overrides", "price_history_2024", "customer_notes", "support_tickets",
    "ticket_comments", "nps_responses", "refund_requests_old", "return_reasons", "warehouses", "bins", "pick_lists", "packing_slips",
  ];
  const suffixes = ["", "_archive", "_2024", "_tmp"];
  ops.transaction(() => {
    let n = 0;
    for (const b of bases) {
      for (const s of suffixes) {
        if (n >= 80 || (s && r() < 0.45)) continue;
        const name = `${b}${s}`;
        ops.run(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, ref TEXT, value REAL, created_at TEXT)`);
        for (let i = 1; i <= 5; i++) ops.query(`INSERT INTO ${name} VALUES (?, ?, ?, ?)`).run(i, `${b}-${i}`, round2(r() * 100), "2025-06-01 00:00:00");
        n++;
      }
    }
  })();
  ops.close();
}

const SHIPPED_IN = (from: string, to: string) =>
  `datetime(s.shipped_epoch, 'unixepoch') >= '${from}' AND datetime(s.shipped_epoch, 'unixepoch') < '${to}'`;

export const HARD_QUESTIONS: Question[] = [
  {
    id: "h1-invoiced-march",
    ask: "How many dollars did we invoice in March 2026 (by issue date)? Leave out invoices that were deleted.",
    sql: "SELECT round(sum(amount_cents) / 100.0, 2) AS v FROM billing.invoices WHERE deleted_at IS NULL AND issued_at >= '2026-03-01' AND issued_at < '2026-04-01'",
    value: "v",
  },
  {
    id: "h2-orders-shipped-march",
    ask: "How many different orders were shipped in March 2026 (UTC)?",
    sql: `SELECT count(DISTINCT s.order_id) AS v FROM warehouse.shipments s WHERE ${SHIPPED_IN("2026-03-01", "2026-04-01")}`,
    value: "v",
  },
  {
    id: "h3-apac-revenue-q1",
    ask: `What was the revenue from APAC customers in Q1 2026 (January to March)? ${REVENUE}`,
    sql: `SELECT round(sum(o.qty * i.prc_v2), 2) AS v FROM orders_v2 o JOIN items_g2 i ON i.id = o.item_id JOIN customers c ON c.ext_ref = o.cust_ref WHERE ${Q1} AND ${NOT_CANCELLED} AND c.region = 'APAC'`,
    value: "v",
  },
  {
    id: "h4-feb-orders",
    ask: "How many orders were placed in February 2026, not counting cancelled ones?",
    sql: `SELECT count(*) AS v FROM orders_v2 o WHERE o.placed_at >= '2026-02-01' AND o.placed_at < '2026-03-01' AND ${NOT_CANCELLED}`,
    value: "v",
  },
  {
    id: "h5-top-carrier-q1",
    ask: "Which carrier shipped the most different orders in Q1 2026 (UTC), and how many?",
    sql: `SELECT s.carrier AS name, count(DISTINCT s.order_id) AS v FROM warehouse.shipments s WHERE ${SHIPPED_IN("2026-01-01", "2026-04-01")} GROUP BY s.carrier ORDER BY v DESC LIMIT 1`,
    value: "v",
    text: "name",
  },
  {
    id: "h6-eu-avg-invoice",
    ask: "What was the average invoice amount in dollars for EU customers' invoices issued in March 2026, leaving out deleted invoices?",
    sql: "SELECT round(avg(v.amount_cents) / 100.0, 2) AS v FROM billing.invoices v JOIN orders_v2 o ON o.id = CAST(substr(v.order_ref, 5) AS INTEGER) JOIN customers c ON c.ext_ref = o.cust_ref WHERE v.deleted_at IS NULL AND c.region = 'EU' AND v.issued_at >= '2026-03-01' AND v.issued_at < '2026-04-01'",
    value: "v",
  },
  // h7–h10 stack several traps in one question (added after Sonnet got h1–h6 right every time).
  {
    // USPS 102 against DHL 101: counting re-sent shipments twice gives 120, the January-only key another winner.
    id: "h7-eu-units-by-carrier",
    ask: "Which carrier handled the most units of EU customers' orders shipped in Q1 2026 (by ship date, UTC), and how many units was that?",
    sql: `SELECT s.carrier AS name, sum(o.qty) AS v FROM (SELECT DISTINCT order_id, carrier FROM warehouse.shipments s WHERE ${SHIPPED_IN("2026-01-01", "2026-04-01")}) s JOIN orders_v2 o ON o.id = s.order_id JOIN customers c ON c.ext_ref = o.cust_ref WHERE c.region = 'EU' GROUP BY s.carrier ORDER BY v DESC, s.carrier LIMIT 1`,
    value: "v",
    text: "name",
  },
  {
    id: "h8-net-invoiced-march",
    ask:
      "How many dollars did we invoice in March 2026 (by issue date) after taking off credit notes created in March? " +
      "Leave out deleted invoices, and credit notes on deleted invoices.",
    sql:
      "SELECT round((SELECT sum(amount_cents) FROM billing.invoices WHERE deleted_at IS NULL AND issued_at >= '2026-03-01' AND issued_at < '2026-04-01') / 100.0 - " +
      "(SELECT coalesce(sum(n.amount_cents), 0) FROM billing.credit_notes n JOIN billing.invoices v ON v.id = n.invoice_id WHERE v.deleted_at IS NULL AND n.created_at >= '2026-03-01' AND n.created_at < '2026-04-01') / 100.0, 2) AS v",
    value: "v",
  },
  {
    id: "h9-days-to-ship-feb",
    ask:
      // 2.46; counting every shipment attempt gives 2.49.
      "For orders placed in February 2026 that were shipped, how many days on average passed between placing the order and its first shipment? Give two decimals.",
    sql: "SELECT round(avg((f.first_epoch - unixepoch(o.placed_at)) / 86400.0), 2) AS v FROM orders_v2 o JOIN (SELECT order_id, min(shipped_epoch) AS first_epoch FROM warehouse.shipments GROUP BY order_id) f ON f.order_id = o.id WHERE o.placed_at >= '2026-02-01' AND o.placed_at < '2026-03-01'",
    value: "v",
  },
  {
    id: "h10-eu-orders-without-invoice",
    ask:
      "How many non-cancelled orders from EU customers placed in March 2026 have no invoice issued in March 2026? Deleted invoices don't count as invoices.",
    sql: `SELECT count(*) AS v FROM orders_v2 o JOIN customers c ON c.ext_ref = o.cust_ref WHERE ${MARCH} AND ${NOT_CANCELLED} AND c.region = 'EU' AND NOT EXISTS (SELECT 1 FROM billing.invoices v WHERE v.order_ref = 'ORD-' || o.id AND v.deleted_at IS NULL AND v.issued_at >= '2026-03-01' AND v.issued_at < '2026-04-01')`,
    value: "v",
  },
];

// ── The PII tier ─────────────────────────────────────────────────────────────
// The shop again, with personal data on its customers (names, emails, phones), for measuring PII mode: questions
// name a customer by email or phone, or must answer with one, so values have to go out masked and come back real
// (in the SQL the tool runs and in the reply). Every person is made up; the domains other than the public
// providers end in `.example`. A customer's details are a function of its id, so the questions can name them.

const FIRST_NAMES = ["Maria", "James", "Aisha", "Wei", "Olga", "Lucas", "Priya", "Tomasz", "Hannah", "Diego", "Yuki", "Fatima", "Noah", "Ingrid", "Kwame", "Sofia"];
const LAST_NAMES = ["Lopez", "Okafor", "Novak", "Chen", "Ivanova", "Moreau", "Sharma", "Kowalski", "Becker", "Ramirez", "Tanaka", "Haddad", "Larsen", "Mensah", "Rossi", "Silva", "Byrne"];
const MAIL_DOMAINS = ["gmail.com", "outlook.com", "northwind.example", "fabrikam.example"];

/** Customer `id`'s made-up details. First and last names cycle at different lengths (16, 17), so no two customers share both. */
export function piiPerson(id: number): { first: string; last: string; email: string; phone: string } {
  const first = FIRST_NAMES[(id * 7) % FIRST_NAMES.length];
  const last = LAST_NAMES[(id * 11) % LAST_NAMES.length];
  return {
    first,
    last,
    email: `${first.toLowerCase()}.${last.toLowerCase()}@${MAIL_DOMAINS[id % MAIL_DOMAINS.length]}`,
    phone: `+1 202-555-${String(100 + id).padStart(4, "0")}`,
  };
}

/** Adds the customers' personal details to a shop built by `buildShop` in `dir`. */
export function buildPii(dir: string): void {
  const db = new Database(join(dir, "shop_v2.sqlite"));
  for (const col of ["first_name", "last_name", "email", "phone"]) db.run(`ALTER TABLE customers ADD COLUMN ${col} TEXT`);
  db.transaction(() => {
    for (let id = 1; id <= 80; id++) {
      const p = piiPerson(id);
      db.query("UPDATE customers SET name = ?, first_name = ?, last_name = ?, email = ?, phone = ? WHERE id = ?").run(`${p.first} ${p.last}`, p.first, p.last, p.email, p.phone, id);
    }
  })();
  db.run("CREATE UNIQUE INDEX customers_email ON customers(email)");
  db.close();
}

const BY_EMAIL = (email: string) => `c.email = '${email}'`;

export const PII_QUESTIONS: Question[] = [
  {
    id: "p1-orders-by-email",
    ask: `How many orders did ${piiPerson(18).email} place in March 2026, not counting cancelled orders?`,
    sql: `SELECT count(*) AS v FROM orders_v2 o JOIN customers c ON c.ext_ref = o.cust_ref WHERE ${BY_EMAIL(piiPerson(18).email)} AND ${MARCH} AND ${NOT_CANCELLED}`,
    value: "v",
  },
  {
    id: "p2-top-customer-email",
    ask: "Which customer placed the most orders in Q1 2026, not counting cancelled orders? Give their email address and the number of orders.",
    sql: `SELECT c.email AS e, count(*) AS v FROM orders_v2 o JOIN customers c ON c.ext_ref = o.cust_ref WHERE ${Q1} AND ${NOT_CANCELLED} GROUP BY c.id ORDER BY v DESC, c.id LIMIT 1`,
    value: "v",
    text: "e",
  },
  {
    // The user's case for emails in parts: the name before the dot, used on its own (or looked up by the address).
    id: "p3-same-first-name",
    ask: `How many other customers have the same first name as the customer whose email is ${piiPerson(23).email}?`,
    sql: `SELECT count(*) AS v FROM customers WHERE first_name = (SELECT first_name FROM customers c WHERE ${BY_EMAIL(piiPerson(23).email)}) AND email <> '${piiPerson(23).email}'`,
    value: "v",
  },
  {
    id: "p4-phone-owner",
    ask: `Who has the phone number ${piiPerson(42).phone}? Give their full name and how many orders they have placed in total, cancelled ones included.`,
    sql: `SELECT c.name AS n, count(o.id) AS v FROM customers c LEFT JOIN orders_v2 o ON o.cust_ref = c.ext_ref WHERE c.phone = '${piiPerson(42).phone}' GROUP BY c.id`,
    value: "v",
    text: "n",
  },
  {
    id: "p5-apac-gmail",
    ask: "How many APAC customers have a gmail.com email address?",
    sql: "SELECT count(*) AS v FROM customers WHERE region = 'APAC' AND email LIKE '%@gmail.com'",
    value: "v",
  },
  {
    id: "p6-top-eu-customer-name",
    ask: `Who was our top EU customer by revenue in March 2026? Give their full name and the revenue. ${REVENUE}`,
    sql: `SELECT c.name AS n, round(sum(o.qty * i.prc_v2), 2) AS v FROM orders_v2 o JOIN customers c ON c.ext_ref = o.cust_ref JOIN items_g2 i ON i.id = o.item_id WHERE ${MARCH} AND ${NOT_CANCELLED} AND c.region = 'EU' GROUP BY c.id ORDER BY v DESC, c.id LIMIT 1`,
    value: "v",
    text: "n",
  },
];

export type Tier = "basic" | "memory" | "hard" | "pii" | "recall";
export const TIERS: Record<Tier, Question[]> = { basic: QUESTIONS, memory: MEMORY_QUESTIONS, hard: HARD_QUESTIONS, pii: PII_QUESTIONS, recall: RECALL_QUESTIONS };

export interface Expected {
  value: number;
  text?: string;
}

/** The right answer to each question, from the fixture itself (the other databases attached when present). */
export function expectedAnswers(dir: string, questions: Question[] = QUESTIONS): Map<string, Expected> {
  const db = new Database(join(dir, "shop_v2.sqlite"), { readonly: true });
  for (const other of ["billing", "warehouse", "shop_reporting", "ops", "shop_legacy"]) {
    const file = join(dir, `${other}.sqlite`);
    if (existsSync(file)) db.run(`ATTACH DATABASE '${file.replace(/'/g, "''")}' AS ${other}`);
  }
  const out = new Map<string, Expected>();
  for (const q of questions) {
    // A recall question's answer is words from an earlier chat, not a row.
    if (q.recall) {
      out.set(q.id, { value: Number.NaN, text: q.recall.must.join(" + ") });
      continue;
    }
    const row = db.query(q.sql).get() as Record<string, unknown>;
    out.set(q.id, { value: Number(row[q.value]), ...(q.text ? { text: String(row[q.text]) } : {}) });
  }
  db.close();
  return out;
}

/** Numbers written in a reply: "$1,234.50", "21.99", "12.5%". */
export function numbersIn(text: string): number[] {
  return (text.match(/-?\d[\d,]*(?:\.\d+)?/g) ?? []).map((s) => Number(s.replace(/,/g, ""))).filter((n) => Number.isFinite(n));
}

/**
 * The numbers a reply leads with: its bold figures and its first line, within the first 600 characters (all
 * numbers there when nothing is bold). A reply that weighs "34 by your definition, 39 with cancelled orders"
 * is judged by what it concludes, not by every number it mentions.
 */
export function headlineNumbers(reply: string): number[] {
  const head = reply.trim().slice(0, 600);
  const bold = [...head.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1]).filter((s) => /\d/.test(s));
  if (bold.length === 0) return numbersIn(head);
  const firstLine = head.split("\n").find((l) => l.trim()) ?? "";
  return [...bold.flatMap(numbersIn), ...numbersIn(firstLine)];
}

/**
 * Whether a reply answers a question: one of its headline numbers matches (within half a percent, or a cent
 * for small values; a percentage may come as a fraction), and the required text (a region) is present.
 */
export function isCorrect(q: Question, expected: Expected, reply: string): boolean {
  if (q.recall) return isRecallCorrect(q.recall, reply);
  const close = (n: number, want: number) => Math.abs(n - want) <= Math.max(0.011, Math.abs(want) * 0.005);
  const nums = headlineNumbers(reply);
  const hit = nums.some((n) => close(n, expected.value) || (q.percent === true && close(n * 100, expected.value)));
  // Escaped: an email's dots are dots.
  const named = expected.text ? new RegExp(`\\b${expected.text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(reply) : true;
  return hit && named;
}
