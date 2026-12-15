import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listResults, MAX_RESULTS_PER_SESSION, saveResult, saveTextResult, setResultsRoot } from "../src/results/store.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rye-results-store-"));
  setResultsRoot(dir);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const rows = Array.from({ length: 30 }, (_, i) => ({ id: i, name: `row ${i}` }));

describe("results store retention", () => {
  // The Artifacts panel lists a chat's results with GET /result?session_id= (listResults). The store used to keep
  // the 200 newest results across every chat, so a busy chat (every long tool output is a stored text result now)
  // pushed other chats' results out within a day and their panels showed none.
  test("another chat's many results never push a chat's results out", () => {
    const kept = saveResult({ sessionId: "chat-a", source: "sql_query_tool", label: "SELECT * FROM orders", kind: "table", columns: ["id", "name"], rows });
    for (let i = 0; i < MAX_RESULTS_PER_SESSION + 20; i++) saveTextResult("read_code_tool", `{"path":"f${i}.ts"}`, "x\n".repeat(50), "chat-b");

    expect(listResults("chat-a").map((r) => r.id)).toEqual([kept.id]);
    // A chat's own results are still capped, newest kept.
    expect(listResults("chat-b").length).toBe(MAX_RESULTS_PER_SESSION);
  });

  test("results past the retention period still go", () => {
    const old = saveResult({ sessionId: "chat-c", source: "sql_query_tool", label: "SELECT 1", kind: "table", columns: ["id", "name"], rows });
    const file = readdirSync(dir).find((f) => f.startsWith(old.id))!;
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(join(dir, file), eightDaysAgo, eightDaysAgo);
    expect(listResults("chat-c")).toEqual([]);
  });
});
