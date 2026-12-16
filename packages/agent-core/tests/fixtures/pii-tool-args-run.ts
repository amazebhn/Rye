/**
 * The run of tests/pii-tool-args.test.ts: what each kind of tool is given in a chat in PII mode, through the real
 * agent loop against a scripted model, in a process of its own (the loop writes to the data dir, fixed at import).
 *
 * Turn A: the model uses the tokens it was sent in real tool calls: SQL by an email (in parts), by a name whose
 * value holds an apostrophe (inside a quoted SQL string), by a token it mangled ("email_part"), an MCP server
 * (a stdio fixture that echoes what it got), and a subagent that queries SQL and the MCP server itself.
 * Turn B: the model writes two calls out as text (a JSON array), one to SQL and one to the MCP server.
 *
 * No model is called (a function below PII mode's guard answers from the script), no harness is started, no
 * Keychain is used (the vault's key lives in memory), no database is reached (the SQL tools read a SQLite file
 * through the benchmark's fixture driver). The only process started is the echo MCP server, a test fixture.
 *
 * PII_ARGS_OUT: where the result is written as JSON.
 */

import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.PII_ARGS_OUT ?? "";
const tmp = resolve(tmpdir());
for (const dir of [dataDir, configDir, out]) {
  if (!dir || !(resolve(dir).startsWith(tmp) || resolve(dir).startsWith("/private" + tmp) || resolve(dir).startsWith("/tmp/"))) {
    console.error(`refusing to run outside a temporary directory: "${dir}"`);
    process.exit(2);
  }
}

export const PERSON = { email: "jane.doe@acme.invalid", name: "Sean O'Brien", plan: "gold-plan" };

const fixtureDir = process.env.RYE_BENCH_SQL_FIXTURE ?? "";
mkdirSync(fixtureDir, { recursive: true });
{
  const db = new Database(join(fixtureDir, "shop.sqlite"));
  db.exec("CREATE TABLE customers (id INTEGER PRIMARY KEY, full_name TEXT, email TEXT, plan TEXT)");
  db.query("INSERT INTO customers VALUES (?, ?, ?, ?)").run(1, PERSON.name, PERSON.email, PERSON.plan);
  db.query("INSERT INTO customers VALUES (?, ?, ?, ?)").run(2, "Other Persona", "other.persona@acme.invalid", "free-plan");
  db.close();
}

// The echo MCP server, started by Rye's MCP client like any configured stdio server.
writeFileSync(
  join(configDir, "mcp.json"),
  JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [join(import.meta.dir, "pii-echo-mcp.ts")] } } }),
);

const { DATA_DIR } = await import("../../src/config.js");
if (resolve(DATA_DIR) !== resolve(dataDir)) {
  console.error("the data dir is not the temporary one");
  process.exit(2);
}
const { runAgent } = await import("../../src/agent/loop.js");
const { MemoryStore } = await import("../../src/memory/store.js");
const { SOPStore } = await import("../../src/sop/store.js");
const { runWithContext } = await import("../../src/run-context.js");
const { setModelTransportForTests } = await import("../../src/pii/guard.js");
const { enablePii } = await import("../../src/pii/service.js");
const { memoryKeySource } = await import("../../src/pii/key.js");
const { lastUserText, scriptedReply } = await import("../../src/pii/fake-model.js");
const { initMcp, shutdownMcp } = await import("../../src/mcp/client.js");
const { resolvePending, setPending } = await import("../../src/mcp/approval.js");
type Context = import("@earendil-works/pi-ai").Context;
type Message = import("@earendil-works/pi-ai").Message;
type ScriptedReply = import("../../src/pii/fake-model.js").ScriptedReply;

const pii = enablePii(DATA_DIR, { keySource: memoryKeySource() });
pii.updateSettings({ maskLocalModels: true });
await initMcp();

const MCP_TOOL = "mcp__echo__lookup";
const sessionId = "pii-args-session-1";
pii.setChat(sessionId, true);
// The user allowed the echo server's tool for this chat (its first use otherwise stops the turn for approval).
setPending(sessionId, MCP_TOOL);
resolvePending(sessionId, "Allow this tool for this session");

// --- the scripted model ---

const requests: Array<{ system: string; context: Context }> = [];
const EMAIL_TOKENS = /(?:<EMAILPART_[a-z0-9]{2}_\d+>[._+-]?)+@<DOMAIN_[a-z0-9]{2}_\d+>/;
const tokenOf = (text: string, re: RegExp): string => re.exec(text)?.[0] ?? "(none)";
const textOf = (m: Message): string =>
  m.role === "assistant"
    ? JSON.stringify(m.content)
    : typeof m.content === "string"
      ? m.content
      : m.content.map((b) => (b.type === "text" ? b.text : "")).join("");

/** The messages since the user's last own message ("[System]" notes count as part of the turn). */
function sinceUser(context: Context): Message[] {
  let at = context.messages.length - 1;
  while (at >= 0 && !(context.messages[at].role === "user" && !textOf(context.messages[at]).startsWith("[System]"))) at--;
  return context.messages.slice(at + 1);
}

/** 119 characters, so a cut at 140 lands in the second piece of the address that follows. */
const LONG_TASK = "Look up the customer with email address given here, reading the customers table first and anything joined to it, about ";

function subagentScript(context: Context): ScriptedReply {
  const task = textOf(context.messages[0]);
  // Turns E and F: the subagent finds the customer in SQL (personal columns, so their values become known) and
  // writes a report naming them by the tokens its model was given.
  if (task.startsWith("Look up the customer with email")) {
    const results = context.messages.filter((m) => m.role === "toolResult").map(textOf);
    if (results.length === 0) {
      return { toolCalls: [{ name: "sql_query_tool", arguments: { connection: "crm", query: `SELECT id, full_name, email FROM customers WHERE email = '${tokenOf(task, EMAIL_TOKENS)}'` } }] };
    }
    const seen = results.join("\n");
    return { text: `The customer is ${tokenOf(seen, /<PERSON_[a-z0-9]{2}_\d+>/)}, email ${tokenOf(seen, EMAIL_TOKENS)}.\nRaw result:\n${seen}` };
  }
  if (task.startsWith("Ask echo about")) {
    const results = context.messages.filter((m) => m.role === "toolResult").map(textOf);
    if (results.length === 0) return { toolCalls: [{ name: MCP_TOOL, arguments: { email: tokenOf(task, EMAIL_TOKENS) } }] };
    return { text: `Echo said: ${results.join(" || ")}` };
  }
  const person = tokenOf(task, /<PERSON_[a-z0-9]{2}_\d+>/);
  const results = context.messages.filter((m) => m.role === "toolResult").map(textOf);
  if (results.length === 0) {
    return {
      toolCalls: [
        { name: "sql_query_tool", arguments: { connection: "crm", query: `SELECT plan FROM customers WHERE full_name = '${person}'` } },
        { name: MCP_TOOL, arguments: { email: person } },
      ],
    };
  }
  return { text: `Subagent findings: ${results.join(" || ")}` };
}

function script(context: Context): ScriptedReply {
  // Calls without tools: titles, step labels, the decision model.
  if (!context.tools || context.tools.length === 0) return { text: "Checked the customers table" };
  const system = context.systemPrompt ?? "";
  if (system.startsWith("You are a focused investigative subagent")) return subagentScript(context);
  const said = lastUserText(context);
  const since = sinceUser(context);
  const step = since.filter((m) => m.role === "assistant").length;
  const all = context.messages.map(textOf).join("\n");
  const email = tokenOf(all, EMAIL_TOKENS);
  const person = tokenOf(all, /<PERSON_[a-z0-9]{2}_\d+>/);

  if (/^Who is/.test(said)) {
    switch (step) {
      case 0:
        return { toolCalls: [{ name: "sql_query_tool", arguments: { connection: "crm", query: `SELECT id, full_name, email FROM customers WHERE email = '${email}'` } }] };
      case 1:
        // A value with an apostrophe, inside the quotes the model put round its token.
        return { toolCalls: [{ name: "sql_query_tool", arguments: { connection: "crm", query: `SELECT id, plan AS by_name FROM customers WHERE full_name = '${person}'` } }] };
      case 2:
        // The model rewrote the token's type with an underscore.
        return { toolCalls: [{ name: "sql_query_tool", arguments: { connection: "crm", query: `SELECT plan AS by_mangled FROM customers WHERE email = '${email.replace(/EMAILPART/g, "email_part")}'` } }] };
      case 3:
        return { toolCalls: [{ name: MCP_TOOL, arguments: { email, extra: { who: [person] } } }] };
      case 4:
        return { toolCalls: [{ name: "spawn_subagents_tool", arguments: { tasks: [`Find the plan of the customer named ${person}`] } }] };
      default:
        return { text: "That's everything I found." };
    }
  }
  // Turn C (a chat where echo isn't approved yet): the ordinary approval, answered by the user's next message.
  if (/^Look up in echo/.test(said) || /^Allow /.test(said)) {
    if (step === 0) return { toolCalls: [{ name: MCP_TOOL, arguments: { email } }] };
    return { text: "Done." };
  }
  // Turn D (another chat): a subagent calls echo, unapproved there, and asks the user live.
  if (/^Delegate/.test(said)) {
    if (step === 0) return { toolCalls: [{ name: "spawn_subagents_tool", arguments: { tasks: [`Ask echo about ${email}`] } }] };
    return { text: "Done." };
  }
  // Turn E: a subagent investigates, and its findings are collected with subagent_results_tool. The task is long
  // enough that the spawn result's list cuts it (at 140 characters) inside the address.
  if (/^Investigate/.test(said)) {
    if (step === 0) return { toolCalls: [{ name: "spawn_subagents_tool", arguments: { tasks: [`${LONG_TASK}${email}`] } }] };
    if (step === 1) return { toolCalls: [{ name: "subagent_results_tool", arguments: { wait: "all" } }] };
    return { text: `The subagent says the customer is ${person}.` };
  }
  // Turn F: the agent answers before the findings are in; the loop waits and hands them over as a "[System]" turn.
  if (/^Hand off and answer/.test(said)) {
    if (step === 0) return { toolCalls: [{ name: "spawn_subagents_tool", arguments: { tasks: [`${LONG_TASK}${email}`] } }] };
    if (step === 1) return { text: "A subagent is looking." };
    return { text: `Its findings name ${person}.` };
  }
  if (/^Ask echo/.test(said)) {
    if (step === 0) {
      const calls = [
        { name: "sql_query_tool", parameters: { connection: "crm", query: `SELECT plan AS written FROM customers WHERE email = '${email}' AND full_name = '${person}'` } },
        { name: MCP_TOOL, parameters: { email } },
      ];
      return { text: JSON.stringify(calls), chunk: 9 };
    }
    return { text: "Done." };
  }
  return { text: "Nothing to add." };
}

setModelTransportForTests((model, context) => {
  requests.push({ system: context.systemPrompt ?? "", context: JSON.parse(JSON.stringify(context)) as Context });
  return scriptedReply(model, script(context));
});

// --- the run ---

const memory = new MemoryStore();
const sops = new SOPStore();

type Ev = { type: string } & Record<string, unknown>;
async function turn(message: string, turnId: string, sid = sessionId, onEvent?: (ev: Ev) => void): Promise<Ev[]> {
  const events: Ev[] = [];
  const ctx = { envKey: null, sopDraftMode: false, pendingDraftEvents: [] };
  const it = runWithContext(ctx, () => runAgent(sid, message, sops, memory, undefined, undefined, undefined, turnId)[Symbol.asyncIterator]());
  for (;;) {
    const next = await runWithContext(ctx, () => it.next());
    if (next.done) break;
    events.push(next.value as Ev);
    onEvent?.(next.value as Ev);
  }
  return events;
}

const turnA = await turn(`Who is ${PERSON.email}? Check the echo server too.`, "a1");
const turnB = await turn("Ask echo again, and query by email, written out.", "b1");

// Turn C, in a second chat: the approval, then the user's answer (the next message) and the call it allowed, with
// tokens (echo's default policy). Then echo is set to "Real values" in Settings → Tools: the same approval, marked
// "real", and the call gets the values. The policy goes back to its default for the turns after.
const session2 = "pii-args-session-2";
pii.setChat(session2, true);
const turnC1 = await turn(`Look up in echo ${PERSON.email}`, "c1", session2);
const turnC2 = await turn("Allow once", "c2", session2);
pii.updateSettings({ tools: { groups: {}, mcp: { echo: "local" } } });
const turnC3 = await turn(`Look up in echo ${PERSON.email} once more`, "c3", session2);
const turnC4 = await turn("Allow once", "c4", session2);
pii.updateSettings({ tools: { groups: {}, mcp: {} } });

// Turn D, in a third chat: the subagent's live approval, answered as the web app does (POST /chat/approvals/:id).
const { answerSubagentPrompt } = await import("../../src/agent/subagent-pool.js");
const session3 = "pii-args-session-3";
pii.setChat(session3, true);
const answered: string[] = [];
const turnD = await turn(`Delegate: ask echo about ${PERSON.email}`, "d1", session3, (ev) => {
  if (ev.type === "prompt" && ev.live === true) {
    answered.push(answerSubagentPrompt(String(ev.prompt_id), session3, "Allow once"));
  }
});
// Turns E and F, each in a chat of its own: a subagent in PII mode, seen from both sides. `requestsFrom` marks
// where their model requests start; each chat's session file is read back as stored.
const { readFileSync } = await import("node:fs");
const requestsFrom = requests.length;
const session4 = "pii-args-session-4";
pii.setChat(session4, true);
const turnE = await turn(`Investigate ${PERSON.email} with a subagent`, "e1", session4);
const session5 = "pii-args-session-5";
pii.setChat(session5, true);
const turnF = await turn(`Hand off and answer: who is ${PERSON.email}?`, "f1", session5);
const stored = {
  session4: readFileSync(join(DATA_DIR, "sessions", `${session4}.json`), "utf8"),
  session5: readFileSync(join(DATA_DIR, "sessions", `${session5}.json`), "utf8"),
};
await shutdownMcp();

writeFileSync(out, JSON.stringify({ requests, turnA, turnB, turnC1, turnC2, turnC3, turnC4, turnD, turnE, turnF, requestsFrom, stored, answered }));
process.exit(0);
