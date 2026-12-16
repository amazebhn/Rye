/**
 * PII mode: what a tool is given in a chat in PII mode (docs/design/pii-mode.md §6). A tool that runs on this
 * machine (`local`) gets the real values, by every path a call can come by; one that reaches outside it
 * (`outbound`: MCP servers, Jira, AWS, code sessions) gets the tokens, and its result tells the model it couldn't
 * look them up.
 *
 * The end-to-end part runs tests/fixtures/pii-tool-args-run.ts as its own process on temporary data and config
 * dirs, like the canary test: the real loop against a scripted model, the SQL tools on a SQLite fixture, and a
 * stdio MCP fixture that echoes what it got. The Claude harness is covered at its stream: a scripted Claude Code
 * (no process) under the guard.
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, type Api, type AssistantMessage, type Context, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { claudeAgentSdkApi, closeClaudeSessions } from "../src/harness/claude-sdk.js";
import { guardModels } from "../src/pii/guard.js";
import { PiiScope } from "../src/pii/scope.js";
import { cutOutsideTokens, cutOutsideTokensEnd, outboundToolNote, piiCut, piiCutEnd, piiToolArgs, setPiiToolGroups, withPiiScope } from "../src/pii/service.js";
import { BUILTIN_TOKEN_TYPES } from "../src/pii/settings.js";
import { looksLikeSql, restoreSqlText, restoreText, scanTokens, StreamRestorer, type TokenLookup } from "../src/pii/tokens.js";
import type { SubagentUpdate } from "@rye/shared";
import { applySubagentUpdate, collectedSubagents } from "../../../apps/web/src/utils/subagents";
import type { ToolCall } from "../../../apps/web/src/utils/types";

test("what counts as SQL for quoting", () => {
  for (const sql of ["SELECT 1", "  with x as (select 1) select * from x", "-- note\nSELECT 1", "/* a */ (select 1)", "EXPLAIN SELECT 1"]) expect(looksLikeSql(sql)).toBe(true);
  for (const text of ["find O'Brien", "selected rows", "Who is <PERSON_k7_4>?", "[{\"select\": 1}]"]) expect(looksLikeSql(text)).toBe(false);
});
import { ChatVault } from "../src/pii/vault.js";

const EMAIL = "jane.doe@acme.invalid";
const NAME = "Sean O'Brien";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  setPiiToolGroups(() => null);
  closeClaudeSessions();
});

const outboundNames = (name: string) => (name.startsWith("mcp__") || name === "jira_ticket_tool" ? "outbound" : name === "history_search_tool" ? "none" : "local");

function scope(): PiiScope {
  const s = new PiiScope("s1", new ChatVault("k7"), {
    types: new Set(["email", "phone", "card", "iban", "ssn", "ip", "person", "address"]),
    emailForm: "parts",
    dates: "off",
    custom: [],
    strictness: "block",
    maskLocalModels: false,
    toolPolicy: outboundNames,
    knownTypes: BUILTIN_TOKEN_TYPES,
  });
  // jane.doe@acme.invalid → <EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>; the name from a person column → <PERSON_k7_4>.
  expect(s.tokenize(EMAIL)).toBe("<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>");
  s.registerKnown("PERSON", NAME);
  expect(s.tokenize(NAME)).toBe("<PERSON_k7_4>");
  return s;
}

describe("piiCut", () => {
  test("at every length: never a piece of a token, never an email piece or the name, as written or once masked again", () => {
    const s = scope();
    const text = `SELECT * FROM c WHERE email = '${EMAIL}' AND n = '${NAME}' -- for ${EMAIL}, and ${NAME}`;
    withPiiScope(s, () => {
      for (let max = 0; max < s.tokenize(text).length; max++) {
        const out = piiCut(text, max);
        expect(out).not.toMatch(/<[A-Z]/);
        for (const piece of ["jane", "doe", "acme", "Sean", "O'Bri"]) {
          // The whole value is fine to show (the guard masks it whole again); a piece of it is not.
          const rest = out.split(EMAIL).join("").split(NAME).join("");
          expect(rest).not.toContain(piece);
        }
        // What the model would be sent of it, masked again by the guard: no value at all.
        expect(s.tokenize(out)).not.toMatch(/jane|doe|Sean/);
      }
    });
    // A public provider's domain stays visible; the pieces before it still go whole or not at all.
    expect(cutOutsideTokens("to <EMAILPART_k7_1>.<EMAILPART_k7_2>@gmail.com now", 30)).toBe("to ");
    expect(cutOutsideTokens("to <EMAILPART_k7_1>.<EMAILPART_k7_2>@gmail.com now", 46)).toBe("to <EMAILPART_k7_1>.<EMAILPART_k7_2>@gmail.com");
    // Nothing that only looks like markup is dropped.
    expect(cutOutsideTokens("a <div> b", 5)).toBe("a <di");
  });
});

describe("piiCutEnd", () => {
  test("at every length: the end of the text, never a piece of a token, an email piece or the name, as written or once masked again", () => {
    const s = scope();
    const text = `For ${EMAIL}, and ${NAME} -- SELECT * FROM c WHERE email = '${EMAIL}' AND n = '${NAME}'`;
    withPiiScope(s, () => {
      const whole = s.tokenize(text).length;
      for (let max = 0; max < whole; max++) {
        const out = piiCutEnd(text, max);
        expect(out.startsWith("…")).toBe(true);
        expect(out).not.toMatch(/<[A-Z]|[A-Z_]*_k7_\d+>/);
        // Always a true end of the text, never longer than asked once masked.
        expect(text.endsWith(out.slice(1))).toBe(true);
        expect(s.tokenize(out.slice(1)).length).toBeLessThanOrEqual(max);
        for (const piece of ["jane", "doe", "acme", "Sean", "Brien"]) {
          // The whole value is fine to show (the guard masks it whole again); a piece of it is not.
          const rest = out.split(EMAIL).join("").split(NAME).join("");
          expect(rest).not.toContain(piece);
        }
        expect(s.tokenize(out)).not.toMatch(/jane|doe|Sean|Brien/);
      }
      expect(piiCutEnd(text, whole)).toBe(text);
    });
    // Outside PII mode a plain cut from the end.
    expect(piiCutEnd("abcdef", 3)).toBe("…def");
    expect(piiCutEnd("abc", 3)).toBe("abc");
    // A public provider's domain stays visible; a cut inside the address drops all of it, and a cut between two
    // whole tokens of one address does too.
    expect(cutOutsideTokensEnd("to <EMAILPART_k7_1>.<EMAILPART_k7_2>@gmail.com now", 10)).toBe(" now");
    expect(cutOutsideTokensEnd("to <EMAILPART_k7_1>.<EMAILPART_k7_2>@gmail.com now", 30)).toBe(" now");
    expect(cutOutsideTokensEnd("to <EMAILPART_k7_1>.<EMAILPART_k7_2>@gmail.com now", 47)).toBe("<EMAILPART_k7_1>.<EMAILPART_k7_2>@gmail.com now");
    expect(cutOutsideTokensEnd("a <PERSON_k7_4> b", 6)).toBe(" b");
    // Nothing that only looks like markup is dropped.
    expect(cutOutsideTokensEnd("a <div> b", 5)).toBe("iv> b");
  });
});

describe("token forms the model writes in tool arguments", () => {
  const cases: Array<[string, string, string]> = [
    ["email in parts, in a SQL string", "SELECT * FROM c WHERE email = '<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>'", `SELECT * FROM c WHERE email = '${EMAIL}'`],
    ["one part alone, in a LIKE", "SELECT * FROM c WHERE email LIKE '<EMAILPART_k7_1>.%'", "SELECT * FROM c WHERE email LIKE 'jane.%'"],
    ["brackets dropped", "SELECT * FROM c WHERE email = 'EMAILPART_k7_1.EMAILPART_k7_2@DOMAIN_k7_3'", `SELECT * FROM c WHERE email = '${EMAIL}'`],
    ["brackets doubled, case changed, spaces put in", "SELECT * FROM c WHERE email = '<<emailpart_K7_1>>.< EMAILPART_k7_2 >@<DOMAIN _k7_ 3>'", `SELECT * FROM c WHERE email = '${EMAIL}'`],
    ["the type split with an underscore", "SELECT * FROM c WHERE email = '<EMAIL_PART_k7_1>.<email_part_k7_2>@<DOMAIN_k7_3>'", `SELECT * FROM c WHERE email = '${EMAIL}'`],
    ["a value holding a quote, inside a SQL string", "SELECT plan FROM c WHERE full_name = '<PERSON_k7_4>'", "SELECT plan FROM c WHERE full_name = 'Sean O''Brien'"],
    ["the same, in a CTE with a comment holding a quote", "WITH x AS (SELECT 1) -- it's here\nSELECT * FROM c WHERE n = '<PERSON_k7_4>' OR m = \"<PERSON_k7_4>\"", "WITH x AS (SELECT 1) -- it's here\nSELECT * FROM c WHERE n = 'Sean O''Brien' OR m = \"Sean O'Brien\""],
    ["outside quotes, a value is put back as it is", "SELECT 1 /* <PERSON_k7_4> */", "SELECT 1 /* Sean O'Brien */"],
    ["not SQL: put back as written", "find <PERSON_k7_4> please", `find ${NAME} please`],
  ];
  for (const [name, written, expected] of cases) {
    test(name, () => {
      const s = scope();
      const args = { query: written, nested: { list: [written, 3, null], keep: "plain" } };
      const restored = s.argsForTool("sql_query_tool", args);
      expect(restored.query).toBe(expected);
      // Every string inside, at any depth; other values untouched.
      expect(restored.nested.list).toEqual([expected, 3, null]);
      expect(restored.nested.keep).toBe("plain");
      // Twice is the same as once (the guard restores as the reply arrives, executeTool again before the tool runs).
      expect(s.argsForTool("sql_query_tool", restored)).toEqual(restored);
    });
  }

  test("a token inside a JSON document held in a string argument", () => {
    const s = scope();
    const args = { filter: JSON.stringify({ email: "<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>" }) };
    expect(JSON.parse(s.argsForTool("custom_lookup_tool", args).filter)).toEqual({ email: EMAIL });
  });

  test("a whole-address token in parts mode, or a number never issued, is left as written (and reported)", () => {
    const s = scope();
    const out = s.argsForTool("sql_query_tool", { q: "SELECT 1 WHERE e = '<EMAIL_k7_1>' OR p = '<PERSON_k7_99>'" });
    expect(out.q).toBe("SELECT 1 WHERE e = '<EMAIL_k7_1>' OR p = '<PERSON_k7_99>'");
  });

  test("outbound and none policies are left with their tokens", () => {
    const s = scope();
    const args = { email: "<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>" };
    expect(s.argsForTool("mcp__crm__find", args)).toBe(args);
    expect(s.argsForTool("jira_ticket_tool", args)).toBe(args);
    expect(s.argsForTool("history_search_tool", args)).toBe(args);
  });

  test("the reply's tool calls are restored the same way (the guard's path)", () => {
    const s = scope();
    const reply = {
      role: "assistant",
      content: [
        { type: "toolCall", id: "a", name: "sql_query_tool", arguments: { query: "SELECT 1 FROM c WHERE n = '<PERSON_k7_4>'" } },
        { type: "toolCall", id: "b", name: "mcp__crm__find", arguments: { email: "<EMAIL_PART_k7_1>" } },
      ],
    } as unknown as AssistantMessage;
    const [local, outbound] = s.restoreMessage(reply).content as Array<{ arguments: Record<string, string> }>;
    expect(local.arguments.query).toBe("SELECT 1 FROM c WHERE n = 'Sean O''Brien'");
    expect(outbound.arguments.email).toBe("<EMAIL_PART_k7_1>");
  });

  test("piiToolArgs (executeTool's) restores in PII mode only", () => {
    const s = scope();
    const args = { query: "SELECT 1 FROM c WHERE n = '<PERSON_k7_4>'" };
    expect(piiToolArgs("sql_query_tool", args)).toBe(args);
    withPiiScope(s, () => {
      expect(piiToolArgs("sql_query_tool", args)).toEqual({ query: "SELECT 1 FROM c WHERE n = 'Sean O''Brien'" });
      expect(piiToolArgs("mcp__crm__find", args)).toBe(args);
    });
  });

  test("an underscore-split type reads the same whole and streamed in pieces, and never swallows a prefix", () => {
    const lookup: TokenLookup = (m) => (m.prefix === "k7" && m.n === 1 && m.type === "EMAILPART" ? { value: "jane" } : "foreign");
    const text = "a <EMAIL_PART_k7_1>, b email_part_k7_1. c EMAIL_k7_1 d user_name_ab_12 e EMAIL_PARTY";
    const whole = restoreText(text, lookup);
    expect(whole).toBe("a jane, b jane. c EMAIL_k7_1 d user_name_ab_12 e EMAIL_PARTY");
    for (let cut = 1; cut < text.length; cut++) {
      const r = new StreamRestorer(lookup);
      expect(r.push(text.slice(0, cut)) + r.push(text.slice(cut)) + r.flush()).toBe(whole);
    }
    expect(scanTokens("<EMAIL_k7_3>", true).matches[0]).toMatchObject({ type: "EMAIL", prefix: "k7", n: 3 });
    expect(scanTokens("<BIRTH_DATE_k7_3>", true).matches[0]).toMatchObject({ type: "BIRTHDATE", prefix: "k7", n: 3 });
    expect(restoreSqlText("SELECT '<EMAIL_PART_k7_1>'", lookup)).toBe("SELECT 'jane'");
  });
});

describe("the note an outbound tool's result gets", () => {
  test("it says the lookup couldn't work and where to change it, and only when tokens went out", () => {
    const s = scope();
    setPiiToolGroups((name) => (name.startsWith("mcp__crm__") ? "mcp:crm" : name === "jira_ticket_tool" ? "jira" : null));
    withPiiScope(s, () => {
      const note = outboundToolNote("mcp__crm__find", { email: "<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>" });
      expect(note).toContain("given the tokens");
      expect(note).toContain("says nothing about whether the real value exists");
      expect(note).toContain("Don't report it as not found");
      expect(note).toContain('the MCP server "crm" have real values in Settings → Tools');
      expect(outboundToolNote("jira_ticket_tool", { q: "<PERSON_k7_4>" })).toContain('the "jira" tools');
      expect(outboundToolNote("mcp__crm__find", { email: "nobody" })).toBe("");
      expect(outboundToolNote("sql_query_tool", { q: "<PERSON_k7_4>" })).toBe("");
    });
    expect(outboundToolNote("mcp__crm__find", { email: "<PERSON_k7_4>" })).toBe("");
  });
});

// ---------------------------------------------------------------------------
// The Claude harness: Rye's tools reach the loop through the harness's stream, under the same guard.
// ---------------------------------------------------------------------------

const CLAUDE = { id: "sonnet", name: "Claude", api: "claude-agent-sdk", provider: "claude" } as unknown as Model<Api>;

function* toolTurn(id: string, toolUseId: string, name: string, args: object) {
  yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id, usage: { input_tokens: 20 } } } };
  yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: toolUseId, name: `mcp__rye__${name}` } } };
  yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(args) } } };
  yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } };
  yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } };
  yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } };
}

describe("the Claude harness", () => {
  test("a tool call Claude writes with tokens comes back to the loop by its policy; Claude Code only ever sees tokens", async () => {
    const prompts: string[] = [];
    // A scripted Claude Code: it reads the prompt and calls two of Rye's tools with the tokens it was sent.
    const query = ({ prompt }: { prompt: AsyncIterable<{ message: { content: Array<{ text?: string }> } }> }) => {
      const input = prompt[Symbol.asyncIterator]();
      const gen = (async function* () {
        const next = await input.next();
        if (next.done) return;
        const text = next.value.message.content.map((b) => b.text ?? "").join("\n");
        prompts.push(text);
        const email = /(?:<EMAILPART_k7_\d+>\.?)+@<DOMAIN_k7_\d+>/.exec(text)?.[0] ?? "";
        yield* toolTurn("msg_1", "toolu_1", "sql_query_tool", { query: `SELECT * FROM c WHERE email = '${email}' OR full_name = '<PERSON_k7_4>'` });
        await input.next();
      })();
      return Object.assign(gen, { close() { void gen.return(undefined); } });
    };
    const harness = claudeAgentSdkApi({ query: query as never });
    const guarded = guardModels({ stream: harness.stream, streamSimple: harness.streamSimple } as unknown as MutableModels);
    const s = scope();
    const context: Context = {
      systemPrompt: "sys",
      tools: [{ name: "sql_query_tool", description: "SQL", parameters: Type.Object({ query: Type.String() }) }],
      messages: [{ role: "user", content: `Who is ${EMAIL}?`, timestamp: 1 }],
    };
    const message = await withPiiScope(s, () => guarded.stream(CLAUDE, normalizeContext(context), {}).result());
    expect(prompts[0]).toContain("<EMAILPART_k7_1>.<EMAILPART_k7_2>@<DOMAIN_k7_3>");
    expect(prompts[0]).not.toContain(EMAIL);
    const call = message.content.find((b) => b.type === "toolCall") as { name: string; arguments: { query: string } };
    expect(call.name).toBe("sql_query_tool");
    expect(call.arguments.query).toBe(`SELECT * FROM c WHERE email = '${EMAIL}' OR full_name = 'Sean O''Brien'`);
  });
});

// ---------------------------------------------------------------------------
// The real loop
// ---------------------------------------------------------------------------

interface Ev {
  type: string;
  [key: string]: unknown;
}
interface Result {
  requests: Array<{ system: string; context: { messages: unknown[] } }>;
  turnA: Ev[];
  turnB: Ev[];
  turnC1: Ev[];
  turnC2: Ev[];
  turnC3: Ev[];
  turnC4: Ev[];
  turnD: Ev[];
  turnE: Ev[];
  turnF: Ev[];
  requestsFrom: number;
  stored: { session4: string; session5: string };
  answered: string[];
}

/** The fixture runs once for the tests that read it. */
let ran: { result: Result; output: string } | null = null;
function runFixture(): { result: Result; output: string } {
  ran ??= runFixtureOnce();
  return ran;
}

function runFixtureOnce(): { result: Result; output: string } {
  const root = mkdtempSync(join(tmpdir(), "rye-pii-args-"));
  dirs.push(root);
  const data = join(root, "data");
  const cfg = join(root, "config");
  const outFile = join(root, "result.json");
  Bun.spawnSync(["mkdir", "-p", data, cfg]);
  writeFileSync(
    join(cfg, "config.toml"),
    'harness = "claude"\n\n[claude]\nmodel = "sonnet"\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\n\n[decision]\nprovider = "chat"\n' +
      '\n[databases.crm]\ntype = "postgres"\nurl = "postgres://args@127.0.0.1:1/shop"\ndatabase = "shop"\ndescription = "Test CRM"\n',
  );
  const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "pii-tool-args-run.ts")], {
    cwd: join(import.meta.dir, ".."),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      TMPDIR: process.env.TMPDIR ?? "",
      RYE_DATA_DIR: data,
      RYE_CONFIG_DIR: cfg,
      RYE_BENCH_SQL_FIXTURE: join(root, "sql"),
      RYE_PII_KEYCHAIN: "0",
      RYE_TASKS_NATIVE_NOTIFICATIONS: "0",
      NODE_ENV: "test",
      PII_ARGS_OUT: outFile,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${proc.stdout.toString()}\n${proc.stderr.toString()}`;
  if (proc.exitCode !== 0) throw new Error(`the run failed (exit ${proc.exitCode}):\n${output.slice(-4000)}`);
  return { result: JSON.parse(readFileSync(outFile, "utf8")) as Result, output };
}

const results = (events: Ev[], name: string) => events.filter((e) => e.type === "tool_result" && e.name === name).map((e) => String(e.content));

describe("through the real loop", () => {
  test(
    "local tools get real values (main loop, subagent, a call written as text); the MCP server gets tokens and its result says so",
    () => {
      const { result: r } = runFixture();
      const sql = results(r.turnA, "sql_query_tool");
      expect(sql).toHaveLength(3);
      // By the email in parts: the row was found.
      expect(sql[0]).toContain(NAME);
      // By the name with an apostrophe, inside the model's quotes: found, not a syntax error.
      expect(sql[1]).toContain("gold-plan");
      expect(sql[1]).not.toMatch(/error/i);
      // By a token the model wrote as "email_part": found.
      expect(sql[2]).toContain("gold-plan");

      // The MCP server got exactly the tokens, nested ones too, and the model is told it couldn't look them up.
      const mcp = results(r.turnA, "mcp__echo__lookup")[0];
      expect(mcp).toMatch(/echo received \{"email":"<EMAILPART_[a-z0-9]{2}_\d+>\.<EMAILPART_[a-z0-9]{2}_\d+>@<DOMAIN_[a-z0-9]{2}_\d+>","extra":\{"who":\["<PERSON_[a-z0-9]{2}_\d+>"\]\}\}/);
      expect(mcp).toContain("[PII mode] This tool reaches outside this machine");
      expect(mcp).toContain('the MCP server "echo" have real values');
      expect(mcp).not.toContain("jane");
      // The user's tool row shows the values.
      const mcpStart = r.turnA.find((e) => e.type === "tool_start" && e.name === "mcp__echo__lookup")!;
      expect(JSON.stringify(mcpStart.args)).toContain("jane.doe@acme.invalid");

      // The subagent: its SQL by the name found the row; its MCP call got the token, with the note.
      const sub = r.turnA.filter((e) => e.type === "subagent").map((e) => e.update as { phase: string; name?: string; content?: string });
      const subSql = sub.find((u) => u.phase === "tool_result" && u.name === "sql_query_tool")!;
      expect(subSql.content).toContain("gold-plan");
      const subMcp = sub.find((u) => u.phase === "tool_result" && u.name === "mcp__echo__lookup")!;
      expect(subMcp.content).toMatch(/echo received \{"email":"<PERSON_[a-z0-9]{2}_\d+>"\}/);
      expect(subMcp.content).toContain("[PII mode]");

      // Turn B: calls written out as text run by policy: SQL with values (quote escaped), the MCP server with tokens.
      const written = results(r.turnB, "sql_query_tool")[0];
      expect(written).toContain("gold-plan");
      const writtenMcp = results(r.turnB, "mcp__echo__lookup")[0];
      expect(writtenMcp).toMatch(/echo received \{"email":"<EMAILPART_[a-z0-9]{2}_\d+>\.<EMAILPART_[a-z0-9]{2}_\d+>@<DOMAIN_[a-z0-9]{2}_\d+>"\}/);
      expect(writtenMcp).toContain("[PII mode]");

      // Turn C: the approval for a call holding masked values is the ordinary one, marked with PII mode's shield
      // from the server's policy, the arguments last (the card reads them as JSON) as the user reads them.
      // The echo fixture's tool is marked read-only, so the read-only choice is among them.
      const NORMAL = ["Allow once", "Allow this tool for this session", "Allow read-only tools from this server for this session", "Deny"];
      const ask = r.turnC1.find((e) => e.type === "prompt")!;
      expect(ask.options).toEqual(NORMAL);
      expect(ask.pii).toBe("tokens");
      expect(ask.tool).toBe("mcp__echo__lookup");
      const question = String(ask.question);
      expect(JSON.parse(question.slice(question.indexOf("\n\nArguments:") + "\n\nArguments:".length))).toEqual({ email: "jane.doe@acme.invalid" });
      expect(question).not.toContain("PII mode");
      expect(r.turnC1.at(-1)!.type).toBe("done");
      // Allowed: the call runs with tokens (an MCP server's default), and its result says so.
      const allowed = results(r.turnC2, "mcp__echo__lookup")[0];
      expect(allowed).toMatch(/echo received \{"email":"<EMAILPART_[a-z0-9]{2}_\d+>\.<EMAILPART_[a-z0-9]{2}_\d+>@<DOMAIN_[a-z0-9]{2}_\d+>"\}/);
      expect(allowed).toContain("[PII mode]");
      // Echo set to "Real values" in Settings → Tools: the same choices, the shield says "real", the call gets values.
      const askReal = r.turnC3.find((e) => e.type === "prompt")!;
      expect(askReal.options).toEqual(NORMAL);
      expect(askReal.pii).toBe("real");
      const real = results(r.turnC4, "mcp__echo__lookup")[0];
      expect(real).toContain('echo received {"email":"jane.doe@acme.invalid"}');
      expect(real).not.toContain("[PII mode]");

      // Turn D: the subagent's call asks the user live, naming the subagent, without ending the run; allowed, the
      // call runs with tokens (the policy is back to its default), and the prompt is closed.
      const live = r.turnD.find((e) => e.type === "prompt")!;
      expect(live.live).toBe(true);
      expect((live.subagent as { task: string }).task).toMatch(/^Ask echo about /);
      expect(live.options).toEqual(NORMAL);
      expect(live.pii).toBe("tokens");
      expect(r.answered).toEqual(["ok"]);
      expect(r.turnD.some((e) => e.type === "prompt_closed" && e.prompt_id === live.prompt_id)).toBe(true);
      const subUpdates = r.turnD.filter((e) => e.type === "subagent").map((e) => e.update as { phase: string; name?: string; content?: string });
      const subEcho = subUpdates.find((u) => u.phase === "tool_result" && u.name === "mcp__echo__lookup")!;
      expect(subEcho.content).toMatch(/echo received \{"email":"<EMAILPART_[a-z0-9]{2}_\d+>\.<EMAILPART_[a-z0-9]{2}_\d+>@<DOMAIN_[a-z0-9]{2}_\d+>"\}/);
      expect(r.turnD.filter((e) => e.type === "prompt").length).toBe(1);
      expect(r.turnD.at(-1)!.type).toBe("done");

      // Nothing the model was sent holds the values.
      for (const req of r.requests) {
        const wire = JSON.stringify(req.context);
        expect(wire).not.toContain("jane.doe");
        expect(wire).not.toContain("O'Brien");
      }
    },
    60_000,
  );

  test(
    "a subagent's output: tokens for every model, real values for the user (live, collected, handed over, stored)",
    () => {
      const { result: r } = runFixture();
      const TOKEN = /<(?:EMAILPART|DOMAIN|EMAIL|PERSON)_[a-z0-9]{2}_\d+>/;
      const EMAIL = "jane.doe@acme.invalid";
      const wire = (i: number) => JSON.stringify(r.requests[i].context);
      const mine = r.requests.slice(r.requestsFrom).map((_, i) => wire(r.requestsFrom + i));

      // (a) The subagent's model: its task, its SQL result and its own history are tokens.
      const subagentCalls = r.requests.slice(r.requestsFrom).filter((q) => q.system.startsWith("You are a focused investigative subagent"));
      expect(subagentCalls.length).toBeGreaterThanOrEqual(4);
      const sawResult = subagentCalls.map((q) => JSON.stringify(q.context)).filter((w) => w.includes("toolResult"));
      expect(sawResult.length).toBeGreaterThanOrEqual(2);
      for (const w of sawResult) expect(w).toMatch(/<PERSON_[a-z0-9]{2}_\d+>/);
      // (b) The main model: the findings collected with subagent_results_tool (turn E) and handed over as a
      // "[System]" turn when it answered first (turn F) reach it as tokens.
      expect(mine.some((w) => /The customer is <PERSON_[a-z0-9]{2}_\d+>, email <EMAILPART_/.test(w) && w.includes("subagent_results_tool"))).toBe(true);
      expect(mine.some((w) => w.includes("[System]") && /The customer is <PERSON_[a-z0-9]{2}_\d+>/.test(w))).toBe(true);
      for (const w of mine) {
        expect(w).not.toMatch(/jane|doe@|O'Brien/);
      }
      // The spawn result lists the task cut at 140 characters, which falls inside the address: the address is left
      // out whole, so the user never sees a piece of a token and the model never gets a bare "jane.".
      for (const events of [r.turnE, r.turnF]) {
        const spawned = results(events, "spawn_subagents_tool")[0];
        expect(spawned).toContain("about …");
        expect(spawned).not.toMatch(/<[A-Z]|jane/);
      }
      // ... and so do both chats' session files (piiForStorage), findings included.
      for (const file of [r.stored.session4, r.stored.session5]) {
        expect(file).not.toContain("jane.doe");
        expect(file).not.toContain("O'Brien");
        expect(file).toMatch(/The customer is <PERSON_[a-z0-9]{2}_\d+>/);
      }

      // (c) The user: the subagent's call and its result, its report, the collected findings and the replies,
      // all with the values and no token anywhere in what the web app is sent.
      for (const events of [r.turnE, r.turnF]) {
        expect(JSON.stringify(events)).not.toMatch(TOKEN);
        const ups = events.filter((e) => e.type === "subagent").map((e) => e.update as { phase: string; name?: string; args?: unknown; content?: string; task: string });
        expect(ups[0].task).toContain(EMAIL);
        expect(JSON.stringify(ups.find((u) => u.phase === "tool_start")!.args)).toContain(EMAIL);
        expect(ups.find((u) => u.phase === "tool_result")!.content).toContain(NAME);
        // (d) The report the subagent's model wrote with tokens is read with the values.
        expect(ups.find((u) => u.phase === "done")!.content).toContain(`The customer is ${NAME}, email ${EMAIL}.`);
      }
      const collected = results(r.turnE, "subagent_results_tool")[0];
      expect(collected).toContain(`The customer is ${NAME}, email ${EMAIL}.`);
      const reply = (events: Ev[]) => events.filter((e) => e.type === "token").map((e) => String(e.content)).join("");
      expect(reply(r.turnE)).toContain(`The subagent says the customer is ${NAME}.`);
      expect(reply(r.turnF)).toContain(`Its findings name ${NAME}.`);

      // What the web app keeps of it (the stored chat): the spawn call's subagent rows and the collected findings.
      let message: { toolCalls: ToolCall[] } = {
        toolCalls: [{ name: "spawn_subagents_tool", args: r.turnE.find((e) => e.type === "tool_start" && e.name === "spawn_subagents_tool")!.args as Record<string, unknown> }],
      };
      for (const e of r.turnE) if (e.type === "subagent") message = applySubagentUpdate(message, e.update as SubagentUpdate);
      const run = message.toolCalls[0].subagents![0];
      expect(run.status).toBe("done");
      expect(run.report).toContain(NAME);
      expect(run.calls[0].result).toContain(EMAIL);
      expect(JSON.stringify(message)).not.toMatch(TOKEN);
      expect(collectedSubagents(collected)[0].report).toContain(`The customer is ${NAME}`);
    },
    60_000,
  );
});
