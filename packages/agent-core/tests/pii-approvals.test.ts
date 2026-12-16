/**
 * PII mode and approvals, and tokens across chats:
 *
 * - An MCP approval in PII mode has the ordinary choices; its shield and what the server is sent come from the
 *   server's policy in Settings → Tools alone.
 * - A subagent's approval is a live question through its run's pool: one at a time, skipped when an earlier answer
 *   settled it, withdrawn before the subagent's time runs out, closed when the subagent stops.
 * - The history tools carry other chats' tokens into this chat's, value by value through the vault (chat/carry-pii.ts),
 *   and a translated token the model copies into SQL reaches the database as the real value.
 *
 * The loop's own path (the approval in a real turn, a subagent asking live) is in tests/pii-tool-args.test.ts.
 * No model, no Keychain (the key lives in memory), no real data dir.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvalOptions, applyApprovalAnswer, clearSessionApprovals, isApproved, mcpApprovalPrompt } from "../src/mcp/approval.js";
import { SubagentPool, answerSubagentPrompt, type SubagentAnswer, type SubagentAsk, type SubagentPromptEvent } from "../src/agent/subagent-pool.js";
import { type PiiService, piiToolArgs, setPiiServiceForTests, setPiiToolGroups, testPiiService, withPiiScope } from "../src/pii/service.js";
import { carryFromChat, unknownTokensNote } from "../src/chat/carry-pii.js";
import { historyRead, historySearch } from "../src/tools/history.js";
import type { InvestigationLog, LoggedEvent } from "../src/history/log.js";

const dirs: string[] = [];
afterEach(() => {
  setPiiServiceForTests(null);
  setPiiToolGroups(() => null);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function service(): { svc: PiiService } {
  const d = mkdtempSync(join(tmpdir(), "rye-pii-approvals-"));
  dirs.push(d);
  const svc = testPiiService(d);
  setPiiServiceForTests(svc);
  return { svc };
}

const TOOL = "mcp__crm__lookup";
const EMAIL = "jane.doe@acme.invalid";

describe("an MCP approval in PII mode", () => {
  const NORMAL = ["Allow once", "Allow this tool for this session", "Deny"];

  test("the ordinary choices; the shield and what the server gets come from its policy in Settings → Tools alone", () => {
    const { svc } = service();
    svc.setChat("chat-a", true);
    const a = svc.scopeForSession("chat-a", null)!;
    const args = { email: a.tokenize(EMAIL) };
    expect(args.email).not.toContain("jane");

    withPiiScope(a, () => {
      const prompt = mcpApprovalPrompt("chat-a", TOOL, args);
      expect(prompt.options).toEqual(NORMAL);
      expect(prompt.pii).toBe("tokens");
      expect(prompt.tool).toBe(TOOL);
      // The arguments come last, the values as the user reads them, as JSON; no note in the question.
      const at = prompt.question.indexOf("\n\nArguments:");
      expect(prompt.question.slice(0, at)).not.toContain("PII mode");
      expect(JSON.parse(prompt.question.slice(at + "\n\nArguments:".length))).toEqual({ email: EMAIL });
      // The default for an MCP server: tokens, and allowing the call changes nothing about that.
      expect(piiToolArgs(TOOL, args)).toEqual(args);
      expect(applyApprovalAnswer("chat-a", TOOL, "Allow this tool for this session")).toBe(true);
      expect(isApproved("chat-a", TOOL)).toBe(true);
      expect(piiToolArgs(TOOL, args)).toEqual(args);
      // A call holding no masked value: no shield.
      expect(mcpApprovalPrompt("chat-a", TOOL, { q: "orders" }).pii).toBeUndefined();
    });

    // The server set to "Real values": the same choices, the shield says so, and the server gets the values.
    svc.updateSettings({ tools: { groups: {}, mcp: { crm: "local" } } });
    const after = svc.scopeForSession("chat-a", null)!;
    withPiiScope(after, () => {
      const prompt = mcpApprovalPrompt("chat-a", TOOL, args);
      expect(prompt.options).toEqual(NORMAL);
      expect(prompt.pii).toBe("real");
      expect(piiToolArgs(TOOL, args)).toEqual({ email: EMAIL });
      // As the loop asks it: the guard has already put the values back into a local tool's arguments.
      expect(mcpApprovalPrompt("chat-a", TOOL, { email: EMAIL }).pii).toBe("real");
      expect(mcpApprovalPrompt("chat-a", TOOL, { q: "orders" }).pii).toBeUndefined();
      // Another server keeps its default.
      expect(mcpApprovalPrompt("chat-a", "mcp__mail__send", args).pii).toBe("tokens");
      expect(piiToolArgs("mcp__mail__send", args)).toEqual(args);
    });
    expect(applyApprovalAnswer("chat-a", TOOL, "Deny")).toBe(false);
    // A deleted chat still goes from the vault cleanly (its old pii_grants rows, if any, with it).
    svc.forget("chat-a");
    clearSessionApprovals("chat-a");
  });

  test("outside PII mode: the ordinary choices, no shield", () => {
    expect(approvalOptions(TOOL)).toEqual(NORMAL);
    expect(mcpApprovalPrompt("chat-u", TOOL, { email: EMAIL }).pii).toBeUndefined();
  });
});

describe("a subagent's question", () => {
  /** A pool whose runner asks the questions given and records how each ended. */
  function poolAsking(questions: Array<{ tool: string; stillNeeded?: () => boolean }>, opts: { timeLimitMs?: number } = {}) {
    const answers: SubagentAnswer[] = [];
    const pool = new SubagentPool({
      sessionId: "chat-s",
      timeLimitMs: opts.timeLimitMs,
      run: async (_task, _progress, _index, _session, _signal, ask?: SubagentAsk) => {
        const q = questions.shift()!;
        const a = await ask!({ question: `Run ${q.tool}?`, options: ["Allow once", "Deny"], tool: q.tool, pii: "tokens", stillNeeded: q.stillNeeded });
        answers.push(a);
        return "report";
      },
    });
    return { pool, answers };
  }

  const prompts = (pool: SubagentPool): SubagentPromptEvent[] => pool.takePrompts();
  const tick = () => new Promise((r) => setTimeout(r, 5));

  test("one question at a time, naming the subagent; answering shows the next; the run's other work goes on", async () => {
    const { pool, answers } = poolAsking([{ tool: "mcp__a__x" }, { tool: "mcp__b__y" }]);
    pool.spawn(["first task", "second task"]);
    await tick();
    const shown = prompts(pool);
    expect(shown).toHaveLength(1);
    const first = shown[0] as Extract<SubagentPromptEvent, { type: "prompt" }>;
    expect(first.live).toBe(true);
    expect(first.subagent.task).toBe("first task");
    expect(first.pii).toBe("tokens");
    // Another chat can't answer it.
    expect(answerSubagentPrompt(first.prompt_id, "another-chat", "Allow once")).toBe("unknown");
    expect(answerSubagentPrompt(first.prompt_id, "chat-s", "Allow once")).toBe("ok");
    await tick();
    const next = prompts(pool);
    expect(next.map((e) => e.type)).toEqual(["prompt_closed", "prompt"]);
    expect((next[1] as Extract<SubagentPromptEvent, { type: "prompt" }>).subagent.task).toBe("second task");
    // Answered once only.
    expect(answerSubagentPrompt(first.prompt_id, "chat-s", "Deny")).toBe("unknown");
    answerSubagentPrompt(next[1].prompt_id, "chat-s", "Deny");
    await pool.wait(null, "all", 1000);
    expect(answers).toEqual([{ answer: "Allow once" }, { answer: "Deny" }]);
  });

  test("a queued question an earlier answer settled is skipped, never shown", async () => {
    let approved = false;
    const { pool, answers } = poolAsking([{ tool: "mcp__a__x" }, { tool: "mcp__a__x", stillNeeded: () => !approved }]);
    pool.spawn(["one", "two"]);
    await tick();
    const [first] = prompts(pool);
    approved = true;
    answerSubagentPrompt(first.prompt_id, "chat-s", "Allow this tool for this session");
    await pool.wait(null, "all", 1000);
    expect(prompts(pool).map((e) => e.type)).toEqual(["prompt_closed"]);
    expect(answers).toEqual([{ answer: "Allow this tool for this session" }, { skipped: true }]);
  });

  test("unanswered, it is withdrawn before the subagent's time runs out, so the subagent can still report", async () => {
    // A time limit 80 ms over the margin: the question waits 80 ms, then is withdrawn.
    const { pool, answers } = poolAsking([{ tool: "mcp__a__x" }], { timeLimitMs: 45_000 + 80 });
    pool.spawn(["slow"]);
    await pool.wait(null, "all", 2000);
    expect(answers).toEqual([{ timedOut: true }]);
    const events = prompts(pool);
    expect(events.map((e) => e.type)).toEqual(["prompt", "prompt_closed"]);
    expect((events[1] as { reason: string }).reason).toContain("time ran out");
    expect(pool.collect(null)).toContain("report");
  });

  test("the run ending stops the subagent and closes its question", async () => {
    const { pool, answers } = poolAsking([{ tool: "mcp__a__x" }]);
    pool.spawn(["stopped"]);
    await tick();
    const [shown] = prompts(pool);
    pool.cancelAll("Stopped.");
    await tick();
    expect(answers).toEqual([{ stopped: true }]);
    expect(answerSubagentPrompt(shown.prompt_id, "chat-s", "Allow once")).toBe("unknown");
  });
});

describe("tokens across chats (the history tools)", () => {
  function event(id: number, sessionId: string, args: Record<string, unknown>, output: string): LoggedEvent {
    return { id, sessionId, chatTitle: "Other chat", at: Date.now(), tool: "sql_query_tool", args, argsText: JSON.stringify(args), asked: "", output, failed: false };
  }
  function stubLog(events: LoggedEvent[]): InvestigationLog {
    return {
      get: (id: number) => events.find((e) => e.id === id) ?? null,
      neighbours: () => ({ before: [], after: [] }),
      search: () => events.map((e) => ({ ...e, snippet: e.output })),
      stats: () => ({ events: events.length, sessions: 1, first: null }),
    } as unknown as InvestigationLog;
  }

  test("another chat's tokens become this chat's, and one copied into SQL reaches the tool as the value", () => {
    const { svc } = service();
    svc.setChat("chat-b", true);
    svc.setChat("chat-a", true);
    const b = svc.scopeForSession("chat-b", null)!;
    const bEmail = b.tokenize(EMAIL);
    b.flush();
    const bFirst = /<EMAILPART_[a-z0-9]{2}_\d+>/.exec(bEmail)![0];
    const log = stubLog([event(7, "chat-b", { query: `SELECT plan FROM customers WHERE lower(first) = '${bFirst}'` }, `| email |\n| ${bEmail} |`)]);

    // Prefixes are two random characters: take a chat whose prefix isn't chat B's, so the checks below can tell them apart.
    let n = 0;
    let a = svc.scopeForSession("chat-a", null)!;
    while (a.vault.prefix === b.vault.prefix) {
      svc.setChat(`chat-a${++n}`, true);
      a = svc.scopeForSession(`chat-a${n}`, null)!;
    }
    const read = withPiiScope(a, () => historyRead({ event: 7 }, a.sessionId!, log));
    // No value, no token of chat B: this chat's tokens, in the call and the output.
    expect(read).not.toContain("jane");
    expect(read).not.toContain(`_${b.vault.prefix}_`);
    const aFirst = new RegExp(`<EMAILPART_${a.vault.prefix}_\\d+>`).exec(read)![0];
    expect(read).toContain(`'${aFirst}'`);
    expect(read).toMatch(new RegExp(`<EMAILPART_${a.vault.prefix}_\\d+>\\.<EMAILPART_${a.vault.prefix}_\\d+>@<DOMAIN_${a.vault.prefix}_\\d+>`));
    expect(read).not.toContain("Unknown tokens");
    // The model copies the translated token into a query: the SQL tool gets the value.
    const sql = withPiiScope(a, () => piiToolArgs("sql_query_tool", { query: `SELECT plan FROM customers WHERE lower(first) = '${aFirst}'` }));
    expect(sql.query).toBe("SELECT plan FROM customers WHERE lower(first) = 'jane'");

    // Search translates the same way, to the same tokens.
    const found = withPiiScope(a, () => historySearch({ query: "plan" }, a.sessionId!, log));
    expect(found).toContain(aFirst);
    expect(found).not.toContain(`_${b.vault.prefix}_`);
  });

  test("a token whose chat is gone is left as written and named as unknown; nothing changes outside PII mode", () => {
    const { svc } = service();
    svc.setChat("chat-b", true);
    svc.setChat("chat-a", true);
    const b = svc.scopeForSession("chat-b", null)!;
    const bEmail = b.tokenize(EMAIL);
    b.flush();
    svc.forget("chat-b");
    const a = svc.scopeForSession("chat-a", null)!;
    const unknown = new Set<string>();
    const out = withPiiScope(a, () => carryFromChat({ output: `found ${bEmail}` }, "chat-b", unknown));
    expect(out.output).toBe(`found ${bEmail}`);
    expect(unknown.size).toBe(3);
    expect(unknownTokensNote(unknown)).toContain("Unknown tokens");
    expect(unknownTokensNote(new Set())).toBe("");
    // Outside PII mode: untouched.
    expect(withPiiScope(null, () => carryFromChat({ output: `found ${bEmail}` }, "chat-b"))).toEqual({ output: `found ${bEmail}` });
  });

  test("raw values from a chat that wasn't in PII mode are masked before anything cuts them", () => {
    const { svc } = service();
    svc.setChat("chat-a", true);
    const a = svc.scopeForSession("chat-a", null)!;
    const long = `${"x".repeat(230)} ${EMAIL} and more`;
    const log = stubLog([event(3, "chat-plain", { query: "SELECT 1" }, long)]);
    const found = withPiiScope(a, () => historySearch({ query: "x" }, "chat-a", log));
    // The search line cuts the output at 240 characters, through the address: it was masked first.
    expect(found).not.toContain("jane");
    expect(found).not.toMatch(/jane|doe@|acme\.inv/);
  });
});
