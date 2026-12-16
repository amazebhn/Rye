import { createParser } from "eventsource-parser";
import type { SSEEvent } from "@rye/shared";
import { getEffectiveAgentUrl } from "./config.js";

/** The client for Rye's HTTP API: JSON routes and the `POST /chat/` event stream. */

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** What `POST /chat/` takes from the CLI (a subset of the web app's body; see server.ts). */
export interface ChatRequest {
  message?: string;
  /** Continue after the tool-round limit; replaces `message`. */
  continue?: true;
  session_id?: string;
  model?: string;
  env?: string;
  /** A new chat's PII mode, sent with its first message (the server keeps a chat's switch by session). */
  pii?: boolean;
  /** SOPs, tasks, notes and chats brought into this message (agent-core `parseContextRefs`). */
  references?: ContextRef[];
  /** The chat (in the web app's list) this turn belongs to; with `save`, the server writes the turn into it. */
  chat_id?: string;
  /** Save the turn into the chat list (a new chat when `chat_id` is absent): cli.md §3. */
  save?: true;
}

/** Answers a subagent's live approval; false when it is no longer waiting (answered elsewhere, withdrawn). */
export async function answerLivePrompt(promptId: string, sessionId: string | undefined, answer: string): Promise<boolean> {
  try {
    await apiJson(`/chat/approvals/${encodeURIComponent(promptId)}`, { method: "POST", json: { answer, ...(sessionId ? { session_id: sessionId } : {}) } });
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return false;
    throw err;
  }
}

export type ContextRef = { type: "sop"; id: number } | { type: "task"; id: number } | { type: "note"; path: string } | { type: "chat"; id: string };

async function failure(resp: Response): Promise<ApiError> {
  const body = (await resp.json().catch(() => null)) as { error?: unknown } | null;
  const detail = typeof body?.error === "string" ? body.error : resp.statusText;
  return new ApiError(`${resp.status} ${detail}`.trim(), resp.status);
}

export async function apiJson<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const { json, ...rest } = init ?? {};
  const resp = await fetch(`${getEffectiveAgentUrl()}${path}`, {
    ...rest,
    ...(json !== undefined ? { body: JSON.stringify(json), headers: { "Content-Type": "application/json", ...rest.headers } } : {}),
  });
  if (!resp.ok) throw await failure(resp);
  return (await resp.json()) as T;
}

/**
 * One `POST /chat/` request, as its events. The server ends every stream with `done` or `error` (AGENTS.md); a stream
 * that closes without either just ends here, and the caller says so. Aborting `signal` closes the connection, which
 * the server takes as Stop.
 */
export async function* streamChat(body: ChatRequest, signal?: AbortSignal): AsyncGenerator<SSEEvent> {
  const resp = await fetch(`${getEffectiveAgentUrl()}/chat/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!resp.ok) throw await failure(resp);
  if (!resp.body) throw new Error("The server sent no response body.");

  const queue: SSEEvent[] = [];
  const parser = createParser({
    onEvent(event) {
      if (!event.data || event.data === "[DONE]") return;
      try {
        queue.push(JSON.parse(event.data) as SSEEvent);
      } catch {
        // Not JSON: not one of Rye's events.
      }
    },
  });

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.feed(decoder.decode(value, { stream: true }));
      while (queue.length > 0) yield queue.shift()!;
    }
    while (queue.length > 0) yield queue.shift()!;
  } finally {
    reader.releaseLock();
  }
}

export interface Health {
  status: string;
  harness?: string;
  provider?: string;
  providers?: string[];
  model?: string;
  config_file?: string;
  /** The web app's address (`[web_url]`, `RYE_WEB_URL`): where the CLI's links point. */
  web_url?: string;
}

/** The web app's address: the server's `web_url`, else `RYE_WEB_URL`, else none (links are then only named). */
export function webUrlOf(health: Health | null): string | undefined {
  const url = health?.web_url ?? process.env.RYE_WEB_URL;
  return url ? url.replace(/\/+$/, "") : undefined;
}

/** `GET /health`, or null when nothing answers within 3 s. */
export async function checkAgentHealth(): Promise<Health | null> {
  try {
    const resp = await fetch(`${getEffectiveAgentUrl()}/health`, { signal: AbortSignal.timeout(3000) });
    return resp.ok ? ((await resp.json()) as Health) : null;
  } catch {
    return null;
  }
}

/** Tool name → the title people see ("Run SQL query"), from `GET /chat/tools`; empty if that fails. */
export async function fetchToolTitles(): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  try {
    const data = await apiJson<{ groups?: Array<{ tools?: Array<{ name: string; title?: string }> }> }>("/chat/tools");
    for (const group of data.groups ?? []) {
      for (const tool of group.tools ?? []) if (tool.title) titles.set(tool.name, tool.title);
    }
  } catch {
    // The fallback title (render.ts) does.
  }
  return titles;
}
