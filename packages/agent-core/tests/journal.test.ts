/**
 * The journal (docs/design/journal.md §3.2): when a line is written and when not, the tree folding deterministically
 * and rebuilding from the lines, the glimpse's shape and budget, off meaning nothing, deletes, and PII mode (masked at
 * rest, carried across chats). Temporary dirs, an injected model and clock; never a real model or data dir.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { firstTurnOf } from "../src/agent/turn-context.js";
import { DEFAULT_AGENT_SETTINGS, readAgentSettings, writeAgentSettings } from "../src/agents/settings.js";
import { AgentStore } from "../src/agents/store.js";
import { ChatStore, type ChatHistoryRecord } from "../src/chat/store.js";
import type { JournalModel } from "../src/journal/model.js";
import {
  GLIMPSE_HEAD,
  GLIMPSE_MAX_CHARS,
  GLIMPSE_RECENT,
  JOURNAL_TOOL_GROUP,
  JournalService,
  MODEL_RETRY_MS,
  RYE_OWNER,
  changedSubstantially,
  journalForTurn,
  journalGlimpse,
  renderGlimpse,
  setJournalForTests,
} from "../src/journal/service.js";
import { JournalStore, JOURNAL_DB } from "../src/journal/store.js";
import { BLOCK, cover, neededSummaries, type TreeLine, type TreeSummary } from "../src/journal/tree.js";
import { PiiBlockedError } from "../src/pii/scope.js";
import { setPiiServiceForTests, testPiiService, withPiiScope } from "../src/pii/service.js";

const NOW = Date.parse("2026-12-10T20:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;

interface Setup {
  dir: string;
  dataDir: string;
  chats: ChatStore;
  service: JournalService;
  on: Set<string>;
  calls: { lines: string[]; summaries: number };
  running: Set<string>;
}

const open: Setup[] = [];
afterEach(() => {
  for (const s of open.splice(0)) {
    s.service.close();
    s.chats.close();
    rmSync(s.dir, { recursive: true, force: true });
  }
  setPiiServiceForTests(null);
});

function setup(on: string[] = [], model?: Partial<JournalModel>): Setup {
  const dir = mkdtempSync(join(tmpdir(), "rye-journal-test-"));
  const dataDir = join(dir, "data");
  const chats = new ChatStore(join(dir, "chats.db"), null, null);
  const calls = { lines: [] as string[], summaries: 0 };
  const running = new Set<string>();
  const owners = new Set(on);
  const fake: JournalModel = {
    line: async ({ title, transcript }) => {
      calls.lines.push(title);
      return model?.line ? model.line({ title, transcript }) : `Line for ${title}: what was found`;
    },
    summary: async ({ lines }) => {
      calls.summaries++;
      return model?.summary ? model.summary({ lines }) : `Summary of ${lines.length} items`;
    },
  };
  const service = new JournalService({
    dataDir,
    chats,
    owners: () => owners,
    model: fake,
    now: () => NOW,
    timeZone: () => "UTC",
    isRunning: (s) => running.has(s),
    sleep: async () => {},
    maxCalls: 1000,
  });
  const s = { dir, dataDir, chats, service, on: owners, calls, running };
  open.push(s);
  return s;
}

function chat(id: string, minutesAgo: number, replies: Array<{ user?: string; text: string; agentId?: string }>, extra: Partial<ChatHistoryRecord> = {}): ChatHistoryRecord {
  return {
    id,
    title: `Chat ${id}`,
    sessionId: `sess-${id}`,
    updatedAt: NOW - minutesAgo * MIN,
    messages: replies.flatMap((r) => [{ role: "user", content: r.user ?? `question in ${id}` }, { role: "assistant", content: r.text, ...(r.agentId ? { agentId: r.agentId } : {}) }]),
    ...extra,
  };
}

describe("turned off means nothing", () => {
  test("every switch turned off: no file, no model call, no glimpse", async () => {
    const s = setup([]);
    s.chats.upsertMany([chat("a", 60, [{ text: "an answer" }])]);
    const report = await s.service.sweep();
    expect(report).toEqual({ lines: 0, summaries: 0, calls: 0, pending: 0, removed: 0 });
    expect(s.calls.lines).toEqual([]);
    expect(existsSync(join(s.dataDir, JOURNAL_DB))).toBe(false);
    expect(s.service.glimpse(RYE_OWNER, "sess-new")).toBe("");
    expect(s.service.status(RYE_OWNER)).toMatchObject({ on: false, lines: 0, summaries: 0 });
    // Reading the status never makes the file either.
    expect(existsSync(join(s.dataDir, JOURNAL_DB))).toBe(false);
  });

  test("the loop's hook gives nothing without a running journal", () => {
    expect(journalGlimpse(RYE_OWNER, "sess-x")).toBe("");
  });
});

describe("when a line is written", () => {
  test("only for quiet chats with a real exchange, answered by someone whose journal is on", async () => {
    const s = setup([RYE_OWNER]);
    s.chats.upsertMany([
      chat("quiet", 30, [{ text: "The vacuum did it." }]),
      chat("recent", 5, [{ text: "Still talking." }]),
      // A reply with no words (stopped before any text): no real exchange.
      { id: "empty", title: "Empty", sessionId: "sess-empty", updatedAt: NOW - 60 * MIN, messages: [{ role: "user", content: "hello?" }, { role: "assistant", content: "" }] },
      chat("agent-only", 30, [{ text: "Marvin here.", agentId: "agt_m" }]),
      chat("busy", 30, [{ text: "Working." }]),
    ]);
    s.chats.createKindChat(chat("run", 30, [{ text: "Task done." }]), { kind: "run" });
    s.chats.createKindChat(chat("code", 30, [{ text: "Edited files." }]), { kind: "code" });
    s.running.add("sess-busy");
    const report = await s.service.sweep();
    expect(s.calls.lines).toEqual(["Chat quiet"]);
    expect(report.lines).toBe(1);
    const store = JournalStore.open(s.dataDir)!;
    expect(store.lineChatIds()).toEqual(["quiet"]);
    expect(store.seen("empty")?.status).toBe("empty");
    store.close();

    // Nothing changed: the next sweep calls nothing. Once the busy chat's run ends, it gets its line.
    s.running.delete("sess-busy");
    await s.service.sweep();
    expect(s.calls.lines).toEqual(["Chat quiet", "Chat busy"]);
    await s.service.sweep();
    expect(s.calls.lines).toHaveLength(2);
  });

  test("a chat that changes a little keeps its line; one that changes a lot is written again and moves to the end", async () => {
    const s = setup([RYE_OWNER]);
    const long = "first answer, at some length: ".repeat(8);
    s.chats.upsertMany([chat("a", 60, [{ text: long }]), chat("b", 50, [{ text: "other answer" }])]);
    await s.service.sweep();
    const seqs = () => {
      const st = JournalStore.open(s.dataDir)!;
      const out = st.ownerLines(RYE_OWNER).map((l) => `${l.chatId}:${l.seq}`);
      st.close();
      return out;
    };
    expect(seqs()).toEqual(["a:0", "b:1"]);
    // One more exchange (2 messages): kept, no call.
    s.chats.upsertMany([chat("a", 40, [{ text: long }, { text: "a bit more" }])]);
    await s.service.sweep();
    expect(s.calls.lines).toHaveLength(2);
    // Two more (4 messages): written again, now last.
    s.chats.upsertMany([chat("a", 30, [{ text: long }, { text: "a bit more" }, { text: "and more" }, { text: "and the end" }])]);
    await s.service.sweep();
    expect(s.calls.lines).toHaveLength(3);
    expect(seqs()).toEqual(["b:1", "a:2"]);
    expect(changedSubstantially({ messages: 4, chars: 100 }, 6, 120)).toBe(false);
    expect(changedSubstantially({ messages: 4, chars: 100 }, 8, 120)).toBe(true);
    expect(changedSubstantially({ messages: 4, chars: 100 }, 5, 150)).toBe(true);
  });

  test("a model that gives nothing is tried again, at most three times while the chat stays the same", async () => {
    const s = setup([RYE_OWNER], { line: async () => null });
    s.chats.upsertMany([chat("a", 60, [{ text: "answer" }])]);
    for (let i = 0; i < 5; i++) await s.service.sweep();
    expect(s.calls.lines).toHaveLength(3);
  });

  test("the backfill takes an owner's latest chats, oldest of them first, within the sweep's call limit", async () => {
    const s = setup([RYE_OWNER]);
    s.chats.upsertMany(Array.from({ length: 12 }, (_, i) => chat(`c${String(i).padStart(2, "0")}`, 60 + i, [{ text: `answer ${i}` }])));
    const limited = new JournalService({ dataDir: s.dataDir, chats: s.chats, owners: () => s.on, model: { line: async ({ title }) => (s.calls.lines.push(title), title), summary: async () => "s" }, now: () => NOW, sleep: async () => {}, maxCalls: 4, autoBackfill: 10, backfill: 11 });
    const first = await limited.sweep();
    expect(first.calls).toBe(4);
    expect(first.pending).toBe(6);
    // The ten newest (the automatic backfill's limit), in the order they happened, so the journal's order is the chats'.
    expect(s.calls.lines).toEqual(["Chat c09", "Chat c08", "Chat c07", "Chat c06"]);
    await limited.sweep();
    await limited.sweep();
    await limited.sweep();
    expect(s.calls.lines).toHaveLength(10);
    expect(s.calls.lines.at(-1)).toBe("Chat c00");
    expect(s.calls.lines).not.toContain("Chat c10");
    // Turning the switch on (or Rebuild) asks for the full backfill, which is remembered in journal.db.
    limited.turnedOn(RYE_OWNER);
    await limited.sweep();
    expect(s.calls.lines.at(-1)).toBe("Chat c10");
    expect(s.calls.lines).not.toContain("Chat c11");
    limited.close();
    const again = new JournalService({ dataDir: s.dataDir, chats: s.chats, owners: () => s.on, model: { line: async () => "x", summary: async () => "s" }, now: () => NOW, sleep: async () => {}, autoBackfill: 10, backfill: 11 });
    expect((await again.sweep()).pending).toBe(0);
    again.close();
  });

  test("a model that can't be reached stops the sweep and isn't asked again for a minute, then two; an answer resets it", async () => {
    let now = NOW;
    let down = true;
    const asked: string[] = [];
    const s = setup([RYE_OWNER]);
    s.chats.upsertMany(Array.from({ length: 5 }, (_, i) => chat(`d${i}`, 60 + i, [{ text: `answer ${i}` }])));
    const service = new JournalService({
      dataDir: s.dataDir,
      chats: s.chats,
      owners: () => s.on,
      model: {
        line: async ({ title }) => {
          asked.push(title);
          if (down) throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
          return `Line for ${title}`;
        },
        summary: async () => "s",
      },
      now: () => now,
      sleep: async () => {},
    });
    const first = await service.sweep();
    // One call, then the sweep stops: the other four chats aren't tried against a model that is down.
    expect(asked).toHaveLength(1);
    expect(first.pending).toBe(5);
    expect(service.status(RYE_OWNER).pausedUntil).toBe(NOW + MODEL_RETRY_MS);
    // Within the minute: nothing asked.
    now += MODEL_RETRY_MS - 1;
    await service.sweep();
    expect(asked).toHaveLength(1);
    // After it: asked once more, still down, so the wait doubles.
    now += 1;
    await service.sweep();
    expect(asked).toHaveLength(2);
    expect(service.status(RYE_OWNER).pausedUntil).toBe(now + 2 * MODEL_RETRY_MS);
    // A failure from the model being down doesn't count against the chat's three tries.
    down = false;
    now += 2 * MODEL_RETRY_MS;
    const back = await service.sweep();
    expect(back.lines).toBe(5);
    expect(service.status(RYE_OWNER).pausedUntil).toBeNull();
    service.close();
  });

  test("PII mode refusing a chat's text is that chat's problem, not the model's: the sweep goes on", async () => {
    const asked: string[] = [];
    const s = setup([RYE_OWNER]);
    s.chats.upsertMany([chat("p0", 61, [{ text: "an answer" }]), chat("p1", 60, [{ text: "another answer" }])]);
    const service = new JournalService({
      dataDir: s.dataDir,
      chats: s.chats,
      owners: () => s.on,
      model: {
        line: async ({ title }) => {
          asked.push(title);
          if (title === "Chat p0") throw new PiiBlockedError("An image can't be checked for personal data.");
          return `Line for ${title}`;
        },
        summary: async () => "s",
      },
      now: () => NOW,
      sleep: async () => {},
    });
    const report = await service.sweep();
    expect(asked).toEqual(["Chat p0", "Chat p1"]);
    expect(report.lines).toBe(1);
    expect(service.status(RYE_OWNER).pausedUntil).toBeNull();
    service.close();
  });
});

describe("deletes", () => {
  test("forget removes a chat's line at once; a sweep removes lines whose chat is gone", async () => {
    const s = setup([RYE_OWNER]);
    s.chats.upsertMany([chat("a", 60, [{ text: "x" }]), chat("b", 60, [{ text: "y" }])]);
    await s.service.sweep();
    // The delete route: forget, then remove. Chat b goes without telling the journal.
    s.service.forget("a");
    s.chats.remove("a");
    s.chats.remove("b");
    const report = await s.service.sweep();
    expect(report.removed).toBe(1);
    const st = JournalStore.open(s.dataDir)!;
    expect(st.lineChatIds()).toEqual([]);
    expect(st.ownerLines(RYE_OWNER)).toEqual([]);
    st.close();
  });
});

const lineAt = (seq: number, text = `line ${seq}`): TreeLine => ({ seq, chatId: `c${seq}`, text, at: NOW - (100 - seq) * DAY, sessionId: `sess-c${seq}` });

describe("the tree", () => {
  test("aligned power-of-two blocks over sequence numbers, only closed ones, deterministic", () => {
    const lines = Array.from({ length: 40 }, (_, i) => lineAt(i));
    const needed = neededSummaries(lines, 40);
    expect(needed.map((n) => `${n.level}:${n.start}`)).toEqual(["0:0", "0:16", "1:0"]);
    expect(needed[0].lines).toHaveLength(BLOCK);
    expect(needed[2].children).toEqual([[0, 0], [0, 16]]);
    expect(needed[2].count).toBe(32);
    // Same lines, same hashes, in any order given.
    expect(neededSummaries([...lines].reverse(), 40)).toEqual(needed);
    // A line rewritten away leaves a hole: its block's hash changes, and its parent's, nothing else.
    const moved = neededSummaries([...lines.filter((l) => l.seq !== 3), lineAt(40, "line 3 again")], 41);
    const hash = (list: typeof needed, key: string) => list.find((n) => `${n.level}:${n.start}` === key)?.inputHash;
    expect(hash(moved, "0:0")).not.toBe(hash(needed, "0:0"));
    expect(hash(moved, "1:0")).not.toBe(hash(needed, "1:0"));
    expect(hash(moved, "0:16")).toBe(hash(needed, "0:16"));
    // A block whose lines are all gone has no summary.
    expect(neededSummaries(lines.filter((l) => l.seq >= 16), 40).map((n) => `${n.level}:${n.start}`)).toEqual(["0:16", "1:0"]);
  });

  test("cover reads the lines before the cut through the largest fresh summaries, else word for word", () => {
    const lines = Array.from({ length: 70 }, (_, i) => lineAt(i));
    const s = (level: number, start: number): [string, TreeSummary] => [`${level}:${start}`, { level, start, text: `S${level}:${start}`, inputHash: "h", lines: 16 << level, firstAt: 0, lastAt: 0 }];
    const fresh = new Map([s(0, 0), s(0, 16), s(1, 0), s(0, 32)]);
    const items = cover(lines, fresh, 55);
    const shape = items.map((i) => (i.kind === "summary" ? `S${i.summary.level}:${i.summary.start}` : `L${i.line.seq}`));
    // [0,32) as one level-1 summary, [32,48) as level 0, then the block the cut falls inside, line by line.
    expect(shape).toEqual(["S1:0", "S0:32", ...Array.from({ length: 7 }, (_, i) => `L${48 + i}`)]);
    // A block not summarised yet is read line by line.
    expect(cover(lines, new Map([s(0, 0)]), 32).map((i) => (i.kind === "summary" ? "S" : "L")).join("")).toBe(`S${"L".repeat(16)}`);
  });

  test("the service folds lines into summaries, and Rebuild makes the same tree again from the lines", async () => {
    const s = setup([RYE_OWNER]);
    s.chats.upsertMany(Array.from({ length: 34 }, (_, i) => chat(`c${String(i).padStart(2, "0")}`, 60 + (34 - i), [{ text: `answer ${i}` }])));
    await s.service.sweep();
    const tree = () => {
      const st = JournalStore.open(s.dataDir)!;
      const out = st.summaries(RYE_OWNER).map((x) => `${x.level}:${x.start}:${x.inputHash}:${x.lines}`);
      st.close();
      return out;
    };
    const first = tree();
    expect(first.map((k) => k.split(":").slice(0, 2).join(":"))).toEqual(["0:0", "0:16", "1:0"]);
    // Two level-0 summaries, one level-1 from both halves.
    expect(s.calls.summaries).toBe(3);
    // Nothing changed: nothing is made again.
    await s.service.sweep();
    expect(s.calls.summaries).toBe(3);
    expect(s.service.rebuild(RYE_OWNER)).toBe(3);
    await s.service.sweep();
    expect(tree()).toEqual(first);
    expect(s.calls.summaries).toBe(6);
  });
});

describe("the glimpse", () => {
  test("the last 15 lines word for word, the rest through summaries, under the cap, never the chat it is for", async () => {
    const s = setup([RYE_OWNER], {
      // A line of a typical length (the model is asked for at most 160 characters).
      line: async ({ title }) => `${title.slice(5)}: replica lag from the nightly vacuum; suggested moving it to 3am`,
      summary: async ({ lines }) => `Mostly orders-db and replica lag across ${lines.length} items: vacuum timing, a slow ALTER on orders, the invoice export format (CSV), and checkout 504s from Stripe timeouts.`,
    });
    s.chats.upsertMany(Array.from({ length: 60 }, (_, i) => chat(`chat-${String(i).padStart(3, "0")}-0000`, 60 + (60 - i) * 60 * 24, [{ text: `answer ${i}` }])));
    await s.service.sweep();
    const glimpse = s.service.glimpse(RYE_OWNER, "sess-chat-059-0000");
    const lines = glimpse.split("\n");
    expect(lines[0]).toBe(GLIMPSE_HEAD);
    expect(glimpse.length).toBeLessThanOrEqual(GLIMPSE_MAX_CHARS);
    // The chat being answered in is not in its own glimpse.
    expect(glimpse).not.toContain("chat-059-0000:");
    expect(glimpse).toContain("chat-058-0000:");
    // Each line carries a short id read_chat_tool opens.
    expect(glimpse).toMatch(/\(id chat-058\)$/m);
    const recent = lines.filter((l) => / · chat-/.test(l));
    const summaries = lines.filter((l) => / chats: /.test(l));
    expect(recent.length).toBeLessThanOrEqual(GLIMPSE_RECENT);
    expect(summaries.length).toBeGreaterThan(0);
    // Measured for the report.
    console.log(`[journal test] glimpse: ${glimpse.length} characters (~${Math.ceil(glimpse.length / 4)} tokens), ${recent.length} lines, ${summaries.length} summaries\n${glimpse}`);
  });

  test("dropping the oldest when over the cap says how many and how to find them", () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ text: `- Dec ${i % 28 + 1} · ${"x".repeat(150)} (id c${i})`, chats: 1, firstAt: NOW - (40 - i) * DAY }));
    const out = renderGlimpse(items, NOW, "UTC");
    expect(out.length).toBeLessThanOrEqual(GLIMPSE_MAX_CHARS);
    expect(out).toMatch(/- \(\d+ earlier chats left out: search_chats_tool\(until="2026-\d\d-\d\d"\) lists them\)/);
    expect(out).toContain("(id c39)");
    expect(renderGlimpse([], NOW, "UTC")).toBe("");
  });

  test("each owner has its own journal: an agent sees the chats it answered in, Rye its own", async () => {
    const s = setup([RYE_OWNER, "agt_m"]);
    s.chats.upsertMany([
      chat("rye-only", 90, [{ text: "Rye answered." }]),
      chat("marvin-only", 80, [{ text: "Marvin answered.", agentId: "agt_m" }]),
      chat("both", 70, [{ text: "Rye first." }, { text: "Then Marvin.", agentId: "agt_m" }]),
    ]);
    await s.service.sweep();
    const rye = s.service.glimpse(RYE_OWNER, "sess-new");
    const marvin = s.service.glimpse("agt_m", "sess-new");
    expect(rye).toContain("Chat rye-only");
    expect(rye).toContain("Chat both");
    expect(rye).not.toContain("Chat marvin-only");
    expect(marvin).toContain("Chat marvin-only");
    expect(marvin).toContain("Chat both");
    expect(marvin).not.toContain("Chat rye-only");
    // Switched off: nothing, though its lines stay.
    s.on.delete("agt_m");
    expect(s.service.glimpse("agt_m", "sess-new")).toBe("");
  });

  test("the loop's turn: the glimpse with the chats tools on a first turn, nothing otherwise", async () => {
    const s = setup([RYE_OWNER]);
    s.chats.upsertMany([chat("a", 60, [{ text: "found it" }])]);
    await s.service.sweep();
    setJournalForTests(s.service);
    try {
      const base = { lean: false, authoring: false, history: [] as Message[], speaker: "Rye", owner: RYE_OWNER, sessionId: "sess-new" };
      const first = journalForTurn(base);
      expect(first.note).toContain("Chat a");
      expect(first.groups).toEqual([JOURNAL_TOOL_GROUP]);
      expect(JOURNAL_TOOL_GROUP).toBe("chats");
      // The head sends the agent to the old chat, not back to the work.
      expect(first.note).toContain("open that chat with read_chat_tool");
      expect(first.note).toContain("don't redo the investigation unless they ask you to");
      const later = [{ role: "user", content: "hi", timestamp: 0 }, { role: "assistant", content: [{ type: "text", text: "hi" }], speaker: "Rye" }] as unknown as Message[];
      const none = { note: "", groups: [] };
      expect(journalForTurn({ ...base, history: later })).toEqual(none);
      expect(journalForTurn({ ...base, lean: true })).toEqual(none);
      expect(journalForTurn({ ...base, authoring: true })).toEqual(none);
      // Off (the search arm, and every Rye by default): no glimpse and no extra tools.
      s.on.delete(RYE_OWNER);
      expect(journalForTurn(base)).toEqual(none);
    } finally {
      setJournalForTests(null);
    }
    // No journal running at all (tests, scripts): nothing.
    expect(journalForTurn({ lean: false, authoring: false, history: [], speaker: "Rye", owner: RYE_OWNER, sessionId: "x" })).toEqual({ note: "", groups: [] });
  });

  test("given on a speaker's first turn in a chat only", () => {
    const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
    const reply = (speaker?: string) => ({ role: "assistant", content: [{ type: "text", text: "hi" }], speaker }) as unknown as Message;
    expect(firstTurnOf([], "Rye")).toBe(true);
    expect(firstTurnOf([user("hi"), reply("Rye")], "Rye")).toBe(false);
    // A hand-off: Marvin answers here for the first time.
    expect(firstTurnOf([user("hi"), reply("Rye")], "Marvin (@marvin)")).toBe(true);
    expect(firstTurnOf([user("hi"), reply("Rye"), user("@marvin?"), reply("Marvin (@marvin)")], "Marvin (@marvin)")).toBe(false);
    // A reply saved before speakers were recorded may be anyone's; a compacted history may hide one.
    expect(firstTurnOf([user("hi"), reply()], "Marvin (@marvin)")).toBe(false);
    expect(firstTurnOf([user("[Context summary — the earlier part of this conversation has been summarized to save space:]\n\n…")], "Rye")).toBe(false);
  });
});

describe("on by default", () => {
  test("Rye's switch: on with no settings file, with a file that doesn't name it, and with the old `journal: false`; only turning it off is stored", () => {
    const dir = mkdtempSync(join(tmpdir(), "rye-journal-settings-"));
    try {
      const file = join(dir, "agent-settings.json");
      expect(existsSync(file)).toBe(false);
      expect(readAgentSettings(file).journal).toBe(true);
      expect(DEFAULT_AGENT_SETTINGS.journal).toBe(true);
      writeFileSync(file, JSON.stringify({ autoRoute: true }));
      expect(readAgentSettings(file)).toMatchObject({ autoRoute: true, journal: true });
      // For a day the default was off and every save wrote `journal: false`: those installs get it on too.
      writeFileSync(file, JSON.stringify({ autoRoute: true, journal: false }));
      expect(readAgentSettings(file).journal).toBe(true);
      // Saving other settings writes nothing about the journal.
      writeAgentSettings({ chattiness: "high" }, file);
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("rememberChats");
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("journal");
      // Turned off: stored as `rememberChats: false`, kept by later saves; turned on again: gone from the file.
      expect(writeAgentSettings({ journal: false }, file).journal).toBe(false);
      expect(JSON.parse(readFileSync(file, "utf8")).rememberChats).toBe(false);
      writeAgentSettings({ autoRoute: false }, file);
      expect(readAgentSettings(file).journal).toBe(false);
      expect(writeAgentSettings({ journal: true }, file).journal).toBe(true);
      expect(JSON.parse(readFileSync(file, "utf8"))).not.toHaveProperty("rememberChats");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an agent's switch: on unless turned off, kept by updates that don't name it, on for agents made before it existed", () => {
    const dir = mkdtempSync(join(tmpdir(), "rye-journal-agents-"));
    try {
      const path = join(dir, "agents.db");
      const store = new AgentStore(path);
      const marvin = store.create({ name: "Marvin", instructions: "x" });
      expect(marvin.journal).toBe(true);
      const off = store.update(marvin.id, { journal: false })!;
      expect(off.journal).toBe(false);
      expect(store.update(marvin.id, { description: "changed" })!.journal).toBe(false);
      expect(store.update(marvin.id, { journal: true })!.journal).toBe(true);
      expect(store.create({ name: "Jibbles", instructions: "y", journal: false }).journal).toBe(false);
      store.close();
      // A database from before the switch (no journal_off column), and one from the day it was off by default (a
      // `journal` column of 0s): both read as on.
      const old = new Database(path);
      old.exec("ALTER TABLE agents DROP COLUMN journal_off");
      old.exec("ALTER TABLE agents ADD COLUMN journal INTEGER NOT NULL DEFAULT 0");
      old.close();
      const reopened = new AgentStore(path);
      expect(reopened.list().map((a) => a.journal)).toEqual([true, true]);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("PII mode", () => {
  test("a line from a chat in PII mode is stored masked, carried into another PII chat as its tokens, shown real elsewhere", async () => {
    const s = setup([RYE_OWNER], { line: async () => "Refund for jane.doe@acme.com: issued, confirmed by phone +1 415 555 0142" });
    const pii = testPiiService(s.dataDir);
    setPiiServiceForTests(pii);
    pii.setChat("sess-a", true);
    pii.setChat("sess-b", true);
    pii.setChat("sess-c", false);
    s.chats.upsertMany([chat("a", 60, [{ user: "refund jane.doe@acme.com please", text: "Done for jane.doe@acme.com." }])]);
    await s.service.sweep();

    const st = JournalStore.open(s.dataDir)!;
    const stored = st.line("a")!;
    st.close();
    // At rest: tokens of chat a's own vault, no value.
    expect(stored.text).not.toContain("jane");
    expect(stored.text).not.toContain("acme.com");
    expect(stored.text).not.toContain("555 0142");
    const prefixA = pii.prefixOf("sess-a")!;
    expect(stored.text).toContain(`_${prefixA}_`);

    // Read from chat b (in PII mode): tokens of b's vault, never a's, never a value.
    const inB = withPiiScope(pii.scopeForSession("sess-b", null), () => s.service.glimpse(RYE_OWNER, "sess-b"));
    expect(inB).not.toContain("jane");
    expect(inB).not.toContain(`_${prefixA}_`);
    expect(inB).toContain(`_${pii.prefixOf("sess-b")}_`);
    // Read from chat c (not in PII mode): the values, as chat a's own reader would see them.
    const inC = withPiiScope(null, () => s.service.glimpse(RYE_OWNER, "sess-c"));
    expect(inC).toContain("jane.doe@acme.com");
  });
});
