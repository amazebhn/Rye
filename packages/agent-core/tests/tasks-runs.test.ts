import { afterEach, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { applyRunEvent, closeReply, lastReplyText, startReply, type RunEvent, type RunMessage, type Task, type TaskEvent } from "@rye/shared";
import { Hono } from "hono";
import { CONTINUE_MESSAGE } from "../src/agent/continue.js";
import type { AgentEvent } from "../src/agent/loop.js";
import type { AgentDefinition } from "../src/agents/store.js";
import { agentTurns } from "../src/chat/agent-turns.js";
import { BackgroundRunError, BackgroundRuns, mayDeleteChat, type RunTurn, type TurnInput } from "../src/chat/background.js";
import { ChatKindRegistry, kindChatTurn, runChatKind } from "../src/chat/kinds.js";
import { ChatStore } from "../src/chat/store.js";
import { getRunContext } from "../src/run-context.js";
import { fakeTaskAgent } from "../src/tasks/fake-agent.js";
import { tasksRoutes } from "../src/tasks/routes.js";
import { firstLine, readableRunError, taskPrompt } from "../src/tasks/runs.js";
import type { TasksService } from "../src/tasks/service.js";
import { runTaskTool, setTaskToolService } from "../src/tools/tasks.js";
import { MINUTE, settle, tasks, type TempTasks } from "./tasks-test-utils.js";

/*
 * Background runs of tasks, with no model anywhere: `runTurn` is a script the test writes (the shape
 * of `scriptedCodeEngine`), so a turn says exactly what the test makes it say and waits where the
 * test holds it.
 */

const AGENTS = [
  { id: "agt_marvin", slug: "marvin", name: "Marvin" },
  { id: "agt_db", slug: "db", name: "Database Specialist" },
];

type Script = (input: TurnInput) => AsyncGenerator<RunEvent>;

/** A gate a script waits at until the test opens it (or the turn is stopped). */
function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const wait = (signal: AbortSignal) =>
    new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      signal.addEventListener("abort", () => resolve(false), { once: true });
      void opened.then(() => resolve(true));
    });
  return { open, wait };
}

/** A turn that says something and ends. */
const says = (text: string, before: RunEvent[] = []): Script =>
  async function* (input) {
    yield { type: "iter_start" };
    for (const event of before) yield event;
    yield { type: "token", content: text };
    yield { type: "usage", input_tokens: 100, output_tokens: 20, context_pct: 1, model: "test-model", provider: "test", cost_usd: 0.01 };
    yield { type: "done", session_id: input.sessionId };
  };

/** A turn that looks at the task, closes it with `complete_task_tool` (the real tool), and says so. */
const completes = (taskId: number, outcome: string, hold?: ReturnType<typeof gate>): Script =>
  async function* (input) {
    yield { type: "iter_start" };
    yield { type: "token", content: "Let me look." };
    yield { type: "tool_start", name: "read_task_tool", args: { id: taskId } };
    yield { type: "tool_result", name: "read_task_tool", content: runTaskTool("read_task_tool", { id: taskId }, { agentId: input.agentId ?? undefined }) };
    if (hold && !(await hold.wait(input.signal))) return;
    yield { type: "iter_start" };
    yield { type: "tool_start", name: "complete_task_tool", args: { id: taskId, outcome } };
    yield { type: "tool_result", name: "complete_task_tool", content: runTaskTool("complete_task_tool", { id: taskId, outcome }, { agentId: input.agentId ?? undefined }) };
    yield { type: "usage", input_tokens: 400, output_tokens: 60, context_pct: 2, model: "test-model", provider: "test", cost_usd: 0.03 };
    yield { type: "iter_start" };
    yield { type: "token", content: "All done." };
    yield { type: "done", session_id: input.sessionId };
  };

/** A turn that waits at a gate (so it is "running" for as long as the test likes), then answers. */
const holds = (hold: ReturnType<typeof gate>, text = "Finished."): Script =>
  async function* (input) {
    yield { type: "iter_start" };
    yield { type: "token", content: "Working…" };
    if (!(await hold.wait(input.signal))) return;
    yield { type: "token", content: ` ${text}` };
    yield { type: "done", session_id: input.sessionId };
  };

interface Rig {
  service: TasksService;
  background: BackgroundRuns;
  chats: ChatStore;
  scripts: Script[];
  calls: TurnInput[];
  events: TaskEvent[];
  /** Until nothing is queued or working anywhere. */
  quiet: () => Promise<void>;
  close: () => void;
}

const rigs: Rig[] = [];
afterEach(() => setTaskToolService(null));

/** A test with a throwaway data dir; turns it left waiting at a gate are stopped before the data goes. */
const bg = (fn: (t: TempTasks) => Promise<void>) =>
  tasks(async (t) => {
    try {
      await fn(t);
    } finally {
      const done = rigs.splice(0);
      for (const made of done) made.background.shutdown();
      await settle();
      for (const made of done) made.close();
    }
  });

function rig(t: TempTasks, options: { maxParallel?: number; tab?: boolean; chats?: ChatStore; runTurn?: RunTurn } = {}): Rig {
  const chats = options.chats ?? new ChatStore(join(dirname(t.dbPath), "chats.db"), null, null);
  const scripts: Script[] = [];
  const calls: TurnInput[] = [];
  const runTurn: RunTurn = (input) => {
    calls.push(input);
    const script = scripts.shift();
    if (!script) throw new Error("the test gave this turn no script");
    return script(input);
  };
  let n = 0;
  let service: TasksService;
  const background = new BackgroundRuns({
    chats,
    runTurn: options.runTurn ?? runTurn,
    maxParallel: () => options.maxParallel ?? 2,
    now: () => t.clock.now,
    newId: () => `id-${++n}-${Math.random().toString(36).slice(2, 8)}`,
    context: (chatId) => service.runs?.contextFor(chatId) ?? null,
  });
  service = t.service({
    agents: () => AGENTS,
    timeFormat: () => "12h",
    background,
    agentModel: (id) => (id === "agt_db" ? "db-model" : undefined),
    readLink: (link) => (link.type === "note" ? "The venue must sleep twelve." : null),
  });
  setTaskToolService({ tasks: service });
  const events: TaskEvent[] = [];
  const stopListening = options.tab === false ? () => {} : service.subscribe((event) => events.push(event));
  const made: Rig = {
    service,
    background,
    chats,
    scripts,
    calls,
    events,
    quiet: async () => {
      for (let i = 0; i < 50; i++) {
        await settle();
        const live = service.list({ status: "all" }).tasks.filter((task) => task.run && (task.run.state === "running" || task.run.state === "queued"));
        if (live.length === 0) return;
        await Promise.all(live.map((task) => Promise.race([background.idle(task.run!.chatId), settle()])));
      }
    },
    close: () => {
      stopListening();
      if (!options.chats) chats.close();
    },
  };
  rigs.push(made);
  return made;
}

const messagesOf = (r: Rig, chatId: string) => r.chats.get(chatId)!.messages as RunMessage[];

describe("building a reply from a turn's events", () => {
  test("steps, calls and their results, usage, and how it ended", () => {
    let messages = startReply([{ role: "user", content: "Check it", id: "t1" }], 1000, { agentId: "agt_marvin", model: "m" });
    const feed = (events: RunEvent[], at = 2000) => {
      for (const event of events) messages = applyRunEvent(messages, event, at);
    };
    feed([
      { type: "iter_start" },
      { type: "tool_pending", name: "sql_query_tool", title: "Run SQL query" },
      { type: "token", content: "Let me " },
      { type: "token", content: "look." },
      { type: "tool_start", name: "sql_query_tool", args: { query: "SELECT 1" } },
      { type: "tool_start", name: "sql_query_tool", args: { query: "SELECT 2" } },
      { type: "tool_result", name: "sql_query_tool", content: "two" },
      { type: "tool_result", name: "sql_query_tool", content: "one" },
      { type: "usage", input_tokens: 10, output_tokens: 5, context_pct: 1, model: "m2", provider: "p", cost_usd: 0.5 },
      { type: "iter_start" },
      { type: "iter_summary", content: "Ran two queries" },
      { type: "token", content: "It is fine." },
      { type: "usage", input_tokens: 1, output_tokens: 1, context_pct: 1, model: "m2", provider: "p", cost_usd: null },
      { type: "done", session_id: "s" },
    ]);
    expect(messages).toEqual([
      { role: "user", content: "Check it", id: "t1" },
      {
        role: "assistant",
        content: "It is fine.",
        toolCalls: [],
        agentId: "agt_marvin",
        // The latest call still waiting takes each result, as the web app files them.
        turns: [{ thinking: "Let me look.", toolCalls: [{ name: "sql_query_tool", args: { query: "SELECT 1" }, result: "one" }, { name: "sql_query_tool", args: { query: "SELECT 2" }, result: "two" }], summary: "Ran two queries" }],
        meta: { startedAt: 1000, model: "m2", provider: "p", firstTokenAt: 2000, inputTokens: 11, outputTokens: 6, llmCalls: 2, costUsd: 0.5, unpricedCalls: 1, finishedAt: 2000, status: "done" },
      },
    ]);
    expect(lastReplyText(messages)).toBe("It is fine.");
  });

  test("a pause, an error, and a turn that just stopped", () => {
    const base = startReply([], 1, {});
    const paused = applyRunEvent(applyRunEvent(base, { type: "pause", rounds: 25 }, 2), { type: "done" }, 3);
    expect(paused[0]).toMatchObject({ paused: true, pause: { rounds: 25 }, meta: { status: "done", finishedAt: 3 } });
    const failed = applyRunEvent(applyRunEvent(base, { type: "error", error: "model unreachable" }, 2), { type: "done" }, 3);
    expect(failed[0].meta).toEqual({ startedAt: 1, finishedAt: 2, status: "error", error: "model unreachable" });
    // No `done`, no `error`: closed where it stood. A reply already finished is left alone.
    expect(closeReply(base, 9)[0].meta).toEqual({ startedAt: 1, finishedAt: 9, status: "stopped" });
    expect(closeReply(paused, 9)).toBe(paused);
    // An event for a chat whose last message isn't a reply changes nothing.
    const none: RunMessage[] = [{ role: "user", content: "x" }];
    expect(applyRunEvent(none, { type: "token", content: "y" }, 1)).toBe(none);
    expect(lastReplyText(applyRunEvent(applyRunEvent(base, { type: "token", content: "Narration" }, 1), { type: "iter_start" }, 1))).toBe("Narration");
  });

  test("what the agent is told, and an outcome line", () => {
    // Told by its number (T-7), which is what the task tools take; not its id.
    const task = {
      id: 12, number: 7, title: "Book the venue", notes: "Two days in January.\n- [ ] Ask for a quote", links: [
        { type: "note", ref: "Offsite/Venues.md", title: "Venues" },
        { type: "url", ref: "https://example.com/lodge" },
        { type: "chat", ref: "old-run", title: "Run", run: 3 },
      ],
    } as unknown as Task;
    expect(taskPrompt(task, (link) => (link.type === "note" ? "Lodge A sleeps twelve.\nLodge B sleeps eight." : null))).toBe(
      [
        "You're working on a task from the user's Tasks page (task T-7). When it's done, call complete_task_tool with id T-7 and a short outcome; if you need the user, ask.",
        "",
        "# Book the venue",
        "",
        "Two days in January.\n- [ ] Ask for a quote",
        "",
        "Linked to the task:",
        "- Venues (note: Offsite/Venues.md):",
        "",
        "  > Lodge A sleeps twelve.",
        "  > Lodge B sleeps eight.",
        "",
        "- url: https://example.com/lodge",
      ].join("\n"),
    );
    expect(firstLine("**Booked** Lodge A for the 14th. They want a deposit by Friday.")).toBe("Booked Lodge A for the 14th.");
    expect(firstLine("\n\n## Result\nDone")).toBe("Result");
    expect(firstLine("")).toBe("");
  });

  test("a provider's JSON error reads as words on the card", () => {
    expect(readableRunError(`404: {"message":"model 'llama3.1' not found"}`)).toBe("model 'llama3.1' not found (404)");
    expect(readableRunError(`{"error":{"type":"overloaded_error","message":"Overloaded"}}`)).toBe("Overloaded");
    expect(readableRunError(`{"error":"bad key"}`)).toBe("bad key");
    expect(readableRunError("Connection refused")).toBe("Connection refused");
    expect(readableRunError("500: {not json}")).toBe("500: {not json}");
  });
});

describe("assigning a task to an agent runs it", () => {
  test("assign → run → complete: the chat is the server's, the task follows the run", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(completes(1, "Three new errors, all from the import job."));
    const created = r.service.create({ title: "Check checkout error rates", notes: "After the deploy.", assignee: "agt_marvin", links: [{ type: "note", ref: "Ops/Deploys.md" }] });
    // At once, before any turn has worked: queued, with its chat made and linked.
    expect(created.run).toMatchObject({ taskId: 1, assignee: "agt_marvin", state: "queued", startedAt: null, endedAt: null });
    const chatId = created.run!.chatId;
    expect(created.links).toEqual([{ type: "note", ref: "Ops/Deploys.md" }, { type: "chat", ref: chatId, title: "Run", run: created.run!.id }]);
    expect(created.status).toBe("open");
    const chat = r.chats.get(chatId)!;
    expect(chat).toMatchObject({ kind: "run", title: "Check checkout error rates", messages: [] });
    // Not an agent's own chat: only its replies carry the agent.
    expect(chat.agentId).toBeUndefined();

    await r.quiet();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ chatId, sessionId: chat.sessionId, agentId: "agt_marvin", first: true });
    expect(r.calls[0].message).toStartWith("You're working on a task from the user's Tasks page (task T-1). When it's done, call complete_task_tool with id T-1 ");
    expect(r.calls[0].message).toContain("# Check checkout error rates\n\nAfter the deploy.");
    expect(r.calls[0].message).toContain("  > The venue must sleep twelve.");

    const task = r.service.get(1);
    expect(task).toMatchObject({ status: "done", completedAt: t.clock.now });
    expect(task.run).toMatchObject({ state: "done", outcome: "Three new errors, all from the import job.", costUsd: 0.03, startedAt: t.clock.now, endedAt: t.clock.now });
    // Each change under the agent's name: the link, Doing when it started, Done with the outcome.
    expect(r.service.activity(1).map((a) => [a.actor, a.action, Object.keys(a.changes).join(",")])).toEqual([
      ["user", "created", ""],
      ["agt_marvin", "updated", "links"],
      ["agt_marvin", "updated", "status"],
      ["agt_marvin", "completed", "status,outcome"],
    ]);

    const messages = messagesOf(r, chatId);
    expect(messages).toHaveLength(2);
    // The chat opens with the task as the user wrote it; the instructions round it went to the agent only.
    expect(messages[0]).toEqual({ role: "user", content: "Check checkout error rates\n\nAfter the deploy.", id: r.calls[0].turnId });
    expect(messages[1]).toMatchObject({ role: "assistant", agentId: "agt_marvin", content: "All done.", meta: { status: "done", costUsd: 0.03 } });
    expect(messages[1].turns!.map((step) => step.toolCalls.map((c) => c.name))).toEqual([["read_task_tool"], ["complete_task_tool"]]);
    expect(messages[1].turns![0].toolCalls[0].result).toContain("T-1 Check checkout error rates [doing]");
    expect(r.chats.get(chatId)).toMatchObject({ unread: true });
    expect(r.chats.get(chatId)!.pendingPrompt).toBeUndefined();

    // The tabs heard: the chat changed, the task changed, and it finished.
    expect(r.events.filter((e) => e.type === "chats").length).toBeGreaterThan(2);
    expect(r.events).toContainEqual({ type: "chats", chatId, running: [] });
    expect(r.events).toContainEqual({ type: "run_notice", notice: { kind: "done", taskId: 1, chatId, title: "Check checkout error rates", body: "Three new errors, all from the import job.", by: "Marvin" } });
    expect(r.service.runsOf(1)).toHaveLength(1);
  }));

  test("Rye runs on no agent; a custom agent with a model of its own runs on it", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(says("Summarised."), says("Indexed."));
    r.service.create({ title: "Summarise the incident", assignee: "rye" });
    r.service.create({ line: "@db add the index" });
    await r.quiet();
    expect(r.calls.map((c) => [c.agentId, c.model])).toEqual([[null, undefined], ["agt_db", "db-model"]]);
    // Neither closed its task: they stay in Doing, saying so.
    expect(r.service.get(1)).toMatchObject({ status: "doing", run: { state: "unfinished", outcome: "Summarised.", assignee: "rye" } });
    expect(r.events).toContainEqual(expect.objectContaining({ type: "run_notice", notice: expect.objectContaining({ kind: "done", body: "Finished without closing the task. Summarised.", by: "Rye" }) }));
    expect(messagesOf(r, r.service.get(1).run!.chatId)[1].agentId).toBeUndefined();
  }));

  test("only the user's assignment starts a run: not a task for yourself, not an agent putting itself on one", bg(async (t) => {
    const r = rig(t);
    expect(r.service.create({ title: "Mine", assignee: "me" }).run).toBeNull();
    expect(r.service.create({ title: "Nobody's" }).run).toBeNull();
    // An agent, in a chat, without the user having asked.
    expect(runTaskTool("create_task_tool", { title: "I'll look at this", assignee: "self" }, { agentId: "agt_marvin" })).not.toContain("in the background");
    expect(r.service.get(3)).toMatchObject({ assignee: "agt_marvin", run: null });
    expect(runTaskTool("update_task_tool", { id: 2, assignee: "self" }, { agentId: "agt_marvin" })).not.toContain("in the background");
    expect(r.service.get(2).run).toBeNull();
    // A done task given to an agent doesn't start either.
    r.service.update(1, { status: "done" });
    expect(r.service.update(1, { assignee: "rye" }).run).toBeNull();
    expect(r.calls).toEqual([]);

    // The user asked for it in that chat: it starts, and the tool says so.
    r.scripts.push(says("On it."));
    const out = runTaskTool("create_task_tool", { title: "Check the indexes", assignee: "@db", user_asked: true }, { agentId: "agt_marvin" });
    expect(out).toContain("Database Specialist (@db) has started on it in the background");
    await r.quiet();
    expect(r.calls.map((c) => c.agentId)).toEqual(["agt_db"]);
    expect(r.service.get(4)).toMatchObject({ createdBy: "agt_marvin", run: { state: "unfinished" } });
  }));
});

describe("a run that needs the user", () => {
  const asks: Script = async function* (input) {
    yield { type: "iter_start" };
    yield { type: "token", content: "Two venues fit." };
    yield { type: "tool_start", name: "ask_user_tool", args: { question: "Which venue?" } };
    yield { type: "prompt", prompt_id: "p1", prompt_type: "choice", question: "Which venue: Lodge A or Lodge B?", options: ["Lodge A", "Lodge B"] };
    yield { type: "done", session_id: input.sessionId };
  };

  test("waiting for you, then the answer in its chat continues it", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(asks);
    const chatId = r.service.create({ title: "Book the venue", assignee: "agt_marvin" }).run!.chatId;
    await r.quiet();

    expect(r.service.get(1)).toMatchObject({ status: "waiting", run: { state: "waiting", outcome: "Which venue: Lodge A or Lodge B?", endedAt: null } });
    // The chat carries the question, which is also what gives its sidebar row the waiting dot.
    expect(r.chats.get(chatId)).toMatchObject({ unread: true, pendingPrompt: { id: "p1", type: "choice", question: "Which venue: Lodge A or Lodge B?", options: ["Lodge A", "Lodge B"] } });
    expect(r.events).toContainEqual({ type: "run_notice", notice: { kind: "waiting", taskId: 1, chatId, title: "Book the venue", body: "Which venue: Lodge A or Lodge B?", by: "Marvin" } });
    // A tab was listening, so the operating system said nothing.
    expect(t.notices).toEqual([]);
    expect(r.background.get(chatId)).toMatchObject({ state: "waiting", prompt: { id: "p1" } });

    // The user answers in the chat. What `POST /chat/` streams back is the turn, live.
    r.scripts.push(completes(1, "Booked Lodge A."));
    t.clock.now += MINUTE;
    r.background.send(chatId, { message: "Lodge A", turnId: "answer-1" });
    const followed: string[] = [];
    for await (const event of r.background.follow(chatId)) followed.push(event.type);
    expect(followed[0]).toBe("session");
    expect(followed.at(-1)).toBe("done");
    expect(followed).toContain("tool_result");
    await r.quiet();

    expect(r.calls[1]).toMatchObject({ message: "Lodge A", turnId: "answer-1", agentId: "agt_marvin", first: false });
    const messages = messagesOf(r, chatId);
    expect(messages.map((m) => [m.role, m.kind ?? ""])).toEqual([["user", ""], ["assistant", ""], ["user", "answer"], ["assistant", ""]]);
    expect(messages[2]).toMatchObject({ content: "Lodge A", id: "answer-1" });
    expect(r.chats.get(chatId)!.pendingPrompt).toBeUndefined();
    expect(r.service.get(1)).toMatchObject({ status: "done", run: { state: "done", outcome: "Booked Lodge A." } });
    // Waiting → Doing again when it carried on, then Done.
    expect(r.service.activity(1).filter((a) => "status" in a.changes).map((a) => (a.changes as { status: { to: string } }).status.to)).toEqual(["doing", "waiting", "doing", "done"]);
    // One run, one chat, throughout.
    expect(r.service.runsOf(1)).toHaveLength(1);
  }));

  test("with no tab open the operating system says it needs you", bg(async (t) => {
    const r = rig(t, { tab: false });
    r.scripts.push(asks);
    r.service.create({ title: "Book the venue", assignee: "rye" });
    await r.quiet();
    expect(t.notices).toEqual([{ title: "Rye needs you", body: "Book the venue: Which venue: Lodge A or Lodge B?" }]);
  }));

  test("one message at a time: a second one while it works is refused", bg(async (t) => {
    const r = rig(t);
    const hold = gate();
    r.scripts.push(holds(hold));
    const chatId = r.service.create({ title: "Long job", assignee: "rye" }).run!.chatId;
    await settle();
    expect(() => r.background.send(chatId, { message: "and another thing" })).toThrow("It is still working on the last message.");
    expect(() => r.background.send("no-such-chat", { message: "x" })).toThrow(BackgroundRunError);
    hold.open();
    await r.quiet();
  }));

  test("the tool-round limit parks it: Continue in its chat carries on", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(async function* (input) {
      yield { type: "iter_start" };
      yield { type: "token", content: "Still digging." };
      yield { type: "pause", content: "Reached the limit", rounds: 25 };
      yield { type: "done", session_id: input.sessionId };
    });
    const chatId = r.service.create({ title: "Dig through the logs", assignee: "rye" }).run!.chatId;
    await r.quiet();
    expect(r.service.get(1)).toMatchObject({ status: "doing", run: { state: "paused", outcome: "Paused at the tool-round limit. Continue in its chat.", endedAt: null } });
    expect(messagesOf(r, chatId)[1]).toMatchObject({ paused: true, pause: { rounds: 25 }, meta: { status: "done" } });
    expect(r.chats.get(chatId)!.pendingPrompt).toBeUndefined();

    r.scripts.push(completes(1, "Found it."));
    r.background.send(chatId, { message: "Continue", continue: true });
    await r.quiet();
    expect(r.calls[1]).toMatchObject({ continue: true, first: false });
    expect(messagesOf(r, chatId)[2]).toMatchObject({ role: "user", kind: "continue" });
    expect(r.service.get(1).run).toMatchObject({ state: "done", outcome: "Found it." });
  }));

  test("each turn's effort is the task's priority as the turn starts: a change counts from the next turn", bg(async (t) => {
    const r = rig(t);
    const paused: Script = async function* (input) {
      yield { type: "iter_start" };
      yield { type: "token", content: "Still digging." };
      yield { type: "usage", input_tokens: 10, output_tokens: 2, context_pct: 1, model: "test-model", provider: "test", cost_usd: 0, ...(input.effort ? { effort: input.effort } : {}) };
      yield { type: "pause", content: "Reached the limit", rounds: 25 };
      yield { type: "done", session_id: input.sessionId };
    };
    r.scripts.push(paused);
    const chatId = r.service.create({ title: "Dig through the logs", assignee: "rye", priority: "medium" }).run!.chatId;
    await r.quiet();
    expect(r.calls[0].effort).toBe("high");
    expect(r.service.get(1).run).toMatchObject({ state: "paused", effort: "high" });
    // The reply's details say what the model was asked for.
    expect(messagesOf(r, chatId)[1].meta).toMatchObject({ effort: "high" });

    // Raised while it was parked: the next turn (Continue) asks for more.
    r.service.update(1, { priority: "urgent" });
    r.scripts.push(paused);
    r.background.send(chatId, { message: "Continue", continue: true });
    await r.quiet();
    expect(r.calls[1].effort).toBe("xhigh");
    expect(r.service.runsOf(1)[0].effort).toBe("xhigh");
    expect(messagesOf(r, chatId)[3].meta).toMatchObject({ effort: "xhigh" });

    // Taken off: the provider's default again, and nothing recorded.
    r.service.update(1, { priority: "none" });
    r.scripts.push(completes(1, "Found it."));
    r.background.send(chatId, { message: "Continue", continue: true });
    await r.quiet();
    expect(r.calls[2]).not.toHaveProperty("effort");
    expect(r.service.get(1).run).toMatchObject({ state: "done", effort: null });
  }));

  test("a task with no priority runs with no effort at all, as any chat does", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(says("Summarised."));
    r.service.create({ title: "Summarise the incident", assignee: "rye" });
    await r.quiet();
    expect(r.calls[0]).not.toHaveProperty("effort");
    expect(r.service.get(1).run).toMatchObject({ effort: null });
    expect(messagesOf(r, r.service.get(1).run!.chatId)[1].meta).not.toHaveProperty("effort");
  }));

  test("a run that fails says why, and the task stays where it was", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(async function* () {
      yield { type: "iter_start" };
      yield { type: "error", error: "The model didn't answer: connection refused." };
    });
    r.scripts.push(async function* () {
      yield { type: "iter_start" };
      throw new Error("boom");
    });
    const a = r.service.create({ title: "A", assignee: "rye" }).run!.chatId;
    const b = r.service.create({ title: "B", assignee: "rye" }).run!.chatId;
    await r.quiet();
    expect(r.service.get(1)).toMatchObject({ status: "doing", run: { state: "failed", outcome: "The model didn't answer: connection refused." } });
    expect(messagesOf(r, a)[1].meta).toMatchObject({ status: "error", error: "The model didn't answer: connection refused." });
    expect(r.service.get(2).run).toMatchObject({ state: "failed", outcome: "boom" });
    expect(messagesOf(r, b)[1].meta).toMatchObject({ status: "error", error: "boom" });
    expect(r.events.filter((e) => e.type === "run_notice").map((e) => (e as { notice: { kind: string } }).notice.kind)).toEqual(["failed", "failed"]);
  }));
});

describe("how many run at once, and stopping", () => {
  test("two at a time: the third is queued, and starts when one finishes", bg(async (t) => {
    const r = rig(t, { maxParallel: 2 });
    const gates = [gate(), gate(), gate()];
    r.scripts.push(holds(gates[0]), holds(gates[1]), holds(gates[2]));
    for (const title of ["One", "Two", "Three"]) r.service.create({ title, assignee: "rye" });
    await settle();
    const states = () => [1, 2, 3].map((id) => r.service.get(id).run!.state);
    expect(states()).toEqual(["running", "running", "queued"]);
    // A queued task hasn't moved to Doing: nothing is being done yet.
    expect([1, 2, 3].map((id) => r.service.get(id).status)).toEqual(["doing", "doing", "open"]);
    expect(r.background.running()).toHaveLength(2);
    expect(r.calls).toHaveLength(2);

    gates[1].open();
    await r.background.idle(r.service.get(2).run!.chatId);
    await settle();
    expect(states()).toEqual(["running", "unfinished", "running"]);
    expect(r.service.get(3).status).toBe("doing");
    gates[0].open();
    gates[2].open();
    await r.quiet();
    expect(states()).toEqual(["unfinished", "unfinished", "unfinished"]);
  }));

  test("Stop: a working run is cut where it stands, a queued one never starts", bg(async (t) => {
    const r = rig(t, { maxParallel: 1 });
    const hold = gate();
    r.scripts.push(holds(hold));
    const first = r.service.create({ title: "Working", assignee: "rye" }).run!.chatId;
    const second = r.service.create({ title: "Queued", assignee: "rye" }).run!.chatId;
    await settle();

    const app = tasksRoutes(() => r.service);
    const post = (path: string) => app.request(`http://local${path}`, { method: "POST", headers: { "Content-Type": "application/json" } });
    // The queued one first: it had no slot, so nothing of it ever ran.
    expect(((await (await post("/2/stop")).json()) as { task: Task }).task.run).toMatchObject({ state: "stopped", outcome: "Stopped." });
    expect(messagesOf(r, second)).toEqual([]);

    const stopped = await post("/1/stop");
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { task: Task }).task.run).toMatchObject({ state: "stopped", endedAt: t.clock.now });
    await r.background.idle(first);
    await settle();
    expect(messagesOf(r, first)[1]).toMatchObject({ content: "Working…", meta: { status: "stopped", finishedAt: t.clock.now } });
    expect(r.service.get(1)).toMatchObject({ status: "doing", run: { state: "stopped", outcome: "Stopped." } });
    expect(r.calls).toHaveLength(1);
    expect(r.background.running()).toEqual([]);
    // Nothing going: Stop says so.
    expect((await post("/1/stop")).status).toBe(409);
    expect((await post("/99/stop")).status).toBe(404);

    // Run again: a new run, in a chat of its own.
    r.scripts.push(completes(1, "Done this time."));
    const again = ((await (await post("/1/run")).json()) as { task: Task }).task;
    expect(again.run).toMatchObject({ state: "queued" });
    expect(again.run!.chatId).not.toBe(first);
    expect(again.links.filter((l) => l.run !== undefined).map((l) => l.title)).toEqual(["Run", "Run 2"]);
    await r.quiet();
    expect(r.service.get(1)).toMatchObject({ status: "done", run: { state: "done", outcome: "Done this time." } });
    const runs = ((await (await app.request("http://local/1/runs")).json()) as { runs: Array<{ state: string }> }).runs;
    expect(runs.map((x) => x.state)).toEqual(["done", "stopped"]);
    // The earlier run's chat isn't part of the next one's brief.
    expect(r.calls[1].message).not.toContain("Linked to the task");
    // While it runs, Run again is refused; a task with nobody on it can't run.
    r.service.create({ title: "Mine", assignee: "me" });
    expect((await post("/3/run")).status).toBe(409);
  }));

  test("reassigning stops the old agent's run first; unassigning, closing and deleting stop it too", bg(async (t) => {
    const r = rig(t, { maxParallel: 4 });
    const hold = gate();
    r.scripts.push(holds(hold));
    const marvin = r.service.create({ title: "Check the indexes", assignee: "agt_marvin" }).run!;
    await settle();

    // To the database agent: Marvin's run stops, hers starts.
    r.scripts.push(holds(gate()));
    const moved = r.service.update(1, { assignee: "agt_db" });
    expect(moved.run).toMatchObject({ assignee: "agt_db", state: "queued" });
    expect(moved.run!.id).not.toBe(marvin.id);
    await r.background.idle(marvin.chatId);
    await settle();
    expect(r.service.runsOf(1).map((x) => [x.assignee, x.state, x.outcome])).toEqual([
      ["agt_db", "running", ""],
      ["agt_marvin", "stopped", "The task was given to someone else."],
    ]);
    expect(messagesOf(r, marvin.chatId)[1].meta).toMatchObject({ status: "stopped" });
    expect(r.calls.map((c) => c.agentId)).toEqual(["agt_marvin", "agt_db"]);

    // To the user: it stops, and nothing starts.
    const mine = r.service.update(1, { assignee: "me" });
    expect(mine.run).toMatchObject({ state: "stopped" });
    await settle();
    expect(r.calls).toHaveLength(2);

    // The user closes a task that is running: it stops.
    r.scripts.push(holds(gate()));
    r.service.create({ title: "Second", assignee: "rye" });
    await settle();
    expect(r.service.update(2, { status: "done" }).run).toMatchObject({ state: "stopped", outcome: "The task was closed." });

    // The user deletes one that is running: it stops, and its chat stays.
    r.scripts.push(holds(gate()));
    const third = r.service.create({ title: "Third", assignee: "rye" }).run!;
    await settle();
    r.service.remove(3);
    await r.background.idle(third.chatId);
    expect(r.background.running()).toEqual([]);
    expect(r.chats.get(third.chatId)).not.toBeNull();
    expect(messagesOf(r, third.chatId)[1].meta).toMatchObject({ status: "stopped" });

    // An agent hands a running task back to the user: the run stops. The user undoes that change: the task is
    // the agent's again, and nothing starts (an undo isn't an assignment; Run again is there for that).
    r.scripts.push(holds(gate()));
    r.service.create({ title: "Fourth", assignee: "agt_marvin" });
    await settle();
    runTaskTool("update_task_tool", { id: 4, assignee: "me" }, { agentId: "agt_db" });
    expect(r.service.get(4)).toMatchObject({ assignee: "me", run: { state: "stopped" } });
    const handedBack = r.service.activity(4).find((a) => a.actor === "agt_db")!;
    expect(r.service.undo(4, handedBack.id)).toMatchObject({ assignee: "agt_marvin", run: { state: "stopped" } });
    await settle();
    expect(r.service.runsOf(4)).toHaveLength(1);
  }));

  test("stopping a run that was waiting for you takes its question away", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(async function* (input) {
      yield { type: "prompt", prompt_id: "p1", prompt_type: "yesno", question: "Go ahead?" };
      yield { type: "done", session_id: input.sessionId };
    });
    const chatId = r.service.create({ title: "Risky", assignee: "rye" }).run!.chatId;
    await r.quiet();
    expect(r.service.get(1).status).toBe("waiting");
    expect(r.service.stop(1)).toMatchObject({ status: "doing", run: { state: "stopped" } });
    expect(r.chats.get(chatId)!.pendingPrompt).toBeUndefined();
  }));
});

describe("after a restart", () => {
  test("a run that was mid-flight is closed as interrupted, and nothing starts again by itself", bg(async (t) => {
    const before = rig(t, { maxParallel: 1 });
    const hold = gate();
    before.scripts.push(holds(hold));
    const working = before.service.create({ title: "Was working", assignee: "agt_marvin" }).run!;
    const queued = before.service.create({ title: "Was queued", assignee: "rye" }).run!;
    await settle();
    expect(messagesOf(before, working.chatId)[1].meta!.finishedAt).toBeUndefined();

    // Rye is restarted: a new process on the same data. The old one is gone, its turn with it, having
    // written nothing more.
    before.background.shutdown();
    t.clock.now += 5 * MINUTE;
    const after = rig(t, { chats: before.chats });
    after.service.start();
    await settle();

    expect(after.service.get(1)).toMatchObject({ status: "doing", run: { id: working.id, state: "interrupted", outcome: "Rye was restarted while it ran.", endedAt: t.clock.now } });
    expect(after.service.get(2)).toMatchObject({ status: "open", run: { id: queued.id, state: "interrupted" } });
    // The reply stops where it stood, marked so; it no longer looks as if it were being written.
    expect(messagesOf(after, working.chatId)[1]).toMatchObject({ role: "assistant", meta: { status: "stopped", finishedAt: t.clock.now } });
    expect(after.calls).toEqual([]);
    expect(after.background.running()).toEqual([]);
    // A second start changes nothing more.
    after.service.start();
    expect(after.service.runsOf(1)).toHaveLength(1);

    // Run again is the user's to press.
    after.scripts.push(completes(1, "Finished after the restart."));
    expect(after.service.run(1).run).toMatchObject({ state: "queued" });
    await after.quiet();
    expect(after.service.get(1)).toMatchObject({ status: "done", run: { state: "done", outcome: "Finished after the restart." } });
    expect(after.service.runsOf(1).map((x) => x.state)).toEqual(["done", "interrupted"]);
  }));

  test("a run that was waiting for you can still be answered: its task says who was running it", bg(async (t) => {
    const before = rig(t);
    before.scripts.push(async function* (input) {
      yield { type: "token", content: "Which one?" };
      yield { type: "prompt", prompt_id: "p1", prompt_type: "text", question: "Which database?" };
      yield { type: "done", session_id: input.sessionId };
    });
    const run = before.service.create({ line: "@db tune the slow query" }).run!;
    await before.quiet();

    const after = rig(t, { chats: before.chats });
    after.service.start();
    // Waiting isn't mid-flight: it is left as it was.
    expect(after.service.get(1)).toMatchObject({ status: "waiting", run: { state: "waiting" } });
    after.scripts.push(completes(1, "Tuned it on shop_v2."));
    after.background.send(run.chatId, { message: "shop_v2" });
    await after.quiet();
    expect(after.calls[0]).toMatchObject({ agentId: "agt_db", model: "db-model", message: "shop_v2", first: false, sessionId: before.chats.get(run.chatId)!.sessionId });
    expect(after.service.get(1)).toMatchObject({ status: "done", run: { id: run.id, state: "done", outcome: "Tuned it on shop_v2." } });
    expect(messagesOf(after, run.chatId).map((m) => m.kind ?? m.role)).toEqual(["user", "assistant", "answer", "assistant"]);
  }));
});

describe("the run's chat is the server's, and the user's to keep", () => {
  test("a client save never replaces its messages, its question, its session or turns its clock back", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(async function* (input) {
      yield { type: "token", content: "Before I go on:" };
      yield { type: "prompt", prompt_id: "p1", prompt_type: "yesno", question: "Drop the old index?" };
      yield { type: "done", session_id: input.sessionId };
    });
    const chatId = r.service.create({ title: "Rebuild the index", assignee: "rye" }).run!.chatId;
    await r.quiet();
    const stored = r.chats.get(chatId)!;
    expect(stored.messages).toHaveLength(2);

    // A tab that loaded the chat before the run wrote anything saves its copy: a rename, marked read,
    // its own (empty, or made-up) messages, no question, an older clock, another session.
    const stale = { id: chatId, title: "Renamed in a tab", sessionId: "some-other-session", updatedAt: stored.updatedAt - 60_000, unread: false, messages: [] };
    expect(r.chats.upsert(stale)).not.toBeNull();
    r.chats.upsertMany([{ ...stale, messages: [{ role: "assistant", content: "what a tab thought it said" }] }]);
    const after = r.chats.get(chatId)!;
    expect(after.messages).toEqual(stored.messages);
    expect(after.pendingPrompt).toEqual(stored.pendingPrompt);
    expect(after.sessionId).toBe(stored.sessionId);
    expect(after.updatedAt).toBe(stored.updatedAt);
    expect(after.kind).toBe("run");
    // What a tab may change, it did.
    expect(after.title).toBe("Renamed in a tab");
    expect(after.unread).toBeUndefined();
    // And the run still finds its chat by its session.
    expect(r.chats.getBySession(stored.sessionId)!.id).toBe(chatId);

    // An ordinary chat is the tab's, as before.
    r.chats.upsert({ id: "plain", title: "Plain", sessionId: "s-plain", updatedAt: 5, messages: [{ role: "user", content: "hi" }] });
    r.chats.upsert({ id: "plain", title: "Plain", sessionId: "s-plain", updatedAt: 6, messages: [{ role: "user", content: "rewritten" }] });
    expect(r.chats.get("plain")!.messages).toEqual([{ role: "user", content: "rewritten" }]);
  }));

  test("a tab that never heard of the chat can't delete it; one that was given it can", bg(async (t) => {
    const r = rig(t);
    const hold = gate();
    r.scripts.push(holds(hold));
    const chatId = r.service.create({ title: "Long job", assignee: "rye" }).run!.chatId;
    await settle();
    const chat = r.chats.get(chatId)!;

    // The web app's rule, as it stands: a tab deletes the ids it had and no longer has. This tab loaded its
    // list before the run existed, so the chat was never one it had.
    const tabHad = new Set(["an-older-chat"]);
    const tabHasNow = new Set<string>();
    expect([...tabHad].filter((id) => !tabHasNow.has(id))).not.toContain(chatId);

    // And the server's own lock, should a request come anyway: deleting a run's chat takes its session id,
    // which only a tab that was given the chat knows.
    expect(mayDeleteChat(chat, undefined)).toBe(false);
    expect(mayDeleteChat(chat, "")).toBe(false);
    expect(mayDeleteChat(chat, "a-guess")).toBe(false);
    expect(mayDeleteChat(chat, chat.sessionId)).toBe(true);
    // Ordinary chats, and ones that aren't there, are as before.
    expect(mayDeleteChat({ sessionId: "s" }, undefined)).toBe(true);
    expect(mayDeleteChat({ kind: "code", sessionId: "s" }, undefined)).toBe(true);
    expect(mayDeleteChat(null, undefined)).toBe(true);
    hold.open();
    await r.quiet();
  }));

  test("deleted by the user mid-run: the run stops working and never brings the chat back", bg(async (t) => {
    const r = rig(t);
    const hold = gate();
    r.scripts.push(async function* (input) {
      yield { type: "iter_start" };
      yield { type: "token", content: "Step one." };
      if (!(await hold.wait(input.signal))) return;
      yield { type: "iter_start" };
      yield { type: "token", content: "Step two." };
      if (!(await gate().wait(input.signal))) return;
      yield { type: "done", session_id: input.sessionId };
    });
    const chatId = r.service.create({ title: "Long job", assignee: "rye" }).run!.chatId;
    await settle();
    expect(r.chats.remove(chatId)).toBe(true);
    // Its next step finds the chat gone: nothing is written, and the turn is stopped.
    hold.open();
    await r.background.idle(chatId);
    await settle();
    expect(r.chats.get(chatId)).toBeNull();
    expect(r.chats.isDeleted(chatId)).toBe(true);
    expect(r.background.running()).toEqual([]);
    expect(r.service.get(1).run).toMatchObject({ state: "stopped" });
    // A turn that was still queued when its chat went doesn't run at all.
    expect(() => r.background.send(chatId, { message: "hello?" })).toThrow("That chat isn't a background run.");
  }));

  test("every step is written as it happens, each save newer than the last", bg(async (t) => {
    const r = rig(t);
    const hold = gate();
    r.scripts.push(completes(1, "Done.", hold));
    const chatId = r.service.create({ title: "Stepwise", assignee: "rye" }).run!.chatId;
    await settle();
    // Mid-run, with no tab having done anything: the first step and its tool result are already stored.
    const mid = r.chats.get(chatId)!;
    expect((mid.messages as RunMessage[])[1].toolCalls).toEqual([expect.objectContaining({ name: "read_task_tool", result: expect.stringContaining("Stepwise") })]);
    expect((mid.messages as RunMessage[])[1].meta!.finishedAt).toBeUndefined();
    hold.open();
    await r.quiet();
    const end = r.chats.get(chatId)!;
    // Text that streams for a while is written as it grows (at most every second and a half), not only at the end.
    const slow = gate();
    r.scripts.push(async function* (input) {
      yield { type: "token", content: "A long " };
      t.clock.now += 2_000;
      yield { type: "token", content: "answer " };
      if (!(await slow.wait(input.signal))) return;
      yield { type: "done", session_id: input.sessionId };
    });
    r.background.send(chatId, { message: "and then?" });
    await settle();
    expect((r.chats.get(chatId)!.messages as RunMessage[]).at(-1)).toMatchObject({ role: "assistant", content: "A long answer " });
    slow.open();
    await r.quiet();
    expect(end.updatedAt).toBeGreaterThan(mid.updatedAt);
    expect((end.messages as RunMessage[])[1].meta).toMatchObject({ status: "done" });
  }));
});

describe("a message sent into a run's chat (POST /chat/)", () => {
  function chatApp(r: Rig) {
    const kinds = new ChatKindRegistry();
    kinds.register(runChatKind(r.background), { bySession: true });
    r.chats.onRemoveKind = (chat) => kinds.onRemove(chat);
    const app = new Hono();
    app.post("/chat/", async (c) => (await kindChatTurn(c, r.chats, kinds, await c.req.json(), () => null)) ?? c.json({ path: "normal chat" }));
    return (body: unknown) => app.request("/chat/", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
  const eventsOf = async (res: Response) =>
    (await res.text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)) as RunEvent);

  test("the web app names the session, as for any chat: the answer goes to the run and its turn streams back", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(async function* (input) {
      yield { type: "prompt", prompt_id: "p1", prompt_type: "yesno", question: "Go ahead?" };
      yield { type: "done", session_id: input.sessionId };
    });
    const chatId = r.service.create({ title: "Rotate the keys", assignee: "rye" }).run!.chatId;
    await r.quiet();
    const sessionId = r.chats.get(chatId)!.sessionId;
    const send = chatApp(r);

    // A plain chat's session, or none, is not this path's business.
    r.chats.upsert({ id: "plain", title: "Plain", sessionId: "s-plain", updatedAt: 1, messages: [] });
    expect(await (await send({ message: "hi", session_id: "s-plain" })).json()).toEqual({ path: "normal chat" });
    expect(await (await send({ message: "hi" })).json()).toEqual({ path: "normal chat" });
    expect(await (await send({ message: "hi", session_id: "nobody's" })).json()).toEqual({ path: "normal chat" });

    // An edit or retry would take the server's messages back: refused, nothing sent.
    const rewound = await send({ message: "Other task", session_id: sessionId, rewind: { chat_id: chatId, index: 0 } });
    expect(rewound.status).toBe(400);
    expect(r.calls).toHaveLength(1);

    r.scripts.push(completes(1, "Rotated."));
    const res = await send({ message: "Yes", session_id: sessionId, turn_id: "turn-yes" });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const events = await eventsOf(res);
    expect(events[0]).toEqual({ type: "session", session_id: sessionId });
    expect(events.at(-1)).toMatchObject({ type: "done" });
    expect(events.filter((e) => e.type === "tool_result").map((e) => e.name)).toEqual(["read_task_tool", "complete_task_tool"]);
    await r.quiet();
    expect(r.calls[1]).toMatchObject({ message: "Yes", turnId: "turn-yes" });
    expect(messagesOf(r, chatId)[2]).toEqual({ role: "user", content: "Yes", id: "turn-yes", kind: "answer" });
    expect(r.service.get(1).run).toMatchObject({ state: "done", outcome: "Rotated." });
  }));

  test("while it works a second message is refused (409); Continue is passed on; closing the stream stops nothing", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(async function* (input) {
      yield { type: "pause", content: "limit", rounds: 25 };
      yield { type: "done", session_id: input.sessionId };
    });
    const chatId = r.service.create({ title: "Dig", assignee: "rye" }).run!.chatId;
    await r.quiet();
    const sessionId = r.chats.get(chatId)!.sessionId;
    const send = chatApp(r);

    const hold = gate();
    r.scripts.push(holds(hold, "Found it."));
    const res = await send({ message: "Continue", continue: true, session_id: sessionId });
    expect(res.status).toBe(200);
    await settle();
    expect(r.calls[1]).toMatchObject({ continue: true });
    const busy = await send({ message: "hello?", session_id: sessionId });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toEqual({ error: "It is still working on the last message.", code: "busy" });

    // The tab goes away mid-turn: the run carries on and finishes by itself.
    await res.body!.cancel();
    await settle();
    expect(r.background.running()).toEqual([chatId]);
    hold.open();
    await r.quiet();
    expect(messagesOf(r, chatId).at(-1)).toMatchObject({ role: "assistant", content: "Working… Found it.", meta: { status: "done" } });
  }));

  test("deleting the chat through its kind stops the turn at once", bg(async (t) => {
    const r = rig(t);
    r.scripts.push(holds(gate()));
    const chatId = r.service.create({ title: "Long", assignee: "rye" }).run!.chatId;
    chatApp(r);
    await settle();
    expect(r.chats.remove(chatId)).toBe(true);
    await r.background.idle(chatId);
    expect(r.background.running()).toEqual([]);
    expect(r.service.get(1).run).toMatchObject({ state: "stopped" });
  }));
});

describe("a turn of the real loop, with the loop swapped out", () => {
  const marvin = { id: "agt_marvin", slug: "marvin", name: "Marvin", model: "marvin-model" } as AgentDefinition;

  test("the agent, its model, the run's own context, and the events as the chat streams them", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const loop = async function* (input: { sessionId: string; message: string; turnId: string; model?: string; agent: AgentDefinition | null }): AsyncGenerator<AgentEvent> {
      seen.push({ ...input, agent: input.agent?.id ?? null, env: getRunContext()?.envKey, hasSignal: getRunContext()?.signal instanceof AbortSignal });
      yield { type: "session", session_id: input.sessionId };
      yield { type: "tool_pending", name: "sql_query_tool" };
      yield { type: "pause", message: "Paused after 25 tool-call rounds.", rounds: 25 };
      yield { type: "sop_draft", sop_id: 1, title: "x", proposed_content: "", original_content: "" };
      // Still inside the run's context after the first event.
      seen.push({ later: getRunContext()?.envKey });
      yield { type: "error", message: "out of credit" };
    };
    const turn = agentTurns({ run: loop, agent: (id) => (id === marvin.id ? marvin : null), envKey: () => "prod" });
    const input = (over: Partial<TurnInput>): TurnInput => ({ chatId: "c", sessionId: "s", message: "Do it", turnId: "t", agentId: null, first: true, signal: new AbortController().signal, ...over });

    const events: RunEvent[] = [];
    for await (const event of turn(input({ agentId: marvin.id, model: "the-chat's-model" }))) events.push(event);
    expect(events).toEqual([
      { type: "session", session_id: "s" },
      { type: "tool_pending", name: "sql_query_tool", title: "Run SQL query" },
      { type: "pause", content: "Paused after 25 tool-call rounds.", rounds: 25 },
      { type: "error", error: "out of credit" },
    ]);
    expect(seen).toEqual([{ sessionId: "s", message: "Do it", turnId: "t", model: "marvin-model", agent: "agt_marvin", env: "prod", hasSignal: true }, { later: "prod" }]);

    // Rye, on the default model; Continue is the loop's own continue message.
    seen.length = 0;
    for await (const _ of turn(input({ continue: true, message: "Continue" }))) void _;
    expect(seen[0]).toMatchObject({ agent: null, message: CONTINUE_MESSAGE });
    expect(seen[0]).not.toHaveProperty("model");

    // The agent was deleted since: it says so instead of answering as Rye.
    const gone: RunEvent[] = [];
    for await (const event of turn(input({ agentId: "agt_gone" }))) gone.push(event);
    expect(gone).toEqual([{ type: "error", error: "The agent this was given to no longer exists. Give the task to someone else and run it again." }]);
  });

  test("the turn's effort rides on the run's context, and the usage event passes on what was asked", async () => {
    const seen: unknown[] = [];
    const loop = async function* (input: { sessionId: string }): AsyncGenerator<AgentEvent> {
      seen.push(getRunContext()?.effort);
      const effort = getRunContext()?.effort;
      yield { type: "usage", input_tokens: 1, output_tokens: 1, context_pct: 0, model: "m", provider: "p", cost_usd: 0, ...(effort ? { effort } : {}) };
      yield { type: "done", session_id: input.sessionId };
    };
    const turn = agentTurns({ run: loop, agent: () => null, envKey: () => null });
    const base: TurnInput = { chatId: "c", sessionId: "s", message: "Do it", turnId: "t", agentId: null, first: true, signal: new AbortController().signal };
    const events: RunEvent[] = [];
    for await (const event of turn({ ...base, effort: "xhigh" })) events.push(event);
    for await (const event of turn(base)) events.push(event);
    expect(seen).toEqual(["xhigh", undefined]);
    expect(events.filter((e) => e.type === "usage").map((e) => e.effort)).toEqual(["xhigh", undefined]);
  });

  test("the scripted stand-in (RYE_TASKS_FAKE_MODEL=1): a tool call then complete_task_tool; a question; the limit; a failure", bg(async (t) => {
    const r = rig(t, { maxParallel: 8, runTurn: agentTurns({ run: fakeTaskAgent(0), agent: (id) => (id === marvin.id ? marvin : null), envKey: () => null }) });
    r.service.create({ title: "Check the error rates", assignee: "agt_marvin" });
    r.service.create({ title: "Book the venue", notes: "Ask me which one.", assignee: "rye" });
    r.service.create({ title: "Dig through the logs and keep going", assignee: "rye" });
    r.service.create({ title: "This one will fail", assignee: "rye" });
    r.service.create({ title: "Look, then forget to close it", assignee: "rye" });
    await r.quiet();
    expect([1, 2, 3, 4, 5].map((id) => [r.service.get(id).status, r.service.get(id).run!.state])).toEqual([
      ["done", "done"],
      ["waiting", "waiting"],
      ["doing", "paused"],
      ["doing", "failed"],
      ["doing", "unfinished"],
    ]);
    const first = messagesOf(r, r.service.get(1).run!.chatId)[1];
    expect(first.turns!.map((step) => step.toolCalls.map((c) => c.name))).toEqual([["read_task_tool"], ["complete_task_tool"]]);
    expect(first).toMatchObject({ agentId: "agt_marvin", content: "Done. I've closed the task with what I found.", meta: { status: "done", model: "scripted-run" } });
    expect(r.service.get(1).run!.costUsd).toBeCloseTo(0.0048, 6);
    expect(r.service.activity(1).at(-1)).toMatchObject({ actor: "agt_marvin", action: "completed" });

    r.background.send(r.service.get(2).run!.chatId, { message: "The second option" });
    r.background.send(r.service.get(3).run!.chatId, { message: "Continue", continue: true });
    await r.quiet();
    expect(r.service.get(2).run).toMatchObject({ state: "done", outcome: 'Went with "The second option" and finished the rest.' });
    expect(r.service.get(3).run).toMatchObject({ state: "done", outcome: "Finished after continuing: everything checked out." });
  }));
});
