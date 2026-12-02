/**
 * Shared types for Rye agent communication.
 */

import type { CodeSessionStatus } from "./code";

export * from "./code";
export * from "./voice";
export * from "./voice-stream";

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

/** Why an agent is answering a turn (SSEEvent `routed`). */
export type AgentRouting = "chat" | "tag" | "auto" | "continue" | "handoff" | "follow-up";

export type SSEEvent = {
  // `tool_pending` (name only): the model began writing a call; the `tool_start` for it follows with the arguments.
  type: "session" | "agent" | "agent_turn_start" | "token" | "iter_start" | "tool_pending" | "tool_start" | "tool_result" | "usage" | "done" | "pause" | "prompt" | "iter_summary" | "error" | "sop_draft" | "env_changed" | "code_status";
  session_id?: string;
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
