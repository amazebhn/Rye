/**
 * A code session's conversation, rebuilt from its event log (`/code/sessions/:id/events`).
 *
 * The log speaks the chat's own SSE vocabulary, so each assistant turn is built exactly as App.tsx
 * builds a streaming reply (tokens, iterations, tool calls and results, usage). A turn opens with the
 * first event after the previous `done` (or `error`) and closes with the next one. User messages are
 * not in the log: they come from the chat's stored messages (the server saves each one when its turn
 * starts) and are paired with the turns in order (`assemble`).
 *
 * **Times come from the log.** Every event carries the time it was logged (`at`), so a turn's duration
 * and a command's are the same whether the view watched them happen, opened half-way or replayed them
 * after a reload. The browser's clock is only a fallback for a server that doesn't send `at`.
 */

import type { CodeSessionStatus, PendingPrompt, SSEEvent } from "@rye/shared";
import type { RenderMessage } from "../../utils/types";

/** Bump when what is folded into a transcript changes, so a tab's cached one is rebuilt from the log. */
export const TRANSCRIPT_VERSION = 3;

export interface CodeTranscript {
  /** `TRANSCRIPT_VERSION` when it was built. */
  v?: number;
  /** The last sequence number folded in. */
  seq: number;
  /** One assistant message per turn, oldest first. */
  turns: RenderMessage[];
  /** The last turn is still going. */
  open: boolean;
  /** The live prompt waiting for an answer. */
  prompt: PendingPrompt | null;
  /** The latest `code_status`. */
  status: CodeSessionStatus | null;
}

export const EMPTY_TRANSCRIPT: CodeTranscript = { v: TRANSCRIPT_VERSION, seq: 0, turns: [], open: false, prompt: null, status: null };

const IGNORED = new Set<SSEEvent["type"]>(["session", "code_status", "agent", "env_changed", "sop_draft", "pause"]);

/** What the runner logged before `interrupted` existed, when a message steered the run. */
const LEGACY_STEERED = "Continued after your next message.";

function patchLast(t: CodeTranscript, fn: (m: RenderMessage) => RenderMessage): CodeTranscript {
  const turns = [...t.turns];
  turns[turns.length - 1] = fn(turns[turns.length - 1]);
  return { ...t, turns };
}

/**
 * Folds one event in. Times are the event's own (`at`); without one, `live` says whether the browser's
 * clock may stand in (an event arriving as it happens) or not (one replayed from the log).
 */
export function foldCodeEvent(t: CodeTranscript, event: SSEEvent, seq: number, live: boolean): CodeTranscript {
  let next: CodeTranscript = { ...t, seq: Math.max(t.seq, seq) };
  const at = typeof event.at === "number" ? event.at : live ? Date.now() : undefined;

  if (event.type === "code_status" && event.code_status) {
    const status = event.code_status;
    // A later status without the prompt means it was answered (here or elsewhere) or timed out.
    const prompt = next.prompt && status.pendingPromptId !== next.prompt.id ? null : next.prompt;
    return { ...next, status, prompt };
  }
  if (event.type === "done" || event.type === "error") {
    if (!next.open) {
      // An error outside a turn (the run never started) still says why.
      if (event.type !== "error") return { ...next, prompt: null };
      next = { ...next, turns: [...next.turns, { role: "assistant", content: "", toolCalls: [] }], open: true };
    }
    const steered = event.type === "done" && (event.interrupted === true || event.content === LEGACY_STEERED);
    next = patchLast(next, (m) => ({
      ...m,
      ...(steered ? { interrupted: true } : {}),
      meta: {
        ...(m.meta ?? { startedAt: at ?? Date.now() }),
        ...(at !== undefined && m.meta ? { finishedAt: at } : {}),
        status: event.type === "done" ? "done" : "error",
        ...(event.type === "error" ? { error: event.error ?? event.content ?? "The run failed." } : {}),
      },
    }));
    return { ...next, open: false, prompt: null };
  }
  if (IGNORED.has(event.type)) return next;

  if (!next.open) {
    const opened: RenderMessage = { role: "assistant", content: "", toolCalls: [], ...(at !== undefined ? { meta: { startedAt: at } } : {}) };
    next = { ...next, turns: [...next.turns, opened], open: true };
  }

  switch (event.type) {
    case "token":
      if (!event.content) return next;
      return patchLast(next, (m) => ({
        ...m,
        content: m.content + event.content,
        ...(at !== undefined && m.meta && !m.meta.firstTokenAt ? { meta: { ...m.meta, firstTokenAt: at } } : {}),
      }));
    case "iter_start":
      return patchLast(next, (m) => {
        const has = m.content.trim() || (m.toolCalls ?? []).length > 0;
        return has ? { ...m, turns: [...(m.turns ?? []), { thinking: m.content, toolCalls: m.toolCalls ?? [] }], content: "", toolCalls: [] } : m;
      });
    case "iter_summary":
      if (!event.content) return next;
      return patchLast(next, (m) => {
        const turns = [...(m.turns ?? [])];
        if (turns.length === 0) return m;
        turns[turns.length - 1] = { ...turns[turns.length - 1], summary: event.content };
        return { ...m, turns };
      });
    case "tool_start":
      if (!event.name) return next;
      return patchLast(next, (m) => ({
        ...m,
        toolCalls: [...(m.toolCalls ?? []), { name: event.name!, args: event.args ?? {}, ...(at !== undefined ? { startedAt: at } : {}) }],
      }));
    case "tool_result": {
      if (!event.name) return next;
      return patchLast(next, (m) => {
        const calls = [...(m.toolCalls ?? [])];
        for (let i = calls.length - 1; i >= 0; i--) {
          if (calls[i].name === event.name && calls[i].result === undefined) {
            const { startedAt, ...call } = calls[i];
            calls[i] = {
              ...call,
              result: event.content ?? "",
              ...(event.is_error ? { failed: true } : {}),
              // The server's own figure leaves out the wait for an approval; the log's times stand in for an older log.
              ...(typeof event.duration_ms === "number"
                ? { durationMs: event.duration_ms }
                : at !== undefined && startedAt !== undefined
                  ? { durationMs: Math.max(0, at - startedAt) }
                  : {}),
            };
            break;
          }
        }
        return { ...m, toolCalls: calls };
      });
    }
    case "usage":
      return patchLast(next, (m) => {
        const meta = m.meta ?? { startedAt: at ?? Date.now() };
        return {
          ...m,
          meta: {
            ...meta,
            inputTokens: (meta.inputTokens ?? 0) + (event.input_tokens ?? 0),
            outputTokens: (meta.outputTokens ?? 0) + (event.output_tokens ?? 0),
            llmCalls: (meta.llmCalls ?? 0) + 1,
            ...(typeof event.cost_usd === "number" ? { costUsd: (meta.costUsd ?? 0) + event.cost_usd } : {}),
            model: event.model ?? meta.model,
            provider: event.provider ?? meta.provider,
          },
        };
      });
    case "prompt":
      if (!event.prompt_type || !event.question) return next;
      return {
        ...next,
        prompt: {
          id: event.prompt_id ?? `prompt-${seq}`,
          type: event.prompt_type,
          question: event.question,
          ...(event.options ? { options: event.options } : {}),
          ...(event.multi_select ? { multiSelect: true } : {}),
          live: true,
        },
      };
    default:
      return next;
  }
}

/** A user message sent from this tab that the stored messages don't have yet. */
export interface PendingUserMessage {
  id: string;
  message: RenderMessage;
}

/**
 * The conversation MessageList draws: the n-th user message, then the n-th turn. User messages the
 * server hasn't stored yet (just sent from here) follow the ones it has.
 */
export function assemble(users: RenderMessage[], pending: PendingUserMessage[], turns: RenderMessage[]): RenderMessage[] {
  const known = new Set(users.map((u) => u.id).filter(Boolean));
  const all = [...users, ...pending.filter((p) => !known.has(p.id)).map((p) => p.message)];
  const out: RenderMessage[] = [];
  const n = Math.max(all.length, turns.length);
  for (let i = 0; i < n; i++) {
    if (all[i]) out.push(all[i]);
    if (turns[i]) out.push(turns[i]);
  }
  return out;
}

/** Which turn (1-based, the server's own count) each assistant message of an assembled conversation is. */
export function turnNumbers(messages: RenderMessage[]): Map<number, number> {
  const at = new Map<number, number>();
  let turn = 0;
  messages.forEach((m, i) => {
    if (m.role === "assistant") at.set(i, ++turn);
  });
  return at;
}
