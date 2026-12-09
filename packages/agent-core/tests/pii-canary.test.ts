/**
 * PII mode's canary test (docs/design/pii-mode.md §11): canary values are seeded into a database
 * and into memory, the real agent loop runs two turns with tool calls, and no canary may appear
 * in any request a provider would have been sent: the system prompt, the history, tool results,
 * the `<rye_context>` block, the title, the decision model.
 *
 * The run is tests/fixtures/pii-canary-run.ts, started as its own process on temporary data and
 * config dirs (the loop writes sessions and usage to the data dir, which is fixed at import). No
 * model, harness, Keychain or database is reached; see that file.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EMAIL = "canary.person@example.invalid";
const NAME = "Canary Persona";
/** Every form a canary could leak in. */
const CANARIES = [EMAIL, "canary.person", NAME, "Persona", "202-555-0143", "2025550143", "4111", "second.canary", "5500 0000"];
/** The canary address as it is sent by default: its parts' tokens round the @. */
const EMAIL_TOKENS = String.raw`<EMAILPART_[a-z0-9]{2}_\d+>\.<EMAILPART_[a-z0-9]{2}_\d+>@<DOMAIN_[a-z0-9]{2}_\d+>`;

const CONFIGS = {
  // A hosted model (the Claude harness's provider id; the harness itself is never started: the run replaces
  // everything below the guard). The decision model is a chat model, so its requests are captured too.
  hosted: 'harness = "claude"\n\n[claude]\nmodel = "sonnet"\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\n\n[decision]\nprovider = "chat"\n',
  // A local model with "mask for local models too" on (the run sets it): Rye's own loop, with its between-round notes.
  local: 'llm_provider = ["ollama"]\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\nmodel = "scripted-local"\n\n[decision]\nprovider = "chat"\n',
};
const DATABASE = '\n[databases.crm]\ntype = "postgres"\nurl = "postgres://canary@127.0.0.1:1/shop"\ndatabase = "shop"\ndescription = "Canary CRM"\n';

interface Ev {
  type: string;
  [key: string]: unknown;
}
interface Result {
  requests: Array<{ model: string; provider: string; context: { systemPrompt?: string; messages: unknown[]; tools?: unknown[] } }>;
  turn1: Ev[];
  turn2: Ev[];
  title: string;
  afterTurn1: string;
  afterTurn2: string;
  memories: Array<{ key: string; value: string }>;
  dataDirFiles: string[];
  columns: Array<{ table: string; column: string; detected: string }>;
  vaultStatus: { vault: string; key: string | null };
}

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function run(mode: "on" | "off" | "default", config: keyof typeof CONFIGS): { result: Result; output: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "rye-pii-canary-"));
  dirs.push(root);
  const data = join(root, "data");
  const cfg = join(root, "config");
  const outFile = join(root, "result.json");
  Bun.spawnSync(["mkdir", "-p", data, cfg]);
  writeFileSync(join(cfg, "config.toml"), CONFIGS[config] + DATABASE);
  const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "pii-canary-run.ts")], {
    cwd: join(import.meta.dir, ".."),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root, // nothing of the user's is read: no ~/.config/rye, no ~/.local/share/rye
      TMPDIR: process.env.TMPDIR ?? "",
      RYE_DATA_DIR: data,
      RYE_CONFIG_DIR: cfg,
      RYE_BENCH_SQL_FIXTURE: join(root, "sql"),
      RYE_PII_KEYCHAIN: "0",
      NODE_ENV: "test",
      PII_CANARY_MODE: mode,
      PII_CANARY_OUT: outFile,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
  if (proc.exitCode !== 0) throw new Error(`the canary run failed (exit ${proc.exitCode}):\n${output.slice(-4000)}`);
  return { result: JSON.parse(readFileSync(outFile, "utf8")) as Result, output, root };
}

const text = (events: Ev[]) => events.filter((e) => e.type === "token").map((e) => e.content).join("");
const results = (events: Ev[]) => events.filter((e) => e.type === "tool_result").map((e) => String(e.content));
const piiStats = (events: Ev[]) => events.find((e) => e.type === "pii")?.stats as { masked: Record<string, number>; lateCatches: number; invented: string[]; warnings: string[] } | undefined;

function expectNoCanary(label: string, value: string) {
  for (const canary of CANARIES) {
    if (value.includes(canary)) throw new Error(`${label} contains the canary "${canary}": …${value.slice(Math.max(0, value.indexOf(canary) - 80), value.indexOf(canary) + 80)}…`);
  }
}

describe("canary values never reach a provider", () => {
  for (const [name, mode, config] of [
    ["a chat switched to PII mode, on a hosted model", "on", "hosted"],
    ["an environment that is on by default, on a masked local model", "default", "local"],
  ] as const) {
    test(
      name,
      () => {
        const { result: r, output } = run(mode, config);

        // 1. Not one request holds a canary: system prompt, history, tool results, context block, tool definitions.
        expect(r.requests.length).toBeGreaterThanOrEqual(6);
        r.requests.forEach((req, i) => expectNoCanary(`request ${i + 1} of ${r.requests.length} (${req.context.tools?.length ? "agent" : "helper"})`, JSON.stringify(req.context)));
        // Every kind of caller was in there: the agent's turns, the title, and the calls without tools (decision model, step labels).
        const agent = r.requests.filter((q) => (q.context.tools?.length ?? 0) > 0);
        const helpers = r.requests.filter((q) => !q.context.tools?.length);
        expect(agent.length).toBeGreaterThanOrEqual(5);
        expect(helpers.some((q) => /titles/i.test(q.context.systemPrompt ?? ""))).toBe(true);
        expect(helpers.some((q) => /concise summarizer/i.test(q.context.systemPrompt ?? ""))).toBe(true);
        expect(helpers.length).toBeGreaterThanOrEqual(3);
        // The seeded memory is in the system prompt, masked, and the prompt explains tokens.
        const system = agent[0].context.systemPrompt ?? "";
        expect(system).toMatch(new RegExp(String.raw`Escalate billing issues to ${EMAIL_TOKENS}; test card <CARD_[a-z0-9]{2}_\d+>`));
        expect(system).toContain("**Hidden values:**");
        // The user's message went out with tokens, its <rye_context> block intact.
        const firstUser = JSON.stringify(agent[0].context.messages);
        expect(firstUser).toMatch(new RegExp(String.raw`Who is the customer with email ${EMAIL_TOKENS}\? Their card on file should be <CARD_[a-z0-9]{2}_\d+>`));
        expect(firstUser).toContain("<rye_context>");
        // The query's row reached the model as tokens: the name and phone by their columns, the rest by pattern.
        const afterQuery = JSON.stringify(agent[1].context.messages);
        expect(afterQuery).toMatch(/<PERSON_[a-z0-9]{2}_\d+>/);
        expect(afterQuery).toMatch(/<PHONE_[a-z0-9]{2}_\d+>/);
        expect(afterQuery).toContain("prefers a call after five");
        expect(r.columns.map((c) => `${c.table}.${c.column}=${c.detected}`)).toEqual(expect.arrayContaining(["customers.full_name=person", "customers.email=email", "customers.phone=phone", "customers.card_number=card"]));

        // 2. The user's side has the real values everywhere.
        const reply1 = text(r.turn1);
        expect(reply1).toContain(`The customer is ${NAME} (${EMAIL}), phone +1 202-555-0143; plan gold.`);
        expect(reply1).not.toMatch(/<[A-Z]+_[a-z0-9]{2}_\d+>/);
        // The local SQL tool was given the real email (it found the row), and its result shows the row as it is.
        const sql = results(r.turn1).find((c) => c.includes("full_name"))!;
        expect(sql).toContain(NAME);
        expect(sql).toContain("4111 1111 1111 1111");
        const sqlCall = r.turn1.find((e) => e.type === "tool_start" && e.name === "sql_query_tool")!;
        expect(JSON.stringify(sqlCall.args)).toContain(`WHERE email = '${EMAIL}'`);
        // remember_tool stored the real values, not tokens.
        expect(r.memories.map((m) => m.value)).toContain(`${NAME} is reached at ${EMAIL}`);
        // The title was asked for with a token and came back with the value.
        expect(r.title).toBe(`About ${EMAIL}`);

        // 3. The outbound tool (Jira) was given the token, and its result says so; the user's view shows the value.
        const jira = results(r.turn2).find((c) => c.includes("Jira"))!;
        expect(jira).toContain("[PII mode] This tool reaches outside this machine, so it was given the tokens");
        const jiraCall = r.turn2.find((e) => e.type === "tool_start" && e.name === "jira_ticket_tool")!;
        expect(jiraCall.args).toEqual({ issue_key: EMAIL });
        const reply2 = text(r.turn2);
        expect(reply2).toContain(`Jira has nothing for ${EMAIL}.`);

        // 4. Each reply says what was masked; the token the model made up is left as written and reported.
        const stats1 = piiStats(r.turn1)!;
        expect(stats1.masked.EMAIL).toBeGreaterThanOrEqual(1);
        expect(stats1.masked.CARD).toBeGreaterThanOrEqual(1);
        expect(stats1.masked.PERSON).toBeGreaterThanOrEqual(1);
        expect(stats1.masked.PHONE).toBeGreaterThanOrEqual(1);
        expect(stats1.lateCatches).toBe(0);
        expect(stats1.invented).toEqual([]);
        expect(stats1.warnings).toEqual([]);
        const stats2 = piiStats(r.turn2)!;
        expect(stats2.invented).toHaveLength(1);
        expect(stats2.invented[0]).toMatch(/^<PERSON_[a-z0-9]{2}_9040>$/);
        expect(reply2).toContain(stats2.invented[0]);
        expect(stats2.lateCatches).toBe(0);
        // The event comes just before the run's end.
        expect(r.turn1.at(-2)?.type).toBe("pii");
        expect(r.turn1.at(-1)?.type).toBe("done");

        // 5. The session file holds tokens, and turn 2's file starts with turn 1's, byte for byte.
        expectNoCanary("the session file", r.afterTurn2);
        expect(r.afterTurn1).toMatch(new RegExp(EMAIL_TOKENS));
        expect(r.afterTurn2.startsWith(r.afterTurn1.slice(0, -1))).toBe(true);
        // And what a provider was sent as history in turn 2 is exactly turn 1's saved messages (prompt caching, the harness's session).
        const turn2First = agent.find((q) => JSON.stringify(q.context.messages).includes("Is there anything in Jira about them?"))!;
        const saved1 = JSON.parse(r.afterTurn1) as Array<Record<string, unknown>>;
        const strip = (m: Record<string, unknown>) => JSON.stringify({ role: m.role, content: m.content });
        expect((turn2First.context.messages as Array<Record<string, unknown>>).slice(0, saved1.length).map(strip)).toEqual(saved1.map(strip));
        // The system prompt is the same for every round of a turn.
        const turn1Prompts = new Set(agent.filter((q) => !JSON.stringify(q.context.messages).includes("Is there anything in Jira about them?")).map((q) => q.context.systemPrompt));
        expect(turn1Prompts.size).toBe(1);

        // 6. The vault exists, with its key outside the Keychain; nothing the process printed holds a value.
        expect(r.dataDirFiles).toContain("pii-vault.db");
        expect(r.vaultStatus).toEqual({ vault: "ready", key: "memory" });
        expectNoCanary("the process's log", output);
        if (config === "local") {
          // Rye's own loop adds a note between tool rounds; it travels like any message.
          expect(JSON.stringify(agent[1].context.messages)).toContain("[System] You have completed iteration 1");
        }
      },
      60_000,
    );
  }

  test(
    "outside PII mode nothing changes: values go as they are, and nothing is created",
    () => {
      const { result: r } = run("off", "hosted");
      // The same run does leak when PII mode is off, which is what makes the test above mean something.
      const all = JSON.stringify(r.requests);
      expect(all).toContain(EMAIL);
      expect(all).toContain(NAME);
      expect(all).toContain("4111 1111 1111 1111");
      // The prompt has no word about tokens, the session file holds what was said, and there is no event.
      const agent = r.requests.filter((q) => (q.context.tools?.length ?? 0) > 0);
      expect(agent[0].context.systemPrompt).not.toContain("Hidden values");
      expect(agent[0].context.systemPrompt).not.toContain("token that stands for");
      expect(r.afterTurn1).toContain(EMAIL);
      expect(piiStats(r.turn1)).toBe(undefined);
      expect(piiStats(r.turn2)).toBe(undefined);
      expect(results(r.turn2).find((c) => c.includes("Jira"))).not.toContain("[PII mode]");
      expect(text(r.turn1)).toContain(`The customer is ${NAME} (${EMAIL})`);
      expect(r.title).toBe(`About ${EMAIL}`);
      // No vault, no key, no classified columns: only the settings file that turned it off.
      expect(r.dataDirFiles.filter((f) => f.startsWith("pii"))).toEqual(["pii-settings.json"]);
      expect(r.vaultStatus).toEqual({ vault: "none", key: null });
      expect(r.columns).toEqual([]);
    },
    60_000,
  );
});
