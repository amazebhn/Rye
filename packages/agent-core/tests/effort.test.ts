/**
 * A task run's reasoning effort, from the task's priority (`effortForPriority`), and how each provider is
 * given it (`effortRequest` in llm-provider.ts, the Claude harness's `effort`). No model is called: the
 * Claude harness runs against a fake `query`, Copilot's requests go to a fetch that only records them, and
 * the loop's calls are recorded below the guard in a process of its own (tests/fixtures/effort-run.ts).
 */

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext, type Api, type Context, type Model } from "@earendil-works/pi-ai";
import { effortForPriority, effortLabel, TASK_PRIORITIES } from "@rye/shared";
import { catalogEfforts } from "../src/copilot-models.js";
import { claudeAgentSdkApi, closeClaudeSessions } from "../src/harness/claude-sdk.js";
import { copilotCompat, copilotThinkingLevelMap, effortRequest, models, type ResolvedModel } from "../src/llm-provider.js";

const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function copilotModel(id: string, api: "openai-completions" | "openai-responses"): ResolvedModel {
  return {
    id,
    name: "GitHub Copilot",
    api,
    provider: "github-copilot",
    baseUrl: "https://copilot.invalid",
    headers: { "Copilot-Integration-Id": "vscode-chat" },
    reasoning: false,
    input: ["text"],
    cost: COST,
    contextWindow: 128000,
    maxTokens: 16384,
    compat: copilotCompat(api),
  };
}

const claudeModel: ResolvedModel = { ...copilotModel("sonnet", "openai-completions"), api: "claude-agent-sdk", provider: "claude", name: "Claude / sonnet", reasoning: true, baseUrl: "" };
const ollamaModel: ResolvedModel = { ...copilotModel("llama3.1", "openai-completions"), provider: "ollama", name: "Ollama / llama3.1", baseUrl: "http://127.0.0.1:9/v1" };

describe("priority → effort", () => {
  test("low, medium and high map to medium, high and xhigh; urgent is xhigh; none sets nothing", () => {
    expect(Object.fromEntries(TASK_PRIORITIES.map((p) => [p, effortForPriority(p)]))).toEqual({ none: null, low: "medium", medium: "high", high: "xhigh", urgent: "xhigh" });
    expect(effortForPriority(undefined)).toBeNull();
    expect(effortForPriority(null)).toBeNull();
    expect(effortLabel("xhigh")).toBe("extra high");
    expect(effortLabel("minimal")).toBe("minimal");
  });
});

describe("effortRequest: each provider in its own terms", () => {
  test("no effort: the model and options are as they were, for every provider", () => {
    for (const m of [claudeModel, copilotModel("gpt-5-mini", "openai-responses"), ollamaModel]) {
      const r = effortRequest(m, undefined, ["low", "medium", "high"]);
      expect(r.model).toBe(m);
      expect(r.options).toEqual({});
      expect(r.effort).toBeNull();
    }
  });

  test("the Claude harness gets the SDK's effort as asked (the SDK fits it to the model)", () => {
    expect(effortRequest(claudeModel, "xhigh")).toEqual({ model: claudeModel, options: { effort: "xhigh" }, effort: "xhigh" });
    expect(effortRequest(claudeModel, "max").options).toEqual({ effort: "max" });
  });

  test("Copilot: only a model whose catalog lists efforts, clamped to what it lists", () => {
    const m = copilotModel("gpt-5-mini", "openai-completions");
    const three = effortRequest(m, "xhigh", ["low", "medium", "high"]);
    expect(three.effort).toBe("high");
    expect(three.options).toEqual({ reasoningEffort: "high" });
    // A copy marked as reasoning; the resolved model itself is untouched.
    expect(three.model).not.toBe(m);
    expect(three.model.reasoning).toBe(true);
    expect(m.reasoning).toBe(false);
    expect(effortRequest(m, "xhigh", ["low", "medium", "high", "xhigh"]).options).toEqual({ reasoningEffort: "xhigh" });
    expect(effortRequest(m, "medium", ["low", "medium", "high"]).options).toEqual({ reasoningEffort: "medium" });
    // Only higher levels listed: the nearest one up.
    expect(effortRequest(m, "medium", ["high"]).options).toEqual({ reasoningEffort: "high" });
    // Nothing listed: nothing sent, the model as it was.
    const none = effortRequest(m, "high", []);
    expect(none).toEqual({ model: m, options: {}, effort: null });
  });

  test("an Ollama model that doesn't think never gets an effort", () => {
    expect(effortRequest(ollamaModel, "xhigh")).toEqual({ model: ollamaModel, options: {}, effort: null });
  });

  test("an Ollama model that thinks gets Ollama's levels, xhigh clamped to high, the model itself unchanged", () => {
    const thinking: ResolvedModel = { ...ollamaModel, id: "gpt-oss:20b", thinks: true };
    const high = effortRequest(thinking, "xhigh");
    expect(high.options).toEqual({ reasoningEffort: "high" });
    expect(high.effort).toBe("high");
    expect(high.model.reasoning).toBe(true);
    expect(effortRequest(thinking, "medium").options).toEqual({ reasoningEffort: "medium" });
    expect(effortRequest(thinking, null)).toEqual({ model: thinking, options: {}, effort: null });
    expect(thinking.reasoning).toBe(false);
  });

  test("Copilot's level map: unlisted lower levels are unsupported, xhigh and max only when listed", () => {
    expect(copilotThinkingLevelMap(["low", "medium", "high"])).toEqual({ minimal: null });
    expect(copilotThinkingLevelMap(["medium", "xhigh"])).toEqual({ minimal: null, low: null, high: null, xhigh: "xhigh" });
  });

  test("the catalog's reasoning_effort is read as a list, or true for the usual three", () => {
    expect(catalogEfforts({ reasoning_effort: ["low", "medium", "high", 4] })).toEqual(["low", "medium", "high"]);
    expect(catalogEfforts({ reasoning_effort: true })).toEqual(["low", "medium", "high"]);
    expect(catalogEfforts({ reasoning_effort: [] })).toBeUndefined();
    expect(catalogEfforts({ tool_calls: true })).toBeUndefined();
    expect(catalogEfforts(undefined)).toBeUndefined();
  });
});

describe("Copilot requests carry it on the wire", () => {
  /** The JSON body of the one request a call makes, sent to a fetch that answers 400 so nothing goes further. */
  async function bodyOf(model: ResolvedModel, options: Record<string, unknown>): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> | null = null;
    const fetch = (async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({ error: { message: "recorded" } }), { status: 400, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const context: Context = { systemPrompt: "Be terse.", messages: [{ role: "user", content: "hi", timestamp: 1 }] };
    await models.stream(model as unknown as Model<Api>, context, { apiKey: "test-key", fetch, maxRetries: 0, ...options }).result();
    if (!body) throw new Error("no request was made");
    return body;
  }

  test("/chat/completions: reasoning_effort, clamped; nothing without an effort", async () => {
    const m = copilotModel("gpt-5-mini", "openai-completions");
    const r = effortRequest(m, "xhigh", ["low", "medium", "high"]);
    const withEffort = await bodyOf(r.model, r.options);
    expect(withEffort.reasoning_effort).toBe("high");
    expect(withEffort.model).toBe("gpt-5-mini");
    const plain = effortRequest(m, undefined);
    const without = await bodyOf(plain.model, plain.options);
    expect(without.reasoning_effort).toBeUndefined();
    // The system prompt goes out the same way either way (the cached prefix is untouched).
    expect((withEffort.messages as unknown[])[0]).toEqual((without.messages as unknown[])[0]);
  });

  test("/responses: reasoning.effort; nothing without an effort", async () => {
    const m = copilotModel("gpt-5.1", "openai-responses");
    const r = effortRequest(m, "xhigh", ["low", "medium", "high", "xhigh"]);
    const withEffort = await bodyOf(r.model, r.options);
    expect((withEffort.reasoning as { effort?: string }).effort).toBe("xhigh");
    const without = await bodyOf(m, {});
    expect(without.reasoning).toBeUndefined();
    expect((withEffort.input as unknown[])[0]).toEqual((without.input as unknown[])[0]);
  });

  test("a model whose catalog lists no efforts is sent none", async () => {
    const m = copilotModel("claude-sonnet-4.5", "openai-completions");
    const r = effortRequest(m, "xhigh", []);
    expect((await bodyOf(r.model, r.options)).reasoning_effort).toBeUndefined();
  });
});

describe("the Claude harness", () => {
  afterEach(() => closeClaudeSessions());

  const MODEL = { id: "sonnet", name: "Claude", api: "claude-agent-sdk", provider: "claude" } as unknown as Model<Api>;

  function* textTurn(id: string, text: string) {
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id, usage: { input_tokens: 10 } } } };
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } };
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } };
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } };
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } } };
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_stop" } };
    yield { type: "result", subtype: "success", is_error: false, result: text };
  }

  interface Log {
    /** The `effort` each query (each new Claude Code session) was started with. */
    started: Array<unknown>;
    /** Every applyFlagSettings call. */
    flags: Array<Record<string, unknown>>;
  }

  /** A scripted Claude Code: answers each user message with text; applyFlagSettings records, or refuses. */
  function fakeQuery(log: Log, opts: { refuseFlags?: boolean; noFlags?: boolean } = {}) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return ({ prompt, options }: any) => {
      log.started.push(options.effort);
      const input = prompt[Symbol.asyncIterator]();
      let turn = 0;
      const gen = (async function* () {
        while (true) {
          const next = await input.next();
          if (next.done) return;
          turn++;
          yield* textTurn(`msg_${log.started.length}_${turn}`, `reply ${turn}`);
        }
      })();
      return Object.assign(gen, {
        close() {
          void gen.return(undefined);
        },
        ...(opts.noFlags
          ? {}
          : {
              async applyFlagSettings(settings: Record<string, unknown>) {
                log.flags.push(settings);
                if (opts.refuseFlags) throw new Error("refused");
              },
            }),
      });
    };
  }

  async function turn(api: ReturnType<typeof claudeAgentSdkApi>, context: Context, effort?: string) {
    context.messages.push({ role: "user", content: `message ${context.messages.length}`, timestamp: Date.now() });
    const message = await api.stream(MODEL, normalizeContext(context), { sessionId: "chat-1", ...(effort ? { effort } : {}) } as never).result();
    context.messages.push(message);
    return message;
  }

  test("a new session starts at the effort; a continued one is moved to another by flag settings, and back to the default", async () => {
    const log: Log = { started: [], flags: [] };
    const api = claudeAgentSdkApi({ query: fakeQuery(log) });
    const context: Context = { systemPrompt: "Be terse.", messages: [] };
    await turn(api, context, "high");
    expect(log.started).toEqual(["high"]);
    await turn(api, context, "high");
    // Same effort: the session goes on with nothing changed.
    expect(log.flags).toEqual([]);
    await turn(api, context, "xhigh");
    expect(log.flags).toEqual([{ effortLevel: "xhigh" }]);
    await turn(api, context, undefined);
    expect(log.flags).toEqual([{ effortLevel: "xhigh" }, { effortLevel: null }]);
    // One session throughout: the prompt and transcript were never rebuilt.
    expect(log.started).toEqual(["high"]);
  });

  test("a chat that never asks for an effort never sets one", async () => {
    const log: Log = { started: [], flags: [] };
    const api = claudeAgentSdkApi({ query: fakeQuery(log) });
    const context: Context = { systemPrompt: "Be terse.", messages: [] };
    await turn(api, context);
    await turn(api, context);
    expect(log.started).toEqual([undefined]);
    expect(log.flags).toEqual([]);
  });

  test("when the SDK refuses (or can't) change it mid-session, a new session starts at the new effort", async () => {
    for (const opts of [{ refuseFlags: true }, { noFlags: true }]) {
      const log: Log = { started: [], flags: [] };
      const api = claudeAgentSdkApi({ query: fakeQuery(log, opts) });
      const context: Context = { systemPrompt: "Be terse.", messages: [] };
      await turn(api, context, "medium");
      const reply = await turn(api, context, "xhigh");
      expect(reply.stopReason).toBe("stop");
      expect(log.started).toEqual(["medium", "xhigh"]);
      closeClaudeSessions();
    }
  });
});

describe("the agent loop", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  interface Call {
    provider: string;
    agent: boolean;
    reasoning: boolean;
    effort?: unknown;
    reasoningEffort?: unknown;
  }
  type Turn = { events: Array<{ type: string } & Record<string, unknown>>; calls: Call[] };

  function run(config: string): Turn[] {
    const root = mkdtempSync(join(tmpdir(), "rye-effort-"));
    dirs.push(root);
    const data = join(root, "data");
    const cfg = join(root, "config");
    const outFile = join(root, "result.json");
    Bun.spawnSync(["mkdir", "-p", data, cfg]);
    writeFileSync(join(cfg, "config.toml"), config);
    const proc = Bun.spawnSync(["bun", join(import.meta.dir, "fixtures", "effort-run.ts")], {
      cwd: join(import.meta.dir, ".."),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root, // nothing of the user's is read
        TMPDIR: process.env.TMPDIR ?? "",
        RYE_DATA_DIR: data,
        RYE_CONFIG_DIR: cfg,
        RYE_PII_KEYCHAIN: "0",
        NODE_ENV: "test",
        EFFORT_OUT: outFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error(`the effort run failed (exit ${proc.exitCode}):\n${`${proc.stdout.toString()}\n${proc.stderr.toString()}`.slice(-4000)}`);
    return (JSON.parse(readFileSync(outFile, "utf8")) as { turns: Turn[] }).turns;
  }

  const usageEfforts = (t: Turn) => t.events.filter((e) => e.type === "usage").map((e) => e.effort);

  test(
    "a run's own model calls carry its effort, each turn's own; titles, labels and the decision model never do",
    () => {
      // The Claude harness's provider (the harness itself is never started: everything below the guard is replaced).
      const [high, xhigh, none] = run('harness = "claude"\n\n[claude]\nmodel = "sonnet"\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\n\n[decision]\nprovider = "chat"\n');
      const agentCalls = (t: Turn) => t.calls.filter((c) => c.agent);
      const helperCalls = [high, xhigh, none].flatMap((t) => t.calls.filter((c) => !c.agent));

      // Each turn called a tool, then answered: two agent calls, both at the turn's effort.
      expect(agentCalls(high).map((c) => c.effort)).toEqual(["high", "high"]);
      expect(agentCalls(xhigh).map((c) => c.effort)).toEqual(["xhigh", "xhigh"]);
      expect(agentCalls(none).map((c) => c.effort)).toEqual([undefined, undefined]);
      // The decision model (tool groups) and step labels ran too, never with an effort.
      expect(helperCalls.length).toBeGreaterThan(0);
      expect(helperCalls.every((c) => c.effort === undefined && c.reasoningEffort === undefined)).toBe(true);

      // The reply says what it was asked for (the details card's "Effort"), and nothing when nothing was.
      expect(usageEfforts(high)).toEqual(["high", "high"]);
      expect(usageEfforts(xhigh)).toEqual(["xhigh", "xhigh"]);
      expect(usageEfforts(none)).toEqual([undefined, undefined]);
    },
    60_000,
  );

  test(
    "a local model that doesn't reason is sent no effort, whatever the run asks",
    () => {
      const turns = run('llm_provider = ["ollama"]\n\n[ollama]\nbase_url = "http://127.0.0.1:9"\nmodel = "scripted-local"\n\n[decision]\nprovider = "chat"\n');
      const all = turns.flatMap((t) => t.calls);
      expect(all.filter((c) => c.agent).length).toBe(6);
      expect(all.every((c) => c.effort === undefined && c.reasoningEffort === undefined && c.reasoning === false)).toBe(true);
      expect(turns.flatMap(usageEfforts).every((e) => e === undefined)).toBe(true);
    },
    60_000,
  );
});
