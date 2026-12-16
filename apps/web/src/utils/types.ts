import type { ChatKind, PendingPrompt, PiiTurnStats } from "@rye/shared";
import type { AttachmentRef, ContextRef } from "./attachments";

export interface StarterPrompt {
  title: string;
  prompt: string;
}

export interface PromptGroup {
  id: "triage" | "logs" | "infra" | "runbooks";
  label: string;
  prompts: StarterPrompt[];
}

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  result?: string;
  /** The model has begun writing this call (`tool_pending`): no arguments yet. Cleared when the call starts; a call
   *  still pending when its step or run ends never ran and is dropped (`withoutPendingCalls`). */
  pending?: boolean;
  /** A pending call's title ("Run SQL query"), which is all there is to show before its arguments arrive. */
  title?: string;
  /** Code sessions: the engine reported the call as failed (a command's non-zero exit, a refused call). */
  failed?: boolean;
  /** Code sessions: how long the call took, from the event log's own times. */
  durationMs?: number;
  /** Code sessions: when the call started (epoch ms, the log's time), until its result gives `durationMs`. */
  startedAt?: number;
  /** spawn_subagents_tool: each subagent's progress, from the `subagent` events (utils/subagents.ts). Saved with the chat. */
  subagents?: SubagentRun[];
}

/** One subagent of a spawn_subagents_tool call, as the chat shows it. */
export interface SubagentRun {
  /** Its id (`sa_k3f2`), from its first update. */
  id?: string;
  task: string;
  /** queued: waiting for a free slot. */
  status: "queued" | "running" | "done" | "error";
  model?: string;
  /** Its own tool calls; a result holds only the start of the output. */
  calls: ToolCall[];
  /** done: its findings; error: what went wrong. */
  report?: string;
  /** Browser times (epoch ms). */
  startedAt?: number;
  endedAt?: number;
}

export interface AgentTurn {
  thinking: string;
  toolCalls: ToolCall[];
  summary?: string; // LLM-generated one-line summary of what this iteration did
}

export interface RenderMessage {
  role: "user" | "assistant";
  content: string;
  id?: string; // user turns only; matches the server session's turnId
  toolCalls?: ToolCall[];
  turns?: AgentTurn[];
  paused?: boolean; // waiting at the tool-round limit; cleared once the user replies
  pause?: { rounds: number }; // this reply stopped at the tool-round limit (kept after it is resumed)
  // User turns shown inline in the reply, not as a bubble: answers to permission / ask_user prompts, and Continue.
  kind?: "approval" | "answer" | "continue";
  agentId?: string; // assistant turns answered by a specific custom agent (dedicated chat or @mention)
  meta?: MessageMeta; // assistant turns only
  interrupted?: boolean; // code sessions: the turn was cut short by the user's next message (it steered the run)
  attachments?: AttachmentRef[]; // user turns only: files sent with the message (stored on the server by id)
  references?: ContextRef[]; // user turns only: SOPs and tools the message was pointed at
}

// Run details for an assistant turn, shown in the message info card.
export interface MessageMeta {
  startedAt: number;
  /**
   * Why an agent answered this reply, as the server said (`agent` / `agent_turn_start`'s `routed`): its own chat, the
   * user's tag, auto-routing, a hand-off from the previous speaker, or an added follow-up. Shown in the reply's details.
   * A reply that shows an agent with no reason here was not routed by the server.
   */
  routed?: "chat" | "tag" | "auto" | "continue" | "handoff" | "follow-up";
  firstTokenAt?: number;
  finishedAt?: number;
  model?: string;
  provider?: string;
  env?: string;
  inputTokens?: number;
  outputTokens?: number;
  llmCalls?: number;
  costUsd?: number; // summed price of the model calls that have pricing
  unpricedCalls?: number; // model calls with no pricing entry, so costUsd undercounts
  status?: "done" | "stopped" | "error";
  error?: string; // why the run failed, when status is "error"
  /** PII mode: what was masked for this reply (the `pii` event); absent for a reply written outside PII mode. */
  pii?: PiiTurnStats;
  /** The tools were picked by keyword because the decision model couldn't be asked, and why (the `tool_pick` event). */
  toolPick?: string;
  /** The reasoning effort the model was asked for: a task run's, from the task's priority (stored by the server). */
  effort?: string;
}

export interface ArtifactVersion {
  version: number;
  createdAt: number;
  size: number;
}

// A file the agent saved for the user (GET /artifact/:id).
export interface Artifact {
  id: string;
  filename: string;
  title: string;
  format: "md" | "csv" | "txt" | "json" | "docx" | "html";
  createdAt: number;
  updatedAt: number;
  versions: ArtifactVersion[]; // ascending; last is latest
}

// A stored query/tool result (GET /result?session_id=), without its rows. Results expire.
export interface StoredResultSummary {
  id: string;
  createdAt: number;
  source: string;
  label: string;
  kind: "table" | "text";
  columns: string[];
  rowCount: number;
  expiresAt?: number; // absent from servers older than the Artifacts panel
}

export interface ChatRecord {
  id: string;
  title: string;
  sessionId: string;
  messages: RenderMessage[];
  updatedAt: number;
  model?: string;
  pendingPrompt?: PendingPrompt;
  env?: string; // "default" or an environment key
  unread?: boolean; // a run finished while this chat was off screen
  folderId?: string; // server-owned; changed only via /chat/folders/*
  folderSuggestionDismissed?: boolean;
  agentId?: string; // dedicated 1:1 chat for a custom agent
  /**
   * What the chat is; absent means `chat`. Server-owned like the folder fields: set when the chat
   * is created through `/code/` routes and kept as stored on client saves.
   */
  kind?: ChatKind;
  /** Server-owned: the chat a code session was started from (`start_code_session_tool`). */
  parentChatId?: string;
  /**
   * Server-owned: the board this chat is docked in (docs/design/board.md). It is shown on the board's page, not in the
   * sidebar's Chats; a save sends it back but the server never takes it from a client.
   */
  boardId?: string;
  /**
   * The chat's messages have not been fetched yet: `messages` is empty only because it is unknown.
   * A partial chat must never be saved with its `messages` (that would erase them on the server)
   * and must never be sent into; see chatSaveBody and the guards in App.tsx.
   */
  partial?: boolean;
  /** How many messages the server holds, from the titles-only list. */
  messageCount?: number;
  /**
   * Server-owned: the revision of the stored chat when this copy was read (agent-core chat/store.ts). What the tab
   * saves against is kept apart, in App's `revisionsRef`; this field is never sent back.
   */
  revision?: number;
}

/**
 * What to PUT for a chat. A partial chat is saved without a `messages` key, which the server
 * reads as "update the details, keep the messages you have". So is a chat of another kind (a code
 * session, a background run), always: its messages are written by the server (the run is detached
 * from any tab), never by a client.
 */
export function chatSaveBody(
  chat: ChatRecord,
  /** The revision of the messages this tab holds (0 for a chat it made): a save over a newer chat is refused (409 `stale`). */
  baseRevision = 0,
): Omit<ChatRecord, "partial" | "messageCount" | "messages" | "revision"> & { messages?: RenderMessage[]; baseRevision?: number } {
  const { partial, messageCount: _count, messages, revision: _revision, ...details } = chat;
  // Any chat of another kind: a code session's, and a background run's (a task given to an agent).
  return partial || (chat.kind !== undefined && chat.kind !== "chat") ? details : { ...details, messages, baseRevision };
}

export interface AgentAvatar {
  kind: "gradient" | "image";
  value: string;
}

export interface AgentRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  instructions: string;
  avatar: AgentAvatar;
  model: string | null;
  env: string | null;
  tool_groups: string[];
  skip_base_prompt: boolean;
  /** "Remember recent chats" (the journal). Absent from an older server. */
  journal?: boolean;
  chat_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ChatFolder {
  id: string;
  name: string;
  createdAt: number;
  order?: number;
}
