/**
 * Tools index — aggregates all tool definitions and provides the executeTool dispatcher.
 * Imported by agent/loop.ts.
 */

import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import { codeSearchTools, listRepos, codeSearch, symbolSearch, stackTraceTool, logToSource, fileSearch, readCode } from "./code-search.js";
import { awsTools, cloudwatchSearch, cloudwatchListLogGroups, rdsListInstances, ecsListClusters, ecsListServices, ecsDescribeService, ecsListTasks, ec2ListInstances, albListLoadBalancers, albTargetHealth, s3ListBuckets, s3ListObjects, s3ReadObject } from "./aws.js";
import {
  FIND_TABLES_TOOL,
  SQL_LIST_DATABASES_TOOL,
  SQL_QUERY_TOOL,
  SQL_SCHEMA_TOOL,
  findTables,
  legacyMysqlConnection,
  sqlListDatabases,
  sqlQuery,
  sqlSchema,
  sqlTools,
} from "./sql.js";
import { knowledgeMap } from "../relations/attach.js";

/** What the knowledge map keeps with a recorded query: whose call it was and what the user had asked. */
const callInfo = (context: ToolExecutionContext) => ({ sessionId: context.sessionId, callId: context.callId, asked: context.asked });
import { jiraTools, jiraTicket } from "./jira.js";
import { gitTools, gitLog, gitBlame, gitBranches, checkoutNoteFor, GIT_BRANCHES_TOOL_NAME } from "./git.js";
import { memoryTools, rememberFact, forgetFact, listMemories } from "./memory.js";
import { knowledgeTools, searchKnowledge, getKnowledge, saveKnowledge, deleteKnowledge } from "./knowledge.js";
import { agentTools, listAgentsTool, readAgentTool, saveAgentTool } from "./agents.js";
import { runTaskTool, taskTools } from "./tasks.js";
import { biteTools, runBiteTool } from "./bites.js";
import { boardTools } from "./boards.js";
import { runBoardTool } from "../boards/agent.js";
import { SPAWN_SUBAGENTS_TOOL, SUBAGENT_RESULTS_TOOL, subagentTools, subagentsUnavailable } from "./subagent.js";
import { readAgentSettings } from "../agents/settings.js";

const SUBAGENT_TOOL_NAMES = new Set(subagentTools.map((t) => t.name));
import { askUserTools, ASK_USER_TOOL_NAME, askUserFallback } from "./ask-user.js";
import {
  customToolManagerTools,
  proposeTool,
  installTool,
  listCustomTools,
  deleteCustomTool,
  isCustomTool,
  executeCustomTool,
  getCustomToolDefs,
} from "./custom.js";
import type { MemoryStore } from "../memory/store.js";
import type { KnowledgeStore } from "../knowledge/store.js";
import type { AgentStore } from "../agents/store.js";
import type { SOPStore } from "../sop/store.js";
import type { SkillStore } from "../skill/store.js";
import { upsertPricing, readPricing } from "../usage/pricing.js";
import { queryResult, aggregateResult } from "../results/query.js";
import { saveTextResult } from "../results/store.js";
import { capToolResult, DEFAULT_RESULT_CHARS } from "../agent/tool-output.js";
import type { Filter, Sort, AggregateOp } from "../results/query.js";
import { getMcpToolDefs, isMcpTool, callMcpTool } from "../mcp/client.js";
import { ADD_MCP_SERVER_TOOL_NAME, mcpManagerTools } from "./mcp-manager.js";
import { getSettings, getActiveEnv } from "../config.js";
import { getRunContext } from "../run-context.js";
import { currentPiiScope, piiToolArgs } from "../pii/service.js";
import { skillTools, loadSkill, saveSkill, readSkillFile } from "./skills.js";
import { artifactTools, writeArtifact, readArtifact, WRITE_ARTIFACT_TOOL_NAME, READ_ARTIFACT_TOOL_NAME } from "./artifacts.js";
import { guideTools, readGuide, GUIDE_TOOL_NAME } from "./guides.js";
import { RUN_SKILL_SCRIPT_TOOL_NAME, runSkillScriptTool } from "../skill/runner.js";
import type { ScriptApprovalToken } from "../skill/script-approval.js";
import { readUserProfile, userTimeZone } from "../profile/store.js";
import { chatTools, LEGACY_SEARCH_CHATS_TOOL, readChatForAgent, searchChatsForAgent, type SearchChatsArgs } from "./chats.js";
import { historyTools, historySearch, historyRead, historyQuery, HISTORY_TOOL_NAMES } from "./history.js";

const HISTORY_TOOL_SET: ReadonlySet<string> = new Set(HISTORY_TOOL_NAMES);
import { setHistoryChatInfo } from "../history/log.js";
import type { ChatStore } from "../chat/store.js";
import { attachmentTools, readAttachmentForAgent } from "./attachments.js";
import { CODE_TOOL_NAMES, START_CODE_SESSION_TOOL_NAME, codeSessionStatusForAgent, codeTools, codeToolsEnabled } from "./code.js";
import type { AttachmentStore } from "../chat/attachments.js";

let _attachmentStore: AttachmentStore | undefined;
export function setAttachmentStore(store: AttachmentStore) {
  _attachmentStore = store;
}

let _chatStore: ChatStore | undefined;
export function setChatStore(store: ChatStore) {
  _chatStore = store;
  // The investigation log names each session by its chat's title.
  setHistoryChatInfo((sessionId) => {
    const chat = store.getBySession(sessionId);
    return chat ? { chatId: chat.id, title: chat.title } : null;
  });
}

let _memoryStore: MemoryStore | undefined;
let _knowledgeStore: KnowledgeStore | undefined;
let _agentStore: AgentStore | undefined;
let _sopStore: SOPStore | undefined;
let _skillStore: SkillStore | undefined;

// Only the SOP editor sheet can render a draft diff, so direct chat applies edits immediately.
export function setSopDraftMode(enabled: boolean) {
  const ctx = getRunContext();
  if (ctx) ctx.sopDraftMode = enabled;
}

export function setMemoryStore(store: MemoryStore) {
  _memoryStore = store;
}

export function setKnowledgeStore(store: KnowledgeStore) {
  _knowledgeStore = store;
}

export function setAgentStore(store: AgentStore) {
  _agentStore = store;
}

export function setSopStore(store: SOPStore) {
  _sopStore = store;
}

export function setSkillStore(store: SkillStore) {
  _skillStore = store;
}

// ---------------------------------------------------------------------------
// Simple TTL cache for idempotent tool calls
// ---------------------------------------------------------------------------

interface CacheEntry { result: string; expiresAt: number; }
const toolCache = new Map<string, CacheEntry>();

// Tools that are safe to cache and their TTL in ms
const CACHE_TTL: Record<string, number> = {
  sql_schema_tool: 24 * 60 * 60 * 1000,  // 24 hr — schema is stable between deploys
  mysql_schema_tool: 24 * 60 * 60 * 1000,
  sql_list_databases_tool: 10 * 60 * 1000,  // 10 min — also lists the configured connections, which change with config
  list_repos_tool:    7 * 24 * 60 * 60 * 1000,  // 7 days — static config
};

function cacheKey(name: string, args: Record<string, unknown>): string {
  // Cached results (e.g. MySQL schema) differ per environment.
  return `${getActiveEnv() ?? "default"}:${name}:${JSON.stringify(args)}`;
}

function cacheGet(name: string, args: Record<string, unknown>): string | undefined {
  const entry = toolCache.get(cacheKey(name, args));
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) { toolCache.delete(cacheKey(name, args)); return undefined; }
  return entry.result;
}

function cacheSet(name: string, args: Record<string, unknown>, result: string, ttlMs: number) {
  toolCache.set(cacheKey(name, args), { result, expiresAt: Date.now() + ttlMs });
}

// ---------------------------------------------------------------------------
// All tools
// ---------------------------------------------------------------------------

// Static tools (always present)
const STATIC_TOOLS: Tool[] = [
  ...codeSearchTools,
  ...awsTools,
  ...sqlTools,
  ...jiraTools,
  ...gitTools,
  ...memoryTools,
  ...knowledgeTools,
  ...agentTools,
  ...taskTools,
  ...biteTools,
  ...boardTools,
  ...subagentTools,
  ...askUserTools,
  ...customToolManagerTools,
  ...mcpManagerTools,
  ...skillTools,
  ...artifactTools,
  ...guideTools,
  ...chatTools,
  ...historyTools,
  ...attachmentTools,
  ...codeTools,
  {
    name: "save_sop_tool",
    description:
      "Save or update a Standard Operating Procedure (SOP) in the knowledge base. " +
      "If editing an existing SOP, you MUST pass the 'id' field so the existing record is updated instead of creating a duplicate. " +
      "Provide a concise title, a one-sentence description, and the full content in Markdown.",
    parameters: Type.Object({
      title: Type.String({ description: "Short descriptive title for the SOP." }),
      description: Type.String({ description: "One-sentence summary of when to use this SOP." }),
      content: Type.String({ description: "Full SOP content in Markdown, including steps, commands, and notes." }),
      id: Type.Optional(Type.Number({ description: "Existing SOP id to update. Omit when creating a brand-new SOP." })),
    }),
  },
  {
    name: "result_query_tool",
    description:
      "Filter, sort, select columns from, or page through a stored result set without loading it into context. " +
      "Large tool output (big SQL results, log dumps, search hits) is stored server-side and referenced by a result id like 'res_a1b2c3d4'. " +
      "Use this whenever the user wants to SEE records — 'show me', 'list them', 'which ones', 'what are they'. " +
      "Request a sensible page (10–50 rows) rather than everything.",
    parameters: Type.Object({
      result_id: Type.String({ description: "The stored result id, e.g. 'res_a1b2c3d4'." }),
      columns: Type.Optional(Type.Array(Type.String(), { description: "Subset of columns to return. Omit for all." })),
      filters: Type.Optional(
        Type.Array(
          Type.Object({
            column: Type.String(),
            op: Type.String({ description: "eq, ne, gt, gte, lt, lte, contains, not_contains, is_null, not_null" }),
            value: Type.Optional(Type.String()),
          }),
          { description: "Filters combined with AND." }
        )
      ),
      sort: Type.Optional(
        Type.Object({
          column: Type.String(),
          direction: Type.Optional(Type.String({ description: "asc or desc" })),
        })
      ),
      offset: Type.Optional(Type.Number({ description: "Rows to skip. Default 0." })),
      limit: Type.Optional(Type.Number({ description: "Max rows to return. Default 20, max 200." })),
    }),
  },
  {
    name: "result_aggregate_tool",
    description:
      "Compute an aggregate over a stored result set server-side, optionally grouped. " +
      "Use ONLY for genuinely quantitative questions — 'how many', 'total', 'average', 'breakdown by X'. " +
      "If the user asked to see the actual records, use result_query_tool instead; a count is not an answer to 'show me'.",
    parameters: Type.Object({
      result_id: Type.String({ description: "The stored result id, e.g. 'res_a1b2c3d4'." }),
      op: Type.String({ description: "count, sum, avg, min or max." }),
      column: Type.Optional(Type.String({ description: "Column to aggregate. Required for everything except count." })),
      group_by: Type.Optional(Type.String({ description: "Column to group by." })),
      filters: Type.Optional(
        Type.Array(
          Type.Object({
            column: Type.String(),
            op: Type.String(),
            value: Type.Optional(Type.String()),
          })
        )
      ),
      limit: Type.Optional(Type.Number({ description: "Max groups to return. Default 50." })),
    }),
  },
  {
    name: "set_model_pricing_tool",
    description:
      "Populate the model pricing table used for cost estimates on the Usage page (Settings → Usage, where the user can also edit it). " +
      "Use this when the user pastes a pricing page, table, or any unstructured text containing model prices — " +
      "parse it yourself and pass normalised entries. Prices MUST be converted to USD per MILLION tokens " +
      "(e.g. $3 per 1M input = 3; $0.003 per 1K input = 3). Existing models are overwritten.",
    parameters: Type.Object({
      entries: Type.Array(
        Type.Object({
          model: Type.String({ description: "Model id as it appears in the model picker, e.g. 'claude-sonnet-4.5'." }),
          input_per_mtok: Type.Number({ description: "USD per 1,000,000 input tokens." }),
          output_per_mtok: Type.Number({ description: "USD per 1,000,000 output tokens." }),
          source: Type.Optional(Type.String({ description: "Where the price came from, e.g. a URL or 'Anthropic pricing page'." })),
        }),
        { description: "One entry per model." }
      ),
    }),
  },
  {
    name: "get_model_pricing_tool",
    description: "Show the current model pricing table used for cost estimates.",
    parameters: Type.Object({}),
  },
  {
    name: "load_sop_tool",
    description:
      "Load the full Markdown content of a saved SOP by its id. " +
      "The available SOPs (id + title + description) are listed in the system prompt under 'Available SOPs'. " +
      "Call this when a user's problem matches an SOP so you can follow its steps.",
    parameters: Type.Object({
      id: Type.Number({ description: "The id of the SOP to load (from the Available SOPs index)." }),
    }),
  },
  {
    name: "search_sops_tool",
    description:
      "Search the SOP knowledge base by topic and get back matching SOPs with their ids and summaries. " +
      "Use this when the conversation moves to a new problem and you want to check whether a runbook exists for it.",
    parameters: Type.Object({
      query: Type.String({ description: "What to search for, e.g. 'payment service timeouts'." }),
      limit: Type.Optional(Type.Number({ description: "Maximum number of SOPs to return. Defaults to 5." })),
    }),
  },
  {
    name: "switch_env_tool",
    description:
      "Switch the environment for this chat only. All connector tools (MySQL, AWS, Jira, Git) in this chat will immediately use the new environment's connection settings. " +
      "Use this only when the user asks to check a different environment (e.g. 'switch to prod', 'look at QA'); never call it for the environment that is already active. " +
      "After switching, confirm to the user which environment is now active. " +
      "Use 'default' to revert to the base configuration.",
    parameters: Type.Object({
      env_name: Type.String({
        description: "Environment key to activate (e.g. 'qa', 'prod') or 'default' to revert to base config. " +
          "The available environments are listed in the system prompt.",
      }),
    }),
  },
];

// Returns all tools including currently-active custom tools.
// Called by the agent loop on each run so newly-installed tools are visible.
export function getTools(): Tool[] {
  // The code-session tools exist only while [code] allows a repo, so nothing changes for anyone else.
  const code = codeToolsEnabled();
  // Subagents are a setting (Settings → Agents): off, the tools aren't offered at all.
  const subagents = readAgentSettings().subagents;
  // The investigation log can be switched off ([context] investigation_log), e.g. to compare without it.
  const history = getSettings().context.investigation_log;
  // find_tables_tool searches the knowledge map's catalog: only offered while the map is on.
  const map = knowledgeMap() !== null;
  const filtered =
    code && subagents && history && map
      ? STATIC_TOOLS
      : STATIC_TOOLS.filter(
          (t) =>
            (code || !CODE_TOOL_NAMES.has(t.name)) &&
            (subagents || !SUBAGENT_TOOL_NAMES.has(t.name)) &&
            (history || !HISTORY_TOOL_SET.has(t.name)) &&
            (map || t.name !== FIND_TABLES_TOOL),
        );
  // [context] chat_list off: search_chats_tool as it was (a query required, no listing or filters).
  const builtIn = getSettings().context.chat_list ? filtered : filtered.map((t) => (t.name === LEGACY_SEARCH_CHATS_TOOL.name ? LEGACY_SEARCH_CHATS_TOOL : t));
  return [...builtIn, ...getCustomToolDefs(), ...getMcpToolDefs()];
}

// Keep TOOLS as a compat alias for code that reads it statically (e.g. subagent.ts)
export const TOOLS: Tool[] = STATIC_TOOLS;

// ---------------------------------------------------------------------------
// Pending SOP draft queue
// When save_sop_tool is called with an id, we don't immediately persist — instead
// we queue a draft event so the UI can show a diff and let the user approve.
// ---------------------------------------------------------------------------

export interface SopDraftEvent {
  type: "sop_draft";
  sop_id: number;
  title: string;
  proposed_content: string;
  original_content: string;
}

export interface ToolExecutionContext {
  sessionId?: string;
  /** The custom agent this turn runs as, if one does: who a task tool's changes are logged under. */
  agentId?: string;
  /** Minted by the agent loop from a user approval; run_skill_script_tool and git_branches_tool's fetch refuse without it. */
  scriptApproval?: ScriptApprovalToken;
  /** How many characters one result may take (agent/tool-output.ts `resultCharLimit` for the model in use). */
  maxResultChars?: number;
  /** The tool call's id, so what is learned from it can point back to it in the investigation log. */
  callId?: string;
  /** The user's message this turn, kept with the tables a query read (the knowledge map). */
  asked?: string;
  /**
   * A low-context agent's fixed tool groups (set by the loop only for one). The loop runs a call to a tool whose
   * group isn't loaded ("fail open"); a tool that must not run for an agent not given its group checks this
   * (the bite tools: `runBiteTool`).
   */
  exactGroups?: readonly string[];
}

/**
 * Tools whose output is never shortened here: they already return one requested part of something stored
 * (a page of a result, a file read back to revise, an attachment's range, a skill's instructions), so cutting
 * that and storing it again would only add a step.
 */
const NEVER_SHORTENED = new Set([
  "result_query_tool",
  "result_aggregate_tool",
  READ_ARTIFACT_TOOL_NAME,
  "read_attachment_tool",
  "load_skill_tool",
  "read_skill_file_tool",
  // A guide is instructions: half of one is worse than none.
  GUIDE_TOOL_NAME,
]);

/**
 * A tool's output as the model gets it: whole when it fits the model's room for one result, else its beginning
 * and end around a note naming the missing lines, with the whole output kept as a stored text result the result
 * tools can page and search (agent/tool-output.ts). Any tool, MCP and custom ones included. Kept only for a
 * real chat (a session id), so nothing is written for a tool run outside one.
 */
function fitResult(name: string, args: Record<string, unknown>, result: string, context: ToolExecutionContext): string {
  if (NEVER_SHORTENED.has(name)) return result;
  const sessionId = context.sessionId;
  const max = context.maxResultChars ?? DEFAULT_RESULT_CHARS;
  const store = sessionId ? (text: string) => saveTextResult(name, JSON.stringify(args), text, sessionId).id : undefined;
  // PII mode: an output too long to show whole is masked before it is cut, so the cut never falls inside a value
  // (a piece of one would reach the model unrecognised), and the values are put back in what the user sees and in
  // the stored whole. Outside PII mode, and for output that fits, this is the plain call.
  const pii = result.length > max ? currentPiiScope() : null;
  if (pii) return pii.restore(capToolResult(pii.tokenize(result), max, store ? (text) => store(pii.restore(text)) : undefined));
  return capToolResult(result, max, store);
}

/** Drain and return all pending draft events (called by agent loop after each tool call). */
export function drainPendingDraftEvents(): SopDraftEvent[] {
  return getRunContext()?.pendingDraftEvents.splice(0) ?? [];
}

/** Pending drafts keyed by sop_id — used by the approve endpoint. */
const _pendingDrafts = new Map<number, { title: string; description?: string; content: string }>();

export function getPendingDraft(sopId: number) {
  return _pendingDrafts.get(sopId) ?? null;
}

export function clearPendingDraft(sopId: number) {
  _pendingDrafts.delete(sopId);
}

// ---------------------------------------------------------------------------
// Dispatcher — maps tool name → implementation function
// ---------------------------------------------------------------------------

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  context: ToolExecutionContext = {},
): Promise<string> {
  // PII mode: a tool that runs here gets real values, whatever path the call came by (pii/service.ts). No-op otherwise.
  args = piiToolArgs(name, args);
  const ttl = CACHE_TTL[name];
  if (ttl !== undefined) {
    const cached = cacheGet(name, args);
    if (cached !== undefined) return fitResult(name, args, cached, context);
  }

  let result: string;
  switch (name) {
    // Code search
    case "list_repos_tool":
      result = await listRepos();
      break;
    case "code_search_tool":
      result = await codeSearch(args as Parameters<typeof codeSearch>[0]);
      break;
    case "symbol_search_tool":
      result = await symbolSearch(args as Parameters<typeof symbolSearch>[0]);
      break;
    case "stack_trace_tool":
      result = await stackTraceTool(args as Parameters<typeof stackTraceTool>[0]);
      break;
    case "log_to_source_tool":
      result = await logToSource(args as Parameters<typeof logToSource>[0]);
      break;
    case "file_search_tool":
      result = fileSearch(args as Parameters<typeof fileSearch>[0]);
      break;
    case "read_code_tool":
      result = readCode(args as Parameters<typeof readCode>[0]);
      break;
    // AWS
    case "cloudwatch_list_log_groups_tool":
      result = await cloudwatchListLogGroups(args as Parameters<typeof cloudwatchListLogGroups>[0]);
      break;
    case "cloudwatch_search_tool":
      result = await cloudwatchSearch(args as Parameters<typeof cloudwatchSearch>[0]);
      break;
    case "rds_list_instances_tool":
      result = await rdsListInstances(args as Parameters<typeof rdsListInstances>[0]);
      break;
    case "ecs_list_clusters_tool":
      result = await ecsListClusters(args as Parameters<typeof ecsListClusters>[0]);
      break;
    case "ecs_list_services_tool":
      result = await ecsListServices(args as Parameters<typeof ecsListServices>[0]);
      break;
    case "ecs_describe_service_tool":
      result = await ecsDescribeService(args as Parameters<typeof ecsDescribeService>[0]);
      break;
    case "ecs_list_tasks_tool":
      result = await ecsListTasks(args as Parameters<typeof ecsListTasks>[0]);
      break;
    case "ec2_list_instances_tool":
      result = await ec2ListInstances(args as Parameters<typeof ec2ListInstances>[0]);
      break;
    case "alb_list_load_balancers_tool":
      result = await albListLoadBalancers(args as Parameters<typeof albListLoadBalancers>[0]);
      break;
    case "alb_target_health_tool":
      result = await albTargetHealth(args as Parameters<typeof albTargetHealth>[0]);
      break;
    case "s3_list_buckets_tool":
      result = await s3ListBuckets(args as Parameters<typeof s3ListBuckets>[0]);
      break;
    case "s3_list_objects_tool":
      result = await s3ListObjects(args as Parameters<typeof s3ListObjects>[0]);
      break;
    case "s3_read_object_tool":
      result = await s3ReadObject(args as Parameters<typeof s3ReadObject>[0]);
      break;

    // SQL databases (MySQL and PostgreSQL)
    case SQL_QUERY_TOOL:
      result = await sqlQuery(args as Parameters<typeof sqlQuery>[0], context.sessionId, undefined, undefined, callInfo(context));
      break;
    case SQL_SCHEMA_TOOL:
      result = await sqlSchema(args as Parameters<typeof sqlSchema>[0], undefined, callInfo(context));
      break;
    case FIND_TABLES_TOOL:
      result = await findTables(args as Parameters<typeof findTables>[0], undefined, callInfo(context));
      break;
    case SQL_LIST_DATABASES_TOOL:
      result = await sqlListDatabases(args as Parameters<typeof sqlListDatabases>[0]);
      break;
    // The old MySQL-only names, no longer offered to the model but still answered
    // for saved SOPs and skills that name them. They mean the MySQL connection.
    case "mysql_query_tool":
      result = await sqlQuery({ ...(args as Parameters<typeof sqlQuery>[0]), connection: legacyMysqlConnection() }, context.sessionId, undefined, name);
      break;
    case "mysql_schema_tool":
      result = await sqlSchema({ ...(args as Parameters<typeof sqlSchema>[0]), connection: legacyMysqlConnection() });
      break;
    case "mysql_list_databases_tool":
      result = await sqlListDatabases({ connection: legacyMysqlConnection() });
      break;

    // Jira
    case "jira_ticket_tool":
      result = await jiraTicket(args as Parameters<typeof jiraTicket>[0]);
      break;

    // Git
    case "git_log_tool":
      result = await gitLog(args as Parameters<typeof gitLog>[0]);
      break;
    case "git_blame_tool":
      result = await gitBlame(args as Parameters<typeof gitBlame>[0]);
      break;
    case GIT_BRANCHES_TOOL_NAME:
      // fetch=true runs only with the user's yes, minted by the agent loop into a one-run token (as for skill scripts).
      result = await gitBranches(args as Parameters<typeof gitBranches>[0], context.scriptApproval);
      break;

    // Memory
    case "remember_tool":
      if (!_memoryStore) return "Memory store not initialised.";
      result = rememberFact(_memoryStore, args as Parameters<typeof rememberFact>[1]);
      break;
    case "forget_tool":
      if (!_memoryStore) return "Memory store not initialised.";
      result = forgetFact(_memoryStore, args as { key: string });
      break;
    case "list_memories_tool":
      if (!_memoryStore) return "Memory store not initialised.";
      result = listMemories(_memoryStore);
      break;

    // Earlier conversations
    case "history_search_tool":
      result = historySearch(args as Parameters<typeof historySearch>[0], context.sessionId);
      break;
    case "history_read_tool":
      result = historyRead(args as Parameters<typeof historyRead>[0], context.sessionId);
      break;
    case "history_query_tool":
      result = historyQuery(args as Parameters<typeof historyQuery>[0]);
      break;
    case "search_chats_tool":
      if (!_chatStore) return "Conversation history is not available.";
      result = await searchChatsForAgent(_chatStore, args as SearchChatsArgs, {
        sessionId: context.sessionId,
        agentId: context.agentId,
        agents: _agentStore?.list() ?? [],
        timeZone: userTimeZone(readUserProfile()),
        legacy: !getSettings().context.chat_list,
      });
      break;
    case "read_chat_tool":
      if (!_chatStore) return "Conversation history is not available.";
      result = readChatForAgent(_chatStore, args as Parameters<typeof readChatForAgent>[1], (id) => _agentStore?.get(id)?.name);
      break;

    // Files attached to messages
    case "read_attachment_tool":
      if (!_attachmentStore) return "Attachments are not available.";
      result = readAttachmentForAgent(_attachmentStore, args as { id: string; offset?: number; length?: number });
      break;

    // Code sessions. start_code_session_tool is handled by the agent loop (it asks the user first);
    // reaching here means a caller that can't ask (a subagent), so nothing is started.
    case START_CODE_SESSION_TOOL_NAME:
      return "start_code_session_tool needs the user's approval and only works in the main conversation. Nothing was started.";
    case "code_session_status_tool":
      result = await codeSessionStatusForAgent(args);
      break;

    // Knowledge Base (RAG)
    case "search_knowledge_tool":
      if (!_knowledgeStore) return "Knowledge store not initialised.";
      result = await searchKnowledge(_knowledgeStore, args as Parameters<typeof searchKnowledge>[1]);
      break;
    case "get_knowledge_tool":
      if (!_knowledgeStore) return "Knowledge store not initialised.";
      result = getKnowledge(_knowledgeStore, args as { id: string });
      break;
    case "save_knowledge_tool":
      if (!_knowledgeStore) return "Knowledge store not initialised.";
      result = await saveKnowledge(_knowledgeStore, args as Parameters<typeof saveKnowledge>[1]);
      break;
    case "delete_knowledge_tool":
      if (!_knowledgeStore) return "Knowledge store not initialised.";
      result = deleteKnowledge(_knowledgeStore, args as { id: string });
      break;

    // Custom Agents
    case "save_agent_tool":
      if (!_agentStore) return "Agent store not initialised.";
      result = saveAgentTool(_agentStore, args as Parameters<typeof saveAgentTool>[1]);
      break;
    case "list_agents_tool":
      if (!_agentStore) return "Agent store not initialised.";
      result = listAgentsTool(_agentStore);
      break;
    case "read_agent_tool":
      if (!_agentStore) return "Agent store not initialised.";
      result = readAgentTool(_agentStore, args as { agent?: string });
      break;

    // Tasks: made and changed as the agent running this turn (tools/tasks.ts).
    case "list_tasks_tool":
    case "read_task_tool":
    case "create_task_tool":
    case "update_task_tool":
    case "complete_task_tool":
      result = runTaskTool(name, args, { agentId: context.agentId, sessionId: context.sessionId });
      break;

    // Bites (tools/bites.ts): group `bites` in any chat; bite_catalog_tool only in the authoring chat.
    case "list_bites_tool":
    case "read_bite_tool":
    case "save_bite_tool":
    case "bite_catalog_tool":
      result = runBiteTool(name, args, { agentId: context.agentId, sessionId: context.sessionId, exactGroups: context.exactGroups });
      break;

    // Boards (boards/agent.ts): only in a board's own chat, which the tool checks from the session.
    case "board_read_tool":
    case "board_edit_tool":
      result = runBoardTool(name, args, { agentId: context.agentId, sessionId: context.sessionId });
      break;

    // Subagents
    // The agent loop runs these against its run's pool; reaching here means a caller without one.
    case SPAWN_SUBAGENTS_TOOL:
    case SUBAGENT_RESULTS_TOOL:
      result = subagentsUnavailable();
      break;

    case ASK_USER_TOOL_NAME:
      result = askUserFallback();
      break;

    // SOP
    case "save_sop_tool": {
      console.log(`[save_sop_tool] called, _sopStore=${_sopStore ? "set" : "UNSET"}, title=${(args as { title?: string }).title}`);
      if (!_sopStore) return "SOP store not initialised.";
      const sopArgs = args as { title: string; description: string; content: string; id?: number };
      const runCtx = getRunContext();
      if (sopArgs.id && runCtx?.sopDraftMode) {
        // Don't save yet — queue a draft event so the user can review the diff first.
        const existing = _sopStore.get(sopArgs.id);
        if (!existing) return `No SOP found with id=${sopArgs.id}. Use save_sop_tool without an id to create a new one.`;
        _pendingDrafts.set(sopArgs.id, { title: sopArgs.title, description: sopArgs.description, content: sopArgs.content });
        runCtx.pendingDraftEvents.push({
          type: "sop_draft",
          sop_id: sopArgs.id,
          title: sopArgs.title,
          proposed_content: sopArgs.content,
          original_content: existing.content,
        });
        console.log(`[save_sop_tool] draft queued for id=${sopArgs.id}`);
        result = `Draft changes proposed for SOP id=${sopArgs.id} ("${sopArgs.title}"). The user will review the diff and approve or discard the changes.`;
      } else if (sopArgs.id) {
        const updated = await _sopStore.update(sopArgs.id, {
          title: sopArgs.title,
          description: sopArgs.description,
          content: sopArgs.content,
        });
        if (!updated) return `No SOP found with id=${sopArgs.id}. Use save_sop_tool without an id to create a new one.`;
        console.log(`[save_sop_tool] updated id=${sopArgs.id}`);
        result = `SOP updated with id=${sopArgs.id}: "${sopArgs.title}"`;
      } else {
        const sopId = await _sopStore.save({ title: sopArgs.title, description: sopArgs.description, content: sopArgs.content });
        console.log(`[save_sop_tool] saved id=${sopId}`);
        result = `SOP saved with id=${sopId}: "${sopArgs.title}"`;
      }
      break;
    }

    case "result_query_tool": {
      const a = args as {
        result_id: string; columns?: string[];
        filters?: Filter[]; sort?: Sort; offset?: number; limit?: number;
      };
      result = queryResult(a, context.sessionId);
      break;
    }

    case "result_aggregate_tool": {
      const a = args as {
        result_id: string; op: AggregateOp; column?: string;
        group_by?: string; filters?: Filter[]; limit?: number;
      };
      result = aggregateResult(a, context.sessionId);
      break;
    }

    case "set_model_pricing_tool": {
      const { entries } = args as { entries: Array<{ model: string; input_per_mtok: number; output_per_mtok: number; source?: string }> };
      const { saved, skipped } = upsertPricing(entries ?? []);
      result =
        `Saved pricing for ${saved.length} model(s): ${saved.join(", ") || "none"}.` +
        (skipped.length > 0 ? ` Skipped ${skipped.length} invalid entr(ies): ${skipped.join(", ")}.` : "");
      break;
    }

    case "get_model_pricing_tool": {
      const table = readPricing();
      const models = Object.keys(table);
      result =
        models.length === 0
          ? "No model pricing configured yet. Paste a pricing table and I can populate it with set_model_pricing_tool."
          : models
              .map((m) => `- ${m}: $${table[m].input_per_mtok}/Mtok in, $${table[m].output_per_mtok}/Mtok out${table[m].source ? ` (${table[m].source})` : ""}`)
              .join("\n");
      break;
    }

    case "load_sop_tool": {
      if (!_sopStore) return "SOP store not initialised.";
      const { id } = args as { id: number };
      const sop = _sopStore.get(id);
      if (!sop) return `No SOP found with id=${id}. See the Available SOPs index in the system prompt for valid ids.`;
      result = `# ${sop.title}\n${sop.description ? `\n_${sop.description}_\n` : ""}\n${sop.content}`;
      break;
    }

    case "search_sops_tool": {
      if (!_sopStore) return "SOP store not initialised.";
      const { query, limit } = args as { query: string; limit?: number };
      const matches = await _sopStore.search(query, limit ?? 5);
      if (matches.length === 0) {
        result = `No SOPs matched "${query}". The Available SOPs index in the system prompt lists everything in the knowledge base.`;
      } else {
        result = matches
          .map((s) => `- [id ${s.id}] **${s.title}**${s.description ? ` — ${s.description}` : ""}`)
          .join("\n") + `\n\nCall load_sop_tool with an id to read the full runbook.`;
      }
      break;
    }

    // Skill
    case "save_skill_tool":
      if (!_skillStore) return "Skill store not initialised.";
      result = saveSkill(_skillStore, args);
      break;

    case "load_skill_tool":
      if (!_skillStore) return "Skill store not initialised.";
      result = loadSkill(_skillStore, args);
      break;

    case "read_skill_file_tool":
      if (!_skillStore) return "Skill store not initialised.";
      result = readSkillFile(_skillStore, args);
      break;

    case RUN_SKILL_SCRIPT_TOOL_NAME:
      if (!_skillStore) return "Skill store not initialised.";
      result = await runSkillScriptTool(_skillStore, args, context.scriptApproval, getRunContext()?.signal);
      break;

    case WRITE_ARTIFACT_TOOL_NAME:
      result = writeArtifact(args, context.sessionId);
      break;
    case READ_ARTIFACT_TOOL_NAME:
      result = readArtifact(args, context.sessionId);
      break;
    case GUIDE_TOOL_NAME:
      result = readGuide(args as { name?: string });
      break;

    // Environment switcher — scoped to the current run, never the global default.
    case "switch_env_tool": {
      const { env_name } = args as { env_name: string };
      const base = getSettings();
      const availableKeys = Object.keys(base.environments);
      const available = ["default", ...availableKeys].join(", ");
      const runCtx = getRunContext();
      const current = getActiveEnv() ?? "default";
      if (!runCtx) {
        result = "Environment switching is only available inside a chat run. No change made.";
      } else if (env_name !== "default" && !Object.hasOwn(base.environments, env_name)) {
        result = `Unknown environment "${env_name}". Available: ${available}. No change made.`;
      } else if (env_name === current) {
        const displayName = env_name === "default" ? "default" : base.environments[env_name]?.name ?? env_name;
        result = `Already on ${displayName} (key: ${env_name}). No change made.`;
      } else if (env_name === "default") {
        runCtx.envKey = null;
        result = `Switched to default environment (base config). Available: ${available}.`;
      } else {
        runCtx.envKey = env_name;
        const displayName = base.environments[env_name]?.name ?? env_name;
        const overrides = Object.keys(base.environments[env_name] ?? {}).filter(k => k !== "name");
        result = `Switched to environment "${displayName}" (key: ${env_name}). Active overrides: ${overrides.join(", ") || "none"}.`;
      }
      break;
    }

    // Custom tool manager
    case "propose_tool_tool":
      result = proposeTool(args as Parameters<typeof proposeTool>[0]);
      break;
    case "install_tool_tool":
      result = installTool(args as Parameters<typeof installTool>[0]);
      break;
    case "list_custom_tools_tool":
      result = listCustomTools();
      break;
    case "delete_custom_tool_tool":
      result = deleteCustomTool(args as Parameters<typeof deleteCustomTool>[0]);
      break;
    case ADD_MCP_SERVER_TOOL_NAME:
      // The main loop intercepts this tool to bind installation to a user
      // confirmation. Subagents and direct dispatcher calls may not install.
      result = "MCP server installation requires confirmation in the main conversation.";
      break;

    default:
      // Check dynamically-installed custom tools
      if (isCustomTool(name)) {
        result = await executeCustomTool(name, args);
        break;
      }
      if (isMcpTool(name)) {
        result = await callMcpTool(name, args);
        break;
      }
      return `Unknown tool: ${name}`;
  }

  // A failure is never cached: a wrong password fixed in config must not keep "failing" for a day.
  // What is cached is the tool's whole output; fitting it to the model happens per call (below).
  if (ttl !== undefined && !/^(Error:|[^\n]{0,120}\berror:)/i.test(result)) cacheSet(name, args, result, ttl);
  // A code-search, read or git-log result says which checkout it came from when that matters (another branch than the
  // default, a stale fetch, behind its upstream, a detached HEAD): one line per repo, once per chat (tools/git-repo.ts).
  result += checkoutNoteFor(name, args, result, context.sessionId);
  return fitResult(name, args, result, context);
}
