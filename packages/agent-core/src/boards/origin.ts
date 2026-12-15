/**
 * Where a stored result came from, read from its chat's session file: the tool call whose result names it
 * (`[rye:result:res_…]` or the id itself). Only the session file is read: the investigation log (history.db) is never
 * opened, so pinning never creates it. In PII mode the session holds tokens; `restore` puts the values back, since a
 * pinned result is the user's copy and is kept with real values.
 */

import type { BoardResultOrigin } from "@rye/shared";

interface Block {
  type?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  text?: string;
}
interface Msg {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  toolName?: string;
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? (content as Block[]).map((b) => (typeof b?.text === "string" ? b.text : "")).join("\n") : "";

export function resultOrigin(messages: readonly unknown[], resultId: string, restore: (text: string) => string = (t) => t): BoardResultOrigin | undefined {
  const calls = new Map<string, Block>();
  for (const raw of messages) {
    const m = raw as Msg;
    if (m?.role === "assistant" && Array.isArray(m.content)) {
      for (const b of m.content as Block[]) if (b?.type === "toolCall" && b.id) calls.set(b.id, b);
    }
  }
  for (const raw of messages) {
    const m = raw as Msg;
    if (m?.role !== "toolResult" || !m.toolCallId) continue;
    if (!textOf(m.content).includes(resultId)) continue;
    const call = calls.get(m.toolCallId);
    const tool = call?.name ?? m.toolName;
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(restore(JSON.stringify(call?.arguments ?? {}))) as Record<string, unknown>;
    } catch {
      args = {};
    }
    const str = (k: string) => (typeof args[k] === "string" && args[k] ? (args[k] as string) : undefined);
    const sql = str("sql") ?? str("query");
    const origin: BoardResultOrigin = { ...(tool ? { tool } : {}) };
    if (sql) {
      origin.sql = sql;
      const connection = str("connection");
      if (connection) origin.connection = connection;
      const database = str("database");
      if (database) origin.database = database;
    } else if (Object.keys(args).length) origin.args = args;
    return origin;
  }
  return undefined;
}
