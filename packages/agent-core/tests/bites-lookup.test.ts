import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BiteLookupResult, BitesListResponse, Bite } from "@rye/shared";
import { DATA_DIR, getSettings, type Settings } from "../src/config.js";
import type { DbConnection } from "../src/db/connections.js";
import { QueryTimeoutError, mysqlExecute, postgresStatements, type QueryOptions, type Row, type SqlDriver } from "../src/db/drivers.js";
import { fixtureDriver } from "../src/db/fixture-driver.js";
import { bitesRoutes } from "../src/bites/routes.js";
import { BitesService } from "../src/bites/service.js";
import { BiteStore, SCHEMA_VERSION } from "../src/bites/store.js";
import { CACHE_MS, MAX_PER_MINUTE_PER_CONNECTION } from "../src/bites/lookup.js";
import { bindTemplate, placeholderProblem, templateProblem, wrapLookup } from "../src/bites/template.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "rye-bites-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const base = getSettings();
const SETTINGS: Settings = {
  ...base,
  databases: {
    shop: { type: "postgres", host: "pg.example", database: "shop" },
    legacy: { type: "mysql", host: "my.example", database: "app" },
  },
  mysql: { host: "localhost", port: 3306, user: "root", password: "", database: "" },
  environments: {
    qa: { name: "QA", databases: { shop: { host: "pg-qa.example", database: "shop_qa" } } },
    bare: { name: "Bare", databases: { other: { type: "postgres", host: "x", database: "x" } } },
  },
};

interface Call {
  conn: DbConnection;
  sql: string;
  database?: string;
  options?: QueryOptions;
}

/** A driver that records every call and answers with `answer`. */
function recorder(answer: (call: Call) => Row[] | Promise<Row[]> = () => [{ order_no: "ORD-AB123456", status: "shipped" }]) {
  const calls: Call[] = [];
  const driver: SqlDriver = {
    query: async (conn, sql, database, options) => {
      const call = { conn, sql, database, options };
      calls.push(call);
      return answer(call);
    },
    tables: async () => [],
    describe: async () => null,
    databases: async () => [],
    ping: async () => {},
  };
  return { calls, driver };
}

const ORDER_BITE = {
  name: "Order number",
  description: "An order in the shop.",
  recognizer: { kind: "shape", prefixes: ["ORD-"], parts: [{ chars: "upper", min: 2, max: 2 }, { chars: "digit", min: 6, max: 6 }] },
  columns: [{ connection: "shop", database: "shop", table: "orders", column: "order_no" }],
  lookups: [{ connection: "shop", sql: "SELECT order_no, status FROM orders WHERE order_no = :value", fields: [{ column: "status", label: "Status" }] }],
};

function setup(answer?: (call: Call) => Row[] | Promise<Row[]>, options: { now?: () => number } = {}) {
  const dir = tempDir();
  const dbPath = join(dir, "bites.db");
  const rec = recorder(answer);
  const logs: string[] = [];
  const service = new BitesService({ dbPath, settings: () => SETTINGS, driver: () => rec.driver, procEnv: {}, now: options.now, log: (l) => logs.push(l) });
  const app = bitesRoutes(() => service);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = { "Content-Type": "application/json" }, init: RequestInit = {}) =>
    app.request(`http://local${path}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }), ...init });
  return { dir, dbPath, service, app, call, logs, ...rec };
}

// ── The template ─────────────────────────────────────────────────────────────

describe("lookup templates", () => {
  test(":value becomes $1 or ?, also when used twice, never inside a literal or comment", () => {
    const sql = "SELECT * FROM t WHERE a = :value OR b = :value AND c = ':value' -- :value\n AND d::text = 'x' /* :value */";
    expect(bindTemplate(sql, "dollar", "V")).toEqual({
      sql: "SELECT * FROM t WHERE a = $1 OR b = $1 AND c = ':value' -- :value\n AND d::text = 'x' /* :value */",
      params: ["V"],
    });
    expect(bindTemplate(sql, "question", "V")).toEqual({
      sql: "SELECT * FROM t WHERE a = ? OR b = ? AND c = ':value' -- :value\n AND d::text = 'x' /* :value */",
      params: ["V", "V"],
    });
    // Quoted identifiers and dollar-quoted strings are skipped too.
    expect(bindTemplate(`SELECT ":value" FROM t WHERE x = $tag$ :value $tag$ AND y = :value`, "dollar", "V").sql).toBe(`SELECT ":value" FROM t WHERE x = $tag$ :value $tag$ AND y = $1`);
  });

  test("refused: a write, two statements, no placeholder, another placeholder, ? and $1, :value in a literal", () => {
    expect(templateProblem("postgres", "DELETE FROM orders WHERE order_no = :value")).toMatch(/SELECT/);
    expect(templateProblem("postgres", "SELECT 1 WHERE x = :value; DROP TABLE orders")).toBeTruthy();
    expect(templateProblem("mysql", "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x WHERE a = :value")).toBeTruthy();
    expect(templateProblem("postgres", "SELECT * FROM orders")).toMatch(/:value/);
    expect(placeholderProblem("SELECT * FROM t WHERE a = :value AND b = :other")).toMatch(/:other/);
    expect(placeholderProblem("SELECT * FROM t WHERE a = ?")).toMatch(/\?/);
    expect(placeholderProblem("SELECT * FROM t WHERE a = $1")).toMatch(/\$1/);
    expect(placeholderProblem("SELECT * FROM t WHERE a = ':value'")).toMatch(/string literal/);
    expect(templateProblem("postgres", "SELECT * FROM t WHERE a = :value;")).toBeNull();
    expect(templateProblem("postgres", "select a::text from t where a = :value")).toBeNull();
  });

  test("wrapped as a subquery with LIMIT 6, a trailing comment kept from eating the close", () => {
    expect(wrapLookup("SELECT 1 -- note")).toBe("SELECT * FROM (\nSELECT 1 -- note\n) AS bite_lookup LIMIT 6");
  });
});

// ── The lookup path ──────────────────────────────────────────────────────────

describe("POST /bites/lookup", () => {
  test("the value only ever travels as a parameter, even with ' and ;", async () => {
    const t = setup(() => []);
    const bite = await (await t.call("POST", "/", { ...ORDER_BITE, recognizer: { kind: "regex", pattern: "ORD-[A-Z';]{2}[0-9]{6}" } })).json() as Bite;
    const value = "ORD-';123456";
    const res = await t.call("POST", "/lookup", { bite: bite.id, value });
    expect(res.status).toBe(200);
    expect(t.calls).toHaveLength(1);
    const [c] = t.calls;
    expect(c.sql).toBe("SELECT * FROM (\nSELECT order_no, status FROM orders WHERE order_no = $1\n) AS bite_lookup LIMIT 6");
    expect(c.sql).not.toContain(value);
    expect(c.options).toEqual({ params: [value], timeoutMs: 5000 });
    // Values are never logged.
    expect(t.logs.join("\n")).not.toContain(value);
    expect(t.logs.join("\n")).toContain('lookup "order-number" #1 on shop: nothing');
  });

  test("an answer: rows, fields clipped at 500, more than five, the connection's default database", async () => {
    const t = setup(() => Array.from({ length: 6 }, (_, i) => ({ order_no: `ORD-AB12345${i}`, note: "x".repeat(900), big: 10n ** 20n, at: new Date(0) as unknown as string, n: i })));
    const bite = await (await t.call("POST", "/", ORDER_BITE)).json() as Bite;
    const res = (await (await t.call("POST", "/lookup", { bite: bite.id, value: "ORD-AB123456" })).json()) as BiteLookupResult;
    expect(res).toMatchObject({ lookup: 0, connection: "shop", database: "shop", columns: ["order_no", "note", "big", "at", "n"], more: true });
    expect(res.rows).toHaveLength(5);
    expect((res.rows[0].note as string).length).toBe(500);
    expect(res.rows[0].big).toBe("100000000000000000000");
    expect(res.rows[0].n).toBe(0);
  });

  test("refused values: not the bite's shape, too long, not a string; unknown bites", async () => {
    const t = setup();
    const bite = await (await t.call("POST", "/", ORDER_BITE)).json() as Bite;
    for (const value of ["ORD-AB1234567", "ORD-AB123456' OR 1=1 --", "x".repeat(201), 42, ""]) {
      const res = await t.call("POST", "/lookup", { bite: bite.id, value });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("refused");
    }
    expect((await t.call("POST", "/lookup", { bite: 999, value: "ORD-AB123456" })).status).toBe(404);
    expect(t.calls).toHaveLength(0);
  });

  test("the environment picks the connection; a missing one says so", async () => {
    const t = setup();
    const bite = await (await t.call("POST", "/", ORDER_BITE)).json() as Bite;
    await t.call("POST", "/lookup", { bite: bite.id, value: "ORD-AB123456", env: "default" });
    await t.call("POST", "/lookup", { bite: bite.id, value: "ORD-AB123456", env: "qa" });
    expect(t.calls.map((c) => [c.conn.host, c.conn.database])).toEqual([["pg.example", "shop"], ["pg-qa.example", "shop_qa"]]);
    // "bare" has no "shop" (environments add to the base, so make one that doesn't have it).
    const lonely = new BitesService({
      dbPath: t.dbPath,
      settings: () => ({ ...SETTINGS, databases: {}, environments: {} }),
      driver: () => t.driver,
      procEnv: {},
      log: () => {},
    });
    const missing = await lonely.lookup({ bite: bite.id, value: "ORD-AB123456" });
    expect(missing).toEqual({ ok: false, status: 409, error: { error: 'This environment has no connection named "shop".', code: "no_connection", connections: ["shop"] } });
    lonely.close();
  });

  test("lookups in order, the first with a row wins; a MySQL lookup binds ? per use", async () => {
    const t = setup((c) => (c.conn.name === "legacy" ? [{ id: 1 }] : []));
    const bite = await (
      await t.call("POST", "/", {
        ...ORDER_BITE,
        lookups: [ORDER_BITE.lookups[0], { connection: "legacy", database: "archive", sql: "SELECT id FROM old_orders WHERE a = :value OR b = :value" }],
      })
    ).json() as Bite;
    const res = (await (await t.call("POST", "/lookup", { bite: bite.id, value: "ORD-AB123456" })).json()) as BiteLookupResult;
    expect(res).toMatchObject({ lookup: 1, connection: "legacy", database: "archive", rows: [{ id: 1 }] });
    expect(t.calls[1].sql).toBe("SELECT * FROM (\nSELECT id FROM old_orders WHERE a = ? OR b = ?\n) AS bite_lookup LIMIT 6");
    expect(t.calls[1].options?.params).toEqual(["ORD-AB123456", "ORD-AB123456"]);
    expect(t.calls[1].database).toBe("archive");
    // Only one lookup when asked.
    await t.call("POST", "/lookup", { bite: bite.id, value: "ORD-CD000001", lookup: 1 });
    expect(t.calls.slice(2).map((c) => c.conn.name)).toEqual(["legacy"]);
  });

  test("the timeout: the lookup's own, and a QueryTimeoutError is a timeout", async () => {
    const t = setup(() => {
      throw new QueryTimeoutError(1500, true, "");
    });
    const bite = await (await t.call("POST", "/", { ...ORDER_BITE, lookups: [{ ...ORDER_BITE.lookups[0], timeoutMs: 1500 }] })).json() as Bite;
    const res = await t.call("POST", "/lookup", { bite: bite.id, value: "ORD-AB123456" });
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: "shop didn't answer within 1.5 s.", code: "timeout", connection: "shop", timeoutMs: 1500 });
    expect(t.calls[0].options?.timeoutMs).toBe(1500);
  });

  test("the cache: a minute per environment and value, cleared by an edit; in-flight requests shared", async () => {
    let now = 1_000_000;
    let release!: () => void;
    let gate = new Promise<void>((r) => (release = r));
    const t = setup(async () => {
      await gate;
      return [{ status: "shipped" }];
    }, { now: () => now });
    const bite = await (await t.call("POST", "/", ORDER_BITE)).json() as Bite;
    const ask = (body: object = {}) => t.service.lookup({ bite: bite.id, value: "ORD-AB123456", ...body });
    const [a, b] = [ask(), ask()];
    release();
    expect((await a).ok && (await b).ok).toBe(true);
    expect(t.calls).toHaveLength(1);
    const cached = await ask();
    expect(cached.ok && cached.result.cached).toBe(true);
    expect(t.calls).toHaveLength(1);
    await ask({ env: "qa" });
    expect(t.calls).toHaveLength(2);
    now += CACHE_MS + 1;
    await ask();
    expect(t.calls).toHaveLength(3);
    await t.call("PATCH", `/${bite.id}`, { description: "Changed." });
    await ask();
    expect(t.calls).toHaveLength(4);
    // The editor's Try never uses the cache.
    gate = Promise.resolve();
    await t.service.tryLookup(String(bite.id), { lookup: ORDER_BITE.lookups[0], value: "ORD-AB123456" });
    await t.service.tryLookup(String(bite.id), { lookup: ORDER_BITE.lookups[0], value: "ORD-AB123456" });
    expect(t.calls).toHaveLength(6);
  });

  test("limits: 4 running and 60 a minute per connection", async () => {
    let now = 5_000_000;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup(async () => {
      await gate;
      return [];
    }, { now: () => now });
    const bite = await (await t.call("POST", "/", ORDER_BITE)).json() as Bite;
    const value = (i: number) => `ORD-AB${String(100000 + i)}`;
    const running = [0, 1, 2, 3].map((i) => t.service.lookup({ bite: bite.id, value: value(i) }));
    const fifth = await t.service.lookup({ bite: bite.id, value: value(4) });
    expect(fifth).toMatchObject({ ok: false, status: 429, error: { code: "busy" } });
    release();
    await Promise.all(running);
    for (let i = 10; i < 10 + MAX_PER_MINUTE_PER_CONNECTION - 4; i++) expect((await t.service.lookup({ bite: bite.id, value: value(i) })).ok).toBe(true);
    expect(await t.service.lookup({ bite: bite.id, value: value(500) })).toMatchObject({ ok: false, error: { code: "busy" } });
    now += 60_001;
    expect((await t.service.lookup({ bite: bite.id, value: value(501) })).ok).toBe(true);
  });

  test("a request the browser gave up on answers at once", async () => {
    const t = setup(() => new Promise<Row[]>(() => {}));
    const bite = await (await t.call("POST", "/", ORDER_BITE)).json() as Bite;
    const controller = new AbortController();
    const pending = t.call("POST", "/lookup", { bite: bite.id, value: "ORD-AB123456" }, undefined, { signal: controller.signal });
    await Bun.sleep(5);
    controller.abort();
    expect((await pending).status).toBe(499);
  });

  test("nothing is written but bites.db, and no model or store is touched", async () => {
    const t = setup();
    const before = existsSync(DATA_DIR) ? readdirSync(DATA_DIR).sort() : [];
    const bite = await (await t.call("POST", "/", ORDER_BITE)).json() as Bite;
    for (let i = 0; i < 3; i++) await t.call("POST", "/lookup", { bite: bite.id, value: "ORD-AB123456", env: i ? "qa" : null });
    await t.service.tryLookup("new", { recognizer: ORDER_BITE.recognizer, lookup: ORDER_BITE.lookups[0], value: "ORD-AB123456" });
    expect(readdirSync(t.dir).filter((f) => !f.startsWith("bites.db"))).toEqual([]);
    const after = existsSync(DATA_DIR) ? readdirSync(DATA_DIR).sort() : [];
    expect(after).toEqual(before);
    for (const f of ["history.db", "relations.db", "pii-vault.db", "sessions"]) expect(after.includes(f) && !before.includes(f)).toBe(false);
  });
});

// ── The routes ───────────────────────────────────────────────────────────────

describe("/bites/ routes", () => {
  test("an unused Rye answers empty and creates nothing", async () => {
    const t = setup();
    const list = (await (await t.call("GET", "/?env=qa")).json()) as BitesListResponse;
    expect(list).toEqual({
      bites: [],
      definitionsVersion: 0,
      env: "qa",
      connections: [
        { name: "shop", engine: "postgres", database: "shop_qa" },
        { name: "legacy", engine: "mysql", database: "app" },
      ],
    });
    expect((await t.call("POST", "/lookup", { bite: 1, value: "ORD-AB123456" })).status).toBe(404);
    expect((await t.call("PATCH", "/1", { name: "x" })).status).toBe(404);
    expect((await t.call("DELETE", "/1")).status).toBe(404);
    expect((await t.call("POST", "/test", { recognizer: ORDER_BITE.recognizer, samples: ["ORD-AB123456", "nope"] })).status).toBe(200);
    expect(existsSync(t.dbPath)).toBe(false);
  });

  test("create, list per environment, change, disable, delete; the definitions version moves", async () => {
    const t = setup();
    const created = await t.call("POST", "/", ORDER_BITE);
    expect(created.status).toBe(201);
    const bite = (await created.json()) as Bite;
    expect(bite).toMatchObject({ id: 1, slug: "order-number", enabled: true, source: "user", surfaces: ["replies", "messages", "tables"] });
    expect(bite.lookups[0]).toEqual({ connection: "shop", database: "", sql: ORDER_BITE.lookups[0].sql, fields: [{ column: "status", label: "Status" }], timeoutMs: 5000 });
    let list = (await (await t.call("GET", "/?env=bare")).json()) as BitesListResponse;
    // The base's "shop" is in every environment (environments add to the base).
    expect(list.bites[0]).toMatchObject({ underline: true, lookups: [{ available: true }] });
    expect(list.definitionsVersion).toBe(1);
    expect((await t.call("PATCH", "/1", { enabled: false })).status).toBe(200);
    list = (await (await t.call("GET", "/")).json()) as BitesListResponse;
    expect(list.bites[0]).toMatchObject({ enabled: false, underline: false, name: "Order number", lookups: [{ sql: ORDER_BITE.lookups[0].sql }] });
    expect(list.definitionsVersion).toBe(2);
    const second = (await (await t.call("POST", "/", { ...ORDER_BITE, lookups: [] })).json()) as Bite;
    expect(second.slug).toBe("order-number-2");
    expect((await t.call("DELETE", "/1")).status).toBe(200);
    list = (await (await t.call("GET", "/")).json()) as BitesListResponse;
    expect(list.bites.map((b) => b.id)).toEqual([2]);
    expect(list.definitionsVersion).toBe(4);
  });

  test("a bite whose template is wrong, or names no known connection, is refused whole", async () => {
    const t = setup();
    for (const lookups of [
      [{ connection: "shop", sql: "DELETE FROM orders WHERE order_no = :value" }],
      [{ connection: "shop", sql: "SELECT * FROM orders WHERE order_no = :id" }],
      [{ connection: "nowhere", sql: "SELECT * FROM orders WHERE order_no = :value" }],
    ]) {
      const res = await t.call("POST", "/", { ...ORDER_BITE, lookups });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toMatch(/^Lookup 1: /);
    }
    expect(existsSync(t.dbPath)).toBe(false);
    // A connection only one environment has is fine.
    expect((await t.call("POST", "/", { ...ORDER_BITE, lookups: [{ connection: "other", sql: "SELECT 1 AS x WHERE 'a' = :value" }] })).status).toBe(201);
  });

  test("test: samples and ordinary strings, without a database", async () => {
    const t = setup();
    const res = (await (
      await t.call("POST", "/test", { recognizer: { kind: "shape", prefixes: [], parts: [{ chars: "hex", min: 7, max: 40 }] }, samples: ["deadbee", "zzz"] })
    ).json()) as { problem: null; samples: object[]; ordinary: string[] };
    expect(res.samples).toEqual([{ text: "deadbee", matches: true }, { text: "zzz", matches: false }]);
    expect(res.ordinary).toContain("a1b2c3d");
    expect(t.calls).toHaveLength(0);
  });

  test("try: an unsaved bite's lookup, never cached", async () => {
    const t = setup();
    const res = await t.call("POST", "/new/lookups/try", { recognizer: ORDER_BITE.recognizer, lookup: ORDER_BITE.lookups[0], value: "ORD-AB123456", env: "qa" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as BiteLookupResult).rows).toEqual([{ order_no: "ORD-AB123456", status: "shipped" }]);
    expect(t.calls[0].conn.database).toBe("shop_qa");
    expect((await t.call("POST", "/new/lookups/try", { recognizer: ORDER_BITE.recognizer, lookup: { connection: "shop", sql: "UPDATE x SET y = :value" }, value: "ORD-AB123456" })).status).toBe(400);
    expect(existsSync(t.dbPath)).toBe(false);
  });

  test("foreign origins and bodies that aren't JSON are refused, lookups included", async () => {
    const t = setup();
    await t.call("POST", "/", ORDER_BITE);
    const foreign = { "Content-Type": "application/json", Origin: "https://evil.example" };
    expect((await t.call("POST", "/lookup", { bite: 1, value: "ORD-AB123456" }, foreign)).status).toBe(403);
    expect((await t.call("POST", "/", ORDER_BITE, foreign)).status).toBe(403);
    expect((await t.call("PATCH", "/1", { enabled: false }, foreign)).status).toBe(403);
    expect((await t.call("DELETE", "/1", undefined, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await t.call("POST", "/1/lookups/try", { value: "x" }, foreign)).status).toBe(403);
    expect((await t.call("POST", "/test", {}, foreign)).status).toBe(403);
    const form = { "Content-Type": "application/x-www-form-urlencoded" };
    expect((await t.call("POST", "/lookup", "bite=1&value=ORD-AB123456", form)).status).toBe(415);
    expect((await t.call("POST", "/lookup", { bite: 1, value: "ORD-AB123456" }, { "Content-Type": "application/json", Origin: "http://localhost:8080" })).status).toBe(200);
    expect(t.calls).toHaveLength(1);
  });
});

// ── The store ────────────────────────────────────────────────────────────────

describe("bites.db", () => {
  test("an additive migration from a database made before columns existed", () => {
    const dir = tempDir();
    const path = join(dir, "bites.db");
    const old = new Database(path);
    old.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE bites (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '', recognizer TEXT NOT NULL DEFAULT '{}');
      INSERT INTO bites (slug, name, recognizer) VALUES ('order', 'Order', '{"kind":"builtin","type":"uuid"}');
    `);
    old.close();
    const store = new BiteStore(path);
    expect(store.schemaVersion()).toBe(SCHEMA_VERSION);
    expect(store.columns("bites")).toEqual(expect.arrayContaining(["description", "enabled", "surfaces", "source", "source_ref", "created_at", "updated_at"]));
    expect(store.columns("bite_lookups")).toEqual(expect.arrayContaining(["bite_id", "sql", "fields", "timeout_ms"]));
    const [bite] = store.list();
    expect(bite).toMatchObject({ id: 1, slug: "order", name: "Order", enabled: true, description: "", recognizer: { kind: "builtin", type: "uuid" }, lookups: [], columns: [] });
    expect(store.definitionsVersion()).toBe(0);
    store.update(1, { name: "Order", description: "x", recognizer: { kind: "builtin", type: "uuid" }, enabled: true, surfaces: ["replies"], columns: [], lookups: [] }, 1);
    expect(store.definitionsVersion()).toBe(1);
    store.close();
    // Opening again changes nothing.
    const again = new BiteStore(path);
    expect(again.list()[0]).toMatchObject({ description: "x", surfaces: ["replies"] });
    again.close();
  });
});

// ── The drivers' parameters ──────────────────────────────────────────────────

describe("bound parameters in the drivers", () => {
  test("the fixture driver binds for real, with $1 repeated and with ?", async () => {
    const dir = tempDir();
    const db = new Database(join(dir, "shop.sqlite"));
    db.exec("CREATE TABLE orders (order_no TEXT, status TEXT); INSERT INTO orders VALUES ('ORD-AB123456', 'shipped'), ('x''; DROP TABLE orders; --', 'odd');");
    db.close();
    const driver = fixtureDriver(dir);
    const conn = { name: "shop", type: "postgres", host: "", port: 0, user: "", password: "", database: "shop", ssl: false, description: "" } as DbConnection;
    const dollar = bindTemplate(wrapLookup("SELECT status FROM orders WHERE order_no = :value OR status = :value"), "dollar", "ORD-AB123456");
    expect(await driver.query(conn, dollar.sql, undefined, { params: dollar.params })).toEqual([{ status: "shipped" }]);
    const question = bindTemplate(wrapLookup("SELECT status FROM orders WHERE order_no = :value OR status = :value"), "question", "x'; DROP TABLE orders; --");
    expect(await driver.query(conn, question.sql, undefined, { params: question.params })).toEqual([{ status: "odd" }]);
    // Without options, exactly as before.
    expect(await driver.query(conn, "SELECT count(*) AS n FROM orders")).toEqual([{ n: 2 }]);
  });

  test("Postgres: the statement timeout, then the statement with or without its parameters", async () => {
    const calls: Array<[string, unknown[] | undefined]> = [];
    const tx = { unsafe: (q: string, p?: unknown[]) => (calls.push([q, p]), Promise.resolve([])) };
    await postgresStatements(tx, "SELECT 1");
    await postgresStatements(tx, "SELECT * FROM t WHERE a = $1", { params: ["v"], timeoutMs: 2500 });
    expect(calls).toEqual([
      ["SET LOCAL statement_timeout = 55000", undefined],
      ["SELECT 1", undefined],
      ["SET LOCAL statement_timeout = 2500", undefined],
      ["SELECT * FROM t WHERE a = $1", ["v"]],
    ]);
  });

  test("MySQL: execute(sql) as before, execute(sql, params) with them", async () => {
    const calls: unknown[][] = [];
    const c = { execute: (...args: unknown[]) => (calls.push(args), Promise.resolve([[], []])) };
    await mysqlExecute(c as never, "SELECT 1");
    await mysqlExecute(c as never, "SELECT * FROM t WHERE a = ? OR b = ?", ["v", "v"]);
    expect(calls).toEqual([["SELECT 1"], ["SELECT * FROM t WHERE a = ? OR b = ?", ["v", "v"]]]);
  });
});
