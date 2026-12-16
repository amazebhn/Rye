/**
 * The canary run of tests/pii-canary.test.ts: two turns of the real agent loop, with tool calls,
 * against a scripted model, in a process of its own.
 *
 * It runs in its own process because the loop reads and writes the data dir (sessions, usage, the
 * vault), and the data dir is fixed when config.ts is first imported: the test starts this file
 * with `RYE_DATA_DIR` and `RYE_CONFIG_DIR` pointing at temporary folders, so nothing here can touch
 * a real one (it refuses to run otherwise). No model is called: a function below PII mode's guard
 * records every request a provider would have been sent and answers from a script. No harness is
 * started, no Keychain is used (the vault's key lives in memory), no database is reached (the SQL
 * tools are served from a SQLite file by the benchmark's fixture driver).
 *
 * PII_CANARY_MODE: "on" (the chat is in PII mode), "off" (it isn't: what Rye did before PII mode),
 * "default" (no chat switch; the environment's default is on).
 * PII_CANARY_OUT: where the result is written as JSON.
 */

import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dataDir = process.env.RYE_DATA_DIR ?? "";
const configDir = process.env.RYE_CONFIG_DIR ?? "";
const out = process.env.PII_CANARY_OUT ?? "";
const mode = process.env.PII_CANARY_MODE ?? "on";
const tmp = resolve(tmpdir());
for (const dir of [dataDir, configDir, out]) {
  if (!dir || !(resolve(dir).startsWith(tmp) || resolve(dir).startsWith("/private" + tmp) || resolve(dir).startsWith("/tmp/"))) {
    console.error(`refusing to run outside a temporary directory: "${dir}"`);
    process.exit(2);
  }
}

export const CANARY = {
  email: "canary.person@example.invalid",
  name: "Canary Persona",
  phone: "+1 202-555-0143",
  card: "4111 1111 1111 1111",
  other: "second.canary@example.invalid",
};

// The database the SQL tools will read: one customers table whose columns hold personal data.
const fixtureDir = process.env.RYE_BENCH_SQL_FIXTURE ?? "";
mkdirSync(fixtureDir, { recursive: true });
{
  const db = new Database(join(fixtureDir, "shop.sqlite"));
  db.exec("CREATE TABLE customers (id INTEGER PRIMARY KEY, full_name TEXT, email TEXT, phone TEXT, card_number TEXT, plan TEXT, notes TEXT)");
  db.query("INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?, ?)").run(1, CANARY.name, CANARY.email, CANARY.phone, CANARY.card, "gold", "prefers a call after five");
  db.query("INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?, ?)").run(2, "Second Persona", CANARY.other, "+1 202-555-0188", "5500 0000 0000 0004", "free", "none");
  db.close();
}

// Everything below imports Rye, which reads the data and config dirs set above.
const { DATA_DIR } = await import("../../src/config.js");
if (resolve(DATA_DIR) !== resolve(dataDir)) {
  console.error("the data dir is not the temporary one");
  process.exit(2);
}
const { runAgent, generateChatTitle } = await import("../../src/agent/loop.js");
const { MemoryStore } = await import("../../src/memory/store.js");
const { SOPStore } = await import("../../src/sop/store.js");
const { runWithContext } = await import("../../src/run-context.js");
const { setModelTransportForTests } = await import("../../src/pii/guard.js");
const { enablePii, withPiiForSession } = await import("../../src/pii/service.js");
const { memoryKeySource } = await import("../../src/pii/key.js");
const { lastUserText, scriptedReply } = await import("../../src/pii/fake-model.js");
type Context = import("@earendil-works/pi-ai").Context;
type ScriptedReply = import("../../src/pii/fake-model.js").ScriptedReply;

const pii = enablePii(DATA_DIR, { keySource: memoryKeySource() });
// PII mode is on by default: "default" leaves that as it is; "off" is the user turning it off.
if (mode === "default") pii.updateSettings({ maskLocalModels: true });
if (mode === "off") pii.updateSettings({ defaults: { default: false } });
if (mode === "on") pii.updateSettings({ maskLocalModels: true });

// --- the scripted model ---

const requests: Array<{ model: string; provider: string; context: Context }> = [];
/** An address as PII mode writes it: one `<EMAIL_…>` token, or (the default) its parts' tokens round the @. */
const EMAIL_TOKENS = /<EMAIL_[a-z0-9]{2}_\d+>|(?:<EMAILPART_[a-z0-9]{2}_\d+>[._+-]?)+@(?:<DOMAIN_[a-z0-9]{2}_\d+>|[\w-]+(?:\.[\w-]+)+)/;
const first = (text: string, type: string): string =>
  (type === "EMAIL" ? EMAIL_TOKENS : new RegExp(`<${type}_[a-z0-9]{2}_\\d+>`)).exec(text)?.[0] ?? `(no ${type})`;
const allText = (context: Context): string => JSON.stringify(context.messages);

function script(context: Context): ScriptedReply {
  // Calls without tools: the title, step labels, the decision model, a goal check.
  if (!context.tools || context.tools.length === 0) {
    if (/titles/i.test(context.systemPrompt ?? "")) {
      // The title names what it was shown: a token in PII mode, the value outside it.
      const about = /User message: (.*)/.exec(allText(context))?.[1] ?? "";
      return { text: `About ${first(about, "EMAIL") !== "(no EMAIL)" ? first(about, "EMAIL") : (/[\w.]+@[\w.]+/.exec(about)?.[0] ?? "nothing")}` };
    }
    return { text: "Checked the customers table" };
  }
  const said = lastUserText(context);
  let at = context.messages.length - 1;
  while (at >= 0 && !(context.messages[at].role === "user" && !String((context.messages[at] as { content: unknown }).content).startsWith("[System]"))) at--;
  const since = context.messages.slice(at + 1);
  const turns = since.filter((m) => m.role === "assistant").length;
  const seen = JSON.stringify(since) + allText(context);
  const email = /@/.test(said) ? (/[\w.]+@[\w.]+/.exec(said)?.[0] ?? "") : "";
  const emailRef = first(said, "EMAIL") !== "(no EMAIL)" ? first(said, "EMAIL") : email || first(seen, "EMAIL");

  if (/who is the customer/i.test(said)) {
    if (turns === 0) {
      return { text: "Looking up the customer.", toolCalls: [{ name: "sql_query_tool", arguments: { connection: "crm", query: `SELECT id, full_name, email, phone, card_number, plan, notes FROM customers WHERE email = '${emailRef}'` } }] };
    }
    const result = JSON.stringify(since.filter((m) => m.role === "toolResult"));
    // Outside PII mode the model sees the row itself and names what it saw.
    const person = first(result, "PERSON") !== "(no PERSON)" ? first(result, "PERSON") : CANARY.name;
    const phone = first(result, "PHONE") !== "(no PHONE)" ? first(result, "PHONE") : CANARY.phone;
    if (turns === 1) return { toolCalls: [{ name: "remember_tool", arguments: { key: "canary customer", value: `${person} is reached at ${emailRef}` } }] };
    return { text: `The customer is ${person} (${emailRef}), phone ${phone}; plan gold.`, chunk: 5 };
  }
  if (/jira/i.test(said)) {
    const ref = first(seen, "EMAIL") !== "(no EMAIL)" ? first(seen, "EMAIL") : CANARY.email;
    if (turns === 0) return { text: "Checking Jira.", toolCalls: [{ name: "jira_ticket_tool", arguments: { issue_key: ref } }] };
    const prefix = /<[A-Z]+_([a-z0-9]{2})_\d+>/.exec(seen)?.[1] ?? "zz";
    return { text: `Jira has nothing for ${ref}. Also <PERSON_${prefix}_9040> came to mind.`, chunk: 4 };
  }
  return { text: "I have nothing to add." };
}

setModelTransportForTests((model, context) => {
  requests.push({ model: model.id, provider: model.provider, context: JSON.parse(JSON.stringify(context)) as Context });
  return scriptedReply(model, script(context));
});

// --- the run ---

const memory = new MemoryStore();
// A saved memory: it is in every system prompt, so its values must be masked there too.
memory.save("escalation contact", `Escalate billing issues to ${CANARY.email}; test card ${CANARY.card}.`);
const sops = new SOPStore();
const sessionId = "canary-session-1";
if (mode === "on") pii.setChat(sessionId, true);

type Ev = { type: string } & Record<string, unknown>;
async function turn(message: string, turnId: string, withContext: boolean): Promise<Ev[]> {
  const events: Ev[] = [];
  const run = () => runAgent(sessionId, message, sops, memory, undefined, undefined, undefined, turnId);
  if (!withContext) {
    for await (const ev of run()) events.push(ev as Ev);
    return events;
  }
  // As the server and background runs do: every step inside the run's own context.
  const ctx = { envKey: null, sopDraftMode: false, pendingDraftEvents: [] };
  const it = runWithContext(ctx, () => run()[Symbol.asyncIterator]());
  for (;;) {
    const next = await runWithContext(ctx, () => it.next());
    if (next.done) break;
    events.push(next.value as Ev);
  }
  return events;
}

const sessionFile = () => {
  const path = join(DATA_DIR, "sessions", `${sessionId}.json`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};

const question = `Who is the customer with email ${CANARY.email}? Their card on file should be ${CANARY.card}.`;
const turn1 = await turn(question, "t1", true);
const afterTurn1 = sessionFile();
const reply1 = turn1.filter((e) => e.type === "token").map((e) => e.content).join("");
const title = await withPiiForSession(sessionId, () => generateChatTitle(question, reply1));
// The second turn has no run context to carry the scope: runAgent carries it itself.
const turn2 = await turn("Is there anything in Jira about them?", "t2", false);
const afterTurn2 = sessionFile();

writeFileSync(
  out,
  JSON.stringify({
    mode,
    requests,
    turn1,
    turn2,
    title,
    afterTurn1,
    afterTurn2,
    memories: memory.all().map((m) => ({ key: m.key, value: m.value })),
    dataDirFiles: readdirSync(DATA_DIR).sort(),
    columns: pii.columnList(),
    vaultStatus: pii.status(),
  }),
);
process.exit(0);
