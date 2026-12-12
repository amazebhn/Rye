/**
 * A scripted stand-in for a hosted model, for looking at PII mode without one.
 *
 * **Test-only.** Two uses:
 *
 * - Tests build replies with `scriptedReply` and put a function of their own below the guard
 *   (`setModelTransportForTests`), so they see exactly what a provider would have been sent.
 * - The server swaps every model call for `echoModel` when `RYE_PII_FAKE_MODEL` is set to exactly
 *   `1` (anything else is ignored), the way `RYE_TASKS_FAKE_MODEL=1` swaps the agent for task runs.
 *   No model is called and no harness is started. Run it only on a throwaway
 *   `RYE_DATA_DIR`/`RYE_CONFIG_DIR`.
 *
 * `echoModel` answers a chat turn by repeating what it was sent in the user's last message, word
 * for word as a model sees it, in small pieces (so the stream restorer has tokens cut in half to
 * deal with). In PII mode that is tokens, which Rye swaps back, so the reply the user reads holds
 * their own values and the reply's details say how many were masked. A message containing
 * "invent" also gets a token that was never issued. Calls without tools (titles, step labels) get
 * a short fixed answer. A line `call <tool> <JSON>` makes it call that tool, if offered, then report the result's
 * first line.
 */

import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEventStream, type Context, type Model, type ToolCall } from "@earendil-works/pi-ai";
import type { ModelTransport } from "./guard.js";

export const FAKE_PII_MODEL_ENV = "RYE_PII_FAKE_MODEL";

export interface ScriptedReply {
  text?: string;
  toolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
  /** How the text is cut into deltas; default: every 7 characters. */
  chunk?: number;
}

function message(model: Pick<Model<Api>, "api" | "provider" | "id">, content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason,
    timestamp: Date.now(),
  } as AssistantMessage;
}

/** A model's stream that says `reply`: text in pieces, then any tool calls, then `done`. */
export function scriptedReply(model: Pick<Model<Api>, "api" | "provider" | "id">, reply: ScriptedReply): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const content: AssistantMessage["content"] = [];
  const calls: ToolCall[] = (reply.toolCalls ?? []).map((c, i) => ({ type: "toolCall", id: `call_${Date.now().toString(36)}_${i}`, name: c.name, arguments: c.arguments as ToolCall["arguments"] }));
  const stopReason = calls.length > 0 ? "toolUse" : "stop";
  queueMicrotask(() => {
    const partial = () => message(model, [...content], "pending");
    stream.push({ type: "start", partial: partial() });
    if (reply.text) {
      const index = content.length;
      const block = { type: "text" as const, text: "" };
      content.push(block);
      stream.push({ type: "text_start", contentIndex: index, partial: partial() });
      const size = Math.max(1, reply.chunk ?? 7);
      for (let i = 0; i < reply.text.length; i += size) {
        const delta = reply.text.slice(i, i + size);
        block.text += delta;
        stream.push({ type: "text_delta", contentIndex: index, delta, partial: partial() });
      }
      stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: partial() });
    }
    for (const call of calls) {
      const index = content.length;
      content.push(call);
      stream.push({ type: "toolcall_start", contentIndex: index, partial: partial() });
      stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: partial() });
    }
    stream.push({ type: "done", reason: stopReason, message: message(model, content, stopReason) });
    stream.end();
  });
  return stream;
}

/** The text of the last message the user wrote, as it was sent (Rye's context block left off). */
export function lastUserText(context: Context): string {
  for (let i = context.messages.length - 1; i >= 0; i--) {
    const m = context.messages[i];
    if (m.role !== "user") continue;
    const text = typeof m.content === "string" ? m.content : m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    if (text.startsWith("[System]")) continue;
    return text.split("<rye_context>")[0].trim();
  }
  return "";
}

/**
 * A line `call <tool_name> <JSON arguments>` in the user's message, for a tool the call offers: the scripted model
 * calls it, so a browser check can drive a tool end to end (the bite authoring chat's save_bite_tool) without a model.
 */
const CALL_LINE = /^call ([a-z0-9_]+) (\{.*\})\s*$/m;

/** See the file comment. */
export const echoModel: ModelTransport = (model, context) => {
  if (!context.tools || context.tools.length === 0) return scriptedReply(model, { text: "Scripted reply" });
  const said = lastUserText(context);
  const call = CALL_LINE.exec(said);
  if (call && context.tools.some((t) => t.name === call[1])) {
    // Once the scripted call has a result (after the user's message; the loop may add a "[System]" note between
    // rounds), say what came back, in one line, and stop.
    let result: string | null = null;
    for (let i = context.messages.length - 1; i >= 0; i--) {
      const m = context.messages[i];
      if (m.role === "toolResult" && m.toolName === call[1]) {
        result = m.content.map((b) => (b.type === "text" ? b.text : "")).join("").split("\n")[0];
        break;
      }
      if (m.role === "user" && lastUserText({ ...context, messages: [m] }) === said) break;
    }
    if (result !== null) return scriptedReply(model, { text: `Done: ${result}` });
    try {
      return scriptedReply(model, { toolCalls: [{ name: call[1], arguments: JSON.parse(call[2]) as Record<string, unknown> }] });
    } catch {
      /* not JSON: echo it like any other message */
    }
  }
  // A token in this chat's own shape (its prefix, read off a token it was sent) with a number never issued.
  const prefix = /<[A-Z]{2,20}_([a-z0-9]{2})_\d+>/.exec(said)?.[1];
  const invented = prefix && /\binvent/i.test(said) ? ` And one I made up: <PERSON_${prefix}_9040>.` : "";
  return scriptedReply(model, { text: `This is your message as a model was sent it, with the values put back for you:\n\n> ${said.replace(/\n/g, "\n> ")}${invented}` });
};
