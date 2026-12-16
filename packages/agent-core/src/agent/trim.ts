/**
 * Makes room in the copy of the conversation sent to the model, by reducing old tool output.
 * The persisted session keeps the full text.
 *
 * Earlier tool results stay whole while together they fit a budget sized from the model's context
 * window (agent/tool-output.ts). They used to be cut to their first 1,200 characters as soon as the
 * agent took its next step, whatever room there was: it then answered from fragments or ran the same
 * tool again, and the user saw tools "cut off".
 */

import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { DEFAULT_HISTORY_CHARS, REDUCED_RESULT_CHARS, reduceOldResult } from "./tool-output.js";
import { piiMasked } from "../pii/service.js";

/** A result at least this long is worth remembering for the duplicate-call guard (agent/loop.ts). */
export const OLD_TOOL_RESULT_MAX_CHARS = 2_000;

/**
 * Past the budget, room is made a step at a time (this share of the budget), not a little on every call:
 * which results are reduced then stays the same for many calls, so the start of the conversation is
 * byte-for-byte what the provider cached.
 */
const STEP_SHARE = 0.3;

const textLength = (msg: ToolResultMessage) => msg.content.reduce((sum, c) => sum + (c.type === "text" ? c.text.length : 0), 0);

/**
 * Returns a new array where the oldest tool results are reduced until those before the latest assistant
 * message fit `budgetChars` together. Results after that message (the round the model is about to read) are
 * never touched, and neither is anything while the whole fits. Never drops a message, so every toolCall keeps
 * its toolResult. Earlier write_artifact_tool calls lose their file body always: it is saved on disk and
 * would otherwise be resent on every call.
 */
export function shrinkOldToolResults(messages: Message[], budgetChars = DEFAULT_HISTORY_CHARS): Message[] {
  let lastAssistant = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistant = i;
      break;
    }
  }
  if (lastAssistant <= 0) return messages;

  let total = 0;
  for (let i = 0; i < lastAssistant; i++) {
    const msg = messages[i];
    if (msg.role === "toolResult") total += textLength(msg);
  }
  // How much must go, in whole steps: constant while the total stays within one step, so the same results go.
  const step = Math.max(1, Math.round(budgetChars * STEP_SHARE));
  let toFree = total > budgetChars ? Math.ceil((total - budgetChars) / step) * step : 0;

  return messages.map((msg, i) => {
    if (i >= lastAssistant) return msg;
    if (msg.role === "assistant") return shrinkArtifactArgs(msg, OLD_TOOL_RESULT_MAX_CHARS);
    if (msg.role !== "toolResult" || toFree <= 0) return msg;
    const length = textLength(msg);
    if (length <= REDUCED_RESULT_CHARS) return msg;
    toFree -= length - REDUCED_RESULT_CHARS;
    const text = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
    const others = msg.content.filter((c) => c.type !== "text");
    // PII mode: masked before it is cut, so the cut never leaves half a value for the model (a no-op otherwise).
    return { ...msg, content: [{ type: "text", text: reduceOldResult(piiMasked(text)) }, ...others] } satisfies ToolResultMessage;
  });
}

function shrinkArtifactArgs(msg: AssistantMessage, maxChars: number): AssistantMessage {
  let changed = false;
  const content = msg.content.map((block) => {
    if (block.type !== "toolCall" || block.name !== "write_artifact_tool") return block;
    const body = block.arguments.content;
    if (typeof body !== "string" || body.length <= maxChars) return block;
    changed = true;
    const note = `[${body.length.toLocaleString("en-US")} chars saved to the file; use read_artifact_tool to read it]`;
    return { ...block, arguments: { ...block.arguments, content: note } };
  });
  return changed ? { ...msg, content } : msg;
}
