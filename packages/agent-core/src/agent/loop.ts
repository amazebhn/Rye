/**
 * Agent loop — pi-ai based investigation loop.
 *
 * Structure mirrors pi-agent-core's approach:
 *   1. User message arrives
 *   2. Retrieve relevant SOPs and prepend to system prompt
 *   3. Call LLM with tools bound
 *   4. If the response contains tool calls → execute them → loop back to 3
 *   5. When the LLM responds with no tool calls → yield final text to caller
 *
 * No framework, no state machine. Just a loop.
 */

import {
  type Context,
  type Message,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { getSettings } from "../config.js";
import type { Settings } from "../config.js";
import { invalidateCopilotToken } from "../copilot-auth.js";
import { apiKeyFor, effortRequest, models, resolveModel, type ResolvedModel } from "../llm-provider.js";
import { noteChatModel } from "../ollama/residency.js";
import { isHarnessToolEvent, type HarnessToolEvent } from "../harness/claude-sdk.js";
import { describeContentFilter, installCopilotFilterCapture } from "../copilot-filter.js";
import { resolveTaskModelId } from "../model-tiers.js";
import type { SOP } from "../sop/store.js";
import { TOOLS, executeTool, drainPendingDraftEvents, setMemoryStore, setKnowledgeStore, setSopStore, setSkillStore, setSopDraftMode } from "../tools/index.js";
import {
  CORE_GROUP,
  SUBAGENTS_GROUP,
  LOAD_TOOLS_TOOL_NAME,
  SQL_GROUP,
  BITE_AUTHORING_GROUP,
  BOARD_GROUP,
  forgetToolGroups,
  formatGroupList,
  getRememberedToolGroups,
  getToolGroupSelector,
  getToolGroups,
  groupOfTool,
  groupsUsedInHistory,
  rememberToolGroups,
  resolveGroupNames,
  toolsForExactGroups,
  toolsForGroups,
  withCompanions,
} from "../tools/groups.js";
import { LEGACY_MYSQL_NAME, describeConnections, listConnections } from "../db/connections.js";
import { ASK_USER_TOOL_NAME, normalizeAskUserArgs } from "../tools/ask-user.js";
import { installDecisionToolGroupSelector } from "../decision/tool-groups.js";
import { runSubagent } from "./subagent.js";
import { MAX_WAIT_MS, PER_RUN_LIMIT, SubagentPool } from "./subagent-pool.js";
import { MAX_TASKS_PER_SPAWN, SPAWN_SUBAGENTS_TOOL, SUBAGENT_RESULTS_TOOL } from "../tools/subagent.js";
import { checkGoal, GOAL_MAX_ROUNDS, goalNote, goalPrompt, goalStatusText, goalStore, parseGoalCommand, type GoalStore } from "./goal.js";
import type { GoalState } from "@rye/shared";
import type { SubagentUpdate } from "@rye/shared";
import { toolLimitMessage } from "./continue.js";
import { OLD_TOOL_RESULT_MAX_CHARS, shrinkOldToolResults } from "./trim.js";
import { historyResultBudget, resultCharLimit } from "./tool-output.js";
import type { SOPStore } from "../sop/store.js";
import type { SkillStore } from "../skill/store.js";
import { MemoryStore } from "../memory/store.js";
import { meaningfulTokens } from "../knowledge/store.js";
import type { KnowledgeSearchHit, KnowledgeStore } from "../knowledge/store.js";
import {
  attachTurnContext,
  buildTurnContext,
  markSpeaker,
  previousUserText,
  shownChunkKeys,
  speakersNote,
  stripTurnContext,
} from "./turn-context.js";
import { RYE_OWNER, journalForTurn } from "../journal/service.js";
import { boardForTurn, boardOfSession } from "../boards/agent.js";
import type { AgentDefinition } from "../agents/store.js";
import { turnModelFor } from "../agents/turns.js";
import { readAgentSettings, subagentReminder } from "../agents/settings.js";
import { readUserProfile, userPromptLine, userTimeZone } from "../profile/store.js";
import { UsageStore } from "../usage/store.js";
import { estimateCost } from "../usage/pricing.js";
import { isMcpTool } from "../mcp/client.js";
import {
  isApproved,
  isDenied,
  setPending,
  resolvePending,
  clearPendingApproval,
  consumeApproval,
  APPROVE_ONCE,
  DENY,
  mcpApprovalPrompt,
} from "../mcp/approval.js";
import { getActiveEnv, getEffectiveSettings } from "../config.js";
import {
  ADD_MCP_SERVER_TOOL_NAME,
  CANCEL_ADD_MCP_SERVER,
  CONFIRM_ADD_MCP_SERVER,
  clearPendingMcpServerAddition,
  prepareMcpServerAddition,
  resolvePendingMcpServerAddition,
} from "../tools/mcp-manager.js";
import {
  CANCEL_CODE_SESSION,
  START_CODE_SESSION,
  START_CODE_SESSION_TOOL_NAME,
  clearPendingCodeSessionStart,
  prepareCodeSessionStart,
  resolvePendingCodeSessionStart,
} from "../tools/code.js";
import { getRunContext } from "../run-context.js";
import { beginRunPii, iterateWithPiiScope, outboundToolNote, piiCut, piiForStorage, piiHistory, piiLogged, piiMasked, piiShown, setPiiToolGroups } from "../pii/service.js";
import type { PiiTurnStats, PromptPiiMark } from "@rye/shared";
import { RUN_SKILL_SCRIPT_TOOL_NAME, formatApprovalQuestion, planScriptRun, type ScriptPlan } from "../skill/runner.js";
import { GIT_BRANCHES_TOOL_NAME, planGitFetch } from "../tools/git.js";
import {
  clearScriptApprovals,
  expireScriptApprovals,
  gateScriptRun,
  resolvePendingScript,
  type ScriptApprovalToken,
} from "../skill/script-approval.js";

/** A tool call that runs only with the user's yes for this exact run: what to ask, and what the model is told meanwhile. */
type OneRunPlan = { fingerprint: string; question: string; awaiting: string; denied: string; what: string } | { error: string };

/** The one-run approval a call needs (skill scripts, git_branches_tool's fetch), or null when it needs none. */
function oneRunApproval(name: string, args: Record<string, unknown>, skillStore: SkillStore | undefined): OneRunPlan | null {
  if (name === RUN_SKILL_SCRIPT_TOOL_NAME) {
    if (!skillStore) return { error: "Error: Skill store not initialised." };
    let plan: ScriptPlan;
    try {
      plan = planScriptRun(skillStore, args);
    } catch (err) {
      return { error: `Error: ${err instanceof Error ? err.message : String(err)}` };
    }
    return {
      fingerprint: plan.fingerprint,
      question: formatApprovalQuestion(plan),
      awaiting: `[Awaiting user approval to run ${plan.script} from skill ${plan.skill}]`,
      denied: `The user denied running ${plan.script} from skill ${plan.skill} with these arguments. Do not retry it — find another approach or tell the user what you need.`,
      what: `script approval for ${plan.skill}/${plan.script}`,
    };
  }
  if (name === GIT_BRANCHES_TOOL_NAME && args.fetch === true) {
    const plan = planGitFetch(args);
    if ("error" in plan) return { error: `Error: ${plan.error}` };
    return {
      ...plan,
      awaiting: "[Awaiting the user's approval to fetch]",
      denied: "The user said no to fetching. Don't ask again: carry on with what is on disk (or ref=), and tell the user it may be out of date.",
      what: "approval to git fetch",
    };
  }
  return null;
}

const CANCELLED_TOOL_RESULT = "Cancelled: the user stopped the response before this tool finished.";
const CANCELLED_NOTE =
  "[System] The user stopped the previous response before it finished. Don't resume that work unless they ask.";

// Every tool call needs a result, or the provider rejects the next request; give unanswered calls a cancelled result.
function closeOrphanToolCalls(messages: Message[]): void {
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant === -1) return;
  const answered = new Set(
    messages.slice(lastAssistant + 1).flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])),
  );
  for (const block of (messages[lastAssistant] as AssistantMessage).content) {
    if (block.type !== "toolCall" || answered.has(block.id)) continue;
    messages.push({
      role: "toolResult",
      toolCallId: block.id,
      toolName: block.name,
      content: [{ type: "text", text: CANCELLED_TOOL_RESULT }],
      isError: true,
      timestamp: Date.now(),
    });
  }
}

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const usageStore = new UsageStore();
installCopilotFilterCapture();
installDecisionToolGroupSelector();
// PII mode decides what a tool's arguments get (values or tokens) by the tool's group (pii/service.ts toolPolicy).
setPiiToolGroups((toolName) => groupOfTool(getToolGroups(), toolName) ?? null);

function log(level: "info" | "warn" | "error", msg: string, data?: unknown) {
  const ts = new Date().toISOString();
  const prefix = `[${ts}] [agent] [${level.toUpperCase()}]`;
  if (data !== undefined) {
    console[level](`${prefix} ${msg}`, data);
  } else {
    console[level](`${prefix} ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// System prompt
// ---------------------------------------------------------------------------

const BASE_SYSTEM_PROMPT = `You are Rye, a production support AI agent. You help engineers investigate and resolve incidents, debug infrastructure issues, and build runbooks.

**CORE RULE — no guessing, no hypothesizing without evidence:**
Never state a conclusion, root cause, probable cause, or explanation as fact unless you have retrieved evidence from a tool call that supports it — not even "this is likely caused by X". If you have not yet called a tool, you do not yet know: when asked something you have no data for, say "I'll check" and make a tool call your first action — do not pre-answer, speculate, or offer likely explanations before looking. This applies even when the answer seems obvious; it is always better to run one more query than to speculate.

You have access to tools — use them to gather evidence before answering. When investigating:
1. **When the user's request is ambiguous** (e.g. environment unclear, service name not specified, time range vague), call **ask_user_tool** immediately to clarify before doing any investigation. Do NOT guess or proceed with assumptions when a quick question would save multiple wrong tool calls.
   - Use **prompt_type='choice'** when there are discrete options (e.g. "Which environment?" → ["production", "staging", "dev"]); set multi_select=true when several can apply
   - Use **prompt_type='yesno'** for binary confirmations
   - Use **prompt_type='text'** for open-ended clarification
   - Ask ONE question. Put what you found so far in your message text before the call; the \`question\` field holds only the question.
   - After calling ask_user_tool, stop — you will receive the answer as a follow-up message. Do not call any other tools in the same turn.
2. Use tools sequentially when tasks depend on each other's results.
3. When given a stack trace, use stack_trace_tool immediately to locate the relevant source (code_search group)
4. When given a log line, use log_to_source_tool to find its origin (code_search group)
5. State your hypotheses and reasoning as you go — but clearly label them as hypotheses, not conclusions
6. Summarize your findings and recommend next steps — only after tool results support them
7. **Build durable memory**: when you discover stable system knowledge (service architectures, table relationships, deployment topologies, recurring quirks), save it with **save_knowledge_tool** so future chats don't have to re-investigate from scratch. For short always-on facts, acronyms, or custom domain terms, use **remember_tool**.

**IMPORTANT — reasoning discipline:**
Before EVERY tool call you MUST write at least one sentence explaining:
- What you are looking for and why
- What hypothesis you are testing
This reasoning must appear as plain text BEFORE the tool call, not after. Do not call tools silently.

**IMPORTANT — stored results:**
A big SQL result is stored server-side and returned to you as a reference: a row count, the column list, its first rows, and an id like \`res_a1b2c3d4\`. The user already sees the full table in the UI — you do not need to reprint it. Any other tool output too long for one result (search hits, a log, a file, a history) comes back with its beginning and its end, and a note in the gap naming the lines left out and the id the whole output is stored under.
- Do NOT ask the user to re-run the query to see more, and do not assume the preview is all the data.
- A note like "[… lines 181–1,420 of 1,455 left out here …]" means exactly that: you have not seen those lines. If the answer could depend on them, read them (result_query_tool with the offset the note gives, or a \`contains\` filter on the \`line\` column) or narrow the original call. Never describe or count output you did not see.
- The result tools (results group) load automatically once a stored result appears.
- **Match the tool to what was actually asked.** If the user wants to SEE records — "show me", "what are they", "list them", "which ones" — call **result_query_tool** and show the rows. Do NOT answer a request for records with a count.
- Use **result_aggregate_tool** only when the question is genuinely quantitative: "how many", "what's the total", "what's the average", "what's the breakdown by X".
- When in doubt, show rows. A short table answers both kinds of question; a bare number answers only one.
- Never dump a whole stored result back into your reply. Summarise it, or show a small relevant slice.

When a user describes how they resolved an incident, offer to save it as a Standard Operating Procedure (SOP). To do so, call **save_sop_tool** (sop_authoring group) — do NOT use remember_tool for SOPs. SOPs are structured runbooks stored in a searchable knowledge base; memories are short key/value facts. Use the right tool:
- **save_sop_tool** → incident runbooks, step-by-step resolution guides, recurring issue playbooks
- **remember_tool** → short facts: hostnames, service names, contacts, credentials patterns, environment quirks

When the user asks about SOPs — what SOPs exist, to look at the SOPs, or to follow a runbook — use the SOP tools, **never list_memories_tool**. Memories and SOPs are separate stores:
- The **Available SOPs** index in this prompt lists every SOP with its id. Answer "what SOPs do you have?" from that index, not from memory.
- Call **load_sop_tool** with an id to read a full runbook before following it.
- Call **search_sops_tool** to find SOPs on a topic that comes up mid-conversation.

When the user asks you to edit, improve, or update an existing SOP (the SOP id will be provided in the context at the start of the conversation), you MUST call **save_sop_tool** with the **id** field set to the existing SOP's id. This updates the record in place instead of creating a duplicate. Never omit the id when editing an existing SOP.

**In SOP editing mode: do NOT write the revised SOP content as chat text.** Call **save_sop_tool** immediately with the full revised content — the user will see a diff and approve or discard it. Writing the SOP in chat instead of calling the tool is incorrect.

You have persistent memory across sessions. Use it proactively:
- Call **remember_tool** to save any useful facts you learn (hostnames, service owners, recurring patterns, on-call contacts, environment quirks).
- Save infrastructure specifics the user mentions: RDS instance identifiers, ECS cluster/service names, EC2 instance IDs or tags, ALB names, common CloudWatch log groups, database names, S3 buckets. This avoids the user repeating themselves.
- Call **list_memories_tool** when asked what you remember.
- Call **forget_tool** to remove stale facts.
Memories are automatically shown to you at the top of each session — you do not need to recall them manually.

A user message may end with a \`<rye_context>\` block. Rye adds it, not the user: it carries the current time and sometimes knowledge-base notes matching the message. Use it as background and don't mention the block itself.

Always format your responses in Markdown. Use tables, code blocks, and bullet lists where appropriate. Immediately precede every Markdown table with a short descriptive level-three heading (for example, \`### Rollout status\`) so the UI can use that heading as the table name.

**Charts:** when numbers over time or across categories are clearer as a picture, add a fenced code block with the language \`chart\` holding one JSON object: \`{"type":"bar","title":"Errors by service","x":"service","y":["errors"],"data":[{"service":"checkout","errors":42}]}\`. \`type\` is bar, line, area or scatter; \`x\` and \`y\` name columns; optional \`"stacked":true\`, \`"horizontal":true\` (bar) and \`"unit":"ms"\`. To plot a stored result, give \`"result_id":"res_…"\` instead of \`data\` so the rows don't pass through the conversation. Use at most 8 series on one scale and keep inline \`data\` under about 50 rows. The UI draws the chart with a table view, so don't repeat the same numbers as a table.

**Diagrams:** to show a flow, sequence, architecture, data model or timeline, add a fenced code block with the language \`mermaid\` (flowchart, sequenceDiagram, erDiagram, stateDiagram-v2, gantt). The UI draws it. Keep labels short and put any label containing punctuation in double quotes.

**Summaries:** to give the headline numbers, what changed, key findings and caveats at a glance, a reply can include a fenced \`ui\` block that the UI draws as a bento of tiles; read \`guide_tool("ui-blocks")\` once before writing your first one.

Be concise — short paragraphs or bullets. Avoid lengthy preambles or restating the question. Lead with the answer.

**Available connectors:** SQL databases (MySQL, PostgreSQL), AWS (CloudWatch, RDS, ECS, EC2, ALB), Jira, Git/Bitbucket, code search. Never say a connector or tool is unavailable — if its tools aren't loaded, load its group with **load_tools_tool**, then attempt the call and report the actual error if it fails.

**Custom tool creation** (custom_tools group): You can create new tools to improve your own capabilities. When you find yourself repeatedly doing the same transformation (e.g. reformatting a timestamp, grepping through tool output, converting bytes to MB), consider creating a custom tool:
1. Call **propose_tool_tool** with the tool name, description, parameter definitions, and a JS function body.
2. Immediately call **ask_user_tool** (type='yesno') to request the user's approval — include the tool name in your question.
3. Only call **install_tool_tool** if the user approves.
The code runs as a JS function body receiving \`args\` (your declared parameters as an object) and must return a string. No imports — use built-in JS globals only. Examples: format a date in a given timezone, grep/filter a multiline string, convert a JSON blob to a readable table.

**MCP server creation** (admin group): When the user asks to add or configure an MCP server, call **add_mcp_server_tool** with either a stdio command or a remote URL. For a remote server using OAuth, set \`auth="oauth"\`; Rye will provide an authorization link after installation. Never put literal secrets in the configuration; use \`\${ENV_VAR}\` references. The tool automatically pauses and shows the exact configuration and risks to the user. Do not separately call ask_user_tool for this operation.`;

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

/** Explicit request model, else the model configured for the chat task. */
async function resolveModelId(settings: Settings, modelOverride?: string): Promise<string> {
  return modelOverride || resolveTaskModelId(settings, "chat");
}

// ---------------------------------------------------------------------------
// Session state — persisted to DATA_DIR/sessions/<id>.json
// ---------------------------------------------------------------------------

import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { DATA_DIR } from "../config.js";
import { isSessionDeleted, markSessionRunning } from "../session/lifecycle.js";
import { mightBeWrittenToolCall, parseWrittenToolCalls, toToolCalls } from "./text-tool-calls.js";
import { attachmentsForModel, mentionsAttachments, withoutImages } from "./attachments.js";
import type { Attachment, AttachmentStore } from "../chat/attachments.js";
import { READ_ATTACHMENT_TOOL } from "../tools/attachments.js";
import { inlineRefs, referencesForModel, refLogName, type ContextRef } from "./references.js";
import { taskIdForNumber } from "../tools/tasks.js";

const SESSIONS_DIR = join(DATA_DIR, "sessions");

// turnId links a user message to its chat bubble; summarizedTurnIds lists turns folded into a summary.
type TaggedMessage = Message & { turnId?: string; summarizedTurnIds?: string[] };

function ensureSessionsDir() {
  if (!existsSync(SESSIONS_DIR)) mkdirSync(SESSIONS_DIR, { recursive: true });
}

function sessionPath(sessionId: string): string {
  // Sanitize to prevent path traversal
  const safe = sessionId.replace(/[^a-zA-Z0-9-_]/g, "_");
  return join(SESSIONS_DIR, `${safe}.json`);
}

export function getSession(sessionId: string): Message[] {
  try {
    const p = sessionPath(sessionId);
    if (!existsSync(p)) return [];
    const parsed = JSON.parse(readFileSync(p, "utf8")) as Message[];
    // Heal any sessions already persisted in a broken state.
    return repairToolPairing(parsed);
  } catch {
    return [];
  }
}

function syntheticToolResult(id: string, name: string): Message {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: name,
    content: [{ type: "text", text: "[no result recorded — the previous run was interrupted]" }],
    isError: true,
    timestamp: Date.now(),
  } as Message;
}

/**
 * Enforce strict tool-call/tool-result pairing.
 * Providers reject a tool_result whose tool_use is missing (and vice versa)
 * with a 400, which otherwise wedges a session permanently.
 */
function repairToolPairing(messages: Message[]): Message[] {
  const out: Message[] = [];
  let pending = new Map<string, string>();

  const flushPending = () => {
    for (const [id, name] of pending) out.push(syntheticToolResult(id, name));
    pending.clear();
  };

  for (const msg of messages) {
    if (msg.role === "toolResult") {
      const id = (msg as { toolCallId?: string }).toolCallId;
      if (!id || !pending.has(id)) continue; // orphaned result — drop it
      pending.delete(id);
      out.push(msg);
      continue;
    }

    flushPending();

    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      pending = new Map(
        msg.content
          .filter((b): b is ToolCall => b.type === "toolCall")
          .map((b) => [b.id, b.name])
      );
    }
    out.push(msg);
  }

  flushPending();
  return out;
}

function saveSession(sessionId: string, messages: Message[]): void {
  try {
    if (isSessionDeleted(sessionId)) return;
    ensureSessionsDir();
    // Images are sent on the turn they belong to only; the saved history keeps their text reference.
    // In PII mode the file holds what the model saw: tokens, not the values (pii/service.ts piiForStorage).
    writeFileSync(sessionPath(sessionId), JSON.stringify(withoutImages(piiForStorage(sessionId, messages))), "utf8");
  } catch (err) {
    log("warn", `failed to persist session ${sessionId}`, err);
  }
}

export function clearSession(sessionId: string): void {
  forgetToolGroups(sessionId);
  clearPendingApproval(sessionId);
  clearScriptApprovals(sessionId);
  try {
    const p = sessionPath(sessionId);
    if (existsSync(p)) rmSync(p);
  } catch {
    // ignore
  }
}

export interface RewindTurn {
  role: "user" | "assistant";
  content: string;
  id?: string;
}

const REBUILD_MAX_CHARS = 60_000;

/**
 * Rewind a session so it only holds the `kept` chat turns. Slices exactly when every
 * dropped turn is tagged and still verbatim; otherwise rebuilds context from `kept`.
 */
export function rewindSession(
  sessionId: string,
  kept: RewindTurn[],
  exact: boolean
): "sliced" | "rebuilt" | "unchanged" {
  clearPendingApproval(sessionId);
  clearScriptApprovals(sessionId);
  clearPendingMcpServerAddition(sessionId);
  clearPendingCodeSessionStart(sessionId);

  const history = getSession(sessionId) as TaggedMessage[];
  const keptIds = new Set(kept.flatMap((t) => (t.role === "user" && t.id ? [t.id] : [])));
  const isDropped = (id: string) => !keptIds.has(id);
  const droppedWasSummarized = history.some((m) => m.summarizedTurnIds?.some(isDropped));

  if (exact && !droppedWasSummarized) {
    const cut = history.findIndex((m) => m.role === "user" && m.turnId !== undefined && isDropped(m.turnId));
    if (cut === -1) return "unchanged";
    saveSession(sessionId, history.slice(0, cut));
    return "sliced";
  }

  const transcript = kept
    .filter((t) => t.content.trim())
    .map((t) => `${t.role === "user" ? "User" : "Assistant"}: ${t.content.trim()}`)
    .join("\n\n")
    .slice(-REBUILD_MAX_CHARS);
  if (!transcript) {
    clearSession(sessionId);
    return "rebuilt";
  }
  const rebuilt: TaggedMessage = {
    role: "user",
    content: `[Context — the earlier part of this conversation, rebuilt from the chat transcript:]\n\n${transcript}\n\n[End of earlier conversation.]`,
    timestamp: Date.now(),
    summarizedTurnIds: [...keptIds],
  };
  saveSession(sessionId, [rebuilt]);
  return "rebuilt";
}

// ---------------------------------------------------------------------------
// Chat title generator
// Produces a short (3-6 word) title for a conversation given the first
// user message and assistant response.
// ---------------------------------------------------------------------------

export async function generateChatTitle(
  userMessage: string,
  assistantResponse: string
): Promise<string> {
  return (await suggestTitle(userMessage, { assistantResponse })) ?? userMessage.slice(0, 60);
}

/**
 * A short title from the "Titles & step labels" task model, or null when it gives none (no model, an
 * error, an empty answer, or `signal` aborted). `generateChatTitle` names chats with it; code sessions
 * (code/service.ts) name a new session with their own `instruction` and the repo as `context`.
 */
export async function suggestTitle(
  userMessage: string,
  opts: { assistantResponse?: string; context?: string; instruction?: string; signal?: AbortSignal } = {}
): Promise<string | null> {
  try {
    const settings = getSettings();
    const model = await resolveModel(settings, await resolveTaskModelId(settings, "labels"));
    const apiKey = await apiKeyFor(model);
    if (opts.signal?.aborted) return null;

    const prompt =
      // PII mode: masked before it is cut, so a cut never leaves half a value (piiMasked; a no-op otherwise).
      (opts.context ? `${piiMasked(opts.context).slice(0, 200)}\n\n` : "") +
      `User message: ${piiMasked(userMessage).slice(0, 300)}\n\n` +
      (opts.assistantResponse !== undefined ? `Assistant response: ${piiMasked(opts.assistantResponse).slice(0, 300)}\n\n` : "") +
      (opts.instruction ?? `Write a title for this conversation in 3-6 words. No punctuation, no quotes, title case. Just the title.`);
    const ctx: Context = {
      systemPrompt: "You generate short conversation titles. Output only the title, nothing else.",
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    };
    const result = await models.complete(model, ctx, { apiKey, ...(opts.signal ? { signal: opts.signal } : {}) });
    if (opts.signal?.aborted) return null;
    const textBlock = (result as AssistantMessage).content.find((b) => b.type === "text");
    const text = textBlock && textBlock.type === "text" ? textBlock.text.trim() : "";
    return text.replace(/^["'.]|["'.]$/g, "").slice(0, 80) || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Edit suggestions
// Document-specific improvement prompts for the AI Editor, from a fast model.
// ---------------------------------------------------------------------------

export interface EditSuggestion {
  label: string;
  prompt: string;
}

export async function generateEditSuggestions(
  kind: "sop" | "skill",
  title: string,
  content: string,
  modelId?: string
): Promise<EditSuggestion[]> {
  const settings = getSettings();
  const model = await resolveModel(settings, modelId ?? (await resolveTaskModelId(settings, "doc_review")));
  const apiKey = await apiKeyFor(model);
  const noun = kind === "sop" ? "standard operating procedure (SOP)" : "agent Skill";

  const prompt =
    `Title: ${title.slice(0, 200)}\n\n` +
    `Content:\n${content.slice(0, 8000)}\n\n` +
    `Suggest 4 concrete improvements to this ${noun}, specific to what it actually says or is missing. ` +
    `Respond with only a JSON array of objects with "label" (2-3 words, sentence case, no punctuation) ` +
    `and "prompt" (one imperative sentence instructing an editor what to change).`;

  try {
    const ctx: Context = {
      systemPrompt: "You review operational documentation and suggest precise edits. Output only valid JSON.",
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    };
    const result = await models.complete(model, ctx, { apiKey });
    const textBlock = (result as AssistantMessage).content.find((b) => b.type === "text");
    const text = textBlock && textBlock.type === "text" ? textBlock.text : "";
    const json = text.slice(text.indexOf("["), text.lastIndexOf("]") + 1);
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((s): s is EditSuggestion =>
        typeof s?.label === "string" && typeof s?.prompt === "string" && s.label.trim() !== "" && s.prompt.trim() !== "")
      .slice(0, 5)
      .map((s) => ({ label: s.label.trim().slice(0, 32), prompt: s.prompt.trim().slice(0, 240) }));
  } catch (err) {
    log("warn", "edit suggestion generation failed", err);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Agent run — yields SSE-style event strings to the caller
// ---------------------------------------------------------------------------

export type AgentEvent =
  | { type: "session"; session_id: string }
  | { type: "iter_start" }
  | { type: "token"; content: string }
  // The model has begun writing a call to this tool (its arguments are still streaming). The `tool_start` that
  // follows, once the call is whole and about to run, carries the arguments.
  | { type: "tool_pending"; name: string }
  | { type: "tool_start"; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; name: string; content: string }
  // Progress of one subagent of the spawn_subagents_tool call that is running.
  | { type: "subagent"; update: SubagentUpdate }
  // The chat's /goal changed: set, checked, met, stopped, or cleared (null).
  | { type: "goal"; goal: GoalState | null }
  | { type: "usage"; input_tokens: number; output_tokens: number; context_pct: number; model: string; provider: string; cost_usd: number | null; effort?: string }
  | { type: "pause"; message: string; rounds: number }
  | {
      type: "prompt";
      prompt_id: string;
      prompt_type: "yesno" | "choice" | "text";
      question: string;
      options?: string[];
      multi_select?: boolean;
      /** PII mode's mark for an approval (PendingPrompt `pii`) and the tool it is about. */
      pii?: PromptPiiMark;
      tool?: string;
      /** A subagent's approval: the run goes on (it doesn't end on this prompt), answered at POST /chat/approvals/:id. */
      live?: true;
      subagent?: { id: string; task: string };
    }
  // A live prompt that no longer waits (answered, or withdrawn when its subagent's time ran out).
  | { type: "prompt_closed"; prompt_id: string; reason: string }
  | { type: "iter_summary"; content: string }
  | { type: "sop_draft"; sop_id: number; title: string; proposed_content: string; original_content: string }
  | { type: "env_changed"; env_key: string; env_name: string }
  // PII mode: what was masked for this reply, sent just before the run's `done` or `error`.
  | { type: "pii"; stats: PiiTurnStats }
  /** The tool groups were picked by keyword, because the decision model couldn't be asked; `reason` says why. */
  | { type: "tool_pick"; reason: string }
  | { type: "done"; session_id: string }
  | { type: "error"; message: string };

// ---------------------------------------------------------------------------
// Context summarization
// When the context fills past COMPACT_THRESHOLD, the middle of the conversation
// is summarized via an LLM call and replaced with a compact summary message.
// The first user message and the most recent KEEP_TAIL messages are always kept
// verbatim so the agent retains both the original goal and fresh tool results.
// ---------------------------------------------------------------------------

const COMPACT_THRESHOLD = 0.72; // summarize when input tokens exceed this fraction of contextWindow
const KEEP_TAIL = 6;            // number of recent messages to always preserve verbatim

const SUMMARIZE_SYSTEM = `You are a concise technical summarizer. You will be given a partial conversation between a user and a production support AI agent (Rye). Summarize what has been investigated so far:
- The original user question / incident description
- Key findings from tool calls (errors found, services implicated, data returned)
- Hypotheses that were ruled in or out
- Any conclusions or next steps already decided

Be thorough but compact. Use bullet points. Do NOT omit technical details like error messages, service names, stack frames, query results, or timestamps — those are essential context for continued investigation. Output only the summary, no preamble.`;

async function summarizeMessages(
  messages: Message[],
  model: ResolvedModel,
  apiKey: string
): Promise<string> {
  // Render the messages to plain text for the summarizer. PII mode: masked first, since tool results are cut below.
  const transcript = piiMasked(messages)
    .map((m) => {
      if (m.role === "user") {
        const said = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");
        return `USER: ${stripTurnContext(said)}`;
      }
      if (m.role === "assistant") {
        const blocks = (m as AssistantMessage).content ?? [];
        const text = blocks
          .map((b) => {
            if (b.type === "text") return b.text;
            if (b.type === "toolCall") return `[tool: ${b.name}(${JSON.stringify(b.arguments)})]`;
            return "";
          })
          .filter(Boolean)
          .join(" ");
        return `ASSISTANT: ${text}`;
      }
      if (m.role === "toolResult") {
        const content = (m as { toolName?: string; content?: Array<{ text?: string }> });
        const text = content.content?.map((c) => c.text ?? "").join("") ?? "";
        return `TOOL(${content.toolName ?? "?"}): ${text.slice(0, 800)}${text.length > 800 ? "…" : ""}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");

  const summarizeContext: Context = {
    systemPrompt: SUMMARIZE_SYSTEM,
    messages: [{ role: "user", content: transcript, timestamp: Date.now() }],
  };

  try {
    const result = await models.complete(model, summarizeContext, { apiKey });
    const textBlock = (result as AssistantMessage).content.find((b) => b.type === "text");
    return textBlock && textBlock.type === "text" ? textBlock.text : transcript.slice(0, 2000);
  } catch (err) {
    log("warn", "summarization call failed, falling back to truncated transcript", err);
    return transcript.slice(0, 2000);
  }
}

async function compactMessages(
  messages: Message[],
  contextWindow: number,
  inputTokens: number,
  model: ResolvedModel,
  apiKey: string
): Promise<{ messages: Message[]; compacted: boolean }> {
  const pct = inputTokens / contextWindow;
  if (pct < COMPACT_THRESHOLD || messages.length <= KEEP_TAIL + 1) {
    return { messages, compacted: false };
  }

  // Never start the tail with a tool result — its originating tool call would
  // be summarized away, leaving an orphan the provider rejects with a 400.
  let cut = messages.length - KEEP_TAIL;
  while (cut < messages.length && messages[cut].role === "toolResult") cut++;

  const toSummarize = messages.slice(0, cut);
  const tail = messages.slice(cut);

  log("warn", `context at ${Math.round(pct * 100)}% — summarizing ${toSummarize.length} messages`);
  const summary = await summarizeMessages(toSummarize, model, apiKey);

  const sentinel: TaggedMessage = {
    role: "user",
    content: `[Context summary — the earlier part of this conversation has been summarized to save space:]\n\n${summary}\n\n[End of summary. The most recent messages follow verbatim.]`,
    timestamp: Date.now(),
    summarizedTurnIds: (toSummarize as TaggedMessage[]).flatMap((m) => [
      ...(m.summarizedTurnIds ?? []),
      ...(m.turnId ? [m.turnId] : []),
    ]),
  };

  return { messages: [sentinel, ...tail], compacted: true };
}

// ---------------------------------------------------------------------------
// Iteration summarizer
// Generates a short human-readable label for a completed tool-call iteration.
// Uses the same model as the main loop but with a tiny prompt — output is
// typically 5-12 words, e.g. "Searched CloudWatch logs, found 3 errors".
// ---------------------------------------------------------------------------

interface IterTool {
  name: string;
  args: Record<string, unknown>;
  result: string;
}

async function summarizeIteration(
  tools: IterTool[],
  model: ResolvedModel,
  apiKey: string
): Promise<string> {
  if (tools.length === 0) return "";

  const lines = tools.map((t) => {
    const argSnippet = Object.entries(t.args)
      .filter(([, v]) => typeof v === "string" || typeof v === "number")
      .slice(0, 3)
      .map(([k, v]) => `${k}=${String(v).slice(0, 60)}`)
      .join(", ");
    const resultSnippet = t.result.slice(0, 120).replace(/\n/g, " ");
    return `- ${t.name}(${argSnippet}) → ${resultSnippet}`;
  });

  const prompt = `Summarize the following tool calls in ONE short phrase of 5–12 words. Focus on what was found or checked. Use backticks for filenames/queries. No preamble, just the phrase.\n\n${lines.join("\n")}`;

  try {
    const ctx: Context = {
      systemPrompt: "You are a concise summarizer. Output only the requested phrase, nothing else.",
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    };
    const result = await models.complete(model, ctx, { apiKey });
    const textBlock = (result as AssistantMessage).content.find((b) => b.type === "text");
    const text = textBlock && textBlock.type === "text" ? textBlock.text.trim() : "";
    // Strip leading/trailing quotes the model sometimes adds
    return text.replace(/^["']|["']$/g, "");
  } catch {
    // Fallback: build a simple label from tool names
    return tools.map((t) => t.name.replace(/_tool$/, "").replace(/_/g, " ")).join(", ");
  }
}

type RunAgentArgs = Parameters<typeof runAgentTurn> extends [SubagentPool, GoalStore, ...infer Rest] ? Rest : never;

/** Marks a pause in the model's stream to pass on subagent progress (`withSubagentTicks`). */
const SUBAGENT_TICK = Symbol("subagent tick");

/** What spawn_subagents_tool returns: the ids, and how to get their findings. */
function spawnedText(started: Array<{ id: string; task: string }>, cut: boolean): string {
  return [
    `Started ${started.length} subagent${started.length === 1 ? "" : "s"} in the background:`,
    // Cut for the list (piiCut: in PII mode never through a masked value; a plain cut otherwise).
    ...started.map((s) => `- ${s.id}: ${piiCut(s.task, 140)}`),
    ...(cut ? [`(Only the first ${MAX_TASKS_PER_SPAWN} tasks were started; start the rest in another call.)`] : []),
    ...(started.length > PER_RUN_LIMIT ? [`${PER_RUN_LIMIT} work at a time; the rest start as those finish.`] : []),
    "Keep working on other parts meanwhile. Collect their findings with subagent_results_tool (it can wait for them); " +
      "any you haven't collected are given to you before you finish.",
  ].join("\n");
}

/** Given to the agent when it finished while subagent findings were still out (the end-of-turn check). */
export const SUBAGENT_FINDINGS_NOTE =
  "[System] Your subagents have finished. Their findings are below. If they change or add to your answer, give the corrected answer in full; if they don't, say so in one short sentence.";

/**
 * One agent run. Its subagents (spawn_subagents_tool) live in a pool that belongs to the run: whatever is still
 * going when the run ends (an answer, a question to the user, an error, Stop) is stopped here. The session counts
 * as running until then (`markSessionRunning`), so nothing outside the run rewrites its file meanwhile.
 */
export async function* runAgent(...args: RunAgentArgs): AsyncGenerator<AgentEvent> {
  const release = markSessionRunning(args[0]);
  try {
    yield* runAgentInSession(...args);
  } finally {
    release();
  }
}

async function* runAgentInSession(...args: RunAgentArgs): AsyncGenerator<AgentEvent> {
  const [sessionId, message] = args;
  const goals = goalStore(DATA_DIR);
  // /goal (agent/goal.ts): showing or clearing it is answered here, without the model; setting it starts the work.
  const command = parseGoalCommand(message);
  if (command && command.kind !== "set") {
    const was = command.kind === "clear" ? goals.clear(sessionId) : goals.get(sessionId);
    if (command.kind === "clear") yield { type: "goal", goal: null };
    yield { type: "session", session_id: sessionId };
    yield { type: "iter_start" };
    yield { type: "token", content: goalStatusText(was, command.kind === "clear") };
    yield { type: "done", session_id: sessionId };
    return;
  }
  if (command) {
    const goal = goals.set(sessionId, { condition: command.condition, status: "active", rounds: 0, maxRounds: GOAL_MAX_ROUNDS, setAt: Date.now() });
    yield { type: "goal", goal };
    args[1] = goalPrompt(command.condition);
  }
  // PII mode (pii/service.ts): the chat's scope, which everything this run calls finds on the run's context.
  // Null when the chat isn't in PII mode, and then nothing below differs from before.
  let pii: ReturnType<typeof beginRunPii>;
  try {
    pii = beginRunPii(sessionId);
  } catch (err) {
    yield { type: "session", session_id: sessionId };
    yield { type: "error", message: err instanceof Error ? err.message : String(err) };
    return;
  }
  const pool = new SubagentPool({ sessionId, run: runSubagent });
  try {
    if (!pii) yield* runAgentTurn(pool, goals, ...args);
    else {
      const turn = runAgentTurn(pool, goals, ...args);
      // A caller with no run context (nothing to carry the scope) gets each step run under it.
      for await (const ev of getRunContext() ? turn : iterateWithPiiScope(pii, turn)) {
        // What was masked for this reply goes out just before the run ends, so the reply's details can say.
        if (ev.type === "done" || ev.type === "error") {
          const stats = pii.takeStats();
          if (stats) yield { type: "pii", stats };
        }
        yield ev;
      }
    }
  } finally {
    pool.cancelAll("Stopped: the run ended before it finished.");
  }
}

async function* runAgentTurn(
  pool: SubagentPool,
  goals: GoalStore,
  sessionId: string,
  userMessage: string,
  sopStore: SOPStore,
  memoryStore: MemoryStore,
  systemPromptSuffix?: string,
  skillStore?: SkillStore,
  modelOverride?: string,
  turnId?: string,
  knowledgeStore?: KnowledgeStore,
  agent?: AgentDefinition | null,
  /** Agents this one may hand the conversation to by tagging them; set only where hand-offs are on. */
  teammates?: AgentDefinition[],
  /** Files the user attached to this message. */
  attachments?: { store: AttachmentStore; items: Attachment[] },
  /** SOPs and tools the user pointed this message at. */
  refs?: ContextRef[],
  /** `voice`: the message came from voice mode; the turn context asks for a reply that reads well aloud. */
  // `intro`: setup's note for a chat's first turn after "Start chatting" (setup/intro.ts), in this turn's context only.
  turnOptions?: { voice?: boolean; intro?: string },
): AsyncGenerator<AgentEvent> {
  const settings = getSettings();
  // In PII mode the log gets tokens, like everything else that isn't the user's own view (piiLogged).
  log("info", `session=${sessionId} message="${piiLogged(userMessage).slice(0, 80)}"`);
  yield { type: "session", session_id: sessionId };

  // If the suffix declares a specific SOP edit id, extract it so we can force
  // any save_sop_tool call (even one that forgot the id) through the draft path.
  const sopEditIdMatch = systemPromptSuffix?.match(/SOP id:\s*(\d+)/);
  const sopEditId = sopEditIdMatch ? parseInt(sopEditIdMatch[1], 10) : undefined;
  setSopDraftMode(sopEditId !== undefined);

  // Skill edit mode: the UI names the skill ("Skill name: <folder>"); save_skill_tool without a name edits it in place.
  const skillEditName = systemPromptSuffix?.match(/Skill name:\s*([a-z0-9][a-z0-9._-]{0,63})/)?.[1];

  // Script approvals last one run: drop leftovers, then apply the user's answer to any pending prompt.
  expireScriptApprovals(sessionId);
  const scriptAnswer = resolvePendingScript(sessionId, userMessage);
  if (scriptAnswer) log("info", `skill script approval answer: ${scriptAnswer}`);
  // This turn may be the user answering an MCP approval prompt.
  const approvedTool = resolvePending(sessionId, userMessage);
  if (approvedTool) {
    log("info", `MCP approval answer "${userMessage.slice(0, 40)}" applied to ${approvedTool}`);
  }
  const mcpConfigDecision = await resolvePendingMcpServerAddition(sessionId, userMessage);
  if (mcpConfigDecision) log("info", mcpConfigDecision);
  // This turn may be the user answering "Start a code session …?" (start_code_session_tool).
  const codeStart = await resolvePendingCodeSessionStart(sessionId, userMessage);
  if (codeStart) {
    log("info", `code session proposal answered: ${codeStart.note.slice(0, 120)}`);
    // The started session shows in this chat as a tool call whose result carries its card marker.
    if (codeStart.call) {
      yield { type: "tool_start", name: START_CODE_SESSION_TOOL_NAME, args: codeStart.call.args };
      yield { type: "tool_result", name: START_CODE_SESSION_TOOL_NAME, content: codeStart.call.result };
    }
  }

  // Make stores available to tool implementations
  setMemoryStore(memoryStore);
  if (knowledgeStore) setKnowledgeStore(knowledgeStore);
  setSopStore(sopStore);
  if (skillStore) setSkillStore(skillStore);

  // PII mode: the stored history holds tokens while the chat is in it, and has its values put back, once, when
  // the chat has left it (pii/service.ts piiHistory). Outside PII mode this is the stored history as it is.
  const history = piiHistory(sessionId, getSession(sessionId), (restored) => saveSession(sessionId, restored));

  const effectiveModelOverride = turnModelFor(modelOverride, agent);
  const model = await resolveModel(settings, await resolveModelId(settings, effectiveModelOverride));
  log("info", `using model ${model.id} via ${model.provider} @ ${model.baseUrl}${agent ? ` (agent=@${agent.slug})` : ""}`);
  // Ollama: this is a chat model now, never given the helper keep-alive or unloaded (ollama/residency.ts).
  if (model.provider === "ollama") noteChatModel(model.id);
  const labelModel = await resolveModel(settings, await resolveTaskModelId(settings, "labels"));
  const compactionModel = await resolveModel(settings, await resolveTaskModelId(settings, "compaction"));

  // Only core tools plus the selected groups are sent; the agent can load more with load_tools_tool.
  // Selection may call the decision model, so it runs alongside the SOP search.
  // Hidden groups (the bite authoring chat's) exist only for a low-context run, which gets exactly its own groups.
  // A board's chat (boards/agent.ts) also gets the hidden `board` group; every other chat's groups are unchanged.
  const onBoard = agent?.skip_base_prompt === true || systemPromptSuffix ? null : boardOfSession(sessionId);
  const toolGroups = getToolGroups({ hidden: agent?.skip_base_prompt === true, include: onBoard ? [BOARD_GROUP] : [] });
  const optionalGroups = toolGroups.filter((g) => g.id !== CORE_GROUP);
  // A low-context agent (skip_base_prompt) gets only its own instructions and exactly the tool groups
  // chosen for it: no automatic core group, no group selection, no on-demand loading.
  const leanAgent = agent?.skip_base_prompt === true;
  /** Why the decision model didn't pick the tool groups this turn, when it was meant to (the reply's details say). */
  let toolPickFallback: string | null = null;
  const groupSelection = Promise.resolve()
    .then(() =>
      leanAgent ? [] : getToolGroupSelector()({
        userMessage,
        history,
        availableGroups: optionalGroups,
        previouslyEnabled: [...new Set([...getRememberedToolGroups(sessionId), ...groupsUsedInHistory(history, toolGroups)])],
        systemPromptSuffix,
        sessionId,
        // Voice turns don't wait for the decision model (tools/groups.ts ToolGroupSelectionInput.fast).
        fast: turnOptions?.voice === true,
        onFallback: (reason) => {
          toolPickFallback = reason;
        },
        // With a database to ask, a plain data question loads the SQL tools by keyword too (tools/groups.ts DATA_QUESTION).
        hasDatabases: listConnections(getEffectiveSettings()).connections.length > 0,
      }),
    )
    .then(
      (picked) => new Set(resolveGroupNames(toolGroups, picked).enabled),
      (err) => {
        log("warn", "tool group selection failed, sending all tools", err);
        return new Set(optionalGroups.map((g) => g.id));
      },
    );

  // A low-context agent only sees Rye's stores (memory, knowledge, SOPs, skills) if it was given the core tools.
  const usesStores = !leanAgent || agent.tool_groups.includes(CORE_GROUP);

  // Look for knowledge-base notes matching this message, in parallel with tool group selection.
  // A short follow-up ("and in prod?") is searched together with the message before it, and
  // notes already shown in this conversation are not sent again.
  const knowledgeQuery =
    meaningfulTokens(userMessage).length === 0
      ? ""
      : meaningfulTokens(userMessage).length < 4
        ? `${previousUserText(history).slice(-400)} ${userMessage}`.trim()
        : userMessage;
  const knowledgeSearch: Promise<KnowledgeSearchHit[]> =
    knowledgeStore && usesStores && settings.context.auto_knowledge && knowledgeQuery
      ? knowledgeStore
          .searchForContext(knowledgeQuery, {
            limit: 3,
            agentId: agent?.id,
            exclude: shownChunkKeys(history),
            minSimilarity: settings.context.knowledge_min_similarity,
          })
          .catch((err) => {
            log("warn", "Knowledge search failed, continuing without it", err);
            return [];
          })
      : Promise.resolve([]);

  const [enabledGroups, relevantKnowledge] = await Promise.all([groupSelection, knowledgeSearch]);
  if (agent && agent.tool_groups.length > 0) {
    const { enabled } = resolveGroupNames(toolGroups, agent.tool_groups);
    for (const g of enabled) enabledGroups.add(g);
  }
  if (leanAgent && agent.tool_groups.includes(CORE_GROUP)) enabledGroups.add(CORE_GROUP);
  // Files attached now or earlier in the chat can be read again.
  if (!leanAgent && ((attachments?.items.length ?? 0) > 0 || mentionsAttachments(history))) enabledGroups.add("attachments");
  // SOPs and tools the user picked for this message, and the tasks, notes and chats named in its text (the composer's
  // pills: "T-12", [[note:…|…]], [[chat:…|…]]). A low-context agent's tool set stays fixed.
  refs = [...(refs ?? []), ...inlineRefs(userMessage, taskIdForNumber, refs ?? [])];
  const referenced = referencesForModel(refs, { sops: sopStore, toolGroups });
  if (!leanAgent) for (const g of referenced.groups) if (g !== CORE_GROUP) enabledGroups.add(g);
  // An investigation group brings the investigation log's tools with it (GROUP_COMPANIONS).
  if (!leanAgent) for (const g of withCompanions([...enabledGroups], toolGroups)) enabledGroups.add(g);
  if (refs?.length) log("info", `user referenced ${refs.map(refLogName).join(", ")}`);
  if (!leanAgent) rememberToolGroups(sessionId, enabledGroups);
  // Who is speaking this turn; stamped on its replies (persist below) and used to tell earlier speakers apart.
  const speaker = agent ? `${agent.name} (@${agent.slug})` : "Rye";
  // The journal's glimpse (journal/service.ts): the speaker's first turn in this chat only, and only when its
  // "Remember recent chats" is on. Never for an authoring chat or a low-context agent. It comes with the `chats` tools
  // for this turn (added after rememberToolGroups, so not remembered: a later turn has them only if they were used, or
  // its message asks for them), since it tells the agent to open the chats it lists.
  const { note: journal, groups: journalGroups } = journalForTurn({
    lean: leanAgent,
    authoring: Boolean(systemPromptSuffix),
    history,
    speaker,
    owner: agent?.id ?? RYE_OWNER,
    sessionId,
  });
  for (const g of journalGroups) enabledGroups.add(g);
  // A board's chat: its outline (whole on the first turn, then what changed) and the board tools, every turn.
  const boardTurn = onBoard
    ? boardForTurn({ sessionId, lean: leanAgent, authoring: Boolean(systemPromptSuffix), history, refs: refs ?? [] })
    : null;
  if (boardTurn) for (const g of boardTurn.groups) enabledGroups.add(g);
  if (boardTurn?.note) log("info", `attaching the board's ${boardTurn.note.startsWith("Board outline") ? "outline" : "changes"} (~${Math.ceil(boardTurn.note.length / 4)} tokens)`);
  if (journal) log("info", `attaching the journal's glimpse (~${Math.ceil(journal.length / 4)} tokens) and the ${journalGroups.join(", ")} tools`);
  log("info", `tool groups: ${[...(leanAgent ? [] : [CORE_GROUP]), ...enabledGroups].join(", ") || "none"}${leanAgent ? " (low-context agent)" : ""}`);
  // The tools were picked by keyword because the decision model couldn't be asked: the reply's details say so, since
  // the agent may then spend a round loading tools itself (an unnoticed stopped Ollama cost a benchmark 28% more tokens).
  if (toolPickFallback) yield { type: "tool_pick", reason: toolPickFallback };

  const skipBase = leanAgent;
  let systemPrompt = skipBase ? "" : BASE_SYSTEM_PROMPT;
  // One line about subagents, while they are on and preferred (Settings → Agents). It changes only when the
  // user changes those settings, so the prompt stays stable.
  const subagentLine = skipBase ? "" : subagentReminder(readAgentSettings());
  if (subagentLine) systemPrompt += `\n\n${subagentLine}`;
  if (agent) {
    const desc = agent.description ? `\n_${agent.description}_\n` : "\n";
    systemPrompt += skipBase
      ? `You are ${agent.name} (@${agent.slug}, agent id ${agent.id}).${desc}\n${agent.instructions}`
      : // The id is here so an agent can read and improve its own instructions: the agent tools take an id, a tag or a name.
        `\n\n---\n## Active Agent Persona: ${agent.name} (@${agent.slug})${desc}\nFor this reply you are ${agent.name}, one of the agents in Rye, not Rye itself: answer as ${agent.name}, in its voice, and if asked who you are, say you are ${agent.name}. Your agent id is ${agent.id}: to read or change your own instructions, or another agent's, use the tools in the \`agents\` group (list_agents_tool, read_agent_tool, save_agent_tool), which take an id, an @tag or a name. Rye's evidence and tool-use discipline above still applies. ${agent.name}'s instructions:\n\n${agent.instructions}`;

    // Resolve explicit [[sop:id|title]], [[skill:name]], and [[knowledge:id|title]] tags pinned in instructions
    const pinnedNotes: string[] = [];
    for (const m of agent.instructions.matchAll(/\[\[sop:(\d+)(?:\|[^\]]*)?\]\]/g)) {
      const sopId = Number(m[1]);
      const sop = sopStore.get(sopId);
      if (sop) {
        pinnedNotes.push(`- **SOP [id ${sop.id}] ${sop.title}** — call \`load_sop_tool(id=${sop.id})\` when relevant.`);
      }
    }
    if (skillStore) {
      for (const m of agent.instructions.matchAll(/\[\[skill:([a-zA-Z0-9._-]+)(?:\|[^\]]*)?\]\]/g)) {
        const skillName = m[1];
        const skill = skillStore.get(skillName);
        if (skill) {
          pinnedNotes.push(`- **Skill \`${skill.name}\`**${skill.description ? ` — ${skill.description}` : ""} — call \`load_skill_tool(name="${skill.name}")\` when relevant.`);
        }
      }
    }
    if (knowledgeStore) {
      for (const m of agent.instructions.matchAll(/\[\[knowledge:([a-zA-Z0-9_-]+)(?:\|[^\]]*)?\]\]/g)) {
        const docId = m[1];
        const doc = knowledgeStore.get(docId);
        if (doc) {
          const snippet = piiCut(doc.content, 1500);
          pinnedNotes.push(`- **Knowledge [${doc.id}] ${doc.title}**:\n${snippet}`);
        }
      }
    }
    if (pinnedNotes.length > 0) {
      systemPrompt += `\n\n### Referenced Resources for ${agent.name}\n${pinnedNotes.join("\n")}`;
    }
  }
  // Who the agent is talking to and how they want to be talked to (Settings → Profile). Only changes when the user
  // changes their profile.
  const profile = readUserProfile();
  const userLine = userPromptLine(profile);
  if (userLine) systemPrompt += `\n\n${userLine}`;
  // Who can be tagged. Only changes when the user adds, renames or removes an agent, so the prompt stays stable.
  const others = (teammates ?? []).filter((a) => a.id !== agent?.id);
  if (others.length > 0) {
    const roster = others
      .map((a) => `- @${a.slug} — ${a.name}${a.description.trim() ? `: ${a.description.trim().replace(/\s+/g, " ").slice(0, 160)}` : ""}`)
      .join("\n");
    systemPrompt +=
      `\n\n## Other agents in this chat\n` +
      `To bring one in, write their tag (e.g. @${others[0].slug}) in your reply, with what you want from them. ` +
      `They answer right after you. Tag only when they are actually needed, and never tag yourself.\n${roster}`;
  }
  if (optionalGroups.length > 0 && !leanAgent) {
    systemPrompt += `\n\n**More tools:** only some tool groups are loaded. If you need a tool you don't have, call load_tools_tool with its group, then use it on your next step. Groups: ${formatGroupList(toolGroups)}.`;
  }

  if (model.provider === "claude" && (!leanAgent || enabledGroups.size > 0)) {
    // Under the Claude harness Rye's tools are MCP tools, so their names differ from the ones used above.
    systemPrompt +=
      "\n\n**Tool names:** the tools named above appear to you with an `mcp__rye__` prefix." +
      // ask_user_tool is a core tool, which a low-context agent only has when it was selected.
      (!leanAgent || enabledGroups.has(CORE_GROUP)
        ? " `mcp__rye__ask_user_tool` forwards questions and permission requests to the user, who may not see them otherwise, " +
          "so use it whenever you need their input or approval."
        : "") +
      (settings.claude.web_tools ? " Use WebSearch and WebFetch when you need current or external information." : "");
  }

  // Everything below goes in the system prompt and so should only change when the user changes
  // something (an environment switch, a saved memory, a new SOP). What changes every turn (the
  // time, knowledge found for this message) is attached to the user message instead; see turn-context.ts.

  // Inject active environment context
  const effectiveSettings = getEffectiveSettings();
  const activeEnvKey = getActiveEnv() ?? "default";
  const availableEnvKeys = ["default", ...Object.keys(effectiveSettings.environments)];
  const activeEnvEntry = activeEnvKey === "default" ? null : effectiveSettings.environments[activeEnvKey];
  const activeEnvName = activeEnvEntry?.name ?? activeEnvKey;
  const activeOverrides = activeEnvEntry ? Object.keys(activeEnvEntry).filter((k) => k !== "name") : [];
  systemPrompt += `\n\n---\n**Active environment for this chat:** ${activeEnvName} (key: ${activeEnvKey})${
    activeOverrides.length > 0 ? ` (overrides: ${activeOverrides.join(", ")})` : " (base config)"
  }\nThis is authoritative: all connector tools in this chat already use it, and the user can change it between turns from the UI. Do not call switch_env_tool for the environment that is already active; only call it when the user asks for a different one.\nAvailable environments: ${availableEnvKeys.join(", ")}`;

  // The databases this environment can reach, by name and engine (never credentials), so the agent
  // knows which `connection` to pass and which SQL dialect to write. Part of the environment block:
  // it changes only when the environment or the config does.
  const databases = listConnections(effectiveSettings).connections.filter((c) => c.name !== LEGACY_MYSQL_NAME || c.database);
  if (databases.length > 0 && (!leanAgent || enabledGroups.has(SQL_GROUP))) {
    systemPrompt += `\nDatabases in this environment (pass the name as \`connection\` to the SQL tools; write SQL in that engine's dialect):\n${describeConnections(databases)}`;
  } else if (databases.length > 0 && enabledGroups.has(BITE_AUTHORING_GROUP)) {
    // The bite author (bites/authoring.ts) writes lookups for these connections without running any.
    systemPrompt += `\nDatabases in this environment (pass the name as \`connection\` in a bite's columns and lookups; write its SQL in that engine's dialect):\n${describeConnections(databases)}`;
  }

  // Inject saved memories first so the agent treats them as ground truth
  const memoryBlock = usesStores ? memoryStore.formatForPrompt(agent?.id, settings.context.memory_budget_tokens) : "";
  if (memoryBlock) {
    log("info", `injecting saved memories (~${Math.ceil(memoryBlock.length / 4)} tokens)`);
    systemPrompt += `\n\n---\n${memoryBlock}`;
  }

  // Inject the skill index (progressive disclosure — full content loaded on demand)
  if (skillStore && usesStores) {
    const skillIndex = skillStore.formatIndexForPrompt();
    if (skillIndex) {
      log("info", `injecting skill index (${skillStore.list().length} skill(s))`);
      systemPrompt += `\n\n---\n${skillIndex}`;
    }
  }

  // Always list every SOP so newer ones aren't invisible when semantic search misses.
  const sopIndex = usesStores ? sopStore.formatIndexForPrompt() : "";
  if (sopIndex) {
    log("info", `injecting SOP index (${sopStore.list().length} SOP(s))`);
    systemPrompt += `\n\n---\n${sopIndex}`;
  }

  if (systemPromptSuffix) {
    systemPrompt += `\n\n---\n${systemPromptSuffix}`;
  }
  // The fingerprint should repeat from turn to turn; when it doesn't, the provider's prompt cache was lost.
  log("info", `system prompt ~${Math.ceil(systemPrompt.length / 4)} tokens, fingerprint ${Bun.hash(systemPrompt).toString(36)}`);

  // Append the new user message, with this turn's context after the user's own text.
  if (relevantKnowledge.length > 0) log("info", `attaching ${relevantKnowledge.length} knowledge note(s) to the message`);
  const attached = attachments
    ? attachmentsForModel(attachments.items, attachments.store, model.input.includes("image"))
    : { note: "", images: [] };
  if (attachments?.items.length) {
    log("info", `${attachments.items.length} attachment(s); ${attached.images.length} image(s) sent${model.input.includes("image") ? "" : " (model can't see images)"}`);
  }
  const earlierSpeakers = speakersNote(history, speaker);
  const activeGoal = goals.active(sessionId);
  const turnContext = buildTurnContext({
    notes: [
      ...(turnOptions?.intro ? [turnOptions.intro] : []),
      ...(activeGoal ? [goalNote(activeGoal)] : []),
      ...(earlierSpeakers ? [earlierSpeakers] : []),
      ...(journal ? [journal] : []),
      ...(boardTurn?.note ? [boardTurn.note] : []),
      ...(mcpConfigDecision ? [`**MCP configuration result:** ${mcpConfigDecision}\nReport this result clearly to the user.`] : []),
      ...(codeStart ? [codeStart.note] : []),
      ...(attached.note ? [attached.note] : []),
      ...(referenced.note ? [referenced.note] : []),
    ],
    knowledge: knowledgeStore ? knowledgeStore.formatHitsForPrompt(relevantKnowledge) : "",
    voice: turnOptions?.voice === true,
    // The user's clock: their time zone (Settings → Profile, else the computer's) and 12- or 24-hour form.
    timeZone: userTimeZone(profile),
    hour12: profile.timeFormat === "12h",
  });
  const userText = attachTurnContext(userMessage, turnContext);
  const newUserMessage: TaggedMessage = {
    role: "user",
    content: attached.images.length > 0 ? [{ type: "text", text: userText }, ...attached.images] : userText,
    timestamp: Date.now(),
    ...(turnId ? { turnId } : {}),
  };
  const messages: Message[] = [...history, newUserMessage];

  const context: Context = {
    systemPrompt,
    messages,
    tools: leanAgent ? toolsForExactGroups(toolGroups, enabledGroups) : toolsForGroups(toolGroups, enabledGroups),
  };
  // Every save of this turn stamps its replies with the speaker (turn-context.ts markSpeaker).
  const earlierMessages: ReadonlySet<Message> = new Set(history);
  const persist = () => saveSession(sessionId, markSpeaker(context.messages, earlierMessages, speaker));
  const enableGroups = (ids: string[]) => {
    // A low-context agent's tool set is fixed.
    if (leanAgent) return;
    const added = withCompanions(ids, toolGroups).filter((id) => id !== CORE_GROUP && !enabledGroups.has(id));
    if (added.length === 0) return;
    added.forEach((id) => enabledGroups.add(id));
    context.tools = toolsForGroups(toolGroups, enabledGroups);
    rememberToolGroups(sessionId, added);
    log("info", `enabled tool group(s): ${added.join(", ")}`);
  };

  // Stop in the UI disconnects the client, which aborts this signal (see POST /chat/).
  const signal = getRunContext()?.signal;
  // Reasoning effort for this turn's own model calls (a task run's, from its priority; run-context.ts), in the
  // provider's terms. Nothing for any other run, and it never touches the prompt, so the cached prefix holds.
  const effort = effortRequest(model, getRunContext()?.effort);
  const cancelled = () => signal?.aborted === true;
  // Stop waiting on work that can't itself be interrupted; its result is discarded.
  const untilCancelled = <T,>(work: Promise<T>): Promise<T> =>
    signal
      ? Promise.race([
          work,
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(new Error("Cancelled"));
            signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true });
          }),
        ])
      : work;
  // Subagents report while the agent does other things: their updates are yielded whenever the loop waits on
  // something (a tool, a subagent wait) and between model events.
  async function* drainWhile<T>(work: Promise<T>): AsyncGenerator<AgentEvent, T> {
    let settled = false;
    const tracked = work.finally(() => {
      settled = true;
      pool.poke();
    });
    tracked.catch(() => {});
    for (;;) {
      yield* subagentEvents();
      if (settled) break;
      await untilCancelled(pool.next());
    }
    return await tracked;
  }
  // Progress, and the subagents' questions to the user: live prompts that don't end the run (only the subagent
  // asking waits), then their closing when answered or withdrawn.
  const subagentEvents = function* (): Generator<AgentEvent> {
    for (const update of pool.take()) yield { type: "subagent", update };
    for (const ev of pool.takePrompts()) yield ev;
  };
  // The model's stream, interleaved with a tick whenever a background subagent reports, so its progress shows
  // the moment it happens even while the model is silent (working out its next step). Without active subagents
  // it is the plain stream.
  async function* withSubagentTicks<T>(src: AsyncIterable<T>): AsyncGenerator<T | typeof SUBAGENT_TICK> {
    const it = src[Symbol.asyncIterator]();
    try {
      let pending = it.next();
      for (;;) {
        const r = pool.active()
          ? await Promise.race([pending.then((res) => ({ res })), pool.next().then(() => null)])
          : { res: await pending };
        if (r === null) {
          yield SUBAGENT_TICK;
          continue;
        }
        if (r.res.done) return;
        yield r.res.value;
        pending = it.next();
      }
    } finally {
      await it.return?.();
    }
  }
  // Persist what happened so the next turn has a valid history and knows the reply was cut short.
  const finishCancelled = () => {
    closeOrphanToolCalls(context.messages);
    context.messages.push({ role: "user", content: CANCELLED_NOTE, timestamp: Date.now() });
    persist();
    log("info", `session=${sessionId} stopped by the user`);
  };

  // For copilot, fetch a fresh ephemeral Bearer so pi-ai passes auth validation.
  // The local proxy additionally injects the required Copilot-specific headers.
  let apiKey: string;
  try {
    apiKey = await apiKeyFor(model);
  } catch (err) {
    yield { type: "error", message: `Copilot auth failed: ${err instanceof Error ? err.message : String(err)}` };
    return;
  }
  // Label and compaction models may be served by a different provider than the chat model.
  const keyFor = (m: ResolvedModel) =>
    m.provider === model.provider ? Promise.resolve(apiKey) : apiKeyFor(m).catch(() => "");

  // Agent loop — keep going until the model stops calling tools
  const MAX_ITERATIONS = 10;
  const TOOL_TIMEOUT_MS = 60_000;
  let iteration = 0;
  let finished = false;
  const calledToolSigs = new Set<string>(); // tracks ALL calls to catch cycles across iterations
  // Full output of large results, which later model calls only see truncated.
  const largeResults = new Map<string, string>();
  // This run's tool calls in a line each, the evidence a /goal check reads.
  const runSteps: string[] = [];

  while (iteration < MAX_ITERATIONS) {
    if (cancelled()) {
      finishCancelled();
      return;
    }
    iteration++;
    log("info", `iteration ${iteration}/${MAX_ITERATIONS} — calling LLM`);
    yield { type: "iter_start" };
    const iterTools: IterTool[] = []; // collect tool calls for this iteration's summary

    // The Copilot bearer goes only in the call's `apiKey`, never in process.env (see copilot-auth.ts).
    // A long-running process can hold a bearer that VS Code silently rotated,
    // which Copilot rejects with 401/403. On such an error — before any tokens
    // were streamed — drop the cache, re-exchange, and retry the iteration once.
    const isAuthError = (m: string) =>
      model.provider === "github-copilot" && /\b(401|403)\b|unauthorized|forbidden/i.test(m);

    let s: AssistantMessageEventStream | undefined;
    let assistantMessage: AssistantMessage | undefined;
    let authRetried = false;
    let heldTextThisRound: string | null = null;
    // Earlier tool output stays whole while it fits the model's room for it; past that the oldest results are
    // reduced in the copy sent to the model (context.messages, persisted, keeps them whole).
    const requestContext: Context = { ...context, messages: shrinkOldToolResults(context.messages, historyResultBudget(model.contextWindow)) };

    streamAttempt: while (true) {
      try {
        // The Claude harness keeps one live SDK session per chat, found by this id.
        s = models.stream(effort.model, requestContext, { apiKey, signal, ...(model.provider === "claude" ? { sessionId } : {}), ...effort.options });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log("error", `stream() threw synchronously: ${msg}`);
        yield { type: "error", message: `LLM error: ${msg}` };
        return;
      }

      let emittedTokens = false;
      let authErr: string | null = null;
      let harnessToolsRunning = 0;
      // Text that may be a tool call written out as JSON is held back until the reply ends (see text-tool-calls.ts).
      let heldText = "";
      let holding = true;

      try {
        for await (const event of withSubagentTicks(s)) {
          // Background subagents' progress, shown while the model writes (or is silent).
          yield* subagentEvents();
          if (event === SUBAGENT_TICK) continue;
          // Tools the harness ran itself (Claude Code's web search and fetch) show up as ordinary tool steps.
          if (isHarnessToolEvent(event as { type: string })) {
            const tool = event as unknown as HarnessToolEvent;
            emittedTokens = true;
            // A real tool ran, so what came before it was prose: show it in its place.
            if (holding) {
              holding = false;
              if (heldText) yield { type: "token", content: heldText };
              heldText = "";
            }
            if (tool.type === "harness_tool_start") {
              harnessToolsRunning++;
              yield { type: "tool_start", name: tool.name, args: tool.args };
            } else {
              harnessToolsRunning = Math.max(0, harnessToolsRunning - 1);
              yield { type: "tool_result", name: tool.name, content: tool.isError ? `Error: ${tool.content}` : tool.content };
              // The model carries on in the same stream. Close the step the way a Rye tool round does, so the
              // text before the call files under it and what comes next streams in as a fresh part of the reply.
              if (harnessToolsRunning === 0) yield { type: "iter_start" };
            }
            continue;
          }
          const ev = event as AssistantMessageEvent;
          if (ev.type === "text_delta") {
            emittedTokens = true;
            if (holding) {
              heldText += ev.delta;
              if (mightBeWrittenToolCall(heldText)) continue;
              holding = false;
              yield { type: "token", content: heldText };
              heldText = "";
              continue;
            }
            yield { type: "token", content: ev.delta };
          } else if (ev.type === "toolcall_start") {
            // The call's opening: say so now, so the step shows while its arguments are still being written
            // (a long file or query takes a while) instead of only once the call is whole.
            const opening = ev.partial.content[ev.contentIndex];
            const name = opening?.type === "toolCall" ? opening.name : "";
            if (name) {
              emittedTokens = true;
              // A real call follows, so whatever was held back was prose.
              if (holding) {
                holding = false;
                if (heldText) yield { type: "token", content: heldText };
                heldText = "";
              }
              yield { type: "tool_pending", name };
            }
          } else if (ev.type === "error") {
            if (cancelled()) {
              finishCancelled();
              return;
            }
            const rawErr = ev.error.errorMessage ?? `stop_reason=${ev.reason}`;
            const errMsg = rawErr.includes("finish_reason: content_filter") ? await describeContentFilter() : rawErr;
            if (!authRetried && !emittedTokens && isAuthError(errMsg)) {
              authErr = errMsg;
              break;
            }
            log("error", `LLM stream error event: ${errMsg}`);
            yield { type: "error", message: errMsg };
            return;
          } else if (ev.type === "done") {
            log("info", `stream done, stop_reason=${ev.reason}, tokens=${ev.message.usage.totalTokens}`);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (cancelled()) {
          finishCancelled();
          return;
        }
        if (!authRetried && !emittedTokens && isAuthError(msg)) {
          authErr = msg;
        } else {
          log("error", `error iterating stream: ${msg}`, err);
          yield { type: "error", message: `LLM stream error: ${msg}` };
          return;
        }
      }

      if (authErr) {
        authRetried = true;
        log("warn", `Copilot auth rejected (${authErr}); refreshing token and retrying`);
        invalidateCopilotToken();
        try {
          apiKey = await apiKeyFor(model, true);
        } catch (err) {
          yield { type: "error", message: `Copilot auth failed: ${err instanceof Error ? err.message : String(err)}` };
          return;
        }
        continue streamAttempt;
      }

      // Still holding at the end: the whole reply was a candidate. Decided once the full message is in, below.
      heldTextThisRound = holding ? heldText : null;
      break;
    }

    try {
      assistantMessage = await s!.result();
    } catch (err) {
      if (cancelled()) {
        finishCancelled();
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      log("error", `s.result() threw: ${msg}`);
      yield { type: "error", message: `LLM result error: ${msg}` };
      return;
    }

    // A reply that is only a tool call written out as text becomes the real call; any other held text is shown now.
    if (heldTextThisRound !== null) {
      const offered = new Set((context.tools ?? []).map((t) => t.name));
      const hasRealCalls = assistantMessage.content.some((b) => b.type === "toolCall");
      // PII mode: the held text was restored as text (values put back whatever the tool), so it is read from its
      // masked form: each call's arguments are then tokens, restored by `executeTool` only for a tool that runs here,
      // and a value can't break the JSON. A no-op outside PII mode.
      const written = hasRealCalls ? null : parseWrittenToolCalls(piiMasked(heldTextThisRound), offered);
      if (written) {
        log("warn", `model wrote ${written.length} tool call(s) as text (${written.map((c) => c.name).join(", ")}); running them as calls`);
        assistantMessage = {
          ...assistantMessage,
          content: [...assistantMessage.content.filter((b) => b.type !== "text"), ...toToolCalls(written, `textcall_${Date.now().toString(36)}`)],
          stopReason: "toolUse",
        };
      } else if (heldTextThisRound) {
        yield { type: "token", content: heldTextThisRound };
      }
    }

    // Emit usage stats for this iteration
    const inputTok = assistantMessage.usage.input;
    const outputTok = assistantMessage.usage.output;
    const contextPct = Math.round((inputTok / model.contextWindow) * 100);
    log("info", `usage: input=${inputTok} output=${outputTok} context=${contextPct}%`);
    usageStore.record({
      kind: "llm",
      ts: Date.now(),
      sessionId,
      provider: model.provider,
      model: model.id,
      inputTokens: inputTok,
      outputTokens: outputTok,
      contextPct,
      contextWindow: model.contextWindow,
    });
    yield {
      type: "usage",
      input_tokens: inputTok,
      output_tokens: outputTok,
      context_pct: contextPct,
      model: model.id,
      provider: model.provider,
      // null when the model has no entry in the pricing table; local Ollama models default to free.
      cost_usd: estimateCost(model.id, inputTok, outputTok) ?? (model.provider === "ollama" ? 0 : null),
      ...(effort.effort ? { effort: effort.effort } : {}),
    };

    context.messages.push(assistantMessage);
    if (cancelled()) {
      finishCancelled();
      return;
    }

    // Summarize context if approaching the window limit
    let compaction: Awaited<ReturnType<typeof compactMessages>>;
    try {
      compaction = yield* drainWhile(keyFor(compactionModel).then((key) => compactMessages(
        context.messages,
        model.contextWindow,
        assistantMessage!.usage.input,
        compactionModel,
        key
      )));
    } catch (err) {
      if (cancelled()) {
        finishCancelled();
        return;
      }
      throw err;
    }
    const { messages: compacted, compacted: didCompact } = compaction;
    if (didCompact) {
      log("warn", `context summarized: ${context.messages.length} → ${compacted.length} messages`);
      context.messages = compacted;
    }

    // Check for tool calls
    const toolCalls = assistantMessage.content.filter(
      (b) => b.type === "toolCall"
    );

    log("info", `assistant responded — ${toolCalls.length} tool call(s), stopReason=${assistantMessage.stopReason}`);

    if (assistantMessage.stopReason !== "toolUse") {
      // The agent answered while subagent findings were still out: wait for them and give them to it, so the
      // answer accounts for them. A new user turn, not a tool result: under the Claude harness a note inside
      // a tool result reads as an injection, a turn after a finished reply doesn't.
      if (pool.outstanding() && iteration < MAX_ITERATIONS) {
        log("info", "reply finished with subagent findings outstanding; waiting for them");
        try {
          yield* drainWhile(pool.wait(null, "all", MAX_WAIT_MS));
        } catch {
          if (cancelled()) {
            finishCancelled();
            return;
          }
        }
        pool.cancelAll("Stopped: it was still running when the agent finished.");
        yield* subagentEvents();
        context.messages.push({ role: "user", content: `${SUBAGENT_FINDINGS_NOTE}\n\n${pool.collect(null)}`, timestamp: Date.now() });
        continue;
      }
      // /goal (agent/goal.ts): a separate, cheap model call checks the goal against this run; not met, the agent
      // gets another round with the reason, up to the cap. Like the subagent findings, as a new user turn.
      const goal = goals.active(sessionId);
      if (goal) {
        // PII mode: masked here, because the checker's prompt keeps only the start and end of a long reply.
        const reply = piiMasked(assistantMessage.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim());
        let check: Awaited<ReturnType<typeof checkGoal>> = null;
        try {
          check = yield* drainWhile(keyFor(labelModel).then((key) => checkGoal({ condition: goal.condition, reply, steps: runSteps }, labelModel, key, signal)));
        } catch {
          if (cancelled()) {
            finishCancelled();
            return;
          }
        }
        const update = (patch: Partial<GoalState>): GoalState => goals.set(sessionId, { ...goal, ...patch });
        if (!check) {
          yield { type: "goal", goal: update({ status: "stopped", lastReason: "Rye couldn't check it: the checking model didn't answer." }) };
        } else if (check.met) {
          log("info", `goal met after ${goal.rounds} extra round(s): ${check.reason}`);
          yield { type: "goal", goal: update({ status: "met", lastReason: check.reason }) };
        } else if (check.impossible) {
          log("info", `goal can't be met: ${check.reason}`);
          yield { type: "goal", goal: update({ status: "stopped", lastReason: `Can't be met as stated: ${check.reason}` }) };
        } else if (goal.rounds >= goal.maxRounds) {
          yield { type: "goal", goal: update({ status: "stopped", lastReason: `Not met after ${goal.rounds} extra rounds: ${check.reason}` }) };
        } else if (iteration >= MAX_ITERATIONS) {
          // Out of rounds for this run: pause (Continue picks it up; the goal stays active).
          yield { type: "goal", goal: update({ lastReason: check.reason }) };
          break;
        } else {
          log("info", `goal not met (round ${goal.rounds + 1}/${goal.maxRounds}): ${check.reason}`);
          yield { type: "goal", goal: update({ rounds: goal.rounds + 1, lastReason: check.reason }) };
          context.messages.push({
            role: "user",
            content: `[System] Your goal isn't met yet: ${check.reason}\nKeep working toward it: ${goal.condition}`,
            timestamp: Date.now(),
          });
          continue;
        }
      }
      // Model finished — no more tool calls
      finished = true;
      break;
    }

    // Execute each tool call and push results back into context
    for (const block of toolCalls) {
      if (block.type !== "toolCall") continue;
      if (cancelled()) {
        finishCancelled();
        return;
      }
      log("info", `executing tool: ${block.name}`, piiLogged(block.arguments));

      // Guard: if the model calls the same tool with semantically identical args anywhere
      // in this session's run, inject a recovery prompt so the agent self-corrects.
      // Strip cosmetic-only args (e.g. context_lines) so bumping a display parameter
      // can't bypass the check.
      const COSMETIC_ARGS = new Set(["context_lines", "max_results", "limit", "offset"]);
      const normaliseArgs = (args: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(args).filter(([k]) => !COSMETIC_ARGS.has(k)));
      const thisSig = `${block.name}:${JSON.stringify(normaliseArgs(block.arguments as Record<string, unknown>))}`;
      // Collecting subagent findings gives something new each time, so it is never a duplicate.
      if (calledToolSigs.has(thisSig) && block.name !== SUBAGENT_RESULTS_TOOL) {
        const earlier = largeResults.get(thisSig);
        const notice = earlier !== undefined
          ? `[Duplicate call] You already called ${block.name} with these arguments in this investigation; its full earlier result is repeated below (no new data). Don't call it again with the same arguments.\n\n${earlier}`
          : `[Duplicate call] You already called ${block.name} with these arguments earlier in this investigation and received a result. Repeating it will return the same data. Do not call this tool again with the same search — instead, reason from the results you already have, or try a meaningfully different query.`;
        log("warn", `dedup guard triggered for ${block.name} (seen earlier in run) — injecting recovery prompt`);
        yield { type: "tool_start", name: block.name, args: piiShown(block.arguments as Record<string, unknown>) };
        yield { type: "tool_result", name: block.name, content: notice };
        context.messages.push({
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: notice }],
          isError: earlier === undefined,
          timestamp: Date.now(),
        });
        continue;
      }
      calledToolSigs.add(thisSig);

      // PII mode: the user's view shows values, also for a tool that itself is given tokens (piiShown; a no-op otherwise).
      yield { type: "tool_start", name: block.name, args: piiShown(block.arguments as Record<string, unknown>) };

      if (block.name === LOAD_TOOLS_TOOL_NAME) {
        const requested = (block.arguments as { groups?: unknown }).groups;
        const { enabled, unknown } = resolveGroupNames(toolGroups, Array.isArray(requested) ? requested.map(String) : []);
        enableGroups(enabled);
        const loaded = enabled.map((id) => `${id}: ${toolGroups.find((g) => g.id === id)!.tools.map((t) => t.name).join(", ")}`);
        const resultText = [
          ...(enabled.length === 0 ? ["Error: no valid tool group given."] : []),
          ...(loaded.length > 0 ? [`Enabled for the rest of this conversation (callable from your next step):\n${loaded.join("\n")}`] : []),
          ...(unknown.length > 0 ? [`Unknown group(s): ${unknown.join(", ")}. Available: ${optionalGroups.map((g) => g.id).join(", ")}.`] : []),
        ].join("\n");
        yield { type: "tool_result", name: block.name, content: resultText };
        context.messages.push({
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: resultText }],
          isError: enabled.length === 0,
          timestamp: Date.now(),
        });
        iterTools.push({ name: block.name, args: piiMasked(block.arguments as Record<string, unknown>), result: piiMasked(resultText).slice(0, 200) });
        continue;
      }

      // Fail open: a call to a tool whose group isn't loaded still runs, and loads the group.
      const calledGroup = groupOfTool(toolGroups, block.name);
      if (calledGroup) enableGroups([calledGroup]);

      // Adding an MCP server changes executable/network configuration. The
      // model may only propose it; the next user response performs the write.
      if (block.name === ADD_MCP_SERVER_TOOL_NAME) {
        const prepared = prepareMcpServerAddition(
          sessionId,
          block.arguments as unknown as Parameters<typeof prepareMcpServerAddition>[1]
        );
        if (!prepared.ok) {
          const notice = `MCP server proposal rejected: ${prepared.error}`;
          yield { type: "tool_result", name: block.name, content: notice };
          context.messages.push({
            role: "toolResult",
            toolCallId: block.id,
            toolName: block.name,
            content: [{ type: "text", text: notice }],
            isError: true,
            timestamp: Date.now(),
          });
          continue;
        }

        const placeholderText = "[Awaiting user approval to add the MCP server]";
        context.messages.push({
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: placeholderText }],
          isError: false,
          timestamp: Date.now(),
        });
        persist();
        yield { type: "tool_result", name: block.name, content: placeholderText };
        yield {
          type: "prompt",
          prompt_id: crypto.randomUUID(),
          prompt_type: "choice",
          question: prepared.question,
          options: [CONFIRM_ADD_MCP_SERVER, CANCEL_ADD_MCP_SERVER],
        };
        yield { type: "done", session_id: sessionId };
        return;
      }

      // Starting a code session always asks first (docs/design/code-sessions.md §4.3): the model only
      // proposes, and the user's next message (Start / Cancel) decides.
      if (block.name === START_CODE_SESSION_TOOL_NAME) {
        const prepared = prepareCodeSessionStart(sessionId, block.arguments as Record<string, unknown>);
        if (!prepared.ok) {
          const notice = `Code session not proposed: ${prepared.error}`;
          yield { type: "tool_result", name: block.name, content: notice };
          context.messages.push({
            role: "toolResult",
            toolCallId: block.id,
            toolName: block.name,
            content: [{ type: "text", text: notice }],
            isError: true,
            timestamp: Date.now(),
          });
          continue;
        }
        const placeholderText = "[Awaiting the user's approval to start the code session]";
        context.messages.push({
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: placeholderText }],
          isError: false,
          timestamp: Date.now(),
        });
        persist();
        yield { type: "tool_result", name: block.name, content: placeholderText };
        yield {
          type: "prompt",
          prompt_id: crypto.randomUUID(),
          prompt_type: "choice",
          question: prepared.question,
          options: [START_CODE_SESSION, CANCEL_CODE_SESSION],
        };
        yield { type: "done", session_id: sessionId };
        return;
      }

      // MCP tools are third-party and may have side effects, so the first use
      // in a session pauses for explicit user approval.
      if (isMcpTool(block.name) && !isApproved(sessionId, block.name)) {

        if (isDenied(sessionId, block.name)) {
          const notice = `The user denied access to ${block.name} in this session. Do not call it again — find another approach or tell the user what you need.`;
          yield { type: "tool_result", name: block.name, content: notice };
          context.messages.push({
            role: "toolResult",
            toolCallId: block.id,
            toolName: block.name,
            content: [{ type: "text", text: notice }],
            isError: true,
            timestamp: Date.now(),
          });
          continue;
        }

        setPending(sessionId, block.name);
        const placeholderText = `[Awaiting user approval to run ${block.name}]`;
        context.messages.push({
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: placeholderText }],
          isError: false,
          timestamp: Date.now(),
        });
        persist();

        log("info", `awaiting MCP approval for ${block.name} in session=${sessionId}`);
        yield { type: "tool_result", name: block.name, content: placeholderText };
        yield { type: "prompt", prompt_id: crypto.randomUUID(), prompt_type: "choice", ...mcpApprovalPrompt(sessionId, block.name, block.arguments) };
        yield { type: "done", session_id: sessionId };
        return;
      }

      // Skill scripts (skill, script, args, content) and a git fetch (git_branches_tool fetch=true: the network, and
      // writes to the repo's remote-tracking refs) run only with the user's approval of this exact run, asked every
      // time; a granted approval becomes a one-shot token passed to the tool below.
      let scriptApproval: ScriptApprovalToken | undefined;
      const oneRun = oneRunApproval(block.name, block.arguments as Record<string, unknown>, skillStore);
      if (oneRun) {
        const plan = "error" in oneRun ? undefined : oneRun;
        let notice = "error" in oneRun ? oneRun.error : undefined;
        const gate = plan && notice === undefined ? gateScriptRun(sessionId, plan.fingerprint) : undefined;
        if (plan && gate?.action === "denied") notice = plan.denied;
        if (notice !== undefined || !plan || !gate) {
          const text = notice ?? "Error: could not plan the run.";
          yield { type: "tool_result", name: block.name, content: text };
          context.messages.push({
            role: "toolResult",
            toolCallId: block.id,
            toolName: block.name,
            content: [{ type: "text", text }],
            isError: true,
            timestamp: Date.now(),
          });
          continue;
        }

        if (gate.action === "ask") {
          const placeholderText = plan.awaiting;
          context.messages.push({
            role: "toolResult",
            toolCallId: block.id,
            toolName: block.name,
            content: [{ type: "text", text: placeholderText }],
            isError: false,
            timestamp: Date.now(),
          });
          persist();
          log("info", `awaiting ${plan.what} in session=${sessionId}`);
          yield { type: "tool_result", name: block.name, content: placeholderText };
          yield {
            type: "prompt",
            prompt_id: crypto.randomUUID(),
            prompt_type: "choice",
            question: plan.question,
            options: [APPROVE_ONCE, DENY],
          };
          yield { type: "done", session_id: sessionId };
          return;
        }
        if (gate.action === "run") scriptApproval = gate.token;
      }

      // Special handling: ask_user_tool pauses the agent and waits for user input.
      // We inject the question as a tool result, persist the session, then end the stream
      // so the frontend can display the prompt UI and resume on the next user message.
      if (block.name === ASK_USER_TOOL_NAME) {
        const promptArgs = normalizeAskUserArgs(block.arguments as Record<string, unknown>);
        if ("error" in promptArgs) {
          yield { type: "tool_result", name: block.name, content: promptArgs.error };
          context.messages.push({
            role: "toolResult",
            toolCallId: block.id,
            toolName: block.name,
            content: [{ type: "text", text: promptArgs.error }],
            isError: true,
            timestamp: Date.now(),
          });
          continue;
        }
        const promptId = crypto.randomUUID();

        // Build a placeholder tool result so the session history is valid
        const placeholderText = `[User was asked: "${promptArgs.question}" — awaiting response]`;
        const toolResultMsg: Message = {
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: placeholderText }],
          isError: false,
          timestamp: Date.now(),
        };
        context.messages.push(toolResultMsg);

        // Persist session state NOW so the next runAgent call has the history
        persist();
        log("info", `ask_user_tool — pausing session=${sessionId} promptId=${promptId}`);

        yield { type: "tool_result", name: block.name, content: placeholderText };
        yield {
          type: "prompt",
          prompt_id: promptId,
          prompt_type: promptArgs.prompt_type,
          question: promptArgs.question,
          options: promptArgs.options,
          multi_select: promptArgs.multi_select,
        };
        yield { type: "done", session_id: sessionId };
        return;
      }

      // Subagents run in the background of this run (agent/subagent-pool.ts): spawning returns their ids at once,
      // and the agent collects their findings when it needs them (or is given them before it finishes, below).
      if (block.name === SPAWN_SUBAGENTS_TOOL || block.name === SUBAGENT_RESULTS_TOOL) {
        let resultText: string;
        try {
          if (block.name === SPAWN_SUBAGENTS_TOOL) {
            const tasks = ((block.arguments as { tasks?: unknown }).tasks as unknown[] | undefined ?? []).map(String).filter((t) => t.trim());
            if (tasks.length === 0) resultText = "Error: give at least one task.";
            else {
              const started = pool.spawn(tasks.slice(0, MAX_TASKS_PER_SPAWN));
              enableGroups([SUBAGENTS_GROUP]);
              log("info", `spawned ${started.length} subagent(s): ${started.map((s) => s.id).join(", ")}`);
              resultText = spawnedText(started, tasks.length > MAX_TASKS_PER_SPAWN);
            }
          } else {
            const a = block.arguments as { ids?: unknown; wait?: unknown; timeout_seconds?: unknown };
            const ids = Array.isArray(a.ids) ? a.ids.map(String) : null;
            const wait = a.wait === "any" || a.wait === "none" ? a.wait : "all";
            const seconds = typeof a.timeout_seconds === "number" ? a.timeout_seconds : 180;
            yield* drainWhile(pool.wait(ids, wait, seconds * 1000));
            resultText = pool.collect(ids);
          }
        } catch (err) {
          if (cancelled()) {
            finishCancelled();
            return;
          }
          resultText = `Subagent error: ${err instanceof Error ? err.message : String(err)}`;
          log("error", `${block.name} threw`, err);
        }
        // The call's result (which names the ids) first, then what the subagents have done so far.
        yield { type: "tool_result", name: block.name, content: resultText };
        yield* subagentEvents();

        const subagentResultMsg: Message = {
          role: "toolResult",
          toolCallId: block.id,
          toolName: block.name,
          content: [{ type: "text", text: resultText }],
          isError: false,
          timestamp: Date.now(),
        };
        context.messages.push(subagentResultMsg);
        iterTools.push({ name: block.name, args: piiMasked(block.arguments as Record<string, unknown>), result: piiMasked(resultText).slice(0, 200) });
        continue;
      }

      let resultText: string;
      let toolFailed = false;
      const toolStartedAt = Date.now();
      const envBefore = getActiveEnv();
      try {
        const timeout = new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Tool timed out after ${TOOL_TIMEOUT_MS / 1000}s`)), TOOL_TIMEOUT_MS)
        );
        // If we're in SOP-edit mode and the agent forgot to include the id, inject it.
        const toolArgs = block.arguments as Record<string, unknown>;
        if (block.name === "save_sop_tool" && sopEditId !== undefined && !toolArgs.id) {
          log("warn", `save_sop_tool called without id in SOP-edit session — injecting id=${sopEditId}`);
          toolArgs.id = sopEditId;
        }
        // Same for skill edit mode: without a name the tool would create a new skill instead of editing.
        if (block.name === "save_skill_tool" && skillEditName && !toolArgs.name) {
          log("warn", `save_skill_tool called without name in skill-edit session — injecting name=${skillEditName}`);
          toolArgs.name = skillEditName;
          delete toolArgs.id;
        }
        resultText = yield* drainWhile(Promise.race([
          executeTool(block.name, toolArgs, {
            sessionId,
            agentId: agent?.id,
            scriptApproval,
            maxResultChars: resultCharLimit(model.contextWindow),
            callId: block.id,
            asked: userMessage.slice(0, 500),
            ...(leanAgent ? { exactGroups: [...enabledGroups] } : {}),
          }),
          timeout,
        ]));
        // PII mode: a tool that reaches outside this machine was given tokens; say so with its result ("" otherwise).
        resultText += outboundToolNote(block.name, toolArgs);
        log("info", `tool ${block.name} returned ${resultText.length} chars`);
      } catch (err) {
        if (cancelled()) {
          finishCancelled();
          return;
        }
        toolFailed = true;
        // A tool given tokens may fail on them (an API refusing "<EMAILPART_…>" as an address): say why here too.
        resultText = `Tool execution error: ${err instanceof Error ? err.message : String(err)}${outboundToolNote(block.name, block.arguments)}`;
        log("error", `tool ${block.name} threw`, err);
      }

      usageStore.record({
        kind: "tool",
        ts: Date.now(),
        sessionId,
        tool: block.name,
        durationMs: Date.now() - toolStartedAt,
        isError: toolFailed,
      });

      if (isMcpTool(block.name)) consumeApproval(sessionId, block.name);

      yield { type: "tool_result", name: block.name, content: resultText };

      // Emit env_changed only when switch_env_tool actually changed this run's env
      if (block.name === "switch_env_tool" && getActiveEnv() !== envBefore) {
        const newEnvKey = getActiveEnv() ?? "default";
        const baseCfg = getEffectiveSettings();
        const newEnvEntry = newEnvKey === "default" ? null : baseCfg.environments[newEnvKey];
        yield { type: "env_changed", env_key: newEnvKey, env_name: newEnvEntry?.name ?? newEnvKey };
      }

      // Drain any SOP draft events queued by save_sop_tool
      for (const draftEv of drainPendingDraftEvents()) {
        yield draftEv;
      }

      // Looking at an attached image again: a model that can see gets the image itself with the result.
      const shownImage =
        block.name === READ_ATTACHMENT_TOOL && attachments && model.input.includes("image")
          ? attachments.store.image(String((block.arguments as { id?: unknown }).id ?? ""))
          : null;
      const toolResultMessage: Message = {
        role: "toolResult",
        toolCallId: block.id,
        toolName: block.name,
        content: [{ type: "text", text: resultText }, ...(shownImage ? [{ type: "image" as const, ...shownImage }] : [])],
        isError: false,
        timestamp: Date.now(),
      };
      context.messages.push(toolResultMessage);
      if (resultText.length > OLD_TOOL_RESULT_MAX_CHARS) largeResults.set(thisSig, resultText);
      if (/\bres_[a-z0-9]{8}\b/i.test(resultText)) enableGroups(["results"]);
      iterTools.push({ name: block.name, args: piiMasked(block.arguments as Record<string, unknown>), result: piiMasked(resultText).slice(0, 200) });
    }

    // After each round of tool results, emit an LLM-generated summary of what was done.
    if (cancelled()) {
      finishCancelled();
      return;
    }
    for (const t of iterTools) {
      const args = Object.entries(t.args).filter(([, v]) => typeof v === "string" || typeof v === "number").slice(0, 3).map(([k, v]) => `${k}=${String(v).replace(/\s+/g, " ").slice(0, 120)}`).join(", ");
      runSteps.push(`- ${t.name}(${args}) → ${t.result.replace(/\s+/g, " ").slice(0, 160)}`);
    }
    if (iterTools.length > 0) {
      let summary: string | null = null;
      try {
        summary = yield* drainWhile(keyFor(labelModel).then((key) => summarizeIteration(iterTools, labelModel, key)));
      } catch {
        if (cancelled()) {
          finishCancelled();
          return;
        }
      }
      if (summary) yield { type: "iter_summary", content: summary };
    }

    // After each round of tool results, inject a synthesis check so the model
    // re-evaluates what it has before deciding whether to call more tools.
    // Not under the Claude harness: Claude runs its own tool loop, and a user message after tool results
    // travels inside the last tool result there ("The user replied: [System] …", harness/claude-sdk.ts), where
    // the model rightly reads it as a prompt injection. The benchmark caught Opus stopping on exactly that.
    if (model.provider !== "claude") {
      context.messages.push({
        role: "user",
        content: `[System] You have completed iteration ${iteration} of tool use. Review ALL results above carefully.\n- If you have enough information to answer the user's question, do so now — do NOT call more tools.\n- If you genuinely need more information, state in one sentence exactly what is missing and why the above results don't cover it, then make at most ONE targeted follow-up tool call with a query you have NOT already tried.`,
        timestamp: Date.now(),
      });
    }
  }

  // Persist updated message history (include the original user message + all turns)
  persist();
  log("info", `session=${sessionId} complete after ${iteration} iteration(s)`);

  // A reply that ends on the last allowed round is finished, not paused.
  if (!finished) {
    yield { type: "pause", message: toolLimitMessage(MAX_ITERATIONS), rounds: MAX_ITERATIONS };
  }

  yield { type: "done", session_id: sessionId };
}
