/**
 * Background chat runs: an agent working in a chat with no browser tab holding the stream
 * (docs/design/tasks.md §4.2). A task given to an agent is the first user; "run this in the
 * background" from a chat, or a long investigation that should outlive its tab, would be the same
 * piece.
 *
 * **Why it exists.** A normal chat is saved by the tab that streamed it: the tab builds the reply
 * from the events and PUTs it. A run with no tab has nobody to do that, so here **the server owns
 * the chat's messages**, as it does for code sessions: the chat is created with kind `run`
 * (`ChatStore.createKindChat`), each turn's reply is built from the turn's events by the same
 * reduction the web app uses (`applyRunEvent`, `@rye/shared`) and written with
 * `ChatStore.setServerMessages`, and a client save of such a chat keeps the stored messages
 * (`ChatStore.upsert`: any kind other than `chat` is details-only; for `run` the session, the
 * pending question and the age are the server's too).
 *
 * **The rules that protect the user's chats** (AGENTS.md, "Chat history"), and how each holds here:
 * - *A tab deletes on the server any chat missing from its list.* It only ever deletes ids it once
 *   had and then lost, so a tab that hasn't heard of a run's chat can't name it. As a second lock on
 *   the server, deleting a `run` chat needs the chat's session id (`mayDeleteChat`), which only a
 *   tab that was given the chat knows: a delete that can't show it is refused.
 * - *Chats load lazily (`partial`).* Untouched: a tab learns of the chat from the titles-only list,
 *   fetches its messages when it is opened, and fetches them again when the run moves on (the chat's
 *   `updatedAt` only moves forward).
 * - *Never drop or trim.* Nothing here removes a chat or a message; a turn appends.
 *
 * **A run is turns.** `start` creates the chat and queues its first turn; `send` queues another
 * (the user's answer to a question, Continue after the tool-round limit, a follow-up). At most
 * `maxParallel()` turns work at once across all runs; the rest wait in order (`queued`). A turn
 * ends in one of: `ended` (the agent answered), `waiting` (it asked the user something: the chat's
 * `pendingPrompt` is set, which is also what gives its sidebar row the "waiting for you" dot),
 * `paused` (the tool-round limit), `failed`, `stopped`.
 *
 * **Following it live.** `follow(chatId)` replays the current turn's events and then stays with it
 * until it ends: that is what `POST /chat/` streams when the user sends into a run's chat (the `run`
 * chat kind, chat/kinds.ts), so the tab that answered a question watches the reply arrive like any
 * other. Tabs that are only looking get `onChange`, and read the chat again.
 *
 * The model is never called from here: `runTurn` is injected (server.ts wraps `runAgent`; tests pass
 * a script), which is also why no test starts a model.
 */

import { applyRunEvent, closeReply, lastReplyText, startReply, type ModelEffort, type PendingPrompt, type RunEvent, type RunMessage } from "@rye/shared";
import type { ChatHistoryRecord, ChatStore } from "./store.js";

export type BackgroundState = "queued" | "running" | "waiting" | "paused" | "ended" | "failed" | "stopped";

export interface BackgroundRunInfo {
  chatId: string;
  sessionId: string;
  state: BackgroundState;
  /** Summed cost of the run's model calls so far (those with prices). */
  costUsd: number;
  /** The question it is waiting on, while `waiting`. */
  prompt?: PendingPrompt;
  /** Why it failed, while `failed`. */
  error?: string;
  /** The text of its last reply. */
  lastReply: string;
  /** How many turns have started. */
  turns: number;
}

export interface TurnInput {
  chatId: string;
  sessionId: string;
  /** What the agent is told. */
  message: string;
  /** The user message's id, which the session knows the turn by. */
  turnId: string;
  /** The custom agent that answers; null for Rye. */
  agentId: string | null;
  model?: string;
  /** Continue after the tool-round limit. */
  continue?: boolean;
  /** The run's first turn. */
  first: boolean;
  /** Reasoning effort for this turn's model calls (`effortFrom`, read as the turn starts); absent: the provider's default. */
  effort?: ModelEffort;
  /** Aborted by `stop`: the turn should wind down. */
  signal: AbortSignal;
}

/** Runs one turn of the agent and yields its events, in the vocabulary `POST /chat/` streams. */
export type RunTurn = (input: TurnInput) => AsyncIterable<RunEvent>;

export interface BackgroundRunsDeps {
  chats: Pick<ChatStore, "get" | "createKindChat" | "setServerMessages" | "kindFields" | "isDeleted">;
  runTurn: RunTurn;
  /** How many turns may work at once. */
  maxParallel?: () => number;
  /**
   * Who answers in a run's chat that this process didn't start (it was restarted since): the
   * owner of the run knows. Null: nobody does, and the chat can't be sent into.
   */
  context?: (chatId: string) => { agentId: string | null; model?: string } | null;
  now?: () => number;
  newId?: () => string;
}

export class BackgroundRunError extends Error {
  constructor(message: string, readonly code: "busy" | "not_found" | "invalid") {
    super(message);
  }
}

interface Turn {
  message: string;
  /** What the chat shows for it; the message itself unless said (the first turn's prompt is long, its bubble short). */
  shown: string;
  turnId: string;
  kind?: RunMessage["kind"];
  continue?: boolean;
  first: boolean;
}

interface Entry {
  info: BackgroundRunInfo;
  agentId: string | null;
  model?: string;
  /** The turn waiting for a slot. */
  queued: Turn | null;
  /** The turn working now. */
  controller: AbortController | null;
  /** The current turn's events so far, for a follower that joins late. Cleared when the next turn starts. */
  events: RunEvent[];
  /** Woken on every event and at the turn's end. */
  followers: Set<() => void>;
  turnOpen: boolean;
  /** Resolves when no turn is queued or working. */
  settled: Promise<void>;
  settle: () => void;
}

/** Events after which what the reply has so far is worth writing down and telling tabs about. */
const FLUSH_ON = new Set(["iter_start", "tool_result", "pause", "prompt", "error"]);
/** While the reply's text streams, it is written at most this often: a tab watching sees it grow, and a restart loses little. */
const TEXT_FLUSH_MS = 1_500;

/**
 * Whether a request to delete a chat may: an ordinary chat always; a chat the server runs only
 * when the request names the chat's session id, which a tab knows only if it was given the chat.
 */
export function mayDeleteChat(chat: Pick<ChatHistoryRecord, "kind" | "sessionId"> | null, claimedSessionId: string | undefined): boolean {
  if (!chat || chat.kind !== "run") return true;
  return !!claimedSessionId && claimedSessionId === chat.sessionId;
}

export class BackgroundRuns {
  private readonly entries = new Map<string, Entry>();
  private readonly waiting: Entry[] = [];
  private working = 0;
  private readonly listeners = new Set<(info: BackgroundRunInfo) => void>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private effortSource: ((chatId: string) => ModelEffort | null) | null = null;

  constructor(private readonly deps: BackgroundRunsDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  /**
   * Where each turn's reasoning effort comes from, asked as the turn starts (so a change made since the last
   * turn counts from the next one): the owner of the runs (a task's runs read it from the task's priority).
   * Without one, or for a chat it answers null for, no effort is set.
   */
  effortFrom(source: (chatId: string) => ModelEffort | null): void {
    this.effortSource = source;
  }

  private turnEffort(chatId: string): ModelEffort | null {
    try {
      return this.effortSource?.(chatId) ?? null;
    } catch (err) {
      console.error(`[${new Date().toISOString()}] [runs] couldn't read the effort for chat ${chatId}:`, err);
      return null;
    }
  }

  /** Told whenever a run changes state or writes a step. */
  onChange(listener: (info: BackgroundRunInfo) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private changed(entry: Entry): void {
    for (const listener of [...this.listeners]) {
      try {
        listener({ ...entry.info });
      } catch (err) {
        console.error(`[${new Date().toISOString()}] [runs] a listener failed:`, err);
      }
    }
  }

  private closed = false;

  /**
   * Stops every turn, working or queued, and takes no more (the process is going down, or a test
   * is over). What was written stays; nothing more is.
   */
  shutdown(): void {
    this.closed = true;
    this.listeners.clear();
    for (const entry of this.entries.values()) {
      entry.queued = null;
      entry.controller?.abort();
    }
    this.waiting.length = 0;
  }

  /** Chats a turn is working in right now. */
  running(): string[] {
    return [...this.entries.values()].filter((e) => e.info.state === "running").map((e) => e.info.chatId);
  }

  /** Whether the chat is one the server runs. */
  owns(chatId: string): boolean {
    return this.deps.chats.kindFields(chatId).kind === "run";
  }

  get(chatId: string): BackgroundRunInfo | null {
    const entry = this.entries.get(chatId);
    return entry ? { ...entry.info } : null;
  }

  /** Resolves when the chat's run has no turn queued or working (tests, and an orderly stop). */
  async idle(chatId: string): Promise<void> {
    await this.entries.get(chatId)?.settled;
  }

  private entry(info: BackgroundRunInfo, agentId: string | null, model?: string): Entry {
    const entry: Entry = { info, agentId, model, queued: null, controller: null, events: [], followers: new Set(), turnOpen: false, settled: Promise.resolve(), settle: () => {} };
    this.entries.set(info.chatId, entry);
    return entry;
  }

  /**
   * Creates the run's chat and queues its first turn. `message` is what the agent is told; `shown`
   * is what the chat shows the user as having said (the task's title, not the whole prompt).
   */
  start(input: { title: string; message: string; shown?: string; agentId: string | null; model?: string }): BackgroundRunInfo {
    const chatId = this.newId();
    const sessionId = this.newId();
    const created = this.deps.chats.createKindChat(
      { id: chatId, title: input.title.trim().slice(0, 200) || "Background run", sessionId, messages: [], updatedAt: this.now(), ...(input.model ? { model: input.model } : {}) },
      { kind: "run" },
    );
    if (!created) throw new BackgroundRunError("The run's chat couldn't be created.", "invalid");
    const entry = this.entry({ chatId, sessionId, state: "queued", costUsd: 0, lastReply: "", turns: 0 }, input.agentId, input.model);
    this.enqueue(entry, { message: input.message, shown: input.shown ?? input.message, turnId: this.newId(), first: true });
    return { ...entry.info };
  }

  /**
   * Another message into a run's chat: an answer to its question, Continue, or a follow-up. Refused
   * while a turn is queued or working (one turn at a time per chat).
   */
  send(chatId: string, input: { message: string; turnId?: string; continue?: boolean }): BackgroundRunInfo {
    const chat = this.deps.chats.get(chatId);
    if (!chat || chat.kind !== "run") throw new BackgroundRunError("That chat isn't a background run.", "not_found");
    let entry = this.entries.get(chatId);
    if (!entry) {
      // Started before this process was: whoever owns the run says who answers in it.
      const context = this.deps.context?.(chatId);
      if (!context) throw new BackgroundRunError("This run can't be continued: nothing knows who was running it.", "not_found");
      entry = this.entry({ chatId, sessionId: chat.sessionId, state: "ended", costUsd: 0, lastReply: lastReplyText(chat.messages as RunMessage[]), turns: 1 }, context.agentId, context.model);
    }
    if (entry.queued || entry.turnOpen) throw new BackgroundRunError("It is still working on the last message.", "busy");
    // An answer to the question it was waiting on is drawn inside the reply, as the web app draws its own.
    const kind: RunMessage["kind"] | undefined = input.continue ? "continue" : chat.pendingPrompt ? "answer" : undefined;
    this.enqueue(entry, { message: input.message, shown: input.message, turnId: input.turnId ?? this.newId(), first: false, ...(kind ? { kind } : {}), ...(input.continue ? { continue: true } : {}) });
    return { ...entry.info };
  }

  /** Stops the chat's turn, working or queued. False when there was none. */
  stop(chatId: string): boolean {
    const entry = this.entries.get(chatId);
    if (!entry) return false;
    if (entry.queued) {
      // It never started: nothing was written for it, and nothing will be.
      entry.queued = null;
      const at = this.waiting.indexOf(entry);
      if (at >= 0) this.waiting.splice(at, 1);
      entry.info = { ...entry.info, state: "stopped" };
      entry.turnOpen = false;
      this.changed(entry);
      this.emit(entry, { type: "done", session_id: entry.info.sessionId });
      entry.settle();
      return true;
    }
    if (!entry.controller) return false;
    entry.controller.abort();
    return true;
  }

  /**
   * Closes a reply a restart cut off (the owner of the run calls this for runs it knows were going):
   * the reply is marked stopped where it stood, and the chat stops looking as if it were working.
   */
  closeInterrupted(chatId: string): void {
    const entry = this.entries.get(chatId);
    const chat = this.deps.chats.get(chatId);
    // A turn that is working closes its own reply when it ends.
    if (!chat || chat.kind !== "run" || entry?.turnOpen) return;
    const messages = chat.messages as RunMessage[];
    const closed = closeReply(messages, this.now(), "stopped");
    // A question it was waiting on is no longer waiting for an answer.
    if (closed !== messages || chat.pendingPrompt) this.deps.chats.setServerMessages(chatId, closed, { pendingPrompt: null }, this.now());
    if (entry && (entry.info.state === "waiting" || entry.info.state === "paused")) entry.info = { ...entry.info, state: "stopped", prompt: undefined };
  }

  /**
   * The current turn's events, from its start, then as they come, until it ends. Ends at once when
   * no turn is queued or working. Aborting `signal` stops the following, never the turn.
   */
  async *follow(chatId: string, signal?: AbortSignal): AsyncGenerator<RunEvent> {
    const entry = this.entries.get(chatId);
    if (!entry) return;
    let at = 0;
    let wake: (() => void) | null = null;
    const nudge = () => wake?.();
    entry.followers.add(nudge);
    signal?.addEventListener("abort", nudge, { once: true });
    try {
      while (!signal?.aborted) {
        while (at < entry.events.length) yield entry.events[at++];
        if (!entry.turnOpen) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
    } finally {
      entry.followers.delete(nudge);
      signal?.removeEventListener("abort", nudge);
    }
  }

  private wake(entry: Entry): void {
    for (const follower of [...entry.followers]) follower();
  }

  private enqueue(entry: Entry, turn: Turn): void {
    entry.queued = turn;
    entry.turnOpen = true;
    entry.events = [];
    entry.settled = new Promise<void>((resolve) => {
      entry.settle = resolve;
    });
    entry.info = { ...entry.info, state: "queued", error: undefined, prompt: undefined };
    this.waiting.push(entry);
    this.changed(entry);
    // After the caller has what `start`/`send` return (and can follow from the first event).
    queueMicrotask(() => this.pump());
  }

  private pump(): void {
    const limit = Math.max(1, Math.floor(this.deps.maxParallel?.() ?? 2));
    while (this.working < limit && this.waiting.length > 0) {
      const entry = this.waiting.shift()!;
      const turn = entry.queued;
      if (!turn) continue;
      entry.queued = null;
      this.working += 1;
      void this.work(entry, turn).finally(() => {
        this.working -= 1;
        this.pump();
      });
    }
  }

  private emit(entry: Entry, event: RunEvent): void {
    entry.events.push(event);
    this.wake(entry);
  }

  private async work(entry: Entry, turn: Turn): Promise<void> {
    const { chatId, sessionId } = entry.info;
    const controller = new AbortController();
    entry.controller = controller;
    let chat: ChatHistoryRecord | null = null;
    try {
      chat = this.deps.chats.get(chatId);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] [runs] couldn't read chat ${chatId}:`, err);
    }
    if (!chat || this.closed) {
      // Deleted while it waited: there is nowhere to write, so nothing runs.
      entry.controller = null;
      entry.turnOpen = false;
      entry.info = { ...entry.info, state: "stopped" };
      this.wake(entry);
      entry.settle();
      this.changed(entry);
      return;
    }

    let messages = startReply(
      [...(chat.messages as RunMessage[]), { role: "user", content: turn.shown, id: turn.turnId, ...(turn.kind ? { kind: turn.kind } : {}) }],
      this.now(),
      { agentId: entry.agentId, model: entry.model },
    );
    // The question is answered (or overtaken) the moment the next turn starts.
    const write = (patch: { pendingPrompt?: PendingPrompt | null; unread?: boolean } = {}) => {
      if (this.closed) return false;
      try {
        return this.deps.chats.setServerMessages(chatId, messages, patch, this.now()) !== null;
      } catch (err) {
        // A store that can't be written to is treated like a chat that is gone: the turn winds down.
        console.error(`[${new Date().toISOString()}] [runs] couldn't save chat ${chatId}:`, err);
        return false;
      }
    };
    let alive = write({ pendingPrompt: null });
    let written = this.now();
    // Read before the run is said to be working, so whoever records it has it by then.
    const effort = this.turnEffort(chatId);
    entry.info = { ...entry.info, state: "running", turns: entry.info.turns + 1, prompt: undefined, error: undefined };
    this.changed(entry);
    this.emit(entry, { type: "session", session_id: sessionId });

    let prompt: PendingPrompt | undefined;
    let paused = false;
    let failed: string | undefined;
    let ending: RunEvent | undefined;
    try {
      for await (const event of this.deps.runTurn({
        chatId,
        sessionId,
        message: turn.message,
        turnId: turn.turnId,
        agentId: entry.agentId,
        ...(entry.model ? { model: entry.model } : {}),
        ...(turn.continue ? { continue: true } : {}),
        first: turn.first,
        ...(effort ? { effort } : {}),
        signal: controller.signal,
      })) {
        // The run names its session itself (above); the turn's own echo of it adds nothing.
        if (event.type === "session") continue;
        // A subagent's question (`live`) doesn't end the turn and isn't the chat's question: a tab following the
        // run shows it and answers it at POST /chat/approvals/:id, and it is withdrawn if nobody does.
        if (event.type === "prompt" && event.live !== true && typeof event.question === "string" && typeof event.prompt_type === "string") {
          prompt = {
            id: typeof event.prompt_id === "string" ? event.prompt_id : this.newId(),
            type: event.prompt_type as PendingPrompt["type"],
            question: event.question,
            ...(Array.isArray(event.options) ? { options: event.options.map(String) } : {}),
            ...(event.multi_select === true ? { multiSelect: true } : {}),
            ...(event.prompt_pii === "tokens" || event.prompt_pii === "real" ? { pii: event.prompt_pii } : {}),
            ...(typeof event.prompt_tool === "string" ? { tool: event.prompt_tool } : {}),
          };
        } else if (event.type === "pause") paused = true;
        else if (event.type === "error") failed = typeof event.error === "string" ? event.error : "Unknown error";
        else if (event.type === "usage" && typeof event.cost_usd === "number") entry.info = { ...entry.info, costUsd: entry.info.costUsd + event.cost_usd };
        messages = applyRunEvent(messages, event, this.now());
        // The ending is passed on last (below), once the chat is saved and the run's state says it is over.
        if (event.type === "done" || event.type === "error") ending = event;
        else this.emit(entry, event);
        if (alive && (FLUSH_ON.has(event.type) || (event.type === "token" && this.now() - written >= TEXT_FLUSH_MS))) {
          alive = write();
          written = this.now();
          // The chat is gone (the user deleted it mid-run): stop working for nobody.
          if (!alive) controller.abort();
          this.changed(entry);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        failed = err instanceof Error ? err.message : String(err);
        ending = { type: "error", error: failed };
        messages = applyRunEvent(messages, ending, this.now());
      }
    }

    const stopped = controller.signal.aborted;
    // A turn that ended without `done` or `error` (stopped, or a stream that just closed) is closed here.
    messages = closeReply(messages, this.now(), stopped ? "stopped" : failed ? "error" : "stopped", failed);
    const state: BackgroundState = stopped ? "stopped" : failed ? "failed" : prompt ? "waiting" : paused ? "paused" : "ended";
    if (alive) write({ pendingPrompt: state === "waiting" ? prompt! : null, unread: true });
    entry.controller = null;
    entry.turnOpen = false;
    entry.info = {
      ...entry.info,
      state,
      lastReply: lastReplyText(messages),
      ...(state === "waiting" && prompt ? { prompt } : { prompt: undefined }),
      ...(failed ? { error: failed } : { error: undefined }),
    };
    // Whoever watches the run's state (the task, and through it every tab) hears that it is over before
    // a tab following this turn does: that tab then never sees a finished reply in a chat still said to be busy.
    this.changed(entry);
    // Every turn ends with `done` or `error` for its followers, a stopped one too: a tab only saves a run on those.
    this.emit(entry, ending && !stopped ? ending : { type: "done", session_id: sessionId });
    this.wake(entry);
    entry.settle();
  }
}
