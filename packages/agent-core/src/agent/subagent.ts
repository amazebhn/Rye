/**
 * Subagent runner — runs an isolated mini agent loop using complete() from pi-ai.
 *
 * Each subagent:
 *   - Receives a focused task description
 *   - Has access to all tools
 *   - Runs up to MAX_SUBAGENT_ITERS tool-call → result cycles
 *   - Returns a plain-text summary of its findings
 *
 * Multiple subagents can be run in parallel via Promise.allSettled.
 * Hard cap of MAX_CONCURRENT_SUBAGENTS to avoid token/rate exhaustion.
 */

import {
  type Context,
  type Message,
  type Tool,
  type AssistantMessage,
  type ToolResultMessage,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { getSettings } from "../config.js";
import { resolveTaskModelId } from "../model-tiers.js";
import { apiKeyFor, models, resolveModel } from "../llm-provider.js";
import { executeTool, getTools } from "../tools/index.js";
import { RUN_SKILL_SCRIPT_TOOL_NAME } from "../skill/runner.js";
import { getRunContext, runWithContext } from "../run-context.js";
import { outboundToolNote, piiShown } from "../pii/service.js";
import { toolTitle } from "../tools/titles.js";
import type { SubagentUpdate } from "@rye/shared";
import { isMcpTool } from "../mcp/client.js";
import { applyApprovalAnswer, consumeApproval, isApproved, isDenied, mcpApprovalPrompt } from "../mcp/approval.js";
import type { SubagentAsk } from "./subagent-pool.js";

/**
 * Whether a subagent may run an MCP tool: approved in this chat already (by the user, for the agent or another
 * subagent), or the user approves it now through `ask` (a live prompt naming this subagent; only this subagent
 * waits). Null when it may run, else the tool result saying why not. Without a way to ask (no pool behind the
 * call), an unapproved tool is refused rather than run unasked.
 */
async function mcpGate(tool: string, args: unknown, sessionId: string | undefined, ask: SubagentAsk | undefined): Promise<string | null> {
  if (!sessionId) return `error: ${tool} needs the user's approval, and this subagent has no chat to ask in. Say in your report that it is needed.`;
  for (;;) {
    if (isDenied(sessionId, tool)) return `The user denied ${tool} in this chat. Don't call it again; report what you found without it.`;
    if (isApproved(sessionId, tool)) return null;
    if (!ask) return `error: ${tool} needs the user's approval, which only the main conversation can ask for. Say in your report that it is needed.`;
    const prompt = mcpApprovalPrompt(sessionId, tool, args, "A subagent wants to run");
    const result = await ask({ ...prompt, stillNeeded: () => !isApproved(sessionId, tool) && !isDenied(sessionId, tool) });
    if ("skipped" in result) continue; // an earlier answer (for this tool, from another subagent's question) decided it
    if ("timedOut" in result) {
      return `The user didn't answer the approval for ${tool} before this subagent's time ran out, so it wasn't run. Report what you found without it, and say that it needs the user's approval.`;
    }
    if ("stopped" in result) return "[subagent cancelled]";
    applyApprovalAnswer(sessionId, tool, result.answer);
  }
}

// Subagents bypass the approval flow, so they never get the script runner, and they don't start or collect
// subagents of their own (only the main agent's run has a pool).
// Built per call: tools/index.ts imports this module, so its tool list isn't initialised at load time.
// Bites (tools/bites.ts) are the user's chat furniture, saved only when the user asks the main agent in the chat, and
// listing them is no help to an investigation: left out, so a subagent's tool list is unchanged by them.
const NOT_FOR_SUBAGENTS = new Set([RUN_SKILL_SCRIPT_TOOL_NAME, "spawn_subagents_tool", "subagent_results_tool", "list_bites_tool", "read_bite_tool", "save_bite_tool", "bite_catalog_tool", "board_read_tool", "board_edit_tool"]);
// MCP servers' tools (and custom tools) are offered too: an MCP tool a subagent calls is approved by the user in the
// chat, live, the way the main agent's is (`mcpGate`). They used to be left out, and one a model named anyway ran unasked.
const subagentTools = () => getTools().filter((t) => !NOT_FOR_SUBAGENTS.has(t.name));

const MAX_SUBAGENT_ITERS = 6;
const TOOL_TIMEOUT_MS = 120_000;

/**
 * What a subagent is doing, for the chat to show (the pool turns each into a `subagent` event): `start` once,
 * with the model it runs on; `iter_start` per model call; each tool call's start and result (the start of its
 * output, and whether it failed). How it ended (done or failed) is the pool's to say (subagent-pool.ts).
 */
export interface SubagentProgress {
  agentIndex: number; // 0-based
  task: string;
  type: "start" | "tool_start" | "tool_result" | "iter_start";
  model?: string;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  content?: string;
  failed?: boolean;
}

/** How much of a subagent's tool output the chat gets with `tool_result` (the subagent itself gets all of it). */
const PROGRESS_OUTPUT_CHARS = 2_000;

/** A progress report as the chat's `subagent` event (the pool adds the id); null for what the chat doesn't show (each model call). */
export function subagentUpdate(p: SubagentProgress): Omit<SubagentUpdate, "id"> | null {
  if (p.type === "iter_start") return null;
  return {
    index: p.agentIndex,
    task: p.task,
    phase: p.type,
    ...(p.model ? { model: p.model } : {}),
    ...(p.toolName ? { name: p.toolName, title: toolTitle(p.toolName) } : {}),
    ...(p.toolArgs ? { args: p.toolArgs } : {}),
    ...(p.content !== undefined ? { content: p.content } : {}),
    ...(p.failed ? { failed: true } : {}),
  };
}

const SUBAGENT_SYSTEM = `You are a focused investigative subagent. You have been given a single discrete task to complete.
- Use the available tools to gather information directly relevant to the task.
- Do not ask for clarification — make reasonable assumptions and proceed.
- When you have enough information, write a concise findings report.
- Lead with key facts: error messages, counts, service names, timestamps.
- Do not pad. If a tool returns no results, say so briefly.`;

/**
 * Run a single subagent to completion. Returns its findings as a string. `signal` stops it (its own time limit
 * or the run ending, from the pool); without one it follows the parent run's. Limits on how many run at once
 * are the pool's (subagent-pool.ts).
 */
export async function runSubagent(
  task: string,
  onProgress?: (p: SubagentProgress) => void,
  agentIndex = 0,
  sessionId?: string,
  signal?: AbortSignal,
  ask?: SubagentAsk,
): Promise<string> {
  // Inherit the parent run's env, but keep a subagent's switch_env_tool local to it; it stops on its own signal.
  const parent = getRunContext();
  const run = () => _run(task, onProgress, agentIndex, sessionId, ask);
  return parent || signal ? runWithContext({ ...(parent ?? { envKey: null, sopDraftMode: false, pendingDraftEvents: [] }), ...(signal ? { signal } : {}) }, run) : run();
}

async function _run(
  task: string,
  onProgress?: (p: SubagentProgress) => void,
  agentIndex = 0,
  sessionId?: string,
  ask?: SubagentAsk,
): Promise<string> {
  const cfg = getSettings();
  // Subagents keep a smaller output cap than the main loop.
  const resolved = await resolveModel(cfg, await resolveTaskModelId(cfg, "subagent"));
  const model = { ...resolved, maxTokens: resolved.provider === "github-copilot" ? 8192 : 16000 };
  onProgress?.({ agentIndex, task, type: "start", model: model.id });
  const apiKey = await apiKeyFor(model);

  const messages: Message[] = [{ role: "user", content: task, timestamp: Date.now() }];
  const context: Context = {
    systemPrompt: SUBAGENT_SYSTEM,
    messages,
    tools: subagentTools() as Tool[],
  };

  for (let iter = 0; iter < MAX_SUBAGENT_ITERS; iter++) {
    // Subagents share the parent run's signal, so Stop ends them too.
    const signal = getRunContext()?.signal;
    if (signal?.aborted) return "[subagent cancelled]";
    onProgress?.({ agentIndex, task, type: "iter_start" });
    let result: AssistantMessage;
    try {
      result = await models.complete(model, context, { apiKey, signal });
    } catch (err) {
      // The pool reports it as failed (a bracketed result).
      return `[subagent error: ${err instanceof Error ? err.message : String(err)}]`;
    }

    context.messages = [...context.messages, result];

    // Extract tool calls
    const toolCalls = result.content.filter((b): b is ToolCall => b.type === "toolCall");
    if (toolCalls.length === 0) {
      // No more tool calls — extract final text
      const text = result.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("\n")
        .trim();
      return text || "[subagent returned no text]";
    }

    // Execute tool calls and append results
    const toolResults: ToolResultMessage[] = [];
    await Promise.allSettled(
      toolCalls.map(async (tc) => {
        // PII mode: the user's view shows values, also for a tool that is itself given tokens (a no-op otherwise).
        onProgress?.({ agentIndex, task, type: "tool_start", toolName: tc.name, toolArgs: piiShown(tc.arguments as Record<string, unknown>) });
        let output: string;
        let failed = false;
        // MCP tools need the user's approval, as they do for the main agent: asked in the chat, live, naming this subagent.
        const refused = isMcpTool(tc.name) ? await mcpGate(tc.name, tc.arguments, sessionId, ask) : null;
        if (refused !== null) {
          output = refused;
          failed = true;
        } else {
          try {
            const timer = new Promise<string>((_, reject) =>
              setTimeout(() => reject(new Error("Tool timeout")), TOOL_TIMEOUT_MS)
            );
            output = await Promise.race([
              executeTool(tc.name, tc.arguments as Record<string, unknown>, { sessionId }),
              timer,
            ]);
          } catch (err) {
            output = `error: ${err instanceof Error ? err.message : String(err)}`;
            failed = true;
          } finally {
            if (sessionId && isMcpTool(tc.name)) consumeApproval(sessionId, tc.name);
          }
        }
        // PII mode: a tool that reaches outside this machine was given tokens; say so with its result, as the loop does.
        output += outboundToolNote(tc.name, tc.arguments);
        const shown = output.length > PROGRESS_OUTPUT_CHARS ? `${output.slice(0, PROGRESS_OUTPUT_CHARS)}\n…` : output;
        onProgress?.({ agentIndex, task, type: "tool_result", toolName: tc.name, content: shown, ...(failed ? { failed } : {}) });
        toolResults.push({
          role: "toolResult",
          toolCallId: tc.id,
          toolName: tc.name,
          content: [{ type: "text", text: output }],
          isError: false,
          timestamp: Date.now(),
        });
      })
    );
    context.messages = [...context.messages, ...toolResults];
  }

  // Hit iteration limit — extract whatever text was last produced
  const allMsgs = context.messages;
  let lastMsg: AssistantMessage | undefined;
  for (let i = allMsgs.length - 1; i >= 0; i--) {
    if (allMsgs[i].role === "assistant") { lastMsg = allMsgs[i] as AssistantMessage; break; }
  }
  const finalText = lastMsg?.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("\n")
    .trim();
  return finalText
    ? `[max iterations reached]\n${finalText}`
    : "[subagent hit iteration limit with no text output]";
}

