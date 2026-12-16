import type { ToolCall } from "./types";

/**
 * A tool call is known twice: when the model begins writing it (`tool_pending`, the name only) and when it is whole
 * and about to run (`tool_start`, with its arguments). The first puts the step on screen at once; the second fills
 * the same entry in rather than adding another.
 */

/** The model began writing a call to `name`. */
export function addPendingCall(calls: ToolCall[], name: string, title?: string): ToolCall[] {
  return [...calls, { name, args: {}, pending: true, ...(title ? { title } : {}) }];
}

/** The call to `name` starts: the oldest pending entry for that tool becomes it; with none (an older server, a call
 *  written as text) it is added. */
export function startCall(calls: ToolCall[], name: string, args: Record<string, unknown>): ToolCall[] {
  const i = calls.findIndex((tc) => tc.pending && tc.name === name);
  if (i === -1) return [...calls, { name, args }];
  const next = [...calls];
  next[i] = { name, args };
  return next;
}

/** Calls that never started (the step or run ended first) never ran: they are not kept. */
export function withoutPendingCalls<T extends { toolCalls?: ToolCall[] }>(message: T): T {
  if (!message.toolCalls?.some((tc) => tc.pending)) return message;
  return { ...message, toolCalls: message.toolCalls.filter((tc) => !tc.pending) };
}
