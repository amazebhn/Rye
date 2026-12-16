/**
 * Hono HTTP server — replaces FastAPI.
 *
 * Routes:
 *   POST /chat/            — SSE agent stream
 *   DELETE /chat/session/:id — clear session
 *   POST /chat/sop         — extract + save SOP from description
 *   GET  /sop/             — list SOPs
 *   GET  /sop/search       — semantic search
 *   GET  /sop/:id          — get SOP
 *   POST /sop/             — create SOP
 *   DELETE /sop/:id        — delete SOP
 *   GET  /health           — health check
 *   ALL  /copilot/*        — transparent proxy → api.githubcopilot.com (adds auth headers)
 */

import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { stream as honoStream } from "hono/streaming";
import { z } from "zod";
import { runWithContext, type RunContext } from "./run-context.js";
import { SOPStore } from "./sop/store.js";
import { SkillStore } from "./skill/store.js";
import {
  skillErrorResponse,
  skillRoutes,
  skillToJson,
} from "./skill/routes.js";
import { migrateLegacySkills } from "./skill/migrate.js";
import { MemoryStore, type MemoryKind } from "./memory/store.js";
import { KnowledgeStore } from "./knowledge/store.js";
import { knowledgeRoutes } from "./knowledge/routes.js";
import { AgentStore, type AgentDefinition } from "./agents/store.js";
import { agentRoutes } from "./agents/routes.js";
import { speechRoutes } from "./speech/routes.js";
import { profileRoutes } from "./profile/routes.js";
import {
  LEGACY_MYSQL_NAME,
  engineName,
  listConnections,
} from "./db/connections.js";
import { driverFor, errorText } from "./db/drivers.js";
import { readAgentSettings, chattinessPolicy } from "./agents/settings.js";
import {
  pickAutoRoutedAgent,
  pickFollowUpAgent,
  pickTaggedAgent,
  previousWorker,
  type RecentTurn,
} from "./agents/router.js";
import {
  chatRequestKind,
  isVoiceRequest,
  runTurns,
  type TurnOutcome,
} from "./agents/turns.js";
import {
  QuickRewindSchema,
  rewindPlan,
  StoredRewindSchema,
} from "./chat/rewind.js";
import { ChatStore, isStaleSave } from "./chat/store.js";
import {
  openTurnSave as openTurnSaveFor,
  type TurnSaveOpen,
} from "./chat/save-turn.js";
import { ChatFolderStore } from "./chat/folders.js";
import { chatFolderRoutes } from "./chat/folder-routes.js";
import { UsageStore } from "./usage/store.js";
import type { LlmUsageEvent, ToolUsageEvent } from "./usage/store.js";
import {
  readPricing,
  upsertPricing,
  removePricing,
  estimateCost,
} from "./usage/pricing.js";
import type { PriceInput } from "./usage/pricing.js";
import {
  deleteResultsForSession,
  getResult,
  listResults,
} from "./results/store.js";
import {
  ArtifactError,
  deleteArtifactsForSession,
  getArtifact,
  listArtifacts,
  readArtifactSource,
  type ArtifactFormat,
} from "./artifacts/store.js";
import { expandHtmlKit, themeScript } from "./artifacts/html-kit.js";
import { ResultExportError, saveResultAsArtifact } from "./tools/artifacts.js";
import { markdownToDocx } from "./artifacts/docx.js";
import { getLinkPreview, LinkPreviewError } from "./link-preview/preview.js";
import {
  isSessionRunning,
  markSessionDeleted,
  markSessionRunning,
} from "./session/lifecycle.js";
import { RYE_OWNER, enableJournal } from "./journal/service.js";
import { readUserProfile, userTimeZone } from "./profile/store.js";
import {
  cancelMcpOAuth,
  completeMcpOAuth,
  getMcpOAuthAuthorization,
  getServerStatuses,
  getServerTools,
  initMcp,
  onMcpStatusChange,
  reloadMcp,
} from "./mcp/client.js";
import {
  MCP_CONFIG_FILE,
  listMcpServerEntries,
  removeMcpServer,
  setMcpServerDisabled,
  writeMcpServer,
  type McpServerDefinition,
  type McpServerEntry,
} from "./mcp/config.js";
import { extractSopFromChat } from "./sop/extractor.js";
import { extractSkillFromChat } from "./skill/extractor.js";
import {
  runAgent,
  clearSession,
  generateChatTitle,
  generateEditSuggestions,
  getSession,
  rewindSession,
} from "./agent/loop.js";
import { turnMessage } from "./agent/continue.js";
import {
  editSuggestionKey,
  getCachedEditSuggestions,
  setCachedEditSuggestions,
} from "./edit-suggestions/cache.js";
import {
  autoTierModelId,
  resolveTaskModelId,
  resolveTierModelId,
} from "./model-tiers.js";
import {
  getPendingDraft,
  clearPendingDraft,
  setAgentStore,
  setAttachmentStore,
  setChatStore,
} from "./tools/index.js";
import {
  AttachmentStore,
  isAttachmentId,
  type Attachment,
} from "./chat/attachments.js";
import { attachmentRoutes } from "./chat/attachment-routes.js";
import { ollamaImageDescriber } from "./chat/describe-image.js";
import {
  compactionSummary,
  parseContextRefs,
  REFERENCES_ERROR,
  setReferenceSources,
} from "./agent/references.js";
import { chatLines } from "./tools/chats.js";
import { restoredFromSession } from "./chat/carry-pii.js";
import {
  CORE_GROUP,
  getToolGroups,
  LOAD_TOOLS_TOOL_NAME,
} from "./tools/groups.js";
import { groupTitle, toolTitle } from "./tools/titles.js";
import { toolGroupReport } from "./tools/availability.js";
import { discoverRepos } from "./tools/code-search.js";
import { enableKnowledgeMap, knowledgeMap } from "./relations/attach.js";
import {
  beginRunPii,
  enablePii,
  piiService,
  withPiiForSession,
} from "./pii/service.js";
import { enableOllamaResidency, residencyStatus } from "./ollama/residency.js";
import { piiRoutes } from "./pii/routes.js";
import { PiiMigration } from "./pii/migrate.js";
import { investigationLog } from "./history/log.js";
import { existsSync as fileExists } from "node:fs";
import { join as joinPath } from "node:path";
import { setModelTransportForTests } from "./pii/guard.js";
import { FAKE_PII_MODEL_ENV, echoModel } from "./pii/fake-model.js";
import { defaultToolPolicy, formatTaskRef, toolPolicyOf } from "@rye/shared";
import { goalStore } from "./agent/goal.js";
import {
  autoTierProvider,
  DATA_DIR,
  getSettings,
  settingsForEnv,
  settings,
  CONFIG_FILE,
  getEffectiveSettings,
  getActiveEnv,
  getGlobalActiveEnv,
  setActiveEnv,
  setRuntimeModel,
  MODEL_TIERS,
  MODEL_SETTINGS_FILE,
  ModelOverridesSchema,
  readModelOverrides,
  writeModelOverrides,
} from "./config.js";
import type { LlmProvider, ModelOverrides } from "./config.js";
import {
  CLEF_MODELS,
  clefTarget,
  ollamaDecisionModelsOrEmpty,
  resolveDecisionModelId,
  warmOllamaDecisionModel,
} from "./decision/index.js";
import {
  listOllamaModels,
  probeEmbeddingModel,
  sameModel,
} from "./embeddings/models.js";
import { ollamaRerankProblem } from "./embeddings/rerank.js";
import { suggestLocalModels } from "./embeddings/suggest.js";
import { getCopilotBearerToken, hasCopilotSignIn } from "./copilot-auth.js";
import { createSetup, setupIntroNote } from "./setup/server.js";
import { copilotSignIn, detectClaudeSignIn } from "./setup/providers.js";
import {
  copilotFetch,
  fetchCopilotModels,
  readModelsCache,
  copilotServesChat,
} from "./copilot-models.js";
import { fetchOllamaModels } from "./llm-provider.js";
import {
  CLAUDE_MODEL_ALIASES,
  claudeHarnessInfo,
} from "./harness/claude-sdk.js";
import {
  ChatKindRegistry,
  codeChatKind,
  kindChatTurn,
  runChatKind,
} from "./chat/kinds.js";
import { BackgroundRuns, mayDeleteChat } from "./chat/background.js";
import { agentTurns, promptSse } from "./chat/agent-turns.js";
import { answerSubagentPrompt } from "./agent/subagent-pool.js";
import { FAKE_TASK_MODEL_ENV, fakeTaskAgent } from "./tasks/fake-agent.js";
import { refuseForeignWrite } from "./code/routes.js";
import { lastReplyText, type RunEvent, type RunMessage } from "@rye/shared";
import { codeRoutes } from "./code/routes.js";
import { CODE_DB_FILE, createCodeService } from "./code/service.js";
import type { CodeChatGist } from "./code/gist.js";
import { setCodeToolService } from "./tools/code.js";
import { notesRoutes } from "./notes/routes.js";
import { NotesService, notesLocation } from "./notes/service.js";
import { tasksRoutes } from "./tasks/routes.js";
import { createTasksService } from "./tasks/service.js";
import { setTaskToolService } from "./tools/tasks.js";
import { bitesRoutes } from "./bites/routes.js";
import { BitesService } from "./bites/service.js";
import { BoardsService } from "./boards/service.js";
import { boardRoutes } from "./boards/routes.js";
import { referencedCard, setBoardAgentSource } from "./boards/agent.js";
import { resultOrigin } from "./boards/origin.js";
import { fetchLinkPreview, testLoopbackPort } from "./boards/link-preview.js";
import { authoringAgentFor } from "./bites/authoring.js";
import { setBiteToolService } from "./tools/bites.js";
import { benchFixtureDriver } from "./db/fixture-driver.js";

// ---------------------------------------------------------------------------
// App bootstrap
// ---------------------------------------------------------------------------

const app = new Hono();

// Shared SOP store instance (singleton for the process lifetime)
const sopStore = new SOPStore();

// Shared skill store instance; legacy SQLite skills are copied into folders once (non-destructive).
const skillStore = new SkillStore();
{
  const migration = migrateLegacySkills(skillStore);
  if (migration.status !== "already-done")
    console.log(
      `[skill] legacy migration: ${migration.status} (${migration.migrated} skill(s))${migration.error ? ` — ${migration.error}` : ""}`,
    );
}

// Shared memory, RAG knowledge, and custom agents store instances
const memoryStore = new MemoryStore();
const knowledgeStore = new KnowledgeStore();
const agentStore = new AgentStore();
setAgentStore(agentStore);

// Shared chat history store instance
const chatStore = new ChatStore();
setChatStore(chatStore);

// The journal (journal/service.ts, docs/design/journal.md): a line per chat for Rye and agents whose "Remember recent
// chats" is on (the default: only turning it off is stored), and a glimpse of them on a chat's first message. With
// every switch turned off it makes no file and no call. Only the server builds and starts it; tests inject their own.
const journal = enableJournal({
  dataDir: DATA_DIR,
  chats: chatStore,
  owners: () => {
    const on = new Set<string>();
    if (readAgentSettings().journal) on.add(RYE_OWNER);
    // A low-context agent never gets the glimpse (agent/loop.ts), so its journal would only cost model calls.
    for (const a of agentStore.list())
      if (a.journal !== false && !a.skip_base_prompt) on.add(a.id);
    return on;
  },
  agentName: (id) => agentStore.get(id)?.name,
  timeZone: () => userTimeZone(readUserProfile()),
  isRunning: isSessionRunning,
});

// The knowledge map (relations.db): tables, keys and joins learned from the SQL tools. Only the server turns it
// on, so tests and scripts calling the SQL tools never write to the data directory.
enableKnowledgeMap(DATA_DIR);

// PII mode (pii/service.ts, docs/design/pii-mode.md). Like the knowledge map, only the server turns it on, so
// tests and scripts never read or write a real data dir. Until a chat or an environment is put in PII mode this
// creates nothing and changes nothing: `pii-vault.db` and `pii-settings.json` appear on first use.
enablePii(DATA_DIR);
// RYE_PII_FAKE_MODEL=1 (test-only, ignored unless exactly "1") puts a scripted model below the guard in place of
// every provider, so PII mode can be looked at in a browser without a model (pii/fake-model.ts). Throwaway data dirs only.
if (process.env[FAKE_PII_MODEL_ENV] === "1")
  setModelTransportForTests(echoModel);
const chatFolderStore = new ChatFolderStore();

// Files attached to messages. Images are described by a local vision model in the background, and those
// descriptions (with file names and the start of PDF/text content) make the messages findable in search.
const attachmentStore = new AttachmentStore(undefined, {
  captioner: ollamaImageDescriber(),
});
setAttachmentStore(attachmentStore);
chatStore.attachmentText = (id) => attachmentStore.searchText(id);
attachmentStore.onDescribed = (att) => chatStore.refreshAttachmentText(att.id);
// Uploads no message refers to (never sent, or their chat was deleted) go after a day. Images and files on a board
// are kept while any card or history row names them (set once the boards service exists, below).
let boardAttachmentIds: () => ReadonlySet<string> = () => new Set();
const pruneAttachments = () => {
  try {
    const removed = attachmentStore.prune(new Set([...chatStore.referencedAttachmentIds(), ...boardAttachmentIds()]));
    if (removed > 0)
      console.log(
        `[${new Date().toISOString()}] [attachments] removed ${removed} unused attachment(s)`,
      );
  } catch (err) {
    console.warn("[attachments] prune failed:", err);
  }
};
(setTimeout(pruneAttachments, 60_000) as { unref?: () => void }).unref?.();
(
  setInterval(pruneAttachments, 60 * 60 * 1000) as { unref?: () => void }
).unref?.();
// Images saved while no vision model was available get described once one is.
for (const id of attachmentStore.undescribed())
  attachmentStore.describeLater(id);

// Code sessions (docs/design/code-sessions.md): off, and never touching code.db, until [code] lists a repo.
// A chat of another kind (code) gets its messages from chat/kinds.ts; deleting one archives its session.
const codeService = createCodeService({
  chats: chatStore,
  attachments: attachmentStore,
});
const chatKinds = new ChatKindRegistry();
chatKinds.register(codeChatKind(codeService));
chatStore.onRemoveKind = (chat) => chatKinds.onRemove(chat);
setCodeToolService({
  ...codeService,
  chatForSession: (sessionId) => chatStore.getBySession(sessionId)?.id,
});

// Shared usage tracking store instance
const usageStore = new UsageStore();

// Request logger
app.use("*", async (c, next) => {
  const start = Date.now();
  console.log(
    `[${new Date().toISOString()}] [http] --> ${c.req.method} ${c.req.path}`,
  );
  await next();
  const ms = Date.now() - start;
  console.log(
    `[${new Date().toISOString()}] [http] <-- ${c.req.method} ${c.req.path} ${c.res.status} (${ms}ms)`,
  );
});

// CORS
app.use(
  "*",
  cors({
    origin: ["http://localhost:3333", "http://localhost:5173"],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type"],
  }),
);

// ---------------------------------------------------------------------------
// GitHub Copilot transparent proxy
// pi-ai sends its own Authorization: Bearer <token> (fetched via apiKey).
// This proxy forwards that auth and injects required Copilot metadata headers.
// ---------------------------------------------------------------------------

app.all("/copilot/*", async (c) => {
  const upstream =
    "https://api.githubcopilot.com/" + c.req.path.replace(/^\/copilot\//, "");

  const body = c.req.method !== "GET" ? await c.req.text() : undefined;

  let upstream_resp: Response;
  try {
    upstream_resp = await copilotFetch(
      upstream,
      {
        method: c.req.method,
        body,
        // @ts-ignore — Bun supports duplex for streaming
        duplex: "half",
      },
      {
        "Content-Type": "application/json",
        "Copilot-Integration-Id": "vscode-chat",
        "Editor-Version": "vscode/1.90.0",
        "Editor-Plugin-Version": "copilot-chat/0.1.0",
      },
    );
  } catch (err) {
    return c.json(
      {
        error: `Copilot auth failed: ${err instanceof Error ? err.message : String(err)}`,
      },
      503,
    );
  }

  const respHeaders: Record<string, string> = {};
  upstream_resp.headers.forEach((v, k) => {
    if (!["transfer-encoding", "connection"].includes(k.toLowerCase())) {
      respHeaders[k] = v;
    }
  });

  return new Response(upstream_resp.body, {
    status: upstream_resp.status,
    headers: respHeaders,
  });
});

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

app.get("/health", (c) => {
  const cfg = getSettings();
  const primary = cfg.llm_provider[0];
  const providerSource = process.env.RYE_LLM_PROVIDER
    ? "env"
    : "config/default";
  const modelSource =
    primary === "copilot"
      ? process.env.RYE_COPILOT_MODEL
        ? "env"
        : "config/default"
      : process.env.RYE_OLLAMA_MODEL
        ? "env"
        : "config/default";
  const model =
    cfg.harness === "claude"
      ? cfg.claude.model
      : primary === "copilot"
        ? cfg.copilot.model
        : cfg.ollama.model;
  return c.json({
    status: "ok",
    harness: cfg.harness,
    provider: primary,
    providers: cfg.llm_provider,
    model,
    provider_source: providerSource,
    model_source: modelSource,
    config_file: CONFIG_FILE,
    pid: process.pid,
    // Where the web app is: the CLI links chats and messages there (`/c/<id>?m=<n>`).
    web_url: cfg.web_url.replace(/\/+$/, ""),
  });
});

// ---------------------------------------------------------------------------
// Chat — SSE stream
// ---------------------------------------------------------------------------

const TurnIdSchema = z.string().min(1).max(128).optional();
const ChatEnvSchema = z.string().min(1).max(128).optional();
/** Cut the chat record and agent session before the user message at `index`. Returns an error message on bad input. */
function rewindChat(
  raw: unknown,
  sessionId: string,
): { error: string; stale?: true } | { chatId: string; revision: number } {
  const parsed = StoredRewindSchema.safeParse(raw);
  if (!parsed.success)
    return {
      error:
        "Invalid rewind: expected { chat_id: string, index: integer >= 0 }",
    };
  const { chat_id, index, base_revision } = parsed.data;

  const chat = chatStore.get(chat_id);
  if (!chat || chat.sessionId !== sessionId)
    return { error: "Chat not found for this session" };
  // An edit made in a copy older than the chat (a CLI turn since) would cut messages the user never saw.
  if (
    base_revision !== undefined &&
    !chatStore.sendIsCurrent(chat_id, base_revision)
  )
    return {
      error: "This chat changed since this copy was loaded.",
      stale: true,
    };
  const plan = rewindPlan(chat.messages, index);
  if ("error" in plan) return { error: plan.error };
  const outcome = rewindSession(sessionId, plan.kept, plan.exact);
  console.log(
    `[${new Date().toISOString()}] [chat] rewind chat=${chat_id} index=${index} session=${outcome}`,
  );

  // The tab that asked goes on saving the chat: it is told the new revision (`chat_revision`, below).
  return {
    chatId: chat_id,
    revision: chatStore.cutMessages(chat_id, index) ?? 0,
  };
}

/** How long a message waits for a run in its session that is just ending (Stop, then a queued message). */
const BUSY_WAIT_MS = 5_000;
/** Chats a saved turn (`save: true`) is working in now: busy in every tab, like a background run's. */
const savingChats = new Set<string>();

/** Opens the server-side save of a `save: true` turn (chat/save-turn.ts), or why it can't be. */
function openTurnSave(
  body: {
    chat_id?: unknown;
    continue?: boolean;
    turn_id?: string;
    model?: string;
    env?: string;
    agent_id?: string;
  },
  sessionId: string,
  message: string,
): TurnSaveOpen {
  if (body.chat_id !== undefined && typeof body.chat_id !== "string")
    return { error: "chat_id must be a string", code: "invalid", status: 400 };
  return openTurnSaveFor(
    {
      chats: chatStore,
      changed: (chatId, working) => {
        if (working) savingChats.add(chatId);
        else savingChats.delete(chatId);
        tasksService.chatChanged(chatId, backgroundRuns.running());
      },
      title: (user, reply, session) =>
        withPiiForSession(session, () => generateChatTitle(user, reply)),
      setTitle: (chatId, title) => void chatStore.setTitle(chatId, title),
      now: Date.now,
      newId: () => crypto.randomUUID(),
    },
    {
      ...(typeof body.chat_id === "string" ? { chatId: body.chat_id } : {}),
      sessionId,
      // Continue is shown as the word the button and the CLI both send (the model is told more, turnMessage).
      shown: body.continue ? "Continue" : message,
      ...(body.turn_id ? { turnId: body.turn_id } : {}),
      ...(body.continue ? { continue: true } : {}),
      ...(body.model ? { model: body.model } : {}),
      ...(body.env ? { env: body.env } : {}),
      ...(body.agent_id ? { agentId: body.agent_id } : {}),
    },
  );
}

/** The quick chat isn't stored: it sends its messages, and only the agent session is cut. */
function rewindQuickChat(raw: unknown, sessionId: string): string | null {
  const parsed = QuickRewindSchema.safeParse(raw);
  if (!parsed.success)
    return "Invalid rewind: expected { index: integer >= 0, messages: [...] }";
  const plan = rewindPlan(parsed.data.messages, parsed.data.index);
  if ("error" in plan) return plan.error;
  const outcome = rewindSession(sessionId, plan.kept, plan.exact);
  console.log(
    `[${new Date().toISOString()}] [chat] rewind quick chat index=${parsed.data.index} session=${outcome}`,
  );
  return null;
}

app.post("/chat/", async (c) => {
  const body = await c.req.json<{
    message?: string;
    // Continue after the tool-round limit; replaces `message`.
    continue?: boolean;
    session_id?: string;
    system_prompt_suffix?: string;
    // The web app's quick chat: never routed to agents, and on the low model tier unless `model` names one.
    quick?: boolean;
    // The web app's voice mode: the reply will be read aloud (agent/turn-context.ts VOICE_NOTE).
    voice?: boolean;
    // Setup's "Start chatting" (onboarding.md §5.9): the server adds what is set up to a new chat's first turn.
    intro?: boolean;
    model?: string;
    turn_id?: string;
    rewind?: unknown;
    env?: string;
    agent_id?: string;
    // Ids of files uploaded to /chat/attachments/ for this message.
    attachments?: unknown;
    // What the user pointed this message at: [{type: "sop", id}, {type: "tool", name}, {type: "quote", text, source}].
    references?: unknown;
    // The chat the message is for; a chat of another kind (a code session) is handled by its kind.
    chat_id?: unknown;
    // PII mode as the chat's switch stood when the message was sent, for a chat that has no session yet
    // (a new chat's first message). Later requests leave it out: the server remembers (pii/service.ts).
    pii?: unknown;
    // The CLI: write this turn into the chat list (a new chat without `chat_id`), docs/design/cli.md §3.
    save?: unknown;
    // The web app: the revision of the copy the message was sent from (refused when the server wrote a turn since).
    base_revision?: unknown;
  }>();
  // Only a chat_id naming a stored chat of another kind answers here; every other request goes on below, unchanged.
  const kindTurn = await kindChatTurn(c, chatStore, chatKinds, body, (id) =>
    isAttachmentId(id) ? attachmentStore.get(id) : null,
  );
  if (kindTurn) return kindTurn;
  const refs = parseContextRefs(body.references);
  if (refs === null) return c.json({ error: REFERENCES_ERROR }, 400);

  // A saved turn into a chat continues the chat's own session, and an agent's own chat stays that agent's.
  const savedInto =
    body.save === true && typeof body.chat_id === "string"
      ? chatStore.get(body.chat_id)
      : null;
  if (savedInto?.agentId && !body.agent_id) body.agent_id = savedInto.agentId;
  const sessionId =
    body.session_id ?? (savedInto?.sessionId || crypto.randomUUID());
  let attached: Attachment[] = [];
  if (body.attachments !== undefined) {
    if (
      !Array.isArray(body.attachments) ||
      body.attachments.length > 10 ||
      !body.attachments.every(isAttachmentId)
    ) {
      return c.json(
        { error: "attachments must be up to 10 attachment ids" },
        400,
      );
    }
    attached = body.attachments
      .map((id) => attachmentStore.get(id))
      .filter((a): a is Attachment => a !== null);
    if (attached.length !== body.attachments.length)
      return c.json({ error: "Unknown attachment" }, 400);
  }
  // A message may be only attachments or references.
  const message =
    turnMessage(body) ??
    ((attached.length > 0 || refs.length > 0) && !body.continue
      ? ""
      : undefined);
  if (message === undefined)
    return c.json({ error: "message is required" }, 400);

  const isDedicatedAgentChat = Boolean(body.agent_id);
  // The AI create/edit chats for SOPs, Skills and Agents (they send a system prompt suffix). They are Rye
  // doing an authoring job: never routed to a custom agent (an "@gleep" in an agent being edited is its name,
  // not a tag), and run on the "SOP & Skill capture" model from Settings unless one was picked in the chat itself.
  // The web app's quick chat (`quick: true`) routes the user's own @tags but never auto-routes or hands over,
  // and runs on the low model tier (a tagged agent with a model of its own keeps that model).
  const requestKind = chatRequestKind(body);
  // Voice mode: each turn's context (follow-up agents' too) asks for a reply that reads well aloud.
  const voice = isVoiceRequest(body);
  // Only on a chat's first message (no session yet), and only for the first turn of the request (taken below).
  let introNote =
    body.intro === true && !body.session_id && !requestKind.authoring
      ? await setupIntroNote().catch(() => "")
      : "";
  const isAuthoring = requestKind.authoring;
  // The bite authoring chat runs narrow: a low-context run with only the bite tools, no SQL (bites/authoring.ts).
  const authoringAgent = isAuthoring
    ? authoringAgentFor(body.system_prompt_suffix)
    : null;
  const allAgents = agentStore.list();
  const collabSettings = readAgentSettings();
  // Agents may tag each other to hand over, wherever replies from other agents are allowed.
  const handOffs =
    !isDedicatedAgentChat &&
    requestKind.autoRoute &&
    collabSettings.allowAgentReplies &&
    allAgents.length > 0;

  // Extract recent turns from persisted chat history (for decision-model routing context)
  const existingChat = chatStore.getBySession(sessionId);
  const recentTurns: RecentTurn[] = (existingChat?.messages ?? [])
    .slice(-6)
    .flatMap((m): RecentTurn[] => {
      if (typeof m !== "object" || m === null) return [];
      const rec = m as { role?: string; content?: string; agentId?: string };
      if (
        (rec.role !== "user" && rec.role !== "assistant") ||
        typeof rec.content !== "string" ||
        !rec.content.trim()
      ) {
        return [];
      }
      const speaker =
        rec.role === "user"
          ? "User"
          : ((rec.agentId ? agentStore.get(rec.agentId)?.name : undefined) ??
            "Rye");
      return [{ role: rec.role, speaker, content: rec.content }];
    });

  // Resolve active agent: explicit agent_id → @slug mention → optional decision-model auto-routing
  const userTagged =
    body.agent_id || !requestKind.tags
      ? []
      : agentStore.resolveMentions(message);
  let activeAgent: AgentDefinition | null = body.agent_id
    ? agentStore.get(body.agent_id)
    : (userTagged[0] ?? null);
  const turnModel =
    body.model ||
    (isAuthoring
      ? await resolveTaskModelId(getSettings(), "extraction")
      : requestKind.quick && !activeAgent?.model
        ? await resolveTierModelId(getSettings(), "low")
        : undefined);

  const turnId = TurnIdSchema.safeParse(body.turn_id);
  if (!turnId.success) return c.json({ error: "Invalid turn_id" }, 400);
  const env = ChatEnvSchema.safeParse(body.env);
  if (!env.success) return c.json({ error: "Invalid env" }, 400);
  if (
    env.data !== undefined &&
    env.data !== "default" &&
    !Object.hasOwn(getSettings().environments, env.data)
  ) {
    return c.json({ error: `Unknown environment "${env.data}"` }, 400);
  }
  // Snapshot the env for this run; omitted falls back to the global default.
  const abort = new AbortController();
  const runCtx: RunContext = {
    envKey:
      env.data === undefined
        ? getActiveEnv()
        : env.data === "default"
          ? null
          : env.data,
    sopDraftMode: false,
    pendingDraftEvents: [],
    signal: abort.signal,
    sessionId,
  };
  // One turn at a time in a session (docs/design/cli.md §3.2): a message sent from the terminal while the browser's
  // reply streams (or the other way round) is refused rather than interleaved. A run that is just ending (Stop,
  // then a queued message sent at once) is waited for a moment first.
  for (
    const giveUp = Date.now() + BUSY_WAIT_MS;
    isSessionRunning(sessionId) && Date.now() < giveUp;
  )
    await Bun.sleep(50);
  if (isSessionRunning(sessionId))
    return c.json(
      {
        code: "busy",
        error:
          "A reply is still being written in this chat. Wait for it, or stop it, then send again.",
      },
      409,
    );
  // A tab sending from a copy that hasn't seen a turn the server wrote (from the terminal): its reply would be saved
  // without that turn, so it reloads the chat first (the web app puts the message back in the composer).
  if (
    typeof body.base_revision === "number" &&
    existingChat &&
    existingChat.kind === undefined &&
    !chatStore.sendIsCurrent(existingChat.id, body.base_revision)
  ) {
    return c.json(
      {
        code: "stale",
        error: "This chat changed elsewhere since it was loaded.",
        chat: chatStore.get(existingChat.id),
      },
      409,
    );
  }
  // `save: true` (the CLI): the server writes this turn into the chat list itself (chat/save-turn.ts).
  const saving =
    body.save === true
      ? openTurnSave(
          { ...body, env: env.data, model: body.model ?? turnModel },
          sessionId,
          message,
        )
      : null;
  if (saving && "error" in saving)
    return c.json({ code: saving.code, error: saving.error }, saving.status);
  let rewound: { chatId: string; revision: number } | null = null;
  if (body.rewind !== undefined) {
    if (saving)
      return c.json(
        {
          error: "A saved turn can't rewind; edit the message in the web app.",
        },
        400,
      );
    if (requestKind.quick) {
      const error = rewindQuickChat(body.rewind, sessionId);
      if (error) return c.json({ error }, 400);
    } else {
      const result = rewindChat(body.rewind, sessionId);
      if ("error" in result)
        return result.stale
          ? c.json({ code: "stale", error: result.error }, 409)
          : c.json({ error: result.error }, 400);
      rewound = result;
    }
  }
  // Marked now, before the stream starts, so a second request arriving meanwhile is refused above.
  const releaseSession = markSessionRunning(sessionId);

  c.header("Content-Type", "text/event-stream");
  c.header("Cache-Control", "no-cache");
  c.header("X-Session-ID", sessionId);

  return honoStream(c, (stream) =>
    runWithContext(runCtx, async () => {
      // The whole request counts as a run in this session (routing and every agent's turn, not only each runAgent),
      // so PII mode's "protect existing chats" (pii/migrate.ts) leaves the chat alone until it is over. Marked above.
      // Stop in the UI closes this connection; cancel the run rather than keep working unseen.
      stream.onAbort(() => abort.abort());
      // A saved turn (`save: true`): every event is also folded into the stored chat (chat/save-turn.ts), which is
      // still written when the connection closes (Stop) and the writes below fail.
      const write = async (event: Record<string, unknown>) => {
        await stream.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      const send = async (event: Record<string, unknown>) => {
        if (saving) saving.apply(event as RunEvent);
        // A saved turn's session event names its chat, so the CLI knows the chat it made (and its address), and it and
        // each hand-off say where the reply now being written sits (`message_index`, for the CLI's links).
        const out = !saving
          ? event
          : event.type === "session"
            ? {
                ...event,
                chat_id: saving.chatId,
                message_index: saving.replyIndex,
              }
            : event.type === "agent_turn_start"
              ? { ...event, message_index: saving.replyIndex }
              : event;
        await write(out).catch((err) => {
          if (!saving) throw err;
        });
      };
      // An edit or retry cut the stored chat: the tab that asked takes the new revision before it saves again.
      if (rewound)
        await write({
          type: "chat_revision",
          chat_id: rewound.chatId,
          revision: rewound.revision,
        });
      if (saving && !saving.start()) {
        await write({ type: "error", error: "That chat was deleted." });
        releaseSession();
        return;
      }
      // Long tool calls or model loads emit nothing; an SSE comment keeps the server idle timeout and proxies from dropping the stream.
      const heartbeat = setInterval(() => {
        void stream.write(": ping\n\n").catch(() => {});
      }, 15_000);

      const streamOneTurn = async (
        turnMessageText: string,
        agent: AgentDefinition | null,
        emitDone: boolean,
        currentTurnId?: string,
        // The user's files belong to their own message; follow-up agents can still read them by id.
        turnAttachments: Attachment[] = [],
        turnRefs: typeof refs = [],
      ): Promise<TurnOutcome> => {
        let text = "";
        let stoppedEarly = false;
        let finalSessionId = sessionId;
        let ended = false;
        const intro = introNote || undefined;
        introNote = "";

        for await (const ev of runAgent(
          sessionId,
          turnMessageText,
          sopStore,
          memoryStore,
          body.system_prompt_suffix,
          skillStore,
          turnModel,
          currentTurnId,
          knowledgeStore,
          agent ?? authoringAgent,
          handOffs ? allAgents : undefined,
          { store: attachmentStore, items: turnAttachments },
          turnRefs,
          { voice, intro },
        )) {
          switch (ev.type) {
            case "session":
              finalSessionId = ev.session_id;
              await send({ type: "session", session_id: ev.session_id });
              break;
            case "iter_start":
              await send({ type: "iter_start" });
              break;
            case "token":
              text += ev.content;
              await send({ type: "token", content: ev.content });
              break;
            case "tool_pending":
              // With the tool's title, since there are no arguments yet to describe the step by.
              await send({
                type: "tool_pending",
                name: ev.name,
                title: toolTitle(ev.name),
              });
              break;
            case "tool_start":
              await send({ type: "tool_start", name: ev.name, args: ev.args });
              break;
            case "tool_result":
              await send({
                type: "tool_result",
                name: ev.name,
                content: ev.content,
              });
              break;
            case "subagent":
              await send({ type: "subagent", subagent: ev.update });
              break;
            case "goal":
              await send({ type: "goal", goal: ev.goal });
              break;
            case "usage":
              await send({
                type: "usage",
                input_tokens: ev.input_tokens,
                output_tokens: ev.output_tokens,
                context_pct: ev.context_pct,
                model: ev.model,
                provider: ev.provider,
                cost_usd: ev.cost_usd,
              });
              break;
            case "pause":
              stoppedEarly = true;
              await send({
                type: "pause",
                content: ev.message,
                rounds: ev.rounds,
              });
              break;
            case "prompt":
              // A subagent's question is live: the run goes on while it waits.
              if (!ev.live) stoppedEarly = true;
              await send(promptSse(ev));
              break;
            case "prompt_closed":
              await send({
                type: "prompt_closed",
                prompt_id: ev.prompt_id,
                content: ev.reason,
              });
              break;
            case "iter_summary":
              await send({ type: "iter_summary", content: ev.content });
              break;
            case "sop_draft":
              await send({
                type: "sop_draft",
                sop_id: ev.sop_id,
                title: ev.title,
                proposed_content: ev.proposed_content,
                original_content: ev.original_content,
              });
              break;
            case "env_changed":
              await send({
                type: "env_changed",
                env_key: ev.env_key,
                env_name: ev.env_name,
              });
              break;
            case "pii":
              await send({ type: "pii", pii: ev.stats });
              break;
            case "tool_pick":
              await send({ type: "tool_pick", content: ev.reason });
              break;
            case "done":
              finalSessionId = ev.session_id;
              ended = true;
              // With follow-ups possible the stream's `done` waits for the follow-up pick (a decision-model call,
              // seconds when the model has to load), so the client is told now that this reply is finished.
              await send({
                type: emitDone ? "done" : "reply_done",
                session_id: ev.session_id,
              });
              break;
            case "error":
              stoppedEarly = true;
              await send({ type: "error", error: ev.message });
              break;
          }
        }
        return { text, stoppedEarly, finalSessionId, ended };
      };

      try {
        // PII mode: decide this run's scope before anything is sent to a model (the routing below included). It is
        // kept on the run's context, where every turn of this request and everything they call finds it.
        beginRunPii(
          sessionId,
          typeof body.pii === "boolean" ? body.pii : undefined,
        );
        // Optional decision-model auto-routing for untagged messages in generic chats
        // Not for voice turns: the decision model can take seconds before the reply starts (explicit tags and
        // agent chats still route).
        // Why this agent answers: told to the client (the reply's details show it) and logged, so an agent turning
        // up in a plain chat can be traced to its cause.
        let routed: "chat" | "tag" | "auto" | "continue" = isDedicatedAgentChat
          ? "chat"
          : "tag";
        // The agent whose work this message follows on from. The user saw an agent's unfinished work handed to Rye
        // (or another agent) by their next message; so:
        //  - Continue, or a message sent while that agent's turn waits (tool-round pause, a question, an approval),
        //    always goes back to it: it is the same piece of work, whatever the routing settings.
        //  - any other untagged message stays with it unless auto-routing is clearly sure it belongs elsewhere
        //    (`pickAutoRoutedAgent`'s `current`).
        // An edit or retry has just cut the chat back (rewind), so read it again: the reply being replaced isn't "previous".
        const chatNow =
          body.rewind !== undefined
            ? chatStore.getBySession(sessionId)
            : existingChat;
        const worker =
          isDedicatedAgentChat || !requestKind.autoRoute || activeAgent
            ? null
            : previousWorker(
                chatNow?.messages ?? [],
                Boolean(chatNow?.pendingPrompt),
                (id) => agentStore.get(id),
              );
        if (worker && (body.continue || worker.waiting)) {
          activeAgent = worker.agent;
          routed = "continue";
        } else if (
          !isDedicatedAgentChat &&
          requestKind.autoRoute &&
          !voice &&
          !activeAgent &&
          !body.continue &&
          collabSettings.autoRoute &&
          allAgents.length > 0
        ) {
          activeAgent = await pickAutoRoutedAgent({
            message,
            recentTurns,
            agents: allAgents,
            current: worker?.agent,
            signal: abort.signal,
          });
          routed =
            activeAgent && activeAgent.id === worker?.agent.id
              ? "continue"
              : "auto";
        }

        if (activeAgent) {
          console.log(
            `[${new Date().toISOString()}] [chat] session=${sessionId} answered by @${activeAgent.slug} (${routed})`,
          );
          await send({
            type: "agent",
            agent_id: activeAgent.id,
            slug: activeAgent.slug,
            name: activeAgent.name,
            routed,
          });
        }

        // Follow-up replies: an agent tagged in the last reply (or a second agent the user tagged) goes next;
        // otherwise the decision model may pick one, within the chattiness setting's number of hops.
        const maxHops = chattinessPolicy(collabSettings.chattiness).maxHops;
        const queued = userTagged.slice(1);
        const canFollowUp = handOffs && !body.continue;
        // Tags always get at least one hand-off, and every agent the user tagged gets its turn.
        const hopLimit = Math.max(maxHops, queued.length + 1);

        const followUps = async (first: TurnOutcome): Promise<string> => {
          let lastSessionId = first.finalSessionId;
          const convo: RecentTurn[] = [
            ...recentTurns,
            { role: "user", speaker: "User", content: message },
            {
              role: "assistant",
              speaker: activeAgent?.name ?? "Rye",
              content: first.text,
            },
          ];
          let lastSpeakerId: string | null = activeAgent?.id ?? null;
          let lastSpeakerName = activeAgent?.name ?? "Rye";

          for (let hop = 0; hop < hopLimit; hop++) {
            if (abort.signal.aborted) break;
            const lastReply = convo[convo.length - 1]?.content ?? "";
            const tagged = pickTaggedAgent(
              agentStore.resolveMentions(lastReply),
              queued,
              lastSpeakerId,
            );
            const nextAgent =
              tagged?.agent ??
              (hop < maxHops
                ? await pickFollowUpAgent({
                    recentTurns: convo,
                    lastSpeakerId,
                    agents: allAgents,
                    chattiness: collabSettings.chattiness,
                    hopIndex: hop,
                    signal: abort.signal,
                  })
                : null);
            if (!nextAgent || abort.signal.aborted) break;

            const nextRouted =
              tagged?.by === "reply" ? "handoff" : tagged ? "tag" : "follow-up";
            console.log(
              `[${new Date().toISOString()}] [chat] session=${sessionId} next reply by @${nextAgent.slug} (${nextRouted})`,
            );
            await send({
              type: "agent_turn_start",
              agent_id: nextAgent.id,
              slug: nextAgent.slug,
              name: nextAgent.name,
              routed: nextRouted,
            });

            const handoffPrompt =
              tagged?.by === "reply"
                ? `[Agent hand-off] ${lastSpeakerName} tagged you (@${nextAgent.slug}) in their reply above. Answer what they asked of you, in your own voice — stay concise and don't repeat what was already said.`
                : tagged?.by === "user"
                  ? `[Agent hand-off] The user tagged you (@${nextAgent.slug}) in their message, and ${lastSpeakerName} has answered above. Now give your own reply to the user's message — stay concise and don't repeat what was already said.`
                  : `[Agent-to-agent follow-up] ${lastSpeakerName} just responded above. Contribute only your specialized perspective, corrections, or additional checks relevant to the user's request — stay concise and don't repeat what was already said.`;
            const follow = await streamOneTurn(handoffPrompt, nextAgent, false);
            lastSessionId = follow.finalSessionId;
            convo.push({
              role: "assistant",
              speaker: nextAgent.name,
              content: follow.text,
            });
            lastSpeakerId = nextAgent.id;
            lastSpeakerName = nextAgent.name;
            if (follow.stoppedEarly) break;
          }
          return lastSessionId;
        };

        await runTurns({
          canFollowUp,
          first: () =>
            streamOneTurn(
              message,
              activeAgent,
              !canFollowUp,
              turnId.data,
              attached,
              refs,
            ),
          followUps,
          aborted: () => abort.signal.aborted,
          sendDone: (sessionId) =>
            send({ type: "done", session_id: sessionId }),
        });
      } catch (err) {
        await send({
          type: "error",
          error: err instanceof Error ? err.message : String(err),
        }).catch(() => {});
      } finally {
        clearInterval(heartbeat);
        saving?.finish();
        releaseSession();
      }
    }),
  );
});

// The chat list. With ?summary=1 each chat comes without its messages (and with a messageCount),
// which is what the web app loads at start; a chat's messages are fetched when it is opened.
app.get("/chat/history", (c) => {
  return c.json(
    c.req.query("summary") ? chatStore.summaries() : chatStore.list(),
  );
});

// A chat's /goal (agent/goal.ts), for the goal row when the chat is opened; `goal` events keep it current after.
app.get("/chat/goal/:sessionId", (c) =>
  c.json({ goal: goalStore(DATA_DIR).get(c.req.param("sessionId")) }),
);

app.get("/chat/history/:id", (c) => {
  const chat = chatStore.get(c.req.param("id"));
  return chat ? c.json(chat) : c.json({ error: "Chat not found" }, 404);
});

// Search chat titles and message text; the sidebar calls this as the user types.
app.get("/chat/search", async (c) => {
  const limit = Math.min(Math.max(1, Number(c.req.query("limit")) || 20), 50);
  return c.json({
    hits: await chatStore.search(c.req.query("q") ?? "", { limit }),
  });
});

app.put("/chat/history", async (c) => {
  const body = await c.req.json<unknown>();

  const chats = Array.isArray(body)
    ? body
    : typeof body === "object" &&
        body !== null &&
        Array.isArray((body as { chats?: unknown }).chats)
      ? (body as { chats: unknown[] }).chats
      : null;

  if (!chats) {
    return c.json(
      { error: "Expected an array of chats or { chats: [...] }" },
      400,
    );
  }

  // Saves the chats given; chats left out are kept (only DELETE /chat/history/:id removes one).
  const saved = chatStore.upsertMany(chats);
  return c.json({ status: "saved", count: saved.length });
});

// Single-chat upsert — avoids shipping the whole history on every change.
app.put("/chat/history/:id", async (c) => {
  const id = c.req.param("id");
  if (chatStore.isDeleted(id))
    return c.json({ error: "Chat was deleted" }, 410);
  const body = await c.req.json<Record<string, unknown>>();
  const saved = chatStore.upsert({ ...body, id });
  if (!saved) return c.json({ error: "Invalid chat record" }, 400);
  // Messages saved over a chat that changed since the copy they came from (a CLI turn, another tab): nothing was
  // written; the stored chat comes back for the tab to take (docs/design/cli.md §3.2).
  if (isStaleSave(saved))
    return c.json(
      {
        code: "stale",
        error: "This chat changed since this copy was loaded.",
        chat: saved.chat,
      },
      409,
    );
  return c.json({ status: "saved", id, revision: saved.revision ?? 0 });
});

app.delete("/chat/history/:id", (c) => {
  const id = c.req.param("id");
  const chat = chatStore.get(id);
  // A chat the server runs by itself (a task's run) can be deleted only by a tab that was given it: the request
  // must name its session, which the web app sends for every chat it has. A tab that never heard of the chat
  // has no way to (chat/background.ts mayDeleteChat).
  if (!mayDeleteChat(chat, c.req.query("session_id")))
    return c.json(
      {
        error:
          "This chat is a background run; deleting it takes its session id.",
        code: "session_required",
      },
      409,
    );
  const sessionId = chat?.sessionId || c.req.query("session_id");
  if (sessionId) markSessionDeleted(sessionId);
  const deletedResults = sessionId ? deleteResultsForSession(sessionId) : 0;
  if (sessionId) deleteArtifactsForSession(sessionId);
  if (sessionId) clearSession(sessionId);
  // PII mode: a deleted chat's switch, tokens and values go with it.
  if (sessionId) piiService()?.forget(sessionId);
  // The journal's line for it goes too (its tokens would mean nothing once the vault rows are gone).
  journal.forget(id);
  const removed = chatStore.remove(id);
  return c.json({
    status: removed ? "deleted" : "not_found",
    id,
    deleted_results: deletedResults,
  });
});

// A deleted folder's boards are unfiled with its chats (boardsService is made further down; called only on a request).
app.route("/chat", chatFolderRoutes(chatStore, chatFolderStore, {}, (folderId) => boardsService.unfileFolder(folderId)));
app.route("/chat/attachments/", attachmentRoutes(attachmentStore));

// The tools the user can point a message at (the composer's "Use a tool"), by group. Includes MCP and custom tools.
// With ?env=<key> (Settings → Tools) each group also says whether it can work in that environment and why,
// each tool carries its whole description, and configured MCP servers without tools are listed too.
app.get("/chat/tools", (c) => {
  const envKey = c.req.query("env");
  if (envKey !== undefined) {
    const base = getSettings();
    const key = envKey.trim() || "default";
    if (key !== "default" && !base.environments[key])
      return c.json({ error: `Unknown environment "${key}"` }, 404);
    const groups = toolGroupReport(getToolGroups(), {
      settings: settingsForEnv(base, key === "default" ? null : key),
      envKey: key,
      repos: discoverRepos(),
      mcpServers: mcpServerList().servers,
    });
    // PII mode: what each group's tools are given in a chat that is in it (values or tokens), with the default,
    // so the page can show and change it. Settings only; the same in every environment.
    const piiSettings = piiService()?.settings();
    const withPolicy = piiSettings
      ? groups.map((g) => ({
          ...g,
          pii: {
            policy: toolPolicyOf(piiSettings, g.id),
            default: defaultToolPolicy(g.id),
          },
        }))
      : groups;
    return c.json({
      env: {
        key,
        name:
          key === "default" ? "Default" : (base.environments[key]?.name ?? key),
      },
      groups: withPolicy,
    });
  }
  const groups = getToolGroups().map((g) => ({
    id: g.id,
    title: groupTitle(g.id),
    description: g.id === CORE_GROUP ? "always available" : g.description,
    tools: g.tools
      .filter((t) => t.name !== LOAD_TOOLS_TOOL_NAME)
      .map((t) => ({
        name: t.name,
        title: toolTitle(t.name),
        description: (t.description ?? "").split(/(?<=\.)\s/)[0].slice(0, 200),
      })),
  }));
  return c.json({ groups: groups.filter((g) => g.tools.length > 0) });
});

app.delete("/chat/session/:id", (c) => {
  const id = c.req.param("id");
  markSessionDeleted(id);
  const deletedResults = deleteResultsForSession(id);
  deleteArtifactsForSession(id);
  clearSession(id);
  // PII mode: a dropped quick chat's vault goes with it (one saved as a chat keeps its session, so its vault).
  piiService()?.forget(id);
  return c.json({
    status: "cleared",
    session_id: id,
    deleted_results: deletedResults,
  });
});

app.post("/chat/title", async (c) => {
  const body = await c.req.json<{
    user_message: string;
    assistant_response: string;
    session_id?: string;
  }>();
  // PII mode: the title is written for a chat, so it is asked for under that chat's scope (its tokens, its
  // known values); the title that comes back has its values restored. Without a session id, or outside PII
  // mode, this is the plain call.
  const title = await withPiiForSession(
    typeof body.session_id === "string" ? body.session_id : undefined,
    () => generateChatTitle(body.user_message, body.assistant_response),
  );
  return c.json({ title });
});

app.post("/chat/edit-suggestions", async (c) => {
  const body = await c.req
    .json<{ kind?: unknown; title?: unknown; content?: unknown }>()
    .catch(() => ({}));
  const { kind, title, content } = body as {
    kind?: unknown;
    title?: unknown;
    content?: unknown;
  };
  if (
    (kind !== "sop" && kind !== "skill") ||
    typeof title !== "string" ||
    typeof content !== "string"
  ) {
    return c.json(
      { error: "kind ('sop' | 'skill'), title and content are required" },
      400,
    );
  }
  if (title.length > 500 || content.length > 200_000)
    return c.json({ error: "document too large" }, 413);

  const modelId = await resolveTaskModelId(getSettings(), "doc_review");
  const key = editSuggestionKey(kind, title, content, modelId);
  const cached = getCachedEditSuggestions(key);
  if (cached) return c.json({ suggestions: cached, cached: true });

  const suggestions = await generateEditSuggestions(
    kind,
    title,
    content,
    modelId,
  );
  if (suggestions.length > 0) setCachedEditSuggestions(key, suggestions);
  return c.json({ suggestions, cached: false });
});

app.post("/chat/sop", async (c) => {
  const body = await c.req.json<{ description: string }>();
  try {
    const sopData = await extractSopFromChat(body.description);
    const id = await sopStore.save({
      title: sopData.title,
      description: sopData.description,
      content: sopData.content,
      steps: sopData.steps.map((s) => s.action),
      tags: sopData.tags,
    });
    return c.json({ sop_id: id, title: sopData.title, status: "saved" });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : "SOP extraction failed" },
      500,
    );
  }
});

// ---------------------------------------------------------------------------
// SOP CRUD
// ---------------------------------------------------------------------------

app.get("/sop/", (c) => {
  const sops = sopStore.list();
  console.log(`[sop] list() → ${sops.length} SOPs`);
  return c.json(sops);
});

app.get("/sop/search", async (c) => {
  const q = c.req.query("q") ?? "";
  const limit = parseInt(c.req.query("limit") ?? "5", 10);
  const results = await sopStore.search(q, limit);
  return c.json(results);
});

app.get("/sop/:id", (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const sop = sopStore.get(id);
  if (!sop) return c.json({ error: "SOP not found" }, 404);
  return c.json(sop);
});

app.post("/sop/", async (c) => {
  const body = await c.req.json<{
    title: string;
    description?: string;
    content: string;
    steps?: string[];
    tags?: string[];
  }>();
  const id = await sopStore.save(body);
  return c.json({ sop_id: id, status: "created" }, 201);
});

app.delete("/sop/:id", (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const deleted = sopStore.delete(id);
  if (!deleted) return c.json({ error: "SOP not found" }, 404);
  return c.json({ status: "deleted", sop_id: id });
});

app.patch("/sop/:id", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const body = await c.req.json<{
    title?: string;
    description?: string;
    content?: string;
    steps?: string[];
    tags?: string[];
  }>();
  const updated = await sopStore.update(id, body);
  if (!updated) return c.json({ error: "SOP not found" }, 404);
  return c.json({ status: "updated", sop_id: id });
});

app.post("/sop/:id/duplicate", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const newId = await sopStore.duplicate(id);
  if (newId === null) return c.json({ error: "SOP not found" }, 404);
  return c.json({ status: "duplicated", sop_id: newId }, 201);
});

app.post("/sop/:id/approve-draft", async (c) => {
  const id = parseInt(c.req.param("id"), 10);
  const draft = getPendingDraft(id);
  if (!draft) return c.json({ error: "No pending draft for this SOP" }, 404);
  const updated = await sopStore.update(id, draft);
  if (!updated) return c.json({ error: "SOP not found" }, 404);
  clearPendingDraft(id);
  const sop = sopStore.get(id);
  return c.json({ status: "approved", sop_id: id, sop });
});

app.delete("/sop/:id/draft", (c) => {
  const id = parseInt(c.req.param("id"), 10);
  clearPendingDraft(id);
  return c.json({ status: "discarded", sop_id: id });
});

// ---------------------------------------------------------------------------
// Environment CRUD
// ---------------------------------------------------------------------------

app.get("/env/", (c) => {
  const cfg = getSettings();
  const activeKey = getActiveEnv() ?? "default";
  const envs = [
    {
      key: "default",
      name: "Default",
      isActive: activeKey === "default",
      overrides: [] as string[],
    },
    ...Object.entries(cfg.environments).map(([key, env]) => ({
      key,
      name: env.name ?? key,
      isActive: activeKey === key,
      overrides: Object.keys(env).filter((k) => k !== "name"),
    })),
  ];
  return c.json(envs);
});

app.get("/env/active", (c) => {
  const cfg = getSettings();
  const activeKey = getActiveEnv() ?? "default";
  const env = activeKey === "default" ? null : cfg.environments[activeKey];
  return c.json({
    key: activeKey,
    name: env?.name ?? activeKey,
  });
});

app.post("/env/active", async (c) => {
  const body = await c.req.json<{ key: string }>();
  const cfg = getSettings();
  if (body.key !== "default" && !cfg.environments[body.key]) {
    return c.json({ error: `Unknown environment "${body.key}"` }, 400);
  }
  setActiveEnv(body.key === "default" ? null : body.key);
  return c.json({ ok: true, key: body.key });
});

// ---------------------------------------------------------------------------
// Skills (folders on disk; see skill/routes.ts)
// ---------------------------------------------------------------------------

// Trailing slash so the list/create routes answer at /skill/ (matching /sop/).
app.route("/skill/", skillRoutes(skillStore));

// Auto-capture: extract a structured Skill from a description or chat transcript.
app.post("/chat/skill", async (c) => {
  const body = await c.req.json<{ description: string }>();
  try {
    const skillData = await extractSkillFromChat(body.description);
    const created = skillStore.create({
      title: skillData.title,
      description: skillData.description,
      content: skillData.content,
    });
    return c.json(skillToJson(created), 201);
  } catch (err) {
    return skillErrorResponse(c, err);
  }
});

// ---------------------------------------------------------------------------
// Memory CRUD
// ---------------------------------------------------------------------------

app.get("/memory/", (c) => {
  return c.json(memoryStore.all());
});

app.post("/memory/", async (c) => {
  const body = await c.req.json<{
    key: string;
    value: string;
    kind?: MemoryKind;
    category?: string;
    tags?: string[];
  }>();
  if (!body.key || !body.value) {
    return c.json({ error: "key and value are required" }, 400);
  }
  memoryStore.save(
    body.key,
    body.value,
    body.tags ?? [],
    body.category ?? "general",
    { kind: body.kind },
  );
  return c.json({ status: "saved", key: body.key }, 201);
});

app.delete("/memory/:key", (c) => {
  const key = c.req.param("key");
  const deleted = memoryStore.forget(key);
  if (!deleted) return c.json({ error: "Memory not found" }, 404);
  return c.json({ status: "deleted", key });
});

// ---------------------------------------------------------------------------
// Knowledge Base (RAG) & Custom Agents
// ---------------------------------------------------------------------------

// Trailing slashes so list/create routes answer at /knowledge/ and /agents/ (matching /sop/ and /skill/).
app.route("/knowledge/", knowledgeRoutes(knowledgeStore));
// Every /code/ route answers 404 until [code] lists a repo (code/routes.ts).
app.route(
  "/code/",
  codeRoutes({
    runner: () => codeService.runner(),
    enabled: () => codeService.enabled(),
  }),
);
app.route("/agents/", agentRoutes(agentStore));
// Dictation's vocabulary prompt (speech/vocabulary.ts): spellings the local transcriber is given with each recording.
// Names only, read at most every 10 s; it never leaves this machine.
app.route(
  "/speech/",
  speechRoutes({
    vocabulary: () => ({
      glossary: memoryStore
        .all()
        .filter((m) => m.kind === "acronym" || m.kind === "term")
        .slice(0, 80),
      agents: agentStore.list().map((a) => a.name),
      connections: listConnections(getSettings()).connections.map(
        (conn) => conn.name,
      ),
      tasks: tasksService
        .list({ status: "open" })
        .tasks.slice()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 5)
        .map((t) => formatTaskRef(t)),
    }),
  }),
);
// The user's name, for greetings and the system prompt.
app.route("/profile/", profileRoutes());
// PII mode: its settings (Settings → Privacy) and each chat's switch (the chat's ⋯ menu). Names only: connections
// and MCP servers are listed so their columns and policies can be set, never hosts, credentials or vault values.
// Chats from before PII mode are scanned and protected here too (pii/migrate.ts): their session files and their
// calls in the investigation log, never chats.db; history.db is only opened when it already exists.
const piiMigration = new PiiMigration({
  service: piiService,
  sessionsDir: joinPath(DATA_DIR, "sessions"),
  chats: () => chatStore.summaries(),
  log: () =>
    fileExists(joinPath(DATA_DIR, "history.db"))
      ? investigationLog(DATA_DIR)
      : null,
  isRunning: isSessionRunning,
});
app.route(
  "/pii/",
  piiRoutes({
    service: piiService,
    migration: () => piiMigration,
    connections: (envKey) =>
      listConnections(
        settingsForEnv(getSettings(), envKey === "default" ? null : envKey),
      ).connections.map((conn) => conn.name),
    mcpServers: () => mcpServerList().servers.map((s) => s.name),
  }),
);
// Notes: a folder of Markdown files (`[notes] dir`, else DATA_DIR/notes). Built on the first request, and even
// then nothing is created (no folder, no notes.db) until a note is written or the folder is already there.
let notesService: NotesService | null = null;
app.route(
  "/notes/",
  notesRoutes(
    () =>
      (notesService ??= new NotesService({
        ...notesLocation(DATA_DIR, settings.notes.dir),
        watch: true,
      })),
  ),
);
// Tasks: todos and reminders (tasks.db). Nothing is created until the first task is; once there is a database the
// reminder scheduler runs from start-up (tasksService.start() below), so a reminder missed while Rye was stopped
// goes out then, marked late.
//
// Background runs (chat/background.ts): a chat the server runs by itself, with no tab behind it. A task given to
// Rye or an agent is one (tasks/runs.ts). Each turn is the agent loop itself, on the agent's own model when it has
// one, in the user's current environment. RYE_TASKS_FAKE_MODEL=1 (test-only, ignored unless exactly "1") puts a
// scripted run in the loop's place, so the Tasks page can be looked at without a model (tasks/fake-agent.ts).
const fakeTaskModel = process.env[FAKE_TASK_MODEL_ENV] === "1";
if (fakeTaskModel)
  console.warn(
    `[tasks] ${FAKE_TASK_MODEL_ENV}=1: task runs are scripted (test use only; no model is called).`,
  );
const backgroundRuns = new BackgroundRuns({
  chats: chatStore,
  runTurn: agentTurns({
    run: fakeTaskModel
      ? fakeTaskAgent()
      : ({ sessionId, message, turnId, model, agent }) =>
          runAgent(
            sessionId,
            message,
            sopStore,
            memoryStore,
            undefined,
            skillStore,
            model,
            turnId,
            knowledgeStore,
            agent,
          ),
    agent: (id) => agentStore.get(id),
    envKey: () => getGlobalActiveEnv(),
  }),
  maxParallel: () => getSettings().tasks.max_parallel,
  // After a restart, the task's run still says who was working in its chat.
  context: (chatId) => tasksService.runs?.contextFor(chatId) ?? null,
});
// Shown as a plain conversation; a message sent into it (an answer, Continue) is found by its session.
chatKinds.register(runChatKind(backgroundRuns), { bySession: true });
// Stop, from the run's own chat. Closing the tab that follows a run never stops it; this does.
app.post("/chat/runs/:id/stop", (c) => {
  const refused = refuseForeignWrite(c);
  if (refused) return refused;
  return c.json({ stopped: backgroundRuns.stop(c.req.param("id")) });
});
// A subagent's live question (its MCP approval): answered here while the run goes on. 404 when it no longer waits
// (answered, withdrawn when the subagent's time ran out, or its run is over).
app.post("/chat/approvals/:promptId", async (c) => {
  const refused = refuseForeignWrite(c);
  if (refused) return refused;
  const body = (await c.req.json().catch(() => null)) as {
    answer?: unknown;
    session_id?: unknown;
  } | null;
  const answer = typeof body?.answer === "string" ? body.answer.trim() : "";
  if (!answer) return c.json({ error: "answer is required" }, 400);
  const sessionId =
    typeof body?.session_id === "string" ? body.session_id : undefined;
  const result = answerSubagentPrompt(
    c.req.param("promptId"),
    sessionId,
    answer,
  );
  return result === "ok"
    ? c.json({ ok: true })
    : c.json(
        {
          code: "not_waiting",
          error: "That question is no longer waiting for an answer.",
        },
        404,
      );
});
const tasksService = createTasksService(DATA_DIR, {
  nativeNotifications: settings.tasks.native_notifications,
  alsoRunning: () => [...savingChats],
  agents: () => agentStore.list(),
  background: backgroundRuns,
  agentModel: (id) => agentStore.get(id)?.model || undefined,
  // What a task's links point at, read in for the agent that runs it: a chat's last reply, a note's text.
  readLink: (link) => {
    try {
      if (link.type === "chat")
        return (
          lastReplyText(
            (chatStore.get(link.ref)?.messages ?? []) as RunMessage[],
          ) || null
        );
      if (link.type === "note")
        return (notesService ??= new NotesService({
          ...notesLocation(DATA_DIR, settings.notes.dir),
          watch: true,
        })).read(link.ref).content;
    } catch {
      // A note that moved, a chat that was deleted: the link is named without its text.
    }
    return null;
  },
});
app.route(
  "/tasks/",
  tasksRoutes(() => tasksService),
);
// Setup and the first run (setup/, docs/design/onboarding.md): checks, Ollama, model downloads, starter kits. Looking
// writes nothing; setup-state.json and the app's settings change only on the user's clicks.
const setup = createSetup({
  chatCount: () => chatStore.count(),
  databases: async () =>
    (await checkDatabases(getEffectiveSettings()))
      .filter((d) => d.configured !== false)
      .map((d) => ({
        name: d.name,
        ok: d.ok,
        ...(d.error ? { error: d.error } : {}),
      })),
  copilot: hasCopilotSignIn,
  tasks: () => tasksService,
  agents: agentStore,
  notes: () =>
    (notesService ??= new NotesService({
      ...notesLocation(DATA_DIR, settings.notes.dir),
      watch: true,
    })),
});
app.route("/setup/", setup.routes);
// Bites: identifiers Rye underlines in the chat, with a read-only lookup for the card (docs/design/bites.md).
// bites.db is created by the first bite saved. A lookup never calls a model and writes nothing; the benchmark's
// fixture serves every connection when, and only when, it is asked for (as for the SQL tools).
const bitesService = new BitesService({
  dbPath: joinPath(DATA_DIR, "bites.db"),
  driver: (conn) => benchFixtureDriver() ?? driverFor(conn.type),
  // The column picker and the authoring chat read the knowledge map's catalog as it is: never opened (and so never
  // created) when relations.db doesn't exist yet, and never built from here.
  catalog: () =>
    fileExists(joinPath(DATA_DIR, "relations.db")) ? knowledgeMap() : null,
  // A bite the agent saved in a chat is listed with that chat ("Made by Rye in …").
  chatForSession: (sessionId) => {
    const chat = chatStore.getBySession(sessionId);
    return chat ? { id: chat.id, title: chat.title } : undefined;
  },
});
app.route(
  "/bites/",
  bitesRoutes(() => bitesService),
);
// The bite tools (any chat's `bites` group, and the authoring chat's catalog) save through the same service and
// checks as the routes.
setBiteToolService(bitesService);
// Boards (docs/design/board.md): cards and links an investigation is built on, each board with a docked chat (an
// ordinary chat whose server-owned board_id is set here). board.db is created by the first board.
const boardsService = new BoardsService({
  dbPath: joinPath(DATA_DIR, "board.db"),
  chats: {
    create: (boardId, title) => {
      const id = crypto.randomUUID();
      // The session id is known from the start, so the loop finds the board on the chat's first turn.
      const made = chatStore.createBoardChat(
        {
          id,
          title,
          sessionId: crypto.randomUUID(),
          messages: [],
          updatedAt: Date.now(),
        },
        boardId,
      );
      return made?.id ?? null;
    },
    setBoard: (chatId, boardId) => void chatStore.setBoardId(chatId, boardId),
    exists: (chatId) => chatStore.get(chatId) !== null,
  },
  // A stored result pinned to a board is copied whole (rows as the user sees them) with the call that made it.
  result: (id, sessionId) => {
    const stored = getResult(id, sessionId);
    if (!stored || stored.kind !== "table") return null;
    const sid = stored.sessionId ?? sessionId;
    const origin = sid
      ? resultOrigin(getSession(sid), id, (text) =>
          restoredFromSession(sid, text),
        )
      : undefined;
    return {
      label: stored.label,
      kind: stored.kind,
      columns: stored.columns,
      rows: stored.rows,
      createdAt: stored.createdAt,
      ...(origin ? { origin } : {}),
    };
  },
  // An image or file dropped on a board is uploaded as a chat attachment first; the card takes what the store read.
  attachment: (id) => {
    const att = attachmentStore.get(id);
    return att ? { name: att.name, mime: att.mime, kind: att.kind, size: att.size, pages: att.pages, text: att.kind === "image" ? null : attachmentStore.text(id) } : null;
  },
  // An address the user added: its page's Open Graph data, the picture kept as an attachment (boards/link-preview.ts).
  // Only that address leaves this machine, in PII mode too: it is the user's own link, never chat text.
  linkPreview: async (url) => {
    const read = await fetchLinkPreview(url, { loopbackPort: testLoopbackPort() });
    if (!read) return null;
    let image: string | undefined;
    if (read.image) {
      const stored = await attachmentStore.add(read.image.name, read.image.bytes);
      if (!("error" in stored)) image = stored.id;
    }
    return {
      host: read.host,
      ...(read.title ? { title: read.title } : {}),
      ...(read.description ? { description: read.description } : {}),
      ...(read.site ? { site: read.site } : {}),
      ...(image ? { image, imageKind: read.image!.kind } : {}),
      fetchedAt: Date.now(),
    };
  },
  log: (line) => console.log(`[${new Date().toISOString()}] ${line}`),
});
boardAttachmentIds = () => boardsService.referencedAttachmentIds();
app.route(
  "/boards/",
  boardRoutes(() => boardsService, {
    pinSource: (_resultId, sessionId) => {
      const chat = chatStore.getBySession(sessionId);
      return chat ? { chatId: chat.id, chatTitle: chat.title } : null;
    },
    folderExists: (folderId) => chatFolderStore.get(folderId) !== null,
  }),
);
// A deleted chat leaves its board (the cards stay).
chatStore.onRemoved = (chatId) => boardsService.chatRemoved(chatId);
setBoardAgentSource({
  service: boardsService,
  chatOfSession: (sessionId) => chatStore.getBySession(sessionId)?.id ?? null,
  describe: (id) => attachmentStore.get(id)?.caption ?? null,
});
// Notes and chats the user names in a message (the composer's pills, [[note:…|…]] and [[chat:…|…]]) are read in for
// the model here (agent/references.ts). Reading a note never creates the vault: a missing one just can't be read.
// A bite the user asks about ("Ask about this" on its card) is read by id: its name, description and columns, never a lookup.
setReferenceSources({
  bite: (id) => bitesService.get(id),
  // A board card selected into the composer: its line and text (never creates board.db).
  boardCard: (board, card) => referencedCard(board, card),
  note: (path) => {
    const file = (notesService ??= new NotesService({
      ...notesLocation(DATA_DIR, settings.notes.dir),
      watch: true,
    })).read(path);
    return { path: file.path, title: file.title, content: file.content };
  },
  // A tagged chat's gist (agent/references.ts chatNote): its messages from chats.db (as the user reads them) and the
  // summary its session's last compaction wrote (stored with that chat's tokens in PII mode: their values put back,
  // for this chat's guard to mask again).
  chat: (id) => {
    const chat = chatStore.get(id);
    if (!chat) return null;
    // A code chat: its session's gist from code.db and its event log (agent/references.ts codeChatNote). A code chat
    // means code.db exists, so this never creates it; nothing is run.
    let code: CodeChatGist | null = null;
    if (chat.kind === "code" && fileExists(CODE_DB_FILE)) {
      try {
        code = codeService.runner().gistForChat(chat.id);
      } catch {
        code = null;
      }
    }
    const summary =
      !code && chat.sessionId
        ? compactionSummary(getSession(chat.sessionId))
        : undefined;
    return {
      ...(code ? { code } : {}),
      id: chat.id,
      title: chat.title || "Untitled chat",
      sessionId: chat.sessionId,
      updatedAt: chat.updatedAt,
      lines: chatLines(
        chat.messages ?? [],
        (agentId) => agentStore.get(agentId)?.name,
      ),
      ...(summary
        ? { summary: restoredFromSession(chat.sessionId, summary) }
        : {}),
    };
  },
});
// The agent's task tools work on the same list, and link a task made in a chat back to that chat.
setTaskToolService({
  tasks: tasksService,
  chatForSession: (sessionId) => {
    const chat = chatStore.getBySession(sessionId);
    return chat ? { id: chat.id, title: chat.title } : undefined;
  },
});

// ---------------------------------------------------------------------------
// Connector status
// ---------------------------------------------------------------------------

interface ConnectorStatus {
  name: string;
  ok: boolean;
  error?: string;
  /** False when nothing is set up for it (drawn grey in the chat header's ring, not red). */
  configured?: boolean;
}

const NOT_CONFIGURED = "Not configured";

/** One status per SQL connection of the active environment (MySQL and Postgres alike). */
async function checkDatabases(
  cfg: ReturnType<typeof getSettings>,
): Promise<ConnectorStatus[]> {
  const { connections, problems } = listConnections(cfg);
  // The old [mysql] section keeps the label it always had.
  const label = (name: string, type: "mysql" | "postgres") =>
    name === LEGACY_MYSQL_NAME ? "MySQL" : `${engineName(type)} · ${name}`;
  const broken: ConnectorStatus[] = problems.map((p) => ({
    name: `Database · ${p.name}`,
    ok: false,
    error: p.problem,
  }));
  const configured = connections.filter(
    (c) => c.name !== LEGACY_MYSQL_NAME || c.database,
  );
  if (configured.length === 0 && broken.length === 0)
    return [
      {
        name: "Databases",
        ok: false,
        error: NOT_CONFIGURED,
        configured: false,
      },
    ];
  const checked = await Promise.all(
    configured.map(async (conn): Promise<ConnectorStatus> => {
      const looksUnresolved =
        /\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|^[A-Z_][A-Z0-9_]*$/.test(
          conn.password,
        );
      console.log(
        `[checkDatabase] ${conn.name} type=${conn.type} host=${conn.host} port=${conn.port} user=${conn.user} password_set=${conn.password ? "yes" : "no"} password_placeholder=${looksUnresolved} database=${conn.database} ssl=${conn.ssl}`,
      );
      try {
        await driverFor(conn.type).ping(conn, 4000);
        return { name: label(conn.name, conn.type), ok: true };
      } catch (err) {
        return {
          name: label(conn.name, conn.type),
          ok: false,
          error: errorText(err),
        };
      }
    }),
  );
  return [...checked, ...broken];
}

async function checkAWS(
  cfg: ReturnType<typeof getSettings>["aws"],
): Promise<ConnectorStatus> {
  const profile = cfg.profile || "default";
  const usingExplicit = !!(cfg.access_key_id && cfg.secret_access_key);
  console.log(
    `[checkAWS] region=${cfg.region} profile=${profile} explicit_key=${usingExplicit}`,
  );
  try {
    const { CloudWatchLogsClient, DescribeLogGroupsCommand } =
      await import("@aws-sdk/client-cloudwatch-logs");
    const { fromSSO } = await import("@aws-sdk/credential-provider-sso");
    const baseCredentials = usingExplicit
      ? {
          accessKeyId: cfg.access_key_id!,
          secretAccessKey: cfg.secret_access_key!,
        }
      : fromSSO({ profile });
    // wrap to log what credentials actually resolve to
    const credentials = usingExplicit
      ? baseCredentials
      : async () => {
          const creds = await (
            baseCredentials as () => Promise<{
              accessKeyId: string;
              sessionToken?: string;
              expiration?: Date;
            }>
          )();
          console.log(
            `[checkAWS] resolved key=${creds.accessKeyId.slice(0, 8)}... session=${!!creds.sessionToken} expires=${creds.expiration?.toISOString() ?? "n/a"}`,
          );
          return creds;
        };
    const client = new CloudWatchLogsClient({
      region: cfg.region,
      credentials: credentials as never,
    });
    await client.send(new DescribeLogGroupsCommand({ limit: 1 }));
    console.log("[checkAWS] ✓ success");
    return { name: "AWS", ok: true };
  } catch (err) {
    console.log(
      `[checkAWS] ✗ error: ${err instanceof Error ? err.message : String(err)}`,
    );
    // Nothing named and the default profile didn't answer: AWS isn't set up, rather than broken.
    if (!usingExplicit && !cfg.profile)
      return {
        name: "AWS",
        ok: false,
        error: `${NOT_CONFIGURED} (no profile or keys, and the default profile didn't answer)`,
        configured: false,
      };
    return {
      name: "AWS",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkJira(
  cfg: ReturnType<typeof getSettings>["jira"],
): Promise<ConnectorStatus> {
  console.log(`[checkJira] url=${cfg.url}`);
  if (!cfg.url || !cfg.email || !cfg.api_token)
    return {
      name: "Jira",
      ok: false,
      error: NOT_CONFIGURED,
      configured: false,
    };
  try {
    const auth = Buffer.from(`${cfg.email}:${cfg.api_token}`).toString(
      "base64",
    );
    // const resp = await fetch(`${cfg.url.replace(/\/$/, "")}/rest/api/3/myself`, {
    const resp = await fetch(
      `${cfg.url.replace(/\/$/, "")}/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS%2CEDIT_ISSUES`,
      {
        headers: { Authorization: `Basic ${auth}`, Accept: "application/json" },
        signal: AbortSignal.timeout(4000),
      },
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return { name: "Jira", ok: true };
  } catch (err) {
    return {
      name: "Jira",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkGit(
  cfg: ReturnType<typeof getSettings>["git"],
): Promise<ConnectorStatus> {
  if (!cfg.bitbucket_url || !cfg.bitbucket_token)
    return {
      name: "Git/Bitbucket",
      ok: false,
      error: NOT_CONFIGURED,
      configured: false,
    };
  try {
    const resp = await fetch(
      `${cfg.bitbucket_url.replace(/\/$/, "")}/rest/api/1.0/application-properties`,
      {
        headers: {
          Authorization: `Bearer ${cfg.bitbucket_token}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(4000),
      },
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return { name: "Git/Bitbucket", ok: true };
  } catch (err) {
    return {
      name: "Git/Bitbucket",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkLLM(
  cfg: ReturnType<typeof getSettings>,
  provider: LlmProvider,
): Promise<ConnectorStatus> {
  if (provider === "ollama") {
    try {
      const resp = await fetch(`${cfg.ollama.base_url}/api/tags`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return { name: "Ollama", ok: true };
    } catch (err) {
      return {
        name: "Ollama",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  // Copilot — check token fetch
  try {
    await getCopilotBearerToken();
    return { name: "Copilot", ok: true };
  } catch (err) {
    return {
      name: "Copilot",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Claude harness — Claude Code must start and be signed in. */
async function checkClaudeHarness(): Promise<ConnectorStatus> {
  try {
    const { account } = await claudeHarnessInfo();
    return account
      ? { name: "Claude", ok: true }
      : {
          name: "Claude",
          ok: false,
          error:
            "Claude Code isn't signed in. Run `claude` and use /login, or set ANTHROPIC_API_KEY.",
        };
  } catch (err) {
    return {
      name: "Claude",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// `?env=<key>` checks that environment's connections (the chat header shows the chat's own); without it, the active one.
app.get("/status", async (c) => {
  const envKey = c.req.query("env")?.trim();
  let cfg = getEffectiveSettings();
  if (envKey) {
    const base = getSettings();
    if (envKey !== "default" && !base.environments[envKey])
      return c.json({ error: `Unknown environment "${envKey}"` }, 404);
    cfg = settingsForEnv(base, envKey === "default" ? null : envKey);
  }
  const results = await Promise.allSettled([
    ...(cfg.harness === "claude" ? [checkClaudeHarness()] : []),
    ...cfg.llm_provider.map((p) => checkLLM(cfg, p)),
    checkDatabases(cfg),
    checkAWS(cfg.aws),
    checkJira(cfg.jira),
    checkGit(cfg.git),
  ]);
  // The database check returns one status per connection; the others return one each.
  const statuses = results.flatMap((r): ConnectorStatus[] =>
    r.status === "fulfilled"
      ? [r.value].flat()
      : [{ name: "unknown", ok: false, error: String(r.reason) }],
  );
  return c.json(statuses);
});

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------

/** Every server in mcp.json (disabled and invalid ones included) with how its connection is doing. */
function mcpServerList() {
  const statuses = new Map(getServerStatuses().map((s) => [s.name, s]));
  let entries: McpServerEntry[] = [];
  let fileError: string | undefined;
  try {
    entries = listMcpServerEntries();
  } catch (err) {
    fileError = err instanceof Error ? err.message : String(err);
  }
  const servers = entries.map((entry) => {
    const status = statuses.get(entry.name);
    return {
      name: entry.name,
      disabled: entry.disabled,
      problems: entry.problems,
      // As written in the file: secrets there are ${ENV} references, which is what the editor should show.
      config: entry.config,
      transport: entry.config.url
        ? (entry.config.transport ?? "http")
        : entry.config.command
          ? "stdio"
          : "unknown",
      connected: status?.connected ?? false,
      toolCount: status?.toolCount ?? 0,
      tools: getServerTools(entry.name),
      ...(status?.error ? { error: status.error } : {}),
      ...(status?.connecting ? { connecting: true } : {}),
      ...(entry.config.auth ? { auth: entry.config.auth } : {}),
      ...(status?.authRequired
        ? { authRequired: true, authorizeUrl: status.authorizeUrl }
        : {}),
    };
  });
  return {
    config_file: MCP_CONFIG_FILE,
    servers,
    ...(fileError ? { error: fileError } : {}),
  };
}

/**
 * Changing mcp.json decides which commands this machine runs, so these routes only answer the
 * app itself: a JSON body (which a web page on another site can't send without a preflight
 * that CORS refuses) and, when the browser says where the request came from, a local origin.
 */
function refuseForeignMcpWrite(c: Context): Response | null {
  if (
    !(c.req.header("content-type") ?? "")
      .toLowerCase()
      .startsWith("application/json")
  ) {
    return c.json({ error: "Send application/json." }, 415);
  }
  const origin = c.req.header("origin");
  if (origin) {
    let host = "";
    try {
      host = new URL(origin).hostname;
    } catch {
      // not a URL: refused below
    }
    if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host))
      return c.json({ error: "Not allowed from this origin." }, 403);
  }
  return null;
}

app.get("/mcp/servers", (c) => {
  return c.json(mcpServerList());
});

app.post("/mcp/reload", async (c) => {
  await reloadMcp();
  return c.json({ status: "reloaded", ...mcpServerList() });
});

// Add a server, or replace one (PUT). The definition is validated the same way as when the agent proposes one.
const saveMcpServer = async (c: Context, name: string, replace: boolean) => {
  const refused = refuseForeignMcpWrite(c);
  if (refused) return refused;
  const body = (await c.req.json().catch(() => null)) as {
    config?: unknown;
  } | null;
  if (!body || typeof body.config !== "object" || body.config === null)
    return c.json({ error: "Expected { config: { … } }." }, 400);
  try {
    writeMcpServer({
      name,
      config: body.config as McpServerDefinition,
      replace,
    });
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : String(err) },
      400,
    );
  }
  await reloadMcp();
  return c.json(mcpServerList(), replace ? 200 : 201);
};

app.post("/mcp/servers", async (c) => {
  const body = (await c.req.raw
    .clone()
    .json()
    .catch(() => null)) as { name?: unknown } | null;
  return saveMcpServer(
    c,
    typeof body?.name === "string" ? body.name.trim() : "",
    false,
  );
});

app.put("/mcp/servers/:name", (c) =>
  saveMcpServer(c, c.req.param("name"), true),
);

// Turn a server off or on without losing its definition.
app.patch("/mcp/servers/:name", async (c) => {
  const refused = refuseForeignMcpWrite(c);
  if (refused) return refused;
  const body = (await c.req.json().catch(() => null)) as {
    disabled?: unknown;
  } | null;
  if (typeof body?.disabled !== "boolean")
    return c.json({ error: "Expected { disabled: true | false }." }, 400);
  try {
    if (!setMcpServerDisabled(c.req.param("name"), body.disabled))
      return c.json({ error: "No such MCP server." }, 404);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : String(err) },
      400,
    );
  }
  await reloadMcp();
  return c.json(mcpServerList());
});

app.delete("/mcp/servers/:name", async (c) => {
  const refused = refuseForeignMcpWrite(c);
  if (refused) return refused;
  try {
    if (!removeMcpServer(c.req.param("name")))
      return c.json({ error: "No such MCP server." }, 404);
  } catch (err) {
    return c.json(
      { error: err instanceof Error ? err.message : String(err) },
      400,
    );
  }
  await reloadMcp();
  return c.json(mcpServerList());
});

app.get("/mcp/oauth/start/:server", (c) => {
  const pending = getMcpOAuthAuthorization(c.req.param("server"));
  if (!pending)
    return c.text(
      "No OAuth authorization is pending for this MCP server.",
      404,
    );
  return c.redirect(pending.authorizationUrl, 302);
});

app.get("/mcp/oauth/callback", async (c) => {
  const state = c.req.query("state") ?? "";
  const error = c.req.query("error");
  const code = c.req.query("code");
  const escapeHtml = (value: string) =>
    value.replace(
      /[&<>"']/g,
      (char) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[char]!,
    );
  const page = (title: string, message: string, ok: boolean) =>
    c.html(
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
        `<body style="font:16px system-ui;max-width:640px;margin:80px auto;padding:0 24px;background:#faf9f6;color:#24221f">` +
        `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${ok ? "<p>You can close this tab and return to Rye.</p><script>setTimeout(() => window.close(), 1500)</script>" : ""}</body></html>`,
      ok ? 200 : 400,
    );

  if (!state)
    return page(
      "OAuth failed",
      "The callback did not include a state value.",
      false,
    );
  if (error) {
    const server = cancelMcpOAuth(state);
    return page(
      "Authorization declined",
      server
        ? `Authorization for ${server} was not completed.`
        : "The OAuth state was invalid or expired.",
      false,
    );
  }
  if (!code)
    return page(
      "OAuth failed",
      "The callback did not include an authorization code.",
      false,
    );

  try {
    const status = await completeMcpOAuth(state, code);
    return page(
      "MCP connected",
      `${status.name} connected successfully with ${status.toolCount} tool${status.toolCount === 1 ? "" : "s"}.`,
      true,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return page("OAuth failed", message, false);
  }
});

// ---------------------------------------------------------------------------
// Stored query results
// ---------------------------------------------------------------------------

app.get("/result", (c) => {
  const sessionId = c.req.query("session_id");
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  return c.json({ results: listResults(sessionId) });
});

app.get("/result/:id", (c) => {
  const sessionId = c.req.query("session_id");
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  const result = getResult(c.req.param("id"), sessionId);
  if (!result) return c.json({ error: "Result not found or expired" }, 404);
  return c.json(result);
});

// Keep a result (which expires) as a CSV file in the same chat. JSON only, so another site can't post it without CORS.
app.post("/result/:id/save", (c) => {
  if (
    !(c.req.header("content-type") ?? "")
      .toLowerCase()
      .startsWith("application/json")
  ) {
    return c.json({ error: "Send application/json." }, 415);
  }
  const sessionId = c.req.query("session_id");
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  try {
    const saved = saveResultAsArtifact(c.req.param("id"), sessionId);
    return c.json(saved, saved.existing ? 200 : 201);
  } catch (err) {
    if (err instanceof ResultExportError)
      return c.json({ error: err.message }, err.status);
    if (err instanceof ArtifactError)
      return c.json({ error: err.message }, 400);
    throw err;
  }
});

// ---------------------------------------------------------------------------
// Artifacts (files the agent wrote for the user)
// ---------------------------------------------------------------------------

const ARTIFACT_MIME: Record<ArtifactFormat, string> = {
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  html: "text/html; charset=utf-8",
};

// Agent-written HTML runs in an opaque origin; scripts can't make requests, only <img> may load from https.
const ARTIFACT_HTML_CSP = [
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads",
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob: https:",
  "font-src data: 'self'",
  "media-src data: blob:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join("; ");

const ARTIFACT_FONT_PATH = "/artifact-font/allo.woff2";
const ARTIFACT_FONT_FILE = Bun.fileURLToPath(
  import.meta.resolve("allo-font/fonts/webfonts/AlloVariable.woff2"),
);
// :where() has zero specificity, so any font the page sets wins.
const ARTIFACT_FONT_STYLE =
  `<style>@font-face{font-family:"Allo";src:url("${ARTIFACT_FONT_PATH}") format("woff2");font-weight:100 900;font-style:normal;font-display:swap}` +
  `:where(html){font-family:"Allo",system-ui,sans-serif}</style>`;

// The app's Print button can't reach into the sandboxed preview, so it asks and the page prints itself.
const ARTIFACT_PRINT_LISTENER = `<script data-rye="print">addEventListener("message",function(e){if(e.data==="rye:print")print()})</script>`;

// Insert after <head>, <html> or the doctype; anything before the doctype would put the page in quirks mode.
// `theme` (the in-app preview passes the app's own) is set first, so the report kit's styles and chart defaults
// (artifacts/html-kit.ts) follow the app rather than the system.
function withArtifactFont(html: string, theme?: string): string {
  const head =
    themeScript(theme) + ARTIFACT_PRINT_LISTENER + ARTIFACT_FONT_STYLE;
  for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<!doctype[^>]*>/i]) {
    const m = re.exec(html);
    if (m) {
      const at = m.index + m[0].length;
      return html.slice(0, at) + head + html.slice(at);
    }
  }
  return head + html;
}

function artifactRequest(c: {
  req: {
    query: (k: string) => string | undefined;
    param: (k: string) => string;
  };
}) {
  const sessionId = c.req.query("session_id");
  if (!sessionId)
    return { error: "session_id is required", status: 400 as const };
  const artifact = getArtifact(c.req.param("id"), sessionId);
  if (!artifact) return { error: "Artifact not found", status: 404 as const };
  const v = c.req.query("version");
  const version = v === undefined ? undefined : Number(v);
  if (version !== undefined && !Number.isInteger(version))
    return { error: "Invalid version", status: 400 as const };
  const source = readArtifactSource(artifact, version);
  if (!source)
    return { error: "Version not found or expired", status: 404 as const };
  return { artifact, source };
}

app.get("/artifact", (c) => {
  const sessionId = c.req.query("session_id");
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  return c.json({ artifacts: listArtifacts(sessionId) });
});

app.get("/artifact/:id", (c) => {
  const sessionId = c.req.query("session_id");
  if (!sessionId) return c.json({ error: "session_id is required" }, 400);
  const artifact = getArtifact(c.req.param("id"), sessionId);
  if (!artifact) return c.json({ error: "Artifact not found" }, 404);
  return c.json(artifact);
});

app.get("/artifact/:id/content", (c) => {
  const r = artifactRequest(c);
  if ("error" in r) return c.json({ error: r.error }, r.status);
  return c.json({ version: r.source.version, content: r.source.content });
});

app.get("/artifact/:id/view", (c) => {
  const r = artifactRequest(c);
  if ("error" in r) return c.json({ error: r.error }, r.status);
  if (r.artifact.format !== "html")
    return c.json({ error: "Only HTML files can be viewed" }, 400);
  return c.body(
    withArtifactFont(expandHtmlKit(r.source.content), c.req.query("theme")),
    200,
    {
      "Content-Type": ARTIFACT_MIME.html,
      "Content-Security-Policy": ARTIFACT_HTML_CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    },
  );
});

// Sandboxed previews have an opaque origin, so the font request is cross-origin and needs CORS.
app.get(ARTIFACT_FONT_PATH, async (c) =>
  c.body(
    new Uint8Array(await Bun.file(ARTIFACT_FONT_FILE).arrayBuffer()),
    200,
    {
      "Content-Type": "font/woff2",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    },
  ),
);

app.get("/artifact/:id/download", async (c) => {
  const r = artifactRequest(c);
  if ("error" in r) return c.json({ error: r.error }, r.status);
  const { artifact, source } = r;
  const body =
    artifact.format === "docx"
      ? await markdownToDocx(source.content, artifact.title)
      : // A downloaded page carries the report kit it asked for, so it is one file that works anywhere.
        artifact.format === "html"
        ? expandHtmlKit(source.content)
        : source.content;
  // Filenames are slugs ([a-z0-9._-]), so they are safe in the header as-is.
  const latest = source.version.version === artifact.versions.at(-1)?.version;
  const filename = latest
    ? artifact.filename
    : artifact.filename.replace(/(\.[a-z]+)$/, `-v${source.version.version}$1`);
  return c.body(
    new Uint8Array(typeof body === "string" ? Buffer.from(body, "utf8") : body),
    200,
    {
      "Content-Type": ARTIFACT_MIME[artifact.format],
      "Content-Disposition": `attachment; filename="${filename}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  );
});

// ---------------------------------------------------------------------------
// Link previews (hover cards for links in chat)
// ---------------------------------------------------------------------------

app.get("/link-preview", async (c) => {
  const url = c.req.query("url");
  if (!url) return c.json({ error: "url is required" }, 400);
  try {
    return c.json(await getLinkPreview(url), 200, {
      "Cache-Control": "private, max-age=3600",
    });
  } catch (err) {
    if (err instanceof LinkPreviewError)
      return c.json({ error: err.message }, err.status);
    return c.json({ error: "Preview failed" }, 502);
  }
});

// ---------------------------------------------------------------------------
// Usage analytics
// ---------------------------------------------------------------------------

function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** Every day in the window, so the chart keeps a continuous x-axis. */
function emptyDayRange(
  days: number,
): Map<
  string,
  {
    date: string;
    inputTokens: number;
    outputTokens: number;
    cost: number;
    calls: number;
  }
> {
  const out = new Map<
    string,
    {
      date: string;
      inputTokens: number;
      outputTokens: number;
      cost: number;
      calls: number;
    }
  >();
  const today = Date.now();
  for (let i = days - 1; i >= 0; i--) {
    const date = dayKey(today - i * 24 * 60 * 60 * 1000);
    out.set(date, { date, inputTokens: 0, outputTokens: 0, cost: 0, calls: 0 });
  }
  return out;
}

app.get("/usage/summary", (c) => {
  const days = Math.min(
    Math.max(parseInt(c.req.query("days") ?? "30", 10) || 30, 1),
    90,
  );
  const events = usageStore.since(days);

  const llm = events.filter((e): e is LlmUsageEvent => e.kind === "llm");
  const tools = events.filter((e): e is ToolUsageEvent => e.kind === "tool");

  const byDay = emptyDayRange(days);
  const byModel = new Map<
    string,
    {
      model: string;
      inputTokens: number;
      outputTokens: number;
      cost: number;
      calls: number;
    }
  >();
  let totalCost = 0;
  let pricedCalls = 0;

  for (const e of llm) {
    const cost = estimateCost(e.model, e.inputTokens, e.outputTokens);
    if (cost !== null) {
      totalCost += cost;
      pricedCalls++;
    }

    const day = byDay.get(dayKey(e.ts)) ?? {
      date: dayKey(e.ts),
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      calls: 0,
    };
    day.inputTokens += e.inputTokens;
    day.outputTokens += e.outputTokens;
    day.cost += cost ?? 0;
    day.calls++;
    byDay.set(day.date, day);

    const m = byModel.get(e.model) ?? {
      model: e.model,
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
      calls: 0,
    };
    m.inputTokens += e.inputTokens;
    m.outputTokens += e.outputTokens;
    m.cost += cost ?? 0;
    m.calls++;
    byModel.set(e.model, m);
  }

  const byTool = new Map<
    string,
    { tool: string; calls: number; errors: number; totalMs: number }
  >();
  for (const e of tools) {
    const t = byTool.get(e.tool) ?? {
      tool: e.tool,
      calls: 0,
      errors: 0,
      totalMs: 0,
    };
    t.calls++;
    if (e.isError) t.errors++;
    t.totalMs += e.durationMs;
    byTool.set(e.tool, t);
  }

  // Context-window trace: one point per agent LLM call (decision-model calls excluded), newest sessions first.
  const contextTimeline = llm
    .filter((e) => e.source !== "decision")
    .slice(-300)
    .map((e) => ({
      ts: e.ts,
      sessionId: e.sessionId,
      model: e.model,
      contextPct: e.contextPct,
      inputTokens: e.inputTokens,
      contextWindow: e.contextWindow,
    }));

  return c.json({
    days,
    totals: {
      calls: llm.length,
      inputTokens: llm.reduce((sum, e) => sum + e.inputTokens, 0),
      outputTokens: llm.reduce((sum, e) => sum + e.outputTokens, 0),
      toolCalls: tools.length,
      cost: totalCost,
      // Lets the UI flag partial cost coverage instead of showing a misleading total.
      pricedCalls,
    },
    byDay: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)),
    byModel: [...byModel.values()].sort(
      (a, b) =>
        b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
    ),
    byTool: [...byTool.values()].sort((a, b) => b.calls - a.calls),
    contextTimeline,
  });
});

app.get("/usage/pricing", (c) => c.json(readPricing()));

app.put("/usage/pricing", async (c) => {
  const body = await c.req.json<{ entries?: PriceInput[] }>();
  const { saved, skipped } = upsertPricing(body.entries ?? []);
  return c.json({ status: "saved", saved, skipped });
});

app.delete("/usage/pricing/:model", (c) => {
  const model = decodeURIComponent(c.req.param("model"));
  return c.json({
    status: removePricing(model) ? "deleted" : "not_found",
    model,
  });
});

// ---------------------------------------------------------------------------
// Model listing + selection
// ---------------------------------------------------------------------------

/** Models from every enabled provider, with per-provider fallbacks when one is unreachable. */
async function listProviderModels(
  cfg: ReturnType<typeof getSettings>,
  chatOnly: boolean,
) {
  const models: string[] = [];
  const errors: string[] = [];
  let cachedAt: number | undefined;
  // The Claude harness's models come first; it serves them ahead of any provider.
  if (cfg.harness === "claude") {
    try {
      models.push(...(await claudeHarnessInfo()).models);
    } catch (err) {
      models.push(...CLAUDE_MODEL_ALIASES);
      errors.push(
        `Claude: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  for (const provider of cfg.llm_provider) {
    if (provider === "copilot") {
      try {
        const live = await fetchCopilotModels();
        models.push(...(chatOnly ? live.filter(copilotServesChat) : live));
      } catch (err) {
        // Serve the last successful fetch rather than a stale hardcoded list.
        const cached = readModelsCache();
        models.push(
          ...(cached?.models ?? []).filter(
            (m) => !chatOnly || copilotServesChat(m),
          ),
        );
        cachedAt = cached?.fetchedAt;
        errors.push(
          `Copilot: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      try {
        // Decision models (e.g. Clef) can't chat, so keep them out of chat model lists.
        const decisionOnly = new Set(await ollamaDecisionModelsOrEmpty(cfg));
        models.push(
          ...(await fetchOllamaModels(cfg)).filter((m) => !decisionOnly.has(m)),
        );
      } catch (err) {
        models.push(cfg.ollama.model);
        errors.push(
          `Ollama: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return {
    models: [...new Set(models)],
    error: errors.join("; ") || undefined,
    cachedAt,
  };
}

app.get("/models", async (c) => {
  const cfg = getSettings();
  const current = await resolveTaskModelId(cfg, "chat");
  const { models, error, cachedAt } = await listProviderModels(cfg, false);
  if (current && !models.includes(current)) models.unshift(current);
  return c.json({
    harness: cfg.harness,
    provider: cfg.llm_provider[0],
    providers: cfg.llm_provider,
    current,
    models,
    auto: autoTierProvider(cfg) === "copilot" && !cfg.copilot.model,
    ...(error
      ? { error, stale: cachedAt !== undefined, cached_at: cachedAt }
      : {}),
  });
});

// Runtime model override — survives until the process restarts
app.post("/models/select", async (c) => {
  const { model } = await c.req.json<{ model: string }>();
  if (!model) return c.json({ error: "model required" }, 400);
  setRuntimeModel(model);
  return c.json({ ok: true, model });
});

// ---------------------------------------------------------------------------
// Model tiers — which model backs low/medium/high, and which tier each task uses
// ---------------------------------------------------------------------------

// Re-embedding the knowledge base and SOPs after the embedding model changes. One at a time, in the
// background: a large model can take minutes, and the Settings page polls this while it runs.
const reindexJob: {
  running: boolean;
  done: number;
  total: number;
  model: string | null;
  error: string | null;
  finished_at: number | null;
} = {
  running: false,
  done: 0,
  total: 0,
  model: null,
  error: null,
  finished_at: null,
};

function startReindex(): boolean {
  if (reindexJob.running) return false;
  Object.assign(reindexJob, {
    running: true,
    done: 0,
    total: 0,
    model: getSettings().ollama.embedding_model,
    error: null,
    finished_at: null,
  });
  void (async () => {
    try {
      const result = await knowledgeStore.reindexAll((done, total) =>
        Object.assign(reindexJob, { done, total }),
      );
      reindexJob.done = reindexJob.total = result.docs;
      if (result.docs > 0 && !result.embedded)
        reindexJob.error =
          "The embedding model didn't answer, so notes are searchable by keyword only. Check that Ollama is running, then reindex again.";
      else await sopStore.reembedAll();
      // Message vectors swap to the new model at once and are filled in the background (by the local model only).
      chatStore.useEmbeddingModel(getSettings().ollama.embedding_model);
    } catch (err) {
      reindexJob.error = err instanceof Error ? err.message : String(err);
    } finally {
      Object.assign(reindexJob, { running: false, finished_at: Date.now() });
    }
  })();
  return true;
}

async function retrievalPayload(
  cfg: ReturnType<typeof getSettings>,
  overrides: ModelOverrides,
) {
  const installed = await listOllamaModels(cfg);
  const model = cfg.ollama.embedding_model;
  const knowledge = knowledgeStore.embeddingStatus();
  const chats = chatStore.embeddingStatus();
  // Notes indexed with another model can't be found by meaning until they are re-embedded. Only said when
  // Ollama has the chosen model: without it a hosted fallback embeds, under its own model name.
  const stale = knowledge.models
    .filter((m) => !sameModel(m.model, model))
    .reduce((n, m) => n + m.chunks, 0);
  const usable = installed.some((m) => sameModel(m.name, model));
  return {
    embedding: {
      model,
      source: overrides.embedding_model ? "settings" : "config",
      ollama_models: installed
        .filter((m) => m.capabilities.includes("embedding"))
        .map((m) => m.name),
      needs_reindex: usable && stale > 0,
      knowledge,
      chats,
      reindex: reindexJob,
    },
    rerank: {
      provider: cfg.rerank.provider,
      model: cfg.rerank.model,
      url: cfg.rerank.url,
      source:
        overrides.rerank?.provider != null
          ? "settings"
          : cfg.rerank.provider !== "off"
            ? "config"
            : "default",
      ollama_models: installed
        .filter((m) => m.capabilities.includes("completion"))
        .map((m) => m.name),
      problem:
        cfg.rerank.provider === "ollama" && cfg.rerank.model
          ? ollamaRerankProblem(cfg.rerank.model)
          : null,
      decision_ready: cfg.decision.provider !== "off",
    },
  };
}

async function modelSettingsPayload() {
  const cfg = getSettings();
  const overrides = readModelOverrides();
  const { models: available } = await listProviderModels(cfg, true);

  const tiers = Object.fromEntries(
    await Promise.all(
      MODEL_TIERS.map(async (tier) => [
        tier,
        {
          configured: cfg.models[tier],
          effective: await resolveTierModelId(cfg, tier),
          // What Auto gives with the providers set up now (the page names it on the Auto choice).
          auto: await autoTierModelId(cfg, tier),
          // A blank tier is Auto wherever it was left blank (a saved "" is Settings' Auto).
          source: !cfg.models[tier].trim()
            ? "auto"
            : overrides[tier]
              ? "settings"
              : "config",
        },
      ]),
    ),
  );

  const claude = detectClaudeSignIn();
  return {
    harness: cfg.harness,
    provider: cfg.llm_provider[0],
    providers: cfg.llm_provider,
    // Whose sign-in each hosted provider uses, so the page can say "Copilot · signed in as @octocat" (setup/providers.ts).
    accounts: {
      claude: { found: !!claude, account: claude?.account ?? null },
      copilot: await copilotSignIn().catch(() => ({ found: false, account: null })),
    },
    available,
    tiers,
    tasks: cfg.models.tasks,
    decision: {
      provider: cfg.decision.provider,
      model: cfg.decision.model,
      effective_model: await resolveDecisionModelId(cfg).catch(() => ""),
      source: {
        provider:
          overrides.decision?.provider != null
            ? "settings"
            : cfg.decision.provider !== "off"
              ? "config"
              : "default",
        model:
          overrides.decision?.model != null
            ? "settings"
            : cfg.decision.model
              ? "config"
              : "default",
      },
      clef_models: CLEF_MODELS,
      ollama_models: await ollamaDecisionModelsOrEmpty(cfg),
      // Never return the Cloudflare token or URLs; only whether Clef is reachable.
      clef_configured: clefTarget(cfg.decision.clef) !== null,
      clef_target: clefTarget(cfg.decision.clef),
      timeout_ms: cfg.decision.timeout_ms,
      tool_threshold: cfg.decision.tool_threshold,
    },
    retrieval: await retrievalPayload(cfg, overrides),
    // Ollama helper models: their keep-alive and memory pressure (ollama/residency.ts), shown on Settings → Models
    // when Ollama is in use. Nothing is read from the system outside the server process that manages it.
    ollama_memory: {
      ...(await residencyStatus(cfg)),
      in_use:
        cfg.llm_provider.includes("ollama") ||
        cfg.decision.provider === "ollama" ||
        cfg.rerank.provider === "ollama",
    },
    // Installed Ollama models that fit what isn't set up yet (the decision model, the embedding model, the reranker),
    // offered on the Models and Search pages with one click; never applied by themselves.
    suggestions: suggestLocalModels({
      installed: await listOllamaModels(cfg),
      decision: { provider: cfg.decision.provider, model: cfg.decision.model },
      embeddingModel: cfg.ollama.embedding_model,
      rerank: { provider: cfg.rerank.provider, model: cfg.rerank.model },
    }),
    settings_file: MODEL_SETTINGS_FILE,
    config_file: CONFIG_FILE,
  };
}

// null in a PUT clears that decision override.
function mergeDecisionOverrides<T extends object>(
  current: T | undefined,
  patch: T | undefined,
): T | undefined {
  const merged = Object.fromEntries(
    Object.entries({ ...current, ...patch }).filter(([, v]) => v != null),
  );
  return Object.keys(merged).length > 0 ? (merged as T) : undefined;
}

app.get("/models/settings", async (c) => c.json(await modelSettingsPayload()));

app.put("/models/settings", async (c) => {
  const parsed = ModelOverridesSchema.safeParse(
    await c.req.json().catch(() => null),
  );
  if (!parsed.success)
    return c.json(
      { error: parsed.error.issues[0]?.message ?? "invalid settings" },
      400,
    );
  const current = readModelOverrides();
  const before = getSettings().ollama.embedding_model;
  const wanted = parsed.data.embedding_model;
  if (wanted && !sameModel(wanted, before)) {
    if (reindexJob.running)
      return c.json(
        {
          error:
            "Reindexing is still running. Change the embedding model when it has finished.",
        },
        409,
      );
    // A model that can't load would leave search with no vectors at all, so it is tried before it is saved.
    const probe = await probeEmbeddingModel(getSettings(), wanted);
    if (!probe.ok)
      return c.json(
        { error: `Ollama can't embed with ${wanted}: ${probe.error}` },
        400,
      );
  }
  const next: ModelOverrides = {
    ...current,
    ...parsed.data,
    tasks: { ...current.tasks, ...parsed.data.tasks },
    decision: mergeDecisionOverrides(current.decision, parsed.data.decision),
    rerank: mergeDecisionOverrides(current.rerank, parsed.data.rerank),
  };
  // null clears the override, so config.toml's model applies again.
  if (next.embedding_model == null) delete next.embedding_model;
  writeModelOverrides(next);
  if (parsed.data.decision) warmOllamaDecisionModel(getSettings());
  // The old vectors are set aside and the new model's are made (or brought back from the backup) straight away.
  if (!sameModel(getSettings().ollama.embedding_model, before)) startReindex();
  return c.json(await modelSettingsPayload());
});

// Embed the knowledge base again with the current model (also the way back to a previous model's backup).
app.post("/models/embeddings/reindex", async (c) => {
  if (!startReindex())
    return c.json({ error: "Reindexing is already running." }, 409);
  return c.json(await modelSettingsPayload());
});

// Drop UI overrides so config.toml and env vars apply again.
app.delete("/models/settings", async (c) => {
  writeModelOverrides({});
  return c.json(await modelSettingsPayload());
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

// Bun also serves a module's default export by itself (on `PORT`, else 3000). Give that listener 3333 instead of
// Bun's own default; the real server below uses `settings.port`.
export default Object.assign(app, { port: Number(process.env.PORT) || 3333 });

if (import.meta.main) {
  const { host, port } = settings;
  // Every change in an MCP server's state (connecting, connected, failed, gone, signed in) goes to the tabs on the
  // one stream each browser already holds (`/tasks/events`, `{type: "mcp"}`), so Settings → MCP servers, Tools and
  // the tool picker re-read it without a refresh. Subscribed first, so start-up's own connections are heard.
  onMcpStatusChange(() => tasksService.serverChanged("mcp"));
  // Fire and forget: MCP tools appear as soon as each server handshakes.
  void initMcp();
  // Ollama helper models (ollama/residency.ts): unloaded when memory is tight or a chat model needs the room, and the
  // decision model's warm-up waits for memory to ease. Only here, so tests never read memory or unload a model.
  enableOllamaResidency({ warm: warmOllamaDecisionModel });
  warmOllamaDecisionModel(getSettings());
  // Closes code-session turns a restart cut off; does nothing for a Rye that never used code sessions.
  codeService.start();
  // Reminders: picks up tasks.db if there is one; does nothing for a Rye that never made a task.
  tasksService.start();
  // The journal's sweep: with every "Remember recent chats" turned off it reads the settings and does nothing else.
  // On (the default), an existing install's first sweeps backfill each owner's latest 50 chats, gently (service.ts).
  journal.start();
  // Once: a chat docked in a board that isn't its own (only the chat made with the board is) becomes a plain chat
  // again. Clears board_id only; nothing is deleted. Remembered in board.db (BoardsService.repairChatLinks).
  const links = chatStore.boardLinks();
  if (links.length > 0) boardsService.repairChatLinks(links);
  console.log(`Rye agent listening on http://${host}:${port}`);
  Bun.serve({
    fetch: app.fetch,
    hostname: host,
    port,
    idleTimeout: 60,
  });
}
