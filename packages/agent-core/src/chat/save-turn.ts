/**
 * `POST /chat/` with `save: true` (the CLI, docs/design/cli.md §3): the server writes the turn into the chat list
 * itself, so a chat started in the terminal is in the web app's list and a web chat continued in the terminal shows
 * the new turn there.
 *
 * It is the same request as a tab's (routing, tags, hand-offs and follow-ups are unchanged); only the writing
 * differs. The stream's events are folded into the stored messages with `applyRunEvent` (`@rye/shared`
 * run-messages.ts, the fold background runs use), plus the three events only a live request has: `agent` (who
 * answers the first reply, and why), `agent_turn_start` (a hand-off: a new reply) and `reply_done` (a reply
 * finished before the stream's `done`). Each write is a server write (`setServerMessages`): it bumps the chat's
 * revision and marks it server-written, so a tab holding an older copy can no longer save over it (store.ts).
 */

import { applyRunEvent, closeReply, lastReplyText, startReply, type PendingPrompt, type RunEvent, type RunMessage } from "@rye/shared";
import type { ChatHistoryRecord, ChatStore } from "./store.js";

/** Written at once on these; while text streams, at most every `TEXT_FLUSH_MS` (as background runs do). */
const FLUSH_ON = new Set(["iter_start", "tool_result", "pause", "prompt", "error", "agent_turn_start", "reply_done", "done"]);
const TEXT_FLUSH_MS = 1_500;
/** A new chat is titled from the first words of its first message until the title model answers. */
const FALLBACK_TITLE_CHARS = 60;

/** The approval options (mcp/approval.ts, tools/mcp-manager.ts): an answer to one is drawn as an approval. */
const APPROVAL_OPTIONS = new Set([
  "Allow once",
  "Allow this tool for this session",
  "Allow read-only tools from this server for this session",
  "Allow with real values (this chat)",
  "Allow with tokens",
  "Deny",
  "Add MCP server",
  "Cancel",
]);

function isApprovalPrompt(prompt: PendingPrompt): boolean {
  const options = prompt.options ?? [];
  return prompt.type === "choice" && options.length > 0 && options.every((o) => APPROVAL_OPTIONS.has(o)) && (options.includes("Deny") || options.includes("Add MCP server"));
}

export interface TurnSaveDeps {
  chats: Pick<ChatStore, "get" | "createChat" | "setServerMessages" | "isDeleted">;
  /** A chat the server wrote: tabs re-read it (`chats` on /tasks/events). `working` while the turn goes on. */
  changed(chatId: string, working: boolean): void;
  /** Asks for a new chat's title (the title model, as `POST /chat/title` does); null when it can't. */
  title?(userText: string, replyText: string, sessionId: string): Promise<string | null>;
  /** Writes a title the model gave (details only). */
  setTitle?(chatId: string, title: string): void;
  now(): number;
  newId(): string;
}

export interface TurnSaveRequest {
  /** The chat to write into; absent for a new chat. */
  chatId?: string;
  sessionId: string;
  /** What the user said, as shown in the chat ("Continue" for Continue). */
  shown: string;
  turnId?: string;
  continue?: boolean;
  model?: string;
  env?: string;
  agentId?: string;
}

export type TurnSaveOpen = TurnSave | { error: string; code: string; status: 400 | 404 | 409 };

/** Checks the request and opens the save; nothing is written until `start`. */
export function openTurnSave(deps: TurnSaveDeps, req: TurnSaveRequest): TurnSaveOpen {
  if (req.chatId === undefined) return new TurnSave(deps, req, null);
  const chat = deps.chats.get(req.chatId);
  if (!chat || deps.chats.isDeleted(req.chatId)) return { error: "There is no such chat.", code: "not_found", status: 404 };
  if (chat.kind !== undefined) return { error: "That chat is a code session or a background run; continue it in the web app.", code: "kind", status: 400 };
  if (chat.sessionId && chat.sessionId !== req.sessionId) return { error: "session_id isn't that chat's session.", code: "session_mismatch", status: 409 };
  return new TurnSave(deps, req, chat);
}

export class TurnSave {
  readonly chatId: string;
  private messages: RunMessage[] = [];
  private pendingPrompt: PendingPrompt | null = null;
  private written = 0;
  private alive = true;
  private ended = false;
  private firstReply = "";
  private titleAsked = false;
  readonly created: boolean;

  constructor(
    private readonly deps: TurnSaveDeps,
    private readonly req: TurnSaveRequest,
    private readonly chat: ChatHistoryRecord | null,
  ) {
    this.chatId = chat?.id ?? deps.newId();
    this.created = chat === null;
  }

  /**
   * Where the reply being written sits in the chat's messages (the web app's `/c/<id>?m=<index>`): set by `start`
   * and moved on by each hand-off. The CLI links what it can't draw to it.
   */
  get replyIndex(): number {
    return this.messages.length - 1;
  }

  /** Writes the user's message and an empty reply (a new chat is made here). False when the chat is gone. */
  start(): boolean {
    const now = this.deps.now();
    const before = ((this.chat?.messages ?? []) as RunMessage[]).map((m) => (m.paused ? { ...m, paused: false } : m));
    // Continue, an answer to the chat's question or approval: drawn inline in the reply, as the web app draws them.
    const asked = this.chat?.pendingPrompt;
    const kind = this.req.continue ? "continue" : asked ? (isApprovalPrompt(asked) ? "approval" : "answer") : undefined;
    const user: RunMessage = { role: "user", content: this.req.shown, ...(this.req.turnId ? { id: this.req.turnId } : {}), ...(kind ? { kind } : {}) };
    this.messages = startReply([...before, user], now, { agentId: this.req.agentId ?? this.chat?.agentId, model: this.req.model });
    if (this.created) {
      const record: ChatHistoryRecord = {
        id: this.chatId,
        title: this.req.shown.trim().slice(0, FALLBACK_TITLE_CHARS) || "New chat",
        sessionId: this.req.sessionId,
        messages: this.messages,
        updatedAt: now,
        ...(this.req.model ? { model: this.req.model } : {}),
        ...(this.req.env ? { env: this.req.env } : {}),
        ...(this.req.agentId ? { agentId: this.req.agentId } : {}),
      };
      this.alive = this.deps.chats.createChat(record) !== null;
    } else {
      this.alive = this.write();
    }
    this.written = now;
    if (this.alive) this.deps.changed(this.chatId, true);
    return this.alive;
  }

  /** One event of the request, as streamed. */
  apply(event: RunEvent): void {
    if (!this.alive) return;
    const now = this.deps.now();
    const last = this.messages[this.messages.length - 1];
    switch (event.type) {
      case "agent":
        // Who answers the first reply, and why (the reply's details show it).
        if (last?.role === "assistant" && typeof event.agent_id === "string") {
          this.messages = [
            ...this.messages.slice(0, -1),
            { ...last, agentId: event.agent_id, ...(typeof event.routed === "string" && last.meta ? { meta: { ...last.meta, routed: event.routed } as RunMessage["meta"] } : {}) },
          ];
        }
        break;
      case "agent_turn_start":
        // A hand-off or follow-up: the next agent's reply.
        if (typeof event.agent_id === "string") {
          const next = startReply(this.messages, now, { agentId: event.agent_id, model: this.req.model });
          const reply = next[next.length - 1];
          this.messages = typeof event.routed === "string" && reply.meta ? [...next.slice(0, -1), { ...reply, meta: { ...reply.meta, routed: event.routed } as RunMessage["meta"] }] : next;
        }
        break;
      case "prompt":
        // A subagent's question (`live`) isn't the chat's: it is answered at its own route while the run goes on.
        if (event.live !== true && typeof event.question === "string" && typeof event.prompt_type === "string") {
          this.pendingPrompt = {
            id: typeof event.prompt_id === "string" ? event.prompt_id : this.deps.newId(),
            type: event.prompt_type as PendingPrompt["type"],
            question: event.question,
            ...(Array.isArray(event.options) ? { options: event.options.map(String) } : {}),
            ...(event.multi_select === true ? { multiSelect: true } : {}),
            ...(event.prompt_pii === "tokens" || event.prompt_pii === "real" ? { pii: event.prompt_pii } : {}),
            ...(typeof event.prompt_tool === "string" ? { tool: event.prompt_tool } : {}),
          };
        }
        break;
      case "reply_done":
        this.noteReply();
        this.messages = applyRunEvent(this.messages, { type: "done" }, now);
        break;
      default:
        if (event.type === "done") this.noteReply();
        this.messages = applyRunEvent(this.messages, event, now);
    }
    if (event.type === "done" || event.type === "error") this.ended = true;
    if (FLUSH_ON.has(event.type) || (event.type === "token" && now - this.written >= TEXT_FLUSH_MS)) {
      this.alive = this.write();
      this.written = now;
      if (this.alive) this.deps.changed(this.chatId, !this.ended);
    }
    if ((event.type === "reply_done" || event.type === "done") && this.created && !this.titleAsked) void this.askTitle();
  }

  /** The request is over: a reply cut short (Stop, a closed connection) is marked stopped, and the chat written. */
  finish(): void {
    if (!this.alive) return;
    if (!this.ended && !this.pendingPrompt) this.messages = closeReply(this.messages, this.deps.now(), "stopped");
    this.alive = this.write();
    if (this.alive) this.deps.changed(this.chatId, false);
  }

  private noteReply(): void {
    if (!this.firstReply) this.firstReply = lastReplyText(this.messages);
  }

  private write(): boolean {
    try {
      return this.deps.chats.setServerMessages(this.chatId, this.messages, { pendingPrompt: this.pendingPrompt }, this.deps.now()) !== null;
    } catch (err) {
      console.error(`[${new Date().toISOString()}] [chat] couldn't save chat ${this.chatId}:`, err);
      return false;
    }
  }

  /** A new chat is titled once its first reply is in, as the web app titles its own. */
  private async askTitle(): Promise<void> {
    this.titleAsked = true;
    // An agent's own chat keeps the agent's name, as in the web app.
    if (!this.deps.title || !this.deps.setTitle || this.req.agentId) return;
    try {
      const title = await this.deps.title(this.req.shown, this.firstReply, this.req.sessionId);
      if (title?.trim()) {
        this.deps.setTitle(this.chatId, title.trim());
        this.deps.changed(this.chatId, false);
      }
    } catch {
      // The first words stay as the title.
    }
  }
}
