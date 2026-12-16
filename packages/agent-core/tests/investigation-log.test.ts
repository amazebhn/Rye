import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvestigationLog } from "../src/history/log.js";
import { historyQuery, historyRead, historySearch } from "../src/tools/history.js";
import { getToolGroups, withCompanions } from "../src/tools/groups.js";

let dir: string;
let sessions: string;
let log: InvestigationLog;
let clock = Date.parse("2026-11-20T10:00:00Z");

const user = (text: string) => ({ role: "user", content: text, timestamp: clock++ });
const call = (id: string, name: string, args: Record<string, unknown>) => ({
  role: "assistant",
  content: [{ type: "text", text: "Checking." }, { type: "toolCall", id, name, arguments: args }],
  timestamp: clock++,
});
const result = (id: string, name: string, text: string, isError = false) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: name,
  content: [{ type: "text", text }],
  isError,
  timestamp: clock++,
});
const write = (sessionId: string, messages: unknown[]) => {
  const file = join(sessions, `${sessionId}.json`);
  writeFileSync(file, JSON.stringify(messages));
  // A new mtime each write, as a real save has: the index re-reads only changed files.
  const t = new Date(clock++);
  utimesSync(file, t, t);
};

// A first investigation that found the post-migration price column the hard way.
const exploring = [
  user("<rye_context>\nTime: now\n</rye_context>\nWhat's the average electronics price?"),
  call("c1", "sql_schema_tool", { connection: "shop", table: "items" }),
  result("c1", "sql_schema_tool", "Error: table items does not exist"),
  call("c2", "sql_list_databases_tool", { connection: "shop" }),
  result("c2", "sql_list_databases_tool", "shop_v2\nshop_legacy"),
  user("[System] You have completed iteration 2 of tool use."),
  call("c3", "sql_schema_tool", { connection: "shop", table: "items_g2", database: "shop_v2" }),
  result("c3", "sql_schema_tool", "items_g2: id int, category text, prc numeric (deprecated), prc_usd numeric (deprecated), prc_v2 numeric"),
  call("c4", "sql_query_tool", { connection: "shop", query: "SELECT avg(prc_v2) FROM shop_v2.items_g2 WHERE category = 'electronics'" }),
  result("c4", "sql_query_tool", "| avg |\n| --- |\n| 21.99 |"),
];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rye-history-test-"));
  sessions = join(dir, "sessions");
  mkdirSync(sessions);
  log = new InvestigationLog(join(dir, "history.db"), sessions, (id) => (id === "s-price" ? { chatId: "c-price", title: "Electronics price" } : null));
});
afterEach(() => {
  log.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the investigation log", () => {
  test("every tool call is indexed with its call, the user's question and its output", () => {
    write("s-price", exploring);
    expect(log.sync()).toEqual({ sessions: 1, added: 4 });
    const [hit] = log.search("prc_v2 electronics", { tool: "sql_query_tool" });
    expect(hit.tool).toBe("sql_query_tool");
    expect(hit.args.query).toContain("avg(prc_v2)");
    expect(hit.output).toContain("21.99");
    expect(hit.chatTitle).toBe("Electronics price");
    // The question, without Rye's turn context; Rye's own between-round nudges are not questions.
    expect(hit.asked).toBe("What's the average electronics price?");
    expect(log.get(hit.id - 1)!.asked).toBe("What's the average electronics price?");
  });

  test("search finds a column by name in an output, and marks failures", () => {
    write("s-price", exploring);
    log.sync();
    const hits = log.search("prc_v2");
    expect(hits.map((h) => h.tool)).toContain("sql_schema_tool");
    const failed = log.search("items does not exist");
    expect(failed[0].failed).toBe(true);
    // Words that are all present first; any of them when none has all.
    expect(log.search("prc_v2 zebra").length).toBeGreaterThan(0);
    expect(log.search("").length).toBe(0);
  });

  test("an unchanged file isn't read again; new calls in a later save are added once", () => {
    // The first two calls and their results.
    write("s-price", exploring.slice(0, 5));
    expect(log.sync().added).toBe(2);
    expect(log.sync()).toEqual({ sessions: 0, added: 0 });
    write("s-price", exploring);
    expect(log.sync()).toEqual({ sessions: 1, added: 2 });
    expect(log.stats().events).toBe(4);
  });

  test("calls survive the session file losing them (compaction, an edit); deleting the chat removes them", () => {
    write("s-price", exploring);
    log.sync();
    // Compaction replaces the early messages with a summary: the calls are still in the log.
    write("s-price", [user("[Context summary — …]"), ...exploring.slice(-2)]);
    log.sync();
    expect(log.stats().events).toBe(4);
    rmSync(join(sessions, "s-price.json"));
    log.sync();
    expect(log.stats()).toMatchObject({ events: 0, sessions: 0 });
  });

  test("reading the log itself, and plumbing, are not logged", () => {
    write("s-meta", [
      user("what did we find?"),
      call("h1", "history_search_tool", { query: "prc_v2" }),
      result("h1", "history_search_tool", "#4 … prc_v2 …"),
      call("l1", "load_tools_tool", { groups: ["sql"] }),
      result("l1", "load_tools_tool", "Enabled"),
    ]);
    expect(log.sync().added).toBe(0);
  });

  test("a damaged file is skipped and tried again later", () => {
    writeFileSync(join(sessions, "s-bad.json"), "{ not json");
    expect(log.sync()).toEqual({ sessions: 0, added: 0 });
    write("s-bad", exploring);
    expect(log.sync().added).toBe(4);
  });
});

describe("history tools", () => {
  test("search prints each hit with its number, the call and a snippet; read gives the whole call and its neighbours", () => {
    write("s-price", exploring);
    log.sync();
    const found = historySearch({ query: "electronics price" }, "s-other", log);
    expect(found).toContain('"Electronics price"');
    expect(found).toContain("call: connection: shop; query: SELECT avg(prc_v2)");
    expect(found).toMatch(/#\d+ · 2026-11-20 \d\d:\d\d · sql_query_tool/);
    const id = Number(/#(\d+) · [^\n]* · sql_query_tool/.exec(found)![1]);
    const read = historyRead({ event: `#${id}` }, "s-price", log);
    expect(read).toContain("this chat");
    expect(read).toContain("```sql\nSELECT avg(prc_v2) FROM shop_v2.items_g2 WHERE category = 'electronics'\n```");
    expect(read).toContain("Output:\n| avg |");
    expect(read).toContain("Just before, in the same chat:");
    expect(read).toContain("sql_schema_tool: connection: shop; table: items_g2");
    expect(historyRead({ event: 9_999 }, undefined, log)).toContain("No event #9999");
  });

  test("a hit says what the call returned, so it often needs no read; several events read in one call, long outputs cut with a way to get all", () => {
    write("s-price", exploring);
    log.sync();
    const found = historySearch({ query: "electronics price" }, "s-other", log);
    expect(found).toMatch(/returned: \| avg \| \/ \| [\d.]+ \|/);
    const ids = [...found.matchAll(/#(\d+) · /g)].map((m) => Number(m[1]));
    expect(ids.length).toBeGreaterThan(1);
    const both = historyRead({ events: ids.slice(0, 2) }, "s-other", log);
    expect(both.split("\n---\n")).toHaveLength(2);
    expect(both).not.toContain("Just before, in the same chat:");

    const long = Array.from({ length: 400 }, (_, i) => `| row ${i} | ${"x".repeat(20)} |`).join("\n");
    write("s-long", [user("list everything"), call("q1", "sql_query_tool", { connection: "shop", query: "SELECT * FROM big" }), result("q1", "sql_query_tool", long)]);
    log.sync();
    const id = Number(/#(\d+) · /.exec(historySearch({ query: "big" }, undefined, log))![1]);
    const cut = historyRead({ event: id }, undefined, log);
    expect(cut.length).toBeLessThan(4_000);
    expect(cut).toContain("| row 0 |");
    expect(cut).not.toContain("| row 399 |");
    expect(cut).toMatch(new RegExp(`… \\d+ more line\\(s\\) not shown: history_read_tool\\(events=\\[${id}\\], full=true\\)`));
    expect(historyRead({ events: [id], full: true }, undefined, log)).toContain("| row 399 |");
  });

  test("an empty log and a miss say so", () => {
    expect(historySearch({ query: "anything" }, undefined, log)).toContain("log is empty");
    write("s-price", exploring);
    log.sync();
    expect(historySearch({ query: "kubernetes" }, undefined, log)).toContain("No earlier tool calls match");
  });

  test("query is read-only SQL over the log view", () => {
    write("s-price", exploring);
    log.sync();
    const out = historyQuery({ sql: "SELECT tool, count(*) AS n FROM log GROUP BY tool ORDER BY n DESC, tool" }, log);
    expect(out).toContain("| sql_schema_tool | 2 |");
    const q = historyQuery({ sql: "SELECT json_extract(args, '$.query') AS q, chat FROM log WHERE tool = 'sql_query_tool'" }, log);
    expect(q).toContain("avg(prc_v2)");
    expect(q).toContain("Electronics price");
    expect(historyQuery({ sql: "DELETE FROM events" }, log)).toContain("Only a SELECT");
    expect(historyQuery({ sql: "SELECT 1; DELETE FROM events" }, log)).toContain("One statement at a time");
    expect(historyQuery({ sql: "WITH x AS (SELECT 1) INSERT INTO events(id) SELECT 1" }, log)).toContain("Error:");
    expect(historyQuery({ sql: "SELECT nope FROM log" }, log)).toContain("Error:");
    expect(log.stats().events).toBe(4);
  });
});

describe("loading with investigations", () => {
  test("the sql, code and aws groups bring the history group with them", () => {
    const groups = getToolGroups();
    expect(groups.find((g) => g.id === "history")?.tools.map((t) => t.name)).toEqual(["history_search_tool", "history_read_tool", "history_query_tool"]);
    expect(withCompanions(["sql"], groups)).toEqual(["sql", "history"]);
    expect(withCompanions(["code_search", "sql"], groups)).toEqual(["code_search", "history", "sql"]);
    expect(withCompanions(["jira"], groups)).toEqual(["jira"]);
  });
});
