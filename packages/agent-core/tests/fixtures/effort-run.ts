/**
 * The loop half of tests/effort.test.ts: background-run turns (chat/agent-turns.ts, as task runs use them)
 * through the real agent loop against a scripted model, in a process of its own.
 *
 * It runs in its own process because the loop reads and writes the data dir (sessions, usage), and the data
 * dir is fixed when config.ts is first imported: the test starts this file with `RYE_DATA_DIR` and
 * `RYE_CONFIG_DIR` pointing at temporary folders, and it refuses to run otherwise. No model is called and no
 * harness is started: a function below the guard records every call (its model and options) and answers
 * from a script.
 *
 * EFFORT_OUT: where the result is written as JSON.
 */

import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.EFFORT_OUT ?? "";
const tmp = resolve(tmpdir());
for (const dir of [dataDir, configDir, out]) {
  if (!dir || !(resolve(dir).startsWith(tmp) || resolve(dir).startsWith("/private" + tmp) || resolve(dir).startsWith("/tmp/"))) {
    console.error(`refusing to run outside a temporary directory: "${dir}"`);
    process.exit(2);
  }
}

// Everything below imports Rye, which reads the data and config dirs set above.
const { DATA_DIR } = await import("../../src/config.js");
if (resolve(DATA_DIR) !== resolve(dataDir)) {
  console.error("the data dir is not the temporary one");
  process.exit(2);
}
const { runAgent } = await import("../../src/agent/loop.js");
const { agentTurns } = await import("../../src/chat/agent-turns.js");
const { MemoryStore } = await import("../../src/memory/store.js");
const { SOPStore } = await import("../../src/sop/store.js");
const { setModelTransportForTests } = await import("../../src/pii/guard.js");
const { lastUserText, scriptedReply } = await import("../../src/pii/fake-model.js");
type Context = import("@earendil-works/pi-ai").Context;
type ModelEffort = import("@rye/shared").ModelEffort;

interface Call {
  provider: string;
  model: string;
  /** Whether the call offered tools: the agent loop's own turns do, titles, step labels and the decision model don't. */
  agent: boolean;
  /** Whether the model as sent was marked as reasoning. */
  reasoning: boolean;
  effort?: unknown;
  reasoningEffort?: unknown;
}
const calls: Call[] = [];

setModelTransportForTests((model, context: Context, options) => {
  const o = (options ?? {}) as Record<string, unknown>;
  const agent = (context.tools?.length ?? 0) > 0;
  calls.push({ provider: model.provider, model: model.id, agent, reasoning: model.reasoning, effort: o.effort, reasoningEffort: o.reasoningEffort });
  if (!agent) return scriptedReply(model, { text: "Looked it up" });
  // The turn's first step calls a tool; the next one answers, so each turn makes two agent calls.
  const said = lastUserText(context);
  // A tool already ran since the user's message (Rye's own loop adds a "[System]" note after each round).
  const userText = (m: Context["messages"][number]) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content));
  let at = context.messages.length - 1;
  while (at >= 0 && !(context.messages[at].role === "user" && !userText(context.messages[at]).startsWith("[System]"))) at--;
  const answered = context.messages.slice(at + 1).some((m) => m.role === "toolResult");
  if (!answered && /note/i.test(said)) return scriptedReply(model, { text: "Saving it.", toolCalls: [{ name: "remember_tool", arguments: { key: "effort test", value: "a fact to keep" } }] });
  return scriptedReply(model, { text: "Done with it." });
});

const memory = new MemoryStore();
const sops = new SOPStore();
const runTurn = agentTurns({
  run: ({ sessionId, message, turnId, model, agent }) => runAgent(sessionId, message, sops, memory, undefined, undefined, model, turnId, undefined, agent),
  agent: () => null,
  envKey: () => null,
});

type Ev = { type: string } & Record<string, unknown>;
async function turn(message: string, turnId: string, effort: ModelEffort | undefined): Promise<{ events: Ev[]; calls: Call[] }> {
  const from = calls.length;
  const events: Ev[] = [];
  const input = { chatId: "chat-1", sessionId: "effort-session-1", message, turnId, agentId: null, first: turnId === "t1", signal: new AbortController().signal, ...(effort ? { effort } : {}) };
  for await (const ev of runTurn(input)) events.push(ev as Ev);
  return { events, calls: calls.slice(from) };
}

// As a task run's turns: the first at high (a medium-priority task), the next at xhigh (raised to high), the
// last with none (its priority taken off).
const turns = [await turn("Make a note of this.", "t1", "high"), await turn("Make a note again.", "t2", "xhigh"), await turn("Make another note.", "t3", undefined)];

writeFileSync(out, JSON.stringify({ turns }));
process.exit(0);
