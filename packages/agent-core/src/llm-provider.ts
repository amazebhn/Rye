/**
 * LLM provider routing — with several providers enabled (e.g. Copilot and
 * Ollama), each model id is routed to the provider that serves it. The
 * `harness` setting takes precedence: with harness = "claude", Claude models
 * run through the Claude Agent SDK whichever providers are listed.
 */

import { clampThinkingLevel, createModels, createProvider, type Api, type Model, type ProviderAuth, type ThinkingLevel, type ThinkingLevelMap } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { ModelEffort } from "@rye/shared";
import { join } from "node:path";
import { DATA_DIR, getSettings, type LlmProvider, type Settings } from "./config.js";
import { getCopilotBearerToken } from "./copilot-auth.js";
import { copilotApiFor, copilotReasoningEfforts } from "./copilot-models.js";
import { CLAUDE_SDK_API, CLAUDE_WEB_TOOLS, claudeAgentSdkApi } from "./harness/claude-sdk.js";
import { ollamaModelSeesImages, ollamaModelThinks } from "./embeddings/models.js";
import { guardModels } from "./pii/guard.js";
import { withOllamaResidency } from "./ollama/models.js";

const OLLAMA_CACHE_MS = 60_000;
let ollamaCache: { baseUrl: string; models: string[]; at: number } | null = null;

/** Drops the cached list (setup calls it after a download, setup/ollama.ts). */
export function forgetOllamaChatModels(): void {
  ollamaCache = null;
}

/** Installed Ollama model names; throws when Ollama is unreachable. */
export async function fetchOllamaModels(settings: Settings): Promise<string[]> {
  const baseUrl = settings.ollama.base_url;
  if (ollamaCache?.baseUrl === baseUrl && Date.now() - ollamaCache.at < OLLAMA_CACHE_MS) {
    return ollamaCache.models;
  }
  const resp = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(4000) });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = (await resp.json()) as { models?: Array<{ name: string }> };
  const models = (data.models ?? []).map((m) => m.name);
  ollamaCache = { baseUrl, models, at: Date.now() };
  return models;
}

// Ollama treats "llama3.1" and "llama3.1:latest" as the same model.
const ollamaName = (id: string) => (id.includes(":") ? id : `${id}:latest`);

async function isOllamaModel(settings: Settings, id: string): Promise<boolean> {
  const name = ollamaName(id);
  if (name === ollamaName(settings.ollama.model)) return true;
  try {
    return (await fetchOllamaModels(settings)).some((m) => ollamaName(m) === name);
  } catch {
    return false;
  }
}

/** A Claude Code model alias ("sonnet", "opus[1m]", "default") or a Claude model id. */
export function isClaudeModelId(id: string): boolean {
  return /^(claude|sonnet|opus|haiku|fable|mythos|default\b)/i.test(id.trim());
}

/** Whether the Claude harness serves this model, ahead of any llm_provider that also lists it. */
export function usesClaudeHarness(settings: Settings, id: string): boolean {
  return settings.harness === "claude" && (isClaudeModelId(id) || id === settings.claude.model);
}

/** The harness or enabled provider that serves a model id. */
export async function providerForModel(settings: Settings, id: string): Promise<LlmProvider | "claude"> {
  if (usesClaudeHarness(settings, id)) return "claude";
  const providers = settings.llm_provider;
  if (providers.length === 1) return providers[0];
  if (providers.includes("ollama") && (await isOllamaModel(settings, id))) return "ollama";
  return providers.includes("copilot") ? "copilot" : providers[0];
}

export interface ResolvedModel {
  id: string;
  name: string;
  api: "openai-completions" | "openai-responses" | typeof CLAUDE_SDK_API;
  provider: "github-copilot" | "ollama" | "claude";
  baseUrl: string;
  headers?: Record<string, string>;
  reasoning: boolean;
  /** pi's levels → the provider's; null marks a level the model doesn't take. Set only on a call with an effort (`effortRequest`). */
  thinkingLevelMap?: ThinkingLevelMap;
  /** Ollama: the model has the "thinking" capability, so a call with an effort sends one (`effortRequest`). */
  thinks?: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  compat: {
    supportsDeveloperRole: boolean;
    supportsStore: boolean;
    supportsStrictMode: boolean;
    maxTokensField: "max_tokens";
    supportsUsageInStreaming: boolean;
  };
}

const SHARED = {
  api: "openai-completions" as const,
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  compat: {
    supportsDeveloperRole: false,
    supportsStore: false,
    supportsStrictMode: false,
    maxTokensField: "max_tokens",
    supportsUsageInStreaming: false,
  },
} satisfies Partial<ResolvedModel>;

// Callers pass the key on every request (apiKeyFor), so auth only marks the provider as configured.
const perRequestKeyAuth = (name: string): ProviderAuth => ({
  apiKey: { name, resolve: async () => ({ auth: {} }) },
});

/**
 * The Models collection every LLM call goes through. Ollama speaks the OpenAI
 * completions API; Copilot serves each model on /chat/completions or
 * /responses (its catalog says which), so it gets both and pi-ai dispatches on
 * `model.api`. The Claude harness runs the Agent SDK. The models lists stay
 * empty and resolveModel builds definitions on demand.
 *
 * It is wrapped by PII mode's guard (pii/guard.ts): a call made for a chat in PII mode has its
 * text tokenized on the way out and restored on the way back, whoever the caller is. Outside PII
 * mode the wrapper passes every call straight through.
 *
 * Below the guard, `withOllamaResidency` (ollama/models.ts) counts Ollama calls in flight, lets the server unload idle
 * helper models before a chat model's call, and gives helper calls their keep-alive (AGENTS.md, "Ollama helper models").
 */
export const models = guardModels(withOllamaResidency(createModels()));
models.setProvider(
  createProvider({
    id: "github-copilot",
    name: "GitHub Copilot",
    auth: perRequestKeyAuth("GitHub Copilot"),
    models: [],
    api: { "openai-completions": openAICompletionsApi(), "openai-responses": openAIResponsesApi() },
  }),
);
models.setProvider(
  createProvider({ id: "ollama", name: "Ollama", auth: perRequestKeyAuth("Ollama"), models: [], api: openAICompletionsApi() }),
);
models.setProvider(
  createProvider({
    id: "claude",
    name: "Claude",
    // Claude Code authenticates itself (its own login, or ANTHROPIC_API_KEY).
    auth: perRequestKeyAuth("Claude"),
    models: [],
    api: claudeAgentSdkApi({
      cwd: () => join(DATA_DIR, "claude-harness"),
      builtinTools: () => (getSettings().claude.web_tools ? CLAUDE_WEB_TOOLS : []),
    }),
  }),
);

/**
 * Copilot's /responses treats a tool sent without `strict` as strict, and an MCP schema with optional properties
 * then fails the whole request ("required property 'anchor' is unsatisfiable", Glean's create_artifact_comment).
 * With strict mode marked supported, pi-ai sends `strict: false` on every tool.
 */
export function copilotCompat(api: "openai-completions" | "openai-responses"): ResolvedModel["compat"] {
  return api === "openai-responses" ? { ...SHARED.compat, supportsStrictMode: true } : SHARED.compat;
}

/** pi-ai model definition for a model id, on whichever harness or provider serves it. */
export async function resolveModel(settings: Settings, id: string): Promise<ResolvedModel> {
  const provider = await providerForModel(settings, id);
  if (provider === "claude") {
    return {
      ...SHARED,
      id,
      name: `Claude / ${id}`,
      api: CLAUDE_SDK_API,
      provider: "claude",
      baseUrl: "",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: settings.claude.context_window,
      maxTokens: 32000,
    };
  }
  if (provider === "copilot") {
    // A model on neither endpoint keeps the old completions route; Copilot's own error then explains.
    const api = copilotApiFor(id) ?? "openai-completions";
    return {
      ...SHARED,
      id,
      name: "GitHub Copilot",
      api,
      provider: "github-copilot",
      baseUrl: settings.copilot.base_url,
      // pi-ai's "github-copilot" provider expects these Copilot integration headers.
      headers: {
        "Copilot-Integration-Id": "vscode-chat",
        "Editor-Version": "vscode/1.90.0",
        "Editor-Plugin-Version": "copilot-chat/0.1.0",
      },
      maxTokens: 16384,
      compat: copilotCompat(api),
    };
  }
  return {
    ...SHARED,
    id,
    name: `Ollama / ${id}`,
    // Ollama says which of its models can see (the "vision" capability); the rest get text only.
    input: (await ollamaModelSeesImages(settings, id)) ? ["text", "image"] : ["text"],
    // Not marked as reasoning: a call without an effort sends exactly what it always did.
    ...((await ollamaModelThinks(settings, id)) ? { thinks: true } : {}),
    provider: "ollama",
    baseUrl: `${settings.ollama.base_url}/v1`,
    contextWindow: settings.ollama.context_window,
    maxTokens: 32000,
    // Ollama only reports token usage on streams when asked via stream_options.include_usage.
    compat: { ...SHARED.compat, supportsUsageInStreaming: true },
  };
}

/** A model call with a reasoning effort, as the provider takes it (`effortRequest`). */
export interface EffortRequest {
  /** The model to send: the one given, or (Copilot) a copy marked as reasoning with the levels it takes. */
  model: ResolvedModel;
  /** Spread into the call's options: `effort` for the Claude harness, `reasoningEffort` for pi's OpenAI APIs; empty for none. */
  options: { effort?: ModelEffort; reasoningEffort?: ThinkingLevel };
  /** The effort actually asked for, after fitting it to the model; null when none is sent. */
  effort: ThinkingLevel | null;
}

/** The efforts Ollama's OpenAI endpoint takes as `reasoning_effort` (gpt-oss's levels; other thinking models think at any). */
const OLLAMA_EFFORTS = ["low", "medium", "high"] as const;

const COPILOT_LOWER_LEVELS =["minimal", "low", "medium", "high"] as const;
const COPILOT_UPPER_LEVELS = ["xhigh", "max"] as const;

/**
 * pi's level map for a Copilot model from the levels its catalog entry lists: a lower level it doesn't list
 * is null (unsupported), and xhigh and max are offered only when listed (pi treats them as unsupported unless mapped).
 */
export function copilotThinkingLevelMap(levels: readonly string[]): ThinkingLevelMap {
  const map: Record<string, string | null> = {};
  for (const level of COPILOT_LOWER_LEVELS) if (!levels.includes(level)) map[level] = null;
  for (const level of COPILOT_UPPER_LEVELS) if (levels.includes(level)) map[level] = level;
  return map as ThinkingLevelMap;
}

/**
 * How a model call carries a reasoning effort, per provider (only the agent loop's own turns ask, and only
 * for a task run: run-context.ts `effort`). Nothing changes for a call without one, and the prompt never does.
 *
 * - **Claude harness:** the Agent SDK's `effort`, as asked; the SDK fits it to the model itself (a level the
 *   model lacks runs at the nearest it has; a model without effort gets none). harness/claude-sdk.ts gives
 *   it to a new session and changes it on a continued one.
 * - **Copilot:** only for a model whose catalog entry lists reasoning efforts (`copilotReasoningEfforts`).
 *   The call's model is a copy marked as reasoning with those levels, the effort is clamped to the nearest one
 *   listed (xhigh → high when xhigh isn't), and pi sends it as `reasoning_effort` on /chat/completions and
 *   `reasoning.effort` on /responses. A model listing none gets nothing.
 * - **Ollama:** only a model Ollama reports as thinking (`thinks`), as a copy marked as reasoning with Ollama's
 *   levels (low, medium, high; xhigh → high), sent as `reasoning_effort` on its OpenAI endpoint. Others get nothing.
 * - **Anything else:** only a model marked as reasoning, clamped the same way.
 */
export function effortRequest(
  model: ResolvedModel,
  effort: ModelEffort | null | undefined,
  copilotLevels: readonly string[] | undefined = model.provider === "github-copilot" && effort ? copilotReasoningEfforts(model.id) : undefined,
): EffortRequest {
  const none: EffortRequest = { model, options: {}, effort: null };
  if (!effort) return none;
  if (model.provider === "claude") return { model, options: { effort }, effort };
  let sent = model;
  if (model.provider === "github-copilot") {
    if (!copilotLevels || copilotLevels.length === 0) return none;
    sent = { ...model, reasoning: true, thinkingLevelMap: copilotThinkingLevelMap(copilotLevels) };
  } else if (model.provider === "ollama") {
    if (!model.thinks) return none;
    sent = { ...model, reasoning: true, thinkingLevelMap: copilotThinkingLevelMap(OLLAMA_EFFORTS) };
  }
  if (!sent.reasoning) return none;
  const level = clampThinkingLevel(sent as unknown as Model<Api>, effort);
  if (level === "off") return none;
  return { model: sent, options: { reasoningEffort: level }, effort: level };
}

/**
 * API key for a resolved model: a Copilot bearer, or a placeholder for Ollama and the Claude harness. Every
 * model call passes it as `apiKey`, which pi-ai's Models API uses as is. The bearer is cached in copilot-auth.ts
 * and never written to `process.env` (`COPILOT_GITHUB_TOKEN` there is the user's own token, for code sessions).
 */
export async function apiKeyFor(model: Pick<ResolvedModel, "provider">, forceRefresh = false): Promise<string> {
  if (model.provider !== "github-copilot") return model.provider;
  return getCopilotBearerToken(forceRefresh);
}
