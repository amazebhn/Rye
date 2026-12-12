/**
 * Tools for looking back at earlier conversations: search them, then read one. Also how a stored chat reads as
 * text (`chatLines`), which a chat the user tagged in a message is given from (agent/references.ts `chatNote`).
 */

import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ChatStore } from "../chat/store.js";
import { carryKnownValues } from "../chat/carry-pii.js";
import { piiCut } from "../pii/service.js";
import { readPastSpan, shortDate } from "../chat/when.js";
import { toolTitle } from "./titles.js";

/** Messages one read_chat_tool call returns by default, and at most. */
export const READ_MESSAGES = 16;
export const READ_MESSAGES_MAX = 40;
/** Characters of one message shown; a call reading one or two messages shows up to `READ_ONE_CHARS` of each. */
const READ_MESSAGE_CHARS = 1500;
const READ_ONE_CHARS = 6000;

/**
 * search_chats_tool as it was before listing and filters (`[context] chat_list = false`): a query is required. Kept
 * so the recall benchmark's `off` arm measures today's tools (docs/design/journal.md §4).
 */
export const LEGACY_SEARCH_CHATS_TOOL: Tool = {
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
};

/** Chats a listing (no query) returns by default, and at most. */
export const LIST_CHATS = 10;
export const LIST_CHATS_MAX = 25;

export const chatTools: Tool[] = [
  {
    name: "search_chats_tool",
    description:
      "Find the user's earlier conversations. With `query`: chats holding its words (an exact phrase in double quotes), then ones saying something similar. " +
      "Without one: the latest chats. Use it when the user refers to something discussed before (\"last time you said…\", \"what did we decide about X\"). " +
      "Returns id, date, who answered and excerpts; read one with read_chat_tool. The current chat is left out.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ description: 'Words to look for, e.g. "replication lag orders-db". Fewer, more specific words work best.' })),
      by: Type.Optional(Type.String({ description: 'Only chats this agent answered in: its name or @tag, "rye", or "me" for yourself' })),
      since: Type.Optional(Type.String({ description: 'e.g. "2026-12-01", "yesterday", "last week", "dec 9". Skip for vague times ("last time", "the other day")' })),
      until: Type.Optional(Type.String({ description: "Same forms as since" })),
      include_runs: Type.Optional(Type.Boolean({ description: "Also background task runs' chats" })),
      offset: Type.Optional(Type.Number({ description: "Skip this many (paging)" })),
      limit: Type.Optional(Type.Number({ description: `Chats to return (default 5 with a query, ${LIST_CHATS} without; max ${LIST_CHATS_MAX})` })),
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

export interface SearchChatsArgs {
  query?: string;
  by?: string;
  since?: string;
  until?: string;
  include_runs?: boolean;
  offset?: number;
  limit?: number;
}

/** Who is calling and whose clock: what `by: "me"` and the dates mean. */
export interface SearchChatsContext {
  sessionId?: string;
  /** The agent running the tool; none means Rye. */
  agentId?: string;
  agents?: ReadonlyArray<{ id: string; name: string; slug: string }>;
  timeZone?: string;
  now?: number;
  /** `[context] chat_list` off: the old tool (a query required, no filters). */
  legacy?: boolean;
}

/** A chat's id as listings show it: its first 8 characters, more when another chat starts the same way. */
export function shortChatId(id: string, all: readonly string[]): string {
  for (let n = 8; n < id.length; n += 4) {
    const head = id.slice(0, n);
    if (!all.some((other) => other !== id && other.startsWith(head))) return head;
  }
  return id;
}

/** "Rye", "Marvin (@marvin)", "an agent" (one since deleted). */
function answererName(who: string, agents: SearchChatsContext["agents"]): string {
  if (who === "rye") return "Rye";
  const agent = agents?.find((a) => a.id === who);
  return agent ? `${agent.name} (@${agent.slug})` : "an agent";
}

/** Who `by` names: "rye", an agent's id, or an error to give back. */
function readBy(by: string, ctx: SearchChatsContext): string | { error: string } {
  const raw = by.trim().replace(/^@/, "");
  const lower = raw.toLowerCase();
  if (["me", "self", "myself", "you", "yourself"].includes(lower)) return ctx.agentId ?? "rye";
  if (lower === "rye") return "rye";
  const agents = ctx.agents ?? [];
  const found = agents.find((a) => a.id === raw) ?? agents.find((a) => a.slug.toLowerCase() === lower) ?? agents.find((a) => a.name.toLowerCase() === lower);
  if (found) return found.id;
  const names = ["rye", ...agents.map((a) => `@${a.slug}`)].join(", ");
  return { error: `No agent "${by}". Use one of: ${names}, or "me".` };
}

export async function searchChatsForAgent(store: ChatStore, args: SearchChatsArgs, ctxOrSession: SearchChatsContext | string = {}): Promise<string> {
  const ctx: SearchChatsContext = typeof ctxOrSession === "string" ? { sessionId: ctxOrSession } : ctxOrSession;
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (ctx.legacy) {
    if (!query) return "search_chats_tool needs a query.";
    const limit = Math.min(Math.max(1, Math.round(args.limit ?? 5)), 10);
    return formatHits(await store.search(query, { limit, maxMessagesPerChat: 2, excludeSessionId: ctx.sessionId }), query, null);
  }

  const now = ctx.now ?? Date.now();
  const zone = ctx.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  let from = -Infinity;
  let to = Infinity;
  for (const [key, value] of [["since", args.since], ["until", args.until]] as const) {
    if (typeof value !== "string" || !value.trim()) continue;
    const span = readPastSpan(value, now, zone);
    if (!span) return `Couldn't read ${key} "${value}" as a date. Use '2026-12-01', 'yesterday', 'last week', '3 days ago', 'monday' or 'dec 9'.`;
    if (key === "since") from = span.from;
    else to = span.to;
  }
  let by: string | null = null;
  if (typeof args.by === "string" && args.by.trim()) {
    const read = readBy(args.by, ctx);
    if (typeof read !== "string") return read.error;
    by = read;
  }

  const summaries = store.summaries();
  const byId = new Map(summaries.map((s) => [s.id, s]));
  const allIds = summaries.map((s) => s.id);
  // Chats of the kinds a person reads as conversations: not a background run's (unless asked), never this one.
  // The kinds a person reads as conversations: not a background run's (unless asked), never this one.
  const kindOk = (id: string): boolean => {
    const s = byId.get(id);
    if (!s || (ctx.sessionId && s.sessionId === ctx.sessionId)) return false;
    return !(s.kind === "run" && args.include_runs !== true);
  };
  const inRange = (id: string): boolean => {
    const at = byId.get(id)?.updatedAt ?? Number.NaN;
    return at >= from && at < to;
  };
  const dated = Number.isFinite(from) || Number.isFinite(to);
  // How far a chat is from the asked-for dates (0 inside), for the nearest ones when nothing is inside.
  const distance = (at: number) => (at < from ? from - at : at >= to ? at - to : 0);
  const offset = Math.max(0, Math.round(args.offset ?? 0));
  const filters = [by ? `answered by ${answererName(by, ctx.agents)}` : "", Number.isFinite(from) ? `since ${shortDate(from, now, zone)}` : "", Number.isFinite(to) ? `before ${shortDate(to, now, zone)}` : ""].filter(Boolean).join(", ");
  // "between Nov 30 and today", "before Dec 1", "between Nov 1 and Nov 30" (`to` is exclusive).
  const range = !dated
    ? ""
    : !Number.isFinite(to)
      ? `between ${shortDate(from, now, zone)} and today`
      : !Number.isFinite(from)
        ? `before ${shortDate(to, now, zone)}`
        : `between ${shortDate(from, now, zone)} and ${shortDate(to - 1, now, zone)}`;
  const outsideHead = `Outside that range (dates like "last time" or "the other day" are loose, so check these):`;
  const listLine = (s: (typeof summaries)[number], answerers: Map<string, Set<string>>) => {
    const who = [...(answerers.get(s.id) ?? [])].map((w) => answererName(w, ctx.agents));
    const kind = s.kind === "run" ? " · background run" : s.kind === "code" ? " · code session" : "";
    return `- ${s.title} · ${shortDate(s.updatedAt, now, zone)} · ${who.length ? who.join(", ") : "no replies"} · ${s.messageCount} messages${kind} · id ${shortChatId(s.id, allIds)}`;
  };

  if (!query) {
    const limit = Math.min(Math.max(1, Math.round(args.limit ?? LIST_CHATS)), LIST_CHATS_MAX);
    let all = summaries.filter((s) => kindOk(s.id));
    const answerers = store.answerers(all.map((s) => s.id));
    if (by) all = all.filter((s) => answerers.get(s.id)?.has(by!));
    const chats = all.filter((s) => inRange(s.id));
    const page = chats.slice(offset, offset + limit);
    if (page.length === 0 && chats.length > 0) return `No more conversations past ${offset}.`;
    if (page.length === 0) {
      const who = by ? ` answered by ${answererName(by, ctx.agents)}` : "";
      if (!dated || all.length === 0) return `No earlier conversations${filters ? ` ${filters}` : ""}.`;
      // Nothing in the range: the chats nearest to it, newest first, rather than a flat "no record".
      const near = [...all].sort((a, b) => distance(a.updatedAt) - distance(b.updatedAt)).slice(0, OUTSIDE_RANGE).sort((a, b) => b.updatedAt - a.updatedAt);
      return `No chats${who} ${range}.\n${outsideHead}\n${near.map((s) => listLine(s, answerers)).join("\n")}`;
    }
    const lines = page.map((s) => listLine(s, answerers));
    const more = offset + page.length < chats.length ? `\nMore: search_chats_tool(offset=${offset + page.length}${by ? `, by="${args.by}"` : ""}).` : "";
    return `Chats${filters ? ` ${filters}` : ""}, newest first (${offset + 1}–${offset + page.length} of ${chats.length}):\n${lines.join("\n")}${more}`;
  }

  const limit = Math.min(Math.max(1, Math.round(args.limit ?? 5)), 10);
  // Filters apply after the search, so ask for more than will be shown.
  const filtered = Boolean(by) || dated || args.include_runs === true;
  const found = await store.search(query, { limit: filtered ? 60 : offset + limit + 10, maxMessagesPerChat: 2, excludeSessionId: ctx.sessionId });
  let all = found.filter((h) => kindOk(h.chatId));
  const answerers = store.answerers(all.map((h) => h.chatId));
  if (by) all = all.filter((h) => answerers.get(h.chatId)?.has(by!));
  const hits = all.filter((h) => inRange(h.chatId));
  const who = (id: string) => [...(answerers.get(id) ?? [])].map((w) => answererName(w, ctx.agents)).join(", ");
  const show = { short: (id: string) => shortChatId(id, allIds), who, date: (ms: number) => shortDate(ms, now, zone), filters };
  // Nothing matches in the range, but something does outside it: say so, then show the best of those (search order).
  if (hits.length === 0 && dated && all.length > 0) {
    return `Nothing ${range} matches "${query}".\n${outsideHead}\n\n${formatHits(all.slice(0, OUTSIDE_RANGE), query, show)}`;
  }
  const page = hits.slice(offset, offset + limit);
  const out = formatHits(page, query, show);
  return offset + page.length < hits.length ? `${out}\n\nMore: search_chats_tool(query=${JSON.stringify(query)}, offset=${offset + page.length}).` : out;
}

/** Chats shown from outside the asked-for dates when none inside them match. */
const OUTSIDE_RANGE = 5;

function formatHits(
  hits: Awaited<ReturnType<ChatStore["search"]>>,
  query: string,
  show: { short: (id: string) => string; who: (id: string) => string; date: (ms: number) => string; filters: string } | null,
): string {
  if (hits.length === 0) return `No earlier conversations match "${query}"${show?.filters ? ` (${show.filters})` : ""}. Try fewer or different words${show ? ", or leave out the query to list the latest chats" : ""}.`;
  return hits
    .map((hit) => {
      // "related": found by meaning, so the words searched for may not appear in the excerpt.
      const lines = hit.matches.map((m) => `  - message ${m.index} (${m.role === "user" ? "user" : show ? "reply" : "Rye"}${m.related ? ", related" : ""}): ${m.snippet}`);
      const more = hit.matchCount > hit.matches.length ? `  - …and ${hit.matchCount - hit.matches.length} more matching message(s)` : "";
      // A partial match: say which words it lacks, so it isn't read as covering the whole query.
      const missing = hit.missing?.length ? `  - does not mention: ${hit.missing.join(", ")}` : "";
      const head = show
        ? `### ${hit.title} _(id ${show.short(hit.chatId)}, ${show.date(hit.updatedAt)}${show.who(hit.chatId) ? `, answered by ${show.who(hit.chatId)}` : ""})_`
        : `### ${hit.title} _(chat_id: ${hit.chatId}, last active ${day(hit.updatedAt)})_`;
      return [head, ...lines, more, missing].filter(Boolean).join("\n");
    })
    .join("\n\n");
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : null);

export function readChatForAgent(
  store: ChatStore,
  args: { chat_id: string; message?: number; before?: number; limit?: number },
  agentName?: (id: string) => string | undefined,
): string {
  // A listing's short id (its first characters) names the chat too.
  const chat = store.get(store.resolveId(String(args.chat_id ?? "")) ?? String(args.chat_id ?? ""));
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
