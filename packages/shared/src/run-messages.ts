/**
 * A reply as it is stored and drawn, built from the events of an agent turn.
 *
 * The web app builds these from a `POST /chat/` stream as it arrives (App.tsx `sendMessage`) and
 * saves them with the chat. A **background run** has no tab to do that, so the server builds the same
 * shape from the same events (`chat/background.ts`) and writes it to `chats.db` itself. This file
 * is that building, kept free of anything but the events, so the two always produce one shape: what
 * a tab renders from a run it watched and what it reads back from a run nobody watched are the same
 * messages.
 *
 * It follows `sendMessage`'s handling of each event (`iter_start`, `token`, `tool_start`,
 * `tool_result`, `usage`, `iter_summary`, `pause`, `error`, `done`). Two things a live tab has that a
 * stored run doesn't need are left out: `tool_pending` (a call the model began writing, shown before
 * its arguments arrive, and dropped unless it starts) and the per-subagent rows of a spawn call
 * (`subagent` events; a stored chat reads them back from the call's result text, as chats saved
 * before those rows existed do). If `sendMessage` learns a new event that changes a stored message,
 * teach it here too.
 */

import { mergePiiStats, type PiiTurnStats } from "./pii";

export interface RunToolCall {
  name: string;
  args: Record<string, unknown>;
  result?: string;
}

/** One step of a reply: what the model wrote before its calls, and the calls. */
export interface RunStep {
  thinking: string;
  toolCalls: RunToolCall[];
  summary?: string;
}

export interface RunMessageMeta {
  startedAt: number;
  firstTokenAt?: number;
  finishedAt?: number;
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  llmCalls?: number;
  costUsd?: number;
  unpricedCalls?: number;
  status?: "done" | "stopped" | "error";
  error?: string;
  /** PII mode: what was masked for this reply (the `pii` event). */
  pii?: PiiTurnStats;
  /** The tools were picked by keyword because the decision model couldn't be asked, and why (the `tool_pick` event). */
  toolPick?: string;
  /** The reasoning effort the model was asked for (a task run's, from the task's priority; the `usage` event's `effort`). */
  effort?: string;
}

/** The web app's `RenderMessage`, as far as a run writes it. */
export interface RunMessage {
  role: "user" | "assistant";
  content: string;
  /** User turns: the turn id the session knows the message by. */
  id?: string;
  toolCalls?: RunToolCall[];
  turns?: RunStep[];
  paused?: boolean;
  pause?: { rounds: number };
  /** A user turn drawn inline in the reply rather than as a bubble: an answer to a question or approval, Continue. */
  kind?: "approval" | "answer" | "continue";
  /** The custom agent that wrote an assistant turn. */
  agentId?: string;
  meta?: RunMessageMeta;
}

/** An event of a turn, in the vocabulary `POST /chat/` streams. */
export interface RunEvent {
  type: string;
  [key: string]: unknown;
}

/** The messages with an empty reply appended, ready for a turn's events. */
export function startReply(messages: readonly RunMessage[], now: number, by: { agentId?: string | null; model?: string } = {}): RunMessage[] {
  return [
    ...messages,
    {
      role: "assistant",
      content: "",
      toolCalls: [],
      ...(by.agentId ? { agentId: by.agentId } : {}),
      meta: { startedAt: now, ...(by.model ? { model: by.model } : {}) },
    },
  ];
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** The messages after one event of the turn that is writing their last reply. Events that change nothing return them as they are. */
export function applyRunEvent(messages: readonly RunMessage[], event: RunEvent, now: number): RunMessage[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return messages as RunMessage[];
  const replace = (next: RunMessage): RunMessage[] => [...messages.slice(0, -1), next];
  const meta = (patch: (meta: RunMessageMeta) => Partial<RunMessageMeta>): RunMessage[] => {
    const current = last.meta ?? { startedAt: now };
    return replace({ ...last, meta: { ...current, ...patch(current) } });
  };

  switch (event.type) {
    case "iter_start": {
      // What the step wrote and called becomes a finished step; the reply's own text starts again.
      const calls = last.toolCalls ?? [];
      if (!last.content.trim() && calls.length === 0) return messages as RunMessage[];
      return replace({ ...last, turns: [...(last.turns ?? []), { thinking: last.content, toolCalls: calls }], content: "", toolCalls: [] });
    }
    case "token": {
      const content = str(event.content);
      if (!content) return messages as RunMessage[];
      const first = last.meta && last.meta.firstTokenAt === undefined ? { meta: { ...last.meta, firstTokenAt: now } } : {};
      return replace({ ...last, ...first, content: last.content + content });
    }
    case "tool_start": {
      const name = str(event.name);
      if (!name) return messages as RunMessage[];
      const args = typeof event.args === "object" && event.args !== null ? (event.args as Record<string, unknown>) : {};
      return replace({ ...last, toolCalls: [...(last.toolCalls ?? []), { name, args }] });
    }
    case "tool_result": {
      const name = str(event.name);
      const calls = [...(last.toolCalls ?? [])];
      // The latest call of that name still waiting for its result.
      for (let i = calls.length - 1; i >= 0; i--) {
        if (calls[i].name === name && calls[i].result === undefined) {
          calls[i] = { ...calls[i], result: str(event.content) };
          return replace({ ...last, toolCalls: calls });
        }
      }
      return messages as RunMessage[];
    }
    case "usage":
      return meta((m) => ({
        inputTokens: (m.inputTokens ?? 0) + num(event.input_tokens),
        outputTokens: (m.outputTokens ?? 0) + num(event.output_tokens),
        llmCalls: (m.llmCalls ?? 0) + 1,
        ...(typeof event.cost_usd === "number" ? { costUsd: (m.costUsd ?? 0) + event.cost_usd } : event.cost_usd === null ? { unpricedCalls: (m.unpricedCalls ?? 0) + 1 } : {}),
        ...(str(event.model) ? { model: str(event.model) } : {}),
        ...(str(event.provider) ? { provider: str(event.provider) } : {}),
        ...(str(event.effort) ? { effort: str(event.effort) } : {}),
      }));
    case "iter_summary": {
      const turns = [...(last.turns ?? [])];
      const summary = str(event.content);
      if (turns.length === 0 || !summary) return messages as RunMessage[];
      turns[turns.length - 1] = { ...turns[turns.length - 1], summary };
      return replace({ ...last, turns });
    }
    case "pii": {
      const stats = event.pii as PiiTurnStats | undefined;
      if (!stats || typeof stats !== "object" || typeof stats.masked !== "object") return messages as RunMessage[];
      return meta((m) => ({ pii: mergePiiStats(m.pii, stats) }));
    }
    case "tool_pick":
      return str(event.content) ? meta(() => ({ toolPick: str(event.content) })) : (messages as RunMessage[]);
    case "pause": {
      const rounds = num(event.rounds) || 10;
      return replace({ ...last, paused: true, pause: { rounds } });
    }
    case "error":
      return meta(() => ({ finishedAt: now, status: "error", error: str(event.error) || "Unknown error" }));
    case "done":
      // An error already closed the reply; a turn that ends normally closes it here.
      return last.meta?.status === "error" ? (messages as RunMessage[]) : meta(() => ({ finishedAt: now, status: "done" }));
    default:
      return messages as RunMessage[];
  }
}

/** Closes a reply whose turn ended without saying so: stopped by the user, or cut off by a restart. */
export function closeReply(messages: readonly RunMessage[], now: number, status: "stopped" | "error" = "stopped", error?: string): RunMessage[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant" || last.meta?.finishedAt !== undefined) return messages as RunMessage[];
  return [...messages.slice(0, -1), { ...last, paused: undefined, meta: { ...(last.meta ?? { startedAt: now }), finishedAt: now, status, ...(error ? { error } : {}) } }];
}

/** The text of the last reply, for an outcome line: its own words, else what its last step wrote. */
export function lastReplyText(messages: readonly RunMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    if (m.content.trim()) return m.content.trim();
    const step = [...(m.turns ?? [])].reverse().find((t) => t.thinking.trim());
    if (step) return step.thinking.trim();
  }
  return "";
}
