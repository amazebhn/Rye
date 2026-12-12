/**
 * search_chats_tool's listing and filters (docs/design/journal.md §3.1): no query lists recent chats, `by` keeps
 * chats someone answered in, `since`/`until` read past-facing dates, background runs and the current chat are left
 * out, and read_chat_tool takes a listing's short id. Temporary stores only.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPastSpan } from "../src/chat/when.js";
import { ChatStore, type ChatHistoryRecord } from "../src/chat/store.js";
import { chatTools, LEGACY_SEARCH_CHATS_TOOL, readChatForAgent, searchChatsForAgent, shortChatId } from "../src/tools/chats.js";

const ZONE = "America/New_York";
// Thu Dec 10 2026, 15:00 in New York.
const NOW = Date.parse("2026-12-10T20:00:00Z");
const DAY = 86_400_000;

const agents = [{ id: "agt_marvin", name: "Marvin", slug: "marvin" }];

function chat(id: string, title: string, daysAgo: number, replies: Array<{ text: string; agentId?: string }>, extra: Partial<ChatHistoryRecord> = {}): ChatHistoryRecord {
  return {
    id,
    title,
    sessionId: `sess-${id}`,
    updatedAt: NOW - daysAgo * DAY,
    messages: replies.flatMap((r) => [{ role: "user", content: `about ${title}` }, { role: "assistant", content: r.text, ...(r.agentId ? { agentId: r.agentId } : {}) }]),
    ...extra,
  };
}

const withStore = (fn: (store: ChatStore) => void | Promise<void>) => async () => {
  const dir = mkdtempSync(join(tmpdir(), "rye-chat-list-test-"));
  try {
    const store = new ChatStore(join(dir, "chats.db"), null, null);
    store.upsertMany([
      chat("11111111-aaaa-0000-0000-000000000001", "Replica lag on orders-db", 1, [{ text: "The nightly vacuum caused it." }]),
      chat("22222222-bbbb-0000-0000-000000000002", "Invoice export", 3, [{ text: "Export to CSV, decided.", agentId: "agt_marvin" }]),
      chat("33333333-cccc-0000-0000-000000000003", "Weekly summary", 9, [{ text: "Nothing notable." }, { text: "Marvin agrees.", agentId: "agt_marvin" }]),
      chat("44444444-dddd-0000-0000-000000000004", "Marvin's own chat", 20, [{ text: "Hello from Marvin." }], { agentId: "agt_marvin" }),
    ]);
    // A background run's chat (kind "run"): left out unless asked for.
    store.createKindChat(chat("55555555-eeee-0000-0000-000000000005", "Task run: rotate keys", 2, [{ text: "Rotated." }]), { kind: "run" });
    await fn(store);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const ctx = { agents, timeZone: ZONE, now: NOW };

describe("search_chats_tool without a query lists chats", () => {
  test(
    "newest first, with who answered, the message count and a short id; runs and the current chat left out",
    withStore(async (store) => {
      const out = await searchChatsForAgent(store, {}, { ...ctx, sessionId: "sess-11111111-aaaa-0000-0000-000000000001" });
      const lines = out.split("\n").filter((l) => l.startsWith("- "));
      expect(lines.map((l) => l.split(" · ")[0])).toEqual(["- Invoice export", "- Weekly summary", "- Marvin's own chat"]);
      expect(out).toContain("- Invoice export · Dec 7 · Marvin (@marvin) · 2 messages · id 22222222");
      // Both answered in the weekly summary; Marvin's own chat counts as his.
      expect(lines[1]).toContain("Rye, Marvin (@marvin)");
      expect(lines[2]).toContain("Marvin (@marvin) ·");
      expect(out).not.toContain("Task run");
      expect(out).toContain("(1–3 of 3)");
      const withRuns = await searchChatsForAgent(store, { include_runs: true }, ctx);
      expect(withRuns).toContain("Task run: rotate keys · Dec 8 · Rye · 2 messages · background run");
    }),
  );

  test(
    "pages with offset and limit",
    withStore(async (store) => {
      const first = await searchChatsForAgent(store, { limit: 2 }, ctx);
      expect(first).toContain("(1–2 of 4)");
      expect(first).toContain("More: search_chats_tool(offset=2)");
      const second = await searchChatsForAgent(store, { limit: 2, offset: 2 }, ctx);
      expect(second).toContain("(3–4 of 4)");
      expect(second).not.toContain("More:");
      expect(await searchChatsForAgent(store, { offset: 10 }, ctx)).toBe("No more conversations past 10.");
    }),
  );

  test(
    "by: an agent by tag or name, rye, or me (the agent calling)",
    withStore(async (store) => {
      const titles = async (args: object, extra: object = {}) =>
        (await searchChatsForAgent(store, args, { ...ctx, ...extra })).split("\n").filter((l) => l.startsWith("- ")).map((l) => l.split(" · ")[0].slice(2));
      expect(await titles({ by: "@marvin" })).toEqual(["Invoice export", "Weekly summary", "Marvin's own chat"]);
      expect(await titles({ by: "Marvin" })).toEqual(["Invoice export", "Weekly summary", "Marvin's own chat"]);
      expect(await titles({ by: "rye" })).toEqual(["Replica lag on orders-db", "Weekly summary"]);
      expect(await titles({ by: "me" }, { agentId: "agt_marvin" })).toEqual(["Invoice export", "Weekly summary", "Marvin's own chat"]);
      expect(await titles({ by: "me" })).toEqual(["Replica lag on orders-db", "Weekly summary"]);
      expect(await searchChatsForAgent(store, { by: "@nobody" }, ctx)).toBe('No agent "@nobody". Use one of: rye, @marvin, or "me".');
    }),
  );

  test(
    "since and until",
    withStore(async (store) => {
      const titles = async (args: object) => (await searchChatsForAgent(store, args, ctx)).split("\n").filter((l) => l.startsWith("- ")).map((l) => l.split(" · ")[0].slice(2));
      // Last week is Mon Nov 30 – Sun Dec 6; the weekly summary was Dec 1.
      expect(await titles({ since: "last week" })).toEqual(["Replica lag on orders-db", "Invoice export", "Weekly summary"]);
      expect(await titles({ since: "this week" })).toEqual(["Replica lag on orders-db", "Invoice export"]);
      expect(await titles({ until: "last week" })).toEqual(["Weekly summary", "Marvin's own chat"]);
      expect(await titles({ since: "3 days ago", until: "yesterday" })).toEqual(["Replica lag on orders-db", "Invoice export"]);
      expect(await titles({ since: "dec 1", until: "dec 1" })).toEqual(["Weekly summary"]);
      expect(await searchChatsForAgent(store, { since: "the dawn of time" }, ctx)).toContain('Couldn\'t read since "the dawn of time" as a date.');
    }),
  );

  test(
    "dates are a preference: when nothing in the range matches, it says so and shows the nearest from outside it",
    withStore(async (store) => {
      // A query: the match is three days old, the range is since yesterday.
      const q = await searchChatsForAgent(store, { query: "export", since: "yesterday" }, ctx);
      expect(q.split("\n")[0]).toBe('Nothing between Dec 9 and today matches "export".');
      expect(q).toContain("Outside that range");
      expect(q).toContain("### Invoice export _(id 22222222, Dec 7, answered by Marvin (@marvin))_");
      // Something inside the range: only that, no note.
      const inside = await searchChatsForAgent(store, { query: "export", since: "last week" }, ctx);
      expect(inside).not.toContain("Outside that range");
      expect(inside).toContain("### Invoice export");
      // No match anywhere: the plain answer.
      expect(await searchChatsForAgent(store, { query: "kubernetes", since: "yesterday" }, ctx)).toContain("No earlier conversations match");
      // Before a date, and a closed range.
      expect((await searchChatsForAgent(store, { query: "export", until: "2026-12-01" }, ctx)).split("\n")[0]).toBe('Nothing before Dec 2 matches "export".');
      expect((await searchChatsForAgent(store, { query: "export", since: "dec 1", until: "dec 2" }, ctx)).split("\n")[0]).toBe('Nothing between Dec 1 and Dec 2 matches "export".');

      // The listing: nothing today, so the chats nearest to today, newest first, at most five.
      const list = await searchChatsForAgent(store, { since: "today" }, ctx);
      const lines = list.split("\n");
      expect(lines[0]).toBe("No chats between Dec 10 and today.");
      expect(lines[1]).toContain("Outside that range");
      expect(lines.slice(2).map((l) => l.split(" · ")[0])).toEqual(["- Replica lag on orders-db", "- Invoice export", "- Weekly summary", "- Marvin's own chat"]);
      const byMarvin = await searchChatsForAgent(store, { since: "today", by: "marvin" }, ctx);
      expect(byMarvin.split("\n")[0]).toBe("No chats answered by Marvin (@marvin) between Dec 10 and today.");
      expect(byMarvin).not.toContain("Replica lag");
    }),
  );

  test(
    "a query with filters",
    withStore(async (store) => {
      const out = await searchChatsForAgent(store, { query: "export", by: "marvin" }, ctx);
      expect(out).toContain("### Invoice export _(id 22222222, Dec 7, answered by Marvin (@marvin))_");
      expect(await searchChatsForAgent(store, { query: "export", by: "rye" }, ctx)).toContain("No earlier conversations match");
    }),
  );

  test(
    "read_chat_tool opens a chat by its short id, and refuses an ambiguous or too short one",
    withStore((store) => {
      expect(readChatForAgent(store, { chat_id: "22222222" })).toContain("## Invoice export");
      expect(readChatForAgent(store, { chat_id: "22222" })).toContain('No conversation with id "22222"');
      expect(store.resolveId("11111111-aaaa-0000-0000-000000000001")).toBe("11111111-aaaa-0000-0000-000000000001");
      expect(store.resolveId("1111111")).toBe("11111111-aaaa-0000-0000-000000000001");
    }),
  );
});

describe("short ids", () => {
  test("8 characters, longer only when another id starts the same way", () => {
    expect(shortChatId("abcdef12-0000", ["abcdef12-0000", "99999999"])).toBe("abcdef12");
    expect(shortChatId("abcdef12-0000-1", ["abcdef12-0000-1", "abcdef12-9999"])).toBe("abcdef12-000");
    expect(shortChatId("c1", ["c1"])).toBe("c1");
  });
});

describe("past dates", () => {
  const span = (text: string) => {
    const s = readPastSpan(text, NOW, ZONE);
    return s ? [new Date(s.from).toISOString(), new Date(s.to).toISOString()] : null;
  };
  test("days, weeks, months and named days, in the user's zone, looking back", () => {
    expect(span("today")).toEqual(["2026-12-10T05:00:00.000Z", "2026-12-11T05:00:00.000Z"]);
    expect(span("yesterday")).toEqual(["2026-12-09T05:00:00.000Z", "2026-12-10T05:00:00.000Z"]);
    expect(span("2026-12-01")).toEqual(["2026-12-01T05:00:00.000Z", "2026-12-02T05:00:00.000Z"]);
    // Weeks start on Monday: today is Thursday the 10th.
    expect(span("this week")).toEqual(["2026-12-07T05:00:00.000Z", "2026-12-14T05:00:00.000Z"]);
    expect(span("last week")).toEqual(["2026-11-30T05:00:00.000Z", "2026-12-07T05:00:00.000Z"]);
    expect(span("last month")).toEqual(["2026-11-01T04:00:00.000Z", "2026-12-01T05:00:00.000Z"]);
    expect(span("3 days ago")).toEqual(["2026-12-07T05:00:00.000Z", "2026-12-08T05:00:00.000Z"]);
    expect(span("monday")).toEqual(["2026-12-07T05:00:00.000Z", "2026-12-08T05:00:00.000Z"]);
    expect(span("thursday")).toEqual(["2026-12-10T05:00:00.000Z", "2026-12-11T05:00:00.000Z"]);
    expect(span("last thursday")).toEqual(["2026-12-03T05:00:00.000Z", "2026-12-04T05:00:00.000Z"]);
    // A day later this year means last year's.
    expect(span("dec 25")).toEqual(["2025-12-25T05:00:00.000Z", "2025-12-26T05:00:00.000Z"]);
    expect(span("9 december")).toEqual(["2026-12-09T05:00:00.000Z", "2026-12-10T05:00:00.000Z"]);
    expect(span("november")).toEqual(["2026-11-01T04:00:00.000Z", "2026-12-01T05:00:00.000Z"]);
    expect(span("past 2 days")?.[0]).toBe("2026-12-09T05:00:00.000Z");
    expect(span("")).toBeNull();
    expect(span("soon")).toBeNull();
    expect(span("feb 30")).toBeNull();
  });
});

describe("the description", () => {
  test("stays short (the user watches the prompt's size)", () => {
    const now = JSON.stringify(chatTools[0]).length;
    const before = JSON.stringify(LEGACY_SEARCH_CHATS_TOOL).length;
    // Measured (as JSON, description and parameters): 944 characters before, 1,169 when built (+225), 1,226 with the hint
    // that vague times need no date filter (+282 in all, ~70 tokens).
    expect(before).toBeLessThan(1000);
    expect(now - before).toBeLessThan(300);
  });
});
