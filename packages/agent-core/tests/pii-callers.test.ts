/**
 * PII mode's inventory of everything that sends text out of the process (docs/design/pii-mode.md §9).
 *
 * PII mode is only as good as its coverage: one model call that skips the guard, or one new
 * `fetch` to a hosted service, and personal data leaves unmasked without anyone noticing. So every
 * such place in `src/` is listed here with how it is covered, and these tests read the source and
 * fail when the list and the code disagree. Adding a model call or an outbound request means adding
 * it here, which means deciding how PII mode covers it.
 *
 * How a `models` caller is covered (all of them go through `guardModels`, pii/guard.ts; this says
 * where each finds its scope):
 *   run      inside an agent run: the scope is on the run's context (`beginRunPii`), inherited by subagents
 *   chat     made for a chat outside a run: the caller wraps it in `withPiiForSession`
 *   ambient  belongs to no chat: its environment's default decides, with a vault that lasts the call
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "..", "src");

function sourceFiles(dir = SRC): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

/** Code without its comments, so a call named in prose doesn't count. Strings are kept: this is a reader, not a parser. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** `code(path)` with every run of whitespace removed, so a check of a line survives a formatter wrapping it. */
function squeezed(path: string): string {
  return code(path).replace(/\s+/g, "");
}

/** Text to look for in `squeezed` code. */
function bare(text: string): string {
  return text.replace(/\s+/g, "");
}

function count(pattern: RegExp): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of sourceFiles()) {
    const n = (code(file).match(pattern) ?? []).length;
    if (n > 0) found[relative(SRC, file)] = n;
  }
  return found;
}

describe("every model call goes through the guard, and is listed", () => {
  /** file → how many calls, and where they find their scope. */
  const CALLERS: Record<string, { calls: number; scope: "run" | "chat" | "ambient"; what: string }> = {
    "agent/loop.ts": {
      calls: 5,
      scope: "run",
      what: "the agent's own turns, step labels and compaction (run); the chat's title (chat: POST /chat/title wraps it in withPiiForSession); edit suggestions for a document (ambient)",
    },
    "agent/goal.ts": { calls: 1, scope: "run", what: "the /goal check after a reply" },
    "agent/subagent.ts": { calls: 1, scope: "run", what: "a subagent's turns; it runs under a copy of its parent's context" },
    "decision/chat.ts": { calls: 1, scope: "run", what: "the 'chat' decision model: routing, tool groups, follow-ups, the decision reranker; ambient when asked outside a run" },
    "chat/categorize.ts": { calls: 1, scope: "ambient", what: "sorting chats into folders: titles and excerpts of many chats, so no one chat's vault applies" },
    "sop/extractor.ts": { calls: 1, scope: "ambient", what: "turning a description into an SOP draft" },
    "skill/extractor.ts": { calls: 1, scope: "ambient", what: "turning a description into a Skill draft" },
    "journal/model.ts": {
      calls: 1,
      scope: "chat",
      what: "the journal's line for a chat (journal/service.ts wraps it in withPiiForSession and stores the masked text); its summaries are made from stored, already masked lines (ambient)",
    },
  };

  test("the list matches the code", () => {
    const found = count(/\bmodels\s*\.\s*(stream|streamSimple|complete|completeSimple)\s*\(/g);
    expect(found).toEqual(Object.fromEntries(Object.entries(CALLERS).map(([file, c]) => [file, c.calls])));
  });

  test("no caller uses a way round it", () => {
    // Deferred, image and classifier calls are not guarded; nothing may start using them without a guard for them.
    expect(count(/\bmodels\s*\.\s*(streamDeferred|fetchDeferred|cancelDeferred|generateImages|classify)\s*\(/g)).toEqual({});
    // Only llm-provider.ts builds a collection or a provider, and it wraps the collection it exports.
    expect(Object.keys(count(/\b(createModels|createProvider)\s*\(/g))).toEqual(["llm-provider.ts"]);
    // Ollama residency (ollama/models.ts) sits below the guard: it only counts calls and adds a pre-send hook, so the
    // guard still sees, masks and restores everything.
    expect(code(join(SRC, "llm-provider.ts"))).toContain("export const models = guardModels(withOllamaResidency(createModels()));");
    // The provider APIs themselves are only handed to that collection.
    expect(Object.keys(count(/\b(openAICompletionsApi|openAIResponsesApi|claudeAgentSdkApi)\s*\(/g)).sort()).toEqual(["harness/claude-sdk.ts", "llm-provider.ts"]);
    // The test stand-in below the guard is installed by the server (behind RYE_PII_FAKE_MODEL=1) and nowhere else in src.
    expect(Object.keys(count(/\bsetModelTransportForTests\s*\(/g)).sort()).toEqual(["pii/guard.ts", "server.ts"]);
    expect(squeezed(join(SRC, "server.ts"))).toContain(bare('if (process.env[FAKE_PII_MODEL_ENV] === "1") setModelTransportForTests(echoModel);'));
  });

  test("the calls made for a chat outside its run are wrapped, and a run decides its scope before anything is sent", () => {
    // Whitespace is squeezed out (`squeezed`), so these hold however a formatter wraps the lines.
    const server = squeezed(join(SRC, "server.ts"));
    expect(server).toMatch(/withPiiForSession\([^)]*session_id[\s\S]{0,120}generateChatTitle\(/);
    // POST /chat/: the scope is decided before the routing model is asked.
    expect(server.indexOf(bare("beginRunPii(sessionId"))).toBeGreaterThan(-1);
    expect(server.indexOf(bare("beginRunPii(sessionId"))).toBeLessThan(server.indexOf(bare("pickAutoRoutedAgent({")));
    // runAgent decides it too (a background run has no request to do it), before its first turn.
    const loop = squeezed(join(SRC, "agent/loop.ts"));
    expect(loop.indexOf(bare("pii = beginRunPii(sessionId)"))).toBeGreaterThan(-1);
    expect(loop.indexOf(bare("pii = beginRunPii(sessionId)"))).toBeLessThan(loop.indexOf(bare("runAgentTurn(pool, goals, ...args)")));
    // And the session file is written through the tokenizer.
    expect(loop).toContain(bare("withoutImages(piiForStorage(sessionId, messages))"));
  });
});

describe("every other outbound request is listed", () => {
  /**
   * Files that call fetch. `covered` says why personal data can't leave unmasked through it in PII mode.
   */
  const FETCHERS: Record<string, string> = {
    "llm-provider.ts": "local: asks Ollama for its installed models; no user text",
    "embeddings/models.ts": "local: Ollama's model list, capabilities and a one-word probe",
    "decision/ollama.ts": "local: the Ollama decision model",
    "chat/describe-image.ts": "local: a local vision model describes an attached image",
    "ollama/residency.ts": "local, no user text: Ollama's loaded models and sizes, unloading idle helpers, setting a helper's keep-alive",
    "setup/ollama.ts": "no user text: setup's checks read Ollama's version, model list and capabilities",
    "setup/pull.ts": "no user text: setup downloads a model it recommends (/api/pull with the model's name)",
    "setup/server.ts": "no user text: the test-only fake start (RYE_SETUP_FAKE_START) posts to the stub Ollama",
    "setup/providers.ts": "no user text: GitHub's GET /user with the user's own GitHub token (to api.github.com only, 3 s, cached), to name the account a bare token belongs to",
    "decision/clef.ts": "guarded: reached only through decide() (decision/index.ts), which tokenizes the state and the questions in PII mode",
    "embeddings/index.ts": "guarded: Ollama first; the Copilot fallback is skipped in PII mode (piiActive)",
    "embeddings/rerank.ts": "guarded: Ollama is local; a rerank server that isn't on this machine is skipped in PII mode (piiActive, isThisMachine)",
    "tools/jira.ts": "tool: the jira group's policy is outbound, so its arguments are tokens",
    "link-preview/preview.ts": "user's browser: fetches a link the web app asks to preview; not part of any model request (phase 2: skip in PII chats)",
    "boards/link-preview.ts": "no chat text: reads the page at an address the user added to a board (never one an agent chose); only that address leaves, in PII mode too (the user's own link, to its own host, as opening it would); public hosts only, nothing to a model",
    "copilot-auth.ts": "no user text: exchanges the Copilot token",
    "copilot-models.ts": "no user text itself: the Copilot request helper; its callers are the model catalog and embeddings (above)",
    "server.ts": "no user text: the connector status checks (Jira, Bitbucket, Ollama reachability)",
    "code/sandbox.ts": "code sessions: outside PII mode by design (the switch is disabled there)",
    "code/types.ts": "code sessions: outside PII mode by design",
  };

  test("the list matches the code", () => {
    const found = Object.keys(count(/\b(fetch|copilotFetch|fetchFn)\s*\(/g)).sort();
    const listed = Object.keys(FETCHERS).sort();
    // Listed files that no longer fetch are fine to drop from the list; an unlisted one that fetches is not.
    expect(found.filter((f) => !listed.includes(f))).toEqual([]);
  });

  test("the guarded ones are guarded", () => {
    expect(code(join(SRC, "embeddings/index.ts"))).toMatch(/llm_provider\.includes\("copilot"\) && !piiActive\(\)/);
    expect(code(join(SRC, "embeddings/rerank.ts"))).toContain("if (piiActive() && !isThisMachine(url)) return null;");
    const decide = code(join(SRC, "decision/index.ts"));
    expect(decide).toContain("clefDecide(settings, pii.tokenizeDeep(state), pii.tokenizeDeep(questions), opts)");
    // The Clef endpoint and the Copilot embeddings call are reached from one place each.
    expect(Object.keys(count(/\bclefDecide\s*\(/g)).sort()).toEqual(["decision/clef.ts", "decision/index.ts"]);
    expect(Object.keys(count(/\bembedViaCopilot\s*\(/g))).toEqual(["embeddings/index.ts"]);
    expect(Object.keys(count(/\brerankWithServer\s*\(/g))).toEqual(["embeddings/rerank.ts"]);
  });

  test("SDKs that reach outside are used only where a tool policy or the guard covers them", () => {
    const users = (pkg: string) => Object.keys(count(new RegExp(`from "${pkg.replace(/[/@.-]/g, "\\$&")}[^"]*"`, "g"))).sort();
    // AWS: the aws tool group (policy: outbound).
    for (const file of users("@aws-sdk/")) expect(file.startsWith("tools/")).toBe(true);
    // MCP: MCP servers' tools (policy: outbound unless the user marks a server local).
    for (const file of users("@modelcontextprotocol/sdk")) expect(file.startsWith("mcp/") || file === "harness/claude-events.ts").toBe(true);
    // The Claude Agent SDK: the Claude harness, which sits below the guard, and code sessions, which are outside PII mode.
    expect(users("@anthropic-ai/claude-agent-sdk")).toEqual(["code/engines/claude.ts", "code/sandbox.ts", "harness/claude-events.ts", "harness/claude-sdk.ts"]);
  });
});
