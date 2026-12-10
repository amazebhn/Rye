/**
 * Shared types for Rye agent communication.
 */

import type { CodeSessionStatus } from "./code";
import type { PiiTurnStats } from "./pii";

export * from "./code";
export * from "./voice";
export * from "./voice-stream";
export * from "./ui";
export * from "./notes";
export * from "./tasks";
export * from "./links";
export * from "./run-messages";
export * from "./pii";

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  timestamp?: string;
}

export interface ChatSession {
  session_id: string;
  messages: ChatMessage[];
  created_at: string;
}

export type PromptType = "yesno" | "choice" | "text";

export interface PendingPrompt {
  id: string;
  type: PromptType;
  question: string;
  options?: string[];
  multiSelect?: boolean; // choice prompts only
  /**
   * A code session's live prompt: the run is still going and waits for the answer, which is
   * posted to `POST /code/sessions/:id/approvals/:promptId` instead of sent as the next message.
   */
  live?: true;
}

/**
 * What one subagent is doing (SSEEvent `subagent`). Subagents run in the background of the run that spawned
 * them, so updates keep coming after the `spawn_subagents_tool` call itself has returned (its result lists the
 * ids). `queued`, `start` (with its model), each of its tool calls (`tool_start` with arguments, `tool_result`
 * with the start of the output), then `done` with its report or `error`.
 */
export interface SubagentUpdate {
  /** The subagent's id (`sa_k3f2`), as the spawn call's result names it. */
  id: string;
  /** Its place among the run's subagents, 0-based. */
  index: number;
  task: string;
  phase: "queued" | "start" | "tool_start" | "tool_result" | "done" | "error";
  model?: string;
  /** tool_start / tool_result: the tool, its arguments and its title ("Run SQL query"). */
  name?: string;
  args?: Record<string, unknown>;
  title?: string;
  /** tool_result: the output's start; done: the report; error: what went wrong. */
  content?: string;
  failed?: boolean;
}

/**
 * A chat's /goal (SSEEvent `goal`): the condition, and where it stands. `active` while being worked on (`rounds`
 * extra rounds so far, `lastReason` from the last check), `met`, or `stopped` (the round cap, or the check
 * couldn't be made). Sent when it is set, after each check, and when cleared (`goal: null`).
 */
export interface GoalState {
  condition: string;
  status: "active" | "met" | "stopped";
  rounds: number;
  maxRounds: number;
  lastReason?: string;
  setAt: number;
}

/** Why an agent is answering a turn (SSEEvent `routed`). */
export type AgentRouting = "chat" | "tag" | "auto" | "continue" | "handoff" | "follow-up";

export type SSEEvent = {
  // `tool_pending` (name only): the model began writing a call; the `tool_start` for it follows with the arguments.
  // `reply_done`: this reply is finished but the stream isn't: the server is still deciding whether another agent
  // follows up (a decision-model call), and an `agent_turn_start` or the stream's `done` comes after it.
  type: "session" | "agent" | "agent_turn_start" | "token" | "iter_start" | "tool_pending" | "tool_start" | "tool_result" | "subagent" | "goal" | "usage" | "reply_done" | "done" | "pause" | "prompt" | "iter_summary" | "error" | "sop_draft" | "env_changed" | "code_status" | "pii" | "tool_pick";
  // On `tool_pick` (before the turn's first step): `content` says why the decision model didn't pick the tool groups
  // and keywords did (Ollama stopped or still loading); the reply's details show it.
  session_id?: string;
  /** On `pii` (sent before a run's `done` or `error` while the chat is in PII mode): what was masked for this reply. */
  pii?: PiiTurnStats;
  /** Code sessions: the event's sequence number in the session's event log (also the SSE frame's `id:`). */
  seq?: number;
  /** Code sessions: when the event was logged (epoch ms), so a view opened later shows real durations. */
  at?: number;
  /** Code sessions, on `done`: the turn was cut short by the user's next message (it steered the run). */
  interrupted?: true;
  content?: string;
  error?: string;
  // agent fields
  agent_id?: string;
  slug?: string;
  /**
   * On `agent` and `agent_turn_start`: why this agent is answering. `chat`: it is the agent's own chat; `tag`: the
   * user tagged it; `auto`: auto-routing chose it for an untagged message; `continue`: it answered last and the message
   * follows on from its work (Continue, an answer to its question, or auto-routing keeping it); `handoff`: the previous speaker tagged it;
   * `follow-up`: the decision model added its reply (agent replies). Shown in the reply's details.
   */
  routed?: AgentRouting;
  /** On `subagent`: progress of one subagent of the running `spawn_subagents_tool` call. */
  subagent?: SubagentUpdate;
  /** On `goal`: the chat's goal as it now stands; null once cleared. */
  goal?: GoalState | null;
  // tool_start / tool_result fields
  name?: string;
  args?: Record<string, unknown>;
  /** Code sessions, on `tool_result`: the engine reported the call as failed (a command's non-zero exit, a refused call). */
  is_error?: true;
  /** Code sessions, on `tool_result`: how long the call ran, not counting the wait for an approval it needed. */
  duration_ms?: number;
  // usage fields
  input_tokens?: number;
  output_tokens?: number;
  context_pct?: number;
  model?: string;
  provider?: string;
  cost_usd?: number | null;
  // prompt fields
  prompt_id?: string;
  prompt_type?: PromptType;
  question?: string;
  options?: string[];
  multi_select?: boolean;
  /**
   * A code session's live prompt: unlike other prompts it does not end the run. Answer it with
   * `POST /code/sessions/:id/approvals/:prompt_id`; unanswered, it is denied after
   * `approval_timeout_minutes`.
   */
  live?: true;
  // code_status fields: the branch, ahead/behind, dirty state, diffstat or checks changed, so
  // the workspace panels refetch.
  code_session_id?: string;
  code_status?: CodeSessionStatus;
  // pause fields: the tool-round limit that was reached
  rounds?: number;
  // sop_draft fields
  sop_id?: number;
  title?: string;
  proposed_content?: string;
  original_content?: string;
  // env_changed fields
  env_key?: string;
  env_name?: string;
};

export interface SOP {
  id: string;
  title: string;
  description: string;
  tags: string[];
  content: string;
  version: number;
  created_at: string;
  updated_at: string;
  steps?: SOPStep[];
}

export interface SOPStep {
  id: string;
  sop_id: string;
  step_number: number;
  action: string;
  rationale?: string;
  tool_used?: string;
}

export interface AgentConfig {
  agentUrl: string;
  llmProvider: "ollama" | "copilot";
}

export const DEFAULT_AGENT_URL = "http://127.0.0.1:7337";
