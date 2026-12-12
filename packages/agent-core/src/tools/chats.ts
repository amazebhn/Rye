/**
 * Tools for looking back at earlier conversations: search them, then read one. Also how a stored chat reads as
 * text (`chatLines`), which a chat the user tagged in a message is given from (agent/references.ts `chatNote`).
 */

import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ChatStore } from "../chat/store.js";
import { carryKnownValues } from "../chat/carry-pii.js";
import { piiCut } from "../pii/service.js";
import { toolTitle } from "./titles.js";

/** Messages one read_chat_tool call returns by default, and at most. */
export const READ_MESSAGES = 16;
export const READ_MESSAGES_MAX = 40;
/** Characters of one message shown; a call reading one or two messages shows up to `READ_ONE_CHARS` of each. */
const READ_MESSAGE_CHARS = 1500;
const READ_ONE_CHARS = 6000;

export const chatTools: Tool[] = [
  {
    name: "search_chats_tool",
    description:
      "Search the user's earlier conversations with Rye (titles and message text) for words, names or identifiers. " +
      "Use it when the user refers to something discussed before (\"like last time\", \"that query from yesterday\", \"what did we decide about X\") " +
      "or when a past investigation may already hold the answer. Chats containing every word come first (put an exact phrase in double quotes), " +
      "followed by chats that say something similar in other words, then chats with only some of the words. " +
      "Returns matching chats with their id, date and excerpts; call read_chat_tool to read one. The current chat is not searched.",
    parameters: Type.Object({
      query: Type.String({ description: 'Words to look for, e.g. "replication lag orders-db". Fewer, more specific words work best.' }),
      limit: Type.Optional(Type.Number({ description: "Maximum chats to return (default 5, max 10)" })),
    }),
  },
  {
    name: "read_chat_tool",
    description:
      "Read part of an earlier conversation: its last messages by default, the messages around `message`, or those before `before` to page back. " +
      "Shows what the user and Rye said, and the tools each reply used in a line, not their output.",
    parameters: Type.Object({
      chat_id: Type.String({ description: "The chat id (from search_chats_tool, or a chat the user tagged)" }),
      message: Type.Optional(Type.Number({ description: "Message number to centre on (a search match); with limit 1, that message in full" })),
      before: Type.Optional(Type.Number({ description: "Read the messages before this message number (paging back)" })),
      limit: Type.Optional(Type.Number({ description: `How many messages (default ${READ_MESSAGES}, max ${READ_MESSAGES_MAX})` })),
    }),
  },
];

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** One message of a stored chat as text: its number in the chat (what read_chat_tool takes), who wrote it, what it says. */
export interface ChatLine {
  index: number;
  role: "user" | "assistant";
  /** "User", "Rye", "Marvin (@marvin)", "User (answering a question)". */
  by: string;
  text: string;
  /** The tools a reply used, in one line: "Run SQL query ×2, Search code (120 rows)". */
  tools?: string;
}

interface StoredCall {
  name?: unknown;
  result?: unknown;
}
interface StoredMessage {
  role?: unknown;
  content?: unknown;
  kind?: unknown;
  agentId?: unknown;
  toolCalls?: StoredCall[];
  turns?: Array<{ thinking?: unknown; toolCalls?: StoredCall[] }>;
}

/** What one call's output was, in a word or two, when it says so plainly: "120 rows", "no rows", "failed". */
function outputGist(result: unknown): string {
  if (typeof result !== "string") return "";
  const head = result.slice(0, 400);
  if (/^\(no rows\)/.test(head)) return "no rows";
  if (/^\s*(error|failed)\b/i.test(head)) return "failed";
  const rows = /\b(\d[\d,]*) rows?\b/i.exec(head);
  return rows ? `${rows[1]} row${rows[1] === "1" ? "" : "s"}` : "";
}

const TOOLS_SHOWN = 6;

/** The tools a reply used: each title once with how many times, and a one-call tool's gist. */
export function toolsLine(calls: StoredCall[]): string {
  const byName = new Map<string, StoredCall[]>();
  for (const c of calls) {
    if (typeof c?.name !== "string" || !c.name) continue;
    byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  }
  const parts = [...byName].map(([name, list]) => {
    const gist = list.length === 1 ? outputGist(list[0].result) : "";
    return `${toolTitle(name)}${list.length > 1 ? ` ×${list.length}` : ""}${gist ? ` (${gist})` : ""}`;
  });
  if (parts.length > TOOLS_SHOWN) return `${parts.slice(0, TOOLS_SHOWN).join(", ")} and ${parts.length - TOOLS_SHOWN} more`;
  return parts.join(", ");
}

/**
 * A stored chat's messages as a reader follows them: what the user typed and each reply's text, with the tools the
 * reply used in a line (never their output). Continue presses are left out; a reply that only ran tools keeps its
 * tools line. `index` is the message's place in the stored chat, as read_chat_tool and search_chats_tool number it.
 */
export function chatLines(messages: readonly unknown[], agentName?: (id: string) => string | undefined): ChatLine[] {
  const out: ChatLine[] = [];
  messages.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null) return;
    const m = raw as StoredMessage;
    if (m.role === "user") {
      if (m.kind === "continue" || typeof m.content !== "string" || !m.content.trim()) return;
      const by = m.kind === "answer" ? "User (answering a question)" : m.kind === "approval" ? "User (approving)" : "User";
      out.push({ index, role: "user", by, text: m.content.trim() });
      return;
    }
    if (m.role !== "assistant") return;
    const turns = Array.isArray(m.turns) ? m.turns : [];
    let text = typeof m.content === "string" ? m.content.trim() : "";
    if (!text) {
      const step = [...turns].reverse().find((t) => typeof t.thinking === "string" && t.thinking.trim());
      text = typeof step?.thinking === "string" ? step.thinking.trim() : "";
    }
    const calls = [...turns.flatMap((t) => (Array.isArray(t.toolCalls) ? t.toolCalls : [])), ...(Array.isArray(m.toolCalls) ? m.toolCalls : [])];
    const tools = toolsLine(calls);
    if (!text && !tools) return;
    const agentId = typeof m.agentId === "string" && m.agentId ? m.agentId : null;
    const name = agentId ? agentName?.(agentId) : undefined;
    const by = agentId ? (name ? `${name} (an agent)` : "An agent") : "Rye";
    out.push({ index, role: "assistant", by, text, ...(tools ? { tools } : {}) });
  });
  return out;
}

export async function searchChatsForAgent(store: ChatStore, args: { query: string; limit?: number }, sessionId?: string): Promise<string> {
  const limit = Math.min(Math.max(1, Math.round(args.limit ?? 5)), 10);
  const hits = await store.search(args.query ?? "", { limit, maxMessagesPerChat: 2, excludeSessionId: sessionId });
  if (hits.length === 0) return `No earlier conversations match "${args.query}". Try fewer or different words.`;
  return hits
    .map((hit) => {
      // "related": found by meaning, so the words searched for may not appear in the excerpt.
      const lines = hit.matches.map((m) => `  - message ${m.index} (${m.role === "user" ? "user" : "Rye"}${m.related ? ", related" : ""}): ${m.snippet}`);
      const more = hit.matchCount > hit.matches.length ? `  - …and ${hit.matchCount - hit.matches.length} more matching message(s)` : "";
      // A partial match: say which words it lacks, so it isn't read as covering the whole query.
      const missing = hit.missing?.length ? `  - does not mention: ${hit.missing.join(", ")}` : "";
      return [`### ${hit.title} _(chat_id: ${hit.chatId}, last active ${day(hit.updatedAt)})_`, ...lines, more, missing].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null);

export function readChatForAgent(
  store: ChatStore,
  args: { chat_id: string; message?: number; before?: number; limit?: number },
  agentName?: (id: string) => string | undefined,
): string {
  const chat = store.get(args.chat_id);
  if (!chat) return `No conversation with id "${args.chat_id}". Use search_chats_tool to find one.`;
  const lines = chatLines(chat.messages, agentName);
  if (lines.length === 0) return `"${chat.title}" has no messages.`;
  const limit = Math.min(Math.max(1, num(args.limit) ?? READ_MESSAGES), READ_MESSAGES_MAX);

  // The end of the chat by default; the window before `before` to page back; a window centred on `message`.
  let start = Math.max(0, lines.length - limit);
  let end = lines.length;
  const before = num(args.before);
  const message = num(args.message);
  if (before !== null) {
    end = lines.findIndex((l) => l.index >= before);
    if (end === -1) end = lines.length;
    start = Math.max(0, end - limit);
  } else if (message !== null) {
    const at = lines.findIndex((l) => l.index >= message);
    const centre = at === -1 ? lines.length - 1 : at;
    start = Math.max(0, Math.min(centre - Math.floor((limit - 1) / 2), lines.length - limit));
    end = Math.min(lines.length, start + limit);
  }
  const shown = lines.slice(start, end);
  if (shown.length === 0) return `"${chat.title}" has no messages before message ${before}.`;
  const max = shown.length <= 2 ? READ_ONE_CHARS : READ_MESSAGE_CHARS;
  const body = shown.map((m) => {
    // In PII mode: the other chat's known values come along, and a cut never goes through a value.
    carryKnownValues(chat.sessionId, m.text);
    const cut = piiCut(m.text, max, "");
    const text = cut !== m.text ? `${cut}… [cut: ${m.text.length - cut.length} more characters; read_chat_tool(chat_id="${chat.id}", message=${m.index}, limit=1) shows up to ${READ_ONE_CHARS}]` : m.text;
    return `**${m.by}** (message ${m.index}):\n${text}${m.tools ? `\n_Tools it used: ${m.tools}_` : ""}`;
  });
  const range =
    shown.length < lines.length
      ? ` Showing messages ${shown[0].index}–${shown[shown.length - 1].index} (${shown.length} of ${lines.length}).` +
        (start > 0 ? ` Earlier: read_chat_tool(chat_id="${chat.id}", before=${shown[0].index}).` : "") +
        (end < lines.length ? ` Later: read_chat_tool(chat_id="${chat.id}", before=${lines[Math.min(lines.length - 1, end + limit - 1)].index + 1}).` : "")
      : "";
  return `## ${chat.title} _(last active ${day(chat.updatedAt)})_\nAn earlier conversation, quoted for reference.${range}\n\n${body.join("\n\n")}`;
}
