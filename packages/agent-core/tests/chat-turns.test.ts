import { describe, expect, test } from "bun:test";
import { chatRequestKind, runTurns, turnModelFor, type RunTurnsOptions, type TurnOutcome } from "../src/agents/turns.js";
import { QuickRewindSchema, rewindPlan, StoredRewindSchema } from "../src/chat/rewind.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ChatStore } from "../src/chat/store.js";
import { openTurnSave, type TurnSaveDeps } from "../src/chat/save-turn.js";

const outcome = (patch: Partial<TurnOutcome> = {}): TurnOutcome => ({
  text: "reply",
  stoppedEarly: false,
  finalSessionId: "s1",
  ended: true,
  ...patch,
});

/** Runs the turns with a fake first turn and records what was sent after it. */
async function run(first: TurnOutcome, opts: Partial<RunTurnsOptions> = {}) {
  const done: string[] = [];
  let followedUp = false;
  await runTurns({
    canFollowUp: true,
    first: async () => first,
    followUps: async () => {
      followedUp = true;
      return "s2";
    },
    aborted: () => false,
    sendDone: async (id) => void done.push(id),
    ...opts,
  });
  return { done, followedUp };
}

describe("runTurns", () => {
  // Regression: with agent replies on, a turn paused at the tool-round limit sent `pause` and then
  // closed the stream without `done`, so the web app showed no Continue and lost the reply.
  test("a first turn paused at the tool-round limit still gets its done, with no follow-ups", async () => {
    const { done, followedUp } = await run(outcome({ stoppedEarly: true, ended: true }));
    expect(done).toEqual(["s1"]);
    expect(followedUp).toBe(false);
  });

  test("a first turn that asked the user also gets its done", async () => {
    expect((await run(outcome({ stoppedEarly: true, ended: true }))).done).toEqual(["s1"]);
  });

  test("an error ends the stream without done", async () => {
    const { done, followedUp } = await run(outcome({ stoppedEarly: true, ended: false }));
    expect(done).toEqual([]);
    expect(followedUp).toBe(false);
  });

  test("a finished first turn runs the follow-ups, then one done for the last turn", async () => {
    const { done, followedUp } = await run(outcome());
    expect(followedUp).toBe(true);
    expect(done).toEqual(["s2"]);
  });

  test("without follow-ups the first turn sends its own done, so none is added", async () => {
    expect((await run(outcome({ stoppedEarly: true }), { canFollowUp: false })).done).toEqual([]);
    expect((await run(outcome(), { canFollowUp: false })).done).toEqual([]);
  });

  test("a cancelled run sends no done", async () => {
    expect((await run(outcome({ stoppedEarly: true }), { aborted: () => true })).done).toEqual([]);
    expect((await run(outcome(), { aborted: () => true })).done).toEqual([]);
  });
});

describe("turnModelFor", () => {
  test("an agent with its own model runs on it, whatever model the chat sent", () => {
    expect(turnModelFor("claude-sonnet-5-5", { model: "claude-haiku-5-5" })).toBe("claude-haiku-5-5");
    expect(turnModelFor(undefined, { model: "gpt-6" })).toBe("gpt-6");
  });
  test("without one (or for Rye), the request's model, else the default", () => {
    expect(turnModelFor("claude-sonnet-5-5", { model: "" })).toBe("claude-sonnet-5-5");
    expect(turnModelFor("claude-sonnet-5-5", { model: "   " })).toBe("claude-sonnet-5-5");
    expect(turnModelFor("claude-sonnet-5-5", null)).toBe("claude-sonnet-5-5");
    expect(turnModelFor(undefined, undefined)).toBeUndefined();
    expect(turnModelFor("", {})).toBeUndefined();
  });
});

describe("chatRequestKind", () => {
  const plain = { authoring: false, quick: false, tags: true, autoRoute: true };

  test("a plain chat takes tags, auto-routing and follow-ups", () => {
    expect(chatRequestKind({})).toEqual(plain);
    expect(chatRequestKind({ system_prompt_suffix: "   " })).toEqual(plain);
  });

  test("an authoring chat is never routed to agents", () => {
    expect(chatRequestKind({ system_prompt_suffix: "Edit this SOP" })).toEqual({ authoring: true, quick: false, tags: false, autoRoute: false });
  });

  test("a quick chat takes the user's tags but never auto-routes or follows up", () => {
    expect(chatRequestKind({ quick: true })).toEqual({ authoring: false, quick: true, tags: true, autoRoute: false });
  });

  test("only a literal true makes a quick chat", () => {
    for (const quick of ["true", 1, "yes", null, false]) expect(chatRequestKind({ quick })).toEqual(plain);
  });
});

describe("rewindPlan", () => {
  const msgs = [
    { role: "user", content: "first", id: "t1" },
    { role: "assistant", content: "one" },
    { role: "user", content: "second", id: "t2" },
    { role: "assistant", content: "two" },
  ];

  test("keeps the turns before the user message and slices exactly when the dropped turns are tagged", () => {
    expect(rewindPlan(msgs, 2)).toEqual({
      kept: [
        { role: "user", content: "first", id: "t1" },
        { role: "assistant", content: "one", id: undefined },
      ],
      exact: true,
    });
  });

  test("an untagged dropped user turn means rebuilding", () => {
    const untagged = [...msgs.slice(0, 2), { role: "user", content: "second" }, msgs[3]];
    expect(rewindPlan(untagged, 2)).toMatchObject({ exact: false });
  });

  test("the index must name a user message", () => {
    expect(rewindPlan(msgs, 1)).toEqual({ error: "Rewind index must point at a user message" });
    expect(rewindPlan(msgs, 9)).toEqual({ error: "Rewind index must point at a user message" });
  });

  test("a quick chat's rewind sends its messages; a stored chat's names itself", () => {
    expect(QuickRewindSchema.safeParse({ index: 2, messages: msgs }).success).toBe(true);
    expect(QuickRewindSchema.safeParse({ chat_id: "c1", index: 2 }).success).toBe(false);
    expect(StoredRewindSchema.safeParse({ chat_id: "c1", index: 2 }).success).toBe(true);
    expect(StoredRewindSchema.safeParse({ index: 2, messages: msgs }).success).toBe(false);
  });
});

describe("save: true (chat/save-turn.ts): the request's events written into the chat", () => {
  function temp() {
    const dir = mkdtempSync(join(tmpdir(), "rye-save-turn-"));
    const chats = new ChatStore(join(dir, "chats.db"), null, null);
    const changes: Array<[string, boolean]> = [];
    let clock = 1_000;
    let ids = 0;
    const titled: string[] = [];
    const deps: TurnSaveDeps = {
      chats,
      changed: (id, working) => void changes.push([id, working]),
      title: async () => "Orders by region",
      setTitle: (id, title) => void (chats.setTitle(id, title), titled.push(title)),
      now: () => (clock += 10),
      newId: () => `id-${++ids}`,
    };
    return { dir, chats, deps, changes, titled };
  }

  test("a new chat with a hand-off: each agent's reply is its own, routed as streamed, and the chat is titled", async () => {
    const t = temp();
    try {
      const save = openTurnSave(t.deps, { sessionId: "s1", shown: "@marvin how many orders?", turnId: "t1", model: "m1", env: "default" });
      if ("error" in save) throw new Error(save.error);
      expect(save.start()).toBe(true);
      // The chat is in the list at once, with the user's message and an empty reply.
      expect(t.chats.get(save.chatId)?.messages).toHaveLength(2);
      for (const ev of [
        { type: "session", session_id: "s1" },
        { type: "agent", agent_id: "agt_marvin", slug: "marvin", name: "Marvin", routed: "tag" },
        { type: "iter_start" },
        { type: "tool_start", name: "sql_query_tool", args: { sql: "SELECT 1" } },
        { type: "tool_result", name: "sql_query_tool", content: "42" },
        { type: "iter_start" },
        { type: "token", content: "42 orders. @jibbles can you check returns?" },
        { type: "reply_done", session_id: "s1" },
        { type: "agent_turn_start", agent_id: "agt_jibbles", slug: "jibbles", name: "Jibbles", routed: "handoff" },
        { type: "iter_start" },
        { type: "token", content: "3 returns." },
        { type: "done", session_id: "s1" },
      ]) save.apply(ev);
      save.finish();
      await Bun.sleep(0);
      const stored = t.chats.get(save.chatId)!;
      const [question, marvin, jibbles] = stored.messages as any[];
      expect(question).toMatchObject({ role: "user", content: "@marvin how many orders?", id: "t1" });
      expect(marvin).toMatchObject({ role: "assistant", agentId: "agt_marvin", content: "42 orders. @jibbles can you check returns?", meta: { routed: "tag", status: "done" } });
      expect(marvin.turns[0].toolCalls).toEqual([{ name: "sql_query_tool", args: { sql: "SELECT 1" }, result: "42" }]);
      expect(jibbles).toMatchObject({ role: "assistant", agentId: "agt_jibbles", content: "3 returns.", meta: { routed: "handoff", status: "done" } });
      expect(stored.messages).toHaveLength(3);
      expect(stored.title).toBe("Orders by region");
      expect(t.titled).toEqual(["Orders by region"]);
      // Tabs were told while it worked, and when it stopped.
      expect(t.changes[0]).toEqual([save.chatId, true]);
      expect(t.changes.at(-1)).toEqual([save.chatId, false]);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  test("continuing a web chat: its paused reply is resumed, a question becomes the chat's, a stopped turn is closed", () => {
    const t = temp();
    try {
      t.chats.upsert({ id: "w1", title: "Web chat", sessionId: "ws", updatedAt: 1, messages: [{ role: "user", content: "go" }, { role: "assistant", content: "", paused: true }] });
      const cont = openTurnSave(t.deps, { chatId: "w1", sessionId: "ws", shown: "Continue", continue: true });
      if ("error" in cont) throw new Error(cont.error);
      cont.start();
      cont.apply({ type: "prompt", prompt_type: "choice", question: "Allow lookup?", options: ["Allow once", "Deny"], prompt_id: "p1" });
      cont.apply({ type: "done" });
      cont.finish();
      let stored = t.chats.get("w1")!;
      expect((stored.messages as any[])[1].paused).toBe(false);
      expect((stored.messages as any[])[2]).toMatchObject({ role: "user", content: "Continue", kind: "continue" });
      expect(stored.pendingPrompt).toMatchObject({ id: "p1", question: "Allow lookup?" });
      // The approval answered from the terminal, then the connection closes mid-reply (Ctrl+C).
      const answer = openTurnSave(t.deps, { chatId: "w1", sessionId: "ws", shown: "Allow once" });
      if ("error" in answer) throw new Error(answer.error);
      answer.start();
      answer.apply({ type: "token", content: "Looking" });
      answer.finish();
      stored = t.chats.get("w1")!;
      expect(stored.pendingPrompt).toBeUndefined();
      expect((stored.messages as any[]).at(-2)).toMatchObject({ content: "Allow once", kind: "approval" });
      expect((stored.messages as any[]).at(-1)).toMatchObject({ content: "Looking", meta: { status: "stopped" } });
      // Wrong session, unknown chat, a code chat: refused before anything is written.
      expect(openTurnSave(t.deps, { chatId: "w1", sessionId: "other", shown: "x" })).toMatchObject({ code: "session_mismatch", status: 409 });
      expect(openTurnSave(t.deps, { chatId: "nope", sessionId: "ws", shown: "x" })).toMatchObject({ status: 404 });
      t.chats.createKindChat({ id: "k1", title: "Code", sessionId: "ks", updatedAt: 1, messages: [] }, { kind: "code" });
      expect(openTurnSave(t.deps, { chatId: "k1", sessionId: "ks", shown: "x" })).toMatchObject({ code: "kind" });
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});
