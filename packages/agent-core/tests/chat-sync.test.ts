/**
 * Chats in sync between the web app and the CLI (docs/design/cli.md §3.2): the revision, stale saves, the server's
 * own writes, old tabs that send no revision, and (in a process of its own, through the real routes) `save: true`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ChatStore, isStaleSave, type ChatHistoryRecord } from "../src/chat/store.js";

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function store(): ChatStore {
  const dir = mkdtempSync(join(tmpdir(), "rye-chat-sync-"));
  cleanup.push(dir);
  // No embedders: nothing here is searched by meaning.
  return new ChatStore(join(dir, "chats.db"), null, null);
}

const user = (content: string) => ({ role: "user", content });
const reply = (content: string) => ({ role: "assistant", content });
const chat = (messages: unknown[], extra: Record<string, unknown> = {}) => ({ id: "c1", title: "Orders", sessionId: "s1", updatedAt: 1000, messages, ...extra });

describe("the revision", () => {
  test("bumped by every write that changes the messages or the question, not by details", () => {
    const s = store();
    const first = s.upsert(chat([user("hi")])) as ChatHistoryRecord;
    expect(first.revision).toBe(1);
    // Same messages, another title: details only.
    expect((s.upsert(chat([user("hi")], { title: "Renamed", baseRevision: 1 })) as ChatHistoryRecord).revision).toBe(1);
    expect((s.upsert(chat([user("hi"), reply("hello")], { baseRevision: 1 })) as ChatHistoryRecord).revision).toBe(2);
    const asked = { id: "p1", type: "text", question: "Which year?" };
    expect((s.upsert(chat([user("hi"), reply("hello")], { baseRevision: 2, pendingPrompt: asked })) as ChatHistoryRecord).revision).toBe(3);
    expect(s.get("c1")?.revision).toBe(3);
    expect(s.summaries()[0].revision).toBe(3);
    expect(s.setServerMessages("c1", [user("hi"), reply("hello"), user("2024"), reply("Done.")])?.revision).toBe(4);
    expect(s.appendMessage("c1", user("thanks"))?.revision).toBe(5);
    expect(s.cutMessages("c1", 2)).toBe(6);
    expect(s.get("c1")?.messages).toEqual([user("hi"), reply("hello")]);
    expect(s.setTitle("c1", "Order count")).toBe(true);
    expect(s.get("c1")).toMatchObject({ title: "Order count", revision: 6 });
  });

  test("a save naming an older revision is refused whole and gets the stored chat back", () => {
    const s = store();
    s.upsert(chat([user("hi"), reply("hello")]));
    // The CLI writes a turn.
    s.setServerMessages("c1", [user("hi"), reply("hello"), user("from the terminal"), reply("answered")]);
    const stale = s.upsert(chat([user("hi"), reply("hello"), user("from a tab")], { baseRevision: 1, title: "Tab's title" }));
    expect(isStaleSave(stale)).toBe(true);
    if (!isStaleSave(stale)) throw new Error("unreachable");
    expect(stale.chat.messages).toEqual([user("hi"), reply("hello"), user("from the terminal"), reply("answered")]);
    // Nothing was written: not the messages, not the title.
    expect(s.get("c1")).toMatchObject({ title: "Orders", revision: 2 });
    // Saved from the current copy, it lands.
    const saved = s.upsert(chat([...stale.chat.messages, user("from a tab")], { baseRevision: 2 }));
    expect(saved).toMatchObject({ revision: 3 });
    expect(s.get("c1")?.messages).toHaveLength(5);
  });

  test("a new chat takes any base; a details-only save never needs one", () => {
    const s = store();
    expect(s.upsert(chat([user("hi")], { baseRevision: 0 }))).toMatchObject({ revision: 1 });
    s.setServerMessages("c1", [user("hi"), reply("hello")]);
    // A rename from a tab holding no messages (partial): no base, and the messages are kept.
    const renamed = s.upsert({ id: "c1", title: "Renamed", sessionId: "s1", updatedAt: 5 });
    expect(isStaleSave(renamed)).toBe(false);
    expect(s.get("c1")).toMatchObject({ title: "Renamed", messages: [user("hi"), reply("hello")], revision: 2 });
  });
});

describe("tabs from before revisions (no baseRevision)", () => {
  test("ordinary web chats save as before while the server never wrote them", () => {
    const s = store();
    s.upsert(chat([user("hi")]));
    s.upsert(chat([user("hi"), reply("hello")]));
    s.upsert(chat([user("hi"), reply("hello"), user("more")]));
    expect(s.get("c1")?.messages).toHaveLength(3);
    // Several at once too.
    expect(s.upsertMany([chat([user("hi")], { id: "c2", sessionId: "s2" })])).toHaveLength(1);
  });

  test("once the server wrote the chat (a CLI turn), their saves with messages are refused, and lose nothing", () => {
    const s = store();
    s.upsert(chat([user("hi"), reply("hello")]));
    s.setServerMessages("c1", [user("hi"), reply("hello"), user("cli"), reply("cli reply")]);
    const old = s.upsert(chat([user("hi"), reply("hello"), user("old tab")]));
    expect(isStaleSave(old)).toBe(true);
    expect(s.upsertMany([chat([user("hi")])])).toHaveLength(0);
    expect(s.get("c1")?.messages).toEqual([user("hi"), reply("hello"), user("cli"), reply("cli reply")]);
  });

  test("their details still save, but an older copy can't bring back an answered question or turn the clock back", () => {
    const s = store();
    const asked = { id: "p1", type: "text", question: "Which year?" };
    s.upsert(chat([user("hi"), reply("Which year?")], { pendingPrompt: asked }));
    // Answered from the terminal: the question is cleared and the chat moves on.
    s.setServerMessages("c1", [user("hi"), reply("Which year?"), user("2024"), reply("42")], { pendingPrompt: null }, 9_000);
    s.upsert({ id: "c1", title: "Renamed", sessionId: "s1", updatedAt: 2_000, pendingPrompt: asked, unread: true });
    const stored = s.get("c1");
    expect(stored).toMatchObject({ title: "Renamed", unread: true, updatedAt: 9_000 });
    expect(stored?.pendingPrompt).toBeUndefined();
    expect(stored?.messages).toHaveLength(4);
  });
});

describe("partial chats and kinds keep their rules", () => {
  test("a partial chat's save (no messages) keeps the stored messages, revision or not", () => {
    const s = store();
    s.upsert(chat([user("a"), reply("b")]));
    s.setServerMessages("c1", [user("a"), reply("b"), user("c"), reply("d")]);
    s.upsert({ id: "c1", title: "T", sessionId: "s1", updatedAt: 1, baseRevision: 0 });
    expect(s.get("c1")?.messages).toHaveLength(4);
  });

  test("a run chat's messages stay the server's whatever a client sends", () => {
    const s = store();
    s.createKindChat({ id: "r1", title: "Run", sessionId: "rs", updatedAt: 1, messages: [user("go")] }, { kind: "run" });
    s.upsert({ id: "r1", title: "Run", sessionId: "rs", updatedAt: 2, messages: [], baseRevision: 99 });
    expect(s.get("r1")?.messages).toEqual([user("go")]);
  });

  test("a server-made chat (createChat) is server-written from the start, and can't be made twice", () => {
    const s = store();
    const made = s.createChat({ id: "n1", title: "New", sessionId: "ns", updatedAt: 1, messages: [user("from the cli")] });
    expect(made?.revision).toBe(1);
    expect(s.createChat({ id: "n1", title: "Again", sessionId: "ns", updatedAt: 2, messages: [] })).toBeNull();
    expect(isStaleSave(s.upsert({ id: "n1", title: "New", sessionId: "ns", updatedAt: 3, messages: [] }))).toBe(true);
    expect(s.get("n1")?.messages).toEqual([user("from the cli")]);
  });
});

describe("through the real routes (a process of its own)", () => {
  test("save: true writes the turn, busy sessions are refused, a stale PUT gets 409 with the stored chat", () => {
    const root = mkdtempSync(join(tmpdir(), "rye-chat-sync-run-"));
    cleanup.push(root);
    const data = join(root, "data");
    const cfg = join(root, "config");
    Bun.spawnSync(["mkdir", "-p", data, cfg]);
    writeFileSync(join(cfg, "config.toml"), ['web_url = "http://127.0.0.1:8381/"', "", "[decision]", 'provider = "off"', ""].join("\n"));
    const outFile = join(root, "result.json");
    const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "chat-sync-run.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        TMPDIR: process.env.TMPDIR ?? "",
        RYE_DATA_DIR: data,
        RYE_CONFIG_DIR: cfg,
        RYE_PII_KEYCHAIN: "0",
        RYE_PII_FAKE_MODEL: "1",
        RYE_TASKS_NATIVE_NOTIFICATIONS: "0",
        RYE_OLLAMA_BASE_URL: "http://127.0.0.1:9",
        NODE_ENV: "test",
        CHAT_SYNC_OUT: outFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error(`the run failed (exit ${proc.exitCode}):\n${`${proc.stdout.toString()}\n${proc.stderr.toString()}`.slice(-4000)}`);
    const r = JSON.parse(readFileSync(outFile, "utf8")) as Record<string, any>;

    expect(r.webUrl).toBe("http://127.0.0.1:8381");
    // A new chat from the CLI: the session event names it, it is in the list with both messages, titled.
    expect(r.first.chatId).toBeString();
    expect(r.first.ended).toBe("done");
    expect(r.afterFirst.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    expect(r.afterFirst.messages[0].content).toBe("hello from the terminal");
    expect(r.afterFirst.messages[1].content).toContain("hello from the terminal");
    expect(r.afterFirst.messages[1].meta).toMatchObject({ status: "done" });
    expect(r.afterFirst.revision).toBeGreaterThan(0);
    expect(r.listed).toBe(true);
    // A `chats` event went out for the tabs, saying the chat was being worked in, then that it wasn't.
    expect(r.events.some((e: any) => e.chatId === r.first.chatId && e.running.includes(r.first.chatId))).toBe(true);
    expect(r.events.at(-1).running).toEqual([]);
    // A question asked in a saved turn is the chat's; answering it from the terminal clears it and is drawn as an answer.
    expect(r.asked.pendingPrompt).toMatchObject({ question: "Which year?" });
    expect(r.answered.pendingPrompt).toBeUndefined();
    expect(r.answered.messages.at(-2)).toMatchObject({ role: "user", content: "2024", kind: "answer" });
    // The session event says where each reply sits (the CLI links to `/c/<id>?m=<index>`).
    expect(r.first.messageIndex).toBe(1);
    expect(r.answerIndex).toBe(r.answered.messages.length - 1);
    // A tab holding the copy from before the CLI's turns: its save is refused with the stored chat, nothing lost.
    expect(r.stalePut.status).toBe(409);
    expect(r.stalePut.body.code).toBe("stale");
    expect(r.stalePut.body.chat.messages).toHaveLength(r.answered.messages.length);
    expect(r.afterStale.messages).toHaveLength(r.answered.messages.length);
    // Saved from the current revision it lands, and the new revision comes back.
    expect(r.currentPut.status).toBe(200);
    expect(r.currentPut.body.revision).toBe(r.answered.revision + 1);
    // A second run in a busy session is refused.
    expect(r.busy.status).toBe(409);
    expect(r.busy.body.code).toBe("busy");
    // An unknown chat, and a run chat, can't be saved into.
    expect(r.unknownChat).toBe(404);
    // A message sent from a copy that hasn't seen a CLI turn is refused with the chat; the tab's own saves don't count.
    expect(r.staleSend.status).toBe(409);
    expect(r.staleSend.body).toMatchObject({ code: "stale", chat: { id: r.webChatId } });
    expect(r.ownSend).toBe(200);
    // An edit made in an old copy is refused; from the current one, the stream says the new revision first.
    expect(r.staleRewind.status).toBe(409);
    expect(r.rewind.first).toMatchObject({ type: "chat_revision", chat_id: r.webChatId });
  }, 60_000);
});
