/**
 * PII mode: scanning and protecting chats from before it (pii/migrate.ts, POST /pii/scan, POST/GET /pii/protect).
 *
 * All offline: a `mkdtempSync` data dir, a vault whose key never leaves the process (`testPiiService`,
 * `memoryKeySource`), session files written here, and an investigation log built from them. No model, no Keychain.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PiiProtectStatus, PiiScanReport } from "@rye/shared";
import { InvestigationLog } from "../src/history/log.js";
import { OTHER_CONVERSATION, PiiMigration, type MigrationChat } from "../src/pii/migrate.js";
import { piiRoutes } from "../src/pii/routes.js";
import { PiiService, testPiiService } from "../src/pii/service.js";

// Canaries: made-up, and never in any response.
const EMAIL = "canary.person@example.invalid";
const PHONE = "+44 20 7946 0958";
const OTHER_EMAIL = "second.canary@example.invalid";
const CANARIES = ["canary", "example.invalid", "7946", "0958", "second.canary"];

const dirs: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A session file's messages: a question, a SQL call and its result, an answer. */
function conversation(email = EMAIL, phone = PHONE, callId = "call_1"): unknown[] {
  return [
    { role: "user", content: [{ type: "text", text: `Find the orders of ${email}, phone ${phone}.` }], timestamp: 1, turnId: "t1" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Looking it up." },
        { type: "toolCall", id: callId, name: "sql_query_tool", arguments: { connection: "shop", query: `SELECT * FROM orders WHERE email = '${email}'` } },
      ],
      api: "x",
      provider: "anthropic",
      model: "m",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 2,
    },
    { role: "toolResult", toolCallId: callId, toolName: "sql_query_tool", content: [{ type: "text", text: `| id | email | phone |\n| 7 | ${email} | ${phone} |` }], isError: false, timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: `${email} has one order.` }], api: "x", provider: "anthropic", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 4 },
  ];
}

interface Rig {
  dir: string;
  sessions: string;
  service: PiiService;
  log: InvestigationLog;
  chats: MigrationChat[];
  running: Set<string>;
  migration: PiiMigration;
  write: (sessionId: string, messages: unknown[]) => string;
  file: (sessionId: string) => string;
}

function rig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "rye-pii-migrate-"));
  dirs.push(dir);
  const sessions = join(dir, "sessions");
  mkdirSync(sessions, { recursive: true });
  const service = testPiiService(dir);
  const log = new InvestigationLog(join(dir, "history.db"), sessions);
  closers.push(() => service.close(), () => log.close());
  const chats: MigrationChat[] = [];
  const running = new Set<string>();
  const migration = new PiiMigration({
    service: () => service,
    sessionsDir: sessions,
    chats: () => chats,
    log: () => log,
    isRunning: (id) => running.has(id),
    pause: async () => {},
  });
  const file = (sessionId: string) => join(sessions, `${sessionId}.json`);
  const write = (sessionId: string, messages: unknown[]) => {
    const text = JSON.stringify(messages);
    writeFileSync(file(sessionId), text, "utf8");
    return text;
  };
  return { dir, sessions, service, log, chats, running, migration, write, file };
}

/** Every byte that could change: session files, the vault and the log (main files and their WAL), and the vault's rows. */
function snapshot(r: Rig): string {
  const parts: string[] = [];
  for (const name of readdirSync(r.sessions).sort()) parts.push(`${name}:${readFileSync(join(r.sessions, name), "utf8")}`);
  for (const name of ["pii-vault.db", "pii-vault.db-wal", "history.db", "history.db-wal"]) {
    const p = join(r.dir, name);
    parts.push(`${name}:${existsSync(p) ? Bun.hash(readFileSync(p)).toString() : "none"}`);
  }
  const vault = join(r.dir, "pii-vault.db");
  if (existsSync(vault)) {
    const db = new Database(vault, { readonly: true });
    parts.push(JSON.stringify(db.query("SELECT session_id, prefix, next_n, tokenized FROM pii_sessions ORDER BY session_id").all()));
    parts.push(JSON.stringify(db.query("SELECT session_id, n, token FROM pii_values ORDER BY session_id, n").all()));
    db.close();
  }
  return parts.join("\n");
}

const events = (r: Rig, sessionId: string) => r.log.sessionEventTexts(sessionId);
const holdsCanary = (text: string) => text.includes(EMAIL) || text.includes(PHONE) || text.includes("canary.person");

async function protect(r: Rig): Promise<PiiProtectStatus> {
  r.migration.startProtect();
  await r.migration.settled();
  return r.migration.status();
}

describe("scan", () => {
  test("finds values in session files and logged calls, and writes nothing", async () => {
    const r = rig();
    r.write("s-a", conversation());
    r.write("s-clean", [{ role: "user", content: [{ type: "text", text: "How many orders last week?" }], timestamp: 1 }]);
    r.chats.push({ id: "chat-a", title: "Orders for a customer", sessionId: "s-a" }, { id: "chat-clean", title: "Weekly orders", sessionId: "s-clean" });
    r.log.sync();
    const before = snapshot(r);

    const report = await r.migration.scan();
    expect(report.totals.chats).toBe(1);
    expect(report.totals.events).toBe(1);
    expect(report.chats[0]).toMatchObject({ chatId: "chat-a", title: "Orders for a customer", inHistory: true, events: 1 });
    expect(report.chats[0].types).toEqual({ EMAIL: 1, PHONE: 1 });
    expect(report.totals.types).toEqual({ EMAIL: 1, PHONE: 1 });
    expect(report.clean).toBe(1);
    expect(report.skipped).toEqual([]);

    // Nothing written: no vault (there was none), no file changed, the log as it was.
    expect(existsSync(join(r.dir, "pii-vault.db"))).toBe(false);
    expect(snapshot(r)).toBe(before);
    for (const canary of CANARIES) expect(JSON.stringify(report)).not.toContain(canary);
  });

  test("with a vault, scans with what it knows and adds nothing to it", async () => {
    const r = rig();
    r.write("s-a", conversation());
    r.chats.push({ id: "chat-a", title: "A", sessionId: "s-a" });
    // A vault exists (another chat's switch), and this chat has a row of its own already.
    r.service.setChat("s-other", true);
    r.service.setChat("s-a", null);
    r.log.sync();
    const before = snapshot(r);
    const report = await r.migration.scan();
    expect(report.totals.chats).toBe(1);
    expect(snapshot(r)).toBe(before);
  });

  test("leaves out chats not in PII mode, code chats and chats being worked in, saying why", async () => {
    const r = rig();
    for (const id of ["s-off", "s-code", "s-run", "s-orphan"]) r.write(id, conversation(EMAIL, PHONE, `call_${id}`));
    r.chats.push(
      { id: "chat-off", title: "Off", sessionId: "s-off" },
      { id: "chat-code", title: "Code", sessionId: "s-code", kind: "code" },
      { id: "chat-run", title: "Running", sessionId: "s-run" },
      // Out of PII mode and nothing stored: not worth a line.
      { id: "chat-empty-off", title: "Empty", sessionId: "s-empty", env: "staging" },
    );
    r.service.setChat("s-off", false);
    r.service.updateSettings({ defaults: { staging: false } });
    r.running.add("s-run");
    const report = await r.migration.scan();
    expect(report.skipped).toEqual([
      { chatId: "chat-off", title: "Off", reason: "off" },
      { chatId: "chat-code", title: "Code", reason: "code" },
      { chatId: "chat-run", title: "Running", reason: "running" },
    ]);
    // A session no chat names is still looked at, under a name of its own.
    expect(report.chats).toEqual([expect.objectContaining({ chatId: null, title: OTHER_CONVERSATION })]);
  });
});

describe("protect", () => {
  test("masks the session file and the logged calls; the file restores byte for byte; chats.db is never touched", async () => {
    const r = rig();
    const original = r.write("s-a", conversation());
    r.chats.push({ id: "chat-a", title: "Orders for a customer", sessionId: "s-a" });
    r.log.sync();
    expect(r.log.search("canary").length).toBe(1);
    const ids = events(r, "s-a").map((e) => e.id);

    const status = await protect(r);
    expect(status).toMatchObject({ state: "done", total: 1, done: 1, skipped: [], failed: [] });
    expect(status.protected).toEqual([{ chatId: "chat-a", title: "Orders for a customer", values: 2, events: 1 }]);

    const masked = readFileSync(r.file("s-a"), "utf8");
    expect(holdsCanary(masked)).toBe(false);
    expect(masked).toContain("<EMAILPART_");
    expect(masked).toContain("<PHONE_");
    // The vault gives every value back, exactly.
    const restorer = r.service.restorerForSession("s-a")!;
    expect(JSON.stringify(restorer.restoreMessages(JSON.parse(masked)))).toBe(original);
    expect(r.service.sessionTokenized("s-a")).toBe(true);

    // The log: same events, masked text, and the search index follows.
    const after = events(r, "s-a");
    expect(after.map((e) => e.id)).toEqual(ids);
    for (const e of after) expect(holdsCanary(`${e.args}${e.argsText}${e.asked}${e.output}`)).toBe(false);
    expect(JSON.parse(after[0].args).connection).toBe("shop");
    expect(after[0].argsText).toStartWith("connection: shop; query: SELECT * FROM orders WHERE email = '<EMAILPART_");
    expect(r.log.search("canary")).toEqual([]);
    expect(r.log.search("orders").length).toBe(1);
    // A later sync of the rewritten file adds nothing and keeps the masked text.
    r.log.sync();
    expect(events(r, "s-a")).toEqual(after);
  });

  test("masks logged calls of a chat whose session file is already protected", async () => {
    const r = rig();
    r.write("s-a", conversation());
    r.chats.push({ id: "chat-a", title: "A", sessionId: "s-a" });
    r.log.sync();
    // The chat ran in PII mode since: its file holds tokens, its logged calls still the values.
    const { scope, commit } = r.service.detachedScope("s-a", null);
    const masked = scope.tokenizeMessages(JSON.parse(readFileSync(r.file("s-a"), "utf8")));
    commit();
    r.write("s-a", masked);
    const report = await r.migration.scan();
    expect(report.chats[0]).toMatchObject({ inHistory: false, events: 1 });
    const status = await protect(r);
    expect(status.protected).toHaveLength(1);
    // The same tokens as the file: one vault for the chat.
    const tokens = (text: string) => (text.match(/<[A-Z]+_[a-z0-9]{2}_\d+>/g) ?? []).sort();
    expect(tokens(events(r, "s-a")[0].output)).toEqual(tokens(JSON.stringify(masked).match(/\| 7 \|[^"]*/)![0]));
  });

  test("running it twice changes nothing", async () => {
    const r = rig();
    r.write("s-a", conversation());
    r.write("s-b", conversation(OTHER_EMAIL, PHONE, "call_b"));
    r.chats.push({ id: "chat-a", title: "A", sessionId: "s-a" }, { id: "chat-b", title: "B", sessionId: "s-b" });
    r.log.sync();
    expect((await protect(r)).protected).toHaveLength(2);
    r.log.sync();
    const once = snapshot(r);

    const rescan = await r.migration.scan();
    expect(rescan.totals).toEqual({ chats: 0, events: 0, values: 0, types: {} });
    expect(rescan.clean).toBe(2);
    const again = await protect(r);
    expect(again).toMatchObject({ total: 0, protected: [], skipped: [], failed: [] });
    expect(snapshot(r)).toBe(once);
  });

  test("leaves alone chats not in PII mode, code chats and chats being worked in", async () => {
    const r = rig();
    const texts = Object.fromEntries(["s-off", "s-code", "s-run"].map((id) => [id, r.write(id, conversation(EMAIL, PHONE, `call_${id}`))]));
    r.chats.push({ id: "chat-off", title: "Off", sessionId: "s-off" }, { id: "chat-code", title: "Code", sessionId: "s-code", kind: "code" }, { id: "chat-run", title: "Running", sessionId: "s-run" });
    r.service.setChat("s-off", false);
    r.running.add("s-run");
    r.log.sync();
    const status = await protect(r);
    expect(status.protected).toEqual([]);
    for (const [id, text] of Object.entries(texts)) expect(readFileSync(r.file(id), "utf8")).toBe(text);
    for (const id of Object.keys(texts)) for (const e of events(r, id)) expect(holdsCanary(e.output)).toBe(true);
  });

  test("a chat that starts running after the scan is skipped when its turn comes", async () => {
    const r = rig();
    const text = r.write("s-a", conversation());
    r.chats.push({ id: "chat-a", title: "A", sessionId: "s-a" });
    // The scan inside the pass sees it idle; by the time the chat's turn comes a run has started in it.
    let calls = 0;
    const migration = new PiiMigration({
      service: () => r.service,
      sessionsDir: r.sessions,
      chats: () => r.chats,
      log: () => r.log,
      isRunning: () => ++calls > 1,
      pause: async () => {},
    });
    migration.startProtect();
    await migration.settled();
    expect(migration.status().skipped).toEqual([{ chatId: "chat-a", title: "A", reason: "running" }]);
    expect(readFileSync(r.file("s-a"), "utf8")).toBe(text);
  });

  test("never writes a chat whose masked text wouldn't restore exactly", async () => {
    const r = rig();
    // The same phone number written two ways is one value in the vault, so one of them would come back changed.
    const messages = conversation();
    (messages[0] as { content: Array<{ text: string }> }).content[0].text += " Also +44 (20) 7946-0958.";
    const text = r.write("s-a", messages);
    r.chats.push({ id: "chat-a", title: "A", sessionId: "s-a" });
    r.log.sync();
    const before = snapshot(r);
    const status = await protect(r);
    expect(status.protected).toEqual([]);
    expect(status.failed).toEqual([{ chatId: "chat-a", title: "A", reason: expect.stringContaining("more than one way") }]);
    expect(readFileSync(r.file("s-a"), "utf8")).toBe(text);
    expect(snapshot(r)).toBe(before);
    expect(existsSync(join(r.dir, "pii-vault.db"))).toBe(false);
  });

  test("a second pass while one is going is refused", async () => {
    const r = rig();
    r.write("s-a", conversation());
    r.chats.push({ id: "chat-a", title: "A", sessionId: "s-a" });
    r.migration.startProtect();
    expect(() => r.migration.startProtect()).toThrow("already");
    await r.migration.settled();
  });
});

describe("routes", () => {
  const post = (path: string, origin = "http://localhost:8080") => ({ method: "POST", headers: { "content-type": "application/json", origin }, body: "{}" });

  test("refuse foreign writes and never answer with a value", async () => {
    const r = rig();
    r.write("s-a", conversation());
    r.chats.push({ id: "chat-a", title: "Orders for a customer", sessionId: "s-a" });
    r.log.sync();
    const app = piiRoutes({ service: () => r.service, migration: () => r.migration });

    for (const path of ["/scan", "/protect"]) {
      expect((await app.request(path, post(path, "https://evil.example.com"))).status).toBe(403);
      expect((await app.request(path, { method: "POST", body: "x=1" })).status).toBe(415);
    }
    expect(existsSync(join(r.dir, "pii-vault.db"))).toBe(false);

    const scanned = await app.request("/scan", post("/scan"));
    expect(scanned.status).toBe(200);
    const scanText = await scanned.text();
    const report = JSON.parse(scanText) as PiiScanReport;
    expect(report.totals.chats).toBe(1);

    const started = await app.request("/protect", post("/protect"));
    expect(started.status).toBe(202);
    await r.migration.settled();
    const statusText = await (await app.request("/protect")).text();
    const status = JSON.parse(statusText) as PiiProtectStatus;
    expect(status.protected).toHaveLength(1);
    for (const canary of CANARIES) {
      expect(scanText).not.toContain(canary);
      expect(statusText).not.toContain(canary);
    }
    // Nor a token: they are the chat's, and say nothing to a page.
    expect(`${scanText}${statusText}`).not.toMatch(/<[A-Z]+_/);
  });

  test("without a service or a migration they say so", async () => {
    const app = piiRoutes({ service: () => null });
    expect((await app.request("/scan", post("/scan"))).status).toBe(503);
    expect((await app.request("/protect")).status).toBe(503);
  });
});
